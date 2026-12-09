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
import net from "node:net";
import { spawn, execFile } from "node:child_process";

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

const run = (cmd, args, timeout = 8000) => new Promise((resolve) => {
  try { execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 8 << 20 }, (err, stdout) => resolve({ ok: !err, stdout: String(stdout || "") })); }
  catch { resolve({ ok: false, stdout: "" }); }
});
const alive = (pid) => { if (!pid || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
// Start time of a pid (Linux: clock ticks since boot from /proc; Windows: CreationDate). Used so a reused pid is never
// mistaken for the ComfyUI the helper started earlier.
async function procStart(pid) {
  if (!isWin) { try { const st = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); const f = st.slice(st.lastIndexOf(")") + 2).split(" "); return f[19] || ""; } catch { return ""; } }
  const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CreationDate.ToFileTimeUtc()`]);
  return r.stdout.trim();
}
// Every running process that looks like a ComfyUI server: [{ pid, ppid, cmd }].
async function listComfyProcesses() {
  const rows = [];
  if (isWin) {
    const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)|$($_.ParentProcessId)|$($_.CommandLine)" }`], 15000);
    for (const line of r.stdout.split(/\r?\n/)) { const m = /^(\d+)\|(\d+)\|(.*)$/.exec(line.trim()); if (m) rows.push({ pid: +m[1], ppid: +m[2], cmd: m[3] }); }
  } else {
    const r = await run("ps", ["-eo", "pid=,ppid=,args="]);
    for (const line of r.stdout.split("\n")) { const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line); if (m) rows.push({ pid: +m[1], ppid: +m[2], cmd: m[3] }); }
  }
  return rows.filter((r) => isComfyCmd(r.cmd) && r.pid !== process.pid);
}
export function isComfyCmd(cmd) {
  const c = String(cmd || "");
  if (/comfyui[^\s"']*\.exe/i.test(c) && !/uninstall/i.test(c)) return true;
  // python … main.py, where the path mentions ComfyUI (portable: …\ComfyUI\main.py, checkout: …/ComfyUI/main.py)
  return /(^|[\\/"'\s])main\.py(["'\s]|$)/i.test(c) && /comfy/i.test(c) && /python|py\.exe|(^|\s)py(\s|$)/i.test(c);
}
function portBusy(host, port, ms = 1200) {
  return new Promise((resolve) => {
    const s = net.connect({ host: host === "localhost" ? "127.0.0.1" : host, port: Number(port) });
    const done = (v) => { try { s.destroy(); } catch {} resolve(v); };
    s.setTimeout(ms, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

export function makeComfyProc({ cfg, save, comfyUrl, log = console, onStateChange = () => {}, dir = null }) {
  const conf = () => {
    cfg.comfyProc ||= {};
    const d = procDefaults(); let ch = false;
    for (const k of Object.keys(d)) if (cfg.comfyProc[k] === undefined) { cfg.comfyProc[k] = d[k]; ch = true; }
    if (ch) save();
    return cfg.comfyProc;
  };
  conf();
  const S = { state: "stopped", proc: null, logs: [], seq: 0, lastError: "", stopping: false, startedAt: 0, readyAt: 0, starting: null, candidates: null,
    adopted: null,   // { pid, start }: a ComfyUI an earlier helper started (from the pid file), still alive after the helper restarted
    externalPid: null, watch: null };
  // Pid file (1.7.10): survives a helper restart / crash, so the next helper reuses (and can stop) the ComfyUI it started.
  const pidFile = dir ? path.join(dir, "comfyui-proc.json") : null;
  const writePidFile = (pid, start) => { if (!pidFile) return; try { fs.writeFileSync(pidFile, JSON.stringify({ pid, start, at: Date.now() })); } catch {} };
  const clearPidFile = (pid) => { if (!pidFile) return; try { const j = JSON.parse(fs.readFileSync(pidFile, "utf8")); if (pid && j.pid !== pid) return; fs.unlinkSync(pidFile); } catch {} };
  const ownedPid = () => S.proc?.pid || S.adopted?.pid || null;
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

  // Is a ComfyUI we started earlier (pid file) still alive? Returns { pid } or null.
  async function fromPidFile() {
    if (!pidFile) return null;
    let j = null; try { j = JSON.parse(fs.readFileSync(pidFile, "utf8")); } catch { return null; }
    if (!j?.pid || !alive(j.pid)) { clearPidFile(); return null; }
    if (j.start) { const st = await procStart(j.pid); if (st && st !== String(j.start)) { clearPidFile(); return null; } }   // pid reused by something else
    return { pid: j.pid, start: j.start || "" };
  }
  // Something listening on ComfyUI's port that doesn't answer /system_stats yet (still loading), or a ComfyUI process
  // that is running but hasn't opened its port yet (started by hand, or by an earlier helper without a pid file).
  async function bootingElsewhere() {
    const { host, port } = urlParts();
    if (await portBusy(host, port)) return { why: `Something is already listening on port ${port} but ComfyUI isn't answering yet (still starting?)` };
    if (process.env.LMW_COMFY_NO_SCAN === "1") return null;
    const list = await listComfyProcesses().catch(() => []);
    const mine = new Set([process.pid, process.ppid]);
    const hit = list.find((r) => !mine.has(r.pid));
    return hit ? { why: `A ComfyUI process (pid ${hit.pid}) is already running but isn't answering yet (still starting?)`, pid: hit.pid } : null;
  }
  // Adopted (pid-file) ComfyUI has no child handle: watch it by polling.
  function watchAdopted() {
    clearInterval(S.watch);
    if (!S.adopted) return;
    const a = S.adopted;
    S.watch = setInterval(async () => {
      if (S.adopted !== a) return clearInterval(S.watch);
      if (!alive(a.pid)) { S.adopted = null; clearPidFile(a.pid); clearInterval(S.watch); if (S.stopping) { S.stopping = false; setState("stopped"); } else { S.lastError = "ComfyUI exited."; setState("crashed"); } return; }
      if (S.state === "starting" && await reachable(2000)) { if (S.adopted === a) { S.readyAt = Date.now(); setState("running"); } }
    }, 1500);
    S.watch.unref?.();
  }
  async function adopt(rec, why) {
    S.adopted = rec; S.startedAt = Date.now();
    const up = await reachable(2000);
    S.readyAt = up ? Date.now() : 0;
    setState(up ? "running" : "starting");
    logLine("helper", `${why} (pid ${rec.pid}); reusing it instead of starting another.`);
    watchAdopted();
  }

  async function startNow() {
    const spec = launchSpec();
    if (ownedPid()) return status();
    if (!spec) throw Object.assign(new Error(conf().mode === "manual" ? "ComfyUI is set to manual start. Choose a launch method in ⚙ → Connection first." : "No launch command yet. Press Detect or enter a command in ⚙ → Connection."), { status: 409 });
    if (await reachable()) throw Object.assign(new Error(`ComfyUI is already running at ${comfyUrl()} (not started by the helper, so the helper won't touch it).`), { status: 409 });
    const rec = await fromPidFile();
    if (rec) { await adopt(rec, "The ComfyUI an earlier helper started is still running"); return status(); }
    const ext = await bootingElsewhere();
    if (ext) throw Object.assign(new Error(`${ext.why}. Not starting another one; wait for it, or close it where you started it.`), { status: 409, booting: true });
    if (ownedPid()) return status();   // adopted while we were checking
    const b = buildCommand(spec);
    S.stopping = false; S.lastError = ""; S.startedAt = Date.now(); S.readyAt = 0; S.externalPid = null;
    setState("starting");
    logLine("helper", `$ ${b.cmd} ${b.args.join(" ")}  (in ${b.cwd})`);
    let p;
    try { p = spawn(b.cmd, b.args, { cwd: b.cwd, shell: b.shell, detached: !isWin, windowsHide: true, env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8", NO_COLOR: "1" } }); }
    catch (e) { S.lastError = e.message; setState("error"); throw Object.assign(new Error(`Couldn't start ComfyUI: ${e.message}`), { status: 500 }); }
    S.proc = p;
    writePidFile(p.pid, await procStart(p.pid));
    const on = (d) => { for (const l of d.toString().split(/\r?\n/)) logLine("comfyui", l); };
    p.stdout?.on("data", on); p.stderr?.on("data", on);
    p.on("error", (e) => { S.lastError = `ComfyUI couldn't start: ${e.message}`; logLine("helper", S.lastError); if (S.proc === p) { S.proc = null; clearPidFile(p.pid); setState("error"); } });
    p.on("close", (code, sig) => {
      if (S.proc !== p) return;
      S.proc = null;
      clearPidFile(p.pid);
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
  // One start at a time (1.7.10): concurrent or repeated start requests share the in-flight start instead of spawning again.
  function start() {
    if (!S.starting) S.starting = startNow().finally(() => { S.starting = null; });
    return S.starting;
  }
  // Start (if needed) and wait until ComfyUI answers. Used by autostart-on-generate. Resolves true/false; sets lastError.
  async function ensureRunning(timeoutSec) {
    if (await reachable()) return { ok: true, started: false };
    let waitingExternal = false;
    try { await start(); } catch (e) {
      if (await reachable()) return { ok: true, started: false };   // it came up meanwhile (e.g. "already running")
      if (!e.booting) return { ok: false, error: e.message };
      waitingExternal = true;
    }
    // waitingExternal: a ComfyUI we don't own is still starting. Don't spawn; just wait for it to answer.
    if (!ownedPid() && !canStart() && !(await reachable())) {
      const ext = await bootingElsewhere();
      if (!ext) return { ok: false, error: "ComfyUI isn't running and the helper has no launch command for it." };
    }
    const limit = Date.now() + (timeoutSec ?? conf().startTimeoutSec) * 1000;
    let lastScan = 0;
    while (Date.now() < limit) {
      if (await reachable(2000)) return { ok: true, started: true };
      if (!ownedPid()) {
        if (S.state === "crashed" || S.state === "error") return { ok: false, error: S.lastError || "ComfyUI stopped while starting." };
        if (!waitingExternal) return { ok: false, error: S.lastError || "ComfyUI stopped while starting." };
        if (Date.now() - lastScan < 3000) { await sleep(500); continue; }
        lastScan = Date.now();
        const ext = await bootingElsewhere();
        if (!ext) return { ok: false, error: S.lastError || "ComfyUI stopped while starting." };
      }
      await sleep(500);
    }
    return { ok: false, timeout: true, error: `ComfyUI didn't become ready within ${timeoutSec ?? conf().startTimeoutSec} seconds. Check its logs in ⚙ → Connection.` };
  }
  function killTree(pid, sig) {
    if (isWin) { try { spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); } catch {} return; }
    try { process.kill(-pid, sig); return; } catch {}   // its own process group (spawned detached)
    // Not a group leader (adopted after a helper restart, or found by the scan): the process and its children.
    run("pkill", [sig === "SIGKILL" ? "-KILL" : "-TERM", "-P", String(pid)], 4000).then(() => { try { process.kill(pid, sig); } catch {} });
  }
  function stopNow() {
    const p = S.proc, a = S.adopted;
    if (!p && !a) { if (["crashed", "error", "external"].includes(S.state)) setState("stopped"); return Promise.resolve(status()); }
    S.stopping = true; setState("stopping");
    if (!p) {
      // Adopted from the pid file: kill its whole tree, then wait for it to disappear.
      return new Promise((resolve) => {
        const t0 = Date.now();
        killTree(a.pid, "SIGTERM");
        const iv = setInterval(() => {
          if (!alive(a.pid)) { clearInterval(iv); if (S.adopted === a) { S.adopted = null; clearInterval(S.watch); } clearPidFile(a.pid); S.stopping = false; setState("stopped"); return resolve(status()); }
          if (Date.now() - t0 > 6000) killTree(a.pid, "SIGKILL");
          if (Date.now() - t0 > 12000) { clearInterval(iv); resolve(status()); }
        }, 250);
      });
    }
    return new Promise((resolve) => {
      const done = () => resolve(status());
      p.once("close", done);
      killTree(p.pid, "SIGTERM");
      setTimeout(() => { if (S.proc === p) killTree(p.pid, "SIGKILL"); }, 6000).unref?.();
      setTimeout(() => { if (S.proc === p) { S.proc = null; clearPidFile(p.pid); setState("stopped"); done(); } }, 12000).unref?.();
    });
  }
  function stop() {
    if (!ownedPid()) throw Object.assign(new Error("The helper didn't start this ComfyUI, so it won't stop it. Close it where you started it."), { status: 409 });
    return stopNow();
  }
  async function restart() { if (!ownedPid()) throw Object.assign(new Error("The helper didn't start this ComfyUI, so it won't restart it."), { status: 409 }); await stopNow(); return start(); }
  function status() {
    const c = conf(), spec = launchSpec(), pid = ownedPid();
    return {
      mode: c.mode, state: S.state, owned: !!pid, pid, canStart: !!spec, canStop: !!pid, adopted: !!S.adopted,
      launch: spec ? { kind: spec.kind, label: spec.label, command: spec.kind === "custom" ? spec.command : [spec.exe, ...(buildCommand(spec).args)].join(" ") } : null,
      command: c.command, cwd: c.cwd, extraArgs: c.extraArgs, startWithHelper: !!c.startWithHelper, startTimeoutSec: c.startTimeoutSec,
      candidates: S.candidates, lastError: S.lastError, uptime: S.readyAt ? Date.now() - S.readyAt : 0, logSeq: S.seq, platform: process.platform,
      reason: pid ? "" : spec ? "" : c.mode === "manual" ? "Set to manual: you start ComfyUI yourself." : "No launch command set yet.",
    };
  }
  const logs = (since = 0) => ({ lines: S.logs.filter((l) => l.n > since), seq: S.seq });
  async function boot() {
    if (conf().mode === "auto" && !conf().launch) { try { detect(); } catch {} }
    const rec = await fromPidFile();
    if (rec && !ownedPid()) await adopt(rec, "Found the ComfyUI an earlier helper started");
    if (conf().startWithHelper && canStart() && !ownedPid()) { try { await start(); } catch (e) { logLine("helper", e.message); } }
  }
  // Stop-everything (panic): stop what the helper started (also one adopted from the pid file), then close any other
  // ComfyUI server process still around: one still booting (not listening on its port yet, so the by-port search misses it),
  // or a duplicate. Returns how many extra processes it closed.
  async function stopAll() {
    try { if (ownedPid()) await stopNow(); } catch {}
    if (process.env.LMW_COMFY_NO_SCAN === "1") return 0;
    const list = await listComfyProcesses().catch(() => []);
    let n = 0;
    for (const r of list) { if (!alive(r.pid)) continue; killTree(r.pid, "SIGKILL"); n++; }
    if (n) await sleep(500);
    clearPidFile();
    return n;
  }
  const shutdown = async () => { if (ownedPid()) await stopNow(); clearInterval(S.watch); };
  return { status, detect, setConfig, start, stop, restart, ensureRunning, canStart, owned: () => !!ownedPid(), logs, boot, shutdown, reachable, stopAll };
}
