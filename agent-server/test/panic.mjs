// "Press this to stop everything" (panic.js) with stubbed exec/fetch: every step runs in order, one failing step doesn't block
// the rest, and the routes refuse anything that isn't local + tokened.
import http from "node:http";
import { makePanic, pickKills, parseListeners, panicArgs } from "../panic.js";
import { PS_SCRIPT, PAGE_HTML } from "../panic-window.js";
let fails = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`); if (!ok) fails++; };

function rig({ platform = "win32", failExec = () => false, failFetch = () => false, tsInstalled = true } = {}) {
  const calls = [], fetches = [], order = [], state = { exited: 0, tsWatchStopped: 0, aborted: 0, locked: 0, st: 0, comfyProc: 0 };
  const winRows = "8188|9100|python.exe|C:\\ComfyUI\\python_embeded\\python.exe -s ComfyUI\\main.py --port 8188\r\n8000|9200|node.exe|node server.js\r\n1234|9300|LM Studio.exe|LM Studio.exe --server\r\n8188|9999|chrome.exe|chrome.exe\r\n";
  const exec = async (cmd, args = []) => {
    const line = [cmd, ...args].join(" "); calls.push(line); order.push(line);
    if (failExec(line)) return { code: 1, stdout: "", stderr: "denied", error: "denied" };
    if (cmd === "powershell.exe") return { code: 0, stdout: winRows, stderr: "" };
    if (/tailscale/i.test(cmd) && !tsInstalled) return { code: -1, stdout: "", stderr: "", error: "not found" };
    if (cmd === "lsof") { const p = /TCP:(\d+)/.exec(line)[1]; return { code: 0, stdout: p === "8188" ? "9100\n" : "", stderr: "" }; }
    if (cmd === "ps") return { code: 0, stdout: "python python main.py\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const fetchFn = async (url, opts = {}) => {
    fetches.push(`${opts.method || "GET"} ${url}`); order.push(`fetch ${opts.method || "GET"} ${url}`);
    if (failFetch(url)) throw new Error("connect ECONNREFUSED");
    if (url.endsWith("/api/v1/models")) return { ok: true, json: async () => ({ models: [{ key: "a", loaded_instances: [{ id: "a-1" }, { id: "a-2" }] }] }) };
    return { ok: true, json: async () => ({}) };
  };
  const p = makePanic({
    port: 8765, platform, exec, fetch: fetchFn, token: "T0KEN".repeat(6), dir: null, exitDelayMs: 20, hardExitMs: 60000, selfPids: [4242],
    log: { info() {}, warn() {} },
    abortRuns: () => { state.aborted++; order.push("abortRuns"); return 2; },
    comfyBase: () => "http://127.0.0.1:8188", lmUrl: () => "http://localhost:1234", lmToken: () => "", stPort: () => 8000,
    lockVault: () => { state.locked++; order.push("lockVault"); return { ok: true, locked: 3 }; },
    stopSillyTavern: async () => { state.st++; order.push("stopST"); }, stopComfyProc: async () => { state.comfyProc++; order.push("stopComfyProc"); throw new Error("The helper didn't start this ComfyUI, so it won't stop it."); },
    stopTailscaleWatch: () => { state.tsWatchStopped++; order.push("tsWatchStop"); },
    bearerOk: (t) => t === "helper-bearer", exit: () => { state.exited++; order.push("exit"); }, spawnFn: () => ({ on() {}, unref() {} }), openUrl: () => {},
  });
  return { p, calls, fetches, order, state };
}
const wait = async (p, ms = 4000) => { const t0 = Date.now(); while (p.status().state !== "done" && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 10)); await new Promise((r) => setTimeout(r, 80)); };
const stepState = (p) => Object.fromEntries(p.status().steps.map((s) => [s.id, s.state]));

// ---------- pure helpers ----------
{
  const rows = parseListeners("8188|9100|python.exe|x main.py\n1234|9300|LM Studio.exe|a\n8000|9200|node.exe|node server.js\n8188|4242|python.exe|main.py\nbad line\n");
  check("parseListeners reads rows", rows.length === 4);
  const k = pickKills(rows, { comfyPort: 8188, stPort: 8000, lmPort: 1234, selfPids: [4242] });
  check("pickKills picks ComfyUI, SillyTavern and LM Studio, never the helper", k.map((x) => x.why).sort().join() === "ComfyUI,LM Studio,SillyTavern", JSON.stringify(k));
  check("pickKills ignores unrelated listeners (chrome on 8188, ssh on 8000)", pickKills([{ port: 8188, pid: 1, name: "chrome.exe", cmd: "chrome" }, { port: 8000, pid: 2, name: "ssh.exe", cmd: "ssh" }], { comfyPort: 8188, stPort: 8000, lmPort: 1234 }).length === 0);
  check("panicArgs", panicArgs(["--no-panic-window"], {}).off && panicArgs(["--panic-window"], {}).force && panicArgs([], { LMW_NO_PANIC_WINDOW: "1" }).off && !panicArgs([], {}).off);
  check("PS script is plain ASCII, has the label and the token header", !/[^\x00-\x7f]/.test(PS_SCRIPT) && PS_SCRIPT.includes("Press this to stop everything") && PS_SCRIPT.includes("X-Panic-Token") && PAGE_HTML.includes("Press this to stop everything"));
}

// ---------- every step runs, in order ----------
{
  const { p, calls, fetches, order, state } = rig();
  p.run(); await wait(p);
  const s = stepState(p);
  check("all steps finished and the helper exits", p.status().state === "done" && state.exited === 1, JSON.stringify(s));
  check("step order", JSON.stringify(p.STEPS) === JSON.stringify(["abort", "comfy", "lm", "lock", "close", "browser", "tsfunnel", "tsdown", "tsservice", "exit"]));
  check("1 aborts running jobs", state.aborted === 1);
  const cf = fetches.filter((f) => f.includes(":8188")).map((f) => f.replace("POST http://127.0.0.1:8188", ""));
  check("2 ComfyUI /interrupt, /queue, /free in order", cf.join() === "/interrupt,/queue,/free", cf.join());
  check("3 LM Studio: both loaded instances unloaded through the API", fetches.filter((f) => f.endsWith("/api/v1/models/unload")).length === 2 && !calls.some((c) => c.startsWith("lms ")));
  check("4 vault locked", state.locked === 1);
  check("5 SillyTavern stopped, helper-ComfyUI stop attempted", state.st === 1 && state.comfyProc === 1);
  check("5 ComfyUI (8188), SillyTavern (8000) and LM Studio (1234) listeners killed by pid with /T /F", ["9100", "9200", "9300"].every((pid) => calls.includes(`taskkill /PID ${pid} /T /F`)) && !calls.some((c) => c.includes("/PID 9999")));
  check("5 LM Studio killed by name too", calls.includes("taskkill /IM LM Studio.exe /T /F"));
  check("6 browser step is skipped, with a reason", s.browser === "skipped" && p.status().steps.find((x) => x.id === "browser").note.length > 10);
  check("7 Tailscale funnel reset, then tailscale down, then service/app quit", calls.some((c) => c === "tailscale funnel reset") && calls.some((c) => c === "tailscale down") && calls.includes("taskkill /IM tailscale-ipn.exe /F") && calls.includes("net stop Tailscale"));
  const iFun = order.indexOf("tailscale funnel reset"), iDown = order.indexOf("tailscale down"), iClose = order.indexOf("taskkill /IM LM Studio.exe /T /F"), iExit = order.indexOf("exit");
  check("Tailscale goes down after the apps are closed and before the helper exits", iClose < iFun && iFun < iDown && iDown < order.indexOf("net stop Tailscale") && order.indexOf("net stop Tailscale") < iExit);
  check("the helper's own Tailscale re-check is stopped before Tailscale goes down", state.tsWatchStopped === 1 && order.indexOf("tsWatchStop") < iFun);
  check("stages are ordered abort → comfy → lm → lock → close", order.indexOf("abortRuns") < order.indexOf("fetch POST http://127.0.0.1:8188/interrupt") && order.indexOf("fetch POST http://127.0.0.1:8188/free") < order.indexOf("fetch GET http://localhost:1234/api/v1/models") && order.indexOf("lockVault") < order.indexOf("stopST"));
  check("pressing twice runs it once", (p.run(), true) && state.aborted === 1);
}

// ---------- one failing step doesn't block the rest ----------
{
  const r = rig({ failFetch: (u) => u.includes(":8188/interrupt"), failExec: (l) => l === "tailscale funnel reset" || l === "taskkill /PID 9100 /T /F" || l === "net stop Tailscale" });
  r.p.run(); await wait(r.p);
  const s = stepState(r.p), steps = r.p.status().steps;
  check("ComfyUI /interrupt failing → that step failed, but /queue and /free were still tried", s.comfy === "failed" && r.fetches.some((f) => f.endsWith("/queue")) && r.fetches.some((f) => f.endsWith("/free")), JSON.stringify(s));
  check("a kill failing → close step failed, other kills still ran", s.close === "failed" && r.calls.includes("taskkill /PID 9200 /T /F") && r.calls.includes("taskkill /PID 9300 /T /F"));
  check("funnel reset failing → falls back to turning 443 and 8443 off, then still runs tailscale down", r.calls.includes("tailscale funnel --https=443 off") && r.calls.includes("tailscale funnel --https=8443 off") && r.calls.includes("tailscale down") && s.tsdown === "ok", JSON.stringify(s));
  check("net stop failing (no admin) → reported, helper still exits", s.tsservice === "failed" && /admin/i.test(steps.find((x) => x.id === "tsservice").note) && r.state.exited === 1);
  check("steps after failures still ran (lock, exit)", r.state.locked === 1 && s.exit === "ok" && r.p.status().state === "done");
}
{
  // an exception thrown by a dependency, and a step that hangs
  const calls = []; let exited = 0;
  const p = makePanic({ port: 8765, platform: "linux", token: "x".repeat(30), exitDelayMs: 10, hardExitMs: 60000, log: { info() {}, warn() {} }, timeouts: { abort: 100, comfy: 100 },
    abortRuns: () => new Promise(() => {}), lockVault: () => { throw new Error("boom"); },
    exec: async (c, a) => { calls.push([c, ...a].join(" ")); return { code: c === "tailscale" ? 0 : 1, stdout: "", stderr: "", error: "x" }; },
    fetch: async () => { throw new Error("down"); }, comfyBase: () => "http://127.0.0.1:1", lmUrl: () => "http://127.0.0.1:1", stopSillyTavern: async () => { throw new Error("st"); }, exit: () => { exited++; } });
  p.run(); await wait(p, 8000);
  const s = stepState(p);
  check("a hanging step times out and the run continues", s.abort === "failed" && /took longer/.test(p.status().steps[0].note) && p.status().state === "done" && exited === 1, JSON.stringify(s));
  check("a throwing dependency is a failed step, not a crash", s.lock === "failed" && s.close === "failed", JSON.stringify(s));
  check("non-Windows: tailscale still goes down, no Windows-only calls", calls.includes("tailscale down") && s.tsservice === "skipped" && !calls.some((c) => c.startsWith("taskkill") || c.startsWith("net ")));
}
{
  // lms fallback when the API can't be reached
  const r = rig({ failFetch: (u) => u.includes(":1234") });
  r.p.run(); await wait(r.p);
  check("LM Studio API unreachable → falls back to `lms unload --all`", r.calls.includes("lms unload --all") && stepState(r.p).lm === "ok");
}

// ---------- HTTP: local + token only ----------
{
  const { p, state } = rig();
  const server = http.createServer((req, res) => { if (!p.handle(req, res)) { res.writeHead(404); res.end("other"); } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const p2 = makePanic({ port, platform: "linux", token: "S".repeat(32), log: { info() {}, warn() {} }, exec: async () => ({ code: 0, stdout: "", stderr: "" }), fetch: async () => ({ ok: true, json: async () => ({}) }), bearerOk: (t) => t === "helper-bearer", exit: () => { state.exited++; }, exitDelayMs: 10, hardExitMs: 60000, spawnFn: () => ({ on() {}, unref() {} }), openUrl: () => {} });
  server.removeAllListeners("request");
  server.on("request", (req, res) => { if (!p2.handle(req, res)) { res.writeHead(404); res.end("other"); } });
  const TOK = p2.token;
  const req = (method, path, headers = {}) => new Promise((resolve) => {
    const r = http.request({ host: "127.0.0.1", port, method, path, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => { let b = ""; res.on("data", (d) => b += d); res.on("end", () => resolve({ status: res.statusCode, body: b })); });
    r.on("error", () => resolve({ status: 0, body: "" })); r.end();
  });
  check("no token → 403 on status", (await req("GET", "/panic/status")).status === 403);
  check("wrong token → 403 on stop", (await req("POST", "/panic/stop", { "X-Panic-Token": "nope" })).status === 403);
  check("the helper's own bearer token is NOT enough to stop everything", (await req("POST", "/panic/stop", { Authorization: "Bearer helper-bearer" })).status === 403);
  check("Funnel header (Tailscale-Funnel-Request) + right token → 403", (await req("POST", "/panic/stop", { "X-Panic-Token": TOK, "Tailscale-Funnel-Request": "?1" })).status === 403);
  check("X-Forwarded-For + right token → 403", (await req("POST", "/panic/stop", { "X-Panic-Token": TOK, "X-Forwarded-For": "1.2.3.4" })).status === 403);
  check("Tailscale-User-Login header + right token → 403", (await req("GET", "/panic/status", { "X-Panic-Token": TOK, "Tailscale-User-Login": "a@b" })).status === 403);
  check("public Host header (as Funnel forwards it) + right token → 403", (await req("POST", "/panic/stop", { "X-Panic-Token": TOK, Host: "rig.tail1234.ts.net" })).status === 403);
  check("foreign Origin (a web page) + right token → 403", (await req("POST", "/panic/stop", { "X-Panic-Token": TOK, Origin: "https://redcommand025.github.io" })).status === 403);
  check("the page itself is also refused through Funnel", (await req("GET", "/panic", { Host: "rig.tail1234.ts.net", "Tailscale-Funnel-Request": "?1" })).status === 403);
  check("none of those started anything", p2.status().state === "idle");
  // non-loopback socket address (unit)
  check("a non-loopback peer is rejected by localCheck", p2.localCheck({ socket: { remoteAddress: "100.101.102.103" }, headers: { host: `127.0.0.1:${port}` } }) === "not local" && p2.localCheck({ socket: { remoteAddress: "192.168.1.5" }, headers: { host: `127.0.0.1:${port}` } }) === "not local");
  check("IPv6 loopback is accepted", p2.localCheck({ socket: { remoteAddress: "::1" }, headers: { host: `[::1]:${port}` } }) === "");
  const page = await req("GET", "/panic");
  check("GET /panic serves the page locally, with no token in it", page.status === 200 && page.body.includes("Press this to stop everything") && !page.body.includes(TOK));
  check("status with the token works and starts idle", JSON.parse((await req("GET", "/panic/status", { "X-Panic-Token": TOK })).body).state === "idle");
  const open = await req("POST", "/panic/open", { Authorization: "Bearer helper-bearer" });
  check("/panic/open accepts the helper bearer locally (for --panic-window)", open.status === 200);
  check("/health-style paths aren't taken over", (await req("GET", "/health")).body === "other");
  const stop = await req("POST", "/panic/stop", { "X-Panic-Token": TOK });
  check("right token from localhost starts the run (202)", stop.status === 202);
  await wait(p2);
  check("…and it finishes and exits the helper", p2.status().state === "done" && state.exited === 1);
  server.close();
}


// ---------- window spawn + heartbeat fallback ----------
{
  const os = await import("node:os"), fsp = await import("node:fs"), pathm = await import("node:path");
  const mk = (opts = {}) => {
    const d = fsp.mkdtempSync(pathm.join(os.tmpdir(), "lmw-panic-"));
    const spawns = [], opened = [], logs = [];
    const p = makePanic({ port: 8765, platform: "win32", dir: d, token: "W".repeat(30), helloTimeoutMs: 150, exitDelayMs: 5, hardExitMs: 60000,
      log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) }, openUrl: (u) => opened.push(u),
      spawnFn: (cmd, args, o) => { const c = { cmd, args, o, exitCode: null, killed: false, on(ev, fn) { (this.h ||= {})[ev] = fn; }, unref() {}, kill() { this.killed = true; } }; spawns.push(c); return c; },
      exec: async () => ({ code: 0, stdout: "", stderr: "" }), fetch: async () => ({ ok: true, json: async () => ({}) }), ...opts });
    return { p, d, spawns, opened, logs };
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  {
    const { p, spawns } = mk();
    p.openWindow();
    const ps = spawns.find((c) => c.cmd === "powershell.exe");
    check("PowerShell window is spawned", !!ps);
    check("spawn options do NOT include windowsHide (it hid the WinForms window)", ps && !("windowsHide" in ps.o), JSON.stringify(ps?.o && Object.keys(ps.o)));
    check("PowerShell still gets -WindowStyle Hidden for its console", ps && ps.args.includes("-WindowStyle") && ps.args[ps.args.indexOf("-WindowStyle") + 1] === "Hidden");
    check("the script gets a log-file path, and the token only through the environment", ps && /panic-window\.log$/.test(ps.o.env.LMW_PANIC_LOG) && ps.o.env.LMW_PANIC_TOKEN === p.token && !ps.args.join(" ").includes(p.token));
  }
  {
    const { p, opened, logs } = mk();
    p.openWindow();
    await sleep(400);
    check("no check-in within the timeout → browser fallback opened", opened.length === 1 && opened[0].startsWith("http://127.0.0.1:8765/panic#t="), JSON.stringify(opened.map((u) => u.split("#")[0])));
    check("…and one console line says why, without the token", logs.filter((l) => /didn't check in/.test(l)).length === 1 && !logs.join(" ").includes(p.token), logs.join(" | ").slice(0, 200));
  }
  {
    const { p, opened } = mk({ helloTimeoutMs: 250 });
    p.openWindow();
    // the window checks in via POST /panic/hello
    const server = http.createServer((req, res) => { if (!p.handle(req, res)) { res.writeHead(404); res.end(); } });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const pt = server.address().port;
    const r = await new Promise((resolve) => { const q = http.request({ host: "127.0.0.1", port: pt, method: "POST", path: "/panic/hello", headers: { Host: `127.0.0.1:8765`, "X-Panic-Token": p.token } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); }); q.end(); });
    const bad = await new Promise((resolve) => { const q = http.request({ host: "127.0.0.1", port: pt, method: "POST", path: "/panic/hello", headers: { Host: `127.0.0.1:8765` } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); }); q.end(); });
    await sleep(500);
    check("POST /panic/hello needs the token", r === 200 && bad === 403, `${r} ${bad}`);
    check("a check-in from the window → no browser fallback", opened.length === 0, JSON.stringify(opened.length));
    server.close();
  }
  {
    const d = fsp.mkdtempSync(pathm.join(os.tmpdir(), "lmw-panic-"));
    const spawns = [], opened = [], logs = [];
    const p = makePanic({ port: 8765, platform: "win32", dir: d, token: "W".repeat(30), helloTimeoutMs: 5000, log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) }, openUrl: (u) => opened.push(u),
      spawnFn: (cmd, args, o) => { const c = { cmd, on(ev, fn) { (this.h ||= {})[ev] = fn; }, unref() {}, kill() {} }; spawns.push(c); return c; } });
    p.openWindow();
    fsp.writeFileSync(pathm.join(d, "panic-window.log"), "ERROR: Add-Type failed\n");
    spawns[0].h.exit(1);
    check("PowerShell exits before checking in → browser fallback, and the log path is printed", opened.length === 1 && logs.some((l) => /exited \(code 1\)/.test(l)) && logs.some((l) => l.includes("panic-window.log")), logs.join(" | ").slice(0, 250));
  }
  {
    // --panic-window while the old window is alive but never checked in → a new PowerShell window is started
    const { p, spawns } = mk({ helloTimeoutMs: 5000 });
    p.openWindow();
    const r1 = p.openWindow({ force: true });
    check("--panic-window restarts a window that never checked in", spawns.filter((c) => c.cmd === "powershell.exe").length === 2 && spawns[0].killed && !r1.already, JSON.stringify(r1));
  }
}

console.log(fails ? `\n${fails} FAILED` : "\nall panic tests passed");
process.exit(fails ? 1 : 0);
