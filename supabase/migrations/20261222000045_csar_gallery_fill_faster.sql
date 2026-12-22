-- ═══════════════════════════════════════════════════════════════════════
-- CSAR gallery copy: run the fill pass every 10 minutes, 25 listings a run
-- ═══════════════════════════════════════════════════════════════════════
--
-- WHY: CSAR covers finished on 2026-12-22 (2,624 of 2,654 winners with
-- photos, the rest have source photos that return 403 or no photos at all),
-- but only 334 CSAR winners had their full gallery in R2; 2,289 had just the
-- first 1-2 photos. The site cannot switch to R2-only display (PR #133)
-- until galleries are copied, and at 10 listings x 3 runs an hour the
-- remaining ~72,000 photos take about 3.5 days.
--
-- WHAT: navica-backfill-media-fill moves from 14,34,54 (limit 10) to
-- 9,19,29,39,49,59 (limit 25). Same concurrency (4) and budget (60 s): a
-- run stops starting photos after 60 s, so a 25-listing run (~800 photos)
-- that cannot finish defers the rest to the next run. Expected: ~4,800
-- photos an hour, galleries done in about 16 hours.
--
-- SCHEDULE: the new minutes avoid every existing job (navica-sync */15 and
-- :05; mls-sync :07/:22/:37/:52, :35, :40; Canopy backfill :12/:27/:42/:57
-- and :16; cleanup :37; prune :08) and sit 5 minutes from the CSAR
-- priority pass at 4,24,44, which is unchanged.
--
-- PACING: production is a Micro instance (1 GB). Each copied photo is one
-- single-row UPDATE, at most 4 at a time, as before; this raises the CSAR
-- write rate from ~1,560 to ~5,400 row updates an hour, in 60 s bursts.
-- Memory and swap were steady through the cover backfill (313 MB available,
-- ~240 MB swap used on 2026-12-22 08:32 UTC). If they drop, set the limit
-- back to 10 here and re-push.
--
-- The cron command reads the Vault secret cron_secret at run time, exactly
-- as in 20261222000020_csar_photo_backfill.sql.
--
-- Idempotent: the job is unscheduled (if present) before it is scheduled.
-- ═══════════════════════════════════════════════════════════════════════

DO $do$
BEGIN
  PERFORM cron.unschedule('navica-backfill-media-fill');
EXCEPTION WHEN OTHERS THEN
  NULL;
END
$do$;

-- Fill pass: every remaining photo of up to 25 listings, six times an hour.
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
    body := '{"action":"backfill-media","limit":25,"concurrency":4,"budgetMs":60000}'::jsonb
  );
  $cron$
);
