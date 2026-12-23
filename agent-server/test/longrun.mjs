// Long-running prompt robustness: undici/server timeouts, delayed LM Studio, session refresh.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyServerTimeouts, lmsAgentOptions, longFetch, describeUpstreamError } from "../http-agent.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverJs = path.join(here, "..", "server.js");
const TOKEN = "runs-test-token";
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (sub, exp) => `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub, exp })}.x`;
const uuid = () => crypto.randomUUID();

ok(lmsAgentOptions.headersTimeout === 0 && lmsAgentOptions.bodyTimeout === 0,
  `production undici agent has no headers/body timeout (${lmsAgentOptions.headersTimeout}/${lmsAgentOptions.bodyTimeout})`);
{
  const s = http.createServer();
  applyServerTimeouts(s);
  ok(s.requestTimeout === 0 && s.headersTimeout === 0 && s.timeout === 0,
    `helper HTTP server request/headers/socket timeouts are 0 (${s.requestTimeout}/${s.headersTimeout}/${s.timeout})`);
  s.close();
}
ok(/timed out waiting for headers/i.test(describeUpstreamError({ name: "HeadersTimeoutError", code: "UND_ERR_HEADERS_TIMEOUT", message: "Headers Timeout Error" })),
  "HeadersTimeoutError is described clearly");
ok(/went silent mid-reply/i.test(describeUpstreamError({ name: "BodyTimeoutError", code: "UND_ERR_BODY_TIMEOUT", message: "Body Timeout Error" })),
  "BodyTimeoutError is described clearly");
ok(/closed the connection/i.test(describeUpstreamError({ cause: { code: "ECONNRESET" }, message: "fetch failed" })),
  "ECONNRESET is described as LM Studio closing the connection");
ok(describeUpstreamError({ name: "AbortError", message: "This operation was aborted" }) === null, "user Stop (AbortError) is not treated as a crash");

const delayMs = 1200;
const sluggish = http.createServer((req, res) => {
  if (req.url === "/wait-headers") setTimeout(() => { res.writeHead(200, { "Content-Type": "text/plain" }); res.end("ok"); }, delayMs);
  else { res.writeHead(404); res.end(); }
}).listen(0);
await new Promise((r) => sluggish.once("listening", r));
const sluggishUrl = `http://127.0.0.1:${sluggish.address().port}`;
{
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { Agent } from "undici";
    const a = new Agent({ headersTimeout: 300, bodyTimeout: 300 });
    try {
      await fetch(process.argv[1] + "/wait-headers", { dispatcher: a });
      console.log("UNEXPECTED_OK");
      process.exit(2);
    } catch (e) {
      const name = e.cause?.name || e.name || e.cause?.code || "";
      console.log("FAILED_AS_EXPECTED", name);
      process.exit(/HEADERS_TIMEOUT|Timeout/i.test(name + e.message) ? 0 : 1);
    }
  `, sluggishUrl], { stdio: ["ignore", "pipe", "pipe"] });
  const out = await new Promise((resolve) => { let t = ""; child.stdout.on("data", (d) => t += d); child.stderr.on("data", (d) => t += d); child.on("exit", () => resolve(t)); });
  ok(child.exitCode === 0 && /FAILED_AS_EXPECTED/.test(out), "a 300ms undici headersTimeout fails a 1.2s wait (same class of bug as the old 300s default on a 6-minute think): " + out.trim());
}
{
  const t0 = Date.now();
  const r = await longFetch(sluggishUrl + "/wait-headers");
  ok(r.ok && (await r.text()) === "ok" && Date.now() - t0 >= delayMs, "production agent (timeout 0) waits through a delay that would have killed the old default at this scale");
}
sluggish.close();

function sse(res, chunks, { headerDelay = 0, gap = 0, delay = 10 } = {}) {
  const start = () => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    let i = 0;
    const send = () => {
      if (i < chunks.length) {
        res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: chunks[i++] }] }) + "\n\n");
        setTimeout(send, (i === Math.ceil(chunks.length / 2) && gap) ? gap : delay);
      } else {
        res.write("data: " + JSON.stringify({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }) + "\n\n");
        res.write("data: [DONE]\n\n"); res.end();
      }
    };
    send();
  };
  if (headerDelay) setTimeout(start, headerDelay); else start();
}

const user = "11111111-1111-4111-8111-111111111111";
const refreshTok = "refresh-old";
let currentAccess = "";
const refreshCalls = [];
const saves = [];
const supa = http.createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/auth/v1/token") {
      const j = JSON.parse(body || "{}");
      refreshCalls.push(j.refresh_token);
      if (j.refresh_token !== refreshTok && j.refresh_token !== "refresh-new") { res.writeHead(401); return res.end("{}"); }
      currentAccess = jwt(user, Math.floor(Date.now() / 1000) + 3600);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ access_token: currentAccess, refresh_token: "refresh-new", expires_in: 3600, token_type: "bearer" }));
    }
    if (u.pathname.startsWith("/rest/v1/messages")) {
      const auth = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      saves.push({ auth, rows: JSON.parse(body || "[]") });
      if (auth !== currentAccess) { res.writeHead(401); return res.end(JSON.stringify({ error: "expired" })); }
      res.writeHead(201, { "Content-Type": "application/json" }); return res.end("[]");
    }
    if (u.pathname.startsWith("/rest/v1/conversations")) { res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end("{}");
  });
}).listen(0);
await new Promise((r) => supa.once("listening", r));
const supaUrl = `http://127.0.0.1:${supa.address().port}`;

const lms = http.createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    if (!String(req.url).includes("/v1/chat/completions")) { res.writeHead(404); return res.end("{}"); }
    sse(res, [{ content: "hello " }, { content: "world" }, { content: " END" }], { headerDelay: 1500, gap: 1500, delay: 20 });
  });
}).listen(0);
await new Promise((r) => lms.once("listening", r));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "longrun-"));
const port = 19000 + Math.floor(Math.random() * 1000);
fs.mkdirSync(path.join(dir, "ws"));
fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
  port, host: "127.0.0.1", token: TOKEN, workspaceRoots: [path.join(dir, "ws")],
  allowedOrigins: ["http://localhost:8080"], proxyLmStudio: true,
  lmstudioUrl: `http://127.0.0.1:${lms.address().port}`, lmstudioToken: "", mcpServers: {}, browser: { enabled: false },
}));
const helper = spawn(process.execPath, [serverJs, "--config", path.join(dir, "config.json")], {
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, LMW_TEST_SUPABASE: "1" },
});
let helperLog = "";
helper.stdout.on("data", (d) => { helperLog += d; });
helper.stderr.on("data", (d) => { helperLog += d; });
for (let i = 0; i < 60; i++) {
  try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch {}
  await sleep(100);
}

const api = async (p, opts = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { ...opts, headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json", ...(opts.headers || {}) } });
  return { status: r.status, json: await r.json().catch(() => ({})), res: r };
};

try {
  const health = (await api("/health")).json;
  ok(/^(?:[2-9]\.\d+\.\d+|1\.(2\.[4-9]|[3-9]\.\d+))$/.test(health.version) && health.runs && health.stages, "helper 1.2.4 is up");

  // Proxy heartbeats while LM Studio is still thinking
  const pctrl = new AbortController();
  const pres = await fetch(`http://127.0.0.1:${port}/lmstudio/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }),
    signal: pctrl.signal,
  });
  ok(pres.headers.get("content-type")?.includes("event-stream"), "proxy starts an SSE response for streamed completions immediately");
  const reader = pres.body.getReader();
  const dec = new TextDecoder();
  let pbuf = "", sawComment = false, sawHello = false;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !(sawComment && sawHello)) {
    const { value, done } = await reader.read();
    if (done) break;
    pbuf += dec.decode(value, { stream: true });
    if (/(^|\n): /.test(pbuf)) sawComment = true;
    if (/hello/.test(pbuf)) sawHello = true;
  }
  pctrl.abort();
  ok(sawComment, "proxy writes an SSE comment while waiting on LM Studio");
  ok(sawHello, "proxy then forwards the model tokens across a mid-stream gap");

  // Expired access token: helper refreshes and still saves the reply
  const expired = jwt(user, Math.floor(Date.now() / 1000) - 60);
  const posted = await api("/api/session", { method: "POST", body: JSON.stringify({
    supabaseUrl: supaUrl, anonKey: "anon-pub", accessToken: expired, refreshToken: refreshTok,
  }) });
  ok(posted.status === 200 && posted.json.ok, "expired access token is accepted when a refresh token is present: " + (posted.json.error || "ok"));

  const conv = uuid();
  const st = await api("/api/runs", { method: "POST", body: JSON.stringify({
    kind: "chat", convId: conv, model: "m",
    messages: [{ role: "user", content: "hi" }],
    display: [{ role: "user", content: "hi" }],
    session: { supabaseUrl: supaUrl, anonKey: "anon-pub", accessToken: expired, refreshToken: refreshTok },
  }) });
  ok(st.status === 200 && st.json.run?.id, "chat run started with an expired access token");
  const evs = [];
  const evRes = await fetch(`http://127.0.0.1:${port}/api/runs/${st.json.run.id}/events?after=0`, { headers: { Authorization: "Bearer " + TOKEN } });
  const evReader = evRes.body.getReader();
  const evDec = new TextDecoder();
  let evBuf = "";
  const evDeadline = Date.now() + 12000;
  while (Date.now() < evDeadline) {
    const { value, done } = await evReader.read();
    if (done) break;
    evBuf += evDec.decode(value, { stream: true });
    let i;
    while ((i = evBuf.indexOf("\n\n")) >= 0) {
      const blk = evBuf.slice(0, i); evBuf = evBuf.slice(i + 2);
      const d = blk.split("\n").find((l) => l.startsWith("data:"));
      if (!d) continue;
      const ev = JSON.parse(d.slice(5)); evs.push(ev);
      if (ev.type === "end") evDeadline && (Date.now());
    }
    if (evs.some((e) => e.type === "end")) break;
  }
  ok(evs.some((e) => e.type === "cmsg" && /hello world END/.test(e.data?.msg?.content || "")), "run finished the delayed/gapped stream: " + evs.map((e) => e.type).join(","));
  ok(evs.at(-1)?.type === "end" && evs.at(-1).data.status === "done", "end status is done, not a timeout error");
  await sleep(400);
  ok(refreshCalls.length >= 1, "helper refreshed the expired JWT (" + refreshCalls.length + " refresh call(s))");
  ok(saves.length >= 1 && saves.every((s) => s.auth === currentAccess) && saves.some((s) => s.rows.some((r) => /hello world END/.test(r.content))),
    "reply was saved to Supabase with the rotated access token");
  const got = await api(`/api/session?user=${user}`);
  ok(got.status === 200 && got.json.session?.rotated && got.json.session.refreshToken === "refresh-new",
    "GET /api/session returns the rotated refresh token for the site to adopt");

  // Stale push from the browser must not overwrite the newer session
  const stale = await api("/api/session", { method: "POST", body: JSON.stringify({
    supabaseUrl: supaUrl, anonKey: "anon-pub", accessToken: expired, refreshToken: refreshTok,
  }) });
  ok(stale.json.session?.refreshToken === "refresh-new" && stale.json.session?.rotated,
    "a stale tab cannot overwrite the refreshed session");
} catch (e) {
  console.error(e);
  fails++;
} finally {
  helper.kill("SIGTERM");
  lms.close();
  supa.close();
  await sleep(300);
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
