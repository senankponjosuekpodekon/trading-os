import { Injectable, Inject, Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { PrismaService, PrismaSystemService } from '../prisma/prisma.service';
import { SignalExecutionService } from './signal-execution.service';
import { CandleRepository, Candle as RepoCandle } from './candle.repository';
import { resolveIntrabarOrder, Candle, Direction, PriceLevels, TouchType } from './intrabar-resolution';
import { deriveSignalOutcome, computeMaxAdverseExcursion, SignalExecutionStatus } from './signal-status';
import { SignalExecutionStatus as PrismaSignalExecutionStatus } from '@prisma/client';
import { FeatureStoreService } from './feature-store.service';
import { AutoTraderService } from './auto-trader.service';
import { EngineHttpService } from '../engine/engine-http.service';
import { Mt5Connector } from '../execution/mt5.connector';

const DEFAULT_PARTIAL_EXIT_PCT = 33.3;
// Zone d'entrée : le prix manque l'entrée de 0.37% en médiane (47% < 0.3%)
// → buffer asymétrique proportionnel à l'ATR (0.5×ATR, borné 0.15%–2%)
// dans le sens adverse : fill légèrement moins bon mais convertit ~la
// moitié des EXPIRED en vrais trades. Fallback fixe si pas assez de bougies.
const ENTRY_ZONE_FALLBACK_PCT = 0.005;
const ENTRY_ZONE_MIN_PCT = 0.0015;
const ENTRY_ZONE_MAX_PCT = 0.02;
const ENTRY_ZONE_ATR_COEF = 0.5;
// Trailing post-TP1 : après le breakeven, le stop suit le close à
// k×ATR — remplace le TP3 jamais atteint (0 cas historiques) par une
// sortie dynamique qui laisse courir les winners.
const TRAIL_ATR_MULT = 1.5;

@Injectable()
export class SignalTrackerService {
  private readonly logger = new Logger(SignalTrackerService.name);
  // Lock distribué : processActiveSignals peut être déclenché par le cron,
  // l'event candle.closed et le webhook HTTP — et par plusieurs instances
  // API. Sans verrou partagé, deux runs concurrents créent des events en
  // double et des updates d'outcome contradictoires.
  private readonly redis = new Redis(
    process.env.REDIS_URL ?? 'redis://localhost:6379',
    { lazyConnect: true, maxRetriesPerRequest: 1 },
  );
  private static readonly LOCK_KEY = 'lock:signal-tracker';
  private static readonly LOCK_TTL_S = 300;
  private readonly lockValue = `${process.pid}-${Math.random().toString(36).slice(2)}`;

  constructor(
    private readonly prisma: PrismaService,
    @Inject('CandleRepository') private readonly candles: CandleRepository,
    private readonly executionService: SignalExecutionService,
    private readonly featureStore: FeatureStoreService,
    private readonly autoTrader: AutoTraderService,
    private readonly engineHttp: EngineHttpService,
    private readonly prismaSystem: PrismaSystemService,
    private readonly mt5: Mt5Connector,
  ) {}

  // Notifie la Market Memory engine de l'outcome — fire-and-forget,
  // l'échec ne doit jamais bloquer la résolution du signal.
  private _resolveMemory(signalId: string, outcome: string, pnlPct: number | null): void {
    void this.engineHttp.post('/memory/resolve', {
      pattern_id: signalId,
      outcome,
      pnl_pct: pnlPct ?? 0,
    }, { timeout: 3000 }).catch((err) => {
      this.logger.debug(`market_memory resolve failed for ${signalId}: ${(err as Error)?.message}`);
    });
  }

  private async _acquireLock(): Promise<boolean> {
    try {
      const res = await this.redis.set(
        SignalTrackerService.LOCK_KEY,
        this.lockValue,
        'EX',
        SignalTrackerService.LOCK_TTL_S,
        'NX',
      );
      return res === 'OK';
    } catch {
      // Redis indisponible → fail-open (mieux vaut un éventuel doublon
      // protégé par l'unique index qu'un tracker complètement arrêté)
      return true;
    }
  }

  private async _releaseLock(): Promise<void> {
    try {
      // Ne supprime que si c'est bien notre lock (pas celui d'un autre
      // processus qui aurait pris la main après expiration du TTL)
      await this.redis.eval(
        `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`,
        1,
        SignalTrackerService.LOCK_KEY,
        this.lockValue,
      );
    } catch {
      // best-effort — le TTL purge de toute façon
    }
  }

  async processActiveSignals(limit = 200): Promise<void> {
    if (!(await this._acquireLock())) {
      this.logger.log('SignalTracker déjà en cours sur une autre instance — skip');
      return;
    }
    try {
      await this._processActiveSignalsLocked(limit);
    } finally {
      await this._releaseLock();
    }
  }

  private async _processActiveSignalsLocked(limit = 200): Promise<void> {
    const active = await this.prisma.signal.findMany({
      where: { executionStatus: { in: ['PENDING', 'ACTIVE'] } },
      select: { id: true },
      take: limit,
      orderBy: { createdAt: 'asc' },
    });

    this.logger.log(`Backfill ${active.length} signaux à traiter`);

    for (let i = 0; i < active.length; i++) {
      try {
        await this.processSignal(active[i].id);
      } catch (err) {
        this.logger.error(`Échec du tracking pour le signal ${active[i].id}`, err as Error);
      }
      if ((i + 1) % 10 === 0 || i === active.length - 1) {
        this.logger.log(`Backfill ${i + 1}/${active.length} terminé`);
      }
    }
  }

  async processSignal(signalId: string): Promise<void> {
    const signal = await this.prisma.signal.findUniqueOrThrow({
      where: { id: signalId },
      include: { executionEvents: true, asset: true },
    });

    if (['CLOSED_WIN', 'CLOSED_LOSS', 'CLOSED_BREAKEVEN', 'EXPIRED'].includes(signal.executionStatus)) {
      return;
    }

    const since = signal.lastProcessedCandle ?? signal.createdAt;
    // Fenêtre de fetch : pour un signal PENDING, expiresAt n'est plus une
    // mort mais un garde-fou — la validité est structurelle (SL touché,
    // TP1 atteint sans entrée). On borne quand même à 4× le TTL + 1 bougie
    // pour ne pas fetcher des semaines de bougies sur les signaux morts.
    const hardCapMs = signal.expiresAt
      ? signal.createdAt.getTime() + 4 * (signal.expiresAt.getTime() - signal.createdAt.getTime())
      : 0;
    // Garde-fou global : la fenêtre de traitement (jusqu'à 4× TTL) est
    // entièrement consommée — le signal est mort quel que soit son état.
    // Sans ça, la dernière bougie de la fenêtre `until` est refetch à chaque
    // run (newCandles jamais vide) et le chemin d'expiration n'est jamais
    // atteint — zombie traité à chaque minute + blocage de la dédup.
    // lastProcessedCandle est un openTime de bougie : s'il dépasse le cap,
    // l'horloge réelle est aussi passée — pas besoin de Date.now().
    if (hardCapMs && signal.lastProcessedCandle && signal.lastProcessedCandle.getTime() >= hardCapMs) {
      const meta = (signal.metadata as any) ?? {};
      try {
        await this.prisma.signalExecutionEvent.createMany({
          data: [{ signalId, type: 'EXPIRED', price: signal.entryPrice ?? 0, candleTime: new Date(), candleTimeframe: signal.timeframe }],
          skipDuplicates: true,
        });
      } catch { /* event déjà présent — l'essentiel est de clôturer le signal */ }
      await this.prisma.signal.update({
        where: { id: signalId },
        data: {
          executionStatus: 'EXPIRED',
          status: 'INVALIDATED',
          isActive: false,
          metadata: { ...meta, expire_reason: 'stale_cap' } as any,
        },
      });
      await Promise.resolve(this.featureStore.attachOutcome(signalId, 'EXPIRED', null)).catch(() => {});
      this._resolveMemory(signalId, 'EXPIRED', null);
      return;
    }
    const until = signal.expiresAt
      ? new Date(hardCapMs + this._timeframeMs(signal.timeframe))
      : undefined;
    const priceSource = (signal.metadata as any)?.price_source ?? undefined;
    const fetched = (await this.candles.getSince(signal.asset.symbol, signal.timeframe, since, until, priceSource)) as RepoCandle[];
    // Certains providers (Yahoo) alignent les bougies sur des bornes pleines
    // et renvoient des bougies dont l'open PRÉCÈDE la création du signal —
    // leur high/low contient du passé pré-signal et fermait le signal à tort
    // (ex: SL_HIT sur une bougie de 12:00 pour un signal créé à 15:44).
    const createdMs = signal.createdAt.getTime();
    const newCandles = fetched.filter((c) => c.openTime >= createdMs);
    if (newCandles.length === 0) {
      // Aucune bougie disponible mais signal expiré → clôturer quand même
      // sinon il reste PENDING/ACTIVE indéfiniment et bloque la dédup scan.
      if (signal.expiresAt && signal.expiresAt.getTime() < Date.now()) {
        await this.prisma.signalExecutionEvent.create({
          data: { signalId: signal.id, type: 'EXPIRED', price: signal.entryPrice ?? 0, candleTime: signal.expiresAt, candleTimeframe: signal.timeframe },
        }).catch(() => {});
        await this.prisma.signal.update({
          where: { id: signal.id },
          data: { executionStatus: 'EXPIRED', isActive: false },
        });
        await Promise.resolve(this.featureStore.attachOutcome(signal.id, 'EXPIRED', null)).catch(() => {});
        this._resolveMemory(signal.id, 'EXPIRED', null);
      }
      return;
    }

    const direction: Direction = signal.signal === 'BUY' ? 'LONG' : 'SHORT';
    let entryAlreadyHit = signal.executionEvents.some((e) => e.type === 'ENTRY_HIT');
    let currentSL = Number(signal.currentStopLoss ?? signal.stopLoss);
    const takeProfits = [signal.takeProfit1, signal.takeProfit2, signal.takeProfit3]
      .filter((v) => v != null)
      .map(Number);
    let worstPrice = signal.worstExcursionPrice != null ? Number(signal.worstExcursionPrice) : null;

    const entryBase = signal.entryPrice ? Number(signal.entryPrice) : 0;
    const bufferPct = this._entryBufferPct(newCandles, entryBase);
    const entryLow = direction === 'SHORT' ? entryBase * (1 - bufferPct) : entryBase;
    const entryHigh = direction === 'LONG' ? entryBase * (1 + bufferPct) : entryBase;

    let expired = false;
    // Trailing actif dès qu'un TP a été touché (reprise après restart).
    let tpTouched = signal.executionEvents.some((e) => e.type.startsWith('TP'));
    for (let ci = 0; ci < newCandles.length; ci++) {
      if (expired) break;  // Un seul event EXPIRED — sinon duplication massive par bougie restante
      const raw = newCandles[ci];
      const candle: Candle = { openTime: raw.openTime, open: raw.open, high: raw.high, low: raw.low, close: raw.close };
      const atrNow = tpTouched ? this._atrAbs(newCandles, ci) : null;
      let slImproved = false;

      // Pré-fetch AVANT la transaction : un fetch externe dans une tx
      // ouverte retient les locks Postgres inutilement. lowerTf n'est
      // utilisé que dans la branche où entryAlreadyHit est déjà vrai.
      const lowerTf = entryAlreadyHit
        ? await this.candles.getLowerTimeframeWindow?.(signal.asset.symbol, signal.timeframe, candle.openTime)
        : undefined;

      await this.prisma.$transaction(async (tx) => {
        if (!entryAlreadyHit) {
          const entryTouched = candle.low <= entryHigh && candle.high >= entryLow;
          if (entryTouched) {
            await tx.signalExecutionEvent.createMany({
              data: [{ signalId, type: 'ENTRY_HIT', price: candle.close, candleTime: new Date(candle.openTime), candleTimeframe: signal.timeframe }],
              skipDuplicates: true,
            });
            entryAlreadyHit = true;
            worstPrice = candle.close;
            await tx.signal.update({ where: { id: signalId }, data: { executionStatus: 'ACTIVE', worstExcursionPrice: candle.close } });
          }

          // Validité structurelle du signal PENDING — conditions, pas
          // horloge. La thèse ne meurt que si :
          //   a) le SL est touché sans entrée (setup raté), ou
          //   b) TP1 est atteint sans entrée (move parti sans nous).
          // Un prix qui repasse sous l'entrée sans toucher le SL ne tue
          // PAS le signal — l'entrée reste prenable (et inversement pour
          // un SELL). expiresAt n'est qu'un garde-fou : cap à 4× le TTL
          // original pour ne pas traîner un signal mort indéfiniment.
          if (!entryAlreadyHit) {
            const slPrice = signal.stopLoss != null ? Number(signal.stopLoss) : null;
            const tp1Price = takeProfits.length ? takeProfits[0] : null;
            let expireReason: string | null = null;
            if (slPrice != null && (direction === 'LONG' ? candle.low <= slPrice : candle.high >= slPrice)) {
              expireReason = 'invalidated_by_stop';
            } else if (tp1Price != null && (direction === 'LONG' ? candle.high >= tp1Price : candle.low <= tp1Price)) {
              expireReason = 'missed_move';
            } else if (hardCapMs && candle.openTime >= hardCapMs) {
              expireReason = 'stale_cap';
            }
            if (expireReason) {
              const meta = (signal.metadata as any) ?? {};
              await tx.signalExecutionEvent.createMany({
                data: [{ signalId, type: 'EXPIRED', price: candle.close, candleTime: new Date(candle.openTime), candleTimeframe: signal.timeframe }],
                skipDuplicates: true,
              });
              await tx.signal.update({
                where: { id: signalId },
                data: {
                  executionStatus: 'EXPIRED',
                  // Sans ces deux champs le signal restait ACTIVE/isActive et
                  // bloquait indéfiniment la dédup des scans suivants.
                  status: 'INVALIDATED',
                  isActive: false,
                  lastProcessedCandle: new Date(candle.openTime),
                  metadata: { ...meta, expire_reason: expireReason } as any,
                },
              });
              await this.featureStore.attachOutcome(signalId, 'EXPIRED', null);
              this._resolveMemory(signalId, 'EXPIRED', null);
              expired = true;
              return;
            }
          }
          await tx.signal.update({ where: { id: signalId }, data: { lastProcessedCandle: new Date(candle.openTime) } });
          return;
        }

        const adverseCandidate = direction === 'LONG' ? candle.low : candle.high;
        if (worstPrice === null || (direction === 'LONG' ? adverseCandidate < worstPrice : adverseCandidate > worstPrice)) {
          worstPrice = adverseCandidate;
          await tx.signal.update({ where: { id: signalId }, data: { worstExcursionPrice: worstPrice } });
        }

        const levels: PriceLevels = { entryLow, entryHigh, stopLoss: currentSL, takeProfits };
        const result = resolveIntrabarOrder(direction, levels, candle, lowerTf as Candle[] | undefined);

        for (const touch of result.order) {
          const type = (touch === 'SL' ? 'SL_HIT' : `${touch}_HIT`) as 'SL_HIT' | 'TP1_HIT' | 'TP2_HIT' | 'TP3_HIT';
          const price = touch === 'SL' ? currentSL : takeProfits[Number(touch.replace('TP', '')) - 1];
          // TP touché → sécuriser le reste : TP1 → SL à l'entrée,
          // TP2 → SL à TP1, TP3 → SL à TP2 (jamais en recul).
          if (touch !== 'SL') {
            tpTouched = true;
            const tpIdx = Number(touch.replace('TP', '')) - 1;
            const newSL = tpIdx === 0 ? entryBase : takeProfits[tpIdx - 1];
            const improves = direction === 'LONG' ? newSL > currentSL : newSL < currentSL;
            if (improves) {
              currentSL = newSL;
              slImproved = true;
              await tx.signal.update({ where: { id: signalId }, data: { currentStopLoss: currentSL } });
            }
          }
          // Un doublon (même signal+type+candle) ne doit pas faire
          // rollback la transaction : sinon lastProcessedCandle n'avance
          // jamais et la bougie est re-traitée en boucle (spam d'erreurs).
          await tx.signalExecutionEvent.createMany({
            data: [{
              signalId,
              type,
              price,
              sizePct: touch === 'SL' ? 100 : DEFAULT_PARTIAL_EXIT_PCT,
              candleTime: new Date(candle.openTime),
              candleTimeframe: signal.timeframe,
              resolvedBy: result.method,
            }],
            skipDuplicates: true,
          });
          if (touch === 'SL') break;
        }

        // Trailing post-TP : évalué à la clôture de la bougie → effectif
        // dès la suivante. Ne recule jamais (LONG: max, SHORT: min).
        if (tpTouched && atrNow && atrNow > 0) {
          const trail = direction === 'LONG'
            ? candle.close - TRAIL_ATR_MULT * atrNow
            : candle.close + TRAIL_ATR_MULT * atrNow;
          const improves = direction === 'LONG' ? trail > currentSL : trail < currentSL;
          if (improves) {
            currentSL = trail;
            slImproved = true;
            await tx.signal.update({ where: { id: signalId }, data: { currentStopLoss: currentSL } });
          }
        }

        await tx.signal.update({ where: { id: signalId }, data: { lastProcessedCandle: new Date(candle.openTime) } });
      }, { timeout: 20_000, maxWait: 10_000 });

      // Propager le SL amélioré chez le broker SI une position live est
      // liée à ce signal — sinon le trailing ne protège que la théorie.
      // Hors transaction : l'appel bridge ne doit pas retenir les locks.
      if (slImproved) await this._propagateBrokerSL(signal, currentSL);
    }

    // AutoPilot : portfolio PAPER piloté par les events réels (best-effort)
    await this.autoTrader.processPendingEvents();

    await this.recalculateOutcome(signalId, direction, worstPrice, newCandles);
  }

  // ATR(14) des bougies récentes → taille de zone proportionnelle à la volatilité
  private _timeframeMs(tf: string | null | undefined): number {
    const map: Record<string, number> = {
      '1m': 60_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000,
      '1h': 3_600_000, '2h': 7_200_000, '4h': 14_400_000, '1d': 86_400_000,
    };
    return map[tf ?? ''] ?? 3_600_000;
  }

  // Pousse le SL amélioré chez Deriv uniquement si une position LIVE
  // existe pour ce signal — best-effort : un échec bridge n'invalide
  // pas l'état interne (le stop reste correct côté tracking).
  private async _propagateBrokerSL(signal: any, sl: number): Promise<void> {
    try {
      const livePos = await this.prismaSystem.position.findFirst({
        where: { signalId: signal.id, status: 'OPEN', portfolio: { type: 'LIVE' } },
        select: { id: true },
      });
      if (!livePos) return;
      await this.mt5.modifyStops(signal.asset.symbol, sl);
      this.logger.log(`Broker SL propagé : ${signal.asset.symbol} → ${sl}`);
    } catch (e: any) {
      this.logger.warn(`Propagation SL broker échouée ${signal.asset?.symbol}: ${e?.message?.slice(0, 120)}`);
    }
  }

  // ATR absolu (unités prix) sur les ≤14 bougies se terminant à endIdx —
  // utilisé par le trailing post-TP. Null si <2 bougies de recul.
  private _atrAbs(candles: { high: number; low: number; close: number }[], endIdx: number): number | null {
    const from = Math.max(1, endIdx - 13);
    if (endIdx - from < 1) return null;
    let sum = 0, n = 0;
    for (let i = from; i <= endIdx; i++) {
      const c = candles[i], p = candles[i - 1];
      sum += Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
      n++;
    }
    return n > 0 ? sum / n : null;
  }

  private _entryBufferPct(candles: RepoCandle[], entryBase: number): number {
    if (entryBase <= 0 || candles.length < 5) return ENTRY_ZONE_FALLBACK_PCT;
    const recent = candles.slice(-14);
    let sum = 0;
    for (let i = 1; i < recent.length; i++) {
      const c = recent[i];
      const p = recent[i - 1];
      sum += Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
    }
    const atrPct = sum / (recent.length - 1) / entryBase;
    return Math.min(Math.max(ENTRY_ZONE_ATR_COEF * atrPct, ENTRY_ZONE_MIN_PCT), ENTRY_ZONE_MAX_PCT);
  }

  private async recalculateOutcome(signalId: string, direction: Direction, worstPrice: number | null, candles: RepoCandle[]): Promise<void> {
    const updated = await this.prisma.signal.findUniqueOrThrow({ where: { id: signalId }, include: { executionEvents: true } });
    const entryEvent = updated.executionEvents.find((e) => e.type === 'ENTRY_HIT');
    if (!entryEvent) return;

    const outcome = deriveSignalOutcome(Number(entryEvent.price), direction, updated.executionEvents as any);
    const mae = worstPrice !== null ? computeMaxAdverseExcursion(Number(entryEvent.price), direction, worstPrice) : null;

    // Calculer MFE (Maximum Favorable Excursion) — prix le plus favorable atteint
    const favorablePrice = direction === 'LONG'
      ? Math.max(...candles.map(c => c.high))
      : Math.min(...candles.map(c => c.low));
    const mfe = direction === 'LONG'
      ? ((favorablePrice - Number(entryEvent.price)) / Number(entryEvent.price)) * 100
      : ((Number(entryEvent.price) - favorablePrice) / Number(entryEvent.price)) * 100;

    await this.prisma.signal.update({
      where: { id: signalId },
      data: {
        executionStatus: outcome.status as PrismaSignalExecutionStatus,
        // status reflète la résolution — sinon tout reste 'ACTIVE' à vie
        status: outcome.status === 'EXPIRED' ? 'INVALIDATED'
          : outcome.status === 'ACTIVE' || outcome.status === 'PENDING' ? outcome.status : 'CLOSED',
        isActive: outcome.status === 'ACTIVE' || outcome.status === 'PENDING',
        ...(outcome.pnlPct !== null ? { finalPnlPct: outcome.pnlPct } : {}),
        ...(mae !== null ? { maxAdverseExcursionPct: mae } : {}),
        maxFavorableExcursionPct: mfe,
      },
    });

    // Propage l'outcome vers signal_features pour l'entraînement ML —
    // le scorer n'apprend que sur WIN_TP1/WIN_TP2/LOSS_SL
    const types = updated.executionEvents.map((e) => e.type);
    const label =
      outcome.status === 'CLOSED_WIN'
        ? types.some((t) => t === 'TP2_HIT' || t === 'TP3_HIT') ? 'WIN_TP2' : 'WIN_TP1'
        : outcome.status === 'CLOSED_LOSS' ? 'LOSS_SL'
        : outcome.status === 'EXPIRED' ? 'EXPIRED'
        : null;
    if (label) {
      await this.featureStore.attachOutcome(signalId, label, outcome.pnlPct);
      this._resolveMemory(signalId, label, outcome.pnlPct);
    }
  }
}
