# Round 4: round-3 leftovers + fresh-eyes review of round-3 code

Baseline: HEAD 5728795 (round 3). Server 273 tests (2 Postgres-only skips), web 453, typecheck and build green.
Background: `docs/round-3.md` (spec) and `docs/round-3-{s3a,s3b,w3a,w3b}.md` (reports, incl. "not fixed" lists).

## Part A: fresh-eyes review (most important)
Round 3 added a lot of code in one go. Each owner reviews the round-3 code on their side that THEY DID NOT WRITE.
Read it as a hostile tester: what breaks on edge cases, concurrency, bad input, old data, real Postgres, IST
boundaries, a slow network, a 360px phone, a screen reader? Fix real bugs, with a failing test first. Skip style
nits.
- **Server:**
  - `services/account.ts` (deletion and its checks)
  - `GET /api/me/export`
  - `GET /api/orders/:id/receipt` and `GET /api/seller/statements`
  - `config.ts` platform checks
  - `lib/validation.ts` (zod error map)
  - the reminder job's in-app notifications
  - migration 005
- **Web:**
  - `pages/legal/**`, `pages/Contact.tsx`, `lib/platform.ts`
  - `pages/OrderReceipt.tsx`, `pages/seller/Statements.tsx`, `components/PrintDoc.tsx`
  - `components/AccountData.tsx` and `pages/Me.tsx`
  - the Withdraw sheet in `pages/Wallet.tsx`
  - `components/toast.tsx`, `components/ui.tsx` (aria-describedby)
  - `ConsentLine`
  - seller Apply's legal name

## Part B: leftovers

### Server (R4s)
1. **`GET /api/platform` adds `rules`.** These are the EFFECTIVE values after env overrides, read from config
   and the same constants the code enforces:
   ```
   rules: { disputeWindowHours, shipWithinHours, autoRefundAfterHours, autoDeliverDays, topupCoolingDays,
            minWithdrawalPaise, maxWithdrawalPaise, antiSnipeSeconds, defaultBidLimitPaise, trustedBidLimitPaise,
            trustedAfterOrders, trustedOrderMinPaise, standardCommissionBps, gstOnCommissionBps, tdsBps,
            maxCommissionBps, strikesToSuspend, strikeWindowDays, maxShippingFeePaise, maxEvidencePhotos,
            bankChangeHoldHours }
   ```
   All values are integers. If some value isn't a single constant in the code today, make it one, so the
   policy and the enforcement can't drift apart.
2. **Legacy sellers add their legal name.** `PATCH /api/seller/me` accepts `{ legalName }` (same rules as
   apply) only while `legal_name` is NULL. Otherwise it returns 409 `LEGAL_NAME_LOCKED` "Your legal name is
   on file. Contact support to change it." The change is audited.
3. **Statements:** drop the deprecated round-2 keys (`totals.orders`, `itemsPaise`, `grossPaise`,
   `netPaise`, `lines`, `from`, `to`). KEEP `totals.payoutsPaise` and `totals.refundedOrdersPaise`, which the
   dashboard uses. The CSV stays.
4. **LINKED_ACCOUNT oracle.** The engine's LINKED_ACCOUNT error compares the bidder's phones with the
   seller's. The bidder's ADDRESS phone is unverified (no OTP), so by editing it and bidding, anyone can test
   whether a number belongs to a seller. Fix:
   - the refusal message must not reveal which number matched or that a phone matched at all ("You can't bid
     in this show. Contact support if you think this is a mistake.");
   - repeated LINKED_ACCOUNT refusals (3 in 24 h per user) alert admins once;
   - rate-limit address-phone changes (e.g. 5 per day).
5. **Data minimisation for sellers.** In every seller-facing order payload (orders list, order detail,
   packing slips, receipt when the viewer is the seller), `shippingAddress` becomes
   `{ name, city, state, pincode, masked: true }` with no line1, line2 or phone when either:
   - the order was refunded before it shipped, or
   - it completed (escrow released) more than 30 days ago.

   The buyer and admins always see the full address.
6. **Socket identity after deletion, ban or logout-all.** A socket whose auth lookup ran just before the
   change keeps the old identity. Close the race: re-validate after the socket is registered (double-check
   token_version / banned / deleted_at), and refuse privileged events (bid, buy, chat, reaction) from a socket
   whose user is no longer valid. Test the race.
7. **Order 404 for strangers.** `GET /api/orders/:id` returns 404, not 403, for someone else's order (same
   as the receipt). Check every other id route for the same 403-vs-404 leak and make strangers get 404.
8. **Keep these as accepted risks** (record them in your report; don't build): upload ownership tracking, and
   receipts for pre-round-3 orders falling back to the buyer's current address.

### Web (R4w)
1. Legal pages and the Contact page read their numbers from `usePlatform().platform.rules` when present.
   They fall back to `pages/legal/rules.ts` otherwise; keep the file as the fallback and format paise/bps
   there.
2. A parity test: web `TERMS_VERSION` and `POLICIES_UPDATED_AT` equal the server's exports
   (`server/src/config.ts`; web tests already import server code).
3. Seller dashboard: a banner for sellers whose `legalName` is null, with an inline form that calls
   `PATCH /api/seller/me {legalName}`. Show the server's validation and LEGAL_NAME_LOCKED messages.
4. Receipt links from `pages/seller/Fulfilment.tsx` (each order) and from the admin order views.
5. Me → Delete account:
   - a 403 BANNED explains that suspended accounts can't be deleted and links to `/contact` (grievance
     officer);
   - make sure every ACCOUNT_BUSY reason has a fix-it link.
6. Admin:
   - a `closed` seller status (filter + badge);
   - deleted users shown as "Deleted user", with the raw `deleted:<id>` phone never shown as a phone number.
7. Privacy Policy text must match server behaviour (see `docs/round-3-s3b.md`):
   - what is kept after deletion and why: orders, ledger and receipts for 8 years for tax; chat messages,
     reviews and bid records with IP/device stay but are no longer linked to a name or phone;
   - the export limit (3 per day);
   - suspended accounts can't be self-deleted (contact the grievance officer).
8. Remove the deprecated statement-key fallback (and its test in `fix-round-w.test.tsx`) now that the
   server drops those keys.
9. Seller order views handle the masked address from server item 5: show "Full address hidden for privacy"
   and never crash on missing line1 or phone. This covers Fulfilment, PackingSlips and the receipt.
10. If cheap: get the main chunk (460 kB) under 400 kB by lazy-loading more routes. Measure it; don't
    contort the code.

## Ground rules
Same as before (`docs/fix-round-1.md`, `docs/round-3.md`):
- Own your side (server/** or web/**). The shared contract is items B1, B2, B3 and B5 above.
- A test for every fix.
- No ctx.db inside a db.tx callback; notifications after COMMIT; integer paise; SQL that runs on both
  PGlite and Postgres 16 (CI runs both).
- No git commit/push/stash/checkout.
- Write fixes to disk as you go, and append each finished item to `docs/round-4-<owner>.md` immediately.
- Final message = the report: done, found and fixed in review, skipped (why), tests and results, CROSS-OWNER
  REQUESTS.
