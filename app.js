/* LM Studio Web — static chat client for a self-hosted LM Studio server.
 * Auth + chat history: Supabase (publishable key + RLS).
 * Inference: LM Studio's OpenAI-compatible /v1/chat/completions (streaming).
 * Model management: LM Studio REST API v1 (/api/v1/models, /load, /unload),
 * falling back to v0 (/api/v0/models) + JIT loading on older versions. */

// ---------- Startup safety ----------
// fetch() with a timeout, so a dead tunnel or a stuck network call can never hang the app.
function fetchWithTimeout(url, opts = {}, ms = 20000) {
  const ctrl = new AbortController();
  const outer = opts.signal;
  let timedOut = false;
  const t = setTimeout(() => { timedOut = true; ctrl.abort(); }, ms);
  if (outer) { if (outer.aborted) ctrl.abort(); else outer.addEventListener("abort", () => ctrl.abort(), { once: true }); }
  return fetch(url, { ...opts, signal: ctrl.signal })
    .catch((e) => { if (timedOut) { const err = new Error(`Request timed out after ${Math.round(ms / 1000)}s`); err.name = "TimeoutError"; throw err; } throw e; })
    .finally(() => clearTimeout(t));
}
window.fetchWithTimeout = fetchWithTimeout;

// Load a script (fallback to the jsdelivr CDN if a bundled vendor/ file failed to load).
function loadScript(src, ms = 15000) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    const t = setTimeout(() => reject(new Error("Timed out loading " + src)), ms);
    s.src = src; s.async = true;
    s.onload = () => { clearTimeout(t); resolve(); };
    s.onerror = () => { clearTimeout(t); reject(new Error("Failed to load " + src)); };
    document.head.appendChild(s);
  });
}
async function ensureLibs() {
  const libs = [
    ["supabase", "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.119.2/dist/umd/supabase.min.js"],
    ["marked", "https://cdn.jsdelivr.net/npm/marked@18.3.0/lib/marked.umd.min.js"],
    ["DOMPurify", "https://cdn.jsdelivr.net/npm/dompurify@3.5.0/dist/purify.min.js"],
  ];
  for (const [g, url] of libs) if (!window[g]) await loadScript(url);
  if (!window.supabase?.createClient || !window.marked || !window.DOMPurify) throw new Error("Couldn't load the site's libraries. Check your connection or ad-blocker and reload.");
}
function bootFailed(msg) {
  window.__bootError = msg;
  const boot = document.getElementById("boot");
  if (!boot || boot.classList.contains("hidden")) return;
  window.__showBootHelp?.(msg);
}
// ---------- Safe storage ----------
// A full disk (QuotaExceededError), private mode, or a blocked localStorage must never break
// the app. Writes go to memory first; if the browser can't persist them, the login simply
// lasts until the tab closes.
const memStore = new Map();
let storageWarned = false;
function storageProblem(err) {
  if (storageWarned) return;
  storageWarned = true;
  console.warn("Browser storage unavailable:", err);
  const show = () => {
    const n = document.getElementById("storage-notice");
    if (n) n.classList.remove("hidden");
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", show, { once: true }); else show();
}
function ls() {
  try {
    const s = window.localStorage;
    if (!s || typeof s.getItem !== "function") { storageProblem(new Error("localStorage is not available")); return null; }
    return s;
  } catch (e) { storageProblem(e); return null; }
}
const safeStorage = {
  getItem(k) {
    if (memStore.has(k)) return memStore.get(k);
    try { const v = ls()?.getItem(k); return v === undefined ? null : v; } catch (e) { storageProblem(e); return null; }
  },
  setItem(k, v) {
    memStore.set(k, String(v));
    try { ls()?.setItem(k, String(v)); } catch (e) { storageProblem(e); }
  },
  removeItem(k) {
    memStore.delete(k);
    try { ls()?.removeItem(k); } catch (e) {}
  },
};
window.safeStorage = safeStorage;
// Probe once so the user is told up front (non-blocking) if logins can't be remembered.
(function probeStorage() {
  try { const s = ls(); if (!s) return; s.setItem("lmw-probe", "1"); s.removeItem("lmw-probe"); }
  catch (e) { storageProblem(e); }
})();

function whenReady(fn) { if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", fn, { once: true }); else fn(); }
whenReady(() => ensureLibs().then(startApp).catch((e) => { console.error(e); bootFailed(e.message || String(e)); }));

function startApp() {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const cfg = window.APP_CONFIG || {};
  const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_PUBLISHABLE_KEY, {
    auth: {
      persistSession: true, autoRefreshToken: true, detectSessionInUrl: true,
      storage: safeStorage,
      // Don't use navigator.locks: a stuck tab (e.g. an old version left open) could hold it forever.
      lock: async (_name, _timeout, fn) => fn(),
    },
    global: { fetch: (url, opts) => fetchWithTimeout(url, opts, 20000) },
  });
  const SITE_URL = location.origin + location.pathname.replace(/index\.html$/, "");

  const state = {
    user: null,
    settings: { server_url: "", api_token: "", agent_url: "", agent_token: "", system_prompt: "", default_model: "", temperature: 0.7 },
    conversations: [],
    currentId: null,
    messages: [], // {id?, role, content, model?}
    models: [],
    apiVersion: null, // "v1" | "v0" | "openai"
    model: "",
    busyModels: new Set(),
    chatRun: null, // the chat run shown in the current view (if any)
    pane: null, // DOM container for the current view's messages
    authMode: "signin",
    search: "",
    mode: safeStorage.getItem("lmw-mode") === "agent" ? "agent" : "chat",
  };

  // ---------- Utilities ----------
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  let toastTimer;
  function toast(text, isError = false) {
    const t = $("#toast");
    t.textContent = text;
    t.className = "toast" + (isError ? " error" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add("hidden"), isError ? 6000 : 2600);
  }
  function show(el, on = true) { (typeof el === "string" ? $(el) : el).classList.toggle("hidden", !on); }
  function setMsg(el, text, kind) { el.textContent = text; el.className = "msg " + (kind || ""); show(el, !!text); }
  function fmtBytes(b) { if (!b) return ""; const g = b / 1024 ** 3; return g >= 1 ? g.toFixed(1) + " GB" : (b / 1024 ** 2).toFixed(0) + " MB"; }

  marked.setOptions({ gfm: true, breaks: true });
  function renderMarkdown(text) {
    let html = "";
    // Split out <think>…</think> reasoning blocks into collapsibles.
    const re = /<think>([\s\S]*?)(<\/think>|$)/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
      html += DOMPurify.sanitize(marked.parse(text.slice(last, m.index)));
      const done = m[2] === "</think>";
      html += `<details class="think"${done ? "" : " open"}><summary>${done ? "Thought process" : "Thinking…"}</summary><div class="think-body">${esc(m[1].trim())}</div></details>`;
      last = m.index + m[0].length;
      if (!m[0].length) break;
    }
    html += DOMPurify.sanitize(marked.parse(text.slice(last)));
    return html;
  }
  const stripThink = (t) => String(t || "").replace(/<think>[\s\S]*?(<\/think>|$)/g, "").trim();

  // ---------- LM Studio client ----------
  class RigError extends Error { constructor(msg, kind) { super(msg); this.kind = kind; } }

  // Strip trailing slashes and a pasted /lmstudio, /v1, /v0 or /api/v1 suffix so one pasted link works.
  function normalizeRigUrl(raw) {
    let u = String(raw || "").trim();
    if (!u) return "";
    let prev;
    do {
      prev = u;
      u = u.replace(/\/+$/, "");
      u = u.replace(/\/(lmstudio|v1|v0|api\/v1|api\/v0)$/i, "");
    } while (u !== prev);
    return u;
  }
  function helperChatUrl(agent) { return normalizeRigUrl(agent) + "/lmstudio"; }
  function isHelperPassthrough(s = state.settings) {
    const a = normalizeRigUrl(s.agent_url);
    if (!a) return false;
    const srv = (s.server_url || "").trim().replace(/\/+$/, "");
    return !srv || srv === a || srv === a + "/lmstudio" || normalizeRigUrl(srv) === a;
  }
  function displayRigUrl(s = state.settings) {
    return normalizeRigUrl(s.agent_url) || normalizeRigUrl(s.server_url) || "";
  }
  function lmsOverrideUrl(s = state.settings) {
    if (!s.agent_url) return "";
    const a = normalizeRigUrl(s.agent_url);
    const srv = (s.server_url || "").trim().replace(/\/+$/, "");
    if (!srv || srv === a || srv === a + "/lmstudio" || normalizeRigUrl(srv) === a) return "";
    return srv;
  }
  function baseUrl() {
    let u = (state.settings.server_url || "").trim().replace(/\/+$/, "");
    u = u.replace(/\/(v1|api\/v0|api\/v1)$/i, "");
    return u;
  }
  function rigAuthToken() {
    if (isHelperPassthrough()) return (state.settings.agent_token || state.settings.api_token || "").trim();
    return (state.settings.api_token || state.settings.agent_token || "").trim();
  }
  function rigHeaders(json = true) {
    const h = {};
    if (json) h["Content-Type"] = "application/json";
    const tok = rigAuthToken();
    if (tok) h["Authorization"] = "Bearer " + tok;
    return h;
  }
  function networkHelp(url) {
    if (location.protocol === "https:" && /^http:\/\//i.test(url)) {
      return `Your rig URL uses http://, but this site is served over https://, so the browser blocks it (mixed content).\nExpose the rig helper through an https tunnel (Tailscale Funnel is recommended) and use that https URL.`;
    }
    return `Couldn't reach your rig at ${url}.\nCheck that:\n• the rig helper is running (npx github:redcommand025/lmstudio-web)\n• LM Studio's server is running (Developer tab → Start server)\n• your tunnel (Tailscale Funnel or cloudflared) is up and the URL is current\n• the access token in Settings matches the helper`;
  }
  async function probeJson(url, token, timeout = 6000) {
    const headers = {};
    if (token) headers.Authorization = "Bearer " + token;
    const res = await fetchWithTimeout(url, { headers }, timeout);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { res, json };
  }
  function isHelperHealth(json) {
    return !!(json && json.name === "lmstudio-web-agent" && (json.ok || json.version));
  }
  async function probeRig(base, token) {
    const url = normalizeRigUrl(base);
    if (!url) return { kind: "none", base: "", helperOk: false, lmsOk: false };
    for (const path of ["/health", "/"]) {
      try {
        const { json } = await probeJson(url + (path === "/" ? "/" : path), "", 5000);
        if (isHelperHealth(json)) {
          const out = { kind: "helper", base: url, helperOk: true, lmsOk: false, models: 0, version: json.version, error: "" };
          if (token) {
            for (const pth of ["/lmstudio/api/v1/models", "/lmstudio/v1/models", "/lmstudio/api/v0/models"]) {
              try {
                const r = await probeJson(url + pth, token, 8000);
                if (r.res.status === 401 || r.res.status === 403) { out.error = "The helper rejected the access token."; break; }
                if (r.res.ok && r.json && (r.json.models || r.json.data)) {
                  out.lmsOk = true;
                  out.models = (r.json.models || r.json.data || []).length;
                  break;
                }
                if (r.res.status === 404) { out.error = "The helper's LM Studio passthrough is off (it may have been started with --no-proxy)."; continue; }
              } catch { /* try next path */ }
            }
            if (!out.lmsOk && !out.error) out.error = "The helper is up, but LM Studio didn't answer through /lmstudio. Is LM Studio's server running on the rig?";
          } else {
            out.error = "The helper is up. Add the access token it printed to also reach LM Studio.";
          }
          return out;
        }
      } catch { /* not a helper at this path */ }
    }
    for (const pth of ["/api/v1/models", "/v1/models", "/api/v0/models"]) {
      try {
        const r = await probeJson(url + pth, token, 8000);
        if (r.res.status === 401 || r.res.status === 403) return { kind: "lms", base: url, helperOk: false, lmsOk: false, models: 0, error: "LM Studio rejected the token. Check Require Authentication, or use the helper with --lmstudio-token." };
        if (r.res.ok && r.json && (r.json.models || r.json.data)) {
          return { kind: "lms", base: url, helperOk: false, lmsOk: true, models: (r.json.models || r.json.data || []).length };
        }
      } catch { /* try next */ }
    }
    return { kind: "unreachable", base: url, helperOk: false, lmsOk: false, error: networkHelp(url) };
  }
  function describeProbe(p) {
    if (!p || p.kind === "none") return { kind: "none", text: "No rig address set.", level: "" };
    if (p.kind === "helper" && p.lmsOk) return { kind: "ok", text: `Connected to helper + LM Studio ✓  ${p.models} model(s) visible.`, level: "ok" };
    if (p.kind === "helper") return { kind: "warn", text: `Connected to the helper${p.version ? " v" + p.version : ""}, but not LM Studio. ${p.error || "Agent tools will work; chat needs LM Studio running."}`, level: "error" };
    if (p.kind === "lms" && p.lmsOk) return { kind: "lms", text: `Connected to LM Studio only ✓  ${p.models} model(s). Agent tools need the rig helper — paste the helper's URL instead, and expose it with Tailscale Funnel.`, level: "ok" };
    if (p.kind === "lms") return { kind: "err", text: p.error || "LM Studio answered but the token was rejected.", level: "error" };
    return { kind: "err", text: p.error || "Couldn't reach that address.", level: "error" };
  }
  function migrateRigSettings() {
    const s = state.settings;
    const before = JSON.stringify([s.server_url, s.agent_url, s.api_token, s.agent_token]);
    let agent = normalizeRigUrl(s.agent_url);
    const serverRaw = (s.server_url || "").trim().replace(/\/+$/, "");
    const serverBase = normalizeRigUrl(serverRaw);
    if (!agent && /\/lmstudio$/i.test(serverRaw)) agent = serverBase;
    if (agent) {
      s.agent_url = agent;
      const override = lmsOverrideUrl({ ...s, agent_url: agent, server_url: serverRaw });
      if (!override) s.server_url = helperChatUrl(agent);
      const tok = (s.agent_token || s.api_token || "").trim();
      if (tok) {
        if (!s.agent_token) s.agent_token = tok;
        if (!override && !s.api_token) s.api_token = tok;
      }
    } else if (serverBase && s.server_url !== serverBase && !/\/lmstudio$/i.test(serverRaw)) {
      s.server_url = serverBase;
    }
    return JSON.stringify([s.server_url, s.agent_url, s.api_token, s.agent_token]) !== before;
  }
  function settingsFromProbe(raw, token, override, probe) {
    const base = normalizeRigUrl(raw);
    const over = (override || "").trim().replace(/\/+$/, "");
    const tok = (token || "").trim();
    const patch = {};
    if (probe.kind === "helper" || (!probe.kind || probe.kind === "unreachable")) {
      // Unreachable defaults to helper mode (the recommended one-link setup).
      const agent = base;
      patch.agent_url = agent;
      patch.agent_token = tok;
      patch.server_url = over || (agent ? helperChatUrl(agent) : "");
      if (!over) patch.api_token = tok;
      else if (tok && !state.settings.api_token) patch.api_token = tok;
    } else if (probe.kind === "lms") {
      patch.agent_url = "";
      patch.agent_token = "";
      patch.server_url = over || base;
      patch.api_token = tok;
    }
    return patch;
  }

  async function rigFetch(path, opts = {}) {
    const base = baseUrl();
    if (!base) throw new RigError("No rig URL set. Open Settings and enter your LM Studio server URL.", "config");
    let res;
    const { timeout, ...rest } = opts;
    try {
      const init = { ...rest, headers: { ...rigHeaders(rest.body !== undefined), ...(rest.headers || {}) } };
      res = timeout ? await fetchWithTimeout(base + path, init, timeout) : await fetch(base + path, init);
    } catch (e) {
      if (e.name === "AbortError") throw e;
      if (e.name === "TimeoutError") throw new RigError(`Your rig at ${base} didn't answer within ${Math.round(timeout / 1000)}s. Is LM Studio's server and your tunnel running?`, "network");
      throw new RigError(networkHelp(base), "network");
    }
    if (res.status === 401 || res.status === 403) {
      throw new RigError(isHelperPassthrough()
        ? `Your rig helper rejected the request (${res.status}). Check the access token in Settings (it should match the token the helper printed). If LM Studio itself requires a token, start the helper with --lmstudio-token so the site only needs the helper token.`
        : `Your rig rejected the request (${res.status}). Check the access token in Settings (LM Studio → Server settings → Require Authentication).`, "auth");
    }
    return res;
  }
  async function readError(res) {
    try { const j = await res.json(); return j?.error?.message || j?.error || j?.message || JSON.stringify(j); }
    catch { return res.statusText || "HTTP " + res.status; }
  }

  async function listModels() {
    // Prefer native v1 API (LM Studio 0.4+): includes loaded_instances.
    let res = await rigFetch("/api/v1/models", { timeout: 10000 });
    if (res.ok) {
      const j = await res.json();
      state.apiVersion = "v1";
      return (j.models || []).map((m) => ({
        key: m.key, name: m.display_name || m.key, type: m.type,
        loaded: (m.loaded_instances || []).length > 0,
        instances: (m.loaded_instances || []).map((i) => i.id),
        contextLength: m.loaded_instances?.[0]?.config?.context_length || m.max_context_length || null,
        toolUse: !!m.capabilities?.trained_for_tool_use,
        meta: [m.params_string, m.quantization?.name, fmtBytes(m.size_bytes), m.format].filter(Boolean).join(" · "),
      }));
    }
    // v0 (LM Studio 0.3.6+): state = loaded / not-loaded.
    res = await rigFetch("/api/v0/models", { timeout: 10000 });
    if (res.ok) {
      const j = await res.json();
      state.apiVersion = "v0";
      return (j.data || []).map((m) => ({
        key: m.id, name: m.id, type: m.type, loaded: m.state === "loaded", instances: m.state === "loaded" ? [m.id] : [],
        contextLength: m.loaded_context_length || m.max_context_length || null,
        meta: [m.arch, m.quantization, m.max_context_length ? `${m.max_context_length} ctx` : ""].filter(Boolean).join(" · "),
      }));
    }
    // OpenAI-compatible fallback (no load state).
    res = await rigFetch("/v1/models", { timeout: 10000 });
    if (!res.ok) throw new RigError(`Model list failed: ${await readError(res)}`, "http");
    const j = await res.json();
    state.apiVersion = "openai";
    return (j.data || []).map((m) => ({ key: m.id, name: m.id, type: "llm", loaded: null, instances: [], meta: "" }));
  }

  async function loadModel(key) {
    if (state.apiVersion === "v1") {
      const res = await rigFetch("/api/v1/models/load", { method: "POST", body: JSON.stringify({ model: key }) });
      if (!res.ok) throw new RigError(`Load failed: ${await readError(res)}`, "http");
      return res.json();
    }
    // Older LM Studio: trigger Just-In-Time loading with a 1-token request.
    const res = await rigFetch("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: key, messages: [{ role: "user", content: "hi" }], max_tokens: 1, stream: false }),
    });
    if (!res.ok) throw new RigError(`Load failed: ${await readError(res)}\n(Enable "Just-in-Time model loading" in LM Studio's server settings, or upgrade to LM Studio 0.4+.)`, "http");
    return res.json();
  }

  async function unloadModel(instanceId) {
    if (state.apiVersion !== "v1") throw new RigError("Unloading over HTTP needs LM Studio 0.4 or newer. On older versions run `lms unload` on the rig.", "unsupported");
    const res = await rigFetch("/api/v1/models/unload", { method: "POST", body: JSON.stringify({ instance_id: instanceId }) });
    if (!res.ok) throw new RigError(`Unload failed: ${await readError(res)}`, "http");
    return res.json();
  }

  async function streamChat(messages, model, signal, onDelta) {
    const body = { model, messages, stream: true, stream_options: { include_usage: true }, temperature: Number(state.settings.temperature ?? 0.7) };
    const res = await rigFetch("/v1/chat/completions", { method: "POST", body: JSON.stringify(body), signal });
    if (!res.ok) throw new RigError(`The model returned an error: ${await readError(res)}`, "http");
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "", usage = null;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return usage;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") continue;
        try {
          const j = JSON.parse(data);
          if (j.error) throw new RigError(j.error.message || String(j.error), "http");
          if (j.usage) usage = j.usage;
          const d = j.choices?.[0]?.delta || {};
          onDelta({ content: d.content || "", reasoning: d.reasoning_content || d.reasoning || "" });
        } catch (e) { if (e instanceof RigError) throw e; }
      }
    }
  }

  // ---------- Supabase data ----------
  function dbErr(error) {
    if (!error) return;
    if (/relation .* does not exist|Could not find the table|schema cache/i.test(error.message || "")) {
      throw new Error("The database tables aren't set up yet. Run supabase/schema.sql in the Supabase SQL editor (see README).");
    }
    throw new Error(error.message);
  }
  async function loadSettings() {
    const { data, error } = await sb.from("user_settings").select("*").eq("user_id", state.user.id).maybeSingle();
    dbErr(error);
    if (data) state.settings = { ...state.settings, ...data };
  }
  async function saveSettings(patch) {
    const row = { user_id: state.user.id, ...state.settings, ...patch };
    delete row.updated_at;
    const { data, error } = await sb.from("user_settings").upsert(row).select().single();
    dbErr(error);
    state.settings = { ...state.settings, ...data };
  }
  async function loadConversations() {
    const { data, error } = await sb.from("conversations").select("id,title,model,mode,agent_settings,created_at,updated_at").order("updated_at", { ascending: false });
    dbErr(error);
    state.conversations = data || [];
  }
  async function loadMessages(id) {
    const { data, error } = await sb.from("messages").select("*").eq("conversation_id", id).order("created_at");
    dbErr(error);
    return data || [];
  }
  async function createConversation(title, model, mode = state.mode) {
    const { data, error } = await sb.from("conversations").insert({ title, model, mode, user_id: state.user.id }).select().single();
    dbErr(error);
    state.conversations.unshift(data);
    return data;
  }
  async function insertMessage(conversation_id, role, content, model, extra = {}) {
    const { data, error } = await sb.from("messages").insert({ conversation_id, role, content, model, user_id: state.user.id, ...extra }).select("id").single();
    dbErr(error);
    return data;
  }
  async function updateConversation(id, patch) {
    const { error } = await sb.from("conversations").update(patch).eq("id", id);
    dbErr(error);
    const c = state.conversations.find((x) => x.id === id);
    if (c) Object.assign(c, patch, { updated_at: new Date().toISOString() });
  }
  async function deleteConversation(id) {
    const { error } = await sb.from("conversations").delete().eq("id", id);
    dbErr(error);
    state.conversations = state.conversations.filter((c) => c.id !== id);
  }

  // ---------- Auth UI ----------
  function setAuthMode(mode) {
    state.authMode = mode;
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.mode === mode));
    $("#auth-submit").textContent = mode === "signup" ? "Create account" : "Sign in";
    $("#auth-password").autocomplete = mode === "signup" ? "new-password" : "current-password";
    show("#forgot-btn", mode === "signin");
    setMsg($("#auth-msg"), "");
  }
  document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => setAuthMode(t.dataset.mode)));
  $("#auth-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = $("#auth-email").value.trim(), password = $("#auth-password").value;
    const btn = $("#auth-submit");
    btn.disabled = true;
    try {
      if (state.authMode === "signup") {
        const { data, error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: SITE_URL } });
        if (error) throw error;
        if (!data.session) setMsg($("#auth-msg"), "Check your email to confirm your account, then sign in.", "ok");
      } else {
        const { error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;
      }
    } catch (err) {
      setMsg($("#auth-msg"), err.message || String(err), "error");
    } finally { btn.disabled = false; }
  });
  $("#forgot-btn").addEventListener("click", async () => {
    const email = $("#auth-email").value.trim();
    if (!email) return setMsg($("#auth-msg"), "Enter your email above first.", "error");
    const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: SITE_URL });
    setMsg($("#auth-msg"), error ? error.message : "Password reset email sent.", error ? "error" : "ok");
  });
  $("#recovery-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const { error } = await sb.auth.updateUser({ password: $("#new-password").value });
    if (error) return toast(error.message, true);
    show("#recovery", false);
    toast("Password updated");
  });
  $("#sign-out").addEventListener("click", async () => {
    stopAllRuns();
    await sb.auth.signOut();
  });

  // ---------- Run manager ----------
  // Every chat reply / agent task that is generating lives in a "run" keyed by conversation id. A run owns its
  // own DOM pane and message list, so it keeps streaming and saving while the user looks at other chats,
  // opens settings or flips Chat/Agent mode. Only Stop (or closing the tab) ends it.
  //   status: running | waiting (agent needs approval) | done | error | stopped
  const runs = new Map();
  const isActive = (r) => !!r && (r.status === "running" || r.status === "waiting");
  const RUN_DOT = {
    running: ["green pulse", "Working…"],
    waiting: ["amber", "Waiting for your approval"],
    done: ["blue", "Finished: new result"],
    error: ["red", "Stopped with an error"],
  };
  function runDot(r) {
    if (!r) return null;
    if (isActive(r)) return RUN_DOT[r.status];
    if (r.unseen && (r.status === "done" || r.status === "error")) return RUN_DOT[r.status];
    return null;
  }
  function setRunStatus(r, status) {
    r.status = status;
    // Blue "new result" only if it finished out of sight (another chat, or the browser tab hidden); errors always flag red.
    if (status === "error") r.unseen = true;
    if (status === "done") r.unseen = document.hidden || !isShown(r.pane);
    if (r.id) runs.set(r.id, r);
    updateRunIndicators();
  }
  function registerRun(r) { if (r.id) runs.set(r.id, r); updateRunIndicators(); }
  function updateRunIndicators() {
    // Patch sidebar dots in place (doesn't disturb a rename in progress).
    document.querySelectorAll("#conv-list .conv[data-id]").forEach((el) => {
      const d = runDot(runs.get(el.dataset.id));
      let dot = el.querySelector(".run-dot");
      if (!d) { dot?.remove(); return; }
      if (!dot) { dot = document.createElement("span"); (el.querySelector(".title") || el.querySelector("input"))?.before(dot); }
      dot.className = "run-dot " + d[0];
      dot.title = d[1];
      dot.setAttribute("aria-label", d[1]);
    });
    // Mode tabs: show activity in either mode.
    document.querySelectorAll(".mode-tab").forEach((b) => {
      const list = [...runs.values()].filter((r) => (r.kind === "agent" ? "agent" : "chat") === b.dataset.mode);
      const waiting = list.some((r) => r.status === "waiting"), active = list.some(isActive), unseen = list.some((r) => runDot(r) && !isActive(r));
      let dot = b.querySelector(".run-dot");
      const cls = waiting ? "amber" : active ? "green pulse" : unseen ? "blue" : "";
      if (!cls) { dot?.remove(); return; }
      if (!dot) { dot = document.createElement("span"); b.appendChild(dot); }
      dot.className = "run-dot sm " + cls;
      dot.title = waiting ? "A task is waiting for your approval" : active ? "Something is running" : "New results";
    });
    // Browser tab title: count of running items.
    const act = [...runs.values()].filter(isActive);
    const waitN = act.filter((r) => r.status === "waiting").length;
    document.title = (act.length ? `(${act.length}${waitN ? " ⚠" : ""}) ` : "") + BASE_TITLE;
    updateSend();
  }
  const BASE_TITLE = document.title;
  function stopAllRuns() { for (const r of runs.values()) if (isActive(r)) try { r.stop?.(); } catch {} runs.clear(); updateRunIndicators(); }
  window.addEventListener("beforeunload", (e) => { if ([...runs.values()].some(isActive)) { e.preventDefault(); e.returnValue = ""; } });

  // Panes: each view (and each run) renders into its own container inside #messages.
  function newPane() { const d = document.createElement("div"); d.className = "conv-pane"; return d; }
  function mountPane(pane) {
    const box = $("#messages");
    box.querySelectorAll(":scope > .conv-pane, :scope > .row, :scope > .agent-row").forEach((p) => p !== pane && p.remove());
    if (pane.parentNode !== box) box.appendChild(pane);
    state.pane = pane;
    box.scrollTop = box.scrollHeight;
    return pane;
  }
  const isShown = (pane) => state.pane === pane && pane.isConnected;
  // Called before the view switches away from the current conversation.
  function leaveCurrent() {
    const r = state.currentId && runs.get(state.currentId);
    if (r && !isActive(r)) runs.delete(r.id); // finished and seen: clear its dot
    else if (r) r.unseen = false;
    state.chatRun = null;
  }
  function currentRun() { return state.mode === "agent" ? window.Agent?.current : state.chatRun; }

  // ---------- Sidebar ----------
  function groupLabel(d) {
    const dt = new Date(d), now = new Date();
    const days = Math.floor((new Date(now.toDateString()) - new Date(dt.toDateString())) / 86400000);
    if (days <= 0) return "Today";
    if (days === 1) return "Yesterday";
    if (days < 7) return "Previous 7 days";
    if (days < 30) return "Previous 30 days";
    return "Older";
  }
  let renaming = false;
  function renderSidebar() {
    if (renaming) return updateRunIndicators(); // don't wipe a rename in progress; re-rendered when it ends
    const list = $("#conv-list");
    list.innerHTML = "";
    const q = state.search.toLowerCase();
    const convs = state.conversations.filter((c) => (c.mode || "chat") === state.mode && (!q || (c.title || "").toLowerCase().includes(q)));
    if (!convs.length) {
      list.innerHTML = `<div class="conv-empty">${q ? "No matches." : state.mode === "agent" ? "No agent tasks yet. Start one!" : "No chats yet. Start one!"}</div>`;
      return;
    }
    let lastGroup = "";
    for (const c of convs) {
      const g = groupLabel(c.updated_at);
      if (g !== lastGroup) { list.insertAdjacentHTML("beforeend", `<div class="conv-group">${g}</div>`); lastGroup = g; }
      const el = document.createElement("div");
      el.className = "conv" + (c.id === state.currentId ? " active" : "");
      el.dataset.id = c.id;
      el.innerHTML = `${c.mode === "agent" ? '<span class="conv-ico" title="Agent task">⚡</span>' : ""}<span class="title">${esc(c.title || "Untitled")}</span>
        <span class="actions"><button data-act="rename" title="Rename">✎</button><button data-act="delete" title="Delete">🗑</button></span>`;
      el.addEventListener("click", (e) => {
        const act = e.target.closest("button")?.dataset.act;
        if (act === "rename") return startRename(el, c);
        if (act === "delete") return confirmDelete(c);
        if (!el.querySelector("input")) openConversation(c.id);
      });
      list.appendChild(el);
    }
    updateRunIndicators();
  }
  function startRename(el, c) {
    const titleEl = el.querySelector(".title");
    const input = document.createElement("input");
    input.type = "text";
    input.value = c.title || "";
    titleEl.replaceWith(input);
    el.querySelector(".actions").style.display = "none";
    input.focus(); input.select();
    let done = false;
    renaming = true;
    const finish = async (save) => {
      if (done) return; done = true;
      renaming = false;
      const v = input.value.trim();
      if (save && v && v !== c.title) {
        try { await updateConversation(c.id, { title: v }); } catch (err) { toast(err.message, true); }
      }
      renderSidebar();
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") finish(true); if (e.key === "Escape") finish(false); });
    input.addEventListener("blur", () => finish(true));
    input.addEventListener("click", (e) => e.stopPropagation());
  }
  async function confirmDelete(c) {
    if (!confirm(`Delete "${c.title}"? This can't be undone.`)) return;
    try {
      const r = runs.get(c.id);
      if (isActive(r)) r.stop?.();
      runs.delete(c.id);
      await deleteConversation(c.id);
      if (state.currentId === c.id) newChat();
      renderSidebar();
      toast("Chat deleted");
    } catch (err) { toast(err.message, true); }
  }
  $("#chat-search").addEventListener("input", (e) => { state.search = e.target.value; renderSidebar(); });
  $("#new-chat").addEventListener("click", () => { newChat(); closeSidebar(); });
  const closeSidebar = () => { $("#sidebar").classList.remove("open"); show("#scrim", false); };
  $("#open-sidebar").addEventListener("click", () => { $("#sidebar").classList.add("open"); show("#scrim", true); });
  $("#close-sidebar").addEventListener("click", closeSidebar);
  $("#scrim").addEventListener("click", closeSidebar);

  // ---------- Conversation view ----------
  function newChat() {
    leaveCurrent();
    state.currentId = null;
    state.messages = [];
    const pane = mountPane(newPane());
    if (state.mode === "agent") window.Agent?.reset(pane); else renderMessages();
    setUsage(0, false);
    renderSidebar();
    updateSend();
    $("#input").focus();
  }
  async function openConversation(id) {
    if (id === state.currentId && state.pane?.isConnected) { closeSidebar(); return; }
    leaveCurrent();
    state.currentId = id;
    const c = state.conversations.find((x) => x.id === id);
    const r = runs.get(id);
    renderSidebar();
    closeSidebar();
    if (r && r.pane) {
      // A live (or finished-but-unopened) run: show its pane exactly as it is.
      r.unseen = false;
      mountPane(r.pane);
      if (r.kind === "agent") window.Agent.attach(r);
      else {
        state.chatRun = r; state.messages = r.messages;
        show("#empty", false);
        if (r.usage) setUsage(r.usage.used, r.usage.estimated); else setUsage(estimateTokens(r.messages, state.settings.system_prompt), true);
      }
      updateRunIndicators();
      return;
    }
    const pane = mountPane(newPane());
    state.messages = [];
    show("#empty", false);
    try {
      const msgs = await loadMessages(id);
      if (state.currentId !== id || state.pane !== pane) return; // user moved on while loading
      state.messages = msgs;
      if (c?.model && state.models.some((m) => m.key === c.model)) setModel(c.model, false);
      if ((c?.mode || "chat") === "agent") window.Agent.open(c, state.messages, pane);
      else { renderMessages(); setUsage(estimateTokens(state.messages, state.settings.system_prompt), true); }
    } catch (err) { toast(err.message, true); }
    updateSend();
  }

  function messageRow(m) {
    const row = document.createElement("div");
    row.className = "row " + m.role;
    if (m.role === "user") {
      row.innerHTML = `<div class="bubble"></div>`;
      row.querySelector(".bubble").textContent = m.content;
    } else {
      row.innerHTML = `<div class="avatar">AI</div><div class="bubble"><div class="md"></div>
        <div class="msg-meta"><button data-act="copy">Copy</button><span class="model-tag">${esc(m.model || "")}</span></div></div>`;
      row.querySelector(".md").innerHTML = renderMarkdown(m.content || "");
      row.querySelector('[data-act="copy"]').addEventListener("click", () => {
        navigator.clipboard.writeText(stripThink(m.content)); toast("Copied");
      });
      decorateCode(row);
    }
    return row;
  }
  function decorateCode(root) {
    root.querySelectorAll(".md pre").forEach((pre) => {
      if (pre.querySelector(".copy-code")) return;
      const b = document.createElement("button");
      b.className = "copy-code"; b.textContent = "Copy";
      b.addEventListener("click", () => { navigator.clipboard.writeText(pre.querySelector("code")?.innerText || pre.innerText); b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy"), 1200); });
      pre.appendChild(b);
    });
  }
  function renderMessages() {
    const box = $("#messages");
    const pane = state.pane && state.pane.isConnected ? state.pane : mountPane(newPane());
    pane.replaceChildren();
    if (state.mode === "agent") return window.Agent?.reset(pane);
    show("#empty", state.messages.length === 0);
    for (const m of state.messages) if (m.role !== "system") pane.appendChild(messageRow(m));
    box.scrollTop = box.scrollHeight;
  }
  const nearBottom = (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 120;

  // ---------- Sending ----------
  const input = $("#input");
  function autosize() { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 220) + "px"; updateSend(); }
  input.addEventListener("input", autosize);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("#composer").requestSubmit(); }
  });
  function updateSend() {
    const btn = $("#send");
    if (isActive(currentRun())) { btn.textContent = "■"; btn.classList.add("stop"); btn.disabled = false; btn.title = "Stop"; }
    else { btn.textContent = "↑"; btn.classList.remove("stop"); btn.disabled = !input.value.trim(); btn.title = "Send"; }
  }
  $("#composer").addEventListener("submit", async (e) => {
    e.preventDefault();
    const cur = currentRun();
    if (isActive(cur)) { cur.stop(); return; }
    const text = input.value.trim();
    if (!text) return;
    if (state.mode === "agent") {
      if (!state.model) { toast("Pick a model first", true); openModelMenu(); return; }
      input.value = ""; autosize();
      return window.Agent.submit(text);
    }
    if (!baseUrl()) { openSettings(); toast("Add your rig address first", true); return; }
    if (!state.model) { toast("Pick a model first", true); openModelMenu(); return; }
    input.value = ""; autosize();
    await send(text);
  });

  async function send(text) {
    const model = state.model;
    const pane = state.pane && state.pane.isConnected ? state.pane : mountPane(newPane());
    const messages = state.messages;
    let convId = state.currentId;
    const run = { id: convId, kind: "chat", status: "running", pane, messages, model, usage: null, stop: () => run.ctrl?.abort() };
    state.chatRun = run;
    updateSend();
    try {
      if (!convId) {
        const title = text.replace(/\s+/g, " ").slice(0, 60) + (text.length > 60 ? "…" : "");
        const c = await createConversation(title, model);
        convId = run.id = c.id;
        if (state.pane === pane) { state.currentId = c.id; renderSidebar(); } // still looking at this chat
      } else {
        const c = state.conversations.find((x) => x.id === convId);
        if (c && c.model !== model) updateConversation(convId, { model }).catch(() => {});
      }
    } catch (err) { toast(err.message, true); if (state.chatRun === run) state.chatRun = null; updateSend(); if (state.pane === pane) { input.value = text; autosize(); } return; }
    run.ctrl = new AbortController();
    setRunStatus(run, "running");

    const userMsg = { role: "user", content: text };
    messages.push(userMsg);
    if (isShown(pane)) show("#empty", false);
    pane.appendChild(messageRow(userMsg));
    insertMessage(convId, "user", text, model).catch((err) => toast("Couldn't save message: " + err.message, true));
    bumpConversation(convId);

    const history = [];
    if (state.settings.system_prompt?.trim()) history.push({ role: "system", content: state.settings.system_prompt.trim() });
    for (const m of messages) history.push({ role: m.role, content: m.role === "assistant" ? stripThink(m.content) : m.content });

    const asst = { role: "assistant", content: "", model };
    messages.push(asst);
    const row = messageRow(asst);
    const mdEl = row.querySelector(".md");
    mdEl.classList.add("cursor");
    const box = $("#messages");
    pane.appendChild(row);
    if (isShown(pane)) box.scrollTop = box.scrollHeight;

    const ctrl = run.ctrl;
    let reasoning = "", content = "", thinkOpen = false, timer = 0, usage = null, failed = false;
    const compose = () => (reasoning ? `<think>${reasoning}${thinkOpen ? "" : "</think>"}\n\n` : "") + content;
    const paint = () => {
      timer = 0;
      asst.content = compose();
      const stick = isShown(pane) && nearBottom(box);
      mdEl.innerHTML = renderMarkdown(asst.content);
      if (stick) box.scrollTop = box.scrollHeight;
    };
    try {
      usage = await streamChat(history, model, ctrl.signal, ({ content: c, reasoning: r }) => {
        if (r) { reasoning += r; thinkOpen = true; }
        if (c) { if (thinkOpen) thinkOpen = false; content += c; }
        // Timer-based throttle keeps painting even when this chat (or the browser tab) is in the background.
        if (!timer) timer = setTimeout(paint, 50);
      });
    } catch (err) {
      if (err.name !== "AbortError") {
        thinkOpen = false;
        const msg = err.message || String(err);
        if (!content && !reasoning) {
          clearTimeout(timer);
          mdEl.classList.remove("cursor");
          mdEl.innerHTML = `<div class="err-text">${esc(msg)}</div>`;
          messages.pop();
          setRunStatus(run, "error");
          if (err.kind === "network") setBanner(msg, true);
          return;
        }
        failed = true;
        toast(msg, true);
      }
    } finally {
      clearTimeout(timer);
    }
    thinkOpen = false;
    asst.content = compose();
    mdEl.classList.remove("cursor");
    mdEl.innerHTML = renderMarkdown(asst.content);
    decorateCode(row);
    run.usage = usage && (usage.prompt_tokens || usage.total_tokens)
      ? { used: (usage.prompt_tokens || 0) + (usage.completion_tokens || 0) || usage.total_tokens, estimated: false }
      : { used: estimateTokens([...history, { content: asst.content }]), estimated: true };
    if (isShown(pane)) setUsage(run.usage.used, run.usage.estimated);
    if (asst.content.trim()) {
      try { await insertMessage(convId, "assistant", asst.content, model); }
      catch (err) { toast("Couldn't save reply: " + err.message, true); }
      bumpConversation(convId);
    }
    if (!asst.content.trim()) { const i = messages.indexOf(asst); if (i >= 0) messages.splice(i, 1); row.remove(); }
    setRunStatus(run, ctrl.signal.aborted ? "stopped" : failed ? "error" : "done");
    // A stopped run that nobody is looking at has nothing new to show.
    if (run.status === "stopped" && !isShown(pane)) { runs.delete(run.id); updateRunIndicators(); }
    // Loading state may have changed (JIT).
    refreshModels(true);
  }
  function bumpConversation(id) {
    const c = state.conversations.find((x) => x.id === id);
    if (c) { c.updated_at = new Date().toISOString(); state.conversations.sort((a, b) => b.updated_at.localeCompare(a.updated_at)); }
    renderSidebar();
  }

  // ---------- Model picker ----------
  function setModel(key, persist = true) {
    state.model = key;
    const m = state.models.find((x) => x.key === key);
    $("#model-name").textContent = m ? m.name : key || "Select a model";
    const dot = $("#model-dot");
    dot.className = "dot " + (!key ? "" : state.busyModels.has(key) ? "amber" : m?.loaded ? "green" : m?.loaded === false ? "" : "green");
    $("#empty-hint").textContent = key ? `Chatting with ${m ? m.name : key}.` : "Pick a model above and start chatting.";
    renderCtx();
    if (persist && key && key !== state.settings.default_model) saveSettings({ default_model: key }).catch(() => {});
  }
  function setConn(kind, text) {
    const colors = { ok: "green", warn: "amber", err: "red", none: "" };
    $("#conn-status").innerHTML = `<span class="dot ${colors[kind] || ""}"></span><span class="label">${esc(text)}</span>`;
  }
  function setBanner(text, isError) {
    const b = $("#banner");
    if (!text) return show(b, false);
    b.className = "banner" + (isError ? " error" : "");
    b.textContent = text;
    const retry = document.createElement("button");
    retry.className = "btn sm"; retry.textContent = "Retry";
    retry.onclick = () => refreshModels();
    const settings = document.createElement("button");
    settings.className = "btn sm"; settings.textContent = "Settings";
    settings.onclick = openSettings;
    b.append(document.createElement("br"), retry, settings);
  }

  async function refreshModels(quiet = false) {
    if (!baseUrl() && !state.settings.agent_url) {
      state.models = [];
      setConn("none", "No rig connected");
      setBanner("Connect your rig: open Settings and paste your helper's public URL (one address for chat and agent tools).", false);
      renderModelList();
      return;
    }
    if (!quiet) setConn("warn", "Connecting…");
    try {
      state.models = (await listModels()).filter((m) => m.type !== "embedding");
      const loaded = state.models.filter((m) => m.loaded).length;
      setConn("ok", state.settings.agent_url ? `Helper + LM Studio · ${loaded} loaded` : `LM Studio · ${loaded} loaded`);
      setBanner(state.settings.agent_url ? "" : (state.mode === "agent" ? "Chat is connected to LM Studio only. Agent tools need the rig helper — paste the helper's URL in Settings." : ""));
      if (!state.model || !state.models.some((m) => m.key === state.model)) {
        const pick = state.models.find((m) => m.key === state.settings.default_model) || state.models.find((m) => m.loaded) || null;
        setModel(pick ? pick.key : "", false);
      } else setModel(state.model, false);
    } catch (err) {
      let helperUp = false;
      if (state.settings.agent_url) {
        try {
          const { json } = await probeJson(normalizeRigUrl(state.settings.agent_url) + "/health", "", 4000);
          helperUp = isHelperHealth(json);
        } catch { /* helper also down */ }
      }
      setConn(helperUp ? "warn" : "err", helperUp ? "Helper · LM Studio offline" : "Rig offline");
      if (!quiet) setBanner(err.message, true);
    }
    renderModelList();
  }

  function renderModelList() {
    const list = $("#model-list");
    list.innerHTML = "";
    const foot = $("#model-foot");
    foot.textContent = state.apiVersion === "v1" ? "LM Studio REST API v1 · load & unload supported"
      : state.apiVersion === "v0" ? "LM Studio API v0 · loading via JIT; upgrade to 0.4+ to unload"
      : state.apiVersion === "openai" ? "OpenAI-compatible API only · load state unknown" : "";
    if (!state.models.length) {
      list.innerHTML = `<div class="menu-empty">${baseUrl() ? "No models found (or the rig is offline). Download a model in LM Studio, then Refresh." : "No rig connected yet. Open Settings and paste your helper's public URL."}</div>`;
      return;
    }
    const sorted = [...state.models].sort((a, b) => (b.loaded === true) - (a.loaded === true) || a.name.localeCompare(b.name));
    for (const m of sorted) {
      const busy = state.busyModels.has(m.key);
      const el = document.createElement("div");
      el.className = "model-item" + (m.key === state.model ? " selected" : "");
      const badge = busy ? `<span class="badge loading">working…</span>` : m.loaded ? `<span class="badge loaded">loaded</span>` : m.loaded === false ? `<span class="badge">not loaded</span>` : "";
      let btns = "";
      if (!busy && m.loaded === false) btns += `<button class="btn sm" data-act="load">Load</button>`;
      if (!busy && m.loaded && state.apiVersion === "v1") btns += `<button class="btn sm danger" data-act="unload">Unload</button>`;
      el.innerHTML = `<div class="info"><div class="name">${esc(m.name)}</div><div class="meta">${esc(m.key)}${m.meta ? " · " + esc(m.meta) : ""}</div></div>${badge}<div class="btns">${btns}</div>`;
      el.addEventListener("click", async (e) => {
        const act = e.target.closest("button")?.dataset.act;
        if (act === "load") return doLoad(m, true);
        if (act === "unload") return doUnload(m);
        setModel(m.key);
        closeModelMenu();
        if (m.loaded === false) doLoad(m, false);
      });
      list.appendChild(el);
    }
  }
  async function doLoad(m, select) {
    state.busyModels.add(m.key);
    if (select) setModel(m.key);
    renderModelList(); setModel(state.model, false);
    toast(`Loading ${m.name}… this can take a while for big models`);
    try {
      await loadModel(m.key);
      toast(`${m.name} loaded`);
    } catch (err) { toast(err.message, true); }
    state.busyModels.delete(m.key);
    await refreshModels(true);
  }
  async function doUnload(m) {
    if (!confirm(`Unload ${m.name} from your rig's memory?`)) return;
    state.busyModels.add(m.key);
    renderModelList();
    try {
      for (const id of m.instances.length ? m.instances : [m.key]) await unloadModel(id);
      toast(`${m.name} unloaded`);
    } catch (err) { toast(err.message, true); }
    state.busyModels.delete(m.key);
    await refreshModels(true);
  }
  function openModelMenu() { show("#model-menu", true); renderModelList(); refreshModels(true); }
  function closeModelMenu() { show("#model-menu", false); }
  $("#model-btn").addEventListener("click", (e) => { e.stopPropagation(); $("#model-menu").classList.contains("hidden") ? openModelMenu() : closeModelMenu(); });
  $("#refresh-models").addEventListener("click", (e) => { e.stopPropagation(); refreshModels(); });
  // Stop clicks inside the menu from bubbling (list re-renders detach the target).
  $("#model-menu").addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", (e) => { if (!e.target.closest(".model-picker")) closeModelMenu(); });

  // ---------- Settings ----------
  function fillSettingsForm() {
    $("#set-url").value = displayRigUrl();
    $("#set-token").value = state.settings.agent_token || state.settings.api_token || "";
    const over = lmsOverrideUrl();
    $("#set-lms-url").value = over;
    if (over) $("#set-advanced").open = true;
    $("#set-system").value = state.settings.system_prompt || "";
    $("#set-temp").value = state.settings.temperature ?? 0.7;
    $("#temp-val").textContent = Number($("#set-temp").value).toFixed(2);
  }
  function openSettings() {
    fillSettingsForm();
    setMsg($("#test-result"), "");
    show("#settings", true);
    closeSidebar();
  }
  $("#open-settings").addEventListener("click", openSettings);
  $("#settings-cancel").addEventListener("click", () => show("#settings", false));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#settings").classList.contains("hidden")) show("#settings", false); });
  $("#settings").addEventListener("click", (e) => { if (e.target.id === "settings") show("#settings", false); });
  $("#set-temp").addEventListener("input", (e) => ($("#temp-val").textContent = Number(e.target.value).toFixed(2)));
  $("#test-conn").addEventListener("click", async () => {
    setMsg($("#test-result"), "Testing…");
    try {
      const probe = await probeRig($("#set-url").value, $("#set-token").value.trim());
      const d = describeProbe(probe);
      setMsg($("#test-result"), d.text, d.level);
    } catch (err) {
      setMsg($("#test-result"), err.message, "error");
    }
  });
  $("#settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const probe = await probeRig($("#set-url").value, $("#set-token").value.trim());
      const d = describeProbe(probe);
      setMsg($("#test-result"), d.text, d.level);
      if (probe.kind === "none" || probe.kind === "unreachable") {
        setMsg($("#test-result"), (d.text || "Couldn't reach that address.") + " Settings were not saved.", "error");
        return;
      }
      const patch = settingsFromProbe($("#set-url").value, $("#set-token").value, $("#set-lms-url").value, probe);
      await saveSettings({
        ...patch,
        system_prompt: $("#set-system").value,
        temperature: Number($("#set-temp").value),
      });
      show("#settings", false);
      toast(probe.kind === "helper" ? "Saved — chat and agent tools use this address" : "Saved — chat uses this address (agent tools need the helper)");
      refreshModels();
      window.Agent?.init();
    } catch (err) { setMsg($("#test-result"), err.message, "error"); }
  });

  // ---------- Context usage bar (next to the model name) ----------
  state.usage = { used: 0, estimated: false };
  function estimateTokens(messages, extra = "") {
    let chars = String(extra || "").length;
    for (const m of messages || []) chars += String(m.content || "").length + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0) + 12;
    return Math.round(chars / 4);
  }
  function setUsage(used, estimated) {
    state.usage = { used: Math.max(0, Math.round(used || 0)), estimated: !!estimated };
    renderCtx();
  }
  function renderCtx() {
    const meter = $("#ctx-meter");
    const m = state.models.find((x) => x.key === state.model);
    if (!state.model || !m) return show(meter, false);
    const max = m.contextLength || 0;
    const used = state.usage.used;
    const fmt = (n) => n.toLocaleString();
    const pct = max ? Math.min(100, (used / max) * 100) : 0;
    const fill = $("#ctx-fill");
    fill.style.width = pct + "%";
    fill.className = pct >= 90 ? "red" : pct >= 75 ? "amber" : "";
    $("#ctx-text").textContent = max
      ? `${state.usage.estimated ? "~" : ""}${fmt(used)} tokens out of ${fmt(max)} tokens used`
      : `${state.usage.estimated ? "~" : ""}${fmt(used)} tokens used`;
    meter.title = `${pct.toFixed(1)}% of the ${m.loaded ? "loaded" : "maximum"} context window (${max ? fmt(max) : "unknown"} tokens) is used by this conversation` +
      (state.usage.estimated ? ". Estimated (about 4 characters per token) until the next reply reports exact usage." : ", as reported by LM Studio for the last reply.") +
      (pct >= 75 ? " Consider starting a new chat or loading the model with a larger context." : "");
    meter.classList.toggle("warn", pct >= 75);
    show(meter, true);
  }

  // ---------- Chat / Agent mode ----------
  function setMode(mode) {
    leaveCurrent();
    state.mode = mode;
    safeStorage.setItem("lmw-mode", mode);
    document.body.classList.toggle("agent-mode", mode === "agent");
    document.querySelectorAll(".mode-tab").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
    $("#new-chat").innerHTML = `<span>＋</span> ${mode === "agent" ? "New task" : "New chat"}`;
    $("#chat-search").placeholder = mode === "agent" ? "Search tasks" : "Search chats";
    input.placeholder = mode === "agent" ? "Describe a task for the agent…" : "Message your model…";
    state.currentId = null;
    state.messages = [];
    mountPane(newPane());
    renderSidebar();
    renderMessages();
    if (mode === "agent") window.Agent?.activate();
    else { $("#empty h1").textContent = "What can I help with?"; setModel(state.model, false); }
    setUsage(0, false);
  }
  document.querySelectorAll(".mode-tab").forEach((b) => b.addEventListener("click", () => b.dataset.mode !== state.mode && setMode(b.dataset.mode)));

  window.LMW = {
    sb, state, $, esc, toast, show, setMsg, renderMarkdown, stripThink, decorateCode, nearBottom,
    rigFetch, baseUrl, readError, setUsage, estimateTokens, renderCtx, RigError, refreshModels, saveSettings, createConversation, insertMessage,
    normalizeRigUrl, probeRig, migrateRigSettings, displayRigUrl, isHelperPassthrough, fillSettingsForm,
    updateConversation, bumpConversation, renderSidebar, updateSend, openSettings, openModelMenu, closeSidebar,
    runs, isActive, setRunStatus, registerRun, updateRunIndicators, mountPane, newPane, isShown,
    get currentModel() { return state.models.find((m) => m.key === state.model) || null; },
  };

  // ---------- Boot ----------
  let enterApp = async function (user) {
    state.user = user;
    $("#user-email").textContent = user.email;
    show("#boot", false); show("#auth-view", false); show("#app-view", true);
    try {
      await loadSettings();
      if (migrateRigSettings()) {
        try { await saveSettings({ server_url: state.settings.server_url, agent_url: state.settings.agent_url, api_token: state.settings.api_token, agent_token: state.settings.agent_token }); }
        catch (e) { console.warn("Couldn't persist migrated rig settings:", e); }
      }
      await loadConversations();
    } catch (err) { setBanner(err.message, true); }
    setMode(state.mode);
    updateSend();
    refreshModels();
    window.Agent?.init();
  }
  let enterAuth = function () {
    stopAllRuns();
    state.user = null; state.conversations = []; state.messages = []; state.currentId = null; state.models = []; state.model = "";
    show("#boot", false); show("#app-view", false); show("#auth-view", true);
  }

  // Start agent mode (agent.js) now that window.LMW exists.
  try { window.__startAgent?.(); } catch (e) { console.error("Agent mode failed to start:", e); }

  let currentUserId = null;
  let booted = false;
  const _enterApp = enterApp, _enterAuth = enterAuth;
  enterApp = (u) => { booted = true; return _enterApp(u).catch((e) => { console.error(e); toast(e.message || String(e), true); }); };
  enterAuth = () => { booted = true; _enterAuth(); };
  // If Supabase never reports the saved session (network/stuck refresh), show the sign-in page instead of spinning forever.
  setTimeout(() => {
    if (booted) return;
    console.warn("Auth init timed out; showing sign-in");
    enterAuth();
    setMsg($("#auth-msg"), "Couldn't restore your saved login in time (Supabase didn't answer). Please sign in again, or reload the page.", "error");
  }, 8000);
  sb.auth.onAuthStateChange((event, session) => {
    if (event === "PASSWORD_RECOVERY") show("#recovery", true);
    const uid = session?.user?.id || null;
    if (uid === currentUserId && event !== "INITIAL_SESSION") return;
    currentUserId = uid;
    // Defer to avoid calling Supabase inside the auth callback.
    setTimeout(() => (session?.user ? enterApp(session.user) : enterAuth()), 0);
  });
  setAuthMode("signin");
}
