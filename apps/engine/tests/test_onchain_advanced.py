"""Tests for advanced on-chain context (netflow, MVRV, dev, TVL)."""
import sys
import os
sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

import asyncio

from routers.onchain_advanced import (
    get_advanced_onchain_context,
    advanced_onchain_bonus,
)


import pytest


@pytest.fixture
def no_network(monkeypatch):
    """Toutes les sources HTTP échouent : aucune donnée ne doit être inventée."""
    import routers.onchain_advanced as oa

    async def _fail(*args, **kwargs):
        raise RuntimeError("network down")

    monkeypatch.setattr(oa, "_http_get", _fail)
    return oa


@pytest.mark.parametrize("fetcher,symbol", [
    ("fetch_exchange_netflow", "BTC/USDT"),
    ("fetch_mvrv", "BTC/USDT"),
    ("fetch_developer_activity", "BTC/USDT"),
    ("fetch_defi_tvl", "ETH/USDT"),
    ("fetch_nvt", "BTC/USDT"),
    ("fetch_whale_alert", "BTC/USDT"),
    ("fetch_stablecoin_flow", "BTC/USDT"),
])
def test_source_failure_returns_none_never_mock_data(no_network, fetcher, symbol):
    res = asyncio.run(getattr(no_network, fetcher)(symbol))
    assert res is None


def test_no_mock_functions_left_in_onchain_module():
    import routers.onchain_advanced as oa
    assert not [n for n in dir(oa) if n.startswith("_mock")]


def test_advanced_context_aggregate():
    ctx = asyncio.run(get_advanced_onchain_context("ETH/USDT"))
    assert "exchange_netflow" in ctx
    assert "mvrv" in ctx
    assert "developer_activity" in ctx
    assert "smart_contract_activity" in ctx
    assert "stablecoin_flow" in ctx
    assert "nvt" in ctx
    assert "whale_alert" in ctx


def test_advanced_bonus_zombie_flag():
    ctx = {
        "developer_activity": {"commits_30d": 0, "commits_60d": 0},
        "exchange_netflow": {},
        "mvrv": {},
        "smart_contract_activity": {"tvl": {}},
        "stablecoin_flow": {},
        "nvt": {},
        "whale_alert": {},
    }
    bonus, reasons, flags = advanced_onchain_bonus(ctx, "BUY")
    assert flags.get("zombie_flag") is True
    assert bonus < 0


def test_advanced_bonus_overvalued_mvrv():
    ctx = {
        "mvrv": {"mvrv": 4.0},
        "exchange_netflow": {},
        "developer_activity": {},
        "smart_contract_activity": {"tvl": {}},
        "stablecoin_flow": {},
        "nvt": {},
        "whale_alert": {},
    }
    bonus, reasons, flags = advanced_onchain_bonus(ctx, "BUY")
    assert flags.get("mvrv_overvalued") is True
    assert bonus < 0


def test_advanced_bonus_tvl_asymmetry():
    ctx = {
        "smart_contract_activity": {"tvl": {"tvl_change_7d_pct": 15.0}},
        "exchange_netflow": {},
        "mvrv": {},
        "developer_activity": {},
        "stablecoin_flow": {},
        "nvt": {},
        "whale_alert": {},
    }
    bonus, reasons, flags = advanced_onchain_bonus(ctx, "BUY", price_change_7d=0.5)
    assert flags.get("asymmetry_flag") is True
    assert bonus > 0


def test_stablecoin_flow_bonus():
    ctx = {
        "stablecoin_flow": {"netflow_1d": 250},
        "exchange_netflow": {},
        "mvrv": {},
        "developer_activity": {},
        "smart_contract_activity": {"tvl": {}},
        "nvt": {},
        "whale_alert": {},
    }
    bonus, reasons, flags = advanced_onchain_bonus(ctx, "BUY")
    assert bonus > 0
    assert any("stablecoin" in r.lower() for r in reasons)


def test_nvt_overvalued():
    ctx = {
        "nvt": {"nvt": 180},
        "exchange_netflow": {},
        "mvrv": {},
        "developer_activity": {},
        "smart_contract_activity": {"tvl": {}},
        "stablecoin_flow": {},
        "whale_alert": {},
    }
    bonus, reasons, flags = advanced_onchain_bonus(ctx, "BUY")
    assert bonus < 0


def test_whale_distribution():
    ctx = {
        "whale_alert": {"inflow_usd": 200e6, "outflow_usd": 10e6},
        "exchange_netflow": {},
        "mvrv": {},
        "developer_activity": {},
        "smart_contract_activity": {"tvl": {}},
        "stablecoin_flow": {},
        "nvt": {},
    }
    bonus, reasons, flags = advanced_onchain_bonus(ctx, "BUY")
    assert bonus < 0
