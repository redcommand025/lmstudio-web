// Measured memory for the GPU tab (helper 1.5.1).
// ComfyUI's /system_stats only knows what PyTorch reserved (torch_vram_total). That misses the CUDA context, cuDNN/cuBLAS
// workspaces, non-PyTorch allocations, and everything ComfyUI keeps in system RAM after offloading a model. So we measure the
// processes themselves:
//   · which processes: the ComfyUI the helper started (+ its children) and whatever listens on ComfyUI's port (+ children);
//     LM Studio by process name (+ children, e.g. its engine workers).
//   · VRAM per process: nvidia-smi --query-compute-apps (Linux, TCC). On Windows (WDDM) nvidia-smi usually says [N/A] per
//     process, so we read the "GPU Process Memory" performance counters (Dedicated Usage / Shared Usage) instead.
//   · whole GPU: nvidia-smi --query-gpu=memory.used,memory.total.
//   · RAM per process: working set (Windows) / RSS (Linux, macOS).
// Every command is async with a timeout, results are cached for a few seconds, and anything missing (no NVIDIA GPU, no
// PowerShell, localized counter names) just leaves that number out.
import { execFile } from "node:child_process";

const MiB = 1024 * 1024;
const isLocalHost = (h) => /^(127\.\d+\.\d+\.\d+|localhost|0\.0\.0\.0|::1|\[::1\]|::)$/i.test(String(h || ""));

export function defaultRunner(cmd, args, { timeout = 8000 } = {}) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 16 * MiB, encoding: "utf8" }, (err, stdout, stderr) => {
        resolve({ ok: !err, code: err ? (err.code ?? 1) : 0, stdout: String(stdout || ""), stderr: String(stderr || ""), notFound: err?.code === "ENOENT" });
      });
    } catch (e) { resolve({ ok: false, code: 1, stdout: "", stderr: String(e.message || e), notFound: e.code === "ENOENT" }); }
  });
}

// Test runner: { "<cmd> <first arg>": "stdout" | { stdout, ok, notFound } }; anything unknown is "not found".
export function fixtureRunner(map) {
  return async (cmd, args) => {
    const keys = [cmd + " " + (args || []).join(" "), cmd + " " + ((args || [])[0] || ""), cmd.split(/[\\/]/).pop() + " " + ((args || [])[0] || ""), cmd];
    for (const k of keys) {
      if (map[k] === undefined) continue;
      const v = map[k];
      if (typeof v === "string") return { ok: true, code: 0, stdout: v, stderr: "" };
      return { ok: v.ok !== false, code: v.ok === false ? 1 : 0, stdout: v.stdout || "", stderr: v.stderr || "", notFound: !!v.notFound };
    }
    return { ok: false, code: "ENOENT", stdout: "", stderr: "not found", notFound: true };
  };
}

const num = (s) => { const t = String(s ?? "").trim(); if (!t || /n\/a|not supported|\[/i.test(t)) return null; const n = Number(t); return Number.isFinite(n) ? n : null; };

// nvidia-smi --query-gpu=index,name,memory.used,memory.total --format=csv,noheader,nounits  (MiB)
export function parseNvGpus(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const p = line.split(",").map((x) => x.trim()); if (p.length < 4) continue;
    const used = num(p[p.length - 2]), total = num(p[p.length - 1]); if (total == null) continue;
    out.push({ index: num(p[0]) ?? out.length, name: p.slice(1, p.length - 2).join(",") || "GPU", used: used == null ? null : used * MiB, total: total * MiB, free: used == null ? null : Math.max(0, (total - used) * MiB) });
  }
  return out;
}
// nvidia-smi --query-compute-apps=pid,used_memory --format=csv,noheader,nounits → Map(pid → bytes | null when [N/A])
export function parseNvApps(text) {
  const m = new Map();
  for (const line of String(text || "").split(/\r?\n/)) {
    const p = line.split(",").map((x) => x.trim()); if (p.length < 2) continue;
    const pid = num(p[0]); if (!pid) continue;
    const v = num(p[1]); const prev = m.get(pid);
    m.set(pid, v == null ? (prev ?? null) : (prev || 0) + v * MiB);
  }
  return m;
}
// ps -eo pid=,ppid=,rss=,comm=   (rss in KiB)
export function parsePs(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line); if (!m) continue;
    out.push({ pid: +m[1], ppid: +m[2], ram: +m[3] * 1024, name: m[4].trim().split("/").pop() });
  }
  return out;
}
// ss -ltnpH "sport = :8188"  →  users:(("python",pid=123,fd=5))
export function parseSs(text) { const s = new Set(); for (const m of String(text || "").matchAll(/pid=(\d+)/g)) s.add(+m[1]); return [...s]; }
// lsof -t output or netstat -ano lines
export function parseLsof(text) { return String(text || "").split(/\s+/).map(Number).filter((n) => n > 0); }
export function parseNetstat(text, port) {
  const s = new Set();
  for (const line of String(text || "").split(/\r?\n/)) {
    const p = line.trim().split(/\s+/);
    if (p.length >= 5 && /^TCP$/i.test(p[0]) && new RegExp(`[:.]${port}$`).test(p[1]) && /LISTEN/i.test(p[3])) { const pid = Number(p[4]); if (pid > 0) s.add(pid); }
  }
  return [...s];
}
// The PowerShell script's JSON (see WIN_SCRIPT).
export function parseWin(json) {
  let j; try { j = JSON.parse(String(json || "").trim() || "null"); } catch { j = null; }
  if (!j) return null;
  const arr = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
  const procs = arr(j.procs).map((p) => ({ pid: Number(p.ProcessId), ppid: Number(p.ParentProcessId), name: String(p.Name || ""), ram: Number(p.WorkingSetSize) || 0, priv: Number(p.PrivatePageCount) || 0 })).filter((p) => p.pid > 0);
  const listen = arr(j.listen).map(Number).filter((n) => n > 0);
  const counters = new Map();
  for (const c of arr(j.counters)) {
    const inst = String(c.InstanceName || c.Path || "");
    const pm = /pid_(\d+)/i.exec(inst); if (!pm) continue;
    const pid = +pm[1], path = String(c.Path || "").toLowerCase(), v = Number(c.CookedValue) || 0;
    const e = counters.get(pid) || { dedicated: 0, shared: 0 };
    if (/dedicated/.test(path)) e.dedicated += v; else if (/shared/.test(path)) e.shared += v; else continue;
    counters.set(pid, e);
  }
  return { procs, listen, counters, countersOk: j.countersOk !== false && arr(j.counters).length > 0 };
}
export const winScript = (port) => [
  "$ErrorActionPreference='SilentlyContinue'",
  "$p=@(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,PrivatePageCount)",
  port ? `$l=@(Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen | Select-Object -ExpandProperty OwningProcess)` : "$l=@()",
  "$c=@(); $ok=$true",
  "try { $c=@((Get-Counter -Counter '\\GPU Process Memory(*)\\Dedicated Usage','\\GPU Process Memory(*)\\Shared Usage' -ErrorAction Stop).CounterSamples | Select-Object Path,InstanceName,CookedValue) } catch { $ok=$false }",
  "[pscustomobject]@{procs=$p;listen=$l;counters=$c;countersOk=$ok} | ConvertTo-Json -Depth 4 -Compress",
].join("; ");

export function descendants(procs, roots) {
  const kids = new Map();
  for (const p of procs) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(p.pid); }
  const out = new Set(), stack = [...roots].filter((x) => x > 0);
  while (stack.length) { const x = stack.pop(); if (out.has(x)) continue; out.add(x); for (const k of kids.get(x) || []) if (k !== x) stack.push(k); }
  return out;
}
const LM_NAME = /^(lm studio(\.exe)?|lm-studio|lmstudio(\.exe)?|llmster(\.exe)?|llmworker(\.exe)?)$/i;
export function lmRoots(procs) { return procs.filter((p) => LM_NAME.test(p.name)).map((p) => p.pid); }

export function makeGpuMeter({ run = defaultRunner, platform = process.platform, comfyUrl = () => "http://127.0.0.1:8188", comfyPid = () => null, cacheMs = 4000, timeout = 8000, log = console } = {}) {
  const win = platform === "win32";
  let smi = null;          // the nvidia-smi that worked
  let cache = null, cacheAt = 0, inflight = null;

  async function nvidia(args) {
    const cands = smi ? [smi] : win ? ["nvidia-smi", "C:\\Windows\\System32\\nvidia-smi.exe", "C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe"] : ["nvidia-smi"];
    for (const c of cands) {
      const r = await run(c, args, { timeout });
      if (r.ok) { smi = c; return r.stdout; }
      if (!r.notFound && smi) return null;
    }
    return null;
  }
  function comfyTarget() {
    try { const u = new URL(comfyUrl()); return { local: isLocalHost(u.hostname), port: Number(u.port) || (u.protocol === "https:" ? 443 : 80) }; }
    catch { return { local: false, port: 0 }; }
  }

  async function measureNow() {
    const t = comfyTarget();
    const [gpuTxt, appsTxt] = await Promise.all([
      nvidia(["--query-gpu=index,name,memory.used,memory.total", "--format=csv,noheader,nounits"]),
      nvidia(["--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"]),
    ]);
    const devices = gpuTxt ? parseNvGpus(gpuTxt) : [];
    const apps = appsTxt != null ? parseNvApps(appsTxt) : null;

    let procs = [], listen = [], counters = null, procNote = "";
    if (win) {
      const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", winScript(t.local ? t.port : 0)], { timeout: Math.max(timeout, 12000) });
      const w = r.ok ? parseWin(r.stdout) : null;
      if (w) { procs = w.procs; listen = w.listen; counters = w.countersOk ? w.counters : null; }
      else procNote = "PowerShell didn't answer, so per-process numbers are missing.";
      if (t.local && !listen.length) { const n = await run("netstat", ["-ano", "-p", "TCP"], { timeout }); if (n.ok) listen = parseNetstat(n.stdout, t.port); }
    } else {
      const r = await run("ps", ["-eo", "pid=,ppid=,rss=,comm="], { timeout });
      if (r.ok) procs = parsePs(r.stdout); else procNote = "Couldn't list processes.";
      if (t.local) {
        const s = await run("ss", ["-ltnpH", `sport = :${t.port}`], { timeout });
        if (s.ok) listen = parseSs(s.stdout);
        if (!listen.length) { const l = await run("lsof", ["-nP", `-iTCP:${t.port}`, "-sTCP:LISTEN", "-t"], { timeout }); if (l.ok) listen = parseLsof(l.stdout); }
      }
    }
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    const known = (pid) => !procs.length || byPid.has(pid);

    function group(roots, label) {
      roots = [...new Set(roots.filter((x) => x > 0 && known(x)))];
      if (!roots.length) return null;
      const pids = procs.length ? [...descendants(procs, roots)] : roots;
      let ram = 0, priv = 0, ramOk = false;
      for (const pid of pids) { const p = byPid.get(pid); if (p) { ram += p.ram || 0; priv += p.priv || 0; ramOk = true; } }
      // VRAM: nvidia-smi per process when it has real numbers, else the Windows GPU counters.
      let vram = null, shared = null, vramSource = "";
      if (apps) { let s = 0, any = false; for (const pid of pids) { const v = apps.get(pid); if (typeof v === "number") { s += v; any = true; } } if (any && s > 0) { vram = s; vramSource = "nvidia-smi"; } }
      if (counters) {
        let d = 0, sh = 0, any = false;
        for (const pid of pids) { const c = counters.get(pid); if (c) { d += c.dedicated; sh += c.shared; any = true; } }
        if (any) { if (vram == null) { vram = d; vramSource = "windows-gpu-counters"; } shared = sh; }
        else if (vram == null && devices.length) { vram = 0; vramSource = "windows-gpu-counters"; shared = 0; }
      }
      if (vram == null && apps && devices.length && !win) { vram = 0; vramSource = "nvidia-smi"; }   // listed nothing for these pids: holds no VRAM
      return { label, pids: pids.sort((a, b) => a - b), names: [...new Set(pids.map((p) => byPid.get(p)?.name).filter(Boolean))].slice(0, 6), vram, shared, ram: ramOk ? ram : null, privateBytes: priv || null, vramSource, measured: true };
    }
    const owned = Number(comfyPid()) || 0;
    const comfy = t.local ? group([owned, ...listen], "ComfyUI") : null;
    const lm = group(lmRoots(procs), "LM Studio");
    // Don't count the same process twice (e.g. an LM Studio worker that happens to be a child of the ComfyUI tree).
    if (comfy && lm) {
      const cs = new Set(comfy.pids);
      if (lm.pids.some((p) => cs.has(p))) { lm.pids = lm.pids.filter((p) => !cs.has(p)); lm.overlap = true; }
    }
    const dev = devices[0] || null;
    const totalUsed = devices.reduce((a, d) => a + (d.used || 0), 0);
    const other = devices.length && devices.every((d) => d.used != null) ? Math.max(0, totalUsed - (comfy?.vram || 0) - (lm?.vram || 0)) : null;
    const notes = [];
    if (!devices.length) notes.push(smi === null ? "nvidia-smi isn't available (no NVIDIA GPU or driver tools), so only ComfyUI's own report is shown." : "nvidia-smi didn't list a GPU.");
    if (!t.local) notes.push("ComfyUI runs on another machine, so its processes can't be measured from here.");
    else if (!comfy && procs.length) notes.push(`Couldn't find the process listening on port ${t.port}.`);
    if (win && devices.length && comfy && comfy.vram == null) notes.push("Windows didn't report per-process GPU memory (the \"GPU Process Memory\" counters are missing or named differently).");
    if (procNote) notes.push(procNote);
    return { ok: true, at: Date.now(), platform, devices, device: dev, comfy, lm, other, notes, source: { gpu: devices.length ? "nvidia-smi" : null, perProcess: comfy?.vramSource || lm?.vramSource || null } };
  }

  async function measure(fresh = false) {
    if (!fresh && cache && Date.now() - cacheAt < cacheMs) return cache;
    if (inflight) return inflight;
    inflight = measureNow().catch((e) => { log.warn?.("[gpu] measuring memory failed: " + (e.message || e)); return { ok: false, at: Date.now(), devices: [], device: null, comfy: null, lm: null, other: null, notes: ["Measuring failed: " + String(e.message || e).slice(0, 160)] }; })
      .then((r) => { cache = r; cacheAt = Date.now(); return r; })
      .finally(() => { inflight = null; });
    return inflight;
  }
  return { measure, invalidate: () => { cacheAt = 0; } };
}
