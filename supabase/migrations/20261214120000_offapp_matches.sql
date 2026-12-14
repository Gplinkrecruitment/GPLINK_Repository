-- Off-app practice matches: staff match a doctor who has NO app account (a
-- lead) to a job opening and send them a private link. One row per
-- doctor + opening. The link (/pages/practice-match?t=<token>) shows the
-- practice with its NAME HIDDEN; the doctor taps Accept or "Not for me".
-- On Accept the server creates (or finds) their account and files a normal
-- gp_applications row as an accepted match, then stamps user_id and
-- application_id here.
--
-- Written by POST /api/ats/offapp-matches (+ /action) and the public
-- /api/public/practice-match routes; pure rules live in lib/offapp-matches.js.
--
-- "Expired" is NOT a stored status: a 'sent' row past expires_at is treated as
-- expired on read. accept_claimed_at is the double-tap guard: an accept claims
-- the row with a conditional update before it creates anything, so two taps
-- cannot create two applications.
create table if not exists public.offapp_matches (
  id uuid primary key default gen_random_uuid(),
  token text not null unique,
  batch_id uuid,
  enquiry_id uuid null references public.site_enquiries(id) on delete set null,
  doctor_name text not null,
  doctor_email text not null,
  doctor_phone text,
  career_role_id bigint null references public.career_roles(id) on delete set null,
  note text,
  status text not null default 'sent' check (status in ('sent','accepted','declined','cancelled')),
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  email_sent_at timestamptz,
  whatsapp_sent_at timestamptz,
  first_viewed_at timestamptz,
  last_viewed_at timestamptz,
  view_count integer not null default 0,
  responded_at timestamptz,
  decline_reason text,
  expires_at timestamptz not null,
  accept_claimed_at timestamptz,
  user_id uuid,
  application_id uuid,
  metadata jsonb not null default '{}'::jsonb
);

-- Covers a table created by an earlier draft of this migration.
alter table public.offapp_matches add column if not exists accept_claimed_at timestamptz;

-- ── RLS: service role only. The app reads/writes this table exclusively
-- through the service-role key (supabaseDbRequest), which bypasses RLS. RLS is
-- enabled with NO policies and every grant is revoked, so the public
-- anon/publishable key can never read a doctor's email/phone or a link token
-- through PostgREST.
alter table public.offapp_matches enable row level security;
revoke all on public.offapp_matches from anon, authenticated, public;

create index if not exists idx_offapp_matches_doctor_email on public.offapp_matches (lower(doctor_email));
create index if not exists idx_offapp_matches_enquiry_id on public.offapp_matches (enquiry_id);
create index if not exists idx_offapp_matches_status on public.offapp_matches (status);
create index if not exists idx_offapp_matches_created_at on public.offapp_matches (created_at desc);

-- updated_at bump on every write (public.set_updated_at() is defined in
-- 20260225014500_init_gp_link.sql).
drop trigger if exists trg_offapp_matches_updated_at on public.offapp_matches;
create trigger trg_offapp_matches_updated_at
before update on public.offapp_matches
for each row
execute function public.set_updated_at();
