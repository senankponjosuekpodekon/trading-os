"""
WebSocket /ws/prices — prix live depuis Binance (via poll 3s)
/ws/signals — dernier scan diffusé aux clients connectés
"""
import asyncio
import json
import os
import random
import secrets
import httpx
from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from typing import Set

from utils.deriv_symbols import to_wire_symbol
from utils.deriv_client import deriv_client

from utils.logger import get_logger

router = APIRouter()
logger = get_logger(__name__)

_ENGINE_KEY = os.getenv("ENGINE_API_KEY", "")
_PRODUCTION = os.getenv("ENVIRONMENT", os.getenv("NODE_ENV", "")).strip().lower() in ("production", "prod")


async def _ws_auth(websocket: WebSocket) -> bool:
    """Vérifie X-Engine-Key dans le header avant d'accepter la connexion.

    Les clients WS ne passent pas par EngineAuthMiddleware (les upgrades sont
    exemptés) — chaque endpoint doit donc s'authentifier lui-même. En dev sans
    clé configurée on laisse passer ; en production une clé absente ferme tout.
    """
    if not _ENGINE_KEY:
        if _PRODUCTION:
            logger.error("ws_auth_no_key_production", path=websocket.url.path)
            await websocket.close(code=1008)
            return False
        return True
    # Never accept the shared engine key in the URL: proxies and access logs retain query strings.
    provided = websocket.headers.get("x-engine-key", "")
    if not provided or not secrets.compare_digest(provided, _ENGINE_KEY):
        logger.warning("ws_auth_rejected", path=websocket.url.path)
        await websocket.close(code=1008)
        return False
    return True

SYMBOLS_BINANCE = [
    "BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT",
    "AVAXUSDT", "ADAUSDT", "DOTUSDT", "LINKUSDT",
    "MATICUSDT", "ATOMUSDT", "LTCUSDT", "XRPUSDT",
    "DOGEUSDT", "TRXUSDT", "TONUSDT", "PAXGUSDT",
]

BINANCE_WS_URL = "wss://stream.binance.com:9443/ws/" + "/".join(
    f"{s.lower()}@ticker" for s in SYMBOLS_BINANCE
)

# Mapping symbole interne → ticker yfinance pour prix snapshot Forex/Commodités
YF_PRICE_SYMBOLS: dict = {
    "EUR/USD": "EURUSD=X", "GBP/USD": "GBPUSD=X", "USD/JPY": "JPY=X",
    "AUD/USD": "AUDUSD=X", "USD/CHF": "CHF=X",   "USD/CAD": "CAD=X",
    "NZD/USD": "NZDUSD=X",
    "XAU/USD": "GC=F",  "XAG/USD": "SI=F",
    "WTI/USD": "CL=F",  "BRENT/USD": "BZ=F",
}

# Mapping symbole interne → identifiant Deriv pour prix tick
DERIV_PRICE_SYMBOLS: dict = {
    "VIX10/USD": "R_10",   "VIX25/USD": "R_25",   "VIX50/USD": "R_50",
    "VIX75/USD": "R_75",   "VIX100/USD": "R_100",
    "BOOM300/USD": to_wire_symbol("BOOM300"),   "BOOM500/USD": "BOOM500",   "BOOM1000/USD": "BOOM1000",
    "CRASH300/USD": to_wire_symbol("CRASH300"), "CRASH500/USD": "CRASH500", "CRASH1000/USD": "CRASH1000",
    "JUMP10/USD": "JD10", "JUMP25/USD": "JD25", "JUMP50/USD": "JD50",
    "JUMP75/USD": "JD75", "JUMP100/USD": "JD100",
}

_price_clients:  Set[WebSocket] = set()
_signal_clients: Set[WebSocket] = set()
_pattern_clients: Set[WebSocket] = set()
_last_prices:    dict = {}
_last_signals:   list = []
_last_patterns:  list = []

# Loop asyncio principale, capturée au lifespan (main.py). Nécessaire pour
# diffuser depuis un thread worker (analyze_candles tourne dans un
# ThreadPoolExecutor → asyncio.get_running_loop() y lève RuntimeError).
_main_loop: "asyncio.AbstractEventLoop | None" = None


def set_main_loop(loop: asyncio.AbstractEventLoop) -> None:
    global _main_loop
    _main_loop = loop


def _schedule_on_main(coro) -> None:
    """Planifie une coroutine sur la loop principale depuis n'importe quel
    thread (ou directement si déjà sur la loop). Sans-op si la loop est
    indisponible — loggué au lieu d'être avalé en silence."""
    global _main_loop
    try:
        running = asyncio.get_running_loop()
    except RuntimeError:
        running = None
    if running is not None and running.is_running():
        running.create_task(coro)
        return
    loop = _main_loop
    if loop is not None and loop.is_running():
        loop.call_soon_threadsafe(lambda: loop.create_task(coro))
    else:
        logger.warning("ws_broadcast_no_loop", detail="main event loop not captured")
        coro.close()


async def broadcast(clients: Set[WebSocket], payload: dict):
    dead = set()
    msg  = json.dumps(payload)
    for ws in clients:
        try:
            await ws.send_text(msg)
        except Exception as exc:
            logger.debug("ws_broadcast_failed", error=str(exc))
            dead.add(ws)
    clients -= dead


def _fetch_yf_prices_sync() -> dict:
    """Snapshot prix Forex + Commodités via yfinance — 1 seul appel batch pour tous les tickers."""
    try:
        import yfinance as yf
        tickers = list(YF_PRICE_SYMBOLS.values())
        # Un seul appel HTTP pour tous les symboles (period=1d, interval=1m → dernier prix dispo)
        raw = yf.download(
            tickers,
            period="1d",
            interval="5m",
            progress=False,
            auto_adjust=True,
            threads=False,   # pas de threads supplémentaires
        )
        prices = {}
        reverse = {v: k for k, v in YF_PRICE_SYMBOLS.items()}
        if raw.empty:
            return prices
        close = raw["Close"] if "Close" in raw else raw
        if hasattr(close, 'columns'):
            # Multi-ticker : colonnes = tickers
            for yf_ticker, sym_internal in reverse.items():
                try:
                    col = close[yf_ticker].dropna()
                    if not col.empty:
                        prices[sym_internal] = float(col.iloc[-1])
                except Exception as exc:
                    logger.debug("yfinance_ticker_failed", ticker=yf_ticker, error=str(exc))
        else:
            # Un seul ticker
            col = close.dropna()
            if not col.empty:
                first_internal = next(iter(reverse.values()))
                prices[first_internal] = float(col.iloc[-1])
        return prices
    except Exception as exc:
        logger.debug("yfinance_prices_failed", error=str(exc))
        return {}


_deriv_tick_cache: dict = {}   # symbole interne -> dernier quote
_deriv_subs_started = False


async def _ensure_deriv_subscriptions() -> None:
    """Souscrit une fois au flux de ticks de tous les symboles Deriv sur la
    connexion partagée — les prix arrivent en push (~2s), plus de polling WS."""
    global _deriv_subs_started
    if _deriv_subs_started:
        return
    _deriv_subs_started = True
    await deriv_client.start()
    for internal, deriv_sym in DERIV_PRICE_SYMBOLS.items():
        def _cb(tick: dict, _internal=internal):
            quote = tick.get("quote")
            if quote is not None:
                _deriv_tick_cache[_internal] = float(quote)
        deriv_client.subscribe_ticks(deriv_sym, _cb)


async def _fetch_deriv_prices() -> dict:
    """Snapshot des prix Deriv — lu depuis le cache alimenté par les subscriptions."""
    await _ensure_deriv_subscriptions()
    return dict(_deriv_tick_cache)


async def binance_price_listener():
    """Flux temps réel Binance via WebSocket combined ticker stream."""
    while True:
        try:
            import websockets as _ws
            async with _ws.connect(
                BINANCE_WS_URL,
                ping_interval=20,
                ping_timeout=10,
            ) as ws:
                async for raw in ws:
                    try:
                        data = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    sym = data.get("s")
                    quote = data.get("c")
                    if sym and quote:
                        _last_prices[sym.upper()] = float(quote)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("binance_ws_error", error=str(exc))
            await asyncio.sleep(2)


async def price_broadcaster():
    """Tâche de fond : Diffuse Deriv toutes les 10s, Forex/Commodités toutes les 30s.
    Les prix Binance sont alimentés en temps réel par binance_price_listener()."""
    _yf_counter    = 0   # toutes les 10 itérations = 30s
    _deriv_counter = 0   # toutes les  3 itérations = 10s
    while True:
        try:
            prices = {}

            # --- Deriv (toutes les 10s ~ 3 cycles) ---
            _deriv_counter += 1
            if _deriv_counter >= 3:
                _deriv_counter = 0
                try:
                    deriv_prices = await asyncio.wait_for(_fetch_deriv_prices(), timeout=8.0)
                    prices.update(deriv_prices)
                except Exception as exc:
                    logger.debug("deriv_prices_fetch_failed", error=str(exc))

            # --- yfinance Forex/Commodités (toutes les 30s ~ 10 cycles) ---
            _yf_counter += 1
            if _yf_counter >= 10:
                _yf_counter = 0
                try:
                    loop = asyncio.get_event_loop()
                    yf_prices = await asyncio.wait_for(
                        loop.run_in_executor(None, _fetch_yf_prices_sync),
                        timeout=20.0
                    )
                    prices.update(yf_prices)
                except Exception as exc:
                    logger.debug("yfinance_prices_fetch_failed", error=str(exc))

            _last_prices.update(prices)
            if _price_clients:
                await broadcast(_price_clients, {"type": "prices", "data": _last_prices})
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.debug("price_broadcast_failed", error_type=type(e).__name__, error=repr(e))
        await asyncio.sleep(3 + random.uniform(0, 0.5))


def set_latest_signals(signals: list):
    """Appelé par scan.py après chaque scan pour diffuser aux clients WS."""
    global _last_signals
    _last_signals = signals
    _schedule_on_main(_broadcast_signals(signals))


async def _broadcast_signals(signals: list):
    if _signal_clients:
        await broadcast(_signal_clients, {"type": "signals", "data": signals})


def broadcast_pattern(pattern: dict):
    """Appelé par scan.py quand un pattern chartiste est détecté — diffuse à tous les clients WS connectés
    et pousse une notification SSE via l'API. Safe to call from sync context (analyze_candles)."""
    global _last_patterns
    _last_patterns.append(pattern)
    if len(_last_patterns) > 100:
        _last_patterns = _last_patterns[-100:]
    _schedule_on_main(_broadcast_patterns(pattern))
    _schedule_on_main(_notify_api_pattern(pattern))


async def _broadcast_patterns(pattern: dict):
    if _pattern_clients:
        await broadcast(_pattern_clients, {"type": "pattern_detected", "data": pattern})


async def _notify_api_pattern(pattern: dict):
    """Push pattern alert to API /api/notifications/internal/pattern (fire-and-forget)."""
    import os
    api_url = os.environ.get("API_URL", "http://api:3001")
    engine_key = os.environ.get("ENGINE_API_KEY", "")
    try:
        async with httpx.AsyncClient(timeout=3) as client:
            await client.post(
                f"{api_url}/api/notifications/internal/pattern",
                json=pattern,
                headers={"X-Engine-Key": engine_key},
            )
    except Exception:
        pass


@router.get("/prices/latest")
async def prices_latest(symbols: str = ""):
    """
    Retourne les derniers prix connus (mis à jour toutes les 3s par le broadcaster).
    ?symbols=BTCUSDT,ETHUSDT  — filtre optionnel. Sans paramètre : tous les symboles.
    """
    if not _last_prices:
        return {"prices": {}, "source": "cache_empty"}
    if symbols:
        want = {s.strip().upper() for s in symbols.split(",")}
        data = {k: v for k, v in _last_prices.items() if k in want}
    else:
        data = dict(_last_prices)
    return {"prices": data, "count": len(data), "source": "cache"}


@router.websocket("/ws/prices")
async def ws_prices(websocket: WebSocket):
    if not await _ws_auth(websocket):
        return
    await websocket.accept()
    _price_clients.add(websocket)
    if _last_prices:
        await websocket.send_text(json.dumps({"type": "prices", "data": _last_prices}))
    try:
        while True:
            await asyncio.sleep(1)
    except (WebSocketDisconnect, asyncio.CancelledError):
        pass
    finally:
        _price_clients.discard(websocket)


@router.websocket("/ws/signals")
async def ws_signals(websocket: WebSocket):
    if not await _ws_auth(websocket):
        return
    await websocket.accept()
    _signal_clients.add(websocket)
    if _last_signals:
        await websocket.send_text(json.dumps({"type": "signals", "data": _last_signals}))
    try:
        while True:
            await asyncio.sleep(1)
    except (WebSocketDisconnect, asyncio.CancelledError):
        pass
    finally:
        _signal_clients.discard(websocket)


@router.websocket("/ws/patterns")
async def ws_patterns(websocket: WebSocket):
    if not await _ws_auth(websocket):
        return
    await websocket.accept()
    _pattern_clients.add(websocket)
    if _last_patterns:
        await websocket.send_text(json.dumps({"type": "patterns", "data": _last_patterns[-20:]}))
    try:
        while True:
            await asyncio.sleep(1)
    except (WebSocketDisconnect, asyncio.CancelledError):
        pass
    finally:
        _pattern_clients.discard(websocket)
