# Go-live kit (spec)

Goal: the founder reads ONE document (`docs/GO-LIVE.md`), does the account and vendor steps only they can do,
pastes values into ONE env file, runs a few commands, and the site is live and verified.

Two code gaps block production today:
1. **SMS OTP is a stub.** `routes/auth.ts` has `smsConfigured = () => false`, so nobody can log in in production.
2. **There is no way to create the first admin** outside the dev seed.

## G1 (server agent): code needed to go live
Runs in parallel with round 5 (R5s edits server files too). Use small Edits on shared files (`config.ts`,
`routes/auth.ts`, `web.ts`, `package.json`, `.env.example`, `.github/workflows/ci.yml`), never full-file
Writes. New tests go in `server/test/golive.test.ts`.

1. **SMS OTP provider** (new `server/src/services/sms.ts`, wired into `routes/auth.ts`).

   Env:
   - `SMS_PROVIDER=msg91|twofactor`
   - for msg91: `MSG91_AUTH_KEY`, `MSG91_OTP_TEMPLATE_ID`
   - for twofactor: `TWOFACTOR_API_KEY`, optional `TWOFACTOR_OTP_TEMPLATE`

   Providers:
   - **msg91:** `POST https://control.msg91.com/api/v5/otp?template_id=<id>&mobile=91<10 digits>&otp=<code>`,
     header `authkey: <key>`. Success = JSON `type === "success"`. An HTTP 200 with `type: "error"` is a
     FAILURE: surface its `message` in logs.
   - **twofactor:** `GET https://2factor.in/API/V1/<key>/SMS/<+91 phone>/<code>/<template?>`. Success =
     JSON `Status === "Success"`.

   Behaviour:
   - 5 s timeout; one transport function injectable for tests (no network in tests).
   - Production (not dev mode) REQUIRES a configured provider: a config problem with a clear message, like
     the other production checks.
   - On send failure, `/api/auth/otp/request` answers 502 `SMS_FAILED` "We couldn't send the code. Try
     again in a minute." and logs provider + status, NEVER the code.
   - The OTP code must never appear in production logs or responses.
   - The message must match the founder's DLT template; GO-LIVE.md gives the template text:
     `##OTP## is your Boli login code. It expires in 5 minutes. Do not share it with anyone.` Keep the
     5-minute expiry consistent with `otp_codes`.
   - Update `.env.example`, and the production migrate step env in `ci.yml` (dummy msg91 values), so CI
     still passes.
2. **Admin CLI** (`server/src/cli/admin.ts`, script `npm run admin -w server -- <cmd>`):
   - `grant <phone>`, `revoke <phone>`, `list`.
   - Accepts `+91 98765 43210` / `9876543210`.
   - The phone must belong to an existing account; otherwise: "No account with that phone yet: log in once
     on the site, then run this again".
   - Refuses to revoke the last admin.
   - Writes an audit row (`admin_actions`, actor = 'cli').
   - Uses DATABASE_URL like the server.
3. **Preflight CLI** (`server/src/cli/preflight.ts`, script `npm run preflight -w server`). Validates a
   production env WITHOUT starting the server and prints a ✓/✗ checklist; exit code 1 on any ✗.
   - ALL config problems at once (reuse the config loader's problem list).
   - The database is reachable, and which migrations are pending.
   - Razorpay keys accepted (read-only call: `GET https://api.razorpay.com/v1/payments?count=1`, basic
     auth).
   - S3 bucket reachable when S3 is configured (read-only, e.g. a HEAD or list with max 1).
   - VAPID keys valid; LiveKit values present and well-formed.
   - SMS provider configured. With `--sms-to <phone>` it sends ONE real test code through the provider.
   - Network calls time out after 10 s; nothing writes to the database.
4. **SEO files** served by the server before the static middleware (`web.ts`), using PUBLIC_URL for absolute
   URLs:
   - `GET /robots.txt`: allow /, disallow /api/, /admin, /seller/, /wallet, /orders, /me, /notifications,
     /onboarding; a `Sitemap:` line.
   - `GET /sitemap.xml`: home, /search, the legal pages and /contact, scheduled and live shows (≤1000), and
     approved visible seller profiles (≤1000), with lastmod; cached 10 min.
5. Tests for all of the above. Then the full server suite + tsc green.
6. Report to `docs/golive-server.md` as you go.

## Integrator: deploy kit, docs, smoke test
- **`Dockerfile`** (multi-stage) and `.dockerignore`.
- **`deploy/`:**
  - `docker-compose.yml` (app + Caddy auto-HTTPS)
  - `Caddyfile`
  - `.env.production.example` (every variable, required ones marked)
  - `deploy.sh` (pull → build → up → smoke)
  - `backup.sh` (pg_dump with retention)
- **Scripts:**
  - `scripts/generate-secrets.mjs` (JWT, encryption key, VAPID)
  - `scripts/smoke.mjs <url>` (post-deploy checks over HTTP only, no secrets)
- **CI job:** build the Docker image, boot it in production mode against Postgres 16, and run the smoke
  test against it.
- **`docs/GO-LIVE.md`:** the single entry point. It folds in `docs/launch-checklist.md`.
