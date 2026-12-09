// Reasoning-effort plumbing for rig-side runs. The site works out what each level means for the model
// (see models.js); the helper only validates that request and applies it to the LM Studio request body.
//
// Shared by the helper (imported here and by runs.js / the /lmstudio proxy) and the site (loaded at boot as
// window.LMWEffort, and imported by comfy-core.js for ✨ Expand idea). Keep it dependency-free.

// Values LM Studio's OpenAI-compatible API accepts for reasoning_effort (newer versions reject "off" and "on").
export const REASONING_EFFORT_VALUES = Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh"]);
const VALID = new Set(REASONING_EFFORT_VALUES);
// Older names for "no thinking".
const OFF_WORDS = new Set(["off", "false", "disabled", "disable", "no", "0"]);

// One mapper for every request that goes to LM Studio:
//   off / false / disabled → "none";  none, minimal, low, medium, high, xhigh → unchanged;
//   anything else ("on", "extreme", …) → undefined, meaning "don't send reasoning_effort".
export function normalizeReasoningEffort(v) {
  if (v === false) return "none";
  if (typeof v !== "string") return undefined;
  const s = v.trim().toLowerCase();
  if (OFF_WORDS.has(s)) return "none";
  return VALID.has(s) ? s : undefined;
}

// Mutates `body`: rewrites body.reasoning_effort through the mapper, or removes it when it maps to nothing.
export function normalizeBodyReasoning(body) {
  if (!body || typeof body !== "object" || !("reasoning_effort" in body)) return body;
  const n = normalizeReasoningEffort(body.reasoning_effort);
  if (n === undefined) delete body.reasoning_effort;
  else body.reasoning_effort = n;
  return body;
}

// Levels the site offers in its Effort picker ("off" stays the label; the wire value is "none").
const LEVELS = new Set(["off", "on", "none", "low", "medium", "high"]);

export function cleanEffort(e) {
  if (!e || typeof e !== "object") return null;
  const out = { level: String(e.level || "").slice(0, 12), label: String(e.label || "").slice(0, 24) };
  if (typeof e.reasoning_effort === "string" && LEVELS.has(e.reasoning_effort)) {
    const n = normalizeReasoningEffort(e.reasoning_effort);
    if (n !== undefined) out.reasoning_effort = n;
  }
  if (Number.isInteger(e.max_tokens) && (e.max_tokens === -1 || (e.max_tokens > 0 && e.max_tokens <= 4_000_000))) out.max_tokens = e.max_tokens;
  if (e.soft_off === true) out.soft_off = true;
  return out.level ? out : null;
}

// Mutates `body`: adds reasoning_effort / max_tokens, and the Qwen3 "/no_think" soft switch to the newest user turn.
export function applyEffort(body, e) {
  if (!e) return body;
  const re = normalizeReasoningEffort(e.reasoning_effort);
  if (re !== undefined) body.reasoning_effort = re;
  if (e.max_tokens !== undefined) body.max_tokens = e.max_tokens;
  if (e.soft_off && Array.isArray(body.messages)) {
    const i = body.messages.map((m) => m.role).lastIndexOf("user");
    if (i >= 0 && typeof body.messages[i].content === "string" && !/\/no_think\s*$/.test(body.messages[i].content)) {
      body.messages = body.messages.slice();
      body.messages[i] = { ...body.messages[i], content: body.messages[i].content + "\n/no_think" };
    }
  }
  return body;
}

// LM Studio can refuse a parameter the loaded model doesn't take. Returns the body without the offending
// effort keys when the error text points at them (so the run continues at the model's default), else null.
export function stripRejectedEffort(body, errText) {
  const t = String(errText || "");
  const next = { ...body };
  let changed = false;
  if ("reasoning_effort" in next && /reasoning|effort/i.test(t)) { delete next.reasoning_effort; changed = true; }
  if ("max_tokens" in next && /max_tokens|max tokens|maximum/i.test(t)) { delete next.max_tokens; changed = true; }
  return changed ? next : null;
}

// True when a 4xx error text says LM Studio refused the reasoning_effort parameter/value.
export const isReasoningEffortRejection = (status, text) => status >= 400 && status < 500 && /reasoning_effort/i.test(String(text || ""));
