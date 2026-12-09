// Tailscale check + self-heal for the rig helper (runs on the PC when the helper starts, then every few minutes).
// Checks: the tailscale CLI exists → the backend is Running and signed in → Funnel publishes 443 → helper (8765) and
// 8443 → SillyTavern gateway (8766). If something is off and auto-fix is on, it tries to fix it (start the service,
// `tailscale up` with no flags, add only the missing Funnel mapping) and checks again. It never removes or replaces an
// existing serve/funnel entry, never waits for an interactive login, and never throws: the helper starts no matter what.
// Nothing here logs request content; only Tailscale's own state (and a login link, which the user needs) is printed.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execFile, spawn } from "node:child_process";

export const DOWNLOAD_URL = "https://tailscale.com/download/windows";
const WIN_DIR = "C:\\Program Files\\Tailscale";

// ---------- small helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function defaultExec(file, args, { timeout = 5000 } = {}) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout, windowsHide: true, maxBuffer: 4 << 20, encoding: "utf8" }, (err, stdout, stderr) => {
        let code = 0;
        if (err) code = typeof err.code === "number" ? err.code : err.killed ? "timeout" : err.code || 1;
        resolve({ code, stdout: String(stdout || ""), stderr: String(stderr || ""), error: err && typeof err.code !== "number" ? String(err.code || err.message) : "" });
      });
    } catch (e) { resolve({ code: 1, stdout: "", stderr: String(e?.message || e), error: String(e?.code || "") }); }
  });
}

function defaultLaunch(file) {
  try { const p = spawn(file, [], { detached: true, stdio: "ignore", windowsHide: true }); p.on("error", () => {}); p.unref(); return true; } catch { return false; }
}

function exists(p) { try { fs.accessSync(p); return true; } catch { return false; } }

// Pull the first JSON object out of CLI output (older builds sometimes print a warning line first).
function parseJson(text) {
  const s = String(text || "");
  const i = s.indexOf("{");
  if (i < 0) { if (/^\s*(null)?\s*$/.test(s)) return {}; return null; }
  for (let end = s.length; end > i; end--) {
    try { const v = JSON.parse(s.slice(i, end)); return v && typeof v === "object" ? v : null; } catch {}
  }
  return null;
}

const stripDot = (s) => String(s || "").replace(/\.$/, "");
const loginUrlIn = (s) => (String(s || "").match(/https:\/\/login\.tailscale\.com\/[^\s"'<>]+/) || [])[0] || "";
const denied = (s) => /access is denied|access denied|requires elevation|permission denied|operation not permitted|must be run as|not permitted/i.test(String(s || ""));

// Does a proxy target point at this local port? Accepts 8765, :8765, localhost:8765, http://127.0.0.1:8765, [::1], 0.0.0.0…
export function targetIsPort(target, port) {
  const t = String(target || "").trim().replace(/\/+$/, "");
  if (!t) return false;
  if (/^\d+$/.test(t)) return Number(t) === port;
  const m = t.match(/^(?:https?\+insecure:\/\/|https?:\/\/|tcp:\/\/)?(\[[^\]]+\]|[^/:]+)?:(\d+)$/i) || t.match(/^:(\d+)$/);
  if (!m) return false;
  const host = (m[1] || "").toLowerCase().replace(/^\[|\]$/g, "");
  const p = Number(m[2] || m[1]);
  const local = !host || ["localhost", "127.0.0.1", "::1", "0.0.0.0", "::"].includes(host);
  return local && p === port;
}

// ---------- serve / funnel config parsing ----------
// Returns a list of { port (public https port), target, funnel } for root ("/") handlers, plus `other` entries
// (TCP forwarders, other paths) that we never touch.
export function parseServeJson(cfg) {
  const out = [];
  if (!cfg || typeof cfg !== "object") return out;
  const allow = cfg.AllowFunnel || {};
  const addWeb = (web, funnelMap) => {
    for (const [hp, w] of Object.entries(web || {})) {
      const port = Number((hp.match(/:(\d+)$/) || [])[1] || 443);
      const handlers = (w && w.Handlers) || {};
      for (const [mount, h] of Object.entries(handlers)) {
        out.push({ port, mount, target: h?.Proxy || (h?.Path ? "file:" + h.Path : h?.Text != null ? "text" : ""), funnel: funnelMap?.[hp] === true, host: hp });
      }
    }
  };
  addWeb(cfg.Web, allow);
  for (const [port, t] of Object.entries(cfg.TCP || {})) {
    if (t && (t.TCPForward || t.TerminateTLS)) out.push({ port: Number(port), mount: "", target: "tcp:" + (t.TCPForward || t.TerminateTLS), funnel: false, tcp: true });
  }
  for (const svc of Object.values(cfg.Services || {})) if (svc && typeof svc === "object") addWeb(svc.Web, {});
  // Foreground (not persisted) sessions, if this build reports them.
  for (const fg of Object.values(cfg.Foreground || {})) if (fg && typeof fg === "object") addWeb(fg.Web, fg.AllowFunnel || {});
  return out;
}

// Text form, e.g.
//   https://pc.tail1234.ts.net (Funnel on)
//   |-- / proxy http://127.0.0.1:8765
//   https://pc.tail1234.ts.net:8443 (tailnet only)
//   |-- / proxy http://127.0.0.1:8766
export function parseServeText(text) {
  const out = [];
  let cur = null;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, "");
    if (/^\s*#/.test(line)) continue;
    const head = line.match(/^\s*(https?|tcp|tls-terminated-tcp):\/\/([^\s/:]+)(?::(\d+))?\/?\s*(\(([^)]*)\))?/i);
    if (head && !/^\s*\|/.test(line)) {
      const scheme = head[1].toLowerCase();
      cur = { port: Number(head[3] || (scheme === "http" ? 80 : 443)), funnel: /funnel on/i.test(head[5] || ""), tcp: scheme !== "https" && scheme !== "http" };
      if (cur.tcp) out.push({ port: cur.port, mount: "", target: "tcp", funnel: false, tcp: true });
      continue;
    }
    const h = line.match(/^\s*\|--\s+(\S+)\s+(?:proxy\s+)?(\S+)/);
    if (h && cur && !cur.tcp) { out.push({ port: cur.port, mount: h[1], target: h[2], funnel: cur.funnel }); continue; }
    const t = line.match(/^\s*\|-->\s+(\S+)/);
    if (t && cur) { const last = out[out.length - 1]; if (last && last.tcp) last.target = "tcp:" + t[1]; }
  }
  return out;
}

// ---------- the checker ----------
export function makeTailscaleCheck(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const isWin = platform === "win32";
  const exec = opts.exec || defaultExec;
  const launch = opts.launch || defaultLaunch;
  const log = opts.log || ((s) => console.log(s));
  const helperPort = Number(opts.helperPort) || 8765;
  const stPort = Number(opts.stGatewayPort) || 8766;          // local SillyTavern gateway
  const stPublic = Number(opts.stPublicPort) || 8443;         // public Funnel port for it
  const cmdTimeout = opts.cmdTimeout ?? 5000;
  const serviceWaitMs = opts.serviceWaitMs ?? 15000;
  const upTimeoutS = opts.upTimeoutS ?? 10;
  const maxFixRounds = opts.maxFixRounds ?? 3;                // service → up → funnels                // per check: check → fix → re-check, at most this many fix rounds
  const maxFixCycles = opts.maxFixCycles ?? 3;                 // across periodic checks: after this many checks that fixed nothing, pause auto-fix
  const recheckMin = opts.recheckMin ?? 5;
  const truthy = (v) => v != null && v !== "" && v !== "0" && !/^(false|no|off)$/i.test(String(v));
  const checkEnabled = !opts.skipCheck && !truthy(env.LMW_NO_TAILSCALE_CHECK);
  const fixEnabled = !opts.noFix && !truthy(env.LMW_NO_TAILSCALE_FIX);

  let cli;                 // path to tailscale CLI, null = not found
  let state = { checked: false };
  let timer = null, running = null;
  let failedCycles = 0, fixPaused = false;
  let lastSig = null;
  const triedThisCycle = new Set();

  function findCli() {
    if (opts.cli !== undefined) return opts.cli;
    if (env.LMW_TAILSCALE_CLI) return exists(env.LMW_TAILSCALE_CLI) ? env.LMW_TAILSCALE_CLI : null;
    const names = isWin ? ["tailscale.exe"] : ["tailscale"];
    const dirs = String(env.PATH || env.Path || "").split(isWin ? ";" : ":").filter(Boolean);
    if (isWin) dirs.push(WIN_DIR, "C:\\Program Files (x86)\\Tailscale");
    else dirs.push("/usr/bin", "/usr/local/bin", "/Applications/Tailscale.app/Contents/MacOS");
    for (const d of dirs) for (const n of names) { const p = path.join(d.replace(/^"|"$/g, ""), n); if (exists(p)) return p; }
    if (platform === "darwin" && exists("/Applications/Tailscale.app/Contents/MacOS/Tailscale")) return "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
    return null;
  }

  const ts = (args, o) => exec(cli, args, { timeout: cmdTimeout, ...o });

  // status --json → { daemon: bool, backend, dnsName, authUrl, version, raw }
  async function readStatus() {
    const r = await ts(["status", "--json"]);
    const all = r.stdout + "\n" + r.stderr;
    const j = parseJson(r.stdout) || (r.code === 0 ? parseJson(r.stderr) : null);
    if (!j || (!j.BackendState && !j.Self)) {
      if (r.error === "ENOENT") return { missing: true };
      return { daemon: false, detail: all.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0]?.slice(0, 160) || "" };
    }
    const self = j.Self || {};
    let dnsName = stripDot(self.DNSName);
    if (!dnsName && self.HostName && j.MagicDNSSuffix) dnsName = `${self.HostName}.${stripDot(j.MagicDNSSuffix)}`;
    return { daemon: true, backend: String(j.BackendState || ""), dnsName, authUrl: loginUrlIn(j.AuthURL), version: String(j.Version || ""), online: self.Online };
  }

  // funnel/serve config → list of entries, or null if it couldn't be read
  async function readServe() {
    for (const args of [["funnel", "status", "--json"], ["serve", "status", "--json"]]) {
      const r = await ts(args);
      if (r.code === 0 || /^\s*(\{|null)/.test(r.stdout)) { const j = parseJson(r.stdout); if (j) return { entries: parseServeJson(j), via: args.join(" ") }; }
    }
    for (const args of [["funnel", "status"], ["serve", "status"]]) {
      const r = await ts(args);
      if (r.code === 0) return { entries: parseServeText(r.stdout + "\n" + r.stderr), via: args.join(" ") };
    }
    return { entries: null, via: "" };
  }

  function portAnswers(port, ms = 1500) {
    if (opts.portAnswers) return Promise.resolve(opts.portAnswers(port));
    return new Promise((resolve) => {
      const s = net.connect({ host: "127.0.0.1", port });
      const done = (v) => { try { s.destroy(); } catch {} resolve(v); };
      s.setTimeout(ms, () => done(false));
      s.on("connect", () => done(true));
      s.on("error", () => done(false));
    });
  }

  // One read-only inspection.
  async function inspect() {
    const s = { installed: true, daemon: false, running: false, backend: "", dnsName: "", authUrl: "", version: "", serve: null, maps: {} };
    cli = findCli();
    if (!cli) { s.installed = false; return s; }
    const st = await readStatus();
    if (st.missing) { s.installed = false; return s; }
    s.daemon = !!st.daemon;
    if (!st.daemon) { s.detail = st.detail; return s; }
    Object.assign(s, { backend: st.backend, dnsName: st.dnsName, authUrl: st.authUrl, version: st.version });
    s.running = st.backend === "Running";
    if (!s.running) return s;
    const sv = await readServe();
    s.serve = sv.entries;
    for (const m of mappings()) s.maps[m.pub] = classify(sv.entries, m);
    return s;
  }

  const mappings = () => [
    { pub: 443, local: helperPort, label: "helper" },
    { pub: stPublic, local: stPort, label: "SillyTavern gateway" },
  ];

  // → { ok, kind: "ok" | "missing" | "funnel-off" | "other-target" | "unknown", target }
  function classify(entries, m) {
    if (!entries) return { ok: false, kind: "unknown" };
    const roots = entries.filter((e) => e.port === m.pub && (e.mount === "/" || e.mount === "") && !e.tcp);
    const mine = roots.find((e) => targetIsPort(e.target, m.local));
    if (mine) return mine.funnel ? { ok: true, kind: "ok", target: mine.target } : { ok: false, kind: "funnel-off", target: mine.target };
    const occupied = entries.filter((e) => e.port === m.pub);
    if (occupied.length) return { ok: false, kind: "other-target", target: occupied.map((e) => (e.mount && e.mount !== "/" ? e.mount + " " : "") + e.target).join(", ") };
    return { ok: false, kind: "missing" };
  }

  const funnelCmd = (m) => `tailscale funnel --bg --https=${m.pub} http://127.0.0.1:${m.local}`;

  // ---------- fixes ----------
  async function waitFor(pred, ms) {
    const t0 = Date.now();
    for (;;) {
      const s = await inspect();
      if (pred(s)) return s;
      if (Date.now() - t0 >= ms) return s;
      await sleep(Math.min(1000, Math.max(50, ms / 10)));
    }
  }

  async function startService(say) {
    say(" Tailscale isn't running, starting it…");
    const attempts = [];
    if (isWin) attempts.push(["sc.exe", ["start", "Tailscale"], "sc start Tailscale"], ["net.exe", ["start", "Tailscale"], "net start Tailscale"]);
    else if (platform === "linux") attempts.push(["systemctl", ["start", "tailscaled"], "sudo systemctl start tailscaled"]);
    let needAdmin = false;
    for (const [file, args] of attempts) {
      const r = await exec(file, args, { timeout: cmdTimeout });
      const txt = r.stdout + r.stderr;
      if (denied(txt)) { needAdmin = true; continue; }
      const s = await waitFor((x) => x.daemon, isWin ? Math.ceil(serviceWaitMs / attempts.length) : serviceWaitMs);
      if (s.daemon) return { ok: true, s };
    }
    if (isWin) {
      const ipn = path.join(WIN_DIR, "tailscale-ipn.exe");
      if (opts.ipnExists ?? exists(ipn)) { launch(ipn); const s = await waitFor((x) => x.daemon, serviceWaitMs); if (s.daemon) return { ok: true, s }; }
    }
    return { ok: false, needAdmin };
  }

  async function bringUp(s, say) {
    say(s.backend === "NeedsLogin" ? " Tailscale is signed out, asking it to connect…" : " Tailscale is stopped, starting it…");
    // No flags besides --timeout: bare `tailscale up` reuses the saved settings (it never resets them), and --timeout
    // makes sure an interactive login can't hang the check.
    let r = await ts(["up", `--timeout=${upTimeoutS}s`], { timeout: (upTimeoutS + 5) * 1000 });
    if (r.code !== 0 && /flag provided but not defined|unknown flag/i.test(r.stdout + r.stderr)) r = await ts(["up"], { timeout: (upTimeoutS + 5) * 1000 });
    const url = loginUrlIn(r.stdout + "\n" + r.stderr);
    const after = await inspect();
    return { ok: after.running, s: after, url: url || after.authUrl, denied: denied(r.stdout + r.stderr) };
  }

  async function addFunnel(m, say) {
    say(m.kind === "funnel-off" ? ` Port ${m.pub} → 127.0.0.1:${m.local} is tailnet-only, turning Funnel on…` : ` Funnel ${m.pub} → 127.0.0.1:${m.local} is missing, adding it…`);
    let r = await ts(["funnel", "--bg", `--https=${m.pub}`, `http://127.0.0.1:${m.local}`], { timeout: 15000 });
    let txt = r.stdout + r.stderr;
    if (r.code !== 0 && /flag provided but not defined|unknown flag/i.test(txt) && m.pub === 443) {
      r = await ts(["funnel", "--bg", String(m.local)], { timeout: 15000 }); txt = r.stdout + r.stderr;
    }
    return { code: r.code, txt, url: loginUrlIn(txt) };
  }

  // ---------- report ----------
  function problems(s) {
    const p = [];
    if (!s.installed) { p.push({ text: "Tailscale isn't installed.", fix: [`Install it from ${DOWNLOAD_URL}, sign in, then restart the helper.`] }); return p; }
    if (!s.daemon) { p.push({ text: "Tailscale isn't running (its background service didn't answer).", fix: isWin ? ["Run this in an admin terminal:  net start Tailscale   (or open the Tailscale app from the Start menu)"] : ["sudo systemctl start tailscaled"] }); return p; }
    if (!s.running) {
      if (s.backend === "NeedsLogin" || s.authUrl) p.push({ text: "Tailscale is signed out.", fix: [s.authUrl ? `Open this link to sign in:  ${s.authUrl}` : "Run:  tailscale login   (then open the link it prints)"] });
      else if (s.backend === "NeedsMachineAuth") p.push({ text: "Tailscale is waiting for this PC to be approved in the Tailscale admin console.", fix: ["Approve it at https://login.tailscale.com/admin/machines"] });
      else p.push({ text: `Tailscale is ${s.backend === "Stopped" ? "stopped" : "not connected"}${s.backend && s.backend !== "Stopped" ? ` (${s.backend})` : ""}.`, fix: ["Run:  tailscale up"] });
      return p;
    }
    if (s.serve == null) p.push({ text: "Couldn't read the Funnel settings (tailscale funnel/serve status failed).", fix: ["Run:  tailscale funnel status"] });
    for (const m of mappings()) {
      const c = s.maps[m.pub];
      if (!c || c.ok) continue;
      if (c.kind === "missing") p.push({ text: `Funnel ${m.pub} (${m.label}) isn't set up.`, fix: [`Run:  ${funnelCmd(m)}`] });
      else if (c.kind === "funnel-off") p.push({ text: `Port ${m.pub} forwards to the ${m.label}, but only inside your tailnet (Funnel is off).`, fix: [`Run:  ${funnelCmd(m)}`] });
      else if (c.kind === "other-target") p.push({ text: `Port ${m.pub} is used by something else (${c.target}); left as it is.`, fix: [`If that isn't needed:  tailscale serve --https=${m.pub} off   then  ${funnelCmd(m)}`] });
    }
    return p;
  }

  function isOk(s) {
    return !!(s.installed && s.daemon && s.running && s.serve != null && mappings().every((m) => s.maps[m.pub]?.ok));
  }

  function report(s, actions, { periodic = false } = {}) {
    const ok = isOk(s);
    const sig = JSON.stringify([ok, problems(s).map((p) => p.text), s.dnsName]);
    const same = sig === lastSig;
    lastSig = sig;
    if (periodic && same && !actions.length) return; // quiet periodic re-check when nothing changed
    const line = "─".repeat(64);
    const out = [line, " Tailscale check"];
    for (const a of actions) out.push(a);
    if (s.installed && s.daemon && s.running) out.push(`   ✓ Running and signed in${s.dnsName ? ` (${s.dnsName})` : ""}`);
    if (s.running && s.serve != null) for (const m of mappings()) {
      const c = s.maps[m.pub];
      if (c?.ok) out.push(`   ✓ Funnel ${m.pub} → 127.0.0.1:${m.local}${m.label !== "helper" ? ` (${m.label})` : ""}`);
    }
    if (s.running) for (const lp of s.local || []) out.push(lp.ok ? `   ✓ Local port ${lp.port} answers (${lp.label})` : `   · Local port ${lp.port} isn't answering (${lp.label}${lp.port === stPort ? "; fine if you don't use SillyTavern" : ""})`);
    const seen = out.join("\n");
    for (const p of problems(s)) { out.push(`   ✗ ${p.text}`); for (const f of p.fix) { const cmd = (f.match(/(?:net start Tailscale|tailscale [\w\s=-]+?http:\/\/127\.0\.0\.1:\d+|tailscale up|tailscale login|tailscale funnel status)/) || [])[0]; if (!(cmd && seen.includes(cmd))) out.push(`     ${f}`); } }
    if (ok && s.dnsName) {
      out.push(`   Public site:  https://${s.dnsName}`);
      if (s.maps[stPublic]?.ok) out.push(`   SillyTavern:  https://${s.dnsName}${stPublic === 443 ? "" : ":" + stPublic}`);
    }
    if (fixPaused && !ok) out.push("   Auto-fix is paused after repeated failed tries; the checks keep running.");
    out.push(line);
    log(out.join("\n"));
  }

  // ---------- one full check (with auto-fix) ----------
  async function checkOnce({ periodic = false } = {}) {
    const actions = [];
    const say = (t) => actions.push("  " + t);
    let s = await inspect();
    let fixes = 0;
    const canFix = fixEnabled && !fixPaused;
    while (canFix && !isOk(s) && fixes < maxFixRounds) {
      fixes++;
      let acted = false;
      if (!s.installed) break; // nothing to start
      if (!s.daemon) {
        if (!triedThisCycle.has("service")) {
          triedThisCycle.add("service"); acted = true;
          const r = await startService(say);
          actions[actions.length - 1] += r.ok ? " ✓" : r.needAdmin ? " ✗ needs admin rights" : " ✗ didn't start";
          s = r.s || await inspect();
          if (!r.ok && r.needAdmin && isWin) actions.push("       Run this in an admin terminal:  net start Tailscale");
        }
      } else if (!s.running) {
        if (s.backend === "NeedsMachineAuth") break;
        if (!triedThisCycle.has("up")) {
          triedThisCycle.add("up"); acted = true;
          const r = await bringUp(s, say);
          actions[actions.length - 1] += r.ok ? " ✓" : " ✗";
          s = r.s;
          if (!r.ok && r.url) { s.authUrl = r.url; }
          if (!r.ok && r.denied) actions.push(isWin ? "       Run this in an admin terminal:  tailscale up" : "       Run:  sudo tailscale up");
        }
      } else if (s.serve != null) {
        for (const m of mappings()) {
          const c = s.maps[m.pub];
          if (!c || c.ok || c.kind === "other-target" || c.kind === "unknown") continue; // never replace someone else's entry
          const key = "funnel" + m.pub;
          if (triedThisCycle.has(key)) continue;
          triedThisCycle.add(key); acted = true;
          const r = await addFunnel({ ...m, kind: c.kind }, say);
          s = await inspect();
          const now = s.maps[m.pub];
          actions[actions.length - 1] += now?.ok ? " ✓" : " ✗";
          if (!now?.ok) {
            if (denied(r.txt)) actions.push(`       Run this in an admin terminal:  ${funnelCmd(m)}`);
            else if (/funnel.*(not enabled|attribute)|nodeAttrs|https.*(not enabled|disabled)/i.test(r.txt)) actions.push("       Funnel/HTTPS may need turning on for your tailnet (Tailscale admin console → DNS).");
          }
        }
      }
      if (!acted) break;
    }
    triedThisCycle.clear();
    if (s.running) {
      s.local = [];
      for (const [port, label] of [[helperPort, "helper"], [stPort, "SillyTavern gateway"]]) s.local.push({ port, label, ok: await portAnswers(port) });
    }
    const ok = isOk(s);
    if (ok) { failedCycles = 0; fixPaused = false; }
    else if (fixes && actions.some((a) => /✗/.test(a))) { failedCycles++; if (failedCycles >= maxFixCycles) fixPaused = true; }
    state = {
      checked: true, ok, installed: s.installed, running: !!(s.daemon && s.running),
      funnel443: !!s.maps[443]?.ok, funnel8443: !!s.maps[stPublic]?.ok,
      ...(s.dnsName ? { dnsName: s.dnsName } : {}),
      ...(!s.installed ? { problem: "not installed" } : !s.daemon ? { problem: "not running" } : !s.running ? { problem: s.backend === "NeedsLogin" ? "signed out" : "stopped" } : !ok ? { problem: "funnel" } : {}),
      autoFix: fixEnabled ? (fixPaused ? "paused" : "on") : "off",
    };
    report(s, actions, { periodic });
    return health();
  }

  function run(o) {
    if (running) return running;
    running = checkOnce(o).catch((e) => {
      try { log(` Tailscale check couldn't finish: ${String(e?.message || e).slice(0, 160)}`); } catch {}
      state = { ...state, checked: true, ok: false };
      return health();
    }).finally(() => { running = null; });
    return running;
  }

  function boot() {
    if (!checkEnabled) return Promise.resolve(null);
    const p = run({ periodic: false });
    if (recheckMin > 0 && !timer) {
      timer = setInterval(() => { run({ periodic: true }); }, recheckMin * 60000);
      timer.unref?.();
    }
    return p; // callers don't have to await it
  }

  function stop() { if (timer) clearInterval(timer); timer = null; }

  // Compact view for /health.
  function health() {
    if (!checkEnabled) return { ok: false, skipped: true };
    if (!state.checked) return { ok: false, pending: true };
    const { checked, installed, ...rest } = state;
    return rest;
  }

  return { boot, stop, run, health, checkEnabled, fixEnabled };
}

// Options from the command line / environment, for server.js (keeps the hook there to a couple of lines).
export function tailscaleOptionsFromArgs(argv = process.argv.slice(2), env = process.env) {
  const num = (v, d) => { const n = Number(v); return v != null && v !== "" && Number.isFinite(n) && n >= 0 ? n : d; };
  return {
    skipCheck: argv.includes("--no-tailscale-check"),
    noFix: argv.includes("--no-tailscale-fix"),
    recheckMin: argv.includes("--no-tailscale-recheck") ? 0 : num(env.LMW_TAILSCALE_RECHECK_MIN, 5),
  };
}
