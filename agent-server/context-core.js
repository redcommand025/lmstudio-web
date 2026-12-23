// Long-chat handling shared by the site (in-tab runs) and the rig helper (rig-side runs), so both behave the same:
// auto-compaction into summary checkpoints, shrinking old tool results, fitting the prompt into the context window,
// history lookback tools (search_history / read_history) and cross-chat memory tools (remember / forget).
// Plain ES module, no dependencies: the helper imports it, the site loads it with <script type="module">.

export const DEFAULTS = Object.freeze({
  autoCompact: true,     // summarize older messages when the prompt gets too big
  threshold: 75,         // % of the loaded context that triggers compaction
  keepMessages: 6,       // recent messages always sent word for word...
  keepPct: 25,           // ...as long as they fit in this % of the context
  memory: true,          // inject the user's Memory into prompts
  memoryCap: 600,        // max tokens of memory per prompt
  suggestMemories: true, // after a compaction, propose durable facts (the user approves them in Settings → Memory)
  chatTools: "auto",     // history/memory tools in chat mode: auto | native | text | off
  toolHead: 1500,        // old tool results keep this many characters from the start...
  toolTail: 600,         // ...and this many from the end
});
const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
export function normSettings(s = {}) {
  s = s || {};
  return {
    autoCompact: s.autoCompact !== false,
    threshold: clamp(s.threshold, 40, 95, DEFAULTS.threshold),
    keepMessages: clamp(s.keepMessages, 1, 60, DEFAULTS.keepMessages),
    keepPct: clamp(s.keepPct, 5, 60, DEFAULTS.keepPct),
    memory: s.memory !== false,
    memoryCap: clamp(s.memoryCap, 100, 4000, DEFAULTS.memoryCap),
    suggestMemories: s.suggestMemories !== false,
    chatTools: ["auto", "native", "text", "off"].includes(s.chatTools) ? s.chatTools : DEFAULTS.chatTools,
    imageTool: ["auto", "on", "off"].includes(s.imageTool) ? s.imageTool : "auto",   // "Let AI make images" (helper 1.6.5+)
    toolHead: clamp(s.toolHead, 200, 20000, DEFAULTS.toolHead),
    toolTail: clamp(s.toolTail, 100, 20000, DEFAULTS.toolTail),
  };
}

// ---------- tokens ----------
export const est = (s) => Math.ceil(String(s ?? "").length / 4);
export function msgTokens(m) {
  if (!m) return 0;
  return est(m.content) + (m.tool_calls ? est(JSON.stringify(m.tool_calls)) : 0) + 6;
}
export const sumTokens = (list) => (list || []).reduce((a, m) => a + msgTokens(m), 0);
export const stripThink = (t) => String(t || "").replace(/<think>[\s\S]*?(<\/think>|$)/g, "").trim();
export const short = (id) => String(id || "").replace(/-/g, "").slice(0, 8);

// A unit is what can't be split: an assistant message with tool calls plus the tool results that answer it.
export function units(msgs) {
  const out = [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === "tool" && out.length) { out[out.length - 1].end = i; continue; }
    out.push({ start: i, end: i });
  }
  return out;
}

// ---------- checkpoints ----------
// The newest checkpoint whose last covered message is still in the visible thread at the same position.
export function activeCheckpoint(checkpoints, msgs) {
  const list = [...(checkpoints || [])].sort((a, b) => (Date.parse(b.created_at || 0) || 0) - (Date.parse(a.created_at || 0) || 0) || (b.covered || 0) - (a.covered || 0));
  for (const cp of list) {
    if (!cp?.upto_message_id || !cp.summary) continue;
    const idx = msgs.findIndex((m) => m.id === cp.upto_message_id);
    if (idx < 0) continue;
    if (cp.covered && cp.covered !== idx + 1) continue;
    return { cp, idx };
  }
  return null;
}

// ---------- shrinking ----------
export function shrinkText(text, head, tail, id) {
  const s = String(text || "");
  if (s.length <= head + tail + 200) return s;
  const note = `\n…[${(s.length - head - tail).toLocaleString("en-US")} characters of this older tool result were shrunk to save context${id ? `; read_history with id "${short(id)}" returns the full text` : ""}]…\n`;
  return s.slice(0, head) + note + s.slice(-tail);
}

// Index of the first message kept word for word (never splits a unit; always keeps at least the last unit).
export function keepFromIndex(msgs, start, ctxLen, settings) {
  const st = normSettings(settings);
  const us = units(msgs).filter((u) => u.start >= start);
  const budget = ctxLen ? (ctxLen * st.keepPct) / 100 : Infinity;
  let count = 0, tokens = 0, from = msgs.length;
  for (let k = us.length - 1; k >= 0; k--) {
    const u = us[k];
    const n = u.end - u.start + 1;
    const t = sumTokens(msgs.slice(u.start, u.end + 1));
    if (from < msgs.length && (count >= st.keepMessages || tokens + t > budget)) break;
    count += n; tokens += t; from = u.start;
  }
  return Math.max(start, from);
}

function shrinkRange(list, upto, st) {
  let changed = 0;
  for (let i = 0; i < upto && i < list.length; i++) {
    const m = list[i];
    if (m.role !== "tool") continue;
    const s = shrinkText(m.content, st.toolHead, st.toolTail, m.id);
    if (s !== m.content) { list[i] = { ...m, content: s, _shrunk: true }; changed++; }
  }
  return changed;
}

// What would be sent now, and whether a (new) summary is needed.
//   msgs: visible thread (oldest first, ids where saved); cpInfo: activeCheckpoint() result or null
//   fixed: tokens of everything that isn't a message (system prompt, memory, summary, tool schemas)
export function plan({ msgs, cpInfo, ctxLen, settings, fixed = 0, agent = false, force = false }) {
  const st = normSettings(settings);
  const start = cpInfo ? cpInfo.idx + 1 : 0;
  const keepFrom = keepFromIndex(msgs, start, ctxLen, st);
  const limit = ctxLen ? Math.floor((ctxLen * st.threshold) / 100) : Infinity;
  const tail = msgs.slice(start);
  const full = fixed + sumTokens(tail);
  let shrunkTokens = full, shrink = false;
  if (agent && (full > limit || force)) {
    const copy = tail.slice();
    if (shrinkRange(copy, keepFrom - start, st)) { shrink = true; shrunkTokens = fixed + sumTokens(copy); }
  }
  const over = (shrink ? shrunkTokens : full) > limit;
  const canSummarize = keepFrom > start;
  return { start, keepFrom, limit, full, sent: shrink ? shrunkTokens : full, shrink, needSummary: canSummarize && (force || (st.autoCompact && over)), over };
}

// ---------- summarizing ----------
export const SUMMARY_MARK = "CONVERSATION SUMMARIZER";
function renderMsg(m, pos, perMsg) {
  const who = m.role === "user" ? "USER" : m.role === "assistant" ? "ASSISTANT" : m.role === "tool" ? `TOOL RESULT (${m.name || "tool"})` : m.role.toUpperCase();
  let body = m.role === "assistant" ? stripThink(m.content) : String(m.content || "");
  if (m.role === "tool") body = shrinkText(body, Math.min(1200, perMsg / 2), 400, null);
  else if (body.length > perMsg) body = body.slice(0, perMsg * 0.7) + "\n…[cut]…\n" + body.slice(-perMsg * 0.3);
  if (m.tool_calls?.length) body += (body ? "\n" : "") + m.tool_calls.map((c) => `→ called ${c.function?.name}(${String(c.function?.arguments || "").slice(0, 300)})`).join("\n");
  return `[#${short(m.id) || "unsaved"} · message ${pos}] ${who}:\n${body || "(empty)"}`;
}
export function transcript(msgs, from, to, perMsg = 6000) {
  const out = [];
  for (let i = from; i < to; i++) out.push(renderMsg(msgs[i], i + 1, perMsg));
  return out.join("\n\n");
}
export function summaryBudget(ctxLen) { return Math.max(250, Math.min(1800, Math.floor((ctxLen || 8192) * 0.12))); }
export function summaryPrompt({ prev, text, ctxLen, agent, suggest }) {
  const words = Math.round(summaryBudget(ctxLen) * 0.7);
  const sys = [
    `You are the ${SUMMARY_MARK}. You compress older parts of a long ${agent ? "agent task" : "chat"} into a structured recap that replaces them in the model's context.`,
    "The full original messages stay saved and the assistant can still retrieve exact text later with the search_history and read_history tools, so record what matters to continue the work and cite message ids like [#1a2b3c4d] for details that may need looking up.",
    `Write at most about ${words} words. Use exactly these Markdown sections (skip a section only if it would be empty):`,
    "## Goals\n## Decisions\n## Key facts\n## Files & commands\n## Open items\n## User preferences",
    suggest ? "Then add a final section \"## Durable facts\" listing at most 5 short, stable facts about the user that would help in future, unrelated chats (name, role, tools they use, lasting preferences). Never include secrets, passwords, tokens, or one-off task details. Write \"- none\" if there are none." : "",
    "Be factual and specific (names, numbers, paths, versions, exact error messages). Don't add commentary, greetings, or anything that wasn't in the conversation.",
  ].filter(Boolean).join("\n\n");
  const user = (prev ? `PREVIOUS SUMMARY (covers everything before the messages below; merge it into the new summary, keeping what still matters):\n${prev}\n\n` : "")
    + `MESSAGES TO ADD TO THE SUMMARY:\n${text}\n\nWrite the updated summary now.`;
  return [{ role: "system", content: sys }, { role: "user", content: user }];
}
// Split the durable-facts section off the summary.
export function splitFacts(summary) {
  const s = stripThink(summary);
  const m = s.match(/\n?#+\s*Durable facts[^\n]*\n([\s\S]*?)(?=\n#+\s|\s*$)/i);
  if (!m) return { summary: s.trim(), facts: [] };
  const facts = m[1].split("\n").map((l) => l.replace(/^\s*[-*•\d.)]+\s*/, "").trim()).filter((l) => l && !/^none\.?$/i.test(l) && l.length <= 300).slice(0, 5);
  return { summary: s.replace(m[0], "").trim(), facts };
}

// Summarize msgs[start, keepFrom) on top of the previous checkpoint. io.complete(messages, maxTokens) → text.
// Returns { checkpoint, facts } (checkpoint not yet saved) or null when there is nothing summarizable.
export async function summarize({ msgs, cpInfo, keepFrom, ctxLen, agent = false, settings, model, complete, onProgress }) {
  const st = normSettings(settings);
  const start = cpInfo ? cpInfo.idx + 1 : 0;
  let upto = keepFrom - 1;
  while (upto >= start && !msgs[upto]?.id) upto--;          // a checkpoint must point at a saved message
  while (upto >= start && msgs[upto + 1]?.role === "tool") upto--; // never end between a tool call and its result
  // Prefer to end right before a user message, so what follows the summary starts with the user's turn (some chat
  // templates insist on user/assistant alternation).
  let u = upto;
  while (u >= start && msgs[u + 1] && msgs[u + 1].role !== "user") u--;
  if (u >= start && msgs[u]?.id) upto = u;
  if (upto < start) return null;
  const maxOut = Math.max(400, Math.min(4000, Math.floor((ctxLen || 8192) * 0.3)));
  const inBudget = Math.max(600, Math.floor((ctxLen || 8192) * 0.92) - maxOut - est(summaryPrompt({ prev: "", text: "", ctxLen, agent, suggest: st.suggestMemories })[0].content) - 200);
  let prev = cpInfo?.cp?.summary || "", facts = [];
  let i = start, pass = 0;
  while (i <= upto) {
    // Take as many messages as fit next to the previous summary.
    const room = Math.max(300, inBudget - est(prev));
    const perMsg = Math.max(800, Math.min(6000, room * 4));
    let j = i, used = 0;
    while (j <= upto) {
      const t = est(renderMsg(msgs[j], j + 1, perMsg)) + 4;
      if (j > i && used + t > room) break;
      used += t; j++;
    }
    pass++;
    onProgress?.({ pass, from: i, to: j, total: upto + 1 - start });
    const out = await complete(summaryPrompt({ prev, text: transcript(msgs, i, j, perMsg), ctxLen, agent, suggest: st.suggestMemories }), maxOut);
    const sp = splitFacts(out || "");
    if (!sp.summary || sp.summary.length < 20) throw new Error("The model returned an empty summary.");
    prev = sp.summary;
    facts = [...facts, ...sp.facts];
    i = j;
  }
  const cap = summaryBudget(ctxLen) * 6; // characters; very long summaries are clipped
  const summary = prev.length > cap ? prev.slice(0, cap) + "\n…" : prev;
  return {
    checkpoint: {
      upto_message_id: msgs[upto].id, upto_created_at: msgs[upto].created_at || null, covered: upto + 1,
      summary, tokens: est(summary), model: model || null, prev_id: cpInfo?.cp?.id || null,
    },
    facts: [...new Set(facts)].slice(0, 5),
  };
}

export function summaryBlock(cpInfo) {
  if (!cpInfo?.cp?.summary) return "";
  return `CONVERSATION SUMMARY\nThe first ${cpInfo.idx + 1} messages of this conversation were summarized below to save context. Their full text is still saved: use search_history or read_history to look up exact details.\n\n${cpInfo.cp.summary.trim()}`;
}
export function composeSystem(...parts) {
  return parts.map((x) => String(x || "").trim()).filter(Boolean).join("\n\n");
}

// ---------- fitting ----------
// Build the message list that is actually sent: messages after the checkpoint, old tool results shrunk when over the
// threshold (agent), and, if it still doesn't fit the window, the oldest messages dropped and the rest truncated.
export function build({ msgs, cpInfo, ctxLen, settings, fixed = 0, agent = false }) {
  const st = normSettings(settings);
  const p = plan({ msgs, cpInfo, ctxLen, settings: st, fixed, agent });
  let list = msgs.slice(p.start);
  const warnings = [];
  let shrunk = 0, dropped = 0, truncated = false;
  if (agent && p.shrink) { list = list.slice(); shrunk = shrinkRange(list, p.keepFrom - p.start, st); }
  if (ctxLen) {
    const reserve = Math.min(4096, Math.max(256, Math.floor(ctxLen * 0.2)));
    const hard = ctxLen - reserve;
    // Drop whole turns from the oldest (a turn starts at a user message), never the latest one.
    while (fixed + sumTokens(list) > hard) {
      const next = list.findIndex((m, i) => i > 0 && m.role === "user");
      if (next <= 0) break;
      dropped += next;
      list = list.slice(next);
    }
    if (fixed + sumTokens(list) > hard) {
      const room = Math.max(200, hard - fixed);
      const per = Math.max(120, Math.floor((room * 4) / Math.max(1, list.length)));
      list = list.map((m) => {
        const c = String(m.content || "");
        if (c.length <= per) return m;
        truncated = true;
        return { ...m, content: c.slice(0, Math.floor(per * 0.6)) + "\n…[truncated to fit the context window]…\n" + c.slice(-Math.floor(per * 0.4)) };
      });
    }
    if (dropped) warnings.push(`${dropped} older message${dropped === 1 ? "" : "s"} didn't fit in the context window and ${dropped === 1 ? "was" : "were"} left out of this request (still saved).`);
    if (truncated) warnings.push("Even the summary plus the latest message is too big for this model's context, so long messages were truncated. Load the model with a larger context or start a new chat.");
  }
  return { list, start: p.start, keepFrom: p.keepFrom, shrunk, dropped, truncated, warnings, tokens: fixed + sumTokens(list), messageTokens: sumTokens(list), over: p.over };
}

// One step of the pipeline used by both runners: plan, summarize if needed (io.complete / io.save), then build.
// io: { complete(messages, maxTokens), save(checkpoint) → saved row, onStage(text), onCompact(info), onNotice(text) }
export async function prepare({ msgs, checkpoints, ctxLen, settings, fixedFor, agent = false, model, force = false, io }) {
  const st = normSettings(settings);
  let cpInfo = activeCheckpoint(checkpoints, msgs);
  let fixed = fixedFor(cpInfo);
  const p = plan({ msgs, cpInfo, ctxLen, settings: st, fixed, agent, force });
  let compacted = null, failed = null;
  if (p.needSummary) {
    io.onStage?.(cpInfo ? "Updating the summary of earlier messages…" : "Summarizing earlier messages…");
    try {
      const r = await summarize({ msgs, cpInfo, keepFrom: p.keepFrom, ctxLen, agent, settings: st, model, complete: io.complete, onProgress: (x) => x.pass > 1 && io.onStage?.(`Summarizing earlier messages (part ${x.pass})…`) });
      if (r) {
        let saved = r.checkpoint;
        try { saved = (await io.save(r.checkpoint)) || r.checkpoint; } catch (e) { io.onNotice?.(`The summary couldn't be saved (${e.message}); it's used for this reply only.`); }
        checkpoints = [...(checkpoints || []), saved];
        cpInfo = activeCheckpoint(checkpoints, msgs) || { cp: saved, idx: saved.covered - 1 };
        fixed = fixedFor(cpInfo);
        compacted = { checkpoint: saved, facts: r.facts, summarized: saved.covered - (p.start || 0) };
        io.onCompact?.(compacted);
      }
    } catch (e) {
      failed = e.message || String(e);
      io.onNotice?.(`Couldn't summarize earlier messages (${failed}). Sending what fits instead.`);
    }
  }
  const b = build({ msgs, cpInfo, ctxLen, settings: st, fixed, agent });
  for (const w of b.warnings) io.onNotice?.(w);
  return { ...b, cpInfo, checkpoints, compacted, failed, fixed };
}

// ---------- memory ----------
export function memoryBlock(memories, cap = DEFAULTS.memoryCap) {
  const on = (memories || []).filter((m) => m && m.enabled !== false && m.source !== "suggested" && String(m.content || "").trim());
  if (!on.length) return { text: "", tokens: 0, used: [], omitted: 0 };
  const head = "MEMORY\nDurable facts about the user, kept across chats. Use them when relevant; don't recite them unprompted. Use the remember tool to save a new lasting fact the user shares or asks you to remember, and forget (with the id) when one is wrong or the user asks.";
  const lines = [], used = [];
  let tokens = est(head);
  const sorted = [...on].sort((a, b) => (Date.parse(b.created_at || 0) || 0) - (Date.parse(a.created_at || 0) || 0));
  for (const m of sorted) {
    const line = `- [m:${short(m.id)}] ${String(m.content).trim().replace(/\s+/g, " ")}`;
    if (tokens + est(line) > cap) break;
    lines.push(line); used.push(m.id); tokens += est(line) + 1;
  }
  if (!lines.length) return { text: "", tokens: 0, used: [], omitted: on.length };
  const text = head + "\n" + lines.join("\n");
  return { text, tokens: est(text), used, omitted: on.length - used.length };
}

// ---------- tools ----------
export const TOOL_DEFS = {
  search_history: {
    description: "Search this conversation's full saved history, including older messages that were summarized out of your context. Returns matching snippets with message ids and positions. Use it before saying you don't remember something from earlier in this conversation.",
    parameters: { type: "object", properties: { query: { type: "string", description: "Words or a phrase to look for" }, limit: { type: "integer", description: "Max results (default 5)" } }, required: ["query"] },
    readOnly: true,
  },
  read_history: {
    description: "Read the exact text of earlier messages in this conversation, by message id (from search_history or the summary, e.g. \"1a2b3c4d\") or by position range (from/to, 1-based).",
    parameters: { type: "object", properties: { id: { type: "string", description: "Message id or its first 8 characters" }, from: { type: "integer" }, to: { type: "integer" } } },
    readOnly: true,
  },
  remember: {
    description: "Save a short, durable fact about the user to their cross-chat Memory (e.g. their name, role, lasting preferences). Only for facts that will matter in future chats; never secrets or passwords.",
    parameters: { type: "object", properties: { fact: { type: "string", description: "One short sentence" } }, required: ["fact"] },
    readOnly: false,
  },
  forget: {
    description: "Delete a fact from the user's Memory by its id (the m:xxxxxxxx tag in MEMORY).",
    parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    readOnly: false,
  },
  save_memory: {
    description: "Save a durable user preference, project fact, or decision to cross-chat Memory (deduped). Never save secrets, tokens, passwords, or private vault contents.",
    parameters: { type: "object", properties: { fact: { type: "string", description: "One short factual sentence." }, category: { type: "string", description: "Optional short category (e.g. preference, project, workflow)." } }, required: ["fact"] },
    readOnly: false,
  },
  recall_memory: {
    description: "Search the user's saved cross-chat Memory facts by keywords.",
    parameters: { type: "object", properties: { query: { type: "string", description: "Keywords to search for (leave empty to list recent memories)." }, limit: { type: "integer", description: "Max results (default 10)." } } },
    readOnly: true,
  },
  forget_memory: {
    description: "Delete a saved fact from cross-chat Memory by its id (m:xxxxxxxx) or matching text query.",
    parameters: { type: "object", properties: { id: { type: "string", description: "Memory id (from recall_memory or MEMORY block)." }, query: { type: "string", description: "Optional exact/substring text to match if id is unknown." } } },
    readOnly: false,
  },
  plan_tasks: {
    description: "Create or update a live task checklist shown inline in chat. Pass the full ordered checklist whenever starting a multi-step task or completing/updating steps.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Optional short title for the checklist." },
        tasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Short stable task id (e.g. t1, t2)." },
              title: { type: "string", description: "Short step description." },
              status: { type: "string", enum: ["pending", "in_progress", "done", "blocked"] },
              note: { type: "string", description: "Optional brief note." },
            },
            required: ["id", "title", "status"],
          },
        },
      },
      required: ["tasks"],
    },
    readOnly: true,
  },
};
// generate_image runs on the rig helper (ComfyUI). Short on purpose: it is sent with every request.
TOOL_DEFS.generate_image = {
  description: "Make an AI image with the user's ComfyUI and show it in the chat. Use when the user asks for a picture, or an image would clearly help. Write the prompt as a detailed Stable Diffusion style description. For a specific character or style, call list_loras first for the exact LoRA name.",
  parameters: { type: "object", properties: {
    prompt: { type: "string", description: "What to draw: subject, style, lighting, details" },
    negative_prompt: { type: "string", description: "What to avoid (optional)" },
    aspect: { type: "string", enum: ["square", "portrait", "landscape"], description: "Shape (default square)" },
    width: { type: "integer", description: "Pixels, optional (overrides aspect)" }, height: { type: "integer", description: "Pixels, optional" },
    loras: { type: "array", items: { type: "object", properties: { name: { type: "string" }, strength: { type: "number", description: "Optional; default is the strength saved in the library" }, trigger: { type: "string", description: "One of this LoRA's trigger words (optional)" } }, required: ["name"] }, description: "LoRAs to use (optional). One per character; repeats are ignored." },
    seed: { type: "integer", description: "Fixed seed (optional)" },
    count: { type: "integer", description: "1-4 images (default 1)" },
  }, required: ["prompt"] },
  readOnly: false,
};
// On-demand LoRA lookup: replaces the permanent catalog block that used to sit in every prompt. The model calls it only when it needs a specific character/style and isn't sure which LoRA exists; the full list is fetched then, not always.
TOOL_DEFS.list_loras = {
  description: "List the LoRAs in the user's library: exact name, category, base model and whether it fits the current checkpoint, saved strength, and trigger words. Call it before generate_image when you need a specific character or style. Use query to search (a character, style or trigger word).",
  parameters: { type: "object", properties: {
    query: { type: "string", description: "Optional search: character, style, LoRA name or trigger word" },
    category: { type: "string", description: "Optional category filter, e.g. Character or Style" },
    base: { type: "string", description: "Optional base-model filter, e.g. SDXL, Pony, Illustrious, SD 1.5" },
    limit: { type: "integer", description: "Max lines (default 40, 20 with a query)" },
    offset: { type: "integer", description: "Skip this many lines, to see more" },
  } },
  readOnly: true,
};
export const HISTORY_TOOLS = ["search_history", "read_history"];
export const IMAGE_TOOLS = ["generate_image", "list_loras"]; // list_loras rides along with image mode: it's only useful when generate_image is on.
export const MEMORY_TOOLS = ["save_memory", "recall_memory", "forget_memory", "remember", "forget"];
export const PLAN_TOOLS = ["plan_tasks"];
export const isContextTool = (name) => Object.prototype.hasOwnProperty.call(TOOL_DEFS, name);
export function toolNames({ history = true, memory = true, image = false, plan = false } = {}) { return [...(plan ? PLAN_TOOLS : []), ...(history ? HISTORY_TOOLS : []), ...(memory ? MEMORY_TOOLS : []), ...(image ? IMAGE_TOOLS : [])]; }
// imageCatalog: the compact LoRA list (helper 1.6.6) appended to the generate_image description.
const LORA_MARK = "LoRAs in the user's library";
const descOf = (n, imageCatalog) => TOOL_DEFS[n].description + (n === "generate_image" && imageCatalog ? " " + imageCatalog : "");
export function openAiDefs(names, imageCatalog = "") { return names.map((n) => ({ type: "function", function: { name: n, description: descOf(n, imageCatalog), parameters: TOOL_DEFS[n].parameters } })); }
export function helperStyleDefs(names, imageCatalog = "") { return names.map((n) => ({ name: n, description: descOf(n, imageCatalog), parameters: TOOL_DEFS[n].parameters, readOnly: TOOL_DEFS[n].readOnly, source: "context", autoApprove: n !== "save_memory" && n !== "forget_memory" })); }
// Add the LoRA list to generate_image entries of a tool list the site built (agent runs). Already-listed ones are left alone.
export function withImageCatalog(tools, imageCatalog) {
  if (!imageCatalog || !Array.isArray(tools)) return tools;
  return tools.map((t) => {
    const f = t?.function && typeof t.function === "object" ? t.function : t;
    if (f?.name !== "generate_image" || String(f.description || "").includes(LORA_MARK)) return t;
    const nf = { ...f, description: String(f.description || "") + " " + imageCatalog };
    return t.function ? { ...t, function: nf } : nf;
  });
}
export function textToolPrompt(names, imageCatalog = "") {
  if (!names.length) return "";
  return ["TOOLS", "You can call these tools by writing a tool call block, exactly in this format (JSON inside the tags):", "<tool_call>", '{"name": "tool_name", "arguments": {"param": "value"}}', "</tool_call>",
    "Write at most one tool call per reply, put it at the end, then STOP and wait. The result comes back in a <tool_result> block. If you don't need a tool, just answer normally.", "",
    ...names.map((n) => `## ${n}\n${descOf(n, imageCatalog)}\nParameters (JSON Schema): ${JSON.stringify(TOOL_DEFS[n].parameters)}`)].join("\n");
}
export function toolLabel(name, args = {}) {
  const a = args && typeof args === "object" ? args : {};
  if (name === "search_history") return `Searched earlier messages for “${String(a.query || "").slice(0, 60)}”`;
  if (name === "read_history") return a.id ? `Read earlier message #${short(a.id) || a.id}` : `Read earlier messages ${a.from || "?"}–${a.to || a.from || "?"}`;
  if (name === "plan_tasks") { const n = Array.isArray(a.tasks) ? a.tasks.length : 0; const d = Array.isArray(a.tasks) ? a.tasks.filter((t) => t?.status === "done").length : 0; return `Checklist: ${a.title ? String(a.title).slice(0, 48) + " · " : ""}${d}/${n} done`; }
  if (name === "remember" || name === "save_memory") return `Saved memory: ${String(a.fact || "").slice(0, 80)}`;
  if (name === "recall_memory") return a.query ? `Recalled memories for “${String(a.query).slice(0, 60)}”` : "Listed saved memories";
  if (name === "forget" || name === "forget_memory") return `Forgot memory ${a.id || a.query || ""}`;
  if (name === "list_loras") { const q = String(a.query ?? a.q ?? a.search ?? a.name ?? "").trim(); return q ? "Listed LoRAs matching “" + q.slice(0, 60) + "”" : "Listed available LoRAs"; }
  if (name === "generate_image") return `Image: ${String(a.prompt || "").replace(/\s+/g, " ").slice(0, 70)}`;
  return name;
}

const words = (s) => String(s || "").toLowerCase().match(/[\p{L}\p{N}_.\-/]{2,}/gu) || [];
export function searchHistory(msgs, query, limit = 5) {
  const q = String(query || "").trim();
  if (!q) return "Error: query is required.";
  const phrase = q.toLowerCase().replace(/^"|"$/g, "");
  const terms = [...new Set(words(q))];
  const hits = [];
  msgs.forEach((m, i) => {
    if (m.role === "system") return;
    const text = m.role === "assistant" ? stripThink(m.content) + (m.tool_calls ? " " + JSON.stringify(m.tool_calls) : "") : String(m.content || "");
    const low = text.toLowerCase();
    let score = low.includes(phrase) ? 10 : 0, first = low.indexOf(phrase);
    for (const t of terms) { const k = low.indexOf(t); if (k >= 0) { score += 2 + Math.min(3, low.split(t).length - 2); if (first < 0 || k < first) first = k; } }
    if (score > 0) hits.push({ i, m, score, first: Math.max(0, first), text });
  });
  if (!hits.length) return `No messages in this conversation match "${q}".`;
  hits.sort((a, b) => b.score - a.score || b.i - a.i);
  const n = Math.max(1, Math.min(10, Number(limit) || 5));
  const lines = hits.slice(0, n).map(({ i, m, first, text }) => {
    const s = Math.max(0, first - 160), e = Math.min(text.length, first + 240);
    const snip = (s > 0 ? "…" : "") + text.slice(s, e).replace(/\s+/g, " ").trim() + (e < text.length ? "…" : "");
    return `[#${short(m.id) || "unsaved"}] message ${i + 1} of ${msgs.length} · ${m.role}${m.name ? " (" + m.name + ")" : ""}: ${snip}`;
  });
  return `${hits.length} matching message${hits.length === 1 ? "" : "s"}${hits.length > n ? ` (showing ${n})` : ""}. Use read_history with an id for the full text.\n` + lines.join("\n");
}
export function readHistory(msgs, args = {}) {
  const fmt = (m, i) => `[#${short(m.id) || "unsaved"}] message ${i + 1} of ${msgs.length} · ${m.role}${m.name ? " (" + m.name + ")" : ""}:\n${m.role === "assistant" ? stripThink(m.content) + (m.tool_calls?.length ? "\n" + m.tool_calls.map((c) => `→ called ${c.function?.name}(${c.function?.arguments || ""})`).join("\n") : "") : String(m.content || "")}`;
  const cap = (s) => (s.length > 16000 ? s.slice(0, 16000) + "\n…[cut at 16000 characters; read a narrower range]" : s);
  if (args.id) {
    const id = String(args.id).replace(/^#|^m:/, "").replace(/-/g, "").toLowerCase();
    const i = msgs.findIndex((m) => m.id && m.id.replace(/-/g, "").toLowerCase().startsWith(id));
    if (i < 0) return `No message with id "${args.id}" in this conversation.`;
    return cap(fmt(msgs[i], i));
  }
  const from = Math.max(1, Number(args.from) || 1), to = Math.min(msgs.length, Number(args.to) || from, from + 9);
  if (from > msgs.length) return `This conversation has ${msgs.length} messages.`;
  const out = [];
  for (let i = from - 1; i < to; i++) out.push(fmt(msgs[i], i));
  return cap(out.join("\n\n"));
}
// Run a context tool. memoryIO: { add(fact) → row, remove(id) }. imageIO: (args) → { ok, content, image? }. loraIO: (args) → LoRA list text (args: list_loras filters). Returns { ok, content, label, memory? }.
export async function execTool(name, args, { msgs = [], memories = [], memoryIO = null, imageIO = null, loraIO = null } = {}) {
  const a = args && typeof args === "object" ? args : {};
  const label = toolLabel(name, a);
  try {
    if (name === "search_history") return { ok: true, content: searchHistory(msgs, a.query, a.limit), label };
    if (name === "read_history") return { ok: true, content: readHistory(msgs, a), label };
    if (name === "plan_tasks") {
      if (!Array.isArray(a.tasks) || !a.tasks.length) return { ok: false, content: "Error: tasks must be a non-empty array.", label };
      const VALID_ST = new Set(["pending", "in_progress", "done", "blocked"]);
      const tasks = a.tasks.slice(0, 40).map((t, idx) => ({
        id: String(t?.id || `t${idx + 1}`).slice(0, 40),
        title: String(t?.title || "").trim().slice(0, 200) || `Step ${idx + 1}`,
        status: VALID_ST.has(t?.status) ? t.status : "pending",
        ...(t?.note ? { note: String(t.note).trim().slice(0, 240) } : {}),
      }));
      const done = tasks.filter((t) => t.status === "done").length;
      const title = String(a.title || "").trim().slice(0, 100) || "Task checklist";
      const summary = tasks.map((t) => `[${t.status === "done" ? "x" : t.status === "in_progress" ? "~" : t.status === "blocked" ? "!" : " "}] ${t.title}${t.note ? " — " + t.note : ""}`).join("\n");
      return { ok: true, content: `Checklist "${title}" updated (${done}/${tasks.length} done):\n${summary}`, label, display: { checklist: { title, tasks, done, total: tasks.length } } };
    }
    if (name === "recall_memory") {
      const enabled = (memories || []).filter((m) => m && m.enabled !== false && m.content);
      if (!enabled.length) return { ok: true, content: "No saved memories yet.", label };
      const q = String(a.query || "").trim().toLowerCase();
      const lim = Math.max(1, Math.min(30, Number(a.limit) || 10));
      let hits = enabled;
      if (q) {
        const terms = [...new Set(words(q))];
        hits = enabled.map((m) => {
          const low = String(m.content || "").toLowerCase();
          let sc = low.includes(q) ? 10 : 0;
          for (const t of terms) if (low.includes(t)) sc += 3;
          return { m, sc };
        }).filter((x) => x.sc > 0).sort((a, b) => b.sc - a.sc).map((x) => x.m);
      }
      if (!hits.length) return { ok: true, content: `No saved memories match "${a.query}".`, label };
      const lines = hits.slice(0, lim).map((m) => `- [m:${short(m.id)}] ${String(m.content).trim()}`);
      return { ok: true, content: `Found ${hits.length} memor${hits.length === 1 ? "y" : "ies"}:\n${lines.join("\n")}`, label };
    }
    if (name === "remember" || name === "save_memory") {
      const rawFact = String(a.fact || "").trim().replace(/\s+/g, " ");
      const cat = name === "save_memory" && a.category ? String(a.category).trim().replace(/[^\w\s-]/g, "").slice(0, 32) : "";
      const fact = (cat ? `[${cat}] ${rawFact}` : rawFact).slice(0, 300);
      if (!rawFact) return { ok: false, content: "Error: fact is required.", label };
      if (/\b(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{25,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|password\s*[:=]\s*\S+|api[_-]?key\s*[:=]\s*\S+|secret\s*[:=]\s*\S+|bearer\s+[A-Za-z0-9._-]{20,})/i.test(rawFact)) {
        return { ok: false, content: "Error: refused to save sensitive credentials, tokens, or passwords to Memory.", label };
      }
      if (!memoryIO) return { ok: false, content: "Error: memory is turned off for this conversation.", label };
      const dup = memories.find((m) => String(m.content || "").trim().toLowerCase() === fact.toLowerCase());
      if (dup) return { ok: true, content: `Already in memory as [m:${short(dup.id)}].`, label };
      const row = await memoryIO.add(fact);
      memories.push(row);
      return { ok: true, content: `Saved to memory as [m:${short(row.id)}].`, label, memory: { op: "add", item: row } };
    }
    if (name === "__legacy_remember_unused__") {
      const fact = String(a.fact || "").trim().replace(/\s+/g, " ").slice(0, 300);
      if (!fact) return { ok: false, content: "Error: fact is required.", label };
      if (!memoryIO) return { ok: false, content: "Error: memory is turned off for this conversation.", label };
      const dup = memories.find((m) => String(m.content || "").trim().toLowerCase() === fact.toLowerCase());
      if (dup) return { ok: true, content: `Already in memory as [m:${short(dup.id)}].`, label };
      const row = await memoryIO.add(fact);
      memories.push(row);
      return { ok: true, content: `Saved to memory as [m:${short(row.id)}].`, label, memory: { op: "add", item: row } };
    }
    if (name === "forget" || name === "forget_memory") {
      if (!memoryIO) return { ok: false, content: "Error: memory is turned off for this conversation.", label };
      const id = String(a.id || "").replace(/^\[?m:|\]$/g, "").replace(/-/g, "").toLowerCase();
      let k = id ? memories.findIndex((m) => m.id && m.id.replace(/-/g, "").toLowerCase().startsWith(id)) : -1;
      if (k < 0 && a.query) {
        const q = String(a.query).trim().toLowerCase();
        if (q) k = memories.findIndex((m) => String(m.content || "").toLowerCase().includes(q));
      }
      if (k < 0) return { ok: false, content: `Error: no matching memory found for "${a.id || a.query || ""}".`, label };
      const item = memories[k];
      await memoryIO.remove(item.id);
      memories.splice(k, 1);
      return { ok: true, content: `Deleted memory [m:${short(item.id)}]: ${item.content}`, label, memory: { op: "remove", item } };
    }
    if (name === "__legacy_forget_unused__") {
      if (!memoryIO) return { ok: false, content: "Error: memory is turned off for this conversation.", label };
      const id = String(a.id || "").replace(/^\[?m:|\]$/g, "").replace(/-/g, "").toLowerCase();
      const k = id ? memories.findIndex((m) => m.id && m.id.replace(/-/g, "").toLowerCase().startsWith(id)) : -1;
      if (k < 0) return { ok: false, content: `Error: no memory with id "${a.id}".`, label };
      const item = memories[k];
      await memoryIO.remove(item.id);
      memories.splice(k, 1);
      return { ok: true, content: `Deleted memory [m:${short(item.id)}].`, label, memory: { op: "remove", item } };
    }
    if (name === "list_loras") {
      if (!loraIO) return { ok: false, content: "Error: image making is turned off or isn't available here.", label };
      const text = String((await loraIO(a)) || "").trim();
      return { ok: true, content: text || "The library has no LoRAs.", label };
    }
    if (name === "generate_image") {
      if (!imageIO) return { ok: false, content: "Error: image making is turned off or isn't available here.", label };
      if (![a.prompt, a.positive_prompt, a.positive, a.description].some((x) => String(Array.isArray(x) ? x.join(" ") : x || "").trim())) return { ok: false, content: "Error: prompt is required.", label };
      const r = await imageIO(a);   // { ok, content, image? }  (the helper's answer, already short)
      return { ok: !!r.ok, content: r.content, label: r.ok ? (r.image?.priv ? "Image (prompt hidden)" : label) : "Image failed: " + String(r.content || "").replace(/^Error:\s*/, "").slice(0, 80), ...(r.image ? { image: r.image } : {}) };
    }
    return { ok: false, content: `Error: unknown tool "${name}".`, label };
  } catch (e) {
    return { ok: false, content: `Error: ${e.message || e}`, label };
  }
}

// ---------- text-tag tool calls ----------
const safeParse = (s) => { try { return typeof s === "string" ? JSON.parse(s || "{}") : s; } catch { return undefined; } };
export function parseXmlCalls(text, mkId = () => "call_" + Math.random().toString(36).slice(2, 10)) {
  const calls = [];
  const re = /<tool_call>\s*([\s\S]*?)\s*(<\/tool_call>|$)/g;
  const body = stripThink(text);
  let m;
  while ((m = re.exec(body))) {
    if (!m[1].trim()) continue;
    const raw = m[1].trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
    const j = safeParse(raw);
    if (j && j.name) calls.push({ id: mkId(), type: "function", function: { name: j.name, arguments: JSON.stringify(j.arguments ?? j.parameters ?? {}) } });
    else calls.push({ id: mkId(), type: "function", function: { name: "__invalid__", arguments: raw } });
    if (!m[0].length) break;
  }
  return calls;
}
export const stripToolCalls = (t) => String(t || "").replace(/<tool_call>[\s\S]*?(<\/tool_call>|$)/g, "").trimEnd();

// Chat-mode tool loop (history + memory tools), shared by in-tab and rig-side chat runs.
//   callOnce(messages, { native: bool, round }) → { content, reasoning, toolCalls, usage }
//   exec(name, args) → { ok, content, label, memory? };  onTool({ name, args, label, result })
export async function chatToolRounds({ messages, mode, names, callOnce, exec, onTool, maxRounds = 4 }) {
  const msgs = messages.slice();
  const log = [];
  let res;
  for (let round = 0; ; round++) {
    res = await callOnce(msgs, { native: mode === "native", round });
    let calls = res.toolCalls || [];
    if (!calls.length && mode !== "off" && /<tool_call>/.test(res.content || "")) calls = parseXmlCalls(res.content);
    calls = calls.filter((c) => names.includes(c.function?.name));
    if (!calls.length || round >= maxRounds - 1) break;
    const text = stripToolCalls(stripThink(res.content));
    if (mode === "native") msgs.push({ role: "assistant", content: text, tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.function.name, arguments: c.function.arguments || "{}" } })) });
    else msgs.push({ role: "assistant", content: text + calls.map((c) => `\n<tool_call>\n${JSON.stringify({ name: c.function.name, arguments: safeParse(c.function.arguments) ?? {} })}\n</tool_call>`).join("") });
    for (const c of calls) {
      const args = safeParse(c.function.arguments) || {};
      const r = await exec(c.function.name, args);
      log.push({ name: c.function.name, label: r.label, ok: r.ok, ...(r.image ? { image: r.image } : {}) });
      onTool?.({ name: c.function.name, args, label: r.label, result: r });
      if (mode === "native") msgs.push({ role: "tool", tool_call_id: c.id, content: r.content });
      else msgs.push({ role: "user", content: `<tool_result name="${c.function.name}">\n${r.content}\n</tool_result>` });
    }
  }
  return { ...res, content: stripToolCalls(res.content || ""), log, messages: msgs };
}

// Which context tools a chat gets: memory tools when memory is on; history tools once older messages are summarized
// (before that, the whole conversation is already in the prompt).
export function chatToolNames({ hasCheckpoint, memoryOn, imageOn }) { return toolNames({ history: !!hasCheckpoint, memory: !!memoryOn, image: !!imageOn }); }

// Some chat templates require the first non-system message to be the user's. When a checkpoint ends in the middle of
// an agent task (one user message, many steps), start the sent list with a short placeholder user turn.
export const CONTINUE_NOTE = "(The earlier part of this conversation is summarized in the system prompt. Continue from where it left off.)";
export function withLeadingUser(list) { return list.length && list[0].role !== "user" ? [{ role: "user", content: CONTINUE_NOTE }, ...list] : list; }
