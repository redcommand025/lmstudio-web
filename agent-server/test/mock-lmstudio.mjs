// Mock LM Studio (REST API v1 + OpenAI-compatible chat) for load-options and effort tests.
// node mock-lmstudio.mjs [port]   — or import { createMock }.
import http from "node:http";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const MODELS = [
  { key: "openai/gpt-oss-20b", name: "gpt-oss 20B", arch: "gpt-oss", params: "20B", size: 12e9, ctx: 131072, reasoning: { allowed_options: ["low", "medium", "high"], default: "medium" } },
  { key: "qwen/qwen3-8b", name: "Qwen3 8B", arch: "qwen3", params: "8B", size: 5e9, ctx: 40960, reasoning: { allowed_options: ["off", "on"], default: "on" } },
  { key: "deepseek/deepseek-r1-distill-qwen-7b", name: "DeepSeek R1 Distill Qwen 7B", arch: "qwen2", params: "7B", size: 4.5e9, ctx: 131072, reasoning: { allowed_options: ["on"], default: "on" } },
  { key: "google/gemma-3-12b", name: "Gemma 3 12B", arch: "gemma3", params: "12B", size: 8e9, ctx: 131072 },
  { key: "qwen/qwen3-30b-a3b", name: "Qwen3 30B A3B (no reasoning info)", arch: "qwen3moe", params: "30B-A3B", size: 18e9, ctx: 40960 },
  { key: "test/rejects-effort", name: "Rejects Effort (test)", arch: "llama", params: "7B", size: 4e9, ctx: 8192, reasoning: { allowed_options: ["off", "on"], default: "on" } },
  { key: "big/huge-70b", name: "Huge 70B (OOM test)", arch: "llama", params: "70B", size: 40e9, ctx: 131072 },
  { key: "mistral/mistral-nemo", name: "Mistral Nemo (guardrail test)", arch: "mistral", params: "12B", size: 7e9, ctx: 131072, guardrailAbove: 8192 },
];


const PEG_ERR = { code: 500, message: "The model produced output that does not match the expected peg-native format", type: "server_error" };
const EXPAND_OK = "a red fox standing in fresh snow at dusk, cinematic rim light, shallow depth of field, 35mm, highly detailed";
function fixtureChunks(kind, last = "") {
  const idea = String(last).replace(/^EXPAND:\w+\s*/i, "").replace(/\n\/no_think\s*$/, "").trim() || "a fox";
  switch (String(kind || "").toLowerCase()) {
    case "reason-only":
    case "reasononly":
      return { chunks: [{ reasoning_content: "I will turn this into a long image prompt, adding lighting, lens and style. " }, { reasoning_content: "Still thinking, no visible content." }], finish: "length" };
    case "think":
    case "think-tags":
      return { chunks: [{ content: "<think>plan the shot, pick a lens, describe the light</think>\n" + EXPAND_OK }] };
    case "unclosed":
      return { chunks: [{ content: "<think>I am composing a detailed prompt about " + idea + " and I never close the tag" }], finish: "length" };
    case "quoted":
      return { chunks: [{ content: '"' + EXPAND_OK + '"' }] };
    case "preamble":
      return { chunks: [{ content: "Here is your prompt:\n\n" + EXPAND_OK }] };
    case "harmony":
      return { chunks: [{ content: "<|channel|>analysis<|message|>think about composition<|channel|>final<|message|>" + EXPAND_OK + "<|end|>" }] };
    case "neg":
      return { chunks: [{ content: EXPAND_OK + "\nNegative prompt: blurry, extra limbs, watermark, text" }] };
    case "peg":
      return { error: PEG_ERR, status: 500, mode: "http" };
    case "ok":
      return { chunks: [{ content: EXPAND_OK }] };
    default:
      return null;
  }
}
function pickScripted(state, last) {
  const queued = state.script.shift();
  if (queued) {
    if (typeof queued === "string") return fixtureChunks(queued, last);
    if (queued.kind) return { ...fixtureChunks(queued.kind, last), ...queued };
    if (queued.error || queued.chunks) return queued;
  }
  const m = String(last || "").match(/^EXPAND:([A-Z0-9-]+)\b/i);
  if (m) return fixtureChunks(m[1], last);
  return null;
}

export function createMock({ loadDelayMs = 150, dir = "/tmp", unloadDelayMs = 0 } = {}) {
  const loaded = new Map(); // instance id -> config
  const state = { requests: [], chats: [], loads: [], unloads: [], guardrailsOff: false, peg: { fails: 0, mode: "stream", when: "any" }, summaries: [], long: null, failSummary: false, script: [], jitMs: 0 };
  const LOAD_KEYS = new Set(["model", "context_length", "eval_batch_size", "flash_attention", "num_experts", "offload_kv_cache_to_gpu", "echo_load_config"]);
  const server = http.createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*"); res.setHeader("Access-Control-Allow-Headers", "*");
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
    let body = ""; req.on("data", (d) => (body += d)); req.on("end", async () => {
      let j = {}; try { j = body ? JSON.parse(body) : {}; } catch {}
      state.requests.push({ url: req.url, body: j });
      const json = (code, o) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
      if (req.url === "/api/v1/models" && req.method === "GET") {
        return json(200, { models: MODELS.map((m) => ({
          type: "llm", publisher: m.key.split("/")[0], key: m.key, display_name: m.name, architecture: m.arch,
          quantization: { name: "Q4_K_M", bits_per_weight: 4 }, size_bytes: m.size, params_string: m.params,
          loaded_instances: loaded.has(m.key) ? [{ id: m.key, config: loaded.get(m.key) }] : [],
          max_context_length: m.ctx, format: "gguf",
          capabilities: { vision: false, trained_for_tool_use: true, ...(m.reasoning ? { reasoning: m.reasoning } : {}) },
        })).concat([{ type: "embedding", key: "text-embedding-nomic", display_name: "Nomic Embed", loaded_instances: [], max_context_length: 2048 }]) });
      }
      if (req.url === "/api/v1/models/load") {
        const m = MODELS.find((x) => x.key === j.model);
        state.loads.push(j);
        if (!m) return json(404, { error: { message: `Model not found: ${j.model}` } });
        const bad = Object.keys(j).find((k) => !LOAD_KEYS.has(k));
        if (bad) return json(400, { error: { message: `Unrecognized key: ${bad}` } });
        if (j.context_length > m.ctx) return json(400, { error: { message: `context_length must be <= ${m.ctx}` } });
        await new Promise((r) => setTimeout(r, loadDelayMs));
        if (m.key === "big/huge-70b" && (j.context_length || 4096) > 8192) return json(500, { error: { message: "Failed to load model: out of memory (CUDA error: failed to allocate 41 GiB)" } });
        if (m.guardrailAbove && !state.guardrailsOff && (j.context_length || 4096) > m.guardrailAbove) {
          return json(500, { error: { type: "model_load_failed", message: "Failed to load LLM '" + m.key + "': Error: Model loading was stopped due to insufficient system resources. Under the current settings, this model requires approximately 22.92 GB of memory, and continuing to load it would likely overload your system and cause it to freeze. If you think this is incorrect, you can adjust the model loading guardrails in settings." } });
        }
        const cfg = { context_length: j.context_length || 4096, eval_batch_size: j.eval_batch_size || 512, parallel: 4, flash_attention: j.flash_attention ?? true, offload_kv_cache_to_gpu: j.offload_kv_cache_to_gpu ?? true };
        if (/A\d+B|gpt-oss/i.test(m.params + m.arch + m.key)) cfg.num_experts = j.num_experts || 4;
        loaded.set(m.key, cfg);
        return json(200, { type: "llm", instance_id: m.key, load_time_seconds: loadDelayMs / 1000, status: "loaded", ...(j.echo_load_config ? { load_config: cfg } : {}) });
      }
      if (req.url === "/api/v1/models/unload") {
        state.unloads.push(j.instance_id);
        if (unloadDelayMs) await new Promise((r) => setTimeout(r, unloadDelayMs));
        if (!loaded.has(j.instance_id)) return json(404, { error: { message: "Model instance not found" } });
        loaded.delete(j.instance_id); return json(200, { instance_id: j.instance_id });
      }
      if (req.url === "/v1/chat/completions") {
        state.chats.push(j);
        try { fs.writeFileSync(dir + "/lms-mock-last.json", JSON.stringify(j, null, 2)); } catch {}
        if (j.model === "test/rejects-effort" && "reasoning_effort" in j) return json(400, { error: { message: "Unknown parameter: reasoning_effort" } });
        // Newer LM Studio builds (the user's error): only these reasoning_effort values are accepted; "off" is refused.
        if ("reasoning_effort" in j && !["none", "minimal", "low", "medium", "high", "xhigh"].includes(j.reasoning_effort)) return json(400, { error: { message: `Invalid 'reasoning_effort' value: '${j.reasoning_effort}'. Supported values: none, minimal, low, medium, high, xhigh.` } });
        if (j.chat_template_kwargs && state.rejectKwargs) return json(400, { error: { message: "Unknown parameter: chat_template_kwargs" } });
        const last = [...j.messages].reverse().find((m) => m.role === "user")?.content || "";
        if (state.jitMs && !loaded.has(j.model)) await new Promise((r) => setTimeout(r, state.jitMs));
        const send = (chunks, tail = true) => {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          let i = 0;
          const t = setInterval(() => {
            if (i < chunks.length) res.write("data: " + JSON.stringify(chunks[i].error ? chunks[i++] : { choices: [{ index: 0, delta: chunks[i++] }] }) + "\n\n");
            else { if (tail) { res.write("data: " + JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } }) + "\n\n"); res.write("data: [DONE]\n\n"); } res.end(); clearInterval(t); }
          }, 40);
          res.on("close", () => clearInterval(t));
        };
        // Test hook: LM Studio's "peg-native format" error, as an HTTP 500 or in-band in the stream.
        const PEG = { code: 500, message: "The model produced output that does not match the expected peg-native format", type: "server_error" };
        if (state.peg.fails > 0 && (state.peg.when === "any" || j.tools)) {
          state.peg.fails--;
          if (state.peg.mode === "http") return json(500, { error: PEG });
          return send([{ content: "garbled partial " }, { error: PEG }], false);
        }
        // Long-chat hooks (compaction test): summarizer requests, a long multi-step agent task, and "remember".
        const sys0 = String(j.messages[0]?.content || "");
        if (sys0.includes("CONVERSATION SUMMARIZER")) {
          const u = String(j.messages[1]?.content || "");
          state.summaries.push(j);
          const pos = [...u.matchAll(/· message (\d+)\]/g)].map((m) => +m[1]);
          const text = `## Goals\n- Finish the user's long task\n## Key facts\n- Summary pass ${state.summaries.length}${/PREVIOUS SUMMARY/.test(u) ? " (incremental)" : ""}; covered messages ${Math.min(...pos)}-${Math.max(...pos)}\n- alpha-marker is the codeword\n## Open items\n- keep going\n## Durable facts\n- The user's name is Danny`;
          if (state.failSummary) return json(500, { error: { message: "summary failed (test)" } });
          return json(200, { choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 500, completion_tokens: 80, total_tokens: 580 } });
        }
        if (state.long && (j.tools || /<tool_call>/.test(sys0))) {
          const k = ++state.long.calls;
          const call = (name, args) => send([{ content: `Step ${k}. ` }, { tool_calls: [{ index: 0, id: "lc" + k, type: "function", function: { name, arguments: JSON.stringify(args) } }] }]);
          if (k <= state.long.steps) return call("run_command", { command: `node -e "console.log('step${k} '+'y'.repeat(3000))"` });
          if (k === state.long.steps + 1) return call("search_history", { query: "alpha-marker" });
          if (k === state.long.steps + 2) return call("remember", { fact: "The user likes long tasks" });
          return send([{ content: "Long task finished." }]);
        }
        if (/remember/i.test(String(last)) || /<tool_result name="remember"/.test(String(last))) {
          const after = j.messages.some((m) => m.role === "tool") || /<tool_result/.test(String(last));
          if (after) return send([{ content: "Got it, I'll remember that." }]);
          if (j.tools?.some((t) => t.function?.name === "remember")) return send([{ tool_calls: [{ index: 0, id: "rm1", type: "function", function: { name: "remember", arguments: JSON.stringify({ fact: "The user likes tea" }) } }] }]);
          if (/<tool_call>/.test(sys0)) return send([{ content: "Saving.\n<tool_call>\n" + JSON.stringify({ name: "remember", arguments: { fact: "The user likes tea" } }) + "\n</tool_call>" }]);
        }
        // Agent test hook: a message starting with "TOOLRUN" makes the model call run_command once, then finish.
        if (/^TOOLRUN/.test(String(j.messages.find((m) => m.role === "user")?.content || ""))) {
          const sys = String(j.messages[0]?.content || "");
          if (j.tools) {
            if (j.messages.some((m) => m.role === "tool")) return send([{ content: "Agent finished (native)." }]);
            return send([{ content: "Running. " }, { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: "echo hi" }) } }] }]);
          }
          if (/<tool_call>/.test(sys)) {
            if (/<tool_result/.test(last)) return send([{ content: "Agent finished (text)." }]);
            return send([{ content: "Running.\n<tool_call>\n" + JSON.stringify({ name: "run_command", arguments: { command: "echo hi" } }) + "\n</tool_call>" }]);
          }
        }
        const tag = `EFFORT[re=${j.reasoning_effort ?? "-"} mt=${j.max_tokens ?? "-"} nt=${/\/no_think\s*$/.test(String(last))}]`;
        const slow = /slow/.test(last);
        const scripted = pickScripted(state, last);
        const finish = (chunks, extra = {}) => {
          if (j.stream === false) {
            const msg = { role: "assistant", content: "", reasoning_content: "" };
            for (const c of chunks) {
              if (c.content) msg.content += c.content;
              if (c.reasoning_content) msg.reasoning_content += c.reasoning_content;
              if (c.reasoning) msg.reasoning_content += c.reasoning;
            }
            return json(200, { choices: [{ index: 0, message: msg, finish_reason: extra.finish || "stop" }], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } });
          }
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          let i = 0;
          const t = setInterval(() => {
            if (i < chunks.length) res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: chunks[i++] }] }) + "\n\n");
            else { res.write("data: " + JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } }) + "\n\n"); res.write("data: [DONE]\n\n"); res.end(); clearInterval(t); }
          }, extra.ms ?? (slow ? 250 : 30));
          res.on("close", () => clearInterval(t));
        };
        if (scripted) {
          if (scripted.error) return scripted.mode === "http" || j.stream === false ? json(scripted.status || 500, { error: scripted.error }) : send([{ content: "garbled " }, { error: scripted.error }], false);
          return finish(scripted.chunks, scripted);
        }
        const chunks = [{ reasoning_content: "Thinking it through. " }, ...Array.from({ length: slow ? 14 : 2 }, (_, i) => ({ content: `w${i} ` })), { content: tag }];
        return finish(chunks);
      }
      if (req.url === "/__test/peg" && req.method === "POST") {
        state.peg = { fails: Number(j.fails) || 0, mode: j.mode === "http" ? "http" : "stream", when: j.when === "tools" ? "tools" : "any" };
        return json(200, { ok: true, peg: state.peg });
      }
      if (req.url === "/__test/long" && req.method === "POST") { state.long = j.steps ? { steps: Number(j.steps), calls: 0 } : null; state.failSummary = !!j.failSummary; return json(200, { ok: true }); }
      if (req.url === "/__test/stats" && req.method === "GET") return json(200, { chats: state.chats.length, summaries: state.summaries.length, long: state.long, prompts: state.chats.map((c) => ({ chars: JSON.stringify(c.messages).length, tools: !!c.tools, stream: c.stream !== false, sys: String(c.messages[0]?.content || "").slice(0, 4000), n: c.messages.length, first: c.messages[1]?.role, model: c.model, reasoning_effort: c.reasoning_effort, max_tokens: c.max_tokens, kwargs: c.chat_template_kwargs || null, last: String((c.messages || []).slice().reverse().find((m) => m.role === "user")?.content || "").slice(0, 400) })) });
      if (req.url === "/__test/script" && req.method === "POST") { state.script = Array.isArray(j.responses) ? j.responses.slice() : (j.next ? [j.next] : []); state.rejectKwargs = !!j.rejectKwargs; return json(200, { ok: true, n: state.script.length }); }
      if (req.url === "/__test/jit" && req.method === "POST") { state.jitMs = Number(j.ms) || 0; return json(200, { ok: true, jitMs: state.jitMs }); }
      if (req.url === "/__test/guardrails" && req.method === "POST") {
        state.guardrailsOff = !!j.off;
        return json(200, { ok: true, guardrailsOff: state.guardrailsOff });
      }
      res.writeHead(404); res.end("{}");
    });
  });
  return { server, state, loaded, MODELS };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] || 1234);
  const m = createMock({ loadDelayMs: Number(process.env.MOCK_LOAD_MS || 600), unloadDelayMs: Number(process.env.MOCK_UNLOAD_MS || 0) });
  m.loaded.set("qwen/qwen3-8b", { context_length: 8192, eval_batch_size: 512, parallel: 4, flash_attention: true, offload_kv_cache_to_gpu: true });
  m.server.listen(port, () => console.log("mock LM Studio on", port));
}
