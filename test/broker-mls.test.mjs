// broker-mls: AFK Broker's read-only door to the MLS tables. The handler gets
// its database client passed in, so these run it whole under Node against a
// recorder that notes every query-builder call and answers with canned rows.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHandler } from "../supabase/functions/broker-mls/handler.ts";
import { parcelNumbers, searchWords, DETAIL_SELECT, SUMMARY_SELECT } from "../supabase/functions/broker-mls/helpers.ts";

const KEY = "k".repeat(20) + "0123456789abcdef";
const R2 = "https://pub-bfc65eba3b4f4bec8ca241aab44da702.r2.dev/";

// answer(query) returns {rows} or {error}; every call is kept in db.queries.
function fakeDb(answer = () => ({ rows: [] })) {
  const queries = [];
  return {
    queries,
    from(table) {
      const q = { table, calls: [] };
      queries.push(q);
      const proxy = new Proxy({}, {
        get(_, name) {
          if (name === "then") {
            const { rows = [], error = null } = answer(q) || {};
            const p = Promise.resolve({ data: error ? null : rows, error });
            return p.then.bind(p);
          }
          return (...args) => { q.calls.push([name, ...args]); return proxy; };
        },
      });
      return proxy;
    },
  };
}
const call = (q, name, column) => q.calls.filter((c) => c[0] === name && (column === undefined || c[1] === column));
const select = (q) => call(q, "select")[0][1];

const post = (body, headers = { "x-broker-key": KEY }) =>
  new Request("http://x/broker-mls", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
async function run(body, answer) {
  const db = fakeDb(answer);
  const res = await createHandler({ key: KEY, db })(post(body));
  return { status: res.status, body: await res.json(), headers: res.headers, queries: db.queries };
}

const CSAR_ROW = {
  listing_key: "nav1", listing_id: "26049180", originating_system_name: "Carolina Smokies AOR",
  standard_status: "Active", list_price: 489000, close_price: null,
  full_address: "32 Moss Creek Rd", street_number: "32", street_name: "Moss Creek Rd", street_suffix: "", unit_number: "",
  city: "Sylva", state_or_province: "NC", postal_code: "28779", county_or_parish: "Jackson",
  property_type: "Residential", property_sub_type: "Cabin,Residential",
  bedrooms_total: 3, bathrooms_total_integer: 3, bathrooms_half: 1, living_area: 2100, lot_size_acres: 4.69, year_built: 1998,
  restrictions: ["Restrictions on Record: 562/670"], association_fee: null, days_on_market: 0,
  list_agent_full_name: "Pat Agent", list_office_name: "Some Realty", modification_timestamp: "2026-12-22T12:00:00+00:00",
  internet_address_display_yn: true, x_parcel: "7642-83-1234, 7642-83-5678", x_subdivision: "Moss Creek",
  latitude: 35.37, longitude: -83.22, public_remarks: "A cabin.", association_fee_frequency: "",
  water_source: ["Well"], sewer: ["Septic Tank"], heating: ["Heat Pump"], zoning: "", view: ["Mountain(s)"],
  waterfront_features: ["Creek"], tax_annual_amount: 1200, list_date: "2026-12-01", close_date: null,
  private_remarks: "Gate code 1234", showing_instructions: "Call first", showing_contact_name: "Pat", showing_contact_phone: "8285550100",
  showing_contact_type: "Agent", lock_box_type: "Combo", lock_box_location: "Front door", lock_box_serial_number: "777",
  occupant_type: "Vacant", list_agent_phone: "8285550101", list_agent_email: "pat@example.com", list_office_phone: "8285550102",
  appliances: ["Refrigerator", "Washer/Dryer"], association_name: "Moss Creek POA", x_furnished: ["Partially"], x_exclusions: "Porch swing", x_gas: ["Propane Tank: Leased"],
  x_inclusions: ["Refrigerator", "Range"], x_road_surface: ["Gravel"], x_road_upkeep: null, x_road_upkeep_csar: "Private",
  x_restriction_note: null, x_restriction_note_csar: "562/670",
};
const CANOPY_ROW = {
  ...CSAR_ROW, listing_key: "CAR99", listing_id: "CAR4447445", originating_system_name: "carolina",
  standard_status: "Closed", close_price: 480000, close_date: "2026-11-02",
  street_name: "Moss", street_suffix: "Road", full_address: "32 Moss Road Unit 4", unit_number: "4",
  property_type: "Land", property_sub_type: "Acreage",
  bedrooms_total: 0, bathrooms_total_integer: 0, bathrooms_half: 0, living_area: null, year_built: null,
  restrictions: ["No Restrictions"], association_fee: 250, association_fee_frequency: "Annually",
  x_parcel: "7642831234", x_subdivision: "None", x_inclusions: null,
  // Canopy has no Gas field, and the syncs store "" and [] for nothing.
  appliances: [], association_name: "", x_furnished: null, x_exclusions: null, x_gas: null,
  x_road_surface: "Paved,Gravel", x_road_upkeep: ["Private Maintained Road"], x_road_upkeep_csar: null,
  x_restriction_note: "See deed", x_restriction_note_csar: null,
  // mls-sync does not fill these for Canopy; the raw keys do.
  private_remarks: "", showing_instructions: "", showing_contact_name: "", showing_contact_phone: "", showing_contact_type: "",
  lock_box_type: "", lock_box_location: "", lock_box_serial_number: "", occupant_type: "",
  x_private_remarks: "Seller motivated", x_showing_instructions: ["Showing Service", "Sign"], x_lock_box_type: ["Combination"],
};
const PHOTOS = [
  { listing_key: "nav1", local_url: "https://media.mlsgrid.com/x/1.jpg" },
  { listing_key: "nav1", local_url: `${R2}listings/26049180/a.jpg` },
  { listing_key: "nav1", local_url: `${R2}listings/26049180/b.jpg` },
];
const listingsAnswer = (row) => (q) => ({ rows: q.table === "mls_media" ? PHOTOS : [row] });

// ── Auth ──
test("a server key that is unset or short is 503, whatever the caller sends", async () => {
  for (const key of ["", "short", "x".repeat(31), " ".repeat(40)]) {
    const db = fakeDb();
    for (const sent of [key, "", KEY]) {
      const res = await createHandler({ key, db })(post({ action: "search", town: "Sylva" }, { "x-broker-key": sent }));
      assert.equal(res.status, 503);
      assert.equal((await res.json()).error, "not_configured");
    }
    assert.equal(db.queries.length, 0);
  }
});

test("a missing or wrong key is 401 before the body is read", async () => {
  for (const headers of [{}, { "x-broker-key": "wrong" }, { "x-broker-key": KEY.slice(0, -1) + "X" }, { Authorization: `Bearer ${KEY}` }]) {
    const db = fakeDb();
    const req = post("not json", headers);
    const res = await createHandler({ key: KEY, db })(req);
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error, "unauthorized");
    assert.equal(req.bodyUsed, false);
    assert.equal(db.queries.length, 0);
  }
});

test("the right key gets in; no CORS headers, never cached", async () => {
  const r = await run({ action: "search", town: "Sylva" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { listings: [], more: false });
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal([...r.headers.keys()].some((h) => h.startsWith("access-control")), false);
});

test("only POST: a browser preflight gets 405 and no CORS headers", async () => {
  for (const method of ["GET", "OPTIONS", "PUT"]) {
    const res = await createHandler({ key: KEY, db: fakeDb() })(new Request("http://x/", { method, headers: { "x-broker-key": KEY } }));
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  }
});

// ── Validation ──
test("bad requests are 400 and never reach the database", async () => {
  const s = (o) => ({ action: "search", town: "Sylva", ...o });
  const bad = [
    "not json", "[]", "null", {}, { action: "delete", listingKey: "a" }, { action: "search" }, { action: "search", limit: 5 },
    s({ limit: 0 }), s({ limit: 51 }), s({ limit: 1.5 }), s({ limit: "20" }), s({ offset: -1 }), s({ offset: 501 }),
    s({ sort: "random" }), s({ type: "castle" }), s({ statuses: ["Deleted"] }), s({ statuses: "Active" }),
    s({ minPrice: -1 }), s({ minPrice: "1" }), s({ maxPrice: 1e12 }), s({ minPrice: 5, maxPrice: 4 }), s({ minAcres: 5, maxAcres: 4 }),
    s({ pins: ["7642-83-1234"] }), s({ pins: ["1"] }), s({ pins: Array(6).fill("7642831234") }), s({ pins: [7642831234] }),
    s({ q: 5 }), s({ q: "x".repeat(201) }), s({ q: "%%% ,,()" }), s({ q: "a ".repeat(13) }),
    s({ road: "CREEK" }), s({ road: ["%"] }), s({ road: Array(11).fill("CREEK") }), s({ subdivision: [""] }),
    s({ surprise: true }), { action: "search", town: "Sylva,Dillsboro" }, { action: "search", county: 'Jackson")' }, { action: "search", listingId: "a,b" },
    { action: "get" }, { action: "get", listingKey: "a", listingId: "b" }, { action: "get", listingKey: "a.b" }, { action: "get", listingId: 5 },
    { action: "get", listingKey: "a", extra: 1 },
  ];
  for (const body of bad) {
    const r = await run(body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.error, "bad_request");
    assert.equal(r.queries.length, 0);
  }
});

test("parcel, subdivision and off-market searches need an indexed narrowing filter", async () => {
  for (const f of [{ pins: ["7642831234"] }, { subdivision: ["Moss"] }, { q: "moss", statuses: ["Closed"] }, { type: "land", statuses: ["Active", "Expired"] }]) {
    assert.equal((await run({ action: "search", ...f })).status, 400, JSON.stringify(f));
    for (const narrow of [{ town: "Sylva" }, { county: "Jackson County" }, { listingId: "car1" }]) {
      assert.equal((await run({ action: "search", ...f, ...narrow })).status, 200);
    }
  }
});

// ── Injection ──
test("search text is cut to letters and digits", () => {
  assert.deepEqual(searchWords(`a%b_c*d,e)f(g"h'i\\j.k:l`), "abcdefghijkl".split(""));
  assert.deepEqual(searchWords("O'Brien's Peña Rd #4"), ["O", "Brien", "s", "Peña", "Rd", "4"]);
});

test("PostgREST syntax in q, road and subdivision never reaches a filter", async () => {
  const evil = `x),mlg_can_view.is.false,or(a.eq."1"%_\\*`;
  const r = await run({ action: "search", town: "Sylva", q: evil, road: [evil], subdivision: [evil] });
  assert.equal(r.status, 200);
  const ors = call(r.queries[0], "or").map((c) => c[1]).filter((s) => !s.startsWith("mlg_can_use"));
  const term = /^(full_address|city|listing_id|raw_data->>SubdivisionName)\.ilike\.\*[\p{L}\p{N}*]+\*$/u;
  assert.ok(ors.length > 2);
  for (const s of ors) for (const part of s.split(",")) assert.match(part, term);
});

// ── Query shape ──
const GATES = [
  ["eq", "mlg_can_view", true], ["neq", "property_type", "Residential Lease"], ["neq", "property_type", "Commercial Lease"],
  ["not", "internet_entire_listing_display_yn", "is", false], ["or", "mlg_can_use.is.null,mlg_can_use.cs.{IDX}"],
];
const hasGates = (q) => { for (const g of GATES) assert.ok(q.calls.some((c) => JSON.stringify(c) === JSON.stringify(g)), JSON.stringify(g)); };

test("every read of mls_listings carries the display gates and a row limit", async () => {
  for (const body of [{ action: "search", listingId: "26049180" }, { action: "search", type: "home" }, { action: "get", listingKey: "nav1" }]) {
    const r = await run(body, (q) => ({ rows: q.table === "mls_media" ? [] : [{ ...CSAR_ROW, is_winner: false, address_group_key: "g" }] }));
    assert.equal(r.status, 200);
    for (const q of r.queries) {
      if (q.table === "mls_listings") hasGates(q);
      assert.ok(call(q, "limit").length + call(q, "range").length > 0);
      assert.equal(q.calls.some((c) => ["insert", "update", "upsert", "delete", "rpc"].includes(c[0])), false);
      assert.equal(call(q, "select")[0].length, 2, "no count option");
    }
  }
});

test("a search with no town or county touches only columns of the covering index", async () => {
  const sql = readFileSync(new URL("../supabase/migrations/20261221000050_mls_bulk_load_covering_indexes.sql", import.meta.url), "utf8");
  const def = sql.slice(sql.indexOf("CREATE INDEX IF NOT EXISTS idx_mls_listings_bulk_winners"));
  const include = def.slice(def.indexOf("INCLUDE (") + 9, def.indexOf(")\n  WHERE") > 0 ? def.indexOf(")\n  WHERE") : def.indexOf("WHERE"));
  const covered = new Set(["listing_key", ...include.replace(/--.*$/gm, "").match(/[a-z_]+/g)]);
  for (const sort of ["newest", "price_low", "price_high", "acres_high"]) {
    for (const type of ["home", "land", "multifamily", "commercial"]) {
      const r = await run({ action: "search", q: "moss creek", road: ["CREEK", "CRK"], type, sort, minPrice: 1, maxPrice: 2, minAcres: 1, maxAcres: 2, minBeds: 1, minBaths: 1.5, minSqft: 1 });
      const q = r.queries[0];
      assert.equal(select(q), "listing_key");
      assert.deepEqual(call(q, "eq", "is_winner"), [["eq", "is_winner", true]]);
      assert.deepEqual(call(q, "in", "standard_status")[0][2], ["Active", "Active Under Contract", "Pending"]);
      for (const c of q.calls) {
        if (["select", "range"].includes(c[0])) continue;
        const columns = c[0] === "or" ? c[1].split(",").map((p) => p.split(".")[0]) : [c[1]];
        for (const col of columns) assert.ok(covered.has(col), `${c[0]} ${col}`);
      }
    }
  }
});

test("limit + 1 keys decide `more`; full rows are read for the page only", async () => {
  const keys = ["a", "b", "c"];
  const r = await run({ action: "search", county: "jackson county", limit: 2, offset: 4 }, (q) => {
    if (q.table === "mls_media") return { rows: [] };
    if (select(q) === "listing_key") return { rows: keys.map((listing_key) => ({ listing_key })) };
    return { rows: ["b", "a"].map((listing_key) => ({ ...CSAR_ROW, listing_key })) };
  });
  assert.deepEqual(call(r.queries[0], "range")[0], ["range", 4, 6]);
  assert.ok(call(r.queries[0], "in", "county_or_parish")[0][2].includes("Jackson"));
  assert.deepEqual(call(r.queries[1], "in", "listing_key")[0][2], ["a", "b"]);
  assert.deepEqual(r.body.listings.map((l) => l.listingKey), ["a", "b"]);
  assert.equal(r.body.more, true);
});

test("off-market rows need not be winners, shown rows still must", async () => {
  const mixed = (await run({ action: "search", town: "sylva", statuses: ["Active", "Closed"] })).queries[0];
  assert.ok(call(mixed, "or").some((c) => c[1] === "is_winner.is.true,standard_status.in.(Closed)"));
  const closed = (await run({ action: "search", town: "sylva", statuses: ["Closed"] })).queries[0];
  assert.equal(JSON.stringify(closed.calls).includes("is_winner"), false);
});

test("the number of a losing twin finds the winner", async () => {
  const r = await run({ action: "search", listingId: "car4447445" }, (q) => {
    if (call(q, "eq", "listing_id").length) return { rows: [{ listing_key: "CAR99", is_winner: false, standard_status: "Active", address_group_key: "g1" }] };
    if (call(q, "eq", "address_group_key").length) return { rows: [{ listing_key: "nav1" }] };
    return { rows: [] };
  });
  assert.deepEqual(call(r.queries[0], "eq", "listing_id")[0], ["eq", "listing_id", "CAR4447445"]);
  assert.deepEqual(call(r.queries[2], "in", "listing_key")[0][2], ["nav1"]);
});

test("parcel numbers match on digits whatever the feed's punctuation, and exactly", async () => {
  assert.deepEqual(parcelNumbers("7642-83-1234, 7642-83-5678"), ["7642831234", "7642835678"]);
  assert.deepEqual(parcelNumbers("7642-83-1234 and 7642-83-5678"), ["7642831234", "7642835678"]);
  assert.deepEqual(parcelNumbers(["0", "N/A", null]), []);
  const r = await run({ action: "search", county: "Jackson", pins: ["7642835678"] }, (q) => {
    if (q.table === "mls_media") return { rows: [] };
    if (select(q).startsWith("listing_key,x_parcel")) {
      return { rows: [{ listing_key: "near", x_parcel: "7642-83-56178" }, { listing_key: "nav1", x_parcel: CSAR_ROW.x_parcel }] };
    }
    return { rows: [CSAR_ROW] };
  });
  assert.ok(call(r.queries[0], "or").some((c) => c[1] === "raw_data->>ParcelNumber.ilike.*7*6*4*2*8*3*5*6*7*8*"));
  assert.ok(call(r.queries[0], "not", "internet_address_display_yn").length, "opted-out rows are not findable by parcel");
  assert.deepEqual(call(r.queries[1], "in", "listing_key")[0][2], ["nav1"]);
  assert.equal(r.body.more, false);
});

// ── Mapping ──
const SUMMARY_KEYS = ["listingKey", "listingId", "mls", "status", "price", "closePrice", "address", "streetNumber", "streetName", "streetSuffix", "unit",
  "town", "state", "zip", "county", "type", "subType", "beds", "bathsFull", "bathsHalf", "sqft", "acres", "yearBuilt", "subdivision", "parcelNumbers",
  "restrictionStatus", "daysOnMarket", "photo", "listAgent", "listOffice", "updatedAt"];
const DETAIL_KEYS = [...SUMMARY_KEYS, "lat", "lng", "remarks", "inclusions", "exclusions", "appliances", "furnished", "gas", "associationName", "restrictions", "restrictionsNote", "hoaFee", "hoaFrequency", "utilities",
  "zoning", "views", "waterfront", "taxAnnual", "listDate", "closeDate", "photos", "office"];

test("a CSAR search result: exactly the contract's fields, no back office data", async () => {
  const r = await run({ action: "search", town: "Sylva" }, listingsAnswer(CSAR_ROW));
  const [l] = r.body.listings;
  assert.deepEqual(Object.keys(l).sort(), [...SUMMARY_KEYS].sort());
  assert.deepEqual(l, {
    listingKey: "nav1", listingId: "26049180", mls: "CSAR", status: "Active", price: 489000, closePrice: null,
    address: "32 Moss Creek Rd", streetNumber: "32", streetName: "Moss Creek Rd", streetSuffix: "", unit: "",
    town: "Sylva", state: "NC", zip: "28779", county: "Jackson", type: "Residential", subType: "Cabin,Residential",
    beds: 3, bathsFull: 2, bathsHalf: 1, sqft: 2100, acres: 4.69, yearBuilt: 1998, subdivision: "Moss Creek",
    parcelNumbers: ["7642831234", "7642835678"], restrictionStatus: "restricted", daysOnMarket: 0,
    photo: `${R2}listings/26049180/a.jpg`, listAgent: "Pat Agent", listOffice: "Some Realty", updatedAt: "2026-12-22T12:00:00+00:00",
  });
  const text = JSON.stringify(r.body);
  for (const secret of ["Gate code", "Call first", "Combo", "Front door", "777", "8285550", "pat@example.com", "mlsgrid"]) assert.equal(text.includes(secret), false, secret);
  for (const column of ["private_remarks", "lock_box", "showing", "occupant", "list_agent_phone", "list_agent_email"]) assert.equal(SUMMARY_SELECT.includes(column), false, column);
});

test("a CSAR detail: back office fields under office, photos from our bucket only", async () => {
  const r = await run({ action: "get", listingKey: "nav1" }, listingsAnswer(CSAR_ROW));
  const l = r.body.listing;
  assert.deepEqual(Object.keys(l).sort(), [...DETAIL_KEYS].sort());
  assert.deepEqual(l.photos, [`${R2}listings/26049180/a.jpg`, `${R2}listings/26049180/b.jpg`]);
  assert.deepEqual(l.utilities, { water: ["Well"], sewer: ["Septic Tank"], heating: ["Heat Pump"], roadSurface: ["Gravel"], roadMaintenance: "Private" });
  assert.equal(l.inclusions, "Refrigerator, Range");
  assert.deepEqual([l.exclusions, l.appliances, l.furnished, l.gas, l.associationName], ["Porch swing", ["Refrigerator", "Washer/Dryer"], "Partially", ["Propane Tank: Leased"], "Moss Creek POA"]);
  assert.equal(l.restrictionsNote, "562/670");
  assert.equal(l.zoning, null);
  assert.deepEqual(l.office, {
    privateRemarks: "Gate code 1234", showingInstructions: "Call first", showingContactName: "Pat", showingContactPhone: "8285550100",
    showingContactType: "Agent", lockBoxType: "Combo", lockBoxLocation: "Front door", lockBoxSerial: "777", occupantType: "Vacant",
    listAgentPhone: "8285550101", listAgentEmail: "pat@example.com", listOfficePhone: "8285550102",
  });
});

test("a Canopy detail: land with no beds, raw-only back office fields, a closed price", async () => {
  const r = await run({ action: "get", listingId: "car4447445" }, listingsAnswer(CANOPY_ROW));
  assert.deepEqual(call(r.queries[0], "eq", "listing_id")[0], ["eq", "listing_id", "CAR4447445"]);
  const l = r.body.listing;
  assert.deepEqual(Object.keys(l).sort(), [...DETAIL_KEYS].sort());
  assert.equal(l.mls, "Canopy");
  assert.equal(l.unit, "4");
  assert.equal(l.closePrice, 480000);
  assert.equal(l.closeDate, "2026-11-02");
  for (const k of ["beds", "bathsFull", "bathsHalf", "sqft", "yearBuilt", "subdivision", "inclusions", "exclusions", "furnished", "associationName"]) assert.equal(l[k], null, k);
  assert.deepEqual([l.appliances, l.gas], [[], []]);
  assert.deepEqual(l.parcelNumbers, ["7642831234"]);
  assert.equal(l.restrictionStatus, "restricted", "an HOA fee counts, as on the site");
  assert.equal(l.hoaFee, 250);
  assert.equal(l.restrictionsNote, "See deed");
  assert.deepEqual(l.utilities.roadSurface, ["Paved", "Gravel"]);
  assert.equal(l.utilities.roadMaintenance, "Private Maintained Road");
  assert.equal(l.office.privateRemarks, "Seller motivated");
  assert.equal(l.office.showingInstructions, "Showing Service, Sign");
  assert.equal(l.office.lockBoxType, "Combination");
  assert.equal(l.office.lockBoxSerial, null);
});

test("a seller who hid the address: no address, coordinates or parcel number", async () => {
  const r = await run({ action: "get", listingKey: "nav1" }, listingsAnswer({ ...CSAR_ROW, internet_address_display_yn: false }));
  const l = r.body.listing;
  assert.deepEqual([l.address, l.streetNumber, l.streetName, l.streetSuffix, l.unit], ["", "", "", "", ""]);
  assert.deepEqual([l.lat, l.lng, l.parcelNumbers], [null, null, []]);
  assert.equal(l.town, "Sylva");
});

test("raw_data is never selected whole, nor returned; occupant name and phone are not read", async () => {
  for (const s of [SUMMARY_SELECT, DETAIL_SELECT]) {
    for (const column of s.split(",")) {
      if (column.includes("raw_data")) assert.match(column, /^x_[a-z_]+:raw_data->\w+$/);
    }
    assert.doesNotMatch(s, /occupant_name|occupant_phone|OccupantName|OccupantPhone|OwnerName|media_url|\*/);
  }
  for (const body of [{ action: "search", town: "Sylva" }, { action: "get", listingKey: "nav1" }]) {
    const r = await run(body, listingsAnswer({ ...CSAR_ROW, raw_data: { OwnerName: "Hidden Owner" }, occupant_name: "Hidden Tenant" }));
    assert.doesNotMatch(JSON.stringify(r.body), /raw_data|Hidden|x_parcel/);
  }
});

// ── Failures ──
test("no matching listing is 404", async () => {
  const r = await run({ action: "get", listingKey: "nope" });
  assert.equal(r.status, 404);
  assert.equal(r.body.error, "not_found");
});

test("a statement timeout is 504, any other database error 500, and nothing private is logged", async (t) => {
  const logged = [];
  t.mock.method(console, "error", (...a) => logged.push(a.join(" ")));
  for (const [code, status, error] of [["57014", 504, "timeout"], ["PGRST003", 504, "timeout"], ["42703", 500, "failed"]]) {
    for (const body of [{ action: "search", town: "Sylva", q: "secretroad" }, { action: "get", listingKey: "nav1" }]) {
      const r = await run(body, () => ({ error: { code, message: "internal detail secretroad" } }));
      assert.equal(r.status, status);
      assert.equal(r.body.error, error);
      assert.doesNotMatch(JSON.stringify(r.body), /internal detail/);
    }
  }
  assert.equal(logged.length, 6);
  for (const line of logged) assert.doesNotMatch(line, /secretroad|internal detail|kkkk/);
});
