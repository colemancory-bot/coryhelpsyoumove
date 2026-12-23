-- Cross-MLS dedup winner: among the rows the site shows, prefer the twin
-- whose photos are already saved on R2, but only when that cannot change
-- the price or status the site shows.
--
-- ┌─ APPLYING ─────────────────────────────────────────────────────────────┐
-- │ Needs Cory's explicit OK. Apply between crons at :34-:36 UTC: the :33  │
-- │ dedup link job takes milliseconds, the other minutes have sync or      │
-- │ photo jobs. Check the schedule first:                                  │
-- │     SELECT jobname, schedule FROM cron.job ORDER BY 2;                 │
-- │ Nothing to deploy first: the sync functions and dedup.ts are           │
-- │ unchanged.                                                             │
-- │                                                                        │
-- │ Production has migrations this branch does not. Copy them into         │
-- │ supabase/migrations before the push (git show origin/<branch>:<path>): │
-- │   20260824000001_chat_conversations.sql                                │
-- │   20260824000002_chat_conversation_upsert_rpc.sql                      │
-- │       from origin/feat/chat-lead-capture                               │
-- │   20261209000001_search_covering_indexes.sql                           │
-- │       from origin/perf/search-listings-cold-cache                      │
-- │   plus anything newer that this lists as remote-only:                  │
-- │     supabase migration list --remote=kzaabnnwjupjqvydiqlz              │
-- │ Then:                                                                  │
-- │     supabase db push --remote=kzaabnnwjupjqvydiqlz --dry-run           │
-- │ It must list only this file. Then the same without --dry-run.          │
-- │ Never `supabase migration repair`. Delete the copies afterwards.       │
-- │                                                                        │
-- │ Timing: apply before about 2026-12-23 23:32 UTC. That is when the 24 h │
-- │ grace runs out for the 5 rows 20261222000060 demoted that this file    │
-- │ elects again; until then they still have their saved photos. After     │
-- │ it, the cleanup worker deletes those copies and the 5 groups simply    │
-- │ stay as they are.                                                      │
-- │                                                                        │
-- │ The recalc pass at the end re-elects the ~718 groups that show 2+      │
-- │ rows and changes about 11 winners, so no VACUUM is needed afterwards.  │
-- └────────────────────────────────────────────────────────────────────────┘
--
-- ── Why ───────────────────────────────────────────────────────────────────
-- 20261222000060 merged 65 cross-MLS twins into their partner's group. In
-- 9 groups the site shows, the elected row had fewer photos saved on R2
-- than the twin it beat:
--   CAR4414613 (8 of 48 saved)  beat 26048401 (76 of 76)
--   26046862   (2 of 28 saved)  beat CAR4353051 (39 of 39)
-- Both twins had the same quality_score, so recency decided, and the copy
-- jobs only fill winners. Until they catch up the listing shows a few
-- photos, and after the 24 h grace the cleanup worker deletes the loser's
-- full set.
--
-- ── Rule ──────────────────────────────────────────────────────────────────
-- Shown tier (mlg_can_view, and Active / Pending / Active Under Contract):
--   1. leases last                                            (unchanged)
--   2. quality_score DESC                                     (unchanged)
--   3. agrees DESC: same list_price and standard_status as the row the
--      old order elects from the same (lease, quality_score) bucket, that
--      is the first one by modification_timestamp DESC NULLS LAST,
--      media_count DESC, listing_key ASC. A stale price or status never
--      wins: 1124 Skyland (20260521000008, CSAR $239k vs the fresher Canopy
--      $229k, same quality) still elects the fresher row.
--   4. saved photos DESC: mls_media rows with a non-empty local_url. Read
--      only when the shown tier has 2+ rows; most groups are one row, and
--      the recalc runs on every sync upsert.
--   5. modification_timestamp DESC NULLS LAST, media_count DESC,
--      listing_key ASC                                        (unchanged)
-- Because of 1-3 the elected row always has the lease flag, quality_score,
-- price and status of the row the old order elects; only which twin
-- carries them can change. The fallback tier (no shown row) and everything
-- after the election are unchanged: photos are not considered there.
--
-- ── Measured (production, read-only, 2026-12-22 ~23:50 UTC) ──────────────
-- 718 groups have 2+ shown rows (1,491 rows). The new order changes 11
-- winners:
--   * all 11 to a twin with more saved photos: +190 photos shown right away
--   * 0 with a different price or status, 0 with a lower quality_score
--   * 5 of the 11 are pairs linked by 20261222000060
--   * 10 go CSAR -> Canopy, 1 Canopy -> CSAR
--   * in all 11 the elected row is the older one and agrees on price and
--     status
-- Trade-off: in 2 of the 11 the elected twin has fewer photos in its MLS
-- (64 -> 48, 18 -> 15). In general a twin with 10 of 10 saved keeps
-- beating a twin with 0 of 40 for as long as both agree on price and
-- status, because a loser never gets copies.
-- 4 of the 9 groups in Why do not change: their Canopy twin has
-- mlg_can_view = false (Canopy IDX rules), so the site cannot show it.
-- Rejected variant, saved photos before quality_score: 21 changes, 8 with a
-- different price, 10 with a lower quality_score.
--
-- ── Why it does not flip back and forth ──────────────────────────────────
-- Only winners get photos copied, and a row that loses has its copies
-- deleted after the 24 h grace, so the winner's lead in saved photos only
-- grows. The recalc trigger does not watch mls_media: the saved-photo count
-- is read only when a sync writes a row of the group, never because a copy
-- job saved a photo. So no churn.
--
-- ── Undo ──────────────────────────────────────────────────────────────────
-- Re-run the CREATE OR REPLACE FUNCTION mls_recalc_winner block from
-- 20261222000001 (section 4), then the recalc DO block at the end of this
-- file. Rows that lose in the undo keep their copies for the 24 h grace.
--
-- ── Verification (after applying, expect 0 each) ─────────────────────────
-- 1. Groups with more than one winner:
--      SELECT count(*) FROM (SELECT address_group_key FROM mls_listings
--       WHERE is_winner GROUP BY 1 HAVING count(*) > 1) d;
-- 2. Non-empty groups with no winner:
--      SELECT count(*) FROM (SELECT address_group_key FROM mls_listings
--       WHERE address_group_key <> '' GROUP BY 1 HAVING NOT bool_or(is_winner)) z;
-- 3. Stored keys that differ from the SQL function, linked rows skipped:
--      SELECT count(*) FROM mls_listings WHERE address_group_key IS NOT NULL
--        AND address_group_key <> mls_address_group_key(street_number, street_name,
--          street_suffix, unit_number, city, lot_size_acres, lot_size_square_feet,
--          property_type, property_sub_type)
--        AND listing_key NOT IN (SELECT listing_key FROM mls_dedup_links);
-- 4. Linked rows that are not in their partner's group:
--      SELECT count(*) FROM mls_dedup_links dl
--        JOIN mls_listings l ON l.listing_key = dl.listing_key
--        JOIN mls_listings p ON p.listing_key = dl.partner_listing_key
--       WHERE l.address_group_key IS DISTINCT FROM p.address_group_key;
-- 5. Shown groups whose winner is not the row the new order puts first:
--      SELECT count(*) FROM (
--        SELECT DISTINCT ON (r.address_group_key) r.address_group_key, r.is_winner
--          FROM (
--            SELECT s.*,
--                   s.list_price IS NOT DISTINCT FROM first_value(s.list_price) OVER b
--                     AND s.standard_status = first_value(s.standard_status) OVER b AS agrees
--              FROM (SELECT address_group_key, listing_key, is_winner, list_price,
--                           standard_status, quality_score, modification_timestamp, media_count,
--                           coalesce(property_type IN ('Residential Lease', 'Commercial Lease'), false) AS lease
--                      FROM mls_listings
--                     WHERE address_group_key <> '' AND mlg_can_view = true
--                       AND standard_status IN ('Active', 'Pending', 'Active Under Contract')) s
--            WINDOW b AS (PARTITION BY s.address_group_key, s.lease, s.quality_score
--                         ORDER BY s.modification_timestamp DESC NULLS LAST,
--                                  s.media_count DESC, s.listing_key ASC)
--          ) r
--         ORDER BY r.address_group_key, r.lease, r.quality_score DESC, r.agrees DESC,
--                  (SELECT count(*) FROM mls_media m
--                    WHERE m.listing_key = r.listing_key AND m.local_url <> '') DESC,
--                  r.modification_timestamp DESC NULLS LAST, r.media_count DESC, r.listing_key
--      ) t WHERE NOT t.is_winner;
--    A non-zero result later can also mean a sync wrote the group while the
--    query ran, or the winner's photos were replaced in its MLS after its
--    last election (new photos start with no copy); the next write to the
--    group settles it either way.

SET lock_timeout = '30s';
SET statement_timeout = '10min';


-- ── 1. Winner recalculation ───────────────────────────────────────────────
-- Same as 20261222000001 except the shown tier's order (see Rule above).
-- SECURITY INVOKER as before: admin edits run the trigger as authenticated.
-- No lock: if mls-sync and navica-sync write twins of one group in the same
-- instant, each transaction can elect without seeing the other's row and
-- both rows end up winners. That is rare (the two feeds run on different
-- crons) and the next write to either row fixes it.

CREATE OR REPLACE FUNCTION mls_recalc_winner(grp text)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  new_winner_key text;
BEGIN
  IF grp IS NULL OR grp = '' THEN
    RETURN;
  END IF;

  -- agrees: same price and status as the first row of the same (lease,
  -- quality_score) bucket in the old order. saved photos: read only when
  -- there is a choice to make (n_shown > 1).
  SELECT c.listing_key
    INTO new_winner_key
    FROM (
      SELECT s.*,
             count(*) OVER () AS n_shown,
             (s.list_price IS NOT DISTINCT FROM first_value(s.list_price) OVER bucket
              AND s.standard_status = first_value(s.standard_status) OVER bucket) AS agrees
        FROM (
          SELECT listing_key,
                 list_price,
                 standard_status,
                 quality_score,
                 modification_timestamp,
                 media_count,
                 coalesce(property_type IN ('Residential Lease', 'Commercial Lease'), false) AS is_lease
            FROM mls_listings
           WHERE address_group_key = grp
             AND mlg_can_view = true
             AND standard_status IN ('Active', 'Pending', 'Active Under Contract')
        ) s
      WINDOW bucket AS (PARTITION BY s.is_lease, s.quality_score
                        ORDER BY s.modification_timestamp DESC NULLS LAST,
                                 s.media_count DESC,
                                 s.listing_key ASC)
    ) c
   ORDER BY c.is_lease ASC,
            c.quality_score DESC,
            c.agrees DESC,
            CASE WHEN c.n_shown > 1 THEN
              (SELECT count(*)
                 FROM mls_media m
                WHERE m.listing_key = c.listing_key
                  AND m.local_url <> '')
            END DESC NULLS LAST,
            c.modification_timestamp DESC NULLS LAST,
            c.media_count DESC,
            c.listing_key ASC
   LIMIT 1;

  IF new_winner_key IS NULL THEN
    SELECT listing_key
      INTO new_winner_key
      FROM mls_listings
     WHERE address_group_key = grp
     ORDER BY coalesce(property_type IN ('Residential Lease', 'Commercial Lease'), false) ASC,
              quality_score DESC,
              modification_timestamp DESC NULLS LAST,
              media_count DESC,
              listing_key ASC
     LIMIT 1;
  END IF;

  -- Empty group (its last row moved away or was deleted).
  IF new_winner_key IS NULL THEN
    RETURN;
  END IF;

  -- Demote EVERY other winner in the group, not just one, and queue each
  -- for R2 cleanup with the usual 24h grace. The cleanup worker skips any
  -- that win again before the grace runs out.
  WITH demoted AS (
    UPDATE mls_listings
       SET is_winner = false
     WHERE address_group_key = grp
       AND is_winner = true
       AND listing_key <> new_winner_key
    RETURNING listing_key, listing_id
  )
  INSERT INTO mls_media_cleanup_queue (listing_key, listing_id, reason, queued_at)
  SELECT listing_key, listing_id, 'lost_winner', now()
    FROM demoted
   WHERE listing_id IS NOT NULL
  ON CONFLICT (listing_key) DO UPDATE
    SET reason    = excluded.reason,
        queued_at = excluded.queued_at;

  UPDATE mls_listings
     SET is_winner = true
   WHERE listing_key = new_winner_key
     AND is_winner = false;
END;
$$;


-- ── 2. Re-elect today's groups that show 2+ rows ──────────────────────────
-- Groups that show one row or none elect the same row as before, so only
-- groups with 2+ shown rows are recalculated. No table lock and no trigger
-- changes: each recalc touches only rows whose flag changes (about 22 on
-- production). Running it again changes nothing.

DO $do$
DECLARE
  v_groups  text[];
  v_before  text[];
  v_after   text;
  n_groups  int;
  n_changed int := 0;
BEGIN
  SELECT coalesce(array_agg(g.k ORDER BY g.k), '{}'),
         coalesce(array_agg(g.winners ORDER BY g.k), '{}')
    INTO v_groups, v_before
    FROM (
      SELECT s.k,
             (SELECT string_agg(w.listing_key, ',' ORDER BY w.listing_key)
                FROM mls_listings w
               WHERE w.address_group_key = s.k
                 AND w.is_winner) AS winners
        FROM (
          SELECT address_group_key AS k
            FROM mls_listings
           WHERE address_group_key <> ''
             AND mlg_can_view = true
             AND standard_status IN ('Active', 'Pending', 'Active Under Contract')
           GROUP BY address_group_key
          HAVING count(*) > 1
        ) s
    ) g;
  n_groups := coalesce(array_length(v_groups, 1), 0);

  FOR i IN 1 .. n_groups LOOP
    PERFORM mls_recalc_winner(v_groups[i]);
    SELECT string_agg(listing_key, ',' ORDER BY listing_key)
      INTO v_after
      FROM mls_listings
     WHERE address_group_key = v_groups[i]
       AND is_winner;
    IF v_after IS DISTINCT FROM v_before[i] THEN
      n_changed := n_changed + 1;
    END IF;
  END LOOP;

  RAISE NOTICE 'winner prefers saved photos: recalculated % groups, % winners changed', n_groups, n_changed;
END
$do$;

RESET statement_timeout;
RESET lock_timeout;
