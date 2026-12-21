// Shared helpers for server-side cross-MLS dedup.
//
// computeAddressGroupKey must stay byte-for-byte equivalent to the SQL
// function `mls_address_group_key` in
// migrations/20261222000001_dedup_unit_and_lot_identity.sql. The sync
// functions compute the key here at upsert time; the SQL copy re-seeds
// existing rows and is what manual SQL work should use. Any change to one
// needs the same change to the other, plus a re-seed migration.
// test/dedup.test.mjs covers the rules; the migration header explains how
// the two were checked against each other on production data.
//
// computeQualityScore mirrors the backfill UPDATE in
// migrations/20260406000001_winner_dedup.sql.

// Exported only so the tests can check the SQL copy has the same entries.
export const SUFFIX_ABBREVIATIONS: Record<string, string> = {
  rd: "road", dr: "drive", st: "street", ave: "avenue", blvd: "boulevard",
  ct: "court", ln: "lane", cir: "circle", pl: "place", trl: "trail",
  pkwy: "parkway", hwy: "highway", rdg: "ridge", xing: "crossing",
  ter: "terrace", terr: "terrace", pt: "point", crk: "creek", hl: "hill",
  hls: "hills", holw: "hollow", lk: "lake", brg: "bridge", brk: "brook",
  est: "estates", gln: "glen", grv: "grove", knl: "knoll", lndg: "landing",
  mdw: "meadow", mdws: "meadows", ml: "mill", mls: "mills", mt: "mount",
  mtn: "mountain", psge: "passage", rnch: "ranch", spg: "spring",
  spgs: "springs", vly: "valley", vw: "view", vis: "vista", run: "run",
  frk: "fork", frks: "forks", pass: "pass", cv: "cove", bnd: "bend",
  n: "north", s: "south", e: "east", w: "west",
  ne: "northeast", nw: "northwest", se: "southeast", sw: "southwest",
};
// A Map, so a street word like "constructor" can't hit Object.prototype.
const SUFFIX_MAP = new Map(Object.entries(SUFFIX_ABBREVIATIONS));

// Generic street-type suffix words to strip from the END of the cleaned token
// list. MLS feeds disagree on where the suffix lives — some put "Rd" inside
// street_name, others fill street_suffix="Road" and leave street_name as the
// stem. After we've concatenated everything and expanded abbreviations,
// dropping a trailing generic suffix lets both shapes collapse onto the same
// key. The list is intentionally conservative: words like "ridge", "hollow",
// "creek", "spring" are NOT included because they appear inside street names
// (e.g. "Old Mill Creek Road" must NOT become "Old Mill Sylva").
const STRIPPABLE_TRAILING_SUFFIXES = new Set([
  "road", "drive", "street", "avenue", "boulevard", "court", "lane",
  "circle", "place", "terrace", "trail", "parkway", "highway", "way",
  "loop", "alley", "path", "row", "pike", "plaza", "square",
]);

// Words that mark a dwelling or suite unit ("Unit 5", "Apt 2", "Suite 300").
// Deliberately excludes "#" and "lot": both MLSes use them for lot numbers.
const UNIT_WORDS = new Set(["unit", "apt", "apartment", "suite", "ste"]);
const UNIT_WORD_RE = /(^|[^a-z])(unit|apt|apartment|suite|ste)([^a-z]|$)/;
// Tokens that, right before a "#", mean "lot number", not a unit.
const LOT_WORDS = new Set(["lot", "lots", "lt", "tract", "tr"]);
// Street numbers that mean "no number" (after lowercasing and dropping
// everything but letters and digits).
const PLACEHOLDER_NUMBER_WORDS = new Set([
  "tbd", "tba", "na", "off", "offof", "topof", "land", "landoff", "xxxx",
  "tobedetermined", "unknown", "none",
]);
const LOT_IN_STREET_RE = /(^| )(lot|lots|lt|tract|tr) ?[0-9]/;

// ASCII-only lowercase. String.prototype.toLowerCase and Postgres lower()
// disagree on a few non-ASCII letters (Kelvin sign, dotted I); every
// non-ASCII character is dropped afterwards anyway, so lowering only A-Z
// keeps TS and SQL identical.
function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

// Lowercase, keep only [a-z0-9 ], collapse runs of spaces, trim.
function clean(s: string | null | undefined): string {
  return asciiLower(s || "").replace(/[^a-z0-9 ]/g, "").replace(/ +/g, " ").replace(/^ | $/g, "");
}

/**
 * The street part of the key (number + name + suffix, then city). This is
 * the pre-2026-12 address_group_key unchanged: lowercase, strip
 * punctuation, expand suffix abbreviations (st → street, etc.), drop
 * trailing generic suffix words, concat with city, strip whitespace.
 *
 * street_suffix is folded in and then stripped as a trailing generic word,
 * so CSAR "1124 Skyland" and Canopy "1124 Skyland Drive" collapse onto one
 * key. The rare case where two physical streets share a number + root name +
 * town is a tolerable false-positive vs. the routine false-negative we'd have
 * otherwise.
 */
export function computeStreetKey(
  streetNumber: string,
  streetName: string,
  streetSuffix: string,
  city: string,
): string {
  const streetCleaned = clean([streetNumber, streetName, streetSuffix].filter(Boolean).join(" "));
  const cityCleaned = clean(city);
  if (!streetCleaned) {
    // No street info at all — fall back to just the city to keep the key non-empty.
    return cityCleaned.replace(/ /g, "");
  }
  // Expand "rd"→"road", "dr"→"drive", etc. against the street tokens only,
  // then drop trailing generic-suffix words. City tokens are handled separately
  // so we don't accidentally strip "Drive" out of a town named "Drive Springs".
  const streetTokens = streetCleaned.split(" ").map((w) => SUFFIX_MAP.get(w) || w);
  while (
    streetTokens.length > 1 &&
    STRIPPABLE_TRAILING_SUFFIXES.has(streetTokens[streetTokens.length - 1])
  ) {
    streetTokens.pop();
  }
  return [...streetTokens, ...cityCleaned.split(" ").filter(Boolean)].join("");
}

/** "Unit #4-B" → "4b". Drops unit words and "#", keeps letters and digits. */
export function normalizeUnit(unit: string | null | undefined): string {
  return asciiLower(unit || "")
    .replace(/[^a-z0-9]/g, " ")
    .split(" ")
    .filter((t) => t !== "" && !UNIT_WORDS.has(t))
    .join("");
}

/** True for street numbers that carry no number: "", "0", "00", "99999", "TBD", "N/A", "Off". */
export function isPlaceholderStreetNumber(streetNumber: string | null | undefined): boolean {
  const n = asciiLower(streetNumber || "").replace(/[^a-z0-9]/g, "");
  return n === "" || /^0+$/.test(n) || /^9{4,}$/.test(n) || PLACEHOLDER_NUMBER_WORDS.has(n);
}

/**
 * Lot size as the key's acreage tag ("1.19"), or "" when unknown. Rounds to
 * hundredths with the same IEEE-754 double arithmetic Postgres float8 uses
 * (floor(acres * 100 + 0.5)), so TS and SQL agree on every boundary case.
 */
export function lotAcresTag(
  lotSizeAcres: number | string | null | undefined,
  lotSizeSquareFeet: number | string | null | undefined,
): string {
  const acresIn = lotSizeAcres == null || lotSizeAcres === "" ? NaN : Number(lotSizeAcres);
  const sqftIn = lotSizeSquareFeet == null || lotSizeSquareFeet === "" ? NaN : Number(lotSizeSquareFeet);
  let acres: number | null = null;
  if (acresIn > 0) acres = acresIn;
  else if (sqftIn > 0) acres = sqftIn / 43560;
  if (acres === null || !(acres < 1000000)) return "";
  const hundredths = Math.floor(acres * 100 + 0.5);
  return `${Math.floor(hundredths / 100)}.${String(hundredths % 100).padStart(2, "0")}`;
}

/** Condos, townhomes and leases: a bare unit number identifies the property. */
function isMultiUnitProperty(propertyType: string, propertySubType: string): boolean {
  return /condo|townh/.test(asciiLower(propertySubType)) || /lease/.test(asciiLower(propertyType));
}

/**
 * Pull a trailing unit out of street_name ("White Oak Pointe Unit 5",
 * "Pine Bluff #14", "Summit Hill Dr Unit #9"). CSAR never fills unit_number
 * and writes the unit into the street instead. A "#" only counts on a
 * condo/townhome/lease (on land, "#9" is a lot number), and "Lot #16" never
 * counts. The id must hold a digit or be a single letter, so street words
 * that happen to follow "Ste" are left alone.
 */
function splitStreetUnit(
  streetName: string,
  multiUnit: boolean,
): { name: string; unit: string } | null {
  const toks = asciiLower(streetName || "")
    .replace(/#/g, " # ")
    .replace(/[^a-z0-9 #]/g, "")
    .replace(/ +/g, " ")
    .replace(/^ | $/g, "")
    .split(" ")
    .filter(Boolean);
  const n = toks.length;
  if (n < 3) return null;
  const id = toks[n - 1];
  const des = toks[n - 2];
  if (id === "#" || !(/[0-9]/.test(id) || id.length === 1)) return null;
  let cut: number;
  if (UNIT_WORDS.has(des)) {
    cut = n - 2;
  } else if (des === "#") {
    const before = toks[n - 3];
    if (UNIT_WORDS.has(before)) cut = n - 3;
    else if (LOT_WORDS.has(before) || !multiUnit) return null;
    else cut = n - 2;
  } else {
    return null;
  }
  if (cut < 1) return null;
  return { name: toks.slice(0, cut).join(" "), unit: id };
}

export interface AddressIdentity {
  street_number?: string | null;
  street_name?: string | null;
  street_suffix?: string | null;
  unit_number?: string | null;
  city?: string | null;
  lot_size_acres?: number | string | null;
  lot_size_square_feet?: number | string | null;
  property_type?: string | null;
  property_sub_type?: string | null;
}

/**
 * Produce the address_group_key for an mls_listings row. Rows for the same
 * physical property across feeds (and same-agent dual listings, such as a
 * Residential and a Land copy of one parcel) should hash to the same key;
 * different properties at one street address should not.
 *
 * Pass the values exactly as they are written to the row, i.e. AFTER Rule 7
 * masking. The key is readable by the public API, so it must never carry an
 * address the seller asked us to withhold; and using the stored values lets
 * the SQL re-seed reproduce the key from columns alone.
 *
 *   key = streetKey [ "#" unit ] [ "@" acres ]
 *
 * - unit: unit_number, or a unit written into street_name. Used when the
 *   property is a condo/townhome/lease, or when the text says Unit/Apt/
 *   Suite. Bare unit numbers on land and houses are skipped: Canopy fills
 *   unit_number with the lot number there and CSAR leaves it empty, so using
 *   them would split every cross-MLS twin. Different lots on one road are
 *   told apart by acreage instead (next rule).
 * - acres: only when the street number is a placeholder ("0", "00", "TBD",
 *   "99999", empty) and the street carries no lot/tract number. Separate
 *   lots on a numberless road then stop sharing one key.
 * - Never price or agent: twins and dual listings must keep merging.
 */
export function computeAddressGroupKey(row: AddressIdentity): string {
  const num = row.street_number || "";
  let name = row.street_name || "";
  const suffix = row.street_suffix || "";
  const city = row.city || "";
  const multiUnit = isMultiUnitProperty(row.property_type || "", row.property_sub_type || "");

  let unit = "";
  const unitRaw = clean(row.unit_number);
  if (unitRaw !== "") {
    if (multiUnit || UNIT_WORD_RE.test(asciiLower(row.unit_number || ""))) unit = normalizeUnit(row.unit_number);
  } else {
    const split = splitStreetUnit(name, multiUnit);
    if (split) {
      name = split.name;
      unit = normalizeUnit(split.unit);
    }
  }

  let key = computeStreetKey(num, name, suffix, city);
  if (unit) key += "#" + unit;

  if (isPlaceholderStreetNumber(num)) {
    const street = clean([num, row.street_name || "", suffix].join(" "));
    if (!LOT_IN_STREET_RE.test(street)) {
      const tag = lotAcresTag(row.lot_size_acres, row.lot_size_square_feet);
      if (tag) key += "@" + tag;
    }
  }
  return key;
}

/**
 * Data-quality score used to pick the winner when two MLSes carry the same
 * listing. Mirrors `_qualityScore` in app.js and the backfill UPDATE in the
 * winner_dedup migration.
 *
 * Higher = better. Photo presence (100) dominates everything else combined,
 * so the sibling with photos will always beat one without.
 */
export function computeQualityScore(args: {
  mediaCount: number;
  livingArea: number | null;
  latitude: number | null;
  longitude: number | null;
  publicRemarks: string;
  yearBuilt: number | null;
  lotSizeAcres: number | null;
}): number {
  let score = 0;
  if (args.mediaCount > 0) score += 100;
  if (args.livingArea && args.livingArea > 0) score += 10;
  if (args.latitude != null && args.longitude != null) score += 15;
  const descLen = (args.publicRemarks || "").length;
  if (descLen > 200) score += 20;
  else if (descLen > 50) score += 10;
  else if (descLen > 0) score += 3;
  if (args.yearBuilt) score += 5;
  if (args.lotSizeAcres && args.lotSizeAcres > 0) score += 5;
  return score;
}
