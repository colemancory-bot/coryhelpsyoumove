-- ═══════════════════════════════════════════════════════════════════════
-- Stop the public (anon) role reading mls_listings.directions
-- ═══════════════════════════════════════════════════════════════════════
-- WHY: migration 20260530000001 granted anon a column list that included
-- `directions`. Neither sync masks directions when the seller opted out of
-- address display (internet_address_display_yn = false), so on those rows the
-- anon key could read driving directions to a house whose address the site
-- hides. Directions also often carry gate codes.
--
-- MEASURED 2026-12-21 on public rows (is_winner, mlg_can_view, Active /
-- Active Under Contract / Pending):
--   CSAR:   2,674 rows, all with directions; 7 address opt-outs, all 7 with
--           directions; 430 mention a gate or a code.
--   Canopy: 6,324 rows, 5,057 with directions; 0 address opt-outs;
--           713 mention a gate or a code.
--
-- No public page reads this column: app.js, shared.js and towns/*.html never
-- select it. crm.js does, through the signed-in admin session, which this
-- migration does not touch. A SECURITY DEFINER function that applies the
-- opt-out masking is unaffected (it runs as its owner).
--
-- Column-level REVOKE undoes the column-level GRANT; every other anon column
-- stays readable.

REVOKE SELECT (directions) ON public.mls_listings FROM anon;

-- Verification after apply (with ONLY the anon/publishable key):
--   GET /rest/v1/mls_listings?select=directions&limit=1  -> 401/permission denied
--   GET /rest/v1/mls_listings?select=listing_key,list_price&limit=1 -> still returns
