"""Jeu de cotes BRVM FICTIF réservé aux tests (jamais importé par le code applicatif)."""
from typing import List

from scrapers.brvm_scraper import TOP_SYMBOLS


def sample_brvm_quotes() -> List[dict]:
    """Cotes synthétiques déterministes pour les tests unitaires."""
    import random
    random.seed(42)
    mock = []
    prices = {
        "ONTBF": 2150, "SGBC": 8500, "BOABF": 6200, "ETIT": 24, "SIVC": 755,
        "PALC": 7200, "SOGC": 1050, "SNTS": 28500, "CIEC": 680, "NSBC": 3200,
        "ORGT": 9100, "BICC": 29000, "CBIBF": 3700, "ABJC": 3180, "STAC": 11500,
    }
    names = {
        "ONTBF": "ONATEL Burkina Faso", "SGBC": "Société Générale BF",
        "BOABF": "Bank of Africa BF", "ETIT": "Ecobank Transnational",
        "SIVC": "SICOGI", "PALC": "Palm CI", "SOGC": "SOGB",
        "SNTS": "Sonatel", "CIEC": "CIE", "NSBC": "NSIA Banque CI",
        "ORGT": "Orange CI", "BICC": "BICI CI", "CBIBF": "Coris Bank",
        "ABJC": "Servair Abidjan", "STAC": "SOLIBRA",
    }
    for sym in TOP_SYMBOLS:
        p = prices.get(sym, 1000)
        chg_pct = round(random.uniform(-3.5, 4.5), 2)
        mock.append({
            "symbol":     sym,
            "name":       names.get(sym, sym),
            "price":      p,
            "change":     round(p * chg_pct / 100, 0),
            "change_pct": chg_pct,
            "volume":     random.randint(100, 50000),
            "market":     "BRVM",
            "currency":   "XOF",
        })
    return mock




def sample_random_walk_candles(count: int = 100, base: float = 100.0, vol: float = 0.5) -> list:
    """Bougies [t,o,h,l,c] synthétiques déterministes — TESTS UNIQUEMENT."""
    import numpy as np
    rng = np.random.default_rng(42)
    candles, t = [], 1_700_000_000
    for i in range(count):
        change = rng.normal(0, vol)
        o, c = base, base + change
        h = max(o, c) + abs(rng.normal(0, vol * 0.25))
        l = min(o, c) - abs(rng.normal(0, vol * 0.25))
        candles.append([t + i * 60, o, h, l, c])
        base = c
    return candles
