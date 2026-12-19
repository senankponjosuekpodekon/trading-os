from risk.signal_quality_filter import apply_quality_gate


def test_missing_data_is_flagged_and_penalized_not_silently_passed():
    out = apply_quality_gate(
        signal="BUY", asset_type="CRYPTO", symbol="BTC/USDT",
        entry=100.0, tp1=105.0, stop_loss=98.0, df=None,
        session_info={"is_weekend": False, "hour_utc": 14}, liquidity_data=None,
    )
    assert any("Non vérifié" in f for f in out["quality_flags"])
    assert out["confidence_penalty"] >= 0.10
