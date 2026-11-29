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
    settings: { server_url: "", api_token: "", system_prompt: "", default_model: "", temperature: 0.7 },
    conversations: [],
    currentId: null,
    messages: [], // {id?, role, content, model?}
    models: [],
    apiVersion: null, // "v1" | "v0" | "openai"
    model: "",
    busyModels: new Set(),
    streaming: null, // AbortController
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

  function baseUrl() {
    let u = (state.settings.server_url || "").trim().replace(/\/+$/, "");
    u = u.replace(/\/(v1|api\/v0|api\/v1)$/, "");
    return u;
  }
  function rigHeaders(json = true) {
    const h = {};
    if (json) h["Content-Type"] = "application/json";
    if (state.settings.api_token) h["Authorization"] = "Bearer " + state.settings.api_token.trim();
    return h;
  }
  function networkHelp(url) {
    if (location.protocol === "https:" && /^http:\/\//i.test(url)) {
      return `Your rig URL uses http://, but this site is served over https://, so the browser blocks it (mixed content).\nExpose LM Studio through an https tunnel (Cloudflare Tunnel or Tailscale Funnel) and use that https URL.`;
    }
    return `Couldn't reach your rig at ${url}.\nCheck that:\n• LM Studio's server is running (Developer tab → Start server)\n• "Enable CORS" is ON in LM Studio's server settings (most common cause)\n• Your tunnel (cloudflared / Tailscale Funnel) is running and the URL is current\n• The URL in Settings is correct`;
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
      throw new RigError(`Your rig rejected the request (${res.status}). Check the API token in Settings (LM Studio → Server settings → Require Authentication, or your proxy's token).`, "auth");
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
    const { data, error } = await sb.from("conversations").select("id,title,model,mode,created_at,updated_at").order("updated_at", { ascending: false });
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
    state.streaming?.abort();
    await sb.auth.signOut();
  });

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
  function renderSidebar() {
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
    const finish = async (save) => {
      if (done) return; done = true;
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
    state.streaming?.abort();
    window.Agent?.stop?.();
    state.currentId = null;
    state.messages = [];
    if (state.mode === "agent") window.Agent?.reset(); else renderMessages();
    setUsage(0, false);
    renderSidebar();
    $("#input").focus();
  }
  async function openConversation(id) {
    state.streaming?.abort();
    window.Agent?.stop?.();
    state.currentId = id;
    renderSidebar();
    closeSidebar();
    try {
      state.messages = await loadMessages(id);
      const c = state.conversations.find((x) => x.id === id);
      if (c?.model && state.models.some((m) => m.key === c.model)) setModel(c.model, false);
      if ((c?.mode || "chat") === "agent") window.Agent.open(c, state.messages);
      else { renderMessages(); setUsage(estimateTokens(state.messages, state.settings.system_prompt), true); }
    } catch (err) { toast(err.message, true); }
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
    box.querySelectorAll(".row, .agent-row").forEach((r) => r.remove());
    if (state.mode === "agent") return window.Agent?.reset();
    show("#empty", state.messages.length === 0);
    for (const m of state.messages) if (m.role !== "system") box.appendChild(messageRow(m));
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
    if (state.streaming || window.Agent?.busy) { btn.textContent = "■"; btn.classList.add("stop"); btn.disabled = false; btn.title = "Stop"; }
    else { btn.textContent = "↑"; btn.classList.remove("stop"); btn.disabled = !input.value.trim(); btn.title = "Send"; }
  }
  $("#composer").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (state.streaming) { state.streaming.abort(); return; }
    if (window.Agent?.busy) { window.Agent.stop(); return; }
    const text = input.value.trim();
    if (!text) return;
    if (state.mode === "agent") {
      if (!state.model) { toast("Pick a model first", true); openModelMenu(); return; }
      input.value = ""; autosize();
      return window.Agent.submit(text);
    }
    if (!baseUrl()) { openSettings(); toast("Add your rig URL first", true); return; }
    if (!state.model) { toast("Pick a model first", true); openModelMenu(); return; }
    input.value = ""; autosize();
    await send(text);
  });

  async function send(text) {
    const model = state.model;
    let convId = state.currentId;
    try {
      if (!convId) {
        const title = text.replace(/\s+/g, " ").slice(0, 60) + (text.length > 60 ? "…" : "");
        const c = await createConversation(title, model);
        convId = state.currentId = c.id;
      } else {
        const c = state.conversations.find((x) => x.id === convId);
        if (c && c.model !== model) updateConversation(convId, { model }).catch(() => {});
      }
    } catch (err) { toast(err.message, true); input.value = text; autosize(); return; }

    const userMsg = { role: "user", content: text };
    state.messages.push(userMsg);
    renderMessages();
    insertMessage(convId, "user", text, model).catch((err) => toast("Couldn't save message: " + err.message, true));
    bumpConversation(convId);

    const history = [];
    if (state.settings.system_prompt?.trim()) history.push({ role: "system", content: state.settings.system_prompt.trim() });
    for (const m of state.messages) history.push({ role: m.role, content: m.role === "assistant" ? stripThink(m.content) : m.content });

    const asst = { role: "assistant", content: "", model };
    state.messages.push(asst);
    show("#empty", false);
    const row = messageRow(asst);
    const mdEl = row.querySelector(".md");
    mdEl.classList.add("cursor");
    const box = $("#messages");
    box.appendChild(row);
    box.scrollTop = box.scrollHeight;

    const ctrl = new AbortController();
    state.streaming = ctrl;
    updateSend();
    let reasoning = "", content = "", thinkOpen = false, raf = 0, usage = null;
    const compose = () => (reasoning ? `<think>${reasoning}${thinkOpen ? "" : "</think>"}\n\n` : "") + content;
    const paint = () => {
      raf = 0;
      const stick = nearBottom(box);
      mdEl.innerHTML = renderMarkdown(compose());
      if (stick) box.scrollTop = box.scrollHeight;
    };
    try {
      usage = await streamChat(history, model, ctrl.signal, ({ content: c, reasoning: r }) => {
        if (r) { reasoning += r; thinkOpen = true; }
        if (c) { if (thinkOpen) thinkOpen = false; content += c; }
        if (!raf) raf = requestAnimationFrame(paint);
      });
    } catch (err) {
      if (err.name !== "AbortError") {
        thinkOpen = false;
        const msg = err.message || String(err);
        if (!content && !reasoning) {
          mdEl.classList.remove("cursor");
          mdEl.innerHTML = `<div class="err-text">${esc(msg)}</div>`;
          state.messages.pop();
          state.streaming = null; updateSend();
          if (err.kind === "network") setBanner(msg, true);
          return;
        }
        toast(msg, true);
      }
    } finally {
      if (raf) cancelAnimationFrame(raf);
    }
    thinkOpen = false;
    asst.content = compose();
    mdEl.classList.remove("cursor");
    mdEl.innerHTML = renderMarkdown(asst.content);
    decorateCode(row);
    state.streaming = null;
    updateSend();
    if (usage && (usage.prompt_tokens || usage.total_tokens)) setUsage((usage.prompt_tokens || 0) + (usage.completion_tokens || 0) || usage.total_tokens, false);
    else setUsage(estimateTokens([...history, { content: asst.content }]), true);
    if (asst.content.trim()) {
      insertMessage(convId, "assistant", asst.content, model).catch((err) => toast("Couldn't save reply: " + err.message, true));
      bumpConversation(convId);
    }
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
    if (!baseUrl()) {
      state.models = [];
      setConn("none", "No rig connected");
      setBanner("Connect your rig: open Settings and paste the public URL of your LM Studio server.", false);
      renderModelList();
      return;
    }
    if (!quiet) setConn("warn", "Connecting…");
    try {
      state.models = (await listModels()).filter((m) => m.type !== "embedding");
      const loaded = state.models.filter((m) => m.loaded).length;
      setConn("ok", `Rig online · ${loaded} loaded`);
      setBanner("");
      if (!state.model || !state.models.some((m) => m.key === state.model)) {
        const pick = state.models.find((m) => m.key === state.settings.default_model) || state.models.find((m) => m.loaded) || null;
        setModel(pick ? pick.key : "", false);
      } else setModel(state.model, false);
    } catch (err) {
      setConn("err", "Rig offline");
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
      list.innerHTML = `<div class="menu-empty">${baseUrl() ? "No models found (or the rig is offline). Download a model in LM Studio, then Refresh." : "No rig connected yet. Open Settings to add your LM Studio server URL."}</div>`;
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
  function openSettings() {
    $("#set-url").value = state.settings.server_url || "";
    $("#set-token").value = state.settings.api_token || "";
    $("#set-system").value = state.settings.system_prompt || "";
    $("#set-temp").value = state.settings.temperature ?? 0.7;
    $("#temp-val").textContent = Number($("#set-temp").value).toFixed(2);
    setMsg($("#test-result"), "");
    show("#settings", true);
    closeSidebar();
  }
  $("#open-settings").addEventListener("click", openSettings);
  $("#settings-cancel").addEventListener("click", () => show("#settings", false));
  $("#settings").addEventListener("click", (e) => { if (e.target.id === "settings") show("#settings", false); });
  $("#set-temp").addEventListener("input", (e) => ($("#temp-val").textContent = Number(e.target.value).toFixed(2)));
  $("#test-conn").addEventListener("click", async () => {
    const saved = { ...state.settings };
    state.settings.server_url = $("#set-url").value;
    state.settings.api_token = $("#set-token").value;
    setMsg($("#test-result"), "Testing…");
    try {
      const models = await listModels();
      const loaded = models.filter((m) => m.loaded).length;
      setMsg($("#test-result"), `Connected ✓  Found ${models.length} model(s), ${loaded} loaded. API: ${state.apiVersion}.`, "ok");
    } catch (err) {
      setMsg($("#test-result"), err.message, "error");
    } finally { state.settings = saved; }
  });
  $("#settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await saveSettings({
        server_url: $("#set-url").value.trim(),
        api_token: $("#set-token").value.trim(),
        system_prompt: $("#set-system").value,
        temperature: Number($("#set-temp").value),
      });
      show("#settings", false);
      toast("Settings saved");
      refreshModels();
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
    if (state.streaming || window.Agent?.busy) { toast("Stop the current reply first", true); return; }
    state.mode = mode;
    safeStorage.setItem("lmw-mode", mode);
    document.body.classList.toggle("agent-mode", mode === "agent");
    document.querySelectorAll(".mode-tab").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
    $("#new-chat").innerHTML = `<span>＋</span> ${mode === "agent" ? "New task" : "New chat"}`;
    $("#chat-search").placeholder = mode === "agent" ? "Search tasks" : "Search chats";
    input.placeholder = mode === "agent" ? "Describe a task for the agent…" : "Message your model…";
    state.currentId = null;
    state.messages = [];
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
    updateConversation, bumpConversation, renderSidebar, updateSend, openSettings, openModelMenu, closeSidebar,
    get currentModel() { return state.models.find((m) => m.key === state.model) || null; },
  };

  // ---------- Boot ----------
  let enterApp = async function (user) {
    state.user = user;
    $("#user-email").textContent = user.email;
    show("#boot", false); show("#auth-view", false); show("#app-view", true);
    try {
      await loadSettings();
      await loadConversations();
    } catch (err) { setBanner(err.message, true); }
    setMode(state.mode);
    updateSend();
    refreshModels();
    window.Agent?.init();
  }
  let enterAuth = function () {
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
