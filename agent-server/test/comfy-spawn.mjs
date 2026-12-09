// ComfyUI spawned more than once? (helper 1.7.10) A slow-booting fake ComfyUI records every spawn. Checks:
// concurrent + repeated Start requests, Start mixed with autostart-on-generate, a helper restart (crash) while ComfyUI is
// still booting (pid file), a ComfyUI started by hand that is still booting (process scan), Stop / stop-everything killing
// the whole tree (launcher + ComfyUI), and a stale pid file whose pid was reused.     node agent-server/test/comfy-spawn.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isComfyCmd } from "../comfyproc.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.join(here, "..", "server.js");
let fails = 0;
const ok = (c, m, x = "") => { console.log((c ? "PASS " : "FAIL ") + m + (!c && x ? "  — " + x : "")); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const TOKEN = "spawn-test";

// Slow-booting fake ComfyUI: logs its pid at spawn, listens only after <delay> ms.
const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-spawn-stub-"));
fs.mkdirSync(path.join(stubDir, "ComfyUI"));
const stub = path.join(stubDir, "ComfyUI", "main.py");
fs.writeFileSync(stub, `import sys, os, time, json
from http.server import BaseHTTPRequestHandler, HTTPServer
port, delay, log = sys.argv[1], int(sys.argv[2]), sys.argv[3]
open(log, "a").write("spawn %d\\n" % os.getpid())
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        b = json.dumps({"system": {"argv": []}, "devices": []}).encode()
        self.send_response(200); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(b)
    def log_message(self, *a): pass
time.sleep(delay / 1000)
try:
    HTTPServer(("127.0.0.1", int(port)), H).serve_forever()
except OSError as e:
    open(log, "a").write("bindfail %d\\n" % os.getpid()); sys.exit(1)
`);
const q = (s) => JSON.stringify(s);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function scenario(name, { delay = 3000, startWithHelper = false } = {}) {
  const cport = await freePort();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-spawn-"));
  const log = path.join(home, "spawns.log"); fs.writeFileSync(log, "");
  const cmd = `python3 ${q(stub)} ${cport} ${delay} ${q(log)}`;
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ token: TOKEN, workspaceRoots: [home], browser: { enabled: false }, comfyProc: { mode: "custom", command: cmd, startTimeoutSec: 30, startWithHelper }, comfyGpu: { autoFreeMin: 0 } }));
  const spawns = () => fs.readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("spawn ")).map((l) => Number(l.split(" ")[1]));
  const helpers = [];
  const startHelper = async () => {
    const port = await freePort();
    const h = spawn(process.execPath, [server, "--port", String(port), "--config", path.join(home, "config.json"), "--comfyui-url", `http://127.0.0.1:${cport}`, "--no-sillytavern", "--no-panic-window"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: home, USERPROFILE: home } });
    let out = ""; h.stdout.on("data", (d) => (out += d)); h.stderr.on("data", (d) => (out += d));
    for (let i = 0; i < 150 && !/rig helper/.test(out); i++) await sleep(100);
    helpers.push(h);
    const H = `http://127.0.0.1:${port}`;
    const api = async (p, body) => { const r = await fetch(H + p, { method: body !== undefined ? "POST" : "GET", headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" }, body: body !== undefined ? JSON.stringify(body) : undefined }); return { status: r.status, j: await r.json().catch(() => null) }; };
    return { h, api };
  };
  const cleanup = () => { for (const h of helpers) try { h.kill("SIGKILL"); } catch {} for (const p of spawns()) { try { process.kill(p, "SIGKILL"); } catch {} } };
  return { name, home, cport, log, spawns, startHelper, cleanup, pidFile: path.join(home, "comfyui-proc.json") };
}

// --- 1. concurrent + repeated Start, plus autostart-on-generate at the same time ---
{
  const s = await scenario("concurrent");
  const a = await s.startHelper();
  const rs = await Promise.all([1, 2, 3, 4, 5, 6].map(() => a.api("/api/comfyui/proc/start", {})));
  await sleep(700);
  const rs2 = await Promise.all([a.api("/api/comfyui/proc/start", {}), a.api("/api/comfyui/proc/start", {})]);
  ok(rs.every((r) => r.status === 200) && rs2.every((r) => r.status === 200), "8 Start requests while booting all answered 200 (shared start)", rs.map((r) => r.status).join(","));
  await sleep(3500);
  ok(s.spawns().length === 1, "concurrent + repeated Start: exactly one ComfyUI spawned", `spawns=${s.spawns().length}`);
  const st = await a.api("/api/comfyui/proc");
  ok(st.j.state === "running" && st.j.owned, "state running, owned", JSON.stringify({ state: st.j.state, owned: st.j.owned }));
  ok(fs.existsSync(s.pidFile), "pid file written under the helper's folder");
  const stop = await a.api("/api/comfyui/proc/stop", {});
  await sleep(800);
  ok(stop.status === 200 && s.spawns().every((p) => !alive(p)), "Stop ends the ComfyUI (and its launcher)", `alive=${s.spawns().filter(alive)}`);
  ok(!fs.existsSync(s.pidFile), "pid file removed after Stop");
  s.cleanup();
}

// --- 2. Start from the page + autostart on generate at the same moment ---
{
  const s = await scenario("start+generate");
  const a = await s.startHelper();
  const wf = { "3": { class_type: "KSampler", inputs: {} } };
  await Promise.all([
    a.api("/api/comfyui/proc/start", {}),
    a.api("/api/comfyui/gpu/load", { ckpt: "x.safetensors" }),
    a.api("/api/comfyui/proc/start", {}),
  ]);
  await sleep(3800);
  ok(s.spawns().length === 1, "Start button + Load (autostart) together: exactly one ComfyUI spawned", `spawns=${s.spawns().length}`);
  void wf;
  await a.api("/api/comfyui/proc/stop", {});
  s.cleanup();
}

// --- 3. helper crash / restart while ComfyUI is still booting ---
{
  const s = await scenario("helper restart", { delay: 5000 });
  const a = await s.startHelper();
  await a.api("/api/comfyui/proc/start", {});
  await sleep(800);
  a.h.kill("SIGKILL"); await sleep(700);
  ok(s.spawns().length === 1 && alive(s.spawns()[0]), "the booting ComfyUI outlives a helper crash");
  const b = await s.startHelper();
  await sleep(1500);
  let st = await b.api("/api/comfyui/proc");
  ok(st.j.owned && st.j.adopted && st.j.state === "starting", "new helper adopts it from the pid file (owned, Starting…)", JSON.stringify({ owned: st.j.owned, adopted: st.j.adopted, state: st.j.state }));
  const r = await Promise.all([b.api("/api/comfyui/proc/start", {}), b.api("/api/comfyui/proc/start", {})]);
  ok(r.every((x) => x.status === 200), "Start after the restart is accepted as the same instance", r.map((x) => x.status + " " + (x.j.error || "")).join(" | "));
  await sleep(5500);
  ok(s.spawns().length === 1, "helper restart while booting: no second ComfyUI", `spawns=${s.spawns().length}`);
  st = await b.api("/api/comfyui/proc");
  ok(st.j.state === "running", "adopted ComfyUI becomes running once it answers", st.j.state);
  const stop = await b.api("/api/comfyui/proc/stop", {});
  await sleep(800);
  ok(stop.status === 200 && s.spawns().every((p) => !alive(p)), "Stop on the new helper ends the adopted ComfyUI tree", `status=${stop.status} alive=${s.spawns().filter(alive)}`);
  s.cleanup();
}

// --- 4. a ComfyUI started by hand that is still booting (no pid file) ---
{
  const s = await scenario("manual booting", { delay: 5000 });
  const manual = spawn("python3", [stub, String(s.cport), "5000", s.log], { stdio: "ignore", detached: true });
  const a = await s.startHelper();
  await sleep(600);
  const r = await a.api("/api/comfyui/proc/start", {});
  ok(r.status === 409 && /still starting/i.test(r.j.error || ""), "Start while a hand-started ComfyUI is booting: refused with a clear message", `${r.status} ${r.j?.error}`);
  await sleep(5500);
  ok(s.spawns().length === 1, "no second ComfyUI spawned", `spawns=${s.spawns().length}`);
  try { process.kill(-manual.pid, "SIGKILL"); } catch {}
  s.cleanup();
}

// --- 5. stop-everything closes a booting helper-started ComfyUI and its launcher ---
// (The panic route itself is local-only with its own token and is covered by panic.mjs; here the helper's stopAll, which the
// panic "close" step now calls, is exercised directly.)
{
  const s = await scenario("panic", { delay: 20000 });
  const { makeComfyProc } = await import("../comfyproc.js");
  const cfg = JSON.parse(fs.readFileSync(path.join(s.home, "config.json"), "utf8"));
  const cp = makeComfyProc({ cfg, save: () => {}, comfyUrl: () => `http://127.0.0.1:${s.cport}`, dir: s.home });
  await cp.start();
  await sleep(800);
  const launcher = JSON.parse(fs.readFileSync(s.pidFile, "utf8")).pid;
  const tree = [launcher, ...s.spawns()];
  ok(tree.length >= 2 && tree.every(alive), "booting ComfyUI + its launcher (shell) running", JSON.stringify(tree));
  await cp.stopAll();
  await sleep(1200);
  ok(tree.every((p) => !alive(p)), "stop-everything closes the booting ComfyUI and its launcher", `still alive: ${tree.filter(alive)}`);
  s.cleanup();
}

// --- 5b. stop-everything also closes a booting ComfyUI started by hand (not listening yet, so the by-port search misses it) ---
{
  const s = await scenario("panic manual", { delay: 20000 });
  const manual = spawn("python3", [stub, String(s.cport), "20000", s.log], { stdio: "ignore", detached: true });
  const { makeComfyProc } = await import("../comfyproc.js");
  const cfg = JSON.parse(fs.readFileSync(path.join(s.home, "config.json"), "utf8"));
  const cp = makeComfyProc({ cfg, save: () => {}, comfyUrl: () => `http://127.0.0.1:${s.cport}`, dir: s.home });
  await sleep(800);
  ok(alive(manual.pid), "hand-started booting ComfyUI running");
  const n = await cp.stopAll();
  await sleep(800);
  ok(!alive(manual.pid) && n >= 1, "stop-everything closes it too", `closed=${n} alive=${alive(manual.pid)}`);
  s.cleanup();
}

// --- 6. stale pid file (pid reused by an unrelated process) is ignored ---
{
  const s = await scenario("stale pidfile", { delay: 500 });
  fs.writeFileSync(s.pidFile, JSON.stringify({ pid: process.pid, start: "1", at: 0 }));
  const a = await s.startHelper();
  await sleep(1200);
  ok(s.spawns().length === 0, "startWithHelper off: nothing started at boot", `spawns=${s.spawns().length}`);
  const st = await a.api("/api/comfyui/proc");
  ok(!st.j.owned && !fs.existsSync(s.pidFile), "stale pid file (different start time) ignored and removed", JSON.stringify({ owned: st.j.owned }));
  s.cleanup();
}

// --- 7. command-line matching for the process scan ---
ok(isComfyCmd('"D:\\ComfyUI_windows_portable\\python_embeded\\python.exe" -s ComfyUI\\main.py --windows-standalone-build'), "scan: portable python … ComfyUI\\main.py");
ok(isComfyCmd("python3 /home/me/ComfyUI/main.py --listen 127.0.0.1"), "scan: checkout python3 …/ComfyUI/main.py");
ok(isComfyCmd("C:\\Users\\me\\AppData\\Local\\Programs\\ComfyUI\\ComfyUI.exe"), "scan: desktop ComfyUI.exe");
ok(!isComfyCmd("python main.py") && !isComfyCmd("node server.js") && !isComfyCmd("C:\\ComfyUI\\Uninstall ComfyUI.exe"), "scan: unrelated python main.py / node / uninstaller ignored");

console.log(fails ? `\n${fails} FAILED` : "\nAll ComfyUI spawn tests passed");
process.exit(fails ? 1 : 0);
