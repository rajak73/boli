# Round 3: S3a (server legal / paperwork)

Owner: config.ts (platform env + production checks), routes/public.ts, routes/seller.ts (apply, statements),
routes/orders.ts (receipt), routes/auth.ts (acceptedTermsVersion), routes/admin.ts (legalName in seller list),
migration 005 + schema.sql, .env.example, .github/workflows/ci.yml. Contracts 1-6 and 11.
Tests: server/test/r3-legal.test.ts. Items are appended as they are finished (protection against session restarts).

## Done

### 1. Migration 005_round_3.sql (+ schema.sql mirror)
- File: server/src/db/migrations/005_round_3.sql, appended verbatim to server/src/db/schema.sql (header updated).
- users: `terms_accepted_at TIMESTAMPTZ`, `terms_version TEXT`, `deleted_at TIMESTAMPTZ` (S3b's account deletion).
- sellers: `legal_name TEXT` (nullable for legacy rows), plus `seller_terms_version TEXT` and
  `seller_terms_accepted_at TIMESTAMPTZ` (records the `acceptedSellerTermsVersion` that contract 3 requires; not in
  the spec's list, added so the consent the API demands is actually kept). Status `'closed'` is documented (no CHECK
  constraint on sellers.status, so no DDL).
- Index `orders_seller_completed_idx ON orders (seller_id, completed_at) WHERE status = 'completed'` for statements.
- Idempotent (ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS), plain SQL valid on PGlite and Postgres 16.
- Checked: `npm run migrate` in production mode applies 001..005 on a fresh PGlite.

### 2. Platform config + production checks, .env.example, CI
- File: server/src/config.ts. New exports `TERMS_VERSION = '2026-11-13'`, `POLICIES_UPDATED_AT = '2026-11-13'`,
  `PlatformInfo`, `DEV_PLATFORM`, `GSTIN_RE`; `AppConfig.platform` built from COMPANY_LEGAL_NAME, COMPANY_ADDRESS,
  COMPANY_CIN, COMPANY_GSTIN, SUPPORT_EMAIL, SUPPORT_PHONE, GRIEVANCE_OFFICER_NAME, GRIEVANCE_OFFICER_EMAIL,
  GRIEVANCE_OFFICER_PHONE.
- Dev defaults: "Boli Marketplace", "Registered address not configured", "support@boli.example"; grievance officer
  "Grievance Officer (not configured)" with the support email.
- Any mode: a value that is set must be valid (emails, 15-char GSTIN, CIN or LLPIN, phone numbers, length caps).
- Production: the five required variables must be set (one message each), and placeholders are refused
  ("not configured" address/officer, example/test/invalid/localhost email domains), all in the existing
  ConfigError list. describeConfig prints an "Operator" line.
- .env.example: new "the operator (required in production)" section. .github/workflows/ci.yml: the production
  migrate step sets the five variables. Verified locally: without them `npm run migrate` (NODE_ENV=production)
  refuses with the five messages; with them it applies all migrations.
- server/test/security.test.ts: the shared `prod` env fixture gained the five variables (small Edit; intentional
  behaviour change, otherwise its "complete production config" tests fail).

### 3. Contracts 1-6 implemented (tests in item 4)
- **1. GET /api/platform** (routes/public.ts): exactly the contract shape from config.platform + TERMS_VERSION /
  POLICIES_UPDATED_AT, `Cache-Control: public, max-age=300`, no auth.
- **2. GET /api/sellers/:id** (routes/public.ts) adds `business: { legalName, gstin, city, state, pincode }`.
  legalName falls back to the store name for legacy sellers; city/state/pincode come from pickup_address via `->>`;
  the street, contact name and phone are never selected. Closed sellers are already hidden (VISIBLE_SELLER needs
  status 'approved').
- **3. POST /api/seller/apply** (routes/seller.ts) requires `legalName` (trimmed, whitespace collapsed, 2-120 chars,
  letters/digits/space . , & ' ( ) / -, and no contact info since it is public) and
  `acceptedSellerTermsVersion` === "2026-11-13" (missing: "Accept the Seller Terms to apply"; another value: "The
  Seller Terms were updated: reload..."). Stores legal_name, seller_terms_version, seller_terms_accepted_at (also on
  a re-application after rejection). The GSTIN regex now comes from config's GSTIN_RE (same pattern).
  `GET /api/seller/me` and `GET /api/admin/sellers` include `legalName` (stored value: null for sellers who applied
  before round 3); the admin list also has `sellerTermsVersion` / `sellerTermsAcceptedAt` and accepts
  `?status=closed`.
- **4. POST /api/auth/otp/verify** (routes/auth.ts) takes optional `acceptedTermsVersion`; null/absent = nothing
  recorded; anything other than the current version is a 400 VALIDATION, checked before the OTP is touched (no
  attempt burnt). Recorded inside the login transaction; signing in again with the same version keeps the first
  acceptance time. `GET /api/me` adds `termsAcceptedAt` / `termsVersion` (one-line Edit of loadMe's SELECT in
  S3b's routes/me.ts).
- **5. GET /api/orders/:id/receipt** (routes/orders.ts): buyer, the order's seller or an admin (banned users keep
  access, like their other order views); everyone else, and unknown ids, 404. Contract shape; addresses are reduced
  to line1, line2 (only when non-empty), city, state, pincode, so the stored contact phone never leaks. The buyer's
  name/address are the order's shipping snapshot (profile address only for rows without one).
- **6. GET /api/seller/statements** (routes/seller.ts, rewritten): contract shape (`month`, `statementNumber`,
  `seller` with `panMasked` "ABCDE****F", `platform`, `orders`, `totals`) plus `rates { gstOnCommissionBps,
  tdsBps }` for the invoice block. Orders = status 'completed' with completed_at inside the IST month, bounds built
  with `$2::date::timestamp AT TIME ZONE 'Asia/Kolkata'` (index-friendly, same on PGlite and Postgres). A month
  after the current IST month is 400 VALIDATION. The CSV download is unchanged. The round-2 keys (`lines`,
  `from`, `to`, `payouts`, totals.orders/itemsPaise/grossPaise/netPaise/payoutsPaise/refundedOrders*) are still
  returned, marked deprecated, because web/src/components/seller/Statements.tsx and its tests read them.
- Existing tests updated for the intentional apply change: api-admin.test.ts and api.test.ts apply calls now send
  `legalName` + `acceptedSellerTermsVersion` (one-line Edits).

### 4. Tests: server/test/r3-legal.test.ts (17 tests, PGlite green)
- Migration 005: columns + index exist, legacy rows get NULLs, re-running the file is harmless, mirrored in
  schema.sql.
- Config: dev defaults; every variable read (CIN upper-cased, LLPIN accepted); production refuses each of the five
  when unset or blank (one message each, unset NODE_ENV included); placeholders and example domains refused, real
  look-alike domains accepted; format checks in any mode; boot summary line.
- Contract 1: exact body, Cache-Control, dev defaults through the same route.
- Contract 2: business block for a GST-registered seller and a legacy seller; no pickup phone, account phone,
  street, PAN or raw column names in the response; a closed seller is a 404.
- Contract 3: missing / short / long / bad-character legal name, missing / stale / non-string terms version, phone
  number inside the legal name (all 400, nothing stored); success trims and records legal name + terms version +
  time; seller/me and admin list show it; re-application after rejection replaces it; admin `?status=closed`.
- Contract 4: no field = nothing recorded; stale version 400 without burning an OTP attempt and the same code then
  works; recorded on first acceptance; same version again keeps the original time; null = not sent; existing
  account accepting later gets recorded; /api/me shows both fields.
- Contract 5: exact receipt for buyer, seller and admin (two items, partial refund, line2 present); no phone
  number anywhere (not even the word); stranger, other seller and unknown id get the same 404; no token 401;
  legacy seller fallback, empty line2 omitted, fully refunded order, platform GSTIN null; old order without a
  shipping snapshot uses the profile address; an end-to-end auction win's receipt.
- Contract 6: IST month boundaries (28 Feb 18:30 UTC and 31 Mar 18:29:59 UTC are March; one second either side
  is not), open orders and other sellers' orders excluded, per-line fee numbers checked by hand (8% of items left
  after refunds, 18% GST, 0.1% TDS), totals, statementNumber, panMasked, platform block, rates; current month OK
  and default; next month / 2099-01 / malformed are 400 VALIDATION; non-seller 403; round-2 fields and the CSV
  unchanged.
- Contract 11: buildPayload keeps kind for show_live, won, shipped, outbid and show_starting; the real reminder
  job (runJobsOnce with a fake push transport) delivers `kind: 'show_starting'` with the show's url and tag.

### 5. Round-2 leftovers that land on S3a
- web review CROSS-OWNER 1 ("keep `kind` in push payloads") = contract 11: already true in buildPayload; now
  pinned by tests through pushForNotification/pushForOutbid and the real reminder job.
- web review CROSS-OWNER 4 ("a support contact in config / a public endpoint") = contract 1: SUPPORT_EMAIL etc. in
  config, served by GET /api/platform (W3a's `usePlatform()`; the suspended-seller card can use `supportEmail`).
- The server review (docs/review-round-2-server.md) has no "not fixed" or cross-owner items.

## Skipped / not done (why)
- **No way for a legacy seller to add a legal name.** Approved sellers from before round 3 keep `legal_name` NULL
  (buyers see the store name as the fallback). An endpoint such as `PATCH /api/seller/me { legalName }` (only while
  NULL, changes afterwards via support) would be a few lines in seller.ts, but no web owner has UI for it this round,
  so I did not add dead API. Recommend for round 4 (or an admin edit).
- **Seed data** (server/src/db/seed.ts, unowned) still has no legal names; the fallback covers the demo.
- **Real Postgres 16 run**: not possible here. The sandbox denies the OrbStack docker socket, and that socket is
  not mine to open, so I did not escalate. All new SQL is plain, explicitly cast Postgres (`->>`,
  `$2::date::timestamp AT TIME ZONE 'Asia/Kolkata'`, `IS DISTINCT FROM`, ADD COLUMN IF NOT EXISTS). The only
  test query that could see other suites' schemas (pg_indexes) is filtered by `current_schema()`.
- **CGST/SGST vs IGST split, SAC code and invoice serial rules** for the "tax invoice for platform services" block are
  not modelled; see the CROSS-OWNER request for the launch checklist.

## CROSS-OWNER REQUESTS
1. **W3b (Statements page)**: contract 6 is built exactly as specified, plus `rates: { gstOnCommissionBps, tdsBps }`
   so the invoice block can print "GST @ 18%" from config instead of hard-coding it. The response also still has
   the round-2 keys (`lines`, `from`, `to`, `payouts`, totals.orders/grossPaise/netPaise/...), marked deprecated,
   because `web/src/components/seller/Statements.tsx` and `web/test/w3-seller-pages.test.tsx` read them. Once the new
   page replaces that card, tell the integrator and the deprecated keys can be removed. `?format=csv` is unchanged.
   A future month gives 400 VALIDATION "Statements are available up to the current month".
2. **W3a / W3b (legalName nullability)**: `legalName` in `GET /api/seller/me` and `GET /api/admin/sellers` is the
   stored value, **null for sellers who applied before round 3** (show "Not provided" or fall back to the store
   name). Buyer-facing places (`business.legalName` in `GET /api/sellers/:id`, receipts, statements) already fall back
   to the store name and are never null. The admin list also returns `sellerTermsVersion` / `sellerTermsAcceptedAt`
   and accepts `?status=closed`.
3. **W3a (Apply / Login)**: apply errors are 400 VALIDATION with these sentences: missing legal name "Enter your legal
   name (as on PAN or GST registration)", missing terms "Accept the Seller Terms to apply", wrong version "The Seller
   Terms were updated: reload the page and accept the current version". Login: send
   `acceptedTermsVersion: platform.termsVersion` (or "2026-11-13"); any other value is a 400 ("The Terms and Privacy
   Policy were updated: reload the page and accept the current version") and does not burn an OTP attempt;
   omitting it or sending null records nothing.
4. **W3a / W3b (sw.js)**: `kind` stays in every push payload (contract 11, now tested). Once S3b's contract 10 gives
   `show_starting` an in-app notification row, decide whether it belongs in sw.js `IN_APP_KINDS`; today sw.js
   assumes it has no in-app twin. The sw.js header comment's payload list omits `kind`.
5. **Integrator (README)**: the deploy step in README.md (`NODE_ENV=production ... JWT_SECRET=... npm start`) should
   mention the five newly required variables (COMPANY_LEGAL_NAME, COMPANY_ADDRESS, SUPPORT_EMAIL,
   GRIEVANCE_OFFICER_NAME, GRIEVANCE_OFFICER_EMAIL). Production refuses to boot without them, and so does
   `npm run migrate`. Hosting dashboards (Render/Railway) need them set before the next deploy.
6. **Integrator (docs/launch-checklist.md)**, beside the lawyer review:
   - The E-Commerce Rules 2020 ask for customer-care and grievance-officer phone numbers too. SUPPORT_PHONE and
     GRIEVANCE_OFFICER_PHONE are optional per the spec; set them for launch, or make them required.
   - A CA should review the "tax invoice for platform services" block. GST Rule 46 wants a consecutive invoice serial
     of at most 16 characters per financial year, but `statementNumber` is 20 characters and per seller-month, so
     don't present it as the invoice number. The block also needs a SAC code, and CGST+SGST vs IGST depends on the
     seller's state against the platform's.
   - A GST-registered seller's own tax invoice in the parcel: tell sellers in onboarding.
7. **S3b**: migration 005 has `users.deleted_at`, `terms_accepted_at`, `terms_version`, `sellers.legal_name`, and
   status 'closed' needs no DDL. Please keep `sellers.legal_name` / `gstin` / `pickup_address` when a seller deletes
   their account: they sit on issued receipts and statements, which tax law keeps for 8 years. My receipt reads the order's
   `shipping_address` snapshot, which your anonymisation keeps (the order is retained). I made one Edit in your
   routes/me.ts: loadMe's SELECT gained `u.terms_accepted_at, u.terms_version` (contract 4). At my last typecheck,
   `server/test/r3-account.test.ts(3,1): 'randomUUID' is declared but never read` (TS6133) was failing `tsc`.

## Test runs (log)
- r3-legal.test.ts alone: 17/17 green (PGlite).
- r3-legal + security + api + api-admin + api-seller-admin: 89/89 green (PGlite).
- `npx tsc --noEmit -p .`: clean for my files. The only error was S3b's in-progress
  `test/r3-account.test.ts(3,1) TS6133 'randomUUID' is declared but its value is never read`.
- Full suite, run 1 (12:39 IST): the box was overloaded (load average ~58 with the other owners' suites running).
  It took 74 minutes wall time, individual tests ran ~15 minutes each, and the result was 25 failed / 222 passed /
  21 skipped. All 25 failures were 60 s test/hook timeouts ("Hook timed out in 60000ms" x15, "Test timed out in
  60000ms" x6, plus their knock-on "PGlite is closed"), spread over engine/auction/realtime files I did not touch;
  there were no assertion failures. Run 2 started 13:55 IST.
- Full suite, run 2 (13:54 IST, 519 s): **267 passed, 2 failed, 2 skipped (271)**. Both failures were the seller
  mute list still returning `name`: `api-seller-admin.test.ts` "mutes privately..." and S3b's
  `r3-account.test.ts` "the host's mute list shows handles...". S3b's PII sweep changed that expectation, and the
  matching one-line fix in routes/seller.ts (`SELECT u.id AS user_id, u.handle`, by S3b) landed while run 2 was
  going. Rerunning api-seller-admin + r3-account + r3-legal after it: **52/52 green**.
- `npx tsc --noEmit -p .` (final): **clean** (S3b's TS6133 is gone too).
- The 2 skips are the usual Postgres-only tests. Real Postgres 16 was not run locally (docker socket blocked by the
  sandbox); CI covers it.
