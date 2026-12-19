-- Haven 2.0: retained property financial archive and client request workflow.
-- Additive only. Does not move, rewrite, or delete existing workspace JSON/financial records.
-- Internal archive tables live in the non-exposed private schema. Company operations must
-- be performed by a trusted Edge Function using server-side credentials, never browser JS.

create schema if not exists private;

-- Harden the existing membership helper before using it in archive-request RLS.
create or replace function public.is_member(ws uuid, roles text[] default array['owner','editor','viewer'])
returns boolean
language sql
stable
security definer
set search_path = ''
as $
  select exists (
    select 1 from public.workspace_members
    where workspace_id = ws
      and user_id = (select auth.uid())
      and member_role = any(roles)
  );
$;

create table if not exists private.company_staff (
  user_id uuid primary key references auth.users(id) on delete restrict,
  staff_role text not null check (staff_role in ('records_admin','finance_reviewer','compliance_reviewer')),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users(id) on delete restrict
);

create table if not exists private.property_financial_archive (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete restrict,
  property_id text not null,
  property_name text not null,
  lifecycle_status text not null check (lifecycle_status in ('sold','archived','retired')),
  lifecycle_date date,
  lifecycle_reason text not null,
  source_workspace_version integer,
  financial_snapshot jsonb not null,
  snapshot_created_at timestamptz not null default now(),
  snapshot_created_by uuid references auth.users(id) on delete restrict,
  retention_hold boolean not null default false,
  retention_review_at date
);

create index if not exists property_financial_archive_workspace_property_idx
  on private.property_financial_archive (workspace_id, property_id);

create table if not exists public.property_archive_requests (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete restrict,
  property_id text not null,
  property_name text not null,
  requester_id uuid not null references auth.users(id) on delete restrict default auth.uid(),
  requester_email text not null,
  requested_record_types text[] not null default array['financial_summary']::text[],
  date_from date,
  date_to date,
  purpose text not null,
  preferred_delivery text not null default 'secure_portal'
    check (preferred_delivery in ('secure_portal','verified_email','other')),
  status text not null default 'submitted'
    check (status in ('submitted','under_review','approved','denied','fulfilled','cancelled')),
  submitted_at timestamptz not null default now(),
  constraint property_archive_requests_date_range check (date_from is null or date_to is null or date_from <= date_to),
  constraint property_archive_requests_purpose_nonempty check (length(trim(purpose)) > 0)
);

create index if not exists property_archive_requests_workspace_idx
  on public.property_archive_requests (workspace_id, submitted_at desc);

create index if not exists property_archive_requests_requester_idx
  on public.property_archive_requests (requester_id, submitted_at desc);

create table if not exists private.property_archive_audit (
  id uuid primary key default gen_random_uuid(),
  request_id uuid references public.property_archive_requests(id) on delete restrict,
  archive_id uuid references private.property_financial_archive(id) on delete restrict,
  workspace_id uuid references public.workspaces(id) on delete restrict,
  property_id text,
  actor_id uuid references auth.users(id) on delete restrict,
  event_type text not null check (event_type in (
    'request_reviewed','request_approved','request_denied','archive_viewed',
    'records_exported','records_released','retention_hold_set','retention_hold_removed'
  )),
  event_reason text not null,
  released_record_types text[] not null default '{}'::text[],
  delivery_method text,
  created_at timestamptz not null default now()
);

create index if not exists property_archive_audit_request_idx
  on private.property_archive_audit (request_id, created_at desc);

-- Exposed clients may submit and inspect only their own requests. They cannot approve,
-- change status, delete requests, or query the internal archive/audit tables.
alter table public.property_archive_requests enable row level security;
alter table private.company_staff enable row level security;
alter table private.property_financial_archive enable row level security;
alter table private.property_archive_audit enable row level security;

revoke all on table public.property_archive_requests from anon, authenticated;
grant select, insert on table public.property_archive_requests to authenticated;

drop policy if exists "clients submit archive requests for their workspace" on public.property_archive_requests;
create policy "clients submit archive requests for their workspace"
  on public.property_archive_requests
  for insert to authenticated
  with check (
    requester_id = (select auth.uid())
    and public.is_member(workspace_id)
  );

drop policy if exists "clients view only their own archive requests" on public.property_archive_requests;
create policy "clients view only their own archive requests"
  on public.property_archive_requests
  for select to authenticated
  using (
    requester_id = (select auth.uid())
    and public.is_member(workspace_id)
  );

-- Internal tables are not exposed to anon/authenticated. Only trusted server functions
-- using the service role may access them. Never put the service-role key in the website.
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;

revoke all on table private.company_staff from public, anon, authenticated;
revoke all on table private.property_financial_archive from public, anon, authenticated;
revoke all on table private.property_archive_audit from public, anon, authenticated;

grant select, insert, update on table private.company_staff to service_role;
grant select, insert on table private.property_financial_archive to service_role;
grant select, insert on table private.property_archive_audit to service_role;
grant select, update on table public.property_archive_requests to service_role;

-- Financial snapshots and audit events are append-only. Corrections are new records/events.
create or replace function private.reject_archive_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'Archived financial snapshots and archive audit events are append-only';
end;
$$;

drop trigger if exists property_financial_archive_no_change on private.property_financial_archive;
create trigger property_financial_archive_no_change
  before update or delete on private.property_financial_archive
  for each row execute function private.reject_archive_mutation();

drop trigger if exists property_archive_audit_no_change on private.property_archive_audit;
create trigger property_archive_audit_no_change
  before update or delete on private.property_archive_audit
  for each row execute function private.reject_archive_mutation();

comment on table private.property_financial_archive is
  'Company-only retained snapshots of property financial history. Populate and retrieve only through trusted server-side functions.';
comment on table public.property_archive_requests is
  'Client-submitted requests for historical property records. Client roles can submit and view their own requests only.';
comment on table private.property_archive_audit is
  'Append-only audit trail for internal archive review, access, exports, and record release.';
