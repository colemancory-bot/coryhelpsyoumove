// Cross-MLS dedup fallback (supabase/migrations/20261222000060_dedup_fallback_twin_links.sql,
// plus 20261222000080_dedup_fallback_bare_lot_id.sql for lot ids written
// bare at the end of a CSAR street name, "Utah Mountain Rd 3-F").
// Twins whose street names differ between CSAR and Canopy get different
// address_group_keys; the fallback links a Canopy row into its CSAR twin's
// group when number, price, lot size, lot id and position all agree and
// the pairing is unambiguous. The first block checks the migration text.
// The second runs both dedup migrations in PGlite (Postgres compiled to
// WebAssembly) and drives them like the syncs do. PGlite is not a project
// dependency; those tests skip unless it can be imported:
//     npm i --no-save @electric-sql/pglite && node --test test/dedup-fallback.test.mjs
// or point PGLITE_MODULE at an install elsewhere (a file:// URL to its
// dist/index.js). Rows are cut down from real production listings
// (2026-12-22) unless a test says otherwise.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const IDENTITY = read("supabase/migrations/20261222000001_dedup_unit_and_lot_identity.sql");
const FALLBACK = read("supabase/migrations/20261222000060_dedup_fallback_twin_links.sql");
const PHOTOS = read("supabase/migrations/20261222000070_winner_prefers_saved_photos.sql");
const BARE = read("supabase/migrations/20261222000080_dedup_fallback_bare_lot_id.sql");
const strip = (sql) => sql.replace(/--.*$/gm, "");
const CODE = strip(FALLBACK);
const BARE_CODE = strip(BARE);
// The body of one CREATE OR REPLACE FUNCTION in a migration.
const fnText = (sql, name) => {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION ${name}(`);
  assert.ok(start >= 0, `${name} is defined`);
  return sql.slice(start, sql.indexOf("$$;", sql.indexOf("AS $$", start)) + 3);
};

// ── Migration text ──
test("links are applied by a BEFORE trigger on every key write", () => {
  assert.match(CODE, /CREATE OR REPLACE TRIGGER mls_listings_apply_dedup_link\s+BEFORE INSERT OR UPDATE OF address_group_key ON mls_listings/);
  // Fires before mls_listings_winner_initial (alphabetical trigger order).
  assert.ok("mls_listings_apply_dedup_link" < "mls_listings_winner_initial");
});

test("the sweep functions are not callable through the public API", () => {
  for (const fn of [
    "mls_dedup_fallback_matches(text[], float8)",
    "mls_dedup_fallback_candidates(timestamptz, float8)",
    "mls_dedup_link_fallback_pairs(timestamptz)",
    "mls_dedup_unlink(text, text)",
  ]) {
    const re = new RegExp(`REVOKE ALL ON FUNCTION ${fn.replace(/[()[\]]/g, "\\$&")} FROM PUBLIC, anon, authenticated;`);
    assert.match(CODE, re, fn);
  }
  assert.match(CODE, /ALTER TABLE mls_dedup_links ENABLE ROW LEVEL SECURITY;/);
  assert.match(CODE, /ALTER TABLE mls_dedup_link_blocks ENABLE ROW LEVEL SECURITY;/);
  assert.match(CODE, /REVOKE ALL ON mls_dedup_links, mls_dedup_link_blocks FROM anon, authenticated;/);
});

test("hourly incremental pass, daily full sweep, never both at once", () => {
  // :33 had no job on production on 2026-12-22 (cron.job), between the
  // :30 Navica sync and the :37 Canopy sync.
  assert.match(CODE, /'mls-dedup-fallback-links-hourly',\s*'33 0-6,8-23 \* \* \*',\s*\$cron\$SELECT mls_dedup_link_fallback_pairs\(now\(\) - interval '3 hours'\)\$cron\$/);
  assert.match(CODE, /'mls-dedup-fallback-links-daily',\s*'33 7 \* \* \*',\s*\$cron\$SELECT mls_dedup_link_fallback_pairs\(NULL\)\$cron\$/);
});

test("the bare-lot-id migration changes only the match test of mls_dedup_fallback_matches", () => {
  const norm = (t) => t.replace(/\s+/g, " ").trim();
  const before = norm(fnText(CODE, "mls_dedup_fallback_matches"));
  const after = norm(fnText(BARE_CODE, "mls_dedup_fallback_matches"));
  const sig = (t) => `mls_dedup_fallback_signature(${t}.address_group_key, ${t}.street_number, ${t}.street_name, ${t}.street_suffix, ${t}.unit_number, ${t}.list_price, ${t}.lot_size_acres, ${t}.lot_size_square_feet, ${t}.property_type, ${t}.property_sub_type, ${t}.internet_address_display_yn)`;
  const oldTest = `AND ${sig("p")} = ${sig("s")}`;
  const newTest = `AND mls_dedup_fallback_signatures_match( ${sig("p")}, p.street_name, p.street_suffix, p.unit_number, ${sig("s")}, s.street_name, s.street_suffix, s.unit_number)`;
  assert.ok(before.includes(oldTest), "000060 compares the two signatures");
  assert.equal(after, before.replace(oldTest, newTest));
  // Same functions and grants as before; nothing touches the key or the triggers.
  assert.deepEqual(
    [...BARE_CODE.matchAll(/CREATE OR REPLACE FUNCTION (\w+)\(/g)].map((m) => m[1]),
    ["mls_dedup_bare_lot_id", "mls_dedup_fallback_signatures_match", "mls_dedup_fallback_matches"],
  );
  assert.match(BARE_CODE, /REVOKE ALL ON FUNCTION mls_dedup_fallback_matches\(text\[\], float8\) FROM PUBLIC, anon, authenticated;/);
  assert.doesNotMatch(BARE_CODE, /\bTRIGGER\b|mls_address_group_key|cron\.schedule|GRANT [^;]* TO (anon|authenticated|PUBLIC)/i);
  assert.match(BARE_CODE, /n := mls_dedup_link_fallback_pairs\(NULL\);/);
});

test("the identity migration's helpers the fallback relies on exist", () => {
  for (const fn of ["mls_dedup_clean", "mls_dedup_ascii_lower", "mls_dedup_is_placeholder_number",
    "mls_dedup_lot_acres_tag", "mls_address_group_key", "mls_recalc_winner"]) {
    assert.match(IDENTITY, new RegExp(`CREATE OR REPLACE FUNCTION ${fn}\\(`), fn);
  }
});

// ── Behaviour in Postgres (PGlite) ──
let PGlite = null;
try {
  ({ PGlite } = await import(process.env.PGLITE_MODULE ?? "@electric-sql/pglite"));
} catch {
  PGlite = null;
}
const SKIP = PGlite ? false : "PGlite not installed (npm i --no-save @electric-sql/pglite)";

const SCHEMA = `
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE SCHEMA cron;
  CREATE TABLE cron.job (jobname text PRIMARY KEY, schedule text, command text);
  CREATE FUNCTION cron.schedule(p_name text, p_schedule text, p_command text) RETURNS bigint
  LANGUAGE sql AS $$
    INSERT INTO cron.job VALUES (p_name, p_schedule, p_command)
    ON CONFLICT (jobname) DO UPDATE SET schedule = excluded.schedule, command = excluded.command
    RETURNING 1::bigint
  $$;
  CREATE FUNCTION cron.unschedule(p_name text) RETURNS boolean LANGUAGE plpgsql AS $$
  BEGIN
    DELETE FROM cron.job WHERE jobname = p_name;
    IF NOT FOUND THEN RAISE EXCEPTION 'could not find valid entry for job ''%''', p_name; END IF;
    RETURN true;
  END $$;
  CREATE TABLE mls_listings (
    id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    listing_key                 text NOT NULL UNIQUE,
    listing_id                  text NOT NULL,
    originating_system_name     text NOT NULL,
    address_group_key           text,
    street_number               text DEFAULT '',
    street_name                 text DEFAULT '',
    street_suffix               text DEFAULT '',
    unit_number                 text DEFAULT '',
    city                        text DEFAULT '',
    list_price                  integer,
    lot_size_acres              numeric,
    lot_size_square_feet        numeric,
    latitude                    numeric,
    longitude                   numeric,
    property_type               text DEFAULT '',
    property_sub_type           text DEFAULT '',
    standard_status             text DEFAULT 'Active',
    mlg_can_view                boolean DEFAULT true,
    is_winner                   boolean NOT NULL DEFAULT true,
    quality_score               integer NOT NULL DEFAULT 0,
    media_count                 integer NOT NULL DEFAULT 0,
    modification_timestamp      timestamptz NOT NULL DEFAULT now(),
    internet_address_display_yn boolean DEFAULT true
  );
  CREATE INDEX idx_mls_listings_group_key ON mls_listings (address_group_key) WHERE address_group_key IS NOT NULL;
  CREATE INDEX idx_mls_listings_geo ON mls_listings (latitude, longitude) WHERE latitude IS NOT NULL;
  CREATE INDEX idx_mls_listings_mod ON mls_listings (originating_system_name, modification_timestamp DESC);
  CREATE TABLE mls_media (listing_key text, local_url text NOT NULL DEFAULT '');
  CREATE TABLE mls_media_cleanup_queue (
    listing_key text PRIMARY KEY REFERENCES mls_listings(listing_key) ON DELETE CASCADE,
    listing_id  text NOT NULL,
    reason      text NOT NULL,
    queued_at   timestamptz NOT NULL DEFAULT now()
  );
`;

const CSAR = "Carolina Smokies AOR";
const CANOPY = "carolina";
const COLS = ["listing_key", "listing_id", "originating_system_name", "street_number", "street_name",
  "street_suffix", "unit_number", "city", "list_price", "lot_size_acres", "lot_size_square_feet",
  "latitude", "longitude", "property_type", "property_sub_type", "standard_status", "mlg_can_view",
  "quality_score", "media_count", "modification_timestamp", "internet_address_display_yn"];

// Migrations in production order. { bare: false } stops before 000080, to
// show what the fallback did without it.
async function freshDb({ bare = true } = {}) {
  const db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(IDENTITY);
  await db.exec(FALLBACK);
  await db.exec(PHOTOS);
  if (bare) await db.exec(BARE);
  return db;
}

// metres north / east of a point, as coordinates
const LAT_M = 1 / 111195;
const at = (lat, lon, north = 0, east = 0) => ({
  latitude: +(lat + north * LAT_M).toFixed(7),
  longitude: +(lon + east * LAT_M / Math.cos((lat * Math.PI) / 180)).toFixed(7),
});

const row = (sys, id, extra) => ({
  listing_key: id, listing_id: id, originating_system_name: sys,
  street_number: "", street_name: "", street_suffix: "", unit_number: "", city: "Sylva",
  list_price: null, lot_size_acres: null, lot_size_square_feet: null, latitude: null, longitude: null,
  property_type: "Residential", property_sub_type: "Single Family Residence",
  standard_status: "Active", mlg_can_view: true, quality_score: 150, media_count: 20,
  modification_timestamp: "2026-12-22T12:00:00Z", internet_address_display_yn: true,
  ...extra,
});

// Writes a row the way mls-sync / navica-sync do: the street key computed
// from the row (dedup.ts == mls_address_group_key), then a PostgREST-style
// upsert whose DO UPDATE SET lists every payload column.
async function sync(db, r) {
  const params = COLS.map((c) => r[c]);
  const ph = COLS.map((_, i) => `$${i + 1}`);
  const keyExpr = `mls_address_group_key($4, $5, $6, $7, $8, $10::numeric, $11::numeric, $14, $15)`;
  await db.query(
    `INSERT INTO mls_listings (${COLS.join(", ")}, address_group_key)
     VALUES (${ph.join(", ")}, ${keyExpr})
     ON CONFLICT (listing_key) DO UPDATE SET
       ${COLS.filter((c) => c !== "listing_key").map((c) => `${c} = excluded.${c}`).join(", ")},
       address_group_key = excluded.address_group_key`,
    params,
  );
}

const linkPass = async (db, since = null) =>
  (await db.query("SELECT mls_dedup_link_fallback_pairs($1::timestamptz) AS n", [since])).rows[0].n;

async function state(db, ids) {
  const { rows } = await db.query(
    "SELECT listing_id, address_group_key, is_winner FROM mls_listings WHERE listing_id = ANY($1) ORDER BY listing_id",
    [ids],
  );
  return Object.fromEntries(rows.map((r) => [r.listing_id, r]));
}

async function verdicts(db) {
  const { rows } = await db.query(
    `SELECT n.listing_id AS canopy, c.listing_id AS csar, v.verdict
       FROM mls_dedup_fallback_candidates() v
       JOIN mls_listings n ON n.listing_key = v.listing_key
       JOIN mls_listings c ON c.listing_key = v.partner_listing_key
      ORDER BY 1, 2`,
  );
  return rows;
}

// Every keyed group has exactly one winner (verification 1 and 2 of 20261222000001).
async function assertOneWinnerPerGroup(db) {
  const { rows } = await db.query(
    `SELECT address_group_key, count(*) FILTER (WHERE is_winner) AS w FROM mls_listings
      WHERE coalesce(address_group_key, '') <> '' GROUP BY 1 HAVING count(*) FILTER (WHERE is_winner) <> 1`,
  );
  assert.deepEqual(rows, []);
}

// 32 Moss Creek Rd, Sylva: Cory's listing, shown twice on 2026-12-22.
const MOSS = { lat: 35.3968747, lon: -83.2197936 };
const mossCsar = (extra = {}) => row(CSAR, "26049180", {
  street_number: "32", street_name: "Moss Creek Rd", list_price: 489000, lot_size_acres: 4.69,
  property_sub_type: "Cabin,Residential", ...at(MOSS.lat, MOSS.lon), ...extra,
});
const mossCanopy = (extra = {}) => row(CANOPY, "CAR4447445", {
  street_number: "32", street_name: "Moss", street_suffix: "Road", list_price: 489000,
  lot_size_acres: 4.69, lot_size_square_feet: 204296.40000000002, latitude: 35.396721, longitude: -83.219711,
  ...extra,
});

test("32 Moss Creek: the Canopy row joins the CSAR group, one winner", { skip: SKIP }, async () => {
  const db = await freshDb();
  await sync(db, mossCsar());
  await sync(db, mossCanopy());
  let s = await state(db, ["26049180", "CAR4447445"]);
  assert.equal(s["26049180"].address_group_key, "32mosscreeksylva");
  assert.equal(s.CAR4447445.address_group_key, "32mosssylva");
  assert.ok(s["26049180"].is_winner && s.CAR4447445.is_winner, "both win before the fallback");

  assert.equal(await linkPass(db), 1);
  s = await state(db, ["26049180", "CAR4447445"]);
  assert.equal(s.CAR4447445.address_group_key, "32mosscreeksylva");
  assert.equal([s["26049180"].is_winner, s.CAR4447445.is_winner].filter(Boolean).length, 1);
  await assertOneWinnerPerGroup(db);

  // The next sync writes the street key again; the link holds.
  await sync(db, mossCanopy({ quality_score: 160 }));
  await sync(db, mossCsar());
  s = await state(db, ["26049180", "CAR4447445"]);
  assert.equal(s.CAR4447445.address_group_key, "32mosscreeksylva");
  assert.equal(s["26049180"].address_group_key, "32mosscreeksylva");
  await assertOneWinnerPerGroup(db);

  // A second pass changes nothing.
  assert.equal(await linkPass(db), 0);
  const v = await verdicts(db);
  assert.deepEqual(v, []);
});

test("a later price change on one side does not split a linked pair", { skip: SKIP }, async () => {
  const db = await freshDb();
  await sync(db, mossCsar());
  await sync(db, mossCanopy());
  await linkPass(db);
  await sync(db, mossCsar({ list_price: 475000 }));
  await linkPass(db);
  const s = await state(db, ["26049180", "CAR4447445"]);
  assert.equal(s.CAR4447445.address_group_key, s["26049180"].address_group_key);
  await assertOneWinnerPerGroup(db);
});

test("different lot ids at one street number stay apart (50 Timber Leaf #9 vs lot 8)", { skip: SKIP }, async () => {
  const db = await freshDb();
  const land = { property_type: "Land", property_sub_type: "Lot", list_price: 40000, lot_size_acres: 0.06 };
  await sync(db, row(CSAR, "26042571", { street_number: "50", street_name: "Timber Leaf Dr #9", ...land, ...at(35.37, -83.21) }));
  await sync(db, row(CANOPY, "CAR4240010", { street_number: "50", street_name: "Timber Leaf", unit_number: "8", ...land, ...at(35.37, -83.21, 90, 20) }));
  assert.equal(await linkPass(db), 0);
  assert.deepEqual(await verdicts(db), []);
  const s = await state(db, ["26042571", "CAR4240010"]);
  assert.ok(s["26042571"].is_winner && s.CAR4240010.is_winner);
});

test("matching lot ids link (Lot 11 / unit 11, Lt 6 / 6, Tr5 / TR5, #138 / 138)", { skip: SKIP }, async () => {
  const db = await freshDb();
  const land = { property_type: "Land", property_sub_type: "Lot" };
  const pairs = [
    ["415", "Hyde Town Road Lot 11", "Hyde Town", "Road", "11", 119500, 0.11, "Stecoah", "Robbinsville"],
    ["50", "Turtle Rock Ln Lt 6", "Turtle Rock", "Lane", "6", 99500, 1.51, "Waynesville", "Waynesville"],
    ["250", "Rome Beauty Rd Tr5", "Rome Beauty", "Road", "TR5", 150000, 7.98, "Waynesville", "Waynesville"],
    ["111", "Digging Seng Trail #138,", "Digging Seng", "Trail", "138", 80000, 3.24, "Waynesville", "Waynesville"],
  ];
  let i = 0;
  for (const [num, cName, nName, nSuffix, unit, price, ac, cCity, nCity] of pairs) {
    i++;
    const p = at(35.4 + i * 0.05, -83.0);
    await sync(db, row(CSAR, `C${i}`, { street_number: num, street_name: cName, city: cCity, list_price: price, lot_size_acres: ac, ...land, ...p }));
    await sync(db, row(CANOPY, `N${i}`, { street_number: num, street_name: nName, street_suffix: nSuffix, unit_number: unit, city: nCity, list_price: price, lot_size_acres: ac, ...land, ...at(35.4 + i * 0.05, -83.0, 20, 10) }));
  }
  assert.equal(await linkPass(db), 4);
  const s = await state(db, ["C1", "N1", "C2", "N2", "C3", "N3", "C4", "N4"]);
  for (let k = 1; k <= 4; k++) assert.equal(s[`N${k}`].address_group_key, s[`C${k}`].address_group_key, `pair ${k}`);
  await assertOneWinnerPerGroup(db);
});

test("Canopy lots conflated under one key each move to their own CSAR lot (415 Hyde Road)", { skip: SKIP }, async () => {
  const db = await freshDb();
  const land = { property_type: "Land", property_sub_type: "Lot", city: "Stecoah" };
  const p = at(35.33, -83.7);
  await sync(db, row(CSAR, "26047020", { street_number: "415", street_name: "Hyde Town Rd - Lot #56", list_price: 89000, lot_size_acres: 0.14, ...land, ...p }));
  await sync(db, row(CSAR, "26045417", { street_number: "415", street_name: "Hyde Town Rd Lot 24", list_price: 175000, lot_size_acres: 0.17, ...land, ...p }));
  await sync(db, row(CANOPY, "CAR4413647", { street_number: "415", street_name: "Hyde", street_suffix: "Road", unit_number: "56", list_price: 89000, lot_size_acres: 0.14, ...land, ...p }));
  await sync(db, row(CANOPY, "CAR4351917", { street_number: "415", street_name: "Hyde", street_suffix: "Road", unit_number: "24", list_price: 175000, lot_size_acres: 0.17, ...land, ...p }));
  let s = await state(db, ["CAR4413647", "CAR4351917"]);
  assert.equal(s.CAR4413647.address_group_key, s.CAR4351917.address_group_key, "the main key merges the two Canopy lots");

  assert.equal(await linkPass(db), 2);
  s = await state(db, ["26047020", "26045417", "CAR4413647", "CAR4351917"]);
  assert.equal(s.CAR4413647.address_group_key, s["26047020"].address_group_key);
  assert.equal(s.CAR4351917.address_group_key, s["26045417"].address_group_key);
  assert.notEqual(s["26047020"].address_group_key, s["26045417"].address_group_key);
  await assertOneWinnerPerGroup(db);
  const shown = Object.values(s).filter((r) => r.is_winner).length;
  assert.equal(shown, 2, "one winner per lot");
});

test("units, numberless lots, hidden addresses and missing facts never link", { skip: SKIP }, async () => {
  const db = await freshDb();
  const base = { list_price: 209900, lot_size_acres: 0.01 };
  // Condo units (125 Hawks Nest Lane, Highlands).
  await sync(db, row(CSAR, "26047034", { street_number: "125", street_name: "Hawks Nest Lane Unit 1 Sec C", property_sub_type: "Condominium,Residential", ...base, ...at(35.05, -83.19) }));
  await sync(db, row(CANOPY, "CAR4405230", { street_number: "125", street_name: "Hawks Nest", street_suffix: "Lane", property_sub_type: "Condominium", ...base, ...at(35.05, -83.19, 3) }));
  // Numberless lots on one road (placeholder street numbers).
  const lot = { property_type: "Land", property_sub_type: "Lot", list_price: 100000, lot_size_acres: 1.1 };
  await sync(db, row(CSAR, "26045260", { street_number: "00", street_name: "Barn View Lane", ...lot, ...at(35.5, -83.0) }));
  await sync(db, row(CANOPY, "CAR4343928", { street_number: "0", street_name: "Barn View", street_suffix: "Lane", ...lot, ...at(35.5, -83.0, 14) }));
  // Seller hid the address (Rule 7).
  const hid = { list_price: 300000, lot_size_acres: 2 };
  await sync(db, row(CSAR, "H1", { street_number: "9", street_name: "Hidden Rd", internet_address_display_yn: false, ...hid, ...at(35.6, -83.0) }));
  await sync(db, row(CANOPY, "H2", { street_number: "9", street_name: "Hidden", street_suffix: "Road Ext", ...hid, ...at(35.6, -83.0, 5) }));
  // No lot size; no price.
  await sync(db, row(CSAR, "S1", { street_number: "7", street_name: "Alpha Rd", list_price: 250000, ...at(35.7, -83.0) }));
  await sync(db, row(CANOPY, "S2", { street_number: "7", street_name: "Alpha Ext", list_price: 250000, ...at(35.7, -83.0, 5) }));
  await sync(db, row(CSAR, "P1", { street_number: "8", street_name: "Beta Rd", lot_size_acres: 1, ...at(35.8, -83.0) }));
  await sync(db, row(CANOPY, "P2", { street_number: "8", street_name: "Beta Ext", lot_size_acres: 1, ...at(35.8, -83.0, 5) }));
  // A lease.
  await sync(db, row(CSAR, "L1", { street_number: "6", street_name: "Gamma Rd", property_type: "Residential Lease", list_price: 1500, lot_size_acres: 0.5, ...at(35.9, -83.0) }));
  await sync(db, row(CANOPY, "L2", { street_number: "6", street_name: "Gamma Ext", property_type: "Residential Lease", list_price: 1500, lot_size_acres: 0.5, ...at(35.9, -83.0, 5) }));

  assert.equal(await linkPass(db), 0);
  assert.deepEqual(await verdicts(db), []);
});

test("number, price, lot size and distance must all agree; city and beds need not", { skip: SKIP }, async () => {
  const db = await freshDb();
  const p = { list_price: 410000, lot_size_acres: 1.7 };
  // Real twin, different city and 34 m apart (1464 Webster Road).
  await sync(db, row(CSAR, "26049053", { street_number: "1464", street_name: "Webster Road", city: "Webster", ...p, ...at(35.35, -83.21) }));
  await sync(db, row(CANOPY, "CAR4443364", { street_number: "1464", street_name: "Webster", street_suffix: "Road", city: "Sylva", ...p, ...at(35.35, -83.21, 30, 15) }));
  // Off by one: number, price, lot size, or 250 m away.
  const q = { list_price: 300000, lot_size_acres: 1.0 };
  const pairs = [
    [{ street_number: "10" }, { street_number: "12" }],
    [{}, { list_price: 300001 }],
    [{}, { lot_size_acres: 1.01 }],
    [{}, { far: 250 }],
  ];
  let i = 0;
  for (const [a, b] of pairs) {
    i++;
    const base = at(35.0 + i * 0.05, -82.5);
    const city = `Town ${i}`;
    await sync(db, row(CSAR, `X${i}`, { street_number: "10", street_name: "North Fork Rd", city, ...q, ...base, ...a }));
    await sync(db, row(CANOPY, `Y${i}`, { street_number: "10", street_name: "Fork", street_suffix: "Road", city, ...q,
      ...at(35.0 + i * 0.05, -82.5, b.far ?? 10), ...Object.fromEntries(Object.entries(b).filter(([k]) => k !== "far")) }));
  }
  assert.equal(await linkPass(db), 1);
  const s = await state(db, ["26049053", "CAR4443364"]);
  assert.equal(s.CAR4443364.address_group_key, s["26049053"].address_group_key);
  const { rows } = await db.query("SELECT listing_key FROM mls_dedup_links");
  assert.deepEqual(rows.map((r) => r.listing_key), ["CAR4443364"]);
});

test("a CSAR group that shows two offerings is left alone (135 Potato Branch Rd)", { skip: SKIP }, async () => {
  const db = await freshDb();
  const p = at(35.73, -82.75);
  const big = { list_price: 3000000, lot_size_acres: 41.33 };
  const small = { list_price: 1800000, lot_size_acres: 7.0 };
  await sync(db, row(CSAR, "26048334", { street_number: "135", street_name: "Potato Branch Rd", city: "Other", ...big, ...p }));
  await sync(db, row(CSAR, "26049064", { street_number: "135", street_name: "Potato Branch Rd", city: "Other", ...small, ...p }));
  await sync(db, row(CANOPY, "CAR4415427", { street_number: "135", street_name: "Potato Branch", street_suffix: "Road Ext", city: "Leicester", ...big, ...at(35.73, -82.75, 27) }));
  assert.equal(await linkPass(db), 0);
  const v = await verdicts(db);
  assert.deepEqual(v.map((r) => r.verdict), ["kept: CSAR group shows another price or lot size"]);
});

test("ambiguous pairings are left alone", { skip: SKIP }, async () => {
  const db = await freshDb();
  const p = { list_price: 250000, lot_size_acres: 2.0 };
  // One Canopy row near two CSAR rows with different keys.
  await sync(db, row(CSAR, "A1", { street_number: "20", street_name: "Laurel Ridge North", ...p, ...at(35.2, -83.0) }));
  await sync(db, row(CSAR, "A2", { street_number: "20", street_name: "N Laurel Ridge Rd", ...p, ...at(35.2, -83.0, 40) }));
  await sync(db, row(CANOPY, "B1", { street_number: "20", street_name: "Laurel", street_suffix: "Ridge", ...p, ...at(35.2, -83.0, 20) }));
  // One CSAR row near two Canopy rows with different keys.
  await sync(db, row(CSAR, "A3", { street_number: "21", street_name: "Elk Run", ...p, ...at(35.3, -83.0) }));
  await sync(db, row(CANOPY, "B2", { street_number: "21", street_name: "Elk Run", street_suffix: "Trail Ext", ...p, ...at(35.3, -83.0, 20) }));
  await sync(db, row(CANOPY, "B3", { street_number: "21", street_name: "Elk", street_suffix: "Run Pass", ...p, ...at(35.3, -83.0, 30) }));
  assert.equal(await linkPass(db), 0);
  const v = await verdicts(db);
  assert.deepEqual(new Set(v.map((r) => r.verdict)), new Set([
    "kept: Canopy row matches 2+ CSAR groups",
    "kept: CSAR group matched from 2+ Canopy groups",
  ]));
});

test("a CSAR group that already shows a Canopy row is left alone; a relist joins after the old row expires", { skip: SKIP }, async () => {
  const db = await freshDb();
  await sync(db, mossCsar());
  await sync(db, mossCanopy());
  await linkPass(db);
  // Canopy relists the same house under a new number while the old one is active.
  const relist = mossCanopy({ listing_key: "CAR999", listing_id: "CAR999", street_name: "Moss Creek", street_suffix: "Road Ext" });
  await sync(db, relist);
  assert.equal(await linkPass(db), 0);
  assert.deepEqual((await verdicts(db)).map((r) => r.verdict), ["kept: CSAR group already shows a Canopy row"]);
  // The old Canopy listing expires: the relist may join.
  await sync(db, mossCanopy({ standard_status: "Expired" }));
  assert.equal(await linkPass(db), 1);
  const s = await state(db, ["26049180", "CAR4447445", "CAR999"]);
  assert.equal(new Set(Object.values(s).map((r) => r.address_group_key)).size, 1);
  await assertOneWinnerPerGroup(db);
});

test("unlinking by hand restores both rows and stops the job relinking", { skip: SKIP }, async () => {
  const db = await freshDb();
  await sync(db, mossCsar());
  await sync(db, mossCanopy());
  await linkPass(db);
  const { rows } = await db.query("SELECT mls_dedup_unlink('CAR4447445', 'test') AS ok");
  assert.equal(rows[0].ok, true);
  let s = await state(db, ["26049180", "CAR4447445"]);
  assert.equal(s.CAR4447445.address_group_key, "32mosssylva");
  assert.ok(s["26049180"].is_winner && s.CAR4447445.is_winner);
  assert.equal(await linkPass(db), 0);
  assert.deepEqual((await verdicts(db)).map((r) => r.verdict), ["kept: unlinked by hand"]);
  await sync(db, mossCanopy());
  s = await state(db, ["CAR4447445"]);
  assert.equal(s.CAR4447445.address_group_key, "32mosssylva");
});

test("deleting the partner drops the link; the Canopy row stands alone again", { skip: SKIP }, async () => {
  const db = await freshDb();
  await sync(db, mossCsar());
  await sync(db, mossCanopy());
  await linkPass(db);
  await db.query("DELETE FROM mls_listings WHERE listing_key = '26049180'");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM mls_dedup_links")).rows[0].n, 0);
  let s = await state(db, ["CAR4447445"]);
  assert.equal(s.CAR4447445.is_winner, true, "still shown after the delete");
  await sync(db, mossCanopy());
  s = await state(db, ["CAR4447445"]);
  assert.equal(s.CAR4447445.address_group_key, "32mosssylva");
  await assertOneWinnerPerGroup(db);
});

test("when the partner's key changes, the linked row follows", { skip: SKIP }, async () => {
  const db = await freshDb();
  await sync(db, mossCsar());
  await sync(db, mossCanopy());
  await linkPass(db);
  // The CSAR agent fixes the street name.
  await sync(db, mossCsar({ street_name: "Moss Creek Road" }));
  let s = await state(db, ["26049180", "CAR4447445"]);
  assert.equal(s["26049180"].address_group_key, "32mosscreeksylva");
  await sync(db, mossCsar({ street_name: "Moss Creek Farm Rd" }));
  s = await state(db, ["26049180", "CAR4447445"]);
  assert.notEqual(s.CAR4447445.address_group_key, s["26049180"].address_group_key, "stale until a write or a pass");
  // Either the Canopy row's next sync or the next pass repairs it.
  await linkPass(db, "2100-01-01T00:00:00Z");
  s = await state(db, ["26049180", "CAR4447445"]);
  assert.equal(s.CAR4447445.address_group_key, s["26049180"].address_group_key);
  await assertOneWinnerPerGroup(db);
});

test("the hourly pass only looks at recently changed rows", { skip: SKIP }, async () => {
  const db = await freshDb();
  await sync(db, mossCsar({ modification_timestamp: "2026-12-01T00:00:00Z" }));
  await sync(db, mossCanopy({ modification_timestamp: "2026-12-01T00:00:00Z" }));
  assert.equal(await linkPass(db, "2026-12-22T00:00:00Z"), 0);
  await sync(db, mossCanopy({ modification_timestamp: "2026-12-22T09:00:00Z" }));
  assert.equal(await linkPass(db, "2026-12-22T00:00:00Z"), 1);
  await assertOneWinnerPerGroup(db);
});

test("the migration schedules both jobs and survives a re-run", { skip: SKIP }, async () => {
  const db = await freshDb();
  await sync(db, mossCsar());
  await sync(db, mossCanopy());
  await db.exec(FALLBACK);
  const { rows } = await db.query("SELECT jobname, schedule FROM cron.job ORDER BY 1");
  assert.deepEqual(rows, [
    { jobname: "mls-dedup-fallback-links-daily", schedule: "33 7 * * *" },
    { jobname: "mls-dedup-fallback-links-hourly", schedule: "33 0-6,8-23 * * *" },
  ]);
  const s = await state(db, ["26049180", "CAR4447445"]);
  assert.equal(s.CAR4447445.address_group_key, "32mosscreeksylva", "the re-run's first pass linked the pair");
});

// ── Lot ids written bare at the end of the street (20261222000080) ──

// 3355 Utah Mountain Rd, Unit 3-F, Waynesville: shown twice on 2026-12-22.
const UTAH = { lat: 35.566525072, lon: -82.986470359 };
const utahLand = { property_type: "Land", list_price: 49500, lot_size_acres: 2, lot_size_square_feet: 87120, city: "Waynesville" };
const utahCsar = (extra = {}) => row(CSAR, "26046949", {
  street_number: "3355", street_name: "Utah Mountain Rd 3-F", property_sub_type: "Residential,Land",
  ...utahLand, ...at(UTAH.lat, UTAH.lon), ...extra,
});
const utahCanopy = (extra = {}) => row(CANOPY, "CAR4368748", {
  street_number: "3355", street_name: "Utah Mountain", street_suffix: "Road", unit_number: "3-F",
  property_sub_type: "Lot", ...utahLand, latitude: 35.56689802, longitude: -82.98708812, ...extra,
});

test("mls_dedup_bare_lot_id reads a lot id only from the last word of an unmarked street", { skip: SKIP }, async () => {
  const db = await freshDb();
  const cases = [
    ["Utah Mountain Rd 3-F", "", "", "3f"],
    ["Meadow Brook Lane 1-D", "", "", "1d"],
    ["Ridge Point Cir. 5t", "", "", "5t"],
    ["Holly Springs Golf Village B3", "", "", "b3"],
    ["Lake View Trail  1-3", "", "", "13"],
    ["Pine Rd 07", "", "", "7"],
    ["Hwy 441/23", "", "", "23"],
    ["Utah Mountain", "Rd 3-F", "", "3f"],
    // Canopy keeps it in unit_number, or the street says Lot / # itself: mls_dedup_lot_id's job.
    ["Utah Mountain", "Road", "3-F", ""],
    ["Timber Leaf Dr #9", "", "", ""],
    ["Hyde Town Road Lot 11", "", "", ""],
    // Not an id at the end, or nothing before it.
    ["Moss Creek Rd", "", "", ""],
    ["Utah Mountain", "Road", "", ""],
    ["Brush Creek Rd (93acres)", "", "", ""],
    ["Mountain Brook-441s", "", "", ""],
    ["Sunset Mountain Estates Ph1", "", "", ""],
    ["441", "", "", ""],
    ["", "", "", ""],
    [null, null, null, ""],
  ];
  for (const [name, suffix, unit, want] of cases) {
    const { rows } = await db.query("SELECT mls_dedup_bare_lot_id($1, $2, $3) AS id", [name, suffix, unit]);
    assert.equal(rows[0].id, want, JSON.stringify([name, suffix, unit]));
  }
});

test("3355 Utah Mountain: a bare 3-F in the CSAR street matches Canopy unit 3-F", { skip: SKIP }, async () => {
  // Without 20261222000080 the pair is not even a candidate: lot ids '' vs '3f'.
  const old = await freshDb({ bare: false });
  await sync(old, utahCsar());
  await sync(old, utahCanopy());
  assert.equal(await linkPass(old), 0);
  assert.deepEqual(await verdicts(old), []);

  const db = await freshDb();
  await sync(db, utahCsar());
  await sync(db, utahCanopy());
  let s = await state(db, ["26046949", "CAR4368748"]);
  assert.equal(s["26046949"].address_group_key, "3355utahmountainroad3fwaynesville");
  assert.equal(s.CAR4368748.address_group_key, "3355utahmountainwaynesville");
  assert.ok(s["26046949"].is_winner && s.CAR4368748.is_winner, "both win before the pass");

  assert.equal(await linkPass(db), 1);
  s = await state(db, ["26046949", "CAR4368748"]);
  assert.equal(s.CAR4368748.address_group_key, "3355utahmountainroad3fwaynesville");
  assert.equal([s["26046949"].is_winner, s.CAR4368748.is_winner].filter(Boolean).length, 1);
  await assertOneWinnerPerGroup(db);

  // Both syncs write their street keys again; the link holds. A second pass is a no-op.
  await sync(db, utahCanopy({ quality_score: 160 }));
  await sync(db, utahCsar());
  s = await state(db, ["26046949", "CAR4368748"]);
  assert.equal(s.CAR4368748.address_group_key, s["26046949"].address_group_key);
  assert.equal(await linkPass(db), 0);
  assert.deepEqual(await verdicts(db), []);
  await assertOneWinnerPerGroup(db);
});

test("the hourly pass finds the bare-id pair from either side", { skip: SKIP }, async () => {
  for (const changed of ["csar", "canopy"]) {
    const db = await freshDb();
    const old = { modification_timestamp: "2026-12-01T00:00:00Z" };
    const now = { modification_timestamp: "2026-12-22T09:00:00Z" };
    await sync(db, utahCsar(changed === "csar" ? now : old));
    await sync(db, utahCanopy(changed === "canopy" ? now : old));
    assert.equal(await linkPass(db, "2026-12-22T00:00:00Z"), 1, changed);
    await assertOneWinnerPerGroup(db);
  }
});

test("bare ids must agree: lots 3-F and 3-G of one development each join their own CSAR lot", { skip: SKIP }, async () => {
  const db = await freshDb();
  const p = at(UTAH.lat, UTAH.lon);
  await sync(db, utahCsar({ ...p }));
  await sync(db, utahCsar({ listing_key: "C3G", listing_id: "C3G", street_name: "Utah Mountain Rd 3-G", ...at(UTAH.lat, UTAH.lon, 60) }));
  await sync(db, utahCanopy({ ...at(UTAH.lat, UTAH.lon, 10) }));
  await sync(db, utahCanopy({ listing_key: "N3G", listing_id: "N3G", unit_number: "3-G", ...at(UTAH.lat, UTAH.lon, 70) }));
  let s = await state(db, ["CAR4368748", "N3G"]);
  assert.equal(s.CAR4368748.address_group_key, s.N3G.address_group_key, "the main key merges the two Canopy lots");

  assert.equal(await linkPass(db), 2);
  s = await state(db, ["26046949", "C3G", "CAR4368748", "N3G"]);
  assert.equal(s.CAR4368748.address_group_key, s["26046949"].address_group_key);
  assert.equal(s.N3G.address_group_key, s.C3G.address_group_key);
  assert.notEqual(s["26046949"].address_group_key, s.C3G.address_group_key);
  assert.equal(Object.values(s).filter((r) => r.is_winner).length, 2, "one winner per lot");
  await assertOneWinnerPerGroup(db);
});

test("a bare id never pairs with a different unit, price or lot size", { skip: SKIP }, async () => {
  const db = await freshDb();
  const cases = [
    { unit_number: "3-G" },
    { unit_number: "3" },
    { list_price: 49900 },
    { lot_size_acres: 2.01, lot_size_square_feet: null },
  ];
  let i = 0;
  for (const c of cases) {
    i++;
    const lat = UTAH.lat + i * 0.05;
    await sync(db, utahCsar({ listing_key: `C${i}`, listing_id: `C${i}`, city: `Town ${i}`, ...at(lat, UTAH.lon) }));
    await sync(db, utahCanopy({ listing_key: `N${i}`, listing_id: `N${i}`, city: `Town ${i}`, ...at(lat, UTAH.lon, 20), ...c }));
  }
  assert.equal(await linkPass(db), 0);
  assert.deepEqual(await verdicts(db), []);
});

test("a highway number read as a bare id blocks no existing match (1409 Us Hwy 441)", { skip: SKIP }, async () => {
  for (const bare of [false, true]) {
    const db = await freshDb({ bare });
    const p = { list_price: 875000, lot_size_acres: 24.57, property_type: "Land", city: "Franklin" };
    await sync(db, row(CSAR, "H441", { street_number: "1409", street_name: "N Us Hwy 441", property_sub_type: "Land,Commercial", ...p, ...at(35.2, -83.38) }));
    await sync(db, row(CANOPY, "N441", { street_number: "1409", street_name: "US 441", street_suffix: "Highway", property_sub_type: "Acreage", ...p, ...at(35.2, -83.38, 16) }));
    const s0 = await state(db, ["H441", "N441"]);
    assert.notEqual(s0.H441.address_group_key, s0.N441.address_group_key);
    assert.equal(await linkPass(db), 1, `bare=${bare}`);
    const s = await state(db, ["H441", "N441"]);
    assert.equal(s.N441.address_group_key, s.H441.address_group_key);
  }
});

test("a Canopy row with no unit near two bare-id CSAR lots stays ambiguous", { skip: SKIP }, async () => {
  const db = await freshDb();
  await sync(db, utahCsar());
  await sync(db, utahCsar({ listing_key: "C3G", listing_id: "C3G", street_name: "Utah Mountain Rd 3-G", ...at(UTAH.lat, UTAH.lon, 60) }));
  await sync(db, utahCanopy({ unit_number: "" }));
  assert.equal(await linkPass(db), 0);
  assert.deepEqual(new Set((await verdicts(db)).map((r) => r.verdict)), new Set(["kept: Canopy row matches 2+ CSAR groups"]));
});

test("the match helper is not inlined, so each signature is computed once per pair", { skip: SKIP }, async () => {
  // Inlined, the failing comparison would recompute both signatures (the
  // expensive part of a sweep) up to three more times. Postgres keeps a SQL
  // function call when an argument is used more than once and is costly.
  const db = await freshDb();
  const sig = (t) => `mls_dedup_fallback_signature(${t}.address_group_key, ${t}.street_number, ${t}.street_name, ${t}.street_suffix, ${t}.unit_number, ${t}.list_price, ${t}.lot_size_acres, ${t}.lot_size_square_feet, ${t}.property_type, ${t}.property_sub_type, ${t}.internet_address_display_yn)`;
  const { rows } = await db.query(`EXPLAIN VERBOSE SELECT 1 FROM mls_listings s JOIN mls_listings p ON p.list_price = s.list_price
    WHERE mls_dedup_fallback_signatures_match(${sig("p")}, p.street_name, p.street_suffix, p.unit_number,
                                               ${sig("s")}, s.street_name, s.street_suffix, s.unit_number)`);
  const plan = rows.map((r) => r["QUERY PLAN"]).join("\n");
  assert.match(plan, /mls_dedup_fallback_signatures_match\(/);
});

test("the bare-lot-id migration survives a re-run", { skip: SKIP }, async () => {
  const db = await freshDb();
  await sync(db, utahCsar());
  await sync(db, utahCanopy());
  await db.exec(BARE);
  await db.exec(BARE);
  const s = await state(db, ["26046949", "CAR4368748"]);
  assert.equal(s.CAR4368748.address_group_key, "3355utahmountainroad3fwaynesville", "its first pass linked the pair");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM mls_dedup_links")).rows[0].n, 1);
});
