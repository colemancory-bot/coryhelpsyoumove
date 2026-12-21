-- ═══════════════════════════════════════════════════════════════════════
-- Covering indexes for the site's bulk listing load (MLS_GRID.init)
-- ═══════════════════════════════════════════════════════════════════════
-- SYMPTOM (production, 2026-12-21): MLS_GRID.init() in app.js fails for anon
-- with 57014 "canceling statement due to statement timeout" (anon's
-- statement_timeout is 3s). Roughly 1 in 3 page requests returned HTTP 500
-- at ~3.2s; the rest took 1.3-3.4s; one full load took ~25s. When init()
-- fails ALL_LISTINGS stays empty and town pages degrade.
--
-- MEASURED CAUSE (EXPLAIN (ANALYZE, BUFFERS), read-only, 2026-12-21):
--   * Winners pages (ORDER BY listing_key, OFFSET n, LIMIT 1000) have no
--     index in listing_key order on the eligible set, so EVERY page reads all
--     ~8,990 eligible rows through idx_mls_listings_winner_active (~9,100
--     heap buffers + ~6,200 TOAST buffers for public_remarks), then top-N
--     sorts them (external merge on disk at offset 8000). Ten pages per load:
--     ~150k buffer touches per visitor load.
--   * The anon siblings read (is_winner=false) walks the unique listing_key
--     index over the whole 43k-row table: RLS lets only 976 losers through,
--     so the page never fills and the scan never stops early (15.6s cold,
--     4,379 disk reads).
--   * The instance is small for this table (shared_buffers 224MB vs a 236MB
--     heap + 514MB TOAST/indexes; table cache hit ratio ~58% since
--     2026-05-20). The same all-cached page took 0.07s to 9.7s from one run
--     to the next, so any query that touches thousands of pages crosses 3s
--     some of the time. The fix is to touch fewer pages, not a longer timeout.
--
-- FIX: small partial covering indexes (two in listing_key order, one for the
-- freshness poll).
--   * _bulk_winners: predicate = the four gates app.js sends (the same as
--     idx_mls_listings_featured_dom / _search_by_dom), so PostgREST's query
--     matches it as written. INCLUDE holds every column the loader selects
--     plus the columns the anon/authenticated RLS policies read
--     (mlg_can_view, is_winner, internet_entire_listing_display_yn,
--     mlg_can_use; standard_status and property_type are already in). RLS is
--     then evaluated on the index tuple: Index Only Scan, no heap, no sort.
--     With keyset paging (listing_key > last) a page reads ~60 index pages.
--     That is 32 columns, Postgres's per-index maximum, so the loader no
--     longer selects:
--       - public_remarks: app.js loads it per listing on open (it is also
--         too long for a btree tuple, see below);
--       - lot_size_square_feet: both syncs already fold square feet into
--         lot_size_acres; on 2026-12-21 no eligible winner had square feet
--         without acres.
--     Adding a column here means removing one.
--   * _bulk_siblings: predicate = the two gates app.js sends today, so the
--     sibling read stops after ~2k index entries, even for app.js copies
--     still cached in visitors' browsers.
--   RLS policies and column grants are unchanged: this adds indexes only.
--   Rows anon can read are identical before and after (verified on a PGlite
--   copy with prod's indexes, policies and grants).
--
-- SIZE / WRITES: ~9k and ~2k rows; widest winners tuple 644 bytes on
-- 2026-12-21 (btree limit 2,704). Do NOT add public_remarks (up to 3,060
-- bytes stored) or other long free text: a row over the limit would make the
-- sync's upserts fail. Each sync update of an eligible row now also updates
-- these indexes (HOT is already impossible: indexed columns such as
-- modification_timestamp change on every upsert).
--
-- LOCKING: plain CREATE INDEX (as 20261209000001 did) blocks writes to
-- mls_listings while each index builds; reads continue. Apply between cron
-- firings (for example :01-:04 or :46-:50 past the hour).

CREATE INDEX IF NOT EXISTS idx_mls_listings_bulk_winners
  ON public.mls_listings (listing_key)
  INCLUDE (
    listing_id, address_group_key, list_price, full_address, city,
    property_type, property_sub_type, bedrooms_total, bathrooms_total_integer,
    living_area, living_area_range, lot_size_acres,
    standard_status, association_fee, association_fee_frequency, latitude,
    longitude, year_built, days_on_market, modification_timestamp,
    list_agent_full_name, list_office_name, list_office_phone,
    attribution_contact, originating_system_name, restrictions, list_date,
    -- read by the RLS policies, so the scan never visits the heap
    mlg_can_view, is_winner, internet_entire_listing_display_yn, mlg_can_use
  )
  WHERE is_winner = TRUE
    AND mlg_can_view = TRUE
    AND standard_status IN ('Active', 'Active Under Contract', 'Pending')
    AND property_type <> 'Residential Lease';

CREATE INDEX IF NOT EXISTS idx_mls_listings_bulk_siblings
  ON public.mls_listings (listing_key)
  INCLUDE (
    address_group_key, listing_id, originating_system_name, attribution_contact,
    -- read by the RLS policies
    mlg_can_view, is_winner, standard_status,
    internet_entire_listing_display_yn, mlg_can_use, property_type
  )
  WHERE is_winner = FALSE
    AND mlg_can_view = TRUE;

-- _bulk_fresh: the freshness poll (MLS_GRID._startFreshnessPoll) asks every
-- 90s, per open tab, whether any public winner changed since the last load.
-- Today it walks all of idx_mls_listings_mod (13MB, ~1,600 buffers, 0.6-1.9s
-- as anon) because modification_timestamp is that index's second column.
-- The poll only starts after a successful init(), which this migration makes
-- the normal case, so give it its own small index: app.js sends the same four
-- gates, and the newest-first scan reads a couple of index pages.
CREATE INDEX IF NOT EXISTS idx_mls_listings_bulk_fresh
  ON public.mls_listings (modification_timestamp)
  INCLUDE (
    -- read by the RLS policies
    mlg_can_view, is_winner, standard_status,
    internet_entire_listing_display_yn, mlg_can_use, property_type
  )
  WHERE is_winner = TRUE
    AND mlg_can_view = TRUE
    AND standard_status IN ('Active', 'Active Under Contract', 'Pending')
    AND property_type <> 'Residential Lease';

-- ── Verify after apply (read-only) ───────────────────────────────────
-- Plans should be Index Only Scan using idx_mls_listings_bulk_* with
-- "Heap Fetches" near 0 (add the RLS policy expressions to the WHERE when
-- running as a role that bypasses RLS):
--   EXPLAIN (ANALYZE, BUFFERS) SELECT listing_key, list_price FROM mls_listings
--   WHERE mlg_can_view AND is_winner AND standard_status IN ('Active',
--     'Active Under Contract','Pending') AND property_type <> 'Residential Lease'
--   ORDER BY listing_key LIMIT 1000;
--   EXPLAIN (ANALYZE, BUFFERS) SELECT listing_key, listing_id FROM mls_listings
--   WHERE mlg_can_view AND is_winner = false ORDER BY listing_key LIMIT 1000;
