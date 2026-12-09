// Node 22.18+/24 strips TypeScript types natively, so the shared edge-function
// helper can be imported directly.
import test from "node:test";
import assert from "node:assert/strict";
import {
  deriveRestrictions,
  computeRestrictionStatus,
} from "../supabase/functions/_shared/restrictions.ts";

const status = (record, fee = null) => computeRestrictionStatus(deriveRestrictions(record), fee);

test("Navica restriction flag with a deed book/page is restricted (26049040 shape)", () => {
  const r = { NAV27_Restrictions: true, NAV27_Restriction_Desc: "562/670" };
  assert.deepEqual(deriveRestrictions(r), ["Restrictions on Record: 562/670"]);
  assert.equal(status(r), "restricted");
});

test("Navica restriction flag as a string, no description, is restricted", () => {
  assert.deepEqual(deriveRestrictions({ NAV27_Restrictions: "true" }), ["Restrictions on Record"]);
  assert.equal(status({ NAV27_Restrictions: "Yes" }), "restricted");
});

test("Navica explicit false is unrestricted (26049174 shape)", () => {
  const r = { NAV27_Restrictions: false, NAV27_Restriction_Desc: null };
  assert.deepEqual(deriveRestrictions(r), ["None"]);
  assert.equal(status(r), "unrestricted");
});

test("Navica false but an association exists is restricted", () => {
  assert.equal(status({ NAV27_Restrictions: false, AssociationYN: true }), "restricted");
  assert.equal(status({ NAV27_Restrictions: false }, 400), "restricted");
});

test("Canopy subdivision restrictions plus required HOA (CAR4442589 shape)", () => {
  const r = {
    CAR_Restrictions: "Subdivision",
    CAR_HOASubjectTo: "Required",
    CAR_HOASubjectToDues: "Mandatory",
    AssociationYN: true,
  };
  assert.deepEqual(deriveRestrictions(r), ["Subdivision", "HOA", "HOA Required"]);
  assert.equal(status(r), "restricted");
});

test("Canopy comma-separated multi-select is split", () => {
  assert.deepEqual(
    deriveRestrictions({ CAR_Restrictions: "Manufactured Home Not Allowed,Subdivision" }),
    ["Manufactured Home Not Allowed", "Subdivision"],
  );
});

test("Canopy explicit None is unrestricted", () => {
  assert.equal(status({ CAR_Restrictions: "None" }), "unrestricted");
  assert.equal(status({ Restrictions: ["No Restrictions"] }), "unrestricted");
});

test("No data at all is unknown, never unrestricted", () => {
  assert.deepEqual(deriveRestrictions({}), []);
  assert.equal(status({}), "unknown");
  assert.equal(computeRestrictionStatus([], null), "unknown");
  assert.equal(computeRestrictionStatus(null, null), "unknown");
});

test("Neutral values alone are unknown", () => {
  assert.equal(status({ CAR_Restrictions: "No Representation" }), "unknown");
  assert.equal(status({ CAR_Restrictions: "Short Term Rental Allowed" }), "unknown");
  assert.equal(status({ AssociationYN: false }), "unknown");
  assert.equal(status({ CAR_HOASubjectTo: "None" }), "unknown");
});

test("A restrictive value beats an explicit None", () => {
  const r = { Restrictions: ["None"], CAR_Restrictions: "Deed" };
  assert.deepEqual(deriveRestrictions(r), ["Deed"]);
  assert.equal(status(r), "restricted");
});

test("Voluntary HOA alone is not treated as restricted", () => {
  assert.equal(status({ CAR_HOASubjectTo: "Voluntary", CAR_HOASubjectToDues: "Voluntary" }), "unknown");
});
