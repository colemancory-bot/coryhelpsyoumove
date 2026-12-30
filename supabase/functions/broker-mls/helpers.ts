// Pure helpers for broker-mls: input validation and the field-by-field
// mapping. No Deno or network, so test/broker-mls.test.mjs loads this in Node.

import { computeRestrictionStatus } from "../_shared/restrictions.ts";
import { isValidMediaKey } from "../mls-documents/helpers.ts";

export const SHOWN_STATUSES = ["Active", "Active Under Contract", "Pending"];
export const OFF_MARKET_STATUSES = ["Closed", "Expired", "Withdrawn", "Canceled"];
const TYPES = ["home", "land", "multifamily", "commercial"];
const SORTS = ["newest", "price_low", "price_high", "acres_high"];
const MAX_NUMBER = 1_000_000_000; // the price columns are INT

type Row = Record<string, unknown>;

export class BadRequest extends Error {}

// ── Input ────────────────────────────────────────────────────────

export interface SearchInput {
  words: string[]; // every one must match
  road: string[]; // ILIKE patterns, any may match
  subdivision: string[]; // ILIKE patterns, any may match
  pins: string[];
  listingId: string | null;
  town: string[]; // spellings to try
  county: string[];
  type: string | null;
  statuses: string[];
  minPrice: number | null;
  maxPrice: number | null;
  minAcres: number | null;
  maxAcres: number | null;
  minBeds: number | null;
  minBaths: number | null;
  minSqft: number | null;
  sort: string;
  limit: number;
  offset: number;
}

const SEARCH_KEYS = new Set([
  "action", "q", "road", "subdivision", "pins", "listingId", "town", "county", "type", "statuses",
  "minPrice", "maxPrice", "minAcres", "maxAcres", "minBeds", "minBaths", "minSqft", "sort", "limit", "offset",
]);
const GET_KEYS = new Set(["action", "listingKey", "listingId"]);
const DOCUMENT_KEYS = new Set([...GET_KEYS, "mediaKey"]);

function rejectUnknownKeys(body: Row, known: Set<string>) {
  if (Object.keys(body).some((k) => !known.has(k))) throw new BadRequest("The request has a field this action does not know.");
}

function text(body: Row, key: string, max: number): string | null {
  const v = body[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || v.length > max) throw new BadRequest(`${key} must be text of at most ${max} characters.`);
  return v.trim() || null;
}

function list(body: Row, key: string, maxItems: number, maxLength: number): string[] {
  const v = body[key];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > maxItems || v.some((x) => typeof x !== "string" || !x.trim() || x.length > maxLength)) {
    throw new BadRequest(`${key} must be a list of at most ${maxItems} short texts.`);
  }
  return v.map((x) => x.trim());
}

function number(body: Row, key: string, max = MAX_NUMBER): number | null {
  const v = body[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > max) throw new BadRequest(`${key} is out of range.`);
  return v;
}

function integer(body: Row, key: string, min: number, max: number, fallback: number): number {
  const v = number(body, key, max);
  if (v === null) return fallback;
  if (!Number.isInteger(v) || v < min) throw new BadRequest(`${key} must be a whole number from ${min} to ${max}.`);
  return v;
}

function oneOf(body: Row, key: string, allowed: string[]): string | null {
  const v = body[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !allowed.includes(v)) throw new BadRequest(`${key} must be one of: ${allowed.join(", ")}.`);
  return v;
}

/** Letter and digit runs only. Everything PostgREST or ILIKE could read as
 *  syntax (comma, parenthesis, quote, dot, %, _, *, backslash) is a break
 *  between words, so nothing is left to escape. */
export function searchWords(v: string): string[] {
  return v.match(/[\p{L}\p{N}]+/gu) || [];
}

/** "Dick's Creek" -> "*Dick*s*Creek*" (* is PostgREST's ILIKE wildcard). */
function pattern(v: string, key: string): string {
  const words = searchWords(v);
  if (!words.length) throw new BadRequest(`${key} needs letters or numbers.`);
  return `*${words.join("*")}*`;
}

// Town and county are matched exactly so an index serves them; try the usual
// capitalisations.
function place(body: Row, key: string): string[] {
  const v = text(body, key, 60);
  if (!v) return [];
  if (!/^[\p{L}][\p{L} .'-]*$/u.test(v)) throw new BadRequest(`${key} may only have letters, spaces, periods, apostrophes and dashes.`);
  const name = (key === "county" ? v.replace(/\s+county$/i, "") : v).replace(/\s+/g, " ");
  const title = name.toLowerCase().replace(/(^|[ -])(\p{L})/gu, (_, a, b) => a + b.toUpperCase());
  return [...new Set([name, title, name.toUpperCase()])];
}

function id(body: Row, key: string): string | null {
  const v = text(body, key, 64);
  if (v && !/^[A-Za-z0-9_-]+$/.test(v)) throw new BadRequest(`${key} may only have letters, digits, dashes and underscores.`);
  return v;
}

/** An MLS number. Canopy's are stored in capitals (CAR4414139). */
function mlsNumber(body: Row): string | null {
  return id(body, "listingId")?.toUpperCase() ?? null;
}

export function parseSearch(body: Row): SearchInput {
  rejectUnknownKeys(body, SEARCH_KEYS);
  const q = text(body, "q", 200);
  const words = q ? searchWords(q) : [];
  if (q && !words.length) throw new BadRequest("q needs letters or numbers.");
  if (words.length > 12) throw new BadRequest("q has too many words (12 at most).");
  const pins = list(body, "pins", 5, 25);
  if (pins.some((p) => !/^\d{5,25}$/.test(p))) throw new BadRequest("pins must be digits only, 5 to 25 of them.");
  const statuses = list(body, "statuses", 7, 30);
  if (statuses.some((s) => !SHOWN_STATUSES.includes(s) && !OFF_MARKET_STATUSES.includes(s))) {
    throw new BadRequest(`statuses must be from: ${[...SHOWN_STATUSES, ...OFF_MARKET_STATUSES].join(", ")}.`);
  }
  const ceil = (n: number | null) => (n === null ? null : Math.ceil(n)); // INT columns
  const maxPrice = number(body, "maxPrice");
  const input: SearchInput = {
    words,
    road: list(body, "road", 10, 60).map((v) => pattern(v, "road")),
    subdivision: list(body, "subdivision", 10, 60).map((v) => pattern(v, "subdivision")),
    pins,
    listingId: mlsNumber(body),
    town: place(body, "town"),
    county: place(body, "county"),
    type: oneOf(body, "type", TYPES),
    statuses: statuses.length ? [...new Set(statuses)] : SHOWN_STATUSES,
    minPrice: ceil(number(body, "minPrice")),
    maxPrice: maxPrice === null ? null : Math.floor(maxPrice),
    minAcres: number(body, "minAcres", 1_000_000),
    maxAcres: number(body, "maxAcres", 1_000_000),
    minBeds: ceil(number(body, "minBeds", 100)),
    minBaths: ceil(number(body, "minBaths", 100)),
    minSqft: number(body, "minSqft", 10_000_000),
    sort: oneOf(body, "sort", SORTS) || "newest",
    limit: integer(body, "limit", 1, 50, 20),
    offset: integer(body, "offset", 0, 500, 0),
  };
  if (input.minPrice !== null && input.maxPrice !== null && input.minPrice > input.maxPrice) throw new BadRequest("minPrice is above maxPrice.");
  if (input.minAcres !== null && input.maxAcres !== null && input.minAcres > input.maxAcres) throw new BadRequest("minAcres is above maxAcres.");

  const bounds = [input.minPrice, input.maxPrice, input.minAcres, input.maxAcres, input.minBeds, input.minBaths, input.minSqft];
  const narrow = !!(input.listingId || input.town.length || input.county.length);
  if (!narrow && !words.length && !input.road.length && !input.subdivision.length && !pins.length && !input.type && bounds.every((b) => b === null)) {
    throw new BadRequest("Give at least one thing to search by.");
  }
  // Parcel number and subdivision exist only inside raw_data, and off-market
  // rows have no covering index. Without an indexed town, county or listing
  // number these would read most of the table, which this database cannot take.
  if (!narrow && (pins.length || input.subdivision.length)) {
    throw new BadRequest("Add a town or county to search by parcel number or subdivision.");
  }
  if (!narrow && input.statuses.some((s) => OFF_MARKET_STATUSES.includes(s))) {
    throw new BadRequest("Add a town or county to search sold or off-market listings.");
  }
  return input;
}

export interface ListingRef { column: "listing_key" | "listing_id"; value: string }

export function parseGet(body: Row): ListingRef {
  rejectUnknownKeys(body, GET_KEYS);
  return listingRef(body);
}

export function parseDocument(body: Row): ListingRef & { mediaKey: string } {
  rejectUnknownKeys(body, DOCUMENT_KEYS);
  if (!isValidMediaKey(body.mediaKey)) throw new BadRequest("mediaKey must be one that documents returned.");
  return { ...listingRef(body), mediaKey: body.mediaKey };
}

function listingRef(body: Row): ListingRef {
  const listingKey = id(body, "listingKey");
  const listingId = mlsNumber(body);
  if (!listingKey === !listingId) throw new BadRequest("Give listingKey or listingId, one of the two.");
  return listingKey ? { column: "listing_key", value: listingKey } : { column: "listing_id", value: listingId as string };
}

// ── Columns ──────────────────────────────────────────────────────
// raw_data is never selected whole: only single keys, under an alias.

const SUMMARY_COLUMNS = [
  "listing_key", "listing_id", "originating_system_name", "standard_status", "list_price", "close_price",
  "full_address", "street_number", "street_name", "street_suffix", "unit_number",
  "city", "state_or_province", "postal_code", "county_or_parish", "property_type", "property_sub_type",
  "bedrooms_total", "bathrooms_total_integer", "bathrooms_half", "living_area", "lot_size_acres", "year_built",
  "restrictions", "association_fee", "days_on_market", "list_agent_full_name", "list_office_name",
  "modification_timestamp", "internet_address_display_yn",
  "x_parcel:raw_data->ParcelNumber", "x_subdivision:raw_data->SubdivisionName",
];
const DETAIL_COLUMNS = [
  "latitude", "longitude", "public_remarks", "association_fee_frequency", "water_source", "sewer", "heating",
  "zoning", "view", "waterfront_features", "tax_annual_amount", "list_date", "close_date",
  "private_remarks", "showing_instructions", "showing_contact_name", "showing_contact_phone", "showing_contact_type",
  "lock_box_type", "lock_box_location", "lock_box_serial_number", "occupant_type",
  "list_agent_phone", "list_agent_email", "list_office_phone",
  "appliances", "association_name",
  "x_inclusions:raw_data->Inclusions",
  "x_exclusions:raw_data->Exclusions",
  "x_furnished:raw_data->Furnished",
  "x_gas:raw_data->Gas",
  "x_road_surface:raw_data->RoadSurfaceType",
  "x_road_upkeep:raw_data->RoadResponsibility",
  "x_road_upkeep_csar:raw_data->NAV27_Road_Maintenance",
  "x_restriction_note:raw_data->CAR_RestrictionsDescription",
  "x_restriction_note_csar:raw_data->NAV27_Restriction_Desc",
  // mls-sync leaves these columns empty for Canopy (and the closed backfill
  // leaves the remarks empty), so fall back to the MLS's own field.
  "x_private_remarks:raw_data->PrivateRemarks",
  "x_showing_instructions:raw_data->ShowingInstructions",
  "x_showing_name:raw_data->ShowingContactName",
  "x_showing_phone:raw_data->ShowingContactPhone",
  "x_showing_type:raw_data->ShowingContactType",
  "x_lock_box_type:raw_data->LockBoxType",
  "x_lock_box_location:raw_data->LockBoxLocation",
  "x_lock_box_serial:raw_data->LockBoxSerialNumber",
  "x_occupant_type:raw_data->OccupantType",
];
export const SUMMARY_SELECT = SUMMARY_COLUMNS.join(",");
export const DETAIL_SELECT = [...SUMMARY_COLUMNS, ...DETAIL_COLUMNS].join(",");

// ── Mapping ──────────────────────────────────────────────────────

function str(v: unknown): string {
  if (v === null || v === undefined || typeof v === "object" && !Array.isArray(v)) return "";
  if (Array.isArray(v)) return v.filter((x) => x !== null && x !== "").map(String).join(", ");
  return String(v).trim();
}
/** The first value that is not blank, else null. */
function first(...vals: unknown[]): string | null {
  for (const v of vals) if (str(v)) return str(v);
  return null;
}
function strings(v: unknown): string[] {
  const items = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [];
  return items.map(str).filter(Boolean);
}
/** The syncs store 0 where the MLS sent nothing, so 0 is "not given". */
function positive(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function mlsName(system: unknown): "CSAR" | "Canopy" | null {
  const s = str(system).toLowerCase();
  if (s === "csar" || s.includes("carolina smokies")) return "CSAR";
  if (s === "carolina" || s.includes("canopy")) return "Canopy";
  return null;
}

/** ParcelNumber as digits. A listing may hold several parcels in one field. */
export function parcelNumbers(v: unknown): string[] {
  const parts = (Array.isArray(v) ? v.map(str) : [str(v)]).flatMap((s) => s.split(/[,;&/|\n]|\band\b/i));
  return [...new Set(parts.map((p) => p.replace(/\D/g, "")).filter((p) => /[1-9]/.test(p)))];
}

function subdivision(v: unknown): string | null {
  const s = str(v);
  return !s || /^(none|no|n\/a|not in (a )?subdivision|no subdivision)$/i.test(s) ? null : s;
}

/** A saved copy in our own R2 bucket (as app.js R2_PUBLIC_BASE), never an MLS URL. */
const R2_PUBLIC_BASE = "https://pub-bfc65eba3b4f4bec8ca241aab44da702.r2.dev/";
export function ownPhoto(url: unknown): url is string {
  return typeof url === "string" && url.startsWith(R2_PUBLIC_BASE);
}

export function toSummary(r: Row, photo: string | null) {
  // Rule 7: the syncs already blank the address and coordinates of a seller
  // who opted out. A parcel number leads to the address, so it goes too.
  const masked = r.internet_address_display_yn === false;
  const place = (v: unknown) => (masked ? "" : str(v));
  const baths = positive(r.bathrooms_total_integer); // full and half together
  const half = Number(r.bathrooms_half) || 0;
  const countsAgree = baths !== null && half <= baths;
  return {
    listingKey: str(r.listing_key),
    listingId: str(r.listing_id),
    mls: mlsName(r.originating_system_name),
    status: str(r.standard_status),
    price: positive(r.list_price),
    closePrice: positive(r.close_price),
    address: place(r.full_address),
    streetNumber: place(r.street_number),
    streetName: place(r.street_name),
    streetSuffix: place(r.street_suffix),
    unit: place(r.unit_number),
    town: str(r.city),
    state: str(r.state_or_province),
    zip: str(r.postal_code),
    county: str(r.county_or_parish),
    type: str(r.property_type),
    subType: str(r.property_sub_type),
    beds: positive(r.bedrooms_total),
    bathsFull: countsAgree ? (baths as number) - half : null,
    bathsHalf: countsAgree ? half : null,
    sqft: positive(r.living_area),
    acres: positive(r.lot_size_acres),
    yearBuilt: positive(r.year_built),
    subdivision: subdivision(r.x_subdivision),
    parcelNumbers: masked ? [] : parcelNumbers(r.x_parcel),
    restrictionStatus: computeRestrictionStatus(r.restrictions as string[] | null, r.association_fee as number | null),
    daysOnMarket: typeof r.days_on_market === "number" ? r.days_on_market : null,
    photo,
    listAgent: first(r.list_agent_full_name),
    listOffice: first(r.list_office_name),
    updatedAt: first(r.modification_timestamp),
  };
}

export function toDetail(r: Row, photos: string[]) {
  const masked = r.internet_address_display_yn === false;
  const coordinate = (v: unknown) => (masked || !Number(v) ? null : Number(v));
  return {
    ...toSummary(r, photos[0] ?? null),
    lat: coordinate(r.latitude),
    lng: coordinate(r.longitude),
    remarks: first(r.public_remarks),
    inclusions: first(r.x_inclusions),
    exclusions: first(r.x_exclusions),
    appliances: strings(r.appliances),
    furnished: first(r.x_furnished),
    gas: strings(r.x_gas),
    restrictions: strings(r.restrictions),
    restrictionsNote: first(r.x_restriction_note, r.x_restriction_note_csar),
    hoaFee: positive(r.association_fee),
    hoaFrequency: first(r.association_fee_frequency),
    associationName: first(r.association_name),
    utilities: {
      water: strings(r.water_source),
      sewer: strings(r.sewer),
      heating: strings(r.heating),
      roadSurface: strings(r.x_road_surface),
      roadMaintenance: first(r.x_road_upkeep, r.x_road_upkeep_csar),
    },
    zoning: first(r.zoning),
    views: strings(r.view),
    waterfront: first(r.waterfront_features),
    taxAnnual: positive(r.tax_annual_amount),
    listDate: first(r.list_date),
    closeDate: first(r.close_date),
    photos,
    // Broker back office data: for the broker himself, never a client.
    office: {
      privateRemarks: first(r.private_remarks, r.x_private_remarks),
      showingInstructions: first(r.showing_instructions, r.x_showing_instructions),
      showingContactName: first(r.showing_contact_name, r.x_showing_name),
      showingContactPhone: first(r.showing_contact_phone, r.x_showing_phone),
      showingContactType: first(r.showing_contact_type, r.x_showing_type),
      lockBoxType: first(r.lock_box_type, r.x_lock_box_type),
      lockBoxLocation: first(r.lock_box_location, r.x_lock_box_location),
      lockBoxSerial: first(r.lock_box_serial_number, r.x_lock_box_serial),
      occupantType: first(r.occupant_type, r.x_occupant_type),
      listAgentPhone: first(r.list_agent_phone),
      listAgentEmail: first(r.list_agent_email),
      listOfficePhone: first(r.list_office_phone),
    },
  };
}
