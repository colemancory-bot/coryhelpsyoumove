// Rows that cma-engine's lookup-listing action writes into mls_listings.
//
// The lookup pulls a listing live from MLS Grid (Canopy) or Navica (CSAR) so a
// CMA can start from a property the syncs have not stored, usually a sale older
// than the synced window. Three rules keep it from undoing what mls-sync and
// navica-sync enforce:
//
//   1. Insert only. The caller upserts with ignoreDuplicates, so a lookup never
//      overwrites a row a sync wrote: its masked address, R2 photos, display
//      flags and dedup fields stay as the sync left them.
//   2. Never public. No sync keeps a lookup row current (mls-sync skips
//      counties outside WNC, and a 2018 sale is never re-synced), so a lookup
//      row is stored with mlg_can_view = false and neither public RLS policy
//      can return it. If a sync later picks up the same listing_key, its own
//      upsert writes the real value.
//   3. Same gates and masking as the syncs. The display flags hold what the
//      MLS sent, and the street address and coordinates are blank when the
//      seller opted out of address display (InternetAddressDisplayYN = false),
//      for any reader of the row, not only the public site.
//
// The gate logic mirrors mls-sync ("Canopy MLS Compliance gates") and
// navica-sync (isIdxApproved / getFeedType). Change them together.

import { navicaListDate, navicaLivingArea } from "./navica-idx.ts";

// deno-lint-ignore no-explicit-any
type MlsRecord = Record<string, any>;

// Lookup rows are for the CMA only. See rule 2 above.
export const LOOKUP_ROW_MLG_CAN_VIEW = false;

// navica-sync's fallback for records without OriginatingSystemName.
const NAVICA_ORIGINATING_SYSTEM = "CSAR";

export interface CanopyGates {
  canView: boolean;
  sellerAllowsInternetDisplay: boolean;
  sellerAllowsAddressDisplay: boolean;
  mlgCanUse: string[];
  idxDisplayable: boolean;
}

// Canopy (MLS Grid), as mls-sync applies them:
//   Rule 8: MlgCanView false, InternetEntireListingDisplayYN false, or an
//           MlgCanUse list without "IDX" means not IDX-displayable.
//   Rule 7: InternetAddressDisplayYN false means mask address and coordinates.
export function canopyDisplayGates(record: MlsRecord): CanopyGates {
  const canView = record.MlgCanView !== false;
  const sellerAllowsInternetDisplay = record.InternetEntireListingDisplayYN !== false;
  const sellerAllowsAddressDisplay = record.InternetAddressDisplayYN !== false;
  const mlgCanUse: string[] = Array.isArray(record.MlgCanUse) ? record.MlgCanUse : [];
  // An empty or missing MlgCanUse counts as allowed; only an explicit list
  // without "IDX" blocks.
  const idxAllowed = mlgCanUse.length === 0 || mlgCanUse.includes("IDX");
  return {
    canView,
    sellerAllowsInternetDisplay,
    sellerAllowsAddressDisplay,
    mlgCanUse,
    idxDisplayable: canView && sellerAllowsInternetDisplay && idxAllowed,
  };
}

// Navica FeedTypes distinguishes IDX (public display) from BBO (back office
// only). No FeedTypes at all counts as IDX, as in navica-sync.
export function navicaIsIdxApproved(record: MlsRecord): boolean {
  const feedTypes = record.FeedTypes || record.FeedType || "";
  if (Array.isArray(feedTypes)) {
    return feedTypes.some((ft: string) => String(ft).toUpperCase().includes("IDX"));
  }
  if (typeof feedTypes === "string" && feedTypes.length > 0) {
    return feedTypes.toUpperCase().includes("IDX");
  }
  return true;
}

export function navicaFeedType(record: MlsRecord): string {
  const feedTypes = record.FeedTypes || record.FeedType || "";
  if (Array.isArray(feedTypes)) return feedTypes.join(",");
  return String(feedTypes || "IDX");
}

export interface NavicaGates {
  idxApproved: boolean;
  sellerAllowsInternetDisplay: boolean;
  sellerAllowsAddressDisplay: boolean;
  feedType: string;
  idxDisplayable: boolean;
}

export function navicaDisplayGates(record: MlsRecord): NavicaGates {
  const idxApproved = navicaIsIdxApproved(record);
  const sellerAllowsInternetDisplay = record.InternetEntireListingDisplayYN !== false;
  return {
    idxApproved,
    sellerAllowsInternetDisplay,
    sellerAllowsAddressDisplay: record.InternetAddressDisplayYN !== false,
    feedType: navicaFeedType(record),
    idxDisplayable: idxApproved && sellerAllowsInternetDisplay,
  };
}

// Rule 7. full_address is a GENERATED column off street_* and unit_number, so
// blanking these masks it too.
export function maskedLocation(record: MlsRecord, sellerAllowsAddressDisplay: boolean) {
  return {
    street_number: sellerAllowsAddressDisplay ? (record.StreetNumber || "") : "",
    street_name: sellerAllowsAddressDisplay ? (record.StreetName || "") : "",
    street_suffix: sellerAllowsAddressDisplay ? (record.StreetSuffix || "") : "",
    unit_number: sellerAllowsAddressDisplay ? (record.UnitNumber || "") : "",
    latitude: sellerAllowsAddressDisplay ? (record.Latitude || null) : null,
    longitude: sellerAllowsAddressDisplay ? (record.Longitude || null) : null,
  };
}

// MLS Grid ListingId for an MLS number typed into the CMA lookup. MLS Grid
// joins the system code and the MLS's own number with no separator
// ("CAR4442276", "CARNCM413182": every Canopy row in mls_listings has this
// shape), but MLS_LOCAL_PREFIX is "CAR_" in prod, so `${prefix}${id}` asked
// for "CAR_4442276" and never matched. The code is the prefix without its
// trailing "_". Accepts "4442276", "CAR4442276" or "CAR_4442276", any case.
// Returns null unless the rest is letters and digits only: the value goes
// straight into an OData $filter string.
export function mlsGridListingId(searchId: string, localPrefix: string): string | null {
  const code = String(localPrefix || "").replace(/_+$/, "").toUpperCase();
  let id = String(searchId || "").trim().toUpperCase();
  if (code && id.startsWith(code)) id = id.slice(code.length).replace(/^_/, "");
  if (!/^[A-Z0-9]+$/.test(id)) return null;
  return `${code}${id}`;
}

// Street line for the lookup's result list, from the (masked) row.
export function lookupDisplayAddress(row: Record<string, unknown>): string {
  return [row.street_number, row.street_name, row.street_suffix]
    .map((v) => (v ? String(v) : ""))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

// Columns both lookups map the same way.
function commonColumns(r: MlsRecord, now: string) {
  return {
    // Note: full_address is a GENERATED column, do NOT include it
    list_price: r.ListPrice || null,
    close_price: r.ClosePrice || null,
    original_list_price: r.OriginalListPrice || null,
    city: r.City || "",
    state_or_province: r.StateOrProvince || "NC",
    postal_code: r.PostalCode || "",
    county_or_parish: r.CountyOrParish || "",
    property_type: r.PropertyType || "",
    property_sub_type: r.PropertySubType || "",
    bedrooms_total: r.BedroomsTotal || 0,
    bathrooms_total_integer: r.BathroomsTotalInteger || 0,
    bathrooms_half: r.BathroomsHalf || 0,
    living_area_units: r.LivingAreaUnits || "Square Feet",
    lot_size_acres: r.LotSizeAcres || null,
    lot_size_square_feet: r.LotSizeSquareFeet || null,
    year_built: r.YearBuilt || null,
    stories: r.Stories || null,
    garage_spaces: r.GarageSpaces || 0,
    parking_total: r.ParkingTotal || 0,
    public_remarks: r.PublicRemarks || "",
    list_agent_full_name: r.ListAgentFullName || "",
    list_office_name: r.ListOfficeName || "",
    buyer_agent_full_name: r.BuyerAgentFullName || "",
    buyer_office_name: r.BuyerOfficeName || "",
    close_date: r.CloseDate || null,
    days_on_market: r.DaysOnMarket || 0,
    tax_annual_amount: r.TaxAnnualAmount || null,
    tax_year: r.TaxYear || null,
    heating: r.Heating || [],
    cooling: r.Cooling || [],
    view: r.View || [],
    waterfront_features: r.WaterfrontFeatures || [],
    water_source: r.WaterSource || [],
    sewer: r.Sewer || [],
    zoning: r.Zoning || "",
    raw_data: r,
    updated_at: now,
  };
}

// The mls_listings row for a Canopy record, or null when MLS Grid marks it
// MlgCanView = false (mls-sync never inserts those either).
export function canopyLookupRow(
  r: MlsRecord,
  opts: { listingId: string; originatingSystem: string; now?: string },
): Record<string, unknown> | null {
  const g = canopyDisplayGates(r);
  if (!g.canView) return null;
  return {
    listing_id: opts.listingId,
    listing_key: r.ListingKey || "",
    originating_system_name: opts.originatingSystem,
    modification_timestamp: r.ModificationTimestamp || "",
    standard_status: r.StandardStatus || "Closed",
    mlg_can_view: LOOKUP_ROW_MLG_CAN_VIEW,
    internet_entire_listing_display_yn: g.sellerAllowsInternetDisplay,
    internet_address_display_yn: g.sellerAllowsAddressDisplay,
    mlg_can_use: g.mlgCanUse.length ? g.mlgCanUse : ["IDX"],
    feed_type: "IDX", // as mls-sync
    ...maskedLocation(r, g.sellerAllowsAddressDisplay),
    ...commonColumns(r, opts.now || new Date().toISOString()),
    living_area: r.LivingArea || null,
    list_date: r.ListingContractDate || null,
  };
}

// The mls_listings row for a Navica (CSAR) record. list_date and living_area
// come from CSAR's IDX fields, as in navica-sync (see navica-idx.ts).
export function navicaLookupRow(
  r: MlsRecord,
  opts: { now?: string } = {},
): Record<string, unknown> {
  const g = navicaDisplayGates(r);
  return {
    listing_id: r.ListingId || r.ListingKey || "",
    listing_key: r.ListingKey || "",
    originating_system_name: r.OriginatingSystemName || NAVICA_ORIGINATING_SYSTEM,
    modification_timestamp: r.APIModificationTimestamp || r.ModificationTimestamp || "",
    standard_status: r.StandardStatus || "Closed",
    mlg_can_view: LOOKUP_ROW_MLG_CAN_VIEW,
    internet_entire_listing_display_yn: g.sellerAllowsInternetDisplay,
    internet_address_display_yn: g.sellerAllowsAddressDisplay,
    feed_type: g.feedType,
    ...maskedLocation(r, g.sellerAllowsAddressDisplay),
    ...commonColumns(r, opts.now || new Date().toISOString()),
    living_area: navicaLivingArea(r),
    list_date: navicaListDate(r),
  };
}
