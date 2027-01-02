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

  // el: #lvSky, hidden, its markup in overlays.js. Resolves true once drawn, false
  // when this listing should show nothing. The strip is one wide canvas in a native
  // scroller, so turning is ordinary scrolling.
  function mount(el, o){
    var ctl = new AbortController(), gone = false, ro = null;
    var api = {destroy: function(){ gone = true; ctl.abort(); if(ro) ro.disconnect(); var c = el.querySelector('canvas'); c.width = c.height = 0; el.hidden = true; }};
    api.ready = load(o.base, o.key, o.lat, o.lng, ctl.signal).then(function(s){
      if(!s || gone) return false;
      api.said = s.said;
      var box = el.querySelector('.lv-sky-scroll'), cv = el.querySelector('canvas'), x = cv.getContext('2d');
      var rng = el.querySelector('input'), out = el.querySelector('output'), txt = el.querySelector('.lv-sky-say');
      var W = 0, H = 0, VW = 0, k = 8, fov = 70, season = 'spring', min = 720, left = 0, ask = 0;
      function X(a){ return ((a - left) % 360 + 360) % 360 * k; }
      function start(){
        var d = s.sun[season].raw, west = s.face > 180;
        min = west ? (d.down || 1080) - 25 : (d.up || 480) + 25;
        min = Math.round(min / 5) * 5; rng.value = min; txt.textContent = say(s, season);
      }
      // Leafless trees: trunks and branches up to the height the leaves reach in summer, with
      // the view showing between them. The same trees every time (no Math.random).
      function bare(c, Y){
        var seed = 7; function rnd(){ seed = (seed * 16807) % 2147483647; return seed / 2147483647; }
        function limb(px1, py1, ang, len, wd, deep){
          var x2 = px1 + Math.sin(ang) * len, y2 = py1 - Math.cos(ang) * len;
          x.lineWidth = wd; x.beginPath(); x.moveTo(px1, py1); x.lineTo(x2, y2); x.stroke();
          if(!deep) return;
          for(var j = 0; j < 3; j++){ var f = 0.45 + 0.27 * j; limb(px1 + (x2 - px1) * f, py1 + (y2 - py1) * f, ang + (j % 2 ? -1 : 1) * (0.45 + rnd() * 0.35), len * (0.5 - j * 0.08), wd * 0.6, deep - 1); }
        }
        x.strokeStyle = rgb(mix(c[3], [44, 38, 32], 0.6)); x.lineCap = 'round';
        for(var q = 3; q < W; q += 7 + rnd() * 9){
          var a = left + q / k, t = Y(at(s.trees, a)), g = Math.min(H, Y(at(s.pines, a)));
          if(g - t < 3 || t > H) { rnd(); continue; } // green here, or no tree
          var tall = Math.min(78, Math.max(16, (H - t) * 0.75)) * (0.8 + rnd() * 0.2), lean = (rnd() - 0.5) * 0.12, foot = Math.min(H, g);
          x.globalAlpha = 0.85; x.lineWidth = Math.max(1, tall / 34);
          x.beginPath(); x.moveTo(q, foot); x.lineTo(q, t + tall * 0.55); x.stroke();
          limb(q, t + tall * 0.55, lean, tall * 0.55, Math.max(0.9, tall / 42), 2);
          for(var b = 0; b < 4; b++) limb(q, t + tall * (0.5 + b * 0.13), (b % 2 ? -1 : 1) * (0.6 + rnd() * 0.35), tall * (0.28 + rnd() * 0.1), Math.max(0.7, tall / 60), 1);
        }
        x.globalAlpha = 1; x.lineCap = 'butt';
      }
      function draw(){
        ask = 0;
        var p = sunAt(s.lat, s.lon, season, min), c = pal(p.el), hi = Math.max.apply(null, s.hor);
        var v = Math.min(k * 1.9, H * 0.42 / (hi + 1)), base = H * 0.76, i, a, px0;
        function Y(e){ return base - e * v; }
        var g = x.createLinearGradient(0, 0, 0, base); g.addColorStop(0, rgb(c[0])); g.addColorStop(1, rgb(c[1]));
        x.fillStyle = g; x.fillRect(0, 0, W, H);
        if(p.el > -2){
          px0 = X(p.az); var py = Math.max(Y(p.el), 22), r = H * 0.6;
          [px0, px0 - 360 * k, px0 + 360 * k].forEach(function(q){
            if(q < -r || q > W + r) return;
            var s1 = x.createRadialGradient(q, py, 0, q, py, r);
            s1.addColorStop(0, 'rgba(255,240,208,.9)'); s1.addColorStop(0.07, 'rgba(255,226,176,.5)'); s1.addColorStop(1, 'rgba(255,214,160,0)');
            x.fillStyle = s1; x.fillRect(q - r, 0, 2 * r, H);
            x.fillStyle = '#FFF9EC'; x.beginPath(); x.arc(q, py, 9, 0, 7); x.fill();
          });
        }
        for(var b = BANDS - 1; b >= 0; b--){
          var tone = mix(c[3], c[2], [0, 0.2, 0.4, 0.6, 0.8, 1][b]);
          x.beginPath(); x.moveTo(0, H);
          for(i = 0; i <= W + 2; i += 2) x.lineTo(i, Y(at(s.layers[b], left + i / k)));
          x.lineTo(W, H); x.fillStyle = rgb(tone); x.fill();
        }
        // Trees close to the home, in front of everything. In winter only the ones that
        // stay green keep their leaves.
        var full = season === 'winter' ? s.pines : s.trees;
        if(full !== s.trees) bare(c, Y);
        x.beginPath(); x.moveTo(0, H);
        for(i = 0; i <= W + 2; i += 2) x.lineTo(i, Math.min(H, Y(at(full, left + i / k)) + (at(full, left + i / k) < -8 ? 0 : i % 6 ? 1.5 : -1.5)));
        x.lineTo(W, H); x.fillStyle = rgb(mix(c[3], [10, 16, 12], 0.45)); x.fill();
        // Named peaks in one row. The tallest on the skyline get a label first; a
        // name with no room is left out.
        x.textAlign = 'left'; var used = [], by = Math.max(10, Math.min(Y(hi) - 66, H * 0.3));
        s.peaks.forEach(function(q){
          var qx = X(q.az), n2 = q.ft.toLocaleString('en-US') + ' ft, ' + q.mi + ' mi';
          x.font = '500 13px Jost, sans-serif'; var w = x.measureText(q.name).width;
          x.font = '400 12px Jost, sans-serif'; w = Math.max(w, x.measureText(n2).width) + 18;
          var bx = Math.min(Math.max(qx - w / 2, 4), W - w - 4);
          if(used.some(function(u){ return bx < u[1] + 14 && bx + w > u[0] - 14; })) return;
          used.push([bx, bx + w]);
          x.strokeStyle = 'rgba(255,255,255,.75)'; x.lineWidth = 1; x.beginPath(); x.moveTo(qx, by + 38); x.lineTo(qx, Y(q.el)); x.stroke();
          x.fillStyle = '#121410'; x.beginPath(); if(x.roundRect) x.roundRect(bx, by, w, 38, 8); else x.rect(bx, by, w, 38); x.fill();
          x.fillStyle = '#EEEBE0'; x.font = '500 13px Jost, sans-serif'; x.fillText(q.name, bx + 9, by + 16);
          x.font = '400 12px Jost, sans-serif'; x.fillText(n2, bx + 9, by + 31);
        });
        x.textAlign = 'center'; x.fillStyle = '#fff'; x.font = '500 13px Jost, sans-serif';
        ['North', 'Northeast', 'East', 'Southeast', 'South', 'Southwest', 'West', 'Northwest'].forEach(function(n, j){ a = X(j * 45); if(a > 34 && a < W - 34) x.fillText(n, a, H - 12); });
        out.textContent = clock(min); rng.setAttribute('aria-valuetext', clock(min));
        cv.setAttribute('aria-label', 'Drawing of the ridgeline around this property' + (s.peaks.length ? ', with ' + s.peaks.slice(0, 6).map(function(q){ return q.name; }).join(', ') : ''));
      }
      function later(){ if(!ask) ask = requestAnimationFrame(draw); }
      function size(){
        var w = box.clientWidth, h = box.clientHeight;
        if(!w || (w === VW && h === H)) return;
        // First look: face the view, turned just enough to have the sun in the frame.
        var aim = (sunAt(s.lat, s.lon, season, min).az - s.face + 540) % 360 - 180, lim = Math.min(110, Math.max(56, w / 9)) * 0.28;
        var mid = VW ? (box.scrollLeft + VW / 2) / k : 180 + (Math.abs(aim) < lim + 40 ? Math.sign(aim) * Math.max(0, Math.abs(aim) - lim) : 0);
        VW = w; H = h; fov = Math.min(110, Math.max(56, w / 9)); k = w / fov; W = Math.round(360 * k); left = s.face - 180;
        var d = Math.min(2, root.devicePixelRatio || 1, 8000 / W);
        cv.style.width = W + 'px'; cv.width = Math.round(W * d); cv.height = Math.round(H * d); x.setTransform(d, 0, 0, d, 0, 0);
        draw(); box.scrollLeft = mid * k - w / 2; ends();
      }
      var prev = el.querySelector('[data-sky="-1"]'), next = el.querySelector('[data-sky="1"]');
      function ends(){ prev.disabled = box.scrollLeft < 2; next.disabled = box.scrollLeft > W - VW - 2; }
      el.onclick = function(e){
        var b = e.target.closest('[data-sky],[data-season]'); if(!b) return;
        var kbd = e.detail === 0;
        if(b.hasAttribute('data-sky')){ box.scrollBy({left: +b.getAttribute('data-sky') * VW * 0.6, behavior: kbd || o.reduced() ? 'auto' : 'smooth'}); return; }
        season = b.getAttribute('data-season'); var was = min;
        el.querySelectorAll('[data-season]').forEach(function(q){ q.setAttribute('aria-pressed', q === b ? 'true' : 'false'); });
        o.indicator(b.parentNode, b, kbd); txt.textContent = say(s, season);
        // Keep the time of day, unless it is dark by then in this season.
        if(sunAt(s.lat, s.lon, season, was).el < 0) start(); else min = was;
        later();
      };
      box.onscroll = ends;
      rng.oninput = function(){ min = +rng.value; later(); };
      el.querySelectorAll('[data-season]').forEach(function(q){ q.setAttribute('aria-pressed', q.getAttribute('data-season') === season ? 'true' : 'false'); });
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
