// Node 22.18+/24 strips TypeScript types natively, so the shared edge-function
// helper can be imported directly.
import test from "node:test";
import assert from "node:assert/strict";
import {
  OFF_MARKET_STATUS,
  RACE_GUARD_MS,
  diffCandidates,
  decideNewStatus,
  planMissing,
  evaluateGuards,
  findRestoreCandidates,
  groupByStatusPair,
  chunk,
} from "../supabase/functions/_shared/reconcile.ts";

const SCAN_START = new Date("2026-12-09T09:40:00Z");
const OLD = "2026-07-08T12:00:00Z";

function row(key, status = "Active", updatedAt = OLD, extra = {}) {
  return {
    listing_key: key,
    listing_id: key.replace(/^k/, ""),
    standard_status: status,
    is_winner: true,
    modification_timestamp: OLD,
    updated_at: updatedAt,
    full_address: `${key} Main St`,
    city: "Sylva",
    ...extra,
  };
}

const feed = (pairs) => new Map(pairs);

test("a candidate missing from the feed's active set is reported missing", () => {
  const cands = [row("k1"), row("k2"), row("k26047651", "Active")];
  const { missing, raceGuarded, statusMismatch } = diffCandidates(
    cands,
    feed([["k1", "Active"], ["k2", "Active"]]),
    SCAN_START,
  );
  assert.deepEqual(missing.map((r) => r.listing_key), ["k26047651"]);
  assert.equal(raceGuarded.length, 0);
  assert.equal(statusMismatch.length, 0);
});

test("race guard skips rows updated within 2 hours of the scan", () => {
  const recent = new Date(SCAN_START.getTime() - 30 * 60 * 1000).toISOString();
  const edge = new Date(SCAN_START.getTime() - RACE_GUARD_MS - 1000).toISOString();
  const cands = [row("kNew", "Active", recent), row("kOld", "Active", edge)];
  const { missing, raceGuarded } = diffCandidates(cands, feed([]), SCAN_START);
  assert.deepEqual(raceGuarded.map((r) => r.listing_key), ["kNew"]);
  assert.deepEqual(missing.map((r) => r.listing_key), ["kOld"]);
});

test("a row with no updated_at is still judged", () => {
  const { missing } = diffCandidates([row("k1", "Active", null)], feed([]), SCAN_START);
  assert.equal(missing.length, 1);
});

test("status mismatches are reported but never counted as missing", () => {
  const cands = [row("k1", "Active"), row("k2", "Pending"), row("k3", "Active Under Contract")];
  const { missing, statusMismatch } = diffCandidates(
    cands,
    feed([["k1", "Pending"], ["k2", "Pending"], ["k3", "Active"]]),
    SCAN_START,
  );
  assert.equal(missing.length, 0);
  assert.deepEqual(
    statusMismatch.map((m) => [m.candidate.listing_key, m.candidate.standard_status, m.feedStatus]),
    [["k1", "Active", "Pending"], ["k3", "Active Under Contract", "Active"]],
  );
});

test("status decision: real off-market RESO statuses pass through", () => {
  for (const s of ["Withdrawn", "Expired", "Canceled", "Closed", "Hold"]) {
    assert.equal(decideNewStatus(s), s);
  }
});

test("status decision: Deleted, null, empty and missing all become Off Market", () => {
  assert.equal(decideNewStatus("Deleted"), OFF_MARKET_STATUS);
  assert.equal(decideNewStatus(null), OFF_MARKET_STATUS);
  assert.equal(decideNewStatus(undefined), OFF_MARKET_STATUS);
  assert.equal(decideNewStatus(""), OFF_MARKET_STATUS);
  assert.equal(OFF_MARKET_STATUS, "Off Market");
});

test("status decision: a live lookup status leaves the row untouched", () => {
  for (const s of ["Active", "Active Under Contract", "Pending", "Coming Soon"]) {
    assert.equal(decideNewStatus(s), null);
  }
});

test("planMissing uses the lookup, counts still-active rows, and defaults unreturned keys to Off Market", () => {
  const missing = [row("kW"), row("kD", "Pending"), row("kGone"), row("kLive")];
  const lookup = new Map([
    ["kW", "Withdrawn"],
    ["kD", "Deleted"],
    ["kLive", "Active"],
    // kGone not returned by the lookup at all
  ]);
  const { toMark, stillActive } = planMissing(missing, lookup);
  assert.deepEqual(
    toMark.map((p) => [p.candidate.listing_key, p.oldStatus, p.newStatus, p.feedStatus]),
    [
      ["kW", "Active", "Withdrawn", "Withdrawn"],
      ["kD", "Pending", "Off Market", "Deleted"],
      ["kGone", "Active", "Off Market", null],
    ],
  );
  assert.deepEqual(stillActive.map((p) => p.candidate.listing_key), ["kLive"]);
});

test("planMissing with an empty lookup (Canopy) marks everything Off Market", () => {
  const { toMark, stillActive } = planMissing([row("a"), row("b", "Pending")], new Map());
  assert.equal(stillActive.length, 0);
  assert.deepEqual(toMark.map((p) => p.newStatus), ["Off Market", "Off Market"]);
});

test("guard: feed count under half the local candidates aborts, even with force", () => {
  const g = evaluateGuards({ localCount: 3000, feedCount: 1400, missingCount: 100 });
  assert.equal(g.abort, true);
  assert.match(g.reason, /feed returned 1400/);
  assert.equal(evaluateGuards({ localCount: 3000, feedCount: 1400, missingCount: 100, force: true }).abort, true);
  assert.equal(evaluateGuards({ localCount: 3000, feedCount: 0, missingCount: 3000, force: true }).abort, true);
});

test("guard: more than half missing aborts unless forced", () => {
  const g = evaluateGuards({ localCount: 1000, feedCount: 900, missingCount: 501 });
  assert.equal(g.abort, true);
  assert.match(g.reason, /force:true/);
  const forced = evaluateGuards({ localCount: 1000, feedCount: 900, missingCount: 501, force: true });
  assert.equal(forced.abort, false);
  assert.equal(forced.reason, null);
  assert.ok(forced.warnings.some((w) => /force:true/.test(w)));
});

test("guard: exactly half missing, a normal run, and an empty table do not abort", () => {
  assert.equal(evaluateGuards({ localCount: 1000, feedCount: 900, missingCount: 500 }).abort, false);
  assert.equal(evaluateGuards({ localCount: 3013, feedCount: 2400, missingCount: 700 }).abort, false);
  assert.equal(evaluateGuards({ localCount: 0, feedCount: 0, missingCount: 0 }).abort, false);
});

test("guard: still-active lookups are a warning only", () => {
  const g = evaluateGuards({ localCount: 100, feedCount: 100, missingCount: 5, lookupStillActive: 2 });
  assert.equal(g.abort, false);
  assert.equal(g.warnings.length, 1);
  assert.match(g.warnings[0], /still live/);
});

test("restore: only Off Market rows back in the active set are restored, to the feed's status", () => {
  const rows = [
    { listing_key: "k1", listing_id: "1", standard_status: "Off Market" },
    { listing_key: "k2", listing_id: "2", standard_status: "Off Market" },
    { listing_key: "k3", listing_id: "3", standard_status: "Withdrawn" },
    { listing_key: "k4", listing_id: "4", standard_status: "Off Market" },
  ];
  const out = findRestoreCandidates(rows, feed([["k1", "Pending"], ["k3", "Active"], ["k4", "Active"]]));
  assert.deepEqual(out, [
    { listing_key: "k1", listing_id: "1", newStatus: "Pending" },
    { listing_key: "k4", listing_id: "4", newStatus: "Active" },
  ]);
});

test("groupByStatusPair groups keys by old and new status", () => {
  const { toMark } = planMissing(
    [row("a"), row("b"), row("c", "Pending"), row("d")],
    new Map([["d", "Expired"]]),
  );
  const groups = groupByStatusPair(toMark);
  assert.deepEqual(groups, [
    { oldStatus: "Active", newStatus: "Off Market", keys: ["a", "b"] },
    { oldStatus: "Pending", newStatus: "Off Market", keys: ["c"] },
    { oldStatus: "Active", newStatus: "Expired", keys: ["d"] },
  ]);
});

test("chunk splits into fixed-size batches", () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunk([], 100), []);
});
