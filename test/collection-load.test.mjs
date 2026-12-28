// A collection link and an AFK Broker search fetch their own rows, not the catalog.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const method = (name) => {
  const m = app.match(new RegExp(`\\n  ${name}: (function[\\s\\S]*?\\n  \\})`));
  assert.ok(m, name);
  return m[1];
};
const fn = (name) => app.match(new RegExp(`\\nfunction ${name}\\([\\s\\S]*?\\n\\}`))[0];

const row = (id, more = {}) => ({ listing_id: id, listing_key: "K" + id, is_winner: true, address_group_key: null, ...more });

function load(rows, media) {
  const reads = [];
  const from = (table) => {
    const eq = {}, ins = {};
    const q = {
      select: () => q, neq: () => q,
      eq: (c, v) => { eq[c] = v; return q; },
      in: (c, v) => { ins[c] = v; return q; },
      then: (ok, bad) => {
        reads.push({ table, eq, ins });
        const data = (table === "mls_media" ? media : rows).filter((r) =>
          Object.entries(ins).every(([c, v]) => c === "standard_status" || v.includes(r[c.replace(/"/g, "")])) && (!eq.is_winner || r.is_winner));
        return Promise.resolve({ data }).then(ok, bad);
      },
    };
    return q;
  };
  const grid = { enabled: true, mapListing: (r) => ({ mlsId: r.listing_id, listingKey: r.listing_key }), _mediaUrl: (m) => m.local_url || "" };
  const fetchByIds = new Function("MLS_GRID", "_sb", `return (${method("fetchByIds")});`)(grid, { from });
  return { fetchByIds, reads };
}

test("fetchByIds: the ids' order, covers, and the winner in place of its duplicate", async () => {
  const { fetchByIds, reads } = load(
    [row("1"), row("2", { is_winner: false, address_group_key: "g" }), row("CAR2", { address_group_key: "g" }), row("3")],
    [{ listing_key: "K1", order: 1, local_url: "one" }, { listing_key: "K1", order: 0, local_url: "cover" }, { listing_key: "KCAR2", order: 1, local_url: "two" }],
  );
  const got = await fetchByIds(["3", "2", "CAR2", "gone", "1"]);
  assert.deepEqual(got.map((l) => [l.mlsId, l.photo]), [["3", undefined], ["CAR2", "two"], ["1", "cover"]]);
  for (const r of reads.filter((x) => x.table === "mls_listings")) {
    assert.equal(r.eq.mlg_can_view, true);
    assert.deepEqual(r.ins.standard_status, ["Active", "Active Under Contract", "Pending"]);
  }
});

test("the bridge answers AFK Broker only, and takes nothing but MLS numbers", () => {
  const make = (debug) => new Function("_DEBUG", `${app.match(/var _AFK_ORIGINS = .*/)[0]}${fn("_afkOriginOk")}${fn("_afkRequest")}; return { ok: _afkOriginOk, req: _afkRequest };`)(debug);
  const live = make(false);
  assert.equal(live.ok("https://afkbroker.com"), true);
  for (const o of ["http://afkbroker.com", "https://afkbroker.com.evil.io", "https://evil.io", "null", "http://localhost:3334"]) assert.equal(live.ok(o), false, o);
  assert.equal(make(true).ok("http://localhost:3334"), true);
  assert.equal(live.req({ source: "afk", type: "listings", ids: ["<img>", 5, "a,b"] }), null);
  assert.equal(live.req({ source: "x", type: "listings", ids: ["1"] }), null);
  assert.deepEqual(live.req({ source: "afk", type: "listings", ids: ["CAR1", "<b>"], request: 3 }), { ids: ["CAR1"], request: 3 });
});

test("inside AFK Broker, back steps through the site's own pages and never the real history", async () => {
  const own = new Function(`${fn("_ownHistory")}; return _ownHistory;`)();
  const real = [], heard = [];
  const win = { location: { href: "/" }, setTimeout, PopStateEvent: class { constructor(t, o) { this.state = o.state; } }, dispatchEvent: (e) => heard.push(e.state) };
  const never = () => assert.fail("touched the real history");
  const h = { state: null, replaceState(s, t, u) { this.state = s; if (u) win.location.href = u; real.push(u); }, pushState: never, back: never, go: never };
  own(h, win);
  h.pushState({ page: "search" }, "", "#search");
  h.pushState({ page: "prop" }, "", "?listing=1");
  h.back();
  assert.equal(win.location.href, "#search");
  assert.deepEqual(h.state, { page: "search" });
  h.go(-5);
  h.back();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(heard, [{ page: "search" }, null]);
  assert.equal(win.location.href, "/");
});
