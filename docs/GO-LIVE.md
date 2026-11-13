# Going live with Boli

The code is done, tested and deploy-ready. This page lists everything that's left, which is only work you
can do: decisions, registrations, accounts, one settings file and a few commands. Go top to bottom; tick
as you go.

| Step | What | Takes | Needed before |
|---|---|---|---|
| [1](#1-decide-and-register-start-today) | Company, GST, grievance officer, lawyer: **the wallet decision** | 1–4 weeks | real money |
| [2](#2-create-the-accounts) | Domain, server, database, SMS + DLT, Razorpay, LiveKit, storage | 1–14 days (DLT is the slow one) | going live |
| [3](#3-fill-in-one-file) | Fill in `deploy/production.env` | 20 min | deploy |
| [4](#4-deploy) | Run `deploy/deploy.sh` on the server | 30 min | — |
| [5](#5-verify-and-make-yourself-admin) | Verify, test SMS, make yourself admin | 15 min | — |
| [6](#6-dry-run-then-real-money) | Dry run with Razorpay test keys, then switch to live keys | 1 day | launch |
| [7](#7-launch-day) | Founding sellers, first shows | — | — |

Running it afterwards (updates, backups, rollback, troubleshooting) is [at the end](#running-it).

---

## 1. Decide and register (start today)

- [ ] **The wallet decision. This one matters most.**
  - **How it works today:**
    - buyers top up a Boli wallet through Razorpay;
    - a bid holds money from that balance, and a win captures it into escrow;
    - an admin pays sellers by bank transfer after delivery (recording the UTR).
  - **The risk:** under RBI rules, a balance that can pay third-party sellers can count as a prepaid payment
    instrument (PPI), which needs a licence. Holding money on sellers' behalf is payment aggregation.
  - **What to ask** your lawyer and Razorpay (Razorpay can be reached through your dashboard once you
    sign up):
    1. Is the wallet acceptable as built?
    2. Should seller payouts move to **Razorpay Route** (split settlements with a hold until delivery)?
    3. Should "reserve on bid" move to **UPI Reserve Pay** or card pre-authorisation instead of a stored
       balance?
  - **Don't take real money until this is signed off.** If the answer changes the payment flow, that's a code
    change. The engine's hold → capture design maps directly onto Route and Reserve Pay.
- [ ] **Incorporate** (a private limited company is usual). You get the CIN, PAN, TAN and a company bank
      account. → `COMPANY_LEGAL_NAME`, `COMPANY_ADDRESS`, `COMPANY_CIN`
- [ ] **Platform GST registration.** An e-commerce operator collecting payments for sellers must register
      and collect TCS (s.52 CGST) at any turnover. → `COMPANY_GSTIN`
- [ ] **TDS under s.194-O.** File quarterly returns and issue Form 16A to sellers. The monthly seller
      statements are built (Seller → Statements); your CA files the returns.
- [ ] **Grievance officer and customer care** (Consumer Protection (E-Commerce) Rules 2020, IT Rules 2021).
      Appoint a person resident in India; they acknowledge complaints within 48 hours and resolve them within
      1 month. → `GRIEVANCE_OFFICER_NAME`, `GRIEVANCE_OFFICER_EMAIL`, `GRIEVANCE_OFFICER_PHONE`,
      `SUPPORT_EMAIL`, `SUPPORT_PHONE`
- [ ] **Lawyer review of the policy pages** (they're live on the site at `/legal/terms`, `/legal/privacy`,
      `/legal/refunds`, `/legal/shipping`, `/legal/seller-terms`, `/legal/prohibited-items` and
      `/contact`). They're written for this product, but they aren't legal advice. Points to raise:
      - the jurisdiction clause;
      - the TDS wording (s.194-O / s.393);
      - whether GST TCS (s.52) belongs in the Seller Terms (the server doesn't compute TCS yet);
      - the service promises: withdrawals "usually within two working days" and disputes decided "within
        7 days";
      - the Privacy Policy's retention section, and the clause that suspended accounts can't self-delete.

      Every number the pages quote (windows, limits, fees) comes live from the server, so the text always
      matches what's enforced. **When the wording changes,** bump `TERMS_VERSION` and
      `POLICIES_UPDATED_AT` in both `server/src/config.ts` and `web/src/lib/platform.ts` (a test checks they
      match). Everyone re-accepts at their next sign-in.
- [ ] **CA review of the "Tax invoice for platform services" block** on seller statements. Before it counts as
      a GST invoice it needs a SAC code, the CGST + SGST vs IGST split, and an invoice serial your CA
      approves (Rule 46: at most 16 characters, consecutive per financial year). Until then, issue commission
      invoices from your accounting software.
- [ ] **Trademark search** for "Boli" (classes 35 and 42), and a **BIS (Toys QCO) / gaming-law opinion**
      for diecast resale and card sales (README, "Before taking real money").

## 2. Create the accounts

Do these in parallel. The right column is what you'll copy into `deploy/production.env` in step 3.

| Service | What to set up | Goes into |
|---|---|---|
| **Domain** | Any registrar, e.g. `boli.in`. You'll point it at the server in step 4. Use the bare domain; `www.boli.in` redirects to it. | `PUBLIC_URL=https://boli.in` |
| **Server** | A Linux VM in India: Ubuntu 24.04, 2 vCPU, 4 GB RAM, 40 GB disk (e.g. AWS Lightsail in Mumbai, or DigitalOcean in Bangalore). Open ports 22, 80 and 443. | — |
| **Database** | Managed **Postgres 16 in Mumbai** with daily backups and point-in-time restore on (e.g. AWS RDS or Lightsail database, or Supabase in the Mumbai region). Use the **direct** connection string (Supabase: port 5432, not 6543). | `DATABASE_URL` |
| **SMS login (MSG91)** | Create an MSG91 account. On a **DLT portal** (Jio, Airtel, Vi…) register your company as the entity, a sender header (e.g. `BOLIIN`) and this OTP template: <br>`{#var#} is your Boli login code. It expires in 5 minutes. Do not share it with anyone.` <br>Once DLT approves it (often 1–2 weeks), add the same template in MSG91's OTP section, written as `##OTP## is your Boli login code. It expires in 5 minutes. Do not share it with anyone.`, with its DLT template ID. | `MSG91_AUTH_KEY`, `MSG91_OTP_TEMPLATE_ID` (or 2Factor.in: `SMS_PROVIDER=twofactor`, `TWOFACTOR_API_KEY`) |
| **Razorpay** | Sign up and start with **test keys**. Add a webhook to `https://<your domain>/api/webhooks/razorpay` with the events listed in `production.env`, and copy its secret. Submit KYC once the site is live (step 4). Reviewers check the policy pages. | `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` |
| **LiveKit Cloud** (video) | Create a project; copy its URL and an API key/secret. Without it, shows run with bidding and chat but no video. | `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` |
| **Photo storage** (recommended) | An S3 bucket in `ap-south-1` (or Cloudflare R2) and an access key that can only use that bucket. Skip it for a pilot: photos then stay on the server's disk volume. | `S3_*` |
| **Uptime monitor** (optional) | e.g. UptimeRobot or Better Stack, checking `https://<your domain>/api/ready` every minute. | — |

## 3. Fill in one file

On your laptop (Node 20+) or on the server, from the repo folder:

```bash
cp deploy/production.env.example deploy/production.env
node scripts/generate-secrets.mjs --fill deploy/production.env
```

That fills in the four secrets: the login-token secret, the bank-details encryption key and the two
web-push keys. Then open `deploy/production.env` and paste in the values from step 2; every line has a
comment. **Save a copy in your password manager.** Losing `DATA_ENCRYPTION_KEY` loses sellers' bank
details, and the file is git-ignored on purpose.

## 4. Deploy

**On the server, once:**

```bash
# Docker
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER        # then log out and back in

# Read-only access to the private repo: a deploy key
ssh-keygen -t ed25519 -N '' -f ~/.ssh/boli_deploy
cat ~/.ssh/boli_deploy.pub
#   GitHub → rajak73/boli → Settings → Deploy keys → Add deploy key: paste it, leave "Allow write access" off
git clone -c core.sshCommand='ssh -i ~/.ssh/boli_deploy -o StrictHostKeyChecking=accept-new' git@github.com:rajak73/boli.git
cd boli

# Your settings file, copied from your laptop:
#   scp deploy/production.env  ubuntu@<server-ip>:~/boli/deploy/production.env
```

**DNS:** at your registrar, add an `A` record for `boli.in` (and `www`) pointing to the server's IP. Wait
until `ping boli.in` shows that IP.

**Then deploy:**

```bash
deploy/deploy.sh
```

It builds the app and checks every setting (see step 5). Then it starts the app behind Caddy, which gets
the HTTPS certificate by itself, waits until the app is ready and runs the smoke test against your live
domain. It ends with **`Done: https://boli.in is up`**. If something is off, it stops and says what.

## 5. Verify and make yourself admin

1. **Test the SMS for real.** This re-runs the settings check and sends one test code to your phone:
   ```bash
   docker compose -f deploy/docker-compose.yml run --rm app npm run preflight -- --sms-to 98XXXXXXXX
   ```
   It prints the code it sent; check that the same code arrives, with your sender header. (The test code
   can't log anyone in.) Only the phone proves it: MSG91 "accepts" every request first and checks the
   key, the template and your balance afterwards, so a ✓ here with no SMS means look at MSG91's delivery
   logs.
2. **Log in** on the site with your phone number.
3. **Make yourself admin:**
   ```bash
   docker compose -f deploy/docker-compose.yml exec app npm run admin -- grant 98XXXXXXXX
   ```
   Reload the site: the Admin tab appears. `npm run admin -- list` shows the admins, and `revoke` removes
   one. The last admin can't be removed.
4. **Re-check the live site any time** from your laptop: `node scripts/smoke.mjs https://boli.in`
   (✓ passed, ✗ fix this, ⚠ worth a look).

## 6. Dry run, then real money

With the Razorpay **test** keys:

- [ ] Apply as a seller from a second account (Seller → Apply), then approve it (Admin → Sellers).
- [ ] Schedule a show and go live from the Studio on one phone. From another phone:
  - [ ] bid and win;
  - [ ] top up with Razorpay's test UPI or card;
  - [ ] chat;
  - [ ] save an item;
  - [ ] turn on notifications.
- [ ] As the seller, pack and ship with any tracking number. As the buyer, confirm delivery.
- [ ] Check:
  - [ ] the buyer's receipt (Orders → Receipt);
  - [ ] the seller's monthly statement (do the money splits match by hand?);
  - [ ] the Admin overview.
- [ ] Submit Razorpay KYC. Then put the **live** keys and live webhook secret into `production.env` and run
      `deploy/deploy.sh` again.

## 7. Launch day

- [ ] Approve your founding sellers (Admin → Sellers; you can approve founding sellers at 0% commission).
- [ ] Schedule the first shows and share the show links on WhatsApp (link previews are built in).
- [ ] During shows, keep Admin → Live open. It has a kill switch and shows the bidders who share a device
      or IP with the seller.
- [ ] Add the site to Google Search Console. `/sitemap.xml` is generated automatically.

---

## Running it

| Task | How (on the server, in the `boli` folder) |
|---|---|
| **Ship an update** | `git pull && deploy/deploy.sh`. It refuses while a show is live, because a restart pauses the current lot and releases its bids. Wait for the show to end, or add `--force`. |
| **Roll back** | `deploy/backup.sh`, then `git checkout <last good commit> && deploy/deploy.sh`. Migrations so far only add tables and columns, so going back one release works. |
| **Backups** | Your database provider's automatic backups, plus `deploy/backup.sh` nightly (the cron line is at the top of the script). Copy `deploy/backups/` off the server too. |
| **Logs** | `docker compose -f deploy/docker-compose.yml logs -f app` (errors are JSON lines). Admins also get an in-app alert when a background job fails. |
| **Restart** | `docker compose -f deploy/docker-compose.yml restart app` |
| **Status** | `docker compose -f deploy/docker-compose.yml ps` and `https://<domain>/api/ready` |

**Run exactly one copy of the app per database.** Live auctions are owned by a single process. A second
copy waits 30 seconds for the first to stop, then exits. That's by design: `deploy.sh` (Docker Compose)
always stops the old container before starting the new one.

### If something's wrong

| Symptom | Fix |
|---|---|
| `deploy.sh` stops at "Checking the settings" | Each ✗ line names the setting and what's wrong with it. Fix `production.env` and run again. |
| The smoke test can't reach the site | DNS doesn't point at the server yet, or ports 80/443 are closed. Check `docker compose -f deploy/docker-compose.yml logs caddy`. |
| The login page says the code was sent, but no SMS arrives | MSG91 accepts first and checks later, so the reason is in MSG91's delivery logs: usually the DLT template isn't approved or linked (its text must match exactly), the sender header isn't approved, or the balance is empty. Retest with `npm run preflight -- --sms-to <phone>` (step 5). |
| Login says "We couldn't send the code" | `docker compose -f deploy/docker-compose.yml logs app \| grep "otp sms"` shows the provider's reason. Then check the SMS logs in the MSG91 dashboard: is the DLT template approved and linked, the template ID right, the balance topped up? `npm run preflight -- --sms-to <phone>` (step 5) retests it. |
| Top-ups don't show up in wallets | Razorpay webhook: check the URL, all the listed events and the secret. Admins get an alert for refunds or chargebacks that need attention. |
| No video in shows | The `LIVEKIT_*` values. The smoke test shows ⚠ while video isn't configured. |
| "Another Boli server is already running" | Two copies are running against one database. Stop the other one. |

---

Reference: [.env.example](../.env.example) (every setting, with defaults) · [README](../README.md) (features
and architecture) · [deploy/](../deploy) (Compose, Caddy, scripts)
