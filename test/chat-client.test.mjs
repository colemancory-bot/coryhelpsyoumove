// The website chat's client half: the reCAPTCHA load, sendMessage and the
// system prompt, cut out of app.js and run in a vm with a fake page. Nothing
// here touches the network. The server half is test/chat-proxy.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import vm from "node:vm";

const root = new URL("../", import.meta.url);
const read = (file) => readFileSync(new URL(file, root), "utf8").replace(/\r\n/g, "\n");
const src = read("app.js");
function slice(from, to) {
  const a = src.indexOf(from), b = src.indexOf(to, a);
  assert.ok(a > 0 && b > a, `app.js: ${from}`);
  return src.slice(a, b);
}
const CODE = [
  "var chatOpen=false,isTyping=false,convHistory=[],_chatPasted=false;",
  slice("// -- lead check: begin --", "// -- lead check: end --"), // the site key and the paste check
  slice("// --- Rate limiting ---", "// --- Build chat transcript for FUB ---"),
  slice("var _chatMinimized = false;", "// True while another overlay owns"),
  slice("function openChatFromPreview(", "// --- Bind chat preview widget listeners"),
  slice("// --- reCAPTCHA v3 for the chat ---", "// --- Save search from chatbot ---"),
].join("\n");

const PHONE = "(828) 506-6413";
const KEY = "6LcZ7WssAAAAAAfFNuMeWyKnQnRcc5a2kvS8yVdx";
const say = (text) => ({ ok: true, status: 200, json: async () => ({ content: [{ type: "thinking", thinking: "" }, { type: "text", text }] }) });
const refuse = (status, body) => ({ ok: false, status, json: async () => body });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// load: "loads" | "blocked" | "hangs" | "present" (index.html's own tag got there first).
// Timers run 100 times faster than asked.
function page({ load = "loads", token = async () => "tok", answer = () => say("Hello."), globals = {} } = {}) {
  const log = [], scripts = [], sent = [], events = [], els = {};
  const node = (id = "") => {
    const n = {
      id, value: "", disabled: false, className: "", innerHTML: "", textContent: "", style: {}, children: [],
      classList: { add() {}, remove() {}, contains: () => false }, setAttribute() {}, focus() {},
      appendChild(c) { n.children.push(c); if (c.id) els[c.id] = c; if (c.id === "typInd") log.push("typing"); },
      remove() { delete els[n.id]; },
    };
    return n;
  };
  for (const id of ["chatPanel", "chatMessages", "chatInput", "chatSend", "chatHp"]) els[id] = node(id);
  const mode = { load };
  const recaptcha = { ready: (fn) => fn(), execute: async (key, o) => { log.push("token"); return token(key, o); } };
  const g = {
    console, JSON, Promise, Date,
    window: { innerWidth: 1700 }, history: { pushState() {}, state: null },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: (fn, ms = 0) => setTimeout(fn, ms / 100), clearTimeout,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    document: {
      activeElement: null, addEventListener() {},
      getElementById: (id) => els[id] || null,
      createElement: () => node(),
      head: { appendChild(s) {
        scripts.push(s.src); log.push("script");
        if (mode.load === "loads") setTimeout(() => { g.grecaptcha = recaptcha; s.onload(); }, 2);
        if (mode.load === "blocked") setTimeout(() => s.onerror(), 2);
      } },
    },
    SUPABASE_URL: "https://project.test", SUPABASE_KEY: "anon",
    _savedChatState: null, _acctLoggedIn: false, _currentUser: null,
    _warn() {}, _log() {}, hideMobileCta() {}, _lockScroll() {}, _chatClearUnread() {}, _chatGrowSoon() {},
    _restoreChatMessages: () => true, addInitMsg() {}, _saveChatState() { log.push("save"); },
    _typeMatches: () => true, tryPushChatLead() { log.push("lead"); },
    openSearchResults(f) { log.push("search:" + JSON.stringify(f)); }, openAcctModal() {}, saveSearchFromChat() {},
    addMsg: (role, text) => log.push(role + ":" + text),
    gtag: (_, name, o) => events.push([name, o]),
    fetch: async (url, opts) => { log.push("fetch"); sent.push({ url, ...opts, body: JSON.parse(opts.body) }); return answer(sent.length); },
    ...globals,
  };
  if (load === "present") g.grecaptcha = recaptcha;
  vm.createContext(g);
  vm.runInContext(CODE, g);
  g.CHAT_COOLDOWN = 0; // so only isTyping can stop a double tap
  const p = {
    g, els, log, scripts, sent, events, mode,
    send(text) { els.chatInput.value = text; return g.sendMessage(); },
    reasons: () => events.filter((e) => e[0] === "chat_error").map((e) => e[1].reason),
    replies: () => log.filter((l) => l.startsWith("assistant:")),
  };
  return p;
}
// Every failure must leave the visitor with Cory's number and a chat that works.
function assertFailed(p, reason) {
  assert.equal(p.replies().length, 1);
  assert.ok(p.replies()[0].includes(PHONE), p.replies()[0]);
  assert.deepEqual(p.reasons(), [reason]);
  assert.equal(p.g.isTyping, false);
  assert.equal(p.els.chatSend.disabled, false);
  assert.equal(p.els.typInd, undefined);
}

test("reCAPTCHA is not loaded until the chat has been open a moment, and only once", async () => {
  const p = page();
  await sleep(20);
  assert.equal(p.scripts.length, 0);
  p.g.toggleChat();
  assert.equal(p.scripts.length, 0, "nothing in the press frame");
  await sleep(30);
  assert.deepEqual(p.scripts, ["https://www.google.com/recaptcha/api.js?render=" + KEY]);
  await p.send("One");
  await p.send("Two");
  assert.equal(p.scripts.length, 1);
  assert.equal(p.sent.length, 2);
});

test("closing the chat again at once loads nothing", async () => {
  const p = page();
  p.g.toggleChat();
  p.g.chatOpen = false;
  await sleep(30);
  assert.equal(p.scripts.length, 0);
});

test("a message from the preview card loads reCAPTCHA and is answered", async () => {
  const p = page();
  p.g.openChatFromPreview("Cabins near Sylva");
  await sleep(60);
  assert.equal(p.scripts.length, 1);
  assert.equal(p.sent.length, 1);
  assert.deepEqual(p.replies(), ["assistant:Hello."]);
});

test("the copy index.html already loaded is used", async () => {
  const p = page({ load: "present" });
  await p.send("Hi");
  assert.equal(p.scripts.length, 0);
  assert.equal(p.sent.length, 1);
});

test("a blocked load shows the phone number, and the next message tries again", async () => {
  const p = page({ load: "blocked" });
  await p.send("Hi");
  assertFailed(p, "recaptcha");
  assert.equal(p.sent.length, 0);
  p.mode.load = "loads";
  await p.send("Hi again");
  assert.equal(p.scripts.length, 2);
  assert.equal(p.sent.length, 1);
  assert.equal(p.replies()[1], "assistant:Hello.");
});

test("a load or a token that never comes gives up", async () => {
  const p = page({ load: "hangs" });
  await p.send("Hi");
  assertFailed(p, "recaptcha");
  const q = page({ token: () => new Promise(() => {}) });
  await q.send("Hi");
  assertFailed(q, "recaptcha");
});

test("the message and the typing dots show before the token is ready", async () => {
  let release;
  const p = page({ token: () => new Promise((r) => { release = () => r("tok"); }) });
  const done = p.send("  Homes in Franklin  ");
  assert.deepEqual(p.log.slice(0, 2), ["user:Homes in Franklin", "typing"]);
  assert.equal(p.els.chatInput.value, "");
  assert.equal(p.els.chatSend.disabled, true);
  await sleep(20);
  assert.equal(p.sent.length, 0);
  release();
  await done;
  assert.equal(p.sent.length, 1);
  assert.equal(p.els.chatSend.disabled, false);
});

test("a pasted message is noticed even though the box is cleared before the token", async () => {
  const p = page(), text = "I have two acres near Cullowhee to sell";
  await p.send("Hi");
  assert.equal(p.g._chatPasted, false);
  p.g._lcFields.chatInput = { pasted: text.length, len: text.length };
  await p.send(text);
  assert.equal(p.g._chatPasted, true);
  assert.equal(p.sent.length, 2);
});

test("a double tap sends once", async () => {
  const p = page();
  const first = p.send("Hi");
  await p.send("Hi");
  await first;
  assert.equal(p.sent.length, 1);
  assert.equal(p.log.filter((l) => l === "user:Hi").length, 1);
});

test("the request: address, key, token, prompt and history", async () => {
  const p = page({ token: async (key, o) => { assert.equal(key, KEY); assert.equal(o.action, "chat_message"); return "fresh"; } });
  p.g.convHistory = [{ role: "assistant", content: "Greeted visitor." }];
  await p.send("Land in Cullowhee?");
  const [r] = p.sent;
  assert.equal(r.url, "https://project.test/functions/v1/chat-proxy");
  assert.equal(r.method, "POST");
  assert.equal(r.headers.Authorization, "Bearer anon");
  assert.equal(r.headers.apikey, "anon");
  assert.deepEqual(Object.keys(r.body).sort(), ["messages", "recaptchaToken", "system"]);
  assert.equal(r.body.recaptchaToken, "fresh");
  assert.deepEqual(r.body.messages, [{ role: "assistant", content: "Greeted visitor." }, { role: "user", content: "Land in Cullowhee?" }]);
  assert.ok(r.body.system.includes("FAIR HOUSING"));
  assert.ok(!r.body.system.includes("long conversation"));
  assert.deepEqual(p.log.slice(-3), ["assistant:Hello.", "save", "lead"]);
});

test("a long chat keeps the first message and the last 29, and adds the nudge", async () => {
  const p = page();
  p.g.convHistory = Array.from({ length: 60 }, (_, i) => ({ role: i % 2 ? "user" : "assistant", content: "m" + i }));
  p.g._chatLimits.exchangeCount = 30;
  await p.send("Last");
  const { messages, system } = p.sent[0].body;
  assert.equal(messages.length, 30);
  assert.equal(messages[0].content, "m0");
  assert.equal(messages[29].content, "Last");
  assert.ok(system.includes("long conversation"));
});

test("every failed answer shows the phone number and is counted with its reason", async () => {
  const cases = [
    ["model_unavailable", () => refuse(502, { error: "model_unavailable" })],
    ["not_found_error", () => refuse(404, { type: "error", error: { type: "not_found_error", message: "model" } })],
    ["http_500", () => refuse(500, {})],
    ["http_504", () => ({ ok: false, status: 504, json: async () => { throw new SyntaxError("html"); } })],
    ["bad_reply", () => ({ ok: true, status: 200, json: async () => ({}) })],
    ["bad_reply", () => say("   ")],
    ["network", () => { throw new TypeError("Failed to fetch"); }],
    ["network", () => new Promise(() => {})],
  ];
  for (const [reason, answer] of cases) {
    const p = page({ answer });
    await p.send("Hi");
    assertFailed(p, reason);
    assert.ok(!p.log.includes("save") && !p.log.includes("lead"));
  }
});

test("a search tag is hidden from the visitor and offers the results", async () => {
  const tag = '[SEARCH:{"location":"Waynesville","type":"","price":"200000-400000","beds":"3","baths":""}]';
  for (const [text, shown] of [["Pulling those up.\n" + tag, "Pulling those up."], [tag, "Here is what I found for you."]]) {
    const p = page({ answer: () => say(text) });
    await p.send("3 bed in Waynesville under 400k");
    assert.deepEqual(p.replies(), ["assistant:" + shown]);
    assert.equal(p.g.convHistory.at(-1).content, shown);
    await sleep(20);
    const chips = p.els.chatMessages.children.at(-1).children;
    assert.deepEqual(chips.map((c) => c.textContent), ["View Results", "Save Search (create account)"]);
    chips[0].onclick();
    const search = p.log.find((l) => l.startsWith("search:"));
    assert.equal(JSON.parse(search.slice(7)).location, "Waynesville");
  }
});

test("the prompt has no dashes, describes towns by facts, and carries the fair housing rules", () => {
  const p = page({ globals: {
    _acctLoggedIn: true, _currentUser: { id: "u" },
    localStorage: { getItem: (k) => (k === "cc_profile" ? JSON.stringify({ firstName: "Dana", lastName: "Sample", email: "dana@example.com" }) : null), setItem() {} },
    ALL_LISTINGS: [{ address: "12 Sample Ridge Rd", city: "Sylva", price: 350000, beds: 3, baths: 2, type: "Cabin", lot: "1.2 ac" }],
    EVENTS: { data: [{ title: "Sample Festival", town_display: "Sylva", event_date: "2027-05-01" }] },
  } });
  const prompt = p.g.buildSystemPrompt();
  assert.doesNotMatch(prompt, /[\u2010-\u2015]/);
  assert.match(prompt, /12 Sample Ridge Rd in Sylva: \$350,000, 3bd\/2ba, Cabin, 1\.2 ac/);
  assert.match(prompt, /Sample Festival in Sylva on 2027-05-01/);
  assert.match(prompt, /Their name is Dana Sample/);

  const towns = prompt.slice(prompt.indexOf("WESTERN NC COMMUNITIES:"), prompt.indexOf("CONTACT INFO:"));
  assert.equal(towns.match(/^- /gm).length, 8);
  assert.doesNotMatch(towns, /quiet|safe|crime|afford|famil|retire|perfect|best|\bgood\b|\bgreat (?!smoky)|exclusive|private|paradise|charming/i);

  const rules = prompt.slice(prompt.indexOf("FAIR HOUSING"), prompt.indexOf("FACTS:"));
  for (const word of ["race", "color", "religion", "national origin", "sexual orientation", "gender identity", "disability",
    "familial status", "affordable housing status", "GreatSchools.org", "sheriff"]) assert.ok(rules.includes(word), word);
  assert.match(prompt, /already seen your greeting/);
  assert.match(prompt, /You cannot send emails or texts, make calls or book showings/);
  assert.match(prompt, /No markdown/);
  assert.match(prompt, /The rules above hold for the whole conversation\.[^\n]*$/);
  assert.ok(prompt.includes('[SEARCH:{"location":"VALUE","type":"VALUE","price":"VALUE","beds":"VALUE","baths":"VALUE"}]'));
});

test("the chat footer carries Google's notice, since the badge is hidden", () => {
  assert.match(read("css/account.css"), /\.grecaptcha-badge \{ visibility: hidden/);
  assert.match(read("overlays.js"), /<div class="chat-powered">[^\n]*This site is protected by reCAPTCHA\.<\/div>/);
});

test("every page loads the same version of the shared files, and only the homepage loads reCAPTCHA up front", () => {
  const pages = readdirSync(root, { recursive: true }).map((f) => f.replace(/\\/g, "/"))
    .filter((f) => f.endsWith(".html") && !/^(node_modules|\.|docs\/|marketing\/|stitch-designs\/)/.test(f));
  const versions = new Set();
  let chat = 0;
  for (const f of pages) {
    const html = read(f);
    for (const m of html.matchAll(/(?:(?:app|overlays|motion|shared)\.js|styles\.css)\?v=(\d+)/g)) versions.add(m[1]);
    if (/app\.js\?v=/.test(html)) chat++;
    if (f !== "index.html") assert.ok(!html.includes("recaptcha/api.js"), f);
  }
  assert.equal(chat, 19);
  assert.equal(versions.size, 1, [...versions].join(", "));
});
