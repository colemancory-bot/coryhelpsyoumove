// The AI's note on each comp (comp_reasoning): from the prompt in cma-engine to
// the review step in crm.js, through save and reopen, and never into the
// client's PDF. Runs the real cma-engine and cma-pdf handlers and the real
// crm.js functions; only Claude, the database and the DOM are faked. Every
// listing is invented.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

const crm = readFileSync(new URL("../crm.js", import.meta.url), "utf8").replaceAll("\r\n", "\n");

// ── A small in-memory database: only what save, open and the PDF touch ──

const tables = {};
function query(name) {
  let rows = tables[name] ??= [];
  let one = false;
  const q = {
    eq(col, val) { rows = rows.filter((r) => r[col] === val); return q; },
    upsert(row) {
      const saved = { ...row, id: row.id || "report-1" };
      tables[name] = [...tables[name].filter((r) => r.id !== saved.id), saved];
      rows = [saved];
      return q;
    },
    insert(added) { tables[name] = [...tables[name], ...added]; return q; },
    delete: () => ({ eq: async (col, val) => { tables[name] = tables[name].filter((r) => r[col] !== val); return { error: null }; } }),
    single() { one = true; return q; },
    maybeSingle() { one = true; return q; },
    // jsonb columns hand back a copy, never the object that was saved.
    then: (done) => done({ data: structuredClone(one ? rows[0] ?? null : rows), error: null, count: rows.length }),
  };
  for (const same of ["select", "in", "is", "not", "gte", "lt", "order", "limit"]) q[same] = () => q;
  return q;
}

// ── The two edge functions, loaded as they are ──

registerHooks({
  resolve: (specifier, context, next) => specifier.startsWith("https://esm.sh/")
    ? { url: "data:text/javascript,export const createClient = () => globalThis.fakeDb;", shortCircuit: true }
    : next(specifier, context),
});
globalThis.fakeDb = { from: query };
const env = { SUPABASE_SERVICE_ROLE_KEY: "SERVICE-KEY", SUPABASE_URL: "https://db.invalid", ANTHROPIC_API_KEY: "KEY" };
let served;
globalThis.Deno = { env: { get: (name) => env[name] }, serve: (handler) => { served = handler; } };
await import("../supabase/functions/cma-engine/index.ts");
const engine = served;
await import("../supabase/functions/cma-pdf/index.ts");
const pdf = served;
assert.notEqual(engine, pdf);

const post = (handler, body) => handler(new Request("https://db.invalid/fn", {
  method: "POST",
  headers: { Authorization: "Bearer SERVICE-KEY", "Content-Type": "application/json" },
  body: typeof body === "string" ? body : JSON.stringify(body),
}));

// ── Claude: keys each note by the id the prompt shows for that comp. With no
// id it falls back to the street address, as the live tool did on 2026-12-24. ──

let asked;
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), "https://api.anthropic.com/v1/messages");
  asked = JSON.parse(init.body);
  const notes = {};
  for (const [, id, address] of asked.messages[0].content.matchAll(/^COMP \d+(?: \[([^\]]*)\])?: ([^,\n]+)/gm)) {
    notes[id || address] = `NOTE about ${address}: <b>weaker</b> view, moderate confidence.`;
  }
  const answer = { considerations: [], summary: "SUMMARY for the client.", comp_reasoning: notes };
  return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(answer) }] });
};

// ── The review step of crm.js ──

const comp = (listing_key, full_address) => ({
  listing: { listing_key, full_address, city: "Sylva", close_price: 400000, close_date: "2026-10-01", living_area: 1800 },
  features: null,
});
const COMPS = [comp("CAR000000001", "1 Test Ridge Road, Sylva"), comp("20990001", "2 Sample Cove Lane, Sylva")];

function openScreen(comps = COMPS) {
  const main = { innerHTML: "" };
  const sent = [];
  const page = vm.createContext({
    console, setTimeout: () => {}, parseInt,
    esc: (s) => String(s || "").replaceAll("&", "&amp;").replaceAll("<", "&lt;"),
    document: { getElementById: (id) => id === "crmMain" ? main : null, createElement: () => ({ click() {} }) },
    window: { open: () => null }, Blob, URL: { createObjectURL: () => "", revokeObjectURL() {} },
    toast: (text, kind) => assert.notEqual(kind, "error", text),
    crmPushState() {}, cmaUpdateRange() {}, cmaRenderCharts() {}, cmaSubjectPhotosInner: () => "",
    cmaAuthHeaders: async () => ({}), cmaWarnIfDenied() {}, loadCMA() {},
    CMA_PDF_URL: "cma-pdf",
    _sb: null,
    cmaFetch: async (action, data) => (await post(engine, { action, ...data })).json(),
    fetch: async (url, init) => {
      assert.equal(url, "cma-pdf");
      const res = await post(pdf, init.body);
      sent.push({ body: JSON.parse(init.body), html: await res.clone().text(), status: res.status });
      return res;
    },
    _cmaState: {
      subject: { listing: { full_address: "9 Subject Way, Sylva", city: "Sylva" }, features: null },
      selectedComps: comps,
      adjustments: comps.map((c, i) => ({
        comp_listing_key: c.listing.listing_key, comp_order: i, adjustments: {}, warnings: [],
        total_adjustment: 0, adjusted_price: 400000, gross_adjustment_pct: 0, net_adjustment_pct: 0,
      })),
      valuation: { suggested_low: 390000, suggested_high: 410000, suggested_price: 400000 },
      aiAdvice: null, aiSelection: null, reportId: null, charts: {},
    },
  });
  for (const name of [
    "cmaGoStep4", "cmaRenderStep4", "cmaStepIndicator", "cmaConsiderationCard", "cmaAdviceFailed",
    "cmaSaveReport", "cmaOpenReport", "cmaGeneratePDF",
  ]) {
    vm.runInContext(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^\\}`, "m").exec(crm)[0], page);
  }
  // [heading, text] of every note card in the "AI Comp Analysis" section.
  const notes = () => {
    const section = main.innerHTML.split("AI Comp Analysis")[1] || "";
    return [...section.matchAll(/cma-reasoning-header">([^<]*)<\/div><div class="cma-reasoning-text">([\s\S]*?)<\/div>/g)].map((m) => m.slice(1));
  };
  return { page, main, sent, notes };
}

const SHOWN = [
  ["Comp 1: 1 Test Ridge Road", "NOTE about 1 Test Ridge Road: &lt;b>weaker&lt;/b> view, moderate confidence."],
  ["Comp 2: 2 Sample Cove Lane", "NOTE about 2 Sample Cove Lane: &lt;b>weaker&lt;/b> view, moderate confidence."],
];

test("the analysis prompt gives the listing key of every comp", async () => {
  await openScreen().page.cmaGoStep4();
  const prompt = asked.messages[0].content;
  assert.match(prompt, /^COMP 1 \[CAR000000001\]: 1 Test Ridge Road/m);
  assert.match(prompt, /^COMP 2 \[20990001\]: 2 Sample Cove Lane/m);
});

test("the prompt keeps listing keys out of the text, since the summary is printed for the client", async () => {
  await openScreen().page.cmaGoStep4();
  assert.match(asked.system, /Never write a listing key in the summary/);
});

test("each note shows on the review step under its own comp", async () => {
  const { page, notes } = openScreen();
  await page.cmaGoStep4();
  assert.deepEqual(notes(), SHOWN);
});

test("no empty heading when no note belongs to a comp", async () => {
  const { page, main } = openScreen();
  page._cmaState.aiAdvice = { considerations: [], summary: "", comp_reasoning: { "1 Test Ridge Road": "Wrong label." } };
  page.cmaRenderStep4();
  assert.doesNotMatch(main.innerHTML, /AI Comp Analysis/);
});

test("a saved CMA shows its notes when reopened, and saving it again keeps them", async () => {
  const first = openScreen();
  await first.page.cmaGoStep4();
  await first.page.cmaSaveReport("draft");

  const again = openScreen([]);
  await again.page.cmaOpenReport("report-1");
  assert.deepEqual(again.notes(), SHOWN);

  await again.page.cmaSaveReport("draft");
  const third = openScreen([]);
  await third.page.cmaOpenReport("report-1");
  assert.deepEqual(third.notes(), SHOWN);
});

test("a CMA saved without notes reopens with no notes section", async () => {
  const first = openScreen();
  first.page._cmaState.aiAdvice = { considerations: [], summary: "", comp_reasoning: {} };
  await first.page.cmaSaveReport("draft");
  assert.deepEqual(tables.cma_adjustments.map((a) => a.ai_reasoning), [{}, {}]);
  const again = openScreen([]);
  await again.page.cmaOpenReport("report-1");
  assert.doesNotMatch(again.main.innerHTML, /AI Comp Analysis/);
});

test("the PDF of a saved CMA prints the summary but never the notes", async () => {
  const { page, sent } = openScreen();
  await page.cmaGoStep4();
  await page.cmaSaveReport("draft");
  assert.match(tables.cma_adjustments[0].ai_reasoning, /^NOTE about 1 Test Ridge Road/);
  await page.cmaGeneratePDF();
  assert.equal(sent[0].status, 200);
  assert.equal(sent[0].body.report_id, "report-1");
  assert.match(sent[0].html, /SUMMARY for the client\./);
  assert.match(sent[0].html, /1 Test Ridge Road/);
  assert.doesNotMatch(sent[0].html, /NOTE about|Comparable Property Highlights/);
});

test("the PDF of an unsaved CMA prints no notes, and crm.js does not send them", async () => {
  const { page, sent } = openScreen();
  await page.cmaGoStep4();
  await page.cmaGeneratePDF();
  assert.match(sent[0].html, /SUMMARY for the client\./);
  assert.doesNotMatch(sent[0].html, /NOTE about|Comparable Property Highlights/);
  assert.doesNotMatch(JSON.stringify(sent[0].body), /NOTE about/);
});

test("the PDF ignores notes sent by a browser still on the old crm.js", async () => {
  const { page, sent } = openScreen();
  await page.cmaGoStep4();
  await page.cmaGeneratePDF();
  const report_data = { ...sent[0].body.report_data, comp_reasoning: { CAR000000001: "NOTE about 1 Test Ridge Road" } };
  const html = await (await post(pdf, { action: "generate-html", format: "html", report_data })).text();
  assert.match(html, /1 Test Ridge Road/);
  assert.doesNotMatch(html, /NOTE about|Comparable Property Highlights/);
});
