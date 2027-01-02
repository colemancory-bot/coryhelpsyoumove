// The skyline and sun block must never claim a view or a time it cannot back up
// (sunview.js). Terrain here is made up, so the tests need no network.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
await import("../sunview.js");
const { states, _: S } = globalThis.SunView;
const REF = [[720, 30.74, 171.74], [960, 13.17, 228.16]];
const LAT = 35.4, LNG = -83.2;

// Tiles from a height function of (km east, km north) of the home.
function land(h) {
  const t = {};
  for (const key of S.need(LAT, LNG)) {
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
  assert.equal(S.agree([480, 484, 490, 478, 482]), 480);
  assert.equal(S.agree([480, 484, 520, 478, 482]), null);
  assert.equal(S.agree([480, null, 484, 482, 481]), null);
  assert.equal(S.agree([null, null]), null);
});

test("sun position matches an astronomy library (astral) within 0.1 degrees", () => {
  // Sylva, NC, December 21 2027, noon and 4:00 pm Eastern.
  for (const [min, el, az] of REF) {
    const p = S.sunAt(35.37, -83.22, "winter", min);
    assert.ok(Math.abs(p.el - 0.45 - el) < 0.1 && Math.abs(p.az - az) < 0.1, `${min}: ${p.el} ${p.az}`);
  }
});

test("a home in a hole shows nothing; one above far ridges does", async () => {
  const hole = (e, n) => 800 + Math.min(400, Math.hypot(e, n) * 500);
  assert.equal(await S.build(land(hole), LAT, LNG), null);
  // Open ground falling away, with a ridge 10 km to the west.
  const ridge = (e) => (e < -9 && e > -12 ? 1500 : Math.abs(e) < 0.3 ? 900 : 850);
  const s = await S.build(land(ridge), LAT, LNG);
  assert.ok(s && s.face > 225 && s.face < 315, `faces ${s && s.face}`);
  const flat = S.sunDay(LAT, LNG, "spring", new Float32Array(720)), d = s.sun.spring;
  assert.ok(d.down < flat.down - 10, "the ridge brings sunset forward");
});

test("missing terrain shows nothing", async () => {
  const t = land(() => 900);
  delete t[Object.keys(t).filter((k) => k.startsWith("11/"))[4]];
  assert.equal(await S.build(t, LAT, LNG), null);
});

test("app.js starts it only with coordinates and a stated view, and stops it on close", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const w = app.slice(app.indexOf("function _lvSkyWatch"), app.indexOf("function _lvAsk"));
  assert.match(w, /!lat \|\| !lng/);
  assert.match(w, /mountain\|long range/);
  assert.match(app, /_lv\.sky\.destroy\(\)/);
});

test("every named peak parses", () => {
  assert.ok(S.PEAKS.length > 1000);
  for (const p of S.PEAKS) assert.ok(p[0] && p[1] > 34 && p[1] < 37 && p[2] < -82 && p[2] > -85 && p[3] >= 1000 && p[3] < 2100, p.join());
});
