"""
Tokenomics pre-signal analysis.
Detects dangerous unlock schedules and concentration risk.
External APIs are optional; when missing/unreachable we fallback to a mock table.
"""
import httpx
import time
from datetime import datetime, timezone, timedelta
from typing import Optional, List
from fastapi import APIRouter, HTTPException

from utils.rate_limiter import rate_limit
from utils.http import retry_async
from utils.circuit_breaker import get_breaker, CircuitBreakerOpen
from utils.logger import get_logger

logger = get_logger(__name__)

router = APIRouter()

COINGECKO_BASE = "https://api.coingecko.com/api/v3"
TOKENUNLOCKS_BASE = "https://api.token.unlocks.app"

# In-memory cache: tokenomics data doesn't change frequently (unlocks are scheduled weeks ahead)
_tokenomics_cache: dict[str, tuple[float, dict]] = {}
_TOKENOMICS_CACHE_TTL = 1800  # 30 minutes

COINGECKO_IDS = {
    "BTC": "bitcoin",
    "ETH": "ethereum",
    "SOL": "solana",
    "ADA": "cardano",
    "DOT": "polkadot",
    "AVAX": "avalanche-2",
    "LINK": "chainlink",
    "MATIC": "matic-network",
    "BNB": "binancecoin",
    "XRP": "ripple",
    "DOGE": "dogecoin",
    "UNI": "uniswap",
    "AAVE": "aave",
    "LDO": "lido-dao",
    "ARB": "arbitrum",
    "OP": "optimism",
    "SUI": "sui",
    "APT": "aptos",
    "NEAR": "near",
    "FTM": "fantom",
    "ALGO": "algorand",
    "FLOW": "flow",
    "AXS": "axie-infinity",
    "SAND": "the-sandbox",
    "MANA": "decentraland",
}

def _symbol_base(symbol: str) -> str:
    return symbol.split("/")[0]


@rate_limit(max_concurrent=5, min_delay=0.1)
async def _http_get(url: str, params: Optional[dict] = None, source: str = "coingecko"):
    async def _do():
        async with httpx.AsyncClient(timeout=8) as client:
            r = await client.get(url, params=params or {})
            r.raise_for_status()
            return r.json()
    return await retry_async(_do, max_retries=1, base_delay=0.5, source=source)


async def _fetch_coingecko_coin(base: str) -> Optional[dict]:
    coin_id = COINGECKO_IDS.get(base)
    if not coin_id:
        return None
    try:
        from utils.coingecko import cg_get
        return await cg_get(f"/coins/{coin_id}")
    except Exception:
        return None


async def _fetch_token_unlocks(base: str) -> List[dict]:
    """Try TokenUnlocks-like endpoint; fallback to empty list."""
    try:
        data = await _http_get(f"{TOKENUNLOCKS_BASE}/api/coins/{base.lower()}/unlocks")
        if isinstance(data, list):
            return data
        return data.get("data", []) or []
    except Exception:
        return []


def _parse_unlock_pct(unlocks: List[dict]) -> tuple[Optional[float], Optional[datetime]]:
    """Sum unlocks scheduled in the next 30 days and return pct + nearest date."""
    now = datetime.now(timezone.utc)
    horizon = now + timedelta(days=30)
    total = 0.0
    nearest = None
    for u in unlocks:
        try:
            dt = datetime.fromisoformat(str(u.get("date", "")).replace("Z", "+00:00"))
        except Exception:
            continue
        if now <= dt <= horizon:
            pct = float(u.get("unlock_percent", 0) or 0)
            total += pct
            if nearest is None or dt < nearest:
                nearest = dt
    if total == 0:
        return 0.0, None
    return total, nearest


def _unavailable_tokenomics(base: str) -> dict:
    """Source indisponible : aucune valeur inventée (None = inconnu)."""
    from utils.metrics import inc_labeled
    inc_labeled("source_unavailable", {"source": "tokenomics"})
    return {
        "symbol": base,
        "next_unlock_pct": None,
        "next_unlock_date": None,
        "top10_holders_pct": None,
        "source": "unavailable",
    }


async def fetch_tokenomics(symbol: str) -> dict:
    """Fetch tokenomics data for a symbol; retourne source=unavailable si les APIs échouent.

    Uses a 30-minute cache to avoid repeated API calls for data that changes
    infrequently (token unlock schedules). A circuit breaker prevents cascading
    failures when external APIs are down.
    """
    base = _symbol_base(symbol)

    # Check cache first
    cached = _tokenomics_cache.get(base)
    if cached and (time.monotonic() - cached[0]) < _TOKENOMICS_CACHE_TTL:
        return cached[1]

    breaker = get_breaker("token_unlocks")

    try:
        # Token unlocks attempt (via circuit breaker)
        unlocks = await breaker.call(lambda: _fetch_token_unlocks(base))
        next_unlock_pct, next_unlock_date = _parse_unlock_pct(unlocks)

        if not unlocks:
            # [] = échec de la source OU aucun unlock : indistinguable → inconnu
            result = _unavailable_tokenomics(base)
        else:
            result = {
                "symbol": base,
                "next_unlock_pct": round(next_unlock_pct or 0.0, 3),
                "next_unlock_date": next_unlock_date.isoformat() if next_unlock_date else None,
                "top10_holders_pct": None,  # non fourni par les sources actuelles
                "source": "api",
            }
    except CircuitBreakerOpen:
        result = _unavailable_tokenomics(base)
    except Exception as exc:
        logger.warning("tokenomics_fetch_failed", symbol=symbol, error=str(exc))
        result = _unavailable_tokenomics(base)

    # Ne jamais mettre en cache une indisponibilité (retente au prochain appel ; le breaker protège la source)
    if result.get("source") != "unavailable":
        _tokenomics_cache[base] = (time.monotonic(), result)
    return result


@router.get("/{symbol}")
async def tokenomics_endpoint(symbol: str):
    """Endpoint: GET /tokenomics/{symbol} → unlock calendar + concentration score."""
    try:
        data = await fetch_tokenomics(symbol)
        return data
    except Exception as e:
        raise HTTPException(status_code=503, detail=f"Tokenomics unavailable: {e}") from e


def tokenomics_penalty(tokenomics: dict, signal: str) -> tuple[int, list[str], dict]:
    """
    Returns (confidence_penalty, reasons, flags).
    - upcoming unlock >20% in 30d → danger_flag, confidence should be zeroed by caller
    - top10 holders >80% → concentration flag
    """
    penalty = 0
    reasons = []
    flags = {}

    next_pct = tokenomics.get("next_unlock_pct", 0) or 0
    if next_pct > 20:
        flags["danger_flag"] = True
        reasons.append(f"Tokenomics: unlock {next_pct:.1f}% supply <30j → danger")

    top10 = tokenomics.get("top10_holders_pct", 0) or 0
    if top10 > 80:
        flags["concentration_flag"] = True
        penalty += 20
        reasons.append(f"Tokenomics: top10 holders {top10:.1f}% → concentration risk")
    elif top10 > 60:
        penalty += 10
        reasons.append(f"Tokenomics: top10 holders {top10:.1f}% → moderate concentration")

    return penalty, reasons, flags
