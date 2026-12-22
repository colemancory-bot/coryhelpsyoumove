// On-demand gallery fill (20261222000050): a visitor who opens a listing whose
// gallery is not fully on R2 asks request_listing_photos to put it at the
// front of the fill pass, and Cory's own listings always go first. The
// migration is checked as text (the SQL itself was run against PGlite while
// it was written).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseBackfillOptions } from "../supabase/functions/navica-sync/helpers.ts";

// CRLF checkouts (core.autocrlf) read the same as LF ones.
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const SQL = read("supabase/migrations/20261222000050_media_fill_requests.sql");
const SQL40 = read("supabase/migrations/20261222000040_backfill_queue_cover_index.sql");
const MLS_SYNC = read("supabase/functions/mls-sync/index.ts");
const NAVICA = read("supabase/functions/navica-sync/index.ts");

const between = (src, a, b, from = 0) => {
  const i = src.indexOf(a, from);
  assert.ok(i > -1, `not found: ${a}`);
  const j = src.indexOf(b, i + a.length);
  assert.ok(j > -1, `not found after ${a}: ${b}`);
  return src.slice(i, j);
};
const fnBody = (src, name) => between(src, `CREATE OR REPLACE FUNCTION public.${name}(`, "$fn$;");
const RPC = fnBody(SQL, "request_listing_photos");
const QUEUE = fnBody(SQL, "mls_media_backfill_queue");
const QUEUE40 = fnBody(SQL40, "mls_media_backfill_queue");
// From the mode test through the priority branch's closing END IF.
const priorityBranch = (body) => {
  const start = body.indexOf("  IF p_priority IS NOT NULL AND p_priority >= 1 THEN");
  const end = body.indexOf("    RETURN;\n  END IF;\n", start);
  assert.ok(start > -1 && end > start, "priority branch not found");
  return body.slice(start, end + "    RETURN;\n  END IF;\n".length);
};
const PRIORITY = priorityBranch(QUEUE);
const STEP_A = between(QUEUE, "-- Fill, step a", "-- Fill, step b");
const STEP_B = between(QUEUE, "-- Fill, step b", "-- Fill, step c");
const STEP_C = between(QUEUE, "-- Fill, step c", "-- Fill, step d");
const STEP_D = QUEUE.slice(QUEUE.indexOf("-- Fill, step d"));

// The queue's row gates (20261222000020 / 20261222000040), word for word.
const GATES = [
  "l.is_winner = TRUE",
  "l.mlg_can_view = TRUE",
  "l.standard_status IN ('Active', 'Active Under Contract', 'Pending')",
  "l.property_type <> 'Residential Lease'",
  "l.property_type <> 'Commercial Lease'",
  "COALESCE(l.internet_entire_listing_display_yn, TRUE) = TRUE",
  "'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::text[]))",
];
// idx_mls_media_no_local_url's predicate, as the EXISTS must spell it.
const MISSING = "AND (m.local_url = '' OR m.local_url IS NULL)";
const CORY = "list_agent_key IN ('CAR216043691', '5a1ed2391811b917c5bbfbb992645538')";
const SIX_HOURS = "WHERE mls_media_fill_requests.requested_at < now() - interval '6 hours';";
const PENDING = "served_at IS NULL OR served_at < requested_at";

// ── Request table ──
test("request table: RLS on, no policies, nothing granted to anon or authenticated", () => {
  const ddl = between(SQL, "CREATE TABLE IF NOT EXISTS public.mls_media_fill_requests (", ");");
  for (const col of [
    "listing_key   text        PRIMARY KEY",
    "requested_at  timestamptz NOT NULL DEFAULT now()",
    "served_at     timestamptz,",
    "request_count int         NOT NULL DEFAULT 1",
  ]) assert.ok(ddl.includes(col), col);
  assert.ok(!/REFERENCES/i.test(ddl), "no FK: a sync delete is never blocked");
  assert.ok(SQL.includes("ALTER TABLE public.mls_media_fill_requests ENABLE ROW LEVEL SECURITY;"));
  assert.ok(!/CREATE POLICY/i.test(SQL), "no policies");
  assert.ok(SQL.includes("REVOKE ALL ON TABLE public.mls_media_fill_requests FROM PUBLIC, anon, authenticated;"));
  const grants = [...SQL.matchAll(/^GRANT [^;]*ON TABLE public\.mls_media_fill_requests TO ([^;]+);/gm)].map((m) => m[1].trim());
  assert.deepEqual(grants, ["service_role"]);
  assert.ok(SQL.indexOf("ENABLE ROW LEVEL SECURITY") < SQL.indexOf("CREATE OR REPLACE FUNCTION"), "RLS on before any function can write");
  // The pending index predicate is the one the fill branch filters on.
  assert.ok(SQL.includes(`ON public.mls_media_fill_requests (requested_at)\n  WHERE ${PENDING};`));
  assert.ok(STEP_B.includes(`WHERE (r.served_at IS NULL OR r.served_at < r.requested_at)`));
});

// ── Visitor RPC ──
test("request_listing_photos: boolean, SECURITY DEFINER with a pinned search_path, for anon", () => {
  const head = between(SQL, "CREATE OR REPLACE FUNCTION public.request_listing_photos(p_listing_key text)", "AS $fn$");
  for (const line of ["RETURNS boolean", "LANGUAGE plpgsql", "VOLATILE", "SECURITY DEFINER", "SET search_path = public, pg_temp"]) {
    assert.ok(head.includes(line), line);
  }
  assert.ok(SQL.includes("REVOKE ALL ON FUNCTION public.request_listing_photos(text) FROM PUBLIC;"));
  assert.ok(SQL.includes("GRANT EXECUTE ON FUNCTION public.request_listing_photos(text) TO anon, authenticated, service_role;"));
  assert.ok(SQL.indexOf("REVOKE ALL ON FUNCTION public.request_listing_photos") < SQL.indexOf("GRANT EXECUTE ON FUNCTION public.request_listing_photos"));
});

test("request_listing_photos: bad keys refused before any read; only gated listings with a missing photo", () => {
  assert.ok(RPC.includes("IF p_listing_key IS NULL OR p_listing_key = '' OR length(p_listing_key) > 64 THEN\n    RETURN FALSE;"));
  assert.ok(RPC.indexOf("RETURN FALSE") < RPC.indexOf("INSERT INTO"));
  // One listing by primary key, every gate, then the partial-index probe.
  assert.ok(RPC.includes("WHERE l.listing_key = p_listing_key"));
  for (const g of GATES) assert.ok(RPC.includes(g), `RPC gate: ${g}`);
  assert.ok(RPC.includes(`WHERE m.listing_key = l.listing_key\n          ${MISSING}`));
  // Rate limit: one write per listing per 6 hours; the answer is "was a row written".
  assert.ok(RPC.includes("ON CONFLICT (listing_key) DO UPDATE"));
  assert.ok(RPC.includes("request_count = mls_media_fill_requests.request_count + 1"));
  assert.ok(RPC.includes(SIX_HOURS));
  assert.ok(RPC.includes("GET DIAGNOSTICS v_written = ROW_COUNT;\n  RETURN v_written > 0;"));
  // It never reads or returns anything else (anon gets a boolean only).
  assert.ok(!/\bSELECT\b[^;]*\bINTO\b/.test(RPC), "no SELECT INTO");
  assert.equal((RPC.match(/RETURN /g) || []).length, 2);
});

// ── Cory's index ──
test("Cory index: built only when missing, INVALID stops the migration, header gives the CONCURRENTLY build", () => {
  const guard = between(SQL, "-- 3. Cory's listings index", "-- 4. Queue");
  assert.ok(guard.includes("c.relname = 'idx_mls_listings_cory_listings'"));
  assert.ok(guard.includes(`IF v_valid IS NULL THEN\n    CREATE INDEX idx_mls_listings_cory_listings\n      ON public.mls_listings (listing_key)\n      WHERE ${CORY};`));
  assert.ok(guard.includes("ELSIF NOT v_valid THEN\n    RAISE EXCEPTION 'idx_mls_listings_cory_listings is INVALID"));
  assert.ok(!/CONCURRENTLY IF NOT EXISTS/.test(guard.replace(/RAISE EXCEPTION '[^']*'/, "")), "no CONCURRENTLY inside the migration");
  // Header: hand build, statement_timeout off, indisvalid check, then db push.
  const header = SQL.slice(0, SQL.indexOf("-- 1. Request table"));
  assert.ok(header.includes("SET statement_timeout = 0;"));
  assert.ok(header.includes(`CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mls_listings_cory_listings\n--          ON public.mls_listings (listing_key)\n--          WHERE ${CORY};`));
  assert.ok(header.includes("SELECT indisvalid FROM pg_index"));
  assert.ok(header.includes("supabase db push --include-all"), "the out-of-order 000030 note");
  assert.ok(/frontend[\s\S]{0,120}request_listing_photos[\s\S]{0,80}404/.test(header), "frontend waits for the migration");
});

test("the query that wants the Cory index repeats its predicate literally", () => {
  assert.ok(STEP_A.includes(`WHERE l.${CORY}\n`), "step a filters on the index predicate first");
  // Every other mention spells it the same way (values, order, quoting).
  const all = [...SQL.matchAll(/list_agent_key IN \([^)]*\)/g)].map((m) => m[0]);
  assert.ok(all.length >= 5);
  for (const p of all) assert.equal(p, CORY);
});

// ── Queue ──
test("queue: signature, return type, attributes and grants unchanged from 000040", () => {
  const head = (src) => between(src, "CREATE OR REPLACE FUNCTION public.mls_media_backfill_queue(", "DECLARE");
  assert.equal(head(SQL), head(SQL40));
  assert.ok(head(SQL).includes("RETURNS TABLE (listing_key text, listing_id text)\nLANGUAGE plpgsql\nVOLATILE\nSECURITY INVOKER\nSET search_path = public\nAS $fn$\n#variable_conflict use_column"));
  assert.ok(QUEUE.includes("v_limit int := LEAST(GREATEST(COALESCE(p_limit, 40), 1), 500);"));
  assert.ok(SQL.includes("REVOKE ALL ON FUNCTION public.mls_media_backfill_queue(text, int, int) FROM PUBLIC, anon, authenticated;"));
  assert.ok(SQL.includes("GRANT EXECUTE ON FUNCTION public.mls_media_backfill_queue(text, int, int) TO service_role;"));
  assert.ok(!/GRANT EXECUTE ON FUNCTION public\.mls_media_backfill_queue[^;]*\b(anon|authenticated)\b/.test(SQL));
});

test("queue: the priority branch is 000040's, character for character, and writes nothing", () => {
  assert.ok(PRIORITY.length > 900);
  assert.equal(PRIORITY, priorityBranch(QUEUE40));
  assert.ok(!/INSERT|UPDATE|DELETE/.test(PRIORITY));
});

test("queue fill: Cory's listings requested, then pending requests, then the random sample", () => {
  // Order of the steps.
  const ia = QUEUE.indexOf("-- Fill, step a"), ib = QUEUE.indexOf("-- Fill, step b"),
    ic = QUEUE.indexOf("-- Fill, step c"), id = QUEUE.indexOf("-- Fill, step d");
  assert.ok(QUEUE.indexOf("RETURN;\n  END IF;") < ia && ia < ib && ib < ic && ic < id);
  // a. Cory: gated, missing a photo, this MLS, same 6-hour rule.
  assert.ok(STEP_A.includes("INSERT INTO mls_media_fill_requests (listing_key)"));
  assert.ok(STEP_A.includes("AND l.originating_system_name = p_source"));
  assert.ok(STEP_A.includes(SIX_HOURS));
  // b. Pending, this MLS, Cory first then oldest, up to the limit; marked served.
  assert.ok(STEP_B.includes("AND l.originating_system_name = p_source"));
  assert.ok(STEP_B.includes(`CASE WHEN l.${CORY}\n                THEN 0 ELSE 1 END AS cory`));
  assert.ok(STEP_B.includes("ORDER BY cory, r.requested_at, r.listing_key\n    LIMIT v_limit"));
  assert.ok(STEP_B.includes("array_agg(q.listing_key ORDER BY q.cory, q.requested_at, q.listing_key)"));
  assert.ok(STEP_B.includes("array_agg(q.listing_id ORDER BY q.cory, q.requested_at, q.listing_key)"));
  const served = between(QUEUE, "IF cardinality(v_keys) > 0 THEN", "END IF;");
  assert.ok(served.includes("UPDATE mls_media_fill_requests r\n      SET served_at = now()\n      WHERE r.listing_key = ANY (v_keys);"));
  assert.ok(served.indexOf("UPDATE") < served.indexOf("RETURN QUERY"), "marked served when returned");
  assert.ok(served.includes("FROM unnest(v_keys, v_ids) WITH ORDINALITY AS k(lk, lid, n)\n      ORDER BY k.n;"));
  // c, d. Remaining slots only, never a listing step b returned.
  assert.ok(QUEUE.includes("v_left := v_limit - cardinality(v_keys);\n  IF v_left < 1 THEN\n    RETURN;"));
  for (const s of [STEP_C, STEP_D]) assert.ok(s.includes("AND l.listing_key <> ALL (v_keys)"));
  assert.ok(STEP_C.includes("LIMIT v_left * 10") && STEP_C.includes("LIMIT v_left;") && STEP_C.includes("IF FOUND THEN"));
  assert.ok(STEP_D.includes("ORDER BY random()\n    LIMIT v_left;"));
  // v_keys is never NULL (<> ALL (NULL) would drop every row).
  assert.equal((STEP_B.match(/ARRAY\[\]::text\[\]/g) || []).length, 2);
});

test("queue fill: every step that picks a listing keeps all the gates and the missing-photo probe", () => {
  for (const [name, s] of [["a", STEP_A], ["b", STEP_B], ["c", STEP_C], ["d", STEP_D]]) {
    for (const g of GATES) assert.ok(s.includes(g), `step ${name}: ${g}`);
    assert.ok(s.includes("(m.local_url = '' OR m.local_url IS NULL)"), `step ${name}: missing-photo probe`);
  }
});

// ── Edge functions: fill mode needs no change ──
test("both edge functions call the queue with p_priority NULL in fill mode and copy every missing photo", () => {
  // Canopy: maxPhotos absent -> null -> p_priority null; no cover window.
  assert.ok(MLS_SYNC.includes('const maxPhotos = typeof body.maxPhotos === "number" && body.maxPhotos > 0\n        ? body.maxPhotos\n        : null;'));
  assert.ok(MLS_SYNC.includes("p_priority: maxPhotos,"));
  assert.ok(MLS_SYNC.includes("const coverKeys: Set<string> | null = maxPhotos === null ? null : new Set("));
  // CSAR: the fill cron body parses to maxPhotos null; candidates are every missing row.
  assert.ok(NAVICA.includes("p_priority: opts.maxPhotos,"));
  assert.equal(parseBackfillOptions({ action: "backfill-media", limit: 10, concurrency: 4, budgetMs: 60000 }).maxPhotos, null);
  assert.ok(NAVICA.includes("selectBackfillCandidates((rows || []) as MediaRow[], opts.maxPhotos)"));
  // Both keep the queue's order (requested listings first).
  assert.ok(MLS_SYNC.includes("for (const row of (queueRows || []) as any[]) {"));
  assert.ok(NAVICA.includes("const jobs = perListing.flat();"));
});
