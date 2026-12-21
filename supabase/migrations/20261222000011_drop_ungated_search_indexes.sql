-- Drop PR #116's ungated search indexes, replaced by
-- idx_mls_listings_search_gated_by_dom / _by_city (20261222000009).
--
-- After 20261222000010 no function matches their predicate any better than
-- the gated pair: search_listings carries the IDX gates and the Commercial
-- Lease exclusion; home_featured uses idx_mls_listings_featured_dom; the bulk
-- loader goes through RLS, whose policy carries the same gates (and PR #130
-- gives it its own covering index). Dropping them saves the write cost of
-- two wide indexes on every sync upsert.
--
-- DROP INDEX takes an ACCESS EXCLUSIVE lock on mls_listings, which would
-- queue site reads behind it while it waits; lock_timeout keeps that wait
-- short. If it times out, re-run: nothing else in this file.

SET LOCAL lock_timeout = '5s';

DROP INDEX IF EXISTS idx_mls_listings_search_by_dom;
DROP INDEX IF EXISTS idx_mls_listings_search_by_city;
