/*! motion.js: the CoryHelpsYouMove motion kit (docs/design-kit.md section 3).
 *
 * Classic script, load with `defer`. No dependencies. Exposes window.Motion.
 *
 * The Apple model in one line: the press frame only starts the motion,
 * heavy work happens before or after, and the motion itself runs on the
 * compositor (transform and opacity via the Web Animations API), so a busy
 * page cannot stall it once it has started.
 *
 * At load this file only adds `html.js`, one delegated pointerdown listener,
 * and (if the page has any) observers for reveals and skeletons. Nothing runs
 * on a timer or rAF while the page is idle.
 */
(function (win, doc) {
  'use strict';
  const root = doc.documentElement;
  root.classList.add('js');
  if (win.Motion) return;

  /* ------------------------------------------------------------------ */
  /* Tokens (mirror of css/kit.css; scripts never type a number)        */
  /* ------------------------------------------------------------------ */
  const SPRING = 'linear(0, 0.0195, 0.0681, 0.134, 0.2086, 0.2864, 0.3633, 0.4369, 0.5057, 0.5687, 0.6256, 0.6766, 0.7218, 0.7615, 0.7961, 0.8263, 0.8524, 0.8748, 0.8941, 0.9105, 0.9246, 0.9365, 0.9467, 0.9552, 0.9625, 0.9686, 0.9737, 0.9781, 0.9817, 0.9847, 0.9873, 0.9894, 0.9912, 0.9927, 0.9939, 0.995, 0.9958, 0.9965, 0.9971, 0.9976, 1)';
  const springOK = !!(win.CSS && CSS.supports && CSS.supports('transition-timing-function', 'linear(0, 1)'));
  const t = Object.freeze({
    press: 120, fast: 160, exit: 140, ui: 240, flight: 300, sheet: 360, reveal: 360, toastLife: 4800,
    easeOut: 'cubic-bezier(0.23, 1, 0.32, 1)',
    easeDrawer: 'cubic-bezier(0.32, 0.72, 0, 1)',
    easeSpring: springOK ? SPRING : 'cubic-bezier(0.23, 1, 0.32, 1)',
    easeSettle: 'cubic-bezier(0.34, 1.3, 0.5, 1)',
    easeFade: 'ease'
  });
  const DRAWER_SLOPE = 0.72 / 0.32; // start slope of --ease-drawer: lets a release start at finger speed
  const PROJECT = 260;              // spec: projected position = offset + v * 260 (v in px/ms)
  const FLICK = 0.25;               // px/ms

  const mqReduce = win.matchMedia ? win.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const reduced = () => !!(mqReduce && mqReduce.matches);
  const mqCoarse = win.matchMedia ? win.matchMedia('(pointer: coarse)') : null;
  const coarse = () => !!(mqCoarse && mqCoarse.matches);
  const raf = (fn) => win.requestAnimationFrame(fn);
  const raf2 = (fn) => raf(() => raf(fn)); // out of the press frame (inert, focus)
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const rubber = (o, d) => (o * d * 0.55) / (d + 0.55 * Math.abs(o));
  const vw = () => root.clientWidth || win.innerWidth;
  const vh = () => win.innerHeight;
  const prevent = (e) => e.preventDefault();
  const OPT_P = { capture: true, passive: true };

  /* Duration for a release so it starts at the finger's speed on the drawer curve. */
  function releaseDur(dist, speed, min, max) {
    if (reduced()) return t.fast;
    speed = Math.abs(speed);
    return clamp(speed > 0.01 ? (DRAWER_SLOPE * Math.abs(dist)) / speed : max, min, max);
  }

  /* cubic-bezier(x1, y1, x2, y2) as a function, for precomputed keyframes. */
  function bezier(x1, y1, x2, y2) {
    const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
    const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
    const sx = (u) => ((ax * u + bx) * u + cx) * u;
    return (x) => {
      if (x <= 0) return 0;
      if (x >= 1) return 1;
      let u = x;
      for (let i = 0; i < 8; i++) {
        const d = (3 * ax * u + 2 * bx) * u + cx, e = sx(u) - x;
        if (Math.abs(e) < 1e-5 || Math.abs(d) < 1e-6) break;
        u -= e / d;
      }
      if (Math.abs(sx(u) - x) > 1e-4) { // bisection fallback
        let lo = 0, hi = 1; u = x;
        for (let i = 0; i < 24; i++) { if (sx(u) > x) hi = u; else lo = u; u = (lo + hi) / 2; }
      }
      return ((ay * u + by) * u + cy) * u;
    };
  }
  const drawer = bezier(0.32, 0.72, 0, 1);

  /* Velocity from the last 80ms of movement; zero if the newest point is older than 100ms. */
  class Track {
    constructor() { this.p = []; }
    add(x, y, ts) {
      const p = this.p; p.push(x, y, ts);
      while (p.length > 6 && ts - p[2] > 120) p.splice(0, 3);
    }
    v(ts) {
      const p = this.p, n = p.length;
      if (n < 6) return { x: 0, y: 0 };
      const lt = p[n - 1];
      if (ts - lt > 100) return { x: 0, y: 0 };
      let i = n - 3;
      while (i >= 3 && lt - p[i - 1] <= 80) i -= 3;
      const dt = lt - p[i + 2];
      if (dt < 1) return { x: 0, y: 0 };
      return { x: (p[n - 3] - p[i]) / dt, y: (p[n - 2] - p[i + 1]) / dt };
    }
  }

  /* Stop every animation on an element, keeping what is on screen now. */
  function freeze(el) {
    const list = el.getAnimations ? el.getAnimations() : [];
    if (!list.length) return false;
    const cs = getComputedStyle(el), tf = cs.transform, op = cs.opacity, cp = cs.clipPath;
    list.forEach((a) => { a.onfinish = null; a.cancel(); });
    el.style.transform = tf === 'none' ? '' : tf;
    el.style.opacity = op;
    if (cp && cp !== 'none' && el.style.clipPath) el.style.clipPath = cp;
    return true;
  }
  function cancelAll(el) { if (el.getAnimations) el.getAnimations().forEach((a) => { a.onfinish = null; a.cancel(); }); }

  /* Run one WAAPI animation. The end state is written inline first, so no
     fill mode is needed and a cancel never leaves a stale frame. */
  function run(el, frames, dur, ease, done) {
    const last = frames[frames.length - 1];
    for (const k in last) if (k !== 'offset' && k !== 'easing') el.style[k] = last[k];
    const a = el.animate(frames, { duration: dur, easing: ease || t.easeOut });
    if (done) a.onfinish = done;
    return a;
  }
  function translateY(el) {
    const m = getComputedStyle(el).transform;
    if (!m || m === 'none') return 0;
    const v = m.match(/matrix(3d)?\(([^)]+)\)/);
    if (!v) return 0;
    const n = v[2].split(',').map(parseFloat);
    return v[1] ? n[13] : n[5];
  }
  function translateX(el) {
    const m = getComputedStyle(el).transform;
    if (!m || m === 'none') return 0;
    const v = m.match(/matrix(3d)?\(([^)]+)\)/);
    if (!v) return 0;
    const n = v[2].split(',').map(parseFloat);
    return v[1] ? n[12] : n[4];
  }

  /* ------------------------------------------------------------------ */
  /* Rects measured on pointerdown, before the click lands (rule 2)     */
  /* ------------------------------------------------------------------ */
  let RC = { t: -1e9, m: null };
  function cacheRects(e, tgt) {
    const host = tgt.closest('.lcard,.card,[data-zoom],[data-photos]');
    if (!host) return;
    const m = new Map();
    m.set(host, host.getBoundingClientRect());
    const img = tgt.closest('img') || host.querySelector('img');
    if (img) m.set(img, img.getBoundingClientRect());
    RC = { t: e.timeStamp, m };
  }
  function rectOf(el) {
    if (RC.m && RC.m.has(el) && performance.now() - RC.t < 1500) return RC.m.get(el);
    return el.getBoundingClientRect();
  }
  function onScreen(el) {
    if (!el || !el.isConnected) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.top > vh() || r.right < 0 || r.left > vw()) return null;
    return r;
  }

  /* ------------------------------------------------------------------ */
  /* Press: data-pressed, scroll-safe (rule 8)                          */
  /* ------------------------------------------------------------------ */
  const PRESS = '.btn,.chip,.icon-btn,.lcard,.card,[data-press],button,[role="button"],a.press,.tab,.seg-item,.row,.menu-item,.tabbar a,.nav-center a,.mobile-menu>a,.mobile-menu-links a,.search-pill,.theme-toggle,.nav-acct,.footer-social a';
  const INSTANT = '.nav,.tabbar,.sheet-head,.sheet-foot,.modal,.popover,.menu,.toast,.mv,[data-press-instant]';
  let pr = null;

  function pressOn() { if (pr) { pr.timer = 0; pr.on = true; pr.el.setAttribute('data-pressed', ''); } }
  function pressEnd(hold) {
    if (!pr) return;
    const p = pr; pr = null;
    clearTimeout(p.timer);
    doc.removeEventListener('pointermove', pressMove, OPT_P);
    doc.removeEventListener('pointerup', pressUp, OPT_P);
    doc.removeEventListener('pointercancel', pressCancel, OPT_P);
    doc.removeEventListener('scroll', pressCancel, OPT_P);
    if (hold && !p.on) { // a quick tap inside a scroller still gets a visible press
      p.el.setAttribute('data-pressed', '');
      setTimeout(() => p.el.removeAttribute('data-pressed'), t.press);
    } else p.el.removeAttribute('data-pressed');
  }
  function pressMove(e) {
    if (pr && e.pointerId === pr.id && Math.abs(e.clientX - pr.x) + Math.abs(e.clientY - pr.y) > 10) pressEnd(false);
  }
  function pressUp(e) { if (pr && e.pointerId === pr.id) pressEnd(true); }
  function pressCancel() { pressEnd(false); }

  function onDown(e) {
    if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const tgt = e.target;
    if (!tgt || !tgt.closest) return;
    if (pr) pressEnd(false);
    const el = tgt.closest(PRESS);
    if (el && !el.disabled && el.getAttribute('aria-disabled') !== 'true') {
      pr = { el, x: e.clientX, y: e.clientY, id: e.pointerId, timer: 0, on: false };
      if (e.pointerType !== 'mouse' && !el.closest(INSTANT)) pr.timer = setTimeout(pressOn, 100);
      else pressOn();
      doc.addEventListener('pointermove', pressMove, OPT_P);
      doc.addEventListener('pointerup', pressUp, OPT_P);
      doc.addEventListener('pointercancel', pressCancel, OPT_P);
      doc.addEventListener('scroll', pressCancel, OPT_P);
    }
    cacheRects(e, tgt);
    // The phone menu sheet (app.js owns open and close) can be dragged down.
    if (e.pointerType !== 'mouse') {
      const mm = tgt.closest('#mobileMenu.open');
      if (mm) sheetDown(e, menuSheet(mm));
    }
  }
  doc.addEventListener('pointerdown', onDown, OPT_P);

  /* ------------------------------------------------------------------ */
  /* Layers: Escape, focus trap, focus return                           */
  /* ------------------------------------------------------------------ */
  const stack = [];
  const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
  function focusables(el) {
    return Array.prototype.filter.call(el.querySelectorAll(FOCUSABLE), (n) => n.getClientRects().length && !n.closest('[inert]'));
  }
  function onKey(e) {
    const top = stack[stack.length - 1];
    if (!top) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); top.close(true); return; }
    if (e.key === 'Tab' && top.trap) {
      const f = focusables(top.el);
      if (!f.length) { e.preventDefault(); return; }
      const a = doc.activeElement, first = f[0], last = f[f.length - 1];
      if (e.shiftKey && (a === first || !top.el.contains(a))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (a === last || !top.el.contains(a))) { e.preventDefault(); first.focus(); }
      return;
    }
    if (top.key) top.key(e);
  }
  function pushLayer(l) { stack.push(l); if (stack.length === 1) doc.addEventListener('keydown', onKey, true); }
  function popLayer(l) {
    const i = stack.indexOf(l);
    if (i > -1) stack.splice(i, 1);
    if (!stack.length) doc.removeEventListener('keydown', onKey, true);
  }
  function showState(el) { el.setAttribute('data-state', 'open'); el.removeAttribute('aria-hidden'); }
  function hideState(el) { el.setAttribute('data-state', 'closed'); el.setAttribute('aria-hidden', 'true'); el.inert = true; }
  function focusIn(el, sel) {
    const f = (sel && el.querySelector(sel)) || el.querySelector('[autofocus]') || focusables(el)[0];
    if (f) f.focus({ preventScroll: true });
    else { if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1'); el.focus({ preventScroll: true }); }
  }
  function restoreFocus(n) { if (n && n.isConnected && n.focus) n.focus({ preventScroll: true }); }

  /* ------------------------------------------------------------------ */
  /* Shared-element flight: a window (overflow hidden) and the image in */
  /* it. Transform only. Keyframes are precomputed so the window's      */
  /* non-uniform scale and the image's counter-scale stay exact, which  */
  /* lets a cropped thumbnail grow into an uncropped photo.             */
  /* ------------------------------------------------------------------ */
  const lerp = (a, b, p) => a + (b - a) * p;
  const lerpR = (a, b, p) => ({ left: lerp(a.left, b.left, p), top: lerp(a.top, b.top, p), width: lerp(a.width, b.width, p), height: lerp(a.height, b.height, p) });
  const rect = (r) => ({ left: r.left, top: r.top, width: r.width, height: r.height });
  function cover(r, a) { // the photo rect that covers r, centred (object-fit: cover)
    if (r.width / r.height > a) { const h = r.width / a; return { left: r.left, top: r.top + (r.height - h) / 2, width: r.width, height: h }; }
    const w = r.height * a; return { left: r.left + (r.width - w) / 2, top: r.top, width: w, height: r.height };
  }
  /* Box of an img that fills R0 (object-fit: cover) so its photo lands on ph. */
  function boxFor(R0, a, ph) {
    const rc = cover(R0, a), k = ph.width / rc.width;
    return { left: ph.left - (rc.left - R0.left) * k, top: ph.top - (rc.top - R0.top) * k, width: R0.width * k, height: R0.height * k };
  }
  function tfs(R0, win, box) {
    const W = R0.width, H = R0.height, fx = win.width / W, fy = win.height / H;
    return [
      'translate(' + (win.left - R0.left) + 'px,' + (win.top - R0.top) + 'px) scale(' + fx + ',' + fy + ')',
      'translate(' + (box.left - win.left) / fx + 'px,' + (box.top - win.top) / fy + 'px) scale(' + box.width / W / fx + ',' + box.height / H / fy + ')'
    ];
  }
  /* fresh: the caller knows nothing is animating on frame or img, so the
     getAnimations() style flush is skipped. The img animation is a.mxImg. */
  function fly(frame, img, R0, w0, b0, w1, b1, dur, done, fresh) {
    const N = 24, ff = [], fi = [];
    for (let k = 0; k <= N; k++) {
      const p = drawer(k / N), x = tfs(R0, lerpR(w0, w1, p), lerpR(b0, b1, p));
      ff.push({ transform: x[0] }); fi.push({ transform: x[1] });
    }
    if (!fresh) { cancelAll(frame); cancelAll(img); }
    frame.style.transform = ff[N].transform; img.style.transform = fi[N].transform;
    const o = { duration: dur, easing: 'linear' };
    const a = frame.animate(ff, o);
    a.mxImg = img.animate(fi, o);
    a.onfinish = done || null;
    return a;
  }

  /* ------------------------------------------------------------------ */
  /* Photo viewer: Motion.zoomPhoto(thumb, {photos, index, onChange, onClose})
  /* ------------------------------------------------------------------ */
  const GAP = 20;
  const SVG = (d) => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + d + '"/></svg>';
  const ICON_X = SVG('M6 6l12 12M18 6L6 18'), ICON_L = SVG('M15 5l-7 7 7 7'), ICON_R = SVG('M9 5l7 7-7 7');
  const decoded = new Set();
  let V = null;

  function buildViewer() {
    const el = doc.createElement('div');
    el.className = 'mv';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-label', 'Photo viewer');
    el.innerHTML = '<div class="mv-bg"></div><div class="mv-stage"><div class="mv-track"></div></div>' +
      '<div class="mv-ui"><div class="mv-bar"><span class="mv-count" aria-live="polite"></span>' +
      '<button type="button" class="mv-btn mv-close" aria-label="Close photos">' + ICON_X + '</button></div>' +
      '<button type="button" class="mv-btn mv-nav mv-prev" aria-label="Previous photo">' + ICON_L + '</button>' +
      '<button type="button" class="mv-btn mv-nav mv-next" aria-label="Next photo">' + ICON_R + '</button></div>';
    hideState(el);
    doc.body.appendChild(el);
    const $ = (s) => el.querySelector(s);
    const track = $('.mv-track');
    const slides = [0, 1, 2].map(() => {
      const s = doc.createElement('div');
      s.className = 'mv-slide is-empty';
      s.innerHTML = '<div class="mv-frame"><img class="mv-img" alt="" draggable="false"></div>';
      track.appendChild(s);
      return { el: s, frame: s.firstChild, img: s.firstChild.firstChild, i: -1, R0: null, a: 4 / 3 };
    });
    V = {
      el, bg: $('.mv-bg'), stage: $('.mv-stage'), track, ui: $('.mv-ui'), count: $('.mv-count'),
      close: $('.mv-close'), prev: $('.mv-prev'), next: $('.mv-next'),
      s: slides, photos: [], opts: {}, i: 0, open: false, closing: false, tx: 0,
      zoom: { z: 1, x: 0, y: 0 }, ptrs: new Map(), g: null, pinch: null, lastTap: null, tapTimer: 0,
      hidden: null, thumb0: null, ret: null, frozen: null
    };
    V.close.addEventListener('click', () => closeViewer(false));
    // A click slides the strip one photo; Enter or Space on the button (detail 0) is instant.
    V.prev.addEventListener('click', (e) => (e.detail ? slide(-1) : step(-1, true)));
    V.next.addEventListener('click', (e) => (e.detail ? slide(1) : step(1, true)));
    V.stage.addEventListener('pointerdown', vDown);
    V.stage.addEventListener('pointermove', vMove);
    V.stage.addEventListener('pointerup', vUp);
    V.stage.addEventListener('pointercancel', vUp);
    el.addEventListener('wheel', vWheel, { passive: false });
    el.addEventListener('touchmove', prevent, { passive: false });
    V.layer = {
      el, trap: true,
      close: (instant) => closeViewer(instant),
      key: (e) => {
        if (e.key === 'ArrowRight') { e.preventDefault(); step(1, true); }
        else if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1, true); }
        else if (e.target.closest && e.target.closest('button')) return;
        else if (e.key === ' ' || e.key === 'PageDown' || e.key === 'PageUp' || e.key === 'Home' || e.key === 'End' || e.key === 'ArrowUp' || e.key === 'ArrowDown') e.preventDefault();
      }
    };
  }

  const imgOf = (el) => (el && el.tagName === 'IMG' ? el : el && el.querySelector ? el.querySelector('img') : null);
  function thumbOf(i) {
    const p = V.photos[i];
    let th = p && (typeof p.thumb === 'function' ? p.thumb(i) : p.thumb);
    if (!th && i === V.i0) th = V.thumb0;
    return imgOf(th) || th || null;
  }
  function aspectOf(i) {
    const p = V.photos[i];
    if (p.w && p.h) return p.w / p.h;
    if (p._a) return p._a;
    const th = thumbOf(i);
    if (th && th.naturalWidth) return th.naturalWidth / th.naturalHeight;
    return 4 / 3;
  }
  function fitRect(a) {
    // Big screens leave room round the photo for the side arrows and the bar.
    // A phone held sideways (coarse, under 600px tall) is wide too, but there
    // that room would shrink the photo below its portrait size: edge to edge.
    const w0 = vw(), h0 = vh(), roomy = w0 >= 768 && !(coarse() && h0 < 600);
    const px = roomy ? 96 : 0, py = roomy ? 72 : 0;
    let w = w0 - px * 2, h = w / a;
    if (h > h0 - py * 2) { h = h0 - py * 2; w = h * a; }
    return { left: (w0 - w) / 2, top: (h0 - h) / 2, width: w, height: h };
  }
  function cur() { return V.s[1]; }
  function placeSlides() {
    const W = vw() + GAP;
    V.s.forEach((s, k) => { s.el.style.translate = (k - 1) * W + 'px 0'; });
  }
  /* Size a slide's frame to its photo's fit rect (layout only, never animated). */
  function fitSlide(s) {
    const r = fitRect(s.a);
    s.R0 = { left: 0, top: 0, width: r.width, height: r.height };
    s.fit = r;
    s.frame.style.width = r.width + 'px';
    s.frame.style.height = r.height + 'px';
    s.frame.style.transform = 'translate(' + r.left + 'px,' + r.top + 'px)';
    s.img.style.transform = '';
  }
  function fillSlide(s, i) {
    cancelAll(s.frame); cancelAll(s.img);
    s.el.style.transform = ''; s.el.style.opacity = '';
    if (i < 0 || i >= V.photos.length) { s.i = -1; s.el.classList.add('is-empty'); s.img.removeAttribute('src'); return; }
    const p = V.photos[i];
    s.i = i; s.a = aspectOf(i);
    s.el.classList.remove('is-empty');
    s.img.alt = p.alt || '';
    fitSlide(s);
    if (decoded.has(p.src)) { s.img.src = p.src; return; }
    const th = thumbOf(i), small = th && th.tagName === 'IMG' ? th.currentSrc || th.src : '';
    if (small) s.img.src = small; else s.img.removeAttribute('src');
    const pre = new Image();
    pre.src = p.src;
    (pre.decode ? pre.decode() : Promise.resolve()).then(() => {
      decoded.add(p.src);
      if (!p.w && pre.naturalWidth) p._a = pre.naturalWidth / pre.naturalHeight;
      if (s.i !== i) return;
      s.img.src = p.src;
      if (p._a && Math.abs(p._a - s.a) > 0.01 && !s.img.getAnimations().length && !s.frame.getAnimations().length && !(s === cur() && (V.g || V.zoom.z > 1))) {
        s.a = p._a; fitSlide(s);
      }
    }, () => {});
  }
  function preload(i) {
    const p = V.photos[i];
    if (!p || decoded.has(p.src)) return;
    const im = new Image(); im.src = p.src;
    if (im.decode) im.decode().then(() => decoded.add(p.src), () => {});
  }
  function setThumbHidden(i) {
    if (V.hidden) { V.hidden.el.style.visibility = V.hidden.v; V.hidden = null; }
    const th = i == null ? null : thumbOf(i);
    if (th && th.style) { V.hidden = { el: th, v: th.style.visibility }; th.style.visibility = 'hidden'; }
  }
  function syncUI() {
    const n = V.photos.length;
    V.count.textContent = n > 1 ? (V.i + 1) + ' / ' + n : '';
    V.prev.disabled = V.i <= 0;
    V.next.disabled = V.i >= n - 1;
    V.prev.hidden = V.next.hidden = n < 2;
  }
  function setZoom(z, x, y) {
    V.zoom = { z, x, y };
    cur().img.style.transform = z === 1 && !x && !y ? '' : 'translate(' + x + 'px,' + y + 'px) scale(' + z + ')';
    V.el.toggleAttribute('data-zoomed', z > 1.001);
  }
  function zoomBounds(z, x, y) {
    const s = cur(), F = s.fit, W = F.width * z, H = F.height * z, w0 = vw(), h0 = vh();
    const bx = W <= w0 ? [(w0 - W) / 2 - F.left, (w0 - W) / 2 - F.left] : [w0 - W - F.left, -F.left];
    const by = H <= h0 ? [(h0 - H) / 2 - F.top, (h0 - H) / 2 - F.top] : [h0 - H - F.top, -F.top];
    return { x: clamp(x, bx[0], bx[1]), y: clamp(y, by[0], by[1]), bx, by };
  }
  /* Hold a running zoom animation where it is and read it back into V.zoom. */
  function syncZoom() {
    const img = cur().img;
    if (!img.getAnimations().length) return;
    freeze(img);
    const m = (img.style.transform || '').match(/matrix\(([^)]+)\)/);
    if (m) { const n = m[1].split(',').map(parseFloat); V.zoom = { z: n[0], x: n[4], y: n[5] }; }
  }
  function animZoom(z, x, y, dur) {
    syncZoom();
    const s = cur(), from = s.img.style.transform || 'none';
    const b = zoomBounds(z, x, y);
    setZoom(z, b.x, b.y);
    const to = s.img.style.transform || 'none';
    s.img.animate([{ transform: from }, { transform: to }], { duration: reduced() ? t.fast : dur || t.ui, easing: t.easeOut });
  }
  function zoomAbout(cx, cy, z) {
    const s = cur(), F = s.fit, Z = V.zoom;
    const u = (cx - F.left - Z.x) / Z.z, v = (cy - F.top - Z.y) / Z.z;
    return { z, x: cx - F.left - z * u, y: cy - F.top - z * v };
  }

  function zoomPhoto(thumbEl, opts) {
    opts = opts || {};
    if (!V) buildViewer();
    const timg = thumbEl ? imgOf(thumbEl) || thumbEl : null;
    const photos = opts.photos && opts.photos.length ? opts.photos : timg ? [{ src: timg.currentSrc || timg.src, alt: timg.alt || '' }] : [];
    if (!photos.length) return null;
    const i = clamp(opts.index | 0, 0, photos.length - 1);
    if (V.open) { go(i); return api(); }
    const tr = thumbEl ? rect(rectOf(timg)) : null;
    if (V.closing) finishClose(true);
    V.photos = photos; V.opts = opts; V.i = i; V.i0 = i; V.thumb0 = timg;
    V.open = true; V.closing = false; V.tx = 0; V.frozen = null;
    V.ret = doc.activeElement;
    V.track.style.transform = '';
    V.ui.style.opacity = '';
    V.s[0].i = V.s[1].i = V.s[2].i = -1;
    // The press frame: place the current slide and start the flight. Neighbours wait a frame.
    fillSlide(V.s[1], i);
    placeSlides();
    setZoom(1, 0, 0);
    V.el.removeAttribute('data-zoomed');
    showState(V.el);
    pushLayer(V.layer);
    win.addEventListener('resize', onResize);
    const s = cur();
    run(V.bg, [{ opacity: 0 }, { opacity: 1 }], t.fast, t.easeFade);
    if (reduced() || !tr || tr.width < 2) {
      run(s.el, [{ opacity: 0 }, { opacity: 1 }], t.fast, t.easeFade);
    } else {
      V.el.setAttribute('data-flight', '');
      const a = s.a;
      fly(s.frame, s.img, s.R0, tr, cover(tr, a), s.fit, s.fit, t.flight, flightDone);
    }
    setThumbHidden(i);
    syncUI();
    raf(() => { if (!V.open) return; fillSlide(V.s[0], i - 1); fillSlide(V.s[2], i + 1); placeSlides(); });
    raf2(() => { if (!V.open) return; V.el.inert = false; V.close.focus({ preventScroll: true }); preload(i + 2); preload(i - 2); });
    return api();
  }
  function api() { return { close: () => closeViewer(false), go: (i) => go(i) }; }
  function flightDone() { V.el.removeAttribute('data-flight'); const s = cur(); s.frame.style.transform = 'translate(' + s.fit.left + 'px,' + s.fit.top + 'px)'; s.img.style.transform = ''; }

  /* Instant change (keys, API). Reuses the neighbour slide when it can. */
  function go(i) {
    if (!V || !V.open) return;
    i = clamp(i, 0, V.photos.length - 1);
    if (i === V.i) return;
    stopTrack();
    setZoom(1, 0, 0);
    if (i === V.i + 1 || i === V.i - 1) rotate(i - V.i);
    else { V.i = i; fillSlide(V.s[0], i - 1); fillSlide(V.s[1], i); fillSlide(V.s[2], i + 1); placeSlides(); afterChange(); }
  }
  function step(d, instant) {
    if (!V.open) return;
    const i = V.i + d;
    if (i < 0 || i >= V.photos.length) return;
    if (instant) go(i);
  }
  /* Pointer press on prev/next: the strip slides one photo over --d-ui. Starts
     from wherever the strip is, so quick repeated clicks chain smoothly. */
  function slide(dir) {
    if (!V.open || V.closing) return;
    if (reduced()) { // no slide: the next photo fades in where this one was
      const i = V.i + dir;
      if (i < 0 || i >= V.photos.length) return;
      go(i);
      const f = cur().frame;
      if (f) f.animate([{ opacity: 0 }, { opacity: 1 }], { duration: t.fast, easing: t.easeFade });
      return;
    }
    stopTrack();
    const i = V.i + dir;
    if (i < 0 || i >= V.photos.length) { if (V.tx) setTrack(0); return; }
    if (V.zoom.z > 1.001) setZoom(1, 0, 0);
    const W = vw() + GAP, from = V.tx, to = -dir * W;
    V.snapDir = dir;
    const a = run(V.track, [{ transform: 'translateX(' + from + 'px)' }, { transform: 'translateX(' + to + 'px)' }], t.ui, t.easeOut);
    V.tx = to;
    a.onfinish = () => { V.snapDir = 0; rotate(dir); };
  }
  function rotate(dir) {
    if (dir > 0) { const s = V.s.shift(); V.s.push(s); V.i++; fillSlide(s, V.i + 1); }
    else { const s = V.s.pop(); V.s.unshift(s); V.i--; fillSlide(s, V.i - 1); }
    V.track.style.transform = ''; V.tx = 0;
    placeSlides();
    afterChange();
  }
  function afterChange() {
    setThumbHidden(V.i);
    syncUI();
    preload(V.i + 2); preload(V.i - 2);
    if (V.opts.onChange) V.opts.onChange(V.i);
  }
  function stopTrack() {
    const a = V.track.getAnimations();
    if (!a.length) return;
    const x = translateX(V.track);
    a.forEach((n) => { n.onfinish = null; n.cancel(); });
    const W = vw() + GAP;
    // A snap was heading to a neighbour: commit it, keep the picture where it is.
    if (V.snapDir) { const d = V.snapDir; V.snapDir = 0; rotate(d); V.tx = x + d * W; }
    else V.tx = x;
    V.track.style.transform = V.tx ? 'translateX(' + V.tx + 'px)' : '';
  }
  function setTrack(x) { V.tx = x; V.track.style.transform = 'translateX(' + x + 'px)'; }

  /* Catch whatever is moving and hold it where it is on screen. */
  function interrupt() {
    stopTrack();
    const s = cur();
    if (s.frame.getAnimations().length || s.el.getAnimations().length) {
      const w = rect(s.frame.getBoundingClientRect()), b = rect(s.img.getBoundingClientRect());
      cancelAll(s.frame); cancelAll(s.img); cancelAll(s.el);
      s.el.style.transform = ''; s.el.style.opacity = '';
      const x = tfs(s.R0, w, b);
      s.frame.style.transform = x[0]; s.img.style.transform = x[1];
      V.el.setAttribute('data-flight', '');
      V.frozen = V.closing ? 'close' : 'open';
    }
    if (V.bg.getAnimations().length) freeze(V.bg);
    if (!V.frozen) syncZoom();
  }
  /* Fly the current photo from wherever it is back to its fit rect. */
  function settle(speed) {
    const s = cur();
    const w = rect(s.frame.getBoundingClientRect()), b = rect(s.img.getBoundingClientRect());
    s.el.style.transform = ''; s.el.style.transformOrigin = '';
    const dist = Math.hypot(w.left - s.fit.left, w.top - s.fit.top) + Math.abs(w.width - s.fit.width);
    V.el.setAttribute('data-flight', '');
    fly(s.frame, s.img, s.R0, w, b, s.fit, s.fit, releaseDur(dist, speed || 0, t.fast, t.flight), flightDone);
    V.frozen = null;
    setZoom(1, 0, 0);
    s.img.style.transform = ''; // fly() rewrote it; zoom is reset by the flight's end state
    const op = parseFloat(getComputedStyle(V.bg).opacity);
    cancelAll(V.bg);
    run(V.bg, [{ opacity: op }, { opacity: 1 }], t.fast, t.easeFade);
    V.ui.style.opacity = '';
  }

  function closeViewer(instant) {
    if (!V || !V.open) return;
    V.open = false;
    popLayer(V.layer);
    win.removeEventListener('resize', onResize);
    clearTimeout(V.tapTimer);
    stopTrack();
    if (instant) { finishClose(); return; }
    V.closing = true;
    const s = cur(), th = thumbOf(V.i), tr = onScreen(th);
    const op = parseFloat(getComputedStyle(V.bg).opacity);
    cancelAll(V.bg);
    run(V.bg, [{ opacity: op }, { opacity: 0 }], tr && !reduced() ? t.ui : t.exit, t.easeFade);
    V.ui.style.opacity = '0';
    if (!tr || reduced()) {
      const so = parseFloat(getComputedStyle(s.el).opacity);
      cancelAll(s.el);
      run(s.el, [{ opacity: so }, { opacity: 0 }], t.exit, t.easeFade, () => finishClose());
      return;
    }
    // Visible window now: the frame, or the zoomed image clipped to the screen.
    let w = rect(s.frame.getBoundingClientRect());
    const b = rect(s.img.getBoundingClientRect());
    if (V.zoom.z > 1.001) {
      const l = Math.max(0, b.left), tp = Math.max(0, b.top), r = Math.min(vw(), b.left + b.width), bt = Math.min(vh(), b.top + b.height);
      w = { left: l, top: tp, width: Math.max(2, r - l), height: Math.max(2, bt - tp) };
    }
    s.el.style.transform = ''; s.el.style.transformOrigin = '';
    V.el.setAttribute('data-flight', '');
    const to = rect(tr);
    // Exits are faster than entrances: the flight home is --d-ui.
    fly(s.frame, s.img, s.R0, w, b, to, boxFor(s.R0, s.a, cover(to, s.a)), t.ui, () => finishClose());
  }
  function finishClose(silent) {
    if (!V) return;
    const i = V.i;
    V.open = false; V.closing = false; V.frozen = null; V.g = null; V.pinch = null; V.ptrs.clear();
    V.s.forEach((s) => { cancelAll(s.frame); cancelAll(s.img); cancelAll(s.el); s.el.style.transform = ''; s.el.style.opacity = ''; s.el.style.transformOrigin = ''; });
    cancelAll(V.bg); cancelAll(V.track);
    V.track.style.transform = ''; V.tx = 0;
    V.el.removeAttribute('data-flight'); V.el.removeAttribute('data-zoomed');
    hideState(V.el);
    V.bg.style.opacity = '';
    setThumbHidden(null);
    popLayer(V.layer);
    win.removeEventListener('resize', onResize);
    if (!silent) {
      restoreFocus(V.ret);
      if (V.opts.onClose) V.opts.onClose(i);
    }
  }
  function onResize() {
    if (!V.open) return;
    stopTrack(); setTrack(0); V.track.style.transform = '';
    V.s.forEach((s) => { if (s.i > -1) fitSlide(s); });
    placeSlides();
    setZoom(1, 0, 0);
  }

  /* Gestures. Touch and pen swipe; a mouse uses buttons, keys and wheel. */
  function vDown(e) {
    if (!V.open && !V.closing) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (V.ptrs.size >= 2) return;
    V.ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { V.stage.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    if (V.ptrs.size === 2) { if (e.pointerType !== 'mouse') startPinch(); return; }
    if (V.closing) { // grabbed while closing: it is open again, under the finger
      V.closing = false; V.open = true;
      pushLayer(V.layer); win.addEventListener('resize', onResize);
      V.el.inert = false;
    }
    interrupt();
    V.g = { id: e.pointerId, type: e.pointerType, x0: e.clientX, y0: e.clientY, mode: null, dx: 0, dy: 0, tr: new Track() };
    // Down on the dark space around a photo at rest (not mid-flight, not
    // zoomed, strip not between photos): a tap that ends there too closes.
    V.g.bd = !V.frozen && !V.tx && V.zoom.z <= 1.001 && offPhoto(e.clientX, e.clientY);
    V.g.tr.add(e.clientX, e.clientY, e.timeStamp);
  }
  /* Outside the current photo's drawn box. The frame is sized to the photo's
     fit rect and the image covers it, so the box is s.fit (no layout read);
     a few pixels round the edge still count as the photo. */
  function offPhoto(x, y) {
    const s = cur(), F = s && s.fit, m = 8;
    if (!F || s.i < 0) return false;
    return x < F.left - m || x > F.left + F.width + m || y < F.top - m || y > F.top + F.height + m;
  }
  function vMove(e) {
    const p = V.ptrs.get(e.pointerId);
    if (!p) return;
    p.x = e.clientX; p.y = e.clientY;
    if (V.pinch) { pinchMove(); return; }
    const g = V.g;
    if (!g || e.pointerId !== g.id) return;
    g.tr.add(e.clientX, e.clientY, e.timeStamp);
    let dx = e.clientX - g.x0, dy = e.clientY - g.y0;
    if (!g.mode) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      clearTimeout(V.tapTimer);
      if (V.zoom.z > 1.001) g.mode = 'pan';
      else if (g.type === 'mouse') { g.mode = 'none'; return; }
      else g.mode = Math.abs(dx) > Math.abs(dy) && !V.frozen ? 'swipe' : 'drag';
      g.x0 = e.clientX; g.y0 = e.clientY; dx = dy = 0;
      g.base = g.mode === 'swipe' ? V.tx : g.mode === 'pan' ? { x: V.zoom.x, y: V.zoom.y } : null;
      if (g.mode === 'drag') { cur().el.style.transformOrigin = e.clientX + 'px ' + e.clientY + 'px'; V.ui.style.opacity = '0'; }
    }
    g.dx = dx; g.dy = dy;
    if (g.mode === 'swipe') {
      let x = g.base + dx;
      const W = vw() + GAP;
      if ((x > 0 && V.i === 0) || (x < 0 && V.i === V.photos.length - 1)) x = rubber(x, W);
      setTrack(x);
    } else if (g.mode === 'drag') {
      const h = vh(), ty = dy > 0 ? dy : rubber(dy, h), prog = clamp(Math.max(0, dy) / (h * 0.5), 0, 1);
      cur().el.style.transform = 'translate(' + dx + 'px,' + ty + 'px) scale(' + (1 - 0.15 * prog) + ')';
      V.bg.style.opacity = String(1 - prog);
    } else if (g.mode === 'pan') {
      const b = zoomBounds(V.zoom.z, g.base.x + dx, g.base.y + dy);
      const x = g.base.x + dx, y = g.base.y + dy;
      const rx = x < b.bx[0] ? b.bx[0] + rubber(x - b.bx[0], vw()) : x > b.bx[1] ? b.bx[1] + rubber(x - b.bx[1], vw()) : x;
      const ry = y < b.by[0] ? b.by[0] + rubber(y - b.by[0], vh()) : y > b.by[1] ? b.by[1] + rubber(y - b.by[1], vh()) : y;
      setZoom(V.zoom.z, rx, ry);
    }
  }
  function vUp(e) {
    V.ptrs.delete(e.pointerId);
    if (V.pinch) { if (V.ptrs.size < 2) endPinch(); return; }
    const g = V.g;
    if (!g || e.pointerId !== g.id) return;
    V.g = null;
    const v = g.tr.v(e.timeStamp), cancel = e.type === 'pointercancel';
    if (!g.mode || g.mode === 'none') {
      if (V.frozen === 'close') { V.frozen = null; V.open = true; closeViewer(false); return; }
      if (V.frozen) settle(0);
      if (cancel || g.mode) return;
      // A real tap (under 10px of travel, no swipe, drag or pinch) that went
      // down and up off the photo closes it, the same way as the close button.
      if (g.bd && !V.tx && V.zoom.z <= 1.001 && offPhoto(e.clientX, e.clientY)) {
        clearTimeout(V.tapTimer); V.lastTap = null;
        closeViewer(false);
        return;
      }
      tap(e);
      return;
    }
    if (g.mode === 'swipe') {
      const w0 = vw(), W = w0 + GAP, proj = V.tx + v.x * PROJECT;
      let dir = 0;
      if (!cancel && (proj < -w0 * 0.3 || v.x < -FLICK) && V.i < V.photos.length - 1) dir = 1;
      else if (!cancel && (proj > w0 * 0.3 || v.x > FLICK) && V.i > 0) dir = -1;
      const to = -dir * W, from = V.tx;
      V.snapDir = dir;
      const a = run(V.track, [{ transform: 'translateX(' + from + 'px)' }, { transform: 'translateX(' + to + 'px)' }], releaseDur(to - from, v.x, t.fast, t.sheet), t.easeDrawer);
      V.tx = to;
      a.onfinish = () => { V.snapDir = 0; if (dir) rotate(dir); else V.track.style.transform = ''; };
    } else if (g.mode === 'drag') {
      const h = vh(), proj = g.dy + v.y * PROJECT;
      if (!cancel && (v.y > FLICK || proj > h * 0.45)) { V.frozen = null; closeViewer(false); }
      else settle(Math.hypot(v.x, v.y));
    } else if (g.mode === 'pan') {
      const Z = V.zoom, b = zoomBounds(Z.z, Z.x + v.x * PROJECT, Z.y + v.y * PROJECT);
      animZoom(Z.z, b.x, b.y, t.flight);
    }
  }
  function tap(e) {
    const last = V.lastTap, ts = e.timeStamp;
    if (last && ts - last.t < 300 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 30) {
      V.lastTap = null; clearTimeout(V.tapTimer);
      if (V.zoom.z > 1.001) animZoom(1, 0, 0);
      else { const z = zoomAbout(e.clientX, e.clientY, 2.5); animZoom(z.z, z.x, z.y); }
      return;
    }
    V.lastTap = { t: ts, x: e.clientX, y: e.clientY };
    if (e.pointerType !== 'mouse') {
      clearTimeout(V.tapTimer);
      V.tapTimer = setTimeout(() => { V.ui.style.opacity = V.ui.style.opacity === '0' ? '' : '0'; }, 300);
    }
  }
  function startPinch() {
    clearTimeout(V.tapTimer);
    if (V.g && V.g.mode === 'swipe') { setTrack(0); V.track.style.transform = ''; }
    if (V.g && V.g.mode === 'drag') { cur().el.style.transform = ''; V.bg.style.opacity = ''; }
    V.g = null;
    if (V.frozen) settle(0);
    const [a, b] = [...V.ptrs.values()];
    V.pinch = { d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, m0: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, z0: V.zoom };
    V.ui.style.opacity = '0';
  }
  function pinchMove() {
    const [a, b] = [...V.ptrs.values()], P = V.pinch, F = cur().fit;
    let z = P.z0.z * Math.hypot(a.x - b.x, a.y - b.y) / P.d0;
    if (z < 1) z = 1 - (1 - z) * 0.5; else if (z > 4) z = 4 + (z - 4) * 0.3;
    const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const u = (P.m0.x - F.left - P.z0.x) / P.z0.z, v = (P.m0.y - F.top - P.z0.y) / P.z0.z;
    setZoom(z, m.x - F.left - z * u, m.y - F.top - z * v);
  }
  function endPinch() {
    V.pinch = null;
    const Z = V.zoom, z = clamp(Z.z, 1, 4);
    if (z === 1) animZoom(1, 0, 0);
    else {
      const F = cur().fit, cx = F.left + F.width / 2, cy = F.top + F.height / 2;
      const k = z / Z.z; // keep the centre of the pinch roughly in place when clamping
      animZoom(z, cx - F.left - (cx - F.left - Z.x) * k, cy - F.top - (cy - F.top - Z.y) * k);
    }
    V.ui.style.opacity = '';
  }
  function vWheel(e) {
    e.preventDefault();
    if (!V.open || !e.ctrlKey) return; // trackpad pinch arrives as ctrl + wheel
    syncZoom();
    const z = clamp(V.zoom.z * Math.exp(-e.deltaY * 0.01), 1, 4), n = zoomAbout(e.clientX, e.clientY, z), b = zoomBounds(z, n.x, n.y);
    setZoom(z, z === 1 ? 0 : b.x, z === 1 ? 0 : b.y);
  }

  /* ------------------------------------------------------------------ */
  /* Card to listing: Motion.expandCard / Motion.collapseCard           */
  /* ------------------------------------------------------------------ */
  /* The overlay covers the viewport, so the right and bottom insets are
     calc(100% - edge): the card's rect without reading the viewport width,
     which would force a layout in the press frame. */
  function insetFor(r, radius) {
    return 'inset(' + r.top + 'px calc(100% - ' + (r.left + r.width) + 'px) calc(100% - ' + (r.top + r.height) + 'px) ' + r.left + 'px round ' + radius + 'px)';
  }
  function photoAspect(img, fallback) { return img && img.naturalWidth ? img.naturalWidth / img.naturalHeight : fallback; }
  /* Animations a card flight started (overlay._mx.anims). Ending them by
     reference, not getAnimations(), keeps the frame that hides the overlay
     from restyling all of it twice. */
  function endFlight(m) {
    (m.anims || []).forEach((a) => { a.onfinish = null; a.cancel(); });
    m.anims = [];
  }

  /* o.heroRect: the hero's rect in the open overlay, measured by the caller
     before its own style writes (optional; else it is read here, which costs a
     style and layout pass in the press frame). */
  function expandCard(card, overlay, o) {
    o = o || {};
    const photo = o.photoEl || card.querySelector('.lcard-media img,.card-media img,img');
    const cr = rect(rectOf(card)), pr = photo ? rect(rectOf(photo)) : null;
    const hero = o.heroEl || overlay.querySelector('[data-hero]');
    const himg = hero ? imgOf(hero) : null;
    const content = o.contentEl || overlay.querySelector('[data-flight-content]');
    // Closed means collapseCard's end has cancelled everything it ran, so the
    // getAnimations() style flush is skipped (the press frame stays light).
    const idle = overlay.getAttribute('data-state') === 'closed';
    const prev = overlay._mx;
    overlay._mx = { card, photo, hero, himg, content, anims: [] };
    if (!idle) { cancelAll(overlay); if (prev) endFlight(prev); }
    overlay.style.transform = ''; overlay.style.opacity = '';
    showState(overlay);
    overlay.inert = true;
    raf2(() => { if (overlay.getAttribute('data-state') === 'open') overlay.inert = false; });
    const A = overlay._mx.anims;
    return new Promise((resolve) => {
      if (reduced()) { A.push(run(overlay, [{ opacity: 0 }, { opacity: 1 }], t.fast, t.easeFade, resolve)); return; }
      const end = () => {
        overlay.style.clipPath = '';
        if (hero) { hero.style.transform = ''; hero.style.overflow = ''; }
        if (himg) himg.style.transform = '';
        if (content) { content.style.opacity = ''; A.push(content.animate([{ opacity: 0 }, { opacity: 1 }], { duration: t.fast, easing: t.easeFade })); }
        resolve();
      };
      if (content) content.style.opacity = '0';
      const a = run(overlay, [{ clipPath: insetFor(cr, 20) }, { clipPath: 'inset(0px 0px 0px 0px round 0px)' }], t.flight, t.easeDrawer, end);
      A.push(a);
      if (hero && himg && pr) {
        const R0 = rect(o.heroRect || hero.getBoundingClientRect()), asp = photoAspect(himg, photoAspect(photo, R0.width / R0.height));
        hero.style.overflow = 'hidden';
        const f = fly(hero, himg, R0, pr, boxFor(R0, asp, cover(pr, asp)), R0, R0, t.flight, null, idle);
        A.push(f, f.mxImg);
      }
      return a;
    });
  }

  function collapseCard(overlay) {
    const m = overlay._mx || {};
    if (!m.anims) m.anims = [];
    const A = m.anims;
    return new Promise((resolve) => {
      const fin = () => {
        endFlight(m);
        hideState(overlay);
        overlay.style.clipPath = ''; overlay.style.transform = ''; overlay.style.opacity = '';
        if (m.hero) { m.hero.style.transform = ''; m.hero.style.overflow = ''; }
        if (m.himg) m.himg.style.transform = '';
        if (m.content) m.content.style.opacity = '';
        resolve();
      };
      // Every read comes before the first write (rule 2), so the press frame
      // pays for one clean style and layout pass, not one per write.
      const anims = (el) => (el && el.getAnimations ? el.getAnimations() : []);
      const stop = (list) => list.forEach((a) => { a.onfinish = null; a.cancel(); });
      const red = reduced();
      const cardR = m.card && onScreen(m.card);
      const op = m.content ? getComputedStyle(m.content).opacity : '1';
      const ca = anims(m.content), oa = anims(overlay);
      const clipNow = oa.length ? getComputedStyle(overlay).clipPath : 'inset(0px 0px 0px 0px round 0px)';
      const pr = !red && cardR && m.hero && m.himg ? onScreen(m.photo) : null;
      const ha = pr ? anims(m.hero) : [], ia = pr ? anims(m.himg) : [];
      const w = pr ? rect(m.hero.getBoundingClientRect()) : null, b = pr ? rect(m.himg.getBoundingClientRect()) : null;
      // At rest the hero's transform is none, so its box is w. Mid-flight it is
      // measured once the flight is stopped (the only read after a write).
      const still = pr && !ha.length && !ia.length && !m.hero.style.transform && !m.himg.style.transform;
      if (m.content) { stop(ca); A.push(run(m.content, [{ opacity: op }, { opacity: 0 }], t.exit, t.easeFade)); }
      if (red) { stop(oa); A.push(run(overlay, [{ opacity: 1 }, { opacity: 0 }], t.fast, t.easeFade, fin)); return; }
      if (!cardR) {
        stop(oa);
        A.push(run(overlay, [{ transform: 'none', opacity: 1 }, { transform: 'translateY(48px)', opacity: 0 }], t.exit, t.easeOut, fin));
        return;
      }
      stop(oa);
      // Exits are faster than entrances (spec 3.3 rule 3): the way back is --d-ui.
      A.push(run(overlay, [{ clipPath: clipNow }, { clipPath: insetFor(rect(cardR), 20) }], t.ui, t.easeDrawer, fin));
      if (pr) {
        stop(ha); stop(ia);
        m.hero.style.transform = ''; m.himg.style.transform = '';
        const R0 = still ? w : rect(m.hero.getBoundingClientRect()), asp = photoAspect(m.himg, R0.width / R0.height);
        m.hero.style.overflow = 'hidden';
        const f = fly(m.hero, m.himg, R0, w, b, rect(pr), boxFor(R0, asp, cover(rect(pr), asp)), t.ui, null, true);
        A.push(f, f.mxImg);
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* Sheet drag (shared by Motion.sheet and the phone menu)             */
  /* ------------------------------------------------------------------ */
  let SD = null;
  function sheetDown(e, sh) {
    if (e.pointerType === 'mouse' || !e.isPrimary || SD) return;
    const handle = !!e.target.closest('.sheet-handle,.sheet-head,[data-drag-handle]');
    if (!handle && e.target.closest('input,textarea,select,[contenteditable="true"]')) return;
    const sc = handle ? null : e.target.closest('.sheet-body,.modal-body,[data-sheet-scroll]') || (sh.self ? sh.el : null);
    if (sc && sc.scrollTop > 0) return; // content is scrolled: the finger scrolls it
    const moving = sh.el.getAnimations().length > 0;
    const closing = moving && sh.closing && sh.closing();
    let base = 0;
    if (moving) { freeze(sh.el); base = translateY(sh.el); }
    SD = { sh, id: e.pointerId, x0: e.clientX, y0: e.clientY, base, y: base, h: sh.el.offsetHeight || 1, active: false, handle, moving, closing, tr: new Track() };
    SD.tr.add(e.clientX, e.clientY, e.timeStamp);
    doc.addEventListener('pointermove', sdMove, OPT_P);
    doc.addEventListener('pointerup', sdUp, OPT_P);
    doc.addEventListener('pointercancel', sdUp, OPT_P);
    sh.el.addEventListener('touchmove', sdTouch, { passive: false });
  }
  function sdTouch(e) { if (SD && SD.active && e.cancelable) e.preventDefault(); }
  function sdOff() {
    doc.removeEventListener('pointermove', sdMove, OPT_P);
    doc.removeEventListener('pointerup', sdUp, OPT_P);
    doc.removeEventListener('pointercancel', sdUp, OPT_P);
    if (SD) SD.sh.el.removeEventListener('touchmove', sdTouch, { passive: false });
  }
  function sdMove(e) {
    const d = SD;
    if (!d || e.pointerId !== d.id) return;
    d.tr.add(e.clientX, e.clientY, e.timeStamp);
    let dy = e.clientY - d.y0;
    const dx = e.clientX - d.x0;
    if (!d.active) {
      if (Math.abs(dy) < 6 && Math.abs(dx) < 6) return;
      if (Math.abs(dx) > Math.abs(dy) || (dy < 0 && !d.handle && d.base <= 0)) { // not ours
        const s = d.sh; sdOff(); SD = null;
        if (d.moving) { if (d.closing) s.dismiss(0, d.base); else s.settle(0, d.base); }
        return;
      }
      d.active = true; d.y0 = e.clientY; dy = 0;
      d.sh.el.style.transition = 'none';
      if (d.sh.scrim) d.sh.scrim.style.transition = 'none';
    }
    let y = d.base + dy;
    if (y < 0) y = rubber(y, d.h);
    d.y = y;
    d.sh.el.style.transform = 'translateY(' + y + 'px)';
    if (d.sh.scrim) d.sh.scrim.style.opacity = String(1 - clamp(y / d.h, 0, 1));
  }
  function sdUp(e) {
    const d = SD;
    if (!d || e.pointerId !== d.id) return;
    sdOff(); SD = null;
    const v = d.tr.v(e.timeStamp).y;
    if (!d.active) { if (d.moving) { if (d.closing) d.sh.dismiss(0, d.base); else d.sh.settle(0, d.base); } return; }
    const proj = d.y + v * PROJECT;
    if (e.type !== 'pointercancel' && (v > FLICK || proj > d.h * 0.45)) d.sh.dismiss(v, d.y);
    else d.sh.settle(v, d.y);
  }
  /* Release helpers: from y (px) to closed / open at the finger's speed. */
  function sheetFlyOut(el, y, v, done) {
    const h = el.offsetHeight || 1;
    run(el, [{ transform: 'translateY(' + y + 'px)' }, { transform: 'translateY(' + h + 'px)' }], releaseDur(h - y, v, t.fast, t.sheet), t.easeDrawer, done);
  }
  function sheetFlyBack(el, y, v, done) {
    run(el, [{ transform: 'translateY(' + y + 'px)' }, { transform: 'translateY(0px)' }], releaseDur(y, v, t.fast, t.sheet), t.easeDrawer, done);
  }

  /* The phone menu (#mobileMenu): app.js toggles .open, CSS moves it, this lets a finger drag it. */
  function menuSheet(el) {
    if (el._mxSheet) return el._mxSheet;
    const scrim = el.nextElementSibling && el.nextElementSibling.classList.contains('menu-scrim') ? el.nextElementSibling : null;
    const clear = () => { el.style.transform = ''; el.style.transition = ''; if (scrim) { scrim.style.opacity = ''; scrim.style.transition = ''; } };
    el._mxSheet = {
      el, scrim, self: true,
      closing: () => !el.classList.contains('open'),
      dismiss(v, y) {
        if (scrim) { scrim.style.transition = ''; scrim.style.opacity = ''; }
        sheetFlyOut(el, y, v, () => {
          if (typeof win.closeMobile === 'function') win.closeMobile(); else el.classList.remove('open');
          clear();
        });
      },
      settle(v, y) { if (scrim) { scrim.style.transition = ''; scrim.style.opacity = ''; } sheetFlyBack(el, y, v, clear); }
    };
    return el._mxSheet;
  }

  /* ------------------------------------------------------------------ */
  /* Motion.sheet(el, {onClose}): phone bottom sheet, centred modal at  */
  /* 768px and up.                                                      */
  /* ------------------------------------------------------------------ */
  function modalIn(el) {
    const base = 'translate(-50%, -50%)';
    cancelAll(el);
    el.style.opacity = ''; el.style.transform = '';
    if (reduced()) { el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: t.fast, easing: t.easeFade }); return; }
    el.animate([{ transform: base + ' scale(0.96)' }, { transform: base }], { duration: t.ui, easing: t.easeOut });
    el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: t.fast, easing: t.easeFade });
  }
  function modalOut(el, done) {
    const base = 'translate(-50%, -50%)', op = getComputedStyle(el).opacity;
    cancelAll(el);
    const kf = reduced() ? [{ opacity: op }, { opacity: 0 }] : [{ opacity: op, transform: base }, { opacity: 0, transform: base + ' scale(0.96)' }];
    run(el, kf, t.exit, t.easeOut, done);
  }
  function ensureScrim(el, cls, given) {
    let s = given || (el.previousElementSibling && el.previousElementSibling.classList.contains(cls) ? el.previousElementSibling : null);
    if (!s) { s = doc.createElement('div'); s.className = cls; el.parentNode.insertBefore(s, el); }
    s.setAttribute('data-state', 'closed');
    s.addEventListener('wheel', prevent, { passive: false });
    return s;
  }

  function sheet(el, opts) {
    if (el._mxApi) return el._mxApi;
    opts = opts || {};
    const scrim = ensureScrim(el, 'sheet-scrim', opts.scrim);
    let isOpen = false, modal = false, ret = null, closingNow = false;
    hideState(el);
    const fin = () => {
      closingNow = false;
      hideState(el);
      el.style.transform = ''; el.style.opacity = ''; el.style.transition = '';
      restoreFocus(ret);
      if (opts.onClose) opts.onClose();
    };
    const sh = {
      el, scrim,
      closing: () => closingNow,
      dismiss(v, y) { if (isOpen) { isOpen = false; popLayer(layer); } scrimTo(false); closingNow = true; sheetFlyOut(el, y, v, fin); },
      settle(v, y) { if (!isOpen) { isOpen = true; pushLayer(layer); showState(el); closingNow = false; } scrimTo(true); sheetFlyBack(el, y, v, () => { el.style.transform = ''; el.style.transition = ''; }); }
    };
    function scrimTo(on) { scrim.style.transition = ''; scrim.style.opacity = ''; scrim.setAttribute('data-state', on ? 'open' : 'closed'); }
    const layer = { el, trap: true, close: (instant) => api.close(instant) };
    scrim.addEventListener('click', () => api.close());
    el.addEventListener('pointerdown', (e) => { if (!modal && (isOpen || closingNow)) sheetDown(e, sh); });
    el.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) api.close(); });
    const api = {
      open() {
        if (isOpen) return api;
        isOpen = true; closingNow = false;
        ret = doc.activeElement;
        modal = win.matchMedia('(min-width: 768px)').matches;
        el.classList.toggle('is-modal', modal);
        scrim.classList.toggle('modal-scrim', modal);
        scrim.setAttribute('data-state', 'open'); // press frame: only the scrim starts
        pushLayer(layer);
        raf(() => { // next frame: the sheet moves
          if (!isOpen) return;
          const wasMoving = el.getAnimations().length > 0;
          const y = wasMoving ? (freeze(el), translateY(el)) : null;
          showState(el);
          if (modal) modalIn(el);
          else if (reduced()) { cancelAll(el); el.style.transform = ''; el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: t.fast, easing: t.easeFade }); }
          else if (wasMoving) sheetFlyBack(el, y, 0, () => { el.style.transform = ''; });
          else el.animate([{ transform: 'translateY(100%)' }, { transform: 'translateY(0px)' }], { duration: t.sheet, easing: t.easeDrawer });
          raf(() => { if (isOpen) { el.inert = false; focusIn(el, opts.focus); } });
        });
        return api;
      },
      close(instant) {
        if (!isOpen) return api;
        isOpen = false; closingNow = true;
        popLayer(layer);
        scrimTo(false);
        if (instant) { cancelAll(el); fin(); return api; }
        if (modal || reduced()) { if (modal) modalOut(el, fin); else { const op = getComputedStyle(el).opacity; cancelAll(el); run(el, [{ opacity: op }, { opacity: 0 }], t.exit, t.easeFade, fin); } return api; }
        const y = el.getAnimations().length ? (freeze(el), translateY(el)) : 0;
        run(el, [{ transform: 'translateY(' + y + 'px)' }, { transform: 'translateY(100%)' }], t.ui, t.easeDrawer, fin);
        return api;
      },
      isOpen: () => isOpen
    };
    el._mxApi = api;
    return api;
  }

  /* Motion.modal(el, {onClose}): centred dialog. */
  function modal(el, opts) {
    if (el._mxApi) return el._mxApi;
    opts = opts || {};
    const scrim = ensureScrim(el, 'modal-scrim', opts.scrim);
    let isOpen = false, ret = null;
    hideState(el);
    const layer = { el, trap: true, close: (instant) => api.close(instant) };
    scrim.addEventListener('click', () => api.close());
    el.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) api.close(); });
    const fin = () => { hideState(el); el.style.transform = ''; el.style.opacity = ''; restoreFocus(ret); if (opts.onClose) opts.onClose(); };
    const api = {
      open() {
        if (isOpen) return api;
        isOpen = true; ret = doc.activeElement;
        scrim.setAttribute('data-state', 'open');
        showState(el);
        modalIn(el);
        pushLayer(layer);
        raf2(() => { if (isOpen) { el.inert = false; focusIn(el, opts.focus); } });
        return api;
      },
      close(instant) {
        if (!isOpen) return api;
        isOpen = false;
        popLayer(layer);
        scrim.setAttribute('data-state', 'closed');
        if (instant) { cancelAll(el); fin(); } else modalOut(el, fin);
        return api;
      },
      isOpen: () => isOpen
    };
    el._mxApi = api;
    return api;
  }

  /* ------------------------------------------------------------------ */
  /* Motion.popover(el, trigger, {placement}): grows from the trigger.  */
  /* ------------------------------------------------------------------ */
  function popover(el, trigger, opts) {
    if (el._mxApi) return el._mxApi;
    opts = opts || {};
    const place = opts.placement || 'bottom-start';
    let isOpen = false;
    hideState(el);
    trigger.setAttribute('aria-expanded', 'false');
    if (el.id) trigger.setAttribute('aria-controls', el.id);
    const outside = (e) => { if (!el.contains(e.target) && !trigger.contains(e.target)) api.close(); };
    const onScroll = (e) => { if (!el.contains(e.target)) api.close(); };
    const layer = { el, close: (instant) => { api.close(instant); trigger.focus({ preventScroll: true }); } };
    el.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) api.close(); });
    const api = {
      open() {
        if (isOpen) return api;
        isOpen = true;
        const tr = rectOf(trigger), w = el.offsetWidth, h = el.offsetHeight, W = vw(), H = vh(), gap = 8;
        const below = /^top/.test(place) ? tr.top - gap - h < 12 : tr.bottom + gap + h <= H - 12 || tr.top - gap - h < 12;
        let left = /end$/.test(place) ? tr.right - w : /center$/.test(place) ? tr.left + tr.width / 2 - w / 2 : tr.left;
        left = clamp(left, 12, W - 12 - w);
        const top = clamp(below ? tr.bottom + gap : tr.top - gap - h, 12, Math.max(12, H - 12 - h));
        el.style.left = left + 'px'; el.style.top = top + 'px';
        el.style.transformOrigin = clamp(tr.left + tr.width / 2 - left, 0, w) + 'px ' + (below ? 0 : h) + 'px';
        cancelAll(el); el.style.transform = ''; el.style.opacity = '';
        showState(el);
        trigger.setAttribute('aria-expanded', 'true');
        if (reduced()) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: t.fast, easing: t.easeFade });
        else {
          el.animate([{ transform: 'scale(0.96)' }, { transform: 'none' }], { duration: t.ui, easing: t.easeOut });
          el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: t.fast, easing: t.easeFade });
        }
        pushLayer(layer);
        doc.addEventListener('pointerdown', outside, true);
        win.addEventListener('scroll', onScroll, OPT_P);
        raf2(() => { if (isOpen) { el.inert = false; if (opts.focus) focusIn(el, typeof opts.focus === 'string' ? opts.focus : null); } });
        return api;
      },
      close(instant) {
        if (!isOpen) return api;
        isOpen = false;
        popLayer(layer);
        doc.removeEventListener('pointerdown', outside, true);
        win.removeEventListener('scroll', onScroll, OPT_P);
        trigger.setAttribute('aria-expanded', 'false');
        const fin = () => { hideState(el); el.style.transform = ''; el.style.opacity = ''; };
        if (instant) { cancelAll(el); fin(); return api; }
        const op = getComputedStyle(el).opacity;
        cancelAll(el);
        run(el, reduced() ? [{ opacity: op }, { opacity: 0 }] : [{ opacity: op, transform: 'none' }, { opacity: 0, transform: 'scale(0.97)' }], t.exit, t.easeOut, fin);
        return api;
      },
      toggle() { return isOpen ? api.close() : api.open(); },
      isOpen: () => isOpen
    };
    el._mxApi = api;
    return api;
  }

  /* ------------------------------------------------------------------ */
  /* Motion.toast(text, {actionLabel, onAction, life})                  */
  /* ------------------------------------------------------------------ */
  let region = null, live = null;
  function toast(text, o) {
    o = o || {};
    if (!region) {
      region = doc.createElement('div');
      region.className = 'toast-region';
      region.setAttribute('role', 'status');
      region.setAttribute('aria-live', 'polite');
      doc.body.appendChild(region);
    }
    if (live) live.dismiss(true);
    const el = doc.createElement('div');
    el.className = 'toast';
    const span = doc.createElement('span');
    span.className = 'toast-text';
    span.textContent = text;
    el.appendChild(span);
    if (o.actionLabel) {
      const b = doc.createElement('button');
      b.type = 'button'; b.className = 'toast-action'; b.textContent = o.actionLabel;
      b.addEventListener('click', () => { if (o.onAction) o.onAction(); me.dismiss(); });
      el.appendChild(b);
    }
    const x = doc.createElement('button');
    x.type = 'button'; x.className = 'toast-x'; x.setAttribute('aria-label', 'Dismiss');
    x.innerHTML = ICON_X;
    x.addEventListener('click', () => me.dismiss());
    el.appendChild(x);
    region.appendChild(el);
    if (reduced()) run(el, [{ opacity: 0 }, { opacity: 1 }], t.fast, t.easeFade);
    else run(el, [{ opacity: 0, transform: 'translateY(16px)' }, { opacity: 1, transform: 'none' }], t.ui, t.easeOut);

    let left = o.life || t.toastLife, started = 0, timer = 0, holds = 0, gone = false;
    const startT = () => { if (!timer && !holds && !doc.hidden && !gone) { started = performance.now(); timer = setTimeout(() => me.dismiss(), left); } };
    const stopT = () => { if (timer) { clearTimeout(timer); timer = 0; left = Math.max(800, left - (performance.now() - started)); } };
    const hold = () => { holds++; stopT(); };
    const unhold = () => { holds = Math.max(0, holds - 1); startT(); };
    const vis = () => (doc.hidden ? stopT() : startT());
    el.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') hold(); });
    el.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') unhold(); });
    el.addEventListener('focusin', hold);
    el.addEventListener('focusout', unhold);
    doc.addEventListener('visibilitychange', vis);

    // Swipe down to dismiss (it came up from the bottom): touch and pen.
    let d = null;
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' || gone || e.target.closest('button')) return;
      freeze(el);
      d = { id: e.pointerId, y0: e.clientY, y: translateY(el), b: translateY(el), tr: new Track(), on: false };
      d.tr.add(e.clientX, e.clientY, e.timeStamp);
      try { el.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      hold();
    });
    el.addEventListener('pointermove', (e) => {
      if (!d || e.pointerId !== d.id) return;
      d.tr.add(e.clientX, e.clientY, e.timeStamp);
      const dy = e.clientY - d.y0;
      if (!d.on && Math.abs(dy) < 6) return;
      d.on = true;
      const y = d.b + dy;
      d.y = y > 0 ? y : rubber(y, 60);
      el.style.transform = 'translateY(' + d.y + 'px)';
    });
    const up = (e) => {
      if (!d || e.pointerId !== d.id) return;
      const v = d.tr.v(e.timeStamp).y, y = d.y, h = el.offsetHeight;
      d = null; unhold();
      if (v > FLICK || y + v * PROJECT > h * 0.6) {
        gone = true; stopT();
        run(el, [{ transform: 'translateY(' + y + 'px)', opacity: 1 }, { transform: 'translateY(' + (h + 40) + 'px)', opacity: 0 }], releaseDur(h + 40 - y, v, t.fast, t.ui), t.easeOut, () => cleanup());
      } else run(el, [{ transform: 'translateY(' + y + 'px)' }, { transform: 'none' }], releaseDur(y, v, t.fast, t.ui), t.easeOut);
    };
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);

    function cleanup() {
      doc.removeEventListener('visibilitychange', vis);
      el.remove();
      if (live === me) live = null;
    }
    const me = {
      el,
      dismiss(fast) {
        if (gone) return;
        gone = true; stopT();
        const op = getComputedStyle(el).opacity;
        cancelAll(el);
        run(el, reduced() || fast ? [{ opacity: op }, { opacity: 0 }] : [{ opacity: op, transform: el.style.transform || 'none' }, { opacity: 0, transform: 'translateY(8px)' }], t.exit, t.easeOut, cleanup);
      }
    };
    live = me;
    startT();
    return me;
  }

  /* ------------------------------------------------------------------ */
  /* Motion.indicator(container, activeEl, {instant})                   */
  /* ------------------------------------------------------------------ */
  const indCache = new WeakMap();
  const ro = win.ResizeObserver ? new ResizeObserver((es) => es.forEach((en) => indCache.delete(en.target))) : null;
  function indicator(c, active, o) {
    o = o || {};
    let ind = c.querySelector(':scope > .seg-indicator, :scope > .tab-indicator');
    if (!ind) {
      ind = doc.createElement('span');
      ind.className = c.classList.contains('seg') ? 'seg-indicator' : 'tab-indicator';
      ind.setAttribute('aria-hidden', 'true');
      c.appendChild(ind);
    }
    if (!active) return;
    let m = indCache.get(c);
    if (!m) { // measure every item once, outside of later press frames
      m = new Map();
      c.querySelectorAll('.seg-item,.tab,[role="tab"]').forEach((n) => m.set(n, [n.offsetLeft, n.offsetWidth]));
      indCache.set(c, m);
      if (ro) ro.observe(c);
    }
    let r = m.get(active);
    if (!r) { r = [active.offsetLeft, active.offsetWidth]; m.set(active, r); }
    const seg = ind.classList.contains('seg-indicator');
    if (seg) ind.style.width = r[1] + 'px';
    const tf = seg ? 'translateX(' + r[0] + 'px)' : 'translateX(' + r[0] + 'px) scaleX(' + r[1] / 100 + ')';
    const first = !c.classList.contains('is-ready');
    if (first || o.instant || reduced()) {
      ind.style.transition = 'none';
      ind.style.transform = tf;
      void getComputedStyle(ind).transform; // commit without a transition
      ind.style.transition = '';
      if (first) c.classList.add('is-ready');
    } else ind.style.transform = tf;
  }

  /* Motion.pop(el): a release that springs back with a small settle. */
  function pop(el) {
    if (reduced() || !el) return;
    el.style.transition = 'none';
    const a = el.animate([{ transform: 'scale(0.85)' }, { transform: 'none' }], { duration: t.ui, easing: t.easeSettle });
    a.onfinish = a.oncancel = () => { el.style.transition = ''; };
  }

  /* ------------------------------------------------------------------ */
  /* Reveals (content pages) and skeleton shimmer, one observer each    */
  /* ------------------------------------------------------------------ */
  const REVEAL = '.reveal:not([data-reveal]),[data-reveal=""]';
  const hasIO = 'IntersectionObserver' in win;
  const seen = new WeakSet();
  let rIO = null, sIO = null, mo = null;
  function revealObs() {
    if (rIO || !hasIO) return rIO;
    rIO = new IntersectionObserver((entries) => {
      let k = 0;
      entries.forEach((en) => {
        const el = en.target, b = en.boundingClientRect;
        if (!seen.has(el)) { // first report decides: on screen now means shown, no motion
          seen.add(el);
          if (b.top < vh() && b.bottom > 0) { rIO.unobserve(el); el.setAttribute('data-reveal', 'done'); }
          else el.setAttribute('data-reveal', 'wait');
          return;
        }
        if (en.isIntersecting && el.getAttribute('data-reveal') === 'wait') {
          rIO.unobserve(el);
          const delay = Math.min(k++ * 30, 120);
          if (delay) el.style.transitionDelay = delay + 'ms';
          // Once shown, drop the 360ms reveal transition so a pressable revealed
          // element gets the normal fast press response (timer covers hidden tabs).
          const finish = (e) => {
            if (e && e.target !== el) return;
            el.removeEventListener('transitionend', finish);
            el.style.transitionDelay = '';
            if (el.getAttribute('data-reveal') === 'in') el.setAttribute('data-reveal', 'done');
          };
          el.addEventListener('transitionend', finish);
          setTimeout(finish, t.reveal + delay + 100);
          el.setAttribute('data-reveal', 'in');
        }
      });
    }, { rootMargin: '0px 0px -10% 0px' });
    return rIO;
  }
  function skelObs() {
    if (sIO || !hasIO) return sIO;
    sIO = new IntersectionObserver((es) => es.forEach((en) => en.target.classList.toggle('is-visible', en.isIntersecting)));
    return sIO;
  }
  function scan(node) {
    if (!node || node.nodeType !== 1) return;
    const r = [], s = [];
    if (node.matches(REVEAL)) r.push(node);
    if (node.classList.contains('skeleton')) s.push(node);
    if (node.firstElementChild) {
      node.querySelectorAll(REVEAL).forEach((n) => r.push(n));
      node.querySelectorAll('.skeleton').forEach((n) => s.push(n));
    }
    if (r.length && revealObs()) r.forEach((n) => { if (!seen.has(n)) { n.setAttribute('data-reveal', ''); rIO.observe(n); } });
    if (s.length && skelObs()) s.forEach((n) => sIO.observe(n));
  }
  function reveal(rootEl) {
    scan(rootEl || doc.body);
    if (!mo && win.MutationObserver && doc.body) {
      mo = new MutationObserver((recs) => {
        for (const rec of recs) for (const n of rec.addedNodes) if (n.nodeType === 1) scan(n);
      });
      mo.observe(doc.body, { childList: true, subtree: true });
    }
  }

  /* Motion.theme(applyFn): a View Transition crossfade over --d-ui on devices
     with a fine pointer. .theme-vt goes on inside the transition's update, in
     the same style pass as the theme change, and comes off once it ends.
     Touch devices switch at once: measured at 390px with the CPU slowed 4x, the
     transition's snapshots cost one 70-180ms frame, the instant switch 25-50ms
     (spec 3.5: no frame over 50ms). Reduced motion keeps the gentle per-element
     colour fades. */
  function theme(apply) {
    const done = () => root.classList.remove('theme-vt');
    const update = () => { root.classList.add('theme-vt'); apply(); };
    if (reduced()) { apply(); return; }
    if (!doc.startViewTransition || coarse()) { update(); raf2(done); return; }
    let vt;
    try { vt = doc.startViewTransition({ update, types: ['theme'] }); }
    catch (_) {
      try { vt = doc.startViewTransition(update); } // engines without transition types
      catch (e) { update(); raf2(done); return; }
    }
    vt.finished.then(done, done);
  }

  /* Motion.swap(skeleton, content): skeleton fades out as content fades in. */
  function swap(sk, content) {
    const stacked = sk && content && sk.parentNode === content.parentNode && sk.parentNode.classList.contains('swap-stack');
    if (content) { content.hidden = false; content.removeAttribute('aria-busy'); content.animate([{ opacity: 0 }, { opacity: 1 }], { duration: t.fast, easing: t.easeFade }); }
    if (!sk) return;
    if (stacked) run(sk, [{ opacity: 1 }, { opacity: 0 }], t.fast, t.easeFade, () => { sk.hidden = true; sk.style.opacity = ''; });
    else sk.hidden = true;
  }

  win.Motion = Object.freeze({
    version: '1.0.0',
    t, reduced,
    zoomPhoto, expandCard, collapseCard,
    sheet, modal, popover, toast,
    indicator, pop, reveal, theme, swap
  });

  // Upgrade legacy .reveal and skeletons already in the page, and watch for
  // later ones (app.js injects town content). The observers do nothing while idle.
  if (doc.body) reveal(doc.body);
})(window, document);
