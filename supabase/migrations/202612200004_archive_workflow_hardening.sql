-- Tighten archive workflow: role lookup, snapshot reuse, and request/archive matching.

create or replace function public.admin_company_staff_role(p_user_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select s.staff_role
  from private.company_staff s
  where auth.role() = 'service_role'
    and s.user_id = p_user_id
    and s.active = true;
$$;

create or replace function public.admin_find_property_financial_archive(
  p_workspace_id uuid,
  p_property_id text
)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare archive_key uuid;
begin
  if auth.role() <> 'service_role' then raise exception 'Service access required'; end if;
  select a.id into archive_key
    from private.property_financial_archive a
    where a.workspace_id = p_workspace_id and a.property_id = p_property_id
    order by a.snapshot_created_at desc
    limit 1;
  return archive_key;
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
  if auth.role() <> 'service_role' then raise exception 'Service access required'; end if;
  if length(trim(coalesce(p_reason,''))) = 0 or coalesce(array_length(p_released_record_types,1),0) = 0 then
    raise exception 'Release scope and reason are required';
  end if;

  update public.property_archive_requests r
    set status = 'fulfilled',
        archive_id = p_archive_id,
        released_record_types = p_released_record_types,
        fulfilled_at = now(),
        decision_reason = concat_ws(E'\n', r.decision_reason, left(trim(p_reason),1000))
    where r.id = p_request_id
      and r.status = 'approved'
      and exists (
        select 1 from private.property_financial_archive a
        where a.id = p_archive_id
          and a.workspace_id = r.workspace_id
          and a.property_id = r.property_id
      )
    returning r.* into updated_request;
  if not found then
    raise exception 'Request must be approved and archive must match its workspace and property';
  end if;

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

revoke all on function public.admin_company_staff_role(uuid) from public, anon, authenticated;
revoke all on function public.admin_find_property_financial_archive(uuid,text) from public, anon, authenticated;
grant execute on function public.admin_company_staff_role(uuid) to service_role;
grant execute on function public.admin_find_property_financial_archive(uuid,text) to service_role;
