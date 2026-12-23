-- ═══════════════════════════════════════════════════════════════════════
-- R2 photo backfill for both MLSs: copy CSAR (Navica) photos to R2, and
-- give new Canopy (MLS Grid) listings their cover photos first
-- ═══════════════════════════════════════════════════════════════════════
-- DO NOT PUSH UNTIL CORY APPROVES APPLYING TO PRODUCTION.
--
-- PROBLEM: displayed MLS photos must come from our own R2 storage
-- (mls_media.local_url), never hotlinked.
--   CSAR photos never got there:
--   * navica-sync defined an R2 upload helper but never called it, and every
--     time a CSAR listing synced it deleted the listing's mls_media rows and
--     re-inserted them with local_url = '';
--   * mls-sync's backfill-media only handles Canopy (MLS Grid API).
--   So the site shows CSAR photos straight from the Navica CDN (media_url).
--   Measured 2026-12-21 (read-only): 2,635 of 2,661 public CSAR winners had
--   no R2 cover; 84,864 CSAR photos missing. CSAR rows store
--   originating_system_name = 'Carolina Smokies AOR' (Navica's value; the
--   'CSAR' constant in navica-sync is only a fallback), Canopy rows
--   'carolina'.
--   Canopy covers lag:
--   * mls-sync's priority pass (maxPhotos=2) took the 30 listings with the
--     newest missing mls_media rows and downloaded the first 2 MISSING photos
--     of each. A listing whose cover was done but whose gallery was not stayed
--     at the top, so each run gave 2 more gallery photos to the same ~30
--     listings: 2,826 listings processed in 24 h, 268 got rows; 1,896 of
--     6,307 public Canopy winners had no R2 cover; new listings waited a
--     median 67 h (p90 424 h) for a cover copy.
--   * mls-grid-backfill-media-fill ('13 * * * *') always returned
--     "skipped: locked": the :12 priority run holds the MLS Grid single-flight
--     lock. It never ran.
--
-- FIX (functions deployed separately):
--   * navica-sync, new action "backfill-media": takes CSAR listings from the
--     queue function below, downloads each missing photo from its media_url
--     (public CDN, no Navica API call), uploads it through the R2 worker
--     proxy as listings/<listing_id>/<media_key>.<ext>, and sets local_url
--     only if the row is unchanged since it was read. Its per-record sync now
--     reads the listing's existing copies before the delete + re-insert and
--     carries local_url over to rows whose media_key and media_url match
--     (one DB read per record; no download or upload in the sync loop).
--   * mls-sync backfill-media: takes Canopy listings from the same queue
--     function, and in priority mode downloads only photos inside the cover
--     window (the first maxPhotos by Order). The queue's priority mode only
--     returns listings missing a cover photo, so gallery-only listings no
--     longer hold the priority slots.
--
-- THIS MIGRATION:
--   1. public.mls_media_backfill_queue(p_source, p_limit, p_priority):
--      listings of one MLS (originating_system_name = p_source) that are
--      public winners and miss a photo copy. p_priority = n: only listings
--      missing one of their first n photos by "order" (the cover photos),
--      newest first. NULL: any missing photo, in random order, so a few
--      listings whose photos always fail to download cannot hold the fill
--      pass's slots forever. Service role only.
--      (Drops csar_media_backfill_queue, an earlier draft of this function,
--      if a test database has it. Production never did.)
--   2. Two pg_cron jobs that call navica-sync with x-cron-secret:
--        navica-backfill-media-priority  4,24,44 * * * *
--          {"action":"backfill-media","limit":100,"maxPhotos":2,
--           "concurrency":4,"budgetMs":60000}
--        navica-backfill-media-fill      14,34,54 * * * *
--          {"action":"backfill-media","limit":10,
--           "concurrency":4,"budgetMs":60000}
--      These minutes avoid the existing jobs (navica-sync */15 and :05;
--      mls-sync :07/:22/:37/:52, :35, :40; Canopy backfill :12/:27/:42/:57
--      and the fill below at :16; cleanup :37; prune :08), and the two CSAR
--      passes alternate every 10 minutes. Each run stops starting photos
--      after 60 s (budgetMs), well under the 150 s edge limit, so runs do not
--      overlap.
--      PACING: production runs on a Micro instance (1 GB) since the
--      2026-12-21 out-of-memory, when heavy writes tipped it over. Each
--      copied photo is one single-row UPDATE (never a batch or table-wide
--      UPDATE), at most 4 at a time: at most ~200 row updates per priority
--      run (100 x 2) and ~320 per fill run (10 listings x ~32 photos), three
--      runs of each per hour. Expected: CSAR covers (2,635 listings) in about
--      9 hours, CSAR galleries in about 3 to 4 days. Raise limits only after
--      checking memory and swap in Supabase Observability over the first
--      runs.
--   3. mls-grid-backfill-media-fill moves from :13 to :16, after the :12
--      priority run (~70 s) has released the MLS Grid lock. cron.alter_job
--      changes only the schedule; the command, which already sends
--      x-cron-secret on production, is kept. No-op if the job is missing.
--
-- ORDER:
--   1. Deploy navica-sync (supabase functions deploy navica-sync
--      --no-verify-jwt). The old code does not know "backfill-media" and
--      would treat the new cron calls as a full sync.
--   2. Push this migration. It needs the Vault secret cron_secret from
--      20261221000020_cron_secret_for_sync_functions.sql and stops with an
--      error if it is missing. It creates the RPC the new mls-sync needs.
--   3. Deploy mls-sync (supabase functions deploy mls-sync --no-verify-jwt).
--      Between 2 and 3 the old mls-sync keeps working: it does not call the
--      RPC, and only its fill job's minute has changed.
--
-- Idempotent: DROP IF EXISTS / CREATE OR REPLACE, each navica job is
-- unscheduled (if present) before it is scheduled again, and the alter_job
-- sets the same schedule every time.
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
-- IDX-eligible active winners", 20261222000010), limited to one MLS. The
-- lease gates are plain <> (not COALESCE(...) <>) so the planner can prove
-- the predicates of the partial listing indexes; both syncs write
-- property_type as '' rather than NULL, and app.js's bulk loader uses the
-- same plain <>.
-- Index use (the planner picks):
--   * idx_mls_listings_bulk_winners (20261221000050) has this exact
--     predicate and INCLUDEs every column read here: index-only scan of the
--     ~9k public winners, no heap. idx_mls_listings_winner_active also fits.
--   * The ORDER BY is an expression, so the qualifying winners of one MLS
--     (a few thousand) are sorted rather than read in index order; that costs
--     one index probe per listing, fine at these cadences.
--   * idx_mls_media_no_local_url (listing_key) WHERE local_url = '' OR
--     local_url IS NULL backs the "any photo missing" test; the predicate is
--     written the same way so the partial index applies. It is repeated in
--     priority mode as a cheap pre-check: a listing with a missing cover
--     photo always has a missing photo, and most listings have none.
--   * idx_mls_media_listing (listing_key, "order") serves the cover window.
-- Tie order inside a listing: "order", then media_key in byte order, the same
-- as sortByOrder in supabase/functions/navica-sync/helpers.ts and the cover
-- window in mls-sync's backfill-media.
DROP FUNCTION IF EXISTS public.csar_media_backfill_queue(int, int);

CREATE OR REPLACE FUNCTION public.mls_media_backfill_queue(
  p_source text,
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
  WHERE l.originating_system_name = p_source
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
REVOKE ALL ON FUNCTION public.mls_media_backfill_queue(text, int, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mls_media_backfill_queue(text, int, int) TO service_role;

-- 2. navica-sync cron jobs ──────────────────────────────────────────────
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

-- Priority pass: the first 2 photos (card and its backup) of up to 100
-- listings, three times an hour (see PACING in the header).
SELECT cron.schedule(
  'navica-backfill-media-priority',
  '4,24,44 * * * *',
  $cron$
  SELECT net.http_post(
    url := 'https://kzaabnnwjupjqvydiqlz.supabase.co/functions/v1/navica-sync',
    headers := jsonb_build_object(
      'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret' LIMIT 1),
      'Content-Type', 'application/json',
      'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imt6YWFibm53anVwanF2eWRpcWx6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzExMTE5NDMsImV4cCI6MjA4NjY4Nzk0M30.2B2sJnAuDim_yhn5UFKxXzdZw58ne4E20-ulW8pTwPA'
    ),
    body := '{"action":"backfill-media","limit":100,"maxPhotos":2,"concurrency":4,"budgetMs":60000}'::jsonb
  );
  $cron$
);

-- Fill pass: every remaining photo of up to 10 listings, three times an hour.
SELECT cron.schedule(
  'navica-backfill-media-fill',
  '14,34,54 * * * *',
  $cron$
  SELECT net.http_post(
    url := 'https://kzaabnnwjupjqvydiqlz.supabase.co/functions/v1/navica-sync',
    headers := jsonb_build_object(
      'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret' LIMIT 1),
      'Content-Type', 'application/json',
      'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imt6YWFibm53anVwanF2eWRpcWx6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzExMTE5NDMsImV4cCI6MjA4NjY4Nzk0M30.2B2sJnAuDim_yhn5UFKxXzdZw58ne4E20-ulW8pTwPA'
    ),
    body := '{"action":"backfill-media","limit":10,"concurrency":4,"budgetMs":60000}'::jsonb
  );
  $cron$
);

-- 3. Canopy fill job: out of the priority run's lock window ─────────────
DO $do$
DECLARE
  v_jobid bigint;
BEGIN
  SELECT jobid INTO v_jobid FROM cron.job WHERE jobname = 'mls-grid-backfill-media-fill';
  IF v_jobid IS NULL THEN
    RAISE NOTICE 'cron job mls-grid-backfill-media-fill not found; schedule left unchanged';
  ELSE
    PERFORM cron.alter_job(job_id := v_jobid, schedule := '16 * * * *');
    RAISE NOTICE 'cron job % (mls-grid-backfill-media-fill) now runs at 16 * * * *', v_jobid;
  END IF;
END
$do$;
