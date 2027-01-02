#!/usr/bin/env node
// Decides which listings get the "Skyline and sun" block and draws up their data.
//
//   node scripts/skyline-build.js              new and changed listings only
//   node scripts/skyline-build.js --all        everything again
//   node scripts/skyline-build.js --shown      the ones on the site now, again
//   node scripts/skyline-build.js --only 26049180,CAR4359738   these MLS numbers
//
// Runs every night from .github/workflows/skyline.yml. Writes skyline/index.json (listing
// key -> code of its map pin) and skyline/<key>.json. No packages needed.
//
// The rules. A view is never claimed on our own say:
//   1. The MLS entry lists a mountain or long range view (sunview.js states()).
//   2. The land is open to ridges 4 km or more away.
//   3. Trees leave at least 20 degrees of those ridges clear, at the middle one of five
//      spots (the map pin and 25 m around it).
//   4. Sun times count land and trees. They are given only when the spots 25 m around the
//      pin agree within 30 minutes, and so does the bare land 80 m around it.
// scripts/data/skyline-overrides.json: MLS numbers Cory has checked in person. "off" never
// shows; "on" shows without rules 1 to 3.
//
// Sources: elevation from Terrain Tiles on AWS Open Data. Tree heights from the Meta and
// World Resources Institute 1 m canopy height map (CC BY 4.0), satellite photos mostly from
// 2018 to 2020. Which trees stay green in winter: scripts/data/evergreen.json, from Copernicus
// Sentinel-2 photos taken in January and February. Peak names from USGS GNIS (scripts/data/skyline-peaks.json).
'use strict';
const fs = require('fs'), path = require('path'), zlib = require('zlib');
require('../sunview.js');
const {states, pin, _: {sunDay, at, N, SEASONS, RINGS, GN, TN}} = globalThis.SunView;
const ROOT = path.join(__dirname, '..'), OUT = path.join(ROOT, 'skyline'), DATA = path.join(__dirname, 'data');
const RULES = 1; // raise it to have every listing worked out again
const R = 6371008.8, BEND = 1.17 * 2 * R, RAD = Math.PI / 180, EYE = 4; // metres; light bends over the curve
const LOD = [[13, 2500], [11, 13000], [9, 65000]];       // [tile zoom, out to metres]
const BANDS = [1500, 4000, 9000, 18000, 36000, 65000];   // ridge layers, near to far
const NEAR = 40, TREES = [12, 390];                      // metres; closer than 12 is the home itself
const PEAKS = require('./data/skyline-peaks.json');
const EG = require('./data/evergreen.json'), EGB = zlib.gunzipSync(fs.readFileSync(path.join(DATA, 'evergreen.bin.gz')));
// Does the forest at this point stay green in winter? Off the map: yes, so nothing is drawn bare unproven.
function evergreen(lat, lon){
  const p = px(EG.zoom, lat, lon), x = Math.round(p[0]) - EG.x, y = Math.round(p[1]) - EG.y, i = y * EG.w + x;
  return x < 0 || y < 0 || x >= EG.w || y >= EG.h || !!(EGB[i >> 3] >> (7 - (i & 7)) & 1);
}

// The middle of a set of times when they agree, else null (also when any is missing).
function agree(list){
  var a = list.filter(function(m){ return m != null; }).sort(function(x, y){ return x - y; });
  if(!a.length || a.length < list.length || a[a.length - 1] - a[0] > 30) return null;
  return Math.round(a[a.length >> 1] / 15) * 15;
}
// ---------- Land ----------
function go(lat, lon, az, d){
  var q = d / R, p = lat * RAD, b = az * RAD;
  var a = Math.asin(Math.sin(p) * Math.cos(q) + Math.cos(p) * Math.sin(q) * Math.cos(b));
  return [a / RAD, lon + Math.atan2(Math.sin(b) * Math.sin(q) * Math.cos(p), Math.cos(q) - Math.sin(p) * Math.sin(a)) / RAD];
}
function px(z, lat, lon){
  var n = 256 * Math.pow(2, z), s = Math.sin(lat * RAD);
  return [(lon + 180) / 360 * n - 0.5, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n - 0.5];
}
// Every tile the samples touch, with a small margin for the points around the pin.
function need(lat, lon){
  var out = {};
  LOD.forEach(function(l){
    var z = l[0], r = l[1] + 150, a = px(z, go(lat, lon, 0, r)[0], go(lat, lon, 270, r)[1]), b = px(z, go(lat, lon, 180, r)[0], go(lat, lon, 90, r)[1]);
    var c = px(z, lat, lon), cut = (b[0] - a[0]) / 2 + 2;
    for(var x = Math.floor(a[0] / 256); x <= Math.floor((b[0] + 1) / 256); x++) for(var y = Math.floor(a[1] / 256); y <= Math.floor((b[1] + 1) / 256); y++){
      var dx = Math.max(x * 256 - c[0], 0, c[0] - x * 256 - 256), dy = Math.max(y * 256 - c[1], 0, c[1] - y * 256 - 256);
      if(dx * dx + dy * dy <= cut * cut) out[z + '/' + x + '/' + y] = 1; // skip corners outside the circle
    }
  });
  return Object.keys(out);
}
var last = {}; // the tile read last: nearly every sample is in the same one
function height(tiles, z, lat, lon){
  var p = px(z, lat, lon), x = Math.floor(p[0]), y = Math.floor(p[1]), fx = p[0] - x, fy = p[1] - y;
  function g(i, j){
    var a = i >> 8, b = j >> 8;
    if(last.x !== a || last.y !== b || last.z !== z || last.s !== tiles) last = {x: a, y: b, z: z, s: tiles, t: tiles[z + '/' + a + '/' + b]};
    return last.t ? last.t[(j & 255) * 256 + (i & 255)] : NaN;
  }
  return (g(x, y) * (1 - fx) + g(x + 1, y) * fx) * (1 - fy) + (g(x, y + 1) * (1 - fx) + g(x + 1, y + 1) * fx) * fy;
}
function breathe(){ return new Promise(function(r){ setTimeout(r, 0); }); }
// Directions where a ridge 4 km or more away stands above everything nearer
// (bands 0 and 1 are the land within 4 km).
function open(s){
  var n = s.hor.length, far = [], best = 0, run = 0;
  for(var i = 0; i < n; i++){
    var nr = Math.max(s.layers[0][i], s.layers[1][i]), fr = Math.max(s.layers[2][i], s.layers[3][i], s.layers[4][i], s.layers[5][i]);
    far.push(fr > nr);
  }
  for(i = 0; i < 2 * n; i++){ run = far[i % n] ? run + 1 : 0; if(run > best) best = Math.min(run, n); }
  return {far: far, widest: best * 360 / n};
}
function peaks(s){
  var out = [];
  PEAKS.forEach(function(p){
    var la = s.lat * RAD, lb = p[1] * RAD, dl = (p[2] - s.lon) * RAD;
    var h = Math.pow(Math.sin((lb - la) / 2), 2) + Math.cos(la) * Math.cos(lb) * Math.pow(Math.sin(dl / 2), 2), d = 2 * R * Math.asin(Math.sqrt(h));
    if(d < 1500 || d > 63000) return;
    var az = (Math.atan2(Math.sin(dl) * Math.cos(lb), Math.cos(la) * Math.sin(lb) - Math.sin(la) * Math.cos(lb) * Math.cos(dl)) / RAD + 360) % 360;
    var el = Math.atan2(p[3] - s.elev - EYE - d * d / BEND, d) / RAD, hid = -9;
    s.layers.forEach(function(L, b){ if(BANDS[b] < d * 0.97) hid = Math.max(hid, at(L, az)); });
    // The coarse far tiles round a sharp top off, so look a degree to each side.
    var top = Math.max(at(s.hor, az - 1), at(s.hor, az - 0.5), at(s.hor, az), at(s.hor, az + 0.5), at(s.hor, az + 1));
    if(el > hid + 0.03 && el > at(s.hor, az) - 0.3 && el < top + 0.35) out.push({name: p[0], az: az, el: el, ft: Math.round(p[3] * 3.28084), mi: Math.round(d / 1609.34)});
  });
  // The one that stands tallest in the view comes first.
  return out.sort(function(a, b){ return (b.el + b.ft / 4000) - (a.el + a.ft / 4000); });
}
// ---------- Reading ----------
async function get(url, range, tries = 3){
  for(let i = 1; ; i++){
    try {
      const r = await fetch(url, {headers: range ? {Range: 'bytes=' + range.join('-')} : {}, signal: AbortSignal.timeout(60000)});
      if(!r.ok) throw new Error(r.status + ' ' + url);
      return Buffer.from(await r.arrayBuffer());
    } catch(e){ if(i >= tries) throw e; await new Promise(s => setTimeout(s, 1500 * i)); }
  }
}
// 8 bit RGB(A) PNG to heights.
function png(buf){
  let p = 8, w = 0, h = 0, ch = 3; const parts = [];
  while(p < buf.length){
    const n = buf.readUInt32BE(p), t = buf.toString('latin1', p + 4, p + 8), d = buf.subarray(p + 8, p + 8 + n);
    if(t === 'IHDR'){ w = d.readUInt32BE(0); h = d.readUInt32BE(4); if(d[8] !== 8 || (d[9] !== 2 && d[9] !== 6) || d[12]) throw new Error('unexpected PNG'); ch = d[9] === 6 ? 4 : 3; }
    if(t === 'IDAT') parts.push(d);
    p += n + 12;
  }
  const raw = zlib.inflateSync(Buffer.concat(parts)), s = w * ch; let prev = new Uint8Array(s); const out = new Float32Array(w * h);
  for(let y = 0; y < h; y++){
    const f = raw[y * (s + 1)], row = new Uint8Array(raw.subarray(y * (s + 1) + 1, (y + 1) * (s + 1)));
    for(let i = 0; i < s; i++){
      const a = i >= ch ? row[i - ch] : 0, b = prev[i], c = i >= ch ? prev[i - ch] : 0;
      if(f === 1) row[i] += a; else if(f === 2) row[i] += b; else if(f === 3) row[i] += (a + b) >> 1;
      else if(f === 4){ const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); row[i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
    }
    for(let x = 0; x < w; x++){
      const k = y * w + x; out[k] = row[x * ch] * 256 + row[x * ch + 1] + row[x * ch + 2] / 256 - 32768;
      if(out[k] < -100 || out[k] > 2100) out[k] = k ? out[k - 1] : 0; // a rare bad pixel
    }
    prev = row;
  }
  return out;
}
const tileCache = new Map();
function tile(key){
  if(!tileCache.has(key)) tileCache.set(key, get('https://s3.amazonaws.com/elevation-tiles-prod/terrarium/' + key + '.png').then(png));
  return tileCache.get(key);
}
// Tree heights around a point. The map is one 65536 x 65536 TIFF per zoom 9 map square, one
// deflated row per strip, so only the rows needed are fetched.
const maps = new Map(), SIDE = 65536;
function treeMap(q){
  if(!maps.has(q)) maps.set(q, (async () => {
    const url = 'https://dataforgood-fb-data.s3.amazonaws.com/forests/v1/alsgedi_global_v6_float/chm/' + q + '.tif';
    const h = await get(url, [0, 15]); if(h.toString('latin1', 0, 2) !== 'II') throw new Error('unexpected TIFF');
    const big = h.readUInt16LE(2) === 43, off = big ? Number(h.readBigUInt64LE(8)) : h.readUInt32LE(4);
    const d = await get(url, [off, off + 4095]), n = big ? Number(d.readBigUInt64LE(0)) : d.readUInt16LE(0), T = {};
    for(let i = 0; i < n; i++){
      const e = (big ? 8 : 2) + i * (big ? 20 : 12), type = d.readUInt16LE(e + 2), count = big ? Number(d.readBigUInt64LE(e + 4)) : d.readUInt32LE(e + 4), v = e + (big ? 12 : 8);
      T[d.readUInt16LE(e)] = {type, count, v: type === 3 && count === 1 ? d.readUInt16LE(v) : big ? Number(d.readBigUInt64LE(v)) : d.readUInt32LE(v)};
    }
    if(T[256].v !== SIDE || T[257].v !== SIDE || T[278].v !== 1 || T[317].v !== 2 || ![8, 32946].includes(T[259].v)) throw new Error('tree map layout changed');
    const list = async t => { const z = {3: 2, 4: 4, 16: 8}[t.type], b = await get(url, [t.v, t.v + t.count * z - 1]); return Array.from({length: t.count}, (_, i) => z === 8 ? Number(b.readBigUInt64LE(i * 8)) : z === 4 ? b.readUInt32LE(i * 4) : b.readUInt16LE(i * 2)); };
    return {url, at: await list(T[273]), len: await list(T[279])};
  })());
  return maps.get(q);
}
async function trees(lat, lon){
  const c = px(9, lat, lon).map(v => (v + 0.5) * 256), step = 40075016.686 * Math.cos(lat * RAD) / (SIDE * 512), r = Math.ceil((TREES[1] + 30) / step);
  const w = 2 * r + 1, x0 = Math.floor(c[0]) - r, y0 = Math.floor(c[1]) - r, out = new Uint8Array(w * w);
  for(let qx = Math.floor(x0 / SIDE); qx <= Math.floor((x0 + w) / SIDE); qx++) for(let qy = Math.floor(y0 / SIDE); qy <= Math.floor((y0 + w) / SIDE); qy++){
    let q = ''; for(let i = 8; i >= 0; i--) q += ((qx >> i) & 1) + 2 * ((qy >> i) & 1);
    const m = await treeMap(q), a = Math.max(0, y0 - qy * SIDE), b = Math.min(SIDE, y0 + w - qy * SIDE);
    const from = m.at[a], buf = await get(m.url, [from, m.at[b - 1] + m.len[b - 1] - 1]);
    for(let y = a; y < b; y++){
      const row = zlib.inflateSync(buf.subarray(m.at[y] - from, m.at[y] - from + m.len[y]));
      let v = 0; const lo = x0 - qx * SIDE, hi = Math.min(SIDE, lo + w), o = (y + qy * SIDE - y0) * w;
      for(let x = 0; x < hi; x++){ v = (v + row[x]) & 255; if(x >= lo) out[o + x - lo] = v; }
    }
  }
  return {out, w, r, step};
}

// ---------- Working it out ----------
// Angle of the highest land in each direction, by distance band, from (lat, lon).
function scan(tiles, lat, lon, n){
  const e0 = height(tiles, 13, lat, lon), L = BANDS.map(() => new Float32Array(n).fill(-9)); let whole = e0 === e0;
  for(let i = 0; i < n; i++){
    let d = NEAR, l = 0, b = 0;
    while(d < LOD[2][1]){
      while(d > LOD[l][1]) l++;
      while(d > BANDS[b]) b++;
      const q = go(lat, lon, i * 360 / n, d), v = Math.atan2(height(tiles, LOD[l][0], q[0], q[1]) - e0 - EYE - d * d / BEND, d) / RAD;
      if(v !== v) whole = false; // a tile is missing
      if(v > L[b][i]) L[b][i] = v;
      d *= 1.018;
    }
  }
  return {lat, lon, elev: e0, layers: L, hor: L[0].map((_, i) => Math.max(...L.map(a => a[i]))), whole};
}
// Angle of the highest tree top in each direction, seen from e metres east and s metres
// south of the pin: every tree, then only those that stay green in winter.
function treeTops(tiles, map, spot, e, s, n, green){
  return Float32Array.from({length: n}, (_, i) => {
    let top = -9; const a = i * 360 / n;
    for(let d = TREES[0]; d <= TREES[1]; d += 1.5){
      const x = Math.round(map.r + (e + d * Math.sin(a * RAD)) / map.step), y = Math.round(map.r + (s - d * Math.cos(a * RAD)) / map.step), t = map.out[y * map.w + x];
      if(t < 2) continue; // grass and shrubs
      const q = go(spot.lat, spot.lon, a, d);
      if(green && !green(q[0], q[1])) continue;
      top = Math.max(top, Math.atan2(height(tiles, 13, q[0], q[1]) + t - spot.elev - EYE, d) / RAD);
    }
    return top;
  });
}
// The ground and the trees close to the home, for drawing them where they stand (sunview.js
// near()). ground: its angle on each ring around the spot, every 3 degrees. trees: one byte per
// direction and gap between rings: 0 for none, else the highest top there in steps of 0.6
// degrees from -30, rounded down, plus 128 when it stays green in winter.
function nearby(tiles, map, spot, e, s, green){
  const g = Buffer.alloc(RINGS.length * GN * 2), t = Buffer.alloc((RINGS.length - 2) * TN);
  RINGS.forEach((d, k) => { for(let i = 0; i < GN; i++){ const q = go(spot.lat, spot.lon, i * 360 / GN, d); g.writeInt16LE(Math.round(Math.atan2(height(tiles, 13, q[0], q[1]) - spot.elev - EYE, d) / RAD * 100), (k * GN + i) * 2); } });
  for(let k = 1; k < RINGS.length - 1; k++) for(let i = 0; i < TN; i++){
    let top = -99, where = null;
    for(const off of [-0.25, 0.25]) for(let a = (i + off) * 360 / TN, d = RINGS[k]; d < RINGS[k + 1]; d += 1.5){
      const h = map.out[Math.round(map.r + (s - d * Math.cos(a * RAD)) / map.step) * map.w + Math.round(map.r + (e + d * Math.sin(a * RAD)) / map.step)];
      if(h < 3) continue;
      const q = go(spot.lat, spot.lon, a, d), v = Math.atan2(height(tiles, 13, q[0], q[1]) + h - spot.elev - EYE, d) / RAD;
      if(v > top){ top = v; where = q; }
    }
    if(where && top > -30) t[(k - 1) * TN + i] = Math.min(127, 1 + Math.floor((top + 30) / 0.6)) + (green(where[0], where[1]) ? 128 : 0);
  }
  return {ground: g.toString('base64'), trees: t.toString('base64')};
}
const farTop = (s, i) => Math.max(s.layers[2][i], s.layers[3][i], s.layers[4][i], s.layers[5][i]);
// Widest run of directions, in degrees, and which ones.
function widest(ok){
  const n = ok.length; let best = 0, run = 0;
  for(let i = 0; i < 2 * n; i++){ run = ok[i % n] ? run + 1 : 0; best = Math.max(best, Math.min(run, n)); }
  return best * 360 / n;
}
// Blanks the parts of each ridge that nearer ridges hide, so the files compress well.
function visible(layers){
  const hid = (b, i) => { for(let k = 0; k < b; k++) if(layers[k][(i + N) % N] > layers[b][(i + N) % N]) return true; return false; };
  return layers.map((L, b) => L.map((v, i) => hid(b, i - 1) && hid(b, i) && hid(b, i + 1) ? -90 : v));
}
function pack(list){
  const b = Buffer.alloc(list.length * N * 2);
  list.forEach((a, j) => a.forEach((v, i) => b.writeInt16LE(Math.round(Math.max(-90, Math.min(90, v)) * 100), (j * N + i) * 2)));
  return b.toString('base64');
}
// {shown: false, why} or {shown: true, ...the file's content}. `tiles` and `map` are given by
// the tests; the nightly run reads them.
async function build(lat, lon, said, force, tiles, map){
  if(!tiles){ tiles = {}; await Promise.all(need(lat, lon).map(async k => { tiles[k] = await tile(k); })); }
  const main = scan(tiles, lat, lon, N), ring = [0, 90, 180, 270].map(a => scan(tiles, ...go(lat, lon, a, 80), 180));
  last = {};
  if(![main, ...ring].every(s => s.whole) || !(main.elev > 100 && main.elev < 2200)) return {shown: false, why: 'terrain missing'};
  if(!force && [main, ...ring].filter(s => open(s).widest >= 30).length < 4) return {shown: false, why: 'land'};
  map = map || await trees(lat, lon);
  const look = ([e, s], n) => {
    const p = e || s ? go(lat, lon, e > 0 ? 90 : e < 0 ? 270 : s > 0 ? 180 : 0, 25) : [lat, lon], t = e || s ? scan(tiles, p[0], p[1], n) : main;
    t.at = [e, s]; t.trees = treeTops(tiles, map, t, e, s, t.hor.length);
    t.all = t.hor.map((v, i) => Math.max(v, t.trees[i]));
    const far = open(t).far; t.clear = far.map((f, i) => f && t.trees[i] < farTop(t, i)); t.arc = widest(t.clear);
    return t;
  };
  const spots = [[0, 0], [25, 0], [0, 25], [-25, 0], [0, -25]].map(a => look(a, N / 2)); // the pin itself keeps full detail
  last = {};
  const mid = spots.map(s => s.arc).sort((a, b) => a - b)[2];
  if(!force && mid < 20) return {shown: false, why: 'trees'};
  // Draw from the pin itself unless a tree stands on it.
  const s = spots[0].arc >= 20 ? spots[0] : look(spots.slice().sort((a, b) => b.arc - a.arc)[2].at, N);
  const pines = treeTops(tiles, map, s, s.at[0], s.at[1], N, evergreen);
  const near = nearby(tiles, map, s, s.at[0], s.at[1], evergreen), sun = {};
  for(const k of Object.keys(SEASONS)){
    const close = spots.map(t => sunDay(lat, lon, k, t.all)), wide = [main, ...ring].map(t => sunDay(lat, lon, k, t.hor)), raw = sunDay(lat, lon, k, s.all);
    const time = f => agree(wide.map(d => d[f])) == null ? null : agree(close.map(d => d[f]));
    sun[k] = {up: time('up'), down: time('down'), raw};
  }
  // Face the middle of the widest clear stretch of far ridges, leaning to sunset.
  let top = -1, face = 270;
  for(let c = 0; c < 360; c += 5){
    let v = 0; for(let t = -40; t <= 40; t += 2) if(s.clear[((c + t + 360) % 360) * N / 360]) v++;
    if(v && Math.abs((c - 265 + 540) % 360 - 180) < 30) v += 8;
    if(v > top){ top = v; face = c; }
  }
  const named = peaks(s).filter(p => p.el > at(s.trees, p.az)).map(p => ({...p, az: +p.az.toFixed(2), el: +p.el.toFixed(2)}));
  // Height of the land at the pin, to the nearest 10 feet: the map is not finer than that.
  return {shown: true, said, ft: Math.round(main.elev * 0.328084) * 10, face, sun, peaks: named, arc: Math.round(mid), angles: pack([...visible(s.layers), s.trees, pines]), near};
}

// ---------- The nightly run ----------
async function listings(){
  const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const base = /https:\/\/[a-z0-9]+\.supabase\.co/.exec(app)[0], key = /eyJ[\w-]+\.[\w-]+\.[\w-]+|sb_publishable_[\w-]+/.exec(app)[0]; // the public key the site itself uses
  const all = []; let after = '';
  for(;;){
    const q = new URLSearchParams({select: 'listing_key,listing_id,latitude,longitude,view', is_winner: 'eq.true', latitude: 'not.is.null', order: 'listing_key.asc', limit: '400', standard_status: 'in.(Active,"Active Under Contract",Pending)'});
    if(after) q.set('listing_key', 'gt.' + after);
    let rows;
    for(let i = 1; ; i++){
      const r = await fetch(base + '/rest/v1/mls_listings?' + q, {headers: {apikey: key, Authorization: 'Bearer ' + key}, signal: AbortSignal.timeout(60000)});
      if(r.ok){ rows = await r.json(); break; }
      if(i === 4) throw new Error('listings: ' + r.status + ' ' + (await r.text()).slice(0, 200));
      await new Promise(s => setTimeout(s, 4000 * i));
    }
    all.push(...rows); if(rows.length < 400) return all;
    after = rows[rows.length - 1].listing_key;
  }
}
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch(e){ if(e.code === 'ENOENT') return d; throw e; } };
const lines = o => '{\n' + Object.keys(o).sort().map(k => JSON.stringify(k) + ':' + JSON.stringify(o[k])).join(',\n') + '\n}\n';
async function main(){
  const arg = n => { const i = process.argv.indexOf(n); return i < 0 ? null : process.argv[i + 1]; };
  const only = arg('--only') && arg('--only').split(','), redo = process.argv.includes('--all'), again = process.argv.includes('--shown');
  const F = {index: path.join(OUT, 'index.json'), seen: path.join(DATA, 'skyline-seen.json')};
  const index = read(F.index, {}), seen = read(F.seen, {}), over = read(path.join(DATA, 'skyline-overrides.json'), {on: [], off: []});
  const rows = await listings(), had = Object.keys(seen).length;
  // A failed or partial read must not wipe the site's drawings.
  const want = new Map();
  for(const r of rows){
    const on = over.on.includes(r.listing_id), view = states((r.view || []).join(', ')), la = Number(r.latitude), lo = Number(r.longitude);
    if(over.off.includes(r.listing_id) || !(on || view) || !(la > 34.6 && la < 36.1 && lo > -84.5 && lo < -82) || !/^[\w-]+$/.test(r.listing_key)) continue;
    want.set(r.listing_key, {id: r.listing_id, la, lo, view, on, mark: [RULES, pin(la, lo), view, on ? 'on' : ''].join(' ')});
  }
  if(had > 50 && want.size < had / 2) throw new Error('only ' + want.size + ' listings came back, ' + had + ' last time: nothing changed');
  fs.mkdirSync(OUT, {recursive: true});
  const drop = k => { delete index[k]; fs.rmSync(path.join(OUT, k + '.json'), {force: true}); };
  for(const k of new Set([...Object.keys(seen), ...Object.keys(index)])) if(!want.has(k)){ delete seen[k]; drop(k); }
  const part = (arg('--part') || '0/1').split('/').map(Number); // a slice of a long first run
  const todo = [...want].filter((_, i) => i % part[1] === part[0]).filter(([k, w]) => only ? only.includes(w.id) : again ? k in index : redo || !seen[k] || seen[k].split(' ').slice(0, -1).join(' ') !== w.mark);
  console.log(rows.length + ' listings, ' + want.size + ' state a view, ' + todo.length + ' to work out');
  const why = {}; let failed = 0;
  const save = () => { fs.writeFileSync(F.index, lines(index)); fs.writeFileSync(F.seen, lines(seen)); };
  const next = todo[Symbol.iterator]();
  await Promise.all(Array.from({length: 6}, async () => {
    for(const [k, w] of next){
      try {
        const r = await build(w.la, w.lo, w.view, w.on);
        if(r.shown){ const {shown, ...file} = r; fs.writeFileSync(path.join(OUT, k + '.json'), JSON.stringify(file) + '\n'); index[k] = pin(w.la, w.lo); } else drop(k);
        seen[k] = w.mark + ' ' + (r.shown ? 'shown' : r.why.split(' ')[0]); why[r.shown ? 'shown' : r.why] = (why[r.shown ? 'shown' : r.why] || 0) + 1;
      } catch(e){ failed++; delete seen[k]; drop(k); console.error(w.id + ': ' + e.message); } // not shown; tried again tomorrow
      if((Object.values(why).reduce((a, b) => a + b, 0)) % 50 === 0) save();
    }
  }));
  save();
  console.log(JSON.stringify(why) + (failed ? ', failed ' + failed : '') + ', on the site: ' + Object.keys(index).length);
  if(failed > 20 && failed > todo.length / 4) process.exitCode = 1;
}
module.exports = {build, agree, need, go, treeMap, trees, LOD, PEAKS, states, pin};
if(require.main === module) main().catch(e => { console.error(e); process.exit(1); });
