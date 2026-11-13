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
