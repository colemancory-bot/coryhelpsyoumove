// MLS_GRID.init() (app.js) loads every public listing in 1,000-row pages. On
// production those pages crossed anon's 3s statement timeout until migration
// 20261221000050 added two covering partial indexes in listing_key order.
// They only help while (1) the loader pages by keyset (listing_key > last),
// not OFFSET, and (2) every column it selects is in the index, so Postgres
// can answer from the index alone. The winners index is at Postgres's
// 32-column maximum. These checks keep app.js and the migration in step and
// exercise _fetchAll's paging and its one retry on a statement timeout.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const MIGRATION = "supabase/migrations/20261221000050_mls_bulk_load_covering_indexes.sql";
const SQL = read(MIGRATION).replace(/--.*$/gm, "");
const APP = read("app.js");
const PG_INDEX_MAX_COLUMNS = 32;

const splitCols = (s) => s.split(",").map((c) => c.trim()).filter(Boolean);

function indexDef(name) {
  const re = new RegExp(
    `CREATE INDEX IF NOT EXISTS ${name}\\s+ON public\\.mls_listings\\s*\\(([^)]*)\\)\\s*INCLUDE\\s*\\(([^)]*)\\)\\s*WHERE([^;]*);`,
    "i",
  );
  const m = SQL.match(re);
  assert.ok(m, `${name} not found in ${MIGRATION}`);
  const key = splitCols(m[1]);
  const include = splitCols(m[2]);
  return { key, include, all: [...key, ...include], where: m[3].replace(/\s+/g, " ").trim() };
}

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

// Top-level comma split (ignores commas inside strings, [], (), {}).
function splitArgs(s) {
  const out = [];
  let depth = 0, cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'" || c === '"') {
      let j = i + 1;
      for (; j < s.length && s[j] !== c; j++) if (s[j] === "\\") j++;
      cur += s.slice(i, j + 1);
      i = j;
      continue;
    }
    if ("[({".includes(c)) depth++;
    if ("])}".includes(c)) depth--;
    if (c === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// Every MLS_GRID._fetchAll('mls_listings', ...) call in init().
function initListingFetches() {
  const body = methodSource("init");
  const calls = [];
  const re = /_fetchAll\(\s*'mls_listings'/g;
  let m;
  while ((m = re.exec(body))) {
    const open = body.indexOf("(", m.index);
    const close = matchBrace(body, open, "(", ")");
    const args = splitArgs(body.slice(open + 1, close));
    const cols = splitCols((args[1].match(/'[^']*'/g) || []).map((s) => s.slice(1, -1)).join(""));
    calls.push({ args, cols, filters: args[2], orderCol: (args[3] || "").replace(/'/g, ""), keyset: args[4] });
  }
  return calls;
}

function initFetch(isWinner) {
  const found = initListingFetches().filter((c) => new RegExp(`\\['is_winner',\\s*${isWinner}\\]`).test(c.filters));
  assert.equal(found.length, 1, `expected one init() mls_listings fetch with is_winner=${isWinner}`);
  return found[0];
}

test("bulk winners index fits Postgres's column limit and leaves out long text", () => {
  const idx = indexDef("idx_mls_listings_bulk_winners");
  assert.deepEqual(idx.key, ["listing_key"]);
  assert.ok(idx.all.length <= PG_INDEX_MAX_COLUMNS, `${idx.all.length} columns (max ${PG_INDEX_MAX_COLUMNS})`);
  assert.equal(new Set(idx.all).size, idx.all.length, "duplicate column in the index");
  assert.ok(!idx.all.includes("public_remarks"), "public_remarks can exceed the btree tuple limit");
  // The RLS policies read these; without them the scan visits the heap.
  for (const c of ["mlg_can_view", "is_winner", "internet_entire_listing_display_yn", "mlg_can_use", "standard_status", "property_type"]) {
    assert.ok(idx.all.includes(c), `winners index lacks RLS column ${c}`);
  }
  assert.match(idx.where, /is_winner = TRUE/i);
  assert.match(idx.where, /mlg_can_view = TRUE/i);
  assert.match(idx.where, /standard_status IN \('Active', 'Active Under Contract', 'Pending'\)/i);
  assert.match(idx.where, /property_type <> 'Residential Lease'/i);
});

test("bulk siblings index fits Postgres's column limit and leaves out long text", () => {
  const idx = indexDef("idx_mls_listings_bulk_siblings");
  assert.deepEqual(idx.key, ["listing_key"]);
  assert.ok(idx.all.length <= PG_INDEX_MAX_COLUMNS, `${idx.all.length} columns (max ${PG_INDEX_MAX_COLUMNS})`);
  assert.equal(new Set(idx.all).size, idx.all.length, "duplicate column in the index");
  assert.ok(!idx.all.includes("public_remarks"));
  for (const c of ["mlg_can_view", "is_winner", "internet_entire_listing_display_yn", "mlg_can_use", "standard_status", "property_type"]) {
    assert.ok(idx.all.includes(c), `siblings index lacks RLS column ${c}`);
  }
  assert.match(idx.where, /is_winner = FALSE/i);
  assert.match(idx.where, /mlg_can_view = TRUE/i);
});

test("init() winners select stays inside idx_mls_listings_bulk_winners and pages by keyset", () => {
  const idx = indexDef("idx_mls_listings_bulk_winners");
  const call = initFetch(true);
  assert.ok(call.cols.length >= 20, `parsed only ${call.cols.length} columns`);
  const outside = call.cols.filter((c) => !idx.all.includes(c));
  assert.deepEqual(outside, [], `selected but not in the index: ${outside.join(", ")}`);
  assert.ok(!call.cols.includes("public_remarks"));
  assert.ok(!call.cols.includes("lot_size_square_feet"));
  assert.equal(call.orderCol, "listing_key");
  assert.equal(call.keyset, "true", "winners fetch must pass keyset=true");
  // Filters match the index predicate, so the planner can use it.
  assert.match(call.filters, /\['mlg_can_view',\s*true\]/);
  assert.match(call.filters, /\['standard_status',\s*\['Active',\s*'Active Under Contract',\s*'Pending'\]\]/);
  assert.match(call.filters, /method:\s*'neq',\s*args:\s*\['property_type',\s*'Residential Lease'\]/);
});

test("init() siblings select stays inside idx_mls_listings_bulk_siblings and pages by keyset", () => {
  const idx = indexDef("idx_mls_listings_bulk_siblings");
  const call = initFetch(false);
  assert.ok(call.cols.length >= 3, `parsed only ${call.cols.length} columns`);
  const outside = call.cols.filter((c) => !idx.all.includes(c));
  assert.deepEqual(outside, [], `selected but not in the index: ${outside.join(", ")}`);
  assert.equal(call.orderCol, "listing_key");
  assert.equal(call.keyset, "true", "siblings fetch must pass keyset=true");
  assert.match(call.filters, /\['mlg_can_view',\s*true\]/);
});

test("the listing page select brings public_remarks", () => {
  const start = APP.indexOf("function _lvHoaFetch(");
  assert.ok(start > -1);
  const body = APP.slice(start, matchBrace(APP, APP.indexOf("{", start)) + 1);
  assert.match(body, /\.select\('[^']*\bpublic_remarks\b/);
});

// ── _fetchAll behavior, with a stub Supabase query builder ──────────────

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
const op = (q, name) => q.ops.find((o) => o[0] === name);
const ops = (q, name) => q.ops.filter((o) => o[0] === name);

function loadFetchAll(sb) {
  const warns = [];
  const delays = [];
  const fastTimeout = (fn, ms) => { delays.push(ms); return setTimeout(fn, 0); };
  const fetchAll = new Function("_sb", "_warn", "setTimeout", `return (${methodSource("_fetchAll")});`)(
    sb,
    (...a) => warns.push(a.join(" ")),
    fastTimeout,
  );
  return { fetchAll, warns, delays };
}

function sortedRows(n) {
  const rows = [];
  for (let i = 0; i < n; i++) rows.push({ listing_key: "K" + String(i).padStart(6, "0"), list_price: i });
  return rows;
}

// Serves rows the way PostgREST would for keyset queries.
function keysetServer(rows, failures = {}) {
  const seen = {};
  return (q) => {
    const gt = op(q, "gt");
    const after = gt ? gt[2] : null;
    const id = after === null ? "first" : after;
    seen[id] = (seen[id] || 0) + 1;
    const f = failures[id];
    if (f && seen[id] <= f.times) return { data: null, error: f.error };
    const lim = op(q, "limit")[1];
    return { data: rows.filter((r) => after === null || r.listing_key > after).slice(0, lim), error: null };
  };
}

const TIMEOUT = { code: "57014", message: "canceling statement due to statement timeout" };
const FILTERS = [{ method: "eq", args: ["mlg_can_view", true] }];

test("_fetchAll keyset: all rows in order, gt(last key) on later pages, stops on the short page", async () => {
  const rows = sortedRows(2350);
  const sb = makeSb(keysetServer(rows));
  const { fetchAll, warns } = loadFetchAll(sb);
  const got = await fetchAll("mls_listings", "listing_key,list_price", FILTERS, "listing_key", true);
  assert.deepEqual(got, rows);
  assert.equal(sb.calls.length, 3);
  assert.equal(op(sb.calls[0], "gt"), undefined, "first page has no gt");
  assert.deepEqual(op(sb.calls[1], "gt"), ["gt", "listing_key", rows[999].listing_key]);
  assert.deepEqual(op(sb.calls[2], "gt"), ["gt", "listing_key", rows[1999].listing_key]);
  for (const q of sb.calls) {
    assert.equal(q.table, "mls_listings");
    assert.deepEqual(op(q, "order"), ["order", "listing_key", { ascending: true }]);
    assert.deepEqual(op(q, "limit"), ["limit", 1000]);
    assert.equal(op(q, "range"), undefined, "keyset pages must not use range()");
    assert.deepEqual(op(q, "eq"), ["eq", "mlg_can_view", true]);
  }
  assert.deepEqual(warns, []);
});

test("_fetchAll keyset: a page that times out is retried once, then succeeds", async () => {
  const rows = sortedRows(2350);
  const sb = makeSb(keysetServer(rows, { [rows[999].listing_key]: { times: 1, error: TIMEOUT } }));
  const { fetchAll, warns, delays } = loadFetchAll(sb);
  const got = await fetchAll("mls_listings", "listing_key", FILTERS, "listing_key", true);
  assert.deepEqual(got, rows);
  assert.equal(sb.calls.length, 4);
  assert.deepEqual(op(sb.calls[1], "gt"), op(sb.calls[2], "gt"), "the retry asks for the same page");
  assert.equal(warns.length, 1);
  assert.match(warns[0], /retry/i);
  assert.equal(delays.length, 1);
  assert.ok(delays[0] >= 300 && delays[0] <= 500, `retry delay ${delays[0]}ms`);
});

test("_fetchAll: a timeout named only in the message is retried too, once per page", async () => {
  const rows = sortedRows(2350);
  const msgOnly = { message: "canceling statement due to Statement Timeout" };
  const sb = makeSb(keysetServer(rows, {
    first: { times: 1, error: msgOnly },
    [rows[1999].listing_key]: { times: 1, error: TIMEOUT },
  }));
  const { fetchAll, warns } = loadFetchAll(sb);
  const got = await fetchAll("mls_listings", "listing_key", FILTERS, "listing_key", true);
  assert.deepEqual(got, rows);
  assert.equal(sb.calls.length, 5);
  assert.equal(warns.length, 2);
});

test("_fetchAll keyset: two timeouts on the same page reject", async () => {
  const rows = sortedRows(2350);
  const sb = makeSb(keysetServer(rows, { [rows[999].listing_key]: { times: 2, error: TIMEOUT } }));
  const { fetchAll } = loadFetchAll(sb);
  await assert.rejects(fetchAll("mls_listings", "listing_key", FILTERS, "listing_key", true), /statement timeout/);
  assert.equal(sb.calls.length, 3, "page 1, page 2, one retry of page 2, nothing after");
});

test("_fetchAll: other errors are not retried", async () => {
  const sb = makeSb(() => ({ data: null, error: { code: "42501", message: "permission denied for table mls_listings" } }));
  const { fetchAll, warns } = loadFetchAll(sb);
  await assert.rejects(fetchAll("mls_listings", "listing_key", FILTERS, "listing_key", true), /permission denied/);
  assert.equal(sb.calls.length, 1);
  assert.deepEqual(warns, []);
});

test("_fetchAll offset mode (keyset falsy) still pages with range()", async () => {
  const rows = [];
  for (let i = 0; i < 1500; i++) rows.push({ listing_key: "K" + String(i >> 1).padStart(6, "0"), order: i % 2 });
  const sb = makeSb((q) => {
    const r = op(q, "range");
    return { data: rows.slice(r[1], r[2] + 1), error: null };
  });
  const { fetchAll } = loadFetchAll(sb);
  const got = await fetchAll("mls_media", 'listing_key, "order"', [{ method: "in", args: ['"order"', [0, 1]] }], "listing_key");
  assert.deepEqual(got, rows);
  assert.equal(sb.calls.length, 2);
  assert.deepEqual(op(sb.calls[0], "range"), ["range", 0, 999]);
  assert.deepEqual(op(sb.calls[1], "range"), ["range", 1000, 1999]);
  for (const q of sb.calls) {
    assert.deepEqual(op(q, "order"), ["order", "listing_key"]);
    assert.equal(op(q, "gt"), undefined);
    assert.equal(op(q, "limit"), undefined);
    assert.equal(ops(q, "in").length, 1);
  }
});

test("freshness poll carries init()'s four gates so it reads idx_mls_listings_bulk_fresh", () => {
  const idx = indexDef("idx_mls_listings_bulk_fresh");
  assert.deepEqual(idx.key, ["modification_timestamp"]);
  for (const c of ["mlg_can_view", "is_winner", "internet_entire_listing_display_yn", "mlg_can_use", "standard_status", "property_type"]) {
    assert.ok(idx.all.includes(c), `fresh index lacks RLS column ${c}`);
  }
  const poll = methodSource("_startFreshnessPoll");
  assert.match(poll, /\.select\('modification_timestamp'\)/);
  assert.match(poll, /\.eq\('mlg_can_view', true\)/);
  assert.match(poll, /\.eq\('is_winner', true\)/);
  assert.match(poll, /\.in\('standard_status', \['Active', 'Active Under Contract', 'Pending'\]\)/);
  assert.match(poll, /\.neq\('property_type', 'Residential Lease'\)/);
  assert.match(idx.where, /standard_status IN \('Active', 'Active Under Contract', 'Pending'\)/i);
  assert.match(idx.where, /property_type <> 'Residential Lease'/i);
});

test("init(): resolves on listings + siblings alone; photos load after it", () => {
  const body = methodSource("init");
  // No photo query gates init(): mls_media is read only by _loadPrimaryPhotos.
  assert.doesNotMatch(body, /['"]mls_media['"]/, "init() must not query mls_media");
  const alls = body.match(/Promise\.all\(\[([^\]]*)\]\)/g) || [];
  assert.equal(alls.length, 1, "expected one Promise.all([...]) in init()");
  const listed = splitArgs(alls[0].replace(/^Promise\.all\(\[/, "").replace(/\]\)$/, ""));
  assert.deepEqual(listed, ["listingsPromise", "siblingsPromise"]);
  assert.match(body, /MLS_GRID\.photosPromise = MLS_GRID\._loadPrimaryPhotos\(/);
});
