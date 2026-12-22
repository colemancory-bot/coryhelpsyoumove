// Navica CSAR (Carolina Smokies) MLS Sync Edge Function
// Replicates Property, Member, Office, OpenHouse from Navica RESO Web API
// Data source: Carolina Smokies Association of Realtors (CSAR)
//
// Deploy: supabase functions deploy navica-sync --no-verify-jwt
// Invoke: POST /functions/v1/navica-sync { "action": "sync" | "initial-import", "resource": "Property" }
//         POST { "action": "backfill-media", "limit": 40, "maxPhotos": 2 } copies CSAR photos to R2
//         (no Navica API calls; see backfillMedia below).
// Auth:   header x-cron-secret (Vault cron_secret) or Authorization: Bearer <service role key>,
//         else 401. See ../_shared/cron-auth.ts.
// Schedule: pg_cron (navica-sync-* and navica-backfill-media-* jobs)
//
// Env vars required:
//   NAVICA_SERVER_TOKEN  — Server Token from Navica API Access page
//   NAVICA_DATASET_ID    — Dataset ID (default: nav27 for Carolina Smokies AOR)
//   SUPABASE_URL         — Supabase project URL
//   SUPABASE_SERVICE_ROLE_KEY — Supabase service role key
//   R2_WORKER_URL, R2_WORKER_SECRET, R2_PUBLIC_URL — Cloudflare R2 via Worker proxy

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { computeAddressGroupKey, computeQualityScore } from "../_shared/dedup.ts";
import { deriveRestrictions } from "../_shared/restrictions.ts";
import { createCronAuthGuard, loadCronSecretFromVault } from "../_shared/cron-auth.ts";
import { navicaListDate, navicaLivingArea } from "../_shared/navica-idx.ts";
import {
  buildPhotoObjectKey,
  carryOverLocalUrls,
  isSafeListingId,
  MAX_PHOTO_BYTES,
  type MediaRow,
  parseBackfillOptions,
  resolveImageType,
  runPool,
  selectBackfillCandidates,
} from "./helpers.ts";

// ── Configuration ──────────────────────────────────────────────
const NAVICA_DATASET_ID = Deno.env.get("NAVICA_DATASET_ID") || "nav27";
const NAVICA_API_BASE = `https://navapi.navicamls.net/api/v2/OData/${NAVICA_DATASET_ID}`;
const NAVICA_SERVER_TOKEN = Deno.env.get("NAVICA_SERVER_TOKEN") || "";

const R2_WORKER_URL = Deno.env.get("R2_WORKER_URL") || "";
const R2_WORKER_SECRET = Deno.env.get("R2_WORKER_SECRET") || "";
const R2_PUBLIC_URL = Deno.env.get("R2_PUBLIC_URL") || "";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

// Only pg_cron (x-cron-secret) or the service-role key may run this function.
// See ../_shared/cron-auth.ts for why.
const requireCronAuth = createCronAuthGuard({
  serviceRoleKey: SUPABASE_SERVICE_KEY,
  loadSecret: () => loadCronSecretFromVault(createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)),
});

// Fallback originating_system_name for a record that has none. Records carry
// OriginatingSystemName = "Carolina Smokies AOR", and that is what
// mls_listings stores; no row says "CSAR" (measured 2026-12-21).
const ORIGINATING_SYSTEM = "CSAR";
// The stored originating_system_name of CSAR listings, for queries.
const CSAR_SOURCE_NAME = "Carolina Smokies AOR";

// Sync state rows use this prefix to coexist with MLS Grid rows
const SYNC_PREFIX = "Navica_";

// Rate limiting: Navica RESO Web API — stay safely under limits
const REQUEST_DELAY_MS = 600;

// Max records per page (Navica may enforce its own limit)
const PAGE_SIZE = 200;

// Default max records per invocation (Supabase Edge Functions have time limits)
// For initial import, run multiple invocations; each picks up where the last left off
const DEFAULT_MAX_RECORDS = 500;

// ── R2 Worker Proxy ──────────────────────────────────────────
// All three are needed: without R2_PUBLIC_URL a stored local_url would not be
// a URL the site can show.
function r2Configured(): boolean {
  return !!(R2_WORKER_URL && R2_WORKER_SECRET && R2_PUBLIC_URL);
}

const PHOTO_FETCH_TIMEOUT_MS = 20_000;
const R2_PUT_TIMEOUT_MS = 20_000;

// ── Helpers ────────────────────────────────────────────────────
function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

// Normalize timestamp to ISO 8601 with Z suffix (not +00:00) for OData filter compatibility
function normalizeTimestamp(ts: string): string {
  if (!ts) return ts;
  // PostgreSQL returns +00:00 but OData filter needs Z suffix
  return ts.replace(/\+00:00$/, "Z").replace(/\+00$/, "Z");
}

// Append access_token to a URL (handles existing query params)
function withToken(url: string): string {
  // If URL already has access_token (e.g. from @odata.nextLink), skip
  if (url.includes("access_token=")) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}access_token=${NAVICA_SERVER_TOKEN}`;
}

async function navicaFetch(url: string): Promise<any> {
  const authedUrl = withToken(url);
  const resp = await fetch(authedUrl, {
    headers: {
      "Accept-Encoding": "gzip,deflate",
      Accept: "application/json",
    },
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Navica API ${resp.status}: ${text}`);
  }
  return resp.json();
}

// Copy one CSAR photo (a public Navica CDN URL, no auth) to R2 through the
// Worker proxy. Returns the public R2 URL, or "" on any failure. The body is
// buffered so the PUT carries a Content-Length and the bytes can be checked
// before upload. Only backfillMedia calls this, never the sync loop.
async function copyPhotoToR2(
  mediaUrl: string,
  listingId: string,
  mediaKey: string,
  order: unknown,
): Promise<string> {
  if (!r2Configured()) return "";
  try {
    const resp = await fetch(mediaUrl, { signal: AbortSignal.timeout(PHOTO_FETCH_TIMEOUT_MS) });
    if (!resp.ok) {
      await resp.body?.cancel();
      console.warn(`[CSAR media] ${listingId}/${mediaKey}: download ${resp.status}`);
      return "";
    }
    const declared = Number(resp.headers.get("content-length") || 0);
    if (declared > MAX_PHOTO_BYTES) {
      await resp.body?.cancel();
      console.warn(`[CSAR media] ${listingId}/${mediaKey}: ${declared} bytes, over the cap`);
      return "";
    }
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_PHOTO_BYTES) {
      console.warn(`[CSAR media] ${listingId}/${mediaKey}: bad size ${bytes.length}`);
      return "";
    }
    const type = resolveImageType(resp.headers.get("content-type"), bytes.subarray(0, 16));
    if (!type) {
      console.warn(`[CSAR media] ${listingId}/${mediaKey}: not an image (${resp.headers.get("content-type")})`);
      return "";
    }
    const key = buildPhotoObjectKey(listingId, mediaKey, order, type.ext);
    if (!key) return "";
    const put = await fetch(`${R2_WORKER_URL.replace(/\/+$/, "")}/${key}`, {
      method: "PUT",
      headers: {
        "Authorization": `Bearer ${R2_WORKER_SECRET}`,
        "Content-Type": type.contentType,
      },
      body: bytes,
      signal: AbortSignal.timeout(R2_PUT_TIMEOUT_MS),
    });
    await put.body?.cancel();
    if (!put.ok) {
      console.warn(`[R2] Upload failed for ${key}: ${put.status}`);
      return "";
    }
    return `${R2_PUBLIC_URL.replace(/\/+$/, "")}/${key}`;
  } catch (err) {
    console.warn(`[CSAR media] ${listingId}/${mediaKey}: ${String(err)}`);
    return "";
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });
}

// ── CSAR photo copy (action "backfill-media") ─────────────────
// The sync loop stores mls_media rows with local_url='' and never downloads
// (no synchronous external calls in the per-record loop). This copies the
// missing photos of public CSAR winners to R2 (priority: newest listings
// first; fill: shuffled):
//   1. queue: public.mls_media_backfill_queue(CSAR_SOURCE_NAME, p_limit, p_priority)
//   2. per listing: read its mls_media rows, pick the candidates
//      (priority = only the first maxPhotos rows by order; fill = all)
//   3. per photo: download media_url, upload to R2, then set local_url only
//      if the row is still the one we read (a sync may have replaced it).
// Photos run through a pool of `concurrency`; no new photo starts after
// budgetMs. Counters only, no COUNT queries (the database is IO-bound).
async function backfillMedia(supabase: any, body: unknown): Promise<Response> {
  const t0 = Date.now();
  const opts = parseBackfillOptions(body);
  const out = {
    ok: true, action: "backfill-media", source: "CSAR", mode: opts.mode,
    listings: 0, uploaded: 0, failed: 0, skipped: 0, deferred: 0, ms: 0,
  };
  const finish = (status = 200, extra: Record<string, unknown> = {}) => {
    out.ms = Date.now() - t0;
    return jsonResponse({ ...out, ...extra }, status);
  };
  if (!r2Configured()) {
    out.ok = false;
    return finish(500, { error: "R2_WORKER_URL, R2_WORKER_SECRET and R2_PUBLIC_URL are required" });
  }
  const overBudget = () => Date.now() - t0 > opts.budgetMs;

  const { data: queue, error: queueErr } = await supabase.rpc("mls_media_backfill_queue", {
    p_source: CSAR_SOURCE_NAME,
    p_limit: opts.limit,
    p_priority: opts.maxPhotos,
  });
  if (queueErr) {
    out.ok = false;
    return finish(500, { error: `queue: ${queueErr.message}` });
  }
  const listings = ((queue || []) as Array<{ listing_key?: string; listing_id?: string }>)
    .filter((l) => l && typeof l.listing_key === "string" && l.listing_key);
  out.listings = listings.length;

  type Job = { listingKey: string; listingId: string; row: MediaRow };
  const perListing: Job[][] = listings.map(() => []);

  await runPool(listings, opts.concurrency, async (l, i) => {
    const listingKey = l.listing_key as string;
    const listingId = l.listing_id;
    if (!isSafeListingId(listingId)) {
      console.warn(`[CSAR media] ${listingKey}: unusable listing_id ${JSON.stringify(listingId)}`);
      return;
    }
    const { data: rows, error } = await supabase
      .from("mls_media")
      .select("media_key, media_url, local_url, order, modification_timestamp")
      .eq("listing_key", listingKey)
      .order("order", { ascending: true });
    if (error) {
      console.warn(`[CSAR media] ${listingKey}: media read failed: ${error.message}`);
      return;
    }
    const sel = selectBackfillCandidates((rows || []) as MediaRow[], opts.maxPhotos);
    out.skipped += sel.skipped.length;
    out.deferred += sel.deferred;
    perListing[i] = sel.candidates.map((row) => ({ listingKey, listingId, row }));
  }, overBudget);

  const jobs = perListing.flat();
  const { notStarted } = await runPool(jobs, opts.concurrency, async (job) => {
    const mediaKey = job.row.media_key as string;
    const mediaUrl = job.row.media_url as string;
    const localUrl = await copyPhotoToR2(mediaUrl, job.listingId, mediaKey, job.row.order);
    if (!localUrl) {
      out.failed++;
      return;
    }
    let q = supabase
      .from("mls_media")
      .update({ local_url: localUrl })
      .eq("listing_key", job.listingKey)
      .eq("media_key", mediaKey)
      .eq("media_url", mediaUrl);
    q = job.row.local_url === null ? q.is("local_url", null) : q.eq("local_url", "");
    const { data: updated, error } = await q.select("media_key");
    if (error) {
      out.failed++;
      console.warn(`[CSAR media] ${job.listingKey}/${mediaKey}: local_url update failed: ${error.message}`);
      return;
    }
    // No row matched: the sync replaced this row meanwhile. The next run
    // picks up the new row; the object is overwritten in place.
    if (!updated || updated.length === 0) {
      out.skipped++;
      return;
    }
    out.uploaded++;
  }, overBudget);
  out.deferred += notStarted;

  console.log(
    `[CSAR media] ${opts.mode}: ${out.listings} listings, ${out.uploaded} uploaded, ${out.failed} failed, ` +
    `${out.skipped} skipped, ${out.deferred} deferred in ${Date.now() - t0}ms`,
  );
  return finish();
}

// Determine if listing is IDX-approved (public display) from FeedTypes.
// Navica includes FeedType/FeedTypes on each record to distinguish
// IDX (public display) from BBO (broker back office only).
function isIdxApproved(record: any): boolean {
  const feedTypes = record.FeedTypes || record.FeedType || "";
  if (Array.isArray(feedTypes)) {
    return feedTypes.some((ft: string) =>
      ft.toUpperCase().includes("IDX")
    );
  }
  if (typeof feedTypes === "string" && feedTypes.length > 0) {
    return feedTypes.toUpperCase().includes("IDX");
  }
  // If no FeedType info available, default to true (display as IDX)
  return true;
}

// Get raw feed type string for storage in feed_type column
function getFeedType(record: any): string {
  const feedTypes = record.FeedTypes || record.FeedType || "";
  if (Array.isArray(feedTypes)) return feedTypes.join(",");
  return String(feedTypes || "IDX");
}

// Flatten a RESO field that may be string, array, or null → string for text columns
function toText(val: any): string {
  if (val === null || val === undefined) return "";
  if (Array.isArray(val)) return val.filter(Boolean).join(", ");
  return String(val);
}

// ── Property Sync ──────────────────────────────────────────────
async function syncProperties(
  supabase: any,
  isInitial: boolean,
  lastTimestamp: string | null,
  maxRecords: number = DEFAULT_MAX_RECORDS,
  extraFilter: string = ""
) {
  let url: string;
  // Build $filter clause
  const filters: string[] = [];
  // Always exclude rental listings
  filters.push("PropertyType ne 'Residential Lease'");
  if (!isInitial && lastTimestamp) {
    filters.push(`APIModificationTimestamp gt ${normalizeTimestamp(lastTimestamp)}`);
  }
  if (extraFilter) filters.push(extraFilter);
  const filterClause = filters.length > 0 ? `$filter=${filters.join(" and ")}&` : "";
  url = `${NAVICA_API_BASE}/Property?${filterClause}$top=${PAGE_SIZE}&$orderby=APIModificationTimestamp asc`;

  let totalSynced = 0;
  let greatestTimestamp = lastTimestamp || "";

  while (url && totalSynced < maxRecords) {
    const data = await navicaFetch(url);
    const records = data.value || [];

    console.log(
      `[NavicaSync] Property page: ${records.length} records`
    );

    for (const record of records) {
      if (totalSynced >= maxRecords) break;
      const listingKey = record.ListingKey || "";
      const listingId = record.ListingId || record.ListingKey || "";
      // Use APIModificationTimestamp (Navica-recommended) with fallback to ModificationTimestamp
      const modTs = record.APIModificationTimestamp || record.ModificationTimestamp || "";
      const stdStatus = record.StandardStatus || "Active";

      if (modTs > greatestTimestamp) greatestTimestamp = modTs;

      // Handle deleted listings — remove from our database
      // Expired/Withdrawn are RETAINED for CMA back-office use (agent-only valuation tool)
      if (stdStatus === "Deleted") {
        await supabase
          .from("mls_listings")
          .delete()
          .eq("listing_key", listingKey);
        await supabase
          .from("mls_media")
          .delete()
          .eq("listing_key", listingKey);
        totalSynced++;
        continue;
      }

      const idxApproved = isIdxApproved(record);
      const feedType = getFeedType(record);
      // Canopy MLS Compliance — same gates as Canopy / MLS Grid sync.
      //   Rule 8 — seller can suppress entire-listing internet display
      //   Rule 7 — seller can suppress public address display separately
      const sellerAllowsInternetDisplay = record.InternetEntireListingDisplayYN !== false;
      const sellerAllowsAddressDisplay = record.InternetAddressDisplayYN !== false;

      // Map RESO Data Dictionary fields → our mls_listings schema
      const listing: Record<string, any> = {
        listing_id: listingId,
        listing_key: listingKey,
        originating_system_name:
          record.OriginatingSystemName || ORIGINATING_SYSTEM,
        modification_timestamp: modTs,
        standard_status: stdStatus,
        // Rule 8: suppress from public display when seller opts out, even if
        // FeedTypes still advertises IDX.
        mlg_can_view: idxApproved && sellerAllowsInternetDisplay,
        internet_entire_listing_display_yn: sellerAllowsInternetDisplay,
        internet_address_display_yn: sellerAllowsAddressDisplay,
        feed_type: feedType,

        // Pricing
        list_price: record.ListPrice || null,
        close_price: record.ClosePrice || null,
        original_list_price: record.OriginalListPrice || null,

        // Address — Rule 7: mask when seller opted out of address display
        street_number: sellerAllowsAddressDisplay ? (record.StreetNumber || "") : "",
        street_name: sellerAllowsAddressDisplay ? (record.StreetName || "") : "",
        street_suffix: sellerAllowsAddressDisplay ? (record.StreetSuffix || "") : "",
        unit_number: sellerAllowsAddressDisplay ? (record.UnitNumber || "") : "",
        city: record.City || "",
        state_or_province: record.StateOrProvince || "NC",
        postal_code: record.PostalCode || "",
        county_or_parish: record.CountyOrParish || "",

        // Property details
        property_type: record.PropertyType || "",
        property_sub_type: record.PropertySubType || "",
        bedrooms_total: record.BedroomsTotal || 0,
        bathrooms_total_integer: record.BathroomsTotalInteger || 0,
        bathrooms_half: record.BathroomsHalf || 0,
        // IDX fields only (CSAR's IDX feed has no NAV27_Htd_SqFt or
        // AboveGradeFinishedArea): see _shared/navica-idx.ts
        living_area: navicaLivingArea(record),
        living_area_range: record.LivingAreaRange || record.NAV27_SqFt_Rng || "",
        living_area_units: record.LivingAreaUnits || "Square Feet",
        lot_size_acres: record.LotSizeAcres || (record.LotSizeUnits === "Acres" && record.LotSizeArea ? record.LotSizeArea : null) || (record.LotSizeSquareFeet ? record.LotSizeSquareFeet / 43560 : null),
        lot_size_square_feet: record.LotSizeSquareFeet || (record.LotSizeUnits === "Acres" && record.LotSizeArea ? record.LotSizeArea * 43560 : null),
        year_built: record.YearBuilt || null,
        stories: record.Stories || null,
        garage_spaces: record.GarageSpaces || 0,
        parking_total: record.ParkingTotal || 0,

        // Remarks
        public_remarks: record.PublicRemarks || "",
        private_remarks: record.PrivateRemarks || "",
        showing_instructions: toText(record.ShowingInstructions),
        directions: record.Directions || "",

        // Listing agent
        list_agent_key: record.ListAgentKey || "",
        list_agent_full_name: record.ListAgentFullName || "",
        list_agent_email: record.ListAgentEmail || "",
        list_agent_phone:
          record.ListAgentDirectPhone ||
          record.ListAgentOfficePhone ||
          "",
        list_office_key: record.ListOfficeKey || "",
        list_office_name: record.ListOfficeName || "",
        list_office_phone: record.ListOfficePhone || "",
        attribution_contact: record.AttributionContact || "",

        // Buyer agent
        buyer_agent_key: record.BuyerAgentKey || "",
        buyer_agent_full_name: record.BuyerAgentFullName || "",
        buyer_office_key: record.BuyerOfficeKey || "",
        buyer_office_name: record.BuyerOfficeName || "",

        // Dates. list_date is public, and ListingContractDate is not in
        // CSAR's IDX feed, so list_date is the MLS entry date instead.
        list_date: navicaListDate(record),
        close_date: record.CloseDate || null,
        expiration_date: record.ExpirationDate || null,
        days_on_market: record.DaysOnMarket || 0,
        cumulative_days_on_market: record.CumulativeDaysOnMarket || 0,

        // Location (masked when seller opted out of address display)
        latitude: sellerAllowsAddressDisplay ? (record.Latitude || null) : null,
        longitude: sellerAllowsAddressDisplay ? (record.Longitude || null) : null,

        // HOA / Association
        association_fee: record.AssociationFee || null,
        association_fee_frequency: record.AssociationFeeFrequency || "",
        association_name: record.AssociationName || "",

        // Taxes
        tax_annual_amount: record.TaxAnnualAmount || null,
        tax_year: record.TaxYear || null,

        // Features (arrays)
        heating: record.Heating || [],
        cooling: record.Cooling || [],
        interior_features: record.InteriorFeatures || [],
        exterior_features: record.ExteriorFeatures || [],
        appliances: record.Appliances || [],
        waterfront_features: record.WaterfrontFeatures || [],
        view: record.View || [],
        roof: record.Roof || [],
        flooring: record.Flooring || [],
        foundation_details: record.FoundationDetails || [],
        construction_materials: record.ConstructionMaterials || [],

        // Utilities
        water_source: record.WaterSource || [],
        sewer: record.Sewer || [],
        electric: record.Electric || [],
        internet_whole_listing: record.InternetWholeListing || [],

        // Zoning
        zoning: record.Zoning || "",
        restrictions: deriveRestrictions(record),

        // BBO: Lock box (Navica sends arrays for some of these)
        lock_box_type: toText(record.LockBoxType),
        lock_box_serial_number: toText(record.LockBoxSerialNumber),
        lock_box_location: toText(record.LockBoxLocation),

        // BBO: Showing contact
        showing_contact_name: toText(record.ShowingContactName),
        showing_contact_phone: toText(record.ShowingContactPhone),
        showing_contact_type: toText(record.ShowingContactType),

        // BBO: Commission / compensation
        buyer_agency_compensation: toText(record.BuyerAgencyCompensation),
        sub_agency_compensation: toText(record.SubAgencyCompensation),
        transaction_broker_compensation: toText(record.TransactionBrokerCompensation),

        // BBO: Occupant info
        occupant_name: toText(record.OccupantName),
        occupant_phone: toText(record.OccupantPhone),
        occupant_type: toText(record.OccupantType),

        // BBO: Listing terms
        listing_agreement: toText(record.ListingAgreement),
        special_listing_conditions: toText(record.SpecialListingConditions),

        // Virtual tour / video
        virtual_tour_url: record.VirtualTourURLUnbranded || record.VirtualTourURLBranded || "",
        video_url: record.VideoURL || "",

        // Seller concessions
        concessions_amount: record.ConcessionsAmount || null,
        concessions_comments: record.ConcessionsComments || "",

        // Raw JSON (complete record for unmapped fields)
        raw_data: record,

        updated_at: new Date().toISOString(),
      };

      // ── Dedup fields ────────────────────────────────────────
      // Cross-MLS winner selection: compute group key + quality score +
      // media count so the mls_listings trigger can pick exactly one winner
      // per physical address. Backfill-media and client app.js both read
      // `is_winner` to avoid wasting R2 storage on loser rows.
      // The key is built from the row as stored (address already masked
      // under Rule 7): it is publicly readable, and the SQL copy in the
      // migrations re-seeds from these same columns.
      const mediaCountForScore = Array.isArray(record.Media) ? record.Media.length : 0;
      listing.address_group_key = computeAddressGroupKey(listing);
      listing.media_count = mediaCountForScore;
      listing.quality_score = computeQualityScore({
        mediaCount: mediaCountForScore,
        livingArea: listing.living_area,
        latitude: listing.latitude,
        longitude: listing.longitude,
        publicRemarks: listing.public_remarks,
        yearBuilt: listing.year_built,
        lotSizeAcres: listing.lot_size_acres,
      });

      // ── Price History Tracking ──────────────────────────────
      // Read existing record BEFORE upsert to detect changes
      const currentPrice = record.ListPrice || null;
      const currentStatus = stdStatus;

      const { data: existing } = await supabase
        .from("mls_listings")
        .select("list_price, standard_status, full_address, city")
        .eq("listing_key", listingKey)
        .single();

      if (!existing) {
        // New listing — record LISTED event
        if (currentPrice) {
          await supabase.from("price_history").insert({
            listing_key: listingKey,
            price: currentPrice,
            event_type: "LISTED",
            source: "CSAR",
            previous_price: null,
          });
        }
      } else {
        const prevPrice = existing.list_price;
        const prevStatus = existing.standard_status;

        // Detect price change
        if (prevPrice && currentPrice && currentPrice !== prevPrice) {
          await supabase.from("price_history").insert({
            listing_key: listingKey,
            price: currentPrice,
            event_type: "PRICE_CHANGE",
            source: "CSAR",
            previous_price: prevPrice,
          });

          // ── Price Drop → Notify favoriting users via FUB ──
          if (currentPrice < prevPrice) {
            try {
              const propKey = ((existing.full_address || "") + "|" + (existing.city || "")).toLowerCase();
              const { data: favUsers } = await supabase
                .from("favorites")
                .select("user_id")
                .eq("property_key", propKey);

              if (favUsers && favUsers.length > 0) {
                const address = existing.full_address || `${record.StreetNumber || ""} ${record.StreetName || ""} ${record.StreetSuffix || ""}`.trim();
                const userIds = favUsers.map((f: { user_id: string }) => f.user_id);
                const { data: profiles } = await supabase
                  .from("profiles")
                  .select("id, email, first_name")
                  .in("id", userIds);

                const fmt = (n: number) => n.toLocaleString("en-US");
                for (const profile of (profiles || [])) {
                  // In-app notification
                  await supabase.from("alert_notifications").insert({
                    user_id: profile.id,
                    alert_type: "price_drop",
                    property_key: propKey,
                    title: "Price Drop: " + address,
                    message: "Price reduced from $" + fmt(prevPrice) + " to $" + fmt(currentPrice),
                  });
                  // Push to FUB
                  const fubUrl = Deno.env.get("SUPABASE_URL") + "/functions/v1/fub-push";
                  const fubKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
                  await fetch(fubUrl, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + fubKey },
                    body: JSON.stringify({
                      email: profile.email,
                      first_name: profile.first_name || "",
                      source: "price_drop",
                      message: "Price drop on favorited property: " + address +
                        " — $" + fmt(prevPrice) + " → $" + fmt(currentPrice),
                    }),
                  }).catch((err: unknown) => console.warn("[Price Drop FUB] Push failed:", err));
                }
                console.log(`[Navica Sync] Price drop alerts sent for ${address} to ${(profiles || []).length} users`);
              }
            } catch (err) {
              console.warn("[Navica Sync] Price drop notification error:", err);
            }
          }
        }

        // Detect status transitions
        if (prevStatus !== currentStatus) {
          if (
            currentStatus === "Pending" ||
            currentStatus === "Active Under Contract"
          ) {
            await supabase.from("price_history").insert({
              listing_key: listingKey,
              price: currentPrice,
              event_type: "PENDING",
              source: "CSAR",
              previous_price: prevPrice,
            });
          } else if (currentStatus === "Closed") {
            await supabase.from("price_history").insert({
              listing_key: listingKey,
              price: record.ClosePrice || currentPrice,
              event_type: "SOLD",
              source: "CSAR",
              previous_price: prevPrice,
            });
          } else if (
            prevStatus === "Pending" &&
            currentStatus === "Active"
          ) {
            await supabase.from("price_history").insert({
              listing_key: listingKey,
              price: currentPrice,
              event_type: "BACK_ON_MARKET",
              source: "CSAR",
              previous_price: prevPrice,
            });
          } else if (currentStatus === "Expired") {
            await supabase.from("price_history").insert({
              listing_key: listingKey,
              price: currentPrice,
              event_type: "EXPIRED",
              source: "CSAR",
              previous_price: prevPrice,
            });
          } else if (currentStatus === "Withdrawn") {
            await supabase.from("price_history").insert({
              listing_key: listingKey,
              price: currentPrice,
              event_type: "WITHDRAWN",
              source: "CSAR",
              previous_price: prevPrice,
            });
          }
        }
      }

      // Upsert the listing
      await supabase
        .from("mls_listings")
        .upsert(listing, { onConflict: "listing_key" });

      // ── Media Handling ─────────────────────────────────────
      // Media comes expanded from the Property query ($expand=Media)
      const media = record.Media || [];
      if (media.length > 0) {
        // Keep R2 copies across the delete + re-insert: read the rows that
        // have one first (a DB read only), then carry local_url over to each
        // new row with the same media_key and media_url. No download or R2
        // call here: the sync loop must not wait on external I/O (it once
        // pushed records to ~3.8s each and stalled the cursor). Photos
        // without a copy are left local_url='' for the backfill-media cron.
        const { data: oldMedia, error: oldMediaErr } = await supabase
          .from("mls_media")
          .select("media_key, media_url, local_url, modification_timestamp")
          .eq("listing_key", listingKey)
          .neq("local_url", "");
        if (oldMediaErr) {
          console.warn(`[NavicaSync] ${listingKey}: existing media read failed, copies not carried over: ${oldMediaErr.message}`);
        }

        // Delete existing media for this listing, re-insert fresh
        await supabase
          .from("mls_media")
          .delete()
          .eq("listing_key", listingKey);

        const mediaRows = [];
        for (let i = 0; i < media.length; i++) {
          const m = media[i];
          mediaRows.push({
            listing_key: listingKey,
            media_key: m.MediaKey || `${listingKey}-${i}`,
            media_url: m.MediaURL || "",
            local_url: "",
            media_type: m.MimeType || "image/jpeg",
            media_category: m.MediaCategory || "Photo",
            short_description: m.ShortDescription || "",
            order: m.Order || i,
            image_width: m.ImageWidth || null,
            image_height: m.ImageHeight || null,
            // The photo's own timestamp for the carry-over check; the
            // listing's is filled in below for storage only.
            modification_timestamp: m.ModificationTimestamp || null,
          });
        }
        const rows = carryOverLocalUrls(mediaRows, oldMediaErr ? [] : oldMedia);
        for (const r of rows) {
          if (!r.modification_timestamp) r.modification_timestamp = modTs || null;
        }
        if (rows.length > 0) {
          await supabase.from("mls_media").insert(rows);
        }
      }

      totalSynced++;
    }

    // Follow @odata.nextLink for pagination (RESO Web API standard)
    url = data["@odata.nextLink"] || "";
    if (url && totalSynced < maxRecords) await sleep(REQUEST_DELAY_MS);
  }

  const hasMore = !!url && totalSynced >= maxRecords;
  return { totalSynced, greatestTimestamp, hasMore };
}

// ── Member Sync ────────────────────────────────────────────────
async function syncMembers(
  supabase: any,
  isInitial: boolean,
  lastTimestamp: string | null,
  maxRecords: number = DEFAULT_MAX_RECORDS
) {
  let url = (isInitial || !lastTimestamp)
    ? `${NAVICA_API_BASE}/Member?$top=${PAGE_SIZE}&$orderby=APIModificationTimestamp asc`
    : `${NAVICA_API_BASE}/Member?$filter=APIModificationTimestamp gt ${normalizeTimestamp(lastTimestamp!)}&$top=${PAGE_SIZE}&$orderby=APIModificationTimestamp asc`;

  let totalSynced = 0;
  let greatestTimestamp = lastTimestamp || "";

  while (url && totalSynced < maxRecords) {
    const data = await navicaFetch(url);
    const records = data.value || [];

    console.log(`[NavicaSync] Member page: ${records.length} records`);

    for (const r of records) {
      if (totalSynced >= maxRecords) break;
      const modTs = r.APIModificationTimestamp || r.ModificationTimestamp || "";
      if (modTs > greatestTimestamp) greatestTimestamp = modTs;
      const key = r.MemberKey || "";
      const status = r.MemberStatus || "Active";

      if (status === "Inactive" || status === "Deleted") {
        await supabase
          .from("mls_members")
          .delete()
          .eq("member_key", key);
      } else {
        await supabase.from("mls_members").upsert(
          {
            member_key: key,
            member_mls_id: r.MemberMlsId || "",
            originating_system_name:
              r.OriginatingSystemName || ORIGINATING_SYSTEM,
            modification_timestamp: modTs,
            mlg_can_view: true,
            member_full_name: r.MemberFullName || "",
            member_first_name: r.MemberFirstName || "",
            member_last_name: r.MemberLastName || "",
            member_email: r.MemberEmail || "",
            member_phone:
              r.MemberDirectPhone || r.MemberOfficePhone || "",
            member_mobile_phone: r.MemberMobilePhone || "",
            member_office_key:
              r.OfficeMlsId || r.OfficeKey || "",
            member_status: status,
            raw_data: r,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "member_key" }
        );
      }
      totalSynced++;
    }

    url = data["@odata.nextLink"] || "";
    if (url && totalSynced < maxRecords) await sleep(REQUEST_DELAY_MS);
  }

  const hasMore = !!url && totalSynced >= maxRecords;
  return { totalSynced, greatestTimestamp, hasMore };
}

// ── Office Sync ────────────────────────────────────────────────
async function syncOffices(
  supabase: any,
  isInitial: boolean,
  lastTimestamp: string | null,
  maxRecords: number = DEFAULT_MAX_RECORDS
) {
  let url = (isInitial || !lastTimestamp)
    ? `${NAVICA_API_BASE}/Office?$top=${PAGE_SIZE}&$orderby=APIModificationTimestamp asc`
    : `${NAVICA_API_BASE}/Office?$filter=APIModificationTimestamp gt ${normalizeTimestamp(lastTimestamp!)}&$top=${PAGE_SIZE}&$orderby=APIModificationTimestamp asc`;

  let totalSynced = 0;
  let greatestTimestamp = lastTimestamp || "";

  while (url && totalSynced < maxRecords) {
    const data = await navicaFetch(url);
    const records = data.value || [];

    console.log(`[NavicaSync] Office page: ${records.length} records`);

    for (const r of records) {
      if (totalSynced >= maxRecords) break;
      const modTs = r.APIModificationTimestamp || r.ModificationTimestamp || "";
      if (modTs > greatestTimestamp) greatestTimestamp = modTs;
      const key = r.OfficeKey || "";
      const status = r.OfficeStatus || "Active";

      if (status === "Inactive" || status === "Deleted") {
        await supabase
          .from("mls_offices")
          .delete()
          .eq("office_key", key);
      } else {
        await supabase.from("mls_offices").upsert(
          {
            office_key: key,
            office_mls_id: r.OfficeMlsId || "",
            originating_system_name:
              r.OriginatingSystemName || ORIGINATING_SYSTEM,
            modification_timestamp: modTs,
            mlg_can_view: true,
            office_name: r.OfficeName || "",
            office_phone: r.OfficePhone || "",
            office_email: r.OfficeEmail || "",
            office_address: [r.OfficeAddress1, r.OfficeAddress2]
              .filter(Boolean)
              .join(", "),
            office_city: r.OfficeCity || "",
            office_state: r.OfficeStateOrProvince || "",
            office_postal_code: r.OfficePostalCode || "",
            office_status: status,
            raw_data: r,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "office_key" }
        );
      }
      totalSynced++;
    }

    url = data["@odata.nextLink"] || "";
    if (url && totalSynced < maxRecords) await sleep(REQUEST_DELAY_MS);
  }

  const hasMore = !!url && totalSynced >= maxRecords;
  return { totalSynced, greatestTimestamp, hasMore };
}

// ── OpenHouse Sync ─────────────────────────────────────────────
async function syncOpenHouses(
  supabase: any,
  isInitial: boolean,
  lastTimestamp: string | null,
  maxRecords: number = DEFAULT_MAX_RECORDS
) {
  let url = (isInitial || !lastTimestamp)
    ? `${NAVICA_API_BASE}/OpenHouse?$top=${PAGE_SIZE}&$orderby=APIModificationTimestamp asc`
    : `${NAVICA_API_BASE}/OpenHouse?$filter=APIModificationTimestamp gt ${normalizeTimestamp(lastTimestamp!)}&$top=${PAGE_SIZE}&$orderby=APIModificationTimestamp asc`;

  let totalSynced = 0;
  let greatestTimestamp = lastTimestamp || "";

  while (url && totalSynced < maxRecords) {
    const data = await navicaFetch(url);
    const records = data.value || [];

    console.log(
      `[NavicaSync] OpenHouse page: ${records.length} records`
    );

    for (const r of records) {
      if (totalSynced >= maxRecords) break;
      const modTs = r.APIModificationTimestamp || r.ModificationTimestamp || "";
      if (modTs > greatestTimestamp) greatestTimestamp = modTs;
      const key = r.OpenHouseKey || "";

      // OpenHouses don't have a status — they simply exist or are removed.
      // If we re-encounter one, upsert it. Expired ones stop appearing.
      await supabase.from("mls_open_houses").upsert(
        {
          open_house_key: key,
          listing_key: r.ListingKey || null,
          listing_id: r.ListingId || "",
          originating_system_name:
            r.OriginatingSystemName || ORIGINATING_SYSTEM,
          modification_timestamp: modTs,
          mlg_can_view: true,
          open_house_date: r.OpenHouseDate || null,
          open_house_start_time: r.OpenHouseStartTime || null,
          open_house_end_time: r.OpenHouseEndTime || null,
          open_house_remarks: r.OpenHouseRemarks || "",
          showing_agent_key: r.ShowingAgentKey || "",
          raw_data: r,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "open_house_key" }
      );
      totalSynced++;
    }

    url = data["@odata.nextLink"] || "";
    if (url && totalSynced < maxRecords) await sleep(REQUEST_DELAY_MS);
  }

  const hasMore = !!url && totalSynced >= maxRecords;
  return { totalSynced, greatestTimestamp, hasMore };
}

// ── Main Handler ───────────────────────────────────────────────
const SYNC_FNS: Record<string, Function> = {
  Property: syncProperties,
  Member: syncMembers,
  Office: syncOffices,
  OpenHouse: syncOpenHouses,
};

Deno.serve(async (req) => {
  // CORS preflight
  if (req.method === "OPTIONS") {
    return new Response(null, {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "authorization, content-type",
      },
    });
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "POST only" }), {
      status: 405,
    });
  }

  const denied = await requireCronAuth(req);
  if (denied) return denied;

  if (!NAVICA_SERVER_TOKEN) {
    return new Response(
      JSON.stringify({
        error: "Missing NAVICA_SERVER_TOKEN env var",
      }),
      { status: 500 }
    );
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

  try {
    const body = await req.json();
    const action = body.action || "sync"; // "sync" | "initial-import" | "sync-active" | "backfill-closed" | "backfill-media"

    // CSAR photo copy. Must return here: an action not handled below falls
    // through to a full sync.
    if (action === "backfill-media") {
      return await backfillMedia(supabase, body);
    }

    const resource = body.resource || "all"; // "all" | "Property" | etc.
    const maxRecords = body.limit || DEFAULT_MAX_RECORDS; // max records per invocation
    const isInitial = action === "initial-import";
    // Optional OData $filter to pass to Property sync (e.g. "StandardStatus eq 'Active'")
    const extraFilter = body.filter || "";
    // Shortcut: "sync-active" action auto-sets filter for active/pending listings
    const activeFilter = action === "sync-active"
      ? "StandardStatus eq 'Active' or StandardStatus eq 'Pending' or StandardStatus eq 'Active Under Contract'"
      : extraFilter;

    console.log(
      `[NavicaSync] Starting ${action} for resource: ${resource} (limit: ${maxRecords})${activeFilter ? " filter: " + activeFilter : ""}`
    );

    // ── Backfill Closed: pull 12 months of historical sold listings for CMA ──
    // Keep batch sizes small to avoid API rate limit issues.
    if (action === "backfill-closed") {
      let resumeTs = body.lastTimestamp || null;
      if (!resumeTs) {
        const { data: cursorRow } = await supabase
          .from("sync_cursors")
          .select("value")
          .eq("key", "navica-backfill-closed")
          .single();
        const cursorVal = cursorRow?.value || "";
        if (cursorVal === "DONE") {
          console.log("[Navica Backfill Closed] Already complete (cursor=DONE), skipping");
          return new Response(JSON.stringify({
            ok: true, action: "backfill-closed", source: "CSAR", synced: 0,
            status: "complete", hasMore: false
          }), {
            headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
          });
        }
        resumeTs = cursorVal || null;
      }

      const cutoffDate = new Date();
      cutoffDate.setMonth(cutoffDate.getMonth() - 12);
      const cutoffStr = cutoffDate.toISOString().split("T")[0];

      // Use smaller page size for backfill to avoid rate limits
      const bfPageSize = 100;
      const filters: string[] = [
        "PropertyType ne 'Residential Lease'",
        "StandardStatus eq 'Closed'",
      ];
      if (resumeTs) {
        filters.push(`APIModificationTimestamp gt ${normalizeTimestamp(resumeTs)}`);
      }
      const filterClause = `$filter=${filters.join(" and ")}&`;
      let bfUrl = `${NAVICA_API_BASE}/Property?${filterClause}$top=${bfPageSize}&$orderby=APIModificationTimestamp asc`;

      let totalSynced = 0;
      let greatestTs = resumeTs || "";
      let skippedOld = 0;

      while (bfUrl && totalSynced < maxRecords) {
        const data = await navicaFetch(bfUrl);
        const records = data.value || [];
        console.log(`[Navica Backfill Closed] Page: ${records.length} records`);

        for (const record of records) {
          if (totalSynced >= maxRecords) break;
          const listingKey = record.ListingKey || "";
          const listingId = record.ListingId || record.ListingKey || "";
          const modTs = record.APIModificationTimestamp || record.ModificationTimestamp || "";
          if (modTs > greatestTs) greatestTs = modTs;

          // Skip if closed before cutoff
          const closeDate = record.CloseDate || "";
          if (closeDate && closeDate < cutoffStr) {
            skippedOld++;
            continue;
          }

          // Check if we already have this listing
          const { data: existing } = await supabase
            .from("mls_listings")
            .select("listing_key")
            .eq("listing_key", listingKey)
            .maybeSingle();
          if (existing) {
            totalSynced++;
            continue;
          }

          const idxApproved = isIdxApproved(record);
          const feedType = getFeedType(record);

          // Canopy compliance gates (rules 7 & 8): seller opt-outs
          const sellerAllowsInternetDisplay = record.InternetEntireListingDisplayYN !== false;
          const sellerAllowsAddressDisplay = record.InternetAddressDisplayYN !== false;
          const mlgCanUse: string[] = Array.isArray(record.MlgCanUse) ? record.MlgCanUse : [];

          const listing: Record<string, any> = {
            listing_id: listingId,
            listing_key: listingKey,
            originating_system_name: record.OriginatingSystemName || ORIGINATING_SYSTEM,
            modification_timestamp: modTs,
            standard_status: "Closed",
            mlg_can_view: idxApproved && sellerAllowsInternetDisplay,
            internet_entire_listing_display_yn: sellerAllowsInternetDisplay,
            internet_address_display_yn: sellerAllowsAddressDisplay,
            mlg_can_use: mlgCanUse.length ? mlgCanUse : ["IDX"],
            feed_type: feedType,
            list_price: record.ListPrice || null,
            close_price: record.ClosePrice || null,
            original_list_price: record.OriginalListPrice || null,
            street_number: sellerAllowsAddressDisplay ? (record.StreetNumber || "") : "",
            street_name: sellerAllowsAddressDisplay ? (record.StreetName || "") : "",
            street_suffix: sellerAllowsAddressDisplay ? (record.StreetSuffix || "") : "",
            unit_number: sellerAllowsAddressDisplay ? (record.UnitNumber || "") : "",
            city: record.City || "",
            state_or_province: record.StateOrProvince || "NC",
            postal_code: record.PostalCode || "",
            county_or_parish: record.CountyOrParish || "",
            property_type: record.PropertyType || "",
            property_sub_type: record.PropertySubType || "",
            bedrooms_total: record.BedroomsTotal || 0,
            bathrooms_total_integer: record.BathroomsTotalInteger || 0,
            bathrooms_half: record.BathroomsHalf || 0,
            living_area: navicaLivingArea(record), // IDX fields only
            living_area_range: record.LivingAreaRange || record.NAV27_SqFt_Rng || "",
            living_area_units: record.LivingAreaUnits || "Square Feet",
            lot_size_acres: record.LotSizeAcres || (record.LotSizeUnits === "Acres" && record.LotSizeArea ? record.LotSizeArea : null) || (record.LotSizeSquareFeet ? record.LotSizeSquareFeet / 43560 : null),
            lot_size_square_feet: record.LotSizeSquareFeet || (record.LotSizeUnits === "Acres" && record.LotSizeArea ? record.LotSizeArea * 43560 : null),
            year_built: record.YearBuilt || null,
            stories: record.Stories || null,
            garage_spaces: record.GarageSpaces || 0,
            parking_total: record.ParkingTotal || 0,
            public_remarks: record.PublicRemarks || "",
            private_remarks: record.PrivateRemarks || "",
            showing_instructions: toText(record.ShowingInstructions),
            directions: record.Directions || "",
            list_agent_key: record.ListAgentKey || "",
            list_agent_full_name: record.ListAgentFullName || "",
            list_agent_email: record.ListAgentEmail || "",
            list_agent_phone: record.ListAgentDirectPhone || record.ListAgentOfficePhone || "",
            list_office_key: record.ListOfficeKey || "",
            list_office_name: record.ListOfficeName || "",
            list_office_phone: record.ListOfficePhone || "",
            attribution_contact: record.AttributionContact || "",
            buyer_agent_key: record.BuyerAgentKey || "",
            buyer_agent_full_name: record.BuyerAgentFullName || "",
            buyer_office_key: record.BuyerOfficeKey || "",
            buyer_office_name: record.BuyerOfficeName || "",
            list_date: navicaListDate(record), // not ListingContractDate (non-IDX)
            close_date: record.CloseDate || null,
            expiration_date: record.ExpirationDate || null,
            days_on_market: record.DaysOnMarket || 0,
            cumulative_days_on_market: record.CumulativeDaysOnMarket || 0,
            latitude: sellerAllowsAddressDisplay ? (record.Latitude || null) : null,
            longitude: sellerAllowsAddressDisplay ? (record.Longitude || null) : null,
            association_fee: record.AssociationFee || null,
            association_fee_frequency: record.AssociationFeeFrequency || "",
            association_name: record.AssociationName || "",
            tax_annual_amount: record.TaxAnnualAmount || null,
            tax_year: record.TaxYear || null,
            heating: record.Heating || [],
            cooling: record.Cooling || [],
            interior_features: record.InteriorFeatures || [],
            exterior_features: record.ExteriorFeatures || [],
            appliances: record.Appliances || [],
            waterfront_features: record.WaterfrontFeatures || [],
            view: record.View || [],
            roof: record.Roof || [],
            flooring: record.Flooring || [],
            foundation_details: record.FoundationDetails || [],
            construction_materials: record.ConstructionMaterials || [],
            water_source: record.WaterSource || [],
            sewer: record.Sewer || [],
            electric: record.Electric || [],
            internet_whole_listing: record.InternetWholeListing || [],
            zoning: record.Zoning || "",
            restrictions: deriveRestrictions(record),
            lock_box_type: toText(record.LockBoxType),
            lock_box_serial_number: toText(record.LockBoxSerialNumber),
            lock_box_location: toText(record.LockBoxLocation),
            showing_contact_name: toText(record.ShowingContactName),
            showing_contact_phone: toText(record.ShowingContactPhone),
            showing_contact_type: toText(record.ShowingContactType),
            buyer_agency_compensation: toText(record.BuyerAgencyCompensation),
            sub_agency_compensation: toText(record.SubAgencyCompensation),
            transaction_broker_compensation: toText(record.TransactionBrokerCompensation),
            occupant_name: toText(record.OccupantName),
            occupant_phone: toText(record.OccupantPhone),
            occupant_type: toText(record.OccupantType),
            listing_agreement: toText(record.ListingAgreement),
            special_listing_conditions: toText(record.SpecialListingConditions),
            virtual_tour_url: record.VirtualTourURLUnbranded || record.VirtualTourURLBranded || "",
            video_url: record.VideoURL || "",
            concessions_amount: record.ConcessionsAmount || null,
            concessions_comments: record.ConcessionsComments || "",
            raw_data: record,
            updated_at: new Date().toISOString(),
          };

          await supabase.from("mls_listings").upsert(listing, { onConflict: "listing_key" });

          // Record SOLD event in price history
          if (record.ClosePrice) {
            await supabase.from("price_history").insert({
              listing_key: listingKey,
              price: record.ClosePrice,
              event_type: "SOLD",
              source: "CSAR",
              previous_price: record.ListPrice || null,
            });
          }

          // Store media metadata only (skip R2 download to minimize API calls)
          // Navica CDN URLs are permanent so CMA can use them directly
          const media = record.Media || [];
          if (media.length > 0) {
            const mediaRows = media.map((m: any, i: number) => ({
              listing_key: listingKey,
              media_key: m.MediaKey || `${listingKey}-${i}`,
              media_url: m.MediaURL || "",
              local_url: "", // Skip R2 for backfilled closed listings
              media_type: m.MimeType || "image/jpeg",
              media_category: m.MediaCategory || "Photo",
              short_description: m.ShortDescription || "",
              order: m.Order || i,
              image_width: m.ImageWidth || null,
              image_height: m.ImageHeight || null,
              modification_timestamp: m.ModificationTimestamp || modTs,
            }));
            await supabase.from("mls_media").insert(mediaRows);
          }

          totalSynced++;
        }

        bfUrl = data["@odata.nextLink"] || "";
        // Use longer delay for backfill to stay safe on rate limits
        if (bfUrl && totalSynced < maxRecords) await sleep(1200);
      }

      const hasMore = !!bfUrl && totalSynced >= maxRecords;
      const cursorValue = hasMore ? greatestTs : "DONE";
      await supabase.from("sync_cursors")
        .upsert({ key: "navica-backfill-closed", value: cursorValue, updated_at: new Date().toISOString() });
      console.log(`[Navica Backfill Closed] Cursor: ${cursorValue} (synced ${totalSynced}, skipped ${skippedOld} old)`);

      return new Response(JSON.stringify({
        ok: true, action: "backfill-closed", source: "CSAR",
        synced: totalSynced, skippedOld,
        lastTimestamp: greatestTs, hasMore
      }), {
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      });
    }

    const resources =
      resource === "all"
        ? ["Property", "Member", "Office", "OpenHouse"]
        : [resource];

    const results: Record<string, any> = {};

    // Process sequentially (one resource at a time)
    for (const res of resources) {
      const syncFn = SYNC_FNS[res];
      if (!syncFn) {
        results[res] = { error: `Unknown resource: ${res}` };
        continue;
      }

      // Sync state uses prefixed resource type: "Navica_Property", etc.
      const syncStateKey = `${SYNC_PREFIX}${res}`;

      const { data: syncState } = await supabase
        .from("mls_sync_state")
        .select("*")
        .eq("resource_type", syncStateKey)
        .single();

      // Stale-lock protection: if status is "running" but last_sync_at was >10 min ago,
      // the previous run crashed/timed out — auto-reset so we don't stay stuck forever
      if (syncState?.status === "running" && syncState?.last_sync_at) {
        const staleMins = (Date.now() - new Date(syncState.last_sync_at).getTime()) / 60000;
        if (staleMins > 10) {
          console.warn(`[NavicaSync] ${syncStateKey} stuck in "running" for ${Math.round(staleMins)} min — resetting stale lock`);
          await supabase.from("mls_sync_state")
            .update({ status: "idle", error_message: `Auto-reset: stale lock after ${Math.round(staleMins)} min` })
            .eq("resource_type", syncStateKey);
        } else {
          console.log(`[NavicaSync] ${syncStateKey} already running (${Math.round(staleMins)} min ago) — skipping`);
          results[res] = { skipped: true, reason: "already running" };
          continue;
        }
      }

      // sync-active uses timestamp for resumption across invocations (combined with status filter)
      const lastTs = isInitial
        ? null
        : syncState?.last_modification_timestamp || null;

      // Mark as running
      const { error: runErr } = await supabase
        .from("mls_sync_state")
        .update({ status: "running", error_message: "" })
        .eq("resource_type", syncStateKey);
      if (runErr) console.error(`[NavicaSync] Failed to mark ${syncStateKey} running:`, runErr.message);

      try {
        // Pass activeFilter only to Property sync (other resources don't need it)
        const result = res === "Property"
          ? await syncFn(supabase, isInitial, lastTs, maxRecords, activeFilter)
          : await syncFn(supabase, isInitial, lastTs, maxRecords);

        // Update sync state with results
        const updatePayload = {
          last_modification_timestamp: result.greatestTimestamp || lastTs,
          last_sync_at: new Date().toISOString(),
          records_synced: result.totalSynced,
          status: "idle", // CHECK constraint allows: idle, running, error
          error_message: result.hasMore
            ? `Partial: ${result.totalSynced} records synced, more available. Invoke again to continue.`
            : "",
          originating_system_name: ORIGINATING_SYSTEM,
        };
        console.log(`[NavicaSync] Updating sync state for ${syncStateKey}:`, JSON.stringify(updatePayload));
        const { error: updateErr } = await supabase
          .from("mls_sync_state")
          .update(updatePayload)
          .eq("resource_type", syncStateKey);
        if (updateErr) console.error(`[NavicaSync] Sync state update FAILED:`, updateErr.message);

        results[res] = {
          synced: result.totalSynced,
          lastTimestamp: result.greatestTimestamp,
          hasMore: result.hasMore,
        };

        console.log(
          `[NavicaSync] ${res}: synced ${result.totalSynced} records${result.hasMore ? " (more available)" : ""}`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await supabase
          .from("mls_sync_state")
          .update({ status: "error", error_message: msg })
          .eq("resource_type", syncStateKey);
        results[res] = { error: msg };
        console.error(`[NavicaSync] ${res} error: ${msg}`);
      }
    }

    return new Response(
      JSON.stringify({ ok: true, action, source: "CSAR", results }),
      {
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
        },
      }
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[NavicaSync] Fatal error: ${msg}`);
    return new Response(JSON.stringify({ ok: false, error: msg }), {
      status: 500,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
    });
  }
});
