# Pre-launch fixes: server

Fixes for the server items of docs/prelaunch-audit.md (2026-11-13/14). Started by the F1 agent, which stopped at
the usage limit after items 1–6, 10 and 11 plus most tests; the integrator finished items 7–9, the root
.env.example notes and the remaining tests. Tests: server/test/prelaunch.test.ts (23), unless noted.

| # | finding | fix | test |
|---|---|---|---|
| 1 | login-2 | Code-request cooldown (30 s) and hourly cap (5) per phone **and** network; a looser per-phone ceiling (15/h) only against SMS bombing; the per-phone wrong-guess limit is gone (5 guesses per code and ≤15 codes/h still bound guessing at 75/h of 900,000). `routes/auth.ts` | `login-2: …` (3), security.test.ts (2 updated) |
| 2 | login-3 | A definitive provider refusal (`SmsError.status > 0`, incl. MSG91's HTTP 200 `type: "error"`) gives the hourly quota hits back (`RateLimiter.unrecord`); the cooldown stays; timeouts keep counting. `lib/ratelimit.ts`, `routes/auth.ts` | `login-3: …` (2) |
| 3 | deploy-1, runtime-1, login-1, firstlaunch-2, runtime-2 | `db/tls.ts`: DATABASE_URL's `sslmode`/`sslrootcert` read like libpq (one URL for the server and pg_dump), taken out of the URL and passed as an explicit `ssl` option; every opener goes through `createDb`. `explainDbError` hints: encryption required, certificate errors, no TLS on the server, firewall, Supabase's IPv6-only direct host. Preflight reports encryption (✓ verified, ⚠ encrypted only, ✗ plain text to a remote host, info on this machine). Boot summary shows it. | `deploy-1 / …` (8): a fake Postgres over in-memory TLS drives the real pg client |
| 4 | firstlaunch-1, deploy-3 | Migration 008: `topups.key_mode` ('live'/'test' from the key id). Preflight ✗ when live keys meet paid test-mode top-ups ("point DATABASE_URL at a fresh, empty database"); the server warns once at boot (no refusal). | `firstlaunch-1 / deploy-3: …` (2) |
| 5 | deploy-2, login-4 | The missing-DATABASE_URL message points at managed Postgres (no ALLOW_PGLITE hint); ALLOW_PGLITE=1 needs an absolute PGLITE_DIR. `.env.example` corrected. | `deploy-2 / … ` |
| 6 | runtime-5 | `S3_PUBLIC_URL` / `S3_ENDPOINT` must be absolute URLs; `TRUST_PROXY` is compiled the way Express will. Both used to pass preflight and crash-loop the boot. | same describe |
| 7 | firstlaunch-3 | `Realtime.roomOccupied` (anyone in the room, host included) → `ctx.roomOccupied`; the stale-show job gives a host alone in the room the doubled idle limit. `realtime/socket.ts`, `context.ts`, `app.ts`, `services/jobs.ts` | `firstlaunch-3: …` (real realtime layer, host joins) |
| 8 | firstlaunch-6 | `GET /api/admin/overview` returns `openReports`. | `firstlaunch-6: …` |
| 9 | firstlaunch-9 | `deleteAccount` locks the admins (id order, like the CLI) and `accountBusyReasons` adds `LAST_ADMIN` for the only unbanned admin. Web maps the code (Me → Admin console link). | `firstlaunch-9: …`; web r5-web + r4-web |
| 10 | login-5 | `DLT_SMS_TEMPLATE` ({#var#}) next to `OTP_SMS_TEMPLATE` (##OTP##); preflight and `.env.example` show both, labelled. | `login-5: …`, golive.test.ts |
| 11 | firstlaunch-7 | Admin CLI grant message: "Reload the site and open Me → Admin console." | golive.test.ts |
| 12 | (integrator) SMS pumping | Admins get an alert (at most hourly) when more than `OTP_SMS_ALERT_PER_HOUR` (default 500) login texts went out in an hour; logins are never refused. | `SMS volume alert: …` (2) |

Also: the rate limiter now runs on `ctx.clock` (tests move it across windows).

Preflight lines worth quoting (docs/GO-LIVE.md uses them):
- ✗ `NOT encrypted: login codes, phone numbers and addresses cross the network to <host> in plain text. …`
- ⚠ `Encrypted, but the database's certificate isn't checked (sslmode=require), so a machine in between could pose as the database. …`
- ✓ `Encrypted and verified (sslmode=verify-full): the database's certificate chains to the CA file … and names <host>`
- ✗ `This database holds N top-ups paid with Razorpay TEST keys (the dry run). Going live on it would turn test money into real wallet balances: point DATABASE_URL at a fresh, empty database (docs/GO-LIVE.md step 6).`
