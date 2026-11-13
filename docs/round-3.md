# Round 3: launch completeness (legal, paperwork, data rights) + review leftovers

Baseline: HEAD 16b3780 (round 2). Server 235 tests (2 Postgres-only skips), web 369, typecheck and build green.
Read `docs/review-round-2-server.md` and `docs/review-round-2-web.md` first; their "not fixed" and
CROSS-OWNER items are part of this round.

## Why
A professional Indian marketplace needs more than a working auction:
- **Razorpay KYC** will only go live with a website that has Terms, Privacy, Refund & Cancellation,
  Shipping & Delivery and Contact Us pages.
- **Consumer Protection (E-Commerce) Rules 2020** require the marketplace to show:
  - a grievance officer (name, contact) and the platform's legal name and address;
  - for each seller: legal name, geographic address and GSTIN;
  - the return and refund policy.
- **DPDP Act 2023** requires a privacy notice, recorded consent, and erasure on request.
- Sellers need monthly statements (commission + 18% GST on it + 0.1% TDS under s.194-O) for their books.
  Buyers need a receipt per order.

## Decisions (integrator)
- **Platform info** comes from env, never hard-coded. Dev defaults are clearly unconfigured:
  - company legal name "Boli Marketplace"
  - address "Registered address not configured"
  - support email "support@boli.example"

  In production, `COMPANY_LEGAL_NAME`, `COMPANY_ADDRESS`, `SUPPORT_EMAIL`, `GRIEVANCE_OFFICER_NAME` and
  `GRIEVANCE_OFFICER_EMAIL` are required: config problems refuse to boot. Update
  `.github/workflows/ci.yml` (the production migrate step) and `.env.example` so CI keeps passing.
- **Seller details shown to buyers:** legal name (falls back to store name for legacy sellers), GSTIN if
  any, and city, state and pincode from the pickup address. The full pickup address appears only on the
  order receipt; phone numbers never appear.
- **Buyer paperwork** is an "Order receipt", not a tax invoice. We don't have per-item HSN codes or rates.
  Prices are GST-inclusive, and a GST-registered seller issues their own tax invoice with the parcel; the
  receipt says this.
- **Seller paperwork** is a "Monthly statement" listing orders whose escrow was released in that IST
  month. It contains a "Tax invoice for platform services" block: commission + 18% GST, platform GSTIN from
  `COMPANY_GSTIN` (omitted when unset).
- **Account deletion** anonymises the user and keeps the orders, ledger and audit rows (tax law requires 8
  years of retention). It is refused while money or orders are open.
- **Consent:** OTP verify records `terms_accepted_at` + `terms_version` when the client sends
  `acceptedTermsVersion`. The current version is the string `"2026-11-13"`.

## Schema (S3a owns `server/src/db/migrations/005_round_3.sql`, mirrored in schema.sql)
- `users.deleted_at TIMESTAMPTZ`, `users.terms_accepted_at TIMESTAMPTZ`, `users.terms_version TEXT`
- `sellers.legal_name TEXT` (nullable for existing rows; required by the apply API for new applications)
- sellers.status may also be `'closed'` (the seller's account was deleted; hidden like suspended)
- `show_reminder_notified` is not needed: reuse `show_push_sent` (see S3b)

## API contracts (both sides build against these)
Errors keep the existing shape `{ code, error: message, ...extra }`.

1. `GET /api/platform` (public, cacheable 5 min):
   ```
   { companyLegalName, companyAddress, cin: string|null, gstin: string|null,
     supportEmail, supportPhone: string|null,
     grievanceOfficer: { name, email, phone: string|null },
     termsVersion: "2026-11-13", policiesUpdatedAt: "2026-11-13" }
   ```
   Env vars: `COMPANY_LEGAL_NAME`, `COMPANY_ADDRESS`, `COMPANY_CIN`, `COMPANY_GSTIN`, `SUPPORT_EMAIL`,
   `SUPPORT_PHONE`, `GRIEVANCE_OFFICER_NAME`, `GRIEVANCE_OFFICER_EMAIL`, `GRIEVANCE_OFFICER_PHONE`.
2. `GET /api/sellers/:id` adds:
   ```
   business: { legalName, gstin: string|null, city, state, pincode }
   ```
3. `POST /api/seller/apply` accepts `legalName` (2–120 chars, required) and
   `acceptedSellerTermsVersion: "2026-11-13"` (required). `GET /api/seller/me` and the admin seller list
   include `legalName`.
4. `POST /api/auth/otp/verify` accepts optional `acceptedTermsVersion`. `GET /api/me` adds
   `termsAcceptedAt` and `termsVersion`.
5. `GET /api/orders/:id/receipt`. Allowed for the buyer, the order's seller, or an admin; anyone else gets
   404.
   ```
   { orderId, receiptNumber: "BOLI-R-<first 8 of order id upper>", issuedAt (paid_at ISO), status,
     platform: { companyLegalName, companyAddress, gstin|null },
     seller: { legalName, storeName, gstin|null, address: { line1, line2?, city, state, pincode } },
     buyer: { name, address: { line1, line2?, city, state, pincode } },
     items: [{ title, pricePaise, kind: 'auction'|'buy_now' }],
     itemsTotalPaise, shippingPaise, totalPaise, refundedPaise, paidVia: 'wallet' }
   ```
   No phone numbers anywhere in it.
6. `GET /api/seller/statements?month=YYYY-MM` (seller only; month ≤ the current IST month; 400 VALIDATION
   otherwise):
   ```
   { month, statementNumber: "BOLI-S-<YYYYMM>-<first 6 of seller id upper>",
     seller: { legalName, storeName, gstin|null, panMasked: "ABCDE****F" },
     platform: { companyLegalName, companyAddress, gstin|null },
     orders: [{ orderId, completedAt, itemsTotalPaise, shippingPaise, refundedPaise, commissionPaise,
                gstPaise, tdsPaise, sellerNetPaise }],
     totals: { itemsTotalPaise, shippingPaise, refundedPaise, commissionPaise, gstPaise, tdsPaise,
               sellerNetPaise, orderCount } }
   ```
7. `GET /api/wallet` adds `withdrawablePaise`, `coolingPaise` and `nextReleaseAt` (ISO or null), from the
   existing wallet-service computation.
8. `GET /api/me/export` (auth; 3 per day per user): a JSON attachment (`Content-Disposition: attachment;
   filename="boli-data-<handle>.json"`) containing:
   - profile and address
   - orders as buyer (items, statuses)
   - bids
   - wallet history
   - notifications from the last 90 days
   - reports filed
   - follows
   - push subscriptions (endpoint host only)

   No other users' personal data.
9. `DELETE /api/me` with body `{ confirm: "DELETE" }`:
   - **Success:** 200 `{ deleted: true }`.
   - **Refused:** 409 `{ code: 'ACCOUNT_BUSY', error, reasons: [{ code, message }] }`, where code is one of
     OPEN_ORDERS | ACTIVE_BIDS | WALLET_BALANCE | PENDING_WITHDRAWAL | OPEN_DISPUTES |
     SELLER_OPEN_ORDERS | SELLER_UNSETTLED | LIVE_SHOW.
   - **The anonymisation itself:**
     - phone becomes `deleted:<id>`, which frees the number for a new signup
     - handle becomes `deleted_<first 8 of id>`, name becomes 'Deleted user'
     - address cleared, `deleted_at` set
     - all sessions/JWTs invalidated, sockets disconnected
     - push_subscriptions, user_devices, follows, watchlist, auto_bids and reminders deleted
     - if a seller: status 'closed', scheduled shows cancelled
     - audited
   - **Afterwards:** a deleted user's token gets 401.
10. The 15-minute "show starts soon" reminder also writes an in-app notification (kind `show_starting`)
    once per (show, user), even for people without push.
11. Push payloads keep `kind` (sw.js relies on it).

## Owners (Edit, never full-file Write, on files another owner may touch; new tests go in NEW files)
- **S3a (server legal/paperwork):** `config.ts` (platform env + production checks), `routes/public.ts`,
  `routes/seller.ts` (apply, statements), `routes/orders.ts` (receipt), `routes/auth.ts`
  (acceptedTermsVersion), `routes/admin.ts` (legalName in seller list), migration 005 + schema.sql,
  `.env.example`, `.github/workflows/ci.yml`. Tests: `server/test/r3-legal.test.ts`.
  Contracts 1–6 and 11.
- **S3b (server account/wallet + review leftovers):** `routes/me.ts` (export, delete), new
  `services/account.ts`, `routes/wallet.ts`, `services/jobs.ts` (contract 10), `lib/auth.ts` (deleted users
  → 401), `realtime/socket.ts` (disconnect on delete), `server/src/lib/**` (a central zod error map so
  `.min()`/`.max()`/`.regex()` give plain sentences). Then continue the round-2 server hunt where it
  stopped: an authz/IDOR sweep of every route and a PII-leak sweep of every response. Tests:
  `server/test/r3-account.test.ts`. Contracts 7–10.
- **W3a (web legal):**
  - `App.tsx`: add the public routes `/legal/terms`, `/legal/privacy`, `/legal/refunds`,
    `/legal/shipping`, `/legal/seller-terms`, `/legal/prohibited-items` and `/contact`. Edit only.
  - new `pages/legal/**`, `pages/Contact.tsx`, new `lib/platform.ts` (`usePlatform()`, cached)
  - `pages/Login.tsx`: consent line + `acceptedTermsVersion`
  - `pages/SellerProfile.tsx`: business block
  - `pages/seller/Apply.tsx`: legal name + seller-terms checkbox
  - `pages/Home.tsx`: a small footer with the legal links
  - `pages/admin/Sellers.tsx`
  - Tests: `web/test/r3-legal.test.tsx`
- **W3b (web paperwork/account + round-2 leftovers):**
  - `App.tsx`: add the authed routes `/orders/:id/receipt` and `/seller/statements`. Edit only.
  - new `pages/OrderReceipt.tsx` and `pages/seller/Statements.tsx`, both with print CSS
  - `pages/OrderDetail.tsx` (link to the receipt) and `pages/seller/Dashboard.tsx` (link to statements)
  - `pages/Me.tsx`: an "About & legal" link list to the W3a routes, "Download my data" and "Delete
    account"
  - `pages/Wallet.tsx` (contract 7)
  - The round-2 web leftovers:
    - toasts announced twice
    - action toasts pause on focus or hover
    - field errors linked with aria-describedby (`components/ui.tsx`)
    - a reduced-motion alternative for reactions (a static count chip)
    - seller start-time inputs in IST
  - Tests: `web/test/r3-account.test.tsx`

## Legal page content (W3a)
Write real, specific policy text for an Indian live-auction marketplace (Cards & Cars: diecast and
trading cards), not lorem ipsum. Interpolate the platform info from `/api/platform`. Show "Last updated"
from `policiesUpdatedAt`. Cover:
- **Terms:** an intermediary marketplace under the IT Act; binding bids; the wallet-hold model;
  exposure-based bid limits; 18+; prohibited conduct (shill bidding, off-platform deals); suspension;
  governing law India.
- **Privacy:** what we collect (phone, address, device id, IP, bids, chat); purposes; sharing (sellers get
  the shipping address; payment gateway; courier); retention (orders 8 years for tax); DPDP rights (access
  = Download my data, erasure = Delete account, grievance); cookies/localStorage; push.
- **Refunds:** the 48-hour issue window after delivery; disputes; refunds to the wallet; the 7-day
  withdrawal cooling of top-ups; auction wins are final except for not-as-described or not-received.
- **Shipping:** ships within the seller's SLA; shipping charged once per show bundle; tracking; auto-deliver
  rules.
- **Seller terms:** commission, GST on commission, TDS 194-O, payouts after escrow release, strikes and
  suspension, counterfeit ban.
- **Prohibited items:** counterfeits/reproductions sold as originals, stolen goods, weapons, etc.
- **Contact:** support email/phone and the grievance officer (acknowledge within 48 hours, resolve within 1
  month per the rules).

The policies must be reviewed by a lawyer before launch. That goes in `docs/launch-checklist.md`
(integrator), not in the UI.

## Ground rules
Same as `docs/fix-round-1.md`:
- Integer paise; guarded state changes.
- No ctx.db inside a db.tx callback; notifications after COMMIT.
- A test for everything.
- PATH prefix `/Users/rajakumar/.nvm/versions/node/v22.23.1/bin`; no port binding (in-process harnesses).
- No git commit/push/stash/checkout; the integrator commits.
- Write fixes to disk as you go and append each finished item to your report file
  (`docs/round-3-<owner>.md`) immediately: sessions here restart without warning.
- Final message = the report: done, skipped (why), tests and results, CROSS-OWNER REQUESTS.
