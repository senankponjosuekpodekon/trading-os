import { Injectable, Logger, BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { createHash } from 'crypto';
import { ExchangeConnector, OrderParams, OrderResult, BalanceResult } from './interfaces/exchange-connector.interface';
import { ExchangeName } from '../exchange-connections/dto/exchange-connection.dto';
import { Mt5Contract, Mt5SizingError, unitsToLots, validateStops, riskToStop, marginRequired } from './mt5-sizing';

/**
 * MT5 Connector — dialogue avec le bridge Wine tools/mt5-bridge/server.py.
 *
 * Architecture:
 *   NestJS (this connector) → HTTP+Bearer → bridge (:5555) → terminal MT5 (Wine)
 *
 * Le bridge gère UN SEUL compte broker (MT5_LOGIN/PASSWORD/SERVER dans
 * /etc/mt5-bridge.env sur le VPS). Les paramètres apiKey/apiSecret de
 * l'interface ExchangeConnector sont donc ignorés — la connexion
 * "exchange" enregistrée par l'utilisateur pointe vers ce compte partagé.
 *
 * Env : MT5_BRIDGE_URL + MT5_BRIDGE_TOKEN (partagés avec l'engine).
 */

/** Tag de réconciliation dérivé de la clé d'idempotence — inscrit dans le
 *  comment MT5 de l'ordre, retrouvé tel quel dans les deals. Bien plus fiable
 *  que le filtrage temporel (l'horloge deal est celle du serveur broker). */
export function mt5TagFromIdempotencyKey(key: string): string {
  return ('tos:' + createHash('sha256').update(key).digest('hex').slice(0, 20)).slice(0, 31);
}

@Injectable()
export class Mt5Connector implements ExchangeConnector {
  readonly exchange = ExchangeName.MT5;
  private readonly logger = new Logger(Mt5Connector.name);
  private readonly bridgeUrl: string;
  private readonly headers: Record<string, string>;

  constructor(private config: ConfigService) {
    this.bridgeUrl =
      this.config.get<string>('MT5_BRIDGE_URL') || 'http://localhost:5555';
    const token = this.config.get<string>('MT5_BRIDGE_TOKEN') || '';
    this.headers = { Authorization: `Bearer ${token}` };
  }

  async placeOrder(_login: string, _password: string, params: OrderParams): Promise<OrderResult> {
    const symbol = await this.resolveSymbol(params.symbol);

    const isLimit = params.type === 'LIMIT';
    if (params.type !== 'MARKET' && !isLimit) {
      throw new BadRequestException(
        `MT5: seuls les ordres MARKET et LIMIT sont supportés (type=${params.type}).`
      );
    }
    // LIMIT = ordre en attente côté broker : opt-in (API ET bridge), SL et prix obligatoires.
    if (isLimit) {
      if (process.env.MT5_ALLOW_PENDING !== '1') {
        throw new BadRequestException('MT5: ordres LIMIT désactivés (MT5_ALLOW_PENDING=1 requis).');
      }
      if (!params.price || !Number.isFinite(params.price) || params.price <= 0 || !params.stopPrice) {
        throw new BadRequestException('MT5: un ordre LIMIT exige price et stopLoss.');
      }
      const { data: health } = await axios.get(`${this.bridgeUrl}/health`, {
        timeout: 10000, headers: this.headers,
      });
      if (health?.protocol_version !== 2 || health?.capabilities?.pending_limit !== true
        || health?.account_mode !== 'DEMO' || health?.identity_matches !== true) {
        throw new ServiceUnavailableException('MT5: bridge incompatible ou non vérifié pour LIMIT');
      }
    }

    // 1. Specs broker réelles — fail-closed : pas de sizing sans contrat.
    const contract = await this._getContract(symbol);
    // 2. quantity = unités de base → lots (floor au volume_step, jamais plus)
    const volume = unitsToLots(params.quantity, contract);
    // 3. Tick courant : référence pour la distance SL/TP (stops_level)
    const quote = await this._getQuote(symbol);
    const referencePrice = params.side === 'BUY' ? quote.ask : quote.bid;
    const sl = params.stopPrice;
    const tp = params.takeProfit;
    if (isLimit && (params.side === 'BUY' ? params.price! >= quote.ask : params.price! <= quote.bid)) {
      throw new BadRequestException('MT5: prix LIMIT non passif');
    }
    validateStops(params.side, isLimit ? params.price! : referencePrice, sl, tp, contract);
    // 4. Marge : seulement si le broker publie une marge fixe par lot ;
    //    mode flottant (forex) → on laisse le broker rejeter.
    const margin = marginRequired(volume, contract);
    if (margin !== null) {
      const account = await this._getAccount();
      if (margin > account.margin_free) {
        throw new BadRequestException(
          `MT5: marge insuffisante — requis ${margin} ${contract.currency_margin ?? ''}, ` +
          `disponible ${account.margin_free}`
        );
      }
    }

    const body: any = { symbol, side: params.side, volume };
    if (isLimit) {
      body.type = 'LIMIT';
      body.price = params.price;
      body.expiration_min = parseInt(process.env.MT5_LIMIT_EXPIRATION_MIN ?? '60', 10);
    }
    if (params.clientTag) body.comment = params.clientTag;
    if (sl) body.sl = sl;
    if (tp) body.tp = tp;

    const sentAt = Date.now();
    try {
      const res = await axios.post(`${this.bridgeUrl}/order`, body, {
        timeout: 20000,
        headers: this.headers,
      });

      const d = res.data;
      if (d.error) {
        throw new BadRequestException(`MT5: ${d.error}`);
      }

      if (isLimit && (d.pending !== true || d.filled !== false || !d.order)) {
        throw new ServiceUnavailableException('MT5: réponse LIMIT inattendue, réconciliation nécessaire');
      }
      if (isLimit) {
        // Ordre posé, pas exécuté : aucun fill prouvé (quantité 0) → la position
        // reste PENDING jusqu'à confirmation par la réconciliation.
        return {
          orderId: String(d.order ?? `mt5-${Date.now()}`),
          symbol: params.symbol,
          side: params.side,
          type: params.type,
          status: 'NEW',
          executedQty: '0',
          avgPrice: '0',
          transactTime: Date.now(),
          exchange: ExchangeName.MT5,
          raw: { mt5_order: d.order, mt5_symbol: symbol, lots: volume, pending: true, expires_in_min: d.expires_in_min },
        };
      }

      const ticket = d.order || d.deal || `mt5-${Date.now()}`;
      // Convention : executedQty est en UNITÉS DE BASE partout hors du
      // connecteur (positions.service calcule le P&L par unité). Le
      // broker répond en lots → conversion via contract_size.
      const executedLots = Number(d.volume ?? volume) || 0;
      return {
        orderId: String(ticket),
        symbol: params.symbol,
        side: params.side,
        type: params.type,
        status: 'FILLED',
        executedQty: String(executedLots * contract.contract_size),
        avgPrice: String(d.price ?? 0),
        transactTime: Date.now(),
        exchange: ExchangeName.MT5,
        raw: {
          mt5_order: d.order,
          mt5_deal: d.deal,
          mt5_symbol: symbol,
          lots: volume,
          executedLots,
          riskToStop: riskToStop(volume, referencePrice, sl, contract),
          reconciled: false,
        },
      };
    } catch (err: any) {
      // Réponse incertaine (timeout, 5xx) : l'ordre a peut-être été
      // exécuté côté broker. Avant de remonter l'échec — et surtout avant
      // tout retry — on réconcilie via l'historique des deals récents.
      if (err instanceof BadRequestException) throw err;
      const reconciled = await this._reconcileFill(symbol, sentAt, params.clientTag).catch(() => null);
      if (reconciled) {
        this.logger.warn(`MT5 order reconciled from deal history: ${reconciled.orderId}`);
        return reconciled;
      }
      this._rethrow(err, 'order');
    }
  }

  /** Version publique de la réconciliation par deals — utilisée par le
   *  worker de réconciliation du ledger (executions orphelines). */
  async findRecentFill(appSymbol: string, sentAtMs: number, tag?: string): Promise<OrderResult | null> {
    const symbol = await this.resolveSymbol(appSymbol);
    return this._reconcileFill(symbol, sentAtMs, tag);
  }

  /** Après une réponse incertaine, cherche le deal correspondant dans
   *  l'historique récent (magic trading-os + symbole). Retourne null si
   *  rien ne prouve le fill — jamais de retry automatique aveugle. */
  private async _reconcileFill(symbol: string, sentAt: number, tag?: string): Promise<OrderResult | null> {
    const from = new Date(sentAt - 60_000).toISOString();
    const to = new Date(Date.now() + 1000).toISOString();
    const res = await axios.get(`${this.bridgeUrl}/history/deals`, {
      params: { from, to, limit: 50 },
      timeout: 10000,
      headers: this.headers,
    });
    const items = res.data?.items;
    if (!Array.isArray(items)) return null;
    // Uniquement les deals d'OUVERTURE (entry IN) : sans ce filtre, un deal
    // de clôture ou l'ordre d'un autre signal sur le même symbole serait
    // attribué à tort à cet ordre.
    // Quand l'ordre porte un tag (clé d'idempotence dans le comment), le
    // matching exact par commentaire prime : il est insensible au skew
    // d'horloge broker. Fallback temporel sinon, tolérance 2s.
    const tagged = tag
      ? items.filter((d: any) =>
          d.symbol === symbol && d.magic === '20261118' &&
          (d.entry === 0 || d.entry === 'IN') && d.comment === tag)
      : [];
    const candidates = tagged.length > 0
      ? tagged
      : items.filter((d: any) =>
          d.symbol === symbol && d.magic === '20261118' &&
          (d.entry === 0 || d.entry === 'IN') &&
          typeof d.time_msc === 'number' && d.time_msc >= sentAt - 2_000);
    // Split fills : MT5 peut exécuter un ordre en plusieurs deals d'ouverture
    // partageant le même broker order id — on agrège au lieu de rejeter.
    // En revanche des order ids distincts = vraie ambiguïté → null.
    const orderIds = new Set(candidates.map((d: any) => String(d.order ?? d.ticket)));
    if (orderIds.size !== 1) return null;
    const totalVolume = candidates.reduce((acc: number, d: any) => acc + (Number(d.volume) || 0), 0);
    const first = candidates[0];
    const deal = totalVolume > 0 && candidates.length > 1
      ? {
          ...first,
          volume: totalVolume,
          price: candidates.reduce((acc: number, d: any) => acc + (Number(d.price) || 0) * (Number(d.volume) || 0), 0) / totalVolume,
        }
      : first;
    // Convention : executedQty en UNITÉS DE BASE (le deal broker est en
    // lots) — la clôture positions calcule le P&L par unité. Sans le
    // contract_size, impossible de convertir → on ne réconcilie pas
    // (le worker réessaiera plutôt que de persister un volume faux).
    const contract = await this._getContract(symbol);
    const dealLots = Number(deal.volume ?? 0) || 0;
    return {
      orderId: String(deal.order ?? deal.ticket),
      symbol,
      side: deal.type === 0 ? 'BUY' : 'SELL',
      type: 'MARKET',
      status: 'FILLED',
      executedQty: String(dealLots * contract.contract_size),
      avgPrice: String(deal.price ?? 0),
      transactTime: deal.time_msc,
      exchange: ExchangeName.MT5,
      positionId: deal.position_id != null ? String(deal.position_id) : undefined,
      raw: { mt5_deal: deal.ticket, mt5_order: deal.order, mt5_position: deal.position_id, executedLots: dealLots, reconciled: true },
    };
  }

  private async _getContract(symbol: string): Promise<Mt5Contract> {
    try {
      const res = await axios.get(`${this.bridgeUrl}/contract/${encodeURIComponent(symbol)}`, {
        timeout: 10000, headers: this.headers,
      });
      if (res.data?.error) {
        throw new BadRequestException(`MT5: contrat ${symbol} indisponible (${res.data.error})`);
      }
      return res.data as Mt5Contract;
    } catch (err: any) {
      this._rethrow(err, 'contract');
    }
  }

  private async _getQuote(symbol: string): Promise<{ bid: number; ask: number }> {
    try {
      const res = await axios.get(`${this.bridgeUrl}/quote/${encodeURIComponent(symbol)}`, {
        timeout: 10000, headers: this.headers,
      });
      const d = res.data;
      if (d.error || !(d.bid > 0) || !(d.ask > 0)) {
        throw new ServiceUnavailableException(`MT5: pas de cotation live pour ${symbol}`);
      }
      return { bid: d.bid, ask: d.ask };
    } catch (err: any) {
      this._rethrow(err, 'quote');
    }
  }

  async calculateRiskQuantity(
    appSymbol: string,
    entry: number,
    stopLoss: number,
    riskPct: number,
    side: 'BUY' | 'SELL' = 'BUY',
  ): Promise<number> {
    if (!Number.isFinite(entry) || !Number.isFinite(stopLoss) || !Number.isFinite(riskPct) || riskPct <= 0 || riskPct > 5) {
      throw new BadRequestException('MT5: paramètres de risque invalides');
    }
    const symbol = await this.resolveSymbol(appSymbol);
    const contract = await this._getContract(symbol);
    if (!contract.tick_value || !contract.tick_size || contract.tick_value <= 0 || contract.tick_size <= 0) {
      throw new BadRequestException('MT5: tick_value/tick_size requis pour le sizing au risque');
    }
    const account = await this._getAccount();
    const riskCash = account.equity * (riskPct / 100);
    // Market orders fill at the adverse side of the book. Using the executable
    // price rather than the historical signal entry prevents a fast-moving
    // market from silently inflating risk beyond the configured budget.
    const quote = await this._getQuote(symbol);
    const executablePrice = side === 'BUY' ? quote.ask : quote.bid;
    const referencePrice = Number.isFinite(executablePrice) && executablePrice > 0
      ? executablePrice
      : entry;
    const stopDistance = side === 'BUY'
      ? referencePrice - stopLoss
      : stopLoss - referencePrice;
    const lossPerLot = Math.max(stopDistance, 0) / contract.tick_size * contract.tick_value;
    if (!(riskCash > 0) || !(lossPerLot > 0) || stopDistance <= 0) {
      throw new BadRequestException('MT5: risque ou distance stop invalide');
    }
    const rawLots = riskCash / lossPerLot;
    const lots = Math.floor(rawLots / contract.volume_step) * contract.volume_step;
    const roundedLots = Number(lots.toFixed(8));
    if (roundedLots < contract.volume_min) {
      throw new BadRequestException('MT5: risque inférieur au volume minimum broker');
    }
    if (roundedLots > contract.volume_max) {
      throw new BadRequestException('MT5: risque supérieur au volume maximum broker');
    }
    // Convert the exact lots back to base units without rounding twice; the
    // downstream unitsToLots() conversion must reconstruct the same lot count.
    return Number((roundedLots * contract.contract_size).toFixed(6));
  }

  private async _getAccount(): Promise<{ margin_free: number; equity: number }> {
    try {
      const res = await axios.get(`${this.bridgeUrl}/account`, {
        timeout: 10000, headers: this.headers,
      });
      if (res.data?.error) {
        throw new ServiceUnavailableException(`MT5: compte indisponible (${res.data.error})`);
      }
      const equity = Number(res.data.equity ?? res.data.balance) || 0;
      return { margin_free: Number(res.data.margin_free) || 0, equity };
    } catch (err: any) {
      this._rethrow(err, 'account');
    }
  }

  async getAccountBalance(_login: string, _password: string): Promise<BalanceResult[]> {
    try {
      const res = await axios.get(`${this.bridgeUrl}/account`, {
        timeout: 10000,
        headers: this.headers,
      });
      const d = res.data;
      if (d.error) {
        throw new BadRequestException(`MT5: ${d.error}`);
      }
      return [{
        asset: d.currency || 'USD',
        free: String(d.margin_free ?? d.balance ?? 0),
        locked: String(d.margin ?? 0),
      }];
    } catch (err: any) {
      this._rethrow(err, 'balance');
    }
  }

  /**
   * Gestion directe des positions MT5 (compte partagé du bridge).
   * Le magic 20261118 est TOUJOURS transmis — /close et /modify refusent
   * de toucher des positions qui ne viennent pas de trading-os.
   */
  async getTickerPrice(_login: string, _password: string, appSymbol: string): Promise<number | null> {
    const res = await axios.get(
      `${this.bridgeUrl}/quote/${encodeURIComponent(await this.resolveSymbol(appSymbol))}`,
      { headers: this.headers, timeout: 15000 },
    ).catch(() => null);
    const d = (res as any)?.data;
    if (d?.bid && d?.ask) return (d.bid + d.ask) / 2;
    return null;
  }

  async getPositions(): Promise<any[]> {
    const res = await axios.get(`${this.bridgeUrl}/positions`, {
      headers: this.headers, timeout: 15000,
    }).catch(err => { this._rethrow(err, 'positions'); });
    const d = (res as any).data;
    return Array.isArray(d) ? d : (d?.positions ?? []);
  }

  async closeSymbol(appSymbol: string): Promise<{ closed: any[]; errors: any[] }> {
    const res = await axios.post(`${this.bridgeUrl}/close`, {
      symbol: await this.resolveSymbol(appSymbol), magic: 20261118,
    }, { headers: this.headers, timeout: 20000 })
      .catch(err => { this._rethrow(err, 'close'); });
    return (res as any).data;
  }

  async closeAll(): Promise<any> {
    const res = await axios.post(`${this.bridgeUrl}/close-all`, {}, {
      headers: this.headers, timeout: 30000,
    }).catch(err => { this._rethrow(err, 'close-all'); });
    return (res as any).data;
  }

  async modifyStops(appSymbol: string, sl?: number, tp?: number): Promise<any> {
    if (sl == null && tp == null) {
      throw new BadRequestException('MT5: sl ou tp requis pour modify.');
    }
    const res = await axios.post(`${this.bridgeUrl}/modify`, {
      symbol: await this.resolveSymbol(appSymbol), magic: 20261118,
      ...(sl != null && { sl }), ...(tp != null && { tp }),
    }, { headers: this.headers, timeout: 20000 })
      .catch(err => { this._rethrow(err, 'modify'); });
    return (res as any).data;
  }

  async validateCredentials(_login: string, _password: string): Promise<boolean> {
    // Le "credential" réel est le compte configuré côté bridge : on valide
    // que le bridge répond ET que le terminal est connecté au broker.
    try {
      const res = await axios.get(`${this.bridgeUrl}/health`, {
        timeout: 30000, // _ensure() peut relancer le terminal (~1-2 min)
        headers: this.headers,
      });
      return res.data?.connected === true;
    } catch {
      return false;
    }
  }

  private _rethrow(err: any, op: string): never {
    const status = err?.response?.status;
    const msg = err?.response?.data?.error || err?.message || 'Unknown MT5 error';

    if (err instanceof BadRequestException) throw err;
    if (err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT') {
      throw new ServiceUnavailableException(
        'MT5 bridge timeout — vérifiez tools/mt5-bridge (systemctl status mt5-bridge).'
      );
    }
    if (err?.code === 'ECONNREFUSED') {
      throw new ServiceUnavailableException(
        'MT5 bridge inaccessible — service mt5-bridge arrêté sur le VPS.'
      );
    }
    if (status === 401) {
      this.logger.error(`MT5 bridge 401 — MT5_BRIDGE_TOKEN incorrect`);
      throw new ServiceUnavailableException('MT5 bridge: token invalide.');
    }
    if (status === 503) {
      throw new ServiceUnavailableException(
        'Terminal MT5 non connecté au broker (mt5_disconnected).'
      );
    }
    if (err instanceof Mt5SizingError) {
      throw new BadRequestException(`MT5 sizing: ${err.message}`);
    }
    throw new BadRequestException(`MT5 ${op} failed: ${msg}`);
  }

  mapSymbol(symbol: string): string {
    const mapping: Record<string, string> = {
      'EUR/USD': 'EURUSD',
      'GBP/USD': 'GBPUSD',
      'USD/JPY': 'USDJPY',
      'USD/CHF': 'USDCHF',
      'AUD/USD': 'AUDUSD',
      'USD/CAD': 'USDCAD',
      'NZD/USD': 'NZDUSD',
      'EUR/GBP': 'EURGBP',
      'EUR/JPY': 'EURJPY',
      'EUR/CHF': 'EURCHF',
      'GBP/JPY': 'GBPJPY',
      'GBP/CHF': 'GBPCHF',
      'AUD/JPY': 'AUDJPY',
      'AUD/NZD': 'AUDNZD',
      'CAD/JPY': 'CADJPY',
      'CHF/JPY': 'CHFJPY',
      'NZD/JPY': 'NZDJPY',
      'XAU/USD': 'XAUUSD',
      'XAG/USD': 'XAGUSD',
      'WTI/USD': 'US Oil',
      'BRENT/USD': 'UK Brent Oil',
      'SPX500': 'US SP 500',
      'NAS100': 'US Tech 100',
      'US30': 'Wall Street 30',
      'GER30': 'Germany 40',
      'UK100': 'UK 100',
      'EU50': 'Europe 50',
      'HK50': 'Hong Kong 50',
      'ES35': 'Spain 35',
      'NL25': 'Netherlands 25',
      'US2000': 'US Small Cap 2000',
      'US400': 'US Mid Cap 400',
      // Indices synthétiques Deriv (noms terminal Deriv-Demo)
      'V5': 'Volatility 5 Index',
      'V10': 'Volatility 10 Index',
      'V15': 'Volatility 15 Index',
      'V25': 'Volatility 25 Index',
      'V30': 'Volatility 30 Index',
      'V50': 'Volatility 50 Index',
      'V75': 'Volatility 75 Index',
      'V90': 'Volatility 90 Index',
      'V100': 'Volatility 100 Index',
      'V150': 'Volatility 150 (1s) Index',
      'V250': 'Volatility 250 (1s) Index',
      'V75_1S': 'Volatility 75 (1s) Index',
      'V100_1S': 'Volatility 100 (1s) Index',
      'VBOOM400': 'Volatility Boom 400 Index',
      'VBOOM550': 'Volatility Boom 550 Index',
      'VBOOM750': 'Volatility Boom 750 Index',
      'VCRASH400': 'Volatility Crash 400 Index',
      'VCRASH550': 'Volatility Crash 550 Index',
      'VCRASH750': 'Volatility Crash 750 Index',
      'BOOM300': 'Boom 300 Index',
      'BOOM500': 'Boom 500 Index',
      'BOOM1000': 'Boom 1000 Index',
      'CRASH300': 'Crash 300 Index',
      'CRASH500': 'Crash 500 Index',
      'CRASH1000': 'Crash 1000 Index',
      'JUMP10': 'Jump 10 Index',
      'JUMP25': 'Jump 25 Index',
      'JUMP50': 'Jump 50 Index',
      'JUMP75': 'Jump 75 Index',
      'JUMP100': 'Jump 100 Index',
      // Crypto Deriv (sans slash) — DOGE/LINK/AVAX indisponibles sur Deriv
      'BTC/USDT': 'BTCUSD',
      'ETH/USDT': 'ETHUSD',
      'SOL/USDT': 'SOLUSD',
      'XRP/USDT': 'XRPUSD',
      'ADA/USDT': 'ADAUSD',
      'BNB/USDT': 'BNBUSD',
      'LTC/USDT': 'LTCUSD',
      'DOT/USDT': 'DOTUSD',
      'BTC/USD': 'BTCUSD',
      'ETH/USD': 'ETHUSD',
      'SOL/USD': 'SOLUSD',
      'XRP/USD': 'XRPUSD',
      'ADA/USD': 'ADAUSD',
      'BNB/USD': 'BNBUSD',
      'LTC/USD': 'LTCUSD',
      'DOT/USD': 'DOTUSD',
      // Indices boursiers Deriv (noms complets — US30/US500 absents)
      'FRA40': 'France 40',
      'JPN225': 'Japan 225',
      'JP225': 'Japan 225',
      // Energies & soft commodities Deriv
      'WTI': 'US Oil',
      'BRENT': 'UK Brent Oil',
      'NGAS/USD': 'NGAS',
      'NGAS': 'NGAS',
      'COFFEE/USD': 'CoffeeArab',
      'COCOA/USD': 'Cocoa',
      'SUGAR/USD': 'Sugar',
      'COTTON/USD': 'Cotton',
    };

    const mapped = mapping[symbol];
    if (!mapped) {
      if (/^[A-Z]{6}$/.test(symbol)) {
        return symbol;
      }
      throw new BadRequestException(
        `MT5: symbole "${symbol}" non supporté. Exemples: ${Object.keys(mapping).slice(0, 8).join(', ')}...`
      );
    }
    return mapped;
  }

  // Résolution complète : map statique → suffixe boursier Deriv
  // (.OQ Nasdaq / .N NYSE / .US ETF) vérifié contre /symbols du bridge.
  // Cache 24h — le compte ne change pas d'univers toutes les minutes.
  private _symbolsCache: { set: Set<string>; ts: number } | null = null;

  private async _derivSymbols(): Promise<Set<string>> {
    if (this._symbolsCache && Date.now() - this._symbolsCache.ts < 86_400_000) {
      return this._symbolsCache.set;
    }
    const res = await axios.get(`${this.bridgeUrl}/symbols`, {
      headers: this.headers, timeout: 30000,
    });
    const names: string[] = res?.data?.symbols ?? [];
    this._symbolsCache = { set: new Set(names), ts: Date.now() };
    return this._symbolsCache.set;
  }

  async resolveSymbol(appSymbol: string): Promise<string> {
    try {
      return this.mapSymbol(appSymbol);
    } catch {
      // fallthrough → résolution dynamique
    }
    const base = appSymbol.split('/')[0].toUpperCase();
    const deriv = await this._derivSymbols();
    for (const suffix of ['.OQ', '.N', '.US', '']) {
      const candidate = base + suffix;
      if (deriv.has(candidate)) return candidate;
    }
    throw new BadRequestException(
      `MT5: symbole "${appSymbol}" absent du compte Deriv (${deriv.size} symboles sondés).`,
    );
  }
}
