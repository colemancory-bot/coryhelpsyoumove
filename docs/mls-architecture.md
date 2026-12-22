# MLS / IDX integration

Reference moved out of `CLAUDE.md`, which keeps the display rules. Both feeds are live on production.

Both feeds are wired up and running on production. Contact for Navica: tom@navicamls.net. API host: navapi.navicamls.net.

## Architecture
- **Navica (CSAR)** — `supabase/functions/navica-sync/index.ts`. Pulls Property, Member, Office, OpenHouse via RESO Web API.
- **MLS Grid (Canopy)** — `supabase/functions/mls-sync/index.ts`. Canopy MLS feed.
- Both write into a unified `mls_listings` table. MLS Grid compliance requires that displayed photos be stored on our own infrastructure (Cloudflare R2), not hotlinked.
- Sync state tracked in `mls_sync_state` table, keyed by `resource_type` (e.g. `Navica_Property`). Includes stale-lock auto-reset after 10 min.
- Photos: only the **winner** of each cross-MLS dedup group gets R2 storage — see "Cross-MLS dedup" below.

## Cross-MLS dedup (server-side winner flag)
Both CSAR and Canopy often carry the same physical property. Instead of storing both sets of photos and deduping in the browser, one row per group is elected the winner and only that row gets R2 photos.

- **Migrations:** `20260406000001_winner_dedup.sql` (original), `20261222000001_dedup_unit_and_lot_identity.sql` (current key, recalc and triggers)
- **Columns on `mls_listings`:** `address_group_key`, `quality_score`, `media_count`, `is_winner`
- **Triggers:** `mls_listings_winner_recalc` fires AFTER INSERT, DELETE, or UPDATE of `(address_group_key, quality_score, media_count, standard_status, mlg_can_view)` and calls `mls_recalc_winner(grp)` (old and new group when the key moves). It does **not** watch `is_winner`, so the recalc's own flag updates don't re-trigger. `mls_listings_winner_initial` (BEFORE INSERT) starts keyed rows as `is_winner=false`, so only the election sets `true`; keyless rows (closed comps from the backfill paths) start `true` as groups of one, because the CRM comp search (`crm.js`) filters on `is_winner=true`.
- **Invariant:** exactly one winner per non-empty key. The recalc elects one row, demotes every other winner in the group (queueing each for R2 cleanup), then promotes the elected row. Before 2026-12-22 it read one "old winner" with LIMIT 1 and returned early, which left 109 groups with 2+ winners (properties shown twice). Check: `SELECT address_group_key FROM mls_listings WHERE is_winner GROUP BY 1 HAVING count(*) > 1` should return nothing. No lock, so two feeds writing twins in the same instant can still race; the next write to either row repairs it.
- **Winner rule:** Active / Pending / Active Under Contract + `mlg_can_view` rows first (fallback to any status so the group still has a "primary" row for UI attribution); within that, leases (`Residential Lease`, `Commercial Lease`) after every for-sale row, then `quality_score` DESC, `modification_timestamp` DESC NULLS LAST, `media_count` DESC, `listing_key` ASC. Leases rank last because commercial leases are hidden from the public site by RLS (`20261222000010`), and a lease winner would hide the for-sale listing at its address.
- **Quality score:** identical weights to the old client-side `_qualityScore` — photo presence dominates (+100), with small tiebreaks for sqft, lat/lng, description length, year built, and lot. Computed at sync time by `computeQualityScore` in `supabase/functions/_shared/dedup.ts`.
- **Address group key:** `streetKey [#unit] [@acres]`, computed at sync time by `computeAddressGroupKey` in `_shared/dedup.ts` from the row **as stored** (after Rule 7 masking; the key is readable by anon). The SQL twin `mls_address_group_key(...)` must stay byte-for-byte identical (`test/dedup.test.mjs` checks the word tables; the migration header records the full-data check).
  - `streetKey`: normalized number + street + suffix + city, abbreviations expanded (st → street), trailing generic suffix words dropped, so CSAR "1124 Skyland" and Canopy "1124 Skyland Drive" match. Unchanged from the original key.
  - `#unit`: from `unit_number`, or from the end of `street_name` ("Unit 5", "#14", "(Unit C)") because CSAR never fills `unit_number`. Only for condos, townhomes and leases, or when the text says Unit/Apt/Suite. Canopy fills `unit_number` with the **lot number** on land and houses while CSAR leaves it empty, so a bare unit number there is ignored (using it split 58 cross-MLS twin pairs in testing). "Lot #16" is never a unit.
  - `@acres`: lot size to hundredths (`lot_size_acres`, else `lot_size_square_feet / 43560`), only when the street number is a placeholder ("", "0", "00", "99999", "TBD", "N/A", "Off") and the street has no lot/tract number in it. Separates different lots on one numberless road.
  - Never price or agent: cross-MLS twins and same-agent dual listings (a Residential and a Land copy of one parcel) must keep merging.
  - Known limits: twins whose MLSes report different acreage (1.52 vs 1.53) or different placeholder styles ("0" vs "00") on a numberless road do not merge; same-agent relists at a real street number still merge.

## Flip handling and cleanup queue
If a listing on MLS B later gets better data than the current winner on MLS A, the trigger flips `is_winner` and queues the former winner for R2 cleanup after a **24h grace period** (absorbs transient sync glitches).

- **Queue table:** `mls_media_cleanup_queue` — `(listing_key, listing_id, reason, queued_at)`, service-role only
- **Worker:** `mls-sync` action `cleanup-orphan-media` — reads queue rows older than `graceHours` (default 24), double-checks the listing didn't reclaim winner status during the grace window, then deletes R2 objects under `listings/{listing_id}/` and clears `local_url` on `mls_media`. If the listing became a winner again, the queue entry is just dropped.
- **R2 paths:** `listings/{listing_id}/{address-slug}-photo-{n}.jpg` (since 2026-12-22). Earlier uploads used address-named folders (`listings/7-patton-avenue-asheville-nc/photo-1.jpg`), which listings at one address shared and overwrote, and which the cleanup worker never matched. Migration 20261222000001 cleared `local_url` on every folder shared by two or more listings so `backfill-media` re-uploads them per listing. Other old-style folders keep working until their photos change; when such a listing loses, cleanup clears its `local_url` but leaves the objects in R2 (small storage leak). The slug uses only displayable fields: an opted-out address gives just city and state.
- **CSAR photos:** copied to R2 by `navica-sync`'s own `backfill-media` (see "How CSAR photos reach R2" below). Until that ships, Navica rows keep `local_url=''` and the site shows their Navica CloudFront `media_url`.
- **Cron:** `mls-cleanup-orphan-media` runs hourly at `:37` (`supabase/migrations/20260406000002_winner_cleanup_cron.sql`)

## How CSAR photos reach R2
`mls-sync`'s `backfill-media` is Canopy only (it re-reads each listing from the MLS Grid API). CSAR photos are copied by `navica-sync` itself (`20261222000020_csar_photo_backfill.sql`, logic in `supabase/functions/navica-sync/helpers.ts`, tests in `test/csar-photo-copy.test.mjs`). Both MLSs take their listings from one queue RPC; see also "Canopy cover photos first" below.

- **Copy job:** `navica-sync` action `backfill-media`. The queue RPC `mls_media_backfill_queue(p_source, p_limit, p_priority)` (service role only) returns the public winners (the winners RLS gates) of one MLS that miss a copy. `p_source` is the stored `originating_system_name`: `'Carolina Smokies AOR'` for CSAR (navica-sync's `CSAR_SOURCE_NAME`; no row says `'CSAR'`, that is only the fallback for a record without the field) and `'carolina'` for Canopy (mls-sync's `MLS_GRID_ORIGINATING_SYSTEM`). Order: priority mode (missing one of the first `p_priority` photos) newest `modification_timestamp` first, fill mode in random order. For each listing the function reads its `mls_media` rows, downloads every missing photo from `media_url` (a public Navica CDN link: no auth and no Navica API call), checks it is a JPEG/PNG/WebP/GIF, and PUTs it through the `r2-upload` worker. It then sets `local_url` only where `listing_key`, `media_key`, `media_url` still match and `local_url` is still empty, so a row the sync replaced meanwhile never gets a stale copy. Each copy is one single-row UPDATE (never a batch or table-wide UPDATE). Four photos at a time by default; no new photo starts after `budgetMs` (60 s by default). Response: `{listings, uploaded, failed, skipped, deferred, ms}`; no COUNT queries.
- **Cadence:** `navica-backfill-media-priority` at :04/:24/:44, `{limit:100, maxPhotos:2, concurrency:4, budgetMs:60000}`: only each listing's first 2 photos by `order` (CSAR order starts at 1), so new listings get card photos within ~20 minutes. `navica-backfill-media-fill` at :14/:34/:54, `{limit:10, concurrency:4, budgetMs:60000}`: every remaining photo. Both send `x-cron-secret`.
- **Pacing, and why:** production runs on a Micro instance (1 GB) since the 2026-12-21 out-of-memory, when heavy writes tipped it over. So runs are small and short: at most ~200 row updates per priority run (100 x 2) and ~320 per fill run (10 listings x ~32 photos), three runs of each per hour, each over within about a minute. Expected at these settings: CSAR covers (2,635 listings) in about 9 hours, CSAR galleries in about 3 to 4 days. Raise the limits only after checking memory and swap in Supabase Observability over the first runs.
- **Carry-over on sync:** the per-record sync still deletes and re-inserts a listing's `mls_media` rows, but first reads the rows that have a copy and gives each new row the old `local_url` when `media_key` and `media_url` match (and the photo's own `ModificationTimestamp`, when both have one). One DB read per record. A changed or new photo gets `local_url=''` and the copy job picks it up. No download or upload happens in the sync loop (see "Slow Upserts" below).
- **Key scheme:** `listings/{listing_id}/{media_key}.{ext}`. One object per `media_key`, so a reorder never points two rows at one file; no address in the key (`local_url` is public and sellers can hide the address). `media_key` is reduced to `[A-Za-z0-9_-]`, max 80 chars, with a hash suffix when that changed it. Same `listings/{listing_id}/` folder as Canopy, so `cleanup-orphan-media` removes a CSAR loser's copies too. A replaced photo with an unchanged `media_key` overwrites its object in place, so browsers may show the old one until their cache expires.
- **Deploy order:** (1) deploy `navica-sync` (`--no-verify-jwt`): old code would run a full sync for `action:"backfill-media"`; (2) push the migration, which creates the RPC; (3) deploy `mls-sync` (`--no-verify-jwt`), which needs the RPC. Between 2 and 3 the old mls-sync keeps working.
- **Known limit:** a photo that always fails (CDN 404, not an image) keeps its listing in the queue and is retried every run. The fill queue is shuffled so such listings cannot hold its slots; the priority queue (newest first) would stall only if 100 CSAR (or 30 Canopy) listings had a dead cover photo. Check `failed` in the job responses (`net._http_response`).
## Canopy cover photos first (2026-12-22)
Same migration, `mls-sync` action `backfill-media` (Canopy).

- **What was wrong:** the priority pass (`mls-grid-backfill-media-priority`, :12/:27/:42/:57, `{limit:30, maxPhotos:2}`) picked the 30 listings with the newest missing `mls_media` rows and downloaded the first 2 *missing* photos of each. A listing whose cover was done but whose gallery was not stayed at the top, so every run gave 2 more gallery photos to the same ~30 newest listings. Measured 2026-12-21: 2,826 listings processed in 24 h but only 268 got rows; 1,896 of 6,307 public Canopy winners had no R2 cover; new listings waited a median 67 h (p90 424 h) for a cover copy.
- **Fix:** the listings come from `mls_media_backfill_queue('carolina', limit, maxPhotos)` instead of a PostgREST `mls_media!inner` join. Priority mode returns only listings missing one of their first `maxPhotos` photos by `order`, newest first, and downloads only photos inside that cover window (the first `maxPhotos` rows by `(order, media_key)`, the same order the RPC uses); the rest stay `local_url=''` as `r2Deferred` for the fill pass. Fill mode is shuffled. The function refuses to run (500) if `MLS_GRID_ORIGINATING_SYSTEM` is empty. Everything else is unchanged: one targeted OData call per listing, the 750 ms throttle, the single-flight lock, delete + re-insert, reuse by `MediaKey`. The per-run exact COUNT (`remainingMediaRows`) is gone; it was a join count over every missing row.
- **Fill schedule:** `mls-grid-backfill-media-fill` (`{limit:5}`) ran at :13 and always got `skipped: locked`, because the :12 priority run still held the MLS Grid lock. It now runs at :16 (`cron.alter_job`, schedule only; the command with `x-cron-secret` is kept).

## Cron Jobs (pg_cron + pg_net)
- `navica-sync-properties` — every 15 min, `{action:"sync-active", resource:"Property", limit:500}`
- `navica-sync-full` — hourly at :05, all resources
- `mls-grid-*` crons — see `20260228000036_mls_grid_cron.sql`
- `media-refresh` — AM/PM cycles, 18 invocations 3 min apart, cursor in `sync_cursors` table
- `mls-grid-backfill-media-priority` (:12, :27, :42, :57) and `mls-grid-backfill-media-fill` (:16) — download Canopy winner photos to R2, see "Canopy cover photos first"
- `mls-cleanup-orphan-media` — hourly at :37, processes the 24h-grace cleanup queue
- `navica-backfill-media-priority` (:04, :14, ... :54) and `navica-backfill-media-fill` (:09, :19, ... :59) — copy CSAR photos to R2, see "How CSAR photos reach R2"

### Who may call the sync functions (2026-12-21)
`mls-sync`, `navica-sync` and `search-alerts` (and `public-records-sync`, not deployed) answer 401 unless the request carries `x-cron-secret: <Vault cron_secret>` or `Authorization: Bearer <service role key>`. Before this, the public anon key in `app.js` could run any action, including `health` with an arbitrary `filter`/`expand` that proxied MLS Grid back-office data. The check is `supabase/functions/_shared/cron-auth.ts`; the functions read the secret through the service-role-only RPC `get_cron_secret()`, so Vault is the only copy.
- Every cron job that calls these functions sends the header, looked up from Vault at run time (`20261221000020_cron_secret_for_sync_functions.sql`). A new cron job must add `'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret' LIMIT 1)` to its headers, or it gets 401s.
- Manual runs (e.g. walking a stuck cursor forward): use the service role key, `supabase projects api-keys --project-ref kzaabnnwjupjqvydiqlz`.
- Deploy `mls-sync` and `navica-sync` with `--no-verify-jwt` (their current setting); `search-alerts` without it.
- Rotate: update the Vault secret (`vault.update_secret`). Warm function instances keep the old value for up to 5 minutes, so expect a few 401s in that window.

## Site-Side Reader
- `app.js` MLS_GRID section loads only `is_winner=true` rows from Supabase, plus a small sibling projection for loser attribution (`listing_id`, `originating_system_name`, `attribution_contact`).
- `_attachMlsSources` builds the `mlsSources` array on each listing from the sibling map. Replaces the old client-side `_deduplicateListings` (deleted).
- Feature flag `MLS_GRID.enabled` in `app.js` (search for `var MLS_GRID`).

## Historical: Slow Upserts → Stale Sync (resolved 2026-04-06)
On 2026-04-06 the Navica sync cursor was stuck ~10 days behind because `sync-active` was averaging ~3.8s per record (confirmed via `{limit:10}` returning in 38s). Root cause: both sync functions were calling `uploadMediaToR2` inline for each primary photo — a 1-2s synchronous HTTP round trip from the Supabase edge worker. At 500 records per cron body, each invocation would need ~31 minutes to finish, but edge functions kill at ~150s, so the cursor never advanced and every cron run redid the same work.

Fix: removed `uploadMediaToR2` from the `navica-sync` and `mls-sync` Property loops — the backfill-media cron already handles R2 asynchronously for winners only. If sync performance regresses again, check that no new synchronous external I/O has been added inside the per-record loop.

If the cursor gets stuck in `mls_sync_state`:
```sql
UPDATE mls_sync_state SET status='idle', error_message='manual reset'
WHERE resource_type IN ('Navica_Property','MLSGrid_Property');
```
Then invoke the function with a small limit (e.g. `{limit:20}`) a few times to walk it forward.

## MLS Grid IDX compliance: live-data verification (2026-04-24)

These passed architectural review (Canopy MLS compliance form, ticket #CMDLA00483263). After Canopy and Navica feeds went live, a full audit against production data found gaps in all three rules and a fix was shipped as `supabase/migrations/20260424000001_compliance_rule7_8_11b.sql` plus updates to both sync functions (`supabase/functions/mls-sync/index.ts` and `supabase/functions/navica-sync/index.ts`).

- [x] **Rule 7 — Address Withholding:** Verified via live anon REST on 2026-04-24. Gap found: 15 Active rows (9 Canopy + 6 CSAR) had `InternetAddressDisplayYN=false` yet still exposed `street_*` / `latitude` / `longitude` to the public. Fix: promoted `internet_address_display_yn` into a dedicated column, added one-time address masking for existing opt-outs, and every sync path (Canopy primary + sync-one + mini-backfill + backfill-closed, Navica primary + backfill-closed) now blanks `street_number/street_name/street_suffix/unit_number/latitude/longitude` when the seller opts out. `full_address` is a generated column and follows automatically.
- [x] **Rule 8 — Seller IDX Opt-Out:** Verified via live anon REST on 2026-04-24. Gap found: 6 Active Canopy rows had `InternetEntireListingDisplayYN=false` yet were still served to anon (e.g. CAR292869404 — `MlgCanUse=["BO","VOW"]`, no IDX, was exposed). Fix: promoted `internet_entire_listing_display_yn` + `mlg_can_use` into dedicated columns; sync writes `mlg_can_view = MlgCanView && InternetEntireListingDisplayYN && MlgCanUse.includes('IDX')`; new RLS policy `Public can read IDX-eligible active winners` enforces every gate at the database edge, so a direct REST call cannot see what the frontend filter would hide.
- [x] **Rule 11B — Data Removal on Refresh:** Verified via live anon REST on 2026-04-24. Incremental sync does capture status transitions (not just Actives — confirmed at `mls-sync/index.ts:188-189`), but the prior RLS policy only filtered on `mlg_can_view`, so 2,103 non-Active winner rows (1,413 Closed + 318 Canceled + 372 Expired) were still readable by anon even though the frontend filter excluded them. Fix: new RLS policy restricts anon SELECT to `standard_status IN ('Active','Active Under Contract','Pending')`. Non-Active rows are retained (agent-only CMA back-office still needs them) but admin-only via the existing `Admin can manage listings` policy.
