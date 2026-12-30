// Rig runs saving to Supabase history: 403/401 handling, refresh + retry, queued replies retried on the rig,
// detailed log lines, and journals sealed while Privacy Lock is on.
// Uses the real Supabase project through a local proxy (test users are created and deleted here).
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverJs = path.join(here, "..", "server.js");
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const envFile = "/workspace/lmstudio-site-secrets/supabase.env";
if (!fs.existsSync(envFile)) { console.log("SKIP no supabase secrets"); process.exit(0); }
const env = Object.fromEntries(fs.readFileSync(envFile, "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const U = env.SUPABASE_URL, PK = env.SUPABASE_PUBLISHABLE_KEY, SK = env.SUPABASE_SECRET_KEY;
const admin = (m, p, b) => fetch(U + p, { method: m, headers: { apikey: SK, Authorization: "Bearer " + SK, "Content-Type": "application/json", Prefer: "return=representation" }, body: b ? JSON.stringify(b) : undefined }).then(async (r) => [r.status, await r.json().catch(() => null)]);
const users = [];
async function mkUser() {
  const email = `lmweb-runs403-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`, pw = "Test-" + Math.random().toString(36).slice(2) + "A1";
  const [, user] = await admin("POST", "/auth/v1/admin/users", { email, password: pw, email_confirm: true });
  users.push(user.id);
  const sess = await (await fetch(U + "/auth/v1/token?grant_type=password", { method: "POST", headers: { apikey: PK, "Content-Type": "application/json" }, body: JSON.stringify({ email, password: pw }) })).json();
  return { id: user.id, sess };
}
async function mkConv(uid) {
  const conv = crypto.randomUUID();
  await admin("POST", "/rest/v1/conversations", { id: conv, user_id: uid, title: "runs403", mode: "chat" });
  await admin("POST", "/rest/v1/messages", { conversation_id: conv, user_id: uid, role: "user", content: "hello" });
  return conv;
}
const rowsOf = async (conv) => (await admin("GET", `/rest/v1/messages?conversation_id=eq.${conv}&select=role,content&order=created_at`))[1] || [];

// proxy to the real project; can reject message inserts that carry a chosen access token
const seen = [];
let rejectToken = null;
const proxy = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const auth = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (rejectToken && auth === rejectToken && req.url.startsWith("/rest/v1/") && req.method !== "GET") {
    seen.push({ m: req.method, p: req.url.split("?")[0], status: 401, rejected: true });
    res.writeHead(401, { "content-type": "application/json" });
    return res.end(JSON.stringify({ code: "PGRST301", message: "JWT expired" }));
  }
  const headers = { ...req.headers }; delete headers.host; delete headers["content-length"]; delete headers["accept-encoding"];
  const r = await fetch(U + req.url, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : body });
  const txt = await r.text();
  seen.push({ m: req.method, p: req.url.split("?")[0], status: r.status, refresh: req.url.includes("grant_type=refresh_token") });
  res.writeHead(r.status, { "content-type": r.headers.get("content-type") || "application/json" }); res.end(txt);
});
proxy.listen(0, "127.0.0.1"); await new Promise((r) => proxy.once("listening", r));
const proxyUrl = "http://127.0.0.1:" + proxy.address().port;

let genDelay = 20;
const lms = http.createServer((req, res) => {
  let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
    if (!req.url.includes("/v1/chat/completions")) { res.writeHead(404); return res.end("{}"); }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunks = ["Saved ", "reply ", "from ", "the rig."];
    let i = 0; const t = setInterval(() => { if (i < chunks.length) res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: chunks[i++] } }] }) + "\n\n"); else { res.write("data: [DONE]\n\n"); res.end(); clearInterval(t); } }, genDelay);
  });
}).listen(0, "127.0.0.1"); await new Promise((r) => lms.once("listening", r));

const helpers = [];
async function startHelper(dir) {
  const port = 21000 + Math.floor(Math.random() * 8000);
  fs.mkdirSync(path.join(dir, "ws"), { recursive: true });
  const cfgFile = path.join(dir, "config.json");
  if (!fs.existsSync(cfgFile)) fs.writeFileSync(cfgFile, JSON.stringify({ port, host: "127.0.0.1", token: "t0k", workspaceRoots: [path.join(dir, "ws")], allowedOrigins: ["http://localhost:8080"], proxyLmStudio: true, lmstudioUrl: "http://127.0.0.1:" + lms.address().port, lmstudioToken: "", mcpServers: {}, browser: { enabled: false } }));
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  const h = spawn(process.execPath, [serverJs, "--config", cfgFile, "--port", String(port), "--no-sillytavern", "--no-panic-window", "--no-tailscale-check"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LMW_TEST_SUPABASE: "1", LMW_RUNS_RETRY_MS: "1500" } });
  h.log = ""; h.stdout.on("data", (d) => (h.log += d)); h.stderr.on("data", (d) => (h.log += d));
  helpers.push(h);
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch {} await sleep(100); }
  h.api = async (p, opts = {}) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { ...opts, headers: { Authorization: "Bearer t0k", "Content-Type": "application/json", ...(opts.headers || {}) } }); return { status: r.status, json: await r.json().catch(() => ({})) }; };
  h.port = port;
  return h;
}
async function waitDone(h, id) {
  for (let i = 0; i < 150; i++) { const g = await h.api(`/api/runs/${id}`); if (g.json.run && !["running", "waiting"].includes(g.json.run.status)) return g.json; await sleep(200); }
  return (await h.api(`/api/runs/${id}`)).json;
}
const sessionOf = (s) => ({ supabaseUrl: proxyUrl, anonKey: PK, accessToken: s.access_token, refreshToken: s.refresh_token });
async function startRun(h, conv, sess) {
  const st = await h.api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "chat", convId: conv, model: "m", messages: [{ role: "user", content: "hello" }], display: [{ role: "user", content: "hello" }], session: sessionOf(sess) }) });
  return st.json.run?.id;
}

try {
  // 1) Token rejected mid-run (401) while its exp is still in the future: refresh once and retry, reply saved.
  {
    const u = await mkUser();
    const conv = await mkConv(u.id);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runs403-a-"));
    const h = await startHelper(dir);
    genDelay = 500;
    const id = await startRun(h, conv, u.sess);
    await sleep(300);
    rejectToken = u.sess.access_token; // Supabase stops accepting this token while the reply is being generated
    const g = await waitDone(h, id);
    rejectToken = null;
    const rows = await rowsOf(conv);
    ok(rows.some((r) => r.role === "assistant" && /Saved reply from the rig/.test(r.content)), "token rejected mid-run: reply still saved to history after refresh + retry");
    ok(seen.some((s) => s.rejected) && seen.some((s) => s.refresh), "helper refreshed the Supabase session after the 401 (" + seen.filter((s) => s.refresh).length + " refresh call(s))");
    ok((g.pending || []).length === 0, "nothing left queued after the retry");
    ok(!/eyJ/.test(h.log), "no tokens in the helper log");
  }

  // 2) RLS 403 (conversation deleted while the run was going): detailed log, reply queued; restored conversation -> retried and saved without the browser.
  {
    const u = await mkUser();
    const conv = await mkConv(u.id);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runs403-b-"));
    const h = await startHelper(dir);
    genDelay = 500;
    const id = await startRun(h, conv, u.sess);
    await sleep(300);
    await admin("DELETE", `/rest/v1/conversations?id=eq.${conv}`);
    let g = await waitDone(h, id);
    ok((g.pending || []).length === 1, "RLS 403: reply kept queued on the rig");
    const line = h.log.split("\n").find((l) => l.includes("couldn't save to history")) || "";
    ok(/supabase 403 on messages \(42501: new row violates row-level security policy/.test(line), "log line names the table, status, and Supabase code: " + line.trim());
    ok(!/hello|Saved reply/.test(line), "log line has no prompt or reply text");
    await admin("POST", "/rest/v1/conversations", { id: conv, user_id: u.id, title: "runs403", mode: "chat" });
    let rows = [];
    for (let i = 0; i < 40; i++) { rows = await rowsOf(conv); if (rows.some((r) => r.role === "assistant")) break; await sleep(250); }
    ok(rows.some((r) => r.role === "assistant" && /Saved reply from the rig/.test(r.content)), "queued reply saved to history by the rig's own retry once the conversation is back");
    g = (await h.api(`/api/runs/${id}`)).json;
    ok((g.pending || []).length === 0, "queue empty after the retry");
  }

  // 3) Privacy Lock on: queued reply journal is sealed on disk, survives a helper restart, and is saved afterwards.
  {
    const u = await mkUser();
    const conv = await mkConv(u.id);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runs403-c-"));
    let h = await startHelper(dir);
    const out = path.join(dir, "cout"); fs.mkdirSync(out, { recursive: true });
    const vc = await h.api("/api/comfyui/vault/config", { method: "POST", body: JSON.stringify({ mode: "encrypted", outputDir: out, tempDir: out, inputDir: out }) });
    ok(vc.status === 200, "Privacy Lock (encrypted mode) turned on: " + vc.status);
    genDelay = 500;
    const id = await startRun(h, conv, u.sess);
    await sleep(300);
    await admin("DELETE", `/rest/v1/conversations?id=eq.${conv}`);
    const g = await waitDone(h, id);
    ok((g.pending || []).length === 1, "Privacy Lock: unsaved reply queued");
    await sleep(1200);
    const rd = path.join(dir, "runs");
    const files = fs.readdirSync(rd);
    const sealed = files.filter((f) => f.endsWith(".sealed"));
    const plain = files.filter((f) => f.endsWith(".json"));
    const sealedBytes = sealed.map((f) => fs.readFileSync(path.join(rd, f)).toString("latin1")).join("");
    ok(sealed.length >= 1 && plain.length === 0, "journal written sealed, no plaintext journal (" + files.join(",") + ")");
    ok(!sealedBytes.includes("Saved reply") && !sealedBytes.includes("hello"), "sealed journal contains no plaintext prompt or reply");
    h.kill(); await sleep(500);
    await admin("POST", "/rest/v1/conversations", { id: conv, user_id: u.id, title: "runs403", mode: "chat" });
    h = await startHelper(dir);
    let rows = [];
    for (let i = 0; i < 60; i++) { rows = await rowsOf(conv); if (rows.some((r) => r.role === "assistant")) break; await sleep(250); }
    // After a restart the helper has no Supabase session in memory; the site re-sends it when it reconnects.
    if (!rows.some((r) => r.role === "assistant")) {
      await h.api("/api/session", { method: "POST", body: JSON.stringify(sessionOf(u.sess)) });
      for (let i = 0; i < 40; i++) { rows = await rowsOf(conv); if (rows.some((r) => r.role === "assistant")) break; await sleep(250); }
    }
    ok(rows.some((r) => r.role === "assistant" && /Saved reply from the rig/.test(r.content)), "sealed queued reply recovered after a helper restart and saved to history");
  }
} catch (e) {
  ok(false, "unexpected error: " + (e.stack || e.message));
} finally {
  for (const h of helpers) { try { h.kill(); } catch {} }
  proxy.close(); lms.close();
  for (const id of users) await admin("DELETE", "/auth/v1/admin/users/" + id);
}
console.log(fails ? `${fails} FAILED` : "ALL PASSED");
process.exit(fails ? 1 : 0);
