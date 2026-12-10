// Python for the helper's installers (1.7.16).
// The kohya sd-scripts trainer needs a real 64-bit Python 3.10 or 3.11. This module
//   · detects one (PATH first; the Windows Store `python.exe` alias stub never counts),
//   · when none is usable lets the caller ASK the user (the site shows an in-page dialog) and then, on "yes",
//       – finds an existing suitable Python that just isn't on PATH (py -0p, the registry, the usual folders) and adds
//         its folder + Scripts to the USER Path (registry, REG_EXPAND_SZ kept, no duplicates, no setx, no admin), or
//       – downloads python.org's Python 3.11.9 installer, verifies its published checksum, installs it per user and
//         silently, and makes sure the user Path has it,
//   · updates the helper's own process.env.PATH so the install carries on at once,
//   · returns the ABSOLUTE path of the interpreter to use, so the venv never depends on PATH order.
// Non-Windows: detect only; the caller shows manual steps.
// Every effect on the machine goes through a small `sys` adapter (realSystem / simSystem), so tests never touch a real PC.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFile } from "node:child_process";

// Pinned: python.org's Python 3.11.9 (the last 3.11 with Windows installers). sha256 computed from the file served by
// python.org; md5 and size are what python.org's release API publishes for it (api/v2/downloads/release_file, release 878).
export const PY = Object.freeze({
  version: "3.11.9", file: "python-3.11.9-amd64.exe", url: "https://www.python.org/ftp/python/3.11.9/python-3.11.9-amd64.exe",
  sha256: "5ee42c4eee1e6b4464bb23722f90b45303f79442df63083f05322f1785f5fdde", md5: "e8dcd502e34932eebcaf1be056d5cbcd", size: 26216840,
});
export const MIN_MINOR = 10, MAX_MINOR = 11;
const PROBE = "import sys;print('LMWPY',sys.version_info[0],sys.version_info[1],sys.version_info[2],int(sys.maxsize>2**32),sys.executable)";

export class PyDeclined extends Error { constructor(plan, why = "no") { super(why === "no" ? "Python setup was declined." : "Python setup was cancelled."); this.name = "PyDeclined"; this.plan = plan; this.why = why; } }
export class PyError extends Error { constructor(code, msg) { super(msg); this.name = "PyError"; this.code = code; } }

// ---------- pure helpers (unit-tested) ----------
export function parseProbe(out) {
  const m = /LMWPY (\d+) (\d+) (\d+) ([01]) (.+)/.exec(String(out || ""));
  return m ? { major: +m[1], minor: +m[2], micro: +m[3], x64: m[4] === "1", exe: m[5].trim(), version: `${m[1]}.${m[2]}.${m[3]}` } : null;
}
export const isSuitable = (v) => !!v && v.major === 3 && v.minor >= MIN_MINOR && v.minor <= MAX_MINOR && v.x64 === true;
// The Microsoft Store alias (and anything else under WindowsApps) is not a Python we can build a venv from.
export const isStubPath = (p) => /[\\/]windowsapps[\\/]/i.test(String(p || ""));
// `py -0p` lines: " -V:3.11 *        C:\...\python.exe"  or  " -3.11-64       C:\...\python.exe"
export function parsePyList(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) { const m = /([A-Za-z]:\\[^\r\n]*?python(?:w)?\.exe)\s*$/i.exec(line.trim()); if (m && !/pythonw\.exe$/i.test(m[1])) out.push(m[1]); }
  return out;
}
// `reg query KEY /v ExecutablePath` → "    ExecutablePath    REG_SZ    C:\...\python.exe"   (/ve → "(Default)    REG_SZ    C:\...\")
export function parseRegValue(text) {
  for (const line of String(text || "").split(/\r?\n/)) { const m = /\bREG_(?:EXPAND_)?SZ\s+(.+?)\s*$/.exec(line); if (m) return m[1]; }
  return "";
}
export function splitPath(raw) { const p = String(raw || "").split(";"); while (p.length && p[p.length - 1] === "") p.pop(); return p; }
const expandEnv = (s, env) => String(s).replace(/%([^%]+)%/g, (m, k) => { const key = Object.keys(env || {}).find((x) => x.toLowerCase() === k.toLowerCase()); return key ? env[key] : m; });
export const pathKey = (e, env = {}) => expandEnv(String(e).trim().replace(/^"(.*)"$/, "$1"), env).replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
// Add dirs to a Path string: existing entries are kept exactly (order, %VARS%, case), nothing is added twice (compared after
// expanding %VARS%). mode "prepend" puts the new ones first, "append" last. Never truncates.
export function mergePath(raw, dirs, { mode = "append", env = {} } = {}) {
  const parts = splitPath(raw); const have = new Set(parts.map((e) => pathKey(e, env))); const add = [];
  for (const d of dirs) { const k = pathKey(d, env); if (k && !have.has(k)) { have.add(k); add.push(d); } }
  if (!add.length) return { value: String(raw || ""), added: [], changed: false };
  return { value: (mode === "prepend" ? [...add, ...parts] : [...parts, ...add]).join(";"), added: add, changed: true };
}
export function manualSteps(platform, plan = {}) {
  if (platform !== "win32") return [
    "Install Python 3.10 or 3.11 (64-bit) with your package manager, for example  sudo apt install python3.11 python3.11-venv  or  brew install python@3.11.",
    "Check that  python3.11 --version  (or python3.10) works in a terminal.",
    "Restart the helper, then press Install trainer again.",
  ];
  if (plan.found) return [
    `Python ${plan.found.version} is already at ${plan.found.path}. Add its folder and its Scripts folder to your user PATH: Start → type “environment variables” → Edit environment variables for your account → Path → Edit → New.`,
    "Close and reopen the window that runs the helper (so it sees the new PATH).",
    "Press Install trainer again.",
  ];
  return [
    `Download Python ${PY.version} (64-bit) from python.org/downloads/release/python-${PY.version.replace(/\./g, "")}/ and run it.`,
    "Tick “Add python.exe to PATH”, then Install Now. (Python 3.10 or 3.11 only; 3.12 and newer don't work with the trainer yet.)",
    "Close and reopen the window that runs the helper (so it sees the new PATH), then press Install trainer again.",
  ];
}

// ---------- the real machine ----------
export function realSystem({ platform = process.platform, env = process.env, fetchImpl = (...a) => fetch(...a) } = {}) {
  const win = platform === "win32";
  const run = (cmd, args = [], { timeout = 15000, env: e } = {}) => new Promise((res) => {
    try { execFile(cmd, args, { encoding: "utf8", windowsHide: true, timeout, maxBuffer: 4 << 20, env: e || env }, (er, stdout, stderr) => res({ status: er ? (typeof er.code === "number" ? er.code : -1) : 0, stdout: stdout || "", stderr: stderr || "" })); }
    catch (er) { res({ status: -1, stdout: "", stderr: String(er.message) }); }
  });
  const ps = (script, extraEnv = {}) => run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { timeout: 30000, env: { ...env, ...extraEnv } });
  return {
    platform, env, run, exists: (p) => { try { return fs.existsSync(p); } catch { return false; } },
    // The USER Path as stored (unexpanded, with its REG_* kind). Never the system Path.
    async readUserPath() {
      const r = await ps(`$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment'); $raw=''; $kind='ExpandString'
if($k -ne $null){ $v=$k.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); if($v -ne $null){ $raw=[string]$v; $kind=$k.GetValueKind('Path').ToString() } }
@{raw=$raw;kind=$kind} | ConvertTo-Json -Compress`);
      if (r.status !== 0) throw new Error("Couldn't read your user PATH: " + (r.stderr || r.stdout).trim().slice(0, 200));
      const j = JSON.parse(r.stdout.trim()); return { raw: String(j.raw || ""), kind: j.kind === "String" ? "String" : "ExpandString" };
    },
    // Registry write (keeps REG_EXPAND_SZ) + WM_SETTINGCHANGE so new windows see it. No setx: it truncates at 1024 characters.
    async writeUserPath(raw, kind) {
      const r = await ps(`$k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
$k.SetValue('Path',$env:LMW_NEWPATH,[Microsoft.Win32.RegistryValueKind]$env:LMW_PATHKIND)
try { Add-Type -Namespace LmwEnv -Name N -MemberDefinition '[DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr h, uint m, UIntPtr w, string l, uint f, uint t, out UIntPtr r);'
  $x=[UIntPtr]::Zero; [void][LmwEnv.N]::SendMessageTimeout([IntPtr]0xffff,0x1A,[UIntPtr]::Zero,'Environment',2,5000,[ref]$x) } catch {}
'OK'`, { LMW_NEWPATH: raw, LMW_PATHKIND: kind === "String" ? "String" : "ExpandString" });
      if (r.status !== 0 || !/OK/.test(r.stdout)) throw new Error("Couldn't save your user PATH: " + (r.stderr || r.stdout).trim().slice(0, 200));
    },
    mkTmp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-python-")); return d; },
    async rmTmp(d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} },
    async download(url, dest, { onProgress, signal } = {}) {
      const r = await fetchImpl(url, { signal, redirect: "follow" });
      if (!r.ok || !r.body) throw new PyError("download", `python.org answered ${r.status} for the Python installer.`);
      const total = Number(r.headers.get("content-length")) || 0; const sha = crypto.createHash("sha256"), md5 = crypto.createHash("md5"); let n = 0;
      const out = fs.createWriteStream(dest);
      try {
        for await (const chunk of r.body) { sha.update(chunk); md5.update(chunk); n += chunk.length; if (!out.write(chunk)) await new Promise((ok) => out.once("drain", ok)); onProgress?.(n, total); }
      } finally { await new Promise((ok) => out.end(ok)); }
      return { sha256: sha.digest("hex"), md5: md5.digest("hex"), size: n };
    },
    runInstaller(exe, args, { timeout = 20 * 60_000 } = {}) {
      return new Promise((res, rej) => {
        const p = spawn(exe, args, { windowsHide: true, stdio: "ignore" }); const t = setTimeout(() => { try { p.kill(); } catch {} rej(new PyError("installer", "The Python installer took more than 20 minutes and was stopped.")); }, timeout);
        p.on("error", (e) => { clearTimeout(t); rej(new PyError("installer", "Couldn't start the Python installer: " + e.message)); });
        p.on("exit", (c) => { clearTimeout(t); res(c ?? -1); });
      });
    },
  };
}

// ---------- a pretend Windows (tests and the e2e; LMW_PYSETUP_SIM=<json>) ----------
// state: { platform, stub: bool, pathDirs: [..], userPath, kind, pythons: [{ exe, major, minor, micro, x64, registry, launcher }],
//          unix: { "python3.11": {…}, … }, fail: { download, checksum, installer, write }, slowMs, log: [] }
export function simSystem(state) {
  const S = state; S.log ||= []; S.platform ||= "win32"; S.pathDirs ||= []; S.pythons ||= []; S.userPath ??= ""; S.kind ||= "ExpandString"; S.fail ||= {};
  const W = path.win32; const env = { PATH: S.pathDirs.join(";"), LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", ProgramFiles: "C:\\Program Files", USERPROFILE: "C:\\Users\\u", ...(S.env || {}) };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const probeOut = (p) => `LMWPY ${p.major} ${p.minor} ${p.micro ?? 0} ${p.x64 === false ? 0 : 1} ${p.exe}\n`;
  const onPath = () => { const dirs = splitPath(env.PATH).map((d) => pathKey(d, env)); return S.pythons.filter((p) => dirs.includes(pathKey(W.dirname(p.exe), env))); };
  const sim = {
    platform: S.platform, env, state: S, tmp: [],
    exists: (p) => S.pythons.some((x) => x.exe.toLowerCase() === String(p).toLowerCase()) || (S.stub && /windowsapps/i.test(p)),
    async run(cmd, args = []) {
      S.log.push(["run", cmd, ...args].join(" "));
      if (S.platform === "win32") {
        const c = String(cmd).toLowerCase();
        if (c === "where" && args[0] === "python") { const lines = []; for (const d of splitPath(env.PATH)) { const hit = S.pythons.find((p) => pathKey(W.dirname(p.exe), env) === pathKey(d, env)); if (hit) lines.push(hit.exe); if (S.stub && /windowsapps/i.test(d)) lines.push(W.join(expandEnv(d, env), "python.exe")); } return { status: lines.length ? 0 : 1, stdout: lines.join("\r\n"), stderr: "" }; }
        const hit = S.pythons.find((p) => p.exe.toLowerCase() === c);
        if (hit && args[0] === "-c") return { status: 0, stdout: probeOut(hit), stderr: "" };
        if (c === "py" && args[0] === "-0p") { const l = S.pythons.filter((p) => p.launcher); return { status: l.length ? 0 : 1, stdout: l.map((p) => ` -V:${p.major}.${p.minor} ${p.exe}`).join("\r\n"), stderr: "" }; }
        if (c === "reg" && args[0] === "query") {
          const m = /^(HKCU|HKLM)\\Software\\(WOW6432Node\\)?Python\\PythonCore\\(\d+\.\d+)\\InstallPath$/i.exec(args[1] || ""); if (!m) return { status: 1, stdout: "", stderr: "not found" };
          const hit2 = S.pythons.find((p) => `${p.major}.${p.minor}` === m[3] && p.registry && (p.registry === true || String(p.registry).toUpperCase() === m[1].toUpperCase()));
          if (!hit2) return { status: 1, stdout: "", stderr: "not found" };
          return args[2] === "/ve" ? { status: 0, stdout: `\r\n${args[1]}\r\n    (Default)    REG_SZ    ${W.dirname(hit2.exe)}\\\r\n`, stderr: "" } : { status: 0, stdout: `\r\n${args[1]}\r\n    ExecutablePath    REG_SZ    ${hit2.exe}\r\n`, stderr: "" };
        }
        return { status: 1, stdout: "", stderr: "unknown" };
      }
      const u = S.unix?.[cmd]; return u && args[0] === "-c" ? { status: 0, stdout: probeOut(u), stderr: "" } : { status: -1, stdout: "", stderr: "ENOENT" };
    },
    async readUserPath() { return { raw: S.userPath, kind: S.kind }; },
    async writeUserPath(raw, kind) { if (S.fail.write) throw new Error("Access denied (simulated)"); S.userPath = raw; S.kind = kind; S.log.push("writeUserPath " + raw.length); S.writes = (S.writes || 0) + 1; },
    mkTmp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-pysim-")); sim.tmp.push(d); return d; },
    async rmTmp(d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} },
    async download(url, dest, { onProgress, signal } = {}) {
      S.log.push("download " + url); const total = S.size || PY.size;
      if (S.fail.download) throw new PyError("download", "Couldn't reach python.org (simulated).");
      for (let i = 1; i <= 4; i++) { if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" }); await sleep((S.slowMs || 0) / 4); onProgress?.(Math.round((total * i) / 4), total); }
      if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      fs.writeFileSync(dest, "sim-installer");
      return S.fail.checksum ? { sha256: "0".repeat(64), md5: "0".repeat(32), size: total } : { sha256: PY.sha256, md5: PY.md5, size: PY.size };
    },
    async runInstaller(exe, args) {
      S.log.push("installer " + args.join(" ")); S.installerRan = (S.installerRan || 0) + 1; S.installerArgs = args; await sleep(S.installMs || 0);
      if (S.fail.installer) return 1603;
      const exe2 = `${env.LOCALAPPDATA}\\Programs\\Python\\Python311\\python.exe`;
      S.pythons.push({ exe: exe2, major: 3, minor: 11, micro: 9, x64: true, registry: "HKCU", launcher: true });
      if (args.includes("PrependPath=1")) { S.userPath = [`${W.dirname(exe2)}\\`, `${W.dirname(exe2)}\\Scripts\\`, ...splitPath(S.userPath)].join(";"); }
      return 0;
    },
  };
  return sim;
}

// ---------- the flow ----------
export function makePySetup({ sys = realSystem(), keepAwake = null, log = console, dir = "", pin = PY, ttlMs = 60_000 } = {}) {
  const platform = sys.platform, win = platform === "win32"; const P = win ? path.win32 : path.posix;
  let last = null, lastAt = 0, inflight = null;
  const warn = (m) => { try { log.warn?.(m); } catch {} };
  const probe = async (cmd) => { const r = await sys.run(cmd, ["-c", PROBE], { timeout: 15000 }); return r.status === 0 ? parseProbe(r.stdout) : null; };

  // Finds suitable Pythons that are NOT on PATH: py launcher, registry, usual folders. Best (3.11) first.
  async function locate() {
    const cands = [];
    const add = (p) => { if (p && !isStubPath(p) && !cands.some((c) => c.toLowerCase() === p.toLowerCase())) cands.push(p); };
    const py = await sys.run("py", ["-0p"], { timeout: 10000 }); for (const p of parsePyList(py.stdout + "\n" + py.stderr)) add(p);
    for (const hive of ["HKCU\\Software", "HKLM\\Software", "HKLM\\Software\\WOW6432Node"]) for (const ver of ["3.11", "3.10"]) {
      const key = `${hive}\\Python\\PythonCore\\${ver}\\InstallPath`;
      const a = parseRegValue((await sys.run("reg", ["query", key, "/v", "ExecutablePath"], { timeout: 8000 })).stdout);
      if (a) { add(a); continue; }
      const d = parseRegValue((await sys.run("reg", ["query", key, "/ve"], { timeout: 8000 })).stdout);
      if (d) add(P.join(d, "python.exe"));
    }
    const e = sys.env; const local = e.LOCALAPPDATA || (e.USERPROFILE ? P.join(e.USERPROFILE, "AppData", "Local") : ""); const pf = e.ProgramFiles || "C:\\Program Files";
    for (const base of [local && P.join(local, "Programs", "Python"), "C:\\", pf].filter(Boolean)) for (const v of ["311", "310"]) add(P.join(base, "Python" + v, "python.exe"));
    const good = [];
    for (const p of cands) { if (!sys.exists(p)) continue; const v = await probe(p); if (isSuitable(v)) good.push({ path: v.exe || p, version: v.version, minor: v.minor }); }
    good.sort((a, b) => b.minor - a.minor);
    const seen = new Set(); return good.filter((g) => { const k = g.path.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).map(({ minor, ...g }) => g)[0] || null;
  }

  async function detectNow() {
    const d = { platform, ok: false, python: null, problem: null, onPath: [], stub: "", found: null, at: Date.now() };
    if (win) {
      const w = await sys.run("where", ["python"], { timeout: 10000 });
      for (const line of (w.status === 0 ? w.stdout : "").split(/\r?\n/)) {
        const p = line.trim(); if (!p) continue;
        if (isStubPath(p)) { d.stub ||= p; continue; }
        const v = await probe(p); if (v) d.onPath.push({ path: v.exe || p, version: v.version, ok: isSuitable(v), x64: v.x64 });
      }
    } else {
      for (const name of ["python3.11", "python3.10", "python3", "python"]) { const v = await probe(name); if (v && !d.onPath.some((x) => x.path === v.exe)) d.onPath.push({ path: v.exe || name, version: v.version, ok: isSuitable(v), x64: v.x64 }); }
    }
    const good = d.onPath.find((x) => x.ok); if (good) d.python = { path: good.path, version: good.version, onPath: true };
    if (!d.python) { d.problem = d.onPath.length ? "unsuitable" : d.stub ? "stub" : "missing"; if (win) d.found = await locate().catch((e) => (warn("[python] looking for Python failed: " + e.message), null)); }
    d.ok = !!d.python; return d;
  }
  function detect(force = false) {
    if (!force && last && Date.now() - lastAt < ttlMs) return Promise.resolve(last);
    if (inflight) return inflight;
    inflight = detectNow().then((d) => { last = d; lastAt = Date.now(); return d; }).finally(() => { inflight = null; });
    return inflight;
  }
  // Small, secret-free summary for GET /trainer.
  const summary = (d = last) => (d ? { ok: d.ok, version: d.python?.version || "", path: d.python?.path || "", problem: d.problem || "", platform, canAuto: win, found: d.found || null, existing: d.onPath[0] ? { version: d.onPath[0].version, path: d.onPath[0].path } : null, stub: !!d.stub } : null);
  const cached = () => { if (!last || Date.now() - lastAt > ttlMs) detect().catch(() => {}); return summary(); };

  // What to tell the user, and whether 3.11 goes before or after what is already on PATH:
  //  · a real Python is already on PATH (3.12, 3.13, 32-bit …) → APPEND: `python` keeps meaning what it meant;
  //  · nothing real on PATH (missing, or only the Store stub) → PREPEND, so it also comes before the stub's folder.
  function buildPlan(d) {
    const ex = d.onPath[0], mode = d.onPath.length ? "append" : "prepend";
    const why = d.problem === "unsuitable" ? `Python ${ex.version}${ex.x64 === false ? " (32-bit)" : ""} is on your PATH, but the trainer needs a 64-bit Python 3.10 or 3.11.`
      : d.problem === "stub" ? "On this PC, “python” is only the Microsoft Store shortcut, not a real Python. The trainer needs Python 3.10 or 3.11."
      : "Python isn't on this PC's PATH, and the trainer needs Python 3.10 or 3.11.";
    const act = d.found ? `I found Python ${d.found.version} at ${d.found.path}. I can add it to your PATH (your user PATH only; no admin rights).`
      : `I can download Python ${pin.version} from python.org (about ${Math.round(pin.size / 1048576)} MB), check its checksum, and install it just for your Windows user (no admin rights), then add it to your PATH.`;
    const keep = mode === "append" ? ` Your Python ${ex.version} stays the default: the new one is added after it, and the installer uses it by its full path.` : "";
    const plan = { problem: d.problem, action: d.found ? "path" : "install", mode, canAuto: win, message: why, offer: win ? act + keep : "", found: d.found, existing: ex ? { version: ex.version, path: ex.path } : null, stub: d.stub || "", version: d.found?.version || pin.version, sizeMB: d.found ? 0 : Math.round(pin.size / 1048576) };
    plan.manual = manualSteps(platform, plan); return plan;
  }

  // Adds the interpreter's folder and its Scripts folder to the USER Path and to this process's PATH.
  async function addToPath(pyExe, mode) {
    const dirs = [P.dirname(pyExe), P.join(P.dirname(pyExe), "Scripts")];
    const cur = await sys.readUserPath(); const m = mergePath(cur.raw, dirs, { mode, env: sys.env });
    if (m.changed) {
      if (m.value.length > 32000) throw new PyError("path", "Your user PATH is almost full (Windows allows about 32,000 characters), so I didn't change it. Shorten it, then try again.");
      if (dir) { try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "user-path-backup.txt"), cur.raw); } catch {} }
      await sys.writeUserPath(m.value, cur.kind);
    }
    const key = Object.keys(sys.env).find((k) => k.toLowerCase() === "path") || "PATH";
    const pm = mergePath(sys.env[key] || "", dirs, { mode, env: sys.env }); if (pm.changed) sys.env[key] = pm.value;
    return { added: m.added, changed: m.changed, processChanged: pm.changed, mode };
  }

  async function installPython({ mode, progress = () => {}, signal, control = {} }) {
    const hold = keepAwake?.acquire("installing Python"); let tmp = null;
    try {
      tmp = sys.mkTmp(); const dest = path.join(tmp, pin.file);
      progress({ stage: "download", pct: 0, label: `Downloading Python ${pin.version} from python.org…` });
      let got;
      try {
        got = await sys.download(pin.url, dest, { signal, onProgress: (n, t) => { const tot = t || pin.size; progress({ stage: "download", pct: Math.min(99, Math.floor((n / tot) * 100)), bytes: n, total: tot, label: `Downloading Python ${pin.version}… ${Math.round(n / 1048576)} of ${Math.round(tot / 1048576)} MB` }); } });
      } catch (e) { if (signal?.aborted || e.name === "AbortError") throw new PyError("cancelled", "Cancelled."); throw e instanceof PyError ? e : new PyError("download", `Couldn't download Python from python.org: ${e.cause?.code || e.message}`); }
      if (got.sha256 !== pin.sha256 || (pin.md5 && got.md5 !== pin.md5) || (pin.size && got.size !== pin.size)) throw new PyError("checksum", "The Python installer didn't match python.org's published checksum, so I deleted it and did not run it. Try again, or install Python yourself from python.org.");
      progress({ stage: "install", pct: 100, label: "Installing Python (this takes a minute; it can't be stopped safely)…" }); control.installing = true;
      const code = await sys.runInstaller(dest, ["/quiet", "InstallAllUsers=0", `PrependPath=${mode === "prepend" ? 1 : 0}`, "Include_launcher=1", "Include_test=0"]);
      control.installing = false;
      if (code !== 0 && code !== 3010) throw new PyError("installer", `The Python installer stopped with code ${code}. Close other installers and try again, or install Python yourself from python.org.`);
    } finally { control.installing = false; if (tmp) await sys.rmTmp(tmp); hold?.(); }
  }

  // The whole flow. ask(plan) → "yes" | "no" | "cancel"; progress({stage,label,pct}); control is shared with the caller so it can
  // refuse to cancel while the installer runs. Returns { path, version, how } (absolute interpreter) or throws PyDeclined / PyError.
  async function ensure({ ask, progress = () => {}, signal, control = {} } = {}) {
    progress({ stage: "check", label: "Checking for Python…" });
    const d = await detect(true);
    if (d.ok) return { path: d.python.path, version: d.python.version, how: "already on PATH" };
    const plan = buildPlan(d);
    if (!plan.canAuto) throw new PyDeclined(plan, "no");
    const choice = await ask(plan);
    if (choice !== "yes") throw new PyDeclined(plan, choice === "cancel" ? "cancel" : "no");
    if (d.found) {
      progress({ stage: "path", label: `Adding Python ${d.found.version} to your PATH…` });
      const r = await addToPath(d.found.path, plan.mode); last = null; lastAt = 0;
      return { path: d.found.path, version: d.found.version, how: r.changed ? "found on the PC and added to PATH" : "found on the PC (already on your user PATH)" };
    }
    await installPython({ mode: plan.mode, progress, signal, control });
    progress({ stage: "path", label: "Making sure Python is on your PATH…" });
    const f = await locate();
    if (!f) throw new PyError("verify", "Python was installed, but I couldn't find it afterwards. Close and reopen the helper, then press Install again.");
    await addToPath(f.path, plan.mode);
    last = null; lastAt = 0;
    return { path: f.path, version: f.version, how: "installed from python.org and added to PATH" };
  }
  return { detect, cached, summary, ensure, addToPath, locate, buildPlan, installPython, pin, sys };
}
