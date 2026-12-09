// Derive the `mls_listings.restrictions` column from a raw MLS record.
//
// WHY THIS EXISTS: both feeds used to write `record.Restrictions || []`, but
// neither Navica (CSAR) nor MLS Grid (Canopy) sends the standard RESO
// `Restrictions` field for most listings. The real signal lives in local
// fields (NAV27_Restrictions / NAV27_Restriction_Desc, CAR_Restrictions,
// CAR_HOASubjectTo) and AssociationYN. With the column always `[]`, the site
// treated 1,000+ restricted lots as "Unrestricted" (2026-12 incident).
//
// The output is a text[] with three possible meanings, decided by
// `computeRestrictionStatus` below:
//   - any restrictive value          -> "restricted"
//   - only explicit "None"-type values -> "unrestricted"
//   - nothing usable                 -> "unknown" (never "unrestricted")
//
// These helpers must stay in sync with:
//   - `mls_derive_restrictions` and `mls_compute_restrictions` in
//     supabase/migrations/20261208000001_restrictions_from_raw_fields.sql
//   - `_restrictState` in app.js
// The TS version is the source of truth at sync time; the SQL copy exists for
// the backfill and the search_listings filter.

/** Values that are an explicit statement of "no restrictions". */
export const NONE_VALUES = new Set(["no", "none", "no restrictions", "unrestricted"]);

/** Values that say nothing either way. They never make a listing restricted or unrestricted. */
export const NEUTRAL_VALUES = new Set([
  "no representation",
  "unknown",
  "n/a",
  "na",
  "not applicable",
  "short term rental allowed",
  "short term rentals allowed",
]);

export type RestrictionStatus = "restricted" | "unrestricted" | "unknown";

function norm(v: string): string {
  return v.trim().toLowerCase();
}

/** Accepts a text[] or a comma-separated string (MLS Grid sends local multi-selects as strings). */
function toValues(v: unknown): string[] {
  if (Array.isArray(v)) {
    return v.map((x) => (x == null ? "" : String(x).trim())).filter((x) => x !== "");
  }
  if (typeof v === "string") {
    return v.split(",").map((x) => x.trim()).filter((x) => x !== "");
  }
  return [];
}

/** true / false / null for MLS yes-no fields that may arrive as booleans or strings. */
function toBool(v: unknown): boolean | null {
  if (v === true || v === false) return v;
  if (typeof v === "string") {
    const s = norm(v);
    if (s === "true" || s === "yes" || s === "y" || s === "1") return true;
    if (s === "false" || s === "no" || s === "n" || s === "0") return false;
  }
  return null;
}

function pushUnique(list: string[], value: string): void {
  if (!list.some((x) => norm(x) === norm(value))) list.push(value);
}

export function deriveRestrictions(record: Record<string, unknown>): string[] {
  const restrictive: string[] = [];
  const none: string[] = [];
  const neutral: string[] = [];

  const listed = [...toValues(record.Restrictions), ...toValues(record.CAR_Restrictions)];
  for (const v of listed) {
    const n = norm(v);
    if (NONE_VALUES.has(n)) pushUnique(none, v);
    else if (NEUTRAL_VALUES.has(n)) pushUnique(neutral, v);
    else pushUnique(restrictive, v);
  }

  // Navica: NAV27_Restrictions is a yes/no flag; the description usually holds
  // the deed book/page of the recorded covenants (e.g. "562/670").
  const nav = toBool(record.NAV27_Restrictions);
  if (nav === true) {
    const desc = typeof record.NAV27_Restriction_Desc === "string"
      ? record.NAV27_Restriction_Desc.trim()
      : "";
    pushUnique(restrictive, desc ? `Restrictions on Record: ${desc}` : "Restrictions on Record");
  } else if (nav === false) {
    pushUnique(none, "None");
  }

  // An association means covenants, whatever the restrictions field says.
  if (toBool(record.AssociationYN) === true) pushUnique(restrictive, "HOA");
  const hoaSubjectTo = typeof record.CAR_HOASubjectTo === "string" ? norm(record.CAR_HOASubjectTo) : "";
  const hoaDues = typeof record.CAR_HOASubjectToDues === "string" ? norm(record.CAR_HOASubjectToDues) : "";
  if (hoaSubjectTo === "required" || hoaDues === "mandatory") pushUnique(restrictive, "HOA Required");

  if (restrictive.length > 0) return [...restrictive, ...neutral];
  if (none.length > 0) return [...none, ...neutral];
  return neutral;
}

/** Mirrors SQL mls_compute_restrictions(). An association fee above zero is restricted. */
export function computeRestrictionStatus(
  restrictions: string[] | null | undefined,
  associationFee: number | string | null | undefined,
): RestrictionStatus {
  const fee = associationFee == null ? 0 : Number(associationFee);
  if (Number.isFinite(fee) && fee > 0) return "restricted";
  const vals = (restrictions || []).map((r) => norm(r == null ? "" : String(r))).filter((r) => r !== "");
  if (vals.some((v) => !NONE_VALUES.has(v) && !NEUTRAL_VALUES.has(v))) return "restricted";
  if (vals.some((v) => NONE_VALUES.has(v))) return "unrestricted";
  return "unknown";
}
