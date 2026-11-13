# Launch checklist (things code can't do)

The code is built to launch. These steps need the founder, a CA or a lawyer, or a vendor account.
Order matters: the items at the top have the longest lead times.

## 1. Company and compliance (start first, takes weeks)
- [ ] **Incorporate.** A private limited company is the usual choice. You get the CIN, PAN and TAN, and a
      bank account in the company's name.
- [ ] **GST registration for the platform.** An e-commerce operator that collects payments for sellers must
      register for GST and collect TCS (s.52 CGST) whatever its turnover. Set `COMPANY_GSTIN`.
- [ ] **TDS under s.194-O.** File quarterly returns and issue Form 16A to sellers. Monthly statements are
      built (Seller → Statements); your CA files the returns.
- [ ] **The wallet question (RBI PPI).** See README, "Before taking real money", item 1. Decide with a
      lawyer before taking real top-ups: either UPI Reserve Pay or card pre-auth via Razorpay, or a PPI
      partner. The engine's hold → capture design maps onto either.
- [ ] **Grievance officer** (Consumer Protection (E-Commerce) Rules 2020 and IT Rules 2021). Appoint a
      person resident in India and set `GRIEVANCE_OFFICER_NAME`, `GRIEVANCE_OFFICER_EMAIL` and
      `GRIEVANCE_OFFICER_PHONE`. They must acknowledge complaints within 48 hours and resolve them within
      1 month. The E-Commerce Rules also expect a customer-care phone number: set `SUPPORT_PHONE` too.
- [ ] **CA review of the seller statement's "Tax invoice for platform services" block.** Before it counts as
      a GST invoice it needs:
      - a SAC code
      - the CGST + SGST vs IGST split, which depends on the seller's state vs the platform's state
      - an invoice serial that follows Rule 46: at most 16 characters, consecutive per financial year

      Today's `statementNumber` is a per-seller-month reference (20 characters), so it needs changing.
      Until then, treat the block as a statement and issue commission invoices from your accounting
      software.
- [ ] **Lawyer review of the policy pages.** The site has drafts at `/legal/terms`, `/legal/privacy`,
      `/legal/refunds`, `/legal/shipping`, `/legal/seller-terms`, `/legal/prohibited-items` and
      `/contact`. They are written for this product but are not legal advice. Have them reviewed. Ask in
      particular about:
      - the jurisdiction clause;
      - the TDS wording (s.194-O / s.393);
      - whether GST TCS (s.52) belongs in the Seller Terms (the server doesn't compute TCS yet);
      - the service promises: withdrawals "usually within two working days" and disputes decided "within
        7 days".

      Every number the policies quote (windows, limits, fees) lives in `web/src/pages/legal/rules.ts` and
      mirrors the server defaults. If production overrides one through env, update that file too.
      **When the text changes,** bump `TERMS_VERSION` and `POLICIES_UPDATED_AT` in both
      `server/src/config.ts` and `web/src/lib/platform.ts`. Users then re-accept at their next sign-in.
- [ ] **Trademark search** for "Boli" in classes 35 and 42 before you spend on the brand.
- [ ] **BIS (Toys QCO) and gaming-law opinion** for diecast resale and card sales (README item 3–4).

## 2. Vendor accounts
- [ ] **Razorpay.** Sign up, complete KYC (they check that the policy pages above are live on your domain),
      test with test keys, then switch to live. Set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and
      `RAZORPAY_WEBHOOK_SECRET`. The webhook URL is `https://<domain>/api/webhooks/razorpay` with events
      `payment.captured` and `order.paid`.
- [ ] **SMS OTP (MSG91 or similar) + DLT.** Register the entity, a sender header and the OTP template on a
      DLT portal (1–2 weeks). Production refuses OTP logins until the provider is wired in
      `server/src/routes/auth.ts`.
- [ ] **LiveKit Cloud** for video. Set `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET`.
- [ ] **Image storage:** S3 (Mumbai) or Cloudflare R2. Set the `S3_*` values.
- [ ] **Web push.** Run `npx web-push generate-vapid-keys` once, then set `VAPID_PUBLIC_KEY`,
      `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT=mailto:support@<domain>`. Never rotate them casually: every
      browser subscription is tied to the key.
- [ ] **Courier (Shiprocket).** Optional for day one: sellers can enter tracking by hand.

## 3. Hosting
- [ ] **Postgres in the Mumbai region** (Neon, Supabase or RDS) with daily backups and point-in-time
      restore. Set `DATABASE_URL`.
- [ ] **One Node process** (Render, Railway or a VM) running `npm run migrate -w server` on release, then
      `npm start`. Run exactly one instance; the engine refuses to start a second one on the same database.
- [ ] **Domain + HTTPS.** Camera access, push and Razorpay all need HTTPS. Set `PUBLIC_URL`.
- [ ] **Secrets:**
  - `JWT_SECRET` and `DATA_ENCRYPTION_KEY`: generate each with `openssl rand -hex 32`. Never change the
    encryption key once set: it encrypts seller bank details.
  - `COMPANY_LEGAL_NAME`, `COMPANY_ADDRESS`, `COMPANY_CIN` and `SUPPORT_EMAIL`. Production refuses to boot
    without the required ones.
- [ ] **Check any policy overrides in env** before deploying, for example `DISPUTE_WINDOW_HOURS`,
      `ANTI_SNIPE_MS`, commission or shipping fee. The server refuses to boot when one is fractional or
      negative, when `ANTI_SNIPE_MS` isn't whole seconds, when a commission is above 30% (3000 bps), or when
      a shipping fee is above ₹500. The legal pages read these same values from `/api/platform`, so the
      policy text always matches what is enforced.
- [ ] **Uptime and error alerts.** Monitor `/api/health` and forward server logs. Admins already get
      in-app alerts for job failures.

## 4. Before the first public show
- [ ] Create your admin account and approve 3–5 founding sellers (Admin → Sellers).
- [ ] Do a dry-run show in Razorpay test mode end to end: top-up, bid, win, pack, ship, deliver, release.
      Check that the money splits in the seller statement match by hand.
- [ ] Set up the support inbox (`SUPPORT_EMAIL`) and a WhatsApp number for sellers.
- [ ] Add the site to Google Search Console.
