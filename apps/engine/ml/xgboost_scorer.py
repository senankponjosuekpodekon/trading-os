"""
XGBoost Signal Scorer — Phase I
Upgrades the logistic regression scorer with XGBoost (if available).
Falls back to logistic regression if xgboost is not installed.

Same interface as signal_scorer.SignalScorer — drop-in replacement.
Persists model to signal_models table with name 'xgboost_scorer'.
"""
from __future__ import annotations

import asyncio
import json
import math
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Sequence

import numpy as np

from utils.logger import get_logger
from utils.db_pool import get_shared_pool as _get_pool
from ml.signal_scorer import _flatten_features, fit_logistic

logger = get_logger(__name__)

# Try to import xgboost
try:
    import xgboost as xgb
    _XGB_AVAILABLE = True
except ImportError:
    _XGB_AVAILABLE = False
    logger.info("xgboost_not_available_fallback_to_logistic")


@dataclass
class XGBModelState:
    feature_names: List[str]
    model_json: Optional[str]  # serialized XGBoost model (if available)
    weights: List[float]       # logistic fallback weights
    bias: float
    means: List[float]
    stds: List[float]
    accuracy: float
    val_accuracy: float
    sample_count: int
    trained_market: Optional[str]
    trained_timeframe: Optional[str]
    limit: int
    feature_importance: Dict[str, float]
    model_type: str  # "xgboost" | "logistic"


class XGBoostSignalScorer:
    """XGBoost-based signal scorer with logistic regression fallback."""

    def __init__(self):
        self._pool = None
        self._lock = asyncio.Lock()
        self._state: Optional[XGBModelState] = None
        self._state_loaded = False
        self._xgb_model = None  # deserialized XGBoost booster

    async def train(
        self,
        *,
        market: Optional[str] = None,
        timeframe: Optional[str] = None,
        limit: int = 2000,
        min_samples: int = 100,
    ) -> Dict[str, Any]:
        min_samples = max(10, min_samples)
        limit = max(min_samples, min(limit, 5000))

        async with self._lock:
            await self._ensure_pool()
            rows = await self._fetch_dataset(market, timeframe, limit)
            clean_rows = [
                r for r in rows
                if r.get("features") and r.get("outcome") in {"WIN_TP1", "WIN_TP2", "LOSS_SL"}
            ]
            # The query is newest-first; reverse so the holdout is genuinely out-of-time.
            clean_rows.reverse()
            sample_count = len(clean_rows)

            if sample_count < min_samples:
                logger.warning(
                    "xgboost_scorer.samples_insufficient",
                    samples=sample_count,
                    required=min_samples,
                )
                return {
                    "trained": False,
                    "reason": "not_enough_samples",
                    "samples": sample_count,
                    "required": min_samples,
                }

            matrix, labels, feature_names = self._build_matrix(clean_rows)
            if matrix.size == 0 or len(feature_names) == 0:
                return {
                    "trained": False,
                    "reason": "no_numeric_features",
                    "samples": sample_count,
                }

            # Chronological holdout: the newest 20% is never used to fit the model.
            # updated_at is the closest durable outcome-attachment timestamp. A
            # training row whose outcome was resolved after the validation cutoff
            # is excluded, otherwise future information leaks through its label.
            split = max(1, min(sample_count - 1, int(sample_count * 0.8)))
            val_rows = clean_rows[split:]
            train_rows = clean_rows[:split]
            val_cutoff = next((r.get("created_at") for r in val_rows if r.get("created_at") is not None), None)
            if val_cutoff is not None:
                train_rows = [
                    r for r in train_rows
                    if r.get("updated_at") is None or r.get("updated_at") < val_cutoff
                ]
            if len(train_rows) < max(10, int(min_samples * 0.5)):
                return {
                    "trained": False,
                    "reason": "not_enough_leakage_free_samples",
                    "samples": len(train_rows),
                    "required": min_samples,
                }
            train_matrix, train_labels, _ = self._build_matrix(train_rows)
            val_matrix, val_labels, _ = self._build_matrix(val_rows)
            # Refit matrices on the training-derived feature universe so rows that
            # only appear in validation do not silently introduce unknown features.
            train_matrix, train_labels, feature_names = self._align_feature_universe(train_rows)
            val_matrix, val_labels, _ = self._build_matrix_with_names(val_rows, feature_names)
            if _XGB_AVAILABLE and sample_count >= 50:
                result = self._fit_xgboost(train_matrix, train_labels, feature_names, val_matrix, val_labels)
            else:
                result = fit_logistic(train_matrix, train_labels)
                if len(val_matrix):
                    normalized = (val_matrix - result["means"]) / result["stds"]
                    preds = 1 / (1 + np.exp(-(normalized.dot(result["weights"]) + result["bias"])))
                    result["val_accuracy"] = float(((preds >= 0.5) == val_labels).mean())
                result["model_type"] = "logistic"

            importance = self._compute_importance(result, feature_names)

            self._state = XGBModelState(
                feature_names=feature_names,
                model_json=result.get("model_json"),
                weights=result.get("weights", []).tolist() if isinstance(result.get("weights"), np.ndarray) else result.get("weights", []),
                bias=float(result.get("bias", 0.0)),
                means=result.get("means", []).tolist() if isinstance(result.get("means"), np.ndarray) else result.get("means", []),
                stds=result.get("stds", []).tolist() if isinstance(result.get("stds"), np.ndarray) else result.get("stds", []),
                accuracy=float(result["accuracy"]),
                val_accuracy=float(result.get("val_accuracy", result["accuracy"])),
                sample_count=sample_count,
                trained_market=market,
                trained_timeframe=timeframe,
                limit=limit,
                feature_importance=importance,
                model_type=result.get("model_type", "xgboost"),
            )

            if result.get("model_json"):
                self._xgb_model = xgb.Booster()
                self._xgb_model.load_model(bytearray(result["model_json"], "utf-8"))

            await self._persist_state()

            logger.info(
                "xgboost_scorer.trained",
                samples=sample_count,
                features=len(feature_names),
                accuracy=result["accuracy"],
                model_type=self._state.model_type,
                market=market,
                timeframe=timeframe,
            )

            return {
                "trained": True,
                "model_type": self._state.model_type,
                "xgboost_available": _XGB_AVAILABLE,
                "samples": sample_count,
                "features": len(feature_names),
                "accuracy": round(result["accuracy"], 4),
                "val_accuracy": round(result.get("val_accuracy", result["accuracy"]), 4),
                "market": market,
                "timeframe": timeframe,
                "topFeatures": sorted(importance.items(), key=lambda kv: kv[1], reverse=True)[:10],
            }

    async def predict(self, features: Dict[str, Any]) -> Dict[str, Any]:
        await self._ensure_state()
        if not self._state:
            raise ValueError("model_not_trained")
        vector = self._build_vector(features, self._state.feature_names)
        means = np.array(self._state.means, dtype=np.float32)
        stds = np.array(self._state.stds, dtype=np.float32)
        stds = np.where(stds == 0, 1.0, stds)
        normalized = (vector - means) / stds

        if self._xgb_model is not None and _XGB_AVAILABLE:
            dmatrix = xgb.DMatrix(normalized.reshape(1, -1), feature_names=self._state.feature_names)
            probability = float(self._xgb_model.predict(dmatrix)[0])
        else:
            weights = np.array(self._state.weights, dtype=np.float32)
            z = float(np.dot(normalized, weights) + self._state.bias)
            probability = float(1 / (1 + math.exp(-z)))

        return {
            "probability": probability,
            "confidence_ml": round(probability * 100, 2),
            "trained": True,
            "model_type": self._state.model_type,
            "featureCount": len(self._state.feature_names),
        }

    async def status(self) -> Dict[str, Any]:
        await self._ensure_state()
        if not self._state:
            return {"trained": False, "message": "model not trained yet", "xgboost_available": _XGB_AVAILABLE}
        return {
            "trained": True,
            "model_type": self._state.model_type,
            "xgboost_available": _XGB_AVAILABLE,
            "samples": self._state.sample_count,
            "accuracy": round(self._state.accuracy, 4),
            "val_accuracy": round(self._state.val_accuracy, 4),
            "featureCount": len(self._state.feature_names),
            "market": self._state.trained_market,
            "timeframe": self._state.trained_timeframe,
            "topFeatures": sorted(self._state.feature_importance.items(), key=lambda kv: kv[1], reverse=True)[:10],
            "updatedAt": datetime.now(timezone.utc).isoformat(),
        }

    # ── Internal methods ────────────────────────────────────────────────

    def _fit_xgboost(
        self,
        matrix: np.ndarray,
        labels: np.ndarray,
        feature_names: List[str],
        validation_matrix: Optional[np.ndarray] = None,
        validation_labels: Optional[np.ndarray] = None,
    ) -> Dict[str, Any]:
        means = matrix.mean(axis=0)
        stds = matrix.std(axis=0)
        stds = np.where(stds == 0, 1.0, stds)
        X = (matrix - means) / stds

        dtrain = xgb.DMatrix(X, label=labels, feature_names=feature_names)
        params = {
            "objective": "binary:logistic",
            "max_depth": 4,
            "eta": 0.1,
            "subsample": 0.8,
            "colsample_bytree": 0.8,
            "min_child_weight": 3,
            "verbosity": 0,
            "nthread": 1,
        }
        n_rounds = max(50, min(200, len(labels) // 5))
        model = xgb.train(params, dtrain, n_rounds)

        preds = model.predict(dtrain)
        accuracy = float(((preds >= 0.5) == labels).mean())

        # Serialize model to JSON
        model_json = model.save_raw("json").decode("utf-8")

        val_accuracy = accuracy
        if validation_matrix is not None and validation_labels is not None and len(validation_matrix):
            Xval = (validation_matrix - means) / stds
            val_preds = model.predict(xgb.DMatrix(Xval, feature_names=feature_names))
            val_accuracy = float(((val_preds >= 0.5) == validation_labels).mean())

        # Feature importance
        importance_raw = model.get_score(importance_type="gain")
        # Also get logistic-style weights for fallback
        weights = np.zeros(len(feature_names), dtype=np.float32)
        for i, name in enumerate(feature_names):
            weights[i] = float(importance_raw.get(name, 0.0))

        return {
            "model_json": model_json,
            "weights": weights,
            "bias": 0.0,
            "means": means,
            "stds": stds,
            "accuracy": accuracy,
            "val_accuracy": val_accuracy,
            "model_type": "xgboost",
        }

    def _compute_importance(self, result: Dict, feature_names: List[str]) -> Dict[str, float]:
        if result.get("model_type") == "xgboost" and _XGB_AVAILABLE:
            # Use XGBoost gain importance
            importance_raw = result.get("importance_raw", {})
            if not importance_raw:
                # Fallback to weights
                weights = np.abs(np.array(result.get("weights", []), dtype=np.float32))
            else:
                weights = np.array([float(importance_raw.get(name, 0.0)) for name in feature_names])
        else:
            weights = np.abs(np.array(result.get("weights", []), dtype=np.float32))

        top = weights.max() or 1.0
        normalized = weights / top
        return {name: float(round(score, 4)) for name, score in zip(feature_names, normalized)}

    def _build_matrix(self, dataset: Sequence[Dict[str, Any]]) -> tuple[np.ndarray, np.ndarray, List[str]]:
        feature_keys: set[str] = set()
        flattened_rows: List[Dict[str, float]] = []
        labels: List[int] = []
        for row in dataset:
            flat = _flatten_features(row["features"])
            flattened_rows.append(flat)
            feature_keys.update(flat.keys())
            labels.append(1 if row["outcome"] in {"WIN_TP1", "WIN_TP2"} else 0)

        feature_names = sorted(feature_keys)
        matrix = np.zeros((len(flattened_rows), len(feature_names)), dtype=np.float32)
        for i, flat in enumerate(flattened_rows):
            for j, key in enumerate(feature_names):
                value = flat.get(key)
                if value is not None:
                    matrix[i, j] = value
        return matrix, np.array(labels, dtype=np.float32), feature_names

    def _align_feature_universe(self, dataset: Sequence[Dict[str, Any]]) -> tuple[np.ndarray, np.ndarray, List[str]]:
        return self._build_matrix(dataset)

    def _build_matrix_with_names(self, dataset: Sequence[Dict[str, Any]], feature_names: List[str]) -> tuple[np.ndarray, np.ndarray, List[str]]:
        matrix = np.zeros((len(dataset), len(feature_names)), dtype=np.float32)
        labels = np.zeros(len(dataset), dtype=np.float32)
        for i, row in enumerate(dataset):
            flat = _flatten_features(row["features"])
            labels[i] = 1 if row["outcome"] in {"WIN_TP1", "WIN_TP2"} else 0
            for j, key in enumerate(feature_names):
                value = flat.get(key)
                if value is not None:
                    matrix[i, j] = value
        return matrix, labels, feature_names

    def _build_vector(self, features: Dict[str, Any], feature_names: List[str]) -> np.ndarray:
        flat = _flatten_features(features)
        vector = np.zeros(len(feature_names), dtype=np.float32)
        for idx, key in enumerate(feature_names):
            value = flat.get(key)
            if value is not None:
                vector[idx] = value
        return vector

    async def _fetch_dataset(self, market, timeframe, limit) -> List[Dict[str, Any]]:
        if self._pool is None:
            await self._ensure_pool()

        clauses = [
            "sf.features_json IS NOT NULL",
            "sf.outcome IN ('WIN_TP1','WIN_TP2','LOSS_SL')",
            "sf.snapshot_version = 'v2'",
        ]
        params: List[Any] = []
        if market:
            clauses.append("sf.market = $%d" % (len(params) + 1))
            params.append(market)
        if timeframe:
            clauses.append("sf.timeframe = $%d" % (len(params) + 1))
            params.append(timeframe)

        limit_ph = "$%d" % (len(params) + 1)
        params.append(limit)

        query = f"""
            SELECT sf.features_json, sf.outcome, sf.pnl, sf.signal_type,
                   sf.confidence, sf.timeframe, sf.market, sf.symbol,
                   sf.created_at, sf.updated_at
            FROM signal_features sf
            WHERE {' AND '.join(clauses)}
            ORDER BY sf.created_at DESC
            LIMIT {limit_ph}
        """
        async with self._pool.acquire() as conn:
            records = await conn.fetch(query, *params)

        dataset = []
        for row in records:
            features = row["features_json"]
            # asyncpg renvoie le jsonb en str — parser avant de filtrer
            if isinstance(features, str):
                try:
                    features = json.loads(features)
                except (json.JSONDecodeError, TypeError):
                    continue
            if not isinstance(features, dict):
                continue
            dataset.append({
                "features": features,
                "outcome": row["outcome"],
                "pnl": row["pnl"],
                "market": row["market"],
                "timeframe": row["timeframe"],
                "direction": row.get("signal_type"),
                "confidence": row.get("confidence"),
                "created_at": row.get("created_at"),
                "updated_at": row.get("updated_at"),
            })
        return dataset

    async def _ensure_pool(self):
        if self._pool is None:
            self._pool = await _get_pool()

    async def _ensure_state(self):
        if self._state_loaded:
            return
        await self._ensure_pool()
        try:
            async with self._pool.acquire() as conn:
                row = await conn.fetchrow(
                    "SELECT model_json FROM signal_models WHERE name = 'xgboost_scorer' LIMIT 1"
                )
        except Exception as exc:
            logger.warning("xgboost_scorer.load_failed", error=str(exc))
            self._state_loaded = True
            return

        if row and row.get("model_json"):
            try:
                payload = json.loads(row["model_json"])
                self._state = XGBModelState(
                    feature_names=payload.get("feature_names", []),
                    model_json=payload.get("model_json"),
                    weights=payload.get("weights", []),
                    bias=payload.get("bias", 0.0),
                    means=payload.get("means", []),
                    stds=payload.get("stds", []),
                    accuracy=payload.get("accuracy", 0.0),
                    val_accuracy=payload.get("val_accuracy", 0.0),
                    sample_count=payload.get("sample_count", 0),
                    trained_market=payload.get("trained_market"),
                    trained_timeframe=payload.get("trained_timeframe"),
                    limit=payload.get("limit", 0),
                    feature_importance=payload.get("feature_importance", {}),
                    model_type=payload.get("model_type", "logistic"),
                )
                if payload.get("model_json") and _XGB_AVAILABLE:
                    self._xgb_model = xgb.Booster()
                    self._xgb_model.load_model(bytearray(payload["model_json"], "utf-8"))
            except Exception as exc:
                logger.warning("xgboost_scorer.deserialize_failed", error=str(exc))

        self._state_loaded = True

    async def _persist_state(self):
        if not self._state:
            return
        payload = json.dumps({
            "feature_names": self._state.feature_names,
            "model_json": self._state.model_json,
            "weights": self._state.weights,
            "bias": self._state.bias,
            "means": self._state.means,
            "stds": self._state.stds,
            "accuracy": self._state.accuracy,
            "val_accuracy": self._state.val_accuracy,
            "sample_count": self._state.sample_count,
            "trained_market": self._state.trained_market,
            "trained_timeframe": self._state.trained_timeframe,
            "limit": self._state.limit,
            "feature_importance": self._state.feature_importance,
            "model_type": self._state.model_type,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        })
        try:
            async with self._pool.acquire() as conn:
                await conn.execute(
                    """
                    INSERT INTO signal_models(name, model_json)
                    VALUES('xgboost_scorer', $1)
                    ON CONFLICT (name) DO UPDATE SET model_json = EXCLUDED.model_json, updated_at = now()
                    """,
                    payload,
                )
        except Exception as exc:
            logger.warning("xgboost_scorer.persist_failed", error=str(exc))

    async def close_pool(self):
        # Shared pool is closed centrally on shutdown
        self._pool = None


xgboost_scorer = XGBoostSignalScorer()
