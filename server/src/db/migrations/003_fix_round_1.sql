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
