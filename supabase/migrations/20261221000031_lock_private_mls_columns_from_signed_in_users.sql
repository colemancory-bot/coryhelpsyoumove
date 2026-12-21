-- ═══════════════════════════════════════════════════════════════════════
-- Lock broker-private mls_listings columns from signed-in site users
-- ═══════════════════════════════════════════════════════════════════════
-- WHY: 20260530000001 revoked anon's table-wide SELECT and granted back only
-- IDX-displayable columns, but left authenticated (any free site account)
-- with Supabase's default table-wide SELECT. The row policies ("Public can
-- read IDX-eligible active winners" / "... losers for attribution") have no
-- TO clause, so they apply to authenticated too. Net effect: any signed-in
-- visitor can read private_remarks, showing_instructions, lock box, occupant,
-- showing contact and compensation columns, and raw_data (OwnerName and the
-- rest of the broker back office record) on every publicly listed home.
--
-- VERIFIED on prod 2026-12-21 (read-only catalog queries, no test account):
--   mls_listings ACL: authenticated=arwdDxtm (table-wide), anon column-level
--   has_column_privilege('authenticated', ..., 'private_remarks' |
--     'showing_instructions' | 'raw_data' | 'lock_box_type', 'SELECT') = true
--   policies on mls_listings: the two public SELECT policies above (roles
--     {public}) and "Admin can manage listings" (ALL, profiles.role='admin')
--
-- Also trimmed from BOTH client roles here:
--   list_agent_email  Canopy marks List Agent Email "VOW Display Only"
--   expiration_date   CSAR's IDX feed drops expiration dates
--   directions        gate / lock box codes in free text; anon already lost
--                     it in 20261221000010 (#122, applied on prod
--                     2026-12-21); repeating the revoke is a no-op for anon
-- No public code path selects these columns (app.js, listing-share,
-- og-listings worker, listings_bulk/search_listings/home_featured RPCs).
-- Directions still reach the listing page through listing_more_facts()
-- (SECURITY DEFINER, gate-code filter).
--
-- FIX:
--   1. anon: revoke the three columns above.
--   2. authenticated: revoke table-wide SELECT and grant back exactly the
--      columns anon can read, so a signed-in visitor sees what an anonymous
--      one sees and the two lists cannot drift.
--   3. Admin path: public.is_admin() + view public.mls_listings_admin
--      (owner rights, rows only when is_admin()). The admin CRM (crm.js) and
--      the admin block of the listing overlay (app.js) read private columns
--      through the view. service_role (edge functions, afkbroker's
--      server-side reader) is untouched.
--
-- DEPENDS ON the profiles.role lock: 20261221000030_profiles_lock_role.sql
-- (PR #126, trigger profiles_protect_role; already applied on prod
-- 2026-12-21). Without it any account can make itself admin and read the
-- view. Step 0 checks the lock itself (the trigger, or role not writable by
-- column privilege), not the migration version.
--
-- APPLYING: prod already has 20261221000040, which sorts after this file, so
-- `supabase db push` needs `--include-all`. First copy in any prod-only
-- migration files still missing from main (as of 2026-12-21:
-- 20260824000001, 20260824000002, 20261209000001) and dry-run; it should
-- list only this file.
--
-- DEPLOY ORDER: apply this migration, then merge the crm.js / app.js change
-- that switches the admin reads to mls_listings_admin. Between the two, admin
-- private fields (CRM listing detail, raw RESO panel, CMA subject/comp load,
-- admin notes on the listing overlay) fail with "permission denied"; the
-- public site is unaffected.
--
-- ADDING A COLUMN to mls_listings later: grant it to anon AND authenticated
-- if it is public, and re-run the CREATE OR REPLACE VIEW below so the admin
-- view picks it up (SELECT * is expanded when the view is created).
-- ═══════════════════════════════════════════════════════════════════════

-- 0. Refuse to run before the profiles.role lock ─────────────────────────
-- Either lock counts: the profiles_protect_role trigger (enabled, BEFORE,
-- FOR EACH ROW, on INSERT and UPDATE), or no client role holding INSERT /
-- UPDATE on profiles.role.
DO $$
DECLARE
  trigger_lock boolean;
  grant_lock boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM pg_trigger t
    WHERE t.tgrelid = 'public.profiles'::regclass
      AND t.tgname = 'profiles_protect_role'
      AND NOT t.tgisinternal
      AND t.tgenabled <> 'D'
      AND (t.tgtype & 1) = 1    -- FOR EACH ROW
      AND (t.tgtype & 2) = 2    -- BEFORE
      AND (t.tgtype & 4) = 4    -- INSERT
      AND (t.tgtype & 16) = 16  -- UPDATE
  ) INTO trigger_lock;

  SELECT NOT (
       has_column_privilege('authenticated', 'public.profiles', 'role', 'UPDATE')
    OR has_column_privilege('authenticated', 'public.profiles', 'role', 'INSERT')
    OR has_column_privilege('anon', 'public.profiles', 'role', 'UPDATE')
    OR has_column_privilege('anon', 'public.profiles', 'role', 'INSERT')
  ) INTO grant_lock;

  IF NOT (trigger_lock OR grant_lock) THEN
    RAISE EXCEPTION 'profiles.role is not locked (no profiles_protect_role trigger, and clients can write role): apply 20261221000030_profiles_lock_role first';
  END IF;
END $$;

-- 1. anon: drop VOW-only / non-IDX / access-code columns ─────────────────
REVOKE SELECT (list_agent_email, expiration_date, directions)
  ON public.mls_listings FROM anon;

-- 2. authenticated: same columns as anon, nothing more ───────────────────
REVOKE SELECT ON public.mls_listings FROM authenticated;

DO $$
DECLARE
  cols text;
BEGIN
  SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO cols
  FROM pg_attribute a
  WHERE a.attrelid = 'public.mls_listings'::regclass
    AND a.attnum > 0
    AND NOT a.attisdropped
    AND has_column_privilege('anon', a.attrelid, a.attnum, 'SELECT');

  IF cols IS NULL THEN
    RAISE EXCEPTION 'anon has no SELECT columns on mls_listings; refusing to mirror an empty grant';
  END IF;

  EXECUTE format('GRANT SELECT (%s) ON public.mls_listings TO authenticated', cols);
END $$;

-- 3. Admin path ──────────────────────────────────────────────────────────
-- Same test as the existing admin RLS policies, in one place.
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = (SELECT auth.uid()) AND role = 'admin'
  );
$$;

COMMENT ON FUNCTION public.is_admin() IS
  'True when the calling user''s profiles.role is admin. Gates public.mls_listings_admin.';

REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role;

-- Owner-rights view: column privileges and RLS of mls_listings are checked
-- against the view owner (postgres), so admins get every column and row.
-- The is_admin() filter is the only gate; it is row-independent, so the
-- planner runs it once before scanning. security_barrier keeps caller
-- filters from being evaluated ahead of it.
CREATE OR REPLACE VIEW public.mls_listings_admin
WITH (security_barrier = true)
AS
SELECT * FROM public.mls_listings
WHERE public.is_admin();

COMMENT ON VIEW public.mls_listings_admin IS
  'Admin-only full read of mls_listings (private BBO columns, raw_data, all statuses). Returns no rows unless is_admin(). Read-only.';

-- Supabase default privileges give new views ALL to anon/authenticated, and
-- a simple view is auto-updatable with the owner's rights: strip everything
-- and allow SELECT only.
REVOKE ALL ON public.mls_listings_admin FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.mls_listings_admin TO authenticated;

-- 4. Fail the migration if anything is still exposed ─────────────────────
DO $$
DECLARE
  bad text;
BEGIN
  -- Private / non-IDX columns: unreadable for both client roles.
  SELECT string_agg(r || '.' || c, ', ') INTO bad
  FROM unnest(ARRAY['anon', 'authenticated']) AS r,
       unnest(ARRAY[
         'private_remarks', 'showing_instructions',
         'showing_contact_name', 'showing_contact_phone', 'showing_contact_type',
         'occupant_name', 'occupant_phone', 'occupant_type',
         'lock_box_type', 'lock_box_serial_number', 'lock_box_location',
         'buyer_agency_compensation', 'sub_agency_compensation',
         'transaction_broker_compensation', 'listing_agreement',
         'concessions_amount', 'concessions_comments', 'internet_whole_listing',
         'raw_data', 'directions', 'list_agent_email', 'expiration_date'
       ]) AS c
  WHERE has_column_privilege(r, 'public.mls_listings', c, 'SELECT');
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'private mls_listings columns still readable: %', bad;
  END IF;

  -- anon and authenticated read exactly the same columns.
  SELECT string_agg(a.attname, ', ') INTO bad
  FROM pg_attribute a
  WHERE a.attrelid = 'public.mls_listings'::regclass
    AND a.attnum > 0
    AND NOT a.attisdropped
    AND has_column_privilege('anon', a.attrelid, a.attnum, 'SELECT')
        <> has_column_privilege('authenticated', a.attrelid, a.attnum, 'SELECT');
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'anon and authenticated column grants differ on: %', bad;
  END IF;

  -- The site's public selects still work (spot check).
  SELECT string_agg(c, ', ') INTO bad
  FROM unnest(ARRAY[
    'listing_key', 'listing_id', 'list_price', 'full_address', 'public_remarks',
    'attribution_contact', 'restrictions', 'modification_timestamp', 'list_date'
  ]) AS c
  WHERE NOT has_column_privilege('authenticated', 'public.mls_listings', c, 'SELECT');
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'authenticated lost public columns: %', bad;
  END IF;

  -- Admin view: authenticated SELECT only, nothing for anon.
  IF has_table_privilege('anon', 'public.mls_listings_admin', 'SELECT')
     OR has_table_privilege('authenticated', 'public.mls_listings_admin', 'INSERT')
     OR has_table_privilege('authenticated', 'public.mls_listings_admin', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.mls_listings_admin', 'DELETE')
     OR NOT has_table_privilege('authenticated', 'public.mls_listings_admin', 'SELECT') THEN
    RAISE EXCEPTION 'mls_listings_admin privileges are not SELECT-for-authenticated-only';
  END IF;

  IF has_function_privilege('anon', 'public.is_admin()', 'EXECUTE') THEN
    RAISE EXCEPTION 'anon can still execute is_admin()';
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';

-- Verify after apply:
--   Signed in as an ordinary site account (browser console on the site):
--     await _sb.from('mls_listings').select('private_remarks').limit(1)
--         -> error "permission denied for table mls_listings"
--     await _sb.from('mls_listings_admin').select('listing_key').limit(1)
--         -> data: []   (no error, no rows)
--     The public site (search, listing overlay, town pages) works as before.
--   Signed in as the admin account:
--     await _sb.from('mls_listings_admin').select('private_remarks').limit(1)
--         -> one row
--   Anon key only:
--     GET /rest/v1/mls_listings_admin?select=listing_key -> 401/permission denied
