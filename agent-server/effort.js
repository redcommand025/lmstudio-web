// Reasoning-effort plumbing for rig-side runs. The site works out what each level means for the model
// (see models.js); the helper only validates that request and applies it to the LM Studio request body.
const RE = new Set(["off", "on", "none", "low", "medium", "high"]);

export function cleanEffort(e) {
  if (!e || typeof e !== "object") return null;
  const out = { level: String(e.level || "").slice(0, 12), label: String(e.label || "").slice(0, 24) };
  if (typeof e.reasoning_effort === "string" && RE.has(e.reasoning_effort)) out.reasoning_effort = e.reasoning_effort;
  if (Number.isInteger(e.max_tokens) && (e.max_tokens === -1 || (e.max_tokens > 0 && e.max_tokens <= 4_000_000))) out.max_tokens = e.max_tokens;
  if (e.soft_off === true) out.soft_off = true;
  return out.level ? out : null;
}

// Mutates `body`: adds reasoning_effort / max_tokens, and the Qwen3 "/no_think" soft switch to the newest user turn.
export function applyEffort(body, e) {
  if (!e) return body;
  if (e.reasoning_effort) body.reasoning_effort = e.reasoning_effort;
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
