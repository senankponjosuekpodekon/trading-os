#!/usr/bin/env bash
set -euo pipefail

# Backs up the Postgres database running in the "postgres" container.
# Defaults match the current VPS deployment (container "postgres",
# user "root", db "app"). Override via env vars if the deployment
# switches to docker-compose.prod.yml naming/credentials.
CONTAINER="${POSTGRES_CONTAINER:-postgres}"
DB_USER="${POSTGRES_USER:-root}"
DB_NAME="${POSTGRES_DB:-app}"
BACKUP_DIR="${BACKUP_DIR:-/opt/backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-7}"

mkdir -p "$BACKUP_DIR"

TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
OUT_FILE="${BACKUP_DIR}/trading-os-${TIMESTAMP}.sql.gz"
TMP_FILE="${OUT_FILE}.tmp"

echo "$(date -Iseconds) Starting backup: container=${CONTAINER} user=${DB_USER} db=${DB_NAME}"

# rag_documents est exclu : son type "vector" (pgvector) n'est pas dumpable
# sur ce Postgres (extension absente → pg_dump échouait silencieusement
# depuis le 26/09). On exporte le contenu utile en CSV à part.
if ! docker exec "$CONTAINER" pg_dump -U "$DB_USER" -d "$DB_NAME" --exclude-table=rag_documents | gzip > "$TMP_FILE"; then
  echo "$(date -Iseconds) ERROR: pg_dump failed" >&2
  rm -f "$TMP_FILE"
  exit 1
fi

docker exec "$CONTAINER" psql -U "$DB_USER" -d "$DB_NAME" \
  -c "COPY (SELECT id, category, title, content, metadata, created_at FROM rag_documents) TO STDOUT CSV HEADER" \
  | gzip > "${OUT_FILE%.sql.gz}.rag_documents.csv.gz" \
  || echo "$(date -Iseconds) WARNING: rag_documents CSV export failed" >&2

if [ ! -s "$TMP_FILE" ]; then
  echo "$(date -Iseconds) ERROR: backup file is empty, aborting" >&2
  rm -f "$TMP_FILE"
  exit 1
fi

mv "$TMP_FILE" "$OUT_FILE"

# Chiffrement optionnel (clé publique GPG) : BACKUP_GPG_RECIPIENT=<id> — le
# fichier clair est supprimé uniquement si le chiffrement réussit.
if [ -n "${BACKUP_GPG_RECIPIENT:-}" ]; then
  gpg --batch --yes --trust-model always -r "$BACKUP_GPG_RECIPIENT" -o "${OUT_FILE}.gpg" -e "$OUT_FILE" \
    && rm -f "$OUT_FILE" && OUT_FILE="${OUT_FILE}.gpg" \
    || { echo "$(date -Iseconds) ERROR: GPG encryption failed" >&2; exit 1; }
fi

# Copie hors serveur optionnelle : BACKUP_OFFSITE_TARGET=user@host:/path (rsync/ssh)
if [ -n "${BACKUP_OFFSITE_TARGET:-}" ]; then
  rsync -a "$OUT_FILE" "$BACKUP_OFFSITE_TARGET" \
    || { echo "$(date -Iseconds) ERROR: offsite copy failed" >&2; exit 1; }
fi
echo "$(date -Iseconds) Backup OK: ${OUT_FILE} ($(du -h "$OUT_FILE" | cut -f1))"

find "$BACKUP_DIR" -type f \( -name 'trading-os-*.sql.gz' -o -name 'trading-os-*.sql.gz.gpg' \) -mtime "+${RETENTION_DAYS}" -delete
echo "$(date -Iseconds) Retention cleanup done (older than ${RETENTION_DAYS}d removed)"
