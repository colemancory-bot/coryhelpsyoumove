// MLS off-market reconciliation Edge Function
//
// WHY THIS EXISTS: navica-sync (CSAR) and mls-sync (Canopy via MLS Grid) are
// incremental. They only learn about a status change when the feed returns a
// record with a newer modification timestamp. A listing that simply stops being
// returned is never seen again, so its row keeps `standard_status = 'Active'`
// and keeps showing on the public site (MLS Rule 11B: off-market listings must
// come down). 2026-12 incident: MLS 26047651 was withdrawn but still Active
// locally since 2026-07-08; ~715 Active / ~590 Pending CSAR rows had not been
// modified since before Aug 1.
//
// This function asks each feed for the full set of ListingKeys it currently
// reports as Active / Active Under Contract / Pending, compares that to our
// publicly visible rows, and moves the leftovers to a non-public status:
//   - the feed's real status when a per-key lookup still finds the record
//     (Withdrawn, Expired, Canceled, Closed, ...; Navica only), else
//   - the literal 'Off Market' (not a RESO value, on purpose: it means "the
//     feed stopped returning it", so these rows are easy to audit and undo).
// Every public read path (RLS, search_listings, home_featured, CMA subject
// search) requires an active status, so a status change hides the row from
// anon while keeping the data for admin CMA use. The mls_listings_winner_recalc
// trigger re-elects the cross-MLS winner on its own; we never touch is_winner.
//
// It is a separate function on purpose: navica-sync and mls-sync are not
// redeployed for this. The pure decision logic (diff, status choice, guards,
// restore detection) lives in ../_shared/reconcile.ts and is unit tested by
// test/reconcile.test.mjs.
//
// Deploy:   supabase functions deploy mls-reconcile --no-verify-jwt
// Schedule: pg_cron `mls-reconcile-daily` (09:40 UTC) via run_mls_reconcile(),
//           see supabase/migrations/20261209000001_mls_offmarket_reconcile.sql
//
// Request (POST JSON, all optional):
//   {
//     "feed":   "navica" | "canopy" | "all",   // default "all"
//     "apply":  boolean,                       // default false = dry run, no writes
//     "force":  boolean,                       // apply even if >50% of rows look missing
//     "sample": number,                        // sample rows per feed in the response (default 25)
//     "spotCheck": string[]                    // Canopy only: up to 10 ListingIds to look up, read-only
//   }
//
// Auth (JWT verification is off, so this function checks for itself):
//   - header `x-admin-secret: <MLS_RECONCILE_SECRET>` (only when that env is set), or
//   - header `Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>`
//
// Env vars:
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY  (injected by Supabase)
//   MLS_RECONCILE_SECRET        shared secret; same value as Vault `mls_reconcile_secret`
//   NAVICA_SERVER_TOKEN         Navica RESO Web API server token (same as navica-sync)
//   NAVICA_DATASET_ID           default nav27
//   MLS_GRID_TOKEN              MLS Grid bearer token (same as mls-sync)
//   MLS_GRID_ORIGINATING_SYSTEM Canopy originating system name (same as mls-sync, "carolina")
//   MLS_RECONCILE_BUDGET_MS     optional soft time budget per invocation, default 130000.
//                               Supabase returns 504 if no response is sent within
//                               150s, so the slow Navica lookups stop before that.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  PUBLIC_STATUSES,
  OFF_MARKET_STATUS,
  type LocalCandidate,
  type MarkPlan,
  isPublicStatus,
  diffCandidates,
  planMissing,
  evaluateGuards,
  findRestoreCandidates,
  groupByStatusPair,
  countBy,
  chunk,
} from "../_shared/reconcile.ts";

// ── Configuration ──────────────────────────────────────────────
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const RECONCILE_SECRET = Deno.env.get("MLS_RECONCILE_SECRET") || "";

const NAVICA_DATASET_ID = Deno.env.get("NAVICA_DATASET_ID") || "nav27";
const NAVICA_API_BASE = `https://navapi.navicamls.net/api/v2/OData/${NAVICA_DATASET_ID}`;
const NAVICA_SERVER_TOKEN = Deno.env.get("NAVICA_SERVER_TOKEN") || "";
const NAVICA_REQUEST_DELAY_MS = 600; // same pacing as navica-sync
const NAVICA_PAGE_SIZE = 200;
const NAVICA_LOOKUP_BATCH = 20;
const NAVICA_TIMEOUT_MS = 30000;

// navica-sync writes `record.OriginatingSystemName || "CSAR"`. Production rows
// carry "Carolina Smokies AOR"; the "CSAR" fallback is included so a row that
// came in without the field is not invisible to this job.
const NAVICA_ORIGIN_NAMES = ["Carolina Smokies AOR", "CSAR"];

const MLS_GRID_API = "https://api.mlsgrid.com/v2";
const MLS_GRID_TOKEN = Deno.env.get("MLS_GRID_TOKEN") || "";
const CANOPY_ORIGIN_NAME = Deno.env.get("MLS_GRID_ORIGINATING_SYSTEM") || "";
const MLS_GRID_PAGE_SIZE = 5000; // MLS Grid max $top without $expand
const MLS_GRID_TIMEOUT_MS = 25000;

const BUDGET_MS = Number(Deno.env.get("MLS_RECONCILE_BUDGET_MS") || "") || 130000;
// Time kept back for the DB writes and the run log after the lookups stop.
const WRITE_RESERVE_MS = 20000;

const DB_PAGE = 1000;
const UPDATE_BATCH = 100;

// Listings from the 2026-12 incident, always echoed in the response so the
// first runs can be checked against known cases.
const WATCH_LISTING_IDS = ["26047651", "26047326"];

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, content-type, x-admin-secret",
};

type Feed = "navica" | "canopy";

// ── Helpers ────────────────────────────────────────────────────
function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// Length-independent comparison so a wrong secret does not leak how much of it
// matched through response timing.
function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function isAuthorized(req: Request): boolean {
  const adminSecret = req.headers.get("x-admin-secret") || "";
  if (RECONCILE_SECRET && adminSecret && safeEqual(adminSecret, RECONCILE_SECRET)) return true;
  const auth = req.headers.get("authorization") || "";
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (SUPABASE_SERVICE_KEY && m && safeEqual(m[1].trim(), SUPABASE_SERVICE_KEY)) return true;
  return false;
}

function odataQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

// ── Navica (CSAR) ──────────────────────────────────────────────
// withToken / navicaFetch copied from navica-sync (not imported, so that
// function never needs a redeploy for this one). Auth is the access_token
// query param; @odata.nextLink already carries it.
function withToken(url: string): string {
  if (url.includes("access_token=")) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}access_token=${NAVICA_SERVER_TOKEN}`;
}

async function navicaFetch(url: string): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NAVICA_TIMEOUT_MS);
  try {
    const resp = await fetch(withToken(url), {
      headers: {
        "Accept-Encoding": "gzip,deflate",
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!resp.ok) {
      const text = await resp.text();
      const err: any = new Error(`Navica API ${resp.status}: ${text.slice(0, 300)}`);
      err.status = resp.status;
      throw err;
    }
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

// Navica has not been asked to honor $select before (navica-sync pulls full
// records). If it rejects $select with a 400, drop it for the rest of the run
// and pull full records instead: slower and heavier, same answer.
let navicaSelectOk = true;

// Feed timestamps per looked-up key, echoed in the dry-run sample. They show
// whether the feed bumped APIModificationTimestamp when the status changed,
// which is what the incremental sync's cursor depends on.
let navicaLookupMeta = new Map<string, Record<string, string | null>>();

async function navicaFetchSelect(withSelect: string, withoutSelect: string, label: string): Promise<any> {
  if (!navicaSelectOk) return navicaFetch(withoutSelect);
  try {
    return await navicaFetch(withSelect);
  } catch (e: any) {
    if (e?.status === 400) {
      console.warn(`[MlsReconcile] Navica rejected $select on ${label} (400); retrying without $select for the rest of this run`);
      navicaSelectOk = false;
      return navicaFetch(withoutSelect);
    }
    throw e;
  }
}

/** ListingKey -> StandardStatus for every CSAR listing Navica reports as active. Throws on any fetch error. */
async function fetchNavicaActiveKeys(): Promise<Map<string, string>> {
  // Raw filter string in the URL, same as navica-sync (fetch percent-encodes the spaces).
  const filter = PUBLIC_STATUSES.map((s) => `StandardStatus eq ${odataQuote(s)}`).join(" or ");
  const base = `${NAVICA_API_BASE}/Property?$filter=${filter}`;
  const keys = new Map<string, string>();
  let ignored = 0;
  let pages = 0;
  let data = await navicaFetchSelect(
    `${base}&$select=ListingKey,StandardStatus&$top=${NAVICA_PAGE_SIZE}`,
    `${base}&$top=${NAVICA_PAGE_SIZE}`,
    "active key scan",
  );
  for (;;) {
    pages++;
    for (const r of data?.value || []) {
      const key = r.ListingKey || "";
      if (!key) continue;
      const st = r.StandardStatus || "";
      // Belt and braces: if the API ever ignores the filter, do not let a
      // Closed record count as "still active".
      if (st && !isPublicStatus(st)) {
        ignored++;
        continue;
      }
      keys.set(key, st);
    }
    const next = data?.["@odata.nextLink"] || "";
    if (!next) break;
    if (pages > 1000) throw new Error("Navica active key scan exceeded 1000 pages; aborting");
    await sleep(NAVICA_REQUEST_DELAY_MS);
    data = await navicaFetch(next);
  }
  console.log(`[MlsReconcile] Navica active key scan: ${keys.size} keys in ${pages} page(s)${ignored ? `, ${ignored} non-active records ignored` : ""}`);
  return keys;
}

/**
 * Current StandardStatus for each missing key, so a row can carry its real
 * status (Withdrawn, Expired, ...) instead of 'Off Market'. A failed batch
 * is logged and its keys treated as "not returned" (null). Keys the time
 * budget did not reach are returned in `deferred` and are not written this
 * run; the next run picks them up.
 */
async function lookupNavicaStatuses(
  keys: string[],
  stopAt: number,
): Promise<{ lookup: Map<string, string | null>; deferred: string[]; failedBatches: number }> {
  const lookup = new Map<string, string | null>();
  const deferred: string[] = [];
  let failedBatches = 0;
  const batches = chunk(keys, NAVICA_LOOKUP_BATCH);

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    if (Date.now() > stopAt) {
      for (const b of batches.slice(i)) deferred.push(...b);
      console.warn(`[MlsReconcile] Navica lookup stopped for time; ${deferred.length} key(s) deferred to the next run`);
      break;
    }
    if (i > 0) await sleep(NAVICA_REQUEST_DELAY_MS);

    const filter = batch.map((k) => `ListingKey eq ${odataQuote(k)}`).join(" or ");
    const base = `${NAVICA_API_BASE}/Property?$filter=${filter}`;
    try {
      const data = await navicaFetchSelect(
        `${base}&$select=ListingKey,ListingId,StandardStatus,MlsStatus,APIModificationTimestamp,ModificationTimestamp,StatusChangeTimestamp&$top=${NAVICA_LOOKUP_BATCH}`,
        `${base}&$top=${NAVICA_LOOKUP_BATCH}`,
        "status lookup",
      );
      for (const r of data?.value || []) {
        if (!r.ListingKey) continue;
        lookup.set(r.ListingKey, r.StandardStatus || null);
        navicaLookupMeta.set(r.ListingKey, {
          mls_status: r.MlsStatus ?? null,
          api_modification_timestamp: r.APIModificationTimestamp ?? null,
          modification_timestamp: r.ModificationTimestamp ?? null,
          status_change_timestamp: r.StatusChangeTimestamp ?? null,
        });
      }
    } catch (e) {
      failedBatches++;
      console.warn(`[MlsReconcile] Navica lookup batch ${i + 1}/${batches.length} failed: ${errMessage(e)}`);
    }
    for (const k of batch) if (!lookup.has(k)) lookup.set(k, null);
  }
  return { lookup, deferred, failedBatches };
}

// ── Canopy (MLS Grid) ──────────────────────────────────────────
// Rate limiting and audit log copied from mls-sync: ≥750ms between ANY two
// MLS Grid calls, 25s timeout, one mls_grid_api_log row per call.
const MLS_GRID_MIN_GAP_MS = 750;
let _lastMlsGridCallAt = 0;
async function mustWaitMlsGrid(): Promise<void> {
  const elapsed = Date.now() - _lastMlsGridCallAt;
  if (elapsed < MLS_GRID_MIN_GAP_MS) {
    await sleep(MLS_GRID_MIN_GAP_MS - elapsed);
  }
  _lastMlsGridCallAt = Date.now();
}

let _auditSupabase: any = null;
async function logMlsGridCall(row: {
  url: string; status_code: number | null;
  duration_ms: number; response_bytes: number | null; error_message: string | null;
}) {
  if (!_auditSupabase) return;
  try {
    await _auditSupabase.from("mls_grid_api_log").insert({
      caller: "mls-reconcile",
      endpoint: "api.mlsgrid.com",
      url: row.url,
      status_code: row.status_code,
      duration_ms: row.duration_ms,
      response_bytes: row.response_bytes,
      error_message: row.error_message,
    });
  } catch (_) {
    // Audit log failure must never break the run.
  }
}

async function mlsGridFetch(url: string): Promise<any> {
  await mustWaitMlsGrid();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MLS_GRID_TIMEOUT_MS);
  const t0 = Date.now();
  let statusCode: number | null = null;
  let respBytes: number | null = null;
  let errMsg: string | null = null;
  try {
    const resp = await fetch(url, {
      headers: {
        Authorization: `Bearer ${MLS_GRID_TOKEN}`,
        "Accept-Encoding": "gzip,deflate",
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    statusCode = resp.status;
    if (!resp.ok) {
      const text = await resp.text();
      respBytes = text.length;
      errMsg = `MLS Grid API ${resp.status}: ${text.slice(0, 200)}`;
      throw new Error(errMsg);
    }
    const text = await resp.text();
    respBytes = text.length;
    return JSON.parse(text);
  } catch (e) {
    if (!errMsg) errMsg = errMessage(e);
    throw e;
  } finally {
    clearTimeout(timer);
    await logMlsGridCall({
      url,
      status_code: statusCode,
      duration_ms: Date.now() - t0,
      response_bytes: respBytes,
      error_message: errMsg,
    });
  }
}

// ── Single-flight lock for MLS Grid Best Practice §7 ─────────
// "DO NOT send more than one replication request at a time." Shared with
// mls-sync through the `_mls_grid_lock` row in mls_sync_state.
// MUST STAY IN SYNC with tryAcquireMlsGridLock / releaseMlsGridLock in
// supabase/functions/mls-sync/index.ts (idle acquire, then stale takeover
// after 5 min, two plain UPDATEs; see the comments there for why not .or()).
const LOCK_RESOURCE = "_mls_grid_lock";
const LOCK_STALE_MS = 5 * 60 * 1000;
const LOCK_RETRY_MS = 15000;
const LOCK_MAX_WAIT_MS = 2 * 60 * 1000;

async function tryAcquireMlsGridLock(supabase: any, action: string): Promise<boolean> {
  const now = new Date().toISOString();
  const { data: idleData, error: idleErr } = await supabase
    .from("mls_sync_state")
    .update({ status: "running", last_sync_at: now, error_message: `held by ${action}` })
    .eq("resource_type", LOCK_RESOURCE)
    .eq("status", "idle")
    .select("resource_type");
  if (idleErr) {
    console.warn(`[Lock] idle-acquire error: ${idleErr.message}`);
    return false;
  }
  if (Array.isArray(idleData) && idleData.length > 0) return true;

  const staleBefore = new Date(Date.now() - LOCK_STALE_MS)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
  const { data: staleData, error: staleErr } = await supabase
    .from("mls_sync_state")
    .update({ status: "running", last_sync_at: now, error_message: `held by ${action} (stale takeover)` })
    .eq("resource_type", LOCK_RESOURCE)
    .eq("status", "running")
    .lt("last_sync_at", staleBefore)
    .select("resource_type");
  if (staleErr) {
    console.warn(`[Lock] stale-takeover error: ${staleErr.message}`);
    return false;
  }
  return Array.isArray(staleData) && staleData.length > 0;
}

async function releaseMlsGridLock(supabase: any) {
  try {
    await supabase
      .from("mls_sync_state")
      .update({ status: "idle", last_sync_at: new Date().toISOString(), error_message: "" })
      .eq("resource_type", LOCK_RESOURCE);
  } catch (err) {
    console.warn("[Lock] release error:", err);
  }
}

/**
 * Retry the lock every 15s for up to 2 minutes, cut short when waiting longer
 * would not leave time for the key scan (~25s) and the writes before the
 * time budget runs out.
 */
async function acquireMlsGridLockWithRetry(supabase: any, deadline: number): Promise<boolean> {
  const giveUpAt = Math.min(Date.now() + LOCK_MAX_WAIT_MS, deadline - WRITE_RESERVE_MS - 25000);
  for (;;) {
    if (await tryAcquireMlsGridLock(supabase, "mls-reconcile")) return true;
    if (Date.now() + LOCK_RETRY_MS > giveUpAt) return false;
    console.log("[MlsReconcile] MLS Grid lock busy, retrying in 15s");
    await sleep(LOCK_RETRY_MS);
  }
}

/**
 * ListingKey -> StandardStatus for every Canopy listing MLS Grid reports as
 * active and viewable. Replication filters only support eq/and, so one query
 * sequence per status. Caller must hold the MLS Grid lock. Throws on any error.
 */
async function fetchCanopyActiveKeys(): Promise<Map<string, string>> {
  const keys = new Map<string, string>();
  let calls = 0;
  for (const status of PUBLIC_STATUSES) {
    let url: string =
      `${MLS_GRID_API}/Property?$filter=OriginatingSystemName eq ${odataQuote(CANOPY_ORIGIN_NAME)}` +
      ` and MlgCanView eq true and StandardStatus eq ${odataQuote(status)}` +
      `&$select=ListingKey,StandardStatus&$top=${MLS_GRID_PAGE_SIZE}`;
    while (url) {
      if (++calls > 200) throw new Error("MLS Grid active key scan exceeded 200 calls; aborting");
      const data = await mlsGridFetch(url);
      for (const r of data?.value || []) {
        if (r.ListingKey) keys.set(r.ListingKey, r.StandardStatus || status);
      }
      url = data?.["@odata.nextLink"] || "";
    }
  }
  console.log(`[MlsReconcile] MLS Grid active key scan: ${keys.size} keys in ${calls} call(s)`);
  return keys;
}

/**
 * Read-only spot check: the current MLS Grid record for a few Canopy
 * ListingIds (replication filters allow ListingId eq, not ListingKey). Used to
 * verify a dry run's "missing" rows by hand. Caller must hold the MLS Grid lock.
 */
async function spotCheckCanopy(listingIds: string[]) {
  const out: Array<Record<string, unknown>> = [];
  for (const id of listingIds) {
    const url =
      `${MLS_GRID_API}/Property?$filter=OriginatingSystemName eq ${odataQuote(CANOPY_ORIGIN_NAME)}` +
      ` and ListingId eq ${odataQuote(id)}` +
      `&$select=ListingKey,ListingId,StandardStatus,MlsStatus,MlgCanView,ModificationTimestamp&$top=1`;
    try {
      const data = await mlsGridFetch(url);
      const r = (data?.value || [])[0];
      out.push(r ? {
        listing_id: id, found: true, listing_key: r.ListingKey, standard_status: r.StandardStatus,
        mls_status: r.MlsStatus ?? null, mlg_can_view: r.MlgCanView, modification_timestamp: r.ModificationTimestamp,
      } : { listing_id: id, found: false });
    } catch (e) {
      out.push({ listing_id: id, error: errMessage(e) });
    }
  }
  return out;
}

// ── Database ───────────────────────────────────────────────────
async function loadCandidates(supabase: any, originNames: string[]): Promise<LocalCandidate[]> {
  const out: LocalCandidate[] = [];
  for (let from = 0; ; from += DB_PAGE) {
    const { data, error } = await supabase
      .from("mls_listings")
      .select("listing_key, listing_id, standard_status, is_winner, modification_timestamp, updated_at, full_address, city")
      .in("originating_system_name", originNames)
      .in("standard_status", PUBLIC_STATUSES as string[])
      .eq("mlg_can_view", true)
      .order("listing_key", { ascending: true })
      .range(from, from + DB_PAGE - 1);
    if (error) throw new Error(`load candidates: ${error.message}`);
    out.push(...(data || []));
    if (!data || data.length < DB_PAGE) break;
  }
  return out;
}

async function loadOffMarketRows(supabase: any, originNames: string[]) {
  const out: Array<{ listing_key: string; listing_id: string | null; standard_status: string }> = [];
  for (let from = 0; ; from += DB_PAGE) {
    const { data, error } = await supabase
      .from("mls_listings")
      .select("listing_key, listing_id, standard_status")
      .in("originating_system_name", originNames)
      .eq("standard_status", OFF_MARKET_STATUS)
      .order("listing_key", { ascending: true })
      .range(from, from + DB_PAGE - 1);
    if (error) throw new Error(`load Off Market rows: ${error.message}`);
    out.push(...(data || []));
    if (!data || data.length < DB_PAGE) break;
  }
  return out;
}

async function recordRun(supabase: any, row: Record<string, unknown>) {
  try {
    const { error } = await supabase.from("mls_reconcile_runs").insert(row);
    if (error) console.warn(`[MlsReconcile] run log insert failed: ${error.message}`);
  } catch (e) {
    console.warn(`[MlsReconcile] run log insert failed: ${errMessage(e)}`);
  }
}

// ── Per-feed reconciliation ────────────────────────────────────
function sampleRow(p: MarkPlan | { candidate: LocalCandidate; oldStatus: string; newStatus: string | null; feedStatus: string | null }) {
  const c = p.candidate;
  return {
    listing_id: c.listing_id,
    listing_key: c.listing_key,
    address: [c.full_address, c.city].filter(Boolean).join(", "),
    old_status: p.oldStatus,
    new_status: p.newStatus,
    feed_status: p.feedStatus,
    is_winner: c.is_winner,
    modification_timestamp: c.modification_timestamp,
    feed_timestamps: navicaLookupMeta.get(c.listing_key) ?? null,
  };
}

async function reconcileFeed(
  supabase: any,
  feed: Feed,
  opts: { apply: boolean; force: boolean; sample: number; spotCheck: string[] },
  deadline: number,
) {
  const t0 = Date.now();
  const scanStart = new Date();
  const scanStartIso = scanStart.toISOString();
  const originNames = feed === "navica" ? NAVICA_ORIGIN_NAMES : [CANOPY_ORIGIN_NAME];

  const result: Record<string, any> = {
    feed,
    apply: opts.apply,
    localCandidates: 0,
    localByStatus: {},
    feedActiveKeys: 0,
    missing: 0,
    raceGuarded: 0,
    missingByNewStatus: {},
    missingWinners: 0,
    statusMismatch: 0,
    lookupStillActive: 0,
    lookupDeferred: 0,
    lookupFailedBatches: 0,
    restoreCandidates: 0,
    wouldAbort: false,
    abortReason: null as string | null,
    warnings: [] as string[],
    marked: 0,
    restored: 0,
    writeErrors: [] as string[],
    sample: [] as unknown[],
    specific: [] as unknown[],
    durationMs: 0,
  };

  const finish = async (counts: { missingCount: number; summary?: Record<string, unknown> }) => {
    result.durationMs = Date.now() - t0;
    await recordRun(supabase, {
      feed,
      apply: opts.apply,
      started_at: scanStartIso,
      finished_at: new Date().toISOString(),
      local_count: result.localCandidates,
      feed_count: result.feedActiveKeys,
      missing_count: counts.missingCount,
      marked_count: result.marked,
      restored_count: result.restored,
      aborted: result.abortReason,
      summary: {
        force: opts.force,
        localByStatus: result.localByStatus,
        missingByNewStatus: result.missingByNewStatus,
        missingWinners: result.missingWinners,
        raceGuarded: result.raceGuarded,
        statusMismatch: result.statusMismatch,
        lookupStillActive: result.lookupStillActive,
        lookupDeferred: result.lookupDeferred,
        lookupFailedBatches: result.lookupFailedBatches,
        restoreCandidates: result.restoreCandidates,
        warnings: result.warnings,
        writeErrors: result.writeErrors,
        ...(counts.summary || {}),
      },
    });
    console.log(
      `[MlsReconcile] ${feed} apply=${opts.apply} local=${result.localCandidates} feed=${result.feedActiveKeys}` +
        ` missing=${counts.missingCount} ${JSON.stringify(result.missingByNewStatus)} winners=${result.missingWinners}` +
        ` mismatch=${result.statusMismatch} stillActive=${result.lookupStillActive} deferred=${result.lookupDeferred}` +
        ` restore=${result.restoreCandidates} marked=${result.marked} restored=${result.restored}` +
        ` abort=${result.abortReason || "none"} ${result.durationMs}ms`,
    );
    return result;
  };

  // Env sanity per feed: a misconfigured feed aborts itself, not the other one.
  if (feed === "navica" && !NAVICA_SERVER_TOKEN) {
    result.wouldAbort = true;
    result.abortReason = "NAVICA_SERVER_TOKEN not set";
    return finish({ missingCount: 0 });
  }
  if (feed === "canopy" && (!MLS_GRID_TOKEN || !CANOPY_ORIGIN_NAME)) {
    result.wouldAbort = true;
    result.abortReason = "MLS_GRID_TOKEN or MLS_GRID_ORIGINATING_SYSTEM not set";
    return finish({ missingCount: 0 });
  }

  // 1. Local candidate set FIRST, so anything the incremental sync adds after
  //    this point cannot be judged against an older feed snapshot.
  const candidates = await loadCandidates(supabase, originNames);
  result.localCandidates = candidates.length;
  result.localByStatus = countBy(candidates, (c) => c.standard_status);

  // 2. The feed's active key set. Any fetch error aborts this feed, no writes.
  let feedActive: Map<string, string>;
  try {
    if (feed === "navica") {
      feedActive = await fetchNavicaActiveKeys();
    } else {
      if (deadline - Date.now() < WRITE_RESERVE_MS + 45000) {
        result.skipped = "time budget";
        result.wouldAbort = true;
        result.abortReason = "skipped: not enough time budget left for Canopy (run feed:\"canopy\" on its own)";
        return finish({ missingCount: 0 });
      }
      const got = await acquireMlsGridLockWithRetry(supabase, deadline);
      if (!got) {
        result.skipped = "locked";
        result.wouldAbort = true;
        result.abortReason = "skipped: MLS Grid lock busy for 2 minutes";
        return finish({ missingCount: 0 });
      }
      try {
        feedActive = await fetchCanopyActiveKeys();
        if (opts.spotCheck.length) result.spotCheck = await spotCheckCanopy(opts.spotCheck);
      } finally {
        await releaseMlsGridLock(supabase);
      }
    }
  } catch (e) {
    result.wouldAbort = true;
    result.abortReason = `feed fetch failed: ${errMessage(e)}`;
    console.error(`[MlsReconcile] ${feed} ${result.abortReason}`);
    return finish({ missingCount: 0 });
  }
  result.feedActiveKeys = feedActive.size;

  // 3. Diff.
  const diff = diffCandidates(candidates, feedActive, scanStart);
  result.missing = diff.missing.length;
  result.raceGuarded = diff.raceGuarded.length;
  result.statusMismatch = diff.statusMismatch.length;
  result.missingWinners = diff.missing.filter((c) => c.is_winner === true).length;
  result.statusMismatchSample = diff.statusMismatch.slice(0, 10).map((m) => ({
    listing_id: m.candidate.listing_id,
    listing_key: m.candidate.listing_key,
    local_status: m.candidate.standard_status,
    feed_status: m.feedStatus,
  }));

  // Pre-lookup guard check. A feed-outage abort (force cannot override) skips
  // the lookup entirely. A too-many-missing abort still runs the lookup on a
  // dry run so the breakdown is visible, but not on an apply.
  const outage = evaluateGuards({
    localCount: candidates.length, feedCount: feedActive.size, missingCount: diff.missing.length, force: true,
  });
  const pre = evaluateGuards({
    localCount: candidates.length, feedCount: feedActive.size, missingCount: diff.missing.length, force: opts.force,
  });
  const skipLookup = outage.abort || (opts.apply && pre.abort);

  // 4. Navica only: look up each missing key's current record.
  let lookup = new Map<string, string | null>();
  let deferred = new Set<string>();
  if (feed === "navica" && diff.missing.length > 0 && !skipLookup) {
    const res = await lookupNavicaStatuses(
      diff.missing.map((c) => c.listing_key),
      deadline - WRITE_RESERVE_MS,
    );
    lookup = res.lookup;
    deferred = new Set(res.deferred);
    result.lookupFailedBatches = res.failedBatches;
  }
  result.lookupDeferred = deferred.size;

  // 5. New status per missing row (deferred rows wait for the next run).
  const plan = planMissing(diff.missing.filter((c) => !deferred.has(c.listing_key)), lookup);
  result.lookupStillActive = plan.stillActive.length;
  result.missingByNewStatus = countBy(plan.toMark, (p) => p.newStatus);

  // 6. Guards, now with the lookup result.
  const guard = evaluateGuards({
    localCount: candidates.length,
    feedCount: feedActive.size,
    missingCount: diff.missing.length,
    force: opts.force,
    lookupStillActive: plan.stillActive.length,
  });
  result.wouldAbort = guard.abort;
  result.abortReason = guard.reason;
  result.warnings = guard.warnings;

  // 8 (detect). Off Market rows that are back in the feed's active set.
  const offMarketRows = await loadOffMarketRows(supabase, originNames);
  const restores = findRestoreCandidates(offMarketRows, feedActive);
  result.restoreCandidates = restores.length;
  result.restoreSample = restores.slice(0, 10);

  // Sample + watched listings.
  const sampleSize = Math.max(0, opts.sample);
  const samplePlans = [
    ...plan.toMark.map((p) => sampleRow(p)),
    ...plan.stillActive.map((p) => sampleRow({ ...p, newStatus: null })),
  ];
  const sample = samplePlans.slice(0, sampleSize);
  const missingKeys = new Set(diff.missing.map((c) => c.listing_key));
  const raceKeys = new Set(diff.raceGuarded.map((c) => c.listing_key));
  const planByKey = new Map<string, MarkPlan>();
  for (const p of [...plan.toMark, ...plan.stillActive]) planByKey.set(p.candidate.listing_key, p);
  for (const c of candidates) {
    if (!c.listing_id || !WATCH_LISTING_IDS.includes(c.listing_id)) continue;
    const p = planByKey.get(c.listing_key);
    const isMissing = missingKeys.has(c.listing_key);
    result.specific.push({
      listing_id: c.listing_id,
      listing_key: c.listing_key,
      address: [c.full_address, c.city].filter(Boolean).join(", "),
      old_status: c.standard_status,
      missing: isMissing,
      race_guarded: raceKeys.has(c.listing_key),
      in_feed_active_set: feedActive.has(c.listing_key),
      feed_active_status: feedActive.get(c.listing_key) ?? null,
      lookup_deferred: deferred.has(c.listing_key),
      feed_status: p ? p.feedStatus : null,
      new_status: p && plan.toMark.includes(p) ? p.newStatus : null,
      is_winner: c.is_winner,
      modification_timestamp: c.modification_timestamp,
    });
    if (isMissing && p && !sample.some((s: any) => s.listing_key === c.listing_key)) {
      sample.push(sampleRow(plan.toMark.includes(p) ? p : { ...p, newStatus: null }));
    }
  }
  result.sample = sample;

  // 7 + 8 (write). Apply mode only, and never past a guard.
  if (opts.apply && !guard.abort) {
    for (const g of groupByStatusPair(plan.toMark)) {
      for (const batch of chunk(g.keys, UPDATE_BATCH)) {
        // Re-check the old status in the WHERE clause so a row the incremental
        // sync changed during this run is left with the sync's answer.
        const { error, count } = await supabase
          .from("mls_listings")
          .update(
            {
              standard_status: g.newStatus,
              status_before_off_market: g.oldStatus,
              off_market_detected_at: scanStartIso,
              updated_at: new Date().toISOString(),
            },
            { count: "exact" },
          )
          .in("listing_key", batch)
          .in("originating_system_name", originNames)
          .eq("standard_status", g.oldStatus);
        if (error) {
          result.writeErrors.push(`mark ${g.oldStatus}->${g.newStatus}: ${error.message}`);
          console.error(`[MlsReconcile] ${feed} mark batch failed: ${error.message}`);
        } else {
          result.marked += count || 0;
        }
      }
    }

    const restoreGroups = new Map<string, string[]>();
    for (const r of restores) {
      const list = restoreGroups.get(r.newStatus) || [];
      list.push(r.listing_key);
      restoreGroups.set(r.newStatus, list);
    }
    for (const [newStatus, keys] of restoreGroups) {
      for (const batch of chunk(keys, UPDATE_BATCH)) {
        const { error, count } = await supabase
          .from("mls_listings")
          .update(
            {
              standard_status: newStatus,
              status_before_off_market: null,
              off_market_detected_at: null,
              updated_at: new Date().toISOString(),
            },
            { count: "exact" },
          )
          .in("listing_key", batch)
          .in("originating_system_name", originNames)
          .eq("standard_status", OFF_MARKET_STATUS);
        if (error) {
          result.writeErrors.push(`restore ->${newStatus}: ${error.message}`);
          console.error(`[MlsReconcile] ${feed} restore batch failed: ${error.message}`);
        } else {
          result.restored += count || 0;
        }
      }
    }
  }

  return finish({ missingCount: diff.missing.length });
}

// ── Main Handler ───────────────────────────────────────────────
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return json({ error: "POST only" }, 405);
  }
  if (!isAuthorized(req)) {
    return json({ error: "Unauthorized" }, 401);
  }

  const started = Date.now();
  const deadline = started + BUDGET_MS;

  try {
    const body = await req.json().catch(() => ({}));
    const feedArg = body?.feed ?? "all";
    if (!["navica", "canopy", "all"].includes(feedArg)) {
      return json({ error: `feed must be "navica", "canopy" or "all"` }, 400);
    }
    const opts = {
      apply: body?.apply === true,
      force: body?.force === true,
      sample: Math.min(Math.max(Number.isFinite(Number(body?.sample)) ? Number(body.sample) : 25, 0), 5000),
      // Canopy only: up to 10 ListingIds to look up in MLS Grid (read-only).
      spotCheck: Array.isArray(body?.spotCheck)
        ? body.spotCheck.filter((x: unknown) => typeof x === "string" && x).slice(0, 10)
        : [],
    };
    const feeds: Feed[] = feedArg === "all" ? ["navica", "canopy"] : [feedArg];

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
      auth: { persistSession: false },
    });
    _auditSupabase = supabase;
    navicaSelectOk = true;
    navicaLookupMeta = new Map();

    console.log(`[MlsReconcile] start feed=${feedArg} apply=${opts.apply} force=${opts.force}`);

    // Sequential on purpose: Canopy waits on a shared lock and both share the
    // one time budget.
    // A database error in one feed is reported for that feed and does not
    // stop the other one. Nothing is half-written by such an error: every
    // write happens at the very end of reconcileFeed, batch by batch.
    const results = [];
    for (const f of feeds) {
      try {
        results.push(await reconcileFeed(supabase, f, opts, deadline));
      } catch (e) {
        const msg = errMessage(e);
        console.error(`[MlsReconcile] ${f} failed: ${msg}`);
        results.push({ feed: f, apply: opts.apply, error: msg });
        await recordRun(supabase, {
          feed: f, apply: opts.apply, started_at: new Date(started).toISOString(),
          finished_at: new Date().toISOString(), aborted: `error: ${msg}`, summary: { force: opts.force },
        });
      }
    }

    return json({ ok: true, apply: opts.apply, force: opts.force, feeds: results, durationMs: Date.now() - started });
  } catch (err) {
    const msg = errMessage(err);
    console.error(`[MlsReconcile] Fatal error: ${msg}`);
    return json({ ok: false, error: msg }, 500);
  }
});
