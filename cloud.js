"use strict";

/*
 * Sit with Haven cloud layer (Supabase).
 *  - Shows a login screen before the app starts.
 *  - Loads the signed-in user's workspace into the same localStorage key app.js already uses,
 *    then starts app.js unchanged.
 *  - Mirrors every app save to the user's workspace row in Supabase (debounced, with a
 *    version check so two devices cannot silently overwrite each other).
 * If supabase-config.js still holds placeholders, this file just starts app.js in local demo mode.
 */
(function () {
  const STORAGE_KEY = "sit-with-haven-v1";
  const META_KEY = "sit-with-haven-cloud-meta"; // { uid, workspaceId, version, dirty }
  const SAVE_DELAY_MS = 1500;
  const RETRY_MS = 15000;

  const cfg = window.SIT_WITH_HAVEN_SUPABASE || {};
  const configured = Boolean(window.supabase && cfg.url && cfg.anonKey
    && !/^YOUR_/.test(cfg.url) && !/^YOUR_/.test(cfg.anonKey));

  window.havenCompanyArchiveAccess = false;
  window.havenArchiveApiEnabled = false;
  window.havenArchiveApi = {
    submitRequest: async () => { throw new Error("Historical record requests require a configured signed-in account and the Haven archive database migrations."); },
    checkRequestService: async () => false,
    listCompanyRequests: async () => { throw new Error("The company archive service is not configured."); }
  };

  function startApp(onLoaded) {
    const script = document.createElement("script");
    script.src = "app.js";
    script.onload = onLoaded || null;
    document.body.appendChild(script);
  }

  if (!configured) {
    startApp();
    return;
  }

  const nativeSetItem = Storage.prototype.setItem;
  const client = window.supabase.createClient(cfg.url, cfg.anonKey, {
    auth: { flowType: "pkce", persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
  });

  let session = null;
  let booted = false;
  let recovering = false;
  let workspaceId = null;
  let version = 0;
  let dirty = false;
  let latestRaw = null;
  let saving = false;
  let timer = null;
  let statusEl = null;
  let conflict = false;

  window.havenArchiveApi = {
    checkRequestService: async () => {
      if (!session?.user || !workspaceId) return false;
      const { error } = await client.from("property_archive_requests").select("id").limit(0);
      return !error;
    },
    submitRequest: async (request) => {
      if (!session?.user || !workspaceId) throw new Error("Sign in to the property workspace before submitting a records request.");
      const payload = {
        workspace_id: workspaceId,
        property_id: String(request.propertyId || ""),
        property_name: String(request.propertyName || ""),
        requester_id: session.user.id,
        requester_email: String(session.user.email || ""),
        requested_record_types: Array.isArray(request.recordTypes) && request.recordTypes.length ? request.recordTypes : ["financial_summary"],
        date_from: request.dateFrom || null,
        date_to: request.dateTo || null,
        purpose: String(request.purpose || "").trim(),
        preferred_delivery: request.preferredDelivery || "secure_portal"
      };
      const { data, error } = await client.from("property_archive_requests")
        .insert(payload).select("id,status,submitted_at").single();
      if (error) throw error;
      return data;
    },
    listMyRequests: async () => {
      if (!session?.user) throw new Error("Sign in to view your records requests.");
      const { data, error } = await client.from("property_archive_requests")
        .select("id,property_id,property_name,status,submitted_at,decision_reason,fulfilled_at")
        .eq("requester_id", session.user.id).order("submitted_at", { ascending: false });
      if (error) throw error;
      return data || [];
    },
    checkCompanyAccess: async () => {
      const { data, error } = await client.functions.invoke("property-archive-admin", { body: { action: "list_requests", status: "submitted" } });
      if (error || data?.error) return false;
      return true;
    },
    listCompanyRequests: async () => {
      const { data, error } = await client.functions.invoke("property-archive-admin", { body: { action: "list_requests" } });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      return data?.data || [];
    },
    decideRequest: async (requestId, status, reason) => {
      const { data, error } = await client.functions.invoke("property-archive-admin", { body: { action: "decide_request", request_id: requestId, status, reason } });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      return data?.data;
    },
    captureArchive: async ({ requestId, workspaceId: targetWorkspaceId, propertyId, lifecycleStatus, lifecycleDate, reason }) => {
      const { data, error } = await client.functions.invoke("property-archive-admin", { body: {
        action: "capture_archive", request_id: requestId, workspace_id: targetWorkspaceId, property_id: propertyId,
        lifecycle_status: lifecycleStatus, lifecycle_date: lifecycleDate || null, reason
      } });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      return data?.data;
    },
    readArchive: async (archiveId, reason) => {
      const { data, error } = await client.functions.invoke("property-archive-admin", { body: { action: "read_archive", archive_id: archiveId, reason } });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      return data?.data;
    },
    fulfillRequest: async (requestId, archiveId, releasedRecordTypes, reason) => {
      const { data, error } = await client.functions.invoke("property-archive-admin", { body: {
        action: "release_request", request_id: requestId, archive_id: archiveId,
        released_record_types: releasedRecordTypes, delivery_method: "secure_company_process", reason
      } });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      return data?.data;
    }
  };

  /* ---------- small helpers ---------- */
  const el = (tag, attrs = {}, children = []) => {
    const node = document.createElement(tag);
    Object.entries(attrs).forEach(([key, value]) => {
      if (key === "text") node.textContent = value;
      else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value);
    });
    [].concat(children).forEach((child) => child && node.appendChild(child));
    return node;
  };
  const readMeta = () => { try { return JSON.parse(localStorage.getItem(META_KEY)) || {}; } catch { return {}; } };
  const writeMeta = () => nativeSetItem.call(localStorage, META_KEY,
    JSON.stringify({ uid: session?.user?.id || null, workspaceId, version, dirty }));
  const clearLocalData = () => { localStorage.removeItem(STORAGE_KEY); localStorage.removeItem(META_KEY); };

  function setStatus(text, kind) {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.dataset.kind = kind || "ok";
  }

  /* ---------- login / recovery screens ---------- */
  function overlay(content) {
    document.getElementById("cloud-auth")?.remove();
    const wrap = el("div", { id: "cloud-auth", class: "cloud-auth", role: "dialog", "aria-modal": "true" },
      el("div", { class: "cloud-card" }, content));
    document.body.appendChild(wrap);
    return wrap;
  }
  const closeOverlay = () => document.getElementById("cloud-auth")?.remove();

  function showLogin(message, isError) {
    const email = el("input", { type: "email", autocomplete: "email", placeholder: "Email", required: "" });
    const password = el("input", { type: "password", autocomplete: "current-password", placeholder: "Password (8+ characters)", required: "" });
    const note = el("p", { class: "cloud-note", text: message || "" });
    if (isError) note.dataset.kind = "error";
    const busy = (on) => card.querySelectorAll("button").forEach((b) => { b.disabled = on; });
    const credentials = () => {
      const e = email.value.trim();
      const p = password.value;
      if (!e || p.length < 8) { note.dataset.kind = "error"; note.textContent = "Enter your email and a password of at least 8 characters."; return null; }
      return { email: e, password: p };
    };

    const signIn = async () => {
      const c = credentials(); if (!c) return;
      busy(true); note.dataset.kind = ""; note.textContent = "Signing in…";
      const { data, error } = await client.auth.signInWithPassword(c);
      busy(false);
      if (error) { note.dataset.kind = "error"; note.textContent = error.message; return; }
      session = data.session;
      await boot();
    };
    const signUp = async () => {
      const c = credentials(); if (!c) return;
      busy(true); note.dataset.kind = ""; note.textContent = "Creating account…";
      const { data, error } = await client.auth.signUp({
        ...c, options: { emailRedirectTo: location.origin + location.pathname }
      });
      busy(false);
      if (error) { note.dataset.kind = "error"; note.textContent = error.message; return; }
      if (data.session) { session = data.session; await boot(); return; }
      note.textContent = "Check your email to confirm your account, then sign in.";
    };
    const forgot = async () => {
      const e = email.value.trim();
      if (!e) { note.dataset.kind = "error"; note.textContent = "Type your email first."; return; }
      busy(true);
      const { error } = await client.auth.resetPasswordForEmail(e, { redirectTo: location.origin + location.pathname });
      busy(false);
      note.dataset.kind = error ? "error" : "";
      note.textContent = error ? error.message : "If that email has an account, a reset link is on its way.";
    };

    const card = el("form", { class: "cloud-form", onsubmit: (event) => { event.preventDefault(); signIn(); } }, [
      el("div", { class: "cloud-brand", text: "Sit with Haven" }),
      el("h2", { text: "Sign in" }),
      email, password, note,
      el("button", { type: "submit", class: "button button-primary", text: "Sign in" }),
      el("div", { class: "cloud-links" }, [
        el("button", { type: "button", class: "cloud-link", text: "Create account", onclick: signUp }),
        el("button", { type: "button", class: "cloud-link", text: "Forgot password", onclick: forgot })
      ])
    ]);
    overlay(card);
    email.focus();
  }

  function showRecovery() {
    const password = el("input", { type: "password", autocomplete: "new-password", placeholder: "New password (8+ characters)", required: "" });
    const note = el("p", { class: "cloud-note" });
    const card = el("form", {
      class: "cloud-form",
      onsubmit: async (event) => {
        event.preventDefault();
        if (password.value.length < 8) { note.dataset.kind = "error"; note.textContent = "Use at least 8 characters."; return; }
        const { error } = await client.auth.updateUser({ password: password.value });
        if (error) { note.dataset.kind = "error"; note.textContent = error.message; return; }
        recovering = false;
        const { data } = await client.auth.getSession();
        session = data.session;
        await boot();
      }
    }, [
      el("div", { class: "cloud-brand", text: "Sit with Haven" }),
      el("h2", { text: "Set a new password" }),
      password, note,
      el("button", { type: "submit", class: "button button-primary", text: "Save password" })
    ]);
    overlay(card);
    password.focus();
  }

  function showFatal(message) {
    overlay(el("div", { class: "cloud-form" }, [
      el("div", { class: "cloud-brand", text: "Sit with Haven" }),
      el("h2", { text: "Couldn't load your workspace" }),
      el("p", { class: "cloud-note", "data-kind": "error", text: message }),
      el("button", { type: "button", class: "button button-primary", text: "Try again", onclick: () => location.reload() }),
      el("button", { type: "button", class: "cloud-link", text: "Sign out", onclick: () => signOut(true) })
    ]));
  }

  /* ---------- workspace load ---------- */
  async function fetchWorkspace() {
    const { data, error } = await client.from("workspaces")
      .select("id,owner_id,name,data,version,updated_at");
    if (error) throw error;
    const rows = (data || []).slice().sort((a, b) =>
      (b.owner_id === session.user.id) - (a.owner_id === session.user.id));
    return rows[0] || null;
  }

  const hasContent = (obj) => obj && typeof obj === "object" && Object.keys(obj).length > 0;

  async function boot() {
    if (booted) return;
    try {
      const uid = session.user.id;
      const meta = readMeta();
      const sameUser = meta.uid === uid;
      const localRaw = localStorage.getItem(STORAGE_KEY);
      // Data left in this browser by a different account must never reach this account.
      if (meta.uid && !sameUser) clearLocalData();
      const keepLocal = localStorage.getItem(STORAGE_KEY);

      let remote = null;
      try {
        remote = await fetchWorkspace();
      } catch (networkError) {
        // Offline restart for the same user: keep working, sync later.
        if (sameUser && meta.workspaceId && keepLocal) {
          workspaceId = meta.workspaceId; version = meta.version; dirty = true;
          latestRaw = keepLocal;
          return finishBoot("Offline. Changes will sync when you reconnect.", "warn");
        }
        throw networkError;
      }

      if (!remote) {
        // First login for this account: create the workspace.
        let initial = {};
        // keepLocal only survives here if it is this account's own data or pre-login demo data.
        if (keepLocal) {
          if (window.confirm("Upload the data currently stored in this browser to your new cloud account?")) {
            try { initial = JSON.parse(keepLocal); } catch { initial = {}; }
          } else {
            localStorage.removeItem(STORAGE_KEY);
          }
        }
        const { data, error } = await client.from("workspaces")
          .insert({ owner_id: uid, name: "My workspace", data: initial }).select("id,version").single();
        if (error) throw error;
        workspaceId = data.id; version = data.version; dirty = false;
        return finishBoot();
      }

      workspaceId = remote.id; version = remote.version;
      const remoteHas = hasContent(remote.data);
      const localAhead = sameUser && meta.dirty && keepLocal;

      if (localAhead && meta.version === remote.version) {
        dirty = true; latestRaw = keepLocal; // our unsynced edits sit on top of the current cloud copy
      } else if (localAhead && meta.version !== remote.version) {
        const useCloud = window.confirm(
          "This browser has unsaved changes, but the cloud copy was also changed on another device.\n\n"
          + "OK = use the cloud version (discard this browser's changes)\nCancel = keep this browser's version and overwrite the cloud");
        if (useCloud) {
          if (remoteHas) nativeSetItem.call(localStorage, STORAGE_KEY, JSON.stringify(remote.data)); else localStorage.removeItem(STORAGE_KEY);
          dirty = false;
        } else {
          dirty = true; latestRaw = keepLocal;
        }
      } else if (remoteHas) {
        nativeSetItem.call(localStorage, STORAGE_KEY, JSON.stringify(remote.data));
        dirty = false;
      } else {
        // Cloud workspace exists but is empty: keep nothing stale.
        if (!sameUser) localStorage.removeItem(STORAGE_KEY);
        dirty = false;
      }
      return finishBoot();
    } catch (error) {
      showFatal(error?.message || "Unknown error talking to Supabase.");
    }
  }

  function finishBoot(statusText, statusKind) {
    booted = true;
    writeMeta();
    closeOverlay();
    // From now on, mirror every app save to the cloud.
    Storage.prototype.setItem = function (key, value) {
      nativeSetItem.call(this, key, value);
      if (this === window.localStorage && key === STORAGE_KEY) queueSave(value);
    };
    startApp(() => {
      decorateShell();
      if (statusText) setStatus(statusText, statusKind);
      if (dirty) scheduleFlush(300);
      Promise.all([
        window.havenArchiveApi.checkRequestService(),
        window.havenArchiveApi.checkCompanyAccess()
      ]).then(([requestReady, companyAllowed]) => {
        window.havenArchiveApiEnabled = requestReady;
        window.havenCompanyArchiveAccess = companyAllowed;
        window.dispatchEvent(new Event("haven-archive-access"));
      });
    });
  }

  /* ---------- saving ---------- */
  function queueSave(raw) {
    latestRaw = raw; dirty = true; writeMeta();
    setStatus("Saving…", "busy");
    scheduleFlush(SAVE_DELAY_MS);
  }
  function scheduleFlush(delay) { clearTimeout(timer); timer = setTimeout(flush, delay); }

  async function flush(force) {
    if (saving || conflict || !workspaceId || !dirty) return;
    if (!navigator.onLine) { setStatus("Offline. Will sync when you reconnect.", "warn"); return; }
    saving = true;
    const sentRaw = latestRaw;
    try {
      const payload = JSON.parse(sentRaw);
      let query = client.from("workspaces").update({ data: payload, version: version + 1 }).eq("id", workspaceId);
      if (!force) query = query.eq("version", version);
      const { data, error } = await query.select("version");
      if (error) throw error;
      if (!data || !data.length) { onConflict(); return; }
      version = data[0].version;
      dirty = sentRaw !== latestRaw; // new edits may have arrived while saving
      writeMeta();
      setStatus(dirty ? "Saving…" : "Saved to cloud", dirty ? "busy" : "ok");
      if (dirty) scheduleFlush(SAVE_DELAY_MS);
    } catch (error) {
      setStatus("Couldn't save to cloud. Retrying…", "warn");
      scheduleFlush(RETRY_MS);
    } finally {
      saving = false;
    }
  }

  function onConflict() {
    conflict = true;
    setStatus("Out of sync with another device", "error");
    const note = el("p", { class: "cloud-note", "data-kind": "error",
      text: "Your workspace was changed on another device or tab. Choose which version to keep." });
    overlay(el("div", { class: "cloud-form" }, [
      el("div", { class: "cloud-brand", text: "Sit with Haven" }),
      el("h2", { text: "Sync conflict" }), note,
      el("button", { type: "button", class: "button button-primary", text: "Download this browser's copy (backup)", onclick: downloadBackup }),
      el("button", { type: "button", class: "button button-primary", text: "Load the cloud version", onclick: () => { clearLocalMarkers(); location.reload(); } }),
      el("button", { type: "button", class: "cloud-link", text: "Overwrite the cloud with this browser's version", onclick: async () => {
        const { data, error } = await client.from("workspaces").select("version").eq("id", workspaceId).single();
        if (error) { note.textContent = error.message; return; }
        version = data.version; conflict = false; closeOverlay(); flush(true);
      } })
    ]));
  }
  function clearLocalMarkers() { dirty = false; localStorage.removeItem(STORAGE_KEY); writeMeta(); }
  function downloadBackup() {
    const blob = new Blob([latestRaw || localStorage.getItem(STORAGE_KEY) || "{}"], { type: "application/json" });
    const link = el("a", { href: URL.createObjectURL(blob), download: `sit-with-haven-backup-${new Date().toISOString().slice(0, 10)}.json` });
    document.body.appendChild(link); link.click(); link.remove();
  }

  window.addEventListener("online", () => { if (dirty) scheduleFlush(500); });
  window.addEventListener("beforeunload", (event) => { if (dirty && !conflict) { event.preventDefault(); event.returnValue = ""; } });

  /* ---------- sign out + shell tweaks ---------- */
  async function signOut(force) {
    clearTimeout(timer);
    if (dirty && !force) {
      await flush();
      if (dirty && !window.confirm("Some changes haven't synced yet and will be lost if you sign out. Sign out anyway?")) return;
    }
    dirty = false;
    Storage.prototype.setItem = nativeSetItem;
    clearLocalData();
    await client.auth.signOut();
    location.reload();
  }

  function decorateShell() {
    const actions = document.querySelector(".topbar-actions");
    if (actions && !statusEl) {
      statusEl = el("span", { class: "cloud-status", "data-kind": "ok", text: dirty ? "Saving…" : "Saved to cloud" });
      actions.prepend(statusEl);
    }
    const menu = document.getElementById("profile-menu");
    if (menu) {
      menu.appendChild(el("button", { type: "button", role: "menuitem", text: "Sign out", onclick: () => signOut(false) }));
    }
    const banner = document.querySelector(".demo-banner span:last-child");
    if (banner) {
      banner.textContent = "";
      banner.appendChild(el("strong", { text: `Signed in as ${session.user.email}` }));
      banner.appendChild(document.createTextNode(
        " · Data is saved to your cloud workspace. The role and demo-user previews are still interface controls, not security boundaries."));
    }
  }

  /* ---------- start ---------- */
  client.auth.onAuthStateChange((event) => {
    if (event === "PASSWORD_RECOVERY") { recovering = true; setTimeout(showRecovery, 0); }
    if (event === "SIGNED_OUT" && booted) setTimeout(() => location.reload(), 0);
  });

  (async () => {
    const { data } = await client.auth.getSession();
    session = data.session;
    if (recovering) return;
    if (session) await boot(); else showLogin();
  })();
})();
