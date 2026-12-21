// Caller check for the admin-only CMA edge functions (cma-engine, cma-pdf,
// cma-extract-features). Node strips the TypeScript types, so the shared
// helper is imported directly.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createAdminAuthGuard,
  roleFromProfiles,
  userIdFromSupabase,
} from "../supabase/functions/_shared/admin-auth.ts";
import { CRON_SECRET_HEADER, createCronAuthGuard } from "../supabase/functions/_shared/cron-auth.ts";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

const SERVICE_KEY = "service-role-key-for-tests";
const ADMIN_ID = "11111111-2222-3333-4444-555555555555";
const T0 = 1_800_000_000_000; // ms

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
function jwt(payload) {
  return `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}.signature`;
}
// A signed-in user's access token, valid for an hour from T0.
function userToken(extra = {}) {
  return jwt({ sub: ADMIN_ID, role: "authenticated", exp: T0 / 1000 + 3600, ...extra });
}
// The public anon key that ships in crm.js (and app.js).
const ANON_KEY = /var SUPABASE_KEY = '([^']+)'/.exec(read("crm.js"))[1];

function req(headers = {}) {
  return new Request("https://example.test/functions/v1/cma-engine", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ action: "list-reports" }),
  });
}
const bearer = (token) => req({ Authorization: `Bearer ${token}` });

function guard({ userId = ADMIN_ID, role = "admin", t, ...rest } = {}) {
  const calls = { user: 0, role: 0, tokens: [], ids: [] };
  const requireAdmin = createAdminAuthGuard({
    serviceRoleKey: SERVICE_KEY,
    now: t ? () => t.now : () => T0,
    getUserId: async (token) => {
      calls.user++;
      calls.tokens.push(token);
      const v = typeof userId === "function" ? userId(token) : userId;
      if (v instanceof Error) throw v;
      return v;
    },
    getRole: async (id) => {
      calls.role++;
      calls.ids.push(id);
      const v = typeof role === "function" ? role(id) : role;
      if (v instanceof Error) throw v;
      return v;
    },
    ...rest,
  });
  return { requireAdmin, calls };
}

async function quietly(fn) {
  const original = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = original;
  }
}

// ── (a)-(d): rejected or allowed without any lookup ──

test("anon key (what crm.js used to send) gets 401 with zero lookups", async () => {
  const { requireAdmin, calls } = guard();
  for (const token of [ANON_KEY, jwt({ iss: "supabase", role: "anon", exp: T0 / 1000 + 60 })]) {
    const res = await requireAdmin(req({ Authorization: `Bearer ${token}`, apikey: token }));
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: "Unauthorized" });
  }
  assert.equal(calls.user, 0);
  assert.equal(calls.role, 0);
});

test("no Authorization header, or a non-bearer one, gets 401 with zero lookups", async () => {
  const { requireAdmin, calls } = guard();
  assert.equal((await requireAdmin(req())).status, 401);
  assert.equal((await requireAdmin(req({ Authorization: "Basic dXNlcjpwYXNz" }))).status, 401);
  assert.equal((await requireAdmin(req({ Authorization: "Bearer " }))).status, 401);
  assert.equal(calls.user + calls.role, 0);
});

test("service-role bearer is let through with zero lookups", async () => {
  const { requireAdmin, calls } = guard();
  assert.equal(await requireAdmin(bearer(SERVICE_KEY)), null);
  assert.equal(await requireAdmin(req({ authorization: `bearer  ${SERVICE_KEY} ` })), null);
  assert.equal(calls.user + calls.role, 0);
});

test("a service_role-shaped token that is not our key gets 401 with zero lookups", async () => {
  const { requireAdmin, calls } = guard();
  const forged = jwt({ role: "service_role", sub: ADMIN_ID, exp: T0 / 1000 + 60 });
  assert.equal((await requireAdmin(bearer(forged))).status, 401);
  assert.equal(calls.user + calls.role, 0);
});

test("a token without a sub gets 401 with zero lookups", async () => {
  const { requireAdmin, calls } = guard();
  assert.equal((await requireAdmin(bearer(jwt({ role: "authenticated" })))).status, 401);
  assert.equal((await requireAdmin(bearer(jwt({ role: "authenticated", sub: "" })))).status, 401);
  assert.equal((await requireAdmin(bearer(jwt({ role: "authenticated", sub: 42 })))).status, 401);
  assert.equal(calls.user + calls.role, 0);
});

test("malformed tokens are never allowed", async () => {
  // getUserId answers "admin" for anything, so only the decode step can stop these.
  const { requireAdmin } = guard();
  const bad = [
    "not-a-jwt",
    "a.b.c",
    "a.%%%.c",
    `x.${Buffer.from("null").toString("base64url")}.y`,
    `x.${Buffer.from("[1,2]").toString("base64url")}.y`,
    `x.${Buffer.from('"str"').toString("base64url")}.y`,
    `${userToken()}.extra`,
  ];
  for (const token of bad) {
    const res = await requireAdmin(bearer(token));
    assert.ok(res, `allowed malformed token ${token}`);
    assert.equal(res.status, 401, token);
  }
});

// ── (e)-(h): admin lookups and the cache ──

test("an admin's token is let through, and a second call is served from the cache", async () => {
  const { requireAdmin, calls } = guard();
  const token = userToken();
  assert.equal(await requireAdmin(bearer(token)), null);
  assert.equal(await requireAdmin(bearer(token)), null);
  assert.equal(calls.user, 1);
  assert.equal(calls.role, 1);
  assert.deepEqual(calls.tokens, [token]);
  assert.deepEqual(calls.ids, [ADMIN_ID]);
});

test("cache entries expire after cacheTtlMs", async () => {
  const t = { now: T0 };
  const { requireAdmin, calls } = guard({ t, cacheTtlMs: 60_000 });
  const token = userToken();
  assert.equal(await requireAdmin(bearer(token)), null);
  t.now = T0 + 59_999;
  assert.equal(await requireAdmin(bearer(token)), null);
  assert.equal(calls.user, 1);
  t.now = T0 + 60_000;
  assert.equal(await requireAdmin(bearer(token)), null);
  assert.equal(calls.user, 2);
});

test("cache entries never outlive the token's exp, even inside the TTL", async () => {
  const t = { now: T0 };
  const { requireAdmin, calls } = guard({ t, cacheTtlMs: 60_000 });
  const token = userToken({ exp: T0 / 1000 + 10 }); // expires 10 s from now
  assert.equal(await requireAdmin(bearer(token)), null);
  t.now = T0 + 9_000;
  assert.equal(await requireAdmin(bearer(token)), null);
  assert.equal(calls.user, 1);
  t.now = T0 + 10_000;
  await requireAdmin(bearer(token));
  assert.equal(calls.user, 2, "expired token was served from the cache");
});

test("a token without exp is checked every time (not cached)", async () => {
  const { requireAdmin, calls } = guard();
  const token = jwt({ sub: ADMIN_ID, role: "authenticated" });
  assert.equal(await requireAdmin(bearer(token)), null);
  assert.equal(await requireAdmin(bearer(token)), null);
  assert.equal(calls.user, 2);
});

test("the cache keeps at most maxCacheEntries tokens, dropping the oldest", async () => {
  const { requireAdmin, calls } = guard({ maxCacheEntries: 2 });
  const [a, b, c] = ["a", "b", "c"].map((n) => userToken({ n }));
  for (const tok of [a, b, c]) assert.equal(await requireAdmin(bearer(tok)), null);
  assert.equal(calls.user, 3);
  assert.equal(await requireAdmin(bearer(c)), null);
  assert.equal(await requireAdmin(bearer(b)), null);
  assert.equal(calls.user, 3, "b and c should still be cached");
  assert.equal(await requireAdmin(bearer(a)), null);
  assert.equal(calls.user, 4, "a should have been evicted");
});

test("a signed-in non-admin gets 403", async () => {
  for (const role of ["user", "agent", "", null]) {
    const { requireAdmin, calls } = guard({ role });
    const res = await requireAdmin(bearer(userToken()));
    assert.equal(res.status, 403, String(role));
    assert.deepEqual(await res.json(), { error: "Admin access required" });
    assert.equal(calls.role, 1);
  }
});

test("an invalid or expired token (getUserId null) gets 401 and no role lookup", async () => {
  const { requireAdmin, calls } = guard({ userId: null });
  const res = await requireAdmin(bearer(userToken()));
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "Unauthorized" });
  assert.equal(calls.user, 1);
  assert.equal(calls.role, 0);
});

test("auth service failure (getUserId throws) is a 503, not a pass", async () => {
  const { requireAdmin, calls } = guard({ userId: new Error("auth down") });
  const res = await quietly(() => requireAdmin(bearer(userToken())));
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: "Auth check unavailable" });
  assert.equal(calls.role, 0);
});

test("profiles read failure (getRole throws) is a 503, not a pass", async () => {
  const { requireAdmin } = guard({ role: new Error("db down") });
  const res = await quietly(() => requireAdmin(bearer(userToken())));
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: "Auth check unavailable" });
});

test("denials are not cached", async () => {
  let role = "user";
  const { requireAdmin, calls } = guard({ role: () => role });
  const token = userToken();
  assert.equal((await requireAdmin(bearer(token))).status, 403);
  role = "admin";
  assert.equal(await requireAdmin(bearer(token)), null);
  assert.equal(calls.role, 2);

  let id = null;
  const g2 = guard({ userId: () => id });
  assert.equal((await g2.requireAdmin(bearer(token))).status, 401);
  id = ADMIN_ID;
  assert.equal(await g2.requireAdmin(bearer(token)), null);
  assert.equal(g2.calls.user, 2);

  let fail = true;
  const g3 = guard({ userId: () => (fail ? new Error("blip") : ADMIN_ID) });
  assert.equal((await quietly(() => g3.requireAdmin(bearer(token)))).status, 503);
  fail = false;
  assert.equal(await g3.requireAdmin(bearer(token)), null);
  assert.equal(g3.calls.user, 2);
});

// ── (b): the cron path ──

test("x-cron-secret is judged by cronGuard alone (allow and deny)", async () => {
  const seen = [];
  let verdict = null;
  const { requireAdmin, calls } = guard({
    cronGuard: async (r) => {
      seen.push(r);
      return verdict;
    },
  });
  const cronReq = req({ Authorization: `Bearer ${ANON_KEY}`, [CRON_SECRET_HEADER]: "s3cret" });
  assert.equal(await requireAdmin(cronReq), null);
  assert.equal(seen[0], cronReq);

  verdict = new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
  const res = await requireAdmin(req({ Authorization: `Bearer ${userToken()}`, [CRON_SECRET_HEADER]: "wrong" }));
  assert.equal(res.status, 401);
  assert.equal(calls.user + calls.role, 0, "the cron path must not fall back to the admin lookup");
});

test("x-cron-secret with the real cron guard: right secret in, wrong secret out", async () => {
  const cronGuard = createCronAuthGuard({ serviceRoleKey: SERVICE_KEY, loadSecret: async () => "s3cret" });
  const { requireAdmin } = guard({ cronGuard });
  const anon = { Authorization: `Bearer ${ANON_KEY}` };
  assert.equal(await requireAdmin(req({ ...anon, [CRON_SECRET_HEADER]: "s3cret" })), null);
  assert.equal((await requireAdmin(req({ ...anon, [CRON_SECRET_HEADER]: "s3cre" }))).status, 401);
});

test("x-cron-secret without a cronGuard gets 401, even next to an admin token", async () => {
  const { requireAdmin, calls } = guard();
  const res = await requireAdmin(req({ Authorization: `Bearer ${userToken()}`, [CRON_SECRET_HEADER]: "s3cret" }));
  assert.equal(res.status, 401);
  assert.equal(calls.user + calls.role, 0);
});

test("a cronGuard that throws is a 503, not a pass", async () => {
  const { requireAdmin } = guard({
    cronGuard: async () => {
      throw new Error("boom");
    },
  });
  const res = await quietly(() => requireAdmin(req({ [CRON_SECRET_HEADER]: "s3cret" })));
  assert.equal(res.status, 503);
});

// ── Response shape ──

test("rejection responses carry the CORS headers and a JSON body", async () => {
  const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization" };
  const cases = [
    [guard({ headers }), req(), 401],
    [guard({ headers, role: "user" }), bearer(userToken()), 403],
    [guard({ headers, role: new Error("x") }), bearer(userToken()), 503],
  ];
  for (const [{ requireAdmin }, r, status] of cases) {
    const res = await quietly(() => requireAdmin(r));
    assert.equal(res.status, status);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.equal(res.headers.get("access-control-allow-headers"), "authorization");
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.equal(typeof (await res.json()).error, "string");
  }
});

// ── Adapters ──

test("userIdFromSupabase maps auth.getUser results", async () => {
  const client = (result) => {
    const seen = [];
    return {
      seen,
      auth: {
        getUser: async (j) => {
          seen.push(j);
          return result;
        },
      },
    };
  };
  const ok = client({ data: { user: { id: ADMIN_ID } }, error: null });
  assert.equal(await userIdFromSupabase(ok)("tok"), ADMIN_ID);
  assert.deepEqual(ok.seen, ["tok"]);

  assert.equal(await userIdFromSupabase(client({ data: { user: null }, error: null }))("t"), null);
  for (const status of [400, 401, 403, 404, 499]) {
    const c = client({ data: { user: null }, error: { message: "bad jwt", status } });
    assert.equal(await userIdFromSupabase(c)("t"), null, `status ${status}`);
  }
  for (const error of [
    { message: "fetch failed", status: 0 },
    { message: "upstream", status: 500 },
    { message: "gateway", status: 503 },
    { message: "no status" },
  ]) {
    const c = client({ data: { user: null }, error });
    await assert.rejects(userIdFromSupabase(c)("t"), /auth\.getUser failed/, JSON.stringify(error));
  }
});

test("roleFromProfiles reads profiles.role by id and surfaces errors", async () => {
  const client = (result) => {
    const seen = {};
    return {
      seen,
      from(table) {
        seen.table = table;
        return {
          select(cols) {
            seen.cols = cols;
            return {
              eq(col, val) {
                seen.eq = [col, val];
                return { maybeSingle: async () => result };
              },
            };
          },
        };
      },
    };
  };
  const c = client({ data: { role: "admin" }, error: null });
  assert.equal(await roleFromProfiles(c)(ADMIN_ID), "admin");
  assert.deepEqual(c.seen, { table: "profiles", cols: "role", eq: ["id", ADMIN_ID] });
  assert.equal(await roleFromProfiles(client({ data: null, error: null }))(ADMIN_ID), null);
  assert.equal(await roleFromProfiles(client({ data: { role: null }, error: null }))(ADMIN_ID), null);
  await assert.rejects(
    roleFromProfiles(client({ data: null, error: { message: "permission denied" } }))(ADMIN_ID),
    /permission denied/,
  );
});

test("guard wired to the adapters: admin in, 401 from auth is a 401, non-admin 403", async () => {
  const make = (authResult, profileResult) =>
    createAdminAuthGuard({
      serviceRoleKey: SERVICE_KEY,
      now: () => T0,
      getUserId: userIdFromSupabase({ auth: { getUser: async () => authResult } }),
      getRole: roleFromProfiles({
        from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => profileResult }) }) }),
      }),
    });
  const user = { data: { user: { id: ADMIN_ID } }, error: null };
  assert.equal(await make(user, { data: { role: "admin" }, error: null })(bearer(userToken())), null);
  const expired = { data: { user: null }, error: { message: "JWT expired", status: 403 } };
  assert.equal((await make(expired, { data: null, error: null })(bearer(userToken()))).status, 401);
  assert.equal((await make(user, { data: { role: "user" }, error: null })(bearer(userToken()))).status, 403);
});

// ── Static checks: the shared file stays loadable under Node ──

test("admin-auth.ts imports nothing but ./cron-auth.ts", () => {
  const src = read("supabase/functions/_shared/admin-auth.ts");
  const imports = [...src.matchAll(/^\s*import\b[^;]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ["./cron-auth.ts"]);
  assert.doesNotMatch(src, /\bDeno\./);
});

// ── Wiring: each CMA function checks the caller before reading the body ──

const GATED = ["cma-engine", "cma-pdf", "cma-extract-features"];

for (const fn of GATED) {
  test(`${fn} runs requireAdmin before it reads the request body`, () => {
    const src = read(`supabase/functions/${fn}/index.ts`);
    assert.match(src, /from "\.\.\/_shared\/admin-auth\.ts"/);
    const handler = src.search(/Deno\.serve\(async \(req/);
    assert.ok(handler > 0, "handler not found");
    const built = src.indexOf("createAdminAuthGuard(");
    assert.ok(built > 0 && built < handler, "guard must be built once at module scope");
    const options = src.indexOf('req.method === "OPTIONS"', handler);
    const check = src.indexOf("const denied = await requireAdmin(req);", handler);
    const body = src.indexOf("await req.json()", handler);
    assert.ok(check > handler, "requireAdmin not called in the handler");
    assert.ok(options > handler && options < check, "guard must come after the OPTIONS early return");
    assert.ok(body > 0, "handler reads no body?");
    assert.ok(check < body, "body is read before the caller check");
    assert.match(src.slice(check, body), /if \(denied\) return denied;/);
    assert.match(src.slice(0, src.indexOf("\nimport ")), /\/\/ Auth: /, "header comment needs an Auth: line");
  });
}

test("only cma-extract-features accepts the cron secret", () => {
  const extract = read("supabase/functions/cma-extract-features/index.ts");
  assert.match(extract, /cronGuard:\s*createCronAuthGuard\(/);
  assert.match(extract, /loadSecret:\s*\(\)\s*=>\s*loadCronSecretFromVault\(/);
  for (const fn of ["cma-engine", "cma-pdf"]) {
    const src = read(`supabase/functions/${fn}/index.ts`);
    assert.doesNotMatch(src, /cronGuard|createCronAuthGuard/, fn);
  }
});

// ── crm.js sends the signed-in admin's token, not the anon key ──

test("crm.js calls the CMA functions with the session token", () => {
  const src = read("crm.js");
  const calls = [...src.matchAll(/fetch\((CMA_FUNC_URL|CMA_EXTRACT_URL|CMA_PDF_URL)\s*,/g)];
  assert.deepEqual(calls.map((m) => m[1]).sort(), ["CMA_EXTRACT_URL", "CMA_FUNC_URL", "CMA_PDF_URL"]);
  for (const m of calls) {
    const opts = src.slice(m.index, src.indexOf("});", m.index));
    assert.doesNotMatch(opts, /'Bearer ' \+ SUPABASE_KEY/, `${m[1]} still sends the anon key as the bearer`);
    assert.match(opts, /headers:\s*await cmaAuthHeaders\(\)/, `${m[1]} must use cmaAuthHeaders()`);
  }
  const helper = src.slice(src.indexOf("async function cmaAuthHeaders"), src.indexOf("function cmaWarnIfDenied"));
  assert.match(helper, /_sb\.auth\.getSession\(\)/);
  assert.match(helper, /access_token/);
});

test("admin.html loads the new crm.js", () => {
  const html = read("admin.html");
  assert.match(html, /<script src="crm\.js\?v=9"><\/script>/);
  assert.doesNotMatch(html, /crm\.js\?v=(?!9")/);
});

// ── Migration: the weekly extract cron can be patched ──

test("the cma-extract-features cron command matches the migration's patterns", () => {
  const migration = read("supabase/migrations/20261221000040_cma_extract_cron_secret.sql");
  // Job selection, as written in the migration (Postgres \M = end of word).
  const selections = [...migration.matchAll(/command ~ '([^']+)'/g)].map((m) => m[1]);
  assert.equal(selections.length, 2, "expected the loop and the final check");
  assert.equal(new Set(selections).size, 1, "loop and final check must select the same jobs");
  const selectsJob = new RegExp(selections[0].replace(/\\M/g, "\\b"));
  // Same pattern the migration's regexp_replace uses.
  const headersRe = /'(\(headers\\s\*:=\\s\*jsonb_build_object\\s\*\\\(\))'/.exec(migration);
  assert.ok(headersRe, "regexp_replace pattern not found in the migration");
  const patchable = new RegExp(headersRe[1]);

  const cronSql = read("supabase/migrations/20260714000002_cma_extract_new_cron.sql");
  const command = /\$\$([\s\S]*?)\$\$/.exec(cronSql)[1];
  assert.match(command, selectsJob, "migration would not select the weekly job");
  assert.doesNotMatch(command, /x-cron-secret/);
  assert.match(command, patchable, "migration could not add the header to the weekly job");

  // After the patch the job sends the secret and would not be selected again.
  const header = "\n      'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret' LIMIT 1),";
  // The migration writes it as an E'' string: a literal \n and doubled quotes.
  assert.ok(migration.includes("\\n" + header.slice(1).replace(/'/g, "''")), "inserted header text changed");
  const patched = command.replace(patchable, (m) => m + header);
  assert.match(patched, /jsonb_build_object\(\n\s+'x-cron-secret', \(SELECT decrypted_secret/);
  assert.match(patched, /x-cron-secret/);
  assert.match(patched, /"action":"extract-new"/);

  assert.match(migration, /DO NOT PUSH UNTIL CORY APPROVES/);
  assert.match(migration, /20261221000020_cron_secret_for_sync_functions\.sql/);
});
