"""
Forex macro context — DXY momentum + economic calendar macro risk.
Used by scan.py for FOREX assets only.
"""
import asyncio
from typing import Optional
import httpx
import pandas as pd

import config
from scrapers.forex_calendar_scraper import get_macro_context

TWELVE_DATA_API_KEY = config.settings.twelve_data_api_key
DXY_SYMBOL_TD = "DXY"

_dxy_cache: dict = {"df": None, "ts": 0.0}
_DXY_CACHE_TTL = 3600  # 1h


# Poids ICE du DXY (hors SEK, non mappé : exposants renormalisés — seul le
# mouvement relatif compte pour le momentum).
_DXY_WEIGHTS = {"EUR/USD": -0.576, "USD/JPY": 0.136, "GBP/USD": -0.119,
                "USD/CAD": 0.091, "USD/CHF": 0.036}


def synthetic_dxy(frames: dict) -> Optional[pd.DataFrame]:
    """DXY synthétique depuis les clôtures daily des paires (aucune clé API).

    frames = {"EUR/USD": df, ...} avec colonnes time (ms) et close. Exige
    EUR/USD + au moins 3 paires, aligne par date, renormalise les exposants.
    """
    import numpy as np
    series = {}
    for sym, df in frames.items():
        if sym in _DXY_WEIGHTS and df is not None and len(df) and "close" in df and "time" in df:
            idx = pd.to_datetime(df["time"].astype("int64"), unit="ms").dt.normalize()
            series[sym] = pd.Series(df["close"].astype(float).values, index=idx).groupby(level=0).last()
    if "EUR/USD" not in series or len(series) < 4:
        return None
    joined = pd.concat(series, axis=1, join="inner").dropna()
    if len(joined) < 6:
        return None
    total = sum(abs(_DXY_WEIGHTS[c]) for c in joined.columns)
    log_idx = sum((_DXY_WEIGHTS[c] / total) * np.log(joined[c]) for c in joined.columns)
    out = pd.DataFrame({"datetime": joined.index, "close": 100 * np.exp(log_idx - log_idx.iloc[0])}).reset_index(drop=True)
    return out


async def _fetch_dxy_from_pairs(limit: int = 30) -> Optional[pd.DataFrame]:
    from routers.scan_fetchers import fetch_klines_fallback
    syms = list(_DXY_WEIGHTS)
    dfs = await asyncio.gather(
        *[fetch_klines_fallback(s, "1d", limit=limit, timeout=10.0) for s in syms],
        return_exceptions=True,
    )
    frames = {s: d for s, d in zip(syms, dfs) if d is not None and not isinstance(d, Exception)}
    return synthetic_dxy(frames)


async def fetch_dxy_daily(limit: int = 30) -> Optional[pd.DataFrame]:
    """DXY quotidien : Twelve Data si une clé existe, sinon DXY calculé depuis les paires forex."""
    if not TWELVE_DATA_API_KEY:
        return await _fetch_dxy_from_pairs(limit)

    url = "https://api.twelvedata.com/time_series"
    params = {
        "symbol": DXY_SYMBOL_TD,
        "interval": "1day",
        "outputsize": limit,
        "apikey": TWELVE_DATA_API_KEY,
        "format": "JSON",
        "order": "ASC",
    }
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            r = await client.get(url, params=params)
            r.raise_for_status()
            data = r.json()
        values = data.get("values", [])
        if not values:
            return None
        df = pd.DataFrame(values)
        df["close"] = df["close"].astype(float)
        df["datetime"] = pd.to_datetime(df["datetime"])
        return df
    except Exception:
        return None


def _dxy_momentum(df: pd.DataFrame, days: int = 5) -> dict:
    """Compute 5-day momentum and 20-day trend for DXY."""
    if len(df) < days + 1:
        return {"momentum_5d": 0.0, "trend_20d": 0.0, "current": None}
    current = float(df["close"].iloc[-1])
    past_5 = float(df["close"].iloc[-(days + 1)])
    past_20 = float(df["close"].iloc[-21]) if len(df) >= 21 else float(df["close"].iloc[0])
    momentum = (current - past_5) / past_5
    trend = (current - past_20) / past_20
    return {
        "current": round(current, 4),
        "momentum_5d": round(momentum, 5),
        "trend_20d": round(trend, 5),
    }


async def get_dxy_momentum(days: int = 5) -> dict:
    """DXY momentum. Source réelle uniquement : "live", "cache" (dernière valeur
    réelle de moins de 24 h) ou "unavailable" (aucun ajustement, jamais de données inventées)."""
    from time import monotonic
    now = monotonic()
    source = "live"
    if _dxy_cache["df"] is None or (now - _dxy_cache["ts"]) > _DXY_CACHE_TTL:
        df = await fetch_dxy_daily(limit=max(30, days + 10))
        if df is not None:
            _dxy_cache["df"] = df
            _dxy_cache["ts"] = now
        elif _dxy_cache["df"] is not None and (now - _dxy_cache["ts"]) <= 86400:
            df = _dxy_cache["df"]
            source = "cache"
        else:
            from utils.metrics import inc_labeled
            inc_labeled("source_unavailable", {"source": "dxy"})
            return {"current": None, "momentum_5d": 0.0, "trend_20d": 0.0,
                    "source": "unavailable"}
    else:
        df = _dxy_cache["df"]

    momentum = _dxy_momentum(df, days=days)
    momentum["source"] = source
    return momentum


def _apply_dxy_adjustment(symbol: str, score: float, dxy: dict) -> tuple[float, list[str]]:
    """
    Adjust signal score for major USD pairs based on DXY momentum.
    - EUR/USD, GBP/USD, AUD/USD, NZD/USD : stronger DXY → weaker pair
    - USD/JPY, USD/CHF, USD/CAD : stronger DXY → stronger pair
    """
    reasons = []
    if dxy.get("source") == "unavailable":
        return score, ["DXY indisponible — aucun ajustement appliqué"]
    momentum = dxy.get("momentum_5d", 0.0)
    threshold = 0.005  # 0.5% over 5 days

    inverse_pairs = {"EUR/USD", "GBP/USD", "AUD/USD", "NZD/USD"}
    direct_pairs = {"USD/JPY", "USD/CHF", "USD/CAD"}

    if abs(momentum) < threshold:
        return score, reasons

    if symbol in inverse_pairs:
        if momentum > 0:
            score -= 10
            reasons.append(f"DXY bullish (+{momentum*100:.1f}% 5j) → {symbol} drag")
        else:
            score += 10
            reasons.append(f"DXY bearish ({momentum*100:.1f}% 5j) → {symbol} lift")
    elif symbol in direct_pairs:
        if momentum > 0:
            score += 10
            reasons.append(f"DXY bullish (+{momentum*100:.1f}% 5j) → {symbol} lift")
        else:
            score -= 10
            reasons.append(f"DXY bearish ({momentum*100:.1f}% 5j) → {symbol} drag")

    return score, reasons


async def get_forex_context(symbol: str, score: float = 0.0) -> dict:
    """
    Full Forex context for a signal:
    - macro_risk / post_news_volatility from economic calendar
    - DXY momentum adjustment
    """
    macro = await get_macro_context()
    dxy = await get_dxy_momentum(days=5)
    adjusted_score, reasons = _apply_dxy_adjustment(symbol, score, dxy)

    return {
        "macro_risk": macro["macro_risk"],
        "post_news_volatility": macro["post_news_volatility"],
        "next_event": macro["next_event"],
        "high_events_48h": macro["high_events_48h"],
        "dxy": dxy,
        "score_adjustment": round(adjusted_score - score, 1),
        "reasons": reasons,
    }


async def should_suspend_forex(symbol: str) -> tuple[bool, dict]:
    """Return True if scan should be suspended due to macro risk."""
    ctx = await get_forex_context(symbol)
    return ctx["macro_risk"], ctx
