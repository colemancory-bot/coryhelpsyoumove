// mls-documents: admin and broker-server viewer for agent-uploaded Canopy MLS documents.
//
// MLS Grid sends the documents a listing agent uploads (offer instructions,
// seller disclosures, deeds, plats) on Property with $expand=Documents, only
// on our broker back office (BO) feed. They are BO data: only an admin
// (profiles.role = 'admin') may see them, or a server holding BROKER_MLS_KEY
// (broker-mls, for AFK Broker, the licence holder's own back office). CSAR (Navica) sends no documents;
// a CSAR listing is served from its Canopy twin (same address_group_key).
//
// Deploy: supabase functions deploy mls-documents
//   (keep JWT verification ON: an admin sends the signed-in user's access
//    token; broker-mls sends the anon key plus x-broker-key)
// Env:    MLS_GRID_TOKEN, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
//         BROKER_MLS_KEY (32+ characters; unset turns the server caller away)
// Schema: supabase/migrations/20261221000002_mls_documents.sql
//
// POST {action:"list", listingId}
//   -> 200 {source:{mls:"Canopy MLS", listingId, listingKey}|null,
//           documents:[{mediaKey,type,name,order,modified,stored}], stale?:true}
// POST {action:"open", listingId, mediaKey}
//   -> 200 {url, expiresIn:300, contentType, stale?:true}
//   -> 4xx/5xx {error, code}
//
// MLS Grid rules followed here (docs.mlsgrid.com):
//   - A MediaURL is only for downloading a local copy. It is never returned,
//     stored or cached, and never logged with its token (redactMediaUrl).
//   - A MediaURL expires an hour after it is generated, so "open" asks MLS
//     Grid for a fresh one each time it has to download.
//   - The same media may be downloaded once per hour; a repeat gets 429.
//     downloaded_at records each download and the function will not try
//     again inside the hour (it serves the saved copy, or says to wait).
//   - Every OData request filters on OriginatingSystemName.
//   - Limits: 2 requests/second, 7,200/hour, 40,000/day.
//
// Rate limits and the sync lock: this function does NOT take mls-sync's
// `_mls_grid_lock`. Holding it would make the sync crons skip their ticks.
// Each user action makes at most one OData request (plus, for "open", one
// media download 750ms later), which keeps us well under MLS Grid's
// 2 requests/second next to the sync's ~0.83 RPS. Every call is written to
// mls_grid_api_log (caller "mls-documents:<action>") like mls-sync's calls.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { BROKER_KEY_HEADER, brokerKeyProblem } from "../_shared/broker-auth.ts";
import {
  BUCKET, CANOPY_SYSTEM, MAX_BYTES, SIGNED_URL_SECONDS,
  buildDocumentsUrl, buildStoragePath, classifyListingId, corsHeaders,
  findDoc, firstRecord, inDownloadCooldown, isStoredFresh, isValidMediaKey,
  jwtRole, latestListedSet, parseBearer, pickCanopyTwin, recordDocuments,
  redactMediaUrl, redactUrlsIn, resolveFileType, rowsToDocuments, shapeDocuments, toMetadataRows,
} from "./helpers.ts";

const MLS_GRID_TOKEN = Deno.env.get("MLS_GRID_TOKEN") || "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const BROKER_MLS_KEY = Deno.env.get("BROKER_MLS_KEY") || "";

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const RATE_LIMIT_MSG = "MLS Grid limits downloads to once an hour per file; try again shortly";
const UNSUPPORTED_MSG = "This file type cannot be opened here. Open it in the MLS.";

// ── MLS Grid calls ───────────────────────────────────────────────
// Same minimum gap as mls-sync (750ms) between two calls made by this
// function, so "open" (OData request, then the file) never bursts.
const MLS_GRID_MIN_GAP_MS = 750;
let _lastMlsGridCallAt = 0;
async function mustWaitMlsGrid(): Promise<void> {
  const elapsed = Date.now() - _lastMlsGridCallAt;
  if (elapsed < MLS_GRID_MIN_GAP_MS) {
    await new Promise((r) => setTimeout(r, MLS_GRID_MIN_GAP_MS - elapsed));
  }
  _lastMlsGridCallAt = Date.now();
}

async function logMlsGridCall(caller: string, row: {
  endpoint: string; url: string; status_code: number | null;
  duration_ms: number; response_bytes: number | null; error_message: string | null;
}) {
  try {
    await supabase.from("mls_grid_api_log").insert({ caller, ...row });
  } catch (_) {
    // The audit log must never break the request.
  }
}

type GridResult = { status: number | null; json: unknown; error: string | null };

// One OData request. Never throws; the caller decides what a failure means.
async function mlsGridGet(url: string, caller: string): Promise<GridResult> {
  await mustWaitMlsGrid();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  const t0 = Date.now();
  let status: number | null = null, bytes: number | null = null, error: string | null = null, json: unknown = null;
  try {
    const resp = await fetch(url, {
      headers: {
        Authorization: `Bearer ${MLS_GRID_TOKEN}`,
        "Accept-Encoding": "gzip,deflate",
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    status = resp.status;
    const body = await resp.text();
    bytes = body.length;
    if (!resp.ok) {
      // The OData error body carries no media URLs (we asked for none yet).
      error = `MLS Grid API ${resp.status}: ${body.slice(0, 200)}`;
    } else {
      json = JSON.parse(body);
    }
  } catch (e) {
    error = (e as Error)?.message || String(e);
  } finally {
    clearTimeout(timer);
    // The OData URL holds no credentials (the token is a header).
    await logMlsGridCall(caller, {
      endpoint: "api.mlsgrid.com", url, status_code: status,
      duration_ms: Date.now() - t0, response_bytes: bytes, error_message: error,
    });
  }
  return { status, json, error };
}

type MediaResult = { status: number | null; bytes: Uint8Array | null; headerType: string | null; error: string | null; tooLarge: boolean };

// Download one MediaURL, capped at MAX_BYTES. Never throws, never logs the
// URL with its token.
async function downloadMedia(mediaUrl: string, caller: string, onOk: () => Promise<void>): Promise<MediaResult> {
  await mustWaitMlsGrid();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  const t0 = Date.now();
  const res: MediaResult = { status: null, bytes: null, headerType: null, error: null, tooLarge: false };
  try {
    // MLS Grid: media downloads must send the access token as User-Agent.
    const resp = await fetch(mediaUrl, { headers: { "User-Agent": MLS_GRID_TOKEN }, signal: controller.signal });
    res.status = resp.status;
    res.headerType = resp.headers.get("content-type");
    if (!resp.ok) {
      res.error = `media fetch ${resp.status}`;
      try { await resp.body?.cancel(); } catch (_) { /* ignore */ }
      return res;
    }
    // The download counts against the once-an-hour rule from here on.
    await onOk();
    const declared = parseInt(resp.headers.get("content-length") || "0", 10);
    if (declared > MAX_BYTES) {
      res.tooLarge = true;
      res.error = `file too large (${declared} bytes)`;
      try { await resp.body?.cancel(); } catch (_) { /* ignore */ }
      return res;
    }
    const reader = resp.body?.getReader();
    if (!reader) { res.error = "empty body"; return res; }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_BYTES) {
        res.tooLarge = true;
        res.error = `file too large (over ${MAX_BYTES} bytes)`;
        try { await reader.cancel(); } catch (_) { /* ignore */ }
        return res;
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    res.bytes = out;
    return res;
  } catch (e) {
    // Deno quotes the full URL, token included, in a network error.
    res.error = redactUrlsIn(String((e as Error)?.message || e)).slice(0, 200);
    return res;
  } finally {
    clearTimeout(timer);
    await logMlsGridCall(caller, {
      endpoint: "media.mlsgrid.com", url: redactMediaUrl(mediaUrl), status_code: res.status,
      duration_ms: Date.now() - t0, response_bytes: res.bytes ? res.bytes.length : null,
      error_message: res.error,
    });
  }
}

// ── Helpers ──────────────────────────────────────────────────────
function json(body: unknown, status: number, cors: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
function fail(status: number, code: string, error: string, cors: Record<string, string>) {
  return json({ error, code }, status, cors);
}

type Source = { listingId: string; listingKey: string | null };

// The Canopy listing to read documents from: the id itself when it is a
// Canopy id, otherwise the Canopy row in the same address group. null when
// there is no Canopy twin (then no MLS Grid call is made).
async function resolveCanopy(rawId: unknown): Promise<Source | null | "invalid"> {
  const ref = classifyListingId(rawId);
  if (!ref) return "invalid";
  if (ref.kind === "canopy") return { listingId: ref.id, listingKey: null };
  const { data: own } = await supabase
    .from("mls_listings").select("address_group_key")
    .eq("listing_id", ref.id).limit(1).maybeSingle();
  const group = own?.address_group_key;
  if (!group) return null;
  const { data: rows } = await supabase
    .from("mls_listings")
    .select("listing_id,listing_key,originating_system_name,is_winner,modification_timestamp")
    .eq("address_group_key", group)
    .eq("originating_system_name", CANOPY_SYSTEM)
    .limit(10);
  const twin = pickCanopyTwin(rows as Array<Record<string, unknown>>);
  return twin ? { listingId: twin.listing_id, listingKey: twin.listing_key } : null;
}

async function upsertMetadata(docs: Array<Record<string, unknown>>, src: Source) {
  if (!docs.length) return;
  const rows = toMetadataRows(docs, { listingId: src.listingId, listingKey: src.listingKey }, new Date().toISOString());
  const { error } = await supabase.from("mls_documents").upsert(rows, { onConflict: "media_key" });
  if (error) console.warn("[mls-documents] metadata upsert:", error.message);
}

async function signedUrl(path: string): Promise<string | null> {
  const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(path, SIGNED_URL_SECONDS);
  if (error || !data?.signedUrl) {
    console.warn("[mls-documents] signed url:", error?.message);
    return null;
  }
  return data.signedUrl;
}

// ── list ─────────────────────────────────────────────────────────
async function listAction(body: Record<string, unknown>, cors: Record<string, string>) {
  const src = await resolveCanopy(body.listingId);
  if (src === "invalid") return fail(400, "bad_request", "A valid listingId is required.", cors);
  if (!src) return json({ source: null, documents: [] }, 200, cors);

  const res = await mlsGridGet(buildDocumentsUrl(src.listingId), "mls-documents:list");
  if (res.error || res.status !== 200) {
    // MLS Grid busy (429) or down: the documents we listed last time.
    const { data: rows } = await supabase
      .from("mls_documents")
      .select("media_key,listing_key,doc_type,name,sort_order,mls_modified,storage_path,stored_modified,last_listed_at")
      .eq("listing_id", src.listingId);
    const latest = latestListedSet(rows as Array<Record<string, unknown>>);
    const listingKey = src.listingKey || (latest[0]?.listing_key as string) || null;
    return json({
      source: { mls: "Canopy MLS", listingId: src.listingId, listingKey },
      documents: rowsToDocuments(latest),
      stale: true,
    }, 200, cors);
  }

  const record = firstRecord(res.json);
  const listingKey = (record?.ListingKey as string) || src.listingKey;
  const source = { mls: "Canopy MLS", listingId: src.listingId, listingKey };
  const docs = recordDocuments(record);
  await upsertMetadata(docs, { listingId: src.listingId, listingKey });
  let stored: Array<Record<string, unknown>> = [];
  if (docs.length) {
    const { data } = await supabase
      .from("mls_documents")
      .select("media_key,storage_path,stored_modified,mls_modified")
      .in("media_key", docs.map((d) => d.MediaKey as string));
    stored = (data as Array<Record<string, unknown>>) || [];
  }
  return json({ source, documents: shapeDocuments(docs, stored) }, 200, cors);
}

// ── open ─────────────────────────────────────────────────────────
async function openAction(body: Record<string, unknown>, cors: Record<string, string>) {
  if (!isValidMediaKey(body.mediaKey)) return fail(400, "bad_request", "A valid mediaKey is required.", cors);
  const mediaKey = String(body.mediaKey);
  const src = await resolveCanopy(body.listingId);
  if (src === "invalid") return fail(400, "bad_request", "A valid listingId is required.", cors);
  if (!src) return fail(404, "not_found", "This listing has no Canopy MLS documents.", cors);

  const { data: rowData } = await supabase
    .from("mls_documents")
    .select("media_key,listing_id,listing_key,storage_path,stored_modified,mls_modified,downloaded_at,content_type")
    .eq("media_key", mediaKey).maybeSingle();
  const row = rowData && rowData.listing_id === src.listingId ? rowData as Record<string, unknown> : null;
  const savedPath = row && typeof row.storage_path === "string" ? row.storage_path : null;

  // Serve the saved copy (optionally flagged as older than the MLS version).
  const serveSaved = async (stale: boolean) => {
    const url = await signedUrl(savedPath as string);
    if (!url) return fail(500, "storage", "The saved copy could not be opened. Try again.", cors);
    return json({ url, expiresIn: SIGNED_URL_SECONDS, contentType: row?.content_type || null, ...(stale ? { stale: true } : {}) }, 200, cors);
  };

  // 1. A current copy is already saved: no MLS Grid call at all.
  if (row && isStoredFresh(row)) return serveSaved(false);

  // 2. Downloaded within the hour: MLS Grid would answer 429, so do not ask.
  if (row && inDownloadCooldown(row.downloaded_at, Date.now())) {
    if (savedPath) return serveSaved(true);
    if (typeof row.content_type === "string" && !resolveFileType(row.content_type, "", null)) {
      return fail(415, "unsupported_type", UNSUPPORTED_MSG, cors);
    }
    return fail(429, "rate_limited", RATE_LIMIT_MSG, cors);
  }

  // 3. Ask MLS Grid for the listing's documents (a fresh MediaURL).
  const res = await mlsGridGet(buildDocumentsUrl(src.listingId), "mls-documents:open");
  if (res.error || res.status !== 200) {
    if (savedPath) return serveSaved(true);
    if (res.status === 429) return fail(429, "rate_limited", RATE_LIMIT_MSG, cors);
    return fail(502, "mls_unavailable", "Canopy MLS did not answer. Try again in a few minutes.", cors);
  }
  const record = firstRecord(res.json);
  const listingKey = (record?.ListingKey as string) || src.listingKey || (row?.listing_key as string) || null;
  const docs = recordDocuments(record);
  await upsertMetadata(docs, { listingId: src.listingId, listingKey });
  const doc = findDoc(docs, mediaKey);
  if (!doc) return fail(404, "not_found", "This document is no longer on the listing.", cors);
  const mediaUrl = typeof doc.MediaURL === "string" ? doc.MediaURL : "";
  if (!mediaUrl || !listingKey) return fail(502, "mls_unavailable", "Canopy MLS did not send a file for this document.", cors);

  // 4. Download it once and keep the copy.
  const dl = await downloadMedia(mediaUrl, "mls-documents:open", async () => {
    await supabase.from("mls_documents").update({ downloaded_at: new Date().toISOString() }).eq("media_key", mediaKey);
  });
  if (dl.status === 429) {
    if (savedPath) return serveSaved(true);
    return fail(429, "rate_limited", RATE_LIMIT_MSG, cors);
  }
  if (dl.tooLarge) return fail(413, "too_large", "This file is over 50 MB, too large to open here. Open it in the MLS.", cors);
  if (!dl.bytes) {
    if (savedPath) return serveSaved(true);
    return fail(502, "mls_unavailable", "The file could not be downloaded from Canopy MLS. Try again in a few minutes.", cors);
  }
  let urlPath = "";
  try { urlPath = new URL(mediaUrl).pathname; } catch (_) { /* keep empty */ }
  const type = resolveFileType(dl.headerType, urlPath, dl.bytes.subarray(0, 8));
  if (!type) {
    // Remember the refused type (only when no copy is saved, so the column
    // never mislabels a stored file) so a retry inside the hour says why.
    if (!savedPath) {
      const refused = String(dl.headerType || "").split(";")[0].trim().toLowerCase() || "unknown";
      await supabase.from("mls_documents").update({ content_type: refused }).eq("media_key", mediaKey);
    }
    return fail(415, "unsupported_type", UNSUPPORTED_MSG, cors);
  }

  const path = buildStoragePath(listingKey, mediaKey, type.ext);
  const up = await supabase.storage.from(BUCKET).upload(path, dl.bytes, { contentType: type.contentType, upsert: true });
  if (up.error) {
    console.warn("[mls-documents] upload:", up.error.message);
    return fail(500, "storage", "The file downloaded but could not be saved. Try again in an hour.", cors);
  }
  if (savedPath && savedPath !== path) {
    // A new version with a different file type: drop the old copy.
    await supabase.storage.from(BUCKET).remove([savedPath]).catch(() => {});
  }
  const modified = typeof doc.MediaModificationTimestamp === "string" && Number.isFinite(Date.parse(doc.MediaModificationTimestamp))
    ? new Date(Date.parse(doc.MediaModificationTimestamp)).toISOString()
    : new Date().toISOString();
  await supabase.from("mls_documents").update({
    storage_path: path,
    stored_modified: modified,
    bytes: dl.bytes.length,
    content_type: type.contentType,
  }).eq("media_key", mediaKey);

  const url = await signedUrl(path);
  if (!url) return fail(500, "storage", "The saved copy could not be opened. Try again.", cors);
  return json({ url, expiresIn: SIGNED_URL_SECONDS, contentType: type.contentType }, 200, cors);
}

// ── Handler ──────────────────────────────────────────────────────
async function runAction(req: Request, cors: Record<string, string>) {
  if (!MLS_GRID_TOKEN) return fail(500, "config", "MLS Grid is not configured.", cors);
  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch (_) { /* handled below */ }
  if (body?.action === "list") return await listAction(body, cors);
  if (body?.action === "open") return await openAction(body, cors);
  return fail(400, "bad_request", 'action must be "list" or "open".', cors);
}

Deno.serve(async (req: Request) => {
  const cors = corsHeaders(req.headers.get("Origin"));
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return fail(405, "method", "Method not allowed", cors);

  try {
    // A server presenting the broker key. It is judged on the key alone and
    // gets no CORS headers; corsHeaders does not allow the header either, so
    // a browser cannot come this way.
    if (req.headers.has(BROKER_KEY_HEADER)) {
      const problem = brokerKeyProblem(req, BROKER_MLS_KEY);
      if (problem === "not_configured") return fail(503, problem, "This service is not set up.", {});
      if (problem) return fail(401, problem, "Not allowed.", {});
      return await runAction(req, {});
    }

    // Auth: a signed-in user's access token, and that user must be an admin.
    // The public anon key has no user, so it is turned away here.
    const token = parseBearer(req.headers.get("Authorization"));
    if (!token || jwtRole(token) !== "authenticated") return fail(401, "unauthorized", "Sign in again to see documents.", cors);
    const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
    if (authErr || !user) return fail(401, "unauthorized", "Sign in again to see documents.", cors);
    const { data: profile } = await supabase.from("profiles").select("role").eq("id", user.id).maybeSingle();
    if (profile?.role !== "admin") return fail(403, "forbidden", "Documents are for the site admin only.", cors);

    return await runAction(req, cors);
  } catch (e) {
    console.error("[mls-documents] error:", (e as Error)?.message || e);
    return fail(500, "internal", "Something went wrong. Try again.", cors);
  }
});
