// Pure helpers for navica-sync's CSAR photo copy (action "backfill-media")
// and for keeping those copies across syncs.
//
// No Deno APIs and no network here, so `node --test` can import this file
// directly (Node 22.18+/24 strips TypeScript types). Keep the syntax erasable:
// no enums, namespaces or parameter properties.
//
// Rules these helpers enforce (see index.ts and docs/mls-architecture.md):
//   - One R2 object per media_key: listings/<listing_id>/<safe media_key>.<ext>.
//     A reorder can never make two rows point at the same file, and the key
//     holds no street address (local_url is public; sellers can opt out of
//     showing the address).
//   - A copy is carried over on re-sync only when media_key and media_url both
//     match (and the photo's own modification_timestamp, when both have one).
//   - mlsgrid.com URLs are never fetched here (MLS Grid media needs its own
//     token and throttle; that is mls-sync's job).

export const DEFAULT_LIMIT = 40;
export const MAX_LIMIT = 500;
// Small, short runs by default: production is a 1 GB (Micro) instance since
// the 2026-12-21 out-of-memory, and heavy writes tipped it over. Each copied
// photo is one single-row UPDATE; raise these only after checking memory and
// swap in Supabase Observability.
export const DEFAULT_BUDGET_MS = 60_000;
// Edge functions are killed at 150 s; leave room for in-flight photos.
export const MAX_BUDGET_MS = 130_000;
export const DEFAULT_CONCURRENCY = 4;
export const MAX_CONCURRENCY = 12;
export const PHOTO_KEY_MAX = 80;
// Photos are buffered (concurrency x this, worst case, in memory at once).
export const MAX_PHOTO_BYTES = 15 * 1024 * 1024;

export type MediaRow = {
  media_key?: string | null;
  media_url?: string | null;
  local_url?: string | null;
  order?: number | null;
  modification_timestamp?: string | null;
  [k: string]: unknown;
};

export type BackfillOptions = {
  limit: number;
  maxPhotos: number | null; // null = fill mode (every missing photo)
  budgetMs: number;
  concurrency: number;
  mode: string;
};

function toInt(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function clampInt(v: unknown, min: number, max: number, dflt: number): number {
  const n = toInt(v);
  if (n === null) return dflt;
  return Math.min(max, Math.max(min, n));
}

// Request body -> options. maxPhotos absent, null or < 1 = fill mode.
export function parseBackfillOptions(body: unknown): BackfillOptions {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const mp = toInt(b.maxPhotos);
  const maxPhotos = mp !== null && mp >= 1 ? Math.min(mp, 1000) : null;
  return {
    limit: clampInt(b.limit, 1, MAX_LIMIT, DEFAULT_LIMIT),
    maxPhotos,
    budgetMs: clampInt(b.budgetMs, 1_000, MAX_BUDGET_MS, DEFAULT_BUDGET_MS),
    concurrency: clampInt(b.concurrency, 1, MAX_CONCURRENCY, DEFAULT_CONCURRENCY),
    mode: maxPhotos === null ? "fill" : `priority(maxPhotos=${maxPhotos})`,
  };
}

export function isMissingLocalUrl(v: unknown): boolean {
  return v === null || v === undefined || v === "";
}

export function isMlsGridUrl(url: unknown): boolean {
  return String(url ?? "").toLowerCase().includes("mlsgrid.com");
}

// Rows by "order" ascending (missing order last), then media_key. Same order
// as the queue RPC's cover window.
export function sortByOrder<T extends MediaRow>(rows: T[] | null | undefined): T[] {
  const ord = (r: T) => {
    const n = toInt(r.order);
    return n === null ? Number.MAX_SAFE_INTEGER : n;
  };
  return (rows || []).filter((r) => r && typeof r === "object").slice().sort((a, b) => {
    const d = ord(a) - ord(b);
    if (d) return d;
    const ka = String(a.media_key ?? "");
    const kb = String(b.media_key ?? "");
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

// Which of a listing's mls_media rows to copy this run.
//   fill (maxPhotos null): every row without a local_url.
//   priority (maxPhotos n): only rows among the first n by order (the cover
//     photos), so the priority pass never spends time on the gallery.
// candidates: rows to download and upload.
// skipped:    rows missing a copy that cannot be fetched here (no media_key,
//             no http(s) URL, or an mlsgrid.com URL).
// deferred:   priority mode only, missing rows outside the cover window.
export function selectBackfillCandidates<T extends MediaRow>(
  rows: T[] | null | undefined,
  maxPhotos: number | null,
): { candidates: T[]; skipped: T[]; deferred: number } {
  const sorted = sortByOrder(rows);
  const window = maxPhotos === null ? sorted : sorted.slice(0, Math.max(0, maxPhotos));
  const outside = maxPhotos === null ? [] : sorted.slice(Math.max(0, maxPhotos));
  const candidates: T[] = [];
  const skipped: T[] = [];
  for (const r of window) {
    if (!isMissingLocalUrl(r.local_url)) continue;
    const url = typeof r.media_url === "string" ? r.media_url.trim() : "";
    const key = typeof r.media_key === "string" ? r.media_key : "";
    if (!key || !/^https?:\/\//i.test(url) || isMlsGridUrl(url)) {
      skipped.push(r);
      continue;
    }
    candidates.push(r);
  }
  const deferred = outside.filter((r) => isMissingLocalUrl(r.local_url)).length;
  return { candidates, skipped, deferred };
}

// Two timestamps name the same instant. Either side empty = no constraint.
export function timestampsMatch(a: unknown, b: unknown): boolean {
  const sa = a === null || a === undefined ? "" : String(a).trim();
  const sb = b === null || b === undefined ? "" : String(b).trim();
  if (!sa || !sb) return true;
  const ta = Date.parse(sa);
  const tb = Date.parse(sb);
  if (Number.isFinite(ta) && Number.isFinite(tb)) return ta === tb;
  return sa === sb;
}

// The sync deletes a listing's mls_media rows and re-inserts them from the
// feed. Give each new row the local_url of the old row with the same
// media_key and media_url (and, when both carry one, the same photo
// modification_timestamp). Returns copies; inputs are not modified.
export function carryOverLocalUrls<T extends MediaRow>(
  newRows: T[] | null | undefined,
  oldRows: MediaRow[] | null | undefined,
): T[] {
  const byKey = new Map<string, MediaRow>();
  for (const o of oldRows || []) {
    if (!o || typeof o.media_key !== "string" || !o.media_key) continue;
    if (isMissingLocalUrl(o.local_url)) continue;
    byKey.set(o.media_key, o);
  }
  return (newRows || []).map((r) => {
    const out = { ...r };
    if (!isMissingLocalUrl(out.local_url)) return out;
    const o = typeof out.media_key === "string" ? byKey.get(out.media_key) : undefined;
    if (!o) return out;
    const url = typeof out.media_url === "string" ? out.media_url : "";
    if (!url || url !== o.media_url) return out;
    if (!timestampsMatch(out.modification_timestamp, o.modification_timestamp)) return out;
    out.local_url = o.local_url as string;
    return out;
  });
}

// 32-bit FNV-1a, hex. Only used to keep lossy object names distinct.
export function fnv1a32(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

// media_key as an object name: [A-Za-z0-9_-], at most PHOTO_KEY_MAX chars.
// A key that had to be changed (characters dropped or truncated) gets a hash
// of the original appended, so two media_keys never share a file. No key at
// all falls back to the order number.
export function safeMediaKey(mediaKey: unknown, order: unknown): string {
  const raw = mediaKey === null || mediaKey === undefined ? "" : String(mediaKey);
  const clean = raw.replace(/[^A-Za-z0-9_-]/g, "");
  if (clean && clean === raw && clean.length <= PHOTO_KEY_MAX) return clean;
  const n = toInt(order);
  if (!raw) return n === null ? "" : String(n);
  const tag = fnv1a32(raw);
  const base = (clean || (n === null ? "photo" : String(n))).slice(0, PHOTO_KEY_MAX - tag.length - 1);
  return `${base}-${tag}`;
}

const LISTING_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// listing_id is used as-is for the folder, because mls-sync's
// cleanup-orphan-media deletes by the prefix listings/<listing_id>/. An id
// that is not a plain path segment is refused rather than rewritten.
export function isSafeListingId(v: unknown): v is string {
  return typeof v === "string" && LISTING_ID_RE.test(v);
}

const PHOTO_EXTS = new Set(["jpg", "png", "webp", "gif"]);

// listings/<listing_id>/<safe media_key>.<ext>, or null if any part is unusable.
export function buildPhotoObjectKey(listingId: unknown, mediaKey: unknown, order: unknown, ext: string): string | null {
  if (!isSafeListingId(listingId)) return null;
  if (!PHOTO_EXTS.has(ext)) return null;
  const name = safeMediaKey(mediaKey, order);
  if (!name) return null;
  return `listings/${listingId}/${name}.${ext}`;
}

const IMAGE_HEADER_TYPES: Record<string, string> = {
  "image/jpeg": "image/jpeg",
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
  "image/png": "image/png",
  "image/webp": "image/webp",
  "image/gif": "image/gif",
};
const GENERIC_TYPES = new Set(["", "application/octet-stream", "binary/octet-stream"]);
const EXT_BY_TYPE: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

// Image type from the first bytes: JPEG, PNG, GIF or WebP, else null.
export function sniffImage(head: Uint8Array | null | undefined): { contentType: string; ext: string } | null {
  const b = head || new Uint8Array(0);
  const at = (i: number) => (i < b.length ? b[i] : -1);
  let t = "";
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) t = "image/jpeg";
  else if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) t = "image/png";
  else if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38) t = "image/gif";
  else if (
    at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 &&
    at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50
  ) t = "image/webp";
  return t ? { contentType: t, ext: EXT_BY_TYPE[t] } : null;
}

// Accept a download only when the header is an image type we store (or a
// generic binary type) AND, when the first bytes are given, they are one of
// those images. The bytes win over the header for the stored type. HTML error
// pages, HEIC, TIFF and anything else return null.
export function resolveImageType(
  headerType: string | null | undefined,
  head?: Uint8Array | null,
): { contentType: string; ext: string } | null {
  const h = String(headerType || "").split(";")[0].trim().toLowerCase();
  if (!IMAGE_HEADER_TYPES[h] && !GENERIC_TYPES.has(h)) return null;
  if (head) return sniffImage(head);
  if (!IMAGE_HEADER_TYPES[h]) return null;
  const t = IMAGE_HEADER_TYPES[h];
  return { contentType: t, ext: EXT_BY_TYPE[t] };
}

// Run worker over items with at most `concurrency` in flight. Once
// shouldStop() returns true no new item starts; items already running finish.
// A worker that throws does not stop the others.
export async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  shouldStop: () => boolean = () => false,
): Promise<{ started: number; notStarted: number }> {
  let next = 0;
  let started = 0;
  const lanes = Math.max(1, Math.min(Math.trunc(concurrency) || 1, items.length));
  const lane = async () => {
    while (next < items.length) {
      if (shouldStop()) return;
      const i = next++;
      started++;
      try {
        await worker(items[i], i);
      } catch (_) {
        // One bad item never ends the run.
      }
    }
  };
  if (items.length) await Promise.all(Array.from({ length: lanes }, lane));
  return { started, notStarted: items.length - started };
}
