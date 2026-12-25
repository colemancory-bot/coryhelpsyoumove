-- ═══════════════════════════════════════════════════════════════════════
-- Performance: keep public listing searches off the cold heap, and stop the
-- backfill-media query from scanning all of mls_media
-- ═══════════════════════════════════════════════════════════════════════
-- SYMPTOM (production, 2026-12-08/09): search_listings with no city filter
-- intermittently fails for anon with "canceling statement due to statement
-- timeout" (anon's statement_timeout is 3s). The same call with a city
-- returns faster but still takes 1-2s cold. pg_stat_statements: the
-- search_listings PostgREST call averages 1.1-1.4s (max just under 3s;
-- canceled calls are not recorded), but the identical body runs in 19-60ms
-- once its pages are in shared_buffers.
--
-- MEASURED CAUSE (EXPLAIN (ANALYZE, BUFFERS), read-only, production):
--   1. search_listings touches ~5,500 scattered pages for a 1,000-row
--      all-area search: ~1,200 mls_listings heap pages (1.4 rows per 8KB
--      page; rows carry raw_data) and ~4,000 buffers of mls_media lookups
--      (one heap page per primary photo in a 329MB heap). Cold, each read
--      took 3-14ms on this instance, so a cold all-area search needs 10s+.
--   2. The pages do not stay cached because the backfill-media query in
--      mls-sync (`mls_media.local_url = ''` joined to active winners,
--      ORDER BY modification_timestamp DESC LIMIT limit*40) has no usable
--      index: every run is a parallel seq scan of mls_media (36,619 pages /
--      286MB read) plus an external-merge sort, ~3.6-6.7s. It and its
--      exact-count twin run on 5 cron firings an hour, so ~10 full scans of
--      mls_media per hour flush shared_buffers (224MB) and spend the
--      instance's disk throughput. Since the 2026-05-20 stats reset it has
--      read ~187M blocks (~1.4TB).
--
-- FIX:
--   A. Two covering partial indexes on mls_listings holding every column
--      search_listings reads, limited to the rows it can return (the same
--      four unconditional gates as its WHERE clause, and as
--      idx_mls_listings_featured_dom). ~9.2k rows, ~4MB each, so the
--      `filtered` CTE becomes an index-only scan of a small, hot index
--      instead of ~1,200 random heap reads.
--        * _by_dom  (days_on_market, listing_key): the default sort. An
--          all-area search reads the first 1,000 entries in order and stops.
--        * _by_city (city, days_on_market): area searches read only the
--          entries for the selected towns.
--      is_winner / mlg_can_view are not stored: they appear only in the
--      index predicate, which Postgres accepts for index-only scans.
--      Widest current row of these 28 columns is 604 bytes (all 42.7k rows,
--      2026-12-09), well under the 2,704-byte btree tuple limit. If a
--      column with long free text is ever added to search_listings, do NOT
--      add it here (public_remarks, for one, would break inserts).
--   B. Covering index for the primary-photo lookup (listing_key, "order")
--      INCLUDE (local_url, media_url) WHERE "order" IN (0, 1): the photos
--      CTE in search_listings and home_featured, and the town-page bulk
--      media fetch, become index-only (~13MB index vs the 329MB heap). It
--      has the same key and predicate as idx_mls_media_primary, which it
--      replaces.
--   C. idx_mls_media_needs_local_url (modification_timestamp DESC)
--      INCLUDE (listing_key) WHERE local_url = '': the backfill-media query
--      walks newest-first and stops at its LIMIT; the exact count becomes an
--      index-only scan instead of a heap scan.
--   D. search_listings: guarantee the output order. The final jsonb_agg had
--      no ORDER BY, so the returned array followed whatever order the
--      photo / sqft joins produced. It happens to come out sorted with
--      today's plans, but the indexes above change those plans (a scaled
--      test copy returned unsorted arrays for city, Land and price sorts
--      under the old indexes and sorted ones under the new). app.js renders
--      the array as-is, so the sort is now stated explicitly: the same sort
--      keys as the `filtered` CTE, with l. replaced by f. The rest of the
--      body, including the acreage expression that idx_mls_listings_acreage
--      depends on, is copied unchanged from
--      20261208000001_restrictions_from_raw_fields.sql. Same signature, so
--      CREATE OR REPLACE keeps the grants.
--
-- Index-only scans need the visibility map; mls_listings and mls_media are
-- 100% and 95% all-visible today (autovacuum keeps them there).
--
-- LOCKING: plain CREATE INDEX (migrations run in a transaction, so not
-- CONCURRENTLY) blocks writes to the table while it builds; reads continue.
-- Expect a few minutes of paused sync writes; the crons catch up on their
-- next run. The DROP INDEX is last so its brief exclusive lock on mls_media
-- is held only until commit.

SET LOCAL statement_timeout = '30min';

-- ── A. search_listings: covering indexes on the eligible set ─────────
CREATE INDEX IF NOT EXISTS idx_mls_listings_search_by_dom
  ON mls_listings (days_on_market, listing_key)
  INCLUDE (
    listing_id, address_group_key, list_price, full_address, city,
    property_type, property_sub_type, bedrooms_total, bathrooms_total_integer,
    living_area, living_area_range, lot_size_acres, lot_size_square_feet,
    standard_status, association_fee, latitude, longitude, year_built,
    list_date, modification_timestamp, list_agent_full_name,
    list_office_name, list_office_phone, attribution_contact,
    originating_system_name, restrictions
  )
  WHERE is_winner = true
    AND mlg_can_view = true
    AND standard_status IN ('Active', 'Active Under Contract', 'Pending')
    AND property_type <> 'Residential Lease';

CREATE INDEX IF NOT EXISTS idx_mls_listings_search_by_city
  ON mls_listings (city, days_on_market)
  INCLUDE (
    listing_key, listing_id, address_group_key, list_price, full_address,
    property_type, property_sub_type, bedrooms_total, bathrooms_total_integer,
    living_area, living_area_range, lot_size_acres, lot_size_square_feet,
    standard_status, association_fee, latitude, longitude, year_built,
    list_date, modification_timestamp, list_agent_full_name,
    list_office_name, list_office_phone, attribution_contact,
    originating_system_name, restrictions
  )
  WHERE is_winner = true
    AND mlg_can_view = true
    AND standard_status IN ('Active', 'Active Under Contract', 'Pending')
    AND property_type <> 'Residential Lease';

-- ── C. backfill-media: newest media still missing an R2 copy ─────────
CREATE INDEX IF NOT EXISTS idx_mls_media_needs_local_url
  ON mls_media (modification_timestamp DESC)
  INCLUDE (listing_key)
  WHERE local_url = '';

-- ── B. primary photo lookup, index-only ──────────────────────────────
CREATE INDEX IF NOT EXISTS idx_mls_media_primary_cover
  ON mls_media (listing_key, "order")
  INCLUDE (local_url, media_url)
  WHERE "order" IN (0, 1);

-- ── D. search_listings: explicit output order ────────────────────────
CREATE OR REPLACE FUNCTION search_listings(
  p_cities         text[]  DEFAULT NULL,
  p_property_type  text    DEFAULT NULL,
  p_min_price      numeric DEFAULT NULL,
  p_max_price      numeric DEFAULT NULL,
  p_min_beds       int     DEFAULT NULL,
  p_min_baths      int     DEFAULT NULL,
  p_restrict       text    DEFAULT NULL,
  p_text_query     text    DEFAULT NULL,
  p_sort_key       text    DEFAULT 'daysOnMarket',
  p_sort_dir       text    DEFAULT 'asc',
  p_limit          int     DEFAULT 1000,
  p_min_acres      numeric DEFAULT NULL,
  p_max_acres      numeric DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_text text := nullif(trim(p_text_query), '');
  v_result jsonb;
BEGIN
  WITH filtered AS MATERIALIZED (
    SELECT
      l.listing_key, l.listing_id, l.address_group_key, l.list_price,
      l.full_address, l.city, l.property_type, l.property_sub_type,
      l.bedrooms_total, l.bathrooms_total_integer,
      l.living_area, l.living_area_range,
      l.lot_size_acres, l.lot_size_square_feet,
      l.standard_status, l.association_fee, l.latitude, l.longitude,
      l.year_built, l.days_on_market, l.list_date, l.modification_timestamp,
      l.list_agent_full_name, l.list_office_name, l.list_office_phone,
      l.attribution_contact, l.originating_system_name, l.restrictions
    FROM mls_listings l
    WHERE l.is_winner = true
      AND l.mlg_can_view = true
      AND l.standard_status IN ('Active', 'Active Under Contract', 'Pending')
      AND l.property_type <> 'Residential Lease'
      AND (p_cities IS NULL OR cardinality(p_cities) = 0 OR l.city = ANY(p_cities))
      AND (
        p_property_type IS NULL OR p_property_type = ''
        OR (p_property_type = 'Single Family'
            AND l.property_type IN ('Residential','Single Family Residence'))
        OR (p_property_type = 'Cabin'
            AND coalesce(l.property_sub_type,'') ILIKE '%cabin%')
        OR (p_property_type = 'Multi-Family'
            AND l.property_type IN ('Multifamily','Multi-Family'))
        OR (p_property_type = 'Land'
            AND l.property_type = 'Land')
      )
      AND (p_min_price IS NULL OR l.list_price >= p_min_price)
      AND (p_max_price IS NULL OR l.list_price <= p_max_price)
      AND (p_min_beds  IS NULL OR coalesce(l.bedrooms_total, 0)             >= p_min_beds)
      AND (p_min_baths IS NULL OR coalesce(l.bathrooms_total_integer, 0)    >= p_min_baths)
      AND (
        p_min_acres IS NULL
        OR coalesce(
             nullif(l.lot_size_acres, 0),
             nullif(l.lot_size_square_feet, 0) / 43560.0
           ) >= p_min_acres
      )
      AND (
        p_max_acres IS NULL
        OR coalesce(
             nullif(l.lot_size_acres, 0),
             nullif(l.lot_size_square_feet, 0) / 43560.0
           ) <= p_max_acres
      )
      AND (
        p_restrict IS NULL OR p_restrict = ''
        OR (p_restrict = 'unrestricted'
            AND mls_compute_restrictions(l.restrictions, l.association_fee) = 'unrestricted')
        OR (p_restrict = 'restricted'
            AND mls_compute_restrictions(l.restrictions, l.association_fee) = 'restricted')
      )
      AND (
        v_text IS NULL
        OR (
          coalesce(l.full_address,'') || ' ' ||
          coalesce(l.city,'') || ' ' ||
          coalesce(l.listing_id,'')
        ) ILIKE '%' || v_text || '%'
        OR (
          coalesce(l.full_address,'') || ' ' ||
          coalesce(l.city,'') || ' ' ||
          coalesce(l.listing_id,'')
        ) % v_text
      )
    ORDER BY
      CASE WHEN v_text IS NOT NULL AND p_sort_key = 'relevance'
           THEN similarity(
             coalesce(l.full_address,'') || ' ' || coalesce(l.city,'') || ' ' || coalesce(l.listing_id,''),
             v_text
           ) END DESC,
      CASE WHEN p_sort_key = 'daysOnMarket' AND p_sort_dir = 'asc'  THEN l.days_on_market END ASC NULLS LAST,
      CASE WHEN p_sort_key = 'daysOnMarket' AND p_sort_dir = 'desc' THEN l.days_on_market END DESC NULLS LAST,
      CASE WHEN p_sort_key = 'price' AND p_sort_dir = 'asc'  THEN l.list_price END ASC NULLS LAST,
      CASE WHEN p_sort_key = 'price' AND p_sort_dir = 'desc' THEN l.list_price END DESC NULLS LAST,
      CASE WHEN p_sort_key = 'priceSqft' AND p_sort_dir = 'asc'
           THEN (l.list_price::numeric / NULLIF(l.living_area, 0)) END ASC NULLS LAST,
      CASE WHEN p_sort_key = 'priceSqft' AND p_sort_dir = 'desc'
           THEN (l.list_price::numeric / NULLIF(l.living_area, 0)) END DESC NULLS LAST,
      CASE WHEN p_sort_key = 'priceAcre' AND p_sort_dir = 'asc'
           THEN (l.list_price::numeric / NULLIF(l.lot_size_acres, 0)) END ASC NULLS LAST,
      CASE WHEN p_sort_key = 'priceAcre' AND p_sort_dir = 'desc'
           THEN (l.list_price::numeric / NULLIF(l.lot_size_acres, 0)) END DESC NULLS LAST,
      l.listing_key ASC
    LIMIT GREATEST(p_limit, 1)
  ),
  photos AS (
    SELECT DISTINCT ON (m.listing_key)
      m.listing_key,
      CASE
        WHEN NULLIF(m.local_url, '') IS NOT NULL THEN m.local_url
        WHEN m.media_url NOT LIKE '%mlsgrid.com%' THEN m.media_url
        ELSE NULL
      END AS primary_photo
    FROM mls_media m
    WHERE m.listing_key IN (SELECT listing_key FROM filtered)
      AND m."order" IN (0, 1)
      AND (m.local_url <> '' OR m.media_url NOT LIKE '%mlsgrid.com%')
    ORDER BY m.listing_key, m."order" ASC
  ),
  sqft_overrides AS (
    SELECT
      f.listing_key AS winner_key,
      MAX(sib.living_area) FILTER (
        WHERE (sib.living_area_range IS NULL OR sib.living_area_range = '')
          AND sib.living_area IS NOT NULL
          AND sib.living_area > 0
      ) AS exact_living_area
    FROM filtered f
    JOIN mls_listings sib
      ON sib.address_group_key = f.address_group_key
     AND sib.listing_key <> f.listing_key
     AND sib.mlg_can_view = true
    WHERE f.address_group_key IS NOT NULL
      AND coalesce(f.living_area_range, '') <> ''
    GROUP BY f.listing_key
  )
  SELECT jsonb_build_object(
    'listings', coalesce((
      SELECT jsonb_agg(
        jsonb_build_object(
          'listing_key', f.listing_key,
          'listing_id', f.listing_id,
          'address_group_key', f.address_group_key,
          'list_price', f.list_price,
          'full_address', f.full_address,
          'city', f.city,
          'property_type', f.property_type,
          'property_sub_type', f.property_sub_type,
          'bedrooms_total', f.bedrooms_total,
          'bathrooms_total_integer', f.bathrooms_total_integer,
          'living_area', coalesce(so.exact_living_area, f.living_area),
          'living_area_range',
            CASE WHEN so.exact_living_area IS NOT NULL THEN ''
                 ELSE f.living_area_range END,
          'lot_size_acres', f.lot_size_acres,
          'lot_size_square_feet', f.lot_size_square_feet,
          'standard_status', f.standard_status,
          'association_fee', f.association_fee,
          'latitude', f.latitude,
          'longitude', f.longitude,
          'year_built', f.year_built,
          'days_on_market', f.days_on_market,
          'list_date', f.list_date,
          'modification_timestamp', f.modification_timestamp,
          'list_agent_full_name', f.list_agent_full_name,
          'list_office_name', f.list_office_name,
          'list_office_phone', f.list_office_phone,
          'attribution_contact', f.attribution_contact,
          'originating_system_name', f.originating_system_name,
          'restrictions', f.restrictions,
          'primary_photo', p.primary_photo
        )
        ORDER BY
          CASE WHEN v_text IS NOT NULL AND p_sort_key = 'relevance'
               THEN similarity(
                 coalesce(f.full_address,'') || ' ' || coalesce(f.city,'') || ' ' || coalesce(f.listing_id,''),
                 v_text
               ) END DESC,
          CASE WHEN p_sort_key = 'daysOnMarket' AND p_sort_dir = 'asc'  THEN f.days_on_market END ASC NULLS LAST,
          CASE WHEN p_sort_key = 'daysOnMarket' AND p_sort_dir = 'desc' THEN f.days_on_market END DESC NULLS LAST,
          CASE WHEN p_sort_key = 'price' AND p_sort_dir = 'asc'  THEN f.list_price END ASC NULLS LAST,
          CASE WHEN p_sort_key = 'price' AND p_sort_dir = 'desc' THEN f.list_price END DESC NULLS LAST,
          CASE WHEN p_sort_key = 'priceSqft' AND p_sort_dir = 'asc'
               THEN (f.list_price::numeric / NULLIF(f.living_area, 0)) END ASC NULLS LAST,
          CASE WHEN p_sort_key = 'priceSqft' AND p_sort_dir = 'desc'
               THEN (f.list_price::numeric / NULLIF(f.living_area, 0)) END DESC NULLS LAST,
          CASE WHEN p_sort_key = 'priceAcre' AND p_sort_dir = 'asc'
               THEN (f.list_price::numeric / NULLIF(f.lot_size_acres, 0)) END ASC NULLS LAST,
          CASE WHEN p_sort_key = 'priceAcre' AND p_sort_dir = 'desc'
               THEN (f.list_price::numeric / NULLIF(f.lot_size_acres, 0)) END DESC NULLS LAST,
          f.listing_key ASC
      )
      FROM filtered f
      LEFT JOIN photos p ON p.listing_key = f.listing_key
      LEFT JOIN sqft_overrides so ON so.winner_key = f.listing_key
    ), '[]'::jsonb)
  ) INTO v_result;

  RETURN v_result;
END;
$$;

GRANT EXECUTE ON FUNCTION search_listings(text[], text, numeric, numeric, int, int, text, text, text, text, int, numeric, numeric) TO anon, authenticated;

-- Superseded by idx_mls_media_primary_cover (same key, same predicate).
-- Last statement on purpose: see LOCKING above.
DROP INDEX IF EXISTS idx_mls_media_primary;

-- ── Verify on the live DB ────────────────────────────────────────────
-- Expect "Index Only Scan using idx_mls_listings_search_by_dom" in the
-- filtered CTE and "Index Only Scan using idx_mls_media_primary_cover" in
-- photos, with low "Heap Fetches":
--   EXPLAIN (ANALYZE, BUFFERS)
--   SELECT listing_key, days_on_market FROM mls_listings
--    WHERE is_winner = true AND mlg_can_view = true
--      AND standard_status IN ('Active','Active Under Contract','Pending')
--      AND property_type <> 'Residential Lease'
--    ORDER BY days_on_market, listing_key LIMIT 1000;
