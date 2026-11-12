# Wave 2: launch features chosen by the product review

Product decisions: end of `docs/audit-2026-11.md`. The repo is green (server 182 tests, web 242, build OK).
Read the CURRENT code first; some pieces may already exist (e.g. recentBids, an "Up next" list).
Extend them, don't duplicate.

## Ground rules
Same as `docs/fix-round-1.md`:
- Own your files.
- Guarded state changes; integer paise.
- No ctx.db inside a db.tx callback; notifications after COMMIT.
- Tests for every feature.
- Node PATH prefix /Users/rajakumar/.nvm/versions/node/v22.23.1/bin.
- No servers (port binding is blocked); use the in-process harnesses.

Final report: done, skipped (with reasons), tests and their results, CROSS-OWNER REQUESTS.

## Features

A. BID LIMITS THAT DON'T BLOCK LAUNCH. Today a new account can bid at most ₹2,000 per item and ₹5,000 per 24h
   until 3 qualifying orders are delivered, so at launch nobody can bid on a ₹2,500+ graded card. Every bid is
   already fully funded by wallet holds, withdrawals of top-ups cool for 7 days, and linked-phone accounts are
   blocked, so the per-item cap adds little. Replace the per-item and daily caps with an EXPOSURE limit:
   - exposure(user) = active holds + total of the user's orders in paid|packed|shipped|disputed (minus refunded).
   - limit(user) = users.bid_limit_paise (admin override) ?? (qualified ? TRUSTED_BID_LIMIT_PAISE (₹1,00,000) :
     DEFAULT_BID_LIMIT_PAISE (₹25,000)), where "qualified" is the existing cap-cleared rule.
   - Enforced for bids (incl. auto-bid raises and the auto-bid max), wins and Buy Now, inside the locked tx.
     Error BidError('BID_LIMIT', friendly message, {limitPaise, exposurePaise, requiredPaise}).
   - Remove NEW_USER_BID_CAP_PAISE / NEW_USER_DAILY_CAP_PAISE from the engine, config and docs. Keep
     NEW_USER_ORDER_THRESHOLD for "qualified". /api/me returns {bidLimitPaise, exposurePaise} instead of
     bidCapPaise/newAccountLimits. Admin: PATCH /api/admin/users/:id {bidLimitPaise: number|null} (audited) and
     the field shown in the admin Users tab.
C. REAL BID COST: `myBundle {orderId, itemCount, itemsTotalPaise, shippingPaid}` for the logged-in user in
   GET /api/shows/:id and the show:join ack. INSUFFICIENT_FUNDS / BID_LIMIT extras carry {bidPaise, shippingPaise}.
   Live room: before the first win the Bid button shows "Bid ₹110 · +₹79 shipping once". After it, a
   "Shipping paid ✓ · N items" chip.
D. BID WITHOUT LEAVING THE LIVE ROOM: `BidReadySheet` over the video, with the lot card and countdown still visible.
   It steps through whatever is missing: guest phone+OTP login → handle + 18+ → address → wallet top-up. It opens
   instead of navigating away for UNAUTHENTICATED, NOT_ADULT, NO_ADDRESS and INSUFFICIENT_FUNDS. When done, it
   retries the original bid if the same lot is still live and the amount is still ≥ the minimum (else it shows the new minimum).
E. STUDIO SPEED: an override start price on POST /seller/lots/:id/start and start-next ({startPricePaise}).
   UNDO a just-started lot that has no bids yet: POST /seller/lots/:id/undo-start, engine cancelUnbidLot (lot
   back to pending, viewers see "Seller pulled this item", lot:ended {result:'withdrawn'}). AUTO-ADVANCE toggle
   in the Studio: after a lot ends, a visible 5 s countdown, then start-next; one tap cancels; it pauses when the
   run sheet is empty.
F. TRUST SIGNALS + REPORT THIS SHOW:
   - Client device id: a localStorage UUID (try/catch, regenerated if missing), sent as socket auth `deviceId`
     and an `X-Device-Id` header.
   - Server: bids.device_id, plus user_devices(user_id, device_id, first_ip, last_ip, first_seen, last_seen,
     PK(user_id, device_id)) updated on socket connect and login. The admin live view lists bidders sharing a
     device or IP with the seller.
   - POST /api/shows/:id/report {reason: fake_bidding|counterfeit|abuse|misleading|other, details}: auth required,
     5/hour/user, stored in a `reports` table. Admin Reports tab: list, then mark reviewed with a note (audited).
   - Live room: "Report" in an overflow menu.
G. WEB PUSH: `web-push` dependency; optional env VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY/VAPID_SUBJECT (push is
   disabled without them). push_subscriptions(id, user_id, endpoint UNIQUE, p256dh, auth, created_at,
   last_used_at); GET /api/push/key, POST/DELETE /api/me/push-subscriptions.
   Sent on:
   - show live (followers + reminder holders)
   - 15 min before a scheduled show (job; once per (show, user) via show_push_sent)
   - won
   - shipped
   - outbid, only when the user has no connected socket

   Drop subscriptions that answer 404/410. Never block the triggering request.
   Web: web/public/sw.js (push → showNotification with a deep link; notificationclick → focus/open), registered
   in main.tsx on https/localhost. A pre-permission sheet appears only after a successful "Remind me" or
   "Follow" (never on first load), plus a toggle in Me.
H. LIVE ENERGY: reactions (socket `reaction {showId, emoji}` from 🔥😍👏😮💸, 1/sec per user, broadcast
   aggregated every 500 ms as `reactions {showId, counts}`) with floating emoji over the video. Outbid flash
   (red pulse on the price + haptic) when the viewer was top bidder and got outbid.
I. UP NEXT CARD: between lots, the live room shows the next pending item (photo, title, start price, Save)
   instead of "Waiting for the next item…".

## Owners
- X1 engine + seller/admin routes: server/src/services/{auction,orders,wallet,shows,moderation,jobs}.ts,
  server/src/routes/{seller,admin,orders,withdrawals}.ts, server/test/{helpers,auction,engine-*,api*}.ts.
  Features: A (engine + admin PATCH), C engine extras, E server, F admin live-view signals + Reports admin routes
  (list/review), G 15-min reminder job (calls X2's `sendPush`). Update server/src/lib/money.ts if needed.
- X2 platform: server/src/{app,config,context,web}.ts, server/src/realtime/socket.ts, server/src/routes/{public,me,auth,wallet,uploads}.ts,
  server/src/services/{notifications,push(new),payments,video,storage}.ts, server/src/lib/**, new server/src/routes/reports.ts
  (buyer report route), the new migration server/src/db/migrations/004_wave_2.sql (ALL wave-2 schema:
  users.bid_limit_paise, bids.device_id, user_devices, reports, push_subscriptions, show_push_sent), appended to
  schema.sql too. server/package.json (web-push: `npm install --save-exact -w server web-push@3`; the network
  domain registry.npmjs.org is allowed), .env.example, server/test/{realtime*,security,platform}.test.ts + new tests.
  Features: A config/me, C myBundle (public.ts + join ack), F device ids (socket + login) + report route, G push
  service + endpoints + sending on show live/won/shipped/outbid-offline (from notifications.ts), H server.
- X3 live room (web): web/src/pages/ShowPage.tsx, web/src/components/live/**, web/src/lib/{useLiveShow,socket}.ts.
  Features: A client (live room messages), C UI, D, F client (device id in socket auth + Report menu), H UI, I.
- X4 rest of web: web/src/pages/** except ShowPage.tsx, web/src/components/** except live/**,
  web/src/lib/{api,auth,format}.ts(x), web/src/main.tsx, web/src/App.tsx, web/public/**, web/test/** (shared). New tests go in new files.
  Features: A (admin bid limit UI, wallet/me copy), E Studio UI, F admin Reports tab + shared-device signals,
  G sw.js + registration + pre-permission sheet (export `usePushPrompt()` for X3 to call after Follow in the live
  room) + Me toggle, X-Device-Id header in api.ts (with the device-id helper in lib/device.ts, shared with X3).

## Status (integrated 2026-11-12 12:55 IST)
All four builders (X1–X4) landed their work by 10:21; their final reports were lost when the session restarted,
so integration was checked against this spec directly.
- Features A, C, D, E, F, G, H, I: present and wired across owners (device id on socket + X-Device-Id header,
  usePushPrompt called by the live room, PushPromptProvider mounted in App, sw.js registered in main.tsx,
  15-min reminder job calls sendPush, show-live/won/shipped/outbid-offline pushes via pushHook).
- Old caps removed (NEW_USER_BID_CAP_PAISE / NEW_USER_DAILY_CAP_PAISE gone; README updated).
- Integration fixes: two wrong expectations in web/test/x3-live-room.test.tsx (the outbid used ₹5 below the ₹10
  step; "Seller pulled this item" is intentionally rendered twice: visible pill + sr-only live region).
- Results: server typecheck clean, 223 tests pass (2 Postgres-only skips); web typecheck clean, 335/335 tests;
  vite build OK (only warning: the lazy LiveKit VideoStage chunk is 540 kB).
