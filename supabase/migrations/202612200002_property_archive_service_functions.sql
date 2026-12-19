-- Haven 2.0 archive service functions.
-- These functions are callable only with the server-side service-role credential.
-- Edge Functions must authenticate the caller and check private.company_staff first.

alter table public.property_archive_requests
  add column if not exists archive_id uuid references private.property_financial_archive(id) on delete restrict,
  add column if not exists reviewed_by uuid references auth.users(id) on delete restrict,
  add column if not exists reviewed_at timestamptz,
  add column if not exists decision_reason text,
  add column if not exists fulfilled_at timestamptz,
  add column if not exists released_record_types text[] not null default '{}'::text[];

alter table private.property_archive_audit
  drop constraint if exists property_archive_audit_event_type_check;
alter table private.property_archive_audit
  add constraint property_archive_audit_event_type_check
  check (event_type in (
    'archive_snapshot_created','request_reviewed','request_approved','request_denied',
    'archive_viewed','records_exported','records_released','retention_hold_set',
    'retention_hold_removed'
  ));

create or replace function public.admin_is_company_staff(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select auth.role() = 'service_role'
    and exists (
      select 1 from private.company_staff s
      where s.user_id = p_user_id and s.active = true
    );
$$;

create or replace function public.admin_list_property_archive_requests(p_status text default null)
returns setof public.property_archive_requests
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception 'Service access required';
  end if;
  return query
    select r.* from public.property_archive_requests r
    where p_status is null or r.status = p_status
    order by r.submitted_at asc;
end;
$$;

create or replace function public.admin_decide_property_archive_request(
  p_request_id uuid,
  p_actor_id uuid,
  p_status text,
  p_reason text
)
returns public.property_archive_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  updated_request public.property_archive_requests;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Service access required';
  end if;
  if p_status not in ('under_review','approved','denied') or length(trim(coalesce(p_reason,''))) = 0 then
    raise exception 'A valid decision and reason are required';
  end if;
  update public.property_archive_requests
    set status = p_status,
        reviewed_by = p_actor_id,
        reviewed_at = now(),
        decision_reason = left(trim(p_reason), 1000)
    where id = p_request_id
      and status in ('submitted','under_review')
    returning * into updated_request;
  if not found then
    raise exception 'Request not found or no longer reviewable';
  end if;
  insert into private.property_archive_audit
    (request_id, workspace_id, property_id, actor_id, event_type, event_reason)
  values
    (updated_request.id, updated_request.workspace_id, updated_request.property_id,
     p_actor_id, case when p_status = 'approved' then 'request_approved'
                      when p_status = 'denied' then 'request_denied'
                      else 'request_reviewed' end,
     left(trim(p_reason), 1000));
  return updated_request;
end;
$$;

create or replace function public.admin_capture_property_financial_archive(
  p_workspace_id uuid,
  p_property_id text,
  p_lifecycle_status text,
  p_lifecycle_date date,
  p_reason text,
  p_actor_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  workspace_data jsonb;
  property_record jsonb;
  property_units jsonb;
  property_unit_ids text[];
  financial_snapshot jsonb;
  new_archive_id uuid;
  workspace_version integer;
  property_name text;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Service access required';
  end if;
  if p_lifecycle_status not in ('sold','archived','retired') or length(trim(coalesce(p_reason,''))) = 0 then
    raise exception 'A valid lifecycle status and reason are required';
  end if;
  select w.data, w.version into workspace_data, workspace_version
    from public.workspaces w where w.id = p_workspace_id;
  if not found then raise exception 'Workspace not found'; end if;

  select item into property_record
    from jsonb_array_elements(coalesce(workspace_data->'properties','[]'::jsonb)) item
    where item->>'id' = p_property_id;
  if property_record is null then raise exception 'Property not found in workspace'; end if;
  property_name := coalesce(property_record->>'name', p_property_id);

  select coalesce(array_agg(unit->>'id'), array[]::text[]), coalesce(jsonb_agg(unit), '[]'::jsonb)
    into property_unit_ids, property_units
    from jsonb_array_elements(coalesce(workspace_data->'units','[]'::jsonb)) unit
    where coalesce(unit->>'propertyId','disiplina-village') = p_property_id;

  financial_snapshot := jsonb_build_object(
    'snapshotVersion', 1,
    'workspaceVersion', workspace_version,
    'capturedAt', now(),
    'property', property_record,
    'units', property_units,
    'charges', coalesce((select jsonb_agg(item) from jsonb_array_elements(coalesce(workspace_data->'charges','[]'::jsonb)) item where item->>'unitId' = any(property_unit_ids)), '[]'::jsonb),
    'payments', coalesce((select jsonb_agg(item) from jsonb_array_elements(coalesce(workspace_data->'payments','[]'::jsonb)) item where item->>'unitId' = any(property_unit_ids)), '[]'::jsonb),
    'maintenance', coalesce((select jsonb_agg(item) from jsonb_array_elements(coalesce(workspace_data->'maintenance','[]'::jsonb)) item where item->>'unitId' = any(property_unit_ids)), '[]'::jsonb),
    'violations', coalesce((select jsonb_agg(item) from jsonb_array_elements(coalesce(workspace_data->'violations','[]'::jsonb)) item where item->>'unitId' = any(property_unit_ids)), '[]'::jsonb),
    'tenantHistory', coalesce((select jsonb_agg(item) from jsonb_array_elements(coalesce(workspace_data->'tenantHistory','[]'::jsonb)) item where coalesce(item->>'propertyId', p_property_id) = p_property_id or item->>'unitId' = any(property_unit_ids)), '[]'::jsonb)
  );

  insert into private.property_financial_archive
    (workspace_id, property_id, property_name, lifecycle_status, lifecycle_date,
     lifecycle_reason, source_workspace_version, financial_snapshot, snapshot_created_by)
  values
    (p_workspace_id, p_property_id, property_name, p_lifecycle_status, p_lifecycle_date,
     left(trim(p_reason), 1000), workspace_version, financial_snapshot, p_actor_id)
  returning id into new_archive_id;

  insert into private.property_archive_audit
    (archive_id, workspace_id, property_id, actor_id, event_type, event_reason)
  values
    (new_archive_id, p_workspace_id, p_property_id, p_actor_id,
     'archive_snapshot_created', left(trim(p_reason), 1000));
  return new_archive_id;
end;
$$;

create or replace function public.admin_read_property_financial_archive(
  p_archive_id uuid,
  p_actor_id uuid,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  snapshot jsonb;
  archive_row private.property_financial_archive;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Service access required';
  end if;
  if length(trim(coalesce(p_reason,''))) = 0 then
    raise exception 'A reason is required to access archived financial records';
  end if;
  select * into archive_row from private.property_financial_archive where id = p_archive_id;
  if not found then raise exception 'Archive record not found'; end if;
  snapshot := archive_row.financial_snapshot;
  insert into private.property_archive_audit
    (archive_id, workspace_id, property_id, actor_id, event_type, event_reason)
  values
    (p_archive_id, archive_row.workspace_id, archive_row.property_id, p_actor_id,
     'archive_viewed', left(trim(p_reason), 1000));
  return snapshot;
end;
$$;

create or replace function public.admin_release_property_archive_request(
  p_request_id uuid,
  p_archive_id uuid,
  p_actor_id uuid,
  p_released_record_types text[],
  p_delivery_method text,
  p_reason text
)
returns public.property_archive_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  updated_request public.property_archive_requests;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Service access required';
  end if;
  if length(trim(coalesce(p_reason,''))) = 0 or coalesce(array_length(p_released_record_types,1),0) = 0 then
    raise exception 'Release scope and reason are required';
  end if;
  update public.property_archive_requests
    set status = 'fulfilled',
        archive_id = p_archive_id,
        released_record_types = p_released_record_types,
        fulfilled_at = now(),
        decision_reason = concat_ws(E'\n', decision_reason, left(trim(p_reason),1000))
    where id = p_request_id and status = 'approved'
    returning * into updated_request;
  if not found then raise exception 'Only approved requests can be fulfilled'; end if;
  insert into private.property_archive_audit
    (request_id, archive_id, workspace_id, property_id, actor_id, event_type,
     event_reason, released_record_types, delivery_method)
  values
    (updated_request.id, p_archive_id, updated_request.workspace_id, updated_request.property_id,
     p_actor_id, 'records_released', left(trim(p_reason),1000),
     p_released_record_types, p_delivery_method);
  return updated_request;
end;
$$;

-- Internal RPCs can only be invoked with the server-side service-role key.
revoke all on function public.admin_is_company_staff(uuid) from public, anon, authenticated;
revoke all on function public.admin_list_property_archive_requests(text) from public, anon, authenticated;
revoke all on function public.admin_decide_property_archive_request(uuid,uuid,text,text) from public, anon, authenticated;
revoke all on function public.admin_capture_property_financial_archive(uuid,text,text,date,text,uuid) from public, anon, authenticated;
revoke all on function public.admin_read_property_financial_archive(uuid,uuid,text) from public, anon, authenticated;
revoke all on function public.admin_release_property_archive_request(uuid,uuid,uuid,text[],text,text) from public, anon, authenticated;

grant execute on function public.admin_is_company_staff(uuid) to service_role;
grant execute on function public.admin_list_property_archive_requests(text) to service_role;
grant execute on function public.admin_decide_property_archive_request(uuid,uuid,text,text) to service_role;
grant execute on function public.admin_capture_property_financial_archive(uuid,text,text,date,text,uuid) to service_role;
grant execute on function public.admin_read_property_financial_archive(uuid,uuid,text) to service_role;
grant execute on function public.admin_release_property_archive_request(uuid,uuid,uuid,text[],text,text) to service_role;
