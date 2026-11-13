# Round 3: W3b (web paperwork/account + round-2 leftovers)

Owner: W3b. Spec: docs/round-3.md. Tests: web/test/r3-account.test.tsx.

## Progress log (appended as each item finishes)

- [x] Routes (App.tsx, small Edits): lazy `OrderReceipt` at `/orders/:id/receipt` (buyer RequireAuth group, inside the tab layout)
      and `SellerStatements` at `/seller/statements` (in the `seller="fulfilment"` group, so a suspended seller keeps last month's paperwork).
- [x] `web/src/components/PrintDoc.tsx` (new): DOC_PRINT_CSS (A4, drops tab-layout padding via `:has`), `inr()` (always 2 decimals,
      Indian grouping), `dateIst()`, `addressLines()`, `DocToolbar` (Back / title / Print, `data-noprint`), `PlatformBlock`.
- [x] `web/src/pages/OrderReceipt.tsx` (new): receipt document per contract 5 (platform, sold by with full pickup address + GSTIN,
      billed/shipped to, items table, totals rows incl. refunds/net, "order receipt, not a tax invoice" note, IST dates). 404 → "Receipt not found";
      other errors → ErrorState + retry; malformed body → friendly error. Linked from OrderDetail ("🧾 Order receipt").
- [x] `web/src/pages/seller/Statements.tsx` (new): month picker (last 12 IST months, `?month=` in the URL), statement document per contract 6
      (summary that adds up to the net payout, order table with totals row, provisional banner for the current month, "Tax invoice for
      platform services" block: supplier/recipient/invoice no./date, commission + GST 18%, platform GSTIN only when set; replaced by a
      one-line note when no commission was charged). Linked from the seller Dashboard (approved + suspended views).
- [x] Me (`pages/Me.tsx` + new `components/AccountData.tsx`): "About & legal" card (terms, privacy, refunds, shipping, seller terms,
      prohibited items, contact; `LEGAL_LINKS`), "Your data" card: "Download my data" (GET /me/export as text → saved as
      `boli-data-<handle>.json` via a Blob link; 404 → "isn’t available yet", 429 → server message) and "Delete account"
      (sheet explaining what is removed/kept, type DELETE (case-insensitive) to enable; DELETE /me {confirm:"DELETE"};
      409 ACCOUNT_BUSY → "Finish these first" checklist, each reason with a fix link (orders, wallet, seller orders, dashboard) and
      "Check again"; success → logout, home, toast).
- [x] Wallet (contract 7): `withdrawablePaise / coolingPaise / nextReleaseAt` from GET /wallet are used up front: the sheet pre-fills and caps
      at the withdrawable amount, explains cooling money and when more frees up (IST, `releasePhrase`), and the wallet card shows
      "₹X can be withdrawn now" while money is cooling. Older servers (fields absent) behave as before; the TOPUP_COOLING refusal path is kept.
- [x] Tests: `web/test/r3-account.test.tsx` (mocked fetch via w3-kit) covering receipt, statements, Me legal/export/delete, wallet up front: 20/20 green.
- [x] Leftover "toasts announced twice" (`components/toast.tsx`): two always-present live regions (assertive for errors, polite for the
      rest); the toasts inside have no role, so each is announced once (no `role="alert"` inside a polite region). Errors stack above the others.
      No always-present `role="alert"` was added, so `getByRole('alert')` across the app/tests is unaffected.
- [x] Leftover "action toasts pause on focus or hover" (`components/toast.tsx`): per-toast timer pauses on pointer hover and on focus inside the
      toast (its action button), resumes with the remaining time but at least 2 s (`RESUME_MIN_MS`), for every toast (`toastMs` exported).
- [x] Leftover "field errors linked with aria-describedby" (`components/ui.tsx` `Field`): the hint/error now sits outside the `<label>` with an id,
      and `Input` / `Textarea` / `Select` inside a Field get `aria-describedby` from context (merged with any of their own). The error keeps
      `role="alert"`. Same look (spacing unchanged).
- [x] `test/buyer.test.tsx` (full stack): S3b's GET /wallet now returns `withdrawablePaise`, and the two withdrawal tests used a top-up made
      "now" (cooling, so 0 withdrawable). `makeBuyer(…, { cooled: true })` backdates that top-up 8 days, so the tests withdraw cooled money
      against the real server computation.
- [x] Leftover "reduced-motion alternative for reactions" (`components/live/Reactions.tsx`): `useReducedMotion()` follows
      `prefers-reduced-motion`; when on, nothing floats and a static chip ("🔥 12 · 👏 3", top 3, 99+ cap) counts the room's recent
      reactions (others' batches minus my own, plus my taps) and clears 4 s after the last one (`CHIP_MS`). Visual only (no live region
      reading every batch). Float path unchanged (`floatsForBatch` now uses the shared `othersInBatch`).
- [x] Leftover "seller start-time inputs in IST" (`lib/format.ts` `istInputValue` / `istInputToDate` / `nextIstAt`; `pages/seller/Dashboard.tsx`
      CreateShowSheet, `pages/seller/ShowEditor.tsx`): the datetime-local fields show and take India time on every phone, labelled
      "Start time (IST)"; the new-show default is 9 pm IST tonight (tomorrow if past) and the create sheet's hint reads it back
      ("Starts Today 9:00 pm"). `test/w3-seller-pages.test.tsx` updated: 21:00 now means 15:30Z on any phone (intentional).
- [x] Found-not-fixed "Contact support@boli" (suspended seller card, `pages/seller/Dashboard.tsx`): now the configured support address
      from W3a's `usePlatform()` (mailto with a subject), else a link to `/contact`. Never an invented address.
- [x] Dashboard statement card (`components/seller/Statements.tsx`): reads the round-3 totals keys first (`orderCount`, items+shipping−refunds,
      `sellerNetPaise`) so S3a can drop the deprecated keys; its month default is the IST month; copy points to the printable statement.
      Statement document labels take `rates` (GST/TDS bps) from the server when sent (`ratesOf`), else 18% / 0.1%.
- [x] Me "About & legal" now uses W3a's shared `LEGAL_LINKS` (lib/platform) for the list and labels, with icons per path.
- [x] Found while testing against the real app routes: signing out from Me (Log out, Log out of all devices, and now Delete account) called
      `logout()` before `nav('/')`. React Router 7 navigates in a transition, so the logged-in-only `/me` route re-rendered without a user
      first and `RequireAuth` sent people to `/login?next=/me` instead of home. `pages/Me.tsx` `leaveSignedOut()` now navigates home and drops the
      session when Me unmounts (the route change has committed by then), with a 1.5 s fallback. (`flushSync` on navigate is a no-op here:
      the app imports `RouterProvider` from `react-router`, not `react-router/dom`.) `test/fix-round-w.test.tsx` log-out-all test now waits
      for the token to clear.
- [x] Full-stack tests (same file, real server in-process via `test/stack.ts`): receipt as the buyer (seller details, totals, no phone numbers)
      and as an unrelated user (not found); this month's statement with a released order, masked PAN and the tax invoice block; Download my
      data saves the real export; Delete account refused with WALLET_BALANCE (fix link) then succeeds for an empty account and the old token
      gets 401; the wallet sheet explains a fresh top-up's cooling from the real computation.

- [x] Integrator follow-ups: the statement prints "GST @ 18%" / "TDS @ 0.1%" from the server's `rates` (fallback 18% / 0.1% only when
      absent); the future-month 400 ("Statements are available up to the current month") shows in the page's error state (the picker
      itself only offers the last 12 IST months).
- [x] `web/public/sw.js`: `show_starting` added to `IN_APP_KINDS` (S3b's 15-minute reminder now writes the in-app row and its live
      `notify` toast, so a focused Boli tab no longer also gets the OS notification); the header comment lists `kind` in the payload.
      `test/r2-units.test.ts` sw test updated (intentional: only outbid still shows while focused).

## Skipped / not done (why)
- **Bundle size** (round-2 found-not-fixed): not in this round's scope; the two new paperwork pages are lazy chunks, so the main chunk does not grow.
- **Receipt links on the seller's Orders & shipping page** (`pages/seller/Fulfilment.tsx`): the receipt endpoint allows the order's seller, but
  Fulfilment.tsx is not in W3b's file list, so no link was added there (see cross-owner request 3).
- **Reading the export's file name from `Content-Disposition`**: `lib/api.ts` does not expose response headers; the web builds the same
  `boli-data-<handle>.json` name the contract specifies.
- **Raw `<input>`s inside `Field`** get no `aria-describedby` (only the `Input` / `Textarea` / `Select` components read the context); every
  Field in the app uses those components today.

## CROSS-OWNER REQUESTS
1. **S3a** (`routes/seller.ts` statements): the web is off the deprecated keys for everything it needs. The new page reads only the
   contract 6 fields + `rates`; the dashboard card (`components/seller/Statements.tsx`) reads `orderCount`, `itemsTotalPaise`,
   `shippingPaise`, `refundedPaise`, `commissionPaise`, `gstPaise`, `tdsPaise`, `sellerNetPaise` first. Safe to drop next round:
   `totals.orders / itemsPaise / grossPaise / netPaise`, `lines`, `from`, `to`. Two optional card rows still read deprecated extras and simply
   disappear when they go: "Paid out this month" (`totals.payoutsPaise`) and fully refunded orders added to "Refunded"
   (`totals.refundedOrdersPaise`); keep those two if you want the rows. The card's CSV download (`?format=csv`) is still used.
   (`test/fix-round-w.test.tsx` still exercises the old-key fallback parsing; it can go with the keys.)
2. **S3a/S3b**: the unknown-endpoint 404 and a real "not found" share the same status, so the receipt page shows "Receipt not found" if the
   endpoint were ever missing; fine as long as both sides ship together (they do now).
3. **Integrator / next web owner**: link each order on `pages/seller/Fulfilment.tsx` to `/orders/:id/receipt` (the seller is allowed to open it),
   and consider the same from the admin order views.
4. **W3a**: Me's "About & legal" list uses your `LEGAL_LINKS` (`lib/platform.ts`) for paths and labels; the suspended-seller card uses
   `usePlatform().platform.supportEmail`. Keep those exports stable.

## Tests and results (web/, 2026-11-13)
- `web/test/r3-account.test.tsx` (new, about 36 tests): mocked-fetch tests for the receipt, statements, Me legal/export/delete, wallet up front,
  toasts (one live region each; pause on hover/focus), Field `aria-describedby`, reduced-motion chip, IST start times, the suspended-seller
  support contact and the dashboard card on the new keys, plus a full-stack block against the real server (receipt, statement, export,
  delete + 401 afterwards, cooling wallet). Green, together with `fix-round-w.test.tsx` (54/54).
- Existing tests changed on purpose: `buyer.test.tsx` (withdraw cooled money: `makeBuyer(…, { cooled: true })`), `w3-seller-pages.test.tsx`
  (start time is IST), `fix-round-w.test.tsx` (log out of all devices waits for the token to clear), `r2-units.test.ts` (sw: show_starting is in-app now).
- Full suite `npx vitest run`: **449/453 passed, 26 files**. The 4 failures are all in `test/app.test.tsx` (full stack, default 1 s `findBy`
  waits) and happened while the other owners' suites were running in parallel. Alone, `app.test.tsx` + `r2-units.test.ts` pass 21/21.
  An earlier full run under heavier load also timed out in `live-room` / `x3-live-room` / `buyer` saved-items; each passes alone
  except one, `live-room` "an under-18 profile confirms 18+…": with a longer wait (temporary copy, since deleted) it passes too. It waits
  1 s for PATCH /me + refresh + a socket bid refusal. So these are load-sensitive tests, not regressions. My code doesn't touch that path.
- `npx tsc --noEmit -p .`: clean.
- `npx vite build`: OK. Main chunk 460 kB (139.5 kB gzip); the receipt and statement pages are their own lazy chunks. Only warning, as before:
  the lazy LiveKit `VideoStage` chunk (541 kB).
- No server/** edits; no git commit/push/stash/checkout.
