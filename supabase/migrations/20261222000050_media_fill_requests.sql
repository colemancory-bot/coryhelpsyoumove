-- On-demand gallery fill: a visitor who opens a listing whose gallery is not
-- fully copied to R2 moves that listing to the front of the fill pass, and
-- Cory's own listings always go first (follow-up to 20261222000040).
--
-- WHY
--   Displayed MLS photos come only from R2 (mls_media.local_url). The fill
--   pass copies whole galleries in random order (on 2026-12-22: 10 CSAR
--   listings every 20 minutes, 5 Canopy listings an hour), so a listing a
--   buyer is looking at right now can wait days for its gallery while the
--   pass copies listings nobody opens. Cory's own listings wait in the same
--   shuffle.
--
-- WHAT
--   1. public.mls_media_fill_requests: one row per listing someone asked to
--      fill (listing_key, requested_at, served_at, request_count). No FK, so
--      a listing that leaves the feed never blocks a sync delete; the queue
--      re-checks the gates on every read. RLS on with no policies, nothing
--      for anon or authenticated: only the two functions below and
--      service_role touch it. A request is pending while served_at IS NULL
--      OR served_at < requested_at (partial index on exactly that).
--   2. public.request_listing_photos(p_listing_key) -> boolean, for anon and
--      authenticated (app.js calls it once per listing open, only when a
--      photo row has no local_url). SECURITY DEFINER, so it repeats the
--      queue's row gates itself: only a public winner (the same gates as
--      mls_media_backfill_queue) with at least one mls_media row lacking
--      local_url gets a row. Rate limit: a listing's row is written at most
--      once per 6 hours (ON CONFLICT ... WHERE requested_at < now() - 6 h),
--      however many visitors open it. Returns whether a row was written.
--      Cost for anon (statement_timeout 3 s): one mls_listings primary key
--      probe, one probe of idx_mls_media_no_local_url (the EXISTS predicate
--      is that index's predicate, word for word), one small upsert.
--   3. idx_mls_listings_cory_listings: a partial index of Cory's listings
--      (list_agent_key IN ('CAR216043691', '5a1ed2391811b917c5bbfbb992645538'),
--      his Canopy and CSAR agent keys; about 11 live winners on 2026-12-22).
--      mls_listings (43k rows, 236 MB) has no agent index. A query that wants
--      this index must repeat the predicate literally, values in this order.
--   4. mls_media_backfill_queue: same signature, return type, VOLATILE,
--      SECURITY INVOKER, search_path, limit clamp (1..500) and
--      service_role-only grants as 20261222000040. The priority branch
--      (p_priority >= 1) is unchanged. The fill branch (p_priority NULL or
--      < 1) now does DML (VOLATILE already) and runs in this order:
--      a. Cory's gated listings with a missing photo get a request row (or a
--         refresh), through the partial index, under the same 6-hour rule.
--      b. Pending requests of this MLS that still pass the gates and still
--         miss a photo: Cory's first, then oldest requested_at, up to the
--         limit. Each is marked served (served_at = now()) when it is
--         returned, so a listing whose photos always fail costs at most one
--         fill slot per 6 hours.
--      c. The remaining slots (limit minus b) come from 20261222000040's
--         random sample (10x the slots, falling back to every winner only
--         when the sample finds none), never repeating a listing b returned.
--      Rows come back in that order; both edge functions process the queue
--      in the order returned, so requested listings are copied first.
--   No edge function changes: mls-sync and navica-sync already call the
--   queue with p_priority NULL in fill mode and copy every missing photo of
--   each returned listing (navica-sync: until its budgetMs runs out, in
--   queue order).
--
-- DEPLOY
--   1. Build the Cory index by hand first, so it never blocks the sync
--      writers. CONCURRENTLY cannot run inside a transaction (so not in a
--      migration), and it must not hit a statement timeout. In one psql
--      session:
--        SET statement_timeout = 0;
--        CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mls_listings_cory_listings
--          ON public.mls_listings (listing_key)
--          WHERE list_agent_key IN ('CAR216043691', '5a1ed2391811b917c5bbfbb992645538');
--        SELECT indisvalid FROM pg_index
--          WHERE indexrelid = 'public.idx_mls_listings_cory_listings'::regclass;
--      indisvalid must be true. A failed or cancelled CONCURRENTLY build
--      leaves an INVALID index under this name; drop it with
--      DROP INDEX CONCURRENTLY public.idx_mls_listings_cory_listings; and
--      build it again.
--   2. Then `supabase db push`. Section 3 below builds the index only when it
--      is missing (a fresh database), so on prod it takes no lock on
--      mls_listings, and it stops the migration if the index is INVALID.
--      If PR #133's migration 20261222000030 has not been pushed by then,
--      pushing it afterwards needs `supabase db push --include-all` (it sorts
--      before this one).
--   3. Only then deploy the frontend (app.js calls request_listing_photos).
--      Before this migration is live that RPC call 404s; app.js ignores the
--      error, but every listing open with a missing photo would log a failed
--      request.
--
-- Idempotent: CREATE TABLE / INDEX IF NOT EXISTS, CREATE OR REPLACE, the
-- Cory index guard, and the grants restated.

-- 1. Request table ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.mls_media_fill_requests (
  listing_key   text        PRIMARY KEY,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  served_at     timestamptz,
  request_count int         NOT NULL DEFAULT 1
);

-- Pending requests only: the fill branch reads these every run, and served
-- rows (one per listing ever requested) stay for the 6-hour rule.
CREATE INDEX IF NOT EXISTS idx_mls_media_fill_requests_pending
  ON public.mls_media_fill_requests (requested_at)
  WHERE served_at IS NULL OR served_at < requested_at;

ALTER TABLE public.mls_media_fill_requests ENABLE ROW LEVEL SECURITY;
-- No policies. Supabase grants new public tables to anon and authenticated
-- by default, so revoke from them as well as PUBLIC.
REVOKE ALL ON TABLE public.mls_media_fill_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.mls_media_fill_requests TO service_role;

COMMENT ON TABLE public.mls_media_fill_requests IS
  'Listings to copy to R2 ahead of the shuffled fill pass (visitor opens via request_listing_photos, and Cory''s own listings). Pending while served_at IS NULL OR served_at < requested_at. Written at most once per listing per 6 hours. Service role only.';

-- 2. Visitor request RPC ───────────────────────────────────────────────
-- Gates: word for word the queue's (20261222000020 / 20261222000040), which
-- are the rows the public winners policy shows. SECURITY DEFINER bypasses
-- RLS, so a listing anon cannot read gets no row and the call returns false,
-- the same answer as for a key that does not exist.
CREATE OR REPLACE FUNCTION public.request_listing_photos(p_listing_key text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_written int;
BEGIN
  IF p_listing_key IS NULL OR p_listing_key = '' OR length(p_listing_key) > 64 THEN
    RETURN FALSE;
  END IF;

  INSERT INTO mls_media_fill_requests (listing_key)
    SELECT l.listing_key
    FROM mls_listings l
    WHERE l.listing_key = p_listing_key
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

  GET DIAGNOSTICS v_written = ROW_COUNT;
  RETURN v_written > 0;
END;
$fn$;

COMMENT ON FUNCTION public.request_listing_photos(text) IS
  'Asks the fill pass to copy one public listing''s whole gallery to R2 next. Only a public winner (the backfill queue''s gates) with a photo lacking local_url is accepted, at most once per 6 hours. Returns whether a request row was written.';

-- Supabase grants EXECUTE on new public functions to anon and authenticated
-- by default; restated explicitly, with PUBLIC revoked.
REVOKE ALL ON FUNCTION public.request_listing_photos(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.request_listing_photos(text) TO anon, authenticated, service_role;

-- 3. Cory's listings index ─────────────────────────────────────────────
DO $$
DECLARE
  v_valid boolean;
BEGIN
  SELECT i.indisvalid INTO v_valid
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'idx_mls_listings_cory_listings';

  IF v_valid IS NULL THEN
    CREATE INDEX idx_mls_listings_cory_listings
      ON public.mls_listings (listing_key)
      WHERE list_agent_key IN ('CAR216043691', '5a1ed2391811b917c5bbfbb992645538');
  ELSIF NOT v_valid THEN
    RAISE EXCEPTION 'idx_mls_listings_cory_listings is INVALID (a failed CREATE INDEX CONCURRENTLY). Run DROP INDEX CONCURRENTLY public.idx_mls_listings_cory_listings; build it again, then retry.';
  END IF;
END
$$;

-- 4. Queue ─────────────────────────────────────────────────────────────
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
  SELECT COALESCE(array_agg(q.listing_key ORDER BY q.cory, q.requested_at, q.listing_key), ARRAY[]::text[]),
         COALESCE(array_agg(q.listing_id ORDER BY q.cory, q.requested_at, q.listing_key), ARRAY[]::text[])
    INTO v_keys, v_ids
  FROM (
    SELECT r.listing_key, l.listing_id, r.requested_at,
           CASE WHEN l.list_agent_key IN ('CAR216043691', '5a1ed2391811b917c5bbfbb992645538')
                THEN 0 ELSE 1 END AS cory
    FROM mls_media_fill_requests r
    JOIN mls_listings l ON l.listing_key = r.listing_key
    WHERE (r.served_at IS NULL OR r.served_at < r.requested_at)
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
    ORDER BY cory, r.requested_at, r.listing_key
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
    ORDER BY random()
    LIMIT v_left;
END;
$fn$;

-- CREATE OR REPLACE keeps the grants; restated so this file stands alone.
REVOKE ALL ON FUNCTION public.mls_media_backfill_queue(text, int, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mls_media_backfill_queue(text, int, int) TO service_role;

NOTIFY pgrst, 'reload schema';
