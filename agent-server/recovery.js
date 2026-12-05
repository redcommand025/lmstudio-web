// Recovery for LM Studio's "The model produced output that does not match the expected peg-native format" (HTTP 500
// or an in-band SSE error). It comes from LM Studio's llama.cpp output parser when a model's output breaks its
// native chat / tool-call format, mostly gpt-oss (Harmony). Retrying often works; failing that the agent can switch
// to text-tag tool calls. Mirrored in the site (models.js: LMWRecover) for in-tab runs.
export const PEG_RE = /peg-native|does not match the expected|expected peg/i;
export const isPegError = (x) => PEG_RE.test(typeof x === "string" ? x : String(x?.message ?? "") + " " + String(x?.raw ?? ""));

export const PEG_CHAT_MSG = "LM Studio couldn't read this model's output, a known gpt-oss issue. Try Retry, or update LM Studio.";
export const PEG_AGENT_MSG = "LM Studio couldn't read this model's output, a known gpt-oss issue. Try Retry, switch tool calling to Text in Agent settings, or update LM Studio.";

// Slightly lower temperature on each retry (never below 0.1).
export function retryTemp(t, attempt) {
  const base = Number.isFinite(Number(t)) ? Number(t) : 0.7;
  if (attempt <= 0) return base;
  const v = attempt === 1 ? base - 0.25 : Math.min(base - 0.25, 0.2);
  return Math.max(0.1, Math.round(v * 100) / 100);
}

export const isGptOss = (model) => /gpt-oss/i.test(String(model || ""));
export const PLACEHOLDER_REASONING = "I'll call a tool to continue.";
export const thinkOf = (content) => { const m = String(content || "").match(/<think>([\s\S]*?)(?:<\/think>|$)/); return m ? m[1].trim() : ""; };

// gpt-oss (Harmony) wants the analysis channel on tool-call turns. LM Studio doesn't feed request-side reasoning
// back into the template by itself, so send what we have in the fields it might read (or a short placeholder).
export function withReplayReasoning(msg, content) {
  const r = thinkOf(content) || PLACEHOLDER_REASONING;
  return { ...msg, reasoning_content: r, reasoning: r };
}
// If LM Studio rejects those fields, send the same request without them. null = nothing to strip.
export function stripReplayReasoning(body) {
  if (!Array.isArray(body?.messages) || !body.messages.some((m) => m.role === "assistant" && ("reasoning_content" in m || "reasoning" in m))) return null;
  return { ...body, messages: body.messages.map((m) => { if (m.role !== "assistant" || !("reasoning_content" in m || "reasoning" in m)) return m; const { reasoning_content, reasoning, ...rest } = m; return rest; }) };
}
