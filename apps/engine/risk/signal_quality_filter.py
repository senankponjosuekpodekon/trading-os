"""
Signal Quality Filter — multi-layer gate applied at signal generation time.

Layers (from filt.md architecture):
  1. Regime filter          — (already in scan.py via detect_regime)
  2. Session/timing filter  — block signals outside optimal session windows
  3. Liquidity gate         — hard reject if liquidity score < threshold
  4. MTF confluence         — (already in scan.py via mtf_context)
  5. Correlation filter     — (already in scan.py via smc/liquidity)
  6. Execution filter       — reject if spread > X% of TP distance
  7. Event freeze           — block signals near high-impact macro events
  8. Extreme regime         — block if ATR > 90th percentile (stand-aside)
  9. Wick/body ratio        — reject false breakouts (wick > 2x body)
 10. VWAP filter            — penalize signals against intraday VWAP
 11. CVD/OBV divergence     — reject price/volume divergence
 12. Seasonal cycles        — penalize known adverse seasonal patterns
 13. Funding rate gate      — crypto: reject extreme funding rates
 14. DXY macro gate         — gold: penalize when DXY momentum conflicts
 15. Volume normalization   — BRVM: per-symbol relative volume
 16. Correlation breakdown  — detect when historically correlated assets diverge
 17. Vol term structure     — short vs long ATR ratio (VIX proxy), penalize stress/complacency

Usage:
    from risk.signal_quality_filter import apply_quality_gate
    result = apply_quality_gate(signal, asset_type, symbol, entry, tp1, df,
                                session_info, liquidity_data, news_context,
                                regime, atr_value, onchain_context, dxy_data)
    if not result["passed"]:
        # signal is rejected — don't persist or display
"""
from datetime import datetime, timezone
from typing import Optional
import structlog

log = structlog.get_logger()

# ── Minimum liquidity scores by asset type ──────────────────────────
MIN_LIQUIDITY_SCORE = {
    "CRYPTO": 20.0,
    "FOREX": 50.0,
    "COMMODITY": 40.0,
    "GOLD": 50.0,
    "SYNTHETIC": 40.0,
    "BRVM": 10.0,
    "US_STOCK": 40.0,
}

# ── Session windows by asset type (UTC hours) ───────────────────────
SESSION_WINDOWS = {
    "CRYPTO": None,
    "SYNTHETIC": None,
    "FOREX": {
        "optimal": [(7, 22)],
        # Asie profonde (0-7h UTC : spreads larges, fausse volatilité)
        # + clôture NY (21h+ : carnet fin)
        "avoid": [(0, 7), (21, 24)],
        "weekend_block": True,
    },
    "GOLD": {
        "optimal": [(7, 22)],
        "avoid": [(0, 7)],
        "weekend_block": True,
    },
    "COMMODITY": {
        "optimal": [(7, 22)],
        "avoid": [(21, 22)],
        "weekend_block": True,
    },
    "US_STOCK": {
        "optimal": [(14, 21)],
        "avoid": [(0, 14), (21, 24)],
        "weekend_block": True,
    },
    "BRVM": {
        "optimal": [(9, 15)],
        "avoid": [(0, 9), (15, 24)],
        "weekend_block": True,
    },
}

MIN_VOLUME_RATIO = 1.3
MAX_SPREAD_PCT_OF_TP = 15.0
MAX_SPREAD_PCT_OF_TP_INTRADAY = 10.0   # TF <1h : spread ne doit pas dépasser 10% du TP1
_INTRADAY_TFS = {"1m", "5m", "15m", "30m"}
EXTREME_ATR_PERCENTILE = 90.0
MAX_WICK_BODY_RATIO = 2.0
# Métaux/commodités : les chasses aux stops au-dessus des highs de
# session sont structurelles (XAU produit des mèches > 2x corps sur des
# breakouts légitimes). Seuil dur assoupli, pénalité douce décalée.
MAX_WICK_BODY_RATIO_METALS = 2.5
_WICK_PENALTY_START_METALS = 1.5
_WICK_METAL_TYPES = {"GOLD", "COMMODITY"}

# Le VWAP du filtre est un rolling 20 barres, pas ancré session —
# légitime sur crypto (convention 24/7) et actions (sessions discrètes),
# beaucoup plus faible sur forex/métaux/commodités où "le VWAP du jour"
# est arbitraire. Pénalité réduite de moitié là-bas, pas supprimée.
_VWAP_REDUCED_TYPES = {"FOREX", "GOLD", "COMMODITY"}
_VWAP_REDUCED_FACTOR = 0.5
EXTREME_FUNDING_RATE = 0.1
DXY_CONFLICT_THRESHOLD = 0.3
DIVERGENCE_LOOKBACK = 20

# ── Correlation breakdown thresholds ────────────────────────────────
CORRELATION_LOOKBACK = 30          # bars to compute rolling correlation
CORRELATION_BREAKDOWN_THRESHOLD = 0.3  # below this = breakdown (was ~0.7+)
CORRELATION_BREAKDOWN_PENALTY = 0.10

# ── Vol term structure thresholds ───────────────────────────────────
VOL_TERM_SHORT_WINDOW = 5         # short-term ATR window (bars)
VOL_TERM_LONG_WINDOW = 50         # long-term ATR window (bars)
VOL_TERM_CONTANGO_RATIO = 2.0     # short > long * 2.0 = contango (vol spiking)
VOL_TERM_BACKWARDATION_RATIO = 0.5  # short < long * 0.5 = backwardation (vol collapsing)
VOL_TERM_PENALTY = 0.08

# ── Seasonal patterns: (month, day_start, day_end, asset_types, desc, penalty) ─
SEASONAL_PATTERNS = [
    (1, 1, 5, None, "January effect — early month volatility", 0.05),
    (3, 14, 20, None, "Mid-March — quarter-end rebalancing", 0.05),
    (6, 25, 30, None, "Quarter-end window dressing", 0.05),
    (9, 14, 20, None, "Quad witching / quarter-end", 0.08),
    (12, 24, 31, None, "Holiday low liquidity", 0.10),
    (12, 31, 31, ["FOREX", "GOLD", "COMMODITY"], "New Year Eve — thin book", 0.15),
]


def _is_in_window(hour: int, windows: list[tuple[int, int]]) -> bool:
    for start, end in windows:
        if start <= end:
            if start <= hour < end:
                return True
        else:
            if hour >= start or hour < end:
                return True
    return False


# ════════════════════════════════════════════════════════════════════
# LAYER 2 — Session/timing filter
# ════════════════════════════════════════════════════════════════════
def _check_session(asset_type: str, session_info: dict,
                   timeframe: Optional[str] = None) -> dict:
    windows = SESSION_WINDOWS.get(asset_type)
    hour = session_info.get("hour", datetime.now(timezone.utc).hour)
    is_weekend = session_info.get("is_weekend", False)

    if windows is None:
        # Crypto trade 24/7 mais le week-end la liquidité CEX/DEX s'effondre
        # → faux breakouts. Pénalité légère, pas de bloc (le marché est ouvert).
        # SYNTHETIC (Deriv V75/BOOM…) : liquidité constante, aucune pénalité.
        if asset_type == "CRYPTO" and is_weekend:
            return {
                "passed": True, "reason": None, "layer": "session",
                "session_penalty": 0.10, "in_optimal": False,
            }
        return {"passed": True, "reason": None, "layer": "session"}

    if is_weekend and windows.get("weekend_block", False):
        return {
            "passed": False,
            "reason": f"Weekend block — {asset_type} signals suspended",
            "layer": "session",
        }

    avoid = windows.get("avoid", [])
    if _is_in_window(hour, avoid):
        return {
            "passed": False,
            "reason": f"Off-session (UTC hour {hour}) — {asset_type} signals suspended",
            "layer": "session",
        }

    optimal = windows.get("optimal", [])
    in_optimal = _is_in_window(hour, optimal)
    # Intraday (<1h) : hors session optimale les scalps forex/métaux se
    # font systématiquement piéger par les spreads Asie et les mèches
    # sans suivi — veto dur là où le swing supporte une pénalité douce.
    if not in_optimal and timeframe in _INTRADAY_TFS:
        return {
            "passed": False,
            "reason": f"Off-session intraday (UTC hour {hour}) — {asset_type} scalp {timeframe} suspendu",
            "layer": "session",
        }
    return {
        "passed": True, "reason": None, "layer": "session",
        "in_optimal": in_optimal,
        "session_penalty": 0.0 if in_optimal else 0.15,
    }


# ════════════════════════════════════════════════════════════════════
# LAYER 3 — Liquidity gate
# ════════════════════════════════════════════════════════════════════
def _check_liquidity(asset_type: str, liquidity_data: Optional[dict]) -> dict:
    if not liquidity_data:
        return {"passed": True, "reason": None, "layer": "liquidity", "score": None}

    score = liquidity_data.get("score", 50.0)
    min_score = MIN_LIQUIDITY_SCORE.get(asset_type, 20.0)

    if score < min_score:
        return {
            "passed": False,
            "reason": f"Liquidity score {score:.1f} < {min_score} — signal rejected",
            "layer": "liquidity", "score": score,
        }

    return {"passed": True, "reason": None, "layer": "liquidity", "score": score}


# ════════════════════════════════════════════════════════════════════
# LAYER 3b — Volume gate (with BRVM per-symbol normalization)
# ════════════════════════════════════════════════════════════════════
# Sources dont le "volume" ne mesure pas des unités échangées :
# yfinance métaux/forex ≈ 0 ou absent ; tick_volume MT5 = nb de ticks ;
# synthétiques Deriv = bruit de ticks. Rejeter dessus = faux négatifs.
_VOLUME_UNRELIABLE_SOURCES = {"yfinance", "deriv_ws", "synthetic"}
# MT5 tick_volume : corrélé au volume réel mais de magnitude différente
# — seuil assoupli en attendant le recalibrage par percentiles.
_VOLUME_SOURCE_MIN_RATIO = {
    "mt5": 0.4,
    "binance": 0.5,
}
_VOLUME_EXEMPT_ASSET_TYPES = {"SYNTHETIC"}


def _check_volume_gate(df, signal: str, asset_type: str = "", symbol: str = "",
                       price_source: Optional[str] = None) -> dict:
    if df is None or "volume" not in df.columns or len(df) < 20:
        return {"passed": True, "reason": None, "layer": "volume"}
    if asset_type in _VOLUME_EXEMPT_ASSET_TYPES:
        return {"passed": True, "reason": None, "layer": "volume"}
    if price_source in _VOLUME_UNRELIABLE_SOURCES:
        return {"passed": True, "reason": None, "layer": "volume"}

    try:
        # La dernière bougie est EN COURS de formation : son volume partiel
        # (par ex. ~12% sur une bougie 4h à 30 min) rejette structurellement
        # presque tout. On mesure sur la dernière bougie CLÔTURÉE (iloc[-2]),
        # et la moyenne exclut la bougie en cours.
        closed = df["volume"].iloc[:-1] if len(df) >= 21 else df["volume"]
        if len(closed) < 10:
            return {"passed": True, "reason": None, "layer": "volume"}
        recent_vol = float(closed.iloc[-1])
        avg_vol = float(closed.iloc[-20:].mean())
        if avg_vol <= 0:
            return {"passed": True, "reason": None, "layer": "volume"}

        vol_ratio = recent_vol / avg_vol

        # BRVM: structurally thin volume — use per-symbol 50-period avg
        min_ratio = _VOLUME_SOURCE_MIN_RATIO.get(price_source, 0.5)
        target_ratio = MIN_VOLUME_RATIO
        if asset_type == "BRVM":
            min_ratio = 0.3
            target_ratio = 0.8
            if len(closed) >= 50:
                avg_vol_50 = float(closed.iloc[-50:].mean())
                if avg_vol_50 > 0:
                    vol_ratio = recent_vol / avg_vol_50

        if vol_ratio < min_ratio:
            return {
                "passed": False,
                "reason": f"Volume ratio {vol_ratio:.2f} < {min_ratio} — insufficient conviction",
                "layer": "volume", "vol_ratio": vol_ratio,
            }

        penalty = 0.0
        if vol_ratio < target_ratio:
            penalty = (target_ratio - vol_ratio) * 0.3

        return {
            "passed": True, "reason": None, "layer": "volume",
            "vol_ratio": vol_ratio, "volume_penalty": penalty,
        }
    except Exception:
        return {"passed": True, "reason": None, "layer": "volume"}


# ════════════════════════════════════════════════════════════════════
# LAYER 6 — Spread/slippage filter
# ════════════════════════════════════════════════════════════════════
def _check_spread_vs_tp(asset_type: str, liquidity_data: Optional[dict],
                        entry: Optional[float], tp1: Optional[float],
                        timeframe: Optional[str] = None) -> dict:
    if not liquidity_data or entry is None or tp1 is None:
        return {"passed": True, "reason": None, "layer": "spread"}

    # Spread explicite (ex: bridge MT5 symbol_info, % du prix) prioritaire.
    # Sinon proxy par score, calibré Binance et donc réservé au CRYPTO.
    # Hors crypto sans spread explicite : le filtre est INACTIF (laisse passer)
    # et le signale par `spread_unknown` — pas de veto sur une donnée absente.
    explicit_spread = liquidity_data.get("spread_pct")
    if explicit_spread is not None:
        spread_pct = float(explicit_spread)
    elif asset_type != "CRYPTO":
        return {"passed": True, "reason": None, "layer": "spread",
                "spread_unknown": True}
    else:
        spread_score = liquidity_data.get("spread_score", 15.0)
        spread_pct_map = {30: 0.01, 25: 0.05, 20: 0.1, 10: 0.5, 5: 1.0, 0: 2.0}
        spread_pct = spread_pct_map.get(int(spread_score), 0.1)

    tp_distance = abs(tp1 - entry)
    tp_distance_pct = (tp_distance / entry) * 100 if entry > 0 else 0
    if tp_distance_pct <= 0:
        return {"passed": True, "reason": None, "layer": "spread"}

    spread_of_tp = (spread_pct / tp_distance_pct) * 100
    # Intraday (<1h) : le spread mange une part structurelle d'un TP
    # court — seuil resserré pour ne pas valider un R:R illusoire.
    max_spread_of_tp = (MAX_SPREAD_PCT_OF_TP_INTRADAY
                        if timeframe in _INTRADAY_TFS else MAX_SPREAD_PCT_OF_TP)
    if spread_of_tp > max_spread_of_tp:
        return {
            "passed": False,
            "reason": f"Spread {spread_pct:.2f}% = {spread_of_tp:.1f}% of TP distance — slippage risk",
            "layer": "spread", "spread_pct": spread_pct, "spread_of_tp": spread_of_tp,
        }

    return {"passed": True, "reason": None, "layer": "spread",
            "spread_pct": spread_pct, "spread_of_tp": spread_of_tp}


# ════════════════════════════════════════════════════════════════════
# LAYER 7 — Event freeze (news filter unification)
# ════════════════════════════════════════════════════════════════════
# Event → marchés sensibles. Les synthétiques Deriv (prix générés) et la
# BRVM (décorrélée des news US) ne sont jamais gelés par le calendrier.
_EVENT_MARKET_MAP = [
    (("opec", "eia", "crude", "inventor", "petroleum"), {"COMMODITY"}),
    (("ecb", "boe", "boj"), {"FOREX", "INDICES"}),
    (("nfp", "nonfarm", "cpi", "ppi", "inflation", "fomc", "fed ",
      "rate decision", "gdp", "retail sales", "payroll"),
     {"FOREX", "GOLD", "COMMODITY", "INDICES", "US_STOCK", "CRYPTO"}),
]
_EVENT_EXEMPT_ASSET_TYPES = {"SYNTHETIC", "BRVM"}
_EVENT_DEFAULT_MARKETS = {"FOREX", "GOLD", "COMMODITY", "INDICES", "US_STOCK", "CRYPTO"}


def _check_event_freeze(news_context: Optional[dict], asset_type: str = "") -> dict:
    if not news_context or asset_type in _EVENT_EXEMPT_ASSET_TYPES:
        return {"passed": True, "reason": None, "layer": "event_freeze"}

    macro_risk = news_context.get("macro_risk", False)
    post_news = news_context.get("post_news_volatility", False)

    if macro_risk:
        next_event = news_context.get("next_event", {})
        ev_title = next_event.get("title", "unknown") if isinstance(next_event, dict) else "unknown"
        # Veto ciblé : seuls les marchés réellement sensibles à cet event
        # sont gelés — un NFP ne doit pas suspendre les synthétiques.
        title_l = str(ev_title).lower()
        markets = _EVENT_DEFAULT_MARKETS
        for keywords, mkt in _EVENT_MARKET_MAP:
            if any(k in title_l for k in keywords):
                markets = mkt
                break
        # Asset type inconnu/vide → comportement conservateur : gel.
        if not asset_type or asset_type in markets:
            return {
                "passed": False,
                "reason": f"Event freeze — high-impact event imminent ({ev_title})",
                "layer": "event_freeze",
            }
        return {"passed": True, "reason": None, "layer": "event_freeze"}

    if post_news:
        return {
            "passed": True, "reason": None, "layer": "event_freeze",
            "post_news_penalty": 0.10,
        }

    return {"passed": True, "reason": None, "layer": "event_freeze"}


# ════════════════════════════════════════════════════════════════════
# LAYER 8 — Extreme regime (ATR > 90th percentile → stand-aside)
# ════════════════════════════════════════════════════════════════════
def _check_extreme_regime(df, atr_value: Optional[float], regime: Optional[dict],
                          asset_type: str = "") -> dict:
    if df is None or len(df) < 100:
        return {"passed": True, "reason": None, "layer": "extreme_regime"}
    # Vol déterministe (V75=VOL 75 fixe) : le percentile ne mesure rien.
    if asset_type == "SYNTHETIC":
        return {"passed": True, "reason": None, "layer": "extreme_regime"}

    try:
        closes = df["close"].astype(float)
        changes = closes.pct_change().abs() * 100
        if len(changes) < 100:
            return {"passed": True, "reason": None, "layer": "extreme_regime"}

        current_change = float(changes.iloc[-1])
        percentile_90 = float(changes.iloc[-100:].quantile(0.90))

        if current_change > percentile_90 and percentile_90 > 0:
            regime_name = regime.get("regime", "") if regime else ""
            if regime_name == "VOLATILE":
                return {
                    "passed": False,
                    "reason": f"Extreme volatility — move {current_change:.2f}% > 90th pct {percentile_90:.2f}% — stand-aside",
                    "layer": "extreme_regime", "atr_percentile": 90,
                }
            return {
                "passed": True, "reason": None, "layer": "extreme_regime",
                "extreme_penalty": 0.20,
            }
    except Exception:
        pass

    return {"passed": True, "reason": None, "layer": "extreme_regime"}


# ════════════════════════════════════════════════════════════════════
# LAYER 9 — Wick/body ratio (false breakout detection)
# ════════════════════════════════════════════════════════════════════
def _check_wick_body(df, signal: str, asset_type: str = "") -> dict:
    if df is None or len(df) < 2:
        return {"passed": True, "reason": None, "layer": "wick_body"}
    # Synthétiques (prix générés, pas de chasse aux stops) et BRVM
    # (peu de trades → mèches aléatoires) : la couche ne mesure rien.
    if asset_type in ("SYNTHETIC", "BRVM"):
        return {"passed": True, "reason": None, "layer": "wick_body"}

    try:
        # Dernière bougie CLÔTURÉE — la bougie en cours a une mèche
        # incomplète qui rejette structurellement les vrais breakouts.
        open_v = float(df["open"].iloc[-2])
        close_v = float(df["close"].iloc[-2])
        high_v = float(df["high"].iloc[-2])
        low_v = float(df["low"].iloc[-2])

        body = abs(close_v - open_v)
        if body <= 0:
            return {"passed": True, "reason": None, "layer": "wick_body"}

        upper_wick = high_v - max(open_v, close_v)
        lower_wick = min(open_v, close_v) - low_v
        hard_ratio = MAX_WICK_BODY_RATIO_METALS if asset_type in _WICK_METAL_TYPES else MAX_WICK_BODY_RATIO

        if signal == "BUY" and upper_wick > body * hard_ratio:
            return {
                "passed": False,
                "reason": f"False breakout — upper wick {upper_wick:.6f} > {hard_ratio}x body {body:.6f}",
                "layer": "wick_body",
            }
        if signal == "SELL" and lower_wick > body * hard_ratio:
            return {
                "passed": False,
                "reason": f"False breakout — lower wick {lower_wick:.6f} > {hard_ratio}x body {body:.6f}",
                "layer": "wick_body",
            }

        max_wick = max(upper_wick, lower_wick)
        wick_ratio = max_wick / body
        penalty_start = _WICK_PENALTY_START_METALS if asset_type in _WICK_METAL_TYPES else 1.0
        if wick_ratio > penalty_start:
            return {
                "passed": True, "reason": None, "layer": "wick_body",
                "wick_penalty": min(0.10, (wick_ratio - penalty_start) * 0.05),
            }
    except Exception:
        pass

    return {"passed": True, "reason": None, "layer": "wick_body"}


# ════════════════════════════════════════════════════════════════════
# LAYER 10 — VWAP filter (penalize signals against intraday VWAP)
# ════════════════════════════════════════════════════════════════════
def _check_vwap(df, signal: str, entry: Optional[float], asset_type: str = "") -> dict:
    if df is None or len(df) < 20 or entry is None:
        return {"passed": True, "reason": None, "layer": "vwap"}
    # VWAP sans volume réel = prix moyen pondéré de ticks — pas un
    # niveau institutionnel. Abstention sur synthétiques.
    if asset_type == "SYNTHETIC":
        return {"passed": True, "reason": None, "layer": "vwap"}
    if "high" not in df.columns or "low" not in df.columns or "volume" not in df.columns:
        return {"passed": True, "reason": None, "layer": "vwap"}

    try:
        typical_price = (df["high"].astype(float) + df["low"].astype(float) + df["close"].astype(float)) / 3
        vol = df["volume"].astype(float)
        cum_tp_vol = (typical_price * vol).rolling(20).sum()
        cum_vol = vol.rolling(20).sum()
        vwap = cum_tp_vol / cum_vol
        current_vwap = float(vwap.iloc[-1])
        if current_vwap <= 0:
            return {"passed": True, "reason": None, "layer": "vwap"}

        deviation_pct = ((entry - current_vwap) / current_vwap) * 100
        factor = _VWAP_REDUCED_FACTOR if asset_type in _VWAP_REDUCED_TYPES else 1.0

        if signal == "BUY" and deviation_pct > 1.0:
            return {
                "passed": True, "reason": None, "layer": "vwap",
                "vwap_penalty": min(0.10, deviation_pct * 0.02 * factor),
            }
        if signal == "SELL" and deviation_pct < -1.0:
            return {
                "passed": True, "reason": None, "layer": "vwap",
                "vwap_penalty": min(0.10, abs(deviation_pct) * 0.02 * factor),
            }

        return {"passed": True, "reason": None, "layer": "vwap", "vwap": current_vwap}
    except Exception:
        return {"passed": True, "reason": None, "layer": "vwap"}


# ════════════════════════════════════════════════════════════════════
# LAYER 11 — CVD/OBV divergence detection
# ════════════════════════════════════════════════════════════════════
def _check_cvd_obv_divergence(df, signal: str, asset_type: str = "",
                              price_source: Optional[str] = None) -> dict:
    if df is None or "volume" not in df.columns or len(df) < DIVERGENCE_LOOKBACK:
        return {"passed": True, "reason": None, "layer": "divergence"}
    # OBV/CVD sur du volume non transactionnel (ticks, volume yfinance
    # nul) mesure du bruit — abstention, jamais de rejet sur du faux.
    if asset_type == "SYNTHETIC" or price_source in _VOLUME_UNRELIABLE_SOURCES:
        return {"passed": True, "reason": None, "layer": "divergence"}

    try:
        close = df["close"].astype(float)
        vol = df["volume"].astype(float)
        n = DIVERGENCE_LOOKBACK

        direction = close.diff().apply(lambda x: 1 if x > 0 else (-1 if x < 0 else 0))
        obv = (direction * vol).cumsum()
        obv_recent = obv.iloc[-n:]
        obv_slope = float(obv_recent.iloc[-1] - obv_recent.iloc[0])

        price_recent = close.iloc[-n:]
        price_slope = float(price_recent.iloc[-1] - price_recent.iloc[0])

        price_up = price_slope > 0
        obv_up = obv_slope > 0

        if signal == "BUY" and not price_up and not obv_up:
            return {
                "passed": True, "reason": None, "layer": "divergence",
                "divergence_penalty": 0.10,
            }
        if signal == "SELL" and price_up and obv_up:
            return {
                "passed": True, "reason": None, "layer": "divergence",
                "divergence_penalty": 0.10,
            }

        if signal == "BUY" and price_up and not obv_up:
            return {
                "passed": False,
                "reason": "Bearish CVD divergence — price rising but volume declining",
                "layer": "divergence",
            }
        if signal == "SELL" and not price_up and obv_up:
            return {
                "passed": False,
                "reason": "Bullish CVD divergence — price falling but volume accumulating",
                "layer": "divergence",
            }

        return {"passed": True, "reason": None, "layer": "divergence"}
    except Exception:
        return {"passed": True, "reason": None, "layer": "divergence"}


# ════════════════════════════════════════════════════════════════════
# LAYER 12 — Seasonal cycles
# ════════════════════════════════════════════════════════════════════
def _check_seasonal(asset_type: str, now: Optional[datetime] = None) -> dict:
    if now is None:
        now = datetime.now(timezone.utc)

    month = now.month
    day = now.day
    total_penalty = 0.0
    flags = []

    for pat_month, day_start, day_end, asset_types, desc, penalty in SEASONAL_PATTERNS:
        if pat_month != month:
            continue
        if not (day_start <= day <= day_end):
            continue
        if asset_types is not None and asset_type not in asset_types:
            continue
        total_penalty += penalty
        flags.append(desc)

    return {
        "passed": True, "reason": None, "layer": "seasonal",
        "seasonal_penalty": min(total_penalty, 0.20),
        "seasonal_flags": flags,
    }


# ════════════════════════════════════════════════════════════════════
# LAYER 13 — Funding rate gate (crypto)
# ════════════════════════════════════════════════════════════════════
def _check_funding_rate(asset_type: str, onchain_context: Optional[dict], signal: str) -> dict:
    if asset_type != "CRYPTO" or not onchain_context:
        return {"passed": True, "reason": None, "layer": "funding"}

    funding = onchain_context.get("funding_rate") or {}
    if isinstance(funding, dict):
        rate = funding.get("funding_rate")
    else:
        rate = None

    if rate is None:
        return {"passed": True, "reason": None, "layer": "funding"}

    try:
        rate_val = float(rate)
    except (TypeError, ValueError):
        return {"passed": True, "reason": None, "layer": "funding"}

    if rate_val > EXTREME_FUNDING_RATE and signal == "BUY":
        return {
            "passed": False,
            "reason": f"Extreme funding rate {rate_val:.4f}% — crowded long, squeeze risk",
            "layer": "funding",
        }
    if rate_val < -EXTREME_FUNDING_RATE and signal == "SELL":
        return {
            "passed": False,
            "reason": f"Extreme negative funding {rate_val:.4f}% — crowded short, squeeze risk",
            "layer": "funding",
        }

    if abs(rate_val) > EXTREME_FUNDING_RATE * 0.5:
        return {
            "passed": True, "reason": None, "layer": "funding",
            "funding_penalty": min(0.08, abs(rate_val) * 0.02),
        }

    return {"passed": True, "reason": None, "layer": "funding"}


# ════════════════════════════════════════════════════════════════════
# LAYER 14 — DXY macro gate (gold)
# ════════════════════════════════════════════════════════════════════
def _check_dxy_macro(asset_type: str, dxy_data: Optional[dict], signal: str,
                     symbol: str = "") -> dict:
    if not dxy_data or asset_type not in ("GOLD", "FOREX"):
        return {"passed": True, "reason": None, "layer": "dxy_macro"}

    # Corrélation inverse au dollar : GOLD et les paires XXX/USD.
    # USD/XXX (USD/JPY…) est en corrélation DIRECTE — le signe s'inverse.
    usd_base = symbol.upper().startswith("USD/")
    inverse = not usd_base

    try:
        momentum = float(dxy_data.get("momentum", 0) or dxy_data.get("change_pct", 0) or 0)
    except (TypeError, ValueError):
        return {"passed": True, "reason": None, "layer": "dxy_macro"}

    conflict_buy = momentum > DXY_CONFLICT_THRESHOLD
    conflict_sell = momentum < -DXY_CONFLICT_THRESHOLD
    if not inverse:
        conflict_buy, conflict_sell = conflict_sell, conflict_buy

    if conflict_buy and signal == "BUY":
        return {
            "passed": True, "reason": None, "layer": "dxy_macro",
            "dxy_penalty": min(0.15, abs(momentum) * 0.05),
        }
    if conflict_sell and signal == "SELL":
        return {
            "passed": True, "reason": None, "layer": "dxy_macro",
            "dxy_penalty": min(0.15, abs(momentum) * 0.05),
        }

    return {"passed": True, "reason": None, "layer": "dxy_macro"}


# ════════════════════════════════════════════════════════════════════
# LAYER 16 — Correlation breakdown detection
# ════════════════════════════════════════════════════════════════════
def _check_correlation_breakdown(
    df,
    signal: str,
    onchain_context: Optional[dict] = None,
) -> dict:
    """
    Detect when a historically correlated asset pair diverges.
    Uses onchain_context['correlation_data'] if available (precomputed),
    otherwise falls back to internal price/volume proxy.
    """
    if df is None or len(df) < CORRELATION_LOOKBACK + 5:
        return {"passed": True, "reason": None, "layer": "correlation_breakdown"}

    # If correlation data is provided externally (from scan.py multi-symbol context)
    if onchain_context and onchain_context.get("correlation_data"):
        corr_data = onchain_context["correlation_data"]
        current_corr = corr_data.get("current_correlation", 1.0)
        historical_corr = corr_data.get("historical_correlation", 1.0)

        if historical_corr > 0.6 and current_corr < CORRELATION_BREAKDOWN_THRESHOLD:
            return {
                "passed": False,
                "reason": f"Correlation breakdown: {historical_corr:.2f} → {current_corr:.2f}",
                "layer": "correlation_breakdown",
                "correlation_penalty": CORRELATION_BREAKDOWN_PENALTY,
            }
        if historical_corr > 0.6 and current_corr < 0.5:
            return {
                "passed": True, "reason": None, "layer": "correlation_breakdown",
                "correlation_penalty": min(0.05, (0.5 - current_corr) * 0.1),
            }
        return {"passed": True, "reason": None, "layer": "correlation_breakdown"}

    # Fallback: detect internal price/volume correlation breakdown
    # Compare last N bars vs previous N bars — if price direction flips but volume pattern continues,
    # it suggests a breakdown in the underlying correlation structure
    recent = df.tail(CORRELATION_LOOKBACK)
    prior = df.iloc[-(CORRELATION_LOOKBACK * 2):-CORRELATION_LOOKBACK]

    if len(prior) < 10:
        return {"passed": True, "reason": None, "layer": "correlation_breakdown"}

    recent_price_corr = recent["close"].pct_change().dropna()
    prior_price_corr = prior["close"].pct_change().dropna()

    # Compute rolling autocorrelation as a proxy
    recent_autocorr = recent_price_corr.autocorr(lag=1) if len(recent_price_corr) > 2 else 0
    prior_autocorr = prior_price_corr.autocorr(lag=1) if len(prior_price_corr) > 2 else 0

    # If autocorrelation flips sign significantly, structure has broken down
    if prior_autocorr > 0.3 and recent_autocorr < -0.3:
        return {
            "passed": False,
            "reason": f"Structure breakdown: autocorr {prior_autocorr:.2f} → {recent_autocorr:.2f}",
            "layer": "correlation_breakdown",
            "correlation_penalty": CORRELATION_BREAKDOWN_PENALTY,
        }

    if prior_autocorr > 0.3 and recent_autocorr < 0:
        return {
            "passed": True, "reason": None, "layer": "correlation_breakdown",
            "correlation_penalty": min(0.05, abs(recent_autocorr) * 0.1),
        }

    return {"passed": True, "reason": None, "layer": "correlation_breakdown"}


# ════════════════════════════════════════════════════════════════════
# LAYER 17 — Volatility term structure
# ════════════════════════════════════════════════════════════════════
def _check_vol_term_structure(
    df,
    signal: str,
    atr_value: Optional[float] = None,
) -> dict:
    """
    Compare short-term vs long-term volatility (ATR-based proxy for VIX term structure).
    - Contango: short vol >> long vol → market stress, penalize
    - Backwardation: short vol << long vol → complacency, mild penalty
    """
    if df is None or len(df) < VOL_TERM_LONG_WINDOW + 5:
        return {"passed": True, "reason": None, "layer": "vol_term_structure"}

    try:
        high = df["high"].astype(float)
        low = df["low"].astype(float)
        close = df["close"].astype(float)

        # Compute True Range
        tr = (high - low).combine(
            (high - close.shift(1)).abs(), max
        ).combine(
            (low - close.shift(1)).abs(), max
        )

        short_atr = tr.tail(VOL_TERM_SHORT_WINDOW).mean()
        long_atr = tr.tail(VOL_TERM_LONG_WINDOW).mean()

        if long_atr == 0 or long_atr != long_atr:  # NaN check
            return {"passed": True, "reason": None, "layer": "vol_term_structure"}

        ratio = short_atr / long_atr

        # Contango: short-term vol spiking vs long-term → market stress
        if ratio > VOL_TERM_CONTANGO_RATIO:
            return {
                "passed": True,  # Don't hard-reject, just penalize
                "reason": None,
                "layer": "vol_term_structure",
                "vol_term_penalty": VOL_TERM_PENALTY,
                "vol_term_ratio": round(ratio, 2),
            }

        # Backwardation: short-term vol collapsing → complacency (mild penalty)
        if ratio < VOL_TERM_BACKWARDATION_RATIO:
            return {
                "passed": True,
                "reason": None,
                "layer": "vol_term_structure",
                "vol_term_penalty": VOL_TERM_PENALTY * 0.5,
                "vol_term_ratio": round(ratio, 2),
            }

        return {
            "passed": True, "reason": None, "layer": "vol_term_structure",
            "vol_term_ratio": round(ratio, 2),
        }
    except Exception:
        return {"passed": True, "reason": None, "layer": "vol_term_structure"}


# ════════════════════════════════════════════════════════════════════
# MAIN — apply_quality_gate
# ════════════════════════════════════════════════════════════════════
def apply_quality_gate(
    signal: str,
    asset_type: str,
    symbol: str,
    entry: Optional[float] = None,
    tp1: Optional[float] = None,
    stop_loss: Optional[float] = None,
    df=None,
    session_info: Optional[dict] = None,
    liquidity_data: Optional[dict] = None,
    news_context: Optional[dict] = None,
    regime: Optional[dict] = None,
    atr_value: Optional[float] = None,
    onchain_context: Optional[dict] = None,
    dxy_data: Optional[dict] = None,
    shock: Optional[dict] = None,
    timeframe: Optional[str] = None,
) -> dict:
    """
    Apply the multi-layer quality gate to a signal.

    Returns:
        {
            "passed": bool,
            "rejected_layers": list,
            "confidence_penalty": float,  — total penalty (0-1)
            "quality_flags": list,
            "quality_score": int,         — 0-100 composite
        }
    """
    if signal == "NEUTRAL":
        return {
            "passed": True, "rejected_layers": [],
            "confidence_penalty": 0.0, "quality_flags": [], "quality_score": 0,
        }

    if session_info is None:
        from utils.session import get_session_info
        session_info = get_session_info()

    rejected = []
    flags = []
    total_penalty = 0.0
    layer_scores = {}

    # Données absentes = couches de protection non vérifiées : on ne bloque pas
    # (trop de faux rejets) mais le signal est marqué et sa confiance pénalisée,
    # au lieu de passer comme s'il avait été validé.
    _unverified = []
    if liquidity_data is None and asset_type == "CRYPTO":
        _unverified.append("liquidité/spread")
    if df is None or len(df) < 20:
        _unverified.append("volume")
    if _unverified:
        total_penalty += 0.05 * len(_unverified)
        flags.append("Non vérifié (données absentes) : " + ", ".join(_unverified))

    # Layer 2 — Session/timing
    session_result = _check_session(asset_type, session_info, timeframe)
    if not session_result["passed"]:
        rejected.append(session_result)
    else:
        if session_result.get("session_penalty", 0) > 0:
            total_penalty += session_result["session_penalty"]
            flags.append("Hors session optimale")
        layer_scores["session"] = 100 if session_result.get("in_optimal") else 70

    # Layer 3 — Liquidity gate
    liq_result = _check_liquidity(asset_type, liquidity_data)
    if not liq_result["passed"]:
        rejected.append(liq_result)
    else:
        score = liq_result.get("score")
        if score is not None:
            layer_scores["liquidity"] = min(100, int(score * 1.25))
            if score < 30:
                flags.append("Liquidité faible")

    # Layer 3c — Order book directionnel (Binance depth, si disponible)
    # imbalance : pression acheteur/vendeur ; churn élevé = spoofing probable.
    ob = (liquidity_data or {}).get("orderbook") or {}
    imbalance = ob.get("imbalance")
    if ob.get("spoof_suspected"):
        total_penalty += 0.08
        flags.append("Carnet instable — spoofing probable, imbalance ignorée")
    elif imbalance is not None and abs(imbalance) >= 0.30:
        aligned = (signal == "BUY" and imbalance > 0) or (signal == "SELL" and imbalance < 0)
        if aligned:
            total_penalty = max(0.0, total_penalty - 0.05)
            flags.append(f"Carnet confirme ({imbalance:+.0%} bids)")
        else:
            total_penalty += 0.08
            flags.append(f"Carnet contredit le signal ({imbalance:+.0%} bids)")

    # Layer 3d — Dérivés perp (funding/OI/retail ratio) : le positionnement
    # que le spot ne voit pas. Contradiction = signal contre le positionnement.
    deriv = (liquidity_data or {}).get("derivatives") or {}
    if deriv:
        from market.futures_data import derivatives_adjustment
        adj = derivatives_adjustment(deriv, signal)
        if adj > 0:
            total_penalty = max(0.0, total_penalty - 0.05)
            flags.append("Positionnement dérivés favorable (funding/OI/retail)")
        elif adj < 0:
            total_penalty += 0.10
            flags.append("Positionnement dérivés adverse (funding/OI/retail)")

    # Layer 3b — Volume gate (with BRVM normalization + source-aware)
    _price_source = getattr(df, "attrs", {}).get("provider") if df is not None else None
    vol_result = _check_volume_gate(df, signal, asset_type, symbol,
                                    price_source=_price_source)
    if not vol_result["passed"]:
        rejected.append(vol_result)
    else:
        if vol_result.get("volume_penalty", 0) > 0:
            total_penalty += vol_result["volume_penalty"]
            flags.append(f"Volume {vol_result.get('vol_ratio', 0):.1f}x < {MIN_VOLUME_RATIO}x")
        vol_ratio = vol_result.get("vol_ratio", 1.0)
        layer_scores["volume"] = min(100, int(vol_ratio / MIN_VOLUME_RATIO * 70))

    # Layer 6 — Spread vs TP
    spread_result = _check_spread_vs_tp(asset_type, liquidity_data, entry, tp1, timeframe)
    if not spread_result["passed"]:
        rejected.append(spread_result)
    else:
        spread_of_tp = spread_result.get("spread_of_tp", 0)
        if spread_of_tp > 0:
            layer_scores["spread"] = max(0, 100 - int(spread_of_tp * 3))

    # Layer 7 — Event freeze
    event_result = _check_event_freeze(news_context, asset_type)
    if not event_result["passed"]:
        rejected.append(event_result)
    else:
        if event_result.get("post_news_penalty", 0) > 0:
            total_penalty += event_result["post_news_penalty"]
            flags.append("Post-news volatility")
        layer_scores["event_freeze"] = 80

    # Layer 8 — Extreme regime
    extreme_result = _check_extreme_regime(df, atr_value, regime, asset_type)
    if shock and shock.get("dir") and not extreme_result["passed"]:
        # Le stand-aside "volatilité extrême" existe pour éviter de trader
        # DANS le chaos — mais un signal de choc existe justement PARCE
        # QU'il y a eu cassure. On garde les autres couches (wick, spread,
        # volume) qui vérifient la qualité de la cassure elle-même.
        flags.append(f"Choc {shock['dir']} — stand-aside extreme_regime ignoré")
        layer_scores["extreme_regime"] = 60
    elif not extreme_result["passed"]:
        rejected.append(extreme_result)
    else:
        if extreme_result.get("extreme_penalty", 0) > 0:
            total_penalty += extreme_result["extreme_penalty"]
            flags.append("Volatilité extrême (pénalité)")
        layer_scores["extreme_regime"] = 60 if extreme_result.get("extreme_penalty") else 100

    # Layer 9 — Wick/body ratio
    wick_result = _check_wick_body(df, signal, asset_type)
    if not wick_result["passed"]:
        rejected.append(wick_result)
    else:
        if wick_result.get("wick_penalty", 0) > 0:
            total_penalty += wick_result["wick_penalty"]
            flags.append("Wick importante")
        layer_scores["wick_body"] = 100 - int(wick_result.get("wick_penalty", 0) * 200)

    # Layer 10 — VWAP
    vwap_result = _check_vwap(df, signal, entry, asset_type)
    if not vwap_result["passed"]:
        rejected.append(vwap_result)
    else:
        if vwap_result.get("vwap_penalty", 0) > 0:
            total_penalty += vwap_result["vwap_penalty"]
            flags.append("Prix éloigné du VWAP")
        layer_scores["vwap"] = 100 - int(vwap_result.get("vwap_penalty", 0) * 200)

    # Layer 11 — CVD/OBV divergence
    div_result = _check_cvd_obv_divergence(df, signal, asset_type,
                                           price_source=_price_source)
    if not div_result["passed"]:
        rejected.append(div_result)
    else:
        if div_result.get("divergence_penalty", 0) > 0:
            total_penalty += div_result["divergence_penalty"]
            flags.append("Divergence prix/volume")
        layer_scores["divergence"] = 100 - int(div_result.get("divergence_penalty", 0) * 200)

    # Layer 12 — Seasonal cycles
    seasonal_result = _check_seasonal(asset_type)
    if seasonal_result.get("seasonal_penalty", 0) > 0:
        total_penalty += seasonal_result["seasonal_penalty"]
        flags.extend(seasonal_result.get("seasonal_flags", []))
    layer_scores["seasonal"] = 100 - int(seasonal_result.get("seasonal_penalty", 0) * 200)

    # Layer 13 — Funding rate (crypto)
    funding_result = _check_funding_rate(asset_type, onchain_context, signal)
    if not funding_result["passed"]:
        rejected.append(funding_result)
    else:
        if funding_result.get("funding_penalty", 0) > 0:
            total_penalty += funding_result["funding_penalty"]
            flags.append("Funding rate élevé")
        layer_scores["funding"] = 100 - int(funding_result.get("funding_penalty", 0) * 200)

    # Layer 14 — DXY macro (gold)
    dxy_result = _check_dxy_macro(asset_type, dxy_data, signal, symbol)
    if not dxy_result["passed"]:
        rejected.append(dxy_result)
    else:
        if dxy_result.get("dxy_penalty", 0) > 0:
            total_penalty += dxy_result["dxy_penalty"]
            flags.append("DXY en conflit avec signal")
        layer_scores["dxy_macro"] = 100 - int(dxy_result.get("dxy_penalty", 0) * 200)

    # Layer 16 — Correlation breakdown
    corr_result = _check_correlation_breakdown(df, signal, onchain_context)
    if not corr_result["passed"]:
        rejected.append(corr_result)
    else:
        if corr_result.get("correlation_penalty", 0) > 0:
            total_penalty += corr_result["correlation_penalty"]
            flags.append("Correlation breakdown")
        layer_scores["correlation_breakdown"] = 100 - int(corr_result.get("correlation_penalty", 0) * 200)

    # Layer 17 — Vol term structure
    vol_ts_result = _check_vol_term_structure(df, signal, atr_value)
    if not vol_ts_result["passed"]:
        rejected.append(vol_ts_result)
    else:
        if vol_ts_result.get("vol_term_penalty", 0) > 0:
            total_penalty += vol_ts_result["vol_term_penalty"]
            ratio = vol_ts_result.get("vol_term_ratio", 1.0)
            if ratio > VOL_TERM_CONTANGO_RATIO:
                flags.append("Vol term contango (stress)")
            else:
                flags.append("Vol term backwardation (complacency)")
        layer_scores["vol_term_structure"] = 100 - int(vol_ts_result.get("vol_term_penalty", 0) * 200)

    # ── SHADOW — RR gate (non bloquant) ──────────────────────────────
    # Mode shadow : on FLAGGE les signaux à RR < 1 sans les rejeter.
    # Justification : WR et RR ne sont pas indépendants — un rejet dur
    # changerait mécaniquement le WR ; et le seuil 1.0 est calibré sur
    # l'échantillon qu'on évalue (data snooping). On mesure d'abord la
    # performance des signaux flaggés vs non flaggés hors échantillon,
    # rejet dur seulement si la tranche est confirmée perdante.
    shadow_reject_rr = None
    if signal in ("BUY", "SELL") and entry and tp1 and stop_loss:
        risk = abs(entry - stop_loss)
        reward = abs(tp1 - entry)
        if risk > 0:
            rr_ratio = reward / risk
            if rr_ratio < 1.0:
                shadow_reject_rr = round(rr_ratio, 3)
                flags.append(f"[SHADOW] RR {rr_ratio:.2f} < 1.0 — aurait été rejeté")

    # Composite quality score
    if layer_scores:
        quality_score = int(sum(layer_scores.values()) / len(layer_scores))
    else:
        quality_score = 50

    passed = len(rejected) == 0

    if not passed:
        for r in rejected:
            flags.append(r["reason"])

    return {
        "passed": passed,
        "rejected_layers": rejected,
        "confidence_penalty": min(total_penalty, 0.5),
        "quality_flags": flags,
        "quality_score": quality_score,
        "shadow_reject_rr": shadow_reject_rr,
    }


# ════════════════════════════════════════════════════════════════════
# SIZING — quality-based position sizing multiplier
# ════════════════════════════════════════════════════════════════════
def get_quality_size_multiplier(quality_score: int) -> float:
    """
    Return position size multiplier based on quality score.

    Q >= 80 → 1.0x (full size)
    Q 60-79 → 0.75x
    Q 40-59 → 0.50x
    Q < 40  → 0.25x
    """
    if quality_score >= 80:
        return 1.0
    if quality_score >= 60:
        return 0.75
    if quality_score >= 40:
        return 0.50
    return 0.25
