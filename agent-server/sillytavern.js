// The real SillyTavern (https://github.com/SillyTavern/SillyTavern, release branch), managed by the helper (1.3.0+; cookieless sessions + storage shim 1.3.1; inline shim, IndexedDB fallback, diagnostics, no-storage mode 1.3.2).
//
// · Install: git clone (or the release zip when git is missing) into ~/.lmstudio-agent/sillytavern, then npm install.
// · Run: `node server.js` as a child process on 127.0.0.1:<port> (default 8000, never listening on the network),
//   restarted with backoff if it crashes; status + logs for the site.
// · First start only: point SillyTavern at LM Studio (Chat Completion → Custom OpenAI-compatible → <LM Studio>/v1)
//   by editing data/default-user/settings.json (+ secrets.json for an LM Studio token). Never touched again afterwards.
// · Gateway: SillyTavern has no base-path support (absolute /api, /csrf-token, /scripts URLs), so it can't live under a
//   path of the helper. Instead a small gateway on its own port (default 127.0.0.1:8766) serves it at the root and is
//   published with a second Tailscale Funnel port:  tailscale funnel --bg --https=8443 http://127.0.0.1:8766
//   Every request needs either the sign-in cookie (set by a one-time link the site gets from the helper API) or HTTP
//   Basic auth with generated credentials stored in the helper config. Forwarded-for headers are stripped so
//   SillyTavern's whitelist sees 127.0.0.1; its session/CSRF cookies pass through untouched.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { spawn, spawnSync } from "node:child_process";
import * as V from "./vault-crypto.js";

export const ST_REPO = "https://github.com/SillyTavern/SillyTavern.git";
export const ST_ZIP = "https://github.com/SillyTavern/SillyTavern/archive/refs/heads/release.zip";
const COOKIE = "lmw_st";
const VCOOKIE = "lmw_vs"; // the image vault session of this browser (1.4.0): memory-only on the helper, never sent to SillyTavern
const rand = (n = 18) => crypto.randomBytes(n).toString("base64url");
const isWin = process.platform === "win32";
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");

export function stDefaults() {
  return { port: 8000, gatewayPort: 8766, publicPort: 8443, autostart: false, username: "st-" + rand(4).toLowerCase().replace(/[^a-z0-9]/g, "x"), password: rand(18), secret: rand(32), preconfigured: false, dir: "" };
}

export function makeSillyTavern({ cfg, save, configDir, corsHeaders, log = console, stVault: stVaultIn = null, keepAwake = null }) {
  let stVault = stVaultIn;
  // GPU sharing (1.5.0): requests that make an image or ask LM Studio for text wait here until the GPU is ready.
  let gpu = null, gpuLm = null;
  const conf = () => {
    cfg.sillytavern ||= {};
    const d = stDefaults();
    let changed = false;
    for (const k of Object.keys(d)) if (cfg.sillytavern[k] === undefined || cfg.sillytavern[k] === null || (["username", "password", "secret"].includes(k) && !cfg.sillytavern[k])) { cfg.sillytavern[k] = d[k]; changed = true; }
    if (changed) save();
    return cfg.sillytavern;
  };
  conf();
  const dir = () => path.resolve(conf().dir || process.env.LMW_ST_DIR || path.join(configDir, "sillytavern"));
  const S = { state: "stopped", proc: null, logs: [], logSeq: 0, job: null, lastError: "", crashes: [], stopping: false, startedAt: 0, readyAt: 0, restartTimer: 0 };
  const logLine = (src, line) => {
    line = stripAnsi(line).replace(/\s+$/, "");
    if (!line) return;
    // Never keep the gateway credentials in the log even if something prints them.
    const c = conf();
    if (c.password) line = line.split(c.password).join("••••");
    S.logs.push({ n: ++S.logSeq, t: Date.now(), src, line: line.slice(0, 2000) });
    if (S.logs.length > 800) S.logs.splice(0, S.logs.length - 800);
  };
  const installed = () => fs.existsSync(path.join(dir(), "server.js")) && fs.existsSync(path.join(dir(), "package.json"));
  const depsInstalled = () => fs.existsSync(path.join(dir(), "node_modules"));
  const version = () => { try { return JSON.parse(fs.readFileSync(path.join(dir(), "package.json"), "utf8")).version || null; } catch { return null; } };
  const hasGit = () => { try { return spawnSync(isWin ? "git.exe" : "git", ["--version"], { stdio: "ignore", windowsHide: true }).status === 0; } catch { return false; } };

  function run(cmd, args, opts = {}) {
    return new Promise((resolve, reject) => {
      logLine("setup", `$ ${cmd} ${args.join(" ")}`);
      const p = spawn(cmd, args, { cwd: opts.cwd || dir(), env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", ...(opts.env || {}) }, shell: !!opts.shell, windowsHide: true });
      let tail = "";
      const on = (d) => { const s = d.toString(); tail = (tail + s).slice(-4000); for (const l of s.split(/\r?\n/)) logLine("setup", l); };
      p.stdout.on("data", on); p.stderr.on("data", on);
      p.on("error", (e) => reject(new Error(`${cmd} couldn't start: ${e.message}`)));
      p.on("close", (code) => (code === 0 ? resolve(tail) : reject(new Error(`${cmd} ${args[0] || ""} failed (exit ${code}): ${stripAnsi(tail).trim().split("\n").slice(-3).join(" ")}`))));
    });
  }
  const npm = (args) => run(isWin ? "npm.cmd" : "npm", args, { shell: isWin });

  async function downloadZip(dest) {
    const url = process.env.LMW_ST_ZIP || ST_ZIP;
    logLine("setup", `Downloading ${url}`);
    const r = await fetch(url, { redirect: "follow" });
    if (!r.ok) throw new Error(`Download failed: HTTP ${r.status}`);
    fs.writeFileSync(dest, Buffer.from(await r.arrayBuffer()));
  }
  async function extractZip(zip, into) {
    fs.mkdirSync(into, { recursive: true });
    // Windows 10+ ships bsdtar (tar.exe), which reads zip files; elsewhere use unzip, then tar.
    const tries = isWin ? [["tar.exe", ["-xf", zip, "-C", into]], ["powershell.exe", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${into}' -Force`]]] : [["unzip", ["-q", "-o", zip, "-d", into]], ["bsdtar", ["-xf", zip, "-C", into]], ["tar", ["-xf", zip, "-C", into]]];
    let last;
    for (const [c, a] of tries) { try { await run(c, a, { cwd: into }); return; } catch (e) { last = e; } }
    throw last || new Error("Couldn't extract the zip");
  }
  // Copy a fresh source tree over the install without touching the user's data, config or plugins.
  function copyTree(src, dst, top = true) {
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      if (top && ["data", "config.yaml", "plugins", "node_modules", ".git", "backups"].includes(ent.name)) continue;
      const s = path.join(src, ent.name), d = path.join(dst, ent.name);
      if (ent.isDirectory()) { fs.mkdirSync(d, { recursive: true }); copyTree(s, d, false); } else fs.copyFileSync(s, d);
    }
  }
  async function fetchSource(target) {
    if (hasGit() && !process.env.LMW_ST_FORCE_ZIP) {
      conf().installMethod = "git"; save();
      return run(isWin ? "git.exe" : "git", ["clone", "--depth", "1", "-b", "release", process.env.LMW_ST_REPO || ST_REPO, target], { cwd: path.dirname(target) });
    }
    conf().installMethod = "zip"; save();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-st-"));
    try {
      const zip = path.join(tmp, "st.zip");
      await downloadZip(zip);
      await extractZip(zip, path.join(tmp, "x"));
      const root = fs.readdirSync(path.join(tmp, "x"), { withFileTypes: true }).find((e) => e.isDirectory());
      if (!root) throw new Error("The zip didn't contain SillyTavern");
      fs.mkdirSync(target, { recursive: true });
      copyTree(path.join(tmp, "x", root.name), target);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  function job(name, fn) {
    if (S.job) throw Object.assign(new Error(`SillyTavern is busy (${S.job.name}). Wait for it to finish.`), { status: 409 });
    S.job = { name, startedAt: Date.now() };
    S.lastError = "";
    const awake = keepAwake?.acquire(`SillyTavern ${name}`) || (() => {});
    fn().catch((e) => { S.lastError = e.message || String(e); logLine("setup", "ERROR: " + S.lastError); if (["installing", "updating"].includes(S.state)) S.state = installed() ? "stopped" : "not_installed"; })
      .finally(() => { S.job = null; awake(); });
    return status();
  }
  function install() {
    if (installed()) throw Object.assign(new Error("SillyTavern is already installed. Use Update instead."), { status: 409 });
    return job("install", async () => {
      S.state = "installing";
      const target = dir();
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (fs.existsSync(target) && fs.readdirSync(target).length) throw new Error(`${target} already exists and isn't a SillyTavern install. Move it away and try again.`);
      if (fs.existsSync(target)) fs.rmdirSync(target);
      await fetchSource(target);
      await npm(["install", "--no-audit", "--no-fund", "--loglevel=error", "--no-progress", "--omit=dev"]);
      logLine("setup", `SillyTavern ${version()} installed in ${target}`);
      S.state = "stopped";
      await startNow();
    });
  }
  function update() {
    if (!installed()) throw Object.assign(new Error("SillyTavern isn't installed yet."), { status: 409 });
    return job("update", async () => {
      const was = S.proc != null;
      if (was) await stopNow();
      S.state = "updating";
      const before = version();
      if (fs.existsSync(path.join(dir(), ".git")) && hasGit()) await run(isWin ? "git.exe" : "git", ["pull", "--ff-only"]);
      else {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-st-"));
        try { const zip = path.join(tmp, "st.zip"); await downloadZip(zip); await extractZip(zip, path.join(tmp, "x")); const root = fs.readdirSync(path.join(tmp, "x"), { withFileTypes: true }).find((e) => e.isDirectory()); copyTree(path.join(tmp, "x", root.name), dir()); }
        finally { fs.rmSync(tmp, { recursive: true, force: true }); }
      }
      await npm(["install", "--no-audit", "--no-fund", "--loglevel=error", "--no-progress", "--omit=dev"]);
      logLine("setup", `Updated SillyTavern ${before} → ${version()}`);
      S.state = "stopped";
      if (was) await startNow();
    });
  }

  // ---- first-start LM Studio preset (data/default-user/settings.json) ----
  // First LLM LM Studio reports, so SillyTavern's Custom source has a model picked (it lists the rest after Connect).
  async function lmFirstModel(lm) {
    try {
      const r = await fetch(lm + "/models", { headers: cfg.lmstudioToken ? { Authorization: "Bearer " + cfg.lmstudioToken } : {}, signal: AbortSignal.timeout(4000) });
      const j = await r.json();
      return (j.data || []).map((m) => m.id).find((id) => id && !/embed/i.test(id)) || "";
    } catch { return ""; }
  }
  // force: the user pressed "Point SillyTavern at LM Studio" (overwrites just the API source, URL, model and the helper's key).
  async function preconfigure(force = false) {
    const c = conf();
    if (c.preconfigured && !force) return true;
    if (S.presetting) return false;
    const user = path.join(dir(), "data", "default-user");
    const file = path.join(user, "settings.json");
    if (!fs.existsSync(file)) { if (force) throw Object.assign(new Error("Start SillyTavern once first (it creates its settings on first start)."), { status: 409 }); return false; }
    S.presetting = true;
    try {
      const s = JSON.parse(fs.readFileSync(file, "utf8"));
      s.oai_settings ||= {};
      // Without force, only a fresh, untouched settings file is changed (SillyTavern's default API is Kobold Horde with no custom URL).
      if (force || (!s.oai_settings.custom_url && (s.main_api === "koboldhorde" || !s.main_api))) {
        const lm = String(cfg.lmstudioUrl || "http://localhost:1234").replace(/\/+$/, "").replace(/\/v1$/, "") + "/v1";
        s.main_api = "openai";
        s.oai_settings.chat_completion_source = "custom";
        s.oai_settings.custom_url = lm;
        const model = await lmFirstModel(lm);
        if (model && (force || !s.oai_settings.custom_model)) s.oai_settings.custom_model = model;
        s.oai_settings.custom_model ||= "";
        fs.writeFileSync(file, JSON.stringify(s, null, 4));
        if (cfg.lmstudioToken) {
          const sf = path.join(user, "secrets.json");
          let sec = {}; try { sec = JSON.parse(fs.readFileSync(sf, "utf8")); } catch {}
          const list = Array.isArray(sec.api_key_custom) ? sec.api_key_custom : [];
          const mine = list.find((k) => /LMStudio-Web helper/.test(k.label || ""));
          if (!list.length || (force && !mine)) { list.forEach((k) => (k.active = false)); list.push({ id: crypto.randomUUID(), value: cfg.lmstudioToken, label: "LM Studio (set by LMStudio-Web helper)", active: true }); }
          else if (force && mine) { list.forEach((k) => (k.active = k === mine)); mine.value = cfg.lmstudioToken; }
          sec.api_key_custom = list;
          fs.writeFileSync(sf, JSON.stringify(sec, null, 4));
        }
        logLine("helper", `Set SillyTavern's API to LM Studio: Chat Completion → Custom (OpenAI-compatible) → ${lm}${model ? " · model " + model : ""}${force ? " (reload the SillyTavern tab)" : ""}`);
      } else logLine("helper", "SillyTavern already has its own API settings; left them as they are.");
      c.preconfigured = true; save();
      return true;
    } catch (e) { if (force) throw e; logLine("helper", "Couldn't preset the LM Studio connection: " + e.message); c.preconfigured = true; save(); return true; }
    finally { S.presetting = false; }
  }

  // ---- process ----
  const probe = (port) => new Promise((res) => {
    const r = http.get({ host: "127.0.0.1", port, path: "/", timeout: 2500 }, (x) => { x.resume(); res(x.statusCode || 0); });
    r.on("error", () => res(0)); r.on("timeout", () => { r.destroy(); res(0); });
  });
  const portFree = (port) => new Promise((res) => { const s = net.createServer().once("error", () => res(false)).once("listening", () => s.close(() => res(true))).listen(port, "127.0.0.1"); });
  async function startNow() {
    if (S.proc) return status();
    if (!installed()) throw Object.assign(new Error("SillyTavern isn't installed yet."), { status: 409 });
    if (!depsInstalled()) await npm(["install", "--no-audit", "--no-fund", "--loglevel=error", "--no-progress", "--omit=dev"]);
    const c = conf();
    if (!(await portFree(c.port))) {
      S.state = "error"; S.lastError = `Port ${c.port} is already in use on this PC (another SillyTavern?). Close it or pick another port in Settings → SillyTavern.`;
      logLine("helper", S.lastError);
      throw Object.assign(new Error(S.lastError), { status: 409 });
    }
    S.stopping = false; S.state = "starting"; S.startedAt = Date.now(); S.readyAt = 0; S.lastError = "";
    const args = ["server.js", "--port", String(c.port), "--listen", "false", "--browserLaunchEnabled", "false", "--whitelist", "true"];
    logLine("helper", `Starting SillyTavern ${version() || ""} on 127.0.0.1:${c.port}`);
    const p = spawn(process.execPath, args, { cwd: dir(), env: { ...process.env, NODE_ENV: "production", FORCE_COLOR: "0", NO_COLOR: "1" }, windowsHide: true });
    S.proc = p;
    const on = (src) => (d) => { for (const l of d.toString().split(/\r?\n/)) logLine(src, l); };
    p.stdout.on("data", on("st")); p.stderr.on("data", on("st"));
    p.on("error", (e) => { logLine("helper", "SillyTavern couldn't start: " + e.message); });
    p.on("exit", (code, sig) => {
      S.proc = null;
      logLine("helper", `SillyTavern exited (${sig || "code " + code})`);
      if (S.stopping) { S.state = "stopped"; S.stopping = false; return; }
      // Crashed: restart with backoff, at most 5 times in 10 minutes.
      const now = Date.now();
      S.crashes = S.crashes.filter((t) => now - t < 600_000); S.crashes.push(now);
      S.lastError = `SillyTavern stopped unexpectedly (${sig || "exit code " + code}).`;
      if (S.crashes.length > 5) { S.state = "crashed"; S.lastError += " It kept crashing, so it wasn't restarted. Check the logs."; return; }
      const wait = [2000, 5000, 15000, 30000, 60000][S.crashes.length - 1] || 60000;
      S.state = "restarting";
      logLine("helper", `Restarting in ${wait / 1000}s…`);
      clearTimeout(S.restartTimer);
      S.restartTimer = setTimeout(() => { if (!S.proc && S.state === "restarting") startNow().catch((e) => logLine("helper", e.message)); }, wait);
    });
    // Ready when it answers HTTP; preset LM Studio as soon as SillyTavern has seeded its settings.
    const t0 = Date.now();
    while (S.proc === p && Date.now() - t0 < 180_000) {
      await preconfigure();
      const code = await probe(c.port);
      if (code && code < 500) { await preconfigure(); if (S.proc === p) { S.state = "running"; S.readyAt = Date.now(); logLine("helper", `SillyTavern is running (http://127.0.0.1:${c.port}, gateway http://127.0.0.1:${c.gatewayPort})`); } break; }
      await new Promise((r) => setTimeout(r, 700));
    }
    if (S.proc === p && S.state === "starting") { S.lastError = "SillyTavern didn't answer within 3 minutes. Check the logs."; }
    return status();
  }
  function stopNow() {
    clearTimeout(S.restartTimer);
    const p = S.proc;
    if (!p) { if (S.state === "restarting" || S.state === "crashed") S.state = "stopped"; return Promise.resolve(status()); }
    S.stopping = true; S.state = "stopping";
    return new Promise((resolve) => {
      const done = () => resolve(status());
      p.once("exit", done);
      if (isWin) spawn("taskkill", ["/pid", String(p.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      else { p.kill("SIGTERM"); setTimeout(() => { if (S.proc === p) p.kill("SIGKILL"); }, 6000); }
    });
  }
  function start() { if (S.job) throw Object.assign(new Error(`SillyTavern is busy (${S.job.name}).`), { status: 409 }); if (S.proc) return status(); S.crashes = []; startNow().catch((e) => { S.lastError = e.message; if (S.state === "starting") S.state = "error"; }); return status(); }
  async function restart() { await stopNow(); S.crashes = []; startNow().catch((e) => { S.lastError = e.message; }); return status(); }

  function status() {
    const c = conf();
    const inst = installed();
    let state = S.state;
    if (!inst && !["installing"].includes(state)) state = "not_installed";
    return {
      installed: inst, state, job: S.job ? S.job.name : null, version: inst ? version() : null, dir: dir(), method: c.installMethod || null,
      git: hasGit(), pid: S.proc?.pid || null, port: c.port, gatewayPort: c.gatewayPort, publicPort: c.publicPort, autostart: !!c.autostart,
      uptime: S.readyAt ? Date.now() - S.readyAt : 0, lastError: S.lastError || "", preconfigured: !!c.preconfigured, lmstudioUrl: String(cfg.lmstudioUrl || "") + "/v1",
      gateway: gw.listening ? `http://127.0.0.1:${c.gatewayPort}` : null, gatewayError: gw.error || "",
      cookielessSessions: [...sessions.values()].filter((x) => x.kind === "session").length,
      forceNoStorage: !!c.forceNoStorage, diagReports: diag.count, diagLast: diag.last ? path.join(DIAG_DIR, diag.last) : "", diagDir: DIAG_DIR,
      funnel: `tailscale funnel --bg --https=${c.publicPort} http://127.0.0.1:${c.gatewayPort}`,
      logSeq: S.logSeq,
    };
  }
  const logs = (since = 0) => ({ lines: S.logs.filter((l) => l.n > since), seq: S.logSeq });
  function setConfig(b = {}) {
    const c = conf();
    const wasPort = c.port, wasGw = c.gatewayPort;
    const portOk = (v) => Number.isInteger(Number(v)) && Number(v) >= 1024 && Number(v) <= 65535;
    if (b.port != null) { if (!portOk(b.port)) throw Object.assign(new Error("Port must be 1024–65535"), { status: 400 }); c.port = Number(b.port); }
    if (b.gatewayPort != null) { if (!portOk(b.gatewayPort)) throw Object.assign(new Error("Gateway port must be 1024–65535"), { status: 400 }); c.gatewayPort = Number(b.gatewayPort); }
    if (b.publicPort != null) { if (![443, 8443, 10000].includes(Number(b.publicPort))) throw Object.assign(new Error("Tailscale Funnel only allows 443, 8443 or 10000"), { status: 400 }); c.publicPort = Number(b.publicPort); }
    if (b.autostart != null) c.autostart = !!b.autostart;
    if (b.forceNoStorage != null) c.forceNoStorage = !!b.forceNoStorage;
    if (b.rotateCredentials) { c.username = stDefaults().username; c.password = rand(18); c.secret = rand(32); revokeAll(); logLine("helper", "Gateway sign-in rotated: old links, cookies, cookieless sessions and passwords no longer work."); }
    if (c.port === c.gatewayPort) throw Object.assign(new Error("SillyTavern's port and the gateway port must differ"), { status: 400 });
    save();
    if (c.gatewayPort !== wasGw) gw.restart();
    if (c.port !== wasPort && S.proc) restart();
    return status();
  }
  const credentials = () => { const c = conf(); return { username: c.username, password: c.password }; };

  // ---- gateway ----
  const links = new Map(); // one-time sign-in tokens
  const checks = new Map(); // one-time "did the sign-in cookie stick?" tokens
  function link() {
    for (const [k, v] of links) if (v < Date.now()) links.delete(k);
    const t = rand(24);
    links.set(t, Date.now() + 5 * 60_000);
    return { path: `/__lmw/login?t=${t}`, gatewayPort: conf().gatewayPort, publicPort: conf().publicPort, expiresIn: 300 };
  }
  function newCheck() { for (const [k, v] of checks) if (v < Date.now()) checks.delete(k); const c = rand(24); checks.set(c, Date.now() + 120_000); return c; }
  const sign = (exp) => crypto.createHmac("sha256", conf().secret).update("st:" + exp).digest("base64url");
  const cookieValue = () => { const exp = Date.now() + 30 * 86400_000; return `${exp}.${sign(exp)}`; };
  const setCookie = (req) => `${COOKIE}=${cookieValue()}; Path=/; Max-Age=${30 * 86400}; HttpOnly; SameSite=Lax${secure(req) ? "; Secure" : ""}`;
  const parseCookies = (h) => Object.fromEntries(String(h || "").split(/;\s*/).filter(Boolean).map((p) => { const i = p.indexOf("="); return i < 0 ? [p, ""] : [p.slice(0, i), p.slice(i + 1)]; }));
  const same = (x, y) => { const a = Buffer.from(String(x)), b = Buffer.from(String(y)); return a.length === b.length && crypto.timingSafeEqual(a, b); };
  function validCookie(req) {
    const v = parseCookies(req.headers.cookie)[COOKIE];
    if (!v) return "";
    const [exp, sig] = v.split(".");
    return Number(exp) > Date.now() && same(sig || "", sign(exp)) ? v : "";
  }

  // ---- cookieless sessions (1.3.1) ----
  // Browsers that keep no cookies at all (Safari/Chrome "Block all cookies", strict privacy modes) can't hold the sign-in
  // cookie or SillyTavern's own session + CSRF cookies. The one-time link (or Basic auth) first checks whether a test cookie
  // sticks; if it doesn't, the gateway makes a session instead and acts as the browser's cookie jar: SillyTavern's
  // Set-Cookie values are kept per session here and sent upstream as Cookie. The session id (256-bit random) rides in the
  // page URL (?__lmw_s=…, kept there for reloads), in an X-LMW-Session header the injected shim adds to fetch/XHR, and in
  // the Referer of tag-loaded images/styles (GET/HEAD only). Only its SHA-256 is stored. Sessions expire after 30 idle
  // days, are capped, rate-limited with the other sign-in failures, never logged, and dropped when credentials rotate.
  // SillyTavern's own static frontend files (public/ scripts, styles, images, fonts; never /api, HTML or user data) are
  // served without sign-in, because ES module imports and stylesheets can't carry a session.
  const QP = "__lmw_s";
  const SID_RE = /^[A-Za-z0-9_-]{43}$/;
  const SESS_IDLE = 30 * 86400_000, SESS_MAX = 300, LS_MAX = 2 * 1024 * 1024;
  const sessFile = path.join(configDir, "sillytavern-sessions.json");
  const hid = (id) => crypto.createHash("sha256").update(String(id)).digest("base64url");
  const fingerprint = () => hid("fp:" + conf().secret);
  const sessions = new Map(); // hid → { kind: "session"|"cookie", created, seen, jar: {name: value}, ls: {…}|null }
  try { const j = JSON.parse(fs.readFileSync(sessFile, "utf8")); if (j.fp === fingerprint()) for (const [k, v] of Object.entries(j.s || {})) if (v && Date.now() - v.seen < SESS_IDLE) sessions.set(k, { jar: {}, ls: null, ...v }); } catch {}
  let saveT = null;
  const writeSessions = () => { clearTimeout(saveT); saveT = null; try { fs.writeFileSync(sessFile, JSON.stringify({ v: 1, fp: fingerprint(), s: Object.fromEntries(sessions) }), { mode: 0o600 }); } catch (e) { logLine("helper", "Couldn't save the gateway sessions: " + e.message); } };
  const saveSessions = () => { if (saveT) return; saveT = setTimeout(writeSessions, 1500); saveT.unref?.(); };

  // ---- browser-side preferences (localStorage shim), one helper-wide store (1.5.0) ----
  // Used by every signed-in browser, cookie or cookieless, so a new sign-in link never resets SillyTavern's browser prefs.
  // The browser sends only diffs ({set, del}); keys merge last-write-wins. Plain JSON in the config folder (0600), written
  // atomically and debounced. SillyTavern's real data (chats, characters, settings) is server-side already and not part of this.
  const lsFile = path.join(configDir, "sillytavern-ls.json");
  const LS_TOTAL = 4 * 1024 * 1024;
  const lsData = new Map();
  let lsSize = 0;
  const lsBytes = () => { let n = 0; for (const [k, v] of lsData) n += k.length + v.length; return n; };
  try {
    const j = JSON.parse(fs.readFileSync(lsFile, "utf8"));
    for (const [k, v] of Object.entries(j.ls || {})) if (typeof v === "string") lsData.set(k, v);
  } catch (e) {
    // First run with this version: carry over the most recently used per-session store.
    let best = null;
    for (const v of sessions.values()) if (v?.ls && Object.keys(v.ls).length && (!best || (v.seen || 0) > (best.seen || 0))) best = v;
    if (best) { for (const [k, v] of Object.entries(best.ls)) lsData.set(String(k), String(v)); logLine("helper", `Moved SillyTavern's saved browser preferences (${lsData.size}) into the shared store.`); }
  }
  for (const v of sessions.values()) if (v && v.ls) v.ls = null;
  lsSize = lsBytes();
  let lsT = null;
  const writeLs = () => {
    clearTimeout(lsT); lsT = null;
    try { const tmp = lsFile + ".tmp"; fs.writeFileSync(tmp, JSON.stringify({ v: 1, ls: Object.fromEntries(lsData) }), { mode: 0o600 }); fs.renameSync(tmp, lsFile); }
    catch (e) { logLine("helper", "Couldn't save SillyTavern's browser preferences: " + e.message); }
  };
  const scheduleLs = () => { if (!lsT) { lsT = setTimeout(writeLs, 800); lsT.unref?.(); } };
  writeLs();
  saveSessions();
  function lsApply(j) {
    // {set:{k:v}, del:[k]} diff; a flat {k:v} object (older shim) only sets.
    const set = j.set && typeof j.set === "object" && !Array.isArray(j.set) ? j.set : (j.del === undefined && j.set === undefined ? j : {});
    const del = Array.isArray(j.del) ? j.del : [];
    const next = new Map(lsData);
    for (const k of del) next.delete(String(k));
    for (const [k, v] of Object.entries(set)) { if (k.length > 1024) continue; next.set(k, String(v)); }
    let n = 0; for (const [k, v] of next) n += k.length + v.length;
    if (n > LS_TOTAL) return false;
    lsData.clear(); for (const [k, v] of next) lsData.set(k, v);
    lsSize = n; scheduleLs();
    return true;
  }
  function prune() {
    const now = Date.now();
    for (const [k, v] of sessions) if (now - v.seen > SESS_IDLE) sessions.delete(k);
    if (sessions.size >= SESS_MAX) [...sessions].sort((a, b) => a[1].seen - b[1].seen).slice(0, sessions.size - SESS_MAX + 1).forEach(([k]) => sessions.delete(k));
  }
  function newSession() { prune(); const id = rand(32); sessions.set(hid(id), { kind: "session", created: Date.now(), seen: Date.now(), jar: {}, ls: null }); saveSessions(); return id; }
  function getSession(id) {
    if (!SID_RE.test(String(id || ""))) return null;
    const k = hid(id), s = sessions.get(k);
    if (!s || s.kind !== "session") return null;
    const now = Date.now();
    if (now - s.seen > SESS_IDLE) { sessions.delete(k); saveSessions(); return null; }
    if (now - s.seen > 3600_000) saveSessions();
    s.seen = now;
    return s;
  }
  // Cookies work but JS storage is blocked: the localStorage shim's data is kept per sign-in cookie.
  function cookieStore(v, create) {
    const k = hid("c:" + v);
    let s = sessions.get(k);
    if (!s && create) { prune(); s = { kind: "cookie", created: Date.now(), seen: Date.now(), jar: {}, ls: null }; sessions.set(k, s); }
    if (s) s.seen = Date.now();
    return s || null;
  }
  function revokeAll() { sessions.clear(); links.clear(); checks.clear(); writeSessions(); }
  const jarCookie = (s) => Object.entries(s.jar || {}).map(([k, v]) => `${k}=${v}`).join("; ");
  function jarStore(s, setCookies) {
    let changed = false;
    for (const line of [].concat(setCookies || [])) {
      const m = /^\s*([^=;\s]+)=([^;]*)/.exec(line);
      if (!m) continue;
      const e = /;\s*expires=([^;]+)/i.exec(line);
      const gone = /;\s*max-age=(0|-\d+)\s*(;|$)/i.test(line) || (e && Date.parse(e[1]) < Date.now());
      if (gone) { if (m[1] in s.jar) { delete s.jar[m[1]]; changed = true; } }
      else if (s.jar[m[1]] !== m[2] && (m[1] in s.jar || Object.keys(s.jar).length < 40)) { s.jar[m[1]] = m[2]; changed = true; }
    }
    if (changed) saveSessions();
  }
  const stripQP = (u) => String(u).replace(new RegExp(`([?&])${QP}=[^&#]*&?`), "$1").replace(/[?&](#|$)/, "$1");

  const fails = new Map();
  const clientKey = (req) => req.socket.remoteAddress + "|" + (req.headers["x-forwarded-for"] || "");
  const noteFail = (req) => { const ip = clientKey(req), f = fails.get(ip); const cur = f && Date.now() - f.t < 60_000 ? f : { n: 0, t: Date.now() }; cur.n++; fails.set(ip, cur); if (fails.size > 5000) fails.clear(); };
  // → false | "ratelimited" | { via: "session"|"referer"|"cookie"|"basic", sid?, sess?, cookie? }
  function authed(req, url) {
    const f = fails.get(clientKey(req));
    if (f && f.n >= 20 && Date.now() - f.t < 60_000) return "ratelimited";
    const sid = req.headers["x-lmw-session"] || url.searchParams.get(QP);
    if (sid) { const s = getSession(sid); if (s) return { via: "session", sid: String(sid), sess: s }; noteFail(req); }
    const cv = validCookie(req);
    if (cv) return { via: "cookie", cookie: cv };
    // Images, CSS backgrounds and <link>s of a cookieless page can't carry a header: their Referer has the page URL.
    const site = req.headers["sec-fetch-site"];
    if ((req.method === "GET" || req.method === "HEAD") && req.headers.referer && site !== "cross-site" && site !== "same-site") {
      try {
        const r = new URL(req.headers.referer), rs = r.searchParams.get(QP);
        if (rs && r.host === req.headers.host) { const s = getSession(rs); if (s) return { via: "referer", sid: rs, sess: s }; noteFail(req); }
      } catch {}
    }
    const h = req.headers.authorization || "";
    if (h.startsWith("Basic ")) {
      const [u, ...rest] = Buffer.from(h.slice(6), "base64").toString("utf8").split(":");
      const c = conf();
      if (same(u, c.username) & same(rest.join(":"), c.password)) return { via: "basic" };
      noteFail(req);
    }
    return false;
  }
  // SillyTavern's own frontend files on disk under public/ (and installed extensions' files): no secrets, served without
  // sign-in so module imports work in cookieless browsers. Never HTML, /api, user.css, or anything under data/ but extensions.
  const STATIC_EXT = /\.(m?js|css|map|json|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp3|ogg|wav)$/i;
  const STATIC_TOP = new Set(["css", "img", "lib", "locales", "scripts", "sounds", "webfonts"]);
  const STATIC_FILES = new Set(["lib.js", "script.js", "style.css", "favicon.ico", "manifest.json", "st.ico", "st-launcher.ico"]);
  function staticPublic(req, url) {
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    let p; try { p = decodeURIComponent(url.pathname); } catch { return false; }
    if (p.includes("\0") || p.includes("\\") || !STATIC_EXT.test(p) || p === "/css/user.css") return false;
    const segs = p.split("/").slice(1);
    if (!segs.length || segs.some((x) => !x || x.startsWith(".") || x.includes(":"))) return false;
    const isFile = (root, rel) => { const r = path.resolve(root), f = path.resolve(r, ...rel); if (!f.startsWith(r + path.sep)) return false; try { return fs.statSync(f).isFile(); } catch { return false; } };
    if (segs[0] === "scripts" && segs[1] === "extensions" && segs[2] === "third-party") {
      const rel = segs.slice(3);
      if (rel.length < 2) return false;
      if (isFile(path.join(dir(), "public", "scripts", "extensions", "third-party"), rel)) return true;
      try { for (const u of fs.readdirSync(path.join(dir(), "data"))) if (!u.startsWith(".") && isFile(path.join(dir(), "data", u, "extensions"), rel)) return true; } catch {}
      return false;
    }
    if (segs.length === 1 ? !STATIC_FILES.has(segs[0]) : !STATIC_TOP.has(segs[0])) return false;
    return isFile(path.join(dir(), "public"), segs);
  }
  const secure = (req) => String(req.headers["x-forwarded-proto"] || "").includes("https") || /\.ts\.net(:\d+)?$/i.test(req.headers.host || "");
  const page = (res, code, title, body, extra = {}) => {
    res.writeHead(code, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer", ...extra });
    res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:system-ui,sans-serif;background:#0f1013;color:#ececf1;display:grid;place-items:center;min-height:90vh;margin:0"><div style="max-width:460px;padding:24px;border:1px solid #2a2d37;border-radius:14px;background:#16171c"><h2 style="margin-top:0">${title}</h2>${body}</div></body>`);
  };
  const STRIP = new Set(["authorization", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port", "x-real-ip", "forwarded", "cf-connecting-ip", "true-client-ip", "connection", "keep-alive", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "x-lmw-session"]);
  function fwdHeaders(req, sess) {
    const h = {};
    for (const [k, v] of Object.entries(req.headers)) { const lk = k.toLowerCase(); if (STRIP.has(lk) || lk.startsWith("tailscale-")) continue; h[k] = v; }
    const ck = sess ? jarCookie(sess) : Object.entries(parseCookies(req.headers.cookie)).filter(([k]) => k !== COOKIE && k !== VCOOKIE).map(([k, v]) => `${k}=${v}`).join("; ");
    if (ck) h.cookie = ck; else delete h.cookie;
    h.host = `127.0.0.1:${conf().port}`;
    return h;
  }
  // The storage shim (+ in-memory IndexedDB, loaded only when needed), injected first into SillyTavern's HTML.
  const asset = (f) => { try { return fs.readFileSync(new URL("./" + f, import.meta.url)); } catch { return Buffer.from(`console.error("LMStudio-Web helper: ${f} is missing")`); } };
  // The storage shim + diagnostics and the lazy in-memory IndexedDB are inlined as the first scripts of SillyTavern's
  // page (1.3.2): nothing extra to load, so they run even when every other request fails or a cookie is missing.
  const inlineJs = (f) => { let t; try { t = fs.readFileSync(new URL("./" + f, import.meta.url), "utf8"); } catch { t = `console.error("LMStudio-Web helper: ${f} is missing")`; } return t.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--"); };
  const SHIM_JS = inlineJs("sillytavern-shim.browser.js"), IDB_JS = inlineJs("sillytavern-idb.browser.js"), VAULT_JS = inlineJs("sillytavern-vault.browser.js"), GPU_JS = inlineJs("sillytavern-gpu.browser.js");
  const SHIM_V = crypto.createHash("sha256").update(SHIM_JS).update(IDB_JS).digest("hex").slice(0, 10);
  const NS = "lmw-nostorage", NS_COOKIE = "lmw_ns";
  const forced = (req, a) => !!(conf().forceNoStorage || a?.sess?.force || parseCookies(req.headers.cookie)[NS_COOKIE] === "1");
  const nsCookie = (req, on) => `${NS_COOKIE}=${on ? "1" : ""}; Path=/; Max-Age=${on ? 30 * 86400 : 0}; HttpOnly; SameSite=Lax${secure(req) ? "; Secure" : ""}`;
  const DIAG_DIR = path.join(configDir, "sillytavern-diag");
  const diag = { count: 0, last: "" };
  try { diag.count = fs.readdirSync(DIAG_DIR).filter((f) => f.endsWith(".json")).length; } catch {}
  function saveDiag(req, res, a) {
    let size = 0; const chunks = [];
    req.on("data", (d) => { size += d.length; if (size <= 256 * 1024) chunks.push(d); });
    req.on("end", () => {
      const out = (code, j) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(j)); };
      if (size > 256 * 1024) return out(413, { error: "too big" });
      let j; try { j = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return out(400, { error: "not JSON" }); }
      if (Date.now() - (diag.at || 0) < 3000) return out(429, { error: "wait a few seconds" });
      diag.at = Date.now();
      try {
        fs.mkdirSync(DIAG_DIR, { recursive: true });
        const file = new Date().toISOString().replace(/[:.]/g, "-") + "-" + rand(3).replace(/[^A-Za-z0-9]/g, "x") + ".json";
        fs.writeFileSync(path.join(DIAG_DIR, file), JSON.stringify({ received: new Date().toISOString(), via: a.via, forced: forced(req, a), report: j }, null, 2));
        const all = fs.readdirSync(DIAG_DIR).filter((f) => f.endsWith(".json")).sort();
        for (const f of all.slice(0, Math.max(0, all.length - 50))) fs.rmSync(path.join(DIAG_DIR, f), { force: true });
        diag.count = Math.min(all.length, 50); diag.last = file;
        const ua = String(j.ua || "").replace(/\s+/g, " ").slice(0, 160);
        logLine("helper", `SillyTavern diagnostics from a browser saved: ${path.join(DIAG_DIR, file)} (${ua}; replaced: ${(j.shimmed || []).join(", ") || "nothing"})`);
        out(200, { ok: true, file });
      } catch (e) { out(500, { error: e.message }); }
    });
  }
  const isDocument = (req) => { const d = req.headers["sec-fetch-dest"]; return d ? d === "document" || d === "iframe" || d === "frame" : /text\/html/.test(req.headers.accept || ""); };
  function addNonce(csp, n) {
    const parts = String(csp).split(";").map((s) => s.trim()).filter(Boolean);
    const at = (name) => parts.findIndex((p) => p.split(/\s+/)[0].toLowerCase() === name);
    const add = (i) => { parts[i] = parts[i].replace(/\s'none'/, "") + ` 'nonce-${n}'`; };
    const idx = ["script-src-elem", "script-src"].map(at).filter((i) => i >= 0);
    if (idx.length) idx.forEach(add); else if (at("default-src") >= 0) add(at("default-src"));
    return parts.join("; ");
  }
  function injectShim(html, a, nonce, req) {
    const store = a.sess || (a.via === "cookie" ? cookieStore(a.cookie, false) : null);
    const c = { v: SHIM_V, sid: a.sid || "", auth: a.via, force: forced(req, a), persist: true, ls: Object.fromEntries(lsData) };
    const json = JSON.stringify(c).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    const na = nonce ? ` nonce="${nonce}"` : "";
    const tag = `<script${na}>window.__LMW_ST=${json};</script><script${na}>${IDB_JS}</script><script${na}>${SHIM_JS}</script>${stVault?.hasKeys() ? `<script${na}>${VAULT_JS}</script>` : ""}${gpu ? `<script${na}>${GPU_JS}</script>` : ""}`;
    // SillyTavern has <base href="/">. With the session in the page URL, "#tab" links would then resolve to a different
    // URL than the page, and jQuery UI tabs would fetch "/" as remote tab content (re-running jQuery, breaking startup).
    // A base equal to the page URL keeps "#…" links local; path-relative URLs ("script.js", "api/…") resolve as before.
    if (a.sid) {
      const u = new URL(stripQP(req.url), "http://x");
      if (u.pathname === "/") { u.searchParams.set(QP, a.sid); html = html.replace(/<base\s+href=(["'])\/\1/i, `<base href="${(u.pathname + u.search).replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`); }
    }
    const m = /<head(\s[^>]*)?>/i.exec(html);
    return m ? html.slice(0, m.index + m[0].length) + tag + html.slice(m.index + m[0].length) : tag + html;
  }
  function saveLs(req, res, a) {
    let size = 0; const chunks = [];
    req.on("data", (d) => { size += d.length; if (size <= LS_MAX) chunks.push(d); });
    req.on("end", () => {
      const done = (code) => { res.writeHead(code, { "Cache-Control": "no-store" }); res.end(); };
      if (size > LS_MAX) return done(413);
      let j; try { j = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return done(400); }
      if (!j || typeof j !== "object" || Array.isArray(j)) return done(400);
      if (!lsApply(j)) return done(413);
      done(204);
    });
  }
  function handle(req, res) {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/__lmw/ping") {
      const cors = corsHeaders(req) || {};
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors });
      return res.end(JSON.stringify({ ok: true, gateway: "lmstudio-web", st: S.state, cookieless: true }));
    }
    if (url.pathname === "/__lmw/login") {
      const t = url.searchParams.get("t") || "";
      const exp = links.get(t);
      links.delete(t);
      if (!exp || exp < Date.now()) return page(res, 401, "Sign-in link expired", "<p>This link was already used or is older than 5 minutes. Open SillyTavern again from LMStudio-Web.</p>");
      // Set the cookie, then check on the next request whether the browser kept it.
      res.writeHead(302, { Location: `/__lmw/check?c=${newCheck()}${url.searchParams.get(NS) === "1" ? `&${NS}=1` : ""}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Set-Cookie": setCookie(req) });
      return res.end();
    }
    if (url.pathname === "/__lmw/check") {
      const c = url.searchParams.get("c") || "";
      const exp = checks.get(c);
      checks.delete(c);
      if (!exp || exp < Date.now()) return page(res, 401, "Sign-in link expired", "<p>This sign-in step was already used or took too long. Open SillyTavern again from LMStudio-Web.</p>");
      const ns = url.searchParams.get(NS) === "1"; // ?lmw-nostorage=1 on the sign-in link: always use the full shim
      if (validCookie(req)) { res.writeHead(302, { Location: "/", "Cache-Control": "no-store", ...(ns ? { "Set-Cookie": nsCookie(req, true) } : {}) }); return res.end(); }
      // No cookies in this browser: sign in with a cookieless session instead.
      const id = newSession();
      if (ns) { sessions.get(hid(id)).force = true; saveSessions(); }
      logLine("helper", "A browser that keeps no cookies signed in to SillyTavern (cookieless gateway session).");
      res.writeHead(302, { Location: `/?${QP}=${id}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
      return res.end();
    }
    if (url.pathname === "/__lmw/logout") {
      const sid = req.headers["x-lmw-session"] || url.searchParams.get(QP) || (() => { try { return new URL(req.headers.referer).searchParams.get(QP); } catch { return ""; } })();
      if (SID_RE.test(sid || "") && sessions.delete(hid(sid))) saveSessions();
      res.writeHead(302, { Location: "/__lmw/signed-out", "Referrer-Policy": "no-referrer", "Set-Cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax` });
      return res.end();
    }
    if (url.pathname === "/__lmw/signed-out") return page(res, 200, "Signed out", "<p>Open SillyTavern from LMStudio-Web to sign in again.</p>");
    const a = authed(req, url);
    if (a === "ratelimited") return page(res, 429, "Too many attempts", "<p>Try again in a minute.</p>");
    if (!a) {
      if (S.proc && staticPublic(req, url)) return forward(req, res, url, null);
      return page(res, 401, "SillyTavern (LMStudio-Web)", "<p>Open SillyTavern from <b>LMStudio-Web → SillyTavern → Open SillyTavern</b> to sign in automatically, or sign in with the gateway username and password shown in its settings.</p>", { "WWW-Authenticate": 'Basic realm="SillyTavern (LMStudio-Web)", charset="UTF-8"' });
    }
    if (url.pathname === "/__lmw/ls" && req.method === "POST") return saveLs(req, res, a);
    if (url.pathname === "/__lmw/diag" && req.method === "POST") return saveDiag(req, res, a);
    if (url.pathname.startsWith("/__lmw/vault")) return vaultPage(req, res, url, a);
    if (url.pathname === "/__lmw/gpu/activity") return sendJ(res, 200, { activity: gpu ? gpu.current() : null });
    // ?lmw-nostorage=1 / =0 on a page ("Try no-storage mode"): remember it for this session or browser, then drop it from
    // the URL (SillyTavern's <base> must match the page URL).
    if (url.searchParams.has(NS) && req.method === "GET" && isDocument(req)) {
      const on = url.searchParams.get(NS) === "1";
      const h = { "Cache-Control": "no-store", "Referrer-Policy": "same-origin" };
      if (a.sess) { a.sess.force = on; saveSessions(); } else h["Set-Cookie"] = nsCookie(req, on);
      const u = new URL(req.url, "http://x"); u.searchParams.delete(NS);
      if (a.sid) u.searchParams.set(QP, a.sid);
      h.Location = u.pathname + u.search;
      res.writeHead(302, h);
      return res.end();
    }
    // A page opened without the session in its URL (e.g. location.href = "/"): put it back before the HTML loads, so
    // the browser's preload scanner already sends the session in the Referer of the page's styles and images.
    if (a.via === "referer" && req.method === "GET" && isDocument(req)) {
      const u = stripQP(req.url);
      res.writeHead(302, { Location: u + (u.includes("?") ? "&" : "?") + `${QP}=${a.sid}`, "Cache-Control": "no-store", "Referrer-Policy": "same-origin" });
      return res.end();
    }
    // Basic auth in a browser: check once whether cookies stick (a browser without cookies gets a session instead).
    if (a.via === "basic" && req.method === "GET" && url.pathname === "/" && isDocument(req)) {
      res.writeHead(302, { Location: `/__lmw/check?c=${newCheck()}`, "Cache-Control": "no-store", "Set-Cookie": setCookie(req) });
      return res.end();
    }
    if (!S.proc || !["running", "starting"].includes(S.state)) return page(res, 503, "SillyTavern isn't running", `<p>State: <b>${S.state}</b>. Start it from LMStudio-Web → SillyTavern, then reload this page.</p>`, { "Retry-After": "5" });
    if (gpu && req.method === "POST" && gpuIntercept(req, res, url, a)) return;
    if (stVault?.hasKeys() && vaultIntercept(req, res, url, a)) return;
    forward(req, res, url, a);
  }

  // ---- GPU sharing (1.5.0) ----
  // Verified against SillyTavern 1.19.1: image generation POSTs /api/sd/comfy/generate (ST's server then calls ComfyUI's /prompt itself);
  // its other /api/sd/comfy/* calls only list things, and ST makes them at startup, so they never start ComfyUI (they count as activity).
  // Text goes to /api/backends/chat-completions/generate or /api/backends/text-completions/generate (a /status check at startup never reloads).
  const ST_IMG = "/api/sd/comfy/generate", ST_TXT = new Set(["/api/backends/chat-completions/generate", "/api/backends/text-completions/generate"]);
  function gpuIntercept(req, res, url, a) {
    const p = url.pathname;
    if (/^\/api\/sd\/comfy\//.test(p) && p !== ST_IMG) { gpu.noteActivity("st"); return false; }
    if (p !== ST_IMG && !ST_TXT.has(p)) return false;
    const image = p === ST_IMG;
    (async () => {
      let body;
      try { body = await readBody(req, 200 * 1024 * 1024); } catch (e) { return sendJ(res, e.status || 400, { error: "Request body could not be read." }); }
      let end = null;
      if (!image && gpuLm) { end = gpuLm.lmBegin(); res.on("close", end); }
      try {
        if (image) {
          const r = await gpu.beforeImage("st");
          if (r && r.ok === false) { logLine("helper", "Image request held and failed: " + r.error); return sendJ(res, r.timeout ? 504 : 503, { error: r.error }, { "X-LMW-GPU": "failed" }); }
        } else {
          let model = ""; try { model = String(JSON.parse(body.toString("utf8")).model || ""); } catch {}
          await gpu.beforeLm({ model, kind: "chat", src: "st" });
        }
      } catch (e) { logLine("helper", "GPU step failed: " + e.message); }
      if (res.destroyed || res.writableEnded) return;
      forward(req, res, url, a, body);
    })();
    return true;
  }

  // ---- protected images (1.4.0, st-vault.js) ----
  // The vault session of this browser: an HttpOnly cookie, or for cookieless gateway sessions a memory-only map entry.
  const vsByGw = new Map(); // hid(gateway session id) → vault session secret
  function vaultSecret(req, a) {
    if (a?.sid) return vsByGw.get(hid(a.sid)) || "";
    const v = parseCookies(req.headers.cookie)[VCOOKIE] || "";
    return /^[A-Za-z0-9_-]{20,64}$/.test(v) ? v : "";
  }
  const vCookie = (req, v) => `${VCOOKIE}=${v || ""}; Path=/; HttpOnly; SameSite=Strict${v ? "" : "; Max-Age=0"}${secure(req) ? "; Secure" : ""}`;
  const sendJ = (res, code, j, extra = {}) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra }); res.end(JSON.stringify(j)); };
  function readBody(req, max) {
    return new Promise((resolve, reject) => {
      const chunks = []; let n = 0;
      req.on("data", (d) => { n += d.length; if (n > max) { reject(Object.assign(new Error("too big"), { status: 413 })); req.destroy(); } else chunks.push(d); });
      req.on("end", () => resolve(Buffer.concat(chunks))); req.on("error", reject);
    });
  }
  const safeBack = (b) => (typeof b === "string" && /^\/(?![\/\\])/.test(b) && !b.startsWith("/__lmw/") ? b : "/");
  async function vaultPage(req, res, url, a) {
    if (!stVault) return sendJ(res, 404, { error: "not available" });
    const p = url.pathname, secret = vaultSecret(req, a);
    try {
      if (p === "/__lmw/vault/status") {
        const unlocked = stVault.hasKeys() && (!stVault.needsSession() || stVault.session(secret));
        if (secret && !unlocked && a?.sid) vsByGw.delete(hid(a.sid));
        return sendJ(res, 200, { protect: stVault.hasKeys() && stVault.needsSession(), keys: stVault.hasKeys(), unlocked: !!unlocked, enabled: stVault.enabled(), retryAfter: stVault.retryAfter() });
      }
      if (p === "/__lmw/vault/unlock" && req.method === "POST") {
        let b; try { b = JSON.parse((await readBody(req, 16384)).toString("utf8")); } catch { return sendJ(res, 400, { error: "Bad request" }); }
        try {
          const r = await stVault.unlock({ password: b.password ? String(b.password) : "", recoveryKey: b.recoveryKey ? String(b.recoveryKey) : "", idleMinutes: b.idleMinutes });
          if (secret) stVault.lock(secret);
          const extra = {};
          if (a?.sid) { vsByGw.set(hid(a.sid), r.session); while (vsByGw.size > 300) vsByGw.delete(vsByGw.keys().next().value); }
          else extra["Set-Cookie"] = vCookie(req, r.session);
          logLine("helper", "A browser unlocked SillyTavern's protected images through the gateway.");
          return sendJ(res, 200, { ok: true, idleMinutes: r.idleMinutes }, extra);
        } catch (e) { return sendJ(res, e.status || 500, { error: e.message, wrong: !!e.wrong, retryAfter: e.retryAfter || 0 }); }
      }
      if (p === "/__lmw/vault/lock" && req.method === "POST") {
        if (secret) stVault.lock(secret);
        if (a?.sid) vsByGw.delete(hid(a.sid));
        return sendJ(res, 200, { ok: true }, a?.sid ? {} : { "Set-Cookie": vCookie(req, "") });
      }
      if (p === "/__lmw/vault" && req.method === "GET") {
        const back = safeBack(url.searchParams.get("back"));
        const sid = a?.sid || "";
        const esc = (x) => String(x).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
        const body = !stVault.hasKeys() ? `<p>Image protection isn't set up. Turn it on in LMStudio-Web → ComfyUI → ⚙ → Privacy.</p><p><a style="color:#9ab4ff" href="${esc(back)}">Back to SillyTavern</a></p>`
          : `<p style="color:#b9bcc8">SillyTavern's images are encrypted on the PC. Enter your vault password (the same one as ComfyUI's Privacy) to see them in <b>this browser</b> only.</p>
<form id="f" autocomplete="off"><input id="pw" type="password" placeholder="Vault password" autocomplete="current-password" style="width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #3a3d48;background:#0f1013;color:#ececf1;font-size:16px">
<details style="margin:8px 0;color:#b9bcc8"><summary>Use the recovery key instead</summary><input id="rk" placeholder="XXXX-XXXX-…" style="width:100%;box-sizing:border-box;margin-top:6px;padding:10px;border-radius:8px;border:1px solid #3a3d48;background:#0f1013;color:#ececf1"></details>
<label style="display:block;margin:10px 0;color:#b9bcc8">Lock again after <select id="idle" style="background:#0f1013;color:#ececf1;border:1px solid #3a3d48;border-radius:6px;padding:4px"><option value="15">15 minutes idle</option><option value="60">1 hour idle</option><option value="480">8 hours idle</option><option value="0">helper restart</option></select></label>
<button id="go" style="padding:10px 16px;border-radius:8px;border:0;background:#5b7cfa;color:#fff;font-size:15px;cursor:pointer">Unlock</button> <a style="color:#9ab4ff;margin-left:10px" href="${esc(back)}">Cancel</a>
<p id="msg" role="alert" style="color:#ff8a8a;min-height:1.2em"></p></form>
<script>(function(){var sid=${JSON.stringify(sid)},back=${JSON.stringify(back)};var H={"Content-Type":"application/json"};if(sid)H["X-LMW-Session"]=sid;
var w=function(u){return sid?u+(u.indexOf("?")<0?"?":"&")+"__lmw_s="+encodeURIComponent(sid):u};
document.getElementById("f").addEventListener("submit",function(e){e.preventDefault();var m=document.getElementById("msg"),b=document.getElementById("go");b.disabled=true;m.textContent="Unlocking…";m.style.color="#b9bcc8";
fetch(w("/__lmw/vault/unlock"),{method:"POST",headers:H,credentials:"same-origin",body:JSON.stringify({password:document.getElementById("pw").value,recoveryKey:document.getElementById("rk").value,idleMinutes:Number(document.getElementById("idle").value)})}).then(function(r){return r.json().then(function(j){return[r.status,j]})}).then(function(x){
if(x[0]===200){m.textContent="Unlocked";location.replace(w(back));return}
m.style.color="#ff8a8a";m.textContent=x[1].retryAfter?("Too many wrong tries. Wait "+x[1].retryAfter+" s."):(x[1].wrong?"Wrong password.":(x[1].error||"Couldn't unlock"));b.disabled=false;document.getElementById("pw").value=""}).catch(function(){m.textContent="Couldn't reach the PC";b.disabled=false})});})();</script>`;
        return page(res, 200, "🔒 Unlock images", body, { "Referrer-Policy": "same-origin" });
      }
      return sendJ(res, 404, { error: "Not found" });
    } catch (e) { return sendJ(res, 500, { error: e.message }); }
  }
  const IMG_PATH = /^\/(user\/images|backgrounds|User%20Avatars)\/./;
  // Fetch from SillyTavern without streaming (images only). → { status, headers, body }
  function fetchSt(req, pathQ, a) {
    return new Promise((resolve, reject) => {
      const headers = fwdHeaders(req, a?.sess || null);
      headers["accept-encoding"] = "identity"; delete headers["if-none-match"]; delete headers["if-modified-since"]; delete headers.range; delete headers["content-length"];
      const up = http.request({ host: "127.0.0.1", port: conf().port, method: "GET", path: pathQ, headers, timeout: 30000 }, (ur) => {
        const chunks = []; let n = 0;
        ur.on("data", (d) => { n += d.length; if (n > 80 * 1024 * 1024) { up.destroy(); reject(new Error("too big")); } else chunks.push(d); });
        ur.on("end", () => resolve({ status: ur.statusCode || 502, headers: ur.headers, body: Buffer.concat(chunks) }));
        ur.on("error", reject);
      });
      up.on("error", reject); up.on("timeout", () => up.destroy(new Error("timeout"))); up.end();
    });
  }
  const NOSTORE = { "Cache-Control": "private, no-store", "Pragma": "no-cache", "X-Content-Type-Options": "nosniff" };
  async function serveProtected(req, res, a, r) {
    const id = V.placeholderId(r.body);
    if (!id) return false;
    try {
      const it = await stVault.open(id, vaultSecret(req, a));
      res.writeHead(200, { ...NOSTORE, "Content-Type": it.mime, "Content-Length": it.body.length, "X-LMW-Vault": "open" });
      res.end(req.method === "HEAD" ? undefined : it.body);
    } catch (e) {
      res.writeHead(200, { ...NOSTORE, "Content-Type": "image/png", "Content-Length": r.body.length, "X-LMW-Vault": e.status === 404 || e.missing ? "missing" : "locked" });
      res.end(req.method === "HEAD" ? undefined : r.body);
    }
    return true;
  }
  function vaultIntercept(req, res, url, a) {
    const pq = url.searchParams.has(QP) ? stripQP(req.url) : req.url;
    let p; try { p = decodeURI(url.pathname); } catch { p = url.pathname; }
    void p;
    if ((req.method === "GET" || req.method === "HEAD") && IMG_PATH.test(url.pathname)) {
      (async () => {
        let r; try { r = await fetchSt(req, pq, a); } catch { return page(res, 502, "SillyTavern didn't answer", "<p>Reload in a few seconds.</p>"); }
        if (r.status === 200 && await serveProtected(req, res, a, r)) return;
        const h = { ...r.headers }; delete h.connection; delete h["keep-alive"]; delete h["transfer-encoding"];
        if (a?.sess && h["set-cookie"]) { jarStore(a.sess, h["set-cookie"]); delete h["set-cookie"]; }
        h["content-length"] = String(r.body.length);
        res.writeHead(r.status, h); res.end(req.method === "HEAD" ? undefined : r.body);
      })().catch(() => { try { res.destroy(); } catch {} });
      return true;
    }
    // Thumbnails of backgrounds / persona avatars: when this browser is unlocked and the original is protected, send the
    // original (SillyTavern made the cached thumbnail from the placeholder, i.e. the lock picture).
    if (req.method === "GET" && url.pathname === "/thumbnail" && ["bg", "persona"].includes(url.searchParams.get("type")) && url.searchParams.get("file")) {
      const secret = vaultSecret(req, a);
      if (!stVault.needsSession() || stVault.session(secret)) {
        (async () => {
          const f = url.searchParams.get("file");
          const orig = (url.searchParams.get("type") === "bg" ? "/backgrounds/" : "/User%20Avatars/") + encodeURIComponent(f);
          let r = null; try { r = await fetchSt(req, orig, a); } catch {}
          if (r && r.status === 200 && await serveProtected(req, res, a, r)) return;
          forward(req, res, url, a);
        })().catch(() => { try { res.destroy(); } catch {} });
        return true;
      }
      return false;
    }
    // New images saved through SillyTavern's /api/images/upload: seal, and hand SillyTavern the placeholder instead.
    if (req.method === "POST" && url.pathname === "/api/images/upload" && stVault.enabled()) {
      (async () => {
        let body;
        try { body = await readBody(req, 200 * 1024 * 1024); } catch (e) { return sendJ(res, e.status || 400, { error: "Upload too big" }); }
        let out;
        try { out = await stVault.sealUpload(body); } catch (e) { body.fill(0); return sendJ(res, 500, { error: "Couldn't protect the image: " + (e.message || e) }); }
        if (out !== body) body.fill(0);
        forward(req, res, url, a, out);
      })().catch(() => { try { res.destroy(); } catch {} });
      return true;
    }
    return false;
  }
  function forward(req, res, url, a, body = null) {
    const sess = a?.sess || null;
    const headers = fwdHeaders(req, sess);
    if (body) { headers["content-length"] = String(body.length); delete headers["transfer-encoding"]; }
    const doc = !!a && req.method === "GET" && isDocument(req);
    if (doc) { headers["accept-encoding"] = "identity"; delete headers["if-none-match"]; delete headers["if-modified-since"]; }
    const up = http.request({ host: "127.0.0.1", port: conf().port, method: req.method, path: url.searchParams.has(QP) ? stripQP(req.url) : req.url, headers, timeout: 0 }, (ur) => {
      const h = { ...ur.headers };
      delete h.connection; delete h["keep-alive"]; delete h["transfer-encoding"];
      if (h.location) {
        h.location = String(h.location).replace(/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+/i, "");
        if (sess && a.sid && /^\/(?!\/)/.test(h.location) && !h.location.includes(QP + "=")) h.location += (h.location.includes("?") ? "&" : "?") + `${QP}=${a.sid}`;
      }
      if (sess && h["set-cookie"]) { jarStore(sess, h["set-cookie"]); delete h["set-cookie"]; }
      if (/^text\/event-stream/.test(h["content-type"] || "")) h["x-accel-buffering"] = "no";
      if (doc && /^text\/html/i.test(h["content-type"] || "") && (ur.statusCode || 200) === 200) {
        const chunks = [];
        ur.on("data", (d) => chunks.push(d));
        ur.on("error", () => res.destroy());
        ur.on("end", () => {
          let body = Buffer.concat(chunks);
          const enc = String(h["content-encoding"] || "").toLowerCase();
          try { if (enc === "gzip") body = zlib.gunzipSync(body); else if (enc === "br") body = zlib.brotliDecompressSync(body); else if (enc === "deflate") body = zlib.inflateSync(body); } catch {}
          let nonce = "";
          for (const k of ["content-security-policy", "content-security-policy-report-only"]) if (h[k]) { nonce ||= rand(16); h[k] = addNonce(h[k], nonce); }
          const out = Buffer.from(injectShim(body.toString("utf8"), a, nonce, req), "utf8");
          delete h["content-encoding"]; delete h.etag; delete h["last-modified"];
          h["content-length"] = String(out.length);
          h["cache-control"] = "no-store";
          // Cookieless pages: same-origin requests must keep the page URL (with the session) in their Referer.
          if (sess) h["referrer-policy"] = "same-origin";
          res.writeHead(200, h);
          res.end(out);
        });
        return;
      }
      res.writeHead(ur.statusCode || 502, h);
      ur.pipe(res);
    });
    up.on("error", (e) => { if (!res.headersSent) page(res, 502, "SillyTavern didn't answer", `<p>${e.code || e.message}. It may still be starting; reload in a few seconds.</p>`); else res.end(); });
    res.on("close", () => { if (!res.writableFinished) up.destroy(); });
    if (body) up.end(body); else req.pipe(up);
  }
  function upgrade(req, socket, head) {
    const url = new URL(req.url, "http://x");
    const a = authed(req, url);
    if (!a || a === "ratelimited" || !S.proc) { socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); return; }
    const up = net.connect({ host: "127.0.0.1", port: conf().port });
    up.once("connect", () => {
      const h = fwdHeaders(req, a.sess || null);
      const lines = [`${req.method} ${url.searchParams.has(QP) ? stripQP(req.url) : req.url} HTTP/1.1`, ...Object.entries(h).map(([k, v]) => `${k}: ${v}`), "Connection: Upgrade", `Upgrade: ${req.headers.upgrade}`];
      up.write(lines.join("\r\n") + "\r\n\r\n"); if (head?.length) up.write(head);
      up.pipe(socket); socket.pipe(up);
    });
    const close = () => { socket.destroy(); up.destroy(); };
    up.on("error", close); socket.on("error", close); up.on("close", close); socket.on("close", close);
  }
  const gw = { server: null, listening: false, error: "" };
  gw.start = () => {
    const c = conf();
    const srv = http.createServer(handle);
    srv.on("upgrade", upgrade);
    srv.keepAliveTimeout = 65_000; srv.headersTimeout = 70_000; srv.requestTimeout = 0;
    srv.on("error", (e) => { gw.listening = false; gw.error = `Gateway couldn't listen on 127.0.0.1:${c.gatewayPort} (${e.code || e.message}).`; logLine("helper", gw.error); });
    srv.listen(c.gatewayPort, "127.0.0.1", () => { gw.listening = true; gw.error = ""; });
    gw.server = srv;
  };
  gw.restart = () => { try { gw.server?.close(); } catch {} gw.listening = false; gw.start(); };
  gw.start();

  async function boot(force) {
    if ((force || conf().autostart) && installed()) { logLine("helper", "Autostart is on: starting SillyTavern"); startNow().catch((e) => logLine("helper", e.message)); }
  }
  async function shutdown() { try { gw.server?.close(); } catch {} if (saveT) writeSessions(); if (lsT) writeLs(); await stopNow(); }

  const preset = async () => { await preconfigure(true); return status(); };
  return { status, logs, install, update, start, stop: stopNow, restart, setConfig, credentials, link, preset, boot, shutdown, conf, dir, setVault: (v) => { stVault = v; }, setGpu: (g, lmx) => { gpu = g; gpuLm = lmx || null; } };
}
