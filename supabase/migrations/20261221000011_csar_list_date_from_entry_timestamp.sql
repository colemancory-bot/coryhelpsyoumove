-- ═══════════════════════════════════════════════════════════════════════
-- CSAR list_date: MLS entry date, not ListingContractDate
-- ═══════════════════════════════════════════════════════════════════════
-- WHY: navica-sync reads CSAR's combined feed (nav27/Property) and wrote
-- list_date = ListingContractDate. CSAR's public IDX feed (nav27/idx/Property)
-- leaves ListingContractDate out (feed comparison of 40 active listings,
-- 2026-12-21), and list_date is in anon's column grant and in the
-- search_listings / home_featured payloads, so the public could read a date
-- CSAR does not publish.
--
-- FIX: navica-sync now writes list_date = the Eastern date of
-- OriginalEntryTimestamp (see supabase/functions/_shared/navica-idx.ts), and
-- this backfills existing CSAR rows the same way. A row with no entry
-- timestamp gets NULL. For about 9 in 10 active CSAR listings the two dates
-- fall within 3 days of each other.
--
-- The site itself (app.js MLS_GRID.mapListing) no longer reads list_date for
-- CSAR rows: it shows CSAR's own DaysOnMarket, kept current by adding the days
-- since the record's last update. So this migration changes no page; it stops
-- the public API carrying the non-IDX date, and it changes the "List Date" the
-- admin CRM shows for CSAR rows to the entry date.
--
-- DEPLOY ORDER: deploy navica-sync first, then this migration. If this runs
-- first, the old sync code writes ListingContractDate back as rows re-sync.
-- cma-engine's lookup path also upserts CSAR rows with ListingContractDate;
-- rows it touches carry that date until navica-sync next updates them.
--
-- The winner-recalc trigger fires only on address_group_key, quality_score,
-- media_count, standard_status and mlg_can_view, so this does not touch dedup.

UPDATE public.mls_listings
SET list_date = CASE
    WHEN raw_data->>'OriginalEntryTimestamp' ~ '^\d{4}-\d{2}-\d{2}'
      THEN ((raw_data->>'OriginalEntryTimestamp')::timestamptz AT TIME ZONE 'America/New_York')::date
    ELSE NULL
  END
WHERE originating_system_name IN ('Carolina Smokies AOR', 'CSAR')
  AND list_date IS DISTINCT FROM CASE
    WHEN raw_data->>'OriginalEntryTimestamp' ~ '^\d{4}-\d{2}-\d{2}'
      THEN ((raw_data->>'OriginalEntryTimestamp')::timestamptz AT TIME ZONE 'America/New_York')::date
    ELSE NULL
  END;
