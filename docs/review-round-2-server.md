# Review round 2: server

Owner: server/** only. Baseline: HEAD 2e1b1c6, server 223 tests pass (2 Postgres-only skips), typecheck clean.
Items are appended as they are finished (protection against session restarts).

## Fixed

### 1. CI blocker: engine-timers.test.ts hangs / times out on real Postgres 16 (test harness, not the engine)
- Files: server/test/engine-timers.test.ts (`settle`, `waitFor`), server/test/helpers.ts (`realSleep`, faultDb delays).
- Reproduced locally against postgres:16-alpine (OrbStack, TEST_DATABASE_URL): the same tests failed/hung as in
  CI run 43264462923; on PGlite all passed.
- Cause 1: `waitFor` polled a fixed 200 event-loop turns (`advanceTimersByTimeAsync(0)` + `setImmediate`). With
  PGlite (in-process WASM) a transaction completes in a few turns; a real Postgres round trip takes real
  milliseconds, so 200 turns (a few ms of wall time) ended before the settlement transaction did:
  "timed out waiting for lot:ended" (tests 2 and 3 in CI; test 1 passed by luck).
- Cause 2: `faultDb.delayQuery` slept on the global `setTimeout`, which the test fakes. On Postgres the delayed
  statement is reached only after real I/O (pool connect + BEGIN), i.e. after the test had already advanced the
  fake clock, so the 600 ms "slow database" delay was never released: the bid promise never settled (test
  timeout 60 s), the open transaction kept its connection checked out, `f.db.close()` hung (hook timeout), and
  Postgres eventually killed the session ("terminating connection due to idle-in-transaction timeout"); the
  "drop schema failed: deadlock detected" line is the DROP SCHEMA of that hung schema racing the stuck session.
- The engine is not at fault: its timers (`withDeadline`, lot timers) behave the same on both databases; only
  the harness assumed in-process I/O.
- Fix: both helpers now wait in real wall-clock time (`performance.now()` and a `setTimeout` captured before
  any test fakes timers), never moving the fake clock; injected DB delays are real time ("the database is
  slow" is real time by definition), exported as `realSleep` from helpers.ts.
- Proof: test/engine-timers.test.ts 5/5 on Postgres 16 (several runs) and on PGlite; engine-faults (the other
  delayQuery user) still 9/9.
- Not changed: "[shows] go-live notifications failed: relation notifications does not exist" is a
  fire-and-forget go-live fan-out (`notifyShowLive`) still running when another suite's afterEach drops its
  schema; harmless log noise in tests, not a production problem.

### 2. "Log out of all devices" kept sending web pushes to every device (privacy)
- File: server/src/routes/auth.ts (POST /api/auth/logout-all).
- Scenario: a user loses their phone (or used a shared one) and taps "Log out of all devices". Tokens were
  revoked and sockets dropped, but push_subscriptions stayed, so the lost phone kept showing "You won <item>",
  order links and "<store> is LIVE" on its lock screen indefinitely.
- Fix: the token-version bump and `DELETE FROM push_subscriptions WHERE user_id = $1` run in one transaction;
  the device still in use re-subscribes after its next login (the web app's normal flow).
- Test: test/review-round2.test.ts "a lost phone stops getting pushes once the owner logs out everywhere".

### 3. A win was booked against a wallet that a gateway refund/chargeback had drained (money hole)
- File: server/src/services/auction.ts `settleOnce` (the wallet check after `addToOrder`).
- Scenario: Alice tops up ₹100 through Razorpay and is top bidder at ₹1 (hold ₹1 + ₹79 shipping). Ops refund the
  top-up to her card (or a chargeback lands): `refund.created` reverses ₹100 out of the wallet, which is
  allowed to go negative. The lot ends: settlement saw a full hold and skipped the wallet check, so it
  charged ₹80 from a wallet holding ₹0. The order existed, the seller would ship and be paid from escrow
  funded by a −₹80 wallet, i.e. by the platform. (The code's own rule, "never charge money the wallet doesn't
  have", was only applied when the hold was short.)
- Fix: the wallet check now runs for every settlement, after the charge (so a hold larger than the charge
  still frees its surplus first); an overdrawn wallet aborts with NO_FUNDS, which voids the sale through the
  existing settleFailed path (hold released, winner/seller/admins told, nothing charged).
- Tests: test/review-round2.test.ts "voids the sale (nothing charged, hold released) when the top-up behind the
  hold was refunded mid-lot" (real webhook path, handleRazorpayEvent) and "still books a normal fully-held win".

### 4. Socket join/leave bookkeeping grew without bound on a long-lived connection (memory)
- File: server/src/realtime/socket.ts (`show:join`, `show:leave`, new `forgetShow`/`pendingJoins`).
- Scenario: the REALTIME-12 ordering maps (`latestJoin`, `leaveEpoch`) got an entry for every show id a socket
  ever sent: `show:join` recorded it before checking the show exists, and `show:leave` bumped an epoch for any
  id at all. A client looping `show:leave {random uuid}` within the socket rate limit (4 events/s) adds ~345k
  entries a day to one connection; a handful of such sockets is a slow memory DoS of the process that runs
  every live auction.
- Fix: in-flight joins are counted per show; a leave only bumps the epoch for a show the socket is in or is
  joining, and a show's entries are dropped as soon as the socket is neither in it nor joining it (after a
  failed/overtaken join, an effective leave, and the MAX_JOINED eviction). The leave-overtakes-join and
  stale-leave rules are unchanged. The maps are exposed on `socket.data.joinState` for tests.
- Tests: test/review-round2.test.ts "keeps entries only for shows the socket is in" (fails on the old code:
  400 junk events left 400 entries) and "still lets a leave overtake a pending join, and ignores a stale leave";
  the existing REALTIME-12 tests in realtime.test.ts still pass.

### 5. Undo start left the start-time type/timer override on the listing
- File: server/src/services/auction.ts (`LiveLot.listedType/listedTimerSeconds`, `cancelUnbidLot`).
- Scenario: the Studio starts a ₹2,000 auction lot (30 s) with overrides {type: sudden_death, timerSeconds: 10,
  startPricePaise: 100}; `startLot` writes all three onto the lot row. The seller taps Undo: the start price
  went back to ₹2,000, but the lot stayed `sudden_death`/10 s, so the next plain "Start next" ran it as a
  10-second sudden-death auction (no anti-snipe) the seller never listed. The method's contract (and its test
  name) is "back on the run sheet as it was".
- Fix: the listed type and timer are kept with the listed price and written back by the undo's guarded UPDATE.
- Test: test/review-round2.test.ts "restores the listed type and timer too, so the next plain start runs as listed".

### 6. A rescheduled show never got its "starts in 15 minutes" push for the new time (wave 2 G)
- File: server/src/routes/seller.ts (PATCH /api/seller/shows/:id).
- Scenario: a show is 10 minutes away; the job pushes "Dada goes live in 10 min" to followers and records
  (show, user) in show_push_sent. The seller moves the show to tonight. Followers got a reminder for a time
  that no longer exists, and because show_push_sent already had them, nobody was reminded before the real
  start (the in-app "moved" notification is not a push).
- Fix: moving a show by 15 minutes or more (SHOW_STARTING_PUSH_MINUTES) clears its show_push_sent rows in the
  same transaction, so the job reminds again before the new time; a smaller nudge keeps them (no duplicate
  reminder minutes apart).
- Test: test/review-round2.test.ts "pushes before the new time, but a small nudge does not send a duplicate"
  (fails on the old code at the second push).

### 7. False "You've been outbid" (toast + web push) to a bidder whose max bid took the lead straight back
- File: server/src/services/auction.ts (`applyBid` no longer emits 'outbid'; new `flushOutbid`, called when
  `resolveAutoBids` ends).
- Scenario: Alice leads with a ₹500 max bid. Bob bids ₹20; Alice's proxy answers at once and she leads again.
  The engine emitted 'outbid' to Alice the moment Bob's bid landed, before the proxy answered. The web app's
  global handler (web/src/lib/auth.tsx) shows "You were outbid on X · Bid again" outside the live room without
  re-checking, and pushHook turns 'outbid' into a high-urgency web push "You've been outbid… Bid again before
  the timer runs out" when the app is closed: both told a winning bidder she had lost. In an auto-bid war this
  repeated every round.
- Fix: bidders who lose the lead are collected per lot during one bid + max-bid resolution and told once it
  settles, only if they are still not the top bidder, with the price that actually beat them. wallet:changed
  events stay immediate; the live room's own check (LiveRoom.tsx) is unaffected.
- Test: test/review-round2.test.ts "a max bid that takes the lead straight back means no "outbid"" (fails on the
  old code); existing outbid tests (realtime, auction, engine-faults late-commit, web push end to end) still pass.

### 8. Graceful shutdown closed the database under a background job run
- Files: server/src/services/jobs.ts (`startJobs` now returns an async stop), server/src/app.ts (`close()`).
- Scenario: SIGTERM during a deploy while the jobs are mid-run (e.g. an auto-refund loop over 300 late
  orders, or the escrow-release loop). `stopJobs()` only cleared the interval; `close()` went on to close
  the pool, so the rest of the run failed on a closed connection (each order is its own transaction, so no
  money was corrupted, but the run was cut off half-way and every remaining step logged an error and raised
  an admin "job failing" alert during every deploy).
- Fix: the stop function waits for the run in progress; `close()` starts it first, winds down the engine in
  parallel, then waits (bounded, 15 s) before closing sockets, HTTP and the DB. No run starts after stop.
- Test: test/review-round2.test.ts "the stop function resolves only after the current run has finished its
  steps" (fails on the old code: stop returned after 0 ms, mid-run).

### 9. Engine refusals on REST routes all came back as HTTP 400
- File: server/src/app.ts (error handler, `BID_ERROR_STATUS`).
- Scenario: POST /api/seller/lots/:id/start or /undo-start on another seller's lot answered 400 FORBIDDEN, an
  unknown lot 400 NOT_FOUND, an undo once someone bid 400 HAS_BIDS, while every HttpError route uses
  403/404/409 for the same situations (the web's own Studio test already mocks HAS_BIDS as 409).
- Fix: BidError codes raised through HTTP map to 404 (NOT_FOUND), 403 (FORBIDDEN) and 409 (HAS_BIDS,
  LOT_ACTIVE, BAD_STATE, STATE_CHANGED, NOT_LIVE); bodies and codes are unchanged, everything else stays 400.
  The web reads `code`/`error` for 4xx (web/src/lib/api.ts), so no client change is needed.
- Tests: test/review-round2.test.ts "404 unknown lot, 403 someone else's lot, 409 not running; validation stays
  400"; three status assertions in test/api-wave2.test.ts updated (intentional behaviour change).

### 10. Escrow release and courier delivery pushed notifications before COMMIT
- Files: server/src/services/orders.ts (`completeOrder`, `markDelivered`), server/src/services/jobs.ts.
- Scenario: the jobs ran `db.tx(q => completeOrder(...))` / `markDelivered(..., 'courier')`, and both called
  `notify(q, emit, ...)` inside the transaction, which emits the socket event at once. If the transaction then
  failed (commit error, lock timeout, the pool closing on shutdown), the seller had already been told
  "₹X released to your earnings" (or the buyer "Your order was delivered") for something that never happened
  (ground rule: notifications after COMMIT).
- Fix: both write the notification and return it (`pending`); the jobs push after their transaction commits.
  The buyer's own confirm-delivery has no notification (unchanged).
- Tests: test/review-round2.test.ts "a rolled-back delivery or release tells nobody" (fails on the old code) and
  "the jobs still tell the buyer (delivered) and the seller (payout ready) once committed".

## Found, not fixed

## CROSS-OWNER REQUESTS

## Final results
