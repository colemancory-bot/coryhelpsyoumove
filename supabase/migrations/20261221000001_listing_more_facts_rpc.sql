-- ═══════════════════════════════════════════════════════════════════════
-- listing_more_facts(listing_key): a fixed whitelist of MLS facts from
-- raw_data for one public listing (listing page Details and printed sheet)
-- ═══════════════════════════════════════════════════════════════════════
-- WHY: buyers here ask about road surface and upkeep, short-term rental
-- rules, recorded restrictions, internet, elevation, terrain, basements and
-- financing before they ask about anything else. The MLSs send those facts
-- only inside raw_data (the full RESO record), and anon cannot read raw_data
-- at all (column GRANT, migration 20260530000001), because the same record
-- holds seller, showing, compensation, occupant and lockbox data. This
-- function hands anon a fixed whitelist of raw_data keys for ONE listing and
-- nothing else. app.js calls it once per listing open
-- (_sb.rpc('listing_more_facts', {p_listing_key})) and normalizes the values
-- client side (_mlsExtra).
--
-- ROW GATE: SECURITY DEFINER bypasses RLS, so the WHERE clause below repeats,
-- predicate for predicate, the public policy "Public can read IDX-eligible
-- active winners" (migration 20260424000001, section 4). Any row anon cannot
-- read through that policy returns NULL here. If that policy ever changes,
-- change this function in the same migration.
--
-- DIRECTIONS: added from the directions column only when the seller allows
-- address display (internet_address_display_yn IS DISTINCT FROM false,
-- Canopy Rule 7): directions reveal where the property is. MLS rules also ban
-- showing property security information, so the WHOLE text is withheld when
-- it mentions an access code, a lockbox, a combination or where a key is
-- (the same patterns as app.js _MX_DIR_SECURE; keep the two in step).
--
-- WHITELIST RULES (read before adding a key):
--   * Never add seller, owner, showing, compensation, occupant, lockbox,
--     access or private-remarks fields (OwnerName, ShowingInstructions,
--     ShowingContact*, BuyerAgencyCompensation, SubAgencyCompensation,
--     LockBoxType, LockBoxLocation, PrivateRemarks, Occupant*, Possession...).
--     Those stay admin-only.
--   * Per MLS: a key goes in an MLS's list only after it is checked
--     against that MLS's IDX field list (MLS Grid: Mappings > Canopy > IDX >
--     Property; Navica: compare nav27/idx/Property with the combined
--     feed). Our feeds are the broker back office kind and carry fields a
--     public site may not show.
--   * The whitelist is the single gate. Removing a key here hides its row
--     on the listing page and on the printed sheet with no other change:
--     the client shows a row, and a section heading, only when a value comes
--     back.
--
-- Returns jsonb: an object of the whitelisted keys that are present and
-- non-empty (arrays stay arrays, booleans stay booleans), plus "Directions";
-- '{}' when the listing has none of them; NULL when no public row matches.
-- Never raises for a missing or non-public listing.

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
  LIMIT 1;
$$;

COMMENT ON FUNCTION public.listing_more_facts(text) IS
  'Whitelisted raw_data facts (plus Directions when address display is allowed and the text holds no access codes) for one IDX-eligible active winner; NULL otherwise. Row gate mirrors the RLS policy "Public can read IDX-eligible active winners". Never whitelist seller, showing, compensation, occupant or lockbox fields.';

REVOKE ALL ON FUNCTION public.listing_more_facts(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.listing_more_facts(text) TO anon, authenticated;

-- ── Verify on the live DB AFTER applying (anon key only) ─────────────────
--   POST /rest/v1/rpc/listing_more_facts {"p_listing_key": "<active winner key>"}
--     -> an object such as {"RoadSurfaceType": ["Paved"], "Directions": "..."}
--   ... with the key of a Closed, non-winner or non-IDX row        -> null
--   ... with a key that does not exist                              -> null
--   ... on a row with internet_address_display_yn = false          -> no "Directions"
--   SELECT raw_data FROM mls_listings LIMIT 1;  -> still permission denied
