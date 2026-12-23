// Winner election prefers saved photos
// (supabase/migrations/20261222000070_winner_prefers_saved_photos.sql).
// Among the rows a dedup group shows, a twin whose photos are already on R2
// (mls_media.local_url non-empty) beats a twin with fewer, but only after
// lease, quality_score, and agreement with the old order's price and status.
// The first block checks the migration text. The second runs the dedup
// migrations in PGlite (Postgres compiled to WebAssembly). PGlite is not a
// project dependency; those tests skip unless it can be imported:
//     npm i --no-save @electric-sql/pglite && node --test test/dedup-winner-photos.test.mjs
// or point PGLITE_MODULE at an install elsewhere (a file:// URL to its
// dist/index.js). Listing ids and photo counts in the named cases come from
// production (2026-12-22); other rows are made up.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const IDENTITY = read("supabase/migrations/20261222000001_dedup_unit_and_lot_identity.sql");
const FALLBACK = read("supabase/migrations/20261222000060_dedup_fallback_twin_links.sql");
const PHOTOS = read("supabase/migrations/20261222000070_winner_prefers_saved_photos.sql");
const strip = (sql) => sql.replace(/--.*$/gm, "");
const norm = (s) => s.replace(/\s+/g, " ").trim();
const CODE = strip(PHOTOS);

// The body of mls_recalc_winner (between AS $$ and $$;).
function recalcBody(sql) {
  const start = sql.indexOf("CREATE OR REPLACE FUNCTION mls_recalc_winner(grp text)");
  assert.ok(start >= 0, "mls_recalc_winner is defined");
  const open = sql.indexOf("AS $$", start) + "AS $$".length;
  return sql.slice(open, sql.indexOf("$$;", open));
}

// ── Migration text ──
test("redefines mls_recalc_winner with the same signature, and nothing else", () => {
  assert.match(CODE, /CREATE OR REPLACE FUNCTION mls_recalc_winner\(grp text\)\s+RETURNS void\s+LANGUAGE plpgsql\s+AS \$\$/);
  assert.equal((CODE.match(/CREATE (OR REPLACE )?FUNCTION/g) ?? []).length, 1, "one function");
  assert.doesNotMatch(CODE, /SECURITY DEFINER/i);
  assert.doesNotMatch(CODE, /\b(GRANT|REVOKE)\b/i);
  // The triggers stay as 20261222000001 left them.
  assert.doesNotMatch(CODE, /\bTRIGGER\b/i);
  assert.doesNotMatch(CODE, /LOCK TABLE/i);
});

test("the shown tier's new order: lease, quality, agrees, saved photos (2+ rows only), old tiebreaks", () => {
  const body = norm(strip(recalcBody(PHOTOS)));
  assert.ok(body.startsWith("DECLARE new_winner_key text; BEGIN IF grp IS NULL OR grp = '' THEN RETURN; END IF;"), body.slice(0, 120));
  assert.ok(body.includes(
    "WHERE address_group_key = grp AND mlg_can_view = true AND standard_status IN ('Active', 'Pending', 'Active Under Contract')"));
  assert.ok(body.includes(
    "(s.list_price IS NOT DISTINCT FROM first_value(s.list_price) OVER bucket AND s.standard_status = first_value(s.standard_status) OVER bucket) AS agrees"));
  assert.ok(body.includes(
    "WINDOW bucket AS (PARTITION BY s.is_lease, s.quality_score ORDER BY s.modification_timestamp DESC NULLS LAST, s.media_count DESC, s.listing_key ASC)"));
  assert.ok(body.includes(
    "ORDER BY c.is_lease ASC, c.quality_score DESC, c.agrees DESC, " +
    "CASE WHEN c.n_shown > 1 THEN (SELECT count(*) FROM mls_media m WHERE m.listing_key = c.listing_key AND m.local_url <> '') END DESC NULLS LAST, " +
    "c.modification_timestamp DESC NULLS LAST, c.media_count DESC, c.listing_key ASC LIMIT 1;"));
  assert.ok(body.includes("count(*) OVER () AS n_shown"));
});

test("the fallback tier, demotion and promotion are unchanged from 20261222000001", () => {
  const tail = (sql) => {
    const body = recalcBody(sql);
    return norm(strip(body.slice(body.indexOf("IF new_winner_key IS NULL THEN"))));
  };
  const before = tail(IDENTITY);
  assert.ok(before.includes("ORDER BY coalesce(property_type IN ('Residential Lease', 'Commercial Lease'), false) ASC, quality_score DESC, modification_timestamp DESC NULLS LAST, media_count DESC, listing_key ASC LIMIT 1;"));
  assert.ok(before.includes("'lost_winner'"));
  assert.equal(tail(PHOTOS), before);
});

test("sets and resets its timeouts", () => {
  assert.match(CODE, /^SET lock_timeout = '30s';\s*SET statement_timeout = '10min';/m);
  assert.match(CODE, /RESET statement_timeout;\s*RESET lock_timeout;\s*$/);
  assert.ok(CODE.indexOf("SET lock_timeout") < CODE.indexOf("CREATE OR REPLACE FUNCTION"));
});

test("ends with a recalc pass over groups that show 2+ rows", () => {
  const pass = CODE.slice(CODE.lastIndexOf("DO $do$"));
  assert.match(pass, /WHERE address_group_key <> ''\s+AND mlg_can_view = true\s+AND standard_status IN \('Active', 'Pending', 'Active Under Contract'\)\s+GROUP BY address_group_key\s+HAVING count\(\*\) > 1/);
  assert.match(pass, /PERFORM mls_recalc_winner\(v_groups\[i\]\);/);
  assert.match(pass, /RAISE NOTICE 'winner prefers saved photos: recalculated % groups, % winners changed', n_groups, n_changed;/);
  assert.ok(CODE.lastIndexOf("DO $do$") > CODE.indexOf("CREATE OR REPLACE FUNCTION mls_recalc_winner"));
});

// ── Behaviour in Postgres (PGlite) ──
let PGlite = null;
try {
  ({ PGlite } = await import(process.env.PGLITE_MODULE ?? "@electric-sql/pglite"));
} catch {
  PGlite = null;
}
const SKIP = PGlite ? false : "PGlite not installed (npm i --no-save @electric-sql/pglite)";

// Same cut-down schema as test/dedup-fallback.test.mjs.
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
  CREATE INDEX idx_mls_media_listing_key ON mls_media (listing_key);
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

// photos: false stops before this migration (the order production has today).
async function freshDb({ photos = true } = {}) {
  const db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(IDENTITY);
  await db.exec(FALLBACK);
  if (photos) await db.exec(PHOTOS);
  return db;
}

// All rows of one test share a street address (one group) unless they set
// street_number.
const row = (sys, id, extra) => ({
  listing_key: id, listing_id: id, originating_system_name: sys,
  street_number: "1124", street_name: "Skyland", street_suffix: "Drive", unit_number: "", city: "Sylva",
  list_price: 300000, lot_size_acres: 1.0, lot_size_square_feet: null, latitude: null, longitude: null,
  property_type: "Residential", property_sub_type: "Single Family Residence",
  standard_status: "Active", mlg_can_view: true, quality_score: 155, media_count: 30,
  modification_timestamp: "2026-12-22T12:00:00Z", internet_address_display_yn: true,
  ...extra,
});

// Writes a row the way mls-sync / navica-sync do: the street key computed
// from the row, then a PostgREST-style upsert whose DO UPDATE SET lists
// every payload column (so the recalc trigger fires on every write).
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

// `total` photo rows for a listing, the first `copied` of them saved on R2.
async function saved(db, listingKey, copied, total = copied) {
  await db.query(
    `INSERT INTO mls_media (listing_key, local_url)
     SELECT $1::text, CASE WHEN g <= $2::int THEN 'https://photos.example/' || $1::text || '/' || g || '.jpg' ELSE '' END
       FROM generate_series(1, $3::int) g`,
    [listingKey, copied, total],
  );
}

async function winners(db, ids) {
  const { rows } = await db.query(
    "SELECT listing_id FROM mls_listings WHERE listing_id = ANY($1) AND is_winner ORDER BY listing_id",
    [ids],
  );
  return rows.map((r) => r.listing_id);
}

async function queued(db) {
  const { rows } = await db.query("SELECT listing_key, reason FROM mls_media_cleanup_queue ORDER BY 1");
  return rows;
}

async function assertOneWinnerPerGroup(db) {
  const { rows } = await db.query(
    `SELECT address_group_key, count(*) FILTER (WHERE is_winner) AS w FROM mls_listings
      WHERE coalesce(address_group_key, '') <> '' GROUP BY 1 HAVING count(*) FILTER (WHERE is_winner) <> 1`,
  );
  assert.deepEqual(rows, []);
}

// Verification query n from the migration header, as written there.
function headerQuery(n) {
  const lines = PHOTOS.split(/\r?\n/);
  const i = lines.findIndex((l) => l.startsWith(`-- ${n}. `));
  assert.ok(i >= 0, `verification query ${n} is in the header`);
  const out = [];
  for (let j = i + 1; j < lines.length && /^-- {6}/.test(lines[j]); j++) {
    out.push(lines[j].slice(2));
    if (lines[j].trimEnd().endsWith(";")) break;
  }
  assert.ok(out.length && out.at(-1).trimEnd().endsWith(";"), `verification query ${n} ends with ;`);
  return out.join("\n");
}

async function assertVerificationQueriesZero(db) {
  for (const n of [1, 2, 3, 4, 5]) {
    const { rows } = await db.query(headerQuery(n));
    assert.equal(Number(Object.values(rows[0])[0]), 0, `verification query ${n}`);
  }
}

// CAR4414613 (8 of 48 saved) beat 26048401 (76 of 76) on 2026-12-22.
const newerFew = (extra = {}) => row(CANOPY, "CAR4414613", { media_count: 48, modification_timestamp: "2026-12-22T10:00:00Z", ...extra });
const olderMany = (extra = {}) => row(CSAR, "26048401", { media_count: 76, modification_timestamp: "2026-12-20T15:00:00Z", ...extra });

test("same price, status and quality: the older twin with more saved photos wins; the loser is queued", { skip: SKIP }, async () => {
  for (const photos of [false, true]) {
    const db = await freshDb({ photos });
    await saved(db, "CAR4414613", 8, 48);
    await saved(db, "26048401", 76);
    await sync(db, newerFew());
    assert.deepEqual(await winners(db, ["CAR4414613"]), ["CAR4414613"], "a group of one elects its row");
    await sync(db, olderMany());
    if (!photos) {
      // The order production has today: recency decides.
      assert.deepEqual(await winners(db, ["CAR4414613", "26048401"]), ["CAR4414613"]);
      continue;
    }
    assert.deepEqual(await winners(db, ["CAR4414613", "26048401"]), ["26048401"]);
    assert.deepEqual(await queued(db), [{ listing_key: "CAR4414613", reason: "lost_winner" }]);
    await assertOneWinnerPerGroup(db);
  }
});

test("1124 Skyland: a different price, same quality: the fresher row wins with 0 saved against 30", { skip: SKIP }, async () => {
  const db = await freshDb();
  await saved(db, "26030001", 30, 32);
  await sync(db, row(CSAR, "26030001", { list_price: 239000, media_count: 32, modification_timestamp: "2026-05-18T00:00:00Z" }));
  await sync(db, row(CANOPY, "CAR4300001", { list_price: 229000, media_count: 31, modification_timestamp: "2026-05-20T00:00:00Z" }));
  assert.deepEqual(await winners(db, ["26030001", "CAR4300001"]), ["CAR4300001"]);
  assert.deepEqual(await queued(db), [{ listing_key: "26030001", reason: "lost_winner" }]);
  // The stale row's next sync does not win it back.
  await sync(db, row(CSAR, "26030001", { list_price: 239000, media_count: 32, modification_timestamp: "2026-05-18T00:00:00Z" }));
  assert.deepEqual(await winners(db, ["26030001", "CAR4300001"]), ["CAR4300001"]);
});

test("a different status, same price: the fresher row wins (Pending vs Active Under Contract)", { skip: SKIP }, async () => {
  const db = await freshDb();
  await saved(db, "S-AUC", 20);
  await sync(db, row(CSAR, "S-AUC", { standard_status: "Active Under Contract", modification_timestamp: "2026-12-19T00:00:00Z" }));
  await sync(db, row(CANOPY, "N-PEND", { standard_status: "Pending", modification_timestamp: "2026-12-21T00:00:00Z" }));
  assert.deepEqual(await winners(db, ["S-AUC", "N-PEND"]), ["N-PEND"]);
});

test("a higher quality_score wins with 0 saved against 20", { skip: SKIP }, async () => {
  const db = await freshDb();
  await saved(db, "LOWQ", 20);
  await sync(db, row(CSAR, "LOWQ", { quality_score: 150, modification_timestamp: "2026-12-22T00:00:00Z" }));
  await sync(db, row(CANOPY, "HIGHQ", { quality_score: 155, modification_timestamp: "2026-12-10T00:00:00Z" }));
  assert.deepEqual(await winners(db, ["LOWQ", "HIGHQ"]), ["HIGHQ"]);
});

test("a lease ranks last even with every photo saved, fresher and higher quality", { skip: SKIP }, async () => {
  const db = await freshDb();
  await saved(db, "LEASE", 30);
  await sync(db, row(CANOPY, "LEASE", { property_type: "Residential Lease", list_price: 2000, quality_score: 160, modification_timestamp: "2026-12-22T00:00:00Z" }));
  await sync(db, row(CSAR, "SALE", { quality_score: 150, modification_timestamp: "2026-12-01T00:00:00Z" }));
  assert.deepEqual(await winners(db, ["LEASE", "SALE"]), ["SALE"]);
});

test("a row the site cannot show never beats a shown row, whatever its saved photos", { skip: SKIP }, async () => {
  const db = await freshDb();
  await saved(db, "NOVIEW", 40);
  await saved(db, "CLOSED", 50);
  await sync(db, row(CANOPY, "NOVIEW", { mlg_can_view: false, quality_score: 160, modification_timestamp: "2026-12-22T00:00:00Z" }));
  await sync(db, row(CANOPY, "CLOSED", { standard_status: "Closed", quality_score: 160, modification_timestamp: "2026-12-22T00:00:00Z" }));
  await sync(db, row(CSAR, "SHOWN", { modification_timestamp: "2026-12-01T00:00:00Z" }));
  assert.deepEqual(await winners(db, ["NOVIEW", "CLOSED", "SHOWN"]), ["SHOWN"]);
  await assertOneWinnerPerGroup(db);
});

test("fallback tier (nothing shown): the old order, saved photos ignored", { skip: SKIP }, async () => {
  for (const photos of [false, true]) {
    const db = await freshDb({ photos });
    await saved(db, "OLD-CLOSED", 50);
    await sync(db, row(CSAR, "OLD-CLOSED", { standard_status: "Closed", modification_timestamp: "2026-11-01T00:00:00Z" }));
    await sync(db, row(CANOPY, "NEW-EXPIRED", { standard_status: "Expired", modification_timestamp: "2026-12-01T00:00:00Z" }));
    // Same timestamp: media_count, then listing_key, as before.
    await saved(db, "B-FEWER", 10);
    const t = "2026-12-05T00:00:00Z";
    await sync(db, row(CSAR, "B-FEWER", { street_number: "9", standard_status: "Withdrawn", media_count: 10, modification_timestamp: t }));
    await sync(db, row(CANOPY, "C-MORE", { street_number: "9", standard_status: "Withdrawn", media_count: 40, modification_timestamp: t }));
    await sync(db, row(CANOPY, "A-MORE", { street_number: "9", standard_status: "Withdrawn", media_count: 40, modification_timestamp: t }));
    assert.deepEqual(await winners(db, ["OLD-CLOSED", "NEW-EXPIRED", "B-FEWER", "C-MORE", "A-MORE"]), ["A-MORE", "NEW-EXPIRED"], `photos=${photos}`);
  }
});

test("equal saved photos: recency, then media_count, then listing_key decide", { skip: SKIP }, async () => {
  const db = await freshDb();
  const t = "2026-12-21T00:00:00Z";
  // Recency.
  for (const k of ["R-OLD", "R-NEW"]) await saved(db, k, 10);
  await sync(db, row(CSAR, "R-OLD", { street_number: "1", modification_timestamp: "2026-12-20T00:00:00Z" }));
  await sync(db, row(CANOPY, "R-NEW", { street_number: "1", modification_timestamp: t }));
  // Same timestamp: media_count.
  for (const k of ["M-FEW", "M-MANY"]) await saved(db, k, 10);
  await sync(db, row(CSAR, "M-FEW", { street_number: "2", media_count: 20, modification_timestamp: t }));
  await sync(db, row(CANOPY, "M-MANY", { street_number: "2", media_count: 40, modification_timestamp: t }));
  // Same timestamp and media_count: listing_key.
  for (const k of ["K-B", "K-A"]) await saved(db, k, 10);
  await sync(db, row(CSAR, "K-B", { street_number: "3", modification_timestamp: t }));
  await sync(db, row(CANOPY, "K-A", { street_number: "3", modification_timestamp: t }));
  assert.deepEqual(await winners(db, ["R-OLD", "R-NEW", "M-FEW", "M-MANY", "K-B", "K-A"]), ["K-A", "M-MANY", "R-NEW"]);
  await assertOneWinnerPerGroup(db);
});

test("equal timestamps, different prices: the row the old order picks keeps its price", { skip: SKIP }, async () => {
  // The old order breaks the timestamp tie on media_count, so the price
  // shown is K2's. K1 has more saved photos and the lower listing_key, so
  // a guard that ignored media_count would hand the group K1's price.
  const db = await freshDb();
  const t = "2026-12-21T00:00:00Z";
  await saved(db, "K1", 25);
  await sync(db, row(CSAR, "K1", { list_price: 310000, media_count: 20, modification_timestamp: t }));
  await sync(db, row(CANOPY, "K2", { list_price: 300000, media_count: 30, modification_timestamp: t }));
  assert.deepEqual(await winners(db, ["K1", "K2"]), ["K2"]);
});

test("a group of one never reads mls_media; a group of two does", { skip: SKIP }, async () => {
  const db = await freshDb();
  await saved(db, "ONE", 10);
  await saved(db, "TWO-A", 10);
  await saved(db, "TWO-B", 5);
  await saved(db, "HIDDEN-TWIN", 30);
  // Count every row the recalc reads from mls_media.
  await db.exec(`
    ALTER TABLE mls_media RENAME TO mls_media_rows;
    CREATE SEQUENCE mls_media_reads;
    CREATE FUNCTION mls_media_read() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $f$
    BEGIN PERFORM nextval('mls_media_reads'); RETURN true; END $f$;
    CREATE VIEW mls_media AS SELECT * FROM mls_media_rows WHERE mls_media_read();
  `);
  const reads = async () => {
    const { rows } = await db.query("SELECT last_value, is_called FROM mls_media_reads");
    return rows[0].is_called ? Number(rows[0].last_value) : 0;
  };
  await sync(db, row(CSAR, "ONE", { street_number: "1" }));
  await sync(db, row(CSAR, "ONE", { street_number: "1", media_count: 31 }));
  // One shown row plus a twin the site cannot show: still nothing to choose.
  await sync(db, row(CANOPY, "HIDDEN-TWIN", { street_number: "1", mlg_can_view: false }));
  assert.deepEqual(await winners(db, ["ONE", "HIDDEN-TWIN"]), ["ONE"]);
  assert.equal(await reads(), 0, "no mls_media read for a group that shows one row");

  await sync(db, row(CSAR, "TWO-A", { street_number: "2", modification_timestamp: "2026-12-20T00:00:00Z" }));
  assert.equal(await reads(), 0);
  await sync(db, row(CANOPY, "TWO-B", { street_number: "2", modification_timestamp: "2026-12-21T00:00:00Z" }));
  assert.ok((await reads()) > 0, "the probe sees the read for a group that shows two rows");
  assert.deepEqual(await winners(db, ["TWO-A", "TWO-B"]), ["TWO-A"]);
});

test("sale and lease in one group: the guard compares sale rows only with sale rows", { skip: SKIP }, async () => {
  const db = await freshDb();
  // The lease is the freshest row of the group and has every photo saved.
  const lease = (num, price) => row(CANOPY, `L${num}`, { street_number: num, property_type: "Residential Lease", list_price: price, modification_timestamp: "2026-12-22T00:00:00Z" });
  // Group 1: the older sale twin has the same price and more saved photos: it wins.
  await saved(db, "L1", 30);
  await saved(db, "S1-OLD", 15);
  await sync(db, lease("1", 2000));
  await sync(db, row(CSAR, "S1-NEW", { street_number: "1", list_price: 400000, modification_timestamp: "2026-12-21T00:00:00Z" }));
  await sync(db, row(CANOPY, "S1-OLD", { street_number: "1", list_price: 400000, modification_timestamp: "2026-12-19T00:00:00Z" }));
  assert.deepEqual(await winners(db, ["L1", "S1-NEW", "S1-OLD"]), ["S1-OLD"]);
  // Group 2 (prices made up to prove the point): the older sale twin has a
  // stale price that happens to equal the lease's. Measured against the
  // lease it would "agree"; measured against the fresher sale row it does
  // not, so the fresher sale row wins.
  await saved(db, "L2", 30);
  await saved(db, "S2-OLD", 15);
  await sync(db, lease("2", 395000));
  await sync(db, row(CSAR, "S2-NEW", { street_number: "2", list_price: 389000, modification_timestamp: "2026-12-21T00:00:00Z" }));
  await sync(db, row(CANOPY, "S2-OLD", { street_number: "2", list_price: 395000, modification_timestamp: "2026-12-19T00:00:00Z" }));
  assert.deepEqual(await winners(db, ["L2", "S2-NEW", "S2-OLD"]), ["S2-NEW"]);
  await assertOneWinnerPerGroup(db);
});

// The migration's own recalc pass, on a database that has today's order.
async function seedBeforeMigration() {
  const db = await freshDb({ photos: false });
  // Flips: same price, the older twin has more saved photos.
  await saved(db, "CAR4414613", 8, 48);
  await saved(db, "26048401", 76);
  await sync(db, newerFew());
  await sync(db, olderMany());
  // Stays: a different price (the fresher row's price is the one shown).
  await saved(db, "26030001", 30);
  await sync(db, row(CANOPY, "CAR4300001", { street_number: "7", list_price: 229000, modification_timestamp: "2026-12-20T00:00:00Z" }));
  await sync(db, row(CSAR, "26030001", { street_number: "7", list_price: 239000, modification_timestamp: "2026-12-18T00:00:00Z" }));
  // Not recalculated: one row, and one shown row next to a closed twin.
  await sync(db, row(CSAR, "ALONE", { street_number: "8" }));
  await saved(db, "CLOSED-TWIN", 40);
  await sync(db, row(CSAR, "SHOWN-ONE", { street_number: "9" }));
  await sync(db, row(CANOPY, "CLOSED-TWIN", { street_number: "9", standard_status: "Closed" }));
  // Each row was written in an order where today's order never demotes, so
  // the cleanup queue starts empty.
  return db;
}

async function snapshot(db) {
  const listings = (await db.query("SELECT listing_key, address_group_key, is_winner FROM mls_listings ORDER BY 1")).rows;
  const queue = (await db.query("SELECT listing_key, reason, queued_at FROM mls_media_cleanup_queue ORDER BY 1")).rows;
  return { listings, queue };
}

test("the migration re-elects today's groups once; a second run changes nothing", { skip: SKIP }, async () => {
  const db = await seedBeforeMigration();
  assert.deepEqual(await winners(db, ["CAR4414613", "26048401"]), ["CAR4414613"], "today's order");
  assert.deepEqual(await queued(db), []);

  let notices = [];
  await db.exec(PHOTOS, { onNotice: (n) => notices.push(n.message) });
  assert.deepEqual(notices, ["winner prefers saved photos: recalculated 2 groups, 1 winners changed"]);
  assert.deepEqual(await winners(db, ["CAR4414613", "26048401"]), ["26048401"]);
  assert.deepEqual(await winners(db, ["26030001", "CAR4300001"]), ["CAR4300001"]);
  assert.deepEqual(await winners(db, ["ALONE", "CLOSED-TWIN", "SHOWN-ONE"]), ["ALONE", "SHOWN-ONE"]);
  assert.deepEqual(await queued(db), [{ listing_key: "CAR4414613", reason: "lost_winner" }]);
  await assertOneWinnerPerGroup(db);
  await assertVerificationQueriesZero(db);

  const before = await snapshot(db);
  notices = [];
  await db.exec(PHOTOS, { onNotice: (n) => notices.push(n.message) });
  assert.deepEqual(notices, ["winner prefers saved photos: recalculated 2 groups, 0 winners changed"]);
  assert.deepEqual(await snapshot(db), before);
});

test("after the migration, the loser's syncs do not flip the winner back", { skip: SKIP }, async () => {
  const db = await seedBeforeMigration();
  await db.exec(PHOTOS);
  assert.deepEqual(await winners(db, ["CAR4414613", "26048401"]), ["26048401"]);
  // The same values again, then a fresher write with more MLS photos.
  await sync(db, newerFew());
  assert.deepEqual(await winners(db, ["CAR4414613", "26048401"]), ["26048401"]);
  await sync(db, newerFew({ media_count: 50, modification_timestamp: "2026-12-23T08:00:00Z" }));
  assert.deepEqual(await winners(db, ["CAR4414613", "26048401"]), ["26048401"]);
  await sync(db, olderMany());
  assert.deepEqual(await winners(db, ["CAR4414613", "26048401"]), ["26048401"]);
  // A price change in the loser's feed is news: the fresher price wins.
  await sync(db, newerFew({ list_price: 289000, modification_timestamp: "2026-12-23T09:00:00Z" }));
  assert.deepEqual(await winners(db, ["CAR4414613", "26048401"]), ["CAR4414613"]);
  // The other feed catches up with the price: its saved photos win it back
  // (its copies are still there inside the 24 h grace).
  await sync(db, olderMany({ list_price: 289000, modification_timestamp: "2026-12-23T10:00:00Z" }));
  assert.deepEqual(await winners(db, ["CAR4414613", "26048401"]), ["26048401"]);
  await assertOneWinnerPerGroup(db);
});

// ── Random groups against a reference implementation ──
const SHOWN = new Set(["Active", "Pending", "Active Under Contract"]);
const isLease = (r) => (r.property_type === "Residential Lease" || r.property_type === "Commercial Lease" ? 1 : 0);
const ts = (r) => Date.parse(r.modification_timestamp);
const byKey = (a, b) => (a.listing_key < b.listing_key ? -1 : a.listing_key > b.listing_key ? 1 : 0);
const chain = (...cs) => (a, b) => {
  for (const c of cs) {
    const d = c(a, b);
    if (d) return d;
  }
  return 0;
};
const OLD_ORDER = chain((a, b) => isLease(a) - isLease(b), (a, b) => b.quality_score - a.quality_score,
  (a, b) => ts(b) - ts(a), (a, b) => b.media_count - a.media_count, byKey);

function expectedWinner(rows) {
  const shown = rows.filter((r) => r.mlg_can_view && SHOWN.has(r.standard_status));
  if (!shown.length) return [...rows].sort(OLD_ORDER)[0];
  const head = new Map();
  for (const r of [...shown].sort(OLD_ORDER)) {
    const b = `${isLease(r)}|${r.quality_score}`;
    if (!head.has(b)) head.set(b, r);
  }
  const agrees = (r) => {
    const f = head.get(`${isLease(r)}|${r.quality_score}`);
    return r.list_price === f.list_price && r.standard_status === f.standard_status ? 1 : 0;
  };
  return [...shown].sort(chain((a, b) => isLease(a) - isLease(b), (a, b) => b.quality_score - a.quality_score,
    (a, b) => agrees(b) - agrees(a), (a, b) => b.saved - a.saved,
    (a, b) => ts(b) - ts(a), (a, b) => b.media_count - a.media_count, byKey))[0];
}

function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("random groups: same price, status, lease and quality as today's order; only more saved photos change a winner", { skip: SKIP }, async () => {
  const r = rng(20261222);
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const groups = [];
  for (let g = 0; g < 300; g++) {
    const n = 2 + Math.floor(r() * 3);
    const rows = [];
    for (let i = 0; i < n; i++) {
      rows.push(row(pick([CSAR, CANOPY]), `P${String(g).padStart(3, "0")}${i}`, {
        street_number: String(100 + g),
        list_price: pick([300000, 300000, 310000]),
        standard_status: pick(["Active", "Active", "Active", "Pending", "Active Under Contract", "Closed", "Expired"]),
        mlg_can_view: r() < 0.85,
        quality_score: pick([150, 155, 155]),
        modification_timestamp: pick(["2026-12-20T00:00:00Z", "2026-12-21T00:00:00Z", "2026-12-22T00:00:00Z"]),
        media_count: pick([10, 20, 30]),
        property_type: r() < 0.12 ? "Residential Lease" : "Residential",
        saved: Math.floor(r() * 6),
      }));
    }
    groups.push(rows);
  }
  const db = await freshDb({ photos: false });
  for (const rows of groups) for (const x of rows) if (x.saved) await saved(db, x.listing_key, x.saved);
  for (const rows of groups) for (const x of rows) await sync(db, x);

  const winnerOf = async () => {
    const { rows } = await db.query("SELECT listing_key FROM mls_listings WHERE is_winner");
    return new Set(rows.map((x) => x.listing_key));
  };
  const before = await winnerOf();
  const oldWinner = (rows) => rows.find((x) => before.has(x.listing_key));
  // The database agrees with the reference for today's order.
  for (const rows of groups) {
    const shown = rows.filter((x) => x.mlg_can_view && SHOWN.has(x.standard_status));
    const want = [...(shown.length ? shown : rows)].sort(OLD_ORDER)[0];
    assert.equal(oldWinner(rows).listing_key, want.listing_key, "old order");
  }

  await db.exec(PHOTOS);
  const after = await winnerOf();
  let changed = 0;
  let guarded = 0;
  for (const rows of groups) {
    const was = oldWinner(rows);
    const now = rows.filter((x) => after.has(x.listing_key));
    assert.equal(now.length, 1, "one winner");
    const [w] = now;
    assert.equal(w.listing_key, expectedWinner(rows).listing_key, `group ${rows[0].street_number}`);
    assert.deepEqual(
      [isLease(w), w.quality_score, w.list_price, w.standard_status, w.mlg_can_view],
      [isLease(was), was.quality_score, was.list_price, was.standard_status, was.mlg_can_view],
      `group ${rows[0].street_number} shows what it showed before`,
    );
    if (w !== was) {
      changed++;
      assert.ok(w.saved > was.saved, "a winner changes only to a twin with more saved photos");
    }
    const shown = rows.filter((x) => x.mlg_can_view && SHOWN.has(x.standard_status));
    if (shown.some((x) => isLease(x) === isLease(w) && x.quality_score === w.quality_score && x.saved > w.saved)) guarded++;
  }
  // The fixed seed gives 14 and 34; the floors only make sure the data
  // still exercises both paths.
  assert.ok(changed >= 10, `winners changed: ${changed}`);
  assert.ok(guarded >= 10, `twins with more saved photos held off by the price/status guard: ${guarded}`);
  await assertVerificationQueriesZero(db);

  // A second run, and every row synced again unchanged, keep every winner.
  await db.exec(PHOTOS);
  assert.deepEqual(await winnerOf(), after);
  for (const rows of groups) for (const x of rows) await sync(db, x);
  assert.deepEqual(await winnerOf(), after);
});
