import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { Candle, CandleRepository } from './candle.repository';

/**
 * Bougies lues directement sur le terminal MT5 Deriv (même feed que
 * l'exécution). Utilisé pour les instruments couverts par le broker :
 * les TP/SL et le tracking sont évalués sur le prix RÉEL du compte au
 * lieu d'un feed externe potentiellement décalé (~2.4 pts sur BRENT).
 */
@Injectable()
export class DerivCandleRepository extends CandleRepository {
  private readonly logger = new Logger(DerivCandleRepository.name);
  private readonly bridgeUrl: string;
  private readonly headers: Record<string, string>;
  private symbolsCache: { set: Set<string>; ts: number } | null = null;

  // Mêmes noms Deriv que mt5.connector (sous-ensemble marché — le probe
  // /symbols complète pour les actions .OQ/.N).
  private static readonly MAP: Record<string, string> = {
    'WTI/USD': 'US Oil', 'BRENT/USD': 'UK Brent Oil',
    'WTI': 'US Oil', 'BRENT': 'UK Brent Oil',
    'NGAS/USD': 'NGAS', 'NGAS': 'NGAS',
    'SPX500': 'US SP 500', 'NAS100': 'US Tech 100', 'US30': 'Wall Street 30',
    'GER30': 'Germany 40', 'UK100': 'UK 100', 'FRA40': 'France 40',
    'JPN225': 'Japan 225', 'JP225': 'Japan 225',
    'V75': 'Volatility 75 Index', 'V50': 'Volatility 50 Index',
    'V25': 'Volatility 25 Index', 'V10': 'Volatility 10 Index',
    'V100': 'Volatility 100 Index',
    'BOOM1000': 'Boom 1000 Index', 'BOOM500': 'Boom 500 Index',
    'CRASH1000': 'Crash 1000 Index', 'CRASH500': 'Crash 500 Index',
    'JUMP75': 'Jump 75 Index',
    // Crypto Deriv (sans slash)
    'BTC/USDT': 'BTCUSD', 'ETH/USDT': 'ETHUSD', 'SOL/USDT': 'SOLUSD',
    'XRP/USDT': 'XRPUSD', 'ADA/USDT': 'ADAUSD', 'BNB/USDT': 'BNBUSD',
    'LTC/USDT': 'LTCUSD', 'DOT/USDT': 'DOTUSD',
    'BTC/USD': 'BTCUSD', 'ETH/USD': 'ETHUSD', 'SOL/USD': 'SOLUSD',
    'XRP/USD': 'XRPUSD', 'ADA/USD': 'ADAUSD', 'BNB/USD': 'BNBUSD',
    'LTC/USD': 'LTCUSD', 'DOT/USD': 'DOTUSD',
    'BCH/USDT': 'BCHUSD', 'BCH/USD': 'BCHUSD',
  };

  constructor(private config: ConfigService) {
    super();
    this.bridgeUrl =
      this.config.get<string>('MT5_BRIDGE_URL') || 'http://localhost:5555';
    const token = this.config.get<string>('MT5_BRIDGE_TOKEN') || '';
    this.headers = token ? { Authorization: `Bearer ${token}` } : {};
  }

  /** Résout un symbole app → nom Deriv, ou null si absent du compte. */
  private async resolve(appSymbol: string): Promise<string | null> {
    const direct = DerivCandleRepository.MAP[appSymbol];
    if (direct) return direct;
    const noSlash = appSymbol.replace('/', '');
    if (/^[A-Z]{6}$/.test(noSlash)) {
      const set = await this.derivSymbols();
      return set.has(noSlash) ? noSlash : null;
    }
    const base = appSymbol.split('/')[0].toUpperCase();
    const set = await this.derivSymbols();
    for (const suffix of ['.OQ', '.N', '.US', '']) {
      if (set.has(base + suffix)) return base + suffix;
    }
    return null;
  }

  private async derivSymbols(): Promise<Set<string>> {
    if (this.symbolsCache && Date.now() - this.symbolsCache.ts < 86_400_000) {
      return this.symbolsCache.set;
    }
    const res = await axios.get(`${this.bridgeUrl}/symbols`, {
      headers: this.headers, timeout: 20000,
    });
    const names: string[] = res?.data?.symbols ?? [];
    this.symbolsCache = { set: new Set(names), ts: Date.now() };
    return this.symbolsCache.set;
  }

  async getSince(symbol: string, timeframe: string, since: Date, until?: Date): Promise<Candle[]> {
    let deriv: string | null;
    try {
      deriv = await this.resolve(symbol);
    } catch {
      return [];
    }
    if (!deriv) return [];
    const params = `timeframe=${timeframe}&start=${since.getTime()}&end=${until?.getTime() ?? Date.now()}`;
    try {
      const { data } = await axios.get(
        `${this.bridgeUrl}/candles/${encodeURIComponent(deriv)}?${params}`,
        { headers: this.headers, timeout: 20000 },
      );
      const rows = Array.isArray(data?.candles) ? data.candles : [];
      const sinceMs = since.getTime();
      return rows
        .map((c: any) => ({
          openTime: c.timestamp * 1000,
          open: c.open, high: c.high, low: c.low, close: c.close,
        }))
        .filter((c: Candle) => c.openTime >= sinceMs)
        .sort((a: Candle, b: Candle) => a.openTime - b.openTime);
    } catch (e: any) {
      this.logger.warn(`getSince deriv failed for ${symbol}→${deriv}: ${e?.message?.slice(0, 60)}`);
      return [];
    }
  }

  async getLowerTimeframeWindow(symbol: string, timeframe: string, candleOpenTime: number): Promise<Candle[]> {
    return this.getSince(symbol, '1m', new Date(candleOpenTime - 3_600_000));
  }
}
