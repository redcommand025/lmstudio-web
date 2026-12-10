// Python for the trainer install (helper 1.7.16): detection (PATH, Store stub, wrong version, py launcher, registry, folders), user-Path
// merging, the install flow (mocked download + installer, checksum mismatch, failures, cancel), and the API that waits for the user's
// answer. Nothing touches a real Python, registry or Path: every effect goes through pysetup.js's `sys` adapter (simSystem).
//   node agent-server/test/pysetup.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { makeLoras } from "../loras.js";
import { makeLoraCreate } from "../loracreate.js";
import { makeKeepAwake } from "../keepawake.js";
import * as PS from "../pysetup.js";
const { makePySetup, simSystem, mergePath, PY, PyDeclined, PyError } = PS;

let fails = 0;
const ok = (c, m, x = "") => { console.log((c ? "PASS " : "FAIL ") + m + (!c && x ? "  — " + x : "")); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(20); } return false; };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const nolog = { info() {}, warn() {} };

const L = "C:\\Users\\u\\AppData\\Local";
const P311 = `${L}\\Programs\\Python\\Python311\\python.exe`, P310 = `${L}\\Programs\\Python\\Python310\\python.exe`, P312 = `C:\\Program Files\\Python312\\python.exe`, P313 = `C:\\Python313\\python.exe`;
const STUB = `${L}\\Microsoft\\WindowsApps`;
const py = (exe, minor, extra = {}) => ({ exe, major: 3, minor, micro: 9, x64: true, ...extra });
const dirOf = (e) => e.slice(0, e.lastIndexOf("\\"));
const mk = (state, o = {}) => { const sys = simSystem(state); const ka = { n: 0, max: 0, cur: 0, acquire() { this.n++; this.cur++; this.max = Math.max(this.max, this.cur); let d = false; return () => { if (!d) { d = true; this.cur--; } }; } }; return { sys, ka, S: makePySetup({ sys, keepAwake: ka, log: nolog, dir: o.dir || "", ...o }) }; };

// ============================================================ pure helpers
ok(PS.parseProbe("LMWPY 3 11 9 1 C:\\x\\python.exe\r\n")?.minor === 11 && PS.parseProbe("junk") === null, "parseProbe");
ok(PS.isSuitable({ major: 3, minor: 10, x64: true }) && PS.isSuitable({ major: 3, minor: 11, x64: true }) && !PS.isSuitable({ major: 3, minor: 12, x64: true }) && !PS.isSuitable({ major: 3, minor: 9, x64: true }) && !PS.isSuitable({ major: 3, minor: 11, x64: false }), "suitable = 64-bit 3.10 or 3.11 only");
ok(PS.isStubPath(`${L}\\Microsoft\\WindowsApps\\python.exe`) && PS.isStubPath("C:\\Program Files\\WindowsApps\\PythonSoftwareFoundation.Python.3.11_x\\python.exe") && !PS.isStubPath(P311), "Windows Store alias / WindowsApps recognised");
ok(JSON.stringify(PS.parsePyList(" -V:3.11 *        C:\\Python311\\python.exe\r\n -3.10-64       D:\\Py 310\\python.exe\r\n -V:3.9  C:\\x\\pythonw.exe\r\nnoise")) === JSON.stringify(["C:\\Python311\\python.exe", "D:\\Py 310\\python.exe"]), "parsePyList (py -0p)");
ok(PS.parseRegValue("\r\nHKEY\\x\r\n    ExecutablePath    REG_SZ    C:\\Python311\\python.exe\r\n") === "C:\\Python311\\python.exe" && PS.parseRegValue("") === "", "parseRegValue");
ok(PY.sha256.length === 64 && PY.md5.length === 32 && /3\.11\.\d+/.test(PY.version) && PY.url.startsWith("https://www.python.org/ftp/python/"), "pinned python.org installer has version, URL, sha256, md5");

// ============================================================ Path merging
{
  const env = { LOCALAPPDATA: L, USERPROFILE: "C:\\Users\\u" };
  const raw = "%USERPROFILE%\\bin;C:\\Tools\\;" + L + "\\Microsoft\\WindowsApps";
  let m = mergePath(raw, ["C:\\Py\\Python311", "C:\\Py\\Python311\\Scripts"], { mode: "append", env });
  ok(m.changed && m.value === raw + ";C:\\Py\\Python311;C:\\Py\\Python311\\Scripts", "append: existing entries kept exactly, new ones last", m.value);
  m = mergePath(raw, ["C:\\Py\\Python311", "C:\\Py\\Python311\\Scripts"], { mode: "prepend", env });
  ok(m.value === "C:\\Py\\Python311;C:\\Py\\Python311\\Scripts;" + raw, "prepend: new ones first (before the WindowsApps stub)", m.value);
  m = mergePath("C:\\Tools;%USERPROFILE%\\py\\", ["c:\\tools\\", "C:\\Users\\u\\py", "C:\\Users\\u\\py\\Scripts"], { env });
  ok(JSON.stringify(m.added) === JSON.stringify(["C:\\Users\\u\\py\\Scripts"]), "no duplicates: case, trailing slash and %VAR% are compared expanded", JSON.stringify(m.added));
  m = mergePath(raw, ["C:\\Tools"], { env }); ok(!m.changed && m.value === raw, "nothing to add → value untouched");
  const big = Array.from({ length: 160 }, (_, i) => "C:\\Some\\Long\\Directory\\Name\\Number" + i).join(";"); // ~5 KB, well past setx's 1024
  m = mergePath(big, ["C:\\Py\\Python311"], { env });
  ok(big.length > 4500 && m.value.length === big.length + ";C:\\Py\\Python311".length && m.value.startsWith(big), "very long Path: no truncation (setx would cut at 1024)", String(m.value.length));
  m = mergePath("", ["C:\\Py"], { env }); ok(m.value === "C:\\Py", "empty Path");
  m = mergePath("A;B;;", ["C"], {}); ok(m.value === "A;B;C", "trailing separators tidied only when adding");
}

// ============================================================ detection
{
  const ctx = (state) => mk({ platform: "win32", pathDirs: ["C:\\Windows\\System32"], ...state });
  let c = ctx({ pythons: [py(P311, 11)], pathDirs: [dirOf(P311), "C:\\Windows"] }); let d = await c.S.detect(true);
  ok(d.ok && d.python.path === P311 && d.python.onPath && !c.S.sys.state.log.some((l) => /^run py |reg query/.test(l)), "3.11 on PATH → ok, nothing else searched");
  c = ctx({ pythons: [py(P312, 12), py(P311, 11)], pathDirs: [dirOf(P312), dirOf(P311)] }); d = await c.S.detect(true);
  ok(d.ok && d.python.path === P311, "3.12 first on PATH but 3.11 also on PATH → the 3.11 path is used (absolute)");
  c = ctx({ stub: true, pathDirs: [STUB] }); d = await c.S.detect(true);
  ok(!d.ok && d.problem === "stub" && d.stub.toLowerCase().includes("windowsapps"), "only the Microsoft Store stub on PATH → problem 'stub'");
  ok(!c.S.sys.state.log.some((l) => /windowsapps/i.test(l) && / -c /.test(l)), "the Store stub is never executed");
  c = ctx({ pathDirs: [] }); d = await c.S.detect(true); ok(!d.ok && d.problem === "missing" && !d.found, "nothing anywhere → 'missing', nothing found");
  c = ctx({ pythons: [py(P312, 12)], pathDirs: [dirOf(P312)] }); d = await c.S.detect(true);
  ok(!d.ok && d.problem === "unsuitable" && d.onPath[0].version === "3.12.9", "3.12 only on PATH → 'unsuitable'");
  c = ctx({ pythons: [py(P313, 13)], pathDirs: [dirOf(P313)] }); d = await c.S.detect(true); ok(d.problem === "unsuitable", "3.13 → unsuitable");
  c = ctx({ pythons: [py(P311, 11, { x64: false })], pathDirs: [dirOf(P311)] }); d = await c.S.detect(true); ok(!d.ok && d.problem === "unsuitable", "32-bit 3.11 is not suitable");
  // off-PATH discovery, one source at a time
  c = ctx({ pythons: [py(P311, 11, { launcher: true })] }); d = await c.S.detect(true); ok(!d.ok && d.found?.path === P311, "found via `py -0p`");
  c = ctx({ pythons: [py(P311, 11, { registry: "HKCU" })] }); d = await c.S.detect(true); ok(d.found?.path === P311, "found via HKCU registry (…\\PythonCore\\3.11\\InstallPath)");
  c = ctx({ pythons: [py(P310, 10, { registry: "HKLM" })] }); d = await c.S.detect(true); ok(d.found?.path === P310, "found via HKLM registry (3.10)");
  c = ctx({ pythons: [py("C:\\Program Files\\Python311\\python.exe", 11, { registry: "HKLM" })] }); d = await c.S.detect(true); ok(d.found?.version === "3.11.9", "found via the Program Files install path");
  c = ctx({ pythons: [py(P311, 11)] }); d = await c.S.detect(true); ok(d.found?.path === P311, "found in %LOCALAPPDATA%\\Programs\\Python\\Python311 (no launcher, no registry)");
  c = ctx({ pythons: [py("C:\\Python310\\python.exe", 10)] }); d = await c.S.detect(true); ok(d.found?.path === "C:\\Python310\\python.exe", "found in C:\\Python310");
  c = ctx({ pythons: [py(P310, 10, { launcher: true }), py(P311, 11, { launcher: true })] }); d = await c.S.detect(true); ok(d.found?.path === P311, "both 3.10 and 3.11 present → 3.11 preferred");
  c = ctx({ pythons: [py(P312, 12, { launcher: true, registry: "HKCU" })] }); d = await c.S.detect(true); ok(!d.found, "an unsuitable Python off PATH isn't offered");
  // non-Windows: detect only
  c = mk({ platform: "linux", unix: { python3: { major: 3, minor: 12, micro: 3, x64: true, exe: "/usr/bin/python3" } } }); d = await c.S.detect(true);
  ok(!d.ok && d.problem === "unsuitable" && !d.found && c.S.summary(d).canAuto === false, "Linux: python3 3.12 → detect only, no auto setup");
  c = mk({ platform: "linux", unix: { "python3.11": { major: 3, minor: 11, micro: 4, x64: true, exe: "/usr/bin/python3.11" } } }); d = await c.S.detect(true);
  ok(d.ok && d.python.path === "/usr/bin/python3.11", "Linux: python3.11 → ok (absolute path)");
}

// ============================================================ ensure(): the flow
{
  // user says NO
  let c = mk({ pathDirs: [STUB], stub: true, userPath: "C:\\keep", pythons: [py(P311, 11, { launcher: true })] }); let asked = null;
  let r = await c.S.ensure({ ask: async (plan) => { asked = plan; return "no"; } }).then(() => null, (e) => e);
  ok(r instanceof PyDeclined && r.why === "no" && asked.problem === "stub" && asked.action === "path" && asked.manual.length === 3, "No → declined with 3 manual steps");
  ok(c.S.sys.state.userPath === "C:\\keep" && !c.S.sys.state.writes && !c.S.sys.state.installerRan && c.ka.n === 0, "No → nothing written, nothing installed, no keep-awake");
  // user says YES, Python exists off-PATH, nothing real on PATH (stub) → PREPEND
  c = mk({ pathDirs: [STUB, "C:\\Windows"], stub: true, userPath: `%USERPROFILE%\\bin;${STUB}`, kind: "ExpandString", pythons: [py(P311, 11, { launcher: true })] });
  r = await c.S.ensure({ ask: async () => "yes" });
  const st = c.S.sys.state;
  ok(r.path === P311 && /added to PATH/.test(r.how), "Yes + existing 3.11 → returns its absolute path", JSON.stringify(r));
  ok(st.userPath === `${dirOf(P311)};${dirOf(P311)}\\Scripts;%USERPROFILE%\\bin;${STUB}`, "stub case: python + Scripts PREPENDED to the USER Path (before WindowsApps), the rest unchanged", st.userPath);
  ok(st.kind === "ExpandString" && st.writes === 1, "REG_EXPAND_SZ kept, one write");
  ok(c.S.sys.env.PATH.startsWith(dirOf(P311) + ";"), "the helper's own process PATH updated (no restart needed)", c.S.sys.env.PATH);
  ok(!st.log.some((l) => /setx/i.test(l)) && !st.installerRan && c.ka.n === 0, "no setx, no installer for an existing Python");
  r = await c.S.ensure({ ask: async () => { throw new Error("must not ask"); } }); ok(r.path === P311 && r.how === "already on PATH", "second run: it's on PATH now, no question, no second write");
  ok(st.writes === 1, "…and the Path isn't written again");
  // unsuitable 3.12 on PATH + existing 3.11 off PATH → APPEND, 3.12 stays first
  c = mk({ pathDirs: [dirOf(P312), "C:\\Windows"], userPath: `${dirOf(P312)};C:\\mine`, pythons: [py(P312, 12), py(P311, 11, { registry: "HKCU" })] });
  asked = null; r = await c.S.ensure({ ask: async (p) => ((asked = p), "yes") });
  ok(asked.problem === "unsuitable" && asked.mode === "append" && /stays the default/.test(asked.offer) && /3\.12/.test(asked.message), "3.12 on PATH → dialog says so, plan is APPEND");
  ok(c.S.sys.state.userPath === `${dirOf(P312)};C:\\mine;${dirOf(P311)};${dirOf(P311)}\\Scripts`, "…3.11 appended after the user's own entries; their 3.12 stays first", c.S.sys.state.userPath);
  ok(r.path === P311 && c.S.sys.env.PATH.split(";")[0] === dirOf(P312) && c.S.sys.env.PATH.endsWith("Scripts"), "…process PATH appended too; absolute 3.11 returned");
  // YES + nothing on the PC → download + install
  c = mk({ pathDirs: ["C:\\Windows"], userPath: "C:\\mine", kind: "String", slowMs: 40 }); const seen = [];
  r = await c.S.ensure({ ask: async () => "yes", progress: (p) => seen.push(p.stage + ":" + (p.pct ?? "")) });
  const S2 = c.S.sys.state;
  ok(S2.installerArgs.join(" ") === "/quiet InstallAllUsers=0 PrependPath=1 Include_launcher=1 Include_test=0", "installer: per-user, silent, PrependPath=1 (nothing on PATH to shadow)", S2.installerArgs.join(" "));
  ok(S2.log.some((l) => l === "download " + PY.url), "downloads the pinned python.org URL");
  ok(r.path === P311 && /installed from python.org/.test(r.how), "installed → absolute path returned", JSON.stringify(r));
  ok(S2.userPath.split(";").filter((x) => /Python311/.test(x)).length === 2 && S2.userPath.endsWith("C:\\mine"), "user Path has python + Scripts once each (the installer's own entry isn't duplicated), existing kept");
  ok(S2.kind === "String" && S2.writes === undefined, "the installer already added them: no extra write, kind untouched");
  ok(seen.includes("download:0") && seen.some((s) => /^download:(25|50|75)$/.test(s)) && seen.includes("install:100") && seen.includes("path:"), "progress: download %, install, path", seen.join(" "));
  ok(c.ka.n >= 1 && c.ka.cur === 0, "keep-awake held for the download + install and released");
  ok(fs.readdirSync(os.tmpdir()).filter((x) => x.startsWith("lmw-pysim-")).every((x) => !fs.readdirSync(path.join(os.tmpdir(), x)).length), "temp installer deleted");
  // YES + 3.12 on PATH + nothing suitable → install with PrependPath=0, then append ourselves
  c = mk({ pathDirs: [dirOf(P313)], userPath: `${dirOf(P313)}`, pythons: [py(P313, 13)] });
  r = await c.S.ensure({ ask: async () => "yes" });
  ok(c.S.sys.state.installerArgs.includes("PrependPath=0"), "3.13 on PATH: installer run with PrependPath=0 (doesn't reorder the user's Python)");
  ok(c.S.sys.state.userPath === `${dirOf(P313)};${dirOf(P311)};${dirOf(P311)}\\Scripts`, "…then 3.11 + Scripts appended after 3.13", c.S.sys.state.userPath);
  // failures
  const bad = async (state, pick) => { const c2 = mk({ pathDirs: ["C:\\Windows"], userPath: "C:\\mine", ...state }); const e = await c2.S.ensure({ ask: async () => "yes" }).then(() => null, (x) => x); return { e, c2 }; };
  let f = await bad({ fail: { checksum: true } });
  ok(f.e instanceof PyError && f.e.code === "checksum" && /checksum/.test(f.e.message) && !f.c2.S.sys.state.installerRan, "checksum mismatch → error, installer NEVER run");
  ok(f.c2.S.sys.state.userPath === "C:\\mine" && f.c2.ka.cur === 0, "…Path untouched, keep-awake released");
  f = await bad({ fail: { download: true } }); ok(f.e?.code === "download" && f.c2.ka.cur === 0, "download failure → clear error, released");
  f = await bad({ fail: { installer: true } }); ok(f.e?.code === "installer" && /1603/.test(f.e.message) && f.c2.S.sys.state.userPath === "C:\\mine" && f.c2.ka.cur === 0, "installer failure (exit 1603) → error, Path untouched, released");
  f = await bad({ pythons: [py(P311, 11, { launcher: true })], fail: { write: true } }); ok(f.e && /Access denied/.test(f.e.message) && f.c2.ka.cur === 0, "Path write failure surfaces");
  f = await bad({ pythons: [py(P311, 11, { launcher: true })], userPath: "x".repeat(32500) }); ok(f.e?.code === "path" && f.c2.S.sys.state.userPath.length === 32500, "a user Path that would pass ~32,000 characters is refused, not corrupted");
  // cancel (abort) during the download
  c = mk({ pathDirs: ["C:\\Windows"], userPath: "C:\\mine", slowMs: 400 }); const ac = new AbortController();
  const pr = c.S.ensure({ ask: async () => "yes", signal: ac.signal, progress: (p) => { if (p.stage === "download" && p.pct >= 25) ac.abort(); } }).then(() => null, (e) => e);
  const e3 = await pr; ok(e3 instanceof PyError && e3.code === "cancelled" && !c.S.sys.state.installerRan && c.ka.cur === 0 && c.S.sys.state.userPath === "C:\\mine", "cancel mid-download → clean: no installer, no Path change, released");
  // Linux: never asks
  c = mk({ platform: "linux", unix: {} }); asked = false;
  r = await c.S.ensure({ ask: async () => { asked = true; return "yes"; } }).then(() => null, (e) => e);
  ok(r instanceof PyDeclined && !asked && r.plan.canAuto === false && /apt install/.test(r.plan.manual.join(" ")), "non-Windows: no question, manual instructions");
  // path backup file
  const bdir = tmp("lmw-pybk-"); c = mk({ pathDirs: [], userPath: "C:\\orig", pythons: [py(P311, 11, { launcher: true })] }, { dir: bdir });
  await c.S.ensure({ ask: async () => "yes" }); ok(fs.readFileSync(path.join(bdir, "user-path-backup.txt"), "utf8") === "C:\\orig", "the old user Path is saved to user-path-backup.txt before changing it");
}

// ============================================================ the API (what the page calls) waits for the answer
const home = tmp("lmw-pyapi-");
function rig(simState, env = {}) {
  const cfg = {}; const loras = makeLoras({ cfg, save() {}, dir: home, log: nolog, comfyBase: () => "http://127.0.0.1:1" });
  const ka = makeKeepAwake({ platform: "linux", log: nolog }); const holds = { n: 0 }; const orig = ka.acquire; ka.acquire = (r) => { holds.n++; (holds.reasons ||= []).push(r); return orig(r); };
  const sys = simSystem(simState); const pySetup = makePySetup({ sys, keepAwake: ka, log: nolog, dir: home });
  const lc = makeLoraCreate({ cfg, save() {}, dir: home, vault: null, loras, log: nolog, keepAwake: ka, pySetup, env: { LMW_HOME: home, LMW_TRAINER_INSTALL_DRY: "1", LMW_BANNED_TAGS_FILE: path.join(home, "none.txt"), LMW_BANNED_TAGS_URL: "", ...env }, version: "test" });
  const send = (res, code, body, h = {}) => { res.writeHead(code, { "Content-Type": "application/json", ...h }); res.end(JSON.stringify(body)); };
  const readJson = (req) => new Promise((r) => { let s = ""; req.on("data", (d) => (s += d)); req.on("end", () => { try { r(JSON.parse(s || "{}")); } catch { r({}); } }); });
  const srv = http.createServer((req, res) => lc.route(req, res, new URL(req.url, "http://x"), { send, readJson, cors: {} }));
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => { const b = `http://127.0.0.1:${srv.address().port}/api/loras/create`; r({ srv, S: sys.state, holds, lc, api: async (p, body) => { const x = await fetch(b + p, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); return { s: x.status, j: await x.json().catch(() => ({})) }; } }); }));
}
{
  // needs-python → waits → yes
  let R = await rig({ pathDirs: [STUB, "C:\\Windows"], stub: true, userPath: "C:\\mine", slowMs: 200 });
  let g = await R.api("/trainer"); ok(g.s === 200 && g.j.install === null, "GET /trainer before any install: install null");
  let r = await R.api("/trainer/install", { confirm: true }); ok(r.s === 200, "POST /trainer/install accepted");
  ok(await until(async () => (await R.api("/trainer")).j.install?.state === "needs-python"), "install STOPS at 'needs-python' and waits");
  g = await R.api("/trainer"); const pl = g.j.install.plan;
  ok(pl.problem === "stub" && pl.action === "install" && pl.canAuto && pl.mode === "prepend" && /Microsoft Store/.test(pl.message) && /python\.org/.test(pl.offer) && pl.manual.length === 3, "plan sent to the page: problem, offer, manual steps");
  await sleep(300); ok((await R.api("/trainer")).j.install.state === "needs-python" && !R.S.installerRan && R.holds.n === 0, "still waiting 300 ms later: nothing downloaded, nothing held awake");
  ok((await R.api("/trainer/python", { choice: "maybe" })).s === 400, "bad choice → 400");
  r = await R.api("/trainer/python", { choice: "yes" }); ok(r.s === 200 && r.j.install.state === "running", "answer yes → running");
  ok(await until(async () => (await R.api("/trainer")).j.install?.state === "done", 10000), "install continues and finishes (git/venv/pip as dry-run commands)");
  g = await R.api("/trainer"); const log = g.j.install.log.join("\n");
  ok(g.j.install.python.path === P311 && /installed from python\.org/.test(g.j.install.python.how), "view reports the interpreter used");
  ok(log.includes(`$ python.exe -m venv`) || /-m venv/.test(log), "venv step ran after Python was ready");
  ok(R.holds.reasons?.includes("installing the LoRA trainer") && R.holds.reasons.includes("installing Python"), "keep-awake held for the install");
  ok((await R.api("/trainer/python", { choice: "yes" })).s === 409, "answering when nothing is waiting → 409");
  R.srv.close();
  // venv must use the absolute interpreter (real commands logged in dry run)
  R = await rig({ pathDirs: [dirOf(P312)], pythons: [py(P312, 12), py(P311, 11, { registry: "HKCU" })], userPath: dirOf(P312) });
  await R.api("/trainer/install", { confirm: true }); await until(async () => (await R.api("/trainer")).j.install?.state === "needs-python");
  await R.api("/trainer/python", { choice: "yes" }); await until(async () => (await R.api("/trainer")).j.install?.state === "done");
  g = await R.api("/trainer"); ok(g.j.install.log.some((l) => l.startsWith("$ " + P311 + " -m venv")) && g.j.install.python.path === P311, "3.12 on PATH: the venv is created with the 3.11 interpreter (its absolute path, not 'python')");
  R.srv.close();
  // no
  R = await rig({ pathDirs: [], userPath: "C:\\mine" });
  await R.api("/trainer/install", { confirm: true }); await until(async () => (await R.api("/trainer")).j.install?.state === "needs-python");
  r = await R.api("/trainer/python", { choice: "no" });
  ok(await until(async () => (await R.api("/trainer")).j.install?.state === "declined"), "answer no → state 'declined' (not an error)");
  g = await R.api("/trainer"); ok(g.j.install.error === "" && g.j.install.plan.manual.length === 3 && !R.S.installerRan && R.S.userPath === "C:\\mine" && R.holds.n === 0, "…manual steps kept, nothing installed or written, never held awake");
  r = await R.api("/trainer/install", { confirm: true }); ok(r.s === 200 && await until(async () => (await R.api("/trainer")).j.install?.state === "needs-python"), "Install again after declining asks again");
  r = await R.api("/trainer/python", { choice: "cancel" }); ok(await until(async () => (await R.api("/trainer")).j.install?.state === "cancelled"), "answer cancel → 'cancelled'");
  R.srv.close();
  // download failure → error state; checksum mismatch
  R = await rig({ pathDirs: [], fail: { checksum: true } });
  await R.api("/trainer/install", { confirm: true }); await until(async () => (await R.api("/trainer")).j.install?.state === "needs-python"); await R.api("/trainer/python", { choice: "yes" });
  ok(await until(async () => (await R.api("/trainer")).j.install?.state === "error"), "checksum mismatch → install ends in 'error'"); g = await R.api("/trainer");
  ok(/checksum/.test(g.j.install.error) && !R.S.installerRan && R.holds.n >= 0, "…with a clear message; the installer never ran");
  r = await R.api("/trainer/install", { confirm: true }); ok(r.s === 200, "…and Install can be pressed again");
  R.srv.close();
  // cancel during download
  R = await rig({ pathDirs: [], slowMs: 2000 });
  await R.api("/trainer/install", { confirm: true }); await until(async () => (await R.api("/trainer")).j.install?.state === "needs-python"); await R.api("/trainer/python", { choice: "yes" });
  await until(async () => (await R.api("/trainer")).j.install?.progress?.stage === "download");
  ok((await R.api("/trainer")).j.install.canCancel === true, "while downloading Python the view says it can be cancelled");
  await R.api("/trainer/python", { choice: "cancel" }); ok(await until(async () => (await R.api("/trainer")).j.install?.state === "cancelled"), "cancel during the Python download → 'cancelled'"); ok(!R.S.installerRan, "…installer not started");
  R.srv.close();
  // panic while waiting / downloading
  R = await rig({ pathDirs: [], slowMs: 2000 });
  await R.api("/trainer/install", { confirm: true }); await until(async () => (await R.api("/trainer")).j.install?.state === "needs-python");
  const n = await R.lc.panic(); ok(n >= 1 && await until(async () => (await R.api("/trainer")).j.install?.state === "cancelled"), "stop-everything while the question is open → cancelled");
  await R.api("/trainer/install", { confirm: true }); await until(async () => (await R.api("/trainer")).j.install?.state === "needs-python"); await R.api("/trainer/python", { choice: "yes" });
  await until(async () => (await R.api("/trainer")).j.install?.progress?.stage === "download"); await R.lc.panic();
  ok(await until(async () => (await R.api("/trainer")).j.install?.state === "cancelled") && !R.S.installerRan, "stop-everything during the Python download → cancelled, installer not started");
  R.srv.close();
  // question times out
  R = await rig({ pathDirs: [] }, { LMW_PYSETUP_ASK_MS: "150" });
  await R.api("/trainer/install", { confirm: true }); ok(await until(async () => (await R.api("/trainer")).j.install?.state === "cancelled", 3000), "nobody answers → the install gives up (cancelled) instead of waiting forever"); R.srv.close();
  // Python fine already → no question
  R = await rig({ pathDirs: [dirOf(P311)], pythons: [py(P311, 11)] });
  await R.api("/trainer/install", { confirm: true }); ok(await until(async () => (await R.api("/trainer")).j.install?.state === "done"), "suitable Python on PATH → straight through, no question");
  g = await R.api("/trainer"); ok(g.j.install.python.how === "already on PATH" && g.j.python?.ok === true, "GET /trainer also carries a short Python summary");
  R.srv.close();
  // non-Windows
  R = await rig({ platform: "linux", unix: {} });
  await R.api("/trainer/install", { confirm: true }); ok(await until(async () => (await R.api("/trainer")).j.install?.state === "declined"), "Linux without Python: declined at once with manual steps (no yes/no)");
  g = await R.api("/trainer"); ok(g.j.install.plan.canAuto === false && g.j.install.plan.manual.some((s) => /apt install/.test(s)), "…manual instructions for Linux"); R.srv.close();
}

// ============================================================ the real adapter's download (local server) and command runner
{
  const body = Buffer.alloc(300_000, 7); const srv = http.createServer((q, r) => { if (q.url === "/missing") { r.writeHead(404); return r.end(); } r.writeHead(200, { "Content-Length": body.length }); r.end(body); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); const base = `http://127.0.0.1:${srv.address().port}`;
  const real = PS.realSystem({ platform: "win32", env: {} }); const dest = path.join(tmp("lmw-dl-"), "x.exe"); const ticks = [];
  const got = await real.download(base + "/f", dest, { onProgress: (n, t) => ticks.push([n, t]) });
  const { createHash } = await import("node:crypto");
  ok(got.size === body.length && got.sha256 === createHash("sha256").update(body).digest("hex") && got.md5 === createHash("md5").update(body).digest("hex") && fs.readFileSync(dest).equals(body), "real download: file written, sha256 + md5 + size computed while streaming");
  ok(ticks.length >= 1 && ticks.at(-1)[0] === body.length && ticks.at(-1)[1] === body.length, "real download: progress reports bytes and total");
  ok(await real.download(base + "/missing", dest).then(() => false, (e) => e.code === "download" && /404/.test(e.message)), "real download: HTTP error → PyError('download')");
  const ac = new AbortController(); ac.abort(); ok(await real.download(base + "/f", dest, { signal: ac.signal }).then(() => false, () => true), "real download: aborted signal stops it");
  const r = await real.run("lmw-no-such-command-xyz", []); ok(r.status !== 0, "real run: a missing command gives a non-zero status, no throw");
  srv.close();
}

console.log(fails ? `\n${fails} FAILED` : "\nAll Python setup checks passed");
process.exit(fails ? 1 : 0);
