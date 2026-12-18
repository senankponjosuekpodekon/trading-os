from utils.veto_stats import classify, last_funnel, record_scan


def test_classify_known_causes():
    assert classify({"signal": "NEUTRAL", "explanation": "x | [FILTERED] VOLATILE | score brut=45"}) == "regime_filter"
    assert classify({"signal": "NEUTRAL", "explanation": "Macro risk: événement HIGH dans <2h"}) == "macro_event"
    assert classify({"signal": "NEUTRAL", "explanation": "EV gate: verdict DANGEROUS"}) == "ev_gate_synthetic"
    assert classify({"signal": "NEUTRAL", "reason": "not enough data"}) == "not_enough_data"
    assert classify({"signal": "NEUTRAL", "explanation": "No clear setup"}) == "score_below_threshold"


def test_record_scan_funnel():
    snap = record_scan([
        {"symbol": "BTC/USDT", "signal": "BUY"},
        {"symbol": "EURUSD", "signal": "NEUTRAL", "explanation": "Macro risk: événement HIGH"},
        {"symbol": "XAUUSD", "signal": "NEUTRAL", "explanation": "No clear setup"},
    ], "1h")
    assert snap["total"] == 3 and snap["actionable"] == 1
    assert snap["causes"] == {"macro_event": 1, "score_below_threshold": 1}
    assert last_funnel()["by_symbol"]["EURUSD"] == "macro_event"
