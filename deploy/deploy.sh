#!/usr/bin/env bash
# Build Boli, check the settings, (re)start it and verify the live site. Run it on the server:
#   deploy/deploy.sh                    first deploy and every update
#   deploy/deploy.sh --force            deploy even while a show is live (its current lot is paused and bids released)
#   deploy/deploy.sh --skip-preflight   skip the settings check (not recommended)
# Guide: docs/GO-LIVE.md
set -euo pipefail
cd "$(dirname "$0")"

force=0
preflight=1
for arg in "$@"; do
  case "$arg" in
    --force) force=1 ;;
    --skip-preflight) preflight=0 ;;
    *) echo "Unknown option: $arg"; exit 2 ;;
  esac
done

NODE_IMAGE=node:22-bookworm-slim
SCRIPTS_DIR="$(cd .. && pwd)/scripts"

if [ ! -f production.env ]; then
  echo "Missing deploy/production.env."
  echo "  cp deploy/production.env.example deploy/production.env   then fill it in (docs/GO-LIVE.md step 2)."
  exit 1
fi

PUBLIC_URL=$(grep -E '^PUBLIC_URL=' production.env | tail -n 1 | cut -d= -f2- | tr -d '[:space:]"'"'")
if [[ ! "$PUBLIC_URL" =~ ^https://[^/]+$ ]]; then
  echo "PUBLIC_URL in deploy/production.env must look like https://yourdomain.in (got: '${PUBLIC_URL}')."
  exit 1
fi
export DOMAIN="${PUBLIC_URL#https://}"
if [[ "$DOMAIN" == www.* ]]; then
  echo "PUBLIC_URL should be the bare domain (https://${DOMAIN#www.}): www.${DOMAIN#www.} then redirects to it automatically."
  exit 1
fi
# Docker Compose reads deploy/.env for every command (logs, ps, exec, run), so the domain is set in one place only.
printf '# Written by deploy.sh from PUBLIC_URL in production.env; Docker Compose reads it. Edit production.env instead.\nDOMAIN=%s\n' "$DOMAIN" > .env

# Caddy also serves www.<domain> (a redirect), and needs a DNS record for it to get its certificate.
if command -v getent >/dev/null && ! getent hosts "www.$DOMAIN" >/dev/null; then
  echo "Note: www.$DOMAIN has no DNS record yet. Add an A record for it (same IP) so it can redirect to $DOMAIN;"
  echo "      until then Caddy logs certificate errors for www (the main site is not affected)."
fi

# Docker Compose cuts an unquoted value at " #" (it reads the rest as a comment): "Door #4" would become "Door".
unquoted_hash=$(grep -nE "^[A-Z0-9_]+=[^'\"].* #" production.env || true)
if [ -n "$unquoted_hash" ]; then
  echo "These lines in deploy/production.env have \" #\" in an unquoted value, which Docker would cut off there:"
  echo "$unquoted_hash" | sed 's/^/  line /'
  echo "Put the value in single quotes, e.g. COMPANY_ADDRESS='2nd Floor, #12, 1st Main Road, Bengaluru 560034'."
  exit 1
fi

# Don't cut a running auction short by accident: checked now (fail fast) and again right before the restart.
live_shows() {
  docker run --rm "$NODE_IMAGE" node -e "
    fetch('${PUBLIC_URL}/api/home', { signal: AbortSignal.timeout(8000) })
      .then((r) => (r.ok ? r.json() : { live: [] }))
      .then((j) => console.log(Array.isArray(j.live) ? j.live.length : 0), () => console.log(0));
  " 2>/dev/null || echo 0
}
guard_live_shows() {
  [ "$force" = 1 ] && return 0
  local live
  live=$(live_shows)
  if [ "${live:-0}" != "0" ]; then
    echo "A show is live right now ($live). Deploying restarts the server: the lot on screen is paused and its bids"
    echo "are released. Deploy after the show ends, or run again with --force."
    exit 1
  fi
}
guard_live_shows

echo "==> Building the image"
docker compose build app

if [ "$preflight" = 1 ]; then
  echo "==> Checking the settings (preflight)"
  docker compose run --rm --no-deps app npm run --silent preflight
fi

guard_live_shows # the build and the checks took minutes: a show may have started meanwhile
echo "==> Starting: the old container stops first, then the new one migrates the database and starts"
docker compose up -d --remove-orphans

echo "==> Waiting for the app to be ready"
ready=0
for _ in $(seq 1 90); do
  if docker compose exec -T app node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" != 1 ]; then
  echo "The app did not become ready. Last log lines:"
  docker compose logs --tail 80 app
  exit 1
fi

echo "==> Smoke test against $PUBLIC_URL (the first HTTPS certificate can take a minute)"
docker run --rm -v "$SCRIPTS_DIR:/scripts:ro" "$NODE_IMAGE" node /scripts/smoke.mjs "$PUBLIC_URL" --wait 180

echo
echo "Done: $PUBLIC_URL is up. Logs: docker compose -f deploy/docker-compose.yml logs -f app"
