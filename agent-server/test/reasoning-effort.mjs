// reasoning_effort "off" → "none" (helper 1.7.8), against a mock LM Studio that behaves like newer LM Studio builds:
// it refuses any reasoning_effort outside none/minimal/low/medium/high/xhigh with
//   Invalid 'reasoning_effort' value: 'off'. Supported values: none, minimal, low, medium, high, xhigh.
// Covers ✨ Expand idea (through the helper's /lmstudio proxy, old-site "off" body and new body) and a chat path
// (rig-side run through /api/runs), plus the retry-without-the-field fallback.
// node agent-server/test/reasoning-effort.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createMock } from "./mock-lmstudio.mjs";
import * as K from "../../comfy-core.js";
import { normalizeReasoningEffort, cleanEffort, applyEffort } from "../effort.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.join(here, "..", "server.js");
const TOKEN = "reasoning-test-token";
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const mock = createMock({ loadDelayMs: 20 });
mock.server.listen(0); await new Promise((r) => mock.server.once("listening", r));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reasoning-test-"));
const port = 22000 + Math.floor(Math.random() * 2000);
fs.mkdirSync(path.join(dir, "ws"));
fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ port, host: "127.0.0.1", token: TOKEN, workspaceRoots: [path.join(dir, "ws")], allowedOrigins: [], proxyLmStudio: true, lmstudioUrl: `http://127.0.0.1:${mock.server.address().port}`, lmstudioToken: "", mcpServers: {}, browser: { enabled: false } }));
const helper = spawn(process.execPath, [server, "--config", path.join(dir, "config.json")], { stdio: ["ignore", "pipe", "pipe"] });
helper.stdout.on("data", () => {}); helper.stderr.on("data", () => {});
const H = `http://127.0.0.1:${port}`;
const auth = { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" };

// Read an SSE answer the way the site does: collect content, and surface an in-band error event.
async function readSse(res) {
  const raw = await res.text();
  let content = "", error = "";
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("data:")) continue;
    const data = t.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    let j; try { j = JSON.parse(data); } catch { continue; }
    if (j.error) { error = j.error.message || JSON.stringify(j.error); continue; }
    content += j.choices?.[0]?.delta?.content || j.choices?.[0]?.message?.content || "";
  }
  return { status: res.status, content, error };
}

try {
  let h; for (let i = 0; i < 50; i++) { try { h = await (await fetch(H + "/health")).json(); break; } catch { await sleep(100); } }
  const vAtLeast = (v, min) => { const a = String(v || "").split(".").map(Number), b = min.split(".").map(Number); for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0); } return true; };
  ok(vAtLeast(h?.version, "1.7.8"), "helper reports 1.7.8 or newer (reasoning_effort fix): " + h?.version);

  // ---- the mapper ----
  const cases = [["off", "none"], [false, "none"], ["disabled", "none"], ["none", "none"], ["minimal", "minimal"], ["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "xhigh"], ["on", undefined], ["extreme", undefined]];
  ok(cases.every(([v, want]) => normalizeReasoningEffort(v) === want), "mapper: off/false/disabled → none, valid kept, on/unknown dropped");
  ok(cleanEffort({ level: "off", label: "Off", reasoning_effort: "off" }).reasoning_effort === "none", "cleanEffort turns an old site's effort 'off' into 'none' and keeps level off");
  const b = applyEffort({ messages: [{ role: "user", content: "hi" }] }, { level: "off", reasoning_effort: "on" });
  ok(!("reasoning_effort" in b), "applyEffort drops 'on' (not a valid LM Studio value)");

  // ---- sanity: the mock refuses 'off' the way the user's LM Studio did ----
  const direct = await fetch(`http://127.0.0.1:${mock.server.address().port}/v1/chat/completions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "qwen/qwen3-8b", messages: [{ role: "user", content: "x" }], reasoning_effort: "off", stream: false }) });
  const dj = await direct.json();
  ok(direct.status === 400 && /Invalid 'reasoning_effort' value: 'off'/.test(dj.error?.message || ""), "mock LM Studio rejects 'off' with the reported error");

  // ---- ✨ Expand idea through the helper proxy ----
  // Old cached site: builds the body itself with reasoning_effort "off".
  const oldBody = { ...K.expandChatBody({ model: "qwen/qwen3-8b", idea: "EXPAND:OK a fox", effort: { level: "off", soft_off: true } }), reasoning_effort: "off", stream: true };
  let n = mock.state.chats.length;
  let r = await readSse(await fetch(H + "/lmstudio/v1/chat/completions", { method: "POST", headers: auth, body: JSON.stringify(oldBody) }));
  let sent = mock.state.chats.slice(n);
  ok(!r.error && r.content.length > 0, "Expand idea (old site sending 'off') succeeds through the proxy: " + (r.error || "ok"));
  ok(sent.length === 1 && sent[0].reasoning_effort === "none", "proxy rewrote 'off' → 'none' before LM Studio saw it: " + JSON.stringify(sent.map((c) => c.reasoning_effort)));

  // New site: comfy-core builds the body with the shared mapper.
  const newBody = K.expandChatBody({ model: "qwen/qwen3-8b", idea: "EXPAND:OK a fox", effort: { level: "off", label: "Off", soft_off: true, reasoning_effort: "off" } });
  ok(newBody.reasoning_effort === "none" && newBody.chat_template_kwargs?.enable_thinking === false, "new Expand idea body sends 'none' and still turns thinking off (enable_thinking false)");
  n = mock.state.chats.length;
  r = await readSse(await fetch(H + "/lmstudio/v1/chat/completions", { method: "POST", headers: auth, body: JSON.stringify(newBody) }));
  sent = mock.state.chats.slice(n);
  ok(!r.error && sent.length === 1 && sent[0].reasoning_effort === "none", "Expand idea (new site) succeeds with 'none'");

  // Expand idea, model that refuses reasoning_effort entirely: proxy retries once without it.
  n = mock.state.chats.length;
  r = await readSse(await fetch(H + "/lmstudio/v1/chat/completions", { method: "POST", headers: auth, body: JSON.stringify({ ...newBody, model: "test/rejects-effort" }) }));
  sent = mock.state.chats.slice(n);
  ok(!r.error && r.content.length > 0 && sent.length === 2 && sent[0].reasoning_effort === "none" && !("reasoning_effort" in sent[1]), "Expand idea: model refusing reasoning_effort → retried once without it and answered");

  // ---- chat path: rig-side run ----
  const uuid = () => crypto.randomUUID();
  async function chatRun(model, effort) {
    const start = mock.state.chats.length;
    const s = await (await fetch(H + "/api/runs", { method: "POST", headers: auth, body: JSON.stringify({ kind: "chat", convId: uuid(), model, effort, messages: [{ role: "user", content: "what is 2+2" }], display: [{ role: "user", content: "what is 2+2" }] }) })).json();
    let run = s.run;
    for (let i = 0; i < 100; i++) { run = (await (await fetch(H + "/api/runs/" + run.id, { headers: auth })).json()).run; if (!["running", "waiting"].includes(run.status)) break; await sleep(100); }
    return { run, sent: mock.state.chats.slice(start) };
  }
  let c = await chatRun("qwen/qwen3-8b", { level: "off", label: "Off", reasoning_effort: "off", soft_off: true });
  ok(c.run.status === "done" && c.sent.length === 1 && c.sent[0].reasoning_effort === "none" && /\/no_think$/.test(c.sent[0].messages.at(-1).content), `chat run with Off: done, LM Studio got 'none' + /no_think (${c.run.status}, ${JSON.stringify(c.sent.map((x) => x.reasoning_effort))})`);
  c = await chatRun("test/rejects-effort", { level: "off", label: "Off", reasoning_effort: "off" });
  ok(c.run.status === "done" && c.sent.length === 2 && !("reasoning_effort" in c.sent[1]), `chat run: model refusing reasoning_effort → retried without it (${c.run.status})`);
} catch (e) { console.error(e); fails++; }
finally { helper.kill(); mock.server.close(); console.log(fails ? `\n${fails} FAILED` : "\nALL PASS"); process.exit(fails ? 1 : 0); }
