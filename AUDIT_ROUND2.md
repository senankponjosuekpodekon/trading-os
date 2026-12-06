# Audit post-corrections — Trading OS (round 2, 06/12/2026)

Portée : re-vérification complète du pipeline d'exécution après les correctifs du round 1 + les 4 chantiers d'industrialisation (idempotence, cap journalier, kill-switch, backtest). Commits audités : jusqu'à `ccee839` (branche `devin/fix-trading-audit`, PR #1).

## Verdict

**Progrès majeurs validés.** Les P0 structurels du round 1 (rotation refresh, sizing notionnel, gates fail-open, WebSocket auth, leak ML) sont corrigés et testés. Le P1 de réconciliation du ledger est **corrigé** (commit `7787621`). Reste bloquant live : rotation des secrets + validation paper/shadow.

---

## Ce qui est vérifié correct (round 1 + chantiers)

- **Idempotence broker/DB** — `execution_attempts` : clé dérivée `signal:<portfolioId>:<signalId>` ou explicite ; create-before-order = verrou distribué anti-double-fill ; replay FILLED retourné sans re-exécution ; ownership vérifié (`connectionId`) avant replay → pas de fuite cross-user ; unicité `broker_order_id` supprimée (collisions inter-brokers).
- **Cap journalier durable** — compté sur `execution_attempts` FILLED par connexion/jour UTC : survit aux restarts et instances multiples. Verrou advisory `pg_try_advisory_lock(20261128)` correct.
- **Kill-switch persistant** — stocké `system_settings` (hors RLS, lisible par le cron), fail-closed sur erreur de lecture, revérifié **avant chaque ordre** (pas après), merge jsonb atomique (`value || patch`) → pas de réécriture d'état périmé, reprise exige `disabled=false` explicite. Endpoints admin GET/PATCH `/system/kill-switch` avec RolesGuard.
- **Backtest institutionnel** — validation colonnes/paramètres, fills au stop_price, gaps overnight exécutés à l'open (jamais au stop théorique), slippage directionnel, spread paramétrable, fees sans double-comptage, equity composée, expectancy/exposition/max-série-de-pertes, `walk_forward()` en fenêtres chronologiques disjointes.
- **Auth** — rotation refresh atomique avec fallback mock, version tokens, WS auth header-only.
- **Sizing MT5** — risque % equity, prix exécutable adverse (ask/bid), floor volume_step, rejet min/max jamais clamp, stops_level respecté, réconciliation post-timeout via deals magic.

## P1 — à corriger avant exploitation

1. **Réconciliation `execution_attempts` absente.**
   Cas concret : timeout/5xx après un fill broker réel → tentative marquée `UNKNOWN` ; tout retry lève `ORDER_ALREADY_IN_PROGRESS_OR_UNKNOWN` **pour toujours** — le signal est bloqué à vie alors que la position existe ou non chez le broker. Pire : si l'update FILLED échoue (coupure DB après fill broker), la ligne reste `PENDING` avec le même blocage. **CORRIGÉ** dans `7787621` : `ExecutionReconciliationScheduler` (cron 2 min, advisory lock) tranche les tentatives `PENDING`/`UNKNOWN` de plus de 5 min via `/history/deals` — fill trouvé → FILLED + position recréée si absente ; sans trace après 30 min → FAILED, ce qui débloque le retry. Le ledger stocke désormais symbol/side/quantity pour permettre cette réconciliation.

2. **Position/audit non transactionnels avec le fill.**
   `createPositionFromOrder` et `auditLog` sont hors transaction et après le fill broker : une exception entre les deux laisse un ordre broker sans position DB (suivi trailing/SL perdu). Mitigation : même worker de réconciliation — créer la position à partir du deal broker si absente.

## P2 — durcissement recommandé

3. **Replay cross-connexion même utilisateur** : le contrôle d'ownership compare `connectionId` mais pas `portfolioId` — un utilisateur multi-connexions peut rejouer un résultat sur une autre connexion (impact faible, même propriétaire).
4. **`result` JSON du ledger non schématisé** : replay retourne la forme stockée sans validation de version ; un changement de schéma de `response` casse silencieusement les clients du replay.
5. **Kill-switch par portée** : actuellement global seulement ; un arrêt par connexion/symbole serait utile en incident partiel (champ `scope` dans le JSON, coût faible).
6. **Backtest** : l'ambiguïté intrabar (high/low même bougie touchant SL et TP) reste résolue conservativement côté stop seulement ; documenter ou ajouter mode pessimiste/optimiste paramétrable. Sharpe annualisé suppose des returns journaliers — à paramétrer par timeframe.

## Actions manuelles inchangées (hors code)

- **Rotation des secrets compromis** : clé privée Solana, clés Binance, tokens MT5 bridge, cookie session — tous présents en clair dans `.env` partagé. **Bloquant live.**
- **Validation paper/shadow** 2-4 semaines avant tout réel.
- Mettre à jour `MACRO_EVENTS_UTC` mensuellement (sinon veto macro inerte).
