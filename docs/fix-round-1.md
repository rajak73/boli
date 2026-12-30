# Fix round 1 (after the v2 rewrite)

> A record of the plan as written at the time; it is not kept up to date. The migrate script it asks for lives in `server/src/migrate.ts` (`npm run migrate -w server`), and admins are made with `npm run admin -w server -- grant <phone>`.

Source of truth for every item: `docs/fix-verification-2026-11-12.md`. Search for the audit ID
(e.g. `### MONEY-7:`) or the new-bug title. Background audit: `docs/audit-2026-11.md`.

## Ground rules (all owners)
- Edit only files you own (below). New files inside your area are fine. Anything else goes under
  CROSS-OWNER REQUESTS in your final report.
- Money is integer paise. Every racing state change is a guarded UPDATE in a transaction that locks the row.
- NEVER call ctx.db.query / ctx.db.tx inside a db.tx callback: use the transaction's `q`. The PGlite adapter
  throws on it, because it deadlocks.
- Notifications and socket emits that depend on a transaction go out AFTER it commits
  (createNotification inside, pushNotifications after).
- Node: prefix PATH with /Users/rajakumar/.nvm/versions/node/v22.23.1/bin. Tests: `cd server && npx vitest run`,
  `cd web && npx vitest run`. Typecheck: `npx tsc --noEmit` in each. Don't start servers (port binding is blocked).
  Use the in-process harnesses (light-my-request, server/test/realtime-harness.ts, web/test/stack.ts with
  web/test/socket-bridge.ts).
- Add a regression test for every high/medium item you fix. Keep every existing test green (update a test
  only when the behaviour intentionally changed).
- Final report: items done, items skipped with reasons, tests added and results, CROSS-OWNER REQUESTS.

## R1: engine + money services (server)
Owns: server/src/services/{auction,orders,wallet,ledger,jobs,notifications}.ts, server/src/lib/money.ts,
server/src/db/migrations/** (add `003_fix_round_1.sql`; also append its statements to server/src/db/schema.sql,
which mirrors 001+002+003), server/src/db/seed.ts, server/test/{helpers,auction}.ts + new server/test/engine-*.test.ts.
Items:
- NEW high: readBidder's single FOR UPDATE statement reads balance/holds from a stale snapshot. Lock the user row
  in one statement, then read balance and holds in a separate statement (fresh READ COMMITTED snapshot).
  Same fix anywhere else that locks and reads in one statement.
- ENGINE-10 (24h spend cap for new accounts, across bids, wins and Buy Now, inside the locked tx), ENGINE-14
  (timer tests with autoTimers + fake timers, fix the burst test, fault-injecting Db for settlement and
  reconciler, show-lock races, assertInvariants afterEach), MONEY-10 (migration: disputes.order_id unique only
  WHERE status='open'; S2 changes the route that blocks a second dispute, R2 the admin side), MONEY-7 (service
  side: export refundOpenOrders options used by R2; payout hold check helper `isPayoutHeld(q, sellerId)` = seller
  suspended or banned).
- NEW medium: withdrawals cash-out of top-up money. Implement `withdrawableBalance(q, userId)` in
  services/wallet.ts: wallet balance minus holds minus top-ups credited in the last 7 days not yet spent
  (spent first from oldest). Withdrawals route (R2) uses it.
- NEW medium: Buy Now that times out with BUSY may still commit; add DB-level idempotency: a
  `request_id` column on order_items (migration) with a unique index on (order_id, lot_id, request_id) or a
  dedicated `purchase_requests(user_id, request_id PK, result jsonb)` table checked inside the tx.
- NEW low: refundOrder pushes notifications before COMMIT (return pending notifications or push after
  commit via a callback), settleFailed doesn't check whether the abandoned attempt committed, late-committing
  bid hold release, auto-end job ends real active shows (also count viewers/joins or require > 2x idle),
  withdrawals unique reference index (migration).
- PROD-13: helpers.ts makeFixture uses createTestDb() (TEST_DATABASE_URL support) so CI can run on Postgres.

## R2: seller + admin + order + withdrawal routes (server)
Owns: server/src/routes/{seller,admin,orders,withdrawals,route-utils}.ts, server/src/services/{shows,moderation}.ts,
server/test/api*.test.ts.
Items:
- NEW high: seller dispute response field mismatch (server expects {text}, client sends {response}). Accept
  `response` (the web owner keeps sending {response}); min 10 chars.
- MONEY-7 + SELLER_ADMIN_UX-11 + NEW "banning a seller leaves paid orders unshippable": kill switch and suspend
  accept {refundUnshipped?: boolean} (default true for ban) and call refundOpenOrders. /admin/payouts shows
  held sellers (flag) and POST refuses payouts to suspended/banned sellers unless {override: true} (audited).
- MONEY-10 route side in orders.ts: only block a new dispute while one is OPEN.
- MONEY-11: banned users get a restricted allow-list (GET /wallet, GET /orders, GET /orders/:id,
  confirm-delivery, dispute, cancel-late, withdrawals), handled in auth (request S2) or in your routes via a
  `auth.requiredAllowBanned` the S2 owner adds. Coordinate through a cross-owner request if needed.
- FLOWS-9 (seller cancel-show uses cancelScheduledShow), FLOWS-13 (goLive refuses for 24h after a kill switch on
  that seller unless an admin clears it: sellers.live_blocked_until column, requested from R1's migration;
  admin `POST /admin/sellers/:id/clear-live-block`), SELLER_ADMIN_UX-2 (seller "change bank details" route:
  re-encrypts, holds payouts 24h by setting sellers.bank_changed_at; admin sees it), SELLER_ADMIN_UX-3 (unmute route
  DELETE /seller/shows/:id/mute/:userId + GET muted list; the mute system message stays private to the host),
  SELLER_ADMIN_UX-9 (relist an unsold item from an ended show into another of the seller's scheduled/live shows:
  accept {showId}), SELLER_ADMIN_UX-10 (seller cancel: no strike when cancelled before ship_by with a reason in
  {out_of_stock, damaged_before_shipping}; still a strike after ship_by; optional per-item cancel = partial
  refund of those items), SELLER_ADMIN_UX-12 (GET /seller/statements?month=YYYY-MM -> JSON + ?format=csv),
  SECURITY-10 (carrier enum; review comments moderated).
- NEW: dispute refunds notify the seller twice (drop the duplicate), duplicate UTR returns 500 (map unique
  violations to 409), seller cancellations strike per order (see SELLER_ADMIN_UX-10).

## S2: platform, auth, realtime, config (server)
Owns: server/src/{app,config,index,context,web}.ts, server/src/db/index.ts, server/src/lib/{auth,ratelimit,util,moderation,crypto}.ts,
server/src/realtime/socket.ts, server/src/routes/{auth,me,public,wallet,uploads}.ts, server/src/services/{payments,video,storage,emitter}.ts,
server/package.json, .env.example, .github/**, server/test/{realtime*,security,platform}.test.ts.
Items:
- PROD-5 (default webDistDir to ../web/dist when it exists unless API_ONLY=1; fix the comment), PROD-14
  (document the build; web build deps stay dev deps, documented as `npm ci --include=dev && npm run build`),
  PROD-13 (CI workflow `.github/workflows/ci.yml` with a postgres:16 service and TEST_DATABASE_URL), PROD-17
  (structured error logs with request id, user id and socket id; job-step failure alerts to admins via
  createAdminAlert; an optional SENTRY_DSN hook stub, no new heavy deps), SECURITY-9 + NEW "lock a victim out of
  login" (verify throttle keyed on (phone, ip), and no per-phone verify count when no live OTP exists),
  SECURITY-13 (webhook events list in .env.example), SECURITY-18 (POST /api/auth/logout-all bumps token_version;
  normal logout stays client-side), NEW CGNAT (raise per-IP limits for video-token, search and OTP request
  substantially; key limits per user when logged in), NEW injectMeta `$` patterns (use a replacer function),
  NEW memory-only Buy Now idempotency (use R1's DB-level idempotency; pass requestId through), NEW concurrent
  migrators wait on the migration lock (pg_advisory_lock with timeout ~60 s instead of failing after 5 s), NEW
  `npm run migrate -w server` script (scripts/migrate.ts), NEW pooler note (document: needs a session-mode
  connection for the engine lock), MONEY-11 auth part: `auth.requiredAllowBanned` middleware for R2.
- BUYER_UX-11 server part: loadMe returns `bidCapPaise` (null when uncapped) using the engine's eligibility rule.
- BUYER_UX-15 server part: GET /wallet holds include bid_paise and show title; history rows include order/show context.
- BUYER_UX-17 server part: app.ts validation message when first.path is empty -> message alone.
- REALTIME-12 server part: buynow:update and show:pinned payloads include showId (they're emitted from
  seller.ts/engine; send the cross-owner request to R1/R2 owners if the emit is theirs), and join/leave order-safety in socket.ts.

## W: web
Owns: everything in web/src/** and web/test/**, web/index.html, web/public/**.
Items:
- NEW high: Fulfilment dispute response (keep sending {response}; the server accepts it after R2's fix).
- NEW medium: packing slips route `/seller/orders/print` in App.tsx; Quick lot sheet resets after a successful
  listing; join ack after unmount must not leave a newly mounted room (useLiveShow); Admin Disputes "Partial"
  tab filter; "Withdraw" hidden on sold-out Buy Now; LotForm phantom condition change; new-show sheet uses
  the platform default shipping fee (from /seller/me or the config) not a hard-coded ₹79; Dashboard lists
  cancelled shows; OrderDetail shows dispute evidence photos and the refunded amount.
- REALTIME-4 (Studio "Camera on this device / Controls only" toggle; VideoStage waiting logic), REALTIME-12 client
  (useLiveShow.mine requires matching showId), BUYER_UX-11 client (show the new-account cap from me.bidCapPaise in
  the custom bid sheet and on NEW_USER_CAP), BUYER_UX-15 client (holds show bid + shipping, history rows show the
  show/item), BUYER_UX-17 (onboarding next param from the live room), SECURITY-18 client ("Log out of all devices"
  on Me), SELLER_ADMIN_UX-2/3/9/10/12 UI for R2's new routes (change bank details, unmute + muted list, relist into
  another show, cancel reasons, monthly statement view + CSV download, per-show summary), MONEY-7 UI (kill
  switch/suspend sheets get a "Refund unshipped orders" checkbox; payouts show held sellers).
- NEW low: newer() compares more than bidCount (use bidCount, then endsAt/serverNow), Buy Now requestId not reused
  after a definitive answer, shipping display when already covered (use myBundle or holds), "Log in to bid"
  shown to logged-in users whose /me failed, chat jumps while scrolled up, a 401 from an old token must not clear a
  newer token (compare the token used for the request).
