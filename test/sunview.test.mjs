// The skyline and sun block must never claim a view or a time it cannot back up
// (sunview.js, scripts/skyline-build.js). Terrain here is made up, so the tests need no network.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
await import("../sunview.js");
import { createRequire } from "node:module";
const { states, pin, _: S } = globalThis.SunView;
const B = createRequire(import.meta.url)("../scripts/skyline-build.js");
const REF = [[720, 30.74, 171.74], [960, 13.17, 228.16]];
const LAT = 35.4, LNG = -83.2;

// Tiles from a height function of (km east, km north) of the home.
function land(h) {
  const t = {};
  for (const key of B.need(LAT, LNG)) {
    const [z, x, y] = key.split("/").map(Number), a = (t[key] = new Float32Array(65536)), n = 256 * 2 ** z;
    for (let j = 0; j < 256; j++) for (let i = 0; i < 256; i++) {
      const lon = ((x * 256 + i + 0.5) / n) * 360 - 180;
      const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y * 256 + j + 0.5)) / n))) * 180) / Math.PI;
      a[j * 256 + i] = h((lon - LNG) * 90.8, (lat - LAT) * 111.2);
    }
  }
  return t;
}

test("only a stated mountain or long range view qualifies", () => {
  for (const v of ["", null, "Short Range View", "Water", "City, Golf Course", "Year Round", "Winter", "Valley"]) assert.equal(states(v), "");
  assert.equal(states("Long Range, Mountain(s)"), "yes");
  assert.equal(states("Mountain(s), Winter"), "winter");
  assert.equal(states("Long Range View, View-Winter, Year Round View"), "yes");
});

test("a time is given only when the points around the pin agree", () => {
  assert.equal(B.agree([480, 484, 490, 478, 482]), 480);
  assert.equal(B.agree([480, 484, 520, 478, 482]), null);
  assert.equal(B.agree([480, null, 484, 482, 481]), null);
  assert.equal(B.agree([null, null]), null);
});

test("sun position matches an astronomy library (astral) within 0.1 degrees", () => {
  // Sylva, NC, December 21 2027, noon and 4:00 pm Eastern.
  for (const [min, el, az] of REF) {
    const p = S.sunAt(35.37, -83.22, "winter", min);
    assert.ok(Math.abs(p.el - 0.45 - el) < 0.1 && Math.abs(p.az - az) < 0.1, `${min}: ${p.el} ${p.az}`);
  }
});

// Tree map: height in metres from (m east, m north) of the home.
function wood(h) {
  const r = 430, w = 2 * r + 1, out = new Uint8Array(w * w);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) out[y * w + x] = h(x - r, r - y);
  return { out, w, r, step: 1 };
}
// Open ground falling away, with a ridge 10 km to the west.
const west = (e) => (e < -9 && e > -12 ? 1500 : Math.abs(e) < 0.3 ? 900 : 850);
const bare = wood(() => 0);

test("a home in a hole shows nothing", async () => {
  const s = await B.build(LAT, LNG, "yes", false, land((e, n) => 800 + Math.min(400, Math.hypot(e, n) * 500)), bare);
  assert.deepEqual(s, { shown: false, why: "land" });
});

test("open land and no trees: shown, facing the ridge, sunset brought forward", async () => {
  const s = await B.build(LAT, LNG, "yes", false, land(west), bare);
  assert.ok(s.shown && s.face > 225 && s.face < 315, `faces ${s.face}`);
  const flat = S.sunDay(LAT, LNG, "spring", new Float32Array(720));
  assert.ok(s.sun.spring.down < flat.down - 10);
  assert.equal(S.unpack(s.angles).length, 8);
});

test("tall trees all round hide it; trees on the far side do not", async () => {
  const ring = wood((e, n) => (Math.hypot(e, n) > 45 ? 25 : 0)), t = land(west);
  assert.deepEqual(await B.build(LAT, LNG, "yes", false, t, ring), { shown: false, why: "trees" });
  assert.equal((await B.build(LAT, LNG, "yes", false, t, wood((e) => (e > 45 ? 25 : 0)))).shown, true);
  assert.equal((await B.build(LAT, LNG, "", true, t, ring)).shown, true, "an override in skyline-overrides.json wins");
});

test("missing terrain shows nothing", async () => {
  const t = land(() => 900);
  delete t[Object.keys(t).filter((k) => k.startsWith("11/"))[4]];
  assert.deepEqual(await B.build(LAT, LNG, "yes", false, t, bare), { shown: false, why: "terrain missing" });
});

test("a moved or hidden map pin no longer matches its drawing", () => {
  assert.equal(pin(35.39687, -83.21979), pin(35.396871, -83.219791));
  assert.notEqual(pin(35.3969, -83.2198), pin(35.397, -83.2198));
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const w = app.slice(app.indexOf("function _lvSkyWatch"), app.indexOf("function _lvAsk"));
  assert.match(w, /!lat \|\| !lng/);
  assert.match(app, /_lv\.sky\.destroy\(\)/);
});

test("the published files match the index", () => {
  const dir = new URL("../skyline/", import.meta.url), ix = JSON.parse(readFileSync(new URL("index.json", dir), "utf8"));
  const files = readdirSync(dir).filter((f) => f !== "index.json").map((f) => f.slice(0, -5)).sort();
  assert.deepEqual(files, Object.keys(ix).sort());
});

test("every named peak parses", () => {
  assert.ok(B.PEAKS.length > 1000);
  for (const p of B.PEAKS) assert.ok(p[0] && p[1] > 34 && p[1] < 37 && p[2] < -82 && p[2] > -85 && p[3] >= 1000 && p[3] < 2100, p.join());
});

test("trees are drawn only where the tree map has them, at its height or lower, standing on the real ground", async () => {
  // A hill rising to the west with woods on it; open, falling ground to the east.
  const t = land((e, n) => 900 - e * 200 + (e < -9 && e > -12 ? 900 : 0));
  const s = await B.build(LAT, LNG, "", true, t, wood((e) => (e < -60 ? 20 : 0)));
  const n = S.near(s.near), all = S.plant(n).flat();
  assert.ok(S.at(n.ground[8], 270) > 5 && S.at(n.ground[8], 90) < -5, "the hill rises behind and falls in front");
  assert.ok(all.length > 50 && s.ft > 2900 && s.ft < 3000);
  for (const q of all) {
    const a = ((q.a % 360) + 360) % 360;
    assert.ok(a > 180 && a < 360, `tree at ${a}`);
    const h = q.d * (Math.tan((q.top * Math.PI) / 180) - Math.tan((q.base * Math.PI) / 180));
    assert.ok(h > 0 && h < 34, `height ${h}`);
  }
});
