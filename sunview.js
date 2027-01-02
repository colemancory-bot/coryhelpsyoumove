// Skyline and sun for one listing (the block #lvSky in the listing's Location
// section). Loaded by app.js _lvSkyWatch when the section comes near.
//
// This file only draws. What to show is decided ahead of time, every night, by
// scripts/skyline-build.js (see its header for the rules): it writes skyline/<key>.json
// for each listing whose view is stated in the MLS, open over the land and clear of
// trees, and lists them in skyline/index.json. Not in the index: nothing is shown.
(function(root){
  'use strict';
  var RAD = Math.PI / 180, BANDS = 6, N = 720; // ridge layers, near to far; directions (every half degree)
  var WAYS = ['North', 'Northeast', 'East', 'Southeast', 'South', 'Southwest', 'West', 'Northwest'];
  // Distances from the home, in metres, at which the nightly build measures the ground; the
  // number of directions it does so in, and for trees.
  var RINGS = [6, 12, 20, 32, 50, 75, 110, 160, 230, 320, 390], GN = 120, TN = 360, EYE = 4;
  // The dates the three seasons stand for (UTC midnight) and their clock offset.
  var SEASONS = {
    winter: {t: Date.UTC(2027, 11, 21), o: -5, when: 'In late December'},
    spring: {t: Date.UTC(2027, 2, 20), o: -4, when: 'In late March and late September'},
    summer: {t: Date.UTC(2027, 5, 21), o: -4, when: 'In late June'}
  };

  // ---------- Shared with the nightly build ----------
  // '' (no mountain or long range view stated), 'winter' or 'yes'.
  function states(view){
    var v = String(view || '').toLowerCase();
    if(!/mountain|long range/.test(v)) return '';
    return /winter/.test(v) && !/year round/.test(v) ? 'winter' : 'yes';
  }
  // A short code for the map pin. If the pin moves, or the seller hides the address,
  // it no longer matches and the old drawing is not used.
  function pin(lat, lon){
    var t = Number(lat).toFixed(4) + ',' + Number(lon).toFixed(4), h = 5381;
    for(var i = 0; i < t.length; i++) h = (h * 33 ^ t.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }
  function clock(m){
    var h = Math.floor(m / 60), n = Math.round(m % 60);
    return ((h + 11) % 12 + 1) + ':' + (n < 10 ? '0' : '') + n + (h < 12 ? ' am' : ' pm');
  }

  // ---------- Sun (NOAA formulas; within 0.05 degrees) ----------
  function sunAt(lat, lon, season, min){
    var s = SEASONS[season], T = ((s.t + (min - s.o * 60) * 6e4) / 864e5 + 2440587.5 - 2451545) / 36525;
    var L = (280.46646 + 36000.76983 * T) % 360, M = (357.52911 + 35999.05029 * T) * RAD, e = 23.4393 * RAD;
    var la = (L + 1.914602 * Math.sin(M) + 0.019993 * Math.sin(2 * M)) * RAD;
    var dec = Math.asin(Math.sin(e) * Math.sin(la)), y = Math.pow(Math.tan(e / 2), 2), L0 = L * RAD, c = 0.016709;
    var eq = 4 / RAD * (y * Math.sin(2 * L0) - 2 * c * Math.sin(M) + 4 * c * y * Math.sin(M) * Math.cos(2 * L0));
    var h = ((min - s.o * 60 + eq + 4 * lon) / 4 - 180) * RAD, f = lat * RAD;
    var el = Math.asin(Math.sin(f) * Math.sin(dec) + Math.cos(f) * Math.cos(dec) * Math.cos(h));
    var az = Math.atan2(Math.sin(h), Math.cos(h) * Math.sin(f) - Math.tan(dec) * Math.cos(f));
    return {el: el / RAD + (el > -0.02 ? 0.45 : 0), az: (az / RAD + 540) % 360};
  }
  function at(hor, az){
    var x = ((az % 360) + 360) % 360 * hor.length / 360, i = Math.floor(x) % hor.length, f = x - Math.floor(x);
    return hor[i] * (1 - f) + hor[(i + 1) % hor.length] * f;
  }
  // First and last minute of the day the sun is above this horizon.
  function sunDay(lat, lon, season, hor){
    var up = null, down = null;
    for(var m = 300; m < 1290; m++){
      var p = sunAt(lat, lon, season, m);
      if(p.el > -1 && p.el > at(hor, p.az)){ if(up === null) up = m; down = m; }
    }
    return {up: up, down: down};
  }

  function say(s, k){
    var d = s.sun[k], w = SEASONS[k].when;
    if(d.up != null && d.down != null) return w + ', the sun clears the ridges and trees around ' + clock(d.up) + ' and drops behind them around ' + clock(d.down) + '.';
    if(d.up != null) return w + ', the sun clears the ridges and trees around ' + clock(d.up) + '. Sunset depends on the exact spot on the property.';
    if(d.down != null) return w + ', the sun drops behind the ridges or trees around ' + clock(d.down) + '. Sunrise depends on the exact spot on the property.';
    return w + ', sun times depend on the exact spot on the property, so none are given here.';
  }

  // Angles are stored as 16 bit hundredths of a degree, base64: six ridge layers,
  // then all trees, then the trees that stay green in winter.
  function unpack(s){
    var b = atob(s), a = new Float32Array(b.length / 2), out = [];
    for(var i = 0; i < a.length; i++){ var v = b.charCodeAt(2 * i) | b.charCodeAt(2 * i + 1) << 8; a[i] = (v > 32767 ? v - 65536 : v) / 100; }
    for(i = 0; i < a.length; i += N) out.push(a.subarray(i, i + N));
    return out;
  }
  // What stands close to the home (scripts/skyline-build.js nearby()): the ground's angle on
  // each ring, and the highest tree top in each gap between rings, by direction.
  function near(n){
    var g = atob(n.ground), t = atob(n.trees), G = [], Z = [], i, k;
    for(k = 0; k < RINGS.length; k++){ G.push(new Float32Array(GN)); for(i = 0; i < GN; i++){ var j = (k * GN + i) * 2, v = g.charCodeAt(j) | g.charCodeAt(j + 1) << 8; G[k][i] = (v > 32767 ? v - 65536 : v) / 100; } }
    for(k = 0; k < RINGS.length - 2; k++){ Z.push(new Uint8Array(TN)); for(i = 0; i < TN; i++) Z[k][i] = t.charCodeAt(k * TN + i); }
    return {ground: G, trees: Z};
  }
  // The ground's angle at any distance.
  function groundAt(G, a, d){
    for(var k = 1; k < RINGS.length - 1 && RINGS[k] < d; k++);
    var f = Math.max(0, Math.min(1, Math.log(d / RINGS[k - 1]) / Math.log(RINGS[k] / RINGS[k - 1])));
    return at(G[k - 1], a) * (1 - f) + at(G[k], a) * f;
  }
  var indexP = null;
  function json(url, sig){ return fetch(url, {signal: sig}).then(function(r){ if(!r.ok) throw new Error(url + ' ' + r.status); return r.json(); }); }
  // The listing's drawing, or null when it has none or its map pin has moved.
  function load(base, key, lat, lon, sig){
    if(!indexP) indexP = json(base + 'index.json').catch(function(e){ indexP = null; throw e; });
    return indexP.then(function(ix){
      if(!key || !Object.prototype.hasOwnProperty.call(ix, key) || ix[key] !== pin(lat, lon)) return null;
      return json(base + encodeURIComponent(key) + '.json?p=' + ix[key], sig).then(function(s){
        var L = unpack(s.angles); s.lat = lat; s.lon = lon; s.pines = L.pop(); s.trees = L.pop(); s.layers = L; if(!s.near) return null; s.near = near(s.near);
        s.hor = new Float32Array(N);
        for(var i = 0; i < N; i++) s.hor[i] = Math.max.apply(null, L.map(function(a){ return a[i]; }));
        return s;
      });
    });
  }

  // ---------- Drawing ----------
  // Sun height -> sky top, sky low, far ridge, near ridge.
  var PAL = [[-9, [9, 14, 26], [24, 34, 56], [34, 44, 66], [8, 13, 15]], [-3, [38, 48, 86], [188, 112, 116], [112, 82, 102], [14, 21, 25]],
    [2, [96, 122, 160], [246, 184, 138], [192, 136, 126], [24, 35, 34]], [10, [116, 158, 192], [238, 212, 184], [178, 178, 180], [32, 52, 45]],
    [28, [92, 146, 192], [204, 222, 228], [164, 186, 198], [36, 66, 50]]];
  function mix(a, b, t){ return a.map(function(v, i){ return v + (b[i] - v) * Math.min(1, Math.max(0, t)); }); }
  function rgb(a){ return 'rgb(' + a.map(Math.round).join(',') + ')'; }
  function pal(e){
    for(var i = 1; i < PAL.length; i++) if(e < PAL[i][0]){
      var t = (e - PAL[i - 1][0]) / (PAL[i][0] - PAL[i - 1][0]);
      return [1, 2, 3, 4].map(function(k){ return mix(PAL[i - 1][k], PAL[i][k], t); });
    }
    return PAL[PAL.length - 1].slice(1);
  }

  // ---------- Trees ----------
  // The same trees stand in the same spots in every season, so changing the season only
  // takes the leaves off. Where there are trees, how far off and how high they reach is the
  // tree map's; shapes and the exact spots within a few metres are made up. No Math.random:
  // every visit draws the same picture.
  function dice(n){ return function(){ n = (n * 16807) % 2147483647; return n / 2147483647; }; }
  // One list per gap between rings, near to far: {a: direction, d: metres away, top, base:
  // degrees, v: shape, flip: mirrored, wide: girth, green: keeps its needles}.
  var SHAPES = 7;
  function plant(n){
    var rnd = dice(11), last = [-1, -1];
    return n.trees.map(function(zone, z){
      var d0 = RINGS[z + 1], d1 = RINGS[z + 2], list = [], gap = Math.max(0.95, 3.6 / ((d0 + d1) / 2) / RAD), a = rnd() * gap, v;
      for(; a < 360; a += gap * (0.7 + rnd() * 0.6)){
        // The tallest thing within reach of this spot.
        var best = 0, ba = a, w = Math.floor(gap / 2);
        for(var i = -w; i <= w; i++){ var q = zone[(Math.round(a) + i + 2 * TN) % TN]; if((q & 127) > (best & 127)){ best = q; ba = a + i; } }
        if(!best) continue;
        var d = d0 + (d1 - d0) * (0.25 + rnd() * 0.6), base = groundAt(n.ground, ba, d), full = (best & 127) * 0.6 - 30.6, green = best > 127;
        if(full - base < 0.5) continue;
        var top = full - rnd() * rnd() * 0.3 * (full - base);
        // The map knows patches, not single trees. Real woods are mixed, so some are the other kind.
        if(rnd() < 0.22) green = !green;
        do v = Math.floor(rnd() * SHAPES); while(v === last[0] || v === last[1]); // never like its neighbors
        last = [v, last[0]];
        list.push({a: ba, d: d, top: top, base: base, v: v, flip: rnd() < 0.5, wide: 0.85 + rnd() * 0.4, green: green});
      }
      return list;
    });
  }
  // A tree is modelled once: for each dot, which way its surface faces, how deep in the
  // crown it sits and its material. Lighting it is then one pass over the dots.
  var SW = 132, SH = 176, models = {};
  function speck(x, y, k){ var v = Math.sin(x * 12.9898 + y * 78.233 + k * 37.719) * 43758.5453; return v - Math.floor(v); }
  // z: 1, or 2 for a tree so close that it fills much of the picture.
  function model(kind, n, z){
    z = z || 1; var id = kind + n + 'x' + z; if(models[id]) return models[id];
    var WW = SW * z, HH = SH * z, size = WW * HH, m = {w: WW, h: HH, nx: new Float32Array(size), ny: new Float32Array(size), nz: new Float32Array(size), deep: new Float32Array(size), al: new Uint8ClampedArray(size), bark: new Uint8Array(size)};
    var rnd = dice(211 + n * 977), far = new Float32Array(size).fill(-1e9), mid = SW / 2, i;
    // A clump of leaves or needles: a small rough ball (flattened by sq) at depth z.
    function clump(cx, cy, cz, r, sq, ox, oy, oz, deep){
      cx *= z; cy *= z; cz *= z; r *= z;
      for(var y = Math.max(0, Math.floor(cy - r * sq)); y <= Math.min(HH - 1, cy + r * sq); y++) for(var x = Math.max(0, Math.floor(cx - r)); x <= Math.min(WW - 1, cx + r); x++){
        var u = (x - cx) / r, v = (y - cy) / (r * sq), q = u * u + v * v, g = speck(x, y, n); if(q > 0.55 + 0.5 * g) continue;
        var h = Math.sqrt(Math.max(0, 1 - q)), zz = cz + h * r * 0.8, j = y * WW + x; if(zz < far[j]) continue;
        far[j] = zz; m.al[j] = 255; m.bark[j] = 0;
        var a = 0.5 * ox + 0.5 * u + (g - 0.5) * 0.5, b = 0.5 * oy - 0.5 * v + (speck(y, x, n) - 0.5) * 0.5, c = 0.5 * oz + 0.5 * h, l = Math.sqrt(a * a + b * b + c * c) || 1;
        m.nx[j] = a / l; m.ny[j] = b / l; m.nz[j] = c / l; m.deep[j] = deep * (1 - 0.35 * q) * (0.82 + 0.36 * g);
      }
    }
    function wood(c){ // trunk and branches, from an ordinary drawing
      var d = c.getImageData(0, 0, WW, HH).data;
      for(var j = 0; j < size; j++) if(d[j * 4 + 3] > m.al[j]){ var u = (j % WW - WW / 2) / (WW / 2); m.al[j] = d[j * 4 + 3]; m.bark[j] = 1; m.nx[j] = u * 0.75; m.ny[j] = 0.3; m.nz[j] = 0.65; m.deep[j] = 0.7 + 0.3 * (1 - Math.floor(j / WW) / HH); }
    }
    var cv = document.createElement('canvas'); cv.width = WW; cv.height = HH; var x = cv.getContext('2d', {willReadFrequently: true}); x.scale(z, z); x.lineCap = 'round';
    function limb(px, py, ang, len, wd, more){
      var x2 = px + Math.sin(ang) * len, y2 = py - Math.cos(ang) * len; x.lineWidth = wd; x.beginPath(); x.moveTo(px, py); x.lineTo(x2, y2); x.stroke();
      if(more) for(var j = 0; j < 4; j++){ var f = 0.3 + 0.23 * j; limb(px + (x2 - px) * f, py + (y2 - py) * f, ang + (j % 2 ? -1 : 1) * (0.35 + rnd() * 0.4), len * (0.54 - j * 0.07), Math.max(0.7, wd * 0.55), more - 1); }
    }
    if(kind === 'pine'){
      x.lineWidth = 4; x.beginPath(); x.moveTo(mid, SH); x.lineTo(mid, 20); x.stroke();
      // Boughs wind up the trunk, each drooping outward, longer toward the ground.
      var wide = 25 + rnd() * 24, boughs = 210;
      for(i = 0; i < boughs; i++){
        var f = Math.pow((i + 0.5) / boughs, 0.62), th = i * 2.4 + rnd() * 0.6, ou = Math.sin(th), oz = Math.cos(th); if(oz < -0.45) continue;
        var cy = 7 + f * (SH - 34) + (rnd() - 0.5) * 6, R = (2 + wide * Math.pow(f, 0.9)) * (0.72 + rnd() * 0.4);
        for(var s = 0.3; s <= 1.01; s += 0.175) clump(mid + ou * R * s, cy + R * s * s * 0.34, oz * R * s, (2.6 + f * 4.6) * (1.25 - s * 0.6), 0.7, ou * 0.8, 0.45, oz * 0.8, 0.34 + 0.66 * s);
      }
      for(i = 0; i < 5; i++) clump(mid, 4 + i * 5, 0, 1.7 + i * 0.6, 1.9, 0, 0.6, 0.6, 0.85);
    } else if(kind === 'leafy'){
      limb(mid, SH, (rnd() - 0.5) * 0.06, SH * 0.5, 6, 0); limb(mid, SH * 0.68, -0.5, 34, 3, 0); limb(mid, SH * 0.66, 0.5, 34, 3, 0);
      // Crown: a few big lobes covered in clumps, lower ones first.
      var lobes = [[0, 74, 47], [-27, 92, 32], [27, 90, 32], [-19, 52, 32], [20, 50, 31], [rnd() * 16 - 8, 33, 30]].map(function(q){ return [mid + q[0] + (rnd() - 0.5) * 12, q[1] + (rnd() - 0.5) * 9, q[2] * (0.92 + rnd() * 0.14)]; });
      var form = [[1, 1], [0.78, 1.04], [1.12, 0.84], [0.9, 1], [1.08, 0.95], [0.7, 1.05], [1, 0.9]][n % 7];
      lobes.forEach(function(q){ q[0] = mid + (q[0] - mid) * form[0] + (rnd() - 0.5) * 10; q[1] = 76 + (q[1] - 76) * form[1]; q[2] *= 0.82 + rnd() * 0.3; });
      lobes.forEach(function(q){
        clump(q[0], q[1], -12, q[2] * 0.9, 0.9, 0, 0, 1, 0.4);
        for(var k = 0; k < 46; k++){
          var oz = rnd() * 1.15 - 0.15, th = rnd() * 6.283, w = Math.sqrt(Math.max(0, 1 - oz * oz)), ou = Math.cos(th) * w, ov = Math.sin(th) * w;
          var gx = (q[0] + ou * q[2] - mid) / 62, gy = (78 - q[1] + ov * q[2]) / 70;
          clump(q[0] + ou * q[2] * 0.86, q[1] - ov * q[2] * 0.82, oz * q[2], 5 + rnd() * 5.5, 0.85, ou * 0.6 + gx * 0.5, ov * 0.6 + gy * 0.5, oz * 0.7 + 0.15, Math.min(1, 0.62 + 0.26 * gy + 0.2 * oz));
        }
      });
    } else {
      limb(mid, SH, (rnd() - 0.5) * 0.06, SH * 0.6, 5, 0); limb(mid, SH * 0.46, (rnd() - 0.5) * 0.14, SH * 0.42, 2.8, 3);
      for(i = 0; i < 6; i++) limb(mid, SH * (0.66 - i * 0.06), (i % 2 ? -1 : 1) * (0.5 + rnd() * 0.35), SH * (0.36 - i * 0.02), 2.4, 3);
    }
    wood(x);
    // The same outline in one dark tone, for the shadow it casts.
    if(z > 1) return (models[id] = m);
    var sh = document.createElement('canvas'), sx = sh.getContext('2d'), im = sx.createImageData(SW, SH); sh.width = SW; sh.height = SH;
    for(i = 0; i < size; i++){ im.data[i * 4] = 8; im.data[i * 4 + 1] = 12; im.data[i * 4 + 2] = 18; im.data[i * 4 + 3] = m.al[i]; } sx.putImageData(im, 0, 0);
    // Soft edges: shrunk, then drawn back larger.
    var so = document.createElement('canvas'); so.width = SW / 4; so.height = SH / 4; so.getContext('2d').drawImage(sh, 0, 0, SW / 4, SH / 4); sx.clearRect(0, 0, SW, SH); sx.drawImage(so, 0, 0, SW, SH); m.shade = sh;
    return (models[id] = m);
  }
  // The tree lit by a sun turned `rel` degrees to its right (0: behind the tree, 180: behind
  // the viewer). sky and sun are the light's colors, 1 = full.
  // every: 1 for each dot, 2 for a quick look at a quarter of them.
  function lit(m, rel, el, leaf, sky, sun, every){
    var c = document.createElement('canvas'), cw = c.width = m.w / every; c.height = m.h / every;
    var x = c.getContext('2d'), im = x.createImageData(cw, c.height), d = im.data, n = cw * c.height;
    var lx = Math.sin(rel * RAD) * Math.cos(el * RAD), ly = Math.sin(el * RAD), lz = -Math.cos(rel * RAD) * Math.cos(el * RAD), thru = Math.max(0, -lz) * 0.3, BARK = [126, 108, 92];
    for(var o = 0; o < n; o++){
      var i = every === 1 ? o : Math.floor(o / cw) * every * m.w + o % cw * every; if(!m.al[i]) continue;
      var k = m.nx[i] * lx + m.ny[i] * ly + m.nz[i] * lz, t = m.bark[i] ? BARK : leaf, p = m.deep[i];
      k = Math.max(0, (k + 0.18) / 1.18) * (0.35 + 0.65 * p);
      // Light from behind glows through the thin outer leaves.
      if(!m.bark[i]) k += thru * p * (1 - m.nz[i]);
      var a = p * p * (0.62 + 0.38 * m.ny[i]), j = o * 4;
      d[j] = t[0] * (sky[0] * a + sun[0] * k); d[j + 1] = t[1] * (sky[1] * a + sun[1] * k); d[j + 2] = t[2] * (sky[2] * a + sun[2] * k); d[j + 3] = m.al[i];
    }
    x.putImageData(im, 0, 0); return c;
  }
  var LEAF = {spring: [[118, 146, 72], [98, 128, 64], [142, 154, 82], [108, 142, 80], [126, 138, 66], [90, 122, 70], [134, 158, 92]],
    summer: [[84, 122, 58], [66, 104, 52], [104, 134, 66], [76, 118, 66], [94, 120, 54], [60, 98, 56], [90, 132, 74]],
    winter: [[126, 108, 92], [112, 98, 86], [140, 122, 104], [120, 108, 98], [132, 112, 90], [106, 94, 84], [136, 124, 112]]};
  var NEEDLE = [[58, 92, 70], [46, 78, 56], [72, 102, 74], [54, 88, 76], [66, 92, 62], [42, 74, 60], [62, 98, 78]];

  // el: #lvSky, hidden, its markup in overlays.js. Resolves true once drawn, false
  // when this listing should show nothing. The picture is what a camera at the map pin
  // sees; dragging, the arrow buttons and the arrow keys turn it, all the way around.
  function mount(el, o){
    var ctl = new AbortController(), gone = false, ro = null, glide = 0, ask = 0;
    var api = {destroy: function(){
      if(api.shrink) api.shrink(true);
      gone = true; ctl.abort(); if(ro) ro.disconnect(); cancelAnimationFrame(glide); cancelAnimationFrame(ask); if(api.stop) api.stop();
      var c = el.querySelector('canvas'), b = el.querySelector('.lv-sky-look'); c.width = c.height = 0;
      b.onpointerdown = b.onpointermove = b.onpointerup = b.onpointercancel = b.onkeydown = null; el.hidden = true;
    }};
    api.ready = load(o.base, o.key, o.lat, o.lng, ctl.signal).then(function(s){
      if(!s || gone) return false;
      api.said = s.said;
      var box = el.querySelector('.lv-sky-look'), cv = el.querySelector('canvas'), x = cv.getContext('2d'), hint = el.querySelector('.lv-sky-hint'), high = el.querySelector('.lv-sky-elev');
      var rng = el.querySelector('input'), out = el.querySelector('output'), txt = el.querySelector('.lv-sky-say');
      var W = 0, H = 0, F = 1, V = 1, half = 40, face = s.face, season = 'spring', min = 720, names = [], eye = 0;
      var big = false, tilt = 0, LOW = -12, HIGH = 30, SLICE = 24, PAD = 1, tiles = {}, fine = 1, quick = false, sliding = false, relit = 0, cost = 0, catchUp = 0, idle = 0, hold = null;
      var zones = plant(s.near), G = s.near.ground, art = {};
      // How high the land and trees reach around each direction. The picture looks up a little
      // where a slope rises behind the home, so its top stays in view.
      var rise = new Float32Array(TN);
      for(var q0 = 0; q0 < TN; q0++){ var sum = 0, wt = 0; for(var q1 = -50; q1 <= 50; q1 += 2){ var g0 = Math.exp(-q1 * q1 / 700); sum += g0 * Math.max(at(s.hor, q0 + q1), at(s.trees, q0 + q1)); wt += g0; } rise[q0] = sum / wt; }
      function start(){
        var d = s.sun[season].raw, west = s.face > 180;
        min = west ? (d.down || 1080) - 25 : (d.up || 480) + 25;
        min = Math.round(min / 5) * 5; rng.value = min; txt.textContent = say(s, season);
      }
      function off(a){ return ((a - face) % 360 + 540) % 360 - 180; } // degrees right of center
      function X(d){ return W / 2 + Math.tan(d * RAD) * F; }
      // Where eye level falls on the picture.
      function level(){ return H * (big ? 0.56 : 0.6) + Math.max(0, at(rise, face) * V - H * 0.3) + tilt * V; }
      function Y(e, d){ return eye - e * V / Math.cos(d * RAD); }
      // The same, on a flat panorama: even steps per degree, no lens.
      function P(e){ return (HIGH - e) * V; }
      // Everything the light decides: colors, and the trees lit from that side, kept until
      // the time or the season changes. Trees are lit when first seen.
      function light(p, c){
        var key = season + min; if(art.key === key) return art;
        var day = Math.min(1, Math.max(0.24, (p.el + 8) / 20)), warm = Math.min(1, Math.max(0, p.el / 24));
        var direct = Math.min(1, Math.max(0, (p.el - at(s.hor, p.az) + 0.4) / 0.8)); // behind a ridge: no direct light
        var sky = mix([146, 156, 180], c[0], 0.25).map(function(v){ return v / 255 * (0.22 + 0.72 * day); }), sun = mix([255, 176, 104], [255, 244, 222], warm).map(function(v){ return v / 255 * 1.12 * direct; });
        var grass = season === 'winter' ? [146, 132, 102] : season === 'summer' ? [102, 120, 68] : [116, 128, 78], floor = season === 'winter' ? [104, 86, 68] : [44, 62, 38];
        var tone = function(t, k){ return t.map(function(v, i){ return v * (sky[i] + sun[i] * k); }); };
        tiles = {};
        art = {key: key, az: p.az, el: Math.max(1, p.el), direct: direct, sky: sky, sun: sun, tone: tone, floor: floor, grass: grass, trees: {}};
        return art;
      }
      function picture(A, t, every, z){
        var kind = t.green ? 'pine' : season === 'winter' ? 'bare' : 'leafy', bin = Math.round(((A.az - t.a) % 360 + 360) % 360 / 24) % 15, side = t.flip ? (15 - bin) % 15 : bin, id = kind + t.v + '.' + side + '.' + every + '.' + z;
        return A.trees[id] || (A.trees[id] = lit(model(kind, t.v, z), side * 24, A.el, t.green ? NEEDLE[t.v] : LEAF[season][t.v], A.sky, A.sun, every));
      }
      // The land and the woods are painted once per light, in 15 upright slices of a panorama.
      // Turning only redraws finished slices through the lens, so it stays smooth.
      function slice(n, A, c, q){
        var cv2 = document.createElement('canvas'), w2 = cv2.getContext('2d'), K = F * RAD, a0 = n * SLICE - PAD, w = (SLICE + 2 * PAD) * K, tall = (HIGH - LOW) * V, winter = season === 'winter', i, k;
        cv2.width = Math.ceil(w * 1.15 * q); cv2.height = Math.ceil(tall * 1.05 * q); w2.setTransform(cv2.width / w, 0, 0, cv2.height / tall, 0, 0);
        function PX(a){ return ((a - a0 - w / K / 2) % 360 + 540) % 360 * K - 180 * K + w / 2; }
        function trace(f){ w2.beginPath(); w2.moveTo(0, tall); for(var j = 0; j <= w + 2; j += 2) w2.lineTo(j, Math.min(tall, P(f(a0 + j / K)))); w2.lineTo(w, tall); w2.closePath(); }
        function kind(t){ return t.green ? 'pine' : winter ? 'bare' : 'leafy'; }
        function cover(z, a){ var v = 0; for(var j = -2; j <= 2; j++) if(z >= 0 && s.near.trees[z][(Math.round(a) + j + 2 * TN) % TN]) v += 0.2; return v; }
        // The ground between two rings: brighter where it tips toward the sun, dark under trees.
        function ground(k){
          var g = w2.createLinearGradient(0, 0, w, 0), r0 = k < 0 ? 4 : RINGS[k], r1 = RINGS[k + 1], dm = (r0 + r1) / 2;
          for(var j = 0; j <= 12; j++){
            var a = a0 + j / 12 * w / K, hi1 = r1 * Math.tan(at(G[k + 1], a) * RAD), lo = k < 0 ? -EYE : r0 * Math.tan(at(G[k], a) * RAD);
            var sr = (hi1 - lo) / (r1 - r0), st = r1 * (Math.tan(at(G[k + 1], a + 5) * RAD) - Math.tan(at(G[k + 1], a - 5) * RAD)) / (10 * RAD * r1), m = Math.sqrt(1 + sr * sr + st * st), b = (A.az - a) * RAD, e = A.el * RAD;
            var dot = Math.max(0, (Math.sin(e) - Math.cos(b) * Math.cos(e) * sr - Math.sin(b) * Math.cos(e) * st) / m), wood = k < 1 ? 0 : cover(k - 1, a);
            g.addColorStop(j / 12, rgb(mix(A.tone(A.grass, 0.1 + 0.62 * dot), A.tone(A.floor, 0.05 + 0.3 * dot), wood * 0.85)));
          }
          trace(function(a){ return at(G[k + 1], a); }); w2.fillStyle = g; w2.fill();
          if(k > 5) return;
          // Tufts and leaf litter, finer farther away.
          var rnd = dice(1 + n * 31 + (k + 2) * 977), many = [60, 90, 130, 170, 200, 220, 240][k + 1];
          for(var side = 0; side < 2; side++){
            w2.beginPath(); w2.strokeStyle = side ? 'rgba(255,250,214,' + 0.1 * (0.3 + A.direct) + ')' : 'rgba(14,18,8,.16)'; w2.lineWidth = Math.max(0.6, Math.min(2, 22 / dm));
            for(j = 0; j < many; j++){ a = a0 + rnd() * w / K; var d = r0 + (r1 - r0) * rnd(), y = P(groundAt(G, a, Math.max(6, d))), z = Math.min(9, 0.16 / d / RAD * V) * (0.6 + rnd() * 0.8); w2.moveTo((a - a0) * K, y); w2.lineTo((a - a0) * K + (rnd() - 0.5) * z, y - z); }
            w2.stroke();
          }
        }
        // Shadows on the ground: from each tree's foot to where the tip's shadow really lands.
        function shadows(k){
          if(A.direct <= 0) return;
          w2.save(); trace(function(a){ return at(G[k + 1], a); }); w2.clip(); w2.globalCompositeOperation = 'source-atop';
          for(var z = Math.max(0, k - 2); z < zones.length && z < k + 3; z++) zones[z].forEach(function(t){
            var px = PX(t.a); if(px < -60 * K || px > w + 60 * K) return;
            var h = t.d * (Math.tan(t.top * RAD) - Math.tan(t.base * RAD)), L = Math.min(70, h / Math.tan(Math.max(6, A.el) * RAD)), b = A.az * RAD, e = t.d * Math.sin(t.a * RAD) - L * Math.sin(b), m = t.d * Math.cos(t.a * RAD) - L * Math.cos(b), d = Math.sqrt(e * e + m * m);
            if(d < 7){ var f = 1 - (7 - d) / Math.max(1, Math.abs(t.d - d) + 7); e = t.d * Math.sin(t.a * RAD) * (1 - f) + e * f; m = t.d * Math.cos(t.a * RAD) * (1 - f) + m * f; d = Math.max(5, Math.sqrt(e * e + m * m)); }
            var ta = Math.atan2(e, m) / RAD, da = ((ta - t.a) % 360 + 540) % 360 - 180; if(Math.abs(da) > 75) return;
            var y = P(t.base), wd = (t.top - t.base) * V * SW / SH * (t.green ? 0.9 : 1.08) * t.wide, dx = da * K, dy = P(groundAt(G, ta, d)) - y; if(px + Math.max(0, dx) + wd < 0 || px + Math.min(0, dx) - wd > w) return;
            w2.save(); w2.globalAlpha = (t.green || !winter ? 0.42 : 0.26) * A.direct; w2.translate(px, y);
            w2.transform(wd / SW, 0, -dx / SH, -dy / SH, 0, 0); w2.drawImage(model(kind(t), t.v).shade, -SW / 2, -SH); w2.restore();
          });
          w2.restore();
        }
        // Far to near: ground, the shadows on it, then the trees standing on it.
        for(k = RINGS.length - 2; k >= -1; k--){
          ground(k); shadows(k);
          if(k < 1) continue;
          var z = k - 1, far = RINGS[k] > 45;
          // The thick of the woods, so the slope does not show between far trunks.
          if(far){ var up = Float32Array.from(s.near.trees[z], function(v){ return v & 127 ? (v & 127) * 0.6 - 30.6 : -40; }); w2.globalAlpha = winter ? 0.4 : 0.9; w2.beginPath();
            var foot = function(a){ return groundAt(G, a, RINGS[k] * 1.15); };
            for(i = 0; i <= w + 2; i += 2){ var a = a0 + i / K, b = foot(a), u = 0; for(var j = -3; j <= 3; j++) u += Math.max(0, at(up, a + j) - b) / 7; w2.lineTo(i, P(b + u * 0.45)); }
            for(i = w + 2; i >= 0; i -= 2) w2.lineTo(i, P(foot(a0 + i / K)));
            w2.fillStyle = rgb(A.tone(A.floor, 0.1)); w2.fill(); w2.globalAlpha = 1; }
          // From the side away from the sun toward it: each tree's shadow lands on the ones
          // already drawn beyond it, never on itself.
          zones[z].map(function(t){ return {t: t, s: Math.abs((A.az - t.a + 900) % 360 - 180), w: (t.top - t.base) * V * SW / SH * (t.green ? 0.9 : 1.08) * t.wide, x: PX(t.a)}; }).filter(function(o2){ return o2.x > -o2.w * 1.3 && o2.x < w + o2.w * 1.3 && P(o2.t.top) < tall; })
            .sort(function(a, b){ return b.s - a.s; }).forEach(function(o2){
              var t = o2.t, wd = o2.w, px = o2.x, y = P(t.top), h = (t.top - t.base) * V + 1, rel = (A.az - t.a) * RAD;
              if(A.direct > 0 && far){
                w2.globalCompositeOperation = 'source-atop'; w2.globalAlpha = (t.green || !winter ? 0.34 : 0.2) * A.direct;
                w2.drawImage(model(kind(t), t.v).shade, px - wd / 2 - Math.sin(rel) * wd * 0.6, y + h * 0.16, wd, h);
                w2.globalCompositeOperation = 'source-over'; w2.globalAlpha = 1;
              }
              var pic = picture(A, t, q < fine ? 2 : 1, q >= fine && h * q > 250 ? 2 : 1);
              if(t.flip){ w2.save(); w2.translate(px, 0); w2.scale(-1, 1); w2.drawImage(pic, -wd / 2, y, wd, h); w2.restore(); } else w2.drawImage(pic, px - wd / 2, y, wd, h);
            });
          // Air between the rows: farther trees are a little paler.
          w2.globalCompositeOperation = 'source-atop'; w2.globalAlpha = k > 4 ? 0.04 : 0.015; w2.fillStyle = rgb(c[1]); w2.fillRect(0, 0, w, tall); w2.globalCompositeOperation = 'source-over'; w2.globalAlpha = 1;
        }
        // Ridges, slipped in behind, nearest first: lit on the side facing the sun, in their
        // own shade when it is behind them.
        w2.globalCompositeOperation = 'destination-over';
        var hill = winter ? [112, 100, 88] : season === 'summer' ? [70, 94, 64] : [84, 102, 70];
        for(var b = 0; b < BANDS; b++){
          var g = w2.createLinearGradient(0, 0, w, 0);
          for(i = 0; i <= 2; i++) g.addColorStop(i / 2, rgb(mix(A.tone(hill, 0.16 + 0.17 * (1 - Math.cos((A.az - a0 - i / 2 * w / K) * RAD)) + 0.25 * Math.max(0, Math.sin(A.el * RAD))), c[2], [0.06, 0.26, 0.45, 0.63, 0.8, 0.93][b])));
          trace(function(a){ return at(s.layers[b], a); }); w2.fillStyle = g; w2.fill();
        }
        cv2.q = q; return cv2;
      }
      // Finish the slices not yet seen, nearest first, while nothing else is going on.
      function ahead(){
        idle = 0; if(gone || !W) return;
        if(hold || glide || ask || sliding){ rest(); return; }
        var n0 = Math.round((face % 360 + 360) % 360 / SLICE - 0.5), best = -1, far = 99;
        for(var n = 0; n < 15; n++){ var z = Math.abs(((n - n0) % 15 + 22) % 15 - 7); if((!tiles[n] || tiles[n].q < fine) && z < far){ far = z; best = n; } }
        if(best < 0){ // then the trees of the other seasons, so switching is quick
          ['leafy', 'bare', 'pine'].some(function(k){ for(var v = 0; v < SHAPES; v++) if(!models[k + v + 'x1']){ model(k, v); rest(); return true; } });
          return;
        }
        var p = sunAt(s.lat, s.lon, season, min), c = pal(p.el), seen = far * SLICE < half + SLICE;
        tiles[best] = slice(best, light(p, c), c, fine); if(seen) later(); rest();
      }
      api.stop = function(){ clearTimeout(idle); clearTimeout(catchUp); tiles = {}; art = {}; };
      function rest(ms){ clearTimeout(idle); idle = setTimeout(ahead, ms || 30); }
      function draw(){
        ask = 0; if(gone || !W) return;
        var p = sunAt(s.lat, s.lon, season, min), c = pal(p.el), d, q, t0 = performance.now(); eye = level(); var base = Math.max(H * 0.3, eye);
        // While the time slider moves, the sun and sky follow at once; on a slow device the
        // trees catch up a few times a second.
        var behind = sliding && art.key && art.key !== season + min && t0 - relit < cost * 3, A = behind ? art : light(p, c), fresh = !behind && !Object.keys(tiles).length;
        var g = x.createLinearGradient(0, 0, 0, base); g.addColorStop(0, rgb(c[0])); g.addColorStop(1, rgb(c[1]));
        x.fillStyle = g; x.fillRect(0, 0, W, H);
        d = off(p.az);
        if(p.el > -2 && Math.abs(d) < 75){
          q = X(d); var py = big ? Y(p.el, d) : Math.max(Y(p.el, d), 22), r = H * 0.6, s1 = x.createRadialGradient(q, py, 0, q, py, r);
          s1.addColorStop(0, 'rgba(255,240,208,.9)'); s1.addColorStop(0.07, 'rgba(255,226,176,.5)'); s1.addColorStop(1, 'rgba(255,214,160,0)');
          x.fillStyle = s1; x.fillRect(q - r, 0, 2 * r, H);
          x.fillStyle = '#FFF9EC'; x.beginPath(); x.arc(q, py, 9, 0, 7); x.fill();
        }
        // The panorama, seen through the lens in narrow upright strips.
        x.save(); x.setTransform(1, 0, 0, 1, 0, 0);
        var wide = cv.width, dp = wide / W, step = Math.max(3, Math.round(3 * dp)), turned = (face % 360 + 360) % 360;
        for(var i = 0; i < wide; i += step){
          var l = Math.atan((i / dp - W / 2) / F) / RAD, rr = Math.atan(((i + step) / dp - W / 2) / F) / RAD, a = (turned + l + 360) % 360, n = Math.floor(a / SLICE) % 15;
          var t = tiles[n] || (tiles[n] = slice(n, A, c, quick || hold || glide ? fine / 2 : fine)), u = t.width / (SLICE + 2 * PAD), z = 1 / Math.cos((l + rr) / 2 * RAD);
          x.drawImage(t, (a - n * SLICE + PAD) * u, 0, (rr - l) * u, t.height, i, (eye - HIGH * V * z) * dp, step, (HIGH - LOW) * V * z * dp);
        }
        x.restore();
        if(fresh){ relit = performance.now(); cost = relit - t0; }
        clearTimeout(catchUp); if(behind) catchUp = setTimeout(later, cost * 3);
        else { rest(quick ? 160 : 30); quick = sliding = false; }
        // Named peaks in one row.
        x.textAlign = 'left'; var by = big ? Math.max(70, H * 0.12) : 14;
        names.forEach(function(n){
          d = off(n.az); if(Math.abs(d) > half + 12 || Y(n.el, d) < by + 44) return;
          var qx = X(d), bx = qx - n.w / 2; if(!big && bx + n.w > W - 62 && bx < W) return; // the button is there
          x.strokeStyle = 'rgba(255,255,255,.75)'; x.lineWidth = 1; x.beginPath(); x.moveTo(qx, by + 38); x.lineTo(qx, Y(n.el, d)); x.stroke();
          x.fillStyle = '#121410'; x.beginPath(); if(x.roundRect) x.roundRect(bx, by, n.w, 38, 8); else x.rect(bx, by, n.w, 38); x.fill();
          x.fillStyle = '#EEEBE0'; x.font = '500 13px Jost, sans-serif'; x.fillText(n.name, bx + 9, by + 16);
          x.font = '400 12px Jost, sans-serif'; x.fillText(n.sub, bx + 9, by + 31);
        });
        var clearOf = s.ft ? high.offsetLeft + high.offsetWidth + 40 : 0;
        x.textAlign = 'center'; x.fillStyle = '#fff'; x.font = '500 13px Jost, sans-serif';
        x.shadowColor = 'rgba(0,0,0,.65)'; x.shadowBlur = 4;
        WAYS.forEach(function(n, j){ d = off(j * 45); if(Math.abs(d) < half + 8 && X(d) > clearOf) x.fillText(n, X(d), H - 16); }); x.shadowBlur = 0;
        out.textContent = clock(min); rng.setAttribute('aria-valuetext', clock(min));
      }
      function later(){ if(!ask) ask = requestAnimationFrame(draw); }
      function told(){ cv.setAttribute('aria-label', 'Drawing of the ridgeline around this property, facing ' + WAYS[Math.round(((face % 360) + 360) % 360 / 45) % 8].toLowerCase() + (names.length ? '. Peaks around it: ' + names.slice(0, 6).map(function(q){ return q.name; }).join(', ') : '')); }
      function size(){
        var w = box.clientWidth, h = box.clientHeight;
        if(!w || (w === W && h === H)) return;
        var first = !W; W = w; H = h; half = Math.min(82, Math.max(54, w / 10)) / 2; F = W / 2 / Math.tan(half * RAD);
        V = F * RAD * (big ? 1.3 : 1.4);
        // The highest and lowest the picture can show, so nothing out of sight is painted.
        var peak = 0; for(var i = 0; i < N; i++) peak = Math.max(peak, s.hor[i], s.trees[i]);
        HIGH = Math.min(peak + 2, big ? 75 : H * 0.6 / V + Math.max(0, peak - H * 0.3 / V) + 1); LOW = big ? -38 : -H * 0.4 / V - 1;
        // First look: face the view, turned just enough to have the sun in the frame.
        if(first){ var aim = (sunAt(s.lat, s.lon, season, min).az - s.face + 540) % 360 - 180, lim = half * 0.6; if(Math.abs(aim) < lim + 40) face += Math.sign(aim) * Math.max(0, Math.abs(aim) - lim); }
        // Peak labels: the tallest on the skyline first; one that would touch another is left
        // out whichever way the picture is turned, so none blink on and off.
        names = [];
        s.peaks.forEach(function(q){
          var sub = q.ft.toLocaleString('en-US') + ' ft, ' + q.mi + ' mi', n; x.font = '500 13px Jost, sans-serif'; n = x.measureText(q.name).width;
          x.font = '400 12px Jost, sans-serif'; n = Math.max(n, x.measureText(sub).width) + 18;
          if(!names.some(function(u){ return Math.abs((u.az - q.az + 540) % 360 - 180) * RAD * F < (u.w + n) / 2 + 12; })) names.push({az: q.az, el: q.el, name: q.name, sub: sub, w: n});
        });
        var dpr = Math.min(2, root.devicePixelRatio || 1); cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); x.setTransform(dpr, 0, 0, dpr, 0, 0);
        tiles = {}; quick = true;
        // Keep all 15 slices together under about 30 million dots.
        fine = Math.min(dpr, Math.sqrt(3e7 / (15 * (SLICE + 2) * F * RAD * (HIGH - LOW) * V * 1.2)));
        told(); draw();
      }
      // Turning. A release keeps the finger's speed and dies away; a button or key turns a set step.
      function used(){ if(hint) hint.classList.add('is-done'); }
      function coast(step){ cancelAnimationFrame(glide); glide = requestAnimationFrame(function f(t){ if(gone) return; if(step(t)) glide = requestAnimationFrame(f); else { glide = 0; told(); } later(); }); }
      function turn(by, now){
        used(); cancelAnimationFrame(glide); var from = face, t0 = 0;
        if(now || o.reduced()){ face = from + by; told(); later(); return; }
        coast(function(t){ t0 = t0 || t; var q = Math.min(1, (t - t0) / 300); face = from + by * (1 - Math.pow(1 - q, 3)); return q < 1; });
      }
      box.onpointerdown = function(e){
        if(e.button || !e.isPrimary) return;
        cancelAnimationFrame(glide); hold = {id: e.pointerId, x: e.clientX, y: e.clientY, tilt: tilt, moved: false, face: face, v: 0, t: e.timeStamp, lx: e.clientX}; box.setPointerCapture(e.pointerId); box.classList.add('is-held');
      };
      box.onpointermove = function(e){
        if(!hold || e.pointerId !== hold.id) return;
        var dt = e.timeStamp - hold.t, k = 1 / (F * RAD);
        if(dt > 0){ hold.v = hold.v * 0.4 - (e.clientX - hold.lx) * k / dt * 0.6; hold.t = e.timeStamp; hold.lx = e.clientX; }
        face = hold.face - (e.clientX - hold.x) * k; if(Math.abs(e.clientX - hold.x) + Math.abs(e.clientY - hold.y) > 7){ hold.moved = true; used(); }
        if(big) tilt = Math.max(-16, Math.min(40, hold.tilt + (e.clientY - hold.y) / V));
        later();
      };
      box.onpointerup = box.onpointercancel = function(e){
        if(!hold || e.pointerId !== hold.id) return;
        var v = e.type === 'pointerup' && e.timeStamp - hold.t < 60 ? Math.max(-0.25, Math.min(0.25, hold.v)) : 0, last = 0, tap = e.type === 'pointerup' && !hold.moved; hold = null; box.classList.remove('is-held');
        if(tap && !big){ told(); grow(true); return; }
        if(Math.abs(v) < 0.01 || o.reduced()){ told(); return; }
        coast(function(t){ var dt = last ? Math.min(40, t - last) : 16; last = t; face += v * dt; v *= Math.exp(-dt / 220); return Math.abs(v) > 0.003; });
      };
      box.onkeydown = function(e){ var k = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0; if(k && !e.altKey && !e.metaKey && !e.ctrlKey){ e.preventDefault(); e.stopPropagation(); turn(k * 15, true); } };
      el.onclick = function(e){
        var b = e.target.closest('[data-sky],[data-season],[data-sky-big]'); if(!b) return;
        var kbd = e.detail === 0;
        if(b.hasAttribute('data-sky-big')){ grow(!big); return; }
        if(b.hasAttribute('data-sky')){ turn(+b.getAttribute('data-sky') * 45, kbd); return; }
        season = b.getAttribute('data-season'); var was = min;
        el.querySelectorAll('[data-season]').forEach(function(q){ q.setAttribute('aria-pressed', q === b ? 'true' : 'false'); });
        o.indicator(b.parentNode, b, kbd); txt.textContent = say(s, season);
        // Keep the time of day, unless it is dark by then in this season.
        if(sunAt(s.lat, s.lon, season, was).el < 0) start(); else min = was;
        quick = true; later();
      };
      // The big view: the same block, lifted over the page (the popover top layer, so no
      // parent can clip it). A spacer holds its place, so the page does not jump.
      var spacer = null, grip = el.querySelector('[data-sky-big]');
      function keys(e){
        if(e.key === 'Escape'){ e.preventDefault(); e.stopImmediatePropagation(); grow(false); return; }
        if(e.key !== 'Tab') return;
        var f = Array.prototype.filter.call(el.querySelectorAll('button,input,[tabindex="0"]'), function(n){ return n.offsetParent !== null || n.getClientRects().length; }), i = f.indexOf(document.activeElement);
        e.preventDefault(); e.stopImmediatePropagation(); f[(i + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus();
      }
      function grow(on, quiet){
        if(on === big) return; big = on; tilt = 0; cancelAnimationFrame(glide); glide = 0;
        if(on){
          spacer = document.createElement('div'); spacer.style.height = el.offsetHeight + 'px'; el.before(spacer);
          el.classList.add('is-big'); el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-label', 'Skyline and sun, large view');
          if(el.showPopover){ el.setAttribute('popover', 'manual'); el.showPopover(); }
          root.addEventListener('keydown', keys, true);
        } else {
          root.removeEventListener('keydown', keys, true);
          if(el.hidePopover && el.hasAttribute('popover')){ el.hidePopover(); el.removeAttribute('popover'); }
          ['role', 'aria-modal', 'aria-label'].forEach(function(n){ el.removeAttribute(n); });
          el.classList.remove('is-big'); if(spacer) spacer.remove(); spacer = null;
        }
        grip.setAttribute('aria-label', on ? 'Close the large view' : 'Open the large view'); grip.setAttribute('aria-expanded', on ? 'true' : 'false');
        if(quiet) return;
        size(); o.indicator(el.querySelector('.seg'), el.querySelector('[data-season="' + season + '"]'), true);
        grip.focus({preventScroll: true}); if(o.big) o.big(on);
      }
      api.big = function(){ return big; };
      api.shrink = function(quiet){ grow(false, quiet); };
      rng.oninput = function(){ min = +rng.value; quick = sliding = true; later(); };
      el.querySelectorAll('[data-season]').forEach(function(q){ q.setAttribute('aria-pressed', q.getAttribute('data-season') === season ? 'true' : 'false'); });
      if(hint) hint.classList.remove('is-done');
      high.hidden = !s.ft; high.textContent = s.ft ? 'Elevation about ' + s.ft.toLocaleString('en-US') + ' ft' : '';
      start();
      el.hidden = false; size();
      o.indicator(el.querySelector('.seg'), el.querySelector('[data-season="' + season + '"]'), true);
      if(root.ResizeObserver){ ro = new ResizeObserver(size); ro.observe(box); }
      return true;
    }).catch(function(e){ if(!gone && e && e.name !== 'AbortError') console.warn('[skyline]', e.message || e); return false; });
    return api;
  }

  root.SunView = {mount: mount, states: states, pin: pin, _: {clock: clock, sunAt: sunAt, sunDay: sunDay, at: at, say: say, unpack: unpack, load: load, plant: plant, near: near, N: N, RINGS: RINGS, GN: GN, TN: TN, SEASONS: SEASONS}};
})(typeof window !== 'undefined' ? window : globalThis);
