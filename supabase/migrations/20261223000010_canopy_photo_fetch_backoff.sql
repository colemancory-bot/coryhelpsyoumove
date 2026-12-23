-- Canopy photo fetch backoff: after each MLS Grid media fetch, hold the
-- listing out of the photo queue for the hour MLS Grid allows between
-- downloads, and longer after HTTP 429 (follow-up to
-- 20261222000056_fill_queue_request_step_plan.sql). Plus a one-time repair
-- of the public Canopy winners a cut-off backfill run left with no
-- mls_media rows.
--
-- ── Why ───────────────────────────────────────────────────────────────────
-- MLS Grid allows each listing's media to be downloaded once per hour. A
-- second download within the hour gets HTTP 429 from media.mlsgrid.com, and
-- each new try appears to keep the lock alive (mls-sync backfill-media first
-- regenerates the listing's media URLs with a targeted $expand=Media call).
-- The priority queue (mls-grid-backfill-media-priority, :12/:27/:42/:57,
-- limit 30, maxPhotos 2) is newest first and returns a listing whose cover
-- copy failed on the very next run, 15 minutes later. So 26 Canopy listings
-- got 429 on every try for over a day and took 26 of the 30 priority slots
-- each run, starving older listings: 164 public Canopy listings showed
-- "Photo coming soon".
--
-- A second bug fed the loop: syncProperties in mls-sync compared
-- PhotosChangeTimestamp as MLS Grid sends it ("2026-12-18T18:13:04.648Z")
-- with the stored value read back through PostgREST
-- ("2026-12-18T18:13:04.648+00:00") as strings. They never matched, so every
-- re-sync of a listing (a price edit, a status change) deleted its mls_media
-- rows and re-inserted them with local_url = '', throwing away the saved R2
-- copies and forcing re-downloads within the hour. That half is fixed in the
-- edge function (supabase/functions/_shared/timestamps.ts, sameInstant).
--
-- A third bug strands listings for good: Supabase ends an edge function
-- about 150 s after the request starts, and Canopy fill runs (limit 4) take
-- 140-160 s. backfill-media deleted a listing's mls_media rows BEFORE its
-- download loop and inserted the rebuilt rows after it, so a run cut off
-- mid-listing left that listing with no mls_media rows at all. Every queue
-- branch needs an mls_media row, so the queue never returned it again; the
-- string-compare bug above re-inserted the rows on the next edit by
-- accident, and with it fixed nothing would. Example: the fill run started
-- 2026-12-22 23:46:00 made its last MLS Grid call at 23:48:29.3, 25 of 38
-- photos into 145 Morgan St (CAR4447366), which has had no rows since, while
-- mls_listings.raw_data->'Media' holds all 38 MediaKeys and no other row
-- owns them. 43 public Canopy winners had media_count > 0 and no mls_media
-- rows; all showed "Photo coming soon". mls-sync now deletes after the
-- downloads, checks and retries the insert, stops each run at a time budget
-- (budgetMs, default 110 s), and syncProperties re-inserts the rows of a
-- listing that has none. Section 4 below repairs the listings already
-- stranded.
--
-- ── What ──────────────────────────────────────────────────────────────────
-- 1. public.mls_media_fetch_attempts: one row per listing backfill-media has
--    fetched from MLS Grid. RLS on, no policies, service role only. No FK to
--    mls_listings, so a sync delete never touches it; a row left behind by a
--    listing that left the feed is never read again.
-- 2. public.mls_media_record_fetch(p_listing_key, p_got_429): mls-sync calls
--    it once per listing after the targeted MLS Grid call returned (also when
--    the listing was not in the feed, no longer a winner, or had no media;
--    not when the call threw). It upserts the listing's row:
--      no 429: consecutive_429 = 0, retry_after = now() + 70 min,
--              last_429_at kept
--      429:    consecutive_429 + 1 (1 on first insert), last_429_at = now(),
--              retry_after = now() + 70 min * 2^(consecutive_429 - 1),
--              multiplier capped at 16
--    So a listing refused n times in a row waits 70, 140, 280, 560, then
--    1120 minutes from the 5th refusal on; a success resets the count.
--    70 minutes = the one-hour rule plus a margin, so a run that lands just
--    under the hour (the crons fire every 15 minutes) does not retry early.
-- 3. mls_media_backfill_queue: 20261222000056's function word for word
--    (signature, return type, VOLATILE, SECURITY INVOKER, search_path, limit
--    clamp, step order, LIMITs, the OFFSET 0 lateral, comments, grants),
--    plus one predicate in the priority branch and in fill steps b, c and d:
--      AND NOT EXISTS (SELECT 1 FROM mls_media_fetch_attempts fa
--                       WHERE fa.listing_key = <the listing's key>
--                         AND fa.retry_after > now())
--    In step c it sits next to the existing EXISTS, outside the LIMITed
--    random sample, so only the sampled rows are probed. Step a (Cory's own
--    listings get a request) is unchanged: a held listing's request stays
--    pending and step b serves it once retry_after has passed. navica-sync
--    (CSAR) never writes the table, so the CSAR queue is unchanged.
-- 4. One-time repair: public Canopy winners (originating_system_name
--    'carolina', the queue's gates word for word) with media_count > 0 and
--    no mls_media row get rows rebuilt from mls_listings.raw_data->'Media'
--    (the feed record the sync stored), mapped as syncProperties maps them,
--    all with local_url = ''. ON CONFLICT (media_key) DO NOTHING
--    (mls_media_media_key_key). These rows only have to put the listing back
--    in the queue: when backfill-media copies it, it re-reads the listing
--    from MLS Grid and rebuilds its rows (fresh media_url included) from the
--    live feed. RAISE NOTICE reports the listings and rows inserted and the
--    listings skipped for lacking raw Media. A re-run inserts nothing (a
--    listing with any row is not a candidate).
--    Triggers: none on mls_media in the migrations or in
--    supabase-migrations.sql (the only CREATE TRIGGERs are on mls_listings,
--    auth.users, favorites and profiles). An insert fires only the internal
--    FK check of mls_media.listing_key against mls_listings and the unique
--    index on media_key. To confirm on the live database before pushing:
--      SELECT tgname, tgenabled FROM pg_trigger
--       WHERE tgrelid = 'public.mls_media'::regclass AND NOT tgisinternal;
--    (expect no rows).
-- No cron change. Section 4 is the only data change.
--
-- ── Cost ──────────────────────────────────────────────────────────────────
-- The table holds one row per Canopy listing backfill-media ever fetched
-- (thousands, not tens of thousands), keyed by listing_key. Each predicate
-- is a primary-key probe per candidate row, or one hash anti join over the
-- small table: the priority branch's candidates are the listings with a row
-- in idx_mls_media_cover_missing, step b's at most 1000 pending requests,
-- step c's the 10x sample, step d the winners its EXISTS already probes.
-- The repair is one INSERT ... SELECT: one mls_media probe per gated Canopy
-- winner (idx_mls_media_listing), then raw_data->'Media' of the stranded
-- ones only. Expected on production: about 43 listings and 1,500 rows.
--
-- ── Deploy ────────────────────────────────────────────────────────────────
-- 1. supabase db push (this file); it prints the repair's NOTICE lines. The
--    deployed mls-sync keeps working against the new queue: until something
--    writes mls_media_fetch_attempts the predicate excludes nothing. The
--    repaired listings enter the priority queue (their covers have no copy)
--    and the next priority runs fetch them, 30 a run.
-- 2. supabase functions deploy mls-sync --no-verify-jwt
-- Idempotent: CREATE TABLE IF NOT EXISTS, CREATE OR REPLACE, grants restated,
-- and the repair only touches listings with no mls_media row.
--
-- ── Verification (read-only) ──────────────────────────────────────────────
-- 1. Listings held now, refused or not:
--      SELECT consecutive_429 > 0 AS refused, count(*),
--             min(retry_after), max(retry_after)
--        FROM mls_media_fetch_attempts
--       WHERE retry_after > now()
--       GROUP BY 1;
-- 2. Listings MLS Grid keeps refusing:
--      SELECT listing_key, consecutive_429, last_429_at, retry_after
--        FROM mls_media_fetch_attempts
--       WHERE consecutive_429 >= 2
--       ORDER BY consecutive_429 DESC, last_429_at DESC;
-- 3. 429s from media.mlsgrid.com per hour (a locked listing should cost one
--    per backoff step, not four an hour):
--      SELECT date_trunc('hour', created_at) AS hour, count(*)
--        FROM mls_grid_api_log
--       WHERE endpoint = 'media.mlsgrid.com' AND status_code = 429
--         AND created_at > now() - interval '12 hours'
--       GROUP BY 1 ORDER BY 1;
-- 4. Public Canopy winners whose card photo (order 0 or 1) has no copy:
--      SELECT count(DISTINCT l.listing_key)
--        FROM mls_listings l
--        JOIN mls_media c ON c.listing_key = l.listing_key
--       WHERE l.originating_system_name = 'carolina'
--         AND l.is_winner AND l.mlg_can_view
--         AND l.standard_status IN ('Active', 'Active Under Contract', 'Pending')
--         AND l.property_type NOT IN ('Residential Lease', 'Commercial Lease')
--         AND COALESCE(l.internet_entire_listing_display_yn, TRUE)
--         AND 'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::text[]))
--         AND c."order" IN (0, 1)
--         AND (c.local_url = '' OR c.local_url IS NULL);
-- 5. The Canopy priority picks right now (the priority branch only reads;
--    retry_after should be NULL or in the past for every row):
--      SELECT q.listing_key, fa.consecutive_429, fa.retry_after
--        FROM mls_media_backfill_queue('carolina', 30, 2) q
--        LEFT JOIN mls_media_fetch_attempts fa USING (listing_key);
-- 6. Public Canopy winners with photos in the feed and no mls_media row
--    (about 43 before the repair; 0 after, apart from listings in the NOTICE
--    as skipped):
--      SELECT l.listing_id, l.media_count,
--             jsonb_array_length(CASE WHEN jsonb_typeof(l.raw_data -> 'Media') = 'array'
--                                     THEN l.raw_data -> 'Media' ELSE '[]'::jsonb END) AS raw_media
--        FROM mls_listings l
--       WHERE l.originating_system_name = 'carolina'
--         AND l.is_winner AND l.mlg_can_view
--         AND l.standard_status IN ('Active', 'Active Under Contract', 'Pending')
--         AND l.property_type NOT IN ('Residential Lease', 'Commercial Lease')
--         AND COALESCE(l.internet_entire_listing_display_yn, TRUE)
--         AND 'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::text[]))
--         AND l.media_count > 0
--         AND NOT EXISTS (SELECT 1 FROM mls_media m WHERE m.listing_key = l.listing_key)
--       ORDER BY 1;
-- 7. 145 Morgan St after the repair (expect 38 rows, all local_url = '' until
--    backfill-media copies them; the first priority run after the push should
--    list it):
--      SELECT count(*) AS rows, count(*) FILTER (WHERE local_url <> '') AS copied
--        FROM mls_media m JOIN mls_listings l USING (listing_key)
--       WHERE l.listing_id = 'CAR4447366';

-- 1. Attempts table ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.mls_media_fetch_attempts (
  listing_key     text        PRIMARY KEY,
  last_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_429_at     timestamptz,
  consecutive_429 integer     NOT NULL DEFAULT 0,
  retry_after     timestamptz NOT NULL
);

ALTER TABLE public.mls_media_fetch_attempts ENABLE ROW LEVEL SECURITY;
-- No policies. Supabase grants new public tables to anon and authenticated
-- by default, so revoke from them as well as PUBLIC.
REVOKE ALL ON TABLE public.mls_media_fetch_attempts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.mls_media_fetch_attempts TO service_role;

COMMENT ON TABLE public.mls_media_fetch_attempts IS
  'One row per listing mls-sync backfill-media fetched from MLS Grid (one media download per listing per hour; HTTP 429 within it). mls_media_backfill_queue skips a listing until retry_after: 70 minutes after a fetch, doubling per consecutive 429 up to 1120 minutes. Written by mls_media_record_fetch. Service role only.';

-- 2. Record one fetch ─────────────────────────────────────────────────────
-- A NULL p_got_429 counts as no 429. In the UPDATE, fa.* is the stored row,
-- so fa.consecutive_429 is the count before this fetch: the new count is
-- that + 1, and 2^(new count - 1) = 2^(old count), capped at 2^4 = 16.
CREATE OR REPLACE FUNCTION public.mls_media_record_fetch(p_listing_key text, p_got_429 boolean)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = public
AS $fn$
  INSERT INTO mls_media_fetch_attempts AS fa
    (listing_key, last_attempt_at, last_429_at, consecutive_429, retry_after)
  VALUES (
    p_listing_key,
    now(),
    CASE WHEN p_got_429 THEN now() END,
    CASE WHEN p_got_429 THEN 1 ELSE 0 END,
    now() + interval '70 minutes'
  )
  ON CONFLICT (listing_key) DO UPDATE
    SET last_attempt_at = now(),
        last_429_at     = CASE WHEN p_got_429 THEN now() ELSE fa.last_429_at END,
        consecutive_429 = CASE WHEN p_got_429 THEN fa.consecutive_429 + 1 ELSE 0 END,
        retry_after     = now() + interval '70 minutes'
                          * CASE WHEN p_got_429 THEN power(2, LEAST(fa.consecutive_429, 4)) ELSE 1 END;
$fn$;

COMMENT ON FUNCTION public.mls_media_record_fetch(text, boolean) IS
  'Records one backfill-media fetch of a listing from MLS Grid for the photo queue''s backoff: retry_after = now() + 70 min, or 70 min * 2^(consecutive 429s - 1) up to 1120 min after a 429. Service role only.';

REVOKE ALL ON FUNCTION public.mls_media_record_fetch(text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mls_media_record_fetch(text, boolean) TO service_role;

-- 3. Queue ───────────────────────────────────────────────────────────────
-- 20261222000056's definition, unchanged apart from the four predicates
-- marked "Backoff (20261223000010)".
CREATE OR REPLACE FUNCTION public.mls_media_backfill_queue(
  p_source text,
  p_limit int,
  p_priority int DEFAULT NULL
)
RETURNS TABLE (listing_key text, listing_id text)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public
AS $fn$
#variable_conflict use_column
DECLARE
  v_limit int := LEAST(GREATEST(COALESCE(p_limit, 40), 1), 500);
  v_keys text[];
  v_ids text[];
  v_left int;
BEGIN
  IF p_priority IS NOT NULL AND p_priority >= 1 THEN
    -- Priority: a card photo (order 0 or 1) has no copy. Newest first.
    RETURN QUERY
      SELECT l.listing_key, l.listing_id
      FROM mls_listings l
      WHERE l.originating_system_name = p_source
        AND l.is_winner = TRUE
        AND l.mlg_can_view = TRUE
        AND l.standard_status IN ('Active', 'Active Under Contract', 'Pending')
        AND l.property_type <> 'Residential Lease'
        AND l.property_type <> 'Commercial Lease'
        AND COALESCE(l.internet_entire_listing_display_yn, TRUE) = TRUE
        AND 'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::text[]))
        AND EXISTS (
          SELECT 1
          FROM mls_media c
          WHERE c.listing_key = l.listing_key
            AND c."order" IN (0, 1)
            AND (c.local_url = '' OR c.local_url IS NULL)
        )
        -- Backoff (20261223000010): not while the listing is inside MLS Grid's
        -- one-download-per-hour window or a 429 backoff.
        AND NOT EXISTS (
          SELECT 1
          FROM mls_media_fetch_attempts fa
          WHERE fa.listing_key = l.listing_key
            AND fa.retry_after > now()
        )
      ORDER BY l.modification_timestamp DESC
      LIMIT v_limit;
    RETURN;
  END IF;

  -- Fill, step a: Cory's own listings with a missing photo get a request,
  -- under the same 6-hour rule as request_listing_photos. The list_agent_key
  -- predicate is idx_mls_listings_cory_listings's, word for word.
  INSERT INTO mls_media_fill_requests (listing_key)
    SELECT l.listing_key
    FROM mls_listings l
    WHERE l.list_agent_key IN ('CAR216043691', '5a1ed2391811b917c5bbfbb992645538')
      AND l.originating_system_name = p_source
      AND l.is_winner = TRUE
      AND l.mlg_can_view = TRUE
      AND l.standard_status IN ('Active', 'Active Under Contract', 'Pending')
      AND l.property_type <> 'Residential Lease'
      AND l.property_type <> 'Commercial Lease'
      AND COALESCE(l.internet_entire_listing_display_yn, TRUE) = TRUE
      AND 'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::text[]))
      AND EXISTS (
        SELECT 1
        FROM mls_media m
        WHERE m.listing_key = l.listing_key
          AND (m.local_url = '' OR m.local_url IS NULL)
      )
  ON CONFLICT (listing_key) DO UPDATE
    SET requested_at = now(),
        request_count = mls_media_fill_requests.request_count + 1
    WHERE mls_media_fill_requests.requested_at < now() - interval '6 hours';

  -- Fill, step b: pending requests of this MLS that still pass the gates and
  -- still miss a photo. Cory's first, then oldest request first.
  -- Driven from the request table on purpose (20261222000056): the planner
  -- estimates the gated-winner set at ~6 rows (the gate predicates are
  -- correlated), so a plain join scanned every winner of the MLS and probed
  -- mls_media for each (6,265 Canopy probes, 5-8 s, statement timeout on
  -- 2026-12-22 23:16). The LIMITed subquery and the OFFSET 0 LATERAL keep the
  -- order: pending requests by idx_mls_media_fill_requests_pending, then one
  -- listing_key probe and one EXISTS probe per request. The newest 1000
  -- pending requests are considered per run: a request that can never be
  -- served (its listing got every photo from another pass, or left the
  -- gates) stays pending, so an oldest-first window would fill up with
  -- those; newest-first lets them age out. Order among the chosen stays
  -- Cory's first, then oldest.
  SELECT COALESCE(array_agg(q.listing_key ORDER BY q.cory, q.requested_at, q.listing_key), ARRAY[]::text[]),
         COALESCE(array_agg(q.listing_id ORDER BY q.cory, q.requested_at, q.listing_key), ARRAY[]::text[])
    INTO v_keys, v_ids
  FROM (
    SELECT r.listing_key, g.listing_id, r.requested_at, g.cory
    FROM (
      SELECT p.listing_key, p.requested_at
      FROM mls_media_fill_requests p
      WHERE p.served_at IS NULL OR p.served_at < p.requested_at
      ORDER BY p.requested_at DESC
      LIMIT 1000
    ) r
    CROSS JOIN LATERAL (
      SELECT l.listing_id,
             CASE WHEN l.list_agent_key IN ('CAR216043691', '5a1ed2391811b917c5bbfbb992645538')
                  THEN 0 ELSE 1 END AS cory
      FROM mls_listings l
      WHERE l.listing_key = r.listing_key
        AND l.originating_system_name = p_source
        AND l.is_winner = TRUE
        AND l.mlg_can_view = TRUE
        AND l.standard_status IN ('Active', 'Active Under Contract', 'Pending')
        AND l.property_type <> 'Residential Lease'
        AND l.property_type <> 'Commercial Lease'
        AND COALESCE(l.internet_entire_listing_display_yn, TRUE) = TRUE
        AND 'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::text[]))
        AND EXISTS (
          SELECT 1
          FROM mls_media m
          WHERE m.listing_key = l.listing_key
            AND (m.local_url = '' OR m.local_url IS NULL)
        )
        -- Backoff (20261223000010): a held listing's request stays pending and
        -- is served once retry_after has passed.
        AND NOT EXISTS (
          SELECT 1
          FROM mls_media_fetch_attempts fa
          WHERE fa.listing_key = l.listing_key
            AND fa.retry_after > now()
        )
      OFFSET 0
    ) g
    ORDER BY g.cory, r.requested_at, r.listing_key
    LIMIT v_limit
  ) q;

  IF cardinality(v_keys) > 0 THEN
    -- Served when returned, whether or not every photo then copies: a
    -- listing whose photos always fail comes back at most once per 6 hours.
    UPDATE mls_media_fill_requests r
      SET served_at = now()
      WHERE r.listing_key = ANY (v_keys);
    RETURN QUERY
      SELECT k.lk, k.lid
      FROM unnest(v_keys, v_ids) WITH ORDINALITY AS k(lk, lid, n)
      ORDER BY k.n;
  END IF;

  v_left := v_limit - cardinality(v_keys);
  IF v_left < 1 THEN
    RETURN;
  END IF;

  -- Fill, step c: the remaining slots from a random sample of 10x them, not
  -- every winner. (The LIMIT keeps the EXISTS from being pushed into the
  -- subquery.)
  RETURN QUERY
    SELECT s.listing_key, s.listing_id
    FROM (
      SELECT l.listing_key, l.listing_id
      FROM mls_listings l
      WHERE l.originating_system_name = p_source
        AND l.is_winner = TRUE
        AND l.mlg_can_view = TRUE
        AND l.standard_status IN ('Active', 'Active Under Contract', 'Pending')
        AND l.property_type <> 'Residential Lease'
        AND l.property_type <> 'Commercial Lease'
        AND COALESCE(l.internet_entire_listing_display_yn, TRUE) = TRUE
        AND 'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::text[]))
        AND l.listing_key <> ALL (v_keys)
      ORDER BY random()
      LIMIT v_left * 10
    ) s
    WHERE EXISTS (
      SELECT 1
      FROM mls_media m
      WHERE m.listing_key = s.listing_key
        AND (m.local_url = '' OR m.local_url IS NULL)
    )
    -- Backoff (20261223000010): outside the sample like the EXISTS, so only
    -- the sampled rows are probed.
    AND NOT EXISTS (
      SELECT 1
      FROM mls_media_fetch_attempts fa
      WHERE fa.listing_key = s.listing_key
        AND fa.retry_after > now()
    )
    LIMIT v_left;
  IF FOUND THEN
    RETURN;
  END IF;

  -- Fill, step d: the sample found nothing (few listings left to fill), so
  -- probe every winner. Cheap by then: most probes miss.
  RETURN QUERY
    SELECT l.listing_key, l.listing_id
    FROM mls_listings l
    WHERE l.originating_system_name = p_source
      AND l.is_winner = TRUE
      AND l.mlg_can_view = TRUE
      AND l.standard_status IN ('Active', 'Active Under Contract', 'Pending')
      AND l.property_type <> 'Residential Lease'
      AND l.property_type <> 'Commercial Lease'
      AND COALESCE(l.internet_entire_listing_display_yn, TRUE) = TRUE
      AND 'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::text[]))
      AND l.listing_key <> ALL (v_keys)
      AND EXISTS (
        SELECT 1
        FROM mls_media m
        WHERE m.listing_key = l.listing_key
          AND (m.local_url = '' OR m.local_url IS NULL)
      )
      -- Backoff (20261223000010): same rule as the priority branch.
      AND NOT EXISTS (
        SELECT 1
        FROM mls_media_fetch_attempts fa
        WHERE fa.listing_key = l.listing_key
          AND fa.retry_after > now()
      )
    ORDER BY random()
    LIMIT v_left;
END;
$fn$;

-- CREATE OR REPLACE keeps the grants; restated so this file stands alone.
REVOKE ALL ON FUNCTION public.mls_media_backfill_queue(text, int, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mls_media_backfill_queue(text, int, int) TO service_role;

-- 4. One-time repair ───────────────────────────────────────────────────────
-- Public Canopy winners with photos in the feed (media_count > 0) and no
-- mls_media row get rows rebuilt from the stored feed record, mapped as
-- syncProperties maps a record's Media:
--   media_key         MediaKey, else listing_key || '-' || index (0-based)
--   media_url         MediaURL, else ''
--   local_url         ''
--   media_type        MimeType, else 'image/jpeg'
--   media_category    MediaCategory, else 'Photo'
--   short_description ShortDescription, else ''
--   "order"           Order, else index
--   image_width/height ImageWidth/ImageHeight, else NULL (0 too, as || null)
--   modification_timestamp  the photo's ModificationTimestamp, else the
--                     listing's (the sync's record.ModificationTimestamp)
-- Number and timestamp fields are cast only when they look like one, so an
-- odd raw value falls back instead of failing the migration. Gates: the
-- queue's, word for word. backfill-media rebuilds these rows from the live
-- feed when it copies the listing; they only have to put it back in the
-- queue.
DO $repair$
DECLARE
  v_rows         bigint;
  v_listings     bigint;
  v_repaired     text;
  v_no_raw       bigint;
  v_no_raw_ids   text;
  v_conflict     bigint;
  v_conflict_ids text;
BEGIN
  WITH candidates AS (
    SELECT l.listing_key,
           l.listing_id,
           l.modification_timestamp,
           CASE WHEN jsonb_typeof(l.raw_data -> 'Media') = 'array'
                THEN l.raw_data -> 'Media' ELSE '[]'::jsonb END AS media
    FROM mls_listings l
    WHERE l.originating_system_name = 'carolina'
      AND l.is_winner = TRUE
      AND l.mlg_can_view = TRUE
      AND l.standard_status IN ('Active', 'Active Under Contract', 'Pending')
      AND l.property_type <> 'Residential Lease'
      AND l.property_type <> 'Commercial Lease'
      AND COALESCE(l.internet_entire_listing_display_yn, TRUE) = TRUE
      AND 'IDX' = ANY(COALESCE(l.mlg_can_use, ARRAY['IDX']::text[]))
      AND l.media_count > 0
      AND NOT EXISTS (
        SELECT 1
        FROM mls_media x
        WHERE x.listing_key = l.listing_key
      )
  ),
  inserted AS (
    INSERT INTO mls_media (
      listing_key, media_key, media_url, local_url, media_type, media_category,
      short_description, "order", image_width, image_height, modification_timestamp
    )
    SELECT c.listing_key,
           COALESCE(NULLIF(e.m ->> 'MediaKey', ''), c.listing_key || '-' || (e.n - 1)),
           COALESCE(e.m ->> 'MediaURL', ''),
           '',
           COALESCE(NULLIF(e.m ->> 'MimeType', ''), 'image/jpeg'),
           COALESCE(NULLIF(e.m ->> 'MediaCategory', ''), 'Photo'),
           COALESCE(e.m ->> 'ShortDescription', ''),
           CASE WHEN jsonb_typeof(e.m -> 'Order') = 'number'
                THEN (e.m ->> 'Order')::numeric::int
                ELSE (e.n - 1)::int END,
           CASE WHEN jsonb_typeof(e.m -> 'ImageWidth') = 'number'
                THEN NULLIF((e.m ->> 'ImageWidth')::numeric::int, 0) END,
           CASE WHEN jsonb_typeof(e.m -> 'ImageHeight') = 'number'
                THEN NULLIF((e.m ->> 'ImageHeight')::numeric::int, 0) END,
           COALESCE(
             CASE WHEN e.m ->> 'ModificationTimestamp' ~ '^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}'
                  THEN (e.m ->> 'ModificationTimestamp')::timestamptz END,
             c.modification_timestamp)
    FROM candidates c
    CROSS JOIN LATERAL jsonb_array_elements(c.media) WITH ORDINALITY AS e(m, n)
    WHERE jsonb_typeof(e.m) = 'object'
    ON CONFLICT (media_key) DO NOTHING
    RETURNING listing_key
  ),
  per_listing AS (
    SELECT c.listing_id,
           jsonb_array_length(c.media) AS raw_n,
           count(i.listing_key) AS ins_n
    FROM candidates c
    LEFT JOIN inserted i ON i.listing_key = c.listing_key
    GROUP BY c.listing_key, c.listing_id, jsonb_array_length(c.media)
  )
  SELECT COALESCE(sum(p.ins_n), 0),
         count(*) FILTER (WHERE p.ins_n > 0),
         string_agg(p.listing_id || ' (' || p.ins_n || ')', ', ' ORDER BY p.listing_id) FILTER (WHERE p.ins_n > 0),
         count(*) FILTER (WHERE p.raw_n = 0),
         string_agg(p.listing_id, ', ' ORDER BY p.listing_id) FILTER (WHERE p.raw_n = 0),
         count(*) FILTER (WHERE p.raw_n > 0 AND p.ins_n = 0),
         string_agg(p.listing_id, ', ' ORDER BY p.listing_id) FILTER (WHERE p.raw_n > 0 AND p.ins_n = 0)
    INTO v_rows, v_listings, v_repaired, v_no_raw, v_no_raw_ids, v_conflict, v_conflict_ids
  FROM per_listing p;

  RAISE NOTICE 'mls_media repair: inserted % rows for % Canopy listings: %',
    v_rows, v_listings, COALESCE(v_repaired, 'none');
  RAISE NOTICE 'mls_media repair: skipped % listings with no raw Media: %',
    v_no_raw, COALESCE(v_no_raw_ids, 'none');
  IF v_conflict > 0 THEN
    RAISE NOTICE 'mls_media repair: % listings got no row, every MediaKey already belongs to another row: %',
      v_conflict, v_conflict_ids;
  END IF;
END
$repair$;

NOTIFY pgrst, 'reload schema';
