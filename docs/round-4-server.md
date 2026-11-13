# Round 4: R4s (server) report

Owner: server/** (Part A: fresh-eyes review of the round-3 server code; Part B: server items 1-8).
Spec: docs/round-4.md. New tests: server/test/r4-server.test.ts. New files: src/services/policy.ts,
src/services/risk.ts, src/db/migrations/006_round_4.sql (mirrored at the end of src/db/schema.sql).

## Done (Part B)

### B1. `GET /api/platform` adds `rules` (effective values, one constant per rule)
- New `server/src/services/policy.ts` `platformRules(config)`: the 21 contract keys, read at request time from the same
  config fields / constants the enforcing code uses (env overrides applied; a runtime config change shows up at once).
  `routes/public.ts` adds `rules` to the platform response.
- Constants made single (they were inline literals or private): `MAX_WITHDRAWAL_PAISE` (withdrawals.ts),
  `MAX_COMMISSION_BPS` (admin.ts approve + edit, was `max(3000)` twice), `MAX_SHIPPING_FEE_PAISE` (seller.ts, was
  `max(500_00)` with a hand-written "₹500"), `MAX_EVIDENCE_PHOTOS` (orders.ts) now live in config.ts;
  `TRUSTED_ORDER_MIN_PAISE` exported from auction.ts (was the private `CAP_MIN_ORDER_PAISE`); `TOPUP_COOLING_DAYS`
  and `BANK_CHANGE_HOLD_HOURS` were already exported. Bid limits go through `bidLimitRules()` (the engine's own
  fallback logic).
- Drift found and fixed: the courier "delivered" notification said "within 48 hours" hard-coded; it now quotes
  `rules.disputeWindowHours` (`markDelivered(..., disputeWindowHours)`, jobs.ts passes it).
- "All values are integers" is now guaranteed: config.ts `policyProblems` refuses to boot when COMMISSION_BPS (max
  3000), GST_ON_COMMISSION_BPS, TDS_BPS, SHIPPING_FEE_PAISE (max ₹500), DISPUTE_WINDOW_HOURS, SHIP_WITHIN_HOURS,
  AUTO_DELIVER_DAYS, AUTO_REFUND_AFTER_SHIP_BY_HOURS, NEW_USER_ORDER_THRESHOLD, STRIKES_TO_SUSPEND, STRIKE_WINDOW_DAYS
  or MIN_WITHDRAWAL_PAISE is fractional/negative, or ANTI_SNIPE_MS isn't whole seconds.
- Tests (r4-server.test.ts "B1"): exact keys + defaults + integers; env overrides and a live config change;
  the fixed limits are what the routes refuse (shipping fee, withdrawal, commission); boot refusals.
- Existing test changed (intentional): r3-legal.test.ts contract-1 `toEqual` gained `rules: expect.any(Object)`.

### B2. Legacy sellers add their legal name
- `PATCH /api/seller/me` (routes/seller.ts) accepts `{ legalName }` with the apply schema (trim, collapse spaces,
  2-120 chars, same character set, no contact info). Guarded write `... WHERE legal_name IS NULL OR blank`, so it
  works once; afterwards (or for the loser of two concurrent tabs) 409 `LEGAL_NAME_LOCKED` "Your legal name is on
  file. Contact support to change it." Audited (`seller.legal_name`, actor = the seller, details {legalName}) in the
  same transaction. A refused request applies nothing (a `shippingFeePaise` in the same body is rolled back too).
- The route moved from the approved-only router to the fulfilment one, so a suspended legacy seller can add it too
  (their statements carry it); `shippingFeePaise` still needs an approved seller (403 "Approved sellers only", as
  before). The response adds `legalName` next to `shippingFeePaise` / `defaultShippingFeePaise`.
- Tests ("B2"): validation messages (short, non-string, bad characters, too long, phone number), success visible in
  /seller/me and the public business block, the audit row, the 409 body and nothing changed, two concurrent tabs
  (one 200, one 409), suspended seller allowed / shipping refused, buyer 403.

### B3. Statements drop the deprecated round-2 keys
- routes/seller.ts `GET /api/seller/statements`: removed `totals.orders`, `totals.itemsPaise`, `totals.grossPaise`,
  `totals.netPaise`, `lines`, `from`, `to` (and the code that built `from`/`to`). Kept `totals.payoutsPaise`,
  `totals.refundedOrdersPaise`, plus `totals.refundedOrders` and the top-level `payouts` list (not on the drop list).
  The CSV is unchanged.
- Tests ("B3"): exact top-level and totals key sets; CSV still served.
- Existing tests changed (intentional): api-seller-admin.test.ts statement test now reads `orders[0]` /
  `totals.orderCount` / `sellerNetPaise` instead of `lines` / `totals.orders` / `netPaise`; r3-legal.test.ts asserts
  the round-2 keys are absent instead of present.

### B4. The LINKED_ACCOUNT oracle
- Message (services/auction.ts `checkBuyer`): `LINKED_ACCOUNT_MESSAGE` "You can't bid in this show. Contact support
  if you think this is a mistake." (Buy Now: "You can't buy in this show. ..."). Code stays `LINKED_ACCOUNT`, no
  `extra`; nothing says a phone matched or which one. The auto-bid "stopped" notification reuses the message.
- New migration `006_round_4.sql` (mirrored at the end of schema.sql): `risk_events (id, user_id, kind, ref_id,
  created_at)` + index `(user_id, kind, created_at DESC)`. Plain DDL, idempotent, PGlite and Postgres 16.
- New `services/risk.ts`:
  - `recordLinkedAccountRefusal(ctx, userId, lotId)`: one `linked_account` row (ref_id = the lot's seller); under
    the user's row lock it counts the last 24 h, and on the 3rd (`LINKED_ACCOUNT_ALERT_AFTER`) with no
    `linked_account_alert` row in the last 24 h it writes one and alerts every admin (ops_alert "@handle: 3
    linked-account refusals in 24 hours", naming the stores, never the number), pushed after COMMIT. Called by
    realtime/socket.ts for `bid:place`, `buynow:purchase` and `autobid:set` (live and not-yet-started lots) after
    the refused transaction, fire-and-forget. Engine-internal max-bid resolutions aren't counted (not user probes).
  - `recordAddressPhoneChange(q, userId, old, new)`: PATCH /api/me (routes/me.ts) now saves inside a transaction
    that locks the user row; a different address phone (last-10-digit key; the same number again is free) is
    recorded, and the 6th change in 24 h is 429 RATE_LIMITED "You can change the delivery phone number 5 times a
    day. Try again tomorrow, or contact support." with Retry-After; nothing in the refused request is saved.
    Always on (not tied to RATE_LIMIT): it is an anti-enumeration control, not load shedding.
- Tests ("B4"): exact refusal body (no phone/number words), max bid on a pending lot and Buy Now refused and counted
  the same way, alert exactly once on the 3rd refusal (body names the store, not the number), no second alert for
  the 4th/5th; 2 refusals no alert; a day-old burst + alert doesn't silence a new burst; address phone: 5 changes
  OK, 6th 429 with Retry-After and nothing saved, same number/other fields fine, the window moves after 24 h,
  8 parallel changes -> exactly 5 succeed.

### B5. Data minimisation for sellers
- New in routes/route-utils.ts: `SELLER_ADDRESS_DAYS = 30`, `sellerAddressMaskedSql(o)` (database time: status
  `refunded` with `shipped_at IS NULL`, or status `completed` with `COALESCE(completed_at, delivered_at, created_at)`
  older than 30 days) and `maskedAddress(a)` -> `{ name, city, state, pincode, masked: true }`.
- Seller-facing payloads: `GET /api/seller/orders` (the orders list; Fulfilment and the packing slips are built from
  it, there is no separate seller order-detail route) and `GET /api/orders/:id/receipt` when the viewer is the
  order's seller (and not an admin): `buyer.address` becomes the same masked object (the receipt never had a phone).
  The buyer and admins always see the full address. The SQL flag isn't exposed.
- Test ("B5"): five orders (refunded unshipped / refunded after shipping / completed 31 and 29 days ago / open):
  masked exactly for the first and third in the list and the seller's receipts (no phone, no street anywhere in the
  JSON), full for the rest; buyer and admin receipts and the buyer's order view full.

### B6. Socket identity after deletion, ban or logout-all
- realtime/socket.ts: the socket's user now carries the `tokenVersion` the handshake saw. After the socket joins
  its user room, the identity is re-checked (`loadAuthUser(id, tokenVersion)`: deleted, revoked or ban flag
  changed -> the socket is disconnected; the client reconnects with whatever its token is worth now). Joining
  first, then checking, closes the race: a change that committed before the check is seen by it; one that
  commits after it finds the socket in the room (disconnectUser).
- Privileged events (`bid:place`, `buynow:purchase`, `autobid:set`, `autobid:clear`, `chat:send`, `reaction` from a
  signed-in socket) wait for that check (`requireUser` is async) and are refused `UNAUTHENTICATED` "Your session has
  ended. Log in again." when it failed; a database error during the check fails closed and is retried on the next
  event. Guests can still react; watching (`show:join`) stays public.
- Chat also re-reads `deleted_at` and `token_version` with the ban flag on every message (a revoked socket that
  somehow stayed connected is dropped) and refreshes the handle it posts under.
- Tests ("B6"), driving the real handlers through the harness with the handshake's user lookup completing just
  before the change commits (and its disconnectUser finding no socket): deletion (bid/reaction sent at once wait
  for the check and are refused; no chat under the old handle), logout-all (no bid, no chat), ban (bid, chat,
  reaction, max bid refused), all sockets dropped; plus a logout-all whose disconnect missed the socket is caught by
  the next chat message. Verified that all four fail on the round-3 socket.ts.

### B7. 404, not 403, for someone else's ids
- GET /api/orders/:id and every other id route now answer a stranger exactly like an unknown id
  (`404 {code:'NOT_FOUND', error:'<Thing> not found'}`): routes/orders.ts (detail, confirm-delivery, cancel-late,
  dispute, review), routes/seller.ts (`lockedSellerOrder` = pack/ship/tracking/cancel, `lockOwnedShow`,
  `lockOwnedLot`, relist target show, dispute-response), services/shows.ts `getOwnedShow` (show detail, cancel,
  lots, reorder, go-live, end, start-next, pin, mute, mutes, unmute), and the engine's `startLot` /
  `cancelUnbidLot` (BidError NOT_FOUND "Lot not found" instead of FORBIDDEN "Not your lot"; app.ts maps it to 404).
  Already 404 before: receipt, withdrawals, top-up verify, bulk pack/ship (skipped as "Order not found"). Role guards
  ("Approved sellers only", "Admins only") stay 403: they reveal nothing about an id.
- Test ("B7"): 11 routes, for each the stranger's status and body equal those for a random UUID; owners still 200.
- Existing tests changed (intentional): r3-account.test.ts sweeps now require 404 (were "403 or 404");
  api-wave2.test.ts undo-start on another seller's lot 404 NOT_FOUND; api-seller-admin.test.ts relist into another
  seller's show 404; review-round2.test.ts "someone else's lot" 404 NOT_FOUND; engine-wave2.test.ts
  cancelUnbidLot by another user NOT_FOUND.

### B8. Accepted risks (recorded, not built)
- **Upload ownership is not tracked** (routes/uploads.ts): any signed-in user can reference any `/uploads/<uuid>.<ext>`
  they know as a lot image or evidence photo (e.g. a seller re-posting a buyer's dispute photo publicly). URLs are
  random UUIDs, a seller only ever sees evidence of their own orders, and uploads are stripped of location/device
  metadata (round 3), so the exposure is small. Building it means an `uploads` table (owner, purpose) checked by
  `uploadUrl` everywhere.
- **Receipts for pre-round-3 orders fall back to the buyer's current address** (routes/orders.ts receipt:
  `o.shipping_address ?? b.address`): only orders created before shipping addresses were captured have no snapshot;
  for them a seller opening the receipt sees the buyer's present address. With B5 the seller's copy is reduced to
  name/city/state/pincode once the order is 30+ days completed (or refunded unshipped), which narrows this further.

## Found and fixed in review (Part A)

Reviewed: services/account.ts (deletion and its checks), GET /api/me/export, GET /api/orders/:id/receipt,
GET /api/seller/statements, config.ts platform checks, lib/validation.ts, the reminder job's in-app notifications,
migration 005. Each fix below has a test that fails on the round-3 code.

### Review fix R1. `?month=0000-01` on statements was a 500
- server/src/routes/seller.ts (statements query schema, was `/^\d{4}-(0[1-9]|1[0-2])$/`): any 4-digit year passed,
  and `'0000-01-01'::date` raises "date/time field value out of range" (22008) on Postgres and PGlite, so a seller
  (or a fuzzer) typing year 0 got a 500 SERVER_ERROR and an error report. Year 0001 "worked" but produced
  `Invalid Date` bounds in JS. Fix: the month must be 20YY-MM (400 VALIDATION otherwise).
- Test: r4-server.test.ts "refuses months Postgres cannot represent..." (0000-01, 0000-12, 1999-12, 9999-01 -> 400;
  2001-01 -> 200).

### Review fix R2. Account deletion didn't re-check the ban under its row lock (ban evasion)
- server/src/services/account.ts `deleteAccount` (the `SELECT ... FOR UPDATE` at the start of the transaction, was
  `SELECT id, phone, handle, deleted_at`): the BANNED refusal lived only in the route's `auth.required`, which reads
  the user before the transaction. An admin ban committing in between (or a direct service call) still deleted the
  account, which frees the banned phone number for a fresh signup: exactly the ban evasion round 3 meant to stop.
  Fix: `banned` is read under the lock and refused with 403 BANNED.
- Test: "a ban that lands after the auth check still stops the deletion" (the ban commits right after the request's
  auth lookup; 403 BANNED, phone and deleted_at untouched; the service alone refuses too). Fails on round-3 code.

### Review fix R3. "Download my data" 3-a-day limit was bypassed by parallel requests
- server/src/routes/me.ts `GET /export` + services/account.ts: the count (`exportWaitSeconds`) ran outside any
  transaction and the audit row that it counts was written only after the whole export was built, so N parallel
  requests all read "0 today" and all got through (6 of 6 in the test), each running ~20 heavy queries (cheap DoS,
  and the DPDP limit the Privacy Policy states wasn't true). Fix: new `startExport()` locks the user row, checks the
  limit and writes the `account.export` audit row in one transaction, before building. (A build that then fails
  still uses the slot; rare, documented.)
- Test: "6 requests at once: exactly 3 exports, 3 refusals, 3 audit rows". Fails on round-3 code.

### Review fix R4. The 15-minute reminder could announce a cancelled, live or moved show
- server/src/services/jobs.ts step 11: the shows were selected first and each show's notification transaction then
  inserted `show_push_sent` + `show_starting` rows without looking at the show again. A seller cancelling (or going
  live, or moving the show) between the two meant followers got "X goes live in 5 min" after "X was cancelled" /
  "X is LIVE now", plus a push. Fix: inside the transaction the show is re-read `FOR SHARE` (status scheduled and
  still inside the 15-minute window; cancel, go-live, reschedule and deletion update or lock that row, so they
  serialise with it) and the minutes are recomputed from it.
- Tests: three cases (cancelled / gone live / moved to tomorrow right after the job's read): no notification, no
  `show_push_sent` row; an untouched show still gets "Diecast Dada goes live in 9 min". The three fail on round-3 code.

### Migration 006 test
- "006_round_4 migration": risk_events columns and index exist (current schema only, for the Postgres CI), re-running
  the file is harmless, mirrored verbatim in schema.sql.

## Reviewed, no change needed
- **config.ts platform checks**: required-in-production list, placeholder and example-domain refusals, format checks in
  any mode, overrides path: correct. (The new policy-number checks of B1 sit next to them.)
- **lib/validation.ts**: field labels, rupee wording for `...Paise`, schema messages winning over the map, int vs number,
  arrays, enums, unknown keys: no wrong or misleading sentence found.
- **migration 005**: idempotent, nullable columns for legacy rows, partial index matches the statement query.
- **Receipt**: 404 for strangers, no phone anywhere, line2 only when non-empty, old rows without a snapshot (B8).
- **Export**: only the user's own data (orders as buyer with store names, own chat, own reports without admin notes,
  push hosts only); the rate limit was the one real problem (R3).
- **Deletion checks**: every money/order path that could need the account afterwards (holds, live max bids, wallet incl.
  negative and in-flight Razorpay top-ups, withdrawals, disputes, seller orders/earnings, live show) is checked under the
  user and show row locks; bids, Buy Now and withdrawals lock the same user row. The ban re-check was missing (R2).

## Found, not fixed
- **Statement and receipt numbers can collide** (contract format, round 3 contracts 5/6): `BOLI-S-<YYYYMM>-<first 6 hex of
  seller id>` collides between two sellers once there are a few thousand (birthday bound ~4k sellers for 50%), and
  `BOLI-R-<first 8 hex of order id>` around ~77k orders. They are labels, not GST invoice serials (see round-3 S3a
  CROSS-OWNER 6), but two documents with the same number will confuse support and accountants. Changing the format is
  a contract change for both sides: suggest the full id, or a per-seller sequence, in a later round.
- **Seller application racing account deletion** (routes/seller.ts apply vs services/account.ts): apply doesn't lock the
  user row, so an application submitted in the same instant as a deletion can create a `pending` sellers row for the
  deleted (anonymised) user. Needs the user to do both at once; an admin would see `deleted_xxxxxxxx` in the queue.
  Cheap fix later: lock the user row in apply and refuse when `deleted_at` is set.

## Skipped
- Nothing from B1-B8. A real Postgres 16 run wasn't possible here (no local Postgres; the sandbox blocks the Docker
  socket); all new SQL is plain Postgres (`FOR SHARE`, `array_agg(DISTINCT ...) FILTER`, `btrim`, interval maths, an
  idempotent `CREATE TABLE/INDEX IF NOT EXISTS`) and the migration test filters by `current_schema()` for CI.

## Tests and results
- New: `server/test/r4-server.test.ts`, 24 tests (B1 x4, B2 x2, B3 x2, B4 x3, B5, B6 x4, B7, migration 006, review
  R2/R3 x1 each, R4 x4). Alone: 24/24 green (PGlite). The B6 and R2-R4 tests were checked to fail on the round-3 code (round-3 file swapped
  back in); R1's 500 was reproduced directly on PGlite (`'0000-01-01'::date` -> SQLSTATE 22008).
- Existing tests edited for intentional behaviour changes (listed under each item): r3-legal.test.ts (platform body
  gains `rules`; statement round-2 keys now absent), api-seller-admin.test.ts (statement keys; relist into another
  seller's show 404), api-wave2.test.ts (undo-start on another seller's lot 404 NOT_FOUND), review-round2.test.ts
  (someone else's lot 404 NOT_FOUND), engine-wave2.test.ts (cancelUnbidLot by another user NOT_FOUND),
  r3-account.test.ts (authz sweeps require 404).
- Full suite `npx vitest run` (16:18-16:33 IST, load average 100-210 with the web owner's runs): 18 files, 299 tests:
  **294 passed, 2 skipped (the usual Postgres-only ones), 3 failed**. All 3 were 60 s vitest timeouts ("Hook timed out
  in 60000ms" x2, "Test timed out in 60000ms" x1) on the first test/hook of auction.test.ts, engine-faults.test.ts
  and engine-money.test.ts, no assertion failures. Re-run of those 3 files alone right after: **3/3 files, 39/39
  passed**. Net: all green.
- Batches during the work: api-wave2 + api-seller-admin + review-round2 + engine-wave2 + r3-account + r3-legal 92/92;
  realtime + platform-wave2 + security + review-round2 + api + r3-account + r4-server 141/141.
- `npx tsc --noEmit -p .`: clean.
- Not run: real Postgres 16 (see Skipped); CI runs it.

## CROSS-OWNER REQUESTS
1. **R4w (B1, legal pages / Contact)**: `GET /api/platform` now has `rules` with exactly the 21 spec keys, integers, the
   effective values (env overrides applied, read per request). Units: `...Hours`, `...Days`, `...Seconds`, `...Paise`,
   `...Bps` (800 = 8%). Defaults: 48/48/72/10 h-h-h-d, cooling 7 d, withdrawals ₹100-₹1,00,000, anti-snipe 5 s, bid limits
   ₹25,000 / ₹1,00,000 after 3 orders of ₹200+, commission 800 bps (max 3000), GST 1800, TDS 10, 5 strikes in 30 days,
   shipping max ₹500, 6 evidence photos, 24 h bank-change hold.
2. **R4w (B2, seller dashboard banner)**: `PATCH /api/seller/me {legalName}` -> 200 `{shippingFeePaise,
   defaultShippingFeePaise, legalName}`. Errors: 400 VALIDATION "legalName: <sentence>" (same sentences as Apply), 400
   CONTACT_INFO for a phone/UPI/link in it, 409 `{code:'LEGAL_NAME_LOCKED', error:'Your legal name is on file. Contact
   support to change it.'}`. Works for approved AND suspended sellers (a suspended seller sending `shippingFeePaise` still
   gets 403). After success `GET /api/seller/me` returns the name.
3. **R4w (B3)**: removed `totals.orders/itemsPaise/grossPaise/netPaise`, `lines`, `from`, `to`. Still there:
   `totals.payoutsPaise`, `totals.refundedOrdersPaise`, and also `totals.refundedOrders` and the `payouts` list (not on the
   drop list). Statements now refuse a month outside 20YY-MM (400 VALIDATION "month: YYYY-MM").
4. **R4w (B5)**: masked address = `{ name, city, state, pincode, masked: true }` (no line1, line2, phone) in
   `shippingAddress` of `GET /api/seller/orders` items (Fulfilment, PackingSlips) and in `buyer.address` of the receipt
   when the viewer is the seller (the receipt's `buyer.name` is unchanged). Buyer and admin views never masked. (Your
   `isMaskedAddress`/`placeLine` already match this.)
5. **R4w (B4)**: LINKED_ACCOUNT refusals now read "You can't bid in this show. Contact support if you think this is a
   mistake." (Buy Now: "You can't buy in this show. ..."). `PATCH /api/me` can now answer 429 RATE_LIMITED "You can change
   the delivery phone number 5 times a day. Try again tomorrow, or contact support." (Retry-After) when the address phone
   changes a 6th time in 24 h: show the message on the address form. Saving the same number is never limited.
6. **R4w (B6)**: a socket whose session was revoked (deleted account, ban, log out everywhere) gets
   `{ok:false, code:'UNAUTHENTICATED', error:'Your session has ended. Log in again.'}` on bid / buy / max bid / chat /
   reaction and is disconnected; on reconnect it is a guest (or the banned identity). Treat that code like an HTTP 401
   (clear the token, offer login).
7. **R4w (B7)**: someone else's order/show/lot/dispute is now 404 NOT_FOUND ("Order not found" etc.), never 403
   "Not your ...". Pages that special-cased 403 should show their not-found state.
8. **R4w (Privacy Policy, W7)**: the 3-exports-a-day limit is now enforced exactly (parallel requests included). Optional:
   mention that the delivery phone can be changed 5 times a day (fraud prevention).
9. **Integrator**: migration 006 (`risk_events`) runs with the normal migrate step; no new env vars. New boot refusals
   (B1): fractional or negative policy numbers in env (e.g. `DISPUTE_WINDOW_HOURS=48.5`, `ANTI_SNIPE_MS=2500`,
   `COMMISSION_BPS` above 3000, `SHIPPING_FEE_PAISE` above 50000) now stop the server with a ConfigError line each;
   check hosting dashboards before deploying.
