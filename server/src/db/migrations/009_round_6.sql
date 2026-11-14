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
