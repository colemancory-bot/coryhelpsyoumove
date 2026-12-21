// Main-line-only checks for the CMA caller guard: cma-pdf's wiring, crm.js
// sending the admin's session token, the admin.html cache buster, and the
// migration that adds x-cron-secret to the weekly cma-extract-features cron.
// The guard itself and the cma-engine / cma-extract-features wiring are
// tested in test/admin-auth.test.mjs, which is kept byte-identical with
// feat/cma-accuracy-phase0-1.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

// ── cma-pdf checks the caller before reading the body ──

test("cma-pdf runs requireAdmin before it reads the request body", () => {
  const src = read("supabase/functions/cma-pdf/index.ts");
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

test("cma-pdf does not accept the cron secret", () => {
  const src = read("supabase/functions/cma-pdf/index.ts");
  assert.doesNotMatch(src, /cronGuard|createCronAuthGuard/);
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
  // v=9 shipped the admin-auth wiring; later bumps must keep it at 9 or above.
  const tags = [...html.matchAll(/<script src="crm\.js\?v=(\d+)"><\/script>/g)];
  assert.equal(tags.length, 1, "admin.html loads crm.js exactly once");
  assert.ok(Number(tags[0][1]) >= 9, `crm.js?v=${tags[0][1]} is older than v=9`);
  assert.doesNotMatch(html, /crm\.js(?!\?v=\d+")/);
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
