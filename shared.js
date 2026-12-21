// ═══ THEME TOGGLE (shared across all pages) ═══
// The key is 'cc-theme' (same as app.js); 'theme' is the old key, still read.
// Pages that load app.js get app.js's toggleTheme (declared later, so it wins).
// The header button wraps the call in Motion.theme (View Transition crossfade).
(function(){
  try {
    var saved = localStorage.getItem('cc-theme') || localStorage.getItem('theme');
    if(saved === 'light' || saved === 'dark') document.documentElement.setAttribute('data-theme', saved);
  } catch(e){}
})();

function toggleTheme(){
  var html = document.documentElement;
  var next = html.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
  html.setAttribute('data-theme', next);
  // Browser chrome colour follows the page background token.
  var tc = document.getElementById('themeColor');
  if(tc){ var bg = getComputedStyle(html).getPropertyValue('--bg').trim(); if(bg) tc.setAttribute('content', bg); }
  try { localStorage.setItem('cc-theme', next); localStorage.setItem('theme', next); localStorage.setItem('cc-theme-seen', '1'); } catch(e){}
}

// ═══ NAV + MOBILE MENU (pages without app.js) ═══
// app.js has its own nav scroll (8px) and menu (history entry, scroll lock),
// so this only runs where app.js is absent: about, home value, blog.
(function(){
  var root = (function(){
    try { var s = document.currentScript && document.currentScript.src; return s ? s.replace(/shared\.js(\?.*)?$/, '') : ''; } catch(e){ return ''; }
  })();
  document.addEventListener('DOMContentLoaded', function(){
    var toggle = document.getElementById('navToggle');
    var menu = document.getElementById('mobileMenu');
    // Every page: the toggle's aria-expanded follows the sheet.
    if(toggle && menu && window.MutationObserver){
      var sync = function(){ toggle.setAttribute('aria-expanded', menu.classList.contains('open') ? 'true' : 'false'); };
      sync();
      new MutationObserver(sync).observe(menu, { attributes: true, attributeFilter: ['class'] });
    }
    if(typeof _isTownPage !== 'undefined') return; // app.js is loaded: it handles the rest

    // Nav goes solid after 8px of scroll (same threshold as app.js).
    var nav = document.getElementById('nav'), ticking = false;
    function onScroll(){
      if(ticking) return; ticking = true;
      requestAnimationFrame(function(){ ticking = false; if(nav) nav.classList.toggle('scrolled', window.scrollY > 8); });
    }
    if(nav){ onScroll(); window.addEventListener('scroll', onScroll, { passive: true }); }

    // Without app.js there is no account system or chat on the page: hide the
    // account controls, and send the chat buttons to the homepage, where #chat
    // opens the chat (app.js _chatOpenFromHash).
    if(typeof openAcctModal !== 'function'){
      ['navAcct', 'mobileAcctGuest', 'mobileAcctUser'].forEach(function(id){ var el = document.getElementById(id); if(el) el.hidden = true; });
    }
    if(typeof toggleChat !== 'function'){
      window.toggleChat = function(){ window.location.href = root + 'index.html#chat'; };
    }

    if(!toggle || !menu) return;
    var lastFocus = null;
    function openMenu(){
      lastFocus = document.activeElement;
      menu.classList.add('open');
      document.documentElement.style.overflow = 'hidden';
      // Focus lands a frame later so the open frame does not pay for a forced
      // style pass (focus() flushes style and layout).
      var first = menu.querySelector('a, button');
      if(first) requestAnimationFrame(function(){ if(menu.classList.contains('open')) first.focus({ preventScroll: true }); });
    }
    toggle.addEventListener('click', function(){
      if(menu.classList.contains('open')) closeMobile(); else openMenu();
    });
    document.addEventListener('keydown', function(e){
      if(e.key === 'Escape' && menu.classList.contains('open')) closeMobile();
    });
    window._sharedMenuFocusBack = function(){
      var t = lastFocus && document.contains(lastFocus) ? lastFocus : toggle;
      lastFocus = null;
      if(t && t.focus) t.focus({ preventScroll: true });
    };
  });
})();

// The sheet slides down and the scrim fades (chrome.css). motion.js lets a
// finger drag it down and calls closeMobile when it lets go past the line.
function closeMobile(){
  var menu = document.getElementById('mobileMenu');
  if(!menu || !menu.classList.contains('open')) return;
  menu.classList.remove('open');
  document.documentElement.style.overflow = '';
  if(window._sharedMenuFocusBack) window._sharedMenuFocusBack();
}

// ═══ PRICE RANGE SLIDERS ═══
// The slider engine lives in app.js (initSlider). Every page with a slider
// loads app.js; this starts any slider in the page once the DOM is ready.
document.addEventListener('DOMContentLoaded', function(){
  if(typeof initSlider !== 'function') return;
  var wraps = document.querySelectorAll('.ps-wrap[id]');
  wraps.forEach(function(el){
    var id = el.id.replace('ps-','');
    if(id) initSlider(id);
  });
});

// ═══ TOWN PAGE CARD WIRING ═══
// Makes static property cards clickable on standalone town pages (not index.html)
(function(){
  // Only run on town pages (not the main site which has app.js)
  if(document.getElementById('featuredGrid')) return; // main site has this

  document.addEventListener('DOMContentLoaded', function(){
    // If app.js is loaded, it handles card wiring with openProp — skip redirect wiring
    if(typeof openProp === 'function') return;

    var cards = document.querySelectorAll('.f-card');
    if(!cards.length) return;

    cards.forEach(function(card){
      var priceEl = card.querySelector('.f-card-price');
      var addrEl = card.querySelector('.f-card-addr');
      var cityEl = card.querySelector('.f-card-city');
      if(!priceEl || !addrEl) return;

      var price = priceEl.textContent.trim();
      var addr = addrEl.textContent.trim();
      var city = cityEl ? cityEl.textContent.replace(/,\s*NC$/i,'').trim() : '';

      // Make card clickable — navigate to main site and open property
      card.style.cursor = 'pointer';
      card.onclick = function(){
        var base = window.location.pathname.indexOf('/towns/') > -1 ? '../index.html' : '/index.html';
        var returnUrl = window.location.href;
        var url = base + '?prop=' + encodeURIComponent(addr) + '&city=' + encodeURIComponent(city) + '&ref=' + encodeURIComponent(returnUrl);
        window.location.href = url;
      };
    });
  });
})();

// ═══ LEAD JOURNEY TRACKER (shared across all pages) ═══
// Best-effort record of how a visitor arrived and what they viewed, kept in
// sessionStorage so a captured lead can carry its full story to the CRM
// (referrer/channel, landing page, pages, properties). Never throws, never blocks.
// app.js calls window._leadJourney.addProperty(...) on each property view, and
// _pushToFUB attaches window._leadJourney.fields() to every forwarded lead.
(function(){
  var KEY = 'cc_journey';
  function iso(){ try { return new Date().toISOString(); } catch(e){ return ''; } }
  function read(){ try { return JSON.parse(sessionStorage.getItem(KEY)); } catch(e){ return null; } }
  function write(j){ try { sessionStorage.setItem(KEY, JSON.stringify(j)); } catch(e){} }
  function path(){ try { return location.pathname + (location.search || ''); } catch(e){ return ''; } }
  function title(){ try { return (document.title || '').slice(0, 120); } catch(e){ return ''; } }
  function utm(){
    var o = {};
    try {
      var p = new URLSearchParams(location.search || '');
      ['utm_source','utm_medium','utm_campaign','utm_term','utm_content','gclid','fbclid'].forEach(function(k){
        var v = p.get(k); if(v) o[k] = v;
      });
    } catch(e){}
    return o;
  }
  function channel(j){
    if(j.utm && j.utm.utm_source) return j.utm.utm_source + (j.utm.utm_medium ? ' / ' + j.utm.utm_medium : '') + (j.utm.utm_campaign ? ' (' + j.utm.utm_campaign + ')' : '');
    var r = j.referrer || '';
    if(!r) return 'Direct (typed in or bookmarked)';
    if(/google\./i.test(r)) return 'Google search';
    if(/bing\./i.test(r)) return 'Bing search';
    if(/duckduckgo\./i.test(r)) return 'DuckDuckGo search';
    if(/facebook\.|fb\.com|fb\.me|fbclid/i.test(r)) return 'Facebook';
    if(/instagram\./i.test(r)) return 'Instagram';
    if(/youtube\./i.test(r)) return 'YouTube';
    if(/coryhelpsyoumove\.com/i.test(r)) return 'Direct (typed in or bookmarked)';
    return r;
  }
  function summary(j){
    var L = [];
    L.push('Found via: ' + channel(j));
    L.push('Landed on: ' + (j.landing_title || j.landing_page) + '  [' + j.landing_page + ']');
    var props = j.properties || [];
    if(props.length) L.push('Properties viewed (' + props.length + '): ' + props.map(function(p){ return p.address + (p.price ? ' ' + p.price : ''); }).join('; '));
    var pgs = (j.pages || []).map(function(p){ return p.title || p.path; }).filter(function(v, i, a){ return a.indexOf(v) === i; });
    if(pgs.length) L.push('Pages this visit (' + pgs.length + '): ' + pgs.slice(0, 15).join(' -> '));
    return L.join('\n');
  }

  var j = read();
  if(!j){
    var ref = ''; try { ref = document.referrer || ''; } catch(e){}
    j = { landing_page: path(), landing_title: title(), referrer: ref, utm: utm(), started_at: iso(), pages: [], properties: [] };
  }
  var cur = path(), lastPage = j.pages.length ? j.pages[j.pages.length - 1] : null;
  if(!lastPage || lastPage.path !== cur){
    j.pages.push({ path: cur, title: title(), at: iso() });
    if(j.pages.length > 40) j.pages = j.pages.slice(-40);
  }
  write(j);

  window._leadJourney = {
    get: function(){ return read() || j; },
    addProperty: function(address, price, id){
      if(!address) return;
      var c = read() || j;
      if(!c.properties) c.properties = [];
      if(!c.properties.some(function(p){ return p.address === address; })){
        c.properties.push({ address: address, price: price || '', id: id || '', at: iso() });
        if(c.properties.length > 30) c.properties = c.properties.slice(-30);
        write(c);
      }
    },
    summary: function(){ return summary(read() || j); },
    fields: function(){
      var c = read() || j;
      return {
        referrer: c.referrer || '',
        channel: channel(c),
        landing_page: c.landing_page || '',
        utm_source: (c.utm && c.utm.utm_source) || '',
        utm_medium: (c.utm && c.utm.utm_medium) || '',
        utm_campaign: (c.utm && c.utm.utm_campaign) || '',
        pages_viewed: (c.pages || []).map(function(p){ return p.path; }),
        properties_viewed: (c.properties || []).map(function(p){ return { address: p.address, price: p.price, id: p.id }; }),
        journey_summary: summary(c)
      };
    }
  };
})();
