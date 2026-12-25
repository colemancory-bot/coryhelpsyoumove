// The Claude call behind cma-engine's comp selection and comp analysis, and the
// plain-words notice Cory sees on the CMA screen when it fails.
//
// No imports and no Deno on purpose: test/cma-ai.test.mjs loads this file
// under Node.

/** Same shape as an AI consideration, so the CMA screen draws both the same way. */
export interface Notice {
  category: string;
  severity: string;
  message: string;
  suggested_action: string;
}
export type Failure =
  | "model-retired"
  | "key"
  | "billing"
  | "busy"
  | "down"
  | "rejected"
  | "cut-off"
  | "refused"
  | "unreadable";
export type AiResult =
  | { ok: true; data: Record<string, any> }
  | { ok: false; failure: Failure };

// Supabase drops a request that has sent nothing for 150 seconds, and the comp
// search runs before the call. Both attempts share this limit.
const TIME_LIMIT_MS = 110_000;

// [what happened, what to do], for someone who does not write code.
const EXPLAIN: Record<Failure, [string, string]> = {
  "model-retired": [
    "The AI model this tool uses is no longer available. Anthropic retires older models from time to time.",
    "Open Claude Code in the website project and say: the CMA model was retired, switch cma-engine to the current one.",
  ],
  key: [
    "Anthropic did not accept the website's API key.",
    "Make a new key at platform.claude.com, then save it in Supabase as ANTHROPIC_API_KEY (Edge Functions, Secrets).",
  ],
  billing: [
    "The Anthropic account is out of credit or has hit its spending limit.",
    "Sign in at platform.claude.com, open Billing, then add credit or raise the limit.",
  ],
  busy: [
    "Too many requests went to Anthropic at once.",
    "Wait a few minutes and try again.",
  ],
  down: [
    "Anthropic's service had an error or took too long to answer.",
    "Try again in a few minutes. Outages are listed at status.claude.com.",
  ],
  rejected: [
    "Anthropic refused the way the tool asked its question. The code needs a change.",
    "Open Claude Code in the website project and say: cma-engine gets a rejected request from Anthropic.",
  ],
  "cut-off": [
    "The AI ran out of room before it finished its answer.",
    "Try again. If it keeps happening, open Claude Code in the website project and say: the CMA AI answer gets cut off.",
  ],
  refused: [
    "The AI declined to answer for this property.",
    "Try again, or finish this CMA without the AI.",
  ],
  unreadable: [
    "The AI answered, but not in a form the tool could use.",
    "Try again. If it keeps happening, open Claude Code in the website project and say: the CMA AI answer is unreadable.",
  ],
};

/** The warning card for a failed call. `lead` says what is missing from this CMA. */
export function failureNotice(failure: Failure, lead: string): Notice {
  const [what, todo] = EXPLAIN[failure];
  return { category: "AI not working", severity: "warning", message: `${lead} ${what}`, suggested_action: todo };
}

function failureOf(status: number, error: any): Failure {
  if (status === 404) return "model-retired";
  if (
    status === 402 || error?.details?.error_code === "enforced_spend_limit_reached" ||
    // A used-up balance or a self-set spend limit is a 400 with no code of its own.
    (status === 400 && /credit balance|usage limit|spend/i.test(String(error?.message ?? "")))
  ) return "billing";
  if (status === 401 || status === 403) return "key";
  if (status === 429) return "busy";
  if (status === 408 || status === 409 || status >= 500) return "down";
  return "rejected";
}

function shouldRetry(res: Response): boolean {
  const hint = res.headers.get("x-should-retry");
  if (hint === "true" || hint === "false") return hint === "true";
  return [408, 409, 429].includes(res.status) || res.status >= 500;
}

/** The JSON object in an answer, or why there is none. */
export function readAnswer(answer: any): AiResult {
  if (answer?.stop_reason === "refusal") return { ok: false, failure: "refused" };
  if (answer?.stop_reason === "max_tokens") return { ok: false, failure: "cut-off" };
  // Thinking blocks come first, so the text is not always content[0].
  const blocks: any[] = Array.isArray(answer?.content) ? answer.content : [];
  const text = blocks.filter((b) => b?.type === "text").map((b) => b.text).join("");
  try {
    return { ok: true, data: JSON.parse(text.match(/\{[\s\S]*\}/)![0]) };
  } catch {
    return { ok: false, failure: "unreadable" };
  }
}

/** Asks Claude for a JSON object, once more if the first failure looks temporary. */
export async function askClaude(
  apiKey: string,
  // model, max_tokens, messages and so on, as the Messages API takes them.
  request: Record<string, unknown>,
  fetchFn: typeof fetch = fetch,
  sleep: (ms: number) => Promise<unknown> = (ms) => new Promise((done) => setTimeout(done, ms)),
): Promise<AiResult> {
  const signal = AbortSignal.timeout(TIME_LIMIT_MS);
  const failed = (failure: Failure, ...detail: unknown[]): AiResult => {
    console.error("[cma-ai] failed:", failure, request.model, ...detail);
    return { ok: false, failure };
  };
  for (let attempt = 1;; attempt++) {
    let wait = 1000;
    try {
      const res = await fetchFn("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2026-10-21" },
        body: JSON.stringify(request),
        signal,
      });
      const requestId = res.headers.get("request-id");
      if (res.ok) {
        const answer = await res.json();
        const result = readAnswer(answer);
        return result.ok ? result : failed(result.failure, answer?.stop_reason, requestId);
      }
      if (attempt > 1 || !shouldRetry(res)) {
        const error = (await res.json().catch(() => null))?.error;
        return failed(failureOf(res.status, error), res.status, error?.type, error?.message, requestId);
      }
      const after = Number(res.headers.get("retry-after"));
      if (after > 0) wait = Math.min(after * 1000, 5000);
      await res.body?.cancel();
    } catch (err) {
      if (attempt > 1 || signal.aborted) return failed("down", (err as Error).name);
    }
    await sleep(wait);
  }
}
