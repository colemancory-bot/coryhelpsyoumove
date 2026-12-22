-- Fill queue: drive the on-demand request step from the request table
-- (follow-up to 20261222000050_media_fill_requests.sql).
--
-- WHY: the first Canopy fill run after 20261222000050 (2026-12-22 23:16 UTC)
-- failed with "canceling statement due to statement timeout". Step b joined
-- mls_media_fill_requests to mls_listings; the planner estimated the gated
-- Canopy winners at 6 rows (correlated gate predicates multiply down), so it
-- scanned all 6,265 of them through idx_mls_listings_search_gated_by_city and
-- probed idx_mls_media_no_local_url for each before looking at the 6 pending
-- requests: 5.2 s in EXPLAIN ANALYZE, over the 8 s PostgREST limit under
-- load. CSAR (2,659 winners, hot pages) took 43 ms with the same plan.
--
-- WHAT: CREATE OR REPLACE mls_media_backfill_queue with only step b
-- rewritten: a LIMITed subquery of pending requests (newest 1000, by a
-- backward scan of idx_mls_media_fill_requests_pending) CROSS JOIN LATERAL a per-request
-- listing lookup with OFFSET 0, so neither side is flattened and the plan is
-- a nested loop driven by the requests. Same gates, same order (Cory's
-- first, then oldest), same served marking. EXPLAIN ANALYZE on production
-- for 'carolina' with 6 pending requests: 10.5 ms. Everything else is
-- 20261222000050's function word for word: signature, return type,
-- VOLATILE, SECURITY INVOKER, search_path, limit clamp, priority branch,
-- steps a, c and d, grants.
--
-- DEPLOY: supabase db push. No index or lock work.

-- Queue ─────────────────────────────────────────────────────────────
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
