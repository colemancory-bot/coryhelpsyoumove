-- Cross-MLS dedup fallback: a lot id written bare at the end of the street
-- name ("Utah Mountain Rd 3-F") matches the other MLS's unit_number.
--
-- ┌─ APPLYING ─────────────────────────────────────────────────────────────┐
-- │ Needs Cory's explicit OK. Apply between crons at :34-:36 UTC (the :33  │
-- │ link job takes milliseconds; the other minutes have sync or photo      │
-- │ jobs). Nothing to deploy first: the sync functions and dedup.ts are    │
-- │ unchanged, and no address_group_key is recomputed.                     │
-- │                                                                        │
-- │ Production has migrations main does not. Copy them into                │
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
-- │ The full linking pass at the end (section 3) is the same work as the   │
-- │ daily 07:33 sweep (about 17 s on 2026-12-23, read-only, all from       │
-- │ cache): 1 new link, 2 groups re-elected. Without it the daily sweep    │
-- │ would make the same link within 24 hours.                              │
-- └────────────────────────────────────────────────────────────────────────┘
--
-- ── Why ───────────────────────────────────────────────────────────────────
-- 2026-12-22, 3355 Utah Mountain Rd, Unit 3-F, Waynesville, $49,500, 2 ac
-- land, shown twice on the site:
--   CSAR   26046949    street_name 'Utah Mountain Rd 3-F', no unit_number
--                      key 3355utahmountainroad3fwaynesville
--   Canopy CAR4368748  'Utah Mountain' + 'Road', unit_number '3-F'
--                      key 3355utahmountainwaynesville
-- 70 m apart, both Active, both winners.
--
-- The main key cannot join them. Canopy keeps the lot id in unit_number,
-- which the key ignores on land; CSAR writes it into the street, where the
-- key keeps it because it is the last word (so "Rd" is not stripped
-- either). Dropping it from the CSAR key would merge CSAR's separate lots
-- again (PR #131); adding it to the Canopy key would split every Canopy
-- land row from its CSAR twin that carries no lot id.
--
-- The fallback (20261222000060) is meant for exactly this: same number,
-- price, 2.00 ac, 70 m. But its signature also carries the lot id, and
-- mls_dedup_lot_id only reads an id from a CSAR street name after a marker
-- (Lot, Lt, Tract, Tr, Unit, Apt, Suite, #), so it read '' here against
-- Canopy's '3f':
--   CSAR   3355|49500|2.00|
--   Canopy 3355|49500|2.00|3f
-- The signatures differ, the pair is never a candidate, and no verdict
-- shows it.
--
-- ── Rule ──────────────────────────────────────────────────────────────────
-- mls_dedup_bare_lot_id reads the last word of street name + suffix when it
-- looks like a lot id (a digit, at most one letter either side, then an
-- optional "-part": 3-F, 1-D, 5T, B3, 12, 68-3), the street has a word
-- before it, and the row has no unit_number and no marked lot id. It is
-- normalized like mls_dedup_lot_id ("3-F" -> "3f", "03" -> "3").
--
-- Two rows now also match when one side's bare id, put in its signature's
-- lot-id slot, gives the other side's signature. Every existing match is
-- kept: a row's own signature is still compared first, so a highway
-- number read as a bare id ("Hwy 441" -> 441) blocks nothing. A new match
-- still needs the same real street number, price and lot size, at most
-- 200 m, and now the same lot id written in both feeds, and then passes
-- every guard of 20261222000060 (one group each way, no group already
-- showing the other MLS, no other price or lot size shown, no unlinked-by-
-- hand rows). So two lots of one development (3-F and 3-G) never merge:
-- their ids differ.
--
-- ── Measured (production, read-only, 2026-12-22, 43,032 rows) ────────────
-- 203 CSAR rows end their street in a bare id (0 Canopy rows: Canopy puts
-- the suffix after the name, so the last word is "Road"). 109 of them can
-- take part in the fallback at all (real number, price, lot size, not a
-- unit). Exactly 1 pair passes the new match: the Utah Mountain one.
-- A looser search (same number within 300 m, any price or status, Canopy
-- unit equal to the bare id or empty) finds 12 more pairs, all on highway
-- numbers ("Hwy 19", "US 441"): 10 already share a key, and the other 2
-- are CSAR 26019148 (1409 N Us Hwy 441, Expired, $1.1M, not shown)
-- against two $875k Canopy rows of a property the site already shows once.
-- Replayed in PGlite over a copy of those 43,032 rows and the 65 links:
-- the pass adds 1 link, every earlier verdict is unchanged, no group has
-- 0 or 2+ winners, a second pass adds nothing. Shown winners -1.
--
-- Cost: a full sweep spends its time computing signatures (43k seeds,
-- plus both rows of each of the 3,579 pairs that share a box, a price and
-- not a key). This rule adds one SQL function call per such pair and
-- reads a bare id for 18 of them, so the sweep costs what it did. An
-- earlier draft that read both bare ids for every pair ran 21.9 s against
-- 17.1 s for the live function (production, read-only EXPLAIN ANALYZE,
-- 2026-12-23 05:00 UTC); hence the prefix test in section 2.
--
-- ── Verification (after applying) ─────────────────────────────────────────
-- 1. The Utah Mountain pair (expect one key, one winner):
--      SELECT listing_id, address_group_key, is_winner FROM mls_listings
--       WHERE listing_id IN ('26046949', 'CAR4368748');
-- 2. Queries 4 and 6 from 20261222000060 (linked rows outside their
--    partner's group: 0; what the next pass would do: no 'link' left).
-- To undo the link: SELECT mls_dedup_unlink('CAR299897270', 'why');
-- To undo the rule, re-run section 1's matches function from
-- 20261222000060 (the links it made stay until unlinked).

SET lock_timeout = '30s';
SET statement_timeout = '10min';


-- ── 1. Bare lot id ────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION mls_dedup_bare_lot_id(p_street_name text, p_street_suffix text, p_unit_number text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN mls_dedup_clean(p_unit_number) <> '' THEN ''
    WHEN mls_dedup_lot_id(p_street_name, p_street_suffix, p_unit_number) <> '' THEN ''
    ELSE regexp_replace(
           regexp_replace(
             coalesce((regexp_match(
               mls_dedup_ascii_lower(concat_ws(' ', p_street_name, p_street_suffix)),
               '[a-z].*[^a-z0-9-]([a-z]?[0-9]+[a-z]?(?:-[a-z0-9]+)?)[^a-z0-9]*$'
             ))[1], ''),
             '[^a-z0-9]', '', 'g'),
           '^0+(?=.)', '')
  END
$$;


-- ── 2. Matches: also try each side's bare id against the other ───────────
-- True when two fallback signatures match as before, or when one side's
-- bare lot id, put in its signature's lot-id slot, gives the other side's
-- signature. A row with a bare id has a signature ending in '|' (its lot
-- id is ''), so sig || bare is the signature it would have with that id.
-- The plain comparison runs first. A bare id is only read when one
-- signature is the other plus a lot id (same number, price and lot size),
-- which almost never happens, so the sweep costs what it did. Not inlined
-- (each signature is passed once and used several times), so each
-- signature is computed once.
CREATE OR REPLACE FUNCTION mls_dedup_fallback_signatures_match(
  p_sig_a text, p_street_name_a text, p_street_suffix_a text, p_unit_number_a text,
  p_sig_b text, p_street_name_b text, p_street_suffix_b text, p_unit_number_b text
)
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT p_sig_a = p_sig_b
      OR (length(p_sig_a) > length(p_sig_b) AND starts_with(p_sig_a, p_sig_b)
          AND p_sig_a = p_sig_b || mls_dedup_bare_lot_id(p_street_name_b, p_street_suffix_b, p_unit_number_b))
      OR (length(p_sig_b) > length(p_sig_a) AND starts_with(p_sig_b, p_sig_a)
          AND p_sig_a || mls_dedup_bare_lot_id(p_street_name_a, p_street_suffix_a, p_unit_number_a) = p_sig_b)
$$;

-- Same as 20261222000060 except the signature test, which now goes through
-- mls_dedup_fallback_signatures_match.
CREATE OR REPLACE FUNCTION mls_dedup_fallback_matches(p_listing_keys text[], p_max_distance_m float8 DEFAULT 200)
RETURNS TABLE (canopy_key text, csar_key text, distance_m float8)
LANGUAGE sql STABLE AS $$
  SELECT DISTINCT ON (1, 2)
         CASE WHEN s.originating_system_name = 'carolina' THEN s.listing_key ELSE q.listing_key END,
         CASE WHEN s.originating_system_name = 'carolina' THEN q.listing_key ELSE s.listing_key END,
         q.dist
    FROM (SELECT DISTINCT k FROM unnest(p_listing_keys) AS u(k)) u
    JOIN mls_listings s ON s.listing_key = u.k
    CROSS JOIN LATERAL (
      SELECT p.listing_key, p.originating_system_name AS sys,
             mls_dedup_distance_m(s.latitude::float8, s.longitude::float8,
                                  p.latitude::float8, p.longitude::float8) AS dist
        FROM mls_listings p
       WHERE p.latitude BETWEEN s.latitude - (p_max_distance_m / 110000)::numeric
                            AND s.latitude + (p_max_distance_m / 110000)::numeric
         AND p.longitude BETWEEN s.longitude - (p_max_distance_m / (110000 * cos(radians(s.latitude::float8))))::numeric
                             AND s.longitude + (p_max_distance_m / (110000 * cos(radians(s.latitude::float8))))::numeric
         AND p.list_price = s.list_price
         AND p.address_group_key <> s.address_group_key
         AND mls_dedup_fallback_signatures_match(
               mls_dedup_fallback_signature(p.address_group_key, p.street_number, p.street_name, p.street_suffix,
                 p.unit_number, p.list_price, p.lot_size_acres, p.lot_size_square_feet,
                 p.property_type, p.property_sub_type, p.internet_address_display_yn),
               p.street_name, p.street_suffix, p.unit_number,
               mls_dedup_fallback_signature(s.address_group_key, s.street_number, s.street_name, s.street_suffix,
                 s.unit_number, s.list_price, s.lot_size_acres, s.lot_size_square_feet,
                 s.property_type, s.property_sub_type, s.internet_address_display_yn),
               s.street_name, s.street_suffix, s.unit_number)
      OFFSET 0
    ) q
   -- The other-MLS test sits out here, behind OFFSET 0 (which stops the
   -- planner folding the lookup into this query): inside the lookup it ANDs
   -- idx_mls_listings_mod (every row of one MLS, ~22k index entries) into
   -- each probe of the location index. Measured on production: 92 s for a
   -- full sweep that way.
   WHERE q.sys = CASE s.originating_system_name WHEN 'carolina' THEN 'Carolina Smokies AOR' ELSE 'carolina' END
     AND s.originating_system_name IN ('carolina', 'Carolina Smokies AOR')
     AND s.latitude IS NOT NULL AND s.longitude IS NOT NULL
     AND s.latitude <> 0 AND s.longitude <> 0
     AND mls_dedup_fallback_signature(s.address_group_key, s.street_number, s.street_name, s.street_suffix,
           s.unit_number, s.list_price, s.lot_size_acres, s.lot_size_square_feet,
           s.property_type, s.property_sub_type, s.internet_address_display_yn) IS NOT NULL
     AND q.dist <= p_max_distance_m
$$;

-- CREATE OR REPLACE keeps the grants 20261222000060 set; restated so this
-- file stands on its own.
REVOKE ALL ON FUNCTION mls_dedup_fallback_matches(text[], float8) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION mls_dedup_fallback_matches(text[], float8) TO service_role;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_read_only_user') THEN
    GRANT EXECUTE ON FUNCTION mls_dedup_fallback_matches(text[], float8) TO supabase_read_only_user;
  END IF;
END
$do$;


-- ── 3. Link pass ──────────────────────────────────────────────────────────

DO $do$
DECLARE
  n int;
BEGIN
  n := mls_dedup_link_fallback_pairs(NULL);
  RAISE NOTICE 'dedup fallback (bare lot ids): % links', n;
END
$do$;

RESET statement_timeout;
RESET lock_timeout;
