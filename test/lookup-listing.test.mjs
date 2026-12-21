// cma-engine lookup-listing rows: same IDX gates and address masking as the
// syncs, never public, insert only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  canopyDisplayGates,
  canopyLookupRow,
  lookupDisplayAddress,
  mlsGridListingId,
  navicaDisplayGates,
  navicaLookupRow,
} from "../supabase/functions/_shared/lookup-listing.ts";

const NOW = "2026-12-21T12:00:00.000Z";

const canopyRecord = (over = {}) => ({
  ListingKey: "CAR-KEY-1",
  ListingId: "CAR4400001",
  ModificationTimestamp: "2026-12-01T10:00:00Z",
  StandardStatus: "Closed",
  MlgCanView: true,
  StreetNumber: "123",
  StreetName: "Skyland",
  StreetSuffix: "Drive",
  UnitNumber: "4",
  City: "Sylva",
  Latitude: 35.37,
  Longitude: -83.22,
  LivingArea: 1840,
  ListingContractDate: "2024-03-01",
  ClosePrice: 410000,
  ...over,
});

const navicaRecord = (over = {}) => ({
  ListingKey: "NAV-KEY-1",
  ListingId: "26030605",
  OriginatingSystemName: "Carolina Smokies AOR",
  APIModificationTimestamp: "2026-12-02T10:00:00Z",
  StandardStatus: "Closed",
  FeedTypes: ["IDX", "BBO"],
  StreetNumber: "45",
  StreetName: "Old Mill Creek",
  StreetSuffix: "Road",
  City: "Franklin",
  Latitude: 35.18,
  Longitude: -83.38,
  OriginalEntryTimestamp: "2023-08-14T13:05:00Z",
  ListingContractDate: "2023-08-10",
  NAV27_SqFt_Rng: "2001-2200",
  ...over,
});

const canopyRow = (over) => canopyLookupRow(canopyRecord(over), {
  listingId: "4400001", originatingSystem: "carolina", now: NOW,
});
const navicaRow = (over) => navicaLookupRow(navicaRecord(over), { now: NOW });

// ── Gates mirror mls-sync and navica-sync ─────────────────────────────

test("Canopy gates: displayable unless MLS Grid, the seller or MlgCanUse says no", () => {
  assert.equal(canopyDisplayGates({}).idxDisplayable, true);
  assert.equal(canopyDisplayGates({ MlgCanUse: [] }).idxDisplayable, true);
  assert.equal(canopyDisplayGates({ MlgCanUse: ["IDX", "VOW"] }).idxDisplayable, true);
  assert.equal(canopyDisplayGates({ MlgCanView: false }).idxDisplayable, false);
  assert.equal(canopyDisplayGates({ InternetEntireListingDisplayYN: false }).idxDisplayable, false);
  assert.equal(canopyDisplayGates({ MlgCanUse: ["VOW", "BO"] }).idxDisplayable, false);
  assert.equal(canopyDisplayGates({ InternetAddressDisplayYN: false }).sellerAllowsAddressDisplay, false);
});

test("Navica gates: FeedTypes must carry IDX; none at all counts as IDX", () => {
  assert.equal(navicaDisplayGates({ FeedTypes: ["IDX", "BBO"] }).idxDisplayable, true);
  assert.equal(navicaDisplayGates({ FeedTypes: "IDX,BBO" }).idxDisplayable, true);
  assert.equal(navicaDisplayGates({}).idxDisplayable, true);
  assert.equal(navicaDisplayGates({ FeedTypes: ["BBO"] }).idxDisplayable, false);
  assert.equal(navicaDisplayGates({ FeedTypes: ["IDX"], InternetEntireListingDisplayYN: false }).idxDisplayable, false);
  assert.equal(navicaDisplayGates({ FeedTypes: ["IDX", "BBO"] }).feedType, "IDX,BBO");
});

// ── Rule 2: a lookup row is never public ──────────────────────────────

test("lookup rows are stored with mlg_can_view false, even when fully displayable", () => {
  assert.equal(canopyRow({ StandardStatus: "Active" }).mlg_can_view, false);
  assert.equal(navicaRow({ StandardStatus: "Active" }).mlg_can_view, false);
});

test("a BBO-only CSAR record keeps its real feed type (26007222 / 26030605 shape)", () => {
  const row = navicaRow({ FeedTypes: ["BBO"] });
  assert.equal(row.feed_type, "BBO");
  assert.equal(row.mlg_can_view, false);
});

test("lookup rows never set dedup or winner columns, so they join no address group", () => {
  for (const row of [canopyRow(), navicaRow()]) {
    for (const col of ["address_group_key", "quality_score", "media_count", "is_winner"]) {
      assert.equal(col in row, false, `${col} should not be written`);
    }
  }
});

// ── Rule 3: address masking (Rule 7) and display flags ────────────────

test("Canopy: seller opt-out blanks street, unit and coordinates", () => {
  const row = canopyRow({ InternetAddressDisplayYN: false });
  assert.equal(row.internet_address_display_yn, false);
  assert.deepEqual(
    [row.street_number, row.street_name, row.street_suffix, row.unit_number, row.latitude, row.longitude],
    ["", "", "", "", null, null],
  );
  assert.equal(lookupDisplayAddress(row), "");
  assert.equal(row.city, "Sylva"); // city stays, as in mls-sync
});

test("Navica: seller opt-out blanks street, unit and coordinates", () => {
  const row = navicaRow({ InternetAddressDisplayYN: false, UnitNumber: "B" });
  assert.equal(row.internet_address_display_yn, false);
  assert.deepEqual(
    [row.street_number, row.street_name, row.street_suffix, row.unit_number, row.latitude, row.longitude],
    ["", "", "", "", null, null],
  );
  assert.equal(lookupDisplayAddress(row), "");
});

test("address and coordinates are kept when the seller allows them", () => {
  const c = canopyRow();
  assert.equal(c.internet_address_display_yn, true);
  assert.equal(lookupDisplayAddress(c), "123 Skyland Drive");
  assert.equal(c.latitude, 35.37);
  const n = navicaRow({ InternetAddressDisplayYN: true });
  assert.equal(lookupDisplayAddress(n), "45 Old Mill Creek Road");
  assert.equal(n.longitude, -83.38);
});

test("display flags are stored as the MLS sent them", () => {
  const c = canopyRow({ InternetEntireListingDisplayYN: false, MlgCanUse: ["VOW", "BO"] });
  assert.equal(c.internet_entire_listing_display_yn, false);
  assert.deepEqual(c.mlg_can_use, ["VOW", "BO"]);
  assert.deepEqual(canopyRow().mlg_can_use, ["IDX"]);
  assert.equal(navicaRow({ InternetEntireListingDisplayYN: false }).internet_entire_listing_display_yn, false);
});

test("Canopy MlgCanView false is not stored (mls-sync never inserts those)", () => {
  assert.equal(canopyRow({ MlgCanView: false }), null);
});

// ── CSAR fields come from its IDX feed, as in navica-sync ─────────────

test("CSAR list_date is the entry date, never ListingContractDate", () => {
  assert.equal(navicaRow().list_date, "2023-08-14");
  assert.equal(navicaRow({ OriginalEntryTimestamp: null }).list_date, null);
});

test("CSAR living_area uses IDX fields only", () => {
  assert.equal(navicaRow().living_area, 2101);
  assert.equal(navicaRow({ NAV27_SqFt_Rng: null, NAV27_Htd_SqFt: 1950 }).living_area, null);
});

test("Canopy keeps its own list_date and living_area mapping", () => {
  const row = canopyRow();
  assert.equal(row.list_date, "2024-03-01");
  assert.equal(row.living_area, 1840);
  assert.equal(row.listing_id, "4400001");
  assert.equal(row.originating_system_name, "carolina");
});

// ── Rule 1: the edge function inserts only and uses these builders ────

test("cma-engine lookup-listing inserts only, through the shared builders", () => {
  const src = readFileSync(new URL("../supabase/functions/cma-engine/index.ts", import.meta.url), "utf8");
  const start = src.indexOf('action === "lookup-listing"');
  const end = src.indexOf("// ═══ ACTION:", start);
  assert.ok(start > 0 && end > start, "lookup-listing block not found");
  const block = src.slice(start, end);

  const upserts = block.match(/\.upsert\([^)]*\)/g) || [];
  assert.equal(upserts.length, 2, "expected one mls_listings write per MLS");
  for (const u of upserts) assert.match(u, /ignoreDuplicates:\s*true/);

  assert.match(block, /canopyLookupRow\(/);
  assert.match(block, /navicaLookupRow\(/);
  // Row columns are built in the shared helper, not inline: no display flag
  // and no unmasked address or coordinate taken straight from an MLS record.
  assert.doesNotMatch(block, /mlg_can_view\s*:/);
  assert.doesNotMatch(block, /:\s*r\.(StreetNumber|StreetName|StreetSuffix|UnitNumber|Latitude|Longitude)\b/);
});

// MLS Grid ListingIds are the system code and the MLS number with no
// separator ("CAR4442276"); prod's MLS_LOCAL_PREFIX is "CAR_".
test("mlsGridListingId builds MLS Grid's CAR<number> form from any typed shape", () => {
  for (const typed of ["4442276", " 4442276 ", "CAR4442276", "car4442276", "CAR_4442276"]) {
    assert.equal(mlsGridListingId(typed, "CAR_"), "CAR4442276", typed);
  }
  assert.equal(mlsGridListingId("NCM413182", "CAR_"), "CARNCM413182");
  assert.equal(mlsGridListingId("CARNCM413182", "CAR_"), "CARNCM413182");
  assert.equal(mlsGridListingId("4442276", "CAR"), "CAR4442276");
  assert.equal(mlsGridListingId("4442276", ""), "4442276");
});

test("mlsGridListingId refuses anything that is not letters and digits", () => {
  for (const bad of ["", "   ", "CAR_", "4442276' or 1 eq 1", "44 42", "4442276&$top=999", "CAR-4442276"]) {
    assert.equal(mlsGridListingId(bad, "CAR_"), null, JSON.stringify(bad));
  }
});

test("cma-engine lookup queries MLS Grid through mlsGridListingId", () => {
  const src = readFileSync(new URL("../supabase/functions/cma-engine/index.ts", import.meta.url), "utf8");
  assert.match(src, /mlsGridListingId\(searchId, mlsLocalPrefix\)/);
  assert.doesNotMatch(src, /\$\{mlsLocalPrefix\}\$\{searchId\}/);
  assert.match(src, /ListingId eq '\$\{prefixedId\}'/);
});
