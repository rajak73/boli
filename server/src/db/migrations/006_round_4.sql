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
