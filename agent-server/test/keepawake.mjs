// Keep the PC awake while working (helper 1.7.15): refcount, grace period, release on error paths, spawn args, toggle,
// non-Windows no-op, spawn failure, the ComfyUI prompt tracker, and the wiring into the helpers.  node agent-server/test/keepawake.mjs
// PowerShell is never started: spawn is mocked. Timers are fake (a manual clock).
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeKeepAwake, buildArgs, decodeScript, DEFAULT_GRACE_MS } from "../keepawake.js";
import { makePromptTracker } from "../comfy.js";
import { ModelJobs } from "../modeljobs.js";

let fails = 0;
const ok = (c, m, x = "") => { console.log((c ? "PASS " : "FAIL ") + m + (!c && x ? "  — " + x : "")); if (!c) fails++; };
const here = path.dirname(fileURLToPath(import.meta.url));

function rig({ platform = "win32", spawnThrows = false, ...o } = {}) {
  const t = { now: 1_000_000, timers: [] };
  const spawned = [], killed = [], logs = [];
  const spawnImpl = (exe, args, opts) => {
    if (spawnThrows) throw new Error("spawn ENOENT");
    const c = new EventEmitter(); c.pid = 4000 + spawned.length; c.exitCode = null; c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    spawned.push({ exe, args, opts, c }); return c;
  };
  const ka = makeKeepAwake({
    platform, spawnImpl, killImpl: (c) => { killed.push(c.pid); c.exitCode = 0; }, pid: 777, graceMs: 120_000, log: { info: (m) => logs.push(m), warn: (m) => logs.push("WARN " + m) },
    now: () => t.now, setTimer: (fn, ms) => { const x = { fn, at: t.now + ms, off: false, unref() {} }; t.timers.push(x); return x; }, clearTimer: (x) => { if (x) x.off = true; }, ...o,
  });
  const advance = (ms) => { t.now += ms; for (const x of t.timers.filter((x) => !x.off && x.at <= t.now)) { x.off = true; x.fn(); } };
  return { ka, spawned, killed, logs, advance, t };
}

// --- spawn args ---
{
  const { ka, spawned } = rig();
  const rel = ka.acquire("training a LoRA");
  const s = spawned[0];
  ok(spawned.length === 1 && /powershell/i.test(s.exe), "first job spawns one PowerShell");
  const a = s.args;
  ok(a.includes("-NoProfile") && a.includes("-WindowStyle") && a[a.indexOf("-WindowStyle") + 1] === "Hidden" && a.includes("-NonInteractive"), "args: -NoProfile -WindowStyle Hidden", a.join(" ").slice(0, 80));
  ok(s.opts.windowsHide === true, "windowsHide: true");
  const script = decodeScript(a);
  ok(/SetThreadExecutionState/.test(script) && /kernel32\.dll/.test(script), "script P/Invokes kernel32 SetThreadExecutionState");
  ok(/\[uint32\]2147483649/.test(script), "sets ES_CONTINUOUS | ES_SYSTEM_REQUIRED (0x80000001)");
  ok(!/2147483651|0x80000003|DISPLAY/i.test(script), "never sets ES_DISPLAY_REQUIRED (screen may turn off)");
  ok(/GetProcessById\(777\)/.test(script) && /WaitForExit/.test(script), "exits when the helper's PID (777) is gone");
  ok(!/powercfg|runas|Start-Process.*-Verb/i.test(script), "no powercfg, no elevation");
  ok(/EncodedCommand/.test(a.join(" ")) && decodeScript(buildArgs(5)).includes("GetProcessById(5)"), "script is passed as -EncodedCommand");
  rel();
}

// --- refcount + grace ---
{
  const { ka, spawned, killed, advance } = rig();
  ok(ka.status().state === "idle" && spawned.length === 0, "idle with no jobs: nothing spawned");
  const r1 = ka.acquire("training a LoRA"), r2 = ka.acquire("downloading x.safetensors"), r3 = ka.acquire("training a LoRA");
  let st = ka.status();
  ok(spawned.length === 1, "three jobs share ONE PowerShell");
  ok(st.state === "awake" && st.jobs === 3 && st.reasons.includes("training a LoRA ×2") && st.reasons.includes("downloading x.safetensors"), "status lists the reasons", JSON.stringify(st.reasons));
  r1(); r1(); // idempotent
  ok(ka.status().jobs === 2, "release is idempotent (double release counts once)");
  r2(); r3();
  st = ka.status();
  ok(killed.length === 0 && st.state === "awake" && st.grace && st.jobs === 0 && st.graceLeftSec === 120, "last release: still awake in the grace period", JSON.stringify(st));
  advance(119_000);
  ok(killed.length === 0 && ka.status().state === "awake", "119 s later: still held");
  const r4 = ka.acquire("chat reply");
  advance(10_000);
  ok(killed.length === 0 && spawned.length === 1 && !ka.status().grace, "a new job inside the grace period reuses the child and cancels the timer (no flicker)");
  r4();
  advance(DEFAULT_GRACE_MS + 1);
  ok(killed.length === 1 && killed[0] === spawned[0].c.pid, "after the grace period the child (and tree) is killed");
  ok(ka.status().state === "idle", "state is idle after release");
  const r5 = ka.acquire("again"); ok(spawned.length === 2, "a later job starts a fresh child"); r5();
}
ok(DEFAULT_GRACE_MS === 120_000, "default grace is 2 minutes");

// --- error-path release ---
{
  const { ka, advance, killed } = rig();
  await ka.hold("job", async () => 1);
  ok(ka.status().jobs === 0, "hold(): released after success");
  let threw = false; try { await ka.hold("job", async () => { throw new Error("boom"); }); } catch { threw = true; }
  ok(threw && ka.status().jobs === 0, "hold(): released when the job throws");
  let rel; try { rel = ka.acquire("x"); throw new Error("fail"); } catch { rel(); }
  ok(ka.status().jobs === 0, "try/catch release path");
  advance(130_000); ok(killed.length === 1, "nothing left held after errors");
}

// --- setting off / on ---
{
  const { ka, spawned, killed } = rig({ enabled: false });
  const rel = ka.acquire("training");
  ok(ka.status().state === "off" && !ka.status().enabled && spawned.length === 0, "setting off: never spawns, state off");
  ka.setEnabled(true);
  ok(spawned.length === 1 && ka.status().state === "awake", "turning it on while a job runs holds right away");
  ka.setEnabled(false);
  ok(killed.length === 1 && ka.status().state === "off", "turning it off while holding releases at once (no grace)");
  rel();
}

// --- not Windows ---
{
  const { ka, spawned } = rig({ platform: "linux" });
  const rel = ka.acquire("training"); rel();
  const st = ka.status();
  ok(spawned.length === 0 && st.state === "off" && st.supported === false, "non-Windows: does nothing, status off/unsupported");
}

// --- failures never throw ---
{
  const { ka, logs } = rig({ spawnThrows: true });
  let threw = false; let rel; try { rel = ka.acquire("training"); } catch { threw = true; }
  ok(!threw && ka.status().error && /Couldn't start PowerShell/.test(ka.status().error), "spawn failure: no throw, error in status");
  ok(logs.some((l) => /WARN \[keepawake\]/.test(l)), "spawn failure is logged");
  rel();
  const r2 = rig(); r2.ka.acquire("x"); r2.spawned[0].c.stdout.emit("data", "LMW-KEEPAWAKE fail Add-Type blocked\n");
  ok(/refused/.test(r2.ka.status().error || ""), "a 'fail' line from PowerShell is reported");
  r2.spawned[0].c.exitCode = 3; r2.spawned[0].c.emit("exit", 3);
  ok(r2.ka.status().state === "idle" && r2.ka.status().jobs === 1, "child that dies early: status falls back, job count kept");
  const r3 = rig(); r3.ka.acquire("x"); r3.spawned[0].c.stdout.emit("data", "LMW-KEEPAWAKE ok\n");
  ok(r3.ka.status().verified === true, "'ok' line marks it verified");
  r3.ka.shutdown(); ok(r3.killed.length === 1 && r3.ka.status().jobs === 0, "shutdown() kills the child");
}

// --- ComfyUI prompt tracker ---
{
  const { ka, advance, killed } = rig();
  let queue = { queue_running: [[0, "p1"]], queue_pending: [[1, "p2"]] }, down = false;
  const fetchImpl = async () => { if (down) throw new Error("ECONNREFUSED"); return { ok: true, json: async () => queue }; };
  const pt = makePromptTracker({ keepAwake: ka, base: () => "http://x", fetchImpl, pollMs: 3000, maxMisses: 3, now: () => 0 });
  pt.track("p1"); pt.track("p2"); pt.track("p1");
  ok(pt.size() === 2 && ka.status().jobs === 2, "tracker: one hold per queued prompt");
  await pt.poll(); ok(pt.size() === 2, "tracker: both still queued → held");
  queue = { queue_running: [[1, "p2"]], queue_pending: [] }; await pt.poll();
  ok(pt.size() === 1 && ka.status().jobs === 1, "tracker: finished prompt released");
  queue = { queue_running: [], queue_pending: [] }; await pt.poll();
  ok(pt.size() === 0 && ka.status().jobs === 0, "tracker: queue empty → all released");
  pt.track("p3"); down = true; await pt.poll(); await pt.poll(); ok(pt.size() === 1, "tracker: 2 misses → still held");
  await pt.poll(); ok(pt.size() === 0 && ka.status().jobs === 0, "tracker: ComfyUI unreachable → released after 3 misses");
  pt.stop(); advance(130_000); ok(killed.length === 1, "tracker: child gone after the grace period");
}

// --- ModelJobs wiring: released on success and on error ---
{
  const { ka } = rig();
  const mj = new ModelJobs({ lmstudioUrl: "http://127.0.0.1:1" }, { warn() {}, info() {} }, ka);
  mj._run = async () => {};
  mj.start({ model: "a" }); await new Promise((r) => setTimeout(r, 5));
  ok(ka.status().jobs === 0, "ModelJobs: released when the job ends");
  mj._run = async () => { throw new Error("crash"); };
  mj.start({ model: "b" }); await new Promise((r) => setTimeout(r, 5));
  ok(ka.status().jobs === 0, "ModelJobs: released when the job crashes");
}

// --- wiring present in the source (guards against a hook being dropped) ---
{
  const src = (f) => fs.readFileSync(path.join(here, "..", f), "utf8");
  const has = (f, re, m) => ok(re.test(src(f)), "wired: " + m);
  has("loracreate.js", /awakeFor\("gathering training images"/, "Create LoRA gathering");
  has("loracreate.js", /awakeFor\("training a LoRA"/, "kohya training (try/finally)");
  has("loracreate.js", /acquire\("installing the LoRA trainer"\)[\s\S]*\.finally\([^\n]*awake\?\.\(\)/, "kohya trainer install");
  has("loras.js", /acquire\("downloading[\s\S]*?awake\(\);[\s\S]*?pump\(\)/, "model / LoRA downloads (released in finally)");
  has("sillytavern.js", /acquire\(`SillyTavern \$\{name\}`\)[\s\S]*awake\(\)/, "SillyTavern install/update");
  has("runs.js", /job\.then\(awake, awake\)/, "chat + agent runs (rig-side streaming)");
  has("modeljobs.js", /acquire\("loading a model"\)/, "LM Studio model load");
  has("comfy.js", /prompts\.track\(/, "ComfyUI prompts through the proxy");
  has("server.js", /keepAwake\.hold\("generating an image"/, "generate_image tool");
  has("server.js", /keepAwake\.acquire\("chat reply"\)/, "/lmstudio chat streaming");
  has("server.js", /\/api\/keepawake/, "status endpoint");
  has("server.js", /keepAwake\.shutdown\(\)/, "released on helper shutdown");
}

console.log(fails ? `\n${fails} FAILED` : "\nAll keep-awake checks passed");
process.exit(fails ? 1 : 0);
