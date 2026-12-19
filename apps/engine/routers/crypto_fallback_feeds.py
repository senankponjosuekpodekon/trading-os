"""Secours crypto gratuits (sans clé) quand Binance est injoignable ou refuse l'IP du VPS.

Bybit v5 et OKX v5 exposent des bougies publiques. Mêmes colonnes que
`fetch_binance_klines` (time en ms croissant, bougie en formation retirée).
"""
from __future__ import annotations

import time
from typing import Optional

import httpx
import pandas as pd

from routers.symbol_mappings import SYMBOL_TO_BINANCE
from utils.logger import get_logger

logger = get_logger(__name__)

_TF_MS = {"1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000,
          "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000}
_BYBIT_INTERVAL = {"1m": "1", "5m": "5", "15m": "15", "30m": "30", "1h": "60", "4h": "240", "1d": "D"}
_OKX_BAR = {"1m": "1m", "5m": "5m", "15m": "15m", "30m": "30m", "1h": "1H", "4h": "4H", "1d": "1D"}


def _to_frame(rows: list[list], interval: str, now_ms: Optional[int] = None) -> Optional[pd.DataFrame]:
    """rows = [[ts_ms, o, h, l, c, vol], ...] dans n'importe quel ordre."""
    if not rows:
        return None
    df = pd.DataFrame([r[:6] for r in rows], columns=["time", "open", "high", "low", "close", "volume"])
    df["time"] = df["time"].astype("int64")
    for col in ("open", "high", "low", "close", "volume"):
        df[col] = df[col].astype(float)
    df = df.sort_values("time").drop_duplicates("time").reset_index(drop=True)
    now_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    candle_ms = _TF_MS.get(interval, 3_600_000)
    if len(df) > 1 and int(df["time"].iloc[-1]) + candle_ms > now_ms:
        df = df.iloc[:-1].reset_index(drop=True)  # bougie en formation
    return df


def parse_bybit(payload: dict, interval: str, now_ms: Optional[int] = None) -> Optional[pd.DataFrame]:
    if not isinstance(payload, dict) or payload.get("retCode") != 0:
        return None
    return _to_frame(((payload.get("result") or {}).get("list")) or [], interval, now_ms)


def parse_okx(payload: dict, interval: str, now_ms: Optional[int] = None) -> Optional[pd.DataFrame]:
    if not isinstance(payload, dict) or payload.get("code") != "0":
        return None
    return _to_frame(payload.get("data") or [], interval, now_ms)


def _okx_inst(binance_sym: str) -> Optional[str]:
    for quote in ("USDT", "USDC", "USD"):
        if binance_sym.endswith(quote) and len(binance_sym) > len(quote):
            return f"{binance_sym[:-len(quote)]}-{quote}"
    return None


async def _get_json(url: str, params: dict) -> Optional[dict]:
    try:
        async with httpx.AsyncClient(timeout=8) as client:
            r = await client.get(url, params=params)
            r.raise_for_status()
            return r.json()
    except Exception as exc:
        logger.warning("crypto_fallback_failed", url=url, error_type=type(exc).__name__)
        return None


async def fetch_bybit_klines(symbol: str, interval: str, limit: int = 300) -> Optional[pd.DataFrame]:
    sym = SYMBOL_TO_BINANCE.get(symbol)
    iv = _BYBIT_INTERVAL.get(interval)
    if not sym or not iv:
        return None
    data = await _get_json("https://api.bybit.com/v5/market/kline",
                           {"category": "spot", "symbol": sym, "interval": iv, "limit": min(limit, 1000)})
    return parse_bybit(data, interval) if data else None


async def fetch_okx_klines(symbol: str, interval: str, limit: int = 300) -> Optional[pd.DataFrame]:
    sym = SYMBOL_TO_BINANCE.get(symbol)
    inst = _okx_inst(sym) if sym else None
    bar = _OKX_BAR.get(interval)
    if not inst or not bar:
        return None
    data = await _get_json("https://www.okx.com/api/v5/market/candles",
                           {"instId": inst, "bar": bar, "limit": min(limit, 300)})
    return parse_okx(data, interval) if data else None
