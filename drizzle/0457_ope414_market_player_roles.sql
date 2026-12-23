-- OPE-414 (rework) — market_players gains the three dimensions ratified by John
-- on 2026-08-16 (comment b774d11e) and required by the review of 2026-08-20
-- (comment 956a6e13). Reopened 2026-12-22 because none of them had been built.
--
-- The motivating row is newenglandcraftfairs.com, which is three things at once:
--   * a SERP RIVAL       — it out-ranks us on Maine craft-fair terms;
--   * a SUPPLIER         — it is our own promoter 83b08b6b-… (New England Craft
--                          Fairs), the source of our events at its shows;
--   * an UNRELIABLE source — frozen at 2024, last synced 2026-01-27, so the 2026
--                          dates we took from it carry dates_confirmed = false.
-- A scalar `relationship` files that supplier as a rival and corrupts every
-- rollup built on it. These are orthogonal facts, so each gets its own column:
--
--   roles                  JSON array, a SET of roles (competitor, supplier,
--                          aggregator, partner, citation_source, neutral).
--                          `relationship` stays as the single primary posture
--                          so existing callers and filters keep working.
--   promoter_id            nullable FK → promoters.id, set when `supplier` is
--                          one of the roles. ON DELETE SET NULL: losing the
--                          promoter must not delete the register row.
--   reliability            reliable | stale | unreliable | unknown (NULL =
--                          never assessed — not the same as 'unknown').
--   source_last_synced_at  the last date the site's own content was observed
--                          current (2026-01-27 for the specimen).
--   reliability_checked_at when WE last assessed reliability.
--
-- All readable from market_players alone, without joining to events.
--
-- Backfill: every existing row's roles = [relationship], so the set starts as
-- exactly what the scalar already said. Idempotent: only rows where roles IS NULL.
--
-- Seed: the specimen row is inserted from the promoters table, so on an empty
-- database (CI builds D1 from migrations) the SELECT finds nothing and this is
-- a no-op; on a rerun the NOT EXISTS guard skips it.
--
-- Rollback: the columns are additive and nullable. To undo the seed:
--   DELETE FROM market_players WHERE domain = 'newenglandcraftfairs.com'
--     AND notes LIKE 'OPE-414 seed%';
-- To undo the backfill: UPDATE market_players SET roles = NULL.

ALTER TABLE market_players ADD COLUMN roles TEXT;
ALTER TABLE market_players ADD COLUMN promoter_id TEXT REFERENCES promoters(id) ON DELETE SET NULL;
ALTER TABLE market_players ADD COLUMN reliability TEXT;
ALTER TABLE market_players ADD COLUMN source_last_synced_at INTEGER;
ALTER TABLE market_players ADD COLUMN reliability_checked_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_market_players_promoter ON market_players(promoter_id);
CREATE INDEX IF NOT EXISTS idx_market_players_reliability ON market_players(reliability);

UPDATE market_players SET roles = json_array(relationship) WHERE roles IS NULL;

INSERT INTO market_players (
  id, domain, name, relationship, roles, org_class, type, geo_scope, status,
  promoter_id, reliability, source_last_synced_at, reliability_checked_at,
  notes, created_at, updated_at
)
SELECT
  lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
    substr(lower(hex(randomblob(2))), 2) || '-' ||
    substr('89ab', 1 + (abs(random()) % 4), 1) ||
    substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
  'newenglandcraftfairs.com',
  'New England Craft Fairs',
  'competitor',
  json_array('competitor', 'supplier'),
  'unknown',
  'promoter site',
  'New England',
  'unknown',
  p.id,
  'stale',
  unixepoch('2026-01-27'),
  unixepoch(),
  'OPE-414 seed (2026-12-23): SERP rival on Maine craft-fair terms AND our own promoter; '
    || 'site frozen at 2024, last synced 2026-01-27, so 2026 dates taken from it are unconfirmed. '
    || 'Baseline snapshots/ranks are for the analyst lane (OPE-415).',
  unixepoch(),
  unixepoch()
FROM promoters p
WHERE p.id = '83b08b6b-b23b-4809-85c8-d2985d4081a2'
  AND NOT EXISTS (SELECT 1 FROM market_players WHERE domain = 'newenglandcraftfairs.com');
