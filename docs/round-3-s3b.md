# Round 3: S3b (server account/wallet + review leftovers)

Owner: routes/me.ts, services/account.ts (new), routes/wallet.ts, services/jobs.ts, lib/**, realtime/socket.ts.
Tests: server/test/r3-account.test.ts. Items are appended as they are finished (protection against session restarts).

## Done

### 1. Contract 7: GET /api/wallet adds withdrawablePaise, coolingPaise, nextReleaseAt
- File: server/src/routes/wallet.ts (GET /). Uses `withdrawableBalance` (services/wallet.ts), the same computation
  POST /api/wallet/withdrawals checks against, so the Withdraw sheet's maximum equals what the server accepts.
  `balance`/`held`/`available` unchanged. The top-up amount rule now has its own sentences
  ("You can add at least ₹100", "... up to ₹1,00,000 at a time").
- Tests: test/r3-account.test.ts "shows the same maximum the withdrawal request enforces, and when cooling money
  frees up" (fresh top-up all cooling + TOPUP_COOLING refusal with the same numbers; aged top-up withdrawable,
  newer one cooling; exactly the maximum accepted, 1 paisa more refused; nothing cooling -> nextReleaseAt null),
  "a top-up below the minimum is refused in a sentence".

### 2. Contract 10: the 15-minute "show starts soon" reminder also writes an in-app notification
- File: server/src/services/jobs.ts step 11 ("show starting reminders"). For every follower of the seller and
  reminder holder (not banned, not the seller): one `show_starting` notification row, written in the same
  transaction as the `show_push_sent` row (reused, as decided: once per (show, user), overlapping runs and
  restarts included); the `notify` socket event (with showId) goes out after COMMIT; the web push still goes only
  to people with a push subscription. Runs with push off too (it used to return early). pushHook doesn't push
  this kind, so nobody gets two pushes. New JobStats field `showStartingNotified`; `showStartingPushes` keeps its
  meaning (pushes sent). A show moved by 15+ minutes is announced again (seller.ts clears show_push_sent; unchanged).
- Intentional behaviour change in an existing test: test/api-wave2.test.ts "pushes followers and reminder holders"
  now expects card_wali (no push) in show_push_sent too, and `showStartingNotified` 3.
- Tests: test/r3-account.test.ts "everyone (push or not) gets it once per show; only push holders get the push;
  banned users and the seller get nothing" (rows, live socket event, /api/me/notifications, second run silent),
  "works with web push switched off (no VAPID keys)".

### 3. Central zod error map: plain sentences for .min()/.max()/.regex() and the rest
- New server/src/lib/validation.ts: `plainMessage(issue)` + `installPlainZodMessages()` (zod 4 `z.config({customError})`,
  installed on import by app.ts and realtime/socket.ts). Names the field from the issue path ("startPricePaise" ->
  "Start price", "address.pincode" -> "Pincode", "upiId" -> "UPI ID") and writes a sentence:
  "Name must be at least 2 characters.", "Enter a valid handle.", "Start price must be at least ₹1." (…Paise fields
  read as rupees), "Title is required.", "Qty must be a whole number.", "Tags can have at most 2 items.",
  "Kind must be one of: auction, buy_now.". Messages written on a schema still win. The response shape is
  unchanged ("<path>: <sentence>"); the web's validationMessage() shows just the sentence (capitalised, 3+ words).
- me.ts addressSchema phone: "Enter a valid 10-digit mobile number for the courier".
- Tests: test/r3-account.test.ts "names the field and says what to do" (unit) and "reaches HTTP responses as
  "<path>: <sentence>"" (PATCH /api/me).

### 4. Contract 8: GET /api/me/export ("Download my data")
- Files: new server/src/services/account.ts (`buildExport`, `exportWaitSeconds`), server/src/routes/me.ts (GET /export).
- JSON attachment (`Content-Disposition: attachment; filename="boli-data-<handle>.json"`, `Cache-Control: no-store`):
  profile and address (incl. consent fields, strikes, last IP), own seller profile (PAN masked `ABCDE****F`, bank
  last 4 only), orders as buyer with items and statuses (store name only, never the seller's address/phone), bids,
  max bids, wallet (balance, ledger history, top-ups, withdrawals), notifications from the last 90 days, reports
  filed (no admin review note / admin id), disputes opened, reviews written, follows, saved lots, reminders, own chat
  messages, devices, push subscriptions (endpoint host only, never the token or keys), `truncated` list (lists are
  capped at the newest 10,000). Orders the user SOLD are left out (they hold buyers' names/addresses; the monthly
  statement covers them).
- 3 per user per 24 hours, counted from `admin_actions` rows `account.export` (survives restarts, one row per export
  = the audit trail); honours `config.rateLimit` like the other per-user limits; 429 RATE_LIMITED + Retry-After.
  On the MONEY-11 allow-list (a suspended user may still see what we hold).
- Tests: test/r3-account.test.ts "is a JSON attachment with the user's own data and nobody else's" (asserts
  other users' phones/names/ids/chat/devices/IPs, the seller PAN, push token/keys and the admin note are absent),
  "a seller's export masks the PAN and leaves out the buyers of their orders", "allows 3 downloads a day (audited),
  a suspended user included; then 429 with Retry-After".

### 5. Contract 9: DELETE /api/me (+ deleted users get 401, sockets disconnected)
- Files: server/src/services/account.ts (`accountBusyReasons`, `deleteAccount`, `AccountBusyError`),
  server/src/routes/me.ts (DELETE /), server/src/lib/auth.ts (`loadAuthUser` ignores rows with `deleted_at`, so a
  deleted user's token is 401 on every route, restricted ones included, and connects as a guest on the socket),
  ctx.disconnectUser after COMMIT drops open sockets (socket.ts needed no other change).
- Body `{confirm: "DELETE"}` ("confirm: Type DELETE to confirm." otherwise). 200 `{deleted: true}`.
- 409 `{code: 'ACCOUNT_BUSY', error, reasons: [{code, message}]}`, all reasons at once, plain sentences:
  OPEN_ORDERS (buyer orders paid..disputed), ACTIVE_BIDS (an active hold, or a max bid on a LIVE lot: the engine keeps
  those in memory), WALLET_BALANCE (positive: "withdraw it first" + when cooling top-ups free up; negative after a
  chargeback; also a Razorpay top-up created in the last hour and not yet confirmed, which could otherwise be credited
  to a deleted wallet), PENDING_WITHDRAWAL, OPEN_DISPUTES (as buyer or seller), SELLER_OPEN_ORDERS, SELLER_UNSETTLED
  (seller ledger balance not 0), LIVE_SHOW.
- One transaction: user row `FOR UPDATE` first (bids, Buy Now and withdrawals lock the same row, and the engine
  refuses a bidder without an address, so nothing slips in after the checks), then the seller's scheduled/live show
  rows `FOR UPDATE` (a concurrent go-live waits, then finds the show cancelled), then the checks, then:
  phone `deleted:<id>` (frees the number: a new OTP sign-in creates a new account), handle `deleted_<first 8 hex of
  id>` (falls back to the full id if taken), name 'Deleted user', address/interests/last_ip/bid-limit override/admin
  role cleared, `deleted_at` set, `token_version` bumped; push subscriptions, devices, follows (both directions),
  watchlist, auto-bids, reminders, own notifications, Buy Now request ids and a pending OTP for the old number deleted;
  a seller: status 'closed', bio/Instagram and the encrypted full bank number cleared (legal name, PAN, GSTIN, last 4
  and IFSC kept for TDS/statement records), scheduled shows cancelled and their reminder holders told (pushed after
  COMMIT, `show:status` emitted); audited `account.delete` (actor = the user, details {seller, cancelledShows}, no
  phone). Kept: orders (with shipping address), ledger, bids, reviews, reports, chat, audit log.
- Retention (confirmed with S3a via the integrator): `sellers.legal_name`, `gstin`, `pan`, `pickup_address` and
  `orders.shipping_address` are never touched, so receipts and monthly statements stay complete; only the user's own
  profile fields (and the seller's bio/Instagram/encrypted full bank number) go. Asserted in the two deletion tests.
- Only active accounts: a suspended (banned) user gets 403 BANNED (otherwise deletion would free the banned phone
  number for a fresh signup, i.e. ban evasion); erasure for them goes through the grievance officer.
- PATCH /api/me refuses handles starting with "deleted" (nobody can impersonate a deleted account or block the
  anonymisation with a handle collision).
- Tests: test/r3-account.test.ts "anonymises the account, kills every session and socket, and frees the phone
  number", "needs {confirm: "DELETE"}; a suspended account can't delete itself", "is refused with every reason while
  orders, bids, money or disputes are open, and changes nothing", "a seller: refused while the store has open orders,
  unpaid earnings or a live show; otherwise closed and its shows cancelled", "nobody can pick a handle that looks like
  a deleted account".

### 6. Review: authz/IDOR sweep of every route (no real hole found; regression net added)
- Read every route in routes/*.ts (auth, me, wallet, withdrawals, orders, seller, public, reports, uploads, admin),
  the socket events (realtime/socket.ts) and the engine entry points they call (startLot / cancelUnbidLot /
  goLive / endShow). Every id-taking route checks ownership under the row lock before acting: buyer routes via
  `o.buyer_id`, seller routes via getOwnedShow / lockOwnedShow / lockOwnedLot / lockedSellerOrder / lockBatch
  (`seller_id = $2`), the engine via the lot's seller, withdrawals via lockPending(ownerId), top-up verify via
  `user_id = $2`; admin routers sit behind `auth.admin`; the receipt answers 404 to non-parties.
- Test (regression net): test/r3-account.test.ts "buyer routes refuse someone else's order, withdrawal and top-up"
  (7 routes) and "seller routes refuse another seller's shows, lots and orders" (22 routes + bulk-pack skips +
  the order list filter); each asserts 403/404 AND that nothing changed in the database.

### 7. Review: PII leak, the host's mute list exposed any user's real name
- File: server/src/routes/seller.ts GET /api/seller/shows/:id/mutes (S3a's file; one-column Edit).
- Scenario: any approved seller can mute ANY user id in their own show (POST .../mute takes a userId; ids are
  public in chat messages and bid events), then GET .../mutes returned `u.name`, the person's real name as typed at
  onboarding/KYC. So a seller could look up the real name behind any handle in a live room, e.g. a rival bidder.
  The web (components/seller/MutedSheet.tsx) only uses userId and handle.
- Fix: the list returns `{userId, handle}` only.
- Tests: test/r3-account.test.ts "the host's mute list shows handles, never the viewer's real name"; the existing
  assertion in test/api-seller-admin.test.ts updated (no `name`).
- The rest of the PII sweep found no other leak in JSON responses: buyers never get the seller's phone (orders use a
  field whitelist, receipts use postalAddress), public endpoints give handles, store names and the contract-2
  business block only, socket payloads carry {id, handle}, other users' phones/addresses appear only where the
  role needs them (the seller's packing data for their own orders; admins). See "Found, not fixed" for the
  data-minimisation follow-ups.

### 8. A gateway top-up paid after the account was deleted would sit unseen in the anonymised wallet
- File: server/src/routes/wallet.ts (`alertIfDeleted`, called after a webhook credit).
- Scenario: a user opens Razorpay Checkout, abandons it, deletes the account more than an hour later (DELETE
  /api/me only waits for top-ups created in the last hour), then the payment is captured after all (UPI collect
  requests can complete late). The money is credited to a wallet nobody can sign in to, and nobody notices.
- Fix: the credit still happens (the ledger must match the money received) and every admin gets an ops alert
  "Top-up paid for a deleted account ... Refund it to the payer from the Razorpay dashboard" (the refund webhook
  then reverses it out of the wallet). The 1-hour wait itself is part of item 5.
- Test: test/r3-account.test.ts "waits for a gateway top-up still being paid; one paid after deletion alerts the
  admins to refund it" (real webhook handler `handleRazorpayEvent`).

### 9. Review: PNG and WebP uploads kept their location/device metadata (only JPEG was cleaned)
- File: server/src/routes/uploads.ts (new `stripPngMetadata`, `stripWebpMetadata`, applied to every upload via
  `stripMetadata`; no other owner touches this file this round).
- Scenario: uploads are public URLs (lot photos on the show page; dispute evidence shown to the seller). JPEGs lost
  EXIF/XMP (GPS) already, but a PNG (eXIf / tEXt / iTXt / zTXt chunks, e.g. from editors or camera apps that save
  PNG) or a WebP (EXIF / XMP chunks) kept them byte for byte, so a buyer's evidence photo could tell the seller
  where the buyer lives, and a seller's lot photo could publish their home location.
- Fix: PNG metadata chunks (and anything appended after IEND) dropped, image chunks kept unchanged (per-chunk CRCs
  stay valid); WebP EXIF/XMP chunks dropped, their VP8X flags cleared, RIFF size rewritten. Unparseable input is
  stored unchanged (as with JPEG).
- Tests: test/r3-account.test.ts "strips PNG text/EXIF chunks and trailing bytes, keeping the image chunks",
  "strips WebP EXIF/XMP chunks, clears their VP8X flags and fixes the RIFF size", "applies to real uploads".

## Skipped

- Nothing from contracts 7-10 or the zod error map was skipped.
- docs/review-round-2-server.md (the round-2 owner's file) was not edited; its empty "Found, not fixed" section is
  continued here.

## Found, not fixed (review leftovers, for the integrator)

1. **LINKED_ACCOUNT is a seller-phone oracle** (services/auction.ts `checkBuyer`, engine): a buyer can set their
   delivery-address phone to a guessed number and try a bid; the distinct LINKED_ACCOUNT refusal confirms that the
   number is the seller's. Confirm-only, one guess per address change, so low risk. Possible fix: refuse with the
   generic SELLER_UNAVAILABLE-style wording, or throttle address-phone changes.
2. **Sellers keep buyers' full address and phone forever** (routes/seller.ts GET /api/seller/orders): also for
   completed orders and for orders refunded before they ever shipped. Data minimisation would redact the phone
   (or the address) once an order is completed/refunded plus a grace period. Product decision (reprinting slips).
3. **Socket handshake race on deletion / ban / logout-all** (realtime/socket.ts): a socket whose handshake auth
   read the user just before the change commits joins its user room after `disconnectUser` ran, so it stays
   connected with the old identity until it reconnects. Bids and Buy Now are still refused (the engine re-reads the
   user row: no address after deletion, `banned` after a ban); chat would show the old handle. Pre-existing for ban
   and logout-all. Fix: re-check the user after joining the room, or keep a short-lived in-memory revoked set.
4. **Upload ownership isn't tracked** (routes/uploads.ts): any user can use any /uploads/<uuid> URL they know as a
   lot image, e.g. a seller re-posting a buyer's dispute evidence photo publicly. URLs are unguessable and a seller
   only sees evidence of their own orders, so low risk.
5. **GET /api/orders/:id answers 403 "Not your order"** for someone else's order while the receipt answers 404
   (existence oracle on UUID order ids; harmless, inconsistent).
6. **Receipt fallback for old orders** (routes/orders.ts): an order without a stored `shipping_address` falls back
   to the buyer's CURRENT profile address, so a seller opening an old receipt sees where the buyer lives now.
   Only rows from before shipping addresses were captured.
7. **Retention choices to state in the Privacy Policy** (W3a): after deletion we keep orders (with the shipping
   address), ledger, bids (with IP and device id, as fraud evidence), reviews, reports, chat messages and the audit
   log, attributed to `deleted_<8>`. If chat text should go too, blank `chat_messages.text` in `deleteAccount`.
   A suspended account can't delete itself (ban evasion); its erasure request goes to the grievance officer.

## CROSS-OWNER REQUESTS

1. **W3b (pages/Me.tsx, Delete account):** DELETE /api/me with `{confirm: "DELETE"}`. On 409 `ACCOUNT_BUSY` show
   every `reasons[].message` (plain sentences; `error` is a one-line summary). On 200 clear the token and go home:
   the old token is 401 from then on (the 401 handler would log out anyway). A suspended account gets 403 BANNED:
   point it to the grievance contact.
2. **W3b (pages/Me.tsx, Download my data):** GET /api/me/export is a JSON attachment
   (`boli-data-<handle>.json`); fetch it with `api('GET', '/me/export', undefined, { text: true })` and save it
   as a Blob. 429 RATE_LIMITED after 3 a day (message is a sentence, Retry-After set).
3. **W3b (pages/Wallet.tsx):** GET /api/wallet now has `withdrawablePaise`, `coolingPaise`, `nextReleaseAt`
   (ISO or null); the withdrawal request enforces exactly `withdrawablePaise`.
4. **Web (notifications list + web/public/sw.js):** new in-app kind `show_starting` (title "<store> goes live in
   N min", body = show title, link /show/:id; the socket payload carries `showId`). It now has an in-app twin, so
   sw.js may add it to `IN_APP_KINDS` (no duplicate OS alert while a Boli tab is focused; web review request 6).
5. **W3a (Privacy Policy):** state the retention after deletion and the export limit (see "Found, not fixed" 7).
6. **W3a (pages/admin/Sellers.tsx):** a seller can now be `closed` (account deleted); admin user lists will show
   "Deleted user" with phone `deleted:<id>` and handle `deleted_<8>`.
7. **S3a (FYI):** I made one small Edit in routes/seller.ts (GET /shows/:id/mutes no longer returns `name`, item 7)
   and updated its assertion in test/api-seller-admin.test.ts. No other S3a file touched.
8. **Integrator:** intentional assertion change in test/api-wave2.test.ts (show_push_sent now includes people
   without push, item 2). app.ts got one import line (`./lib/validation.ts`).

## Final results (server/, 2026-11-13)

- `npx vitest run test/r3-account.test.ts`: 21/21 (contracts 7-10, error map, export, deletion, authz sweep,
  mute-list PII, late top-up, PNG/WebP metadata).
- Full suite `npx vitest run`: 17 files, 275 tests. The run overlapped other agents' suites, and 7 files had their
  first test or `beforeAll` hit vitest's 60 s timeout ("Hook timed out in 60000ms" / "Test timed out in 60000ms"
  while creating PGlite and running migrations; files took 450-620 s each). No assertion failed. Re-running those 7
  files (`--maxWorkers=2`: api-seller-admin, engine-money, engine-wave2, platform-wave2, platform, r3-account,
  realtime): 7/7 files, 144 passed, 1 skipped (Postgres-only). Every other file passed in the full run. Net: all
  green, with the 2 known Postgres-only skips.
- `npx tsc --noEmit -p .`: clean (including the other owners' files as they stood).
- Files touched: new src/services/account.ts, src/lib/validation.ts; edited src/routes/me.ts, src/routes/wallet.ts,
  src/services/jobs.ts, src/lib/auth.ts, src/realtime/socket.ts (import only), src/routes/uploads.ts,
  src/routes/seller.ts (one query, item 7), src/app.ts (one import line); tests: new test/r3-account.test.ts, one
  assertion each in test/api-wave2.test.ts and test/api-seller-admin.test.ts. No migration created (used S3a's 005).
  No git commit/push/stash.
