// Helper integration test: recovery from LM Studio's "peg-native format" error (HTTP 500 and in-band stream error),
// for rig-side chat and agent runs. node agent-server/test/recover.mjs
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isPegError, retryTemp, withReplayReasoning, stripReplayReasoning, isGptOss } from "../recovery.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.join(here, "..", "server.js");
const TOKEN = "recover-test-token";
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PEG = { code: 500, message: "The model produced output that does not match the expected peg-native format", type: "server_error" };

// ---- fake LM Studio ----
const S = { reqs: [], mode: "stream", fails: 0, when: "any", rejectReplay: false };
function sse(res, chunks, delay = 5, tail = true) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  let i = 0;
  const t = setInterval(() => {
    if (i < chunks.length) { const c = chunks[i++]; res.write("data: " + JSON.stringify(c.error ? c : { choices: [{ index: 0, delta: c }] }) + "\n\n"); }
    else { if (tail) { res.write("data: " + JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }) + "\n\n"); res.write("data: [DONE]\n\n"); } res.end(); clearInterval(t); }
  }, delay);
  res.on("close", () => clearInterval(t));
}
const lms = http.createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    if (req.url !== "/v1/chat/completions") { res.writeHead(404); return res.end("{}"); }
    const j = JSON.parse(body);
    S.reqs.push(j);
    if (S.rejectReplay && j.messages.some((m) => "reasoning_content" in m)) { res.writeHead(400, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: { message: "Unrecognized request argument: reasoning_content" } })); }
    if (S.fails > 0 && (S.when === "any" || j.tools)) {
      S.fails--;
      if (S.mode === "http") { res.writeHead(500, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: PEG })); }
      return sse(res, [{ content: "garbled partial " }, { error: PEG }], 5, false);
    }
    const lastUser = [...j.messages].reverse().find((m) => m.role === "user")?.content || "";
    const sys = j.messages[0]?.content || "";
    if (j.tools) {
      if (j.messages.some((m) => m.role === "tool")) return sse(res, [{ content: "Agent finished (native)." }]);
      return sse(res, [{ content: "Running. " }, { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: "echo hi" }) } }] }]);
    }
    if (/<tool_call>/.test(sys)) {
      if (/<tool_result/.test(lastUser)) return sse(res, [{ content: "Agent finished (text)." }]);
      return sse(res, [{ content: "Running.\n<tool_call>\n" + JSON.stringify({ name: "run_command", arguments: { command: "echo hi" } }) + "\n</tool_call>" }]);
    }
    sse(res, [{ content: "Hello " }, { content: "THE-END" }]);
  });
}).listen(0);
await new Promise((r) => lms.once("listening", r));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recover-test-"));
const port = 22000 + Math.floor(Math.random() * 2000);
fs.mkdirSync(path.join(dir, "ws"));
fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ port, host: "127.0.0.1", token: TOKEN, workspaceRoots: [path.join(dir, "ws")], allowedOrigins: [], proxyLmStudio: true, lmstudioUrl: `http://127.0.0.1:${lms.address().port}`, lmstudioToken: "", mcpServers: {}, browser: { enabled: false } }));
let log = "";
const helper = spawn(process.execPath, [server, "--config", path.join(dir, "config.json")], { stdio: ["ignore", "pipe", "pipe"] });
helper.stdout.on("data", (d) => (log += d)); helper.stderr.on("data", (d) => (log += d));
const api = async (p, opts = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { ...opts, headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" } });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
async function events(id) {
  const ctrl = new AbortController(); const evs = [];
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/runs/${id}/events?after=0`, { headers: { Authorization: "Bearer " + TOKEN }, signal: ctrl.signal });
    const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = "";
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const blk = buf.slice(0, i); buf = buf.slice(i + 2);
        const d = blk.split("\n").find((l) => l.startsWith("data:")); if (!d) continue;
        const ev = JSON.parse(d.slice(5)); evs.push(ev); if (ev.type === "end") { ctrl.abort(); return evs; }
      }
    }
  } catch (e) { if (e.name !== "AbortError") throw e; } finally { clearTimeout(timer); }
  return evs;
}
const uuid = () => crypto.randomUUID();
const TOOLS = [{ type: "function", function: { name: "run_command", description: "x", parameters: { type: "object", properties: { command: { type: "string" } } } } }];
const reset = (o = {}) => { S.reqs.length = 0; Object.assign(S, { mode: "stream", fails: 0, when: "any", rejectReplay: false }, o); };
async function chat(model = "openai/gpt-oss-20b", effort) {
  const r = await api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "chat", convId: uuid(), model, effort, messages: [{ role: "user", content: "hello" }], display: [{ role: "user", content: "hello" }] }) });
  return events(r.json.run.id);
}
async function agent(extra = {}, history = [{ role: "user", content: "do it" }], model = "openai/gpt-oss-20b") {
  const r = await api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "agent", convId: uuid(), model, system: "NATIVE-SYS", systemXml: "XML-SYS <tool_call> format", protocol: "auto", history, tools: TOOLS, allowed: ["run_command"], autoApprove: { all: true, tools: [] }, maxSteps: 4, temperature: 0.7, ...extra }) });
  return events(r.json.run.id);
}
const of = (evs, t) => evs.filter((e) => e.type === t);

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch {} await sleep(100); }
  const h = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  ok(/^(?:[2-9]\.\d+\.\d+|1\.(2\.[4-9]|[3-9]\.\d+))$/.test(h.version) && h.recover === true, "health reports 1.2.4 with recover");

  // unit
  ok(isPegError("Engine protocol predict stream returned an error: {\"code\":500,\"message\":\"The model produced output that does not match the expected peg-native format\"}") && isPegError(new Error("x does not match the expected y")) && !isPegError("out of memory"), "isPegError matches the real error text only");
  ok(retryTemp(0.7, 0) === 0.7 && retryTemp(0.7, 1) === 0.45 && retryTemp(0.7, 2) === 0.2 && retryTemp(0.15, 1) === 0.1, "retry temperature steps down, never below 0.1");
  const w = withReplayReasoning({ role: "assistant", content: "", tool_calls: [] }, "<think>plan it</think>\n\nok");
  ok(w.reasoning_content === "plan it" && w.reasoning === "plan it" && withReplayReasoning({ role: "assistant" }, "no think").reasoning_content.length > 3, "replay uses real reasoning, else a short placeholder");
  ok(stripReplayReasoning({ messages: [{ role: "assistant", reasoning_content: "x", content: "a" }] }).messages[0].reasoning_content === undefined && stripReplayReasoning({ messages: [{ role: "user", content: "a" }] }) === null, "stripReplayReasoning removes the fields (or returns null)");

  // ---- chat ----
  for (const mode of ["stream", "http"]) {
    reset({ mode, fails: 1 });
    let evs = await chat();
    const cm = of(evs, "cmsg")[0];
    ok(of(evs, "retry").length === 1 && of(evs, "error").length === 0 && cm?.data.msg.content === "Hello THE-END" && !/garbled/.test(cm.data.msg.content), `chat, ${mode} error once: silent retry, no error, no leftover partial text`);
    ok(S.reqs.length === 2 && S.reqs[0].temperature === 0.7 && S.reqs[1].temperature === 0.45, `chat ${mode}: second try runs at a lower temperature (${S.reqs.map((r) => r.temperature)})`);
    ok(evs.at(-1).data.status === "done", `chat ${mode}: run ends done`);
  }
  reset({ mode: "stream", fails: 2 });
  let evs = await chat("openai/gpt-oss-20b", { level: "high", label: "High", reasoning_effort: "high", max_tokens: 5000 });
  ok(of(evs, "retry").length === 2 && of(evs, "cmsg").length === 1 && of(evs, "error").length === 0, "chat fails twice: still recovers on the third try");
  ok(S.reqs[0].reasoning_effort === "high" && S.reqs[1].reasoning_effort === "high" && S.reqs[2].reasoning_effort === undefined && S.reqs[2].max_tokens === undefined, "chat: third try drops the reasoning-specific params");
  reset({ mode: "http", fails: 9 }); log = "";
  evs = await chat();
  const ce = of(evs, "error")[0];
  ok(S.reqs.length === 3 && ce?.data.retry === true && /known gpt-oss issue/.test(ce.data.message) && !/peg-native/.test(ce.data.message) && evs.at(-1).data.status === "error", `chat fails every time: clear message with Retry flag (${ce?.data.message?.slice(0, 60)})`);
  // 1.7.2 privacy: the console says it happened (with a size) but never the raw text, which can carry model output.
  ok(/output-format error/.test(log) && !/peg-native/.test(log), "the error is noted on the helper console without its raw text");

  // ---- agent ----
  reset({ mode: "stream", fails: 1, when: "tools" });
  evs = await agent();
  ok(of(evs, "retry").length === 1 && of(evs, "toolmode").length === 0 && of(evs, "tmsg").length === 1 && of(evs, "tmsg")[0].data.msg.meta.status === "done", "agent, error once: silent retry, still native, tool ran once");
  ok(of(evs, "amsg").length === 2 && !of(evs, "amsg").some((e) => /garbled/.test(e.data.msg.content)) && evs.at(-1).data.status === "done", "agent: no duplicated or garbled saved text");
  ok(S.reqs[0].temperature === 0.7 && S.reqs[1].temperature === 0.45 && S.reqs[1].tools, "agent retry: lower temperature, same native tools");

  reset({ mode: "http", fails: 2, when: "tools" });
  evs = await agent();
  const tm = of(evs, "toolmode");
  ok(of(evs, "retry").length === 2 && tm.length === 1 && tm[0].data.mode === "text" && tm[0].data.model === "openai/gpt-oss-20b", "agent, fails twice (HTTP 500): switches the run to text-mode tools and says so");
  { const ph = of(evs, "phase").map((e) => e.data.kind);
    ok(ph.includes("retry") && ph.includes("texttools") && ph.indexOf("texttools") > ph.indexOf("retry"), `phase events mark the retries and the switch to text tools (${ph.join(">")})`);
    const rt = of(evs, "phase").filter((e) => e.data.kind === "retry");
    ok(rt.length === 2 && rt[0].data.attempt === 2 && rt[1].data.attempt === 3 && rt.every((e) => e.data.of === 3), "retry phases carry attempt n of 3"); }
  ok(!S.reqs[2].tools && /XML-SYS/.test(S.reqs[2].messages[0].content) && of(evs, "tmsg")[0]?.data.msg.meta.status === "done" && evs.at(-1).data.status === "done", "agent text mode: no `tools` field, tools described in the prompt, tool call parsed and run");
  ok(!S.reqs.at(-1).tools && S.reqs.at(-1).messages.some((m) => m.role === "user" && /<tool_result/.test(m.content)) && !S.reqs.at(-1).messages.some((m) => m.tool_calls || m.role === "tool"), "agent text mode: earlier calls/results replayed as plain text");
  ok(of(evs, "approval").length === 0, "tool approvals unaffected (auto-approved here, none invented)");

  // approval stays required through a recovered step
  reset({ mode: "stream", fails: 1, when: "tools" });
  const ar = await api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "agent", convId: uuid(), model: "openai/gpt-oss-20b", system: "S", systemXml: "X <tool_call>", protocol: "auto", history: [{ role: "user", content: "do it" }], tools: TOOLS, allowed: ["run_command"], autoApprove: { tools: [] }, maxSteps: 3 }) });
  let st = null; for (let i = 0; i < 60; i++) { st = (await api(`/api/runs/${ar.json.run.id}`)).json.run; if (st.status === "waiting") break; await sleep(100); }
  ok(st.status === "waiting" && st.waitingFor.includes("c1"), "agent: after a retried step the tool call still waits for approval");
  await api(`/api/runs/${ar.json.run.id}/approve`, { method: "POST", body: JSON.stringify({ callId: "c1", ok: false }) });
  await events(ar.json.run.id);

  reset({ mode: "stream", fails: 9, when: "tools" }); log = "";
  evs = await agent({ protocol: "native" });
  const ae = of(evs, "error")[0];
  ok(S.reqs.length === 3 && of(evs, "toolmode").length === 0 && ae?.data.retry === true && /switch tool calling to Text in Agent settings/.test(ae.data.message) && S.reqs.every((r) => r.tools), "agent in Native mode never switches: clear message with Retry");
  ok(/output-format error/.test(log) && !/peg-native/.test(log), "agent: error noted on the helper console without its raw text");
  reset({ mode: "stream", fails: 9, when: "tools" });
  evs = await agent({ textTools: true });
  ok(S.reqs[0].tools === undefined && of(evs, "toolmode").length === 0 && of(evs, "retry").length === 0 && evs.at(-1).data.status === "done", "agent starts in text mode when the model is remembered (no native attempt, no retry)");
  reset({ mode: "stream", fails: 9, when: "tools" });
  evs = await agent({ protocol: "xml", system: "S <tool_call>", systemXml: undefined });
  ok(S.reqs[0].tools === undefined && evs.at(-1).data.status === "done", "agent in Text mode never sends native tools");

  // ---- gpt-oss replay ----
  const hist = [{ role: "user", content: "go" }, { role: "assistant", content: "<think>need the dir listing</think>\n\nOn it.", tool_calls: [{ id: "h1", type: "function", function: { name: "run_command", arguments: "{\"command\":\"echo a\"}" } }] }, { role: "tool", tool_call_id: "h1", name: "run_command", content: "a", meta: { status: "done" } }];
  reset();
  await agent({}, hist);
  const asst = S.reqs[0].messages.find((m) => m.role === "assistant" && m.tool_calls);
  ok(asst?.reasoning_content === "need the dir listing" && asst.reasoning === "need the dir listing", "gpt-oss + Auto: replayed tool-call turn carries its reasoning");
  const noThink = [hist[0], { ...hist[1], content: "On it." }, hist[2]];
  reset(); await agent({}, noThink);
  ok(S.reqs[0].messages.find((m) => m.tool_calls)?.reasoning_content?.length > 3, "gpt-oss + Auto: a placeholder is used when there's no reasoning");
  reset(); await agent({}, hist, "qwen/qwen3-8b");
  ok(!S.reqs[0].messages.some((m) => "reasoning_content" in m), "other models: no reasoning fields added");
  reset(); await agent({ protocol: "native" }, hist);
  ok(!S.reqs[0].messages.some((m) => "reasoning_content" in m), "Native mode: replay fields stay off");
  reset({ rejectReplay: true }); evs = await agent({}, hist);
  ok(S.reqs.length === 2 && !S.reqs[1].messages.some((m) => "reasoning_content" in m) && evs.at(-1).data.status === "done" && of(evs, "error").length === 0, "if LM Studio rejects the replay fields, the request is repeated without them");
} catch (e) { console.error(e); fails++; }
finally {
  try { helper.kill("SIGTERM"); } catch {}
  lms.close();
  await sleep(300);
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
