"""Tests for social sentiment (LunarCrush) — network-free."""
import sys
import os
sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

from routers.social_sentiment import (
    _unavailable_metrics,
    social_bonus,
    _symbol_base,
)


def test_symbol_base():
    assert _symbol_base("BTC/USDT") == "BTC"


def test_unavailable_metrics_has_no_invented_values():
    res = _unavailable_metrics("SOL")
    assert res["symbol"] == "SOL"
    assert res["source"] == "unavailable"
    assert res["galaxy_score"] is None and res["alt_rank"] is None


def test_social_bonus_unavailable_is_zero():
    bonus, reasons = social_bonus(_unavailable_metrics("SOL"), "BUY")
    assert bonus == 0


def test_social_bonus_high_galaxy():
    ctx = {"galaxy_score": 72, "alt_rank": 12, "social_dominance": 8.0}
    bonus, reasons = social_bonus(ctx, "BUY")
    assert bonus == 12
    assert any("Galaxy" in r for r in reasons)


def test_social_bonus_no_bonus():
    ctx = {"galaxy_score": 45, "alt_rank": 60, "social_dominance": 1.0}
    bonus, reasons = social_bonus(ctx, "BUY")
    assert bonus == 0
    assert reasons == []


def test_social_bonus_hype_penalizes_sell():
    ctx = {"galaxy_score": 72, "alt_rank": 12, "social_dominance": 8.0}
    buy, _ = social_bonus(ctx, "BUY")
    sell, _ = social_bonus(ctx, "SELL")
    assert buy > 0 and sell == -buy
