// The real SillyTavern (https://github.com/SillyTavern/SillyTavern, release branch), managed by the helper (1.3.0+).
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
import { spawn, spawnSync } from "node:child_process";

export const ST_REPO = "https://github.com/SillyTavern/SillyTavern.git";
export const ST_ZIP = "https://github.com/SillyTavern/SillyTavern/archive/refs/heads/release.zip";
const COOKIE = "lmw_st";
const rand = (n = 18) => crypto.randomBytes(n).toString("base64url");
const isWin = process.platform === "win32";
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");

export function stDefaults() {
  return { port: 8000, gatewayPort: 8766, publicPort: 8443, autostart: false, username: "st-" + rand(4).toLowerCase().replace(/[^a-z0-9]/g, "x"), password: rand(18), secret: rand(32), preconfigured: false, dir: "" };
}

export function makeSillyTavern({ cfg, save, configDir, corsHeaders, log = console }) {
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
    fn().catch((e) => { S.lastError = e.message || String(e); logLine("setup", "ERROR: " + S.lastError); if (["installing", "updating"].includes(S.state)) S.state = installed() ? "stopped" : "not_installed"; })
      .finally(() => { S.job = null; });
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
    if (b.rotateCredentials) { c.username = stDefaults().username; c.password = rand(18); c.secret = rand(32); logLine("helper", "Gateway sign-in rotated: old links, cookies and passwords no longer work."); }
    if (c.port === c.gatewayPort) throw Object.assign(new Error("SillyTavern's port and the gateway port must differ"), { status: 400 });
    save();
    if (c.gatewayPort !== wasGw) gw.restart();
    if (c.port !== wasPort && S.proc) restart();
    return status();
  }
  const credentials = () => { const c = conf(); return { username: c.username, password: c.password }; };

  // ---- gateway ----
  const links = new Map(); // one-time sign-in tokens
  function link() {
    for (const [k, v] of links) if (v < Date.now()) links.delete(k);
    const t = rand(24);
    links.set(t, Date.now() + 5 * 60_000);
    return { path: `/__lmw/login?t=${t}`, gatewayPort: conf().gatewayPort, publicPort: conf().publicPort, expiresIn: 300 };
  }
  const sign = (exp) => crypto.createHmac("sha256", conf().secret).update("st:" + exp).digest("base64url");
  const cookieValue = () => { const exp = Date.now() + 30 * 86400_000; return `${exp}.${sign(exp)}`; };
  const parseCookies = (h) => Object.fromEntries(String(h || "").split(/;\s*/).filter(Boolean).map((p) => { const i = p.indexOf("="); return i < 0 ? [p, ""] : [p.slice(0, i), p.slice(i + 1)]; }));
  const fails = new Map();
  function authed(req) {
    const ip = req.socket.remoteAddress + "|" + (req.headers["x-forwarded-for"] || "");
    const f = fails.get(ip);
    if (f && f.n >= 20 && Date.now() - f.t < 60_000) return "ratelimited";
    const v = parseCookies(req.headers.cookie)[COOKIE];
    if (v) { const [exp, sig] = v.split("."); const a = Buffer.from(String(sig || "")), b = Buffer.from(sign(exp)); if (Number(exp) > Date.now() && a.length === b.length && crypto.timingSafeEqual(a, b)) return true; }
    const h = req.headers.authorization || "";
    if (h.startsWith("Basic ")) {
      const [u, ...rest] = Buffer.from(h.slice(6), "base64").toString("utf8").split(":");
      const c = conf();
      const ok = (x, y) => { const a = Buffer.from(String(x)), b = Buffer.from(String(y)); return a.length === b.length && crypto.timingSafeEqual(a, b); };
      if (ok(u, c.username) & ok(rest.join(":"), c.password)) return true;
      const cur = f && Date.now() - f.t < 60_000 ? f : { n: 0, t: Date.now() }; cur.n++; fails.set(ip, cur);
    }
    return false;
  }
  const secure = (req) => String(req.headers["x-forwarded-proto"] || "").includes("https") || /\.ts\.net(:\d+)?$/i.test(req.headers.host || "");
  const page = (res, code, title, body, extra = {}) => {
    res.writeHead(code, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", ...extra });
    res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:system-ui,sans-serif;background:#0f1013;color:#ececf1;display:grid;place-items:center;min-height:90vh;margin:0"><div style="max-width:460px;padding:24px;border:1px solid #2a2d37;border-radius:14px;background:#16171c"><h2 style="margin-top:0">${title}</h2>${body}</div></body>`);
  };
  const STRIP = new Set(["authorization", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port", "x-real-ip", "forwarded", "cf-connecting-ip", "true-client-ip", "connection", "keep-alive", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);
  function fwdHeaders(req) {
    const h = {};
    for (const [k, v] of Object.entries(req.headers)) { const lk = k.toLowerCase(); if (STRIP.has(lk) || lk.startsWith("tailscale-")) continue; h[k] = v; }
    const ck = Object.entries(parseCookies(req.headers.cookie)).filter(([k]) => k !== COOKIE).map(([k, v]) => `${k}=${v}`).join("; ");
    if (ck) h.cookie = ck; else delete h.cookie;
    h.host = `127.0.0.1:${conf().port}`;
    return h;
  }
  function handle(req, res) {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/__lmw/ping") {
      const cors = corsHeaders(req) || {};
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors });
      return res.end(JSON.stringify({ ok: true, gateway: "lmstudio-web", st: S.state }));
    }
    if (url.pathname === "/__lmw/login") {
      const t = url.searchParams.get("t") || "";
      const exp = links.get(t);
      links.delete(t);
      if (!exp || exp < Date.now()) return page(res, 401, "Sign-in link expired", "<p>This link was already used or is older than 5 minutes. Open SillyTavern again from LMStudio-Web.</p>");
      res.writeHead(302, { Location: "/", "Cache-Control": "no-store", "Set-Cookie": `${COOKIE}=${cookieValue()}; Path=/; Max-Age=${30 * 86400}; HttpOnly; SameSite=Lax${secure(req) ? "; Secure" : ""}` });
      return res.end();
    }
    if (url.pathname === "/__lmw/logout") { res.writeHead(302, { Location: "/__lmw/signed-out", "Set-Cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax` }); return res.end(); }
    if (url.pathname === "/__lmw/signed-out") return page(res, 200, "Signed out", "<p>Open SillyTavern from LMStudio-Web to sign in again.</p>");
    const a = authed(req);
    if (a === "ratelimited") return page(res, 429, "Too many attempts", "<p>Try again in a minute.</p>");
    if (!a) return page(res, 401, "SillyTavern (LMStudio-Web)", "<p>Open SillyTavern from <b>LMStudio-Web → SillyTavern → Open SillyTavern</b> to sign in automatically, or sign in with the gateway username and password shown in its settings.</p>", { "WWW-Authenticate": 'Basic realm="SillyTavern (LMStudio-Web)", charset="UTF-8"' });
    if (!S.proc || !["running", "starting"].includes(S.state)) return page(res, 503, "SillyTavern isn't running", `<p>State: <b>${S.state}</b>. Start it from LMStudio-Web → SillyTavern, then reload this page.</p>`, { "Retry-After": "5" });
    const up = http.request({ host: "127.0.0.1", port: conf().port, method: req.method, path: req.url, headers: fwdHeaders(req), timeout: 0 }, (ur) => {
      const h = { ...ur.headers };
      delete h.connection; delete h["keep-alive"]; delete h["transfer-encoding"];
      if (h.location) h.location = String(h.location).replace(/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+/i, "");
      if (/^text\/event-stream/.test(h["content-type"] || "")) h["x-accel-buffering"] = "no";
      res.writeHead(ur.statusCode || 502, h);
      ur.pipe(res);
    });
    up.on("error", (e) => { if (!res.headersSent) page(res, 502, "SillyTavern didn't answer", `<p>${e.code || e.message}. It may still be starting; reload in a few seconds.</p>`); else res.end(); });
    res.on("close", () => { if (!res.writableFinished) up.destroy(); });
    req.pipe(up);
  }
  function upgrade(req, socket, head) {
    if (!authed(req) || !S.proc) { socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); return; }
    const up = net.connect({ host: "127.0.0.1", port: conf().port });
    up.once("connect", () => {
      const h = fwdHeaders(req);
      const lines = [`${req.method} ${req.url} HTTP/1.1`, ...Object.entries(h).map(([k, v]) => `${k}: ${v}`), "Connection: Upgrade", `Upgrade: ${req.headers.upgrade}`];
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
  async function shutdown() { try { gw.server?.close(); } catch {} await stopNow(); }

  const preset = async () => { await preconfigure(true); return status(); };
  return { status, logs, install, update, start, stop: stopNow, restart, setConfig, credentials, link, preset, boot, shutdown, conf };
}
