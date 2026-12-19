"""Garde-fou : aucune donnée fabriquée dans le code applicatif.

Politique produit : une source indisponible => `source: "unavailable"` / None,
jamais une valeur inventée (surtout dans un chemin de décision). Les jeux de
données fictifs vivent uniquement dans tests/fixtures.
"""
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
APP_DIRS = ["routers", "scrapers", "risk", "ml", "agents", "services"]
SELF = Path(__file__).resolve()

# def _mock_xxx / mock_quotes / source: "mock" / provider "mock" / *_MOCK tables
PATTERNS = [
    re.compile(r"\bdef\s+_?mock_\w+"),
    re.compile(r"\b_?[A-Z_]*MOCK[A-Z_]*\s*="),
    re.compile(r"""["']source["']\s*:\s*["']mock["']"""),
    re.compile(r"""\bsource\s*=\s*["']mock["']"""),
    re.compile(r"""\bprovider\s*(?:==|=|!=)\s*["']mock["']"""),
    re.compile(r"\bimport\s+.*\b_mock_\w+"),
    re.compile(r"\b_mock_\w+\("),
]


def _python_files():
    for d in APP_DIRS:
        base = ROOT / d
        if base.exists():
            yield from base.rglob("*.py")


def test_no_mock_data_in_application_code():
    offenders = []
    for f in _python_files():
        for i, line in enumerate(f.read_text(encoding="utf-8").splitlines(), 1):
            code = line.split("#", 1)[0]
            if any(p.search(code) for p in PATTERNS):
                offenders.append(f"{f.relative_to(ROOT)}:{i}: {line.strip()}")
    assert not offenders, "Données mock interdites dans le code applicatif:\n" + "\n".join(offenders)


def test_fixtures_are_not_imported_by_application_code():
    offenders = []
    for f in _python_files():
        if "tests.fixtures" in f.read_text(encoding="utf-8"):
            offenders.append(str(f.relative_to(ROOT)))
    assert not offenders, f"Fixtures de test importées hors tests: {offenders}"
