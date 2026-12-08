// Fake LM Studio for the AI-image e2e (port 1496): a user turn that starts with "draw" makes the model call generate_image once.
const http = require("http");
const MODELS = [{ key: "openai/gpt-oss-20b", name: "gpt-oss 20B", arch: "gpt-oss", reasoning: { allowed_options: ["low", "medium", "high"], default: "medium" } }, { key: "qwen/qwen3-8b", name: "Qwen3 8B", arch: "qwen3" }];
const stats = { chats: 0, withImageTool: 0, calls: [] };
function sse(res, chunks, delay = 30) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Access-Control-Allow-Origin": "*" });
  let i = 0;
  const t = setInterval(() => {
    if (i < chunks.length) res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: chunks[i++] }] }) + "\n\n");
    else { res.write("data: " + JSON.stringify({ choices: [], usage: { prompt_tokens: 80, completion_tokens: 12, total_tokens: 92 } }) + "\n\ndata: [DONE]\n\n"); res.end(); clearInterval(t); }
  }, delay);
  res.on("close", () => clearInterval(t));
}
http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*"); res.setHeader("Access-Control-Allow-Headers", "*");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    const json = (o) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(o)); };
    if (req.url === "/__stats") return json(stats);
    if (req.url === "/__reset") { stats.chats = 0; stats.withImageTool = 0; stats.calls = []; return res.end("ok"); }
    if (req.url === "/v1/models") return json({ object: "list", data: MODELS.map((m) => ({ id: m.key, object: "model" })) });
    if (req.url === "/api/v1/models") return json({ models: MODELS.map((m) => ({ type: "llm", key: m.key, display_name: m.name, architecture: m.arch, params_string: "8B", size_bytes: 5e9, max_context_length: 32768, loaded_instances: [{ id: m.key, config: { context_length: 8192 } }], capabilities: { trained_for_tool_use: true, ...(m.reasoning ? { reasoning: m.reasoning } : {}) } })) });
    if (req.url === "/v1/chat/completions") {
      const j = JSON.parse(body); stats.chats++;
      const hasTool = (j.tools || []).some((t) => t.function?.name === "generate_image"); if (hasTool) stats.withImageTool++;
      const msgs = j.messages, lastU = [...msgs].reverse().find((m) => m.role === "user" && !/^<tool_result/.test(String(m.content)));
      const txt = String(lastU?.content || "");
      const toolRes = msgs.slice(msgs.lastIndexOf(lastU)).filter((m) => m.role === "tool" || /^<tool_result/.test(String(m.content)));
      if (/^draw/i.test(txt) && !toolRes.length && hasTool) {
        const prompt = txt.replace(/^draw\s*/i, "") || "a fox";
        const args = { prompt: "a detailed picture of " + prompt, aspect: /portrait/.test(txt) ? "portrait" : "square", count: /two/.test(txt) ? 2 : 1 };
        stats.calls.push(args);
        const s = JSON.stringify(args), mid = s.length >> 1;
        return sse(res, [{ content: "Let me make that. " }, { tool_calls: [{ index: 0, id: "call_img", type: "function", function: { name: "generate_image", arguments: "" } }] }, { tool_calls: [{ index: 0, function: { arguments: s.slice(0, mid) } }] }, { tool_calls: [{ index: 0, function: { arguments: s.slice(mid) } }] }]);
      }
      if (toolRes.length) { const t = String(toolRes[0].content); return sse(res, [{ content: /^Error|Error:/.test(t) ? "Sorry, I couldn't make the image: " + t.replace(/^[\s\S]*?Error:\s*/, "").slice(0, 100) : "Here is your image. " + t.slice(0, 50) }]); }
      return sse(res, [{ content: /^draw/i.test(txt) ? "I can describe it but have no image tool." : "Hello! (no image needed)" }]);
    }
    res.writeHead(404); res.end("{}");
  });
}).listen(Number(process.env.PORT) || 1496, () => console.log("fake LM on " + (Number(process.env.PORT) || 1496)));
