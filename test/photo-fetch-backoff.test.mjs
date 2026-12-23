// Canopy photo fetch backoff
// (supabase/migrations/20261223000010_canopy_photo_fetch_backoff.sql) and the
// two mls-sync fixes that go with it:
//   * syncProperties compares PhotosChangeTimestamp as instants
//     (_shared/timestamps.ts sameInstant), so a re-sync no longer wipes the
//     listing's R2 copies;
//   * backfill-media stops downloading a listing at its first 429 and records
//     every fetch with mls_media_record_fetch, which the queue reads back.
// Static checks of the migration and mls-sync, unit tests of sameInstant, the
// real backfill-media loop run against stubs, and the SQL run in PGlite
// (Postgres compiled to WebAssembly). PGlite is not a project dependency;
// those tests skip unless it can be imported:
//     npm i --no-save @electric-sql/pglite && node --test test/photo-fetch-backoff.test.mjs
// or point PGLITE_MODULE at an install elsewhere (a file:// URL to its
// dist/index.js).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sameInstant } from "../supabase/functions/_shared/timestamps.ts";

// CRLF checkouts (core.autocrlf) read the same as LF ones.
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const M56 = read("supabase/migrations/20261222000056_fill_queue_request_step_plan.sql");
const MIG = read("supabase/migrations/20261223000010_canopy_photo_fetch_backoff.sql");
const MLS_SYNC = read("supabase/functions/mls-sync/index.ts");
const NAVICA = read("supabase/functions/navica-sync/index.ts");

const between = (src, a, b, from = 0) => {
  const i = src.indexOf(a, from);
  assert.ok(i > -1, `not found: ${a}`);
  const j = src.indexOf(b, i + a.length);
  assert.ok(j > -1, `not found after ${a}: ${b}`);
  return src.slice(i, j);
};
const queueFn = (src) => between(src, "CREATE OR REPLACE FUNCTION public.mls_media_backfill_queue(", "$fn$;");
const strip = (sql) => sql.replace(/--.*$/gm, "");
const norm = (s) => s.replace(/\s+/g, " ").trim();
// The added predicate, whitespace-normalized; the alias is the listing's.
const BACKOFF = / AND NOT EXISTS \( SELECT 1 FROM mls_media_fetch_attempts fa WHERE fa\.listing_key = ([a-z]+)\.listing_key AND fa\.retry_after > now\(\) \)/g;

const Q56 = norm(strip(queueFn(M56)));
const Q = norm(strip(queueFn(MIG)));

// ── (a) Migration text ──
test("queue: 000056's function word for word plus exactly four backoff predicates", () => {
  assert.equal((MIG.match(/CREATE OR REPLACE FUNCTION public\.mls_media_backfill_queue\(/g) || []).length, 1);
  const aliases = [...Q.matchAll(BACKOFF)].map((m) => m[1]);
  assert.deepEqual(aliases, ["l", "l", "s", "l"], "priority, step b, step c, step d");
  assert.equal((Q.match(/mls_media_fetch_attempts/g) || []).length, 4);
  assert.equal(Q.replace(BACKOFF, ""), Q56, "everything else unchanged: signature, attributes, steps, LIMITs, OFFSET 0");
});

test("queue: one predicate in each of priority, b, c and d; none in step a", () => {
  const body = norm(strip(queueFn(MIG)));
  const count = (s) => (s.match(BACKOFF) || []).length;
  const priority = between(body, "IF p_priority IS NOT NULL AND p_priority >= 1 THEN", "END IF;");
  const stepA = between(body, "INSERT INTO mls_media_fill_requests", "SELECT COALESCE(array_agg");
  const stepB = between(body, "SELECT COALESCE(array_agg", "IF cardinality(v_keys) > 0 THEN");
  const stepC = between(body, "v_left := v_limit - cardinality(v_keys);", "IF FOUND THEN");
  const stepD = body.slice(body.indexOf("IF FOUND THEN"));
  assert.equal(count(priority), 1);
  assert.match(priority, /AND \(c\.local_url = '' OR c\.local_url IS NULL\) \) AND NOT EXISTS \( SELECT 1 FROM mls_media_fetch_attempts fa WHERE fa\.listing_key = l\.listing_key AND fa\.retry_after > now\(\) \) ORDER BY l\.modification_timestamp DESC LIMIT v_limit;/);
  assert.equal(count(stepA), 0, "step a (Cory's requests) unchanged");
  assert.equal(count(stepB), 1);
  // Inside the LATERAL, before OFFSET 0.
  assert.match(stepB, /CROSS JOIN LATERAL \([^]*AND fa\.retry_after > now\(\) \) OFFSET 0 \) g/);
  assert.equal(count(stepC), 1);
  // Outer WHERE, after the LIMITed sample closes, next to the EXISTS.
  assert.match(stepC, /LIMIT v_left \* 10 \) s WHERE EXISTS \( SELECT 1 FROM mls_media m WHERE m\.listing_key = s\.listing_key AND \(m\.local_url = '' OR m\.local_url IS NULL\) \) AND NOT EXISTS \( SELECT 1 FROM mls_media_fetch_attempts fa WHERE fa\.listing_key = s\.listing_key AND fa\.retry_after > now\(\) \) LIMIT v_left;/);
  assert.ok(!between(stepC, "FROM (", ") s").includes("mls_media_fetch_attempts"), "not inside the sample");
  assert.equal(count(stepD), 1);
  assert.match(stepD, /AND fa\.retry_after > now\(\) \) ORDER BY random\(\) LIMIT v_left; END;/);
  // Each spot carries a comment.
  assert.equal((queueFn(MIG).match(/-- Backoff \(20261223000010\)/g) || []).length, 4);
});

test("queue grants: restated exactly as 000056 does, service_role only", () => {
  for (const g of [
    "REVOKE ALL ON FUNCTION public.mls_media_backfill_queue(text, int, int) FROM PUBLIC, anon, authenticated;",
    "GRANT EXECUTE ON FUNCTION public.mls_media_backfill_queue(text, int, int) TO service_role;",
  ]) {
    assert.ok(M56.includes(g), `000056 has: ${g}`);
    assert.ok(MIG.includes(g), `restated: ${g}`);
  }
  assert.ok(!/GRANT[^;]*_backfill_queue[^;]*TO[^;]*\b(anon|authenticated|PUBLIC)\b/i.test(MIG));
});

test("attempts table: columns, RLS with no policies, nothing for anon or authenticated", () => {
  const code = strip(MIG);
  assert.match(code, /CREATE TABLE IF NOT EXISTS public\.mls_media_fetch_attempts \(\s*listing_key\s+text\s+PRIMARY KEY,\s*last_attempt_at\s+timestamptz NOT NULL DEFAULT now\(\),\s*last_429_at\s+timestamptz,\s*consecutive_429\s+integer\s+NOT NULL DEFAULT 0,\s*retry_after\s+timestamptz NOT NULL\s*\);/);
  assert.match(code, /ALTER TABLE public\.mls_media_fetch_attempts ENABLE ROW LEVEL SECURITY;/);
  assert.ok(!/CREATE POLICY/i.test(code), "no policies");
  assert.match(code, /REVOKE ALL ON TABLE public\.mls_media_fetch_attempts FROM PUBLIC, anon, authenticated;/);
  assert.ok(!/GRANT[^;]*mls_media_fetch_attempts[^;]*TO[^;]*\b(anon|authenticated|PUBLIC)\b/i.test(code));
  assert.match(code, /COMMENT ON TABLE public\.mls_media_fetch_attempts IS/);
});

test("record function: invoker, pinned search_path, service_role only", () => {
  const fn = between(MIG, "CREATE OR REPLACE FUNCTION public.mls_media_record_fetch(", "$fn$;");
  assert.match(fn, /^CREATE OR REPLACE FUNCTION public\.mls_media_record_fetch\(p_listing_key text, p_got_429 boolean\)\nRETURNS void\n/);
  assert.match(fn, /\nSECURITY INVOKER\nSET search_path = public\n/);
  assert.ok(!/SECURITY DEFINER/.test(fn));
  assert.ok(MIG.includes("REVOKE ALL ON FUNCTION public.mls_media_record_fetch(text, boolean) FROM PUBLIC, anon, authenticated;"));
  assert.ok(MIG.includes("GRANT EXECUTE ON FUNCTION public.mls_media_record_fetch(text, boolean) TO service_role;"));
  assert.ok(!/GRANT[^;]*mls_media_record_fetch[^;]*TO[^;]*\b(anon|authenticated|PUBLIC)\b/i.test(MIG));
});

const REPAIR = between(MIG, "DO $repair$", "$repair$;", MIG.indexOf("-- 4. One-time repair"));
const QUEUE_GATES = [
  "l.is_winner = TRUE",
  "l.mlg_can_view = TRUE",
  "l.standard_status IN ('Active', 'Active Under Contract', 'Pending')",
  "l.property_type <> 'Residential Lease'",
  "l.property_type <> 'Commercial Lease'",
  "COALESCE(l.internet_entire_listing_display_yn, TRUE) = TRUE",
  "'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::text[]))",
];

test("migration: the repair is the only data change; no cron change, no index work", () => {
  // Outside function bodies and the repair block only DDL, grants, comments
  // and the schema reload.
  const outside = strip(MIG).replace(/AS \$fn\$[^]*?\$fn\$;/g, "").replace(/DO \$repair\$[^]*?\$repair\$;/g, "");
  assert.ok(!/^\s*(INSERT INTO|UPDATE|DELETE FROM)\b/im.test(outside), "no other data written");
  assert.ok(!/cron\./.test(strip(MIG)), "no cron change");
  assert.ok(!/CREATE (UNIQUE )?INDEX|DROP /i.test(strip(MIG)), "no index work");
  const code = strip(REPAIR);
  assert.equal((code.match(/\b(INSERT INTO|UPDATE|DELETE FROM)\b/g) || []).length, 1, "one write");
  assert.match(code, /INSERT INTO mls_media \(/);
  assert.match(MIG, /NOTIFY pgrst, 'reload schema';\s*$/);
});

test("repair: Canopy only, the queue's gates word for word, stranded listings only, idempotent", () => {
  const code = strip(REPAIR);
  assert.match(code, /WHERE l\.originating_system_name = 'carolina'/);
  for (const g of QUEUE_GATES) assert.ok(code.includes(g), g);
  assert.match(code, /AND l\.media_count > 0\s+AND NOT EXISTS \(\s*SELECT 1\s+FROM mls_media x\s+WHERE x\.listing_key = l\.listing_key\s*\)/);
  assert.match(code, /ON CONFLICT \(media_key\) DO NOTHING/);
  assert.match(code, /jsonb_array_elements\(c\.media\) WITH ORDINALITY/);
  // A non-array raw Media never reaches jsonb_array_elements.
  assert.match(code, /CASE WHEN jsonb_typeof\(l\.raw_data -> 'Media'\) = 'array'\s+THEN l\.raw_data -> 'Media' ELSE '\[\]'::jsonb END AS media/);
  assert.equal((code.match(/RAISE NOTICE/g) || []).length, 3);
  // The header says why a snapshot is enough.
  assert.match(MIG, /when backfill-media copies it, it re-reads the listing\n--    from MLS Grid and rebuilds its rows/);
});

// ── (b) mls-sync text ──
const BACKFILL = between(MLS_SYNC, 'if (action === "backfill-media") {', "// ── Backfill Closed");

test("syncProperties: photosChanged compares instants, not strings", () => {
  assert.ok(MLS_SYNC.includes('import { sameInstant } from "../_shared/timestamps.ts";'));
  assert.match(MLS_SYNC, /const photosChanged = !existing\s*\|\| !newPhotosTs\s*\|\| !existing\.photos_change_timestamp\s*\|\| !sameInstant\(newPhotosTs, existing\.photos_change_timestamp\);/);
  assert.ok(!/!==\s*existing\.photos_change_timestamp/.test(MLS_SYNC));
  assert.ok(!/photos_change_timestamp\s*!==/.test(MLS_SYNC));
  // A real change still deletes and re-inserts without copies.
  const block = between(MLS_SYNC, "if (media.length > 0 && rebuildMedia) {", "totalSynced++;");
  assert.ok(block.includes('await supabase.from("mls_media").delete().eq("listing_key", listingKey);'));
  assert.match(block, /local_url: "",/);
  assert.ok(block.includes("photoObjectKey(listingId, slug, index, ext)"), "comment says why copies are not carried over");
  // The stale cadence comment is gone.
  assert.ok(!/every 2 min/.test(MLS_SYNC));
  assert.ok(!/~2 min/.test(MLS_SYNC));
});

test("syncProperties: unchanged photos but no mls_media rows re-inserts them (self-heal)", () => {
  const sync = between(MLS_SYNC, "async function syncProperties(", "// ── Member Sync");
  const heal = between(sync, "let rebuildMedia = photosChanged;", "if (media.length > 0 && rebuildMedia) {");
  assert.match(heal, /if \(!photosChanged && media\.length > 0\) \{/);
  assert.match(heal, /\.from\("mls_media"\)\s*\.select\("id", \{ count: "exact", head: true \}\)\s*\.eq\("listing_key", listingKey\);/);
  assert.match(heal, /\} else if \(mediaRowCount === 0\) \{[^]{0,200}?rebuildMedia = true;/);
  // A failed count rebuilds nothing.
  assert.match(heal, /if \(countErr\) \{\s*console\.warn\([^;]*;\s*\} else if/);
  // DB reads only: no MLS Grid or R2 call anywhere in the sync's media handling.
  for (const banned of ["mlsGridFetch(", "uploadMediaToR2", "fetch("]) assert.ok(!heal.includes(banned), banned);
  assert.ok(heal.indexOf("rebuildMedia") < sync.indexOf("if (media.length > 0 && rebuildMedia) {"));
  assert.ok(!sync.includes("if (media.length > 0 && photosChanged) {"));
});

test("backfill-media: the old rows are deleted after the downloads, just before a checked insert", () => {
  const download = BACKFILL.indexOf("await uploadMediaToR2WithStatus(mUrl, lid, j, bfSlug)");
  const del = BACKFILL.indexOf('const { error: delErr } = await supabase.from("mls_media").delete().eq("listing_key", lk);');
  const ins = BACKFILL.indexOf('let { error: insErr } = await supabase.from("mls_media").insert(mediaRows);');
  const loopEnd = BACKFILL.indexOf("tally[outcome]++;");
  assert.ok(download > -1 && loopEnd > download && del > loopEnd && ins > del, "downloads, then delete, then insert");
  // The only full delete of a listing's rows is that one (the no-media path
  // deletes only uncopied rows).
  assert.equal((BACKFILL.match(/\.delete\(\)\.eq\("listing_key", lk\);/g) || []).length, 1);
  assert.match(BACKFILL, /if \(delErr\) \{\s*writeErrors\+\+;\s*console\.error\(/);
  assert.match(BACKFILL, /if \(insErr\) \{\s*console\.error\([^]{0,200}?retrying once`\);\s*\(\{ error: insErr \} = await supabase\.from\("mls_media"\)\.insert\(mediaRows\)\);\s*if \(insErr\) \{\s*writeErrors\+\+;\s*console\.error\(/);
});

test("backfill-media: budgetMs from the start of the action, default 110 s, both modes", () => {
  assert.ok(BACKFILL.startsWith('if (action === "backfill-media") {\n      const actionStartedAt = Date.now();\n'), "clock starts first");
  assert.match(BACKFILL, /const budgetMs = typeof body\.budgetMs === "number" && Number\.isFinite\(body\.budgetMs\)\s*\? Math\.min\(Math\.max\(Math\.round\(body\.budgetMs\), 1_000\), 130_000\)\s*: 110_000;/);
  assert.match(BACKFILL, /const overBudget = \(\) => Date\.now\(\) - actionStartedAt >= budgetMs;/);
  // Checked before each listing and before each download, in either mode.
  assert.match(BACKFILL, /if \(overBudget\(\)\) \{\s*stoppedForBudget = true;\s*break;\s*\}\s*listingsStarted\+\+;/);
  assert.match(BACKFILL, /\} else if \(overBudget\(\)\) \{[^]{0,500}?outcome = "budget";/);
  assert.ok(!/maxPhotos[^\n]*overBudget|overBudget[^\n]*maxPhotos/.test(BACKFILL), "not tied to a mode");
  assert.match(BACKFILL, /budgetSkipped, stoppedForBudget, budgetMs, listingsStarted, writeErrors,/);
  // The cron bodies are not touched by this change.
  assert.ok(!/budgetMs/.test(strip(MIG)));
});

test("uploadMediaToR2 is a thin wrapper over uploadMediaToR2WithStatus", () => {
  assert.match(MLS_SYNC, /async function uploadMediaToR2WithStatus\(\n  mediaUrl: string,\n  listingId: string,\n  order: number,\n  slug\?: string\n\): Promise<\{ url: string; status: number \| null \}> \{/);
  assert.match(MLS_SYNC, /async function uploadMediaToR2\([^)]*\): Promise<string> \{\n  return \(await uploadMediaToR2WithStatus\(mediaUrl, listingId, order, slug\)\)\.url;\n\}/);
  // Every early return carries the media status.
  const fn = between(MLS_SYNC, "async function uploadMediaToR2WithStatus(", "\n}\n");
  assert.ok(!/return "";/.test(fn));
  assert.ok(fn.includes("if (!r2Available()) return { url: \"\", status: null };"));
});

test("backfill-media records each fetched listing and stops downloading at a 429", () => {
  const rec = /await supabase\.rpc\("mls_media_record_fetch", \{\s*p_listing_key: lk,\s*p_got_429: got429,\s*\}\);/;
  assert.match(BACKFILL, rec);
  assert.equal((MLS_SYNC.match(/rpc\("mls_media_record_fetch"/g) || []).length, 1, "one call site, in backfill-media");
  const threw = BACKFILL.indexOf("targeted fetch failed");
  const tryAt = BACKFILL.indexOf("let got429 = false;\n        try {");
  const fin = BACKFILL.indexOf("} finally {", tryAt);
  assert.ok(threw > -1 && threw < tryAt && tryAt < fin && fin < BACKFILL.search(rec), "recorded in a finally after the fetch's catch");
  // After a 429 the download branch is not reached.
  const reused = BACKFILL.indexOf('outcome = "reused";');
  const held = BACKFILL.indexOf("} else if (got429) {");
  const download = BACKFILL.indexOf("await uploadMediaToR2WithStatus(mUrl, lid, j, bfSlug)");
  assert.ok(reused < held && held < download, "reuse, then the 429 stop, then a download");
  assert.match(BACKFILL, /if \(up\.status === 429\) \{\s*got429 = true;\s*outcome = "rateLimited";/);
  assert.match(BACKFILL, /rateLimited, listingsBackedOff,/);
  assert.ok(!NAVICA.includes("mls_media_record_fetch"), "navica-sync unchanged");
});

// ── (c) sameInstant ──
test("sameInstant: Z and +00:00 spell the same instant", () => {
  assert.equal(sameInstant("2026-12-18T18:13:04.648Z", "2026-12-18T18:13:04.648+00:00"), true);
  assert.equal(sameInstant("2026-12-18T18:13:04.648Z", "2026-12-18T13:13:04.648-05:00"), true);
  assert.equal(sameInstant("2026-12-18T18:13:04.000Z", "2026-12-18T18:13:04+00:00"), true);
  // A microsecond timestamptz read back truncates to the same millisecond.
  assert.equal(sameInstant("2026-12-18T18:13:04.648Z", "2026-12-18T18:13:04.648123+00:00"), true);
});

test("sameInstant: different instants are different", () => {
  assert.equal(sameInstant("2026-12-18T18:13:04.648Z", "2026-12-18T18:13:04.649+00:00"), false);
  assert.equal(sameInstant("2026-12-18T18:13:04.648Z", "2026-12-19T18:13:04.648Z"), false);
});

test("sameInstant: missing or unparseable values never match", () => {
  for (const [a, b] of [
    [null, null], [undefined, undefined], [null, "2026-12-18T18:13:04.648Z"],
    ["2026-12-18T18:13:04.648Z", undefined], ["", ""], ["garbage", "garbage"],
    ["2026-12-18T18:13:04.648Z", "not a date"],
  ]) assert.equal(sameInstant(a, b), false, `${a} vs ${b}`);
});

// ── backfill-media loop, run for real against stubs ──
// The counters and per-listing loop are taken from mls-sync as written and
// imported as a .mts module (Node strips the types); everything they call is
// a stub passed in. overBudget is defined above the extracted part in
// mls-sync (checked as text above); here it reads a fake clock.
const LOOP = between(BACKFILL, "      let r2Uploaded = 0;", "      // No remaining-work count");
const loopDir = mkdtempSync(join(tmpdir(), "backfill-loop-"));
const loopFile = join(loopDir, "loop.mts");
writeFileSync(loopFile, `export async function run(env: any) {
  const { work, sleep, REQUEST_DELAY_MS, MEDIA_DOWNLOAD_DELAY_MS, ORIGINATING_SYSTEM_NAME,
    MLS_GRID_API, mlsGridFetch, supabase, photoSlug, maxPhotos, uploadMediaToR2WithStatus,
    overBudget, console } = env;
${LOOP}
  return { r2Uploaded, r2Failed, r2Deferred, rateLimited, listingsBackedOff, budgetSkipped,
    stoppedForBudget, listingsStarted, writeErrors, mlsGridCalls };
}
`);
const { run: runLoop } = await import(pathToFileURL(loopFile).href);
rmSync(loopDir, { recursive: true, force: true });

const photos = (lid, n) => Array.from({ length: n }, (_, j) => ({
  MediaKey: `${lid}-k${j}`, MediaURL: `https://media.example/${lid}/${j}`, Order: j,
}));

// feed: ListingId -> "throw" | null (not in feed) | record.
// statuses: media URL -> HTTP status (default 200); "throw" makes the upload
// throw (stands in for the run being cut off mid-listing).
// deleteErrors / insertErrors: listing_key -> true / number of failing tries.
// budgetMs: with a value, a fake clock: each MLS Grid call and each upload
// takes 1000 ms, and overBudget() compares the clock with it.
function makeEnv({
  feed, winners = {}, existing = {}, statuses = {}, maxPhotos = null, rpcMode = "ok",
  deleteErrors = {}, insertErrors = {}, budgetMs = null,
}) {
  const events = [];
  const uploads = [];
  const warns = [];
  const errors = [];
  const inserted = {};
  const insertTries = {};
  const clock = { ms: 0 };
  const result = (q) => {
    const lk = (q.filters.find((f) => f[0] === "listing_key") || [])[1];
    if (q.table === "mls_listings") return { data: { is_winner: winners[lk] ?? true }, error: null };
    if (q.table === "mls_media" && q.op === "select") return { data: existing[lk] || [], error: null };
    if (q.table === "mls_media" && q.op === "delete") {
      const full = q.filters.length === 1;
      events.push([full ? "delete" : "delete-uncopied", lk]);
      if (full && deleteErrors[lk]) return { error: { message: "canceling statement due to statement timeout" } };
      return { error: null };
    }
    if (q.table === "mls_media" && q.op === "insert") {
      const key = q.rows[0].listing_key;
      insertTries[key] = (insertTries[key] || 0) + 1;
      events.push(["insert", key]);
      if (insertTries[key] <= (insertErrors[key] || 0)) {
        return { error: { message: 'duplicate key value violates unique constraint "mls_media_media_key_key"' } };
      }
      inserted[key] = q.rows;
      return { error: null };
    }
    throw new Error(`unexpected query on ${q.table}`);
  };
  const supabase = {
    from(table) {
      const q = { table, op: "select", filters: [] };
      const b = {
        select() { return b; },
        delete() { q.op = "delete"; return b; },
        insert(rows) { q.op = "insert"; q.rows = rows; return b; },
        eq(col, val) { q.filters.push([col, val]); return b; },
        maybeSingle() { return b; },
        then(res, rej) { return Promise.resolve().then(() => result(q)).then(res, rej); },
      };
      return b;
    },
    rpc(fn, args) {
      events.push(["rpc", fn, args.p_listing_key, args.p_got_429]);
      if (rpcMode === "throw") throw new Error("network down");
      return Promise.resolve({ data: null, error: rpcMode === "error" ? { message: "permission denied" } : null });
    },
  };
  const env = {
    work: Object.keys(feed).map((lid) => ({ listing_key: `LK-${lid}`, listing_id: lid })),
    sleep: async () => {},
    REQUEST_DELAY_MS: 0, MEDIA_DOWNLOAD_DELAY_MS: 0,
    ORIGINATING_SYSTEM_NAME: "carolina", MLS_GRID_API: "https://api.example/v2",
    async mlsGridFetch(url) {
      clock.ms += 1000;
      const lid = /ListingId eq '([^']+)'/.exec(decodeURIComponent(url))[1];
      events.push(["fetch", lid]);
      if (feed[lid] === "throw") throw new Error("MLS Grid API 500");
      return { value: feed[lid] ? [feed[lid]] : [] };
    },
    supabase,
    photoSlug: () => "slug",
    maxPhotos,
    async uploadMediaToR2WithStatus(mediaUrl, listingId, order) {
      clock.ms += 1000;
      uploads.push(mediaUrl);
      events.push(["upload", mediaUrl]);
      if (statuses[mediaUrl] === "throw") throw new Error("isolate terminated");
      const status = statuses[mediaUrl] ?? 200;
      return { url: status === 200 ? `https://r2.example/${listingId}/${order}` : "", status };
    },
    overBudget: () => budgetMs !== null && clock.ms >= budgetMs,
    console: { log() {}, warn: (...a) => warns.push(a.join(" ")), error: (...a) => errors.push(a.join(" ")) },
  };
  return { env, events, uploads, warns, errors, inserted };
}
// Counters a run with no budget, write error or skipped listing reports.
const QUIET = { budgetSkipped: 0, stoppedForBudget: false, writeErrors: 0 };

test("loop: a 429 stops that listing's downloads; copied photos are reused; the rest go back uncopied", async () => {
  const A = photos("A", 5);
  const { env, events, uploads, inserted } = makeEnv({
    feed: {
      A: { ListingId: "A", Media: A },
      B: { ListingId: "B", Media: photos("B", 2) },
    },
    existing: { "LK-A": [{ media_key: "A-k2", order: 2, local_url: "https://r2.example/old/A2" }] },
    statuses: { [A[1].MediaURL]: 429 },
  });
  const out = await runLoop(env);
  assert.deepEqual(uploads, [A[0].MediaURL, A[1].MediaURL, "https://media.example/B/0", "https://media.example/B/1"],
    "nothing after A's 429; B is not affected");
  assert.deepEqual(inserted["LK-A"].map((r) => r.local_url),
    ["https://r2.example/A/0", "", "https://r2.example/old/A2", "", ""]);
  assert.deepEqual(out, { ...QUIET, r2Uploaded: 3, r2Failed: 0, r2Deferred: 0, rateLimited: 3, listingsBackedOff: 1, listingsStarted: 2, mlsGridCalls: 2 });
  const rpcs = events.filter((e) => e[0] === "rpc");
  assert.deepEqual(rpcs, [["rpc", "mls_media_record_fetch", "LK-A", true], ["rpc", "mls_media_record_fetch", "LK-B", false]]);
  // Recorded after the rows are written back.
  assert.ok(events.findIndex((e) => e[0] === "insert" && e[1] === "LK-A") < events.findIndex((e) => e[0] === "rpc" && e[2] === "LK-A"));
});

test("loop: recorded once on every path after the fetch returned, never when it threw", async () => {
  const { env, events, uploads } = makeEnv({
    feed: {
      C: "throw",                                    // fetch threw: not recorded
      D: null,                                       // not in the feed
      E: { ListingId: "E", Media: photos("E", 2) },  // no longer the winner
      F: { ListingId: "F", Media: [] },              // no media
    },
    winners: { "LK-E": false },
  });
  const out = await runLoop(env);
  assert.deepEqual(uploads, []);
  assert.deepEqual(events.filter((e) => e[0] === "rpc").map((e) => [e[2], e[3]]),
    [["LK-D", false], ["LK-E", false], ["LK-F", false]]);
  assert.equal(out.mlsGridCalls, 3);
  assert.equal(out.listingsStarted, 4);
  assert.equal(out.listingsBackedOff, 0);
  // No-media path deletes only uncopied rows; nothing else deletes rows here.
  assert.deepEqual(events.filter((e) => e[0].startsWith("delete")), [["delete-uncopied", "LK-F"]]);
});

test("loop: priority mode keeps outside-window photos deferred, and a non-429 failure does not stop", async () => {
  const G = photos("G", 4);
  const H = photos("H", 3);
  const { env, events, uploads, inserted } = makeEnv({
    feed: { G: { ListingId: "G", Media: G }, H: { ListingId: "H", Media: H } },
    statuses: { [G[0].MediaURL]: 429, [H[0].MediaURL]: 500 },
    maxPhotos: 2,
  });
  const out = await runLoop(env);
  assert.deepEqual(uploads, [G[0].MediaURL, H[0].MediaURL, H[1].MediaURL]);
  assert.deepEqual(inserted["LK-G"].map((r) => r.local_url), ["", "", "", ""]);
  assert.deepEqual(inserted["LK-H"].map((r) => r.local_url), ["", "https://r2.example/H/1", ""]);
  assert.deepEqual(out, { ...QUIET, r2Uploaded: 1, r2Failed: 1, r2Deferred: 3, rateLimited: 2, listingsBackedOff: 1, listingsStarted: 2, mlsGridCalls: 2 });
  assert.deepEqual(events.filter((e) => e[0] === "rpc").map((e) => [e[2], e[3]]), [["LK-G", true], ["LK-H", false]]);
});

for (const rpcMode of ["error", "throw"]) {
  test(`loop: a failed record (${rpcMode}) is logged and never fails the run`, async () => {
    const { env, warns, inserted } = makeEnv({
      feed: { A: { ListingId: "A", Media: photos("A", 1) }, B: { ListingId: "B", Media: photos("B", 1) } },
      rpcMode,
    });
    const out = await runLoop(env);
    assert.equal(out.r2Uploaded, 2, "both listings processed");
    assert.ok(inserted["LK-B"]);
    assert.equal(warns.filter((w) => w.includes("could not record the fetch")).length, 2);
  });
}

test("loop: rows are deleted only after the downloads, right before the insert", async () => {
  const A = photos("A", 3);
  const { env, events } = makeEnv({ feed: { A: { ListingId: "A", Media: A } } });
  await runLoop(env);
  const at = (pred) => events.findIndex(pred);
  const lastUpload = events.map((e) => e[0]).lastIndexOf("upload");
  const del = at((e) => e[0] === "delete" && e[1] === "LK-A");
  const ins = at((e) => e[0] === "insert" && e[1] === "LK-A");
  assert.ok(lastUpload > -1 && lastUpload < del && del + 1 === ins, events.map((e) => e[0]).join(","));
});

test("loop: a run that dies during the downloads leaves the listing's old rows in place", async () => {
  // The old order (delete first) would have left LK-A with no rows here.
  const A = photos("A", 3);
  const { env, events } = makeEnv({
    feed: { A: { ListingId: "A", Media: A } },
    statuses: { [A[1].MediaURL]: "throw" },
  });
  await assert.rejects(runLoop(env), /isolate terminated/);
  assert.deepEqual(events.filter((e) => e[0] === "delete" || e[0] === "insert"), []);
});

test("loop: an insert that fails after the delete is retried once", async () => {
  const { env, errors, inserted, events } = makeEnv({
    feed: { A: { ListingId: "A", Media: photos("A", 2) } },
    insertErrors: { "LK-A": 1 },
  });
  const out = await runLoop(env);
  assert.equal(events.filter((e) => e[0] === "insert").length, 2);
  assert.equal(inserted["LK-A"].length, 2, "the retry saved the rows");
  assert.equal(out.writeErrors, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /insert FAILED after delete .*retrying once/);
});

test("loop: an insert that fails twice is counted and logged as a listing with no rows", async () => {
  const { env, errors, inserted, events } = makeEnv({
    feed: { A: { ListingId: "A", Media: photos("A", 2) }, B: { ListingId: "B", Media: photos("B", 1) } },
    insertErrors: { "LK-A": 2 },
  });
  const out = await runLoop(env);
  assert.equal(events.filter((e) => e[0] === "insert" && e[1] === "LK-A").length, 2, "one retry, not more");
  assert.equal(inserted["LK-A"], undefined);
  assert.ok(inserted["LK-B"], "the run goes on");
  assert.equal(out.writeErrors, 1);
  assert.match(errors[1], /insert FAILED twice .*LK-A has NO mls_media rows/);
  // Still recorded, so the queue holds it like any fetched listing.
  assert.deepEqual(events.filter((e) => e[0] === "rpc").map((e) => e[2]), ["LK-A", "LK-B"]);
});

test("loop: a failed delete skips the insert and keeps the old rows", async () => {
  const { env, errors, events } = makeEnv({
    feed: { A: { ListingId: "A", Media: photos("A", 2) } },
    deleteErrors: { "LK-A": true },
  });
  const out = await runLoop(env);
  assert.deepEqual(events.filter((e) => e[0] === "insert"), []);
  assert.equal(out.writeErrors, 1);
  assert.match(errors[0], /delete FAILED .*kept the old rows/);
});

test("loop: over the budget no download starts; the listing is finished and recorded; no listing starts after it", async () => {
  // Clock: A's fetch 1000, A0..A3 uploads 2000..5000; A4 is checked at 5000
  // >= 4500, so it and everything after it is not downloaded. A5 is already
  // copied and is reused. B never starts.
  const A = photos("A", 6);
  const { env, events, uploads, inserted } = makeEnv({
    feed: { A: { ListingId: "A", Media: A }, B: { ListingId: "B", Media: photos("B", 2) } },
    existing: { "LK-A": [{ media_key: "A-k5", order: 5, local_url: "https://r2.example/old/A5" }] },
    budgetMs: 4500,
  });
  const out = await runLoop(env);
  assert.deepEqual(uploads, A.slice(0, 4).map((m) => m.MediaURL));
  assert.deepEqual(inserted["LK-A"].map((r) => r.local_url), [
    "https://r2.example/A/0", "https://r2.example/A/1", "https://r2.example/A/2", "https://r2.example/A/3",
    "", "https://r2.example/old/A5",
  ]);
  assert.deepEqual(out, {
    r2Uploaded: 4, r2Failed: 0, r2Deferred: 0, rateLimited: 0, listingsBackedOff: 0,
    budgetSkipped: 1, stoppedForBudget: true, listingsStarted: 1, writeErrors: 0, mlsGridCalls: 1,
  });
  assert.deepEqual(events.filter((e) => e[0] === "rpc").map((e) => [e[2], e[3]]), [["LK-A", false]]);
  assert.ok(!events.some((e) => e[0] === "fetch" && e[1] === "B"), "B not fetched");
});

test("loop: the budget also stops priority runs between listings", async () => {
  // Each listing costs 3000 (fetch + 2 cover downloads); at 6000 the third
  // listing does not start.
  const { env, events } = makeEnv({
    feed: Object.fromEntries(["P", "Q", "R"].map((k) => [k, { ListingId: k, Media: photos(k, 4) }])),
    maxPhotos: 2,
    budgetMs: 6000,
  });
  const res = await runLoop(env);
  assert.equal(res.listingsStarted, 2);
  assert.equal(res.stoppedForBudget, true);
  assert.equal(res.budgetSkipped, 0, "both started listings finished their covers");
  assert.equal(res.r2Deferred, 4);
  assert.deepEqual(events.filter((e) => e[0] === "fetch").map((e) => e[1]), ["P", "Q"]);
});

// ── (d) Behaviour in Postgres (PGlite) ──
let PGlite = null;
try {
  ({ PGlite } = await import(process.env.PGLITE_MODULE ?? "@electric-sql/pglite"));
} catch {
  PGlite = null;
}
const SKIP = PGlite ? false : "PGlite not installed (npm i --no-save @electric-sql/pglite)";

// Only the tables and columns the two functions read and write.
const SCHEMA = `
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE TABLE mls_listings (
    listing_key                        text PRIMARY KEY,
    listing_id                         text NOT NULL,
    originating_system_name            text NOT NULL,
    is_winner                          boolean NOT NULL DEFAULT true,
    mlg_can_view                       boolean DEFAULT true,
    standard_status                    text DEFAULT 'Active',
    property_type                      text DEFAULT 'Residential',
    internet_entire_listing_display_yn boolean,
    mlg_can_use                        text[],
    list_agent_key                     text DEFAULT '',
    modification_timestamp             timestamptz NOT NULL DEFAULT now(),
    media_count                        int NOT NULL DEFAULT 0,
    raw_data                           jsonb DEFAULT '{}'
  );
  -- As in supabase-migrations.sql: UNIQUE media_key (mls_media_media_key_key)
  -- and the FK the repair's inserts are checked against.
  CREATE TABLE mls_media (
    id                     uuid DEFAULT gen_random_uuid() PRIMARY KEY,
    listing_key            text NOT NULL REFERENCES mls_listings(listing_key) ON DELETE CASCADE,
    media_key              text NOT NULL UNIQUE,
    media_url              text NOT NULL DEFAULT '',
    local_url              text DEFAULT '',
    media_type             text DEFAULT 'image/jpeg',
    media_category         text DEFAULT 'Photo',
    short_description      text DEFAULT '',
    "order"                int DEFAULT 0,
    image_width            int,
    image_height           int,
    modification_timestamp timestamptz,
    created_at             timestamptz DEFAULT now()
  );
  CREATE INDEX idx_mls_media_listing ON mls_media (listing_key, "order");
  CREATE TABLE mls_media_fill_requests (
    listing_key   text        PRIMARY KEY,
    requested_at  timestamptz NOT NULL DEFAULT now(),
    served_at     timestamptz,
    request_count int         NOT NULL DEFAULT 1
  );
`;
const CANOPY = "carolina";
const CSAR = "Carolina Smokies AOR";

// Runs this migration; returns the repair's NOTICE lines (a re-run also
// gets Postgres's "already exists, skipping" notices, left out).
async function applyMig(db) {
  const notices = [];
  await db.exec(MIG, { onNotice: (n) => notices.push(n.message) });
  return notices.filter((m) => m.startsWith("mls_media repair:"));
}
async function freshDb({ backoff = true } = {}) {
  const db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(M56);
  if (backoff) await applyMig(db);
  return db;
}
// A listing with three photos: covers 0 and 1, gallery 2. `missing` picks
// which have no copy: "cover", "gallery" or "none". `age` in minutes sets
// modification_timestamp (newer first in priority mode).
async function addListing(db, key, { src = CANOPY, missing = "cover", age = 0 } = {}) {
  await db.query(
    `INSERT INTO mls_listings (listing_key, listing_id, originating_system_name, modification_timestamp)
     VALUES ($1, $1, $2, now() - make_interval(mins => $3))`, [key, src, age]);
  for (const order of [0, 1, 2]) {
    const uncopied = (missing === "cover" && order === 0) || (missing === "gallery" && order === 2);
    await db.query(`INSERT INTO mls_media (listing_key, media_key, "order", local_url) VALUES ($1, $2, $3, $4)`,
      [key, `${key}-${order}`, order, uncopied ? "" : `https://r2.example/${key}/${order}`]);
  }
}
const hold = (db, key) => db.query(
  `INSERT INTO mls_media_fetch_attempts (listing_key, retry_after) VALUES ($1, now() + interval '1 hour')
   ON CONFLICT (listing_key) DO UPDATE SET retry_after = excluded.retry_after`, [key]);
const release = (db, key) => db.query(
  `UPDATE mls_media_fetch_attempts SET retry_after = now() - interval '1 minute' WHERE listing_key = $1`, [key]);
const queue = async (db, src, limit, priority = null) =>
  (await db.query(`SELECT listing_key FROM mls_media_backfill_queue($1, $2, $3)`, [src, limit, priority]))
    .rows.map((r) => r.listing_key);

test("record: 70/140/280/560/1120/1120 minutes for 429s in a row; a success resets to 70", { skip: SKIP }, async () => {
  const db = await freshDb();
  const state = async (k) => (await db.query(
    `SELECT consecutive_429 AS n, last_429_at, last_attempt_at,
            round(extract(epoch FROM retry_after - last_attempt_at) / 60)::int AS wait
       FROM mls_media_fetch_attempts WHERE listing_key = $1`, [k])).rows[0];
  const rec = (k, got429) => db.query(`SELECT mls_media_record_fetch($1, $2)`, [k, got429]);

  const waits = [];
  for (let i = 1; i <= 6; i++) {
    await rec("K", true);
    const s = await state("K");
    assert.equal(s.n, i);
    assert.equal(s.last_429_at.getTime(), s.last_attempt_at.getTime());
    waits.push(s.wait);
  }
  assert.deepEqual(waits, [70, 140, 280, 560, 1120, 1120]);

  const before = await state("K");
  await rec("K", false);
  const after = await state("K");
  assert.equal(after.n, 0);
  assert.equal(after.wait, 70);
  assert.equal(after.last_429_at.getTime(), before.last_429_at.getTime(), "last_429_at kept on success");
  // The next refusal starts the ladder again.
  await rec("K", true);
  assert.deepEqual([(await state("K")).n, (await state("K")).wait], [1, 70]);

  // First fetch ever, no 429.
  await rec("K2", false);
  const k2 = await state("K2");
  assert.equal(k2.n, 0);
  assert.equal(k2.last_429_at, null);
  assert.equal(k2.wait, 70);
  await db.close();
});

test("queue, priority: a held listing is skipped until retry_after passes", { skip: SKIP }, async () => {
  const db = await freshDb();
  await addListing(db, "A", { missing: "cover", age: 0 });
  await addListing(db, "B", { missing: "cover", age: 10 });
  assert.deepEqual(await queue(db, CANOPY, 30, 2), ["A", "B"]);
  await hold(db, "A");
  assert.deepEqual(await queue(db, CANOPY, 30, 2), ["B"]);
  await release(db, "A");
  assert.deepEqual(await queue(db, CANOPY, 30, 2), ["A", "B"]);
  await db.close();
});

test("queue, fill step b: a held listing's request stays pending and is served once released", { skip: SKIP }, async () => {
  const db = await freshDb();
  await addListing(db, "A", { missing: "gallery" });
  await addListing(db, "C", { missing: "gallery" });
  await db.query(`INSERT INTO mls_media_fill_requests (listing_key) VALUES ('A')`);
  const servedA = async () => (await db.query(`SELECT served_at FROM mls_media_fill_requests WHERE listing_key = 'A'`)).rows[0].served_at;
  await hold(db, "A");
  assert.deepEqual(await queue(db, CANOPY, 4), ["C"], "A skipped by b, c and d");
  assert.equal(await servedA(), null, "step b did not return A (it would mark it served)");
  await release(db, "A");
  assert.deepEqual(await queue(db, CANOPY, 4), ["A", "C"], "A first, from step b");
  assert.notEqual(await servedA(), null);
  await db.close();
});

test("queue, fill step c: the sample skips a held listing", { skip: SKIP }, async () => {
  const db = await freshDb();
  await addListing(db, "A", { missing: "gallery" });
  await addListing(db, "B", { missing: "gallery" });
  await addListing(db, "Z", { missing: "none" });
  await hold(db, "A");
  // 3 winners, sample of 50: step c sees every row, finds B and returns.
  for (let i = 0; i < 5; i++) assert.deepEqual(await queue(db, CANOPY, 5), ["B"]);
  await release(db, "A");
  assert.deepEqual((await queue(db, CANOPY, 5)).sort(), ["A", "B"]);
  await db.close();
});

test("queue, fill step d: probing every winner skips a held listing", { skip: SKIP }, async () => {
  const db = await freshDb();
  // 300 complete winners and one held listing missing a photo. With limit 1
  // step c samples 10 of 301, so most runs miss A and fall through to step d.
  await db.exec(`
    INSERT INTO mls_listings (listing_key, listing_id, originating_system_name)
      SELECT 'Z' || g, 'Z' || g, '${CANOPY}' FROM generate_series(1, 300) g;
    INSERT INTO mls_media (listing_key, media_key, "order", local_url)
      SELECT 'Z' || g, 'Z' || g || '-0', 0, 'https://r2.example/z' FROM generate_series(1, 300) g;
  `);
  await addListing(db, "A", { missing: "gallery" });
  await hold(db, "A");
  for (let i = 0; i < 30; i++) assert.deepEqual(await queue(db, CANOPY, 1), [], `run ${i}`);
  await release(db, "A");
  for (let i = 0; i < 5; i++) assert.deepEqual(await queue(db, CANOPY, 1), ["A"]);
  await db.close();
});

test("queue: CSAR (no attempt rows) gets the same answers as under 000056", { skip: SKIP }, async () => {
  const seed = async (db) => {
    await addListing(db, "X", { src: CSAR, missing: "cover", age: 0 });
    await addListing(db, "Y", { src: CSAR, missing: "gallery", age: 5 });
    await addListing(db, "W", { src: CSAR, missing: "cover", age: 9 });
    await addListing(db, "A", { src: CANOPY, missing: "cover", age: 1 });
  };
  const old = await freshDb({ backoff: false });
  await seed(old);
  const oldPriority = await queue(old, CSAR, 100, 2);
  const oldFill = (await queue(old, CSAR, 10)).sort();
  await old.close();

  const db = await freshDb();
  await seed(db);
  await hold(db, "A");
  await db.query(`SELECT mls_media_record_fetch('A', true)`);
  assert.deepEqual(oldPriority, ["X", "W"]);
  assert.deepEqual(await queue(db, CSAR, 100, 2), oldPriority);
  assert.deepEqual((await queue(db, CSAR, 10)).sort(), oldFill);
  assert.deepEqual(oldFill, ["W", "X", "Y"]);
  // The Canopy hold is live in the same database.
  assert.deepEqual(await queue(db, CANOPY, 30, 2), []);
  await db.close();
});

// ── (d) The one-time repair, in PGlite ──
// A listing as the sync stores it: raw_data is the feed record, media_count
// its Media length. Listings are added before the migration runs.
async function addRaw(db, key, { src = CANOPY, media = [], mediaCount = media.length, raw = undefined,
  winner = true, canView = true, status = "Active", type = "Residential", display = null, canUse = null,
  ts = "2026-12-20T10:00:00Z" } = {}) {
  await db.query(
    `INSERT INTO mls_listings (listing_key, listing_id, originating_system_name, is_winner, mlg_can_view,
       standard_status, property_type, internet_entire_listing_display_yn, mlg_can_use, media_count,
       raw_data, modification_timestamp)
     VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [key, src, winner, canView, status, type, display, canUse, mediaCount,
      JSON.stringify(raw ?? { ListingId: key, Media: media }), ts]);
}
const rowsOf = async (db, key) => (await db.query(
  `SELECT media_key, media_url, local_url, media_type, media_category, short_description, "order",
          image_width, image_height, modification_timestamp
     FROM mls_media WHERE listing_key = $1 ORDER BY "order", media_key`, [key])).rows;
const mediaCount = async (db) => Number((await db.query(`SELECT count(*) AS n FROM mls_media`)).rows[0].n);

test("repair: a stranded public Canopy winner gets rows rebuilt from raw Media, mapped like the sync", { skip: SKIP }, async () => {
  const db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(M56);
  await addRaw(db, "P", {
    media: [
      { MediaKey: "P-a", MediaURL: "https://media.example/P/a", Order: 0, MimeType: "image/png",
        MediaCategory: "Photo", ShortDescription: "Front", ImageWidth: 1024, ImageHeight: 768,
        ModificationTimestamp: "2026-12-18T18:13:04.648Z" },
      { MediaURL: "https://media.example/P/b", Order: 1 },           // no MediaKey
      { MediaKey: "P-c", ImageWidth: 0, ModificationTimestamp: "" }, // no Order, URL, size or time
    ],
  });
  const notices = await applyMig(db);
  const rows = await rowsOf(db, "P");
  assert.deepEqual(rows.map((r) => [r.media_key, r.media_url, r.local_url, r.media_type, r.media_category,
    r.short_description, r.order, r.image_width, r.image_height, r.modification_timestamp.toISOString()]), [
    ["P-a", "https://media.example/P/a", "", "image/png", "Photo", "Front", 0, 1024, 768, "2026-12-18T18:13:04.648Z"],
    ["P-1", "https://media.example/P/b", "", "image/jpeg", "Photo", "", 1, null, null, "2026-12-20T10:00:00.000Z"],
    ["P-c", "", "", "image/jpeg", "Photo", "", 2, null, null, "2026-12-20T10:00:00.000Z"],
  ]);
  assert.ok(notices.includes("mls_media repair: inserted 3 rows for 1 Canopy listings: P (3)"), notices.join("\n"));
  assert.ok(notices.includes("mls_media repair: skipped 0 listings with no raw Media: none"), notices.join("\n"));
  // Back in the photo queue: its cover has no copy.
  assert.deepEqual(await queue(db, CANOPY, 30, 2), ["P"]);
  await db.close();
});

test("repair: listings with rows, non-public rows, CSAR and media_count 0 are untouched; a re-run inserts nothing", { skip: SKIP }, async () => {
  const db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(M56);
  const three = (k) => [0, 1, 2].map((n) => ({ MediaKey: `${k}-raw${n}`, MediaURL: `https://media.example/${k}/${n}`, Order: n }));
  // Stranded, should be repaired.
  await addRaw(db, "OK1", { media: three("OK1") });
  // Already has rows (one of three): untouched.
  await addRaw(db, "HAS", { media: three("HAS") });
  await db.query(`INSERT INTO mls_media (listing_key, media_key, "order", local_url) VALUES ('HAS', 'HAS-raw0', 0, 'https://r2.example/HAS/0')`);
  // Not public, or not Canopy: untouched.
  await addRaw(db, "LOSER", { media: three("LOSER"), winner: false });
  await addRaw(db, "LEASE", { media: three("LEASE"), type: "Residential Lease" });
  await addRaw(db, "CLEASE", { media: three("CLEASE"), type: "Commercial Lease" });
  await addRaw(db, "VOW", { media: three("VOW"), canUse: ["VOW"] });
  await addRaw(db, "HIDDEN", { media: three("HIDDEN"), canView: false });
  await addRaw(db, "NODISP", { media: three("NODISP"), display: false });
  await addRaw(db, "CLOSED", { media: three("CLOSED"), status: "Closed" });
  await addRaw(db, "CSAR1", { media: three("CSAR1"), src: CSAR });
  await addRaw(db, "NOPHOTO", { media: three("NOPHOTO"), mediaCount: 0 });
  // Stranded but nothing to rebuild from: reported as skipped.
  await addRaw(db, "NORAW", { mediaCount: 2, raw: { ListingId: "NORAW" } });
  await addRaw(db, "NOTARRAY", { mediaCount: 2, raw: { ListingId: "NOTARRAY", Media: "oops" } });
  // Stranded, but its only MediaKey belongs to HAS: no row, no error.
  await addRaw(db, "TAKEN", { media: [{ MediaKey: "HAS-raw0", MediaURL: "x", Order: 0 }] });

  const notices = await applyMig(db);
  const byListing = Object.fromEntries((await db.query(
    `SELECT listing_key, count(*)::int AS n FROM mls_media GROUP BY 1`)).rows.map((r) => [r.listing_key, r.n]));
  assert.deepEqual(byListing, { OK1: 3, HAS: 1 });
  assert.equal((await rowsOf(db, "HAS"))[0].local_url, "https://r2.example/HAS/0", "existing row unchanged");
  assert.deepEqual(notices, [
    "mls_media repair: inserted 3 rows for 1 Canopy listings: OK1 (3)",
    "mls_media repair: skipped 2 listings with no raw Media: NORAW, NOTARRAY",
    "mls_media repair: 1 listings got no row, every MediaKey already belongs to another row: TAKEN",
  ]);

  // A second push of the same file inserts nothing.
  const before = await mediaCount(db);
  const again = await applyMig(db);
  assert.equal(await mediaCount(db), before);
  assert.equal(again[0], "mls_media repair: inserted 0 rows for 0 Canopy listings: none");
  await db.close();
});
