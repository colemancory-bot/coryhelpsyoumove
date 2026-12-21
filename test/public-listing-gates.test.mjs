// The public listing RPCs are SECURITY DEFINER, so they skip RLS and must
// repeat the row gates of the policy "Public can read IDX-eligible active
// winners" themselves. This reads the latest migration that defines them
// (20261222000010_commercial_separation.sql) and checks the gates, the map
// box parameters of search_listings, and that the old signature is dropped
// so PostgREST never sees an overload.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = readFileSync(new URL("../supabase/migrations/20261222000010_commercial_separation.sql", import.meta.url), "utf8")
  .replace(/\r\n/g, "\n");

function fnSource(name) {
  const a = sql.indexOf(`CREATE OR REPLACE FUNCTION ${name}(`);
  assert.ok(a >= 0, `${name} is defined`);
  const b = sql.indexOf("\n$$;", sql.indexOf("AS $$", a));
  return sql.slice(a, b);
}
const code = (s) => s.split("\n").map((l) => l.replace(/--.*$/, "")).join("\n");

const GATES = [
  "l.is_winner = true",
  "l.mlg_can_view = true",
  "l.standard_status IN ('Active', 'Active Under Contract', 'Pending')",
  "l.property_type <> 'Residential Lease'",
  "l.property_type <> 'Commercial Lease'",
  "COALESCE(l.internet_entire_listing_display_yn, TRUE) = TRUE",
  "'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::TEXT[]))",
];

for (const name of ["home_featured", "search_listings"]) {
  test(`${name} repeats every public row gate`, () => {
    const body = code(fnSource(name));
    for (const g of GATES) assert.ok(body.includes(g), `${name}: ${g}`);
    assert.match(body, /SECURITY DEFINER\nSET search_path = public/);
  });
}

test("the RLS policies carry the same gates the RPCs repeat", () => {
  for (const policy of ["Public can read IDX-eligible active winners", "Public can read IDX-eligible active losers for attribution"]) {
    const a = sql.indexOf(`ALTER POLICY "${policy}" ON mls_listings`);
    assert.ok(a >= 0, policy);
    const body = sql.slice(a, sql.indexOf(");", a));
    for (const g of [
      "COALESCE(internet_entire_listing_display_yn, TRUE) = TRUE",
      "'IDX' = ANY(COALESCE(mlg_can_use, ARRAY['IDX']::TEXT[]))",
      "COALESCE(property_type, '') <> 'Residential Lease'",
      "COALESCE(property_type, '') <> 'Commercial Lease'",
    ]) assert.ok(body.includes(g), `${policy}: ${g}`);
  }
});

test("search_listings: map box parameters, old signature dropped, one grant", () => {
  const src = fnSource("search_listings");
  for (const p of ["p_min_lat", "p_max_lat", "p_min_lng", "p_max_lng"]) {
    assert.match(src, new RegExp(`\\n  ${p}\\s+numeric DEFAULT NULL[,\\n]`), `${p} numeric DEFAULT NULL`);
  }
  const body = code(src);
  assert.ok(body.includes("p_min_lat IS NULL OR p_max_lat IS NULL OR p_min_lng IS NULL OR p_max_lng IS NULL"),
    "the box is ignored unless all four bounds are set");
  assert.ok(body.includes("l.latitude IS NOT NULL AND l.longitude IS NOT NULL"), "rows without coordinates never match a box");

  const drop = sql.indexOf("DROP FUNCTION IF EXISTS search_listings(text[], text, numeric, numeric, int, int, text, text, text, text, int, numeric, numeric);");
  assert.ok(drop >= 0 && drop < sql.indexOf("CREATE OR REPLACE FUNCTION search_listings("), "13-argument signature dropped before the create");
  assert.equal(sql.split("CREATE OR REPLACE FUNCTION search_listings(").length - 1, 1, "one definition");
  assert.ok(sql.includes("GRANT EXECUTE ON FUNCTION search_listings(text[], text, numeric, numeric, int, int, text, text, text, text, int, numeric, numeric, numeric, numeric, numeric, numeric) TO anon, authenticated;"));
});
