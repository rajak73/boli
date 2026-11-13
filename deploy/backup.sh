#!/usr/bin/env bash
# Nightly backup, a second safety net next to your database provider's automatic backups / point-in-time restore:
#   deploy/backups/boli-YYYYMMDD-HHMM.sql.gz       the database (pg_dump)
#   deploy/backups/uploads-YYYYMMDD-HHMM.tar.gz    photos and dispute evidence, when they're kept on the server's
#                                                   disk (no S3_BUCKET in production.env)
# Keeps the last 14 days (BACKUP_KEEP_DAYS to change). Copy deploy/backups/ off the server too (e.g. rclone to an
# S3/R2 bucket): a backup on the same disk isn't enough.
#
# Install:
#   1. Run it once by hand and check it prints "backup written":   deploy/backup.sh
#   2. Then add the nightly job (03:30 server time; `date` shows the server's time zone):
#        crontab -e
#        30 3 * * * $HOME/boli/deploy/backup.sh >> $HOME/boli/deploy/backup.log 2>&1
#
# Restore: ALWAYS into a NEW, empty database, never over the live one.
#   1. Create an empty database at your provider (e.g. boli_restore) and build its URL like DATABASE_URL.
#   2. From the boli folder (add the -v part only if you use deploy/db-ca.pem):
#        gunzip -c deploy/backups/boli-XXXX.sql.gz | docker run --rm -i -v "$PWD/deploy/db-ca.pem:/app/deploy/db-ca.pem:ro" \
#          postgres:16 psql -v ON_ERROR_STOP=1 'postgres://USER:PASSWORD@HOST:5432/boli_restore?sslmode=require'
#   3. Check it (log in on a copy, or look at a few tables), then put the new URL in production.env as DATABASE_URL
#      and run deploy/deploy.sh.
#   Photos: docker run --rm -i -v boli_uploads:/u postgres:16 tar xzf - -C /u < deploy/backups/uploads-XXXX.tar.gz
set -euo pipefail
cd "$(dirname "$0")"

# The database tools' version must match your database's major version (Postgres 16 per docs/GO-LIVE.md).
PG_IMAGE="${PG_IMAGE:-postgres:16}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"

value() { grep -E "^$1=" production.env | tail -n 1 | cut -d= -f2- | sed -e "s/^'\(.*\)'\$/\1/" -e 's/^"\(.*\)"$/\1/'; }

DATABASE_URL=$(value DATABASE_URL || true)
if [ -z "$DATABASE_URL" ]; then
  echo "DATABASE_URL is not set in deploy/production.env"
  exit 1
fi
mkdir -p backups
stamp=$(date +%Y%m%d-%H%M)

# The CA file a verify-full DATABASE_URL points at (sslrootcert=/app/deploy/db-ca.pem) must exist in this container too.
ca=()
if [ -f db-ca.pem ]; then ca=(-v "$PWD/db-ca.pem:/app/deploy/db-ca.pem:ro"); fi

# pg_dump from the official image, so nothing needs installing on the server. --no-owner keeps restores portable.
db_file="backups/boli-$stamp.sql.gz"
docker run --rm ${ca[@]+"${ca[@]}"} "$PG_IMAGE" pg_dump --no-owner --no-privileges "$DATABASE_URL" | gzip > "$db_file.tmp"
mv "$db_file.tmp" "$db_file"
echo "$(date '+%F %T') backup written: $db_file ($(du -h "$db_file" | cut -f1))"

# Photos on the server's disk (the uploads volume), unless they live in S3/R2.
if [ -z "$(value S3_BUCKET || true)" ] && docker volume inspect boli_uploads >/dev/null 2>&1; then
  up_file="backups/uploads-$stamp.tar.gz"
  docker run --rm -v boli_uploads:/u:ro "$PG_IMAGE" tar czf - -C /u . > "$up_file.tmp"
  mv "$up_file.tmp" "$up_file"
  echo "$(date '+%F %T') photos written: $up_file ($(du -h "$up_file" | cut -f1))"
fi

find backups \( -name 'boli-*.sql.gz' -o -name 'uploads-*.tar.gz' \) -mtime +"$KEEP_DAYS" -delete
