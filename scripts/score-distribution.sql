-- LECTURE SEULE. Distribution des scores/confiances des candidats BUY/SELL (signal_logs)
-- depuis le correctif. Ajuster la date si besoin.
\echo '== 1. Histogramme de confiance (candidats du moteur) depuis 2026-12-26'
SELECT width_bucket(confidence, 0, 100, 10) * 10 - 10 AS conf_a_partir_de, signal_type, count(*) n
FROM signal_logs WHERE "createdAt" >= '2026-12-26'
GROUP BY 1,2 ORDER BY 1,2;

\echo '== 2. Combien franchissent le seuil de persistance (conf >= 50) vs presque (40-49)'
SELECT market,
       count(*) FILTER (WHERE confidence >= 50) AS ge50,
       count(*) FILTER (WHERE confidence >= 40 AND confidence < 50) AS entre40_49,
       count(*) FILTER (WHERE confidence < 40) AS lt40,
       round(avg(confidence)::numeric,1) AS conf_moy, max(confidence) AS conf_max
FROM signal_logs WHERE "createdAt" >= '2026-12-26' GROUP BY market ORDER BY 2 DESC;

\echo '== 3. Candidats uniques (symbole/sens/TF) par jour, pour écarter la répétition du même setup'
SELECT date_trunc('day',"createdAt")::date AS jour, count(*) AS logs,
       count(DISTINCT (symbol, signal_type, timeframe)) AS uniques,
       count(DISTINCT (symbol, signal_type, timeframe)) FILTER (WHERE confidence >= 50) AS uniques_ge50
FROM signal_logs WHERE "createdAt" >= '2026-12-20' GROUP BY 1 ORDER BY 1 DESC;

\echo '== 4. Signaux persistés depuis le correctif'
SELECT date_trunc('day',"createdAt")::date AS jour, signal, count(*), round(avg(confidence)::numeric,1)
FROM signals WHERE "createdAt" >= '2026-12-20' GROUP BY 1,2 ORDER BY 1 DESC;
