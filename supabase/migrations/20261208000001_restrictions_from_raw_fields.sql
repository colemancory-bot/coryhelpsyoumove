-- ═══════════════════════════════════════════════════════════════════════
-- Restrictions: derive from the fields the MLSs actually send, and stop
-- calling "no data" unrestricted
-- ═══════════════════════════════════════════════════════════════════════
-- SYMPTOM (production, 2026-12-08): the "Unrestricted" search filter and the
-- "Unrestricted, No HOA" badge showed lots as unrestricted when their own
-- listing agents had marked them restricted. A buyer saved 7 "unrestricted"
-- lots and 6 had recorded restrictions.
--
-- CAUSE: both sync functions wrote `restrictions = record.Restrictions || []`,
-- but neither feed populates the standard RESO Restrictions field for most
-- listings. The real data is in local fields:
--   * Navica (CSAR):   NAV27_Restrictions (boolean) and NAV27_Restriction_Desc
--                      (usually a deed book/page such as "562/670").
--                      1,149 active winners had NAV27_Restrictions = true and
--                      restrictions = '{}'.
--   * MLS Grid (Canopy): CAR_Restrictions (comma-separated string),
--                      CAR_HOASubjectTo / CAR_HOASubjectToDues.
--   * Both:            AssociationYN.
-- mls_compute_restrictions() then read an empty array with no fee as
-- 'unrestricted'.
--
-- FIX:
--   1. mls_derive_restrictions(raw_data): SQL twin of deriveRestrictions() in
--      supabase/functions/_shared/restrictions.ts, which the syncs now call.
--      Keep the two in lockstep (same value sets, same precedence).
--   2. Backfill every row whose stored array differs from the derived one.
--   3. mls_compute_restrictions() returns three states:
--        'restricted'   any restrictive value, or an association fee > 0
--        'unrestricted' only explicit "None"-type values
--        'unknown'      nothing usable. Never treated as unrestricted.
--      It used to return 'hoa' | 'unrestricted'; search_listings is its only
--      caller and is re-created below to match.
--   4. search_listings: the 'restricted' filter now matches only
--      'restricted', so listings with no data appear under neither filter.
--
-- DEPLOY ORDER: deploy navica-sync and mls-sync first, then this migration.
-- If the migration runs first, the old sync code will overwrite backfilled
-- rows with '{}' as they re-sync (they would show as "Not stated", not as
-- unrestricted, once the app.js change is live).
--
-- The winner-recalc trigger fires only on address_group_key, quality_score,
-- media_count, standard_status and mlg_can_view, so the backfill does not
-- touch dedup.

-- ── 1. Derive restrictions from a raw MLS record ─────────────────────
CREATE OR REPLACE FUNCTION mls_derive_restrictions(raw jsonb)
RETURNS text[]
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  c_ws          constant text   := E' \t\r\n';
  c_none        constant text[] := ARRAY['no', 'none', 'no restrictions', 'unrestricted'];
  c_neutral     constant text[] := ARRAY['no representation', 'unknown', 'n/a', 'na',
                                         'not applicable', 'short term rental allowed',
                                         'short term rentals allowed'];
  v_listed      text[] := ARRAY[]::text[];
  v_restrictive text[] := ARRAY[]::text[];
  v_none        text[] := ARRAY[]::text[];
  v_neutral     text[] := ARRAY[]::text[];
  v_field       text;
  v_elem        jsonb;
  v_val         text;
  v_n           text;
  v_nav         text;
  v_desc        text;
  v_label       text;
  v_hoa_to      text;
  v_hoa_dues    text;
BEGIN
  IF raw IS NULL THEN
    RETURN ARRAY[]::text[];
  END IF;

  -- Listed values: standard Restrictions, then Canopy's CAR_Restrictions.
  -- Either may be a JSON array or a comma-separated string.
  FOREACH v_field IN ARRAY ARRAY['Restrictions', 'CAR_Restrictions'] LOOP
    v_elem := raw -> v_field;
    IF jsonb_typeof(v_elem) = 'array' THEN
      v_listed := v_listed || ARRAY(
        SELECT x FROM jsonb_array_elements_text(v_elem) WITH ORDINALITY AS a(x, i) ORDER BY i
      );
    ELSIF jsonb_typeof(v_elem) = 'string' THEN
      v_listed := v_listed || string_to_array(v_elem #>> '{}', ',');
    END IF;
  END LOOP;

  FOREACH v_val IN ARRAY v_listed LOOP
    v_val := btrim(coalesce(v_val, ''), c_ws);
    CONTINUE WHEN v_val = '';
    v_n := lower(v_val);
    IF v_n = ANY (c_none) THEN
      IF NOT (v_n = ANY (SELECT lower(e) FROM unnest(v_none) e)) THEN
        v_none := v_none || v_val;
      END IF;
    ELSIF v_n = ANY (c_neutral) THEN
      IF NOT (v_n = ANY (SELECT lower(e) FROM unnest(v_neutral) e)) THEN
        v_neutral := v_neutral || v_val;
      END IF;
    ELSE
      IF NOT (v_n = ANY (SELECT lower(e) FROM unnest(v_restrictive) e)) THEN
        v_restrictive := v_restrictive || v_val;
      END IF;
    END IF;
  END LOOP;

  -- Navica yes/no flag (boolean, or a yes/no string).
  IF jsonb_typeof(raw -> 'NAV27_Restrictions') IN ('boolean', 'string') THEN
    v_nav := lower(btrim(raw ->> 'NAV27_Restrictions', c_ws));
    IF v_nav IN ('true', 'yes', 'y', '1') THEN
      v_desc := CASE WHEN jsonb_typeof(raw -> 'NAV27_Restriction_Desc') = 'string'
                     THEN btrim(raw ->> 'NAV27_Restriction_Desc', c_ws) ELSE '' END;
      v_label := CASE WHEN v_desc <> '' THEN 'Restrictions on Record: ' || v_desc
                      ELSE 'Restrictions on Record' END;
      IF NOT (lower(v_label) = ANY (SELECT lower(e) FROM unnest(v_restrictive) e)) THEN
        v_restrictive := v_restrictive || v_label;
      END IF;
    ELSIF v_nav IN ('false', 'no', 'n', '0') THEN
      IF NOT ('none' = ANY (SELECT lower(e) FROM unnest(v_none) e)) THEN
        v_none := v_none || 'None'::text;
      END IF;
    END IF;
  END IF;

  -- An association means covenants, whatever the restrictions field says.
  IF jsonb_typeof(raw -> 'AssociationYN') IN ('boolean', 'string')
     AND lower(btrim(raw ->> 'AssociationYN', c_ws)) IN ('true', 'yes', 'y', '1') THEN
    IF NOT ('hoa' = ANY (SELECT lower(e) FROM unnest(v_restrictive) e)) THEN
      v_restrictive := v_restrictive || 'HOA'::text;
    END IF;
  END IF;

  v_hoa_to   := CASE WHEN jsonb_typeof(raw -> 'CAR_HOASubjectTo') = 'string'
                     THEN lower(btrim(raw ->> 'CAR_HOASubjectTo', c_ws)) ELSE '' END;
  v_hoa_dues := CASE WHEN jsonb_typeof(raw -> 'CAR_HOASubjectToDues') = 'string'
                     THEN lower(btrim(raw ->> 'CAR_HOASubjectToDues', c_ws)) ELSE '' END;
  IF v_hoa_to = 'required' OR v_hoa_dues = 'mandatory' THEN
    IF NOT ('hoa required' = ANY (SELECT lower(e) FROM unnest(v_restrictive) e)) THEN
      v_restrictive := v_restrictive || 'HOA Required'::text;
    END IF;
  END IF;

  IF cardinality(v_restrictive) > 0 THEN
    RETURN v_restrictive || v_neutral;
  ELSIF cardinality(v_none) > 0 THEN
    RETURN v_none || v_neutral;
  END IF;
  RETURN v_neutral;
END;
$$;

-- ── 2. Three-state restriction status ────────────────────────────────
-- Mirrors computeRestrictionStatus() in _shared/restrictions.ts and
-- _restrictState() in app.js.
CREATE OR REPLACE FUNCTION mls_compute_restrictions(
  restrictions text[],
  association_fee numeric
) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN association_fee IS NOT NULL AND association_fee > 0 THEN 'restricted'
    WHEN EXISTS (
      SELECT 1 FROM unnest(coalesce(restrictions, ARRAY[]::text[])) r
      WHERE lower(btrim(coalesce(r, ''), E' \t\r\n')) <> ''
        AND lower(btrim(r, E' \t\r\n')) <> ALL (ARRAY[
          'no', 'none', 'no restrictions', 'unrestricted',
          'no representation', 'unknown', 'n/a', 'na', 'not applicable',
          'short term rental allowed', 'short term rentals allowed'])
    ) THEN 'restricted'
    WHEN EXISTS (
      SELECT 1 FROM unnest(coalesce(restrictions, ARRAY[]::text[])) r
      WHERE lower(btrim(coalesce(r, ''), E' \t\r\n')) = ANY (ARRAY[
          'no', 'none', 'no restrictions', 'unrestricted'])
    ) THEN 'unrestricted'
    ELSE 'unknown'
  END
$$;

-- ── 3. Backfill ───────────────────────────────────────────────────────
-- Only rows whose stored value differs are written. Rows without raw_data
-- keep what they have.
SET LOCAL statement_timeout = '30min';

UPDATE mls_listings
SET restrictions = mls_derive_restrictions(raw_data)
WHERE raw_data IS NOT NULL
  AND restrictions IS DISTINCT FROM mls_derive_restrictions(raw_data);

-- ── 4. search_listings: 'restricted' filter no longer includes 'unknown' ──
-- Body copied verbatim from 20260808000003_search_listings_lot_size.sql with
-- one change: p_restrict = 'restricted' now tests = 'restricted' instead of
-- <> 'unrestricted'. The acreage expression is untouched, so the expression
-- index from 20260818000001 still matches. Same signature, so CREATE OR
-- REPLACE keeps the existing grants; the GRANT at the end is repeated anyway.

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
