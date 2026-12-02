"""
Gold Specialist Module — Phase E

Provides gold-specific enhancements for XAU/USD trading:
- DXY inverse correlation: when DXY is bearish, gold gets a bullish bias bonus
- Session awareness: London/NY overlap (13:00-17:00 UTC) = highest volume for gold
- Safe haven behavior: in VOLATILE regime, gold tends to attract inflows (bullish bias)
- ATR adaptation: gold has wider ranges, so ATR multiplier is adjusted

All calculations are look-ahead free and use only data available at scan time.
"""
from typing import Optional
import structlog

log = structlog.get_logger()


# Session windows in UTC hours
SESSION_LONDON = (7, 16)    # 07:00–16:00 UTC
SESSION_NY     = (12, 21)   # 12:00–21:00 UTC
SESSION_OVERLAP = (12, 16)  # London/NY overlap = peak gold volume
SESSION_ASIAN  = (0, 7)     # 00:00–07:00 UTC (low vol for gold)


def _is_in_session(utc_hour: int, session: tuple) -> bool:
    return session[0] <= utc_hour < session[1]


def get_session_info(utc_hour: int) -> dict:
    """Returns session info for gold trading."""
    in_london = _is_in_session(utc_hour, SESSION_LONDON)
    in_ny = _is_in_session(utc_hour, SESSION_NY)
    in_overlap = _is_in_session(utc_hour, SESSION_OVERLAP)
    in_asian = _is_in_session(utc_hour, SESSION_ASIAN)

    if in_overlap:
        session = "LONDON_NY_OVERLAP"
        vol_multiplier = 1.3
    elif in_london:
        session = "LONDON"
        vol_multiplier = 1.1
    elif in_ny:
        session = "NEW_YORK"
        vol_multiplier = 1.0
    elif in_asian:
        session = "ASIAN"
        vol_multiplier = 0.6
    else:
        session = "OFF_HOURS"
        vol_multiplier = 0.4

    return {
        "session": session,
        "vol_multiplier": vol_multiplier,
        "in_london": in_london,
        "in_ny": in_ny,
        "in_overlap": in_overlap,
    }


def dxy_correlation_bonus(
    signal: str,
    dxy_data: Optional[dict],
) -> tuple[int, list[str]]:
    """
    DXY inverse correlation: when Dollar Index is bearish, gold gets bullish bias.
    Returns (score_bonus, reasons).
    """
    if not dxy_data:
        return 0, []

    bonus = 0
    reasons = []

    dxy_trend = dxy_data.get("trend")  # "bullish" | "bearish" | "neutral"
    dxy_change = dxy_data.get("change_pct")

    if dxy_trend == "bearish" and signal == "BUY":
        bonus += 15
        reasons.append(f"DXY bearish ({dxy_change:+.2f}%) → gold bullish bias (+15)")
    elif dxy_trend == "bullish" and signal == "SELL":
        bonus -= 15
        reasons.append(f"DXY bullish ({dxy_change:+.2f}%) → gold bearish bias (-15)")
    elif dxy_trend == "bearish" and signal == "SELL":
        bonus += 5  # counter-trend: reduced conviction
        reasons.append("DXY bearish but SELL signal → reduced conviction (+5)")
    elif dxy_trend == "bullish" and signal == "BUY":
        bonus += 5
        reasons.append("DXY bullish but BUY signal → reduced conviction (+5)")

    return bonus, reasons


def session_bonus(signal: str, utc_hour: int) -> tuple[int, list[str]]:
    """
    Session-based scoring: gold moves best during London/NY overlap.
    Returns (score_bonus, reasons).
    """
    info = get_session_info(utc_hour)
    bonus = 0
    reasons = []

    if info["session"] == "LONDON_NY_OVERLAP":
        bonus += 10
        reasons.append("Gold session: London/NY overlap (peak volume, +10)")
    elif info["session"] == "LONDON":
        bonus += 5
        reasons.append("Gold session: London (+5)")
    elif info["session"] == "ASIAN":
        bonus -= 8
        reasons.append("Gold session: Asian (low volume for gold, -8)")
    elif info["session"] == "OFF_HOURS":
        bonus -= 12
        reasons.append("Gold session: off-hours (thin liquidity, -12)")

    return bonus, reasons


def safe_haven_bonus(
    signal: str,
    regime: Optional[dict],
) -> tuple[int, list[str]]:
    """
    Safe haven behavior: in VOLATILE regime, gold tends to attract inflows (bullish bias).
    Returns (score_bonus, reasons).
    """
    if not regime:
        return 0, []

    regime_name = regime.get("regime", "UNKNOWN")
    bonus = 0
    reasons = []

    if regime_name == "VOLATILE":
        if signal == "BUY":
            bonus += 12
            reasons.append("VOLATILE regime → gold safe haven inflow bias (+12)")
        else:
            bonus -= 8
            reasons.append("VOLATILE regime → SELL gold against safe haven flow (-8)")

    return bonus, reasons


def gold_atr_adjustment(
    atr: float,
    close: float,
    session_info: dict,
) -> tuple[float, float, float]:
    """
    Adapt ATR multipliers for gold based on session.
    Returns (sl_mult, tp1_mult, tp2_mult).
    """
    vol_mult = session_info.get("vol_multiplier", 1.0)

    # Base multipliers for gold (wider than forex due to higher volatility)
    # Plafond R:R = tp1_mult / sl_mult = 3.8 / 2.0 = 1.9 — garantit R:R ≥ 1.5 après ajustement SL
    sl_mult = 2.0 * vol_mult
    tp1_mult = 3.8 * vol_mult
    tp2_mult = 5.5 * vol_mult

    # Cap the multipliers to reasonable bounds
    sl_mult = min(max(sl_mult, 1.0), 4.0)
    tp1_mult = min(max(tp1_mult, 2.5), 8.0)
    tp2_mult = min(max(tp2_mult, 3.5), 10.0)

    return sl_mult, tp1_mult, tp2_mult


def is_gold_symbol(symbol: str) -> bool:
    """Check if the symbol is a gold/XAU symbol."""
    s = symbol.upper().replace("/", "")
    return s in ("XAUUSD", "XAU/USD", "PAXGUSDT", "PAXG/USDT", "XAUUSDT") or "XAU" in s


def _daily_bars(df):
    """Resample n'importe quel TF en barres journalières (OHLC UTC).
    df doit avoir colonnes time/open/high/low/close."""
    import numpy as np
    import pandas as pd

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


def gold_breakout_setup(df, quiet_days: int = 39, sma_short: int = 5, sma_long: int = 50) -> dict:
    """
    Opening-Range-Breakout adapté au gold (méthode RelaxedTrader) :
      1. Jour calme    : range du jour < moyenne des ~39 ranges précédents
      2. Tendance légère : close daily > SMA(5)
      3. Filtre long   : close daily > SMA(50) — le filtre ~100j des
         sources, ramené à 50j pour rester dans la fenêtre de fetch
      4. Déclencheur   : close du jour > close de la veille (le prix
         "prouve" le mouvement, équivalent du buy-stop rempli)
    Retourne {detected, direction, details, reasons}. BUY = edge
    mesuré (sources) ; SELL = dégradé (setup réel mais edge non
    prouvé) → bonus moindre appliqué côté scan_analysis.
    """
    res = {"detected": False, "direction": None, "details": {}, "reasons": []}
    if df is None or len(df) < 10:
        return res
    try:
        d = _daily_bars(df)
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

    details = {
        "quiet_day": quiet, "last_range": round(last_range, 2),
        "avg_range": round(avg_range, 2),
        "close": round(c_last, 2),
        f"sma{sma_short}": round(sma_s, 2), f"sma{sma_long}": round(sma_l, 2),
    }
    res["details"] = details

    if not quiet:
        return res

    if c_last > sma_s and c_last > sma_l and c_last > c_prev:
        res["detected"] = True
        res["direction"] = "BUY"
        res["reasons"] = [
            f"Gold Breakout : jour calme (range {last_range:.1f} < moy {avg_range:.1f}) → expansion",
            f"Filtre tendance : close {c_last:.2f} > SMA{sma_short} {sma_s:.2f} et > SMA{sma_long} {sma_l:.2f}",
        ]
    elif c_last < sma_s and c_last < sma_l and c_last < c_prev:
        res["detected"] = True
        res["direction"] = "SELL"
        res["reasons"] = [
            f"Gold Breakdown : jour calme (range {last_range:.1f} < moy {avg_range:.1f}) → expansion baissière",
            f"Filtre tendance : close {c_last:.2f} < SMA{sma_short} {sma_s:.2f} et < SMA{sma_long} {sma_l:.2f}",
        ]
    return res


def gold_specialist_bonus(
    signal: str,
    score: int,
    regime: Optional[dict],
    dxy_data: Optional[dict],
    utc_hour: int,
) -> tuple[int, list[str]]:
    """
    Apply all gold-specific bonuses to the score.
    Only called when the asset is XAU/USD.
    Returns (total_bonus, all_reasons).
    """
    total_bonus = 0
    all_reasons = []

    # DXY correlation
    dxy_bonus, dxy_reasons = dxy_correlation_bonus(signal, dxy_data)
    total_bonus += dxy_bonus
    all_reasons += dxy_reasons

    # Session awareness
    s_bonus, s_reasons = session_bonus(signal, utc_hour)
    total_bonus += s_bonus
    all_reasons += s_reasons

    # Safe haven in volatile regime
    sh_bonus, sh_reasons = safe_haven_bonus(signal, regime)
    total_bonus += sh_bonus
    all_reasons += sh_reasons

    return total_bonus, all_reasons
