"""
Backtesting Engine — rejoue la logique de scan sur données historiques.
Paramètres : symbole, timeframe, période, règles stratégie.
Métriques : win rate, PnL total, max drawdown, Sharpe ratio, nb trades.
"""
from fastapi import APIRouter
from pydantic import BaseModel, Field
from typing import Optional
import numpy as np
import pandas as pd
import asyncio
import os
from datetime import datetime, timezone

from routers.scan import (
    fetch_klines_fallback,
    analyze_candles,
    TF_MAP,
    _TF_HIERARCHY,
)
from routers.scan_fetchers import fetch_binance_klines_unlimited
from routers.symbol_mappings import SYMBOL_TO_BINANCE
from routers.scan_strategies import BACKTEST_DEFAULT_STRATEGY
from routers.regime import detect_regime

router = APIRouter()


# ─── Modèles ──────────────────────────────────────────────────────────────────

class BacktestRequest(BaseModel):
    symbol:          str   = "BTC/USDT"
    timeframe:       str   = "1h"
    lookback_bars:   int   = Field(500, ge=100, le=10000)  # Nombre de bougies historiques
    initial_capital: float = Field(10000.0, gt=0)
    risk_pct:        float = Field(1.0, gt=0, le=5)         # % capital risqué par trade
    min_confidence:  float = Field(40.0, ge=0, le=100)     # Seuil minimum confiance
    strategy:        Optional[dict] = None  # Stratégie DSL dynamique (Testeur Lab)

class TradeResult(BaseModel):
    entry_bar:   int
    exit_bar:    int
    direction:   str
    entry_price: float
    exit_price:  float
    stop_loss:   float
    take_profit: float
    pnl:         float
    pnl_pct:     float
    rr_achieved: float
    confidence:  float
    signal_reasons: list[str]
    intrabar_ambiguous: bool = False
    win:         bool
    regime:      Optional[str] = None
    duration_bars: Optional[int] = None
    pattern_name: Optional[str] = None
    pattern_direction: Optional[str] = None
    pattern_confluence_score: Optional[float] = None
    pattern_confluence_tags: list[str] = Field(default_factory=list)

class BacktestResult(BaseModel):
    symbol:          str
    timeframe:       str
    bars_analyzed:   int
    trades:          int
    wins:            int
    losses:          int
    win_rate:        float
    total_pnl:       float
    total_pnl_pct:   float
    max_drawdown:    float
    max_drawdown_pct: float
    sharpe_ratio:    float
    avg_rr:          float
    avg_pnl_pct:     float
    expectancy:      float
    profit_factor:   float
    final_capital:   float
    equity_curve:    list[float]
    trade_list:      list[dict]
    signals:         list[dict] = Field(default_factory=list)
    bar_times:       list[str] = Field(default_factory=list)
    klines:          list[dict] = Field(default_factory=list)
    benchmark_pnl_pct: float
    outperformance_pct: float
    regime_breakdown: dict
    pattern_breakdown: dict
    model_version:    str


# ─── Helpers ──────────────────────────────────────────────────────────────────

def compute_sharpe(returns: list[float], risk_free: float = 0.0) -> float:
    """Per-trade Sharpe ratio (no annualization — trades have variable frequency)."""
    if len(returns) < 2:
        return 0.0
    arr  = np.array(returns)
    mean = np.mean(arr) - risk_free
    std  = np.std(arr)
    return round(float(mean / std) if std > 0 else 0.0, 3)


def compute_pattern_stats(trades: list[dict]) -> dict[str, dict[str, float | int]]:
    """Aggregate trade outcomes by detected pattern name."""
    stats: dict[str, dict[str, float | int]] = {}
    for t in trades:
        name = t.get("pattern_name") or "NO_PATTERN"
        bucket = stats.setdefault(name, {
            "trades": 0, "wins": 0, "losses": 0, "pnl": 0.0,
            "avg_pnl_pct": 0.0, "avg_rr": 0.0, "avg_duration_bars": 0.0,
            "avg_confluence_score": 0.0, "win_rate": 0.0,
        })
        bucket["trades"] = int(bucket["trades"]) + 1
        if t.get("win"):
            bucket["wins"] = int(bucket["wins"]) + 1
        else:
            bucket["losses"] = int(bucket["losses"]) + 1
        bucket["pnl"] = float(bucket["pnl"]) + float(t.get("pnl", 0))
        bucket["avg_pnl_pct"] = float(bucket["avg_pnl_pct"]) + float(t.get("pnl_pct", 0))
        bucket["avg_rr"] = float(bucket["avg_rr"]) + float(t.get("rr_achieved", 0))
        bucket["avg_duration_bars"] = float(bucket["avg_duration_bars"]) + int(t.get("duration_bars") or 0)
        bucket["avg_confluence_score"] = float(bucket["avg_confluence_score"]) + float(t.get("pattern_confluence_score") or 0)

    for bucket in stats.values():
        n = int(bucket["trades"])
        if n > 0:
            bucket["win_rate"] = round(int(bucket["wins"]) / n * 100, 1)
            bucket["avg_pnl_pct"] = round(float(bucket["avg_pnl_pct"]) / n, 3)
            bucket["avg_rr"] = round(float(bucket["avg_rr"]) / n, 2)
            bucket["avg_duration_bars"] = round(float(bucket["avg_duration_bars"]) / n, 1)
            bucket["avg_confluence_score"] = round(float(bucket["avg_confluence_score"]) / n, 3)
            bucket["pnl"] = round(float(bucket["pnl"]), 2)
    return stats


def compute_max_drawdown(equity: list[float]) -> tuple[float, float]:
    peak = equity[0]
    max_dd     = 0.0
    max_dd_pct = 0.0
    for v in equity:
        if v > peak:
            peak = v
        dd     = peak - v
        dd_pct = dd / peak * 100 if peak > 0 else 0
        if dd > max_dd:
            max_dd     = dd
            max_dd_pct = dd_pct
    return round(max_dd, 2), round(max_dd_pct, 2)


# ─── Moteur de backtest ───────────────────────────────────────────────────────

async def run_backtest(req: BacktestRequest) -> BacktestResult:
    tf = TF_MAP.get(req.timeframe, "1h")

    # Récupérer plus de données (max Binance = 1000 bougies)
    limit = min(req.lookback_bars + 50, 1000)
    if req.symbol in SYMBOL_TO_BINANCE:
        df = await fetch_binance_klines_unlimited(req.symbol, tf, limit)
    else:
        df = await fetch_klines_fallback(req.symbol, tf, limit=limit, timeout=25.0)

    if df is None or len(df) < 60:
        raise ValueError("Pas assez de données historiques")

    def _to_iso(ts):
        if isinstance(ts, pd.Timestamp):
            return ts.to_pydatetime().isoformat()
        if isinstance(ts, (int, float, np.integer, np.floating)) and not isinstance(ts, bool):
            ts_float = float(ts)
            # Binance returns millisecond timestamps, others return seconds
            if ts_float > 1e12:
                ts_float = ts_float / 1000.0
            return datetime.fromtimestamp(ts_float, tz=timezone.utc).isoformat()
        if hasattr(ts, 'isoformat'):
            return ts.isoformat()
        return str(ts)

    def _bar_time(i: int):
        if 'time' in df.columns:
            return _to_iso(df['time'].iloc[i])
        return _to_iso(df.index[i])

    capital   = req.initial_capital
    equity    = [capital]
    trades: list[dict] = []
    signals: list[dict] = []

    warm_up    = 50   # bougies de chauffe pour indicateurs
    in_trade   = False
    entry_bar  = 0
    entry_price = 0.0
    direction  = ""
    stop_loss  = 0.0
    take_profit = 0.0
    trade_conf  = 0.0
    trade_reasons: list[str] = []
    result: dict = {}
    trade_pattern_name = None
    trade_pattern_direction = None
    trade_pattern_confluence_score = None
    trade_pattern_confluence_tags: list = []

    for i in range(warm_up, len(df)):
        bar_close = float(df["close"].iloc[i])
        bar_high  = float(df["high"].iloc[i])
        bar_low   = float(df["low"].iloc[i])

        # ── Gérer la sortie d'un trade en cours ──
        if in_trade:
            hit_sl = hit_tp = False
            if direction == "BUY":
                hit_sl = bar_low  <= stop_loss
                hit_tp = bar_high >= take_profit
            else:
                hit_sl = bar_high >= stop_loss
                hit_tp = bar_low  <= take_profit

            # Adaptive timeout: longer hold for higher timeframes
            _tf_bars = {'15m': 96, '1h': 72, '4h': 42, '1d': 21, '1w': 12}
            _max_bars = _tf_bars.get(req.timeframe, 24)
            if hit_tp or hit_sl or (i - entry_bar >= _max_bars):
                # Conservative intrabar resolution: if both TP and SL hit on same bar,
                # assume SL hit first (pessimistic — avoids inflating win rate)
                if hit_sl:
                    exit_price = stop_loss
                elif hit_tp:
                    exit_price = take_profit
                else:
                    exit_price = bar_close
                sl_dist    = abs(entry_price - stop_loss)
                risk_amt   = capital * req.risk_pct / 100
                qty        = risk_amt / sl_dist if sl_dist > 0 else 0

                if direction == "BUY":
                    pnl = (exit_price - entry_price) * qty
                else:
                    pnl = (entry_price - exit_price) * qty

                pnl_pct    = pnl / capital * 100
                rr_dist    = abs(take_profit - entry_price)
                rr_achieved = rr_dist / sl_dist if sl_dist > 0 else 0

                capital += pnl
                equity.append(capital)

                signals.append({
                    "type": "exit",
                    "bar_index": i - warm_up,
                    "time": _bar_time(i),
                    "direction": direction,
                    "price": round(exit_price, 4),
                    "exit_reason":  "TP" if hit_tp else ("SL" if hit_sl else "TIMEOUT"),
                    "intrabar_ambiguous": hit_sl and hit_tp,
                })

                trades.append({
                    "entry_bar":    entry_bar,
                    "exit_bar":     i,
                    "duration_bars": i - entry_bar,
                    "direction":    direction,
                    "entry_price":  round(entry_price, 4),
                    "exit_price":   round(exit_price, 4),
                    "stop_loss":    round(stop_loss, 4),
                    "take_profit":  round(take_profit, 4),
                    "pnl":          round(pnl, 2),
                    "pnl_pct":      round(pnl_pct, 3),
                    "rr_achieved":  round(rr_achieved, 2),
                    "confidence":   trade_conf,
                    "signal_reasons": trade_reasons[:3],
                    "win":          pnl > 0,
                    "intrabar_ambiguous": hit_sl and hit_tp,
                    "exit_reason":  "TP" if hit_tp else ("SL" if hit_sl else "TIMEOUT"),
                    "regime":       (result.get("regime") or {}).get("regime", "UNKNOWN"),
                    "pattern_name": trade_pattern_name,
                    "pattern_direction": trade_pattern_direction,
                    "pattern_confluence_score": trade_pattern_confluence_score,
                    "pattern_confluence_tags": trade_pattern_confluence_tags,
                })
                in_trade = False
            continue

        # ── Scanner la bougie courante ──
        # Limite la fenêtre à 80 bougies pour garder le backtest fluide
        window = df.iloc[max(0, i - 80):i + 1].copy()

        # ── Calculer le régime MTF/HTF depuis les données historiques ──
        mtf_tf, htf_tf = _TF_HIERARCHY.get(req.timeframe, ("4h", "1d"))
        mtf_regime = None
        htf_regime = None
        try:
            # Resample LTF data to MTF/HTF for regime detection
            _mtf_map = TF_MAP.get(mtf_tf, mtf_tf)
            _htf_map = TF_MAP.get(htf_tf, htf_tf)
            _mtf_df = df.iloc[:i+1].copy()
            if _mtf_map != tf:
                _mtf_df = _mtf_df.resample(_mtf_map).agg({
                    "open": "first", "high": "max", "low": "min", "close": "last", "volume": "sum"
                }).dropna()
            if len(_mtf_df) >= 50:
                mtf_regime = detect_regime(_mtf_df["high"], _mtf_df["low"], _mtf_df["close"])

            _htf_df = df.iloc[:i+1].copy()
            if _htf_map != tf:
                _htf_df = _htf_df.resample(_htf_map).agg({
                    "open": "first", "high": "max", "low": "min", "close": "last", "volume": "sum"
                }).dropna()
            if len(_htf_df) >= 50:
                htf_regime = detect_regime(_htf_df["high"], _htf_df["low"], _htf_df["close"])
        except Exception:
            pass  # regime detection failure should not crash backtest

        _strategy = req.strategy or BACKTEST_DEFAULT_STRATEGY
        result = analyze_candles(
            req.symbol, req.timeframe, window,
            strategy=_strategy,
            htf_regime=htf_regime,
            mtf_regime=mtf_regime,
        )

        sig  = result.get("signal", "NEUTRAL")
        conf = result.get("confidence", 0)

        if sig == "NEUTRAL" or conf < req.min_confidence:
            continue

        # Utiliser les niveaux SL/TP calculés par le moteur (stratégie dynamique ou défaut)
        stop_loss = result.get("stop_loss")
        take_profit = result.get("take_profit_1")
        if stop_loss is None or take_profit is None:
            atr_val = result.get("indicators", {}).get("atr", bar_close * 0.01)
            if sig == "BUY":
                stop_loss   = bar_close - atr_val * 1.5
                take_profit = bar_close + atr_val * 2.5
            else:
                stop_loss   = bar_close + atr_val * 1.5
                take_profit = bar_close - atr_val * 2.5

        sl_dist = abs(bar_close - stop_loss)
        risk_amt = capital * req.risk_pct / 100
        if sl_dist == 0 or risk_amt <= 0:
            continue

        in_trade    = True
        entry_bar   = i
        entry_price = bar_close
        direction   = sig
        trade_conf  = conf
        trade_reasons = result.get("reasons", [])

        signals.append({
            "type": "entry",
            "bar_index": i - warm_up,
            "time": _bar_time(i),
            "direction": sig,
            "price": round(bar_close, 4),
            "sl": round(stop_loss, 4),
            "tp1": round(take_profit, 4),
            "confidence": round(conf, 1),
            "pattern": trade_pattern_name,
            "regime": (result.get("regime") or {}).get("regime", "UNKNOWN"),
            "reasons": trade_reasons[:3],
        })

        # Capture top detected pattern for pattern-level journaling
        detected = result.get("detectedPatterns") or []
        top_pattern = detected[0] if detected else {}
        trade_pattern_name = top_pattern.get("name")
        trade_pattern_direction = top_pattern.get("direction")
        trade_pattern_confluence_score = top_pattern.get("confluenceScore")
        trade_pattern_confluence_tags = top_pattern.get("confluenceTags", [])

    # ── Statistiques ──────────────────────────────────────────────────────────
    n_trades = len(trades)
    wins     = [t for t in trades if t["win"]]
    losses   = [t for t in trades if not t["win"]]
    win_rate = len(wins) / n_trades * 100 if n_trades > 0 else 0

    gross_profit = sum(t["pnl"] for t in wins)
    gross_loss   = abs(sum(t["pnl"] for t in losses))
    profit_factor = round(gross_profit / gross_loss, 2) if gross_loss > 0 else 99.0

    total_pnl     = sum(t["pnl"] for t in trades)
    total_pnl_pct = total_pnl / req.initial_capital * 100
    avg_rr        = np.mean([t["rr_achieved"] for t in trades]) if trades else 0
    avg_pnl_pct   = np.mean([t["pnl_pct"] for t in trades]) if trades else 0

    avg_win  = np.mean([t["pnl_pct"] for t in wins]) if wins else 0
    avg_loss = np.mean([t["pnl_pct"] for t in losses]) if losses else 0
    win_rate_dec = win_rate / 100
    expectancy = (win_rate_dec * avg_win) - ((1 - win_rate_dec) * abs(avg_loss)) if trades else 0

    pnl_returns = [t["pnl_pct"] / 100 for t in trades]
    sharpe      = compute_sharpe(pnl_returns)
    dd, dd_pct  = compute_max_drawdown(equity)

    # Benchmark : buy & hold sur la période
    start_price = float(df["close"].iloc[warm_up])
    end_price   = float(df["close"].iloc[-1])
    benchmark_pnl_pct = (end_price - start_price) / start_price * 100
    outperformance_pct = total_pnl_pct - benchmark_pnl_pct

    # Regime breakdown
    regime_stats: dict[str, dict[str, float | int]] = {}
    for t in trades:
        r = t.get("regime") or "UNKNOWN"
        bucket = regime_stats.setdefault(r, {"trades": 0, "wins": 0, "pnl": 0.0, "win_rate": 0.0})
        bucket["trades"] = int(bucket["trades"]) + 1
        bucket["wins"] = int(bucket["wins"]) + (1 if t["win"] else 0)
        bucket["pnl"] = float(bucket["pnl"]) + t["pnl"]
    for bucket in regime_stats.values():
        bucket["win_rate"] = round(bucket["wins"] / bucket["trades"] * 100, 1) if bucket["trades"] > 0 else 0.0

    pattern_stats = compute_pattern_stats(trades)

    bar_times = [_bar_time(j) for j in range(warm_up, len(df))]

    klines = [
        {
            "time": _bar_time(j),
            "open": round(float(df["open"].iloc[j]), 4),
            "high": round(float(df["high"].iloc[j]), 4),
            "low": round(float(df["low"].iloc[j]), 4),
            "close": round(float(df["close"].iloc[j]), 4),
            "volume": round(float(df["volume"].iloc[j]), 4),
        }
        for j in range(warm_up, len(df))
    ]

    return BacktestResult(
        symbol          = req.symbol,
        timeframe       = req.timeframe,
        bars_analyzed   = len(df) - warm_up,
        trades          = n_trades,
        wins            = len(wins),
        losses          = len(losses),
        win_rate        = round(win_rate, 1),
        total_pnl       = round(total_pnl, 2),
        total_pnl_pct   = round(total_pnl_pct, 2),
        max_drawdown    = dd,
        max_drawdown_pct = dd_pct,
        sharpe_ratio    = sharpe,
        avg_rr          = round(float(avg_rr), 2),
        avg_pnl_pct     = round(float(avg_pnl_pct), 3),
        expectancy      = round(float(expectancy), 3),
        profit_factor   = profit_factor,
        final_capital   = round(capital, 2),
        equity_curve    = [round(v, 2) for v in equity],
        trade_list      = trades,
        signals         = signals,
        bar_times       = bar_times,
        klines          = klines,
        benchmark_pnl_pct = round(benchmark_pnl_pct, 2),
        outperformance_pct = round(outperformance_pct, 2),
        regime_breakdown = regime_stats,
        pattern_breakdown = pattern_stats,
        model_version     = os.environ.get("ENGINE_VERSION", "engine-1.0.0"),
    )


# ─── Endpoints ────────────────────────────────────────────────────────────────

@router.post("/backtest/run", response_model=BacktestResult)
async def backtest_run(req: BacktestRequest):
    return await run_backtest(req)


@router.post("/backtest/multi")
async def backtest_multi(requests: list[BacktestRequest]):
    results = await asyncio.gather(*[run_backtest(r) for r in requests])
    return [r.model_dump() for r in results]


@router.post("/backtest/pattern-stats")
async def backtest_pattern_stats(req: BacktestRequest):
    """Run a backtest and return per-pattern statistics."""
    result = await run_backtest(req)
    return {
        "symbol": req.symbol,
        "timeframe": req.timeframe,
        "lookback_bars": req.lookback_bars,
        "trades": result.trades,
        "patterns": result.pattern_breakdown,
    }
