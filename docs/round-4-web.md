# Round 4 · R4w (web) report

Owner: R4w. Spec: `docs/round-4.md`. Tests: `web/test/r4-web.test.tsx`. Items are appended as they finish
(sessions restart without warning).

## Progress log

- [x] **B1 (rules from the server)**: `lib/platform.ts` parses `GET /api/platform` `rules` defensively (`parseRules`: only
      whole, non-negative numbers of the 21 contract keys; absent from an older server). `pages/legal/rules.ts` keeps the
      bundled values as `DEFAULT_RULES` (integers) and formats them (`formatRules`, `bpsPercent`, paise as rupees);
      `rulesOf(platform)` / `usePolicyRules()` merge the server's values over the defaults per key. Terms, Refunds,
      Shipping and Seller Terms read from it. The Seller Terms fee example ("₹1,000 lot + ₹79 shipping") was hard-coded
      ("Commission ₹80 … ₹983.52") under a dynamic "at {commission}" heading; it is now worked out with the server's
      rounding (`feeExample`, same as lib/money.ts `settle`). Contact quotes no configurable numbers (only the
      48-hour / one-month grievance commitments, which are legal, not config), so nothing to read there.
      Tests: r4-web "B1: …" (parsing, formatting, fee example, 4 pages with custom rules, older server, failed load).
- [x] **B2 (version parity)**: web exports `POLICIES_UPDATED_AT` (used by FALLBACK_PLATFORM); test asserts web
      `TERMS_VERSION` / `POLICIES_UPDATED_AT` equal `server/src/config.ts`.
- [x] **Review fix: a mangled fragment crashed every policy page** (`pages/legal/LegalPage.tsx:86`, the hash-scroll
      effect). `decodeURIComponent` throws `URIError` on a fragment cut mid-escape (e.g. a WhatsApp-truncated
      `/legal/privacy#%E0%A4`), the effect threw and the route error boundary replaced the policy with "Something went
      wrong". Now ignored. Test: r4-web "review: a mangled link fragment …" (fails on the round-3 file).
- [x] **Review fix: switching statement months on a slow network showed the wrong month** (`pages/seller/Statements.tsx:83`,
      `load`). Every month change started a request and the last one to ANSWER won: pick November, then October while
      November is still loading, and November's late answer replaced October's statement under the "October" picker
      (with the "Provisional" banner, since `current` follows the picker). Now only the latest request may set the page
      (ticket ref). Test: r4-web "review: seller statements › on a slow network …" (fails on the round-3 file).
- [x] **Review fix: this month's "Tax invoice for platform services" looked final** (`pages/seller/Statements.tsx:289`,
      `TaxInvoice`). For the running month it printed an invoice dated the month's last day (a future date) with
      amounts that still change, under the same invoice number the final one will carry, so two different printouts
      could both pass as the tax invoice. Now, for the current month: a dashed "Provisional" block, "Not valid as a tax
      invoice until <month> ends…", and "Date: after the month ends". Past months unchanged. Test: r4-web "… this
      month's tax invoice is marked provisional …".
- [x] **Review fix: the Withdraw sheet named the wrong limit** (`pages/Wallet.tsx:490`, `amountError`). "Can leave now" was
      checked before the per-request maximum, so with ₹3,00,000 withdrawable, typing ₹3,50,000 said "You can withdraw up to
      ₹3,00,000", an amount the server refuses too ("up to ₹1,00,000 at a time"). The binding limit (the smaller one) is
      named now, and the intro adds "At most ₹1,00,000 per request." when the balance is larger. The sheet also reads the
      enforced minimum, per-request maximum and cooling days from `rules` (B1) instead of hard-coded ₹100 / ₹1,00,000 /
      "7 days". Tests: r4-web "review: the Withdraw sheet …" (both fail on the round-3 file).
- [x] **B5 (Me → Delete account)**: `components/AccountData.tsx`. A 403 BANNED from `DELETE /me` (or a suspended account,
      `GET /me` `banned`, before any request) opens "Your account is suspended": suspended accounts can't be deleted from
      the app, how to ask the Grievance Officer for erasure (48 h / one month), a "Contact the Grievance Officer" link to
      `/contact`, and Download my data (still allowed). Every ACCOUNT_BUSY reason now has a fix-it link (`busyFixes`): its
      screen, plus Contact when the server's message says only support can settle it (negative wallet after a
      chargeback, a store that owes Boli), and Contact for a code this app doesn't know. `lib/auth.tsx` `Me` gains
      optional `banned`. Tests: r4-web "B5: …" (3, fail on the round-3 files). Intentional change to an existing test:
      `r3-account.test.tsx` "ACCOUNT_BUSY: a checklist…" expected NO link for an unknown reason; it now expects
      "Contact support" → `/contact` (B5: every reason has a fix-it link).
- [x] **Review fix: Me for a suspended account showed three dead errors** (`pages/Me.tsx:94`). A suspended user keeps a
      restricted session, but `/me/watchlist`, `/me/collection` and `/me/following` answer 403 BANNED, so Me showed
      "Couldn't load saved items / your collection / who you follow", each with a Retry that can never work, and nothing
      said why. Now Me shows "⛔ Your account is suspended" (what still works, link to Contact), doesn't request those
      lists, and each section says "Not available while your account is suspended." (The lists also wait until the
      account is known instead of firing while `me` is still loading.) Tests: r4-web "review: Me for a suspended
      account" (fails on the round-3 file) + the active-account control.
- [x] **B7 (Privacy Policy = server behaviour)**: `pages/legal/Privacy.tsx` "How long we keep it" now lists what deletion
      replaces/deletes (name, handle, phone, saved address; sessions, devices, push subscriptions, follows, saved items,
      max bids, reminders, notifications; the number is freed) and what stays and why: orders, receipts, wallet and payout
      records for 8 years (GST / income-tax), each order keeping its delivery name and address but no longer linked to an
      account, sellers' legal name/PAN/GSTIN/pickup address on their sales records; chat messages, reviews and bid
      records (with each bid's IP and device ID) stay, unlinked from name and phone ("Deleted user"). Found while doing
      this: the round-3 text said orders are "kept in anonymised form, not linked to your name or phone", which is untrue
      (S3b keeps `orders.shipping_address` for the receipts). "Your rights": export up to 3 times a day; the full list of
      deletion blockers; suspended accounts write to the Grievance Officer. The Terms (closing your account) and the
      Delete account sheet say the same. Tests: r4-web "B7: …" (fail on the round-3 files). Intentional change to an
      existing test: `r3-account.test.tsx` matched the old sheet sentence "kept without your name for 8 years".
- [x] **B8 (deprecated statement keys)**: `components/seller/Statements.tsx` `statementTotals` reads only the contract-6
      totals (`orderCount`, `itemsTotalPaise`, `shippingPaise`, `refundedPaise`, `commissionPaise`, `gstPaise`, `tdsPaise`,
      `sellerNetPaise`) plus the two kept extras (`refundedOrdersPaise`, `payoutsPaise`); without totals it sums the
      contract-6 `orders` lines. No more `orders` / `grossPaise` / `netPaise` / `gross` / `summary` / `lines` fallbacks.
      The old-key test in `fix-round-w.test.tsx` ("reads the monthly statement totals the server sends") and its import
      are removed. Tests: r4-web "B8: …" (key handling, line sums, the card rendering a round-4 payload).
- [x] **B9 (masked seller addresses)**: `components/seller/types.ts` adds `MaskedAddress` (`{name, city, state, pincode,
      masked: true}`), `isMaskedAddress` (the server's flag, or defensively any address without line 1), `placeLine` and
      the note "Full address hidden for privacy". Orders & shipping (`pages/seller/Fulfilment.tsx`): "SHIPPED TO name ·
      City, State PIN" + the note, no phone, no Copy address; the copy text and the ship sheet never print a missing part.
      Packing slips (`pages/seller/PackingSlips.tsx`, `?all=1` includes completed orders): name, place, the note, no 📞
      line (and no empty "📞" when a phone is missing). Receipt (`pages/OrderReceipt.tsx`): the seller's copy shows the
      buyer's name and place with the note (server: `buyer.address` = `maskedAddress()`); the buyer's copy is complete.
      Tests: r4-web "B9: …" (fail on the round-3 files: the old card printed "Rohan Iyer · " plus ", Pune…").
- [x] **B4 (receipt links)**: each order card in Orders & shipping links "🧾 Order receipt" to
      `/orders/:id/receipt?from=seller`; admin Orders, Late and Disputes link "🧾 Receipt" (`admin/shared.tsx`
      `ReceiptLink`) with `?from=admin`. The receipt page reads `from`: Back (when opened directly) and the "Receipt not
      found" link go to `/seller/orders` or `/admin`, because `/orders/:id` exists only for the buyer (it 404s for the
      seller and the admin). Links carry an aria-label naming the order. The receipt's "report within 48 hours" now
      quotes `rules.disputeWindowHours`. Tests: r4-web "B4: …" + "the receipt quotes the enforced issue window".
- [x] **B3 (legacy sellers add their legal name)**: new `components/seller/LegalName.tsx`: the shared client rule
      (`cleanLegalName`, `legalNameProblem`, moved out of `seller/Apply.tsx`, which re-exports them) and
      `LegalNameBanner`, shown on the seller dashboard (approved AND suspended: the server's PATCH is on the fulfilment
      router and statements carry the name) only when `GET /seller/me` says `legalName: null` (an older server without
      the key shows nothing). It explains why (buyers, receipts, statements; store name until then; can be added once),
      checks the name client-side, sends `PATCH /seller/me {legalName}` cleaned, then reloads (banner gone). The server's
      validation / CONTACT_INFO message shows in the field (role=alert, linked by aria-describedby); 409
      LEGAL_NAME_LOCKED shows the server's sentence as a toast and reloads (a name is on file); a server without the
      field ("Unknown field: legalName.") gets "Adding your legal name here isn't available yet…". Also: the Apply
      consent line and the dashboard fee note quote GST/TDS from `rules` / `GET /seller/me fees` instead of "18%" /
      "0.1%". Tests: r4-web "B3: …" (5).
- [x] **B6 (admin)**: `pages/admin/Sellers.tsx`: a "Closed" filter (`/admin/sellers?status=closed`, already on the
      server), a "Closed" badge and "Store closed: the seller deleted their account. Sales records are kept."
      `pages/admin/shared.tsx` adds `isDeletedUser` (`deletedAt`, else a `deleted:` phone), `phoneText` (null for the
      placeholder) and `DELETED_USER`. Deleted accounts read "Deleted user" in Sellers (card, sheet title, "account
      deleted" instead of "+91 deleted:…"), Users (no phone, a "Deleted" badge, no Ban/Limit buttons: nothing to act
      on) and Withdrawals. Tests: r4-web "B6: …" (fail on the round-3 files).
- [x] Existing test updated for B3/B8 (intentional): `w3-seller-pages.test.tsx` "views the monthly statement and
      downloads it as CSV" mocked the round-2 keys (`orders`, `grossPaise`, `netPaise`, `lines`); it now mocks the
      contract-6 keys the server sends.
- [x] **Full-stack tests against R4s's server** (r4-web "full stack: …", real server in-process, 6 tests):
      B1 `GET /api/platform` `rules` equal the web's `DEFAULT_RULES` (so the bundled fallback can't drift from the
      server defaults) and a changed enforced value (`disputeWindowHours` 60 on the running config) reaches the
      Refunds page; B3 a legacy seller (seeded `legal_name` NULL): the server's CONTACT_INFO refusal is shown and
      nothing stored, then the cleaned name is saved, the banner goes, and a second PATCH gets 409 LEGAL_NAME_LOCKED;
      B9 an order completed 31 days ago is masked in Orders & shipping and on the seller's receipt (reached through the
      new card link), complete on the buyer's and the admin's receipts; a 2-day-old order stays complete for the seller;
      B5 a banned account sees the suspension on Me and the explanation in Delete account, and the server indeed answers
      403 BANNED; B6 an account really deleted through `DELETE /api/me` shows as "Deleted user" in admin Users with no
      `deleted:` phone.
- [x] **B10 (bundle)**: `App.tsx` lazy-loads every buyer screen except Home and the live room (Log in, Onboarding,
      Search, seller profile, Orders, order detail, Wallet, Me, address, notifications, not-found), and TabLayout has
      its own Suspense so the tab bar stays while a tab's screen loads. Main chunk (`index-*.js`) 465.3 kB → 397.4 kB
      (gzip 141.2 → 123.4 kB, final build). No page module was imported anywhere else, so nothing had to be contorted. Note: the
      eager `format-*.js` chunk (108.9 kB: react-router + react + lib/format/api) is shared and also loads up front; the
      lazy LiveKit `VideoStage` chunk (540.7 kB) still triggers Vite's >500 kB warning, as before.
- [x] **Integrator addition 1, delivery-phone change limit**: `components/AddressForm.tsx` takes `phoneError`; Me →
      Delivery address (`pages/AddressPage.tsx`) and the live room's address step (`components/live/BidReadySheet.tsx`)
      put a 429 from `PATCH /me` ("You can change the delivery phone number 5 times a day…") on the Phone field
      (role=alert, aria-describedby) instead of a toast / generic line. Privacy "Correction" mentions the 5-a-day limit.
- [x] **Integrator addition 2, revoked session over the socket = HTTP 401**: `lib/socket.ts` fires
      `SESSION_CHECK_EVENT` when an ack answers UNAUTHENTICATED while a token is stored (bid, Buy Now, max bid, chat,
      join…) and when the server closes the socket itself (`io server disconnect`: deleted, banned, logged out
      everywhere; a second close within 10 s waits 5 s, since the server also closes sockets that flood it).
      `lib/auth.tsx` answers by asking `/me`: a revoked token gets 401 there, which clears it and signs out (re-handshake
      as a guest: the live room stays open and shows its "Log in to bid" sheet; RequireAuth screens go to
      `/login?next=<here>`); a valid session just re-handshakes (before, a server-closed socket stayed dead until a
      reload).
- [x] **Integrator addition 3, LINKED_ACCOUNT**: the live room shows the server's sentence as is with a "Contact support"
      toast action to `/contact` (`components/live/LiveRoom.tsx` handleError).
      Tests for 1–3: r4-web "addition: …" (5; all fail on the round-3 files): address page and room address step;
      server-closed socket re-checks and re-connects (client-side and network disconnects don't); LINKED_ACCOUNT toast
      + link in a real live room (scripted socket); UNAUTHENTICATED on a bid → session check → token cleared → "Log in
      to bid" in the same room.

## Found and fixed in the review (Part A)
Each with a failing test first (verified by running it against the round-3 file from HEAD):
1. `web/src/pages/legal/LegalPage.tsx:86`: a fragment cut mid-escape (`/legal/privacy#%E0%A4`) made
   `decodeURIComponent` throw in the scroll effect, and the route error boundary replaced the whole policy page.
   Test: r4-web "review: a mangled link fragment …".
2. `web/src/pages/seller/Statements.tsx:83`: switching months on a slow network let the late answer for the month just
   left replace the picked month's statement (with the wrong "Provisional" banner). Test: "… on a slow network …".
3. `web/src/pages/seller/Statements.tsx:289`: the running month's "Tax invoice for platform services" looked final:
   dated the month's (future) last day, amounts still changing, same invoice number as the final one. Now marked
   provisional, "not valid as a tax invoice until <month> ends", no date. Test: "… marked provisional …".
4. `web/src/pages/Wallet.tsx:490`: the Withdraw sheet named the wrong limit (₹3,50,000 typed with ₹3,00,000 withdrawable
   said "up to ₹3,00,000", which the server also refuses: ₹1,00,000 per request); limits/cooling days also hard-coded.
   Test: "review: the Withdraw sheet …" (2).
5. `web/src/pages/Me.tsx:94`: a suspended account's Me showed three "Couldn't load …" errors whose Retry could never work
   (403 BANNED) and never said the account is suspended. Test: "review: Me for a suspended account" (2).
6. `web/src/pages/legal/Privacy.tsx` (retention): claimed orders are kept "in anonymised form, not linked to your name or
   phone", which is untrue (each order keeps its delivery name/address for receipts); rewritten with B7. Test: "B7: …".
7. `web/src/pages/legal/SellerTerms.tsx:110`: the fee example was hard-coded (₹80 / ₹14.40 / ₹1.08 / ₹983.52) under a
   rate that is now dynamic; computed with the server's rounding. Test: "B1: …".

Reviewed with no real bug found (or only nits, see Skipped): `lib/platform.ts` (cache, shared in-flight request,
stale-while-failing), `pages/Contact.tsx`, `pages/OrderReceipt.tsx` (apart from the B4/B9/rules changes),
`components/PrintDoc.tsx`, `components/AccountData.tsx` (apart from B5/B7), `components/toast.tsx`,
`components/ui.tsx` (Field aria-describedby), `components/ConsentLine.tsx`, seller Apply's legal name (rule moved to
`components/seller/LegalName.tsx`, unchanged).

## Skipped (and why)
- Delete-account sheet shows the previous attempt's state for one frame when reopened (state is reset in an effect
  after paint): cosmetic, not observable in tests, no input can be sent in that frame.
- ConsentLine / Apply links open in a new tab without saying so to screen readers: advisory (WCAG G201), not a bug.
- Toasts dropped by de-duplication or the 3-toast cap while paused keep a timer entry: negligible leak.
- Export file name: the web builds `boli-data-<handle>.json` itself (lib/api.ts exposes no headers); the server strips
  a few more characters. Cosmetic.
- Pixel checks at 360px in a real browser: no browser here; layouts follow the existing min-w-0 / wrap patterns.

## Tests and results (web/, final run)
- `npx vitest run`: **27 files, 497/497 passed** (round-3 baseline 453; `r4-web.test.tsx` adds 44: 38 mocked, 6 full
  stack against the real server with R4s's changes). Duration 98 s, no timeouts.
- `npx tsc --noEmit -p .`: clean.
- `npx vite build`: OK. Main chunk 397.4 kB (was 465.3 kB). The only warning is the existing lazy LiveKit
  `VideoStage` chunk (540.7 kB).
- Existing tests changed on purpose (each noted above): `r3-account.test.tsx` (unknown ACCOUNT_BUSY reason now links to
  Contact; Delete sheet retention sentence), `fix-round-w.test.tsx` (old-key statement test removed, B8),
  `w3-seller-pages.test.tsx` (statement card fixture uses contract-6 keys).
- No server/** edits; no git commit/push/stash/checkout.

## CROSS-OWNER REQUESTS
1. **Server (legal name rule)**: `^[\p{L}\p{M}\d .,&'()/-]+$` (server and the web mirror) rejects ZWJ/ZWNJ
   (U+200D/U+200C, category Cf), which Indian-language keyboards insert in Malayalam, Devanagari and other scripts.
   Consider allowing `‌‍`; tell me and I'll mirror it in `components/seller/LegalName.tsx`.
2. **Server (admin users)**: `GET /api/admin/users` and the admin seller list could return `deletedAt`; the web uses it
   when present and otherwise recognises a deleted account by its `deleted:` phone.
3. **Server (socket flood close)**: the web now re-handshakes after any server-side socket close (needed for revoked
   sessions; a repeat within 10 s waits 5 s). If the close after `MAX_RATE_STRIKES` is meant as a longer penalty, the
   server should refuse the re-handshake for that period.
4. **Server (rules)**: Privacy quotes "3 exports a day" and "5 delivery-phone changes a day" as fixed text
   (`EXPORTS_PER_DAY`, `ADDRESS_PHONE_CHANGES_PER_DAY`). If either becomes configurable, add it to `platform.rules`.
5. **Integrator (`docs/launch-checklist.md`)**: the lawyer review should cover the rewritten Privacy retention section
   (orders keep the delivery name/address for 8 years; chat, reviews and bids with IP/device stay unlinked) and the
   Terms' "suspended accounts can't be deleted; write to the Grievance Officer".
