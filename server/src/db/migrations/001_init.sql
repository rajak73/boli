-- 001_init: the original Boli schema (v1), kept verbatim. Later changes live in 002+.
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
