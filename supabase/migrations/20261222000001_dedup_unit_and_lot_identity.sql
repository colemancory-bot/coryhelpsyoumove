-- Cross-MLS dedup: exactly one winner per group, and a finer identity key.
--
-- ┌─ AFTER APPLYING ───────────────────────────────────────────────────────┐
-- │ Run this by hand right after `supabase db push` finishes:              │
-- │                                                                        │
-- │     VACUUM (ANALYZE) public.mls_listings;                              │
-- │                                                                        │
-- │ The re-seed below rewrites address_group_key on a few hundred rows and │
-- │ the recalc flips is_winner on a few hundred more. That clears those    │
-- │ pages from the visibility map, and the partial covering indexes that   │
-- │ include address_group_key fall back from index-only scans until a      │
-- │ vacuum runs. VACUUM cannot run inside a transaction block, so it can't │
-- │ live in this file.                                                     │
-- └────────────────────────────────────────────────────────────────────────┘
--
-- DEPLOY ORDER: deploy the edge functions first, then apply this migration
-- within a few minutes:
--     supabase functions deploy mls-sync --no-verify-jwt
--     supabase functions deploy navica-sync --no-verify-jwt
--     supabase db push
--     VACUUM (ANALYZE) public.mls_listings;
-- The functions compute address_group_key at sync time with the new rules
-- (supabase/functions/_shared/dedup.ts). If this migration lands first, the
-- old functions keep writing old-format keys for every row they touch until
-- they are deployed (verification query 3 below shows how many). The new
-- mls-sync also writes R2 photos to per-listing folders, which step 8
-- depends on.
--
-- ── 1. Duplicate winners (bug) ────────────────────────────────────────────
-- is_winner defaulted to true, so every inserted row started as a winner.
-- mls_recalc_winner read the "old winner" with LIMIT 1 out of possibly
-- several winners and returned early when that one equalled the newly
-- elected key, leaving the other winners in place. Measured on production
-- 2026-12-21 through the public API: 109 address groups with 2+ winners
-- (220 rows), so the site showed those properties twice. Example:
-- 60whiteoakleicester, Canopy CAR4450372 (Residential) and CAR4451332
-- (Land), same agent, $65,000, both winners.
--
-- Fix: the recalc never returns early. It elects one row, demotes EVERY
-- other winner in the group (queueing each for R2 cleanup, as before), and
-- promotes the elected row. New keyed rows now start as is_winner = false
-- (column default plus a BEFORE INSERT trigger): the AFTER INSERT trigger
-- elects in the same statement, so a new row is a winner at commit iff it
-- won, and a demotion always means a real former winner. That keeps fresh
-- losers out of the cleanup queue. Rows written without a key (closed comps
-- from the mls-sync mini-backfill and navica backfill-closed) still start
-- as winners, each its own group, because the CRM comp search (crm.js)
-- finds comps by is_winner = true with no status filter. They also keep
-- their NULL key: the re-seed below skips them. The trigger now also
-- recalcs on DELETE (navica-sync deletes "Deleted" listings), so a deleted
-- winner no longer leaves its twins with no winner.
--
-- ── 2. The key was too coarse (hid real listings) ─────────────────────────
-- address_group_key was street number + street name + city. About 320
-- active public rows that are different properties were hidden as losers:
-- condo units in one building (55 Market St, 161 Church St, 7 Patton Ave in
-- Asheville) and separate lots on numberless roads ("00 Whisper Mountain
-- Road", four CSAR lots from $15K to $40K).
--
-- New key (mls_address_group_key, mirrored in dedup.ts):
--     streetKey [ "#" unit ] [ "@" acres ]
--   streetKey  unchanged from the old key.
--   unit       unit_number, or a unit written into street_name ("Unit 5",
--              "#14"; CSAR never fills unit_number). Only for condos,
--              townhomes and leases, or when the text itself says Unit/Apt/
--              Suite. Canopy fills unit_number with the LOT number on land
--              and houses while CSAR leaves it empty, so using bare unit
--              numbers everywhere split 58 cross-MLS twin pairs in testing.
--   acres      only when the street number is a placeholder ("", "0", "00",
--              "99999", "TBD", "N/A", "Off") and the street carries no
--              lot/tract number. Rounded to hundredths.
--   Never price or agent: cross-MLS twins and same-agent dual listings
--   (Residential + Land copies of one parcel) must keep merging.
--
-- The key is built from the stored, Rule 7-masked columns. It is readable
-- by the public API, and the old Canopy path built it from the raw feed, so
-- one opted-out listing (CAR4410766) exposed its street address through
-- address_group_key. Masked rows now key on city + acreage.
--
-- Measured on the public snapshot (9,957 active IDX rows, 2026-12-21),
-- with the lease ordering in section 4: visible listings 8,981 -> 9,206
-- (8,831 -> 8,975 without commercial leases); 329 hidden rows become
-- visible (158 units, 160 numberless lots, 7 for-sale rows that sat behind
-- a lease, 4 rows left alone when a neighbour moved to its own unit key);
-- 104 rows stop showing (94 extra copies from
-- duplicate-winner groups, 6 leases that now lose to a for-sale row at the
-- same address, 4 cross-MLS condo twins that showed twice). 2 twin pairs
-- split (one opted-out address, one lot reported as 1.52 ac in CSAR and
-- 1.53 ac in Canopy). Closed, expired and withdrawn rows are not in the
-- public API, so the counts of rows re-keyed and winners changed in this
-- migration will be higher than these.
--
-- TS/SQL equivalence: mls_address_group_key was run in PGlite (Postgres
-- 19) over all 9,957 public rows and matched computeAddressGroupKey on every
-- row, plus the edge cases in test/dedup.test.mjs. The acreage rounding uses
-- float8 floor(acres * 100 + 0.5), which is the same IEEE-754 arithmetic as
-- JavaScript, so .xx5 boundaries agree.
--
-- Statements run outside a transaction under `supabase db push` (CLI 2.75),
-- so each one is written to be safe to re-run. The re-seed and recalc are
-- one DO block, which is atomic on its own.
--
-- ── Verification (run after applying, expect 0 each) ──────────────────────
-- 1. Groups with more than one winner:
--      SELECT count(*) FROM (SELECT address_group_key FROM mls_listings
--       WHERE is_winner GROUP BY 1 HAVING count(*) > 1) d;
-- 2. Non-empty groups with no winner:
--      SELECT count(*) FROM (SELECT address_group_key FROM mls_listings
--       WHERE address_group_key <> '' GROUP BY 1 HAVING NOT bool_or(is_winner)) z;
-- 3. Stored keys that differ from the SQL function (non-zero means a sync
--    function still runs the old code):
--      SELECT count(*) FROM mls_listings WHERE address_group_key IS NOT NULL
--        AND address_group_key <> mls_address_group_key(street_number, street_name,
--          street_suffix, unit_number, city, lot_size_acres, lot_size_square_feet,
--          property_type, property_sub_type);
-- 1 and 2 should stay 0 from here on. A non-zero result later means two
-- syncs raced on one group (see the note on mls_recalc_winner); any write
-- to a row of that group repairs it.

SET lock_timeout = '30s';
SET statement_timeout = '10min';


-- ── 3. Key helpers ────────────────────────────────────────────────────────

-- ASCII-only lowercase. lower() and JS toLowerCase() disagree on a few
-- non-ASCII letters; every non-ASCII character is dropped afterwards anyway.
CREATE OR REPLACE FUNCTION mls_dedup_ascii_lower(s text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT translate(coalesce(s, ''), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')
$$;

-- Lowercase, keep only [a-z0-9 ], collapse spaces, trim. (dedup.ts clean)
CREATE OR REPLACE FUNCTION mls_dedup_clean(s text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT regexp_replace(
           regexp_replace(
             regexp_replace(mls_dedup_ascii_lower(s), '[^a-z0-9 ]', '', 'g'),
             ' +', ' ', 'g'),
           '^ | $', '', 'g')
$$;

-- Street abbreviation expansion, one token. Same entries as
-- SUFFIX_ABBREVIATIONS in dedup.ts (test/dedup.test.mjs checks each one).
CREATE OR REPLACE FUNCTION mls_dedup_expand_suffix(tok text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE tok
    WHEN 'rd'    THEN 'road'       WHEN 'dr'    THEN 'drive'      WHEN 'st'    THEN 'street'     WHEN 'ave'   THEN 'avenue'
    WHEN 'blvd'  THEN 'boulevard'  WHEN 'ct'    THEN 'court'      WHEN 'ln'    THEN 'lane'       WHEN 'cir'   THEN 'circle'
    WHEN 'pl'    THEN 'place'      WHEN 'trl'   THEN 'trail'      WHEN 'pkwy'  THEN 'parkway'    WHEN 'hwy'   THEN 'highway'
    WHEN 'rdg'   THEN 'ridge'      WHEN 'xing'  THEN 'crossing'   WHEN 'ter'   THEN 'terrace'    WHEN 'terr'  THEN 'terrace'
    WHEN 'pt'    THEN 'point'      WHEN 'crk'   THEN 'creek'      WHEN 'hl'    THEN 'hill'       WHEN 'hls'   THEN 'hills'
    WHEN 'holw'  THEN 'hollow'     WHEN 'lk'    THEN 'lake'       WHEN 'brg'   THEN 'bridge'     WHEN 'brk'   THEN 'brook'
    WHEN 'est'   THEN 'estates'    WHEN 'gln'   THEN 'glen'       WHEN 'grv'   THEN 'grove'      WHEN 'knl'   THEN 'knoll'
    WHEN 'lndg'  THEN 'landing'    WHEN 'mdw'   THEN 'meadow'     WHEN 'mdws'  THEN 'meadows'    WHEN 'ml'    THEN 'mill'
    WHEN 'mls'   THEN 'mills'      WHEN 'mt'    THEN 'mount'      WHEN 'mtn'   THEN 'mountain'   WHEN 'psge'  THEN 'passage'
    WHEN 'rnch'  THEN 'ranch'      WHEN 'spg'   THEN 'spring'     WHEN 'spgs'  THEN 'springs'    WHEN 'vly'   THEN 'valley'
    WHEN 'vw'    THEN 'view'       WHEN 'vis'   THEN 'vista'      WHEN 'frk'   THEN 'fork'       WHEN 'frks'  THEN 'forks'
    WHEN 'cv'    THEN 'cove'       WHEN 'bnd'   THEN 'bend'       WHEN 'n'     THEN 'north'      WHEN 's'     THEN 'south'
    WHEN 'e'     THEN 'east'       WHEN 'w'     THEN 'west'       WHEN 'ne'    THEN 'northeast'  WHEN 'nw'    THEN 'northwest'
    WHEN 'se'    THEN 'southeast'  WHEN 'sw'    THEN 'southwest'
    ELSE tok
  END
$$;

-- The street part of the key: the pre-2026-12 address_group_key, token for
-- token. (dedup.ts computeStreetKey; same output as mls_normalize_key on
-- every production row, and mls_normalize_key stays for reference.)
CREATE OR REPLACE FUNCTION mls_street_key(p_number text, p_name text, p_suffix text, p_city text)
RETURNS text LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE
  v_street text;
  v_city   text;
  toks     text[];
  n        int;
BEGIN
  v_street := mls_dedup_clean(concat_ws(' ', nullif(p_number, ''), nullif(p_name, ''), nullif(p_suffix, '')));
  v_city := replace(mls_dedup_clean(p_city), ' ', '');
  IF v_street = '' THEN
    RETURN v_city;
  END IF;
  toks := string_to_array(v_street, ' ');
  n := array_length(toks, 1);
  FOR i IN 1..n LOOP
    toks[i] := mls_dedup_expand_suffix(toks[i]);
  END LOOP;
  WHILE n > 1 AND toks[n] IN (
    'road', 'drive', 'street', 'avenue', 'boulevard', 'court', 'lane',
    'circle', 'place', 'terrace', 'trail', 'parkway', 'highway', 'way',
    'loop', 'alley', 'path', 'row', 'pike', 'plaza', 'square'
  ) LOOP
    n := n - 1;
  END LOOP;
  RETURN array_to_string(toks[1:n], '') || v_city;
END;
$$;

-- "Unit #4-B" -> "4b". (dedup.ts normalizeUnit)
CREATE OR REPLACE FUNCTION mls_dedup_unit(p_unit text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT coalesce(string_agg(t, '' ORDER BY ord), '')
    FROM unnest(string_to_array(regexp_replace(mls_dedup_ascii_lower(p_unit), '[^a-z0-9]', ' ', 'g'), ' '))
         WITH ORDINALITY AS x(t, ord)
   WHERE t <> '' AND t NOT IN ('unit', 'apt', 'apartment', 'suite', 'ste')
$$;

-- "", "0", "00", "99999", "TBD", "N/A", "Off": no real street number.
-- (dedup.ts isPlaceholderStreetNumber)
CREATE OR REPLACE FUNCTION mls_dedup_is_placeholder_number(p_number text)
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT n = '' OR n ~ '^0+$' OR n ~ '^9{4,}$'
      OR n IN ('tbd', 'tba', 'na', 'off', 'offof', 'topof', 'land', 'landoff',
               'xxxx', 'tobedetermined', 'unknown', 'none')
    FROM (SELECT regexp_replace(mls_dedup_ascii_lower(p_number), '[^a-z0-9]', '', 'g') AS n) s
$$;

-- Lot size as hundredths of an acre, "1.19", or '' when unknown.
-- float8 arithmetic on purpose: numeric -> float8 gives the same double the
-- sync function had (the column holds its shortest decimal form), and
-- floor(x * 100 + 0.5) in float8 is what dedup.ts lotAcresTag computes.
CREATE OR REPLACE FUNCTION mls_dedup_lot_acres_tag(p_acres numeric, p_sqft numeric)
RETURNS text LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE
  a float8;
  h bigint;
BEGIN
  IF p_acres > 0 THEN
    a := p_acres::float8;
  ELSIF p_sqft > 0 THEN
    a := p_sqft::float8 / 43560::float8;
  ELSE
    RETURN '';
  END IF;
  IF NOT (a < 1000000::float8) THEN
    RETURN '';
  END IF;
  h := floor(a * 100::float8 + 0.5::float8)::bigint;
  RETURN (h / 100)::text || '.' || lpad((h % 100)::text, 2, '0');
END;
$$;

-- The address_group_key. Pass the stored (Rule 7-masked) column values.
-- (dedup.ts computeAddressGroupKey; keep the two identical.)
CREATE OR REPLACE FUNCTION mls_address_group_key(
  p_street_number        text,
  p_street_name          text,
  p_street_suffix        text,
  p_unit_number          text,
  p_city                 text,
  p_lot_size_acres       numeric,
  p_lot_size_square_feet numeric,
  p_property_type        text,
  p_property_sub_type    text
)
RETURNS text LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE
  v_name   text := coalesce(p_street_name, '');
  v_multi  boolean;
  v_unit   text := '';
  v_key    text;
  v_tag    text;
  toks     text[];
  n        int;
  v_id     text;
  v_des    text;
  v_before text;
  v_cut    int;
BEGIN
  -- Condos, townhomes and leases: a bare unit number identifies the property.
  v_multi := mls_dedup_ascii_lower(p_property_sub_type) ~ 'condo|townh'
          OR mls_dedup_ascii_lower(p_property_type) ~ 'lease';

  IF mls_dedup_clean(p_unit_number) <> '' THEN
    IF v_multi OR mls_dedup_ascii_lower(p_unit_number) ~ '(^|[^a-z])(unit|apt|apartment|suite|ste)([^a-z]|$)' THEN
      v_unit := mls_dedup_unit(p_unit_number);
    END IF;
  ELSE
    -- A unit written at the end of street_name (dedup.ts splitStreetUnit).
    toks := array_remove(string_to_array(
              regexp_replace(
                regexp_replace(
                  regexp_replace(replace(mls_dedup_ascii_lower(v_name), '#', ' # '), '[^a-z0-9 #]', '', 'g'),
                  ' +', ' ', 'g'),
                '^ | $', '', 'g'),
              ' '), '');
    n := coalesce(array_length(toks, 1), 0);
    IF n >= 3 THEN
      v_id := toks[n];
      v_des := toks[n - 1];
      v_cut := NULL;
      IF v_id <> '#' AND (v_id ~ '[0-9]' OR length(v_id) = 1) THEN
        IF v_des IN ('unit', 'apt', 'apartment', 'suite', 'ste') THEN
          v_cut := n - 2;
        ELSIF v_des = '#' THEN
          v_before := toks[n - 2];
          IF v_before IN ('unit', 'apt', 'apartment', 'suite', 'ste') THEN
            v_cut := n - 3;
          ELSIF v_before IN ('lot', 'lots', 'lt', 'tract', 'tr') OR NOT v_multi THEN
            v_cut := NULL;
          ELSE
            v_cut := n - 2;
          END IF;
        END IF;
      END IF;
      IF v_cut IS NOT NULL AND v_cut >= 1 THEN
        v_name := array_to_string(toks[1:v_cut], ' ');
        v_unit := mls_dedup_unit(v_id);
      END IF;
    END IF;
  END IF;

  v_key := mls_street_key(p_street_number, v_name, p_street_suffix, p_city);
  IF v_unit <> '' THEN
    v_key := v_key || '#' || v_unit;
  END IF;

  IF mls_dedup_is_placeholder_number(p_street_number)
     AND mls_dedup_clean(concat_ws(' ', coalesce(p_street_number, ''), coalesce(p_street_name, ''), coalesce(p_street_suffix, '')))
         !~ '(^| )(lot|lots|lt|tract|tr) ?[0-9]' THEN
    v_tag := mls_dedup_lot_acres_tag(p_lot_size_acres, p_lot_size_square_feet);
    IF v_tag <> '' THEN
      v_key := v_key || '@' || v_tag;
    END IF;
  END IF;

  RETURN v_key;
END;
$$;


-- ── 4. Winner recalculation: always exactly one winner per group ──────────
-- Order: active + viewable rows first (any status as a fallback so the
-- group keeps a primary row); within that, leases after every for-sale row;
-- then, as in 20260521000008, quality_score DESC, modification_timestamp
-- DESC, media_count DESC, listing_key ASC.
-- Leases rank last because the public site hides commercial leases through
-- RLS (20261222000010): a lease winning a group would hide the for-sale
-- listing at the same address. On 2026-12-21, 7 for-sale listings (6
-- commercial sales, 1 land) had a commercial lease as their group winner.
-- The for-sale row now wins and gets photos through the normal crons.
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

  SELECT listing_key
    INTO new_winner_key
    FROM mls_listings
   WHERE address_group_key = grp
     AND mlg_can_view = true
     AND standard_status IN ('Active', 'Pending', 'Active Under Contract')
   ORDER BY coalesce(property_type IN ('Residential Lease', 'Commercial Lease'), false) ASC,
            quality_score DESC,
            modification_timestamp DESC NULLS LAST,
            media_count DESC,
            listing_key ASC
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


-- ── 5. Trigger: also recalc when a row is deleted ─────────────────────────
-- Still does not watch is_winner, so the recalc's own flag updates do not
-- re-fire it.

CREATE OR REPLACE FUNCTION mls_listings_winner_trigger()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM mls_recalc_winner(NEW.address_group_key);
  ELSIF TG_OP = 'UPDATE' THEN
    PERFORM mls_recalc_winner(NEW.address_group_key);
    IF OLD.address_group_key IS DISTINCT FROM NEW.address_group_key THEN
      PERFORM mls_recalc_winner(OLD.address_group_key);
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    -- A deleted winner would otherwise leave its twins with no winner.
    PERFORM mls_recalc_winner(OLD.address_group_key);
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER mls_listings_winner_recalc
AFTER INSERT OR DELETE OR UPDATE OF
  address_group_key, quality_score, media_count, standard_status, mlg_can_view
ON mls_listings
FOR EACH ROW
EXECUTE FUNCTION mls_listings_winner_trigger();


-- ── 6. New keyed rows start as losers ─────────────────────────────────────
-- Only the election sets is_winner = true on a keyed row. A keyless row is
-- a group of one and starts as its winner, as before. Runs on real inserts
-- only: on an upsert that hits an existing row, PostgREST's DO UPDATE SET
-- lists just the payload columns, so the stored is_winner is kept.

ALTER TABLE mls_listings ALTER COLUMN is_winner SET DEFAULT false;

CREATE OR REPLACE FUNCTION mls_listings_winner_initial()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.is_winner := coalesce(NEW.address_group_key, '') = '';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER mls_listings_winner_initial
BEFORE INSERT ON mls_listings
FOR EACH ROW
EXECUTE FUNCTION mls_listings_winner_initial();


-- ── 7. Re-seed every key, then recalc every group once ────────────────────
-- One DO block = one transaction. The SHARE ROW EXCLUSIVE lock makes sync
-- writes wait (the site keeps reading) so nothing lands while the per-row
-- trigger is off; if anything fails, the whole block rolls back, trigger
-- state included. The trigger is off during the re-seed so rows don't each
-- recalc their old and new groups mid-move; the loop then recalcs each
-- group once. Only rows whose key actually changes are updated, to keep
-- dead tuples (and index churn) small. Keyless rows (closed comps, see
-- section 1) are left keyless. Re-running is a no-op.

DO $$
DECLARE
  grp       text;
  n_rekeyed int;
  n_groups  int := 0;
BEGIN
  LOCK TABLE mls_listings IN SHARE ROW EXCLUSIVE MODE;
  ALTER TABLE mls_listings DISABLE TRIGGER mls_listings_winner_recalc;

  UPDATE mls_listings l
     SET address_group_key = k.new_key
    FROM (
      SELECT listing_key,
             mls_address_group_key(street_number, street_name, street_suffix, unit_number,
                                   city, lot_size_acres, lot_size_square_feet,
                                   property_type, property_sub_type) AS new_key
       FROM mls_listings
       WHERE address_group_key IS NOT NULL
    ) k
   WHERE l.listing_key = k.listing_key
     AND l.address_group_key IS DISTINCT FROM k.new_key;
  GET DIAGNOSTICS n_rekeyed = ROW_COUNT;

  FOR grp IN
    SELECT DISTINCT address_group_key
      FROM mls_listings
     WHERE address_group_key IS NOT NULL
       AND address_group_key <> ''
  LOOP
    PERFORM mls_recalc_winner(grp);
    n_groups := n_groups + 1;
  END LOOP;

  ALTER TABLE mls_listings ENABLE TRIGGER mls_listings_winner_recalc;
  RAISE NOTICE 'dedup identity: re-keyed % rows, recalculated % groups', n_rekeyed, n_groups;
END $$;


-- ── 8. Photos that two listings share ─────────────────────────────────────
-- mls-sync used to put Canopy photos in an R2 folder named after the address
-- (listings/7-patton-avenue-asheville-nc/photo-1.jpg). Listings at one
-- address overwrote each other's files: on 2026-12-21, 12 folders were
-- already shared by two or more current winners (condo suites, lots on
-- numberless roads, and the duplicate winners above). With units and lots
-- now separate winners there would be many more. The new mls-sync writes
-- each listing to its own folder (address slug + listing id). Clearing
-- local_url on every photo row whose folder serves more than one listing
-- makes backfill-media download those photos again into per-listing
-- folders (winners only, at its usual pace). Old objects stay in R2 until
-- someone deletes them; nothing points at them afterwards.

UPDATE mls_media
   SET local_url = ''
 WHERE local_url <> ''
   AND substring(local_url FROM '(?:^|/)listings/([^/]+)/') IN (
     SELECT substring(local_url FROM '(?:^|/)listings/([^/]+)/') AS folder
       FROM mls_media
      WHERE local_url <> ''
      GROUP BY 1
     HAVING count(DISTINCT listing_key) > 1
   );

RESET statement_timeout;
RESET lock_timeout;
