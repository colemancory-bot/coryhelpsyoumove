// Caller check for edge functions that only pg_cron (or an operator) may run.
//
// WHY: mls-sync, navica-sync and search-alerts are deployed so that the public
// anon key, which ships in app.js, can call them (mls-sync and navica-sync run
// with verify_jwt off). Before this check any visitor could proxy an arbitrary
// MLS Grid query through `{"action":"health","filter":...,"expand":"Documents"}`
// (returning broker back-office data), start initial-import / backfill-* /
// media-refresh runs that spend the MLS Grid and Navica rate limits, or fire
// the saved-search email run.
//
// A request is let through when it carries either:
//   - header `x-cron-secret` equal to the Vault secret `cron_secret` (what the
//     pg_cron jobs send, see 20261221000020_cron_secret_for_sync_functions.sql), or
//   - header `Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>` (manual runs).
// Everything else gets 401 before the body is read.
//
// The secret lives only in Vault. The function reads it through the
// service-role-only RPC public.get_cron_secret() and caches it, so there is no
// second copy to keep in step in the function's env. To rotate it, update the
// Vault secret; warm instances pick the new value up within SECRET_TTL_MS.
//
// No imports on purpose: test/cron-auth.test.mjs loads this file under Node.

export const CRON_SECRET_HEADER = "x-cron-secret";

const SECRET_TTL_MS = 5 * 60 * 1000;

const encoder = new TextEncoder();

/** Constant-time string compare (only the length can leak). */
export function safeEqual(a: string, b: string): boolean {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** True when the request carries `Authorization: Bearer <serviceRoleKey>`. */
export function hasServiceRoleBearer(req: Request, serviceRoleKey: string): boolean {
  if (!serviceRoleKey) return false;
  const auth = req.headers.get("authorization") || "";
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return !!m && safeEqual(m[1].trim(), serviceRoleKey);
}

type RpcClient = {
  rpc: (fn: string) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
};

/** Reads the Vault secret through the service-role-only RPC. */
export async function loadCronSecretFromVault(client: RpcClient): Promise<string> {
  const { data, error } = await client.rpc("get_cron_secret");
  if (error) throw new Error(`get_cron_secret failed: ${error.message}`);
  return typeof data === "string" ? data : "";
}

export interface CronAuthOptions {
  serviceRoleKey: string;
  /** Returns the current cron secret, "" when none is configured. */
  loadSecret: () => Promise<string>;
  /** Extra headers (CORS) for the rejection responses. */
  headers?: Record<string, string>;
  now?: () => number;
}

/**
 * Builds a guard for the top of a handler:
 *   const denied = await requireCronAuth(req);
 *   if (denied) return denied;
 * Resolves to null when the caller is allowed, else to a 401 (or 503 when the
 * secret cannot be read) Response. Fails closed: with no secret configured,
 * only the service-role bearer gets in.
 */
export function createCronAuthGuard(opts: CronAuthOptions) {
  const now = opts.now || Date.now;
  let cached: { value: string; at: number } | null = null;

  const reply = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { ...(opts.headers || {}), "Content-Type": "application/json" },
    });

  return async function requireCronAuth(req: Request): Promise<Response | null> {
    if (hasServiceRoleBearer(req, opts.serviceRoleKey)) return null;

    const provided = (req.headers.get(CRON_SECRET_HEADER) || "").trim();
    // No header: reject without touching the database.
    if (!provided) return reply(401, "Unauthorized");

    if (!cached || now() - cached.at > SECRET_TTL_MS) {
      try {
        cached = { value: await opts.loadSecret(), at: now() };
      } catch (e) {
        console.error("[cron-auth] could not load cron secret:", (e as Error).message);
        return reply(503, "Auth check unavailable");
      }
    }

    if (cached.value && safeEqual(provided, cached.value)) return null;
    return reply(401, "Unauthorized");
  };
}
