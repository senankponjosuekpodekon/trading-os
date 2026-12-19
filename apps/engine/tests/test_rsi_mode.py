"""RSI scoring : mode legacy (inchangé) vs mode regime (bande neutre, extrêmes selon régime)."""
from routers.strategy_eval import StrategyRules, evaluate_strategy


def _score(rsi: float, mode: str, regime: str = "TRENDING_BULL") -> int:
    rules = StrategyRules(rsi_mode=mode, use_price_action=False, use_sr_zones=False, use_patterns=False)
    ind = {"close": 100.0, "rsi": rsi, "atr": 1.0}
    out = evaluate_strategy(rules, ind, {}, {}, {}, regime={"regime": regime})
    return out["score"]


def test_legacy_behaviour_unchanged_signs_flip_at_extremes():
    assert _score(29, "legacy") == 20
    assert _score(31, "legacy") == -10
    assert _score(60, "legacy") == 10
    assert _score(71, "legacy") == -20


def test_regime_mode_has_neutral_band():
    assert _score(50, "regime") == 0
    assert _score(45.5, "regime") == 0
    assert _score(56, "regime") == 10
    assert _score(44, "regime") == -10


def test_regime_mode_extremes_only_reversal_in_range():
    assert _score(25, "regime", "RANGING") == 20
    assert _score(75, "regime", "RANGING") == -20
    # en tendance : un RSI extrême reste du momentum, pas un retournement
    assert _score(75, "regime", "TRENDING_BULL") == 10
    assert _score(25, "regime", "TRENDING_BEAR") == -10
