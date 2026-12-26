"""Tests unitaires — scan_fetchers / klines fallback."""
import sys
import os
sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

import asyncio
from unittest.mock import patch, AsyncMock

import pandas as pd

from routers.scan_fetchers import fetch_klines_fallback


def test_global_scan_prefers_mt5_and_preserves_source():
    from routers import scan_routes
    sample = _make_df(60)
    mt5 = AsyncMock(return_value=sample)
    binance = AsyncMock(return_value=_make_df(60))
    failures = {'BTC/USDT': ['previous_failure']}
    with patch.dict(os.environ, {'PRICE_FEED_PROVIDERS': ' MT5,binance'}), \
         patch.object(scan_routes, 'fetch_mt5_klines', mt5), \
         patch.object(scan_routes, 'fetch_binance_klines', binance):
        result = asyncio.run(scan_routes._fetch_scan_candles('BTC/USDT', '15m', failures))
    assert result is sample
    assert result.attrs['provider'] == 'mt5'
    assert failures == {}
    mt5.assert_awaited_once_with('BTC/USDT', '15m')
    binance.assert_not_awaited()


def test_global_scan_skips_short_history_and_recovers_after_provider_error():
    from routers import scan_routes
    sample = _make_df(60)
    with patch.dict(os.environ, {'PRICE_FEED_PROVIDERS': 'mt5,binance'}), \
         patch.object(scan_routes, 'fetch_mt5_klines', AsyncMock(side_effect=RuntimeError('offline'))), \
         patch.object(scan_routes, 'fetch_binance_klines', AsyncMock(return_value=_make_df(10))), \
         patch.object(scan_routes, 'fetch_deriv_klines', AsyncMock(return_value=sample)):
        result = asyncio.run(scan_routes._fetch_scan_candles('V75', '15m', {}))
    assert result is sample
    assert result.attrs['provider'] == 'deriv'


def test_global_scan_records_all_exhausted_providers():
    from routers import scan_routes
    failures = {}
    with patch.dict(os.environ, {'PRICE_FEED_PROVIDERS': 'mt5,binance'}), \
         patch.object(scan_routes, 'fetch_mt5_klines', AsyncMock(return_value=None)), \
         patch.object(scan_routes, 'fetch_binance_klines', AsyncMock(return_value=None)), \
         patch.object(scan_routes, 'fetch_deriv_klines', AsyncMock(return_value=None)), \
         patch.object(scan_routes, 'fetch_yfinance_klines', AsyncMock(return_value=None)), \
         patch.object(scan_routes, 'fetch_twelvedata_klines', AsyncMock(return_value=None)):
        result = asyncio.run(scan_routes._fetch_scan_candles('EUR/USD', '15m', failures))
    assert result is None
    assert failures['EUR/USD'] == ['mt5', 'binance', 'deriv', 'yfinance', 'twelvedata']


def test_yfinance_intraday_period_stays_within_retention():
    from routers.symbol_mappings import TF_TO_YF_PERIOD
    assert TF_TO_YF_PERIOD['5m'] == '1mo'
    assert TF_TO_YF_PERIOD['15m'] == '1mo'


def _make_df(rows=3) -> pd.DataFrame:
    return pd.DataFrame({
        "time": list(range(rows)),
        "open": [float(i) for i in range(rows)],
        "high": [float(i + 1) for i in range(rows)],
        "low": [float(i) for i in range(rows)],
        "close": [float(i + 0.5) for i in range(rows)],
        "volume": [float(i * 100) for i in range(rows)],
    })


async def _slow(*args, **kwargs):
    await asyncio.sleep(10)
    return None


def test_fetch_klines_fallback_returns_first_successful():
    sample = _make_df()
    binance = AsyncMock(return_value=sample)
    deriv = AsyncMock(side_effect=_slow)
    twelvedata = AsyncMock(side_effect=_slow)
    yfinance = AsyncMock(side_effect=_slow)

    with patch('routers.scan_fetchers._PROVIDER_FUNCS', {
        "binance": binance,
        "bybit": AsyncMock(side_effect=_slow),
        "okx": AsyncMock(side_effect=_slow),
        "deriv": deriv,
        "twelvedata": twelvedata,
        "yfinance": yfinance,
    }):
        df = asyncio.run(fetch_klines_fallback("BTC/USD", "1h"))

    assert df is not None
    assert not df.empty
    assert len(df) == 3
    binance.assert_awaited_once_with("BTC/USD", "1h", 300)


def test_fetch_klines_fallback_returns_none_when_all_fail():
    with patch('routers.scan_fetchers._PROVIDER_FUNCS', {
        "binance": AsyncMock(return_value=None),
        "bybit": AsyncMock(return_value=None),
        "okx": AsyncMock(return_value=None),
        "deriv": AsyncMock(return_value=None),
        "twelvedata": AsyncMock(return_value=None),
        "yfinance": AsyncMock(return_value=None),
    }):
        df = asyncio.run(fetch_klines_fallback("XXX/USD", "1h"))

    assert df is None


# ── fetch_mt5_spread_pct ─────────────────────────────────────────────
from routers import scan_fetchers as sf


def _reset_spread_cache():
    sf._mt5_spread_cache.clear()


class _Resp:
    def __init__(self, status=200, payload=None):
        self.status_code = status
        self._p = payload or {}

    def json(self):
        return self._p


def _client(resp=None, exc=None):
    c = AsyncMock()
    if exc is not None:
        c.get = AsyncMock(side_effect=exc)
    else:
        c.get = AsyncMock(return_value=resp)
    return c


def test_spread_pct_computed_from_contract():
    _reset_spread_cache()
    resp = _Resp(200, {"spread": 30, "point": 0.01})
    with patch.object(sf, "_mt5_resolve", AsyncMock(return_value="XAUUSD")), \
         patch.object(sf, "_mt5_bridge_env", return_value=("http://b", {})), \
         patch.object(sf, "_get_http_client", return_value=_client(resp)):
        r = asyncio.run(sf.fetch_mt5_spread_pct("XAU/USD", 2000.0))
    # 30 * 0.01 / 2000 * 100 = 0.015 %
    assert r == 30 * 0.01 / 2000.0 * 100.0


def test_spread_pct_uses_cache():
    _reset_spread_cache()
    sf._mt5_spread_cache["EURUSD"] = (
        sf.time.monotonic(), (12, 0.0001))
    client = _client(_Resp(500))
    with patch.object(sf, "_mt5_resolve", AsyncMock(return_value="EURUSD")), \
         patch.object(sf, "_get_http_client", return_value=client):
        r = asyncio.run(sf.fetch_mt5_spread_pct("EUR/USD", 1.10))
    assert r is not None
    client.get.assert_not_called()


def test_spread_pct_none_on_invalid_inputs():
    _reset_spread_cache()
    assert asyncio.run(sf.fetch_mt5_spread_pct("XAU/USD", 0)) is None
    with patch.object(sf, "_mt5_resolve", AsyncMock(return_value=None)):
        assert asyncio.run(sf.fetch_mt5_spread_pct("NOPE", 100.0)) is None
    with patch.object(sf, "_mt5_resolve", AsyncMock(side_effect=RuntimeError("x"))):
        assert asyncio.run(sf.fetch_mt5_spread_pct("XAU/USD", 100.0)) is None


def test_spread_pct_none_on_bridge_failures():
    _reset_spread_cache()
    for resp, exc in (
        (_Resp(404), None),
        (_Resp(200, {"spread": 0, "point": 0.01}), None),
        (None, RuntimeError("conn")),
    ):
        with patch.object(sf, "_mt5_resolve", AsyncMock(return_value="XAUUSD")), \
             patch.object(sf, "_mt5_bridge_env", return_value=("http://b", {})), \
             patch.object(sf, "_get_http_client", return_value=_client(resp, exc)):
            assert asyncio.run(sf.fetch_mt5_spread_pct("XAU/USD", 2000.0)) is None


def test_reset_http_client_drops_poisoned_pool():
    fake = AsyncMock()
    sf._clients["mt5bridge"] = fake
    asyncio.run(sf._reset_http_client("mt5bridge"))
    assert "mt5bridge" not in sf._clients
    fake.aclose.assert_awaited_once()
    asyncio.run(sf._reset_http_client("mt5bridge"))  # no-op when absent


def test_spread_pct_resets_pool_on_pooltimeout():
    import httpx
    _reset_spread_cache()
    client = _client(exc=httpx.PoolTimeout(""))
    with patch.object(sf, "_mt5_resolve", AsyncMock(return_value="XAUUSD")), \
         patch.object(sf, "_mt5_bridge_env", return_value=("http://b", {})), \
         patch.object(sf, "_get_http_client", return_value=client), \
         patch.object(sf, "_reset_http_client", AsyncMock()) as rst:
        assert asyncio.run(sf.fetch_mt5_spread_pct("XAU/USD", 2000.0)) is None
    rst.assert_awaited_once_with("mt5bridge")


def test_mt5_klines_resets_pool_on_pooltimeout():
    import httpx
    client = _client(exc=httpx.PoolTimeout(""))
    with patch.object(sf, "_mt5_resolve", AsyncMock(return_value="XAUUSD")), \
         patch.object(sf, "_mt5_bridge_env", return_value=("http://b", {})), \
         patch.object(sf, "_get_http_client", return_value=client), \
         patch.object(sf, "_reset_http_client", AsyncMock()) as rst:
        assert asyncio.run(sf.fetch_mt5_klines("XAU/USD", "1h")) is None
    rst.assert_awaited_once_with("mt5bridge")


def test_batch_prefetch_resets_pool_on_pooltimeout():
    import httpx
    client = AsyncMock()
    client.post = AsyncMock(side_effect=httpx.PoolTimeout(""))
    with patch.object(sf, "_provider_order", return_value=["mt5"]), \
         patch.dict(os.environ, {"MT5_BRIDGE_TOKEN": "t"}), \
         patch.object(sf, "_mt5_resolve", AsyncMock(return_value="XAUUSD")), \
         patch.object(sf, "_mt5_bridge_env", return_value=("http://b", {})), \
         patch.object(sf, "_get_http_client", return_value=client), \
         patch.object(sf, "_reset_http_client", AsyncMock()) as rst:
        assert asyncio.run(sf.prefetch_mt5_klines(["XAU/USD"], "1h")) == 0
    rst.assert_awaited_once_with("mt5bridge")
