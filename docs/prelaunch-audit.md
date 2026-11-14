# Pre-launch audit (2026-11-13)

Adversarial audit before launch: 5 independent auditors (deploy kit and guide; SMS login, CLIs and config; round 5;
production-only runtime; first days on an empty database), each finding then checked by a skeptic told to refute it.
Result: 33 findings, 33 confirmed, 0 refuted (several are the same issue found from different angles).

Owners: F1 = the server fix agent; integrator = deploy kit, docs and web.

**Status: all 33 fixed (2026-11-14), and a second adversarial review of those fixes found 11 more, all fixed too (docs/prelaunch-fixes-server.md, "Fix review").** Server details and tests: docs/prelaunch-fixes-server.md. Integrator fixes:
- round5-1 / round5-2: legal name capped at 300 characters before trimming; the trim is a linear loop on the server
  (`trimLegalName`) and the web (`cleanLegalName`, no lookbehind). Tests: r5-server B2, r5-web "pre-launch audit".
- runtime-3 / deploy-8: Caddy has no active health check (one upstream), `lb_try_duration 5s` rides out restarts;
  the access log redacts `?q=` (Caddy already redacts Authorization and Cookie; both checked at runtime).
- deploy-4 / deploy-6 / deploy-7: backup.sh: cron line that works on a fresh clone, restore into a new database
  with ON_ERROR_STOP, photos archived when not on S3, the CA file mounted for verify-full URLs.
- deploy-5: production.env.example explains quoting; deploy.sh stops on an unquoted " #".
- deploy-9: deploy.sh checks for live shows again right before the restart. deploy-10 / deploy-11: GO-LIVE rows.
- runtime-4: GO-LIVE says A records only; smoke.mjs warns about an AAAA record.
- firstlaunch-1 / deploy-3 (docs): the dry run runs on a throwaway `boli_dryrun` database (GO-LIVE step 6).
- firstlaunch-4 / firstlaunch-5 / round5-3 (web): the Standard approval uses the server's commission (and the
  custom field follows it until edited); the Home banner promises only what exists; a login during a guest-IP
  socket penalty re-handshakes at once.
- deploy-1 et al. (docs/kit): per-provider DATABASE_URL guidance, `deploy/db-ca.pem` baked into the image
  (Dockerfile copies deploy/), Supabase Session pooler, static IP, LOG_REQUESTS default stated.

| id | severity (verified) | owner | title |
|---|---|---|---|
| round5-1 | critical | integrator (fixed) | Legal-name trim regex is quadratic on unbounded input: one logged-in request freezes the whole server for about 3 minutes |
| deploy-1 | high | F1 (db TLS code, preflight) + integrator (docs, backup.sh, Dockerfile) | The DATABASE_URL guidance fails on the managed Postgres the guide recommends (TLS and IPv6) |
| runtime-1 | high | F1 + integrator (same as deploy-1) | DATABASE_URL TLS: without sslmode the connection is plaintext, and the documented ?sslmode=require fails against RDS, Supabase and DigitalOcean certificates |
| firstlaunch-1 | high | F1 (guard) + integrator (GO-LIVE) | Razorpay test-mode money stays spendable and withdrawable after the switch to live keys; the dry run uses the production database and the site is public on test keys during KYC |
| firstlaunch-2 | high | F1 + integrator (same as deploy-1) | The documented DATABASE_URL can't connect to AWS RDS Postgres 16 (TLS), and the pg-only workaround breaks backup.sh; Supabase's 'direct' string is IPv6-only |
| deploy-3 | medium | F1 (guard) + integrator (GO-LIVE) | The dry run uses the production database, so Razorpay test-mode money stays as real wallet and escrow balances after switching to live keys |
| deploy-4 | medium | integrator (deploy/docs) | The nightly backup cron line from backup.sh never runs on a fresh clone |
| deploy-6 | medium | integrator (deploy/docs) | The restore instructions can't work as written |
| login-1 | medium | F1 + integrator (same as deploy-1) | The documented DATABASE_URL setting (?sslmode=require) can't connect to AWS RDS, and neither preflight nor the boot error says how to fix it |
| login-2 | medium | F1 | Anyone can lock any phone number out of login for an hour, repeatedly, from one IP |
| runtime-3 | medium | integrator (deploy/docs) | Caddy's active health check on /api/ready turns a 2-second database stall into a ~15-second site-wide 503 |
| firstlaunch-3 | medium | F1 | A live show with only the host's Studio connected is ended after 30 idle minutes instead of 60, and the replacement show doesn't notify followers |
| deploy-2 | low | F1 | ALLOW_PGLITE=1, which the server offers for a single-VM pilot, keeps the whole database in the container layer, and the next deploy wipes it |
| deploy-5 | low | integrator (deploy/docs) | Compose cuts unquoted env values at ' #', so an address like 'Door #4, ...' is silently truncated on legal pages, receipts and statements |
| deploy-7 | low | integrator (deploy/docs) | Photos and dispute evidence on the disk volume aren't covered by any backup |
| deploy-8 | low | integrator (deploy/docs) | Caddy's active health check on /api/ready turns a 2-second database stall into a 15-second full-site 503 |
| deploy-9 | low | integrator (deploy/docs) | The live-show guard runs before a multi-minute build, not right before the restart |
| deploy-10 | low | integrator (deploy/docs) | The documented Restart doesn't apply production.env edits, but the troubleshooting rows rely on editing settings |
| deploy-11 | low | integrator (deploy/docs) | After the documented rollback, the documented update command fails |
| login-3 | low | F1 | Failed SMS sends use up the per-phone hourly quota, so users stay locked out for up to an hour after the provider recovers |
| login-4 | low | F1 | ALLOW_PGLITE=1, which the DATABASE_URL error message suggests, puts the whole database inside the container, and the next deploy.sh deletes it |
| login-5 | low | F1 (preflight, .env.example, test) + integrator (GO-LIVE) | Preflight and .env.example give the wrong text for the DLT template (##OTP## instead of {#var#}), and GO-LIVE invites pasting the DLT template ID |
| round5-2 | low | integrator (fixed) | Lookbehind regex in LegalName.tsx is a parse error on iOS < 16.4: /seller and /seller/apply never load there |
| round5-3 | low | integrator (web) | Web won't re-handshake after login during a guest-IP penalty, though the server would accept the signed-in user |
| runtime-2 | low | integrator (docs) + F1 (explainDbError hint) | Supabase's 'direct' connection string, which GO-LIVE recommends, is unreachable from the app container (IPv6-only host, IPv4-only Docker network) |
| runtime-4 | low | integrator (docs + smoke) | If the domain gets an AAAA record, every IPv6 visitor shares one IP (Docker's bridge gateway) for rate limits, socket penalties and shill signals |
| runtime-5 | low | F1 | A scheme-less S3_PUBLIC_URL (or an invalid TRUST_PROXY) passes the config check and preflight, then crash-loops the server at boot |
| firstlaunch-4 | low | integrator (web) | Admin 'Standard · 8%' approval hard-codes 800 bps and ignores COMMISSION_BPS |
| firstlaunch-5 | low | integrator (web) | Home page promises sellers '0% commission for 90 days … shipping labels included', which the product doesn't do |
| firstlaunch-6 | low | F1 | Admin overview never returns openReports, so the Reports tab badge never shows |
| firstlaunch-7 | low | integrator (GO-LIVE) + F1 (cli/admin.ts message) | GO-LIVE says 'the Admin tab appears' after the CLI grant; there is no Admin tab |
| firstlaunch-8 | low | integrator (GO-LIVE) | Dry-run checklist asks for the statement and payout check right after delivery, but nothing shows for 48 hours |
| firstlaunch-9 | low | F1 | The last admin can remove themselves through Delete account, even though the CLI and GO-LIVE say the last admin can't be removed |

## round5-1: Legal-name trim regex is quadratic on unbounded input: one logged-in request freezes the whole server for about 3 minutes

- Severity: critical (auditor) → critical (verifier). Owner: integrator (fixed).
- Where: `server/src/routes/seller.ts` line 96

**Problem.** Round 5 changed the `legalName` transform from `s.trim().replace(/\s+/g,' ')` (linear) to `.replace(/(?:\s|(?<!\p{M})[‌‍])+$/u, '')`. In V8 this is the classic `\s+$` ReDoS: when a long whitespace run is followed by any other character, every start position scans to the end of the run and backtracks, so the cost is O(n²). The transform runs on the raw string BEFORE `.max(120)`, which sits in the `.pipe()` after it, so input length is limited only by `express.json({ limit: '200kb' })`. The same schema serves POST /api/seller/apply (`auth.required`, so any logged-in non-banned user) and PATCH /api/seller/me (sellers). The zod parse happens before the transaction, so even a user who already applied (409 ALREADY_APPLIED) triggers it every time. Measured in Node 22: 10k spaces 0.47 s, 30k 4.3 s, 40k 6.5 s; the old transform takes 0.05 ms.

**Failure scenario.** Any user logs in with one phone number and sends POST /api/seller/apply with legalName = 'a' + 199,000 spaces + 'b' (a body just under 200 KB). Node's event loop is blocked synchronously for about 190 s (extrapolated from the quadratic measurements; a 30 KB body through the real route with the in-process harness took 4.3 s, and a 10 ms timer fired 4.28 s late). Meanwhile no bid, socket event or HTTP request is served. Socket.IO clients hit ping timeout and reconnect in a storm. Caddy's /api/ready health check fails. When the loop frees, expired lot timers run before the queued bids, so lots close without the bids sent during the freeze (sellers lose money, buyers lose items). Repeating the request every few minutes keeps every live auction down. Scratch reproductions: /private/tmp/claude-501/boli-audit/redos.mjs and /private/tmp/claude-501/boli-audit/apply-redos.mts.

**Auditor's fix.** Cap the raw string before the transform (e.g. `z.string({error}).max(300, 'Legal name: at most 120 characters').transform(...)`). Replace the end-anchored regex with a linear loop from the end that drops whitespace, and drops a ZWJ/ZWNJ only when the character before it is not \p{M}. Mirror the loop in web LegalName.tsx (which also fixes the Safari finding below). Add a test that a 200 KB whitespace legal name gets a 400 in well under 100 ms.

**Verifier.** server/src/routes/seller.ts:91-106: the transform runs `.replace(/(?:\s|(?<!\p{M})[‌‍])+$/u, '')` on the raw string, and `.max(120)` only runs afterwards inside `.pipe()`. Round 4 (`git show cb3fccc`, line 86) used the linear `s.trim().replace(/\s+/g,' ')`. The only bound on input length is `express.json({ limit: '200kb' })` (app.ts:248). Caddy allows 25MB (deploy/Caddyfile) and /api/seller has no rate limiter (app.ts:287).

Who can reach it:
- POST /apply (seller.ts:200-219) parses the body first, behind `auth.required` (lib/auth.ts:109-113), so any signed-in, non-banned user. Accounts are created on OTP verify (routes/auth.ts:191).
- PATCH /me (seller.ts:481) uses the same schema, for sellers.

Measured in Node 22.23.1:
- Regex alone: 5k spaces 154 ms, 10k 735 ms, 20k 6.5 s. The old transform takes ≤0.11 ms.
- Through the real app (/private/tmp/claude-501/v5/apply.mts, using makeApp from test/realtime-harness.ts), with a body holding only legalName: 8 KB took 398 ms; 16 KB took 1,079 ms, and a 10 ms timer fired 1,068 ms late.
- A user who has already applied still pays about 1 s before getting the 409.
- zod 4.6.7 runs the transform even when every other field is missing. The padded string collapses to the valid name 'a b'.

Extrapolating to about 204k spaces (just under 200 KB) gives (204/16)² × 1.08 s ≈ 3 min of blocked event loop. The app runs one process by design, so every bid, socket and HTTP request stops. The downstream effects follow from any multi-minute block: Caddy's /api/ready health check fails, sockets hit ping timeout, and lot timers fire late.

On severity: the project's own audit rated a one-message server crash as critical (docs/audit-2026-11.md PROD-1, REALTIME-1). Sign-up only needs a phone number, so critical stays. One honest mitigating factor: the request log records the user id, and a ban takes effect on the next request.

**Verifier's fix.** In seller.ts, cap the raw string before the transform: `z.string({ error: 'Enter your legal name (as on PAN or GST registration)' }).max(300, 'Legal name: at most 120 characters').transform(...)`.

Why this is enough:
- In zod 4.6.7 a failing `.max()` aborts the pipe, so the transform never runs. A 200k-character input fails in 0.5 ms without calling the transform.
- The worst case at 300 characters is about 0.3 ms per parse.
- Both web forms (Apply.tsx:118 and the LegalName banner) cap the input at 120 and send `cleanLegalName()`, so no real user is affected.

Do not fix this by only swapping the regex. The lookbehind-free equivalent, and even a plain `/\s+$/u`, is just as quadratic: 20k spaces took about 1.55 s. Optionally add a test: POST a legal name padded to 200 KB and expect a 400 in well under 100 ms.

## deploy-1: The DATABASE_URL guidance fails on the managed Postgres the guide recommends (TLS and IPv6)

- Severity: high (auditor) → high (verifier). Owner: F1 (db TLS code, preflight) + integrator (docs, backup.sh, Dockerfile).
- Where: `deploy/production.env.example` line 30

**Problem.** node-postgres only uses TLS when the URL asks for it. With pg 8.23.1 / pg-connection-string 2.14.1, `?sslmode=require` is treated as verify-full: the parser returns `ssl = {}`, so rejectUnauthorized defaults to true and the server certificate is checked against Node's bundled roots. Those roots contain no Amazon RDS, Supabase or DigitalOcean CA; I checked tls.rootCertificates. RDS for PostgreSQL 15 and later sets rds.force_ssl=1 by default, so it refuses a plain connection. createPgDb (server/src/db/index.ts:89) passes the URL straight to pg.Pool, and pg merges the parsed URL over any `ssl` option, so code can't add TLS settings next to the URL. GO-LIVE.md:77 also says to use Supabase's "direct" connection string. That host is IPv6-only unless the paid IPv4 add-on is bought, and the Compose network is IPv4-only. The one pg-side workaround, `?sslmode=no-verify`, is rejected by libpq, so backup.sh's pg_dump breaks.

**Failure scenario.** The founder creates RDS PostgreSQL 16 in Mumbai and pastes postgres://boli:pw@x.ap-south-1.rds.amazonaws.com:5432/boli. deploy.sh's preflight fails with ✗ "Can't use the database: no pg_hba.conf entry for host ..., no encryption". They add ?sslmode=require as the template suggests and get ✗ "self-signed certificate in certificate chain". The deploy is blocked, and the troubleshooting table has nothing for this. With Supabase's direct string, the container gets ENOTFOUND/ENETUNREACH. With Supabase's session pooler and no sslmode, it works, but every query with personal data crosses the internet unencrypted. If the founder finds ?sslmode=no-verify, the app works but the nightly pg_dump fails with `invalid sslmode value`.

**Auditor's fix.** In createPgDb, strip sslmode from DATABASE_URL and set `ssl` explicitly with libpq meaning: require/prefer becomes { rejectUnauthorized: false }; verify-full verifies, optionally against a CA file such as the RDS global bundle. Then one libpq-valid URL works for both the app and pg_dump. Document a working string per provider: RDS/Lightsail `?sslmode=require`; Supabase's IPv4 "Session pooler" string on port 5432 with ?sslmode=require. Say to allow the server's IP in the database firewall. Teach explainDbError and preflight to explain these three errors: no encryption, SELF_SIGNED_CERT_IN_CHAIN, and ENOTFOUND/ENETUNREACH on an IPv6-only host.

**Verifier.** Checked: server/src/db/index.ts:89-103 passes DATABASE_URL straight to pg.Pool with no `ssl` option, and nothing in server/src, deploy/ or the docs handles TLS (grep). The installed versions are pg 8.23.1 and pg-connection-string 2.14.1. In node_modules/pg-connection-string/index.js, any sslmode sets `ssl = {}`; only `uselibpqcompat` or `no-verify` turn verification off. I ran the parser: `?sslmode=require` gives `{}`. In pg/lib/connection-parameters.js the parsed URL overrides the option: a Pool with ssl {rejectUnauthorized:false} plus `?sslmode=require` still ends up with `{}`. pg/lib/connection.js:107 spreads that into tls.connect, so the certificate is verified. tls.rootCertificates has Amazon Root CA 1-4 but no RDS, Supabase or DigitalOcean roots. An in-memory pg handshake against a private-CA chain failed with SELF_SIGNED_CERT_IN_CHAIN. Local pg_dump 16 rejects `sslmode=no-verify` ("invalid sslmode value") and `uselibpqcompat` ("invalid URI query parameter"), so the usual workarounds break deploy/backup.sh:25. CI only uses a local Postgres without TLS (.github workflows), so this was never exercised. RDS PG 15+ defaults to rds.force_ssl=1, so the plain URL is refused; with `?sslmode=require` (production.env.example:30) verification fails. The kit offers no working string for the first provider GO-LIVE.md:77 names. GO-LIVE:77 also says to use Supabase's "direct" string, which is IPv6-only, while the default Compose network (docker-compose.yml, no networks) is IPv4-only. The Supabase session pooler with no sslmode works but sends data unencrypted. One undocumented escape exists: pg honours a PGSSLMODE=no-verify env var when the URL has no sslmode. The failure is loud (preflight ✗ stops deploy.sh), but it blocks launch on the recommended provider, and the workarounds either break backups or leave PII unencrypted.

**Verifier's fix.** In createPgDb, when the URL's sslmode is require or prefer and there's no sslrootcert, delete sslmode from the connection string and pass `ssl: { rejectUnauthorized: false }`. It must be deleted, because pg lets the URL's sslmode override the option. This gives libpq meaning, so the same URL also works for pg_dump; verify-full stays verified. Docs (GO-LIVE:77, production.env.example:28-30): RDS, Lightsail and DigitalOcean use `?sslmode=require`; Supabase uses the IPv4 "Session pooler" string on port 5432 with `?sslmode=require`; allow the server's IP in the database firewall or security group. A docs-only alternative: leave sslmode out of the URL and add `PGSSLMODE=no-verify` to production.env (pg reads it; pg_dump falls back to libpq's `prefer`). explainDbError hints are optional.

## runtime-1: DATABASE_URL TLS: without sslmode the connection is plaintext, and the documented ?sslmode=require fails against RDS, Supabase and DigitalOcean certificates

- Severity: high (auditor) → high (verifier). Owner: F1 + integrator (same as deploy-1).
- Where: `deploy/production.env.example` line 30

**Problem.** node-postgres (pg 8.23.1, pg-connection-string 2.14.1) does not follow libpq semantics, and createPgDb (server/src/db/index.ts:89) passes no `ssl` option. I parsed the URLs with pg's ConnectionParameters to confirm both cases.
- Without sslmode, ssl=false: no TLS at all (libpq would try TLS first).
- With `?sslmode=require`, which this file tells the founder to add, ssl={}: pg treats require as verify-full (it prints "SECURITY WARNING: ... treated as aliases for 'verify-full'"). The server certificate must then chain to Node's built-in public CA list.
The managed databases GO-LIVE names (AWS RDS / Lightsail: 'Amazon RDS <region> Root CA'; Supabase: its own 2021 root) and DigitalOcean's all sign with private CAs that Node does not trust. Nothing in the image or config supplies a CA (no sslrootcert, ssl.ca or NODE_EXTRA_CA_CERTS). RDS for PostgreSQL 15+ also defaults to rds.force_ssl=1, so the plain URL is refused there. CI never notices: its postgres:16 service has no TLS.

**Failure scenario.** With RDS (GO-LIVE's first example), the deploy is blocked:
1. The founder creates RDS PostgreSQL 16 in ap-south-1 and pastes postgres://boli:pw@x.ap-south-1.rds.amazonaws.com:5432/boli.
2. deploy.sh preflight fails: "✗ Can't use the database: no pg_hba.conf entry for host ..., no encryption".
3. Following the comment, they add ?sslmode=require. Preflight now fails with "✗ ... self-signed certificate in certificate chain (SELF_SIGNED_CERT_IN_CHAIN)". Neither error is in GO-LIVE's troubleshooting table, so there is no way forward.
With a provider that doesn't enforce TLS (e.g. Supabase by default), the plain URL 'works'. Then every query and result crosses the internet between the VM and the database unencrypted: login codes (INSERT ... RETURNING code and UPDATE ... RETURNING code in routes/auth.ts), phone numbers, delivery addresses and seller details.

**Auditor's fix.** - Make TLS explicit. Add a DATABASE_CA_CERT (PEM file) setting and pass ssl: { ca, rejectUnauthorized: true } in createPgDb. Alternatively, bake the RDS global bundle into the image and document ?sslmode=verify-full&sslrootcert=/app/server/certs/rds-global-bundle.pem (Supabase and DigitalOcean offer a downloadable CA).
- At minimum, document ?sslmode=no-verify (encrypted but unverified) instead of require.
- Have preflight report whether the session is encrypted (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()) and fail (✗) when a non-local DATABASE_URL has no TLS.
- Add GO-LIVE troubleshooting rows for 'no encryption' and SELF_SIGNED_CERT_IN_CHAIN.

**Verifier.** Checked the code and confirmed it with a scratch parse and the provider docs.
- server/src/db/index.ts:89-103: pg.Pool gets only connectionString plus timeouts. There is no `ssl`, and grep finds no sslrootcert, ssl option, NODE_EXTRA_CA_CERTS or PGSSLMODE anywhere in server/, deploy/, Dockerfile, docs/ or scripts/. The only TLS text is deploy/production.env.example:30, "(add ?sslmode=require if your provider asks for it)".
- node_modules/pg-connection-string/index.js (2.14.1): any sslmode sets config.ssl = {}. Outside uselibpqcompat, `require` only prints a deprecation warning; only `no-verify` sets rejectUnauthorized:false. pg/lib/connection-parameters.js:85 falls back to PGSSLMODE and then defaults.ssl=false (defaults.js:50).
- Scratch run (/private/tmp/claude-501/verify/pgssl.cjs): no sslmode gives ssl=false (no TLS at all). `?sslmode=require` gives ssl={} plus the "treated as aliases for 'verify-full'" SECURITY WARNING.
- Node's bundled roots: 145 CAs, with no RDS, Supabase or DigitalOcean CA (only the public Amazon Root CA 1-4).
- AWS docs: rds.force_ssl defaults to 1 on RDS PostgreSQL 15+, so non-TLS logins are rejected with 'no pg_hba.conf entry'. verify-full needs the RDS CA in the trust store or in sslrootcert.
- Supabase docs: SSL enforcement is off by default (direct and Supavisor), and verify-full needs the downloadable Supabase CA.
- Result: RDS, GO-LIVE's first example, blocks the deploy with both URL forms the docs offer. Preflight (cli/preflight.ts:233-234) just prints the raw error, explainDbError (db/index.ts:67-78) only handles pooler errors, and GO-LIVE's troubleshooting table (195-205) has no row for either error.
- On Supabase, the plain URL silently runs in plaintext over the internet. That traffic includes login codes (routes/auth.ts:114-119 and 164-165 send and return `code` in clear SQL) next to phone numbers.
- CI (ci.yml:23-37, 93-137) uses an untrusted local postgres:16, so this is never exercised.
I keep high: every documented provider path ends either blocked with no guidance or silently unencrypted.

**Verifier's fix.** No change to createPgDb is needed: pg-connection-string 2.14.1 already reads sslrootcert and honours sslmode=verify-full.
1. Replace the hint at deploy/production.env.example:30 and GO-LIVE.md:77. Tell the founder to download the provider's CA (RDS/Lightsail: global-bundle.pem; Supabase: 'Download certificate'; DigitalOcean: ca-certificate.crt) and save it as server/certs/db-ca.pem before running deploy.sh. That folder is in the build context and is copied to /app/server in the runtime image. Then append ?sslmode=verify-full&sslrootcert=/app/server/certs/db-ca.pem.
2. Say explicitly that sslmode=require must not be used: pg treats it as verify-full against Node's public roots. Mention ?sslmode=no-verify only as an encrypted-but-unverified fallback.
3. In preflight databaseChecks, inside the existing read-only transaction, run SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid(), and add a ✗ when it is false and the host is not loopback.
4. Add GO-LIVE troubleshooting rows for 'no pg_hba.conf entry … no encryption' and for SELF_SIGNED_CERT_IN_CHAIN / UNABLE_TO_GET_ISSUER_CERT_LOCALLY.

## firstlaunch-1: Razorpay test-mode money stays spendable and withdrawable after the switch to live keys; the dry run uses the production database and the site is public on test keys during KYC

- Severity: critical (auditor) → high (verifier). Owner: F1 (guard) + integrator (GO-LIVE).
- Where: `server/src/routes/wallet.ts` line 84

**Problem.** GO-LIVE has the founder deploy publicly with rzp_test keys from step 4 (line 79: KYC needs the site live and reviewers check it). The step-6 dry run runs on the production database, and going live is just a key swap (lines 151-168). A top-up row records no key mode: topups only has provider, order id and payment id. creditTopup (services/wallet.ts:103) posts gateway->wallet in the ledger. No code or doc ever reverses or removes test-mode credits, and no admin tool adjusts a wallet. Test-mode orders also stay in GMV, commission, GST, TDS payable, seller balances, statements and tax-invoice blocks for good, because the ledger can't be pruned.

**Failure scenario.** The site is live on rzp_test_ keys while KYC is pending, which takes days to weeks. A visitor, or a friend invited to the dry run, logs in by OTP, adds ₹1,00,000 (the per-top-up max; 10 an hour are allowed) and pays in Razorpay Checkout with the public test card 4111 1111 1111 1111 or UPI success@razorpay. The test webhook, signed with the test secret, credits the wallet. The founder pastes live keys into production.env and runs deploy.sh: the balance is untouched. After launch that money bids and buys real items from real sellers (₹25,000 exposure per account, and more accounts with more SIMs). Escrow releases to seller balances, and the admin pays sellers real money in Admin → Payouts. After the 7-day cooling, the rest can be requested as a UPI withdrawal that looks exactly like real money in Admin → Withdrawals. Even with no outsiders, the founder's dry-run wallet, the test seller's payable earnings and the test order stay in the commission and TDS-payable totals and in that month's seller statement.

**Auditor's fix.** Store the mode on each top-up (key prefix rzp_live_/rzp_test_). While live keys are configured, exclude or reverse test-mode credits with a ledger reversal and an admin alert. Alternatively, refuse top-ups from non-admin accounts while the server runs on test keys (an invite-only dry run). Also document a reset: run the dry run on a separate database, or wipe the production database before launch.

**Verifier.** I traced the path and it holds. Any key pair turns on Razorpay top-ups for every logged-in user (payments.ts:9, wallet.ts:65-87). The topups row stores only provider, order id and payment id; there is no key-mode column (schema.sql:149-159). creditTopup posts gateway->wallet (services/wallet.ts:103-115), and it runs from both /verify (wallet.ts:122-133) and the webhook (wallet.ts:225-240). Nothing reconciles or reverses those credits later. adjustTopup only reacts to refund and dispute webhooks (wallet.ts:186-303), jobs.ts has no top-up step, and the admin router has no wallet-adjust route (admin.ts route list 91-693). withdrawableBalance (services/wallet.ts:44-90) treats a test credit like any other, so after the 7-day cooling, which has already passed for pre-launch credits, it can be withdrawn. The admin withdrawals list only shows account age and last_topup_at (withdrawals.ts:160-164), and neither flags it. The documented flow does create the window. GO-LIVE:79 says start on test keys and that KYC needs the live site. Step 4 deploys publicly. Step 6 runs the dry run on the same DATABASE_URL, and going live is just a key swap (151-168). No doc mentions a reset (grep for reset/wipe/fresh database). This is not the accepted 'test keys as preflight warnings' item. I lowered it from critical. Real money only leaks if outsiders top up during the pre-launch window, where the audience is tiny and mostly people the founder invited, and then spend or withdraw after launch. Large withdrawals still pass a manual admin step. The part that happens every time is smaller: the dry run's leftover test balance, the test seller's unpaid earnings and the test order stay in the commission, GST and TDS totals and in that month's statement for good.

**Verifier's fix.** Minimal: in GO-LIVE step 6, run the dry run against a throwaway database (for example DATABASE_URL=.../boli_dryrun). When the live keys go in, point DATABASE_URL at a fresh empty database, or drop and recreate it, then re-run deploy.sh and re-grant admin. Guard: add a key_mode/livemode column to topups, set at insert from the rzp_live_/rzp_test_ prefix. Have preflight print ✗ and the server refuse to boot with live keys while the database holds paid test-mode top-ups. Optional: refuse non-admin top-ups in production while the keys are rzp_test_.

## firstlaunch-2: The documented DATABASE_URL can't connect to AWS RDS Postgres 16 (TLS), and the pg-only workaround breaks backup.sh; Supabase's 'direct' string is IPv6-only

- Severity: high (auditor) → high (verifier). Owner: F1 + integrator (same as deploy-1).
- Where: `deploy/production.env.example` line 30

**Problem.** createPgDb (server/src/db/index.ts:89) passes only connectionString: no ssl or CA option, and the image ships no CA bundle. pg 8.23.1 with pg-connection-string 2.14.1 treats sslmode=require as verify-full. I checked: '?sslmode=require' gives ssl = {}, so Node verifies the server certificate against its bundled CAs and prints the 'treated as aliases for verify-full' warning. RDS for PostgreSQL 15+ sets rds.force_ssl=1 by default, and its certificates chain to the private Amazon RDS root CA, which Node doesn't trust. Lightsail databases use the same CA. GO-LIVE line 77 names RDS first. It also tells Supabase users to use the direct connection string, which Supabase serves over IPv6 only, and Docker's default bridge network is IPv4-only.

**Failure scenario.** The founder creates RDS PostgreSQL 16 in ap-south-1. Without sslmode, deploy.sh's preflight fails with ✗ 'Can't use the database: no pg_hba.conf entry for host …, no encryption'. After adding ?sslmode=require as the env file says, it fails with ✗ 'self-signed certificate in certificate chain (SELF_SIGNED_CERT_IN_CHAIN)'. deploy.sh stops, and the troubleshooting table has no entry for this. The workarounds node-postgres accepts (sslmode=no-verify, or uselibpqcompat=true&sslmode=require) let the app boot, but deploy/backup.sh line 25 runs pg_dump "$DATABASE_URL" through libpq. libpq rejects both ('invalid sslmode value' / 'invalid URI query parameter'), so the nightly backups fail from then on. With Supabase's direct host, the container gets ENETUNREACH (no IPv6).

**Auditor's fix.** Interpret sslmode with libpq semantics inside createPgDb: require means { rejectUnauthorized: false }, verify-full means verify. Or support DATABASE_CA_FILE / sslrootcert and ship the RDS global bundle in the image. Keep the URL valid for libpq so pg_dump works too. Document the string for each provider (RDS ?sslmode=require; Supabase session pooler on 5432, the IPv4 route) and translate TLS errors in explainDbError.

**Verifier.** createPgDb passes only connectionString (db/index.ts:89-103). A grep finds no ssl, CA or NODE_EXTRA_CA_CERTS anywhere in server/src, deploy or the Dockerfile. I parsed URLs with the installed pg-connection-string 2.14.1 (pg 8.23.1). '?sslmode=require' gives ssl={} and prints the 'treated as aliases for verify-full' warning, so Node verifies the server certificate against its bundled CAs, which don't include the private Amazon RDS root. 'sslmode=no-verify' and 'uselibpqcompat=true&sslmode=require' both give rejectUnauthorized:false. Local libpq (psql 16.14) rejects both of those: 'invalid sslmode value: "no-verify"' and 'invalid URI query parameter: "uselibpqcompat"'. backup.sh:25 passes the same URL to pg_dump, so either workaround breaks the nightly backup, and the failure only lands in a cron log. With no sslmode, pg defaults to no TLS, and RDS PG15+ (rds.force_ssl=1 by default) refuses that. So both forms the docs offer (production.env.example:30) fail in preflight, and deploy.sh stops (deploy.sh:63-66). explainDbError (db/index.ts:67-78) only translates pooler errors, and the troubleshooting table has no TLS row. Supabase part: GO-LIVE:77 says to use the 'direct' string, which is IPv6-only without the add-on. The compose network enables no IPv6 (docker-compose.yml), and backup.sh's docker run uses the IPv4 bridge too. One working route already exists but is undocumented: PGSSLMODE=no-verify in production.env and no sslmode in the URL. pg then skips verification and libpq falls back to prefer. It is a go-live blocker for the first-named provider, it is loud rather than silent, and provider backups remain.

**Verifier's fix.** In createPgDb, when the URL has sslmode and no uselibpqcompat, append uselibpqcompat=true to the copy of the URL handed to pg. pg then uses libpq meaning (require = encrypt without verifying), and DATABASE_URL stays valid for pg_dump. In the docs, use '?sslmode=require' for RDS/Lightsail, and the Supabase Session pooler string (IPv4, port 5432) instead of 'direct'. Add a troubleshooting row, or explainDbError text, for certificate and ENETUNREACH errors. Shipping the RDS CA bundle for verify-full is optional.

## deploy-3: The dry run uses the production database, so Razorpay test-mode money stays as real wallet and escrow balances after switching to live keys

- Severity: medium (auditor) → medium (verifier). Owner: F1 (guard) + integrator (GO-LIVE).
- Where: `docs/GO-LIVE.md` line 151

**Problem.** Step 6 runs the dry run on the same DATABASE_URL that goes live: test top-ups, a won order, and a confirmed delivery that releases escrow to the seller. Line 167 then only says to put in the live keys and run deploy.sh again. The topups table stores provider='razorpay' with no test/live marker (schema.sql:149). Wallet, ledger and withdrawal code treat these credits like real ones. The guide never says to reset the database or to use a separate one for the dry run.

**Failure scenario.** In the dry run, the second account tops up ₹5,000 with Razorpay's test UPI and wins a ₹2,000 lot. The seller ships, the buyer confirms, and the seller's balance is credited. The founder switches to rzp_live keys. After launch, the leftover ₹3,000 of test money wins real lots and the seller ships real goods. Once the cooling period ends, that balance and the seller's escrow from the test order can be withdrawn, and ops pays them by bank transfer with real money. That month's seller statement and TDS base, and the admin money totals, include the fake sales and never reconcile with Razorpay settlements.

**Auditor's fix.** Tell the founder to run the dry run against a throwaway database (a second DATABASE_URL), then point production.env at a fresh empty database before switching to live keys and re-grant admin. Alternatively, store the Razorpay key mode on each topup and refuse or flag test-mode credits once live keys are set.

**Verifier.** GO-LIVE.md:151-168 runs the dry run (test top-ups, a won order, confirmed delivery) on the database that goes live. Line 167 then only swaps in the live keys and redeploys. Nothing in GO-LIVE, deploy/ or the README mentions a reset or a separate database (grep). topups (001_init.sql:146, schema.sql:149) stores only provider='razorpay', with no test/live marker. The only test/live awareness anywhere is preflight.ts:292,312. The balance comes from the ledger (services/wallet.ts:44-58), and top-up money becomes withdrawable after TOPUP_COOLING_DAYS=7 (wallet.ts:22, withdrawals.ts:41-75). So test-mode credits stay spendable and withdrawable after launch. The test sale and its TDS also stay permanently in the ledger, the admin money totals and the dry-run seller's statement, which won't reconcile with Razorpay. The balances sit in the founder's own test accounts, which limits outside harm; the ledger pollution is certain.

**Verifier's fix.** Docs only, in GO-LIVE step 6: run the dry run against a throwaway database (for example a second database on the same instance). When putting in the live keys, also point DATABASE_URL at the empty production database, run deploy.sh, then log in and grant admin again.

## deploy-4: The nightly backup cron line from backup.sh never runs on a fresh clone

- Severity: medium (auditor) → medium (verifier). Owner: integrator (deploy/docs).
- Where: `deploy/backup.sh` line 7

**Problem.** The cron line appends output to deploy/backups/backup.log. deploy/backups/ isn't in the repo (it's git-ignored), and only backup.sh itself creates it with mkdir -p. The shell opens the redirect before it runs the command. So if the founder adds the cron line without running backup.sh by hand first, sh fails with "Directory nonexistent" and backup.sh never runs. Ubuntu has no mail transfer agent, so cron throws the error away. GO-LIVE's Backups row (line 186) points at the cron line but never says to run the script once first. The hard-coded /home/ubuntu path is also wrong on DigitalOcean, where you log in as root.

**Failure scenario.** On a fresh server, the founder pastes the crontab line as shown. Every night the redirect fails: no dump and no log file. Months later the provider's restore isn't enough, and deploy/backups/ doesn't exist. I reproduced the redirect behaviour with sh: the job did not run.

**Auditor's fix.** Commit deploy/backups/.gitkeep, or log to a file outside the backups directory. Tell the founder to run deploy/backup.sh once by hand and check the log before adding the cron line, and to replace the /home/ubuntu path with their own.

**Verifier.** The cron line at deploy/backup.sh:7 appends to deploy/backups/backup.log. That folder is git-ignored (.gitignore:15) and absent from the repo (git ls-files deploy/). Only backup.sh:21 (`mkdir -p backups`) creates it, and neither deploy.sh nor anything else does. I reproduced it: with the folder missing, /bin/sh prints "No such file or directory" and dash prints "cannot create ...: Directory nonexistent"; neither runs the job (no marker file). Ubuntu has no mail transfer agent, so cron discards that output. GO-LIVE.md:186 points at the cron line and never says to run the script once first. /home/ubuntu is hard-coded, which is wrong for a root login such as DigitalOcean's. The provider's backups remain as the primary safety net, but the off-provider copy the guide promises silently never exists.

**Verifier's fix.** Log somewhere that always exists and use the user's own home: `30 3 * * * $HOME/boli/deploy/backup.sh >> $HOME/boli/deploy/backup.log 2>&1`. deploy/ always exists and *.log is git-ignored. Tell the founder to run deploy/backup.sh once by hand and check the output before adding the cron line.

## deploy-6: The restore instructions can't work as written

- Severity: medium (auditor) → medium (verifier). Owner: integrator (deploy/docs).
- Where: `deploy/backup.sh` line 10

**Problem.** First, $DATABASE_URL isn't set in the founder's shell. It exists only in production.env, which backup.sh reads internally. So `psql "$DATABASE_URL"` runs with an empty string and tries a local Unix socket inside the postgres:16 container. Second, even with the URL, it replays a plain pg_dump made without --clean into the live, non-empty database. Every CREATE TABLE fails with "already exists". Each table's COPY aborts on existing primary keys. psql without ON_ERROR_STOP keeps going and exits 0, so the restore looks finished.

**Failure scenario.** After a data incident, the founder stops the app and pastes the restore line. It fails with "connection to server on socket /var/run/postgresql/.s.PGSQL.5432 failed". After exporting DATABASE_URL by hand, the restore prints a stream of errors and leaves the live data mostly unchanged. The founder then starts the app on that state, believing it was restored.

**Auditor's fix.** Document restoring into a new, empty database: `docker run --rm -i postgres:16 psql -v ON_ERROR_STOP=1 "<new url>"`, check the result, then point DATABASE_URL at it and deploy. Or ship a deploy/restore.sh that reads DATABASE_URL from production.env, refuses a non-empty target, and uses ON_ERROR_STOP=1.

**Verifier.** The restore line is at deploy/backup.sh:10. DATABASE_URL exists only in production.env: backup.sh:15 reads it into a local, unexported shell variable, and nothing sources it. So `psql "$DATABASE_URL"` gets an empty string and tries the default Unix socket; locally, psql with an empty argument did exactly that. Even with a URL, the dump at backup.sh:25 is a plain pg_dump without --clean, aimed at the live database ("stop the app first"). Every CREATE fails with "already exists". Each COPY aborts on existing primary keys; every table has one (checked the migrations). psql without ON_ERROR_STOP exits 0. It's also worse than reported: the dump's `setval('public.ledger_entries_id_seq', <backup value>, true)` still runs and rewinds the sequence of ledger_entries, the only BIGSERIAL table (001_init.sql). Later ledger inserts, which every money movement makes, then fail with duplicate keys until the sequence catches up. Following these instructions in an incident does nothing useful and can break wallet operations.

**Verifier's fix.** Replace the comment with a restore into a new, empty database: create it at the provider, then run `gunzip -c deploy/backups/boli-XXXX.sql.gz | docker run --rm -i postgres:16 psql -v ON_ERROR_STOP=1 '<new database URL>'`. Check the result, set DATABASE_URL to the new database in production.env and run deploy/deploy.sh. Say never to restore into the live database.

## login-1: The documented DATABASE_URL setting (?sslmode=require) can't connect to AWS RDS, and neither preflight nor the boot error says how to fix it

- Severity: high (auditor) → medium (verifier). Owner: F1 + integrator (same as deploy-1).
- Where: `deploy/production.env.example` line 30

**Problem.** This sits next to my area (the env template and db/index.ts), but the founder meets it in the preflight. GO-LIVE.md:77 lists AWS RDS or Lightsail first. production.env.example:30 says "add ?sslmode=require if your provider asks for it". The installed pg-connection-string 2.14.1 treats sslmode=require as verify-full. I checked this locally: parse('...?sslmode=require').ssl returns {}, so rejectUnauthorized stays at its default of true. RDS server certificates chain to Amazon's private RDS root CA, which is not in Node's bundled trust store. RDS for PostgreSQL 15 and later also defaults to rds.force_ssl=1. So both documented options fail: without sslmode the server refuses the unencrypted connection, and with it the TLS handshake fails. explainDbError (db/index.ts:67) only explains the transaction-pooler case, so preflight.ts:234 prints the bare TLS error and the server won't boot.

**Failure scenario.** 1. The founder creates RDS PostgreSQL 16 in ap-south-1 with the default parameter group and pastes its URL.
2. deploy.sh's preflight shows "✗ Can't use the database: no pg_hba.conf entry for host ... no encryption".
3. The founder adds ?sslmode=require as the template says. Preflight now shows "✗ Can't use the database: self-signed certificate in certificate chain (SELF_SIGNED_CERT_IN_CHAIN)".
4. No document or message names a setting that works, so the deploy is blocked. Meanwhile the DATABASE_URL refusal message suggests ALLOW_PGLITE=1 (see the PGlite finding).

**Auditor's fix.** Best: put Amazon's RDS global CA bundle in the image and document sslrootcert=<bundle path>&sslmode=verify-full. Simpler: document ?sslmode=no-verify (pg-specific: encrypted, but the certificate isn't checked). Either way, have explainDbError and preflight recognise SELF_SIGNED_CERT_IN_CHAIN, UNABLE_TO_GET_ISSUER_CERT_LOCALLY and "no encryption", print that fix, and add a matching row to GO-LIVE's troubleshooting table.

**Verifier.** Code path checked. db/index.ts:89-103 passes DATABASE_URL straight to pg.Pool and sets no ssl option. In pg-connection-string 2.14.1 (index.js:77-78 and 139-151), sslmode=require is treated as an alias for verify-full. I ran parse(): '?sslmode=require' gives ssl={}, and '?sslmode=no-verify' gives {rejectUnauthorized:false}. pg/lib/connection.js:107-108 copies that object into tls.connect, so certificate verification stays on. Node 22.23.1's bundled trust store has 145 roots, including Amazon Root CA 1-4 but no RDS root. The Dockerfile (node:22-bookworm-slim) adds no NODE_EXTRA_CA_CERTS or sslrootcert. The AWS docs confirm rds.force_ssl defaults to 1 on RDS for PostgreSQL 15 and later ([AWS: Using SSL with a PostgreSQL DB instance](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.SSL.html), [AWS Database Blog](https://aws.amazon.com/blogs/database/enforcing-tls-and-managing-certificate-rotation-for-rds-and-amazon-aurora-postgresql/)). GO-LIVE.md:77 lists AWS RDS first, and production.env.example:30 offers only ?sslmode=require. The repo never mentions no-verify, sslrootcert or the RDS CA. explainDbError (db/index.ts:67-78) only recognises pooler errors, and both preflight.ts:234 and the boot path (app.ts:129) rely on it. The result: without sslmode the server refuses the unencrypted connection; with it the TLS chain check fails. deploy.sh stops at preflight (set -e) and nothing names a setting that works. (backup.sh's pg_dump uses libpq, which would accept require; only node-postgres verifies.) I rate it medium, not high: it fails loudly before launch, nothing leaks or is lost, and Supabase, also listed, connects without sslmode.

**Verifier's fix.** Docs: in production.env.example:30 and GO-LIVE.md:77, tell AWS RDS and Lightsail users to end the URL with ?sslmode=no-verify. That keeps the connection encrypted; node-postgres treats sslmode=require as verify-full, which fails against RDS's private CA. A stronger option is to commit Amazon's global-bundle.pem into the image and document ?sslmode=verify-full&sslrootcert=<path in image>. Code: make explainDbError also match /no encryption|SSL off|self[- ]signed certificate|unable to get local issuer/ and append that hint. preflight and boot both use explainDbError, so one change covers both.

## login-2: Anyone can lock any phone number out of login for an hour, repeatedly, from one IP

- Severity: medium (auditor) → medium (verifier). Owner: F1.
- Where: `server/src/routes/auth.ts` line 37

**Problem.** The 30 s cooldown and the 5-per-hour cap on code requests (REQUEST_RULES, lines 37-41) are keyed on the phone alone. Every request texts the stored code. A locked code (5 wrong attempts) is replaced on the next request. Wrong guesses from any network lock each code, and after 10 of them VERIFY_PHONE_RULE (lines 55, 150-159) refuses every verify for that phone, the correct code included, while a code is live. The comment at lines 33-35 says third parties on another network can't use these limits against the owner. For requests they can. SECURITY-9 in fix-verification-2026-11-12.md listed the request-quota lockout as remaining; only the verify throttle was changed. With SMS now wired in, the attack is live.

**Failure scenario.** Reproduced in-process with the app harness (scratch script $TMPDIR/boli-audit/lockout.mts):
1. From one IP, 5 code requests for the victim's number, 31 s apart. After each of the first two, 5 wrong guesses. That is about 2.5 minutes and 15 calls.
2. The victim's own request then gets 429 "Too many codes for this number. Try again in an hour." (retryAfter 3445 s).
3. The victim's verify with the code just texted to them gets 429 "Too many attempts".
4. The first two codes are locked, and the third expires about 5 minutes after the last resend. The victim can't log in until the first attacker request ages out, about an hour later.
5. Repeating this hourly keeps a seller or rival bidder locked out, and texts them 5 times an hour at the platform's cost.
Already signed-in sessions (30-day tokens) are unaffected; a new device or a logged-out user is blocked.

**Auditor's fix.** Key the 30 s cooldown and the tight hourly cap on (phone, ip), and keep only a looser per-phone ceiling (e.g. 10-15 per hour) against SMS bombing. Don't let wrong guesses from other networks block a correct code: scope VERIFY_PHONE_RULE to the guessing IP, or drop it, since 5 attempts per code and at most 5 codes per hour already cap brute force at about 25 guesses per hour. Add a CAPTCHA (e.g. Turnstile) once a phone sees repeated requests. Correct the comment at lines 33-35.

**Verifier.** I reproduced it independently with the app harness and a fake MSG91 transport ($TMPDIR/verify-login/otp.mts). One IP made 15 calls: 5 code requests 31 s apart, and 5 wrong guesses after each of the first two. Results for the victim: their own request got 429 'Too many codes for this number' (retry 3445 s). Their verify with the code just texted to them got 429 'Too many attempts' (retry 445 s). They were still refused at about 10 minutes, after that code had expired, and first succeeded at t+61 min. Code: REQUEST_RULES (auth.ts:37-41) are keyed on the phone only. A resend texts the stored code (113-124). Five wrong guesses lock a code (163-172), and the next request issues a fresh one. VERIFY_PHONE_RULE (55-57, 150-159, 175) refuses every verify while a code is live, and the attacker can create that state just by requesting a code. The comments at 33-35 and 50-54 say third parties can't do this. fix-verification-2026-11-12.md:470-472 already listed this request-quota lockout as remaining. No later round or accepted-list item covers it. Medium: the attack needs the victim's number, ~15 calls an hour keep it going, and the victim also gets 5 texts an hour at the platform's cost. Signed-in sessions (30-day tokens) are unaffected.

**Verifier's fix.** Key 'otp-req-phone-cooldown' and 'otp-req-phone' on 'phone+ip'. Add a looser per-phone ceiling (about 15 an hour) only as protection against SMS bombing. Key VERIFY_PHONE_RULE on 'phone+ip' as well, or drop it: the 5 attempts per code and the per-phone code limit already bound guessing. Correct the comments at auth.ts:33-35 and 50-54. This stops a single-IP attacker. An attacker with several IPs can still use up the per-phone ceiling; closing that needs a challenge (e.g. Turnstile) on /otp/request once a phone sees requests from several IPs.

## runtime-3: Caddy's active health check on /api/ready turns a 2-second database stall into a ~15-second site-wide 503

- Severity: medium (auditor) → medium (verifier). Owner: integrator (deploy/docs).
- Where: `deploy/Caddyfile` line 13

**Problem.** There is only one upstream, so the active health check (health_uri /api/ready, health_interval 15s) can never fail over; it can only take the whole site offline.
- With Caddy's defaults (health_fails 1, health_passes 1, lb_try_duration 0), one failed check marks app:8080 unhealthy until the next passing check, 15 s later. Meanwhile every request gets an immediate 503 'no upstreams available'.
- /api/ready (server/src/app.ts:259-262) answers 503 whenever `SELECT 1` takes more than 2 s. A queue on the shared pool is enough: PG_POOL_MAX defaults to 10, and the engine lock keeps one connection checked out for the life of the process.
The intended 503 (draining) is fine; this one is a side effect.

**Failure scenario.** 1. A seller goes live and 'show live' pushes bring a burst of page loads, plus Socket.IO handshakes that each read users and write last_ip / user_devices.
2. The pool queue passes 2 s at one of the 15 s checks.
3. For about 15 s, Caddy returns an empty 503 for the SPA shell, the assets, every API call, Socket.IO polling and new WebSocket handshakes.
4. Viewers who just tapped the push get an error page, and clients retry together, which can fail the next check too.
Bidders already on a WebSocket keep working; everyone else is locked out at the busiest moment. The reconnect storm after a restart can trigger the same loop.

**Auditor's fix.** - Drop health_uri/health_interval: with one upstream, dial errors are enough. Or point the check at /api/health.
- If a readiness gate is wanted, use health_fails 3 plus lb_try_duration 10s, so requests wait for a recovering upstream instead of failing at once.
- Keep /api/ready for the uptime monitor and the Docker HEALTHCHECK.

**Verifier.** Caddy's side:
- deploy/Caddyfile:12-15 runs an active check on /api/ready every 15 s against a single upstream.
- Caddy's reverse_proxy docs: health_uri enables active checks; health_fails and health_passes default to 1; lb_try_duration and lb_retries default to 0.
- Caddy v2.8.4 reverseproxy.go: when Select() returns nil (the only upstream is unhealthy), it sets caddyhttp.Error(503, errNoUpstream "no upstreams available"). tryAgain returns false when TryDuration == 0 && Retries == 0.
- So one failed check means every new request gets an immediate 503 until the next passing check, up to 15 s later. That covers the SPA shell, static assets that never touch the DB, the API, Socket.IO polling and new WebSocket handshakes. With one upstream there is no failover to gain.
The app's side:
- server/src/app.ts:259-266 answers 503 when SELECT 1 doesn't finish within 2 s. Time spent waiting in the pool queue counts toward that.
- The pool is max 10 by default (config.ts:392, db/index.ts:91), and tryLock (db/index.ts:143-168) keeps one client checked out for the engine lock, leaving 9.
- Each logged-in socket connect runs about 4 queries (realtime/socket.ts:253-312: auth lookup, identity re-check, last_ip update, recordDevice) plus show:join.
- So a burst after a 'show live' push, especially with the cross-provider VM/DB pairing GO-LIVE allows, or any DB/network blip over 2 s that overlaps a check, turns a short slowdown into a site-wide 503 of up to 15 s.
Other notes:
- Bids go over the socket (socket.ts:514; the client tries websocket first, web/src/lib/socket.ts:128), so bidders already connected keep working, as the auditor says.
- Deploys get worse as well. The draining 503 makes Caddy send empty 503s for GETs the draining app would still serve, and there is up to another 15 s of 503 after the new container is ready.
- The Docker HEALTHCHECK (Dockerfile:36-37) is separate and unaffected.

**Verifier's fix.** Delete `health_uri /api/ready` and `health_interval 15s` from deploy/Caddyfile:12-15 and keep a plain `reverse_proxy app:8080`. With one upstream, active checks can't fail over and only add 503 windows. Keep /api/ready for the Docker HEALTHCHECK, deploy.sh's readiness wait and the uptime monitor. Optional: `lb_try_duration 5s` so requests ride out a brief restart. Don't just repoint the check to /api/health: a failed dial during a restart would still add up to 15 s of 503 after the app is back.

## firstlaunch-3: A live show with only the host's Studio connected is ended after 30 idle minutes instead of 60, and the replacement show doesn't notify followers

- Severity: medium (auditor) → medium (verifier). Owner: F1.
- Where: `server/src/services/jobs.ts` line 144

**Problem.** The stale-show step is meant to double the idle limit 'while anyone (the host's Studio included) is connected to the room' (comment, lines 114-115). It decides with ctx.viewerCount(), which leaves the host out by design (app.ts:183, socket.ts:166-179). A scratch run confirmed it: the host joined the room, the show had been live 31 minutes with no activity, viewerCount() returned 0 and runJobsOnce ended the show. engine-races.test.ts stubs viewerCount, so the host-only case is never tested.

**Failure scenario.** In the first days audiences are tiny. A founding seller goes live, or goes live early to set up, and talks on camera. No viewer joins and nothing is typed or started for 30 minutes, so the job ends the show ('nothing happened in it for 30 minutes'). Its pending lots are left in an ended show and must be relisted one by one. If the seller goes live with a replacement show within 2 hours, notifyShowLive (notifications.ts:136) skips every follower under its 2-hour anti-spam rule, so nobody hears about the new show.

**Auditor's fix.** Count a connected host as presence for the doubled window, for example with a hostConnected(showId) check from the realtime layer. Also exclude shows that were auto-ended from the 2-hour follower suppression.

**Verifier.** jobs.ts:137-145 picks the doubled idle window only when ctx.viewerCount(s.id) > 0. In the real app that is realtime.viewerCount (app.ts:184), which skips the host (socket.ts:166-179; hostOf is set on any join at socket.ts:437). The comment at jobs.ts:114-115 says the host's Studio should count. engine-races.test.ts:158 stubs viewerCount, so the host-only case is never tested. I ran a scratch vitest ($TMPDIR/boli-verify/host-idle.test.ts) with makeApp, FakeIo and two live shows started 31 minutes ago. Host only: viewerCount=0 and runJobsOnce ended the show. Host plus one viewer: viewerCount=1 and the show stayed live. autoEndShow/closeShow (shows.ts:155-232) leave pending lots in the ended show, and they can only be relisted one at a time (seller.ts:820-864). The follower half of the finding is designed behaviour, not a defect. The 2-hour suppression in notifications.ts:136 is the documented 'no X is LIVE spam from restarting shows' rule, and those followers were already told about the first show.

**Verifier's fix.** Count a connected host as presence. For example, add roomOccupied(showId) to Realtime (true when the show room has any socket), expose it on ctx, and use it in jobs.ts in place of viewers > 0 when choosing 2 x IDLE_LIVE_SHOW_MINUTES. Leave the follower suppression as is.

## deploy-2: ALLOW_PGLITE=1, which the server offers for a single-VM pilot, keeps the whole database in the container layer, and the next deploy wipes it

- Severity: high (auditor) → low (verifier). Owner: F1.
- Where: `server/src/config.ts` line 491

**Problem.** With no DATABASE_URL, production refuses to boot and its message says to "set ALLOW_PGLITE=1 only for a single-VM pilot with a persistent disk". .env.example:93 says the same. It also lists PGLITE_DIR under "dev only (ignored in production)", but config.ts:393 reads it in every mode. In this kit the default PGLITE_DIR resolves to /app/server/data/pglite, inside the container's writable layer. The Dockerfile and compose mount a volume only at /data/uploads (docker-compose.yml:20). Preflight only shows a ⚠. deploy.sh's `docker compose up -d` recreates the container on every image change, which deletes that layer.

**Failure scenario.** A founder without managed Postgres yet, or stuck on the first finding, follows the server's message and sets ALLOW_PGLITE=1 ("the VM has a persistent disk"). Preflight shows ⚠, the site runs, and users top up and place orders. The next `git pull && deploy/deploy.sh` recreates the app container and opens a new, empty PGlite. Every account, wallet balance, order and ledger row is gone, with no warning. Before that, `docker compose exec app npm run admin -- grant` already refuses because the running server holds postmaster.pid. `docker compose run --rm app npm run admin ...` opens a different, empty database, so the founder can't even make themselves admin.

**Auditor's fix.** Set PGLITE_DIR=/data/pglite in the image and mount the volume at /data instead of /data/uploads. Alternatively, refuse ALLOW_PGLITE in production unless PGLITE_DIR is on a mounted volume. Make preflight show ✗ for PGlite inside a container when its folder isn't a mount. Correct the .env.example note that says PGLITE_DIR is ignored in production.

**Verifier.** The mechanism is real. config.ts:490-491 offers ALLOW_PGLITE=1 "for a single-VM pilot with a persistent disk". config.ts:393 reads PGLITE_DIR in every mode, which contradicts .env.example:95-98 ("dev only (ignored in production)"). The default resolves against SERVER_ROOT=/app/server (config.ts:14,315) to /app/server/data/pglite, inside the container's writable layer. Only /data/uploads is a volume (docker-compose.yml:19-20). deploy.sh:71 `up -d` recreates the container whenever the image changes, which starts a fresh, empty PGlite. Preflight only warns (preflight.ts:185-186). The data-loss scenario is much less likely than claimed, though. PGlite holds postmaster.pid while open (I tested 0.5.16), so `exec app npm run admin -- grant` refuses (cli/admin.ts:181-205), and `run --rm` gets a new, empty layer. admin.ts:127 is the only way to grant admin (grep), so this pilot can never get an admin. No admin means no seller approvals, so no shows or orders: the founder hits a wall at GO-LIVE step 5, before real money builds up. The documented path also requires Postgres (GO-LIVE:77, production.env.example:27). What remains is a misleading message, a wrong .env.example note and a trap. Side note: during this check I briefly copied a scratch script into server/ and deleted it seconds later; git status is clean.

**Verifier's fix.** Stop offering ALLOW_PGLITE in the Docker kit. Reword the config.ts:491 message, or make preflight show ✗ when ALLOW_PGLITE=1 and PGLITE_DIR is still the in-image default. Correct the .env.example note: PGLITE_DIR is read in production. To actually support it, add a separate named volume plus `ENV PGLITE_DIR=/data/pglite`. Never put it inside UPLOADS_DIR: storage.ts:44 serves that folder with express.static, which would publish the database files under /uploads/.

## deploy-5: Compose cuts unquoted env values at ' #', so an address like 'Door #4, ...' is silently truncated on legal pages, receipts and statements

- Severity: medium (auditor) → low (verifier). Owner: integrator (deploy/docs).
- Where: `deploy/production.env.example` line 4

**Problem.** The template says "Docker reads everything after '=' as the value" and "Paste values as they are, without quotes". Compose's env_file parser actually treats ' #' in an unquoted value as the start of a comment. I checked with docker compose config (Compose v5.5.0). `COMPANY_ADDRESS=No. 12, Door #4, 3rd Cross, Indiranagar, Bengaluru 560038` became "No. 12, Door", and `Plot 7 # Survey 45, Pune` became "Plot 7". The truncated value passes config validation, preflight and smoke.mjs.

**Failure scenario.** A Bengaluru registered address with a '#' door or plot number in the middle of the line becomes "No. 12, Door" on /contact, the legal pages, every order receipt and every seller statement. The E-Commerce Rules disclosure is wrong, Razorpay's KYC reviewers see an incomplete address, and no check flags it.

**Auditor's fix.** Fix the sentence. Say that values containing ' #' or $ go in single quotes, with an example: COMPANY_ADDRESS='...'. Have deploy.sh warn about unquoted lines that contain ' #'. Optionally have preflight warn when COMPANY_ADDRESS has no 6-digit PIN code.

**Verifier.** I checked locally with Docker Compose v5.5.0 (`docker compose config` on an env_file). `COMPANY_ADDRESS=No. 12, Door #4, 3rd Cross...` became "No. 12, Door". The common Bengaluru form `2nd Floor, #12, 1st Main Road...` became "2nd Floor,", and `Plot 7 # Survey 45` became "Plot 7". A leading `#12, ...` and `Flat#4` survive, and single or double quotes keep the whole value. So production.env.example:4-5 ("Docker reads everything after '=' as the value... without quotes") is wrong. config.ts:257,280 only check the length and the placeholder, so preflight passes. I lowered the severity because the address is rendered live from config (routes/orders.ts:131, seller.ts:456, public.ts:65; PrintDoc.tsx:107; Contact.tsx:88): a corrected env fixes every page and receipt retroactively. The truncation is also visible on the receipt the founder checks in GO-LIVE step 6.

**Verifier's fix.** Correct production.env.example:4-5: an unquoted value is cut at ' #' (space then #), so put any value containing ' #' or $ in single quotes, e.g. COMPANY_ADDRESS='2nd Floor, #12, 1st Main Road, Bengaluru 560034'. Optionally, have deploy.sh warn about unquoted lines that contain ' #'.

## deploy-7: Photos and dispute evidence on the disk volume aren't covered by any backup

- Severity: low (auditor) → low (verifier). Owner: integrator (deploy/docs).
- Where: `docs/GO-LIVE.md` line 186

**Problem.** GO-LIVE (line 81) says skipping S3 for a pilot is fine: "photos then stay on the server's disk volume". The Backups row covers only the database, and backup.sh dumps only Postgres. The boli_uploads volume holds lot photos, show covers and dispute evidence photos. Nothing in the kit backs it up; the only mention is "back the volume up" in the env template.

**Failure scenario.** A pilot runs without S3, and the VM disk is lost or the instance is deleted. The database comes back from the provider's backups, but every /uploads/<uuid>.jpg is gone. Images are broken across shows and orders, and the evidence for open disputes is lost.

**Auditor's fix.** Add the volume to backup.sh, for example `docker run --rm -v boli_uploads:/u -v "$PWD/backups:/b" busybox tar czf /b/uploads-DATE.tgz -C /u .`, and mention it in the Backups row. Or require S3/R2 before taking real money.

**Verifier.** GO-LIVE.md:81 says skipping S3 is fine for a pilot ("photos then stay on the server's disk volume"). The Backups row (GO-LIVE:186) and backup.sh:25 cover only Postgres. The named volume `uploads` (boli_uploads; docker-compose.yml:19-20,51), served from UPLOADS_DIR (services/storage.ts:34-45), holds lot photos, covers and dispute evidence. The only nod is "back the volume up" in production.env.example:76-77, with no method, and VM snapshots aren't mentioned anywhere. Losing the VM disk loses every local upload, including evidence for open disputes. The database is unaffected.

**Verifier's fix.** Add one archive step to backup.sh and mention it in the Backups row, e.g. `docker run --rm -v boli_uploads:/u:ro -v "$PWD/backups:/b" busybox tar czf /b/uploads-$(date +%Y%m%d).tgz -C /u .` Or tell the founder to turn on the provider's VM snapshots. Or require S3/R2 before taking real money.

## deploy-8: Caddy's active health check on /api/ready turns a 2-second database stall into a 15-second full-site 503

- Severity: low (auditor) → low (verifier). Owner: integrator (deploy/docs).
- Where: `deploy/Caddyfile` line 13

**Problem.** There is only one upstream, with health_uri /api/ready and health_interval 15s. By Caddy's defaults, one failed check marks the upstream down and one passing check marks it up. /api/ready returns 503 whenever SELECT 1 takes more than 2 s (app.ts:262). Caddy then refuses every request until the next passing check up to 15 s later. That includes the app shell and assets, Socket.IO polling, new WebSocket connections and Razorpay webhooks. The same mechanism adds up to 15 s of 503s after every deploy, even once the new container is ready.

**Failure scenario.** During a busy show, the database pool briefly fills up (9 usable connections, because the engine lock holds one permanently), or the managed database has a short blip. One /api/ready check times out. For about 15 s, every page load, reconnecting viewer and polling client gets 503 "no upstreams available", even though the app recovered after 2 s.

**Auditor's fix.** Drop the active health check: with one upstream there is nothing to fail over to. Or probe /api/health instead, or set `health_fails 3` with a shorter interval. Keep readiness checks for deploy.sh and the uptime monitor.

**Verifier.** deploy/Caddyfile:12-15 defines one upstream with an active check on `health_uri /api/ready` every 15 s. Caddy's defaults are health_fails 1, health_passes 1 and lb_try_duration 0, so a single failed check marks the only upstream down. Every request then gets a 503 ("no upstreams available") until the next passing check, up to 15 s later. /api/ready returns 503 whenever SELECT 1 takes more than 2 s (server/src/app.ts:259-266), for example when the pool is busy (PG_POOL_MAX 10, with one connection held by the engine lock, db/index.ts:143-167) or during a short database blip. The health state belongs to the upstream "app:8080", so it survives container recreation and adds up to 15 s of 503s after a deploy. Already-open WebSockets keep working, which limits the impact to new page loads, polling and reconnects.

**Verifier's fix.** Delete the `health_uri` and `health_interval` lines: with a single upstream there's nothing to fail over to. Readiness stays checked by deploy.sh and the uptime monitor.

## deploy-9: The live-show guard runs before a multi-minute build, not right before the restart

- Severity: low (auditor) → low (verifier). Owner: integrator (deploy/docs).
- Where: `deploy/deploy.sh` line 48

**Problem.** The /api/home live-show check runs before `docker compose build app` (npm ci, tsc and vite build on 2 vCPU) and before the preflight. `docker compose up -d` on line 71 restarts the app minutes later without checking again.

**Failure scenario.** The founder starts an update at 19:57 and the guard sees no live shows. Build and preflight finish at 20:02, but a seller went live at 20:00. `up -d` stops the server mid-lot: the current lot is paused and its bids are released, which is exactly what the guard is meant to prevent.

**Auditor's fix.** Run the live check again immediately before `docker compose up -d`, and keep the early check so the script fails fast.

**Verifier.** In deploy/deploy.sh the /api/home live-show guard (lines 48-60) runs before `docker compose build app` (line 63: npm ci when manifests change, then the vite build) and before preflight (line 67). `docker compose up -d` (line 71) restarts the server without checking again. A show that goes live during that window, minutes on a 2 vCPU server, is cut mid-lot, which is exactly what the guard exists to prevent (deploy.sh:56-57).

**Verifier's fix.** Run the same live check again immediately before `docker compose up -d`. Keep the early check so the script fails fast.

## deploy-10: The documented Restart doesn't apply production.env edits, but the troubleshooting rows rely on editing settings

- Severity: low (auditor) → low (verifier). Owner: integrator (deploy/docs).
- Where: `docs/GO-LIVE.md` line 188

**Problem.** `docker compose restart app` restarts the same container with its old environment. Changes to env_file only take effect when the container is recreated, by deploy.sh or `docker compose up -d`. GO-LIVE lists Restart under "Running it". Troubleshooting rows such as "No video in shows → The LIVEKIT_* values" never say how to apply a corrected value.

**Failure scenario.** The founder fixes LIVEKIT_API_SECRET or an SMS key in production.env and runs the documented restart. The container keeps the old values, so there's still no video or SMS, and the founder concludes the new value is wrong too.

**Auditor's fix.** Say that after editing production.env you run deploy/deploy.sh (or `docker compose -f deploy/docker-compose.yml up -d`), and that restart keeps the old settings.

**Verifier.** GO-LIVE.md:188 lists `docker compose ... restart app`, and the docker-compose.yml:4 header lists it as a day-to-day command. Restart keeps the existing container and its creation-time environment; env_file changes only apply when the container is recreated (`up -d`, which deploy.sh:71 runs). Only the first troubleshooting row (GO-LIVE:199) says to run deploy.sh again. The LiveKit, SMS template and Razorpay secret rows (GO-LIVE:201-204) don't say how to apply a corrected value, so the documented Restart is the obvious and wrong choice.

**Verifier's fix.** In the Restart row, say that after editing production.env you run deploy/deploy.sh (or `docker compose -f deploy/docker-compose.yml up -d`), and that `restart` keeps the old settings.

## deploy-11: After the documented rollback, the documented update command fails

- Severity: low (auditor) → low (verifier). Owner: integrator (deploy/docs).
- Where: `docs/GO-LIVE.md` line 185

**Problem.** The Roll back row uses `git checkout <last good commit>`, which leaves the clone on a detached HEAD. The Ship an update row is `git pull && deploy/deploy.sh`. git pull refuses on a detached HEAD ("You are not currently on a branch"), so the `&&` skips the deploy.

**Failure scenario.** The founder rolls back during an incident. A fix is pushed, and the founder runs the documented update line. git prints an error, nothing deploys, and the bad state stays live while they work out git.

**Auditor's fix.** Document the next update as `git checkout main && git pull && deploy/deploy.sh`, or add a note to the Roll back row to return to main before the next update.

**Verifier.** The Roll back row (GO-LIVE.md:185) uses `git checkout <last good commit>`, which leaves a detached HEAD. The Ship an update row (GO-LIVE.md:184) is `git pull && deploy/deploy.sh`. I reproduced it in a scratch repo: on a detached HEAD, git pull prints "You are not currently on a branch" and exits 1, so `&&` skips the deploy. The repo's branch is main.

**Verifier's fix.** Add to the Roll back row: before the next update, run `git checkout main` (or write the update as `git checkout main && git pull && deploy/deploy.sh`).

## login-3: Failed SMS sends use up the per-phone hourly quota, so users stay locked out for up to an hour after the provider recovers

- Severity: medium (auditor) → low (verifier). Owner: F1.
- Where: `server/src/routes/auth.ts` line 102

**Problem.** enforce(REQUEST_RULES) records the 30 s cooldown, the 5-per-hour per-phone cap and the per-IP count before sendOtp runs (line 102). When the provider refuses (MSG91 HTTP 200 with type "error", such as "Insufficient balance", any 4xx/5xx, or 2Factor Status Error) or times out, the 502 path (lines 122-133) leaves every hit recorded. The answer tells the user "Try again in a minute", so users retry and spend the quota while nothing was sent.

**Failure scenario.** Reproduced with $TMPDIR/boli-audit/failed-sends.mts:
1. MSG91 answers {"type":"error","message":"Insufficient balance"}.
2. A user tries 5 times, 31 s apart, and gets 502 SMS_FAILED each time.
3. The founder tops up the balance.
4. The user's 6th try gets 429 "Too many codes for this number. Try again in an hour." (retryAfter 3445 s).
On launch day, if the balance runs out, everyone who retried stays locked out for up to an hour after the fix.

**Auditor's fix.** Keep the 30 s cooldown, but record the hourly per-phone hit only after the provider has accepted the text. Alternatively, undo the hit on a definitive refusal (HTTP status of 400 or more, or type "error"), and keep counting timeouts and status 0, because that text may still arrive. RateLimiter needs either an un-record method or a record-after-send pattern for this.

**Verifier.** enforce() records the cooldown, the hourly per-phone count and the per-IP count (auth.ts:97, called at 102) before sendOtp runs (124). The 502 path (125-133) undoes none of them. I reproduced it with MSG91 answering HTTP 503, not the auditor's 'Insufficient balance' body. Five tries 31 s apart each got 502 SMS_FAILED. Once the provider recovered, the next try got 429 'Too many codes for this number' (retry 3445 s), and a code sat stored and live that was never sent. Severity is lower than claimed because the headline trigger contradicts the repo's own live observation (preflight.ts:268-273, sms.ts:147-149): MSG91 answers type 'success' even for a made-up key and template id, and only checks the balance and DLT template afterwards. A balance that runs out therefore gives 200s, not 502s, and those users use up the quota whatever this fix does. What does reach the 502 path: provider HTTP errors or outages, 2Factor's immediate errors, and timeouts or network errors. Timeouts should keep counting, since the text may still arrive. A user only gets stuck by retrying 5 times at 30 s or more apart; faster presses are refused by the cooldown without being recorded. The counters are in memory and clear when the app restarts.

**Verifier's fix.** Keep recording the 30 s cooldown before the send. For 'otp-req-phone', either record the hit only after sendOtp resolves (the cooldown already serialises requests for the same phone), or add RateLimiter.unrecord(rule, key) and call it in the catch block when err instanceof SmsError && err.status > 0. Status > 0 means the provider answered with a refusal, including MSG91's HTTP 200 type 'error'. Status 0 means a timeout or network error, and that hit should stay.

## login-4: ALLOW_PGLITE=1, which the DATABASE_URL error message suggests, puts the whole database inside the container, and the next deploy.sh deletes it

- Severity: medium (auditor) → low (verifier). Owner: F1.
- Where: `server/src/config.ts` line 491

**Problem.** When DATABASE_URL is missing, the refusal message (shown by both the server and preflight) says "set ALLOW_PGLITE=1 only for a single-VM pilot with a persistent disk", which describes the founder's setup exactly. In the image, PGLITE_DIR defaults to ./data/pglite (config.ts:393), which resolves to /app/server/data/pglite. That is in the container's writable layer: docker-compose.yml only mounts a volume at /data/uploads. Config accepts this, and preflight only shows a ⚠ (preflight.ts:186). deploy.sh rebuilds the image, and 'docker compose up -d' recreates the container on every code update, discarding that layer.

The admin CLI can't work in this setup either. 'exec' is refused while the server holds postmaster.pid. 'run --rm' gets a fresh container with an empty folder, so the CLI reports no tables. backup.sh exits with "DATABASE_URL is not set".

**Failure scenario.** 1. The founder can't get managed Postgres to connect (see the first finding) or hasn't paid for it yet. Preflight says DATABASE_URL is required and suggests ALLOW_PGLITE=1 for a single-VM pilot.
2. They add ALLOW_PGLITE=1 and run a pilot with real sellers and wallet top-ups. No backups are made.
3. A week later they run 'git pull && deploy/deploy.sh'. The new container starts on an empty database.
4. Every account, wallet balance, order and ledger row is gone, and the smoke test still passes on the empty database.

**Auditor's fix.** In production with ALLOW_PGLITE=1, require an explicit absolute PGLITE_DIR and refuse the default relative path. Or detect a container (/.dockerenv) and refuse unless PGLITE_DIR is on a mounted volume. Remove the ALLOW_PGLITE hint from the DATABASE_URL message, or say it doesn't apply to the Docker deploy. Make preflight show ✗ when PGlite would live in the container layer. Alternatively, mount a /data volume in Compose and set PGLITE_DIR=/data/pglite in the Dockerfile.

**Verifier.** The mechanism is real. config.ts:393 and :315 resolve the default PGLITE_DIR to /app/server/data/pglite (SERVER_ROOT is /app/server, per the Dockerfile's WORKDIR and COPY). docker-compose.yml:19-20 mounts only /data/uploads, and .dockerignore excludes server/data. deploy.sh:63,71 rebuild the image and run 'up -d', which recreates the container whenever the image or production.env changes, including GO-LIVE step 6's redeploy with live keys. That discards the database, and migrations run on an empty one. config.ts:490-491 suggests ALLOW_PGLITE=1 'for a single-VM pilot with a persistent disk'. preflight.ts:185-186 only warns, and .env.example:98 even lists PGLITE_DIR as 'dev only (ignored in production)'. The impact is overstated, though, because the documented flow dead-ends before a real pilot can exist. I checked with a scratch script that PGlite holds postmaster.pid while it is open. So GO-LIVE step 5's 'exec app npm run admin -- grant' is refused by pgliteInUse (admin.ts:181-205). 'run --rm' opens an empty folder and prints 'no Boli tables yet' (admin.ts:91-93). admin.ts:1 says this CLI is the only way to make the first admin. Without one, no seller can be approved, so shows, orders and ledger rows can't build up. What can be lost is accounts and any wallet top-ups, and the founder hits a visible (if confusing) error at step 5 first.

**Verifier's fix.** Remove the ALLOW_PGLITE suggestion from the message at config.ts:491; point to managed Postgres (GO-LIVE step 2) instead. In production with ALLOW_PGLITE=1, refuse to boot unless PGLITE_DIR is set explicitly to an absolute path, so the container-layer default can't be picked by accident. Correct .env.example:98.

## login-5: Preflight and .env.example give the wrong text for the DLT template (##OTP## instead of {#var#}), and GO-LIVE invites pasting the DLT template ID

- Severity: low (auditor) → low (verifier). Owner: F1 (preflight, .env.example, test) + integrator (GO-LIVE).
- Where: `server/src/cli/preflight.ts` line 248

**Problem.** Preflight prints "The OTP template registered on the DLT portal must read: ##OTP## is your Boli login code...", and .env.example:43-44 says the same. On DLT portals the variable is written {#var#}, which GO-LIVE.md:78 gets right; ##OTP## is MSG91's own placeholder. A DLT template registered with a literal ##OTP## never matches a real code, so carriers drop every login text. The server can't see this: by the code's own comment, MSG91 answers success and checks later, so it logs nothing.

Separately, GO-LIVE.md:78 ends the MSG91 step with "with its DLT template ID", right next to the variable name MSG91_OTP_TEMPLATE_ID. That invites pasting the 19-digit DLT ID where MSG91's own template ID belongs, with the same silent result.

**Failure scenario.** DLT rejects the first submission, and the founder re-registers using the text preflight printed (or from .env.example). The approved template contains a literal "##OTP##", so every OTP text fails carrier scrubbing. Login requests return 200, the codes are stored, nothing arrives, and the server logs show nothing.

**Auditor's fix.** Print both texts, labelled: the DLT portal text "{#var#} is your Boli login code..." and the MSG91 OTP template "##OTP## is your Boli login code...". Fix .env.example to match. In GO-LIVE and production.env.example, say MSG91_OTP_TEMPLATE_ID is the template ID MSG91 shows, not the DLT template ID. Optionally, smsFromEnv could reject an all-digit 19-character value with that explanation.

**Verifier.** Only the first half holds. preflight.ts:248 prints 'The OTP template registered on the DLT portal must read: ##OTP## is your Boli login code…' (OTP_SMS_TEMPLATE, sms.ts:17), and golive.test.ts:601 pins that line. .env.example:43-44 says to register that same text 'on a DLT portal and with the provider', and README.md:143 sends readers to .env.example for the DLT template text. The repo's own GO-LIVE.md:78 says the DLT text uses {#var#} and that only MSG91's copy uses ##OTP##. That in-repo contradiction is the concrete evidence, so this is not a third-party-format claim. A DLT template approved with a literal '##OTP##' never matches a real code, so carriers drop the texts, and fixing it means another 1-2 weeks of DLT review. GO-LIVE step 5's real-SMS test would catch it, not production users. Low, because GO-LIVE, the main path, gives the right text. The second half (pasting the DLT template ID into MSG91_OTP_TEMPLATE_ID) rests only on MSG91's ID format from third-party docs, with no evidence in the repo. That is on the accepted list. .env.example:48 already says 'in MSG91', and step 5's real-SMS test would catch a wrong ID. I set it aside.

**Verifier's fix.** Change preflight.ts:248 to label the text as the DLT portal's and show it with {#var#} in place of the code; build it as OTP_SMS_TEMPLATE.replace('##OTP##', '{#var#}') and add that the provider's copy writes ##OTP## there. In .env.example:43-44, give both texts, each labelled with where it goes. Update the expected line in golive.test.ts:601.

## round5-2: Lookbehind regex in LegalName.tsx is a parse error on iOS < 16.4: /seller and /seller/apply never load there

- Severity: medium (auditor) → low (verifier). Owner: integrator (fixed).
- Where: `web/src/components/seller/LegalName.tsx` line 14

**Problem.** `const EDGE_END = /(?:\s|(?<!\p{M})[‌‍])+$/u;` uses a lookbehind assertion, which WebKit only supports from Safari/iOS 16.4. Vite does not lower it: the built chunk web/dist/assets/LegalName-*.js contains the literal unchanged. It is the only lookbehind anywhere in the bundle; the main chunk has none and no class static blocks. The LegalName chunk is statically imported by the Dashboard chunk (route /seller, the seller hub) and the Apply chunk (/seller/apply). On iOS 15.x and 16.0-16.3 the whole module fails to parse ("Invalid regular expression: invalid group specifier name"). On iOS every browser uses WebKit, so Chrome and Firefox there fail too. This is a round-5 regression. The app otherwise supports old iOS: it only tells those users to update to 16.4 for push.

**Failure scenario.** A seller on an iPhone 7 / 6s / SE (1st gen) or iPad Air 2 (maximum iOS 15.8) opens /seller or taps 'Start selling' (/seller/apply). The dynamic import rejects with a SyntaxError and `vite:preloadError` reloads the page once. The second attempt shows the route error screen ('Something went wrong'), and 'Try again' fails the same way. The seller can't apply, and an approved seller can't reach the dashboard, until they change device.

**Auditor's fix.** Drop the lookbehind: use the same linear end-trim loop as the server fix, or a capture-group regex with no lookbehind. Add a check (unit test or build step) that no `(?<=`/`(?<!` reaches web/src. Alternatively set an explicit `build.target` and test on Safari 15. Note that Vite 8's default target is safari16.4, so the toolchain will not flag this.

**Verifier.** web/src/components/seller/LegalName.tsx:14 has a lookbehind (`(?<!\p{M})`). The round 4 version had none (`git show cb3fccc`).

The build ships it unchanged:
- web/dist/assets/LegalName-BgV2XPd5.js (built 23:01, after the 21:00 source edit) contains the literal as written.
- It is the only built chunk with `(?<!` or `(?<=`.
- Apply-CjC0D2Hk.js and Dashboard-CTsyvO08.js import it statically (`import{...}from"./LegalName-BgV2XPd5.js"`). Those are the lazy routes at App.tsx:26-27.
- Vite 8.3.8's default target is `['chrome111','edge111','firefox114','safari16.4','ios16.4']` (node_modules/vite/dist/node/chunks/node.js:722), and web/vite.config.ts sets no target, so nothing flags or lowers it.
- WebKit only added lookbehind in 16.4. An invalid regex literal is a parse-time SyntaxError, so the whole module graph for /seller and /seller/apply fails on iOS/iPadOS below 16.4, in every browser there.

The app does serve old iOS:
- PushPrompt.tsx:126-128 tells installed-app users on old iOS to update only for push.
- The Tailwind 4.3.5 CSS ships `@supports` fallbacks for Safari below 16.4.
- No doc sets a browser floor.
- Nothing else in the bundle needs 16.4 (no class static blocks, no v-flag regexes). StudioChat.tsx:39 uses `.at()`, which needs 15.4; that is older and limited to the Studio.

On severity: medium overstates it. Only iOS/iPadOS below 16.4 is affected: devices stuck on 15.x (iPhone 6s/7/SE1, iPad Air 2, iPad mini 4) or never updated past 16.0-16.3. Only the seller apply and dashboard routes break. Buyers and all Android users are unaffected. It is a real regression, but the affected group is small.

**Verifier's fix.** Remove the lookbehind in LegalName.tsx:
- `const EDGE_END = /(\p{M}[‌‍])?[\s‌‍]*$/u;`
- in `cleanLegalName`, use `.replace(EDGE_END, '$1')`.

I fuzzed this against the current regex and a linear loop over 300k random strings, including astral combining marks, NBSP and U+3000: zero mismatches (/private/tmp/claude-501/v5/fuzz.mjs). `\p{}` with the u flag works from Safari 11.1. Inputs here are at most 120 characters, so the quadratic regex costs nothing on the client.

Setting `build.target` alone does not fix this. Lookbehind can't be lowered, so a lower target would at best move the error to module evaluation. If the server copies this regex for parity, it still needs the round5-1 length cap.

## round5-3: Web won't re-handshake after login during a guest-IP penalty, though the server would accept the signed-in user

- Severity: low (auditor) → low (verifier). Owner: integrator (web).
- Where: `web/src/lib/socket.ts` line 246

**Problem.** The server keys the flood penalty by IP for guests and by user for signed-in sockets, and documents (socket.ts, R5s report) that 'a signed-in user on a penalised guest IP still connects' (the carrier-NAT case). The web's `reconnectSocket()` returns early whenever a penalty is active (`socketPenalty() && refusedTimer`), on the assumption that 'the server refuses this user / IP for now anyway'; web/test/r5-web.test.tsx line ~321 asserts the same. So `login()` (and BidReadySheet's post-login `reconnectSocket()`) waits out the rest of a penalty that no longer applies to the new identity.

**Failure scenario.** A guest watches a live show on a carrier-NAT IP that another guest's flood has just penalised (IP-keyed, 60 s), so the room shows 'Too many requests. Reconnecting in N s'. They tap 'Log in to bid' and finish the OTP. The server would now accept them (keyed u:<id>), but the client keeps the socket down for up to 60 s. Each bid attempt fails with OFFLINE 'Too many requests…', and a 10-30 s lot closes before they can bid.

**Auditor's fix.** In `reconnectSocket()`, skip the early return when the token changed from null to a token (guest to signed-in). Simplest: if `tokenStore.get()` differs from the token the penalised handshake used, clear the penalty timer and reconnect now; the server answers RATE_LIMITED again if it really applies.

**Verifier.** Server side:
- server/src/realtime/socket.ts:140-141: `penaltyKey` is `u:<id>` for a signed-in socket and `ip:<ip>` only for a guest.
- The handshake middleware (socket.ts:253-266) checks only that key, so a signed-in user on a penalised guest IP is admitted. The comment at socket.ts:136-139 says this is intended (carrier NAT).
- Default TRUST_PROXY is 'loopback, linklocal, uniquelocal' (config.ts:212). Behind Caddy, `clientIp` (lib/ratelimit.ts:160) therefore returns the real client IP, so a guest-IP penalty only hits guests sharing that public IP.

Web side:
- `login()` (lib/auth.tsx:254-258) does `tokenStore.set` and then `reconnectSocket()`. BidReadySheet.tsx:110 also calls `reconnectSocket()`.
- `reconnectSocket()` (lib/socket.ts:244-250) returns early while `socketPenalty() && refusedTimer`. It only updates `handshakeToken` and does not reconnect.
- The socket stays down until the penalty `refusedTimer` (socket.ts:196-201) fires `s.connect()` with the new token. No other code path calls connect (only socket.ts:200, 215 and 257).
- Meanwhile `emitAck` rejects bids with OFFLINE and 'Too many requests. Reconnecting in N s'.
- web/test/r5-web.test.tsx:321-325 encodes the same assumption ('the server would refuse it anyway'). That is wrong for a guest who signs in.

Low severity is right. It needs a guest flooding from the same carrier IP within 60 s, the victim connecting during that window, and the victim finishing the OTP before it ends. The OTP itself uses up part of the 60 s.

**Verifier's fix.** In `reconnectSocket()` (web/src/lib/socket.ts:246), take the early return only when the token is unchanged:
`if (socketPenalty() && refusedTimer && tokenStore.get() === handshakeToken) { ... }`

`handshakeToken` holds the token the refused handshake used (set by `tokenForHandshake`). When the token changes, the code falls through: it clears the timer, re-handshakes, and the 'connect' handler clears the penalty. If the server still refuses (same user), `connect_error` re-arms the penalty with the server's remaining seconds. That costs one extra handshake per login or logout, with no retry storm.

The existing test at r5-web.test.tsx:321 keeps the token unchanged, so it still passes. Add a test: a guest is penalised, `login(token)` is called, and the socket connects at once.

## runtime-2: Supabase's 'direct' connection string, which GO-LIVE recommends, is unreachable from the app container (IPv6-only host, IPv4-only Docker network)

- Severity: medium (auditor) → low (verifier). Owner: integrator (docs) + F1 (explainDbError hint).
- Where: `docs/GO-LIVE.md` line 77

**Problem.** GO-LIVE says to use 'the direct connection string (Supabase: port 5432, not 6543)'. Supabase's direct host db.<ref>.supabase.co resolves only to IPv6; IPv4 is a paid add-on. deploy/docker-compose.yml runs the app on Compose's default bridge network, which has no IPv6. Node's net.connect looks names up with AI_ADDRCONFIG, so an AAAA-only name gives no usable address. The CI container job (.github/workflows/ci.yml:133-158) runs the image with --network host against a local Postgres, so the production bridge network and a remote database are never exercised.

**Failure scenario.** 1. The founder picks Supabase in Mumbai and copies the 'Direct connection' URI on port 5432, as instructed.
2. `docker compose run app npm run preflight` fails with "✗ Can't use the database: getaddrinfo ENOTFOUND db.<ref>.supabase.co" (or ENETUNREACH). That reads like a typo in the URL.
3. The server can't boot, and the guide and explainDbError give no hint.

**Auditor's fix.** - For Supabase, tell the founder to use the Session pooler URI (aws-0-ap-south-1.pooler.supabase.com:5432: IPv4, session mode, advisory locks work) or to buy the IPv4 add-on.
- Add a hint in explainDbError and preflight for ENOTFOUND/ENETUNREACH on *.supabase.co.
- Optionally enable IPv6 on the Compose network.

**Verifier.** The mechanism holds.
- docs/GO-LIVE.md:77 tells the founder to use the **direct** string for Supabase (port 5432).
- Supabase's docs say direct connections (db.<ref>.supabase.co) are IPv6-only unless the paid IPv4 add-on is bought. The shared pooler is IPv4 and is the stated alternative for IPv4-only networks.
- deploy/docker-compose.yml has no networks or enable_ipv6, so the app runs on Compose's default bridge, which is IPv4-only. Docker's docs make IPv6 opt-in.
- Node 22's net.js lookupAndConnect (I read it from process.binding('natives')) sets hints = dns.ADDRCONFIG on Linux when no family is given, and pg's stream.connect(port, host) gives none. In a container with no IPv6 address, the AAAA-only name resolves to nothing, giving getaddrinfo ENOTFOUND. Even if it resolved, there is no IPv6 route.
- Preflight's reason() (preflight.ts:95-102) prints exactly that ENOTFOUND, and explainDbError gives no hint.
- CI runs the container with --network host against a local database (ci.yml:133,137), so this path is never exercised.
I downgrade it to low:
- It fails loudly at preflight before launch, with no data or security impact.
- deploy/production.env.example:28, .env.example:24-25 and explainDbError (db/index.ts:73) already mention the session pooler.
- Supabase's Connect dialog marks the direct string as not IPv4-compatible.
It is a wrong instruction in GO-LIVE, not a runtime defect.

**Verifier's fix.** Documentation only. In GO-LIVE.md:77 (and production.env.example:28-29), tell Supabase users to copy the 'Session pooler' string from the Connect dialog: aws-<n>-ap-south-1.pooler.supabase.com:5432, user postgres.<ref>. It is IPv4 and session mode, and Supabase documents that session-level timeouts work there; confirm it with preflight. They should not use the direct db.<ref>.supabase.co string, which is IPv6-only while the app's Docker network is IPv4. The other option is buying the IPv4 add-on. Optional: in explainDbError, hint about IPv6 for ENOTFOUND/ENETUNREACH on *.supabase.co.

## runtime-4: If the domain gets an AAAA record, every IPv6 visitor shares one IP (Docker's bridge gateway) for rate limits, socket penalties and shill signals

- Severity: low (auditor) → low (verifier). Owner: integrator (docs + smoke).
- Where: `deploy/docker-compose.yml` line 34

**Problem.** Ports 80/443 are published from an IPv4-only bridge network.
- On a dual-stack VM (Lightsail, DigitalOcean), Docker's userland proxy accepts IPv6 connections and forwards them over IPv4 from the bridge gateway. Caddy therefore sees e.g. 172.18.0.1 as the client and puts that in X-Forwarded-For.
- The app trusts uniquelocal, so req.ip and the socket clientIp() become 172.18.0.1 for every IPv6 visitor. I checked this with Express 5 and server/src/lib/ratelimit.ts clientIp: remoteAddress 172.18.0.3 plus XFF 172.18.0.1 gives ip 172.18.0.1.
- IPv4 visitors are unaffected.
GO-LIVE.md:118 only says to add an A record and never warns against AAAA.

**Failure scenario.** The founder adds an AAAA record (most Jio and Airtel phones use IPv6). From then on:
- All IPv6 users share otp-req-ip (300 per hour) and otp-verify-ip (300 per 10 min). After 300 code requests in an hour across all of them, every IPv6 user gets 429 at login.
- One flooding guest socket penalises every IPv6 guest for 60 s.
- users.last_ip, user_devices.*_ip and bids.ip all read 172.18.0.1, so Admin → Live (routes/admin.ts:54-68, 288-293) flags every IPv6 bidder as sharing an IP with an IPv6 seller: false shill alerts.

**Auditor's fix.** - State 'A record only, no AAAA' in GO-LIVE, and have smoke.mjs warn when an AAAA record exists.
- Or enable IPv6 on the Compose network (networks.default.enable_ipv6: true, with Docker's ip6tables) so source addresses are preserved end to end.

**Verifier.** The mechanism is verified. The trigger, an AAAA record, is not in GO-LIVE's steps, but nothing warns against it either.
- deploy/docker-compose.yml:34-37 publishes 80 and 443 with no host IP from the IPv4-only default network. Docker's port-publishing docs: 'Ports on the host's IPv6 addresses will map to the container's IPv4 address' when the network is IPv4-only and the userland proxy is on (the default). The userland proxy opens a new connection from the bridge gateway, so Caddy sees e.g. 172.18.0.1.
- The Caddyfile has no trusted_proxies, so Caddy sets X-Forwarded-For to that peer address.
- The default trust is 'loopback, linklocal, uniquelocal' (config.ts:208-217). clientIp (lib/ratelimit.ts:160-176) walks [Caddy 172.18.0.x (trusted), 172.18.0.1 (trusted)] and returns 172.18.0.1. Express's req.ip resolves the same way.
- Effects: the per-IP login limits (routes/auth.ts:40 otp-req-ip 300/h; :48 otp-verify-ip 300/10 min) are shared across all IPv6 users. So are the socket penalty key (realtime/socket.ts:259) and last_ip / recordDevice (socket.ts:277-301), which feed the shared-IP shill signals (routes/admin.ts:50-68, 284-293).
- GO-LIVE.md:118 only says to add an A record. deploy.sh:43-46 only checks www, and scripts/smoke.mjs does no DNS checks.
Low, because the trigger depends on the founder going beyond the guide, but the impact when it happens is large: login lockouts for IPv6 (e.g. Jio) users and false shill flags.

**Verifier's fix.** Documentation only. At GO-LIVE.md:118, say: add A records only; don't add an AAAA (IPv6) record, and delete any the registrar created. Give the reason: Docker forwards IPv6 visitors from one internal address, so they would share login rate limits and look like one person to the shill checks. Optional: have smoke.mjs warn (⚠) when the domain resolves to an AAAA record. Enabling IPv6 on the Compose network is the bigger alternative, worth it only if IPv6 is wanted.

## runtime-5: A scheme-less S3_PUBLIC_URL (or an invalid TRUST_PROXY) passes the config check and preflight, then crash-loops the server at boot

- Severity: low (auditor) → low (verifier). Owner: F1.
- Where: `server/src/config.ts` line 336

**Problem.** S3_PUBLIC_URL is only trimmed, never validated. securityHeaders() calls storage.imageOrigin(), i.e. new URL(s3.publicUrl), while the app is being built (web.ts:44, storage.ts:144). A value like 'photos.boli.in' therefore throws TypeError: Invalid URL and buildApp fails. inspectConfig reports no problem, so preflight says '✓ Nothing blocks going live'. I confirmed this with a scratch script: problems [], then securityHeaders threw 'Invalid URL'. TRUST_PROXY behaves the same way: config accepts any string, and app.set('trust proxy') throws at boot.

**Failure scenario.** 1. R2's dashboard shows the custom domain as 'photos.boli.in', and the founder sets S3_PUBLIC_URL=photos.boli.in.
2. deploy.sh preflight passes.
3. The container logs a boot error and exits, and restart: unless-stopped crash-loops it.
4. deploy.sh waits 180 s and dumps the logs. The site stays down until someone reads the stack trace.
Even without the crash, /uploads redirects would point at the relative 'photos.boli.in/uploads/...'.

**Auditor's fix.** In inspectConfig, require S3_PUBLIC_URL to be an absolute https:// origin and S3_ENDPOINT an absolute URL, and compile TRUST_PROXY (express/proxy-addr) inside a try. Each then becomes a listed config problem that preflight shows as ✗.

**Verifier.** Checked the code and confirmed it with a scratch run.
- config.ts:336 only trims S3_PUBLIC_URL and strips trailing slashes, and inspectConfig's validation (config.ts:446-507) never checks it.
- storage.ts:144 imageOrigin() calls new URL(s3.publicUrl). web.ts:44 calls it eagerly while securityHeaders() is being built, inside buildApp (app.ts:238). index.ts:46-49 then exits with code 1, so restart: unless-stopped crash-loops the container.
- Scratch run (/private/tmp/claude-501/verify/s3url.mts) with a full production env and S3_PUBLIC_URL=photos.boli.in:
  - inspectConfig problems: [].
  - runPreflight printed '✓ No configuration problems: the server will boot with these settings' and '✓ Nothing blocks going live'.
  - createStorage + securityHeaders threw 'Invalid URL'.
- TRUST_PROXY=caddy also gave problems [] and a passing preflight. Express 5.3.0's app.set('trust proxy','caddy') throws 'invalid IP address: caddy', which app.ts:134-138 rethrows at boot. TRUST_PROXY is only in the root .env.example:85, not in production.env.example, so it is less likely.
- The auditor's S3_ENDPOINT point is already covered: preflight.ts:381 parses the endpoint outside the try, so preflight shows '✗ The check itself failed: Invalid URL' and deploy.sh stops.
Low, because production.env.example:83 shows the https:// form, and deploy.sh prints the boot error after its readiness wait. On an update deploy, though, the site stays down until someone fixes it.

**Verifier's fix.** In inspectConfig (config.ts, next to the PUBLIC_URL check at :457):
- When S3 is configured, push a problem if S3_PUBLIC_URL does not parse as an absolute http(s) URL (e.g. it fails /^https?:\/\/[^/\s]+(\/\S*)?$/).
- Compile TRUST_PROXY with proxy-addr (Express's own parser) on the comma-split list inside a try, and push 'TRUST_PROXY must be …' if it throws.
Preflight's existing problems loop then shows both as ✗. Validating S3_ENDPOINT there is optional and only gives a clearer message, since preflight already blocks it.

## firstlaunch-4: Admin 'Standard · 8%' approval hard-codes 800 bps and ignores COMMISSION_BPS

- Severity: low (auditor) → low (verifier). Owner: integrator (web).
- Where: `web/src/pages/admin/Sellers.tsx` line 159

**Problem.** The one-tap Standard button sends commissionBps: 800, and the custom field defaults to '8' (line 109). The server applies COMMISSION_BPS only when commissionBps is left out (routes/admin.ts:169). The Seller Terms page quotes the server's standardCommissionBps.

**Failure scenario.** The founder sets COMMISSION_BPS=1000, a documented override. Seller Terms tell applicants the standard rate is 10%, but the founder taps 'Standard · 8%' and every seller is approved at 8%. That contradicts the published terms and under-collects commission on every order.

**Auditor's fix.** Take the label and value from usePolicyRules().standardCommissionBps, or omit commissionBps so the server applies its default.

**Verifier.** Sellers.tsx:159 sends commissionBps 800 with a hard-coded 'Standard · 8%' label, and the custom field starts at '8' (Sellers.tsx:109). The server applies COMMISSION_BPS only when commissionBps is left out (admin.ts:169). policy.ts:65 serves standardCommissionBps = COMMISSION_BPS, and SellerTerms.tsx:100 quotes it. production.env.example:90-92 documents the override ('Only override them deliberately'). With COMMISSION_BPS=1000, the terms say 10% while the one-tap approval sets 8%. The rate can be edited afterwards, and the effect is under-collection only.

**Verifier's fix.** In SellerDetail, read const std = usePolicyRules().raw.standardCommissionBps. Use it for the Standard button's label (bpsPercent(std)) and value, and as the custom field's initial value (bpsToPercentInput(std)).

## firstlaunch-5: Home page promises sellers '0% commission for 90 days … shipping labels included', which the product doesn't do

- Severity: low (auditor) → low (verifier). Owner: integrator (web).
- Where: `web/src/pages/Home.tsx` line 136

**Problem.** Every visitor without a seller account sees this banner on the empty launch home page. No job, reminder or rule ends founding terms after 90 days; commission stays wherever the admin set it. Boli has no shipping labels: sellers book their own courier and type the AWB, and Boli prints packing slips. The Seller Terms and the Apply page only say 'a lower rate for a launch period'.

**Failure scenario.** On launch day prospective sellers apply because of the shipping labels and the 90-day term. Neither is in the Seller Terms or the product, and nothing prompts the founder to move founding sellers to the standard rate at day 90.

**Auditor's fix.** Change the copy to match the Seller Terms and the Apply page ('0% commission during our launch period', no shipping-label claim), or build both features.

**Verifier.** Home.tsx:132-136 shows 'Founding sellers pay 0% commission for 90 days. Guaranteed payments, shipping labels included.' whenever me?.sellerStatus == null, which includes logged-out visitors. Nothing in the server ends founding terms or tracks 90 days (grep). There are no shipping labels: sellers pick a carrier and type the AWB (Fulfilment.tsx:504-558), and Boli prints packing slips only (PackingSlips.tsx). Apply.tsx:100-101 says 'printable packing slips' and '0% commission during our launch period', and SellerTerms.tsx:100-101 says 'a lower rate for a launch period'. The home banner contradicts both.

**Verifier's fix.** Change the banner to match Apply.tsx, for example 'Founding sellers: 0% commission during our launch period. Printable packing slips.', and drop the shipping-label and 90-day claims.

## firstlaunch-6: Admin overview never returns openReports, so the Reports tab badge never shows

- Severity: low (auditor) → low (verifier). Owner: F1.
- Where: `server/src/routes/admin.ts` line 92

**Problem.** Admin.tsx:66 takes the Reports tab count from overview.openReports. GET /api/admin/overview has no reports count; only a web test mock (wave2-x4-pages.test.tsx:179) supplies it.

**Failure scenario.** On launch day viewers file 'Report this show'. Fewer than 3 distinct reporters on a show triggers no admin alert, and the Reports tab shows no count while Sellers, Disputes, Late and Withdrawals do. The founder watching Admin misses the reports.

**Auditor's fix.** Add (SELECT COUNT(*)::int FROM reports WHERE status='open') AS open_reports to the overview query.

**Verifier.** The GET /api/admin/overview query (admin.ts:91-111) returns pending sellers, live shows, open disputes, late orders and pending withdrawals, but no report count. Admin.tsx:66 reads ov.openReports, and the Tabs component draws a badge only when the count is truthy (ui.tsx:449-465). Only the web test mock (wave2-x4-pages.test.tsx:179) supplies openReports. The /admin/reports endpoint does return its own 'open' count (admin.ts:631-632), but the tab badge never uses it. An ops alert still fires once 3 distinct viewers report a show (reports.ts:83-96).

**Verifier's fix.** Add (SELECT COUNT(*)::int FROM reports WHERE status='open') AS open_reports to the overview SELECT. camel() maps it to openReports.

## firstlaunch-7: GO-LIVE says 'the Admin tab appears' after the CLI grant; there is no Admin tab

- Severity: low (auditor) → low (verifier). Owner: integrator (GO-LIVE) + F1 (cli/admin.ts message).
- Where: `docs/GO-LIVE.md` line 146

**Problem.** The tab bar is Home, Search, (Sell), Orders, Me. Admins get an 'Admin console' row on the Me page (Me.tsx:224), and /admin is never linked from a tab.

**Failure scenario.** The founder runs `npm run admin -- grant`, reloads, sees no Admin tab, and concludes the grant failed or the session is stale. They retry, revoke and re-grant, or start debugging.

**Auditor's fix.** Change the doc to 'open Me → Admin console', or add an Admin tab for admins.

**Verifier.** The bottom navigation (App.tsx:143-149) is Home, Search, Sell (approved or suspended sellers only), Orders and Me. Admins get an 'Admin console' row on the Me page (Me.tsx:224). /admin is guarded at App.tsx:111 but never appears as a tab. Admin status is read from the database on each request (lib/auth.ts:58-70), so the grant works after a reload, just not where the doc says. GO-LIVE:146 says 'the Admin tab appears', and so does the CLI's grant message (cli/admin.ts:142).

**Verifier's fix.** Change GO-LIVE:146 and the grant message in cli/admin.ts:142 to 'open Me → Admin console'.

## firstlaunch-8: Dry-run checklist asks for the statement and payout check right after delivery, but nothing shows for 48 hours

- Severity: low (auditor) → low (verifier). Owner: integrator (GO-LIVE).
- Where: `docs/GO-LIVE.md` line 165

**Problem.** Step 6 is estimated at '1 day': confirm delivery, then check 'the seller's monthly statement (do the money splits match by hand?)'. Statements list only orders whose escrow was released, which the job does DISPUTE_WINDOW_HOURS (48 h) after delivery. Admin → Payouts stays empty until then too. The doc doesn't mention the wait.

**Failure scenario.** The founder confirms delivery and opens Statements: 'No orders were released from escrow in November'. Admin → Payouts says 'No pending payouts'. The split check and a test payout can't be done as written; the founder either thinks money is lost or launches without checking.

**Auditor's fix.** Say the order appears about 48 h after delivery, point to the per-show fee summary for an immediate check, and add 'record a test payout once it appears'.

**Verifier.** Statements list only completed orders in the month (seller.ts:387-394). An order becomes completed in the escrow-release job, DISPUTE_WINDOW_HOURS (default 48) after delivered_at (jobs.ts:85-98, config.ts:424). The buyer's confirmation sets delivered_at to now (orders.ts:461, routes/orders.ts:154). completeOrder is also the first point that credits the seller: account (orders.ts:214-227), and Admin → Payouts is built from those balances (admin.ts:663+). GO-LIVE estimates step 6 at '1 day' (line 14) and asks for the statement split check right after delivery (162-166), with no mention of the wait. The empty states do hint at it (Money.tsx:168 'Money appears here after orders complete'; Statements.tsx:233), so it causes confusion rather than lost money.

**Verifier's fix.** In step 6, add: 'The order reaches the statement and Admin → Payouts about 48 hours after delivery (DISPUTE_WINDOW_HOURS). Check the money split now on the seller's order (Orders, fee breakdown), and come back to check the statement and record a test payout.'

## firstlaunch-9: The last admin can remove themselves through Delete account, even though the CLI and GO-LIVE say the last admin can't be removed

- Severity: low (auditor) → low (verifier). Owner: F1.
- Where: `server/src/services/account.ts` line 443

**Problem.** deleteAccount sets is_admin = FALSE with no last-admin check; accountBusyReasons doesn't look at admin rights. The CLI's revoke refuses the last admin, and GO-LIVE line 147 promises 'The last admin can't be removed.'

**Failure scenario.** The founder's only admin account has no wallet balance or open orders (for example a clean admin-only account) and is deleted from Me → Delete account. Now there are zero admins. Seller applications, withdrawals, disputes and payouts stall, and admin alerts (chargebacks, amount mismatches, settlement and job failures) go to nobody until someone SSHes in and runs the CLI.

**Auditor's fix.** Add a LAST_ADMIN reason in accountBusyReasons for the last unbanned admin, or at least warn before deleting.

**Verifier.** deleteAccount sets is_admin = FALSE (account.ts:441-446) after accountBusyReasons (account.ts:295-394), which looks at orders, bids, wallet, withdrawals, disputes and seller state but never at admin rights. The CLI's revoke locks all admins and refuses the last unbanned one (cli/admin.ts:147-156), and GO-LIVE:147 promises 'The last admin can't be removed.' Admins can't be banned through the admin routes (admin.ts:568), so deletion is the one in-app way to reach zero admins. It stays low: the deletion needs the word DELETE typed (me.ts:106-108) and an empty, idle account. Recovery is to sign up again with the freed phone number and run the CLI grant.

**Verifier's fix.** In deleteAccount, inside the transaction and like the CLI, lock admins (SELECT id, banned FROM users WHERE is_admin AND deleted_at IS NULL FOR UPDATE). Add a LAST_ADMIN busy reason when the user is the only unbanned admin: 'Grant admin to someone else first.'

## Coverage (what each auditor checked and found sound)

### deploy (11 findings)

Dockerfile: the build has everything it needs. web/tsconfig only includes src; .dockerignore drops tests, docs, node_modules, dist and all secrets (production.env, deploy/.env, backups). Runtime image: SERVER_ROOT=/app/server, so the web build at /app/web/dist and the migrations at /app/server/src/db/migrations are both present. tsx survives `npm prune --omit=dev`: in the lockfile tsx and esbuild are prod dependencies and @esbuild/linux-* is optional, not dev. Every server runtime import is a prod dependency, and `--import tsx` loads dist/loader.mjs, which adds no signal handlers. Files are owned by node, and a fresh named volume inherits node:node ownership of /data/uploads from the image. The HEALTHCHECK is correct. Node as PID 1 handles SIGTERM with a 25 s hard exit, inside the 30 s stop_grace_period, and compose stops the old container before creating the new one, so the engine lock is free. Log rotation is set for both services. Caddyfile: automatic HTTPS and WebSocket passthrough work. The 25MB body limit is above the app's 6mb upload and 200kb JSON limits. encode only compresses responses, so the Razorpay webhook's raw body is untouched. Caddy overwrites the client's X-Forwarded-For, and proxy-addr's uniquelocal range covers Docker bridge subnets, so req.ip, req.secure, HSTS and the CSP wss origin are right with the default TRUST_PROXY. Port 8080 isn't published, and the www redirect works. `docker compose config` on the real compose file with a scratch env: it parses, and .env is read from deploy/. deploy.sh flow: PUBLIC_URL parsing, the .env it writes, the guard and its fail-open paths, the build, `run --rm --no-deps` preflight, `up -d`, the readiness loop, and the hairpin smoke test (fine on Lightsail and DigitalOcean). generate-secrets: I ran `--fill` twice on a scratch copy; it is idempotent, sets mode 0600, and the filled template passes inspectConfig. Every smoke.mjs check matches the routes it hits: /api/health, /api/ready, the /api/platform fields, JSON 404, /api/me 401, OTP 400 before rate limiting, the Engine.IO open packet, SPA and legal routes, immutable asset caching, sw.js, the manifest, robots.txt and sitemap.xml. Env names in GO-LIVE and the template match config.ts and sms.ts. The admin and preflight CLIs work as the guide says, including `--sms-to` parsing and loadConfig with webDistDir skipped. Also checked: the Razorpay webhook event list, the DLT template text against OTP_TTL_MINUTES=5, migration 007's compatibility with rolling back one release, the CI container job, and the root and server npm scripts.

Left out: Left out as trivial or speculative:
- GO-LIVE step 3 says secrets can be generated "on the server", which has no Node; step 5 shows a bare `npm run admin -- list` with no docker prefix.
- No advice to attach a static or reserved IP; reaching RDS from Lightsail needs VPC peering or public access, which isn't mentioned.
- LOG_REQUESTS is on by default in production, although the template implies it's opt-in.
- backup.sh leaves `.tmp` files behind after a failed dump, and nothing alerts on failures.
- A Node keep-alive timeout race behind Caddy (speculative).
- Disk growth from repeated builds (probably small thanks to the build cache).
- UDP 443 for HTTP/3 isn't in the firewall note (browsers fall back to TCP).

### login (5 findings)

Reviewed at commit 093e495; the working tree was committed partway through the review. Code paths were traced end to end, and the two lockout findings were reproduced in-process with scratch scripts in $TMPDIR/boli-audit (lockout.mts, failed-sends.mts). Nothing under the repo was changed. Found sound:

- services/sms.ts:
  - MSG91 and 2Factor requests are built as the spec says.
  - Success needs a 2xx and type "success" / Status "Success".
  - The 5 s timeout rejects before it aborts, and late rejections are absorbed by the race, so there is no unhandled rejection.
  - Transport errors are reduced to an error code, so the URL (which carries the 2Factor key and the code) is never quoted.
  - Provider text is scrubbed of the code, the key and the phone (91-prefixed form included).
  - There are no automatic retries, so no duplicate texts.
- routes/auth.ts:
  - Codes come from crypto randomInt.
  - A resend keeps the code and its attempt count, and RETURNING texts the stored code.
  - Attempts are counted atomically before the timing-safe compare.
  - The code is consumed in the login transaction (gone after a successful login; restored if account creation fails).
  - The fixed dev code and the devHint exist only in dev mode; no code appears in production responses or logs.
  - A request is refused with 503 before anything is stored when no SMS gateway exists.
  - A deleted account's phone is rewritten to "deleted:<id>", so logging in with that number creates a new account.
  - CSRF can't trigger sends: the JSON body plus same-origin CORS block it.
- Per-IP limits behind Caddy:
  - The default TRUST_PROXY ('loopback, linklocal, uniquelocal') covers the Compose bridge network (172.16.0.0/12).
  - Caddy 2.8 overwrites any client-supplied X-Forwarded-For, so req.ip is the real client and can't be spoofed.
  - check-before-record means a refused request burns no quota.
- config.ts:
  - inspectConfig and loadConfig check exactly what boot checks, and preflight uses the same `{}` overrides as the server.
  - SMS completeness checks are sound, the pasted-key check accepts real key formats, and RATE_LIMIT=0 is refused in production.
  - The CIN/GSTIN/email/phone checks and the placeholder checks don't reject valid production values.
  - In the image, the web build and UPLOADS_DIR checks pass.
- cli/admin.ts:
  - It uses the same phoneSchema as login: split or quoted +91 numbers and 0-prefixed numbers parse, and nothing ambiguous maps to another number.
  - Deleted accounts are excluded and account deletion also clears is_admin; banned accounts are refused.
  - The last-admin guard locks every admin row first.
  - Audit rows use actor 'cli' and are LEFT JOINed in the admin log; exit codes are 0/1/2.
  - Admin rights are read from the database on every request, so a revoke takes effect on the next request.
  - 'docker compose exec app npm run admin' works in the image: WORKDIR is /app/server, tsx is a runtime dependency, the environment comes from env_file, and deploy/.env supplies DOMAIN.
- cli/preflight.ts:
  - SET TRANSACTION READ ONLY is the first statement after BEGIN on both pg and PGlite, and only SELECTs follow.
  - Storage is checked with access() only, nothing written.
  - Every network call and database step is bounded (10 s plus the pg connect/query timeouts, then process.exit), so it can't hang.
  - No secrets are printed.
  - A phased setup (no Razorpay, LiveKit, S3 or VAPID, fresh database) exits 0. Without --sms-to nothing is sent; the --sms-to code is never stored.
  - The uploads volume is initialised writable by the node user.
- web.ts:
  - robots.txt's Disallow list matches the private routes in App.tsx, and no public page starts with a disallowed prefix.
  - The sitemap lists only live shows and shows scheduled no more than 2 hours ago, from approved, unbanned sellers. Seller profiles are approved and not deleted (deletion closes the seller and cancels its shows).
  - Columns exist, values are XML-escaped, and the database is read once per 10 minutes whatever the Host header.
  - PUBLIC_URL always wins (deploy.sh requires it), and Caddy only forwards the configured domain, so Host-header cache poisoning isn't reachable.
- lib/ratelimit.ts: check and record are separate, and keys are swept and evicted. app.ts wiring of the SMS sender and the limiter is correct.

Left out: - **No global cap or alert on SMS sends.** auth.ts allows 300 code texts per IP per hour to fresh numbers. A drain spread over many IPs could empty the prepaid MSG91 balance; after that MSG91 still answers success, so every login silently fails. Left out because it is a missing safeguard rather than a bug in a traced flow.
- **Supabase direct connections (unverified, outside my area).** As far as I know they are IPv6-only unless the IPv4 add-on is bought, and the Compose bridge network has no IPv6. GO-LIVE recommends the direct string. Not verified here.
- **Preflight doesn't validate TRUST_PROXY or PORT.** It says "the server will boot" while an invalid TRUST_PROXY makes boot fail, though with a clear message. Rare.
- **Admin CLI on a database outage.** It would likely print an empty line for Node's AggregateError (a refused connection to every address); preflight handles that case. Only matters when the database is down.
- **otp_codes rows are never purged.** Bounded at one row per phone ever requested.
- **Web Login phone step.** "Get OTP" isn't greyed out during the retryAfter countdown. Web UX only: the extra request just gets a 429.

### round5 (3 findings)

Diffed cb3fccc..093e495. The round-5 tree was committed as 093e495 by another process while I was working, so file paths are unchanged. Ran server/test/r5-server.test.ts: 13/13 pass. Sound:
(1) Migration 007 and its schema.sql mirror. Everything runs in one migration transaction under the ACCESS EXCLUSIVE lock that ADD COLUMN takes, so no insert can slip in between the backfill and SET NOT NULL. The backfill is deterministic (ids are TEXT, so COLLATE "C" is valid on both PG16 and PGlite). setval only moves forward. Step order is right: OWNED BY, then DEFAULT nextval, then NOT NULL, then the unique index. Re-runs are no-ops. Each statement of the multi-statement exec is analysed when it runs, so the new column and sequence resolve on PG16. The server migrates on boot only after Compose has stopped the old container. CI runs the suites on postgres:16. schema.sql is only used when there are no numbered migrations.
(2) Every insert into orders/sellers gets a number from the column default: addToOrder's INSERT…SELECT, the apply upsert (a re-application after rejection keeps seller_no; ON CONFLICT only leaves gaps), seed, test helpers.
(3) receiptNumber/statementNumber and their callers (one receipt endpoint for buyer, seller and admin; statements). No other document number comes from an id; order #8-hex strings are references only.
(4) B2 regexes match between web and server. Moderation's INVISIBLE strips U+200C/U+200D before the contact-info checks, so joiners can't hide phone numbers.
(5) B5 server. Keys are u:/ip:. The penalty map is capped at 50k with evictions, swept every minute, and uses ctx.clock. The strike window works. A legit client can't reach 60 refusals in a minute: bids go one at a time, reactions are throttled to 1/s on the client, join retries back off, and nothing is buffered while offline. The default TRUST_PROXY trusts Caddy's Docker IP, so client IPs are real behind Caddy with the guide's A-record setup. The CONNECT_ERROR {message, data} shape matches socket.io-client 4.8 (err.message / err.data). The web waits retryAfterSeconds and the session-check flow is right.
(6) B6. Transaction with FOR UPDATE, no ctx.db inside it, and the same lock order as deleteAccount (users, then sellers).
(7) B3. deletedAt is on the users and sellers lists; camel() keeps Date values; isDeletedUser falls back correctly.
(8) B4. The two new keys are the constants the routes actually enforce, and web parsing and defaults match.
(9) Review fix R1 (watchLinked `fresh`); the refunded-after-shipping masking SQL; policy.ts' new imports (no cycle); platform.ts importing format.ts (no cycle).
(10) Web: toast timer cleanup; AccountData reset during render; NewTabNote; rule-driven copy in OrderDetail, LotDetailsSheet, Studio, Wallet and admin (hooks run before early returns); 6 evidence photos matches the server's MAX_EVIDENCE_PHOTOS and the 15/h buyer upload limit; the penalty banners in LiveRoom and Studio.

Left out: Left out on purpose. (a) Guest penalties are keyed by IP, so one guest's flood locks out other guests on the same carrier-NAT IP for 60 s; this is a documented trade-off and signed-in users are unaffected. (b) If the domain got an AAAA record (docker-proxy hands every IPv6 client to the app as the bridge gateway IP) or sat behind Cloudflare's proxy, client IPs would collapse for socket and HTTP rate limits. GO-LIVE.md only tells the founder to add an A record, so this is speculative. (c) Statement lines still reference orders by an 8-hex id prefix rather than receipt numbers: a reconciliation nicety, not a collision risk at launch scale.

### runtime (5 findings)

- **Client IP behind Caddy (IPv4):** req.ip is the real client and can't be spoofed, so one user can't rate-limit everyone.
  - Caddy 2.8 without trusted_proxies ignores client-sent X-Forwarded-*, sets XFF to the peer and sets X-Forwarded-Proto.
  - The app port is only `expose`d, never published.
  - The default trust proxy 'loopback, linklocal, uniquelocal' trusts Caddy's 172.x container address, including the ::ffff:-mapped form.
  - Verified with Express 5.3 + light-my-request and with the socket clientIp() in /private/tmp/claude-501/-Users-rajakumar/761fdba7-41dc-4942-a2fa-902fd73433a7/scratchpad/ipcheck/ip.mts. The same script showed req.secure/protocol = https behind Caddy, so HSTS and upgrade-insecure-requests are sent; the smoke check agrees.
- **Socket.IO behind Caddy:** works same-origin for both transports.
  - The handshake and connection IP use the same proxy-addr predicate for the WebSocket upgrade and polling requests.
  - Penalties are keyed by user, or by IP for guests only.
  - There is no Origin check, but auth is a handshake token and there are no cookies, so cross-site WebSocket hijacking gains nothing.
  - cors is unset, which is fine same-origin. maxHttpBufferSize 16 KB is fine for polling batches. Caddy proxies WebSocket and long-poll without timeouts, and its encode skips upgrades and already-encoded responses.
- **Cookies and tokens:** none set anywhere. The JWT (HS256, 30 days, token_version revocation, JWT_SECRET ≥ 32 chars enforced) lives in localStorage and goes as a Bearer header. Caddy redacts Authorization in its access log.
- **CSP:** allows everything the production app loads.
  - dist/index.html has no inline scripts and the built chunks have no eval.
  - Razorpay: checkout.js, the api/checkout iframes, api and lumberjack connect, and *.razorpay.com images are covered.
  - LiveKit Cloud: the project host plus regional hosts (/settings/regions returns *.livekit.cloud, and the wildcard matches deeper subdomains); a self-hosted LiveKit host is also covered.
  - Images: the S3_PUBLIC_URL origin is in img-src (it covers the /uploads redirect target); a private bucket streams through 'self'.
  - Other: blob: previews and downloads; the service worker is push-only with no fetch handler; COOP same-origin-allow-popups; Permissions-Policy for camera, mic and payment.
- **Upload limits:** consistent.
  - Caddy 25 MB > Express raw 6 MB (413 TOO_LARGE JSON) > the client's resize to 1600 px JPEG.
  - Content checks: magic bytes and EXIF/XMP/PNG/WebP metadata stripping.
  - Serving: UUID names, nosniff with an exact Content-Type, and dotfiles denied on disk.
- **Private S3 streaming:** safe. Names are regex-checked, requests use SigV4 with a 20 s timeout, 403/404 become 404, Content-Type is fixed, no upstream headers are forwarded, and an aborted client is bounded by the timeout.
- **Razorpay webhook:** mounted before express.json with express.raw. The HMAC is computed over the raw bytes and compared with timingSafeEqual. Webhooks are allowed while draining, and the handlers are idempotent.
- **Outbound timeouts:** Razorpay 10 s, S3 20 s, SMS 5 s, web push SEND_TIMEOUT_MS, LiveKit server SDK 10 s by default.
- **Boot and shutdown:**
  - Migrations run under an advisory lock before the 30 s engine-lock wait.
  - Compose recreate stops the old container before starting the new one.
  - node is PID 1 with SIGTERM/SIGINT handlers; the tsx --import loader installs no signal handlers.
  - The 25 s hard exit is shorter than stop_grace_period 30s, and io.close() also closes the HTTP server.
- **Static files and SPA fallback:**
  - Hashed assets are served immutable with br/gzip, and a stale chunk gets a 404, not the HTML shell.
  - The HTML shell is no-cache. sw.js has a 1 h max-age but is registered with updateViaCache 'none'.
  - The Host header is always the site domain behind Caddy.

Left out: Seen but not reported, because each is minor, generic or rare:
- Caddy's console access log keeps full query strings, e.g. admin phone searches like /api/admin/users?q=<phone>, while the app strips queries from its own log.
- Upload bodies that fail validation never count toward the upload quota, so one account can push unlimited concurrent 6 MB bodies (a generic DoS, not specific to this topology).
- Node's 5 s keepAliveTimeout vs Caddy's 2 min upstream idle timeout can produce a rare 502 on a POST.
- backup.sh does not back up the uploads volume in disk-storage mode.
- .dockerignore excludes deploy/production.env by exact name, so editor backups (production.env~ or .save) would be copied into the local image.
- Personal API responses carry no Cache-Control: no-store.

### firstlaunch (9 findings)

Boot on an empty Postgres: migrations 001-007 are idempotent and work on empty tables (007's setval guard skips when there are no rows); per-file transactions behind the advisory lock, then the engine lock, recoverOnBoot, and the seed only in dev. No dev phones, DEV_OTP, demo categories or dev top-ups outside dev mode (grep of server, web, scripts, deploy). Ran an in-process journey on a fresh database (my script in the scratchpad): OTP login with terms accepted through a fake MSG91, onboarding, admin CLI grant and list (audit row with actor 'cli'), all 12 admin GET endpoints on zero data, seller apply, approval as a founding seller at 0%, photo upload, show with an auction lot and a Buy Now lot, home and seller profile before and after scheduling, go-live without LiveKit (video-token returns enabled:false), a Razorpay test top-up created through a stubbed Orders API and credited by a signed payment.captured webhook, a socket bid then finalize, Buy Now merged into the same order with shipping charged once, end show, pack, ship, confirm delivery, the escrow-release job, payout, statement (BOLI-S-202611-00001), receipt (BOLI-R-000001), overview totals (0% commission, ₹0.48 TDS), data export, and deletion (buyer refused for its wallet balance and 7-day cooling; seller closed). Background jobs on an empty database and right after a fresh boot: every query handles zero rows, admin alerts with no admins insert nothing, first run after 60 s, the reconciler is idempotent. Empty states in Home, Search and SellerProfile; sitemap and robots; ratings show 'New' with zero reviews. Deploy path: compose project directory and deploy/.env for DOMAIN, `npm run admin`/`preflight` from /app/server, tsx as a production dependency, uploads volume owned by node, trust proxy covering Docker bridge IPs (real client IP and HSTS), preflight exits 0 on a fresh database, smoke checks need no data, LiveKit wss->https handled by the SDK.

Left out: Left out as outside first-days scope or too minor: Caddy's active health check on /api/ready (2 s DB timeout, 15 s interval) can mark the only upstream down for at least 15 s and refuse all traffic during a pool stall under load; LOG_REQUESTS is on by default in production (it logs client IPs) although production.env.example reads as if it were opt-in; the home page's og:image is relative (/og-default.png), so a bare-domain link preview may have no image (show and seller pages are absolute); new seller applications don't notify admins (only the Sellers tab count shows them); the wallet page shows 'Secured by Razorpay' with an active Add money button even when payments aren't configured (the server answers 503 with a clear message).
