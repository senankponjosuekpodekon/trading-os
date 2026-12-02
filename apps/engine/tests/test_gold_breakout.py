import numpy as np
import pandas as pd

from routers.gold_specialist import gold_breakout_setup

T0 = 1759276800  # epoch seconds, comme le bridge MT5
HPD = 24


def _df(days=60, trend=80.0, quiet_last=True, seed=0):
    np.random.seed(seed)
    n = days * HPD
    times = np.arange(n) * 3600 + T0
    base = 2200 + np.linspace(0, trend, n) + np.random.randn(n) * 0.3
    df = pd.DataFrame({
        "time": times, "open": base,
        "high": base + 5, "low": base - 5, "close": base, "volume": 1,
    })
    if quiet_last:
        i = n - HPD
        df.loc[i:, "high"] = df.loc[i:, "close"] + 0.2
        df.loc[i:, "low"] = df.loc[i:, "close"] - 0.2
    return df


def test_quiet_uptrend_breakout_detected():
    r = gold_breakout_setup(_df())
    assert r["detected"] is True
    assert r["direction"] == "BUY"
    assert len(r["reasons"]) == 2


def test_breakout_without_compression_rejected():
    df = _df()
    i = len(df) - HPD
    df.loc[i:, "high"] = df.loc[i:, "close"] + 30
    df.loc[i:, "low"] = df.loc[i:, "close"] - 30
    assert gold_breakout_setup(df)["detected"] is False


def test_quiet_downtrend_is_sell():
    df = _df(trend=-150.0)
    r = gold_breakout_setup(df)
    assert r["detected"] is True
    assert r["direction"] == "SELL"


def test_no_breakout_no_signal():
    # jour calme mais close daily < veille dans un uptrend → pas de déclencheur
    df = _df()
    i = len(df) - HPD
    df.loc[i:, "close"] = df.loc[i:, "close"] - 12
    assert gold_breakout_setup(df)["detected"] is False


def test_insufficient_history_safe():
    assert gold_breakout_setup(_df().head(200))["detected"] is False
    assert gold_breakout_setup(None)["detected"] is False
