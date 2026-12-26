-- Débloque la dédup : signaux expirés restés ACTIVE/isActive (bug tracker).
-- Colonnes réelles : execution_status (snake_case), "isActive" (camelCase).
-- 1) Aperçu en transaction READ ONLY — liste les lignes et la correction
--    proposée, puis ROLLBACK. Ne modifie rien.
\set ON_ERROR_STOP on
BEGIN READ ONLY;
SELECT id, status, execution_status, "isActive", "createdAt",
       'INVALIDATED' AS proposed_status, false AS proposed_is_active
FROM signals
WHERE "isActive" AND status IN ('ACTIVE', 'PENDING') AND execution_status = 'EXPIRED'
ORDER BY "createdAt";
SELECT count(*) AS a_corriger
FROM signals
WHERE "isActive" AND status IN ('ACTIVE', 'PENDING') AND execution_status = 'EXPIRED';
ROLLBACK;

-- 2) Correction (décommenter après vérification de l'aperçu)
-- UPDATE signals SET status = 'INVALIDATED', "isActive" = false
-- WHERE "isActive" AND status IN ('ACTIVE', 'PENDING') AND execution_status = 'EXPIRED';
