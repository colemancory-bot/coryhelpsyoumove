// CSAR (Navica) fields the public site stores must come from the IDX feed.
import test from "node:test";
import assert from "node:assert/strict";
import {
  navicaListDate,
  navicaLivingArea,
  parseLivingAreaRange,
} from "../supabase/functions/_shared/navica-idx.ts";

test("list_date is the Eastern date of OriginalEntryTimestamp", () => {
  assert.equal(navicaListDate({ OriginalEntryTimestamp: "2026-11-02T14:33:12Z" }), "2026-11-02");
  // 01:30 UTC on Nov 3 is still Nov 2 in Sylva
  assert.equal(navicaListDate({ OriginalEntryTimestamp: "2026-11-03T01:30:00Z" }), "2026-11-02");
});

test("list_date never falls back to ListingContractDate (not in CSAR's IDX feed)", () => {
  assert.equal(navicaListDate({ ListingContractDate: "2026-10-01" }), null);
  assert.equal(navicaListDate({ ListingContractDate: "2026-10-01", OriginalEntryTimestamp: "" }), null);
  assert.equal(navicaListDate({ OriginalEntryTimestamp: "not a date" }), null);
});

test("living_area prefers LivingArea, then the ranges, then BuildingAreaTotal", () => {
  assert.equal(navicaLivingArea({ LivingArea: 1840, NAV27_SqFt_Rng: "2001-2200" }), 1840);
  assert.equal(navicaLivingArea({ NAV27_SqFt_Rng: "2001-2200" }), 2101);
  assert.equal(navicaLivingArea({ LivingAreaRange: "< 800", NAV27_SqFt_Rng: "4000+" }), 700);
  assert.equal(navicaLivingArea({ BuildingAreaTotal: 2600 }), 2600);
  assert.equal(navicaLivingArea({}), null);
});

test("living_area never uses NAV27_Htd_SqFt or AboveGradeFinishedArea (not in CSAR's IDX feed)", () => {
  assert.equal(navicaLivingArea({ NAV27_Htd_SqFt: 1950 }), null);
  assert.equal(navicaLivingArea({ AboveGradeFinishedArea: 1700 }), null);
  assert.equal(navicaLivingArea({ NAV27_Htd_SqFt: 1950, AboveGradeFinishedArea: 1700, BuildingAreaTotal: 2600 }), 2600);
});

test("range parser keeps its old behaviour", () => {
  assert.equal(parseLivingAreaRange("4000+"), 4200);
  assert.equal(parseLivingAreaRange("1500"), 1500);
  assert.equal(parseLivingAreaRange(""), null);
  assert.equal(parseLivingAreaRange(null), null);
});
