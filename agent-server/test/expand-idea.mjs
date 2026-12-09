// Expand-idea fixtures against the mock LM Studio (reasoning-only, think tags, Harmony, peg, quoted, preamble).
// node agent-server/test/expand-idea.mjs
import { createMock } from "./mock-lmstudio.mjs";
import * as K from "../../comfy-core.js";

let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };

const mock = createMock({ loadDelayMs: 20, dir: "/tmp" });
mock.loaded.set("qwen/qwen3-8b", { context_length: 8192 });
mock.loaded.set("openai/gpt-oss-20b", { context_length: 8192, num_experts: 4 });
await new Promise((r) => mock.server.listen(0, "127.0.0.1", r));
const port = mock.server.address().port;
const base = `http://127.0.0.1:${port}`;

async function chat(body, { script } = {}) {
  if (script) await fetch(base + "/__test/script", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ responses: script }) });
  const res = await fetch(base + "/v1/chat/completions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return res;
}

async function collect(res) {
  const ctype = res.headers.get("content-type") || "";
  if (!/event-stream/.test(ctype)) {
    const j = await res.json();
    if (!res.ok) return { error: j.error?.message || JSON.stringify(j), status: res.status, text: "" };
    return { text: K.finalizeExpand(j.choices?.[0]?.message || {}), finish: j.choices?.[0]?.finish_reason, status: res.status };
  }
  const raw = await res.text();
  let content = "", reasoning = "", finish = "", error = "";
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("data:")) continue;
    const data = t.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    let j; try { j = JSON.parse(data); } catch { continue; }
    if (j.error) { error = j.error.message || JSON.stringify(j.error); continue; }
    if (j.choices?.[0]?.finish_reason) finish = j.choices[0].finish_reason;
    const d = j.choices?.[0]?.delta || {};
    if (d.content) content += d.content;
    if (d.reasoning_content || d.reasoning) reasoning += d.reasoning_content || d.reasoning;
  }
  return { text: K.finalizeExpand({ content, reasoning_content: reasoning }), finish, error, status: res.status };
}

const FOX = "a red fox standing in fresh snow at dusk, cinematic rim light, shallow depth of field, 35mm, highly detailed";

for (const stream of [true, false]) {
  const label = stream ? "stream" : "json";
  for (const [kind, expect] of [
    ["think", FOX],
    ["quoted", FOX],
    ["preamble", FOX],
    ["harmony", FOX],
    ["ok", FOX],
  ]) {
    const body = K.expandChatBody({ model: "qwen/qwen3-8b", idea: "a fox", effort: { soft_off: true, reasoning_effort: "off" } });
    body.stream = stream;
    const r = await collect(await chat(body, { script: [kind] }));
    ok(r.text === expect && !r.error, `${label} ${kind} → cleaned prompt`);
  }
  const empty = await collect(await chat({ ...K.expandChatBody({ model: "qwen/qwen3-8b", idea: "a fox" }), stream }, { script: ["reason-only"] }));
  ok(!empty.text && !empty.error, `${label} reasoning-only yields no prompt text`);
  const unclosed = await collect(await chat({ ...K.expandChatBody({ model: "qwen/qwen3-8b", idea: "a fox" }), stream }, { script: ["unclosed"] }));
  ok(!unclosed.text, `${label} unclosed <think> is not used as the prompt`);
}

// Peg then a good reply (what Retry does).
{
  const body = { ...K.expandChatBody({ model: "openai/gpt-oss-20b", idea: "a fox", effort: { reasoning_effort: "low" } }), stream: false };
  await fetch(base + "/__test/script", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ responses: ["peg", "ok"] }) });
  const a = await collect(await chat(body));
  ok(a.status === 500 && /peg-native/.test(a.error || ""), "first attempt: peg-native 500");
  const b = await collect(await chat(body));
  ok(b.text === FOX, "retry after peg returns the prompt");
}

// Request body: off effort for Qwen, generous max_tokens, /no_think.
{
  const body = K.expandChatBody({ model: "qwen/qwen3-8b", idea: "EXPAND:OK a fox", effort: { soft_off: true, reasoning_effort: "off" } });
  body.stream = false;
  await chat(body);
  const last = mock.state.chats.at(-1);
  ok(last.reasoning_effort === "none" && last.max_tokens >= 4096 && last.chat_template_kwargs?.enable_thinking === false && /\/no_think\s*$/.test(last.messages[1].content), "request sends reasoning_effort none (thinking off), /no_think, enable_thinking false, 4096+ tokens");
}

await new Promise((r) => mock.server.close(r));
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
