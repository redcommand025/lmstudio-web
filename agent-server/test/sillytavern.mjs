// Real SillyTavern managed by the helper: install (git, or zip with LMW_ST_FORCE_ZIP=1), first-start LM Studio preset,
// gateway auth (one-time link → cookie, Basic auth, 401 otherwise), CSRF + session cookies through the gateway,
// a chat completion from SillyTavern to a mock OpenAI-compatible LM Studio, forwarded-header stripping, crash restart, stop.
// LMW_ST_REPO=<git url or local clone> (default GitHub)  node agent-server/test/sillytavern.mjs   [slow: npm install]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = "st-test-token";
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });

// mock LM Studio (OpenAI-compatible)
const seen = [];
const lms = http.createServer((req, res) => {
  let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
    seen.push({ url: req.url, auth: req.headers.authorization || "", body: b });
    if (req.url === "/v1/models") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ object: "list", data: [{ id: "mock-rp-model", object: "model" }] })); }
    if (req.url === "/v1/chat/completions") {
      const j = JSON.parse(b || "{}");
      if (j.stream) { res.writeHead(200, { "Content-Type": "text/event-stream" }); for (const w of ["Hello ", "from ", "mock ", "LM ", "Studio!"]) res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: w } }] }) + "\n\n"); res.write("data: [DONE]\n\n"); return res.end(); }
      res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ id: "x", object: "chat.completion", model: j.model, choices: [{ index: 0, message: { role: "assistant", content: "Hello from mock LM Studio!" }, finish_reason: "stop" }] }));
    }
    res.writeHead(404); res.end("{}");
  });
}).listen(0, "127.0.0.1");
await new Promise((r) => lms.once("listening", r));
const lmUrl = `http://127.0.0.1:${lms.address().port}`;

const port = await freePort(), stPort = await freePort(), gwPort = await freePort();
const home = process.env.LMW_ST_HOME || fs.mkdtempSync(path.join(os.tmpdir(), "lmw-st-"));
const cfgFile = path.join(home, "config.json");
if (!fs.existsSync(cfgFile)) fs.writeFileSync(cfgFile, JSON.stringify({ token: TOKEN, workspaceRoots: [home], browser: { enabled: false }, sillytavern: { port: stPort, gatewayPort: gwPort } }));
else { const c = JSON.parse(fs.readFileSync(cfgFile, "utf8")); c.sillytavern.port = stPort; c.sillytavern.gatewayPort = gwPort; c.token = TOKEN; fs.writeFileSync(cfgFile, JSON.stringify(c)); }
const helper = spawn(process.execPath, [path.join(here, "..", "server.js"), "--port", String(port), "--config", cfgFile, "--lmstudio-url", lmUrl, "--lmstudio-token", "lm-secret-123", "--origin", "http://localhost:9999"], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
let out = ""; helper.stdout.on("data", (d) => (out += d)); helper.stderr.on("data", (d) => (out += d));
const H = `http://127.0.0.1:${port}`, G = `http://127.0.0.1:${gwPort}`;
const auth = { Authorization: "Bearer " + TOKEN };
const api = async (p, opts = {}) => { const r = await fetch(H + p, { ...opts, headers: { ...auth, "Content-Type": "application/json", ...(opts.headers || {}) } }); return [r.status, await r.json().catch(() => null)]; };
const status = async () => (await api("/api/sillytavern"))[1];
const waitState = async (want, ms) => { const t = Date.now(); let s; while (Date.now() - t < ms) { s = await status(); if (want.includes(s.state)) return s; await sleep(1000); } return s; };
try {
  for (let i = 0; i < 50 && !/rig helper v/.test(out); i++) await sleep(100);
  ok(/SillyTavern  : (not installed|installed) · gateway/.test(out), "banner shows SillyTavern + gateway");
  ok((await fetch(H + "/api/sillytavern")).status === 401, "status needs the helper token");
  let s = await status();
  const fresh = !s.installed;
  if (fresh) {
    ok(s.state === "not_installed" && s.funnel === `tailscale funnel --bg --https=8443 http://127.0.0.1:${gwPort}`, "not installed; shows the funnel command");
    const [ist, ij] = await api("/api/sillytavern/install", { method: "POST" });
    ok(ist === 200 && ij.job === "install", "install starts as a background job");
    const [c2] = await api("/api/sillytavern/install", { method: "POST" });
    ok(c2 === 409, "a second install while busy is refused");
    s = await waitState(["running", "error", "not_installed", "stopped"], 15 * 60_000);
    ok(s.state === "running" && s.installed && /^1\./.test(s.version || ""), `installed + running (${s.state} ${s.version} via ${s.method}) ${s.lastError || ""}`);
  } else {
    await api("/api/sillytavern/start", { method: "POST" });
    s = await waitState(["running", "error"], 180_000);
    ok(s.state === "running", "start an existing install");
  }
  const settings = JSON.parse(fs.readFileSync(path.join(s.dir, "data", "default-user", "settings.json"), "utf8"));
  if (fresh) {
    ok(settings.main_api === "openai" && settings.oai_settings.chat_completion_source === "custom" && settings.oai_settings.custom_url === lmUrl + "/v1", "first start presets Chat Completion → Custom → LM Studio /v1");
    const sec = JSON.parse(fs.readFileSync(path.join(s.dir, "data", "default-user", "secrets.json"), "utf8"));
    ok(sec.api_key_custom?.[0]?.value === "lm-secret-123" && sec.api_key_custom[0].active, "LM Studio token stored as SillyTavern's custom API key");
  }
  if (fresh) ok(settings.oai_settings.custom_model === "mock-rp-model", "first LM Studio model picked for SillyTavern");
  {
    const f = path.join(s.dir, "data", "default-user", "settings.json");
    const j = JSON.parse(fs.readFileSync(f, "utf8")); j.oai_settings.custom_url = "http://127.0.0.1:1/v1"; j.oai_settings.custom_model = "other"; fs.writeFileSync(f, JSON.stringify(j));
    const [pst] = await api("/api/sillytavern/preset", { method: "POST" });
    const k = JSON.parse(fs.readFileSync(f, "utf8"));
    ok(pst === 200 && k.oai_settings.custom_url === lmUrl + "/v1" && k.oai_settings.custom_model === "mock-rp-model", "“Point at LM Studio again” re-applies the preset on request");
  }
  const logs = (await api("/api/sillytavern/logs"))[1];
  ok(logs.lines.some((l) => /SillyTavern is running/.test(l.line)) && !JSON.stringify(logs).includes(JSON.parse(fs.readFileSync(cfgFile, "utf8")).sillytavern.password), "logs available, never contain the gateway password");
  // Port 8000-style: ST itself only on 127.0.0.1
  ok(s.port === stPort && s.gateway === G, "ST port + gateway reported");
  // ---- gateway auth ----
  const r401 = await fetch(G + "/");
  ok(r401.status === 401 && /Basic/.test(r401.headers.get("www-authenticate") || ""), "gateway: no sign-in → 401 + Basic challenge");
  ok((await fetch(G + "/", { headers: { Authorization: "Basic " + Buffer.from("x:y").toString("base64") } })).status === 401, "gateway: wrong Basic credentials → 401");
  const creds = (await api("/api/sillytavern/credentials"))[1];
  const basic = { Authorization: "Basic " + Buffer.from(`${creds.username}:${creds.password}`).toString("base64") };
  const rb = await fetch(G + "/", { headers: basic });
  const html = await rb.text();
  ok(rb.status === 200 && /SillyTavern/i.test(html), "gateway: Basic credentials → SillyTavern's page");
  const ping = await fetch(G + "/__lmw/ping", { headers: { Origin: "http://localhost:9999" } });
  ok(ping.status === 200 && ping.headers.get("access-control-allow-origin") === "http://localhost:9999" && (await ping.json()).st === "running", "ping (for the site's funnel check) answers with CORS");
  const [, lk] = await api("/api/sillytavern/link", { method: "POST" });
  const lr = await fetch(G + lk.path, { redirect: "manual" });
  const setCookie = lr.headers.get("set-cookie") || "";
  ok(lr.status === 302 && /lmw_st=.+HttpOnly; SameSite=Lax/.test(setCookie), "one-time link sets the sign-in cookie");
  ok((await fetch(G + lk.path, { redirect: "manual" })).status === 401, "the link works only once");
  const jar = new Map([["lmw_st", setCookie.split(";")[0].split("=").slice(1).join("=")]]);
  const cookieHdr = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const take = (r) => { for (const c of r.headers.getSetCookie?.() || []) { const [kv] = c.split(";"); const i = kv.indexOf("="); jar.set(kv.slice(0, i), kv.slice(i + 1)); } };
  const g = async (p, opts = {}) => { const r = await fetch(G + p, { ...opts, headers: { Cookie: cookieHdr(), "X-Forwarded-For": "203.0.113.9", ...(opts.headers || {}) } }); take(r); return r; };
  const home1 = await g("/");
  ok(home1.status === 200 && /SillyTavern/i.test(await home1.text()), "cookie sign-in → SillyTavern (whitelist ok despite a public X-Forwarded-For)");
  const csrf = await (await g("/csrf-token")).json();
  ok(!!csrf.token && [...jar.keys()].some((k) => k.startsWith("session-")), "CSRF token + ST session cookie through the gateway");
  ok(!(await (await g("/csrf-token")).text()).includes("lmw_st"), "gateway cookie isn't leaked");
  const sg = await g("/api/settings/get", { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf.token }, body: "{}" });
  const sj = await sg.json();
  ok(sg.status === 200 && JSON.parse(sj.settings).oai_settings.custom_url === lmUrl + "/v1", "ST API call with CSRF works through the gateway");
  const bad = await g("/api/settings/get", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  ok(bad.status === 403, "ST still enforces CSRF (no token → 403)");
  const gen = await g("/api/backends/chat-completions/generate", { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf.token }, body: JSON.stringify({ chat_completion_source: "custom", custom_url: lmUrl + "/v1", model: "mock-rp-model", messages: [{ role: "user", content: "hi" }], stream: false, max_tokens: 50 }) });
  const gj = await gen.json().catch(() => ({}));
  ok(gen.status === 200 && /Hello from mock LM Studio/.test(JSON.stringify(gj)), "SillyTavern generates through LM Studio (mock) via the gateway");
  ok(seen.some((x) => x.url === "/v1/chat/completions" && x.auth === "Bearer lm-secret-123"), "SillyTavern sent the LM Studio token");
  const genS = await g("/api/backends/chat-completions/generate", { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf.token }, body: JSON.stringify({ chat_completion_source: "custom", custom_url: lmUrl + "/v1", model: "mock-rp-model", messages: [{ role: "user", content: "hi" }], stream: true }) });
  const st = await genS.text();
  ok(genS.status === 200 && /Studio!/.test(st), "streaming reply passes through the gateway");
  // websocket upgrade needs sign-in
  const wsr = await new Promise((r) => { const q = http.request({ host: "127.0.0.1", port: gwPort, path: "/ws", headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13" } }); q.on("response", (x) => r(x.statusCode)); q.on("upgrade", () => r(101)); q.on("error", () => r(0)); q.end(); });
  ok(wsr === 401, "websocket upgrade without sign-in → 401");
  // crash → restart
  const pid = (await status()).pid;
  process.kill(pid, "SIGKILL");
  await sleep(1500);
  const cr = await status();
  ok(["restarting", "starting"].includes(cr.state), `crash detected (${cr.state})`);
  const back = await waitState(["running"], 120_000);
  ok(back.state === "running" && back.pid !== pid, "restarted after the crash");
  // config validation + rotation
  ok((await api("/api/sillytavern/config", { method: "POST", body: JSON.stringify({ publicPort: 9000 }) }))[0] === 400, "funnel port must be 443/8443/10000");
  await api("/api/sillytavern/config", { method: "POST", body: JSON.stringify({ rotateCredentials: true, autostart: true }) });
  ok((await g("/")).status === 401 && (await fetch(G + "/", { headers: basic })).status === 401, "rotation invalidates old cookies + password");
  // stop
  const [sst, sj2] = await api("/api/sillytavern/stop", { method: "POST" });
  ok(sst === 200 && sj2.state === "stopped", "stop");
  const creds2 = (await api("/api/sillytavern/credentials"))[1];
  const r503 = await fetch(G + "/", { headers: { Authorization: "Basic " + Buffer.from(`${creds2.username}:${creds2.password}`).toString("base64") } });
  ok(r503.status === 503, "gateway explains when SillyTavern is stopped");
  if (process.env.KEEP_RUNNING) { await api("/api/sillytavern/start", { method: "POST" }); await waitState(["running"], 120_000); console.log("KEEP", JSON.stringify({ H, G, home, port, gwPort })); await new Promise(() => {}); }
} catch (e) { console.error(e); fails++; }
finally { if (!process.env.KEEP_RUNNING) { helper.kill("SIGTERM"); await sleep(1500); lms.close(); if (!process.env.LMW_ST_HOME) fs.rmSync(home, { recursive: true, force: true }); } }
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
