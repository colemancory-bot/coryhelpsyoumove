// Cross-MLS dedup fallback (supabase/migrations/20261222000060_dedup_fallback_twin_links.sql).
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
const CODE = FALLBACK.replace(/--.*$/gm, "");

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

async function freshDb() {
  const db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(IDENTITY);
  await db.exec(FALLBACK);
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
