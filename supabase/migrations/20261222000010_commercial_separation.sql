-- ═══════════════════════════════════════════════════════════════════════
-- Commercial separation: commercial leases off the public site, commercial
-- sales kept but out of the default browse, and one property type rule for
-- every type filter.
-- ═══════════════════════════════════════════════════════════════════════
-- WHY: the site is residential. The feeds carry commercial anyway, and it was
-- mixed into every list: on 2026-12-21 the anon-visible active winners were
-- 8,981 rows, of which
--   Commercial Lease  150 (Canopy; space for rent, shown as if for sale)
--   Commercial Sale   430 (Canopy 328, CSAR 102)
-- The old type filter also matched the data badly:
--   'Single Family'  matched every Residential row (5,140), condos, townhouses
--                    and CSAR multi-family included;
--   'Multi-Family'   matched property_type 'Multifamily'/'Multi-Family',
--                    which neither feed sends (0 rows);
--   'Townhome / Condo' (homepage hero) matched nothing (0 rows).
--
-- THE RULE (one site type per row, first match wins):
--   property_type Residential Lease / Commercial Lease -> hidden everywhere
--   property_type Commercial Sale                      -> Commercial
--   property_type Land                                 -> Land (even when the
--       sub type says commercial: Canopy 'Unimproved Commercial' 27, CSAR
--       'Land,Commercial...' 18; it is land for sale)
--   property_type Residential Income, or a sub type containing
--       'Multi Family' (CSAR)                           -> Multi-Family
--   sub type containing 'Condominium'                  -> Condo
--   sub type containing 'Townhouse'                    -> Townhouse
--   sub type containing 'Cabin' (CSAR only; Canopy keeps the style in
--       raw_data ArchitecturalStyle, so Canopy cabins stay Single Family)
--                                                      -> Cabin
--   anything else                                      -> Single Family
--
-- THE FILTER (p_property_type of search_listings; the site's type menus):
--   NULL or ''        Single Family, Cabin, Condo, Townhouse, Multi-Family, Land
--                     (8,401 rows; was 8,981 with commercial mixed in)
--   'Single Family'   Single Family, Cabin                 (4,475; was 5,140)
--   'Cabin'           Cabin                                (310; was 318: the
--                     8 'Cabin,Multi Family...' rows are Multi-Family now)
--   'Townhome / Condo' Condo, Townhouse                    (623; was 0)
--   'Multi-Family'    Multi-Family                         (125; was 0)
--   'Land'            Land                                 (3,178; unchanged)
--   'Commercial'      Commercial (sales only; new)         (430)
--   'Condo', 'Townhouse' one site type each                (306, 317)
--   any other value   rows whose site type equals it (none today)
--
-- The same rule lives in app.js (_listingType / _typeFilterSet, the site),
-- supabase/functions/_shared/listing-type.ts (search-alerts) and here.
-- test/listing-types.test.mjs evaluates all three over the live data shapes;
-- change them together.
--
-- WHAT THIS MIGRATION CHANGES
--   1. mls_site_type(property_type, property_sub_type) and
--      mls_type_filter_match(property_type, property_sub_type, filter): new
--      IMMUTABLE SQL helpers. No SECURITY DEFINER and no SET clause, so the
--      planner inlines them into the calling query (as with
--      mls_compute_restrictions); they read no table.
--   2. RLS "Public can read IDX-eligible active winners" and "Public can read
--      IDX-eligible active losers for attribution": + COALESCE(property_type,
--      '') <> 'Commercial Lease', beside the existing Residential Lease
--      predicate. Every other predicate is restated unchanged (ALTER POLICY
--      replaces the whole USING clause). This is what keeps leases out of
--      direct REST reads: the app.js bulk loader and deep links, the
--      og-listings worker and the listing-share function.
--   3. listing_more_facts: the same predicate, because its row gate mirrors
--      the winners policy (its header: change it in the same migration).
--      Body otherwise verbatim from 20261221000001.
--   4. home_featured (homepage "Latest listings"): + the lease predicate, the
--      default-browse type filter and the two IDX display gates below. Body
--      otherwise verbatim from 20260521000010.
--   5. search_listings: + the lease predicate and the two IDX display gates;
--      the type block is replaced by mls_type_filter_match(...); + an
--      optional map box (p_min_lat, p_max_lat, p_min_lng, p_max_lng). Body
--      otherwise verbatim from PR #116 (20261209000001_search_covering_indexes,
--      applied on production), which is 20261208000001's body plus an
--      explicit ORDER BY on the final jsonb_agg. Taking #116's body keeps that
--      ordering fix on production.
--   Apart from search_listings' four new parameters: LANGUAGE, STABLE,
--   SECURITY DEFINER, search_path and grants are unchanged.
--
-- IDX DISPLAY GATES (home_featured, search_listings): both are SECURITY
-- DEFINER and so bypass RLS, but they gated only on is_winner, mlg_can_view,
-- status and Residential Lease. The winners policy also requires
--   COALESCE(internet_entire_listing_display_yn, TRUE) = TRUE   (Canopy Rule 8)
--   'IDX' = ANY(COALESCE(mlg_can_use, ARRAY['IDX']::TEXT[]))     (Canopy Rule 8)
-- so a seller who opted out of internet display, or a row not licensed for
-- IDX, could still come back from these RPCs (3 such rows in a 12-town
-- sample on 2026-12-21). Both now repeat those two predicates verbatim, as
-- listing_more_facts already does. The syncs normally keep such rows at
-- mlg_can_view = false, so this closes a gap rather than changing what most
-- visitors see.
--
-- MAP BOX (search_listings): when p_min_lat, p_max_lat, p_min_lng and
-- p_max_lng are all set, only rows with non-null coordinates inside the box
-- (inclusive) come back. When any one is NULL the box is ignored and the
-- function behaves as before. Seller-opted-out addresses already have NULL
-- coordinates (the syncs mask them, Canopy Rule 7), so they never match a
-- box. A new parameter list would make CREATE OR REPLACE add an overload,
-- and PostgREST named-argument calls would then fail as ambiguous, so the
-- 13-argument function is dropped first (as 20260808000003 did for the
-- 11-argument one). Migrations run in one transaction: the site never sees
-- a missing function. Callers that pass none of the new parameters get the
-- old behavior.
--
-- INDEXES: none added or changed here. On production, PR #116's covering
-- partial indexes (idx_mls_listings_search_by_dom / _by_city) make the
-- filtered CTE an index-only scan. They hold latitude and longitude, so the
-- map box needs no index of its own (about 9k entries, read in index order
-- and filtered on the index tuple). They do NOT hold
-- internet_entire_listing_display_yn or mlg_can_use, so with the IDX gates
-- the planner fetches the heap row for every candidate again, which is the
-- cold-read pattern #116 removed (anon statement_timeout is 3s; checked in
-- PGlite: Index Only Scan becomes Index Scan). Before or with this
-- migration, rebuild those two indexes with the same keys and INCLUDE list
-- and two more predicate lines:
--     AND COALESCE(internet_entire_listing_display_yn, TRUE) = TRUE
--     AND 'IDX' = ANY(COALESCE(mlg_can_use, ARRAY['IDX']::TEXT[]))
-- (new names, create, then drop the old ones, between cron firings). The
-- planner then drops those quals as implied by the predicate and the scan
-- is index-only again, map box included (checked in PGlite). Every other
-- partial index predicate (property_type <> 'Residential Lease') is still
-- implied by the queries.
--
-- NOT CHANGED, ON PURPOSE
--   * The sqft_overrides sibling join (home_featured, search_listings) still
--     reads any mlg_can_view sibling's living_area, as before.
--   * mls_recalc_winner: in 7 dedup groups a Commercial Lease row is the
--     winner over a for-sale row of the same address (6 Commercial Sale, 1
--     Land). Those 7 for-sale listings leave the site with the lease. Fixing
--     that means ranking leases last in the winner pick and backfilling the
--     new winners' R2 photos; a separate change.
--
-- PR NOTES
--   * #116 (applied on production, not merged): this file carries its
--     search_listings body, so applying either order leaves the ORDER BY in
--     place. Its covering indexes need no change.
--   * #117 (not applied): listings_bulk mirrors the six RLS gates and needs
--     AND COALESCE(l.property_type, '') <> 'Commercial Lease' (its partial
--     indexes may keep their predicate). app.js drops lease rows after
--     mapping, so the site stays correct either way.
--
-- VERIFY on the live DB AFTER applying (anon key):
--   SELECT count(*) FROM mls_listings WHERE property_type = 'Commercial Lease';      -> 0
--   SELECT jsonb_array_length(search_listings(p_limit := 20000) -> 'listings');      -> about 8,400
--   SELECT jsonb_array_length(search_listings(p_property_type := 'Commercial', p_limit := 20000) -> 'listings'); -> about 430
--   SELECT jsonb_array_length(search_listings(p_property_type := 'Townhome / Condo', p_limit := 20000) -> 'listings'); -> about 620
--   SELECT count(*) FROM jsonb_array_elements(home_featured(24) -> 'listings') e
--    WHERE e ->> 'property_type' IN ('Commercial Sale', 'Commercial Lease');          -> 0
--   SELECT listing_more_facts('<a Commercial Lease listing_key>');                    -> NULL
--   SELECT jsonb_array_length(search_listings(p_cities := ARRAY['Sylva'], p_limit := 2000) -> 'listings')
--     = (SELECT count(*) FROM mls_listings WHERE city = 'Sylva' AND is_winner
--         AND mls_type_filter_match(property_type, property_sub_type, NULL));       -> true (IDX gates match RLS)
--   SELECT jsonb_array_length(search_listings(p_min_lat := 35.30, p_max_lat := 35.45,
--     p_min_lng := -83.30, p_max_lng := -83.10, p_limit := 2000) -> 'listings');     -> the Sylva-area box only
--   SELECT count(*) FROM pg_proc WHERE proname = 'search_listings';                  -> 1 (no overload)
-- And as service role, to see the split:
--   SELECT mls_site_type(property_type, property_sub_type) t, count(*)
--     FROM mls_listings WHERE is_winner AND mlg_can_view
--      AND standard_status IN ('Active', 'Active Under Contract', 'Pending')
--    GROUP BY 1 ORDER BY 2 DESC;

-- 1. Helpers ──────────────────────────────────────────────────────────────
-- Keep one WHEN per line: test/listing-types.test.mjs reads these bodies.

CREATE OR REPLACE FUNCTION mls_site_type(p_property_type text, p_property_sub_type text)
RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_property_type IN ('Residential Lease', 'Commercial Lease') THEN p_property_type
    WHEN p_property_type = 'Commercial Sale' THEN 'Commercial'
    WHEN p_property_type = 'Land' THEN 'Land'
    WHEN p_property_type = 'Residential Income' OR coalesce(p_property_sub_type, '') ILIKE '%multi family%' THEN 'Multi-Family'
    WHEN coalesce(p_property_sub_type, '') ILIKE '%condominium%' THEN 'Condo'
    WHEN coalesce(p_property_sub_type, '') ILIKE '%townhouse%' THEN 'Townhouse'
    WHEN coalesce(p_property_sub_type, '') ILIKE '%cabin%' THEN 'Cabin'
    ELSE 'Single Family'
  END
$$;

COMMENT ON FUNCTION mls_site_type(text, text) IS
  'The site''s property type for an mls_listings row: Single Family, Cabin, Condo, Townhouse, Multi-Family, Land, Commercial, or a lease type (never shown). Mirrors app.js _listingType and _shared/listing-type.ts siteType.';

CREATE OR REPLACE FUNCTION mls_type_filter_match(p_property_type text, p_property_sub_type text, p_filter text)
RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT mls_site_type(p_property_type, p_property_sub_type) = ANY (
    CASE coalesce(p_filter, '')
      WHEN '' THEN ARRAY['Single Family', 'Cabin', 'Condo', 'Townhouse', 'Multi-Family', 'Land']
      WHEN 'Single Family' THEN ARRAY['Single Family', 'Cabin']
      WHEN 'Townhome / Condo' THEN ARRAY['Condo', 'Townhouse']
      WHEN 'Residential Lease' THEN ARRAY[]::text[]
      WHEN 'Commercial Lease' THEN ARRAY[]::text[]
      ELSE ARRAY[p_filter]
    END
  )
$$;

COMMENT ON FUNCTION mls_type_filter_match(text, text, text) IS
  'True when a row passes the site''s type filter. NULL or empty filter is the default browse (homes and land, no commercial, no leases); ''Commercial'' is commercial sales only. Mirrors app.js _typeFilterSet and _shared/listing-type.ts typeFilterSet.';

-- 2. RLS: commercial leases join residential leases off the public site ─────

ALTER POLICY "Public can read IDX-eligible active winners" ON mls_listings
USING (
  mlg_can_view = TRUE
  AND is_winner = TRUE
  AND standard_status IN ('Active', 'Active Under Contract', 'Pending')
  AND COALESCE(internet_entire_listing_display_yn, TRUE) = TRUE
  AND 'IDX' = ANY(COALESCE(mlg_can_use, ARRAY['IDX']::TEXT[]))
  AND COALESCE(property_type, '') <> 'Residential Lease'
  AND COALESCE(property_type, '') <> 'Commercial Lease'
);

ALTER POLICY "Public can read IDX-eligible active losers for attribution" ON mls_listings
USING (
  mlg_can_view = TRUE
  AND is_winner = FALSE
  AND standard_status IN ('Active', 'Active Under Contract', 'Pending')
  AND COALESCE(internet_entire_listing_display_yn, TRUE) = TRUE
  AND 'IDX' = ANY(COALESCE(mlg_can_use, ARRAY['IDX']::TEXT[]))
  AND COALESCE(property_type, '') <> 'Residential Lease'
  AND COALESCE(property_type, '') <> 'Commercial Lease'
);

-- 3. listing_more_facts: row gate follows the winners policy ───────────────

CREATE OR REPLACE FUNCTION public.listing_more_facts(p_listing_key text)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    COALESCE(
      (SELECT jsonb_object_agg(w.fld, l.raw_data -> w.fld)
         FROM unnest(
           CASE
             -- Canopy MLS (MLS Grid). Checked 2026-12-21 against the MLS Grid
             -- mapping for Canopy, feed IDX, resource Property: every key
             -- below is "IDX Display". Left out on purpose because Canopy
             -- marks them "VOW Display Only" (not for a public site):
             -- DocumentsAvailable, CAR_SpecialAssessmentYN,
             -- CAR_SpecialAssessmentDescription. Topography, Vegetation, Gas,
             -- RoomMasterBedroomLevel and ElectricOnPropertyYN are not in
             -- Canopy's IDX feed (Canopy does not send them).
             WHEN lower(COALESCE(l.originating_system_name, '')) = 'carolina'
               OR lower(COALESCE(l.originating_system_name, '')) LIKE '%canopy%'
             THEN ARRAY[
               'RoadSurfaceType', 'RoadResponsibility', 'RoadFrontageType', 'Utilities',
               'Basement', 'BasementYN', 'Levels', 'ListingTerms', 'PatioAndPorchFeatures',
               'SubdivisionName', 'Elevation', 'PossibleUse', 'LotFeatures', 'Furnished',
               'NewConstructionYN', 'StructureType',
               'CAR_ConstructionType', 'CAR_Restrictions', 'CAR_RestrictionsDescription',
               'CAR_SqFtBuildingMinimum', 'CAR_CanSubdivideYN', 'CAR_Assumable',
               'CAR_FloodPlain', 'CAR_BedroomMain'
             ]
             -- Carolina Smokies (Navica). Checked 2026-12-21 by reading the
             -- same 40 active listings from Navica's IDX feed (nav27/idx/
             -- Property) and the combined feed navica-sync reads: every key
             -- below carries the same values in both. Left out on purpose
             -- because the IDX feed drops them: Elevation, NAV27_ElevRange,
             -- NAV27_Spcl_Asmnt (also NAV27_Road_Maintenance, OwnerName,
             -- PrivateRemarks, LockBoxType, ListingContractDate, Inclusions).
             WHEN lower(COALESCE(l.originating_system_name, '')) = 'csar'
               OR lower(COALESCE(l.originating_system_name, '')) LIKE '%carolina smokies%'
             THEN ARRAY[
               'RoadSurfaceType', 'RoadResponsibility', 'RoadFrontageType', 'Utilities',
               'Basement', 'Levels', 'ListingTerms', 'PatioAndPorchFeatures',
               'SubdivisionName', 'PossibleUse', 'Topography', 'Vegetation',
               'LotFeatures', 'DocumentsAvailable', 'Furnished', 'ElectricOnPropertyYN',
               'Gas', 'RoomMasterBedroomLevel', 'StructureType',
               'NAV27_AllowsVacationRentalYN', 'NAV27_Fld_Haz',
               'NAV27_MinimumBuildingSqFt', 'NAV27_CF_X', 'NAV27_CF_N', 'NAV27_CF_T'
             ]
             -- Any other source: nothing until its IDX field list is checked.
             ELSE ARRAY[]::text[]
           END::text[]) AS w(fld)
        -- raw_data -> key is NULL for a missing key (or a non-object
        -- raw_data); JSON nulls, blank strings, [] and {} are left out too.
        WHERE CASE jsonb_typeof(l.raw_data -> w.fld)
                WHEN 'string' THEN btrim(l.raw_data ->> w.fld) <> ''
                WHEN 'array'  THEN (l.raw_data -> w.fld) <> '[]'::jsonb
                WHEN 'object' THEN (l.raw_data -> w.fld) <> '{}'::jsonb
                WHEN 'number' THEN true
                WHEN 'boolean' THEN true
                ELSE false
              END),
      '{}'::jsonb
    )
    ||
    CASE
      -- Directions: "IDX Display" in Canopy's IDX mapping and present in
      -- CSAR's IDX feed (both checked 2026-12-21). Other sources never.
      WHEN (lower(COALESCE(l.originating_system_name, '')) IN ('carolina', 'csar')
            OR lower(COALESCE(l.originating_system_name, '')) LIKE '%canopy%'
            OR lower(COALESCE(l.originating_system_name, '')) LIKE '%carolina smokies%')
       AND l.internet_address_display_yn IS DISTINCT FROM false
       AND btrim(COALESCE(l.directions, '')) <> ''
       AND NOT (l.directions ~* '(gate code|door code|access code|lock[ -]?box|combo|combination|\ykeys? (is |are )?(under|in|at)|code[:#]? *[0-9]|\y[0-9]{4}#)')
      THEN jsonb_build_object('Directions', btrim(l.directions))
      ELSE '{}'::jsonb
    END
  FROM mls_listings l
  WHERE l.listing_key = p_listing_key
    -- Mirrors RLS policy "Public can read IDX-eligible active winners"
    -- (20260424000001 section 4). Keep identical.
    AND l.mlg_can_view = TRUE
    AND l.is_winner = TRUE
    AND l.standard_status IN ('Active', 'Active Under Contract', 'Pending')
    AND COALESCE(l.internet_entire_listing_display_yn, TRUE) = TRUE
    AND 'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::TEXT[]))
    AND COALESCE(l.property_type, '') <> 'Residential Lease'
    AND COALESCE(l.property_type, '') <> 'Commercial Lease'
  LIMIT 1;
$$;

COMMENT ON FUNCTION public.listing_more_facts(text) IS
  'Whitelisted raw_data facts (plus Directions when address display is allowed and the text holds no access codes) for one IDX-eligible active winner; NULL otherwise. Row gate mirrors the RLS policy "Public can read IDX-eligible active winners". Never whitelist seller, showing, compensation, occupant or lockbox fields.';

REVOKE ALL ON FUNCTION public.listing_more_facts(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.listing_more_facts(text) TO anon, authenticated;

-- 4. home_featured: no leases, no commercial, IDX gates ───────────────────

CREATE OR REPLACE FUNCTION home_featured(limit_count int DEFAULT 6)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH candidates AS MATERIALIZED (
    SELECT
      l.listing_key, l.listing_id, l.address_group_key, l.list_price,
      l.full_address, l.city, l.property_type, l.property_sub_type,
      l.bedrooms_total, l.bathrooms_total_integer,
      l.living_area, l.living_area_range,
      l.lot_size_acres, l.lot_size_square_feet,
      l.standard_status, l.association_fee, l.latitude, l.longitude,
      l.year_built, l.days_on_market, l.modification_timestamp,
      l.public_remarks,
      l.list_agent_full_name, l.list_office_name, l.list_office_phone,
      l.attribution_contact, l.originating_system_name, l.restrictions,
      l.list_date
    FROM mls_listings l
    WHERE l.is_winner = true
      AND l.mlg_can_view = true
      AND l.standard_status IN ('Active', 'Active Under Contract', 'Pending')
      AND l.property_type <> 'Residential Lease'
      AND l.property_type <> 'Commercial Lease'
      -- IDX display gates, verbatim from the RLS policy "Public can read
      -- IDX-eligible active winners" (SECURITY DEFINER skips RLS).
      AND COALESCE(l.internet_entire_listing_display_yn, TRUE) = TRUE
      AND 'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::TEXT[]))
      -- Latest listings are the default browse: homes and land, no commercial.
      AND mls_type_filter_match(l.property_type, l.property_sub_type, NULL)
    ORDER BY l.days_on_market ASC NULLS LAST, l.modification_timestamp DESC
    LIMIT GREATEST(limit_count * 4, 24)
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
    WHERE m.listing_key IN (SELECT listing_key FROM candidates)
      AND m."order" IN (0, 1)
      AND (m.local_url <> '' OR m.media_url NOT LIKE '%mlsgrid.com%')
    ORDER BY m.listing_key, m."order" ASC
  ),
  with_photos AS (
    SELECT c.*, p.primary_photo
    FROM candidates c
    JOIN photos p ON p.listing_key = c.listing_key
    WHERE p.primary_photo IS NOT NULL
    LIMIT limit_count
  ),
  -- Look for a sibling row in the same address group that has an exact
  -- sqft (no living_area_range). If found, use ITS living_area instead of
  -- the winner's CSAR-midpoint-style value.
  sqft_overrides AS (
    SELECT
      w.listing_key AS winner_key,
      MAX(sib.living_area) FILTER (
        WHERE (sib.living_area_range IS NULL OR sib.living_area_range = '')
          AND sib.living_area IS NOT NULL
          AND sib.living_area > 0
      ) AS exact_living_area
    FROM with_photos w
    JOIN mls_listings sib
      ON sib.address_group_key = w.address_group_key
     AND sib.listing_key <> w.listing_key
     AND sib.mlg_can_view = true
    WHERE w.address_group_key IS NOT NULL
      AND coalesce(w.living_area_range, '') <> ''
    GROUP BY w.listing_key
  )
  SELECT jsonb_build_object(
    'listings', coalesce((
      SELECT jsonb_agg(
        jsonb_build_object(
          'listing_key', w.listing_key,
          'listing_id', w.listing_id,
          'address_group_key', w.address_group_key,
          'list_price', w.list_price,
          'full_address', w.full_address,
          'city', w.city,
          'property_type', w.property_type,
          'property_sub_type', w.property_sub_type,
          'bedrooms_total', w.bedrooms_total,
          'bathrooms_total_integer', w.bathrooms_total_integer,
          -- Prefer sibling's exact sqft over winner's range midpoint
          'living_area', coalesce(so.exact_living_area, w.living_area),
          'living_area_range',
            CASE WHEN so.exact_living_area IS NOT NULL THEN ''
                 ELSE w.living_area_range END,
          'lot_size_acres', w.lot_size_acres,
          'lot_size_square_feet', w.lot_size_square_feet,
          'standard_status', w.standard_status,
          'association_fee', w.association_fee,
          'latitude', w.latitude,
          'longitude', w.longitude,
          'year_built', w.year_built,
          'days_on_market', w.days_on_market,
          'modification_timestamp', w.modification_timestamp,
          'public_remarks', w.public_remarks,
          'list_agent_full_name', w.list_agent_full_name,
          'list_office_name', w.list_office_name,
          'list_office_phone', w.list_office_phone,
          'attribution_contact', w.attribution_contact,
          'originating_system_name', w.originating_system_name,
          'restrictions', w.restrictions,
          'list_date', w.list_date,
          'primary_photo', w.primary_photo,
          'siblings', '[]'::jsonb
        )
      )
      FROM with_photos w
      LEFT JOIN sqft_overrides so ON so.winner_key = w.listing_key
    ), '[]'::jsonb)
  );
$$;

GRANT EXECUTE ON FUNCTION home_featured(int) TO anon, authenticated;

-- 5. search_listings: no leases, IDX gates, the type rule, a map box ──────

DROP FUNCTION IF EXISTS search_listings(text[], text, numeric, numeric, int, int, text, text, text, text, int, numeric, numeric);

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
  p_max_acres      numeric DEFAULT NULL,
  p_min_lat        numeric DEFAULT NULL,
  p_max_lat        numeric DEFAULT NULL,
  p_min_lng        numeric DEFAULT NULL,
  p_max_lng        numeric DEFAULT NULL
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
      AND l.property_type <> 'Commercial Lease'
      -- IDX display gates, verbatim from the RLS policy "Public can read
      -- IDX-eligible active winners" (SECURITY DEFINER skips RLS).
      AND COALESCE(l.internet_entire_listing_display_yn, TRUE) = TRUE
      AND 'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::TEXT[]))
      AND (p_cities IS NULL OR cardinality(p_cities) = 0 OR l.city = ANY(p_cities))
      -- Type filter: NULL or '' is the default browse (homes and land, no
      -- commercial); 'Commercial' is commercial sales only. See
      -- mls_type_filter_match above for every value.
      AND mls_type_filter_match(l.property_type, l.property_sub_type, p_property_type)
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
      -- Map box: only when all four bounds are set; rows without
      -- coordinates never match one.
      AND (
        p_min_lat IS NULL OR p_max_lat IS NULL OR p_min_lng IS NULL OR p_max_lng IS NULL
        OR (l.latitude IS NOT NULL AND l.longitude IS NOT NULL
            AND l.latitude  BETWEEN p_min_lat AND p_max_lat
            AND l.longitude BETWEEN p_min_lng AND p_max_lng)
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

GRANT EXECUTE ON FUNCTION search_listings(text[], text, numeric, numeric, int, int, text, text, text, text, int, numeric, numeric, numeric, numeric, numeric, numeric) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';
