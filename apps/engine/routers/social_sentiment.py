"""
Social sentiment layer — LunarCrush integration.
Optional API key; when missing/unreachable we fallback to a plausible mock table.
"""
import httpx
from datetime import datetime, timezone
from typing import Optional
from fastapi import APIRouter, HTTPException

from config import settings
from utils.rate_limiter import rate_limit
from utils.http import retry_async

router = APIRouter()

LUNARCRUSH_API_KEY = settings.lunarcrush_api_key
# LunarCrush API v4 — api.lunarcrush.com (v2) est hors-ligne ; v4 exige un
# Bearer token sur lunarcrush.com/api4. La même clé fonctionne.
LUNARCRUSH_BASE = "https://lunarcrush.com/api4/public/coins"

def _symbol_base(symbol: str) -> str:
    return symbol.split("/")[0]


@rate_limit(max_concurrent=5, min_delay=0.1)
async def _http_get(url: str, params: Optional[dict] = None, headers: Optional[dict] = None, source: str = "lunarcrush"):
    async def _do():
        async with httpx.AsyncClient(timeout=8) as client:
            r = await client.get(url, params=params or {}, headers=headers or {})
            r.raise_for_status()
            return r.json()
    return await retry_async(_do, max_retries=1, base_delay=0.5, source=source)


async def fetch_social_metrics(symbol: str) -> dict:
    """Fetch LunarCrush v4 social metrics for a symbol. source=unavailable si pas de clé / échec."""
    base = _symbol_base(symbol)
    if not LUNARCRUSH_API_KEY:
        return _unavailable_metrics(base)

    try:
        data = await _http_get(
            f"{LUNARCRUSH_BASE}/{base}/time-series/v2",
            params={"interval": "day"},
            headers={"Authorization": f"Bearer {LUNARCRUSH_API_KEY}"},
        )
        series = data.get("data") if isinstance(data, dict) else None
        if series:
            asset = series[-1]  # point le plus récent
            return {
                "symbol": base,
                "galaxy_score": float(asset.get("galaxy_score") or 0),
                "alt_rank": int(asset.get("alt_rank") or 0),
                "social_dominance": float(asset.get("social_dominance") or 0),
                "interactions_per_post": float(asset.get("interactions") or 0),
                "sentiment": asset.get("sentiment"),
                "source": "lunarcrush",
                "timestamp": datetime.now(timezone.utc).isoformat(),
            }
    except Exception:
        pass
    return _unavailable_metrics(base)


def _unavailable_metrics(base: str) -> dict:
    """Source indisponible : aucune métrique inventée."""
    from utils.metrics import inc_labeled
    inc_labeled("source_unavailable", {"source": "lunarcrush"})
    return {
        "symbol": base,
        "galaxy_score": None,
        "alt_rank": None,
        "social_dominance": None,
        "interactions_per_post": None,
        "sentiment": None,
        "source": "unavailable",
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


@router.get("/{symbol}")
async def social_endpoint(symbol: str):
    """Endpoint: GET /social/{symbol} → social metrics."""
    try:
        return await fetch_social_metrics(symbol)
    except Exception as e:
        raise HTTPException(status_code=503, detail=f"Social sentiment unavailable: {e}") from e


def social_bonus(metrics: dict, signal_direction: str) -> tuple[int, list[str]]:
    """
    Social momentum bonus.
    Galaxy Score > 60 + AltRank improving (< 20) → +12 pts in signal direction.
    Enhanced with FinBERT sentiment when available.
    """
    bonus = 0
    reasons = []
    galaxy = metrics.get("galaxy_score", 0) or 0
    alt_rank = metrics.get("alt_rank", 999) or 999
    dominance = metrics.get("social_dominance", 0) or 0

    # Le buzz social est une preuve HAUSSIÈRE : il renforce un BUY et affaiblit un SELL.
    sign = {"BUY": 1, "SELL": -1}.get(signal_direction, 0)
    if galaxy > 60 and alt_rank < 20:
        bonus += sign * 12
        reasons.append(f"Social: Galaxy Score {galaxy:.0f} + AltRank {alt_rank} trending → momentum haussier vs {signal_direction}")
    elif galaxy > 55 and dominance > 5:
        bonus += sign * 8
        reasons.append(f"Social: dominance {dominance:.1f}% + Galaxy {galaxy:.0f} → mild momentum haussier vs {signal_direction}")

    # FinBERT sentiment enhancement (Phase K integration)
    finbert_label = metrics.get("finbert_label")
    finbert_score = metrics.get("finbert_score", 0) or 0
    if finbert_label:
        direction_match = (
            (finbert_label == "positive" and signal_direction == "BUY") or
            (finbert_label == "negative" and signal_direction == "SELL")
        )
        if direction_match and abs(finbert_score) > 0.3:
            bonus += min(int(abs(finbert_score) * 10), 8)
            reasons.append(f"FinBERT: {finbert_label} sentiment ({finbert_score:+.2f}) aligns with {signal_direction}")
        elif not direction_match and abs(finbert_score) > 0.3:
            bonus -= min(int(abs(finbert_score) * 5), 5)
            reasons.append(f"FinBERT: {finbert_label} sentiment ({finbert_score:+.2f}) conflicts with {signal_direction}")

    return bonus, reasons
