-- ═══════════════════════════════════════════════════════════════════════
-- Off-market reconciliation for mls_listings (MLS Rule 11B)
-- ═══════════════════════════════════════════════════════════════════════
-- DO NOT PUSH THIS MIGRATION UNTIL CORY APPROVES APPLYING TO PRODUCTION.
-- Once this migration, the mls-reconcile edge function and the shared secret
-- (below) all exist, the cron job starts WRITING to mls_listings every day
-- (apply:true). Run the function by hand in dry-run mode first and review
-- the counts and samples before pushing.
--
-- INCIDENT (2026-12): navica-sync and mls-sync are incremental. They only see
-- a status change when the feed returns a record with a newer modification
-- timestamp. A listing that simply drops out of the feed is never seen again,
-- so its row stays standard_status = 'Active' and keeps showing on the public
-- site. MLS 26047651 was withdrawn but still Active locally since 2026-07-08.
-- Production at the time: 2,016 CSAR Active + 997 CSAR Pending public rows,
-- ~715 / ~590 of them last modified before Aug 1. Showing off-market listings
-- violates MLS Rule 11B.
--
-- FIX: supabase/functions/mls-reconcile compares our public rows against the
-- full set of keys each feed currently reports as active, and moves the
-- leftovers to a non-public status. Every public path (RLS policies in
-- 20260424000001 and 20260602000002, search_listings, home_featured, the CMA
-- subject search) requires standard_status IN ('Active','Active Under
-- Contract','Pending'), so a status change hides the row from anon and keeps
-- the data for admin CMA use. mls_listings_winner_recalc re-elects the
-- cross-MLS winner on the status change by itself.
--
-- WHY A DISTINCT 'Off Market' STATUS: when the feed still has the record
-- (Navica lookup), the row gets the feed's real status (Withdrawn, Expired,
-- Canceled, Closed). When the feed no longer returns it at all, we write the
-- literal 'Off Market'. It is not a RESO StandardStatus value on purpose: it
-- means "our reconciler hid this because the feed stopped returning it", so
-- those rows are easy to find, never mistaken for real sold/expired data
-- (CMA comps want 'Closed' with a close price), and the function restores
-- them automatically if the key shows up in the feed's active set again.
--
-- UNDO a run (each run stamps every row it touched with its scan start time,
-- shown as started_at in mls_reconcile_runs):
--   UPDATE mls_listings
--      SET standard_status = status_before_off_market,
--          status_before_off_market = NULL,
--          off_market_detected_at = NULL,
--          updated_at = now()
--    WHERE off_market_detected_at = '<run ts>'
--      AND standard_status NOT IN ('Active','Active Under Contract','Pending');
-- The last line skips rows the incremental sync has since moved back to an
-- active status by itself.
--
-- OUT-OF-BAND SETUP (not in this file, so the secret is not in migration
-- history; same pattern as 20260827000001_favorite_notify.sql):
--   SELECT vault.create_secret('<value>', 'mls_reconcile_secret',
--     'x-admin-secret for the mls-reconcile edge function (daily cron)');
--   supabase secrets set MLS_RECONCILE_SECRET=<same value>
--   supabase functions deploy mls-reconcile --no-verify-jwt
-- Without the Vault secret the cron job logs a WARNING and does nothing.
-- ═══════════════════════════════════════════════════════════════════════

-- ── Columns ────────────────────────────────────────────────────────────
ALTER TABLE public.mls_listings
  ADD COLUMN IF NOT EXISTS off_market_detected_at timestamptz,
  ADD COLUMN IF NOT EXISTS status_before_off_market text;

COMMENT ON COLUMN public.mls_listings.off_market_detected_at IS
  'Set by mls-reconcile when the listing dropped out of its feed''s active set: the scan start time of that run (same value for every row of one run, so a run can be undone). NULL when never reconciled or after a restore.';
COMMENT ON COLUMN public.mls_listings.status_before_off_market IS
  'standard_status the row had before mls-reconcile moved it off market (Active / Active Under Contract / Pending). Used to undo a run.';

-- Anon column grants: 20260530000001_lock_private_columns_from_anon.sql
-- revoked anon's table-wide SELECT on mls_listings and granted back an
-- explicit column list. New columns are therefore NOT readable by anon, and
-- these two are deliberately left out of that list: they are internal audit
-- fields with no use on the public site.

-- Lets the undo query and audits find a run's rows without a table scan.
CREATE INDEX IF NOT EXISTS mls_listings_off_market_detected_at_idx
  ON public.mls_listings (off_market_detected_at)
  WHERE off_market_detected_at IS NOT NULL;

-- ── Run log ────────────────────────────────────────────────────────────
-- One row per feed per invocation, dry runs included, so the effect of each
-- daily run (and any abort) is visible without digging through function logs.
CREATE TABLE IF NOT EXISTS public.mls_reconcile_runs (
  id             bigserial PRIMARY KEY,
  feed           text NOT NULL,              -- 'navica' | 'canopy'
  apply          boolean NOT NULL DEFAULT false,
  started_at     timestamptz NOT NULL DEFAULT now(),  -- equals off_market_detected_at of rows it marked
  finished_at    timestamptz,
  local_count    int,                        -- public rows of this feed at scan start
  feed_count     int,                        -- active keys the feed returned
  missing_count  int,                        -- local rows absent from the feed (after the 2h race guard)
  marked_count   int,                        -- rows actually moved off market (0 on dry runs)
  restored_count int,                        -- 'Off Market' rows restored to the feed's status
  aborted        text,                       -- NULL, or why nothing was written
  summary        jsonb                       -- counts by new status, mismatches, lookup stats, warnings
);

CREATE INDEX IF NOT EXISTS mls_reconcile_runs_started_at_idx
  ON public.mls_reconcile_runs (started_at DESC);

-- Service role only (it bypasses RLS). No policies: anon and authenticated
-- get nothing.
ALTER TABLE public.mls_reconcile_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.mls_reconcile_runs FROM anon, authenticated;
REVOKE ALL ON SEQUENCE public.mls_reconcile_runs_id_seq FROM anon, authenticated;

-- ── Cron wrapper ───────────────────────────────────────────────────────
-- The shared secret comes from Vault rather than being inlined (see
-- 20260827000001_favorite_notify.sql for why).
--
-- Two requests, one per feed, instead of a single feed:"all" call: Supabase
-- returns 504 if a function sends no response within 150s, and the Navica
-- per-key lookups alone can take most of that on a large run. Separate
-- invocations each get the full time budget. They do not conflict: Navica
-- never calls MLS Grid, Canopy takes the shared MLS Grid lock, and they write
-- disjoint rows.
CREATE OR REPLACE FUNCTION public.run_mls_reconcile()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_secret text;
  v_feed text;
BEGIN
  SELECT decrypted_secret INTO v_secret
  FROM vault.decrypted_secrets
  WHERE name = 'mls_reconcile_secret'
  LIMIT 1;

  IF v_secret IS NULL OR v_secret = '' THEN
    RAISE WARNING 'run_mls_reconcile: vault secret mls_reconcile_secret missing, skipping';
    RETURN;
  END IF;

  FOREACH v_feed IN ARRAY ARRAY['navica', 'canopy'] LOOP
    PERFORM net.http_post(
      url     := 'https://kzaabnnwjupjqvydiqlz.supabase.co/functions/v1/mls-reconcile',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-admin-secret', v_secret
      ),
      body    := jsonb_build_object('feed', v_feed, 'apply', true),
      timeout_milliseconds := 300000
    );
  END LOOP;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.run_mls_reconcile() FROM PUBLIC, anon, authenticated;

-- ── Schedule ───────────────────────────────────────────────────────────
-- 09:40 UTC daily (5:40am EDT / 4:40am EST), clear of the existing crons at
-- :00 :05 :07 :15 :20 :22 :30 :35 :37 :45 :52. Re-runnable: drop the job
-- first if it already exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'mls-reconcile-daily') THEN
    PERFORM cron.unschedule('mls-reconcile-daily');
  END IF;
END
$$;

SELECT cron.schedule(
  'mls-reconcile-daily',
  '40 9 * * *',
  $$SELECT public.run_mls_reconcile();$$
);
