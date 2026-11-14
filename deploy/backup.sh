#!/usr/bin/env bash
# Nightly backup, a second safety net next to your database provider's automatic backups / point-in-time restore:
#   deploy/backups/boli-YYYYMMDD-HHMM.sql.gz       the database (pg_dump of the app's schema), the last 14 days
#   deploy/backups/uploads-YYYYMMDD-HHMM.tar.gz    photos and dispute evidence, when they're kept on the server's
#                                                   disk (no S3_BUCKET in production.env): only the newest archive
#                                                   is kept (photos are never changed, so it holds all older ones)
# BACKUP_KEEP_DAYS changes the 14 days. Copy deploy/backups/ off the server too (e.g. rclone to an S3/R2 bucket): a
# backup on the same disk isn't enough.
#
# Install:
#   1. Run it once by hand and check it prints "backup written":   deploy/backup.sh
#   2. Then add the nightly job (03:30 server time; `date` shows the server's time zone):
#        crontab -e
#        30 3 * * * $HOME/boli/deploy/backup.sh >> $HOME/boli/deploy/backup.log 2>&1
#
# Restore: ALWAYS into a NEW, empty database, never over the live one.
#   1. Create an empty database at your provider (e.g. boli_restore) and build its URL like DATABASE_URL.
#   2. From the boli folder, with the postgres image of your database's major version (16 or 17):
#        gunzip -c deploy/backups/boli-XXXX.sql.gz | docker run --rm -i postgres:16 \
#          psql -v ON_ERROR_STOP=1 'postgres://USER:PASSWORD@HOST:5432/boli_restore?sslmode=require'
#      (A URL with sslrootcert=/app/deploy/db-ca.pem also needs, right after "-i":
#        --mount type=bind,src="$PWD/deploy/db-ca.pem",dst=/app/deploy/db-ca.pem,readonly )
#   3. Check it (log in on a copy, or look at a few tables), then put the new URL in production.env as DATABASE_URL
#      and run deploy/deploy.sh.
#   Photos: docker run --rm -i -v boli_uploads:/u postgres:16 tar xzf - -C /u < deploy/backups/uploads-XXXX.tar.gz
set -euo pipefail
cd "$(dirname "$0")"

KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"

value() { grep -E "^$1=" production.env | tail -n 1 | cut -d= -f2- | sed -e "s/^'\(.*\)'\$/\1/" -e 's/^"\(.*\)"$/\1/'; }

DATABASE_URL=$(value DATABASE_URL || true)
if [ -z "$DATABASE_URL" ]; then
  echo "DATABASE_URL is not set in deploy/production.env"
  exit 1
fi
mkdir -p backups
stamp=$(date +%Y%m%d-%H%M)

# Clean up first, so a run that fails later (a full disk, a network error) can't stop the pruning for good.
rm -f backups/*.tmp
find backups -name 'boli-*.sql.gz' -mtime +"$KEEP_DAYS" -delete

# The CA file a verify-full DATABASE_URL points at (sslrootcert=/app/deploy/db-ca.pem) must exist in this container too.
ca=()
if [ -f db-ca.pem ]; then ca=(-v "$PWD/db-ca.pem:/app/deploy/db-ca.pem:ro"); fi

# pg_dump refuses a server with a newer major version (Supabase runs Postgres 17, RDS what you picked), and a newer
# pg_dump writes settings an older server rejects on restore: use the database's own major version (PG_IMAGE overrides).
if [ -z "${PG_IMAGE:-}" ]; then
  major=$(docker run --rm ${ca[@]+"${ca[@]}"} postgres:16 psql -XtAc 'SHOW server_version_num' "$DATABASE_URL" | cut -c1-2)
  PG_IMAGE="postgres:${major}"
fi

# pg_dump from the official image, so nothing needs installing on the server. Only the app's schema (public): a provider's
# own schemas (Supabase's auth, storage, ...) would break a restore into a new database. --no-owner keeps restores portable.
db_file="backups/boli-$stamp.sql.gz"
docker run --rm ${ca[@]+"${ca[@]}"} "$PG_IMAGE" pg_dump --no-owner --no-privileges --schema=public "$DATABASE_URL" \
  | sed -e '/^CREATE SCHEMA public;$/d' -e '/^COMMENT ON SCHEMA public IS /d' | gzip > "$db_file.tmp"
mv "$db_file.tmp" "$db_file"
echo "$(date '+%F %T') backup written: $db_file ($(du -h "$db_file" | cut -f1), $PG_IMAGE)"

# Photos on the server's disk (the uploads volume), unless they live in S3/R2.
if [ -z "$(value S3_BUCKET || true)" ] && docker volume inspect boli_uploads >/dev/null 2>&1; then
  up_file="backups/uploads-$stamp.tar.gz"
  # tar exits 1 when a file changed while it was read (a photo being uploaded): the archive is still good.
  docker run --rm -v boli_uploads:/u:ro "$PG_IMAGE" sh -c 'tar czf - -C /u .; [ $? -le 1 ]' > "$up_file.tmp"
  mv "$up_file.tmp" "$up_file"
  # Photos are never edited or deleted, so the newest archive holds every older one: keep just that.
  find backups -name 'uploads-*.tar.gz' ! -name "uploads-$stamp.tar.gz" -delete
  echo "$(date '+%F %T') photos written: $up_file ($(du -h "$up_file" | cut -f1))"
fi
