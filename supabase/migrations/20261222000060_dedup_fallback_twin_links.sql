-- Cross-MLS dedup fallback: link twins whose street names are spelled
-- differently in the two MLSs.
--
-- ┌─ APPLYING ─────────────────────────────────────────────────────────────┐
-- │ Needs Cory's OK. Apply between crons (:31-:35 or :46-:50 UTC), when    │
-- │ the site is quiet. Nothing to deploy first: the sync functions and     │
-- │ dedup.ts are unchanged.                                                │
-- │     supabase db push                                                   │
-- │ The first linking pass runs inside this migration (section 7). It      │
-- │ moves about 65 rows and re-elects about 130 groups, so no VACUUM is    │
-- │ needed afterwards.                                                     │
-- └────────────────────────────────────────────────────────────────────────┘
--
-- ── Why ───────────────────────────────────────────────────────────────────
-- address_group_key is built from the street address (20261222000001), so
-- twins whose street is spelled differently in the two feeds get different
-- keys, each wins its own group, and the site shows the property twice.
-- Example, 2026-12-22, 32 Moss Creek Rd, Sylva, $489,000, 4.69 ac, 3 bd:
--   CSAR   26049180    street_name 'Moss Creek Rd'            32mosscreeksylva
--   Canopy CAR4447445  street_name 'Moss', suffix 'Road'      32mosssylva
-- 17-19 m apart, both winners. The usual causes are a direction one feed
-- drops ("980 S. River Rd." / "980 River Road", "1296 N Country Club Drive"
-- / "1296 Country Club Drive"), a typo ("Larspur" / "Larkspur") or a
-- different street word ("Shellstand Estates" / "Shellstand Road"). The
-- city often differs as well (Webster / Sylva, Other / Candler).
--
-- ── Rule ──────────────────────────────────────────────────────────────────
-- A Canopy row joins a CSAR row's group when the two rows
--   * come one from each MLS and have different keys,
--   * have the same street number, and it is a real one (not "", 0, 00,
--     99999, TBD...),
--   * have the same list price (> 0) and the same lot size to the
--     hundredth of an acre,
--   * have the same lot/unit id: Canopy's unit_number against "Lot 11",
--     "Lt 6", "#11" or "Tr5" in the CSAR street name (both empty counts as
--     the same),
--   * are not condos, townhomes, leases or unit keys ('#' in the key),
--   * both show their address (Rule 7) and have coordinates,
--   * are at most 200 m apart,
-- and the pairing is unambiguous and safe:
--   * the Canopy row matches rows of only one CSAR group, and that group
--     is matched from only one Canopy group,
--   * the Canopy row is not already grouped with a CSAR row,
--   * the CSAR group does not already show a Canopy row,
--   * every row the CSAR group shows (Active / Pending / Active Under
--     Contract, viewable) has the Canopy row's price and lot size,
--   * the Canopy row is not already linked, and was not unlinked by hand.
-- City, bedrooms and square feet are never compared: they differ between
-- real twins (2150 Shellstand: 4 bd in Canopy, 3 in CSAR).
--
-- Why this cannot re-merge separate lots or units (the point of PR #131):
-- it only forgives the street NAME. Everything else is stricter than the
-- main key, which ignores price and lot size.
--   * Units are out entirely, and so are numberless lots (the '@acres'
--     keys): those are the cases where neighbours share price and spot.
--   * A lot id on either side must equal the other side's. CSAR
--     "50 Timber Leaf Dr #9" and Canopy 50 Timber Leaf, unit 8, have the
--     same $40,000, the same 0.06 ac and sit 93 m apart: kept apart.
--   * A group that shows another price or lot size is left alone. 135
--     Potato Branch Rd has a $3,000,000 / 41.33 ac and a $1,800,000 /
--     7.00 ac offering, each in both MLSs, all under one key per MLS.
--   * Only Canopy rows move, into CSAR groups. CSAR writes the lot number
--     into the street name, so its groups are the finer ones; Canopy puts
--     it in unit_number, which the main key ignores on land. Canopy lots 24
--     and 56 at "415 Hyde Road", Stecoah, share one key today; each moves
--     to its own CSAR lot's group ("415 Hyde Town Rd Lot 24" / "- Lot #56").
--
-- ── How it is stored ──────────────────────────────────────────────────────
-- mls_dedup_links holds (Canopy listing_key -> CSAR partner). A BEFORE
-- trigger gives a linked row its partner's address_group_key on every
-- write, so the syncs keep writing street keys and the link survives every
-- sync. The existing AFTER trigger (mls_recalc_winner) elects the winner
-- of the merged group as usual. A link is kept when a price changes later:
-- once two rows are known to be one property, a price edit does not make
-- them two. If the partner is deleted, its links go with it and the row
-- returns to its own key on its next sync.
--
-- To undo one link (it also stops the job from linking that row again):
--     SELECT mls_dedup_unlink('<canopy listing_key>', 'why');
-- To undo all of them:
--     SELECT cron.unschedule('mls-dedup-fallback-links-hourly');
--     SELECT cron.unschedule('mls-dedup-fallback-links-daily');
--     SELECT mls_dedup_unlink(listing_key, 'rollback') FROM mls_dedup_links;
--
-- ── Jobs ──────────────────────────────────────────────────────────────────
--   :33 hourly (not 07)   rows the MLSs changed in the last 3 hours, and
--                         every row of the groups those rows match into
--   07:33 UTC daily       full sweep of the table (catches the rest, such
--                         as a guard that clears when a neighbour closes)
-- Each pass also re-applies links whose partner changed key.
--
-- ── Measured (production, 2026-12-22, 43,026 rows) ───────────────────────
-- Read-only queries on production, and this file run in PGlite over a
-- copy of every row's dedup columns:
--   85 row pairs pass the strict match. 65 Canopy rows join 64 CSAR
--   groups (49 within 50 m, 9 within 100 m, 7 within 200 m). 21 of them
--   show twice on the site today, so 21 duplicate cards go away (public
--   winners shown 9,159 -> 9,138). 26 of the moved rows are Closed: the CRM
--   comp search finds comps by is_winner, so those stop counting twice.
--   18 pairs are held back: 12 at 135 Potato Branch Rd and 4 other groups
--   that show another price, and 6 Canopy rows already grouped with a
--   CSAR row. After the pass: no group with 2+ winners or none, and a
--   second pass changes nothing.
-- Cost on production (Micro), read-only EXPLAIN ANALYZE of the match:
--   hourly pass (55 rows changed in 3 hours): 13 ms, ~1,100 buffers;
--   full sweep: 5.7 s, ~860k buffer hits and no disk reads.
--
-- ── Verification (after applying) ─────────────────────────────────────────
-- 1 and 2 from 20261222000001 must stay 0. Its query 3 (stored key vs the
-- SQL function) now has to skip linked rows:
--      ... AND listing_key NOT IN (SELECT listing_key FROM mls_dedup_links)
-- 4. Linked rows that are not in their partner's group (expect 0):
--      SELECT count(*) FROM mls_dedup_links dl
--        JOIN mls_listings l ON l.listing_key = dl.listing_key
--        JOIN mls_listings p ON p.listing_key = dl.partner_listing_key
--       WHERE l.address_group_key IS DISTINCT FROM p.address_group_key;
-- 5. The Moss Creek pair (expect one winner, one key):
--      SELECT listing_id, address_group_key, is_winner FROM mls_listings
--       WHERE listing_id IN ('26049180', 'CAR4447445');
-- 6. What the next pass would do, without doing it:
--      SELECT verdict, count(*) FROM mls_dedup_fallback_candidates() GROUP BY 1;

SET lock_timeout = '30s';
SET statement_timeout = '10min';


-- ── 1. Match helpers ──────────────────────────────────────────────────────

-- The lot or unit id of a row, normalized: "Lot #56" -> "56", "Lt 6" -> "6",
-- "TR5" -> "5", "#138," -> "138", '' when there is none. Canopy keeps it in
-- unit_number; CSAR (which never fills unit_number) writes it into the
-- street name after Lot / Lt / Tract / Tr / Unit / Apt / Suite / #.
CREATE OR REPLACE FUNCTION mls_dedup_lot_id(p_street_name text, p_street_suffix text, p_unit_number text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN id IN ('na', 'none', 'tbd') THEN '' ELSE id END
    FROM (
      SELECT regexp_replace(
               regexp_replace(
                 regexp_replace(
                   CASE
                     WHEN mls_dedup_clean(p_unit_number) <> '' THEN mls_dedup_ascii_lower(p_unit_number)
                     ELSE coalesce((regexp_match(
                            mls_dedup_ascii_lower(concat_ws(' ', p_street_name, p_street_suffix)),
                            '(?:(?:^|[^a-z])(?:lots?|lt|tract|tr|unit|apt|apartment|suite|ste)\.?|#) *#? *([0-9][a-z0-9-]*|[a-z](?![a-z]))'
                          ))[1], '')
                   END,
                   '[^a-z0-9]', '', 'g'),
                 '^(lots?|lt|tract|tr|unit|apt|apartment|suite|ste|no)', ''),
               '^0+(?=.)', '') AS id
    ) s
$$;

-- What two rows must share to be fallback twins, or NULL when the row may
-- not take part at all: no key, a unit, a condo / townhome / lease, an
-- address the seller hid, a placeholder street number, no price or no lot
-- size. "street number | price | lot size | lot id".
CREATE OR REPLACE FUNCTION mls_dedup_fallback_signature(
  p_address_group_key    text,
  p_street_number        text,
  p_street_name          text,
  p_street_suffix        text,
  p_unit_number          text,
  p_list_price           numeric,
  p_lot_size_acres       numeric,
  p_lot_size_square_feet numeric,
  p_property_type        text,
  p_property_sub_type    text,
  p_address_display_yn   boolean
)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN coalesce(p_address_group_key, '') = '' THEN NULL
    WHEN p_address_group_key LIKE '%#%' THEN NULL
    WHEN mls_dedup_ascii_lower(p_property_sub_type) ~ 'condo|townh' THEN NULL
    WHEN mls_dedup_ascii_lower(p_property_type) ~ 'lease' THEN NULL
    WHEN p_address_display_yn IS FALSE THEN NULL
    WHEN mls_dedup_is_placeholder_number(p_street_number) THEN NULL
    WHEN coalesce(p_list_price, 0) <= 0 THEN NULL
    WHEN mls_dedup_lot_acres_tag(p_lot_size_acres, p_lot_size_square_feet) = '' THEN NULL
    ELSE concat_ws('|',
           regexp_replace(mls_dedup_ascii_lower(p_street_number), '[^a-z0-9]', '', 'g'),
           trim_scale(p_list_price)::text,
           mls_dedup_lot_acres_tag(p_lot_size_acres, p_lot_size_square_feet),
           mls_dedup_lot_id(p_street_name, p_street_suffix, p_unit_number))
  END
$$;

-- Great-circle distance in metres.
CREATE OR REPLACE FUNCTION mls_dedup_distance_m(p_lat1 float8, p_lon1 float8, p_lat2 float8, p_lon2 float8)
RETURNS float8 LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT 2 * 6371000 * asin(least(1::float8, sqrt(
           power(sin(radians(p_lat2 - p_lat1) / 2), 2)
           + cos(radians(p_lat1)) * cos(radians(p_lat2)) * power(sin(radians(p_lon2 - p_lon1) / 2), 2))))
$$;

-- Every strict row match (one Canopy row, one CSAR row) that involves one
-- of p_listing_keys. Seeds are joined through unnest (an `= ANY` over a
-- 44k-element array parameter would be a linear search per row) and
-- partners are found through idx_mls_listings_geo, so a handful of seed
-- rows costs a handful of index probes.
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
         AND mls_dedup_fallback_signature(p.address_group_key, p.street_number, p.street_name, p.street_suffix,
               p.unit_number, p.list_price, p.lot_size_acres, p.lot_size_square_feet,
               p.property_type, p.property_sub_type, p.internet_address_display_yn)
           = mls_dedup_fallback_signature(s.address_group_key, s.street_number, s.street_name, s.street_suffix,
               s.unit_number, s.list_price, s.lot_size_acres, s.lot_size_square_feet,
               s.property_type, s.property_sub_type, s.internet_address_display_yn)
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


-- ── 2. Tables ─────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS mls_dedup_links (
  listing_key         text        PRIMARY KEY REFERENCES mls_listings(listing_key) ON DELETE CASCADE,
  partner_listing_key text        NOT NULL REFERENCES mls_listings(listing_key) ON DELETE CASCADE,
  distance_m          real        NOT NULL,
  linked_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (listing_key <> partner_listing_key)
);
-- For the FK cascade when a partner row is deleted.
CREATE INDEX IF NOT EXISTS idx_mls_dedup_links_partner ON mls_dedup_links(partner_listing_key);

-- Canopy rows the job must never link again (set by mls_dedup_unlink).
CREATE TABLE IF NOT EXISTS mls_dedup_link_blocks (
  listing_key text        PRIMARY KEY,
  note        text,
  blocked_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE mls_dedup_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE mls_dedup_link_blocks ENABLE ROW LEVEL SECURITY;
-- No policies: service role and the database owner only.
REVOKE ALL ON mls_dedup_links, mls_dedup_link_blocks FROM anon, authenticated;


-- ── 3. A linked row always carries its partner's key ──────────────────────
-- Runs before mls_listings_winner_initial (trigger names fire in alphabetical
-- order), which only looks at whether the key is empty. On an upsert that
-- hits an existing row, PostgREST lists address_group_key in DO UPDATE SET,
-- so the BEFORE UPDATE OF address_group_key branch fires on every sync.

CREATE OR REPLACE FUNCTION mls_listings_apply_dedup_link()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_key text;
BEGIN
  SELECT p.address_group_key
    INTO v_key
    FROM mls_dedup_links dl
    JOIN mls_listings p ON p.listing_key = dl.partner_listing_key
   WHERE dl.listing_key = NEW.listing_key;
  IF coalesce(v_key, '') <> '' AND coalesce(NEW.address_group_key, '') <> '' THEN
    NEW.address_group_key := v_key;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER mls_listings_apply_dedup_link
BEFORE INSERT OR UPDATE OF address_group_key ON mls_listings
FOR EACH ROW
EXECUTE FUNCTION mls_listings_apply_dedup_link();


-- ── 4. Candidates and verdicts (read-only) ────────────────────────────────
-- p_since NULL: the whole table. Otherwise the rows whose MLS
-- modification_timestamp is at or after p_since (idx_mls_listings_mod),
-- plus every row of every group they match into, so the ambiguity guards
-- see each group's full set of matches. A pair with only one of its groups
-- in that set is always ambiguous, so it is never linked on a partial view.

CREATE OR REPLACE FUNCTION mls_dedup_fallback_candidates(
  p_since          timestamptz DEFAULT NULL,
  p_max_distance_m float8      DEFAULT 200
)
RETURNS TABLE (
  listing_key         text,
  partner_listing_key text,
  listing_group       text,
  partner_group       text,
  distance_m          float8,
  verdict             text
)
LANGUAGE sql STABLE AS $$
  WITH seed AS (
    SELECT coalesce(array_agg(l.listing_key), '{}') AS ks
      FROM mls_listings l
     WHERE l.originating_system_name IN ('carolina', 'Carolina Smokies AOR')
       AND (p_since IS NULL OR l.modification_timestamp >= p_since)
  ),
  m0 AS (
    SELECT * FROM mls_dedup_fallback_matches((SELECT ks FROM seed), p_max_distance_m)
  ),
  g1 AS (
    SELECT DISTINCT l.address_group_key AS k
      FROM mls_listings l
     WHERE l.listing_key IN (SELECT canopy_key FROM m0 UNION SELECT csar_key FROM m0)
  ),
  seed1 AS (
    SELECT coalesce(array_agg(l.listing_key), '{}') AS ks
      FROM mls_listings l
     WHERE l.address_group_key IN (SELECT k FROM g1)
  ),
  m AS (
    SELECT mm.canopy_key, mm.csar_key, mm.distance_m,
           n.address_group_key AS n_k, c.address_group_key AS c_k,
           n.list_price AS n_price,
           mls_dedup_lot_acres_tag(n.lot_size_acres, n.lot_size_square_feet) AS n_ac
      FROM mls_dedup_fallback_matches((SELECT ks FROM seed1), p_max_distance_m) mm
      JOIN mls_listings n ON n.listing_key = mm.canopy_key
      JOIN mls_listings c ON c.listing_key = mm.csar_key
  ),
  grp AS (
    SELECT l.address_group_key AS k,
           bool_or(l.originating_system_name = 'Carolina Smokies AOR') AS has_csar,
           bool_or(l.originating_system_name = 'carolina'
                   AND l.standard_status IN ('Active', 'Pending', 'Active Under Contract')
                   AND l.mlg_can_view) AS shows_canopy,
           array_agg(DISTINCT l.list_price::text || '|' || mls_dedup_lot_acres_tag(l.lot_size_acres, l.lot_size_square_feet))
             FILTER (WHERE l.standard_status IN ('Active', 'Pending', 'Active Under Contract')
                       AND l.mlg_can_view) AS shown_price_acres
      FROM mls_listings l
     WHERE l.address_group_key IN (SELECT n_k FROM m UNION SELECT c_k FROM m)
     GROUP BY l.address_group_key
  ),
  n_targets AS (SELECT canopy_key, count(DISTINCT c_k) AS n FROM m GROUP BY canopy_key),
  c_sources AS (SELECT c_k, count(DISTINCT n_k) AS n FROM m GROUP BY c_k)
  SELECT m.canopy_key, m.csar_key, m.n_k, m.c_k, m.distance_m,
         CASE
           WHEN EXISTS (SELECT 1 FROM mls_dedup_links dl WHERE dl.listing_key = m.canopy_key)
             THEN 'kept: Canopy row already linked'
           WHEN EXISTS (SELECT 1 FROM mls_dedup_link_blocks b WHERE b.listing_key = m.canopy_key)
             THEN 'kept: unlinked by hand'
           WHEN nt.n > 1 OR m.n_k NOT IN (SELECT k FROM g1)
             THEN 'kept: Canopy row matches 2+ CSAR groups'
           WHEN cs.n > 1 OR m.c_k NOT IN (SELECT k FROM g1)
             THEN 'kept: CSAR group matched from 2+ Canopy groups'
           WHEN gn.has_csar
             THEN 'kept: Canopy row already grouped with a CSAR row'
           WHEN gc.shows_canopy
             THEN 'kept: CSAR group already shows a Canopy row'
           WHEN gc.shown_price_acres IS NOT NULL
                AND gc.shown_price_acres <> ARRAY[m.n_price::text || '|' || m.n_ac]
             THEN 'kept: CSAR group shows another price or lot size'
           ELSE 'link'
         END
    FROM m
    JOIN n_targets nt ON nt.canopy_key = m.canopy_key
    JOIN c_sources cs ON cs.c_k = m.c_k
    JOIN grp gn ON gn.k = m.n_k
    JOIN grp gc ON gc.k = m.c_k
$$;


-- ── 5. Link pass ──────────────────────────────────────────────────────────
-- Records the new links, then puts every linked row whose key is not its
-- partner's (the new ones, and old ones whose partner changed key) into its
-- partner's group. The BEFORE trigger supplies the value; the AFTER trigger
-- re-elects both groups. Returns the number of new links.
-- Like mls_recalc_winner, it takes no table lock: if a sync writes the same
-- group in the same instant, the group can briefly have two winners, and
-- the next write to it repairs that.

CREATE OR REPLACE FUNCTION mls_dedup_link_fallback_pairs(p_since timestamptz DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  n_new   int;
  n_moved int;
BEGIN
  INSERT INTO mls_dedup_links (listing_key, partner_listing_key, distance_m)
  SELECT DISTINCT ON (c.listing_key) c.listing_key, c.partner_listing_key, c.distance_m
    FROM mls_dedup_fallback_candidates(p_since) c
   WHERE c.verdict = 'link'
   ORDER BY c.listing_key, c.distance_m, c.partner_listing_key
  ON CONFLICT (listing_key) DO NOTHING;
  GET DIAGNOSTICS n_new = ROW_COUNT;

  UPDATE mls_listings l
     SET address_group_key = p.address_group_key
    FROM mls_dedup_links dl
    JOIN mls_listings p ON p.listing_key = dl.partner_listing_key
   WHERE l.listing_key = dl.listing_key
     AND coalesce(p.address_group_key, '') <> ''
     AND l.address_group_key IS DISTINCT FROM p.address_group_key;
  GET DIAGNOSTICS n_moved = ROW_COUNT;

  IF n_new > 0 OR n_moved > 0 THEN
    RAISE LOG 'mls_dedup_link_fallback_pairs: % new links, % rows moved', n_new, n_moved;
  END IF;
  RETURN n_new;
END;
$$;


-- ── 6. Undo one link by hand ──────────────────────────────────────────────
-- Removes the link, blocks the row from being linked again, and puts it
-- back on its own street key (the AFTER trigger re-elects both groups).

CREATE OR REPLACE FUNCTION mls_dedup_unlink(p_listing_key text, p_note text DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO mls_dedup_link_blocks (listing_key, note)
  VALUES (p_listing_key, p_note)
  ON CONFLICT (listing_key) DO UPDATE
    SET note = excluded.note, blocked_at = now();

  DELETE FROM mls_dedup_links WHERE listing_key = p_listing_key;

  UPDATE mls_listings
     SET address_group_key = mls_address_group_key(street_number, street_name, street_suffix, unit_number,
                                                   city, lot_size_acres, lot_size_square_feet,
                                                   property_type, property_sub_type)
   WHERE listing_key = p_listing_key
     AND address_group_key IS NOT NULL;
  RETURN FOUND;
END;
$$;

-- Not callable through the public API: a full sweep reads the whole table.
REVOKE ALL ON FUNCTION mls_dedup_fallback_matches(text[], float8) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION mls_dedup_fallback_candidates(timestamptz, float8) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION mls_dedup_link_fallback_pairs(timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION mls_dedup_unlink(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION mls_dedup_fallback_matches(text[], float8) TO service_role;
GRANT EXECUTE ON FUNCTION mls_dedup_fallback_candidates(timestamptz, float8) TO service_role;
GRANT EXECUTE ON FUNCTION mls_dedup_link_fallback_pairs(timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION mls_dedup_unlink(text, text) TO service_role;
-- Lets `supabase db query --read-only` preview a pass (verification 6).
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_read_only_user') THEN
    GRANT EXECUTE ON FUNCTION mls_dedup_fallback_matches(text[], float8) TO supabase_read_only_user;
    GRANT EXECUTE ON FUNCTION mls_dedup_fallback_candidates(timestamptz, float8) TO supabase_read_only_user;
  END IF;
END
$do$;


-- ── 7. First pass, then the jobs ──────────────────────────────────────────

DO $do$
DECLARE
  n int;
BEGIN
  n := mls_dedup_link_fallback_pairs(NULL);
  RAISE NOTICE 'dedup fallback: % links', n;
END
$do$;

DO $do$
BEGIN
  PERFORM cron.unschedule('mls-dedup-fallback-links-hourly');
EXCEPTION WHEN OTHERS THEN
  NULL;
END
$do$;

DO $do$
BEGIN
  PERFORM cron.unschedule('mls-dedup-fallback-links-daily');
EXCEPTION WHEN OTHERS THEN
  NULL;
END
$do$;

SELECT cron.schedule(
  'mls-dedup-fallback-links-hourly',
  '33 0-6,8-23 * * *',
  $cron$SELECT mls_dedup_link_fallback_pairs(now() - interval '3 hours')$cron$
);

SELECT cron.schedule(
  'mls-dedup-fallback-links-daily',
  '33 7 * * *',
  $cron$SELECT mls_dedup_link_fallback_pairs(NULL)$cron$
);

RESET statement_timeout;
RESET lock_timeout;
