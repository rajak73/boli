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
