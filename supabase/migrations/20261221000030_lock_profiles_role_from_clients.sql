-- ═══════════════════════════════════════════════════════════════════════
-- Stop signed-in users from making themselves admin (profiles.role)
-- ═══════════════════════════════════════════════════════════════════════
-- WHY: every admin RLS policy in this project (29 of them: contacts,
-- contact_notes, documents, transactions, tasks, chat_conversations, cma_*,
-- mls_*, reviews, user_activity, ...) checks
--     EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND role = 'admin')
-- but the policy "Users can update own profile" (USING auth.uid() = id, no
-- WITH CHECK, no column limit) plus Supabase's default table-wide UPDATE /
-- INSERT grant to authenticated means any free site account can run
--     update profiles set role = 'admin' where id = auth.uid();
-- through the public REST API and pass every admin policy.
--
-- VERIFIED on prod 2026-12-21 (read-only catalog queries, no test account):
--   has_column_privilege('authenticated','public.profiles','role','UPDATE') = true
--   has_column_privilege('authenticated','public.profiles','role','INSERT') = true
--   profiles policies: insert/update/select own row only, no column limits
--   triggers on profiles: on_profile_insert only (nothing guards role)
--   profiles.role values: 1 admin, 8 user
--
-- FIX: column-level privileges. Clients keep writing the columns they write
-- today and lose write access to role (and created_at). RLS is unchanged.
-- Client writes, checked in app.js on main:
--   profiles.upsert({ id, first_name, last_name, email, phone })  (x3)
--   profiles.update({ phone })
--   profiles.insert({ id, first_name, last_name, email, phone })
-- PostgREST upsert sets every payload column on conflict, id included, so id
-- stays in the UPDATE grant. RLS (USING auth.uid() = id, also used as the
-- check) still stops a user moving their row to another id.
-- New profiles get role = 'user' from the column default (handle_new_user()
-- runs as the function owner and does not set role).
--
-- anon loses INSERT/UPDATE entirely: every profiles policy needs auth.uid(),
-- which is NULL for anon, so anon could never write a row anyway.
--
-- To make someone admin from now on: SQL editor or the service role key.
-- ═══════════════════════════════════════════════════════════════════════

REVOKE INSERT, UPDATE ON public.profiles FROM anon, authenticated;

GRANT INSERT (id, first_name, last_name, email, phone) ON public.profiles TO authenticated;
GRANT UPDATE (id, first_name, last_name, email, phone) ON public.profiles TO authenticated;

-- Fail the migration if role is still writable from a client role, or if a
-- column the site writes lost its grant.
DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(r || ' ' || p || ' ' || c, ', ') INTO bad
  FROM unnest(ARRAY['anon', 'authenticated']) AS r,
       unnest(ARRAY['INSERT', 'UPDATE']) AS p,
       unnest(ARRAY['role', 'created_at']) AS c
  WHERE has_column_privilege(r, 'public.profiles', c, p);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'profiles columns still writable by a client role: %', bad;
  END IF;

  SELECT string_agg(p || ' ' || c, ', ') INTO bad
  FROM unnest(ARRAY['INSERT', 'UPDATE']) AS p,
       unnest(ARRAY['id', 'first_name', 'last_name', 'email', 'phone']) AS c
  WHERE NOT has_column_privilege('authenticated', 'public.profiles', c, p);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'authenticated lost a profiles grant the site needs: %', bad;
  END IF;
END $$;

-- Verify after apply, signed in as an ordinary (non-admin) site account:
--   update profiles set role = 'admin' where id = auth.uid();
--       -> permission denied for table profiles
--   update profiles set phone = '8285550100' where id = auth.uid();
--       -> 1 row (the account page and sign-up still work)
