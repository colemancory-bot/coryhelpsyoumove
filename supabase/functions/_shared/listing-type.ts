// Site property types for mls_listings rows, and the site's type filter.
//
// Every row gets ONE site type from property_type and property_sub_type. The
// two feeds spell types differently (active public winners, 2026-12-21):
//   Canopy (MLS Grid, originating_system_name 'carolina'):
//     Residential / Single Family Residence | Townhouse | Condominium
//     Residential Income / Duplex, Triplex, Fourplex, Portfolio, Apartment...
//     Land / Lot | Acreage | Farm | Unimproved Commercial
//     Commercial Sale / Office, Retail, Unimproved Commercial, Business...
//     Commercial Lease / Office, Retail, Industrial... (space for RENT)
//   CSAR (Navica, 'Carolina Smokies AOR'): comma-joined sub types
//     Residential / 'Residential', 'Cabin,Residential', 'Multi Family,Residential',
//       'Townhouse,Residential', 'Condominium,Residential',
//       'Park Model/Tiny Home,Residential', 'Cabin,Multi Family,Residential'...
//     Land / 'Land,Wooded Lot', 'Land,Commercial', 'Subdevelopment,Land'...
//     Commercial Sale / 'Commercial'
//
// Leases (Residential Lease, Commercial Lease) are never shown on the public
// site. Commercial sales are shown only when the type filter is 'Commercial';
// the default browse (filter '') is every residential type plus land. Land
// whose sub type mentions commercial stays Land: it is land for sale.
//
// The same rule lives in three places. Keep them in step:
//   * here (search-alerts),
//   * app.js _listingType / _typeFilterSet / _typeMatches (the site),
//   * mls_site_type / mls_type_filter_match in
//     supabase/migrations/20261222000010_commercial_separation.sql
//     (search_listings, home_featured).
// test/listing-types.test.mjs runs all three over the live data shapes.

export const HIDDEN_PROPERTY_TYPES = ["Residential Lease", "Commercial Lease"];

/** One site type per row: Single Family, Cabin, Condo, Townhouse,
 *  Multi-Family, Land, Commercial, or a hidden lease type. */
export function siteType(propertyType: unknown, subType: unknown): string {
  const pt = String(propertyType ?? "");
  const sub = String(subType ?? "").toLowerCase();
  if (pt === "Residential Lease" || pt === "Commercial Lease") return pt;
  if (pt === "Commercial Sale") return "Commercial";
  if (pt === "Land") return "Land";
  if (pt === "Residential Income" || sub.includes("multi family")) return "Multi-Family";
  if (sub.includes("condominium")) return "Condo";
  if (sub.includes("townhouse")) return "Townhouse";
  if (sub.includes("cabin")) return "Cabin";
  return "Single Family";
}

// Type filter values: '' (any type), the two groups below, or one site type.
const DEFAULT_TYPES = ["Single Family", "Cabin", "Condo", "Townhouse", "Multi-Family", "Land"];
const FILTER_SETS: Record<string, string[]> = {
  "": DEFAULT_TYPES,
  "Single Family": ["Single Family", "Cabin"],
  "Townhome / Condo": ["Condo", "Townhouse"],
  "Residential Lease": [],
  "Commercial Lease": [],
};

/** The site types a type filter value lets through. */
export function typeFilterSet(filter: unknown): string[] {
  const f = String(filter ?? "");
  return Object.prototype.hasOwnProperty.call(FILTER_SETS, f) ? FILTER_SETS[f] : [f];
}

export function typeMatches(type: string, filter: unknown): boolean {
  return typeFilterSet(filter).includes(type);
}

// Saved searches and the chat carry looser words ("townhome"). Canonical
// values pass through unchanged; an unknown value is returned as-is (it
// matches nothing, as before).
const CANONICAL = ["", ...DEFAULT_TYPES, "Townhome / Condo", "Commercial"];
const ALIASES: Record<string, string> = {
  "home": "Single Family", "homes": "Single Family", "house": "Single Family",
  "single family": "Single Family", "single-family": "Single Family",
  "cabin": "Cabin", "cabins": "Cabin",
  "townhome": "Townhome / Condo", "townhomes": "Townhome / Condo",
  "townhouse": "Townhome / Condo", "townhouses": "Townhome / Condo",
  "condo": "Townhome / Condo", "condos": "Townhome / Condo",
  "townhome or condo": "Townhome / Condo",
  "multifamily": "Multi-Family", "multi family": "Multi-Family", "multi-family": "Multi-Family",
  "land": "Land", "lot": "Land", "lots": "Land", "acreage": "Land",
  "commercial": "Commercial",
};
export function normalizeTypeFilter(v: unknown): string {
  const s = String(v ?? "").trim();
  if (CANONICAL.includes(s)) return s;
  const k = s.toLowerCase();
  return Object.prototype.hasOwnProperty.call(ALIASES, k) ? ALIASES[k] : s;
}

// property_type values siteType() decides on alone. Any other value
// (Residential, or one a feed adds later) is classified by its sub type.
const SPECIAL_PROPERTY_TYPES: Record<string, string> = {
  "Land": "Land",
  "Commercial Sale": "Commercial",
  "Residential Income": "Multi-Family",
  "Residential Lease": "Residential Lease",
  "Commercial Lease": "Commercial Lease",
};
const SUB_TYPE_DECIDED = ["Single Family", "Cabin", "Condo", "Townhouse", "Multi-Family"];

/** A server-side prefilter on property_type for a type filter value, for a
 *  PostgREST query: {in} or {notIn}. The rows it keeps are a superset of the
 *  rows typeMatches() lets through; run typeMatches() on them after. An empty
 *  {in} means nothing can match. */
export function propertyTypePrefilter(filter: unknown): { in: string[] } | { notIn: string[] } {
  const set = typeFilterSet(filter);
  const allowed = Object.keys(SPECIAL_PROPERTY_TYPES).filter((pt) => set.includes(SPECIAL_PROPERTY_TYPES[pt]));
  if (!set.some((t) => SUB_TYPE_DECIDED.includes(t))) return { in: allowed };
  return { notIn: Object.keys(SPECIAL_PROPERTY_TYPES).filter((pt) => !allowed.includes(pt)) };
}
