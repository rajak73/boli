# Round 5: R5s (server) report

Owner: server/** (Part A: fresh-eyes review of the round-4 server code; Part B: server items 1-6).
Spec: docs/round-5.md. New tests: server/test/r5-server.test.ts. Migration: server/src/db/migrations/007_round_5.sql
(mirrored at the end of server/src/db/schema.sql).

Final report (items were appended as they finished). All green: full suite 20 files, 352 passed + 2 skipped; tsc clean.

## Done (Part B)

### B1. Unique document numbers
- New migration `server/src/db/migrations/007_round_5.sql` (mirrored verbatim at the end of schema.sql; header line
  updated): sequences `orders_receipt_no_seq` / `sellers_seller_no_seq`; columns `orders.receipt_no BIGINT` and
  `sellers.seller_no BIGINT`, backfilled for existing rows in `(created_at, id)` / `(created_at, user_id)` order with
  the id compared `COLLATE "C"` (byte order: the same result on PGlite and on any Postgres locale; for UUIDs it is the
  plain order), after any number already given; the sequence is then moved to the highest number (only forwards, so a
  re-run never rewinds it); `DEFAULT nextval(...)` (so every insert path, including the engine's order creation and
  seller apply, is numbered at creation without code changes), `NOT NULL`, unique indexes `orders_receipt_no_key` /
  `sellers_seller_no_key`, sequences `OWNED BY` their columns. Every statement is idempotent. Gaps are possible (a
  rolled-back insert, and a re-application after rejection, use up a value); duplicates are not.
- `routes/route-utils.ts`: `receiptNumber(n)` = `BOLI-R-` + n padded to 6 digits (BOLI-R-1000000 past 999999);
  `statementNumber(month, n)` = `BOLI-S-<YYYYMM>-` + n padded to 5. Used by `GET /api/orders/:id/receipt`
  (`o.receipt_no`) and `GET /api/seller/statements` (`seller_no`). Same JSON keys.
- A seller keeps their number when re-applying after a rejection (the upsert doesn't touch it).
- Tests (r5-server.test.ts "B1", "007_round_5 migration"): receipt format on the buyer/seller/admin copies,
  consecutive numbers, 7 digits after `setval(999999)`, unique violation on a duplicate; statement format for two
  sellers, a new applicant gets max+1 and keeps it after reject + re-apply, 6 digits after 99999; migration on a
  pre-round-5 database: ties broken in byte order ('B' before 'a'), re-run changes nothing, serials continue (4, 5),
  never rewind, NOT NULL and unique enforced, indexes present (current_schema, for the Postgres CI), schema.sql
  mirror, a fresh database starts at 1.
- Existing test changed (intentional): r3-legal.test.ts receipt (contract 5) and statement (contract 6) expected
  numbers now read `receipt_no` / `seller_no`.

### B2. Legal names in Indian scripts
- routes/seller.ts `legalName` (used by apply and `PATCH /api/seller/me`): the character class adds U+200C/U+200D.
  Trimming before the length check: leading whitespace and joiners go (`/^[\s\u200C\u200D]+/u`); at the end,
  whitespace and only those joiners that do NOT follow a combining mark go (`/(?:\s|(?<!\p{M})[\u200C\u200D])+$/u`,
  the same end pattern the web uses); then inner whitespace collapses. So a name of joiners alone (or one letter plus
  joiners) fails "Enter your legal name", while a final old-style Malayalam chillu (consonant + virama + ZWJ, as in
  Arjun or Menon) keeps its joiner. Everything else invisible stays refused (U+200B, U+202E, U+2066, U+00AD...).
  Pattern now `^[\p{L}\p{M}\d .,&'()\/\u200C\u200D-]+$` (u flag).
- Correction found by R5w (relayed by the integrator): my first version trimmed every joiner at the end
  (`[\s\u200C\u200D]+$`), which dropped the final ZWJ of names ending in an old-style chillu, e.g. Arjun Menon in
  Malayalam, so they would have been stored and printed on receipts and statements with a different spelling. My
  test had joiners only in the middle of the name. Fixed as above. The new test failed on the first version
  (the stored name ended in virama U+0D4D instead of virama + ZWJ).
- Tests ("B2"): Malayalam chillus (ZWJ), Devanagari half form (ZWJ) via apply, Kannada (ZWNJ) via PATCH, edge
  joiners dropped, joiners-only refused (apply and PATCH), RLO / ZWSP / isolate / soft hyphen refused; Arjun Menon in
  Malayalam (both words end in virama + ZWJ) round-trips unchanged through apply (stored, and in GET /api/seller/me)
  and through PATCH with spaces around it; a trailing joiner after a letter or a space is still dropped.

### B3. Admin deleted marker
- routes/admin.ts: `GET /api/admin/users` and `GET /api/admin/sellers` select `u.deleted_at`: `deletedAt` is an ISO
  string or null on every row.
- Test ("B3"): an applicant who deleted their account: deletedAt (ISO, equal to users.deleted_at) in the users search
  and in `?status=closed`; null for rohan and for every approved seller.

### B4. More limits in platform.rules
- services/policy.ts: `exportsPerDay` = `EXPORTS_PER_DAY` (services/account.ts, 3) and `addressPhoneChangesPerDay` =
  `ADDRESS_PHONE_CHANGES_PER_DAY` (services/risk.ts, 5): the constants the routes enforce. 23 keys now.
- Test ("B4"). Existing test changed (intentional): r4-server.test.ts B1 exact key list and default values gained the
  two keys.

### B5. Socket rate-limit penalty
- realtime/socket.ts: `RATE_PENALTY_MS = 60_000` (exported). The MAX_RATE_STRIKES disconnect now records a penalty
  (in memory, `ctx.clock` based, swept every minute, bounded at 50k keys) and the handshake middleware refuses a
  penalised identity with a connect error: `err.message === 'RATE_LIMITED'`, `err.data = { code: 'RATE_LIMITED',
  error: 'Too many requests. Try again in N s.', retryAfterSeconds: N, retry: true }` (N = whole seconds left,
  rounded up; same `retryAfterSeconds` name as HTTP 429 bodies).
- Keyed by user for a signed-in socket (a new IP doesn't help) and by IP only for a guest: a flooding account must not
  lock out everyone behind the same carrier NAT IP, so a signed-in user on a penalised guest IP still connects, and
  other users on the flooding user's IP connect. A guest whose address is unknown has nothing to key on.
- Strikes now count inside a one-minute window (`RATE_STRIKE_WINDOW_MS`, 60 refused events within 60 s). Before, they
  counted for the socket's whole life. That didn't matter when the disconnect only meant a quick reconnect, but with a
  60 s penalty a fast bidder in a long show could add up 60 refusals over hours of bidding wars and be locked out
  mid-auction. A real flood reaches 60 in well under a second, so the existing flood test is unchanged.
- Tests ("B5"): signed in: refused with the exact body, still refused 30 s in with <= 30 s left, back after the
  period; other user on the same IP fine; guest: refused by IP, other IP fine, signed-in user on that IP fine;
  59 refusals, then 59 more an hour later: still connected and no penalty, but the 60th inside one minute disconnects
  and penalises (this last test failed on the lifetime counter).

### B6. Seller apply vs account deletion
- routes/seller.ts `POST /api/seller/apply`: one transaction that first takes the user row lock (`SELECT deleted_at,
  banned ... FOR UPDATE`, the lock account deletion takes) and refuses 401 UNAUTHENTICATED "Please log in" for a
  deleted account (deletion's own answer) and 403 BANNED for a ban that landed after the auth check; the upsert and
  the ALREADY_APPLIED read run inside it. A deletion arriving later waits and then closes the application with the
  seller row.
- Tests ("B6"): deletion committing right after the apply's auth lookup -> 401, no sellers row; a ban in the same
  spot -> 403, no row; a normal application then 409 ALREADY_APPLIED "Application already pending".

## Found and fixed in review (Part A)

Reviewed with `git diff 5728795 cb3fccc -- server`: services/policy.ts, services/risk.ts, migration 006, the socket
re-validation (realtime/socket.ts), address masking (route-utils.ts, seller orders list, receipt), the 404 changes
(orders.ts, seller.ts, shows.ts, engine startLot/cancelUnbidLot), `PATCH /api/seller/me` legalName, the export lock
(account.ts startExport), plus the round-4 jobs.ts reminder re-check and config.ts policyProblems.

### Review fix R1. One retried tap counted as two or three linked-account refusals (false admin alert)
- server/src/realtime/socket.ts, `bid:place` / `buynow:purchase` (round-4 `watchLinked(u.id, lotId, p)`, ~line 450
  of the round-4 file): the in-memory `idempotent()` map hands a repeat of a requestId the SAME promise while the
  first attempt is still running (a client retry after an ack timeout, or the same tap re-sent after a reconnect:
  the map is shared by all sockets). Every copy then went through `watchLinked`, so one refused attempt wrote one
  `linked_account` risk event per copy. A single tap plus two retries reached LINKED_ACCOUNT_ALERT_AFTER (3) and sent
  every admin "@user: 3 linked-account refusals in 24 hours" for what was one attempt.
- Fix: `idempotent()` already says whether the call started the work (`fresh`); `watchLinked(..., fresh)` records only
  for the copy that ran the engine. A retry after the first attempt failed runs the engine again and still counts
  (the failure is forgotten), so real repeated attempts are counted as before.
- Test: r5-server.test.ts "review: a bid or Buy Now sent twice with one requestId..." (two copies of one bid -> 1
  event, two copies of one Buy Now -> 2 in total, then a real third tap -> 3 and exactly one alert). Failed on the
  round-4 code (`expected 2 to be 1`).

## Reviewed, no change needed
- **services/policy.ts**: every key reads the same config field / constant its enforcing code uses (checked each:
  withdrawals min/max, ship-by, auto-refund, auto-deliver, dispute window, strikes, trusted threshold, anti-snipe,
  fees, bank hold); integers guaranteed by config.ts policyProblems.
- **services/risk.ts**: address-phone limit runs under the user row lock in the same transaction as the save (parallel
  saves counted in turn; refused request saves nothing; same number free; only write path for the address is
  PATCH /api/me); alert dedup under the user lock; Retry-After from the oldest event in the window.
- **migration 006**: idempotent, mirrored, PGlite/Postgres plain DDL.
- **socket re-validation**: join-then-check closes the race; DB error fails closed and retries; chat re-reads
  deleted_at/token_version; revoked acks go out after the disconnect, which socket.io drops (the client just
  reconnects), so the unban-race case doesn't log anyone out.
- **address masking**: every seller-facing payload with a buyer address is covered (seller orders list = Fulfilment
  and packing slips; receipt for the seller); no other route or notification carries a buyer address to a seller;
  statements/CSV carry none.
- **404 changes**: no remaining "Not your ..." 403; the checks before the ownership test (startLot price) only look
  at the input, so they reveal nothing about the id.
- **PATCH /api/seller/me**: guarded single write, audit in the same transaction, a refused request rolls back the
  shipping change, route order in the router is fine (fulfilment/selling mounted last).
- **export lock**: check + audit row in one locked transaction; buildExport outside it (documented slot use on failure).

## Found, not fixed
- **Orders refunded after they shipped are never minimised** (round-4 B5 rule, routes/route-utils.ts
  `sellerAddressMaskedSql`): the agreed rule masks "refunded before it shipped" and "completed 30+ days ago", so an
  order refunded after shipping (lost or returned parcel, dispute refund) shows the seller the full address forever.
  Masking it 30 days after `refunded_at` is a one-line SQL change and needs no web change (the web renders
  `masked: true` generically), but it changes the agreed rule. Integrator's call.
- **`rules.exportsPerDay` when `RATE_LIMIT=0`**: like the other per-user HTTP limits, the export limit applies only
  while `config.rateLimit` is on (the production default). With RATE_LIMIT=0 in production, exports are unlimited
  while the Privacy Policy still says 3. RATE_LIMIT=0 is a test / load-test switch, so I left it as is. Worth a
  line in the launch checklist. (The address-phone limit is always on.)

## Skipped
- Nothing from items 1-6.
- **Real Postgres 16 run**: not possible here. Homebrew postgresql@16 is installed, but the sandbox blocks SysV shared
  memory (initdb inside it fails with `shmget ... Operation not permitted`). Starting a throwaway cluster outside the
  sandbox (TMPDIR, Unix socket only, no TCP port) was refused by the permission check, so I deleted it. Migration 007
  is plain Postgres: sequences, `ALTER TABLE ... ADD COLUMN IF NOT EXISTS / SET DEFAULT nextval / SET NOT NULL`,
  `UPDATE ... FROM` with `row_number() OVER`, `setval` guarded by the sequence's own `last_value/is_called`,
  `COLLATE "C"`, `CREATE UNIQUE INDEX IF NOT EXISTS`, `ALTER SEQUENCE ... OWNED BY`. All objects are resolved through
  search_path, which suits CI's per-test schemas. The migration test filters by `current_schema()` and includes a
  locale-sensitive tie ('B' vs 'a'), so CI's Postgres (usually en_US.UTF-8) checks the byte-order backfill for real.

## Tests and results
- New: `server/test/r5-server.test.ts`, 13 tests: review R1 x1, B1 x2, migration 007 x1, B2 x2, B3 x1, B4 x1, B5 x3,
  B6 x2. Seen failing before each fix: R1 (`expected 2 to be 1`), B6 x2 (200 + a pending row), the B5 strike-window
  test (the socket disconnected on the lifetime counter), the B2 chillu test (final ZWJ dropped). The B1-B5
  feature tests failed before their features existed (first run: 10 of 11 failed; the migration test was written
  after the migration file).
- Existing tests edited for intentional behaviour changes: r3-legal.test.ts (receipt and statement numbers now from
  `receipt_no` / `seller_no`), r4-server.test.ts (B1 rules key list and defaults gain `exportsPerDay` and
  `addressPhoneChangesPerDay`).
- Final full suite `npx vitest run` (22:19-22:25 IST, final code): **20 files, 352 passed, 2 skipped** (the usual
  Postgres-only ones), 0 failed. 20 files / 354 tests include the go-live agent's new golive.test.ts and its edits
  running in parallel.
- Earlier runs, for the record. 21:10-21:17 (everything except the chillu fix): 19 files, 309 passed + 2 skipped,
  0 failed. 21:23-21:41 (final code): the machine stalled (failing tests reported 400-430 s against 60 s limits):
  288 passed, 19 skipped, 5 failed, ALL 60 s vitest timeouts ("Hook/Test timed out in 60000ms", no assertion
  failures) in api, r4-server, security, auction, engine-faults, engine-timers, r3-legal (migration test) and
  r5-server (migration test). Re-runs: r5-server + r4-server + r3-legal + api together 61/61; security + auction +
  engine-faults + engine-timers together stalled again (3 more timeouts at ~904 s each, 64 passed); then each alone:
  auction 14/14, engine-faults 9/9, engine-timers 5/5, security 44/44. The 22:19 run above is the clean full result.
- `npx tsc --noEmit -p .`: clean (exit 0) after the final code.
- Not run: real Postgres 16 (see Skipped); CI runs it.

## CROSS-OWNER REQUESTS
1. **R5w (B1, receipts and statements)**: same keys; `receiptNumber` = `BOLI-R-` + at least 6 digits (BOLI-R-000042;
   7+ digits once past 999999, e.g. BOLI-R-1000000), `statementNumber` = `BOLI-S-<YYYYMM>-` + at least 5 digits
   (BOLI-S-202611-00007). Print layouts and fixtures must not assume a fixed width or hex characters.
2. **R5w (B2, LegalName.tsx)**: the server rule is: strip leading `/^[\s\u200C\u200D]+/u`, strip trailing
   `/(?:\s|(?<!\p{M})[\u200C\u200D])+$/u` (your end pattern), collapse `\s+` to one space, then 2-120 characters
   matching `/^[\p{L}\p{M}\d .,&'()\/\u200C\u200D-]+$/u`. Messages unchanged.
3. **R5w (B3, admin)**: `deletedAt` (ISO string or null) is on every row of `GET /api/admin/users` and
   `GET /api/admin/sellers` (every status).
4. **R5w (B4, Privacy Policy)**: `rules.exportsPerDay` (3) and `rules.addressPhoneChangesPerDay` (5), integers;
   `rules` has 23 keys now.
5. **R5w (B5, socket)**: the shape you read is the shape sent: `connect_error` with `err.message === 'RATE_LIMITED'` and
   `err.data = { code: 'RATE_LIMITED', error: 'Too many requests. Try again in N s.', retryAfterSeconds: N, retry: true }`.
   N is the time LEFT, so connecting earlier is refused again with a smaller N. The flood disconnect itself has
   no reason attached (you see 'io server disconnect'); the reason comes with the refused re-handshake.
   Interpretation of "that user's or IP's": a signed-in socket is penalised by user (a new IP doesn't help); the IP
   is penalised only for a guest flood, so people sharing a carrier NAT IP with a flooding account aren't locked out.
6. **Integrator**:
   - Migration 007 runs with the normal migrate step. No new env vars. It numbers existing orders and sellers once. A
     receipt printed or downloaded before the deploy carries the old hex number (BOLI-R-1A2B3C4D), and the same order
     shows BOLI-R-000123 afterwards. Before launch this doesn't matter; after it, support should know both formats.
   - Behaviour changes worth a line in the release notes: the socket flood disconnect now needs 60 refused events
     inside one minute (it was 60 over the connection's life) and is followed by a 60 s reconnect refusal; seller
     apply answers 401 / 403 when a deletion / ban lands mid-request.
   - Found-not-fixed items above: refunded-after-shipping addresses (rule decision) and RATE_LIMIT=0 vs the stated
     export limit (launch checklist).
