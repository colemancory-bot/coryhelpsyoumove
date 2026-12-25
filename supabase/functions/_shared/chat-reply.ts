// Everything behind the website chat (chat-proxy/index.ts): request checks,
// reCAPTCHA, the Claude call, and the email that tells Cory the chat is down.
//
// Never log or email what a visitor wrote, and never return upstream messages.
//
// No imports and no Deno on purpose: test/chat-proxy.test.mjs loads this file
// under Node.

export interface ChatEnv {
  model: string;
  anthropicKey: string;
  recaptchaSecret: string;
  resendKey: string;
  from: string;
  to: string;
}
export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}
export interface Answer {
  status: number;
  body: Record<string, unknown>;
}
/** One kind of outage; each gets its own email text and daily limit. */
export type Kind =
  | "model-retired"
  | "key"
  | "billing"
  | "rate-limit"
  | "anthropic-down"
  | "rejected"
  | "empty"
  | "recaptcha-secret"
  | "recaptcha-down";
/** Technical facts for the log and the last line of the email. */
export interface Detail {
  status: number | null;
  type: string;
  message?: string;
  requestId?: string | null;
}
type Fetch = typeof fetch;
type Sleep = (ms: number) => Promise<unknown>;

// The browser sends the whole prompt, so these caps limit what one token can buy.
const MAX_SYSTEM = 24000;
const MAX_MESSAGES = 60;
// app.js stops visitors at 500. A reply can be as long as MAX_TOKENS allows.
const MAX_CHARS = { user: 4000, assistant: 12000 };
// Thinking is always on for this model and counts toward max_tokens: a tight
// limit can end the answer before any text.
const MAX_TOKENS = 2048;
const MIN_SCORE = 0.3; // reCAPTCHA v3: 0 is a bot, 1 is a person

const REFUSAL_TEXT = "I can't help with that one here, but Cory can. Call or text him at (828) 506-6413.";

const sleepFor: Sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const fail = (status: number, error: string, extra = {}): Answer => ({ status, body: { error, ...extra } });

/** The system prompt and messages in the form the API takes, or null when unusable. */
export function readRequest(body: any): { system: string; messages: ChatMessage[] } | null {
  const system = body?.system, list = body?.messages;
  if (typeof system !== "string" || system.length > MAX_SYSTEM) return null;
  if (!Array.isArray(list) || !list.length || list.length > MAX_MESSAGES) return null;
  const messages: ChatMessage[] = [];
  for (const m of list) {
    const role = m?.role, content = m?.content;
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") return null;
    if (content.length > MAX_CHARS[role as ChatMessage["role"]]) return null;
    // The API rejects blank messages. app.js stores one when a reply was only a [SEARCH] tag.
    if (!content.trim()) continue;
    // Conversations open with the page's own greeting, which the model did not write.
    if (!messages.length && role === "assistant") continue;
    messages.push({ role, content });
  }
  // Ending on an assistant message is a prefill, which the API rejects.
  if (messages.at(-1)?.role !== "user") return null;
  return { system, messages };
}

/** null when Google says this is a person, otherwise the answer to send back. */
export async function checkRecaptcha(token: unknown, env: ChatEnv, fetchFn: Fetch = fetch): Promise<Answer | null> {
  if (typeof token !== "string" || !token) return fail(400, "recaptcha_missing");
  const badSecret = async (type: string) => {
    await alertCory("recaptcha-secret", { status: null, type }, env, fetchFn);
    return fail(503, "chat_misconfigured");
  };
  if (!env.recaptchaSecret) return badSecret("missing-input-secret");

  let data: any, status: number | null = null;
  try {
    const res = await fetchFn("https://www.google.com/recaptcha/api/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret: env.recaptchaSecret, response: token }).toString(),
      signal: AbortSignal.timeout(5000),
    });
    status = res.status;
    if (!res.ok) throw new Error("siteverify status");
    data = await res.json();
  } catch (err) {
    await alertCory("recaptcha-down", { status, type: (err as Error).name }, env, fetchFn);
    return fail(503, "recaptcha_unavailable");
  }

  const codes: string[] = Array.isArray(data?.["error-codes"]) ? data["error-codes"] : [];
  const secretCode = codes.find((c) => c === "missing-input-secret" || c === "invalid-input-secret");
  if (secretCode) return badSecret(secretCode);
  if (data?.success !== true || (typeof data.score === "number" && data.score < MIN_SCORE)) {
    console.warn("[chat-proxy] reCAPTCHA said no:", codes, data?.score);
    return fail(403, "recaptcha_failed");
  }
  return null;
}

/** Which outage a failed Anthropic response is. Only picks the email's wording. */
export function kindOf(status: number | null, error: any): Kind {
  if (status === 404) return "model-retired";
  if (
    status === 402 || error?.type === "billing_error" ||
    error?.details?.error_code === "enforced_spend_limit_reached" ||
    // A used-up balance or a self-set spend limit is a 400 with no code of its own.
    (status === 400 && /credit balance|usage limit|spend/i.test(String(error?.message ?? "")))
  ) return "billing";
  if (status === 401 || status === 403) return "key";
  if (status === 429) return "rate-limit";
  if (status === null || status === 408 || status === 409 || status >= 500) return "anthropic-down";
  return "rejected";
}

function shouldRetry(res: Response): boolean {
  const hint = res.headers.get("x-should-retry");
  if (hint === "true" || hint === "false") return hint === "true";
  return res.status === 408 || res.status === 409 || res.status === 429 || res.status >= 500;
}

/** Calls the Messages API, once more if the first failure looks temporary. */
async function callClaude(
  request: { system: string; messages: ChatMessage[] },
  env: ChatEnv,
  fetchFn: Fetch,
  sleep: Sleep,
): Promise<{ data: any; requestId: string | null } | { kind: Kind; detail: Detail }> {
  const body = JSON.stringify({
    model: env.model,
    max_tokens: MAX_TOKENS,
    output_config: { effort: "low" },
    // Later turns reread the prompt and history from cache at a fraction of the price.
    cache_control: { type: "ephemeral" },
    ...request,
  });
  for (let attempt = 1;; attempt++) {
    let wait = 800;
    try {
      const res = await fetchFn("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": env.anthropicKey,
          "anthropic-version": "2026-10-21",
        },
        body,
        signal: AbortSignal.timeout(30000),
      });
      const requestId = res.headers.get("request-id");
      if (res.ok) return { data: await res.json(), requestId };
      if (attempt > 1 || !shouldRetry(res)) {
        const error = (await res.json().catch(() => null))?.error;
        return {
          kind: kindOf(res.status, error),
          detail: { status: res.status, type: String(error?.type || "unknown"), message: error?.message, requestId },
        };
      }
      const after = Number(res.headers.get("retry-after"));
      if (after > 0) wait = Math.min(after * 1000, 3000);
      await res.body?.cancel();
    } catch (err) {
      if (attempt > 1) return { kind: "anthropic-down", detail: { status: null, type: (err as Error).name } };
    }
    await sleep(wait);
  }
}

// What happened and what to do, for someone who does not write code.
const EXPLAIN: Record<Kind, [string, string]> = {
  "model-retired": [
    "The AI model the chat uses is no longer available. Anthropic retires older models from time to time.",
    "Open Claude Code in the website project and say: the chat model was retired, switch chat-proxy to the current one.",
  ],
  key: [
    "Anthropic did not accept the website's API key. It was probably deleted, replaced or expired.",
    "Make a new key at platform.claude.com, then save it in Supabase as ANTHROPIC_API_KEY (Edge Functions, Secrets).",
  ],
  billing: [
    "The Anthropic account is out of credit or has hit its spending limit.",
    "Sign in at platform.claude.com, open Billing, then add credit or raise the limit.",
  ],
  "rate-limit": [
    "Too many requests went to Anthropic at once, or the account reached a usage limit.",
    "This often clears by itself. If the chat still fails in an hour, check the limits at platform.claude.com.",
  ],
  "anthropic-down": [
    "Anthropic's service had an error or took too long to answer.",
    "This usually clears by itself. Check status.claude.com, and try the chat again in an hour.",
  ],
  rejected: [
    "Anthropic refused the way the website asked its question. The website's code needs a change.",
    "Open Claude Code in the website project and paste in this email.",
  ],
  empty: [
    "The AI model answered with no words in it.",
    "One time is nothing to worry about. If this email comes again tomorrow, open Claude Code in the website project and paste it in.",
  ],
  "recaptcha-secret": [
    "The website's reCAPTCHA secret (Google's spam check) is missing or wrong, so no visitor can use the chat.",
    "Copy the secret key from google.com/recaptcha/admin and save it in Supabase as RECAPTCHA_SECRET (Edge Functions, Secrets).",
  ],
  "recaptcha-down": [
    "Google's spam check (reCAPTCHA) did not answer, so the chat could not tell people from bots.",
    "This usually clears by itself. Try the chat again in an hour.",
  ],
};

export function alertEmail(kind: Kind, detail: Detail, model: string) {
  const [what, todo] = EXPLAIN[kind];
  const technical = [
    `problem ${kind}`,
    `status ${detail.status ?? "none"}`,
    `type ${detail.type}`,
    detail.message && `message "${String(detail.message).slice(0, 300)}"`,
    detail.requestId && `request ${detail.requestId}`,
    `model ${model}`,
  ].filter(Boolean).join(", ");
  const text = [
    "A visitor just used the chat on coryhelpsyoumove.com and it could not answer. They were asked to call or text you instead.",
    "",
    `What went wrong: ${what}`,
    "",
    `What to do: ${todo}`,
    "",
    "You get at most one email a day about each kind of problem, so more visitors may be affected.",
    "",
    `Technical details: ${technical}`,
  ].join("\n");
  return { subject: "The website chat is not answering", text };
}

/**
 * Logs an outage and emails Cory. Resend keeps an idempotency key for 24 hours,
 * which caps each kind at one email a day with nothing to store: a repeat gets
 * the first answer back, or a 409 when the technical line differs.
 */
export async function alertCory(kind: Kind, detail: Detail, env: ChatEnv, fetchFn: Fetch = fetch): Promise<void> {
  console.error("[chat-proxy] down:", kind, detail.status, detail.type, detail.requestId || "");
  if (!env.resendKey) return console.error("[chat-proxy] no RESEND_API_KEY, nobody was told");
  try {
    const res = await fetchFn("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.resendKey}`,
        "Idempotency-Key": `chat-down/${kind}/${new Date().toISOString().slice(0, 10)}`,
      },
      body: JSON.stringify({ from: env.from, to: [env.to], ...alertEmail(kind, detail, env.model) }),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok && res.status !== 409) console.error("[chat-proxy] Resend refused the alert:", res.status);
  } catch (err) {
    console.error("[chat-proxy] Resend did not answer:", (err as Error).name);
  }
}

/** The whole answer to one request body: {system, messages, recaptchaToken}. */
export async function handleChat(
  body: any,
  env: ChatEnv,
  fetchFn: Fetch = fetch,
  sleep: Sleep = sleepFor,
): Promise<Answer> {
  const request = readRequest(body);
  if (!request) return fail(400, "bad_request");
  const blocked = await checkRecaptcha(body.recaptchaToken, env, fetchFn);
  if (blocked) return blocked;

  const result = await callClaude(request, env, fetchFn, sleep);
  let kind: Kind, detail: Detail;
  if ("kind" in result) ({ kind, detail } = result);
  else {
    const { data, requestId } = result;
    const reply = (text: string): Answer => ({ status: 200, body: { content: [{ type: "text", text }] } });
    if (data?.stop_reason === "refusal") {
      console.warn("[chat-proxy] refusal:", data.stop_details?.category, requestId || "");
      return reply(REFUSAL_TEXT);
    }
    const blocks: any[] = Array.isArray(data?.content) ? data.content : [];
    const text = blocks.filter((b) => b?.type === "text").map((b) => b.text).join("").trim();
    if (text) return reply(text);
    kind = "empty";
    detail = { status: 200, type: `stop_reason ${data?.stop_reason ?? "none"}`, requestId };
  }
  await alertCory(kind, detail, env, fetchFn);
  return fail(502, "model_unavailable", { status: detail.status, type: detail.type });
}
