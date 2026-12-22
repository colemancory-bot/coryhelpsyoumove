-- Faster photo backfill queue (follow-up to 20261222000020).
--
-- WHY
--   On 2026-12-22 the Canopy priority run at 00:42 UTC copied nothing: its
--   queue RPC hit the 8 s statement_timeout that PostgREST sessions inherit
--   from the authenticator role ("[Backfill] queue RPC error: canceling
--   statement due to statement timeout"). The priority branch decided
--   "missing a cover" by sorting each winner's mls_media rows: an index scan
--   plus a heap fetch per row, about 26k buffers for Canopy's 6,300 winners.
--   mls_media is 339 MB of heap plus 300 MB of indexes on a 1 GB instance, so
--   a cold run read thousands of those pages from disk (1.9 s with 2,976 reads
--   measured right after, and over 8 s at 00:42). The fill branch probed every
--   winner too (about 23k buffers, 5,800 heap fetches).
--
-- WHAT
--   1. idx_mls_media_cover_missing: a partial index of the card photos
--      (order 0 or 1) that have no R2 copy yet (46,721 rows on 2026-12-22,
--      about 2 MB). A listing whose card photos are copied has no entry, so
--      probing it is a miss on a small, cached index with no heap fetch.
--   2. mls_media_backfill_queue becomes plpgsql with one static query per
--      mode, so neither plan carries an OR over the parameters:
--      - Priority (p_priority >= 1): public winners with a card photo
--        (order 0 or 1) missing its copy, newest first. Order 0, else 1, is
--        the photo search_listings and home_featured pick for the card. The
--        EXISTS predicate is the new index's predicate, word for word, so the
--        planner can prove it and use the index. p_priority's value only
--        selects this mode; it no longer sets how many photos count.
--      - Fill (p_priority NULL or < 1): a random sample of 10x the limit of
--        public winners, keeping those with any photo missing, so a run can
--        return fewer than the limit as the backlog thins. Only when the
--        sample finds none does it probe every winner. Still shuffled, so
--        photos that always fail cannot hold its slots.
--   The gates, ordering in priority mode, limit clamp (1..500), return type,
--   VOLATILE, SECURITY INVOKER and service_role-only grants are unchanged.
--
-- COVER WINDOW AGREEMENT
--   The edge functions' priority download window is the first maxPhotos
--   photos by order (mls-sync coverKeys, navica-sync
--   selectBackfillCandidates), and both priority crons send maxPhotos 2.
--   Measured on prod 2026-12-22: every Canopy listing's photos start at order
--   0, every CSAR listing's at order 1, and no listing has more than two rows
--   with order 0 or 1. So with maxPhotos >= 2 the missing card row is always
--   inside the window of any listing this queue picks. No edge function
--   changes. With maxPhotos 1, a Canopy listing whose order 0 is copied but
--   order 1 is not would be picked and get nothing downloaded, run after run;
--   keep the priority crons at 2 or more. A card photo whose download keeps
--   failing keeps its listing in the priority queue (newest first), as it did
--   under 20261222000020.
--
-- DEPLOY
--   1. Build the index by hand first, so it never blocks the sync writers.
--      CONCURRENTLY cannot run inside a transaction (so not in a migration),
--      and it must not hit a statement timeout. In one psql session:
--        SET statement_timeout = 0;
--        CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mls_media_cover_missing
--          ON public.mls_media (listing_key)
--          WHERE "order" IN (0, 1) AND (local_url = '' OR local_url IS NULL);
--        SELECT indisvalid FROM pg_index
--          WHERE indexrelid = 'public.idx_mls_media_cover_missing'::regclass;
--      indisvalid must be true. A failed or cancelled CONCURRENTLY build
--      leaves an INVALID index under this name; drop it with
--      DROP INDEX CONCURRENTLY public.idx_mls_media_cover_missing; and build
--      it again.
--   2. Then `supabase db push`. Step 1 below builds the index only when it is
--      missing (a fresh database), so on prod it takes no lock on mls_media:
--      a plain CREATE INDEX IF NOT EXISTS would hold a SHARE lock on the table
--      until the migration commits even when the index exists. It stops the
--      migration if the index is INVALID instead of keeping it silently.

-- 1. Index ──────────────────────────────────────────────────────────────
DO $$
DECLARE
  v_valid boolean;
BEGIN
  SELECT i.indisvalid INTO v_valid
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'idx_mls_media_cover_missing';

  IF v_valid IS NULL THEN
    CREATE INDEX idx_mls_media_cover_missing
      ON public.mls_media (listing_key)
      WHERE "order" IN (0, 1) AND (local_url = '' OR local_url IS NULL);
  ELSIF NOT v_valid THEN
    RAISE EXCEPTION 'idx_mls_media_cover_missing is INVALID (a failed CREATE INDEX CONCURRENTLY). Run DROP INDEX CONCURRENTLY public.idx_mls_media_cover_missing; build it again, then retry.';
  END IF;
END
$$;

-- 2. Queue ──────────────────────────────────────────────────────────────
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

  -- Fill, step 1: probe a random sample of 10x the limit, not every winner.
  -- (The LIMIT keeps the EXISTS from being pushed into the subquery.)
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
      ORDER BY random()
      LIMIT v_limit * 10
    ) s
    WHERE EXISTS (
      SELECT 1
      FROM mls_media m
      WHERE m.listing_key = s.listing_key
        AND (m.local_url = '' OR m.local_url IS NULL)
    )
    LIMIT v_limit;
  IF FOUND THEN
    RETURN;
  END IF;

  -- Fill, step 2: the sample found nothing (few listings left to fill), so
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
      AND EXISTS (
        SELECT 1
        FROM mls_media m
        WHERE m.listing_key = l.listing_key
          AND (m.local_url = '' OR m.local_url IS NULL)
      )
    ORDER BY random()
    LIMIT v_limit;
END;
$fn$;

-- CREATE OR REPLACE keeps the grants; restated so this file stands alone.
REVOKE ALL ON FUNCTION public.mls_media_backfill_queue(text, int, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mls_media_backfill_queue(text, int, int) TO service_role;
