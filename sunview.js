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
  var indexP = null;
  function json(url, sig){ return fetch(url, {signal: sig}).then(function(r){ if(!r.ok) throw new Error(url + ' ' + r.status); return r.json(); }); }
  // The listing's drawing, or null when it has none or its map pin has moved.
  function load(base, key, lat, lon, sig){
    if(!indexP) indexP = json(base + 'index.json').catch(function(e){ indexP = null; throw e; });
    return indexP.then(function(ix){
      if(!key || !Object.prototype.hasOwnProperty.call(ix, key) || ix[key] !== pin(lat, lon)) return null;
      return json(base + encodeURIComponent(key) + '.json?p=' + ix[key], sig).then(function(s){
        var L = unpack(s.angles); s.lat = lat; s.lon = lon; s.pines = L.pop(); s.trees = L.pop(); s.layers = L;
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
  // takes the leaves off. Positions and shapes are made up; how high they reach in each
  // direction is the tree map's. No Math.random: every visit draws the same picture.
  function dice(n){ return function(){ n = (n * 16807) % 2147483647; return n / 2147483647; }; }
  // {a: direction, top: degrees up, tall: degrees, v: shape, green: keeps its needles}, back row first.
  function plant(trees, pines){
    var rnd = dice(11), rows = [[], [], [], [], []]; // far to near, each lower down the slope
    rows.forEach(function(row, r){
      for(var a = 0; a < 360; a += 1.1 + rnd() * 0.9){
        var t = at(trees, a), p = at(pines, a), green = p > -8 && p > t - 2.5;
        var drop = r ? r * (2.2 + r * 0.5) + rnd() * 1.6 : 0, tall = Math.min(12, Math.max(4.5, (t + 11) * 0.62)) * (0.85 + rnd() * 0.15) * (1 + r * 0.12);
        if(t > -8) row.push({a: a, top: t - drop, tall: tall, v: Math.floor(rnd() * 4), green: green});
        // Evergreens lower down, among trees that lose their leaves.
        if(!green && p > -7 && !r) rows[1].push({a: a, top: p, tall: Math.min(9, Math.max(4, (p + 11) * 0.6)), v: Math.floor(rnd() * 4), green: true});
      }
    });
    return rows;
  }
  var SW = 120, SH = 160;
  // One tree, standing on the bottom edge of a small canvas, its tip at the top edge.
  function tree(kind, n, tone, lit){
    var c = document.createElement('canvas'), x = c.getContext('2d'), rnd = dice(97 + n * 131), i; c.width = SW; c.height = SH;
    x.fillStyle = x.strokeStyle = rgb(tone); x.lineCap = 'round';
    if(kind === 'pine'){
      x.fillRect(SW / 2 - 2.5, SH - 30, 5, 30);
      for(i = 0; i < 8; i++){
        var y0 = i * 17, w = 7 + i * 5.2 + rnd() * 3;
        x.beginPath(); x.moveTo(SW / 2, y0); x.lineTo(SW / 2 + w, y0 + 29 + rnd() * 3); x.lineTo(SW / 2, y0 + 24); x.lineTo(SW / 2 - w, y0 + 29 + rnd() * 3); x.fill();
      }
    } else if(kind === 'leafy'){
      x.fillRect(SW / 2 - 3, SH * 0.6, 6, SH * 0.4);
      var puffs = [[60, 24, 24], [40, 42, 25], [81, 44, 25], [28, 68, 24], [60, 62, 34], [92, 70, 24], [44, 90, 24], [77, 92, 24]];
      puffs.forEach(function(q){ q[0] += (rnd() - 0.5) * 12; q[1] += rnd() * 6; x.beginPath(); x.arc(q[0], q[1], q[2], 0, 7); x.fill(); });
      x.fillStyle = rgb(lit); x.globalAlpha = 0.5;
      puffs.forEach(function(q){ x.beginPath(); x.arc(q[0] - 3, q[1] - 5, q[2] * 0.62, 0, 7); x.fill(); });
    } else {
      var limb = function(px, py, ang, len, wd, deep){
        var x2 = px + Math.sin(ang) * len, y2 = py - Math.cos(ang) * len;
        x.lineWidth = wd; x.beginPath(); x.moveTo(px, py); x.lineTo(x2, y2); x.stroke();
        if(deep) for(var j = 0; j < 4; j++){ var f = 0.35 + 0.2 * j; limb(px + (x2 - px) * f, py + (y2 - py) * f, ang + (j % 2 ? -1 : 1) * (0.4 + rnd() * 0.35), len * (0.52 - j * 0.07), Math.max(0.9, wd * 0.55), deep - 1); }
      };
      limb(SW / 2, SH, (rnd() - 0.5) * 0.08, SH * 0.58, 5, 0);
      limb(SW / 2, SH * 0.44, (rnd() - 0.5) * 0.12, SH * 0.42, 3, 2);
      for(i = 0; i < 5; i++) limb(SW / 2, SH * (0.66 - i * 0.07), (i % 2 ? -1 : 1) * (0.55 + rnd() * 0.3), SH * (0.34 - i * 0.02), 2.4, 2);
    }
    return c;
  }

  // el: #lvSky, hidden, its markup in overlays.js. Resolves true once drawn, false
  // when this listing should show nothing. The picture is what a camera at the map pin
  // sees; dragging, the arrow buttons and the arrow keys turn it, all the way around.
  function mount(el, o){
    var ctl = new AbortController(), gone = false, ro = null, glide = 0, ask = 0;
    var api = {destroy: function(){
      gone = true; ctl.abort(); if(ro) ro.disconnect(); cancelAnimationFrame(glide); cancelAnimationFrame(ask);
      var c = el.querySelector('canvas'), b = el.querySelector('.lv-sky-look'); c.width = c.height = 0;
      b.onpointerdown = b.onpointermove = b.onpointerup = b.onpointercancel = b.onkeydown = null; el.hidden = true;
    }};
    api.ready = load(o.base, o.key, o.lat, o.lng, ctl.signal).then(function(s){
      if(!s || gone) return false;
      api.said = s.said;
      var box = el.querySelector('.lv-sky-look'), cv = el.querySelector('canvas'), x = cv.getContext('2d'), hint = el.querySelector('.lv-sky-hint');
      var rng = el.querySelector('input'), out = el.querySelector('output'), txt = el.querySelector('.lv-sky-say');
      var W = 0, H = 0, F = 1, V = 1, half = 40, face = s.face, season = 'spring', min = 720, cols = [], names = [];
      var rows = plant(s.trees, s.pines), art = {}, hi = Math.max.apply(null, s.hor);
      function start(){
        var d = s.sun[season].raw, west = s.face > 180;
        min = west ? (d.down || 1080) - 25 : (d.up || 480) + 25;
        min = Math.round(min / 5) * 5; rng.value = min; txt.textContent = say(s, season);
      }
      function off(a){ return ((a - face) % 360 + 540) % 360 - 180; } // degrees right of center
      function X(d){ return W / 2 + Math.tan(d * RAD) * F; }
      function Y(e, d){ return H * 0.76 - e * V / Math.cos(d * RAD); }
      function shape(hor, drop, fill){
        x.beginPath(); x.moveTo(0, H);
        for(var i = 0; i < cols.length; i++) x.lineTo(i * 2, Math.min(H, Y(at(hor, face + cols[i]) - drop, cols[i])));
        x.lineTo(W, H); x.fillStyle = fill; x.fill();
      }
      function paint(c){
        // The tree pictures are kept until the light or the season changes.
        var key = season + c[3].map(Math.round).join(); if(art.key === key) return art;
        var l = (c[3][0] + c[3][1] + c[3][2]) / 3, winter = season === 'winter';
        art = {key: key, wood: [l * 1.2, l * 1.04, l * 0.9], dark: mix(c[3], [10, 16, 12], 0.45), rows: []};
        for(var r = 0; r < rows.length; r++){
          var set = {pine: [], soft: []}, green = mix(mix(c[3], [10, 16, 12], 0.2), [8, 14, 11], r * 0.15), twig = mix(art.wood, [26, 21, 17], 0.34 + r * 0.1);
          for(var n = 0; n < 4; n++){
            set.pine.push(tree('pine', n, mix(green, [8, 20, 20], 0.35), green));
            set.soft.push(winter ? tree('bare', n, twig) : tree('leafy', n, green, mix(green, [c[3][0] * 1.35, c[3][1] * 1.3, c[3][2] * 1.15], 0.85 - r * 0.08)));
          }
          art.rows.push(set);
        }
        return art;
      }
      function draw(){
        ask = 0; if(gone || !W) return;
        var p = sunAt(s.lat, s.lon, season, min), c = pal(p.el), A = paint(c), winter = season === 'winter', base = H * 0.76, d, b;
        var g = x.createLinearGradient(0, 0, 0, base); g.addColorStop(0, rgb(c[0])); g.addColorStop(1, rgb(c[1]));
        x.fillStyle = g; x.fillRect(0, 0, W, H);
        d = off(p.az);
        if(p.el > -2 && Math.abs(d) < 75){
          var q = X(d), py = Math.max(Y(p.el, d), 22), r = H * 0.6, s1 = x.createRadialGradient(q, py, 0, q, py, r);
          s1.addColorStop(0, 'rgba(255,240,208,.9)'); s1.addColorStop(0.07, 'rgba(255,226,176,.5)'); s1.addColorStop(1, 'rgba(255,214,160,0)');
          x.fillStyle = s1; x.fillRect(q - r, 0, 2 * r, H);
          x.fillStyle = '#FFF9EC'; x.beginPath(); x.arc(q, py, 9, 0, 7); x.fill();
        }
        for(b = BANDS - 1; b >= 0; b--){
          var near = winter ? mix(c[3], A.wood, 0.75) : c[3];
          shape(s.layers[b], 0, rgb(mix(near, c[2], [0, 0.2, 0.4, 0.6, 0.8, 1][b])));
        }
        // The wooded ground near the home, in front of everything. It stays put in winter:
        // only the leaves go, and what is behind shows a little between the branches.
        rows.forEach(function(row, r){
          var body = winter ? mix(A.wood, [26, 21, 17], r * 0.09) : mix(A.dark, [8, 14, 11], r * 0.15);
          x.globalAlpha = winter ? [0.45, 0.7, 1, 1, 1][r] : 1;
          shape(s.trees, 2.4 + r * (2.4 + r * 0.5), rgb(body)); x.globalAlpha = 1;
          row.forEach(function(t){
            d = off(t.a); if(Math.abs(d) > half + 8) return;
            var y = Y(t.top, d), h = t.tall * V / Math.cos(d * RAD), w = h * SW / SH * (t.green ? 0.72 : 1); if(y > H) return;
            x.drawImage((t.green ? A.rows[r].pine : A.rows[r].soft)[t.v], X(d) - w / 2, y, w, h);
          });
        });
        // Named peaks in one row.
        x.textAlign = 'left'; var by = Math.max(10, Math.min(Y(hi, 0) - 66, H * 0.3));
        names.forEach(function(n){
          d = off(n.az); if(Math.abs(d) > half + 12) return;
          var qx = X(d), bx = qx - n.w / 2;
          x.strokeStyle = 'rgba(255,255,255,.75)'; x.lineWidth = 1; x.beginPath(); x.moveTo(qx, by + 38); x.lineTo(qx, Y(n.el, d)); x.stroke();
          x.fillStyle = '#121410'; x.beginPath(); if(x.roundRect) x.roundRect(bx, by, n.w, 38, 8); else x.rect(bx, by, n.w, 38); x.fill();
          x.fillStyle = '#EEEBE0'; x.font = '500 13px Jost, sans-serif'; x.fillText(n.name, bx + 9, by + 16);
          x.font = '400 12px Jost, sans-serif'; x.fillText(n.sub, bx + 9, by + 31);
        });
        x.textAlign = 'center'; x.fillStyle = '#fff'; x.font = '500 13px Jost, sans-serif';
        WAYS.forEach(function(n, j){ d = off(j * 45); if(Math.abs(d) < half + 8) x.fillText(n, X(d), H - 12); });
        out.textContent = clock(min); rng.setAttribute('aria-valuetext', clock(min));
      }
      function later(){ if(!ask) ask = requestAnimationFrame(draw); }
      function told(){ cv.setAttribute('aria-label', 'Drawing of the ridgeline around this property, facing ' + WAYS[Math.round(((face % 360) + 360) % 360 / 45) % 8].toLowerCase() + (names.length ? '. Peaks around it: ' + names.slice(0, 6).map(function(q){ return q.name; }).join(', ') : '')); }
      function size(){
        var w = box.clientWidth, h = box.clientHeight;
        if(!w || (w === W && h === H)) return;
        var first = !W; W = w; H = h; half = Math.min(82, Math.max(54, w / 10)) / 2; F = W / 2 / Math.tan(half * RAD);
        V = Math.min(F * RAD * 1.9, H * 0.42 / (hi + 1));
        cols = []; for(var i = 0; i <= W + 2; i += 2) cols.push(Math.atan((i - W / 2) / F) / RAD);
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
      var hold = null;
      box.onpointerdown = function(e){
        if(e.button || !e.isPrimary) return;
        cancelAnimationFrame(glide); hold = {id: e.pointerId, x: e.clientX, face: face, v: 0, t: e.timeStamp, lx: e.clientX}; box.setPointerCapture(e.pointerId); box.classList.add('is-held');
      };
      box.onpointermove = function(e){
        if(!hold || e.pointerId !== hold.id) return;
        var dt = e.timeStamp - hold.t, k = 1 / (F * RAD);
        if(dt > 0){ hold.v = hold.v * 0.4 - (e.clientX - hold.lx) * k / dt * 0.6; hold.t = e.timeStamp; hold.lx = e.clientX; }
        face = hold.face - (e.clientX - hold.x) * k; if(Math.abs(e.clientX - hold.x) > 6) used(); later();
      };
      box.onpointerup = box.onpointercancel = function(e){
        if(!hold || e.pointerId !== hold.id) return;
        var v = e.type === 'pointerup' && e.timeStamp - hold.t < 60 ? Math.max(-0.25, Math.min(0.25, hold.v)) : 0, last = 0; hold = null; box.classList.remove('is-held');
        if(Math.abs(v) < 0.01 || o.reduced()){ told(); return; }
        coast(function(t){ var dt = last ? Math.min(40, t - last) : 16; last = t; face += v * dt; v *= Math.exp(-dt / 220); return Math.abs(v) > 0.003; });
      };
      box.onkeydown = function(e){ var k = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0; if(k && !e.altKey && !e.metaKey && !e.ctrlKey){ e.preventDefault(); e.stopPropagation(); turn(k * 15, true); } };
      el.onclick = function(e){
        var b = e.target.closest('[data-sky],[data-season]'); if(!b) return;
        var kbd = e.detail === 0;
        if(b.hasAttribute('data-sky')){ turn(+b.getAttribute('data-sky') * 45, kbd); return; }
        season = b.getAttribute('data-season'); var was = min;
        el.querySelectorAll('[data-season]').forEach(function(q){ q.setAttribute('aria-pressed', q === b ? 'true' : 'false'); });
        o.indicator(b.parentNode, b, kbd); txt.textContent = say(s, season);
        // Keep the time of day, unless it is dark by then in this season.
        if(sunAt(s.lat, s.lon, season, was).el < 0) start(); else min = was;
        later();
      };
      rng.oninput = function(){ min = +rng.value; later(); };
      el.querySelectorAll('[data-season]').forEach(function(q){ q.setAttribute('aria-pressed', q.getAttribute('data-season') === season ? 'true' : 'false'); });
      if(hint) hint.classList.remove('is-done');
      start();
      el.hidden = false; size();
      o.indicator(el.querySelector('.seg'), el.querySelector('[data-season="' + season + '"]'), true);
      if(root.ResizeObserver){ ro = new ResizeObserver(size); ro.observe(box); }
      return true;
    }).catch(function(e){ if(!gone && e && e.name !== 'AbortError') console.warn('[skyline]', e.message || e); return false; });
    return api;
  }

  root.SunView = {mount: mount, states: states, pin: pin, _: {clock: clock, sunAt: sunAt, sunDay: sunDay, at: at, say: say, unpack: unpack, load: load, N: N, SEASONS: SEASONS}};
})(typeof window !== 'undefined' ? window : globalThis);
