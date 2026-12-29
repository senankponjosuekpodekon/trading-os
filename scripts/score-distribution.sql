-- LECTURE SEULE. Distribution des scores/confiances des candidats BUY/SELL (signal_logs)
-- depuis le correctif. Ajuster la date si besoin.
\echo '== 1. Histogramme de confiance (candidats du moteur) depuis 2026-12-26'
SELECT width_bucket(confidence, 0, 100, 10) * 10 - 10 AS conf_a_partir_de, signal_type, count(*) n
FROM signal_logs WHERE created_at >= '2026-12-26'
GROUP BY 1,2 ORDER BY 1,2;

\echo '== 2. Combien franchissent le seuil de persistance (conf >= 50) vs presque (40-49)'
SELECT market,
       count(*) FILTER (WHERE confidence >= 50) AS ge50,
       count(*) FILTER (WHERE confidence >= 40 AND confidence < 50) AS entre40_49,
       count(*) FILTER (WHERE confidence < 40) AS lt40,
       round(avg(confidence)::numeric,1) AS conf_moy, max(confidence) AS conf_max
FROM signal_logs WHERE created_at >= '2026-12-26' GROUP BY market ORDER BY 2 DESC;

\echo '== 3. Candidats uniques (symbole/sens/TF) par jour, pour écarter la répétition du même setup'
SELECT date_trunc('day',created_at)::date AS jour, count(*) AS logs,
       count(DISTINCT (symbol, signal_type, timeframe)) AS uniques,
       count(DISTINCT (symbol, signal_type, timeframe)) FILTER (WHERE confidence >= 50) AS uniques_ge50
FROM signal_logs WHERE created_at >= '2026-12-20' GROUP BY 1 ORDER BY 1 DESC;

\echo '== 4. Signaux persistés depuis le correctif'
SELECT date_trunc('day',"createdAt")::date AS jour, signal, count(*), round(avg(confidence)::numeric,1)
FROM signals WHERE "createdAt" >= '2026-12-20' GROUP BY 1,2 ORDER BY 1 DESC;

\echo '== 5. Conversion des setups uniques >=50 vers signals (fenêtre ±5 min autour de la 1ère occurrence)'
WITH setups AS (
  SELECT market, symbol, signal_type, timeframe,
         min(created_at) AS first_seen,
         count(*) AS logs,
         max(confidence) AS conf_max,
         bool_or(strategy_id IS NULL) AS sans_strategy_id
  FROM signal_logs
  WHERE created_at >= '2026-12-26' AND confidence >= 50
  GROUP BY market, symbol, signal_type, timeframe
), conversion AS (
  SELECT st.*, EXISTS (
    SELECT 1
    FROM signals s
    JOIN assets a ON a.id = s."assetId"
    WHERE a.symbol = st.symbol
      AND s.signal = st.signal_type
      AND s.timeframe = st.timeframe
      AND s."createdAt" BETWEEN st.first_seen - interval '5 minutes'
                            AND st.first_seen + interval '5 minutes'
  ) AS persiste
  FROM setups st
)
SELECT market,
       count(*) AS setups_ge50,
       sum(logs) AS logs_ge50,
       count(*) FILTER (WHERE persiste) AS persistes,
       count(*) FILTER (WHERE NOT persiste) AS non_persistes,
       count(*) FILTER (WHERE NOT persiste AND sans_strategy_id) AS non_persistes_sans_strategy_id,
       round(max(conf_max)::numeric,1) AS conf_max
FROM conversion
GROUP BY market
ORDER BY non_persistes DESC;

\echo '== 6. Détail des setups uniques >=50 non persistés'
WITH setups AS (
  SELECT market, symbol, signal_type, timeframe,
         min(created_at) AS first_seen,
         count(*) AS logs,
         max(confidence) AS conf_max,
         bool_or(strategy_id IS NULL) AS sans_strategy_id
  FROM signal_logs
  WHERE created_at >= '2026-12-26' AND confidence >= 50
  GROUP BY market, symbol, signal_type, timeframe
)
SELECT st.market, st.symbol, st.signal_type, st.timeframe, st.logs, st.conf_max,
       st.sans_strategy_id, st.first_seen
FROM setups st
WHERE NOT EXISTS (
  SELECT 1
  FROM signals s
  JOIN assets a ON a.id = s."assetId"
  WHERE a.symbol = st.symbol
    AND s.signal = st.signal_type
    AND s.timeframe = st.timeframe
    AND s."createdAt" BETWEEN st.first_seen - interval '5 minutes'
                          AND st.first_seen + interval '5 minutes'
)
ORDER BY st.logs DESC, st.first_seen DESC
LIMIT 30;

\echo '== 7. Signaux encore vivants susceptibles de dédupliquer les nouveaux candidats'
SELECT m.name AS market, s.signal, s.timeframe, s.status, s.execution_status,
       count(*) AS n,
       round(avg(extract(epoch FROM (now() - s."createdAt"))/3600)::numeric,1) AS age_moyen_h,
       round(max(extract(epoch FROM (now() - s."createdAt"))/3600)::numeric,1) AS age_max_h
FROM signals s
JOIN assets a ON a.id = s."assetId"
JOIN markets m ON m.id = a."marketId"
WHERE s."isActive" = true
  AND s.execution_status IN ('PENDING','ACTIVE')
GROUP BY m.name, s.signal, s.timeframe, s.status, s.execution_status
ORDER BY n DESC;

\echo '== 8. Stratégies nécessaires à la persistance'
SELECT name, "isActive", analysis_timeframe, entry_timeframe
FROM strategies
WHERE name IN ('EMA Trend + RSI', 'BRVM Value Swing')
ORDER BY name;
