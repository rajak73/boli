# Go-live kit: G1 (server) report

Owner: G1. Spec: `docs/go-live-kit.md`, section "G1 (server agent)", items 1-6.
New files: `server/src/services/sms.ts`, `server/src/cli/admin.ts`, `server/src/cli/preflight.ts`,
`server/test/golive.test.ts`. Shared files get small edits only (R5s works on the server at the same time).

Work log (items are appended as they finish; the final report is at the end).

- Coordinator note (integrator, container CI job): `npm run --silent preflight` must exit 0 on a fresh database
  with no Razorpay / LiveKit / S3 / VAPID (unset optional integrations and pending migrations are warnings, not
  failures); `npm run --silent admin -- list` must exit 0 with "No admins yet"; the CLIs must not import from
  `test/`; the smoke test reads `/robots.txt` (User-agent + Sitemap line) and `/sitemap.xml` (`<urlset>`, `<loc>`
  starting with PUBLIC_URL).

## 1. SMS OTP provider (done)
- `server/src/services/sms.ts`: MSG91 (`POST https://control.msg91.com/api/v5/otp?template_id=&mobile=91XXXXXXXXXX&otp=`,
  header `authkey`; success only when JSON `type === "success"`, an HTTP 200 with `type: "error"` is a failure whose
  `message` is logged) and 2Factor (`GET https://2factor.in/API/V1/<key>/SMS/+91XXXXXXXXXX/<code>/<template?>`; success
  only when `Status === "Success"`). 5 s timeout (the request is aborted), one injectable `SmsTransport`.
  `SmsError` messages are scrubbed of the code, the API key and the full phone number; transport errors are reduced
  to an error code (their messages can quote the URL, which carries the code and 2Factor's key).
- Env: `SMS_PROVIDER=msg91|twofactor`; msg91: `MSG91_AUTH_KEY`, `MSG91_OTP_TEMPLATE_ID`; twofactor: `TWOFACTOR_API_KEY`,
  optional `TWOFACTOR_OTP_TEMPLATE`. A named provider must be complete in any mode; production (not dev mode) must name
  one (`SMS_REQUIRED_PROBLEM`). Boot summary line `SMS : MSG91 (OTP template ...)`.
- `routes/auth.ts`: the stub is gone. `/api/auth/otp/request` stores the code (`RETURNING code`: a resend texts the
  code that is still live) and texts it. Failure: 502 `SMS_FAILED` "We couldn't send the code. Try again in a
  minute." (+ `retryAfterSeconds: 30`, the per-phone cooldown, when rate limits are on); the log line has
  provider, HTTP status, the provider's (scrubbed) reason and a masked phone, never the code. The stored code is
  kept on failure: after a timeout the text may still arrive, and the retry resends the same code. Dev mode never
  texts. The 5-minute expiry is `OTP_TTL_MINUTES`, used by the INSERT and by the template text `OTP_SMS_TEMPLATE`.
- `app.ts`: `BuildAppOptions.smsTransport` (tests), `authRoutes(ctx, { limiter, sms })`.
- `config.ts`: `AppConfig.sms`, and `inspectConfig()` (config + every problem, no throw; `loadConfig` wraps it), which
  the preflight uses.
- `.env.example` (SMS section with the DLT template text), CI migrate step: dummy msg91 values.
- Existing tests touched: the complete-production fixtures in `security.test.ts` and `r3-legal.test.ts` got the three
  SMS variables (production now requires them).

## 2. Admin CLI (done)
- `server/src/cli/admin.ts`, `npm run admin -w server -- grant <phone> | revoke <phone> | list` (same style as migrate:
  NODE_ENV defaults to production; full server config + DATABASE_URL). Phone as `9876543210`, `+91 98765 43210`
  (quoted or not), `09876543210`.
- No account: "No account with that phone yet: log in once on the site, then run this again" (exit 1). Banned or
  deleted accounts are refused. Revoking the last (unbanned) admin is refused; all admin rows are locked first, so
  two revokes at once can't both pass. Audit rows `user.admin_grant` / `user.admin_revoke`, actor `cli`, details
  `{ handle, via: 'cli', host, osUser }`. Repeating a grant/revoke is a no-op (exit 0, no audit row).
  `list` with no admins prints "No admins yet. ..." and exits 0. Exit codes: 0 ok, 1 refused/failed, 2 usage.

## 3. Preflight CLI (done)
- `server/src/cli/preflight.ts`, `npm run preflight -w server [-- --sms-to <phone>]`. ✓ fine, ✗ must fix (exit 1),
  ⚠ note (not blocking), · info. Sections: Configuration (every `inspectConfig` problem, production mode, PUBLIC_URL),
  Database (reachable + version, pending/unknown migrations, admin count; in a READ ONLY transaction), SMS (configured;
  `--sms-to` texts one throwaway code), Razorpay (`GET /v1/payments?count=1`, basic auth; test keys are ⚠), LiveKit
  (well-formed: wss://, not localhost, secret >= 32 chars; then a read-only ListRooms with a roomList-only token),
  Image storage (S3: a signed ListObjectsV2 max-keys=1, each S3 error code explained, AccessDenied is ⚠; or the
  uploads folder checked with access(), nothing written), Web push (the private key derives the public key).
- Per the integrator: unset Razorpay / LiveKit / S3 / VAPID and pending migrations are ⚠, so a fresh database with
  only the required settings exits 0. All network calls run in parallel, each with a 10 s timeout.

## 4. robots.txt and sitemap.xml (done)
- `web.ts` `serveWebApp`: `GET /robots.txt` (Allow /, Disallow /api/, /admin, /seller/, /seller, /wallet, /orders, /me,
  /notifications, /onboarding, /login, plus `Sitemap: <PUBLIC_URL>/sitemap.xml`) and `GET /sitemap.xml` (home, /search,
  the 6 legal pages, /contact, live + scheduled shows of approved unbanned sellers, at most 1000, and approved
  sellers' profiles, at most 1000, all with lastmod), registered before the static middleware, so they shadow
  `web/public/robots.txt`. Absolute URLs from PUBLIC_URL, else the request's host. The sitemap is cached 10 min per
  origin (in memory, one build shared by concurrent requests) and sent with `Cache-Control: public, max-age=600`.
- `platform.test.ts`: its "a missing file is a 404" check used `/robots.txt`, which exists now; it uses another name.

## 5. Tests
- `server/test/golive.test.ts`: 42 tests (gateway requests/answers/timeouts/scrubbing, config, the login API incl.
  no code in logs or answers, admin CLI incl. concurrent revokes, preflight incl. the container-CI case, SEO files,
  and both CLIs run as real processes). First run: 42/42 green.

## Review pass (after the first green run)
- SMS timeout: the timeout error is raised before the request is aborted, so the reason is always "did not answer
  within 5 s", never the AbortError the abort causes.
- Sitemap cache: the database rows are cached once (not per origin) and only the XML is rendered per request, so
  Host-header rotation (when PUBLIC_URL is unset) can't force a database read per request.
- Preflight error text copes with Node's AggregateError (a refused connection to every address has no message).
- Admin CLI on a PGlite pilot (no DATABASE_URL): PGlite holds `postmaster.pid` in its folder while open, and opening
  it next to a running server can corrupt it. The CLI refuses while that file exists ("stop the server, run this
  again, then start the server"; a stale file after a crash: delete it). Postgres is unaffected.
- Boot summary: in dev mode the SMS line says "off (dev mode: fixed OTP, no texts)" even when keys are set.

## Final report

### Env vars (for GO-LIVE.md)
- `SMS_PROVIDER` = `msg91` or `twofactor` (required in production).
- msg91: `MSG91_AUTH_KEY` (dashboard authkey), `MSG91_OTP_TEMPLATE_ID` (id of the DLT-approved OTP template).
- twofactor: `TWOFACTOR_API_KEY`; optional `TWOFACTOR_OTP_TEMPLATE` (template name; else 2Factor's default).
- DLT template text, exactly: `##OTP## is your Boli login code. It expires in 5 minutes. Do not share it with anyone.`

### CLI usage
- `npm run admin -w server -- grant <phone>` / `revoke <phone>` / `list` (from `/app/server` in the image:
  `npm run --silent admin -- list`). Exit 0 ok or nothing to do, 1 refused/failed, 2 usage.
- `npm run preflight -w server` and `npm run preflight -w server -- --sms-to <phone>` (in the image:
  `npm run --silent preflight`). Exit 1 only when a ✗ line exists; ⚠ and · lines never fail.
- Both: NODE_ENV defaults to production, server/.env is loaded like the server does.

### Tests and results
- `server/test/golive.test.ts`: 42/42 (run alone on the final code; also green inside the full run).
- Full server suite (`npx vitest run`, load average ~35 from parallel agents): 344 passed, 6 failed, 4 skipped (354).
  All 6 failures (7 files) were `Hook timed out in 60000ms` in per-file database setup hooks during one shared
  ~9.5-minute stall: engine-faults, review-round2, r4-server, engine-money, r3-account, engine-wave2, realtime.
  Re-run alone: 7 files, 124/124 passed. Net: 352 passed, 2 skipped (the existing Postgres-only skips), 0 failed.
- `npx tsc --noEmit -p .`: clean.

### Notes for the integrator / founder
- README.md line 143 ("SMS OTP | Stub ... Production refuses OTP until wired in routes/auth.ts") and line 173 (SMS OTP
  as future work) are outdated now (docs are the integrator's).
- `web/public/robots.txt` is shadowed by the server's /robots.txt whenever this server serves the web app; it only
  matters for a separately hosted web build (it has no Sitemap line). Web files untouched.
- `npm run migrate` on a PGlite pilot has the same open-next-to-a-running-server risk the admin CLI now guards against
  (not changed: not part of this work).
- `--sms-to` prints the throwaway test code so the founder can compare the text that arrives; it is never stored and
  can't log anyone in. Login codes never appear in logs or responses.
