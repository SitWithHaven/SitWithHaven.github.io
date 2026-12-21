-- Automatically preserve a property snapshot when it is sold, archived, retired,
-- or removed from the active property list in the existing workspace JSON document.
-- The trigger uses NEW.data for lifecycle transitions and OLD.data for removed records.
-- It is additive and never deletes or rewrites the source workspace data.

create or replace function private.capture_workspace_property_snapshot(
  p_workspace_id uuid,
  p_workspace_data jsonb,
  p_property_record jsonb,
  p_property_id text,
  p_lifecycle_status text,
  p_lifecycle_date date,
  p_reason text,
  p_actor_id uuid,
  p_workspace_version integer
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  property_units jsonb;
  property_unit_ids text[];
  snapshot jsonb;
  new_archive_id uuid;
  property_name text;
begin
  property_name := coalesce(p_property_record->>'name', p_property_id);

  select coalesce(array_agg(unit->>'id'), array[]::text[]),
         coalesce(jsonb_agg(unit), '[]'::jsonb)
    into property_unit_ids, property_units
    from jsonb_array_elements(coalesce(p_workspace_data->'units','[]'::jsonb)) unit
    where coalesce(unit->>'propertyId','disiplina-village') = p_property_id;

  snapshot := jsonb_build_object(
    'snapshotVersion', 1,
    'workspaceVersion', p_workspace_version,
    'capturedAt', now(),
    'property', p_property_record,
    'units', property_units,
    'charges', coalesce((select jsonb_agg(item) from jsonb_array_elements(coalesce(p_workspace_data->'charges','[]'::jsonb)) item where item->>'unitId' = any(property_unit_ids)), '[]'::jsonb),
    'payments', coalesce((select jsonb_agg(item) from jsonb_array_elements(coalesce(p_workspace_data->'payments','[]'::jsonb)) item where item->>'unitId' = any(property_unit_ids)), '[]'::jsonb),
    'maintenance', coalesce((select jsonb_agg(item) from jsonb_array_elements(coalesce(p_workspace_data->'maintenance','[]'::jsonb)) item where item->>'unitId' = any(property_unit_ids)), '[]'::jsonb),
    'violations', coalesce((select jsonb_agg(item) from jsonb_array_elements(coalesce(p_workspace_data->'violations','[]'::jsonb)) item where item->>'unitId' = any(property_unit_ids)), '[]'::jsonb),
    'tenantHistory', coalesce((select jsonb_agg(item) from jsonb_array_elements(coalesce(p_workspace_data->'tenantHistory','[]'::jsonb)) item
      where item->>'propertyId' = p_property_id or item->>'unitId' = any(property_unit_ids)), '[]'::jsonb)
  );

  insert into private.property_financial_archive
    (workspace_id, property_id, property_name, lifecycle_status, lifecycle_date,
     lifecycle_reason, source_workspace_version, financial_snapshot, snapshot_created_by)
  values
    (p_workspace_id, p_property_id, property_name, p_lifecycle_status, p_lifecycle_date,
     left(trim(coalesce(p_reason, 'Property lifecycle change')), 1000),
     p_workspace_version, snapshot, p_actor_id)
  returning id into new_archive_id;

  insert into private.property_archive_audit
    (archive_id, workspace_id, property_id, actor_id, event_type, event_reason)
  values
    (new_archive_id, p_workspace_id, p_property_id, p_actor_id,
     'archive_snapshot_created', left(trim(coalesce(p_reason, 'Property lifecycle change')), 1000));
  return new_archive_id;
end;
$$;

create or replace function private.capture_property_archive_on_workspace_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  old_property jsonb;
  new_property jsonb;
  property_id text;
  old_status text;
  new_status text;
  lifecycle_status text;
  lifecycle_date date;
  lifecycle_reason text;
  snapshot_data jsonb;
  snapshot_property jsonb;
begin
  if new.data is not distinct from old.data then return new; end if;

  for old_property in
    select value from jsonb_array_elements(coalesce(old.data->'properties','[]'::jsonb))
  loop
    property_id := old_property->>'id';
    if property_id is null or property_id = '' then continue; end if;

    select value into new_property
      from jsonb_array_elements(coalesce(new.data->'properties','[]'::jsonb))
      where value->>'id' = property_id
      limit 1;

    old_status := coalesce(old_property->'profile'->>'status','Active');
    new_status := coalesce(new_property->'profile'->>'status','');
    lifecycle_status := null;
    snapshot_data := new.data;
    snapshot_property := new_property;

    if new_property is null then
      lifecycle_status := 'retired';
      snapshot_data := old.data;
      snapshot_property := old_property;
      lifecycle_reason := 'Property removed from the active workspace; preserved from the previous saved version.';
    elsif old_status not in ('Sold','Archived') and new_status = 'Sold' then
      lifecycle_status := 'sold';
      lifecycle_reason := coalesce(new_property->'profile'->>'lifecycleReason','Property marked sold.');
      lifecycle_date := nullif(new_property->'profile'->>'soldAt','')::date;
    elsif old_status not in ('Sold','Archived') and new_status in ('Archived','Inactive') then
      lifecycle_status := 'archived';
      lifecycle_reason := coalesce(new_property->'profile'->>'lifecycleReason', new_property->'profile'->>'archiveReason','Property archived.');
      lifecycle_date := nullif(new_property->'profile'->>'retiredAt','')::date;
    end if;

    if lifecycle_status is not null then
      perform private.capture_workspace_property_snapshot(
        new.id,
        snapshot_data,
        snapshot_property,
        property_id,
        lifecycle_status,
        lifecycle_date,
        lifecycle_reason,
        auth.uid(),
        new.version
      );
    end if;

    new_property := null;
    lifecycle_date := null;
  end loop;
  return new;
end;
$$;

drop trigger if exists workspaces_capture_property_archive on public.workspaces;
create trigger workspaces_capture_property_archive
  after update of data on public.workspaces
  for each row execute function private.capture_property_archive_on_workspace_change();

revoke all on function private.capture_workspace_property_snapshot(uuid,jsonb,jsonb,text,text,date,text,uuid,integer) from public, anon, authenticated;
revoke all on function private.capture_property_archive_on_workspace_change() from public, anon, authenticated;

comment on function private.capture_property_archive_on_workspace_change() is
  'Automatically snapshots property financial history when a workspace property is sold, archived, or removed.';
