#!/usr/bin/env bash
# Nightly database backup (a second safety net next to your provider's automatic backups / point-in-time restore).
# Writes deploy/backups/boli-YYYYMMDD-HHMM.sql.gz and keeps the last 14 days (BACKUP_KEEP_DAYS to change).
#
# Install as a cron job on the server (runs at 03:30 IST if the server clock is IST; check with `date`):
#   crontab -e
#   30 3 * * * /home/ubuntu/boli/deploy/backup.sh >> /home/ubuntu/boli/deploy/backups/backup.log 2>&1
#
# Restore (stop the app first: docker compose -f deploy/docker-compose.yml stop app):
#   gunzip -c deploy/backups/boli-XXXX.sql.gz | docker run --rm -i postgres:16 psql "$DATABASE_URL"
# Copy the backups off the server too (e.g. rclone to an S3/R2 bucket); a backup on the same disk isn't enough.
set -euo pipefail
cd "$(dirname "$0")"

DATABASE_URL=$(grep -E '^DATABASE_URL=' production.env | tail -n 1 | cut -d= -f2- | tr -d '"'"'")
if [ -z "$DATABASE_URL" ]; then
  echo "DATABASE_URL is not set in deploy/production.env"
  exit 1
fi
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
mkdir -p backups
file="backups/boli-$(date +%Y%m%d-%H%M).sql.gz"

# pg_dump from the official image, so nothing needs installing on the server. --no-owner keeps restores portable.
docker run --rm postgres:16 pg_dump --no-owner --no-privileges "$DATABASE_URL" | gzip > "$file.tmp"
mv "$file.tmp" "$file"
echo "$(date '+%F %T') backup written: $file ($(du -h "$file" | cut -f1))"

find backups -name 'boli-*.sql.gz' -mtime +"$KEEP_DAYS" -delete
