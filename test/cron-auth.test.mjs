// Caller check for the cron-only edge functions (mls-sync, navica-sync,
// search-alerts, public-records-sync). Node strips the TypeScript types, so the
// shared helper is imported directly.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  CRON_SECRET_HEADER,
  createCronAuthGuard,
  hasServiceRoleBearer,
  loadCronSecretFromVault,
  safeEqual,
} from "../supabase/functions/_shared/cron-auth.ts";

const SECRET = "c0ffee".repeat(10);
const SERVICE_KEY = "service-role-key-for-tests";
// Shape of the public anon JWT that ships in app.js.
const ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiJ9.sig";

function req(headers = {}) {
  return new Request("https://example.test/functions/v1/mls-sync", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ action: "health", filter: "ListingId eq 'X'", expand: "Documents" }),
  });
}

function guard({ secret = SECRET, serviceRoleKey = SERVICE_KEY, now } = {}) {
  const calls = { load: 0 };
  const requireCronAuth = createCronAuthGuard({
    serviceRoleKey,
    now,
    loadSecret: async () => {
      calls.load++;
      if (secret instanceof Error) throw secret;
      return secret;
    },
  });
  return { requireCronAuth, calls };
}

test("anon-key caller (what app.js can send) gets 401 without a database read", async () => {
  const { requireCronAuth, calls } = guard();
  const res = await requireCronAuth(req({ Authorization: `Bearer ${ANON_KEY}`, apikey: ANON_KEY }));
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "Unauthorized" });
  assert.equal(calls.load, 0);
});

test("no headers at all gets 401", async () => {
  const { requireCronAuth } = guard();
  assert.equal((await requireCronAuth(req())).status, 401);
});

test("wrong cron secret gets 401", async () => {
  const { requireCronAuth } = guard();
  const res = await requireCronAuth(req({ [CRON_SECRET_HEADER]: SECRET.slice(1) + "x" }));
  assert.equal(res.status, 401);
});

test("the cron's header (anon bearer + x-cron-secret) is let through", async () => {
  const { requireCronAuth } = guard();
  const res = await requireCronAuth(
    req({ Authorization: `Bearer ${ANON_KEY}`, [CRON_SECRET_HEADER]: SECRET }),
  );
  assert.equal(res, null);
});

test("service-role bearer is let through without a database read", async () => {
  const { requireCronAuth, calls } = guard();
  assert.equal(await requireCronAuth(req({ Authorization: `Bearer ${SERVICE_KEY}` })), null);
  assert.equal(await requireCronAuth(req({ authorization: `bearer  ${SERVICE_KEY} ` })), null);
  assert.equal(calls.load, 0);
});

test("empty service-role key never matches an empty bearer", async () => {
  const { requireCronAuth } = guard({ serviceRoleKey: "" });
  assert.equal((await requireCronAuth(req({ Authorization: "Bearer " }))).status, 401);
  assert.equal(hasServiceRoleBearer(req({ Authorization: "Bearer " }), ""), false);
});

test("fails closed when no secret is configured", async () => {
  const { requireCronAuth } = guard({ secret: "" });
  assert.equal((await requireCronAuth(req({ [CRON_SECRET_HEADER]: "anything" }))).status, 401);
});

test("secret lookup failure is a 503, not a pass", async () => {
  const { requireCronAuth } = guard({ secret: new Error("db down") });
  const original = console.error;
  console.error = () => {};
  try {
    const res = await requireCronAuth(req({ [CRON_SECRET_HEADER]: SECRET }));
    assert.equal(res.status, 503);
  } finally {
    console.error = original;
  }
});

test("secret is cached for five minutes, then read again", async () => {
  let t = 1_000_000;
  const { requireCronAuth, calls } = guard({ now: () => t });
  const ok = () => req({ [CRON_SECRET_HEADER]: SECRET });
  assert.equal(await requireCronAuth(ok()), null);
  assert.equal(await requireCronAuth(ok()), null);
  assert.equal((await requireCronAuth(req({ [CRON_SECRET_HEADER]: "nope" }))).status, 401);
  assert.equal(calls.load, 1);
  t += 5 * 60 * 1000 + 1;
  assert.equal(await requireCronAuth(ok()), null);
  assert.equal(calls.load, 2);
});

test("rejection responses carry the CORS headers they were given", async () => {
  const requireCronAuth = createCronAuthGuard({
    serviceRoleKey: SERVICE_KEY,
    loadSecret: async () => SECRET,
    headers: { "Access-Control-Allow-Origin": "*" },
  });
  const res = await requireCronAuth(req());
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.equal(res.headers.get("content-type"), "application/json");
});

test("safeEqual", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(safeEqual("", ""), true);
});

test("loadCronSecretFromVault reads the RPC and surfaces errors", async () => {
  assert.equal(await loadCronSecretFromVault({ rpc: async () => ({ data: SECRET, error: null }) }), SECRET);
  assert.equal(await loadCronSecretFromVault({ rpc: async () => ({ data: null, error: null }) }), "");
  await assert.rejects(
    loadCronSecretFromVault({ rpc: async () => ({ data: null, error: { message: "denied" } }) }),
    /denied/,
  );
});

// ── Wiring: each gated function checks the caller before reading the body ──

const GATED = ["mls-sync", "navica-sync", "search-alerts", "public-records-sync"];

for (const fn of GATED) {
  test(`${fn} runs requireCronAuth before it reads the request body`, () => {
    const src = readFileSync(new URL(`../supabase/functions/${fn}/index.ts`, import.meta.url), "utf8");
    assert.match(src, /from "\.\.\/_shared\/cron-auth\.ts"/);
    const handler = src.search(/(Deno\.serve|serve)\(async \(req/);
    assert.ok(handler > 0, "handler not found");
    const check = src.indexOf("await requireCronAuth(req)", handler);
    const body = src.indexOf("await req.json()", handler);
    assert.ok(check > handler, "requireCronAuth not called in the handler");
    assert.ok(body === -1 || check < body, "body is read before the caller check");
  });
}

// ── Migration: every cron command shape in our history can be patched ──

test("every cron command that calls a gated function has the headers shape the migration patches", () => {
  const dir = new URL("../supabase/migrations/", import.meta.url);
  const gated = /\/functions\/v1\/(mls-sync|navica-sync|search-alerts|public-records-sync)'/;
  // Same pattern the migration's regexp_replace uses.
  const patchable = /headers\s*:=\s*jsonb_build_object\s*\(/;
  let seen = 0;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql"))) {
    const sql = readFileSync(new URL(file, dir), "utf8");
    for (const call of sql.split("net.http_post(").slice(1)) {
      const stmt = call.slice(0, call.indexOf(");"));
      if (!gated.test(stmt)) continue;
      seen++;
      assert.match(stmt, patchable, `${file}: cron command the migration could not patch`);
    }
  }
  assert.ok(seen >= 10, `expected the known cron commands, saw ${seen}`);
});
