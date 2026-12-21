// CSAR photo copy: navica-sync's "backfill-media" action and the carry-over
// of R2 copies across syncs. Node strips the TypeScript types, so the helper
// file is imported directly. The function itself (Deno, R2, Supabase) is
// checked statically below; the queue function and cron jobs are checked in
// the migration text.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildPhotoObjectKey, carryOverLocalUrls, fnv1a32, isMissingLocalUrl,
  isMlsGridUrl, isSafeListingId, parseBackfillOptions, resolveImageType,
  runPool, safeMediaKey, selectBackfillCandidates, sniffImage, sortByOrder,
  timestampsMatch, PHOTO_KEY_MAX, MAX_BUDGET_MS,
} from "../supabase/functions/navica-sync/helpers.ts";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const SRC = read("supabase/functions/navica-sync/index.ts");
const MIGRATION = read("supabase/migrations/20261222000020_csar_photo_backfill.sql");

const CDN = "https://d1abcdexample.cloudfront.net/nav27/26048301/photo";
const row = (order, local = "", over = {}) => ({
  media_key: `MK${order}`, media_url: `${CDN}-${order}.jpg`, local_url: local, order,
  modification_timestamp: "2026-12-01T10:00:00.000Z", ...over,
});

// ── Options ──
test("options: defaults, clamps, and priority vs fill", () => {
  assert.deepEqual(parseBackfillOptions({}), { limit: 40, maxPhotos: null, budgetMs: 100000, concurrency: 6, mode: "fill" });
  assert.deepEqual(parseBackfillOptions(null), parseBackfillOptions({}));
  const p = parseBackfillOptions({ action: "backfill-media", limit: 150, maxPhotos: 2 });
  assert.equal(p.limit, 150);
  assert.equal(p.maxPhotos, 2);
  assert.equal(p.mode, "priority(maxPhotos=2)");
  assert.equal(parseBackfillOptions({ maxPhotos: 0 }).maxPhotos, null);
  assert.equal(parseBackfillOptions({ maxPhotos: -3 }).maxPhotos, null);
  assert.equal(parseBackfillOptions({ maxPhotos: null }).maxPhotos, null);
  assert.equal(parseBackfillOptions({ limit: 0 }).limit, 1);
  assert.equal(parseBackfillOptions({ limit: 99999 }).limit, 500);
  assert.equal(parseBackfillOptions({ limit: "15" }).limit, 15);
  assert.equal(parseBackfillOptions({ limit: "x" }).limit, 40);
  assert.equal(parseBackfillOptions({ budgetMs: 1e9 }).budgetMs, MAX_BUDGET_MS);
  assert.ok(MAX_BUDGET_MS < 150000, "budget stays under the 150 s edge limit");
  assert.equal(parseBackfillOptions({ concurrency: 0 }).concurrency, 1);
  assert.equal(parseBackfillOptions({ concurrency: 100 }).concurrency, 12);
});

// ── Candidate selection ──
test("fill mode: every row without a copy, in order", () => {
  const rows = [row(3), row(1, "https://r2/x.jpg"), row(2), row(4, null)];
  const sel = selectBackfillCandidates(rows, null);
  assert.deepEqual(sel.candidates.map((r) => r.order), [2, 3, 4]);
  assert.equal(sel.deferred, 0);
  assert.equal(sel.skipped.length, 0);
});

test("priority mode: only the first maxPhotos rows by order (the covers)", () => {
  // CSAR order starts at 1. Gallery rows past the window are deferred.
  const rows = [row(5), row(2), row(1, "https://r2/1.jpg"), row(3), row(4)];
  const sel = selectBackfillCandidates(rows, 2);
  assert.deepEqual(sel.candidates.map((r) => r.order), [2]);
  assert.equal(sel.deferred, 3);
  // Covers already copied: nothing to do, gallery left for the fill pass.
  const done = selectBackfillCandidates([row(1, "a"), row(2, "b"), row(3)], 2);
  assert.equal(done.candidates.length, 0);
  assert.equal(done.deferred, 1);
  // Canopy-style 0-based order works the same way.
  assert.deepEqual(selectBackfillCandidates([row(0), row(1), row(2)], 2).candidates.map((r) => r.order), [0, 1]);
});

test("rows without an order sort last; ties break on media_key", () => {
  const rows = [row(null, "", { media_key: "Z" }), row(2, "", { media_key: "b" }), row(2, "", { media_key: "a" })];
  assert.deepEqual(sortByOrder(rows).map((r) => r.media_key), ["a", "b", "Z"]);
  assert.deepEqual(selectBackfillCandidates(rows, 2).candidates.map((r) => r.media_key), ["a", "b"]);
});

test("mlsgrid.com URLs, bad URLs and keyless rows are skipped, never fetched", () => {
  const rows = [
    row(1, "", { media_url: "https://media.mlsgrid.com/token=abc/photo.jpg" }),
    row(2, "", { media_url: "" }),
    row(3, "", { media_url: "javascript:alert(1)" }),
    row(4, "", { media_key: "" }),
    row(5),
  ];
  const sel = selectBackfillCandidates(rows, null);
  assert.deepEqual(sel.candidates.map((r) => r.order), [5]);
  assert.equal(sel.skipped.length, 4);
  assert.equal(isMlsGridUrl("https://MEDIA.MLSGRID.COM/x"), true);
  assert.equal(isMlsGridUrl(`${CDN}.jpg`), false);
  assert.equal(isMissingLocalUrl(""), true);
  assert.equal(isMissingLocalUrl(null), true);
  assert.equal(isMissingLocalUrl("https://r2/x.jpg"), false);
});

// ── Carry-over across syncs ──
test("carry-over: same media_key and media_url keep the copy", () => {
  const old = [row(1, "https://r2/a.jpg"), row(2, "https://r2/b.jpg")];
  // Re-sync after a price change: same photos, reordered.
  const fresh = [row(2, "", { order: 1 }), row(1, "", { order: 2 })];
  const out = carryOverLocalUrls(fresh, old);
  assert.deepEqual(out.map((r) => [r.media_key, r.local_url]), [["MK2", "https://r2/b.jpg"], ["MK1", "https://r2/a.jpg"]]);
  assert.equal(fresh[0].local_url, "", "inputs are not modified");
});

test("carry-over: a changed URL, a new key or a changed photo timestamp drops the copy", () => {
  const old = [row(1, "https://r2/a.jpg"), row(2, "https://r2/b.jpg"), row(3, "https://r2/c.jpg")];
  const fresh = [
    row(1, "", { media_url: `${CDN}-1-v2.jpg` }),
    row(2, "", { media_key: "NEW2" }),
    row(3, "", { modification_timestamp: "2026-12-05T00:00:00Z" }),
    row(4),
  ];
  assert.deepEqual(carryOverLocalUrls(fresh, old).map((r) => r.local_url), ["", "", "", ""]);
});

test("carry-over: timestamps compare as instants, and only when both sides have one", () => {
  const old = [row(1, "https://r2/a.jpg", { modification_timestamp: "2026-12-01T10:00:00+00:00" })];
  assert.equal(carryOverLocalUrls([row(1)], old)[0].local_url, "https://r2/a.jpg");
  assert.equal(carryOverLocalUrls([row(1, "", { modification_timestamp: null })], old)[0].local_url, "https://r2/a.jpg");
  const oldNoTs = [row(1, "https://r2/a.jpg", { modification_timestamp: null })];
  assert.equal(carryOverLocalUrls([row(1)], oldNoTs)[0].local_url, "https://r2/a.jpg");
  assert.equal(timestampsMatch("2026-12-01T10:00:00Z", "2026-12-01T10:00:00.000+00:00"), true);
  assert.equal(timestampsMatch("2026-12-01T10:00:00Z", "2026-12-01T10:00:01Z"), false);
  assert.equal(timestampsMatch("", "2026-12-01T10:00:01Z"), true);
  assert.equal(timestampsMatch("garbage", "garbage"), true);
  assert.equal(timestampsMatch("garbage", "other"), false);
});

test("carry-over: old rows without a copy, and empty inputs, change nothing", () => {
  assert.deepEqual(carryOverLocalUrls([row(1)], [row(1, "")]).map((r) => r.local_url), [""]);
  assert.deepEqual(carryOverLocalUrls([row(1)], null).map((r) => r.local_url), [""]);
  assert.deepEqual(carryOverLocalUrls(null, [row(1, "x")]), []);
  // A new row that already has a local_url keeps its own.
  assert.equal(carryOverLocalUrls([row(1, "mine")], [row(1, "theirs")])[0].local_url, "mine");
  // A row with an empty media_url never inherits.
  assert.equal(carryOverLocalUrls([row(1, "", { media_url: "" })], [row(1, "x", { media_url: "" })])[0].local_url, "");
});

// ── Object keys ──
test("object key: listings/<listing_id>/<media_key>.<ext>, no address", () => {
  assert.equal(buildPhotoObjectKey("26048301", "3f9a1c2e-77aa_B", 1, "jpg"), "listings/26048301/3f9a1c2e-77aa_B.jpg");
  assert.equal(buildPhotoObjectKey("26048301", "MK1", 1, "webp"), "listings/26048301/MK1.webp");
  // Reordered photos keep their own object: the key ignores order.
  assert.equal(buildPhotoObjectKey("26048301", "MK1", 7, "jpg"), buildPhotoObjectKey("26048301", "MK1", 1, "jpg"));
  assert.notEqual(buildPhotoObjectKey("26048301", "MK1", 1, "jpg"), buildPhotoObjectKey("26048301", "MK2", 1, "jpg"));
});

test("object key: unsafe input is reduced, made unique, or refused", () => {
  const a = safeMediaKey("abc/../def", 1);
  assert.match(a, /^[A-Za-z0-9_-]+$/);
  assert.equal(a, `abcdef-${fnv1a32("abc/../def")}`);
  // Two keys that reduce to the same characters still get different files.
  assert.notEqual(safeMediaKey("a.b", 1), safeMediaKey("a:b", 1));
  assert.notEqual(safeMediaKey("a.b", 1), safeMediaKey("ab", 1));
  const long = "k".repeat(200);
  assert.equal(safeMediaKey(long, 1).length, PHOTO_KEY_MAX);
  assert.notEqual(safeMediaKey(long, 1), safeMediaKey(long + "x", 1));
  assert.equal(safeMediaKey("k".repeat(PHOTO_KEY_MAX), 1), "k".repeat(PHOTO_KEY_MAX));
  // No key: the order number.
  assert.equal(safeMediaKey("", 4), "4");
  assert.equal(safeMediaKey(null, 0), "0");
  assert.equal(safeMediaKey("", null), "");
  assert.match(safeMediaKey("///", 2), /^2-[0-9a-f]{8}$/);
  // Folder must be the listing_id as stored (cleanup deletes by that prefix).
  assert.equal(buildPhotoObjectKey("../etc", "MK1", 1, "jpg"), null);
  assert.equal(buildPhotoObjectKey("", "MK1", 1, "jpg"), null);
  assert.equal(buildPhotoObjectKey(26048301, "MK1", 1, "jpg"), null);
  assert.equal(buildPhotoObjectKey("26048301", "", null, "jpg"), null);
  assert.equal(buildPhotoObjectKey("26048301", "MK1", 1, "html"), null);
  assert.equal(isSafeListingId("CAR4414139"), true);
  assert.equal(isSafeListingId("1 2"), false);
});

// ── Content checks ──
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0]);
const HTML = new TextEncoder().encode("<!DOCTYPE html><html>");

test("image check: header must be an image (or generic) and the bytes must agree", () => {
  assert.deepEqual(resolveImageType("image/jpeg", JPEG), { contentType: "image/jpeg", ext: "jpg" });
  assert.deepEqual(resolveImageType("image/jpeg; charset=binary", PNG), { contentType: "image/png", ext: "png" }, "bytes win");
  assert.deepEqual(resolveImageType("application/octet-stream", WEBP), { contentType: "image/webp", ext: "webp" });
  assert.deepEqual(resolveImageType("", GIF), { contentType: "image/gif", ext: "gif" });
  assert.equal(resolveImageType("image/jpeg", HTML), null, "an error page labelled image/jpeg");
  assert.equal(resolveImageType("text/html", JPEG), null);
  assert.equal(resolveImageType("image/heic", JPEG), null);
  assert.equal(resolveImageType("image/tiff", null), null);
  assert.deepEqual(resolveImageType("image/png", null), { contentType: "image/png", ext: "png" });
  assert.equal(resolveImageType("application/octet-stream", null), null);
  assert.equal(sniffImage(new Uint8Array([0xff, 0xd8])), null);
  assert.equal(sniffImage(null), null);
});

// ── Pool ──
test("pool: at most `concurrency` in flight, stops starting when told", async () => {
  let inFlight = 0;
  let peak = 0;
  const seen = [];
  const r = await runPool([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((res) => setTimeout(res, 5));
    seen.push(n);
    inFlight--;
  });
  assert.equal(peak, 3);
  assert.deepEqual(seen.sort(), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(r, { started: 7, notStarted: 0 });

  let calls = 0;
  const stopped = await runPool([1, 2, 3, 4, 5], 2, async () => { calls++; }, () => calls >= 2);
  assert.equal(stopped.started, 2);
  assert.equal(stopped.notStarted, 3);
});

test("pool: a throwing worker does not stop the rest", async () => {
  const done = [];
  const r = await runPool([1, 2, 3], 1, async (n) => {
    if (n === 2) throw new Error("bad photo");
    done.push(n);
  });
  assert.deepEqual(done, [1, 3]);
  assert.equal(r.started, 3);
  assert.deepEqual(await runPool([], 4, async () => {}), { started: 0, notStarted: 0 });
});

// ── navica-sync wiring (static) ──
function between(src, start, end, from = 0) {
  const a = src.indexOf(start, from);
  assert.ok(a > -1, `${start} not found`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b > a, `${end} not found after ${start}`);
  return src.slice(a, b);
}

test("backfill-media is handled, and returns, before any sync code runs", () => {
  const handler = SRC.indexOf("Deno.serve(async (req)");
  const auth = SRC.indexOf("await requireCronAuth(req)", handler);
  const body = SRC.indexOf("await req.json()", handler);
  const dispatch = SRC.indexOf('if (action === "backfill-media")', handler);
  assert.ok(handler > 0 && auth > handler && body > auth, "auth before body");
  assert.ok(dispatch > body, "dispatch reads the parsed body");
  for (const later of ['if (action === "backfill-closed")', "const resources =", "SYNC_FNS[res]", "mls_sync_state"]) {
    const at = SRC.indexOf(later, handler);
    assert.ok(at > dispatch, `${later} must come after the backfill-media dispatch`);
  }
  const block = SRC.slice(dispatch, SRC.indexOf("}", dispatch));
  assert.match(block, /return await backfillMedia\(supabase, body\);/);
});

test("the per-record sync makes no R2 call and no photo download", () => {
  const sync = between(SRC, "async function syncProperties(", "// ── Member Sync");
  for (const banned of ["copyPhotoToR2(", "uploadMediaToR2", "R2_WORKER_URL", "R2_WORKER_SECRET", "arrayBuffer(", "MediaURL)", "fetch(mediaUrl"]) {
    assert.ok(!sync.includes(banned), `syncProperties must not contain ${banned}`);
  }
  const media = between(sync, "── Media Handling", "totalSynced++");
  assert.ok(!/\bfetch\(/.test(media), "no fetch in the media block");
  // The existing copies are read before the delete and carried into the insert.
  const readAt = media.indexOf('.select("media_key, media_url, local_url, modification_timestamp")');
  const deleteAt = media.indexOf(".delete()");
  const carryAt = media.indexOf("carryOverLocalUrls(");
  const insertAt = media.indexOf(".insert(rows)");
  assert.ok(readAt > -1 && readAt < deleteAt, "read existing rows before the delete");
  assert.ok(deleteAt < carryAt && carryAt < insertAt, "carry over, then insert");
});

test("navica-sync has one R2 upload helper, used only by backfillMedia", () => {
  assert.equal((SRC.match(/method: "PUT"/g) || []).length, 1);
  assert.ok(!SRC.includes("uploadMediaToR2"));
  const callers = SRC.split("copyPhotoToR2(").length - 1;
  assert.equal(callers, 2, "the definition and one call");
  const fn = between(SRC, "async function backfillMedia(", "// ── Property Sync");
  assert.match(fn, /copyPhotoToR2\(/);
  assert.match(fn, /supabase\.rpc\("csar_media_backfill_queue"/);
  // Guarded write: a row the sync replaced meanwhile never gets the copy.
  assert.match(fn, /\.eq\("listing_key", job\.listingKey\)\s*\.eq\("media_key", mediaKey\)\s*\.eq\("media_url", mediaUrl\)/);
  assert.match(fn, /q\.eq\("local_url", ""\)/);
  assert.ok(!/count:\s*"exact"/.test(fn), "no COUNT queries");
  for (const k of ["listings", "uploaded", "failed", "skipped", "deferred", "ms", "mode"]) {
    assert.match(fn, new RegExp(`\\b${k}:`), `response field ${k}`);
  }
});

// ── Migration ──
test("migration header: approval gate and deploy order", () => {
  assert.match(MIGRATION, /DO NOT PUSH UNTIL CORY APPROVES APPLYING TO PRODUCTION/);
  assert.match(MIGRATION, /Deploy navica-sync first/);
  assert.match(MIGRATION, /Then push this migration/);
});

test("queue function: CSAR public winners only, service role only", () => {
  const fn = between(MIGRATION, "CREATE OR REPLACE FUNCTION public.csar_media_backfill_queue(", "$fn$;");
  assert.match(fn, /p_limit int,\s*p_priority int DEFAULT NULL/);
  assert.match(fn, /RETURNS TABLE \(listing_key text, listing_id text\)/);
  assert.match(fn, /LANGUAGE sql\s+VOLATILE\s+SECURITY INVOKER\s+SET search_path = public/);
  for (const gate of [
    "l.originating_system_name = 'CSAR'",
    "l.is_winner = TRUE",
    "l.mlg_can_view = TRUE",
    "l.standard_status IN ('Active', 'Active Under Contract', 'Pending')",
    "l.property_type <> 'Residential Lease'",
    "l.property_type <> 'Commercial Lease'",
    "COALESCE(l.internet_entire_listing_display_yn, TRUE) = TRUE",
    "'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::text[]))",
  ]) assert.ok(fn.includes(gate), `gate: ${gate}`);
  // Missing-photo test written like idx_mls_media_no_local_url's predicate.
  assert.match(fn, /AND \(m\.local_url = '' OR m\.local_url IS NULL\)/);
  assert.match(fn, /ORDER BY c\."order"/, "cover window by order");
  assert.match(fn, /LIMIT GREATEST\(p_priority, 1\)/);
  assert.match(fn, /ORDER BY CASE WHEN p_priority >= 1 THEN 0 ELSE random\(\) END,\s+l\.modification_timestamp DESC/, "priority newest first, fill shuffled");
  assert.ok(!/SECURITY DEFINER/.test(fn));
  assert.match(MIGRATION, /REVOKE ALL ON FUNCTION public\.csar_media_backfill_queue\(int, int\) FROM PUBLIC, anon, authenticated;/);
  assert.match(MIGRATION, /GRANT EXECUTE ON FUNCTION public\.csar_media_backfill_queue\(int, int\) TO service_role;/);
  assert.ok(!/GRANT[^;]*csar_media_backfill_queue[^;]*TO[^;]*\b(anon|authenticated|PUBLIC)\b/i.test(MIGRATION));
});

test("cron jobs: navica-sync with x-cron-secret, the agreed schedules and bodies", () => {
  const jobs = {};
  for (const m of MIGRATION.matchAll(/cron\.schedule\(\s*'([^']+)',\s*'([^']+)',\s*\$cron\$([\s\S]*?)\$cron\$/g)) {
    jobs[m[1]] = { schedule: m[2], command: m[3] };
  }
  assert.deepEqual(Object.keys(jobs).sort(), ["navica-backfill-media-fill", "navica-backfill-media-priority"]);
  assert.equal(jobs["navica-backfill-media-priority"].schedule, "4,14,24,34,44,54 * * * *");
  assert.equal(jobs["navica-backfill-media-fill"].schedule, "9,19,29,39,49,59 * * * *");
  const bodies = {
    "navica-backfill-media-priority": { action: "backfill-media", limit: 150, maxPhotos: 2 },
    "navica-backfill-media-fill": { action: "backfill-media", limit: 15 },
  };
  for (const [name, { command }] of Object.entries(jobs)) {
    assert.match(command, /url := 'https:\/\/kzaabnnwjupjqvydiqlz\.supabase\.co\/functions\/v1\/navica-sync'/, name);
    assert.ok(command.includes(
      "'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret' LIMIT 1)",
    ), `${name} sends x-cron-secret from Vault`);
    assert.match(command, /headers := jsonb_build_object\(/, name);
    const body = JSON.parse(/body := '([^']+)'::jsonb/.exec(command)[1]);
    assert.deepEqual(body, bodies[name], name);
    // Unschedule-if-exists first, so the migration can be pushed again.
    assert.match(MIGRATION, new RegExp(`PERFORM cron\\.unschedule\\('${name}'\\);\\s*EXCEPTION WHEN OTHERS THEN`));
    assert.ok(MIGRATION.indexOf(`cron.unschedule('${name}')`) < MIGRATION.indexOf(`'${name}',\n  '`));
  }
});

test("cron minutes avoid the existing sync, backfill and cleanup jobs", () => {
  const busy = new Set([0, 15, 30, 45, 5, 7, 22, 37, 52, 35, 40, 12, 27, 42, 57, 13, 8]);
  for (const m of MIGRATION.matchAll(/cron\.schedule\(\s*'[^']+',\s*'([0-9,]+) \* \* \* \*'/g)) {
    for (const minute of m[1].split(",").map(Number)) assert.ok(!busy.has(minute), `minute ${minute} collides`);
  }
});
