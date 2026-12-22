// Checks for supabase/migrations/20261222000055_canopy_gallery_fill_faster.sql:
// the Canopy fill job runs four times an hour with a small enough limit that
// a worst-case run ends inside mls-sync's 5-minute stale-lock window and
// before the next mls-sync job that needs the MLS Grid lock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const MIG = read("supabase/migrations/20261222000055_canopy_gallery_fill_faster.sql");
const SYNC = read("supabase/functions/mls-sync/index.ts");

const SCHEDULE = /schedule := '([^']+)'/.exec(MIG)[1];
const MINUTES = SCHEDULE.split(" ")[0].split(",").map(Number);
const LIMIT = Number(/'"limit":(\d+)'\)/.exec(MIG)[1]);

test("000055: alters only the Canopy fill job, keeping its command apart from the limit", () => {
  assert.match(MIG, /FROM cron\.job WHERE jobname = 'mls-grid-backfill-media-fill';/);
  assert.match(MIG, /IF v_jobid IS NULL THEN\s+RAISE EXCEPTION/);
  assert.match(MIG, /position\('x-cron-secret' IN v_command\) = 0 THEN\s+RAISE EXCEPTION/);
  assert.match(MIG, /v_new := regexp_replace\(v_command, '"limit":\\s\*\\d\+', '"limit":4'\);/);
  assert.match(MIG, /PERFORM cron\.alter_job\(job_id := v_jobid, schedule := '1,16,31,46 \* \* \* \*', command := v_new\);/);
  assert.equal((MIG.match(/cron\.(schedule|unschedule|alter_job)\(/g) || []).length, 1, "one cron change");
});

test("000055: a worst-case run ends inside the 5-minute stale-lock window", () => {
  const stale = Number(/const LOCK_STALE_MS = (\d+) \* 60 \* 1000;/.exec(SYNC)[1]) * 60;
  const gapMs = Number(/const MLS_GRID_MIN_GAP_MS = (\d+);/.exec(SYNC)[1]);
  assert.equal(stale, 300);
  assert.ok(gapMs >= 750, "per-request pacing unchanged");
  // Largest Canopy gallery on 2026-12-22: 48 photos. Observed ~1.1-1.3 s per request.
  const worstSecs = LIMIT * (1 + 48) * 1.3;
  assert.ok(worstSecs < stale - 30, `worst case ${worstSecs.toFixed(0)} s`);
});

test("000055: each run starts after a priority run and ends before the next lock holder", () => {
  // mls-sync jobs that take the MLS Grid lock, start minute -> typical length (min).
  const others = { 7: 1, 22: 1, 37: 1, 52: 1, 40: 2, 12: 2, 27: 2, 42: 2, 57: 2 };
  const worstMin = Math.ceil((LIMIT * 49 * 1.3) / 60);
  for (const m of MINUTES) {
    for (const [s, len] of Object.entries(others).map(([k, v]) => [Number(k), v])) {
      const otherEnd = (s + len) % 60;
      const ourEnd = m + worstMin;
      const overlaps = (a0, a1, b0, b1) => a0 < b1 && b0 < a1;
      for (const shift of [-60, 0, 60]) {
        assert.ok(!overlaps(m, ourEnd, s + shift, s + shift + len), `:${m} run vs :${s} job (ends :${otherEnd})`);
      }
    }
  }
  assert.deepEqual(MINUTES, [1, 16, 31, 46]);
  assert.equal(LIMIT, 4);
});
