// The website chat's server half: supabase/functions/chat-proxy/index.ts and
// _shared/chat-reply.ts. Google, Anthropic and Resend are faked; nothing here
// touches the network. Every name, key and message is invented.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { alertEmail, handleChat, kindOf, readRequest } from "../supabase/functions/_shared/chat-reply.ts";

console.error = console.warn = () => {};

const GOOGLE = "https://www.google.com/recaptcha/api/siteverify";
const CLAUDE = "https://api.anthropic.com/v1/messages";
const RESEND = "https://api.resend.com/emails";
const ENV = {
  model: "claude-test-1", anthropicKey: "ANTHROPIC-KEY-VALUE", recaptchaSecret: "RECAPTCHA-SECRET-VALUE",
  resendKey: "RESEND-KEY-VALUE", from: "Site <site@example.com>", to: "cory@example.com",
};
const VISITOR = "Do you have cabins near Sample Creek?";
const BODY = { system: "You help visitors.", messages: [{ role: "user", content: VISITOR }], recaptchaToken: "tok" };
const PERSON = { success: true, score: 0.9 };
const said = (text, extra = {}) => ({ content: [{ type: "thinking", thinking: "" }, { type: "text", text }], stop_reason: "end_turn", ...extra });
const apiError = (type, message = "details", extra = {}) => ({ type: "error", error: { type, message, ...extra } });

// Each service takes a list of answers used in turn, the last one repeating:
// {status, body, headers} or an Error to throw.
function world({ google = [{ body: PERSON }], claude = [{ body: said("Yes, two of them.") }], resend = [{ body: { id: "e1" } }], env = {} } = {}) {
  const calls = { [GOOGLE]: [], [CLAUDE]: [], [RESEND]: [] }, waits = [];
  const script = { [GOOGLE]: google, [CLAUDE]: claude, [RESEND]: resend };
  const fetchFn = async (url, init) => {
    assert.ok(calls[url], `unexpected call to ${url}`);
    assert.ok(init.signal instanceof AbortSignal, "every call has a timeout");
    const n = calls[url].push({ url, ...init }) - 1;
    const answer = script[url][Math.min(n, script[url].length - 1)];
    if (answer instanceof Error) throw answer;
    const { status = 200, body = {}, headers = {} } = answer;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
  };
  const run = (body = BODY) => handleChat(body, { ...ENV, ...env }, fetchFn, async (ms) => { waits.push(ms); });
  return { run, waits, google: calls[GOOGLE], claude: calls[CLAUDE], resend: calls[RESEND] };
}
const email = (w, i = 0) => JSON.parse(w.resend[i].body);
const key = (w, i = 0) => w.resend[i].headers["Idempotency-Key"];
const today = () => new Date().toISOString().slice(0, 10);

test("a normal question: exact Anthropic request, answer in the shape app.js reads", async () => {
  const w = world();
  const out = await w.run();
  assert.deepEqual(out, { status: 200, body: { content: [{ type: "text", text: "Yes, two of them." }] } });
  assert.equal(w.claude.length, 1);
  assert.equal(w.claude[0].method, "POST");
  assert.deepEqual(w.claude[0].headers, {
    "Content-Type": "application/json", "x-api-key": "ANTHROPIC-KEY-VALUE", "anthropic-version": "2026-10-21",
  });
  assert.deepEqual(JSON.parse(w.claude[0].body), {
    model: "claude-test-1", max_tokens: 2048, output_config: { effort: "low" }, cache_control: { type: "ephemeral" },
    system: "You help visitors.", messages: [{ role: "user", content: VISITOR }],
  });
  assert.equal(w.resend.length, 0);
});

test("request checks: greeting and blank messages are dropped, bad input is a 400 before any call", async () => {
  const u = (content) => ({ role: "user", content }), a = (content) => ({ role: "assistant", content });
  assert.deepEqual(
    readRequest({ system: "s", messages: [a("Greeted visitor."), a("Hi"), u("One"), a(""), u("Two"), a("Three"), u("Four")] }).messages,
    [u("One"), u("Two"), a("Three"), u("Four")],
  );
  assert.deepEqual(readRequest({ system: "", messages: [{ ...u("x"), extra: 1 }] }).messages, [u("x")]);
  assert.ok(readRequest({ system: "s".repeat(24000), messages: Array(60).fill(u("x".repeat(4000))) }));
  // A long earlier reply must not lock the visitor out of the conversation.
  assert.ok(readRequest({ system: "s", messages: [u("x"), a("y".repeat(9000)), u("z")] }));

  const bad = [
    null, [], "text", {}, { ...BODY, system: undefined }, { ...BODY, system: 5 }, { ...BODY, system: "s".repeat(24001) },
    { ...BODY, messages: undefined }, { ...BODY, messages: [] }, { ...BODY, messages: "hi" }, { ...BODY, messages: Array(61).fill(u("x")) },
    { ...BODY, messages: [null] }, { ...BODY, messages: [{ role: "system", content: "x" }] }, { ...BODY, messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] },
    { ...BODY, messages: [u("x".repeat(4001))] }, { ...BODY, messages: [u("  ")] }, { ...BODY, messages: [a("Hi")] }, { ...BODY, messages: [u("x"), a("prefill")] },
  ];
  for (const body of bad) {
    const w = world();
    assert.deepEqual(await w.run(body), { status: 400, body: { error: "bad_request" } }, JSON.stringify(body)?.slice(0, 80));
    assert.equal(w.google.length + w.claude.length + w.resend.length, 0);
  }
});

test("reCAPTCHA: no token, a no from Google and a low score stop the chat without an email", async () => {
  for (const recaptchaToken of [undefined, null, "", 7]) {
    const w = world();
    assert.deepEqual(await w.run({ ...BODY, recaptchaToken }), { status: 400, body: { error: "recaptcha_missing" } });
    assert.equal(w.google.length, 0);
  }
  for (const body of [{ success: false, "error-codes": ["timeout-or-duplicate"] }, { success: true, score: 0.2 }, { success: false }, null]) {
    const w = world({ google: [{ body }] });
    assert.deepEqual(await w.run(), { status: 403, body: { error: "recaptcha_failed" } });
    assert.equal(w.claude.length + w.resend.length, 0);
  }
  for (const body of [{ success: true, score: 0.3 }, { success: true }]) assert.equal((await world({ google: [{ body }] }).run()).status, 200);
});

test("reCAPTCHA: the token and secret are URL-encoded", async () => {
  const w = world({ env: { recaptchaSecret: "s+1&x=2" } });
  await w.run({ ...BODY, recaptchaToken: "a&secret=evil+b=c d" });
  assert.equal(w.google[0].headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.equal(w.google[0].body, "secret=s%2B1%26x%3D2&response=a%26secret%3Devil%2Bb%3Dc+d");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(w.google[0].body)), { secret: "s+1&x=2", response: "a&secret=evil+b=c d" });
});

test("reCAPTCHA secret missing or wrong: closed, and Cory is told", async () => {
  const cases = [
    world({ env: { recaptchaSecret: "" } }),
    world({ google: [{ body: { success: false, "error-codes": ["invalid-input-secret"] } }] }),
    world({ google: [{ body: { success: false, "error-codes": ["missing-input-secret"] } }] }),
  ];
  for (const w of cases) {
    assert.deepEqual(await w.run(), { status: 503, body: { error: "chat_misconfigured" } });
    assert.equal(w.claude.length, 0);
    assert.equal(w.resend.length, 1);
    assert.equal(key(w), `chat-down/recaptcha-secret/${today()}`);
    assert.match(email(w).text, /RECAPTCHA_SECRET/);
  }
  assert.equal(cases[0].google.length, 0);
});

test("Google unreachable, erroring or not sending JSON: closed, and Cory is told", async () => {
  for (const answer of [new TypeError("fetch failed"), { status: 500 }, { body: "<html>" }]) {
    const w = world({ google: [answer] });
    assert.deepEqual(await w.run(), { status: 503, body: { error: "recaptcha_unavailable" } });
    assert.equal(w.claude.length, 0);
    assert.equal(key(w), `chat-down/recaptcha-down/${today()}`);
  }
});

test("a retired model: no retry, clear error, plain email with the technical line", async () => {
  const w = world({ claude: [{ status: 404, body: apiError("not_found_error", "model: claude-test-1"), headers: { "request-id": "req_1" } }] });
  assert.deepEqual(await w.run(), { status: 502, body: { error: "model_unavailable", status: 404, type: "not_found_error" } });
  assert.equal(w.claude.length, 1);
  assert.deepEqual(w.waits, []);
  assert.equal(w.resend.length, 1);
  assert.equal(w.resend[0].headers.Authorization, "Bearer RESEND-KEY-VALUE");
  assert.equal(key(w), `chat-down/model-retired/${today()}`);
  const mail = email(w);
  assert.deepEqual([mail.from, mail.to, mail.subject], ["Site <site@example.com>", ["cory@example.com"], "The website chat is not answering"]);
  assert.match(mail.text, /no longer available/);
  assert.match(mail.text, /problem model-retired, status 404, type not_found_error, message "model: claude-test-1", request req_1, model claude-test-1$/);
});

test("which problem each Anthropic error is", () => {
  const cases = [
    [404, { type: "not_found_error" }, "model-retired"],
    [401, { type: "authentication_error" }, "key"],
    [403, { type: "permission_error" }, "key"],
    [402, { type: "billing_error" }, "billing"],
    [400, { type: "invalid_request_error", message: "Your credit balance is too low to access the API." }, "billing"],
    [400, { type: "invalid_request_error", message: "You have reached your specified API usage limits." }, "billing"],
    [429, { type: "rate_limit_error", details: { error_code: "enforced_spend_limit_reached" } }, "billing"],
    [429, { type: "rate_limit_error" }, "rate-limit"],
    [400, { type: "invalid_request_error", message: "max_tokens: too large" }, "rejected"],
    [413, null, "rejected"],
    [500, { type: "api_error" }, "anthropic-down"],
    [529, { type: "overloaded_error" }, "anthropic-down"],
    [408, null, "anthropic-down"],
    [409, null, "anthropic-down"],
    [null, null, "anthropic-down"],
  ];
  for (const [status, error, kind] of cases) assert.equal(kindOf(status, error), kind, `${status} ${error?.message ?? ""}`);
});

test("temporary failures get one retry, then an error and an email", async () => {
  for (const status of [408, 409, 429, 500, 503, 529]) {
    const again = world({ claude: [{ status, body: apiError("busy") }, { body: said("Back.") }] });
    assert.equal((await again.run()).body.content[0].text, "Back.");
    assert.deepEqual([again.claude.length, again.waits, again.resend.length], [2, [800], 0]);

    const down = world({ claude: [{ status, body: apiError("busy") }] });
    assert.deepEqual(await down.run(), { status: 502, body: { error: "model_unavailable", status, type: "busy" } });
    assert.deepEqual([down.claude.length, down.resend.length], [2, 1]);
  }
  const lost = world({ claude: [new TypeError("fetch failed"), { body: said("Back.") }] });
  assert.equal((await lost.run()).status, 200);
  const timeout = world({ claude: [new DOMException("slow", "TimeoutError")] });
  assert.deepEqual(await timeout.run(), { status: 502, body: { error: "model_unavailable", status: null, type: "TimeoutError" } });
  assert.deepEqual([timeout.claude.length, key(timeout)], [2, `chat-down/anthropic-down/${today()}`]);
});

test("other 4xx are not retried; x-should-retry and retry-after are followed", async () => {
  for (const status of [400, 401, 402, 403, 404, 413]) {
    const w = world({ claude: [{ status, body: apiError("x") }] });
    assert.equal((await w.run()).status, 502);
    assert.equal(w.claude.length, 1, String(status));
  }
  const no = world({ claude: [{ status: 500, body: apiError("api_error"), headers: { "x-should-retry": "false" } }] });
  await no.run();
  assert.equal(no.claude.length, 1);
  const yes = world({ claude: [{ status: 400, headers: { "x-should-retry": "true" } }, { body: said("Ok.") }] });
  assert.equal((await yes.run()).status, 200);
  for (const [after, wait] of [["2", 2000], ["60", 3000], ["0", 800], ["Fri, 01 Jan 2027 00:00:00 GMT", 800]]) {
    const w = world({ claude: [{ status: 429, headers: { "retry-after": after } }, { body: said("Ok.") }] });
    await w.run();
    assert.deepEqual(w.waits, [wait], after);
  }
});

test("a refusal points to Cory; an answer with no text is a failure", async () => {
  const no = world({ claude: [{ body: said("Half an ans", { stop_reason: "refusal", stop_details: { category: "bio" } }) }] });
  const out = await no.run();
  assert.equal(out.status, 200);
  assert.match(out.body.content[0].text, /\(828\) 506-6413/);
  assert.doesNotMatch(out.body.content[0].text, /Half/);
  assert.equal(no.resend.length, 0);

  for (const body of [{ content: [{ type: "thinking", thinking: "" }], stop_reason: "max_tokens" }, { content: [], stop_reason: "end_turn" }, {}, null]) {
    const w = world({ claude: [{ body }] });
    const answer = await w.run();
    assert.deepEqual([answer.status, answer.body.error, answer.body.status], [502, "model_unavailable", 200]);
    assert.equal(key(w), `chat-down/empty/${today()}`);
  }
});

test("a failed or repeated alert never changes the answer", async () => {
  const claude = [{ status: 404, body: apiError("not_found_error") }];
  const expected = await world({ claude }).run();
  for (const resend of [[{ status: 409 }], [{ status: 500 }], [new TypeError("fetch failed")]]) {
    assert.deepEqual(await world({ claude, resend }).run(), expected);
  }
  const silent = world({ claude, env: { resendKey: "" } });
  assert.deepEqual(await silent.run(), expected);
  assert.equal(silent.resend.length, 0);
});

test("emails: plain for every kind, no dashes, no visitor text; secrets never leave", async () => {
  const kinds = ["model-retired", "key", "billing", "rate-limit", "anthropic-down", "rejected", "empty", "recaptcha-secret", "recaptcha-down"];
  const seen = new Set();
  for (const kind of kinds) {
    const { text } = alertEmail(kind, { status: 400, type: "t", message: "m".repeat(500) }, "claude-test-1");
    assert.doesNotMatch(text, /[\u2013\u2014]/, kind);
    assert.match(text, /What went wrong: .+\n\nWhat to do: .+/);
    assert.ok(text.includes(`"${"m".repeat(300)}"`), "message is clipped to 300");
    seen.add(text.split("\n")[2]);
  }
  assert.equal(seen.size, kinds.length);

  const errors = [400, 401, 402, 404, 429, 500].map((status) => ({ claude: [{ status, body: apiError("some_error", "why") }] }));
  for (const setup of [...errors, { claude: [{ body: {} }] }, { google: [{ status: 500 }] }, { google: [{ body: { "error-codes": ["invalid-input-secret"] } }] }]) {
    const w = world(setup);
    const out = JSON.stringify(await w.run());
    assert.equal(w.resend.length, 1);
    for (const secret of ["ANTHROPIC-KEY-VALUE", "RECAPTCHA-SECRET-VALUE", "RESEND-KEY-VALUE", VISITOR, "You help visitors."]) {
      assert.ok(!out.includes(secret) && !w.resend[0].body.includes(secret), secret);
    }
  }
});

test("index.ts: env settings, CORS, methods, and a current model", async () => {
  const settings = { ANTHROPIC_API_KEY: "k", RECAPTCHA_SECRET: "s", RESEND_API_KEY: "r" };
  const asked = [];
  let serve;
  globalThis.Deno = { env: { get: (name) => { asked.push(name); return settings[name]; } }, serve: (fn) => { serve = fn; } };
  const calls = [], realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, ...init });
    return Response.json(url === GOOGLE ? PERSON : url === CLAUDE ? said("Hello.") : {});
  };
  try {
    await import("../supabase/functions/chat-proxy/index.ts");
    assert.deepEqual(asked.sort(), ["ADMIN_NOTIFY_FROM", "ADMIN_NOTIFY_TO", "ANTHROPIC_API_KEY", "RECAPTCHA_SECRET", "RESEND_API_KEY"]);
    const call = (method, body) => serve(new Request("https://fn.test/chat-proxy", { method, body }));

    const pre = await call("OPTIONS");
    assert.equal(pre.status, 204);
    for (const h of ["content-type", "authorization", "apikey"]) assert.ok(pre.headers.get("access-control-allow-headers").toLowerCase().includes(h));
    assert.equal((await call("GET")).status, 405);
    assert.equal((await call("POST", "{oops")).status, 400);
    assert.equal((await call("POST", "{}")).status, 400);
    assert.equal(calls.length, 0);

    const res = await call("POST", JSON.stringify(BODY));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(await res.json(), { content: [{ type: "text", text: "Hello." }] });
    assert.equal(new URLSearchParams(calls[0].body).get("secret"), "s");
    assert.equal(calls[1].headers["x-api-key"], "k");

    // Retired or deprecated on the model-deprecations page, 2026-12-24.
    const gone = /^claude-(?:[123]|instant|(?:opus|sonnet)-4(?:-[015])?(?:-20\d{6})?$|mythos-preview)/;
    for (const id of ["claude-sonnet-4-20250514", "claude-opus-4-1-20250805", "claude-sonnet-4-5", "claude-3-5-haiku-20241022", "claude-opus-4-5"]) assert.match(id, gone);
    assert.doesNotMatch(JSON.parse(calls[1].body).model, gone);
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.Deno;
  }
});

test("index.ts holds no key and names the model once", () => {
  const read = (path) => readFileSync(new URL(`../supabase/functions/${path}`, import.meta.url), "utf8");
  const index = read("chat-proxy/index.ts"), shared = read("_shared/chat-reply.ts");
  assert.equal(index.match(/"claude-[a-z0-9-]+"/g).length, 1);
  assert.doesNotMatch(shared, /claude-(?:sonnet|opus|haiku|fable)/);
  assert.doesNotMatch(index + shared, /sk-ant-|6L[\w-]{38}/);
});
