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
