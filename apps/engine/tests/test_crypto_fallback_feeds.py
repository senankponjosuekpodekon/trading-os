from routers.crypto_fallback_feeds import _okx_inst, parse_bybit, parse_okx

NOW = 10_000_000_000_000


def test_parse_bybit_orders_ascending_and_drops_forming_candle():
    h = 3_600_000
    t0 = NOW - 3 * h
    payload = {"retCode": 0, "result": {"list": [
        [str(t0 + 2 * h), "3", "4", "2", "3.5", "10", "0"],   # en formation
        [str(t0 + 1 * h), "2", "3", "1", "2.5", "10", "0"],
        [str(t0), "1", "2", "0.5", "1.5", "10", "0"],
    ]}}
    df = parse_bybit(payload, "1h", now_ms=t0 + 2 * h + 1000)
    assert list(df["time"]) == [t0, t0 + h]
    assert df["close"].iloc[-1] == 2.5


def test_parse_okx():
    h = 3_600_000
    payload = {"code": "0", "data": [[str(NOW), "1", "2", "0.5", "1.5", "9"], [str(NOW - h), "1", "2", "0.5", "1.2", "9"]]}
    df = parse_okx(payload, "1h", now_ms=NOW + 2 * h)
    assert list(df["time"]) == [NOW - h, NOW]


def test_parse_errors_return_none():
    assert parse_bybit({"retCode": 10001}, "1h") is None
    assert parse_okx({"code": "51001"}, "1h") is None
    assert parse_okx({}, "1h") is None


def test_okx_inst_mapping():
    assert _okx_inst("BTCUSDT") == "BTC-USDT"
    assert _okx_inst("FOO") is None
