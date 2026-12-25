// Lead check: spam check for the website's lead forms (app.js _sendLead).
//
// Checks the visitor's reCAPTCHA v3 token with Google. A lead that is almost
// certainly a bot is emailed to Cory and answered held:true, and the browser
// then skips the CRM push (and its text). Every other lead, including any this
// function could not check or could not email, is answered held:false and
// forwarded as usual. The browser saves every lead to public.leads itself.
//
// Deploy: supabase functions deploy lead-check
//   (JWT check stays on: the browser sends the anon key.)
// Invoke: POST /functions/v1/lead-check  { token, hard, soft, lead: {
//   first_name, last_name, email, phone, message, source } }
// Answer: { status: "ok" | "failed" | "unavailable", score: number | null, held }
//
// Env vars:
//   RECAPTCHA_SECRET    reCAPTCHA v3 secret key; without it there is no score
//   RESEND_API_KEY      Resend email API key; without it nothing is held
//   ADMIN_NOTIFY_FROM   sender address (same as admin-notify)
//   ADMIN_NOTIFY_TO     recipient (defaults to coryhelpsyoumove@gmail.com)

import { checkLead } from "../_shared/lead-hold.ts";

const ENV = {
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

  let body: any;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  if (!body?.lead?.email && !body?.lead?.phone) return json({ error: "Email or phone required" }, 400);

  return json(await checkLead(body, ENV));
});
