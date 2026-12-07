// Helper-managed ComfyUI process (1.5.0): start / stop / restart, logs, and auto-detection of common layouts.
// The helper only ever stops a process IT started. A ComfyUI you started yourself is never killed (Stop stays disabled).
//   · Windows portable: <dir>\python_embeded\python.exe -s ComfyUI\main.py <args from run_nvidia_gpu.bat> --listen 127.0.0.1 --port N
//   · Python checkout:  <dir>/main.py with a venv (venv\Scripts\python.exe, .venv/bin/python …) or the system python
//   · Desktop app:      ComfyUI.exe (started; its own Python server is stopped with the whole process tree)
//   · Custom:           any command line you type once (run through the shell)
//   · Manual:           the helper never starts it
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const isWin = process.platform === "win32";
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function procDefaults() { return { mode: "auto", launch: null, command: "", cwd: "", extraArgs: "", startWithHelper: false, startTimeoutSec: 180 }; }

// Read the arguments the portable launcher passes to main.py (run_nvidia_gpu.bat, run_cpu.bat …).
export function parseBat(text) {
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = /main\.py\s*(.*)$/i.exec(line.trim());
    if (m && !/^rem\b|^::/i.test(line.trim())) return m[1].trim().split(/\s+/).filter(Boolean).filter((a) => a !== "%*");
  }
  return null;
}

function portableAt(dir) {
  const py = path.join(dir, "python_embeded", isWin ? "python.exe" : "python");
  const main = path.join(dir, "ComfyUI", "main.py");
  if (!exists(py) || !exists(main)) return null;
  let args = ["--windows-standalone-build"];
  for (const bat of ["run_nvidia_gpu.bat", "run_cpu.bat", "run_amd_gpu.bat"]) {
    try { const a = parseBat(fs.readFileSync(path.join(dir, bat), "utf8")); if (a) { args = a; break; } } catch {}
  }
  return { kind: "portable", label: `Portable ComfyUI · ${dir}`, exe: py, pre: ["-s", path.join("ComfyUI", "main.py")], args, cwd: dir };
}
function checkoutAt(dir) {
  if (!exists(path.join(dir, "main.py")) || !exists(path.join(dir, "comfy"))) return null;
  const cands = isWin ? [path.join(dir, "venv", "Scripts", "python.exe"), path.join(dir, ".venv", "Scripts", "python.exe")] : [path.join(dir, "venv", "bin", "python"), path.join(dir, ".venv", "bin", "python")];
  const exe = cands.find(exists) || (isWin ? "python" : "python3");
  return { kind: "python", label: `ComfyUI (Python) · ${dir}`, exe, pre: ["main.py"], args: [], cwd: dir };
}
function desktopAt(p) {
  if (!exists(p) || isDir(p)) return null;
  return { kind: "desktop", label: `ComfyUI desktop app · ${p}`, exe: p, pre: [], args: [], cwd: path.dirname(p) };
}
// What to look at for a user-given path: a portable folder, a ComfyUI checkout, a main.py, a launcher .bat, or the desktop exe.
export function resolvePath(p) {
  p = String(p || "").trim().replace(/^"|"$/g, "");
  if (!p) return null;
  if (isDir(p)) return portableAt(p) || checkoutAt(p) || (isDir(path.join(p, "ComfyUI")) ? checkoutAt(path.join(p, "ComfyUI")) : null);
  if (/\.bat$|\.cmd$/i.test(p) && exists(p)) return portableAt(path.dirname(p));
  if (/main\.py$/i.test(p) && exists(p)) return checkoutAt(path.dirname(p)) || portableAt(path.resolve(path.dirname(p), ".."));
  if (/\.exe$/i.test(p)) return desktopAt(p);
  return null;
}
export function detectLayouts(extraRoots = []) {
  const home = os.homedir();
  const roots = [...extraRoots, process.env.LMW_COMFY_DIR].filter(Boolean);
  roots.push(home, path.join(home, "Desktop"), path.join(home, "Downloads"), path.join(home, "Documents"), path.join(home, "Documents", "GitHub"), path.join(home, "AI"), path.join(home, "Apps"));
  if (isWin) for (const d of "CDEFG") roots.push(`${d}:\\`, `${d}:\\AI`, `${d}:\\Apps`);
  else roots.push("/opt", "/srv");
  const out = [], seen = new Set();
  const add = (c) => { if (c && !seen.has(c.cwd + c.exe)) { seen.add(c.cwd + c.exe); out.push(c); } };
  for (const r of roots) {
    if (!isDir(r)) continue;
    add(portableAt(r)); add(checkoutAt(r));
    let ents = []; try { ents = fs.readdirSync(r, { withFileTypes: true }); } catch {}
    for (const e of ents) if (e.isDirectory() && /comfy/i.test(e.name)) { const d = path.join(r, e.name); add(portableAt(d)); add(checkoutAt(d)); add(isDir(path.join(d, "ComfyUI")) ? checkoutAt(path.join(d, "ComfyUI")) : null); }
  }
  if (isWin) {
    const la = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    for (const p of [path.join(la, "Programs", "ComfyUI", "ComfyUI.exe"), path.join(la, "Programs", "comfyui-electron", "ComfyUI.exe"), path.join(la, "Programs", "@comfyorgcomfyui-electron", "ComfyUI.exe"), "C:\\Program Files\\ComfyUI\\ComfyUI.exe"]) add(desktopAt(p));
  }
  return out;
}

export function makeComfyProc({ cfg, save, comfyUrl, log = console, onStateChange = () => {} }) {
  const conf = () => {
    cfg.comfyProc ||= {};
    const d = procDefaults(); let ch = false;
    for (const k of Object.keys(d)) if (cfg.comfyProc[k] === undefined) { cfg.comfyProc[k] = d[k]; ch = true; }
    if (ch) save();
    return cfg.comfyProc;
  };
  conf();
  const S = { state: "stopped", proc: null, logs: [], seq: 0, lastError: "", stopping: false, startedAt: 0, readyAt: 0, starting: null, candidates: null };
  const logLine = (src, line) => {
    line = stripAnsi(line).replace(/\s+$/, ""); if (!line) return;
    S.logs.push({ n: ++S.seq, t: Date.now(), src, line: line.slice(0, 2000) });
    if (S.logs.length > 600) S.logs.splice(0, S.logs.length - 600);
  };
  const urlParts = () => { try { const u = new URL(comfyUrl()); return { host: u.hostname, port: u.port || (u.protocol === "https:" ? "443" : "80") }; } catch { return { host: "127.0.0.1", port: "8188" }; } };
  async function reachable(ms = 2500) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), ms);
    try { const r = await fetch(comfyUrl() + "/system_stats", { signal: ctrl.signal }); return r.ok; } catch { return false; } finally { clearTimeout(t); }
  }
  const setState = (s) => { S.state = s; try { onStateChange(s); } catch {} };

  function launchSpec() {
    const c = conf();
    if (c.mode === "manual") return null;
    if (c.mode === "custom") return c.command.trim() ? { kind: "custom", label: "Custom command", command: c.command.trim(), cwd: c.cwd || undefined } : null;
    return c.launch || null;
  }
  function buildCommand(spec) {
    const { port } = urlParts();
    if (spec.kind === "custom") return { cmd: spec.command, args: [], shell: true, cwd: spec.cwd || process.cwd() };
    const extra = conf().extraArgs.trim() ? conf().extraArgs.trim().split(/\s+/) : [];
    if (spec.kind === "desktop") return { cmd: spec.exe, args: extra, shell: false, cwd: spec.cwd };
    const args = [...(spec.pre || []), ...(spec.args || []), ...extra];
    if (!args.includes("--listen")) args.push("--listen", "127.0.0.1");
    if (!args.includes("--port")) args.push("--port", String(port));
    return { cmd: spec.exe, args, shell: false, cwd: spec.cwd };
  }
  function detect(opts = {}) {
    const c = conf();
    const list = opts.path ? [resolvePath(opts.path)].filter(Boolean) : detectLayouts();
    S.candidates = list.map((x) => ({ kind: x.kind, label: x.label, exe: x.exe, cwd: x.cwd }));
    if (list.length && (c.mode === "auto" || opts.path)) { c.launch = list[0]; if (opts.path) c.mode = "auto"; save(); }
    return status();
  }
  function setConfig(b = {}) {
    const c = conf();
    if (b.mode !== undefined) { if (!["auto", "custom", "manual"].includes(b.mode)) throw Object.assign(new Error("mode must be auto, custom or manual"), { status: 400 }); c.mode = b.mode; }
    if (typeof b.command === "string") c.command = b.command.slice(0, 2000);
    if (typeof b.cwd === "string") c.cwd = b.cwd.slice(0, 1000);
    if (typeof b.extraArgs === "string") c.extraArgs = b.extraArgs.slice(0, 500);
    if (typeof b.startWithHelper === "boolean") c.startWithHelper = b.startWithHelper;
    if (b.startTimeoutSec !== undefined) { const n = Number(b.startTimeoutSec); if (Number.isFinite(n) && n >= 5 && n <= 1800) c.startTimeoutSec = n; }
    if (typeof b.path === "string" && b.path.trim()) {
      const r = resolvePath(b.path);
      if (!r) throw Object.assign(new Error("Couldn't find ComfyUI there. Point at the portable folder (the one with python_embeded and ComfyUI), a ComfyUI folder with main.py, or ComfyUI.exe."), { status: 400 });
      c.launch = r; c.mode = "auto";
    }
    save();
    return status();
  }
  const canStart = () => !!launchSpec();

  async function startNow() {
    const spec = launchSpec();
    if (!spec) throw Object.assign(new Error(conf().mode === "manual" ? "ComfyUI is set to manual start. Choose a launch method in ⚙ → Connection first." : "No launch command yet. Press Detect or enter a command in ⚙ → Connection."), { status: 409 });
    if (S.proc) return status();
    if (await reachable()) throw Object.assign(new Error(`ComfyUI is already running at ${comfyUrl()} (not started by the helper, so the helper won't touch it).`), { status: 409 });
    const b = buildCommand(spec);
    S.stopping = false; S.lastError = ""; S.startedAt = Date.now(); S.readyAt = 0;
    setState("starting");
    logLine("helper", `$ ${b.cmd} ${b.args.join(" ")}  (in ${b.cwd})`);
    let p;
    try { p = spawn(b.cmd, b.args, { cwd: b.cwd, shell: b.shell, detached: !isWin, windowsHide: true, env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8", NO_COLOR: "1" } }); }
    catch (e) { S.lastError = e.message; setState("error"); throw Object.assign(new Error(`Couldn't start ComfyUI: ${e.message}`), { status: 500 }); }
    S.proc = p;
    const on = (d) => { for (const l of d.toString().split(/\r?\n/)) logLine("comfyui", l); };
    p.stdout?.on("data", on); p.stderr?.on("data", on);
    p.on("error", (e) => { S.lastError = `ComfyUI couldn't start: ${e.message}`; logLine("helper", S.lastError); if (S.proc === p) { S.proc = null; setState("error"); } });
    p.on("close", (code, sig) => {
      if (S.proc !== p) return;
      S.proc = null;
      const tail = S.logs.filter((l) => l.src === "comfyui").slice(-3).map((l) => l.line).join(" | ");
      if (S.stopping) { setState("stopped"); S.stopping = false; logLine("helper", "ComfyUI stopped."); return; }
      if (spec.kind === "desktop" && code === 0 && Date.now() - S.startedAt < 15000) { setState("external"); logLine("helper", "The desktop app handed over to a running instance, so the helper doesn't own it."); return; }
      S.lastError = `ComfyUI exited (${sig || "code " + code}).${tail ? " " + tail.slice(0, 300) : ""}`; logLine("helper", S.lastError); setState("crashed");
    });
    // Ready when the HTTP API answers.
    (async () => {
      const limit = Date.now() + conf().startTimeoutSec * 1000;
      while (S.proc === p && Date.now() < limit) { if (await reachable(2000)) { if (S.proc === p) { S.readyAt = Date.now(); setState("running"); logLine("helper", `ComfyUI is ready (${comfyUrl()})`); } return; } await sleep(1000); }
      if (S.proc === p && S.state === "starting") S.lastError = `ComfyUI didn't answer within ${conf().startTimeoutSec} s. Check the logs.`;
    })();
    return status();
  }
  function start() { if (S.starting) return status(); return startNow(); }
  // Start (if needed) and wait until ComfyUI answers. Used by autostart-on-generate. Resolves true/false; sets lastError.
  async function ensureRunning(timeoutSec) {
    if (await reachable()) return { ok: true, started: false };
    if (!canStart()) return { ok: false, error: "ComfyUI isn't running and the helper has no launch command for it." };
    if (!S.proc) { try { await startNow(); } catch (e) { return { ok: false, error: e.message }; } }
    const limit = Date.now() + (timeoutSec ?? conf().startTimeoutSec) * 1000;
    while (Date.now() < limit) {
      if (await reachable(2000)) return { ok: true, started: true };
      if (!S.proc) return { ok: false, error: S.lastError || "ComfyUI stopped while starting." };
      await sleep(500);
    }
    return { ok: false, timeout: true, error: `ComfyUI didn't become ready within ${timeoutSec ?? conf().startTimeoutSec} seconds. Check its logs in ⚙ → Connection.` };
  }
  function stopNow() {
    const p = S.proc;
    if (!p) { if (["crashed", "error", "external"].includes(S.state)) setState("stopped"); return Promise.resolve(status()); }
    S.stopping = true; setState("stopping");
    return new Promise((resolve) => {
      const done = () => resolve(status());
      p.once("close", done);
      const kill = (sig) => { try { if (isWin) spawn("taskkill", ["/pid", String(p.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); else process.kill(-p.pid, sig); } catch { try { p.kill(sig); } catch {} } };
      kill("SIGTERM");
      setTimeout(() => { if (S.proc === p) kill("SIGKILL"); }, 6000).unref?.();
      setTimeout(() => { if (S.proc === p) { S.proc = null; setState("stopped"); done(); } }, 12000).unref?.();
    });
  }
  function stop() {
    if (!S.proc) throw Object.assign(new Error("The helper didn't start this ComfyUI, so it won't stop it. Close it where you started it."), { status: 409 });
    return stopNow();
  }
  async function restart() { if (!S.proc) throw Object.assign(new Error("The helper didn't start this ComfyUI, so it won't restart it."), { status: 409 }); await stopNow(); return startNow(); }
  function status() {
    const c = conf(), spec = launchSpec();
    return {
      mode: c.mode, state: S.state, owned: !!S.proc, pid: S.proc?.pid || null, canStart: !!spec, canStop: !!S.proc,
      launch: spec ? { kind: spec.kind, label: spec.label, command: spec.kind === "custom" ? spec.command : [spec.exe, ...(buildCommand(spec).args)].join(" ") } : null,
      command: c.command, cwd: c.cwd, extraArgs: c.extraArgs, startWithHelper: !!c.startWithHelper, startTimeoutSec: c.startTimeoutSec,
      candidates: S.candidates, lastError: S.lastError, uptime: S.readyAt ? Date.now() - S.readyAt : 0, logSeq: S.seq, platform: process.platform,
      reason: S.proc ? "" : spec ? "" : c.mode === "manual" ? "Set to manual: you start ComfyUI yourself." : "No launch command set yet.",
    };
  }
  const logs = (since = 0) => ({ lines: S.logs.filter((l) => l.n > since), seq: S.seq });
  async function boot() { if (conf().mode === "auto" && !conf().launch) { try { detect(); } catch {} } if (conf().startWithHelper && canStart()) { try { await startNow(); } catch (e) { logLine("helper", e.message); } } }
  const shutdown = async () => { if (S.proc) await stopNow(); };
  return { status, detect, setConfig, start, stop, restart, ensureRunning, canStart, owned: () => !!S.proc, logs, boot, shutdown, reachable };
}
