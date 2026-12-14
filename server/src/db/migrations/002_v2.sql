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
-- Set on reinstatement: strikes before it no longer count towards automatic suspension.
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS reinstated_at TIMESTAMPTZ;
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
