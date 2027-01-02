/* overlays.js: the one source of truth for overlay and chat markup.
 *
 * Every page that loads app.js loads this file right before it, with the same
 * loading mode (both are `defer`), so the markup below is in the DOM before
 * any app.js code runs: index.html, the 8 towns/*.html pages and the 10 root
 * landing pages. Before this file existed, index.html carried the overlays as
 * static markup and app.js injected a second, older copy on the other pages.
 *
 * Structure: one template function per overlay, each returning an HTML string.
 * buildOverlays() concatenates them in the order they used to appear at the
 * end of index.html and injects the result once, at the end of <body>.
 * Restructure an overlay by editing its template; keep the IDs and the classes
 * app.js reads (see the notes above each template).
 *
 * Paths: anything that loads a file uses BASE (the folder this script was
 * served from, so it works from /, /towns/ and the root landing pages) or a
 * root-relative path.
 *
 * Images that app.js fills in later (#propHeroMain, #printThumb) have NO src
 * attribute on purpose. An <img src=""> fires an error event, and app.js has a
 * global capture-phase image error handler that replaces broken images with a
 * "Photos Coming Soon" <div>. That handler now skips images with no src and
 * images marked data-keep (or with those ids), but leaving src out is still
 * the rule: it avoids a wasted request and an error event.
 */
(function () {
  'use strict';

  // A page that still ships its own static overlay markup keeps it.
  if (document.getElementById('propOverlay')) return;

  // Folder this script was loaded from, e.g. "https://coryhelpsyoumove.com/".
  var BASE = (function () {
    var s = document.currentScript && document.currentScript.src;
    return s ? s.replace(/[^/]*$/, '') : '/';
  })();

  // ─────────────────────────────────────────────────────────────────────
  // CHAT WIDGET: #chatPreview (first-visit bubble with [data-preview-chip] chips),
  // #chatTrigger (floating button, bound by app.js, no inline onclick) and
  // #chatPanel (#chatHeader, #chatMessages, honeypot #chatHp, #chatInput, #chatSend).
  // .chat-scrim must stay the panel's next sibling (css/account.css shows it with
  // `.chat-panel.open + .chat-scrim`, phones only).
  // ─────────────────────────────────────────────────────────────────────
  function chatTemplate() {
    return `
<div class="chat-preview" id="chatPreview" role="dialog" aria-label="Message from Cory's assistant">
  <div class="chat-preview-header">
    <div class="chat-preview-hinfo"><div class="chat-av" aria-hidden="true">CC</div><div><div class="chat-hname">Cory's Assistant</div><div class="chat-hstatus">Online now</div></div></div>
    <button class="chat-hbtn" id="chatPreviewClose" type="button" aria-label="Close" title="Close"><svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg></button>
  </div>
  <div class="chat-preview-body">
    <div class="msg assistant"><div class="msg-bubble">Skip the filters. Tell me what you're after and I can dial in your search better than the big real estate sites. Are you looking for a home, land or an investment property, or are you looking to sell?</div></div>
    <div class="quick-actions" id="previewChips">
      <button class="chip" type="button" data-preview-chip>I'm looking to buy</button>
      <button class="chip" type="button" data-preview-chip>I want to sell</button>
      <button class="chip" type="button" data-preview-chip>Tell me about the area</button>
    </div>
  </div>
  <div class="chat-preview-input">
    <div class="chat-input-wrap"><input type="text" class="chat-input" id="chatPreviewInput" placeholder="Type a message" maxlength="500" aria-label="Message" enterkeyhint="send"><button class="chat-send" id="chatPreviewSend" type="button" aria-label="Send"><svg viewBox="0 0 24 24"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg></button></div>
  </div>
</div>
<button class="chat-trigger" id="chatTrigger" type="button" aria-controls="chatPanel">
  <span class="chat-trigger-av" aria-hidden="true">CC</span>
  <span class="chat-trigger-label">
    <span class="chat-trigger-name">Ask Cory</span>
    <span class="chat-trigger-status">Online now</span>
  </span>
  <span class="chat-trigger-dot"></span>
  <svg id="triggerIcon" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12" stroke="currentColor" stroke-width="2" fill="none"/></svg>
  <span class="chat-badge" id="chatBadge" aria-label="1 new message">1</span>
</button>

<div class="chat-panel" id="chatPanel" role="dialog" aria-labelledby="chatTitle">
  <div class="chat-header" id="chatHeader"><div class="chat-hinfo"><div class="chat-av" aria-hidden="true">CC</div><div><div class="chat-hname" id="chatTitle">Cory's Assistant</div><div class="chat-hstatus">Online now</div></div></div><div class="chat-hbtns"><button class="chat-hbtn" type="button" onclick="clearChat()" aria-label="Start a new chat" title="New chat"><svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 013 3L7 19l-4 1 1-4z"/></svg></button><button class="chat-hbtn" type="button" onclick="toggleChat()" aria-label="Close chat" title="Close"><svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg></button></div></div>
  <div class="chat-messages" id="chatMessages" role="log"></div>
  <div class="chat-input-area"><input type="text" class="chat-hp" id="chatHp" tabindex="-1" autocomplete="off" aria-hidden="true"><div class="chat-input-wrap"><textarea class="chat-input" id="chatInput" placeholder="Ask about a home, a town or selling" rows="1" maxlength="500" aria-label="Message" enterkeyhint="send"></textarea><button class="chat-send" id="chatSend" type="button" onclick="sendMessage()" aria-label="Send"><svg viewBox="0 0 24 24"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg></button></div><div class="chat-powered">Powered by AI &middot; Cory Coleman, Keller Williams Great Smokies<br>This site is protected by reCAPTCHA.</div></div>
</div>
<div class="chat-scrim" onclick="toggleChat()" aria-hidden="true"></div>
`;
  }
  // ─────────────────────────────────────────────────────────────────────
  // LISTING VIEW: #propOverlay.lv (css/listing.css). Opened by app.js openProp()
  // with Motion.expandCard (from a listing card) and closed with collapseCard;
  // data-state="open|closed" plus .active (legacy readers) mark it open.
  // - .lv-hero[data-hero] #propHeroZone > #propHeroImg.lv-gallery: one
  //   button.lv-ph per photo (phone: scroll-snap strip; 768px+: mosaic).
  //   #propHeroMain is the first photo (kept, data-keep). Photos open
  //   Motion.zoomPhoto; there is no lightbox markup any more.
  // - .lv-body[data-flight-content] fades in after the flight: the photo
  //   controls (.prop-close, #propHeroCounter, #lvAllPhotos), the header
  //   (#propStatus #propPrice #propAddr #propCity #propListingBroker
  //   #propDemoNotice #propAdminMls, .lv-actions with #propFavBtn/#propFavLabel,
  //   #propShareBtn, #propInfoPrintBtn), the kit fact block (#propStats and
  //   #propTerms with [data-gate] values), the jump bar #propJump,
  //   the sections (#lvOverview ... #lvCost, Cost always last), #propIdxSource,
  //   #propAdminNotes (admin: #propAdminDocs, #propAdminRaw), the aside (.prop-agent with #propShowingBtn, #propAskCory,
  //   #partyNotesWrap, .prop-share with #propPrintBtn, #adminPrintSlot),
  //   #corysSuggestions and the phone bottom bar.
  // - .lv-top wraps the header and facts. Personal notes (#propNotesWrap with
  //   #propNotesTA, the one textarea the print sheet reads) sit in #lvNotesTop
  //   beside them from 1100px; below that app.js moves the same element into
  //   #lvNotesBody after the Overview (_lvNotesPlace).
  // - Values that wait on the HOA fetch carry data-gate="restrictions|hoa|
  //   hoaFee|title|payment"; app.js _lvFillGated() fills them for everyone (a
  //   skeleton holds each one meanwhile). Nothing here needs an account.
  // - Section titles are role="heading" paragraphs, not h3: this markup is
  //   injected on every page and must not add headings to its outline. The one
  //   h2 holds the address and labels the dialog.
  // - propertyPrintTemplate() (B4) stays nested at the end.
  // ─────────────────────────────────────────────────────────────────────
  function propertyTemplate() {
    var SV = function (d, extra) {
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"' + (extra || '') + '>' + d + '</svg>';
    };
    var ICO = {
      back: SV('<path d="M15 5l-7 7 7 7"/>'),
      grow: SV('<path d="M14 4h6v6"/><path d="M20 4l-7 7"/><path d="M10 20H4v-6"/><path d="M4 20l7-7"/>'),
      close: SV('<path d="M6 6l12 12"/><path d="M18 6L6 18"/>'),
      heart: SV('<path d="M20.84 4.61a5.5 5.5 0 00-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 00-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 000-7.78z"/>'),
      share: SV('<path d="M12 3v12"/><path d="M8 7l4-4 4 4"/><path d="M5 12v7a2 2 0 002 2h10a2 2 0 002-2v-7"/>'),
      print: SV('<path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 01-2-2v-5a2 2 0 012-2h16a2 2 0 012 2v5a2 2 0 01-2 2h-2"/><rect x="6" y="14" width="12" height="8"/>'),
      photo: SV('<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/>'),
      chev: SV('<path d="M6 9l6 6 6-6"/>', ' class="accordion-chev"'),
      copy: SV('<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/>'),
      mail: SV('<path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><path d="M22 6l-10 7L2 6"/>'),
      text: SV('<path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/>'),
      phone: SV('<path d="M22 16.92v3a2 2 0 01-2.18 2 19.79 19.79 0 01-8.63-3.07 19.5 19.5 0 01-6-6 19.79 19.79 0 01-3.07-8.67A2 2 0 014.11 2h3a2 2 0 012 1.72c.127.96.361 1.903.7 2.81a2 2 0 01-.45 2.11L8.09 9.91a16 16 0 006 6l1.27-1.27a2 2 0 012.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0122 16.92z"/>'),
      bell: SV('<path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/>'),
      group: SV('<path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/>')
    };
    var sec = function (id, title) {
      return '<p class="lv-sec-title" id="' + id + 'T" role="heading" aria-level="3">' + title + '</p>';
    };
    return `
<div class="prop-overlay lv is-parked" id="propOverlay" role="dialog" aria-modal="true" aria-labelledby="lvTitle" tabindex="-1" data-state="closed" aria-hidden="true" inert>
  <div class="lv-hero" id="propHeroZone" data-hero>
    <div class="lv-gallery" id="propHeroImg" data-n="1">
      <button type="button" class="lv-ph" data-i="0" data-zoom tabindex="-1" aria-label="Open photo 1"><img id="propHeroMain" data-keep alt="" fetchpriority="high" decoding="async"></button>
    </div>
  </div>

  <div class="lv-body" data-flight-content>
    <button type="button" class="icon-btn on-photo press lv-back prop-close" onclick="closeProp()" aria-label="Back">${ICO.back}<span class="lv-back-label" aria-hidden="true">Back</span></button>
    <button type="button" class="press lv-count" id="propHeroCounter" onclick="openLightbox()"></button>
    <button type="button" class="btn btn-sm lv-all" id="lvAllPhotos" onclick="openLightbox(0)" hidden>${ICO.photo}<span id="lvAllLabel">Show all photos</span></button>
    <p class="lv-demo-banner" id="propDemoBanner" hidden>Sample listings shown for demonstration purposes only. These properties are not real.</p>

    <div class="lv-top">
    <header class="lv-head">
      <p class="lv-status" id="propStatus">Active</p>
      <p class="t-price lv-price" id="propPrice"></p>
      <h2 class="lv-title" id="lvTitle"><span id="propAddr"></span><span id="propCity"></span></h2>
      <p class="lv-attrib" id="propListingBroker"></p>
      <p class="badge badge-quiet lv-demo" id="propDemoNotice" hidden>Sample listing with demo data</p>
      <div class="lv-admin-mls" id="propAdminMls" hidden></div>
      <div class="lv-actions">
        <button type="button" class="icon-btn on-photo press lv-act prop-fav-btn" id="propFavBtn" onclick="toggleFavProp()">${ICO.heart}<span class="lv-act-label" id="propFavLabel">Save</span></button>
        <button type="button" class="icon-btn on-photo press lv-act" id="propShareBtn" onclick="propShare(navigator.share?'native':'copy')">${ICO.share}<span class="lv-act-label">Share</span></button>
        <button type="button" class="icon-btn on-photo press lv-act lv-act-print" id="propInfoPrintBtn" onclick="propShare('print')">${ICO.print}<span class="lv-act-label">Print</span></button>
      </div>
    </header>

    <div class="facts is-centered lv-facts" id="propFacts">
      <div class="facts-inner">
        <div class="facts-stats" id="propStats"></div>
        <div class="facts-terms" id="propTerms">
          <div class="fact"><span class="fact-v" data-gate="restrictions"></span><span class="fact-l">Restrictions</span><span class="fact-sub" data-gate-sub="restrictions"></span></div>
          <div class="fact"><span class="fact-v" data-gate="hoa"></span><span class="fact-l">HOA</span><span class="fact-sub" data-gate-sub="hoa"></span></div>
          <div class="fact"><span class="fact-v" data-gate="hoaFee"></span><span class="fact-l">HOA fee</span><span class="fact-sub" data-gate-sub="hoaFee"></span></div>
        </div>
      </div>
    </div>
    <div class="lv-notes-top" id="lvNotesTop">
      <div class="prop-notes-wrap lv-notes" id="propNotesWrap">
        <div class="prop-notes-header"><label class="prop-notes-title" for="propNotesTA">Your notes</label><span class="prop-notes-saved" id="propNotesSaved" role="status"></span></div>
        <textarea class="textarea prop-notes-ta" id="propNotesTA" rows="4" aria-describedby="propNotesHint" placeholder="Add a note for yourself"></textarea>
        <p class="prop-notes-hint" id="propNotesHint">Only you can see these. They print on your property sheet.</p>
      </div>
    </div>
    </div>

    <nav class="jumpbar lv-jump" id="propJump" aria-label="Listing sections">
      <button type="button" class="tab" data-to="lvOverview" aria-current="true">Overview</button>
      <button type="button" class="tab" data-to="lvDetails">Details</button>
      <button type="button" class="tab" data-to="lvLocation">Location</button>
      <button type="button" class="tab" data-to="lvHistory">History</button>
      <button type="button" class="tab" data-to="lvSchools">Schools</button>
      <button type="button" class="tab" data-to="lvCost">Cost</button>
    </nav>

    <div class="lv-grid" id="propContentArea">
      <div class="lv-main">
        <section class="lv-sec" id="lvOverview" aria-labelledby="lvOverviewT">
          ${sec('lvOverview', 'Overview')}
          <p class="lv-lede" id="propTitle" data-gate="title"></p>
          <p class="lv-desc" id="propDesc1"></p>
          <p class="lv-desc" id="propDesc2"></p>
        </section>
        <div class="lv-notes-body" id="lvNotesBody"></div>

        <section class="lv-sec lv-details" id="lvDetails" aria-labelledby="lvDetailsT">
          ${sec('lvDetails', 'Details')}
          <!-- app.js _lvDetails fills it: .lv-dcol columns of .lv-dgroup
               groups, each a heading over a <dl> of kit .kv rows. -->
          <div class="lv-kv" id="propFeatures"></div>
          <p class="lv-note">From the listing agent's MLS entry. Verify anything that matters to you.</p>
        </section>

        <section class="lv-sec" id="lvLocation" aria-labelledby="lvLocationT">
          ${sec('lvLocation', 'Location')}
          <div class="lv-map" id="propMapContainer"></div>
          <!-- Skyline and sun (sunview.js, app.js _lvSkyWatch). Stays hidden
               unless the MLS entry lists a mountain or long range view and the
               land is open to far ridges. -->
          <div class="lv-sky" id="lvSky" hidden>
            <p class="lv-sub">Skyline and sun</p>
            <div class="lv-sky-view">
              <div class="lv-sky-look" tabindex="0" role="group" aria-label="Skyline. Drag, or use the left and right arrow keys, to look around"><canvas role="img"></canvas></div>
              <p class="lv-sky-elev" hidden></p>
              <p class="lv-sky-hint" aria-hidden="true">Drag to look around</p>
              <button type="button" class="icon-btn on-photo press lv-sky-turn" data-sky="-1" aria-label="Turn left">${ICO.back}</button>
              <button type="button" class="icon-btn on-photo press lv-sky-turn is-next" data-sky="1" aria-label="Turn right">${ICO.back}</button>
              <button type="button" class="icon-btn on-photo press lv-sky-grip" data-sky-big aria-expanded="false" aria-label="Open the large view">${ICO.grow}${ICO.close}</button>
            </div>
            <div class="lv-sky-ctl">
              <div class="seg" role="group" aria-label="Season">
                <button type="button" class="seg-item" data-season="winter" aria-pressed="false">Winter</button>
                <button type="button" class="seg-item" data-season="spring" aria-pressed="true">Spring, fall</button>
                <button type="button" class="seg-item" data-season="summer" aria-pressed="false">Summer</button>
              </div>
              <label class="lv-sky-time"><span>Time <output></output></span><input type="range" min="300" max="1275" step="5" aria-label="Time of day"></label>
            </div>
            <p class="lv-desc lv-sky-say" aria-live="polite"></p>
            <p class="lv-note" id="lvSkyNote"></p>
          </div>
          <!-- The listing's MLS directions (app.js _lvDirections), only when
               the MLS gave them and the seller shows the address. -->
          <div class="lv-dir" id="lvDirections" hidden>
            <p class="lv-sub">Directions</p>
            <p class="lv-desc" id="lvDirectionsText"></p>
          </div>
          <div class="gated-wrap" id="gatedDistances">
            <div class="gated-content">
              <p class="lv-sub">Drive times</p>
              <div class="prop-distances" id="propDistances"></div>
            </div>
          </div>
        </section>

        <section class="lv-sec" id="lvHistory" aria-labelledby="lvHistoryT">
          ${sec('lvHistory', 'History')}
          <div class="prop-history" id="propHistory">
            <details class="accordion lv-hist" id="propPriceHistorySection" open>
              <summary>Price history${ICO.chev}</summary>
              <div class="accordion-body">
                <div class="table-wrap" id="propPriceHistoryTable"><table class="table">
                  <thead><tr><th scope="col">Date</th><th scope="col">Event</th><th scope="col" class="num">Price</th><th scope="col" class="num">Change</th><th scope="col">Source</th></tr></thead>
                  <tbody id="propPriceHistoryBody"></tbody>
                </table></div>
                <p class="prop-history-empty" id="propPriceHistoryEmpty" hidden>No price changes on record for this listing.</p>
              </div>
            </details>
            <details class="accordion lv-hist" id="propTaxHistorySection">
              <summary>Tax and assessment history${ICO.chev}</summary>
              <div class="accordion-body">
                <div class="table-wrap" id="propTaxHistoryTable"><table class="table">
                  <thead><tr><th scope="col">Year</th><th scope="col" class="num">Property tax</th><th scope="col" class="num">Assessment</th><th scope="col" class="num">Change</th></tr></thead>
                  <tbody id="propTaxHistoryBody"></tbody>
                </table></div>
                <p class="prop-history-empty" id="propTaxHistoryEmpty" hidden>No tax records on file yet. The county record has the current bill.</p>
              </div>
            </details>
          </div>
        </section>

        <section class="lv-sec" id="lvSchools" aria-labelledby="lvSchoolsT">
          ${sec('lvSchools', 'Neighborhood and schools')}
          <div class="gated-wrap" id="gatedNeighborhood">
            <div class="gated-content"><div class="neighborhood-dive" id="neighborhoodDive"></div></div>
          </div>
        </section>

        <section class="lv-sec" id="lvCost" aria-labelledby="lvCostT">
          ${sec('lvCost', 'Monthly cost')}
          <div class="gated-wrap" id="gatedCalc">
            <div class="gated-content prop-calc">
              <div class="lv-cost-total"><span class="lv-cost-amt" id="calcMonthly"></span><span class="lv-cost-per">per month</span></div>
              <p class="lv-cost-basis" id="calcBasis"></p>
              <div class="lv-cost-rows">
                <div class="kv"><span>Principal and interest</span><span id="calcPI"></span></div>
                <div class="kv" id="calcHoaRow" hidden><span>HOA dues (monthly share)</span><span id="calcHoa"></span></div>
                <div class="kv"><span>Purchase price</span><span id="calcPrice"></span></div>
                <div class="kv"><span>Down payment</span><span id="calcDown"></span></div>
                <div class="kv"><span>Loan amount</span><span id="calcLoan"></span></div>
              </div>
              <div class="lv-cost-ctl"><span class="lv-cost-ctl-label" id="calcDownLbl">Down payment</span>
                <div class="seg" style="--seg-n: 3" role="group" aria-labelledby="calcDownLbl" id="calcDownSeg">
                  <button type="button" class="seg-item" data-down="0.1" aria-pressed="false">10%</button>
                  <button type="button" class="seg-item" data-down="0.2" aria-pressed="true">20%</button>
                  <button type="button" class="seg-item" data-down="0.3" aria-pressed="false">30%</button>
                </div>
              </div>
              <div class="lv-cost-ctl"><span class="lv-cost-ctl-label" id="calcTermLbl">Loan term</span>
                <div class="seg" style="--seg-n: 2" role="group" aria-labelledby="calcTermLbl" id="calcTermSeg">
                  <button type="button" class="seg-item" data-term="30" aria-pressed="true">30 yr</button>
                  <button type="button" class="seg-item" data-term="15" aria-pressed="false">15 yr</button>
                </div>
              </div>
              <p class="lv-note">Sample rate 6.75%. Taxes and insurance are not included. Your lender sets the real numbers.</p>
            </div>
          </div>
        </section>

        <p class="lv-legal" id="propIdxSource"></p>

        <div class="prop-admin-notes" id="propAdminNotes" hidden>
          <p class="prop-section-label">Agent notes <span class="admin-badge">Admin only</span></p>
          <!-- Canopy MLS documents (BO data), admins only: app.js _lvDocs fills
               #propAdminDocsList from the mls-documents edge function. -->
          <div class="admin-section open lv-docs" id="propAdminDocs" hidden>
            <button type="button" class="admin-section-header" aria-expanded="true" aria-controls="propAdminDocsBody" onclick="var s=this.parentElement;s.classList.toggle('open');this.setAttribute('aria-expanded',s.classList.contains('open'))"><span>Documents</span><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg></button>
            <div class="admin-section-body" id="propAdminDocsBody">
              <p class="lv-docs-status" id="propAdminDocsStatus" role="status"></p>
              <div class="rows lv-docs-list" id="propAdminDocsList" hidden></div>
              <p class="lv-docs-note" id="propAdminDocsNote" hidden></p>
            </div>
          </div>
          <div id="propAdminRaw"></div>
          <div class="prop-admin-field" id="propPrivateRemarks"></div>
          <div class="prop-admin-field" id="propShowingInstructions"></div>
          <div class="prop-admin-field" id="propDirections"></div>
          <div class="prop-admin-field" id="propBuyerAgent"></div>
          <div class="prop-admin-field" id="propListAgentContact"></div>
        </div>
      </div>

      <aside class="prop-sidebar lv-aside" aria-label="Tour, questions and sharing">
        <div class="lv-card prop-agent">
          <div class="lv-aside-price">
            <p class="lv-aside-amt" id="lvAsidePrice"></p>
            <div class="lv-aside-est"><span class="gate-value" id="lvAsideEst" data-gate="payment"></span><button type="button" class="btn btn-ghost btn-sm" data-to="lvCost">Adjust</button></div>
          </div>
          <button type="button" class="btn btn-primary btn-block lv-agent-tour prop-showing-btn" id="propShowingBtn" onclick="openShowingRequest()">Tour with Cory</button>
          <div class="lv-agent">
            <img class="lv-agent-av" data-src="${BASE}images/about-cory.webp" alt="Cory Coleman" width="48" height="48" loading="lazy" decoding="async">
            <div><p class="lv-agent-name">Cory Coleman</p><p class="lv-agent-org">Keller Williams Great Smokies</p></div>
          </div>
          <div class="lv-agent-links">
            <a href="tel:8285066413" class="btn btn-secondary btn-sm">${ICO.phone}<span>Call</span></a>
            <a href="sms:8285066413" class="btn btn-secondary btn-sm">${ICO.text}<span>Text</span></a>
            <a href="mailto:coryhelpsyoumove@gmail.com" class="btn btn-secondary btn-sm">${ICO.mail}<span>Email</span></a>
          </div>
          <a href="tel:8285066413" class="lv-agent-phone">(828) 506-6413</a>
          <div class="lv-agent-more">
            <button type="button" class="btn btn-ghost btn-sm prop-pricedrop-btn" id="propPriceDropBtn" onclick="subscribePriceDrop()">${ICO.bell} Get price drop alerts</button>
            <button type="button" class="btn btn-ghost btn-sm prop-partyshare-btn" id="propPartyShareBtn" onclick="quickPartyShare()" style="display:none">${ICO.group} Share with Search Party</button>
          </div>
        </div>

        <div class="lv-card prop-ask-cory" id="propAskCory" style="display:none">
          <p class="lv-card-title">Ask a question</p>
          <div id="propQuestionsList"></div>
          <label class="sr-only" for="propQuestionTA">Your question about this home</label>
          <textarea class="textarea prop-notes-ta" id="propQuestionTA" rows="3" placeholder="What would you like to know about this home?"></textarea>
          <div class="lv-ask-row"><span class="lv-card-hint">Goes straight to Cory</span><button type="button" class="btn btn-primary btn-sm prop-ask-send" onclick="submitPropertyQuestion()">Send</button></div>
        </div>
        <div class="lv-card" id="lvAskGuest">
          <p class="lv-card-title">Ask a question</p>
          <p class="lv-card-hint">Cory answers questions about this home, the area and the process.</p>
          <div class="lv-ask-row"><span></span><button type="button" class="btn btn-secondary btn-sm" onclick="_lvAsk()">Ask Cory</button></div>
        </div>

        <!-- Search Party notes (signed in, party active; app.js fills it). The
             personal notes box (#propNotesWrap) lives in the header. -->
        <div class="lv-card prop-notes-wrap" id="partyNotesWrap" hidden></div>

        <!-- Share: Copy link | Email | Text, Print on its own row, then (admins,
             app.js) Agent copy | Client copy and Share to Social in
             #adminPrintSlot. One 8px rhythm (css/listing.css .lv-share). -->
        <div class="lv-card lv-share-card">
          <p class="lv-card-title">Share this home</p>
          <div class="lv-share prop-share">
            <button type="button" class="btn btn-secondary btn-sm prop-share-btn" onclick="propShare('copy')">${ICO.copy}<span>Copy link</span></button>
            <button type="button" class="btn btn-secondary btn-sm prop-share-btn" onclick="propShare('email')">${ICO.mail}<span>Email</span></button>
            <button type="button" class="btn btn-secondary btn-sm prop-share-btn prop-sms-share" onclick="propShare('sms')">${ICO.text}<span>Text</span></button>
            <button type="button" class="btn btn-secondary btn-sm prop-share-btn gated-print-btn lv-share-wide" id="propPrintBtn" onclick="propShare('print')">${ICO.print}<span>Print</span></button>
          </div>
          <div class="lv-share-admin" id="adminPrintSlot"></div>
        </div>
      </aside>
    </div>

    <section class="lv-similar corys-suggestions" id="corysSuggestions" aria-labelledby="lvSimilarT" hidden>
      ${sec('lvSimilar', 'Similar homes')}
      <p class="lv-sec-sub" id="corysSuggestionsReason"></p>
      <div class="lv-similar-grid" id="corysSuggestionsGrid"></div>
    </section>

    <div class="lv-bar">
      <button type="button" class="btn btn-secondary" onclick="_lvAsk()">Ask Cory</button>
      <button type="button" class="btn btn-primary" onclick="openShowingRequest()">Tour with Cory</button>
    </div>
  </div>

${propertyPrintTemplate()}
</div>
`;
  }
  // ─────────────────────────────────────────────────────────────────────
  // PROPERTY PRINT SHEET: #printPage (client copy and agent copy). Hidden on
  // screen (css/print.css). app.js _printPropertySheet() fills it from the
  // listing object and hoaFacts(listing), moves it to be a direct child of
  // <body> and prints. No h1/h2/h3 here: this markup is injected on every page
  // and must not add headings to the page outline.
  // One letter page: app.js _pFit() measures the filled sheet and trims the
  // optional content (see the comment there) before it prints.
  // Layout (css/print.css 5a): header; hero (photo, title, attribution);
  // the at-a-glance band (#printStats, #printFacts) on the page's six
  // columns; the agent box (agent copy); a main column (description,
  // features, questions) beside a sidebar (listing facts, notes, showing
  // lines, QR to the listing online); the compliance footer.
  // Images: no src in the markup (see the note at the top of this file); the
  // headshot's data-src is copied to src only when a sheet is printed, so
  // visitors who never print never download it.
  // Hooks: #printPage, .print-page-footer, #printThumb, #printStats,
  // #printFacts, #printPriceNote, #printFeatSec/#printFeatures (fields carry
  // data-feat), #printFactsSec/#printDetails (rows carry data-fact),
  // #printRestrSec (#printRestrList, #printRestrNote, #printRestrMin),
  // #printSiteSec/#printSite (fields carry data-site), #printDirSec/#printDir,
  // #printAgentSection, #printLinesSec, #printQr/#printQrCode,
  // .pp-head-photo img.
  // ─────────────────────────────────────────────────────────────────────
  function ehoMark() {
    return `<svg class="pp-eho-logo" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M12 3L2 12h3v9h14v-9h3L12 3zm0 2.84L19 12h-2v7H7v-7H5l7-6.16z" fill="currentColor"/><rect x="9" y="14" width="6" height="1.5" fill="currentColor"/><rect x="9" y="17" width="6" height="1.5" fill="currentColor"/></svg>`;
  }
  // Shared by both sheets (no IDs inside): headshot, name and brokerage on the
  // left, phone, email and site on the right. It is the only contact block.
  function printBrandTemplate() {
    return `
    <div class="pp-head">
      <div class="pp-brand">
        <span class="pp-head-photo"><img data-src="${BASE}images/about-cory.webp" alt="Cory Coleman" width="43" height="43" hidden></span>
        <div class="pp-brand-text">
          <div class="pp-brand-name">Cory Coleman</div>
          <div class="pp-brand-firm">Keller Williams Great Smokies</div>
        </div>
      </div>
      <div class="pp-brand-contact">
        <div>(828) 506-6413</div>
        <div>coryhelpsyoumove@gmail.com</div>
        <div>coryhelpsyoumove.com</div>
      </div>
    </div>`;
  }
  function printComplianceTemplate() {
    return `
      <div class="pp-eho">
        ${ehoMark()}
        <p><strong>Equal Housing Opportunity.</strong> Cory Coleman and Keller Williams Great Smokies fully support the principles of the Fair Housing Act. We do not discriminate on the basis of race, color, religion, national origin, sex, disability, or familial status.</p>
      </div>
      <p class="pp-nap">Cory Coleman, Keller Williams Great Smokies, 96 W Sylva Shopping Area, Sylva, NC 28779, (828) 506-6413, coryhelpsyoumove.com</p>`;
  }
  function propertyPrintTemplate() {
    return `
  <!-- Print-only property sheet (hidden on screen) -->
  <div class="print-page" id="printPage" aria-hidden="true">
    ${printBrandTemplate()}
    <div class="pp-agent-mark" id="printAgentMark" hidden>Agent copy, not for distribution</div>

    <!-- Hero: first photo on columns 1 and 2, the title beside it. With no
         photo the title takes the full width. #printBroker is the IDX
         attribution and the only place the MLS number prints. -->
    <div class="pp-hero">
      <img class="pp-thumb" id="printThumb" alt="" width="230" height="153" hidden>
      <div class="pp-title">
        <div class="pp-eyebrow" id="printEyebrow"></div>
        <div class="pp-price" id="printPrice"></div>
        <div class="pp-price-note" id="printPriceNote" hidden></div>
        <div class="pp-addr" id="printAddr"></div>
        <div class="pp-city" id="printCity"></div>
        <p class="pp-attrib" id="printBroker"></p>
      </div>
    </div>

    <!-- At a glance: big numbers, then Restrictions, HOA, HOA fee (hoaFacts)
         and the rest of row 2, on the same six columns. -->
    <div class="pp-band">
      <div class="pp-band-row pp-band-1" id="printStats"></div>
      <div class="pp-band-row pp-band-2" id="printFacts"></div>
    </div>

    <div class="pp-agent" id="printAgentSection" hidden>
      <div class="pp-label">Agent copy, not for distribution</div>
      <div class="pp-agent-grid" id="printAgentGrid"></div>
    </div>

    <div class="pp-body">
      <div class="pp-main">
        <div class="pp-sec" id="printOverview" hidden>
          <div class="pp-label" id="printDescTitle">About this home</div>
          <p class="pp-desc" id="printDesc"></p>
        </div>
        <!-- Restrictions on record (app.js, l.mlsExtra): the plain-word list,
             the listing agent's note, the minimum home size; only when the
             MLS gave one of them. Land puts it first in the column
             (#printPage.is-land, css/print.css). -->
        <div class="pp-sec" id="printRestrSec" hidden>
          <div class="pp-label">Restrictions on record</div>
          <p class="pp-restr-list" id="printRestrList" hidden></p>
          <p class="pp-restr-note" id="printRestrNote" hidden></p>
          <p class="pp-restr-min" id="printRestrMin" hidden></p>
        </div>
        <!-- MLS features (heating, roof...): only fields with a value. -->
        <div class="pp-sec" id="printFeatSec" hidden>
          <div class="pp-label">Features</div>
          <div class="pp-feat" id="printFeatures"></div>
        </div>
        <!-- Site and access (roads, elevation, terrain...): fields carry
             data-site. After Features on a home, after About on land. -->
        <div class="pp-sec" id="printSiteSec" hidden>
          <div class="pp-label">Site and access</div>
          <div class="pp-feat" id="printSite"></div>
        </div>
        <div class="pp-sec" id="printQA" hidden>
          <div class="pp-label">Your questions</div>
          <div class="pp-qa" id="printQAList"></div>
        </div>
      </div>

      <div class="pp-side">
        <!-- Only facts printed nowhere else on the sheet. -->
        <div class="pp-sec" id="printFactsSec" hidden>
          <div class="pp-label">Listing facts</div>
          <div class="pp-kv" id="printDetails"></div>
        </div>
        <!-- Features with no room under the description move here (app.js
             _pFit), least useful first, rather than being left off. -->
        <div class="pp-sec" id="printFeatSide" hidden>
          <div class="pp-label" id="printFeatSideTitle">More features</div>
          <div class="pp-feat is-side" id="printFeaturesSide"></div>
        </div>
        <!-- The MLS directions, only when the seller shows the address
             (listing_more_facts leaves them out otherwise). -->
        <div class="pp-sec" id="printDirSec" hidden>
          <div class="pp-label">Directions</div>
          <p class="pp-dir" id="printDir"></p>
        </div>
        <div class="pp-sec print-notes-section" id="printNotesSec" hidden>
          <div class="pp-label print-notes-title" id="printNotesTitle">Your notes</div>
          <div class="pp-notes" id="printYourNotes"></div>
        </div>
        <!-- Two ruled lines, always printed, never more (Cory: one line's
             worth of writing room is enough). -->
        <div class="pp-sec pp-lines-sec" id="printLinesSec">
          <div class="pp-label">Notes from the showing</div>
          <div class="pp-lines" aria-hidden="true"><div class="pp-line"></div><div class="pp-line"></div></div>
        </div>
        <!-- QR to the listing online (app.js _pQrFill, qr.js); left out when
             qr.js could not load. -->
        <div class="pp-qr" id="printQr" hidden>
          <div class="pp-qr-code" id="printQrCode"></div>
          <div class="pp-qr-text">
            <p>Scan for every photo, the map and price updates</p>
            <p class="pp-qr-url">coryhelpsyoumove.com</p>
          </div>
        </div>
      </div>
    </div>

    <div class="print-page-footer pp-foot">
      <div class="pp-foot-legal">
        <p class="pp-idx" id="printIdx"></p>
        <p class="pp-printed" id="printDate"></p>
      </div>
      ${printComplianceTemplate()}
    </div>
  </div>
`;
  }
  // ─────────────────────────────────────────────────────────────────────
  // PHOTO VIEWER: none here. Listing photos open in the kit viewer
  // (Motion.zoomPhoto builds its own .mv markup on first use); app.js
  // openLightbox() pushes the #photos history entry so Back closes it.
  // ─────────────────────────────────────────────────────────────────────
  function lightboxTemplate() {
    return '';
  }
  // ─────────────────────────────────────────────────────────────────────
  // ACCOUNT SHEET: #acctModal is a Motion.sheet (bottom sheet on phones, centred
  // modal at 768px and up); #acctScrim is its scrim, shared with the tour and
  // tool sheets. #acctModalInner (the scrolling body) holds one view per step:
  // #acctLoginView, #acctFormView (sign up), #acctCompleteView (name + optional
  // phone), #acctSuccessView, #acctPhoneView (phone ask after an OAuth sign-up;
  // app.js writes #acctPhoneName), #acctDashView (signed-in dashboard). app.js
  // switches views with style.display; .acct-view fades in when shown.
  // ─────────────────────────────────────────────────────────────────────
  // Google + Facebook sign-in buttons, shared by the sign-in and sign-up views.
  // showAcctSignup() only adds its own copy when .acct-oauth-btns is missing.
  function oauthButtonsTemplate() {
    return `<div class="acct-oauth-btns">
        <button class="acct-oauth-btn acct-oauth-google" onclick="signInWithGoogle()"><svg viewBox="0 0 24 24" width="18" height="18"><path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 01-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z" fill="#4285F4"/><path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/><path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05"/><path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/></svg> Continue with Google</button>
        <button class="acct-oauth-btn acct-oauth-facebook" onclick="signInWithFacebook()"><svg viewBox="0 0 24 24" width="18" height="18" fill="#1877F2"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg> Continue with Facebook</button>
      </div>`;
  }

  function accountTemplate() {
    return `
<div class="sheet-scrim acct-scrim" id="acctScrim"></div>
<div class="sheet acct-sheet" id="acctModal" role="dialog" aria-modal="true" aria-label="Your account" data-state="closed" aria-hidden="true" inert>
  <div class="sheet-handle" aria-hidden="true"></div>
  <button class="icon-btn acct-modal-close" type="button" onclick="closeAcctModal()" aria-label="Close"><svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg></button>
  <div class="sheet-body acct-modal" id="acctModalInner">
    <!-- SIGN IN VIEW (default: sign in first, like mobile) -->
    <div class="acct-view" id="acctLoginView">
      <h2 class="acct-title">Sign in</h2>
      <p class="acct-modal-sub">See your saved homes and saved searches on any device.</p>
      ${oauthButtonsTemplate()}
      <div class="acct-or">or use your email</div>
      <div class="acct-error" id="acctLoginError" role="alert" style="display:none"></div>
      <label class="field acct-field">
        <span class="field-label">Email</span>
        <input class="input" type="email" id="acctLoginEmail" data-focus placeholder="you@example.com" autocomplete="email" autocapitalize="none" spellcheck="false" inputmode="email" required>
      </label>
      <label class="field acct-field">
        <span class="field-label">Password</span>
        <input class="input" type="password" id="acctLoginPass" placeholder="Your password" autocomplete="current-password" enterkeyhint="go" required>
      </label>
      <button class="btn btn-primary btn-lg btn-block acct-submit" type="button" onclick="loginAcct()">Sign in</button>
      <div class="form-privacy"><svg viewBox="0 0 24 24" stroke-width="2" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg><span>Your information is never sold or rented. I use it only to help with your real estate needs. <a href="/privacy/">Privacy Policy</a>.</span></div>
      <div class="acct-alt">New here? <button class="acct-create-btn" type="button" onclick="showAcctSignup()">Create an account</button></div>
    </div>
    <!-- SIGN UP VIEW (where saving a home starts: openAcctModal('save') and the
         other reasons in app.js _ACCT_WHY retitle it; Google first) -->
    <div class="acct-view" id="acctFormView" style="display:none">
      <span class="acct-modal-badge">Free account</span>
      <h2 class="acct-title">Create an account</h2>
      <p class="acct-modal-sub">Save homes you love. An account lets us remember your saves.</p>
      ${oauthButtonsTemplate()}
      <div class="acct-or">or create an account with email</div>
      <div class="acct-error" id="acctSignupError" role="alert" style="display:none"></div>
      <label class="field acct-field">
        <span class="field-label">Email</span>
        <input class="input" type="email" id="acctEmail" data-focus placeholder="you@example.com" autocomplete="email" autocapitalize="none" spellcheck="false" inputmode="email" required>
      </label>
      <label class="field acct-field">
        <span class="field-label">Password</span>
        <input class="input" type="password" id="acctPass" placeholder="Create a password" autocomplete="new-password" enterkeyhint="next" required minlength="6">
        <span class="field-hint acct-pass-note">At least 6 characters</span>
      </label>
      <button class="btn btn-primary btn-lg btn-block acct-submit" type="button" onclick="submitAcct()">Continue</button>
      <div class="acct-alt">Already have an account? <button class="acct-login-link" type="button" onclick="showAcctLogin()">Sign in</button></div>
    </div>
    <!-- FINISH ACCOUNT VIEW: step 2, name (after sign up or a smart sign in) -->
    <div class="acct-view" id="acctCompleteView" style="display:none">
      <span class="acct-modal-badge">Almost there</span>
      <h2 class="acct-title">Finish your account</h2>
      <p class="acct-modal-sub">Add your name and you are all set.</p>
      <div class="acct-complete-email" id="acctCompleteEmail"></div>
      <div class="acct-error" id="acctCompleteError" role="alert" style="display:none"></div>
      <div class="acct-field-row">
        <label class="field acct-field">
          <span class="field-label">First name</span>
          <input class="input" type="text" id="acctCompleteFirst" data-focus placeholder="First name" autocomplete="given-name" required>
        </label>
        <label class="field acct-field">
          <span class="field-label">Last name <span class="acct-optional">(optional)</span></span>
          <input class="input" type="text" id="acctCompleteLast" placeholder="Last name" autocomplete="family-name">
        </label>
      </div>
      <label class="field acct-field">
        <span class="field-label">Phone <span class="acct-optional">(optional)</span></span>
        <input class="input" type="tel" id="acctCompletePhone" placeholder="(828) 555-1234" autocomplete="tel" inputmode="tel">
      </label>
      <button class="btn btn-primary btn-lg btn-block acct-submit" type="button" onclick="completeAcctSetup()">Finish</button>
      <div class="form-privacy"><svg viewBox="0 0 24 24" stroke-width="2" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg><span>Your information is never sold or rented. I use it only to help with your real estate needs. <a href="/privacy/">Privacy Policy</a>.</span></div>
    </div>
    <!-- SUCCESS VIEW -->
    <div class="acct-view" id="acctSuccessView" style="display:none">
      <div class="acct-success" role="status">
        <svg class="acct-success-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><path d="M22 4L12 14.01l-3-3"/></svg>
        <h2 class="acct-title">Welcome!</h2>
        <p>You are signed in. The homes you save stay with your account.</p>
      </div>
    </div>
    <!-- OAUTH PHONE VIEW: optional phone ask after a Google/Facebook sign-up (showAcctPhoneView) -->
    <div class="acct-view" id="acctPhoneView" style="display:none">
      <div class="acct-success">
        <svg class="acct-success-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><path d="M22 4L12 14.01l-3-3"/></svg>
        <h2 class="acct-title">Welcome, <span id="acctPhoneName"></span>!</h2>
        <p>Your account is ready. Want to add your number so Cory can reach out directly?</p>
      </div>
      <label class="field acct-field">
        <span class="field-label">Phone <span class="acct-optional">(optional)</span></span>
        <input class="input" type="tel" id="acctPhoneInput" placeholder="(828) 555-1234" autocomplete="tel" inputmode="tel">
      </label>
      <button class="btn btn-primary btn-lg btn-block acct-submit" type="button" onclick="saveOAuthPhone()">Save</button>
      <button class="btn btn-ghost acct-skip-btn" type="button" onclick="skipOAuthPhone()">Skip</button>
    </div>
    <!-- SIGNED-IN DASHBOARD: glance rows first, history one level in (accordions) -->
    <div class="acct-view acct-dash" id="acctDashView" style="display:none">
      <div class="acct-dash-head">
        <div class="acct-avatar" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2"/><circle cx="12" cy="7" r="4"/></svg></div>
        <div class="acct-dash-id"><h2 class="acct-title" id="acctDashName">My Account</h2><p class="acct-dash-email" id="acctDashEmail"></p></div>
      </div>
      <section class="acct-sec" aria-labelledby="acctSecSaved">
        <h3 class="acct-sec-title" id="acctSecSaved">Saved homes</h3>
        <div class="rows">
          <button class="row acct-row" id="acctCompareBtn" type="button" onclick="closeAcctModal();openCompare()"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.84 4.61a5.5 5.5 0 00-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 00-7.78 7.78L12 21.23l8.84-8.84a5.5 5.5 0 000-7.78z"/></svg><span class="row-label">Compare saved homes</span><span class="row-meta" id="acctFavCount"></span><svg class="row-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg></button>
        </div>
      </section>
      <section class="acct-sec" aria-labelledby="acctSecSearches">
        <h3 class="acct-sec-title" id="acctSecSearches">Saved searches</h3>
        <div class="acct-list" id="acctSavedSearches"></div>
      </section>
      <section class="acct-sec party-dash-section" id="partyDashSection" aria-labelledby="acctSecParty">
        <h3 class="acct-sec-title" id="acctSecParty">Search Party</h3>
        <div class="acct-fill" id="partyDashContent"></div>
      </section>
      <section class="acct-sec" aria-labelledby="acctSecTools">
        <h3 class="acct-sec-title" id="acctSecTools">Tools</h3>
        <div class="rows acct-dash-tools">
          <button class="row acct-row acct-tool-btn" type="button" onclick="closeAcctModal();openAfford()"><svg viewBox="0 0 24 24" aria-hidden="true"><line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6"/></svg><span class="row-label">What can I afford?</span><svg class="row-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg></button>
          <button class="row acct-row acct-tool-btn" type="button" onclick="closeAcctModal();openCol()"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 20V10M12 20V4M6 20v-6"/></svg><span class="row-label">Cost of living</span><svg class="row-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg></button>
          <button class="row acct-row acct-tool-btn" type="button" onclick="closeAcctModal();openQA()"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 015.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg><span class="row-label">Local questions, answered</span><svg class="row-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg></button>
        </div>
      </section>
      <details class="accordion acct-acc">
        <summary>Recently viewed<svg class="accordion-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></summary>
        <div class="accordion-body acct-fill" id="acctViewingHistory"><p class="acct-empty">No homes viewed yet</p></div>
      </details>
      <details class="accordion acct-acc">
        <summary>Cory's suggestions<svg class="accordion-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></summary>
        <div class="accordion-body acct-fill" id="acctSuggestionsPreview"><p class="acct-empty">Save at least 2 homes to see suggestions picked for you.</p></div>
      </details>
      <details class="accordion acct-acc">
        <summary>Your activity<svg class="accordion-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></summary>
        <div class="accordion-body acct-fill" id="acctTimeline"><p class="acct-empty">No activity yet</p></div>
      </details>
      <div class="acct-admin" id="acctAdminBtn" style="display:none">
        <button class="btn btn-gold btn-block" type="button" onclick="closeAcctModal();openAdmin()">Open admin dashboard</button>
      </div>
      <button class="btn btn-secondary btn-block acct-signout" type="button" onclick="signOutAcct()">Sign out</button>
    </div>
  </div>
</div>
`;
  }

  // ─────────────────────────────────────────────────────────────────────
  // TOUR REQUEST SHEET: #showingSheet, opened by openShowingRequest() from
  // "Tour with Cory" (listing bottom bar / aside, #propShowingBtn). app.js
  // fills #showingHome, #showDays, #showTimes and #showPicks, reads the picked
  // slots on submit (#showSubmitBtn) and swaps #showingForm for #showingSent.
  // Shares #acctScrim with the account sheet. No free-text notes field: the
  // old form's #showMessage was never saved (showing_requests has no column).
  // #showGuest (#showName, #showPhone) is shown only to signed-out visitors:
  // their request goes to public.leads + fub-push instead of showing_requests.
  // ─────────────────────────────────────────────────────────────────────
  function showingTemplate() {
    return `
<div class="sheet tour-sheet" id="showingSheet" role="dialog" aria-modal="true" aria-labelledby="showingTitle" data-state="closed" aria-hidden="true" inert>
  <div class="sheet-handle" aria-hidden="true"></div>
  <div class="sheet-head">
    <h2 class="sheet-title" id="showingTitle">Tour with Cory</h2>
    <button class="icon-btn" type="button" data-close aria-label="Close"><svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg></button>
  </div>
  <div class="sheet-body" id="showingForm">
    <div class="tour-home" id="showingHome"></div>
    <p class="tour-sub">Pick 2 or 3 times that work for you and I'll confirm one that works for both of us.</p>
    <div class="tour-label" id="showDaysLabel">Day</div>
    <div class="tour-days" id="showDays" role="group" aria-labelledby="showDaysLabel"></div>
    <div class="tour-label" id="showTimesLabel">Time</div>
    <div class="tour-times" id="showTimes" role="group" aria-labelledby="showTimesLabel"></div>
    <div class="tour-label">Your picks <span id="showPickCount">0 of 3</span></div>
    <div class="tour-picks" id="showPicks" aria-live="polite"></div>
    <div class="tour-guest" id="showGuest" hidden>
      <div class="tour-guest-fields">
        <div class="field">
          <label class="field-label" for="showName">Your name</label>
          <input class="input" id="showName" type="text" autocomplete="name" autocapitalize="words" enterkeyhint="next" maxlength="80" aria-required="true" aria-describedby="showNameErr">
          <p class="field-error" id="showNameErr"></p>
        </div>
        <div class="field">
          <label class="field-label" for="showPhone">Phone</label>
          <input class="input" id="showPhone" type="tel" autocomplete="tel" inputmode="tel" enterkeyhint="send" maxlength="20" aria-required="true" aria-describedby="showPhoneErr showGuestNote">
          <p class="field-error" id="showPhoneErr"></p>
        </div>
      </div>
      <p class="field-hint tour-guest-note" id="showGuestNote">Cory will call or text to confirm.</p>
    </div>
    <p class="field-error tour-error" id="showError" role="alert"></p>
  </div>
  <div class="sheet-foot tour-foot" id="showingFoot">
    <button class="btn btn-primary btn-lg btn-block" id="showSubmitBtn" type="button" onclick="submitShowingRequest()">Request tour</button>
    <div class="tour-foot-note">Free, no obligation.</div>
  </div>
  <div class="sheet-body" id="showingSent" hidden>
    <div class="tour-sent" role="status">
      <svg class="acct-success-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><path d="M22 4L12 14.01l-3-3"/></svg>
      <h3>Request sent</h3>
      <p>I'll get back to you shortly to confirm a time.</p>
      <div class="tour-sent-list" id="showingSentList"></div>
      <button class="btn btn-secondary btn-block" type="button" data-close>Done</button>
    </div>
  </div>
</div>
`;
  }
  // ─────────────────────────────────────────────────────────────────────
  // SEARCH RESULTS OVERLAY: #searchOverlay (css/search.css). Top bar: plain-words
  // search pill #srNlInput (+ hidden #srfTextQuery for address/MLS# queries),
  // #srFiltersBtn/#srdBadge, #srSaveSearchBtn, #srCurateBtn (admin). Chip row
  // #srFilters: quick chips (#srfLocation/#srfLocLabel, #srqPrice, #srqBeds,
  // #srqType), set-filter chips in #srChipsExtra, #srfClear. Hidden filter state
  // #srState: srf*Select (gated #srfRestrict/#srfRestrictSelect). #srBody: map
  // panel (#srMap, map tools #srDrawToolbar with the satellite toggle #srSatBtn
  // and the draw tools, phone card strip #srStrip) and
  // list panel (#srRegion, #srCount, #srSort, #srCards). #srViewToggle, compare
  // tray #srCompareTray, quick-filter popovers (#srfLocDropdown, #srq*Menu) and
  // the filter sheet from searchDrawerTemplate().
  // ─────────────────────────────────────────────────────────────────────
  // The price control's track (app.js initSlider builds the Min / Max boxes
  // into it): #ps-<id>, #psd- display, #pst- track, #psf- fill, #psa-/#psb- thumbs.
  function priceSliderHtml(id) {
    return '<div class="ps-wrap" id="ps-' + id + '"><div class="ps-display" id="psd-' + id + '"></div>' +
      '<div class="ps-track" id="pst-' + id + '"><div class="ps-fill" id="psf-' + id + '"></div><div class="ps-thumb idle" id="psa-' + id + '"></div><div class="ps-thumb idle" id="psb-' + id + '"></div></div>' +
      '<div class="ps-ticks" aria-hidden="true"><span>$0</span><span>$500K</span><span>$1M</span><span>$1.5M</span><span>$2M+</span></div></div>';
  }
  function searchTemplate() {
    var I = {
      back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>',
      search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
      x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
      sliders: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>',
      bell: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 10-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 01-3.4 0"/></svg>',
      down: '<svg class="sr-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>',
      map: '<path d="M9 4L3 6.5V20l6-2.5 6 2.5 6-2.5V4l-6 2.5z"/><path d="M9 4v13.5M15 6.5V20"/>'
    };
    function menu(id, label, opts) {
      return '<div class="menu sr-menu" id="' + id + '" role="menu" aria-label="' + label + '">' +
        opts.map(function (o) { return '<button type="button" class="menu-item" role="menuitemradio" aria-checked="false" data-v="' + o[0] + '" data-close>' + o[1] + '</button>'; }).join('') +
        '</div>';
    }
    var AREAS = [['Waynesville', 'Waynesville'], ['Sylva', 'Sylva'], ['Maggie Valley', 'Maggie Valley'], ['Bryson City', 'Bryson City'], ['Cashiers', 'Cashiers / Highlands'], ['Franklin', 'Franklin'], ['Dillsboro', 'Dillsboro'], ['Cullowhee', 'Cullowhee'], ['Asheville', 'Asheville / Buncombe']];
    return `
<div class="search-overlay" id="searchOverlay" role="dialog" aria-modal="true" aria-labelledby="srHeading" tabindex="-1">
  <header class="sr-head">
    <div class="sr-topbar">
      <button type="button" class="icon-btn sr-back" onclick="closeSearch()" aria-label="Close search">${I.back}</button>
      <form class="search-pill sr-nl" id="srNlForm" role="search" onsubmit="event.preventDefault();srNlSubmit()">
        ${I.search}
        <label class="sr-only" for="srNlInput">Search homes in plain words, or by address or MLS number</label>
        <input type="search" id="srNlInput" placeholder="Try 3 beds under $500K near Sylva" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" oninput="srNlTyping()">
        <input type="hidden" id="srfTextQuery" value="">
        <button type="button" class="icon-btn icon-btn-sm sr-nl-clear" id="srNlClear" aria-label="Clear search words" onclick="srNlClear()" hidden>${I.x}</button>
      </form>
      <button type="button" class="btn btn-secondary sr-filters-btn" id="srFiltersBtn" onclick="srdOpen()" aria-haspopup="dialog" aria-controls="srdDrawer" aria-label="Filters">${I.sliders}<span class="sr-filters-label">Filters</span><span class="sr-badge" id="srdBadge"></span></button>
      <button type="button" class="btn btn-ghost sr-save-btn" id="srSaveSearchBtn" onclick="saveCurrentSearch()">${I.bell}<span>Save search</span></button>
      <button type="button" class="icon-btn sr-curate-btn" id="srCurateBtn" onclick="toggleCurateMode()" style="display:none" aria-label="Pick homes for a shareable collection" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11"/></svg></button>
      <button type="button" class="icon-btn sr-theme" onclick="window.Motion ? Motion.theme(toggleTheme) : toggleTheme()" aria-label="Switch light or dark mode"><span class="t-sun" aria-hidden="true">&#9728;</span><span class="t-moon" aria-hidden="true">&#9789;</span></button>
    </div>
    <div class="sr-chips" id="srFilters" role="toolbar" aria-label="Search filters">
      <span class="chip sr-qchip" id="srfLocation" data-q="area"><button type="button" class="sr-qchip-btn" onclick="toggleLocDropdown(event)" aria-haspopup="true"><span id="srfLocLabel">All areas</span>${I.down}</button></span>
      <span class="chip sr-qchip" id="srqPrice" data-q="price"><button type="button" class="sr-qchip-btn" onclick="srQuickOpen('price',this)" aria-haspopup="dialog"><span class="sr-qchip-label">Price</span>${I.down}</button></span>
      <span class="chip sr-qchip" id="srqBeds" data-q="beds"><button type="button" class="sr-qchip-btn" onclick="srQuickOpen('beds',this)" aria-haspopup="menu"><span class="sr-qchip-label">Beds</span>${I.down}</button></span>
      <span class="chip sr-qchip" id="srqType" data-q="type"><button type="button" class="sr-qchip-btn" onclick="srQuickOpen('type',this)" aria-haspopup="menu"><span class="sr-qchip-label">Home type</span>${I.down}</button></span>
      <span class="sr-chips-extra" id="srChipsExtra"></span>
      <button type="button" class="chip sr-clear-chip" id="srfClear" onclick="srClearFilters()" hidden>Clear all</button>
    </div>
    <p class="sr-nl-note" id="srNlNote" hidden></p>
  </header>

  <!-- Filter state. The sheet, chips, menus and the plain-words parser all write
       these; srApplyFilters() reads them. Kept as real selects so every caller
       (hero, town pages, chat, saved searches) sets the same state. -->
  <div class="sr-state" id="srState" hidden>
    <select id="srfTypeSelect" aria-label="Home type"><option value="">Any type</option><option value="Single Family">Single family</option><option value="Cabin">Cabin</option><option value="Townhome / Condo">Townhome or condo</option><option value="Multi-Family">Multi-family</option><option value="Land">Land</option><option value="Commercial">Commercial</option></select>
    <select id="srfPriceSelect" aria-label="Price"><option value="">Any price</option><option value="0-200000">Under $200K</option><option value="200000-400000">$200K to $400K</option><option value="400000-700000">$400K to $700K</option><option value="700000-1000000">$700K to $1M</option><option value="1000000-99999999">$1M and up</option></select>
    <select id="srfBedsSelect" aria-label="Bedrooms"><option value="">Any beds</option><option value="1">1+ beds</option><option value="2">2+ beds</option><option value="3">3+ beds</option><option value="4">4+ beds</option><option value="5">5+ beds</option></select>
    <select id="srfBathsSelect" aria-label="Bathrooms"><option value="">Any baths</option><option value="1">1+ baths</option><option value="2">2+ baths</option><option value="3">3+ baths</option><option value="4">4+ baths</option></select>
    <select id="srfLotSelect" aria-label="Lot size"><option value="">Any lot size</option><option value="0-0.5">Under 1/2 acre</option><option value="0.5-1">1/2 to 1 acre</option><option value="1-3">1 to 3 acres</option><option value="3-5">3 to 5 acres</option><option value="5-10">5 to 10 acres</option><option value="10-25">10 to 25 acres</option><option value="25-">25+ acres</option></select>
    <span id="srfRestrict"><select id="srfRestrictSelect" class="sr-restrict-select" aria-label="Restrictions"><option value="">Any restrictions</option><option value="unrestricted">Unrestricted</option><option value="restricted">Has restrictions</option></select></span>
  </div>

  <div class="sr-body" id="srBody">
    <div class="sr-map-panel" id="srMapPanel">
      <div class="sr-map-loading" id="srMapLoading" role="status"><span>Loading map</span></div>
      <div id="srMap" class="sr-map"></div>
      <div class="sr-map-tools" id="srDrawToolbar" role="toolbar" aria-label="Map tools">
        <button type="button" class="icon-btn is-surface sr-sat-btn" id="srSatBtn" onclick="srToggleSat()" aria-pressed="false" aria-label="Satellite view" title="Satellite"><svg viewBox="0 0 24 24" aria-hidden="true"><g transform="rotate(-45 12 12)"><rect x="9.5" y="9" width="5" height="6" rx="1.2"/><rect x="2.5" y="9.75" width="5" height="4.5" rx="0.6"/><rect x="16.5" y="9.75" width="5" height="4.5" rx="0.6"/><path d="M7.5 12h2M14.5 12h2M12 9V6.5"/></g></svg></button>
        <button type="button" class="icon-btn is-surface sr-draw-btn" id="srDrawRadius" onclick="srStartRadius()" aria-label="Search a radius: tap the map for the centre" title="Radius"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="1.5"/></svg></button>
        <button type="button" class="icon-btn is-surface sr-draw-btn" id="srDrawPolygon" onclick="srStartPolygon()" aria-label="Draw a shape: tap points on the map" title="Shape"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l9 6.5-3.5 10.5h-11L3 9.5z"/></svg></button>
        <button type="button" class="icon-btn is-surface sr-draw-btn" id="srDrawFree" onclick="srStartFreedraw()" aria-label="Draw freehand on the map" title="Freehand"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 17c1.5-3 4-5 7-4s4 4 7 3 4-3 4-3"/></svg></button>
        <button type="button" class="icon-btn is-surface sr-draw-btn sr-draw-clear" id="srDrawClear" onclick="srClearDrawing()" aria-label="Clear the drawn area" title="Clear area" style="display:none">${I.x}</button>
      </div>
      <div class="sr-strip" id="srStrip" aria-label="Homes on the map"></div>
    </div>
    <section class="sr-list-panel" id="srListPanel" aria-labelledby="srHeading">
      <div class="sr-list-head">
        <div class="sr-list-title">
          <h2 class="sr-heading" id="srHeading"><span class="sr-heading-pre">Homes in </span><em id="srRegion">Western NC</em></h2>
          <p class="sr-count" id="srCount" role="status" aria-live="polite">Searching</p>
        </div>
        <div class="sr-list-tools">
          <label class="sr-only" for="srSort">Sort homes</label>
          <select class="select sr-sort" id="srSort" onchange="srApplyFilters()">
            <option value="relevance">Best match</option>
            <option value="daysOnMarket-asc">Newest</option>
            <option value="price-asc">Price, low to high</option>
            <option value="price-desc">Price, high to low</option>
            <option value="priceSqft-asc">Price per sq ft</option>
            <option value="priceAcre-asc">Price per acre</option>
            <option value="beds-desc">Most bedrooms</option>
            <option value="sqft-desc">Largest home</option>
          </select>
          <button type="button" class="icon-btn is-surface sr-save-mini" onclick="saveCurrentSearch()" aria-label="Save this search and get new matches by email">${I.bell}</button>
        </div>
      </div>
      <div class="sr-cards" id="srCards" aria-busy="true"></div>
      <p class="sr-only" id="srMoreLive" role="status" aria-live="polite"></p>
      <div class="sr-idx">
        <p>Listings courtesy of Carolina Smokies Association of Realtors (CSAR) and Canopy MLS as distributed by MLS GRID.</p>
        <p>IDX information is provided exclusively for consumers' personal, non-commercial use and may not be used for any purpose other than to identify prospective properties consumers may be interested in purchasing. Data is deemed reliable but is not guaranteed accurate by the MLS.</p>
        <p><strong>Equal Housing Opportunity.</strong> Cory Coleman and Keller Williams Great Smokies fully support the principles of the Fair Housing Act.</p>
      </div>
    </section>
  </div>

  <button type="button" class="sr-view-toggle" id="srViewToggle" onclick="srToggleView()"><svg viewBox="0 0 24 24" id="srToggleIcon" aria-hidden="true">${I.map}</svg><span id="srToggleLabel">Map</span><span class="sr-toggle-n" id="srToggleN" hidden></span></button>

  <div class="sr-tray" id="srCompareTray" hidden>
    <div class="sr-tray-thumbs" id="srTrayThumbs" aria-hidden="true"></div>
    <p class="sr-tray-count" id="srTrayCount" role="status" aria-live="polite"></p>
    <button type="button" class="btn btn-ghost btn-sm" onclick="srCompareClear()">Clear</button>
    <button type="button" class="btn btn-primary btn-sm" id="srTrayGo" onclick="srCompareGo()">Compare</button>
  </div>

  <div class="popover sr-pop" id="srfLocDropdown" role="group" aria-label="Areas">
    ${AREAS.map(function (a) { return '<label class="check sr-pop-check"><input type="checkbox" value="' + a[0] + '" onchange="srLocChanged()"><span>' + a[1] + '</span></label>'; }).join('')}
  </div>
  <div class="popover ps-pop" id="srqPriceMenu" role="dialog" aria-label="Price range">
    ${priceSliderHtml('srq')}
    <div class="ps-presets" role="group" aria-label="Quick price ranges">
      ${[['0-200000', 'Under $200K'], ['0-300000', 'Under $300K'], ['0-400000', 'Under $400K'], ['0-500000', 'Under $500K'], ['0-750000', 'Under $750K'], ['0-1000000', 'Under $1M'], ['500000-', '$500K and up'], ['1000000-', '$1M and up']].map(function (p) { return '<button type="button" class="chip" aria-pressed="false" data-pv="' + p[0] + '">' + p[1] + '</button>'; }).join('')}
      <button type="button" class="btn btn-ghost btn-sm ps-reset" data-pv="">Reset</button>
    </div>
    <div class="ps-pop-foot"><button type="button" class="btn btn-primary btn-sm" data-close>Done</button></div>
  </div>
  ${menu('srqBedsMenu', 'Bedrooms', [['', 'Any beds'], ['1', '1+ beds'], ['2', '2+ beds'], ['3', '3+ beds'], ['4', '4+ beds'], ['5', '5+ beds']])}
  ${menu('srqTypeMenu', 'Home type', [['', 'Any type'], ['Single Family', 'Single family'], ['Cabin', 'Cabin'], ['Townhome / Condo', 'Townhome or condo'], ['Multi-Family', 'Multi-family'], ['Land', 'Land'], ['Commercial', 'Commercial']])}
${searchDrawerTemplate()}
</div>
`;
  }

  // Filter sheet #srdDrawer (Motion.sheet: bottom sheet on phones, centred
  // dialog at 768px and up), nested in #searchOverlay. #srdAreas and #srdType
  // chips, the price control #ps-srd (initSlider('srd') builds its
  // #srdPriceMin/#srdPriceMax boxes), #srdBeds/#srdBaths/#srdRestrict segmented
  // controls, #srdLot, #srdRestrictSection (open to everyone), #srdApplyBtn.
  function searchDrawerTemplate() {
    function seg(id, label, opts) {
      return '<div class="seg sr-seg" id="' + id + '" role="group" aria-label="' + label + '" style="--seg-n:' + opts.length + '">' +
        opts.map(function (o, i) { return '<button type="button" class="seg-item" aria-pressed="' + (i === 0) + '" data-val="' + o[0] + '">' + o[1] + '</button>'; }).join('') +
        '</div>';
    }
    function chips(id, label, opts) {
      return '<div class="cluster sr-chip-set" id="' + id + '" role="group" aria-label="' + label + '">' +
        opts.map(function (o) { return '<button type="button" class="chip" aria-pressed="false" data-val="' + o[0] + '">' + o[1] + '</button>'; }).join('') +
        '</div>';
    }
    return `
  <div class="sheet sr-sheet" id="srdDrawer" role="dialog" aria-modal="true" aria-labelledby="srdTitle" data-state="closed" aria-hidden="true">
    <div class="sheet-handle" aria-hidden="true"></div>
    <div class="sheet-head"><h2 class="sheet-title" id="srdTitle">Filters</h2><button type="button" class="icon-btn" data-close aria-label="Close filters"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
    <div class="sheet-body sr-sheet-body" id="srdBody">
      <section class="sr-fs" aria-labelledby="srdAreasL"><h3 class="field-label" id="srdAreasL">Areas</h3>
        ${chips('srdAreas', 'Areas', [['Waynesville', 'Waynesville'], ['Sylva', 'Sylva'], ['Maggie Valley', 'Maggie Valley'], ['Bryson City', 'Bryson City'], ['Cashiers', 'Cashiers / Highlands'], ['Franklin', 'Franklin'], ['Dillsboro', 'Dillsboro'], ['Cullowhee', 'Cullowhee'], ['Asheville', 'Asheville / Buncombe']])}
      </section>
      <section class="sr-fs" aria-labelledby="srdPriceL"><h3 class="field-label" id="srdPriceL">Price</h3>
        ${priceSliderHtml('srd')}
      </section>
      <section class="sr-fs" aria-labelledby="srdBedsL"><h3 class="field-label" id="srdBedsL">Bedrooms</h3>
        ${seg('srdBeds', 'Bedrooms', [['', 'Any'], ['1', '1+'], ['2', '2+'], ['3', '3+'], ['4', '4+'], ['5', '5+']])}
      </section>
      <section class="sr-fs" aria-labelledby="srdBathsL"><h3 class="field-label" id="srdBathsL">Bathrooms</h3>
        ${seg('srdBaths', 'Bathrooms', [['', 'Any'], ['1', '1+'], ['2', '2+'], ['3', '3+'], ['4', '4+']])}
      </section>
      <section class="sr-fs" aria-labelledby="srdTypeL"><h3 class="field-label" id="srdTypeL">Home type</h3>
        ${chips('srdType', 'Home type', [['', 'Any'], ['Single Family', 'Single family'], ['Cabin', 'Cabin'], ['Townhome / Condo', 'Townhome or condo'], ['Multi-Family', 'Multi-family'], ['Land', 'Land'], ['Commercial', 'Commercial']])}
      </section>
      <section class="sr-fs" aria-labelledby="srdLotL"><label class="field"><span class="field-label" id="srdLotL">Lot size</span><select class="select" id="srdLot"><option value="">Any lot size</option><option value="0-0.5">Under 1/2 acre</option><option value="0.5-1">1/2 to 1 acre</option><option value="1-3">1 to 3 acres</option><option value="3-5">3 to 5 acres</option><option value="5-10">5 to 10 acres</option><option value="10-25">10 to 25 acres</option><option value="25-">25+ acres</option></select></label></section>
      <section class="sr-fs srd-restrict-section" id="srdRestrictSection" aria-labelledby="srdRestrictL"><h3 class="field-label" id="srdRestrictL">Restrictions</h3>
        ${seg('srdRestrict', 'Restrictions', [['', 'Any'], ['unrestricted', 'Unrestricted'], ['restricted', 'Has restrictions']])}
      </section>
    </div>
    <div class="sheet-foot"><button type="button" class="btn btn-ghost" onclick="srdReset()">Reset</button><button type="button" class="btn btn-primary" id="srdApplyBtn" onclick="srdApply()">Show homes</button></div>
  </div>
`;
  }
  // ─────────────────────────────────────────────────────────────────────
  // SAVED HOMES AND COMPARE: #compareOverlay (openSaved / openCompare). Saved
  // homes grid with compare picks (#compareSelect, #compareFavGrid), footer
  // #compareFoot with #compareGoBtn, and the table phase (#compareTableWrap,
  // #compareDiffOnly, #compareHead/#compareBody, print button for B4).
  // ─────────────────────────────────────────────────────────────────────
  function compareTemplate() {
    return `
<div class="compare-overlay" id="compareOverlay" role="dialog" aria-modal="true" aria-labelledby="compareTitle">
  <header class="sv-head">
    <button type="button" class="icon-btn sr-back" onclick="closeCompare()" aria-label="Close saved homes"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg></button>
    <div class="sv-title-wrap">
      <h2 class="sv-title" id="compareTitle">Saved homes</h2>
      <p class="sv-sub" id="compareCount" role="status" aria-live="polite"></p>
    </div>
    <button type="button" class="icon-btn sr-theme" onclick="window.Motion ? Motion.theme(toggleTheme) : toggleTheme()" aria-label="Switch light or dark mode"><span class="t-sun" aria-hidden="true">&#9728;</span><span class="t-moon" aria-hidden="true">&#9789;</span></button>
  </header>

  <div class="sv-body">
    <div class="compare-select" id="compareSelect">
      <p class="sv-hint">Pick 2 to 10 homes to compare side by side.</p>
      <div class="sv-grid" id="compareFavGrid" aria-busy="true"></div>
    </div>

    <div class="compare-table-wrap" id="compareTableWrap" hidden>
      <div class="sv-table-tools">
        <button type="button" class="btn btn-ghost btn-sm" onclick="showCompareSelect()"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>Change homes</button>
        <label class="switch sv-diff"><input type="checkbox" role="switch" id="compareDiffOnly" onchange="renderCompareTable()"><span class="switch-ui"></span><span>Only differences</span></label>
        <button type="button" class="btn btn-secondary btn-sm compare-print-btn" onclick="printComparison()"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9V3h12v6"/><path d="M6 18H4a2 2 0 01-2-2v-5a2 2 0 012-2h16a2 2 0 012 2v5a2 2 0 01-2 2h-2"/><path d="M6 14h12v7H6z"/></svg>Print</button>
      </div>
      <div class="table-wrap sv-table-scroll">
        <table class="table compare-table" id="compareTable">
          <thead id="compareHead"></thead>
          <tbody id="compareBody"></tbody>
        </table>
      </div>
    </div>
  </div>

  <div class="sv-foot" id="compareFoot">
    <p class="sv-foot-count" id="compareTrayCount">Select homes to compare</p>
    <button type="button" class="btn btn-primary" id="compareGoBtn" onclick="runCompare()" disabled>Compare</button>
  </div>
</div>
`;
  }
  // ─────────────────────────────────────────────────────────────────────
  // COMPARE PRINT SHEET: #comparePrintPage, letter landscape. Hidden on screen;
  // app.js printComparison() fills #cpDate #cpTableHead #cpTableBody #cpBrokers
  // #cpUpdated. Keeps the static MLS GRID disclaimer (.cp-disclaimer).
  // ─────────────────────────────────────────────────────────────────────
  function comparePrintTemplate() {
    return `
<div class="compare-print-page" id="comparePrintPage" aria-hidden="true">
  ${printBrandTemplate()}
  <div class="cp-title-row">
    <div class="cp-title">Property comparison</div>
    <div class="cp-date" id="cpDate"></div>
  </div>
  <table class="cp-table" id="cpTable">
    <thead id="cpTableHead"></thead>
    <tbody id="cpTableBody"></tbody>
  </table>
  <p class="cp-legend">Best marks the lowest price and days on market, and the most bedrooms, bathrooms, square feet and land. Restrictions and HOA come from the MLS; verify them with the deed and the association.</p>
  <div class="cp-brokers" id="cpBrokers"></div>
  <div class="pp-foot cp-foot">
    <div class="cp-disclaimer">
      <p class="cp-disclaimer-text">Listings courtesy of Carolina Smokies Association of Realtors and Canopy MLS as distributed by MLS GRID. Based on information submitted to the MLS GRID as of the date shown below. All data is obtained from various sources and may not have been verified by broker or MLS GRID. Supplied Open House Information is subject to change without notice. All information should be independently reviewed and verified for accuracy. Properties may or may not be listed by the office/agent presenting the information.</p>
      <p class="cp-disclaimer-text">IDX information is provided exclusively for consumers&rsquo; personal, non-commercial use and may not be used for any purpose other than to identify prospective properties consumers may be interested in purchasing.</p>
      <p class="cp-disclaimer-updated" id="cpUpdated"></p>
    </div>
    ${printComplianceTemplate()}
  </div>
</div>
`;
  }
  // ─────────────────────────────────────────────────────────────────────
  // TOOL SHEETS (Motion.sheet, share #acctScrim): affordability #affordOverlay
  // (#affordInputs, #affordResults), cost of living #colOverlay (#colBody) and
  // the local Q&A library #qaOverlay (#qaBody). The IDs stay on the sheet
  // element: _scrollLockTouch() allows touch scrolling inside them.
  // ─────────────────────────────────────────────────────────────────────
  function toolSheetHead(id, title) {
    return `<div class="sheet-handle" aria-hidden="true"></div>
  <div class="sheet-head"><h2 class="sheet-title" id="${id}">${title}</h2><button class="icon-btn" type="button" data-close aria-label="Close"><svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg></button></div>`;
  }
  function affordabilityTemplate() {
    return `
<div class="sheet tool-sheet afford-overlay" id="affordOverlay" role="dialog" aria-modal="true" aria-labelledby="affordTitle" data-state="closed" aria-hidden="true" inert>
  ${toolSheetHead('affordTitle', 'What can I afford?')}
  <div class="sheet-body afford-body"><div class="afford-inputs" id="affordInputs"></div><div class="afford-results" id="affordResults" aria-live="polite"></div></div>
</div>
`;
  }
  // ─────────────────────────────────────────────────────────────────────
  // COST OF LIVING: #colOverlay (#colBody). See TOOL SHEETS above.
  // ─────────────────────────────────────────────────────────────────────
  function costOfLivingTemplate() {
    return `
<div class="sheet tool-sheet col-overlay" id="colOverlay" role="dialog" aria-modal="true" aria-labelledby="colTitle" data-state="closed" aria-hidden="true" inert>
  ${toolSheetHead('colTitle', 'Cost of living')}
  <div class="sheet-body col-body" id="colBody"></div>
</div>
`;
  }
  // ─────────────────────────────────────────────────────────────────────
  // LOCAL Q&A LIBRARY: #qaOverlay (#qaBody). See TOOL SHEETS above.
  // ─────────────────────────────────────────────────────────────────────
  function qaTemplate() {
    return `
<div class="sheet tool-sheet qa-overlay" id="qaOverlay" role="dialog" aria-modal="true" aria-labelledby="qaTitle" data-state="closed" aria-hidden="true" inert>
  ${toolSheetHead('qaTitle', 'Local questions, answered')}
  <div class="sheet-body qa-body" id="qaBody"></div>
</div>
`;
  }
  // ─────────────────────────────────────────────────────────────────────
  // NOTIFICATIONS: #notifPanel (#notifList), a Motion.popover anchored to the
  // nav bell #navNotifBell (toggleNotifPanel()).
  // ─────────────────────────────────────────────────────────────────────
  function notificationsTemplate() {
    return `
<div class="popover notif-panel" id="notifPanel" role="dialog" aria-label="Notifications" data-state="closed" aria-hidden="true">
  <div class="notif-header"><span class="notif-title">Notifications</span><button class="btn btn-ghost btn-sm" type="button" onclick="markAllNotifsRead()">Mark all read</button></div>
  <div class="notif-list" id="notifList"></div>
</div>
`;
  }
  // ─────────────────────────────────────────────────────────────────────
  // PHONE CALL / ASK BAR: #mobileCta (under 768px; hidden on pages with the tab
  // bar). hideMobileCta() adds .hidden. .mobile-cta-spacer keeps the footer's
  // last line clear of the bar.
  // ─────────────────────────────────────────────────────────────────────
  function mobileCtaTemplate() {
    return `
<div class="mobile-cta-bar" id="mobileCta">
  <a href="tel:8285066413" class="btn btn-secondary mcta-btn mcta-call">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22 16.92v3a2 2 0 01-2.18 2 19.79 19.79 0 01-8.63-3.07 19.5 19.5 0 01-6-6 19.79 19.79 0 01-3.07-8.67A2 2 0 014.11 2h3a2 2 0 012 1.72c.127.96.361 1.903.7 2.81a2 2 0 01-.45 2.11L8.09 9.91a16 16 0 006 6l1.27-1.27a2 2 0 012.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0122 16.92z"/></svg>
    Call Cory
  </a>
  <button class="btn btn-primary mcta-btn mcta-search" type="button" onclick="toggleChat()" aria-controls="chatPanel">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg>
    Ask Cory<span class="mcta-dot" aria-hidden="true"></span>
  </button>
</div>
<div class="mobile-cta-spacer" aria-hidden="true"></div>
`;
  }
  // ─────────────────────────────────────────────────────────────────────
  // FIRST-VISIT AUTH POPUP: #authPopup. maybeShowAuthPopup() only runs on the
  // homepage (returns early when _isTownPage).
  // ─────────────────────────────────────────────────────────────────────
  function authPopupTemplate() {
    return `
<div class="auth-popup" id="authPopup" role="dialog" aria-labelledby="authPopupTitle" style="display:none">
  <button class="icon-btn icon-btn-sm auth-popup-close" type="button" onclick="dismissAuthPopup()" aria-label="Close"><svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg></button>
  <img class="auth-popup-img" src="${BASE}images/area-waynesville.webp" alt="Western NC mountain view" loading="lazy" decoding="async">
  <span class="acct-modal-badge auth-popup-badge">Welcome</span>
  <h3 class="auth-popup-title" id="authPopupTitle">Save homes you love</h3>
  <p class="auth-popup-sub">Sign in so we can remember the homes you save and email you new ones that match.</p>
  <div class="auth-popup-btns">
    <button class="acct-oauth-btn acct-oauth-google auth-popup-google" onclick="dismissAuthPopup();signInWithGoogle()">
      <svg viewBox="0 0 24 24" width="18" height="18"><path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 01-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z" fill="#4285F4"/><path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/><path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05"/><path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/></svg>
      Continue with Google
    </button>
    <button class="acct-oauth-btn acct-oauth-facebook auth-popup-fb" onclick="dismissAuthPopup();signInWithFacebook()">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="#1877F2"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>
      Continue with Facebook
    </button>
  </div>
  <div class="acct-or auth-popup-or">or</div>
  <button class="acct-link auth-popup-email" type="button" onclick="dismissAuthPopup();openAcctModal()">Sign in with email</button>
  <div class="social-proof social-proof-mini">
    <span class="social-proof-stars" role="img" aria-label="5 stars">&#9733;&#9733;&#9733;&#9733;&#9733;</span>
    <span class="social-proof-quote">&ldquo;We relied heavily on Cory and he delivered.&rdquo;</span>
    <span class="social-proof-name">Marie</span>
  </div>
  <p class="auth-popup-privacy">Free account. No spam.</p>
</div>
`;
  }
  // ─────────────────────────────────────────────────────────────────────
  // EXIT-INTENT POPUP: #exitPopup (desktop, after the first property view).
  // ─────────────────────────────────────────────────────────────────────
  function exitPopupTemplate() {
    return `
<div class="auth-popup exit-popup" id="exitPopup" role="dialog" aria-labelledby="exitPopupTitle" style="display:none">
  <button class="icon-btn icon-btn-sm auth-popup-close" type="button" onclick="dismissExitPopup()" aria-label="Close"><svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg></button>
  <img class="auth-popup-img" src="${BASE}images/area-waynesville.webp" alt="Western NC mountain view" loading="lazy" decoding="async">
  <h3 class="auth-popup-title" id="exitPopupTitle">Save your search</h3>
  <p class="auth-popup-sub">Create a free account to save favorites and get alerts when new homes match.</p>
  <div class="auth-popup-btns">
    <button class="acct-oauth-btn acct-oauth-google auth-popup-google" onclick="dismissExitPopup();signInWithGoogle()">
      <svg viewBox="0 0 24 24" width="18" height="18"><path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 01-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z" fill="#4285F4"/><path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/><path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05"/><path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/></svg>
      Continue with Google
    </button>
    <button class="acct-oauth-btn acct-oauth-facebook auth-popup-fb" onclick="dismissExitPopup();signInWithFacebook()">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="#1877F2"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>
      Continue with Facebook
    </button>
  </div>
  <button class="acct-link auth-popup-email" type="button" onclick="dismissExitPopup();openAcctModal()">Sign in with email</button>
  <p class="auth-popup-privacy">Free account. No spam.</p>
</div>
`;
  }

  function buildOverlays() {
    return [
      chatTemplate(),
      propertyTemplate(),
      lightboxTemplate(),
      accountTemplate(),
      showingTemplate(),
      searchTemplate(),
      compareTemplate(),
      comparePrintTemplate(),
      affordabilityTemplate(),
      costOfLivingTemplate(),
      qaTemplate(),
      notificationsTemplate(),
      mobileCtaTemplate(),
      authPopupTemplate(),
      exitPopupTemplate()
    ].join('\n');
  }

  document.body.insertAdjacentHTML('beforeend', buildOverlays());
})();
