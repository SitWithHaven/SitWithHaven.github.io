// Supabase Edge Function: property-archive-admin
// Deploy as a trusted server-side function. Never expose SUPABASE_SERVICE_ROLE_KEY to the browser.
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": Deno.env.get("HAVEN_ALLOWED_ORIGIN") || "https://sitwithhaven.github.io",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !anonKey || !serviceKey) return json({ error: "Archive service is not configured" }, 503);

  const authorization = request.headers.get("Authorization") || "";
  const token = authorization.replace(/^Bearer\s+/i, "");
  if (!token) return json({ error: "Sign-in required" }, 401);

  const authClient = createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: userData, error: authError } = await authClient.auth.getUser(token);
  if (authError || !userData.user) return json({ error: "Valid sign-in required" }, 401);

  const service = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: staffRole, error: staffError } = await service.rpc("admin_company_staff_role", {
    p_user_id: userData.user.id,
  });
  if (staffError || !staffRole) return json({ error: "Company archive staff access required" }, 403);

  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }

  const actorId = userData.user.id;
  const action = String(body.action || "");
  let result;
  let error;

  if (action === "list_requests") {
    ({ data: result, error } = await service.rpc("admin_list_property_archive_requests", {
      p_status: body.status ? String(body.status) : null,
    }));
  } else if (action === "decide_request") {
    ({ data: result, error } = await service.rpc("admin_decide_property_archive_request", {
      p_request_id: String(body.request_id || ""),
      p_actor_id: actorId,
      p_status: String(body.status || ""),
      p_reason: String(body.reason || ""),
    }));
  } else if (action === "capture_archive") {
    if (!["records_admin", "finance_reviewer"].includes(staffRole)) {
      return json({ error: "Your company staff role cannot capture financial archives" }, 403);
    }
    const requestId = String(body.request_id || "");
    const { data: archiveRequest, error: requestError } = await service.from("property_archive_requests")
      .select("id,status,workspace_id,property_id")
      .eq("id", requestId).single();
    if (requestError || !archiveRequest || archiveRequest.status !== "approved"
      || archiveRequest.workspace_id !== String(body.workspace_id || "")
      || archiveRequest.property_id !== String(body.property_id || "")) {
      return json({ error: "An approved matching request is required before capturing this archive" }, 400);
    }
    const { data: existingArchive, error: findError } = await service.rpc("admin_find_property_financial_archive", {
      p_workspace_id: archiveRequest.workspace_id,
      p_property_id: archiveRequest.property_id,
    });
    if (findError) return json({ error: findError.message }, 400);
    if (existingArchive) {
      result = existingArchive;
    } else {
      ({ data: result, error } = await service.rpc("admin_capture_property_financial_archive", {
        p_workspace_id: archiveRequest.workspace_id,
        p_property_id: archiveRequest.property_id,
        p_lifecycle_status: String(body.lifecycle_status || ""),
        p_lifecycle_date: body.lifecycle_date ? String(body.lifecycle_date) : null,
        p_reason: String(body.reason || ""),
        p_actor_id: actorId,
      }));
    }
    if (!error && result) {
      const { error: attachError } = await service.from("property_archive_requests")
        .update({ archive_id: result }).eq("id", requestId).eq("status", "approved");
      if (attachError) error = attachError;
    }
  } else if (action === "read_archive") {
    if (!["records_admin", "finance_reviewer"].includes(staffRole)) {
      return json({ error: "Your company staff role cannot retrieve financial archives" }, 403);
    }
    ({ data: result, error } = await service.rpc("admin_read_property_financial_archive", {
      p_archive_id: String(body.archive_id || ""),
      p_actor_id: actorId,
      p_reason: String(body.reason || ""),
    }));
  } else if (action === "release_request") {
    if (!["records_admin", "finance_reviewer"].includes(staffRole)) {
      return json({ error: "Your company staff role cannot release financial records" }, 403);
    }
    ({ data: result, error } = await service.rpc("admin_release_property_archive_request", {
      p_request_id: String(body.request_id || ""),
      p_archive_id: String(body.archive_id || ""),
      p_actor_id: actorId,
      p_released_record_types: Array.isArray(body.released_record_types) ? body.released_record_types.map(String) : [],
      p_delivery_method: String(body.delivery_method || "secure_company_process"),
      p_reason: String(body.reason || ""),
    }));
  } else {
    return json({ error: "Unsupported archive action" }, 400);
  }

  if (error) return json({ error: error.message || "Archive operation failed" }, 400);
  return json({ data: result });
});
