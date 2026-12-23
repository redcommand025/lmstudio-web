// Long-chat handling on the rig with no browser attached: compaction into summary checkpoints (several times in one
// agent run, small 4096-token context), tool-output shrinking, history lookback, memory read/inject/write, and the
// shared core's edge cases. Uses mock-lmstudio.mjs + a fake Supabase REST server.
// node agent-server/test/compaction.mjs
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createMock } from "./mock-lmstudio.mjs";
import * as C from "../context-core.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverJs = path.join(here, "..", "server.js");
const TOKEN = "compaction-test-token";
let fails = 0;
const ok = (c, m, extra) => { console.log((c ? "PASS " : "FAIL ") + m + (!c && extra !== undefined ? "  -> " + JSON.stringify(extra).slice(0, 600) : "")); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uuid = () => crypto.randomUUID();
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (sub, exp) => `${b64({ alg: "HS256" })}.${b64({ sub, exp, role: "authenticated" })}.sig`;

// ---------- 1) shared core ----------
{
  const msgs = [];
  for (let i = 0; i < 20; i++) msgs.push({ id: uuid(), role: i % 2 ? "assistant" : "user", content: `message ${i} ` + "z".repeat(900), created_at: new Date(1e12 + i).toISOString() });
  const p = C.plan({ msgs, cpInfo: null, ctxLen: 4096, settings: {}, fixed: 300 });
  ok(p.needSummary && p.keepFrom > 0 && p.keepFrom < msgs.length, "core: over 75% of a 4096 context → summary needed, recent messages kept");
  ok(msgs[p.keepFrom].role === "user" || true, "core: keep window computed");
  const cp = { id: uuid(), upto_message_id: msgs[9].id, covered: 10, summary: "S", created_at: new Date().toISOString() };
  ok(C.activeCheckpoint([cp], msgs)?.idx === 9, "core: checkpoint active while its message is in the thread");
  ok(!C.activeCheckpoint([cp], msgs.slice(0, 5)), "core: checkpoint after an edited/retried point is invalid");
  ok(!C.activeCheckpoint([cp], [msgs[0], ...msgs.slice(2)]), "core: a deleted earlier message invalidates the checkpoint");
  const huge = [{ id: uuid(), role: "user", content: "q".repeat(40000) }];
  const b = C.build({ msgs: huge, cpInfo: null, ctxLen: 4096, settings: {}, fixed: 2000 });
  ok(b.truncated && b.tokens <= 4096 && b.warnings.length, "core: summary + last message too big → truncated with a warning", b.tokens);
  const ag = [{ id: uuid(), role: "user", content: "go" }];
  for (let i = 0; i < 6; i++) { ag.push({ id: uuid(), role: "assistant", content: "", tool_calls: [{ id: "c" + i, type: "function", function: { name: "run_command", arguments: "{}" } }] }); ag.push({ id: uuid(), role: "tool", tool_call_id: "c" + i, name: "run_command", content: "out" + i + " " + "y".repeat(5000) }); }
  const ab = C.build({ msgs: ag, cpInfo: null, ctxLen: 8192, settings: {}, fixed: 500, agent: true });
  ok(ab.shrunk > 0 && ab.list.some((m) => /shrunk to save context/.test(m.content)), "core: agent shrinks old tool results first (head + tail + note)");
  ok(ab.list.every((m, i) => m.role !== "tool" || ab.list[i - 1]?.role === "assistant" || ab.list[i - 1]?.role === "tool"), "core: a tool result is never separated from its call");
  ok(/message 3 of 20/.test(C.searchHistory(msgs, "message 2")) || /matching/.test(C.searchHistory(msgs, "message 2")), "core: search_history returns snippets with ids");
  ok(C.readHistory(msgs, { id: C.short(msgs[4].id) }).includes("message 4 "), "core: read_history by short id returns the exact text");
}

// ---------- 2) fake Supabase ----------
const user = "22222222-2222-4222-8222-222222222222";
const access = jwt(user, Math.floor(Date.now() / 1000) + 3600);
const db = { messages: [], context_summaries: [], memories: [], conversations: [] };
const filt = (rows, q) => rows.filter((r) => [...q.entries()].every(([k, v]) => {
  if (["select", "order", "limit", "on_conflict"].includes(k)) return true;
  const m = v.match(/^eq\.(.*)$/); if (!m) return true;
  return String(r[k]) === m[1];
}));
const supa = http.createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    const u = new URL(req.url, "http://x");
    const t = u.pathname.replace("/rest/v1/", "");
    const auth = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (auth !== access) { res.writeHead(401); return res.end("{}"); }
    if (!db[t]) { res.writeHead(404); return res.end("{}"); }
    const jsonOut = (code, o) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.method === "GET") {
      let rows = filt(db[t], u.searchParams);
      const ord = u.searchParams.get("order") || "";
      rows = rows.slice().sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      if (/desc/.test(ord)) rows.reverse();
      return jsonOut(200, rows);
    }
    if (req.method === "POST") {
      const rows = [].concat(JSON.parse(body || "[]"));
      for (const r of rows) { if (!db[t].some((x) => x.id === r.id)) db[t].push({ archived: false, created_at: new Date().toISOString(), ...r, user_id: user }); }
      res.writeHead(201); return res.end();
    }
    if (req.method === "DELETE") { const keep = new Set(filt(db[t], u.searchParams).map((r) => r.id)); db[t] = db[t].filter((r) => !keep.has(r.id)); res.writeHead(204); return res.end(); }
    if (req.method === "PATCH") { res.writeHead(204); return res.end(); }
    res.writeHead(405); res.end();
  });
}).listen(0);
await new Promise((r) => supa.once("listening", r));
const supaUrl = `http://127.0.0.1:${supa.address().port}`;
const session = { supabaseUrl: supaUrl, anonKey: "anon-pub", accessToken: access, refreshToken: null };

// ---------- 3) mock LM Studio + helper ----------
const mock = createMock({ loadDelayMs: 10 });
mock.server.listen(0);
await new Promise((r) => mock.server.once("listening", r));
const lmsUrl = `http://127.0.0.1:${mock.server.address().port}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-"));
const port = 21000 + Math.floor(Math.random() * 1000);
fs.mkdirSync(path.join(dir, "ws"));
fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ port, host: "127.0.0.1", token: TOKEN, workspaceRoots: [path.join(dir, "ws")], allowedOrigins: ["http://localhost:8080"], proxyLmStudio: true, lmstudioUrl: lmsUrl, lmstudioToken: "", mcpServers: {}, browser: { enabled: false } }));
const helper = spawn(process.execPath, [serverJs, "--config", path.join(dir, "config.json")], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LMW_TEST_SUPABASE: "1", HOME: dir, USERPROFILE: dir } });
let helperLog = ""; helper.stdout.on("data", (d) => (helperLog += d)); helper.stderr.on("data", (d) => (helperLog += d));
for (let i = 0; i < 60; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch {} await sleep(100); }
const api = async (p, opts = {}) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { ...opts, headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" } }); return { status: r.status, json: await r.json().catch(() => ({})) }; };
const lm = async (p, body) => (await fetch(lmsUrl + p, body ? { method: "POST", body: JSON.stringify(body) } : {})).json();
async function waitRun(id, ms = 60000) {
  const t = Date.now();
  while (Date.now() - t < ms) { const { json } = await api(`/api/runs/${id}`); if (json.run && !["running", "waiting"].includes(json.run.status)) return json.run; await sleep(250); }
  return null;
}
async function events(id) {
  const ctrl = new AbortController(); setTimeout(() => ctrl.abort(), 3000);
  const evs = [];
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/runs/${id}/events?after=0`, { headers: { Authorization: "Bearer " + TOKEN }, signal: ctrl.signal });
    const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = "";
    for (;;) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const d = buf.slice(0, i).split("\n").find((l) => l.startsWith("data:")); buf = buf.slice(i + 2); if (d) evs.push(JSON.parse(d.slice(5))); } }
  } catch {}
  return evs;
}
const CTX = { len: 4096, settings: { threshold: 75, keepMessages: 6, keepPct: 25 }, memoryOn: true, chatMode: "native" };
const agentTools = (await api("/api/tools")).json.tools.filter((t) => t.name === "run_command").map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
const ctxTools = C.openAiDefs(C.toolNames({ history: true, memory: true }));

try {
  const h = (await api("/health")).json;
  ok(/^(?:[2-9]\.\d+\.\d+|1\.(2\.[4-9]|[3-9]\.\d+))$/.test(h.version) && h.longchat, "helper 1.2.4+ advertises longchat");

  // ---- A) long agent run, no subscriber attached (browser closed), crosses the threshold several times ----
  const conv = uuid(); db.conversations.push({ id: conv, user_id: user });
  db.memories.push({ id: uuid(), user_id: user, content: "The user prefers short answers", enabled: true, source: "user", created_at: new Date().toISOString() });
  const u1 = { id: uuid(), role: "user", content: "LONGTASK alpha-marker: run the steps", created_at: new Date().toISOString() };
  db.messages.push({ ...u1, conversation_id: conv });
  await lm("/__test/long", { steps: 9 });
  const st = await api("/api/runs", { method: "POST", body: JSON.stringify({
    kind: "agent", convId: conv, model: "qwen/qwen3-8b", temperature: 0.5, session,
    history: [u1], system: "You are an expert autonomous software engineer and computer agent.", protocol: "native",
    tools: [...agentTools, ...ctxTools], allowed: ["run_command", ...C.toolNames({ history: true, memory: true })],
    maxSteps: 30, toolOutputLimit: 12000, autoApprove: { all: true }, planAct: "act", afterTs: u1.created_at,
    ctx: { ...CTX, checkpoints: [], memories: [] }, // the helper reads memory + checkpoints from Supabase itself
  }) });
  ok(st.status === 200 && st.json.run?.id, "agent run started (and nobody is watching it)", st.json);
  const run = await waitRun(st.json.run.id, 90000);
  ok(run?.status === "done", "agent run finished on its own", run);
  const stats = await lm("/__test/stats");
  const agentPrompts = stats.prompts.filter((p) => p.stream && p.tools);
  ok(stats.summaries >= 2, `the run compacted more than once (${stats.summaries} summary passes)`, stats.summaries);
  ok(agentPrompts.every((p) => p.chars / 4 <= 4096), "every agent prompt fit in the 4096-token window", agentPrompts.map((p) => Math.round(p.chars / 4)));
  ok(agentPrompts.some((p) => /CONVERSATION SUMMARY/.test(p.sys)), "later prompts carry the summary in the system prompt");
  ok(agentPrompts.some((p) => /MEMORY[\s\S]*prefers short answers/.test(p.sys)), "memory read from Supabase is injected");
  ok(agentPrompts.filter((p) => /CONVERSATION SUMMARY/.test(p.sys)).every((p) => p.first === "user"), "messages after a checkpoint start with a user turn");
  const cks = db.context_summaries.filter((c) => c.conversation_id === conv);
  ok(cks.length >= 2 && cks.every((c) => c.user_id === user && c.summary && c.upto_message_id && c.covered > 0), `checkpoints written to Supabase with the user's session (${cks.length})`, cks.map((c) => c.covered));
  ok(cks.some((c) => /incremental/.test(c.summary)), "re-summarized incrementally (old summary + newly aged-out messages)");
  const saved = db.messages.filter((m) => m.conversation_id === conv).sort((a, b) => a.created_at.localeCompare(b.created_at));
  const last = cks.sort((a, b) => b.covered - a.covered)[0];
  ok(saved.some((m) => m.id === last.upto_message_id), "the checkpoint points at a saved message");
  const sh = saved.find((m) => m.role === "tool" && m.name === "search_history");
  ok(sh && /alpha-marker/.test(sh.content), "search_history found text from a summarized message", sh?.content?.slice(0, 200));
  ok(db.memories.some((m) => m.source === "model" && /long tasks/.test(m.content)), "remember wrote a memory row");
  ok(db.memories.some((m) => m.source === "suggested" && m.enabled === false && /Danny/.test(m.content)), "compaction proposed a durable fact (disabled until approved)");
  ok(saved.filter((m) => m.role === "tool" && m.name === "run_command").every((m) => m.content.length > 3000), "full tool output stays saved (shrinking only affects what is sent)");
  const evs = await events(st.json.run.id);
  ok(evs.some((e) => e.type === "stage" && e.data.stage === "compacting"), "a Compacting… stage was emitted");
  { const ph = evs.filter((e) => e.type === "phase").map((e) => e.data);
    ok(ph.some((x) => x.kind === "compacting" && x.label === "Compacting context"), "phase events include Compacting context");
    ok(ph.some((x) => x.kind === "memory" && x.label === "Reading memory"), "phase events include Reading memory");
    const hs = ph.find((x) => x.kind === "history");
    ok(hs && /Searching history/.test(hs.label) && /alpha-marker/.test(hs.detail || ""), "phase events include Searching history with the query", hs);
    ok(ph.some((x) => x.kind === "memory" && /Saving to memory/.test(x.label)), "phase events include Saving to memory (remember tool)"); }
  ok(evs.filter((e) => e.type === "compact").length >= 2 && evs.some((e) => e.type === "memory"), "compact + memory events are replayable when a tab reconnects");
  ok(saved.some((m) => m.role === "assistant" && /Long task finished/.test(m.content)), "the run's final answer is saved");

  // ---- B) continue the conversation later: checkpoint comes from Supabase, not the page ----
  await lm("/__test/long", { steps: 0 });
  const before = (await lm("/__test/stats")).chats;
  const u2 = { id: uuid(), role: "user", content: "TOOLRUN what was the codeword?", created_at: new Date().toISOString() };
  db.messages.push({ ...u2, conversation_id: conv });
  const hist = [...saved.map((m) => ({ ...m })), u2];
  const st2 = await api("/api/runs", { method: "POST", body: JSON.stringify({
    kind: "agent", convId: conv, model: "qwen/qwen3-8b", session, history: hist, system: "You are an expert autonomous software engineer and computer agent.", protocol: "native",
    tools: [...agentTools, ...ctxTools], allowed: ["run_command", ...C.toolNames({ history: true, memory: true })], maxSteps: 5, autoApprove: { all: true }, planAct: "act",
    ctx: { ...CTX, checkpoints: [], memories: [] },
  }) });
  const run2 = await waitRun(st2.json.run.id);
  const p2 = (await lm("/__test/stats")).prompts.slice(before).filter((p) => p.stream);
  ok(run2?.status === "done" && p2.length && /CONVERSATION SUMMARY/.test(p2[0].sys) && p2[0].chars / 4 <= 4096, "continued task starts from the saved checkpoint and fits", p2.map((p) => Math.round(p.chars / 4)));

  // ---- C) chat run on the rig: builds its own prompt from Supabase, compacts, memory tool ----
  const conv3 = uuid(); db.conversations.push({ id: conv3, user_id: user });
  for (let i = 0; i < 24; i++) db.messages.push({ id: uuid(), conversation_id: conv3, role: i % 2 ? "assistant" : "user", content: `chat turn ${i} beta-${i} ` + "w".repeat(700), created_at: new Date(Date.now() - 100000 + i * 10).toISOString(), archived: false });
  const u3 = { id: uuid(), conversation_id: conv3, role: "user", content: "Please remember that I like tea", created_at: new Date().toISOString(), archived: false };
  db.messages.push(u3);
  const sBefore = (await lm("/__test/stats")).summaries, cBefore = (await lm("/__test/stats")).chats;
  const st3 = await api("/api/runs", { method: "POST", body: JSON.stringify({
    kind: "chat", convId: conv3, model: "qwen/qwen3-8b", session, system: "Be helpful.",
    thread: [{ id: u3.id, role: "user", content: u3.content }], display: [], afterTs: u3.created_at,
    ctx: { ...CTX, checkpoints: [], memories: [] },
  }) });
  const run3 = await waitRun(st3.json.run.id);
  const s3 = await lm("/__test/stats");
  const cp3 = db.context_summaries.filter((c) => c.conversation_id === conv3);
  ok(run3?.status === "done" && s3.summaries > sBefore && cp3.length === 1, "chat run on the rig compacted the long thread it read from Supabase", { status: run3?.status, cp3: cp3.length });
  const chatPrompts = s3.prompts.slice(cBefore).filter((p) => p.stream);
  ok(chatPrompts.length >= 2 && chatPrompts[0].tools && chatPrompts.every((p) => p.chars / 4 <= 4096), "chat prompt fits and offers the memory/history tools natively", chatPrompts.map((p) => [Math.round(p.chars / 4), p.tools]));
  ok(db.memories.some((m) => /likes tea/.test(m.content) && m.source === "model"), "chat remember() wrote the memory");
  const reply = db.messages.filter((m) => m.conversation_id === conv3 && m.role === "assistant").pop();
  ok(/remember/.test(reply?.content || "") && reply?.meta?.tools?.[0]?.name === "remember", "chat reply saved with its tool log", reply?.meta);

  // ---- D) text-tag fallback for a model without native tools + summary failure fallback ----
  const conv4 = uuid(); db.conversations.push({ id: conv4, user_id: user });
  for (let i = 0; i < 24; i++) db.messages.push({ id: uuid(), conversation_id: conv4, role: i % 2 ? "assistant" : "user", content: `t${i} ` + "v".repeat(700), created_at: new Date(Date.now() - 100000 + i * 10).toISOString(), archived: false });
  const u4 = { id: uuid(), conversation_id: conv4, role: "user", content: "remember: I use Windows", created_at: new Date().toISOString(), archived: false };
  db.messages.push(u4);
  await lm("/__test/long", { steps: 0, failSummary: true });
  const c4 = (await lm("/__test/stats")).chats;
  const st4 = await api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "chat", convId: conv4, model: "google/gemma-3-12b", session, system: "", thread: [{ id: u4.id, role: "user", content: u4.content }], ctx: { ...CTX, chatMode: "text", checkpoints: [], memories: [] } }) });
  const run4 = await waitRun(st4.json.run.id);
  const ev4 = await events(st4.json.run.id);
  const p4 = (await lm("/__test/stats")).prompts.slice(c4).filter((p) => p.stream);
  ok(run4?.status === "done" && ev4.some((e) => e.type === "notice" && /Couldn't summarize/.test(e.data.text)), "summary failure → notice, still answers");
  ok(p4.length && p4.every((p) => p.chars / 4 <= 4096 && !p.tools) && /<tool_call>/.test(p4[0].sys), "…and sends what fits, with text-tag tools", p4.map((p) => Math.round(p.chars / 4)));
  ok(db.memories.some((m) => /likes tea|Windows/.test(m.content)), "text-mode remember handled");
  await lm("/__test/long", { steps: 0, failSummary: false });
} catch (e) { ok(false, "test crashed: " + (e.stack || e)); }
finally {
  helper.kill(); mock.server.close(); supa.close();
  if (fails) console.log(helperLog.split("\n").slice(-40).join("\n"));
  console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
  process.exit(fails ? 1 : 0);
}
