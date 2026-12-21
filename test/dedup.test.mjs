// Cross-MLS dedup identity key (supabase/functions/_shared/dedup.ts).
// Every row below is a real public listing from 2026-12-21 (CSAR = Navica,
// CAN = Canopy / MLS Grid), cut down to the columns the key reads. The SQL
// copy, mls_address_group_key in
// supabase/migrations/20261222000001_dedup_unit_and_lot_identity.sql, was
// checked against this file's function on every public row; the last tests
// here keep the two copies' tables in step.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  computeAddressGroupKey, computeStreetKey, normalizeUnit,
  isPlaceholderStreetNumber, lotAcresTag, SUFFIX_ABBREVIATIONS,
} from "../supabase/functions/_shared/dedup.ts";

const MIGRATION = readFileSync(
  new URL("../supabase/migrations/20261222000001_dedup_unit_and_lot_identity.sql", import.meta.url),
  "utf8",
);

const row = (street_number, street_name, street_suffix, city, extra = {}) => ({
  street_number, street_name, street_suffix, city,
  unit_number: "", lot_size_acres: null, lot_size_square_feet: null,
  property_type: "Residential", property_sub_type: "Single Family Residence",
  ...extra,
});
const key = computeAddressGroupKey;

// ── Ordinary addresses keep their pre-2026-12 keys ──
test("ordinary street addresses keep the old key", () => {
  // Stored keys on production before this change.
  assert.equal(key(row("214", "Chin Tree Rd", "", "Sylva")), "214chintreesylva");
  assert.equal(key(row("2295", "Skyland Dr", "", "Sylva", { lot_size_acres: 1.13 })), "2295skylandsylva");
  assert.equal(key(row("527", "Saunders", "", "Franklin", { property_type: "Land", property_sub_type: "Land" })), "527saundersfranklin");
  assert.equal(computeStreetKey("1124", "Skyland", "", "Sylva"), "1124skylandsylva");
  assert.equal(computeStreetKey("", "", "", "Bryson City"), "brysoncity");
});

test("CSAR and Canopy twins still share a key", () => {
  // CSAR folds the suffix into street_name; Canopy splits it out.
  assert.equal(
    key(row("214", "Chin Tree Rd", "", "Sylva", { lot_size_acres: 2.55 })),
    key(row("214", "Chin Tree", "Road", "Sylva", { lot_size_acres: 2.55, lot_size_square_feet: 111077.99999999999 })),
  );
  // Canopy puts the LOT number in unit_number on land; CSAR leaves it empty.
  assert.equal(
    key(row("77", "Kako Ridge", "", "Sylva", { property_type: "Land", property_sub_type: "Land,Wooded Lot", lot_size_acres: 1.06 })),
    key(row("77", "Kako", "Ridge", "Sylva", { unit_number: "57", property_type: "Land", property_sub_type: "Lot", lot_size_acres: 1.06 })),
  );
  assert.equal(key(row("77", "Kako", "Ridge", "Sylva", { unit_number: "57", property_type: "Land", property_sub_type: "Lot" })), "77kakoridgesylva");
});

test("same-agent dual listings (Residential + Land copy) still merge", () => {
  const house = row("60", "White Oak", "Drive", "Leicester", { lot_size_acres: 0.58 });
  const land = row("60", "White Oak", "Drive", "Leicester", { lot_size_acres: 0.58, property_type: "Land", property_sub_type: "Lot" });
  assert.equal(key(house), "60whiteoakleicester");
  assert.equal(key(house), key(land));
  // CSAR Commercial + Residential copies of 1124 Skyland.
  assert.equal(
    key(row("1124", "Skyland", "", "Sylva", { property_type: "Commercial Sale", property_sub_type: "Commercial" })),
    key(row("1124", "Skyland", "", "Sylva")),
  );
});

// ── Units ──
test("Canopy condo units get their own key", () => {
  const condo = (unit) => row("7", "Patton", "Avenue", "Asheville", { unit_number: unit, property_sub_type: "Condominium" });
  assert.equal(key(condo("1807")), "7pattonasheville#1807");
  assert.notEqual(key(condo("1807")), key(condo("1103")));
  // Leases are units too (suites in one office building).
  assert.equal(
    key(row("82", "Patton", "Avenue", "Asheville", { unit_number: "635", property_type: "Commercial Lease", property_sub_type: "Office" })),
    "82pattonasheville#635",
  );
  // Townhouse sub-types count, in either MLS's spelling.
  assert.equal(key(row("12", "Elm", "Street", "Sylva", { unit_number: "B", property_sub_type: "Townhouse" })), "12elmsylva#b");
});

test("CSAR units written into street_name are pulled out", () => {
  const csarCondo = (n, name, city) => key(row(n, name, "", city, { property_sub_type: "Condominium,Residential" }));
  assert.equal(csarCondo("120", "White Oak Pointe Unit 5", "Whittier"), "120whiteoakpointewhittier#5");
  assert.equal(csarCondo("120", "White Oak Pointe #4", "Whittier"), "120whiteoakpointewhittier#4");
  assert.equal(csarCondo("50", "Pine Bluff #14", "Whittier"), "50pinebluffwhittier#14");
  assert.equal(csarCondo("45", "Mountain View Villas (Unit C)", "Franklin"), "45mountainviewvillasfranklin#c");
  assert.equal(
    key(row("70", "Summit Hill Dr  Unit #9", "", "Franklin", { property_sub_type: "Townhouse,Current Rental,Residential" })),
    "70summithillfranklin#9",
  );
  // A building without a unit keeps the plain street key.
  assert.equal(csarCondo("160", "White Oak Pointe", "Whittier"), "160whiteoakpointewhittier");
});

test("a condo listed in both MLSes merges (unit in street vs unit_number)", () => {
  const csar = row("96", "Bryson Village Loop Unit C1", "", "Bryson City", { property_sub_type: "Condominium,Residential" });
  const can = row("96", "Bryson Village", "Loop", "Bryson City", { unit_number: "C1", property_sub_type: "Condominium" });
  assert.equal(key(csar), "96brysonvillagebrysoncity#c1");
  assert.equal(key(csar), key(can));
  // Before this change they had different keys and both showed.
  assert.notEqual(computeStreetKey("96", "Bryson Village Loop Unit C1", "", "Bryson City"), computeStreetKey("96", "Bryson Village", "Loop", "Bryson City"));
});

test("a bare unit number on land or a house is ignored, but Unit/Suite words count", () => {
  // Canopy lot numbers in unit_number.
  assert.equal(key(row("272", "Kako", "Ridge", "Sylva", { unit_number: "64", property_type: "Land", property_sub_type: "Lot" })), "272kakoridgesylva");
  // "#9" on land is a lot number, so it stays part of the street.
  assert.equal(key(row("10", "Dix Creek #1", "", "Sylva", { property_type: "Land", property_sub_type: "Land" })), "10dixcreek1sylva");
  // An explicit unit word counts on any property type.
  assert.equal(key(row("5", "Doctors", "Park", "Asheville", { unit_number: "Suite 396", property_type: "Commercial Sale", property_sub_type: "Office" })), "5doctorsparkasheville#396");
});

test("lot numbers next to # are never read as units", () => {
  assert.equal(
    key(row("527", "Saunders Rd. Lot #70", "", "Franklin", { property_sub_type: "Condominium" })),
    "527saundersroadlot70franklin",
  );
});

test("normalizeUnit", () => {
  assert.equal(normalizeUnit("Unit #4-B"), "4b");
  assert.equal(normalizeUnit("Apt. 2"), "2");
  assert.equal(normalizeUnit("Ste.5"), "5");
  assert.equal(normalizeUnit("C1"), "c1");
  assert.equal(normalizeUnit(""), "");
  assert.equal(normalizeUnit(null), "");
});

// ── Lots on roads without a street number ──
test("numberless lots on one road are told apart by acreage", () => {
  const lot = (acres) => row("00", "Whisper Mountain Road", "", "Franklin", {
    lot_size_acres: acres, property_type: "Land", property_sub_type: "Land,Wooded Lot,Residential",
  });
  assert.equal(key(lot(0.68)), "00whispermountainfranklin@0.68");
  assert.equal(key(lot(3.81)), "00whispermountainfranklin@3.81");
  assert.equal(key(lot(0.99)), "00whispermountainfranklin@0.99");
  assert.notEqual(key(lot(0.68)), key(lot(3.81)));
  // Before this change all five shared "00whispermountainfranklin".
  assert.equal(computeStreetKey("00", "Whisper Mountain Road", "", "Franklin"), "00whispermountainfranklin");
});

test("a real street number never gets acreage", () => {
  assert.equal(key(row("1099", "Whisper Mountain Rd", "", "Franklin", { lot_size_acres: 1.13, property_type: "Land" })), "1099whispermountainfranklin");
});

test("cross-MLS land twins on a numberless road still merge by acreage", () => {
  const csar = row("TBD", "Bel Air Rd", "", "Cullowhee", { lot_size_acres: 1.08, property_type: "Land", property_sub_type: "Subdevelopment,Land,Rural Acreage-Wooded" });
  const can = row("TBD", "Bel Air", "Road", "Cullowhee", { unit_number: "20", lot_size_acres: 1.08, property_type: "Land", property_sub_type: "Lot" });
  assert.equal(key(csar), "tbdbelaircullowhee@1.08");
  assert.equal(key(csar), key(can));
  // Canopy's acreage from square feet / 43560 rounds the same way.
  assert.equal(key(row("000", "White Oak", "Road", "Waynesville", { lot_size_acres: 2.03, lot_size_square_feet: 88426.79999999999, property_type: "Land" })), "000whiteoakwaynesville@2.03");
});

test("acreage falls back to square feet, and is skipped when unknown", () => {
  assert.equal(key(row("0", "Sky Ridge", "", "Bryson City", { lot_size_square_feet: 43560, property_type: "Land" })), "0skyridgebrysoncity@1.00");
  assert.equal(key(row("0", "Sky Ridge", "", "Bryson City", { lot_size_acres: 0, lot_size_square_feet: 21780, property_type: "Land" })), "0skyridgebrysoncity@0.50");
  assert.equal(key(row("0", "Sky Ridge", "", "Bryson City", { property_type: "Land" })), "0skyridgebrysoncity");
});

test("streets that already carry a lot or tract number are left alone", () => {
  assert.equal(key(row("Lot 14", "Cedar Cliff/Stovall", "", "Tuckasegee", { lot_size_acres: 2.34, property_type: "Land" })), "lot14cedarcliffstovalltuckasegee");
  assert.equal(key(row("0", "Tract 2 Coman Rd", "", "Franklin", { lot_size_acres: 1.68, property_type: "Land" })), "0tract2comanfranklin");
  assert.equal(key(row("0", "Lakeside Trail Lot #16", "", "Robbinsville", { lot_size_acres: 0.06, property_type: "Land" })), "0lakesidetraillot16robbinsville");
});

test("placeholder street numbers", () => {
  for (const n of ["", "0", "00", "0000", "99999", "TBD", "tbd", "N/A", "Off", "Top of", null, undefined]) {
    assert.equal(isPlaceholderStreetNumber(n), true, JSON.stringify(n));
  }
  for (const n of ["12", "120", "999", "Lot 14", "29A", "o"]) {
    assert.equal(isPlaceholderStreetNumber(n), false, JSON.stringify(n));
  }
});

test("lotAcresTag rounds to hundredths like Postgres float8", () => {
  assert.equal(lotAcresTag(1.19, null), "1.19");
  assert.equal(lotAcresTag(7.6, null), "7.60");
  assert.equal(lotAcresTag(0.948, 41294.88), "0.95");
  assert.equal(lotAcresTag("2.5", null), "2.50");
  assert.equal(lotAcresTag(1.005, null), "1.00"); // 1.005 is 1.00499999... as a double
  assert.equal(lotAcresTag(0.125, null), "0.13"); // exact half rounds up
  assert.equal(lotAcresTag(10.995, null), "11.00");
  assert.equal(lotAcresTag(null, null), "");
  assert.equal(lotAcresTag(0, 0), "");
  assert.equal(lotAcresTag(-1, null), "");
  assert.equal(lotAcresTag(1234567, null), "");
});

// ── Rule 7 ──
test("an opted-out address keys on city and acreage only", () => {
  // CAR4410766 as stored: street fields masked. Its old key was built from
  // the raw feed and exposed "220 Ridge Top" through the public API.
  const masked = row("", "", "", "Bryson City", { lot_size_acres: 8.72, lot_size_square_feet: 379843.2 });
  assert.equal(key(masked), "brysoncity@8.72");
  assert.doesNotMatch(key(masked), /220|ridge/);
});

test("every sync caller builds the key from the stored (masked) row", () => {
  for (const fn of ["mls-sync", "navica-sync"]) {
    const src = readFileSync(new URL(`../supabase/functions/${fn}/index.ts`, import.meta.url), "utf8");
    const calls = src.match(/computeAddressGroupKey\([^)]*\)/g) || [];
    assert.ok(calls.length > 0, fn);
    for (const c of calls) assert.equal(c, "computeAddressGroupKey(listing)", `${fn}: ${c}`);
  }
});

test("R2 photo paths are per listing and masked-safe", () => {
  const src = readFileSync(new URL("../supabase/functions/mls-sync/index.ts", import.meta.url), "utf8");
  assert.match(src, /return `listings\/\$\{listingId\}\/\$\{slug \|\| "property"\}-photo-\$\{index \+ 1\}\.\$\{ext\}`;/);
  // Every slug passed to uploads comes from photoSlug(), which masks.
  assert.doesNotMatch(src, /addressSlug\(record\./);
  assert.match(src, /const showAddress = record\.InternetAddressDisplayYN !== false;/);
});

// ── TS and SQL copies stay in step ──
test("the SQL suffix table matches SUFFIX_ABBREVIATIONS", () => {
  const body = MIGRATION.slice(MIGRATION.indexOf("FUNCTION mls_dedup_expand_suffix"), MIGRATION.indexOf("FUNCTION mls_street_key"));
  const sql = Object.fromEntries([...body.matchAll(/WHEN '([a-z]+)'\s+THEN '([a-z]+)'/g)].map((m) => [m[1], m[2]]));
  const ts = Object.fromEntries(Object.entries(SUFFIX_ABBREVIATIONS).filter(([k, v]) => k !== v));
  assert.deepEqual(sql, ts);
});

test("the SQL strip list, unit words and placeholder words match dedup.ts", () => {
  const ts = readFileSync(new URL("../supabase/functions/_shared/dedup.ts", import.meta.url), "utf8");
  const words = (src) => [...src.matchAll(/'([a-z]+)'|"([a-z]+)"/g)].map((m) => m[1] || m[2]).sort();
  const tsList = (name) => words(ts.slice(ts.indexOf(`const ${name}`), ts.indexOf("]);", ts.indexOf(`const ${name}`))));
  const sqlStrip = MIGRATION.slice(MIGRATION.indexOf("WHILE n > 1 AND toks[n] IN ("), MIGRATION.indexOf(") LOOP", MIGRATION.indexOf("WHILE n > 1")));
  assert.deepEqual(words(sqlStrip), tsList("STRIPPABLE_TRAILING_SUFFIXES"));
  const sqlPh = MIGRATION.slice(MIGRATION.indexOf("OR n IN ("), MIGRATION.indexOf(")", MIGRATION.indexOf("OR n IN (")));
  assert.deepEqual(words(sqlPh), tsList("PLACEHOLDER_NUMBER_WORDS"));
  const sqlUnit = MIGRATION.slice(MIGRATION.indexOf("t NOT IN ("), MIGRATION.indexOf(")", MIGRATION.indexOf("t NOT IN (")));
  assert.deepEqual(words(sqlUnit), tsList("UNIT_WORDS"));
});

test("the migration re-seeds only changed keys and leaves keyless rows alone", () => {
  assert.match(MIGRATION, /AND l\.address_group_key IS DISTINCT FROM k\.new_key;/);
  assert.match(MIGRATION, /WHERE address_group_key IS NOT NULL\s*\) k/);
  assert.match(MIGRATION, /VACUUM \(ANALYZE\) public\.mls_listings;/);
});
