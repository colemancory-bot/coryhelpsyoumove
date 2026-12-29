// The "documents" and "document" actions: which Canopy listing to ask about,
// and the call to the mls-documents function, which owns every MLS Grid rule
// (rate limits, the once-an-hour download, saved copies). Nothing here talks
// to MLS Grid.

import { BROKER_KEY_HEADER } from "../_shared/broker-auth.ts";
import { SIGNED_URL_SECONDS } from "../mls-documents/helpers.ts";

type Row = Record<string, unknown>;

export interface DocumentsService {
  supabaseUrl: string;
  /** Gets the call past the gateway's JWT check; it proves nothing about the caller. */
  anonKey: string;
  fetch?: typeof fetch;
}

/** A failure to report to the caller, by its code. */
export class DocumentsError extends Error {}

const PASSED_ON = ["not_found", "rate_limited", "unsupported_type", "too_large", "mls_unavailable"];
// mls-documents allows MLS Grid 20 s to answer and a file 60 s to download.
const TIMEOUT_MS = { list: 40_000, open: 110_000 };

async function ask(service: DocumentsService | undefined, key: string, body: { action: "list" | "open"; listingId: string; mediaKey?: string }): Promise<Row> {
  if (!service?.supabaseUrl || !service.anonKey) {
    console.error("[broker-mls] documents: SUPABASE_URL or SUPABASE_ANON_KEY is missing");
    throw new DocumentsError("not_configured");
  }
  let status: number;
  let data: Row | null;
  try {
    const res = await (service.fetch || fetch)(`${service.supabaseUrl}/functions/v1/mls-documents`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${service.anonKey}`, [BROKER_KEY_HEADER]: key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS[body.action]),
    });
    status = res.status;
    data = await res.json();
  } catch (_) {
    console.error("[broker-mls] documents: no usable answer from mls-documents");
    throw new DocumentsError("mls_unavailable");
  }
  if (status === 200 && data && typeof data === "object") return data;
  const code = data && typeof data.code === "string" ? data.code : "";
  if (PASSED_ON.includes(code)) throw new DocumentsError(code);
  // The status only: the body is not ours to log.
  console.error("[broker-mls] documents: mls-documents answered", status);
  // 401 also covers an mls-documents deployed before it knew the broker key.
  throw new DocumentsError([401, 403].includes(status) || ["config", "not_configured"].includes(code) ? "not_configured" : "failed");
}

const textOrNull = (v: unknown) => (typeof v === "string" && v ? v : null);

export async function listDocuments(service: DocumentsService | undefined, key: string, listingId: string) {
  const data = await ask(service, key, { action: "list", listingId });
  const source = data.source as Row | null;
  const documents = (Array.isArray(data.documents) ? data.documents as Row[] : []).map((d) => ({
    mediaKey: textOrNull(d.mediaKey),
    type: textOrNull(d.type) ?? "",
    name: textOrNull(d.name) ?? "",
    order: typeof d.order === "number" ? d.order : null,
    modified: textOrNull(d.modified),
  }));
  // MLS Grid did not answer and nothing was listed before. An empty list
  // would read as "the seller uploaded nothing", which nobody knows.
  if (data.stale === true && !documents.length) throw new DocumentsError("mls_unavailable");
  return {
    source: source && { mls: textOrNull(source.mls), listingId: textOrNull(source.listingId), listingKey: textOrNull(source.listingKey) },
    documents,
    ...(data.stale === true ? { stale: true } : {}),
  };
}

/** Only a signed link to our own saved copy may leave, never an MLS one. */
function ownCopy(url: unknown): url is string {
  try {
    const u = new URL(String(url));
    return !/(^|\.)mlsgrid\.com$/i.test(u.hostname) && u.pathname.includes("/object/sign/mls-documents/");
  } catch (_) {
    return false;
  }
}

export async function openDocument(service: DocumentsService | undefined, key: string, listingId: string, mediaKey: string) {
  const data = await ask(service, key, { action: "open", listingId, mediaKey });
  if (!ownCopy(data.url)) {
    console.error("[broker-mls] documents: mls-documents sent an unexpected link");
    throw new DocumentsError("failed");
  }
  return {
    url: data.url,
    expiresIn: typeof data.expiresIn === "number" ? data.expiresIn : SIGNED_URL_SECONDS,
    contentType: textOrNull(data.contentType),
    ...(data.stale === true ? { stale: true } : {}),
  };
}
