# Sources de données gratuites — plan de fiabilité

Principe : une couche sans source = `unavailable` (0 point, drapeau « non vérifié »). Jamais de valeur inventée.
Les quotas gratuits changent : vérifier la page officielle avant de s'appuyer dessus.

| Couche | Source principale (gratuite) | Secours | Clé ? | Remarque |
|---|---|---|---|---|
| Prix/OHLC forex, métaux, indices, synthétiques (V75…) | **Bridge MT5 Deriv** (mêmes prix que l'exécution) | yfinance, Twelve Data | non (Twelve Data : clé gratuite) | Meilleure cohérence signal/exécution : analyser sur le flux du broker qui exécute. |
| Prix/OHLC crypto | Binance public | Bybit / OKX / Kraken / Coinbase publics | non | Binance peut refuser certaines IP de VPS : prévoir un secours automatique. |
| Funding, OI, liquidations crypto | API publiques Binance / Bybit / OKX | Coinalyze (clé gratuite) | optionnelle | Coinglass n'a plus de palier gratuit. |
| Calendrier macro | Flux calendrier économique déjà utilisé (`news_filter`) | saisie `MACRO_EVENTS_UTC` | non | À surveiller : source qui tombe = veto macro absent. |
| DXY | Calcul maison depuis EURUSD, USDJPY, GBPUSD, USDCAD, USDSEK, USDCHF (poids ICE) via MT5/yfinance | cache dernière vraie valeur | non | Supprime la dépendance à un fournisseur DXY. |
| On-chain | DefiLlama, GeckoTerminal | Etherscan (clé gratuite), Blockchair | optionnelle | OK pour TVL/volumes ; pas de « smart money » gratuit fiable. |
| Sentiment social | Reddit public, Alternative.me Fear & Greed | — | non | LunarCrush : palier gratuit limité ; ne pas en dépendre. |
| Tokenomics / unlocks | aucune source gratuite fiable identifiée | — | — | Rester sur « inconnu » plutôt que deviner. |
| LLM (explications) | Ollama local sur le VPS | Groq / Gemini (paliers gratuits) | selon | Sans LLM : message « indisponible », les signaux ne dépendent pas du LLM. |

## Règles d'ingénierie
1. Chaque fetcher : timeout court, 1 secours, puis `unavailable`. Pas de cache silencieux sans âge affiché.
2. Mesurer le taux `unavailable` par source (métrique + alerte) : une source morte doit se voir en minutes, pas en semaines.
3. Un signal calculé avec ≥2 couches manquantes est marqué « non vérifié » et pénalisé (déjà en place dans la porte de qualité).
