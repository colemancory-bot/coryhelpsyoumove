// The Claude half of the CMA tool: supabase/functions/_shared/cma-ai.ts, how
// cma-engine uses it, and the cards crm.js draws when it fails. Anthropic is
// faked; nothing here touches the network. Every key and listing is invented.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { askClaude, FAIR_HOUSING_RULES, failureNotice, readAnswer } from "../supabase/functions/_shared/cma-ai.ts";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");

const errors = [];
console.error = (...args) => errors.push(args.join(" "));

const REQUEST = { model: "claude-test-1", max_tokens: 100, messages: [{ role: "user", content: "Pick comps." }] };
const said = (text, extra = {}) => ({ content: [{ type: "thinking", thinking: "" }, { type: "text", text }], stop_reason: "end_turn", ...extra });
const apiError = (type, message = "details", extra = {}) => ({ type: "error", error: { type, message, ...extra } });

// Answers are used in turn, the last one repeating: {status, body, headers} or an Error to throw.
async function ask(...answers) {
  const calls = [], waits = [];
  const fetchFn = async (url, init) => {
    assert.ok(init.signal instanceof AbortSignal, "every call has a timeout");
    const answer = answers[Math.min(calls.push({ url, ...init }) - 1, answers.length - 1)];
    if (answer instanceof Error) throw answer;
    const { status = 200, body = {}, headers = {} } = answer;
    return new Response(JSON.stringify(body), { status, headers });
  };
  const result = await askClaude("KEY-VALUE", REQUEST, fetchFn, async (ms) => { waits.push(ms); });
  return { result, calls, waits };
}

test("an answer that starts with a thinking block is read", async () => {
  const { result, calls } = await ask({ body: said('Here you go:\n```json\n{"selected": ["A", "B"]}\n```') });
  assert.deepEqual(result, { ok: true, data: { selected: ["A", "B"] } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages");
  assert.deepEqual(calls[0].headers, { "Content-Type": "application/json", "x-api-key": "KEY-VALUE", "anthropic-version": "2026-10-21" });
  assert.deepEqual(JSON.parse(calls[0].body), REQUEST);
});

test("an answer split over several text blocks is joined", () => {
  const content = [{ type: "thinking", thinking: "{" }, { type: "text", text: '{"summary":' }, { type: "text", text: '"ok"}' }];
  assert.deepEqual(readAnswer({ content, stop_reason: "end_turn" }), { ok: true, data: { summary: "ok" } });
});

test("a cut-off answer is a failure even when part of it parses", () => {
  const cut = (text) => readAnswer(said(text, { stop_reason: "max_tokens" }));
  assert.deepEqual(cut('{"considerations": [{"a": 1}, {"b'), { ok: false, failure: "cut-off" });
  assert.deepEqual(cut('{"summary": "ok"} and'), { ok: false, failure: "cut-off" });
  // All of the room went to thinking.
  assert.deepEqual(readAnswer({ content: [{ type: "thinking", thinking: "" }], stop_reason: "max_tokens" }), { ok: false, failure: "cut-off" });
});

test("a refusal and an answer without JSON are told apart", () => {
  assert.deepEqual(readAnswer({ content: [], stop_reason: "refusal" }), { ok: false, failure: "refused" });
  for (const answer of [said("I would pick the first four."), said('{"selected": [}'), { content: [], stop_reason: "end_turn" }, {}, null]) {
    assert.deepEqual(readAnswer(answer), { ok: false, failure: "unreadable" });
  }
});

test("a 404 says the model was retired, not that the key is wrong, and is not retried", async () => {
  errors.length = 0;
  const { result, calls } = await ask({ status: 404, body: apiError("not_found_error", "model: claude-test-1"), headers: { "request-id": "req_1" } });
  assert.deepEqual(result, { ok: false, failure: "model-retired" });
  assert.equal(calls.length, 1);
  assert.match(errors.join("\n"), /model-retired claude-test-1 404 not_found_error .*req_1/);
  assert.doesNotMatch(errors.join("\n"), /KEY-VALUE/);
  const notice = failureNotice(result.failure, "The AI analysis is missing.");
  assert.match(notice.message, /^The AI analysis is missing\. The AI model this tool uses is no longer available/);
  assert.doesNotMatch(notice.message + notice.suggested_action, /key/i);
});

test("every other API error gets its own kind", async () => {
  const kinds = [
    [401, apiError("authentication_error"), "key"],
    [403, apiError("permission_error"), "key"],
    [402, apiError("billing_error"), "billing"],
    [400, apiError("invalid_request_error", "Your credit balance is too low"), "billing"],
    [429, apiError("rate_limit_error", "limit", { details: { error_code: "enforced_spend_limit_reached" } }), "billing"],
    [429, apiError("rate_limit_error"), "busy"],
    [400, apiError("invalid_request_error", "temperature: not allowed"), "rejected"],
    [500, apiError("api_error"), "down"],
    [529, apiError("overloaded_error"), "down"],
  ];
  for (const [status, body, failure] of kinds) {
    assert.deepEqual((await ask({ status, body })).result, { ok: false, failure }, `${status} ${body.error.type}`);
  }
});

test("a temporary error is retried once", async () => {
  const good = { body: said('{"summary": "ok"}') };
  const busy = await ask({ status: 429, body: apiError("rate_limit_error"), headers: { "retry-after": "2" } }, good);
  assert.equal(busy.result.ok, true);
  assert.deepEqual(busy.waits, [2000]);
  assert.equal((await ask(new TypeError("network"), good)).result.ok, true);

  const down = await ask({ status: 529, body: apiError("overloaded_error") });
  assert.equal(down.calls.length, 2);
  const told = await ask({ status: 500, body: apiError("api_error"), headers: { "x-should-retry": "false" } });
  assert.equal(told.calls.length, 1);
  assert.deepEqual((await ask(new TypeError("network"))).result, { ok: false, failure: "down" });
});

test("cma-engine: both AI calls go through askClaude with settings the model accepts", () => {
  const src = read("supabase/functions/cma-engine/index.ts");
  assert.doesNotMatch(src, /api\.anthropic\.com|content\?*\.?\[0\]|claude-sonnet-4-2025|temperature:|budget_tokens/);
  const calls = [...src.matchAll(/await askClaude\(ANTHROPIC_API_KEY, (\{[\s\S]*?\n +\})\);/g)].map((m) => m[1]);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.match(call, /model: AI_MODEL,\n\s+max_tokens: AI_MAX_TOKENS,\n\s+output_config: \{ effort: "medium" \},/);
    assert.doesNotMatch(call, /role: "assistant"|thinking:/);
  }
});

test("cma-engine: both prompts carry the Fair Housing rules", () => {
  const src = read("supabase/functions/cma-engine/index.ts");
  for (const name of ["systemPrompt", "selectionPrompt"]) {
    const start = src.indexOf(`const ${name} = \``);
    assert.notEqual(start, -1, name);
    assert.ok(src.slice(start, src.indexOf("askClaude(", start)).includes("\n${FAIR_HOUSING_RULES}\n"), name);
  }
  for (const word of [
    "race", "color", "religion", "national origin", "sex", "sexual orientation", "gender identity",
    "disability", "familial status", "affordable housing status", "quiet", "safe", "family-friendly", "schools",
  ]) assert.ok(FAIR_HOUSING_RULES.includes(word), word);
});

test("cma-engine: a failed AI call keeps the top scored comps and an empty summary", () => {
  const src = read("supabase/functions/cma-engine/index.ts");
  // The summary is printed in the client's PDF, so it never carries an error.
  assert.match(src, /if \(!answer\.ok\) \{[\s\S]{0,500}?failureNotice\(answer\.failure[\s\S]{0,200}?summary: "",/);
  assert.match(src, /if \(!answer\.ok \|\| selectedComps\.length === 0\) \{[\s\S]{0,300}?selected: top10\.slice\(0, targetCount\),[\s\S]{0,300}?ai_error: failureNotice\(/);
  assert.doesNotMatch(src + read("crm.js"), /summary: ["']AI /);
});

test("crm.js draws the failure as a warning card and escapes it", () => {
  const src = read("crm.js");
  const fn = (name) => new RegExp(`^function ${name}\\([\\s\\S]*?^\\}`, "m").exec(src)[0];
  const page = vm.createContext({ esc: (s) => String(s || "").replaceAll("<", "&lt;") });
  vm.runInContext(fn("cmaConsiderationCard") + fn("cmaAdviceFailed"), page);
  const card = page.cmaConsiderationCard(failureNotice("model-retired", "No <b>AI</b>."));
  assert.match(card, /cma-sev-warning/);
  assert.match(card, /No &lt;b>AI&lt;\/b>\. The AI model this tool uses is no longer available/);
  assert.match(card, /switch cma-engine to the current one/);
  const advice = page.cmaAdviceFailed("Failed to fetch");
  assert.equal(advice.summary, "");
  assert.match(page.cmaConsiderationCard(advice.considerations[0]), /The CMA server answered: Failed to fetch/);
  // The comp selection card reads what cma-engine sends.
  assert.match(src, /compResult\.ai_error \? \{ error: compResult\.ai_error \} : null/);
  assert.match(src, /if \(sel\.error\) html \+= cmaConsiderationCard\(sel\.error\);/);
});
