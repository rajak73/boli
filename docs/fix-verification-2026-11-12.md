# Fix verification (2026-11-12)

Each audit finding re-checked against the code after the v2 rewrite.


## None {'fixed': 16, 'partial': 2}

### FLOWS-1: fixed
Evidence: server/src/services/moderation.ts:20-64: suspendSeller does a guarded UPDATE (status='approved'), stops every live show through adminStopShow (cancels the running lot and sets ship_by through closeShow), cancels scheduled shows and tells reminder holders, and notifies the seller. It is called from admin.ts:175-183 and from the ban route at admin.ts:394-403. lib/auth.ts:115-120 adds sellerFulfilment. seller.ts:121-125 and :893 put orders/pack/ship/cancel/end-show behind it, so a suspended seller can still end the show (seller.ts:597) and ship. public.ts:13 VISIBLE_SELLER (approved AND NOT banned) is applied to home live/upcoming/startingAtOne, search and the seller profile. video-token (public.ts:128-134) refuses banned users and only publishes for an approved host of a live show. buyOnce checks seller_status/banned (auction.ts:1411), and so does startLot (auction.ts:441). The SLA job does not strike non-approved sellers (jobs.ts:163-178). Tests: api-admin.test.ts:188 (ban suspends the store), platform.test.ts:197 (feeds hide suspended/banned).
Remaining: None for the scenario. For banned sellers, see new bug #2 (their paid orders can't ship and aren't refunded straight away).

### FLOWS-17: fixed
Evidence: config.ts:159-161: devMode only when NODE_ENV is exactly 'development' or 'test'; unset NODE_ENV counts as production. config.ts:197-200: seedDemo, devOtp and devTopups all require devMode, so SEED_DEMO=1 in prod is ignored. config.ts:257-263: outside dev, boot fails if JWT_SECRET is missing, shorter than 32 characters, or a known/'change-me' placeholder. routes/auth.ts:95 sends devHint only in devMode. routes/wallet.ts:62 allows dev top-ups only with config.devTopups. .env.example no longer sets NODE_ENV or SEED_DEMO (only comments mention them). server/.env is loaded on purpose (index.ts:12 loadDotEnv).
Remaining: Optional hardening only: audit fix step 2 (refuse to boot when DATABASE_URL is set together with devMode/devOtp unless ALLOW_DEV_MODE=1) is not implemented, so explicitly setting NODE_ENV=development on a real Postgres host still turns on the fixed OTP and the demo admin.

### FLOWS-2: fixed
Evidence: jobs.ts:93-118 is a stale-live-show step: a show live longer than staleLiveShowHours (6), or with no lot, bid, order or chat activity for 30 min, is ended through shows.ts:174-192 autoEndShow (under the show lock, never while a lot runs, seller notified), and closeShow sets ship_by. jobs.ts:121-130 is a ship-by sweeper for any paid/packed order of a non-live show with ship_by NULL. orders.ts:143 sets ship_by on insert when the show is no longer live. Races: finalize keeps the lot in activeByShow until the outcome is written (auction.ts:902-910), and settlement and Buy Now lock the show row FOR SHARE (auction.ts:994, 1403), so closeShow's UPDATE waits for them.
Remaining: Optional: the audit's admin alerting (stale_live_shows in /admin/overview, highlighting in LiveShows.tsx) was not added. The automatic job now covers the scenario.

### FLOWS-3: fixed
Evidence: auction.ts:1408-1409: buyOnce throws SOLD_OUT/NOT_AVAILABLE unless lot.status==='pending'. auction.ts:1435-1442: a guarded UPDATE (WHERE status='pending' AND enough stock) never writes 'pending' back and throws if no row comes back. seller.ts:508-527: DELETE is an atomic guarded UPDATE (cancelled, or withdrawn if units sold) and emits lots:changed plus buynow:update remaining 0 for a live show. PATCH (seller.ts:498-503) and reorder (seller.ts:537) also emit lots:changed. public.ts:93: GET /shows/:id leaves out cancelled and withdrawn lots.
Remaining: None.

### FLOWS-4: fixed
Evidence: socket.ts:48: buynow:purchase now requires expectedPricePaise (zod paise, no default). auction.ts:1415-1417 throws PRICE_CHANGED with extra.pricePaise when it differs, before any money moves. seller.ts:498-503: a lot edit in a live show emits lots:changed (and buynow:update). Web: useLiveShow.ts:330-335 sends the displayed price, and LiveRoom.tsx:164-169 handles PRICE_CHANGED (toast plus reload). Repricing mid-show is still allowed on purpose, but the buyer is never charged a price they didn't see.
Remaining: None. engine.buyNow keeps expectedPricePaise optional, but its only caller (the socket) always passes it.

### FLOWS-6: fixed
Evidence: seller.ts:77-84: the startTime refine (no more than 5 min in the past, at most 60 days ahead) is used by POST /shows (seller.ts:255) and PATCH /shows/:id (seller.ts:330), and is built per request with ctx.clock(). public.ts:15 NOT_STALE is applied to home upcoming, startingAtOne, search shows/lots and the seller profile shows. jobs.ts:133-143 cancels scheduled shows more than 24h overdue and tells the reminder holders and the seller. ShowEditor.tsx:41-45 and :185 add rescheduling. Dashboard.tsx:200 shows 'The start time is in the past' and blocks Create. Test: platform.test.ts:187 ('drops stale scheduled shows from the feeds').
Remaining: Cosmetic: CreateShowSheet (Dashboard.tsx:189-194) still computes the 9 pm default only once when it mounts. It now warns and the server rejects a past time, so nothing silent remains.

### FLOWS-7: fixed
Evidence: public.ts:21-23: lot_count and min_price_paise count only lots with status IN ('pending','live'), and the minimum uses CASE WHEN type='buy_now' THEN buy_now_price_paise ELSE start_price_paise. seller.ts:238: the dashboard lot_count leaves out cancelled lots. Test: platform.test.ts:174 ('shows real "from" prices and counts only available items on cards').
Remaining: None. The seller dashboard count still includes withdrawn and sold lots, which is acceptable for a seller view.

### FLOWS-8: fixed
Evidence: shows.ts:54-85: goLive locks the seller row FOR UPDATE, uses UPDATE ... WHERE status='scheduled' RETURNING, and a request that loses the race returns without notifying anyone. show:status is emitted first, and the chat line and notifyShowLive run after the response without being awaited. notifications.ts:97-123: one INSERT ... SELECT, deduplicated per show (NOT EXISTS show_live with the same link), skipping followers if the seller started another show in the last 2h, skipping banned users. Indexes follows_seller_idx and show_reminders_show_idx are in migrations/002_v2.sql:119-120.
Remaining: None.

### FLOWS-9: partial
Evidence: Fixed: orders.ts:302-316 refundOrder now notifies the seller for every refund not made by the seller ('Order X cancelled and refunded: do not ship it') and emits orders:changed. seller.ts:371-388 cancel tells reminder holders and deletes the reminders. ShowPreview.tsx:30 and :132 label a cancelled show 'Cancelled'. ShowEditor's Studio/Add-item controls are limited to scheduled or live shows. Still wrong: web/src/pages/seller/Dashboard.tsx:105-106 lists only 'scheduled' and 'ended' shows, so cancelled shows still disappear from the seller dashboard. The seller cancel route (seller.ts:371-388) duplicates cancelScheduledShow but never emits show:status 'cancelled' to viewers in the room.
Remaining: Dashboard.tsx:106: include status 'cancelled' (e.g. a 'Cancelled' section or merged into Past shows). seller.ts:371-388: call services/shows.ts cancelScheduledShow (which emits show:status) instead of the inline copy. Optionally stop the double seller notification on dispute refunds (new bug #3).

### FLOWS-10: fixed
Evidence: admin.ts:101-124 approve and admin.ts:126-139 reject run only WHERE status='pending'; sellerNotIn (admin.ts:193-197) returns 404 for an unknown seller and 409 STATE_CHANGED otherwise. moderation.ts:20-30: suspend is guarded (status='approved'), returns 404/409 through sellerStatus(), and notifies 'seller_suspended' (moderation.ts:54-59). moderation.ts:67-84 reinstateSeller (suspended to approved) keeps founding and commission_bps and notifies. Route at admin.ts:185-190, UI Reinstate button at Sellers.tsx:177-183. PATCH /admin/sellers/:id changes founding terms only when explicitly sent.
Remaining: None.

### FLOWS-11: fixed
Evidence: socket.ts:295-304: chat:send re-reads users.banned (and mutes) from the DB on every message. admin.ts:386-388 bumps token_version on ban, and admin.ts:395 calls ctx.disconnectUser (app.ts:143-145 runs io.in(userRoom).disconnectSockets(true)). auction.ts:1009-1010: settleOnce throws SettleAbort('BANNED') for a banned winner, and settleSale (auction.ts:970) sends it to settleUnsold, which releases all holds and tells the seller. Test: realtime.test.ts:226.
Remaining: None. A banned top bidder makes the lot go unsold rather than passing to the runner-up, which the audit lists as optional.

### FLOWS-12: fixed
Evidence: web/src/App.tsx:54-95: RequireAuth calls refresh() once per path when the seller status in memory doesn't allow the page, shows a spinner meanwhile, and redirects to /seller only if the status is still wrong after the refresh. web/src/pages/seller/Dashboard.tsx:46-56 refreshes the auth state whenever /seller/me reports a different status, so the Sell tab and Me page update as soon as the 'You are approved' toast's View link opens the dashboard.
Remaining: None. auth.tsx onNotify still doesn't refresh on seller_* kinds, but both fallbacks cover the flow.

### FLOWS-13: partial
Evidence: Improved: admins can now find a stopped show's orders in the Orders tab (admin.ts:308-321 searches by show title) and refund each one in any open status (Orders.tsx:73, admin.ts:338-357). The Suspend cascade (moderation.ts) now blocks going live without blocking shipping. Not fixed: goLive (shows.ts:54-72) checks only approved/banned and one live show at a time, with no stopped_by_admin cooldown, so the seller can create a new show and go live seconds after the kill switch. POST /admin/shows/:id/stop (admin.ts:213-218) still has no refundAll/suspendSeller options. refundOpenOrders (orders.ts:327-354) exists but nothing calls it. The kill-switch confirm in LiveShows.tsx:72 wrongly says the seller 'can't go live again'.
Remaining: shows.ts goLive: reject when the seller has a show with stopped_by_admin=TRUE AND ended_at > now() - 24h (or add a sellers.live_blocked_until column that an admin can clear). admin.ts /shows/:id/stop: accept {refundAll, suspendSeller}, calling refundOpenOrders(ctx.db, ctx.emit, {showId}, note, 'admin', actor) and suspendSeller. LiveShows.tsx: offer the variants and fix the confirm text.

### FLOWS-15: fixed
Evidence: web/src/lib/useLiveShow.ts:113-130: viewers re-fetch only on refetchKey, which is debounced and jittered (300-1500 ms) and bumped only by lots:changed, show:status and cancelled-lot results. lot:started, lot:ended and buynow:update become local patches (useLiveShow.ts:219-270). ShowPage.tsx:39 and :71 re-fetch on refetchKey only. Studio.tsx:76 (a single seller client) still re-fetches on lotsVersion. Home polling skips hidden tabs (Home.tsx:41-44).
Remaining: None needed. The audit's optional server-side cache of GET /shows/:id was not added.

### FLOWS-14: fixed
Evidence: auction.ts:175-176 and 203-208: CAP_OK_SQL counts only delivered/completed orders with at least ₹200 of items after refunds and 24h or more between shipped_at and delivered_at, and requires 2 or more distinct sellers. routes/orders.ts:14-16 and 159-165: a review changes sellers.rating_sum/rating_count only for at least ₹200 of items and 24h or more in transit; other reviews are stored but don't count.
Remaining: Minor: unweighted reviews still appear with their comments in the public seller profile list (public.ts:212-214). Consider hiding or marking them.

### FLOWS-16: fixed
Evidence: server/src/db/migrations/002_v2.sql:119-134 (mirrored in schema.sql:388-403) adds follows_seller_idx, show_reminders_show_idx, reviews_seller_idx (seller_id, created_at DESC), orders_delivered_idx, orders_shipped_idx and orders_open_shipby_idx (partial, status IN paid/packed), plus orders_show_idx, strikes_user_idx and shows_live_started_idx for the new jobs.
Remaining: None.

### FLOWS-18: fixed
Evidence: jobs.ts:146-212: each order is in its own try/catch. The flag is a guarded UPDATE (sla_flagged=FALSE AND status IN paid/packed AND ship_by<now()). The seller row is locked, a strike is added at most once per 24h and only to approved sellers, and there is one seller message per run. jobs.ts:215-229 auto-refunds orders still unshipped 72h after ship_by (refundOrder tells both sides), so the message's promise is now kept. jobs.ts:232-249 auto-suspends sellers with 5 or more strikes in 30 days (strikes before a reinstatement don't count). jobs.ts:260-272: a `running` flag stops runs from overlapping.
Remaining: None for this finding. Related new bug #1: seller-initiated cancellations still strike once per order and feed the new auto-suspension.

### FLOWS-5: fixed
Evidence: seller.ts:45 lotPatchSchema = z.object(lotFields).partial().strict(), and lotFields (seller.ts:23-33) has no .default(), so fields left out are not injected. seller.ts:474-485 merges the patch over the stored row and re-runs validateLot (seller.ts:56-63): a buy_now lot needs a price of at least ₹1 and quantity >= quantity_sold, and other lots need a start price of at least ₹1. Once units have sold, only the price and quantity can change (seller.ts:471-473). The UPDATE is guarded by the current status (seller.ts:488-495).
Remaining: None.


### New bugs

- [medium] Seller cancellations strike once per order and feed the new auto-suspension, so cancelling responsibly suspends a seller faster than ghosting does (server/src/routes/seller.ts:788)
  Scenario: A seller's stock for a show with 6 buyers is lost or damaged. They do the right thing and cancel each paid order through POST /seller/orders/:id/cancel. Each call runs addStrike(..., 'seller_cancelled'), so that is 6 strikes. On the next job run, step 8 (jobs.ts:232-249) counts every strike in the window regardless of reason, so 6 >= strikesToSuspend 5 and it calls suspendSeller: any live show is stopped and all scheduled shows are cancelled. A seller who simply never ships gets at most one late_shipping strike a day (jobs.ts:169-177), and the orders are refunded automatically.
  Fix: Strike 'seller_cancelled' at most once per show (ref_id = show_id with a NOT EXISTS check, as late_shipping now does per day), or have the auto-suspend query count distinct (reason, ref_id) or weight reasons differently.

- [medium] Banning a seller leaves their paid orders unshippable but unrefunded for up to 5 days (server/src/routes/admin.ts:394)
  Scenario: An admin bans an approved seller who has 10 paid orders from a show. The ban route suspends the store, which stops the show and sets ship_by to 48h. But auth.activeUser (lib/auth.ts:94) returns 403 to a banned user on every route, so the seller can never pack or ship. Buyers can only cancel-late after 48h (once sla_flagged), and the job refunds them only after ship_by + 72h, about 120h after the ban. The suspension notice (moderation.ts:57) tells the banned seller 'You can still pack and ship your paid orders', which is false and is never seen anyway because a banned user can't read notifications.
  Fix: In the ban path, after suspendSeller, call refundOpenOrders(ctx.db, ctx.emit, { sellerId }, 'Seller account closed', 'admin', actor) (orders.ts:327, currently unused), or at least set ship_by=now() and sla_flagged=TRUE on those orders so buyers can cancel at once. Use different notification text for bans.

- [low] Dispute refunds now notify the seller twice (server/src/routes/admin.ts:270)
  Scenario: An admin resolves a dispute with a refund. refundOrder(by:'admin') now pushes an 'order_refunded' or 'order_partially_refunded' notification to the seller (orders.ts:302-316), and the dispute route then also pushes 'dispute_resolved: buyer refunded ₹X' (admin.ts:289-296). The seller gets two notifications for one action. The audit's FLOWS-9 fix asked for a notifySeller=false option for exactly this path.
  Fix: Add an opts.notifySeller flag to refundOrder (default true) and pass false from /disputes/:id/resolve.

- [low] The auto-end job ends real, active shows (server/src/services/jobs.ts:95)
  Scenario: The 'too_long' branch (started_at older than 6h) is OR'd with no activity check. A busy marathon show with bids a minute ago is ended by the next job run as soon as it falls between lots (autoEndShow only refuses while a lot is running). The idle branch ignores viewers and the host's presence: a new seller who goes live and talks to a quiet audience for 30 minutes before starting the first lot (no chat, no lots) is auto-ended mid-stream.
  Fix: End too_long shows only when they have also been idle for some minutes, and consider ctx.viewerCount(showId) or a host heartbeat (such as a video publish or Studio socket) before treating a show as abandoned.

- [low] The seller cancel-show route duplicates cancelScheduledShow but sends no show:status, and the dashboard hides cancelled shows (server/src/routes/seller.ts:371)
  Scenario: A seller cancels an upcoming show while buyers have its page open. The inline route updates the row and notifies the reminder holders, but unlike services/shows.ts cancelScheduledShow (which emits show:status 'cancelled'), it emits nothing to the room. Open pages keep showing the show as upcoming with 'Remind me' until reload. The show then disappears from the seller's own dashboard (Dashboard.tsx:106 lists only 'ended' as past).
  Fix: Make the route call cancelScheduledShow(ctx, id, reason), and list cancelled shows in Dashboard.tsx.


## None {'fixed': 10, 'partial': 8}

### SELLER_ADMIN_UX-1: fixed
Evidence: server/src/routes/admin.ts:338-357: refund requires expectedStatuses (only paid/packed/shipped/delivered/disputed allowed), and refundOrder checks it under FOR UPDATE (services/orders.ts:252-253), so a stale Late row that sent ['paid'] for an order that has since shipped gets 409 STATE_CHANGED. A full refund closes any open dispute in the same transaction (orders.ts:278-283). Dispute resolve reads dispute and order FOR UPDATE inside the tx and refuses a dispute that isn't open or an order that isn't disputed (admin.ts:246-257). Reject goes through transitionOrder(['disputed']) (admin.ts:264). assertEscrow runs in both completeOrder and refundOrder (orders.ts:183-192, 203, 263). RefundSheet (web/src/pages/admin/shared.tsx ~line 84) sends [order.status] and has a final 'Refund ₹X to @buyer' button. Tests: server/test/api-admin.test.ts:77 and :87 pass.
Remaining: Not needed for the scenario: the Late list still doesn't refresh on focus or a timer (pages/admin/Orders.tsx Late), and the order refund endpoint still accepts 'disputed', which stays consistent because the dispute gets closed.

### SELLER_ADMIN_UX-2: partial
Evidence: seller.ts:137-160: the full account number is stored AES-256-GCM encrypted (bank_account_enc, bound to the seller), and the account holder name is now required. admin.ts:81-99: GET /admin/sellers/:id/bank decrypts it and writes an audit row. Payouts and Seller detail use BankReveal (pages/admin/shared.tsx). Test api-admin.test.ts:153.
Remaining: (1) Bank details can't be changed after approval: /apply only upserts WHERE sellers.status='rejected' (seller.ts:157), and there is no 'change bank details' route or UI. (2) Sellers who applied before this change (or seeded ones) have only last4. The admin reveal returns 409 NO_BANK_DETAILS ('ask them to re-enter') (admin.ts:88-90), but the seller has no way to re-enter, so those sellers still can't be paid. (3) No penny-drop or name-match verification, and no payout hold on bank change.

### SELLER_ADMIN_UX-3: partial
Evidence: Studio.tsx:232 is now a fixed inset-0 layout: the camera is pinned (h-[40%]), only the middle panel scrolls (line 307), and chat is overlaid on the video (lines 263-265) or opened in a Sheet or desktop panel. No scrollIntoView is left anywhere in web/src. ChatPanel uses useStickToBottom keyed on the newest message id, so it keeps working at the 80-message cap and only moves the box (components/seller/useStickToBottom.ts). A large 'Start next' sits in the thumb zone (Studio.tsx:458-477). Muting now asks first (Studio.tsx:177-187, useConfirm). Tests in w3-studio.test.tsx:196-271 pass.
Remaining: There is still no unmute: seller.ts:633-642 has only POST /shows/:id/mute, with no DELETE /shows/:id/mute/:userId and no muted-users list. The public '@x was muted by the host' system message is always posted (seller.ts:640). A confirmed wrong mute is still permanent and public.

### SELLER_ADMIN_UX-4: fixed
Evidence: Fulfilment.tsx:223-224 mounts ShipSheet only for a chosen order, keyed by order id (no AWB carry-over). The title reads 'Ship #<id8> → @buyer' with an item checklist and address (lines 449-457), and the button has a busy state (lines 415, 478). seller.ts:739-750: lockOrder FOR UPDATE, then requireStatus, then a guarded transitionOrder(['paid','packed']), so a double tap can't ship or notify twice. seller.ts:711-721 refuses an AWB already used on another of the seller's orders unless confirmDuplicate is sent (the UI has a 'Use it anyway' step). seller.ts:753-774 adds PATCH /orders/:id/tracking with a buyer notification, plus an 'Edit tracking' button (Fulfilment.tsx:330).
Remaining: 

### SELLER_ADMIN_UX-5: partial
Evidence: admin.ts:235-301: resolve accepts refund, partial_refund (amountPaise capped at refundable) or reject, all inside a locked transaction. A partial refund returns the order to its previous status and the seller is paid the rest (orders.ts:284-291, completeOrder settles total minus refunded). Disputes.tsx ResolveSheet: item checkboxes fill the amount, a strike checkbox, a final 'Refund ₹X to @buyer' button, and Cancel always aborts (no prompt/confirm). Buyer evidence photos, shipped/delivered dates and tracking are returned (admin.ts:224) and shown. Status tabs and search exist. Test api-admin.test.ts:109.
Remaining: (1) The seller response is broken: Fulfilment.tsx:252 posts {response}, but seller.ts:873-875 parses {text} (min 10), so every 'Respond to Boli support' gets a 400 and admins always see 'No response from the seller yet'. The web test w3-fulfilment.test.tsx:163 asserts the wrong body. Send {text} or accept 'response', and add a server test. (2) The 'Partial' tab (Disputes.tsx:69) asks for status=partially_refunded, which admin.ts:222 doesn't know; .catch('open') returns open disputes instead. Partial resolutions are stored as 'refunded'.

### SELLER_ADMIN_UX-6: fixed
Evidence: App.tsx:50-95: RequireAuth calls refresh() once per path when the in-memory sellerStatus doesn't allow the page, and shows a spinner instead of redirecting until that check returns. Dashboard.tsx load() calls refresh() whenever /seller/me disagrees with the auth context, so tapping the approval toast's 'View' (link /seller) updates the status and the Sell tab. Test web/test/buyer.test.tsx:208.
Remaining: Optional: auth.tsx's notify handler still doesn't refresh on seller_approved/seller_suspended. Not needed, because the guarded routes re-check.

### SELLER_ADMIN_UX-7: fixed
Evidence: Studio.tsx:48-50 and 110-114: the timer override defaults to '' ('Each lot's own timer'), sudden death is opt-in, and both reset after every start (lines 124, 133). The engine falls back to the lot's own type and timer (auction.ts:448-450). seller.ts:611-622 adds POST /shows/:id/start-next, behind a large 'Start next: <title> · <timer>s' button (Studio.tsx:466-472). Up next rows show the timer and SD (RunSheet.tsx lotMeta). LotState.recentBids (auction.ts:685) feeds a bid history list (Studio.tsx:353-369). Test w3-studio.test.tsx:111.
Remaining: 

### SELLER_ADMIN_UX-8: fixed
Evidence: seller.ts:429-450 checks engine.hasActiveLot before inserting, inserts inside a transaction, sets the lot to 'cancelled' if startLot fails (so no hidden duplicate), and emits lots:changed during a live show. Studio.tsx:152-175 closes the sheet only on success and leaves the form filled on failure. QuickLotSheet allows 'Queue as next item' while an auction runs and moves it to the front. LotForm has no capture attribute and offers 'Snap from live camera' (snapVideoFrame). Test w3-studio.test.tsx:273.
Remaining: See new bug: after a successful quick lot the old draft comes back on the next '+ Quick'.

### SELLER_ADMIN_UX-9: partial
Evidence: seller.ts:45: lotPatchSchema is partial().strict() with no defaults. seller.ts:55-63 validateLot re-runs on the merged lot, and seller.ts:456-505 PATCH uses it (no more 1-paise or NULL-price lots). auction.ts:446-448 refuses to start a lot under ₹1. seller.ts:545-589 adds POST /lots/:id/relist (new start price, optional target showId). The edit sheet is available in ShowEditor and in the Studio's Up next and run sheet (LotSheets.tsx). ShowEditor asks before ✕ (ShowEditor.tsx:132-139). LotForm accepts decimals (seller/money.ts cleanRupeeInput/rupeesToPaise; regression test w3-units.test.ts:29).
Remaining: Relisting after a show ends has no UI. ShowEditor shows Relist only when the show is scheduled or live (ShowEditor.tsx:237), and RelistSheet never sends showId (LotSheets.tsx:76), so an unsold or left-over item from an ended show can't be moved to an upcoming show without retyping, even though the server supports showId.

### SELLER_ADMIN_UX-10: partial
Evidence: seller.ts:456-505: a Buy Now lot with sales can change price and stock, but not below the units sold (a sold_out lot reopens when stock is raised). seller.ts:508-527: DELETE withdraws a listing that has sales and emits lots:changed and buynow:update. auction.ts:1408-1409: buyNow requires status 'pending', so a withdrawn or cancelled lot can't sell. Studio.tsx:406-425 has edit and Withdraw for Buy Now stock. seller.ts:777-791 adds POST /orders/:id/cancel (full refund).
Remaining: (1) Cancel always refunds the whole bundled order. There is no per-item cancel (cancel-items) or partial refund for the seller, so cancelling one oversold unit refunds everything else the buyer won. (2) Every seller cancel adds a 'seller_cancelled' strike (seller.ts:788) with no daily cap, and it counts toward auto-suspension (jobs.ts:233-239), so the honest-seller penalty remains. (3) There is no pause/resume. Withdraw plus the relist API is the only workaround, and withdrawn items have no relist button.

### SELLER_ADMIN_UX-11: partial
Evidence: socket.ts:296-303: chat:send re-reads banned and muted on every message. admin.ts:377-406: ban bumps token_version, calls ctx.disconnectUser (app.ts:143-145) and suspends the store. suspendSeller (services/moderation.ts) requires a reason, stops the live show, cancels scheduled shows and notifies the seller. auth.sellerFulfilment plus the fulfilment router keep orders, pack, ship, cancel and End show available to suspended sellers (seller.ts:120-125, 597-600). The engine refuses startLot, buyNow and auto-bid for non-approved sellers (auction.ts:441, 855, 1411). The reinstate endpoint and button keep founding status and commission (admin.ts:185-190, Sellers.tsx). Approve now requires status 'pending' (admin.ts:109-113).
Remaining: (1) GET /admin/payouts (admin.ts:409-425) still lists suspended or banned sellers with no payout_hold or status shown. (2) The kill switch and suspension have no 'refund all paid orders' option: refundOpenOrders (services/orders.ts:327) is never called, and LiveShows.tsx:75 only posts /stop. A banned seller can't log in to ship, so their buyers wait for the SLA auto-refund.

### SELLER_ADMIN_UX-12: partial
Evidence: seller.ts:193-221: /seller/me returns inEscrow (gross), inEscrowNet and escrowFees from orderFees (route-utils.ts:74-86). to_ship excludes live shows, with a separate awaiting_show_end count (seller.ts:186-187). The Dashboard shows 'In escrow (after fees)' with the gross underneath and explains the fees. 'Open disputes' links to ?tab=disputed, which Fulfilment reads (Fulfilment.tsx:43-44). Each order card has a commission/GST/TDS/net breakdown (Fulfilment.tsx:379-407). Test w3-seller-pages.test.tsx:42.
Remaining: The per-show summary (GMV, commission, GST, TDS, net) is computed in GET /seller/shows/:id (seller.ts:284-302) but nothing in web/src shows it. There is no monthly statement or CSV (GET /seller/statements) for GST/TDS reconciliation.

### SELLER_ADMIN_UX-13: fixed
Evidence: CreateShowSheet has a shipping field (₹0-500) and sends shippingFeePaise (Dashboard.tsx). seller.ts:324-369: PATCH /shows/:id accepts shippingFeePaise and scheduledAt, and tells followers and reminder holders about a new time (show_rescheduled). ShowEditor exposes start time and shipping (ShowEditor.tsx:184-187). load() keeps unsaved edits (setEdit(cur => cur ?? ...), line 69). Upcoming shows are sorted soonest first (seller.ts:241-242 and client sort). Test w3-seller-pages.test.tsx:53.
Remaining: 

### SELLER_ADMIN_UX-14: fixed
Evidence: Studio.tsx:236 passes publish={status==='live'}. VideoStage.tsx:152: a host that isn't publishing only gets a local getUserMedia preview (video, no audio, no LiveKit connection). public.ts:131-137: viewers get {enabled:false} unless the show is live, and a publish token needs host + approved + live. Tests security.test.ts:436/442 and w3-studio.test.tsx:92.
Remaining: 

### SELLER_ADMIN_UX-15: fixed
Evidence: services/shows.ts goLive: after the guarded UPDATE it emits show:status immediately, then sends the chat line and notifyShowLive in the background (.catch logged). notifications.ts:97-123: notifyShowLive is one set-based INSERT ... SELECT ... RETURNING, followed by in-memory pushes.
Remaining: 

### SELLER_ADMIN_UX-16: fixed
Evidence: admin_actions table (schema.sql:333-343) plus ctx.audit (app.ts:146). Audited: approve, reject, terms, suspend, reinstate, show.stop, dispute.resolve, order.refund, user.ban/unban, payout.record, bank_reveal and withdrawals, most of them inside the action's transaction. Reasons are required for ban, suspend, reject and refund. PATCH /admin/sellers/:id changes commission, level and founding with before/after audit (admin.ts:142-173), from the 'Terms' UI in Sellers.tsx. There are an Audit tab and a per-seller history. Apply.tsx:90 no longer promises '90 days'.
Remaining: Not needed for the scenario: founding pricing doesn't expire automatically (no founding_until), so ops must change it by hand, now audited. The suspend, stop and reinstate audit rows are written after the action, outside its transaction (admin.ts:180-181, 187-188, 215-216).

### SELLER_ADMIN_UX-17: partial
Evidence: Fulfilment.tsx: show filter, bulk 'Mark N packed' (POST /orders/bulk-pack, seller.ts:809-827), courier CSV export (components/seller/csv.ts), bulk-ship API (seller.ts:830-869), 'Open Studio' on cards whose show is live. seller.ts:649-698: GET /orders takes showId, status, limit and offset. jobs.ts:91-117 auto-ends abandoned live shows. Copy address uses copyText with an execCommand fallback and a toast (clipboard.ts). Apply.tsx:89 no longer promises labels and pickup.
Remaining: (1) Packing slips can't be reached: PackingSlips.tsx exists, but App.tsx has no '/seller/orders/print' route, so the 🖨 links (Fulfilment.tsx:182, Studio.tsx:339) hit the '*' route and redirect to '/'. The test mounts its own route (w3-fulfilment.test.tsx:10). (2) The client never pages: Fulfilment and PackingSlips call /seller/orders with the default limit 200, so older orders silently disappear for large sellers.

### SELLER_ADMIN_UX-18: fixed
Evidence: public.ts:18-24 SHOW_CARD_SQL: min price is MIN(CASE WHEN type='buy_now' THEN buy_now_price_paise ELSE start_price_paise END) over available (pending/live) lots, and lot_count counts only available lots. Seller GET /shows lot_count excludes cancelled (seller.ts:238). Test platform.test.ts:174.
Remaining: 


### New bugs

- [high] Seller dispute response always rejected: client sends {response}, server requires {text} (web/src/pages/seller/Fulfilment.tsx:252)
  Scenario: A buyer opens a 'damaged' dispute. The seller taps 'Respond to Boli support', writes 'Packing video shows the box was intact' and sends it. POST /seller/orders/:id/dispute-response gets {response: '...'}, but seller.ts:873-875 parses z.object({ text: ... min(10) }), so the request fails with a 400 validation error. The response is never saved, and the admin Disputes card always shows 'No response from the seller yet', so the seller loses disputes without being heard. The web test (w3-fulfilment.test.tsx:163) asserts the wrong body and there is no server test, so the suite stays green.
  Fix: Send { text: response } from Fulfilment.tsx (or accept a 'response' key in seller.ts), fix the web test's expected body, and add a server test that posts a response and checks admin GET /disputes shows sellerResponse.

- [medium] Packing slips page is not routed: '/seller/orders/print' redirects to the home feed (web/src/App.tsx:170)
  Scenario: After a 2-hour show the seller taps '🖨 Packing slips' in Orders & shipping, or '🖨 Print packing slips' on the Studio's ended card. App.tsx only registers '/seller/orders', so '/seller/orders/print?showId=…' falls to { path: '*', element: <Navigate to='/' /> } and the seller lands on Home. PackingSlips.tsx is never reachable. The test passes only because it mounts its own route (w3-fulfilment.test.tsx:10).
  Fix: Lazy-load PackingSlips and add { path: '/seller/orders/print', element: <PackingSlips /> } under <RequireAuth seller="fulfilment" /> (outside TabLayout so it prints cleanly), plus an App-level routing test.

- [medium] Quick lot: the item just listed comes back pre-filled the next time '+ Quick' opens (web/src/components/seller/QuickLotSheet.tsx:34)
  Scenario: QuickLotSheet keeps the draft in a ref that only LotForm's [f] effect updates. Studio.submitQuick calls setQuickOpen(false) before resolving true (Studio.tsx:167), so LotForm unmounts in the same render that would apply its post-success reset, or returns early on !mounted.current (LotForm.tsx:194-196). draft.current keeps the submitted title, photo and price. The seller lists and starts 'Ferrari F40', then taps '+ Quick' for the next item: the sheet opens with 'Ferrari F40', its photo and price already filled. One tap on 'Start auction now' creates and starts a duplicate of the item that was just sold.
  Fix: In QuickLotSheet, wrap onSubmit and set draft.current = undefined when it resolves true (or let Studio reset the draft before closing), and add a test that reopens the sheet after a successful submit and expects an empty form.

- [low] refundOrder pushes refund notifications and wallet:changed before the transaction commits (server/src/services/orders.ts:317)
  Scenario: refundOrder calls pushNotifications, emit wallet:changed and orders:changed while still inside the caller's transaction. In admin dispute resolve (admin.ts:270-288) or seller cancel (seller.ts:783-788), a later step can still throw: the second transitionOrder, addStrike, the disputes UPDATE or the audit insert. The refund then rolls back, but the buyer has already received 'Refund of ₹X added to your wallet' and a wallet refresh. The notification row itself is rolled back, so the buyer sees a refund that doesn't exist.
  Fix: Have refundOrder return its PendingNotification list and emits instead of pushing them, and let callers push after COMMIT (the pattern seller.ts and admin.ts already use for other notifications).

- [low] Admin Disputes 'Partial' tab lists open disputes (web/src/pages/admin/Disputes.tsx:69)
  Scenario: An admin opens Disputes > Partial to review partial refunds. The client requests ?status=partially_refunded, but admin.ts:222 accepts only open/refunded/rejected and .catch('open') falls back to open. The tab shows open disputes with 'Resolve…' buttons under a 'Partial' label, and partially refunded disputes (stored as 'refunded', admin.ts:284) appear only under Refunded.
  Fix: Either add a server filter for status='refunded' AND refund_paise < total_paise, or store 'partially_refunded' as a distinct dispute status; otherwise remove the tab.

- [low] 'Withdraw' shown on sold-out Buy Now listings always fails with 409 (web/src/pages/seller/Studio.tsx:419)
  Scenario: isBuyNowListed (RunSheet.tsx:9) includes sold_out lots, so the Studio's Buy Now stock and the run sheet's Buy Now tab show a Withdraw button for them. DELETE /seller/lots/:id (seller.ts:512-517) only handles pending or unsold lots, so tapping Withdraw on a sold-out listing gives 'This lot is sold_out and can't be removed' after a confirm sheet.
  Fix: Hide Withdraw when status==='sold_out', or let DELETE turn sold_out Buy Now lots into 'withdrawn'.

- [low] Lot edit sheet sends a phantom condition change for lots with an empty condition, blocking stock edits after sales (web/src/components/LotForm.tsx:47)
  Scenario: draftFromLot maps condition '' to 'Mint', and lotPatch then compares 'Mint' !== '' and adds condition to the PATCH. On a Buy Now listing with sales whose condition is empty (created through the API, where lotCreateSchema defaults condition to ''), the seller lowers the stock and gets 400 LOT_HAS_SALES ('only the price and the stock can change now'). On other lots the condition is silently rewritten to 'Mint'.
  Fix: Keep '' in draftFromLot (and show a placeholder option), or have lotPatch compare against the same normalised value draftFromLot produced.

- [low] New-show sheet hard-codes ₹79 shipping instead of the platform default (web/src/pages/seller/Dashboard.tsx:146)
  Scenario: CreateShowSheet is prefilled with me.shippingFeePaise ?? 7900 and always sends shippingFeePaise. /seller/me already returns defaultShippingFeePaise (the seller's override, or config SHIPPING_FEE_PAISE). If ops change SHIPPING_FEE_PAISE, every show created from the app still charges ₹79 unless the seller notices and edits the field.
  Fix: Use me.defaultShippingFeePaise for the prefill (add it to the SellerMe type) and drop the hard-coded 7900 constant.

- [low] Buyer order page never shows the buyer's dispute evidence photos or the refunded amount (web/src/pages/OrderDetail.tsx:22)
  Scenario: The buyer API (routes/orders.ts buyerOrder) returns evidence and refund amount nested under dispute.evidenceUrls and dispute.refundPaise, and BUYER_ORDER_FIELDS omits dispute_evidence_urls. OrderDetail reads o.disputeEvidenceUrls, o.evidenceUrls and o.disputeRefundPaise, which are always undefined. A buyer who attached 3 photos sees none on their order, and a resolved dispute reads just 'Resolved.' without the amount.
  Fix: Read o.dispute?.evidenceUrls and o.dispute?.refundPaise in OrderDetail (or flatten them into the buyer projection), and add a test with a nested dispute payload.


## None {'fixed': 21, 'partial': 5, 'not_fixed': 1}

### MONEY-2: fixed
Evidence: Every order status write now goes through transitionOrder (server/src/services/orders.ts:72-102), which runs `UPDATE ... WHERE id=$1 AND status = ANY($3)` and throws 409 STATE_CHANGED when no row matches. All callers lock the row first with lockOrder (`FOR UPDATE OF o`, routes/route-utils.ts:20-27) and re-check the status: pack and ship (routes/seller.ts:700-751), bulk pack and bulk ship (lockBatch :797-865), cancel-late (routes/orders.ts:84-97, requires sla_flagged and paid/packed), dispute (routes/orders.ts:108-131, uses DB time and stores prev_status). refundOrder now takes an allow-list `from` that is checked on the locked row (orders.ts:248-253). completeOrder and markDelivered lock the row and use guarded transitions (orders.ts:201-217, 362-364). Safety net: assertEscrow (orders.ts:183-192) refuses any release or refund unless escrow equals total minus refunded. grep finds no unguarded `UPDATE orders SET status` left.
Remaining: Nothing functional is left. The interleaving tests the audit asked for (cancel-late||pack, cancel-late||ship, job||dispute) were never added.

### ENGINE-1: fixed
Evidence: The global lastBidAt map is gone. The throttle now lives per lot in LiveLot.bidAt (auction.ts:137) and is freed along with the lot. placeBid rejects lots that aren't live before it touches any state (auction.ts:526-529). The timestamp is set only after the in-memory checks pass, and it is rolled back when the bid is rejected (545-556), so TOO_LOW followed by a corrected bid no longer gets TOO_FAST. socket.ts validates ids with UUID_RE (:35, :47-51), adds a per-socket TokenBucket (:171-190), and sets SOCKET_MAX_BUFFER=16KB (:17, used at app.ts:114). The replay cache is capped (socket.ts:20-22, 96-118). Tests in realtime.test.ts:194 and :201 pass.
Remaining: 

### ENGINE-2: fixed
Evidence: Single-primary engine: buildApp takes a session advisory lock before recovery (app.ts:72-95, waits up to 30s in prod, then refuses to boot; recoverOnBoot re-checks tryLock at auction.ts:1224-1231). Losing the lock triggers onFatal and a shutdown. Capture uses `RETURNING amount_paise`; if the hold is short and the wallet can't cover the charge, settlement aborts with NO_FUNDS (auction.ts:1011-1043). Every lot status write is guarded by `AND status='live'` (919, 1050-1054, 1079, 1167-1171, 1269). Graceful shutdown (auction.ts:1314-1352, called from app.ts:285) settles or cancels live lots so none are left 'live'. A reconciler job also resets orphans (jobs.ts:252-254).
Remaining: 

### ENGINE-3: fixed
Evidence: buyOnce refuses any status other than 'pending' (auction.ts:1408-1409). The stock UPDATE is guarded with `WHERE status='pending' AND quantity-quantity_sold >= $2` and never writes 'pending' (1435-1442). DELETE /lots/:id cancels the lot, or sets 'withdrawn' after partial sales, and emits lots:changed plus buynow:update in a live show (seller.ts:508-527). PATCH also emits (498-504). GET /shows/:id hides cancelled and withdrawn lots (public.ts:93). The seller now has a cancel/refund action (seller.ts:777-799).
Remaining: 

### MONEY-1: fixed
Evidence: Dispute resolve locks both the dispute and the order (`FOR UPDATE OF d, o`) and returns 409 unless the dispute is 'open' and the order is 'disputed' (admin.ts:246-257). Reject restores prev_status through transitionOrder(['disputed'], back) (admin.ts:264). A full refund closes any open dispute in the same transaction (orders.ts:278-283). assertEscrow blocks any release from an empty escrow (orders.ts:183-192). Regression test: test/api-admin.test.ts:87.
Remaining: 

### MONEY-6: fixed
Evidence: Dev mode is now strictly opt-in: devMode only when NODE_ENV is 'development' or 'test', and an unset NODE_ENV counts as production (config.ts:159-160, 184). devTopups, devOtp and seedDemo are dev-only (config.ts:197-200). Prod validation requires a strong JWT_SECRET, both Razorpay keys together, a webhook secret when keys are set, and DATABASE_URL (config.ts:250-272). server/package.json start sets NODE_ENV=production. verifyCheckoutSignature returns false without a secret (payments.ts:100). The verify route requires razorpayEnabled (wallet.ts:77), and the dev provider is refused outside dev (wallet.ts:62). Tests: security.test.ts:37-94.
Remaining: Optional hardening: NODE_ENV=development combined with DATABASE_URL still turns on dev top-ups and the fixed OTP (the audit suggested also requiring ALLOW_DEV_MODE).

### ENGINE-10: partial
Evidence: buyOnce now applies the new-account cap per unit: needCap = price > newUserBidCapPaise, then readBidder computes cap_ok and checkBuyer enforces it (auction.ts:1421-1424). A single ₹9,500 Buy Now by a new account is now refused.
Remaining: The cumulative or daily cap for new accounts was not added in placeBid/buyNow (auction.ts). A new account can still buy maxBuyNowQty=5 units of a ₹2,000 item per tap (config.ts:226), repeat the tap, or win many ₹2,000 lots. The stolen-card-to-colluding-seller payout scenario therefore still works, and the new UPI withdrawals make cash-out even easier. Add a 24h spend check (active holds + order_items + this purchase ≤ newUserDailyCapPaise) inside the locked tx of both acceptBid and buyOnce. Optionally delay escrow release for buyers under the threshold.

### ENGINE-4: fixed
Evidence: finalize keeps the lot registered with phase 'settling' (bids are rejected, and End show and the kill switch wait) until the outcome is written. forget() runs in finally (auction.ts:893-911). Settlement retries transient errors 5 times (955-989). On permanent failure settleFailed marks the lot 'settlement_failed', releases holds, notifies the winner, the seller and admins, and emits lot:ended 'cancelled' so clients leave 0:00 (1072-1117). Notifications are collected in the tx and pushed after COMMIT (956-971). Cleanup writes retry and are guarded. If they never get through, the jobs reconciler resets orphaned live lots and releases stray holds (1239-1262, jobs.ts:252-254).
Remaining: See new bug: settleFailed doesn't check whether an abandoned last attempt actually committed.

### ENGINE-5: fixed
Evidence: startLot re-reads the lot and show inside withShowLock. Its UPDATE re-checks `EXISTS (... s.status='live')` (auction.ts:426-467). endShow, adminStopShow and autoEndShow all run under the same show lock (shows.ts:88-108, 174-192). activeByShow stays set until settlement finishes. Settlement and Buy Now lock the show `FOR SHARE` (auction.ts:994, 1403), and closeShow updates the show and sets ship_by in one tx (shows.ts:115-132). Safety nets: addToOrder sets ship_by when the show isn't live (orders.ts:143), and the ship-by sweeper job fills any gap (jobs.ts:121-130).
Remaining: 

### ENGINE-7: fixed
Evidence: The pg Pool now sets connectionTimeoutMillis, idleTimeoutMillis, keepAlive, query_timeout, statement_timeout, lock_timeout and idle_in_transaction_session_timeout. It has a pool 'error' listener, a per-tx client error listener, and release(broken) when ROLLBACK fails (db/index.ts:71-121). Every engine query and tx run under a lock has a 10s deadline: an abandoned tx rolls back, and onLateCommit repairs a late commit (auction.ts:294-327). cancelActive marks the lot closed immediately, so queued bids fail fast (1145-1150).
Remaining: 

### ENGINE-9: partial
Evidence: There is now a linked-account check by phone: the buyer's account and address phones are compared with the seller's account and pickup phones (auction.ts:599-605, sellerPhones at 470). bids.ip is recorded (auction.ts:655-660). The admin live-shows list flags bidders who share an IP with the seller (admin.ts:204-207).
Remaining: The audit scenario (a seller bidding from a second phone number) still works, because the check covers phone only, not address pincode+line1 or device. There is no GET /admin/lots/:id/bids bid-history view in admin.ts, no device_id on bids, and no orders.risk_flag or escrow hold for flagged buyers in jobs.ts. Reviews from linked buyers are not blocked.

### MONEY-10: partial
Evidence: Partial refunds now exist: admin resolve offers action 'partial_refund' (admin.ts:235-280) and orders.refunded_paise is tracked. completeOrder settles total minus refunded, with commission on items minus refunded (orders.ts:204-216, money.ts settleOrder). Reject restores prev_status, so a shipped order stays shipped (admin.ts:259-264). Sellers can respond to a dispute (seller.ts:872-890).
Remaining: disputes.order_id is still `UNIQUE NOT NULL` (schema.sql:207; the 002_v2 migration doesn't change it). The dispute route still refuses whenever any dispute row exists (routes/orders.ts:112-113, ALREADY_DISPUTED). A buyer whose not_received claim was rejected can never report the parcel as damaged or lost later. Replace the constraint with a partial unique index WHERE status='open' (plus a migration) and only block on an open dispute. There is also still no return-before-refund step.

### MONEY-11: partial
Evidence: Money can now leave Boli. Users can request UPI withdrawals: wallet → withdrawal:<id> → external:payouts, with cancel and admin paid/reject (routes/withdrawals.ts). Admins can create a withdrawal on a user's behalf, for example to return a banned user's balance (withdrawals.ts:149-163). Unshipped orders are auto-refunded by a job (jobs.ts:215-229).
Remaining: Banned users are still locked out of everything. auth.required returns 403 for them (lib/auth.ts:94) and OTP login refuses them (routes/auth.ts:144). They can't see their wallet or orders, confirm delivery, dispute or cancel-late, while their shipped orders keep auto-delivering and paying the seller. Add a restricted session or an allow-list for GET /wallet, GET /orders(/:id), confirm-delivery, dispute and cancel-late. There is also no refund-to-source through Razorpay Refunds (see the new bug about UPI withdrawals of top-up money).

### MONEY-3: fixed
Evidence: POST /admin/orders/:id/refund requires expectedStatuses (admin.ts:338-357). refundOrder checks them on the locked row and returns 409 otherwise (orders.ts:252-253). The web refund modal sends `[order.status]` as it was shown (web/src/pages/admin/shared.tsx:79), so a stale Late row that has since shipped is refused. Cancel-late re-checks status under the row lock (routes/orders.ts:84-97). Refunding a disputed order closes its dispute (orders.ts:278-283), and the seller is notified (orders.ts:302-319). Test: api-admin.test.ts:77.
Remaining: Optional: there is no extra confirm flag for refunding shipped/delivered/disputed orders.

### MONEY-4: fixed
Evidence: verify now checks the HMAC (it requires a secret), then confirmTopupPayment fetches the payment. It requires matching order_id, amount and INR, and status captured. It captures an authorized payment, or returns 409 PAYMENT_PENDING and leaves the credit to the webhook (wallet.ts:76-107, payments.ts:69-90). The webhook handles refund.created/processed and payment.dispute.created by reversing the wallet credit, idempotently per refund or dispute id, and dispute.won by reinstating it (wallet.ts:142-233). The client handler has try/catch and ondismiss (web/src/lib/topup.ts:123-130).
Remaining: 

### MONEY-5: fixed
Evidence: POST /admin/payouts locks the seller row (`SELECT ... FROM sellers WHERE user_id=$1 FOR UPDATE`) before balance(), and refuses a duplicate reference (admin.ts:436-442). There is a unique index payouts_reference_uniq (schema.sql:383, migrations/002_v2.sql:114). Test: api-admin.test.ts:134.
Remaining: Minor: a 23505 from the unique index (the same UTR posted at the same moment for two different sellers) isn't mapped to 409 and surfaces as a 500. The UI has no in-flight disable or idempotency key.

### MONEY-7: partial
Evidence: Suspended sellers can still fulfil orders: the fulfilment router uses auth.sellerFulfilment (seller.ts:121-122, 893). The SLA job strikes only approved sellers (jobs.ts:168-178). Suspension stops the live show and cancels scheduled shows (moderation.ts:20-64). Admins have an order search with a refund action (admin.ts:308-323). Unshipped orders are auto-refunded 72h after ship_by (jobs.ts:215-229).
Remaining: The kill switch and suspension still refund nothing. adminStopShow (shows.ts:99-108) and the suspend route (admin.ts:175-183) don't refund unshipped orders. refundOpenOrders (orders.ts:327-354) was written for this but is never called anywhere, which is dead code. A counterfeit show's buyers still wait ship_by (48h) plus the flag, or plus 72h for the auto-refund, unless an admin refunds orders one by one. Orders a suspended seller already shipped still auto-complete and pay out. POST /admin/payouts (admin.ts:432-452) doesn't hold or refuse payouts to suspended sellers. Fix: wire refundOpenOrders behind a `refundUnshipped` option on /shows/:id/stop and /sellers/:id/suspend, and add a payout hold for suspended sellers.

### MONEY-8: fixed
Evidence: addToOrder sets ship_by on INSERT when the show isn't live (orders.ts:139-147). A ship-by sweeper job fills any missing ship_by (jobs.ts:121-130). Abandoned live shows are auto-ended (too long, or idle) through autoEndShow under the show lock (jobs.ts:93-118, shows.ts:174-192). finalize keeps activeByShow until settlement finishes (auction.ts:901-910). Orders still unshipped 72h after ship_by are auto-refunded (jobs.ts:215-229).
Remaining: 

### ENGINE-11: fixed
Evidence: readBidder computes ship_hold, which is true when an active hold in the same show already includes shipping (auction.ts:579-580). placeBid and buyNow then skip shipping in the required amount (639, 1430). Holds record shipping_paise, and when addToOrder creates the order it drops the shipping part of the buyer's other active holds in that show (orders.ts:149-154). In the audit scenario alice (₹200, hold ₹179) can now buy the ₹20 item.
Remaining: 

### ENGINE-12: fixed
Evidence: cancelLot releases holds with `RETURNING user_id, amount_paise`, notifies every released bidder and every dropped max-bidder, emits wallet:changed, sets ended_at, and resets bid_count when the lot goes back to pending (auction.ts:1161-1218). resetOrphan (boot and reconciler) does the same and also notifies the seller (1264-1307). The throttle state is per lot and is freed with it.
Remaining: 

### ENGINE-13: fixed
Evidence: Same fix as MONEY-5: the seller row is locked before the balance check, and a duplicate UTR is refused by both a pre-check and the payouts_reference_uniq index (admin.ts:436-452, migrations/002_v2.sql:114). The seller ledger can no longer go negative from concurrent payouts.
Remaining: Map pg 23505 to 409 DUPLICATE_REFERENCE in the payouts route (it currently returns 500).

### ENGINE-14: not_fixed
Evidence: test/helpers.ts still builds the engine with autoTimers:false. The burst test still only asserts `ok.length > 0` (test/auction.test.ts:192). grep finds no useFakeTimers, recoverOnBoot, reconcileOrphans, settlement-failure or fault-injecting Db, startLot||endShow or startLot||adminStopShow race, two-engine, buyNow-on-cancelled-lot, mid-show refund, or assertInvariants test. The suites run on PGlite, which serialises transactions, so the Postgres concurrency paths can't be exercised (this already hides the new readBidder snapshot bug below). The previously red realtime test is now green: auction, admin and API suites gave 28/28 passing when I ran them.
Remaining: Add an autoTimers:true + vi.useFakeTimers block (timer finalize, anti-snipe reschedule, a bid received before endsAt but processed after). Fix the burst test to expect 8 fulfilled bids, price 7100 and 7 released holds. Add a fault-injecting Db for settleSale, settleFailed and the reconciler, plus two-engine and show-lock race tests. Add an assertInvariants afterEach (ledger sums to 0, no wallet with balance minus holds below 0, no active hold on a non-live lot). Run the money tests against TEST_DATABASE_URL Postgres in CI.

### ENGINE-6: fixed
Evidence: readBidder's order_status ignores refunded orders (auction.ts:578). Non-paid/packed orders throw BidError ORDER_CLOSED (636-638, 1425-1427). addToOrder selects only non-refunded orders (orders.ts:129-131). The table constraint was replaced by the partial unique index orders_show_buyer_open_uniq WHERE status <> 'refunded' (migrations/002_v2.sql:43-44). An ORDER_CLOSED HttpError from Buy Now becomes a BidError (auction.ts:1392), and socket fail() maps HttpError (socket.ts:72). A buyer refunded mid-show gets a new order for later wins.
Remaining: 

### ENGINE-8: fixed
Evidence: The buynow:purchase schema requires expectedPricePaise (socket.ts:48). buyOnce throws PRICE_CHANGED with the current price when it differs (auction.ts:1415-1417). PATCH /lots/:id in a live show emits lots:changed and buynow:update (seller.ts:498-504), and validateLot re-checks the merged prices (seller.ts:55-63).
Remaining: 

### MONEY-12: fixed
Evidence: refundOrder now also notifies the seller ('Order X cancelled and refunded: do not ship it') unless the seller made the refund, and emits orders:changed (orders.ts:302-319). The Fulfilment ship sheet shows the STATE_CHANGED message and reloads (web/src/pages/seller/Fulfilment.tsx:438-441).
Remaining: Minor: the web Fulfilment page doesn't subscribe to orders:changed or refetch on focus, so the list stays stale until the next action.

### MONEY-13: fixed
Evidence: Same fix as ENGINE-6: addToOrder skips refunded orders (orders.ts:129-131), the partial unique index allows a new order (002_v2.sql:44), hasOrderInShow and order_status exclude refunded orders (auction.ts:578), and ORDER_CLOSED is now a BidError with an accurate message (auction.ts:1392, socket.ts:72).
Remaining: 

### MONEY-9: fixed
Evidence: The late-shipping job uses a guarded `UPDATE ... WHERE sla_flagged=FALSE AND status IN ('paid','packed') AND ship_by < now() RETURNING id`. It wraps each order in try/catch, locks the seller's user row, strikes at most once per 24h, skips non-approved sellers, and sends one notice per seller per run (jobs.ts:146-212). Strikes are now enforced: auto-suspend after strikesToSuspend in strikeWindowDays, ignoring strikes before a reinstatement (jobs.ts:231-249). startJobs skips a tick while the previous run is still going (jobs.ts:260-272). The engine lock ensures a single instance.
Remaining: 


### New bugs

- [high] readBidder's single FOR UPDATE statement reads balance and holds from a stale snapshot, so concurrent money actions of one user over-commit the wallet on Postgres (server/src/services/auction.ts:572)
  Scenario: readBidder locks the user and computes balance/held/own_hold/order_status as subqueries in the same SELECT ... FOR UPDATE OF u. Under READ COMMITTED (the default; no isolation level is set anywhere) the subqueries use the snapshot taken at statement start. When the statement waits on the user row lock held by another transaction, it gets the lock after that transaction commits but keeps the old balance and held values (the other tx only locked the row, so there is no EvalPlanQual recheck). Bids on lot A and Buy Now on lot B use different in-process lot locks, so they run in parallel; the same goes for two Buy Nows on different lots, or a bid plus a withdrawal. Example on Postgres: a user with ₹1,000 fires buynow:purchase on two different ₹900 items in the same show at the same moment, or bids ₹900 on the live lot while tapping a ₹900 Buy Now. Both transactions see balance 1000 and held 0, both pass `available < required`, and addToOrder debits both. The wallet ends at -₹800 (buyNow has no post-check; settlement captures the full hold, so its walletSummary check never runs) and the seller is paid from money that never existed. The PGlite test suite serialises transactions, so 'never over-commits a wallet across lots' can't catch it. This regresses the old code, which ran lockUser and then separate balance statements.
  Fix: Lock the user in its own statement (lockUser), then read balance, held, own_hold, order_status and ship_hold in a second statement, which gets a fresh READ COMMITTED snapshot after the lock. Alternatively, re-verify `balance - held >= 0` in the write CTE or after addToOrder and abort. Add a concurrency test that runs against TEST_DATABASE_URL Postgres.

- [medium] Wallet withdrawals pay out top-up money to any UPI ID, a stolen-card and chargeback cash-out channel (server/src/routes/withdrawals.ts:38)
  Scenario: createWithdrawal only checks available balance, a minimum and 3 pending requests. Nothing ties the payout to where the money came from: no refund-to-source, no cooling-off after a top-up, no new-account limit, no VPA name match. A fraudster tops up ₹1,00,000 with a stolen card (credited once captured) and immediately requests a UPI withdrawal to their own VPA. If ops pay it, the later chargeback reverses the wallet credit to -₹1,00,000 (wallet.ts:213-223) and the platform has lost the money. No colluding seller is needed, which makes the ENGINE-10 cap moot.
  Fix: Allow withdrawal only of balance that came from order refunds, and send top-up money back through Razorpay Refunds to the original payment. Or hold top-up funds for N days and require KYC or a name match on the VPA. Show admins the funding source and top-up age, and apply new-account limits.

- [medium] Buy Now that times out with BUSY may still commit, and a retry buys again (no DB-level request idempotency) (server/src/services/auction.ts:1374)
  Scenario: engine.tx abandons the buy at its 10s deadline and the buyer gets BUSY ('try again'), but a COMMIT already in flight still lands; onLateCommit then announces 'your purchase went through'. The socket replay cache forgets failed promises (socket.ts:104-106), and the client drops the requestId on any code other than TIMEOUT/OFFLINE (web/src/lib/socket.ts:207-210). Buy Now has no unique (user, request_id) in the DB, unlike bids_user_request_uniq. When the buyer taps again, a second purchase executes and the wallet is charged twice. The 20k-entry replay cache can also evict live entries under load (socket.ts:108-113).
  Fix: Persist the Buy Now requestId with a unique index (for example on order_items or a buy_requests table) and treat a duplicate as a replay. Treat BUSY as an unknown outcome on both client and server, keeping the same requestId for the retry.

- [low] refundOrder pushes notifications and wallet:changed inside the caller's transaction, before COMMIT (server/src/services/orders.ts:317)
  Scenario: refundOrder calls pushNotifications and emit.toUser(wallet:changed / orders:changed) itself, but its callers keep working in the same tx afterwards: the seller cancel runs addStrike, the admin refund writes an audit row, dispute resolve runs a transition plus the dispute UPDATE and audit. If one of those fails, the refund rolls back but the buyer has already been told 'Refund of ₹X added' and the seller 'cancelled and refunded: do not ship it'. The seller may then not ship an order that is still 'paid', which leads to a late strike and an auto-refund. On Postgres the client's wallet refetch can also race the commit and show the old balance, with no further event to correct it.
  Fix: Return the pending notifications and the emit list from refundOrder and push them after the outer tx commits, the same pattern as createNotification and pushNotifications elsewhere.

- [low] settleFailed doesn't check whether the last (abandoned) settlement attempt actually committed (server/src/services/auction.ts:1072)
  Scenario: On the last attempt, engine.tx abandons settleOnce at its deadline, but its COMMIT is already in flight and lands, so the lot is 'sold', an order exists and the wallet is charged. settleSale then calls settleFailed. Its `UPDATE lots ... WHERE status='live'` silently matches nothing, yet it still tells the winner 'You were not charged', tells the seller 'couldn't be completed, you can relist', emits lot:ended 'cancelled' and skips onSold.
  Fix: Inside settleFailed's tx, SELECT the lot's status and winner_id first. If it is 'sold' with this winner, take the success path (orderId from order_items) instead of the failure path.

- [low] A late-committing bid releases the previous top bidder's hold, while the engine still treats them as the winner (server/src/services/auction.ts:666)
  Scenario: acceptBid's CTE releases the previous high bidder's hold in the same statement that inserts the new hold. If the tx is abandoned (BUSY) but commits late, onLateCommit releases only the new bidder's hold. In memory the previous bidder is still top at the old price, but their DB hold is gone and the bid row and bid_count stay. They can spend that money elsewhere. At settlement reserved=0, so the sale is voided as NO_FUNDS if the wallet can't cover it, and the runner-up gets nothing.
  Fix: In the late-commit repair, either apply the bid to memory (it really happened) or re-create the previous top bidder's hold, all under the lot lock.

- [low] Duplicate UTR handling is inconsistent: payouts return 500, and withdrawals have no unique index (server/src/routes/admin.ts:439)
  Scenario: Two payouts for different sellers with the same UTR at the same moment both pass the pre-check (each holds a different seller lock), and the second hits payouts_reference_uniq, which surfaces as 500 SERVER_ERROR instead of 409. The payout pre-check doesn't look at withdrawal UTRs, though withdrawals check payouts. withdrawals.reference has no unique index, so the 23505 handler at withdrawals.ts:194-196 is dead and two concurrent 'paid' actions can both record the same UTR.
  Fix: Add a unique index on withdrawals(reference) WHERE reference IS NOT NULL, or one shared reference table. Map 23505 to 409 DUPLICATE_REFERENCE in POST /admin/payouts, and check both tables in both routes.

- [low] refund.created webhook reverses the wallet credit before the refund succeeds (server/src/routes/wallet.ts:195)
  Scenario: The webhook removes the money from the wallet as soon as Razorpay reports refund.created. If that refund later fails, refund.failed is not handled, so the user loses the wallet balance and never receives the bank refund either.
  Fix: Reverse only on refund.processed. Or handle refund.failed by reinstating the reversal, using the same idempotent topup_reversal reference.


## None {'fixed': 26, 'partial': 10}

### PROD-1: fixed
Evidence: server/src/realtime/socket.ts:55-64 toAck() turns any non-function ack into a no-op and wraps real acks in try/catch; :187-200 every handler goes through on(), which rate-limits, zod-parses (schemas at :40-52, so show:leave {showId:{toString:1}} is rejected) and catches with Promise.resolve().then(...).catch(reply). :145-156 the io.use middleware never rejects. server/src/index.ts:6-10 adds unhandledRejection/uncaughtException handlers. Regression tests server/test/realtime.test.ts:168-187 ('survives hostile packets: non-function acks...'). I ran the realtime, security and platform suites: 75/75 pass.
Remaining: 

### PROD-2: fixed
Evidence: server/src/config.ts:159-160: devMode only when NODE_ENV is 'development' or 'test', so unset counts as production. :186 dev JWT secret only in devMode. :261 rejects known placeholders and anything matching /change-me/. :197 seedDemo, :199 devOtp and :200 devTopups are devMode only. :116-120 loadDotEnv(), called at index.ts:12, loads server/.env. server/package.json:6-7 dev sets NODE_ENV=development and start sets NODE_ENV=production. scripts/dev.mjs defaults NODE_ENV to development. routes/auth.ts:95 sends devHint only in devMode. routes/wallet.ts:62 refuses dev top-ups outside devMode. .env.example no longer ships NODE_ENV/SEED_DEMO, and JWT_SECRET is blank. index.ts:51-55 prints a dev-mode banner.
Remaining: 

### PROD-3: partial
Evidence: The race itself is closed. app.ts:72-96 acquireEngineLock() takes a session advisory lock (db/index.ts:125-150) before recoverOnBoot and jobs run. A second instance waits 30 s, then refuses to start. Losing the lock calls onFatal, which exits. auction.ts:1238-1260 reconcileOrphans() releases stray holds on lots that are not live, at boot and in the jobs (jobs.ts:252-254). jobs.ts:157-158 the SLA flag is now a guarded UPDATE. auction.ts:1306-1350 shutdown() settles or cancels live lots. But README.md:137-143 still recommends Render/Railway and says nothing about running exactly one instance or using stop-then-start deploys, even though the boot error (app.ts:78-81) tells operators to 'see README'.
Remaining: README 'Deploying': require exactly one instance and stop-then-start deploys (Render: attach a disk or turn off zero-downtime; K8s: strategy Recreate; Railway: no overlap). Explain that a zero-downtime deploy now fails at the engine lock by design (see new bug).

### PROD-4: fixed
Evidence: server/src/db/index.ts:87 pool.on('error') listener. :96-98 and :118 a per-transaction client.on('error') listener, removed in finally. :113-119 a failed ROLLBACK marks the client broken and release(broken) destroys it. :147-148 the lock client has error/end listeners. socket.ts:145-156 the auth middleware calls next(AUTH_UNAVAILABLE) instead of rejecting (test realtime.test.ts:218). index.ts:6 logs unhandled rejections.
Remaining: 

### PROD-5: partial
Evidence: config.ts:257-276 in production collects every problem and throws ConfigError when: DATABASE_URL is missing (unless ALLOW_PGLITE=1); Razorpay keys are set without RAZORPAY_WEBHOOK_SECRET; only one Razorpay key is set (:250); S3 is half configured (:177-178); there is no S3/UPLOADS_DIR; WEB_DIST_DIR is set but does not exist (unless API_ONLY=1). :197 the seed is devMode only. :157 relative paths resolve against SERVER_ROOT. web.ts:177 throws if index.html is missing. describeConfig (:282-298) prints a redacted summary. Still open: .env.example:40-41 says WEB_DIST_DIR defaults to ../web/dist 'when it exists' and that API_ONLY=1 turns the web app off, but loadConfig has no default. A production boot without WEB_DIST_DIR silently serves no SPA ('Cannot GET /') while /api/health and /api/ready say ok. The fix's job to reconcile Razorpay top-ups stuck in 'created' does not exist (grep of services/jobs.ts finds nothing).
Remaining: config.ts: default webDistDir to resolve(SERVER_ROOT,'../web/dist') when it exists and API_ONLY!=='1', or require WEB_DIST_DIR/API_ONLY in production. Fix the .env.example comment. Add a jobs.ts step that, for razorpay top-ups still 'created' after ~10 minutes, fetches /v1/orders/:id/payments and calls creditTopup for captured payments.

### PROD-6: fixed
Evidence: server/src/web.ts:181-185 /assets is served by compressedAssets plus express.static(..., immutable, maxAge 365d, fallthrough:false), so a missing chunk is a 404, never index.html. :273 the SPA fallback skips paths with an extension or non-HTML Accept. :275 HTML is sent with Cache-Control no-cache. web/src/main.tsx:16-28 a vite:preloadError listener reloads once (sessionStorage guard). web/src/App.tsx:142 errorElement <AppError/>. web/src/components/LazyVideoStage.tsx:18 an error boundary around the video stage.
Remaining: 

### PROD-7: fixed
Evidence: web/src/lib/socket.ts:161-172 emitAck rejects at once with OFFLINE when disconnected and uses s.timeout(), which drops the buffered packet. :193-217 emitMoney reuses the same requestId on a TIMEOUT/OFFLINE retry. server/src/realtime/socket.ts:110-126 and :257-276 an in-memory idempotency map keyed by user:requestId (10 min TTL), plus the DB unique index bids_user_request_uniq (002_v2.sql) for bids. The Buy Now announcement is sent after the ack (:270-275). web/src/components/live/LiveRoom.tsx:91 canBid requires live.connected. ItemsSheet.tsx:123 disables Buy while disconnected.
Remaining: 

### PROD-8: fixed
Evidence: server/src/index.ts:14-34 shutdown is idempotent (stopping flag) and has a 25 s unref'd exit deadline. app.ts:278-290 close() sets draining, refuses socket money events (realtime.drain, socket.ts:182-184), stops jobs, awaits engine.shutdown(), awaits io.close() and closes the DB once (db close wrapped in once()). app.ts:199-204 non-GET /api calls get 503 UPDATING while draining. :217-225 /api/ready returns 503 while draining. auction.ts:1306-1350 engine.shutdown() settles lots ending within 5 s and resets the rest to pending, releasing holds and posting a system message. auction.ts:1264-1300 resetOrphan notifies held bidders and the seller after a crash.
Remaining: 

### PROD-9: fixed
Evidence: server/src/db/index.ts:71-85 the pool sets connectionTimeoutMillis 5000, idleTimeoutMillis 30000, keepAlive, query_timeout 15000, statement_timeout 10000, lock_timeout 5000, idle_in_transaction_session_timeout 15000 and application_name, with max = PG_POOL_MAX (config.ts:192). :113-119 the original error is rethrown when ROLLBACK fails. Migrations lift the limits with SET LOCAL statement_timeout=0 and an exec query_timeout (:254-258, :266, :290). app.ts:221 /api/ready reports pool stats. The engine also wraps its own queries and transactions in deadlines (auction.ts:294-325).
Remaining: 

### PROD-10: fixed
Evidence: server/src/db/index.ts:238-300 a numbered migration runner (migrations/001_init.sql, 002_v2.sql). Each file runs in its own transaction under pg_advisory_xact_lock(727274001), is re-checked inside the lock and is recorded in schema_migrations. 002_v2.sql uses ALTER TABLE ... ADD COLUMN IF NOT EXISTS, so it is safe on databases created from the old schema.sql. seedDemo runs only after the engine lock (app.ts:92, :164), so seeding is serialised too. server/src/migrate.ts is a standalone runner.
Remaining: Small gap: migrate.ts:2 documents `npm run migrate -w server`, but server/package.json has no 'migrate' script. Add "migrate": "NODE_ENV=production node --import tsx src/migrate.ts".

### PROD-11: fixed
Evidence: server/src/services/storage.ts:30-48 and :91-145 add an S3/R2 driver beside the disk driver. config.ts:270-272 refuses to boot in production without S3 or an explicit UPLOADS_DIR. storage.ts:41 uses an async writeFile with flag 'wx'. routes/uploads.ts:13-16 and :107-129 add per-user hourly count and daily byte quotas (seller 120/h and 400 MB/day, buyer 15/h and 60 MB/day). :70-100 and :122 strip JPEG EXIF/GPS. The stored URL stays /uploads/<uuid>.<ext> and redirects or streams from the bucket.
Remaining: 

### PROD-12: fixed
Evidence: server/src/services/shows.ts:53-84 goLive emits show:status first, then sends the chat line and notifyShowLive in the background with .catch. services/notifications.ts:97-123 notifyShowLive is a single INSERT ... SELECT ... RETURNING. 002_v2.sql adds follows_seller_idx, show_reminders_show_idx, reviews_seller_idx and payouts_seller_idx.
Remaining: 

### PROD-13: partial
Evidence: server/src/db/index.ts:218-230 createTestDb() uses a fresh Postgres schema when TEST_DATABASE_URL is set, and test/realtime-harness.ts:123,164 and platform.test.ts use it. The suites where concurrency matters still hard-code PGlite: test/helpers.ts:25-26 makeFixture (the whole auction engine suite, including the parallel-bid wallet over-commit test) calls createDb({pgliteDir:'memory://'}), and api.test.ts:38-39 and api-admin.test.ts:65-66 call buildApp with pgliteDir memory:// and no db. There is no CI configuration at all (no .github or other CI files), so nothing ever runs against Postgres. The payout race itself is fixed (see SECURITY-14).
Remaining: Make helpers.ts makeFixture and the api/api-admin suites use createTestDb() (or pass db from it into buildApp). Add a CI workflow with a postgres:16 service that sets TEST_DATABASE_URL and runs `npm test`.

### PROD-14: partial
Evidence: Server start is fixed: server/package.json:7 runs `NODE_ENV=production node --import tsx src/index.ts`, and tsx is now a dependency (:20). The web build is not: web/package.json:7 `tsc --noEmit && vite build` still needs typescript, vite, @vitejs/plugin-react and @tailwindcss/vite, which are all devDependencies (:11-23). README.md:140 still says plain `npm run build`, root engines is still >=20.19, and there is no --include=dev guidance. With NODE_ENV=production at install time (or --omit=dev or a pruning buildpack), `npm run build` still fails with 'tsc: not found'.
Remaining: Either move vite, @vitejs/plugin-react, @tailwindcss/vite, tailwindcss and typescript to web dependencies, or document `npm ci --include=dev && npm run build` (or a two-stage Dockerfile) in README Deploying. Optionally bump engines.

### PROD-15: partial
Evidence: The code part is done: auction.ts:568-588 readBidder() fetches the bidder lock, balance, holds, order and cap in one statement, and :614-662 acceptBid uses 4 round trips (BEGIN, read, one CTE write, COMMIT). The documentation is unchanged: README.md:139-140 still pairs a 'Mumbai region' Postgres with Render/Railway, neither of which has an India region, and gives no same-region requirement.
Remaining: README Deploying: require the app and DB in the same region (e.g. both ap-south-1 / Fly bom, or both Singapore) and note that Render and Railway have no India region.

### PROD-16: fixed
Evidence: web/index.html now has og:*, twitter:card and an apple-touch-icon link. web/public has icon-192/512, a maskable 512, a 180 px apple-touch-icon, og-default.png (1200x630) and robots.txt. manifest.webmanifest lists the PNG icons with purpose, id and scope. server/src/web.ts:195-267 injects per-page OG tags with absolute URLs for /show/:id and /s/:id (escaped, 60 s cache, PUBLIC_URL or the request origin). :273 file paths 404. web/src/lib/share.ts is the share flow.
Remaining: 

### PROD-17: partial
Evidence: Done: app.ts:172-195 a request id (X-Request-Id) and JSON access log lines with t, rid, method, path, status, ms, user and ip. :269-271 the 500 handler logs and returns the request id. auction.ts:1071-1115 settleFailed notifies the winner and the seller and creates an admin alert. :1117-1130 settleLost alerts ops. app.ts:216-225 /api/ready runs SELECT 1 with a 2 s timeout and returns 503 while draining. Missing: error tracking (no Sentry or equivalent anywhere), metrics, and web source maps (web/vite.config.ts has no build.sourcemap). Job failures are still only console.error (jobs.ts:51,60). Socket errors log without socket id or user context (socket.ts:73).
Remaining: Add error tracking (@sentry/node in index.ts, @sentry/react in main.tsx, vite build.sourcemap:'hidden' with upload). Alert admins on job step failures. Include socket.id and user id in socket error logs. Expose basic metrics (bid accept/reject counts and latency, live lots, sockets, pool waiting).

### PROD-18: fixed
Evidence: server/src/web.ts:42-79 securityHeaders: nosniff, Referrer-Policy, X-Frame-Options DENY, COOP and Permissions-Policy on every response; HSTS when isProd and req.secure; a full CSP with frame-ancestors 'none' and Razorpay/LiveKit/storage origins for non-/api responses. web.ts:96-134 brotli/gzip for hashed assets. Rate limits: OTP (auth.ts:29-37), search (public.ts:64), video-token (public.ts:125), uploads (uploads.ts:13-16), top-ups (wallet.ts:45-49), withdrawals (app.ts:230-239). config.ts:122-131 and app.ts:105 make trust proxy configurable via TRUST_PROXY, defaulting to private-network proxies only. lib/ratelimit.ts:69-101 sweeps and evicts keys.
Remaining: 

### SECURITY-1: fixed
Evidence: Every order change now locks the row and moves through a guarded transition. routes/route-utils.ts:20-27 lockOrder (FOR UPDATE). services/orders.ts:72-104 transitionOrder is UPDATE ... WHERE status = ANY(from), 409 otherwise, and enforces an allowed-transition table. seller.ts:700-708 pack and :724-750 ship. orders.ts:84-97 cancel-late re-checks sla_flagged on the locked row and refunds with from:['paid','packed']. orders.ts:108-131 dispute. services/orders.ts:248-253 refundOrder requires opts.from, checked on the locked row, and :292-297 closes open disputes. admin.ts:246-279 dispute resolve locks the dispute and order FOR UPDATE and checks status='open' and order_status='disputed'. admin.ts:338-353 admin refund requires expectedStatuses. services/orders.ts:182-192 assertEscrow guards completeOrder and refundOrder.
Remaining: 

### SECURITY-2: fixed
Evidence: routes/auth.ts:104-117 the attempt is consumed atomically first (UPDATE otp_codes SET attempts=attempts+1 WHERE phone=$1 AND attempts<5 AND expires_at>now() RETURNING code), and the code is compared with timingSafeEqual (:53-57). :121-123 a conditional DELETE ... RETURNING inside the user-creation transaction means exactly one request wins. :34-37 and :101 per-phone and per-IP verify limits. :78-81 production refuses with 503 before storing a code. :85-92 a resend keeps the existing code and attempt count.
Remaining: 

### SECURITY-3: fixed
Evidence: Same mechanisms as PROD-2: config.ts:159-160 unset or unknown NODE_ENV means production; :116-120 server/.env is loaded (index.ts:12); :261 placeholder JWT secrets are rejected; :197 seed, :199 OTP and :200 top-ups are devMode only; wallet.ts:62; auth.ts:95 devHint only in devMode; app.ts:213 /api/health shows the payments mode only in devMode; .env.example header fixed, SEED_DEMO commented out, JWT_SECRET blank.
Remaining: 

### SECURITY-4: fixed
Evidence: realtime/socket.ts:48 buynow:purchase requires expectedPricePaise. services/auction.ts:1414-1416 buyOnce throws PRICE_CHANGED (extra.pricePaise) when it differs from the locked row's price. web/src/lib/useLiveShow.ts:330-334 sends it, and LiveRoom.tsx:164-168 reloads on PRICE_CHANGED. seller.ts:497-503 PATCH emits lots:changed and buynow:update when the show is live. :522-525 DELETE emits too.
Remaining: 

### SECURITY-5: fixed
Evidence: routes/public.ts:125-146 video-token: per-IP rate limit, refuses banned users. Non-publish tokens are only issued while status==='live' (otherwise {enabled:false}). ?publish=1 requires the host, an approved seller and a live show. services/video.ts:26-45 random identity per token, viewers hidden, ttl 1h, canPublishData false. web/src/pages/seller/Studio.tsx:236 passes publish={status==='live'}, and VideoStage.tsx:153-156 uses a local preview before go-live. services/shows.ts:131 closeShow (end show and kill switch) calls closeVideoRoom.
Remaining: 

### SECURITY-6: fixed
Evidence: services/auction.ts:1408-1409 buyOnce throws NOT_AVAILABLE unless lot.status==='pending'. :1427-1433 the stock UPDATE is guarded by `status='pending'` and keeps status unless sold out, so a cancelled lot can no longer flip back to pending. seller.ts:508-527 DELETE locks the lot (lockOwnedLot FOR UPDATE), uses a status-guarded UPDATE (cancelled, or withdrawn after sales) and emits lots:changed and buynow:update.
Remaining: 

### SECURITY-7: fixed
Evidence: admin.ts:377-404 a ban bumps token_version, calls ctx.disconnectUser (app.ts:143-145) and suspends an approved seller. services/moderation.ts:20-41 a suspension stops the live show via adminStopShow and cancels scheduled shows. socket.ts:295-305 chat:send re-reads banned/muted from the DB on every message. auction.ts:1009-1010 settleOnce aborts with BANNED, and :980 voids the sale (settleUnsold, holds released). auction.ts:441 startLot and :1411 buyOnce require an approved, unbanned seller. public.ts:13 and :45-79 home and search filter on VISIBLE_SELLER.
Remaining: 

### SECURITY-8: fixed
Evidence: Same as PROD-4: db/index.ts:87 pool.on('error'); :96-119 transaction client error listener, ROLLBACK catch and release(broken); socket.ts:145-156 the middleware never rejects; index.ts:6-10 process-level handlers; db/index.ts:71-85 keepAlive and connection timeouts.
Remaining: 

### SECURITY-9: partial
Evidence: Fixed parts: auth.ts:65-73 enforce() checks every phone and IP rule before recording any of them. :85-92 a resend keeps the unexpired code and its attempts, so the victim's code keeps working. config.ts:122-131 trust proxy defaults to private proxies only, so XFF can't be spoofed on a bare VM. lib/ratelimit.ts:69-101 keys are swept. Still possible: targeted lockout. Anyone can exhaust a victim's 5 OTP requests per hour (auth.ts:31). Worse, the new per-phone verify limit (auth.ts:35, enforced at :101 before anything else, even when no OTP exists) lets an attacker send 10 wrong codes for the victim's number every 10 minutes, so the victim's correct code gets 429 for that window. One IP (30 verifies per 10 min) can keep 3 numbers locked out indefinitely. There is no CAPTCHA.
Remaining: auth.ts: don't count verify attempts per phone when no live OTP exists (the 5-attempt counter on otp_codes already caps guesses per code), or key the verify throttle on (phone, ip). Add a CAPTCHA/proof-of-work after N OTP requests or verifies for a phone so a third party can't exhaust the victim's quotas.

### SECURITY-10: partial
Evidence: lib/moderation.ts:5-26 normalises Indic, full-width and zero-width characters, catches digit runs with separators, +91/0 prefixes, bare domains, ' @ ' and (at). I ran moderateChat on every bypass string in the audit (+919876543210, 09876543210, 98765.43210, bit.ly/x1, example.com/deal, 'rohan @ ybl', Devanagari digits, wa.me/...) and all were hidden. seller.ts:101-108, :259, :336, :432, :459 and :143-144 reject contact info in show and lot text, store name and bio. :627 the pin goes through moderateChat. public.ts:198-206 no longer returns instagram. me.ts:44 and auth.ts:41-48 block phone-like handles. Still open: seller.ts:89 carrier is free text (/^[\p{L}\p{N} .&'()-]+$/, 40 chars, e.g. 'WhatsApp 98765 43210'). It is not contact-filtered and is sent verbatim to the buyer (seller.ts:734 and :768 notifications, and the order detail). It is not an enum as the fix asked. Review comments (orders.ts:146-155) are public on the seller profile (public.ts:212-214) and unfiltered.
Remaining: seller.ts: make carrier an enum (or run assertNoContactInfo on it) in shipmentSchema (:89-95), used by ship, tracking and bulk-ship. orders.ts review: run moderateText or assertNoContactInfo on the comment.

### SECURITY-11: fixed
Evidence: routes/auth.ts:41-48 handles are collector_<8 random chars from a 32-char alphabet>, never phone-derived. :121-146 the OTP consume and user creation share one transaction. INSERT ... ON CONFLICT DO NOTHING RETURNING with up to 5 retries, re-selecting by phone when the phone already exists. Any failure rolls back, so the OTP is not burned. A concurrent duplicate login gets OTP_EXPIRED (400) instead of a 500.
Remaining: 

### SECURITY-12: fixed
Evidence: routes/uploads.ts:13-16 and :107-129 per-user hourly count and daily byte quotas (checked before the body is read). public.ts:64 search 60/min per IP. public.ts:125 video-token 30/min per IP. wallet.ts:45-49 top-ups 10/h per user. socket.ts:171-175 and :190-193 a per-socket token bucket (show:join costs 3) that disconnects after 60 strikes. :35 and :41 showId must be a UUID. :19 and :214-218 MAX_JOINED 3. :202-206 show:leave creates no timer for shows that weren't joined. Caveats, not blocking: unreferenced uploads are never deleted, the quotas are in memory and reset on restart, and there is no per-IP cap on socket connections.
Remaining: 

### SECURITY-13: partial
Evidence: Code is fixed. services/payments.ts:100 checkout verification is false without a key secret. :69-90 confirmTopupPayment fetches the payment, checks order_id, amount and INR, and captures when only authorized. wallet.ts:76-107 verify credits only after that (409 PAYMENT_PENDING otherwise). wallet.ts:142-175 and :195-233 webhook handlers for refund.created/processed, payment.dispute.created and payment.dispute.won post idempotent reversals. But deployments that follow the docs never receive those events: .env.example:28 and README.md:142 tell operators to subscribe the webhook only to payment.captured and order.paid, so refunds and chargebacks still never reverse the wallet credit.
Remaining: Update .env.example:28 and README.md:142 to list refund.processed (and refund.created), payment.dispute.created and payment.dispute.won (plus payment.captured and order.paid) as required webhook events. Optionally log a warning on boot reminding the operator.

### SECURITY-14: fixed
Evidence: routes/admin.ts:430-449 POST /payouts locks the seller row (SELECT ... FROM sellers WHERE user_id=$1 FOR UPDATE) inside the transaction before reading the balance, and rejects a reused reference. 002_v2.sql adds `CREATE UNIQUE INDEX payouts_reference_uniq ON payouts (reference)`.
Remaining: 

### SECURITY-15: fixed
Evidence: routes/seller.ts:23-44 lotFields has no defaults. Create adds defaults (lotCreateSchema). PATCH uses `z.object(lotFields).partial().strict()` (:44). :477-489 merges onto the stored values, then validateLot re-runs the create rules on the merged lot.
Remaining: 

### SECURITY-16: fixed
Evidence: routes/orders.ts:18-31 projects buyer responses onto an allow-list, BUYER_ORDER_FIELDS and BUYER_ITEM_FIELDS, with no commission, GST, TDS, net or phone. :39-52 buyerOrder() is used by every buyer response (:69, :80, :96, :141, :166).
Remaining: 

### SECURITY-17: fixed
Evidence: routes/route-utils.ts:44-47 uploadUrl only accepts isUploadUrl, i.e. lib/util.ts:50 /^\/uploads\/<uuid>\.(jpg|png|webp)$/. Used for lot imageUrl (seller.ts:27), show thumbnailUrl on create and patch (seller.ts:254, :329) and dispute evidenceUrls (orders.ts:104). web.ts:43 the CSP img-src is limited to self, data, blob, Razorpay and the storage origin.
Remaining: 

### SECURITY-18: partial
Evidence: Server side done: lib/auth.ts:29-31 tokens carry tv. :54-62 loadAuthUser rejects a stale token_version (used by HTTP auth :89 and the socket handshake socket.ts:141). routes/auth.ts:157-161 POST /api/auth/logout-all bumps the version and drops sockets. admin.ts:387 a ban bumps it. web.ts:42-79 security headers. Still open: the token TTL is still 30 days (lib/auth.ts:26). The web app's logout (web/src/lib/auth.tsx:224-228) only clears localStorage, and no UI calls /auth/logout-all (grep finds no caller in web/src). So the scenario (log out on a shared or lost phone and kill the token) still can't be done by the user.
Remaining: web: add a 'Log out of all devices' action (e.g. on Me.tsx) that POSTs /api/auth/logout-all. Consider making normal logout revoke too (bump token_version), or move to shorter access tokens with refresh.


### New bugs

- [medium] Zero-downtime deploys on the README's recommended hosts now always fail at the engine lock (server/src/app.ts:72)
  Scenario: README.md:140 says to deploy on Render or Railway, which overlap the old and new instance by default. The new instance runs its migrations, then acquireEngineLock() waits 30 s for the session advisory lock that the old (still serving) instance holds. Then it throws 'Another Boli server is already running... (see README)' and index.ts exits with code 1. Every deploy fails its health check and is rolled back, and README has no section on stop-then-start deploys.
  Fix: Document the required deploy mode (Render: persistent disk or no zero-downtime; K8s: Recreate) in README Deploying. Optionally make the new instance signal the old one or wait longer with a clear log line, instead of exiting after 30 s.

- [medium] Anyone can lock a victim out of login with the per-phone OTP verify limit (server/src/routes/auth.ts:101)
  Scenario: VERIFY_RULES (auth.ts:34-37) are checked and recorded at :101 before the OTP row is even looked at. An attacker POSTs /api/auth/otp/verify {phone: victim, code:'000000'} 10 times per 10 minutes. The victim's genuine code then gets 429 'Too many attempts'. One IP (30 per 10 min) keeps 3 sellers locked out continuously, for example right before their scheduled show.
  Fix: Count per-phone verify hits only when a live OTP exists and the guess is wrong, or key the throttle on (phone, ip). The otp_codes.attempts<5 counter already caps guesses per code. Add a CAPTCHA after repeated failures.

- [medium] Per-IP limits are too tight for Indian mobile CGNAT (video tokens, OTP, search) (server/src/routes/public.ts:125)
  Scenario: Video tokens are limited to 30/min per IP (public.ts:125), OTP requests to 30/h per IP (auth.ts:32), verifies to 30/10min per IP (auth.ts:36) and search to 60/min per IP (public.ts:64). Many Airtel and Vi IPv4 users share one carrier-NAT address. When a 'LIVE now' push goes out, more than 30 viewers on the same CGNAT IP open the show within a minute. The rest get 429 on /video-token and see no video. Login bursts during a promotion hit the 30-per-hour OTP IP cap the same way.
  Fix: Raise the per-IP ceilings substantially and rely on per-user, per-phone and per-socket limits, or key the limits on user id when logged in. Monitor 429 rates per route.

- [low] injectMeta passes seller text as a String.replace replacement, so $` / $& patterns corrupt link-preview HTML (server/src/web.ts:172)
  Scenario: A seller titles a show 'Cars $` sale'. escapeHtml does not touch '$' or backticks, and `` $` `` in the replacement expands to the whole template before </head>. I verified that the <title> and og:title become 'Cars <!doctype html><html><head><meta charset="UTF-8" /> sale'. The template's quotes then break out of the content="" attribute, so the WhatsApp preview and browser title show markup junk. This is not XSS, because only template text is unescaped.
  Fix: Use a replacer function: stripped.replace(/<\/head>/i, () => `  ${tags}\n  </head>`).

- [low] Buy Now idempotency is memory-only, so a retry after a restart or deploy can buy twice (server/src/realtime/socket.ts:264)
  Scenario: A buyer taps Buy Now just as the instance shuts down. The purchase commits, but the ack is lost when io.close() runs, and the client gets TIMEOUT. After reconnecting to the new process, emitMoney retries with the same requestId. The results map (socket.ts:91) starts empty there, and Buy Now has no DB key (bids have bids_user_request_uniq), so engine.buyNow runs again and debits a second unit.
  Fix: Persist the requestId for Buy Now, e.g. order_items.client_request_id with UNIQUE (buyer_id, client_request_id), and return the existing order item on conflict.

- [low] Concurrent migrators fail after 5 s instead of waiting for the migration lock (server/src/db/index.ts:255)
  Scenario: prepare() runs `SELECT pg_advisory_xact_lock(...)` while the session still has the pool's lock_timeout 5 s, statement_timeout 10 s and query_timeout 15 s. It only relaxes them with SET LOCAL after the lock is acquired. If a pre-deploy `migrate` and a booting server (or two replicas) start while a migration takes longer than 5 s, the second fails with 'canceling statement due to lock timeout'. That contradicts the doc comment 'Safe to run from several instances at once'.
  Fix: Run `SET LOCAL lock_timeout = '10min'; SET LOCAL statement_timeout = 0` before taking the advisory lock, and pass a long query_timeout for that statement.

- [low] The documented `npm run migrate -w server` release command doesn't exist (server/package.json:5)
  Scenario: migrate.ts:2 tells operators to use `npm run migrate -w server` as the platform's release/pre-deploy command. server/package.json scripts have no 'migrate', so the pre-deploy step fails with 'Missing script: migrate' and the deploy is aborted.
  Fix: Add "migrate": "NODE_ENV=production node --import tsx src/migrate.ts" to server/package.json scripts.

- [low] The engine lock and pool startup options assume a direct Postgres session, not a transaction-mode pooler (server/src/db/index.ts:125)
  Scenario: README recommends Neon or Supabase, and operators often paste the pooled (PgBouncer transaction-mode) URL. node-postgres sends statement_timeout, lock_timeout and idle_in_transaction_session_timeout as startup parameters (:79-82), which a default PgBouncer rejects ('unsupported startup parameter'), so the server can't boot. Behind a pooler that accepts them, the session advisory lock taken by tryLock is not tied to this client's backend, so it does not guarantee a single engine.
  Fix: Detect or document that DATABASE_URL must be a direct (session) connection. Alternatively set the timeouts with SET after connecting, and take the engine lock on a dedicated direct connection (e.g. a DIRECT_DATABASE_URL).


## None {'fixed': 31, 'partial': 5}

### REALTIME-1: fixed
Evidence: server/src/realtime/socket.ts:55-64 toAck() returns a no-op for non-function acks and wraps the call in try/catch; :187-200 every handler goes through on(): token bucket, zod safeParse (schemas :40-52, so {showId:{toString:1}} fails cleanly), then Promise.resolve().then(fn).catch(reply), so nothing can throw or reject; show:leave also goes through on() (:247). :145-156 io.use never rejects (DB error becomes next(err)). server/src/index.ts:6-10 adds unhandledRejection/uncaughtException handlers. Regression tests server/test/realtime.test.ts:168 and :187. I ran the suite: 16/16 pass.
Remaining: 

### BUYER_UX-1: fixed
Evidence: web/src/components/live/LiveRoom.tsx:254-259 clears won/banner/outbid whenever lot?.lotId changes, so a new lot is never covered. :260-279 the result effect is keyed on lastResult.seq and only sets state. :280-289 won and banner each have their own timer. :686-699 the overlay is tap-to-dismiss with role=status. useLiveShow.ts:231-234 no longer nulls lastResult on lot:started (it uses a seq counter instead).
Remaining: 

### BUYER_UX-2: fixed
Evidence: LiveRoom.tsx:87 topIsMe = !!me && !!lot?.highBidder && id match. :198-206 ensureBuyer returns early while authLoading, and with a stored token plus authError it shows a toast instead of the login redirect. :511 guests see an enabled 'Log in to bid ₹X'. :517 the disabled state ignores guests. :649 spinner while auth loads. Login.tsx:79-82 sends an already-logged-in user straight to next.
Remaining: 

### BUYER_UX-3: fixed
Evidence: web/src/pages/ShowPage.tsx:58-66 sets missing only on a 404; other errors keep the current data and retry with backoff (:73-77, RETRY_MS). :83-93 'not found' or an error screen shows only when there is no data yet. :48,53 a request counter drops stale responses. ShowScreen is keyed by id (:16, plus App.tsx:134-137). useLiveShow no longer refetches on lot:started/ended/buynow:update; those become patches (useLiveShow.ts:219-270). Only listChanged and cancelled lots trigger a jittered refetch (:124-130, 163-167).
Remaining: 

### BUYER_UX-4: fixed
Evidence: web/src/components/live/CustomBidSheet.tsx:42-49 fills the minimum only when the sheet opens for a lot, never on later minNextBid changes. :103-110 shows 'Minimum is now ₹X · Use ₹X' instead of overwriting. :82 LotStrip shows title, price and Countdown (LotStrip.tsx:19). :83 the content is a <form onSubmit> with enterKeyHint=go and a submit button. LiveRoom.tsx:407-411 closes the sheet when its lot changes, :507 binds it to customFor, and placeBid(:211) refuses a stale lotId. web/index.html:6 has interactive-widget=resizes-content.
Remaining: 

### REALTIME-2: fixed
Evidence: web/src/lib/socket.ts:161-172 emitAck rejects OFFLINE when disconnected and uses s.timeout(), which drops the buffered packet. :195-214 emitMoney attaches a requestId and reuses it after TIMEOUT/OFFLINE. Server socket.ts:110-126 idempotent() replays the first result per user+requestId for bid:place and buynow:purchase (:257-276). The Buy Now announcement is sent after the ack and not awaited (:270-275). LiveRoom.tsx:91 canBid requires live.connected (= socket up AND joined, useLiveShow.ts:382). ItemsSheet.tsx:123,165 Buy is disabled offline. A Buy Now TIMEOUT shows 'checking…' plus a My orders link and refreshes the wallet (LiveRoom.tsx:181-189).
Remaining: 

### REALTIME-3: fixed
Evidence: Same fix as BUYER_UX-1. LiveRoom.tsx:254-289 uses per-state timers and clears on lot change. useLiveShow.ts:231-234 gives each lot:ended a seq and no longer clears lastResult on lot:started, so an ended+started pair arriving in one batch still shows the win (as a banner, LiveRoom.tsx:269-271). The overlay is dismissible (:687).
Remaining: 

### REALTIME-4: partial
Evidence: Fixed: server/src/services/video.ts:28-29 gives every token a random identity (no more DUPLICATE_IDENTITY kicks). public.ts:129-137 grants canPublish only with ?publish=1, only to the host, only while live. LiveRoom passes isHost={false}, so 'View as buyer', a seller watching their own show and buyers on two devices all get subscribe-only tokens. Still broken: the Studio has no 'controls only' mode and always publishes when live (Studio.tsx:236 publish={status==='live'}). A seller using a phone as camera and a laptop as console now publishes two host camera+mic sets. Viewers attach whichever track subscribed last to their single <video>/<audio> (VideoStage.tsx:172-185), and when either host track goes away, TrackUnsubscribed sets mode 'waiting' (:183-185) and hides video even though the other camera is still live. The 'elsewhere' mode is now dead code.
Remaining: Studio.tsx: add a 'Camera on this device / Controls only' toggle and pass publish={status==='live' && cameraHere}. VideoStage.tsx: on TrackUnsubscribed, only switch to 'waiting' when no remote video track is still subscribed, and re-attach the remaining one. Optionally have the server limit a show to one publishing host (e.g. a fixed host identity, or kick the older host participant).

### REALTIME-5: fixed
Evidence: web/src/components/VideoStage.tsx:186-200 handles VideoPlaybackStatusChanged, Reconnecting/Reconnected, MediaDevicesError and Disconnected (CLIENT_INITIATED ignored; otherwise 'disconnected' plus auto-retry at 2/5/15 s via scheduleRetry :89-97). :121-150 camera and mic are created and published separately, each mapped through mediaErrorText (:30-44) to permission/not-found/in-use messages. :301-321 host-specific error text, a Retry / Reconnect video button, and 'Video disconnected: viewers can't see you'. :279-284 and :327-331 add a 'Tap to play video' button (room.startVideo).
Remaining: 

### BUYER_UX-10: fixed
Evidence: App.tsx:134-137 ShowRoute keys ShowPage by id, and ShowPage.tsx:16 keys ShowScreen by id, so useLiveShow, LiveRoom state (following, won, banner, sheets) and missing all reset per show. LiveRoom.tsx:211 placeBid refuses when activeRef.lotId/showId doesn't match. useLiveShow.ts:193 re-join calls listChanged() (lotsVersion bump plus a refetch). auth.tsx:202-210 refreshes the wallet and unread count on reconnect.
Remaining: 

### BUYER_UX-11: partial
Evidence: Fixed: the in-room outbid alert (vibrate, red pill, pulsing Bid, aria-live) at LiveRoom.tsx:309-359. Win toasts outside the room: auth.tsx:188-192 plus showId added to the 'won' notify (auction.ts:1063). Sudden-death explanation at LiveRoom.tsx:878. '+Ns' extension flash at :386-404. The won overlay shows shipping (:694). Not fixed: the new-account cap. The client reads me.bidCapPaise (LiveRoom.tsx:89-90, CustomBidSheet overCap, LotCard hint :901), but GET /me never returns it: server/src/routes/me.ts:18-25 loadMe selects no cap and nothing in server/src mentions bidCap. So cap is always null, Bid stays enabled above ₹2,000 and every tap ends in a generic NEW_USER_CAP toast (handleError has no case for it).
Remaining: server/src/routes/me.ts loadMe: compute bidCapPaise with the same eligibility query the engine uses for cap_ok (auction.ts checkBuyer/NEW_USER_CAP), returning null when uncapped. Optionally add a NEW_USER_CAP case to LiveRoom.handleError that uses extra.capPaise.

### BUYER_UX-12: fixed
Evidence: auth.tsx:122-138 keeps me on network or 5xx errors and retries at 2/5/10/30 s, signing out only on a 4xx. App.tsx:71-88 RequireAuth shows 'Can't reach Boli · Retry' when a token exists but /me failed. Orders.tsx:9-26, OrderDetail.tsx:42-44,77-85 (403/404 → 'Order not found'), Notifications.tsx:18-44, Me.tsx error rows, and Home.tsx:21-32 all have ErrorState plus retry (Home also has a seq guard). SellerProfile.tsx:26 shows 'not found' only on a 404. Search.tsx:20-35 has a seq guard and an error row. Follow/remind handlers catch and toast (LiveRoom.tsx:472-485, ShowPreview.tsx:53-80, SellerProfile.tsx:63).
Remaining: 

### BUYER_UX-13: fixed
Evidence: web/src/components/live/LotDetailsSheet.tsx:11-55 adds a zoomable or pinch-zoom photo with a Full size link, and :183-186 shows the lot description. It opens from the live lot card thumbnail and title (LiveRoom.tsx:869-876), from ItemsSheet rows (ItemsSheet.tsx:89,112,140) and from the 'Up next' preview in the waiting state (LiveRoom.tsx:603-611). The Items button is labelled (:631-634).
Remaining: 

### BUYER_UX-5: fixed
Evidence: web/src/components/live/bidGuard.ts: a tap within 400 ms of the amount changing is ignored, and a jump over 2x and over ₹1,000 needs confirmation. LiveRoom.tsx:226-248 captures the amount on pointerdown and sends that, not the latest render, so a price that moved gets TOO_LOW. :246,791-810 add the ConfirmSheet for big jumps. :152-156 the TOO_LOW toast says 'The price moved. Next bid is ₹X'.
Remaining: 

### BUYER_UX-6: fixed
Evidence: web/src/components/Countdown.tsx:8-10 timeLeft = endsAt - serverNow() - latencyMs(). :13-27 ticks every 200 ms with a CSS stroke transition instead of rAF. socket.ts:239-277 takes the clock offset from the lowest-RTT time:sync sample. LiveRoom.tsx:374-385 sets closing at (timeLeft - 150 ms), which disables Bid and Custom (canBid :91) and labels the button 'Closing…' (:514).
Remaining: 

### BUYER_UX-7: fixed
Evidence: LiveRoom.tsx:131-145 INSUFFICIENT_FUNDS opens an in-room TopUpSheet with the shortfall, Math.max(0, required - available), instead of navigating. :673-681 shows '₹X available · Top up' in the room. topup.ts:18-21 pre-fills from the shortfall (min ₹100). :123 modal.ondismiss. :124-133 verify is wrapped in try/catch, then waitForCredit polls /wallet for the topup ref for about 30 s and warns 'don't pay again'. Wallet.tsx:81 prefill uses suggestTopUpRupees(need, available). :109,176 the shortfall is clamped and the line shows only when > 0.
Remaining: 

### BUYER_UX-8: fixed
Evidence: ItemsSheet.tsx:60-63,159-233 Buy Now opens a ConfirmSheet with thumbnail, qty, items total, shipping (or 'already covered'), total and 'Pay ₹X from wallet'. OrderDetail.tsx:205-220 confirm-delivery goes through a ConfirmSheet that explains the 48 h window. :221-237 cancel-late says 'This cancels all N items … refunds ₹X … can't undo'.
Remaining: 

### BUYER_UX-9: fixed
Evidence: server/src/routes/public.ts:18-24 SHOW_CARD_SQL uses MIN(CASE WHEN type='buy_now' THEN buy_now_price ELSE start_price END), and both lot_count and min_price count only pending/live lots (AVAILABLE_LOT :11). web/src/components/ShowCard.tsx:28-32 priceLine never renders 'From ₹0' and hides the price when lotCount is 0.
Remaining: 

### REALTIME-10: fixed
Evidence: server/src/realtime/socket.ts:295-305 chat:send re-reads users.banned plus the show mute in one query on every message. admin.ts:386-395 a ban bumps token_version and calls ctx.disconnectUser (app.ts:143-145, disconnectSockets), so the reconnect is a guest. The unban direction is moot: banned users can't log in (routes/auth.ts:144) and their old tokens were revoked, so no socket keeps a cached banned=true after an unban.
Remaining: 

### REALTIME-11: fixed
Evidence: useLiveShow.ts:170-207 retries join with 1/2/5/10 s backoff while connected, with a gen/cancelled guard. :382 connected = socketUp && joined. :193 re-join triggers listChanged (lotsVersion bump, buyNowStock reset, refetch). auth.tsx:202-210 refreshes wallet and unread on reconnect. Wins missed while offline are toasted after the refetch (LiveRoom.tsx:291-307). Studio.tsx:256-260 shows a Reconnecting banner from live.connected, and :116-119/125/132/156 apply the LotState returned by start/start-next/quick lot. Minor leftover: the server doesn't return lastResult on join, and Studio Start isn't disabled while offline (the server still rejects with LOT_ACTIVE).
Remaining: 

### REALTIME-12: partial
Evidence: Fixed: per-show remount (App.tsx:134-137, ShowPage.tsx:16). The join has a cancelled/gen guard (useLiveShow.ts:176-181), and placeBid checks the lot's show (LiveRoom.tsx:211). Still open: (1) server show:join still awaits the DB before socket.join while show:leave runs at once (socket.ts:208-222 vs 247-250). The client only compensates by re-sending show:leave when a late join ack arrives after unmount (useLiveShow.ts:176-180), not when that join timed out (:197 returns silently), so the socket can still stay in the old room. (2) show:pinned (seller.ts:629) and the seller-route buynow:update events (seller.ts:501, 524) still carry no showId, and mine() accepts payloads without showId (useLiveShow.ts:162), so a stale room's pin can replace the current one. (3) viewerCount still counts sockets (app.ts:142), including the host's Studio and duplicate tabs.
Remaining: seller.ts:629 emit {text, showId}. seller.ts:501,524 add showId to buynow:update. useLiveShow.mine(): require p.showId === showId. Server socket.ts: make join/leave order-safe (join the room before the await and roll back on NOT_FOUND, or keep a per-socket leave epoch and skip a join whose leave already arrived). app.ts viewerCount: count distinct socket.data.user?.id ?? socket.id, excluding the seller.

### REALTIME-13: fixed
Evidence: web/src/components/live/ChatFeed.tsx:12-36 scrolls only its own box, keyed on the newest message id (still works after the cap), with an at-bottom check, a 'N new messages' pill and overflow-anchor:none. The Studio uses useStickToBottom (components/seller/useStickToBottom.ts, StudioChat.tsx:39-42), keyed on chat.at(-1).id. No scrollIntoView is left in web/src.
Remaining: 

### REALTIME-14: fixed
Evidence: web/src/lib/socket.ts:36-43 creates one socket for the session with auth as a callback (the token is read at each handshake) and never replaces it. :114-124 subscribe() keeps handlers in a registry. :127-140 reconnectSocket/ensureSocketToken re-handshake. auth.tsx:153-175 handles UNAUTHORIZED_EVENT (signedOut plus reconnect), the 'storage' event for boli.token (other tab) and refused handshakes. :215-228 login and logout reconnect. Personal listeners use subscribe (:178-213), so they survive token changes. No getSocket().on() is left.
Remaining: 

### REALTIME-16: fixed
Evidence: useLiveShow.ts:219-270 lot:started/ended/buynow:update become local patches (applyLots :293-314) instead of refetches. A jittered (300-1500 ms) refetch happens only on lots:changed, show:status, a cancelled lot or a re-join (:124-130,163-167). ShowPage.tsx:48,53 request counter. seller.ts:448,499,523,537,587 emit lots:changed on add, PATCH, DELETE, reorder and relist during a live show. The Studio, a single client, still reloads on lotsVersion.
Remaining: 

### REALTIME-6: fixed
Evidence: web/src/components/LazyVideoStage.tsx:13-53 wraps the lazy stage in an error boundary whose fallback says 'Video couldn't load · Retry video' (a fresh lazy() per attempt), then offers Reload page. App.tsx:142 root errorElement <AppError/> (chunk-aware). main.tsx:15-28 reloads once on vite:preloadError (guarded by sessionStorage). server/src/web.ts:182-184 returns a real 404 for missing /assets (fallthrough:false) instead of index.html.
Remaining: 

### REALTIME-7: fixed
Evidence: CustomBidSheet.tsx:42-49 never overwrites the typed amount, and :104-110 warns when the minimum rises. LiveRoom.tsx:66,425-428 customFor holds the lot id, :507 renders the sheet only for that lot, :407-411 closes it and toasts when the lot changes, and :713-716/208-214 placeBid(lotId, amount) refuses a mismatched lot. The sheet header shows the lot (LotStrip). The one-tap button sends the amount captured at pointerdown, plus bidGuard (:232-248).
Remaining: 

### REALTIME-8: fixed
Evidence: Server socket.ts:252-255 adds a time:sync handler. Client socket.ts:247-253 syncFromAck uses offset = serverNow - (t0+t1)/2 and keeps the lowest-RTT sample of the last 8 (:239-244). :256-262 broadcast timestamps can only raise the estimate (lower bound) and are ignored while the document is hidden. :281-332 syncs on connect, every 30 s and on visibilitychange. useLiveShow.ts:173,182 times the join ack. Countdown subtracts latencyMs() (Countdown.tsx:9). Bid is disabled near 0 (LiveRoom.tsx:374-385).
Remaining: 

### REALTIME-9: fixed
Evidence: Studio.tsx:236 passes publish={status==='live'}. VideoStage.tsx:153 a host who isn't publishing gets a local getUserMedia preview with no token (:100-119). public.ts:131-137 publish requires host, approved seller and a live show, and viewers get {enabled:false, reason:'NOT_LIVE'} for any non-live show. services/shows.ts:131 calls closeVideoRoom (video.ts:51-61, RoomServiceClient.deleteRoom) when a show closes. Token TTL is 1 h (video.ts:33), not the suggested 15 min, which is minor.
Remaining: 

### BUYER_UX-14: fixed
Evidence: ShowCard.tsx:44 grid cards are portrait (aspect-[4/5]) below 480px and 4:3 above, so the title block no longer hits the badges. LiveRoom.tsx:526-569 header, Reconnecting notice and pinned message sit in one stacked flow (space-y-2) and can't overlap each other. The unmute and tap-to-play pills live at top-[38%] inside VideoStage (VideoStage.tsx:325-337), clear of a 2-line pin. Small leftover: the pinned text has no line-clamp, so a 5-line, 200-char pin plus the reconnect banner can still reach the unmute pill on a ~580px viewport.
Remaining: 

### BUYER_UX-15: partial
Evidence: Fixed: format.ts:10-15 rupees() always shows two paise digits when there are any, and uses the typographic minus before ₹. Wallet history rows link to /orders/:refId (Wallet.tsx:238-241). Not fixed: the hold breakdown and the history context. Wallet.tsx:51-55 holdParts() needs bidPaise or shippingPaise, but GET /wallet's holds query (server/src/routes/wallet.ts:33-37) returns neither, so a ₹110 bid still shows only '₹189'. History rows read h.showTitle (Wallet.tsx:224), but the history query (wallet.ts:26-31) doesn't join orders or shows, so it is always undefined.
Remaining: server/src/routes/wallet.ts GET /: add bid_paise to holds ((SELECT MAX(b.amount_paise) FROM bids b WHERE b.lot_id=h.lot_id AND b.user_id=h.user_id)), and LEFT JOIN orders o ON t.ref_type='order' AND o.id=t.ref_id plus shows sh ON sh.id=o.show_id to return show_title in history.

### BUYER_UX-16: fixed
Evidence: LiveRoom.tsx:502 back uses nav('/') when location.key==='default' (and TopBar uses canGoBack, ui.tsx:438). aria-labels on chat (:665), custom bid (CustomBidSheet.tsx:95), top-up and withdraw amounts (TopUpSheet.tsx:85, Wallet.tsx:197,420), phone and OTP (Login.tsx:100,124) and search (Search.tsx:61). Items button has visible text and an aria-label (LiveRoom.tsx:631-634). Sheet has role=dialog, aria-modal, aria-labelledby, a focus trap and focus return (ui.tsx:294-352). ShowPreview's follow button is now a sibling of the Link (ShowPreview.tsx:138-157). Filled buttons use brand-strong #cf420b, 4.7:1 (index.css:6, ui.tsx:22). There is an aria-live region with winning/outbid/sold/10 s/5 s announcements (LiveRoom.tsx:104-107,701-703,380-383).
Remaining: 

### BUYER_UX-17: partial
Evidence: Fixed: App.tsx:53,88,90 next includes pathname+search. Login.tsx:95-105 type=tel, autoComplete=tel-national, normalizeIndianPhone strips +91/0 (format.ts:55-60), and there is an inline 6-9 check (:38) plus Resend OTP with a cooldown (:135-147). AddressForm.tsx:42-46,66-86 shows touched-field errors. Onboarding.tsx:111 pre-fills the address. Not fixed: the NOT_ADULT toast still links to '/onboarding' with no next (LiveRoom.tsx:150), so the buyer lands on Home instead of back in the show. The server's ZodError handler still produces the 'input: …' prefix for empty paths (server/src/app.ts:258), though Login's client-side check now hides that case.
Remaining: LiveRoom.tsx:150: to: `/onboarding?next=${encodeURIComponent(`/show/${show.id}`)}`. server/src/app.ts:258: when first.path is empty, send first.message alone.

### BUYER_UX-18: fixed
Evidence: OrderDetail.tsx:289-420 DisputeSheet has a photo picker that uploads through uploadImage, with thumbnails, remove, a max count and upload-failed states, an optional https unboxing-video link, and a '{n}/10 characters minimum' hint (:367). It submits evidenceUrls. Server orders.ts:104,127-129 accepts and stores evidence_urls. Admin Disputes.tsx:40,99-103 and the buyer's OrderDetail.tsx:137-140 render the evidence.
Remaining: 

### REALTIME-15: fixed
Evidence: web/src/lib/socket.ts:40-42 io({ transports:['websocket','polling'], tryAllTransports:true }).
Remaining: 

### REALTIME-17: fixed
Evidence: VideoStage.tsx:107-109 the preview stream is stopped if the component unmounted during the permission prompt. :123-124,140-141 LiveKit tracks are stopped if cancelled after creation, and the cleanup stops localTracks (:228). :165-169 Room videoCaptureDefaults {facingMode:'environment', resolution:h720}, and mirroring follows the actual facingMode (:111,129). :245 restartTrack passes resolution again. :239-284 flip, toggleMic, startAudio and startVideo all catch errors, and micOn is read back from the participant (:270).
Remaining: 

### REALTIME-18: fixed
Evidence: In-room outbid alert at LiveRoom.tsx:322-359 (prevTop transition with a 350 ms auto-bid grace, plus the 'outbid' event, vibrate, red card and button, aria-live). auction.ts:1058-1064 'won' notify includes showId and lotId (notifications.ts:15-17,26-35). auth.tsx:188-192 toasts 'won' with 'View order' unless the user is in that show's room.
Remaining: 


### New bugs

- [medium] A join ack that arrives after unmount sends show:leave and removes a newly mounted room for the same show (web/src/lib/useLiveShow.ts:176)
  Scenario: The socket is already connected and the user moves inside the app into /show/A (e.g. taps a Home card). In dev, React StrictMode (main.tsx:33) mounts, cleans up and remounts the effect. Mount 1 emits show:join. The cleanup emits show:leave, which the server ignores because the join is still awaiting the DB (socket.ts:202-206,212). Mount 2 emits show:join. Join 1 completes and adds the socket to the room. Its ack then reaches the cancelled mount 1, which emits show:leave (useLiveShow.ts:176-179), and the server takes the socket out of the room. Mount 2 has already set joined=true. Result: no lot:bid, lot:started or chat events, chat:send fails with NOT_JOINED, and the room silently freezes. In production the same thing happens when the user returns to the same show within the join round trip (back, then reopen).
  Fix: Make the leave order-safe. Either keep a module-level refcount of mounted useLiveShow instances per showId and skip the late show:leave when another instance for that show is mounted, or have show:join return a joinSeq that show:leave must carry, so the server ignores a leave older than the latest join.

- [medium] video-token is limited to 30 per minute per IP, so viewers behind CGNAT or shared Wi-Fi lose video at go-live (server/src/routes/public.ts:125)
  Scenario: byIp('video-token-ip', 30, 60_000) keys only on req.ip. A show goes live and its followers open the room at the same time from a hostel or office Wi-Fi, or from an IPv4 mobile carrier that uses CGNAT (common in India), all behind one public IP. The 31st viewer gets a 429. VideoStage treats that as a connect error and retries at 2, 5 and 15 s (VideoStage.tsx:26,89-97,215-219); each retry uses up more of the same budget. After the retries run out, those viewers see 'Couldn't connect to video' while the room stays live. A wrong TRUST_PROXY setting would make this limit global.
  Fix: Key the limit on the user id when logged in, with a much higher per-IP ceiling, or key it on (ip, showId) with a burst allowance. On the client, honour Retry-After on a 429 and keep retrying with backoff for viewers instead of giving up after 3 attempts.

- [low] newer() only compares bidCount, so a stale LotState can stick or come back (web/src/lib/useLiveShow.ts:89)
  Scenario: After a server restart, recoverOnBoot puts live lots back to pending with the same id (auction.ts:1239-1253). Clients never receive a lot:ended for them. If the seller restarts that lot before a buyer's socket rejoins, the join snapshot (bidCount 0) loses to the stale cur (bidCount 7) at :184, and every lot:bid with bidCount below 7 is dropped at :229. The buyer sees the old price, high bidder and an expired timer ('Closing…', Bid disabled) for most of the re-run. Separately, newer(null, st) and newer(curOfOtherLot, st) always accept the incoming state, so a bid or auto-bid ack that lands after lot:ended (or a replayed ack) puts the finished lot back as activeLot.
  Fix: Treat a new run as different: include startedAt or a run id in LotState and compare (lotId, runId) before bidCount. In the join snapshot, take snap.activeLot when its endsAt or runId differs. In applyLotState from acks, ignore states whose lotId isn't the current activeLot's.

- [low] Buy Now requestId is reused for 2 minutes after a timeout, so a deliberate second purchase replays the first (web/src/lib/socket.ts:195)
  Scenario: A buyer taps Buy on a ₹349 pack and gets TIMEOUT ('Checking whether your purchase went through'). The first purchase actually succeeded. Within 2 minutes they decide to buy another unit (same lot, qty 1, same price). emitMoney reuses the pending key buy:lot:1:34900 (useLiveShow.ts:331-336), and the server's idempotency cache returns the first result (realtime/socket.ts:110-126,267). The UI says 'Bought …!' again but no second order item is created and no money is charged, so the buyer believes they own two.
  Fix: Tie the requestId to a single confirm-sheet session (create it when the ConfirmSheet opens, reuse it only for retries from that sheet), or clear the pending key once the outcome is known (e.g. after a successful refresh of orders or the wallet).

- [low] Shipping shown as charged when it is already covered (earlier Buy Now, page reloaded) (web/src/components/live/LiveRoom.tsx:86)
  Scenario: shippingCovered and otherOrders only know about auction wins in the fetched lots and Buy Now purchases made since this LiveRoom mounted (boughtHere). A buyer bought a Buy Now item, then reloaded or rejoined. The next Buy Now confirm shows 'Shipping ₹79' and a total ₹79 higher than the server will charge (ItemsSheet.tsx:69-70,162), and a later win overlay says '+ ₹79 shipping' (:267-271,694), although the server bundles the item into the existing order without shipping.
  Fix: Have GET /shows/:id return whether the viewer already has an open order in the show (or the shipping actually charged), and return the charged amount in the buynow:purchase ack and the winner's lot:ended or won notify. Drive shippingCovered from that.

- [low] Logged-in user whose /me is failing sees 'Log in to bid ₹X' (web/src/components/live/LiveRoom.tsx:511)
  Scenario: The app opens on a weak network: /me fails, auth keeps the token and sets authError, and me stays null. The room's main button reads 'Log in to bid ₹120' although the user is logged in. Tapping it only shows 'Can't reach Boli right now' (ensureBuyer :201), so the label invites a needless re-login.
  Fix: When !me && authError && tokenStore.get(), label the button 'Reconnecting…' and disable it, or show a spinner, instead of 'Log in to bid'.

- [low] Live chat jumps while the reader is scrolled up (web/src/components/live/ChatFeed.tsx:48)
  Scenario: The feed renders messages.slice(-40) inside a box with overflow-anchor:none. Once the list holds 40+ messages and a viewer has scrolled up to read, each new message removes the oldest row at the top. scrollTop doesn't change, so the text they are reading slides up one row per message; in a busy chat it is unreadable.
  Fix: While the reader isn't at the bottom, freeze the rendered slice (stop dropping old rows until they return or tap the pill), or adjust scrollTop by the removed row's height after each update.

- [low] A 401 on a request made with an older token clears the newly stored token (web/src/lib/api.ts:89)
  Scenario: api() remembers the token it sent but on any 401 calls tokenStore.clear() unconditionally. If an expired token's request is still in flight when the user logs in (or another tab logs in), its 401 arrives after tokenStore.set(newToken) and wipes the fresh token. UNAUTHORIZED_EVENT then signs the user out again.
  Fix: Only clear and dispatch when tokenStore.get() === token (the token this request actually used).
