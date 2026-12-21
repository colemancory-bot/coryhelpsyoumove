// Caller check for edge functions that only a signed-in admin may run.
//
// WHY: cma-engine, cma-pdf and cma-extract-features work through the
// service-role client and, until this check, looked at nothing about the
// caller. crm.js called them with the public anon key, which ships in the
// page source. Verified on production 2026-12-21: with just the anon key,
// anyone could list, read and delete client CMA reports, start Claude API
// runs (ai-advise, extract-single, backfill) and run lookup-listing against
// MLS Grid and Navica (spending the feed quotas). cma-extract-features runs
// with verify_jwt off, so it needed no key at all.
//
// A request is let through when it carries one of:
//   - `Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>` (operator scripts
//     such as scripts/cma-backtest.mjs). No lookups.
//   - header `x-cron-secret`, only on functions built with a `cronGuard`
//     (cma-extract-features, for its weekly pg_cron job). The request is then
//     judged by the cron guard alone (see ./cron-auth.ts).
//   - `Authorization: Bearer <access token>` of a signed-in user whose
//     profiles.role is 'admin'. Same rule as the CRM gate in crm.js and
//     verifyAdmin in review-request: auth.getUser(token) must succeed and the
//     profiles row for that user id must have role = 'admin'.
// Everything else gets 401 (or 403 for a signed-in non-admin) before the
// body is read. When the auth service or the profiles read fails the answer
// is 503, never a pass.
//
// The token's payload is decoded (without verifying it) only to turn away
// the anon key, a service_role-shaped token that is not our key, and tokens
// with no user id, without spending a lookup. Decoding never lets anyone in;
// only auth.getUser does.
//
// A positive result is cached per token for cacheTtlMs (default 60 s), never
// past the token's own exp, so a CMA session's many calls cost two lookups a
// minute. The cost: signing out or removing the admin role takes up to that
// long to reach a warm instance. Denials are never cached.
//
// Loaded by test/admin-auth.test.mjs under Node's type stripping, so the only
// import is ./cron-auth.ts and the Supabase clients are typed structurally.

import { CRON_SECRET_HEADER, hasServiceRoleBearer } from "./cron-auth.ts";

const DEFAULT_CACHE_TTL_MS = 60 * 1000;
const DEFAULT_MAX_CACHE_ENTRIES = 100;

export interface AdminAuthOptions {
  serviceRoleKey: string;
  /** User id for a valid token, null for an invalid or expired one. Throws when auth is unavailable. */
  getUserId: (jwt: string) => Promise<string | null>;
  /** profiles.role for the user, null when there is no row. Throws on a database error. */
  getRole: (userId: string) => Promise<string | null>;
  /** Judges requests that carry x-cron-secret. Without it those requests get 401. */
  cronGuard?: (req: Request) => Promise<Response | null>;
  /** Extra headers (CORS) for the rejection responses. */
  headers?: Record<string, string>;
  now?: () => number;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
}

function bearerToken(req: Request): string {
  const auth = (req.headers.get("authorization") || "").trim();
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  return m ? m[1].trim() : "";
}

/** JWT payload as an object, or null. Not verified: use it only to reject. */
function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    return payload as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Builds a guard for the top of a handler:
 *   const denied = await requireAdmin(req);
 *   if (denied) return denied;
 * Resolves to null when the caller is allowed, else to a 401, 403 or 503
 * Response with body {"error": ...}. Fails closed.
 */
export function createAdminAuthGuard(opts: AdminAuthOptions) {
  const now = opts.now || Date.now;
  const ttl = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const maxEntries = opts.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
  // token -> time (ms) until which the admin result may be reused.
  // Map keeps insertion order, so the first key is the oldest entry.
  const cache = new Map<string, number>();

  const reply = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { ...(opts.headers || {}), "Content-Type": "application/json" },
    });

  return async function requireAdmin(req: Request): Promise<Response | null> {
    // (a) Operator scripts: service-role key, no lookups.
    if (hasServiceRoleBearer(req, opts.serviceRoleKey)) return null;

    // (b) The cron path is judged by the cron guard alone.
    if (req.headers.has(CRON_SECRET_HEADER)) {
      if (!opts.cronGuard) return reply(401, "Unauthorized");
      try {
        return await opts.cronGuard(req);
      } catch (e) {
        console.error("[admin-auth] cron check failed:", (e as Error).message);
        return reply(503, "Auth check unavailable");
      }
    }

    // (c) No bearer token: reject without any lookup.
    const token = bearerToken(req);
    if (!token) return reply(401, "Unauthorized");

    // (d) Cheap rejects from the unverified payload: the anon key, a forged
    // service_role token, anything without a user id.
    const claims = decodeJwtPayload(token);
    const role = claims ? claims.role : undefined;
    const sub = claims ? claims.sub : undefined;
    if (role === "anon" || role === "service_role" || typeof sub !== "string" || !sub) {
      return reply(401, "Unauthorized");
    }

    // (e) Recently confirmed admin token.
    const until = cache.get(token);
    if (until !== undefined) {
      if (now() < until) return null;
      cache.delete(token);
    }

    // (f) Is the token valid?
    let userId: string | null;
    try {
      userId = await opts.getUserId(token);
    } catch (e) {
      console.error("[admin-auth] auth check failed:", (e as Error).message);
      return reply(503, "Auth check unavailable");
    }
    if (!userId) return reply(401, "Unauthorized");

    // (g) Is the user an admin?
    let userRole: string | null;
    try {
      userRole = await opts.getRole(userId);
    } catch (e) {
      console.error("[admin-auth] role lookup failed:", (e as Error).message);
      return reply(503, "Auth check unavailable");
    }
    if (userRole !== "admin") return reply(403, "Admin access required");

    // (h) Allowed. Cache it, but never past the token's exp; a token without
    // a usable exp is not cached.
    const exp = claims ? claims.exp : undefined;
    if (typeof exp === "number" && Number.isFinite(exp)) {
      const t = now();
      const validUntil = Math.min(t + ttl, exp * 1000);
      if (validUntil > t) {
        cache.set(token, validUntil);
        while (cache.size > maxEntries) {
          const oldest = cache.keys().next().value;
          if (oldest === undefined) break;
          cache.delete(oldest);
        }
      }
    }
    return null;
  };
}

// ── Adapters for the Deno side (structural types, no supabase-js import) ──

export interface AuthErrorLike {
  message?: string;
  status?: number;
}

export interface SupabaseAuthLike {
  auth: {
    getUser(jwt: string): PromiseLike<{
      data: { user: { id: string } | null } | null;
      error: AuthErrorLike | null;
    }>;
  };
}

/**
 * getUserId for createAdminAuthGuard, from a service-role supabase-js client.
 * A 4xx from the auth server (bad or expired token) is null; a network error
 * (status 0), a 5xx or an error without a status throws, so the guard answers
 * 503 instead of a misleading 401.
 */
export function userIdFromSupabase(client: SupabaseAuthLike) {
  return async (jwt: string): Promise<string | null> => {
    const { data, error } = await client.auth.getUser(jwt);
    if (error) {
      const status = typeof error.status === "number" ? error.status : undefined;
      if (status !== undefined && status >= 400 && status < 500) return null;
      throw new Error(
        `auth.getUser failed (status ${status ?? "none"}): ${error.message || "unknown error"}`,
      );
    }
    const id = data && data.user ? data.user.id : null;
    return typeof id === "string" && id ? id : null;
  };
}

export interface ProfilesClientLike {
  from(table: string): {
    select(columns: string): {
      eq(column: string, value: string): {
        maybeSingle(): PromiseLike<{
          data: { role?: string | null } | null;
          error: { message: string } | null;
        }>;
      };
    };
  };
}

/** getRole for createAdminAuthGuard: profiles.role by user id. Throws on error. */
export function roleFromProfiles(client: ProfilesClientLike) {
  return async (userId: string): Promise<string | null> => {
    const { data, error } = await client
      .from("profiles")
      .select("role")
      .eq("id", userId)
      .maybeSingle();
    if (error) throw new Error(`profiles lookup failed: ${error.message}`);
    return data?.role ?? null;
  };
}
