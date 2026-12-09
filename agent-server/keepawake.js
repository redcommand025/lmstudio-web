// Keep the PC awake while the helper is working (1.7.15).
// Windows only. While at least one job is active (training, downloads, installs, image generation, a chat reply), the
// helper holds SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) so Windows doesn't go to sleep on idle.
// ES_DISPLAY_REQUIRED is NOT set, so the screen can still turn off. No admin rights, no powercfg changes.
// Node can't call kernel32 directly, so ONE hidden PowerShell child holds the state on its main thread. It exits by
// itself when the helper's PID disappears, so a crash or a closed helper never leaves the PC stuck awake. It is also
// killed (with its process tree) once the work count has been 0 for the grace period.
// Only idle sleep is blocked: Start → Sleep, closing a laptop lid or a low-battery sleep can still sleep the PC.
import { spawn, spawnSync } from "node:child_process";

export const ES_CONTINUOUS = 0x80000000;
export const ES_SYSTEM_REQUIRED = 0x00000001;
// Deliberately never 0x00000002 (ES_DISPLAY_REQUIRED).
export const HOLD_FLAGS = ES_CONTINUOUS | ES_SYSTEM_REQUIRED; // 0x80000001 (as a signed 32-bit number)
export const DEFAULT_GRACE_MS = 2 * 60_000;

// The PowerShell script. Runs on the main thread, which keeps the execution state until it exits.
export function buildScript(parentPid) {
  const pid = Math.max(1, Math.floor(Number(parentPid)) || 0);
  return [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    "  $sig = '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);'",
    "  Add-Type -MemberDefinition $sig -Name Power -Namespace LmwKeepAwake",
    "  $r = [LmwKeepAwake.Power]::SetThreadExecutionState([uint32]2147483649)", // ES_CONTINUOUS | ES_SYSTEM_REQUIRED (0x80000001; decimal because PowerShell reads 0x8… as a negative Int32)
    "  if ($r -eq 0) { [Console]::Out.WriteLine('LMW-KEEPAWAKE fail'); exit 2 }",
    "  [Console]::Out.WriteLine('LMW-KEEPAWAKE ok')",
    `  try { $p = [System.Diagnostics.Process]::GetProcessById(${pid}); $p.WaitForExit() } catch { }`, // helper gone → fall through
    "  [void][LmwKeepAwake.Power]::SetThreadExecutionState([uint32]2147483648)",
    "} catch { [Console]::Out.WriteLine('LMW-KEEPAWAKE fail ' + $_.Exception.Message); exit 3 }",
  ].join("\n");
}
export function buildArgs(parentPid) {
  const enc = Buffer.from(buildScript(parentPid), "utf16le").toString("base64");
  return ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", enc];
}
export function decodeScript(args) { const i = args.indexOf("-EncodedCommand"); return i < 0 ? "" : Buffer.from(args[i + 1], "base64").toString("utf16le"); }

function defaultKill(child, { platform }) {
  if (!child || child.exitCode != null) return;
  if (platform === "win32" && child.pid) { try { spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 8000 }); } catch {} }
  try { child.kill(); } catch {}
}

export function makeKeepAwake({
  platform = process.platform, spawnImpl = spawn, killImpl = defaultKill, pid = process.pid, graceMs = DEFAULT_GRACE_MS,
  enabled = true, log = console, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now, exe = "powershell.exe",
} = {}) {
  const jobs = new Map(); // token → reason
  let seq = 0, on = enabled !== false, child = null, ready = false, err = "", graceTimer = null, graceUntil = 0, spawns = 0;
  const win = platform === "win32";
  const warn = (m) => { try { log.warn?.(m); } catch {} };
  const info = (m) => { try { log.info?.(m); } catch {} };

  function stopChild(why) {
    const c = child; child = null; ready = false;
    if (!c) return;
    try { killImpl(c, { platform }); } catch (e) { warn(`[keepawake] couldn't stop the PowerShell child: ${e.message}`); }
    info(`[keepawake] released (${why})`);
  }
  function startChild() {
    if (!win || child) return;
    try {
      const args = buildArgs(pid);
      const c = spawnImpl(exe, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      spawns++;
      child = c; ready = false; err = "";
      c.stdout?.on?.("data", (d) => {
        const s = String(d);
        if (/LMW-KEEPAWAKE ok/.test(s)) { ready = true; info("[keepawake] holding: Windows won't sleep on idle while the helper is working"); }
        else if (/LMW-KEEPAWAKE fail/.test(s)) { err = "Windows refused the request (" + s.replace(/\s+/g, " ").trim().slice(0, 160) + ")"; warn("[keepawake] " + err); }
      });
      c.stderr?.on?.("data", (d) => { err = String(d).replace(/\s+/g, " ").trim().slice(0, 200) || err; });
      c.on?.("error", (e) => { if (child === c) { child = null; ready = false; err = "Couldn't start PowerShell: " + e.message; warn("[keepawake] " + err); } });
      c.on?.("exit", (code) => { if (child === c) { child = null; ready = false; if (!err) err = `The PowerShell helper exited (code ${code}).`; warn("[keepawake] " + err); } });
    } catch (e) { child = null; ready = false; err = "Couldn't start PowerShell: " + e.message; warn("[keepawake] " + err); }
  }
  function cancelGrace() { if (graceTimer) { clearTimer(graceTimer); graceTimer = null; } graceUntil = 0; }
  function sync() {
    if (!on) { cancelGrace(); stopChild("setting is off"); return; }
    if (jobs.size > 0) { cancelGrace(); startChild(); return; }
    // No work: keep holding for the grace period, then let go.
    if (child && !graceTimer) {
      graceUntil = now() + graceMs;
      graceTimer = setTimer(() => { graceTimer = null; graceUntil = 0; if (jobs.size === 0) stopChild("no work for " + Math.round(graceMs / 1000) + " s"); }, graceMs);
      graceTimer.unref?.();
    }
  }

  // acquire(reason) → release(). Release is idempotent, so a finally{} and an error handler can both call it.
  function acquire(reason = "working") {
    const token = ++seq;
    jobs.set(token, String(reason || "working"));
    try { sync(); } catch (e) { warn("[keepawake] " + e.message); }
    let done = false;
    return () => { if (done) return; done = true; jobs.delete(token); try { sync(); } catch (e) { warn("[keepawake] " + e.message); } };
  }
  // Run fn() with a hold; always released, also when fn throws or its promise rejects.
  async function hold(reason, fn) { const rel = acquire(reason); try { return await fn(); } finally { rel(); } }
  function setEnabled(v) { const n = v !== false; if (n === on) return status(); on = n; try { sync(); } catch (e) { warn("[keepawake] " + e.message); } return status(); }

  function status() {
    const counts = new Map();
    for (const r of jobs.values()) counts.set(r, (counts.get(r) || 0) + 1);
    const reasons = [...counts].map(([r, n]) => (n > 1 ? `${r} ×${n}` : r));
    const grace = jobs.size === 0 && !!graceTimer;
    let state = "idle";
    if (!on || !win) state = "off";
    else if (child && (jobs.size > 0 || grace)) state = "awake";
    else if (jobs.size > 0 && !child) state = err ? "idle" : "awake"; // spawn pending
    return {
      state, enabled: on, supported: win, platform, jobs: jobs.size, reasons, grace,
      graceLeftSec: grace ? Math.max(0, Math.round((graceUntil - now()) / 1000)) : 0,
      verified: !!(child && ready), ...(err ? { error: err } : {}),
      why: !win ? "Only Windows needs this." : !on ? "Turned off in Settings." : "",
    };
  }
  function shutdown() { cancelGrace(); jobs.clear(); stopChild("helper closing"); }
  return { acquire, hold, setEnabled, status, shutdown, _spawns: () => spawns };
}
