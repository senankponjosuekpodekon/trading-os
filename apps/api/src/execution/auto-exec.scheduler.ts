import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaSystemService } from '../prisma/prisma.service';
import { rlsContext } from '../prisma/rls-context';
import { ExecutionService } from './execution.service';
import { Mt5Connector } from './mt5.connector';
import { NotificationsService } from '../notifications/notifications.service';
import { SystemSettingsService } from '../system-settings/system-settings.service';
import { OrderSide, OrderType } from './dto/execute-order.dto';

/**
 * Auto-exec — exécution automatique des signaux qualifiés sur le compte
 * MT5 du bridge (Deriv-Demo dans le setup actuel).
 *
 * Architecture : le bridge porte UN compte broker partagé → la dédup se
 * fait au niveau SIGNAL + POSITION BROKER, pas par utilisateur (sinon 2
 * users exécuteraient le même signal deux fois sur le même compte).
 * La première connexion MT5 active trouvée sert d'identité d'exécution.
 *
 * Protections (fail-closed) :
 *  - advisory lock Postgres : un seul run à la fois, quelle que soit
 *    la latence ou le nombre d'instances
 *  - confidence ≥ AUTOEXEC_MIN_CONFIDENCE (défaut 80), signal <10 min,
 *    isActive, pas de sentiment_pending
 *  - tp_feasibility≠LOW, sl_in_noise≠true
 *  - dédup : signalId déjà lié à une Position + position MT5 ouverte
 *    sur le symbole (magic 20261118) → skip
 *  - cap AUTOEXEC_MAX_DAILY/jour (compte, pas user)
 *  - erreur transport (bridge down, timeout) → NON marquée attempted :
 *    le signal est retenté au prochain run pendant sa fenêtre ; les
 *    rejets métier (gate, sizing) sont définitifs
 */
@Injectable()
export class AutoExecScheduler {
  private readonly logger = new Logger(AutoExecScheduler.name);
  private readonly enabled = process.env.AUTOEXEC_ENABLED === '1';
  private readonly minConfidence = parseFloat(process.env.AUTOEXEC_MIN_CONFIDENCE ?? '80');
  private readonly maxAgeMin = parseInt(process.env.AUTOEXEC_MAX_AGE_MIN ?? '10', 10);
  private readonly maxDaily = parseInt(process.env.AUTOEXEC_MAX_DAILY ?? '10', 10);
  private readonly riskPct = parseFloat(process.env.AUTOEXEC_RISK_PCT ?? '0.25');
  // Sous ce seuil de confiance, n'exécuter qu'au niveau d'entrée du
  // signal ou mieux — au lieu d'un LIMIT on attend le pullback
  // (retry 30s tant que <10 min), sauf si AUTOEXEC_MT5_LIMIT=1.
  private readonly pullbackBelow = parseFloat(process.env.AUTOEXEC_PULLBACK_BELOW ?? '85');
  // Option : transformer l'attente de pullback en vrai ordre LIMIT passif
  // au niveau d'entrée du signal (SL obligatoire, expiration bridge 60min
  // par défaut via MT5_LIMIT_EXPIRATION_MIN). Exige MT5_ALLOW_PENDING=1
  // côté bridge — sinon l'ordre est refusé « pending_disabled ».
  private readonly limitEnabled = process.env.AUTOEXEC_MT5_LIMIT === '1';
  // Symboles exclus de l'autoexec (csv, symbole asset ex: WTI/USD) — ex.
  // dont le volume_min broker dépasse le plafond MT5_MAX_VOLUME du bridge.
  private readonly excludedSymbols = new Set(
    (process.env.AUTOEXEC_EXCLUDE_SYMBOLS ?? '').split(',').map(s => s.trim()).filter(Boolean),
  );
  // Tranche T2 "discount" en mode shadow : calculée et enregistrée dans
  // metadata.autoexec.planned_reentry à chaque FILLED, jamais envoyée —
  // on mesure d'abord combien auraient été remplies et leur résultat.
  private readonly reentryShadow = process.env.AUTOEXEC_REENTRY_SHADOW !== '0';
  private readonly reentryDiscount = Math.min(0.8, Math.max(0.3,
    parseFloat(process.env.AUTOEXEC_REENTRY_DISCOUNT ?? '0.6')));
  private readonly reentryShare = Math.min(0.6, Math.max(0.1,
    parseFloat(process.env.AUTOEXEC_REENTRY_SHARE ?? '0.4')));

  private attempted = new Set<string>();
  // retry-l8r notifié une fois par signal (mémoire) — sinon spam 30s
  // pendant toute la fenêtre d'éligibilité.
  private retryNotified = new Set<string>();

  constructor(
    private readonly prisma: PrismaSystemService,
    private readonly execution: ExecutionService,
    private readonly mt5: Mt5Connector,
    private readonly settings: SystemSettingsService,
    private readonly notifications: NotificationsService,
  ) {}

  // Toutes les 30s : un signal peut être fermé par le tracker en <2min
  // (SL touché vite) — à 2min on ratait systématiquement les signaux à vie courte.
  @Cron('*/30 * * * * *')
  async run() {
    if (!this.enabled) return;

    // Un seul run concurrent, quel que soit le nombre d'instances.
    const locked = await this.prisma.$queryRaw<{ got: boolean }[]>`
      SELECT pg_try_advisory_lock(20261128) AS got`;
    if (!locked[0]?.got) return;

    try {
      await this._run();
    } finally {
      await this.prisma.$queryRaw`SELECT pg_advisory_unlock(20261128)`;
    }
  }

  private async _run() {
    // Kill-switch persisté, fail-closed : vérifié à chaque run ET juste
    // avant chaque ordre — un arrêt admin prend effet en <30s, même en
    // plein milieu d'un run.
    const ks = await this.settings.getKillSwitch();
    if (ks.disabled) {
      this.logger.warn(`autoexec: kill-switch actif (${ks.reason ?? 'no reason'}) — run ignoré`);
      return;
    }

    // Compte broker unique → une seule connexion d'exécution.
    const conn = await this.prisma.exchangeConnection.findFirst({
      where: { exchange: 'MT5', isActive: true, user: { role: { in: ['ADMIN', 'SUPER_ADMIN'] } } },
      select: { id: true, userId: true },
      orderBy: { createdAt: 'asc' },
    });
    if (!conn) return;

    // Cap journalier durable : compté sur les fills réellement persistés
    // (execution_attempts), pas en mémoire — survit aux restarts et aux
    // instances multiples.
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    let dailyCount = await this.prisma.executionAttempt.count({
      where: { connectionId: conn.id, status: 'FILLED', createdAt: { gte: dayStart } },
    });
    if (dailyCount >= this.maxDaily) return;

    const portfolio = await this.prisma.portfolio.findFirst({
      where: { userId: conn.userId, type: 'LIVE' },
      select: { id: true },
    });
    if (!portfolio) {
      this.logger.warn(`autoexec: pas de portfolio LIVE pour user ${conn.userId} — run ignoré`);
      return;
    }

    // Positions broker actuelles (magic 20261118) → dédup au niveau compte.
    let openSymbols = new Set<string>();
    try {
      const positions = await this.mt5.getPositions();
      openSymbols = new Set(positions.map((p: any) => p.symbol));
    } catch (e: any) {
      this.logger.warn(`autoexec: positions MT5 illisibles (${e?.message?.slice(0, 80)}) — run ignoré`);
      return;
    }

    const cutoff = new Date(Date.now() - this.maxAgeMin * 60_000);
    const signals = await this.prisma.signal.findMany({
      where: {
        signal: { in: ['BUY', 'SELL'] },
        confidence: { gte: this.minConfidence },
        isActive: true,
        createdAt: { gte: cutoff },
      },
      include: { asset: { select: { symbol: true } } },
      orderBy: { confidence: 'desc' },
      take: 20,
    });

    for (const s of signals) {
      if (dailyCount >= this.maxDaily) break;
      if (this.attempted.has(s.id)) continue;

      // Exclusion statique (ex: symbole dont volume_min broker > plafond
      // MT5_MAX_VOLUME du bridge → jamais exécutable, pas la peine de poller).
      if (this.excludedSymbols.has(s.asset.symbol)) {
        this.attempted.add(s.id);
        void this._markAutoexec(s.id, 'skip', 'symbole exclu de l\'autoexec');
        continue;
      }

      const meta = (s.metadata ?? {}) as Record<string, any>;
      if (meta.tp_feasibility === 'LOW' || meta.sl_in_noise === true || meta.sentiment_pending === true) {
        const reason =
          (meta.tp_feasibility === 'LOW' ? 'tp_feasibility LOW ' : '') +
          (meta.sl_in_noise === true ? 'SL dans le bruit ' : '') +
          (meta.sentiment_pending === true ? 'sentiment_pending' : '');
        this.logger.debug(`autoexec skip ${s.asset.symbol} : ${reason}`);
        this.attempted.add(s.id);
        void this._markAutoexec(s.id, 'skip', reason.trim());
        this._notify(conn.userId, 'ALERT', `Signal non exécuté — ${s.asset.symbol}`,
          `${s.signal} conf=${s.confidence} ignoré : ${reason.trim()}`,
          { signalId: s.id, symbol: s.asset.symbol, outcome: 'skip', reason: reason.trim() });
        continue;
      }

      // Symbole déjà ouvert sur le compte broker → skip.
      // Résolution complète (actions .OQ/.N, énergies, etc.) — un symbole
      // absent de Deriv ne doit pas faire échouer le run.
      let mt5Symbol: string;
      try {
        mt5Symbol = await this.mt5.resolveSymbol(s.asset.symbol);
      } catch {
        this.logger.debug(`autoexec skip ${s.asset.symbol} : symbole absent de Deriv`);
        this.attempted.add(s.id);
        void this._markAutoexec(s.id, 'skip', 'symbole absent de Deriv');
        this._notify(conn.userId, 'ALERT', `Signal non exécuté — ${s.asset.symbol}`,
          `${s.signal} conf=${s.confidence} ignoré : symbole absent de Deriv`,
          { signalId: s.id, symbol: s.asset.symbol, outcome: 'skip' });
        continue;
      }
      if (openSymbols.has(mt5Symbol)) {
        this.attempted.add(s.id);
        void this._markAutoexec(s.id, 'skip', `position ${mt5Symbol} déjà ouverte`);
        this._notify(conn.userId, 'ALERT', `Signal non exécuté — ${s.asset.symbol}`,
          `${s.signal} conf=${s.confidence} ignoré : position ${mt5Symbol} déjà ouverte sur le compte`,
          { signalId: s.id, symbol: s.asset.symbol, outcome: 'skip' });
        continue;
      }

      // Signal déjà exécuté (manuel ou auto) → Position liée existe.
      const existing = await this.prisma.position.findFirst({
        where: { signalId: s.id, portfolioId: portfolio.id },
        select: { id: true },
      });
      if (existing) {
        this.attempted.add(s.id);
        continue;
      }

      const entry = Number(s.entryPrice);
      const stopLoss = Number(s.stopLoss);
      if (!entry || entry <= 0 || !stopLoss || stopLoss <= 0) {
        this.attempted.add(s.id);
        void this._markAutoexec(s.id, 'rejected', 'entry/SL absent ou invalide');
        continue;
      }
      // Pullback gate AVANT le sizing : une quote runaway ne doit pas
      // transformer une attente de pullback en rejet définitif. Non marqué
      // attempted → retenté au prochain run tant que le signal est éligible.
      // Si AUTOEXEC_MT5_LIMIT=1 : au lieu d'attendre, on pose un LIMIT
      // passif au niveau d'entrée du signal (BUY sous le prix, SELL au-dessus).
      let orderType: OrderType = OrderType.MARKET;
      if (s.confidence < this.pullbackBelow) {
        const mid = await this.mt5.getTickerPrice('', '', s.asset.symbol).catch(() => null);
        if (mid != null) {
          const tol = entry * 0.001;
          const runaway = s.signal === 'BUY' ? mid > entry + tol : mid < entry - tol;
          if (runaway && !this.limitEnabled) {
            this.logger.debug(
              `autoexec wait-pullback ${s.asset.symbol} ${s.signal}: mid=${mid} vs entry=${entry}`,
            );
            void this._markAutoexec(s.id, 'wait-pullback', `mid=${mid} vs entry=${entry}`);
            continue;
          }
          if (runaway) orderType = OrderType.LIMIT;
        }
      }

      let quantity: number;
      try {
        quantity = await this.mt5.calculateRiskQuantity(s.asset.symbol, entry, stopLoss, this.riskPct, s.signal as 'BUY' | 'SELL');
      } catch (err: any) {
        // Les erreurs de transport/cotation (bridge down, tick indisponible)
        // sont retriables — seuls les rejets métier (4xx) sont définitifs.
        const status = err?.getStatus?.() ?? err?.response?.status ?? err?.status;
        const retriable = status == null || status >= 500;
        if (!retriable) this.attempted.add(s.id);
        const sReason = `risk sizing: ${String(err?.message ?? '').slice(0, 120)}`;
        void this._markAutoexec(s.id, retriable ? 'retry-l8r' : 'rejected', sReason);
        if (!retriable) {
          this._notify(conn.userId, 'ALERT', `Ordre MT5 rejeté — ${s.asset.symbol}`,
            `${s.signal} conf=${s.confidence} : ${sReason}`,
            { signalId: s.id, symbol: s.asset.symbol, outcome: 'rejected', reason: sReason });
        }
        continue;
      }
      if (!Number.isFinite(quantity) || quantity <= 0) continue;

      // Kill-switch revérifié juste avant l'ordre — pas après : un arrêt
      // d'urgence doit bloquer l'ordre en préparation, pas seulement le suivant.
      const ksBefore = await this.settings.getKillSwitch();
      if (ksBefore.disabled) {
        this.logger.warn('autoexec: kill-switch activé pendant le run — arrêt immédiat');
        break;
      }

      try {
        // executeOrder passe par PrismaService (RLS) : sans contexte ALS,
        // exchange_connections/credentials sont invisibles → "Active
        // exchange connection not found". On scope au propriétaire de la
        // connexion MT5 (même pattern que watcher/price-alerts crons).
        const res = await rlsContext.run(conn.userId, () =>
          this.execution.executeOrder(conn.userId, {
            connectionId: conn.id,
            symbol: s.asset.symbol,
            side: s.signal as OrderSide,
            type: orderType,
            // LIMIT : prix passif = niveau d'entrée prévu du signal.
            price: orderType === OrderType.LIMIT ? entry : undefined,
            quantity,
            signalId: s.id,
            portfolioId: portfolio.id,
            stopLoss,
            takeProfit: s.takeProfit1 != null ? Number(s.takeProfit1) : undefined,
          }, { internal: true }),
        );
        this.attempted.add(s.id);
        dailyCount++;
        openSymbols.add(mt5Symbol);
        const isPending = res.status === 'NEW';
        this.logger.log(
          `autoexec ${isPending ? 'LIMIT-PLACED' : 'FILLED'}: ${s.signal} ${s.asset.symbol} ` +
          `qty=${quantity} conf=${s.confidence} order=${res.orderId ?? 'n/a'} (${dailyCount}/${this.maxDaily})`,
        );
        void this._markAutoexec(s.id, isPending ? 'LIMIT_PLACED' : 'FILLED', `order=${res.orderId ?? 'n/a'}`);
        // Pas de tranche T2 shadow sur un ordre en attente : pas encore de fill.
        if (!isPending) void this._planShadowReentry(s, entry, stopLoss, quantity);
        this._notify(conn.userId, 'POSITION',
          `Ordre MT5 ${isPending ? 'posé (LIMIT)' : 'exécuté'} — ${s.asset.symbol}`,
          `${s.signal} qty=${quantity} conf=${s.confidence} → order ${res.orderId ?? 'n/a'} ` +
          `${isPending ? `LIMIT @ ${entry}` : `(fill ≈ ${res.avgPrice ?? '?'})`} (${dailyCount}/${this.maxDaily} aujourd'hui)`,
          { signalId: s.id, symbol: s.asset.symbol, outcome: 'FILLED', orderId: res.orderId, avgPrice: res.avgPrice });
      } catch (err: any) {
        const status = err?.response?.status ?? err?.status;
        const retriable = status == null || status >= 500;
        if (!retriable) this.attempted.add(s.id); // rejet métier définitif
        const reason = String(err?.message ?? '').slice(0, 160);
        this.logger.warn(
          `autoexec ${retriable ? 'retry-l8r' : 'rejected'} ${s.asset.symbol} ${s.signal}: ${reason}`,
        );
        void this._markAutoexec(s.id, retriable ? 'retry-l8r' : 'rejected', reason);
        if (!retriable) {
          this._notify(conn.userId, 'ALERT', `Ordre MT5 rejeté — ${s.asset.symbol}`,
            `${s.signal} conf=${s.confidence} : ${reason}`,
            { signalId: s.id, symbol: s.asset.symbol, outcome: 'rejected', reason });
        } else if (!this.retryNotified.has(s.id)) {
          this.retryNotified.add(s.id);
          this._notify(conn.userId, 'ALERT', `Ordre MT5 en attente — ${s.asset.symbol}`,
            `${s.signal} conf=${s.confidence} : erreur transport (${reason}) — retentative dans la fenêtre`,
            { signalId: s.id, symbol: s.asset.symbol, outcome: 'retry-l8r', reason });
        }
      }
    }

    if (this.attempted.size > 2000) {
      this.attempted = new Set([...this.attempted].slice(-1000));
    }
  }

  /**
   * Trace durable : les logs container sont perdus à chaque recreate
   * (cf. post-mortem WTI 02/12) — on persiste l'outcome autoexec dans
   * signal.metadata.autoexec pour diagnostic post-mortem.
   */
  private async _markAutoexec(signalId: string, outcome: string, reason: string) {
    try {
      const s = await this.prisma.signal.findUnique({
        where: { id: signalId },
        select: { metadata: true },
      });
      const metadata = { ...((s?.metadata as Record<string, any>) ?? {}) };
      metadata.autoexec = {
        at: new Date().toISOString(),
        outcome,
        reason,
      };
      await this.prisma.signal.update({
        where: { id: signalId },
        data: { metadata },
      });
    } catch (e: any) {
      this.logger.debug(`autoexec mark failed: ${e?.message?.slice(0, 80)}`);
    }
  }

  /**
   * Phase 1 (shadow) : enregistre la tranche T2 théorique qui serait
   * placée en LIMIT dans la zone de discount entre l'entrée et le SL.
   * Jamais envoyée au broker — le but est de mesurer sur les fills
   * réels combien de T2 auraient été touchés puis gagnants, avant
   * d'autoriser le placement réel (phase 2, budget de risque constant).
   * Conditions d'annulation théoriques = celles du signal parent :
   * SL_HIT / TP1_HIT / stale_cap (validité structurelle du tracker).
   */
  private async _planShadowReentry(signal: any, entry: number, stopLoss: number, t1Quantity: number) {
    try {
      if (!this.reentryShadow) return;
      const stopDist = Math.abs(entry - stopLoss);
      if (stopDist <= 0) return;
      const isBuy = signal.signal === 'BUY';
      const t2Price = isBuy
        ? entry - this.reentryDiscount * stopDist
        : entry + this.reentryDiscount * stopDist;
      const t2Qty = +(t1Quantity * this.reentryShare).toFixed(8);
      if (t2Qty <= 0) return;

      const s = await this.prisma.signal.findUnique({
        where: { id: signal.id }, select: { metadata: true },
      });
      const metadata = { ...((s?.metadata as Record<string, any>) ?? {}) };
      metadata.autoexec = {
        ...(metadata.autoexec ?? {}),
        planned_reentry: {
          status: 'shadow',
          direction: signal.signal,
          price: t2Price,
          qty: t2Qty,
          discount_frac: this.reentryDiscount,
          risk_share: this.reentryShare,
          same_stop_loss: stopLoss,
          cancel_if: ['SL_HIT', 'TP1_HIT', 'stale_cap'],
          recorded_at: new Date().toISOString(),
        },
      };
      await this.prisma.signal.update({ where: { id: signal.id }, data: { metadata } });
    } catch (e: any) {
      this.logger.debug(`autoexec shadow reentry failed: ${e?.message?.slice(0, 80)}`);
    }
  }

  /** Alerte utilisateur sur l'outcome MT5 — notification persistée +
   *  stream SSE. Fire-and-forget : une notif qui échoue ne casse pas le run. */
  private _notify(userId: string, type: 'POSITION' | 'ALERT', title: string, message: string, data?: Record<string, any>) {
    try {
      this.notifications.push({ userId, type, title, message, data });
    } catch (e: any) {
      this.logger.debug(`autoexec notify failed: ${e?.message?.slice(0, 80)}`);
    }
  }
}
