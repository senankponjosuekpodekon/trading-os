import numpy as np
from ml.signal_scorer import fit_logistic


def test_chronological_validation_uses_most_recent_rows():
    rng = np.random.default_rng(0)
    n = 100
    X = rng.normal(size=(n, 3))
    # Régime qui change à la fin : les 20 dernières lignes ont une relation inversée
    y = (X[:, 0] > 0).astype(float)
    y[80:] = 1 - y[80:]
    chrono = fit_logistic(X, y, chronological=True)
    shuffled = fit_logistic(X, y, chronological=False)
    # Hors-échantillon temporel : la dérive de régime est visible (val_accuracy basse)
    assert chrono["val_accuracy"] < 0.4
    assert chrono["val_accuracy"] < shuffled["val_accuracy"]
