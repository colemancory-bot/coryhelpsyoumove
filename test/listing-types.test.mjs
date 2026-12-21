// The site's property type rule lives in three places: app.js (the site),
// supabase/functions/_shared/listing-type.ts (search-alerts) and the SQL
// helpers mls_site_type / mls_type_filter_match (search_listings,
// home_featured; migration 20261222000010_commercial_separation.sql). These
// tests run all three over the (property_type, property_sub_type) shapes the
// two feeds send, so they cannot drift apart, and check that every type
// option on the site is a value the rule understands.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import vm from "node:vm";
import {
  siteType,
  typeFilterSet,
  typeMatches,
  normalizeTypeFilter,
  propertyTypePrefilter,
} from "../supabase/functions/_shared/listing-type.ts";

const root = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8").replace(/\r\n/g, "\n");

// ── app.js: run the self-contained block between its markers ──────────────
const appSrc = read("app.js");
const begin = appSrc.indexOf("// -- listing types: begin --");
const end = appSrc.indexOf("// -- listing types: end --");
assert.ok(begin > 0 && end > begin, "app.js listing types markers");
const app = {};
vm.runInNewContext(
  appSrc.slice(begin, end) +
    "\n__out.listingType = _listingType; __out.typeMatches = _typeMatches;" +
    " __out.typeFilterSet = _typeFilterSet; __out.normTypeFilter = _normTypeFilter;" +
    " __out.isCommercialType = _isCommercialType;",
  { __out: app },
);

// ── SQL: a small evaluator for the two helper bodies ──────────────────────
const sqlSrc = read("supabase/migrations/20261222000010_commercial_separation.sql");
function fnBody(name) {
  const a = sqlSrc.indexOf(`CREATE OR REPLACE FUNCTION ${name}(`);
  assert.ok(a >= 0, `${name} in migration`);
  const b = sqlSrc.indexOf("AS $$", a) + 5;
  return sqlSrc.slice(b, sqlSrc.indexOf("$$;", b));
}
const lit = (s) => {
  const m = /^'((?:[^']|'')*)'$/.exec(s.trim());
  if (!m) throw new Error("not a literal: " + s);
  return m[1].replace(/''/g, "'");
};
function sqlAtom(atom, pt, sub) {
  atom = atom.trim();
  let m;
  if ((m = /^p_property_type IN \((.+)\)$/.exec(atom))) return pt != null && m[1].split(",").map(lit).includes(pt);
  if ((m = /^p_property_type = ('.*')$/.exec(atom))) return pt != null && pt === lit(m[1]);
  if ((m = /^coalesce\(p_property_sub_type, ''\) ILIKE '%([^%_']+)%'$/.exec(atom))) {
    return String(sub ?? "").toLowerCase().includes(m[1].toLowerCase());
  }
  throw new Error("unparsed SQL condition: " + atom);
}
const siteTypeLines = fnBody("mls_site_type").split("\n").map((l) => l.trim()).filter((l) => /^(WHEN|ELSE)\b/.test(l));
function sqlSiteType(pt, sub) {
  for (const line of siteTypeLines) {
    let m;
    if ((m = /^WHEN (.+) THEN (.+)$/.exec(line))) {
      if (m[1].split(" OR ").some((a) => sqlAtom(a, pt, sub))) return m[2] === "p_property_type" ? pt : lit(m[2]);
    } else if ((m = /^ELSE (.+)$/.exec(line))) {
      return lit(m[1]);
    }
  }
  throw new Error("mls_site_type fell through");
}
const filterLines = fnBody("mls_type_filter_match").split("\n").map((l) => l.trim()).filter((l) => /^(WHEN|ELSE)\b/.test(l));
function sqlFilterSet(filter) {
  const f = filter ?? "";
  for (const line of filterLines) {
    let m;
    const arr = (s) => (s === "ARRAY[]::text[]" ? [] : s === "ARRAY[p_filter]" ? [f] : /^ARRAY\[(.+)\]$/.exec(s)[1].split(",").map(lit));
    if ((m = /^WHEN ('.*') THEN (.+)$/.exec(line))) {
      if (lit(m[1]) === f) return arr(m[2]);
    } else if ((m = /^ELSE (.+)$/.exec(line))) {
      return arr(m[1]);
    }
  }
  throw new Error("mls_type_filter_match fell through");
}
const sqlMatches = (pt, sub, filter) => sqlFilterSet(filter).includes(sqlSiteType(pt, sub));

// ── Shapes from the feeds (active public winners, 2026-12-21) ──────────────
// [property_type, property_sub_type, expected site type]
const SHAPES = [
  // Canopy
  ["Residential", "Single Family Residence", "Single Family"],
  ["Residential", "Townhouse", "Townhouse"],
  ["Residential", "Condominium", "Condo"],
  ["Residential Income", "Duplex", "Multi-Family"],
  ["Residential Income", "Portfolio", "Multi-Family"],
  ["Residential Income", "Apartment", "Multi-Family"],
  ["Land", "Lot", "Land"],
  ["Land", "Acreage", "Land"],
  ["Land", "Farm", "Land"],
  ["Land", "Unimproved Commercial", "Land"],
  ["Commercial Sale", "Office", "Commercial"],
  ["Commercial Sale", "Unimproved Commercial", "Commercial"],
  ["Commercial Sale", "Manufactured Home Park", "Commercial"],
  ["Commercial Lease", "Office", "Commercial Lease"],
  ["Commercial Lease", "Retail", "Commercial Lease"],
  ["Residential Lease", "Single Family Residence", "Residential Lease"],
  // CSAR (comma-joined sub types)
  ["Residential", "Residential", "Single Family"],
  ["Residential", "Cabin,Residential", "Cabin"],
  ["Residential", "Cabin,Current Rental,Residential", "Cabin"],
  ["Residential", "Cabin,Park Model/Tiny Home", "Cabin"],
  ["Residential", "Park Model/Tiny Home,Residential", "Single Family"],
  ["Residential", "Current Rental,Residential", "Single Family"],
  ["Residential", "Multi Family,Residential", "Multi-Family"],
  ["Residential", "Cabin,Multi Family", "Multi-Family"],
  ["Residential", "Cabin,Multi Family,Current Rental", "Multi-Family"],
  ["Residential", "Condominium,Multi Family", "Multi-Family"],
  ["Residential", "Townhouse,Residential", "Townhouse"],
  ["Residential", "Condominium,Residential", "Condo"],
  ["Residential", "Condominium,Townhouse", "Condo"],
  ["Land", "Land,Wooded Lot,Residential", "Land"],
  ["Land", "Land,Commercial", "Land"],
  ["Land", "Mobile Home Park,Commercial,Residential,Land", "Land"],
  ["Commercial Sale", "Commercial", "Commercial"],
  // Edges
  ["Residential", null, "Single Family"],
  [null, null, "Single Family"],
  ["Farm", "Cabin", "Cabin"],
];
const FILTERS = [undefined, null, "", "Single Family", "Cabin", "Townhome / Condo", "Condo", "Townhouse",
  "Multi-Family", "Land", "Commercial", "Residential Lease", "Commercial Lease", "Bogus"];

test("every shape gets the expected site type in TS, app.js and SQL", () => {
  for (const [pt, sub, want] of SHAPES) {
    assert.equal(siteType(pt, sub), want, `ts ${pt} / ${sub}`);
    assert.equal(app.listingType(pt, sub), want, `app.js ${pt} / ${sub}`);
    assert.equal(sqlSiteType(pt, sub), want, `sql ${pt} / ${sub}`);
  }
});

test("the type filter agrees in TS, app.js and SQL for every shape and value", () => {
  for (const f of FILTERS) {
    assert.deepEqual([...app.typeFilterSet(f)], typeFilterSet(f), `filter set ${f}`);
    assert.deepEqual(sqlFilterSet(f), typeFilterSet(f), `sql filter set ${f}`);
    for (const [pt, sub] of SHAPES) {
      const t = siteType(pt, sub);
      const want = typeMatches(t, f);
      assert.equal(app.typeMatches(t, f), want, `app.js ${pt} / ${sub} / ${f}`);
      assert.equal(sqlMatches(pt, sub, f), want, `sql ${pt} / ${sub} / ${f}`);
    }
  }
});

test("default browse is homes and land; commercial only on request; leases never", () => {
  const def = (pt, sub) => typeMatches(siteType(pt, sub), "");
  assert.equal(def("Residential", "Single Family Residence"), true);
  assert.equal(def("Residential Income", "Duplex"), true);
  assert.equal(def("Land", "Unimproved Commercial"), true);
  assert.equal(def("Commercial Sale", "Office"), false);
  assert.equal(def("Commercial Lease", "Office"), false);
  assert.equal(def("Residential Lease", "Single Family Residence"), false);
  assert.equal(typeMatches(siteType("Commercial Sale", "Office"), "Commercial"), true);
  assert.equal(typeMatches(siteType("Commercial Lease", "Office"), "Commercial"), false);
  for (const f of FILTERS) {
    assert.equal(typeMatches("Commercial Lease", f), false, `lease under ${f}`);
    assert.equal(typeMatches("Residential Lease", f), false, `lease under ${f}`);
  }
  assert.equal(typeMatches(siteType("Residential", "Condominium"), "Single Family"), false);
  assert.equal(typeMatches(siteType("Residential", "Cabin,Residential"), "Single Family"), true);
  assert.equal(app.isCommercialType("Commercial"), true);
  assert.equal(app.isCommercialType("Land"), false);
});

test("loose type words normalize the same in TS and app.js", () => {
  const cases = { "": "", home: "Single Family", Cabin: "Cabin", townhome: "Townhome / Condo", condo: "Townhome / Condo", Condo: "Condo",
    multifamily: "Multi-Family", "Multi-Family": "Multi-Family", land: "Land", Commercial: "Commercial",
    commercial: "Commercial", "Townhome / Condo": "Townhome / Condo", Bogus: "Bogus", toString: "toString" };
  for (const [v, want] of Object.entries(cases)) {
    assert.equal(normalizeTypeFilter(v), want, `ts ${v}`);
    assert.equal(app.normTypeFilter(v), want, `app.js ${v}`);
  }
  assert.equal(normalizeTypeFilter(undefined), "");
  assert.equal(app.normTypeFilter(null), "");
});

test("the search-alerts property_type prefilter never drops a matching row", () => {
  const keeps = (pre, pt) => ("in" in pre ? pre.in.includes(pt) : !pre.notIn.includes(pt));
  for (const f of FILTERS) {
    const pre = propertyTypePrefilter(f);
    for (const [pt, sub] of SHAPES) {
      if (pt == null) continue; // PostgREST in/not-in drops NULL; no feed sends one
      if (typeMatches(siteType(pt, sub), f)) assert.ok(keeps(pre, pt), `${f} keeps ${pt} / ${sub}`);
    }
  }
  assert.deepEqual(propertyTypePrefilter("Commercial"), { in: ["Commercial Sale"] });
  assert.deepEqual(propertyTypePrefilter("Land"), { in: ["Land"] });
  assert.deepEqual(propertyTypePrefilter("Commercial Lease"), { in: [] });
  assert.deepEqual(propertyTypePrefilter(""), { notIn: ["Commercial Sale", "Residential Lease", "Commercial Lease"] });
});

test("every type option on the site is a value the filter understands", () => {
  const seen = [];
  const ok = (v, where) => {
    seen.push(v);
    assert.equal(normalizeTypeFilter(v), v, `${where}: ${v} is canonical`);
    if (v !== "") assert.ok(typeFilterSet(v).length > 0, `${where}: ${v} matches something`);
  };
  const ov = read("overlays.js");
  const sel = /<select id="srfTypeSelect"[^>]*>(.*?)<\/select>/.exec(ov)[1];
  for (const m of sel.matchAll(/<option value="([^"]*)"/g)) ok(m[1], "srfTypeSelect");
  for (const id of ["srqTypeMenu", "srdType"]) {
    const list = new RegExp(`'${id}', 'Home type', \\[(.*?)\\]\\)`).exec(ov)[1];
    for (const m of list.matchAll(/\['([^']*)', '[^']*'\]/g)) ok(m[1], id);
  }
  for (const f of readdirSync(new URL("towns/", root)).filter((n) => n.endsWith(".html"))) {
    const html = read("towns/" + f);
    const s = /<select id="tps-type-[^"]+"[^>]*>(.*?)<\/select>/.exec(html);
    assert.ok(s, `${f} has a type select`);
    for (const m of s[1].matchAll(/<option value="([^"]*)"/g)) ok(m[1], f);
  }
  const hero = /var typeMap = \{('home'[^}]*)\}/.exec(appSrc);
  assert.ok(hero, "heroSearch typeMap");
  for (const m of hero[1].matchAll(/'[^']+':'([^']+)'/g)) ok(m[1], "heroSearch");
  assert.ok(seen.includes("Commercial") && seen.includes("Townhome / Condo"));
});
