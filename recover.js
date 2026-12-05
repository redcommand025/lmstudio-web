/* LMStudio-Web: recovery from LM Studio's "The model produced output that does not match the expected peg-native
 * format" (HTTP 500 or an in-band stream error). It is raised by LM Studio's llama.cpp output parser when a model's
 * output breaks its native chat / tool-call format, mostly gpt-oss (Harmony). Pure helpers, also mirrored in the
 * helper (agent-server/recovery.js) for rig-side runs. Used by the in-tab chat (app.js) and agent (agent.js) paths. */
(function () {
  "use strict";
  const PEG_RE = /peg-native|does not match the expected|expected peg/i;
  const isPeg = (x) => PEG_RE.test(typeof x === "string" ? x : String(x?.message ?? "") + " " + String(x?.raw ?? ""));
  const retryTemp = (t, attempt) => {
    const base = Number.isFinite(Number(t)) ? Number(t) : 0.7;
    if (attempt <= 0) return base;
    const v = attempt === 1 ? base - 0.25 : Math.min(base - 0.25, 0.2);
    return Math.max(0.1, Math.round(v * 100) / 100);
  };
  const isGptOss = (model) => /gpt-oss/i.test(String(model || ""));
  const PLACEHOLDER = "I'll call a tool to continue.";
  const thinkOf = (content) => { const m = String(content || "").match(/<think>([\s\S]*?)(?:<\/think>|$)/); return m ? m[1].trim() : ""; };
  // gpt-oss (Harmony) wants the analysis channel on tool-call turns; LM Studio doesn't feed request-side reasoning back
  // into the template itself, so send what we have in the fields it might read (or a short placeholder).
  const withReplayReasoning = (msg, content) => { const r = thinkOf(content) || PLACEHOLDER; return { ...msg, reasoning_content: r, reasoning: r }; };
  const stripReplayReasoning = (body) => {
    if (!Array.isArray(body?.messages) || !body.messages.some((m) => m.role === "assistant" && ("reasoning_content" in m || "reasoning" in m))) return null;
    return { ...body, messages: body.messages.map((m) => { if (m.role !== "assistant" || !("reasoning_content" in m || "reasoning" in m)) return m; const { reasoning_content, reasoning, ...rest } = m; return rest; }) };
  };
  window.LMWRecover = {
    isPeg, retryTemp, isGptOss, thinkOf, withReplayReasoning, stripReplayReasoning,
    CHAT_MSG: "LM Studio couldn't read this model's output, a known gpt-oss issue. Try Retry, or update LM Studio.",
    AGENT_MSG: "LM Studio couldn't read this model's output, a known gpt-oss issue. Try Retry, switch tool calling to Text in Agent settings, or update LM Studio.",
    NOTE: "LM Studio couldn't read the model's output. Retrying…",
    TEXT_NOTE: "LM Studio couldn't read the model's tool-call format. Switching this run to text-mode tool calling…",
    // Turn a failed fetch / stream error into an Error flagged as peg (raw kept for the console, never shown).
    pegError(raw) { console.warn("[LMStudio-Web] LM Studio output-format error:", String(raw).slice(0, 400)); return Object.assign(new Error(String(raw).slice(0, 300)), { peg: true, raw: String(raw) }); },
  };
})();
