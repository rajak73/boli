# Boli — live auctions for collectors (MVP)

Sellers go live on video, put items up one by one, and buyers bid in seconds. Winning bids are paid automatically, every win from one show ships in **one parcel with shipping charged once**, and money sits in escrow until the buyer receives the item.

This repo is a working MVP: a mobile-first web app (opens in any phone browser, installable as a PWA) plus an API server with a real-time auction engine.

---

## Run it locally (5 minutes)

Requirements: **Node.js 20.19+** (22 recommended).

```bash
cd boli
npm install
npm run dev
```

- Web app: http://localhost:5173
- API: http://localhost:4000 (the web app proxies `/api` and `/socket.io` to it)

There's nothing else to install. The database is embedded (PGlite: real Postgres compiled to WASM, stored in `server/data/`), and demo data is created on first run.

### Demo logins (dev OTP is always `123456`)

| Phone | Who |
|---|---|
| 9000000001 | **Diecast Dada**, seller (founding, 0% commission) |
| 9000000004 | **Card Wali**, seller (8% commission) |
| 9000000002 | **rohan_hw**, buyer, ₹10,000 in wallet |
| 9000000003 | **priya_cards**, buyer, ₹5,000 in wallet |
| 9999999999 | Admin |

### Try a full auction

1. Open the seller in one browser window: log in as **9000000001** → *Sell* tab → open "Treasure Hunt Tuesday" → **Go to Studio** → **Go live**.
2. Open a buyer in a private/incognito window: log in as **9000000002** → tap the live show → **Bid**.
3. Open the second buyer in another browser (**9000000003**) and bid against them. Bids in the last 5 seconds extend the timer.
4. In the Studio, start the next item, try **Sudden death** and **+ Quick** (snap a photo and start immediately).
5. Buyers can also buy from the **Buy Now** tab (📋 button).
6. **End show** → Studio → *Orders & shipping* → add tracking → buyer confirms delivery → the escrow job releases money to the seller → admin marks the payout paid.

### Testing on your phone

Run `npm run dev -w web -- --host` and open `http://<your-laptop-ip>:5173` on the phone (same Wi-Fi). Browsers only allow camera access on `https://` or `localhost`, so to go live from a phone use a tunnel (e.g. `cloudflared tunnel --url http://localhost:5173`).

---

## What's built

**Buyers**
- Phone OTP login, onboarding (18+ confirmation, interests, delivery address)
- Home: live now, "Starting at ₹1", upcoming shows, category filter, search
- **Live room**: video, real-time bidding with a server-synced countdown, custom bids, late-bid protection, sudden death, chat, Buy Now, "You won!" moment, outbid alerts
- Wallet: top-up (Razorpay or dev), money held while you're the top bidder, history
- Orders: timeline, tracking, confirm delivery, report a problem (dispute), rate the seller, cancel and refund if the seller ships late
- Collection, following, notifications, seller profiles with reviews

**Sellers**
- Application with PAN/GSTIN/bank/pickup address → admin approval (founding 0% or standard 8%)
- Show scheduling, cover photo, run sheet (auction / sudden death / Buy Now, reorder, photos)
- **Studio**: camera, start lots with a timer, sudden-death toggle, Quick lot, pinned message, chat with mute, live stats, end show
- Fulfilment: one pack list per buyer, address copy, tracking entry, ship-by deadline, disputes
- Earnings: in escrow, ready for payout, payout history

**Admin / Trust & Safety**
- Overview: GMV, commission, GST, TDS, escrow
- Seller approvals, suspension
- Live monitoring with a **kill switch**
- Disputes: refund or reject, strike the seller
- Late orders, user bans, payouts (record the UTR)

**Rules built into the engine**
- Bid steps: under ₹500 +₹10 · ₹500–2,000 +₹50 · ₹2,000–10,000 +₹100 · over ₹10,000 +₹500
- Late-bid protection: a bid in the last 5 seconds resets the timer to 5 seconds (not in sudden death)
- The server decides everything: bid order, deadline and winner. Bids are processed one at a time per lot.
- A bid **reserves** money (bid + shipping if it's the buyer's first win in the show). If outbid it's released; on a win it's captured into escrow. A wallet can never be over-committed across lots or shows.
- Exposure-based bid limit: active holds plus unsettled orders may not exceed ₹25,000 for a new account, or ₹1,00,000 once 3 orders are delivered (admins can set a per-user limit). Applies to bids, max bids, wins and Buy Now.
- Only one live lot per show; no bidding on your own items; 18+ and an address are required
- Chat hides phone numbers, UPI IDs and links ("keep deals on Boli") and filters abuse (English + Hinglish)
- Escrow release: commission (on item value), 18% GST on the commission, and 0.1% TDS are split out automatically through a **double-entry ledger**
- Jobs: auto-complete after the 48-hour dispute window, auto-deliver after 10 days shipped (until courier webhooks exist), late-shipping flags with seller strikes

---

## Architecture

```
web/  (React 19 + Vite + Tailwind, mobile-first PWA)
  │  REST /api/*             Socket.IO (bids, chat, lot events)        LiveKit (WebRTC video)
  ▼                                    ▼                                     ▼
server/  (Node + Express 5 + Socket.IO)                         LiveKit server / LiveKit Cloud
  ├─ services/auction.ts   ← the auction engine (in-memory live state + per-lot locks)
  ├─ services/ledger.ts    ← double-entry money ledger (every txn sums to zero)
  ├─ services/wallet.ts    ← balance / holds / top-ups
  ├─ services/orders.ts    ← bundled orders, escrow release, refunds
  ├─ services/jobs.ts      ← escrow release, late shipping, auto-delivery
  ├─ routes/*              ← auth, me, public, wallet, orders, seller, admin, uploads
  └─ db/schema.sql         ← Postgres schema (PGlite in dev, Postgres in prod)
```

- **Money** is stored as integer paise everywhere. Balances come only from the ledger.
- **Video**: LiveKit (open source, sub-second latency, which fair bidding needs). Without config the app still works; the host sees a local camera preview.
- **Scaling note**: live auction state lives in one server process. That's fine for an MVP (hundreds of concurrent shows). To run several servers, move live lot state and locks to Redis and use the Socket.IO Redis adapter.

## Tests

```bash
npm test          # 21 tests: auction engine + end-to-end API flow
npm run typecheck
```

They cover bid rules, holds, outbid release, anti-snipe, sudden death, parallel bids (no wallet over-commit), shipping once per show, Buy Now stock, the new-user cap, escrow split (commission/GST/TDS), refunds, disputes, seller onboarding, payouts, image validation, and that the ledger always balances.

Load test against a running dev server (after a seller goes live and starts a lot):

```bash
npm run sim -w server -- <showId> 50
```

---

## Configuration

See [.env.example](.env.example). All optional for local dev.

| Integration | Status | What you need |
|---|---|---|
| Live video | Built (LiveKit) | `LIVEKIT_URL/API_KEY/API_SECRET` (LiveKit Cloud or self-hosted; local: `brew install livekit && livekit-server --dev`, key `devkey`, secret `secret`) |
| Payments | Built (Razorpay Orders + Checkout + webhook) | Razorpay account → test keys first, then live keys after KYC |
| SMS OTP | Stub | MSG91 (or similar) + DLT-registered template. Production refuses OTP until wired in `routes/auth.ts`. |
| Shipping labels | Manual tracking entry | Shiprocket API for labels, pickup and delivery webhooks |
| Seller KYC | Manual admin review | KYC vendor (HyperVerge / IDfy / Digio) for PAN + bank penny-drop |
| Image storage | Local disk | S3 / Cloudflare R2 |
| Push / WhatsApp | In-app notifications + Web Push (VAPID; on when `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY` are set) | WhatsApp provider (Gupshup / Interakt) |

## Deploying (outline)

1. Postgres (Neon / Supabase / AWS RDS **Mumbai region**) → set `DATABASE_URL`.
2. `npm run build` (builds `web/dist`), then run the server with `NODE_ENV=production WEB_DIST_DIR=../web/dist JWT_SECRET=... npm start` on Render / Railway / a VM. One process serves the API, Socket.IO and the web app.
3. LiveKit Cloud project → set the LIVEKIT_* values.
4. Razorpay keys + a webhook to `https://<domain>/api/webhooks/razorpay` (events `payment.captured`, `order.paid`).
5. HTTPS domain (required for camera access and Razorpay).
6. Operator details (production refuses to boot or migrate without them): `COMPANY_LEGAL_NAME`, `COMPANY_ADDRESS`, `SUPPORT_EMAIL`, `GRIEVANCE_OFFICER_NAME`, `GRIEVANCE_OFFICER_EMAIL`. Optional: `COMPANY_CIN`, `COMPANY_GSTIN`, `SUPPORT_PHONE`, `GRIEVANCE_OFFICER_PHONE`. They appear on the legal pages, receipts and seller statements. See `docs/launch-checklist.md` for everything outside the code.

---

## ⚠️ Before taking real money (must-do)

These are business and legal items, not code bugs. Confirm each with a CA and a lawyer.

1. **The wallet model.** The MVP keeps buyer money as a prepaid balance. A stored-value wallet on a marketplace can fall under RBI's **Prepaid Payment Instrument (PPI)** rules, which need a licence. Before launch, switch "reserve on bid" to **UPI Reserve Pay** (block funds in the buyer's bank, debit on win; Razorpay has early access) and/or card pre-auth, with escrow settlement through Razorpay Route. The engine's hold/capture design maps directly onto this. Refunds should go back to the original payment method.
2. **GST for sellers.** Interstate sales generally need a GSTIN; casual collectors are a grey area. Confirm GST TCS (Sec 52) and TDS (Sec 194-O / 393) handling.
3. **BIS for toys.** Toys sold in India need the BIS mark (Toys QCO). Get a legal view on resale of imported diecast and cards; sellers must declare where items come from.
4. **No gambling mechanics.** No mystery boxes, spin wheels or pack "breaks" (India's 2025 online gaming law). Giveaways must be free to enter.
5. **Prohibited items.** Antiques over 100 years old (needs a licence), wildlife products, fakes. This is enforced through seller terms and moderation.
6. **DPDP Act.** Privacy policy, consent, data deletion requests.

## Next up (roadmap)

- UPI Reserve Pay holds and refunds to the original payment method (see above)
- Shiprocket labels and delivery webhooks; SMS OTP; KYC vendor
- Redis for multi-server scale; FCM / WhatsApp notifications
- Auto-bid (max bid), hidden reserve price, OBS/RTMP for a second camera, AI listing from a photo
- Native Android app (React Native) on the same API
