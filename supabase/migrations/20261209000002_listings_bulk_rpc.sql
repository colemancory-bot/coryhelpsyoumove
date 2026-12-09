-- ═══════════════════════════════════════════════════════════════════════
-- listings_bulk(): one index-only call for the site's bulk listing load
-- ═══════════════════════════════════════════════════════════════════════
-- SYMPTOM (production, 2026-12-09): the homepage / town-page console shows
-- "[MLS Grid] Failed to load: canceling statement due to statement timeout".
-- That is MLS_GRID.init() in app.js, which openProp() fires on every property
-- click (Cory's Take and the suggestions read ALL_LISTINGS / TOWN_LISTINGS),
-- and which deep links and the freshness poller also run. Anon's
-- statement_timeout is 3s; every page of the load returned HTTP 500 after
-- 3-4.5s, offset 0 included.
--
-- MEASURED CAUSE (anon curl + EXPLAIN (ANALYZE, BUFFERS), read-only):
--   * init() paged the ~9.2k public winners through PostgREST 1,000 rows at a
--     time, ORDER BY listing_key with OFFSET. No index serves that order on
--     the gated set, so EVERY page heap-fetches all ~9.2k eligible rows
--     (~7.5k buffers, 1.4 rows per 8KB page) and top-N sorts them: ~10 pages
--     x 9.2k scattered heap reads per load. Warm, a page takes 0.4-0.6s;
--     cold (disk reads 3-14ms each on this instance) it passes 3s.
--   * It also selected public_remarks (avg 1.1KB), ~70% of the ~6MB payload,
--     which only the detail panel uses. app.js now loads remarks per listing
--     when a panel opens.
--   * The is_winner=false sibling read (989 rows, attribution only) walks
--     idx_mls_listings_status through ~10.2k rows, discarding the 9.2k
--     winners: 6.2s cold in EXPLAIN ANALYZE.
--
-- FIX:
--   A. Two small covering partial indexes whose predicates are exactly the
--      two anon RLS policies on mls_listings ("Public can read IDX-eligible
--      active winners", 20260424000001, and "... losers for attribution",
--      20260602000002), INCLUDE-ing only the columns the loader returns.
--      Reading them is an index-only scan (mls_listings is ~100%
--      all-visible), so no scattered heap reads.
--        * _bulk_winners: ~9.2k rows, the 28 columns init() maps (the same
--          set as idx_mls_listings_search_by_dom in 20261209000001; widest
--          row 604 bytes on 2026-12-09, well under the 2,704-byte btree
--          tuple limit). Do NOT add public_remarks or any other long free
--          text here: a row over the limit would make the sync's writes fail.
--        * _bulk_siblings: ~1k loser rows, 5 short columns.
--   B. listings_bulk(): SECURITY DEFINER so it can return >1,000 rows in one
--      call (PostgREST caps table reads at 1,000) and read the indexes
--      without RLS. RLS does not apply inside it, so its WHERE clauses
--      repeat ALL SIX gates of each policy verbatim, including the
--      display-yn and mlg_can_use 'IDX' checks (3 four-gate winners lacked
--      IDX on 2026-12-09). Only columns already granted to anon in
--      20260530000001 are returned. One call (~8MB JSON, ~1.6MB on the wire
--      gzipped) instead of ~10 requests totaling ~6MB gzipped.
--
-- MEASURED: the body below runs in 316ms on production with today's indexes
-- (warm, heap path, 15.6k buffers, external sort). On a PGlite copy with
-- 42.7k rows in the same proportions, with these indexes it plans as two
-- Index Only Scans, Heap Fetches 0, no sort, 316 buffers (~2.5MB), and its
-- row counts equal the anon RLS-visible counts.
--
-- app.js calls listings_bulk() and falls back to the (slimmer, keyset-paged)
-- REST reads while this migration is not applied, so the two can deploy in
-- either order.
--
-- LOCKING: plain CREATE INDEX (migration runs in a transaction) blocks writes
-- to mls_listings while it builds (seconds: it reads only the eligible set);
-- reads continue. The sync crons catch up on their next run.

SET LOCAL statement_timeout = '30min';

-- ── A. covering partial indexes on the two anon-visible sets ─────────
CREATE INDEX IF NOT EXISTS idx_mls_listings_bulk_winners
  ON mls_listings (listing_key)
  INCLUDE (
    listing_id, address_group_key, list_price, full_address, city,
    property_type, property_sub_type, bedrooms_total, bathrooms_total_integer,
    living_area, living_area_range, lot_size_acres, lot_size_square_feet,
    standard_status, association_fee, latitude, longitude, year_built,
    days_on_market, modification_timestamp, list_agent_full_name,
    list_office_name, list_office_phone, attribution_contact,
    originating_system_name, restrictions, list_date
  )
  WHERE mlg_can_view = TRUE
    AND is_winner = TRUE
    AND standard_status IN ('Active', 'Active Under Contract', 'Pending')
    AND COALESCE(internet_entire_listing_display_yn, TRUE) = TRUE
    AND 'IDX' = ANY(COALESCE(mlg_can_use, ARRAY['IDX']::TEXT[]))
    AND COALESCE(property_type, '') <> 'Residential Lease';

CREATE INDEX IF NOT EXISTS idx_mls_listings_bulk_siblings
  ON mls_listings (listing_key)
  INCLUDE (address_group_key, listing_id, originating_system_name, attribution_contact)
  WHERE mlg_can_view = TRUE
    AND is_winner = FALSE
    AND standard_status IN ('Active', 'Active Under Contract', 'Pending')
    AND COALESCE(internet_entire_listing_display_yn, TRUE) = TRUE
    AND 'IDX' = ANY(COALESCE(mlg_can_use, ARRAY['IDX']::TEXT[]))
    AND COALESCE(property_type, '') <> 'Residential Lease';

-- ── B. the RPC ───────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION listings_bulk()
RETURNS json
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT json_build_object(
    'listings', COALESCE((
      SELECT json_agg(w ORDER BY w.listing_key)
      FROM (
        SELECT l.listing_id, l.listing_key, l.address_group_key, l.list_price,
               l.full_address, l.city, l.property_type, l.property_sub_type,
               l.bedrooms_total, l.bathrooms_total_integer, l.living_area,
               l.living_area_range, l.lot_size_acres, l.lot_size_square_feet,
               l.standard_status, l.association_fee, l.latitude, l.longitude,
               l.year_built, l.days_on_market, l.modification_timestamp,
               l.list_agent_full_name, l.list_office_name, l.list_office_phone,
               l.attribution_contact, l.originating_system_name, l.restrictions,
               l.list_date
        FROM mls_listings l
        -- Same six gates as the anon winners RLS policy (20260424000001).
        WHERE l.mlg_can_view = TRUE
          AND l.is_winner = TRUE
          AND l.standard_status IN ('Active', 'Active Under Contract', 'Pending')
          AND COALESCE(l.internet_entire_listing_display_yn, TRUE) = TRUE
          AND 'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::TEXT[]))
          AND COALESCE(l.property_type, '') <> 'Residential Lease'
      ) w
    ), '[]'::json),
    'siblings', COALESCE((
      SELECT json_agg(s ORDER BY s.listing_key)
      FROM (
        SELECT l.listing_key, l.address_group_key, l.listing_id,
               l.originating_system_name, l.attribution_contact
        FROM mls_listings l
        -- Same six gates as the anon losers RLS policy (20260602000002).
        WHERE l.mlg_can_view = TRUE
          AND l.is_winner = FALSE
          AND l.standard_status IN ('Active', 'Active Under Contract', 'Pending')
          AND COALESCE(l.internet_entire_listing_display_yn, TRUE) = TRUE
          AND 'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::TEXT[]))
          AND COALESCE(l.property_type, '') <> 'Residential Lease'
      ) s
    ), '[]'::json)
  );
$$;

REVOKE ALL ON FUNCTION listings_bulk() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION listings_bulk() TO anon, authenticated, service_role;

ANALYZE mls_listings;

-- ── Verify after apply ───────────────────────────────────────────────
-- Plan should be two Index Only Scans (heap fetches near 0):
--   EXPLAIN (ANALYZE, BUFFERS) SELECT listings_bulk();   -- or the inner SELECTs
-- Counts must equal what anon can read through RLS:
--   SELECT json_array_length(listings_bulk()->'listings'),
--          json_array_length(listings_bulk()->'siblings');
-- Anon, end to end (expect 200 well under 1s warm):
--   curl -s -o /dev/null -w '%{http_code} %{time_total}\n' --compressed \
--     -X POST -H "apikey: $ANON" -H "Authorization: Bearer $ANON" \
--     -H 'Content-Type: application/json' -d '{}' \
--     https://kzaabnnwjupjqvydiqlz.supabase.co/rest/v1/rpc/listings_bulk
