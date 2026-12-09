// Fake LM Studio for the progress-bar tests (port 1296).
const http = require("http");
let n = 0, an = 0, cold = true;
const MODELS = [
  { key: "openai/gpt-oss-20b", name: "gpt-oss 20B", arch: "gpt-oss", reasoning: { allowed_options: ["low", "medium", "high"], default: "medium" } },
  { key: "qwen/qwen3-8b", name: "Qwen3 8B", arch: "qwen3", reasoning: { allowed_options: ["off", "on"], default: "on" } },
  { key: "google/gemma-3-12b", name: "Gemma 3 12B", arch: "gemma3" },
];
function sse(res, chunks, usage, delay = 25, first = 0) {
  setTimeout(() => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Access-Control-Allow-Origin": "*" });
    let i = 0;
    const t = setInterval(() => {
      if (i < chunks.length) res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: chunks[i++] }] }) + "\n\n");
      else { if (usage) res.write("data: " + JSON.stringify({ choices: [], usage }) + "\n\n"); res.write("data: [DONE]\n\n"); res.end(); clearInterval(t); }
    }, delay);
    res.on("close", () => clearInterval(t));
  }, first);
}
const toolChunks = (id, name, args) => { const s = JSON.stringify(args), mid = s.length >> 1; return [{ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: "" } }] }, { tool_calls: [{ index: 0, function: { arguments: s.slice(0, mid) } }] }, { tool_calls: [{ index: 0, function: { arguments: s.slice(mid) } }] }]; };
http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*"); res.setHeader("Access-Control-Allow-Headers", "*");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    if (req.url.startsWith("/__peg/")) { global.peg = Number(req.url.split("/")[2]) || 0; return res.end("ok"); }
    if (req.url === "/__reset") { n = 0; an = 0; cold = true; global.boomed = false; return res.end("ok"); }
    if (req.url === "/v1/models") { res.setHeader("Content-Type", "application/json"); return res.end(JSON.stringify({ object: "list", data: MODELS.map((m) => ({ id: m.key, object: "model" })) })); }
    if (req.url === "/api/v1/models") { res.setHeader("Content-Type", "application/json"); return res.end(JSON.stringify({ models: MODELS.map((m) => ({ type: "llm", key: m.key, display_name: m.name, architecture: m.arch, params_string: "8B", size_bytes: 5e9, max_context_length: 32768, loaded_instances: m.key === "google/gemma-3-12b" && cold ? [] : [{ id: m.key, config: { context_length: 8192 } }], capabilities: { trained_for_tool_use: true, ...(m.reasoning ? { reasoning: m.reasoning } : {}) } })) })); }
    if (req.url === "/v1/chat/completions") {
      const j = JSON.parse(body);
      if (global.peg > 0) { global.peg--; res.writeHead(500, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: { code: 500, message: "The model produced output that does not match the expected peg-native format", type: "server_error" } })); }
      const lastU = [...j.messages].reverse().find((m) => m.role === "user");
      const txt = String(lastU?.content || "");
      const isAgent = (j.tools || []).some((t) => t.function?.name === "write_file") || /autonomous software engineer/.test(j.messages[0]?.content || "");
      const first = 1300; // "Processing prompt" is visible for a moment
      if (!isAgent) {
        if (/boom/i.test(txt) && !global.boomed) { global.boomed = true; res.writeHead(500, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: { message: "Fake model exploded (test)" } })); }
        const wasCold = j.model === "google/gemma-3-12b" && cold; if (wasCold) cold = false;
        const slow = /slow/.test(txt);
        n++;
        const think = Array.from({ length: slow ? 12 : 8 }, (_, i) => ({ reasoning_content: `SECRETREASON-${i} ` }));
        if (/showcase/.test(txt)) { const md = "Here's a quick **overview** with a list, a table and some code.\n\n1. Load the model\n2. Pick a *sampler*\n3. Generate\n\n| Setting | Value |\n|---|---|\n| Steps | 28 |\n| CFG | 6.5 |\n\n```js\nconst greet = (name) => `Hello, ${name}!`;\nconsole.log(greet(\"rig\"));\n```\n\n> Tip: inline `code` stays readable too."; return sse(res, [...think, ...md.match(/[\s\S]{1,24}/g).map((c) => ({ content: c }))], { prompt_tokens: 120, completion_tokens: 90, total_tokens: 210 }, 30, first); }
        const out = slow ? Array.from({ length: /slower/.test(txt) ? 170 : 70 }, (_, i) => ({ content: `w${i} ` })) : [{ content: `Reply #${n} to: ${txt.slice(0, 40)}\n\n` }, ...Array.from({ length: 14 }, (_, i) => ({ content: `word${i} ` })), { content: "Done." }];
        return sse(res, [...think, ...out], { prompt_tokens: 100 + n, completion_tokens: 60 + n, total_tokens: 160 + 2 * n }, slow ? 130 : 110, wasCold ? 2500 : first);
      }
      const toolSeen = j.messages.slice(j.messages.lastIndexOf(lastU)).some((m) => m.role === "tool" || String(m.content).startsWith("<tool_result"));
      an++;
      const usage = { prompt_tokens: 900, completion_tokens: 30 + an, total_tokens: 930 + an };
      const think = Array.from({ length: 5 }, (_, i) => ({ reasoning_content: `SECRETREASON-${i} ` }));
      // "tools=N" in the task: N tool calls, one per step (server-loops e2e counts the round trips).
      const wantN = Number((txt.match(/tools=(\d+)/) || [])[1] || 0);
      const nTools = j.messages.slice(j.messages.lastIndexOf(lastU)).filter((m) => m.role === "tool" || String(m.content).startsWith("<tool_result")).length;
      if (wantN && nTools < wantN) return sse(res, [...think, { content: `Step ${nTools + 1}: running a command.` }, ...toolChunks("call_" + an + "_" + nTools, "run_command", { command: "echo step-" + (nTools + 1) })], usage, 120, first);
      if (!toolSeen) return sse(res, [...think, { content: `Run ${an}: I'll run a command, then write a file.` }, ...toolChunks("call_" + an, /second/.test(txt) ? "write_file" : "run_command", /second/.test(txt) ? { path: `note-${an}.txt`, content: "x\n" } : { command: "echo bar-test-" + an })], usage, 120, first);
      return sse(res, [...think, { content: `All done (run ${an}). The command printed bar-test.` }], usage, 100, 600);
    }
    res.writeHead(404); res.end("{}");
  });
}).listen(Number(process.env.PORT)||1296, () => console.log("fake lm on 1296"));
