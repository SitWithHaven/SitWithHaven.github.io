-- Sit with Haven: Supabase schema (run once in the Supabase SQL Editor)
-- Stores each workspace's data as one JSON document, protected by Row Level Security.

create table if not exists public.workspaces (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null references auth.users(id) on delete restrict default auth.uid(),
  name        text not null default 'My workspace',
  data        jsonb not null default '{}'::jsonb,
  version     integer not null default 1,
  updated_at  timestamptz not null default now()
);

create table if not exists public.workspace_members (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id      uuid not null references auth.users(id) on delete cascade,
  member_role  text not null default 'editor' check (member_role in ('owner','editor','viewer')),
  created_at   timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

-- The creator of a workspace becomes its owner automatically.
create or replace function public.add_workspace_owner()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.workspace_members (workspace_id, user_id, member_role)
  values (new.id, new.owner_id, 'owner');
  return new;
end $$;

drop trigger if exists workspaces_add_owner on public.workspaces;
create trigger workspaces_add_owner after insert on public.workspaces
for each row execute function public.add_workspace_owner();

alter table public.workspaces enable row level security;
alter table public.workspace_members enable row level security;

-- Helper that avoids recursive policies.
create or replace function public.is_member(ws uuid, roles text[] default array['owner','editor','viewer'])
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.workspace_members
    where workspace_id = ws and user_id = auth.uid() and member_role = any(roles)
  );
$$;

drop policy if exists "members read workspace" on public.workspaces;
create policy "members read workspace" on public.workspaces
  for select to authenticated using (public.is_member(id));

drop policy if exists "users create own workspace" on public.workspaces;
create policy "users create own workspace" on public.workspaces
  for insert to authenticated with check (owner_id = auth.uid());

drop policy if exists "owners and editors update workspace" on public.workspaces;
create policy "owners and editors update workspace" on public.workspaces
  for update to authenticated
  using (public.is_member(id, array['owner','editor']))
  with check (public.is_member(id, array['owner','editor']));

drop policy if exists "owners delete workspace" on public.workspaces;
create policy "owners delete workspace" on public.workspaces
  for delete to authenticated using (public.is_member(id, array['owner']));

drop policy if exists "read own memberships" on public.workspace_members;
create policy "read own memberships" on public.workspace_members
  for select to authenticated using (user_id = auth.uid());

-- Keep updated_at honest.
create or replace function public.touch_workspace()
returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;

drop trigger if exists workspaces_touch on public.workspaces;
create trigger workspaces_touch before update on public.workspaces
for each row execute function public.touch_workspace();

-- To add a staff member later (they must sign up first), run:
--   insert into public.workspace_members (workspace_id, user_id, member_role)
--   select '<workspace-id>', id, 'editor' from auth.users where email = 'staff@example.com';
