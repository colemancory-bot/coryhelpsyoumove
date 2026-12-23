// On town and landing pages MLS_GRID.init() used to wait for every primary
// photo row in mls_media (62 OFFSET pages) before resolving. It now resolves
// on listings + siblings, then MLS_GRID._loadPrimaryPhotos(keys) fetches the
// primary photo of just the listings still missing one, in batches of keys
// (an index-only scan of idx_mls_media_primary_cover per batch), and
// MLS_GRID._applyPhotos() copies them onto the listing objects. These tests
// eval both methods from app.js with stubbed globals, plus the other two
// mls_media readers (hydrateTownPhotos, loadPhotos) and the one rule they all
// share, MLS_GRID._mediaUrl: a photo is our own R2 copy (local_url) or
// nothing, never the MLS's media_url (test/r2-only-photos.test.mjs checks the
// rest of the display paths statically).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const APP = read("app.js");

// Index of the brace that closes the one at `open`, skipping strings and
// comments (app.js is ES5: no template literals).
function matchBrace(src, open, openCh = "{", closeCh = "}") {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "'" || c === '"') {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === "\\") i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") { i = src.indexOf("\n", i); if (i < 0) break; continue; }
    if (c === "/" && src[i + 1] === "*") { i = src.indexOf("*/", i + 2) + 1; continue; }
    if (c === openCh) depth++;
    else if (c === closeCh && --depth === 0) return i;
  }
  throw new Error(`unbalanced ${openCh} at ${open}`);
}

// Source of `name: function(...) {...}` inside MLS_GRID, as `function(...) {...}`.
function methodSource(name) {
  const grid = APP.indexOf("var MLS_GRID = {");
  assert.ok(grid > -1, "var MLS_GRID = { not found in app.js");
  const gridEnd = matchBrace(APP, APP.indexOf("{", grid));
  const start = APP.indexOf(`\n  ${name}: function(`, grid);
  assert.ok(start > -1 && start < gridEnd, `MLS_GRID.${name}: function( not found in app.js`);
  const fn = APP.indexOf("function(", start);
  const end = matchBrace(APP, APP.indexOf("{", fn));
  return APP.slice(fn, end + 1);
}

// ── Stub Supabase query builder ─────────────────────────────────────────
// Records every builder call; the handler answers when the query is awaited
// and may return a value, return a promise, or throw.
function makeSb(handler) {
  const calls = [];
  return {
    calls,
    from(table) {
      const q = { table, ops: [] };
      const idx = calls.push(q) - 1;
      const b = {};
      for (const m of ["select", "eq", "in", "neq", "order", "limit", "range", "gt"]) {
        b[m] = (...args) => { q.ops.push([m, ...args]); return b; };
      }
      b.then = (res, rej) => Promise.resolve().then(() => handler(q, idx)).then(res, rej);
      return b;
    },
  };
}
const ops = (q, name) => q.ops.filter((o) => o[0] === name);
const keysOf = (q) => ops(q, "in").find((o) => o[1] === "listing_key")[2];
const tick = (ms = 1) => new Promise((r) => setTimeout(r, ms));

const TIMEOUT = { code: "57014", message: "canceling statement due to statement timeout" };

// app.js's own MLS_GRID._mediaUrl, so every eval'd method picks photos by the
// real rule.
const mediaUrl = new Function(`return (${methodSource("_mediaUrl")});`)();

// mls_media rows that must never become a photo: no R2 copy, whatever
// media_url holds (CSAR's CDN, MLS Grid, anything else).
const NO_R2 = [
  { local_url: "", media_url: "https://cdn.csar.example/a.jpg" },
  { local_url: null, media_url: "https://d1234.cloudfront.net/b.jpg" },
  { media_url: "https://navica.example/c.jpg" },
  { local_url: "", media_url: "https://media.mlsgrid.com/d.jpg" },
  { local_url: "", media_url: "" },
  { local_url: null, media_url: null },
];

function loadPrimary(sb, { grid = {}, applyCount = 7, apply } = {}) {
  const warns = [];
  const logs = [];
  const delays = [];
  let applyCalls = 0;
  const MLS_GRID = {
    _photoMap: {},
    _photoTried: {},
    _photoPending: {},
    _applyPhotos: () => { applyCalls++; return apply ? apply() : applyCount; },
    _mediaUrl: mediaUrl,
    ...grid,
  };
  const fastTimeout = (fn, ms) => { delays.push(ms); return setTimeout(fn, 0); };
  const load = new Function("_sb", "_warn", "_log", "setTimeout", "MLS_GRID",
    `return (${methodSource("_loadPrimaryPhotos")});`)(
    sb,
    (...a) => warns.push(a.join(" ")),
    (...a) => logs.push(a.join(" ")),
    fastTimeout,
    MLS_GRID,
  );
  return { load, MLS_GRID, warns, logs, delays, applyCalls: () => applyCalls };
}

// Answers like PostgREST: rows of `db` whose listing_key and "order" are in
// the request's .in() lists.
function mediaServer(db) {
  return (q) => {
    const keys = new Set(keysOf(q));
    const orders = ops(q, "in").find((o) => o[1] === '"order"')[2];
    return { data: db.filter((r) => keys.has(r.listing_key) && orders.includes(r.order)), error: null };
  };
}

const canopyKeys = (n, from = 0) => Array.from({ length: n }, (_, i) => "CAR" + String(from + i).padStart(8, "0")); // 11 chars
const csarKeys = (n, from = 0) => Array.from({ length: n }, (_, i) => (from + i).toString(16).padStart(32, "0")); // 32 hex chars
const chars = (batch) => batch.reduce((s, k) => s + k.length + 1, 0);

// Each batch is under both caps, and filled greedily: the next batch's first
// key would have broken a cap of the batch before it.
function assertGreedyBatches(batches) {
  batches.forEach((b, i) => {
    assert.ok(b.length > 0 && b.length <= 250, `batch ${i}: ${b.length} keys`);
    assert.ok(chars(b) <= 4000, `batch ${i}: ${chars(b)} chars`);
    if (i < batches.length - 1) {
      const nextKey = batches[i + 1][0];
      assert.ok(b.length === 250 || chars(b) + nextKey.length + 1 > 4000, `batch ${i} was closed early`);
    }
  });
}

function assertEveryRequestShape(sb) {
  for (const q of sb.calls) {
    assert.equal(q.table, "mls_media");
    assert.deepEqual(ops(q, "select"), [["select", 'listing_key, local_url, "order"']], "R2 copies only: media_url is not even fetched");
    const ins = ops(q, "in");
    assert.equal(ins.length, 2, "two .in() filters per request");
    assert.ok(ins.some((o) => o[1] === "listing_key" && Array.isArray(o[2])), ".in('listing_key', batch)");
    assert.ok(ins.some((o) => o[1] === '"order"' && JSON.stringify(o[2]) === "[0,1]"), `.in('"order"', [0, 1])`);
    for (const m of ["range", "order", "limit", "gt"]) assert.deepEqual(ops(q, m), [], `no .${m}() on a photo batch`);
  }
}

// ── Batching ────────────────────────────────────────────────────────────

test("_loadPrimaryPhotos: Canopy keys batch at 250 keys, each key asked once, sorted", async () => {
  const keys = canopyKeys(600).reverse();
  const sb = makeSb(mediaServer([]));
  const { load, MLS_GRID } = loadPrimary(sb);
  await load(keys);
  const batches = sb.calls.map(keysOf);
  assert.deepEqual(batches.map((b) => b.length), [250, 250, 100]);
  assert.deepEqual(batches.flat(), [...keys].sort(), "every key once, in sorted order");
  assertGreedyBatches(batches);
  assertEveryRequestShape(sb);
  assert.equal(Object.keys(MLS_GRID._photoTried).length, 600);
  assert.deepEqual(MLS_GRID._photoPending, {});
});

test("_loadPrimaryPhotos: 32-char CSAR keys batch on the 4,000-char budget", async () => {
  const keys = csarKeys(300);
  const sb = makeSb(mediaServer([]));
  const { load } = loadPrimary(sb);
  await load(keys);
  const batches = sb.calls.map(keysOf);
  // 33 chars per key: 121 * 33 = 3993 fits, 122 * 33 = 4026 does not.
  assert.deepEqual(batches.map((b) => b.length), [121, 121, 58]);
  assert.deepEqual(batches.flat(), keys);
  assertGreedyBatches(batches);
  assertEveryRequestShape(sb);
});

test("_loadPrimaryPhotos: mixed key lengths stay under both caps", async () => {
  const keys = [...canopyKeys(400), ...csarKeys(200)];
  const sb = makeSb(mediaServer([]));
  const { load } = loadPrimary(sb);
  await load(keys);
  const batches = sb.calls.map(keysOf);
  assert.deepEqual(batches.flat().sort(), [...keys].sort());
  assert.equal(new Set(batches.flat()).size, keys.length, "no key asked twice");
  assertGreedyBatches(batches);
  assertEveryRequestShape(sb);
});

test("_loadPrimaryPhotos: drops falsy and duplicate keys", async () => {
  const sb = makeSb(mediaServer([]));
  const { load, MLS_GRID } = loadPrimary(sb);
  await load(["K2", null, "K1", "", "K2", undefined, "K1", "K3"]);
  assert.equal(sb.calls.length, 1);
  assert.deepEqual(keysOf(sb.calls[0]), ["K1", "K2", "K3"]);
  assert.deepEqual(Object.keys(MLS_GRID._photoTried).sort(), ["K1", "K2", "K3"]);
});

test("_loadPrimaryPhotos: at most 4 requests in flight, all batches run", async () => {
  let inFlight = 0, maxInFlight = 0;
  let pendingSeen = true;
  let MLS;
  const sb = makeSb(async (q) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    // Keys of a batch in flight are marked pending.
    if (!keysOf(q).every((k) => MLS._photoPending[k] === true)) pendingSeen = false;
    await tick(3);
    inFlight--;
    return { data: [], error: null };
  });
  const ctx = loadPrimary(sb);
  MLS = ctx.MLS_GRID;
  await ctx.load(canopyKeys(2500)); // 10 batches of 250
  assert.equal(sb.calls.length, 10);
  assert.equal(maxInFlight, 4);
  assert.ok(pendingSeen, "keys are pending while their batch is in flight");
  assert.deepEqual(MLS._photoPending, {});
  assert.equal(Object.keys(MLS._photoTried).length, 2500);
});

// ── Picking the photo ───────────────────────────────────────────────────

test("_loadPrimaryPhotos: order 0 wins, order 1 fills in, rows without an R2 copy are skipped", async () => {
  const db = [
    // K1: order 1 arrives first; the R2 order 0 still wins.
    { listing_key: "K1", order: 1, local_url: "https://r2/k1-1.jpg", media_url: null },
    { listing_key: "K1", order: 0, local_url: "https://r2/k1-0.jpg", media_url: null },
    // K2: order 0 has only an expiring MLS Grid link, so order 1 is used.
    { listing_key: "K2", order: 0, local_url: "", media_url: "https://media.mlsgrid.com/k2-0.jpg" },
    { listing_key: "K2", order: 1, local_url: "https://r2/k2-1.jpg", media_url: null },
    // K3: no R2 copy, only CSAR's CDN link: no photo (never hotlinked).
    { listing_key: "K3", order: 1, local_url: null, media_url: "https://cdn.csar.example/k3.jpg" },
    // K4: only an MLS Grid link: no photo.
    { listing_key: "K4", order: 0, local_url: "", media_url: "https://media.mlsgrid.com/k4.jpg" },
    // K6: order 0 first, then order 1: order 0 stays.
    { listing_key: "K6", order: 0, local_url: "https://r2/k6-0.jpg", media_url: "https://cdn.example/k6-0.jpg" },
    { listing_key: "K6", order: 1, local_url: "https://r2/k6-1.jpg", media_url: null },
    // K7: order 0 has no R2 copy (only a CDN link), so the R2 order 1 is used.
    { listing_key: "K7", order: 1, local_url: "https://r2/k7-1.jpg", media_url: null },
    { listing_key: "K7", order: 0, local_url: "", media_url: "https://cdn.example/k7-0.jpg" },
  ];
  const sb = makeSb(mediaServer(db));
  const { load, MLS_GRID, warns, logs, applyCalls } = loadPrimary(sb, { applyCount: 4 });
  const got = await load(["K1", "K2", "K3", "K4", "K5", "K6", "K7"]);
  assert.equal(got, 4, "resolves to _applyPhotos()'s count");
  assert.equal(applyCalls(), 1);
  assert.deepEqual(MLS_GRID._photoMap, {
    K1: "https://r2/k1-0.jpg",
    K2: "https://r2/k2-1.jpg",
    K6: "https://r2/k6-0.jpg",
    K7: "https://r2/k7-1.jpg",
  });
  // Photo or not, every key of a successful batch is tried.
  assert.deepEqual(Object.keys(MLS_GRID._photoTried).sort(), ["K1", "K2", "K3", "K4", "K5", "K6", "K7"]);
  assert.deepEqual(MLS_GRID._photoPending, {});
  assert.deepEqual(warns, []);
  assert.equal(logs.length, 1, "one summary line");
  assert.match(logs[0], /7 keys/);
});

// ── R2 copies only: media_url is never shown ────────────────────────────

test("_mediaUrl: an R2 copy (local_url) or nothing, whatever media_url holds", () => {
  assert.equal(mediaUrl({ local_url: "https://r2/x.jpg", media_url: "https://cdn.csar.example/x.jpg" }), "https://r2/x.jpg");
  assert.equal(mediaUrl({ local_url: "https://r2/y.jpg" }), "https://r2/y.jpg");
  for (const row of NO_R2) assert.equal(mediaUrl(row), "", JSON.stringify(row));
  assert.equal(mediaUrl(null), "");
  assert.equal(mediaUrl(undefined), "");
});

test("_loadPrimaryPhotos: a non-mlsgrid media_url with no local_url is ignored", async () => {
  // Every listing has only rows without an R2 copy, at both orders.
  const db = [];
  NO_R2.forEach((r, i) => {
    db.push({ listing_key: "C" + i, order: 0, ...r });
    db.push({ listing_key: "C" + i, order: 1, ...r });
  });
  const keys = NO_R2.map((_, i) => "C" + i);
  const sb = makeSb(mediaServer(db));
  const { load, MLS_GRID } = loadPrimary(sb, { applyCount: 0 });
  await load(keys);
  assert.deepEqual(MLS_GRID._photoMap, {}, "no photo from media_url");
  assert.deepEqual(Object.keys(MLS_GRID._photoTried).sort(), keys.sort(), "tried: they show the placeholder");
  assertEveryRequestShape(sb);
});

// hydrateTownPhotos (SPA town overlay): top-N town listings, one request.
function loadHydrate(sb, townListings) {
  const warns = [];
  const MLS_GRID = { enabled: true, _townPhotosHydrated: {}, _mediaUrl: mediaUrl };
  const TOWN_LISTINGS = { sylva: { display: "Sylva", listings: townListings } };
  const hydrate = new Function("_sb", "_warn", "_log", "MLS_GRID", "TOWN_LISTINGS",
    `return (${methodSource("hydrateTownPhotos")});`)(
    sb, (...a) => warns.push(a.join(" ")), () => {}, MLS_GRID, TOWN_LISTINGS,
  );
  return { hydrate, MLS_GRID, warns };
}

test("hydrateTownPhotos: R2 copies only; a CSAR CDN media_url is ignored", async () => {
  const listings = ["T1", "T2", "T3", "T4", "T5"].map((k) => ({ listingKey: k, photo: null, photos: [] }));
  const db = [
    // T1: Canopy, R2 cover at order 0.
    { listing_key: "T1", order: 0, local_url: "https://r2/t1-0.jpg", media_url: "https://media.mlsgrid.com/t1.jpg" },
    // T2: CSAR, no R2 copy yet, only its CDN link: no photo.
    { listing_key: "T2", order: 1, local_url: "", media_url: "https://cdn.csar.example/t2.jpg" },
    // T3: order 0 has only a CDN link; the R2 order 1 is used.
    { listing_key: "T3", order: 0, local_url: null, media_url: "https://d1234.cloudfront.net/t3.jpg" },
    { listing_key: "T3", order: 1, local_url: "https://r2/t3-1.jpg", media_url: "https://d1234.cloudfront.net/t3-1.jpg" },
    // T4: R2 at both orders, order 1 first: order 0 wins.
    { listing_key: "T4", order: 1, local_url: "https://r2/t4-1.jpg" },
    { listing_key: "T4", order: 0, local_url: "https://r2/t4-0.jpg" },
    // T5: no rows at all.
  ];
  const sb = makeSb(mediaServer(db));
  const { hydrate, MLS_GRID, warns } = loadHydrate(sb, listings);
  await hydrate("sylva", 5);
  assert.equal(sb.calls.length, 1);
  assert.deepEqual(ops(sb.calls[0], "select"), [["select", 'listing_key, local_url, "order"']]);
  assert.deepEqual(listings.map((l) => l.photo), ["https://r2/t1-0.jpg", null, "https://r2/t3-1.jpg", "https://r2/t4-0.jpg", null]);
  assert.deepEqual(listings[1].photos, [], "the CSAR listing keeps no photos: it shows the placeholder");
  assert.deepEqual(listings[0].photos, ["https://r2/t1-0.jpg"]);
  assert.equal(MLS_GRID._townPhotosHydrated.sylva, true);
  assert.deepEqual(warns, []);
});

test("hydrateTownPhotos: rows without an R2 copy never become a photo", async () => {
  const listings = NO_R2.map((_, i) => ({ listingKey: "N" + i, photo: null, photos: [] }));
  const db = [];
  NO_R2.forEach((r, i) => { db.push({ listing_key: "N" + i, order: 0, ...r }, { listing_key: "N" + i, order: 1, ...r }); });
  const sb = makeSb(mediaServer(db));
  const { hydrate } = loadHydrate(sb, listings);
  await hydrate("sylva", listings.length);
  for (const l of listings) assert.equal(l.photo, null, l.listingKey);
});

// loadPhotos (listing view gallery, card swipe): every photo of one listing.
function loadAllPhotos(sb) {
  const warns = [];
  const fn = new Function("_sb", "_warn", "MLS_GRID",
    `return (${methodSource("loadPhotos")});`)(sb, (...a) => warns.push(a.join(" ")), { _mediaUrl: mediaUrl });
  return { loadPhotos: fn, warns };
}

test("loadPhotos: R2 copies only, in order; media_url is never used", async () => {
  const rows = [
    { order: 0, local_url: "https://r2/p0.jpg", media_url: "https://media.mlsgrid.com/p0.jpg" },
    { order: 1, local_url: "", media_url: "https://cdn.csar.example/p1.jpg" },
    { order: 2, local_url: "https://r2/p2.jpg", media_url: "https://cdn.csar.example/p2.jpg" },
    { order: 3, local_url: null, media_url: "https://d1234.cloudfront.net/p3.jpg" },
    { order: 4, media_url: "https://cdn.example/p4.jpg" },
    { order: 5, local_url: "https://r2/p5.jpg" },
  ];
  const sb = makeSb(() => ({ data: rows, error: null }));
  const { loadPhotos, warns } = loadAllPhotos(sb);
  assert.deepEqual(await loadPhotos("K1"), ["https://r2/p0.jpg", "https://r2/p2.jpg", "https://r2/p5.jpg"]);
  assert.equal(sb.calls.length, 1);
  assert.equal(sb.calls[0].table, "mls_media");
  const sel = ops(sb.calls[0], "select")[0][1];
  assert.ok(!/media_url/.test(sel), `select asks for local_url only: ${sel}`);
  assert.deepEqual(ops(sb.calls[0], "eq"), [["eq", "listing_key", "K1"]]);
  assert.deepEqual(warns, []);
});

test("loadPhotos: a CSAR listing with no R2 copy has no photos (the gallery shows its placeholder)", async () => {
  const rows = NO_R2.map((r, i) => ({ order: i, ...r }));
  const { loadPhotos } = loadAllPhotos(makeSb(() => ({ data: rows, error: null })));
  assert.deepEqual(await loadPhotos("K1"), []);
  const { loadPhotos: none } = loadAllPhotos(makeSb(() => ({ data: [], error: null })));
  assert.deepEqual(await none("K1"), []);
  const { loadPhotos: noKey } = loadAllPhotos(makeSb(() => { throw new Error("must not query"); }));
  assert.deepEqual(await noKey(""), []);
});

test("loadPhotos: a failed request resolves to no photos", async () => {
  const { loadPhotos, warns } = loadAllPhotos(makeSb(() => { throw new Error("Failed to fetch"); }));
  assert.deepEqual(await loadPhotos("K1"), []);
  assert.equal(warns.length, 1);
});

// ── Retries and failures ────────────────────────────────────────────────

test("_loadPrimaryPhotos: a statement timeout is retried once after 400 ms, then lands", async () => {
  const keys = canopyKeys(500); // 2 batches
  const db = keys.map((k) => ({ listing_key: k, order: 0, local_url: `https://r2/${k}.jpg`, media_url: null }));
  const serve = mediaServer(db);
  const seen = {};
  const sb = makeSb((q) => {
    const first = keysOf(q)[0];
    seen[first] = (seen[first] || 0) + 1;
    if (first === keys[0] && seen[first] === 1) return { data: null, error: TIMEOUT };
    // Named only in the message: still a timeout.
    if (first === keys[250] && seen[first] === 1) return { data: null, error: { message: "canceling statement due to Statement Timeout" } };
    return serve(q);
  });
  const { load, MLS_GRID, warns, delays, applyCalls } = loadPrimary(sb);
  await load(keys);
  assert.equal(sb.calls.length, 4, "two batches, one retry each");
  assert.deepEqual(delays, [400, 400]);
  assert.deepEqual(warns, []);
  assert.equal(Object.keys(MLS_GRID._photoMap).length, 500);
  assert.equal(Object.keys(MLS_GRID._photoTried).length, 500);
  assert.deepEqual(MLS_GRID._photoPending, {});
  assert.equal(applyCalls(), 1);
});

test("_loadPrimaryPhotos: failed batches never reject the load; the others still land", async () => {
  const keys = canopyKeys(1000); // 4 batches of 250
  const db = keys.map((k) => ({ listing_key: k, order: 0, local_url: `https://r2/${k}.jpg`, media_url: null }));
  const serve = mediaServer(db);
  const count = {};
  const sb = makeSb((q) => {
    const first = keysOf(q)[0];
    count[first] = (count[first] || 0) + 1;
    if (first === keys[0]) return { data: null, error: TIMEOUT }; // times out twice
    if (first === keys[250]) return { data: null, error: { code: "42501", message: "permission denied for table mls_media" } };
    if (first === keys[500]) throw new Error("Failed to fetch"); // rejected request
    return serve(q);
  });
  const { load, MLS_GRID, warns, delays, applyCalls } = loadPrimary(sb, { applyCount: 250 });
  const got = await load(keys);
  assert.equal(got, 250);
  assert.equal(applyCalls(), 1);
  assert.equal(count[keys[0]], 2, "a timeout is retried once, not more");
  assert.equal(count[keys[250]], 1, "other errors are not retried");
  assert.equal(count[keys[500]], 1, "a rejected request is not retried");
  assert.equal(count[keys[750]], 1);
  assert.deepEqual(delays, [400]);
  assert.equal(warns.length, 3);
  for (const w of warns) assert.match(w, /photo batch failed, continuing without it/);
  assert.ok(warns.some((w) => /statement timeout/.test(w)));
  assert.ok(warns.some((w) => /permission denied/.test(w)));
  assert.ok(warns.some((w) => /Failed to fetch/.test(w)));
  // The good batch landed.
  assert.deepEqual(Object.keys(MLS_GRID._photoMap).sort(), keys.slice(750));
  assert.deepEqual(Object.keys(MLS_GRID._photoTried).sort(), keys.slice(750));
  // Failed keys are neither tried nor pending, so a later call asks again.
  assert.deepEqual(MLS_GRID._photoPending, {});

  const sb2Calls = [];
  const again = new Function("_sb", "_warn", "_log", "setTimeout", "MLS_GRID",
    `return (${methodSource("_loadPrimaryPhotos")});`)(
    makeSb((q, i) => { sb2Calls.push(keysOf(q)); return serve(q); }),
    () => {}, () => {}, (fn) => setTimeout(fn, 0), MLS_GRID,
  );
  await again(keys);
  assert.deepEqual(sb2Calls.flat(), keys.slice(0, 750), "only the failed keys are asked again");
  assert.equal(Object.keys(MLS_GRID._photoMap).length, 1000);
});

test("_loadPrimaryPhotos: keys already tried or in flight are not asked again", async () => {
  const sb = makeSb(mediaServer([]));
  const { load, MLS_GRID, applyCalls } = loadPrimary(sb, {
    grid: { _photoTried: { K1: true, K2: true }, _photoPending: { K3: true } },
  });
  await load(["K1", "K2", "K3", "K4"]);
  assert.equal(sb.calls.length, 1);
  assert.deepEqual(keysOf(sb.calls[0]), ["K4"]);
  assert.equal(MLS_GRID._photoPending.K3, true, "another run's pending key is left alone");
  assert.equal(applyCalls(), 1);

  const sb2 = makeSb(mediaServer([]));
  const none = loadPrimary(sb2, { grid: { _photoTried: { K1: true }, _photoPending: { K2: true } } });
  const got = await none.load(["K1", "K2"]);
  assert.equal(sb2.calls.length, 0, "nothing left to ask");
  assert.equal(typeof got, "number");
  assert.equal(none.applyCalls(), 1, "_applyPhotos still runs once at the end");
});

test("_loadPrimaryPhotos: resolves 0 instead of rejecting when _applyPhotos throws", async () => {
  const sb = makeSb(mediaServer([{ listing_key: "K1", order: 0, local_url: "https://r2/k1.jpg" }]));
  const { load, warns } = loadPrimary(sb, { apply: () => { throw new Error("render blew up"); } });
  assert.equal(await load(["K1"]), 0);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /render blew up/);
});

test("_loadPrimaryPhotos: no keys, no requests", async () => {
  const sb = makeSb(mediaServer([]));
  const { load } = loadPrimary(sb);
  await load([]);
  await load(undefined);
  assert.equal(sb.calls.length, 0);
});

// ── _applyPhotos ────────────────────────────────────────────────────────

function loadApply(env) {
  const names = ["ALL_LISTINGS", "TOWN_LISTINGS", "LISTINGS", "MLS_GRID", "renderFeatured",
    "srRenderCards", "_srCollectionMode", "_srCurrentResults", "document"];
  const fn = new Function(...names, `return (${methodSource("_applyPhotos")});`);
  return fn(...names.map((n) => env[n]));
}

function fakeDocument(overlayActive) {
  return {
    getElementById: (id) => (id === "searchOverlay"
      ? { classList: { contains: (c) => c === "active" && overlayActive } }
      : null),
  };
}

function fixture() {
  const all = [
    { listingKey: "A", photo: null, photos: [] },
    { listingKey: "B", photo: "https://old/b.jpg", photos: ["https://old/b.jpg"] },
    { listingKey: "C", photo: null },
    { listingKey: "Z", photo: null, photos: [] }, // no photo found
    { photo: null, photos: [] }, // no key
  ];
  const towns = {
    sylva: { display: "Sylva", listings: [
      { listingKey: "A", photo: null, photos: [] },
      { listingKey: "C", photo: null, photos: ["https://gallery/c-1.jpg"] },
    ] },
    franklin: { display: "Franklin", listings: [] },
    bare: { display: "Bare" },
  };
  const listings = [{ listingKey: "A", photo: null }, { listingKey: "B", photo: "https://old/b.jpg", photos: ["https://old/b.jpg"] }];
  const grid = { _photoMap: { A: "https://r2/a.jpg", B: "https://r2/b.jpg", C: "https://r2/c.jpg" } };
  return { all, towns, listings, grid };
}

test("_applyPhotos: fills only listings without a photo, across all three collections", () => {
  const { all, towns, listings, grid } = fixture();
  let featured = 0;
  const srCalls = [];
  const apply = loadApply({
    ALL_LISTINGS: all, TOWN_LISTINGS: towns, LISTINGS: listings, MLS_GRID: grid,
    renderFeatured: () => { featured++; }, srRenderCards: (r) => srCalls.push(r),
    _srCollectionMode: false, _srCurrentResults: [], document: fakeDocument(true),
  });
  assert.equal(apply(), 5, "A and C in ALL_LISTINGS, A and C in sylva, A in LISTINGS");
  assert.deepEqual(all[0], { listingKey: "A", photo: "https://r2/a.jpg", photos: ["https://r2/a.jpg"] });
  assert.equal(all[1].photo, "https://old/b.jpg", "an existing photo is kept");
  assert.deepEqual(all[1].photos, ["https://old/b.jpg"]);
  assert.deepEqual(all[2], { listingKey: "C", photo: "https://r2/c.jpg", photos: ["https://r2/c.jpg"] });
  assert.equal(all[3].photo, null);
  assert.equal(all[4].photo, null);
  assert.equal(towns.sylva.listings[0].photo, "https://r2/a.jpg");
  assert.equal(towns.sylva.listings[1].photo, "https://r2/c.jpg");
  assert.deepEqual(towns.sylva.listings[1].photos, ["https://gallery/c-1.jpg"], "a non-empty photos list is kept");
  assert.equal(listings[0].photo, "https://r2/a.jpg");
  assert.deepEqual(listings[0].photos, ["https://r2/a.jpg"]);
  assert.equal(listings[1].photo, "https://old/b.jpg");
  assert.equal(featured, 1);
  assert.deepEqual(srCalls, [], "not in collection mode: search cards are left alone");

  // Second pass: nothing left to fill.
  assert.equal(apply(), 0);
  assert.equal(featured, 1);
});

test("_applyPhotos: re-renders an open collection when one of its cards gained a photo", () => {
  const { all, towns, listings, grid } = fixture();
  const results = [all[1], all[0]]; // B already has a photo, A gains one
  const srCalls = [];
  const apply = loadApply({
    ALL_LISTINGS: all, TOWN_LISTINGS: towns, LISTINGS: listings, MLS_GRID: grid,
    renderFeatured: () => {}, srRenderCards: (r) => srCalls.push(r),
    _srCollectionMode: true, _srCurrentResults: results, document: fakeDocument(true),
  });
  assert.equal(apply(), 5);
  assert.equal(srCalls.length, 1);
  assert.equal(srCalls[0], results);
});

test("_applyPhotos: leaves the collection alone when none of its cards changed, or it is closed", () => {
  // Open collection whose cards all had photos already (or got none).
  {
    const { all, towns, listings, grid } = fixture();
    let featured = 0;
    const srCalls = [];
    const apply = loadApply({
      ALL_LISTINGS: all, TOWN_LISTINGS: towns, LISTINGS: listings, MLS_GRID: grid,
      renderFeatured: () => { featured++; }, srRenderCards: (r) => srCalls.push(r),
      _srCollectionMode: true, _srCurrentResults: [all[1], all[3]], document: fakeDocument(true),
    });
    assert.equal(apply(), 5);
    assert.equal(featured, 1);
    assert.deepEqual(srCalls, []);
  }
  // Collection mode left set, but the overlay is closed.
  {
    const { all, towns, listings, grid } = fixture();
    const srCalls = [];
    const apply = loadApply({
      ALL_LISTINGS: all, TOWN_LISTINGS: towns, LISTINGS: listings, MLS_GRID: grid,
      renderFeatured: () => {}, srRenderCards: (r) => srCalls.push(r),
      _srCollectionMode: true, _srCurrentResults: [all[0]], document: fakeDocument(false),
    });
    assert.equal(apply(), 5);
    assert.deepEqual(srCalls, []);
  }
});

test("_applyPhotos: does nothing when nothing changed", () => {
  const all = [{ listingKey: "A", photo: "https://old/a.jpg", photos: ["https://old/a.jpg"] }, { listingKey: "Z", photo: null }];
  let featured = 0;
  const srCalls = [];
  const apply = loadApply({
    ALL_LISTINGS: all, TOWN_LISTINGS: { sylva: { listings: [all[1]] } }, LISTINGS: [],
    MLS_GRID: { _photoMap: { A: "https://r2/a.jpg" } },
    renderFeatured: () => { featured++; }, srRenderCards: (r) => srCalls.push(r),
    _srCollectionMode: true, _srCurrentResults: [all[1]], document: fakeDocument(true),
  });
  assert.equal(apply(), 0);
  assert.equal(all[0].photo, "https://old/a.jpg");
  assert.equal(featured, 0);
  assert.deepEqual(srCalls, []);
});

test("_applyPhotos: missing page globals are skipped, not thrown on", () => {
  const all = [{ listingKey: "A", photo: null }];
  const apply = loadApply({ ALL_LISTINGS: all, MLS_GRID: { _photoMap: { A: "https://r2/a.jpg" } } });
  assert.equal(apply(), 1);
  assert.equal(all[0].photo, "https://r2/a.jpg");
});
