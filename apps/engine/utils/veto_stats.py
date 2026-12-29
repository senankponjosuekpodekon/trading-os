"""Pourquoi un scan ne produit-il pas de signal ? Agrégation des causes de NEUTRAL.

Le moteur concatène déjà chaque veto dans `explanation` ; on les classe par
cause pour exposer un entonnoir (métrique + endpoint /scan/funnel) au lieu
de laisser un silence inexpliqué.
"""
from __future__ import annotations

import threading
import time
from collections import Counter
from typing import Iterable

from utils.metrics import inc_labeled

# (cause, marqueurs en minuscules recherchés dans l'explication)
_MARKERS: list[tuple[str, tuple[str, ...]]] = [
    ("regime_filter", ("[filtered]", "veto régime")),
    ("macro_event", ("macro risk", "event macro")),
    ("tokenomics", ("tokenomics:",)),
    ("ev_gate_synthetic", ("ev gate",)),
    ("off_session", ("hors fenêtre", "hors session")),
    ("quality_gate", ("quality gate", "gate qualité", "rejected_layers")),
    ("no_stop_or_atr", ("sans stop", "no stop", "atr indisponible")),
    ("stale_level", ("stale", "niveau périmé")),
    ("not_enough_data", ("not enough data", "no data")),
    ("market_closed", ("market closed", "nyse closed", "marché fermé")),
    ("ai_defense", ("ai defense",)),
]

SCORE_THRESHOLD = 40.0

_lock = threading.Lock()
_last: dict = {"at": None, "timeframe": None, "total": 0, "actionable": 0, "causes": {}, "by_symbol": {}}


def classify(result: dict) -> str:
    """Cause principale d'un résultat NEUTRAL (ou 'score_below_threshold')."""
    text = " ".join(str(result.get(k, "")) for k in ("explanation", "reason")).lower()
    for cause, markers in _MARKERS:
        if any(m in text for m in markers):
            return cause
    score = result.get("score")
    if isinstance(score, (int, float)) and abs(score) >= SCORE_THRESHOLD:
        # Score suffisant mais NEUTRAL : un veto non reconnu par les marqueurs.
        return "unclassified_veto"
    return "score_below_threshold"


def _score_stats(scores: list[float]) -> dict:
    """Distribution de |score| des NEUTRAL : permet de juger si le seuil ±40 est trop strict."""
    if not scores:
        return {}
    ordered = sorted(scores)
    n = len(ordered)
    buckets = {"0-10": 0, "10-20": 0, "20-30": 0, "30-40": 0, ">=40": 0}
    for v in ordered:
        key = "0-10" if v < 10 else "10-20" if v < 20 else "20-30" if v < 30 else "30-40" if v < SCORE_THRESHOLD else ">=40"
        buckets[key] += 1
    return {"n": n, "median": round(ordered[n // 2], 1), "max": round(ordered[-1], 1), "buckets": buckets}


def record_scan(results: Iterable[dict], timeframe: str) -> dict:
    causes: Counter = Counter()
    by_symbol: dict[str, str] = {}
    total = actionable = 0
    abs_scores: list[float] = []
    for r in results:
        total += 1
        if r.get("signal") in ("BUY", "SELL"):
            actionable += 1
            continue
        cause = classify(r)
        if isinstance(r.get("score"), (int, float)):
            abs_scores.append(abs(float(r["score"])))
        causes[cause] += 1
        by_symbol[str(r.get("symbol"))] = cause
        inc_labeled("scan_veto", {"cause": cause, "tf": timeframe})
    snap = {
        "at": time.time(), "timeframe": timeframe, "total": total,
        "actionable": actionable, "causes": dict(causes.most_common()),
        "by_symbol": by_symbol, "neutral_abs_score": _score_stats(abs_scores),
    }
    with _lock:
        _last.update(snap)
    return snap


def last_funnel() -> dict:
    with _lock:
        return dict(_last)
