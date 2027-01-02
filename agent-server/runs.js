// Rig-side runs: chat replies and agent tasks that keep going on the rig when the browser goes away.
// The site starts a run, then attaches (and re-attaches) to its event stream. Results are written to the
// user's Supabase account with the user's own access token (RLS applies; only the publishable key is used),
// and journaled under ~/.lmstudio-agent/runs/ so finished output survives a helper restart.
// Supabase tokens live in memory only: never written to disk, never logged.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { cleanEffort, applyEffort, stripRejectedEffort } from "./effort.js";
import { longFetch, describeUpstreamError } from "./http-agent.js";
import * as C from "./context-core.js";
import * as RP from "../roleplay-core.js";
import { toolPhase } from "./phases.js";
import { isPegError, retryTemp, isGptOss, withReplayReasoning, stripReplayReasoning, PEG_CHAT_MSG, PEG_AGENT_MSG } from "./recovery.js";

const MAX_ACTIVE = 4;                 // concurrent running/waiting runs
const MAX_EVENT_BYTES = 12_000_000;   // per run, in memory; beyond this live deltas stop being buffered
const MAX_TOOL_LIVE = 200_000;        // live tool output kept per call for replay
const KEEP_FINISHED_MS = 7 * 86400_000;
const KEEP_UNSYNCED_MS = 30 * 86400_000;
const MAX_FILES = 150;
const LIST_RECENT_MS = 24 * 3600_000;
const SUPA_URL_RE = process.env.LMW_TEST_SUPABASE === "1"
  ? /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i
  : /^https:\/\/[a-z0-9-]+\.supabase\.(co|in)$/i;
const ACTIVE = new Set(["running", "waiting"]);
// 1.7.4 (serverLoops): Continue runs on the rig too; same text the site uses for its in-tab Continue.
const CONTINUE_PROMPT = "Continue exactly where your previous reply stopped. Don't repeat anything you already wrote and don't add any introduction; just keep going.";
const joinGap = (base, next) => (/[.!?:;)\]"'`*]$/.test(base) && /^[A-Za-z0-9#*\-]/.test(next) ? " " : "");
const MAX_BLOB_BYTES = 24_000_000;    // screenshots kept in memory per run, served by id instead of inlined in the stream
// Never put model output or prompts in the console (someone at the rig could read it): only sizes.
const errShape = (t) => `${String(t || "").length} chars`;

const safeParse = (s) => { try { return typeof s === "string" ? JSON.parse(s || "{}") : s; } catch { return undefined; } };
const stripThink = (t) => String(t || "").replace(/<think>[\s\S]*?(<\/think>|$)/g, "").trim();
const rid = () => "call_" + crypto.randomBytes(5).toString("hex");

function jwtPayload(tok) {
  try { return JSON.parse(Buffer.from(String(tok).split(".")[1], "base64url").toString("utf8")); } catch { return null; }
}

function parseXmlCalls(text) {
  const calls = [];
  const re = /<tool_call>\s*([\s\S]*?)\s*(<\/tool_call>|$)/g;
  let m;
  const body = stripThink(text);
  while ((m = re.exec(body))) {
    if (!m[1].trim()) continue;
    const raw = m[1].trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
    const j = safeParse(raw);
    if (j && j.name) calls.push({ id: rid(), type: "function", function: { name: j.name, arguments: JSON.stringify(j.arguments ?? j.parameters ?? {}) } });
    else calls.push({ id: rid(), type: "function", function: { name: "__invalid__", arguments: raw } });
    if (!m[0].length) break;
  }
  return calls;
}

function estTokens(s) { return Math.max(0, Math.round(String(s || "").length / 4)); }
function fmtElapsed(ms) {
  const sec = Math.max(0, Math.round((ms || 0) / 1000));
  if (sec < 60) return sec + "s";
  return Math.floor(sec / 60) + "m " + String(sec % 60).padStart(2, "0") + "s";
}
function toolLabel(name, args = {}) {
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

function slimDisplay(d) {
  if (!d) return null;
  const o = {};
  if (d.diff) o.diff = d.diff.length > 60000 ? d.diff.slice(0, 60000) + "\n… (diff truncated)" : d.diff;
  if (d.exitCode !== undefined) o.exitCode = d.exitCode;
  if (d.image?.data && d.image.data.length < 400000) o.image = d.image;
  if (d.aiimage?.images) o.aiimage = d.aiimage;
  if (d.checklist) o.checklist = d.checklist;
  if (d.subtask) o.subtask = d.subtask;
  if (Array.isArray(d.searchResults)) o.searchResults = d.searchResults.slice(0, 12);
  return Object.keys(o).length ? o : null;
}


// Supabase error code + message only (never tokens or row contents).
async function supaDetail(res) {
  try {
    const t = await res.text();
    let j = null; try { j = JSON.parse(t); } catch {}
    const code = j?.code ? String(j.code) : "";
    const msg = j?.message || j?.msg || j?.error_description || j?.error || "";
    return [code, String(msg || "").replace(/\s+/g, " ").slice(0, 160)].filter(Boolean).join(": ");
  } catch { return ""; }
}

export class RunEngine {
  constructor({ cfg, dir, builtins, mcp, toolList, classifyCommand, log = console, keepAwake = null }) {
    Object.assign(this, { cfg, dir, builtins, mcp, toolList, classifyCommand, log, keepAwake });
    this.runs = new Map();
    this.sessions = new Map(); // userId -> { url, key, access, exp }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this._loadJournal();
  }

  // ---------- session (Supabase access token, memory only) ----------
  setSession(s) {
    if (!s || !s.accessToken || !s.supabaseUrl || !s.anonKey) return null;
    const url = String(s.supabaseUrl).replace(/\/+$/, "");
    if (!SUPA_URL_RE.test(url)) throw new Error("Supabase URL not allowed.");
    if (/^sb_secret_/i.test(s.anonKey) || /service_role/.test(JSON.stringify(jwtPayload(s.anonKey) || {}))) throw new Error("Only the publishable key may be sent to the helper.");
    const p = jwtPayload(s.accessToken);
    if (!p?.sub) throw new Error("Invalid access token.");
    const prev = this.sessions.get(p.sub);
    const refresh = s.refreshToken ? String(s.refreshToken) : (prev?.refresh || null);
    // Never let an older access token from a stale tab overwrite a session we just refreshed.
    if (!prev || (p.exp || 0) >= (prev.exp || 0)) {
      this.sessions.set(p.sub, { url, key: String(s.anonKey), access: String(s.accessToken), refresh, exp: p.exp || 0, rotated: false });
    } else if (refresh && !prev.refresh) {
      prev.refresh = refresh;
    }
    // A fresh token: flush anything that couldn't be saved earlier.
    for (const r of this.runs.values()) if (r.userId === p.sub && r.pendingSave.length) this._flush(r).catch(() => {});
    return p.sub;
  }
  sessionPublic(userId) {
    const s = this.sessions.get(userId);
    if (!s) return null;
    return { userId, accessToken: s.access, refreshToken: s.refresh || null, exp: s.exp || null, rotated: !!s.rotated };
  }
  // Refresh with the user's refresh token when the short-lived access token is expired and the
  // browser is away. The rotated refresh token is kept in memory only (never journaled) so the
  // site can pick it up on the next attach and stay signed in.
  async _ensureSession(userId) {
    const s = this.sessions.get(userId);
    if (!s) return null;
    if (!(s.exp && s.exp * 1000 < Date.now() + 20000)) return s;
    if (!s.refresh) return null;
    if (s.refreshing) {
      try { await s.refreshing; } catch { return null; }
      const cur = this.sessions.get(userId);
      return cur && !(cur.exp && cur.exp * 1000 < Date.now() + 5000) ? cur : null;
    }
    s.refreshing = this._refresh(s).finally(() => { s.refreshing = null; });
    try { await s.refreshing; } catch (e) {
      this.log.warn?.(`[runs] Supabase session refresh failed: ${e.message}`);
      return null;
    }
    return this.sessions.get(userId) || null;
  }
  // One refresh at a time per session (a refresh token can only be used once).
  async _refreshLocked(userId) {
    const s = this.sessions.get(userId);
    if (!s) throw new Error('no session');
    if (!s.refresh) throw new Error('no refresh token');
    if (!s.refreshing) s.refreshing = this._refresh(s).finally(() => { s.refreshing = null; });
    await s.refreshing;
  }
  _flushUser(userId) {
    for (const r of this.runs.values()) if (r.userId === userId && (r.pendingSave.length || r.pendingCkpts?.length || r.convPatch)) this._flush(r).catch(() => {});
  }
  async _refresh(s) {
    const res = await longFetch(s.url + "/auth/v1/token?grant_type=refresh_token", {
      method: "POST",
      headers: { apikey: s.key, Authorization: "Bearer " + s.key, "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: s.refresh }),
      signal: AbortSignal.timeout(15000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.access_token) throw new Error(`refresh failed ${res.status}`);
    const p = jwtPayload(j.access_token);
    s.access = j.access_token;
    if (j.refresh_token) s.refresh = j.refresh_token;
    s.exp = p?.exp || (Math.floor(Date.now() / 1000) + (Number(j.expires_in) || 3600));
    s.rotated = true;
    for (const [uid, x] of this.sessions) if (x === s) setTimeout(() => this._watchSession(uid), 0);
    this.log.info?.("[runs] refreshed the Supabase session (the site will pick up the new tokens when it reconnects)");
    // Queued rows are retried by the caller, the next save, a new session from the site, or the retry timer.
  }
  async _rest(userId, method, pathq, body, prefer, retried = false) {
    const s = await this._ensureSession(userId);
    if (!s) throw new Error("no-session");
    const res = await longFetch(s.url + "/rest/v1/" + pathq, {
      method,
      headers: { apikey: s.key, Authorization: "Bearer " + s.access, "Content-Type": "application/json", Prefer: prefer || "return=minimal" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      const detail = await supaDetail(res);
      const err = Object.assign(new Error(`supabase ${res.status} on ${String(pathq).split("?")[0]}${detail ? " (" + detail + ")" : ""}`), { status: res.status, detail });
      // 401, or a 403 that isn't an RLS denial, can be a token Supabase no longer accepts even though its exp
      // hasn't passed. Refresh once with the user's refresh token and retry.
      if (!retried && s.refresh && (res.status === 401 || (res.status === 403 && !/42501|row-level security/i.test(detail)))) {
        let ok = false;
        try { await this._refreshLocked(userId); ok = true; } catch (e) { this.log.warn?.(`[runs] Supabase session refresh failed: ${e.message}`); }
        if (ok) return this._rest(userId, method, pathq, body, prefer, true);
      }
      throw err;
    }
    return res;
  }

  // Pending rows are retried on the rig itself, so a reply isn't stuck until the browser comes back.
  _scheduleRetry() {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      let again = false;
      for (const r of this.runs.values()) {
        if (!r.pendingSave.length && !r.pendingCkpts?.length) continue;
        again = true;
        if (!r.userId || !this.sessions.get(r.userId)) continue;
        this._flush(r).catch(() => {});
      }
      if (again) this._scheduleRetry();
    }, this.retryMs || Number(process.env.LMW_RUNS_RETRY_MS) || 60_000);
    this.retryTimer.unref?.();
  }

  // ---------- persistence ----------
  _row(r, msg) {
    // Strictly increasing timestamps keep message order even if some rows are synced later by the site.
    let t = Date.now();
    if (t <= r.lastTs) t = r.lastTs + 1;
    r.lastTs = t;
    return {
      id: crypto.randomUUID(),
      conversation_id: r.convId,
      role: msg.role,
      content: msg.content || "",
      model: r.model || null,
      tool_calls: msg.tool_calls?.length ? msg.tool_calls : null,
      tool_call_id: msg.tool_call_id || null,
      name: msg.name || null,
      meta: msg.meta || null,
      created_at: new Date(t).toISOString(),
    };
  }
  async _save(r, msg) {
    const row = this._row(r, msg);
    msg.id = row.id; msg.created_at = row.created_at;
    r.pendingSave.push(row);
    await this._flush(r);
    return row;
  }
  async _flush(r) {
    if (r.flushing) return r.flushing;
    r.flushing = (async () => {
      while (r.pendingSave.length) {
        const batch = r.pendingSave.slice(0, 20);
        try { await this._rest(r.userId, "POST", "messages?on_conflict=id", batch, "resolution=ignore-duplicates,return=minimal"); }
        catch (e) {
          let why = e.message === "no-session" ? "messages: login session expired while the client was away; will retry when it reconnects or after a token refresh" : e.message;
          if (e.status === 403 && /42501|row-level security/i.test(e.detail || "")) why += "; the conversation may have been deleted, or it belongs to another account. The reply stays queued on the rig";
          else why += "; the reply stays queued on the rig and is retried";
          if (r.lastSaveWhy !== why) this.log.warn?.(`[runs] ${r.id} couldn't save to history: ${why}`);
          r.lastSaveWhy = why;
          this._scheduleRetry();
          break;
        }
        r.pendingSave.splice(0, batch.length);
        r.lastSaveWhy = null;
      }
      while (r.pendingCkpts?.length) {
        const cp = r.pendingCkpts[0];
        try { await this._rest(r.userId, "POST", "context_summaries?on_conflict=id", cp, "resolution=ignore-duplicates,return=minimal"); }
        catch { break; }
        r.pendingCkpts.shift();
        this._emit(r, "compact_saved", { id: cp.id });
      }
      while (r.pendingRpSave?.length) {
        const op = r.pendingRpSave[0];
        try {
          if (op.method === "PATCH") await this._rest(r.userId, "PATCH", `rp_messages?id=eq.${encodeURIComponent(op.id)}`, op.body);
          else await this._rest(r.userId, "POST", "rp_messages?on_conflict=id", op.body, "resolution=ignore-duplicates,return=minimal");
        } catch (e) {
          if (r.lastSaveWhy !== e.message) this.log.warn?.(`[runs] ${r.id} couldn't save roleplay reply: ${e.message}`);
          r.lastSaveWhy = e.message;
          this._scheduleRetry();
          break;
        }
        r.pendingRpSave.shift();
        r.lastSaveWhy = null;
      }
      if (r.convPatch && (await this._ensureSession(r.userId))) {
        const patch = r.convPatch;
        const tbl = r.kind === "roleplay" ? "rp_chats" : "conversations";
        try { await this._rest(r.userId, "PATCH", `${tbl}?id=eq.${encodeURIComponent(r.convId)}`, patch); if (r.convPatch === patch) r.convPatch = null; } catch {}
      }
      this._journal(r, true);
    })().finally(() => { r.flushing = null; });
    return r.flushing;
  }
  async _patchConv(r, patch) {
    r.convPatch = { ...(r.convPatch || {}), ...patch };
    await this._flush(r);
  }

  // ---------- events ----------
  _emit(r, type, data = {}, { live = false } = {}) {
    if (type !== "delta" && type !== "adelta") this._flushDelta(r);
    const ev = { seq: ++r.seq, type, data, t: Date.now() };
    const size = JSON.stringify(data).length;
    if (!live || r.bytes + size < MAX_EVENT_BYTES) { r.events.push(ev); r.bytes += size; }
    else r.truncated = true;
    r.updatedAt = ev.t;
    for (const sub of r.subs) sub(ev);
    if (!live) this._journal(r);
    if (type !== "delta" && type !== "adelta" && type !== "tout") this._watchSoon();
    return ev;
  }
  // Coalesce token deltas so replay stays small (~12 events/s).
  _delta(r, type, add) {
    const d = (r.deltaBuf ||= { type, content: "", reasoning: "" });
    if (d.type !== type) { this._flushDelta(r); return this._delta(r, type, add); }
    d.content += add.content || ""; d.reasoning += add.reasoning || "";
    if (add.pending) d.pending = add.pending;
    if (!r.deltaTimer) r.deltaTimer = setTimeout(() => this._flushDelta(r), 80);
  }
  _flushDelta(r) {
    clearTimeout(r.deltaTimer); r.deltaTimer = null;
    const d = r.deltaBuf; r.deltaBuf = null;
    if (!d || (!d.content && !d.reasoning && !d.pending)) return;
    const data = { content: d.content, reasoning: d.reasoning };
    if (d.pending) data.pending = d.pending;
    this._emit(r, d.type, data, { live: true });
  }
  _setStatus(r, status) {
    if (r.status === status) return;
    r.status = status;
    this._emit(r, "status", { status });
    this._journal(r, true);
  }

  // ---------- journal ----------
  _file(id) { return path.join(this.dir, id.replace(/[^\w-]/g, "") + ".json"); }
  _journal(r, now = false) {
    if (now) { clearTimeout(r.jTimer); r.jTimer = null; return this._writeJournal(r); }
    if (!r.jTimer) r.jTimer = setTimeout(() => { r.jTimer = null; this._writeJournal(r); }, 1000);
  }
  _writeJournal(r) {
    const partial = r.partial ? { ...r.partial } : null;
    const data = {
      v: 1, id: r.id, convId: r.convId, kind: r.kind, userId: r.userId, model: r.model, status: r.status,
      createdAt: r.createdAt, updatedAt: r.updatedAt, endedAt: r.endedAt || null, seq: r.seq, lastTs: r.lastTs,
      init: r.init, pendingSave: r.pendingSave, pendingCkpts: r.pendingCkpts || [], convPatch: r.convPatch || null, partial,
      stage: r.stage || null, stageExtra: r.stageExtra || {}, progress: r.progress || null,
      // Live token/output deltas are dropped: the final messages carry the full text.
      events: r.events.filter((e) => e.type !== "delta" && e.type !== "adelta" && e.type !== "tout"),
    };
    try {
      const f = this._file(r.id);
      const vault = this.hooks?.vault;
      if (vault?.active?.()) {
        // Privacy Lock is on: the journal (prompts, replies, queued rows) is sealed with the vault's public key.
        const sealed = vault.sealBuffer(Buffer.from(JSON.stringify(data), "utf8"));
        const sf = f + ".sealed", tmp = sf + ".tmp";
        fs.writeFileSync(tmp, sealed, { mode: 0o600 });
        fs.renameSync(tmp, sf);
        try { fs.unlinkSync(f); } catch {}
        return;
      }
      const tmp = f + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, f);
      try { fs.unlinkSync(f + ".sealed"); } catch {}
    } catch (e) { this.log.warn?.(`[runs] journal write failed: ${e.message}`); }
  }
  // Called once the vault exists. Loads sealed journals (encrypted mode can open them with the rig's local key;
  // password mode waits until the user unlocks Privacy Lock, see loadSealedJournals).
  async attachVault(vault) {
    this.hooks = { ...(this.hooks || {}), vault };
    await this.loadSealedJournals("");
    // Re-seal plaintext journals left from before Privacy Lock was turned on.
    if (vault?.active?.()) for (const r of this.runs.values()) this._journal(r, true);
  }
  async loadSealedJournals(secret = "") {
    const vault = this.hooks?.vault;
    if (!vault) return 0;
    let files = [];
    try { files = fs.readdirSync(this.dir).filter((f) => f.endsWith(".json.sealed")); } catch { return 0; }
    let n = 0;
    for (const f of files) {
      const full = path.join(this.dir, f);
      let j;
      try {
        const plain = await vault.openBuffer(fs.readFileSync(full), secret);
        j = JSON.parse(Buffer.from(plain).toString("utf8"));
      } catch { continue; } // locked: keep the sealed file and try again after unlock
      const age = Date.now() - (j.updatedAt || 0);
      if ((!j.pendingSave?.length && age > KEEP_FINISHED_MS) || age > KEEP_UNSYNCED_MS) { try { fs.unlinkSync(full); } catch {} continue; }
      if (this.runs.has(j.id)) continue;
      this._restoreJournal(j);
      n++;
    }
    if (n) {
      for (const r of this.runs.values()) if (r.pendingSave.length || r.pendingCkpts?.length) this._flush(r).catch(() => {});
      this._scheduleRetry();
    }
    return n;
  }
  _loadJournal() {
    let files = [];
    try { files = fs.readdirSync(this.dir).filter((f) => f.endsWith(".json")); } catch { return; }
    const now = Date.now();
    const loaded = [];
    for (const f of files) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(this.dir, f), "utf8"));
        const age = now - (j.updatedAt || 0);
        if ((!j.pendingSave?.length && age > KEEP_FINISHED_MS) || age > KEEP_UNSYNCED_MS) { fs.unlinkSync(path.join(this.dir, f)); continue; }
        loaded.push(j);
      } catch { try { fs.unlinkSync(path.join(this.dir, f)); } catch {} }
    }
    loaded.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    for (const j of loaded.slice(MAX_FILES)) try { fs.unlinkSync(this._file(j.id)); } catch {}
    for (const j of loaded.slice(0, MAX_FILES)) this._restoreJournal(j);
  }
  _restoreJournal(j) {
    {
      const r = this._newRun({ id: j.id, convId: j.convId, kind: j.kind, userId: j.userId, model: j.model, init: j.init });
      Object.assign(r, { status: j.status, createdAt: j.createdAt, updatedAt: j.updatedAt, endedAt: j.endedAt, seq: j.seq || 0, lastTs: j.lastTs || 0, pendingSave: j.pendingSave || [], pendingCkpts: j.pendingCkpts || [], convPatch: j.convPatch || null, events: j.events || [], stage: j.stage || null, stageExtra: j.stageExtra || {}, progress: j.progress || null });
      this.runs.set(r.id, r);
      if (ACTIVE.has(r.status)) {
        // The helper stopped mid-run. Keep whatever text was generated, mark it interrupted.
        const p = j.partial;
        if (p && (p.content || p.reasoning)) {
          const content = (p.reasoning ? `<think>${p.reasoning}</think>\n\n` : "") + (p.content || "") + "\n\n_(Interrupted: the rig helper stopped.)_";
          const msg = { role: "assistant", content, tool_calls: null };
          r.pendingSave.push(this._row(r, msg));
          this._emit(r, r.kind === "chat" ? "cmsg" : "amsg", { msg, interrupted: true });
        }
        this._emit(r, "notice", { kind: "interrupted", text: "The rig helper stopped while this was running (it was restarted or the PC went to sleep).", actions: r.kind === "agent" ? ["resume"] : [] });
        r.status = "interrupted"; r.endedAt = Date.now();
        r.convPatch = { ...(r.convPatch || {}), run_status: "error", unseen: true };
        this._emit(r, "end", { status: "interrupted" });
        this._journal(r, true);
      }
    }
  }

  // ---------- public API ----------
  _newRun({ id, convId, kind, userId, model, init }) {
    return {
      id: id || crypto.randomUUID(), convId, kind, userId, model, init,
      status: "running", createdAt: Date.now(), updatedAt: Date.now(), endedAt: null,
      events: [], seq: 0, bytes: 0, subs: new Set(), pendingSave: [], pendingCkpts: [], convPatch: null, lastTs: 0,
      approvals: new Map(), stopRequested: false, ctrl: null, partial: null,
      stage: "thinking", stageExtra: {}, progress: null, gen: null,
    };
  }
  summary(r) {
    return {
      id: r.id, convId: r.convId, kind: r.kind, status: r.status, model: r.model,
      createdAt: r.createdAt, updatedAt: r.updatedAt, endedAt: r.endedAt, seq: r.seq,
      unsynced: r.pendingSave.length + (r.pendingCkpts?.length || 0), waitingFor: [...r.approvals.keys()],
      stage: r.stage || null, progress: r.progress || null, phase: r.phase || null,
    };
  }
  list(userId) {
    const now = Date.now();
    return [...this.runs.values()]
      .filter((r) => (!userId || !r.userId || r.userId === userId) && (ACTIVE.has(r.status) || r.pendingSave.length || r.pendingCkpts?.length || now - r.updatedAt < LIST_RECENT_MS))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 60)
      .map((r) => this.summary(r));
  }
  get(id) { return this.runs.get(id) || null; }
  // ---------- 1.7.4: push instead of poll ----------
  // One light stream per signed-in page: the run list is pushed when something that matters changes (status,
  // stage, phase, approvals, unsynced rows), plus refreshed Supabase tokens. Replaces the site's 4-15 s polling.
  watch(userId, fn) {
    this.watchers ||= new Set();
    const w = { userId: userId || null, fn, key: "" };
    this.watchers.add(w);
    const sess = userId ? this.sessionPublic(userId) : null;
    if (sess?.rotated) { try { fn({ type: "session", session: sess }); } catch {} }
    this._watchPush(w, true);
    return () => this.watchers.delete(w);
  }
  _watchKey(list) { return JSON.stringify(list.map((s) => [s.id, s.status, s.unsynced, s.waitingFor, s.stage, s.phase?.kind, s.phase?.label])); }
  _watchPush(w, force = false) {
    const list = this.list(w.userId), k = this._watchKey(list);
    if (!force && k === w.key) return;
    w.key = k;
    try { w.fn({ type: "runs", runs: list }); } catch {}
  }
  _watchSoon() {
    if (!this.watchers?.size || this.watchT) return;
    this.watchT = setTimeout(() => { this.watchT = null; for (const w of this.watchers) this._watchPush(w); }, 700);
  }
  _watchSession(userId) {
    const sess = this.sessionPublic(userId);
    if (!sess || !this.watchers) return;
    for (const w of this.watchers) if (w.userId === userId) { try { w.fn({ type: "session", session: sess }); } catch {} }
  }
  // Screenshots from tools: kept in memory and fetched by id (GET /api/runs/:id/blob/:n) only when shown.
  _putBlob(r, img) {
    r.blobs ||= []; r.blobBytes ||= 0;
    const data = Buffer.from(String(img.data || "").replace(/\s+/g, ""), "base64");
    r.blobs.push({ mime: /^image\/[a-z0-9.+-]+$/i.test(img.mime || "") ? img.mime : "image/png", data });
    r.blobBytes += data.length;
    for (let i = 0; r.blobBytes > MAX_BLOB_BYTES && i < r.blobs.length - 1; i++) { if (r.blobs[i]?.data) { r.blobBytes -= r.blobs[i].data.length; r.blobs[i] = null; } }
    return { ref: `/api/runs/${r.id}/blob/${r.blobs.length - 1}`, mime: r.blobs[r.blobs.length - 1].mime, bytes: data.length };
  }
  blob(id, n) { const b = this.runs.get(id)?.blobs?.[n]; return b && b.data ? b : null; }
  pending(id) { const r = this.runs.get(id); return r ? r.pendingSave : null; }
  markSynced(id, ids) {
    const r = this.runs.get(id);
    if (!r) return 0;
    const set = new Set(ids || r.pendingSave.map((x) => x.id));
    const before = r.pendingSave.length;
    r.pendingSave = r.pendingSave.filter((x) => !set.has(x.id));
    if (!Array.isArray(ids)) r.convPatch = null;
    this._journal(r, true);
    this._watchSoon();
    return before - r.pendingSave.length;
  }

  start(body, { vaultSecret = "" } = {}) {
    const kind = body.kind === "agent" ? "agent" : body.kind === "chat" ? "chat" : body.kind === "roleplay" ? "roleplay" : null;
    if (!kind) throw Object.assign(new Error('kind must be "chat", "agent", or "roleplay"'), { status: 400 });
    if (!body.convId || !/^[0-9a-f-]{36}$/i.test(body.convId)) throw Object.assign(new Error("convId is required"), { status: 400 });
    if (!body.model) throw Object.assign(new Error("model is required"), { status: 400 });
    // The site's queue re-sends a message after a dropped connection; the same clientId gets the run it already started.
    const cid = typeof body.clientId === "string" && /^[\w-]{8,64}$/.test(body.clientId) ? body.clientId : null;
    if (cid) { const dup = [...this.runs.values()].find((r) => r.opts?.clientId === cid && r.convId === body.convId); if (dup) return { ...this.summary(dup), deduped: true }; }
    const active = [...this.runs.values()].filter((r) => ACTIVE.has(r.status));
    // Roleplay replies for the same chat are serialized by _rpAcquire (one LM job at a time).
    // A second roleplay start waits its turn instead of failing with 409. Chat/agent still reject a collision.
    if (active.some((r) => r.convId === body.convId)) {
      const blockers = active.filter((r) => r.convId === body.convId);
      const roleplayQueue = kind === "roleplay" && blockers.every((b) => b.kind === "roleplay");
      if (!roleplayQueue) throw Object.assign(new Error("This conversation already has a run in progress."), { status: 409 });
    }
    if (active.length >= MAX_ACTIVE) throw Object.assign(new Error(`The rig is already running ${MAX_ACTIVE} prompts. Wait for one to finish or stop one.`), { status: 429 });
    let userId = null;
    if (body.session) { try { userId = this.setSession(body.session); } catch (e) { throw Object.assign(e, { status: 400 }); } }
    const init = kind === "chat"
      ? { history: (body.display || []).slice(-400) }
      : { history: (body.history || []).slice(-2000) };
    let cont = null;
    if (kind === "chat" && body.cont && typeof body.cont === "object") {
      const cid2 = String(body.cont.id || ""), base = String(body.cont.base ?? "");
      if (!/^[0-9a-f-]{36}$/i.test(cid2)) throw Object.assign(new Error("cont.id is required"), { status: 400 });
      if (base.length > 4_000_000) throw Object.assign(new Error("cont.base is too large"), { status: 413 });
      cont = { id: cid2, base, prompt: typeof body.cont.prompt === "string" && body.cont.prompt.trim() && body.cont.prompt.length < 2000 ? body.cont.prompt : CONTINUE_PROMPT };
    }
    const r = this._newRun({ convId: body.convId, kind, userId, model: String(body.model), init });
    r.opts = body;
    r.vaultSecret = vaultSecret || "";
    r.cont = cont;
    r.effort = cleanEffort(body.effort);
    r.ctx = this._ctxInit(body);
    if (kind === "chat") r.thread = Array.isArray(body.thread) ? body.thread.slice(-5000).map((m) => ({ id: m.id || null, role: m.role, content: m.content || "", created_at: m.created_at || null })) : null;
    // Order after the site's own last row (DB clock), even if the rig clock lags behind.
    { const at = Date.parse(body.afterTs || ""); if (Number.isFinite(at)) r.lastTs = at; }
    this.runs.set(r.id, r);
    this._emit(r, "init", { kind, convId: r.convId, model: r.model, startedAt: r.createdAt, history: init.history, stage: "thinking", ...(body.lite ? { lite: true } : {}), ...(cont ? { cont: { id: cont.id } } : {}) });
    this._emit(r, "status", { status: "running" });
    this._phase(r, "queued", "Queued", { detail: "accepted by the rig" });
    this._stage(r, "thinking");
    this._startStageTick(r);
    this._patchConv(r, { run_status: "running", unseen: false }).catch(() => {});
    // Keep the PC awake until the run has ended (done, error, stopped or the stop-everything button).
    const awake = this.keepAwake?.acquire(kind === "agent" ? "agent task" : "chat reply") || (() => {});
    const job = kind === "chat" ? this._runChat(r) : kind === "roleplay" ? this._runRoleplay(r) : this._runAgent(r);
    job.then(awake, awake);
    job.catch((e) => {
      const why = describeUpstreamError(e) || e.message || String(e);
      this.log.warn?.(`[runs] ${r.id} ended abnormally: ${why}`);
      this._emit(r, "error", { message: why });
      this._stage(r, "error", { message: why });
      return this._finish(r, "error");
    });
    this._prune();
    return this.summary(r);
  }
  subscribe(id, after, fn) {
    const r = this.runs.get(id);
    if (!r) return null;
    for (const ev of r.events) if (ev.seq > after) fn(ev);
    // A run restored from the journal has no live deltas; the final messages are already in its events.
    if (!ACTIVE.has(r.status)) return () => {};
    r.subs.add(fn);
    return () => r.subs.delete(fn);
  }
  // v2.8.0: a queued user message asks the follow-up chain to end after the current reply.
  interruptFollowUps(id) {
    const r = this.get(id);
    if (!r || r.kind !== "roleplay") return false;
    r.rpFollowupInterrupt = true;
    return true;
  }

  stop(id) {
    const r = this.runs.get(id);
    if (!r || !ACTIVE.has(r.status)) return false;
    r.stopRequested = true;
    for (const [, res] of r.approvals) res({ ok: false, stopped: true });
    r.ctrl?.abort();
    if (r.kind === "roleplay" && r.convId && this.rpSched) {
      const s = this.rpSched.get(String(r.convId));
      if (s) {
        // Drop queued chain turns waiting behind this one; keep story updates for a later slot.
        const keep = [];
        for (const w of s.waiters) { if (w.r !== r) { w.r.stopRequested = true; w.resolve(); } }
        s.waiters = keep;
        if (r.bgSlotJob) { r.bgSlotJob.cancelled = true; try { r.bgSlotJob.ctrl?.abort(); } catch {} }
        if (s.bgRunning) { s.bgRunning.cancelled = true; try { s.bgRunning.ctrl?.abort(); } catch {} if (!s.bg) s.bg = s.bgRunning.payload; }
      }
    }
    try { this.hooks?.onStopRun?.(id); } catch {}
    return true;
  }
  approve(id, callId, ok, always) {
    const r = this.runs.get(id);
    const res = r?.approvals.get(callId);
    if (!res) return false;
    res({ ok: !!ok, always: !!always });
    return true;
  }
  // Thinking → Working → Reviewing (plus waiting / error). Throttled so a reload still sees the current stage.
  _stageText(r) {
    const st = r.stage, e = r.stageExtra || {};
    const elapsed = fmtElapsed(Date.now() - (r.createdAt || Date.now()));
    if (st === "waiting") return "Waiting for your approval";
    if (st === "error") return e.message ? String(e.message).slice(0, 160) : "Something went wrong";
    if (st === "thinking") {
      const rt = e.reasoningTokens || 0;
      const eff = r.effort?.label ? ` (${r.effort.label})` : "";
      return rt ? `Thinking${eff}… ${elapsed} · ${rt} reasoning token${rt === 1 ? "" : "s"}` : `Thinking${eff}… ${elapsed}`;
    }
    if (st === "reviewing") return e.reviewText || "Reviewing…";
    if (st === "compacting") return e.reviewText || "Compacting earlier messages…";
    const step = e.step && e.maxSteps ? `Step ${e.step}/${e.maxSteps} · ` : "";
    if (e.toolLabel) return step + e.toolLabel;
    const tok = e.tokens || 0;
    const tps = e.tps || 0;
    let t = (step || "") + "Writing…";
    if (tok) t += ` ${tok} token${tok === 1 ? "" : "s"}`;
    if (tps) t += ` · ${tps} tok/s`;
    if (r.kind !== "agent") t += ` · ${elapsed}`;
    return t;
  }
  _stagePayload(r) {
    const e = r.stageExtra || {};
    return { stage: r.stage, text: this._stageText(r), tokens: e.tokens || 0, reasoningTokens: e.reasoningTokens || 0, tps: e.tps || 0, step: e.step || 0, maxSteps: e.maxSteps || 0, toolLabel: e.toolLabel || "", elapsedMs: Date.now() - (r.createdAt || Date.now()) };
  }
  _stage(r, stage, extra = {}) {
    if (stage) r.stage = stage;
    r.stageExtra = { ...(r.stageExtra || {}), ...extra };
    if (stage !== "working") r.stageExtra.toolLabel = extra.toolLabel || (stage === "working" ? (r.stageExtra.toolLabel || "") : "");
    const payload = this._stagePayload(r);
    r.progress = payload;
    const now = Date.now();
    const same = r.lastStageEv && r.lastStageEv.stage === payload.stage && r.lastStageEv.text === payload.text;
    if (same && now - (r.lastStageAt || 0) < 400) return;
    r.lastStageAt = now;
    r.lastStageEv = { stage: payload.stage, text: payload.text };
    this._emit(r, "stage", payload);
  }
  // Real, discrete things the run is doing (see phases.js). Sent as "phase" events (replayed on reconnect); counters live in "stage" events.
  _phase(r, kind, label, extra = {}) {
    const cur = r.phase, detail = extra.detail ?? "";
    const same = cur && cur.kind === kind && cur.label === label && (cur.callId || null) === (extra.callId || null);
    if (same) {
      if (cur.detail === detail && cur.pct === extra.pct && cur.attempt === extra.attempt) return;
      const now = Date.now();
      const jump = cur.attempt !== extra.attempt || (extra.pct != null && (cur.pct == null || Math.abs(extra.pct - cur.pct) >= 5));
      if (!jump && now - (r.phaseAt || 0) < 400) return; // coalesce rapid detail/percent updates
      r.phaseAt = now; r.phase = { ...cur, ...extra, detail };
      return this._emit(r, "phase", { ...r.phase, update: true });
    }
    r.phaseAt = Date.now();
    r.phase = { kind, label, ...extra, detail };
    this._emit(r, "phase", { ...r.phase });
  }
  _toolPhase(r, name, args, callId) { const t = toolPhase(name, args); this._phase(r, t.kind, t.label, { detail: t.detail, callId, tool: name }); }
  // Is the model loaded in LM Studio? null when unknown (then nothing is claimed).
  async _modelLoaded(model) {
    const base = this.cfg.lmstudioUrl.replace(/\/+$/, ""), headers = {};
    if (this.cfg.lmstudioToken) headers.Authorization = "Bearer " + this.cfg.lmstudioToken;
    for (const p of ["/api/v1/models", "/api/v0/models"]) {
      try {
        const res = await longFetch(base + p, { headers, signal: AbortSignal.timeout(2500) });
        if (!res.ok) continue;
        const j = await res.json();
        const list = j.models || j.data || [];
        const m = list.find((x) => (x.key || x.id) === model);
        if (!m) continue;
        if (Array.isArray(m.loaded_instances)) return m.loaded_instances.length > 0;
        if (typeof m.state === "string") return m.state === "loaded";
      } catch {}
    }
    return null;
  }
  // v2.11.1: the context length the model is actually LOADED with (prefer loaded over max).
  async _loadedContextLength(model) {
    if (!model) return 0;
    this._ctxLenCache = this._ctxLenCache || new Map();
    const hit = this._ctxLenCache.get(model);
    if (hit && Date.now() - hit.at < 60000) return hit.len;
    const base = this.cfg.lmstudioUrl.replace(/\/+$/, ""), headers = {};
    if (this.cfg.lmstudioToken) headers.Authorization = "Bearer " + this.cfg.lmstudioToken;
    let len = 0;
    for (const p of ["/api/v1/models", "/api/v0/models"]) {
      try {
        const res = await longFetch(base + p, { headers, signal: AbortSignal.timeout(3000) });
        if (!res.ok) continue;
        const j = await res.json();
        const list = j.models || j.data || [];
        const m = list.find((x) => (x.key || x.id) === model) || list.find((x) => (x.loaded_instances || []).some((i) => i.id === model));
        if (!m) continue;
        const inst = (m.loaded_instances || []).find((i) => i.id === model) || (m.loaded_instances || [])[0];
        len = Number(inst?.config?.context_length) || Number(m.loaded_context_length) || 0;
        if (!len && m.state !== "not-loaded") len = Number(m.max_context_length) || 0;
        if (len) break;
      } catch {}
    }
    if (len) this._ctxLenCache.set(model, { len, at: Date.now() });
    return len;
  }
  // Called as a model request goes out: Loading model (when LM Studio doesn't have it in memory yet) or Processing prompt.
  async _announceCall(r, body) {
    if (r.stopRequested) return;
    const tok = Math.round((JSON.stringify(body.messages || []).length + JSON.stringify(body.tools || []).length) / 4);
    r.promptTokens = tok;
    if (r.retryInfo && (r.phase?.kind === "retry" || r.phase?.kind === "texttools")) return; // keep showing the retry until output arrives
    if (!r.modelChecked) {
      r.modelChecked = true;
      if (await this._modelLoaded(r.model) === false) r.loadingModel = true;
    }
    if (r.stopRequested) return;
    if (r.loadingModel) this._phase(r, "loading", "Loading model", { detail: r.model });
    else this._phase(r, "prompt", "Processing prompt", { detail: `~${tok.toLocaleString("en-US")} tokens`, tokens: tok });
  }
  _trackDelta(r, content, reasoning) {
    const g = r.gen || (r.gen = { content: "", reasoning: "", contentAt: 0 });
    if (reasoning) g.reasoning += reasoning;
    if (content) { g.content += content; if (!g.contentAt) g.contentAt = Date.now(); }
    const tokens = estTokens(g.content), reasoningTokens = estTokens(g.reasoning);
    const dt = g.contentAt ? (Date.now() - g.contentAt) / 1000 : 0;
    const tps = tokens && dt > 0.4 ? Math.max(1, Math.round(tokens / dt)) : 0;
    const extra = { tokens, reasoningTokens, tps };
    if (content || reasoning) r.retryInfo = null;
    if (content) this._phase(r, "writing", "Writing");
    else if (reasoning && r.phase?.kind !== "writing") this._phase(r, "thinking", "Thinking");
    if (content) this._stage(r, "working", { ...extra, toolLabel: "" });
    else if (reasoning && r.stage === "thinking") this._stage(r, "thinking", extra);
    else if (reasoning && r.stage === "reviewing") this._stage(r, "reviewing", extra);
    else this._stage(r, r.stage || "thinking", extra);
  }
  _startStageTick(r) {
    this._stopStageTick(r);
    r.stageTimer = setInterval(() => { if (ACTIVE.has(r.status)) this._stage(r, r.stage); else this._stopStageTick(r); }, 1000);
  }
  _stopStageTick(r) { if (r.stageTimer) { clearInterval(r.stageTimer); r.stageTimer = null; } }

  _prune() {
    const fin = [...this.runs.values()].filter((r) => !ACTIVE.has(r.status) && !r.pendingSave.length).sort((a, b) => b.updatedAt - a.updatedAt);
    for (const r of fin.slice(MAX_FILES)) { this.runs.delete(r.id); try { fs.unlinkSync(this._file(r.id)); } catch {} try { fs.unlinkSync(this._file(r.id) + ".sealed"); } catch {} }
  }
  async _finish(r, status) {
    if (!ACTIVE.has(r.status)) return;
    if (r.kind === "roleplay") this._rpRelease(r);
    this._stopStageTick(r);
    this._flushDelta(r);
    r.partial = null;
    r.endedAt = Date.now();
    const runStatus = status === "done" ? "done" : status === "stopped" ? null : "error";
    // Save the conversation flags before announcing the end, so a watching site can clear "unseen" after.
    await this._patchConv(r, { run_status: runStatus, unseen: status === "done" || status === "error" }).catch(() => {});
    r.status = status;
    this._phase(r, status === "done" ? "done" : status === "stopped" ? "stopped" : "error", status === "done" ? "Done" : status === "stopped" ? "Stopped" : "Error", { detail: status === "error" ? String(r.stageExtra?.message || "").slice(0, 160) : "", ms: r.endedAt - (r.createdAt || r.endedAt) });
    this._emit(r, "status", { status });
    this._emit(r, "end", { status, unsynced: r.pendingSave.length });
    r.subs.clear();
    this._journal(r, true);
  }

  // ---------- LM Studio ----------
  async _stream(r, body, onDelta) {
    const rpTemplate = ((r.kind === "roleplay" || !!body?._rpTemplate) && Array.isArray(body?.messages));
    const rpOriginal = rpTemplate ? (body._rpTemplate?.original ?? body.messages) : null;
    const rpModel = body?.model || r.model;
    const rpRetry = (baseBody) => {
      RP.rememberStrictChatModel(rpModel);
      this.log.warn?.("[runs] " + r.id + " LM Studio chat template rejected message roles; retrying with strict roles");
      return this._stream(r, {
        ...baseBody,
        messages: RP.normalizeChatMessages(rpOriginal, { strict: true }),
        _rpTemplate: { original: rpOriginal, retried: true },
      }, onDelta);
    };
    if (rpTemplate) {
      const retried = !!body._rpTemplate?.retried;
      body = {
        ...body,
        messages: RP.normalizeChatMessages(rpOriginal, { strict: retried || RP.isStrictChatModel(rpModel) }),
        _rpTemplate: { original: rpOriginal, retried },
      };
    }
    const ctrl = new AbortController();
    r.ctrl = ctrl;
    if (r.stopRequested) ctrl.abort();
    if (!body._effortRetried && !body._replayRetried) await this._announceCall(r, body);
    const headers = { "Content-Type": "application/json" };
    if (this.cfg.lmstudioToken) headers.Authorization = "Bearer " + this.cfg.lmstudioToken;
    let res;
    try {
      res = await longFetch(this.cfg.lmstudioUrl.replace(/\/+$/, "") + "/v1/chat/completions", { method: "POST", headers, body: JSON.stringify(Object.fromEntries(Object.entries(body).filter(([k]) => k !== "_effortRetried" && k !== "_replayRetried" && k !== "_visionRetried" && k !== "_rpTemplate"))), signal: ctrl.signal });
    } catch (e) {
      if (e.name === "AbortError") throw e;
      const why = describeUpstreamError(e) || e.message;
      this.log.warn?.(`[runs] ${r.id} LM Studio request failed: ${why}`);
      throw new Error(`The helper couldn't reach LM Studio at ${this.cfg.lmstudioUrl}: ${why}. Is LM Studio's server running?`);
    }
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      let msg = t;
      try { const j = JSON.parse(t); msg = j.error?.message || j.error || j.message || t; } catch {}
      if (rpTemplate && !body._rpTemplate.retried && !r.stopRequested && !ctrl.signal.aborted && (RP.isChatTemplateRoleError(msg) || RP.isChatTemplateRoleError(t))) {
        return rpRetry(body);
      }
      // The loaded model refused the effort setting: carry on at the model's default instead of failing the run.
      const lighter = !body._effortRetried && res.status >= 400 && res.status < 500 ? stripRejectedEffort(body, msg) : null;
      if (lighter) {
        this.log.warn?.(`[runs] ${r.id} LM Studio rejected the effort setting (${String(msg).slice(0, 120)}); retrying without it`);
        this._emit(r, "notice", { text: "This model didn't accept the effort setting, so it ran at its default." });
        return this._stream(r, { ...lighter, _effortRetried: true }, onDelta);
      }
      const replayless = res.status >= 400 && res.status < 500 && !body._replayRetried && /reasoning|unknown|unrecogni|additional|unexpected|invalid/i.test(String(msg)) ? stripReplayReasoning(body) : null;
      if (replayless) {
        this.log.warn?.(`[runs] ${r.id} LM Studio rejected the replayed reasoning fields (${String(msg).slice(0, 120)}); retrying without them`);
        return this._stream(r, { ...replayless, _replayRetried: true }, onDelta);
      }
      if (!body._visionRetried && res.status >= 400 && res.status < 500 && C.hasImageUrls(body.messages) && C.isVisionRejectError(msg)) {
        this.log.warn?.(`[runs] ${r.id} loaded model does not support vision inputs (${String(msg).slice(0, 120)}); retrying with text-only reference context`);
        this._emit(r, "notice", { text: "This model doesn't support vision inputs — reference images were sent as text context instead." });
        return this._stream(r, { ...body, messages: C.stripImageUrls(body.messages), _visionRetried: true,
          ...(rpTemplate ? { _rpTemplate: { ...body._rpTemplate, original: C.stripImageUrls(rpOriginal) } } : {}) }, onDelta);
      }
      if (isPegError(msg)) { this.log.warn?.(`[runs] ${r.id} LM Studio output-format error (HTTP ${res.status}, ${errShape(msg)})`); throw Object.assign(new Error(`The model returned an error: ${String(msg).slice(0, 500)}`), { peg: true, raw: String(msg) }); }
      throw new Error(`The model returned an error: ${String(msg).slice(0, 500) || res.status}`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "", usage = null, retryTemplate = false, emittedDelta = false;
    try {
      streamLoop: for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") continue;
          const j = safeParse(data);
          if (!j) {
            if (isPegError(data)) { this.log.warn?.(`[runs] ${r.id} LM Studio output-format error (in stream, ${errShape(data)})`); throw Object.assign(new Error(data.slice(0, 500)), { peg: true, raw: data }); }
            continue;
          }
          const inBand = j.error || (Number(j.code) >= 400 && j.message ? j : null);
          if (inBand && rpTemplate && !body._rpTemplate.retried && !emittedDelta && !r.stopRequested && !ctrl.signal.aborted && RP.isChatTemplateRoleError(inBand)) {
            retryTemplate = true;
            try { await reader.cancel(); } catch {}
            break streamLoop;
          }
          if (inBand) {
            const raw = JSON.stringify(inBand);
            const em = inBand.message || String(inBand);
            if (isPegError(raw)) { this.log.warn?.(`[runs] ${r.id} LM Studio output-format error (in stream, ${errShape(raw)})`); throw Object.assign(new Error(em), { peg: true, raw }); }
            throw new Error(em);
          }
          if (j.usage) usage = j.usage;
          if (j.choices?.length) r.loadingModel = false;
          // Progress LM Studio / llama.cpp may report while loading or reading the prompt (shown as a percentage when present).
          const pp = j.prompt_progress, lp = j.load_progress ?? j.model_load_progress;
          if (pp && Number(pp.total) > 0 && (r.phase?.kind === "prompt" || r.phase?.kind === "loading")) this._phase(r, "prompt", "Processing prompt", { detail: `~${(r.promptTokens || pp.total).toLocaleString("en-US")} tokens`, tokens: r.promptTokens || pp.total, pct: Math.min(100, Math.round(100 * Number(pp.processed ?? pp.cache ?? 0) / Number(pp.total))) });
          else if (lp != null && r.phase?.kind === "loading") this._phase(r, "loading", "Loading model", { detail: r.model, pct: Math.min(100, Math.round(Number(lp) <= 1 ? Number(lp) * 100 : Number(lp))) });
          const delta = j.choices?.[0]?.delta || {};
          if (delta.content || delta.reasoning_content || delta.reasoning || delta.tool_calls) emittedDelta = true;
          onDelta(delta);
        }
      }
    } finally { r.ctrl = null; }
    if (retryTemplate && !r.stopRequested) return rpRetry(body);
    return usage;
  }

  // ---------- chat ----------
  // GPU sharing (1.5.0): before the first request to LM Studio, make room / reload the model (Make room automatically).
  async _gpuReady(r) {
    const h = this.hooks?.beforeLm; if (!h) return;
    try { await h({ model: r.model, kind: "chat", src: "run", onStep: (label, detail) => this._phase(r, "loading", label, { detail: detail || "" }) }); }
    catch (e) { this.log.warn?.(`[runs] ${r.id} GPU step failed: ${e.message}`); }
  }
  activeCount() { let n = 0; for (const r of this.runs.values()) if (ACTIVE.has(r.status)) n++; return n; }
  // Runs that are waiting on LM Studio (a run that is making an image isn't, so the GPU can be handed to ComfyUI).
  lmActiveCount() { let n = 0; for (const r of this.runs.values()) if (ACTIVE.has(r.status) && !r.imaging) n++; return n; }
  // ---------- v2.8.0: per-chat serialized job scheduler ----------
  // One LM job at a time per chat. Reply runs hold the chat slot from start to finish; story updates
  // (extraction, memories, goals, proactive actions, world events) run afterwards in their own slot with
  // their own AbortController, never overlapping or aborting a reply.
  _rpSched(convId) {
    if (!this.rpSched) this.rpSched = new Map();
    const key = String(convId || "");
    let s = this.rpSched.get(key);
    if (!s) {
      s = { convId: key, activeRun: null, waiters: [], bg: null, bgRunning: null, bgTimer: null, lmActive: 0, maxLmActive: 0, log: [] };
      this.rpSched.set(key, s);
    }
    return s;
  }

  _rpQueueState(s) {
    const next = [];
    if (s.activeRun) next.push("current reply");
    for (const w of s.waiters) next.push(w.label || "reply");
    if (s.bg || s.bgRunning) next.push("story update");
    return { busy: s.bgRunning ? "story update" : s.activeRun ? "reply" : null, next, storyUpdatePending: !!(s.bg || s.bgRunning) };
  }

  async _rpAcquire(r, label = "reply") {
    if (!r.convId || r.kind !== "roleplay") return;
    const s = this._rpSched(r.convId);
    r.rpSlot = s;
    if (s.bgRunning) {
      // Let a running story update finish quickly; if it doesn't, cancel only that job and reschedule it.
      // A parallel background-model job is left running: the next reply must not wait on a slow CPU extraction,
      // and cancelling it would throw the update away.
      const bg = s.bgRunning;
      if (!bg.parallel) {
        this._emit(r, "rpqueue", { ...this._rpQueueState(s), waitingFor: "story update" });
        const finished = await Promise.race([bg.done.then(() => true), new Promise((res) => setTimeout(() => res(false), this.rpBgGraceMs ?? 6000))]);
        if (!finished && s.bgRunning === bg) {
          bg.cancelled = true;
          try { bg.ctrl?.abort(); } catch {}
          await Promise.race([bg.done, new Promise((res) => setTimeout(res, 2000))]);
          if (!s.bg) s.bg = bg.payload;
        }
      }
    }
    if (s.bg && !s.bgRunning && !(s.activeRun && s.activeRun !== r)) {
      // A deferred story update is due: run it before this new reply or queued user message.
      if (s.bgTimer) { clearTimeout(s.bgTimer); s.bgTimer = null; }
      const pendingStory = s.bg.args?.storyState || null;
      const pendingDefault = s.bg.r?.bgDefault || await this._rpGlobalBackgroundModel(s.bg.r || r);
      const pendingBg = RP.resolveBackgroundModel(pendingStory, (s.bg.r || r).model, pendingDefault);
      const pendingParallel = !!(pendingBg && (s.bg.r || r).model && pendingBg !== (s.bg.r || r).model);
      if (pendingParallel) this._rpRunBg(s).catch(() => {});
      else await this._rpRunBg(s).catch(() => {});
    }
    if (s.activeRun && s.activeRun !== r) {
      await new Promise((resolve) => { s.waiters.push({ r, resolve, label }); this._emit(r, "rpqueue", this._rpQueueState(s)); });
    }
    s.activeRun = r;
    this._emit(r, "rpqueue", this._rpQueueState(s));
  }

  _rpRelease(r) {
    const s = r.rpSlot;
    if (!s || s.activeRun !== r) return;
    s.activeRun = null;
    const w = s.waiters.shift();
    if (w) { s.activeRun = w.r; w.resolve(); return; }
    this._rpScheduleBg(s);
  }

  _rpScheduleBg(s, delayMs = this.rpBgIdleMs ?? 1200) {
    if (!s.bg || s.bgRunning || s.activeRun || s.waiters.length) return;
    if (s.bgTimer) clearTimeout(s.bgTimer);
    s.bgTimer = setTimeout(() => { s.bgTimer = null; this._rpRunBg(s).catch((e) => this.log.warn?.("[runs] story update failed: " + (e.message || e))); }, delayMs);
  }

  _rpDeferStoryUpdate(r, payload) {
    if (!r.convId) return;
    const s = this._rpSched(r.convId);
    // Batch: keep the newest snapshot but remember the earliest pending turn data.
    s.bg = { ...payload, r, queuedAt: Date.now(), tries: s.bg?.tries || 0 };
    this._emit(r, "rpqueue", this._rpQueueState(s));
  }

  async _rpRunBg(s) {
    if (!s.bg || s.activeRun || s.waiters.length || s.bgRunning) return;
    const payload = s.bg;
    s.bg = null;
    const base = payload.r;
    const ctrl = new AbortController();
    const job = { ctrl, payload, done: null, cancelled: false };
    let resolveDone;
    job.done = new Promise((res) => { resolveDone = res; });
    s.bgRunning = job;
    // A stand-in run so the story update never touches the reply run's controller or stop flag.
    const jr = {
      id: base.id + "-bg", kind: "roleplay", convId: base.convId, userId: base.userId, model: base.model,
      bgModel: base.bgModel || "", bgDefault: base.bgDefault || "",
      
      stopRequested: false, ctrl: null, bgJob: job, pendingRpSave: [], pendingSave: [], subs: new Set(), seq: 0, events: [], bytes: 0,
      vaultSecret: base.vaultSecret,
    };
    job.parallel = !!(base.bgModel && base.model && base.bgModel !== base.model);
    const timer = setTimeout(() => { job.cancelled = true; ctrl.abort(); }, this.rpBgParallelTimeoutMs ?? 180000);
    try {
      const fresh = await this._rpLoadStoryState(base);
      const storyForBg = fresh || payload.args?.storyState || null;
      if (!jr.bgDefault) jr.bgDefault = await this._rpGlobalBackgroundModel(base);
      jr.bgModel = RP.resolveBackgroundModel(storyForBg, base.model, jr.bgDefault || base.bgDefault || "");
      job.parallel = !!(jr.bgModel && base.model && jr.bgModel !== base.model);
      await this._runStoryPostTurn(jr, { ...payload.args, storyState: storyForBg });
      if (job.cancelled) throw Object.assign(new Error("story update cancelled"), { cancelled: true });
      s.log.push({ job: "story update", ok: true, at: Date.now() });
    } catch (e) {
      payload.tries = (payload.tries || 0) + 1;
      s.log.push({ job: "story update", ok: false, why: String(e.message || e), at: Date.now() });
      if (payload.tries <= 3 && !s.bg) s.bg = payload; // retry quietly in a later slot
    } finally {
      clearTimeout(timer);
      s.bgRunning = null;
      resolveDone();
      this._rpScheduleBg(s, 500);
    }
  }

  async _rpGlobalBackgroundModel(r) {
    const uid = r && r.userId;
    if (!uid) return "";
    if (!this._rpBgDefaultCache) this._rpBgDefaultCache = new Map();
    const hit = this._rpBgDefaultCache.get(uid);
    if (hit && Date.now() - hit.at < 15000) return hit.model;
    let model = "";
    try {
      const res = await this._rest(uid, "GET", "user_settings?user_id=eq." + encodeURIComponent(uid) + "&select=agent_prefs");
      const rows = await res.json();
      const prefs = rows?.[0]?.agent_prefs;
      model = prefs && typeof prefs === "object" ? String(prefs.rpBackgroundModel || "").trim() : "";
    } catch { model = hit?.model || ""; }
    this._rpBgDefaultCache.set(uid, { model, at: Date.now() });
    return model;
  }

  async _rpLoadStoryState(r) {
    try {
      if (!r.userId || !r.convId) return null;
      const res = await this._rest(r.userId, "GET", "rp_chats?id=eq." + encodeURIComponent(r.convId) + "&select=story_state");
      const rows = await res.json();
      return rows?.[0]?.story_state || null;
    } catch { return null; }
  }

  // ---------- roleplay (v2.6.0 — natural group conversations) ----------
  async _sleepInterruptible(r, ms) {
    const end = Date.now() + Math.max(0, Number(ms) || 0);
    while (!r.stopRequested && Date.now() < end) {
      await new Promise((res) => setTimeout(res, Math.min(100, Math.max(10, end - Date.now()))));
    }
  }

  async _lmSimpleCall(r, messages, { maxTokens = 140, temperature = 0.2, timeoutMs = 35000, noThink = true, model = null } = {}) {
    const ctrl = new AbortController();
    if (r.bgJob) { r.bgJob.ctrl = ctrl; if (r.bgJob.cancelled) ctrl.abort(); }
    else r.ctrl = ctrl;
    if (r.stopRequested) ctrl.abort();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const headers = { "Content-Type": "application/json" };
    if (this.cfg.lmstudioToken) headers.Authorization = "Bearer " + this.cfg.lmstudioToken;
    try {
      const baseBody = { model: model || r.bgModel || r.model, messages, stream: false, temperature, max_tokens: maxTokens };
      const body = noThink ? applyEffort({ ...baseBody, messages: messages.map((m) => ({ ...m })) }, { reasoning_effort: "none", soft_off: true }) : baseBody;
      const send = (b) => longFetch(this.cfg.lmstudioUrl.replace(/\/+$/, "") + "/v1/chat/completions", {
        method: "POST", headers, body: JSON.stringify(b), signal: ctrl.signal,
      });
      let res = await RP.fetchNormalizedChat(send, body, ctrl.signal);
      if (!res.ok && noThink && "reasoning_effort" in body) {
        const errTxt = await res.text().catch(() => "");
        if (isReasoningEffortRejection(res.status, errTxt)) {
          const stripped = stripRejectedEffort(body, errTxt) || { ...body };
          delete stripped.reasoning_effort;
          res = await RP.fetchNormalizedChat(send, stripped, ctrl.signal);
        } else {
          throw new Error("LM HTTP " + res.status);
        }
      }
      if (!res.ok) throw new Error("LM HTTP " + res.status);
      const j = await res.json();
      return String(j?.choices?.[0]?.message?.content || "");
    } finally {
      clearTimeout(timer);
      if (r.bgJob) { if (r.bgJob.ctrl === ctrl) r.bgJob.ctrl = null; }
      else if (r.ctrl === ctrl) r.ctrl = null;
    }
  }

  // Short non-streaming completion used by private-chat summaries and draft revisions.
  // Returns { content, reasoning } with reasoning disabled so reasoning models don't burn the budget.
  async _lmCompleteShort(r, messages, { max_tokens = 280, temperature = 0.3, timeoutMs = 90000, model = null } = {}) {
    const content = await this._lmSimpleCall(r, messages, {
      maxTokens: Math.max(64, Math.round(Number(max_tokens) || 280)),
      temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : 0.3,
      timeoutMs, noThink: true, model,
    });
    return { content, reasoning: "" };
  }

  async _streamRoleplayOnce(r, msgs, sampler, cleanerOpts, emitExtra = {}, { noThink = false } = {}) {
    const s = sampler && typeof sampler === "object" ? sampler : {};
    const buildBody = (strict) => {
      const b = { model: r.model, messages: msgs, stream: true, stream_options: { include_usage: true } };
      if (Number.isFinite(Number(s.temperature))) b.temperature = Number(s.temperature);
      if (Number.isFinite(Number(s.top_p))) b.top_p = Number(s.top_p);
      if (Number.isFinite(Number(s.max_tokens)) && Number(s.max_tokens) > 0) b.max_tokens = Math.round(Number(s.max_tokens));
      if (Array.isArray(s.stop) && s.stop.length) b.stop = s.stop.map(String).filter(Boolean).slice(0, 8);
      if (Number.isFinite(Number(s.seed)) && Number(s.seed) >= 0) b.seed = Math.round(Number(s.seed));
      if (!strict) {
        if (Number.isFinite(Number(s.top_k)) && Number(s.top_k) > 0) b.top_k = Math.round(Number(s.top_k));
        if (Number.isFinite(Number(s.min_p)) && Number(s.min_p) > 0) b.min_p = Number(s.min_p);
        if (Number.isFinite(Number(s.repeat_penalty)) && Number(s.repeat_penalty) > 0) b.repeat_penalty = Number(s.repeat_penalty);
      }
      const applied = applyEffort(b, noThink ? { reasoning_effort: "none", soft_off: true } : r.effort);
      return { ...applied, _rpTemplate: { original: applied.messages, retried: false } };
    };
    let content = "", reasoning = "", usage = null, err = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      content = ""; reasoning = ""; usage = null;
      const useCleaner = !!cleanerOpts?.enabled;
      const cleaner = useCleaner ? RP.createStreamCleaner(cleanerOpts) : null;
      let cutByStop = false;
      try {
        usage = await this._stream(r, buildBody(attempt === 1), (d) => {
          const rc = d.reasoning_content || d.reasoning || "", c = d.content || "";
          if (!rc && !c) return;
          if (rc) reasoning += rc;
          let emitC = c;
          if (cleaner && c) {
            const res = cleaner.push(c);
            emitC = res.emit;
            if (res.stopped) cutByStop = true;
          }
          if (emitC) content += emitC;
          r.partial.content = content; r.partial.reasoning = reasoning;
          if (emitC || rc) {
            this._delta(r, "delta", { content: emitC, reasoning: rc, ...emitExtra });
            this._trackDelta(r, emitC, rc);
            this._journal(r);
          }
          if (cutByStop && r.ctrl) {
            try { r.ctrl.abort(); } catch {}
          }
        });
        if (cleaner && !cutByStop) {
          const tail = cleaner.flush();
          if (tail.emit) {
            content += tail.emit;
            r.partial.content = content;
            this._delta(r, "delta", { content: tail.emit, reasoning: "", ...emitExtra });
            this._trackDelta(r, tail.emit, "");
          }
        }
        err = null;
        break;
      } catch (e) {
        if (cutByStop && !r.stopRequested) { err = null; break; }
        if (e.name === "AbortError" || r.stopRequested) { err = null; break; }
        err = e;
        if (attempt === 0 && !RP.isChatTemplateRoleError(e.message) && !/chat template rejected/i.test(String(e.message || "")) && /400|422|unknown|unsupported|invalid/i.test(String(e.message || ""))) continue;
        break;
      }
    }
    this._flushDelta(r);
    if (usage) this._emit(r, "usage", { usage });
    return { content, reasoning, usage, err };
  }


  // v2.8.1: a reply with no visible text (reasoning only) is retried once with more room and
  // reasoning off. A reply narrated as another character is regenerated once with a stronger
  // identity reminder. Empty replies are never saved.
  _rpCleanReply(res, cleanerOpts, nat, speaker, members, { isPrivateChat = false } = {}) {
    let rawContent = res?.content || "";
    let thought = "";
    let saveSp = speaker;
    if (isPrivateChat) {
      const parsed = RP.parsePrivateChatReply(rawContent, { reasoning: res?.reasoning || "" });
      rawContent = parsed.reply;
      thought = parsed.thought;
      if (parsed.silent) {
        return { rawContent: "", thought, full: "", saveSp, silent: true, empty: false };
      }
      if (cleanerOpts?.enabled && rawContent) {
        const cleaned = RP.cleanReplyText(rawContent, { ...cleanerOpts, trimIncomplete: nat?.trimIncomplete !== false });
        rawContent = cleaned.text;
        if (cleaned.thought && !thought.includes(cleaned.thought)) thought = [thought, cleaned.thought].filter(Boolean).join("\n\n");
      }
      const full = String(rawContent || "").trim();
      return { rawContent, thought, full, saveSp, silent: false, empty: RP.isEmptyVisibleReply(rawContent) };
    }
    if (cleanerOpts?.enabled && rawContent) {
      const cleaned = RP.cleanReplyText(rawContent, { ...cleanerOpts, trimIncomplete: nat?.trimIncomplete !== false });
      rawContent = cleaned.text;
      thought = cleaned.thought;
    } else if (rawContent && nat?.perCharKnowledge && nat?.privateThoughts) {
      const ex = RP.extractThought(rawContent);
      rawContent = ex.publicText;
      thought = ex.thought;
    }
    const silentChk = RP.detectSilentTurn(res?.content || "", { thought: thought || res?.reasoning || "" });
    if (silentChk.silent) {
      return { rawContent: "", thought: silentChk.thought || thought || res?.reasoning || "", full: "", saveSp, silent: true, empty: false };
    }
    const reasoning = res?.reasoning || "";
    const full = (reasoning ? "<think>" + reasoning + "</think>\n\n" : "") + String(rawContent || "").trim();
    return { rawContent, thought, full, saveSp, silent: false, empty: RP.isEmptyVisibleReply(rawContent) };
  }

  async _rpRepairReply(r, res, { messages, sampler, cleanerOpts, speaker, members = [], nat, emitExtra = {}, isPrivateChat = false }) {
    const drafts = [];
    let cur = this._rpCleanReply(res, cleanerOpts, nat, speaker, members, { isPrivateChat });
    if (cur.silent) return { res, ...cur, drafts };
    if (cur.empty && !r.stopRequested && !res?.err) {
      const baseMax = Number(sampler?.max_tokens) > 0 ? Number(sampler.max_tokens) : 512;
      const retrySampler = { ...sampler, max_tokens: Math.min(4096, Math.max(baseMax + 512, Math.round(baseMax * 2))) };
      const prevEffort = r.effort;
      r.effort = { ...(prevEffort && typeof prevEffort === "object" ? prevEffort : {}), level: "off", reasoning_effort: "none", soft_off: true };
      this._emit(r, "rpretry", { speakerId: speaker?.id || null, reason: "Empty reply — retrying with more room" });
      r.partial = { content: "", reasoning: "" };
      try {
        const retry = await this._streamRoleplayOnce(r, messages, retrySampler, cleanerOpts, emitExtra);
        if (!r.stopRequested && !retry.err) {
          const c2 = this._rpCleanReply(retry, cleanerOpts, nat, speaker, members, { isPrivateChat });
          if (!c2.empty) { res = retry; cur = c2; }
        }
      } finally {
        r.effort = prevEffort;
      }
    }
    if (!cur.empty && nat?.identityCheck !== false && speaker && members.length > 1 && !r.stopRequested) {
      const others = members.filter((m) => m.id !== speaker.id).map((m) => m.name);
      const bleed = RP.detectIdentityBleed(cur.rawContent, { speakerName: speaker.name, otherNames: others });
      if (bleed.bleed) {
        this._emit(r, "rpretry", { speakerId: speaker.id, reason: "Reply looked like " + bleed.otherName + " — regenerating as " + speaker.name });
        r.partial = { content: "", reasoning: "" };
        const retryMsgs = RP.identityRetryMessages(messages, speaker.name, bleed.otherName);
        const retry = await this._streamRoleplayOnce(r, retryMsgs, sampler, cleanerOpts, emitExtra);
        if (!r.stopRequested && !retry.err) {
          const c2 = this._rpCleanReply(retry, cleanerOpts, nat, speaker, members, { isPrivateChat });
          if (!c2.empty) {
            const again = RP.detectIdentityBleed(c2.rawContent, { speakerName: speaker.name, otherNames: others });
            if (!again.bleed || c2.empty === false) {
              // Prefer the regenerated reply when it is in the right voice; otherwise keep it only if the first was worse.
              if (!again.bleed) {
                if (isPrivateChat && cur.rawContent) drafts.push({ text: cur.rawContent, reason: "discarded (identity bleed as " + bleed.otherName + ")" });
                res = retry; cur = c2;
              }
            }
          }
        }
      }
    }
    // If the kept reply still opens with another member's name label, attribute it to that member.
    if (!cur.empty && speaker && members.length > 1 && cleanerOpts?.enabled) {
      const cleaned = RP.cleanReplyText(cur.rawContent, { ...cleanerOpts, trimIncomplete: false });
      if (cleaned.leadingOtherName) {
        const rr = RP.rerouteLeadingOtherSpeaker(cleaned, { speaker, members });
        if (rr.rerouted) { cur.saveSp = rr.speaker; cur.rawContent = rr.text; cur.full = (res?.reasoning ? "<think>" + res.reasoning + "</think>\n\n" : "") + rr.text; }
      }
    }
    return { res, ...cur, drafts };
  }

  // ---------- v2.9.0: Separate Character Chats (private per-character logs) ----------
  async _rpLoadPrivateChats(r, { members = [], turnMessages = [], userName = "User", charsById = null, presenceStates = null } = {}) {
    const privMap = new Map();
    if (!r.convId || !r.userId || !members.length) return privMap;
    const chatEnc = encodeURIComponent(r.convId);
    let metas = [];
    let msgs = [];
    try {
      const mRes = await this._rest(r.userId, "GET", "rp_private_chats?chat_id=eq." + chatEnc + "&select=*");
      if (Array.isArray(mRes)) metas = mRes;
    } catch (e) { this.log.warn?.("[runs] rp_private_chats load skipped: " + (e.message || e)); }
    try {
      const eRes = await this._rest(r.userId, "GET", "rp_private_messages?chat_id=eq." + chatEnc + "&order=seq.asc&limit=1000");
      if (Array.isArray(eRes)) msgs = eRes;
    } catch (e) { this.log.warn?.("[runs] rp_private_messages load skipped: " + (e.message || e)); }

    const metaByChar = new Map(metas.map((m) => [m.character_id, m]));
    const msgsByChar = new Map();
    for (const m of msgs) {
      if (!msgsByChar.has(m.character_id)) msgsByChar.set(m.character_id, []);
      msgsByChar.get(m.character_id).push(m);
    }

    const nowIso = new Date().toISOString();
    const newlyPersisted = [];
    for (const ch of members) {
      let meta = metaByChar.get(ch.id) || null;
      let entries = msgsByChar.get(ch.id) || [];
      if (!meta) {
        const seeded = RP.seedPrivateChatFromHistory(turnMessages, ch, { userName, charsById, presenceStates });
        meta = {
          id: crypto.randomUUID(), user_id: r.userId, chat_id: r.convId, character_id: ch.id,
          summary: "", summary_up_to_seq: -1, seeded_up_to_seq: seeded.seededUpToSeq,
          created_at: nowIso, updated_at: nowIso,
        };
        try {
          await this._rest(r.userId, "POST", "rp_private_chats?on_conflict=chat_id,character_id", meta, "resolution=ignore-duplicates,return=minimal");
        } catch (e) { this.log.warn?.("[runs] rp_private_chats seed meta failed: " + (e.message || e)); }
        entries = [];
        for (const se of seeded.entries) {
          const row = {
            id: crypto.randomUUID(), user_id: r.userId, chat_id: r.convId, character_id: ch.id,
            seq: se.seq, kind: se.kind, main_msg_id: se.main_msg_id || null,
            speaker_name: se.speaker_name || "", content: se.content || "", thought: se.thought || "",
            drafts: se.drafts || [], recalled_memories: se.recalled_memories || [], extra: se.extra || {},
            created_at: nowIso,
          };
          entries.push(row);
          newlyPersisted.push(row);
        }
        if (entries.length) {
          try {
            await this._rest(r.userId, "POST", "rp_private_messages", entries, "return=minimal");
          } catch (e) { this.log.warn?.("[runs] rp_private_messages seed insert failed: " + (e.message || e)); }
        }
      }
      privMap.set(ch.id, { meta, entries });
    }

    // Propagate any recent main messages (e.g. newly sent user message or whisper) not yet in each character's private chat
    const existingByChar = new Map([...privMap.entries()].map(([cid, v]) => [cid, v.entries]));
    const recentToSync = turnMessages.slice(-6);
    const propBatch = [];
    for (const mm of recentToSync) {
      if (!mm || mm.hidden) continue;
      const prop = RP.propagateMainMessageToPrivateChats(mm, members, { userName, charsById, presenceStates, existingByChar });
      for (const pe of prop.entries) {
        const row = {
          id: crypto.randomUUID(), user_id: r.userId, chat_id: r.convId, character_id: pe.character_id,
          seq: pe.seq, kind: pe.kind, main_msg_id: pe.main_msg_id || null,
          speaker_name: pe.speaker_name || "", content: pe.content || "", thought: "",
          drafts: [], recalled_memories: [], extra: pe.extra || {},
          created_at: nowIso,
        };
        const slot = privMap.get(pe.character_id);
        if (slot) slot.entries.push(row);
        propBatch.push(row);
        newlyPersisted.push(row);
      }
    }
    if (propBatch.length) {
      try {
        await this._rest(r.userId, "POST", "rp_private_messages", propBatch, "return=minimal");
      } catch (e) { this.log.warn?.("[runs] rp_private_messages sync insert failed: " + (e.message || e)); }
    }
    if (newlyPersisted.length) {
      this._emit(r, "rpprivate", { chatId: r.convId, entries: newlyPersisted });
    }
    return privMap;
  }

  async _rpRecordPrivateTurnAndPropagate(r, privMap, { speaker, mainRow, replyText, thought = "", drafts = [], recalledMemories = [], allMembers = [], userName = "User", charsById = null, presenceStates = null } = {}) {
    if (!privMap || !speaker) return;
    const nowIso = new Date().toISOString();
    const toInsert = [];
    let spSlot = privMap.get(speaker.id);
    if (!spSlot) {
      spSlot = {
        meta: { id: crypto.randomUUID(), user_id: r.userId, chat_id: r.convId, character_id: speaker.id, summary: "", summary_up_to_seq: -1, seeded_up_to_seq: -1, created_at: nowIso, updated_at: nowIso },
        entries: [],
      };
      privMap.set(speaker.id, spSlot);
    }
    const nextSeq = spSlot.entries.length ? (Math.max(...spSlot.entries.map((e) => Number(e.seq) || 0)) + 1) : 0;
    const turnRow = {
      id: crypto.randomUUID(), user_id: r.userId, chat_id: r.convId, character_id: speaker.id,
      seq: nextSeq, kind: "turn", main_msg_id: mainRow?.id || null,
      speaker_name: speaker.name, content: String(replyText || "").trim(), thought: String(thought || "").trim(),
      drafts: Array.isArray(drafts) ? drafts : [],
      recalled_memories: Array.isArray(recalledMemories) ? recalledMemories.map((m) => (typeof m === "string" ? m : m?.content || "")).filter(Boolean) : [],
      extra: { model: r.model },
      created_at: nowIso,
    };
    spSlot.entries.push(turnRow);
    toInsert.push(turnRow);

    const existingByChar = new Map([...privMap.entries()].map(([cid, v]) => [cid, v.entries]));
    const prop = RP.propagateMainMessageToPrivateChats(mainRow, allMembers, {
      userName, charsById, presenceStates, existingByChar, skipCharIds: [speaker.id],
    });
    for (const pe of prop.entries) {
      const pRow = {
        id: crypto.randomUUID(), user_id: r.userId, chat_id: r.convId, character_id: pe.character_id,
        seq: pe.seq, kind: pe.kind, main_msg_id: pe.main_msg_id || null,
        speaker_name: pe.speaker_name || "", content: pe.content || "", thought: "",
        drafts: [], recalled_memories: [], extra: pe.extra || {},
        created_at: nowIso,
      };
      const slot = privMap.get(pe.character_id);
      if (slot) slot.entries.push(pRow);
      toInsert.push(pRow);
    }
    if (toInsert.length) {
      try {
        await this._rest(r.userId, "POST", "rp_private_messages", toInsert, "return=minimal");
      } catch (e) { this.log.warn?.("[runs] rp_private_messages turn insert failed: " + (e.message || e)); }
      this._emit(r, "rpprivate", { chatId: r.convId, entries: toInsert });
    }
  }

  async _rpMaybeSummarizePrivateChat(r, privMap, { speaker, nat } = {}) {
    if (!privMap || !speaker || r.stopRequested) return;
    const slot = privMap.get(speaker.id);
    if (!slot || !slot.meta) return;
    const chk = RP.shouldSummarizePrivateChat(slot.entries, {
      summaryUpToSeq: slot.meta.summary_up_to_seq,
      budgetTokens: nat?.separateChatsSummaryBudget || 2400,
    });
    if (!chk.needed || !chk.slice.length) return;
    try {
      const sumMsgs = RP.buildPrivateSummaryMessages(slot.meta.summary || "", chk.slice, { charName: speaker.name });
      const res = await this._lmCompleteShort(r, sumMsgs, { max_tokens: 220, temperature: 0.25 });
      const summary = RP.visibleReplyText(res?.content || "").trim();
      if (!summary) return;
      slot.meta.summary = summary;
      slot.meta.summary_up_to_seq = chk.nextUpToSeq;
      slot.meta.updated_at = new Date().toISOString();
      await this._rest(r.userId, "PATCH",
        "rp_private_chats?chat_id=eq." + encodeURIComponent(r.convId) + "&character_id=eq." + encodeURIComponent(speaker.id),
        { summary, summary_up_to_seq: chk.nextUpToSeq, updated_at: slot.meta.updated_at }
      );
      this._emit(r, "rpprivate", { chatId: r.convId, summary: { character_id: speaker.id, summary, summary_up_to_seq: chk.nextUpToSeq } });
    } catch (e) {
      if (!r.stopRequested) this.log.warn?.("[runs] private chat summary skipped: " + (e.message || e));
    }
  }

  // v2.11.0: record an intentional thought-only (silent) turn into the character's private mind & private chat
  // without posting dialogue to rp_messages or triggering empty-reply retries.
  async _rpRecordSilentThought(r, { speaker, thought = "", storyState = null, privMap = null, usePrivateChats = false, reason = "" } = {}) {
    const th = String(thought || "").trim();
    if (!speaker || !th) return storyState;
    let nextStory = storyState;
    if (storyState && typeof storyState === "object") {
      nextStory = RP.appendThoughtToSpace(storyState, speaker.id, th, { turn: storyState.scene?.turnCount || 0, silent: true, char: speaker });
      if (r.userId && r.convId) {
        try {
          await this._rest(r.userId, "PATCH", "rp_chats?id=eq." + encodeURIComponent(r.convId), { story_state: nextStory, updated_at: new Date().toISOString() }, "return=minimal");
          this._emit(r, "rpstory", { storyState: nextStory });
        } catch {}
      }
    }
    if (usePrivateChats && privMap) {
      const nowIso = new Date().toISOString();
      let spSlot = privMap.get(speaker.id);
      if (!spSlot) {
        spSlot = {
          meta: { id: crypto.randomUUID(), user_id: r.userId, chat_id: r.convId, character_id: speaker.id, summary: "", summary_up_to_seq: -1, seeded_up_to_seq: -1, created_at: nowIso, updated_at: nowIso },
          entries: [],
        };
        privMap.set(speaker.id, spSlot);
      }
      const nextSeq = spSlot.entries.length ? (Math.max(...spSlot.entries.map((e) => Number(e.seq) || 0)) + 1) : 0;
      const thoughtRow = {
        id: crypto.randomUUID(), user_id: r.userId, chat_id: r.convId, character_id: speaker.id,
        seq: nextSeq, kind: "turn", main_msg_id: null,
        speaker_name: speaker.name, content: "", thought: th,
        drafts: [], recalled_memories: [],
        extra: { model: r.model, silent: true, ...(reason ? { reason } : {}) },
        created_at: nowIso,
      };
      spSlot.entries.push(thoughtRow);
      if (r.userId && r.convId) {
        try {
          await this._rest(r.userId, "POST", "rp_private_messages?on_conflict=id", [thoughtRow], "resolution=ignore-duplicates,return=minimal");
        } catch {}
      }
      this._emit(r, "rpprivate", { chatId: r.convId, entries: [thoughtRow] });
    }
    this._emit(r, "rpsilent", { speakerId: speaker.id, speakerName: speaker.name, thought: th, reason: reason || "" });
    return nextStory;
  }

  async _runRoleplay(r) {
    await this._rpAcquire(r, "reply");
    if (r.stopRequested) { this._rpRelease(r); return this._finish(r, "stopped"); }
    await this._gpuReady(r);
    const o = r.opts || {};
    const rp = o.rp && typeof o.rp === "object" ? o.rp : {};
    const s = o.sampler && typeof o.sampler === "object" ? o.sampler : {};
    r.partial = { content: "", reasoning: "" };
    r.gen = { content: "", reasoning: "", contentAt: 0 };
    r.pendingRpSave = r.pendingRpSave || [];
    this._stage(r, "thinking");
    if (r.stopRequested) return this._finish(r, "stopped");

    // --- Group Turn Orchestration Mode (v2.6.0): smart speaker + multi/no reply + presence + per-char knowledge + cleaner + pacing ---
    if (rp.turnPlan && typeof rp.turnPlan === "object") {
      return this._runRoleplayTurnPlan(r, rp.turnPlan, s);
    }

    // Single-speaker background calls (seeding, summaries) use the same background model as group turns.
    r.bgDefault = await this._rpGlobalBackgroundModel(r);
    r.bgModel = RP.resolveBackgroundModel(rp.storyPostTurn?.storyState || null, r.model, r.bgDefault);

    // --- Single-speaker mode (1:1, swipe, continue, impersonate, manual tap, ephemeral) ---
    const msgs = Array.isArray(o.messages) ? o.messages : [];
    const nat = rp.naturalSettings ? RP.normalizeNaturalSettings(rp.naturalSettings) : null;
    const cleanerOpts = (nat?.cleanerReplies && rp.role !== "user" && !rp.ephemeral)
      ? {
          enabled: true,
          speakerName: rp.speakerName || "",
          userName: rp.userName || "User",
          otherNames: Array.isArray(rp.otherNames) ? rp.otherNames : [],
          stopAtOtherSpeakers: nat.stopAtOtherSpeakers !== false,
          stripLeadingName: nat.stripLeadingName !== false,
        }
      : { enabled: false };

    const singleMembersPre = Array.isArray(rp.storyPostTurn?.characters) ? rp.storyPostTurn.characters.map((c) => RP.normalizeCharacter(c)) : [];
    if (rp.storyPostTurn?.storyState && singleMembersPre.length && rp.role !== "user" && !rp.ephemeral && !rp.swipeMsgId && !rp.continueMsgId) {
      const targetCh = singleMembersPre.find((c) => c.id === rp.speakerId) || singleMembersPre[0];
      const seeded = await this._rpMaybeSeedCharacterSpaces(r, rp.storyPostTurn.storyState, targetCh ? [targetCh] : singleMembersPre, { userName: rp.userName || "User" });
      if (seeded.seededCount > 0) {
        rp.storyPostTurn.storyState = seeded.storyState;
        if (targetCh && msgs.length && msgs[0]?.role === "system" && typeof msgs[0].content === "string") {
          const sp = RP.ensureCharacterSpace(seeded.storyState, targetCh.id, targetCh);
          const fmt = RP.formatCharacterSpaceForPrompt({ char: targetCh, space: sp, needsConfig: seeded.storyState.settings.needsConfig, userName: rp.userName || "User", settings: seeded.storyState.settings });
          if (fmt.text && !msgs[0].content.includes("[PRIVATE MIND OF " + targetCh.name.toUpperCase())) {
            msgs[0] = { ...msgs[0], content: msgs[0].content + "\n\n" + fmt.text };
          }
        }
      }
    }
    let res = await this._streamRoleplayOnce(r, msgs, s, cleanerOpts);
    let rawContent = res.content;
    let thought = "";
    let saveSpeakerId = rp.speakerId || null;
    let saveSpeakerName = rp.speakerName || "";
    let emptyVisible = false;
    const isSinglePriv = !!rp.privateChat;
    let singleDrafts = [];
    const singleMembers = Array.isArray(rp.storyPostTurn?.characters) ? rp.storyPostTurn.characters.map((c) => RP.normalizeCharacter(c)) : [];
    if (rp.role !== "user" && !rp.ephemeral && !rp.swipeMsgId && !rp.continueMsgId) {
      const members = singleMembers;
      const speaker = { id: saveSpeakerId, name: saveSpeakerName };
      const repaired = await this._rpRepairReply(r, res, { messages: msgs, sampler: s, cleanerOpts, speaker, members, nat: nat || {}, isPrivateChat: isSinglePriv });
      singleDrafts = Array.isArray(repaired.drafts) ? repaired.drafts : [];
      res = repaired.res;
      rawContent = repaired.rawContent;
      thought = repaired.thought;
      if (repaired.saveSp?.id) { saveSpeakerId = repaired.saveSp.id; saveSpeakerName = repaired.saveSp.name; }
      if (repaired.silent) {
        if (rp.storyPostTurn?.storyState && thought) {
          rp.storyPostTurn.storyState = await this._rpRecordSilentThought(r, { speaker, thought, storyState: rp.storyPostTurn.storyState });
        } else if (thought) {
          this._emit(r, "rpsilent", { speakerId: saveSpeakerId, speakerName: saveSpeakerName, thought });
        }
        return this._finish(r, r.stopRequested ? "stopped" : "done");
      }
      emptyVisible = repaired.empty;
    } else if (cleanerOpts.enabled && rawContent) {
      const cleaned = RP.cleanReplyText(rawContent, {
        ...cleanerOpts,
        trimIncomplete: nat.trimIncomplete !== false,
      });
      rawContent = cleaned.text;
      thought = cleaned.thought;
    } else if (rawContent && nat?.perCharKnowledge && nat?.privateThoughts && rp.role !== "user" && !rp.ephemeral) {
      const ex = RP.extractThought(rawContent);
      rawContent = ex.publicText;
      thought = ex.thought;
    }

    const full = isSinglePriv ? rawContent.trim() : ((res.reasoning ? "<think>" + res.reasoning + "</think>\n\n" : "") + rawContent.trim());
    if (emptyVisible) {
      this._emit(r, "rpempty", { speakerId: saveSpeakerId, speakerName: saveSpeakerName, message: (saveSpeakerName || "Character") + " returned an empty reply. Retry?" });
      return this._finish(r, r.stopRequested ? "stopped" : "done");
    }
    const witnesses = Array.isArray(rp.witnesses) ? rp.witnesses : null;
    if (full.trim() && !rp.ephemeral) {
      this._stage(r, "reviewing", { reviewText: "Saving reply…" });
      const nowIso = new Date().toISOString();
      if (rp.swipeMsgId && Array.isArray(rp.prevSwipes)) {
        const swipes = [...rp.prevSwipes, full];
        const swipe_id = swipes.length - 1;
        const prevExtra = rp.prevExtra && typeof rp.prevExtra === "object" ? { ...rp.prevExtra } : {};
        if (thought) {
          const th = Array.isArray(prevExtra.thoughts) ? prevExtra.thoughts.slice() : new Array(rp.prevSwipes.length).fill("");
          th[swipe_id] = thought;
          prevExtra.thoughts = th;
        }
        r.pendingRpSave.push({ method: "PATCH", id: rp.swipeMsgId, body: { swipes, swipe_id, extra: prevExtra, updated_at: nowIso } });
        await this._flush(r);
        this._emit(r, "rpmsg", { id: rp.swipeMsgId, mode: "swipe", swipes, swipe_id, content: full, extra: prevExtra, speaker_id: rp.speakerId || null, speaker_name: rp.speakerName || "" });
      } else if (rp.continueMsgId && Array.isArray(rp.prevSwipes)) {
        const idx = Math.max(0, Math.min(rp.prevSwipes.length - 1, Number(rp.continueSwipeId) || 0));
        const swipes = rp.prevSwipes.slice();
        const base = String(swipes[idx] || "");
        swipes[idx] = base + (base ? joinGap(base, full) : "") + full;
        r.pendingRpSave.push({ method: "PATCH", id: rp.continueMsgId, body: { swipes, updated_at: nowIso } });
        await this._flush(r);
        this._emit(r, "rpmsg", { id: rp.continueMsgId, mode: "continue", swipes, swipe_id: idx, content: swipes[idx], speaker_id: rp.speakerId || null, speaker_name: rp.speakerName || "" });
      } else {
        const msgId = rp.msgId && /^[0-9a-f-]{36}$/i.test(rp.msgId) ? rp.msgId : crypto.randomUUID();
        const extra = { model: r.model, ...(isSinglePriv ? { private_chat: true } : {}) };
        if (witnesses) extra.witnesses = witnesses;
        if (thought && !isSinglePriv) extra.thoughts = [thought];
        const row = {
          id: msgId, user_id: r.userId, chat_id: r.convId,
          role: rp.role === "user" ? "user" : "assistant",
          speaker_id: saveSpeakerId, speaker_name: String(saveSpeakerName || ""),
          swipes: [full], swipe_id: 0, hidden: false, pinned: false, is_system: false,
          extra, seq: Number.isFinite(Number(rp.seq)) ? Number(rp.seq) : 0,
          created_at: nowIso, updated_at: nowIso,
        };
        r.pendingRpSave.push({ method: "POST", id: msgId, body: row });
        await this._flush(r);
        this._emit(r, "rpmsg", { id: msgId, mode: "new", row, content: full, extra, speaker_id: row.speaker_id, speaker_name: row.speaker_name });
      }
    } else if (full.trim() && rp.ephemeral) {
      this._emit(r, "rpmsg", { mode: "ephemeral", content: full });
    }
    if (res.err) {
      const why = res.err.friendly ? res.err.message : (describeUpstreamError(res.err) || res.err.message || String(res.err));
      this._emit(r, "error", { message: why });
      this._stage(r, "error", { message: why });
      return this._finish(r, "error");
    }
    if (!r.stopRequested && !rp.ephemeral && rp.storyPostTurn && rp.storyPostTurn.storyState) {
      const sp = rp.storyPostTurn;
      const latestTurnMsgs = Array.isArray(sp.messages) ? sp.messages.slice() : [];
      if (full.trim()) latestTurnMsgs.push({ role: "assistant", speaker_id: rp.speakerId || null, speaker_name: rp.speakerName || "Character", swipes: [full], swipe_id: 0, extra: {} });
      await this._rpStorySlot(r, {
        storyState: sp.storyState,
        turnMessages: latestTurnMsgs,
        allChars: Array.isArray(sp.characters) ? sp.characters.map((c) => RP.normalizeCharacter(c)) : [],
        presentIds: Array.isArray(sp.presentIds) ? sp.presentIds : null,
        userName: rp.userName || "User",
        whisperToId: sp.whisperToId || null,
        allowProactive: !!sp.allowProactive,
        allowWorldEvent: !!sp.allowWorldEvent,
        nextSeq: (Number(rp.seq) || 0) + 1,
      });
    }
    return this._finish(r, r.stopRequested ? "stopped" : "done");
  }

  // ---------- roleplay Story Mode post-turn (v2.7.0): combined extraction, memories, NPCs, proactive & world events ----------
  async _rpMaybeSeedCharacterSpaces(r, storyState, chars = [], { scenario = "", group = null, userName = "User" } = {}) {
    if (!storyState || typeof storyState !== "object" || r.stopRequested) return { storyState, seededCount: 0 };
    let st = RP.normalizeStoryState(storyState);
    if (!st.settings.characterSpaces || !st.settings.seedStartingGoals) return { storyState: st, seededCount: 0 };
    let seededCount = 0;
    for (const rawCh of (Array.isArray(chars) ? chars : [])) {
      if (r.stopRequested) break;
      const ch = RP.normalizeCharacter(rawCh);
      if (!ch.id) continue;
      const sp = RP.ensureCharacterSpace(st, ch.id, ch);
      if (sp.seeded || sp.goals.longTerm.length || sp.goals.shortTerm.length || sp.secrets.length) continue;
      try {
        const seedMsgs = RP.buildCharacterSeedPrompt({ character: ch, scenario: scenario || group?.scenario_override || ch.scenario || "", group, userName });
        const raw = await this._lmSimpleCall(r, seedMsgs, { maxTokens: 280, temperature: 0.35, timeoutMs: 45000 });
        const parsed = RP.parseCharacterSeedResult(raw);
        if (parsed.ok) {
          st = RP.applyCharacterSeedResult(st, ch.id, parsed, { char: ch });
          seededCount++;
        }
      } catch (e) {
        if (!r.stopRequested) this.log.warn?.(`[runs] character seed skipped (${ch.name}): ${e.message || e}`);
      }
    }
    if (seededCount > 0 && r.userId && r.convId && !r.stopRequested) {
      try {
        await this._rest(r.userId, "PATCH", "rp_chats?id=eq." + encodeURIComponent(r.convId), { story_state: st, updated_at: new Date().toISOString() }, "return=minimal");
        this._emit(r, "rpstory", { storyState: st, seededCount });
      } catch (e) { this.log.warn?.(`[runs] seeded story_state save failed: ${e.message || e}`); }
    }
    return { storyState: st, seededCount };
  }

  async _runStoryPostTurn(r, { storyState, turnMessages, allChars, presentIds, userName, whisperToId = null, allowProactive = false, allowWorldEvent = false, nextSeq = 0 } = {}) {
    if (!storyState || typeof storyState !== "object" || r.stopRequested) return { storyState, nextSeq };
    let st = RP.normalizeStoryState(storyState);
    const set = st.settings;
    const turnCount = (st.scene.turnCount || 0) + 1;
    st.scene.turnCount = turnCount;
    const allMemberIds = allChars.map((c) => c.id);
    const effectivePresentIds = Array.isArray(presentIds) ? presentIds.slice() : allMemberIds.slice();
    const effectiveWitnesses = RP.computeWitnessesForMessage({
      presentIds: effectivePresentIds,
      presenceStates: st.presence_states,
      whisperToId,
      allMemberIds,
    });

    // 1. Combined cheap extraction call (scene + needs + moods + state + NPCs + memories + beliefs + knowledge + goals)
    let newMemories = [];
    let newNpcs = [];
    if (set.autoExtract && set.extractEvery > 0 && turnCount % set.extractEvery === 0 && !r.stopRequested) {
      const includeMemories = set.characterSpaces && set.memoryEvery > 0 && turnCount % set.memoryEvery === 0;
      const includeGoals = set.characterSpaces && set.goalEvolveEvery > 0 && turnCount % set.goalEvolveEvery === 0;
      try {
        const exMsgs = RP.buildExtractionPrompt({
          recentMessages: turnMessages,
          characters: allChars,
          storyState: st,
          userName,
          includeMemories,
          includeGoals,
        });
        const raw = await this._lmSimpleCall(r, exMsgs, { maxTokens: 1100, temperature: 0.15, timeoutMs: 120000 });
        const parsed = RP.parseExtractionResult(raw);
        if (parsed.ok) {
          const applied = RP.applyExtractionResult(st, parsed, {
            presentIds: effectivePresentIds,
            presenceStates: st.presence_states,
            turnCount,
            chars: allChars,
            userName,
            whisperToId,
          });
          st = applied.storyState;
          newMemories = applied.newMemories;
          newNpcs = applied.newNpcs;
        }
      } catch (e) {
        if (!r.stopRequested) this.log.warn?.(`[runs] story extraction skipped: ${e.message || e}`);
      }
    }

    // 1b (v2.12.5): Plot director background pass every N turns (uses backgroundModel when set)
    if (RP.shouldRunPlotDirector(st, turnCount) && !r.stopRequested) {
      try {
        const pdMsgs = RP.buildPlotDirectorPrompt({ storyState: st, characters: allChars, recentMessages: turnMessages, userName });
        const rawPd = await this._lmSimpleCall(r, pdMsgs, { maxTokens: 160, temperature: 0.45, timeoutMs: 25000 });
        const pd = RP.parsePlotDirectorResult(rawPd);
        if (pd.ok && pd.note) {
          st = { ...st, director: { ...pd, turn: turnCount, updatedAt: new Date().toISOString() } };
        }
      } catch (e) {
        if (!r.stopRequested) this.log.warn?.(`[runs] plot director skipped: ${e.message || e}`);
      }
    }

    // 2. Persist new per-character memories to rp_character_memories (sealed/RLS per-user)
    if (newMemories.length && r.userId && r.convId && !r.stopRequested) {
      try {
        const nowIso = new Date().toISOString();
        const rows = newMemories.map((m) => ({
          id: crypto.randomUUID(),
          user_id: r.userId,
          chat_id: r.convId,
          character_id: m.character_id,
          content: m.content,
          importance: m.importance,
          tags: m.tags || [],
          turn_created: m.turn_created || turnCount,
          last_recalled_turn: m.last_recalled_turn || turnCount,
          source: m.source || "witnessed",
          faded: false,
          created_at: nowIso,
          updated_at: nowIso,
        }));
        await this._rest(r.userId, "POST", "rp_character_memories", rows, "return=minimal");
      } catch (e) {
        this.log.warn?.(`[runs] rp_character_memories save failed: ${e.message || e}`);
      }
    }

    // 3. Auto-save on-the-fly NPCs into a chat-scoped lorebook
    const createdNpcs = [];
    if (set.autoNpcs && newNpcs.length && r.userId && r.convId && !r.stopRequested) {
      try {
        let bookId = st.npc_lorebook_id;
        const nowIso = new Date().toISOString();
        if (!bookId) {
          bookId = crypto.randomUUID();
          await this._rest(r.userId, "POST", "rp_lorebooks", {
            id: bookId, user_id: r.userId, name: "Story NPCs", description: "Auto-discovered side characters for this story",
            scope: "chat", chat_id: r.convId, scan_depth: 6, token_budget: 768, recursive: false, enabled: true,
            created_at: nowIso, updated_at: nowIso,
          }, "return=minimal");
          st.npc_lorebook_id = bookId;
        }
        for (const npc of newNpcs) {
          const entryRow = {
            id: crypto.randomUUID(),
            user_id: r.userId,
            lorebook_id: bookId,
            uid: Math.floor(Math.random() * 100000),
            comment: "NPC: " + npc.name,
            keys: [npc.name],
            content: npc.name + (npc.description ? " — " + npc.description : "") + " (First appeared turn " + npc.firstAppearanceTurn + ")",
            enabled: true,
            position: "before_char",
            insertion_order: 80,
            created_at: nowIso,
            updated_at: nowIso,
          };
          await this._rest(r.userId, "POST", "rp_lorebook_entries", entryRow, "return=minimal");
          createdNpcs.push({ ...npc, entryId: entryRow.id, lorebookId: bookId });
        }
      } catch (e) {
        this.log.warn?.(`[runs] auto-NPC save failed: ${e.message || e}`);
      }
    }

    // 4. Optional proactive character action (when allowed, e.g. auto mode or configured chance)
    let proactiveRow = null;
    if (allowProactive && set.proactiveActions && set.proactiveChance > 0 && allChars.length && !r.stopRequested) {
      const presentChars = allChars.filter((c) => effectiveWitnesses.includes(c.id));
      const candidates = presentChars.filter((c) => {
        const sp = RP.ensureCharacterSpace(st, c.id, c);
        return (sp.goals.shortTerm.some((g) => g.status === "active") || sp.goals.longTerm.some((g) => g.status === "active"));
      });
      const pool = candidates.length ? candidates : presentChars;
      if (pool.length && Math.random() <= set.proactiveChance) {
        const pick = pool[Math.floor(Math.random() * pool.length)];
        const sp = RP.ensureCharacterSpace(st, pick.id, pick);
        try {
          const pMsgs = RP.buildProactiveActionPrompt({ char: pick, space: sp, scene: st.scene, recentMessages: turnMessages, presentChars, userName });
          const raw = await this._lmSimpleCall(r, pMsgs, { maxTokens: 160, temperature: 0.5, timeoutMs: 15000 });
          const dec = RP.parseProactiveDecision(raw);
          if (dec.act && dec.action) {
            const nowIso = new Date().toISOString();
            const msgId = crypto.randomUUID();
            const extra = { model: r.model, proactive: true, move: dec.move, witnesses: effectiveWitnesses.slice() };
            proactiveRow = {
              id: msgId, user_id: r.userId, chat_id: r.convId,
              role: "assistant", speaker_id: pick.id, speaker_name: pick.name,
              swipes: ["*" + dec.action + "*"], swipe_id: 0, hidden: false, pinned: false, is_system: false,
              extra, seq: nextSeq++, created_at: nowIso, updated_at: nowIso,
            };
            r.pendingRpSave.push({ method: "POST", id: msgId, body: proactiveRow });
            await this._flush(r);
            this._emit(r, "rpmsg", { id: msgId, mode: "new", row: proactiveRow, content: proactiveRow.swipes[0], extra, speaker_id: pick.id, speaker_name: pick.name });
            turnMessages.push(proactiveRow);
            if (st.last_extraction) st.last_extraction.proactiveAction = { character: pick.name, action: dec.action, move: dec.move };
          }
        } catch (e) {
          if (!r.stopRequested) this.log.warn?.(`[runs] proactive action skipped: ${e.message || e}`);
        }
      }
    }

    // 5. Optional probabilistic world event
    if (allowWorldEvent && set.worldEvents && set.worldEventChance > 0 && Math.random() <= set.worldEventChance && !r.stopRequested) {
      try {
        const wMsgs = RP.buildWorldEventPrompt({ scene: st.scene, state: st.state, recentMessages: turnMessages });
        const evText = (await this._lmSimpleCall(r, wMsgs, { maxTokens: 150, temperature: 0.75, timeoutMs: 15000 })).trim();
        if (evText) {
          const nowIso = new Date().toISOString();
          const msgId = crypto.randomUUID();
          const extra = { model: r.model, world_event: true, witnesses: effectiveWitnesses.slice() };
          const row = {
            id: msgId, user_id: r.userId, chat_id: r.convId,
            role: "system", speaker_id: null, speaker_name: "World Event",
            swipes: [evText], swipe_id: 0, hidden: false, pinned: false, is_system: true,
            extra, seq: nextSeq++, created_at: nowIso, updated_at: nowIso,
          };
          r.pendingRpSave.push({ method: "POST", id: msgId, body: row });
          await this._flush(r);
          this._emit(r, "rpmsg", { id: msgId, mode: "new", row, content: evText, extra, speaker_id: null, speaker_name: "World Event" });
          turnMessages.push(row);
          if (st.last_extraction) st.last_extraction.worldEvent = evText;
        }
      } catch (e) {
        if (!r.stopRequested) this.log.warn?.(`[runs] world event skipped: ${e.message || e}`);
      }
    }

    // Persist updated story_state to rp_chats and emit rpstory SSE.
    // Keep view-mode / UI settings the user changed while this update was running.
    const latestUi = await this._rpLoadStoryState(r);
    if (latestUi && latestUi.settings && typeof latestUi.settings === "object") {
      st.settings = { ...(st.settings || {}), viewMode: latestUi.settings.viewMode || st.settings?.viewMode };
    }
    // v2.11.1: mirror each character's evolving inner opinions into the Relationships tab.
    let syncedRelationships = null;
    if (r.userId && r.convId && !r.stopRequested) {
      try {
        const nsRes = await this._rest(r.userId, "GET", "rp_chats?id=eq." + encodeURIComponent(r.convId) + "&select=natural_state");
        const nsRows = await nsRes.json();
        const ns = nsRows?.[0]?.natural_state && typeof nsRows[0].natural_state === "object" ? nsRows[0].natural_state : {};
        if (ns.settings?.relationships !== false) {
          const sync = RP.syncRelationshipsFromOpinions(Array.isArray(ns.relationships) ? ns.relationships : [], st, allChars, { userName });
          if (sync.changed > 0) {
            await this._patchConv(r, { natural_state: { ...ns, relationships: sync.relationships } });
            syncedRelationships = sync.relationships;
          }
        }
      } catch (e) {
        if (!r.stopRequested) this.log.warn?.("[runs] relationship sync skipped: " + (e.message || e));
      }
    }
    await this._patchConv(r, { story_state: st, updated_at: new Date().toISOString() });
    this._emit(r, "rpstory", { storyState: st, newMemories, createdNpcs, ...(syncedRelationships ? { relationships: syncedRelationships } : {}) });
    return { storyState: st, nextSeq };
  }

  async _runRoleplayTurnPlan(r, plan, sampler) {
    const group = plan.group || null;
    const allChars = Array.isArray(plan.characters) ? plan.characters.map((c) => RP.normalizeCharacter(c)) : [];
    const charsById = new Map(allChars.map((c) => [c.id, c]));
    const nat = RP.normalizeNaturalSettings(plan.naturalSettings, group?.natural_settings);
    const allMemberIds = (Array.isArray(group?.members) ? group.members : []).filter((m) => !m.muted && charsById.has(m.character_id)).map((m) => m.character_id);
    let presentIds = nat.scenePresence && Array.isArray(plan.presentIds)
      ? plan.presentIds.filter((id) => allMemberIds.includes(id))
      : allMemberIds.slice();
    const turnMessages = Array.isArray(plan.messages) ? plan.messages.slice() : [];
    const persona = plan.persona || { name: "User", description: "" };
    const userName = persona?.name || "User";
    const lorebooks = Array.isArray(plan.lorebooks) ? plan.lorebooks : [];
    const relationships = Array.isArray(plan.relationships) ? plan.relationships : [];
    let nextSeq = Number.isFinite(Number(plan.nextSeq)) ? Number(plan.nextSeq) : turnMessages.length;
    let storyState = plan.storyState ? RP.normalizeStoryState(plan.storyState) : null;
    r.bgDefault = await this._rpGlobalBackgroundModel(r);
    r.bgModel = RP.resolveBackgroundModel(storyState, r.model, r.bgDefault);
    // v2.11.1: trust the rig's loaded context over whatever the page sent (older pages sent 8192).
    {
      const loadedCtx = Number(plan.loadedContext) || await this._loadedContextLength(r.model);
      const override = plan.contextOverride !== undefined ? Number(plan.contextOverride) || 0 : Number(storyState?.settings?.contextSize) || 0;
      plan = { ...plan, maxContext: RP.resolveRoleplayContext({ loadedContext: loadedCtx, override, fallback: Number(plan.maxContext) || 8192 }) };
    }
    const memoriesByChar = plan.memoriesByChar && typeof plan.memoriesByChar === "object" ? plan.memoriesByChar : {};
    const presenceStates = storyState?.presence_states || {};
    const effectiveWitnesses = RP.computeWitnessesForMessage({ presentIds, presenceStates, allMemberIds });

    // Step 0 (v2.7.0): Narrator mode — single story-prose voice weaving setting, actions & dialogue
    if (storyState?.settings?.narratorMode && !plan.forceSpeakerId) {
      const activeGroupMembers = allMemberIds.map((id) => charsById.get(id)).filter(Boolean);
      const narrSampler = RP.resolveNarratorSampler(sampler);
      const built = RP.buildNarratorPrompt({
        group, groupMembers: activeGroupMembers, persona, messages: turnMessages,
        lorebooks, timedState: plan.timedState || null, authorNote: plan.authorNote || null,
        summary: plan.summary || "", memoryNotes: Array.isArray(plan.memoryNotes) ? plan.memoryNotes : [],
        storyState, presentIds: nat.scenePresence ? presentIds : allMemberIds,
        maxContext: Number(plan.maxContext) || 8192, maxResponseTokens: narrSampler.max_tokens,
      });
      this._emit(r, "rpturn", { index: 0, total: 1, speakerId: null, speakerName: "Narrator", avatar: "", promptTokens: built.promptTokens, storyMeta: built.storyMeta });
      this._emit(r, "rptyping", { speakerId: null, speakerName: "Narrator", label: "Narrator is writing…", delayMs: 0, index: 0, total: 1 });
      let res = await this._streamRoleplayOnce(r, built.messages, narrSampler, { enabled: false }, { speakerId: null, turnIndex: 0 });
      if (r.stopRequested) return this._finish(r, "stopped");
      if (res.err) {
        const why = res.err.friendly ? res.err.message : (describeUpstreamError(res.err) || res.err.message || String(res.err));
        this._emit(r, "error", { message: why });
        this._stage(r, "error", { message: why });
        return this._finish(r, "error");
      }
      let parsed = RP.extractNarratorText(res.content, res.reasoning);
      if (parsed.empty && !r.stopRequested) {
        // v2.12.2: reasoning model burned max_tokens inside <think>; retry once with noThink and higher budget.
        const retrySampler = { ...narrSampler, max_tokens: Math.max(narrSampler.max_tokens, 1400) };
        const retryRes = await this._streamRoleplayOnce(r, built.messages, retrySampler, { enabled: false }, { speakerId: null, turnIndex: 0 }, { noThink: true });
        if (r.stopRequested) return this._finish(r, "stopped");
        if (!retryRes.err) {
          const p2 = RP.extractNarratorText(retryRes.content, retryRes.reasoning, { allowThinkFallback: true });
          if (!p2.empty) { res = retryRes; parsed = p2; }
          else parsed = RP.extractNarratorText(res.content, res.reasoning, { allowThinkFallback: true });
        } else {
          parsed = RP.extractNarratorText(res.content, res.reasoning, { allowThinkFallback: true });
        }
      }
      const cleanProse = parsed.prose;
      const full = cleanProse ? ((parsed.reasoning && !parsed.usedFallback ? "<think>" + parsed.reasoning + "</think>\n\n" : "") + cleanProse) : "";
      if (cleanProse) {
        const nowIso = new Date().toISOString();
        const msgId = crypto.randomUUID();
        const extra = { model: r.model, narrator: true, witnesses: effectiveWitnesses.slice() };
        const row = {
          id: msgId, user_id: r.userId, chat_id: r.convId,
          role: "assistant", speaker_id: null, speaker_name: "Narrator",
          swipes: [full], swipe_id: 0, hidden: false, pinned: false, is_system: false,
          extra, seq: nextSeq++, created_at: nowIso, updated_at: nowIso,
        };
        r.pendingRpSave.push({ method: "POST", id: msgId, body: row });
        await this._flush(r);
        this._emit(r, "rpmsg", { id: msgId, mode: "new", row, content: full, extra, speaker_id: null, speaker_name: "Narrator", turnIndex: 0 });
        turnMessages.push(row);
      }
      if (built.lorebookResult?.nextTimedState) {
        await this._patchConv(r, { timed_state: built.lorebookResult.nextTimedState, updated_at: new Date().toISOString() });
      }
      await this._rpStorySlot(r, {
        storyState, turnMessages, allChars: activeGroupMembers, presentIds, userName,
        allowProactive: !!plan.allowProactive, allowWorldEvent: !!plan.allowWorldEvent, nextSeq,
      });
      return this._finish(r, r.stopRequested ? "stopped" : "done");
    }

    // Step 1: Decide speaker(s) (smart LM call or forced/fallback)
    let speakers = [];
    let thinkers = [];
    let decision = null;
    const strategy = group?.activation_strategy || "natural_smart";
    const useSmart = !plan.forceSpeakerId && (strategy === "natural_smart" || (strategy === "natural" && nat.smartSpeaker));

    if (plan.forceSpeakerId) {
      const fc = charsById.get(plan.forceSpeakerId);
      if (fc) speakers = [fc];
      decision = {
        mode: "manual", speakers: speakers.map((c) => c.id), speakerIds: speakers.map((c) => c.id),
        speakerNames: speakers.map((c) => c.name), reason: "Manually selected", events: [], fallback: false,
      };
    } else if (useSmart) {
      this._emit(r, "rptyping", { speakerId: null, speakerName: "", label: "Deciding who speaks…", delayMs: 0 });
      const decPrompt = RP.buildSpeakerDecisionPrompt({
        group, charactersById: charsById, presentIds, messages: turnMessages, persona, settings: nat,
      });
      let parsed = null;
      try {
        const raw = await this._lmSimpleCall(r, decPrompt.messages, { maxTokens: 110, temperature: 0.2, timeoutMs: 15000 });
        parsed = RP.parseSpeakerDecision(raw, {
          presentChars: decPrompt.presentChars, allChars: decPrompt.allChars,
          maxSpeakers: decPrompt.cap, allowNoReply: nat.allowNoReply,
          forceAtLeastOne: decPrompt.mustReply, multiReply: nat.multiReply,
          autoDetectPresence: nat.scenePresence && nat.autoDetectPresence,
        });
      } catch (e) {
        if (r.stopRequested) return this._finish(r, "stopped");
        parsed = { ok: false, needsFallback: true, speakers: [], speakerIds: [], speakerNames: [], reason: "Decision call failed: " + (e.message || e), events: [], raw: "", fallback: true };
      }

      // Apply any detected enter/leave presence events
      if (nat.scenePresence && nat.autoDetectPresence && parsed.events?.length) {
        for (const ev of parsed.events) {
          presentIds = RP.applyPresenceEvent(presentIds, allMemberIds, ev.charId, ev.action);
        }
      }

      if (parsed.needsFallback) {
        const fb = RP.pickNextSpeaker(group, charsById, turnMessages, { presentIds: nat.scenePresence ? presentIds : null });
        speakers = fb ? [fb] : [];
        decision = {
          mode: "smart", speakerIds: speakers.map((c) => c.id), speakerNames: speakers.map((c) => c.name),
          reason: parsed.reason || "Fallback to rule-based Natural", events: parsed.events || [],
          raw: parsed.raw || "", promptPreview: decPrompt.promptPreview, fallback: true, presentIds,
          at: new Date().toISOString(),
        };
      } else {
        speakers = parsed.speakers;
        thinkers = Array.isArray(parsed.thinkers) ? parsed.thinkers.slice(0, 2) : [];
        decision = {
          mode: "smart", speakerIds: parsed.speakerIds, speakerNames: parsed.speakerNames,
          thinkerIds: thinkers.map((c) => c.id), thinkerNames: thinkers.map((c) => c.name),
          reason: parsed.reason || "", events: parsed.events || [],
          raw: parsed.raw || "", promptPreview: decPrompt.promptPreview, fallback: false, presentIds,
          at: new Date().toISOString(),
        };
      }
    } else {
      const sp = RP.pickNextSpeaker(group, charsById, turnMessages, { presentIds: nat.scenePresence ? presentIds : null });
      speakers = sp ? [sp] : [];
      decision = {
        mode: strategy, speakerIds: speakers.map((c) => c.id), speakerNames: speakers.map((c) => c.name),
        reason: "Rule-based (" + strategy + ")", events: [], fallback: false, presentIds, at: new Date().toISOString(),
      };
    }

    this._emit(r, "rpdecision", decision);

    // Persist updated natural_state (present_ids + last_decision) to rp_chats
    const baseNaturalState = plan.naturalState && typeof plan.naturalState === "object" ? { ...plan.naturalState } : {};
    const nextNaturalState = { ...baseNaturalState, present_ids: presentIds, last_decision: decision };
    await this._patchConv(r, { natural_state: nextNaturalState, updated_at: new Date().toISOString() });

    if (r.stopRequested) return this._finish(r, "stopped");

    // Step 2: Zero-speaker (no reply) case
    if (!speakers.length) {
      this._emit(r, "rpnoreply", { reason: decision.reason || "No character chose to speak." });
      return this._finish(r, "done");
    }

    // Step 3: Chained speaker loop with per-character prompts, cleaner, dedup & human-like pacing
    const activeGroupMembers = allMemberIds.map((id) => charsById.get(id)).filter(Boolean);
    const usePrivateChats = !!(nat.separateChats && group && activeGroupMembers.length > 0);
    const privMap = usePrivateChats
      ? await this._rpLoadPrivateChats(r, { members: activeGroupMembers, turnMessages, userName, charsById, presenceStates })
      : null;
    let prevReplyText = "";
    let lastErr = null;
    let timedState = plan.timedState || null;

    for (let i = 0; i < speakers.length; i++) {
      if (r.stopRequested) return this._finish(r, "stopped");
      const sp = speakers[i];

      // Feature 6: Human-like pacing delay between chained replies
      if (i > 0 && nat.typingAndPacing) {
        const delayMs = RP.computePacingDelay(prevReplyText, nat, { isGroup: true });
        if (delayMs > 0) {
          this._emit(r, "rptyping", { speakerId: sp.id, speakerName: sp.name, avatar: sp.avatar || "", delayMs, index: i, total: speakers.length });
          await this._sleepInterruptible(r, delayMs);
          if (r.stopRequested) return this._finish(r, "stopped");
        }
      }

      const otherNames = activeGroupMembers.filter((m) => m.id !== sp.id).map((m) => m.name);
      const recentQuery = turnMessages.slice(-4).map((m) => RP.activeSwipeText(m)).join(" ");
      const charMems = Array.isArray(memoriesByChar[sp.id]) ? memoriesByChar[sp.id] : [];
      const recalled = storyState?.settings?.characterSpaces
        ? RP.recallCharacterMemories(charMems, recentQuery, { currentTurn: storyState.scene?.turnCount || 0 }).recalled
        : [];
      if (storyState?.settings?.characterSpaces && storyState?.settings?.seedStartingGoals) {
        const seeded = await this._rpMaybeSeedCharacterSpaces(r, storyState, [sp], { scenario: group?.scenario_override || "", group, userName });
        if (seeded.seededCount > 0) storyState = seeded.storyState;
      }
      const privSlot = usePrivateChats ? privMap?.get(sp.id) : null;
      const buildForSpeaker = (antiRepeatPhrases = []) => usePrivateChats
        ? RP.buildPrivateChatPrompt({
            character: sp, group, groupMembers: activeGroupMembers, persona,
            privateEntries: privSlot?.entries || [],
            scanMessages: turnMessages,
            privateSummary: privSlot?.meta?.summary || "",
            privateSummaryUpToSeq: privSlot?.meta?.summary_up_to_seq ?? -1,
            lorebooks, timedState, authorNote: plan.authorNote || null,
            memoryNotes: Array.isArray(plan.memoryNotes) ? plan.memoryNotes : [],
            templatePreset: plan.templatePreset || "chat_completion",
            maxContext: Number(plan.maxContext) || 8192, maxResponseTokens: Number(sampler?.max_tokens) || 512,
            naturalSettings: nat, presentIds: nat.scenePresence ? presentIds : null,
            relationships, antiRepeatPhrases, storyState, recalledMemories: recalled,
          })
        : RP.buildRoleplayPrompt({
            character: sp, group, groupMembers: activeGroupMembers, persona, messages: turnMessages,
            lorebooks, timedState, authorNote: plan.authorNote || null,
            summary: plan.summary || "", summarySettings: plan.summarySettings || null,
            memoryNotes: Array.isArray(plan.memoryNotes) ? plan.memoryNotes : [],
            templatePreset: plan.templatePreset || "chat_completion",
            maxContext: Number(plan.maxContext) || 8192, maxResponseTokens: Number(sampler?.max_tokens) || 512,
            mode: "normal", naturalSettings: nat, presentIds: nat.scenePresence ? presentIds : null,
            relationships, antiRepeatPhrases, storyState, recalledMemories: recalled,
          });

      let built = buildForSpeaker([]);
      timedState = built.lorebookResult?.nextTimedState || timedState;
      const mergedSampler = {
        ...sampler,
        stop: [...(Array.isArray(sampler?.stop) ? sampler.stop : []), ...(built.naturalMeta?.stopStrings || [])].slice(0, 8),
      };
      const cleanerOpts = nat.cleanerReplies
        ? {
            enabled: true, speakerName: sp.name, userName, otherNames,
            stopAtOtherSpeakers: nat.stopAtOtherSpeakers !== false,
            stripLeadingName: nat.stripLeadingName !== false,
          }
        : { enabled: false };

      this._emit(r, "rpturn", { index: i, total: speakers.length, speakerId: sp.id, speakerName: sp.name, avatar: sp.avatar || "", naturalMeta: built.naturalMeta, promptTokens: built.promptTokens, ...(built.privateChatMeta ? { privateChatMeta: built.privateChatMeta } : {}) });
      this._emit(r, "rptyping", { speakerId: sp.id, speakerName: sp.name, avatar: sp.avatar || "", delayMs: 0, index: i, total: speakers.length });

      r.partial = { content: "", reasoning: "" };
      let res = await this._streamRoleplayOnce(r, built.messages, mergedSampler, cleanerOpts, { speakerId: sp.id, turnIndex: i });
      if (r.stopRequested) return this._finish(r, "stopped");
      if (res.err) { lastErr = res.err; break; }

      // Feature 5: N-gram repetition check -> single light regeneration if repeated phrases detected
      if (nat.cleanerReplies && nat.dedupPhrases && res.content) {
        const recentAsst = turnMessages.filter((m) => m.role === "assistant" && !m.hidden).slice(-6).map((m) => RP.activeSwipeText(m));
        const rep = RP.detectRepeatedPhrases(res.content, recentAsst);
        if (rep.hasRepetition && rep.phrases.length) {
          built = buildForSpeaker(rep.phrases);
          this._emit(r, "rpretry", { index: i, speakerId: sp.id, reason: "Avoiding repeated phrases", phrases: rep.phrases });
          r.partial = { content: "", reasoning: "" };
          const retryRes = await this._streamRoleplayOnce(r, built.messages, mergedSampler, cleanerOpts, { speakerId: sp.id, turnIndex: i });
          if (r.stopRequested) return this._finish(r, "stopped");
          if (!retryRes.err && retryRes.content.trim()) res = retryRes;
        }
      }

      const repaired = await this._rpRepairReply(r, res, { messages: built.messages, sampler: mergedSampler, cleanerOpts, speaker: sp, members: activeGroupMembers, nat, emitExtra: { speakerId: sp.id, turnIndex: i }, isPrivateChat: usePrivateChats });
      if (r.stopRequested) return this._finish(r, "stopped");
      res = repaired.res;
      let rawContent = repaired.rawContent;
      let thought = repaired.thought;
      let saveSp = repaired.saveSp;
      let full = repaired.full;
      const turnDrafts = Array.isArray(repaired.drafts) ? repaired.drafts.slice() : [];
      if (repaired.silent) {
        storyState = await this._rpRecordSilentThought(r, { speaker: sp, thought, storyState, privMap, usePrivateChats, reason: "chose to think silently" });
        continue;
      }
      if (repaired.silent) {
        storyState = await this._rpRecordSilentThought(r, { speaker: sp, thought, storyState, privMap, usePrivateChats, reason: "chose to think silently" });
        continue;
      }
      if (repaired.empty) {
        this._emit(r, "rpempty", { speakerId: sp.id, speakerName: sp.name, message: sp.name + " returned an empty reply. Retry?" });
        continue;
      }
      if (usePrivateChats && nat.separateChatsDraftRevise && !r.stopRequested) {
        turnDrafts.push({ text: rawContent, reason: "initial draft" });
        const revMsgs = RP.buildPrivateDraftRevisePrompt({
          character: sp, draftReply: rawContent, draftThought: thought,
          recentPerceptions: (privSlot?.entries || []).filter((e) => e.kind === "perception"),
          userName,
        });
        const revRes = await this._lmCompleteShort(r, revMsgs, { max_tokens: Number(sampler?.max_tokens) || 512, temperature: Number(sampler?.temperature ?? 0.7), model: r.model });
        if (!r.stopRequested && revRes?.content) {
          const parsedRev = RP.parsePrivateChatReply(revRes.content, { reasoning: revRes.reasoning || "" });
          if (parsedRev.reply && !RP.isEmptyVisibleReply(parsedRev.reply)) {
            rawContent = parsedRev.reply;
            full = parsedRev.reply;
            if (parsedRev.thought) thought = [thought, "[Revision] " + parsedRev.thought].filter(Boolean).join("\n\n");
          }
        }
      }

      const nowIso = new Date().toISOString();
      const msgId = crypto.randomUUID();
      const extra = { model: r.model, ...(usePrivateChats ? { private_chat: true } : {}) };
      if (nat.scenePresence || storyState?.settings?.perceptionLimits) {
        extra.witnesses = RP.computeWitnessesForMessage({ presentIds, presenceStates, allMemberIds });
        if (Object.keys(presenceStates).length) extra.perception = { ...presenceStates };
      }
      if (thought && !usePrivateChats) extra.thoughts = [thought];
      if (i === 0 && decision) extra.speaker_decision = { speakers: decision.speakerNames, reason: decision.reason, events: decision.events, mode: decision.mode, fallback: decision.fallback };
      const row = {
        id: msgId, user_id: r.userId, chat_id: r.convId,
        role: "assistant", speaker_id: saveSp.id, speaker_name: saveSp.name,
        swipes: [full], swipe_id: 0, hidden: false, pinned: false, is_system: false,
        extra, seq: nextSeq++, created_at: nowIso, updated_at: nowIso,
      };
      r.pendingRpSave.push({ method: "POST", id: msgId, body: row });
      await this._flush(r);
      this._emit(r, "rpmsg", { id: msgId, mode: "new", row, content: full, extra, speaker_id: saveSp.id, speaker_name: saveSp.name, turnIndex: i });
      turnMessages.push(row);
      prevReplyText = rawContent;
      if (usePrivateChats) {
        await this._rpRecordPrivateTurnAndPropagate(r, privMap, {
          speaker: saveSp, mainRow: row, replyText: rawContent, thought, drafts: turnDrafts,
          recalledMemories: recalled, allMembers: activeGroupMembers, userName, charsById, presenceStates,
        });
        await this._rpMaybeSummarizePrivateChat(r, privMap, { speaker: saveSp, nat });
      }
      if (thought && storyState && saveSp?.id) {
        storyState = RP.appendThoughtToSpace(storyState, saveSp.id, thought, { turn: storyState.scene?.turnCount || 0, silent: false, char: saveSp });
      }
      if (!r.stopRequested && storyState && i === speakers.length - 1) {
        await this._rpStorySlot(r, { storyState, turnMessages, allChars: activeGroupMembers, presentIds, userName, allowProactive: !!plan.allowProactive, allowWorldEvent: !!plan.allowWorldEvent, nextSeq });
        const freshMid = await this._rpLoadStoryState(r);
        if (freshMid) { storyState = RP.normalizeStoryState(freshMid); }
      }
    }

    // v2.11.0: low-priority, capped silent thought beats for non-speaking thinkers (never blocks speakers, never triggers follow-ups)
    if (!r.stopRequested && thinkers.length && storyState) {
      for (const thChar of thinkers.slice(0, 2)) {
        if (r.stopRequested) break;
        try {
          const privSlot = usePrivateChats ? privMap?.get(thChar.id) : null;
          const charMems = memoriesByChar[thChar.id] || [];
          const recentQuery = turnMessages.slice(-4).map((m) => RP.extractThought(RP.activeSwipeText(m)).publicText).join(" ");
          const recalled = storyState?.settings?.characterSpaces
            ? RP.recallCharacterMemories(charMems, recentQuery, { currentTurn: storyState.scene?.turnCount || 0 }).recalled
            : [];
          const thMsgs = RP.buildSilentThoughtPrompt({
            character: thChar, groupMembers: activeGroupMembers, persona, messages: turnMessages,
            storyState, recalledMemories: recalled, privateEntries: privSlot?.entries || [], privateSummary: privSlot?.meta?.summary || "",
          });
          const rawTh = await this._lmSimpleCall(r, thMsgs, { maxTokens: 180, temperature: 0.75, timeoutMs: 25000, noThink: true, model: r.model });
          const ex = RP.extractThought(rawTh);
          const cleanTh = (ex.thought || ex.publicText || "").replace(/<\/?(?:thought|think|silent|pass)\s*\/?>/gi, "").trim();
          if (cleanTh) {
            storyState = await this._rpRecordSilentThought(r, { speaker: thChar, thought: cleanTh, storyState, privMap, usePrivateChats, reason: "private reaction" });
          }
        } catch {}
      }
    }

    if (timedState) {
      await this._patchConv(r, { timed_state: timedState, updated_at: new Date().toISOString() });
    }
    if (lastErr) {
      const why = lastErr.friendly ? lastErr.message : (describeUpstreamError(lastErr) || lastErr.message || String(lastErr));
      this._emit(r, "error", { message: why });
      this._stage(r, "error", { message: why });
      return this._finish(r, "error");
    }
    // v2.8.0: follow-up rounds — other characters may keep the conversation going.
    if (!r.stopRequested && nat.followUps && turnMessages.some((m) => m.role === "assistant" && m.speaker_id)) {
      const fu = await this._runFollowUpChain(r, {
        group, charsById, nat, sampler, plan, storyState, persona, userName, turnMessages, presentIds, nextSeq, timedState,
        savedNaturalState: nextNaturalState, privMap, usePrivateChats,
      });
      nextSeq = fu.nextSeq;
      timedState = fu.timedState || timedState;
    }
    return this._finish(r, r.stopRequested ? "stopped" : "done");
  }
  // Priority slot: a due story update runs right after the reply that made it due, before the next
  // chained reply or queued user message. Own AbortController + timeout; failure never breaks replies.
  async _rpStorySlot(r, args) {
    if (!args || !args.storyState || r.stopRequested) return null;
    const s = r.convId ? this._rpSched(r.convId) : null;
    if (r.bgDefault == null) r.bgDefault = await this._rpGlobalBackgroundModel(r);
    const bgModel = RP.resolveBackgroundModel(args.storyState, r.model, r.bgDefault || "");
    const parallel = !!(bgModel && r.model && bgModel !== r.model);
    // v2.12.3: if a parallel CPU background job is already in flight, defer this one instead of piling up.
    if (parallel && s && s.bgRunning) {
      s.bg = { args, r, queuedAt: Date.now(), tries: (s.bg?.tries || 0) };
      return args.storyState;
    }
    const ctrl = new AbortController();
    const job = { ctrl, cancelled: false, parallel, payload: { args, r } };
    job.done = new Promise((res) => { job.finish = res; });
    r.bgSlotJob = job;
    const jr = {
      id: r.id + "-bg", kind: "roleplay", convId: r.convId, userId: r.userId, model: r.model, bgModel,
      stopRequested: false, ctrl: null, bgJob: job, pendingRpSave: [], pendingSave: [], subs: new Set(), seq: 0, events: [], bytes: 0,
      vaultSecret: r.vaultSecret,
    };
    if (s) { s.bgRunning = job; s.bgPhase = "running"; }
    if (!parallel) {
      this._emit(r, "rpqueue", { busy: "story update", next: ["Updating story…"], storyUpdatePending: true });
      this._emit(r, "rptyping", { speakerId: null, speakerName: "", label: "Updating story…", delayMs: 0 });
    }
    const timeoutMs = parallel ? (this.rpBgParallelTimeoutMs ?? 180000) : (this.rpBgTimeoutMs ?? 60000);
    const execJob = async () => {
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; job.cancelled = true; try { ctrl.abort(); } catch {} }, timeoutMs);
      let result = null;
      try {
        const fresh = await this._rpLoadStoryState(r);
        const base = fresh ? RP.normalizeStoryState(fresh) : args.storyState;
        result = await this._runStoryPostTurn(jr, { ...args, storyState: base });
        if (timedOut) throw new Error("story update timed out");
        // Forward saved rows (proactive actions, world events) and the new state to the watching browser.
        for (const ev of jr.events) {
          if (ev.type === "rpmsg" || ev.type === "rpstory") this._emit(r, ev.type, ev.data);
        }
        if (s) { s.bg = null; s.log.push({ job: "story update", ok: true, parallel, at: Date.now() }); }
      } catch (e) {
        if (s) {
          s.bg = { args, r, queuedAt: Date.now(), tries: (s.bg?.tries || 0) };
          s.log.push({ job: "story update", ok: false, parallel, why: String(e.message || e), at: Date.now() });
        }
        this.log.warn?.(`[runs] story update deferred: ${e.message || e}`);
      } finally {
        clearTimeout(timer);
        if (s && s.bgRunning === job) { s.bgRunning = null; s.bgPhase = null; }
        if (r.bgSlotJob === job) r.bgSlotJob = null;
        job.finish();
        this._emit(r, "rpqueue", s ? this._rpQueueState(s) : { busy: null, next: [] });
      }
      return result;
    };
    const runPromise = execJob();
    if (!parallel) return await runPromise;
    // Separate background model (e.g. CPU-only Qwen3-4B): wait only a short grace period so the next reply is never blocked.
    const graceMs = Math.max(0, Number(this.rpBgParallelGraceMs ?? 450));
    const raced = await Promise.race([
      runPromise.then((res) => ({ done: true, res })),
      new Promise((resolve) => setTimeout(() => resolve({ done: false, res: null }), graceMs)),
    ]);
    return raced.done ? raced.res : args.storyState;
  }

  // ---------- v2.8.0: follow-up replies (characters keep talking, momentum-driven) ----------
  _followUpCandidates(group, charsById, presentIds, storyState, nat) {
    const members = Array.isArray(group?.members) ? group.members : [];
    const present = new Set(nat.scenePresence ? presentIds : members.map((m) => m.character_id));
    const states = storyState?.presence_states || {};
    return members
      .filter((m) => !m.muted && charsById.has(m.character_id) && present.has(m.character_id))
      .filter((m) => (states[m.character_id] || "present") === "present")
      .map((m) => { const c = charsById.get(m.character_id); return { id: c.id, name: c.name, talkativeness: Number(m.talkativeness ?? c.talkativeness ?? 0.5) }; });
  }

  // Replies since the user's last message (decay counters + chain length).
  _followUpCountsSinceUser(messages) {
    const counts = {};
    let chain = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.hidden) continue;
      if (m.role === "user") break;
      if (m.role === "assistant" && m.speaker_id) { counts[m.speaker_id] = (counts[m.speaker_id] || 0) + 1; chain++; }
    }
    return { counts, chain };
  }

  async _runFollowUpChain(r, ctx) {
    const { group, charsById, nat, sampler, plan, persona, userName, turnMessages, privMap = null, usePrivateChats = false } = ctx;
    let storyState = ctx.storyState;
    let presentIds = ctx.presentIds;
    let nextSeq = ctx.nextSeq;
    let timedState = ctx.timedState;
    const allMemberIds = (Array.isArray(group?.members) ? group.members : []).filter((m) => !m.muted && charsById.has(m.character_id)).map((m) => m.character_id);
    const activeGroupMembers = allMemberIds.map((id) => charsById.get(id)).filter(Boolean);
    const presenceStates = storyState?.presence_states || {};
    const memoriesByChar = plan.memoriesByChar && typeof plan.memoriesByChar === "object" ? plan.memoriesByChar : {};
    const strategy = group?.activation_strategy || "natural_smart";
    const useSmart = strategy === "natural_smart" || (strategy === "natural" && nat.smartSpeaker);
    const log = [];
    const { counts, chain } = this._followUpCountsSinceUser(turnMessages);
    let chainCount = chain;
    let resetNext = false;
    let round = 0;
    const persist = async (last) => {
      const base = plan.naturalState && typeof plan.naturalState === "object" ? plan.naturalState : {};
      // plan.naturalState may be stale; keep the decision saved earlier by re-reading isn't possible, so merge onto last_decision from ctx.
      await this._patchConv(r, { natural_state: { ...base, ...(ctx.savedNaturalState || {}), present_ids: presentIds, last_followup: { ...last, log: log.slice(-12) } }, updated_at: new Date().toISOString() });
    };
    while (true) {
      if (r.stopRequested) break;
      if (r.rpFollowupInterrupt && nat.followUpQueueInterrupts) {
        const info = { continue: false, reason: "Your queued message goes next", interrupted: true, round: [], at: new Date().toISOString() };
        this._emit(r, "rpfollowup", info);
        await persist(info);
        break;
      }
      if (!nat.followUps) break;
      round++;
      const candidates = this._followUpCandidates(group, charsById, presentIds, storyState, nat);
      if (!group || candidates.length < 2) break;
      const lastMsg = [...turnMessages].reverse().find((m) => !m.hidden) || null;
      const lastSpeakerId = lastMsg?.role === "assistant" ? lastMsg.speaker_id : null;
      let judgment = null;
      if (useSmart && candidates.length) {
        const fp = RP.buildFollowUpPrompt({ candidates, messages: turnMessages, persona, lastSpeakerName: charsById.get(lastSpeakerId)?.name || "", counts, round });
        this._emit(r, "rptyping", { speakerId: null, speakerName: "", label: "Seeing who responds…", delayMs: 0 });
        try {
          const raw = await this._lmSimpleCall(r, fp.messages, { maxTokens: 100, temperature: 0.3, timeoutMs: 15000 });
          judgment = RP.parseFollowUpJudgment(raw, candidates);
        } catch { judgment = null; }
        if (r.stopRequested) break;
      }
      const dec = RP.decideFollowUp({ group, candidates, messages: turnMessages, settings: nat, counts, chainCount, judgment, lastSpeakerId, resetDecay: resetNext });
      resetNext = false;
      if (dec.resetDecay) for (const k of Object.keys(counts)) delete counts[k];
      const info = { ...dec, judgment: judgment?.ok ? { momentum: judgment.momentum, signal: judgment.signal, reason: judgment.reason, next: judgment.nextName, continue: judgment.continue } : null, roundIndex: round, chainCount, cap: nat.followUpMaxChain, at: new Date().toISOString() };
      log.push({ roundIndex: round, speakerName: dec.speakerName, continue: dec.continue, momentum: dec.momentum, reason: dec.reason });
      this._emit(r, "rpfollowup", info);
      await persist(info);
      if (!dec.continue) { this._emit(r, "rptyping", { speakerId: null, speakerName: "", label: "", done: true }); break; }
      const sp = charsById.get(dec.speakerId);
      if (!sp) break;
      const chosenRow = (dec.round || []).find((row) => row.id === sp.id) || null;
      if (usePrivateChats && !chosenRow?.addressed) {
        const spSlot = privMap?.get(sp.id);
        const passPrompt = RP.buildPrivatePassCheckPrompt({
          character: sp,
          privateEntries: spSlot?.entries || [],
          privateSummary: spSlot?.meta?.summary || "",
          recentMainLine: lastMsg ? RP.activeSwipeText(lastMsg) : "",
          userName,
          storyState,
        });
        try {
          const passRaw = await this._lmSimpleCall(r, passPrompt.messages, { maxTokens: 90, temperature: 0.2, timeoutMs: 12000 });
          const passDec = RP.parsePrivatePassDecision(passRaw);
          if (!passDec.speak) {
            if (chosenRow) { chosenRow.stake = passDec.stake; chosenRow.stakeReason = passDec.reason || chosenRow.stakeReason; chosenRow.decision = "passed in private chat"; }
            const passInfo = { ...info, continue: false, reason: sp.name + " passed in private chat" + (passDec.reason ? " — " + passDec.reason : "") };
            this._emit(r, "rpfollowup", passInfo);
            await persist(passInfo);
            this._emit(r, "rptyping", { speakerId: null, speakerName: "", label: "", done: true });
            break;
          }
        } catch {}
        if (r.stopRequested) break;
      }

      if (nat.typingAndPacing) {
        const prev = lastMsg ? RP.activeSwipeText(lastMsg) : "";
        const delayMs = RP.computePacingDelay(prev, nat, { isGroup: true });
        this._emit(r, "rptyping", { speakerId: sp.id, speakerName: sp.name, avatar: sp.avatar || "", delayMs, index: round, total: 0 });
        if (delayMs > 0) await this._sleepInterruptible(r, delayMs);
        if (r.stopRequested) break;
      }
      const otherNames = activeGroupMembers.filter((m) => m.id !== sp.id).map((m) => m.name);
      const recentQuery = turnMessages.slice(-4).map((m) => RP.activeSwipeText(m)).join(" ");
      const charMems = Array.isArray(memoriesByChar[sp.id]) ? memoriesByChar[sp.id] : [];
      const recalled = storyState?.settings?.characterSpaces
        ? RP.recallCharacterMemories(charMems, recentQuery, { currentTurn: storyState.scene?.turnCount || 0 }).recalled
        : [];
      if (storyState?.settings?.characterSpaces && storyState?.settings?.seedStartingGoals) {
        const seeded = await this._rpMaybeSeedCharacterSpaces(r, storyState, [sp], { scenario: group?.scenario_override || "", group, userName });
        if (seeded.seededCount > 0) storyState = seeded.storyState;
      }
      const privSlot = usePrivateChats ? privMap?.get(sp.id) : null;
      const buildForSpeaker = (antiRepeatPhrases = []) => usePrivateChats
        ? RP.buildPrivateChatPrompt({
            character: sp, group, groupMembers: activeGroupMembers, persona,
            privateEntries: privSlot?.entries || [],
            scanMessages: turnMessages,
            privateSummary: privSlot?.meta?.summary || "",
            privateSummaryUpToSeq: privSlot?.meta?.summary_up_to_seq ?? -1,
            lorebooks: Array.isArray(plan.lorebooks) ? plan.lorebooks : [], timedState, authorNote: plan.authorNote || null,
            memoryNotes: Array.isArray(plan.memoryNotes) ? plan.memoryNotes : [],
            templatePreset: plan.templatePreset || "chat_completion",
            maxContext: Number(plan.maxContext) || 8192, maxResponseTokens: Number(sampler?.max_tokens) || 512,
            naturalSettings: nat, presentIds: nat.scenePresence ? presentIds : null,
            relationships: Array.isArray(plan.relationships) ? plan.relationships : [], antiRepeatPhrases, storyState, recalledMemories: recalled,
          })
        : RP.buildRoleplayPrompt({
            character: sp, group, groupMembers: activeGroupMembers, persona, messages: turnMessages,
            lorebooks: Array.isArray(plan.lorebooks) ? plan.lorebooks : [], timedState, authorNote: plan.authorNote || null,
            summary: plan.summary || "", summarySettings: plan.summarySettings || null,
            memoryNotes: Array.isArray(plan.memoryNotes) ? plan.memoryNotes : [],
            templatePreset: plan.templatePreset || "chat_completion",
            maxContext: Number(plan.maxContext) || 8192, maxResponseTokens: Number(sampler?.max_tokens) || 512,
            mode: "normal", naturalSettings: nat, presentIds: nat.scenePresence ? presentIds : null,
            relationships: Array.isArray(plan.relationships) ? plan.relationships : [], antiRepeatPhrases, storyState, recalledMemories: recalled,
          });
      let built = buildForSpeaker([]);
      timedState = built.lorebookResult?.nextTimedState || timedState;
      const mergedSampler = { ...sampler, stop: [...(Array.isArray(sampler?.stop) ? sampler.stop : []), ...(built.naturalMeta?.stopStrings || [])].slice(0, 8) };
      const cleanerOpts = nat.cleanerReplies
        ? { enabled: true, speakerName: sp.name, userName, otherNames, stopAtOtherSpeakers: nat.stopAtOtherSpeakers !== false, stripLeadingName: nat.stripLeadingName !== false }
        : { enabled: false };
      this._emit(r, "rpturn", { index: round, total: 0, speakerId: sp.id, speakerName: sp.name, avatar: sp.avatar || "", followUp: true });
      this._emit(r, "rptyping", { speakerId: sp.id, speakerName: sp.name, avatar: sp.avatar || "", delayMs: 0 });
      r.partial = { content: "", reasoning: "" };
      let res = await this._streamRoleplayOnce(r, built.messages, mergedSampler, cleanerOpts, { speakerId: sp.id, turnIndex: round });
      if (r.stopRequested) break;
      if (res.err) break;
      if (nat.cleanerReplies && nat.dedupPhrases && res.content) {
        const recentAsst = turnMessages.filter((m) => m.role === "assistant" && !m.hidden).slice(-6).map((m) => RP.activeSwipeText(m));
        const rep = RP.detectRepeatedPhrases(res.content, recentAsst);
        if (rep.hasRepetition && rep.phrases.length) {
          built = buildForSpeaker(rep.phrases);
          this._emit(r, "rpretry", { index: round, speakerId: sp.id, reason: "Avoiding repeated phrases", phrases: rep.phrases });
          r.partial = { content: "", reasoning: "" };
          const retryRes = await this._streamRoleplayOnce(r, built.messages, mergedSampler, cleanerOpts, { speakerId: sp.id, turnIndex: round });
          if (r.stopRequested) break;
          if (!retryRes.err && retryRes.content.trim()) res = retryRes;
        }
      }
      const repaired = await this._rpRepairReply(r, res, { messages: built.messages, sampler: mergedSampler, cleanerOpts, speaker: sp, members: activeGroupMembers, nat, emitExtra: { speakerId: sp.id, turnIndex: round }, isPrivateChat: usePrivateChats });
      if (r.stopRequested) break;
      res = repaired.res;
      let rawContent = repaired.rawContent;
      let thought = repaired.thought;
      let saveSp = repaired.saveSp;
      const fuDrafts = Array.isArray(repaired.drafts) ? repaired.drafts.slice() : [];
      if (repaired.empty) {
        this._emit(r, "rpempty", { speakerId: sp.id, speakerName: sp.name, message: sp.name + " returned an empty reply. Retry?" });
        break;
      }
      if (!chosenRow?.addressed) {
        const recentTexts = turnMessages.filter((m) => !m.hidden).slice(-4).map((m) => RP.activeSwipeText(m));
        const filler = RP.isFillerFollowUpReply(rawContent, recentTexts);
        if (filler.isFiller) {
          if (chosenRow) chosenRow.decision = "discarded filler (" + filler.reason + ")";
          const fillInfo = { ...info, continue: false, discardedFiller: true, reason: "Discarded filler reply from " + sp.name + " (" + filler.reason + ")" };
          this._emit(r, "rpfollowup", fillInfo);
          await persist(fillInfo);
          this._emit(r, "rptyping", { speakerId: null, speakerName: "", label: "", done: true });
          break;
        }
      }
      let full = repaired.full;
      if (usePrivateChats && nat.separateChatsDraftRevise && !r.stopRequested) {
        fuDrafts.push({ text: rawContent, reason: "initial draft" });
        const revMsgs = RP.buildPrivateDraftRevisePrompt({
          character: sp, draftReply: rawContent, draftThought: thought,
          recentPerceptions: (privSlot?.entries || []).filter((e) => e.kind === "perception"),
          userName,
        });
        const revRes = await this._lmCompleteShort(r, revMsgs, { max_tokens: Number(sampler?.max_tokens) || 512, temperature: Number(sampler?.temperature ?? 0.7), model: r.model });
        if (!r.stopRequested && revRes?.content) {
          const parsedRev = RP.parsePrivateChatReply(revRes.content, { reasoning: revRes.reasoning || "" });
          if (parsedRev.reply && !RP.isEmptyVisibleReply(parsedRev.reply)) {
            rawContent = parsedRev.reply;
            full = parsedRev.reply;
            if (parsedRev.thought) thought = [thought, "[Revision] " + parsedRev.thought].filter(Boolean).join("\n\n");
          }
        }
      }
      const nowIso = new Date().toISOString();
      const msgId = crypto.randomUUID();
      const extra = { model: r.model, follow_up: { round, momentum: dec.momentum, reason: dec.reason }, ...(usePrivateChats ? { private_chat: true } : {}) };
      if (nat.scenePresence || storyState?.settings?.perceptionLimits) {
        extra.witnesses = RP.computeWitnessesForMessage({ presentIds, presenceStates, allMemberIds });
        if (Object.keys(presenceStates).length) extra.perception = { ...presenceStates };
      }
      if (thought && !usePrivateChats) extra.thoughts = [thought];
      const row = {
        id: msgId, user_id: r.userId, chat_id: r.convId,
        role: "assistant", speaker_id: saveSp.id, speaker_name: saveSp.name,
        swipes: [full], swipe_id: 0, hidden: false, pinned: false, is_system: false,
        extra, seq: nextSeq++, created_at: nowIso, updated_at: nowIso,
      };
      r.pendingRpSave.push({ method: "POST", id: msgId, body: row });
      await this._flush(r);
      this._emit(r, "rpmsg", { id: msgId, mode: "new", row, content: full, extra, speaker_id: saveSp.id, speaker_name: saveSp.name, turnIndex: round });
      turnMessages.push(row);
      counts[saveSp.id] = (counts[saveSp.id] || 0) + 1;
      chainCount++;
      if (usePrivateChats) {
        await this._rpRecordPrivateTurnAndPropagate(r, privMap, {
          speaker: saveSp, mainRow: row, replyText: rawContent, thought, drafts: fuDrafts,
          recalledMemories: recalled, allMembers: activeGroupMembers, userName, charsById, presenceStates,
        });
        await this._rpMaybeSummarizePrivateChat(r, privMap, { speaker: saveSp, nat });
      }
      if (!r.stopRequested && storyState) {
        await this._rpStorySlot(r, { storyState, turnMessages, allChars: activeGroupMembers, presentIds, userName, allowProactive: !!plan.allowProactive, allowWorldEvent: !!plan.allowWorldEvent, nextSeq });
        const freshMid = await this._rpLoadStoryState(r);
        if (freshMid) { storyState = RP.normalizeStoryState(freshMid); if (ctx) ctx.storyState = storyState; }
      }
    }
    return { nextSeq, timedState, presentIds };
  }

  async _runChat(r) {
    await this._gpuReady(r);
    const o = r.opts;
    let content = "", reasoning = "", usage = null, err = null, log = [];
    const SL = C.makeStepLog();   // 2.2.0: ordered thoughts + tool calls for the chat bubbles
    r.partial = { content: "", reasoning: "" };
    r.gen = { content: "", reasoning: "", contentAt: 0 };
    this._stage(r, "thinking");
    const t0 = Number(o.temperature ?? 0.7);
    // Long-chat handling (helper 1.2.4+): the helper builds the prompt itself (summary checkpoint + memory + recent
    // messages), compacting first when needed, so it works with no browser tab open.
    let messages = o.messages || [], mode = "off", names = [], cat = "";
    const shownAcc = []; // v2.3.0: grabbed images to display inline in this reply
    if (r.ctx) {
      await this._ctxLoad(r);
      const x = r.ctx, thread = r.thread || [];
      mode = x.chatMode;
      // cat stays "": the LoRA catalog is no longer injected into prompts (was a permanent block in every request).
      const webNote = x.webOn ? C.webToolsPrompt(x.imageOn) : "";
      const textP = mode === "text" ? C.textToolPrompt(C.toolNames({ history: true, memory: x.memoryOn, image: x.imageOn, web: x.webOn }), cat) : "";
      const base = C.composeSystem(String(o.system || ""), webNote, textP);
      const b = await this._prepareCtx(r, thread, base, mode === "native" ? C.est(JSON.stringify(C.openAiDefs(C.toolNames({ history: true, memory: x.memoryOn, image: x.imageOn, web: x.webOn }), cat))) : 0, false);
      if (r.stage === "compacting") this._stage(r, "thinking");
      names = mode === "off" ? [] : C.chatToolNames({ hasCheckpoint: !!b.cpInfo, memoryOn: x.memoryOn, imageOn: x.imageOn, webOn: x.webOn });
      const sys = C.composeSystem(String(o.system || ""), webNote, mode === "text" ? C.textToolPrompt(names, cat) : "", b.memText, C.summaryBlock(b.cpInfo));
      messages = [...(sys ? [{ role: "system", content: sys }] : []), ...C.withLeadingUser(b.list.filter((m) => m.role === "user" || m.role === "assistant")).map((m) => ({ role: m.role, content: m.role === "assistant" ? C.stripThink(m.content) : m.content }))];
      if (!names.length) mode = "off";
      // Continue (1.7.4): the reply being continued is the thread's last message; send what's there so far, then ask to go on.
      if (r.cont) {
        const last = messages[messages.length - 1], prev = C.stripThink(r.cont.base);
        if (last && last.role === "assistant") messages[messages.length - 1] = { role: "assistant", content: prev };
        else messages.push({ role: "assistant", content: prev });
        messages.push({ role: "user", content: r.cont.prompt });
      }
    }
    if (this.hooks?.chatRefs && r.convId) {
      try {
        const refData = await this.hooks.chatRefs.promptData(r.convId, { vaultSecret: r.vaultSecret });
        if (refData?.refs?.length) messages = C.attachPromptRefs(messages, refData);
      } catch (e) { this.log.warn?.(`[runs] ${r.id} chat refs load failed: ${e.message}`); }
    }
    if (r.stopRequested) return this._finish(r, "stopped");
    // One model call (with the same silent peg-native retries as before; the last try drops effort and native tools).
    const callOnce = async (msgs, { native, round }) => {
      if (round > 0) {
        SL.roundStart();
        content = ""; reasoning = ""; r.partial = { content: "", reasoning: "" }; r.gen = { content: "", reasoning: "", contentAt: 0 };
        this._flushDelta(r); this._emit(r, "cround", { round }); this._stage(r, "thinking");
      }
      let calls = [], lastErr = null;
      for (let i = 0; i < 3; i++) {
        if (i > 0) { SL.retry(); content = ""; reasoning = ""; usage = null; calls = []; this._retryNote(r, i, "LM Studio couldn't read the model's output. Retrying…"); }
        try {
          const body = applyEffort({ model: r.model, messages: msgs, stream: true, stream_options: { include_usage: true }, temperature: retryTemp(t0, i) }, i === 2 ? null : r.effort);
          if (native && i < 2) { body.tools = C.openAiDefs(names, cat); body.tool_choice = "auto"; }
          usage = await this._stream(r, body, (d) => {
            for (const tc of d.tool_calls || []) {
              const k = tc.index ?? calls.length;
              calls[k] ||= { id: tc.id || rid(), type: "function", function: { name: "", arguments: "" } };
              if (tc.id) calls[k].id = tc.id;
              if (tc.function?.name) calls[k].function.name += tc.function.name;
              if (tc.function?.arguments) calls[k].function.arguments += tc.function.arguments;
            }
            const rc = d.reasoning_content || d.reasoning || "", c = d.content || "";
            if (!rc && !c) return;
            reasoning += rc; content += c;
            if (rc) SL.addReasoning(rc); if (c) SL.addContent(c);
            r.partial.content = content; r.partial.reasoning = reasoning;
            this._delta(r, "delta", { content: c, reasoning: rc });
            this._trackDelta(r, c, rc);
            this._journal(r);
          });
          lastErr = null;
          break;
        } catch (e) {
          if (e.name === "AbortError") throw e;
          lastErr = e;
          if (!e.peg || r.stopRequested) break;
          this.log.warn?.(`[runs] ${r.id} chat attempt ${i + 1}/3 hit LM Studio's output-format error (${errShape(e.raw || e.message)})`);
          if (i === 2) lastErr = Object.assign(new Error(PEG_CHAT_MSG), { friendly: true, peg: true });
        }
      }
      if (lastErr) throw lastErr;
      return { content, reasoning, toolCalls: calls.filter(Boolean), usage };
    };
    try {
      const res = await C.chatToolRounds({
        messages, mode, names, callOnce,
        exec: (name, args) => this._ctxTool(r, name, args),
        onTool: (t) => { SL.addTool(t); if (t.name === "grab_image" && t.result?.ok && Array.isArray(t.result.shown)) for (const g of t.result.shown) { const sl = C.slimShownRef(g); if (sl && !shownAcc.some((x) => x.id === sl.id)) shownAcc.push(sl); } this._emit(r, "ctool", { name: t.name, label: t.label, ok: t.result.ok, step: SL.steps[SL.steps.length - 1], ...(t.result.image ? { image: t.result.image } : {}), ...(t.result.refs ? { refs: t.result.refs } : {}), ...(t.result.grabbed ? { grabbed: t.result.grabbed } : {}), ...(Array.isArray(t.result.shown) && t.result.shown.length ? { shown: t.result.shown.map((g) => C.slimShownRef(g)).filter(Boolean) } : {}) }); },
        onAfterRound: async (msgs, roundResults) => {
          const grabbedNow = roundResults.flatMap((x) => (x.name === "grab_image" && x.result?.ok && Array.isArray(x.result.grabbed) ? x.result.grabbed : []));
          if (!grabbedNow.length || !this.hooks?.chatRefs) return;
          try {
            const refData = await this.hooks.chatRefs.promptData(r.convId, { vaultSecret: r.vaultSecret });
            const newIds = new Set(grabbedNow.map((g) => g.id));
            const newParts = (refData?.imageParts || []).filter((p) => newIds.has(p.id));
            if (newParts.length) {
              msgs.push({ role: "user", content: [{ type: "text", text: `Attached reference image${newParts.length === 1 ? "" : "s"} (${newParts.map((p) => p.id).join(", ")}) for your visual reference.` }, ...newParts.map((p) => ({ type: "image_url", image_url: { url: p.dataUrl } }))] });
            }
          } catch {}
        },
      });
      content = res.content; log = res.log;
    } catch (e) {
      if (e.name !== "AbortError") err = e;
    }
    this._flushDelta(r);
    if (usage) this._emit(r, "usage", { usage });

    // v2.3.0: which grabbed refs this reply shows inline (tool show_in_chat + ![caption](ref:ref_N) in the text).
    const shownFor = async (text, prev) => {
      let known = null;
      const mdIds = C.refsFromMarkdown(text);
      if (mdIds.length && this.hooks?.chatRefs && r.convId) {
        try { known = (this.hooks.chatRefs.list(r.convId).refs || []).map((x) => x.id); } catch { known = []; }
      }
      const out = [];
      const add = (g) => { const sl = C.slimShownRef(g); if (sl && !out.some((x) => x.id === sl.id)) out.push(sl); };
      for (const g of Array.isArray(prev) ? prev : []) add(g);
      for (const g of shownAcc) add(g);
      for (const g of C.collectShownRefs([], text, known || (mdIds.length ? [] : null))) add(g);
      return out.slice(0, 12);
    };
    const shown = C.stripToolCalls(content);
    let full = (reasoning ? `<think>${reasoning}</think>\n\n` : "") + shown;
    if (r.cont && full.trim()) {
      const base = r.cont.base;
      const all = base + (base ? joinGap(base, reasoning ? "\n" : shown) : "") + full;
      this._stage(r, "reviewing", { reviewText: "Saving reply…" });
      this._phase(r, "reviewing", "Saving reply");
      let unsaved = false;
      try { await this._rest(r.userId, "PATCH", `messages?id=eq.${encodeURIComponent(r.cont.id)}`, { content: all }); }
      catch (e) { unsaved = true; this.log.warn?.(`[runs] ${r.id} couldn't save the continued reply (${e.message}); the site will save it`); }
      const msg = { role: "assistant", content: all, id: r.cont.id };
      { const st = SL.out(); if (C.stepsWorthSaving(st)) msg.meta = { steps: st }; }
      { const prevShown = r.thread?.find((m) => m.id === r.cont.id)?.meta?.shownRefs; const sh = await shownFor(all, prevShown); if (sh.length) msg.meta = { ...(msg.meta || {}), shownRefs: sh }; }
      if (r.thread) { const t = r.thread.find((m) => m.id === r.cont.id); if (t) { t.content = all; if (msg.meta?.shownRefs) t.meta = { ...(t.meta || {}), shownRefs: msg.meta.shownRefs }; } }
      this._emit(r, "cmsg", { msg, id: r.cont.id, continued: true, ...(unsaved ? { unsaved: true } : {}) });
      full = ""; r.contSaved = true;
    }
    if (full.trim()) {
      this._stage(r, "reviewing", { reviewText: "Saving reply…" });
      this._phase(r, "reviewing", "Saving reply");
      const msg = { role: "assistant", content: full };
      if (log.length) msg.meta = { tools: log };
      { const st = SL.out(); if (C.stepsWorthSaving(st)) msg.meta = { ...(msg.meta || {}), steps: st }; }
      { const sh = await shownFor(full, null); if (sh.length) msg.meta = { ...(msg.meta || {}), shownRefs: sh }; }
      const row = await this._save(r, msg);
      if (r.thread) r.thread.push(msg);
      this._emit(r, "cmsg", { msg, id: row.id });
    }
    if (err) {
      const why = err.friendly ? err.message : (describeUpstreamError(err) || err.message || String(err));
      this.log.warn?.(`[runs] ${r.id} chat ended abnormally: ${why}`);
      this._emit(r, "error", { message: why, partial: !!full.trim() || !!r.contSaved, ...(err.friendly ? { retry: true } : {}) });
      this._stage(r, "error", { message: why });
    }
    await this._finish(r, r.stopRequested ? "stopped" : err ? "error" : "done");
  }

  // ---------- long chats: compaction, history tools, memory (helper 1.2.4+) ----------
  _ctxInit(body) {
    const c = body.ctx;
    if (!c || typeof c !== "object") return null;
    return {
      len: Math.max(0, Number(c.len) || 0), settings: C.normSettings(c.settings),
      checkpoints: Array.isArray(c.checkpoints) ? c.checkpoints.slice(0, 50) : [],
      memories: Array.isArray(c.memories) ? c.memories.slice(0, 500) : [],
      memoryOn: !!c.memoryOn, chatMode: ["native", "text"].includes(c.chatMode) ? c.chatMode : "off", loaded: false,
      imageOn: !!c.imageOn && !!this.hooks?.image, image: c.image && typeof c.image === "object" && JSON.stringify(c.image).length < 600000 ? c.image : null,
      webOn: !!c.webOn && !!this.hooks?.chatWeb,
    };
  }
  async _get(r, pathq) {
    const res = await this._rest(r.userId, "GET", pathq);
    return res.json();
  }
  // Re-read memory, checkpoints and (for chat) the visible thread from Supabase, so the run works from the saved state
  // even if the page that started it is gone. Falls back to what the page sent.
  async _ctxLoad(r) {
    const x = r.ctx;
    if (!x || x.loaded || !r.userId) return;
    x.loaded = true;
    const conv = encodeURIComponent(r.convId);
    try { const rows = await this._get(r, `context_summaries?conversation_id=eq.${conv}&select=*&order=created_at.desc&limit=50`); if (Array.isArray(rows)) { const ids = new Set(rows.map((c) => c.id)); x.checkpoints = [...rows, ...x.checkpoints.filter((c) => !ids.has(c.id))]; } } catch (e) { this.log.warn?.(`[runs] ${r.id} couldn't read summaries: ${e.message}`); }
    if (x.memoryOn) { try { const rows = await this._get(r, `memories?select=id,content,enabled,source,created_at&order=created_at.desc&limit=500`); if (Array.isArray(rows)) x.memories = rows; } catch (e) { this.log.warn?.(`[runs] ${r.id} couldn't read memory: ${e.message}`); } }
    if (r.kind === "chat") {
      try {
        const rows = await this._get(r, `messages?conversation_id=eq.${conv}&archived=eq.false&select=id,role,content,created_at&order=created_at`);
        // Use the database thread when it has everything the page sent (the page saves the prompt before starting).
        if (Array.isArray(rows) && (!r.thread || rows.length >= r.thread.filter((m) => m.id).length) && (!r.thread?.length || rows.some((m) => m.id === r.thread[r.thread.length - 1]?.id) || !r.thread[r.thread.length - 1]?.id)) {
          r.thread = rows.filter((m) => m.role === "user" || m.role === "assistant");
        }
      } catch (e) { this.log.warn?.(`[runs] ${r.id} couldn't read the thread: ${e.message}`); }
    }
  }
  async _prepareCtx(r, msgs, base, toolsTokens, agent) {
    const x = r.ctx;
    if (!x) { r.ctxBuild = null; return null; }
    if (agent) await this._ctxLoad(r);
    const mem = x.memoryOn ? C.memoryBlock(x.memories, x.settings.memoryCap) : { text: "", tokens: 0 };
    const sysT = C.est(base);
    if (x.memoryOn && mem.tokens) this._phase(r, "memory", "Reading memory", { detail: `~${mem.tokens} tokens of saved facts` });
    const res = await C.prepare({
      msgs, checkpoints: x.checkpoints, ctxLen: x.len, settings: x.settings, agent, model: r.model,
      fixedFor: (cp) => sysT + mem.tokens + C.est(C.summaryBlock(cp)) + toolsTokens,
      io: {
        complete: (m, mt) => this._complete(r, m, mt),
        save: (cp) => this._saveCheckpoint(r, cp),
        onStage: (t) => { this._stage(r, "compacting", { reviewText: t }); this._phase(r, "compacting", "Compacting context", { detail: String(t || "").replace(/…$/, "") }); },
        onCompact: (c) => this._onCompact(r, c),
        onNotice: (t) => this._emit(r, "notice", { kind: "context", text: t }),
      },
    });
    x.checkpoints = res.checkpoints;
    r.ctxBuild = { ...res, memText: mem.text };
    this._emit(r, "ctx", {
      ctxLen: x.len, tokens: res.tokens, system: sysT, memory: mem.tokens, summary: C.est(C.summaryBlock(res.cpInfo)), messages: res.messageTokens, tools: toolsTokens,
      checkpointId: res.cpInfo?.cp?.id || null, covered: res.cpInfo ? res.cpInfo.idx + 1 : 0, dropped: res.dropped, shrunk: res.shrunk, truncated: res.truncated,
    });
    return r.ctxBuild;
  }
  // Non-streaming completion for summaries (same LM Studio, same loaded model).
  async _complete(r, messages, maxTokens) {
    const ctrl = new AbortController();
    r.ctrl = ctrl;
    if (r.stopRequested) ctrl.abort();
    const headers = { "Content-Type": "application/json" };
    if (this.cfg.lmstudioToken) headers.Authorization = "Bearer " + this.cfg.lmstudioToken;
    try {
      const res = await longFetch(this.cfg.lmstudioUrl.replace(/\/+$/, "") + "/v1/chat/completions", { method: "POST", headers, body: JSON.stringify({ model: r.model, messages, stream: false, temperature: 0.2, max_tokens: maxTokens }), signal: ctrl.signal });
      const t = await res.text();
      let j = {}; try { j = JSON.parse(t); } catch {}
      if (!res.ok) throw new Error(j.error?.message || j.error || t.slice(0, 200) || `LM Studio error ${res.status}`);
      return C.stripThink(j.choices?.[0]?.message?.content || "");
    } finally { r.ctrl = null; }
  }
  async _saveCheckpoint(r, cp) {
    const row = { id: crypto.randomUUID(), conversation_id: r.convId, ...cp, created_at: new Date().toISOString() };
    if (r.userId) {
      try { await this._rest(r.userId, "POST", "context_summaries?on_conflict=id", row, "resolution=ignore-duplicates,return=minimal"); row._saved = true; }
      catch (e) { this.log.warn?.(`[runs] ${r.id} couldn't save the summary yet (${e.message}); will retry`); }
    }
    if (!row._saved) { r.pendingCkpts.push({ ...row }); this._journal(r, true); }
    return row;
  }
  async _onCompact(r, c) {
    const cp = { ...c.checkpoint }; const saved = !!cp._saved; delete cp._saved;
    this.log.info?.(`[runs] ${r.id} compacted ${c.summarized} earlier message(s) into a summary (~${cp.tokens} tokens)`);
    this._emit(r, "compact", { checkpoint: cp, summarized: c.summarized, saved });
    const x = r.ctx;
    if (!x?.memoryOn || !x.settings.suggestMemories || !c.facts?.length || !r.userId) return;
    const have = new Set(x.memories.map((m) => String(m.content || "").trim().toLowerCase()));
    const items = c.facts.filter((f) => !have.has(f.toLowerCase())).map((f) => ({ id: crypto.randomUUID(), content: f.slice(0, 300), enabled: false, source: "suggested", conversation_id: r.convId, created_at: new Date().toISOString() }));
    if (!items.length) return;
    try { await this._rest(r.userId, "POST", "memories", items); x.memories.push(...items); this._emit(r, "memory", { op: "suggest", items }); }
    catch (e) { this.log.warn?.(`[runs] ${r.id} couldn't save memory suggestions: ${e.message}`); }
  }
  _memoryIO(r) {
    const x = r.ctx;
    if (!x?.memoryOn) return null;
    return {
      add: async (fact) => {
        const row = { id: crypto.randomUUID(), content: fact, enabled: true, source: "model", conversation_id: r.convId, created_at: new Date().toISOString() };
        if (!r.userId) throw new Error("the rig has no login session for saving memory");
        await this._rest(r.userId, "POST", "memories", row);
        this._emit(r, "memory", { op: "add", item: row });
        return row;
      },
      remove: async (id) => {
        if (!r.userId) throw new Error("the rig has no login session for changing memory");
        await this._rest(r.userId, "DELETE", `memories?id=eq.${encodeURIComponent(id)}`);
        this._emit(r, "memory", { op: "remove", item: { id } });
      },
    };
  }
  async _ctxTool(r, name, args) {
    const msgs = r.kind === "agent" ? (r.history || []) : (r.thread || []);
    { const t = toolPhase(name, args); this._phase(r, t.kind, t.label, { detail: t.detail, tool: name }); }
    return C.execTool(name, args, { msgs, memories: r.ctx?.memories || [], memoryIO: this._memoryIO(r), imageIO: r.ctx?.imageOn ? (a) => this._image(r, a) : null, loraIO: r.ctx?.imageOn ? (a) => this._loraList(r, a) : null, webIO: r.ctx?.webOn && this.hooks?.chatWeb ? (n, a) => this.hooks.chatWeb(r.convId, n, a, { signal: r.ctrl?.signal }) : null });
  }
  // generate_image (helper 1.6.5): make the image on ComfyUI with the user's settings, save it as a gallery row under this
  // conversation (so it shows in the ComfyUI gallery and vault), and hand the model a short text. Stopping the run
  // cancels the job in ComfyUI. While it runs the run isn't "using" LM Studio, so Make room can give the GPU to ComfyUI;
  // afterwards LM Studio is reloaded before the next model call.
  async _image(r, args) {
    const io = this.hooks?.image;
    if (!io) return { ok: false, content: "Error: this helper can't make images." };
    const own = !r.ctrl; const ctrl = r.ctrl || new AbortController(); r.ctrl = ctrl;
    if (r.stopRequested) ctrl.abort();
    r.imaging = true;
    let res;
    try {
      this._stage(r, "working", { toolLabel: "Making an image" });
      let initBuffer = null;
      if (args?.reference_image && this.hooks?.chatRefs && r.convId) {
        try { initBuffer = await this.hooks.chatRefs.resolveRef(r.convId, args.reference_image, { vaultSecret: r.vaultSecret }); }
        catch (e) { await this._gpuReady(r); return { ok: false, content: `Error: ${e.message || e}` }; }
      }
      res = await io.generate(args, r.ctx?.image || {}, { signal: ctrl.signal, initBuffer, onPhase: (kind, label, detail) => this._phase(r, "sampling", kind === "generating" ? "Making an image" : label, { detail: kind === "generating" ? "" : detail || "", tool: "generate_image" }) });
    } finally { r.imaging = false; if (own) r.ctrl = null; }
    if (!res.ok) { await this._gpuReady(r); return { ok: false, content: res.content, comfyDown: !!res.comfyDown }; }
    let pk;
    try { pk = await io.pack(res); } catch (e) { this.log.warn?.(`[runs] ${r.id} image pack failed: ${e.message}`); pk = { row: null, meta: { images: res.images, seed: res.seed } }; }
    if (pk.row && r.userId && r.convId) {
      try { await this._rest(r.userId, "POST", "comfy_generations", { ...pk.row, conversation_id: r.convId, status: "done" }); pk.meta.gen = pk.row.id; }
      catch (e) { this.log.warn?.(`[runs] ${r.id} couldn't save the image to the gallery: ${e.message}`); pk.meta.unsaved = true; }
    } else pk.meta.unsaved = true;
    await this._gpuReady(r);
    return { ok: true, content: res.content, image: pk.meta };
  }

  // ---------- agent ----------
  _tool(name) { return C.isContextTool(name) ? C.helperStyleDefs([name])[0] : this.toolList().find((t) => t.name === name); }
  _category(t) {
    if (!t) return "unknown";
    if (t.source === "mcp") return "mcp";
    if (t.name === "run_command") return "command";
    if (t.name === "write_file" || t.name === "edit_file") return "edit";
    if (t.name.startsWith("browser_")) return "browser";
    return t.readOnly ? "read" : "other";
  }
  _autoApproved(r, t, danger) {
    if (danger?.length) return false;
    const ap = r.opts.autoApprove || {};
    if (ap.all) return true;
    if (!t) return false;
    if ((ap.tools || []).includes(t.name) || t.autoApprove) return true;
    if (t.name === "save_memory" || t.name === "forget_memory") return ap.memory !== false;
    const c = this._category(t);
    if (t.readOnly && ap.readOnly) return true;
    if (c === "edit" && ap.edits) return true;
    if (c === "command" && ap.commands) return true;
    if (c === "browser" && ap.browser) return true;
    if (c === "mcp" && ap.mcp) return true;
    return false;
  }
  // Text-tag tool calling (no native `tools` field) when the user chose "Text", or after LM Studio couldn't parse native tool output.
  _textMode(r) { const o = r.opts; return o.protocol === "xml" || !!r.textMode || (o.protocol === "auto" && o.textTools === true && !!o.systemXml); }
  _messages(r, textMode = this._textMode(r)) {
    const o = r.opts, protocol = textMode ? "xml" : "native";
    const replay = protocol === "native" && o.protocol === "auto" && isGptOss(r.model);
    const base = String((textMode && o.protocol !== "xml" && o.systemXml) || o.system || "");
    const b = r.ctxBuild;
    const out = [{ role: "system", content: b ? C.composeSystem(base, b.memText, C.summaryBlock(b.cpInfo)) : base }];
    const limit = Number(o.toolOutputLimit) || 12000;
    const clip = (s) => (s && s.length > limit ? s.slice(0, limit / 2) + `\n…[${s.length - limit} chars truncated]…\n` + s.slice(-limit / 2) : s || "");
    const h = b ? C.withLeadingUser(b.list) : r.history;
    for (let i = 0; i < h.length; i++) {
      const m = h[i];
      if (m.role === "user") out.push({ role: "user", content: m.content });
      else if (m.role === "assistant") {
        const calls = m.tool_calls || [];
        const result = (c) => { const x = h.slice(i + 1).find((y) => y.role === "tool" && y.tool_call_id === c.id); return clip(x ? x.content : "Tool call was cancelled."); };
        if (protocol === "xml") {
          let content = stripThink(m.content || "");
          if (calls.length && !/<tool_call>/.test(content)) content += calls.map((c) => `\n<tool_call>\n${JSON.stringify({ name: c.function.name, arguments: safeParse(c.function.arguments) ?? c.function.arguments })}\n</tool_call>`).join("");
          out.push({ role: "assistant", content });
          for (const c of calls) out.push({ role: "user", content: `<tool_result name="${c.function.name}">\n${result(c)}\n</tool_result>` });
        } else {
          const msg = { role: "assistant", content: stripThink(m.content || "") || (calls.length ? "" : "(no response)") };
          if (calls.length) msg.tool_calls = calls.map((c) => ({ id: c.id, type: "function", function: { name: c.function.name, arguments: c.function.arguments || "{}" } }));
          out.push(calls.length && replay ? withReplayReasoning(msg, m.content) : msg);
          for (const c of calls) out.push({ role: "tool", tool_call_id: c.id, content: result(c) });
        }
      }
    }
    return out;
  }
  // LM Studio sometimes can't parse the model's own output ("does not match the expected peg-native format"). Retry the same
  // step silently (nothing from the failed try was saved, and tool approvals only happen after a step completes), then in
  // Auto mode switch this run to text-tag tools, which don't depend on that parser. The site remembers it per model.
  async _callModel(r) {
    const o = r.opts, t0 = Number(o.temperature ?? 0.7);
    const canText = o.protocol === "auto" && !!o.systemXml && !this._textMode(r) && Array.isArray(o.tools) && o.tools.length > 0;
    const plan = [{ temp: t0 }, { temp: retryTemp(t0, 1) }, canText ? { temp: retryTemp(t0, 2), text: true } : { temp: retryTemp(t0, 2), dropEffort: true }];
    let last;
    for (let i = 0; i < plan.length; i++) {
      const a = plan[i];
      if (i > 0) {
        this._retryNote(r, i, a.text ? "LM Studio couldn't read the model's tool-call format. Switching this run to text-mode tool calling…" : "LM Studio couldn't read the model's output. Retrying…");
        if (a.text) this._phase(r, "texttools", "Switched to text tools", { detail: "LM Studio couldn't read native tool calls" });
      }
      try {
        const resp = await this._callModelOnce(r, a);
        if (a.text) { r.textMode = true; this._emit(r, "toolmode", { model: r.model, mode: "text", why: "peg-native" }); this.log.info?.(`[runs] ${r.id} ${r.model}: continuing in text-mode tool calling after LM Studio's output-format error`); }
        return resp;
      } catch (e) {
        if (!e.peg || e.name === "AbortError" || r.stopRequested) throw e;
        last = e; this.log.warn?.(`[runs] ${r.id} attempt ${i + 1}/${plan.length} hit LM Studio's output-format error (${errShape(e.raw || e.message)})`);
      }
    }
    throw Object.assign(new Error(PEG_AGENT_MSG), { friendly: true, raw: last?.raw, peg: true });
  }
  _retryNote(r, attempt, text) {
    this._flushDelta(r);
    r.partial = { content: "", reasoning: "" };
    r.gen = { content: "", reasoning: "", contentAt: 0 };
    this._emit(r, "retry", { attempt, text, reset: true });
    r.retryInfo = { attempt };
    this._phase(r, "retry", "Retrying", { attempt: attempt + 1, of: 3, detail: text });
    this._stage(r, r.stage === "reviewing" ? "reviewing" : "thinking", { tokens: 0, reasoningTokens: 0, tps: 0 });
  }
  async _callModelOnce(r, att = {}) {
    const o = r.opts, textMode = this._textMode(r) || !!att.text, protocol = textMode ? "xml" : "native";
    const body = applyEffort({ model: r.model, messages: this._messages(r, textMode), stream: true, stream_options: { include_usage: true }, temperature: att.temp ?? Number(o.temperature ?? 0.7) }, att.dropEffort ? null : r.effort);
    if (protocol === "native" && Array.isArray(o.tools) && o.tools.length) { body.tools = o.tools; body.tool_choice = "auto"; }
    let content = "", reasoning = "";
    const calls = [];
    const promptChars = JSON.stringify(body.messages).length + JSON.stringify(body.tools || []).length;
    r.partial = { content: "", reasoning: "" };
    let usage = await this._stream(r, body, (d) => {
      const rc = d.reasoning_content || d.reasoning || "", c = d.content || "";
      reasoning += rc; content += c;
      let newName = false;
      for (const tc of d.tool_calls || []) {
        const i = tc.index ?? calls.length;
        calls[i] ||= { id: tc.id || rid(), type: "function", function: { name: "", arguments: "" } };
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) { calls[i].function.name += tc.function.name; newName = true; }
        if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;
      }
      r.partial.content = content; r.partial.reasoning = reasoning;
      const add = { content: c, reasoning: rc };
      if (newName) add.pending = calls.filter(Boolean).map((x) => x.function.name).filter(Boolean);
      if (c || rc || newName) this._delta(r, "adelta", add);
      if (c || newName) this._trackDelta(r, c || "", "");
      else if (rc) this._trackDelta(r, "", rc);
      this._journal(r);
    });
    this._flushDelta(r);
    let toolCalls = calls.filter(Boolean);
    if (!toolCalls.length && o.protocol !== "native" && /<tool_call>/.test(content)) toolCalls = parseXmlCalls(content);
    if (!usage) usage = { prompt_tokens: Math.round(promptChars / 4), completion_tokens: Math.round((content.length + reasoning.length) / 4), estimated: true };
    this._emit(r, "usage", { usage });
    return { content: (reasoning ? `<think>${reasoning}</think>\n\n` : "") + content, toolCalls };
  }
  async _execTool(r, callId, name, args) {
    const ctrl = new AbortController();
    r.ctrl = ctrl;
    if (r.stopRequested) ctrl.abort();
    let live = 0;
    const emit = (o) => {
      if (o?.type !== "output") return;
      const chunk = String(o.data ?? "");
      live += chunk.length;
      if (live <= MAX_TOOL_LIVE) this._emit(r, "tout", { callId, chunk }, { live: true });
    };
    const ctx = { emit, signal: ctrl.signal, runId: r.id, model: r.model, isSubtask: false, onAbort: (fn) => ctrl.signal.addEventListener("abort", fn, { once: true }) };
    const started = Date.now();
    if (C.isContextTool(name)) {
      try { const res = await this._ctxTool(r, name, args); return { ok: res.ok, content: res.content, display: res.image ? { aiimage: res.image } : (res.display || null), ms: Date.now() - started }; }
      finally { r.ctrl = null; }
    }
    try {
      let result;
      if (this.builtins[name]) result = await this.builtins[name].run(args, ctx);
      else if (name.startsWith("mcp__")) result = await this.mcp.call(name, args, ctrl.signal);
      else throw new Error(`Unknown tool: ${name}`);
      if (ctrl.signal.aborted) return { ok: false, content: "Stopped by the user.", stopped: true, ms: Date.now() - started };
      return { ok: !result.isError, content: String(result.content ?? ""), display: result.display || null, ms: Date.now() - started };
    } catch (e) {
      if (ctrl.signal.aborted) return { ok: false, content: "Stopped by the user.", stopped: true, ms: Date.now() - started };
      return { ok: false, content: `Error: ${e.message || e}`, ms: Date.now() - started };
    } finally { r.ctrl = null; }
  }
  // 1.6.6: the compact LoRA list (names + trigger words, one entry per character) for the generate_image description.
  async _loraCatalog(r) {
    try { return (await this.hooks?.image?.catalog?.(r.ctx?.image?.params?.ckpt || "")) || ""; } catch { return ""; }
  }
  // 1.7.35: list_loras with the model's filters (query / category / base / limit / offset).
  async _loraList(r, args) {
    const ckpt = r.ctx?.image?.params?.ckpt || "";
    try { if (this.hooks?.image?.listLoras) return (await this.hooks.image.listLoras(args || {}, ckpt)) || ""; } catch { return ""; }
    return this._loraCatalog(r);
  }
  async _runAgent(r) {
    await this._gpuReady(r);
    const o = r.opts;
    // LoRA catalog no longer injected into agent prompts (was a permanent block in every request).
    r.history = (o.history || []).map((m) => ({ id: m.id || null, created_at: m.created_at || null, role: m.role, content: m.content || "", tool_calls: m.tool_calls || null, tool_call_id: m.tool_call_id || null, name: m.name || null, meta: m.meta || null }));
    const allowed = new Set(Array.isArray(o.allowed) ? o.allowed : (o.tools || []).map((t) => t.function?.name).filter(Boolean));
    const maxSteps = Math.max(1, Math.min(200, Number(o.maxSteps) || 25));
    let step = 0, errored = false;
    while (!r.stopRequested) {
      if (step >= maxSteps) { this._emit(r, "notice", { kind: "limit", text: `Reached the limit of ${maxSteps} steps for this run.`, actions: ["continue"] }); break; }
      step++;
      this._emit(r, "step", { n: step, maxSteps });
      r.gen = { content: "", reasoning: "", contentAt: 0 };
      r.stageExtra = { ...(r.stageExtra || {}), step, maxSteps, tokens: 0, tps: 0, toolLabel: "" };
      const toolsSoFar = r.history.filter((m) => m.role === "tool").length;
      if (toolsSoFar) { this._stage(r, "reviewing", { step, maxSteps, reviewText: `Reviewing results of ${toolsSoFar} tool call${toolsSoFar === 1 ? "" : "s"}…` }); this._phase(r, "reviewing", `Reviewing ${toolsSoFar} tool result${toolsSoFar === 1 ? "" : "s"}`, { detail: `step ${step}` }); }
      else this._stage(r, "thinking", { step, maxSteps });
      if (r.ctx) {
        const textMode = this._textMode(r);
        const base = String((textMode && o.protocol !== "xml" && o.systemXml) || o.system || "");
        const stage = r.stage, extra = { ...(r.stageExtra || {}) };
        await this._prepareCtx(r, r.history, base, textMode ? 0 : C.est(JSON.stringify(o.tools || [])), true);
        if (r.stage === "compacting") this._stage(r, stage === "compacting" ? "thinking" : stage, extra);
        if (r.stopRequested) break;
      }
      let resp;
      try { resp = await this._callModel(r); }
      catch (e) {
        if (e.name === "AbortError") {
          const p = r.partial;
          if (p?.content || p?.reasoning) {
            const msg = { role: "assistant", content: (p.reasoning ? `<think>${p.reasoning}</think>\n\n` : "") + (p.content || ""), tool_calls: null };
            r.history.push(msg); await this._save(r, msg); this._emit(r, "amsg", { msg });
          }
          break;
        }
        const tip = !e.friendly && /tool/i.test(e.message) && o.protocol !== "xml";
        this._emit(r, "error", { message: e.message || String(e), tip, ...(e.friendly ? { retry: true } : {}) });
        this._stage(r, "error", { message: e.message || String(e) });
        errored = true;
        break;
      }
      r.partial = null;
      const amsg = { role: "assistant", content: resp.content, tool_calls: resp.toolCalls.length ? resp.toolCalls : null };
      r.history.push(amsg);
      await this._save(r, amsg);
      this._emit(r, "amsg", { msg: amsg });
      if (!resp.toolCalls.length) {
        this._stage(r, "reviewing", { step, maxSteps, reviewText: "Finishing…" });
        this._phase(r, "reviewing", "Finishing");
        break;
      }

      let halt = false;
      for (const call of resp.toolCalls) {
        const name = call.function.name;
        const args = safeParse(call.function.arguments);
        this._emit(r, "tool", { call, args });
        this._stage(r, "working", { step, maxSteps, toolLabel: toolLabel(name, args) });
        this._toolPhase(r, name, args, call.id);
        const finish = async (status, content, display, extra = {}) => {
          const tmsg = { role: "tool", tool_call_id: call.id, name, content, meta: { status, args, display: slimDisplay(display), ...extra } };
          r.history.push(tmsg);
          await this._save(r, tmsg);
          let evMsg = tmsg, evDisp = display ? { ...slimDisplay(display) } : null;
          // 1.7.4: the stream carries a small reference; the page fetches the screenshot only when it shows it.
          if (o.imgRefs && evDisp?.image?.data) {
            evDisp = { ...evDisp, image: this._putBlob(r, evDisp.image) };
            evMsg = { ...tmsg, meta: { ...tmsg.meta, display: evDisp } };
          }
          this._emit(r, "tmsg", { msg: evMsg, display: evDisp });
        };
        if (halt || r.stopRequested) { await finish("skipped", "Skipped: an earlier action was rejected or the run was stopped."); continue; }
        const t = this._tool(name);
        if (name === "__invalid__" || args === undefined) { await finish("error", `Error: the tool call could not be parsed as JSON. Send arguments as a valid JSON object.\nReceived: ${call.function.arguments}`); continue; }
        if (!t || !allowed.has(name)) {
          const why = t && (o.disabledTools || []).includes(name) ? `Error: the user disabled the tool "${name}".`
            : t && o.planAct === "plan" && !t.readOnly ? `Error: "${name}" can change things and is not available in PLAN mode. Present your plan and ask the user to switch to Act mode.`
            : `Error: unknown tool "${name}". Available tools: ${[...allowed].join(", ")}`;
          await finish("error", why); continue;
        }
        this._emit(r, "tstatus", { callId: call.id, status: "checking", label: "checking" });
        let pv = { danger: [] };
        if (t.source === "builtin" && this.builtins[name]) {
          try {
            const p = this.builtins[name].preview ? await this.builtins[name].preview(args) : {};
            pv = { diff: p.diff || null, danger: p.danger || (name === "run_command" ? this.classifyCommand(args.command) : []) };
          } catch (e) { await finish("error", `Error: ${e.message}`); continue; }
        }
        if (pv.diff || pv.danger?.length) this._emit(r, "preview", { callId: call.id, diff: pv.diff || null, danger: pv.danger || [] });
        if (!this._autoApproved(r, t, pv.danger)) {
          const ans = await new Promise((resolve) => {
            r.approvals.set(call.id, resolve);
            this._emit(r, "approval", { callId: call.id, name });
            this._stage(r, "waiting", { step, maxSteps, toolLabel: toolLabel(name, args) });
            { const t = toolPhase(name, args); this._phase(r, "approval", "Waiting for your approval", { detail: `${t.label}${t.detail ? " · " + t.detail : ""}`, callId: call.id, tool: name }); }
            this._setStatus(r, "waiting");
            this._patchConv(r, { run_status: "waiting" }).catch(() => {});
          });
          r.approvals.delete(call.id);
          this._emit(r, "approval_done", { callId: call.id, ok: ans.ok, always: !!ans.always });
          if (!r.stopRequested) { this._setStatus(r, "running"); this._stage(r, "working", { step, maxSteps, toolLabel: toolLabel(name, args) }); this._toolPhase(r, name, args, call.id); this._patchConv(r, { run_status: "running" }).catch(() => {}); }
          if (ans.ok && ans.always) { o.autoApprove ||= {}; o.autoApprove.tools = [...new Set([...(o.autoApprove.tools || []), name])]; }
          if (!ans.ok) {
            await finish(r.stopRequested ? "skipped" : "rejected", r.stopRequested ? "Skipped: the run was stopped." : "The user rejected this action. Do not retry it; ask the user how they would like to proceed.");
            halt = true;
            continue;
          }
        }
        if (r.stopRequested) { await finish("skipped", "Skipped: the run was stopped."); continue; }
        this._emit(r, "tstatus", { callId: call.id, status: "running", label: "running…" });
        const res = await this._execTool(r, call.id, name, args);
        await finish(res.stopped ? "stopped" : res.ok ? "done" : "error", res.content || "", res.display, { ms: res.ms });
        const nDone = r.history.filter((m) => m.role === "tool").length;
        if (!r.stopRequested && !halt) this._stage(r, "reviewing", { step, maxSteps, reviewText: `Reviewing results of ${nDone} tool call${nDone === 1 ? "" : "s"}…` });
      }
      if (halt && !r.stopRequested) { this._emit(r, "notice", { kind: "rejected", text: "Action rejected. Tell the agent what to do instead, or start a new task." }); break; }
    }
    if (r.stopRequested) this._emit(r, "notice", { kind: "stopped", text: "Stopped.", actions: ["resume"] });
    await this._finish(r, r.stopRequested ? "stopped" : errored ? "error" : "done");
  }


  // Isolated rig-side agent loop used by Scheduled Routines and Background Sub-tasks (v2.0.0).
  // Runs with its own clean context window, enforces readOnlyOnly / autoApprove / recursion guards,
  // and NEVER auto-approves dangerous commands.
  async runHeadless({ title = "Background task", prompt, model = "", autoApprove = "read", readOnlyOnly = false, maxSteps = 15, isSubtask = false, signal = null } = {}) {
    const baseUrl = this.cfg.lmstudioUrl.replace(/\/+$/, "");
    const headers = { "Content-Type": "application/json" };
    if (this.cfg.lmstudioToken) headers.Authorization = "Bearer " + this.cfg.lmstudioToken;

    let useModel = String(model || "").trim();
    if (!useModel) {
      const mr = await longFetch(baseUrl + "/v1/models", { headers, signal: signal || AbortSignal.timeout(8000) });
      if (!mr.ok) throw new Error(`LM Studio models check failed (HTTP ${mr.status})`);
      const mj = await mr.json();
      const mlist = mj.data || mj.models || [];
      const first = mlist.find((m) => m.id || m.key);
      if (!first) throw new Error("No model is currently loaded in LM Studio.");
      useModel = first.id || first.key;
    }

    const blockedForSubtask = new Set(["spawn_subtask", "create_routine", "update_routine", "delete_routine", "run_routine_now"]);
    const allTools = this.toolList().filter((t) => {
      if (isSubtask && blockedForSubtask.has(t.name)) return false;
      if (readOnlyOnly || autoApprove === "read" || autoApprove === "none") return !!t.readOnly;
      return true;
    });
    const allowedSet = new Set(allTools.map((t) => t.name));
    const openAiTools = allTools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));

    const canRunTool = (t, args) => {
      if (!t || !allowedSet.has(t.name)) return { ok: false, reason: `Tool "${t?.name || "?"}" is not enabled in this background context.` };
      if (t.name === "run_command") {
        const danger = this.classifyCommand(args?.command || "");
        if (danger.length) return { ok: false, reason: `Blocked dangerous command in unattended run: ${danger.join(", ")}` };
      }
      if (t.readOnly) return { ok: true };
      if (readOnlyOnly || autoApprove === "read" || autoApprove === "none") return { ok: false, reason: `Tool "${t.name}" requires write access (background task is read-only).` };
      const c = this._category(t);
      if (autoApprove === "edit" && c === "edit") return { ok: true };
      if (autoApprove === "cmd" && (c === "edit" || c === "command" || c === "browser" || c === "mcp")) return { ok: true };
      return { ok: false, reason: `Tool "${t.name}" is not permitted under autoApprove="${autoApprove}".` };
    };

    const messages = [
      {
        role: "system",
        content: `You are running an autonomous background task on the user's rig (${title}). Be thorough, concise, and factual. Work within your allowed tools and return a clear final summary.${isSubtask ? " You are an isolated sub-task and cannot spawn nested sub-tasks." : ""}`,
      },
      { role: "user", content: String(prompt || "") },
    ];

    const capSteps = Math.max(1, Math.min(50, Number(maxSteps) || 15));
    let steps = 0;
    let finalText = "";
    const awake = this.keepAwake?.acquire(isSubtask ? "agent sub-task" : "scheduled routine") || (() => {});
    try {
      while (steps < capSteps) {
        if (signal?.aborted) return { status: "stopped", summary: "Stopped.", steps };
        steps++;
        const body = { model: useModel, messages, stream: false, temperature: 0.3 };
        if (openAiTools.length) { body.tools = openAiTools; body.tool_choice = "auto"; }
        const res = await longFetch(baseUrl + "/v1/chat/completions", { method: "POST", headers, body: JSON.stringify(body), signal: signal || undefined });
        const raw = await res.text();
        let j = {}; try { j = JSON.parse(raw); } catch {}
        if (!res.ok) throw new Error(j.error?.message || j.error || raw.slice(0, 200) || `LM Studio HTTP ${res.status}`);
        const msg = j.choices?.[0]?.message || {};
        const content = stripThink(msg.content || "");
        let calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
        if (!calls.length && /<tool_call>/.test(msg.content || "")) calls = parseXmlCalls(msg.content);
        messages.push({ role: "assistant", content, ...(calls.length ? { tool_calls: calls } : {}) });
        if (!calls.length) {
          finalText = content;
          return { status: "done", summary: finalText || "(done)", steps };
        }
        for (const call of calls) {
          if (signal?.aborted) return { status: "stopped", summary: "Stopped.", steps };
          const name = call.function?.name;
          const args = safeParse(call.function?.arguments) || {};
          const t = this._tool(name);
          const gate = canRunTool(t, args);
          let out = "";
          if (!gate.ok) {
            out = `Error: ${gate.reason}`;
          } else {
            try {
              const ctx = { emit: () => {}, signal, isSubtask, model: useModel, onAbort: (fn) => signal?.addEventListener("abort", fn, { once: true }) };
              let r2;
              if (this.builtins[name]) r2 = await this.builtins[name].run(args, ctx);
              else if (name.startsWith("mcp__")) r2 = await this.mcp.call(name, args, signal);
              else throw new Error(`Unknown tool: ${name}`);
              out = String(r2?.content ?? "");
            } catch (e) {
              out = `Error: ${e.message || e}`;
            }
          }
          if (out.length > 10000) out = out.slice(0, 5000) + "\n…[truncated]…\n" + out.slice(-4000);
          messages.push({ role: "tool", tool_call_id: call.id || rid(), content: out });
        }
      }
      return { status: "done", summary: finalText || `Reached step limit (${capSteps}).`, steps };
    } finally {
      awake();
    }
  }

  closeAll() {
    for (const r of this.runs.values()) { this._flushDelta(r); this._writeJournal(r); }
  }
}
