-- ═══════════════════════════════════════════════════════════════════════
-- Require a server-side secret on the cron-only edge functions
-- ═══════════════════════════════════════════════════════════════════════
-- DO NOT PUSH UNTIL CORY APPROVES APPLYING TO PRODUCTION.
--
-- PROBLEM (verified 2026-12-21): mls-sync and navica-sync run with
-- verify_jwt off and checked nothing about the caller; search-alerts only
-- needed the public anon key, which ships in app.js. A POST to
-- /functions/v1/mls-sync with {"action":"health","filter":...,"expand":"Documents"}
-- proxied an arbitrary MLS Grid query with MLS_GRID_TOKEN and returned broker
-- back-office data. Any visitor could also start initial-import, backfill-*
-- or media-refresh and burn the MLS Grid / Navica rate limits (MLS Grid can
-- suspend the account for that), or fire the saved-search email run.
--
-- FIX: the functions now reject (401) any request without either
--   x-cron-secret: <Vault secret cron_secret>, or
--   Authorization: Bearer <service role key>
-- (supabase/functions/_shared/cron-auth.ts). This migration:
--   1. creates the Vault secret `cron_secret` with a random value, generated
--      here so it never exists in git or on anyone's disk;
--   2. adds public.get_cron_secret(), executable by service_role only, which
--      the functions use to read it;
--   3. adds the x-cron-secret header to every pg_cron job that calls one of
--      the gated functions. The header is inserted into each job's existing
--      command with cron.alter_job, so schedules, bodies and any hand edits
--      made on production are kept as they are. The value is looked up from
--      Vault when the job runs; it is not written into cron.job.
--
-- ORDER: push this migration BEFORE deploying the functions. Old function
-- code ignores the extra header, so the crons keep working in between.
--
-- PR #118 (fix/mls-offmarket-reconcile) reschedules navica-sync-properties
-- in 20261209000002_navica_cron_unfiltered.sql with only the anon header. If
-- that migration is applied after this one, re-run step 3 below (it is
-- idempotent) or that job will get 401s.
--
-- Every step is idempotent, so a partial run can simply be pushed again.
-- ═══════════════════════════════════════════════════════════════════════

-- 1. Vault secret ───────────────────────────────────────────────────────
DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'cron_secret') THEN
    PERFORM vault.create_secret(
      replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
      'cron_secret',
      'x-cron-secret sent by pg_cron to mls-sync, navica-sync and search-alerts. '
        || 'Read by public.get_cron_secret(). See 20261221000020.'
    );
  END IF;
END
$do$;

-- 2. Service-role-only reader for the edge functions ─────────────────────
CREATE OR REPLACE FUNCTION public.get_cron_secret()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
  SELECT decrypted_secret
  FROM vault.decrypted_secrets
  WHERE name = 'cron_secret'
  LIMIT 1;
$fn$;

-- Supabase grants EXECUTE on new public functions to anon and authenticated
-- by default, so revoking from PUBLIC alone would leave it callable.
REVOKE ALL ON FUNCTION public.get_cron_secret() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_cron_secret() TO service_role;

-- 3. Add the header to every cron job that calls a gated function ────────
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
    RAISE EXCEPTION 'Vault secret cron_secret is missing or empty';
  END IF;

  FOR j IN
    SELECT jobid, jobname, command
    FROM cron.job
    WHERE command ~ '/functions/v1/(mls-sync|navica-sync|search-alerts|public-records-sync)\M'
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

-- 4. Nothing calling a gated function may be left without the header ────
DO $do$
DECLARE
  v_left text;
BEGIN
  SELECT string_agg(jobname || ' (' || jobid || ')', ', ')
  INTO v_left
  FROM cron.job
  WHERE command ~ '/functions/v1/(mls-sync|navica-sync|search-alerts|public-records-sync)\M'
    AND command !~ 'x-cron-secret';

  IF v_left IS NOT NULL THEN
    RAISE EXCEPTION 'cron jobs still call a gated function without x-cron-secret: %', v_left;
  END IF;
END
$do$;
