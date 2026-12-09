// "Press this to stop everything" (1.7.x): a small window on the rig with one big red button.
// Pressing it, in order: aborts running chats/jobs, interrupts + frees ComfyUI, unloads LM Studio, locks the vault,
// closes ComfyUI / SillyTavern / LM Studio, turns Tailscale Funnel off and takes Tailscale down, then exits the helper.
//
// Safety: the routes below answer ONLY requests that (1) come from loopback, (2) have a loopback Host header (Tailscale Funnel
// forwards the public hostname; this also stops DNS rebinding), (3) carry none of the proxy/Funnel headers, (4) have no foreign
// Origin, and (5) carry the per-start random token that only the window (or the page it opens) knows. They are checked before the
// helper's CORS handling and are never listed in /health. Nothing here logs prompts or images, only step names.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { PS_SCRIPT, PAGE_HTML } from "./panic-window.js";

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const PROXY_HEADERS = ["tailscale-funnel-request", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port", "forwarded", "x-real-ip", "cf-connecting-ip", "cf-ray", "true-client-ip", "via", "x-original-forwarded-for"];

export function panicArgs(argv = process.argv.slice(2), env = process.env) {
  return { off: argv.includes("--no-panic-window") || env.LMW_NO_PANIC_WINDOW === "1", force: argv.includes("--panic-window") };
}

// Default process runner: never rejects. → { code, stdout, stderr, error? }
export function defaultExec(cmd, args = [], { timeout = 10000 } = {}) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
        resolve({ code: err ? (typeof err.code === "number" ? err.code : -1) : 0, stdout: String(stdout || ""), stderr: String(stderr || ""), error: err ? (err.code === "ENOENT" ? "not found" : err.killed ? "timed out" : err.message) : "" });
      });
    } catch (e) { resolve({ code: -1, stdout: "", stderr: "", error: e.message }); }
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, what) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(`${what} took longer than ${Math.round(ms / 1000)} s`)), ms);
  Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
});
const portOf = (url, dflt) => { try { return Number(new URL(url).port) || dflt; } catch { return dflt; } };

// Which of the listeners found by port are the apps we mean (and never the helper itself).
export function pickKills(rows, { comfyPort, stPort, lmPort, selfPids = [] }) {
  const out = new Map();
  for (const r of rows) {
    if (!r.pid || selfPids.includes(r.pid)) continue;
    const name = r.name || "", cmd = r.cmd || "";
    let why = "";
    if (r.port === comfyPort && (/python|py\.exe|comfy/i.test(name) || /main\.py|comfy/i.test(cmd))) why = "ComfyUI";
    else if (r.port === stPort && (/sillytavern/i.test(cmd) || (/node/i.test(name) && /server\.js/i.test(cmd)))) why = "SillyTavern";
    else if (r.port === lmPort && /lm.?studio|\blms\b|llmster/i.test(name + " " + cmd)) why = "LM Studio";
    if (why) out.set(r.pid, { pid: r.pid, name, why });
  }
  return [...out.values()];
}
export function parseListeners(text) {
  const rows = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = /^(\d+)\|(\d+)\|([^|]*)\|(.*)$/.exec(line.trim());
    if (m) rows.push({ port: +m[1], pid: +m[2], name: m[3], cmd: m[4] });
  }
  return rows;
}
const winListScript = (ports) => `$ErrorActionPreference='SilentlyContinue'; Get-NetTCPConnection -State Listen -LocalPort ${ports.join(",")} | ForEach-Object { $p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $_.OwningProcess); ($_.LocalPort.ToString() + '|' + $_.OwningProcess + '|' + $p.Name + '|' + $p.CommandLine) }`;

export function makePanic(o) {
  const {
    port = 8765, platform = process.platform, exec = defaultExec, fetch: fetchFn = globalThis.fetch,
    abortRuns = () => 0, comfyBase = () => "http://127.0.0.1:8188", lmUrl = () => "http://localhost:1234", lmToken = () => "",
    lockVault = () => ({}), stopSillyTavern = async () => {}, stopComfyProc = async () => {}, stopTailscaleWatch = () => {},
    stPort = () => 8000, bearerOk = () => false, exit = () => process.exit(0), dir = null, spawnFn = spawn, openUrl = null,
    log = console, selfPids = [process.pid, process.ppid], exitDelayMs = 2500, hardExitMs = 9000, helloTimeoutMs = 8000,
    timeouts = {}, tsPaths = null,
  } = o;
  const TO = { abort: 8000, comfy: 20000, lm: 30000, lock: 5000, close: 45000, tsFunnel: 15000, tsDown: 20000, tsService: 20000, ...timeouts };
  const token = o.token || crypto.randomBytes(24).toString("base64url");
  const isWin = platform === "win32";
  const tokenOk = (t) => { const a = Buffer.from(String(t || "")), b = Buffer.from(token); return a.length === b.length && crypto.timingSafeEqual(a, b); };

  // ---------- who may talk to the panic routes ----------
  function localCheck(req) {
    const ra = req.socket?.remoteAddress || "";
    if (!LOOPBACK.has(ra)) return "not local";
    const h = req.headers || {};
    for (const k of PROXY_HEADERS) if (h[k] !== undefined) return "proxied";
    for (const k of Object.keys(h)) if (k.startsWith("tailscale-")) return "proxied";
    const host = String(h.host || "").toLowerCase();
    if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host)) return "bad host";
    if (h.origin !== undefined && ![`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`].includes(String(h.origin).toLowerCase())) return "bad origin";
    return "";
  }
  const tokenOfReq = (req) => String(req.headers["x-panic-token"] || "");

  // ---------- the steps ----------
  const STEPS = [
    { id: "abort", label: "Stopping running chats and jobs", timeout: TO.abort },
    { id: "comfy", label: "Cancelling ComfyUI jobs and freeing its memory", timeout: TO.comfy },
    { id: "lm", label: "Unloading LM Studio models", timeout: TO.lm },
    { id: "lock", label: "Locking the vault and image keys", timeout: TO.lock },
    { id: "close", label: "Closing ComfyUI, SillyTavern and LM Studio", timeout: TO.close },
    { id: "browser", label: "Closing browser windows", timeout: 1000 },
    { id: "tsfunnel", label: "Turning Tailscale Funnel off", timeout: TO.tsFunnel },
    { id: "tsdown", label: "Taking Tailscale down", timeout: TO.tsDown },
    { id: "tsservice", label: "Quitting the Tailscale app and service", timeout: TO.tsService },
    { id: "exit", label: "Closing the helper", timeout: 1000 },
  ];
  const impl = {
    async abort() {
      const n = await abortRuns();
      return `Stopped ${Number(n) || 0} running job${n === 1 ? "" : "s"}`;
    },
    async comfy() {
      const base = String(comfyBase()).replace(/\/+$/, "");
      const call = async (p, body) => {
        const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 6000);
        try { const r = await fetchFn(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: ctrl.signal }); if (!r.ok) throw new Error(`HTTP ${r.status}`); }
        finally { clearTimeout(t); }
      };
      const bad = [];
      for (const [p, b, n] of [["/interrupt", {}, "interrupt"], ["/queue", { clear: true }, "clear queue"], ["/free", { unload_models: true, free_memory: true }, "free memory"]]) {
        try { await call(p, b); } catch (e) { bad.push(`${n}: ${e.message}`); }
      }
      if (bad.length === 3) return { skipped: "ComfyUI isn't answering (probably not running)" };
      if (bad.length) throw new Error(bad.join("; "));
      return "Interrupted, queue cleared, models freed";
    },
    async lm() {
      const base = String(lmUrl()).replace(/\/+$/, ""), tok = lmToken();
      const headers = { "Content-Type": "application/json", ...(tok ? { Authorization: "Bearer " + tok } : {}) };
      const api = async (p, method, body) => {
        const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 8000);
        try { const r = await fetchFn(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: ctrl.signal }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return await r.json().catch(() => ({})); }
        finally { clearTimeout(t); }
      };
      let apiOk = false, apiUnreachable = false, n = 0, failedUnloads = 0;
      try {
        const j = await api("/api/v1/models", "GET");
        apiOk = true;
        for (const m of j.models || []) for (const i of m.loaded_instances || []) {
          try { await api("/api/v1/models/unload", "POST", { instance_id: i.id }); n++; } catch { failedUnloads++; }
        }
      } catch { apiUnreachable = true; }
      if (apiOk && !failedUnloads) return n ? `Unloaded ${n} model${n === 1 ? "" : "s"}` : "No model was loaded";
      const r = await exec("lms", ["unload", "--all"], { timeout: 20000 });
      if (r.code === 0) return `Unloaded with lms${n ? ` (${n} through the API first)` : ""}`;
      if (apiUnreachable && /not found|ENOENT/i.test(r.error || "")) return { skipped: "LM Studio isn't answering and the lms command isn't installed" };
      if (apiUnreachable) return { skipped: "LM Studio isn't running (nothing to unload)" };
      throw new Error(`${failedUnloads} model${failedUnloads === 1 ? "" : "s"} wouldn't unload, and lms said: ${(r.error || r.stderr || "failed").slice(0, 120)}`);
    },
    async lock() {
      const r = await lockVault();
      return `Vault locked${r && typeof r.locked === "number" ? ` (${r.locked} open session${r.locked === 1 ? "" : "s"} closed)` : ""}; keys held in memory dropped`;
    },
    async close() {
      const notes = [], bad = [];
      const tryStep = async (name, fn) => { try { const v = await fn(); if (v) notes.push(v); } catch (e) { bad.push(`${name}: ${e.message}`); } };
      await tryStep("SillyTavern", async () => { await stopSillyTavern(); return ""; });
      await tryStep("ComfyUI (helper-started)", async () => { try { await stopComfyProc(); } catch (e) { if (!/didn't start/i.test(e.message || "")) throw e; } return ""; });
      const kill = async (pid) => isWin ? exec("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 8000 }) : (await exec("pkill", ["-KILL", "-P", String(pid)], { timeout: 4000 }), exec("kill", ["-9", String(pid)], { timeout: 4000 }));
      const ports = [portOf(comfyBase(), 8188), Number(stPort()) || 8000, portOf(lmUrl(), 1234)];
      const [comfyPort, st, lmPort] = ports;
      let rows = [];
      await tryStep("find processes", async () => {
        if (isWin) rows = parseListeners((await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", winListScript(ports)], { timeout: 15000 })).stdout);
        else for (const p of ports) {
          const r = await exec("lsof", ["-nP", `-iTCP:${p}`, "-sTCP:LISTEN", "-t"], { timeout: 6000 });
          for (const pid of r.stdout.split(/\s+/).map(Number).filter((x) => x > 0)) {
            const ps = await exec("ps", ["-o", "comm=,args=", "-p", String(pid)], { timeout: 4000 });
            const line = ps.stdout.trim(); const sp = line.search(/\s/);
            rows.push({ port: p, pid, name: sp < 0 ? line : line.slice(0, sp), cmd: line });
          }
        }
        return "";
      });
      const killed = [];
      for (const k of pickKills(rows, { comfyPort, stPort: st, lmPort, selfPids })) { const r = await kill(k.pid); if (r.code === 0) killed.push(k.why); else bad.push(`${k.why} (pid ${k.pid}): ${(r.error || r.stderr || "kill failed").trim().slice(0, 80)}`); }
      // LM Studio by program name (its window, its background service, the lms daemon).
      if (isWin) { for (const img of ["LM Studio.exe", "lms.exe", "llmster.exe"]) { const r = await exec("taskkill", ["/IM", img, "/T", "/F"], { timeout: 8000 }); if (r.code === 0) killed.push("LM Studio"); } }
      else { const r = await exec("pkill", ["-KILL", "-f", "LM Studio|llmster"], { timeout: 4000 }); if (r.code === 0) killed.push("LM Studio"); }
      const uniq = [...new Set(killed)];
      notes.push(uniq.length ? `Also closed: ${uniq.join(", ")}` : "Nothing else was running");
      if (bad.length) throw new Error(bad.join("; ") + (notes.length ? ` (${notes.join("; ")})` : ""));
      return notes.join("; ");
    },
    async browser() { return { skipped: "Left open on purpose (closing a browser window would also close your other tabs)" }; },
    async tsfunnel() {
      try { stopTailscaleWatch(); } catch {}   // the helper's own Tailscale re-check must not bring it back up
      const r = await ts(["funnel", "reset"], TO.tsFunnel);
      if (r.code === 0) return "Funnel reset (public links off)";
      const bad = [];
      for (const p of [443, 8443]) { const x = await ts(["funnel", `--https=${p}`, "off"], TO.tsFunnel); if (x.code !== 0) bad.push(`${p}: ${(x.error || x.stderr || "failed").trim().slice(0, 80)}`); }
      if (bad.length === 2 && /not found/i.test(r.error || "")) return { skipped: "Tailscale isn't installed" };
      if (bad.length) throw new Error("couldn't turn Funnel off for " + bad.join("; "));
      return "Funnel turned off on 443 and 8443";
    },
    async tsdown() {
      const r = await ts(["down"], TO.tsDown);
      if (r.code === 0) return "Tailscale is down (remote access is off)";
      if (/not found/i.test(r.error || "")) return { skipped: "Tailscale isn't installed" };
      throw new Error((r.error || r.stderr || r.stdout || "tailscale down failed").trim().slice(0, 160));
    },
    async tsservice() {
      if (!isWin) return { skipped: "Windows only" };
      const notes = [], bad = [];
      const a = await exec("taskkill", ["/IM", "tailscale-ipn.exe", "/F"], { timeout: 8000 });
      notes.push(a.code === 0 ? "Tailscale app quit" : "Tailscale app wasn't running");
      const s = await exec("net", ["stop", "Tailscale"], { timeout: TO.tsService - 4000 });
      if (s.code === 0 || /not started|2189/i.test(s.stdout + s.stderr)) notes.push("service stopped");
      else if (/denied|access|5\b|admin/i.test(s.stdout + s.stderr + (s.error || ""))) bad.push("couldn't stop the Tailscale service without admin rights (it is already down, so remote access is off)");
      else bad.push("service: " + (s.error || s.stderr || s.stdout || "failed").trim().replace(/\s+/g, " ").slice(0, 100));
      if (bad.length) throw new Error(bad.join("; ") + (notes.length ? ` (${notes.join(", ")})` : ""));
      return notes.join(", ");
    },
    async exit() { return "Bye"; },
  };
  async function ts(args, timeout) {
    const cands = tsPaths || (isWin ? ["tailscale", "C:\\Program Files\\Tailscale\\tailscale.exe", "C:\\Program Files (x86)\\Tailscale\\tailscale.exe"] : ["tailscale"]);
    let last = { code: -1, stdout: "", stderr: "", error: "not found" };
    for (const c of cands) { last = await exec(c, args, { timeout }); if (!/not found/i.test(last.error || "")) return last; }
    return last;
  }

  // ---------- running them ----------
  let S = { state: "idle", startedAt: 0, steps: STEPS.map((s) => ({ id: s.id, label: s.label, state: "pending", note: "" })) };
  let runP = null;
  const status = () => ({ state: S.state, startedAt: S.startedAt, steps: S.steps.map((s) => ({ ...s })) });
  function run() {
    if (runP) return runP;
    S = { state: "running", startedAt: Date.now(), steps: STEPS.map((s) => ({ id: s.id, label: s.label, state: "pending", note: "" })) };
    log.warn?.("[panic] Stop everything pressed");
    runP = (async () => {
      for (const def of STEPS) {
        const st = S.steps.find((x) => x.id === def.id);
        st.state = "running";
        if (def.id === "exit") break;
        try {
          const r = await withTimeout(impl[def.id](), def.timeout, def.label);
          if (r && typeof r === "object" && r.skipped) { st.state = "skipped"; st.note = r.skipped; }
          else { st.state = "ok"; st.note = String(r || ""); }
        } catch (e) { st.state = "failed"; st.note = String(e?.message || e).slice(0, 300); }
        log.info?.(`[panic] ${def.label}: ${st.state}`);
      }
      const last = S.steps.find((x) => x.id === "exit");
      last.state = "ok"; last.note = "Everything is stopped. Remote access stays off until you start the helper again on this PC.";
      S.state = "done";
      log.warn?.("[panic] Done. Closing the helper.");
      setTimeout(() => { try { exit(); } catch {} }, exitDelayMs).unref?.();
      setTimeout(() => process.exit(0), hardExitMs).unref?.();
    })();
    return runP;
  }

  // ---------- the window ----------
  const winUrl = () => `http://127.0.0.1:${port}/panic#t=${token}`;
  const winDir = () => dir || path.join(process.env.LOCALAPPDATA || process.env.TEMP || ".", "lmstudio-agent");
  const logPath = () => path.join(winDir(), "panic-window.log");
  let child = null, openedAt = 0, checkedIn = false, hbTimer = null, fellBack = false;
  function browserOpen() {
    const url = winUrl();
    if (openUrl) return openUrl(url);
    try {
      const [cmd, args] = isWin ? ["cmd", ["/c", "start", "", url]] : platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
      const p = spawnFn(cmd, args, { stdio: "ignore", windowsHide: true, detached: true }); p.on?.("error", () => {}); p.unref?.();
    } catch {}
  }
  // The window never checked in: open the browser fallback instead, and say why (never the token).
  function fallback(why) {
    if (fellBack || S.state !== "idle") return;
    fellBack = true;
    log.warn?.(`[panic] The stop-everything window didn't check in: ${why}. Opening it in your browser instead: http://127.0.0.1:${port}/panic`);
    try { if (fs.existsSync(logPath()) && fs.statSync(logPath()).size) log.warn?.(`[panic] Window log: ${logPath()}`); } catch {}
    browserOpen();
  }
  function openWindow({ force = false } = {}) {
    if (child && child.exitCode == null && !child.killed) {
      if (!(force && !checkedIn)) return { ok: true, already: true };
      try { child.kill(); } catch {}   // --panic-window, and the old window never checked in: start a fresh one
      child = null;
    }
    if (!isWin) {
      if (force) { browserOpen(); return { ok: true, via: "browser" }; }
      return { ok: false, via: "none", url: winUrl() };
    }
    try {
      fs.mkdirSync(winDir(), { recursive: true });
      const file = path.join(winDir(), "panic.ps1");
      const body = "\ufeff" + PS_SCRIPT;
      let same = false; try { same = fs.readFileSync(file, "utf8") === body; } catch {}
      if (!same) fs.writeFileSync(file, body, "utf8");   // don't rewrite a file another window may be reading
      try { fs.rmSync(logPath(), { force: true }); } catch {}
      // NOT windowsHide: Node's windowsHide makes Windows hide the process's first ShowWindow call, i.e. the WinForms window itself.
      // The script hides its own console instead (and -WindowStyle Hidden covers PowerShell's console).
      const c = spawnFn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", file], { stdio: "ignore", env: { ...process.env, LMW_PANIC_PORT: String(port), LMW_PANIC_TOKEN: token, LMW_PANIC_LOG: logPath() } });
      child = c; openedAt = Date.now(); checkedIn = false; fellBack = false;
      clearTimeout(hbTimer);
      hbTimer = setTimeout(() => { if (!checkedIn) fallback(`no check-in from it within ${Math.round(helloTimeoutMs / 1000)} s`); }, helloTimeoutMs);
      hbTimer.unref?.();
      c.on?.("error", (e) => { child = null; clearTimeout(hbTimer); fallback(`PowerShell couldn't be started (${e?.message || "error"})`); });
      c.on?.("exit", (code) => {
        child = null;
        if (checkedIn || S.state !== "idle" || Date.now() - openedAt > 60000) return;   // user closed it, or it did its job
        clearTimeout(hbTimer);
        fallback(`PowerShell exited (code ${code}) before showing the window`);
      });
      return { ok: true, via: "window" };
    } catch (e) { fallback(`couldn't write or start the window script (${e.message})`); return { ok: true, via: "browser", error: e.message }; }
  }
  function closeWindow() { try { child?.kill(); } catch {} }

  // ---------- HTTP ----------
  const json = (res, code, body) => { const b = JSON.stringify(body); res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Content-Length": Buffer.byteLength(b) }); res.end(b); };
  // → true when the request was ours (and has been answered).
  function handle(req, res) {
    let p;
    try { p = new URL(req.url, "http://x").pathname.replace(/\/+$/, ""); } catch { return false; }
    if (p !== "/panic" && !p.startsWith("/panic/")) return false;
    const why = localCheck(req);
    if (why) { json(res, 403, { error: "Not available here." }); return true; }
    if (p === "/panic" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" });
      res.end(PAGE_HTML); return true;
    }
    const bearer = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
    const authed = tokenOk(tokenOfReq(req)) || (p === "/panic/open" && bearer && bearerOk(bearer));
    if (!authed) { json(res, 403, { error: "Not available here." }); return true; }
    if (p === "/panic/status" && req.method === "GET") { json(res, 200, status()); return true; }
    if (p === "/panic/hello" && req.method === "POST") { checkedIn = true; clearTimeout(hbTimer); json(res, 200, { ok: true }); return true; }
    if (p === "/panic/stop" && req.method === "POST") { run(); json(res, 202, status()); return true; }
    if (p === "/panic/open" && req.method === "POST") { json(res, 200, openWindow({ force: true })); return true; }
    json(res, 404, { error: "Not found" }); return true;
  }

  return { token, handle, localCheck, run, status, openWindow, closeWindow, windowUrl: winUrl, STEPS: STEPS.map((s) => s.id) };
}
