// Checks for supabase/migrations/20261222000056_fill_queue_request_step_plan.sql:
// only the fill branch's request step (b) changes from 20261222000050, and it
// is driven from the request table so it can never scan every winner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const M50 = read("supabase/migrations/20261222000050_media_fill_requests.sql");
const M56 = read("supabase/migrations/20261222000056_fill_queue_request_step_plan.sql");

const queue = (src) => src.slice(src.indexOf("CREATE OR REPLACE FUNCTION public.mls_media_backfill_queue("));
const stepB = (src) => src.slice(src.indexOf("  -- Fill, step b:"), src.indexOf("  IF cardinality(v_keys) > 0 THEN"));
const withoutB = (src) => queue(src).replace(stepB(src), "<step b>");

test("000056: replaces only the queue, and only its step b", () => {
  assert.equal((M56.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 1, "one function");
  assert.ok(!/CREATE (TABLE|INDEX)|DROP |ALTER TABLE/.test(M56), "no table or index work");
  assert.equal(withoutB(M56), withoutB(M50), "signature, attributes, priority branch, steps a/c/d and grants unchanged");
  assert.notEqual(stepB(M56), stepB(M50));
});

test("000056: step b starts from pending requests and looks each listing up by key", () => {
  const b = stepB(M56);
  assert.match(b, /FROM mls_media_fill_requests p\s+WHERE p\.served_at IS NULL OR p\.served_at < p\.requested_at\s+ORDER BY p\.requested_at DESC\s+LIMIT 1000\s+\) r\s+CROSS JOIN LATERAL \(/);
  assert.match(b, /WHERE l\.listing_key = r\.listing_key\s+AND l\.originating_system_name = p_source/);
  assert.match(b, /\)\s+OFFSET 0\s+\) g/, "OFFSET 0 keeps the lateral subquery from being flattened");
  assert.match(b, /ORDER BY g\.cory, r\.requested_at, r\.listing_key\s+LIMIT v_limit/);
  // Same gates as the other steps.
  for (const gate of [
    "l.is_winner = TRUE", "l.mlg_can_view = TRUE",
    "l.standard_status IN ('Active', 'Active Under Contract', 'Pending')",
    "l.property_type <> 'Residential Lease'", "l.property_type <> 'Commercial Lease'",
    "COALESCE(l.internet_entire_listing_display_yn, TRUE) = TRUE",
    "'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::text[]))",
    "AND (m.local_url = '' OR m.local_url IS NULL)",
    "CASE WHEN l.list_agent_key IN ('CAR216043691', '5a1ed2391811b917c5bbfbb992645538')",
  ]) assert.ok(b.includes(gate), gate);
});
