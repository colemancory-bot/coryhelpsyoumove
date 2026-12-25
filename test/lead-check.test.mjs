// Spam and paste check for the lead forms. The client half is the marked block
// in app.js, run in a vm with a fake page (plus _pushToFUB, tryPushChatLead and
// the two submit functions, to check the wiring); the server half is
// supabase/functions/_shared/lead-hold.ts. Nothing here touches the network.
// Every name and message is invented.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { checkLead, clip, holdEmail, readVerdict, shouldHold } from "../supabase/functions/_shared/lead-hold.ts";

const src = readFileSync(new URL("../app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
function slice(from, to) {
  const a = src.indexOf(from), b = src.indexOf(to, a);
  assert.ok(a > 0 && b > a, `app.js: ${from}`);
  return src.slice(a, b);
}
const CODE = [
  slice("// -- lead check: begin --", "// -- lead check: end --"),
  slice("function _pushToFUB(", "// -- lead check: begin --"),
  slice("function tryPushChatLead(", "// --- Chat UI ---"),
  slice("var _sellSending=false;", "// Show chat preview after 3.5s"),
  slice("async function submitConsultation(", "// The account sheet closes"),
].join("\n");

const SCAM = "LIKELY SCAM:", CHECK = "CHECK THIS LEAD:", LAND = "LAND SELLER:";
const NAME = "The name was pasted in, not typed.";
const PASTED = "The message was pasted, not typed.";
const SOFTWARE = "The message was filled in by software, not typed.";
const AT_ONCE = "The message arrived all at once (voice typing or software).";
const OWNER = "Selling vacant land: confirm the owner through the county tax record before listing it.";
const NO_SCORE = "Google's spam check could not run.";
const LONG = "Hello, we are looking for a three bedroom place with a porch, a view and a short drive to town.";
const LINK = "https://www.example.com/homedetails/12-Sample-Ridge-Road-Sylva-NC/1234567_zpid/?utm=share";

// A fake page. Timers run 100 times faster than asked; `timers` keeps what was asked.
function page({ before = {}, answer = { status: "ok", score: 0.9, held: false }, fetchImpl, recaptcha = "ok", admin = false, webdriver = false, insert } = {}) {
  const els = {}, listeners = {}, calls = { fetch: [], insert: [], gtag: [], order: [] }, timers = [];
  const el = (id) => (els[id] ??= {
    id, value: before[id] || "", style: {}, textContent: "", disabled: false,
    classList: { add() {}, remove() {} }, setAttribute() {}, removeAttribute() {}, focus() {},
  });
  "ctaFirst ctaLast ctaEmail ctaPhone ctaType ctaMessage ctaSubject hsfFirst hsfLast hsfEmail hsfPhone hsfProperty hsfSubject hsfPassword chatInput"
    .split(" ").forEach(el);
  const button = el("button");
  const clock = { t: 60000 };
  const tokens = [];
  const g = {
    _isAdmin: admin, _chatLeadPushed: false, _chatPasted: false, convHistory: [], _log() {}, _warn() {},
    SUPABASE_URL: "https://project.test", SUPABASE_KEY: "anon", console, URL, AbortController, JSON,
    window: {}, navigator: { webdriver }, performance: { now: () => clock.t },
    setTimeout: (fn, ms) => { timers.push(ms); return setTimeout(fn, ms / 100); }, clearTimeout,
    document: {
      addEventListener: (type, fn, capture) => { assert.equal(capture, true); (listeners[type] ??= []).push(fn); },
      getElementById: (id) => els[id] || null,
      querySelectorAll: () => [],
      querySelector: () => button,
    },
    buildChatTranscript: () => "--- Chat Transcript ---",
    extractLeadFromConversation: () => ({ first_name: "Dana", last_name: "Sample", email: "dana@example.com", phone: "" }),
    gtag: (...a) => calls.gtag.push(a[1]),
    _sb: { from: (table) => ({ insert: async (row) => {
      assert.equal(table, "leads");
      calls.insert.push(row); calls.order.push("insert");
      return insert ? insert() : { error: null };
    } }) },
    fetch: async (url, opts) => {
      const name = url.split("/").pop();
      calls.fetch.push({ name, url, headers: opts.headers, body: JSON.parse(opts.body) }); calls.order.push(name);
      if (name !== "lead-check") return { ok: true, json: async () => ({ ok: true }) };
      if (fetchImpl) return fetchImpl(opts);
      return { ok: true, status: 200, json: async () => answer };
    },
  };
  if (recaptcha !== "missing") g.grecaptcha = {
    ready: (fn) => { if (recaptcha !== "hangs") fn(); },
    execute: async (key, o) => { tokens.push({ key, ...o }); if (recaptcha === "rejects") throw new Error("no"); return "token"; },
  };
  vm.createContext(g);
  vm.runInContext(CODE, g);

  const fire = (type, id, props = {}) => { for (const fn of listeners[type] || []) fn({ target: els[id], isTrusted: true, ...props }); };
  const p = {
    g, els, calls, clock, timers, tokens, button, fire,
    type(id, text, ms = 150) {
      for (const ch of text) { els[id].value += ch; clock.t += ms; fire("input", id, { inputType: "insertText", data: ch }); }
    },
    paste(id, text, { event = true, input = true, data = null, kind = "insertFromPaste" } = {}) {
      if (event) fire("paste", id, { clipboardData: { getData: () => text } });
      els[id].value += text;
      if (input) fire("input", id, { inputType: kind, data });
      clock.t += 9000; // then reads it over: the timing tests do without this
    },
    clear(id) { els[id].value = ""; fire("input", id, { inputType: "deleteContentBackward" }); },
    contact({ first = "Dana", last = "Sample", email = "dana@example.com", type = "", message = "Please call me about a cabin." } = {}) {
      p.type("ctaFirst", first); p.type("ctaLast", last); p.type("ctaEmail", email);
      els.ctaType.value = type; fire("input", "ctaType");
      p.type("ctaMessage", message);
    },
    verdict(form = "cta", score = 0.9) { return g._lcVerdict({ ...g._lcFacts(form), score }); },
    async send(form = "cta") {
      const lead = { first_name: "Dana", last_name: "Sample", email: "dana@example.com", phone: "", message: "original", source: "consultation_form" };
      return g._sendLead(lead, form);
    },
    posts: (name) => calls.fetch.filter((c) => c.name === name),
  };
  return p;
}

test("typed by hand gives no note", () => {
  const p = page();
  p.contact({ message: LONG });
  p.type("ctaPhone", "8285550123");
  const v = p.verdict();
  assert.equal(v.note, "");
  assert.equal(v.soft, false);
  assert.equal(v.hard, false);
  assert.equal(v.reasons.length, 0);
});

test("an autofilled name, email and phone never warn, whatever events the browser sends", () => {
  const shapes = {
    "no inputType": [{}],
    insertReplacementText: [{ inputType: "insertReplacementText", data: "Dana" }],
    insertText: [{ inputType: "insertText", data: "Dana" }],
    "no events": [],
  };
  for (const [shape, events] of Object.entries(shapes)) {
    const p = page();
    for (const [id, v] of [["ctaFirst", "Dana"], ["ctaLast", "Sample"], ["ctaEmail", "dana@example.com"], ["ctaPhone", "8285550123"]]) {
      p.els[id].value = v;
      for (const e of events) p.fire("input", id, e);
    }
    p.type("ctaMessage", LONG);
    assert.equal(p.verdict().note, "", shape);
  }
});

test("a pasted name is the strongest warning, on either form", () => {
  for (const [form, id] of [["cta", "ctaFirst"], ["cta", "ctaLast"], ["hsf", "hsfFirst"], ["hsf", "hsfLast"]]) {
    const p = page();
    p.paste(id, "Sample");
    const v = p.verdict(form);
    assert.equal(v.note, `${SCAM} ${NAME}`, id);
    assert.equal(v.soft, false, "a paste alone never holds a lead");
  }
  const one = page();
  one.paste("ctaFirst", "D");
  assert.equal(one.verdict().note, "", "one character");
  const drop = page();
  drop.paste("ctaFirst", "Dana", { event: false, kind: "insertFromDrop" });
  assert.match(drop.verdict().note, /^LIKELY SCAM:/, "dragged in");
});

test("a pasted name that was typed over no longer counts", () => {
  const p = page();
  p.paste("ctaFirst", "Dana");
  p.els.ctaFirst.value = "J"; // select all, then type
  p.fire("input", "ctaFirst", { inputType: "insertText", data: "J" });
  p.type("ctaFirst", "o");
  assert.equal(p.verdict().note, "");
});

test("a pasted message", () => {
  const p = page();
  p.contact({ message: "" });
  p.paste("ctaMessage", LONG);
  assert.equal(p.verdict().note, `${CHECK} ${PASTED}`);
  assert.equal(p.verdict().soft, false);
  const sell = page();
  sell.paste("hsfProperty", LONG);
  assert.equal(sell.verdict("hsf").note, `${CHECK} ${PASTED}`);
});

test("a pasted link alone is ignored, long or short", () => {
  for (const url of [LINK, "www.example.com/listing/12", "example.com/listing/12-sample-ridge"]) {
    for (const how of [{}, { event: false, data: url }, { event: false }]) {
      const p = page();
      p.paste("ctaMessage", url, how);
      assert.equal(p.verdict().note, "", `${url} ${JSON.stringify(how)}`);
    }
  }
  const p = page();
  p.type("ctaMessage", "Is this one still for sale? ");
  p.paste("ctaMessage", LINK);
  assert.equal(p.verdict().note, "");
});

test("a short paste inside a longer typed message is fine", () => {
  const p = page();
  p.type("ctaMessage", LONG);
  p.paste("ctaMessage", " 12 Sample Ridge Road, Sylva, NC 28779 (the blue one)");
  assert.equal(p.verdict().note, "");
});

test("a message set by software", () => {
  const p = page();
  p.els.ctaMessage.value = LONG;
  p.fire("input", "ctaMessage", { isTrusted: false });
  const v = p.verdict();
  assert.equal(v.note, `${CHECK} ${SOFTWARE}`);
  assert.equal(v.soft, true);
  p.els.ctaMessage.value = "Call me please";
  assert.equal(p.verdict().note, "", "short messages are left alone");
});

test("text already in the box when the script starts is not called software", () => {
  const p = page({ before: { ctaMessage: LONG } });
  assert.equal(p.verdict().note, "");
  assert.equal(p.verdict().soft, false);
});

test("a message that arrived all at once", () => {
  const p = page();
  p.els.ctaMessage.value = LONG;
  p.fire("input", "ctaMessage", { inputType: "insertText", data: LONG });
  p.clock.t += 20000;
  assert.equal(p.verdict().note, `${CHECK} ${AT_ONCE}`);
  assert.equal(p.verdict().soft, true);
});

test("sent too fast", () => {
  const quick = page();
  quick.clock.t = 3000;
  const v = quick.verdict();
  assert.equal(v.note, `${CHECK} Sent 3 seconds after they started.`);
  assert.equal(v.soft, true);
  quick.clock.t = 900;
  assert.match(quick.verdict().note, /Sent 1 second after they started\./);
  quick.clock.t = 4000;
  assert.equal(quick.verdict().note, "");

  const burst = page();
  burst.type("ctaMessage", LONG, 50); // under 5 seconds for 95 characters
  assert.match(burst.verdict().note, /^CHECK THIS LEAD: Sent 5 seconds after they started\.$/);
  const brief = page();
  brief.type("ctaMessage", "Please call me about a cabin.", 50);
  assert.equal(brief.verdict().note, "", "a short message can be quick");
});

test("low and missing reCAPTCHA scores", () => {
  const p = page();
  p.contact();
  assert.equal(p.verdict("cta", 0.2).note, `${CHECK} Google's spam check says this is probably a bot (0.2 out of 1).`);
  assert.match(p.verdict("cta", 0.3).note, /0\.3 out of 1/);
  assert.equal(p.verdict("cta", 0.4).note, "");
  assert.equal(p.verdict("cta", null).note, "", "no score on its own says nothing");
  p.paste("ctaLast", "Sample");
  assert.equal(p.verdict("cta", null).note, `${SCAM} ${NAME} ${NO_SCORE}`);
});

test("a pasted email or phone is only mentioned next to another reason", () => {
  const p = page();
  p.contact({ email: "" });
  p.paste("ctaEmail", "dana@example.com");
  p.paste("ctaPhone", "8285550123");
  assert.equal(p.verdict().note, "");
  p.paste("ctaFirst", "Dana");
  assert.equal(p.verdict().note, `${SCAM} ${NAME} The email and phone number were pasted in too.`);
});

test("land sellers get the owner reminder, with a house they do not", () => {
  const cases = [
    ["Selling Land", "Please call me.", true],
    ["Selling a Home", "I want to sell my vacant land in Jackson County.", true],
    ["Selling a Home", "It is a wooded lot near Sylva.", true],
    ["Selling a Home", "About 4 acres, no house on it.", true],
    ["Selling a Home", "Undeveloped parcel off Sample Road.", true],
    ["Selling a Home", "A 3 bedroom house on 4 acres.", false],
    ["Selling a Home", "Log cabin and a separate parcel.", false],
    ["Selling a Home", "2 acres, 3 beds, 2 baths.", false],
    ["Selling a Home", "I have a lot of questions first.", false],
    ["Buying Land", "I want 4 acres of vacant land.", false],
    ["", "I want 4 acres of vacant land.", false],
  ];
  for (const [type, message, land] of cases) {
    const p = page();
    p.contact({ type, message });
    assert.equal(p.verdict().note, land ? `${LAND} ${OWNER}` : "", `${type}: ${message}`);
  }
  const sell = page();
  sell.type("hsfProperty", "Raw land, about 6 acres, creek frontage.");
  assert.equal(sell.verdict("hsf").note, `${LAND} ${OWNER}`);
  sell.paste("hsfFirst", "Dana");
  assert.equal(sell.verdict("hsf").note, `${SCAM} ${NAME} ${OWNER}`);
});

test("clearing a field starts it over", () => {
  const p = page();
  p.paste("ctaFirst", "Dana");
  p.clear("ctaFirst");
  p.type("ctaFirst", "Dana");
  assert.equal(p.verdict().note, "");
});

test("one paste is counted once, however it is reported", () => {
  for (const how of [{}, { data: "x".repeat(30) }, { event: false }, { event: false, data: "x".repeat(30) }]) {
    const p = page();
    p.type("ctaMessage", "y".repeat(50));
    p.paste("ctaMessage", "x".repeat(30), how);
    assert.equal(p.g._lcFields.ctaMessage.pasted, 30, JSON.stringify(how));
    p.paste("ctaMessage", "x".repeat(30), how);
    assert.equal(p.g._lcFields.ctaMessage.pasted, 60, "a second paste adds up");
  }
});

test("only counts and flags are kept, never the text", () => {
  const p = page();
  p.contact({ message: LONG });
  p.paste("ctaMessage", "SECRET pasted words");
  for (const s of Object.values(p.g._lcFields))
    for (const [k, v] of Object.entries(s)) assert.ok(v === null || typeof v !== "string", k);
});

test("nothing a person reads has an em or en dash", () => {
  const notes = [];
  for (const score of [null, 0.1, 0.9]) for (const type of ["", "Selling Land"]) {
    const a = page();
    a.els.ctaType.value = type; a.els.ctaMessage.value = LONG;
    a.paste("ctaFirst", "Dana"); a.paste("ctaEmail", "dana@example.com"); a.paste("ctaPhone", "8285550123");
    a.clock.t = 1000;
    const b = page(); b.paste("ctaMessage", LONG);
    const c = page(); c.els.ctaMessage.value = LONG; c.fire("input", "ctaMessage", { inputType: "insertText" });
    for (const p of [a, b, c]) notes.push(p.verdict("cta", score).note);
  }
  for (const hard of [true, false]) { const m = holdEmail({ first_name: "Dana" }, { hard, soft: true, score: 0.1 }); notes.push(m.subject, m.text); }
  assert.ok(notes.every((n) => n.length > 0));
  for (const n of notes) assert.doesNotMatch(n, /[\u2013\u2014]/);
});

test("the sender asks lead-check, then saves the lead, then pushes it", async () => {
  const p = page();
  p.contact();
  assert.equal((await p.send()).held, false);
  assert.deepEqual(p.calls.order, ["lead-check", "insert", "fub-push"]);
  assert.deepEqual(p.tokens, [{ key: p.g.RECAPTCHA_SITE_KEY, action: "lead_form" }]);
  const [ask] = p.posts("lead-check");
  assert.equal(ask.url, "https://project.test/functions/v1/lead-check");
  assert.equal(ask.headers.Authorization, "Bearer anon");
  assert.equal(ask.headers.apikey, "anon");
  assert.deepEqual(Object.keys(ask.body).sort(), ["hard", "lead", "soft", "token"]);
  assert.equal(ask.body.lead.message, "original");
  assert.equal(p.calls.insert[0].message, "original", "no note, no change");
});

test("the note goes on top of the saved and the pushed message", async () => {
  const p = page({ answer: { status: "ok", score: 0.2, held: false } });
  p.contact({ first: "" });
  p.paste("ctaFirst", "Dana");
  await p.send();
  const want = `${SCAM} ${NAME} Google's spam check says this is probably a bot (0.2 out of 1).\n\noriginal`;
  assert.equal(p.calls.insert[0].message, want);
  assert.equal(p.posts("fub-push")[0].body.message, want);
});

test("a held lead is still saved, but not pushed", async () => {
  const p = page({ answer: { status: "ok", score: 0.1, held: true } });
  p.contact();
  p.els.ctaSubject.value = "x";
  assert.equal((await p.send()).held, true);
  assert.equal(p.posts("lead-check")[0].body.hard, true);
  assert.equal(p.calls.insert.length, 1);
  assert.equal(p.posts("fub-push").length, 0);
});

test("a script-driven browser is a hard signal", () => {
  assert.equal(page({ webdriver: true }).verdict().hard, true);
  assert.match(page({ webdriver: true }).verdict().note, /^LIKELY BOT: A script was running the browser\./);
  assert.equal(page().verdict().hard, false);
});

test("whatever goes wrong with the check, the lead is saved and pushed", async () => {
  const hang = (opts) => new Promise((_, no) => opts.signal.addEventListener("abort", () => no(new Error("aborted"))));
  const cases = {
    "404 (not deployed)": { fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({ held: true }) }) },
    "network error": { fetchImpl: async () => { throw new TypeError("Failed to fetch"); } },
    timeout: { fetchImpl: hang },
    "not JSON": { fetchImpl: async () => ({ ok: true, json: async () => JSON.parse("<html>") }) },
    "empty answer": { answer: null },
    "held is not true": { answer: { held: "true" } },
    "no grecaptcha": { recaptcha: "missing" },
    "grecaptcha rejects": { recaptcha: "rejects" },
    "grecaptcha hangs": { recaptcha: "hangs" },
    "insert throws": { insert: () => { throw new Error("db"); } },
    "insert refused": { insert: () => ({ error: { message: "no" } }) },
  };
  for (const [name, opts] of Object.entries(cases)) {
    const p = page(opts);
    p.contact();
    assert.equal((await p.send()).held, false, name);
    assert.equal(p.calls.insert.length, 1, name);
    assert.equal(p.posts("fub-push").length, 1, name);
    if (/grecaptcha/.test(name)) assert.equal(p.posts("lead-check")[0].body.token, null, name);
    if (name === "timeout") assert.deepEqual(p.timers, [3000, 5000]);
  }
});

test("a signed-in admin's lead is saved but not pushed, as before", async () => {
  const p = page({ admin: true });
  p.contact();
  assert.equal((await p.send()).held, false);
  assert.equal(p.calls.insert.length, 1);
  assert.equal(p.posts("fub-push").length, 0);
});

test("both forms look the same to the visitor and to GA4 tell held from sent", async () => {
  for (const held of [false, true]) {
    const p = page({ answer: { status: "ok", score: 0.1, held } });
    p.contact({ type: "Buying a Home" });
    await p.g.submitConsultation(p.button);
    assert.equal(p.button.textContent, "Message Sent!");
    assert.equal(p.button.disabled, false);
    assert.deepEqual(p.calls.gtag, [held ? "lead_held" : "qualify_lead"]);
    assert.match(p.calls.insert[0].message, /Buying a Home: Please call me about a cabin\.$/);
    assert.equal(p.posts("fub-push").length, held ? 0 : 1);

    const s = page({ answer: { status: "ok", score: 0.9, held } });
    s.type("hsfFirst", "Dana"); s.type("hsfLast", "Sample"); s.type("hsfEmail", "dana@example.com");
    await s.g.submitSellForm();
    assert.equal(s.button.textContent, "Sent!");
    assert.deepEqual(s.calls.gtag, [held ? "lead_held" : "qualify_lead"]);
    assert.equal(s.calls.insert.length, 1);
    assert.equal(s.posts("fub-push").length, held ? 0 : 1);
  }
});

test("chat: only real pastes count, and each message starts over", () => {
  const p = page();
  const box = p.els.chatInput;
  const take = () => { const r = p.g._lcChatPasted(box.value); box.value = ""; return r; };
  p.type("chatInput", "Do you have anything near Sylva?");
  assert.equal(take(), false, "typed");
  p.paste("chatInput", "I own a parcel and want to sell it fast");
  assert.equal(take(), true, "pasted");
  p.type("chatInput", "Thanks, call me");
  assert.equal(take(), false, "state was reset");
  p.paste("chatInput", LINK);
  assert.equal(take(), false, "a link");
  p.type("chatInput", LONG);
  p.paste("chatInput", " 12 Sample Ridge Road");
  assert.equal(take(), false, "a short paste in a longer message");
  p.paste("chatInput", "I own a parcel and want to sell it fast");
  box.value = "What is my home worth today?"; // a chip replaces the text in code
  assert.equal(take(), false, "a chip");
});

test("chat: a pasted message puts a warning above the transcript", async () => {
  for (const pasted of [false, true]) {
    const p = page();
    p.g._chatPasted = pasted;
    p.g.tryPushChatLead();
    await new Promise((r) => setTimeout(r, 5));
    const top = pasted ? `${CHECK} They pasted text into the chat instead of typing it.\n\n` : "";
    assert.equal(p.calls.insert[0].message, `${top}--- Chat Transcript ---`);
  }
});

test("the honeypots are in the page, off screen, and not named like an autofill field", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  for (const id of ["ctaSubject", "hsfSubject"]) {
    const tag = html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))?.[0] || "";
    for (const bit of ['class="chat-hp"', 'tabindex="-1"', 'autocomplete="off"', 'aria-hidden="true"']) assert.ok(tag.includes(bit), `${id} ${bit}`);
    assert.doesNotMatch(tag, /name="[^"]*(name|email|url|website|company|address|phone)/i);
  }
});

// -- server --
const ENV = { recaptchaSecret: "s3cret&x", resendKey: "key", from: "Site <site@example.com>", to: "owner@example.com" };
const LEAD = { first_name: "Dana", last_name: "Sample", email: "dana@example.com", phone: "", message: "Hello there" };
function google(verdict, mail = 200) {
  const sent = [];
  const fn = async (url, opts) => {
    sent.push({ url, body: opts.body });
    if (url.includes("siteverify")) { if (verdict instanceof Error) throw verdict; return Response.json(verdict); }
    if (mail instanceof Error) throw mail;
    return Response.json({}, { status: mail });
  };
  fn.sent = sent;
  fn.mails = () => sent.filter((s) => s.url.includes("resend")).map((s) => JSON.parse(s.body));
  return fn;
}
const ok = (score) => ({ success: true, score, action: "lead_form" });

test("hold rules", () => {
  const cases = [
    [true, false, null, true], [true, false, 0.9, true],
    [false, true, 0.1, true], [false, true, 0, true], [false, true, 0.2, false],
    [false, false, 0, false], [false, true, null, false],
  ];
  for (const [hard, soft, score, want] of cases) assert.equal(shouldHold({ hard, soft, score }), want, JSON.stringify({ hard, soft, score }));
});

test("reading Google's answer", () => {
  assert.deepEqual(readVerdict(ok(0.7)), { status: "ok", score: 0.7 });
  assert.deepEqual(readVerdict({ success: true, score: 0 }), { status: "ok", score: 0 });
  assert.deepEqual(readVerdict({ success: true, score: 0.9, action: "chat_message" }), { status: "failed", score: null });
  assert.deepEqual(readVerdict({ success: false }), { status: "failed", score: null });
  assert.deepEqual(readVerdict(null), { status: "failed", score: null });
});

test("a held lead is emailed in full, and the token is sent URL-encoded", async () => {
  const net = google(ok(0.1));
  assert.deepEqual(await checkLead({ token: "a+b&c", hard: false, soft: true, lead: LEAD }, ENV, net), { status: "ok", score: 0.1, held: true });
  assert.equal(net.sent[0].body, "secret=s3cret%26x&response=a%2Bb%26c");
  const [mail] = net.mails();
  assert.equal(mail.subject, "Held as likely spam: website form");
  assert.deepEqual([mail.from, mail.to, mail.html], [ENV.from, [ENV.to], undefined]);
  for (const bit of ["Dana Sample", "dana@example.com", "Hello there", "0.1 out of 1", "not texted to you and not added to AFK Broker"]) assert.ok(mail.text.includes(bit), bit);
});

test("a normal lead sends no email", async () => {
  const net = google(ok(0.9));
  assert.deepEqual(await checkLead({ token: "t", hard: false, soft: true, lead: LEAD }, ENV, net), { status: "ok", score: 0.9, held: false });
  assert.equal(net.mails().length, 0);
});

test("no accepted email means not held", async () => {
  const body = { token: "t", hard: true, soft: true, lead: LEAD };
  assert.equal((await checkLead(body, ENV, google(ok(0.1), 422))).held, false);
  assert.equal((await checkLead(body, ENV, google(ok(0.1), new Error("down")))).held, false);
  assert.equal((await checkLead(body, { ...ENV, resendKey: "" }, google(ok(0.1)))).held, false);
});

test("no secret, no token or no Google: no score, and only a hard signal holds", async () => {
  const soft = { token: "t", hard: false, soft: true, lead: LEAD };
  const none = { status: "unavailable", score: null };
  const net = google(ok(0.1));
  assert.deepEqual(await checkLead(soft, { ...ENV, recaptchaSecret: "" }, net), { ...none, held: false });
  assert.deepEqual(await checkLead({ ...soft, token: null }, ENV, net), { ...none, held: false });
  assert.equal(net.sent.length, 0);
  assert.deepEqual(await checkLead(soft, ENV, google(new Error("timeout"))), { ...none, held: false });
  assert.deepEqual(await checkLead({ ...soft, hard: true }, { ...ENV, recaptchaSecret: "" }, net), { ...none, held: true });
});

test("long fields are clipped in the email", () => {
  assert.equal(clip(null, 5), "");
  assert.equal(clip("abcdef", 5), "abcde...");
  const { text } = holdEmail({ first_name: "n".repeat(900), message: "m".repeat(9000) }, { hard: true, soft: false, score: null });
  assert.equal(text.match(/n{100,}/)[0].length, 200);
  assert.equal(text.match(/m{100,}/)[0].length, 5000);
});
