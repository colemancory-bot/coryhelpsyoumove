// Chat proxy: answers the website chat (app.js sendMessage) with Claude, keeping
// the API key on the server.
//
// Checks the visitor's reCAPTCHA v3 token with Google, then asks Anthropic for
// the reply. When a reply cannot be made the browser gets an error code and
// shows its own "call or text Cory" message, and Cory gets an email, at most
// one a day per kind of problem. The logic is in ../_shared/chat-reply.ts.
//
// Deploy: supabase functions deploy chat-proxy --no-verify-jwt
//   (No JWT check: the reCAPTCHA token is the gate. Set RECAPTCHA_SECRET first;
//    without it every chat is answered chat_misconfigured.)
// Invoke: POST /functions/v1/chat-proxy  { system, messages: [{ role, content }],
//   recaptchaToken }
// Answer: 200 { content: [{ type: "text", text }] }
//   400 { error: "bad_request" | "recaptcha_missing" }
//   403 { error: "recaptcha_failed" }
//   502 { error: "model_unavailable", status, type }
//   503 { error: "chat_misconfigured" | "recaptcha_unavailable" }
//
// Env vars:
//   ANTHROPIC_API_KEY   Claude API key
//   RECAPTCHA_SECRET    reCAPTCHA v3 secret key
//   RESEND_API_KEY      Resend email API key; without it outages are only logged
//   ADMIN_NOTIFY_FROM   sender address (same as admin-notify)
//   ADMIN_NOTIFY_TO     recipient (defaults to coryhelpsyoumove@gmail.com)

import { type ChatEnv, handleChat } from "../_shared/chat-reply.ts";

// The one place the chat's model is named. Retired models answer 404, so check
// https://platform.claude.com/docs/en/about-claude/model-deprecations
// (this one: retirement not sooner than December 21, 2027).
const CHAT_MODEL = "claude-sonnet-5-6";

const ENV: ChatEnv = {
  model: CHAT_MODEL,
  anthropicKey: Deno.env.get("ANTHROPIC_API_KEY") || "",
  recaptchaSecret: Deno.env.get("RECAPTCHA_SECRET") || "",
  resendKey: Deno.env.get("RESEND_API_KEY") || "",
  from: Deno.env.get("ADMIN_NOTIFY_FROM") || "Cory Automation <notify@coryhelpsyoumove.com>",
  to: Deno.env.get("ADMIN_NOTIFY_TO") || "coryhelpsyoumove@gmail.com",
};

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey, x-client-info",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "bad_request" }, 400);
  }
  const answer = await handleChat(body, ENV);
  return json(answer.body, answer.status);
});
