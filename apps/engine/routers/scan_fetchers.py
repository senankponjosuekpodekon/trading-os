"""
Klines fetchers for Binance, TwelveData, Deriv, and yfinance.

Extracted from scan.py for modularity. All fetch functions share a single
HTTP client and klines cache with per-timeframe TTL.
"""
import asyncio
import os
import time
from typing import Optional
from concurrent.futures import ThreadPoolExecutor

import httpx
import pandas as pd

from utils.rate_limiter import rate_limit
from utils.http import retry_async
from utils.logger import get_logger
from utils.cache import BoundedTTLDict
from routers.symbol_mappings import (
    SYMBOL_TO_BINANCE, SYMBOL_TO_TWELVEDATA, SYMBOL_TO_YFINANCE, SYMBOL_TO_DERIV,
    TF_TO_TD, TF_TO_DERIV_GRANULARITY, TF_TO_YF, TF_TO_YF_PERIOD, TF_TO_MS,
    TWELVE_DATA_API_KEY,
)

logger = get_logger(__name__)

_executor = ThreadPoolExecutor(max_workers=4)

# ── Per-provider HTTP clients ──
# Separate pools: a poisoned pool (cancelled in-flight requests holding
# connections) must not starve the other providers. Binance gets the
# largest pool — it is the primary crypto source and serves the most
# concurrent klines requests.
_clients: dict[str, httpx.AsyncClient] = {}

def _get_http_client(pool: int = 20, name: str = "shared") -> httpx.AsyncClient:
    client = _clients.get(name)
    if client is None or client.is_closed:
        client = httpx.AsyncClient(
            timeout=10,
            limits=httpx.Limits(
                max_connections=pool,
                max_keepalive_connections=min(pool, 10),
                keepalive_expiry=30,
            ),
        )
        _clients[name] = client
    return client

async def _reset_http_client(name: str) -> None:
    """Drop a poisoned pooled client so the next call recreates it.

    PoolTimeout can persist forever when in-flight requests are cancelled
    (asyncio.wait_for in scan_analysis) while their connections stay
    checked out — closing the client releases every leaked slot."""
    client = _clients.pop(name, None)
    if client is not None:
        try:
            await client.aclose()
        except Exception:
            pass


def _binance_client() -> httpx.AsyncClient:
    return _get_http_client(pool=20, name="binance")

def _td_client() -> httpx.AsyncClient:
    return _get_http_client(pool=5, name="twelvedata")

# ── Klines cache ──
_klines_cache: BoundedTTLDict = BoundedTTLDict(maxsize=512)
_CACHE_TTL = 60
_CACHE_TTL_TD = 300
_CACHE_TTL_YF = 300

_TF_CACHE_TTL = {
    "1m": 30, "5m": 60, "15m": 120,
    "1h": 300, "4h": 600, "1d": 1800, "1w": 3600,
}

def _get_cache_ttl(interval: str) -> int:
    return _TF_CACHE_TTL.get(interval, _CACHE_TTL)

# ── Twelve Data rate limiting ──
_TD_SEMAPHORE = asyncio.Semaphore(1)
_TD_MIN_DELAY = 1.2
_td_last_call = 0.0


@rate_limit(max_concurrent=4, min_delay=0.5)
async def fetch_twelvedata_klines(symbol: str, interval: str, limit: int = 300) -> Optional[pd.DataFrame]:
    """Fetch OHLCV from Twelve Data API — for Forex, metals, WTI."""
    if not TWELVE_DATA_API_KEY:
        return None
    td_sym = SYMBOL_TO_TWELVEDATA.get(symbol)
    if not td_sym:
        return None
    td_interval = TF_TO_TD.get(interval, "1h")

    cache_key = f"td:{td_sym}:{td_interval}:{limit}"
    now = time.monotonic()
    if cache_key in _klines_cache:
        ts, df = _klines_cache[cache_key]
        if now - ts < _CACHE_TTL_TD:
            return df

    url = "https://api.twelvedata.com/time_series"
    params = {
        "symbol":    td_sym,
        "interval":  td_interval,
        "outputsize": limit,
        "apikey":    TWELVE_DATA_API_KEY,
        "format":    "JSON",
        "order":     "ASC",
    }

    async def _do_fetch():
        global _td_last_call
        async with _TD_SEMAPHORE:
            elapsed = time.monotonic() - _td_last_call
            if elapsed < _TD_MIN_DELAY:
                await asyncio.sleep(_TD_MIN_DELAY - elapsed)
            client = _td_client()
            try:
                r = await client.get(url, params=params)
            except httpx.PoolTimeout:
                await _reset_http_client("twelvedata")
                raise
            _td_last_call = time.monotonic()
            r.raise_for_status()
            return r.json()

    try:
        data = await retry_async(
            _do_fetch,
            max_retries=1,
            base_delay=0.5,
            exceptions=(httpx.HTTPError, httpx.ConnectError, httpx.TimeoutException),
            on_retry=lambda attempt, exc: logger.warning(
                "twelvedata_retry", symbol=symbol, attempt=attempt, error=str(exc)
            ),
            source="twelvedata",
        )
        if "values" not in data:
            return None
        rows = data["values"]
        df = pd.DataFrame(rows)
        df.rename(columns={"datetime": "time"}, inplace=True)
        for col in ["open", "high", "low", "close"]:
            df[col] = df[col].astype(float)
        df["volume"] = df.get("volume", pd.Series([0.0] * len(df))).astype(float)
        df["time"] = pd.to_datetime(df["time"]).map(lambda t: int(t.timestamp()))
        _klines_cache[cache_key] = (time.monotonic(), df)
        return df
    except Exception as exc:
        logger.warning("twelvedata_fetch_failed", symbol=symbol, interval=interval, error=str(exc))
        return None


# ── MT5 bridge provider — feed du broker d'exécution lui-même ──
# Activé via PRICE_FEED_PROVIDERS (ex: "mt5,binance,deriv,twelvedata,yfinance").
# Mêmes règles de mapping que l'API (mt5.connector / deriv-candle.repo).
_MT5_MAP = {
    'WTI/USD': 'US Oil', 'BRENT/USD': 'UK Brent Oil',
    'WTI': 'US Oil', 'BRENT': 'UK Brent Oil',
    'NGAS/USD': 'NGAS', 'NGAS': 'NGAS',
    'SPX500': 'US SP 500', 'NAS100': 'US Tech 100', 'US30': 'Wall Street 30',
    'GER30': 'Germany 40', 'UK100': 'UK 100', 'FRA40': 'France 40',
    'JPN225': 'Japan 225', 'JP225': 'Japan 225',
    'V5': 'Volatility 5 Index', 'V10': 'Volatility 10 Index',
    'V15': 'Volatility 15 Index', 'V25': 'Volatility 25 Index',
    'V30': 'Volatility 30 Index', 'V50': 'Volatility 50 Index',
    'V75': 'Volatility 75 Index', 'V90': 'Volatility 90 Index',
    'V100': 'Volatility 100 Index',
    'V150': 'Volatility 150 (1s) Index', 'V250': 'Volatility 250 (1s) Index',
    'V75_1S': 'Volatility 75 (1s) Index', 'V100_1S': 'Volatility 100 (1s) Index',
    'VBOOM400': 'Volatility Boom 400 Index', 'VBOOM550': 'Volatility Boom 550 Index',
    'VBOOM750': 'Volatility Boom 750 Index',
    'VCRASH400': 'Volatility Crash 400 Index', 'VCRASH550': 'Volatility Crash 550 Index',
    'VCRASH750': 'Volatility Crash 750 Index',
    'BOOM300': 'Boom 300 Index', 'BOOM500': 'Boom 500 Index',
    'BOOM1000': 'Boom 1000 Index',
    'CRASH300': 'Crash 300 Index', 'CRASH500': 'Crash 500 Index',
    'CRASH1000': 'Crash 1000 Index',
    'JUMP10': 'Jump 10 Index', 'JUMP25': 'Jump 25 Index',
    'JUMP50': 'Jump 50 Index', 'JUMP75': 'Jump 75 Index',
    'JUMP100': 'Jump 100 Index',
    'BTC/USDT': 'BTCUSD', 'ETH/USDT': 'ETHUSD', 'SOL/USDT': 'SOLUSD',
    'XRP/USDT': 'XRPUSD', 'ADA/USDT': 'ADAUSD', 'BNB/USDT': 'BNBUSD',
    'LTC/USDT': 'LTCUSD', 'DOT/USDT': 'DOTUSD',
    'BTC/USD': 'BTCUSD', 'ETH/USD': 'ETHUSD', 'SOL/USD': 'SOLUSD',
    'XRP/USD': 'XRPUSD', 'ADA/USD': 'ADAUSD', 'BNB/USD': 'BNBUSD',
    'LTC/USD': 'LTCUSD', 'DOT/USD': 'DOTUSD',
    'BCH/USDT': 'BCHUSD', 'BCH/USD': 'BCHUSD',
}

_mt5_symbols_cache: tuple[float, frozenset] | None = None


def _mt5_bridge_env():
    url = os.environ.get("MT5_BRIDGE_URL", "http://localhost:5555").rstrip("/")
    token = os.environ.get("MT5_BRIDGE_TOKEN", "")
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    return url, headers


async def _mt5_deriv_symbols() -> frozenset:
    global _mt5_symbols_cache
    if _mt5_symbols_cache and time.monotonic() - _mt5_symbols_cache[0] < 86_400:
        return _mt5_symbols_cache[1]
    url, headers = _mt5_bridge_env()
    client = _get_http_client(pool=5, name="mt5bridge")
    try:
        r = await client.get(f"{url}/symbols", headers=headers)
    except httpx.PoolTimeout:
        await _reset_http_client("mt5bridge")
        raise
    r.raise_for_status()
    names = frozenset(r.json().get("symbols") or [])
    _mt5_symbols_cache = (time.monotonic(), names)
    return names


async def _mt5_resolve(symbol: str) -> Optional[str]:
    """app-symbol → nom Deriv, ou None si absent du compte."""
    direct = _MT5_MAP.get(symbol)
    if direct:
        return direct
    try:
        avail = await _mt5_deriv_symbols()
    except Exception:
        return None
    no_slash = symbol.replace('/', '')
    if len(no_slash) == 6 and no_slash.isalpha():
        return no_slash if no_slash in avail else None
    base = symbol.split('/')[0].upper()
    for suffix in ('.OQ', '.N', '.US', ''):
        if base + suffix in avail:
            return base + suffix
    return None


_mt5_spread_cache: dict[str, tuple[float, tuple[float, float]]] = {}
_MT5_SPREAD_TTL = 3600.0  # le spread broker ne varie pas à la minute


async def fetch_mt5_spread_pct(symbol: str, price: float) -> Optional[float]:
    """Spread courant du broker en % du prix — alimente la couche
    spread_vs_tp du quality gate pour les actifs MT5 (forex/métaux/
    indices), qui sinon s'abstient faute de donnée. Cache 1h : le
    spread ne doit pas coûter un appel bridge par scan. None si le
    bridge est down, le symbole absent ou le spread non publié —
    l'appelant s'abstient alors, jamais de rejet sur du vide."""
    if not price or price <= 0:
        return None
    try:
        deriv_sym = await _mt5_resolve(symbol)
    except Exception:
        return None
    if not deriv_sym:
        return None
    cached = _mt5_spread_cache.get(deriv_sym)
    if cached and time.monotonic() - cached[0] < _MT5_SPREAD_TTL:
        spread_points, point = cached[1]
        return spread_points * point / price * 100.0
    try:
        url, headers = _mt5_bridge_env()
        client = _get_http_client(pool=5, name="mt5bridge")
        r = await client.get(f"{url}/contract/{deriv_sym}", headers=headers, timeout=10.0)
        if r.status_code != 200:
            return None
        c = r.json()
        spread_points = float(c.get("spread") or 0)
        point = float(c.get("point") or 0)
        if spread_points <= 0 or point <= 0:
            return None
        _mt5_spread_cache[deriv_sym] = (time.monotonic(), (spread_points, point))
    except httpx.PoolTimeout:
        await _reset_http_client("mt5bridge")
        return None
    except Exception:
        return None
    return spread_points * point / price * 100.0


@rate_limit(max_concurrent=8, min_delay=0.05)
async def fetch_mt5_klines(symbol: str, interval: str, limit: int = 300) -> Optional[pd.DataFrame]:
    """Bougies lues sur le terminal MT5 (même feed que l'exécution) — les
    signaux nés de ces prix ne sont jamais 'hors zone' au fill."""
    try:
        deriv_sym = await _mt5_resolve(symbol)
    except Exception:
        return None
    if not deriv_sym:
        return None
    url, headers = _mt5_bridge_env()
    cache_key = f"mt5:{deriv_sym}:{interval}:{limit}"
    if cache_key in _klines_cache:
        ts, df = _klines_cache[cache_key]
        if time.monotonic() - ts < _get_cache_ttl(interval):
            return df
    try:
        client = _get_http_client(pool=5, name="mt5bridge")
        now_ms = int(time.time() * 1000)
        tf_seconds = _MT5_TF_SECONDS.get(interval, 3600)
        # Fenêtre = limit × durée d'une bougie (+10% de marge pour les trous
        # de cotation) — avant on demandait limit×24h quel que soit le TF.
        window_ms = int(limit * tf_seconds * 1100)
        r = await client.get(
            f"{url}/candles/{deriv_sym}",
            params={"timeframe": interval, "start": now_ms - window_ms, "end": now_ms},
            headers=headers,
        )
        if r.status_code != 200:
            return None
        candles_raw = r.json().get("candles") or []
        if not candles_raw:
            return None
        df = pd.DataFrame([
            {
                "time":   c["timestamp"],
                "open":   float(c["open"]),
                "high":   float(c["high"]),
                "low":    float(c["low"]),
                "close":  float(c["close"]),
                "volume": float(c.get("tick_volume", 0)),
            }
            for c in candles_raw[-limit:]
        ])
        # Écarter la bougie en formation (comme le chemin Binance) : les
        # indicateurs et le détecteur de choc exigent des bougies clôturées.
        # Horodatage MT5 en secondes ; MT5_SERVER_UTC_OFFSET_S corrige un
        # serveur dont l'heure n'est pas UTC.
        offset_s = int(os.getenv("MT5_SERVER_UTC_OFFSET_S", "0"))
        if len(df) > 1 and int(df["time"].iloc[-1]) + tf_seconds > int(time.time()) + offset_s:
            df = df.iloc[:-1].reset_index(drop=True)
        _klines_cache[cache_key] = (time.monotonic(), df)
        df.attrs["provider"] = "mt5"
        logger.info("mt5_klines", symbol=deriv_sym, interval=interval, rows=len(df))
        return df
    except Exception as exc:
        if isinstance(exc, httpx.PoolTimeout):
            await _reset_http_client("mt5bridge")
        logger.warning("mt5_klines_error", symbol=deriv_sym, error=str(exc))
        return None


_MT5_TF_SECONDS = {"1m": 60, "5m": 300, "15m": 900, "30m": 1800,
                   "1h": 3600, "4h": 14400, "1d": 86400}


async def prefetch_mt5_klines(symbols: list[str], interval: str, limit: int = 300) -> int:
    """Pré-remplit _klines_cache via POST /candles/batch — 1 requête HTTP pour
    N symboles. Les fetch_mt5_klines suivants tapent le cache. Retourne le
    nombre de symboles pré-chargés. No-op si le provider mt5 n'est pas actif."""
    if "mt5" not in _provider_order() or not os.environ.get("MT5_BRIDGE_TOKEN"):
        return 0
    try:
        pairs = await asyncio.gather(*(_mt5_resolve(s) for s in symbols))
    except Exception:
        return 0
    deriv_syms = [d for d in pairs if d]
    if not deriv_syms:
        return 0
    url, headers = _mt5_bridge_env()
    now_ms = int(time.time() * 1000)
    tf_sec = _MT5_TF_SECONDS.get(interval, 3600)
    try:
        client = _get_http_client(pool=5, name="mt5bridge")
        r = await client.post(
            f"{url}/candles/batch",
            json={"symbols": deriv_syms, "timeframe": interval,
                  "start": now_ms - int(limit * tf_sec * 1100), "end": now_ms,
                  "limit": limit},
            headers=headers,
            timeout=30.0,
        )
        if r.status_code != 200:
            logger.warning("mt5_batch_prefetch_error",
                           error=f"HTTP {r.status_code}", interval=interval,
                           body=r.text[:200])
            return 0
        results = (r.json().get("results") or {})
        loaded = 0
        for dsym, payload in results.items():
            rows = payload.get("candles") or []
            if not rows:
                continue
            df = pd.DataFrame([
                {"time": c["timestamp"], "open": float(c["open"]),
                 "high": float(c["high"]), "low": float(c["low"]),
                 "close": float(c["close"]), "volume": float(c.get("tick_volume", 0))}
                for c in rows
            ])
            df.attrs["provider"] = "mt5"
            _klines_cache[f"mt5:{dsym}:{interval}:{limit}"] = (time.monotonic(), df)
            loaded += 1
        logger.info("mt5_batch_prefetch", interval=interval, requested=len(deriv_syms), loaded=loaded)
        return loaded
    except Exception as exc:
        if isinstance(exc, httpx.PoolTimeout):
            await _reset_http_client("mt5bridge")
        # str(exc) est vide sur les timeouts httpx — le type porte l'info.
        logger.warning("mt5_batch_prefetch_error",
                       error=repr(exc), error_type=type(exc).__name__,
                       interval=interval)
        return 0


@rate_limit(max_concurrent=15, min_delay=0.05)
async def fetch_deriv_klines(symbol: str, interval: str, limit: int = 300) -> Optional[pd.DataFrame]:
    """Fetch OHLCV from Deriv WebSocket — for synthetic indices.
    Fallback : DERIV_PROXY_URL (relais HTTP, ex. Cloudflare Worker) si le
    WS direct est bloqué (IP datacenter refusée par Deriv → 520)."""
    deriv_sym = SYMBOL_TO_DERIV.get(symbol)
    if not deriv_sym:
        return None

    df = await _deriv_klines_ws(deriv_sym, interval, limit)
    if df is not None:
        return df
    return await _deriv_klines_proxy(deriv_sym, interval, limit)


async def _deriv_klines_proxy(deriv_sym: str, interval: str, limit: int) -> Optional[pd.DataFrame]:
    """Fallback via relais HTTP DERIV_PROXY_URL (CF Worker)."""
    proxy_url = os.environ.get("DERIV_PROXY_URL")
    if not proxy_url:
        return None
    granularity = TF_TO_DERIV_GRANULARITY.get(interval, 3600)
    cache_key = f"derivproxy:{deriv_sym}:{granularity}:{limit}"
    now = time.monotonic()
    if cache_key in _klines_cache:
        ts, df = _klines_cache[cache_key]
        if now - ts < _get_cache_ttl(interval):
            return df
    try:
        headers = {}
        relay_key = os.environ.get("DERIV_PROXY_KEY")
        if relay_key:
            headers["X-Relay-Key"] = relay_key
        async with httpx.AsyncClient(timeout=15.0) as client:
            r = await client.get(
                f"{proxy_url.rstrip('/')}/candles",
                params={"symbol": deriv_sym, "granularity": granularity, "count": limit},
                headers=headers,
            )
            r.raise_for_status()
            candles_raw = r.json().get("candles") or []
        if not candles_raw:
            return None
        df = pd.DataFrame([
            {
                "time":   c["epoch"],
                "open":   float(c["open"]),
                "high":   float(c["high"]),
                "low":    float(c["low"]),
                "close":  float(c["close"]),
                "volume": float(c["high"]) - float(c["low"]),
            }
            for c in candles_raw
        ])
        _klines_cache[cache_key] = (time.monotonic(), df)
        logger.info("deriv_klines_via_proxy", symbol=deriv_sym, rows=len(df))
        return df
    except Exception as exc:
        logger.warning("deriv_proxy_error", symbol=deriv_sym, error=str(exc))
        return None


async def _deriv_klines_ws(deriv_sym: str, interval: str, limit: int) -> Optional[pd.DataFrame]:
    """OHLCV Deriv via la connexion WS partagée (utils.deriv_client)."""
    from utils.deriv_client import deriv_client

    granularity = TF_TO_DERIV_GRANULARITY.get(interval, 3600)
    cache_key   = f"deriv:{deriv_sym}:{granularity}:{limit}"
    now = time.monotonic()
    if cache_key in _klines_cache:
        ts, df = _klines_cache[cache_key]
        if now - ts < _get_cache_ttl(interval):
            return df

    payload = {
        "ticks_history": deriv_sym,
        "adjust_start_time": 1,
        "count": limit,
        "end": "latest",
        "granularity": granularity,
        "style": "candles",
    }

    data = await deriv_client.request(payload, timeout=8.0)
    if "error" in data:
        logger.warning("deriv_klines_error", symbol=deriv_sym, error=data["error"].get("message", "?"))
        return None
    if "candles" not in data:
        return None

    candles_raw = data["candles"]
    df = pd.DataFrame([
        {
            "time":   c["epoch"],
            "open":   float(c["open"]),
            "high":   float(c["high"]),
            "low":    float(c["low"]),
            "close":  float(c["close"]),
            "volume": float(c["high"]) - float(c["low"]),
        }
        for c in candles_raw
    ])
    _klines_cache[cache_key] = (time.monotonic(), df)
    return df


@rate_limit(max_concurrent=8, min_delay=0.1)
async def fetch_yfinance_klines(symbol: str, interval: str, limit: int = 300) -> Optional[pd.DataFrame]:
    """Fetch OHLCV via yfinance — free fallback for Forex, commodities, stocks."""
    yf_sym = SYMBOL_TO_YFINANCE.get(symbol)
    if not yf_sym:
        # Accept bare tickers like AAPL, AAPL.US, TSLA, BRK.A
        norm = symbol.upper().replace('.US', '').strip()
        if all(c.isalpha() or c == '.' for c in norm) and '/' not in norm and 1 <= len(norm) <= 8:
            yf_sym = norm
        else:
            return None

    yf_interval = TF_TO_YF.get(interval, "1h")
    yf_period   = TF_TO_YF_PERIOD.get(interval, "1y")
    cache_key   = f"yf:{yf_sym}:{yf_interval}:{limit}"
    now = time.monotonic()
    if cache_key in _klines_cache:
        ts, df = _klines_cache[cache_key]
        if now - ts < _CACHE_TTL_YF:
            return df

    try:
        import yfinance as yf
        loop = asyncio.get_event_loop()
        def _download():
            ticker = yf.Ticker(yf_sym)
            df_raw = ticker.history(
                period=yf_period,
                interval=yf_interval,
                auto_adjust=True,
                actions=False,
            )
            return df_raw
        df_raw = await loop.run_in_executor(_executor, _download)
        if df_raw is None or df_raw.empty:
            return None
        times = df_raw.index.map(lambda t: int(t.timestamp()))
        df = pd.DataFrame({
            "time":   times.values,
            "open":   df_raw["Open"].astype(float).values,
            "high":   df_raw["High"].astype(float).values,
            "low":    df_raw["Low"].astype(float).values,
            "close":  df_raw["Close"].astype(float).values,
            "volume": df_raw["Volume"].astype(float).values,
        })
        if interval == "4h" and yf_interval == "1h":
            df["time"] = pd.to_datetime(df["time"], unit="s", utc=True)
            df = df.set_index("time").resample("4h").agg(
                open=("open", "first"), high=("high", "max"),
                low=("low", "min"),   close=("close", "last"),
                volume=("volume", "sum")
            ).dropna().reset_index()
            df["time"] = df["time"].map(lambda t: int(t.timestamp()))
        df = (df.sort_values("time")
                .drop_duplicates(subset=["time"])
                .dropna(subset=["close"])
                .tail(limit)
                .reset_index(drop=True))
        if len(df) < 2:
            return None
        if df["volume"].sum() == 0:
            df["volume"] = (df["high"] - df["low"]).astype(float)
        _klines_cache[cache_key] = (time.monotonic(), df)
        return df
    except Exception as exc:
        logger.warning("yfinance_error", symbol=symbol, error=str(exc))
        return None


# (rate limit moved to wrapper)
async def _do_binance_klines(symbol: str, interval: str, limit: int = 300) -> Optional[pd.DataFrame]:
    """Fetch OHLCV from Binance REST API."""
    import time as _time
    binance_sym = SYMBOL_TO_BINANCE.get(symbol)
    if not binance_sym:
        return None

    cache_key = f"{binance_sym}:{interval}:{limit}"
    now = _time.monotonic()
    if cache_key in _klines_cache:
        ts, df = _klines_cache[cache_key]
        if now - ts < _get_cache_ttl(interval):
            return df

    url = f"https://api.binance.com/api/v3/klines?symbol={binance_sym}&interval={interval}&limit={limit}"

    async def _do_fetch():
        client = _binance_client()
        try:
            r = await client.get(url)
            r.raise_for_status()
            return r.json()
        except httpx.PoolTimeout:
            await _reset_http_client("binance")
            raise

    try:
        data = await retry_async(
            _do_fetch,
            max_retries=3,
            base_delay=0.5,
            exceptions=(httpx.HTTPError, httpx.ConnectError, httpx.TimeoutException),
            on_retry=lambda attempt, exc: logger.warning(
                "binance_retry", symbol=symbol, attempt=attempt,
                error_type=type(exc).__name__, error=repr(exc),
            ),
            source="binance_batch",
        )
        df = pd.DataFrame(data, columns=[
            "time","open","high","low","close","volume",
            "close_time","quote_vol","trades","taker_buy_base","taker_buy_quote","ignore"
        ])
        for col in ["open","high","low","close","volume"]:
            df[col] = df[col].astype(float)
        candle_ms = TF_TO_MS.get(interval, 3_600_000)
        now_ms = int(_time.time() * 1000)
        if len(df) > 1 and int(df["time"].iloc[-1]) + candle_ms > now_ms:
            df = df.iloc[:-1].reset_index(drop=True)
        _klines_cache[cache_key] = (_time.monotonic(), df)
        return df
    except Exception as exc:
        logger.warning(
            "binance_klines_failed", symbol=symbol, interval=interval,
            error_type=type(exc).__name__, error=repr(exc),
        )
        return None


@rate_limit(max_concurrent=10, min_delay=0.05)
async def fetch_binance_klines(symbol: str, interval: str, limit: int = 300) -> Optional[pd.DataFrame]:
    """Rate-limited Binance klines (for scan loops)."""
    return await _do_binance_klines(symbol, interval, limit)


async def fetch_binance_klines_unlimited(symbol: str, interval: str, limit: int = 300) -> Optional[pd.DataFrame]:
    """Unthrottled Binance klines (for chart)."""
    return await _do_binance_klines(symbol, interval, limit)


# ── Parallel klines fallback ─────────────────────────────────────────
from routers.crypto_fallback_feeds import fetch_bybit_klines, fetch_okx_klines  # noqa: E402

_PROVIDER_FUNCS = {
    "mt5": fetch_mt5_klines,
    "binance": fetch_binance_klines,
    "bybit": fetch_bybit_klines,
    "okx": fetch_okx_klines,
    "deriv": fetch_deriv_klines,
    "twelvedata": fetch_twelvedata_klines,
    "yfinance": fetch_yfinance_klines,
}

DEFAULT_PROVIDER_ORDER = ["binance", "bybit", "okx", "deriv", "twelvedata", "yfinance"]


def _provider_order() -> list[str]:
    """Ordre des providers de bougies — surchargé par PRICE_FEED_PROVIDERS
    (ex. "mt5,binance,deriv,twelvedata,yfinance" pour générer les signaux
    sur le feed broker MT5 quand l'exécution passe par le même bridge)."""
    raw = os.environ.get("PRICE_FEED_PROVIDERS", "").strip()
    if not raw:
        return DEFAULT_PROVIDER_ORDER
    order = [p.strip().lower() for p in raw.split(",") if p.strip().lower() in _PROVIDER_FUNCS]
    return order or DEFAULT_PROVIDER_ORDER


def _provider_can_serve(provider: str, symbol: str) -> bool:
    """True si le provider a un mapping pour ce symbole. yfinance accepte
    aussi les tickers 'bruts' (même règle que fetch_yfinance_klines)."""
    if provider == "mt5":
        # Résolution dynamique (map + /symbols en cache) — le fetcher
        # renvoie None vite si le symbole est absent du compte.
        return bool(os.environ.get("MT5_BRIDGE_TOKEN"))
    if provider == "binance":
        return symbol in SYMBOL_TO_BINANCE
    if provider in ("bybit", "okx"):
        return symbol in SYMBOL_TO_BINANCE
    if provider == "deriv":
        return symbol in SYMBOL_TO_DERIV
    if provider == "twelvedata":
        return bool(TWELVE_DATA_API_KEY) and symbol in SYMBOL_TO_TWELVEDATA
    if provider == "yfinance":
        if symbol in SYMBOL_TO_YFINANCE:
            return True
        norm = symbol.upper().replace('.US', '').strip()
        return all(c.isalpha() or c == '.' for c in norm) and '/' not in norm and 1 <= len(norm) <= 8
    return True


async def _notify_api_candle_closed(symbol: str, timeframe: str, retries: int = 2):
    """Notifie l'API qu'une nouvelle bougie a été fetchée pour le tracking. Retry en cas d'échec."""
    import os
    import httpx
    api_url = os.environ.get("API_URL", "http://api:3001")
    engine_key = os.environ.get("ENGINE_API_KEY", "")
    for attempt in range(retries + 1):
        try:
            async with httpx.AsyncClient(timeout=2) as client:
                await client.post(
                    f"{api_url}/api/signals/track/candle-closed",
                    json={"symbol": symbol, "timeframe": timeframe},
                    headers={"X-Engine-Key": engine_key},
                )
            return
        except Exception:
            if attempt < retries:
                await asyncio.sleep(0.5 * (attempt + 1))
            else:
                logger.warning(f"Failed to notify candle.closed for {symbol} {timeframe} after {retries + 1} attempts")


async def fetch_klines_fallback(
    symbol: str,
    interval: str,
    limit: int = 300,
    providers: Optional[list[str]] = None,
    timeout: float = 10.0,
) -> Optional[pd.DataFrame]:
    """Try several kline providers in parallel and return the first non-empty
    DataFrame according to the requested priority order.

    Only providers that can actually serve the symbol are spawned — launching
    all four providers for every symbol then cancelling the losers was the
    mechanism that exhausted the shared connection pool (48h crypto outage).
    """
    order = providers if providers is not None else _provider_order()
    capable = [p for p in order if _provider_can_serve(p, symbol)]
    # Symbole inconnu de tous les mappings → on laisse tous les providers
    # tenter (comportement historique, ex. ticker saisi manuellement).
    if capable:
        order = capable
    tasks = {
        name: asyncio.create_task(
            _PROVIDER_FUNCS[name](symbol, interval, limit),
            name=name,
        )
        for name in order
    }
    pending = set(tasks.values())
    results: dict[str, Optional[pd.DataFrame]] = {}
    start = time.monotonic()

    try:
        while pending:
            remaining = timeout - (time.monotonic() - start)
            if remaining <= 0:
                break
            done, pending = await asyncio.wait(
                pending,
                return_when=asyncio.FIRST_COMPLETED,
                timeout=remaining,
            )
            if not done:
                break
            for task in done:
                name = task.get_name()
                try:
                    df = task.result()
                except Exception:
                    df = None
                results[name] = df

            for name in order:
                df = results.get(name)
                if df is not None and not df.empty:
                    for t in pending:
                        t.cancel()
                    df.attrs["provider"] = name
                    asyncio.create_task(_notify_api_candle_closed(symbol, interval))
                    return df
    finally:
        for t in pending:
            t.cancel()

    return None
