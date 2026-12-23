#!/usr/bin/env node
// Frame timing for the site's motion: what the browser actually did on each
// press, not what the CSS says. Ported from the westwood-6 kit's verify scripts.
//
//   node scripts/verify-motion.js                       both profiles, the kit specimen
//   node scripts/verify-motion.js --profile phone       one profile (desktop | phone)
//   node scripts/verify-motion.js --reduced             desktop with prefers-reduced-motion
//   node scripts/verify-motion.js --only viewer,card    steps whose name contains one of these
//   node scripts/verify-motion.js --url http://127.0.0.1:8093/docs/kit-demo.html --page kit-demo
//   node scripts/verify-motion.js --theme light --runs 3
//
// Needs a local static server on the repo root (default http://127.0.0.1:8093).
// Playwright comes from PLAYWRIGHT_PATH or the playwright skill's node_modules.
//
// Runs installed Chrome headless on the real graphics chip (ANGLE on D3D11).
// Software rendering timings mean nothing, so the renderer is printed first and
// the run stops (exit 2) if it is SwiftShader.
//
// Profiles (docs/design-kit.md 3.5):
//   desktop  1700x870 at dpr 1.7, mouse
//   phone    390x844 at dpr 3, touch, CPU slowed 4x from before the page loads
//
// Per profile:
//   load   longest task from navigation to 1.5s after fonts are ready
//   idle   script and task time over 2s with nothing touched (CDP metrics)
//   steps  per interaction, from the pointerdown to `window` ms after it:
//          press   time from the pointerdown to the first frame (handler work)
//          longest longest frame after that; over50 / late (> 1.5x median + 1ms)
//          move    frames until the first animation on the step's target is
//                  actually running on screen (start time resolved, not pending)
//          settle  ms until the last animation on the target ended, and
//          motion  settle minus the first move: the motion's own length
//          all     ms until every finite animation on the page ended
//   Gesture steps (swipe, drag) are direct manipulation until the finger lifts,
//   so their move and motion are counted from the pointerup. Steps with a
//   `delay` (a fake fetch in the demo) count from when the delay ends.
//
// Targets:
//   phone    no frame over 50ms (press frame included); load task <= 200ms
//   desktop  no late frame (steps may allow `lateOk`, printed); press frame
//            <= 2x median + 1ms
//   both     first move within 2 frames (desktop) / 3 (phone); motion within
//            the step's budget (spec 3.3 rule 3 durations) plus 2 frames
//   reduced  every step's motion within 200ms + 2 frames, and no transform
//            animates except a segmented or tab indicator
//
// A desktop median frame interval over 9ms means the PC is busy or the display
// is not running at 120Hz: the run prints NOT EVIDENCE and exits 2.
// Exit codes: 0 pass, 1 over target, 2 not evidence / no GPU, 3 error.
//
// Close nothing you did not open: this script launches one browser and always
// closes it, also on error.
'use strict';
const os = require('os');
const path = require('path');

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
};
const URL_ = arg('url', 'http://127.0.0.1:8093/docs/kit-demo.html');
const PAGE = arg('page', /kit-demo/.test(URL_) ? 'kit-demo' : 'generic');
const ONLY = arg('only', '') ? String(arg('only')).split(',').map((s) => s.trim().toLowerCase()) : null;
const PROFILE = arg('profile', 'both');
const REDUCED = !!arg('reduced', false);
const THEME = arg('theme', 'dark');
const RUNS = Math.max(1, parseInt(arg('runs', '1'), 10) || 1);
const DEBUG = !!arg('debug', false);

const { chromium } = require(
  process.env.PLAYWRIGHT_PATH || path.join(os.homedir(), '.claude/skills/playwright-skill/node_modules/playwright')
);

/* ------------------------------------------------------------------------ */
/* In the page                                                              */
/* ------------------------------------------------------------------------ */

/* Before any page script: long tasks from navigation (buffered). */
const INIT = (theme) => {
  try { localStorage.setItem('cc-theme', theme); } catch (e) {}
  const L = { long: [] };
  window.__load = L;
  try {
    new PerformanceObserver((l) => l.getEntries().forEach((e) => L.long.push(Math.round(e.duration))))
      .observe({ type: 'longtask', buffered: true });
  } catch (e) {}
};

/* Start a frame recorder at the next pointerdown. */
const arm = ({ watch, exclude, exact, windowMs }) => {
  const m = { t0: 0, frames: [], marks: [], long: [], props: {}, done: false };
  window.__m = m;
  try {
    m.po = new PerformanceObserver((l) => l.getEntries().forEach((e) => { if (m.t0 && e.startTime >= m.t0 - 5) m.long.push(Math.round(e.duration)); }));
    m.po.observe({ type: 'longtask' });
  } catch (e) {}
  const finite = (a) => {
    try { return Number.isFinite(a.effect.getComputedTiming().endTime); } catch (e) { return false; }
  };
  const onTarget = (a) => {
    if (!watch) return true;
    const t = a.effect && a.effect.target;
    if (exact) return !!(t && t.matches && t.matches(watch));
    if (!(t && t.closest && t.closest(watch))) return false;
    return !(exclude && t.closest(exclude));
  };
  const propsOf = (a) => {
    if (a.transitionProperty) return [a.transitionProperty];
    try {
      const k = a.effect.getKeyframes();
      const s = new Set();
      k.forEach((f) => Object.keys(f).forEach((p) => { if (!/^(offset|easing|composite|computedOffset)$/.test(p)) s.add(p); }));
      return [...s];
    } catch (e) { return []; }
  };
  window.addEventListener('pointerup', () => { if (m.t0 && !m.tUp) m.tUp = performance.now() - m.t0; }, { capture: true });
  const start = () => {
    m.t0 = performance.now();
    let last = m.t0;
    const tick = (now) => {
      m.frames.push(now - last);
      last = now;
      let any = 0, mine = 0;
      document.getAnimations().forEach((a) => {
        // pending = created but not started on screen yet (the commit has not
        // happened); it is not moving, so it does not count as the first move
        if (a.playState !== 'running' || a.pending || !finite(a)) return;
        any++;
        if (onTarget(a)) {
          mine++;
          const t = a.effect.target;
          const who = t ? (t.id ? '#' + t.id : (t.className && typeof t.className === 'string' ? '.' + t.className.trim().split(/\s+/)[0] : t.tagName.toLowerCase())) + (a.effect.pseudoElement || '') : '?';
          propsOf(a).forEach((p) => { m.props[p] = m.props[p] || new Set(); m.props[p].add(who); });
        }
      });
      m.marks.push([now - m.t0, any, mine]);
      if (now - m.t0 < windowMs) requestAnimationFrame(tick);
      else { m.done = true; try { m.po.disconnect(); } catch (e) {} }
    };
    requestAnimationFrame(tick);
  };
  window.addEventListener('pointerdown', start, { capture: true, once: true });
};

const read = () => {
  const m = window.__m;
  const f = m.frames.slice(1);
  const sorted = [...f].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] || 0;
  const mineIdx = m.marks.findIndex((x) => x[2] > 0);
  const lastMine = m.marks.reduce((r, x) => (x[2] > 0 ? x[0] : r), -1);
  const lastAny = m.marks.reduce((r, x) => (x[1] > 0 ? x[0] : r), -1);
  const props = {};
  Object.keys(m.props).forEach((k) => { props[k] = [...m.props[k]]; });
  return {
    press: Math.round(m.frames[0] || 0),
    longest: Math.round(Math.max(0, ...f)),
    median: Math.round(median * 10) / 10,
    frames: f,
    over50: [m.frames[0] || 0, ...f].filter((x) => x > 50).length,
    late: f.filter((x) => x > median * 1.5 + 1).length,
    moveFrame: mineIdx === -1 ? null : mineIdx + 1,
    moveMs: mineIdx === -1 ? null : Math.round(m.marks[mineIdx][0]),
    settle: lastMine < 0 ? 0 : Math.round(lastMine),
    all: lastAny < 0 ? 0 : Math.round(lastAny),
    long: m.long,
    props,
    tUp: m.tUp ? Math.round(m.tUp) : null,
    marksAt: m.marks.map((x) => x[0]),
    mine: m.marks.map((x) => x[2]),
  };
};

/* ------------------------------------------------------------------------ */
/* Steps per page                                                           */
/* ------------------------------------------------------------------------ */
// A step: { name, sel | run(p, ctx), watch, budget (ms), window (ms),
//           only: 'desktop'|'phone', before(p, ctx), after(p, ctx), noMove }
// `run` performs the input itself; otherwise `sel` is clicked (desktop) or
// tapped (phone). `watch` is a selector: animations whose target sits inside it
// are the step's own motion. `noMove` marks a step that must not animate
// (keyboard). `reduced: {...}` overrides fields for the reduced-motion run.
// Budgets come from docs/design-kit.md 3.3 and 3.4.

const esc = async (p) => { await p.keyboard.press('Escape'); await p.waitForTimeout(250); };

/* A touch drag through CDP: pointer events with pointerType "touch". */
async function touchDrag(p, cdp, from, to, ms, steps = 8, holdEnd = 0) {
  const pt = (x, y) => [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt(from[0], from[1]) });
  for (let i = 1; i <= steps; i++) {
    const k = i / steps;
    await p.waitForTimeout(ms / steps);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pt(from[0] + (to[0] - from[0]) * k, from[1] + (to[1] - from[1]) * k) });
  }
  if (holdEnd) await p.waitForTimeout(holdEnd);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

const PAGES = {
  'kit-demo': {
    ready: '#gallery [data-zoom] img',
    steps: [
      { name: 'button press', sel: '#controls .btn-secondary >> nth=0', watch: '#controls .btn-secondary', budget: 300 },
      { name: 'segmented control', sel: '#bedsSeg .seg-item >> nth=3', watch: '#bedsSeg', budget: 300 },
      { name: 'tabs indicator', sel: '#demoTabs .tab >> nth=2', watch: '#demoTabs', budget: 300 },
      // First open only: one late frame on desktop while the menu is painted for
      // the first time (repeat opens measure clean). Phone keeps the 50ms rule.
      { name: 'popover open', sel: '#sortBtn', watch: '#sortMenu', lateOk: 1, budget: 300 },
      { name: 'popover close (pick)', sel: '#sortMenu .menu-item >> nth=1', watch: '#sortMenu', budget: 300 },
      { name: 'save heart', sel: '.lcard[data-i="0"] .lcard-heart', watch: '.lcard[data-i="0"] .lcard-heart', budget: 400,
        after: async (p) => { await p.waitForTimeout(300); await p.evaluate(() => { const h = document.querySelector('.lcard[data-i="0"] .lcard-heart'); h.setAttribute('aria-pressed', 'false'); }); } },
      { name: 'toast', sel: '#toastBtn', watch: '.toast', budget: 300 },
      { name: 'photo to full screen', sel: '#gallery [data-i="1"]', watch: '.mv', budget: 300 },
      { name: 'viewer next (button)', only: 'desktop', sel: '.mv .mv-next', watch: '.mv-track, .mv-slide', budget: 300 },
      { name: 'viewer swipe', only: 'phone', gesture: true, watch: '.mv-track', budget: 360,
        run: async (p, c) => touchDrag(p, c.cdp, [300, 420], [90, 420], 120, 8) },
      { name: 'viewer close (button)', only: 'desktop', sel: '.mv .mv-close', watch: '.mv', budget: 240 },
      { name: 'viewer drag down', only: 'phone', gesture: true, watch: '.mv-frame, .mv-img, .mv-bg', budget: 240,
        run: async (p, c) => touchDrag(p, c.cdp, [195, 400], [195, 620], 140, 8) },
      // The listing root animates clip-path and the hero flies; the content
      // fades in after the flight (not awaited), so it is left out of settle.
      { name: 'card to listing', sel: '.lcard[data-i="1"] .lcard-addr', watch: '#listing', exclude: '[data-flight-content]', budget: 300 },
      { name: 'listing photo to full screen', sel: '#lPhotos', watch: '.mv', budget: 300 },
      { name: 'listing viewer close', only: 'desktop', sel: '.mv .mv-close', watch: '.mv', budget: 240 },
      { name: 'listing viewer drag down', only: 'phone', gesture: true, watch: '.mv-frame, .mv-img, .mv-bg', budget: 240,
        run: async (p, c) => touchDrag(p, c.cdp, [195, 400], [195, 640], 140, 8) },
      { name: 'listing back to card', sel: '#lClose', watch: '#listing', budget: 240 },
      { name: 'sheet open', sel: '#openFilters', watch: '#filters, .sheet-scrim', budget: 360 },
      { name: 'sheet close', sel: '#filters .sheet-foot .btn-primary', watch: '#filters, .sheet-scrim', budget: 300 },
      { name: 'modal open', sel: '#overlays button:has-text("Account modal")', watch: '#acct, .modal-scrim', budget: 300 },
      { name: 'modal close', sel: '#acct .modal-foot .btn-ghost', watch: '#acct, .modal-scrim', budget: 300 },
      { name: 'accordion', sel: '#lists details.accordion >> nth=0 >> summary', watch: '#lists details.accordion', budget: 300 },
      // The demo fakes a 700ms fetch: motion is judged from when the data lands.
      { name: 'skeleton to content', sel: '#skelBtn', watch: '#skel, #skelContent', budget: 160, delay: 700, skipMove: true, window: 1300 },
      { name: 'menu sheet open', only: 'phone', sel: '#navToggle', watch: '#mobileMenu, .menu-scrim', budget: 360 },
      { name: 'menu sheet close', only: 'phone', sel: '#navToggle', watch: '#mobileMenu, .menu-scrim', budget: 300 },
      // Desktop: a View Transition crossfade on the root. The hover colour that
      // returns once it ends is left out. One late frame and a third-frame start
      // are allowed: both are the snapshot of the old page (spec 3.5 lists
      // flights, sheets, modals and page changes for the no-late-frame rule).
      // Reduced motion: no crossfade; the page's own colour fades run instead.
      { name: 'theme switch', only: 'desktop', sel: 'main button:has-text("Switch theme")', watch: ':root', exact: true, lateOk: 1, maxMove: 3, budget: 300,
        reduced: { watch: 'body', exact: false, lateOk: 0, maxMove: 2 },
        after: async (p) => { await p.waitForTimeout(400); await p.locator('main button:has-text("Switch theme")').first().click(); await p.waitForTimeout(500); } },
      // Touch: the theme switches at once (motion.js theme()); nothing may move
      // and no frame may pass 50ms.
      { name: 'theme switch (instant)', only: 'phone', sel: 'main button:has-text("Switch theme")', watch: ':root', exact: true, noMove: true, budget: 0,
        after: async (p) => { await p.waitForTimeout(400); await p.locator('main button:has-text("Switch theme")').first().tap(); await p.waitForTimeout(500); } },
    ],
  },
  // B3: chat, account, tour and tool sheets, toast, exit popup. Run on a town
  // page signed out (no lead is sent: nothing here submits a form):
  //   node scripts/verify-motion.js --page b3 --url http://127.0.0.1:8093/towns/sylva.html
  // A signed-out page has no visible trigger for some of these, so b3Probe()
  // adds a small strip of test buttons that call the same functions the real
  // triggers call. The tour and tool steps flip _acctLoggedIn on for the step
  // (no network call: nothing is loaded or saved) and back off afterwards.
  b3: {
    ready: 'h1', // #chatPanel is in the DOM but hidden until opened
    steps: [
      // The composer takes focus 300ms in, after the panel lands; its focus
      // colour fade is a separate state change, so it is left out of settle.
      { name: 'chat open (header pill)', only: 'desktop', sel: '#navChat', watch: '#chatPanel', exclude: '#chatInput', budget: 240, before: async (p) => b3Probe(p) },
      { name: 'chat close', only: 'desktop', sel: '#chatPanel [aria-label="Close chat"]', watch: '#chatPanel', budget: 140 },
      { name: 'chat open (Ask Cory bar)', only: 'phone', sel: '#mobileCta .mcta-search', watch: '#chatPanel, .chat-scrim', exclude: '#chatInput', budget: 360, before: async (p) => b3Probe(p) },
      { name: 'chat close (phone)', only: 'phone', sel: '#chatPanel [aria-label="Close chat"]', watch: '#chatPanel, .chat-scrim', budget: 240,
        after: async (p) => p.waitForTimeout(400) },
      { name: 'account sheet open', sel: '#b3Probe [data-b3="acct"]', watch: '#acctModal, #acctScrim', budget: 360, before: async (p) => b3Probe(p) },
      { name: 'account view swap', sel: '#acctLoginView .acct-create-btn', watch: '#acctFormView', budget: 160 },
      { name: 'account sheet close', sel: '#acctModal .acct-modal-close', watch: '#acctModal, #acctScrim', budget: 240 },
      { name: 'tour sheet open', sel: '#b3Probe [data-b3="tour"]', watch: '#showingSheet, #acctScrim', budget: 360, before: async (p) => b3Probe(p) },
      { name: 'tour day chip', sel: '#showDays .tour-day >> nth=2', watch: '#showDays', budget: 300 },
      { name: 'tour time pick', sel: '#showTimes .tour-time >> nth=1', watch: '#showPicks', budget: 300 },
      { name: 'tour pick remove', sel: '#showPicks .tour-pick-x', watch: '#showPicks', budget: 300 },
      { name: 'tour sheet close', sel: '#showingSheet .sheet-head [data-close]', watch: '#showingSheet, #acctScrim', budget: 240 },
      { name: 'afford sheet open', sel: '#b3Probe [data-b3="afford"]', watch: '#affordOverlay, #acctScrim', budget: 360, before: async (p) => b3Probe(p) },
      { name: 'afford calculate', sel: '#affordInputs .btn-primary', watch: '#affordResults', budget: 300 },
      { name: 'afford sheet close', sel: '#affordOverlay .sheet-head [data-close]', watch: '#affordOverlay, #acctScrim', budget: 240,
        after: async (p) => { await p.waitForTimeout(300); await p.evaluate(() => { window._acctLoggedIn = false; }); } },
      { name: 'toast', sel: '#b3Probe [data-b3="toast"]', watch: '.toast', budget: 300, after: async (p) => p.waitForTimeout(400) },
      { name: 'exit popup', only: 'desktop', sel: '#b3Probe [data-b3="exit"]', watch: '#exitPopup', budget: 240,
        before: async (p) => p.evaluate(() => { try { sessionStorage.removeItem('cc_exit_shown'); } catch (e) {} }) },
      { name: 'exit popup close', only: 'desktop', sel: '#exitPopup .auth-popup-close', watch: '#exitPopup', budget: 140 },
    ],
  },
  // C2: events filters, seller quiz, review flow.
  //   node scripts/verify-motion.js --page c2-events --url http://127.0.0.1:8093/events.html
  //   node scripts/verify-motion.js --page c2-quiz --url http://127.0.0.1:8093/blog/sell-your-home-western-nc-quiz.html
  //   node scripts/verify-motion.js --page c2-review --url http://127.0.0.1:8093/events.html
  // The quiz's lead form is never submitted. The review page has no h1 until a
  // valid link loads (the runner's first press taps an h1), so c2-review starts
  // on any page with one and its first step opens review.html?token=c2-test with
  // the edge function answered in the page (p.route): nothing reaches Supabase.
  'c2-events': {
    ready: '#eventsGrid .event-card',
    steps: [
      { name: 'events chip (category)', sel: '#catFilters .chip[data-filter="music"]', watch: '#catFilters', budget: 300 },
      { name: 'events chip (all)', sel: '#catFilters .chip[data-filter="all"]', watch: '#catFilters', budget: 300 },
      { name: 'events chip (town)', sel: '#townFilters .chip >> nth=1', watch: '#townFilters', budget: 300 },
    ],
  },
  'c2-quiz': {
    ready: '#sellerQuiz .quiz-question.active',
    steps: [
      { name: 'quiz option', sel: '.quiz-question.active .quiz-option >> nth=1', watch: '.quiz-question.active', budget: 300 },
      { name: 'quiz next question', sel: '#quizNext', watch: '#quizQuestions', budget: 300 },
      { name: 'quiz back', sel: '#quizBack', watch: '#quizQuestions', budget: 300 },
      { name: 'quiz results', sel: '#quizNext', watch: '#quizResult', budget: 300, window: 1200,
        before: async (p) => {
          for (let i = 0; i < 6; i++) {
            const last = await p.evaluate(() => /5 of 5/.test(document.getElementById('quizStep').textContent));
            await p.locator('.quiz-question.active .quiz-option >> nth=1').click();
            if (last) break;
            await p.locator('#quizNext').click();
            await p.waitForTimeout(250);
          }
        } },
    ],
  },
  'c2-review': {
    ready: 'h1',
    steps: [
      { name: 'review star (save-heart press)', sel: '.rv-star >> nth=3', watch: '#rvStars', budget: 400,
        before: async (p) => {
          await p.route('**/functions/v1/review-request', (r) => {
            const b = JSON.parse(r.request().postData() || '{}');
            return r.fulfill({ json: b.action === 'load' ? { ok: true, clientName: 'Test', propertyAddress: '1 Test Rd', town: '' } : { ok: true } });
          });
          await p.goto(new URL('/review.html?token=c2-test', p.url()).href, { waitUntil: 'load' });
          await p.waitForSelector('.rv-star');
          await p.waitForTimeout(600);
        } },
      { name: 'review continue (step swap)', sel: '#rvNextBtn', watch: '#rvContainer', budget: 300 },
      { name: 'review copy (toast)', sel: '#rvCopyBtn', watch: '.toast', budget: 300,
        before: async (p) => {
          await p.context().grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
          await p.fill('#rvReviewText', 'Layout test text, not a review.');
          await p.locator('#rvSubmitBtn').click();
          await p.waitForSelector('#rvCopyBtn');
          await p.waitForTimeout(500);
        },
        after: async (p) => p.waitForTimeout(400) },
    ],
  },
  // C1: town and keyword pages, about, home value. Signed out; nothing is
  // submitted (the home value step submits the form empty, which only shows
  // the error and sends nothing).
  //   node scripts/verify-motion.js --page c1-town --url http://127.0.0.1:8093/towns/sylva.html
  //   node scripts/verify-motion.js --page c1-lite --url http://127.0.0.1:8093/about-cory-coleman.html
  //   node scripts/verify-motion.js --page c1-hv --url http://127.0.0.1:8093/what-is-my-home-worth-western-nc.html
  'c1-town': {
    ready: '#tp-featured-sylva .tp-live .lcard, #tp-featured-sylva .empty',
    // This page's own states first; the steps that open other builders' layers
    // (account sheet loads Google sign-in, the search overlay builds a map) go
    // last, with a pause, so their background work does not land in these.
    steps: [
      // Thumbs follow the finger 1:1 (no animation); only the grab ring fades.
      { name: 'price slider drag', only: 'phone', gesture: true, watch: '#ps-sylva', budget: 160,
        before: async (p) => { await p.locator('#pst-sylva').scrollIntoViewIfNeeded(); await p.waitForTimeout(450); },
        run: async (p, c) => {
          const b = await p.locator('#psb-sylva').boundingBox(), t = await p.locator('#pst-sylva').boundingBox();
          const y = b.y + b.height / 2;
          await touchDrag(p, c.cdp, [b.x + b.width / 2, y], [t.x + t.width * 0.5, y], 240, 10);
        } },
      // The once-a-day chat preview can sit over the right thumb on desktop, and
      // an earlier Escape press leaves keyboard modality on (focus ring stays):
      // hide the preview and click plain text first.
      { name: 'price slider drag', only: 'desktop', gesture: true, watch: '#ps-sylva', budget: 160,
        before: async (p) => {
          await p.evaluate(() => { const cp = document.getElementById('chatPreview'); if (cp) cp.classList.remove('show'); });
          await p.locator('h1').first().click();
          await p.locator('#pst-sylva').scrollIntoViewIfNeeded(); await p.waitForTimeout(450);
        },
        run: async (p) => {
          const b = await p.locator('#psb-sylva').boundingBox(), t = await p.locator('#pst-sylva').boundingBox();
          const y = b.y + b.height / 2;
          await p.mouse.move(b.x + b.width / 2, y); await p.mouse.down();
          await p.mouse.move(t.x + t.width * 0.5, y, { steps: 10 }); await p.mouse.up();
          // A resting pointer keeps the hover ring on; move off so the release fade runs.
          await p.mouse.move(t.x + t.width * 0.5, y + 80);
        } },
      // Scroll loading off, or the button moves down as the script scrolls to it.
      { name: 'show more', sel: '#tps-grid-sylva .tp-more-btn', watch: '#tps-grid-sylva .lcard.is-new', budget: 300,
        before: async (p) => { await p.evaluate(() => { window._TP_AUTO_RUN = 0; window.townSearch('sylva'); }); await p.waitForTimeout(100); } },
      { name: 'faq accordion', sel: '.town-faq details.accordion >> nth=0 >> summary', watch: '.town-faq details.accordion', budget: 300 },
      // Wait out the card's scroll reveal (360ms plus stagger) so the press is
      // measured, not the reveal. Desktop holds the button 100ms like a real
      // click (a same-frame down/up shows no press on any card).
      { name: 'link card press', sel: '.town-listings .link-card >> nth=0', watch: '.town-listings .link-card', budget: 300,
        run: async (p) => {
          if (!(await p.evaluate(() => matchMedia('(pointer: fine)').matches))) return p.locator('.town-listings .link-card').first().tap();
          const b = await p.locator('.town-listings .link-card').first().boundingBox();
          await p.mouse.move(b.x + 24, b.y + 24); await p.mouse.down(); await p.waitForTimeout(100); await p.mouse.up();
        },
        before: async (p) => {
          await p.locator('.town-listings .link-card').first().scrollIntoViewIfNeeded();
          await p.waitForFunction(() => { const c = document.querySelector('.town-listings .link-card'); return !c.hasAttribute('data-reveal') || c.getAttribute('data-reveal') === 'done'; }, null, { timeout: 5000 }).catch(() => {});
          await p.evaluate(() => { window.__c1nav = (e) => { if (e.target.closest('.link-card')) e.preventDefault(); }; document.addEventListener('click', window.__c1nav, true); });
        },
        after: async (p) => p.evaluate(() => document.removeEventListener('click', window.__c1nav, true)) },
      { name: 'menu sheet open', only: 'phone', sel: '#navToggle', watch: '#mobileMenu, .menu-scrim', budget: 360 },
      { name: 'menu sheet close', only: 'phone', sel: '#navToggle', watch: '#mobileMenu, .menu-scrim', budget: 300 },
      { name: 'theme switch', only: 'desktop', sel: '#themeToggle', watch: ':root', exact: true, lateOk: 1, maxMove: 3, budget: 300,
        reduced: { watch: 'body', exact: false, lateOk: 0, maxMove: 2 },
        after: async (p) => { await p.waitForTimeout(400); await p.locator('#themeToggle').click(); await p.waitForTimeout(500); } },
      { name: 'save heart (guest sheet)', sel: '#tp-featured-sylva .lcard[data-i="0"] .lcard-heart', watch: '#acctModal, #acctScrim', budget: 360,
        after: async (p) => { await esc(p); await p.waitForTimeout(1500); } },
      // The search button opens the full search overlay (the search builder's
      // surface, map included); measured here because this page triggers it.
      { name: 'search button (overlay)', sel: '.tp-search-btn', watch: '#searchOverlay', budget: 360,
        after: async (p) => { await esc(p); await p.waitForTimeout(1500); } },
      // Blocked until openProp stops throwing (it reads #propThumbs, which the
      // new listing overlay no longer has); passes once the overlay opens.
      { name: 'card to listing', sel: '#tp-featured-sylva .lcard[data-i="0"] .lcard-addr', watch: '#propOverlay', budget: 300,
        after: async (p) => { await esc(p); await p.waitForTimeout(300); } },
    ],
  },
  // About and home value load shared.js but not app.js: the menu is shared.js's.
  'c1-lite': {
    ready: 'h1',
    steps: [
      { name: 'menu sheet open (no app.js)', only: 'phone', sel: '#navToggle', watch: '#mobileMenu, .menu-scrim', budget: 360 },
      { name: 'menu sheet close (no app.js)', only: 'phone', sel: '#navToggle', watch: '#mobileMenu, .menu-scrim', budget: 300 },
      { name: 'theme switch', only: 'desktop', sel: '#themeToggle', watch: ':root', exact: true, lateOk: 1, maxMove: 3, budget: 300,
        reduced: { watch: 'body', exact: false, lateOk: 0, maxMove: 2 },
        after: async (p) => { await p.waitForTimeout(400); await p.locator('#themeToggle').click(); await p.waitForTimeout(500); } },
    ],
  },
  'c1-hv': {
    ready: '#hvForm, form',
    steps: [
      // Phone only: on desktop the link scrolls the page out from under the
      // pointer, so the hover colour fades in and back out and swamps the press.
      { name: 'hv cta press', only: 'phone', sel: '.hv-cta-btn', watch: '.hv-cta-btn', budget: 300 },
      { name: 'hv error (empty submit)', sel: '.hv-submit', watch: '#hvError', budget: 160, window: 1400 },
      { name: 'menu sheet open (no app.js)', only: 'phone', sel: '#navToggle', watch: '#mobileMenu, .menu-scrim', budget: 360 },
      { name: 'menu sheet close (no app.js)', only: 'phone', sel: '#navToggle', watch: '#mobileMenu, .menu-scrim', budget: 300 },
    ],
  },
  // B2a: home page, signed out. Nothing is submitted (the Sell tab is opened,
  // never sent). The first step turns off the chat preview and sign-up popup.
  //   node scripts/verify-motion.js --page home --url http://127.0.0.1:8093/index.html
  home: {
    ready: '#featuredGrid .featured-cards.is-live .lcard, #featuredGrid .empty',
    // Every step first stops the chat preview and the sign-up popup (it rises
    // on scroll and would sit over the next tap), so --only runs work too.
    steps: [
      { name: 'search tab Land', sel: '#heroSearch .hs-tab >> nth=1', watch: '#heroSearch .seg', budget: 300 },
      // First show of the Sell form only: one late desktop frame. A trace shows
      // a one-time Skia shader compile on the GPU thread (cache_miss, ~57ms;
      // 40-135ms across runs), no main-thread work. A second Sell swap is
      // clean. Chrome keeps compiled shaders on disk, so this is once a device.
      { name: 'search tab Sell (form swap)', sel: '#heroSearch .hs-tab >> nth=2', watch: '#heroSearch', lateOk: 1, budget: 300 },
      { name: 'search tab Buy (form swap)', sel: '#heroSearch .hs-tab >> nth=0', watch: '#heroSearch', budget: 300 },
      { name: 'location popover open', sel: '#hsLocField', watch: '#hsLocDropdown', budget: 300 },
      { name: 'location popover close', sel: '#hsLocDropdown [data-close]', watch: '#hsLocDropdown', budget: 300 },
      { name: 'price popover open', only: 'desktop', sel: '#hpTrigger', watch: '#hpPop', budget: 300 },
      { name: 'price preset', only: 'desktop', sel: '#hpPop .hp-preset >> nth=1', watch: '#hpPop .hp-presets, #ps-hero .ps-track', budget: 300 },
      { name: 'price popover close', only: 'desktop', sel: '#hpPop [data-close]', watch: '#hpPop', budget: 300 },
      { name: 'price sheet open', only: 'phone', sel: '#hpTrigger', watch: '#hpSheet, .sheet-scrim', budget: 360 },
      { name: 'price sheet close', only: 'phone', sel: '#hpSheet .hp-sheet-done', watch: '#hpSheet, .sheet-scrim', budget: 300 },
      { name: 'save heart (guest sheet)', sel: '#featuredGrid .lcard-heart >> nth=0', watch: '#acctModal, #acctScrim', budget: 360,
        after: async (p) => { await esc(p); await p.waitForTimeout(300); } },
      { name: 'services accordion', sel: '#services details.accordion >> nth=0 >> summary', watch: '#services details.accordion', budget: 300 },
      { name: 'menu sheet open', only: 'phone', sel: '#navToggle', watch: '#mobileMenu, .menu-scrim', budget: 360 },
      { name: 'menu sheet close', only: 'phone', sel: '#navToggle', watch: '#mobileMenu, .menu-scrim', budget: 300 },
      { name: 'theme switch', only: 'desktop', sel: '#themeToggle', watch: ':root', exact: true, lateOk: 1, maxMove: 3, budget: 300,
        reduced: { watch: 'body', exact: false, lateOk: 0, maxMove: 2 },
        after: async (p) => { await p.waitForTimeout(400); await p.locator('#themeToggle').click(); await p.waitForTimeout(500); } },
      // Last, so a listing view that does not close cannot block the steps
      // above. The photo flies as a View Transition (pseudo-elements on :root);
      // without one the overlay animates itself. Either counts.
      { name: 'card to listing', sel: '#featuredGrid .lcard[data-i="0"] .lcard-addr', watch: ':root, #propOverlay', exact: true, budget: 300,
        after: async (p) => { await esc(p); await p.evaluate(() => { const o = document.getElementById('propOverlay'); if (o && o.getAttribute('data-state') === 'open' && typeof window.closeProp === 'function') window.closeProp(); }); await p.waitForTimeout(300); } },
    ].map((st) => Object.assign({}, st, { before: async (p) => {
      await p.evaluate(() => {
        try { localStorage.setItem('cc_preview_shown_date', new Date().toDateString()); localStorage.setItem('cc_auth_popup_dismissed', String(Date.now())); sessionStorage.setItem('cc_exit_shown', '1'); } catch (e) {}
        const cp = document.getElementById('chatPreview'); if (cp) cp.classList.remove('show');
        const ap = document.getElementById('authPopup'); if (ap && typeof window.dismissAuthPopup === 'function' && ap.classList.contains('visible')) window.dismissAuthPopup();
      });
      // Centre in-page targets: "if needed" scrolling can leave one under the
      // fixed tab bar, which then takes the tap. Not for popover/sheet content.
      if (st.sel) await p.locator(st.sel).first().evaluate((el) => {
        if (!el.closest('.popover, .sheet, .mobile-menu, .nav, .tabbar')) el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      }).catch(() => {});
      // The popup decides at load and rises once the page passes 40% scroll:
      // let a scroll land, then dismiss it if it came up.
      await p.waitForTimeout(150);
      await p.evaluate(() => { const ap = document.getElementById('authPopup'); if (ap && ap.classList.contains('visible') && typeof window.dismissAuthPopup === 'function') window.dismissAuthPopup(); });
    } })),
  },
  // B2b: search overlay, filter sheet, quick menus, heart, Map / List, compare tray.
  //   node scripts/verify-motion.js --page search --url http://127.0.0.1:8093/index.html
  // Reads listings through the public search RPC; nothing is saved (the heart
  // step flips _acctLoggedIn on in the page with no user, so no cloud write).
  search: {
    ready: '#hsSearchBtn',
    steps: [
      // exact: the overlay's own fade. The skeleton-to-cards swap inside it lands
      // when the network answers, not on the press.
      { name: 'search open', sel: '#hsSearchBtn', watch: '#searchOverlay', exact: true, budget: 300, window: 900,
        after: async (p) => { await p.waitForSelector('#srCards .sr-card', { timeout: 15000 }); await p.waitForTimeout(1500); } },
      { name: 'filter sheet open', sel: '#srFiltersBtn', watch: '#srdDrawer, .sheet-scrim', budget: 360 },
      { name: 'filter sheet segment', sel: '#srdBeds .seg-item >> nth=3', watch: '#srdBeds', budget: 300 },
      { name: 'filter sheet apply', sel: '#srdApplyBtn', watch: '#srdDrawer, .sheet-scrim', budget: 300,
        after: async (p) => p.waitForTimeout(1500) },
      { name: 'price menu open', sel: '#srqPrice .sr-qchip-btn', watch: '#srqPriceMenu', lateOk: 1, budget: 300 },
      // The price popover is the shared price control: a preset fills the boxes
      // and glides the thumbs (160ms); it stays open, the search runs behind it.
      { name: 'price menu pick', sel: '#srqPriceMenu .ps-presets .chip >> nth=5', watch: '#srqPriceMenu', budget: 300,
        after: async (p) => p.waitForTimeout(1500) },
      { name: 'price menu close', sel: '#srqPriceMenu [data-close]', watch: '#srqPriceMenu', budget: 300 },
      { name: 'save heart', sel: '#srCards .sr-card:first-child .lcard-heart', watch: '#srCards .sr-card:first-child', budget: 300,
        reduced: { skipMove: true }, // Motion.pop is skipped under reduced motion
        before: async (p) => p.evaluate(() => { window._acctLoggedIn = true; }),
        after: async (p) => { await p.waitForTimeout(300); await p.evaluate(() => { window._acctLoggedIn = false; _favProps = {}; srApplyViewedFavStates(); }); } },
      { name: 'compare pick (tray in)', only: 'desktop', sel: '#srCards .sr-card:nth-child(2) .sr-cmp', watch: '#srCompareTray', budget: 300,
        before: async (p) => { await p.locator('#srCards .sr-card >> nth=0').hover(); await p.locator('#srCards .sr-card >> nth=0 >> .sr-cmp').click(); await p.locator('#srCards .sr-card >> nth=1').hover(); await p.waitForTimeout(300); } },
      { name: 'compare clear (tray out)', only: 'desktop', sel: '#srCompareTray .btn-ghost', watch: '#srCompareTray', budget: 240 },
      { name: 'map view', only: 'phone', sel: '#srViewToggle', watch: '#srMapPanel', budget: 300, window: 900,
        after: async (p) => p.waitForTimeout(1500) },
      { name: 'list view', only: 'phone', sel: '#srViewToggle', watch: '#srListPanel', budget: 300 },
      { name: 'search close', sel: '#searchOverlay .sr-back', watch: '#searchOverlay', exact: true, budget: 240 },
    ].map((st) => Object.assign({}, st, { before: async (p, ctx) => {
      // Keep the once-a-session chat hint, chat preview and sign-up popup from
      // covering the results while steps run.
      await p.evaluate(() => {
        try { sessionStorage.setItem('cc_hint_shown', '1'); sessionStorage.setItem('cc_exit_shown', '1'); localStorage.setItem('cc_preview_shown_date', new Date().toDateString()); localStorage.setItem('cc_auth_popup_dismissed', String(Date.now())); } catch (e) {}
        const cp = document.getElementById('chatPreview'); if (cp) cp.classList.remove('show');
        const ap = document.getElementById('authPopup'); if (ap && ap.classList.contains('visible') && typeof window.dismissAuthPopup === 'function') window.dismissAuthPopup();
      });
      if (st.before) await st.before(p, ctx);
    } })),
  },
  // B1: the listing view, opened from a home page card, signed out. Nothing is
  // sent or saved. The cost step flips _acctLoggedIn on in the page with no
  // user (no network call) so the calculator shows, and back off afterwards.
  //   node scripts/verify-motion.js --page b1 --url http://127.0.0.1:8093/index.html
  b1: {
    ready: '#featuredGrid .featured-cards.is-live .lcard',
    steps: [
      // Hero flies from the card and the overlay unclips; the body fades in
      // after the flight (not awaited), so it is left out of settle.
      { name: 'card to listing', sel: '#featuredGrid .lcard[data-i="0"] .lcard-addr', watch: '#propOverlay', exclude: '[data-flight-content]', budget: 300,
        after: async (p) => p.waitForTimeout(1200) },
      { name: 'listing photo to full screen', sel: '#propHeroImg .lv-ph >> nth=0', watch: '.mv', budget: 300 },
      { name: 'listing viewer next (button)', only: 'desktop', sel: '.mv .mv-next', watch: '.mv-track, .mv-slide', budget: 300 },
      { name: 'listing viewer swipe', only: 'phone', gesture: true, watch: '.mv-track', budget: 360,
        run: async (p, c) => touchDrag(p, c.cdp, [300, 420], [90, 420], 120, 8) },
      { name: 'listing viewer close (button)', only: 'desktop', sel: '.mv .mv-close', watch: '.mv', budget: 240,
        after: async (p) => p.waitForTimeout(400) },
      { name: 'listing viewer drag down', only: 'phone', gesture: true, watch: '.mv-frame, .mv-img, .mv-bg', budget: 240,
        run: async (p, c) => touchDrag(p, c.cdp, [195, 400], [195, 640], 140, 8), after: async (p) => p.waitForTimeout(400) },
      // The indicator slides; the overlay's smooth scroll is the browser's own.
      { name: 'jump bar tab', sel: '#propJump .tab[data-to="lvLocation"]', watch: '#propJump', budget: 300,
        after: async (p) => p.waitForTimeout(1000) },
      // The cost block is open to guests, so the segment is measured as they see it.
      { name: 'cost segment', sel: '#calcDownSeg .seg-item >> nth=2', watch: '#calcDownSeg', budget: 300,
        after: async (p) => p.waitForTimeout(300) },
      // Scrolled down, so the listing slides away instead of flying to the card.
      { name: 'listing close (scrolled)', sel: '#propOverlay .lv-back', watch: '#propOverlay', budget: 240,
        after: async (p) => p.waitForTimeout(500) },
      { name: 'card to listing (again)', sel: '#featuredGrid .lcard[data-i="0"] .lcard-addr', watch: '#propOverlay', exclude: '[data-flight-content]', budget: 300,
        after: async (p) => p.waitForTimeout(1200) },
      // At the top on the first photo: the hero flies back into the card.
      { name: 'listing back to card', sel: '#propOverlay .lv-back', watch: '#propOverlay', budget: 240,
        after: async (p) => p.waitForTimeout(500) },
    ].map((st) => Object.assign({}, st, { before: async (p) => {
      await p.evaluate(() => {
        try { sessionStorage.setItem('cc_hint_shown', '1'); sessionStorage.setItem('cc_exit_shown', '1'); localStorage.setItem('cc_preview_shown_date', new Date().toDateString()); localStorage.setItem('cc_auth_popup_dismissed', String(Date.now())); } catch (e) {}
        const cp = document.getElementById('chatPreview'); if (cp) cp.classList.remove('show');
        const ap = document.getElementById('authPopup'); if (ap && ap.classList.contains('visible') && typeof window.dismissAuthPopup === 'function') window.dismissAuthPopup();
      });
      if (st.pre) await st.pre(p);
      // Centre in-page targets so nothing fixed sits over them (not the viewer).
      if (st.sel) await p.locator(st.sel).first().evaluate((el) => {
        if (!el.closest('.mv, .lv-hero, .lv-back')) el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      }).catch(() => {});
      await p.waitForTimeout(200);
    } })),
  },
  generic: { ready: 'body', steps: [] },
};

/* B3 page: stop the once-a-day chat preview, then add the test strip. */
async function b3Probe(p) {
  // Town pages post one chat hint 7s after DOMContentLoaded (2s timer + 5s
  // delay). Let it land with the chat closed, so a step does not time its
  // arrival: wait for the chat's first messages, unless no hint was queued.
  await p.waitForFunction(() => {
    const cm = document.getElementById('chatMessages');
    if (cm && cm.children.length) return true;
    let queued = false; try { queued = !!sessionStorage.getItem('cc_hint_shown'); } catch (e) {}
    return !queued && performance.now() > 4000;
  }, null, { timeout: 15000 }).catch(() => {});
  await p.evaluate(() => {
    try { localStorage.setItem('cc_preview_shown_date', new Date().toDateString()); } catch (e) {}
    const cp = document.getElementById('chatPreview'); if (cp) cp.classList.remove('show');
    if (document.getElementById('b3Probe')) return;
    const d = document.createElement('div');
    d.id = 'b3Probe';
    d.style.cssText = 'position:fixed;top:96px;left:8px;z-index:4000;display:flex;gap:6px;flex-wrap:wrap';
    const add = (k, label, fn) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'btn btn-secondary btn-sm'; b.dataset.b3 = k; b.textContent = label; b.onclick = fn; d.appendChild(b); };
    add('acct', 'Account', () => window.openAcctModal());
    add('tour', 'Tour', () => window.openShowingRequest()); // signed out: the guest sheet (name + phone), the common case
    add('afford', 'Afford', () => { window._acctLoggedIn = true; window.openAfford(); });
    add('toast', 'Toast', () => window.showToast('Saved to your homes'));
    add('exit', 'Exit', () => window.showExitPopup());
    document.body.appendChild(d);
  });
  await p.waitForTimeout(300);
}

/* ------------------------------------------------------------------------ */

const med = (xs) => { const s = xs.filter((x) => x != null).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);

async function runProfile(browser, prof) {
  const ctx = await browser.newContext({ ...prof.ctx, reducedMotion: prof.reduced ? 'reduce' : 'no-preference', colorScheme: THEME === 'light' ? 'light' : 'dark' });
  const p = await ctx.newPage();
  if (DEBUG) p.on('console', (m) => console.log('   [page] ' + m.text()));
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message.split('\n')[0]));
  const cdp = await ctx.newCDPSession(p);
  if (prof.cpu > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: prof.cpu });
  await p.addInitScript(INIT, THEME);
  const t0 = Date.now();
  await p.goto(URL_ + (URL_.includes('?') ? '&' : '?') + 'cb=' + t0, { waitUntil: 'load', timeout: 120000 });
  const page = PAGES[PAGE] || PAGES.generic;
  await p.waitForSelector(page.ready, { timeout: 60000 });
  await p.evaluate(() => document.fonts.ready);
  await p.waitForTimeout(1500);
  const load = await p.evaluate(() => ({ long: window.__load.long, motion: !!window.Motion }));
  const loadLongest = Math.max(0, ...load.long);

  await cdp.send('Performance.enable');
  const metric = async () => { const r = await cdp.send('Performance.getMetrics'); const o = {}; r.metrics.forEach((m) => { o[m.name] = m.value; }); return o; };
  const a = await metric();
  await p.waitForTimeout(2000);
  const b = await metric();
  const idleScript = Math.round((b.ScriptDuration - a.ScriptDuration) * 1000);
  const idleTask = Math.round((b.TaskDuration - a.TaskDuration) * 1000);

  console.log(`\n== ${prof.label}${prof.reduced ? ' | reduced motion' : ''} | ${THEME} | ${URL_.replace(/^https?:\/\/[^/]+/, '')}`);
  if (!load.motion) console.log('WARN  window.Motion is missing: motion.js did not load');
  if (errors.length) console.log('WARN  page errors: ' + errors.join(' | '));
  const loadOk = !prof.touch || loadLongest <= 200;
  console.log(`${loadOk ? 'PASS' : 'FAIL'}  load      longest task ${loadLongest}ms  tasks over 50ms: ${load.long.filter((x) => x > 50).length}  [${load.long.join(',')}]`);
  console.log(`${idleScript <= 5 ? 'PASS' : 'FAIL'}  idle 2s   script ${idleScript}ms  all tasks ${idleTask}ms`);

  /* The first press on a page can pay one-time costs (lazy viewer build is NOT
     one of them: it is measured in its own step). Timed apart, judged not. */
  await p.evaluate(arm, { watch: null, exclude: null, exact: false, windowMs: 400 });
  const h1 = p.locator('h1').first();
  if (prof.touch) await h1.tap(); else await h1.click();
  await p.waitForFunction(() => window.__m && window.__m.done, null, { timeout: 30000 });
  const first = await p.evaluate(read);
  console.log(`info  first press on plain text   press frame ${first.press}ms  longest ${first.longest}ms  long tasks [${first.long.join(',')}]`);
  await p.waitForTimeout(300);

  const rows = [];
  const fails = [];
  for (const st0 of page.steps) {
    // A step may carry `reduced: {...}` overrides for the reduced-motion run.
    const st = prof.reduced && st0.reduced ? Object.assign({}, st0, st0.reduced) : st0;
    if (st.only && st.only !== prof.key) continue;
    if (ONLY && !ONLY.some((o) => st.name.toLowerCase().includes(o))) continue;
    try {
      if (st.before) await st.before(p, { cdp });
      let loc = null;
      if (!st.run) {
        loc = p.locator(st.sel).first();
        await loc.waitFor({ state: 'visible', timeout: 8000 });
        await loc.scrollIntoViewIfNeeded();
        await p.waitForTimeout(450); // let reveals or scroll settle before arming
      }
      await p.evaluate(arm, { watch: st.watch || null, exclude: st.exclude || null, exact: !!st.exact, windowMs: st.window || 900 });
      if (st.run) await st.run(p, { cdp });
      else if (prof.touch) await loc.tap();
      else await loc.click();
      await p.waitForFunction(() => window.__m && window.__m.done, null, { timeout: 30000 });
      const r = await p.evaluate(read);
      rows.push({ name: st.name, r });
      // judge
      const budget = prof.reduced ? Math.min(st.budget, 200) : st.budget;
      const moveLimit = st.maxMove || (prof.touch ? 3 : 2);
      const frameOk = prof.touch ? r.over50 === 0 : r.late <= (st.lateOk || 0) && r.press <= 2 * r.median + 1;
      // Gestures are direct manipulation until the finger lifts: judge the
      // release animation from the pointerup. Delayed work from when it lands.
      const d = st.gesture ? (r.tUp || 0) : (st.delay || 0);
      if (d && r.moveMs != null) { // count frames from when the delayed work landed
        const k = r.marksAt.findIndex((x) => x >= d);
        r.moveFrame = k === -1 ? null : r.marksAt.slice(k).findIndex((x, j) => r.mine[k + j] > 0) + 1 || null;
      }
      const moveOk = st.noMove ? r.moveFrame === null : st.skipMove ? true : r.moveFrame !== null && r.moveFrame <= moveLimit;
      // Settle is the motion's own length once it is on screen (spec 3.3 rule 3
      // durations); the wait before it is bounded by the first-move rule above.
      r.dur = r.moveMs == null ? 0 : r.settle - Math.max(r.moveMs, d);
      const settleOk = r.dur <= budget + 2 * Math.max(r.median, 8.3);
      let reducedOk = true;
      if (prof.reduced) {
        const tf = (r.props.transform || []).filter((w) => !/indicator|seg|tab/.test(w));
        reducedOk = tf.length === 0;
        r.reducedTransform = tf;
      }
      const ok = frameOk && moveOk && settleOk && reducedOk;
      if (!ok) fails.push(`${prof.label}: ${st.name}`);
      const why = [!frameOk && 'frames', !moveOk && 'first move', !settleOk && 'settle', !reducedOk && 'transform under reduced motion'].filter(Boolean).join(', ');
      console.log(
        `${ok ? 'PASS' : 'FAIL'}  ${pad(st.name, 30)} press ${lpad(r.press, 3)}ms  longest ${lpad(r.longest, 3)}ms  median ${lpad(r.median, 4)}ms  >50ms ${r.over50}  late ${r.late}  ` +
        `move ${r.moveFrame == null ? '  -' : lpad('f' + r.moveFrame, 3)} (${r.moveMs == null ? '-' : r.moveMs + 'ms'})  settle ${lpad(r.settle, 3)}ms (motion ${lpad(r.dur, 3)}/${budget})  all ${lpad(r.all, 4)}ms  long [${r.long.join(',')}]` +
        (st.gesture ? `  (finger up at ${r.tUp}ms)` : '') + (why ? `  <- ${why}` : '') + (DEBUG || !ok ? `\n        animated: ${Object.entries(r.props).map(([k, v]) => k + ' on ' + v.join(' ')).join('; ') || 'nothing'}` : '')
      );
      if (st.after) await st.after(p, { cdp });
      await p.waitForTimeout(600);
    } catch (e) {
      fails.push(`${prof.label}: ${st.name} (error)`);
      console.log(`FAIL  ${pad(st.name, 30)} could not run: ${e.message.split('\n')[0]}`);
      await esc(p);
    }
  }
  if (errors.length) console.log('WARN  page errors during steps: ' + [...new Set(errors)].join(' | '));
  if (!loadOk) fails.push(`${prof.label}: load task ${loadLongest}ms`);
  if (idleScript > 5) fails.push(`${prof.label}: idle script ${idleScript}ms`);
  const allFrames = rows.flatMap((x) => x.r.frames);
  const median = Math.round(med(allFrames) * 10) / 10;
  await ctx.close();
  return { fails, median, rows };
}

(async () => {
  let browser;
  let code = 0;
  try {
    browser = await chromium.launch({
      channel: 'chrome',
      headless: true,
      args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'],
    });
    const probe = await browser.newPage();
    const gpu = await probe.evaluate(() => {
      const g = document.createElement('canvas').getContext('webgl');
      if (!g) return 'no webgl';
      const e = g.getExtension('WEBGL_debug_renderer_info');
      return e ? g.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'unknown';
    });
    await probe.close();
    console.log('GPU: ' + gpu);
    if (/swiftshader|basic render|no webgl/i.test(gpu)) {
      console.log('No hardware graphics in this browser; timings would mean nothing. Stopping.');
      code = 2;
      return;
    }
    const profiles = [];
    const desktop = { key: 'desktop', label: 'desktop 1700x870 dpr1.7', ctx: { viewport: { width: 1700, height: 870 }, deviceScaleFactor: 1.7 }, cpu: 1, touch: false };
    const phone = { key: 'phone', label: 'phone 390x844 dpr3 cpu4x', ctx: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true }, cpu: 4, touch: true };
    if (REDUCED) profiles.push({ ...desktop, reduced: true });
    else {
      if (PROFILE === 'both' || PROFILE === 'desktop') profiles.push(desktop);
      if (PROFILE === 'both' || PROFILE === 'phone') profiles.push(phone);
    }
    const fails = [];
    let notEvidence = false;
    for (let run = 1; run <= RUNS; run++) {
      if (RUNS > 1) console.log(`\n#### run ${run} of ${RUNS}`);
      for (const prof of profiles) {
        const res = await runProfile(browser, prof);
        fails.push(...res.fails);
        const busy = prof.key === 'desktop' && res.median > 9;
        if (busy) notEvidence = true;
        console.log(`median frame interval ${res.median}ms${busy ? '  NOT EVIDENCE: over 9ms on desktop (busy PC or display under 120Hz); rerun when quiet' : ''}`);
      }
    }
    console.log(fails.length ? `\n${fails.length} over target: ${fails.join('; ')}` : '\nAll interactions inside the targets.');
    if (notEvidence) console.log('This run is NOT EVIDENCE (desktop median over 9ms).');
    code = notEvidence ? 2 : fails.length ? 1 : 0;
  } catch (e) {
    console.error('ERROR', e.message.split('\n')[0]);
    code = 3;
  } finally {
    if (browser) await browser.close().catch(() => {});
    process.exit(code);
  }
})();
