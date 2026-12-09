// Helper 1.7.2 (serverLoops): the browser sends one request per task and reads one stream.
// Covers: /health flag, an agent task with N tool calls (counts browser→helper requests vs LM Studio calls),
// disconnect + reattach mid-run with ?after= (no gaps, no repeats), lite attach (no history echo), Continue on the rig,
// the run-list push stream (/api/runs/watch), screenshots by reference (/api/runs/:id/blob/:n), and that the console
// never shows prompts, tool arguments or model output.
// node agent-server/test/serverloops.mjs
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { RunEngine } from "../runs.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.join(here, "..", "server.js");
const TOKEN = "serverloops-token";
const SECRET = "PRIVATE-PROMPT-7731";       // must never reach the helper console
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uuid = () => crypto.randomUUID();
const CONT = "Continue exactly where your previous reply stopped. Don't repeat anything you already wrote and don't add any introduction; just keep going.";

// ---- fake LM Studio: agent tasks call list_files N times, then answer; chats stream text ----
const lmCalls = [];
function sse(res, chunks, delay = 20) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  let i = 0;
  const t = setInterval(() => {
    if (res.destroyed) return clearInterval(t);
    if (i < chunks.length) res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: chunks[i++] }] }) + "\n\n");
    else { res.write("data: [DONE]\n\n"); res.end(); clearInterval(t); }
  }, delay);
}
const lms = http.createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    if (req.url.startsWith("/v1/models") || req.url.startsWith("/api/v")) { res.setHeader("Content-Type", "application/json"); return res.end(JSON.stringify({ data: [{ id: "m" }], models: [] })); }
    if (req.url !== "/v1/chat/completions") { res.writeHead(404); return res.end(); }
    const j = JSON.parse(body || "{}");
    lmCalls.push(j);
    const msgs = j.messages || [], last = msgs[msgs.length - 1] || {};
    const isAgent = (j.tools || []).length > 0;
    if (isAgent) {
      const want = Number((String(msgs.find((m) => m.role === "user")?.content || "").match(/tools=(\d+)/) || [])[1] || 0);
      const done = msgs.filter((m) => m.role === "tool").length;
      const slow = /slow/.test(String(msgs.find((m) => m.role === "user")?.content || ""));
      if (done < want) {
        const name = /shot/.test(String(msgs.find((m) => m.role === "user")?.content)) ? "shot" : "list_files";
        return setTimeout(() => sse(res, [{ content: `step ${done + 1} ` }, { tool_calls: [{ index: 0, id: "c" + done, type: "function", function: { name, arguments: JSON.stringify({ path: "." }) } }] }]), slow ? 400 : 0);
      }
      return sse(res, [{ content: "All " }, { content: "done." }]);
    }
    if (last.role === "user" && last.content === CONT) return sse(res, [{ content: " and" }, { content: " CONTINUED-END" }]);
    const slow = /slow/.test(String(last.content || ""));
    sse(res, [...Array.from({ length: slow ? 40 : 3 }, (_, i) => ({ content: `w${i} ` })), { content: "THE-END" }], slow ? 40 : 10);
  });
}).listen(0);
await new Promise((r) => lms.once("listening", r));
const LM = `http://127.0.0.1:${lms.address().port}`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "serverloops-"));
const port = 20000 + Math.floor(Math.random() * 2000);
fs.mkdirSync(path.join(dir, "ws"));
fs.writeFileSync(path.join(dir, "ws", "a.txt"), "hello");
fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ port, host: "127.0.0.1", token: TOKEN, workspaceRoots: [path.join(dir, "ws")], allowedOrigins: ["http://localhost:8080"], proxyLmStudio: true, lmstudioUrl: LM, lmstudioToken: "", mcpServers: {}, browser: { enabled: false }, sillytavern: { autostart: false } }));
let helper, consoleText = "";
async function startHelper() {
  helper = spawn(process.execPath, [server, "--config", path.join(dir, "config.json"), "--no-sillytavern"], { stdio: ["ignore", "pipe", "pipe"] });
  helper.stdout.on("data", (d) => (consoleText += d)); helper.stderr.on("data", (d) => (consoleText += d));
  for (let i = 0; i < 80; i++) { try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) return r.json(); } catch {} await sleep(100); }
  throw new Error("helper didn't start");
}
// Every browser→helper request goes through here so the test can count them.
let reqCount = 0;
const hfetch = (p, opts = {}) => { reqCount++; return fetch(`http://127.0.0.1:${port}${p}`, { ...opts, headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json", ...(opts.headers || {}) } }); };
const api = async (p, opts) => { const r = await hfetch(p, opts); return { status: r.status, json: await r.json().catch(() => ({})) }; };
async function readSse(p, { until, maxMs = 20000, abortAfter } = {}) {
  const ctrl = new AbortController(), evs = [];
  const timer = setTimeout(() => ctrl.abort(), maxMs);
  try {
    const r = await hfetch(p, { signal: ctrl.signal });
    const reader = r.body.getReader(), dec = new TextDecoder(); let buf = "";
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const blk = buf.slice(0, i); buf = buf.slice(i + 2);
        const d = blk.split("\n").find((l) => l.startsWith("data:"));
        if (!d) continue;
        const ev = JSON.parse(d.slice(5)); evs.push(ev);
        if ((until && until(ev)) || (abortAfter && evs.length >= abortAfter)) { ctrl.abort(); return evs; }
      }
    }
  } catch (e) { if (e.name !== "AbortError") throw e; }
  finally { clearTimeout(timer); }
  return evs;
}
const agentBody = (convId, text, extra = {}) => ({
  kind: "agent", convId, model: "m", history: [{ role: "user", content: text }],
  system: "You are an agent.", protocol: "native", tools: [{ type: "function", function: { name: "list_files", description: "list", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
  allowed: ["list_files"], maxSteps: 25, autoApprove: { all: true }, ...extra,
});

try {
  const h = await startHelper();
  ok(/^1.(7.([2-9]|\d\d)|([89]|\d\d)\.\d+)$/.test(h.version) && h.serverLoops === true && h.runs === true, `/health: 1.7.2 with serverLoops (${h.version}, ${h.serverLoops})`);

  // 1) An agent task with N tool calls: the page makes 2 requests (start + one stream); the rig makes N+1 model calls.
  for (const N of [3, 6]) {
    reqCount = 0; lmCalls.length = 0;
    const st = await api("/api/runs", { method: "POST", body: JSON.stringify(agentBody(uuid(), `tools=${N} ${SECRET}`, { clientId: "cid-" + N + "-" + Date.now() })) });
    const evs = await readSse(`/api/runs/${st.json.run.id}/events?after=0&lite=1`, { until: (e) => e.type === "end" });
    const tm = evs.filter((e) => e.type === "tmsg"), end = evs.at(-1);
    ok(end?.type === "end" && end.data.status === "done" && tm.length === N && tm.every((e) => e.data.msg.meta.status === "done"), `agent task with ${N} tool calls finished on the rig (${tm.length} results)`);
    ok(reqCount === 2 && lmCalls.length === N + 1, `round trips: page→helper ${reqCount} request(s) (the in-tab loop needs ${2 * N + 1}: ${N + 1} model calls + ${N} tool calls); rig→LM Studio ${lmCalls.length}`);
    const init = evs.find((e) => e.type === "init");
    ok(init && init.data.lite === true && init.data.history === undefined, "lite attach: init doesn't echo the history back");
  }

  // 2) Disconnect mid-run, reattach from the last seen event: no gaps, no repeats, the run finished without us.
  {
    const st = await api("/api/runs", { method: "POST", body: JSON.stringify(agentBody(uuid(), `tools=4 slow ${SECRET}`)) });
    const id = st.json.run.id;
    const first = await readSse(`/api/runs/${id}/events?after=0&lite=1`, { abortAfter: 8 });
    const lastSeq = first.at(-1).seq;
    await sleep(2500); // phone off the network for a while
    const rest = await readSse(`/api/runs/${id}/events?after=${lastSeq}&lite=1`, { until: (e) => e.type === "end" });
    const seqs = [...first, ...rest].map((e) => e.seq);
    const replayedGapless = rest.length && rest[0].seq === lastSeq + 1 && seqs.every((s, i) => i === 0 || s > seqs[i - 1]);
    ok(replayedGapless, `reattach with ?after=${lastSeq} replays only missed events (first replayed seq ${rest[0]?.seq})`);
    // Live deltas are coalesced; every non-delta event between the two attaches must be present.
    const r2 = await api(`/api/runs/${id}`);
    ok(rest.at(-1)?.type === "end" && rest.at(-1).data.status === "done" && rest.filter((e) => e.type === "tmsg").length + first.filter((e) => e.type === "tmsg").length === 4 && r2.json.run.status === "done", "the task kept going while detached and finished (4 tool results across both attaches)");
    // A full replay from 0 (another device) still works and carries the history.
    const all = await readSse(`/api/runs/${id}/events?after=0`, { until: (e) => e.type === "end" });
    ok(all[0]?.type === "init" && Array.isArray(all[0].data.history) && all[0].data.history.length === 1, "a non-lite attach (another device) still gets the history");
  }

  // 3) Outbox re-send: same clientId → the run it already started, never a second one.
  {
    const conv = uuid(), cid = "outbox-" + Date.now();
    const a = await api("/api/runs", { method: "POST", body: JSON.stringify(agentBody(conv, "tools=1", { clientId: cid })) });
    const b = await api("/api/runs", { method: "POST", body: JSON.stringify(agentBody(conv, "tools=1", { clientId: cid })) });
    ok(a.json.run.id === b.json.run.id && b.json.run.deduped === true, "a re-sent message (same clientId) attaches to the same run");
    await readSse(`/api/runs/${a.json.run.id}/events?after=0&lite=1`, { until: (e) => e.type === "end" });
  }

  // 4) Continue on the rig: one request; the rig asks the model to go on and appends to the reply being continued.
  {
    lmCalls.length = 0; reqCount = 0;
    const conv = uuid(), aid = uuid(), uid = uuid();
    const base = "<think>plan</think>\n\nOnce upon a time";
    const st = await api("/api/runs", { method: "POST", body: JSON.stringify({
      kind: "chat", convId: conv, model: "m", lite: true, display: [],
      thread: [{ id: uid, role: "user", content: "tell a story " + SECRET }, { id: aid, role: "assistant", content: base }],
      ctx: { len: 8192, settings: {}, chatMode: "off" }, cont: { id: aid, base, prompt: CONT },
    }) });
    ok(st.status === 200, "continue run accepted");
    const evs = await readSse(`/api/runs/${st.json.run.id}/events?after=0&lite=1`, { until: (e) => e.type === "end" });
    const cm = evs.find((e) => e.type === "cmsg");
    const sent = lmCalls[0]?.messages || [];
    ok(sent.at(-1)?.content === CONT && sent.at(-2)?.role === "assistant" && sent.at(-2).content === "Once upon a time", "the model got the reply so far (no think) + the continue prompt");
    ok(cm && cm.data.continued && cm.data.id === aid && cm.data.msg.content === base + " and CONTINUED-END", `continued text is appended to the same message (${JSON.stringify(cm?.data.msg.content)})`);
    ok(cm?.data.unsaved === true, "no session on the rig: the page is told to save the continued reply itself");
    ok(reqCount === 2, `continue: ${reqCount} page→helper requests`);
  }

  // 5) Run-list push stream: the list arrives when it changes, no polling.
  {
    const conv = uuid();
    const got = [];
    const ctrl = new AbortController();
    const watching = (async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/runs/watch`, { headers: { Authorization: "Bearer " + TOKEN }, signal: ctrl.signal });
        const rd = r.body.getReader(), dec = new TextDecoder(); let buf = "";
        for (;;) { const { value, done } = await rd.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const d = b.split("\n").find((l) => l.startsWith("data:")); if (d) got.push(JSON.parse(d.slice(5))); } }
      } catch {}
    })();
    await sleep(300);
    const st = await api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "chat", convId: conv, model: "m", messages: [{ role: "user", content: "slow" }] }) });
    await readSse(`/api/runs/${st.json.run.id}/events?after=0`, { until: (e) => e.type === "end" });
    await sleep(1500);
    ctrl.abort(); await watching;
    const mine = got.filter((g) => g.type === "runs").map((g) => g.runs.find((r) => r.id === st.json.run.id)?.status).filter(Boolean);
    ok(got[0]?.type === "runs", "watch: the current list arrives on connect");
    ok(mine.includes("running") && mine.at(-1) === "done", `watch: pushed running → done (${mine.join(",")})`);
    ok(got.length <= 12, `watch: only on change (${got.length} pushes for a ~2 s reply; polling would be a request every 4 s plus a session check)`);
    ok(!JSON.stringify(got).includes("w0 "), "watch carries no reply text");
  }

  // 6) Privacy: nothing the user typed, no tool arguments and no model output in the helper console.
  ok(!consoleText.includes(SECRET) && !consoleText.includes("THE-END") && !consoleText.includes("CONTINUED") && !/"path"/.test(consoleText), "the helper console shows no prompts, tool arguments or model output");
  const tc = await api("/api/tools/call", { method: "POST", body: JSON.stringify({ name: "list_files", arguments: { path: ".", note: SECRET } }) });
  await sleep(200);
  ok(tc.status === 200 && !consoleText.includes(SECRET), "a direct tool call logs only the tool name");
} catch (e) { console.error(e); fails++; }
finally { try { helper.kill(); } catch {} }

// 7) Screenshots by reference (in-process engine with a fake screenshot tool).
try {
  const png = Buffer.alloc(200_000, 7).toString("base64");
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "serverloops-eng-"));
  const builtins = { shot: { description: "screenshot", parameters: { type: "object", properties: {} }, readOnly: true, run: async () => ({ content: "took a screenshot", display: { image: { data: png, mime: "image/png" } } }) } };
  const eng = new RunEngine({ cfg: { lmstudioUrl: LM, lmstudioToken: "" }, dir: dir2, builtins, mcp: { toolDefs: () => [], call: async () => ({}) }, toolList: () => [{ name: "shot", description: "s", parameters: {}, readOnly: true, source: "builtin" }], classifyCommand: () => [], log: { info() {}, warn() {} } });
  const go = async (imgRefs) => {
    const s = eng.start({ ...agentBody(uuid(), "tools=1 shot"), tools: [{ type: "function", function: { name: "shot", description: "s", parameters: { type: "object", properties: {} } } }], allowed: ["shot"], imgRefs });
    const evs = [];
    await new Promise((res) => { eng.subscribe(s.id, 0, (ev) => { evs.push(ev); if (ev.type === "end") res(); }); });
    return { id: s.id, evs };
  };
  const a = await go(true);
  const tm = a.evs.find((e) => e.type === "tmsg");
  const ref = tm?.data.display?.image?.ref;
  const size = JSON.stringify(tm?.data || {}).length;
  ok(ref && !tm.data.display.image.data && !tm.data.msg.meta.display.image.data && size < 3000, `screenshot sent as a reference (${size} bytes in the stream instead of ~${Math.round(png.length * 2 / 1024)} KB)`);
  const n = Number(ref.split("/").pop()), b = eng.blob(a.id, n);
  ok(b && b.data.length === 200_000 && b.mime === "image/png", "the screenshot is served by id from the rig");
  const saved = eng.get(a.id).pendingSave.find((r) => r.role === "tool");
  ok(saved?.meta?.display?.image?.data === png, "the saved history row still has the screenshot (reloads show it)");
  const b2 = await go(undefined);
  ok(b2.evs.find((e) => e.type === "tmsg")?.data.display?.image?.data === png, "an older page (no imgRefs) still gets the inline screenshot");
  eng.closeAll?.();
} catch (e) { console.error(e); fails++; }

lms.close();
console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
