// Navica (CSAR) field mapping that has to stay inside CSAR's IDX field list.
//
// navica-sync reads the combined feed (nav27/Property), which carries broker
// back office fields the public IDX feed (nav27/idx/Property) leaves out. Any
// column the public site shows must come from a field the IDX feed carries.
// A 2026-12-21 comparison of the two feeds for 40 active listings found the
// IDX feed drops, among others: ListingContractDate, NAV27_Htd_SqFt and
// AboveGradeFinishedArea. The fields relied on here (LivingArea,
// LivingAreaRange, NAV27_SqFt_Rng, BuildingAreaTotal, OriginalEntryTimestamp)
// were not on that drop list.

// Parse CSAR LivingAreaRange or NAV27_SqFt_Rng to a number.
// Formats: "2001-2200" (midpoint), "< 800" (use 700), "4000+" (use 4200), "1500" (exact)
export function parseLivingAreaRange(range: string | null | undefined): number | null {
  if (!range || typeof range !== "string") return null;
  const trimmed = range.trim();
  // "< 800" format: use value minus 100 as estimate
  const ltMatch = trimmed.match(/^<\s*(\d+)/);
  if (ltMatch) return Math.max(Math.round(parseFloat(ltMatch[1]) - 100), 200);
  // "4000+" format: use value plus 200 as estimate
  const gtMatch = trimmed.match(/^(\d+)\s*\+/);
  if (gtMatch) return Math.round(parseFloat(gtMatch[1]) + 200);
  // "2001-2200" range: midpoint
  const parts = trimmed.split("-").map((s) => parseFloat(s.trim()));
  if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
    return Math.round((parts[0] + parts[1]) / 2);
  }
  // Single number
  if (parts.length === 1 && !isNaN(parts[0])) return parts[0];
  return null;
}

// living_area from IDX fields only. NAV27_Htd_SqFt and AboveGradeFinishedArea
// are not in the IDX feed, so they are never a fallback.
// deno-lint-ignore no-explicit-any
export function navicaLivingArea(record: any): number | null {
  return record.LivingArea ||
    parseLivingAreaRange(record.LivingAreaRange) ||
    parseLivingAreaRange(record.NAV27_SqFt_Rng) ||
    record.BuildingAreaTotal ||
    null;
}

const EASTERN_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// list_date for a CSAR row: the date (Eastern) the listing was entered in the
// MLS. ListingContractDate is not in the IDX feed, and list_date is readable
// by the public site, so it is never the source. For about 9 in 10 active
// listings the two dates fall within 3 days of each other.
// deno-lint-ignore no-explicit-any
export function navicaListDate(record: any): string | null {
  const ts = record.OriginalEntryTimestamp;
  if (!ts || typeof ts !== "string") return null;
  const d = new Date(ts);
  if (isNaN(d.getTime())) return null;
  return EASTERN_DATE.format(d);
}
