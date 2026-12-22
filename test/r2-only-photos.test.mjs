// Displayed MLS photos come only from our own R2 storage
// (mls_media.local_url), never hotlinked from the MLS's media_url. Several
// display paths used to fall back to media_url whenever its host was not
// mlsgrid.com, which in practice is the CSAR (Navica) CDN. These static checks
// keep every display path R2-only: app.js (the site), the og-listings worker
// and the listing-share function (link previews), and the latest definitions
// of the home_featured and search_listings RPCs. Behavior of the app.js
// readers is tested by eval in test/photo-load.test.mjs.
//
// Admin tools (crm.js, cma-pdf) and the syncs (mls-sync, navica-sync, which
// fetch from media_url to make the R2 copies) are out of scope here.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

// LF line ends whatever the checkout uses (core.autocrlf gives CRLF on Windows).
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

// Lines that name media_url outside a comment. A comment line starts (after
// indentation) with // or * or /* in JS/TS, or -- in SQL. A trailing comment
// after code counts as code here, on purpose: keep media_url out of code lines.
function codeLinesNaming(src, word, sql = false) {
  return src.split("\n")
    .map((line, i) => ({ n: i + 1, line }))
    .filter(({ line }) => line.includes(word))
    .filter(({ line }) => {
      const t = line.trim();
      return sql ? !t.startsWith("--") : !(t.startsWith("//") || t.startsWith("*") || t.startsWith("/*"));
    });
}
const fmt = (hits) => hits.map((h) => `  line ${h.n}: ${h.line.trim()}`).join("\n");

// ── app.js ──────────────────────────────────────────────────────────────

const APP = read("app.js");

test("app.js: no code line reads media_url or tests for an mlsgrid.com host", () => {
  const media = codeLinesNaming(APP, "media_url");
  assert.deepEqual(media, [], "media_url in app.js code:\n" + fmt(media));
  const host = codeLinesNaming(APP, "mlsgrid.com");
  assert.deepEqual(host, [], "an mlsgrid.com host test means a media_url fallback:\n" + fmt(host));
});

test("app.js: every mls_media read picks its URL with MLS_GRID._mediaUrl", () => {
  const re = /\.from\('mls_media'\)/g;
  const at = [];
  let m;
  while ((m = re.exec(APP))) at.push(m.index);
  assert.ok(at.length >= 5, `expected the 5 mls_media readers, found ${at.length}`);
  for (const i of at) {
    // The handler of this query: up to its .catch( or the next query.
    const next = at.find((j) => j > i) ?? APP.length;
    const end = Math.min(next, APP.indexOf(".catch(", i) > -1 ? APP.indexOf(".catch(", i) + 1 : APP.length, i + 2500);
    const body = APP.slice(i, end);
    const line = APP.slice(0, i).split("\n").length;
    assert.match(body, /MLS_GRID\._mediaUrl\(/, `mls_media read at app.js line ${line} does not use MLS_GRID._mediaUrl`);
    const sel = body.match(/\.select\('([^']*)'\)/);
    assert.ok(sel, `mls_media read at app.js line ${line} has no .select('...')`);
    assert.ok(!/media_url/.test(sel[1]), `mls_media read at app.js line ${line} selects media_url: ${sel[1]}`);
    assert.match(sel[1], /\blocal_url\b/, `mls_media read at app.js line ${line} does not select local_url`);
  }
});

test("app.js: MLS_GRID._mediaUrl returns local_url or nothing", () => {
  const start = APP.indexOf("\n  _mediaUrl: function(");
  assert.ok(start > -1, "MLS_GRID._mediaUrl not found");
  const end = APP.indexOf("\n  },", start);
  const src = APP.slice(start, end);
  assert.match(src, /local_url/);
  assert.ok(!/media_url/.test(src.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n")));
});

test("app.js: saved viewing-history photos show only when on our R2 host", () => {
  const start = APP.indexOf("\n  _ownPhoto: function(");
  assert.ok(start > -1, "MLS_GRID._ownPhoto not found");
  const own = new Function("MLS_GRID", "return " + APP.slice(APP.indexOf("function(", start), APP.indexOf("\n  },", start) + 4));
  const grid = { R2_PUBLIC_BASE: "https://pub-bfc65eba3b4f4bec8ca241aab44da702.r2.dev/" };
  const f = own(grid);
  assert.equal(f("https://pub-bfc65eba3b4f4bec8ca241aab44da702.r2.dev/listings/45135/0.jpg"),
    "https://pub-bfc65eba3b4f4bec8ca241aab44da702.r2.dev/listings/45135/0.jpg");
  assert.equal(f("https://dvvjkgh94f2v6.cloudfront.net/660b4bcb/26047497/83dcefb7.jpeg"), "");
  assert.equal(f(null), "");
  // RPC photos (home_featured, search_listings) pass the same check, so the
  // site stays R2-only even while an RPC still has its old definition.
  const rpc = APP.match(/[^\n]*row\.primary_photo[^\n]*/g) || [];
  assert.ok(rpc.length >= 2, "home_featured and search_listings mappers not found");
  for (const line of rpc) assert.match(line, /MLS_GRID\._ownPhoto\(row\.primary_photo\)/, line.trim());
  const hist = APP.slice(APP.indexOf("async function loadViewingHistoryUI("), APP.indexOf("async function loadViewingHistoryUI(") + 3000);
  assert.match(hist, /var dPhoto = MLS_GRID\._ownPhoto\(d\.photo\);/);
  assert.ok(!/esc\(d\.photo\)/.test(hist) && !/photo:d\.photo/.test(hist), "history renders the raw saved photo");
});

test("app.js: the deep link asks for order 0 and 1 (CSAR's first photo is order 1)", () => {
  const i = APP.indexOf("_sb.from('mls_media').select('local_url, \"order\"').eq('listing_key', mapped.listingKey)");
  assert.ok(i > -1, "deep link photo query not found");
  const q = APP.slice(i, APP.indexOf(".then(", i));
  assert.match(q, /\.in\('"order"', \[0, 1\]\)/, "quoted \"order\" IN (0, 1)");
  assert.ok(!/\.eq\('"order"', 0\)/.test(q), "no longer order 0 only");
  assert.ok(!/\.limit\(1\)/.test(q), "both rows come back, so order 0 can win over order 1");
  const handler = APP.slice(i, i + 900);
  assert.match(handler, /m\.order === 0 && best\.order !== 0/, "order 0 preferred over order 1");
});

test("app.js: anonymous visitors never trigger MLS work (no backfill-media call)", () => {
  assert.ok(!APP.includes("backfill-media"), "app.js must not POST backfill-media");
  assert.ok(!/functions\/v1\/mls-sync/.test(APP), "app.js must not call the mls-sync function");
  assert.ok(!/functions\/v1\/navica-sync/.test(APP), "app.js must not call the navica-sync function");
});

// ── Link previews: og-listings worker, listing-share function ───────────

for (const rel of ["workers/og-listings/src/index.ts", "supabase/functions/listing-share/index.ts"]) {
  test(`${rel}: og:image is an R2 copy or the fallback image, never media_url`, () => {
    const src = read(rel);
    const media = codeLinesNaming(src, "media_url");
    assert.deepEqual(media, [], `media_url in ${rel} code:\n` + fmt(media));
    const host = codeLinesNaming(src, "mlsgrid");
    assert.deepEqual(host, [], `an mlsgrid host test means a media_url fallback:\n` + fmt(host));
    assert.match(src, /\/rest\/v1\/mls_media\?[^\n]*\n?[^\n]*&select=local_url&/, "selects local_url only");
    assert.match(src, /const photo = row\.local_url \|\| "";/);
    assert.match(src, /_photo \|\| (env\.FALLBACK_IMAGE|FALLBACK_IMAGE)/, "no photo: the fallback image");
  });
}

// ── RPCs: the latest definition of each in supabase/migrations ──────────

const MIG_DIR = "supabase/migrations";
const migrations = readdirSync(new URL(`../${MIG_DIR}/`, import.meta.url)).filter((f) => f.endsWith(".sql")).sort();
const stripSql = (s) => s.split("\n").map((l) => l.replace(/--.*$/, "")).join("\n");

// Source of the last CREATE [OR REPLACE] FUNCTION <name>( in the file, through
// its closing $$;.
function fnBody(sql, name) {
  const re = new RegExp(`CREATE (?:OR REPLACE )?FUNCTION (?:public\\.)?${name}\\(`, "g");
  let m, last = -1;
  while ((m = re.exec(sql))) last = m.index;
  if (last < 0) return null;
  const open = sql.indexOf("$$", last);
  const close = sql.indexOf("$$;", open + 2);
  return sql.slice(last, close + 3);
}

for (const name of ["home_featured", "search_listings"]) {
  test(`${name}: its latest migration returns primary_photo from local_url only`, () => {
    let file = null, body = null;
    for (const f of migrations) {
      const b = fnBody(read(`${MIG_DIR}/${f}`), name);
      if (b) { file = f; body = b; }
    }
    assert.ok(body, `no migration defines ${name}`);
    assert.equal(file, "20261222000030_r2_only_listing_photos.sql", `latest ${name} is in ${file}`);
    const code = stripSql(body);
    assert.ok(!/media_url/.test(code), `${name} in ${file} reads media_url`);
    assert.ok(!/mlsgrid/.test(code), `${name} in ${file} tests for an mlsgrid host`);
    assert.match(code, /m\.local_url AS primary_photo/);
    assert.match(code, /AND m\.local_url <> ''/);
    assert.match(code, /SECURITY DEFINER/);
    assert.match(code, /SET search_path = public/);
  });
}

test("20261222000030: carries the do-not-push note and the deploy order", () => {
  const sql = read(`${MIG_DIR}/20261222000030_r2_only_listing_photos.sql`);
  assert.match(sql, /DO NOT PUSH UNTIL CORY APPROVES APPLYING TO PRODUCTION/);
  assert.match(sql, /^-- ORDER: push only after the CSAR copy job/m);
  assert.ok(!/media_url/.test(stripSql(sql)), "no media_url outside comments anywhere in the migration");
  // Same signatures and grants as 20261222000010: no DROP, no new overload.
  assert.ok(!/DROP FUNCTION/i.test(stripSql(sql)));
  assert.match(sql, /GRANT EXECUTE ON FUNCTION home_featured\(int\) TO anon, authenticated;/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION search_listings\(text\[\], text, numeric, numeric, int, int, text, text, text, text, int, numeric, numeric, numeric, numeric, numeric, numeric\) TO anon, authenticated;/);
});

test("20261222000030: function bodies match 20261222000010 except the photos CTE", () => {
  const before = read(`${MIG_DIR}/20261222000010_commercial_separation.sql`);
  const after = read(`${MIG_DIR}/20261222000030_r2_only_listing_photos.sql`);
  const photosCte = /  photos AS \([\s\S]*?\n  \),\n/;
  for (const name of ["home_featured", "search_listings"]) {
    const a = fnBody(before, name), b = fnBody(after, name);
    assert.ok(a && b, name);
    assert.ok(photosCte.test(a) && photosCte.test(b), `${name}: photos CTE found in both`);
    assert.equal(b.replace(photosCte, "<photos>"), a.replace(photosCte, "<photos>"), `${name}: only the photos CTE differs`);
    assert.notEqual(b, a, `${name}: the photos CTE did change`);
  }
});
