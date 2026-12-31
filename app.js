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

// ---------- Service worker ----------
// App-shell cache so repeat visits on a slow link load from the device. Feature-detected: on a browser without storage
// (or with service workers blocked) registration fails quietly and nothing changes. ?nosw turns it off for this browser.
(function registerSW() {
  try {
    if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
    if (/[?&]nosw\b/.test(location.search)) { navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => r.unregister())).catch(() => {}); return; }
    window.addEventListener("load", () => { try { navigator.serviceWorker.register("sw.js").catch((e) => console.info("[sw] not installed:", e?.message || e)); } catch (e) {} }, { once: true });
  } catch (e) {}
})();

function whenReady(fn) { if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", fn, { once: true }); else fn(); }
whenReady(() => ensureLibs().then(startApp).catch((e) => { console.error(e); bootFailed(e.message || String(e)); }));

function startApp() {
  "use strict";
  const lmwAsk = (t, o) => (window.lmwConfirm ? window.lmwConfirm(t, o) : Promise.resolve(confirm(t)));
  const lmwAskText = (t, o = {}) => (window.lmwPrompt ? window.lmwPrompt(t, o) : Promise.resolve(prompt(t, o.value || "")));
  const $ = (s) => document.querySelector(s);
  const cfg = window.APP_CONFIG || {};
  // Copy OAuth error params before createClient: detectSessionInUrl may clear the hash.
  const authRedirect = (() => {
    try {
      const search = new URLSearchParams(location.search);
      const hash = new URLSearchParams((location.hash || "").replace(/^#/, ""));
      const pick = (k) => search.get(k) || hash.get(k);
      const desc = pick("error_description");
      return {
        error: pick("error"),
        error_code: pick("error_code"),
        error_description: desc ? decodeURIComponent(String(desc).replace(/\+/g, " ")) : null,
      };
    } catch {
      return { error: null, error_code: null, error_description: null };
    }
  })();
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

  const MODES = {
    chat: { icon: "💬", name: "Chat", desc: "Talk with your models in LM Studio" },
    agent: { icon: "⚡", name: "Agent", desc: "Tasks with files, terminal and tools on your PC" },
    roleplay: { icon: "📖", name: "Roleplay", short: "RP", desc: "Multi-character stories, lorebooks, personas & scenes" },
    st: { icon: "🎭", name: "SillyTavern", short: "Tavern", desc: "The real SillyTavern app, run by your helper" },
    comfy: { icon: "🎨", name: "ComfyUI", desc: "Make images with ComfyUI on your PC" },
    video: { icon: "🎬", name: "Video", desc: "Make videos with ComfyUI on your PC" },
    music: { icon: "🎵", name: "Music", desc: "Make songs and audio with ComfyUI on your PC" },
  };
  const MODE_ORDER = ["chat", "agent", "roleplay", "st", "comfy", "video", "music"];
  const isComfyMode = (m = state.mode) => m === "comfy" || m === "video" || m === "music";
  const modeStatus = {};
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
    archived: new Map(), // conversation id -> archived message rows (older versions / edited-away branches)
    chatRun: null, // the chat run shown in the current view (if any)
    pane: null, // DOM container for the current view's messages
    authMode: "signin",
    search: "",
    mode: ["agent", "comfy", "video", "music", "st"].includes(safeStorage.getItem("lmw-mode")) ? safeStorage.getItem("lmw-mode") : "chat",
    convFilter: null, // sidebar filter: null = follow the current mode, "all", or a mode id
  };

  const CV = window.LMWChat;
  CV?.scroller?.init($("#messages"), $("#scroll-bottom-btn"));

  // ---------- Utilities ----------
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  let toastTimer;
  function toast(text, isError = false, ms) {
    const t = $("#toast");
    if (!t) return;
    t.textContent = text;
    t.className = "toast" + (isError ? " error" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add("hidden"), ms ?? (isError ? 6000 : 2600));
  }
  function show(el, on = true) { (typeof el === "string" ? $(el) : el).classList.toggle("hidden", !on); }
  function setMsg(el, text, kind) { el.textContent = text; el.className = "msg " + (kind || ""); show(el, !!text); }
  function fmtBytes(b) { if (!b) return ""; const g = b / 1024 ** 3; return g >= 1 ? g.toFixed(1) + " GB" : (b / 1024 ** 2).toFixed(0) + " MB"; }

  marked.setOptions({ gfm: true, breaks: true });
  // v2.3.0: ![caption](ref:ref_1) in a reply shows that grabbed image as an inline tile, not a broken <img>.
  // ---------- 2.4.0: unified markdown, ordered step bubbles (Thought process · N, step-chip, aria-expanded) via LMWChat ----------
  const stripRefMd = (t) => CV.stripRefMd(t);
  function renderMarkdown(text) { return CV.renderMarkdown(text); }
  function paintAssistant(row, m, live = false) { CV.paintAssistant(row, m, live, paintInlineGrabs); }
  const stripThink = (t) => CV.stripThink(t);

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
      window.LMWOutbox?.seen(true);
    } catch (e) {
      if (e.name === "AbortError") throw e;
      window.LMWOutbox?.seen(false);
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
        maxContext: m.max_context_length || null, sizeBytes: m.size_bytes || 0, arch: m.architecture || "", paramsString: m.params_string || "",
        loadConfig: m.loaded_instances?.[0]?.config || null,
        reasoning: m.capabilities?.reasoning || null,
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
        key: m.id, name: m.id, type: m.type, loaded: m.state === "loaded", instances: m.state === "loaded" ? [m.id] : [], arch: m.arch || "", maxContext: m.max_context_length || null,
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

  async function streamChat(messages, model, signal, onDelta, effort = null, opts = {}) {
    let body = { model, messages, stream: true, stream_options: { include_usage: true }, temperature: opts.temperature ?? Number(state.settings.temperature ?? 0.7) };
    if (opts.tools?.length) { body.tools = opts.tools; body.tool_choice = "auto"; }
    const calls = opts.calls || [];
    // An older helper proxy turns an LM Studio 400 into a 200 stream whose first event is the error. If that error says
    // reasoning_effort was refused, send the same request once more without the field.
    let effortDropped = false, visionDropped = false;
    const effortRefused = (m) => !effortDropped && "reasoning_effort" in body && /reasoning_effort/i.test(String(m || ""));
    const dropEffort = () => { effortDropped = true; const b = { ...body }; delete b.reasoning_effort; return b; };
    for (;;) {
    const res = window.LMWModels ? await window.LMWModels.chatFetch(body, signal, effortDropped ? null : effort) : await rigFetch("/v1/chat/completions", { method: "POST", body: JSON.stringify(body), signal });
    if (!res.ok) {
      const em = await readError(res);
      if (window.LMWRecover?.isPeg(em)) throw window.LMWRecover.pegError(em);
      if (effortRefused(em) && res.status >= 400 && res.status < 500) { body = dropEffort(); continue; }
      const C = window.LMWContext;
      if (!visionDropped && res.status >= 400 && res.status < 500 && C?.hasImageUrls?.(body.messages) && C?.isVisionRejectError?.(em)) {
        visionDropped = true;
        body = { ...body, messages: C.stripImageUrls(body.messages) };
        toast("Model doesn't support vision — sent reference images as text context.");
        continue;
      }
      throw new RigError(`The model returned an error: ${em}`, "http");
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "", usage = null, finish = null, sawOutput = false, retryNoEffort = false;
    const out = () => (finish ? { ...(usage || {}), finish_reason: finish } : usage);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) { if (retryNoEffort) break; return out(); }
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") continue;
        if (data[0] !== "{" && window.LMWRecover?.isPeg(data)) throw window.LMWRecover.pegError(data);
        try {
          const j = JSON.parse(data);
          const inBand = j.error || (Number(j.code) >= 400 && j.message ? j : null);
          if (inBand) {
            const raw = JSON.stringify(inBand);
            if (window.LMWRecover?.isPeg(raw)) throw window.LMWRecover.pegError(raw);
            if (!sawOutput && effortRefused(inBand.message || raw)) { retryNoEffort = true; break; }
            throw new RigError(inBand.message || String(inBand), "http");
          }
          if (j.usage) usage = j.usage;
          if (j.choices?.[0]?.finish_reason) finish = j.choices[0].finish_reason;
          const d = j.choices?.[0]?.delta || {};
          for (const tc of d.tool_calls || []) {
            const k = tc.index ?? calls.length;
            calls[k] ||= { id: tc.id || "call_" + Math.random().toString(36).slice(2, 10), type: "function", function: { name: "", arguments: "" } };
            if (tc.id) calls[k].id = tc.id;
            if (tc.function?.name) calls[k].function.name += tc.function.name;
            if (tc.function?.arguments) calls[k].function.arguments += tc.function.arguments;
          }
          if (d.content || d.reasoning_content || d.reasoning || d.tool_calls?.length) sawOutput = true;
          onDelta({ content: d.content || "", reasoning: d.reasoning_content || d.reasoning || "" });
        } catch (e) { if (e instanceof RigError || e.peg) throw e; }
      }
      if (retryNoEffort) break;
    }
    if (retryNoEffort) { try { await reader.cancel(); } catch {} body = dropEffort(); continue; }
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
    const cols = "id,title,model,mode,agent_settings,created_at,updated_at,run_status,unseen";
    let { data, error } = await sb.from("conversations").select(cols + ",effort").order("updated_at", { ascending: false });
    if (error && /effort/i.test(error.message || "")) ({ data, error } = await sb.from("conversations").select(cols).order("updated_at", { ascending: false }));
    dbErr(error);
    state.conversations = data || [];
  }
  // 2.4.0: recent-first pagination (24 messages/page, same-timestamp-safe cursor via LMWChat.fetchRecentPage).
  const MSG_PAGE = 24;
  const olderLeft = new Map();   // conversation id -> older visible messages not loaded yet (count)
  const olderCursor = new Map(); // conversation id -> created_at of the oldest loaded row
  async function loadRecentMessages(id, before = null, want = MSG_PAGE) {
    const seenIds = before ? state.messages.map((m) => m.id).filter(Boolean) : [];
    const page = await CV.fetchRecentPage(sb, {
      table: "messages",
      convId: id,
      columns: "*",
      want,
      before,
      seenIds,
      filterVisible: (r) => !r.archived,
    });
    const arch = state.archived.get(id) || [];
    for (const r of page.all) if (r.archived && !arch.some((x) => x.id === r.id)) arch.push(r);
    state.archived.set(id, arch);
    return { rows: page.rows, left: page.left, oldest: page.oldest };
  }
  async function loadOlderArchived(id) {
    try {
      const { data } = await sb.from("messages").select("*").eq("conversation_id", id).eq("archived", true).order("created_at");
      if (state.currentId !== id || !data) return;
      const arch = state.archived.get(id) || [];
      for (const r of data) if (!arch.some((x) => x.id === r.id)) arch.push(r);
      state.archived.set(id, arch);
      window.LMWActions?.refreshPane?.(state.pane);
    } catch {}
  }
  // Before a reply is generated in this tab from the history, make sure the whole history is loaded.
  async function ensureAllMessages(id) {
    const had = olderLeft.get(id);
    await ensureAllMessagesInner(id);
    if (had && state.mode === 'agent' && state.currentId === id) window.Agent?.prependHistory?.(null, null, state.messages);
  }
  async function ensureAllMessagesInner(id) {
    if (!id || !olderLeft.get(id)) return;
    try {
      const all = await loadMessages(id);
      const have = new Set(state.messages.map((m) => m.id).filter(Boolean));
      const missing = all.filter((m) => !have.has(m.id));
      const byId = new Map(state.messages.filter((m) => m.id).map((m) => [m.id, m]));
      const merged = all.map((m) => byId.get(m.id) || m);
      for (const m of state.messages) if (!m.id && !merged.includes(m)) merged.push(m);
      const target = runs.get(id)?.messages;
      if (state.currentId === id) state.messages.splice(0, state.messages.length, ...merged);
      else if (target) target.splice(0, target.length, ...merged);
      olderLeft.set(id, 0);
      const pane = state.currentId === id ? state.pane : null;
      if (pane && state.mode !== "agent") {
        const box = $("#messages"), h0 = box.scrollHeight, t0 = box.scrollTop;
        const bar = pane.querySelector(":scope > .older-bar");
        const first = bar ? bar.nextSibling : pane.firstChild;
        for (const m of missing) if (m.role !== "system") pane.insertBefore(messageRow(m), first);
        const prev = box.style.scrollBehavior; box.style.scrollBehavior = "auto";
        box.scrollTop = t0 + (box.scrollHeight - h0);
        box.style.scrollBehavior = prev;
        window.LMWActions?.refreshPane(pane);
      }
      paintOlderBar();
    } catch (e) { console.warn("Couldn't load older messages:", e.message); }
  }
  function paintOlderBar() {
    const pane = state.pane; if (!pane) return;
    const left = (state.mode === "chat" || state.mode === "agent") ? (olderLeft.get(state.currentId) || 0) : 0;
    CV.renderOlderBar(pane, left, "Load older messages", () => loadOlderChunk());
  }
  let olderBusy = false;
  async function loadOlderChunk() {
    const id = state.currentId;
    if (!id || olderBusy || !olderLeft.get(id)) return;
    olderBusy = true;
    const btn = state.pane?.querySelector(".older-btn");
    if (btn) { btn.disabled = true; btn.textContent = "Loading older messages…"; }
    try {
      const page = await loadRecentMessages(id, olderCursor.get(id) || null);
      if (state.currentId !== id) return;
      olderLeft.set(id, page.left);
      if (page.oldest) olderCursor.set(id, page.oldest);
      const have = new Set(state.messages.map((m) => m.id).filter(Boolean));
      const add = page.rows.filter((m) => !have.has(m.id));
      state.messages.splice(0, 0, ...add);
      const pane = state.pane;
      const snap0 = captureScroll();
      const barEl = pane.querySelector(":scope > .older-bar");
      const anchor = barEl ? barEl.nextSibling : pane.firstChild;
      if (state.mode === "agent") window.Agent?.prependHistory?.(pane, state.messages, add);
      else for (const m of add) if (m.role !== "system") pane.insertBefore(messageRow(m), anchor);
      window.LMWOutbox?.decorate(pane, id);
      window.LMWActions?.refreshPane(pane);
      paintOlderBar();
      restoreScroll(snap0);
    } catch (e) { toast(e.message || String(e), true); }
    finally { olderBusy = false; paintOlderBar(); }
  }
  CV.scroller.onNearTop(() => {
    if (olderLeft.get(state.currentId) && (state.mode === "chat" || state.mode === "agent")) loadOlderChunk();
  });

  // 2.4.0: deterministic scroll anchor via LMWChat.scroller (no looping timers, no random jumps).
  function captureScroll(excludeEl) { return CV.scroller.captureScroll(excludeEl); }
  function restoreScroll(snap, again = true) { return CV.scroller.restoreScroll(snap, again); }

  async function loadMessages(id) {
    const { data, error } = await sb.from("messages").select("*").eq("conversation_id", id).order("created_at");
    dbErr(error);
    const rows = data || [];
    state.archived.set(id, rows.filter((r) => r.archived));
    return rows.filter((r) => !r.archived);
  }
  async function createConversation(title, model, mode = state.mode) {
    const { data, error } = await sb.from("conversations").insert({ title, model, mode, user_id: state.user.id }).select().single();
    dbErr(error);
    state.conversations.unshift(data);
    window.LMWModels?.adoptPending(data);
    window.LMWLong?.adoptPending(data);
    return data;
  }
  async function insertMessage(conversation_id, role, content, model, extra = {}) {
    const { data, error } = await sb.from("messages").insert({ conversation_id, role, content, model, user_id: state.user.id, ...extra }).select("id,created_at").single();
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
  // If someone who signed up with email later uses Google with the same verified
  // email, Supabase links both identities to one account automatically.
  function authErrorMessage(err) {
    const raw = (err && (err.message || err.error_description || err.error_code || err.error)) || String(err || "");
    const s = String(raw).replace(/\+/g, " ").trim();
    if (/provider is not enabled|unsupported provider|provider.*not (?:enabled|configured)|google.*not (?:enabled|configured)|validation failed.*provider|unsupported name/i.test(s))
      return "Google sign-in isn't enabled yet. The site owner still needs to add a Google login client in Supabase.";
    if (/access_denied|user denied|cancelled|canceled/i.test(s))
      return "Google sign-in was cancelled.";
    if (/already registered|email.*already|identity.*exist|manual linking|multiple.*identit/i.test(s))
      return "An account with this email already exists. Sign in with email and password. If that email is verified, signing in with Google later will link them automatically.";
    if (/network|failed to fetch|load failed|timeout/i.test(s))
      return "Couldn't reach the sign-in service. Check your connection and try again.";
    return s || "Google sign-in didn't work. Try again, or use email and password.";
  }
  function cleanAuthUrl() {
    try {
      const url = new URL(location.href);
      let dirty = false;
      for (const p of ["code", "state", "error", "error_code", "error_description", "error_link"]) {
        if (url.searchParams.has(p)) { url.searchParams.delete(p); dirty = true; }
      }
      if (url.hash) {
        const h = url.hash === "#" ? "" : url.hash.replace(/^#/, "");
        const params = new URLSearchParams(h);
        const keys = ["access_token", "refresh_token", "error", "error_description", "error_code", "provider_token", "provider_refresh_token", "token_type", "expires_in", "expires_at", "type"];
        if (!h || [...params.keys()].some((k) => keys.includes(k))) {
          url.hash = "";
          dirty = true;
        }
      }
      if (dirty) history.replaceState(history.state || null, "", url.pathname + url.search + (url.hash || ""));
    } catch { /* ignore */ }
  }
  function showPendingAuthError() {
    const msg = authRedirect.error_description || authRedirect.error_code || authRedirect.error;
    if (!msg) return;
    authRedirect.error = authRedirect.error_code = authRedirect.error_description = null;
    setMsg($("#auth-msg"), authErrorMessage(msg), "error");
  }
  function setAuthMode(mode) {
    state.authMode = mode;
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.mode === mode));
    $("#auth-submit").textContent = mode === "signup" ? "Create account" : "Sign in";
    $("#auth-password").autocomplete = mode === "signup" ? "new-password" : "current-password";
    show("#forgot-btn", mode === "signin");
    setMsg($("#auth-msg"), "");
  }
  document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => setAuthMode(t.dataset.mode)));
  $("#google-signin").addEventListener("click", async () => {
    const btn = $("#google-signin");
    btn.disabled = true;
    setMsg($("#auth-msg"), "");
    try {
      // While Google isn't enabled in Supabase, its authorize page is a bare JSON error ("provider is not enabled") that
      // strands you off the site. Ask Supabase first and explain it here instead.
      const enabled = await fetch(cfg.SUPABASE_URL + "/auth/v1/settings", { headers: { apikey: cfg.SUPABASE_PUBLISHABLE_KEY }, signal: AbortSignal.timeout?.(6000) })
        .then((r) => (r.ok ? r.json() : null)).then((j) => (j && j.external ? j.external.google !== false : true)).catch(() => true);
      if (!enabled) throw new Error("provider is not enabled");
      const { error } = await sb.auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo: SITE_URL },
      });
      if (error) throw error;
      // The browser should now navigate to Supabase / Google. If it doesn't, re-enable the button.
    } catch (err) {
      setMsg($("#auth-msg"), authErrorMessage(err), "error");
      btn.disabled = false;
    }
  });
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
  // Sidebar dot for a conversation: a run in this tab first, else the flags the rig helper saved
  // (so a reply that finished while the page was closed, or on another device, still shows blue/amber).
  function convDot(id) {
    const r = runs.get(id);
    const d = runDot(r);
    if (d || isActive(r)) return d;
    const c = state.conversations.find((x) => x.id === id);
    if (!c) return null;
    if (r && r.status && !r.remote) return null;
    if (c.run_status === "running" || c.run_status === "waiting") return RUN_DOT[c.run_status];
    if (c.unseen) return c.run_status === "error" ? RUN_DOT.error : RUN_DOT.done;
    return null;
  }
  function setRunStatus(r, status) {
    if (status === "running" && r.prog?.ended) r.prog = null; // a new run on a reused run object starts a fresh timeline
    r.status = status;
    // Blue "new result" only if it finished out of sight (another chat, or the browser tab hidden); errors always flag red.
    if (status === "error") r.unseen = true;
    if (status === "done") r.unseen = document.hidden || !isShown(r.pane);
    if (r.id) runs.set(r.id, r);
    if (r.remote && r.id && !isActive(r) && r.runId) {
      // This tab saw the end itself: the poller must not treat it as "finished while away".
      rig.watched.add(r.runId);
      const s = rig.known.get(r.id); if (s && s.id === r.runId) s.status = status === "error" ? "error" : status;
    }
    if (status === "waiting") {
      const p = initProg(r);
      if (p.source !== "helper") { p.stage = "waiting"; p.text = "Waiting for your approval"; const lt = p.lastTool; pushPhase(r, { kind: "approval", label: "Waiting for your approval", detail: lt ? [lt.label, lt.detail].filter(Boolean).join(" · ") : (p.toolLabel || ""), callId: lt?.callId || null }); }
    }
    else if (status === "running") {
      const p = initProg(r);
      if (p.source !== "helper" && p.stage === "waiting") { p.stage = "working"; p.text = ""; if (curPhase(p)?.k === "approval" && p.lastTool) pushPhase(r, p.lastTool); }
    }
    else if (status === "error") { const p = initProg(r); if (p.stage !== "error") { p.stage = "error"; p.text = p.message || p.text || "Something went wrong"; } }
    if (status === "done" || status === "stopped" || status === "error") finalizeRun(r, status);
    if (r.remote && r.id) {
      // The helper already saved run_status/unseen; mirror it locally and clear "unseen" if the user is watching.
      const c = state.conversations.find((x) => x.id === r.id);
      if (c) {
        c.run_status = status === "stopped" ? null : status;
        if (status === "done" || status === "error") { c.unseen = true; if (!r.unseen) markSeen(r.id); }
      }
    }
    updateRunIndicators();
  }
  function registerRun(r) { if (r.id) runs.set(r.id, r); updateRunIndicators(); }
  function updateRunIndicators() {
    // Patch sidebar dots in place (doesn't disturb a rename in progress).
    document.querySelectorAll("#conv-list .conv[data-id]").forEach((el) => {
      const d = convDot(el.dataset.id);
      let dot = el.querySelector(".run-dot");
      if (!d) { dot?.remove(); return; }
      if (!dot) { dot = document.createElement("span"); (el.querySelector(".title") || el.querySelector("input"))?.before(dot); }
      dot.className = "run-dot " + d[0];
      const r = runs.get(el.dataset.id);
      const tip = (r && isActive(r) && r.prog?.text) ? r.prog.text : d[1];
      dot.title = tip;
      dot.setAttribute("aria-label", tip);
      if (r?.prog?.stage) dot.dataset.stage = r.prog.stage;
    });
    // Mode menu: activity in other modes (button) and per mode (menu rows).
    paintModeActivity();
    // Browser tab title: count of running items.
    const act = allDots().filter((x) => x.active);
    const waitN = act.filter((x) => x.d === RUN_DOT.waiting).length;
    document.title = (act.length ? `(${act.length}${waitN ? " ⚠" : ""}) ` : "") + BASE_TITLE;
    updateSend();
    renderBar();
  }
  function allDots() {
    const out = [], seen = new Set();
    for (const c of state.conversations) {
      seen.add(c.id);
      const d = convDot(c.id);
      if (d) out.push({ mode: convMode(c), d, active: d === RUN_DOT.running || d === RUN_DOT.waiting });
    }
    for (const r of runs.values()) if (!seen.has(r.id)) { const d = runDot(r); if (d) out.push({ mode: r.kind === "agent" ? "agent" : r.kind === "music" ? "music" : r.kind === "video" ? "video" : r.kind === "comfy" ? "comfy" : "chat", d, active: isActive(r) }); }
    return out;
  }
  const BASE_TITLE = document.title;
  function stopAllRuns() {
    // Signing out: in-tab runs stop; rig-side runs keep going on the rig (this tab just detaches).
    for (const r of runs.values()) if (isActive(r)) try { r.remote ? r.sub?.close() : r.stop?.(); } catch {}
    else try { r.sub?.close(); } catch {}
    runs.clear(); clearTimeout(rig.pollTimer); stopWatch(); rig.known.clear(); rig.lastTok = "";
    updateRunIndicators();
  }
  // Only runs inside this tab die with it; rig-side runs keep going, so no "leave site?" prompt for those.
  window.addEventListener("beforeunload", (e) => { if ([...runs.values()].some((r) => isActive(r) && !r.remote)) { e.preventDefault(); e.returnValue = ""; } });

  // ---------- Run progress bar (chat + agent, rig-side and in-tab) ----------
  // One persistent bar above the composer. It always shows the current chat's state: Ready, the live step of a run
  // (Queued → Loading model → Processing prompt → Thinking → Writing → tool calls → Reviewing …), or the last result.
  // Steps are real events only: "phase" events from the rig helper (replayed after a reload, so they work with the tab closed)
  // and the same phases derived from this tab's own events for in-tab runs. It never shows the model's reasoning text.
  const fmtElapsed = (ms) => { const sec = Math.max(0, Math.round((ms || 0) / 1000)); return sec < 60 ? sec + "s" : Math.floor(sec / 60) + "m " + String(sec % 60).padStart(2, "0") + "s"; };
  const fmtDur = (ms) => { ms = Math.max(0, ms || 0); if (ms < 100) return "<0.1s"; if (ms < 10000) return (ms / 1000).toFixed(1) + "s"; return fmtElapsed(ms); };
  const estTok = (t) => Math.max(0, Math.round(String(t || "").length / 4));
  const PHASES = () => window.LMWPhases || { FINAL_KINDS: ["done", "stopped", "error"], groupOf: () => null, toolPhase: (n) => ({ kind: "tool", label: "Calling tool " + n, detail: "" }) };
  const FINAL_KINDS = ["done", "stopped", "error"];
  const lastRuns = new Map(); // conversation id -> how its last run ended (kept while the page is open)
  function toolProgressLabel(name, args = {}) {
    const a = args && typeof args === "object" ? args : {};
    if (name === "run_command") return "Running terminal: " + String(a.command || "").replace(/\s+/g, " ").slice(0, 80);
    if (name === "read_file" || name === "read") return "Reading " + (a.path || "a file");
    if (name === "write_file") return "Writing " + (a.path || "a file");
    if (name === "edit_file") return "Editing " + (a.path || "a file");
    if (name === "list_files" || name === "list_dir") return "Listing " + (a.path || "files");
    if (name === "search_files" || name === "grep" || name === "search") return "Searching" + (a.pattern ? " /" + a.pattern + "/" : "");
    if (name && name.startsWith("browser_")) return "Browsing" + (a.url ? ": " + a.url : "");
    if (name && name.startsWith("mcp__")) {
      const parts = name.slice(5).split("__");
      const srv = parts[0] || "mcp", tool = parts.slice(1).join("__") || name;
      return srv.charAt(0).toUpperCase() + srv.slice(1) + " › " + tool;
    }
    return name ? "Running " + name : "Working…";
  }
  function initProg(run) {
    if (!run) return null;
    if (!run.prog) run.prog = { stage: "thinking", source: null, startedAt: Date.now(), contentChars: 0, reasoningChars: 0, tokens: 0, reasoningTokens: 0, tps: 0, firstContentAt: 0, toolsDone: 0, step: 0, maxSteps: 0, toolLabel: "", reviewText: "", text: "Thinking…", message: "", tl: [], phaseSeen: false, ended: false, usageOut: 0, lastTool: null };
    return run.prog;
  }
  function deriveProgressText(run) {
    const p = run.prog; if (!p) return "";
    const elapsed = fmtElapsed(Date.now() - p.startedAt);
    if (p.stage === "waiting" || run.status === "waiting") return "Waiting for your approval";
    if (p.stage === "error" || run.status === "error") return p.message || p.text || "Something went wrong";
    if (p.stage === "thinking") {
      const eff = run.effortReq?.label ? ` (${run.effortReq.label})` : "";
      return p.reasoningTokens ? `Thinking${eff}… ${elapsed} · ${p.reasoningTokens} reasoning token${p.reasoningTokens === 1 ? "" : "s"}` : `Thinking${eff}… ${elapsed}`;
    }
    if (p.stage === "reviewing") return p.reviewText || "Reviewing…";
    if (p.stage === "compacting") return p.reviewText || "Compacting earlier messages…";
    const step = run.kind === "agent" && p.step ? `Step ${p.step}/${p.maxSteps || "?"} · ` : "";
    if (p.toolLabel) return step + p.toolLabel;
    const tok = p.tokens || 0;
    let t = (step || "") + "Writing…";
    if (tok) t += ` ${tok} token${tok === 1 ? "" : "s"}`;
    if (p.tps) t += ` · ${p.tps} tok/s`;
    return t;
  }

  // -- timeline model: p.tl = [{ k, label, detail, callId, pct, tokens, rt, tok, tps, attempt, of, t0, t1 }] --
  function pushPhase(run, ph, t = Date.now()) {
    const p = initProg(run);
    if (!p || !ph || !ph.kind) return;
    const isFinal = FINAL_KINDS.includes(ph.kind);
    if (p.ended && !isFinal) return;
    if (isFinal && p.ended) return;
    const tl = p.tl, cur = tl[tl.length - 1];
    const callId = ph.callId || null;
    const label = ph.label || ph.kind;
    if (cur && !cur.t1 && cur.k === ph.kind && cur.label === label && (cur.callId || null) === callId && !isFinal) {
      if (ph.detail != null) cur.detail = ph.detail;
      for (const k of ["pct", "tokens", "attempt", "of"]) if (ph[k] != null) cur[k] = ph[k];
      cur.t0 = Math.min(cur.t0, t);
      return;
    }
    if (cur && !cur.t1) { cur.t0 = Math.min(cur.t0, t); cur.t1 = Math.max(t, cur.t0); }
    const e = { k: ph.kind, label, detail: ph.detail || "", callId, pct: ph.pct ?? null, tokens: ph.tokens ?? null, attempt: ph.attempt || 0, of: ph.of || 0, tool: ph.tool || "", t0: t, t1: isFinal ? t : 0, rt: 0, tok: 0, tps: 0 };
    tl.push(e);
    if (tl.length > 300) tl.splice(1, tl.length - 300);
    if (["tool", "command", "edit", "mcp", "history", "memory"].includes(ph.kind)) p.lastTool = { kind: ph.kind, label, detail: e.detail, callId, tool: e.tool };
    if (isFinal) { p.ended = true; p.endStatus = ph.kind; p.endAt = t; if (ph.ms != null) p.endMs = ph.ms; }
  }
  const curPhase = (p) => p?.tl?.[p.tl.length - 1] || null;
  // Keep the live entry's counters in step with the run's counters (reasoning tokens only: never the text).
  function syncCounters(run) {
    const p = run.prog, e = curPhase(p);
    if (!e || e.t1) return;
    if (p.source !== "helper") {
      p.tokens = Math.round(p.contentChars / 4); p.reasoningTokens = Math.round(p.reasoningChars / 4);
      const dt = p.firstContentAt ? (Date.now() - p.firstContentAt) / 1000 : 0;
      p.tps = p.tokens && dt > 0.4 ? Math.max(1, Math.round(p.tokens / dt)) : 0;
    }
    if (e.k === "thinking") e.rt = Math.max(e.rt, p.reasoningTokens || 0);
    if (e.k === "writing") { e.tok = Math.max(e.tok, p.tokens || 0); e.tps = p.tps || e.tps; }
  }
  // Older helpers (before 1.2.5) only send "stage" events: derive the same steps from them.
  function fallbackPhase(run, d, t) {
    const p = run.prog;
    if (d.stage === "thinking") pushPhase(run, { kind: p.toolsDone ? "reviewing" : "thinking", label: p.toolsDone ? "Reviewing" : "Thinking" }, t);
    else if (d.stage === "reviewing") pushPhase(run, { kind: "reviewing", label: String(d.text || "Reviewing").replace(/…$/, "") }, t);
    else if (d.stage === "compacting") pushPhase(run, { kind: "compacting", label: "Compacting context", detail: String(d.text || "").replace(/…$/, "") }, t);
    else if (d.stage === "waiting") pushPhase(run, { kind: "approval", label: "Waiting for your approval", detail: d.toolLabel || "" }, t);
    else if (d.stage === "working") {
      if (d.toolLabel) pushPhase(run, { kind: "tool", label: d.toolLabel }, t);
      else pushPhase(run, { kind: "writing", label: "Writing" }, t);
    }
  }
  // In-tab runs: the model call is going out.
  function notePrompt(run, msgs, model) {
    const p = initProg(run);
    if (!p || p.source === "helper" || p.retrying) return;
    const tok = Math.round(JSON.stringify(msgs || []).length / 4);
    const m = state.models.find((x) => x.key === (model || run.model));
    if (m && m.loaded === false && !p.loadedOnce) pushPhase(run, { kind: "loading", label: "Loading model", detail: m.name || m.key });
    else pushPhase(run, { kind: "prompt", label: "Processing prompt", detail: `~${tok.toLocaleString("en-US")} tokens`, tokens: tok });
    renderBar();
  }
  function finalizeRun(run, status) {
    const p = initProg(run);
    if (!p || p.summarized) return;
    p.summarized = true;
    syncCounters(run);
    const t = Date.now();
    if (!p.ended) pushPhase(run, { kind: status, label: status === "done" ? "Done" : status === "stopped" ? "Stopped" : "Error", detail: status === "error" ? (p.message || "") : "", ms: t - p.startedAt }, t);
    const act = p.tl.filter((e) => e.k === "thinking" || e.k === "writing").reduce((a, e) => a + Math.max(0, (e.t1 || t) - e.t0), 0);
    p.out = p.usageOut || p.tl.reduce((a, e) => a + (e.tok || 0) + (e.rt || 0), 0);
    p.avgTps = p.out && act > 500 ? Math.round(p.out / (act / 1000)) : 0;
    if (run.id && !run.fake) lastRuns.set(run.id, { status, ms: p.endMs ?? (p.endAt ? p.endAt - p.startedAt : t - p.startedAt), out: p.out, tps: p.avgTps, model: run.model, message: p.message || "", tl: p.tl.slice(), startedAt: p.startedAt, at: t });
  }
  function hideStage(run) {
    if (run && state.sideRun === run) { state.sideRun = null; }
    renderBar();
  }
  function paintStage() { renderBar(); }
  function setProgress(run, stage, extra = {}) {
    if (!run) return;
    const p = initProg(run);
    if (run.fake) state.sideRun = run;
    if (stage) p.stage = stage;
    const { text, ...rest } = extra;
    Object.assign(p, rest);
    if (p.source !== "helper") {
      if (stage === "compacting") pushPhase(run, { kind: "compacting", label: "Compacting context", detail: String(text || extra.reviewText || "").replace(/…$/, "") });
      else if (stage === "reviewing" && extra.reviewText && !/^Reviewing results/.test(extra.reviewText)) pushPhase(run, { kind: "reviewing", label: extra.reviewText.replace(/…$/, "") });
    }
    if (p.source !== "helper" || !text) p.text = text || deriveProgressText(run);
    else p.text = text;
    renderBar();
    updateRunIndicators();
  }
  function noteRunEvent(run, ev) {
    if (!run || !ev) return;
    const p = initProg(run);
    const d = ev.data || {}, t = ev.t || Date.now();
    if (ev.type === "phase") {
      p.source = "helper"; p.phaseSeen = true;
      pushPhase(run, d, t);
      syncCounters(run);
      renderBar();
      return;
    }
    if (ev.type === "stage") {
      p.source = "helper";
      p.stage = d.stage || p.stage;
      p.text = d.text || p.text;
      if (d.tokens != null) p.tokens = d.tokens;
      if (d.reasoningTokens != null) p.reasoningTokens = d.reasoningTokens;
      if (d.tps != null) p.tps = d.tps;
      if (d.step) p.step = d.step;
      if (d.maxSteps) p.maxSteps = d.maxSteps;
      if (d.toolLabel != null) p.toolLabel = d.toolLabel;
      if (d.stage === "reviewing" && d.text) p.reviewText = d.text;
      if (d.stage === "error" && d.text) p.message = d.text;
      if (!p.phaseSeen) fallbackPhase(run, d, t);
      syncCounters(run);
      renderBar();
      updateRunIndicators();
      return;
    }
    if (ev.type === "init") {
      if (d.startedAt) p.startedAt = d.startedAt;
      if (d.stage) { p.stage = d.stage; if (!p.source) p.source = "hint"; }
      renderBar();
      return;
    }
    if (ev.type === "usage") { p.usageOut += Number(d.usage?.completion_tokens) || 0; return; }
    if (ev.type === "delta" || ev.type === "adelta") {
      if (d.reasoning) { p.reasoningChars += d.reasoning.length; p.reasoningTokens = Math.round(p.reasoningChars / 4); }
      if (d.content) { p.contentChars += d.content.length; p.tokens = Math.round(p.contentChars / 4); if (!p.firstContentAt) p.firstContentAt = Date.now(); }
      if (p.source === "helper") return;
      const cur = curPhase(p)?.k;
      if (d.content || d.reasoning) p.retrying = false;
      if (d.content) pushPhase(run, { kind: "writing", label: "Writing" }, t);
      else if (d.reasoning && cur !== "writing") pushPhase(run, { kind: "thinking", label: "Thinking" }, t);
      syncCounters(run);
      if (d.content || d.pending?.length) setProgress(run, "working", { toolLabel: "" });
      else if (d.reasoning) setProgress(run, p.toolsDone ? "reviewing" : "thinking");
      return;
    }
    if (ev.type === "step") {
      p.step = d.n || p.step + 1;
      p.maxSteps = d.maxSteps || p.maxSteps;
      p.contentChars = 0; p.reasoningChars = 0; p.tokens = 0; p.tps = 0; p.firstContentAt = 0; p.toolLabel = ""; p.reasoningTokens = 0;
      if (p.source === "helper") return;
      if (p.toolsDone) pushPhase(run, { kind: "reviewing", label: `Reviewing ${p.toolsDone} tool result${p.toolsDone === 1 ? "" : "s"}`, detail: `step ${p.step}` }, t);
      setProgress(run, p.toolsDone ? "reviewing" : "thinking", p.toolsDone ? { reviewText: `Reviewing results of ${p.toolsDone} tool call${p.toolsDone === 1 ? "" : "s"}…` } : {});
      return;
    }
    if (ev.type === "tool" || (ev.type === "tstatus" && (d.status === "running" || d.status === "checking"))) {
      const name = d.name || d.call?.function?.name || "";
      const args = d.args || (typeof d.call?.function?.arguments === "string" ? (() => { try { return JSON.parse(d.call.function.arguments); } catch { return {}; } })() : d.call?.function?.arguments) || {};
      if (p.source === "helper") return;
      if (ev.type === "tool") { const ph = PHASES().toolPhase(name, args); pushPhase(run, { ...ph, callId: d.call?.id || null, tool: name }, t); }
      setProgress(run, "working", { toolLabel: toolProgressLabel(name, args) });
      return;
    }
    if (ev.type === "tmsg") {
      p.toolsDone++; p.toolLabel = "";
      if (p.source === "helper") return;
      setProgress(run, "reviewing", { reviewText: `Reviewing results of ${p.toolsDone} tool call${p.toolsDone === 1 ? "" : "s"}…` });
      return;
    }
    if (ev.type === "approval") {
      if (p.source === "helper") return;
      setProgress(run, "waiting");
      return;
    }
    if (ev.type === "approval_done") {
      if (p.source === "helper") return;
      setProgress(run, "working");
      return;
    }
    if (ev.type === "retry") {
      if (p.source === "helper") return;
      const n = (d.attempt || 0) + 1;
      pushPhase(run, { kind: "retry", label: "Retrying", attempt: n, of: 3, detail: d.text || "" }, t);
      if (d.textMode) pushPhase(run, { kind: "texttools", label: "Switched to text tools", detail: "LM Studio couldn't read native tool calls" }, t);
      p.contentChars = 0; p.reasoningChars = 0; p.tokens = 0; p.reasoningTokens = 0; p.firstContentAt = 0; p.retrying = true;
      renderBar();
      return;
    }
    if (ev.type === "error") {
      p.message = d.message || "Error";
      setProgress(run, "error", { message: d.message || "Error", text: d.message || "Error" });
      return;
    }
    if (ev.type === "reconnect") {
      const cur = curPhase(p);
      if (cur && !cur.t1 && cur.k !== "reconnecting") p.beforeReconnect = { kind: cur.k, label: cur.label, detail: cur.detail, callId: cur.callId, tool: cur.tool };
      pushPhase(run, { kind: "reconnecting", label: "Reconnecting", detail: "lost the connection to the rig; trying again" });
      run.reconnecting = true;
      renderBar();
      updateRunIndicators();
      return;
    }
    if (ev.type === "reconnected") {
      run.reconnecting = false;
      const cur = curPhase(p);
      if (cur && cur.k === "reconnecting" && !cur.t1 && p.beforeReconnect) pushPhase(run, p.beforeReconnect);
      renderBar();
      return;
    }
    if (ev.type === "end" || ev.type === "gone") {
      run.reconnecting = false;
      if (d.status === "error" || ev.type === "gone") setProgress(run, "error", { message: ev.type === "gone" ? "The rig no longer has this run." : (p.message || "Something went wrong") });
      renderBar();
    }
  }

  // -- the bar --
  const barUi = { open: null, built: false, tlSig: "" };
  const esc2 = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  const modelLabel = (key) => state.models.find((m) => m.key === key)?.name || key || "";
  // The text parts of one timeline entry: { label, meta } (meta carries the counters: tokens, tok/s, percent, attempt).
  function entryParts(e, now) {
    const live = !e.t1, dur = fmtDur((e.t1 || now) - e.t0);
    const num = (n) => Number(n).toLocaleString("en-US");
    const bits = [];
    let label = e.label;
    if (e.k === "retry") label = `Retrying${e.attempt ? ` (attempt ${e.attempt}/${e.of || 3})` : ""}`;
    if (e.k === "loading") { if (e.detail) bits.push(e.detail); if (e.pct != null) bits.push(e.pct + "%"); }
    else if (e.k === "prompt") { if (e.detail) bits.push(e.detail); if (e.pct != null) bits.push(e.pct + "%"); }
    else if (e.k === "thinking") { if (e.rt) bits.push(`${num(e.rt)} reasoning token${e.rt === 1 ? "" : "s"}`); }
    else if (e.k === "writing") { if (e.tok) bits.push(`${num(e.tok)} token${e.tok === 1 ? "" : "s"}`); if (e.tps) bits.push(`${e.tps} tok/s`); }
    else if (e.detail) bits.push(e.detail);
    return { label, meta: bits.join(" · "), dur, live };
  }
  function ensureBar() {
    const el = $("#run-bar");
    if (!el || barUi.built) return el;
    barUi.built = true;
    el.innerHTML = `<div class="rb-card"><div class="rb-row">
        <span class="rb-dot" aria-hidden="true"></span>
        <ol class="rb-pips" aria-hidden="true"><li data-g="think"><i></i><span>Thinking</span></li><li data-g="work"><i></i><span>Working</span></li><li data-g="review"><i></i><span>Reviewing</span></li></ol>
        <div class="rb-cur"><span class="rb-label" role="status" aria-live="polite" aria-atomic="true"></span><span class="rb-meta"></span></div>
        <button class="rb-others hidden" type="button"></button>
        <span class="rb-elapsed" title="Time since the run started"></span>
        <button class="rb-jump hidden btn sm" type="button">Review</button>
        <button class="rb-retry hidden btn sm" type="button">Retry</button>
        <button class="rb-stop hidden btn sm" type="button" aria-label="Stop"><span aria-hidden="true">■</span><span class="rb-stop-t"> Stop</span></button>
        <button class="rb-toggle" type="button" aria-expanded="false" aria-controls="rb-tl" title="Show every step"><span class="rb-toggle-t">Steps</span><b class="rb-n"></b><span class="rb-chev" aria-hidden="true">▾</span></button>
      </div><div class="rb-trail" aria-hidden="true"></div></div>
      <ol id="rb-tl" class="rb-tl hidden" aria-label="Steps so far"></ol>`;
    const q = (s) => el.querySelector(s);
    q(".rb-toggle").onclick = () => { barUi.open = !barUi.open; barUi.tlSig = ""; renderBar(); };
    q(".rb-stop").addEventListener("click", () => { const r = barRun(); if (r && isActive(r)) { try { r.stop?.(); } catch {} } });
    q(".rb-jump").addEventListener("click", () => {
      const r = barRun();
      const b = r?.pane?.querySelector(".tc-ok:not([disabled])");
      const card = b?.closest(".tool-card, .tcard, .card") || b;
      card?.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      b?.focus({ preventScroll: true });
    });
    q(".rb-retry").addEventListener("click", () => {
      const r = barRun();
      const b = (r?.pane || state.pane)?.querySelector(".retry-btn:not([disabled])");
      if (b) b.click(); else toast("Use Retry on the failed message, or send it again.");
    });
    q(".rb-others").addEventListener("click", () => { const o = otherRuns(); const t = o.find((x) => x.waiting) || o[0]; if (t) { const c = state.conversations.find((x) => x.id === t.id); if (c && convMode(c) !== state.mode) setMode(convMode(c)); openConversation(t.id); } });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && barUi.open) { barUi.open = false; renderBar(); } });
    document.addEventListener("pointerdown", (e) => { if (barUi.open && !e.target.closest("#run-bar")) { barUi.open = false; renderBar(); } }, true);
    return el;
  }
  function barRun() {
    const cur = currentRun();
    if (cur?.prog && (isActive(cur) || cur.prog.ended)) return cur;
    if (state.sideRun && state.sideRun.id === state.currentId && state.sideRun.prog) return state.sideRun;
    const r = state.currentId ? runs.get(state.currentId) : null;
    if (r?.prog && (isActive(r) || r.prog.ended)) return r;
    return null;
  }
  function otherRuns() {
    const out = [], seen = new Set();
    for (const c of state.conversations) {
      seen.add(c.id);
      if (c.id === state.currentId) continue;
      const d = convDot(c.id);
      if (d === RUN_DOT.running || d === RUN_DOT.waiting) out.push({ id: c.id, waiting: d === RUN_DOT.waiting });
    }
    for (const r of runs.values()) if (r.id && !seen.has(r.id) && r.id !== state.currentId && isActive(r)) out.push({ id: r.id, waiting: r.status === "waiting" });
    return out;
  }
  function renderBar() {
    const el = ensureBar();
    if (!el || el.closest(".hidden")) return;
    const q = (s) => el.querySelector(s);
    const now = Date.now();
    const run = barRun(), p = run?.prog || null;
    const last = !run && state.currentId ? lastRuns.get(state.currentId) : null;
    let st = "idle", label = "Ready", meta = "", elapsed = "", entries = [], group = "", cur = null, stoppable = false, retryable = false, jump = false;
    const doneGroups = new Set();
    if (run && p) {
      entries = p.tl; cur = curPhase(p);
      syncCounters(run);
      const active = isActive(run) && !p.ended;
      if (p.ended) {
        const status = p.endStatus;
        st = status;
        const ms = p.endMs ?? (p.endAt - p.startedAt);
        const act = p.tl.filter((e) => e.k === "thinking" || e.k === "writing").reduce((a, e) => a + Math.max(0, (e.t1 || now) - e.t0), 0);
        const out = p.usageOut || p.tl.reduce((a, e) => a + (e.tok || 0) + (e.rt || 0), 0);
        const tps = out && act > 500 ? Math.round(out / (act / 1000)) : 0;
        label = status === "done" ? "Done" : status === "stopped" ? "Stopped" : "Error";
        meta = status === "done" ? [`in ${fmtElapsed(ms)}`, out ? `${out.toLocaleString("en-US")} token${out === 1 ? "" : "s"}` : "", tps ? `${tps} tok/s` : ""].filter(Boolean).join(" · ")
          : status === "stopped" ? `after ${fmtElapsed(ms)}` : (p.message || "Something went wrong").slice(0, 140);
        elapsed = fmtElapsed(ms);
        retryable = status === "error";
        if (status === "done") ["think", "work", "review"].forEach((g) => doneGroups.add(g));
      } else if (cur) {
        const parts = entryParts(cur, now);
        st = cur.k === "approval" || run.status === "waiting" ? "waiting" : cur.k === "reconnecting" ? "reconnecting" : "running";
        label = parts.label;
        const pm = [parts.meta, ["loading", "prompt", "thinking", "queued", "compacting", "retry", "history", "memory"].includes(cur.k) ? parts.dur : ""].filter(Boolean).join(" · ");
        meta = (run.kind === "agent" && p.step && !["queued", "reconnecting"].includes(cur.k) ? `step ${p.step}${p.maxSteps ? "/" + p.maxSteps : ""} · ` : "") + pm;
        elapsed = fmtElapsed(now - p.startedAt);
        stoppable = isActive(run) && !!run.stop;
        jump = cur.k === "approval" && isShown(run.pane);
        let g = PHASES().groupOf(cur.k);
        if (cur.k === "reconnecting" && p.beforeReconnect) g = PHASES().groupOf(p.beforeReconnect.kind);
        if (g === "think" && p.toolsDone) g = "review";
        group = g || "";
        if (g === "work") doneGroups.add("think"); else if (g === "review") { doneGroups.add("think"); doneGroups.add("work"); }
      } else {
        st = "running"; label = "Queued"; meta = ""; elapsed = fmtElapsed(now - p.startedAt); stoppable = isActive(run) && !!run.stop; group = "think";
      }
      void active;
    } else if (last) {
      entries = last.tl; st = last.status; label = last.status === "done" ? "Done" : last.status === "stopped" ? "Stopped" : "Error";
      meta = last.status === "done" ? [`in ${fmtElapsed(last.ms)}`, last.out ? `${last.out.toLocaleString("en-US")} token${last.out === 1 ? "" : "s"}` : "", last.tps ? `${last.tps} tok/s` : ""].filter(Boolean).join(" · ")
        : last.status === "stopped" ? `after ${fmtElapsed(last.ms)}` : (last.message || "Something went wrong").slice(0, 140);
      elapsed = fmtElapsed(last.ms);
      retryable = last.status === "error" && !!(state.pane?.querySelector(".retry-btn:not([disabled])"));
      if (last.status === "done") ["think", "work", "review"].forEach((g) => doneGroups.add(g));
    } else {
      const mk = state.model, name = modelLabel(mk);
      meta = name || mk || (state.models.length ? "pick a model to start" : "connect your rig in Settings");
      if (isComfyMode()) meta = window.LMWComfy?.idleMeta?.() || (state.mode === "music" ? "ComfyUI Music" : state.mode === "video" ? "ComfyUI Video" : "ComfyUI");
      if (state.mode === "chat") {
        const la = [...(state.messages || [])].reverse().find((m) => m.role === "assistant" && m.meta?.tokens);
        if (la) meta += ` · last reply ${la.meta.est ? "~" : ""}${Number(la.meta.tokens).toLocaleString("en-US")} tokens${la.meta.tps ? ` · ${la.meta.tps} tok/s` : ""}`;
      }
    }
    // Paint (touch the DOM only when something changed).
    const set = (n, v) => { if (n.textContent !== v) n.textContent = v; };
    const show2 = (n, on) => n.classList.toggle("hidden", !on);
    el.dataset.state = st;
    const comfyBar = isComfyMode();
    if (el._pipMode !== comfyBar) { el._pipMode = comfyBar; const names = comfyBar ? ["Preparing", "Sampling", "Finishing"] : ["Thinking", "Working", "Reviewing"]; el.querySelectorAll(".rb-pips li span").forEach((sp, i) => (sp.textContent = names[i])); }
    set(q(".rb-label"), label);
    set(q(".rb-meta"), meta);
    set(q(".rb-elapsed"), elapsed);
    el.querySelectorAll(".rb-pips li").forEach((li) => { li.classList.toggle("on", li.dataset.g === group); li.classList.toggle("done", doneGroups.has(li.dataset.g)); });
    show2(q(".rb-stop"), stoppable); show2(q(".rb-jump"), jump); show2(q(".rb-retry"), retryable);
    const oth = otherRuns();
    const ob = q(".rb-others");
    show2(ob, oth.length > 0);
    if (oth.length) { const w = oth.filter((o) => o.waiting).length; set(ob, `${oth.length} other${w ? ` · ${w} need${w === 1 ? "s" : ""} you` : " running"}`); ob.classList.toggle("warn", w > 0); ob.title = "Switch to " + (oth.length === 1 ? "it" : "one of them"); }
    const n = entries.length;
    const nEl = q(".rb-n"); set(nEl, n ? String(n) : "");
    const tg = q(".rb-toggle"); tg.setAttribute("aria-expanded", barUi.open ? "true" : "false"); tg.classList.toggle("open", !!barUi.open);
    // Trail (desktop): the last few steps as chips.
    const trail = q(".rb-trail");
    const tsig = entries.map((e) => e.k + (e.t1 ? "1" : "0") + e.label).slice(-7).join("|") + (entries.length ? Math.floor(((entries[entries.length - 1].t1 || now) - entries[entries.length - 1].t0) / 1000) : "");
    if (trail._sig !== tsig) {
      trail._sig = tsig;
      const tail = entries.slice(-6);
      trail.innerHTML = tail.length ? (entries.length > tail.length ? `<span class="rb-more">+${entries.length - tail.length}</span>` : "") + tail.map((e) => { const x = entryParts(e, now); return `<span class="rb-chip k-${e.k}${e.t1 ? "" : " live"}"><i></i>${esc2(x.label.replace(/^Calling tool /, ""))}${FINAL_KINDS.includes(e.k) ? "" : `<small>${esc2(x.dur)}</small>`}</span>`; }).join("")
        : `<span class="rb-empty">${st === "idle" ? "Steps show up here while a reply is being made." : ""}</span>`;
    }
    // Full timeline.
    const tl = q("#rb-tl");
    const open = !!barUi.open && entries.length > 0;
    show2(tl, open);
    if (open) {
      const lis = tl.children;
      if (lis.length !== entries.length || tl._run !== (run || last)) {
        tl._run = run || last;
        const stick = tl.scrollTop + tl.clientHeight >= tl.scrollHeight - 30;
        tl.innerHTML = entries.map(() => `<li class="rb-ev"><span class="rb-ev-t"></span><i></i><span class="rb-ev-l"></span><span class="rb-ev-m"></span><span class="rb-ev-d"></span></li>`).join("");
        if (stick || !lis.length) tl.scrollTop = tl.scrollHeight;
      }
      entries.forEach((e, i) => {
        const li = lis[i]; if (!li) return;
        const x = entryParts(e, now), sig = x.label + "|" + x.meta + "|" + x.dur + "|" + (e.t1 ? 1 : 0);
        if (li._s === sig) return;
        li._s = sig; li.className = `rb-ev k-${e.k}${e.t1 ? "" : " live"}`;
        li.children[0].textContent = clock(e.t0); li.children[2].textContent = x.label; li.children[3].textContent = x.meta; li.children[4].textContent = x.live ? x.dur + " …" : (FINAL_KINDS.includes(e.k) ? "" : x.dur);
      });
    }
  }
  setInterval(() => { if (!document.hidden) renderBar(); }, 1000);

  // Panes: each view (and each run) renders into its own container inside #messages.
  function newPane() { const d = document.createElement("div"); d.className = "conv-pane"; return d; }
  function mountPane(pane, opts) {
    const box = $("#messages");
    box.querySelectorAll(":scope > .conv-pane, :scope > .row, :scope > .agent-row").forEach((p) => p !== pane && p.remove());
    if (pane.parentNode !== box) box.appendChild(pane);
    state.pane = pane;
    if (opts && opts.keepScroll) CV.scroller.observePane(pane);
    else CV.scroller.pinBottom(pane);
    return pane;
  }
  const isShown = (pane) => state.pane === pane && pane.isConnected;
  // Called before the view switches away from the current conversation.
  function leaveCurrent() {
    if (state.currentId) markSeen(state.currentId);
    const r = state.currentId && runs.get(state.currentId);
    if (r && !isActive(r)) runs.delete(r.id); // finished and seen: clear its dot
    else if (r) r.unseen = false;
    state.chatRun = null;
  }
  function currentRun() { return state.mode === "agent" ? window.Agent?.current : isComfyMode() ? window.LMWComfy?.current : state.mode === "st" ? null : state.chatRun; }

  // ---------- Rig-side runs (helper 1.2.0+) ----------
  // With a new enough helper, chat replies and agent tasks run ON THE RIG: closing the tab, sleeping the laptop or
  // losing the connection doesn't stop them. This page only watches a run's event stream; it re-attaches after a
  // reload or reconnect (or from another device), and the helper saves the result into your history itself.
  const rig = { ok: false, base: "", checkedAt: 0, known: new Map(), pollTimer: 0, polling: false, lastTok: "", tokAt: 0, reloaded: new Set(), watched: new Set() };
  const ACTIVE_ST = (st) => st === "running" || st === "waiting";
  // The rig emits a run's error event a moment before the run is marked finished; a Retry must wait for that or it gets a 409.
  async function rigRunSettled(id) {
    for (let i = 0; i < 40; i++) {
      try { const { run } = await rigApi(`/api/runs/${encodeURIComponent(id)}`, { timeout: 4000 }); if (!run || !ACTIVE_ST(run.status)) return; } catch { return; }
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  const helperBase = () => normalizeRigUrl(state.settings.agent_url);
  const helperToken = () => (state.settings.agent_token || state.settings.api_token || "").trim();
  function rigRunsUsable() { return rig.ok && !!rig.base && rig.base === helperBase() && isHelperPassthrough(); }
  // Helper API call. The timeout covers the wait for the first byte; after that the body may take as long as it keeps
  // arriving (a big list over a slow link), and only 25 s without progress counts as a stall. A body that ends early is
  // an error, never an empty answer. GETs are retried once after a network error or timeout.
  const rigInflight = new Map();
  const rigEtagCache = new Map();
  function clearRigCache(prefix = "") {
    if (!prefix) { rigEtagCache.clear(); return; }
    for (const k of [...rigEtagCache.keys()]) if (k.includes(prefix)) rigEtagCache.delete(k);
  }
  async function rigApi(path, opts = {}) {
    const method = (opts.method || "GET").toUpperCase();
    const base = helperBase();
    const vaultHdr = opts.headers?.["X-LMW-Vault"] || opts.headers?.["x-lmw-vault"] || "";
    const dedupKey = method === "GET" && !opts.signal && opts.dedup !== false ? `${base}|${path}|${vaultHdr}` : "";
    if (dedupKey && rigInflight.has(dedupKey)) return rigInflight.get(dedupKey);
    if (method !== "GET" && method !== "HEAD") {
      const pfx = String(path || "").split("?")[0].split("/").slice(0, 3).join("/");
      if (pfx) clearRigCache("|" + pfx);
    }
    const run = (async () => {
      const tries = method === "GET" && opts.retry !== false ? 2 : 1;
      for (let i = 0; ; i++) {
        try { return await rigApiOnce(path, opts, method, base, vaultHdr); }
        catch (e) {
          if (i + 1 >= tries || e.status || e.partial === false || e.name === "AbortError") throw e;
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
    })();
    if (dedupKey) {
      rigInflight.set(dedupKey, run);
      run.finally(() => { if (rigInflight.get(dedupKey) === run) rigInflight.delete(dedupKey); }).catch(() => {});
    }
    return run;
  }
  async function rigApiOnce(path, opts, method, base, vaultHdr) {
    const ms = (opts.timeout || 15000) * (net.slow() ? 2 : 1);
    const ctrl = new AbortController();
    if (opts.signal) { if (opts.signal.aborted) ctrl.abort(); else opts.signal.addEventListener("abort", () => ctrl.abort(), { once: true }); }
    const cacheKey = method === "GET" ? `${base}|${path}|${vaultHdr}` : "";
    const cached = cacheKey ? rigEtagCache.get(cacheKey) : null;
    let why = "";
    let t = setTimeout(() => { why = "first"; ctrl.abort(); }, ms);
    let res, text = "";
    try {
      const hdrs = { Authorization: "Bearer " + helperToken(), ...(opts.headers || {}) };
      if ((opts.body != null || (method !== "GET" && method !== "HEAD")) && !hdrs["Content-Type"] && !hdrs["content-type"]) hdrs["Content-Type"] = "application/json";
      if (cached?.etag && !hdrs["If-None-Match"] && !hdrs["if-none-match"]) hdrs["If-None-Match"] = cached.etag;
      res = await fetch(base + path, { method, body: opts.body, signal: ctrl.signal, headers: hdrs });
      clearTimeout(t);
      window.LMWOutbox?.seen(true);
      if (res.status === 304 && cached) return cached.data;
      const idle = () => { clearTimeout(t); t = setTimeout(() => { why = "idle"; ctrl.abort(); }, 25000); };
      idle();
      if (res.body && res.body.getReader) {
        const rd = res.body.getReader(), dec = new TextDecoder();
        for (;;) { const { done, value } = await rd.read(); if (done) break; text += dec.decode(value, { stream: true }); idle(); }
        text += dec.decode();
      } else text = await res.text();
    } catch (e) {
      if (why === "first" || (!why && e.name !== "AbortError")) window.LMWOutbox?.seen(false);
      if (why) {
        const err = new Error(why === "first" ? `Request timed out after ${Math.round(ms / 1000)}s (slow connection, or the rig is offline)` : `The helper's answer stalled partway (${Math.round(text.length / 1024)} KB arrived). Slow connection? Try again.`);
        err.name = "TimeoutError"; err.partial = why === "idle"; throw err;
      }
      throw e;
    } finally { clearTimeout(t); }
    let j = null;
    const looksJson = /json/i.test(res.headers.get("content-type") || "") || /^\s*[\[{]/.test(text);
    if (text.trim()) { try { j = JSON.parse(text); } catch { j = null; } }
    if (!res.ok) { const e = new Error(j?.error || `Helper error ${res.status}`); e.status = res.status; throw e; }
    if (j === null && text.trim() && looksJson) { const e = new Error(`The helper's answer was cut off (${Math.round(text.length / 1024)} KB arrived). Slow connection? Try again.`); e.partial = true; throw e; }
    const out = j && typeof j === "object" ? j : {};
    const etag = cacheKey ? res.headers.get("etag") : null;
    if (cacheKey && etag && res.status === 200) {
      rigEtagCache.set(cacheKey, { etag, data: out });
      if (rigEtagCache.size > 40) rigEtagCache.delete(rigEtagCache.keys().next().value);
    }
    return out;
  }
  async function detectRigRuns(force = false) {
    const base = helperBase();
    if (!base || !isHelperPassthrough()) { rig.ok = false; rig.base = base; return false; }
    if (!force && rig.base === base && Date.now() - rig.checkedAt < 60000) return rig.ok;
    try { const { json } = await probeJson(base + "/health", "", 6000); window.LMWOutbox?.seen(true); rig.ok = !!(json && json.runs); rig.longchat = !!(json && json.longchat); rig.aiImage = !!(json && json.aiImage); rig.aiImageReady = !!(json && json.aiImageReady); rig.phases = !!(json && json.phases); rig.serverLoops = !!(json && json.runs && json.serverLoops); rig.keepAwake = !!(json && json.keepAwake); rig.chatWebRefs = !!(json && json.chatWebRefs); }
    catch { window.LMWOutbox?.seen(false); if (rig.base !== base) rig.ok = false; } // keep the last answer through a network blip
    rig.base = base; rig.checkedAt = Date.now();
    return rig.ok;
  }
  // The helper saves results as you (row-level security), with your current short-lived access token. It never gets
  // your password or refresh token; the page re-sends the token whenever Supabase refreshes it.
  async function sessionPayload() {
    const { data } = await sb.auth.getSession();
    const sess = data?.session;
    const t = sess?.access_token;
    return t ? { supabaseUrl: cfg.SUPABASE_URL, anonKey: cfg.SUPABASE_PUBLISHABLE_KEY, accessToken: t, refreshToken: sess.refresh_token || null } : null;
  }
  async function applyHelperSession(sess) {
    if (!sess?.accessToken || !sess.refreshToken) return;
    try {
      const { data } = await sb.auth.getSession();
      const cur = data?.session;
      // Only adopt the helper's tokens if they're newer, so we don't undo a refresh this tab just did.
      const curExp = (() => { try { return JSON.parse(atob(cur.access_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp || 0; } catch { return 0; } })();
      if (cur && cur.access_token === sess.accessToken) return;
      if (cur && (sess.exp || 0) <= curExp) return;
      await sb.auth.setSession({ access_token: sess.accessToken, refresh_token: sess.refreshToken });
      rig.lastTok = sess.accessToken; rig.tokAt = Date.now();
    } catch (e) { console.warn("Couldn't apply refreshed session from the helper:", e.message); }
  }
  async function pullHelperSession() {
    if (!rigRunsUsable() || !state.user) return;
    try {
      const j = await rigApi(`/api/session?user=${encodeURIComponent(state.user.id)}`, { timeout: 8000 });
      if (j.session) await applyHelperSession(j.session);
    } catch {}
  }
  async function pushSession(force = false) {
    if (!rigRunsUsable()) return;
    try {
      const s = await sessionPayload();
      if (!s) return;
      if (!force && s.accessToken === rig.lastTok && Date.now() - rig.tokAt < 300000) return;
      const j = await rigApi("/api/session", { method: "POST", body: JSON.stringify(s), timeout: 8000 });
      rig.lastTok = s.accessToken; rig.tokAt = Date.now();
      if (j.session?.rotated) await applyHelperSession(j.session);
    } catch (e) { console.warn("Couldn't send session to the rig helper:", e.message); }
  }
  function markSeen(id, force = false) {
    const c = state.conversations.find((x) => x.id === id);
    if (!c || (!c.unseen && !force)) return;
    c.unseen = false;
    sb.from("conversations").update({ unseen: false }).eq("id", id).then(({ error }) => { if (error) console.warn("unseen:", error.message); });
  }

  // Server-sent events over fetch (EventSource can't send the Authorization header). Resumes after drops.
  // opts.lite (helper 1.7.4): this page already has the history it sent, so the helper doesn't echo it back.
  function attachRunStream(runId, after, onEvent, opts = {}) {
    const ctl = { closed: false, lastSeq: after, ctrl: null, reconnecting: false };
    const onOffline = () => { if (!ctl.closed) { ctl.reconnecting = true; onEvent({ type: "reconnect", data: { text: "Reconnecting…" } }); try { ctl.ctrl?.abort(); } catch {} } };
    window.addEventListener("offline", onOffline);
    ctl.close = () => { ctl.closed = true; window.removeEventListener("offline", onOffline); try { ctl.ctrl?.abort(); } catch {} };
    ctl.done = (async () => {
      let backoff = 1000;
      while (!ctl.closed) {
        let ended = false, got = 0;
        try {
          ctl.ctrl = new AbortController();
          const res = await fetch(`${helperBase()}/api/runs/${encodeURIComponent(runId)}/events?after=${ctl.lastSeq}${opts.lite && rig.serverLoops ? "&lite=1" : ""}`,
            { headers: { Authorization: "Bearer " + helperToken(), "Last-Event-ID": String(ctl.lastSeq) }, signal: ctl.ctrl.signal, cache: "no-store" });
          if (res.status === 404) { onEvent({ type: "gone", data: {} }); return; }
          if (!res.ok) throw new Error("HTTP " + res.status);
          backoff = 1000;
          if (ctl.reconnecting) { ctl.reconnecting = false; onEvent({ type: "reconnected", data: {} }); }
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          let buf = "";
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf("\n\n")) >= 0) {
              const block = buf.slice(0, i); buf = buf.slice(i + 2);
              const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
              if (!data) continue;
              let ev; try { ev = JSON.parse(data); } catch { continue; }
              if (typeof ev.seq === "number") { if (ev.seq <= ctl.lastSeq) continue; ctl.lastSeq = ev.seq; }
              got++;
              try { onEvent(ev); } catch (e) { console.error("run event", e); }
              if (ev.type === "end") ended = true;
            }
          }
        } catch (e) { if (ctl.closed) return; }
        if (ended || ctl.closed) return;
        // Closed without an "end": either a network drop (retry forever while the run is active)
        // or a run that finished while we were away. Never treat a drop as a failure.
        let finished = null;
        try {
          const j = await rigApi(`/api/runs/${encodeURIComponent(runId)}`, { timeout: 8000 });
          if (j.run && !ACTIVE_ST(j.run.status)) finished = j.run;
        } catch (e) {
          if (e.status === 404) { onEvent({ type: "gone", data: {} }); return; }
        }
        if (finished && (ended || got || finished.status)) {
          // Only conclude if the helper itself says the run is over — not because the stream dropped.
          if (!ACTIVE_ST(finished.status)) { onEvent({ type: "end", data: { status: finished.status, unsynced: finished.unsynced }, synthetic: true }); return; }
        }
        ctl.reconnecting = true;
        onEvent({ type: "reconnect", data: { text: "Reconnecting…" } });
        await new Promise((res) => setTimeout(res, backoff));
        backoff = Math.min(backoff * 2, 15000);
      }
    })();
    return ctl;
  }
  const usageOf = (u, history, content) => (u && (u.prompt_tokens || u.total_tokens))
    ? { used: (u.prompt_tokens || 0) + (u.completion_tokens || 0) || u.total_tokens, estimated: false }
    : { used: estimateTokens([...(history || []), { content: content || "" }]), estimated: true };

  async function startChatOnRig(run, h) {
    let started;
    try {
      const session = await sessionPayload().catch(() => null);
      // Helper 1.7.4 (serverLoops) reads the thread, summaries and memory from your account itself, so a slow link only
      // carries the last few messages up and nothing is echoed back. Older helpers get the whole thread as before.
      const lite = !!(rig.serverLoops && h.rigBuilds && session);
      const threadMsgs = run.messages.filter((m) => m !== h.asst || h.cont);
      const payload = h.rigBuilds ? window.LMWLong.rigChatPayload(h.convId, threadMsgs, h.model) : {};
      if (lite && payload.thread) payload.thread = payload.thread.slice(-6);
      const display = lite ? [] : run.messages.filter((m) => m !== h.asst).map((m) => ({ role: m.role, content: m.content, model: m.model || null }));
      started = (await rigApi("/api/runs", { method: "POST", timeout: 20000, headers: vaultHeaders(), body: JSON.stringify({
        kind: "chat", convId: h.convId, model: h.model, clientId: h.clientId || undefined, temperature: Number(state.settings.temperature ?? 0.7), effort: run.effortReq || undefined,
        ...(lite ? { lite: true } : { messages: h.history }), display, afterTs: h.afterTs || null, session,
        ...(h.cont ? { cont: h.cont } : {}),
        ...payload,
      }) })).run;
    } catch (e) {
      if (e.status === 409 || e.status === 429) {
        h.mdEl.classList.remove("cursor");
        h.mdEl.innerHTML = `<div class="err-text">${esc(e.message)}</div>`;
        h.row.dataset.err = "1";
        window.LMWActions?.errorRetry(h.row, { model: h.model });
        const i = run.messages.indexOf(h.asst); if (i >= 0) run.messages.splice(i, 1);
        setRunStatus(run, "error");
        return true;
      }
      console.warn("Couldn't start the reply on the rig; running it in this tab instead:", e.message);
      if (e.status === 404 || e.status === 405) rig.ok = false; // older helper
      return false;
    }
    run.history = h.history;
    bindChatRun(run, started.id, { row: h.row, mdEl: h.mdEl, asst: h.asst, base: h.cont ? h.cont.base : "", lite: true });
    if (run.ctrl?.signal.aborted) run.stop();
    pollSoon();
    return true;
  }
  function bindChatRun(run, runId, ui = {}) {
    run.remote = true; run.runId = runId;
    run.stop = () => rigApi(`/api/runs/${encodeURIComponent(runId)}/stop`, { method: "POST" }).catch((e) => toast("Couldn't stop: " + e.message, true));
    const box = $("#messages");
    let { row, mdEl, asst } = ui;
    let reasoning = "", content = "", thinkOpen = false, timer = 0, failed = false, usage = null, tFirst = 0, savedId = null;
    const SL = window.LMWContext?.makeStepLog ? window.LMWContext.makeStepLog() : null;
    const prevSteps = ui.base && Array.isArray(ui.asst?.meta?.steps) ? ui.asst.meta.steps.slice() : [];
    const applySteps = (finalSteps) => {
      if (!asst) return;
      const st = finalSteps || (SL ? SL.out() : []);
      const all = [...prevSteps, ...st];
      if (finalSteps ? all.length : window.LMWContext?.stepsWorthSaving?.(all)) asst.meta = { ...(asst.meta || {}), steps: all };
    };
    let pre = ui.base || ""; // Continue on the rig: the reply so far; new text is appended to it (same as the in-tab Continue)
    const ensureRow = () => {
      if (row) return;
      asst = { role: "assistant", content: "", model: run.model };
      run.messages.push(asst);
      row = messageRow(asst); mdEl = row.querySelector(".md"); mdEl.classList.add("cursor");
      run.pane.appendChild(row);
      CV.scroller.followIfAtBottom(run.pane);
    };
    const compose = () => pre + (pre ? joinGap(pre, reasoning ? "\n" : content) : "") + (reasoning ? `<think>${reasoning}${thinkOpen ? "" : "</think>"}\n\n` : "") + content;
    const paint = () => {
      timer = 0;
      if (!row) return;
      asst.content = compose();
      applySteps();
      paintAssistant(row, asst, true);
      CV.scroller.followIfAtBottom(run.pane);
    };
    const finishRow = () => {
      clearTimeout(timer); timer = 0;
      if (!row) return;
      thinkOpen = false;
      if (content || reasoning) asst.content = compose();
      mdEl.classList.remove("cursor");
      if (row.dataset.err) return;
      paintAssistant(row, asst);
      decorateCode(row);
      if (!asst.content.trim()) { const i = run.messages.indexOf(asst); if (i >= 0) run.messages.splice(i, 1); row.remove(); row = null; }
    };
    initProg(run);
    setProgress(run, run.prog.stage || "thinking");
    // A page that reattaches to a lite run (1.7.4) loads the thread from your account (the stream doesn't carry it);
    // events wait until it's painted so the reply lands under it.
    let gate = null;
    const loadThread = async (d) => {
      let rows = [];
      try { rows = (await loadMessages(run.id)).filter((m) => m.role === "user" || m.role === "assistant"); } catch (e) { console.warn("Couldn't load the chat:", e.message); }
      const contRow = d.cont ? rows.find((m) => m.id === d.cont.id) : null;
      const first = run.pane.firstChild;
      for (const m of rows) { run.messages.splice(run.messages.length - (row ? 1 : 0), 0, m); if (m !== contRow) run.pane.insertBefore(messageRow(m), first); }
      if (contRow) {
        asst = contRow; row = messageRow(contRow); mdEl = row.querySelector(".md"); mdEl.classList.add("cursor");
        pre = String(contRow.content || "").replace(/<think>(?![\s\S]*<\/think>)[\s\S]*$/, "").replace(/\s+$/, "");
        run.pane.insertBefore(row, first);
      }
      if (isShown(run.pane)) CV.scroller.pinBottom(run.pane);
    };
    run.sub = attachRunStream(runId, 0, (ev) => {
      if (gate) { gate.push(ev); return; }
      handleEv(ev);
    }, { lite: !!ui.lite && !ui.replay });
    function handleEv(ev) {
      const d = ev.data || {};
      noteRunEvent(run, ev);
      window.LMWLong?.onRunEvent(run, ev, run.messages);
      switch (ev.type) {
        case "cround":
          ensureRow(); SL?.roundStart(); clearTimeout(timer); timer = 0;
          content = ""; reasoning = ""; thinkOpen = false; asst.content = pre; mdEl.innerHTML = pre ? renderMarkdown(pre) : "";
          break;
        case "ctool":
          ensureRow(); window.LMWLong?.addChip(row, d.label);
          if (SL) { if (d.step && d.step.k === "tool") SL.steps.push(d.step); else SL.addTool({ name: d.name, label: d.label, ok: d.ok, result: { image: d.image } }); }
          if (SL && asst) { applySteps(); paintAssistant(row, asst, true); }
          if (d.image) showAiImage(row, d.image, run.id);
          if (Array.isArray(d.refs)) updateChatRefs(run.id, d.refs, false);
          if (Array.isArray(d.shown) && d.shown.length && asst) { addShownRefs(asst, d.shown); paintInlineGrabs(row, asst); }
          break;
        case "init":
          if (ui.replay && d.lite) {
            run.messages.length = 0;
            gate = [];
            loadThread(d).finally(() => { const q = gate || []; gate = null; for (const e of q) { try { handleEv(e); } catch (err) { console.error("run event", err); } } });
          } else if (ui.replay) {
            run.messages.length = 0;
            for (const m of d.history || []) { run.messages.push(m); if (m.role !== "system") run.pane.appendChild(messageRow(m)); }
            if (isShown(run.pane)) CV.scroller.pinBottom(run.pane);
          }
          break;
        case "status":
          if (ACTIVE_ST(d.status) && run.status !== d.status) setRunStatus(run, d.status);
          break;
        case "delta":
          ensureRow();
          if ((d.reasoning || d.content) && !tFirst && !ui.replay) tFirst = Date.now();
          if (d.reasoning) { reasoning += d.reasoning; thinkOpen = true; SL?.addReasoning(d.reasoning); }
          if (d.content) { if (thinkOpen) thinkOpen = false; content += d.content; SL?.addContent(d.content); }
          if (!timer) timer = setTimeout(paint, 50);
          break;
        case "cmsg":
          ensureRow();
          content = ""; reasoning = ""; thinkOpen = false; pre = "";
          asst.content = d.msg?.content || "";
          // The rig couldn't save a continued reply (no session): save it from here.
          if (d.continued && d.unsaved && d.id) sb.from("messages").update({ content: asst.content }).eq("id", d.id).then(({ error }) => error && toast("Couldn't save reply: " + error.message, true));
          if (d.msg?.meta?.tools) asst.meta = { ...(asst.meta || {}), tools: d.msg.meta.tools };
          if (Array.isArray(d.msg?.meta?.steps)) asst.meta = { ...(asst.meta || {}), steps: d.continued ? [...prevSteps, ...d.msg.meta.steps] : d.msg.meta.steps };
          if (Array.isArray(d.msg?.meta?.shownRefs)) asst.meta = { ...(asst.meta || {}), shownRefs: d.msg.meta.shownRefs };
          if (Array.isArray(d.shownRefs) && d.shownRefs.length) asst.meta = { ...(asst.meta || {}), shownRefs: d.shownRefs };
          else applySteps();
          if (d.id) { asst.id = d.id; savedId = d.id; }
          finishRow();
          bumpConversation(run.id);
          break;
        case "usage": usage = d.usage || null; break;
        case "retry":
          // The helper is trying the reply again (LM Studio couldn't read the model's output): drop the failed text.
          ensureRow(); SL?.retry(); clearTimeout(timer); timer = 0;
          content = ""; reasoning = ""; thinkOpen = false; asst.content = pre;
          mdEl.innerHTML = `${pre ? renderMarkdown(pre) : ""}<div class="muted small">${esc(d.text || "Retrying…")}</div>`;
          break;
        case "error": {
          ensureRow();
          const msg = d.message || "The model returned an error.";
          // A friendly (retryable) error replaces whatever the failed tries streamed.
          if (d.retry) { content = ""; reasoning = ""; asst.content = pre; thinkOpen = false; }
          if (!content && !reasoning && !asst.content) {
            clearTimeout(timer); timer = 0;
            mdEl.classList.remove("cursor");
            mdEl.innerHTML = `<div class="err-text">${esc(msg)}${d.tip ? `\n${esc(d.tip)}` : ""}</div>`;
            if (d.retry) {
              const failedRow = row, lastUser = [...run.messages].reverse().find((m) => m.role === "user");
              if (lastUser) addRetryButton(mdEl, async () => { await rigRunSettled(runId); failedRow.remove(); send(lastUser.content, { retry: true }); });
            }
            row.dataset.err = "1";
            const i = run.messages.indexOf(asst); if (i >= 0) run.messages.splice(i, 1);
            window.LMWActions?.errorRetry(row, { model: run.model, level: run.effortReq?.level });
          } else if (Date.now() - (ev.t || 0) < 10000) toast(msg, true);
          failed = true;
          break;
        }
        case "notice":
          if (d.kind === "interrupted") failed = true;
          break;
        case "end":
        case "gone": {
          finishRow();
          run.usage = usageOf(usage, run.history || run.messages, asst?.content);
          if (isShown(run.pane)) setUsage(run.usage.used, run.usage.estimated);
          const st = ev.type === "gone" ? "error" : d.status === "done" ? (failed ? "error" : "done") : d.status === "stopped" ? "stopped" : "error";
          if (ev.type === "gone" && row && !asst?.content) { mdEl.innerHTML = `<div class="err-text">The rig no longer has this run (the helper was reinstalled or it expired).</div>`; }
          if (asst?.content?.trim() && !ui.replay) {
            asst.meta = { ...replyMeta(run, asst.content.replace(/<think>[\s\S]*?<\/think>/g, "") || asst.content, usage, tFirst, Date.now(), failed || st === "stopped"), ...(asst.meta?.tools ? { tools: asst.meta.tools } : {}), ...(asst.meta?.steps ? { steps: asst.meta.steps } : {}), ...(asst.meta?.shownRefs?.length ? { shownRefs: asst.meta.shownRefs } : {}), ...(asst.meta?.hiddenShown?.length ? { hiddenShown: asst.meta.hiddenShown } : {}) };
            if (!tFirst) delete asst.meta.tps;
          } else if (asst?.content?.trim() && (failed || st === "stopped")) asst.meta = { ...(asst.meta || {}), partial: true };
          if (asst?.meta) asst._dirtyMeta = true;
          setRunStatus(run, st);
          window.LMWActions?.afterRun(run);
          if (st === "stopped" && !isShown(run.pane)) { runs.delete(run.id); updateRunIndicators(); }
          const s = rig.known.get(run.id); if (s && s.id === runId) s.status = d.status || st;
          if (d.unsynced) pollSoon();
          refreshModels(true);
          break;
        }
      }
    }
  }
  // A run found on the rig that this tab isn't watching yet (page reloaded, or started on another device).
  function attachRemote(c, s, visible) {
    const pane = visible ? mountPane(newPane()) : newPane();
    if (s.kind === "agent") {
      if (!window.Agent) { lazy.need("agent").then(() => { if (!runs.get(c.id)) attachRemote(c, s, visible && state.currentId === c.id); }).catch(() => {}); return null; }
      return window.Agent.attachRemote?.(c, s, pane);
    }
    const run = { id: s.convId, kind: "chat", status: s.status, pane, messages: [], model: s.model, usage: null, remote: true };
    if (visible) { state.chatRun = run; state.messages = run.messages; show("#empty", false); }
    if (s.progress || s.stage) { initProg(run); if (s.progress) { run.prog.source = "helper"; Object.assign(run.prog, s.progress); run.prog.stage = s.progress.stage || s.stage; run.prog.text = s.progress.text || ""; } else run.prog.stage = s.stage; run.prog.phaseSeen = !!rig.phases; if (s.createdAt) run.prog.startedAt = s.createdAt; }
    registerRun(run);
    bindChatRun(run, s.id, { replay: true });
    updateSend();
    return run;
  }
  const syncing = new Set();
  // If the helper couldn't save (e.g. the access token expired during a long disconnect), the page saves the rows.
  async function syncRun(s) {
    if (syncing.has(s.id)) return;
    syncing.add(s.id);
    try {
      const { pending } = await rigApi(`/api/runs/${encodeURIComponent(s.id)}`);
      const rows = (pending || []).filter((m) => m.conversation_id === s.convId);
      if (!rows.length) return;
      const { error } = await sb.from("messages").upsert(rows, { onConflict: "id", ignoreDuplicates: true });
      if (error) throw error;
      await rigApi(`/api/runs/${encodeURIComponent(s.id)}/synced`, { method: "POST", body: JSON.stringify({ ids: rows.map((m) => m.id) }) });
    } catch (e) { console.warn("Couldn't sync a rig run:", e.message); }
    finally { syncing.delete(s.id); }
  }
  function handleRunList(list) {
    const latest = new Map();
    for (const s of list) if (!latest.has(s.convId)) latest.set(s.convId, s); // newest first
    let missing = false;
    for (const [convId, s] of latest) {
      const prev = rig.known.get(convId);
      rig.known.set(convId, s);
      const c = state.conversations.find((x) => x.id === convId);
      if (!c) { if (ACTIVE_ST(s.status) && !rig.reloaded.has(convId)) { rig.reloaded.add(convId); missing = true; } continue; }
      const local = runs.get(convId);
      if (local && local.remote && local.runId === s.id) { if (s.unsynced && !ACTIVE_ST(s.status)) syncRun(s); continue; }
      if (local && isActive(local)) continue; // an in-tab run owns this conversation
      if (rig.watched.has(s.id)) { if (s.unsynced && !ACTIVE_ST(s.status)) syncRun(s); continue; } // we watched it finish
      if (ACTIVE_ST(s.status)) {
        c.run_status = s.status;
        if (state.currentId === convId && (!local || !local.pane)) attachRemote(c, s, true);
      } else if (prev ? ACTIVE_ST(prev.status) : ACTIVE_ST(c.run_status)) {
        // Finished while this page wasn't attached.
        c.run_status = s.status === "stopped" ? null : s.status === "done" ? "done" : "error";
        const viewing = state.currentId === convId && !document.hidden;
        if (s.status !== "stopped") c.unseen = !viewing;
        const reload = () => { if (state.currentId === convId && !runs.get(convId)) { state.currentId = null; openConversation(convId); } };
        if (s.unsynced) syncRun(s).then(reload); else reload();
        continue;
      }
      if (s.unsynced) syncRun(s);
    }
    // Still flagged running in the DB, but the rig has no such run (helper reinstalled, or a different rig).
    for (const c of state.conversations) {
      if (c.mode === "comfy") continue; // image sessions are tracked by the ComfyUI module, not rig runs
      if (ACTIVE_ST(c.run_status) && !latest.has(c.id) && !isActive(runs.get(c.id))) {
        c.run_status = "error"; c.unseen = true;
        sb.from("conversations").update({ run_status: "error", unseen: true }).eq("id", c.id).then(() => {});
      }
    }
    if (missing) loadConversations().then(renderSidebar).catch(() => {});
    updateRunIndicators();
  }
  // Helper 1.7.4 (serverLoops): the rig pushes the run list (and refreshed tokens) over one light stream, so this page
  // doesn't poll every few seconds. Polling stays as a slow safety net, and is the only path with older helpers.
  const watch = { ctl: null, live: false };
  // Helper 1.7.5 (loraDownloads): LoRA download progress is pushed on the same stream (small, throttled events; a short
  // snapshot after every (re)connect). Kept here so a small indicator shows after a reload before the LoRA page is open.
  const dl = { jobs: [], chip: null };
  const dlActive = () => dl.jobs.filter((j) => ["queued", "downloading", "verifying"].includes(j.state));
  function applyDl(ev) {
    if (ev.full) dl.jobs = (ev.jobs || []).slice();
    else for (const j of ev.jobs || []) {
      const i = dl.jobs.findIndex((x) => x.id === j.id);
      if (j.state === "cancelled") { if (i >= 0) dl.jobs.splice(i, 1); continue; }
      const { item, ...jj } = j; void item; // the finished row goes to the LoRA page, not into this list
      if (i >= 0) dl.jobs[i] = { ...dl.jobs[i], ...jj }; else if (j.fileName) dl.jobs.unshift(jj);
    }
    paintDlChip();
    try { window.dispatchEvent(new CustomEvent("lmw:dl", { detail: ev })); } catch {}
  }
  function paintDlChip() {
    const act = dlActive();
    if (!dl.chip) {
      const comp = $("#composer"); if (!comp || !act.length) return;
      dl.chip = document.createElement("button"); dl.chip.type = "button"; dl.chip.id = "dl-chip"; dl.chip.className = "ob-pill dl-chip hidden";
      dl.chip.title = "LoRA downloads on your rig. Tap to see them.";
      comp.parentNode.insertBefore(dl.chip, comp);
      dl.chip.addEventListener("click", async () => { try { await window.LMWLazy?.need("comfy"); } catch {} window.LMWLoras?.open?.("downloads"); });
    }
    const got = act.reduce((a, j) => a + (j.got || 0), 0), tot = act.reduce((a, j) => a + (j.total || 0), 0);
    const pct = tot ? Math.min(99, Math.round((got / tot) * 100)) : 0;
    dl.chip.classList.toggle("hidden", !act.length);
    dl.chip.textContent = act.length ? `⬇ ${act.length === 1 ? "LoRA " + (act[0].state === "queued" ? "waiting" : act[0].state === "verifying" ? "checking" : "downloading") + ": " + String(act[0].name || act[0].fileName || "").slice(0, 28) : act.length + " LoRA downloads"}${pct && act.some((j) => j.state === "downloading") ? " · " + pct + "%" : ""}` : "";
  }
  function startWatch() {
    if (watch.ctl || !rig.serverLoops || !state.user || !rigRunsUsable()) return;
    const ctl = { closed: false, ctrl: null, at: 0 };
    watch.ctl = ctl;
    const dog = setInterval(() => { if (watch.live && Date.now() - ctl.at > 70000) try { ctl.ctrl?.abort(); } catch {} }, 15000);
    (async () => {
      let backoff = 2000;
      while (!ctl.closed && state.user && rig.serverLoops && rigRunsUsable()) {
        try {
          ctl.ctrl = new AbortController();
          const res = await fetch(`${helperBase()}/api/runs/watch?user=${encodeURIComponent(state.user.id)}`, { headers: { Authorization: "Bearer " + helperToken() }, signal: ctl.ctrl.signal, cache: "no-store" });
          if (res.status === 404 || res.status === 405) { rig.serverLoops = false; break; }
          if (!res.ok) throw new Error("HTTP " + res.status);
          watch.live = true; ctl.at = Date.now(); backoff = 2000;
          window.LMWOutbox?.seen(true);
          const rd = res.body.getReader(), dec = new TextDecoder();
          let buf = "";
          for (;;) {
            const { value, done } = await rd.read();
            if (done) break;
            ctl.at = Date.now();
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf("\n\n")) >= 0) {
              const block = buf.slice(0, i); buf = buf.slice(i + 2);
              const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
              if (!data) continue;
              let ev; try { ev = JSON.parse(data); } catch { continue; }
              try {
                if (ev.type === "runs") handleRunList(ev.runs || []);
                else if (ev.type === "session" && ev.session) await applyHelperSession(ev.session);
                else if (ev.type === "dl") applyDl(ev);
          else if (ev.type === "routines") window.Agent?.onRoutinesEvent?.(ev);
              } catch (e) { console.warn("run list push:", e); }
            }
          }
        } catch { /* dropped: reconnect */ }
        watch.live = false;
        if (ctl.closed) break;
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 30000);
      }
      clearInterval(dog);
      watch.live = false;
      if (watch.ctl === ctl) watch.ctl = null;
    })();
  }
  function stopWatch() {
    const c = watch.ctl; watch.ctl = null; watch.live = false;
    if (c) { c.closed = true; try { c.ctrl?.abort(); } catch {} }
  }
  async function pollRigRuns() {
    clearTimeout(rig.pollTimer); rig.pollTimer = 0;
    if (!state.user || rig.polling) return;
    rig.polling = true;
    try {
      if (await detectRigRuns()) {
        if (rig.serverLoops) startWatch();
        if (!watch.live) await pullHelperSession();
        await pushSession();
        const { runs: list } = await rigApi(`/api/runs?user=${encodeURIComponent(state.user.id)}`, { timeout: 8000 });
        handleRunList(list || []);
      }
    } catch (e) { /* rig offline: try again later */ }
    finally { rig.polling = false; }
    if (!state.user) return;
    const busy = [...rig.known.values()].some((s) => ACTIVE_ST(s.status)) || state.conversations.some((c) => ACTIVE_ST(c.run_status));
    // With the push stream up, only a slow safety-net check (it also re-sends a refreshed login token).
    rig.pollTimer = setTimeout(pollRigRuns, watch.live ? pollDelay(120000, false) : pollDelay(busy ? 4000 : 15000, busy));
  }
  // With the push stream up (1.7.4) the rig sends the list when it changes, so there's nothing to ask for.
  function pollSoon() { if (watch.live && rig.checkedAt) return; /* a forced re-check (settings saved) still runs */ clearTimeout(rig.pollTimer); rig.pollTimer = setTimeout(pollRigRuns, 600); }
  // Background checks slow down when nobody is looking: hidden tab, no input for 3 minutes, or Data saver.
  // Something running (busy) keeps a quicker pace even then, so finished results still show up promptly.
  let lastInput = Date.now(), wasIdle = false;
  for (const ev of ["pointerdown", "keydown", "wheel", "touchstart"]) document.addEventListener(ev, () => {
    lastInput = Date.now();
    if (wasIdle) { wasIdle = false; if (state.user) { pollSoon(); window.LMWGpu?.refresh?.(true); } }
  }, { passive: true, capture: true });
  function pollDelay(ms, busy = false) {
    const idle = Date.now() - lastInput > 180000; if (idle) wasIdle = true;
    let d = ms;
    if (document.hidden) d = busy ? Math.max(ms, 30000) : Math.max(ms * 4, 120000);
    else if (idle && !busy) d = Math.max(ms * 3, 45000);
    if (net.ultra()) d = busy ? Math.max(d, 10000) : Math.max(d * 3, 15000);
    else if (net.slow() && !busy) d *= 2;
    return d;
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden && state.user && (isComfyMode() || state.mode === "st")) window.LMWGpu?.refresh?.(true); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden && state.user) pollSoon(); });
  window.addEventListener("online", () => { if (state.user) pollSoon(); });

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
    queueMicrotask(renderBar);
    if (renaming) return updateRunIndicators(); // don't wipe a rename in progress; re-rendered when it ends
    const list = $("#conv-list");
    list.innerHTML = "";
    const q = state.search.toLowerCase();
    const f = sideFilter();
    paintFilter(f);
    const convs = state.conversations.filter((c) => (f === "all" || convMode(c) === f) && (!q || (c.title || "").toLowerCase().includes(q)));
    if (!convs.length) {
      list.innerHTML = `<div class="conv-empty">${q ? "No matches." : f === "agent" ? "No agent tasks yet. Start one!" : f === "comfy" ? "No image sessions yet. Describe an image to start one!" : f === "video" ? "No video sessions yet. Describe a video to start one!" : f === "music" ? "No music sessions yet. Describe a song to start one!" : f === "all" ? "Nothing here yet." : "No chats yet. Start one!"}</div>`;
      return;
    }
    let lastGroup = "";
    for (const c of convs) {
      const g = groupLabel(c.updated_at);
      if (g !== lastGroup) { list.insertAdjacentHTML("beforeend", `<div class="conv-group">${g}</div>`); lastGroup = g; }
      const el = document.createElement("div");
      el.className = "conv" + (c.id === state.currentId ? " active" : "");
      el.dataset.id = c.id;
      const mi = MODES[convMode(c)];
      el.innerHTML = `<span class="conv-ico" title="${mi.name}" aria-label="${mi.name}">${mi.icon}</span><span class="title">${esc((c.title === "Private image" && window.LMWComfy?.convTitle?.(c)) || c.title || "Untitled")}</span>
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
    window.LMWComfy?.onSidebar?.();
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
    if (!(await lmwAsk(`Delete "${c.title}"? This can't be undone.`, { ok: "Delete", danger: true }))) return;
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
  $("#new-chat").addEventListener("click", () => { if (state.mode === "roleplay") { window.LMWRoleplay?.newChat?.(); closeSidebar(); return; } newChat(); closeSidebar(); });
  const closeSidebar = () => { $("#sidebar").classList.remove("open"); $("#scrim").classList.remove("open"); };
  $("#open-sidebar").addEventListener("click", () => { $("#sidebar").classList.add("open"); $("#scrim").classList.add("open"); });
  $("#close-sidebar").addEventListener("click", closeSidebar);
  $("#scrim").addEventListener("click", closeSidebar);

  // ---------- Conversation view ----------
  function newChat() {
    if (pendingAttachments.length) { pendingAttachments.length = 0; renderAttachBar(); }
    leaveCurrent();
    state.currentId = null;
    window.LMWModels?.onConversationChange();
    state.messages = [];
    const pane = mountPane(newPane());
    if (state.mode === "agent") window.Agent?.reset(pane);
    else if (isComfyMode()) window.LMWComfy?.reset(pane);
    else if (state.mode === "st") window.LMWST?.mount(pane);
    else renderMessages();
    setUsage(0, false);
    renderChatRefsBar();
    renderSidebar();
    updateSend();
    $("#input").focus();
  }
  let openSeq = 0;
  async function openConversation(id) {
    if (id === state.currentId && state.pane?.isConnected) { closeSidebar(); return; }
    const cm = state.conversations.find((x) => x.id === id);
    // Two quick taps while a mode's code downloads (slow link): the later tap wins, not the one whose wait ended last.
    const seq = ++openSeq;
    if (cm && convMode(cm) !== state.mode) { await setMode(convMode(cm), { keepFilter: true }); if (state.mode !== convMode(cm)) return; }
    else if (cm && MODE_GROUP[convMode(cm)] && !lazy.ready(MODE_GROUP[convMode(cm)])) await lazy.need(MODE_GROUP[convMode(cm)]).catch(() => {});
    if (seq !== openSeq) return;
    leaveCurrent();
    state.currentId = id;
    window.LMWModels?.onConversationChange();
    renderChatRefsBar();
    if (!isComfyMode(convMode(cm)) && convMode(cm) === "chat") loadChatRefs(id);
    const c = state.conversations.find((x) => x.id === id);
    const r = runs.get(id);
    markSeen(id);
    renderSidebar();
    closeSidebar();
    if (isComfyMode(convMode(c))) { await window.LMWComfy?.open(c, r?.pane || mountPane(newPane())); updateSend(); return; }
    const known = rig.known.get(id);
    if ((!r || !r.pane) && known && ACTIVE_ST(known.status) && rigRunsUsable()) {
      // Still running on the rig (started before a reload, or on another device): re-attach live.
      if (c?.model && state.models.some((m) => m.key === c.model)) setModel(c.model, false);
      attachRemote(c, known, true);
      updateRunIndicators();
      return;
    }
    if (r && r.pane) {
      // A live (or finished-but-unopened) run: show its pane exactly as it is.
      r.unseen = false;
      mountPane(r.pane);
      window.LMWOutbox?.decorate(r.pane, id);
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
      const recent = await loadRecentMessages(id);
      if (state.currentId !== id || state.pane !== pane) return; // user moved on while loading
      const msgs = recent.rows;
      olderLeft.set(id, recent.left);
      if (recent.oldest) olderCursor.set(id, recent.oldest);
      state.messages = msgs;
      if (recent.left) setTimeout(() => loadOlderArchived(id), 800);
      if (c?.model && state.models.some((m) => m.key === c.model)) setModel(c.model, false);
      if ((c?.mode || "chat") === "agent") window.Agent.open(c, state.messages, pane);
      else { renderMessages(); setUsage(estimateTokens(state.messages, state.settings.system_prompt), true); }
      window.LMWLong?.onOpen(id, (c?.mode || "chat") === "agent" ? null : state.messages);
    } catch (err) { toast(err.message, true); }
    updateSend();
  }

  function messageRow(m) {
    const row = document.createElement("div");
    row.className = "row " + m.role;
    row._msg = m;
    if (m.role === "user") {
      row.innerHTML = `<div class="bubble"></div>`;
      const b = row.querySelector(".bubble");
      const atts = Array.isArray(m.meta?.attachments) ? m.meta.attachments : [];
      if (atts.length) {
        const wrap = document.createElement("div");
        wrap.className = "user-attachments";
        const convId = m.conversation_id || state.currentId;
        const locked = !!chatRefsMap.get(convId)?.locked || !!window.LMWComfy?.state?.vaultLocked;
        for (const a of atts) {
          const chip = document.createElement("span");
          chip.className = "user-att-chip";
          if (a.kind === "ref") {
            if (locked) {
              chip.innerHTML = '<span aria-hidden="true">🔒</span><span>Image hidden</span>';
            } else {
              chip.innerHTML = '<span aria-hidden="true">🖼</span><span>' + esc(a.label || a.refId || "Image") + '</span>';
              if (convId && a.refId) {
                fetchRefBlobUrl(convId, a.refId, true).then((u) => {
                  if (!u || !chip.isConnected) return;
                  const img = document.createElement("img");
                  img.src = u; img.alt = a.label || a.refId; img.loading = "lazy";
                  img.addEventListener("click", () => openRefsLightbox(convId, { id: a.refId, label: a.label || a.refId }));
                  chip.replaceChildren(img, chip.querySelector("span:last-child"));
                });
              }
            }
          } else {
            chip.innerHTML = '<span aria-hidden="true">📄</span><span>' + esc(a.name || "file") + '</span>';
          }
          wrap.appendChild(chip);
        }
        b.appendChild(wrap);
      }
      const txt = document.createElement("div");
      txt.className = "user-text";
      txt.textContent = m.meta?.displayText != null ? m.meta.displayText : m.content;
      b.appendChild(txt);
    } else {
      row.innerHTML = `<div class="avatar">AI</div><div class="bubble"><div class="md"></div></div>`;
      for (const t of m.meta?.tools || []) { window.LMWLong?.addChip(row, t.label); if (t.image) showAiImage(row, t.image, m.conversation_id || state.currentId); }
      paintAssistant(row, m);
      decorateCode(row);
    }
    return row;
  }
  // Images the AI made (generate_image): a light inline preview under the reply. The code (aiimage.js) loads on first use.
  function showAiImage(row, rec, convId) {
    const go = () => window.LMWAiImage?.mount(row, rec, convId);
    if (window.LMWAiImage) go(); else lazy.need("aiimg").then(go, (e) => console.warn("[aiimage]", e));
  }
  const CODE_EXT = { javascript: "js", js: "js", typescript: "ts", ts: "ts", python: "py", py: "py", bash: "sh", sh: "sh", shell: "sh", powershell: "ps1", json: "json", html: "html", css: "css", markdown: "md", md: "md", yaml: "yml", yml: "yml", rust: "rs", go: "go", java: "java", c: "c", cpp: "cpp", csharp: "cs", cs: "cs", sql: "sql", xml: "xml", ruby: "rb", php: "php", kotlin: "kt", swift: "swift", lua: "lua", toml: "toml", diff: "diff", text: "txt" };
  function copyText(text) {
    const fallback = () => {
      const ta = document.createElement("textarea");
      ta.value = text; ta.setAttribute("readonly", ""); ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
      document.body.appendChild(ta); ta.select();
      let ok = false; try { ok = document.execCommand("copy"); } catch {}
      ta.remove(); return ok;
    };
    state.lastCopied = text;
    if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text).then(() => true, () => fallback());
    return Promise.resolve(fallback());
  }
  function downloadText(name, text, type = "text/plain") {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: type + ";charset=utf-8" }));
    a.download = name; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
  }
  function decorateCode(root) {
    root.querySelectorAll(".md pre").forEach((pre) => {
      if (pre.querySelector(".code-tools")) return;
      pre.querySelector(":scope > .copy-code")?.remove();
      const code = pre.querySelector("code");
      const lang = ((code?.className || "").match(/language-([\w+#-]+)/) || [])[1] || "";
      const tools = document.createElement("div");
      tools.className = "code-tools";
      tools.innerHTML = `${lang ? `<span class="code-lang">${esc(lang)}</span>` : ""}<button type="button" class="copy-code" title="Copy code" aria-label="Copy code">Copy</button><button type="button" class="dl-code" title="Download code" aria-label="Download code">⤓</button>`;
      const text = () => code?.innerText || pre.innerText;
      const cb = tools.querySelector(".copy-code");
      cb.addEventListener("click", async () => { const ok = await copyText(text()); cb.textContent = ok ? "Copied" : "Copy failed"; setTimeout(() => (cb.textContent = "Copy"), 1200); });
      tools.querySelector(".dl-code").addEventListener("click", () => { const ext = CODE_EXT[lang.toLowerCase()] || (lang ? lang.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 6) : "") || "txt"; downloadText("snippet." + ext, text() + "\n"); toast("Downloaded snippet." + ext); });
      pre.appendChild(tools);
    });
  }
  function renderMessages(opts) {
    const box = $("#messages");
    const pane = state.pane && state.pane.isConnected ? state.pane : mountPane(newPane());
    pane.replaceChildren();
    if (state.mode === "agent") return window.Agent?.reset(pane);
    if (isComfyMode()) return window.LMWComfy?.reset(pane, true);
    if (state.mode === "st") return window.LMWST?.mount(pane);
    show("#empty", state.messages.length === 0);
    for (const m of state.messages) if (m.role !== "system") pane.appendChild(messageRow(m));
    window.LMWOutbox?.decorate(pane, state.currentId);
    window.LMWActions?.refreshPane(pane);
    paintOlderBar();
    if (opts && opts.keepScroll) restoreScroll(opts.keepScroll);
    else CV.scroller.pinBottom(pane);
  }
  const nearBottom = (el) => CV.scroller.nearBottom(el);

  // ---------- Sending ----------
  const input = $("#input");
  function autosize() { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 220) + "px"; updateSend(); }
  input.addEventListener("input", autosize);
  // Phones and tablets (1.7.29): Enter adds a new line; the Send button sends. Desktop keeps Enter to send.
  // Touch/mobile detection only (no storage): coarse pointer, no hover on a device that has a touch screen, the
  // UA-Client-Hints mobile flag, a mobile UA, or an iPad pretending to be a Mac (touch points).
  // "(hover: none)" alone is not enough: a desktop with no pointing device (or headless Chrome) reports it too.
  const touchMq = ["(pointer: coarse)", "(hover: none)", "(any-pointer: coarse)"].map((q) => { try { return matchMedia(q); } catch { return null; } });
  function isTouchDevice() {
    const [coarse, noHover, anyCoarse] = touchMq.map((m) => !!m && m.matches);
    if (coarse || (noHover && (anyCoarse || navigator.maxTouchPoints > 0))) return true;
    try { if (navigator.userAgentData?.mobile) return true; } catch {}
    const ua = navigator.userAgent || "";
    return /Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  }
  function syncEnterHint() {
    const touch = isTouchDevice();
    if (touch) input.setAttribute("enterkeyhint", "enter"); else input.removeAttribute("enterkeyhint");
    const fine = document.querySelector(".composer-wrap .fine");
    if (fine) fine.textContent = touch ? "Enter for a new line. Tap the button to send." : "Enter to send, Shift+Enter for a new line.";
  }
  syncEnterHint();
  for (const m of touchMq) m?.addEventListener?.("change", syncEnterHint);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && !isTouchDevice()) { e.preventDefault(); $("#composer").requestSubmit(); }
    else if (e.key === "ArrowUp" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !e.isComposing && !input.value && window.LMWActions?.editLast()) e.preventDefault();
  });
  // An imported ComfyUI workflow without a prompt input (e.g. an upscaler) runs with the message box empty (1.7.42).
  const comfyPromptless = () => { try { return !!window.LMWComfy?.promptless?.(); } catch { return false; } };
  // v2.8.0: while Roleplay characters are talking, a separate ⏳ button queues the typed message; ■ still stops.
  function syncRoleplayQueueButton(gen) {
    let qb = document.getElementById("rp-queue-btn");
    const want = state.mode === "roleplay" && gen && !!input.value.trim();
    if (!want) { if (qb) qb.remove(); return; }
    if (!qb) {
      qb = document.createElement("button");
      qb.id = "rp-queue-btn"; qb.type = "button"; qb.className = "send rp-queue-send";
      qb.textContent = "⏳"; qb.title = "Queue — sends after the current reply finishes"; qb.setAttribute("aria-label", "Queue message");
      qb.addEventListener("click", () => {
        const t = input.value.trim();
        if (!t || !window.LMWRoleplay?.queueMessage) return;
        input.value = ""; autosize(); window.LMWRoleplay.queueMessage(t); updateSend();
      });
      const sendBtn = $("#send");
      sendBtn.parentNode.insertBefore(qb, sendBtn);
    }
  }
  function updateSend() {
    const btn = $("#send");
    document.body.classList.toggle("run-active", isActive(currentRun()));
    if (state.mode !== "roleplay") document.getElementById("rp-queue-btn")?.remove();
    if (isActive(currentRun()) && !(isComfyMode() && (input.value.trim() || comfyPromptless()))) { btn.textContent = "■"; btn.classList.add("stop"); btn.disabled = false; btn.title = "Stop"; }
    else if (state.mode === "roleplay") { const gen = !!window.LMWRoleplay?.isGenerating?.(); btn.textContent = gen ? "■" : "↑"; btn.classList.toggle("stop", gen); btn.disabled = !gen && !input.value.trim() && !window.LMWRoleplay?.canTriggerTurn?.(); btn.title = gen ? "Stop" : (input.value.trim() ? "Send" : "Next character turn"); syncRoleplayQueueButton(gen); }
    else if (isComfyMode()) { const ic = state.mode === "music" ? "🎵" : state.mode === "video" ? "🎬" : "🎨"; btn.textContent = ic; btn.classList.remove("stop"); btn.disabled = !input.value.trim() && !comfyPromptless(); btn.title = state.mode === "music" ? "Generate song" : state.mode === "video" ? "Generate video" : "Generate"; input.placeholder = comfyPromptless() ? `No prompt needed for this workflow: press ${ic} to run it` : state.mode === "music" ? "Describe the song or music style you want…" : state.mode === "video" ? "Describe the video you want…" : "Describe the image you want…"; }
    else { btn.textContent = "↑"; btn.classList.remove("stop"); btn.disabled = !input.value.trim() && !pendingAttachments.length; btn.title = "Send"; }
    syncAttachButton();
  }
  async function submitPrompt(text) {
    if (isComfyMode()) return window.LMWComfy?.submit(text);
    if (state.mode === "st") return false;
    if (state.mode === "agent") {
      if (!state.model) { toast("Pick a model first", true); openModelMenu(); return false; }
      window.Agent.submit(text);
      return true;
    }
    if (!baseUrl()) { openSettings(); toast("Add your rig address first", true); return false; }
    if (!state.model) { toast("Pick a model first", true); openModelMenu(); return false; }
    await send(text);
    return true;
  }
  $("#composer").addEventListener("submit", async (e) => {
    e.preventDefault();
    const cur = currentRun();
    // ComfyUI queues more jobs while one runs: the button stops only when the box is empty.
    if (isActive(cur) && !(isComfyMode() && (input.value.trim() || comfyPromptless()))) { cur.stop(); return; }
    const text = input.value.trim();
    if (state.mode === "roleplay") {
      if (window.LMWRoleplay?.isGenerating?.()) {
        // v2.8.0: text typed while characters talk is queued, not lost; empty send still stops.
        if (text && window.LMWRoleplay.queueMessage) { input.value = ""; autosize(); window.LMWRoleplay.queueMessage(text); updateSend(); return; }
        window.LMWRoleplay.stop(); return;
      }
      input.value = ""; autosize();
      return window.LMWRoleplay?.submit?.(text);
    }
    const hasAtt = !isComfyMode() && pendingAttachments.length > 0;
    if (!text && !hasAtt && !(isComfyMode() && comfyPromptless())) return;
    if (state.mode === "st") return;
    if (isComfyMode()) { if (await window.LMWComfy?.submit(text)) { input.value = ""; autosize(); } return; }
    if (state.mode === "agent") {
      if (!state.model) { toast("Pick a model first", true); openModelMenu(); return; }
      const atts = pendingAttachments.splice(0);
      renderAttachBar();
      input.value = ""; autosize();
      const prepared = atts.length ? await prepareAttachmentsForSend(atts, text, "agent") : { fullText: text, meta: null };
      return window.Agent.submit(prepared.fullText, prepared.meta ? { meta: prepared.meta } : {});
    }
    if (!baseUrl()) { openSettings(); toast("Add your rig address first", true); return; }
    if (!state.model) { toast("Pick a model first", true); openModelMenu(); return; }
    const atts = pendingAttachments.splice(0);
    renderAttachBar();
    input.value = ""; autosize();
    const prepared = atts.length ? await prepareAttachmentsForSend(atts, text, "chat") : { fullText: text, meta: null };
    await send(prepared.fullText, prepared.meta ? { userMeta: prepared.meta } : {});
  });

  // Gap between a reply's existing text and its continuation (a model that continues a sentence starts with its own space).
  const joinGap = (base, next) => (/[.!?:;)\]"'`*]$/.test(base) && /^[A-Za-z0-9#*\-]/.test(next) ? " " : "");
  const CONTINUE_PROMPT = "Continue exactly where your previous reply stopped. Don't repeat anything you already wrote and don't add any introduction; just keep going.";
  // Builds the small per-reply stats stored with an assistant message (shown under the reply).
  function replyMeta(run, content, usage, t0, t1, partial) {
    const est = !(usage && usage.completion_tokens);
    const tokens = est ? estTok(content) : usage.completion_tokens;
    const secs = t0 && t1 ? (t1 - t0) / 1000 : 0;
    const meta = { tokens, ms: t0 && t1 ? Math.round(t1 - t0) : null };
    if (est) meta.est = true;
    if (tokens && secs > 0.4) meta.tps = Math.round((tokens / secs) * 10) / 10;
    if (run?.effortReq?.label) meta.effort = run.effortReq.label;
    if (partial) meta.partial = true;
    return meta;
  }
  // opts: { resend: re-answer the last user message (Retry), model, level (effort override), cont: assistant message to continue (runs in this tab), row }
  // opts.target ({ convId, pane, messages }): a message that was waiting for the helper, sent for a chat that isn't open now.
  // opts.clientId: the queue's id for this message (the helper dedupes runs on it); opts.fromQueue: skip the queue check.
  async function send(text, opts = {}) {
    opts = { ...opts, resend: opts.resend || opts.retry };
    if (!opts.target) await ensureAllMessages(state.currentId);
    const model = opts.model || state.model;
    // The rig can't be reached (or earlier messages are still waiting): keep the message and send it when it's back.
    if (!opts.fromQueue && !opts.resend && !opts.cont && text && window.LMWOutbox && await window.LMWOutbox.holdChat(text, { model: opts.model, level: opts.level })) return;
    const target = opts.target || null;
    const pane = target ? target.pane : state.pane && state.pane.isConnected ? state.pane : mountPane(newPane());
    const messages = target ? target.messages : state.messages;
    const cont = opts.cont || null;
    let convId = target ? target.convId : state.currentId;
    const run = { id: convId, kind: "chat", status: "running", pane, messages, model, usage: null, effortReq: window.LMWModels?.requestFor(model, opts.level || null) || null, stop: () => run.ctrl?.abort() };
    if (!target) state.chatRun = run;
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
    initProg(run);
    setProgress(run, "thinking");
    let useRig = state.settings.agent_url ? await detectRigRuns().catch(() => false) && rigRunsUsable() : false;
    // Continue runs on the rig with helper 1.7.4+ (serverLoops); older helpers continue in this tab.
    if (cont && !(useRig && rig.serverLoops && cont.id)) useRig = false;

    let savedUser = null, userMsg = null, userRow = null, saving = null;
    if (opts.resend || cont) {
      // Retry / Continue (opts.retry is the error-recovery Retry button): the prompt is already in the thread and the database.
      const um = [...messages].reverse().find((m) => m.role === "user");
      if (um?.created_at) savedUser = { created_at: um.created_at };
    } else {
      userMsg = { role: "user", content: text, ...(opts.userMeta ? { meta: opts.userMeta } : {}) };
      messages.push(userMsg);
      if (isShown(pane)) show("#empty", false);
      pane.appendChild(userRow = messageRow(userMsg));
      // Rig runs save the reply from the rig, so the user's message must be in the DB first (and gives the order).
      const adopt = (r) => { if (r) { userMsg.id = r.id; userMsg.created_at = r.created_at; } return r; };
      const uExtra = opts.userMeta ? { meta: opts.userMeta } : {};
      if (useRig) savedUser = adopt(await (saving = insertMessage(convId, "user", text, model, uExtra)).catch((err) => { toast("Couldn't save message: " + err.message, true); return null; }));
      else (saving = insertMessage(convId, "user", text, model, uExtra)).then(adopt).catch((err) => toast("Couldn't save message: " + err.message, true));
      bumpConversation(convId);
    }

    // Long chats: on a 1.2.4+ helper the rig builds the prompt itself (summary + memory + recent messages, compacting
    // first if needed), so it works with this tab closed. Otherwise this tab does the same thing with the same code.
    const LC = window.LMWLong;
    const rigBuilds = useRig && rig.longchat && !!LC;
    let prep = null;
    if (!rigBuilds && LC) {
      try { prep = await LC.prepareChat({ run, convId, messages: cont ? messages : messages.slice(), model }); }
      catch (e) { console.warn("Long-chat prep failed; sending the plain history:", e); }
    }
    let history = prep?.history || null;
    if (!history) {
      history = [];
      if (state.settings.system_prompt?.trim()) history.push({ role: "system", content: state.settings.system_prompt.trim() });
      for (const m of messages) history.push({ role: m.role, content: m.role === "assistant" ? stripThink(m.content) : m.content });
    }
    if (prep) setProgress(run, "thinking");
    // Continue: the reply so far stays; the model is asked to carry on and its text is appended.
    const base = cont ? String(cont.content || "").replace(/<think>(?![\s\S]*<\/think>)[\s\S]*$/, "").replace(/\s+$/, "") : "";
    if (cont) { history[history.length - 1] = { role: "assistant", content: stripThink(base) }; history.push({ role: "user", content: CONTINUE_PROMPT }); }

    const box = $("#messages");
    let asst, row, mdEl;
    if (cont) {
      asst = cont;
      row = opts.row && opts.row.isConnected ? opts.row : [...pane.querySelectorAll(".row.assistant")].find((r) => r._msg === cont);
      row?.querySelector(".msg-actions")?.remove();
      mdEl = row?.querySelector(".md") || document.createElement("div");
      mdEl.classList.add("cursor");
    } else {
      asst = { role: "assistant", content: "", model };
      messages.push(asst);
      row = messageRow(asst);
      mdEl = row.querySelector(".md");
      mdEl.classList.add("cursor");
      pane.appendChild(row);
    }
    if (isShown(pane)) CV.scroller.jumpToBottom({ instant: true });

    if (useRig && await startChatOnRig(run, { history, asst, row, mdEl, convId, model, afterTs: savedUser?.created_at, rigBuilds, clientId: opts.clientId, cont: cont ? { id: cont.id, base, prompt: CONTINUE_PROMPT } : null })) { opts.onAccepted?.(); return; }
    if (rigBuilds && !prep && LC) { // the rig refused (older helper): build the long-chat prompt here after all
      try {
        prep = await LC.prepareChat({ run, convId, messages: cont ? messages.slice() : messages.filter((m) => m !== asst), model });
        if (prep?.history) { history = prep.history; if (cont) { history[history.length - 1] = { role: "assistant", content: stripThink(base) }; history.push({ role: "user", content: CONTINUE_PROMPT }); } }
      } catch {}
    }

    const ctrl = run.ctrl;
    let reasoning = "", content = "", thinkOpen = false, timer = 0, usage = null, failed = false, tFirst = 0;
    const toolLog = [];
    const shownAcc = []; // v2.3.0
    const SL = window.LMWContext?.makeStepLog ? window.LMWContext.makeStepLog() : null;
    const stepsMeta = () => { const st = SL ? SL.out() : []; return window.LMWContext?.stepsWorthSaving?.(st) ? st : null; };
    const shown = () => (window.LMWContext ? window.LMWContext.stripToolCalls(content) : content);
    const compose = () => base + (base ? joinGap(base, reasoning ? "\n" : shown()) : "") + (reasoning ? `<think>${reasoning}${thinkOpen ? "" : "</think>"}\n\n` : "") + shown();
    const paint = () => {
      timer = 0;
      asst.content = compose();
      if (SL) { const st = SL.out(); asst.meta = { ...(asst.meta || {}), steps: st }; }
      paintAssistant(row, asst, true);
      CV.scroller.followIfAtBottom(pane);
    };
    try {
      // LM Studio can fail to parse a model's own output ("peg-native format"). Retry the same reply silently at a lower
      // temperature; the last try also drops the reasoning-effort parameters. Nothing from a failed try was saved.
      const R = window.LMWRecover, t0 = Number(state.settings.temperature ?? 0.7);
      const C = window.LMWContext;
      const names = prep?.names || [], mode = prep?.mode || "off";
      const lcat = prep?.loraCatalog || "";   // 1.6.6: LoRA list in the generate_image description
      // One model call; the same silent peg-native retries as before (the last try drops effort and native tools).
      const callOnce = async (msgs, { native, round }) => {
        if (round > 0) { SL?.roundStart(); clearTimeout(timer); timer = 0; content = ""; reasoning = ""; thinkOpen = false; mdEl.innerHTML = ""; setProgress(run, "thinking"); }
        let calls = [];
        for (let attempt = 0; ; attempt++) {
          try {
            calls = [];
            notePrompt(run, msgs, model);
            usage = await streamChat(msgs, model, ctrl.signal, ({ content: c, reasoning: r }) => {
              if ((r || c) && !tFirst) { tFirst = Date.now(); opts.onAccepted?.(); }
              if (r) { reasoning += r; thinkOpen = true; SL?.addReasoning(r); }
              if (c) { if (thinkOpen) thinkOpen = false; content += c; SL?.addContent(c); }
              noteRunEvent(run, { type: "delta", data: { content: c, reasoning: r } });
              // Timer-based throttle keeps painting even when this chat (or the browser tab) is in the background.
              if (!timer) timer = setTimeout(paint, net.ultra() ? 200 : 50);
            }, attempt >= 2 ? null : run.effortReq, { temperature: R ? R.retryTemp(t0, attempt) : t0, tools: native && attempt < 2 && C ? C.openAiDefs(names, lcat) : null, calls });
            break;
          } catch (e) {
            if (!e.peg || ctrl.signal.aborted) throw e;
            if (attempt >= 2) throw Object.assign(new Error(R.CHAT_MSG), { friendly: true });
            SL?.retry(); clearTimeout(timer); timer = 0; content = ""; reasoning = ""; thinkOpen = false; tFirst = 0;
            noteRunEvent(run, { type: "retry", data: { attempt: attempt + 1, text: R.NOTE, reset: true } });
            mdEl.innerHTML = `<div class="muted small">${esc(R.NOTE)}</div>`;
          }
        }
        return { content, reasoning, toolCalls: calls.filter(Boolean), usage };
      };
      if (C && names.length) {
        const res = await C.chatToolRounds({
          messages: history, mode, names, callOnce,
          exec: (n, a) => { noteRunEvent(run, { type: "tool", data: { name: n, args: a } }); return window.LMWLong.execTool(convId, messages.filter((m) => m !== asst), n, a); },
          onTool: (t) => { SL?.addTool(t); toolLog.push({ name: t.name, label: t.label, ok: t.result.ok, ...(t.result.image ? { image: t.result.image } : {}), ...(t.result.grabbed ? { grabbed: t.result.grabbed } : {}) }); window.LMWLong.addChip(row, t.label); if (t.result.image) showAiImage(row, t.result.image, convId); if (Array.isArray(t.result.refs)) updateChatRefs(convId, t.result.refs, false); if (t.name === "grab_image" && t.result.ok && Array.isArray(t.result.shown) && t.result.shown.length) { addShownRefs(shownAcc, t.result.shown); addShownRefs(asst, t.result.shown); paintInlineGrabs(row, asst); } },
          onAfterRound: async (msgs, roundResults) => {
            const grabbedNow = roundResults.flatMap((x) => (x.name === "grab_image" && x.result?.ok && Array.isArray(x.result.grabbed) ? x.result.grabbed : []));
            if (!grabbedNow.length || !rig.chatWebRefs) return;
            try {
              const refData = await rigApi(`/api/chat-refs/${encodeURIComponent(convId)}/prompt-data`, { headers: vaultHeaders(), dedup: false });
              const newIds = new Set(grabbedNow.map((g) => g.id));
              const newParts = (refData?.imageParts || []).filter((p) => newIds.has(p.id));
              if (newParts.length) {
                msgs.push({ role: "user", content: [{ type: "text", text: `Attached reference image${newParts.length === 1 ? "" : "s"} (${newParts.map((p) => p.id).join(", ")}) for your visual reference.` }, ...newParts.map((p) => ({ type: "image_url", image_url: { url: p.dataUrl } }))] });
              }
            } catch {}
          },
        });
        content = res.content;
      } else await callOnce(history, { native: false, round: 0 });
    } catch (err) {
      if (err.name !== "AbortError") {
        thinkOpen = false;
        const msg = err.message || String(err);
        if (!content && !reasoning) {
          clearTimeout(timer);
          mdEl.classList.remove("cursor");
          // Never reached the rig: take the message back out of the thread and let the queue send it when the rig is back.
          if (!cont && userMsg && err.kind === "network" && window.LMWOutbox && await window.LMWOutbox.requeueFailed({ err, text, model, level: opts.level, clientId: opts.clientId, convId, pane, userMsg, userRow, row, asst, messages, saving })) {
            run.status = null; run.prog = null; runs.delete(convId); lastRuns.delete(convId); hideStage(run); // nothing ran: no "Stopped" in the progress bar
            if (state.chatRun === run) state.chatRun = null;
            updateSend(); updateRunIndicators();
            return;
          }
          if (cont) { asst.content = base; mdEl.innerHTML = renderMarkdown(base); decorateCode(row); toast(msg, true); }
          else {
            mdEl.innerHTML = `<div class="err-text">${esc(msg)}</div>`;
            if (err.friendly) addRetryButton(mdEl, () => { row.remove(); send(text, { retry: true, model: opts.model, level: opts.level }); });
            row.dataset.err = "1";
            messages.pop();
            window.LMWActions?.errorRetry(row, { model, level: opts.level });
          }
          setProgress(run, "error", { message: msg, text: msg });
          setRunStatus(run, "error");
          if (err.kind === "network") setBanner(msg, true);
          if (cont) window.LMWActions?.afterRun(run);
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
    { const st = stepsMeta(); const prevSteps = cont && Array.isArray(asst.meta?.steps) ? asst.meta.steps : []; if (st) asst.meta = { ...(asst.meta || {}), steps: [...prevSteps, ...st] }; else if (asst.meta?.steps && !cont) delete asst.meta.steps; }
    paintAssistant(row, asst);
    decorateCode(row);
    const hitLimit = usage?.finish_reason === "length";
    const partial = failed || ctrl.signal.aborted || hitLimit;
    run.usage = usage && (usage.prompt_tokens || usage.total_tokens)
      ? { used: (usage.prompt_tokens || 0) + (usage.completion_tokens || 0) || usage.total_tokens, estimated: false }
      : { used: estimateTokens([...history, { content: asst.content }]), estimated: true };
    if (isShown(pane)) setUsage(run.usage.used, run.usage.estimated);
    if (asst.content.trim()) {
      const meta = replyMeta(run, content || reasoning, usage, tFirst, Date.now(), partial);
      if (toolLog.length) meta.tools = toolLog;
      if (asst.meta?.steps) meta.steps = asst.meta.steps;
      { const sh = shownRefsForSave(asst, shownAcc, convId, cont); if (sh.length) meta.shownRefs = sh; else if (asst.meta?.shownRefs && !cont) { /* none */ } if (cont && asst.meta?.hiddenShown) meta.hiddenShown = asst.meta.hiddenShown; }
      if (cont && cont.meta?.tokens && !meta.est) meta.tokens += cont.meta.tokens;
      asst.meta = { ...meta, effort: meta.effort || asst.meta?.effort };
      setProgress(run, "reviewing", { reviewText: "Saving reply…" });
      try {
        if (cont) {
          const { error } = await sb.from("messages").update({ content: asst.content, meta: asst.meta }).eq("id", cont.id);
          dbErr(error);
        } else {
          const r = await insertMessage(convId, "assistant", asst.content, model, { meta: asst.meta });
          asst.id = r.id; asst.created_at = r.created_at;
        }
      } catch (err) { toast("Couldn't save reply: " + err.message, true); }
      bumpConversation(convId);
    }
    if (!asst.content.trim()) { const i = messages.indexOf(asst); if (i >= 0) messages.splice(i, 1); row.remove(); }
    setRunStatus(run, ctrl.signal.aborted ? "stopped" : failed ? "error" : "done");
    window.LMWActions?.afterRun(run);
    // A stopped run that nobody is looking at has nothing new to show.
    if (run.status === "stopped" && !isShown(pane)) { runs.delete(run.id); updateRunIndicators(); }
    // Loading state may have changed (JIT).
    refreshModels(true);
  }
  // "Retry" under a reply that failed in a way another try might fix (LM Studio's output-format error).
  function addRetryButton(mdEl, fn) {
    const b = document.createElement("button");
    b.className = "btn sm primary retry-btn"; b.type = "button"; b.textContent = "Retry";
    b.addEventListener("click", () => { b.disabled = true; fn(); });
    const wrap = document.createElement("div"); wrap.className = "retry-wrap"; wrap.appendChild(b);
    mdEl.appendChild(wrap);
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
    const hint = $("#empty-hint"); // Roleplay replaces the empty state, so the hint may be absent.
    if (hint) hint.textContent = key ? `Chatting with ${m ? m.name : key}.` : "Pick a model above and start chatting.";
    renderCtx();
    window.LMWModels?.onModelChange();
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
      const LM = window.LMWModels;
      if (!busy && m.loaded === false) {
        if (LM && LM.skipOn() && state.apiVersion === "v1") btns += `<button class="btn sm" data-act="options" title="Load options" aria-label="Load options">⚙</button>`;
        btns += `<button class="btn sm" data-act="load">${LM && !LM.skipOn() && state.apiVersion === "v1" ? "Load…" : "Load"}</button>`;
      }
      if (!busy && m.loaded && state.apiVersion === "v1") btns += `<button class="btn sm" data-act="reload" title="Reload with different load settings">Reload…</button><button class="btn sm danger" data-act="unload">Unload</button>`;
      el.innerHTML = `<div class="info"><div class="name">${esc(m.name)}</div><div class="meta">${esc(m.key)}${m.meta ? " · " + esc(m.meta) : ""}</div></div>${badge}<div class="btns">${btns}</div>`;
      el.addEventListener("click", async (e) => {
        const act = e.target.closest("button")?.dataset.act;
        const LM = window.LMWModels;
        if (act === "load") { if (LM) { setModel(m.key); closeModelMenu(); return LM.loadWithPrefs(m); } return doLoad(m, true); }
        if (act === "options" && LM) { setModel(m.key); closeModelMenu(); return LM.openLoadDialog(m); }
        if (act === "reload" && LM) { setModel(m.key); closeModelMenu(); return LM.openLoadDialog(m, { reload: true }); }
        if (act === "unload") return doUnload(m);
        setModel(m.key);
        closeModelMenu();
        if (m.loaded === false) { if (LM) LM.loadWithPrefs(m); else doLoad(m, false); }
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
    if (!(await lmwAsk(`Unload ${m.name} from your rig's memory?`, { ok: "Unload" }))) return;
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
    { const k = $("#set-keepawake"); if (k) k.checked = kaPref(); kaRender(); kaPoll(); }
    net.syncUi();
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
      rig.checkedAt = 0; rig.lastTok = ""; pollSoon();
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
    const tilde = state.usage.estimated ? "~" : "";
    $("#ctx-text").textContent = max
      ? `${tilde}${fmt(used)} tokens out of ${fmt(max)} tokens used`
      : `${tilde}${fmt(used)} tokens used`;
    const short = $("#ctx-text-short");
    if (short) short.textContent = max ? `${tilde}${fmt(used)} / ${fmt(max)} tokens` : `${tilde}${fmt(used)} tokens`;
    meter.title = `${pct.toFixed(1)}% of the ${m.loaded ? "loaded" : "maximum"} context window (${max ? fmt(max) : "unknown"} tokens) is used by this conversation` +
      (state.usage.estimated ? ". Estimated (about 4 characters per token) until the next reply reports exact usage." : ", as reported by LM Studio for the last reply.") +
      (pct >= 75 ? " Older messages are summarized automatically when needed (Settings → Long chats & memory)." : "") +
      " Tap for the breakdown and Compact now.";
    meter.classList.toggle("warn", pct >= 75);
    show(meter, true);
  }

  // Tap the compact token count on a phone to expand the full sentence.
  const ctxMeter = $("#ctx-meter");
  if (ctxMeter && !ctxMeter.dataset.bound) {
    ctxMeter.dataset.bound = "1";
    const toggle = (e) => {
      if (ctxMeter.classList.contains("hidden")) return;
      e?.preventDefault?.();
      if (window.LMWLong) return window.LMWLong.openCtxPop(ctxMeter);
      if (window.matchMedia("(max-width: 820px)").matches) {
        const on = ctxMeter.classList.toggle("expanded");
        ctxMeter.setAttribute("aria-expanded", on ? "true" : "false");
      }
    };
    ctxMeter.addEventListener("click", toggle);
    ctxMeter.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") toggle(e); });
  }

  // Keep the header and composer clear of the iOS/Android keyboard and the notch.
  (function bindMobileChrome() {
    const head = document.querySelector(".app-head");
    const setHead = () => {
      if (head) document.documentElement.style.setProperty("--app-head-h", Math.round(head.getBoundingClientRect().height) + "px");
    };
    if (head && typeof ResizeObserver !== "undefined") new ResizeObserver(setHead).observe(head);
    setHead();
    const vv = window.visualViewport;
    if (!vv) return;
    const apply = () => {
      const kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      document.documentElement.style.setProperty("--vv-offset", kb + "px");
      setHead();
    };
    vv.addEventListener("resize", apply);
    vv.addEventListener("scroll", apply);
    window.addEventListener("orientationchange", () => setTimeout(apply, 250));
    apply();
  })();

  // ---------- Modes: Chat / Agent / SillyTavern / ComfyUI ----------
  function convMode(c) { if (c?.mode === "music" || (c?.mode === "comfy" && c?.model === "comfy:music")) return "music"; if (c?.mode === "video" || (c?.mode === "comfy" && c?.model === "comfy:video")) return "video"; const m = c?.mode || "chat"; return MODES[m] && m !== "st" ? m : "chat"; }
  // Status of a mode for the menu: { cls, text } (cls is a dot colour), filled by the mode modules.
  function setModeStatus(mode, st) { modeStatus[mode] = st; paintModeActivity(); }
  function sideFilter() { const f = state.convFilter; if (f) return f; return state.mode === "st" ? "all" : state.mode; }
  function paintFilter(f) {
    const box = $("#conv-filter");
    if (!box) return;
    box.querySelectorAll("button").forEach((b) => { const on = b.dataset.f === f; b.classList.toggle("active", on); b.setAttribute("aria-pressed", on ? "true" : "false"); });
  }
  $("#conv-filter")?.addEventListener("click", (e) => { const b = e.target.closest("button[data-f]"); if (!b) return; state.convFilter = b.dataset.f === sideFilter() && state.convFilter ? null : b.dataset.f; renderSidebar(); });
  function activityFor(mode) {
    const list = allDots().filter((x) => x.mode === mode);
    const waiting = list.some((x) => x.d === RUN_DOT.waiting), active = list.some((x) => x.active), unseen = list.some((x) => !x.active);
    return waiting ? ["amber", "Waiting for your approval"] : active ? ["green pulse", "Something is running"] : unseen ? ["blue", "New results"] : null;
  }
  function paintModeActivity() {
    const btn = $("#mode-btn");
    if (!btn) return;
    // Button: a dot when another mode has something going on.
    const other = MODE_ORDER.filter((m) => m !== state.mode).map(activityFor).filter(Boolean);
    const cls = other.find((a) => a[0] === "amber") || other.find((a) => a[0].startsWith("green")) || other[0];
    let dot = btn.querySelector(".run-dot");
    if (!cls) dot?.remove();
    else { if (!dot) { dot = document.createElement("span"); btn.querySelector(".chev").before(dot); } dot.className = "run-dot sm " + cls[0]; dot.title = cls[1] + " in another mode"; }
    const menu = $("#mode-menu");
    if (menu && !menu.classList.contains("hidden")) paintModeMenu(menu);
  }
  function modeLine(m) {
    const a = activityFor(m), s = modeStatus[m];
    if (a) return { cls: a[0], text: a[1] };
    if (s) return s;
    return null;
  }
  function paintModeMenu(menu) {
    menu.querySelectorAll(".mode-opt").forEach((o) => {
      const m = o.dataset.mode, l = modeLine(m);
      o.setAttribute("aria-selected", m === state.mode ? "true" : "false");
      o.classList.toggle("current", m === state.mode);
      const st = o.querySelector(".mo-status");
      st.innerHTML = l ? `<span class="run-dot sm ${esc(l.cls || "")}"></span>${esc(l.text || "")}` : "";
      const slot = o.querySelector(".mo-act-slot"); if (slot) slot.innerHTML = (m === "comfy" || m === "video" || m === "music") ? (window.LMWGpu?.menuAction?.() || "") : "";
    });
  }
  const isPhoneUi = () => window.matchMedia("(max-width: 820px)").matches;
  function closeModeMenu(focusBtn = false) {
    const menu = $("#mode-menu");
    if (!menu || menu.classList.contains("hidden")) return;
    menu.classList.add("hidden"); $("#mode-scrim")?.classList.add("hidden");
    $("#mode-btn").setAttribute("aria-expanded", "false");
    if (focusBtn) $("#mode-btn").focus();
  }
  function openModeMenu() {
    const menu = $("#mode-menu"), btn = $("#mode-btn");
    if (!menu.dataset.built) {
      menu.dataset.built = "1";
      menu.innerHTML = `<div class="mm-head">Mode</div>` + MODE_ORDER.map((m) => `<div class="mode-opt" role="option" tabindex="-1" data-mode="${m}" id="mode-opt-${m}">
          <span class="mo-ic" aria-hidden="true">${MODES[m].icon}</span>
          <span class="mo-body"><span class="mo-name">${MODES[m].name}</span><span class="mo-desc">${esc(MODES[m].desc)}</span><span class="mo-status"></span><span class="mo-act-slot"></span></span>
          <span class="mo-check" aria-hidden="true">✓</span></div>`).join("");
      menu.addEventListener("click", (e) => { const g = e.target.closest("[data-gact]"); if (g) { e.stopPropagation(); window.LMWGpu?.menuClick?.(g.dataset.gact); return; } const o = e.target.closest(".mode-opt"); if (o) pickMode(o.dataset.mode); });
      menu.addEventListener("keydown", modeMenuKeys);
    }
    window.LMWComfy?.probe?.(); window.LMWST?.refresh?.(); window.LMWGpu?.refresh?.(true);
    if (!net.slow()) for (const g of ["comfy", "st"]) if (!lazy.ready(g)) lazy.need(g).then(() => { window.LMWComfy?.probe?.(); window.LMWST?.refresh?.(); window.LMWGpu?.refresh?.(true); if (!menu.classList.contains("hidden")) paintModeMenu(menu); }).catch(() => {});
    paintModeMenu(menu);
    const sheet = isPhoneUi();
    menu.classList.toggle("sheet", sheet);
    menu.classList.remove("hidden"); $("#mode-scrim").classList.toggle("hidden", !sheet);
    if (!sheet) { const r = btn.getBoundingClientRect(); menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + "px"; menu.style.top = (r.bottom + 6) + "px"; }
    else { menu.style.left = ""; menu.style.top = ""; }
    btn.setAttribute("aria-expanded", "true");
    (menu.querySelector(`.mode-opt[data-mode="${state.mode}"]`) || menu.querySelector(".mode-opt")).focus();
  }
  function modeMenuKeys(e) {
    if ((e.key === "Enter" || e.key === " ") && e.target.closest?.("[data-gact]")) return;
    const opts = [...$("#mode-menu").querySelectorAll(".mode-opt")];
    const i = opts.indexOf(document.activeElement);
    const go = (j) => { e.preventDefault(); opts[(j + opts.length) % opts.length].focus(); };
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(opts.length - 1);
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (i >= 0) pickMode(opts[i].dataset.mode, true); }
    else if (e.key === "Escape" || e.key === "Tab") { if (e.key === "Escape") e.preventDefault(); closeModeMenu(e.key === "Escape"); }
    else if (/^[1-6]$/.test(e.key)) { e.preventDefault(); pickMode(MODE_ORDER[Number(e.key) - 1], true); }
  }
  function pickMode(m, focusBtn = false) {
    closeModeMenu(focusBtn);
    if (m && m !== state.mode) { setMode(m); closeSidebar(); }
  }
  $("#mode-btn")?.addEventListener("click", () => ($("#mode-menu").classList.contains("hidden") ? openModeMenu() : closeModeMenu()));
  $("#mode-btn")?.addEventListener("keydown", (e) => { if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); openModeMenu(); } });
  $("#mode-scrim")?.addEventListener("click", () => closeModeMenu());
  document.addEventListener("pointerdown", (e) => { if (!e.target.closest("#mode-menu, #mode-btn")) closeModeMenu(); }, true);
  window.addEventListener("resize", () => closeModeMenu());
  let lastModeSave = 0;
  function rememberMode(mode) {
    safeStorage.setItem("lmw-mode", mode);
    if (state.user) {
      safeStorage.setItem("lmw-mode:" + state.user.id, mode);
      if (state.settings.last_mode !== mode) {
        const n = ++lastModeSave;
        setTimeout(() => { if (n === lastModeSave && state.user) saveSettings({ last_mode: mode }).catch((e) => console.warn("Couldn't save the mode:", e)); }, 600);
      }
    }
  }
  // Modes whose code is loaded on demand (see "Lazy feature code" below).
  const MODE_GROUP = { agent: "agent", roleplay: "roleplay", comfy: "comfy", video: "comfy", music: "comfy", st: "st" };
  let modeTok = 0;
  function setMode(mode, opts = {}) {
    if (!MODES[mode]) mode = "chat";
    const tok = ++modeTok;
    const g = MODE_GROUP[mode];
    if (g && !lazy.ready(g)) {
      const mb = $("#mode-btn");
      mb?.classList.add("loading");
      const slow = setTimeout(() => toast(`Loading ${MODES[mode].name}… (slow connection)`), 2500);
      return lazy.need(g).then(() => { if (tok === modeTok) setModeNow(mode, opts); }, (e) => {
        if (tok !== modeTok) return;
        toast(`Couldn't load ${MODES[mode].name}: ${e.message}. Check your connection and try again.`, true);
        setModeNow(state.mode === mode ? "chat" : state.mode, opts);
      }).finally(() => { clearTimeout(slow); if (tok === modeTok) mb?.classList.remove("loading"); });
    }
    setModeNow(mode, opts);
    return Promise.resolve();
  }
  function setModeNow(mode, opts = {}) {
    CV.scroller.setEnabled(mode !== "st");
    queueMicrotask(renderBar);
    const prev = state.mode;
    leaveCurrent();
    if (isComfyMode(prev) && !isComfyMode(mode)) window.LMWComfy?.deactivate?.();
    if (prev === "st" && mode !== "st") window.LMWST?.deactivate?.();
    if (prev === "roleplay" && mode !== "roleplay") window.LMWRoleplay?.deactivate?.();
    state.mode = mode;
    if (!opts.keepFilter) state.convFilter = null;
    rememberMode(mode);
    for (const m of MODE_ORDER) document.body.classList.toggle("mode-" + m, m === mode);
    document.body.classList.toggle("agent-mode", mode === "agent");
    const mb = $("#mode-btn");
    if (mb) { mb.querySelector(".mb-ic").textContent = MODES[mode].icon; mb.querySelector(".mb-name").textContent = MODES[mode].name; mb.querySelector(".mb-short").textContent = MODES[mode].short || MODES[mode].name; mb.title = `Mode: ${MODES[mode].name} (click to switch)`; mb.setAttribute("aria-label", `Mode: ${MODES[mode].name}. Switch mode`); }
    $("#new-chat").innerHTML = `<span>＋</span> ${mode === "agent" ? "New task" : mode === "roleplay" ? "New story" : mode === "comfy" ? "New image session" : mode === "video" ? "New video session" : mode === "music" ? "New music session" : "New chat"}`;
    $("#chat-search").placeholder = mode === "agent" ? "Search tasks" : "Search chats";
    input.placeholder = mode === "agent" ? "Describe a task for the agent…" : mode === "roleplay" ? "Write your reply or /roll, /as, /narrate, /gen, /memory…" : mode === "comfy" ? "Describe the image you want…" : mode === "video" ? "Describe the video you want…" : mode === "music" ? "Describe the song or music style you want…" : "Message your model…";
    state.currentId = null;
    state.messages = [];
    mountPane(newPane());
    renderSidebar();
    renderMessages();
    if (mode === "agent") window.Agent?.activate();
    else if (isComfyMode(mode)) window.LMWComfy?.activate?.();
    else if (mode === "roleplay") window.LMWRoleplay?.activate?.();
    else if (mode === "st") window.LMWST?.activate?.();
    else { $("#empty h1").textContent = "What can I help with?"; $("#empty-hint").textContent = "Pick a model above and start chatting."; setModel(state.model, false); }
    setUsage(0, false);
    renderChatRefsBar();
    updateSend();
    paintModeActivity();
  }

  // ---------- v2.3.0: grabbed images shown inline in an assistant reply ----------
  const slimShown = (g) => {
    const sl = window.LMWContext?.slimShownRef ? window.LMWContext.slimShownRef(g) : null;
    if (sl) return sl;
    const id = String(typeof g === "string" ? g : g?.id || "").trim().toLowerCase();
    return /^ref_\d{1,6}$/.test(id) ? { id } : null;
  };
  // target is a message (writes meta.shownRefs) or an array accumulator.
  function addShownRefs(target, list) {
    if (!target || !Array.isArray(list)) return;
    const arr = Array.isArray(target) ? target : (target.meta = { ...(target.meta || {}), shownRefs: Array.isArray(target.meta?.shownRefs) ? target.meta.shownRefs.slice() : [] }).shownRefs;
    for (const g of list) { const sl = slimShown(g); if (sl && !arr.some((x) => x.id === sl.id)) arr.push(sl); }
  }
  function mdRefIds(text) {
    if (window.LMWContext?.refsFromMarkdown) return window.LMWContext.refsFromMarkdown(text);
    return [...String(text || "").matchAll(/!\[[^\]\n]*\]\(\s*<?ref:(ref_\d{1,6})/gi)].map((m) => m[1].toLowerCase());
  }
  function inlineShownList(m, convId) {
    if (!m || m.role === "user") return [];
    const hidden = new Set((m.meta?.hiddenShown || []).map((x) => String(x).toLowerCase()));
    const entry = chatRefsMap.get(convId);
    const known = entry && Array.isArray(entry.refs) ? new Set(entry.refs.map((r) => r.id)) : null;
    const out = [];
    const add = (g, requireKnown) => {
      const sl = slimShown(g); if (!sl || hidden.has(sl.id) || out.some((x) => x.id === sl.id)) return;
      if (requireKnown && known && !known.has(sl.id)) return;
      const meta = entry?.refs?.find((r) => r.id === sl.id);
      out.push({ id: sl.id, label: sl.label || meta?.label || "", sourceDomain: sl.sourceDomain || meta?.sourceDomain || "" });
    };
    for (const g of Array.isArray(m.meta?.shownRefs) ? m.meta.shownRefs : []) add(g, true);
    for (const id of mdRefIds(m.content)) add(id, true);
    // Markdown refs are only shown for references known to exist in this chat.
    return out.filter((x) => !(mdRefIds(m.content).includes(x.id) && !(m.meta?.shownRefs || []).some((g) => (g.id || g) === x.id) && !known)).slice(0, 12);
  }
  function shownRefsForSave(asst, acc, convId, cont) {
    const out = [];
    const add = (g) => { const sl = slimShown(g); if (sl && !out.some((x) => x.id === sl.id)) out.push(sl); };
    if (cont && Array.isArray(asst.meta?.shownRefs)) asst.meta.shownRefs.forEach(add);
    (acc || []).forEach(add);
    const known = chatRefsMap.get(convId)?.refs;
    for (const id of mdRefIds(asst.content)) { if (!known || known.some((r) => r.id === id)) add(known?.find((r) => r.id === id) || id); }
    const hidden = new Set(asst.meta?.hiddenShown || []);
    return out.filter((x) => !hidden.has(x.id)).slice(0, 12);
  }
  function paintInlineGrabs(row, m) {
    const bubble = row?.querySelector?.(":scope > .bubble"); if (!bubble || !m) return;
    const convId = m.conversation_id || row._convId || state.currentId;
    const list = inlineShownList(m, convId);
    let box = bubble.querySelector(":scope > .inline-grabs");
    if (!list.length) { box?.remove(); return; }
    if (!box) { box = document.createElement("div"); box.className = "inline-grabs"; bubble.appendChild(box); }
    const entry = chatRefsMap.get(convId);
    const locked = !!entry?.locked;
    const sig = JSON.stringify([list, locked]);
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    box.innerHTML = "";
    if (locked) {
      const note = document.createElement("div");
      note.className = "inline-grabs-locked";
      note.innerHTML = '<span aria-hidden="true">🔒</span> ' + list.length + " image" + (list.length === 1 ? "" : "s") + " hidden while Privacy Lock is locked.";
      box.appendChild(note);
      return;
    }
    const grid = document.createElement("div");
    grid.className = "inline-grabs-grid";
    for (const ref of list) {
      const tile = document.createElement("figure");
      tile.className = "inline-grab";
      tile.dataset.refId = ref.id;
      tile.innerHTML = '<button type="button" class="inline-grab-btn" title="View full image"><span class="inline-grab-ph" aria-hidden="true">🖼</span></button>'
        + '<button type="button" class="inline-grab-x" title="Remove from this reply" aria-label="Remove ' + esc(ref.id) + ' from this reply">×</button>'
        + '<figcaption class="inline-grab-cap"><span class="inline-grab-label">' + esc(ref.label || ref.id) + '</span>' + (ref.sourceDomain ? '<span class="inline-grab-domain">' + esc(ref.sourceDomain) + '</span>' : "") + '</figcaption>';
      const btn = tile.querySelector(".inline-grab-btn");
      btn.addEventListener("click", () => openRefsLightbox(convId, ref));
      tile.querySelector(".inline-grab-x").addEventListener("click", (e) => { e.stopPropagation(); removeInlineGrab(row, m, ref.id); });
      grid.appendChild(tile);
      fetchRefBlobUrl(convId, ref.id, true).then((url) => {
        if (!tile.isConnected) return;
        if (!url) {
          const lockedNow = !!chatRefsMap.get(convId)?.locked;
          if (lockedNow) { box.dataset.sig = ""; paintInlineGrabs(row, m); }
          else tile.classList.add("missing");
          return;
        }
        btn.innerHTML = '<img class="inline-grab-img" src="' + url + '" alt="' + esc(ref.label || ref.id) + '" loading="lazy" decoding="async" />';
      });
    }
    box.appendChild(grid);
  }
  function repaintInlineGrabs(convId) {
    for (const row of document.querySelectorAll(".row.assistant")) {
      if (row._msg && (!convId || (row._msg.conversation_id || state.currentId) === convId || state.currentId === convId)) { const b = row.querySelector(":scope > .bubble > .inline-grabs"); if (b) b.dataset.sig = ""; paintInlineGrabs(row, row._msg); }
    }
  }
  async function removeInlineGrab(row, m, refId) {
    const snap = captureScroll();
    const hidden = new Set(m.meta?.hiddenShown || []);
    hidden.add(refId);
    m.meta = { ...(m.meta || {}), hiddenShown: [...hidden] };
    if (Array.isArray(m.meta.shownRefs)) m.meta.shownRefs = m.meta.shownRefs.filter((g) => (g.id || g) !== refId);
    const b = row.querySelector(":scope > .bubble > .inline-grabs"); if (b) b.dataset.sig = "";
    paintInlineGrabs(row, m);
    restoreScroll(snap);
    if (m.id) {
      try { const { error } = await sb.from("messages").update({ meta: m.meta }).eq("id", m.id); if (error) throw new Error(error.message); }
      catch (e) { toast("Couldn't save removal: " + e.message, true); }
    }
  }

  // ---------- Chat Reference Images UI (v2.1.0) ----------
  const chatRefsMap = new Map(); // convId -> { refs: [...], locked: boolean }
  const refBlobCache = new Map(); // "convId:refId:thumb" -> blobUrl
  let refsModalConv = null;

  function vaultHeaders() {
    const s = window.LMWComfy?.vaultSecret?.() || "";
    return s ? { "X-LMW-Vault": s } : {};
  }
  function revokeRefBlobs(convId, refId = "") {
    const pfx = refId ? `${convId}:${refId}:` : `${convId}:`;
    for (const [k, u] of [...refBlobCache.entries()]) {
      if (k.startsWith(pfx)) { try { URL.revokeObjectURL(u); } catch {} refBlobCache.delete(k); }
    }
  }
  async function fetchRefBlobUrl(convId, refId, thumb = true) {
    const key = `${convId}:${refId}:${thumb ? 1 : 0}`;
    if (refBlobCache.has(key)) return refBlobCache.get(key);
    const base = helperBase();
    if (!base) return null;
    try {
      const res = await fetch(`${base}/api/chat-refs/${encodeURIComponent(convId)}/${encodeURIComponent(refId)}/image${thumb ? "?thumb=1" : ""}`, {
        headers: { Authorization: "Bearer " + helperToken(), ...vaultHeaders() },
      });
      if (res.status === 423) {
        const cur = chatRefsMap.get(convId);
        if (cur) { cur.locked = true; renderChatRefsBar(); }
        else chatRefsMap.set(convId, { refs: [], locked: true });
        return null;
      }
      if (!res.ok) return null;
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      refBlobCache.set(key, url);
      return url;
    } catch { return null; }
  }
  function updateChatRefs(convId, refs, locked = false) {
    if (!convId) return;
    chatRefsMap.set(convId, { refs: Array.isArray(refs) ? refs : [], locked: !!locked });
    if (convId === state.currentId) renderChatRefsBar();
    if (refsModalConv === convId && !$("#refs-modal")?.classList.contains("hidden")) renderRefsModal(convId);
    repaintInlineGrabs(convId);
  }
  async function loadChatRefs(convId) {
    if (!convId || !helperBase() || !isHelperPassthrough()) return;
    try {
      const r = await rigApi(`/api/chat-refs/${encodeURIComponent(convId)}`, { headers: vaultHeaders(), dedup: false });
      if (r && Array.isArray(r.refs)) updateChatRefs(convId, r.refs, !!r.locked);
    } catch {}
  }
  function renderChatRefsBar() {
    const bar = $("#chat-refs-bar");
    if (!bar) return;
    const convId = state.currentId;
    const entry = convId ? chatRefsMap.get(convId) : null;
    const refs = entry?.refs || [];
    if (state.mode !== "chat" || !convId || !refs.length) {
      bar.classList.add("hidden");
      bar.innerHTML = "";
      return;
    }
    bar.classList.remove("hidden");
    const locked = !!entry?.locked;
    bar.innerHTML = `<button type="button" id="chat-refs-btn" class="chat-refs-btn" title="View or remove grabbed reference images">
      <span class="chat-refs-thumbs" aria-hidden="true">${locked ? '<span class="chat-refs-ico">🔒</span>' : '<span class="chat-refs-ico">🖼</span>'}</span>
      <span class="chat-refs-label">References</span>
      <span class="chat-refs-count">${refs.length}</span>
    </button>`;
    const btn = $("#chat-refs-btn");
    btn.addEventListener("click", () => openChatRefsModal(convId));
    if (!locked) {
      const thumbsBox = btn.querySelector(".chat-refs-thumbs");
      const previewRefs = refs.slice(-3);
      Promise.all(previewRefs.map((r) => fetchRefBlobUrl(convId, r.id, true))).then((urls) => {
        if (state.currentId !== convId || !thumbsBox.isConnected) return;
        const okUrls = urls.filter(Boolean);
        if (!okUrls.length) return;
        thumbsBox.innerHTML = okUrls.map((u) => `<img class="chat-refs-mini" src="${u}" alt="" />`).join("");
      });
    }
  }

  // ---------- v2.4.0: Composer + Attach Menu (Image from Gallery + Insert file) ----------
  const pendingAttachments = [];
  const MAX_TEXT_FILE_BYTES = 512 * 1024;
  const MAX_TEXT_FILE_CHARS = 32000;
  const TEXT_EXT_RE = /\.(txt|md|markdown|json|csv|tsv|js|mjs|cjs|ts|tsx|jsx|py|html|htm|css|scss|less|xml|ya?ml|sh|bash|zsh|bat|ps1|sql|log|c|cc|cpp|h|hpp|rs|go|java|kt|swift|rb|php|lua|toml|ini|cfg|conf|env|twee|tw|diff|patch)$/i;
  const IMG_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

  function closeAttachMenu(refocus = false) {
    const menu = $("#attach-menu"), btn = $("#attach-btn");
    if (!menu || !btn) return;
    menu.classList.add("hidden");
    btn.setAttribute("aria-expanded", "false");
    if (refocus) btn.focus();
  }
  function openAttachMenu() {
    const menu = $("#attach-menu"), btn = $("#attach-btn");
    if (!menu || !btn) return;
    menu.classList.remove("hidden");
    btn.setAttribute("aria-expanded", "true");
  }
  function syncAttachButton() {
    const wrap = $("#attach-wrap");
    if (!wrap) return;
    let visible = false;
    if (state.mode === "chat" || state.mode === "agent") visible = true;
    else if (isComfyMode()) visible = !!window.LMWComfy?.supportsStartImage?.();
    wrap.classList.toggle("hidden", !visible);
    if (!visible) closeAttachMenu();
  }
  function renderAttachBar() {
    const bar = $("#chat-attach-bar");
    if (!bar) return;
    if (!pendingAttachments.length || isComfyMode() || state.mode === "st") {
      bar.classList.add("hidden");
      bar.innerHTML = "";
      return;
    }
    bar.classList.remove("hidden");
    bar.replaceChildren();
    const locked = !!chatRefsMap.get(state.currentId)?.locked || !!window.LMWComfy?.state?.vaultLocked;
    for (const att of pendingAttachments) {
      const chip = document.createElement("div");
      chip.className = "attach-chip";
      chip.dataset.attId = att.id;
      if (att.kind === "image" || att.kind === "gallery") {
        if (!locked && att.thumbUrl) {
          const img = document.createElement("img");
          img.className = "attach-chip-thumb";
          img.src = att.thumbUrl;
          img.alt = att.label || att.name || "Image";
          chip.appendChild(img);
        } else {
          const ic = document.createElement("span");
          ic.setAttribute("aria-hidden", "true");
          ic.textContent = locked ? "🔒" : "🖼";
          chip.appendChild(ic);
        }
      } else {
        const ic = document.createElement("span");
        ic.setAttribute("aria-hidden", "true");
        ic.textContent = "📄";
        chip.appendChild(ic);
      }
      const nm = document.createElement("span");
      nm.className = "attach-chip-name";
      nm.textContent = att.label || att.name || "Attachment";
      chip.appendChild(nm);
      if (att.size) {
        const mt = document.createElement("span");
        mt.className = "attach-chip-meta";
        mt.textContent = fmtBytes(att.size);
        chip.appendChild(mt);
      }
      const x = document.createElement("button");
      x.type = "button";
      x.className = "attach-chip-x";
      x.setAttribute("aria-label", "Remove " + (att.label || att.name || "attachment"));
      x.textContent = "×";
      x.addEventListener("click", () => {
        const idx = pendingAttachments.findIndex((a) => a.id === att.id);
        if (idx >= 0) pendingAttachments.splice(idx, 1);
        renderAttachBar();
        updateSend();
      });
      chip.appendChild(x);
      bar.appendChild(chip);
    }
  }
  async function compressImageFile(file) {
    const toDataUrl = (blob) => new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result)); fr.onerror = () => rej(new Error("Couldn't read image")); fr.readAsDataURL(blob); });
    if (file.type === "image/gif" || file.size <= 220 * 1024) {
      const dataUrl = await toDataUrl(file);
      return { dataUrl, size: file.size };
    }
    try {
      const bmp = await createImageBitmap(file);
      const maxDim = 1600;
      const scale = Math.min(1, maxDim / Math.max(bmp.width || 1, bmp.height || 1));
      const w = Math.max(1, Math.round(bmp.width * scale));
      const h = Math.max(1, Math.round(bmp.height * scale));
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      c.getContext("2d").drawImage(bmp, 0, 0, w, h);
      bmp.close?.();
      const dataUrl = c.toDataURL("image/jpeg", 0.82);
      const approxBytes = Math.round((dataUrl.length * 3) / 4);
      return { dataUrl, size: approxBytes };
    } catch {
      const dataUrl = await toDataUrl(file);
      return { dataUrl, size: file.size };
    }
  }
  async function handleAttachFile(file) {
    if (!file) return;
    if (isComfyMode()) {
      if (!file.type.startsWith("image/") && !IMG_EXT_RE.test(file.name || "")) {
        toast("Only images can be used as a start image.", true);
        return;
      }
      await window.LMWComfy?.attachStartFile?.(file);
      return;
    }
    const isImg = (file.type && file.type.startsWith("image/")) || IMG_EXT_RE.test(file.name || "");
    if (isImg) {
      if (file.size > 16 * 1024 * 1024) { toast("Image is too large (max 16 MB).", true); return; }
      const { dataUrl, size } = await compressImageFile(file);
      pendingAttachments.push({
        id: "att-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
        kind: "image",
        name: file.name || "image.jpg",
        label: file.name || "image.jpg",
        dataUrl,
        thumbUrl: dataUrl,
        size,
      });
      renderAttachBar();
      updateSend();
      return;
    }
    const isText = (file.type && (file.type.startsWith("text/") || /json|xml|javascript|csv/.test(file.type))) || TEXT_EXT_RE.test(file.name || "");
    if (!isText) {
      toast("Unsupported file type. Attach an image or a text/code file (.txt, .md, .json, .csv, code, logs).", true);
      return;
    }
    if (file.size > MAX_TEXT_FILE_BYTES) {
      toast(`File "${file.name}" is too large (${fmtBytes(file.size)}). Max 512 KB for text files.`, true);
      return;
    }
    let text = await file.text();
    let truncated = false;
    if (text.length > MAX_TEXT_FILE_CHARS) {
      text = text.slice(0, MAX_TEXT_FILE_CHARS);
      truncated = true;
      toast(`"${file.name}" was trimmed to ${MAX_TEXT_FILE_CHARS.toLocaleString()} characters.`);
    }
    pendingAttachments.push({
      id: "att-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
      kind: "file",
      name: file.name || "file.txt",
      label: file.name || "file.txt",
      text,
      size: file.size,
      truncated,
    });
    renderAttachBar();
    updateSend();
  }
  async function prepareAttachmentsForSend(atts, userText, mode) {
    const hasImages = atts.some((a) => a.kind === "image" || a.kind === "gallery");
    if (hasImages && !state.currentId && mode === "chat") {
      try {
        const title = (userText || atts[0]?.label || atts[0]?.name || "Image chat").slice(0, 60);
        const c = await createConversation(title, state.model, "chat");
        state.currentId = c.id;
        renderSidebar();
      } catch (e) { toast("Couldn't create conversation: " + e.message, true); }
    }
    const convId = state.currentId;
    const savedAtts = [];
    const extraBlocks = [];
    for (const a of atts) {
      if (a.kind === "gallery" || a.kind === "image") {
        let refId = null;
        if (convId && helperBase() && isHelperPassthrough()) {
          try {
            const endpoint = a.kind === "gallery"
              ? `/api/chat-refs/${encodeURIComponent(convId)}/from-gallery`
              : `/api/chat-refs/${encodeURIComponent(convId)}/upload`;
            const body = a.kind === "gallery"
              ? { vault: a.im?.vault || undefined, filename: a.im?.filename || undefined, subfolder: a.im?.subfolder || "", type: a.im?.type || "output", label: a.label || "" }
              : { dataUrl: a.dataUrl, label: a.name || "Uploaded image" };
            const r = await rigApi(endpoint, { method: "POST", timeout: 30000, headers: vaultHeaders(), body: JSON.stringify(body) });
            if (r?.ref?.id) {
              refId = r.ref.id;
              if (Array.isArray(r.refs)) updateChatRefs(convId, r.refs, !!r.locked);
            }
          } catch (e) {
            toast("Couldn't attach image: " + (e.message || e), true);
          }
        }
        savedAtts.push({ kind: "ref", refId, label: a.label || a.name || "Image" });
        if (refId) extraBlocks.push(`[Attached reference image: ${refId} (${a.label || a.name || "image"})]`);
      } else if (a.kind === "file") {
        savedAtts.push({ kind: "file", name: a.name, size: a.size, truncated: !!a.truncated });
        extraBlocks.push(`[Attached file: ${a.name}${a.truncated ? " (truncated)" : ""}]\n\`\`\`\n${a.text}\n\`\`\``);
      }
    }
    const displayText = userText || "";
    const fullText = [displayText, ...extraBlocks].filter(Boolean).join("\n\n") || (savedAtts.length ? "[Attachment]" : "");
    return { fullText, meta: savedAtts.length ? { attachments: savedAtts, displayText } : null };
  }
  $("#attach-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const menu = $("#attach-menu");
    if (!menu) return;
    if (menu.classList.contains("hidden")) openAttachMenu();
    else closeAttachMenu();
  });
  $("#attach-menu")?.addEventListener("click", async (e) => {
    const item = e.target.closest?.("[data-attach]");
    if (!item) return;
    const kind = item.dataset.attach;
    closeAttachMenu();
    if (kind === "gallery") {
      try {
        if (!window.LMWComfy) await lazy.need("comfy");
        if (isComfyMode()) {
          window.LMWComfy.openGalleryPicker();
        } else {
          window.LMWComfy.openGalleryPicker((im, label) => {
            pendingAttachments.push({
              id: "att-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
              kind: "gallery",
              im,
              label: label || im.filename || "Gallery image",
              thumbUrl: "",
            });
            renderAttachBar();
            updateSend();
          });
        }
      } catch (err) { toast(err.message || "Couldn't open Gallery picker", true); }
    } else if (kind === "file") {
      const inp = $("#attach-file-input");
      if (!inp) return;
      inp.value = "";
      inp.accept = isComfyMode() ? "image/*" : "";
      inp.click();
    }
  });
  $("#attach-file-input")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) await handleAttachFile(file);
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest?.("#attach-wrap")) closeAttachMenu();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#attach-menu")?.classList.contains("hidden")) {
      e.stopPropagation();
      closeAttachMenu(true);
    }
  });

  async function removeChatRef(convId, refId) {
    const snap = captureScroll();
    try {
      const r = await rigApi(`/api/chat-refs/${encodeURIComponent(convId)}/${encodeURIComponent(refId)}`, { method: "DELETE", headers: vaultHeaders() });
      revokeRefBlobs(convId, refId);
      updateChatRefs(convId, r?.refs || [], chatRefsMap.get(convId)?.locked || false);
      restoreScroll(snap);
      toast(`Removed ${refId}`);
    } catch (e) { toast(e.message || "Couldn't remove reference image", true); }
  }
  async function clearChatRefs(convId) {
    const snap = captureScroll();
    try {
      await rigApi(`/api/chat-refs/${encodeURIComponent(convId)}`, { method: "DELETE", headers: vaultHeaders() });
      revokeRefBlobs(convId);
      updateChatRefs(convId, [], false);
      restoreScroll(snap);
      toast("Cleared all reference images");
    } catch (e) { toast(e.message || "Couldn't clear reference images", true); }
  }
  function closeRefsLightbox() {
    const lb = $("#refs-lightbox");
    if (!lb) return;
    lb.classList.add("hidden");
    const img = $("#refs-lb-img");
    if (img) img.src = "";
  }
  async function openRefsLightbox(convId, ref) {
    const lb = $("#refs-lightbox"), img = $("#refs-lb-img"), cap = $("#refs-lb-cap");
    if (!lb || !img) return;
    cap.textContent = `${ref.id} · ${ref.label || ""}${ref.sourceDomain ? " · " + ref.sourceDomain : ""}`;
    lb.classList.remove("hidden");
    const url = await fetchRefBlobUrl(convId, ref.id, false);
    if (url && !lb.classList.contains("hidden")) img.src = url;
  }
  function renderRefsModal(convId) {
    const entry = chatRefsMap.get(convId) || { refs: [], locked: false };
    const refs = entry.refs || [];
    const locked = !!entry.locked;
    $("#refs-title").textContent = `Reference images (${refs.length})`;
    $("#refs-clear-all").classList.toggle("hidden", refs.length < 2);
    $("#refs-locked").classList.toggle("hidden", !locked);
    $("#refs-empty").classList.toggle("hidden", refs.length > 0);
    const grid = $("#refs-grid");
    grid.innerHTML = "";
    for (const ref of refs) {
      const card = document.createElement("div");
      card.className = "ref-card";
      card.dataset.refId = ref.id;
      const dims = ref.w && ref.h ? `${ref.w}×${ref.h}` : "";
      card.innerHTML = `
        <button type="button" class="ref-thumb-btn" title="Preview full image">
          <div class="ref-thumb-ph">${ref.vaulted && locked ? "🔒" : "🖼"}</div>
        </button>
        <div class="ref-meta">
          <div class="ref-meta-top">
            <span class="ref-id-badge">${esc(ref.id)}</span>
            ${dims ? `<span class="ref-dims muted">${esc(dims)}</span>` : ""}
          </div>
          <div class="ref-label" title="${esc(ref.label || ref.id)}">${esc(ref.label || ref.id)}</div>
          ${ref.sourceDomain ? `<div class="ref-domain muted">${esc(ref.sourceDomain)}</div>` : ""}
        </div>
        <button type="button" class="btn sm ref-remove-btn" data-remove-ref="${esc(ref.id)}" title="Remove ${esc(ref.id)}">× Remove</button>
      `;
      card.querySelector(".ref-remove-btn").addEventListener("click", () => removeChatRef(convId, ref.id));
      const thumbBtn = card.querySelector(".ref-thumb-btn");
      if (!locked) {
        thumbBtn.addEventListener("click", () => openRefsLightbox(convId, ref));
        fetchRefBlobUrl(convId, ref.id, true).then((url) => {
          if (!url || !thumbBtn.isConnected) return;
          thumbBtn.innerHTML = `<img class="ref-thumb-img" src="${url}" alt="${esc(ref.label || ref.id)}" loading="lazy" />`;
        });
      } else {
        thumbBtn.disabled = true;
      }
      grid.appendChild(card);
    }
  }
  async function openChatRefsModal(convId = state.currentId) {
    if (!convId) return;
    refsModalConv = convId;
    closeRefsLightbox();
    show("#refs-modal", true);
    renderRefsModal(convId);
    await loadChatRefs(convId);
  }
  $("#refs-close")?.addEventListener("click", () => { closeRefsLightbox(); show("#refs-modal", false); });
  $("#refs-clear-all")?.addEventListener("click", () => { if (refsModalConv) clearChatRefs(refsModalConv); });
  $("#refs-lb-close")?.addEventListener("click", closeRefsLightbox);
  $("#refs-lightbox")?.addEventListener("click", (e) => { if (e.target.id === "refs-lightbox") closeRefsLightbox(); });
  $("#refs-modal")?.addEventListener("click", (e) => { if (e.target.id === "refs-modal") { closeRefsLightbox(); show("#refs-modal", false); } });
  $("#refs-unlock-btn")?.addEventListener("click", async () => {
    show("#refs-modal", false);
    if (!lazy.ready("comfy")) await lazy.need("comfy").catch(() => {});
    if (window.LMWComfy?.openVaultUnlock) window.LMWComfy.openVaultUnlock();
    else { await setMode("comfy"); toast("Unlock Privacy Lock in ComfyUI mode, then return to this chat."); }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const lb = $("#refs-lightbox");
    if (lb && !lb.classList.contains("hidden")) { closeRefsLightbox(); return; }
    const rm = $("#refs-modal");
    if (rm && !rm.classList.contains("hidden")) show("#refs-modal", false);
  });

  window.LMW = {
    sb, state, $, esc, toast, show, setMsg, renderMarkdown, stripThink, decorateCode, nearBottom, lmwAsk,
    rigFetch, baseUrl, readError, pollDelay, setUsage, estimateTokens, renderCtx, RigError, refreshModels, saveSettings, createConversation, insertMessage,
    normalizeRigUrl, probeRig, migrateRigSettings, displayRigUrl, isHelperPassthrough, fillSettingsForm,
    updateConversation, bumpConversation, renderSidebar, updateSend, openSettings, openModelMenu, closeSidebar,
    runs, isActive, setRunStatus, registerRun, updateRunIndicators, mountPane, newPane, isShown,
    noteRunEvent, setProgress, paintStage, hideStage, initProg, toolProgressLabel, notePrompt, renderBar, pushPhase,
    get serverLoops() { return !!(rig.serverLoops && rigRunsUsable()); }, get watchLive() { return watch.live; }, get dlJobs() { return dl.jobs; }, dlPush: applyDl,
    renderModelList, setModel, loadModelPlain: loadModel, rigRunsUsable, detectRigRuns, rigApi, clearRigCache, rigRunSettled, addRetryButton, sessionPayload, attachRunStream, markSeen, pollSoon,
    send, submitPrompt, renderMessages, ensureAllMessages, captureScroll, restoreScroll, paintOlderBar, pinBottom: (p) => CV.scroller.pinBottom(p), followIfAtBottom: (p, o) => CV.scroller.followIfAtBottom(p, o), jumpToBottom: (o) => CV.scroller.jumpToBottom(o), withSteadyScroll: (fn, ex) => CV.scroller.withSteadyScroll(fn, ex), chatView: CV, get rigLongchat() { return !!rig.longchat; }, get rigImage() { return { cap: !!rig.aiImage, ready: !!rig.aiImageReady }; }, get rigChatWebRefs() { return !!rig.chatWebRefs; }, vaultHeaders, openChatRefsModal, loadChatRefs, syncAttachButton, get lazy() { return lazy; }, get currentRun() { return currentRun(); }, openConversation, loadMessages, copyText, downloadText, decorateCode, messageRow, replyMeta, estTok, CONTINUE_PROMPT,
    get rigBase() { return helperBase(); }, get rigPhases() { return !!rig.phases; }, helperToken, MODES, setMode, setModeStatus, convMode, closeModeMenu, isPhoneUi, leaveCurrent, autosize, newChat,
    get currentModel() { return state.models.find((m) => m.key === state.model) || null; },
  };

  // ---------- Lazy feature code ----------
  // Chat needs only app/models/actions/longchat. Agent, ComfyUI (+GPU, LoRA library) and SillyTavern code is fetched the
  // first time it's needed (mode switch, opening such a chat, the mode menu) or once the app is idle on a good connection.
  // Every file has its own version hash (window.__LMW_ASSET from index.html), so updates re-download only what changed.
  const net = {
    // Connection mode: "auto" follows browser (downlink<=0.7/2G->ultra, Save-Data/3G->low), "off" | "on" (Low) | "ultra" (600 kbps).
    // Backwards-compatible with legacy agent_prefs.lowData boolean. Kept in the account, not storage.
    pref() {
      const ap = state.settings.agent_prefs || {};
      const v = ap.dataSaver;
      if (v === "ultra" || v === "on" || v === "off" || v === "auto") return v;
      if (v === "low") return "on";
      if (typeof ap.lowData === "boolean") return ap.lowData ? "on" : "off";
      return "auto";
    },
    browserMode() {
      const c = navigator.connection;
      if (!c) return "off";
      const dl = Number(c.downlink);
      const et = String(c.effectiveType || "").toLowerCase();
      if ((dl > 0 && dl <= 0.7) || et === "slow-2g" || et === "2g") return "ultra";
      if (c.saveData || et === "3g") return "low";
      return "off";
    },
    browserSlow() { return net.browserMode() !== "off"; },
    mode() {
      const p = net.pref();
      if (p === "ultra") return "ultra";
      if (p === "on") return "low";
      if (p === "off") return "off";
      return net.browserMode();
    },
    slow() { return net.mode() !== "off"; },
    ultra() { return net.mode() === "ultra"; },
    isLowData() { return net.slow(); },
    isUltraLowData() { return net.ultra(); },
    syncUi() {
      const pref = net.pref(), mode = net.mode();
      const ds = $("#set-datasaver"); if (ds && ds.value !== pref) ds.value = pref;
      document.querySelectorAll("#net-seg .net-seg-btn").forEach((b) => {
        const on = b.dataset.net === pref;
        b.classList.toggle("active", on);
        b.setAttribute("aria-pressed", on ? "true" : "false");
      });
      const badge = $("#net-badge");
      if (badge) badge.classList.toggle("hidden", mode !== "ultra");
      const n = $("#net-now");
      if (n) {
        const c = navigator.connection;
        const mLbl = mode === "ultra" ? "600 kbps" : mode === "low" ? "Low Data" : "Off";
        n.textContent = c
          ? `This browser reports ${c.effectiveType || "?"}${c.downlink ? ` (~${c.downlink} Mbps)` : ""}${c.saveData ? ", Save-Data on" : ""} — active mode: ${mLbl}.`
          : `Active mode: ${mLbl}.`;
      }
    },
  };
  window.LMWNet = net;
  // Keep the PC awake while working (helper 1.7.15, Windows). The choice is kept in the account (agent_prefs.keepAwake, on unless
  // false) and pushed to the helper; the pill shows what is keeping the PC awake. Plain checks, a few hundred bytes each:
  // every 20 s while something is running, 60 s otherwise (x3 with Data saver), never while the tab is hidden.
  const ka = { st: null, at: 0, busy: false, gone: false, base: "" };
  const kaPref = () => (state.settings.agent_prefs || {}).keepAwake !== false;
  function kaRender() {
    const s = ka.st, pill = $("#ka-pill"), now = $("#ka-now");
    if (pill) {
      const on = !!(s && s.supported && s.enabled && s.state === "awake");
      pill.classList.toggle("hidden", !on);
      pill.dataset.state = on ? "awake" : "";
      if (on) {
        const r = s.reasons || [];
        const txt = r.length ? "Keeping PC awake: " + r.slice(0, 2).join(", ") + (r.length > 2 ? " +" + (r.length - 2) : "") : "Keeping PC awake (finishing up)";
        pill.textContent = "⚡ " + txt; pill.title = "The helper is stopping Windows from sleeping while it works. Turn this off in Settings.";
      } else pill.textContent = "";
    }
    if (now) now.dataset.state = s ? s.state : "";
    const lbl = $("#ka-state");
    if (lbl) lbl.textContent = !s ? "" : !s.supported ? "Only Windows needs this, so it does nothing on this rig." : !s.enabled ? "Off: the PC may sleep while the helper works." : s.state === "awake" ? "Right now: keeping the PC awake" + ((s.reasons || []).length ? " (" + s.reasons.join(", ") + ")." : " (finishing up).") : "Right now: nothing is running, so the PC can sleep." + (s.error ? " Problem: " + s.error : "");
  }
  async function kaPoll(force = false) {
    if (ka.busy || !state.user) return;
    const base = helperBase();
    if (ka.base !== base) { ka.base = base; ka.gone = false; ka.st = null; }
    if (ka.gone || !rigRunsUsable() || !rig.keepAwake) { if (ka.st) { ka.st = null; kaRender(); } return; }
    ka.busy = true;
    try {
      let j = await rigApi("/api/keepawake", { timeout: 6000, retry: false });
      if (j.enabled !== kaPref()) j = await rigApi("/api/keepawake", { method: "POST", body: JSON.stringify({ enabled: kaPref() }), timeout: 6000 });
      ka.st = j;
    } catch (e) { if (e.status === 404) ka.gone = true; ka.st = null; }
    finally { ka.busy = false; ka.at = Date.now(); kaRender(); }
  }
  setInterval(() => {
    if (document.hidden || !state.user) return;
    const every = (ka.st && ka.st.state === "awake" ? 20000 : 60000) * (net.ultra() ? 4 : net.slow() ? 3 : 1);
    if (Date.now() - ka.at >= every) kaPoll();
  }, 5000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && state.user) kaPoll(); });
  window.LMWKeepAwake = { poll: kaPoll, state: () => ka.st, pref: kaPref };
  $("#set-keepawake")?.addEventListener("change", async (e) => {
    const v = !!e.target.checked;
    state.settings.agent_prefs = { ...(state.settings.agent_prefs || {}), keepAwake: v };
    try { await saveSettings({ agent_prefs: state.settings.agent_prefs }); toast(v ? "Keep PC awake while working: on" : "Keep PC awake while working: off"); }
    catch (err) { toast("Couldn't save: " + err.message, true); }
    kaPoll(true);
  });
  async function applyNetPref(v) {
    const norm = v === "ultra" || v === "on" || v === "off" ? v : "auto";
    state.settings.agent_prefs = { ...(state.settings.agent_prefs || {}), dataSaver: norm };
    net.syncUi();
    window.dispatchEvent(new CustomEvent("lmw:netmode", { detail: { pref: norm, mode: net.mode() } }));
    const lbl = norm === "auto" ? "Auto" : norm === "ultra" ? "600 kbps" : norm === "on" ? "Low Data" : "Off";
    try { await saveSettings({ agent_prefs: state.settings.agent_prefs }); toast(`Connection mode: ${lbl}`); }
    catch (err) { toast("Couldn't save connection mode: " + err.message, true); }
  }
  $("#set-datasaver")?.addEventListener("change", (e) => applyNetPref(e.target.value));
  $("#net-seg")?.addEventListener("click", (e) => {
    const b = e.target.closest(".net-seg-btn"); if (!b) return;
    const ds = $("#set-datasaver");
    if (ds) { ds.value = b.dataset.net; ds.dispatchEvent(new Event("change", { bubbles: true })); }
    else applyNetPref(b.dataset.net);
  });
  $("#net-badge")?.addEventListener("click", () => {
    openSettings();
    const d = $("#set-net"); if (d) { d.open = true; d.scrollIntoView({ behavior: "smooth", block: "nearest" }); }
  });
  try { navigator.connection?.addEventListener?.("change", () => { net.syncUi(); window.dispatchEvent(new CustomEvent("lmw:netmode", { detail: { pref: net.pref(), mode: net.mode() } })); }); } catch {}
  const lazy = (() => {
    const GROUPS = {
      agent: { files: ["mcp-catalog.js", "skills-catalog.js", "agent.js"], start: ["__startAgent"] },
      comfy: { mods: [["comfy-core.js", "LMWComfyCore"]], files: ["comfy.js", "comfygpu.js"], start: ["__startComfy", "__startGpu"] },
      loras: { mods: [["agent-server/lora-core.js", "LMWLoraCore"]], files: ["lorapage.js"], start: ["__startLoras"] },
      roleplay: { mods: [["roleplay-core.js", "LMWRoleplayCore"]], files: ["roleplay.js"], start: ["__startRoleplay"] },
      st: { files: ["comfygpu.js", "sillytavern.js"], start: ["__startGpu", "__startST"] },
      aiimg: { files: ["aiimage.js"], start: ["__startAiImage"] },
    };
    const url = (f) => (window.__LMW_ASSET ? window.__LMW_ASSET(f) : f);
    const files = new Map(), groups = new Map(), started = new Set(), done = new Set();
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // A script tag can't be resumed, so on a flaky link it is retried (with backoff) rather than given a short timeout.
    function script(f) {
      if (files.has(f)) return files.get(f);
      const p = (async () => {
        for (let i = 0; ; i++) {
          try {
            await new Promise((res, rej) => {
              const s = document.createElement("script");
              s.src = url(f) + (i ? (url(f).includes("?") ? "&" : "?") + "retry=" + i : ""); s.async = false;
              s.onload = res; s.onerror = () => { s.remove(); rej(new Error("couldn't download " + f)); };
              document.head.appendChild(s);
            });
            return;
          } catch (e) { if (i >= 3) throw e; await sleep(1000 * 2 ** i); }
        }
      })();
      files.set(f, p); p.catch(() => files.delete(f));
      return p;
    }
    async function mod([f, g]) {
      if (window[g]) return;
      for (let i = 0; ; i++) {
        try { window[g] = await import(new URL(url(f) + (i ? (url(f).includes("?") ? "&" : "?") + "retry=" + i : ""), document.baseURI).href); return; }
        catch (e) { if (i >= 3) throw e; await sleep(1000 * 2 ** i); }
      }
    }
    function startFn(name) {
      if (started.has(name) || typeof window[name] !== "function") return;
      started.add(name);
      try { window[name](); } catch (e) { console.error(name + " failed:", e); }
    }
    function need(g) {
      if (groups.has(g)) return groups.get(g);
      const G = GROUPS[g];
      const p = (async () => {
        await Promise.all((G.mods || []).map(mod));
        await Promise.all(G.files.map(script));
        for (const n of G.start) startFn(n);
        done.add(g);
        // Catch up with what already happened while this code wasn't here.
        if (g === "agent" && state.user) window.Agent?.init();
        if (g === "comfy") window.LMWComfy?.onSidebar?.();
      })();
      groups.set(g, p); p.catch((e) => { groups.delete(g); console.warn("[lazy]", g, e); });
      return p;
    }
    // Buttons that agent.js wires up (helper status, Agent settings…) work before it has arrived: the click waits for it.
    const AGENT_SEL = "#helper-status, #open-agent-settings, #ag-open-settings, #empty-connect, #tools-refresh";
    document.addEventListener("click", (e) => {
      const el = e.target.closest?.(AGENT_SEL);
      if (!el || done.has("agent")) return;
      e.preventDefault(); e.stopImmediatePropagation();
      need("agent").then(() => el.click(), (err) => toast("Couldn't load the agent tools: " + err.message, true));
    }, true);
    return { need, ready: (g) => done.has(g), started: (n) => started.has(n), startFn, GROUPS };
  })();
  window.LMWLazy = lazy;
  // 1.9.5: transparent stub so lorapage.js (111 KB min) + lora-core.js (13 KB min) only download when Models/LoRAs is opened or used.
  if (!window.LMWLoras) {
    const loadLoras = () => lazy.need("loras").then(() => window.LMWLoras);
    const fwd = (fn) => (...a) => loadLoras().then((m) => (m && m !== stub && typeof m[fn] === "function" ? m[fn](...a) : undefined));
    const stub = {
      __lazy: true,
      open: fwd("open"), openInfo: fwd("openInfo"), openInfoId: fwd("openInfoId"),
      load: fwd("load"), ensure: fwd("ensure"), saveStack: fwd("saveStack"), applyStack: fwd("applyStack"),
      rowEdited: fwd("rowEdited"), used: fwd("used"), sendQueued: fwd("sendQueued"), removeTrigger: fwd("removeTrigger"),
      close: () => {}, repaint: () => {}, onLocked: () => {},
      byName: () => null, triggers: () => [], ckptBase: () => "", matchNote: () => "",
      get browseItems() { return []; }, get stacks() { return []; }, get lib() { return null; }, get old() { return false; }, get isOpen() { return false; },
    };
    window.LMWLoras = stub;
  }
  // After sign-in, once the screen is up: the agent code (helper status, tools) always, the image / Tavern code only on a
  // good connection with Data saver off (otherwise it waits until it's needed).
  function prefetchFeatures() {
    const idle = (fn, ms) => setTimeout(() => (window.requestIdleCallback ? requestIdleCallback(fn, { timeout: 4000 }) : fn()), ms);
    idle(() => lazy.need("agent").catch(() => {}), 600);
    idle(() => { if (!net.slow() && state.user) lazy.need("comfy").then(() => lazy.need("st")).catch(() => {}); }, 2500);
  }

  // ---------- Boot ----------
  let enterApp = async function (user) {
    state.user = user;
    $("#user-email").textContent = user.email;
    show("#boot", false); show("#auth-view", false); show("#app-view", true);
    try {
      // Settings and the chat list in parallel: one round trip instead of two on a slow link.
      const convs = loadConversations().then(() => null, (e) => e);
      await loadSettings();
      if (migrateRigSettings()) {
        try { await saveSettings({ server_url: state.settings.server_url, agent_url: state.settings.agent_url, api_token: state.settings.api_token, agent_token: state.settings.agent_token }); }
        catch (e) { console.warn("Couldn't persist migrated rig settings:", e); }
      }
      const ce = await convs; if (ce) throw ce;
    } catch (err) { setBanner(err.message, true); }
    { const saved = state.settings.last_mode || safeStorage.getItem("lmw-mode:" + user.id) || state.mode; state.mode = MODES[saved] ? saved : "chat"; }
    setMode(state.mode);
    updateSend();
    refreshModels();
    window.Agent?.init();
    prefetchFeatures();
    net.syncUi();
  pollRigRuns(); // re-attach to anything still running on the rig, and pick up results that finished while away
    window.LMWOutbox?.start(); // messages that were waiting for the helper (this tab or before a reload)
  }
  let enterAuth = function () {
    window.LMWOutbox?.stop();
    stopAllRuns();
    state.user = null; state.conversations = []; state.messages = []; state.currentId = null; state.models = []; state.model = "";
    show("#boot", false); show("#app-view", false); show("#auth-view", true);
  }

  // Model load dialog + effort selector (models.js), then agent mode (agent.js), now that window.LMW exists.
  try { window.__startModels?.(); } catch (e) { console.error("Model tools failed to start:", e); }
  try { window.__startActions?.(); } catch (e) { console.error("Message actions failed to start:", e); }
  try { window.__startLong?.(); } catch (e) { console.error("Long-chat tools failed to start:", e); }
  try { window.__startOutbox?.(); } catch (e) { console.error("Message queue failed to start:", e); }
  // Feature code that is already on the page (old index.html / tests) starts right away; the rest arrives lazily.
  for (const n of ["__startAgent", "__startComfy", "__startGpu", "__startLoras", "__startST"]) lazy.startFn(n);

  let currentUserId = null;
  let booted = false;
  const _enterApp = enterApp, _enterAuth = enterAuth;
  enterApp = (u) => { booted = true; cleanAuthUrl(); return _enterApp(u).catch((e) => { console.error(e); toast(e.message || String(e), true); }); };
  enterAuth = () => { booted = true; _enterAuth(); showPendingAuthError(); cleanAuthUrl(); };
  // If Supabase never reports the saved session (network/stuck refresh), show the sign-in page instead of spinning forever.
  setTimeout(() => {
    if (booted) return;
    console.warn("Auth init timed out; showing sign-in");
    enterAuth();
    setMsg($("#auth-msg"), "Couldn't restore your saved login in time (Supabase didn't answer). Please sign in again, or reload the page.", "error");
  }, 8000);
  sb.auth.onAuthStateChange((event, session) => {
    if (event === "PASSWORD_RECOVERY") show("#recovery", true);
    if (event === "TOKEN_REFRESHED" && session) setTimeout(() => pushSession(true), 0);
    const uid = session?.user?.id || null;
    if (uid === currentUserId && event !== "INITIAL_SESSION") return;
    currentUserId = uid;
    // Defer to avoid calling Supabase inside the auth callback.
    setTimeout(() => (session?.user ? enterApp(session.user) : enterAuth()), 0);
  });
  setAuthMode("signin");
}

(() => {
  // Help subtitles: settings
  const HELP_SETTINGS = {
    "after=>#settings-form > h2": "Connect this site to your PC and set defaults for your conversations.",
    "#set-url": "Paste your helper's public address to use chat and agent tools from this site.",
    "#set-token": "Enter the token from your helper so only authorized requests can reach your PC.",
    "#set-system": "Instructions sent before conversations, e.g. answer briefly and use plain language.",
    "#set-temp": "Lower values make replies more predictable; higher values make them more varied.",
    "#set-keepawake": "Prevent Windows from sleeping while the helper is working; the screen can still turn off.",
    "end=>#set-net > summary": "Reduce data use for images, media, and background updates on slow connections.",
    "#set-datasaver": "Choose Auto, Off, Low, or 600 kbps; your choice is saved to your account.",
    "end=>#set-long > summary": "Control summaries and remembered facts when conversations grow long.",
    "#lc-auto": "Replace older messages in requests with a summary when the context fills up.",
    "#lc-threshold": "Start compressing the conversation when this percentage of context is used.",
    "#lc-keep": "Number of latest messages to keep word for word after summarizing.",
    "#lc-keeppct": "Maximum share of context that those retained recent messages may use.",
    "#lc-memory": "Include saved facts about you in chats and agent tasks.",
    "#lc-memcap": "Maximum tokens of saved memory added to each request.",
    "#lc-chattools": "Choose how chat calls history and memory tools, or turn those tools off.",
    "#lc-suggest": "Propose new memories during summarization; nothing suggested is saved without your approval.",
    "#lc-webtools": "Allow the chat model to search the web, browse pages, and collect reference images.",
    "#lc-image": "Choose whether the model can generate images with your ComfyUI setup.",
    "end=>#set-advanced > summary": "Extra connection option for setups that use separate chat and helper addresses.",
    "#set-lms-url": "Send chat to a different LM Studio address; leave blank to use the rig address.",
    "#new-password": "Enter at least six characters, then press Update password.",
  };
  window.LMWUI?.hints("settings", HELP_SETTINGS, "");
})();

(() => {
  // Help subtitles: chat
  const HELP_CHAT = {
    "after=>#model-menu .menu-head": "Pick a model to answer your messages; use ↻ to refresh the list.",
    "#gallery-scope": "Show media from every chat or only the current one.",
    "#gallery-ckpt": "Filter by the image model used to create each item.",
    "#gallery-sort": "Choose whether the newest or oldest items appear first.",
  };
  window.LMWUI?.hints("chat", HELP_CHAT, "");
})();
