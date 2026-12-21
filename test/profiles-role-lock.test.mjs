// profiles.role is the CRM admin rule, so signed-in users must not be able to
// set it (20261221000030_profiles_lock_role.sql). The trigger rejects any
// role change made through the REST API, so the site itself must never send
// `role` when it writes a profile, or that write would start failing.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const MIGRATION = "supabase/migrations/20261221000030_profiles_lock_role.sql";

// Every `.from('profiles').insert|upsert|update({ ... })` payload in a file.
function profileWritePayloads(src) {
  const out = [];
  const re = /from\(\s*['"]profiles['"]\s*\)\s*\.\s*(insert|upsert|update)\s*\(\s*\{/g;
  let m;
  while ((m = re.exec(src))) {
    let depth = 1;
    let i = re.lastIndex;
    while (i < src.length && depth > 0) {
      if (src[i] === "{") depth++;
      else if (src[i] === "}") depth--;
      i++;
    }
    out.push({ op: m[1], body: src.slice(re.lastIndex, i - 1) });
  }
  return out;
}

test("the site writes profiles without a role field", () => {
  for (const file of ["app.js", "crm.js"]) {
    const writes = profileWritePayloads(readFileSync(file, "utf8"));
    for (const w of writes) {
      assert.doesNotMatch(
        w.body,
        /\brole\s*:/,
        `${file} ${w.op}s profiles with a role field; the role-lock trigger would reject it`,
      );
    }
    if (file === "app.js") assert.ok(writes.length >= 4, "expected app.js profile writes to be found");
  }
});

test("role-lock migration guards INSERT and UPDATE for the API roles only", () => {
  const sql = readFileSync(MIGRATION, "utf8").replace(/--.*$/gm, "");
  assert.match(sql, /BEFORE INSERT OR UPDATE ON public\.profiles/);
  assert.match(sql, /current_user IN \('anon', 'authenticated'\)/);
  assert.match(sql, /NEW\.role := 'user'/);
  assert.match(sql, /NEW\.role IS DISTINCT FROM OLD\.role/);
  // Must run as the caller, or current_user would always be the owner.
  assert.doesNotMatch(sql, /SECURITY DEFINER/);
});
