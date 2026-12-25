// Spam check behind the website's lead forms (lead-check/index.ts): reads the
// reCAPTCHA v3 score, decides whether to hold a lead back from the CRM, and
// emails Cory every lead it holds. A lead is only held once that email has been
// accepted; anything that goes wrong means "not held", and the browser forwards
// the lead as usual. The browser saves it to public.leads either way.
//
// Never log names, emails, phones or messages here.
//
// No imports and no Deno on purpose: test/lead-check.test.mjs loads this file
// under Node.

export const LEAD_ACTION = "lead_form";
// Two calls at most, so an answer comes inside the 5 seconds app.js waits for it.
const CALL_TIMEOUT_MS = 2000;

export interface LeadCheckEnv {
  recaptchaSecret: string;
  resendKey: string;
  from: string;
  to: string;
}
export type CheckStatus = "ok" | "failed" | "unavailable";
export interface Signals {
  hard: boolean;
  soft: boolean;
  score: number | null;
}
type Fetch = typeof fetch;

/** Any value as trimmed text of at most `max` characters. */
export function clip(value: unknown, max: number): string {
  const s = String(value ?? "").trim();
  return s.length > max ? s.slice(0, max) + "..." : s;
}

/** Hold on a certain bot signal, or a rock-bottom score plus a softer one. */
export function shouldHold({ hard, soft, score }: Signals): boolean {
  return hard || (score !== null && score <= 0.1 && soft);
}

/** Reads Google's siteverify answer. */
export function readVerdict(data: any): { status: CheckStatus; score: number | null } {
  const wrongAction = !!data?.action && data.action !== LEAD_ACTION;
  if (!data?.success || wrongAction || typeof data.score !== "number") return { status: "failed", score: null };
  return { status: "ok", score: data.score };
}

export async function verifyToken(token: unknown, secret: string, fetchFn: Fetch = fetch) {
  const unavailable = { status: "unavailable" as CheckStatus, score: null };
  if (!secret || typeof token !== "string" || !token) return unavailable;
  try {
    const res = await fetchFn("https://www.google.com/recaptcha/api/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: token }).toString(),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (!res.ok) return unavailable;
    const data = await res.json();
    if (!data?.success) console.warn("[lead-check] siteverify said no:", data?.["error-codes"]);
    return readVerdict(data);
  } catch (err) {
    console.warn("[lead-check] siteverify did not answer:", (err as Error).name);
    return unavailable;
  }
}

export function holdEmail(lead: Record<string, unknown>, { hard, score }: Signals) {
  const why = hard
    ? "A hidden field that people cannot see was filled in, or a script was running the browser."
    : `Google's spam check scored it ${score} out of 1 (0 is a bot), and the form was filled in the way software does it.`;
  const text = [
    "The website held this lead back as likely spam. It was not texted to you and not added to AFK Broker.",
    "If it looks real, contact them yourself.",
    "",
    `Why it was held: ${why}`,
    "",
    `Name: ${clip(lead.first_name, 200)} ${clip(lead.last_name, 200)}`,
    `Email: ${clip(lead.email, 200)}`,
    `Phone: ${clip(lead.phone, 200) || "none given"}`,
    "",
    "Message:",
    clip(lead.message, 5000) || "none",
  ].join("\n");
  return { subject: "Held as likely spam: website form", text };
}

/** True only when Resend accepted the email. */
export async function sendHoldEmail(
  lead: Record<string, unknown>,
  signals: Signals,
  env: LeadCheckEnv,
  fetchFn: Fetch = fetch,
): Promise<boolean> {
  if (!env.resendKey) return false;
  try {
    const res = await fetchFn("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.resendKey}` },
      body: JSON.stringify({ from: env.from, to: [env.to], ...holdEmail(lead, signals) }),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (!res.ok) console.error("[lead-check] Resend refused the email:", res.status);
    return res.ok;
  } catch (err) {
    console.error("[lead-check] Resend did not answer:", (err as Error).name);
    return false;
  }
}

/** The whole check for one request body: {token, hard, soft, lead}. */
export async function checkLead(body: any, env: LeadCheckEnv, fetchFn: Fetch = fetch) {
  const { status, score } = await verifyToken(body.token, env.recaptchaSecret, fetchFn);
  const signals: Signals = { hard: body.hard === true, soft: body.soft === true, score };
  const held = shouldHold(signals) && (await sendHoldEmail(body.lead, signals, env, fetchFn));
  return { status, score, held };
}
