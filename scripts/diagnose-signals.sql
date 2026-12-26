-- Diagnostic "plus de signaux" — LECTURE SEULE. Lancer sur la base prod :
--   psql "$DATABASE_URL" -f scripts/diagnose-signals.sql
-- Lire de haut en bas : l'endroit où les chiffres tombent à zéro indique la couche en cause.

\echo '== 1. MOTEUR : signaux BUY/SELL générés (signal_logs = tout ce que le moteur a émis, même <50) par jour'
SELECT date_trunc('day', created_at)::date AS jour, signal_type, count(*) AS n
FROM signal_logs WHERE created_at > now() - interval '35 days'
GROUP BY 1,2 ORDER BY 1 DESC, 2;

\echo '== 2. PERSISTANCE : signaux enregistrés (confiance >= 50) par jour'
SELECT date_trunc('day', "createdAt")::date AS jour, signal, count(*) AS n,
       round(avg(confidence)::numeric,1) AS conf_moy
FROM signals WHERE "createdAt" > now() - interval '35 days'
GROUP BY 1,2 ORDER BY 1 DESC, 2;

\echo '== 3. Dernier signal généré / enregistré'
SELECT (SELECT max(created_at) FROM signal_logs) AS dernier_log_moteur,
       (SELECT max("createdAt") FROM signals)    AS dernier_signal_enregistre;

\echo '== 4. DEDUP : signaux restés ACTIVE/PENDING anciens (ils bloquent les nouveaux du même actif/sens/TF)'
SELECT a.symbol, s.signal, s.timeframe, s.status, s.execution_status, s."createdAt", s."expiresAt"
FROM signals s JOIN assets a ON a.id = s."assetId"
WHERE s."isActive" AND s.status IN ('ACTIVE','PENDING') AND s."createdAt" < now() - interval '2 days'
ORDER BY s."createdAt" LIMIT 50;

\echo '== 5. Répartition par marché sur les 7 derniers jours vs 7 jours précédents (quel marché s''est tu ?)'
SELECT coalesce(market,'?') AS marche,
  count(*) FILTER (WHERE created_at > now() - interval '7 days')  AS derniers_7j,
  count(*) FILTER (WHERE created_at <= now() - interval '7 days' AND created_at > now() - interval '14 days') AS jours7_precedents
FROM signal_logs WHERE created_at > now() - interval '14 days' GROUP BY 1 ORDER BY 2 DESC;

\echo '== 6. Actifs et stratégies actifs (si 0 => rien n''est scanné)'
SELECT (SELECT count(*) FROM assets WHERE "isActive") AS actifs_actifs,
       (SELECT count(*) FROM strategies WHERE "isActive") AS strategies_actives;

\echo '== 7. Auto-exec : tentatives par statut sur 21 jours'
SELECT status, count(*) FROM execution_attempts
WHERE created_at > now() - interval '21 days' GROUP BY 1 ORDER BY 2 DESC;

\echo '== 8. SYMETRIE : performance mesurée par sens et par marché (signal_logs résolus, 90 jours)'
\echo '   (compare BUY et SELL : nombre, taux de gain, PnL réalisé moyen)'
SELECT coalesce(market,'?') AS marche, signal_type,
       count(*) FILTER (WHERE outcome::text IN ('WIN_TP1','WIN_TP2','LOSS_SL'))      AS resolus,
       round(100.0 * count(*) FILTER (WHERE outcome::text IN ('WIN_TP1','WIN_TP2'))
             / nullif(count(*) FILTER (WHERE outcome::text IN ('WIN_TP1','WIN_TP2','LOSS_SL')),0), 1) AS pct_gain,
       round(avg(realized_pnl_pct)::numeric, 3)                                      AS pnl_moyen_pct
FROM signal_logs WHERE created_at > now() - interval '90 days'
GROUP BY 1,2 ORDER BY 1,2;

\echo '== 9. Instruments non shortables (un SELL y est rejeté comme ouverture)'
SELECT venue, shortable, count(*) FROM instrument_profile GROUP BY 1,2 ORDER BY 1,2;
