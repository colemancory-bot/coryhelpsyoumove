// Request handling and queries for broker-mls. The database client is passed
// in, so test/broker-mls.test.mjs runs this under Node.
//
// QUERIES: production is a small database with an 8 s statement timeout, so
// a search runs in two steps.
//   1. Find the listing keys of one page (limit + 1 of them, for `more`).
//      * Shown statuses, no town or county: filters and sort use only columns
//        held by idx_mls_listings_bulk_winners (20261221000050), whose
//        predicate is the four gates below, so it is an index-only scan of
//        about 9k entries. Adding a filter or sort on any other column here
//        turns that into 9k heap reads.
//      * Town: a (status, city) index such as idx_mls_listings_city or
//        _frontend_query. County: idx_mls_listings_county.
//        Listing number: resolved to listing keys first. Only these may touch
//        raw_data or off-market rows (parseSearch enforces it).
//   2. Read those rows, and their cover photos, by listing_key.
// raw_data is read for rows that already passed the indexed filters, one JSON
// key at a time, and its values only leave the database for returned rows.

import { safeEqual } from "../_shared/cron-auth.ts";
import {
  BadRequest, DETAIL_SELECT, OFF_MARKET_STATUSES, ownPhoto, parcelNumbers, parseGet, parseSearch,
  type SearchInput, SHOWN_STATUSES, SUMMARY_SELECT, toDetail, toSummary,
} from "./helpers.ts";

type Row = Record<string, unknown>;
// deno-lint-ignore no-explicit-any
type Query = any; // supabase-js query builder
type Db = { from: (table: string) => Query };

const MIN_KEY_LENGTH = 32;
const PIN_CANDIDATES = 100;
const LEASES = ["Residential Lease", "Commercial Lease"];
const STATUS: Record<string, number> = {
  unauthorized: 401, not_configured: 503, bad_request: 400, not_found: 404,
  method_not_allowed: 405, timeout: 504, failed: 500,
};

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
const fail = (error: string, message: string) => reply(STATUS[error], { error, message });

class DbError extends Error {
  code: string;
  constructor(code: string) {
    super("query failed");
    this.code = code;
  }
}
async function rows(query: Query): Promise<Row[]> {
  const { data, error } = await query;
  if (error) throw new DbError(String(error.code || ""));
  return data || [];
}

// The public site's display gates, kept for the broker too: a listing whose
// seller opted out of internet display, or that is not licensed for IDX, is
// left out. Leases always are. The service role skips RLS, so they are
// repeated here. eq/neq match the partial index predicates.
function gated(query: Query): Query {
  return query
    .eq("mlg_can_view", true)
    .neq("property_type", LEASES[0])
    .neq("property_type", LEASES[1])
    .not("internet_entire_listing_display_yn", "is", false)
    .or("mlg_can_use.is.null,mlg_can_use.cs.{IDX}");
}

/** Listing keys for an MLS number. The number of a twin that lost the
 *  cross-MLS election leads to the winner, the row a search shows. */
async function keysForListingId(db: Db, listingId: string): Promise<string[]> {
  const found = await rows(
    gated(db.from("mls_listings").select("listing_key,is_winner,standard_status,address_group_key"))
      .eq("listing_id", listingId).limit(5),
  );
  const keys: string[] = [];
  for (const r of found) {
    let key = r.listing_key as string;
    if (!r.is_winner && r.address_group_key && SHOWN_STATUSES.includes(r.standard_status as string)) {
      const [winner] = await rows(
        gated(db.from("mls_listings").select("listing_key"))
          .eq("address_group_key", r.address_group_key).eq("is_winner", true).limit(1),
      );
      if (winner) key = winner.listing_key as string;
    }
    keys.push(key);
  }
  return keys;
}

const any = (column: string, patterns: string[]) => patterns.map((p) => `${column}.ilike.${p}`).join(",");

function filtered(query: Query, f: SearchInput, keys: string[] | null): Query {
  let q = gated(query).in("standard_status", f.statuses);
  const offMarket = f.statuses.filter((s) => OFF_MARKET_STATUSES.includes(s));
  if (!offMarket.length) q = q.eq("is_winner", true);
  // An older sale loses its group to a current listing, so only shown rows
  // must be winners.
  else if (offMarket.length < f.statuses.length) q = q.or(`is_winner.is.true,standard_status.in.(${offMarket.join(",")})`);

  if (keys) q = q.in("listing_key", keys);
  if (f.town.length) q = q.in("city", f.town);
  if (f.county.length) q = q.in("county_or_parish", f.county);

  // Same split as siteType() in _shared/listing-type.ts.
  if (f.type === "land") q = q.eq("property_type", "Land");
  else if (f.type === "commercial") q = q.eq("property_type", "Commercial Sale");
  else if (f.type) {
    q = q.neq("property_type", "Land").neq("property_type", "Commercial Sale");
    if (f.type === "multifamily") q = q.or('property_type.eq."Residential Income",property_sub_type.ilike."*multi family*"');
    else q = q.neq("property_type", "Residential Income").or('property_sub_type.is.null,property_sub_type.not.ilike."*multi family*"');
  }

  if (f.minPrice !== null) q = q.gte("list_price", f.minPrice);
  if (f.maxPrice !== null) q = q.lte("list_price", f.maxPrice);
  if (f.minAcres !== null) q = q.gte("lot_size_acres", f.minAcres);
  if (f.maxAcres !== null) q = q.lte("lot_size_acres", f.maxAcres);
  if (f.minBeds !== null) q = q.gte("bedrooms_total", f.minBeds);
  if (f.minBaths !== null) q = q.gte("bathrooms_total_integer", f.minBaths);
  if (f.minSqft !== null) q = q.gte("living_area", f.minSqft);

  // full_address holds the street name and is in the covering index;
  // street_name is not.
  if (f.road.length) q = q.or(any("full_address", f.road));
  const narrow = !!(keys || f.town.length || f.county.length);
  for (const w of f.words) {
    const columns = ["full_address", "city", "listing_id", ...(narrow ? ["raw_data->>SubdivisionName"] : [])];
    q = q.or(columns.map((c) => any(c, [`*${w}*`])).join(","));
  }
  if (f.subdivision.length) q = q.or(any("raw_data->>SubdivisionName", f.subdivision));
  if (f.pins.length) {
    // Feeds punctuate parcel numbers differently, so match the digits in
    // order here and compare them exactly in search().
    q = q.not("internet_address_display_yn", "is", false)
      .or(any("raw_data->>ParcelNumber", f.pins.map((p) => `*${p.split("").join("*")}*`)));
  }
  return q;
}

const SORT: Record<string, [string, boolean]> = {
  newest: ["list_date", false],
  price_low: ["list_price", true],
  price_high: ["list_price", false],
  acres_high: ["lot_size_acres", false],
};

async function search(db: Db, body: Row): Promise<Response> {
  const f = parseSearch(body);
  const keys = f.listingId ? await keysForListingId(db, f.listingId) : null;
  if (keys && !keys.length) return reply(200, { listings: [], more: false });

  const [column, ascending] = SORT[f.sort];
  const byPin = f.pins.length > 0;
  const page = filtered(
    db.from("mls_listings").select(byPin ? "listing_key,x_parcel:raw_data->ParcelNumber" : "listing_key"),
    f, keys,
  ).order(column, { ascending, nullsFirst: false }).order("listing_key", { ascending: true });
  let found: Row[];
  if (byPin) {
    const matches = (await rows(page.limit(PIN_CANDIDATES)))
      .filter((r) => parcelNumbers(r.x_parcel).some((p) => f.pins.includes(p)));
    found = matches.slice(f.offset, f.offset + f.limit + 1);
  } else {
    found = await rows(page.range(f.offset, f.offset + f.limit)); // inclusive: limit + 1 rows
  }
  const more = found.length > f.limit;
  const pageKeys = found.slice(0, f.limit).map((r) => r.listing_key as string);
  if (!pageKeys.length) return reply(200, { listings: [], more: false });

  const [listings, media] = await Promise.all([
    rows(gated(db.from("mls_listings").select(SUMMARY_SELECT)).in("listing_key", pageKeys).limit(f.limit)),
    rows(
      db.from("mls_media").select("listing_key,local_url").in("listing_key", pageKeys)
        .in('"order"', [0, 1]).neq("local_url", "").order("order", { ascending: true }).limit(f.limit * 2),
    ),
  ]);
  const covers = new Map<unknown, string>();
  for (const m of media) if (ownPhoto(m.local_url) && !covers.has(m.listing_key)) covers.set(m.listing_key, m.local_url);
  const byKey = new Map(listings.map((r) => [r.listing_key, r]));
  return reply(200, {
    listings: pageKeys.flatMap((k) => {
      const r = byKey.get(k);
      return r ? [toSummary(r, covers.get(k) ?? null)] : [];
    }),
    more,
  });
}

async function get(db: Db, body: Row): Promise<Response> {
  const { column, value } = parseGet(body);
  // Two MLSs could use one listing number; the winner comes first.
  const [row] = await rows(
    gated(db.from("mls_listings").select(DETAIL_SELECT))
      .eq(column, value).order("is_winner", { ascending: false }).limit(1),
  );
  if (!row) return fail("not_found", "No such listing.");
  const media = await rows(
    db.from("mls_media").select("local_url").eq("listing_key", row.listing_key)
      .neq("local_url", "").order("order", { ascending: true }).limit(25),
  );
  return reply(200, { listing: toDetail(row, media.map((m) => m.local_url).filter(ownPhoto)) });
}

export function createHandler({ key, db }: { key: string; db: Db }) {
  const secret = key.trim();
  return async function handle(req: Request): Promise<Response> {
    if (req.method !== "POST") return fail("method_not_allowed", "Only POST is allowed.");
    if (secret.length < MIN_KEY_LENGTH) return fail("not_configured", "This service is not set up.");
    if (!safeEqual(req.headers.get("x-broker-key") || "", secret)) return fail("unauthorized", "Not allowed.");
    try {
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new BadRequest("The body must be a JSON object.");
      if (body.action === "search") return await search(db, body);
      if (body.action === "get") return await get(db, body);
      throw new BadRequest('action must be "search" or "get".');
    } catch (e) {
      if (e instanceof BadRequest) return fail("bad_request", e.message);
      const code = e instanceof DbError ? e.code : "";
      // The code only: a database message can quote the search or the row.
      console.error("[broker-mls] failed, code:", code || "none");
      // 57014: statement timeout. PGRST003: no free database connection.
      if (code === "57014" || code === "PGRST003") return fail("timeout", "The search took too long. Narrow it and try again.");
      return fail("failed", "Something went wrong.");
    }
  };
}
