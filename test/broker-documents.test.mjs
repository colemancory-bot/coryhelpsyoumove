// Documents for AFK Broker: broker-mls' "documents" and "document" actions and
// the mls-documents function behind them. The real mls-documents index.ts runs
// here, with stand-ins for Deno, supabase-js and MLS Grid, so most tests go
// through both functions.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createHandler } from "../supabase/functions/broker-mls/handler.ts";

const KEY = "k".repeat(20) + "0123456789abcdef";
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (claims) => `${b64({ alg: "HS256" })}.${b64(claims)}.sig`;
const ANON = jwt({ role: "anon" });
const ADMIN = jwt({ role: "authenticated", sub: "admin" });
const VISITOR = jwt({ role: "authenticated", sub: "visitor" });
const MEDIA_URL = "https://media.mlsgrid.com/token=SECRETTOKEN&expires=1&id=9/docs/CAR9/file.pdf";
const LEAK = /mlsgrid|SECRETTOKEN|GRIDTOKEN|MediaURL|k{20}/i;

// ── Stand-ins ──
let world; // reset before each test
const respond = (q) => world.answer(q);
function from(table) {
  const q = { table, calls: [] };
  world.queries.push(q);
  const proxy = new Proxy({}, {
    get(_, name) {
      if (name === "then") {
        const rows = respond(q) || [];
        const single = q.calls.some((c) => c[0] === "maybeSingle");
        const p = Promise.resolve({ data: single ? rows[0] ?? null : rows, error: null });
        return p.then.bind(p);
      }
      return (...args) => { q.calls.push([name, ...args]); return proxy; };
    },
  });
  return proxy;
}
globalThis.__supabase = {
  from,
  auth: { getUser: async (t) => ({ data: { user: { id: t === ADMIN ? "admin" : "visitor" } }, error: null }) },
  storage: {
    from: () => ({
      createSignedUrl: async (path) => ({ data: { signedUrl: `https://proj.supabase.co/storage/v1/object/sign/mls-documents/${path}?token=ours` }, error: null }),
      upload: async (path) => { world.uploads.push(path); return { error: null }; },
      remove: async () => ({}),
    }),
  },
};
registerHooks({
  resolve: (spec, ctx, next) => spec.startsWith("https://esm.sh/@supabase/")
    ? { url: "data:text/javascript,export const createClient = () => globalThis.__supabase", format: "module", shortCircuit: true }
    : next(spec, ctx),
});
async function loadMlsDocuments(env, tag) {
  let handler;
  globalThis.Deno = { env: { get: (k) => env[k] }, serve: (h) => { handler = h; } };
  await import(`../supabase/functions/mls-documents/index.ts?${tag}`);
  return handler;
}
const ENV = { MLS_GRID_TOKEN: "GRIDTOKEN", SUPABASE_URL: "https://proj.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "service" };
const mlsDocuments = await loadMlsDocuments({ ...ENV, BROKER_MLS_KEY: KEY }, "set");
const mlsDocumentsUnset = await loadMlsDocuments(ENV, "unset");
const mlsDocumentsShort = await loadMlsDocuments({ ...ENV, BROKER_MLS_KEY: "short" }, "short");

const CANOPY = { listing_id: "CAR900", listing_key: "CAR9", originating_system_name: "carolina", standard_status: "Active", address_group_key: "g1", internet_address_display_yn: true };
const CSAR = { ...CANOPY, listing_id: "26049180", listing_key: "nav1", originating_system_name: "Carolina Smokies AOR" };
const DOCS = [
  { MediaKey: "rpod1", ShortDescription: "Disclosure", LongDescription: "RPOADS", Order: 1, MediaURL: MEDIA_URL, MediaModificationTimestamp: "2026-12-01T00:00:00.000Z", ResourceRecordKey: "7" },
  { MediaKey: "lead1", ShortDescription: "Lead Based Paint", LongDescription: "LBP", Order: 0, MediaURL: MEDIA_URL, MediaModificationTimestamp: null },
];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const realFetch = globalThis.fetch;
const realError = console.error;
const realWarn = console.warn;

beforeEach(() => {
  world = {
    queries: [], uploads: [], grid: [], logs: [], listing: CANOPY, twins: [], saved: [],
    odata: () => json({ value: [{ ListingId: "CAR900", ListingKey: "CAR9", Documents: DOCS }] }),
    media: () => new Response("%PDF-1.7", { headers: { "content-type": "application/pdf" } }),
    answer(q) {
      const has = (name, col) => q.calls.some((c) => c[0] === name && c[1] === col);
      if (q.table === "mls_listings") return has("eq", "address_group_key") ? world.twins : [world.listing].filter(Boolean);
      if (q.table === "profiles") return [{ role: has("eq", "id") && q.calls.some((c) => c[2] === "admin") ? "admin" : "client" }];
      if (q.table === "mls_documents" && q.calls[0][0] === "select") return world.saved;
      return [];
    },
  };
  globalThis.fetch = async (url) => {
    world.grid.push(String(url));
    return String(url).startsWith("https://api.mlsgrid.com/") ? world.odata() : world.media();
  };
  console.error = console.warn = (...a) => world.logs.push(a.join(" "));
});
afterEach(() => {
  // Whatever a test did: no MLS link, token or key in a log or a database write.
  const writes = world.queries.flatMap((q) => q.calls.filter((c) => ["insert", "update", "upsert"].includes(c[0])));
  globalThis.fetch = realFetch; console.error = realError; console.warn = realWarn;
  assert.doesNotMatch(world.logs.join("\n"), LEAK);
  assert.doesNotMatch(JSON.stringify(writes), /SECRETTOKEN|GRIDTOKEN|k{20}/);
});

const request = (body, headers) => new Request("http://x/", { method: "POST", headers, body: JSON.stringify(body) });

// broker-mls, wired to the real mls-documents unless `upstream` replaces it.
async function broker(body, { upstream, headers = { "x-broker-key": KEY }, anonKey = ANON } = {}) {
  const sent = [];
  const handler = createHandler({
    key: KEY, db: { from },
    documentsService: {
      supabaseUrl: "https://proj.supabase.co", anonKey,
      fetch: async (url, init) => {
        sent.push({ url, init, body: JSON.parse(init.body) });
        return upstream ? upstream() : mlsDocuments(new Request(url, { method: init.method, headers: init.headers, body: init.body }));
      },
    },
  });
  const res = await handler(request(body, headers));
  const text = await res.text();
  assert.doesNotMatch(text, LEAK);
  return { status: res.status, body: JSON.parse(text), sent };
}
async function direct(handler, body, headers) {
  const res = await handler(request(body, headers));
  const text = await res.text();
  assert.doesNotMatch(text, LEAK);
  return { status: res.status, body: JSON.parse(text), headers: res.headers };
}

// ── mls-documents: who may call ──
test("mls-documents takes the broker key, and sends that caller no CORS headers", async () => {
  const r = await direct(mlsDocuments, { action: "list", listingId: "CAR900" }, { Authorization: `Bearer ${ANON}`, "x-broker-key": KEY, Origin: "https://coryhelpsyoumove.com" });
  assert.equal(r.status, 200);
  assert.equal(r.body.documents.length, 2);
  assert.equal([...r.headers.keys()].some((h) => h.startsWith("access-control")), false);
});

test("a wrong broker key is 401, even beside an admin's token", async () => {
  for (const wrong of ["", "wrong", KEY.slice(0, -1) + "X"]) {
    const r = await direct(mlsDocuments, { action: "list", listingId: "CAR900" }, { Authorization: `Bearer ${ADMIN}`, "x-broker-key": wrong });
    assert.equal(r.status, 401);
    assert.equal(r.body.code, "unauthorized");
  }
  assert.equal(world.queries.length + world.grid.length, 0);
});

test("an unset or short BROKER_MLS_KEY lets no server in; the admin still gets in", async () => {
  for (const [handler, keys] of [[mlsDocumentsUnset, ["", KEY]], [mlsDocumentsShort, ["short", KEY]]]) {
    for (const key of keys) {
      const r = await direct(handler, { action: "list", listingId: "CAR900" }, { Authorization: `Bearer ${ANON}`, "x-broker-key": key });
      assert.equal(r.status, 503);
      assert.equal(r.body.code, "not_configured");
    }
    assert.equal((await direct(handler, { action: "list", listingId: "CAR900" }, { Authorization: `Bearer ${ADMIN}` })).status, 200);
  }
});

test("without a broker key: admin 200 with CORS, other user 403, anon key or nothing 401", async () => {
  const origin = { Origin: "https://coryhelpsyoumove.com" };
  const list = { action: "list", listingId: "CAR900" };
  const admin = await direct(mlsDocuments, list, { Authorization: `Bearer ${ADMIN}`, ...origin });
  assert.equal(admin.status, 200);
  assert.equal(admin.headers.get("access-control-allow-origin"), "https://coryhelpsyoumove.com");
  assert.deepEqual(admin.body.documents.map((d) => [d.mediaKey, d.stored]), [["lead1", false], ["rpod1", false]]);
  assert.equal((await direct(mlsDocuments, list, { Authorization: `Bearer ${VISITOR}`, ...origin })).status, 403);
  assert.equal((await direct(mlsDocuments, list, { Authorization: `Bearer ${ANON}`, ...origin })).status, 401);
  assert.equal((await direct(mlsDocuments, list, origin)).status, 401);
});

test("a browser preflight is not offered x-broker-key", async () => {
  const res = await mlsDocuments(new Request("http://x/", { method: "OPTIONS", headers: { Origin: "https://coryhelpsyoumove.com" } }));
  assert.equal(res.status, 204);
  assert.doesNotMatch(res.headers.get("access-control-allow-headers"), /broker/i);
});

// ── broker-mls: input ──
test("both actions need the key", async () => {
  for (const headers of [{}, { "x-broker-key": "wrong" }, { Authorization: `Bearer ${ADMIN}` }]) {
    for (const body of [{ action: "documents", listingKey: "CAR9" }, { action: "document", listingKey: "CAR9", mediaKey: "rpod1" }]) {
      const r = await broker(body, { headers });
      assert.equal(r.status, 401);
      assert.equal(r.sent.length + world.queries.length, 0);
    }
  }
});

test("bad document requests are 400 and go nowhere", async () => {
  const doc = (o) => ({ action: "document", listingKey: "CAR9", mediaKey: "rpod1", ...o });
  for (const body of [
    { action: "documents" }, { action: "documents", listingKey: "a", listingId: "b" }, { action: "documents", listingKey: "a.b" },
    { action: "documents", listingKey: "a", mediaKey: "rpod1" }, { action: "documents", listingKey: "a", extra: 1 },
    doc({ mediaKey: undefined }), doc({ mediaKey: "" }), doc({ mediaKey: 5 }), doc({ mediaKey: "../x" }), doc({ mediaKey: "a'b" }),
    doc({ mediaKey: "x".repeat(129) }), doc({ extra: 1 }), doc({ listingId: "CAR900" }), doc({ listingKey: undefined }),
  ]) {
    const r = await broker(body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.error, "bad_request");
    assert.equal(r.sent.length + world.queries.length, 0);
  }
});

// ── Listing and opening ──
test("documents: a Canopy listing's own, in the contract's shape", async () => {
  const r = await broker({ action: "documents", listingId: "car900" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, {
    source: { mls: "Canopy MLS", listingId: "CAR900", listingKey: "CAR9" },
    documents: [
      { mediaKey: "lead1", type: "Lead Based Paint", name: "LBP", order: 0, modified: null },
      { mediaKey: "rpod1", type: "Disclosure", name: "RPOADS", order: 1, modified: "2026-12-01T00:00:00.000Z" },
    ],
  });
  assert.equal(r.sent[0].url, "https://proj.supabase.co/functions/v1/mls-documents");
  assert.equal(r.sent[0].init.headers.Authorization, `Bearer ${ANON}`);
});

test("document: downloads once and answers with a link to our copy", async () => {
  const r = await broker({ action: "document", listingKey: "CAR9", mediaKey: "rpod1" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, {
    url: "https://proj.supabase.co/storage/v1/object/sign/mls-documents/canopy/CAR9/rpod1.pdf?token=ours",
    expiresIn: 300, contentType: "application/pdf",
  });
  assert.deepEqual(world.uploads, ["canopy/CAR9/rpod1.pdf"]);
});

test("a media key of another listing is 404, even when we hold a copy of it", async () => {
  world.saved = [{ media_key: "other1", listing_id: "CAR111", storage_path: "canopy/CAR1/other1.pdf", content_type: "application/pdf" }];
  const r = await broker({ action: "document", listingKey: "CAR9", mediaKey: "other1" });
  assert.equal(r.status, 404);
  assert.equal(r.body.error, "not_found");
  assert.equal(world.uploads.length, 0);
});

test("a listing the display gates hide is 404 and MLS Grid is not asked", async () => {
  world.listing = null;
  for (const body of [{ action: "documents", listingKey: "CAR9" }, { action: "document", listingKey: "CAR9", mediaKey: "rpod1" }]) {
    const r = await broker(body);
    assert.equal(r.status, 404);
    assert.equal(r.sent.length, 0);
  }
  for (const q of world.queries) assert.ok(q.calls.some((c) => c[0] === "eq" && c[1] === "mlg_can_view"));
});

// ── Canopy twin ──
test("a CSAR listing is read from its gated, on-market Canopy twin", async () => {
  world.listing = CSAR;
  world.twins = [CANOPY];
  const r = await broker({ action: "documents", listingId: "26049180" });
  assert.equal(r.body.source.listingId, "CAR900");
  assert.deepEqual(r.sent[0].body, { action: "list", listingId: "CAR900" });
  const twin = world.queries[1].calls;
  assert.ok(twin.some((c) => c[0] === "eq" && c[1] === "mlg_can_view"));
  assert.deepEqual(twin.find((c) => c[0] === "in"), ["in", "standard_status", ["Active", "Active Under Contract", "Pending"]]);
});

test("no Canopy twin: an empty list with no source, and 404 for a file", async () => {
  world.listing = CSAR;
  const list = await broker({ action: "documents", listingKey: "nav1" });
  assert.deepEqual([list.status, list.body], [200, { source: null, documents: [] }]);
  const open = await broker({ action: "document", listingKey: "nav1", mediaKey: "rpod1" });
  assert.deepEqual([open.status, open.body.error], [404, "not_found"]);
  assert.equal(list.sent.length + open.sent.length + world.grid.length, 0);
});

test("a CSAR listing with a hidden address is not matched to a twin", async () => {
  world.listing = { ...CSAR, internet_address_display_yn: false };
  world.twins = [CANOPY];
  assert.equal((await broker({ action: "documents", listingKey: "nav1" })).body.source, null);
});

// ── MLS Grid trouble, through both functions ──
test("MLS Grid down: the last known list, marked stale", async () => {
  world.odata = () => new Response("busy", { status: 429 });
  world.saved = [{ media_key: "rpod1", listing_key: "CAR9", doc_type: "Disclosure", name: "RPOADS", sort_order: 1, last_listed_at: "2026-12-20T00:00:00Z" }];
  const r = await broker({ action: "documents", listingKey: "CAR9" });
  assert.equal(r.status, 200);
  assert.equal(r.body.stale, true);
  assert.deepEqual(r.body.documents.map((d) => d.mediaKey), ["rpod1"]);
});

test("MLS Grid down and nothing known is 502, never an empty list", async () => {
  world.odata = () => new Response("down", { status: 500 });
  const r = await broker({ action: "documents", listingKey: "CAR9" });
  assert.deepEqual([r.status, r.body.error], [502, "mls_unavailable"]);
});

test("a saved copy newer than MLS Grid will allow again is served as stale", async () => {
  world.saved = [{ media_key: "rpod1", listing_id: "CAR900", storage_path: "canopy/CAR9/rpod1.pdf", content_type: "application/pdf", mls_modified: "2026-12-02T00:00:00Z", stored_modified: "2026-12-01T00:00:00Z", downloaded_at: new Date(Date.now() - 60_000).toISOString() }];
  const r = await broker({ action: "document", listingKey: "CAR9", mediaKey: "rpod1" });
  assert.deepEqual([r.status, r.body.stale], [200, true]);
  assert.equal(world.grid.length, 0);
});

test("download failures reach the caller by code", async () => {
  for (const [media, status, error] of [
    [() => new Response("", { status: 429 }), 429, "rate_limited"],
    [() => new Response("<p>", { headers: { "content-type": "text/html" } }), 415, "unsupported_type"],
    [() => new Response("x", { headers: { "content-length": "60000000" } }), 413, "too_large"],
    [() => { throw new Error(`error sending request for url (${MEDIA_URL})`); }, 502, "mls_unavailable"],
  ]) {
    world.media = media;
    const r = await broker({ action: "document", listingKey: "CAR9", mediaKey: "rpod1" });
    assert.deepEqual([r.status, r.body.error], [status, error]);
    assert.ok(r.body.message);
  }
});

// ── broker-mls facing a misbehaving mls-documents ──
test("anything else from mls-documents becomes a plain failure", async () => {
  for (const [upstream, status, error] of [
    [() => json({ code: 401, message: "Invalid JWT" }, 401), 503, "not_configured"],
    [() => json({ code: "not_configured" }, 503), 503, "not_configured"],
    [() => json({ code: "config" }, 500), 503, "not_configured"],
    // The gateway's own 404 (function not deployed) is not a missing document.
    [() => json({ code: "NOT_FOUND", message: "Requested function was not found" }, 404), 500, "failed"],
    [() => json({ code: "storage", error: `see ${MEDIA_URL}` }, 500), 500, "failed"],
    [() => json({ url: MEDIA_URL, expiresIn: 300 }), 500, "failed"],
    [() => new Response("<html>"), 502, "mls_unavailable"],
    [() => { throw new Error("network"); }, 502, "mls_unavailable"],
  ]) {
    const r = await broker({ action: "document", listingKey: "CAR9", mediaKey: "rpod1" }, { upstream });
    assert.deepEqual([r.status, r.body.error], [status, error]);
  }
  const extra = await broker({ action: "documents", listingKey: "CAR9" }, { upstream: () => json({ source: { listingId: "CAR900", MediaURL: MEDIA_URL }, documents: [{ mediaKey: "a", MediaURL: MEDIA_URL }] }) });
  assert.deepEqual(extra.body.documents, [{ mediaKey: "a", type: "", name: "", order: null, modified: null }]);
});

test("a missing anon key is 503 and nothing is sent", async () => {
  for (const anonKey of [""]) {
    const r = await broker({ action: "documents", listingKey: "CAR9" }, { anonKey });
    assert.deepEqual([r.status, r.body.error], [503, "not_configured"]);
    assert.equal(r.sent.length, 0);
  }
});
