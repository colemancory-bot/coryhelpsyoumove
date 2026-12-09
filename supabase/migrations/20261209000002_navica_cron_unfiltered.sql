-- ═══════════════════════════════════════════════════════════════════════
-- Navica: stop the 15-minute cron from skipping off-market status changes
-- ═══════════════════════════════════════════════════════════════════════
-- DO NOT PUSH THIS MIGRATION UNTIL CORY APPROVES APPLYING TO PRODUCTION.
--
-- ROOT CAUSE of the 2026-12 stale-listing incident (MLS 26047651 withdrawn on
-- Navica 2026-10-15, still Active on our site in December):
--
-- 20260225000035_navica_cron.sql scheduled two jobs that share ONE cursor,
-- mls_sync_state.resource_type = 'Navica_Property':
--   navica-sync-properties  */15  {"action":"sync-active", ...}
--       filter: StandardStatus in (Active, Pending, Active Under Contract)
--   navica-sync-full        5 * * * *  {"action":"sync", ...}  (no status filter)
-- sync-active saves the greatest APIModificationTimestamp it saw as the shared
-- cursor. Every off-market change (Withdrawn, Expired, Canceled, Closed, Hold)
-- that happened before that timestamp is never returned to sync-active (it is
-- filtered out) and is then skipped by the hourly full sync too, because the
-- full sync starts from the cursor sync-active already moved past it. Only
-- changes that landed in the few minutes between the :00 sync-active run and
-- the :05 full run got through.
--
-- Evidence (mls-reconcile dry run, 2026-12-09): 1,242 of 3,013 public CSAR
-- rows were no longer active on Navica. 1,231 of them are still in the feed
-- with a real status (771 Closed, 346 Withdrawn, 91 Expired, 23 Hold) and, in
-- every sampled row, an APIModificationTimestamp newer than ours. Navica did
-- report the change; our cursor walked past it.
--
-- FIX: the 15-minute job runs the unfiltered incremental "sync" for Property,
-- the same query the hourly job uses, so the cursor only ever advances past
-- records that were actually processed. Same schedule, same headers, same
-- per-invocation limit. sync-active stays in navica-sync for manual use only;
-- never schedule it again while it shares the Navica_Property cursor.
--
-- This only fixes changes from now on. Rows already missed are handled by the
-- mls-reconcile job (20261209000001_mls_offmarket_reconcile.sql).
-- ═══════════════════════════════════════════════════════════════════════

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'navica-sync-properties') THEN
    PERFORM cron.unschedule('navica-sync-properties');
  END IF;
END
$$;

SELECT cron.schedule(
  'navica-sync-properties',
  '*/15 * * * *',
  $$
  SELECT net.http_post(
    url := 'https://kzaabnnwjupjqvydiqlz.supabase.co/functions/v1/navica-sync',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imt6YWFibm53anVwanF2eWRpcWx6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzExMTE5NDMsImV4cCI6MjA4NjY4Nzk0M30.2B2sJnAuDim_yhn5UFKxXzdZw58ne4E20-ulW8pTwPA'
    ),
    body := '{"action":"sync","resource":"Property","limit":500}'::jsonb
  );
  $$
);
