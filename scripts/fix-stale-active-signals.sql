-- Réparation des statuts incohérents dans `signals` (restes des bugs tracker
-- corrigés dans le code : expiration sans INVALIDATED, CLOSED+ACTIVE,
-- outcomes terminaux sans isActive=false).
--
-- Colonnes réelles : execution_status (snake_case), "isActive" (camelCase).
--
-- Ce script est un APERÇU : transaction READ ONLY + ROLLBACK.
-- Les UPDATE à appliquer après validation sont listés tout en bas,
-- entièrement commentés.
\set ON_ERROR_STOP on
BEGIN READ ONLY;

-- 0) Inventaire complet des combinaisons (référence)
SELECT status, execution_status, "isActive", count(*)
FROM signals GROUP BY 1,2,3 ORDER BY 4 DESC;

-- A) status ACTIVE/PENDING mais exécution EXPIRED → INVALIDATED + isActive=false
SELECT 'A' AS lot, id, status, execution_status, "isActive", "createdAt",
       'INVALIDATED' AS proposed_status, false AS proposed_is_active
FROM signals
WHERE "isActive" AND status IN ('ACTIVE', 'PENDING') AND execution_status = 'EXPIRED'
ORDER BY "createdAt";

-- B) status CLOSED mais exécution encore ACTIVE → status=ACTIVE (le tracker
--    corrigé referait ce calcul seul au prochain passage; l'UPDATE l'anticipe)
SELECT 'B' AS lot, id, status, execution_status, "isActive", "createdAt",
       'ACTIVE' AS proposed_status, true AS proposed_is_active
FROM signals
WHERE "isActive" AND status = 'CLOSED' AND execution_status = 'ACTIVE'
ORDER BY "createdAt";

-- C) Outcome terminal mais isActive encore true → isActive=false
--    (CLOSED_WIN / CLOSED_LOSS / CLOSED_BREAKEVEN, et INVALIDATED/EXPIRED)
SELECT 'C' AS lot, id, status, execution_status, "isActive", "createdAt",
       status AS proposed_status, false AS proposed_is_active
FROM signals
WHERE "isActive" AND (
       execution_status IN ('CLOSED_WIN', 'CLOSED_LOSS', 'CLOSED_BREAKEVEN')
    OR (status = 'INVALIDATED' AND execution_status = 'EXPIRED'))
ORDER BY "createdAt";

-- D) Exécution EXPIRED, déjà isActive=false, mais status non INVALIDATED
--    (cosmétique — aligne le statut visible)
SELECT 'D' AS lot, id, status, execution_status, "isActive", "createdAt",
       'INVALIDATED' AS proposed_status, false AS proposed_is_active
FROM signals
WHERE NOT "isActive" AND status IN ('ACTIVE', 'PENDING', 'CLOSED')
  AND execution_status = 'EXPIRED'
ORDER BY "createdAt";

-- Compteurs par lot
SELECT 'A' AS lot, count(*) FROM signals
WHERE "isActive" AND status IN ('ACTIVE', 'PENDING') AND execution_status = 'EXPIRED'
UNION ALL
SELECT 'B', count(*) FROM signals
WHERE "isActive" AND status = 'CLOSED' AND execution_status = 'ACTIVE'
UNION ALL
SELECT 'C', count(*) FROM signals
WHERE "isActive" AND (
       execution_status IN ('CLOSED_WIN', 'CLOSED_LOSS', 'CLOSED_BREAKEVEN')
    OR (status = 'INVALIDATED' AND execution_status = 'EXPIRED'))
UNION ALL
SELECT 'D', count(*) FROM signals
WHERE NOT "isActive" AND status IN ('ACTIVE', 'PENDING', 'CLOSED')
  AND execution_status = 'EXPIRED';

ROLLBACK;

-- ═══════════════════════════════════════════════════════════════════════
-- CORRECTIONS (décommenter uniquement après validation de l'aperçu)
-- ═══════════════════════════════════════════════════════════════════════
-- A) Signaux expirés encore présentés actifs :
-- UPDATE signals SET status = 'INVALIDATED', "isActive" = false
-- WHERE "isActive" AND status IN ('ACTIVE', 'PENDING') AND execution_status = 'EXPIRED';
--
-- B) Exécution encore active mais statut CLOSED prématuré :
-- UPDATE signals SET status = 'ACTIVE'
-- WHERE "isActive" AND status = 'CLOSED' AND execution_status = 'ACTIVE';
--
-- C) Outcomes terminaux encore marqués actifs :
-- UPDATE signals SET "isActive" = false
-- WHERE "isActive" AND (
--        execution_status IN ('CLOSED_WIN', 'CLOSED_LOSS', 'CLOSED_BREAKEVEN')
--     OR (status = 'INVALIDATED' AND execution_status = 'EXPIRED'));
--
-- D) Alignement cosmétique des expirés déjà inactifs :
-- UPDATE signals SET status = 'INVALIDATED'
-- WHERE NOT "isActive" AND status IN ('ACTIVE', 'PENDING', 'CLOSED')
--   AND execution_status = 'EXPIRED';
