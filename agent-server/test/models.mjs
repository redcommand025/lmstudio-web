// Helper integration test: model load/reload jobs and effort on rig-side runs, against a mock LM Studio.
// node agent-server/test/models.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createMock } from "./mock-lmstudio.mjs";
import { cleanLoadConfig, friendlyLoadError, isGuardrailError } from "../modeljobs.js";
import { cleanEffort, applyEffort, stripRejectedEffort } from "../effort.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.join(here, "..", "server.js");
const TOKEN = "models-test-token";
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const mock = createMock({ loadDelayMs: 200 });
mock.server.listen(0); await new Promise((r) => mock.server.once("listening", r));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "models-test-"));
const port = 20000 + Math.floor(Math.random() * 2000);
fs.mkdirSync(path.join(dir, "ws"));
fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ port, host: "127.0.0.1", token: TOKEN, workspaceRoots: [path.join(dir, "ws")], allowedOrigins: [], proxyLmStudio: true, lmstudioUrl: `http://127.0.0.1:${mock.server.address().port}`, lmstudioToken: "", mcpServers: {}, browser: { enabled: false } }));
const helper = spawn(process.execPath, [server, "--config", path.join(dir, "config.json")], { stdio: ["ignore", "pipe", "pipe"] });
helper.stdout.on("data", () => {}); helper.stderr.on("data", () => {});
const api = async (p, opts = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { ...opts, headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" } });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
async function job(body) {
  const s = await api("/api/model-jobs", { method: "POST", body: JSON.stringify(body) });
  if (s.status !== 200) return { start: s };
  let j = s.json.job;
  for (let i = 0; i < 100 && j.phase !== "done" && j.phase !== "error"; i++) { await sleep(100); j = (await api("/api/model-jobs/" + j.id)).json.job; }
  return { start: s, job: j };
}
try {
  let h; for (let i = 0; i < 50; i++) { try { h = await (await fetch(`http://127.0.0.1:${port}/health`)).json(); break; } catch { await sleep(100); } }
  ok(/^(?:[2-9]\.\d+\.\d+|1\.(2\.[4-9]|[3-9]\.\d+))$/.test(h?.version) && h.modelJobs === true && h.effort === true, "health reports 1.2.4 with modelJobs + effort");

  // unit
  const cl = cleanLoadConfig({ context_length: "16384", flash_attention: true, gpu_layers: 20, rope_freq_base: 1e4, eval_batch_size: -5, num_experts: 8, offload_kv_cache_to_gpu: "yes" });
  ok(Object.keys(cl).sort().join() === "context_length,flash_attention,num_experts" && cl.context_length === 16384, "cleanLoadConfig keeps only the five documented settings and drops junk");
  ok(/Not enough memory/.test(friendlyLoadError("CUDA error: out of memory", "X", { context_length: 65536 })) && /65,536/.test(friendlyLoadError("out of memory", "X", { context_length: 65536 })), "OOM error becomes a clear message with a context hint");
  const rail = "Failed to load LLM 'x': Error: Model loading was stopped due to insufficient system resources. Under the current settings, this model requires approximately 22.92 GB of memory, and continuing to load it would likely overload your system and cause it to freeze. If you think this is incorrect, you can adjust the model loading guardrails in settings.";
  ok(isGuardrailError(rail) && /memory guardrail/.test(friendlyLoadError(rail, "X")) && /22\.92 GB/.test(friendlyLoadError(rail, "X")), "guardrail error is detected and explained");
  ok(!isGuardrailError("Failed to load model: out of memory (CUDA error: failed to allocate 41 GiB)"), "real OOM is not treated as a guardrail");
  ok(JSON.stringify(cleanEffort({ level: "max", label: "Max", reasoning_effort: "high", max_tokens: -1, evil: 1 })) === JSON.stringify({ level: "max", label: "Max", reasoning_effort: "high", max_tokens: -1 }), "cleanEffort whitelists fields");
  ok(cleanEffort({ level: "x", reasoning_effort: "extreme" }).reasoning_effort === undefined, "cleanEffort drops an unknown reasoning_effort");
  const b = applyEffort({ messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "a" }, { role: "user", content: "q" }] }, { soft_off: true });
  ok(b.messages[2].content === "q\n/no_think" && b.messages[0].content === "hi", "soft_off appends /no_think to the newest user turn only");
  ok(stripRejectedEffort({ reasoning_effort: "high", max_tokens: 5 }, "Unknown parameter: reasoning_effort")?.max_tokens === 5 && !("reasoning_effort" in stripRejectedEffort({ reasoning_effort: "high" }, "Unknown parameter: reasoning_effort")), "rejected effort keys are stripped");

  // load with options
  let r = await job({ model: "qwen/qwen3-8b", config: { context_length: 16384, flash_attention: false, eval_batch_size: 1024, bogus: 1 } });
  ok(r.job?.phase === "done", "load job completes");
  const sent = mock.state.loads.at(-1);
  ok(sent.context_length === 16384 && sent.flash_attention === false && sent.eval_batch_size === 1024 && !("bogus" in sent) && sent.echo_load_config === true, "LM Studio got only valid options + echo_load_config: " + JSON.stringify(sent));
  ok(r.job?.result?.load_config?.context_length === 16384, "job returns the applied load_config");

  // 1.7.2: long-poll — the page asks once per phase change instead of every second
  {
    const s0 = await api("/api/model-jobs", { method: "POST", body: JSON.stringify({ model: "qwen/qwen3-8b", config: { context_length: 8192 } }) });
    let j = s0.json.job, asks = 0;
    const t0 = Date.now();
    while (j.phase !== "done" && j.phase !== "error" && asks < 30) { asks++; j = (await api(`/api/model-jobs/${j.id}?wait=20000&phase=${encodeURIComponent(j.phase)}`)).json.job; }
    ok(j.phase === "done" && asks <= 6, `long-poll: load followed in ${asks} request(s) over ${Date.now() - t0} ms`);
    const t1 = Date.now(); const same = (await api(`/api/model-jobs/${j.id}?wait=600&phase=done`)).json.job;
    ok(same.phase === "done" && Date.now() - t1 >= 550, "long-poll on an unchanged phase waits, then answers with the job");
  }

  // reload (unload, then load)
  const before = mock.state.unloads.length;
  r = await job({ model: "qwen/qwen3-8b", config: { context_length: 32768 }, previousConfig: { context_length: 16384 }, instanceIds: ["qwen/qwen3-8b"] });
  ok(r.job?.phase === "done" && mock.state.unloads.length === before + 1 && mock.loaded.get("qwen/qwen3-8b").context_length === 32768, "reload unloads then loads with the new settings");

  // errors
  r = await job({ model: "big/huge-70b", config: { context_length: 65536 } });
  ok(r.job?.phase === "error" && /Not enough memory/.test(r.job.error) && /smaller context/.test(r.job.error), "out-of-memory load gives a clear error: " + r.job?.error?.slice(0, 90));
  await job({ model: "big/huge-70b", config: { context_length: 4096 } });
  r = await job({ model: "big/huge-70b", config: { context_length: 65536 }, previousConfig: { context_length: 4096 }, instanceIds: ["big/huge-70b"] });
  ok(r.job?.phase === "error" && r.job.restored === true && mock.loaded.get("big/huge-70b")?.context_length === 4096 && /previous settings were loaded again/.test(r.job.error), "failed reload restores the previous settings");
  r = await job({ model: "nope/none", config: {} });
  ok(r.job?.phase === "error" && /can't find the model/.test(r.job.error), "unknown model error is clear");
  r = await job({ model: "google/gemma-3-12b", config: { context_length: 999999 } });
  ok(r.job?.phase === "error" && /rejected one of the load settings|must be/.test(r.job.error), "LM Studio's own validation error is surfaced");
  r = await job({ model: "mistral/mistral-nemo", config: { context_length: 32768 } });
  ok(r.job?.phase === "error" && isGuardrailError(r.job.error) && /memory guardrail/.test(r.job.error), "guardrail load is refused with the official error");
  await fetch("http://127.0.0.1:" + mock.server.address().port + "/__test/guardrails", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ off: true }) });
  r = await job({ model: "mistral/mistral-nemo", config: { context_length: 32768 } });
  ok(r.job?.phase === "done" && mock.loaded.get("mistral/mistral-nemo")?.context_length === 32768, "load succeeds after guardrails are turned off");
  await fetch("http://127.0.0.1:" + mock.server.address().port + "/__test/guardrails", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ off: false }) });
  r = await api("/api/model-jobs", { method: "POST", body: JSON.stringify({}) });
  ok(r.status === 400, "job without a model is a 400");
  r = await api("/api/model-jobs/00000000-0000-0000-0000-000000000000");
  ok(r.status === 404, "unknown job is a 404");

  // effort on rig-side runs
  const uuid = () => crypto.randomUUID();
  async function chatWith(model, effort, text = "hello") {
    const n = mock.state.chats.length;
    const s = await api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "chat", convId: uuid(), model, effort, messages: [{ role: "user", content: text }], display: [{ role: "user", content: text }] }) });
    for (let i = 0; i < 60 && mock.state.chats.length === n; i++) await sleep(50);
    let run = s.json.run;
    for (let i = 0; i < 80; i++) { const g = await api("/api/runs/" + run.id); run = g.json.run; if (!["running", "waiting"].includes(run.status)) break; await sleep(100); }
    return { body: mock.state.chats[n], run, start: s };
  }
  let c = await chatWith("openai/gpt-oss-20b", { level: "high", label: "High", reasoning_effort: "high" });
  ok(c.body?.reasoning_effort === "high" && c.body.max_tokens === undefined, "gpt-oss High → reasoning_effort=high");
  c = await chatWith("openai/gpt-oss-20b", { level: "max", label: "Max", reasoning_effort: "high", max_tokens: -1 });
  ok(c.body?.reasoning_effort === "high" && c.body.max_tokens === -1, "gpt-oss Max → high + max_tokens -1");
  c = await chatWith("qwen/qwen3-8b", { level: "off", label: "Off", reasoning_effort: "off", soft_off: true }, "what is 2+2");
  ok(c.body?.reasoning_effort === "none" && /\/no_think$/.test(c.body.messages.at(-1).content), "Qwen3 Off → reasoning_effort none (label Off) + /no_think");
  c = await chatWith("qwen/qwen3-8b", { level: "low", label: "Low", max_tokens: 2048 });
  ok(c.body?.max_tokens === 2048 && !("reasoning_effort" in c.body), "hybrid Low → thinking budget only");
  c = await chatWith("google/gemma-3-12b", null);
  ok(!("reasoning_effort" in c.body) && !("max_tokens" in c.body), "no effort → request is unchanged");
  c = await chatWith("test/rejects-effort", { level: "off", label: "Off", reasoning_effort: "off" });
  ok(c.run.status === "done" && mock.state.chats.at(-1) && !("reasoning_effort" in mock.state.chats.at(-1)), "a model that rejects the effort parameter still answers (retried without it): " + c.run.status);
  const st = await api("/api/runs", { method: "POST", body: JSON.stringify({ kind: "chat", convId: uuid(), model: "openai/gpt-oss-20b", effort: { level: "high", label: "High", reasoning_effort: "high" }, messages: [{ role: "user", content: "slow" }], display: [] }) });
  let g; for (let i = 0; i < 30; i++) { await sleep(40); g = await api("/api/runs/" + st.json.run.id); if (/Thinking \(High\)/.test(g.json.run.progress?.text || "")) break; }
  ok(/Thinking \(High\)/.test(g.json.run.progress?.text || ""), "the Thinking stage text shows the effort: " + g.json.run.progress?.text);
} catch (e) { console.error(e); fails++; }
finally { helper.kill(); mock.server.close(); console.log(fails ? `\n${fails} FAILED` : "\nALL PASS"); process.exit(fails ? 1 : 0); }
