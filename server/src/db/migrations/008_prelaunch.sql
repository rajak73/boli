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
