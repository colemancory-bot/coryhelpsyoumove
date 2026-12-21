-- ═══════════════════════════════════════════════════════════════════════
-- Send the cron secret to cma-extract-features
-- ═══════════════════════════════════════════════════════════════════════
-- DO NOT PUSH UNTIL CORY APPROVES.
--
-- PROBLEM (verified 2026-12-21): cma-engine, cma-pdf and cma-extract-features
-- work through the service-role client and checked nothing about the caller.
-- crm.js called them with the public anon key, so anyone with that key could
-- list, read and delete client CMA reports, start Claude API runs and run
-- MLS Grid / Navica lookups. cma-extract-features runs with verify_jwt off,
-- so it needed no key at all.
--
-- FIX: the functions now let in only a signed-in admin, the service-role key
-- or, for cma-extract-features only, the pg_cron header
--   x-cron-secret: <Vault secret cron_secret>
-- (supabase/functions/_shared/admin-auth.ts). The weekly job
-- cma-extract-new-weekly (20260714000002_cma_extract_new_cron.sql) sends only
-- the anon key, so once the new function code is deployed it would get 401.
-- This migration adds the x-cron-secret header to every pg_cron job that
-- calls cma-extract-features, the same way 20261221000020 does for the sync
-- jobs: the header is inserted into each job's existing command with
-- cron.alter_job (schedule, body and any hand edits on production are kept),
-- and the value is looked up from Vault when the job runs, not written into
-- cron.job.
--
-- ORDER:
--   1. 20261221000020_cron_secret_for_sync_functions.sql must be applied
--      first. It creates the Vault secret cron_secret and the RPC
--      public.get_cron_secret() that the function uses to read it. This
--      migration stops with an error if the secret is missing.
--   2. Push this migration BEFORE deploying the new cma-extract-features.
--      The old function code ignores the extra header, so the cron keeps
--      working in between.
--
-- Idempotent: jobs that already send the header are skipped, so it can be
-- pushed again after a partial run.
-- ═══════════════════════════════════════════════════════════════════════

-- 1. Add the header to every cron job that calls cma-extract-features ────
DO $do$
DECLARE
  j        record;
  v_new    text;
  v_count  int := 0;
  -- Inserted right after "headers := jsonb_build_object(".
  v_header constant text :=
    E'\n      ''x-cron-secret'', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = ''cron_secret'' LIMIT 1),';
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM vault.decrypted_secrets
    WHERE name = 'cron_secret' AND coalesce(decrypted_secret, '') <> ''
  ) THEN
    RAISE EXCEPTION 'Vault secret cron_secret is missing or empty: apply 20261221000020_cron_secret_for_sync_functions.sql first';
  END IF;

  FOR j IN
    SELECT jobid, jobname, command
    FROM cron.job
    WHERE command ~ '/functions/v1/cma-extract-features\M'
      AND command !~ 'x-cron-secret'
    ORDER BY jobid
  LOOP
    v_new := regexp_replace(
      j.command,
      '(headers\s*:=\s*jsonb_build_object\s*\()',
      '\1' || v_header
    );
    IF v_new = j.command THEN
      RAISE EXCEPTION 'cron job % (%) has no "headers := jsonb_build_object(" to add the secret to',
        j.jobid, j.jobname;
    END IF;
    PERFORM cron.alter_job(job_id := j.jobid, command := v_new);
    v_count := v_count + 1;
    RAISE NOTICE 'cron job % (%) now sends x-cron-secret', j.jobid, j.jobname;
  END LOOP;

  RAISE NOTICE '% cron job(s) updated', v_count;
END
$do$;

-- 2. Nothing calling cma-extract-features may be left without the header ─
DO $do$
DECLARE
  v_left text;
BEGIN
  SELECT string_agg(jobname || ' (' || jobid || ')', ', ')
  INTO v_left
  FROM cron.job
  WHERE command ~ '/functions/v1/cma-extract-features\M'
    AND command !~ 'x-cron-secret';

  IF v_left IS NOT NULL THEN
    RAISE EXCEPTION 'cron jobs still call cma-extract-features without x-cron-secret: %', v_left;
  END IF;
END
$do$;
