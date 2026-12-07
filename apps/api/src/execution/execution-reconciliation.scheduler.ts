import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaSystemService } from '../prisma/prisma.service';
import { Mt5Connector, mt5TagFromIdempotencyKey } from './mt5.connector';

/**
 * Réconciliation du ledger d'exécution.
 *
 * Une tentative restée PENDING/UNKNOWN après un timeout ou une coupure DB
 * ne doit ni bloquer le signal à vie ni être re-tentée à l'aveugle :
 * on interroge l'historique des deals broker (magic trading-os) pour
 * trancher — fill trouvé → FILLED (+ position créée si absente) ;
 * aucune trace après la fenêtre de grâce → FAILED, ce qui débloque un
 * retry contrôlé sur un prochain signal.
 */
@Injectable()
export class ExecutionReconciliationScheduler {
  private readonly logger = new Logger(ExecutionReconciliationScheduler.name);

  // Fenêtre de grâce : en dessous, le fill peut ne pas être encore visible
  // dans l'historique ; au-delà sans trace, la tentative est FAILED.
  private readonly graceMs = 5 * 60_000;
  private readonly giveUpMs = 30 * 60_000;

  constructor(
    private readonly prisma: PrismaSystemService,
    private readonly mt5: Mt5Connector,
  ) {}

  @Cron('*/2 * * * *')
  async run() {
    if (process.env.EXECUTION_RECONCILIATION_ENABLED === '0') return;

    const locked = await this.prisma.$queryRaw<{ got: boolean }[]>`
      SELECT pg_try_advisory_lock(20261129) AS got`;
    if (!locked[0]?.got) return;

    try {
      await this._run();
    } catch (err: any) {
      this.logger.warn(`reconciliation run failed: ${err?.message?.slice(0, 160)}`);
    } finally {
      await this.prisma.$queryRaw`SELECT pg_advisory_unlock(20261129)`;
    }
  }

  private async _run() {
    const staleBefore = new Date(Date.now() - this.graceMs);
    const orphans = await this.prisma.executionAttempt.findMany({
      where: {
        status: { in: ['PENDING', 'UNKNOWN'] },
        createdAt: { lt: staleBefore },
      },
      orderBy: { createdAt: 'asc' },
      take: 20,
    });
    if (!orphans.length) return;

    for (const attempt of orphans) {
      try {
        await this._reconcileOne(attempt);
      } catch (err: any) {
        this.logger.warn(
          `reconcile ${attempt.idempotencyKey}: ${err?.message?.slice(0, 120)}`,
        );
      }
    }
  }

  private async _reconcileOne(attempt: any) {
    if (!attempt.symbol) {
      // Pas assez d'information pour interroger le broker : FAILED si la
      // fenêtre est dépassée, sinon on attend.
      await this._failIfExpired(attempt);
      return;
    }

    const fill = await this.mt5.findRecentFill(
      attempt.symbol,
      attempt.createdAt.getTime(),
      mt5TagFromIdempotencyKey(attempt.idempotencyKey),
    );
    if (fill) {
      // État broker lu AVANT le marquage FILLED : si cette lecture échoue,
      // l'exception remonte et la tentative reste PENDING/UNKNOWN — elle sera
      // retentée au prochain run au lieu de perdre la position à jamais.
      const mt5Symbol = await this.mt5.resolveSymbol(attempt.symbol);
      const brokerPositions = await this.mt5.getPositions();
      // Matcher la position par position_id du deal quand disponible :
      // en compte hedging, plusieurs positions peuvent exister sur le même
      // symbole — copier les sl/tp d'une autre fermerait le trade prématurément.
      const fillPosId = (fill as any).positionId ?? fill.raw?.mt5_position;
      let brokerPos = (fillPosId != null
        ? brokerPositions.find((p: any) => String(p.ticket ?? p.position_id ?? '') === String(fillPosId))
        : undefined) ?? brokerPositions.find((p: any) => p.symbol === mt5Symbol) ?? null;
      // Sans correspondance par id ET plusieurs positions sur le symbole,
      // impossible de savoir laquelle est la nôtre : la position existe
      // (nécessaire à la recréation) mais ses sl/tp ne sont PAS fiables —
      // on les ignore pour retomber sur les niveaux du signal.
      if (brokerPos && fillPosId == null) {
        const sameSymbol = brokerPositions.filter((p: any) => p.symbol === mt5Symbol);
        if (sameSymbol.length > 1) brokerPos = { ...brokerPos, sl: undefined, tp: undefined };
      }
      await this.prisma.executionAttempt.update({
        where: { idempotencyKey: attempt.idempotencyKey },
        data: {
          status: 'FILLED',
          brokerOrderId: String(fill.orderId),
          result: {
            success: true,
            exchange: 'MT5',
            orderId: fill.orderId,
            symbol: fill.symbol,
            side: fill.side,
            type: fill.type,
            status: fill.status,
            executedQty: fill.executedQty,
            avgPrice: fill.avgPrice,
            transactTime: fill.transactTime,
            reconciledByWorker: true,
          } as any,
        },
      });
      this.logger.warn(
        `reconciled FILLED from broker deals: ${attempt.idempotencyKey} order=${fill.orderId}`,
      );
      // Position manquante après fill : recréer pour ne pas perdre le
      // suivi trailing/SL. Best-effort — l'échec reste visible en log.
      await this._ensurePosition(attempt, fill, brokerPos).catch((err: any) =>
        this.logger.warn(`position recreation failed for ${attempt.idempotencyKey}: ${err?.message?.slice(0, 120)}`),
      );
      return;
    }

    await this._failIfExpired(attempt);
  }

  private async _failIfExpired(attempt: any) {
    if (Date.now() - attempt.createdAt.getTime() < this.giveUpMs) return;
    await this.prisma.executionAttempt.update({
      where: { idempotencyKey: attempt.idempotencyKey },
      data: { status: 'FAILED' },
    });
    this.logger.warn(`reconciled FAILED (no broker trace): ${attempt.idempotencyKey}`);
  }

  private async _ensurePosition(attempt: any, fill: any, brokerPos: any) {
    if (!attempt.portfolioId || !attempt.symbol) return;
    // Un deal d'ouverture prouve l'exécution, pas l'exposition courante :
    // si le trade est déjà clôturé côté broker, recréer une position OPEN
    // serait un fantôme. On ne recrée que si le symbole est encore ouvert.
    if (!brokerPos) {
      this.logger.warn(
        `reconciled fill already closed at broker, no position recreated: ${attempt.idempotencyKey}`,
      );
      return;
    }
    const asset = await this.prisma.asset.findUnique({ where: { symbol: attempt.symbol } });
    if (!asset) return;
    const existing = await this.prisma.position.findFirst({
      where: {
        portfolioId: attempt.portfolioId,
        assetId: asset.id,
        status: { in: ['OPEN', 'PENDING'] },
        openedAt: { gte: new Date(attempt.createdAt.getTime() - 60_000) },
      },
    });
    if (existing) return; // déjà créée par le chemin normal avant la coupure
    const quantity = parseFloat(fill.executedQty) || attempt.quantity || 0;
    if (quantity <= 0) return;
    const entryPrice = parseFloat(fill.avgPrice) || 0;
    // Récupérer les niveaux de sortie du signal d'origine — sans eux le
    // watcher ne peut appliquer ni stop ni target sur la position recréée.
    let stopLoss: number | null = null;
    let takeProfit: number | null = null;
    let takeProfit2: number | null = null;
    if (attempt.signalId) {
      const signal = await this.prisma.signal.findUnique({ where: { id: attempt.signalId } });
      if (signal) {
        stopLoss = signal.stopLoss != null ? Number(signal.stopLoss) : null;
        takeProfit = signal.takeProfit1 != null ? Number(signal.takeProfit1) : null;
        takeProfit2 = signal.takeProfit2 != null ? Number(signal.takeProfit2) : null;
      }
    }
    // Les niveaux ACTUELS du broker priment sur le signal d'origine : un admin
    // a pu modifier sl/tp côté broker après l'entrée — restaurer les anciens
    // niveaux fermerait la position prématurément via le watcher.
    if (brokerPos?.sl != null && Number(brokerPos.sl) > 0) stopLoss = Number(brokerPos.sl);
    if (brokerPos?.tp != null && Number(brokerPos.tp) > 0) takeProfit = Number(brokerPos.tp);
    await this.prisma.position.create({
      data: {
        portfolioId: attempt.portfolioId,
        assetId: asset.id,
        direction: attempt.side as any,
        status: 'OPEN',
        entryPrice,
        quantity,
        originalQuantity: quantity,
        stopLoss,
        takeProfit,
        takeProfit2,
        trailingStop: stopLoss,
        signalId: attempt.signalId,
      },
    });
    this.logger.warn(`position recreated from reconciled fill: ${attempt.idempotencyKey}`);
  }
}
