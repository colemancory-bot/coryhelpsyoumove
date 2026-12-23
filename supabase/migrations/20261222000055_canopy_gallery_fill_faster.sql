-- ═══════════════════════════════════════════════════════════════════════
-- Canopy gallery copy: four fill runs an hour, 4 listings a run
-- ═══════════════════════════════════════════════════════════════════════
--
-- WHY: on 2026-12-22 Canopy had 101k of its 174k public winner photos
-- without an R2 copy (2,118 of 6,225 winners with a full gallery). The fill
-- pass ran once an hour (:16) for 5 listings (~130 MLS Grid requests), about
-- a month of work, and on-demand requests (20261222000050) waited up to an
-- hour for a Canopy slot.
--
-- WHAT: mls-grid-backfill-media-fill moves from '16 * * * *' (limit 5) to
-- '1,16,31,46 * * * *' (limit 4): 16 listings an hour instead of 5. Only the
-- schedule and the "limit" in the body change; the rest of the command
-- (x-cron-secret from Vault, headers, URL) is kept as it is on production.
--
-- WHY THESE NUMBERS (MLS Grid, see the notes at the top of mls-sync):
--   * Lock: every mls-sync MLS Grid action takes one single-flight lock, and
--     a lock older than 5 minutes counts as stale and can be taken over. A
--     fill run must end well inside 5 minutes, or the next sync could run
--     alongside it (parallel requests, Best Practice §7). mls-sync's fill has
--     no time budget, so the listing count bounds it: worst case 4 listings
--     x (1 OData call + 48 photos, the most any Canopy winner has) x ~1.3 s
--     = ~4.2 minutes; a typical run (~25 missing photos each) is ~2 minutes.
--   * Windows: each run starts after a priority run (:12/:27/:42/:57, ~100 s)
--     and ends before the next sync (:07/:22/:37/:52; :40 full sync), so
--     runs do not meet on the lock: :01 -> :07, :16 -> :22, :31 -> :37,
--     :46 -> :52.
--   * Volume: ~11k MLS Grid requests in the 24 h to 2026-12-22 22:50 UTC.
--     This adds ~7k a day, to ~18k: 45% of the 40,000/24 h warning line
--     (suspension 60,000), ~750 an hour against 7,200. Pacing per request is
--     unchanged (750 ms global gap, under the 2 RPS guidance).
--   * The fill pass got no 429s from media.mlsgrid.com in the 3 h before
--     this change; the 429s came from the priority pass re-trying the same
--     44 photos (22 listings) every run.
--
-- Idempotent: the DO block sets the same schedule and limit every time, and
-- stops with an error if the job or its "limit" is not what it expects.
-- ═══════════════════════════════════════════════════════════════════════

DO $do$
DECLARE
  v_jobid   bigint;
  v_command text;
  v_new     text;
BEGIN
  SELECT jobid, command INTO v_jobid, v_command
  FROM cron.job WHERE jobname = 'mls-grid-backfill-media-fill';
  IF v_jobid IS NULL THEN
    RAISE EXCEPTION 'cron job mls-grid-backfill-media-fill not found';
  END IF;
  IF position('x-cron-secret' IN v_command) = 0 THEN
    RAISE EXCEPTION 'mls-grid-backfill-media-fill does not send x-cron-secret; fix that first';
  END IF;

  v_new := regexp_replace(v_command, '"limit":\s*\d+', '"limit":4');
  IF v_new = v_command AND position('"limit":4' IN v_command) = 0 THEN
    RAISE EXCEPTION 'no "limit" found in the mls-grid-backfill-media-fill body';
  END IF;

  PERFORM cron.alter_job(job_id := v_jobid, schedule := '1,16,31,46 * * * *', command := v_new);
END
$do$;
