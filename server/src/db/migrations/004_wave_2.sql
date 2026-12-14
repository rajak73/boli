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
