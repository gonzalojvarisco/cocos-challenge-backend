-- Baseline (ADR 0003). Intentionally executes no DDL.
--
-- The baseline schema and seed are created by database/database.sql, which is
-- applied before any migration (Docker init script, test setup). This migration
-- exists so that its snapshot (meta/0000_snapshot.json) records the baseline,
-- and later migrations are generated as diffs from it.
--
-- Its SQL was replaced before it was ever applied; never edit it again.
SELECT 1;
