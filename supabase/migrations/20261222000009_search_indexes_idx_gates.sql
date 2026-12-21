-- Covering indexes for search_listings that carry the IDX display gates.
--
-- WHY: 20261222000010_commercial_separation adds the winners RLS policy's two
-- IDX gates to search_listings (SECURITY DEFINER, so RLS does not apply):
--   COALESCE(internet_entire_listing_display_yn, TRUE) = TRUE
--   'IDX' = ANY(COALESCE(mlg_can_use, ARRAY['IDX']::TEXT[]))
-- PR #116's idx_mls_listings_search_by_dom / _by_city do not hold those
-- columns, so with the gates the filtered CTE turns from an Index Only Scan
-- into an Index Scan that reads the heap row of every candidate: the cold
-- read pattern #116 removed (anon statement_timeout is 3s).
--
-- FIX: the same keys and INCLUDE list as #116, with the gates (and the
-- Commercial Lease exclusion both functions now carry) in the predicate.
-- A qual implied by a partial index's predicate is not re-checked, so the
-- scan stays index-only without the gate columns in INCLUDE.
--
-- ORDER: this file runs before 000010 so the new search_listings has its
-- index from its first call. The old function cannot use these (it lacks the
-- gates) and keeps #116's indexes until 20261222000011 drops them.
--
-- LOCKS: CREATE INDEX holds a SHARE lock until commit: site reads continue,
-- sync writes wait for the build (the table is ~236MB; #116's build of the
-- same shape took well under a minute).

SET LOCAL statement_timeout = '30min';
SET LOCAL lock_timeout = '30s';

CREATE INDEX IF NOT EXISTS idx_mls_listings_search_gated_by_dom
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
    AND property_type <> 'Residential Lease'
    AND property_type <> 'Commercial Lease'
    AND COALESCE(internet_entire_listing_display_yn, TRUE) = TRUE
    AND 'IDX' = ANY(COALESCE(mlg_can_use, ARRAY['IDX']::TEXT[]));

CREATE INDEX IF NOT EXISTS idx_mls_listings_search_gated_by_city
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
    AND property_type <> 'Residential Lease'
    AND property_type <> 'Commercial Lease'
    AND COALESCE(internet_entire_listing_display_yn, TRUE) = TRUE
    AND 'IDX' = ANY(COALESCE(mlg_can_use, ARRAY['IDX']::TEXT[]));
