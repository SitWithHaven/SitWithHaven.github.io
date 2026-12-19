import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const cloud = readFileSync(new URL("../cloud.js", import.meta.url), "utf8");
const migration = (name) => readFileSync(new URL(`../supabase/migrations/${name}`, import.meta.url), "utf8");
const base = migration("202612200001_property_financial_archive.sql");
const services = migration("202612200002_property_archive_service_functions.sql");
const autoCapture = migration("202612200003_auto_capture_property_archive.sql");
const hardening = migration("202612200004_archive_workflow_hardening.sql");
const edge = readFileSync(new URL("../supabase/functions/property-archive-admin/index.ts", import.meta.url), "utf8");

test("property sale and retirement are explicit lifecycle states", () => {
  assert.match(app, /\["Active","Sold","Archived","Inactive"\]/);
  assert.match(app, /profile\.soldAt/);
  assert.match(app, /profile\.lifecycleReason/);
  assert.match(app, /activeProperties = properties\.filter/);
  assert.match(app, /Sold properties stay in the historical portfolio/);
});

test("clients can submit scoped historical record requests through the Supabase client", () => {
  assert.match(app, /property-archive-request-form/);
  assert.match(app, /request-property-history/);
  assert.match(app, /listMyRequests/);
  assert.match(cloud, /from\("property_archive_requests"\)/);
  assert.match(cloud, /requester_id: session\.user\.id/);
  assert.match(cloud, /requested_record_types/);
});

test("client RLS permits only own request submission and reading", () => {
  assert.match(base, /alter table public\.property_archive_requests enable row level security/);
  assert.match(base, /requester_id = \(select auth\.uid\(\)\)/);
  assert.match(base, /public\.is_member\(workspace_id\)/);
  assert.match(base, /revoke all on table public\.property_archive_requests from anon, authenticated/);
  assert.match(base, /grant select, insert on table public\.property_archive_requests to authenticated/);
  assert.match(base, /revoke all on table private\.property_financial_archive from public, anon, authenticated/);
});

test("internal financial snapshots are append-only and stored outside exposed client schema", () => {
  assert.match(base, /create table if not exists private\.property_financial_archive/);
  assert.match(base, /create table if not exists private\.property_archive_audit/);
  assert.match(base, /before update or delete on private\.property_financial_archive/);
  assert.match(base, /before update or delete on private\.property_archive_audit/);
  assert.match(services, /set search_path = ''/);
  assert.match(services, /auth\.role\(\) <> 'service_role'/);
});

test("property lifecycle changes and removal trigger a historical snapshot", () => {
  assert.match(autoCapture, /after update of data on public\.workspaces/);
  assert.match(autoCapture, /new_status = 'Sold'/);
  assert.match(autoCapture, /new_status in \('Archived','Inactive'\)/);
  assert.match(autoCapture, /new_property is null/);
  assert.match(autoCapture, /private\.capture_workspace_property_snapshot/);
});

test("company archive endpoints verify company staff and role-gate retrieval", () => {
  assert.match(edge, /auth\.getUser\(token\)/);
  assert.match(edge, /admin_company_staff_role/);
  assert.match(edge, /records_admin.*finance_reviewer/);
  assert.match(edge, /An approved matching request is required/);
  assert.match(hardening, /workspace_id = r\.workspace_id/);
  assert.match(hardening, /property_id = r\.property_id/);
});

test("company-only RPCs cannot be called by browser roles", () => {
  assert.match(services, /revoke all on function public\.admin_list_property_archive_requests\(text\) from public, anon, authenticated/);
  assert.match(services, /grant execute on function public\.admin_list_property_archive_requests\(text\) to service_role/);
  assert.match(hardening, /grant execute on function public\.admin_company_staff_role\(uuid\) to service_role/);
});
