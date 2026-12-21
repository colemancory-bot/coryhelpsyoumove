-- ═══════════════════════════════════════════════════════════════════════
-- Copy CSAR (Navica) listing photos to R2
-- ═══════════════════════════════════════════════════════════════════════
-- DO NOT PUSH UNTIL CORY APPROVES APPLYING TO PRODUCTION.
--
-- PROBLEM: displayed MLS photos must come from our own R2 storage
-- (mls_media.local_url), never hotlinked. CSAR photos never got there:
--   * navica-sync defined an R2 upload helper but never called it, and every
--     time a CSAR listing synced it deleted the listing's mls_media rows and
--     re-inserted them with local_url = '';
--   * mls-sync's backfill-media only handles Canopy (MLS Grid API).
-- So the site shows CSAR photos straight from the Navica CDN (media_url).
--
-- FIX (navica-sync, deployed separately):
--   * new action "backfill-media": takes listings from the queue function
--     below, downloads each missing photo from its media_url (public CDN, no
--     Navica API call), uploads it through the R2 worker proxy as
--     listings/<listing_id>/<media_key>.<ext>, and sets local_url only if the
--     row is unchanged since it was read;
--   * the per-record sync now reads the listing's existing copies before its
--     delete + re-insert and carries local_url over to rows whose media_key
--     and media_url match. One DB read per record; no download or upload in
--     the sync loop.
--
-- THIS MIGRATION:
--   1. public.csar_media_backfill_queue(p_limit, p_priority): CSAR listings
--      that are public winners and miss a photo copy, newest first.
--      p_priority = n: only listings missing one of their first n photos by
--      "order" (the cover photos), newest first. NULL: any missing photo, in
--      random order, so a few listings whose photos always fail to download
--      cannot hold the fill pass's 15 slots forever.
--      Service role only.
--   2. Two pg_cron jobs that call navica-sync with x-cron-secret:
--        navica-backfill-media-priority  4,14,24,34,44,54 * * * *
--          {"action":"backfill-media","limit":150,"maxPhotos":2}
--        navica-backfill-media-fill      9,19,29,39,49,59 * * * *
--          {"action":"backfill-media","limit":15}
--      These minutes avoid the existing jobs (navica-sync */15 and :05;
--      mls-sync :07/:22/:37/:52, :35, :40; Canopy backfill :12/:27/:42/:57
--      and :13; cleanup :37; prune :08). Each run stops starting photos after
--      100 s (budgetMs), under the 150 s edge limit, so runs do not overlap.
--
-- ORDER:
--   1. Deploy navica-sync first (supabase functions deploy navica-sync
--      --no-verify-jwt). The old code does not know "backfill-media" and
--      would treat these cron calls as a full sync.
--   2. Then push this migration. It needs the Vault secret cron_secret from
--      20261221000020_cron_secret_for_sync_functions.sql and stops with an
--      error if it is missing.
--
-- Idempotent: CREATE OR REPLACE, and each job is unscheduled (if present)
-- before it is scheduled again.
-- ═══════════════════════════════════════════════════════════════════════

-- 0. The cron jobs read the secret at run time; refuse to schedule without it.
DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM vault.decrypted_secrets
    WHERE name = 'cron_secret' AND coalesce(decrypted_secret, '') <> ''
  ) THEN
    RAISE EXCEPTION 'Vault secret cron_secret is missing or empty: apply 20261221000020_cron_secret_for_sync_functions.sql first';
  END IF;
END
$do$;

-- 1. Queue ───────────────────────────────────────────────────────────────
-- Gates: the rows the public winners policy shows ("Public can read
-- IDX-eligible active winners", 20261222000010), limited to CSAR. The lease
-- gates are plain <> (not COALESCE(...) <>) so the planner can prove the
-- predicates of the partial listing indexes; both syncs write property_type
-- as '' rather than NULL, and app.js's bulk loader uses the same plain <>.
-- Index use (the planner picks):
--   * idx_mls_listings_bulk_winners (20261221000050) has this exact
--     predicate and INCLUDEs every column read here: index-only scan of the
--     ~9k public winners, no heap. idx_mls_listings_winner_active also fits.
--   * The ORDER BY is an expression, so the qualifying CSAR winners (a few
--     thousand) are sorted rather than read in index order; that costs one
--     index probe per listing, fine at every-10-minute cadence.
--   * idx_mls_media_no_local_url (listing_key) WHERE local_url = '' OR
--     local_url IS NULL backs the "any photo missing" test; the predicate is
--     written the same way so the partial index applies. It is repeated in
--     priority mode as a cheap pre-check: a listing with a missing cover
--     photo always has a missing photo, and most listings have none.
--   * idx_mls_media_listing (listing_key, "order") serves the cover window.
-- Tie order inside a listing: "order", then media_key in byte order, the same
-- as sortByOrder in supabase/functions/navica-sync/helpers.ts.
CREATE OR REPLACE FUNCTION public.csar_media_backfill_queue(
  p_limit int,
  p_priority int DEFAULT NULL
)
RETURNS TABLE (listing_key text, listing_id text)
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = public
AS $fn$
  SELECT l.listing_key, l.listing_id
  FROM mls_listings l
  WHERE l.originating_system_name = 'CSAR'
    AND l.is_winner = TRUE
    AND l.mlg_can_view = TRUE
    AND l.standard_status IN ('Active', 'Active Under Contract', 'Pending')
    AND l.property_type <> 'Residential Lease'
    AND l.property_type <> 'Commercial Lease'
    AND COALESCE(l.internet_entire_listing_display_yn, TRUE) = TRUE
    AND 'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::text[]))
    AND EXISTS (
      SELECT 1
      FROM mls_media m
      WHERE m.listing_key = l.listing_key
        AND (m.local_url = '' OR m.local_url IS NULL)
    )
    AND (
      p_priority IS NULL
      OR p_priority < 1
      OR EXISTS (
        SELECT 1
        FROM (
          SELECT c.local_url
          FROM mls_media c
          WHERE c.listing_key = l.listing_key
          ORDER BY c."order", c.media_key COLLATE "C"
          LIMIT GREATEST(p_priority, 1)
        ) cover
        WHERE cover.local_url = '' OR cover.local_url IS NULL
      )
    )
  -- Fill mode (p_priority NULL or < 1) is shuffled; random() is why the
  -- function is VOLATILE. Priority mode keeps newest first.
  ORDER BY CASE WHEN p_priority >= 1 THEN 0 ELSE random() END,
           l.modification_timestamp DESC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 40), 1), 500);
$fn$;

-- Supabase grants EXECUTE on new public functions to anon and authenticated
-- by default, so revoking from PUBLIC alone would leave it callable.
REVOKE ALL ON FUNCTION public.csar_media_backfill_queue(int, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.csar_media_backfill_queue(int, int) TO service_role;

-- 2. Cron jobs ───────────────────────────────────────────────────────────
DO $do$
BEGIN
  PERFORM cron.unschedule('navica-backfill-media-priority');
EXCEPTION WHEN OTHERS THEN
  NULL;
END
$do$;

DO $do$
BEGIN
  PERFORM cron.unschedule('navica-backfill-media-fill');
EXCEPTION WHEN OTHERS THEN
  NULL;
END
$do$;

-- Priority pass: the first 2 photos (card and its backup) of up to 150
-- listings, every 10 minutes.
SELECT cron.schedule(
  'navica-backfill-media-priority',
  '4,14,24,34,44,54 * * * *',
  $cron$
  SELECT net.http_post(
    url := 'https://kzaabnnwjupjqvydiqlz.supabase.co/functions/v1/navica-sync',
    headers := jsonb_build_object(
      'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret' LIMIT 1),
      'Content-Type', 'application/json',
      'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imt6YWFibm53anVwanF2eWRpcWx6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzExMTE5NDMsImV4cCI6MjA4NjY4Nzk0M30.2B2sJnAuDim_yhn5UFKxXzdZw58ne4E20-ulW8pTwPA'
    ),
    body := '{"action":"backfill-media","limit":150,"maxPhotos":2}'::jsonb
  );
  $cron$
);

-- Fill pass: every remaining photo of up to 15 listings, every 10 minutes.
SELECT cron.schedule(
  'navica-backfill-media-fill',
  '9,19,29,39,49,59 * * * *',
  $cron$
  SELECT net.http_post(
    url := 'https://kzaabnnwjupjqvydiqlz.supabase.co/functions/v1/navica-sync',
    headers := jsonb_build_object(
      'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret' LIMIT 1),
      'Content-Type', 'application/json',
      'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imt6YWFibm53anVwanF2eWRpcWx6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzExMTE5NDMsImV4cCI6MjA4NjY4Nzk0M30.2B2sJnAuDim_yhn5UFKxXzdZw58ne4E20-ulW8pTwPA'
    ),
    body := '{"action":"backfill-media","limit":15}'::jsonb
  );
  $cron$
);
