# Round 5 · R5w (web) report

Owner: R5w. Spec: `docs/round-5.md`. Tests: `web/test/r5-web.test.tsx`. Items are appended as they finish
(sessions restart without warning).

## Progress log

- [x] **Part A review fix 1: Report a problem refused the 5th and 6th photo** (`pages/OrderDetail.tsx:18`, `MAX_EVIDENCE_PHOTOS = 4`).
      The Refunds policy (rules-driven since round 4) promises "attach up to 6 clear photos" and the server accepts 6
      (`config.ts MAX_EVIDENCE_PHOTOS`), but the sheet capped at 4 ("You can attach up to 4 photos"). It now uses
      `rules.maxEvidencePhotos`. Test: r5-web "review: … Report a problem takes as many photos …" + "a stricter limit …".
- [x] **Part A review fix 2: screens outside the policies still quoted bundled numbers** that the server lets the operator
      change by env (DISPUTE_WINDOW_HOURS, ANTI_SNIPE_MS, SHIP_WITHIN_HOURS, DEFAULT/TRUSTED_BID_LIMIT_PAISE,
      NEW_USER_ORDER_THRESHOLD), so with an override the screen contradicts both the policy and the enforcement (the
      round-4 B1 goal): order page "report a problem within 48 hours" (`pages/OrderDetail.tsx:236`); live-room item
      details "a bid in the last 5 seconds" (`components/live/LotDetailsSheet.tsx:194`); Studio "shipping within 48
      hours" / "Pack and ship within 48 hours" (`pages/seller/Studio.tsx:315,459`); Wallet bid-limit card compared with
      the bundled ₹25,000 and quoted ₹1,00,000 / 3 orders (`pages/Wallet.tsx:372`: with a ₹30,000 default the "rises
      to" line vanished); admin bid-limit sheet "Default: ₹25,000 … after 3" and its quick picks (`pages/admin/Users.tsx:70`,
      deduplicated now). All read `usePolicyRules()`. Tests: r5-web "review: …" (5 that fail on the round-4 files, plus a
      control for an older server).
- [x] **B1 (document numbers)**: display-only, the same JSON keys. The receipt and statement number cells may wrap
      (`[overflow-wrap:anywhere]`) so a 7-digit number past 999999 never pushes the paper wider on a 360 px phone.
      Full-stack check of the new formats: see below.
- [x] **B2 (ZWJ/ZWNJ)**: `components/seller/LegalName.tsx` `LEGAL_NAME_RE` adds U+200C/U+200D (mirrors the server; used by
      Apply and the dashboard banner). `cleanLegalName` drops joiners at the start and at the end, except a final joiner
      right after a combining mark (the virama + ZWJ of a Malayalam chillu, see CROSS-OWNER 1, where the server differs).
      Zero-width space and symbols are still refused.
      Tests: r5-web "B2: …" (2, fail on the round-4 file).
- [x] **B3 (admin deletedAt)**: `pages/admin/shared.tsx` `isDeletedUser` trusts `deletedAt` whenever the key is present
      (ISO = deleted, null = not) and sniffs the `deleted:` phone only when it is absent; new `userPhoneText` never prints
      a phone for a deleted account (Sellers detail, Withdrawals). Users shows "deleted 2d ago". Tests: r5-web "B3: …".
- [x] **B4 (rules)**: `PolicyRules` / `POLICY_RULE_KEYS` / `DEFAULT_RULES` add `exportsPerDay` (3) and
      `addressPhoneChangesPerDay` (5); Privacy "Your rights" quotes them ("once a day" for 1). The round-4 full-stack
      parity test (`GET /api/platform rules` equal `DEFAULT_RULES`) now also covers the two keys. Tests: r5-web "B4: …".
- [x] **B5 (socket penalty)**: `lib/socket.ts`: a `connect_error` whose message or `data.code` is RATE_LIMITED waits the
      server's `data.retryAfterSeconds` (also `retryAfter` / `retryAfterMs`; 30 s if missing; capped at 15 min) instead of
      the 2/5/10/30 s refused-retry backoff, doesn't fire the session re-check (the session is fine), and keeps the
      penalty (`socketPenalty()`, `onSocketPenalty()`); `reconnectSocket()` during it doesn't knock early (the timer
      connects with the token stored then); `emitAck` offline errors say "Too many requests. Reconnecting in N s" (code
      still OFFLINE, so a money action keeps its requestId). New `lib/useSocketPenalty.ts` counts down; the live room
      banner and bid button and the Studio banner show "Too many requests. Reconnecting in N s" (the ticking text is
      aria-hidden; the live region gets one fixed sentence). The old "second close within 10 s waits 5 s" stays for an
      older server. Tests: r5-web "B5: …" (5; scripted socket).
- [x] **B7 (polish)**: new-tab links say ", opens in a new tab" (visually hidden `NewTabNote` / `NEW_TAB` in ui.tsx:
      ConsentLine, seller Apply, live-room "Full size", evidence photos on the order page, Orders & shipping and admin
      Disputes); the Delete-account sheet resets while rendering the reopening (`AccountData.tsx`, was an effect after
      paint: the first frame showed the typed DELETE / old checklist); toasts pushed out by the cap or replaced by the
      same message drop their timers (`toast.tsx` keeps the list in a ref so the dropped ones are known in push()).
      Tests: r5-web "B7: …" (3, fail on the round-4 files).
- [x] **Full-stack tests against R5s's server** (r5-web "full stack: …", real server in-process, 5 tests): B1 the receipt
      prints `BOLI-R-<receipt_no, 6 digits>` and the statement `BOLI-S-<IST YYYYMM>-<seller_no, 5 digits>` (read back
      from the new columns); B2 a legacy seller saves "श्‍याम क्‌षेत्री" and it is stored with its ZWJ/ZWNJ; B3
      `GET /api/admin/users` carries `deletedAt` (ISO for a really deleted account, null otherwise), admin Users shows
      "Deleted user … deleted just now" and the Closed sellers tab "Deleted user" without the placeholder phone; B4
      `rules.exportsPerDay` / `addressPhoneChangesPerDay` reach the Privacy Policy; B5 a socket that sends 100 events
      at once is closed by the server, the session check's re-handshake is refused with RATE_LIMITED, the live room
      shows "Too many requests. Reconnecting in 60 s" and sends nothing while it waits, and the server indeed refuses
      that user's handshake (`retryAfterSeconds` > 50).
- [x] Existing tests changed on purpose: `r4-web.test.tsx` B9 and `r3-account.test.tsx` full-stack receipts/statements
      expected the old id-prefix numbers (`BOLI-R-<8 hex>`, `BOLI-S-…-<6 hex>`); they now read `receipt_no` /
      `seller_no` (B1). `r3-legal.test.tsx` (consent and Apply links) and `fix-round-w-stack.test.tsx` (evidence photo
      link) now expect ", opens in a new tab" in the link names (B7). `buyer.test.tsx` dispute sheet "Photos (1/4)" is
      "Photos (1/6)" (review fix 1).
- [x] Bundle: the live room needs one rule (anti-snipe seconds), so `DEFAULT_RULES` moved to `lib/platform.ts` (re-exported
      by `pages/legal/rules.ts`) with a light `usePolicyRule(key)`; the formatting module stays out of the main chunk.
      Main chunk 399.9 kB (round 4: 397.4 kB; the penalty code and new-tab notes are the difference).

## Found and fixed in the review (Part A)
Reviewed `git diff 5728795 cb3fccc -- web` as a hostile tester. Each fix has a test that fails on the round-4 files
(verified by writing the round-4 sources from git into the tree, running r5-web, and restoring: 16 of the 22 mocked
tests failed for the intended reason; `lib/socket.ts` and `admin/shared.tsx` stayed new there because the test imports
their new exports, so their B3/B5 tests were then run with the old logic patched back in, and failed too; the rest are
controls: older-server fallback, other refusal codes, parse helpers).
1. `web/src/pages/OrderDetail.tsx:18` (`MAX_EVIDENCE_PHOTOS = 4`): Report a problem refused a 5th and 6th photo ("You can
   attach up to 4 photos") although the Refunds policy says up to 6 and the server accepts 6. Now `rules.maxEvidencePhotos`.
   Tests: r5-web "review: … Report a problem takes as many photos as the server accepts …", "a stricter limit …".
2. Hard-coded rule numbers on screens the round-4 rules plumbing missed (wrong as soon as the operator sets the env
   override the server supports): `pages/OrderDetail.tsx:236` (48 h issue window), `components/live/LotDetailsSheet.tsx:194`
   (5 s late-bid rule), `pages/seller/Studio.tsx:315,459` (48 h dispatch), `pages/Wallet.tsx:372` (bid-limit card: with a
   non-default limit the "rises to …" line disappeared, and it quoted ₹1,00,000 / 3 orders), `pages/admin/Users.tsx:70`
   (bid-limit sheet defaults and quick picks). Tests: r5-web "review: …" (confirm-delivery window, Wallet, admin,
   live-room item details, Studio).

Reviewed with no real bug found: `components/seller/LegalName.tsx` (apart from B2), `lib/platform.ts` (parse, cache,
shared request), `pages/legal/rules.ts` formatting and the fee example, the socket-401 path (`lib/socket.ts`
SESSION_CHECK on UNAUTHENTICATED acks and server closes, `lib/auth.tsx` onSessionCheck: revoked token → 401 → signed out
and re-handshaken as a guest; valid session → re-handshake; ban → `/me` 200 `banned` → re-handshake as banned, no loop
since the server's re-check only closes on a *change*; `lib/useLiveShow.ts` re-join on connect), the suspended-account
sheet and Me, receipt links (seller and admin, Back / "not found" targets, encoded ids), masked addresses (order card,
copy text, ship sheet, packing slips, receipt, CSV prints blanks), and the lazy routes (navigations are React
transitions, so the previous screen stays until the chunk arrives and the tab bar never blanks; a failed chunk reaches
the route error screen, which reloads; `vite:preloadError` reloads once per 10 s).

## Skipped (and why)
- AppError says "A new version of Boli is available" for any failed chunk, also when the phone just lost signal. The
  remedy is the same (React.lazy caches the failed import, so only a reload helps) and there is no offline cache to fall
  back on; wording nit only.
- A first visit to a lazy tab on a slow network shows no pending indicator (the old screen stays until the chunk
  arrives). Standard transition behaviour, not a wrong screen.
- Order page copy "We usually decide within 24 hours" vs the Refunds policy "We aim to decide within 7 days": an
  operational target, not an enforced rule; both are true as written. Left to the integrator / lawyer review.
- Top-up limits (₹100 / ₹1,00,000) stay bundled: the server hard-codes them too (routes/wallet.ts), they aren't in `rules`.
- Guest (IP-keyed) flood penalty: the in-process harness has no client IP, so only the signed-in (user-keyed) path is
  tested full stack; the web handles both the same way (scripted tests).

## Tests and results (web/, final run)
- `npx vitest run`: **28 files, 524/524 passed** (round-4 baseline 497; `r5-web.test.tsx` adds 27: 22 mocked or scripted,
  5 full stack against the real server with R5s's changes as on disk at the time). Duration 128 s, no timeouts.
- `npx tsc --noEmit -p .`: clean.
- `npx vite build`: OK. Main chunk 399.9 kB (gzip 124.2 kB). Only warning: the existing lazy LiveKit `VideoStage` chunk
  (540.7 kB).
- Existing tests changed on purpose (listed above): r4-web B9 and r3-account full-stack receipt/statement numbers (B1),
  r3-legal and fix-round-w-stack link names (B7), buyer.test dispute "Photos (1/6)" (review fix 1).
- No server/** edits; no git commit/push/stash/checkout.

## CROSS-OWNER REQUESTS
1. **Server (B2, data bug): don't drop a joiner that ends a Malayalam chillu.** `server/src/routes/seller.ts` `legalName`
   transforms with `s.replace(/^[\s‌‍]+|[\s‌‍]+$/g, '')`, which also removes the final ZWJ of
   "മേനോന്‍" (NA + VIRAMA + ZWJ = chillu ൻ, what older Malayalam keyboards type; names ending in a chillu are common:
   Arjun, Menon, Rajan). The stored name becomes "മേനോന്" (visible chandrakkala, a different spelling) on receipts and
   statements. Suggested end pattern, which the web now uses (`components/seller/LegalName.tsx` `EDGE_END`):
   `/(?:\s|(?<!\p{M})[‌‍])+$/u` (keep a trailing joiner right after a combining mark; leading joiners can go).
   The web test only uses internal joiners full stack, so nothing is red today; a server test for "അര്‍ജുന്‍ മേനോന്‍"
   round-tripping unchanged would pin it.
2. **Server (B5, FYI, no change needed)**: the web reads `err.data.retryAfterSeconds` (also accepts `retryAfter` /
   `retryAfterMs`, 30 s if missing, capped at 15 min) and matches `message === 'RATE_LIMITED'` or `data.code`. It
   doesn't show `data.error`; its own sentence is "Too many requests. Reconnecting in N s".
3. **Integrator**: none of the round-4 lawyer-review items changed; Privacy now quotes the export and phone-change limits
   from the server.
