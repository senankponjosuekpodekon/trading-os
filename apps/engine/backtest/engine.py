"""Backtest engine for signal performance by asset and timeframe.

Supports simple long/short signal backtesting over OHLCV candles.
The engine is intentionally lightweight: plug in a DataFrame of candles
and a list of signal entries/exits, get PnL / drawdown / win-rate stats.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import List, Literal, Optional, Sequence, Tuple

import pandas as pd


@dataclass
class Trade:
    entry_time: int
    exit_time: int
    side: Literal["long", "short"]
    entry_price: float
    exit_price: float
    pnl_pct: float
    pnl_usd: float = 0.0
    result: str = "open"


@dataclass
class BacktestResult:
    total_trades: int = 0
    winning_trades: int = 0
    losing_trades: int = 0
    win_rate: float = 0.0
    total_return_pct: float = 0.0
    total_return_usd: float = 0.0
    max_drawdown_pct: float = 0.0
    sharpe_ratio: float = 0.0
    profit_factor: float = 0.0
    avg_trade_pct: float = 0.0
    expectancy_pct: float = 0.0
    exposure_pct: float = 0.0
    max_consecutive_losses: int = 0
    trades: List[Trade] = field(default_factory=list)


class BacktestEngine:
    """Run a signal-based backtest over a DataFrame of OHLCV candles."""

    def __init__(
        self,
        candles: pd.DataFrame,
        initial_capital: float = 10_000.0,
        fee_pct: float = 0.001,
        slippage_pct: float = 0.0005,
        spread_pct: float = 0.0,
    ):
        """
        candles must have columns: time, open, high, low, close, volume
        time as int timestamp (ms or s) is expected.
        """
        required = {"time", "open", "high", "low", "close"}
        missing = required - set(candles.columns)
        if missing:
            raise ValueError(f"Missing candle columns: {sorted(missing)}")
        if initial_capital <= 0 or fee_pct < 0 or slippage_pct < 0 or spread_pct < 0:
            raise ValueError("Capital and trading costs must be non-negative; capital must be positive")
        self.candles = candles.sort_values("time").reset_index(drop=True).copy()
        self.initial_capital = initial_capital
        self.fee_pct = fee_pct
        self.slippage_pct = slippage_pct
        # Half-spread adverse on entry and exit, added to slippage per side.
        self.spread_pct = spread_pct
        self._cost_per_side = slippage_pct + spread_pct / 2

    def _price_at(self, idx: int, direction: Literal["entry", "exit"]) -> float:
        """Get execution price with simple slippage on close."""
        close = float(self.candles.iloc[idx]["close"])
        if direction == "entry":
            return close * (1 + self._cost_per_side)
        return close * (1 - self._cost_per_side)

    def run(
        self,
        signals: Sequence[Tuple[int, Literal["long", "short"]]],
        hold_bars: int = 5,
        stop_loss_pct: Optional[float] = None,
    ) -> BacktestResult:
        """
        signals: list of (candle_index, side)
        hold_bars: how many bars to hold before closing at market
        stop_loss_pct: optional stop-loss as fraction (e.g. 0.05 for 5%)
        """
        if hold_bars < 1:
            raise ValueError("hold_bars must be >= 1")
        trades: List[Trade] = []
        n = len(self.candles)
        next_available = -1
        equity_before = self.initial_capital

        for idx, side in sorted(signals, key=lambda item: item[0]):
            if idx < next_available or idx < 0 or idx >= n - 1:
                continue

            entry_price = self._price_at(idx, "entry")
            exit_idx = min(idx + hold_bars, n - 1)
            stop_price = None

            # Walk forward to find stop or target bar
            for j in range(idx + 1, exit_idx + 1):
                high = float(self.candles.iloc[j]["high"])
                low = float(self.candles.iloc[j]["low"])

                if stop_loss_pct is not None:
                    open_j = float(self.candles.iloc[j]["open"])
                    if side == "long" and low <= entry_price * (1 - stop_loss_pct):
                        exit_idx = j
                        theoretical = entry_price * (1 - stop_loss_pct)
                        # Gap overnight : si la bougie OUVRE déjà sous le stop,
                        # l'exécution réelle est à l'open (pire que le stop),
                        # jamais au prix théorique du stop.
                        stop_price = min(theoretical, open_j)
                        break
                    if side == "short" and high >= entry_price * (1 + stop_loss_pct):
                        exit_idx = j
                        theoretical = entry_price * (1 + stop_loss_pct)
                        stop_price = max(theoretical, open_j)
                        break

            exit_price = stop_price if stop_price is not None else float(self.candles.iloc[exit_idx]["close"])
            if stop_price is None:
                exit_price *= 1 - self.slippage_pct if side == "long" else 1 + self.slippage_pct

            # Apply fees both sides
            if side == "long":
                gross_pnl = (exit_price - entry_price) / entry_price
            else:
                gross_pnl = (entry_price - exit_price) / entry_price

            pnl = gross_pnl - (2 * self.fee_pct)
            pnl_usd = equity_before * pnl
            equity_before *= 1 + pnl
            next_available = exit_idx + 1

            trades.append(
                Trade(
                    entry_time=int(self.candles.iloc[idx]["time"]),
                    exit_time=int(self.candles.iloc[exit_idx]["time"]),
                    side=side,
                    entry_price=entry_price,
                    exit_price=exit_price,
                    pnl_pct=round(pnl * 100, 4),
                    pnl_usd=round(pnl_usd, 2),
                    result="win" if pnl > 0 else "loss" if pnl < 0 else "breakeven",
                )
            )

        if not trades:
            return BacktestResult()

        span = float(self.candles.iloc[-1]["time"]) - float(self.candles.iloc[0]["time"])
        time_in_market = sum(max(0, t.exit_time - t.entry_time) for t in trades)
        pnls = [t.pnl_pct / 100 for t in trades]
        wins = [p for p in pnls if p > 0]
        losses = [p for p in pnls if p < 0]

        # Equity curve
        equity = [self.initial_capital]
        for p in pnls:
            equity.append(equity[-1] * (1 + p))

        # Max drawdown
        peak = equity[0]
        max_dd = 0.0
        for val in equity:
            if val > peak:
                peak = val
            dd = (peak - val) / peak
            if dd > max_dd:
                max_dd = dd

        # Sharpe (assume 0% risk-free for daily-ish bars; simplistic)
        returns = pd.Series(pnls)
        sharpe = 0.0
        if len(returns) > 1 and returns.std() != 0:
            sharpe = round((returns.mean() / returns.std()) * (252 ** 0.5), 3)

        gross_profit = sum(wins)
        gross_loss = abs(sum(losses))
        profit_factor = gross_profit / gross_loss if gross_loss != 0 else float("inf")

        total_return = (equity[-1] - self.initial_capital) / self.initial_capital

        # Expectancy par trade, exposition au marché, série de pertes.
        expectancy = (sum(pnls) / len(pnls)) * 100 if pnls else 0.0
        exposure = (time_in_market / span * 100) if span > 0 else 0.0
        consec = max_consec = 0
        for p in pnls:
            if p < 0:
                consec += 1
                max_consec = max(max_consec, consec)
            else:
                consec = 0

        return BacktestResult(
            total_trades=len(trades),
            winning_trades=len(wins),
            losing_trades=len(losses),
            win_rate=round(len(wins) / len(trades) * 100, 2) if trades else 0.0,
            total_return_pct=round(total_return * 100, 2),
            total_return_usd=round(equity[-1] - self.initial_capital, 2),
            max_drawdown_pct=round(max_dd * 100, 2),
            sharpe_ratio=sharpe,
            profit_factor=round(profit_factor, 2),
            avg_trade_pct=round(sum(t.pnl_pct for t in trades) / len(trades), 4),
            expectancy_pct=round(expectancy, 4),
            exposure_pct=round(exposure, 2),
            max_consecutive_losses=max_consec,
            trades=trades,
        )


def walk_forward(
    candles: pd.DataFrame,
    signals: Sequence[Tuple[int, Literal["long", "short"]]],
    n_splits: int = 4,
    hold_bars: int = 5,
    stop_loss_pct: Optional[float] = None,
    **engine_kwargs,
) -> List[dict]:
    """Validation walk-forward : découpe les bougies en fenêtres
    chronologiques disjointes et backteste chaque fenêtre avec les signaux
    qui lui appartiennent. Retourne une liste de métriques par fenêtre —
    la robustesse d'une stratégie se juge à la dispersion des fenêtres,
    pas au score global (qui masque le sur-apprentissage).
    """
    if n_splits < 2:
        raise ValueError("n_splits must be >= 2")
    n = len(candles)
    if n < n_splits * 10:
        raise ValueError("Not enough candles for walk-forward splits")
    boundaries = [round(i * n / n_splits) for i in range(n_splits + 1)]
    results: List[dict] = []
    for k in range(n_splits):
        start, end = boundaries[k], boundaries[k + 1]
        window = candles.iloc[start:end].copy()
        # Signaux ré-indexés dans la fenêtre locale.
        local = [(idx - start, side) for idx, side in signals if start <= idx < end]
        engine = BacktestEngine(window, **engine_kwargs)
        res = engine.run(local, hold_bars=hold_bars, stop_loss_pct=stop_loss_pct)
        results.append({
            "split": k,
            "start_time": int(window.iloc[0]["time"]),
            "end_time": int(window.iloc[-1]["time"]),
            "total_trades": res.total_trades,
            "win_rate": res.win_rate,
            "total_return_pct": res.total_return_pct,
            "max_drawdown_pct": res.max_drawdown_pct,
            "profit_factor": res.profit_factor,
            "expectancy_pct": res.expectancy_pct,
            "exposure_pct": res.exposure_pct,
        })
    return results
