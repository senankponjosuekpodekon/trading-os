-- Débloque la dédup : signaux expirés restés ACTIVE/isActive (bug tracker).
-- 1) Aperçu
SELECT count(*) AS a_corriger FROM signals
WHERE "isActive" AND status IN ('ACTIVE','PENDING') AND "executionStatus" = 'EXPIRED';
-- 2) Correction (décommenter après vérification)
-- UPDATE signals SET status = 'INVALIDATED', "isActive" = false
-- WHERE "isActive" AND status IN ('ACTIVE','PENDING') AND "executionStatus" = 'EXPIRED';
