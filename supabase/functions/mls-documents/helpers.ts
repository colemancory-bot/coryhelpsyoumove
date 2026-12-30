// Pure helpers for the mls-documents edge function.
//
// No Deno APIs and no network here, so `node --test` can import this file
// directly (Node 22.18+/24 strips TypeScript types). Keep the syntax erasable:
// no enums, namespaces or parameter properties.
//
// The rules these helpers enforce (see index.ts for the full story):
//   - A MediaURL never leaves the function: responses, database rows and logs
//     are built here without it, and logged URLs go through redactMediaUrl.
//   - Every id that ends up in an OData filter or a storage path is validated
//     first, so a crafted listingId or mediaKey cannot change the query.

export const CANOPY_SYSTEM = "carolina";
export const MLS_GRID_API = "https://api.mlsgrid.com/v2";
export const BUCKET = "mls-documents";
export const MAX_BYTES = 50 * 1024 * 1024; // 50 MB download cap
export const SIGNED_URL_SECONDS = 300; // 5 minutes
// MLS Grid: the same media may be downloaded only once per hour.
export const DOWNLOAD_COOLDOWN_MS = 60 * 60 * 1000;

const LISTING_ID_RE = /^[A-Za-z0-9]{1,32}$/;
const CANOPY_ID_RE = /^CAR[A-Z0-9]+$/;
const MEDIA_KEY_RE = /^[A-Za-z0-9_-]{1,128}$/;

export type ListingRef = { kind: "canopy" | "other"; id: string };

// A listing id from the client. Canopy ids start with CAR (CAR4414139,
// CARNCM576730); CSAR ids are digits (26048301). Anything else is rejected.
// Returns null for invalid input.
export function classifyListingId(raw: unknown): ListingRef | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const id = String(raw).trim();
  if (!LISTING_ID_RE.test(id)) return null;
  const upper = id.toUpperCase();
  if (CANOPY_ID_RE.test(upper)) return { kind: "canopy", id: upper };
  return { kind: "other", id };
}

export function isValidMediaKey(raw: unknown): raw is string {
  return typeof raw === "string" && MEDIA_KEY_RE.test(raw);
}

// From the rows of one address group, the Canopy row to read documents from.
// The dedup winner first, then the most recently modified.
export function pickCanopyTwin(
  rows: Array<Record<string, unknown>> | null | undefined,
  system = CANOPY_SYSTEM,
): { listing_id: string; listing_key: string | null } | null {
  const canopy = (rows || []).filter((r) =>
    r && r.originating_system_name === system &&
    typeof r.listing_id === "string" && LISTING_ID_RE.test(r.listing_id as string)
  );
  if (!canopy.length) return null;
  canopy.sort((a, b) => {
    const w = (b.is_winner === true ? 1 : 0) - (a.is_winner === true ? 1 : 0);
    if (w) return w;
    return String(b.modification_timestamp || "").localeCompare(String(a.modification_timestamp || ""));
  });
  const r = canopy[0];
  return { listing_id: r.listing_id as string, listing_key: (r.listing_key as string) || null };
}

// One OData request: the listing's ListingId, ListingKey and Documents.
// MLS Grid rejects a nested $expand=Documents($select=...), so the expand is
// plain. Every request filters on OriginatingSystemName (MLS Grid rule).
export function buildDocumentsUrl(listingId: string, system = CANOPY_SYSTEM, api = MLS_GRID_API): string {
  if (!LISTING_ID_RE.test(listingId)) throw new Error("invalid listing id");
  if (!/^[a-z]+$/.test(system)) throw new Error("invalid originating system");
  const filter = `OriginatingSystemName eq '${system}' and ListingId eq '${listingId}'`;
  return `${api}/Property?$filter=${encodeURIComponent(filter)}` +
    `&$select=ListingId,ListingKey&$top=1&$expand=Documents`;
}

// The Property record from an OData response, or null.
export function firstRecord(json: unknown): Record<string, unknown> | null {
  const v = json && typeof json === "object" ? (json as { value?: unknown }).value : null;
  if (!Array.isArray(v) || !v.length || !v[0] || typeof v[0] !== "object") return null;
  return v[0] as Record<string, unknown>;
}

// The documents array of a Property record (only entries with a usable key).
export function recordDocuments(record: Record<string, unknown> | null): Array<Record<string, unknown>> {
  const docs = record && Array.isArray(record.Documents) ? record.Documents : [];
  return (docs as Array<Record<string, unknown>>).filter((d) => d && isValidMediaKey(d.MediaKey));
}

export function findDoc(docs: Array<Record<string, unknown>>, mediaKey: string): Record<string, unknown> | null {
  return docs.find((d) => d.MediaKey === mediaKey) || null;
}

function toIso(v: unknown): string | null {
  if (typeof v !== "string" || !v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function toOrder(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function text(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

// Metadata rows for the upsert. Only these columns, so an upsert never
// touches storage_path, stored_modified, bytes, content_type or downloaded_at,
// and never carries a MediaURL.
export function toMetadataRows(
  docs: Array<Record<string, unknown>>,
  listing: { listingId: string; listingKey: string | null; system?: string },
  nowIso: string,
): Array<Record<string, unknown>> {
  return docs.map((d) => ({
    media_key: d.MediaKey as string,
    listing_key: listing.listingKey,
    listing_id: listing.listingId,
    originating_system: listing.system || CANOPY_SYSTEM,
    doc_type: text(d.ShortDescription) || null,
    name: text(d.LongDescription) || null,
    sort_order: toOrder(d.Order),
    mls_modified: toIso(d.MediaModificationTimestamp),
    last_listed_at: nowIso,
  }));
}

export type DocumentOut = {
  mediaKey: string;
  type: string;
  name: string;
  order: number | null;
  modified: string | null;
  stored: boolean;
};

function sortDocs(out: DocumentOut[]): DocumentOut[] {
  return out.sort((a, b) => {
    const ao = a.order == null ? Number.MAX_SAFE_INTEGER : a.order;
    const bo = b.order == null ? Number.MAX_SAFE_INTEGER : b.order;
    if (ao !== bo) return ao - bo;
    return a.name.localeCompare(b.name);
  });
}

// What the listing page gets: no MediaURL, no ResourceRecordKey, nothing but
// the fields it shows. `stored` = a current copy is in our bucket.
export function shapeDocuments(
  docs: Array<Record<string, unknown>>,
  storedRows: Array<Record<string, unknown>> | null | undefined,
): DocumentOut[] {
  const byKey = new Map<string, Record<string, unknown>>();
  (storedRows || []).forEach((r) => { if (r && typeof r.media_key === "string") byKey.set(r.media_key, r); });
  return sortDocs(docs.map((d) => {
    const key = d.MediaKey as string;
    const modified = toIso(d.MediaModificationTimestamp);
    const row = byKey.get(key);
    return {
      mediaKey: key,
      type: text(d.ShortDescription),
      name: text(d.LongDescription) || text(d.ShortDescription) || "Document",
      order: toOrder(d.Order),
      modified,
      stored: !!row && isStoredFresh({ ...row, mls_modified: modified ?? row.mls_modified }),
    };
  }));
}

// The same shape from our own rows (the fallback when MLS Grid is busy).
export function rowsToDocuments(rows: Array<Record<string, unknown>> | null | undefined): DocumentOut[] {
  return sortDocs((rows || []).filter((r) => r && typeof r.media_key === "string").map((r) => ({
    mediaKey: r.media_key as string,
    type: text(r.doc_type),
    name: text(r.name) || text(r.doc_type) || "Document",
    order: toOrder(r.sort_order),
    modified: toIso(r.mls_modified),
    stored: isStoredFresh(r),
  })));
}

// The rows from the most recent successful listing. A document the agent
// removed keeps an older last_listed_at, so it drops out of the fallback.
export function latestListedSet(rows: Array<Record<string, unknown>> | null | undefined): Array<Record<string, unknown>> {
  const list = (rows || []).filter(Boolean);
  let max = -Infinity;
  for (const r of list) {
    const t = Date.parse(String(r.last_listed_at || ""));
    if (Number.isFinite(t) && t > max) max = t;
  }
  if (max === -Infinity) return list;
  return list.filter((r) => Date.parse(String(r.last_listed_at || "")) >= max);
}

// Staleness rule: a stored copy is good when it exists and is at least as new
// as the version MLS Grid last reported. No MLS timestamp means nothing newer
// is known, so the copy is good.
export function isStoredFresh(row: Record<string, unknown> | null | undefined): boolean {
  if (!row || typeof row.storage_path !== "string" || !row.storage_path) return false;
  const mls = Date.parse(String(row.mls_modified || ""));
  if (!Number.isFinite(mls)) return true;
  const stored = Date.parse(String(row.stored_modified || ""));
  return Number.isFinite(stored) && stored >= mls;
}

// True while MLS Grid would refuse another download of the same media.
export function inDownloadCooldown(downloadedAt: unknown, nowMs: number, windowMs = DOWNLOAD_COOLDOWN_MS): boolean {
  const t = Date.parse(String(downloadedAt || ""));
  return Number.isFinite(t) && nowMs - t < windowMs && nowMs >= t;
}

function safeSegment(v: unknown): string {
  return String(v ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128);
}

// canopy/<ListingKey>/<MediaKey>.<ext> inside the mls-documents bucket.
export function buildStoragePath(listingKey: unknown, mediaKey: unknown, ext: string): string {
  const lk = safeSegment(listingKey), mk = safeSegment(mediaKey);
  if (!lk.replace(/_/g, "") || !mk.replace(/_/g, "")) throw new Error("listing key and media key are required");
  if (!/^[a-z0-9]{1,5}$/.test(ext)) throw new Error("invalid extension");
  return `canopy/${lk}/${mk}.${ext}`;
}

// Accepted file types: PDF, common images, Office and plain text documents.
export const FILE_TYPES: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/tiff": "tif",
  "image/heic": "heic",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/rtf": "rtf",
  "text/plain": "txt",
};
const EXT_TYPES: Record<string, string> = {
  pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
  webp: "image/webp", tif: "image/tiff", tiff: "image/tiff", heic: "image/heic",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  rtf: "application/rtf", txt: "text/plain",
};

// Decide the stored type from the response header, then the URL's file
// extension, then the first bytes. Returns null for anything not accepted
// (HTML, scripts, archives...).
export function resolveFileType(
  headerType: string | null | undefined,
  urlPath: string | null | undefined,
  head?: Uint8Array | null,
): { contentType: string; ext: string } | null {
  const h = String(headerType || "").split(";")[0].trim().toLowerCase();
  if (FILE_TYPES[h]) return { contentType: h, ext: FILE_TYPES[h] };
  const generic = !h || h === "application/octet-stream" || h === "binary/octet-stream" || h === "application/x-download" || h === "application/force-download";
  if (!generic) return null;
  const m = /\.([a-z0-9]{1,5})$/i.exec(String(urlPath || ""));
  const byExt = m ? EXT_TYPES[m[1].toLowerCase()] : "";
  if (byExt) return { contentType: byExt, ext: FILE_TYPES[byExt] };
  if (head && head.length >= 4) {
    if (head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) return { contentType: "application/pdf", ext: "pdf" }; // %PDF
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { contentType: "image/jpeg", ext: "jpg" };
    if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return { contentType: "image/png", ext: "png" };
  }
  return null;
}

// A MediaURL with its credentials removed, for logs. MLS Grid puts the token
// in the path (media.mlsgrid.com/token=...&expires=...&id=.../docs/...), so
// any path segment holding "=" is replaced, and the query and hash are dropped.
export function redactMediaUrl(url: unknown): string {
  try {
    const u = new URL(String(url));
    const path = u.pathname.split("/").map((seg) => {
      let s = seg;
      try { s = decodeURIComponent(seg); } catch (_) { /* keep raw */ }
      return /[=&]|token|expires|signature/i.test(s) ? "[redacted]" : seg;
    }).join("/");
    return `${u.host}${path}`;
  } catch (_) {
    return "[unparseable url]";
  }
}

// Text that may quote a MediaURL, with every URL in it redacted.
export function redactUrlsIn(message: string): string {
  return message.replace(/https?:\/\/[^\s"')]+/gi, (url) => redactMediaUrl(url));
}

// The token from "Authorization: Bearer <token>", or null.
export function parseBearer(header: string | null | undefined): string | null {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(String(header || ""));
  return m ? m[1] : null;
}

// The unverified `role` claim of a JWT, used only to turn away the public
// anon key (and the service key) before calling auth.getUser. Real checks are
// auth.getUser and profiles.role.
export function jwtRole(token: string): string | null {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  try {
    let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    const claims = JSON.parse(atob(b64));
    return typeof claims.role === "string" ? claims.role : null;
  } catch (_) {
    return null;
  }
}

// CORS: the live site and local development servers only.
const ORIGINS = new Set(["https://coryhelpsyoumove.com", "https://www.coryhelpsyoumove.com"]);
export function allowedOrigin(origin: string | null | undefined): string | null {
  const o = String(origin || "");
  if (ORIGINS.has(o)) return o;
  if (/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/.test(o)) return o;
  return null;
}
export function corsHeaders(origin: string | null | undefined): Record<string, string> {
  const h: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey, x-client-info",
    "Access-Control-Max-Age": "600",
    "Vary": "Origin",
  };
  const ok = allowedOrigin(origin);
  if (ok) h["Access-Control-Allow-Origin"] = ok;
  return h;
}
