// Integration test for rig-side runs: spawns a fake LM Studio + the helper on random ports.
// node agent-server/test/runs.mjs
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.join(here, "..", "server.js");
const TOKEN = "runs-test-token";
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- fake LM Studio ----
function sse(res, chunks, delay) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  let i = 0;
  const t = setInterval(() => {
    if (i < chunks.length) res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: chunks[i++] }] }) + "\n\n");
    else { res.write("data: " + JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }) + "\n\n"); res.write("data: [DONE]\n\n"); res.end(); clearInterval(t); }
  }, delay);
  res.on("close", () => clearInterval(t));
}
const lms = http.createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    if (req.url === "/api/v1/models") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ models: [{ key: "m", loaded_instances: [{ id: "m" }] }, { key: "cold", loaded_instances: [] }] })); }
    if (req.url !== "/v1/chat/completions") { res.writeHead(404); return res.end("{}"); }
    const j = JSON.parse(body);
    const last = [...j.messages].reverse().find((m) => m.role === "user")?.content || "";
    if (j.tools) {
      const done = j.messages.some((m) => m.role === "tool");
      if (done) return sse(res, [{ content: "Agent finished." }], 20);
      return sse(res, [{ content: "Cleaning." }, { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: "rm -rf build" }) } }] }], 20);
    }
    if (/progress/.test(last)) { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write("data: " + JSON.stringify({ choices: [], prompt_progress: { total: 200, processed: 100 } }) + "\n\n"); return setTimeout(() => { res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "hmm " } }] }) + "\n\n"); res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" } }] }) + "\n\n"); res.write("data: [DONE]\n\n"); res.end(); }, 600); }
    const n = /slow/.test(last) ? 60 : 3;
    sse(res, [...Array.from({ length: n }, (_, i) => ({ content: `w${i} ` })), { content: "THE-END" }], /slow/.test(last) ? 60 : 10);
  });
}).listen(0);
await new Promise((r) => lms.once("listening", r));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runs-test-"));
const port = 18000 + Math.floor(Math.random() * 2000);
fs.mkdirSync(path.join(dir, "ws"));
fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ port, host: "127.0.0.1", token: TOKEN, workspaceRoots: [path.join(dir, "ws")], allowedOrigins: ["http://localhost:8080"], proxyLmStudio: true, lmstudioUrl: `http://127.0.0.1:${lms.address().port}`, lmstudioToken: "", mcpServers: {}, browser: { enabled: false } }));
let helper;
async function startHelper() {
  helper = spawn(process.execPath, [server, "--config", path.join(dir, "config.json")], { stdio: ["ignore", "pipe", "pipe"] });
  helper.stdout.on("data", () => {}); helper.stderr.on("data", () => {});
  for (let i = 0; i < 50; i++) { try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) return r.json(); } catch {} await sleep(100); }
  throw new Error("helper didn't start");
}
const api = async (p, opts = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { ...opts, headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" } });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
async function readEvents(id, after = 0, { until, maxMs = 15000, abortAfter } = {}) {
  const ctrl = new AbortController();
  const evs = [];
  const timer = setTimeout(() => ctrl.abort(), maxMs);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/runs/${id}/events?after=${after}`, { headers: { Authorization: "Bearer " + TOKEN }, signal: ctrl.signal });
    const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = "";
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
const uuid = () => crypto.randomUUID();

try {
  const h = await startHelper();
  ok(/^(?:[2-9]\.\d+\.\d+|1\.(2\.[4-9]|[3-9]\.\d+))$/.test(h.version) && h.runs === true && h.stages === true, `health reports 1.2.4 with runs+stages (${h.version})`);
  const info = await api("/api/info");
  ok(info.json.features?.includes("runs"), "/api/info lists the runs feature");
  ok((await fetch(`http://127.0.0.1:${port}/api/runs`)).status === 401, "runs API needs the token");

  // 1) chat run survives the client disconnecting
  const conv = uuid();
  const st = await api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "chat", convId: conv, model: "m", messages: [{ role: "user", content: "slow please" }], display: [{ role: "user", content: "slow please" }] }) });
  ok(st.status === 200 && st.json.run?.status === "running", "chat run started");
  const id = st.json.run.id;
  const first = await readEvents(id, 0, { abortAfter: 14 });
  ok(first[0]?.type === "init" && first.some((e) => e.type === "delta"), "stream gives init + deltas, then the client disconnects");
  ok(first.some((e) => e.type === "stage" && e.data.stage === "thinking"), "chat emits a thinking stage before tokens");
  ok(first.some((e) => e.type === "stage" && e.data.stage === "working"), "chat moves to working once tokens arrive");
  const dup = await api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "chat", convId: conv, model: "m", messages: [{ role: "user", content: "x" }] }) });
  ok(dup.status === 409, "second run in the same conversation is refused (409)");
  const lastSeq = first[first.length - 1].seq;
  const resumed = await readEvents(id, lastSeq, { until: (e) => e.type === "end" });
  ok(resumed.every((e) => e.seq > lastSeq), "resume with ?after= only sends newer events");
  const cmsg = resumed.find((e) => e.type === "cmsg");
  ok(cmsg && /w0 [\s\S]*THE-END$/.test(cmsg.data.msg.content), "run kept going while detached and produced the full reply");
  ok(resumed.at(-1)?.type === "end" && resumed.at(-1).data.status === "done", "end event: done");
  const got = await api(`/api/runs/${id}`);
  ok(got.json.run.status === "done" && got.json.pending.length === 1 && got.json.pending[0].created_at, "no session: reply kept as pending (to be synced by the site)");
  ok(resumed.some((e) => e.type === "stage" && e.data.stage === "reviewing"), "chat reviewing stage while saving the reply");
  const replay = await readEvents(id, 0, { until: (e) => e.type === "end" });
  ok(replay[0].type === "init" && replay.some((e) => e.type === "cmsg"), "a finished run can be replayed from the start");
  ok(replay.some((e) => e.type === "stage"), "replay includes stage events");
  { const ph = replay.filter((e) => e.type === "phase");
    const kinds = ph.map((e) => e.data.kind);
    ok(kinds[0] === "queued" && kinds.includes("prompt") && kinds.includes("writing") && kinds.includes("reviewing") && kinds.at(-1) === "done", `chat phases in order: ${kinds.join(">")}`);
    ok(kinds.indexOf("queued") < kinds.indexOf("prompt") && kinds.indexOf("prompt") < kinds.indexOf("writing") && kinds.indexOf("writing") < kinds.indexOf("reviewing"), "phases are queued → prompt → writing → reviewing → done");
    ok(ph.every((e) => e.t > 0) && ph.every((e, i) => i === 0 || e.t >= ph[i - 1].t), "phase events are timestamped in order (the site builds durations from them)");
    ok(/tokens/.test(ph.find((e) => e.data.kind === "prompt")?.data.detail || "") && ph.find((e) => e.data.kind === "prompt")?.data.tokens > 0, "prompt phase reports the prompt size");
    ok(ph.at(-1).data.ms >= 0 && replay.findIndex((e) => e.type === "phase" && e.data.kind === "done") < replay.findIndex((e) => e.type === "end"), "the done phase (with its duration) comes before the end event");
    ok(!replay.some((e) => e.type === "phase" && /w0|THE-END/.test(JSON.stringify(e.data))), "phase events never carry reply or reasoning text"); }
  const syn = await api(`/api/runs/${id}/synced`, { method: "POST", body: JSON.stringify({ ids: [got.json.pending[0].id] }) });
  ok(syn.json.removed === 1 && (await api(`/api/runs/${id}`)).json.pending.length === 0, "synced removes pending rows");
  const list = await api("/api/runs");
  ok(list.json.runs.some((r) => r.id === id), "GET /api/runs lists it");

  // 2) agent run waits for approval with no client attached
  const aconv = uuid();
  const ag = await api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "agent", convId: aconv, model: "m", system: "sys", protocol: "auto",
    history: [{ role: "user", content: "clean up" }], tools: [{ type: "function", function: { name: "run_command", description: "x", parameters: { type: "object", properties: {} } } }],
    allowed: ["run_command"], autoApprove: { readOnly: true, all: true, tools: [] }, maxSteps: 5 }) });
  ok(ag.status === 200, "agent run started");
  let s = null;
  for (let i = 0; i < 50; i++) { s = (await api(`/api/runs/${ag.json.run.id}`)).json.run; if (s.status === "waiting") break; await sleep(100); }
  ok(s.status === "waiting" && s.waitingFor.includes("c1"), "dangerous command waits for approval even with auto-approve all (nobody attached)");
  ok(s.stage === "waiting" && /approval/i.test(s.progress?.text || ""), `agent stage is waiting (${s.stage}: ${s.progress?.text})`);
  await sleep(500);
  ok((await api(`/api/runs/${ag.json.run.id}`)).json.run.status === "waiting", "still waiting while disconnected");
  const ap = await api(`/api/runs/${ag.json.run.id}/approve`, { method: "POST", body: JSON.stringify({ callId: "c1", ok: false }) });
  ok(ap.json.ok === true, "reject accepted");
  const aev = await readEvents(ag.json.run.id, 0, { until: (e) => e.type === "end" });
  ok(aev.some((e) => e.type === "approval") && aev.some((e) => e.type === "approval_done" && e.data.ok === false), "approval + approval_done in the stream");
  ok(aev.some((e) => e.type === "tmsg" && e.data.msg.meta.status === "rejected"), "rejected tool result recorded");
  ok(aev.at(-1).data.status === "done", "agent run finished");
  { const ph = aev.filter((e) => e.type === "phase");
    const cmd = ph.find((e) => e.data.kind === "command");
    ok(cmd && cmd.data.label === "Running command" && /rm -rf build/.test(cmd.data.detail) && cmd.data.callId === "c1", "agent: Running command phase with a short command");
    const apv = ph.find((e) => e.data.kind === "approval");
    ok(apv && apv.data.callId === "c1" && /Waiting for your approval/.test(apv.data.label) && /rm -rf build/.test(apv.data.detail), "agent: Waiting for your approval phase names the call");
    ok(ph.findIndex((e) => e.data.kind === "approval") > ph.findIndex((e) => e.data.kind === "command"), "agent: command phase comes before the approval wait");
    ok(ph.at(-1).data.kind === "done", "agent: ends with a done phase"); }

  // 3) stop
  const sconv = uuid();
  const sr = await api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "chat", convId: sconv, model: "m", messages: [{ role: "user", content: "slow" }] }) });
  await sleep(400);
  await api(`/api/runs/${sr.json.run.id}/stop`, { method: "POST" });
  const sev = await readEvents(sr.json.run.id, 0, { until: (e) => e.type === "end" });
  ok(sev.at(-1).data.status === "stopped" && sev.some((e) => e.type === "cmsg"), "stop keeps the partial reply and ends as stopped");
  ok(sev.filter((e) => e.type === "phase").at(-1)?.data.kind === "stopped", "stop: last phase is Stopped");
  { // model not loaded in LM Studio -> a real "Loading model" phase; progress chunks -> a percentage
    const lc = uuid();
    const lr = await api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "chat", convId: lc, model: "cold", messages: [{ role: "user", content: "hello" }] }) });
    const lev = await readEvents(lr.json.run.id, 0, { until: (e) => e.type === "end" });
    const lk = lev.filter((e) => e.type === "phase").map((e) => e.data.kind);
    ok(lk.includes("loading") && !lk.includes("prompt") && lk.at(-1) === "done", `model that LM Studio hasn't loaded shows Loading model (${lk.join(">")})`);
    const pc = uuid();
    const pr = await api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "chat", convId: pc, model: "m", messages: [{ role: "user", content: "progress" }] }) });
    const pev = await readEvents(pr.json.run.id, 0, { until: (e) => e.type === "end" });
    const pp = pev.filter((e) => e.type === "phase" && e.data.kind === "prompt" && e.data.pct != null);
    ok(pp.length >= 1 && pp.at(-1).data.pct === 50, `prompt progress from LM Studio is reported as a percentage (${pp.map((e) => e.data.pct)})`);
    const pk = pev.filter((e) => e.type === "phase").map((e) => e.data.kind);
    ok(pk.indexOf("thinking") > pk.indexOf("prompt") && pk.indexOf("writing") > pk.indexOf("thinking"), `thinking then writing (${pk.join(">")})`);
    ok(!pev.some((e) => e.type === "phase" && /hmm/.test(JSON.stringify(e.data))), "phase events carry no reasoning text");
  }

  // 4) helper restart mid-run
  const rconv = uuid();
  const rr = await api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "chat", convId: rconv, model: "m", messages: [{ role: "user", content: "slow" }] }) });
  await sleep(1800); // past the 1s journal throttle
  helper.kill("SIGTERM");
  await new Promise((r) => helper.once("exit", r));
  ok(fs.readdirSync(path.join(dir, "runs")).length >= 1, "journal files on disk");
  await startHelper();
  const after = (await api(`/api/runs/${rr.json.run.id}`)).json;
  ok(after.run?.status === "interrupted", `after a restart the run is marked interrupted (${after.run?.status})`);
  ok(after.pending.some((p) => /w0 [\s\S]*Interrupted/.test(p.content)), "partial text kept and queued for saving");
  const iev = await readEvents(rr.json.run.id, 0, { until: (e) => e.type === "end" });
  ok(iev.some((e) => e.type === "notice" && e.data.kind === "interrupted") && iev.at(-1).data.status === "interrupted", "stream replays notice + end after restart");
  ok((await api(`/api/runs/${id}`)).json.run?.status === "done", "earlier finished runs survive the restart");

  // 5) limits and validation
  const bad = await api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "chat", convId: "nope", model: "m" }) });
  ok(bad.status === 400, "bad convId rejected");
  const badSess = await api("/api/session", { method: "POST", body: JSON.stringify({ supabaseUrl: "https://evil.example.com", anonKey: "x", accessToken: "a.b.c" }) });
  ok(badSess.status === 400, "session with a non-Supabase URL rejected");
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "chat", convId: uuid(), model: "m", messages: [{ role: "user", content: "slow" }] }) })).json.run?.id);
  const fifth = await api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "chat", convId: uuid(), model: "m", messages: [{ role: "user", content: "slow" }] }) });
  ok(fifth.status === 429, "5th concurrent run refused (429)");
  for (const x of ids) await api(`/api/runs/${x}/stop`, { method: "POST" });
} catch (e) { console.error(e); fails++; }
finally {
  try { helper?.kill("SIGTERM"); } catch {}
  lms.close();
  await sleep(300);
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
