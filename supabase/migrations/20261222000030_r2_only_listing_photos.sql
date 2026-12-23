-- ═══════════════════════════════════════════════════════════════════════
-- R2-only listing photos: home_featured and search_listings return a
-- primary_photo only from our own R2 copy (mls_media.local_url).
-- ═══════════════════════════════════════════════════════════════════════
-- DO NOT PUSH UNTIL CORY APPROVES APPLYING TO PRODUCTION.
--
-- WHY: displayed MLS photos come only from our own R2 storage
-- (https://pub-bfc65eba3b4f4bec8ca241aab44da702.r2.dev), never hotlinked from
-- the MLS. Both RPCs fell back to mls_media.media_url whenever its host was
-- not mlsgrid.com, which in practice is the CSAR (Navica) CDN, so CSAR
-- listings showed photos served straight off the MLS's CDN.
--
-- WHAT CHANGES: the photos CTE of each function, nothing else.
--   before: primary_photo = local_url when set, else media_url when it is
--           not an mlsgrid.com link; a row qualified when
--           local_url <> '' OR media_url NOT LIKE '%mlsgrid.com%'
--   after:  primary_photo = local_url; a row qualifies when local_url <> ''
--           (which also skips NULL). Still order 0 (Canopy's cover) before
--           order 1 (CSAR's first photo), one row per listing.
-- Everything else is verbatim from 20261222000010_commercial_separation.sql
-- (home_featured: its section 4; search_listings: its section 5): signatures,
-- LANGUAGE, STABLE, SECURITY DEFINER, SET search_path = public, the bodies
-- outside photos, and the GRANTs. Neither function has a COMMENT ON. No later
-- migration redefines either (20261222000011 only drops indexes). Each keeps
-- its signature, so CREATE OR REPLACE replaces it in place: no DROP (the
-- source's DROP of the old 13-argument search_listings is not repeated; that
-- overload is gone), no new overload, existing grants kept (restated anyway).
--
-- WHAT VISITORS SEE
--   * search_listings: a listing with no R2 copy of photo 0 or 1 comes back
--     with primary_photo NULL, and the site shows its no-photo placeholder
--     ("Photo coming soon"). app.js applies the same rule to every direct
--     mls_media read (MLS_GRID._mediaUrl), as do the og-listings worker and
--     the listing-share function.
--   * home_featured: with_photos is an inner join, so only candidates WITH a
--     photo are featured. CSAR listings without an R2 cover drop out of the
--     homepage "Latest listings" until they get one; the next-newest listings
--     with a photo take their place (candidates is GREATEST(limit_count * 4,
--     24) rows).
--
-- INDEXES: none added or changed. idx_mls_media_primary_cover
-- (listing_key, "order") INCLUDE (local_url, media_url) WHERE "order" IN (0, 1)
-- still covers every column the photos CTE reads, so it stays an index-only
-- scan.
--
-- ORDER: push only after the CSAR copy job (the other branch of this fix) has
-- copied CSAR cover photos into R2, and at the same time as the site change
-- (app.js R2-only photos, cache buster ?v=118) deploys. Pushed earlier, CSAR
-- listings lose their photos in search and on the homepage until the copy job
-- catches up.
--
-- VERIFY on the live DB AFTER applying (anon key):
--   SELECT count(*) FROM jsonb_array_elements(search_listings(p_limit := 20000) -> 'listings') e
--    WHERE e ->> 'primary_photo' IS NOT NULL
--      AND e ->> 'primary_photo' NOT LIKE 'https://pub-bfc65eba3b4f4bec8ca241aab44da702.r2.dev/%';  -> 0
--   SELECT count(*) FROM jsonb_array_elements(home_featured(24) -> 'listings') e
--    WHERE e ->> 'primary_photo' NOT LIKE 'https://pub-bfc65eba3b4f4bec8ca241aab44da702.r2.dev/%';   -> 0
--   SELECT jsonb_array_length(home_featured(6) -> 'listings');                     -> 6
--   SELECT count(*) FROM pg_proc WHERE proname = 'search_listings';                -> 1 (no overload)

-- 1. home_featured: R2-only photos ─────────────────────────────────────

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
    -- Our own R2 copies only, never the MLS's media_url (20261222000030).
    SELECT DISTINCT ON (m.listing_key)
      m.listing_key,
      m.local_url AS primary_photo
    FROM mls_media m
    WHERE m.listing_key IN (SELECT listing_key FROM candidates)
      AND m."order" IN (0, 1)
      AND m.local_url <> ''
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

-- 2. search_listings: R2-only photos ───────────────────────────────────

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
    -- Our own R2 copies only, never the MLS's media_url (20261222000030).
    SELECT DISTINCT ON (m.listing_key)
      m.listing_key,
      m.local_url AS primary_photo
    FROM mls_media m
    WHERE m.listing_key IN (SELECT listing_key FROM filtered)
      AND m."order" IN (0, 1)
      AND m.local_url <> ''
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
