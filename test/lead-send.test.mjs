// lead-send.js: the two pages that take a lead without loading app.js (seller
// quiz, home value). Every fetch is stubbed; nothing here reaches the network.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync, readdirSync } from "node:fs";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const QUIZ = "blog/sell-your-home-western-nc-quiz.html";
const VALUE = "what-is-my-home-worth-western-nc.html";

// contacts_source_check on the live database. create_contact_from_lead copies
// leads.source into contacts.source, so anything else rolls the lead back.
const DB_SOURCES = ["chatbot", "consultation_form", "account_signup", "manual", "referral", "other"];
const LEAD_COLUMNS = ["first_name", "last_name", "email", "phone", "message", "source", "created_at"];

// answers: {db, crm}, each a status code, "down" (network error) or "hang".
function load(answers, extra = {}) {
  const calls = [];
  const window = { crypto: globalThis.crypto, ...extra };
  const fetch = (url, init) => {
    const to = url.includes("/rest/v1/leads") ? "db" : url.includes("/functions/v1/fub-push") ? "crm" : "other";
    calls.push({ to, url, init, body: JSON.parse(init.body) });
    const a = answers[to];
    if (a === "down") return Promise.reject(new TypeError("Failed to fetch"));
    if (a === "hang") {
      return new Promise((_, no) => init.signal.addEventListener("abort", () => no(new Error("aborted"))));
    }
    return Promise.resolve({ ok: a >= 200 && a < 300, status: a });
  };
  // Timers run at once so the timeout path does not slow the suite down.
  const setTimeout = (fn, ms) => globalThis.setTimeout(fn, ms / 1000);
  vm.runInNewContext(read("lead-send.js"), {
    window, fetch, setTimeout, clearTimeout, AbortController, console: { warn() {} },
  });
  return { sendLead: window.sendLead, calls };
}
const LEAD = { first_name: "Test", last_name: "Lead", email: "test.lead@example.com", phone: "", message: "SELLER QUIZ" };

test("saves the lead to the live project and forwards it to the CRM", async () => {
  const { sendLead, calls } = load({ db: 201, crm: 200 });
  await sendLead(LEAD);
  assert.deepEqual(calls.map((c) => c.to).sort(), ["crm", "db"]);
  for (const c of calls) {
    assert.ok(c.url.startsWith("https://kzaabnnwjupjqvydiqlz.supabase.co/"), c.url);
    assert.equal(c.init.method, "POST");
    assert.ok(c.init.headers.apikey);
  }
});

test("the saved row uses only real columns and a source the database allows", async () => {
  const { sendLead, calls } = load({ db: 201, crm: 200 });
  await sendLead(LEAD);
  const row = calls.find((c) => c.to === "db").body;
  for (const k of Object.keys(row)) assert.ok(LEAD_COLUMNS.includes(k), `leads has no column ${k}`);
  assert.ok(DB_SOURCES.includes(row.source), row.source);
  // account_signup rows are pushed to the CRM by the database as well.
  assert.notEqual(row.source, "account_signup");
  assert.equal(row.message, "SELLER QUIZ");
});

test("the CRM copy has everything AFK Broker rejects a lead without", async () => {
  const { sendLead, calls } = load({ db: 201, crm: 200 });
  await sendLead({ email: "jane.smith@example.com", message: "SELLER QUIZ" });
  const crm = calls.find((c) => c.to === "crm").body;
  assert.match(crm.external_id, /^[0-9a-f-]{36}$/);
  assert.equal(crm.first_name, "jane.smith");
  // The one lead_source AFK files as a seller instead of a buyer.
  assert.equal(crm.source, "home_valuation");
});

test("fub-push gets only headers its CORS answer allows, or the browser blocks the send", async () => {
  const allowed = read("supabase/functions/fub-push/index.ts")
    .match(/"Access-Control-Allow-Headers": "([^"]+)"/)[1].toLowerCase().split(/,\s*/);
  const { sendLead, calls } = load({ db: 201, crm: 200 });
  await sendLead(LEAD);
  const sent = Object.keys(calls.find((c) => c.to === "crm").init.headers);
  for (const h of sent) assert.ok(allowed.includes(h.toLowerCase()), h);
});

test("the CRM copy carries the visit journey, the saved row does not", async () => {
  const fields = () => ({ channel: "Google search", journey_summary: "Found via: Google search" });
  const { sendLead, calls } = load({ db: 201, crm: 200 }, { _leadJourney: { fields } });
  await sendLead(LEAD);
  const crm = calls.find((c) => c.to === "crm").body;
  assert.equal(crm.channel, "Google search");
  assert.match(crm.message, /^SELLER QUIZ\n\n--- How they found you ---\nFound via: Google search$/);
  assert.equal(calls.find((c) => c.to === "db").body.message, "SELLER QUIZ");
});

test("a broken journey tracker does not stop the lead", async () => {
  const { sendLead, calls } = load({ db: 201, crm: 200 }, { _leadJourney: { fields() { throw new Error("x"); } } });
  await sendLead(LEAD);
  assert.equal(calls.length, 2);
});

for (const [db, crm] of [[201, 502], [201, "down"], [400, 200], ["down", 200], ["hang", 200], [201, "hang"]]) {
  test(`one send is enough: database ${db}, CRM ${crm}`, async () => {
    await load({ db, crm }).sendLead(LEAD);
  });
}
for (const [db, crm] of [[400, 502], ["down", "down"], [400, "down"], ["hang", "hang"]]) {
  test(`fails when both sends fail: database ${db}, CRM ${crm}`, async () => {
    await assert.rejects(load({ db, crm }).sendLead(LEAD));
  });
}

test("a very long message is sent without keepalive, which has a 64 KB limit", async () => {
  const { sendLead, calls } = load({ db: 201, crm: 200 });
  await sendLead(LEAD);
  await sendLead({ ...LEAD, message: "x".repeat(70000) });
  assert.deepEqual(calls.map((c) => c.init.keepalive), [true, true, false, false]);
});

test("both pages send through lead-send.js and show the phone number on failure", () => {
  for (const page of [QUIZ, VALUE]) {
    const html = read(page);
    assert.match(html, /<script defer src="(\.\.\/)?lead-send\.js\?v=\d+"><\/script>/, page);
    assert.match(html, /sendLead\(/, page);
    assert.match(html, /did not go through[^\n]*tel:8285066413[^\n]*\(828\) 506-6413/, page);
    assert.doesNotMatch(html, /supabase\.co|createClient/, `${page} talks to Supabase on its own`);
  }
});

test("nothing on the site points at the deleted Supabase project", () => {
  const dead = "gkiqbomzmfthvgeghprk";
  for (const dir of [".", "blog", "towns"]) {
    for (const f of readdirSync(new URL(`../${dir}/`, import.meta.url))) {
      if (/\.(html|js)$/.test(f)) assert.ok(!read(`${dir}/${f}`).includes(dead), `${dir}/${f}`);
    }
  }
});
