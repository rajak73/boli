-- Boli schema, LEGACY single-file form = migrations/001_init.sql + 002_v2.sql + 003_fix_round_1.sql + 004_wave_2.sql + 005_round_3.sql + 006_round_4.sql + 007_round_5.sql + 008_prelaunch.sql + 009_round_6.sql + 010_otp_at_rest.sql (kept in sync).
-- The migration runner (db/index.ts) uses migrations/ and ignores this file once numbered migrations exist.
-- TODO(integrator): delete this file once every environment runs the migration runner.
-- All money is stored in paise (1 rupee = 100 paise) as integers.
-- Idempotent: safe to run on every boot.

CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,
  phone       TEXT UNIQUE NOT NULL,
  handle      TEXT UNIQUE NOT NULL,
  name        TEXT NOT NULL DEFAULT '',
  interests   JSONB NOT NULL DEFAULT '[]',
  is_adult    BOOLEAN NOT NULL DEFAULT FALSE,
  onboarded   BOOLEAN NOT NULL DEFAULT FALSE,
  address     JSONB,
  is_admin    BOOLEAN NOT NULL DEFAULT FALSE,
  banned      BOOLEAN NOT NULL DEFAULT FALSE,
  strikes     INT NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS otp_codes (
  phone       TEXT PRIMARY KEY,
  code        TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  attempts    INT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sellers (
  user_id             TEXT PRIMARY KEY REFERENCES users(id),
  store_name          TEXT NOT NULL,
  bio                 TEXT NOT NULL DEFAULT '',
  instagram           TEXT NOT NULL DEFAULT '',
  category            TEXT NOT NULL,
  pan                 TEXT NOT NULL,
  gstin               TEXT,
  bank_account_last4  TEXT NOT NULL,
  bank_ifsc           TEXT NOT NULL,
  pickup_address      JSONB NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending',   -- pending | approved | rejected | suspended
  level               TEXT NOT NULL DEFAULT 'new',       -- new | verified | pro | partner
  founding            BOOLEAN NOT NULL DEFAULT FALSE,
  commission_bps      INT NOT NULL DEFAULT 800,
  rating_sum          INT NOT NULL DEFAULT 0,
  rating_count        INT NOT NULL DEFAULT 0,
  review_note         TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_at         TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS follows (
  follower_id  TEXT NOT NULL REFERENCES users(id),
  seller_id    TEXT NOT NULL REFERENCES sellers(user_id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (follower_id, seller_id)
);

CREATE TABLE IF NOT EXISTS shows (
  id                  TEXT PRIMARY KEY,
  seller_id           TEXT NOT NULL REFERENCES sellers(user_id),
  title               TEXT NOT NULL,
  description         TEXT NOT NULL DEFAULT '',
  category            TEXT NOT NULL,
  thumbnail_url       TEXT,
  scheduled_at        TIMESTAMPTZ NOT NULL,
  status              TEXT NOT NULL DEFAULT 'scheduled', -- scheduled | live | ended | cancelled
  shipping_fee_paise  INT NOT NULL,
  pinned_message      TEXT,
  stopped_by_admin    BOOLEAN NOT NULL DEFAULT FALSE,
  started_at          TIMESTAMPTZ,
  ended_at            TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shows_status_idx ON shows (status, scheduled_at);
CREATE INDEX IF NOT EXISTS shows_seller_idx ON shows (seller_id);

CREATE TABLE IF NOT EXISTS show_reminders (
  user_id  TEXT NOT NULL REFERENCES users(id),
  show_id  TEXT NOT NULL REFERENCES shows(id),
  PRIMARY KEY (user_id, show_id)
);

CREATE TABLE IF NOT EXISTS lots (
  id                   TEXT PRIMARY KEY,
  show_id              TEXT NOT NULL REFERENCES shows(id),
  position             INT NOT NULL,
  title                TEXT NOT NULL,
  description          TEXT NOT NULL DEFAULT '',
  condition            TEXT NOT NULL DEFAULT '',
  image_url            TEXT,
  type                 TEXT NOT NULL,                    -- auction | sudden_death | buy_now
  start_price_paise    INT NOT NULL DEFAULT 100,
  buy_now_price_paise  INT,
  quantity             INT NOT NULL DEFAULT 1,
  quantity_sold        INT NOT NULL DEFAULT 0,
  timer_seconds        INT NOT NULL DEFAULT 20,
  status               TEXT NOT NULL DEFAULT 'pending',  -- pending | live | sold | unsold | sold_out | cancelled
  winner_id            TEXT REFERENCES users(id),
  final_price_paise    INT,
  bid_count            INT NOT NULL DEFAULT 0,
  started_at           TIMESTAMPTZ,
  ended_at             TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lots_show_idx ON lots (show_id, position);

CREATE TABLE IF NOT EXISTS bids (
  id            TEXT PRIMARY KEY,
  lot_id        TEXT NOT NULL REFERENCES lots(id),
  user_id       TEXT NOT NULL REFERENCES users(id),
  amount_paise  INT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bids_lot_idx ON bids (lot_id, created_at);
CREATE INDEX IF NOT EXISTS bids_user_idx ON bids (user_id);

-- Money reserved while a user is the top bidder. Released when outbid, captured on win.
CREATE TABLE IF NOT EXISTS wallet_holds (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  lot_id        TEXT NOT NULL REFERENCES lots(id),
  amount_paise  INT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active',          -- active | released | captured
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wallet_holds_user_idx ON wallet_holds (user_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS wallet_holds_active_uniq ON wallet_holds (user_id, lot_id) WHERE status = 'active';

-- Double-entry ledger: every transaction's entries sum to zero.
CREATE TABLE IF NOT EXISTS ledger_txns (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  ref_type    TEXT NOT NULL,
  ref_id      TEXT NOT NULL,
  memo        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ledger_entries (
  id            BIGSERIAL PRIMARY KEY,
  txn_id        TEXT NOT NULL REFERENCES ledger_txns(id),
  account       TEXT NOT NULL,
  amount_paise  BIGINT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ledger_entries_account_idx ON ledger_entries (account);
CREATE INDEX IF NOT EXISTS ledger_entries_txn_idx ON ledger_entries (txn_id);

CREATE TABLE IF NOT EXISTS topups (
  id                   TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL REFERENCES users(id),
  amount_paise         INT NOT NULL,
  provider             TEXT NOT NULL,                    -- razorpay | dev
  provider_order_id    TEXT UNIQUE,
  provider_payment_id  TEXT,
  status               TEXT NOT NULL DEFAULT 'created',  -- created | paid | failed
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_at              TIMESTAMPTZ
);

-- One order per (show, buyer): every win in a show ships in one parcel, shipping charged once.
CREATE TABLE IF NOT EXISTS orders (
  id                 TEXT PRIMARY KEY,
  show_id            TEXT NOT NULL REFERENCES shows(id),
  buyer_id           TEXT NOT NULL REFERENCES users(id),
  seller_id          TEXT NOT NULL REFERENCES sellers(user_id),
  status             TEXT NOT NULL DEFAULT 'paid',  -- paid | packed | shipped | delivered | disputed | completed | refunded
  items_total_paise  INT NOT NULL DEFAULT 0,
  shipping_paise     INT NOT NULL DEFAULT 0,
  total_paise        INT NOT NULL DEFAULT 0,
  commission_bps     INT NOT NULL,
  commission_paise   INT,
  gst_paise          INT,
  tds_paise          INT,
  seller_net_paise   INT,
  shipping_address   JSONB,
  carrier            TEXT,
  tracking_number    TEXT,
  sla_flagged        BOOLEAN NOT NULL DEFAULT FALSE,
  paid_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  ship_by            TIMESTAMPTZ,
  packed_at          TIMESTAMPTZ,
  shipped_at         TIMESTAMPTZ,
  delivered_at       TIMESTAMPTZ,
  completed_at       TIMESTAMPTZ,
  refunded_at        TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (show_id, buyer_id)
);
CREATE INDEX IF NOT EXISTS orders_buyer_idx ON orders (buyer_id, created_at);
CREATE INDEX IF NOT EXISTS orders_seller_idx ON orders (seller_id, status);

CREATE TABLE IF NOT EXISTS order_items (
  id           TEXT PRIMARY KEY,
  order_id     TEXT NOT NULL REFERENCES orders(id),
  lot_id       TEXT NOT NULL REFERENCES lots(id),
  title        TEXT NOT NULL,
  image_url    TEXT,
  price_paise  INT NOT NULL,
  kind         TEXT NOT NULL,                             -- auction | buy_now
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_items_order_idx ON order_items (order_id);

CREATE TABLE IF NOT EXISTS disputes (
  id               TEXT PRIMARY KEY,
  order_id         TEXT UNIQUE NOT NULL REFERENCES orders(id),
  opened_by        TEXT NOT NULL REFERENCES users(id),
  reason           TEXT NOT NULL,                         -- not_received | not_as_described | damaged | counterfeit | other
  details          TEXT NOT NULL DEFAULT '',
  evidence_url     TEXT,
  status           TEXT NOT NULL DEFAULT 'open',          -- open | refunded | rejected
  resolution_note  TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at      TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS reviews (
  order_id    TEXT PRIMARY KEY REFERENCES orders(id),
  buyer_id    TEXT NOT NULL REFERENCES users(id),
  seller_id   TEXT NOT NULL REFERENCES sellers(user_id),
  rating      INT NOT NULL,
  comment     TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notifications (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  kind        TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  link        TEXT,
  read        BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS payouts (
  id            TEXT PRIMARY KEY,
  seller_id     TEXT NOT NULL REFERENCES sellers(user_id),
  amount_paise  INT NOT NULL,
  reference     TEXT NOT NULL,
  created_by    TEXT NOT NULL REFERENCES users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id          TEXT PRIMARY KEY,
  show_id     TEXT NOT NULL REFERENCES shows(id),
  user_id     TEXT REFERENCES users(id),
  text        TEXT NOT NULL,
  system      BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_show_idx ON chat_messages (show_id, created_at);

CREATE TABLE IF NOT EXISTS show_mutes (
  show_id  TEXT NOT NULL REFERENCES shows(id),
  user_id  TEXT NOT NULL REFERENCES users(id),
  PRIMARY KEY (show_id, user_id)
);

CREATE TABLE IF NOT EXISTS strikes (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  reason      TEXT NOT NULL,
  ref_id      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 002_v2: Boli v2 (audit fixes + launch features). Every statement is idempotent, so this file is
-- safe to re-run and safe on databases created from the old schema.sql. Works on Postgres and PGlite.

-- ---------------------------------------------------------------- users
-- token_version: bumped on ban / "log out everywhere"; JWTs carry it as `tv`.
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INT NOT NULL DEFAULT 0;
-- Last client IP seen (shill signal: compared with bidder IPs on the seller's lots).
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_ip TEXT;

-- ---------------------------------------------------------------- sellers
-- Full bank account number, AES-256-GCM encrypted (lib/crypto.ts). Only the admin reveal decrypts it.
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS bank_account_enc TEXT;
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS bank_account_name TEXT NOT NULL DEFAULT '';
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS suspended_reason TEXT;
-- The seller's default shipping fee for new shows (NULL = platform default).
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS shipping_fee_paise INT;

-- ---------------------------------------------------------------- lots
-- status values: pending | live | sold | unsold | sold_out | cancelled
--              | withdrawn (Buy Now pulled after some sales) | settlement_failed (sale could not be booked)
-- (lots.status has no CHECK constraint, so the new values need no DDL.)
ALTER TABLE lots ADD COLUMN IF NOT EXISTS relisted_from TEXT;

-- ---------------------------------------------------------------- bids
ALTER TABLE bids ADD COLUMN IF NOT EXISTS ip TEXT;
-- Client-generated id per tap: the same (user, request_id) never creates a second bid.
ALTER TABLE bids ADD COLUMN IF NOT EXISTS request_id TEXT;
-- Placed by the engine on the user's behalf (auto-bid / max bid).
ALTER TABLE bids ADD COLUMN IF NOT EXISTS auto BOOLEAN NOT NULL DEFAULT FALSE;
CREATE UNIQUE INDEX IF NOT EXISTS bids_user_request_uniq ON bids (user_id, request_id) WHERE request_id IS NOT NULL;

-- ---------------------------------------------------------------- wallet_holds
-- The shipping part of amount_paise. When the user's order for the show is created, the shipping
-- part of their other active holds in that show is dropped (shipping is charged once per show).
ALTER TABLE wallet_holds ADD COLUMN IF NOT EXISTS shipping_paise INT NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS wallet_holds_lot_active_idx ON wallet_holds (lot_id) WHERE status = 'active';

-- ---------------------------------------------------------------- orders
-- One OPEN order per (show, buyer). A refunded order no longer blocks a new one (e.g. a mid-show
-- refund must not void the buyer's later wins in that show).
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_show_id_buyer_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS orders_show_buyer_open_uniq ON orders (show_id, buyer_id) WHERE status <> 'refunded';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS refunded_paise INT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancel_reason TEXT;
-- admin | seller | buyer | system
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_by TEXT;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_refunded_range' AND conrelid = 'orders'::regclass) THEN
    ALTER TABLE orders ADD CONSTRAINT orders_refunded_range CHECK (refunded_paise >= 0 AND refunded_paise <= total_paise);
  END IF;
END $$;

-- ---------------------------------------------------------------- disputes
-- The order status before the dispute, restored when the dispute is rejected.
ALTER TABLE disputes ADD COLUMN IF NOT EXISTS prev_status TEXT;
ALTER TABLE disputes ADD COLUMN IF NOT EXISTS evidence_urls JSONB NOT NULL DEFAULT '[]';
ALTER TABLE disputes ADD COLUMN IF NOT EXISTS seller_response TEXT;
ALTER TABLE disputes ADD COLUMN IF NOT EXISTS refund_paise INT;

-- ---------------------------------------------------------------- admin audit log
CREATE TABLE IF NOT EXISTS admin_actions (
  id           TEXT PRIMARY KEY,
  actor_id     TEXT,                                     -- admin user id, or 'system' for automatic actions
  action       TEXT NOT NULL,
  target_type  TEXT NOT NULL,
  target_id    TEXT,
  details      JSONB NOT NULL DEFAULT '{}',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_actions_created_idx ON admin_actions (created_at DESC);
CREATE INDEX IF NOT EXISTS admin_actions_target_idx ON admin_actions (target_type, target_id, created_at DESC);

-- ---------------------------------------------------------------- wallet withdrawals (to UPI)
CREATE TABLE IF NOT EXISTS withdrawals (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  amount_paise  INT NOT NULL CHECK (amount_paise > 0),
  upi_id        TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending',         -- pending | paid | rejected
  reference     TEXT,                                    -- UPI / bank UTR, set when paid
  note          TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at   TIMESTAMPTZ,
  resolved_by   TEXT REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS withdrawals_user_idx ON withdrawals (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS withdrawals_status_idx ON withdrawals (status, created_at);

-- ---------------------------------------------------------------- auto-bids (max bid / proxy bidding)
CREATE TABLE IF NOT EXISTS auto_bids (
  lot_id      TEXT NOT NULL REFERENCES lots(id),
  user_id     TEXT NOT NULL REFERENCES users(id),
  max_paise   INT NOT NULL CHECK (max_paise > 0),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),        -- reset when the max changes (ties go to the earliest)
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (lot_id, user_id)
);
CREATE INDEX IF NOT EXISTS auto_bids_user_idx ON auto_bids (user_id);

-- ---------------------------------------------------------------- watchlist ("Save" a lot)
CREATE TABLE IF NOT EXISTS watchlist (
  user_id     TEXT NOT NULL REFERENCES users(id),
  lot_id      TEXT NOT NULL REFERENCES lots(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, lot_id)
);
CREATE INDEX IF NOT EXISTS watchlist_lot_idx ON watchlist (lot_id);

-- ---------------------------------------------------------------- payouts
-- A bank reference (UTR) identifies exactly one transfer: never record it twice.
CREATE UNIQUE INDEX IF NOT EXISTS payouts_reference_uniq ON payouts (reference);
CREATE INDEX IF NOT EXISTS payouts_seller_idx ON payouts (seller_id, created_at DESC);

-- ---------------------------------------------------------------- lookup indexes (FLOWS-16, PROD-12)
-- Go-live fan-out and follower counts.
CREATE INDEX IF NOT EXISTS follows_seller_idx ON follows (seller_id);
CREATE INDEX IF NOT EXISTS show_reminders_show_idx ON show_reminders (show_id);
-- Seller profile reviews.
CREATE INDEX IF NOT EXISTS reviews_seller_idx ON reviews (seller_id, created_at DESC);
-- Background jobs: escrow release, auto-delivery, late shipping, auto-refund, ship-by sweeper.
CREATE INDEX IF NOT EXISTS orders_delivered_idx ON orders (delivered_at) WHERE status = 'delivered';
CREATE INDEX IF NOT EXISTS orders_shipped_idx ON orders (shipped_at) WHERE status = 'shipped';
CREATE INDEX IF NOT EXISTS orders_open_shipby_idx ON orders (ship_by) WHERE status IN ('paid', 'packed');
CREATE INDEX IF NOT EXISTS orders_show_idx ON orders (show_id);
-- Strike windows (once per day, auto-suspend after N in 30 days).
CREATE INDEX IF NOT EXISTS strikes_user_idx ON strikes (user_id, created_at DESC);
-- Boot recovery / orphan sweeps look for live lots.
CREATE INDEX IF NOT EXISTS lots_live_idx ON lots (status) WHERE status = 'live';
-- Admin queues.
CREATE INDEX IF NOT EXISTS disputes_status_idx ON disputes (status, created_at);
CREATE INDEX IF NOT EXISTS shows_live_started_idx ON shows (started_at) WHERE status = 'live';

-- 003_fix_round_1: fix round 1 (engine + money). Every statement is idempotent, so this file is safe to
-- re-run and safe on databases created from the old schema.sql. Works on Postgres and PGlite.

-- ---------------------------------------------------------------- disputes (MONEY-10)
-- An order may be disputed again after a dispute was rejected (e.g. "not received" rejected, then the
-- parcel arrives damaged): only one OPEN dispute per order.
ALTER TABLE disputes DROP CONSTRAINT IF EXISTS disputes_order_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS disputes_order_open_uniq ON disputes (order_id) WHERE status = 'open';
-- Latest dispute of an order (order views show the most recent one).
CREATE INDEX IF NOT EXISTS disputes_order_idx ON disputes (order_id, created_at DESC);

-- ---------------------------------------------------------------- Buy Now request idempotency
-- One row per (buyer, client request id), written in the purchase's own transaction. A retry of a Buy Now
-- whose answer was lost (BUSY, timeout, restart) returns the stored result instead of buying again.
CREATE TABLE IF NOT EXISTS purchase_requests (
  user_id     TEXT NOT NULL REFERENCES users(id),
  request_id  TEXT NOT NULL,
  lot_id      TEXT NOT NULL REFERENCES lots(id),
  qty         INT NOT NULL,
  result      JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, request_id)
);
CREATE INDEX IF NOT EXISTS purchase_requests_created_idx ON purchase_requests (created_at);

-- ---------------------------------------------------------------- withdrawals
-- A bank reference (UTR) identifies exactly one transfer: never record it on two withdrawals.
-- Skipped (with a warning) if old data already has duplicates, so the migration never blocks a deploy;
-- the routes still check for duplicates before writing.
DO $$
BEGIN
  IF to_regclass('withdrawals_reference_uniq') IS NULL THEN
    IF EXISTS (
      SELECT 1 FROM withdrawals WHERE reference IS NOT NULL GROUP BY reference HAVING COUNT(*) > 1
    ) THEN
      RAISE WARNING 'withdrawals has duplicate references; withdrawals_reference_uniq was not created';
    ELSE
      CREATE UNIQUE INDEX withdrawals_reference_uniq ON withdrawals (reference) WHERE reference IS NOT NULL;
    END IF;
  END IF;
END $$;

-- 004_wave_2: launch features (bid exposure limits, trust signals, show reports, web push).
-- Every statement is idempotent, so this file is safe to re-run and safe on databases created from the old
-- schema.sql. Works on Postgres and PGlite.

-- ---------------------------------------------------------------- bid exposure limits (A)
-- Admin override of a user's exposure limit (paise). NULL = the default rule (new vs trusted account).
ALTER TABLE users ADD COLUMN IF NOT EXISTS bid_limit_paise INT;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_bid_limit_nonneg' AND conrelid = 'users'::regclass) THEN
    ALTER TABLE users ADD CONSTRAINT users_bid_limit_nonneg CHECK (bid_limit_paise IS NULL OR bid_limit_paise >= 0);
  END IF;
END $$;

-- ---------------------------------------------------------------- trust signals (F)
-- The client's device id (a random UUID kept in localStorage) on every bid, for shill-bidding review.
ALTER TABLE bids ADD COLUMN IF NOT EXISTS device_id TEXT;
CREATE INDEX IF NOT EXISTS bids_device_idx ON bids (device_id) WHERE device_id IS NOT NULL;

-- Which devices and IPs each account has used (updated on login and on every socket connect).
CREATE TABLE IF NOT EXISTS user_devices (
  user_id     TEXT NOT NULL REFERENCES users(id),
  device_id   TEXT NOT NULL,
  first_ip    TEXT,
  last_ip     TEXT,
  first_seen  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, device_id)
);
-- "Who else uses this device / IP" lookups for the admin live view.
CREATE INDEX IF NOT EXISTS user_devices_device_idx ON user_devices (device_id);
CREATE INDEX IF NOT EXISTS user_devices_last_ip_idx ON user_devices (last_ip);
CREATE INDEX IF NOT EXISTS user_devices_first_ip_idx ON user_devices (first_ip);

-- "Report this show" from the live room. Reviewed by admins (audited).
CREATE TABLE IF NOT EXISTS reports (
  id           TEXT PRIMARY KEY,
  show_id      TEXT NOT NULL REFERENCES shows(id),
  reporter_id  TEXT NOT NULL REFERENCES users(id),
  reason       TEXT NOT NULL,                            -- fake_bidding | counterfeit | abuse | misleading | other
  details      TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'open',             -- open | reviewed
  review_note  TEXT,
  reviewed_by  TEXT REFERENCES users(id),
  reviewed_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reports_status_idx ON reports (status, created_at DESC);
CREATE INDEX IF NOT EXISTS reports_show_idx ON reports (show_id, created_at DESC);
-- Per-reporter rate limit (5 per hour) is counted from here.
CREATE INDEX IF NOT EXISTS reports_reporter_idx ON reports (reporter_id, created_at DESC);

-- ---------------------------------------------------------------- web push (G)
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  endpoint      TEXT NOT NULL UNIQUE,
  p256dh        TEXT NOT NULL,
  auth          TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON push_subscriptions (user_id);

-- "Starts in 15 minutes" pushes: at most one per (show, user), even across restarts and job overlaps.
CREATE TABLE IF NOT EXISTS show_push_sent (
  show_id  TEXT NOT NULL REFERENCES shows(id),
  user_id  TEXT NOT NULL REFERENCES users(id),
  sent_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (show_id, user_id)
);

-- 005_round_3: launch completeness (legal pages, consent, paperwork, data rights).
-- Every statement is idempotent, so this file is safe to re-run and safe on databases created from the old
-- schema.sql. Works on Postgres and PGlite.

-- ---------------------------------------------------------------- consent and account deletion (DPDP Act 2023)
-- Which version of the Terms and Privacy Policy the user accepted at sign-in, and when (POST /api/auth/otp/verify
-- with acceptedTermsVersion). NULL = never recorded (accounts from before round 3).
ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_version TEXT;
-- Set when the user deleted their account (DELETE /api/me). The row is anonymised but kept: orders, the ledger
-- and the audit log must be retained for 8 years under tax law and point at it.
ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

-- ---------------------------------------------------------------- seller business details (E-Commerce Rules 2020)
-- The seller's legal name (person or business, as on PAN/GST), shown to buyers with the GSTIN and the pickup
-- city/state/pincode. NULL for sellers who applied before round 3 (screens fall back to the store name);
-- POST /api/seller/apply requires it for new applications.
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS legal_name TEXT;
-- Which version of the Seller Terms the seller accepted when applying, and when.
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS seller_terms_version TEXT;
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS seller_terms_accepted_at TIMESTAMPTZ;
-- sellers.status values: pending | approved | rejected | suspended | closed
-- ('closed' = the seller deleted their account; hidden from buyers like a suspended seller).
-- (sellers.status has no CHECK constraint, so the new value needs no DDL.)

-- ---------------------------------------------------------------- monthly seller statements
-- GET /api/seller/statements?month=YYYY-MM lists a seller's orders whose escrow was released in that IST month.
CREATE INDEX IF NOT EXISTS orders_seller_completed_idx ON orders (seller_id, completed_at) WHERE status = 'completed';

-- 006_round_4: risk signals for the linked-account check (round 4, B4).
-- Every statement is idempotent, so this file is safe to re-run and safe on databases created from the old
-- schema.sql. Works on Postgres and PGlite.

-- ---------------------------------------------------------------- risk events
-- Per-user security signals that limits and admin alerts are counted from (they survive restarts, unlike the
-- in-memory rate limiter):
--   address_phone        the user changed the phone number on their delivery address (PATCH /api/me; 5 a day)
--   linked_account       a bid, max bid or Buy Now was refused because a phone matched the seller's (ref_id = seller)
--   linked_account_alert admins were alerted about repeated linked_account refusals (at most once a day per user)
-- Kept when the account is deleted (fraud evidence, like bids); never shown to the user.
CREATE TABLE IF NOT EXISTS risk_events (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  kind        TEXT NOT NULL,
  ref_id      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS risk_events_user_kind_idx ON risk_events (user_id, kind, created_at DESC);

-- 007_round_5: unique document numbers (round 5, B1).
-- Every statement is idempotent, so this file is safe to re-run and safe on databases created from the old
-- schema.sql. Works on Postgres and PGlite. Backfills are deterministic: rows are numbered by creation time, ties
-- broken by id in byte order (COLLATE "C", the same on every server whatever its locale).

-- ---------------------------------------------------------------- receipt numbers
-- orders.receipt_no: the serial behind the receipt number "BOLI-R-<receipt_no, at least 6 digits>"
-- (GET /api/orders/:id/receipt; it used to be the first 8 hex characters of the order id, which collide).
-- New orders take the next value of orders_receipt_no_seq (the column default). Orders from before this
-- migration are numbered in (created_at, id) order after any number already given. Gaps are possible (an order
-- insert that rolls back still uses up its number); duplicates are not (unique index).
CREATE SEQUENCE IF NOT EXISTS orders_receipt_no_seq;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS receipt_no BIGINT;
UPDATE orders o SET receipt_no = n.base + n.rn
FROM (
  SELECT id, row_number() OVER (ORDER BY created_at, id COLLATE "C") AS rn,
         (SELECT COALESCE(MAX(receipt_no), 0) FROM orders) AS base
  FROM orders WHERE receipt_no IS NULL
) n
WHERE o.id = n.id;
-- The sequence continues after the highest number in use; a re-run never moves it backwards.
SELECT setval('orders_receipt_no_seq', x.m)
FROM (SELECT MAX(receipt_no) AS m FROM orders) x
WHERE x.m IS NOT NULL
  AND x.m > (SELECT CASE WHEN is_called THEN last_value ELSE last_value - 1 END FROM orders_receipt_no_seq);
ALTER SEQUENCE orders_receipt_no_seq OWNED BY orders.receipt_no;
ALTER TABLE orders ALTER COLUMN receipt_no SET DEFAULT nextval('orders_receipt_no_seq');
ALTER TABLE orders ALTER COLUMN receipt_no SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS orders_receipt_no_key ON orders (receipt_no);

-- ---------------------------------------------------------------- statement numbers
-- sellers.seller_no: the serial behind the statement number "BOLI-S-<YYYYMM>-<seller_no, at least 5 digits>"
-- (GET /api/seller/statements; it used to be the first 6 hex characters of the seller id). Taken from
-- sellers_seller_no_seq when the seller row is created (the first application; a re-application after a
-- rejection keeps it). Existing sellers are numbered in (created_at, user_id) order.
CREATE SEQUENCE IF NOT EXISTS sellers_seller_no_seq;
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS seller_no BIGINT;
UPDATE sellers s SET seller_no = n.base + n.rn
FROM (
  SELECT user_id, row_number() OVER (ORDER BY created_at, user_id COLLATE "C") AS rn,
         (SELECT COALESCE(MAX(seller_no), 0) FROM sellers) AS base
  FROM sellers WHERE seller_no IS NULL
) n
WHERE s.user_id = n.user_id;
SELECT setval('sellers_seller_no_seq', x.m)
FROM (SELECT MAX(seller_no) AS m FROM sellers) x
WHERE x.m IS NOT NULL
  AND x.m > (SELECT CASE WHEN is_called THEN last_value ELSE last_value - 1 END FROM sellers_seller_no_seq);
ALTER SEQUENCE sellers_seller_no_seq OWNED BY sellers.seller_no;
ALTER TABLE sellers ALTER COLUMN seller_no SET DEFAULT nextval('sellers_seller_no_seq');
ALTER TABLE sellers ALTER COLUMN seller_no SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS sellers_seller_no_key ON sellers (seller_no);

-- 008_prelaunch: fixes from the pre-launch audit (docs/prelaunch-audit.md).
-- Every statement is idempotent, so this file is safe to re-run and safe on databases created from the old
-- schema.sql. Works on Postgres and PGlite.

-- ---------------------------------------------------------------- top-up key mode
-- topups.key_mode: which Razorpay keys created the top-up, from the key id's prefix at the time: 'live' (rzp_live_...)
-- or 'test' (rzp_test_...). NULL for dev top-ups and for top-ups from before this migration. A test payment credits
-- the wallet like a real one, so with live keys the preflight fails (✗) and the server warns at boot while paid
-- test-mode top-ups exist: on that database the dry run's test money would be spendable and withdrawable as real
-- wallet balance (firstlaunch-1, deploy-3).
ALTER TABLE topups ADD COLUMN IF NOT EXISTS key_mode TEXT CHECK (key_mode IN ('live', 'test'));

-- 009_round_6: show recap and audience numbers (docs/round-6.md).
-- Every statement is idempotent, so this file is safe to re-run and safe on databases created from the old
-- schema.sql. Works on Postgres and PGlite.

-- ---------------------------------------------------------------- audience
-- Per-show totals only, never who watched: no viewing history is kept about any person.
-- shows.peak_viewers / peak_viewers_at: the most people watching at once while the show was scheduled or live
-- (distinct people as the live counter shows them, the host not counted), and when that was first reached.
-- shows.unique_viewers: how many different people joined while it was scheduled or live (a signed-in person counts
-- once; a guest counts once per connection). Both only ever rise, and a server restart during a show can only
-- make them lower than the truth, never higher.
ALTER TABLE shows ADD COLUMN IF NOT EXISTS peak_viewers INT NOT NULL DEFAULT 0;
ALTER TABLE shows ADD COLUMN IF NOT EXISTS peak_viewers_at TIMESTAMPTZ;
ALTER TABLE shows ADD COLUMN IF NOT EXISTS unique_viewers INT NOT NULL DEFAULT 0;
-- lots.viewers_at_close: people watching when the lot closed (sold or passed). NULL for lots that never ran and
-- for lots closed before this migration.
ALTER TABLE lots ADD COLUMN IF NOT EXISTS viewers_at_close INT;

-- 010_otp_at_rest: login codes encrypted at rest, and a cap on how long one code can be resent.
-- Every statement is idempotent, so this file is safe to re-run and safe on databases created from the old
-- schema.sql. Works on Postgres and PGlite.

-- otp_codes.code now holds the code sealed with DATA_ENCRYPTION_KEY (lib/crypto.ts, "v1.<iv>.<tag>.<ct>"), so a
-- database read or a leaked backup no longer gives live login codes. Rows written before this release hold the
-- plain 6 digits; they expire within OTP_TTL_MINUTES and are still accepted until then.
-- otp_codes.issued_at: when this code was first texted. A resend re-sends the same code (with a fresh expiry)
-- only while the code is younger than OTP_TTL_MINUTES; after that the next request issues a new code, so one
-- code can never be kept alive indefinitely by repeated resends.
ALTER TABLE otp_codes ADD COLUMN IF NOT EXISTS issued_at TIMESTAMPTZ NOT NULL DEFAULT now();
