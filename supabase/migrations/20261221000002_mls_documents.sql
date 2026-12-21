-- ═══════════════════════════════════════════════════════════════════════
-- MLS documents: admin-only viewer for agent-uploaded Canopy documents
-- ═══════════════════════════════════════════════════════════════════════
-- WHAT: MLS Grid returns the documents a listing agent uploads (offer
-- instructions, seller disclosures, deeds, plats) when Property is read with
-- $expand=Documents. They come only on our broker back office (BO) feed, so
-- they are BO data and must NEVER reach anyone who is not an admin.
--
-- HOW: the mls-documents edge function (service role) lists a listing's
-- documents on demand, keeps their metadata here, and downloads a file only
-- when Cory opens it. The copy goes into the private `mls-documents` bucket
-- and the admin gets a 5 minute signed URL. Nothing is bulk-downloaded.
--
-- RULES this schema follows:
--   - MLS Grid: a MediaURL is only for downloading a local copy. It is never
--     shown to users and never stored or cached (it also expires after an
--     hour). So this table has NO url column; the function fetches a fresh
--     MediaURL from MLS Grid each time it needs to download.
--   - The bucket is private and has NO storage.objects policies for anon or
--     authenticated: only the service role can read or write it.
--   - The table is readable by admins only (profiles.role = 'admin') and
--     writable by the service role only (no insert/update/delete policies).
--
-- Idempotent: safe to run more than once.
-- ═══════════════════════════════════════════════════════════════════════

-- 1. Private bucket. 50 MB cap matches the function's download cap.
insert into storage.buckets (id, name, public, file_size_limit)
values ('mls-documents', 'mls-documents', false, 52428800)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit;

-- No policies on storage.objects for this bucket, on purpose. With RLS on
-- storage.objects, anon and authenticated cannot list, read, write or delete
-- anything in it; the service role bypasses RLS.

-- 2. Document metadata. One row per MLS Grid MediaKey.
create table if not exists public.mls_documents (
  media_key           text primary key,              -- MLS Grid MediaKey
  listing_key         text,                          -- Canopy ListingKey
  listing_id          text,                          -- Canopy ListingId (CAR...)
  originating_system  text default 'carolina',       -- MLS Grid OriginatingSystemName
  doc_type            text,                          -- ShortDescription, e.g. "Other"
  name                text,                          -- LongDescription, e.g. "OFFER INSTRUCTIONS"
  sort_order          int,                           -- Order
  mls_modified        timestamptz,                   -- MediaModificationTimestamp at the last listing
  storage_path        text,                          -- mls-documents/<path>; null until downloaded
  stored_modified     timestamptz,                   -- MediaModificationTimestamp of the stored copy
  bytes               int,
  content_type        text,
  last_listed_at      timestamptz,                   -- last time MLS Grid listed this document
  downloaded_at       timestamptz                    -- last media download from MLS Grid
);

create index if not exists idx_mls_documents_listing_id
  on public.mls_documents (listing_id);

alter table public.mls_documents enable row level security;

-- Admins may read. Nobody but the service role may write.
drop policy if exists "Admins can read MLS documents" on public.mls_documents;
create policy "Admins can read MLS documents" on public.mls_documents
  for select to authenticated
  using (exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.role = 'admin'
  ));

-- Defense in depth on top of RLS: the public role gets no table privileges at
-- all, and signed-in users get read only (RLS then limits it to admins).
revoke all on public.mls_documents from anon;
revoke insert, update, delete, truncate on public.mls_documents from authenticated;
grant select on public.mls_documents to authenticated;
grant all on public.mls_documents to service_role;

comment on table public.mls_documents is
  'Agent-uploaded Canopy MLS documents (BO data). Admin read only; written by the mls-documents edge function. Never stores MLS Grid MediaURLs.';
