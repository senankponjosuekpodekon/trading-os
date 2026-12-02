"""
Compression → Breakout — détecteur générique (méthode RelaxedTrader ORB).

Pattern mesurable : un marché "calme" (range du jour < moyenne des
~39 ranges précédents) suivi d'une cassure dans le sens de la tendance
SMA → expansion de volatilité probable.

Utilisé par :
- gold_breakout_setup (XAU, bonus direction-aware)
- le bonus confluence générique COMMODITY/INDICES/FOREX
- le filtre daily_sma_filter des entry_rules
"""
import numpy as np
import pandas as pd


def daily_bars(df) -> pd.DataFrame:
    """Resample n'importe quel TF en barres journalières OHLC UTC.
    Tolère epoch s/ms/us/ns et datetimes."""
    t = df["time"]
    if np.issubdtype(t.dtype, np.number):
        v = float(t.iloc[0])
        unit = "ns" if v > 1e17 else "us" if v > 1e14 else "ms" if v > 1e11 else "s"
        dt = pd.to_datetime(t, unit=unit, utc=True)
    else:
        dt = pd.to_datetime(t, utc=True)
    d = df.copy()
    d["d"] = dt.dt.floor("D")
    return d.groupby("d").agg(
        open=("open", "first"), high=("high", "max"),
        low=("low", "min"), close=("close", "last"),
    )


def compression_breakout_setup(df, quiet_days: int = 39, sma_short: int = 5, sma_long: int = 50) -> dict:
    """
    Retourne {detected, direction, details, reasons}.
    BUY  : jour calme + close > SMA5 + close > SMA50 + close > veille
    SELL : jour calme + close < SMA5 + close < SMA50 + close < veille
    """
    res = {"detected": False, "direction": None, "details": {}, "reasons": []}
    if df is None or len(df) < 10:
        return res
    try:
        d = daily_bars(df)
    except Exception:
        return res
    if len(d) < quiet_days + 2:
        return res

    rng = d["high"] - d["low"]
    closes = d["close"]
    last_range = float(rng.iloc[-1])
    avg_range = float(rng.iloc[-(quiet_days + 1):-1].mean())
    quiet = last_range < avg_range
    c_last = float(closes.iloc[-1])
    c_prev = float(closes.iloc[-2])
    sma_s = float(closes.rolling(sma_short).mean().iloc[-1])
    sma_l = float(closes.rolling(sma_long).mean().iloc[-1])

    res["details"] = {
        "quiet_day": quiet, "last_range": round(last_range, 2),
        "avg_range": round(avg_range, 2), "close": round(c_last, 2),
        f"sma{sma_short}": round(sma_s, 2), f"sma{sma_long}": round(sma_l, 2),
    }
    if not quiet:
        return res

    if c_last > sma_s and c_last > sma_l and c_last > c_prev:
        res.update(detected=True, direction="BUY", reasons=[
            f"Compression Breakout : jour calme (range {last_range:.1f} < moy {avg_range:.1f}) → expansion",
            f"Filtre tendance : close {c_last:.2f} > SMA{sma_short} {sma_s:.2f} et > SMA{sma_long} {sma_l:.2f}",
        ])
    elif c_last < sma_s and c_last < sma_l and c_last < c_prev:
        res.update(detected=True, direction="SELL", reasons=[
            f"Compression Breakdown : jour calme (range {last_range:.1f} < moy {avg_range:.1f}) → expansion baissière",
            f"Filtre tendance : close {c_last:.2f} < SMA{sma_short} {sma_s:.2f} et < SMA{sma_long} {sma_l:.2f}",
        ])
    return res
