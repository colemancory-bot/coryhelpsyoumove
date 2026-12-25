// Saves a lead and forwards it to the CRM, for the pages that take a lead but
// do not load app.js: blog/sell-your-home-western-nc-quiz.html and
// what-is-my-home-worth-western-nc.html. Tests: test/lead-send.test.mjs.
(function(){
  'use strict';
  // The anon key is public by design (RLS-gated).
  var SB_URL = 'https://kzaabnnwjupjqvydiqlz.supabase.co';
  var SB_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imt6YWFibm53anVwanF2eWRpcWx6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzExMTE5NDMsImV4cCI6MjA4NjY4Nzk0M30.2B2sJnAuDim_yhn5UFKxXzdZw58ne4E20-ulW8pTwPA';

  function uuid(){
    try { return window.crypto.randomUUID(); }
    catch(e){ return 'lead_' + Date.now() + '_' + Math.round(Math.random() * 1e9); }
  }

  function post(path, data, extraHeaders){
    var body = JSON.stringify(data);
    var ctl = new AbortController(), timer = setTimeout(function(){ ctl.abort(); }, 15000);
    return fetch(SB_URL + path, {
      method: 'POST',
      headers: Object.assign({'Content-Type': 'application/json', 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY}, extraHeaders),
      body: body,
      // Finish even if they leave right after the thank-you. The browser refuses
      // keepalive over 64 KB in total, so a very long message goes without it.
      keepalive: body.length < 10000,
      signal: ctl.signal
    }).then(function(r){
      clearTimeout(timer);
      if(!r.ok) throw new Error(path + ' answered ' + r.status);
    }, function(e){ clearTimeout(timer); throw e; })
    .catch(function(e){ console.warn('[Lead] send failed:', e); throw e; });
  }

  // lead: {first_name, last_name, email, phone, message}. Resolves as soon as
  // one of the two sends worked, rejects when both failed.
  window.sendLead = function(lead){
    var row = {
      first_name: lead.first_name || '', last_name: lead.last_name || '',
      email: lead.email || '', phone: lead.phone || '', message: lead.message || '',
      // The contacts trigger copies this into contacts.source, whose CHECK rolls
      // the lead back for a value it does not list. The message names the page.
      source: 'consultation_form'
    };
    var crm = Object.assign({}, row, {
      // AFK Broker rejects a lead without a first name or an external_id, and
      // files home_valuation as a seller and every other source as a buyer.
      first_name: row.first_name || row.email.split('@')[0] || 'Website Lead',
      source: 'home_valuation',
      external_id: uuid(),
      created_at: new Date().toISOString()
    });
    try {
      var journey = window._leadJourney.fields(); // from shared.js
      Object.assign(crm, journey);
      if(journey.journey_summary) crm.message += '\n\n--- How they found you ---\n' + journey.journey_summary;
    } catch(e){}
    return Promise.any([
      // Not on fub-push: its CORS answer does not allow Prefer.
      post('/rest/v1/leads', row, {'Prefer': 'return=minimal'}),
      post('/functions/v1/fub-push', crm)
    ]);
  };
})();
