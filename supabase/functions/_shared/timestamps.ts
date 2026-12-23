// Timestamp comparison across the MLS feed / PostgREST boundary.
//
// MLS Grid sends ISO 8601 in UTC with a Z suffix ("2026-12-18T18:13:04.648Z").
// The same instant stored in a timestamptz column and read back through
// supabase-js / PostgREST comes as "2026-12-18T18:13:04.648+00:00". A string
// compare calls those different, which made mls-sync's syncProperties treat
// every re-sync as a photo change and wipe the listing's R2 copies
// (20261223000010_canopy_photo_fetch_backoff.sql has the incident).
//
// Millisecond precision (Date.parse): MLS Grid sends milliseconds, and a
// microsecond timestamptz read back truncates to the same millisecond.

// True only when both values parse to the same finite millisecond.
// null, undefined, "" and unparseable strings are never the same instant.
export function sameInstant(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (a == null || b == null) return false;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  return Number.isFinite(ta) && Number.isFinite(tb) && ta === tb;
}
