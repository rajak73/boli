# Round 3 · W3a (web legal) report

Owner: W3a. Spec: `docs/round-3.md`. Items are appended as they finish (sessions restart without warning).

## Done
- **`web/src/lib/platform.ts`**: `usePlatform()` reads `GET /api/platform`, caches it for 5 minutes, and shares one in-flight request between callers. When the server can't be reached it serves the last good answer; with no answer at all it uses neutral fallbacks (`FALLBACK_PLATFORM`, all contact fields null, so no contact details are ever invented) and sets `failed` plus `retry()`. `parsePlatform()` reads the response defensively. Also exports:
  - `TERMS_VERSION = '2026-11-13'`: the version of the bundled text; sent as `acceptedTermsVersion` and `acceptedSellerTermsVersion`.
  - `LEGAL_LINKS`: the single list of legal routes, for footers and W3b's "About & legal".
  - `formatPolicyDate()`.
- **Legal pages** (`web/src/pages/legal/`), all built on a shared `LegalPage` layout:
  - The layout gives each page a TopBar, "Last updated" from `policiesUpdatedAt`, an "In short" summary card, an "On this page" table of contents (4+ sections), numbered sections with anchor ids and `scroll-mt`, and a "More from Boli" link list.
  - Typography: 15px/28px prose. Long emails and addresses wrap with `overflow-wrap:anywhere`, and there are no tables, so nothing scrolls sideways at 360px.
  - Deep links like `/legal/terms#wallet` scroll to the section after the lazy chunk loads.
  - Pages: Terms, Privacy, Refunds, Shipping, SellerTerms and ProhibitedItems. All the text is real and specific to Boli.
  - The numbers the policies quote (48 h issue window, 48 h ship-by, 72 h auto-refund, 10-day auto-deliver, 7-day top-up cooling, ₹25,000 / ₹1,00,000 exposure limits, 8% commission, 18% GST, 0.1% TDS, 5 strikes in 30 days, ₹100 to ₹1,00,000 withdrawals, 6 evidence photos) come from one place, `pages/legal/rules.ts`, which mirrors the server defaults. I checked them against `server/src/config.ts`, `services/wallet.ts`, `lib/money.ts` and `routes/orders.ts`/`withdrawals.ts`, and the seller-terms fee example (₹1,000 + ₹79 → ₹983.52) is computed with the server's rounding.
- **`web/src/pages/Contact.tsx`**: three sections:
  - Support email/phone.
  - Grievance Officer (name/email/phone, with the 48-hour acknowledgement and one-month resolution commitment and what to include in a complaint).
  - Escalation (NCH 1915, Consumer Commission, Data Protection Board) and the company details: legal name, registered address, CIN and GSTIN when set.
  - If the details can't load: "Not available right now" plus Retry, and the page never crashes.
- **`App.tsx`** (2 small Edits): lazy routes `/legal/terms|privacy|refunds|shipping|seller-terms|prohibited-items` (one chunk) and `/contact`, public, inside TabLayout.
- **Login consent**: a new `components/ConsentLine.tsx` reads "By continuing you confirm you are 18+ and agree to Boli’s Terms of Use and Privacy Policy". Both are links that open in a new tab, so a half-finished OTP sign-in isn't lost. `Login.tsx` sends `acceptedTermsVersion: TERMS_VERSION` on `/auth/otp/verify`. The in-room login sheet (`components/live/BidReadySheet.tsx`, unowned this round) is the other sign-up path, so I made the same 4-line change there so consent is recorded however people sign up.
- **Seller Apply**:
  - New "Legal name" field (mirrors the server: 2–120 chars, whitespace collapsed, the same character class; `legalNameProblem()`/`cleanLegalName()` exported).
  - A required checkbox: "I have read and agree to the Seller Terms and the Prohibited Items Policy, including commission, 18% GST on it and 0.1% TDS". The links open in a new tab. If it isn't ticked, an inline alert linked with aria-describedby says "Accept the Seller Terms to apply".
  - It sends `legalName` + `acceptedSellerTermsVersion`.
  - A note that buyers see only city/state/pincode.
  - `test/w3-units.test.ts`: the fixture got `legalName` (it is now required; one-word Edit).
- **SellerProfile**: a "Seller details" block (legal name, GSTIN or "Not provided", "Ships from City, State PIN") from `business`, with links to buyer protection and grievance contacts. It is hidden when an older server sends no `business` and never shows a phone or street.
- **Home**: a small legal footer (`LEGAL_LINKS` + "Boli is a marketplace…"), shown in every state (loading/error/data). It makes no extra request.
- **Admin Sellers**: the legal name shows on each card ("not given" for legacy sellers) and in the detail sheet, with the legacy explanation and "Seller Terms v… accepted <IST time>".
- **Tests**: `web/test/r3-legal.test.tsx`, 43 tests, all green. Covers:
  - lib/platform: defensive parsing, the date format, the 5-minute cache with one shared request, and that failures aren't cached.
  - The 6 policy pages: key content, "Last updated" from `policiesUpdatedAt`, the TOC links resolving to real section anchors, the policies nav, interpolation of operator/address/CIN/officer/GSTIN, the 500-failure fallback plus Retry, the no-network fallback, and a static 360px guard (no tables, nowrap, overflow-x or fixed widths).
  - Contact: full details, and the failure-then-retry path.
  - All 7 routes through the real `App.tsx` routes while logged out.
  - Consent: on Login and in the in-room login sheet, `acceptedTermsVersion` is sent and the links open in a new tab.
  - Apply: legal name and terms gating, the body sent, and the server's validation message shown.
  - `legalNameProblem`.
  - SellerProfile business block: GSTIN / no GSTIN / no business block, no phone shown.
  - Home footer: with data, with a failed feed, and no extra request.
  - Admin legal name: current seller and legacy seller.
  - Full stack (real server in-process): Contact shows `/api/platform` dev defaults; a policy page shows the server date and operator; Login stores `users.terms_version` + `terms_accepted_at`; Apply stores `sellers.legal_name` + `seller_terms_version`; a seller profile shows `business` (a legacy seller falls back to the store name, and no phone appears).
- **TOC polish**: tapping an "On this page" entry now does four things: scrolls to the section (smooth unless reduced motion), focuses the section heading, writes `#id` with `replaceState` so the link can be shared, and leaves history untouched. A native fragment jump would have pushed a stateless history entry and made the TopBar Back go Home. Added a test, so `r3-legal` now has 44 tests.
- **After the integrator's note that contracts 1–4 are live**: checked against server/** on disk. Client checks and messages match the server word for word ("Enter your legal name (as on PAN or GST registration)", "Accept the Seller Terms to apply"), and server VALIDATION messages reach the user through `validationMessage()`. Admin shows a fallback for a NULL `legalName` ("not given", plus "applied before legal names were asked; buyers see the store name"). `business` is rendered defensively. Added 3 tests, so `r3-legal` has 47:
  - Login on a stale app gets the server's "…were updated: reload the page…" and is not signed in.
  - Full stack: a legal name containing a phone number passes the client check, the server refuses it (CONTACT_INFO), the message is shown and nothing is stored.
  - Full stack: in admin, legacy approved sellers show "not given" and "Seller Terms not accepted yet".
- **Deliberate choice to review: `acceptedTermsVersion` is the bundled `TERMS_VERSION`, not the fetched `platform.termsVersion`.** In a matching deploy both are "2026-11-13". They differ only when a cached app (service worker) shows old policy text after the server bumped the version:
  - With the bundled constant, the server answers 400 "…were updated: reload the page…", which is exactly what that server message is for, and consent is never recorded for text the person didn't see (DPDP: informed consent).
  - Sending `platform.termsVersion` would record consent to the new version from a screen that showed the old text.
  - To overrule this, change `acceptedTermsVersion: TERMS_VERSION` in `Login.tsx` and `BidReadySheet.tsx`, and `acceptedSellerTermsVersion` in `seller/Apply.tsx`, to the value from `usePlatform()`.

## Skipped (and why)
- **Pixel check at 360px in a real browser**: not possible here (no dev server or browser). Covered instead by the layout rules:
  - min-w-0 / flex-wrap / grid-cols-1 throughout;
  - `[overflow-wrap:anywhere]` for emails, addresses and GSTINs;
  - no tables or nowrap;
  - a static test guarding the legal sources against horizontal-scroll constructs.
- **The lawyer review note**: kept out of the UI, as the spec says. It belongs in `docs/launch-checklist.md` (integrator).

## Tests and results
- `npx vitest run test/r3-legal.test.tsx`: **47/47 passed**. 40 run against the mocked API; 7 are full-stack against the real server: Contact, a policy page, Login consent stored, Apply stored, Apply refused by the server, seller profile `business`, admin legacy legal name.
- Full web suite: **26 files, 453/453 passed**. An earlier full run had one failure in W3b's `r3-account.test.tsx` (Delete account landed on `/login`); it was green on the final run, so W3b fixed it.
- `npx tsc --noEmit -p .`: clean.
- `npx vite build`: OK. The policies are a lazy `legal` chunk (52 kB, 15 kB gzip), with `LegalPage` and `Contact` as separate small chunks, so the main bundle is unchanged. The ">500 kB chunk" warning is the existing VideoStage chunk.

## Files touched
- New:
  - `web/src/lib/platform.ts`
  - `web/src/components/ConsentLine.tsx`
  - `web/src/pages/Contact.tsx`
  - `web/src/pages/legal/{LegalPage,Terms,Privacy,Refunds,Shipping,SellerTerms,ProhibitedItems}.tsx`, `rules.ts`, `index.ts`
  - `web/test/r3-legal.test.tsx`
- Edited:
  - `web/src/App.tsx` (2 small Edits: lazy imports + 7 routes)
  - `pages/Login.tsx`, `pages/Home.tsx`, `pages/SellerProfile.tsx`, `pages/seller/Apply.tsx`, `pages/admin/Sellers.tsx`
  - `components/live/BidReadySheet.tsx` (unowned: consent line + `acceptedTermsVersion`)
  - `test/w3-units.test.ts` (fixture gets `legalName`)

## CROSS-OWNER REQUESTS
1. **W3b (Me → "About & legal")**: import `LEGAL_LINKS` from `web/src/lib/platform.ts` rather than retyping the seven routes, so footer, Me and legal pages never drift apart.
2. **Integrator / S3a: keep the quoted policy numbers in step with the server.** `web/src/pages/legal/rules.ts` mirrors the server defaults:
   - DISPUTE_WINDOW_HOURS, SHIP_WITHIN_HOURS, AUTO_REFUND_AFTER_SHIP_BY_HOURS, AUTO_DELIVER_DAYS
   - TOPUP_COOLING_DAYS, MIN_WITHDRAWAL, MAX_WITHDRAWAL
   - the bid limits, COMMISSION/GST/TDS bps, STRIKES_TO_SUSPEND/STRIKE_WINDOW_DAYS, the max shipping fee, MAX_EVIDENCE_PHOTOS.

   If production overrides any of these env values, update rules.ts. Better, in a later round: add a `rules` object to `GET /api/platform` and I'll read the numbers from it.
3. **Integrator: bump the terms version on both sides.** `TERMS_VERSION` exists in `server/src/config.ts` and `web/src/lib/platform.ts`; bump both (and POLICIES_UPDATED_AT) whenever the policy text changes. The web value is deliberately the version of the text bundled in the app (see "Deliberate choice" above).
4. **Integrator (`docs/launch-checklist.md`)**: have a lawyer review all six policies and the Contact text before launch. Points to check:
   - the governing-law/jurisdiction clause ("courts at the place of our registered office");
   - the s.194-O / s.393 TDS wording;
   - the "withdrawals usually within two working days" and "decide disputes within 7 days" service commitments;
   - whether TCS under s.52 CGST should be mentioned in the Seller Terms (the server doesn't compute TCS, so the policy doesn't mention it).
5. **S3a (optional)**: `server/src/web.ts` gives `/show/:id` and `/s/:id` link-preview tags. `/legal/*` and `/contact` get the generic shell. Per-page `<title>`/description for crawlers would help if the policy URLs are shared, but they aren't needed for Razorpay KYC (reviewers use a browser, and the pages render client-side).
