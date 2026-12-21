-- ═══════════════════════════════════════════════════════════════════════
-- Stop signed-in users from changing their own profiles.role
-- ═══════════════════════════════════════════════════════════════════════
-- DO NOT PUSH UNTIL CORY APPROVES APPLYING TO PRODUCTION.
--
-- PROBLEM (verified on production 2026-12-21 with a rolled-back probe):
-- profiles.role = 'admin' is the admin rule for the whole CRM. 29 RLS
-- policies use it (contacts, chat_conversations, documents, transactions,
-- tasks, reviews, cma_*, mls_listings non-IDX rows, ...), and the CRM page,
-- review-request and the CMA functions check it too. But the only UPDATE
-- policy on profiles is "Users can update own profile" (USING auth.uid() = id,
-- no WITH CHECK, no column list), and authenticated holds UPDATE on every
-- column. So anyone who signs up on the site can run
--   update profiles set role = 'admin' where id = auth.uid()
-- through the public REST API and become a full CRM admin. The probe, run as
-- an ordinary user inside a transaction that was then aborted, changed 1 row.
-- "Users can insert own profile" has the same gap for a user whose profile
-- row does not exist yet.
--
-- FIX: a BEFORE INSERT OR UPDATE trigger. When the statement runs as anon or
-- authenticated (every request through the REST API), an INSERT always gets
-- role 'user' and an UPDATE that changes role is rejected. Requests as
-- service_role, the dashboard (postgres), and SECURITY DEFINER functions such
-- as handle_new_user() are not affected, so Cory can still grant admin from
-- the dashboard or with the service-role key.
--
-- The site never sends role: app.js upserts/updates only id, first_name,
-- last_name, email and phone. An upsert of an existing row (ON CONFLICT DO
-- UPDATE) updates only the columns sent, so role keeps its old value and the
-- check passes, including for the admin's own profile.
--
-- ORDER: independent of the other pending migrations. If a migration with a
-- later timestamp (for example 20261221000040) is applied first, push this one
-- with `supabase db push --include-all`.
-- ═══════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.profiles_protect_role()
RETURNS trigger
LANGUAGE plpgsql
-- SECURITY INVOKER (the default) on purpose: current_user must be the caller.
SET search_path = ''
AS $fn$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    IF TG_OP = 'INSERT' THEN
      NEW.role := 'user';
    ELSIF NEW.role IS DISTINCT FROM OLD.role THEN
      RAISE EXCEPTION 'profiles.role can only be changed by an administrator'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

-- Trigger functions are not callable directly, but keep the API roles off it.
REVOKE ALL ON FUNCTION public.profiles_protect_role() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS profiles_protect_role ON public.profiles;
CREATE TRIGGER profiles_protect_role
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.profiles_protect_role();
