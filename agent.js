/* LM Studio Web — Agent mode.
 * A Cline-style agent loop in the browser: the model (LM Studio, OpenAI-compatible
 * tool calling or a text-tag fallback) plans and calls tools; tools execute on the
 * user's rig through the rig helper (agent-server/), including MCP servers. */
// Started by app.js (window.__startAgent) once the core app and window.LMW are ready.
window.__startAgent = () => {
  "use strict";
  const lmwAsk = (t, o) => (window.lmwConfirm ? window.lmwConfirm(t, o) : Promise.resolve(confirm(t)));
  const lmwAskText = (t, o = {}) => (window.lmwPrompt ? window.lmwPrompt(t, o) : Promise.resolve(prompt(t, o.value || "")));
  const L = window.LMW;
  if (!L) return;
  const { $, esc, toast, show, setMsg, state } = L;

  const DEFAULT_PREFS = {
    protocol: "auto",
    textToolModels: {},  // model key -> true: LM Studio couldn't parse its native tool calls, use text tags
    autoApprove: { readOnly: true, edits: false, commands: false, browser: false, mcp: false, all: false, tools: [] },
    maxSteps: 25,
    instructions: "",
    disabledTools: [],
    toolOutputLimit: 12000,
    skills: {},          // id -> "off" | "auto" | "on"
    customSkills: [],    // { id, name, description, body, auto }
  };
  const A = {
    tools: [],          // from helper
    info: null,         // helper /api/info
    helperOk: false,
    planAct: "act",
    cur: null,          // the task context shown in the view (see newCtx)
  };
  // One context per agent task. A running task keeps its context (and DOM pane) alive in L.runs while the user
  // looks at other chats, so the loop, tool cards and approval buttons keep working in the background.
  function newCtx(id = null, history = [], pane = null) {
    const ctx = {
      id, kind: "agent", status: null, unseen: false,
      history,            // DB-shaped messages for this task
      pane: pane || L.newPane(),
      busy: false,
      abort: null,        // AbortController for the current model stream / tool
      pendingApproval: null,
      stopRequested: false,
      lastUsage: null,
      model: state.model,
      skillOverrides: {},  // id -> "off"|"auto"|"on" for this task
    };
    ctx.stop = () => stop(ctx);
    return ctx;
  }
  A.cur = newCtx();
  const prefs = () => {
    const p = state.settings.agent_prefs || {};
    return { ...DEFAULT_PREFS, ...p, autoApprove: { ...DEFAULT_PREFS.autoApprove, ...(p.autoApprove || {}) } };
  };

  // Tool calling mode. "auto" = native OpenAI tool calls, but a model LM Studio can't parse (its "peg-native format" error)
  // is switched to text-tag tools and remembered (prefs.textToolModels). "native" never switches; "xml" is always text.
  const textToolModels = () => prefs().textToolModels || {};
  function textModeFor(ctx) { const p = prefs(); return p.protocol === "xml" || !!ctx.textMode || (p.protocol === "auto" && !!textToolModels()[ctx.model]); }
  function rememberTextTools(model, on = true) {
    if (!model) return;
    const p = prefs();
    p.textToolModels = { ...(p.textToolModels || {}) };
    if (on) p.textToolModels[model] = true; else delete p.textToolModels[model];
    state.settings.agent_prefs = p;
    savePrefs(p).catch(() => {});
  }

  // ---------- Helper client ----------
  const helperBase = () => (state.settings.agent_url || "").trim().replace(/\/+$/, "");
  class HelperError extends Error {}
  async function helperFetch(path, opts = {}, override) {
    const { timeout, ...rest } = opts;
    opts = rest;
    const base = override?.url ?? helperBase();
    const token = override?.token ?? state.settings.agent_token ?? state.settings.api_token ?? "";
    if (!base) throw new HelperError("No rig helper connected. Open Settings and paste your helper's public URL.");
    let res;
    try {
      const init = { ...opts, headers: { "Content-Type": "application/json", Authorization: "Bearer " + token.trim(), ...(opts.headers || {}) } };
      res = timeout ? await window.fetchWithTimeout(base + path, init, timeout) : await fetch(base + path, init);
    } catch (e) {
      if (e.name === "AbortError") throw e;
      if (e.name === "TimeoutError") throw new HelperError(`The rig helper at ${base} didn't answer within ${Math.round(timeout / 1000)}s. Is it running, and is its tunnel up?`);
      if (location.protocol === "https:" && /^http:\/\//i.test(base)) throw new HelperError("The helper URL is http://, which browsers block from this https site. Use the https tunnel URL (Tailscale Funnel is recommended).");
      throw new HelperError(`Couldn't reach the rig helper at ${base}.\nCheck that:\n• the helper is running on your rig (npx github:redcommand025/lmstudio-web)\n• its tunnel is running (cloudflared tunnel --url http://localhost:8765) and the URL is current\n• this site's address is in the helper's allowed origins (default: ${location.origin})`);
    }
    if (res.status === 401) throw new HelperError("The helper rejected the token. Copy the token the helper printed (or run it with --print-token).");
    if (res.status === 403) throw new HelperError(`The helper blocked this site's origin (${location.origin}). Start it with --origin ${location.origin}`);
    if (res.status === 429) throw new HelperError("Too many failed token attempts; wait a minute.");
    return res;
  }
  async function helperJson(path, opts = {}, override) {
    // JSON API calls get a timeout (tool execution streams use helperFetch directly, without one).
    const res = await helperFetch(path, { timeout: path.startsWith("/api/mcp") ? 180000 : 15000, ...opts }, override);
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new HelperError(j.error || `Helper error ${res.status}`);
    return j;
  }

  async function connectHelper(quiet = false) {
    if (!helperBase()) { A.helperOk = false; A.tools = []; A.info = null; renderHelperStatus(); return false; }
    try {
      const [info, tools] = await Promise.all([helperJson("/api/info"), helperJson("/api/tools")]);
      A.info = info; A.tools = tools.tools || []; A.helperOk = true;
      scanWorkspaceHints();
    } catch (e) {
      A.helperOk = false;
      A.workspaceHints = { extensions: [], contains: [] };
      if (!quiet) toast(e.message, true);
    }
    renderHelperStatus();
    return A.helperOk;
  }
  function renderHelperStatus() {
    const btn = $("#helper-status");
    const enabled = activeTools().length;
    btn.querySelector(".dot").className = "dot " + (A.helperOk ? "green" : helperBase() ? "red" : "");
    btn.querySelector(".label").innerHTML = A.helperOk ? `Helper<span class="hs-count"> · ${enabled} tools</span>` : helperBase() ? "Helper offline" : "Connect helper";
    btn.title = A.helperOk ? `Helper · ${enabled} tools` : btn.querySelector(".label").textContent;
  }

  // ---------- Tools ----------
  function activeTools() {
    const off = new Set(prefs().disabledTools);
    return A.tools.filter((t) => !off.has(t.name));
  }
  // Long chats: search_history / read_history (always) and remember / forget (when memory is on for this task) run
  // wherever the loop runs (the rig, or this tab), not through the helper's tool API.
  function contextTools(ctx = A.cur) {
    const LC = window.LMWLong, C = window.LMWContext;
    if (!LC || !C || ctx?._noCtxTools) return [];
    return C.helperStyleDefs(LC.agentToolNames(ctx)); // LoRA catalog no longer injected into tool descriptions
  }
  function toolsForMode(ctx = A.cur) {
    const t = [...activeTools(), ...contextTools(ctx)];
    return A.planAct === "plan" ? t.filter((x) => x.readOnly) : t;
  }
  function cleanSchema(schema) {
    const s = JSON.parse(JSON.stringify(schema || { type: "object", properties: {} }));
    delete s.$schema;
    if (!s.type) s.type = "object";
    if (s.type === "object" && !s.properties) s.properties = {};
    return s;
  }
  function openAiTools(ctx = A.cur) {
    return toolsForMode(ctx).map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: cleanSchema(t.parameters) } }));
  }
  const toolDef = (name) => (window.LMWContext?.isContextTool(name) ? window.LMWContext.helperStyleDefs([name])[0] : A.tools.find((t) => t.name === name));
  function category(t) {
    if (!t) return "unknown";
    if (t.source === "mcp") return "mcp";
    if (t.name === "run_command") return "command";
    if (t.name === "write_file" || t.name === "edit_file") return "edit";
    if (t.name.startsWith("browser_")) return "browser";
    return t.readOnly ? "read" : "other";
  }
  function isAutoApproved(t, danger) {
    if (danger?.length) return false;
    const ap = prefs().autoApprove;
    if (ap.all) return true;
    if (!t) return false;
    if (ap.tools.includes(t.name) || t.autoApprove) return true;
    if (t.name === "save_memory" || t.name === "forget_memory") return ap.memory !== false;
    const c = category(t);
    if (t.readOnly && ap.readOnly) return true;
    if (c === "edit" && ap.edits) return true;
    if (c === "command" && ap.commands) return true;
    if (c === "browser" && ap.browser) return true;
    if (c === "mcp" && ap.mcp) return true;
    return false;
  }

  // ---------- Prompt ----------
  // ---------- Skills (guides injected into the system prompt) ----------
  const SKILL_CACHE_V = "20261201b";
  const builtinSkills = () => (window.SKILLS_CATALOG || []).map((s) => ({ ...s }));
  let skillBodies = new Map(); // id -> { body, tokens }
  function customSkillList() { return Array.isArray(prefs().customSkills) ? prefs().customSkills : []; }
  function allSkills() {
    const customs = customSkillList().map((s) => ({
      ...s,
      custom: true,
      auto: s.auto || { keywords: s.keywords || [], extensions: [], contains: [] },
    }));
    return [...builtinSkills(), ...customs];
  }
  function skillById(id) { return allSkills().find((s) => s.id === id); }
  function tokensOf(s) {
    const cached = skillBodies.get(s.id);
    if (cached?.tokens) return cached.tokens;
    const body = cached?.body || s.body || "";
    return body ? Math.round(body.length / 4) : (s.tokens || 0);
  }
  function skillBody(s) { return (skillBodies.get(s.id)?.body) || s.body || ""; }
  async function ensureSkillBodies() {
    const pending = [];
    for (const s of allSkills()) {
      if (skillBodies.has(s.id) || s.body) {
        if (s.body && !skillBodies.has(s.id)) skillBodies.set(s.id, { body: s.body, tokens: Math.round(s.body.length / 4) });
        continue;
      }
      if (!s.file) continue;
      pending.push((async () => {
        try {
          const url = s.file + (s.file.includes("?") ? "" : "?v=" + SKILL_CACHE_V);
          const res = await fetch(url);
          if (!res.ok) return;
          const body = await res.text();
          skillBodies.set(s.id, { body, tokens: Math.round(body.length / 4) });
        } catch { /* leave unloaded; prompt simply omits it */ }
      })());
    }
    if (pending.length) await Promise.all(pending);
  }
  function skillMode(id, ctx = A.cur) {
    const overrides = ctx?.skillOverrides || (ctx?.id && state.conversations.find((c) => c.id === ctx.id)?.agent_settings?.skills) || {};
    const o = overrides[id];
    if (o === "on" || o === "off" || o === "auto") return o;
    const g = prefs().skills?.[id];
    if (g === "on" || g === "off" || g === "auto") return g;
    return skillById(id)?.custom ? "on" : "auto";
  }
  function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
  function keywordHit(text, k) {
    const low = String(k).toLowerCase();
    if (!low) return false;
    if (low.length <= 3) return new RegExp("(^|[^a-z0-9])" + escapeRe(low) + "([^a-z0-9]|$)", "i").test(text);
    return text.includes(low);
  }
  function skillMatchReason(skill, ctx = A.cur) {
    const auto = skill.auto || {};
    const text = [
      ...(ctx?.history || []).filter((m) => m.role === "user").map((m) => m.content || ""),
      ctx?.pendingText || "",
    ].join("\n").toLowerCase();
    const words = [...(auto.keywords || []), ...(auto.wordKeywords || [])];
    const hit = words.find((k) => keywordHit(text, k));
    if (hit) return `your message mentioned “${hit}”`;
    const hints = A.workspaceHints || { extensions: [], contains: [], names: [], dirs: [] };
    const names = (hints.names || []).map((n) => n.toLowerCase());
    const dirs = (hints.dirs || []).map((d) => d.toLowerCase());
    const named = (auto.files || []).find((f) => names.includes(String(f).toLowerCase()));
    if (named) return `the workspace has ${named}`;
    const fileAny = auto.fileAny || [];
    const dirAny = auto.dirAny || [];
    if (fileAny.length && dirAny.length && fileAny.some((f) => names.includes(String(f).toLowerCase())) && dirAny.some((d) => dirs.includes(String(d).toLowerCase()))) {
      return "the workspace looks like a Degrees of Lewdity tree (compile script + game/)";
    }
    const ext = (auto.extensions || []).find((e) => (hints.extensions || []).includes(e.toLowerCase()));
    if (ext) return `the workspace has ${ext} files`;
    const needle = (auto.contains || []).find((c) => (hints.contains || []).includes(c));
    if (needle) return `the workspace contains ${needle}`;
    return null;
  }
  function alsoPulledIn(skill, ctx = A.cur) {
    if (skillMode(skill.id, ctx) === "off") return null;
    for (const other of allSkills()) {
      if (other.id === skill.id) continue;
      if (!((other.alsoEnable || []).includes(skill.id))) continue;
      const mode = skillMode(other.id, ctx);
      if (mode === "off") continue;
      if (mode === "on" || skillMatchReason(other, ctx)) return other.name;
    }
    return null;
  }
  function skillIsActive(s, ctx = A.cur) {
    const mode = skillMode(s.id, ctx);
    if (mode === "off") return false;
    if (mode === "on") return true;
    return !!skillMatchReason(s, ctx) || !!alsoPulledIn(s, ctx);
  }
  function activeSkills(ctx = A.cur) {
    return allSkills().filter((s) => skillIsActive(s, ctx) && skillBody(s).trim());
  }
  async function scanWorkspaceHints() {
    if (!A.helperOk) { A.workspaceHints = { extensions: [], contains: [], names: [], dirs: [] }; return; }
    try {
      const data = await helperJson("/api/workspace-scan", { timeout: 8000 });
      A.workspaceHints = {
        extensions: (data.extensions || []).map((e) => String(e).toLowerCase()),
        contains: data.contains || [],
        names: data.names || [],
        dirs: data.dirs || [],
        filesScanned: data.filesScanned || 0,
      };
    } catch { /* older helper has no scan endpoint */ }
  }

  function systemPrompt(protocol, ctx = A.cur) {
    const p = prefs();
    const info = A.info || {};
    const roots = info.workspaceRoots || [];
    const lines = [
      "You are an expert autonomous software engineer and computer agent, similar to Cline. You work on the user's own computer (\"the rig\") through tools, running on a local model in LM Studio.",
      "",
      "ENVIRONMENT",
      `- OS: ${info.os || "unknown"}; shell: ${info.shell || "unknown"}`,
      `- Workspace folder(s): ${roots.join(", ") || "unknown"}. Relative paths resolve against ${roots[0] || "the first workspace folder"}.${info.allowOutsideWorkspace ? " Paths outside the workspace are allowed." : " File tools cannot access paths outside the workspace."}`,
      `- Current date: ${new Date().toDateString()}`,
      "",
      "HOW TO WORK",
      "- Break the task into steps and use tools to gather facts before acting. Do not guess file contents: read them.",
      "- Call one tool at a time (or a few independent read-only ones), then wait for the result before continuing.",
      "- Prefer edit_file (exact search/replace) for changes to existing files; use write_file for new files. Read a file before editing it.",
      "- For commands: avoid interactive prompts (use flags like -y), never start servers that run forever in the foreground, and keep output small.",
      "- If a tool fails, read the error, adjust, and retry differently. If you need information only the user has, ask a clear question and stop.",
      "- The user approves risky actions; if they reject one, don't retry the same thing; ask what they'd prefer.",
      "- When the task is complete, reply with a short summary of what you did and how to verify it, without calling any tool.",
      "",
    ];
    if (A.planAct === "plan") {
      lines.push("MODE: PLAN", "You are in PLAN mode. Only read-only tools are available. Explore the workspace as needed, then present a concise, numbered implementation plan and any questions. Do NOT modify files or run commands that change anything. End by asking the user to review the plan and switch to Act mode.", "");
    } else {
      lines.push("MODE: ACT", "You are in ACT mode: carry out the task using the tools.", "");
    }
    for (const r of info.rules || []) lines.push(`PROJECT RULES (${r.file})`, r.content.trim(), "");
    if (p.instructions?.trim()) lines.push("USER'S CUSTOM INSTRUCTIONS", p.instructions.trim(), "");
    const skills = activeSkills(ctx);
    if (skills.length) {
      lines.push("SKILLS", "Follow these specialized guides when they apply to the current task.", "");
      for (const sk of skills) lines.push(`### ${sk.name}`, skillBody(sk).trim(), "");
    }
    if (protocol === "xml") {
      lines.push(
        "TOOLS",
        "You call tools by writing a tool call block in your reply, exactly in this format (JSON inside the tags):",
        "<tool_call>",
        '{"name": "tool_name", "arguments": {"param": "value"}}',
        "</tool_call>",
        "Write at most one tool call per reply, put it at the end, and then STOP and wait. The result will come back in a <tool_result> block. If you don't need a tool, just answer normally.",
        "",
        "Available tools:"
      );
      for (const t of toolsForMode(ctx)) lines.push(`## ${t.name}\n${t.description}\nParameters (JSON Schema): ${JSON.stringify(cleanSchema(t.parameters))}`);
    }
    return lines.join("\n");
  }

  // Build the OpenAI messages array from stored history.
  function buildMessages(ctx, protocol) {
    const b = ctx.ctxBuild, C = window.LMWContext;
    const out = [{ role: "system", content: b && C ? C.composeSystem(systemPrompt(protocol, ctx), b.memText, C.summaryBlock(b.cpInfo)) : systemPrompt(protocol, ctx) }];
    const R = window.LMWRecover;
    const replay = !!R && protocol === "native" && prefs().protocol === "auto" && R.isGptOss(ctx.model);
    const limit = prefs().toolOutputLimit || 12000;
    const clip = (s) => (s && s.length > limit ? s.slice(0, limit / 2) + `\n…[${s.length - limit} chars truncated]…\n` + s.slice(-limit / 2) : s || "");
    const h = b && C ? C.withLeadingUser(b.list) : ctx.history;
    for (let i = 0; i < h.length; i++) {
      const m = h[i];
      if (m.role === "user") out.push({ role: "user", content: m.content });
      else if (m.role === "assistant") {
        const calls = m.tool_calls || [];
        if (protocol === "xml") {
          let content = L.stripThink(m.content || "");
          if (calls.length && !/<tool_call>/.test(content)) content += calls.map((c) => `\n<tool_call>\n${JSON.stringify({ name: c.function.name, arguments: safeParse(c.function.arguments) ?? c.function.arguments })}\n</tool_call>`).join("");
          out.push({ role: "assistant", content });
          for (const c of calls) {
            const r = h.slice(i + 1).find((x) => x.role === "tool" && x.tool_call_id === c.id);
            out.push({ role: "user", content: `<tool_result name="${c.function.name}">\n${clip(r ? r.content : "Tool call was cancelled.")}\n</tool_result>` });
          }
        } else {
          const msg = { role: "assistant", content: L.stripThink(m.content || "") || (calls.length ? "" : "(no response)") };
          if (calls.length) msg.tool_calls = calls.map((c) => ({ id: c.id, type: "function", function: { name: c.function.name, arguments: c.function.arguments || "{}" } }));
          out.push(calls.length && replay ? R.withReplayReasoning(msg, m.content) : msg);
          for (const c of calls) {
            const r = h.slice(i + 1).find((x) => x.role === "tool" && x.tool_call_id === c.id);
            out.push({ role: "tool", tool_call_id: c.id, content: clip(r ? r.content : "Tool call was cancelled.") });
          }
        }
      }
    }
    return out;
  }
  function safeParse(s) { try { return typeof s === "string" ? JSON.parse(s || "{}") : s; } catch { return undefined; } }

  // Parse text-tag tool calls (also catches models that emit Hermes/Qwen-style tags in content).
  function parseXmlCalls(text) {
    const calls = [];
    const re = /<tool_call>\s*([\s\S]*?)\s*(<\/tool_call>|$)/g;
    let m;
    const body = L.stripThink(text);
    while ((m = re.exec(body))) {
      if (!m[1].trim()) continue;
      let raw = m[1].trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
      const j = safeParse(raw);
      if (j && j.name) calls.push({ id: "call_" + Math.random().toString(36).slice(2, 10), type: "function", function: { name: j.name, arguments: JSON.stringify(j.arguments ?? j.parameters ?? {}) } });
      else calls.push({ id: "call_" + Math.random().toString(36).slice(2, 10), type: "function", function: { name: "__invalid__", arguments: raw } });
      if (!m[0].length) break;
    }
    return calls;
  }

  // ---------- Model call (streaming) ----------
  // LM Studio sometimes can't parse the model's own output ("does not match the expected peg-native format"). Retry the same
  // step silently (nothing from a failed try was saved; tool approvals only happen after a step completes), then in Auto mode
  // switch this run to text-tag tools and remember that for the model. `onReset` clears what the failed try had shown.
  async function callModel(ctx, onUpdate, onReset = () => {}) {
    const R = window.LMWRecover, p = prefs(), t0 = Number(state.settings.temperature ?? 0.7);
    const canText = p.protocol === "auto" && !textModeFor(ctx) && openAiTools(ctx).length > 0;
    const plan = [{ temp: t0 }, { temp: R.retryTemp(t0, 1) }, canText ? { temp: R.retryTemp(t0, 2), text: true } : { temp: R.retryTemp(t0, 2), dropEffort: true }];
    for (let i = 0; i < plan.length; i++) {
      const a = plan[i];
      if (i > 0) { onReset(a.text ? R.TEXT_NOTE : R.NOTE); L.noteRunEvent(ctx, { type: "retry", data: { attempt: i, reset: true, textMode: !!a.text, text: a.text ? R.TEXT_NOTE : R.NOTE } }); }
      try {
        const resp = await callModelOnce(ctx, onUpdate, a);
        if (a.text) { ctx.textMode = true; rememberTextTools(ctx.model, true); noticeRow(ctx, `<span>Switched <b>${esc(ctx.model || "this model")}</b> to text-mode tool calling (LM Studio couldn't read its native tool calls). You can change this in Agent settings → Instructions → Tool calling.</span>`); }
        return resp;
      } catch (e) {
        if (!e.peg || e.name === "AbortError" || ctx.stopRequested) throw e;
        console.warn(`[LMStudio-Web] attempt ${i + 1}/${plan.length} hit LM Studio's output-format error:`, String(e.raw || e.message).slice(0, 300));
        if (i === plan.length - 1) throw Object.assign(new Error(R.AGENT_MSG), { friendly: true });
      }
    }
  }
  async function callModelOnce(ctx, onUpdate, att = {}) {
    const p = prefs(), R = window.LMWRecover;
    const protocol = textModeFor(ctx) || att.text ? "xml" : "native";
    const body = {
      model: ctx.model,
      messages: buildMessages(ctx, protocol),
      stream: true,
      stream_options: { include_usage: true },
      temperature: att.temp ?? Number(state.settings.temperature ?? 0.7),
    };
    const tools = openAiTools(ctx);
    if (protocol === "native" && tools.length) { body.tools = tools; body.tool_choice = "auto"; }
    const ctrl = new AbortController();
    ctx.abort = ctrl;
    if (ctx.stopRequested) ctrl.abort();
    const doFetch = (b) => window.LMWModels ? window.LMWModels.chatFetch(b, ctrl.signal, att.dropEffort ? null : ctx.effortReq) : L.rigFetch("/v1/chat/completions", { method: "POST", body: JSON.stringify(b), signal: ctrl.signal });
    L.notePrompt?.(ctx, [...body.messages, ...(body.tools || [])], ctx.model);
    let res = await doFetch(body);
    if (!res.ok) {
      const em = await L.readError(res);
      // Rejected the replayed reasoning fields (gpt-oss only)? Send the same request without them.
      const lighter = res.status >= 400 && res.status < 500 && /reasoning|unknown|unrecogni|additional|unexpected|invalid/i.test(em) ? R.stripReplayReasoning(body) : null;
      if (lighter) { res = await doFetch(lighter); if (!res.ok) { const em2 = await L.readError(res); if (R.isPeg(em2)) throw R.pegError(em2); throw new Error(`The model returned an error: ${em2}`); } }
      else { if (R.isPeg(em)) throw R.pegError(em); throw new Error(`The model returned an error: ${em}`); }
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "", content = "", reasoning = "", usage = null;
    const calls = [];
    const promptChars = JSON.stringify(body.messages).length + JSON.stringify(body.tools || []).length;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") continue;
        const j = safeParse(data);
        if (!j) { if (data[0] !== "{" && R.isPeg(data)) throw R.pegError(data); continue; }
        const inBand = j.error || (Number(j.code) >= 400 && j.message ? j : null);
        if (inBand) { const raw = JSON.stringify(inBand); if (R.isPeg(raw)) throw R.pegError(raw); throw new Error(inBand.message || String(inBand)); }
        if (j.usage) usage = j.usage;
        const d = j.choices?.[0]?.delta || {};
        if (d.reasoning_content || d.reasoning) reasoning += d.reasoning_content || d.reasoning;
        if (d.content) content += d.content;
        for (const tc of d.tool_calls || []) {
          const i = tc.index ?? calls.length;
          calls[i] ||= { id: tc.id || "call_" + Math.random().toString(36).slice(2, 10), type: "function", function: { name: "", arguments: "" } };
          if (tc.id) calls[i].id = tc.id;
          if (tc.function?.name) calls[i].function.name += tc.function.name;
          if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;
        }
        onUpdate({ content, reasoning, calls });
      }
    }
    ctx.abort = null;
    let toolCalls = calls.filter(Boolean);
    if (!toolCalls.length && p.protocol !== "native" && /<tool_call>/.test(content)) toolCalls = parseXmlCalls(content);
    if (!usage) usage = { prompt_tokens: Math.round(promptChars / 4), completion_tokens: Math.round((content.length + reasoning.length) / 4), estimated: true };
    ctx.lastUsage = usage;
    renderUsage(ctx);
    const full = (reasoning ? `<think>${reasoning}</think>\n\n` : "") + content;
    return { content: full, toolCalls };
  }

  function renderUsage(ctx = A.cur) {
    if (state.mode !== "agent" || ctx !== A.cur) return;
    const u = ctx.lastUsage;
    if (!u) {
      if (window.LMWLong && ctx.history.length) return window.LMWLong.estimateAgent(ctx, systemPrompt(prefs().protocol === "xml" ? "xml" : "native", ctx));
      return L.setUsage(ctx.history.length ? L.estimateTokens(ctx.history, systemPrompt(prefs().protocol, ctx)) : 0, ctx.history.length > 0);
    }
    L.setUsage((u.prompt_tokens || 0) + (u.completion_tokens || 0), !!u.estimated);
  }

  // ---------- Tool execution ----------
  async function previewTool(name, args) {
    const t = toolDef(name);
    if (!t || t.source !== "builtin") return { ok: true, danger: [] };
    try { return await helperJson("/api/tools/preview", { method: "POST", body: JSON.stringify({ name, arguments: args }) }); }
    catch (e) { return { ok: false, error: e.message, danger: [] }; }
  }
  async function executeTool(ctx, name, args, onOutput) {
    if (window.LMWContext?.isContextTool(name) && window.LMWLong) {
      const t0 = Date.now();
      const r = await window.LMWLong.execTool(ctx.id, ctx.history, name, args);
      return { ok: r.ok, content: r.content, display: r.image ? { aiimage: r.image } : undefined, ms: Date.now() - t0 };
    }
    const id = crypto.randomUUID();
    const ctrl = new AbortController();
    ctx.abort = ctrl;
    if (ctx.stopRequested) ctrl.abort();
    try {
      const res = await helperFetch("/api/tools/call", { method: "POST", body: JSON.stringify({ name, arguments: args, id }), signal: ctrl.signal });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Helper error ${res.status}`);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "", result = null;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          const ev = safeParse(line);
          if (!ev) continue;
          if (ev.type === "output") onOutput(ev.data);
          if (ev.type === "result") result = ev;
        }
      }
      return result || { ok: false, content: "Error: the helper closed the connection without a result." };
    } catch (e) {
      if (e.name === "AbortError") {
        helperFetch("/api/tools/abort", { method: "POST", body: JSON.stringify({ id }) }).catch(() => {});
        return { ok: false, content: "Stopped by the user.", stopped: true };
      }
      return { ok: false, content: `Error: ${e.message}` };
    } finally { ctx.abort = null; }
  }

  // ---------- Rendering ----------
  function clearView() { A.cur.pane.replaceChildren(); }
  function setEmpty() {
    const empty = $("#empty");
    if (state.mode !== "agent") return;
    show(empty, A.cur.history.length === 0 && !A.cur.pane.childElementCount);
    empty.querySelector("h1").textContent = "What should the agent do?";
    const hint = $("#empty-hint");
    if (!helperBase()) hint.innerHTML = `Agent mode needs the rig helper running on your computer. <button class="link inline-link" id="empty-connect">Set it up →</button>`;
    else if (!A.helperOk) hint.innerHTML = `The rig helper isn't reachable. <button class="link inline-link" id="empty-connect">Check connection →</button>`;
    else hint.textContent = `${activeTools().length} tools ready · workspace ${A.info?.workspaceRoots?.[0] || ""} · ${A.planAct === "plan" ? "Plan mode (read-only)" : "Act mode"}`;
    $("#empty-connect")?.addEventListener("click", () => openAgentSettings("connection"));
  }
  // Only scroll when this task is the one on screen; never interrupt a user reading older messages.
  function scrollDown(ctx, force) {
    if (!L.isShown(ctx.pane)) return;
    if (force === "pin") L.pinBottom?.(ctx.pane);
    else if (force === "jump") L.jumpToBottom?.({ instant: true });
    else L.followIfAtBottom?.(ctx.pane);
  }

  function userRow(text, msg) {
    const row = document.createElement("div");
    row.className = "row user";
    if (msg) row._msg = msg;
    row.innerHTML = `<div class="bubble"></div>`;
    const b = row.querySelector(".bubble");
    const atts = Array.isArray(msg?.meta?.attachments) ? msg.meta.attachments : [];
    if (atts.length) {
      const wrap = document.createElement("div");
      wrap.className = "user-attachments";
      for (const a of atts) {
        const chip = document.createElement("span");
        chip.className = "user-att-chip";
        chip.innerHTML = a.kind === "ref"
          ? '<span aria-hidden="true">🖼</span><span>' + esc(a.label || a.refId || "Image") + '</span>'
          : '<span aria-hidden="true">📄</span><span>' + esc(a.name || "file") + '</span>';
        wrap.appendChild(chip);
      }
      b.appendChild(wrap);
    }
    const txt = document.createElement("div");
    txt.className = "user-text";
    txt.textContent = msg?.meta?.displayText != null ? msg.meta.displayText : text;
    b.appendChild(txt);
    return row;
  }
  function assistantRow() {
    const row = document.createElement("div");
    row.className = "row assistant agent-row";
    row.innerHTML = `<div class="avatar">AI</div><div class="bubble"><div class="md"></div><div class="calls"></div></div>`;
    return row;
  }
  function setAssistantText(row, text, streaming) {
    const md = row.querySelector(".md");
    // Hide raw tool-call tags from the visible text.
    const visible = text.replace(/<tool_call>[\s\S]*?(<\/tool_call>|$)/g, "").trim();
    if (L.chatView) L.chatView.paintAssistant(row, { content: visible }, !!streaming);
    else md.innerHTML = visible ? L.renderMarkdown(visible) : "";
    md.classList.toggle("cursor", !!streaming);
    if (!streaming) L.decorateCode(row);
  }

  function summarizeArgs(name, args) {
    if (!args || typeof args !== "object") return "";
    if (name === "run_command") return args.command || "";
    if (args.path) return args.path + (args.pattern ? `  /${args.pattern}/` : "");
    if (args.url) return args.url;
    if (args.pattern) return args.pattern;
    const first = Object.values(args).find((v) => typeof v === "string");
    return first ? first.slice(0, 120) : "";
  }
  const ICONS = { read: "📄", edit: "✏️", command: "⌨️", browser: "🌐", mcp: "🔌", other: "🛠", unknown: "❓" };
  function renderDiff(diff) {
    const lines = diff.split("\n").filter((l) => !/^(Index:|====)/.test(l));
    return `<pre class="diff">${lines.map((l) => {
      const cls = l.startsWith("+++") || l.startsWith("---") ? "dh" : l.startsWith("+") ? "da" : l.startsWith("-") ? "dd" : l.startsWith("@@") ? "dhunk" : "";
      return `<span class="${cls}">${esc(l)}</span>`;
    }).join("")}</pre>`;
  }

  const MEM_TOOLS = new Set(["save_memory", "recall_memory", "forget_memory", "remember", "forget"]);
  const SUB_TOOLS = new Set(["spawn_subtask", "check_subtask"]);

  function renderChecklistCard(host, cl) {
    if (!cl || !Array.isArray(cl.tasks)) return;
    const total = cl.total || cl.tasks.length || 0;
    const done = cl.done ?? cl.tasks.filter((t) => t.status === "done").length;
    const pct = total ? Math.round((done / total) * 100) : 0;
    const icons = { pending: "○", in_progress: "◐", done: "✓", blocked: "!" };
    const card = document.createElement("div");
    card.className = "task-checklist-card";
    card.innerHTML = `
      <div class="cl-head" role="button" tabindex="0" aria-expanded="true">
        <span class="cl-ico" aria-hidden="true">☑</span>
        <span class="cl-title">${esc(cl.title || "Task checklist")}</span>
        <span class="cl-prog">${done}/${total}</span>
        <span class="cl-chev" aria-hidden="true">▾</span>
      </div>
      <div class="cl-bar"><span style="width:${pct}%"></span></div>
      <ul class="cl-items">
        ${cl.tasks.map((t) => `<li class="cl-item st-${esc(t.status || "pending")}"><span class="cl-st" aria-label="${esc(t.status || "pending")}">${icons[t.status] || "○"}</span><span class="cl-txt">${esc(t.title || "")}${t.note ? `<span class="cl-note"> — ${esc(t.note)}</span>` : ""}</span></li>`).join("")}
      </ul>`;
    const head = card.querySelector(".cl-head");
    const toggle = () => {
      const collapsed = card.classList.toggle("collapsed");
      head.setAttribute("aria-expanded", String(!collapsed));
    };
    head.addEventListener("click", toggle);
    head.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
    host.replaceChildren(card);
  }

  function renderSubtaskCard(host, sub) {
    if (!sub || !sub.id) return;
    const card = document.createElement("div");
    card.className = "subtask-card st-" + (sub.status || "running");
    const fmtDur = (ms) => {
      const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
      return s < 60 ? s + "s" : Math.floor(s / 60) + "m " + String(s % 60).padStart(2, "0") + "s";
    };
    const paint = (st) => {
      card.className = "subtask-card st-" + (st.status || "running");
      const isRun = st.status === "running";
      card.innerHTML = `
        <div class="sub-head">
          <span class="sub-dot ${isRun ? "pulse" : ""}" aria-hidden="true"></span>
          <span class="sub-title">${esc(st.title || "Sub-task")}</span>
          <span class="sub-tag">${st.readOnly !== false ? "read-only" : "rw"}</span>
          <span class="sub-dur">${fmtDur(st.durationMs || (Date.now() - (st.startedAt || Date.now())))}</span>
          <span class="badge ${st.status === "done" ? "done" : st.status === "error" ? "error" : isRun ? "running" : "cancelled"}">${esc(st.status || "running")}</span>
          ${isRun ? '<button type="button" class="btn xs danger sub-stop">Stop</button>' : ""}
          ${st.summary ? '<button type="button" class="link sub-toggle">summary</button>' : ""}
        </div>
        ${st.summary ? `<div class="sub-body ${isRun ? "hidden" : ""}"><pre class="sub-sum">${esc(st.summary)}</pre></div>` : ""}`;
      const stopBtn = card.querySelector(".sub-stop");
      if (stopBtn) stopBtn.addEventListener("click", async () => {
        stopBtn.disabled = true;
        try { await helperJson(`/api/subtasks/${encodeURIComponent(st.id)}/stop`, { method: "POST" }); } catch {}
      });
      const tog = card.querySelector(".sub-toggle");
      if (tog) tog.addEventListener("click", () => card.querySelector(".sub-body")?.classList.toggle("hidden"));
    };
    paint(sub);
    host.replaceChildren(card);
    if (sub.status === "running" && helperBase()) {
      const pollMs = (window.LMWNet?.isUltraLowData?.() || L.isUltraLowData?.()) ? 6000 : (window.LMWNet?.isLowData?.() || L.isLowData?.()) ? 4000 : 2000;
      const timer = setInterval(async () => {
        if (!card.isConnected) { clearInterval(timer); return; }
        try {
          const r = await helperJson(`/api/subtasks/${encodeURIComponent(sub.id)}`, { timeout: 8000 });
          if (r?.subtask) {
            paint(r.subtask);
            if (r.subtask.status !== "running") clearInterval(timer);
          }
        } catch { clearInterval(timer); }
      }, pollMs);
    }
  }

  function renderBrowserShot(host, image) {
    const isUltra = !!(window.LMWNet?.isUltraLowData?.() || L.isUltraLowData?.());
    const isLow = !!(window.LMWNet?.isLowData?.() || L.isLowData?.());
    const tapToLoad = isUltra || isLow;
    if (image.data && typeof image.data === "string" && /^[A-Za-z0-9+/=\s]+$/.test(image.data)) {
      const mime = /^image\/[a-z0-9.+-]+$/i.test(image.mime || "") ? image.mime : "image/jpeg";
      const showInline = () => {
        const img = document.createElement("img");
        img.alt = "Browser screenshot";
        img.className = "tc-shot-img";
        img.src = `data:${mime};base64,${image.data.replace(/\s+/g, "")}`;
        host.replaceChildren(img);
      };
      if (tapToLoad) {
        const kb = Math.max(1, Math.round((image.data.length * 0.75) / 1024));
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn sm tc-load-shot";
        btn.textContent = `📷 Load screenshot (~${kb} KB)`;
        btn.addEventListener("click", showInline, { once: true });
        host.replaceChildren(btn);
      } else showInline();
      return;
    }
    if (image.ref && typeof image.ref === "string" && /^\/api\/runs\/[\w-]{8,64}\/blob\/\d{1,5}$/.test(image.ref)) {
      const ref = image.ref;
      const kb = Math.round((Number(image.bytes) || 0) / 1024);
      const load = async (full = false) => {
        const w = full ? 0 : (isUltra ? 480 : isLow ? 768 : 960);
        const q = full ? 88 : (isUltra ? 68 : 76);
        const url = full ? ref : `${ref}?w=${w}&q=${q}&fmt=pjpeg`;
        host.innerHTML = `<div class="muted small">Loading screenshot…</div>`;
        try {
          const headers = {};
          const vs = window.LMWComfy?.vaultSession?.() || "";
          if (vs) headers["X-LMW-Vault"] = vs;
          const res = await helperFetch(url, { headers, timeout: 60000 });
          if (res.status === 423) {
            host.innerHTML = `<div class="tc-shot-locked">🔒 Unlock Privacy Lock to view this screenshot.</div>`;
            return;
          }
          if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || "HTTP " + res.status);
          const blob = await res.blob();
          const wrap = document.createElement("div");
          wrap.className = "tc-img-wrap";
          const img = document.createElement("img");
          img.alt = "Browser screenshot";
          img.className = "tc-shot-img tc-img-blur";
          img.onload = () => img.classList.remove("tc-img-blur");
          img.src = URL.createObjectURL(blob);
          wrap.appendChild(img);
          if (!full) {
            const bar = document.createElement("div");
            bar.className = "tc-img-bar";
            const sz = Math.max(1, Math.round(blob.size / 1024));
            bar.innerHTML = `<span class="muted small">Progressive preview (${sz} KB)</span><span class="spacer"></span><button type="button" class="link tc-full-shot">Load full${kb ? ` (${kb} KB)` : ""}</button>`;
            bar.querySelector(".tc-full-shot").addEventListener("click", () => load(true), { once: true });
            wrap.appendChild(bar);
          }
          host.replaceChildren(wrap);
        } catch (e) {
          host.innerHTML = `<div class="muted small">Screenshot not available (${esc(e.message || "the rig no longer has it")}).</div>`;
        }
      };
      if (tapToLoad || (kb && kb > 300)) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "btn sm tc-load-shot";
        b.textContent = `📷 Load screenshot${kb ? ` (${kb} KB)` : ""}${isUltra ? " · 600 kbps preview" : isLow ? " · Low Data" : ""}`;
        b.addEventListener("click", () => load(false), { once: true });
        host.replaceChildren(b);
      } else {
        load(false);
      }
    }
  }

  function toolCard(call, argsObj) {
    const name = call.function.name;
    const t = toolDef(name);
    const cat = category(t);
    const el = document.createElement("div");
    el.className = "tool-card" + (name === "plan_tasks" ? " tc-checklist" : MEM_TOOLS.has(name) ? " mem-pill" : SUB_TOOLS.has(name) ? " tc-subtask" : "");
    el.innerHTML = `
      <div class="tc-head">
        <span class="tc-ico">${ICONS[cat] || "🛠"}</span>
        <span class="tc-name">${esc(t?.source === "mcp" ? `${t.server} › ${t.mcpName}` : name)}</span>
        <span class="tc-sum">${esc(summarizeArgs(name, argsObj))}</span>
        <span class="tc-status badge">queued</span>
        <button class="tc-toggle link" type="button">details</button>
      </div>
      <div class="tc-warn hidden"></div>
      <div class="tc-diff"></div>
      <div class="tc-body hidden">
        <div class="tc-label">Arguments</div>
        <pre class="tc-args">${esc(JSON.stringify(argsObj ?? call.function.arguments, null, 2))}</pre>
      </div>
      <div class="tc-out-wrap hidden"><div class="tc-label">Output</div><pre class="tc-out"></pre></div>
      <div class="tc-special"></div>
      <div class="tc-img"></div>
      <div class="tc-approve hidden">
        <span class="muted small">Allow this action?</span>
        <span class="spacer"></span>
        <label class="check small"><input type="checkbox" class="tc-always" /> Always allow ${esc(name.length > 28 ? name.slice(0, 28) + "…" : name)}</label>
        <button class="btn sm danger tc-reject" type="button">Reject</button>
        <button class="btn sm primary tc-ok" type="button">Approve</button>
      </div>`;
    el.querySelector(".tc-toggle").addEventListener("click", () => {
      el.querySelector(".tc-body").classList.toggle("hidden");
      if (el.querySelector(".tc-out").textContent) el.querySelector(".tc-out-wrap").classList.remove("hidden");
    });
    return el;
  }
  function setCardStatus(el, status, label) {
    const b = el.querySelector(".tc-status");
    b.className = "tc-status badge " + status;
    b.textContent = label || status;
    el.dataset.status = status;
  }
  function setCardOutput(el, text, display, isError) {
    const out = el.querySelector(".tc-out");
    out.textContent = text.length > 20000 ? text.slice(0, 10000) + "\n…\n" + text.slice(-10000) : text;
    out.classList.toggle("err-text", !!isError);
    const showOut = !display?.diff || isError;
    el.querySelector(".tc-out-wrap").classList.toggle("hidden", !showOut || !text);
    if (display?.diff) el.querySelector(".tc-diff").innerHTML = renderDiff(display.diff);
    renderSignInHelp(el, text);
    if (display?.checklist) {
      renderChecklistCard(el.querySelector(".tc-special"), display.checklist);
      el.querySelector(".tc-out-wrap").classList.add("hidden");
    }
    if (display?.subtask) {
      renderSubtaskCard(el.querySelector(".tc-special"), display.subtask);
      el.querySelector(".tc-out-wrap").classList.add("hidden");
    }
    if (el.classList.contains("mem-pill") && !isError) {
      el.querySelector(".tc-out-wrap").classList.add("hidden");
    }
    if (display?.image) {
      renderBrowserShot(el.querySelector(".tc-img"), display.image);
    }
    // generate_image: the picture the AI made, as a light preview that opens the viewer (aiimage.js loads on first use).
    if (display?.aiimage?.images?.length) {
      const host = el.querySelector(".tc-img"), rec = display.aiimage, cid = A.cur?.id;
      const go = () => window.LMWAiImage?.mountIn(host, rec, cid);
      if (window.LMWAiImage) go(); else L.lazy.need("aiimg").then(go, (e) => console.warn("[aiimage]", e));
    }
  }

  // When an MCP tool replies "sign in at this URL" (e.g. Google Workspace), show a button and a way to finish
  // a localhost-callback sign-in from another device.
  function renderSignInHelp(el, text) {
    if (el.querySelector(".tc-auth")) return;
    const m = String(text || "").match(/https:\/\/[^\s"'<>)*\]]*(?:oauth2?|authorize|\/auth\?)[^\s"'<>)*\]]*/i);
    if (!m || !/(auth|sign[ -]?in|authoriz)/i.test(text)) return;
    const url = m[0];
    let localCb = false;
    try { const ru = new URL(new URL(url).searchParams.get("redirect_uri") || ""); localCb = ["localhost", "127.0.0.1"].includes(ru.hostname); } catch {}
    const onRig = ["localhost", "127.0.0.1"].includes(location.hostname);
    const box = document.createElement("div");
    box.className = "tc-auth";
    box.innerHTML = `<div><b>🔑 This tool needs you to sign in.</b> <a class="btn sm primary" href="${esc(url)}" target="_blank" rel="noopener">Open sign-in page</a></div>
      ${localCb ? `<div class="muted small">${onRig ? "If you sign in from another device: after" : "After"} approving, the browser goes to a <code>localhost</code> page that won't load ${onRig ? "there" : "on this device"}. That's expected: copy that page's full address and paste it here.</div>
      <div class="tc-auth-row"><input type="url" placeholder="http://localhost:8000/oauth2callback?state=…&code=…" /><button class="btn sm" type="button">Finish sign-in</button></div>` : ""}
      <div class="muted small">Then click Resume or ask again.</div>`;
    const btn = box.querySelector("button");
    btn?.addEventListener("click", async () => {
      const v = box.querySelector("input").value.trim();
      if (!v) return;
      btn.disabled = true; btn.textContent = "…";
      try { await relayCallback(v); box.querySelector(".tc-auth-row").innerHTML = `<span class="ok-text small">✓ Signed in on the rig. Click Resume or ask again.</span>`; }
      catch (e) { toast(e.message, true); btn.disabled = false; btn.textContent = "Finish sign-in"; }
    });
    el.querySelector(".tc-out-wrap").before(box);
  }

  function renderHistory(ctx, opts) {
    ctx.pane.replaceChildren();
    setEmpty();
    const b = ctx.pane;
    let curRow = null;
    const cards = {};
    for (const m of ctx.history) {
      if (m.role === "user") { b.appendChild(userRow(m.content, m)); curRow = null; }
      else if (m.role === "assistant") {
        curRow = assistantRow();
        curRow._msg = m;
        setAssistantText(curRow, m.content || "", false);
        for (const c of m.tool_calls || []) {
          const el = toolCard(c, safeParse(c.function.arguments));
          setCardStatus(el, "cancelled", "not run");
          curRow.querySelector(".calls").appendChild(el);
          cards[c.id] = el;
        }
        b.appendChild(curRow);
      } else if (m.role === "tool") {
        const el = cards[m.tool_call_id];
        if (!el) continue;
        const st = m.meta?.status || "done";
        setCardStatus(el, st, st === "done" ? "done" : st);
        setCardOutput(el, m.content || "", m.meta?.display, st === "error");
      }
    }
    window.LMWActions?.refreshPane(b);
    if (opts?.keepScroll) L.restoreScroll?.(opts.keepScroll); else scrollDown(ctx, "pin");
    L.paintOlderBar?.();
    if (ctx.busy || L.isActive(ctx)) L.paintStage(ctx);
  }

  function noticeRow(ctx, html, actions = []) {
    const row = document.createElement("div");
    row.className = "agent-row notice-row";
    row.innerHTML = `<div class="notice">${html}<div class="notice-btns"></div></div>`;
    for (const [label, fn, primary] of actions) {
      const btn = document.createElement("button");
      btn.className = "btn sm" + (primary ? " primary" : "");
      btn.textContent = label;
      btn.addEventListener("click", () => { row.remove(); fn(); });
      row.querySelector(".notice-btns").appendChild(btn);
    }
    ctx.pane.appendChild(row);
    scrollDown(ctx, true);
    return row;
  }

  // ---------- Persistence ----------
  async function persist(ctx, msg) {
    if (!ctx.id) return;
    try {
      const row = await L.insertMessage(ctx.id, msg.role, msg.content || "", ctx.model, {
        tool_calls: msg.tool_calls?.length ? msg.tool_calls : null,
        tool_call_id: msg.tool_call_id || null,
        name: msg.name || null,
        meta: msg.meta || null,
      });
      if (row?.id) { msg.id = row.id; msg.created_at = row.created_at; }
      if (row?.created_at) ctx.lastTs = row.created_at; // rig runs order their rows after this
      L.bumpConversation(ctx.id);
    } catch (e) { toast("Couldn't save to history: " + e.message, true); }
  }
  function slimDisplay(d) {
    if (!d) return null;
    const o = {};
    if (d.diff) o.diff = d.diff.length > 60000 ? d.diff.slice(0, 60000) + "\n… (diff truncated)" : d.diff;
    if (d.exitCode !== undefined) o.exitCode = d.exitCode;
    if (d.image?.data && d.image.data.length < 400000) o.image = d.image;
    if (d.aiimage?.images) o.aiimage = d.aiimage;
    if (d.checklist) o.checklist = d.checklist;
    if (d.subtask) o.subtask = d.subtask;
    if (Array.isArray(d.searchResults)) o.searchResults = d.searchResults.slice(0, 12);
    return Object.keys(o).length ? o : null;
  }

  // ---------- Approval ----------
  function askApproval(ctx, el, name) {
    return new Promise((resolve) => {
      const ap = el.querySelector(".tc-approve");
      show(ap, true);
      setCardStatus(el, "waiting", "needs approval");
      el.classList.add("attention");
      scrollDown(ctx, true);
      L.setRunStatus(ctx, "waiting");
      if (!L.isShown(ctx.pane)) {
        const title = state.conversations.find((c) => c.id === ctx.id)?.title || "An agent task";
        toast(`⏸ “${title}” is waiting for your approval`);
      }
      const done = (ok) => {
        show(ap, false);
        el.classList.remove("attention");
        ctx.pendingApproval = null;
        if (ctx.busy) L.setRunStatus(ctx, "running");
        if (ok && el.querySelector(".tc-always").checked) {
          const p = prefs();
          if (!p.autoApprove.tools.includes(name)) p.autoApprove.tools.push(name);
          savePrefs(p).catch(() => {});
        }
        resolve(ok);
      };
      el.querySelector(".tc-ok").onclick = () => done(true);
      el.querySelector(".tc-reject").onclick = () => done(false);
      ctx.pendingApproval = () => done(false);
    });
  }

  // ---------- Agent loop ----------
  function setBusy(ctx, b) { ctx.busy = b; L.updateSend(); }

  // Makes the task's conversation (first message of a new task). Returns false (after showing why) when it can't.
  async function ensureConv(ctx, text) {
    if (ctx.id) return true;
    try {
      const title = text.replace(/\s+/g, " ").slice(0, 60) + (text.length > 60 ? "…" : "");
      const c = await L.createConversation(title, ctx.model, "agent");
      ctx.id = c.id;
      if (A.cur === ctx) state.currentId = c.id; // still looking at it
      const ov = ctx.skillOverrides && Object.keys(ctx.skillOverrides).length ? { skills: { ...ctx.skillOverrides } } : null;
      if (ov) {
        c.agent_settings = ov;
        L.updateConversation(c.id, { agent_settings: ov }).catch((err) => toast(err.message, true));
      }
      L.renderSidebar();
      return true;
    } catch (e) { toast(e.message, true); return false; }
  }

  // opts.ctx: the task to send to (a message that was waiting for the helper may belong to a task that isn't open now);
  // opts.fromQueue: sent by the message queue (returns "retry" if the helper still can't be reached).
  async function submit(text, opts = {}) {
    if (!opts.ctx) await L.ensureAllMessages?.(A.cur?.id);
    const ctx = opts.ctx || A.cur, OB = window.LMWOutbox;
    ctx.model = state.model;
    // The helper can't be reached (or earlier messages are still waiting): keep the message and send it when it's back.
    if (!opts.fromQueue && OB && helperBase() && (OB.pending(ctx.id, "agent") || !(await OB.probe()))) {
      if (!(await ensureConv(ctx, text))) { L.$("#input").value = text; return; }
      OB.holdAgent(ctx, text);
      return true;
    }
    if (!A.helperOk) {
      const ok = await connectHelper(true);
      if (!ok) {
        if (opts.fromQueue) return "retry";
        openAgentSettings("connection"); toast(helperBase() ? "Can't reach the rig helper" : "Connect the rig helper first", true); L.$("#input").value = text; return;
      }
    }
    if (!(await ensureConv(ctx, text))) return;
    ctx.pendingText = text;
    ctx.sendId = opts.clientId || null;
    await ensureSkillBodies();
    if (A.helperOk) await scanWorkspaceHints();
    const msg = { role: "user", content: text, ...(opts.meta ? { meta: opts.meta } : {}) };
    ctx.history.push(msg);
    if (L.isShown(ctx.pane)) show("#empty", false);
    ctx.pane.appendChild(userRow(text, msg));
    scrollDown(ctx, "jump");
    await persist(ctx, msg);
    opts.onAccepted?.();
    await runLoop(ctx);
    return true;
  }

  async function runLoop(ctx) {
    if (ctx.busy) return;
    // Helper 1.2.0+: run the whole loop on the rig so it survives this tab closing or losing connection.
    if (ctx.id && state.settings.agent_url && await L.detectRigRuns().catch(() => false) && L.rigRunsUsable()) {
      setBusy(ctx, true);
      ctx.model = ctx.model || state.model;
      ctx.effortReq = window.LMWModels?.requestFor(ctx.model, ctx.levelOverride) || null; ctx.levelOverride = null;
      L.setRunStatus(ctx, "running");
      L.initProg(ctx);
      L.setProgress(ctx, "thinking");
      let ok = false;
      try { ok = await runRemote(ctx); } catch (e) { console.warn("Rig run failed:", e); }
      if (ok) return;
      setBusy(ctx, false);
    }
    ctx.remote = false;
    ctx._noCtxTools = false;
    setBusy(ctx, true);
    ctx.stopRequested = false;
    ctx.model = ctx.model || state.model;
    ctx.effortReq = window.LMWModels?.requestFor(ctx.model, ctx.levelOverride) || null; ctx.levelOverride = null;
    L.setRunStatus(ctx, "running");
    L.initProg(ctx);
    L.setProgress(ctx, "thinking");
    let errored = false;
    const maxSteps = Math.max(1, Number(prefs().maxSteps) || 25);
    let step = 0;
    try {
      while (!ctx.stopRequested) {
        if (step >= maxSteps) {
          noticeRow(ctx, `Reached the limit of <b>${maxSteps}</b> steps for this run.`, [["Continue", () => runLoop(ctx), true]]);
          break;
        }
        step++;
        L.noteRunEvent(ctx, { type: "step", data: { n: step, maxSteps } });
        ctx._lastProg = { content: "", reasoning: "" };
        // 1) Ask the model.
        const row = assistantRow();
        ctx.pane.appendChild(row);
        setAssistantText(row, "", true);
        scrollDown(ctx, true);
        let timer = 0, latest = null, tFirst = 0;
        let resp;
        if (window.LMWLong) {
          const proto = textModeFor(ctx) ? "xml" : "native";
          await window.LMWLong.agentPrepare(ctx, systemPrompt(proto, ctx), proto === "native" ? Math.ceil(JSON.stringify(openAiTools(ctx)).length / 4) : 0);
          if (ctx.prog?.stage === "compacting") L.setProgress(ctx, ctx.history.some((m) => m.role === "tool") ? "reviewing" : "thinking");
          if (ctx.stopRequested) { row.remove(); break; }
        }
        try {
          resp = await callModel(ctx, (u) => {
            latest = u;
            if (!tFirst && (u.content || u.reasoning || u.calls?.length)) tFirst = Date.now();
            const prev = ctx._lastProg || { content: "", reasoning: "" };
            L.noteRunEvent(ctx, { type: "adelta", data: { content: (u.content || "").slice((prev.content || "").length), reasoning: (u.reasoning || "").slice((prev.reasoning || "").length), pending: (u.calls || []).filter(Boolean).map((c) => c.function.name).filter(Boolean) } });
            ctx._lastProg = { content: u.content || "", reasoning: u.reasoning || "" };
            // Timer-based throttle: keeps painting while this task is in the background.
            if (!timer) timer = setTimeout(() => {
              timer = 0;
              const t = (latest.reasoning ? `<think>${latest.reasoning}${latest.content ? "</think>" : ""}\n\n` : "") + latest.content;
              setAssistantText(row, t, true);
              const pending = latest.calls.filter(Boolean).map((c) => c.function.name).filter(Boolean);
              row.querySelector(".calls").innerHTML = pending.length ? `<div class="muted small">Preparing ${esc(pending.join(", "))}…</div>` : "";
              scrollDown(ctx);
            }, 50);
          }, (note) => {
            // A try failed with LM Studio's output-format error: clear what it showed and say we're retrying.
            clearTimeout(timer); timer = 0; latest = null;
            ctx._lastProg = { content: "", reasoning: "" };
            setAssistantText(row, "", true);
            row.querySelector(".calls").innerHTML = `<div class="muted small">${esc(note)}</div>`;
          });
        } catch (e) {
          clearTimeout(timer);
          if (e.name === "AbortError") { setAssistantText(row, latest?.content || "", false); row.querySelector(".calls").innerHTML = ""; if (!latest?.content) row.remove(); break; }
          setAssistantText(row, "", false);
          if (e.friendly) {
            row.remove();
            noticeRow(ctx, `<div class="err-text">${esc(e.message)}</div>`, [["Retry", () => runLoop(ctx), true]]);
            L.noteRunEvent(ctx, { type: "error", data: { message: e.message } });
            errored = true;
            break;
          }
          row.querySelector(".md").innerHTML = `<div class="err-text">${esc(e.message)}</div>`;
          if (/tool/i.test(e.message) && prefs().protocol !== "xml") row.querySelector(".md").insertAdjacentHTML("beforeend", `<div class="muted small">Tip: this model may not support native tool calling. Switch "Tool calling" to Text in Agent settings → Instructions.</div>`);
          L.noteRunEvent(ctx, { type: "error", data: { message: e.message } });
          window.LMWActions?.errorRetry(row, { agent: ctx });
          errored = true;
          break;
        }
        clearTimeout(timer);
        setAssistantText(row, resp.content, false);
        row.querySelector(".calls").innerHTML = "";
        const amsg = { role: "assistant", content: resp.content, tool_calls: resp.toolCalls.length ? resp.toolCalls : null };
        amsg.meta = L.replyMeta(ctx, L.stripThink(resp.content) || resp.content, ctx.lastUsage, tFirst, Date.now(), false);
        row._msg = amsg;
        ctx.history.push(amsg);
        await persist(ctx, amsg);
        if (!resp.toolCalls.length) {
          if (!resp.content.trim()) setAssistantText(row, "_(The model returned an empty reply.)_", false);
          L.setProgress(ctx, "reviewing", { reviewText: "Finishing…" });
          break; // Task finished or the model is asking the user something.
        }

        // 2) Run each tool call.
        let halt = false;
        for (const call of resp.toolCalls) {
          const name = call.function.name;
          const args = safeParse(call.function.arguments);
          const el = toolCard(call, args);
          row.querySelector(".calls").appendChild(el);
          L.noteRunEvent(ctx, { type: "tool", data: { call, args, name } });
          scrollDown(ctx, true);
          const finish = async (status, content, display, extraMeta = {}) => {
            setCardStatus(el, status, status === "done" ? "done" : status);
            setCardOutput(el, content, display, status === "error");
            const tmsg = { role: "tool", tool_call_id: call.id, name, content, meta: { status, args, display: slimDisplay(display), ...extraMeta } };
            ctx.history.push(tmsg);
            await persist(ctx, tmsg);
          };
          if (halt || ctx.stopRequested) { await finish("skipped", "Skipped: an earlier action was rejected or the run was stopped."); continue; }
          const t = toolDef(name);
          if (name === "__invalid__" || args === undefined) { await finish("error", `Error: the tool call could not be parsed as JSON. Send arguments as a valid JSON object.\nReceived: ${call.function.arguments}`); continue; }
          if (!t) { await finish("error", `Error: unknown tool "${name}". Available tools: ${toolsForMode(ctx).map((x) => x.name).join(", ")}`); continue; }
          if (prefs().disabledTools.includes(name)) { await finish("error", `Error: the user disabled the tool "${name}".`); continue; }
          if (A.planAct === "plan" && !t.readOnly) { await finish("error", `Error: "${name}" can change things and is not available in PLAN mode. Present your plan and ask the user to switch to Act mode.`); continue; }

          setCardStatus(el, "checking", "checking");
          const pv = await previewTool(name, args);
          if (pv.ok === false && pv.error) { await finish("error", `Error: ${pv.error}`); continue; }
          if (pv.diff) el.querySelector(".tc-diff").innerHTML = renderDiff(pv.diff);
          if (pv.danger?.length) {
            const w = el.querySelector(".tc-warn");
            w.innerHTML = `⚠️ <b>Potentially dangerous:</b> ${esc(pv.danger.join(", "))}. Review carefully. This always needs your approval.`;
            show(w, true);
          }
          if (!isAutoApproved(t, pv.danger)) {
            const ok = await askApproval(ctx, el, name);
            if (!ok) {
              await finish(ctx.stopRequested ? "skipped" : "rejected", ctx.stopRequested ? "Skipped: the run was stopped." : "The user rejected this action. Do not retry it; ask the user how they would like to proceed.");
              halt = true;
              continue;
            }
          }
          if (ctx.stopRequested) { await finish("skipped", "Skipped: the run was stopped."); continue; }
          setCardStatus(el, "running", "running…");
          let live = "";
          const outWrap = el.querySelector(".tc-out-wrap"), out = el.querySelector(".tc-out");
          const r = await executeTool(ctx, name, args, (chunk) => {
            live += chunk;
            show(outWrap, true);
            out.textContent = live.length > 20000 ? "…" + live.slice(-20000) : live;
            out.scrollTop = out.scrollHeight;
            scrollDown(ctx);
          });
          await finish(r.stopped ? "stopped" : r.ok ? "done" : "error", r.content || "", r.display, { ms: r.ms });
          L.noteRunEvent(ctx, { type: "tmsg", data: { msg: { tool_call_id: call.id, name } } });
        }
        if (halt && !ctx.stopRequested) { noticeRow(ctx, "Action rejected. Tell the agent what to do instead, or start a new task."); break; }
      }
    } finally {
      ctx.abort = null;
      const stopped = ctx.stopRequested;
      setBusy(ctx, false);
      if (stopped) noticeRow(ctx, "Stopped.", [["Resume", () => runLoop(ctx), true]]);
      ctx.stopRequested = false;
      L.setRunStatus(ctx, stopped ? "stopped" : errored ? "error" : "done");
      window.LMWActions?.afterRun(ctx);
      // Stopped while nobody was looking: nothing new to flag.
      if (stopped && !L.isShown(ctx.pane) && ctx.id) { L.runs.delete(ctx.id); L.updateRunIndicators(); }
    }
  }

  function stop(ctx = A.cur) {
    if (!ctx?.busy) return;
    if (ctx.remote && ctx.runId && ctx.sub) {
      L.rigApi(`/api/runs/${encodeURIComponent(ctx.runId)}/stop`, { method: "POST" }).catch((e) => toast("Couldn't stop: " + e.message, true));
      return;
    }
    ctx.stopRequested = true;
    ctx.pendingApproval?.();
    ctx.abort?.abort();
  }

  // ---------- Rig-side runs (helper 1.2.0+) ----------
  // The helper runs the same loop (same system prompt, tools and auto-approve rules); this page just renders its
  // event stream and sends Approve/Reject. Closing the tab doesn't stop it; approvals wait until you come back.
  async function runRemote(ctx) {
    const p = prefs();
    const session = await L.sessionPayload().catch(() => null);
    const LC = window.LMWLong, longRig = !!(LC && L.rigLongchat);
    ctx._noCtxTools = !longRig;
    ctx.ctxBuild = null;
    const body = {
      kind: "agent", convId: ctx.id, model: ctx.model, temperature: Number(state.settings.temperature ?? 0.7), effort: ctx.effortReq || undefined,
      history: ctx.history.map((m) => ({ id: m.id || null, created_at: m.created_at || null, role: m.role, content: m.content || "", tool_calls: m.tool_calls || null, tool_call_id: m.tool_call_id || null, name: m.name || null, meta: m.meta || null })),
      // Helper 1.2.4+ compacts, shrinks tool output, serves history lookback and reads/writes memory itself, mid-run,
      // with no tab open. It re-reads memory and summary checkpoints from Supabase; these are just a fallback.
      ...(longRig ? { ctx: LC.ctxPayload(ctx.id, ctx.model, "agent") } : {}),
      system: systemPrompt(p.protocol === "xml" ? "xml" : "native", ctx), protocol: p.protocol,
      // Auto mode: the helper can switch this run to text tags if LM Studio can't parse native tool calls (and starts there
      // when this model is already remembered as needing it).
      systemXml: p.protocol === "auto" ? systemPrompt("xml", ctx) : undefined,
      textTools: p.protocol === "auto" && !!ctx.textMode || (p.protocol === "auto" && !!textToolModels()[ctx.model]),
      tools: p.protocol === "xml" ? [] : openAiTools(ctx),
      allowed: toolsForMode(ctx).map((t) => t.name),
      maxSteps: Math.max(1, Number(p.maxSteps) || 25), toolOutputLimit: p.toolOutputLimit,
      autoApprove: p.autoApprove, disabledTools: p.disabledTools, planAct: A.planAct,
      afterTs: ctx.lastTs || null, session, clientId: ctx.sendId || undefined,
      imgRefs: L.serverLoops || undefined, // 1.7.4: screenshots come as a small reference, fetched only when shown
    };
    if (!longRig && LC) {
      // Older helper: compact here once before starting, so at least the start of the run fits.
      try {
        const sx = systemPrompt(p.protocol === "xml" ? "xml" : "native", ctx);
        const b = await LC.agentPrepare(ctx, sx, Math.ceil(JSON.stringify(body.tools).length / 4));
        if (b) {
          const C = window.LMWContext;
          body.history = C.withLeadingUser(b.list).map((m) => ({ role: m.role, content: m.content || "", tool_calls: m.tool_calls || null, tool_call_id: m.tool_call_id || null, name: m.name || null, meta: m.meta || null }));
          body.system = C.composeSystem(body.system, b.memText, C.summaryBlock(b.cpInfo));
          if (body.systemXml) body.systemXml = C.composeSystem(body.systemXml, b.memText, C.summaryBlock(b.cpInfo));
        }
      } catch (e) { console.warn("Long-chat prep failed:", e); }
      ctx.ctxBuild = null;
      L.setProgress(ctx, "thinking");
    }
    let started;
    try { started = (await L.rigApi("/api/runs", { method: "POST", timeout: 20000, body: JSON.stringify(body) })).run; }
    catch (e) {
      if (e.status === 409 || e.status === 429) {
        noticeRow(ctx, esc(e.message));
        setBusy(ctx, false);
        L.setRunStatus(ctx, "error");
        return true;
      }
      console.warn("Couldn't start the task on the rig; running it in this tab instead:", e.message);
      return false;
    }
    bindAgentRun(ctx, started.id, false);
    L.pollSoon();
    return true;
  }
  function showRemoteApproval(ctx, el, runId, callId, name, live) {
    const ap = el.querySelector(".tc-approve");
    show(ap, true);
    setCardStatus(el, "waiting", "needs approval");
    el.classList.add("attention");
    scrollDown(ctx, true);
    if (ctx.status !== "waiting") L.setRunStatus(ctx, "waiting");
    if (live && !L.isShown(ctx.pane)) {
      const title = state.conversations.find((c) => c.id === ctx.id)?.title || "An agent task";
      toast(`⏸ “${title}” is waiting for your approval`);
    }
    const btns = () => el.querySelectorAll(".tc-ok, .tc-reject");
    const answer = (ok) => {
      const always = ok && el.querySelector(".tc-always").checked;
      btns().forEach((b) => (b.disabled = true));
      L.rigApi(`/api/runs/${encodeURIComponent(runId)}/approve`, { method: "POST", body: JSON.stringify({ callId, ok, always }) })
        .then((j) => {
          if (j && j.ok === false) toast("That approval already expired (the run moved on or stopped).", true);
          if (always) { const p = prefs(); if (!p.autoApprove.tools.includes(name)) { p.autoApprove.tools.push(name); savePrefs(p).catch(() => {}); } }
        })
        .catch((e) => { toast("Couldn't reach the rig: " + e.message, true); btns().forEach((b) => (b.disabled = false)); });
    };
    el.querySelector(".tc-ok").onclick = () => answer(true);
    el.querySelector(".tc-reject").onclick = () => answer(false);
  }
  function bindAgentRun(ctx, runId, replay) {
    ctx.remote = true; ctx.runId = runId;
    setBusy(ctx, true);
    const rs = { row: null, content: "", reasoning: "", pending: [], timer: 0, cards: {}, live: {}, errored: false, usage: null, tFirst: 0 };
    const isLive = (ev) => Date.now() - (ev.t || 0) < 15000;
    const paint = () => {
      rs.timer = 0;
      if (!rs.row) return;
      const t = (rs.reasoning ? `<think>${rs.reasoning}${rs.content ? "</think>" : ""}\n\n` : "") + rs.content;
      setAssistantText(rs.row, t, true);
      rs.row.querySelector(".calls").innerHTML = rs.pending.length ? `<div class="muted small">Preparing ${esc(rs.pending.join(", "))}…</div>` : "";
      scrollDown(ctx);
    };
    const newRow = () => {
      rs.row = assistantRow(); ctx.pane.appendChild(rs.row);
      setAssistantText(rs.row, "", true);
      rs.content = ""; rs.reasoning = ""; rs.pending = []; rs.usage = null; rs.tFirst = 0;
      scrollDown(ctx, true);
    };
    L.initProg(ctx);
    L.setProgress(ctx, ctx.prog?.stage || "thinking");
    ctx.sub = L.attachRunStream(runId, 0, (ev) => {
      const d = ev.data || {};
      L.noteRunEvent(ctx, ev);
      window.LMWLong?.onRunEvent(ctx, ev, ctx.history);
      const card = (id) => rs.cards[id];
      switch (ev.type) {
        case "init":
          if (replay) { ctx.history = (d.history || []).map((m) => ({ ...m })); renderHistory(ctx); }
          break;
        case "status":
          if ((d.status === "running" || d.status === "waiting") && ctx.status !== d.status) L.setRunStatus(ctx, d.status);
          break;
        case "step": newRow(); break;
        case "adelta":
          if (!rs.row) newRow();
          if (!rs.tFirst && !replay && (d.content || d.reasoning)) rs.tFirst = Date.now();
          rs.content += d.content || ""; rs.reasoning += d.reasoning || "";
          if (d.pending) rs.pending = d.pending;
          if (!rs.timer) rs.timer = setTimeout(paint, 50);
          break;
        case "usage": ctx.lastUsage = d.usage || null; rs.usage = d.usage || null; renderUsage(ctx); break;
        case "retry":
          // The helper is trying this step again (LM Studio couldn't read the model's output): drop the failed text.
          clearTimeout(rs.timer); rs.timer = 0;
          if (!rs.row) newRow();
          rs.content = ""; rs.reasoning = ""; rs.pending = []; rs.tFirst = 0;
          setAssistantText(rs.row, "", true);
          rs.row.querySelector(".calls").innerHTML = `<div class="muted small">${esc(d.text || "Retrying…")}</div>`;
          break;
        case "toolmode":
          if (d.mode === "text" && d.model) {
            if (!textToolModels()[d.model]) {
              rememberTextTools(d.model, true);
              noticeRow(ctx, `<span>Switched <b>${esc(d.model)}</b> to text-mode tool calling (LM Studio couldn't read its native tool calls). You can change this in Agent settings → Instructions → Tool calling.</span>`);
            }
          }
          break;
        case "amsg": {
          clearTimeout(rs.timer); rs.timer = 0;
          if (!rs.row) newRow();
          const m = d.msg || {};
          setAssistantText(rs.row, m.content || "", false);
          rs.row.querySelector(".calls").innerHTML = "";
          if (!m.tool_calls?.length && !(m.content || "").trim()) setAssistantText(rs.row, "_(The model returned an empty reply.)_", false);
          if (!replay || rs.tFirst) { m.meta = L.replyMeta(ctx, L.stripThink(m.content || "") || m.content || "", rs.usage, rs.tFirst, Date.now(), false); m._dirtyMeta = true; }
          rs.row._msg = m;
          ctx.history.push(m);
          L.bumpConversation(ctx.id);
          break;
        }
        case "tool": {
          if (!rs.row) newRow();
          const el = toolCard(d.call, d.args);
          rs.row.querySelector(".calls").appendChild(el);
          rs.cards[d.call.id] = el;
          scrollDown(ctx, true);
          break;
        }
        case "tstatus": { const el = card(d.callId); if (el) setCardStatus(el, d.status, d.label); break; }
        case "preview": {
          const el = card(d.callId); if (!el) break;
          if (d.diff) el.querySelector(".tc-diff").innerHTML = renderDiff(d.diff);
          if (d.danger?.length) {
            const w = el.querySelector(".tc-warn");
            w.innerHTML = `⚠️ <b>Potentially dangerous:</b> ${esc(d.danger.join(", "))}. Review carefully. This always needs your approval.`;
            show(w, true);
          }
          break;
        }
        case "approval": { const el = card(d.callId); if (el) showRemoteApproval(ctx, el, runId, d.callId, d.name, isLive(ev)); break; }
        case "approval_done": {
          const el = card(d.callId); if (!el) break;
          show(el.querySelector(".tc-approve"), false);
          el.classList.remove("attention");
          break;
        }
        case "tout": {
          const el = card(d.callId); if (!el) break;
          rs.live[d.callId] = (rs.live[d.callId] || "") + (d.chunk || "");
          const live = rs.live[d.callId], out = el.querySelector(".tc-out");
          show(el.querySelector(".tc-out-wrap"), true);
          out.textContent = live.length > 20000 ? "…" + live.slice(-20000) : live;
          out.scrollTop = out.scrollHeight;
          scrollDown(ctx);
          break;
        }
        case "tmsg": {
          const m = d.msg || {};
          const el = card(m.tool_call_id);
          const st = m.meta?.status || "done";
          if (el) { setCardStatus(el, st, st === "done" ? "done" : st); setCardOutput(el, m.content || "", d.display || m.meta?.display, st === "error"); }
          ctx.history.push(m);
          break;
        }
        case "error": {
          clearTimeout(rs.timer); rs.timer = 0;
          if (!rs.row) newRow();
          setAssistantText(rs.row, d.partial ? rs.content : "", false);
          rs.row.querySelector(".calls").innerHTML = "";
          if (d.retry) {
            rs.row.remove(); rs.row = null;
            noticeRow(ctx, `<div class="err-text">${esc(d.message || "Error")}</div>`, [["Retry", async () => { await L.rigRunSettled(runId); runLoop(ctx); }, true]]);
            rs.errored = true;
            break;
          }
          rs.row.querySelector(".md").insertAdjacentHTML("beforeend", `<div class="err-text">${esc(d.message || "Error")}</div>`);
          window.LMWActions?.errorRetry(rs.row, { agent: ctx });
          if (d.tip) rs.row.querySelector(".md").insertAdjacentHTML("beforeend", `<div class="muted small">${esc(d.tip)}</div>`);
          rs.errored = true;
          break;
        }
        case "notice": {
          const acts = (d.actions || []).map((a) => [a === "continue" ? "Continue" : "Resume", () => runLoop(ctx), true]);
          noticeRow(ctx, esc(d.text || ""), acts);
          if (d.kind === "interrupted") rs.errored = true;
          break;
        }
        case "end":
        case "gone": {
          clearTimeout(rs.timer); rs.timer = 0;
          if (rs.row && rs.row.querySelector(".md.cursor")) {
            setAssistantText(rs.row, rs.content, false);
            rs.row.querySelector(".calls").querySelector(".muted")?.remove();
            if (!rs.content && !rs.row.querySelector(".tool-card, .err-text")) rs.row.remove();
          }
          ctx.sub = null;
          if (ev.type === "gone") noticeRow(ctx, "The rig no longer has this run (the helper was reinstalled, or the run expired).");
          const st = ev.type === "gone" ? "error" : d.status === "done" ? (rs.errored ? "error" : "done") : d.status === "stopped" ? "stopped" : "error";
          setBusy(ctx, false);
          { const last = ctx.history[ctx.history.length - 1]; if (last && last.role === "assistant" && (st === "stopped" || st === "error") && (last.content || "").trim()) { last.meta = { ...(last.meta || {}), partial: true }; last._dirtyMeta = true; } }
          L.setRunStatus(ctx, st);
          window.LMWActions?.afterRun(ctx);
          if (st === "stopped" && !L.isShown(ctx.pane) && ctx.id) { L.runs.delete(ctx.id); L.updateRunIndicators(); }
          if (d.unsynced) L.pollSoon();
          break;
        }
      }
    }, { lite: !replay });
  }

  // ---------- Plan / Act ----------
  document.querySelectorAll(".pa-btn").forEach((b) => b.addEventListener("click", () => setPlanAct(b.dataset.pa)));
  function setPlanAct(m) {
    A.planAct = m;
    document.querySelectorAll(".pa-btn").forEach((b) => b.classList.toggle("active", b.dataset.pa === m));
    document.body.classList.toggle("plan-mode", m === "plan");
    if (!A.cur.history.length) setEmpty();
  }

  // ---------- Settings persistence ----------
  async function savePrefs(p) { await L.saveSettings({ agent_prefs: p }); }

  // ---------- Agent settings modal ----------
  const modal = $("#agent-settings");
  function openAgentSettings(tab = "connection") {
    const p = prefs();
    renderRigSummary();
    $("#ap-read").checked = p.autoApprove.readOnly;
    $("#ap-edit").checked = p.autoApprove.edits;
    $("#ap-cmd").checked = p.autoApprove.commands;
    $("#ap-browser").checked = p.autoApprove.browser;
    $("#ap-mcp").checked = p.autoApprove.mcp;
    if ($("#ap-memory")) $("#ap-memory").checked = p.autoApprove.memory !== false;
    $("#ap-all").checked = p.autoApprove.all;
    $("#ap-steps").value = p.maxSteps;
    $("#in-rules").value = p.instructions || "";
    $("#in-protocol").value = p.protocol;
    renderTextModels();
    $("#in-outlimit").value = p.toolOutputLimit;
    $("#as-saved").textContent = "";
    setMsg($("#ag-conn-msg"), "");
    renderInfo();
    renderToolsTable();
    renderPresets();
    renderSkills();
    show(modal, true);
    switchTab(tab);
    L.closeSidebar();
    if (helperBase()) connectHelper(true).then(() => { renderInfo(); renderToolsTable(); loadMcp(); });
  }
  function switchTab(tab) {
    modal.querySelectorAll(".as-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    modal.querySelectorAll(".as-pane").forEach((p) => show(p, p.dataset.pane === tab));
    if (tab === "mcp") loadMcp();
    if (tab === "routines") loadRoutines();
    if (tab === "skills") { ensureSkillBodies().then(renderSkills); scanWorkspaceHints().then(renderSkills); }
  }
  modal.querySelectorAll(".as-tab").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
  $("#agent-settings-close").addEventListener("click", () => show(modal, false));
  modal.addEventListener("click", (e) => { if (e.target === modal) show(modal, false); });
  $("#open-agent-settings").addEventListener("click", () => openAgentSettings());
  $("#helper-status").addEventListener("click", () => openAgentSettings(A.helperOk ? "tools" : "connection"));
  $("#agent-routines-btn")?.addEventListener("click", () => openAgentSettings("routines"));

  const CAT_LINKS = { npx: "https://nodejs.org/en/download", uvx: "https://docs.astral.sh/uv/getting-started/installation/", docker: "https://www.docker.com/products/docker-desktop/" };
  function renderInfo() {
    const el = $("#ag-info");
    const i = A.info;
    if (!i || !A.helperOk) { show(el, false); $("#ag-roots").value = ""; $("#in-project-rules").textContent = ""; return; }
    el.innerHTML = [
      ["Rig", `${esc(i.hostname)} · ${esc(i.os)}`],
      ["Shell", esc(i.shell)],
      ["Workspace", esc(i.workspaceRoots.join(", ")) + (i.allowOutsideWorkspace ? ' <span class="badge loading">outside access ON</span>' : ' <span class="badge loaded">sandboxed</span>')],
      ["Tools", `${A.tools.length} (${A.tools.filter((t) => t.source === "mcp").length} from MCP)`],
      ["Browser tools", i.browserAvailable ? "available" : "not installed (run with --install-browser)"],
      ...(i.prereqs ? [["MCP launchers", ["npx", "uvx", "docker"].map((k) => `${k} ${i.prereqs[k] ? "✓" : `<a href="${esc(CAT_LINKS[k])}" target="_blank" rel="noopener">✗ install</a>`}`).join(" · ")]] : []),
      ["LM Studio proxy", i.lmstudioProxy ? `on → ${esc(i.lmstudioUrl)}` : "off"],
      ["Helper", `v${esc(i.version)} · config ${esc(i.configFile)}`],
    ].map(([k, v]) => `<div class="k">${k}</div><div class="v">${v}</div>`).join("");
    show(el, true);
    $("#ag-roots").value = i.workspaceRoots.join("\n");
    if ($("#ag-browser-persist")) $("#ag-browser-persist").checked = !!i.browserPersistentProfile;
    if ($("#ag-search-endpoint")) $("#ag-search-endpoint").value = i.searchEndpoint || "";
    if ($("#ag-browser-info")) {
      const bp = i.browserProfile;
      $("#ag-browser-info").textContent = bp?.exists ? `Profile on rig: ~${Math.max(1, Math.round((bp.bytes || 0) / 1024))} KB` : "No saved profile yet";
    }
    if (typeof i.routinesUnread === "number") updateRoutinesBadge(i.routinesUnread);
    $("#in-project-rules").innerHTML = i.rules?.length ? `Project rules found and applied automatically: ${i.rules.map((r) => `<code>${esc(r.file)}</code>`).join(", ")}` : "Tip: put a <code>.clinerules</code> or <code>AGENTS.md</code> file in the workspace folder and the agent will follow it.";
  }

  function renderRigSummary() {
    const el = $("#ag-rig-summary");
    if (!el) return;
    const addr = L.displayRigUrl ? L.displayRigUrl() : (state.settings.agent_url || state.settings.server_url || "");
    const helper = !!(state.settings.agent_url);
    el.innerHTML = addr
      ? `<div class="k">Rig address</div><div class="v">${esc(addr)}${helper ? ' <span class="badge loaded">helper</span>' : ' <span class="badge loading">LM Studio only</span>'}</div>
         <div class="k">Chat</div><div class="v">${esc((state.settings.server_url || "").replace(/\/+$/, "") || "—")}</div>`
      : `<div class="k">Rig address</div><div class="v">Not set — open Settings and paste your helper's public URL.</div>`;
    show(el, true);
  }
  $("#ag-open-settings").addEventListener("click", () => { show(modal, false); L.openSettings(); });
  $("#ag-test").addEventListener("click", async () => {
    const addr = state.settings.agent_url || state.settings.server_url;
    if (!addr) { setMsg($("#ag-conn-msg"), "Set your rig address in Settings first.", "error"); return; }
    setMsg($("#ag-conn-msg"), "Testing…");
    try {
      const probe = await L.probeRig(addr, state.settings.agent_token || state.settings.api_token || "");
      if (probe.kind === "helper") {
        const info = await helperJson("/api/info", {}, { url: probe.base, token: state.settings.agent_token || state.settings.api_token || "" });
        const tools = await helperJson("/api/tools", {}, { url: probe.base, token: state.settings.agent_token || state.settings.api_token || "" });
        const lms = probe.lmsOk ? "LM Studio is reachable through this address." : (probe.error || "LM Studio is not reachable through /lmstudio yet.");
        setMsg($("#ag-conn-msg"), `Helper on ${info.hostname} ✓  ${tools.tools.length} tools. ${lms}`, probe.lmsOk ? "ok" : "error");
      } else if (probe.kind === "lms") {
        setMsg($("#ag-conn-msg"), "This address is LM Studio only. Agent tools need the rig helper — paste the helper's public URL in Settings.", "error");
      } else {
        setMsg($("#ag-conn-msg"), probe.error || "Couldn't reach the rig address.", "error");
      }
    } catch (e) { setMsg($("#ag-conn-msg"), e.message, "error"); }
  });
    $("#ag-save-roots").addEventListener("click", async () => {
    const roots = $("#ag-roots").value.split("\n").map((s) => s.trim()).filter(Boolean);
    if (!roots.length) return toast("Enter at least one folder", true);
    try {
      await helperJson("/api/config", { method: "PUT", body: JSON.stringify({ workspaceRoots: roots }) });
      await connectHelper(true); renderInfo(); toast("Workspace updated");
    } catch (e) { toast(e.message, true); }
  });

  function renderToolsTable() {
    const el = $("#tools-table");
    const p = prefs();
    const off = new Set(p.disabledTools);
    const allow = new Set(p.autoApprove.tools);
    $("#tools-summary").textContent = A.helperOk ? `${A.tools.length - off.size} of ${A.tools.length} tools enabled` : "Connect the helper to see its tools.";
    if (!A.tools.length) { el.innerHTML = ""; return; }
    const groups = {};
    for (const t of A.tools) (groups[t.source === "mcp" ? `MCP · ${t.server}` : "Built-in"] ||= []).push(t);
    el.innerHTML = Object.entries(groups).map(([g, ts]) => `
      <div class="tt-group">${esc(g)} <span class="muted">(${ts.length})</span></div>
      <div class="tt-head"><span>Tool</span><span>On</span><span>Always allow</span></div>
      ${ts.map((t) => `<div class="tt-row" title="${esc(t.description)}">
        <span class="tt-name"><b>${esc(t.source === "mcp" ? t.mcpName : t.name)}</b> ${t.readOnly ? '<span class="badge">read-only</span>' : ""}<br><span class="muted small">${esc((t.description || "").replace(/^\[MCP: [^\]]+\] /, "").slice(0, 140))}</span></span>
        <input type="checkbox" data-on="${esc(t.name)}" ${off.has(t.name) ? "" : "checked"} />
        <input type="checkbox" data-allow="${esc(t.name)}" ${allow.has(t.name) ? "checked" : ""} />
      </div>`).join("")}`).join("");
  }
  $("#tools-refresh").addEventListener("click", async () => { await connectHelper(); renderToolsTable(); });

  function fmtTokens(n) { return n ? `~${n.toLocaleString()} tokens` : "tokens pending"; }
  function renderSkills() {
    const list = $("#skills-list");
    if (!list) return;
    const showTask = state.mode === "agent";
    const items = allSkills();
    if (!items.length) { list.innerHTML = `<p class="muted small">No built-in skills are bundled, and you haven't added a custom one yet.</p>`; return; }
    list.innerHTML = items.map((s) => {
      const g = skillMode(s.id, { skillOverrides: {} }); // global only
      const t = (A.cur?.skillOverrides || {})[s.id];
      const tokens = tokensOf(s);
      const why = skillMatchReason(s, A.cur);
      const pulled = alsoPulledIn(s, A.cur);
      const modeNow = skillMode(s.id, A.cur);
      const included = skillIsActive(s, A.cur);
      const reason = modeNow === "off" ? "Off — not added to the instructions."
        : modeNow === "on" ? "On — will be added to the agent's instructions."
        : included && why ? `Auto — will be added because ${why}.`
        : included && pulled ? `Auto — will be added because the ${pulled} skill is on.`
        : "Auto — not a match for this task or workspace yet.";
      const seg = (scope, active) => `<div class="seg" data-scope="${scope}" data-id="${esc(s.id)}">${
        (scope === "task" ? [["default","Default"]] : []).concat([["off","Off"],["auto","Auto"],["on","On"]]).map(([v,l]) =>
          `<button type="button" data-mode="${v}" class="${active === v ? "active" : ""}">${l}</button>`).join("")
      }</div>`;
      const body = skillBody(s);
      return `<article class="skill-card" data-skill="${esc(s.id)}">
        <div class="skill-head"><b>${esc(s.name)}</b>${s.custom ? `<span class="badge">custom</span>` : ""}<span class="muted small skill-tokens" title="Estimated size added to the model context when this skill is on">${esc(fmtTokens(tokens))}</span></div>
        <div class="muted small">${esc(s.description || "")}</div>
        <div class="skill-row">
          <span class="muted small">Default</span>${seg("global", g)}
          ${showTask ? `<span class="muted small skill-this">This task</span>${seg("task", t || "default")}` : ""}
          ${s.custom ? `<span class="spacer"></span><button type="button" class="btn sm" data-del="${esc(s.id)}">Remove</button>` : ""}
        </div>
        <div class="muted small skill-why">${esc(reason)}</div>
        <details><summary>Preview</summary><pre>${esc(body || "(loading…)")}</pre></details>
      </article>`;
    }).join("");
    list.querySelectorAll(".seg button").forEach((b) => b.addEventListener("click", () => {
      const seg = b.parentElement;
      setSkillMode(seg.dataset.id, b.dataset.mode, seg.dataset.scope);
    }));
    list.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", () => removeCustomSkill(b.dataset.del)));
  }
  function setSkillMode(id, mode, scope) {
    if (scope === "task") {
      const ov = { ...(A.cur.skillOverrides || {}) };
      if (mode === "default") delete ov[id];
      else ov[id] = mode;
      A.cur.skillOverrides = ov;
      if (A.cur.id) {
        const c = state.conversations.find((x) => x.id === A.cur.id);
        const ag = { ...(c?.agent_settings || {}), skills: { ...ov } };
        if (c) c.agent_settings = ag;
        L.updateConversation(A.cur.id, { agent_settings: ag }).catch((err) => toast(err.message, true));
      }
    } else {
      const p = prefs();
      p.skills = { ...(p.skills || {}), [id]: mode };
      state.settings.agent_prefs = p;
    }
    renderSkills();
  }
  function removeCustomSkill(id) {
    const p = prefs();
    p.customSkills = customSkillList().filter((s) => s.id !== id);
    if (p.skills) delete p.skills[id];
    state.settings.agent_prefs = p;
    skillBodies.delete(id);
    renderSkills();
  }
  function slugSkill(name) {
    const slug = (name || "skill").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "skill";
    const ids = new Set(allSkills().map((s) => s.id));
    let id = "custom-" + slug, n = 2;
    while (ids.has(id)) { id = "custom-" + slug + "-" + n; n++; }
    return id;
  }
  $("#sk-add-btn")?.addEventListener("click", async () => {
    const name = $("#sk-name").value.trim();
    const body = $("#sk-body").value.trim();
    const msg = $("#sk-add-msg");
    if (!name || !body) { msg.textContent = "Name and skill text are required."; return; }
    const keywords = $("#sk-keys").value.split(",").map((k) => k.trim()).filter(Boolean);
    const skill = { id: slugSkill(name), name, description: $("#sk-desc").value.trim() || name, body, auto: { keywords, extensions: [], contains: [] } };
    const p = prefs();
    p.customSkills = [...customSkillList(), skill];
    p.skills = { ...(p.skills || {}), [skill.id]: keywords.length ? "auto" : "on" };
    state.settings.agent_prefs = p;
    skillBodies.set(skill.id, { body, tokens: Math.round(body.length / 4) });
    try {
      await savePrefs(p);
      msg.textContent = "Added and saved ✓";
      $("#sk-name").value = $("#sk-desc").value = $("#sk-keys").value = $("#sk-body").value = "";
      renderSkills();
    } catch (e) { msg.textContent = e.message; }
  });

  // Models remembered as needing Text tool calling (set automatically after LM Studio's "peg-native format" error).
  function renderTextModels() {
    const box = $("#in-text-models"); if (!box) return;
    const keys = Object.keys(textToolModels());
    if (!keys.length) { box.textContent = ""; return; }
    box.innerHTML = `Using Text tool calling for: ${keys.map((k) => `<span class="chip-forget"><b>${esc(k)}</b> <button type="button" class="btn sm" data-forget="${esc(k)}">Forget</button></span>`).join(" ")}`;
    box.querySelectorAll("[data-forget]").forEach((b) => b.addEventListener("click", () => { rememberTextTools(b.dataset.forget, false); renderTextModels(); }));
  }
  function collectPrefs() {
    const p = prefs();
    p.autoApprove.readOnly = $("#ap-read").checked;
    p.autoApprove.edits = $("#ap-edit").checked;
    p.autoApprove.commands = $("#ap-cmd").checked;
    p.autoApprove.browser = $("#ap-browser").checked;
    p.autoApprove.mcp = $("#ap-mcp").checked;
    if ($("#ap-memory")) p.autoApprove.memory = $("#ap-memory").checked;
    p.autoApprove.all = $("#ap-all").checked;
    p.maxSteps = Math.max(1, Number($("#ap-steps").value) || 25);
    p.instructions = $("#in-rules").value;
    p.protocol = $("#in-protocol").value;
    p.toolOutputLimit = Math.max(1000, Number($("#in-outlimit").value) || 12000);
    if (A.tools.length) {
      const known = new Set(A.tools.map((t) => t.name));
      p.disabledTools = [...p.disabledTools.filter((n) => !known.has(n)), ...[...modal.querySelectorAll("[data-on]")].filter((c) => !c.checked).map((c) => c.dataset.on)];
      p.autoApprove.tools = [...p.autoApprove.tools.filter((n) => !known.has(n)), ...[...modal.querySelectorAll("[data-allow]")].filter((c) => c.checked).map((c) => c.dataset.allow)];
    }
    return p;
  }
  $("#ap-all").addEventListener("change", (e) => {
    if (!e.target.checked) return;
    e.target.checked = false;
    lmwAsk("Auto-approve EVERYTHING? The agent will write files, run commands and use MCP tools on your rig without asking (dangerous-looking commands still ask). Only do this in a disposable workspace.", { ok: "Auto-approve everything", danger: true }).then((ok) => { if (ok) { e.target.checked = true; e.target.dispatchEvent(new Event("input", { bubbles: true })); } });
  });
  $("#as-save").addEventListener("click", async () => {
    try {
      const p = collectPrefs();
      await L.saveSettings({ agent_prefs: p });
      $("#as-saved").textContent = "Saved ✓";
      await connectHelper(true);
      renderToolsTable(); setEmpty();
    } catch (e) { $("#as-saved").textContent = ""; toast(e.message, true); }
  });

  // ---------- MCP management (catalog, guided setup, per-server controls) ----------
  const CAT = window.MCP_CATALOG || { CATEGORIES: [], PRESETS: [], PREREQS: {} };
  const mcpState = { cat: "all", q: "", preset: null, data: null, openTools: new Set() };
  const wsRoot = () => A.info?.workspaceRoots?.[0] || "~/agent-workspace";
  const fillWs = (v) => (typeof v === "string" ? v.replaceAll("{WORKSPACE}", wsRoot()) : v);
  const installedNames = () => new Set((mcpState.data?.servers || []).map((s) => s.name));
  const AUTH_BADGE = { none: ["No setup", "ok"], optional: ["Key optional", "ok"], token: ["Needs a token", ""], oauth: ["Sign in", "info"], google: ["Google sign-in", "info"] };

  function renderPresets() {
    const cats = [["all", "All"], ...CAT.CATEGORIES];
    $("#mcp-cats").innerHTML = cats.map(([k, n]) => `<button type="button" class="chip ${mcpState.cat === k ? "active" : ""}" data-cat="${esc(k)}">${esc(n)}</button>`).join("");
    $("#mcp-cats").querySelectorAll("[data-cat]").forEach((b) => b.addEventListener("click", () => { mcpState.cat = b.dataset.cat; renderPresets(); }));
    const q = mcpState.q.trim().toLowerCase();
    const have = installedNames();
    const list = CAT.PRESETS.filter((p) => (mcpState.cat === "all" || p.cat === mcpState.cat) && (!q || `${p.label} ${p.desc} ${p.id} ${p.cat}`.toLowerCase().includes(q)));
    const pre = A.info?.prereqs;
    $("#mcp-catalog").innerHTML = list.length ? list.map((p) => {
      const [ab, ak] = AUTH_BADGE[p.auth] || ["", ""];
      const missing = p.prereq && pre && pre[p.prereq] === false;
      return `<button type="button" class="mcp-card ${mcpState.preset?.id === p.id ? "active" : ""}" data-preset="${esc(p.id)}">
        <span class="mc-ico">${p.icon}</span>
        <span class="mc-main"><b>${esc(p.label)}</b><span class="muted small">${esc(p.desc)}</span>
          <span class="mc-badges">${have.has(p.name) ? `<span class="badge ok">✓ added</span>` : ""}<span class="badge ${ak}">${esc(ab)}</span>${missing ? `<span class="badge warn">needs ${esc(CAT.PREREQS[p.prereq]?.label || p.prereq)}</span>` : ""}</span>
        </span></button>`;
    }).join("") : `<div class="muted small">No tools match “${esc(mcpState.q)}”. You can still add any server under “Custom server”.</div>`;
    $("#mcp-catalog").querySelectorAll("[data-preset]").forEach((b) => b.addEventListener("click", () => openSetup(CAT.PRESETS.find((p) => p.id === b.dataset.preset))));
  }
  $("#mcp-search").addEventListener("input", (e) => { mcpState.q = e.target.value; renderPresets(); });

  function fieldHtml(f) {
    const id = `msf-${f.key}`;
    const def = fillWs(f.default);
    const req = f.required ? ` <span class="req">*</span>` : "";
    if (f.type === "checkbox") return `<label class="check"><input id="${id}" type="checkbox" ${def ? "checked" : ""} /> ${esc(f.label)}</label>`;
    if (f.type === "select") return `<label><span>${esc(f.label)}${req}</span><select id="${id}">${f.options.map(([v, n]) => `<option value="${esc(v)}" ${v === def ? "selected" : ""}>${esc(n)}</option>`).join("")}</select></label>`;
    if (f.type === "multi") return `<div class="ms-multi"><span class="ms-lbl">${esc(f.label)}</span>${f.options.map(([v, n]) => `<label class="check"><input type="checkbox" data-multi="${esc(f.key)}" value="${esc(v)}" ${(def || []).includes(v) ? "checked" : ""} /> ${esc(n)}</label>`).join("")}</div>`;
    if (f.type === "textarea") return `<label><span>${esc(f.label)}${req}</span><textarea id="${id}" rows="2" spellcheck="false">${esc(def || "")}</textarea></label>`;
    if (f.type === "secret") return `<label><span>${esc(f.label)}${req}</span><span class="secret-wrap"><input id="${id}" type="password" autocomplete="off" spellcheck="false" placeholder="${esc(f.placeholder || "")}" /><button type="button" class="btn sm ghost" data-reveal="${id}">Show</button></span>${f.help ? `<span class="muted small">${esc(f.help)}</span>` : ""}</label>`;
    return `<label><span>${esc(f.label)}${req}</span><input id="${id}" type="text" spellcheck="false" placeholder="${esc(f.placeholder || "")}" value="${esc(def || "")}" />${f.help ? `<span class="muted small">${esc(f.help)}</span>` : ""}</label>`;
  }
  function openSetup(p) {
    mcpState.preset = p;
    const box = $("#mcp-setup");
    $("#ms-icon").textContent = p.icon;
    $("#ms-title").textContent = p.label;
    $("#ms-desc").innerHTML = `${esc(p.desc)} ${p.docs ? `<a href="${esc(p.docs)}" target="_blank" rel="noopener">Docs ↗</a>` : ""}`;
    const pre = A.info?.prereqs;
    const need = p.prereq && CAT.PREREQS[p.prereq];
    $("#ms-prereq").innerHTML = need && pre && pre[p.prereq] === false
      ? `<div class="msg error">This server needs <b>${esc(need.label)}</b> on your rig, and the helper couldn't find it. <a href="${esc(need.link)}" target="_blank" rel="noopener">Install it</a>, then restart the helper.</div>`
      : need && !pre ? `<div class="muted small">Needs ${esc(need.label)} on the rig.</div>` : "";
    const steps = [...(p.steps || [])];
    if (p.auth === "oauth") steps.push(`Click <b>Add &amp; connect</b>, then <b>Sign in</b>. A ${esc(p.label)} sign-in page opens; approve access and you'll be sent back to your helper, which saves the login on the rig.`);
    $("#ms-steps").innerHTML = steps.map((s) => `<li>${s}</li>`).join("");
    show($("#ms-steps"), steps.length > 0);
    $("#ms-fields").innerHTML = p.fields.map(fieldHtml).join("") || (p.auth === "oauth" ? "" : `<div class="muted small">No settings needed.</div>`);
    $("#ms-fields").querySelectorAll("[data-reveal]").forEach((b) => b.addEventListener("click", () => {
      const i = $("#" + b.dataset.reveal); i.type = i.type === "password" ? "text" : "password"; b.textContent = i.type === "password" ? "Show" : "Hide";
    }));
    let name = p.name;
    if (installedNames().has(name)) $("#ms-msg").textContent = `"${name}" is already added. Adding again replaces its settings.`;
    else $("#ms-msg").textContent = "";
    $("#ms-name").value = name;
    show($("#ms-result"), false);
    show(box, true);
    renderPresets();
    box.scrollIntoView({ behavior: "smooth", block: "nearest" });
    box.querySelector("input:not([type=checkbox]), select")?.focus({ preventScroll: true });
  }
  $("#ms-close").addEventListener("click", () => { show($("#mcp-setup"), false); mcpState.preset = null; renderPresets(); });

  function readSetup() {
    const p = mcpState.preset;
    const v = {};
    for (const f of p.fields) {
      if (f.type === "multi") v[f.key] = [...$("#ms-fields").querySelectorAll(`[data-multi="${f.key}"]:checked`)].map((i) => i.value);
      else if (f.type === "checkbox") v[f.key] = $(`#msf-${f.key}`).checked;
      else v[f.key] = ($(`#msf-${f.key}`).value || "").trim();
      if (f.required && (!v[f.key] || (Array.isArray(v[f.key]) && !v[f.key].length))) throw new Error(`Fill in “${f.label}”.`);
      if (f.type === "secret" && v[f.key] && CAT.sanitizeSecret) {
        const keep = /uri|url|dsn|connection/i.test(f.key) || /connection string/i.test(f.label || "");
        v[f.key] = CAT.sanitizeSecret(v[f.key], f.label, { keepInnerSpace: keep });
      }
      if (f.type === "path" || f.type === "textarea") v[f.key] = fillWs(v[f.key]);
    }
    const name = ($("#ms-name").value.trim() || p.name).replace(/[^\w.-]/g, "-");
    return { name, config: p.build(v) };
  }
  function showTestResult(el, r) {
    show(el, true);
    if (r.ok) {
      el.className = "ms-result ok";
      el.innerHTML = r.note ? `✓ ${esc(r.note)}` : `✓ Works: ${r.tools.length} tools<div class="muted small mcp-tools">${r.tools.map(esc).join(" · ")}</div>`;
    } else {
      el.className = "ms-result err";
      el.innerHTML = `✗ ${esc(r.error || "Failed")}${r.stderr ? `<details><summary class="small muted">Server log</summary><pre class="tc-out">${esc(r.stderr)}</pre></details>` : ""}`;
    }
  }
  async function runTest(name, config, btn, resultEl, msgEl) {
    if (!A.helperOk && !helperBase()) return toast("Connect the rig helper first (Connection tab).", true);
    btn.disabled = true; const label = btn.textContent; btn.textContent = "Testing…";
    msgEl.textContent = config.command ? "Starting the server on your rig (first run downloads it, can take a minute)…" : "Contacting the server…";
    try { showTestResult(resultEl, await helperJson("/api/mcp/test", { method: "POST", body: JSON.stringify({ name, config }), timeout: 200000 })); msgEl.textContent = ""; }
    catch (e) { showTestResult(resultEl, { ok: false, error: e.message }); msgEl.textContent = ""; }
    finally { btn.disabled = false; btn.textContent = label; }
  }
  $("#ms-test").addEventListener("click", () => {
    $("#ms-msg").textContent = "";
    let r; try { r = readSetup(); } catch (e) { return ($("#ms-msg").textContent = e.message); }
    runTest(r.name, r.config, $("#ms-test"), $("#ms-result"), $("#ms-msg"));
  });
  $("#ms-add").addEventListener("click", async () => {
    let r; try { r = readSetup(); } catch (e) { return ($("#ms-msg").textContent = e.message); }
    const btn = $("#ms-add");
    $("#ms-msg").textContent = r.config.command ? "Connecting… (first run downloads the server)" : "Connecting…";
    const ok = await mcpAction(`/api/mcp/servers/${encodeURIComponent(r.name)}`, "PUT", r.config, btn, "Add & connect");
    if (!ok) { $("#ms-msg").textContent = ""; return; }
    const s = mcpState.data?.servers?.find((x) => x.name === r.name);
    $("#ms-fields").querySelectorAll("input[type=password]").forEach((i) => (i.value = "")); // secrets now live only on the rig
    if (s?.status === "connected") { toast(`✓ ${mcpState.preset?.label || r.name} connected: ${s.tools.length} tools`); $("#ms-msg").textContent = ""; show($("#mcp-setup"), false); mcpState.preset = null; renderPresets(); }
    else if (s?.oauth) { $("#ms-msg").textContent = `Added. Now click “Sign in” on “${r.name}” above.`; show($("#mcp-setup"), false); mcpState.preset = null; renderPresets(); $(`[data-mcp-card="${CSS.escape(r.name)}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" }); }
    else $("#ms-msg").textContent = `Added, but it isn't connected yet: see its status above.`;
  });

  function syncMcpType() {
    const remote = $("#mcp-type").value !== "stdio";
    show(modal.querySelector(".mcp-stdio"), !remote);
    show(modal.querySelector(".mcp-remote"), remote);
  }
  $("#mcp-type").addEventListener("change", syncMcpType);
  const kv = (text, sep) => {
    const out = {};
    for (const raw of String(text || "").split(/\r?\n/)) {
      const l = raw.trim();
      if (!l) continue;
      const i = l.indexOf(sep);
      const k = (i < 0 ? l : l.slice(0, i)).trim();
      let v = (i < 0 ? "" : l.slice(i + 1)).trim();
      if (!k) continue;
      if (/^authorization$/i.test(k) && CAT.sanitizeAuthHeader) v = CAT.sanitizeAuthHeader(v, "Authorization token");
      else {
        v = v.replace(/^\uFEFF/, "").trim();
        if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1).trim();
      }
      out[k] = v;
    }
    return out;
  };

  const DOT = { connected: "green", connecting: "amber", needs_auth: "amber", disabled: "", stopped: "" };
  const STATUS_TEXT = { connected: "connected", connecting: "connecting…", needs_auth: "needs sign-in", disabled: "off", error: "error", disconnected: "disconnected", stopped: "stopped" };
  function renderMcp(data) {
    mcpState.data = data;
    const el = $("#mcp-list");
    const servers = data.servers || [];
    $("#mcp-json").value = JSON.stringify({ mcpServers: data.config || {} }, null, 2);
    renderPresets();
    if (!servers.length) { el.innerHTML = `<div class="muted small">Nothing connected yet. Pick a tool below.</div>`; return; }
    el.innerHTML = servers.map((s) => {
      const c = s.config || {};
      const off = !!c.disabled;
      const dis = new Set(c.disabledTools || []);
      const enabledCount = s.tools.filter((t) => !dis.has(t.name)).length;
      const preset = CAT.PRESETS.find((p) => p.name === s.name);
      const isStdio = !!c.command;
      const n = esc(s.name);
      return `
      <div class="mcp-item ${off ? "off" : ""}" data-mcp-card="${n}">
        <div class="mcp-top">
          <span class="dot ${DOT[s.status] ?? "red"}"></span>
          <span class="mc-ico sm">${preset?.icon || (isStdio ? "🧩" : "🌐")}</span>
          <b>${n}</b>
          <span class="badge ${s.status === "connected" ? "ok" : s.status === "needs_auth" ? "warn" : s.status === "error" ? "err" : ""}">${esc(STATUS_TEXT[s.status] || s.status)}${s.status === "connected" ? ` · ${enabledCount}${enabledCount !== s.tools.length ? `/${s.tools.length}` : ""} tools` : ""}</span>
          <span class="spacer"></span>
          <label class="switch" title="${off ? "Turn on" : "Turn off"}"><input type="checkbox" data-mcp-toggle="${n}" ${off ? "" : "checked"} /><span></span></label>
        </div>
        <div class="muted small mcp-cmd">${esc(isStdio ? [c.command, ...(c.args || [])].join(" ") : c.url || "")}</div>
        ${s.error ? `<div class="err-text small">${esc(s.error)}</div>` : ""}
        ${s.status === "needs_auth" ? `<div class="mcp-auth"><button class="btn sm primary" data-mcp-signin="${n}" type="button">🔑 Sign in to ${n}</button><span class="muted small">Opens the service's sign-in page. After you approve, it returns to your helper and connects.</span></div>` : ""}
        <div class="mcp-actions">
          ${s.tools.length ? `<button class="btn sm" data-mcp-tools="${n}" type="button">${mcpState.openTools.has(s.name) ? "Hide tools" : "Tools…"}</button>` : ""}
          <button class="btn sm" data-mcp-restart="${n}" type="button">Reconnect</button>
          ${s.oauth && s.status === "connected" ? `<button class="btn sm" data-mcp-signout="${n}" type="button">Sign out</button>` : ""}
          ${isStdio && preset?.auth === "google" ? `<button class="btn sm" data-mcp-relay="${n}" type="button">Finish Google sign-in…</button>` : ""}
          ${preset ? `<button class="btn sm" data-mcp-edit="${esc(preset.id)}" type="button">Change settings</button>` : ""}
          <span class="spacer"></span>
          <button class="btn sm danger" data-mcp-del="${n}" type="button">Remove</button>
        </div>
        ${s.status !== "connected" && s.stderr ? `<details><summary class="small muted">Server log</summary><pre class="tc-out">${esc(s.stderr)}</pre></details>` : ""}
        ${mcpState.openTools.has(s.name) ? `<div class="mcp-toolsel">
          <div class="row-btns"><span class="muted small">Untick tools the agent shouldn't see.</span><span class="spacer"></span><button class="link small" data-mcp-all="${n}" type="button">all</button><button class="link small" data-mcp-none="${n}" type="button">none</button><button class="link small" data-mcp-ro="${n}" type="button">read-only only</button></div>
          ${s.tools.map((t) => `<label class="check tool-row" title="${esc(t.description)}"><input type="checkbox" data-mcp-tool="${n}" value="${esc(t.name)}" ${dis.has(t.name) ? "" : "checked"} /> <code>${esc(t.name)}</code>${t.readOnly ? ` <span class="badge ok">read</span>` : ""} <span class="muted small">${esc((t.description || "").split("\n")[0].slice(0, 110))}</span></label>`).join("")}
        </div>` : ""}
      </div>`;
    }).join("");
    const q = (sel, fn) => el.querySelectorAll(sel).forEach((b) => b.addEventListener(b.type === "checkbox" ? "change" : "click", () => fn(b)));
    const enc = encodeURIComponent;
    q("[data-mcp-restart]", (b) => mcpAction(`/api/mcp/servers/${enc(b.dataset.mcpRestart)}/restart`, "POST", null, b, "Reconnect"));
    q("[data-mcp-del]", (b) => lmwAsk(`Remove “${b.dataset.mcpDel}”? Its saved token/login on the rig is deleted too.`, { ok: "Remove", danger: true }).then((ok) => ok && mcpAction(`/api/mcp/servers/${enc(b.dataset.mcpDel)}`, "DELETE", null, b, "Remove")));
    q("[data-mcp-toggle]", (b) => mcpAction(`/api/mcp/servers/${enc(b.dataset.mcpToggle)}`, "PATCH", { disabled: !b.checked }));
    q("[data-mcp-signout]", (b) => lmwAsk(`Sign out of “${b.dataset.mcpSignout}”? The saved login on the rig is deleted.`, { ok: "Sign out" }).then((ok) => ok && mcpAction(`/api/mcp/servers/${enc(b.dataset.mcpSignout)}/oauth/signout`, "POST", null, b, "Sign out")));
    q("[data-mcp-signin]", (b) => oauthSignIn(b.dataset.mcpSignin, b));
    q("[data-mcp-relay]", (b) => relayPrompt());
    q("[data-mcp-edit]", (b) => openSetup(CAT.PRESETS.find((p) => p.id === b.dataset.mcpEdit)));
    q("[data-mcp-tools]", (b) => { const n = b.dataset.mcpTools; mcpState.openTools.has(n) ? mcpState.openTools.delete(n) : mcpState.openTools.add(n); renderMcp(mcpState.data); });
    const saveTools = (name, disabled) => mcpAction(`/api/mcp/servers/${enc(name)}`, "PATCH", { disabledTools: disabled });
    q("[data-mcp-tool]", (b) => {
      const name = b.dataset.mcpTool;
      saveTools(name, [...el.querySelectorAll(`[data-mcp-tool="${CSS.escape(name)}"]`)].filter((i) => !i.checked).map((i) => i.value));
    });
    const srv = (n) => servers.find((s) => s.name === n);
    q("[data-mcp-all]", (b) => saveTools(b.dataset.mcpAll, []));
    q("[data-mcp-none]", (b) => saveTools(b.dataset.mcpNone, srv(b.dataset.mcpNone).tools.map((t) => t.name)));
    q("[data-mcp-ro]", (b) => saveTools(b.dataset.mcpRo, srv(b.dataset.mcpRo).tools.filter((t) => !t.readOnly).map((t) => t.name)));
  }

  async function oauthSignIn(name, btn) {
    // Open the window right away (popup blockers allow it only inside the click), then point it at the sign-in page.
    const w = window.open("about:blank", "_blank");
    try { if (w) w.document.write("<p style='font-family:system-ui'>Preparing sign-in…</p>"); } catch {}
    try {
      const data = await helperJson(`/api/mcp/servers/${encodeURIComponent(name)}/oauth/start`, { method: "POST", body: JSON.stringify({ redirectBase: helperBase() }) });
      renderMcp(data);
      const s = data.servers.find((x) => x.name === name);
      if (s?.status === "connected") { w?.close(); toast(`${name} is already signed in`); return; }
      if (!s?.authUrl) { w?.close(); return toast(s?.error || "The server didn't provide a sign-in link.", true); }
      if (w) w.location.href = s.authUrl; else { window.open(s.authUrl, "_blank"); }
      toast("Finish signing in in the new tab…");
      const t0 = Date.now();
      while (Date.now() - t0 < 300000) {
        await new Promise((r) => setTimeout(r, 2500));
        if (modal.classList.contains("hidden") && w?.closed) break;
        const d = await helperJson("/api/mcp").catch(() => null);
        const x = d?.servers?.find((y) => y.name === name);
        if (x?.status === "connected") { renderMcp(d); await connectHelper(true); renderToolsTable(); renderInfo(); toast(`✓ ${name} connected (${x.tools.length} tools)`); return; }
      }
    } catch (e) { try { w?.close(); } catch {} toast(e.message, true); }
  }

  async function relayCallback(url) {
    const r = await helperJson("/api/mcp/relay-callback", { method: "POST", body: JSON.stringify({ url }), timeout: 40000 });
    if (!r.ok) throw new Error(r.error || `The sign-in page answered ${r.status}: ${r.message || ""}`);
    return r;
  }
  async function relayPrompt() {
    const url = await lmwAskText("Paste the full address of the localhost page your browser landed on after approving Google sign-in (it starts with http://localhost:8000/oauth2callback?…):", { ok: "Send to the rig", placeholder: "http://localhost:…" });
    if (!url) return;
    relayCallback(url.trim()).then((r) => toast("✓ Sign-in finished on the rig. Ask the agent again." + (r.message ? "" : ""))).catch((e) => toast(e.message, true));
  }

  async function loadMcp() {
    if (!helperBase()) { $("#mcp-list").innerHTML = `<div class="muted small">Connect the helper first (Connection tab).</div>`; renderPresets(); return; }
    try { renderMcp(await helperJson("/api/mcp")); } catch (e) { $("#mcp-list").innerHTML = `<div class="err-text small">${esc(e.message)}</div>`; renderPresets(); }
    if (A.info && !A.info.features?.includes("mcp-test")) $("#mcp-list").insertAdjacentHTML("afterbegin", `<div class="msg error">Your rig helper is an older version. Restart it with <code>npx github:redcommand025/lmstudio-web</code> to get Test, Sign in and secret protection.</div>`);
  }
  async function mcpAction(path, method, body, btn, label) {
    if (btn && btn.tagName === "BUTTON") { btn.disabled = true; btn.textContent = "…"; }
    try {
      renderMcp(await helperJson(path, { method, body: body ? JSON.stringify(body) : undefined }));
      await connectHelper(true); renderToolsTable(); renderInfo();
      return true;
    } catch (e) { toast(e.message, true); loadMcp(); return false; }
    finally { if (btn && btn.tagName === "BUTTON" && btn.isConnected) { btn.disabled = false; if (label) btn.textContent = label; } }
  }
  function customConfig() {
    const name = $("#mcp-name").value.trim().replace(/[^\w.-]/g, "-");
    if (!name) throw new Error("Give it a name.");
    const type = $("#mcp-type").value;
    let cfg;
    if (type === "stdio") {
      const command = $("#mcp-command").value.trim();
      if (!command) throw new Error("Enter a command (e.g. npx).");
      cfg = { command, args: $("#mcp-args").value.split("\n").map((s) => s.trim()).filter(Boolean) };
      const env = kv($("#mcp-env").value, "=");
      if (Object.keys(env).length) cfg.env = env;
    } else {
      const url = $("#mcp-url").value.trim();
      if (!url) throw new Error("Enter the server URL.");
      cfg = { url, type };
      const headers = kv($("#mcp-headers").value, ":");
      if (Object.keys(headers).length) cfg.headers = headers;
      if ($("#mcp-oauth").checked) cfg.auth = "oauth";
    }
    return { name, cfg };
  }
  $("#mcp-test-btn").addEventListener("click", () => {
    let r; try { r = customConfig(); } catch (e) { return ($("#mcp-add-msg").textContent = e.message); }
    let res = $("#mcp-custom-result");
    if (!res) { res = document.createElement("div"); res.id = "mcp-custom-result"; res.className = "ms-result hidden"; $("#mcp-add-btn").closest(".row-btns").after(res); }
    runTest(r.name, r.cfg, $("#mcp-test-btn"), res, $("#mcp-add-msg"));
  });
  $("#mcp-add-btn").addEventListener("click", async () => {
    let r; try { r = customConfig(); } catch (e) { return ($("#mcp-add-msg").textContent = e.message); }
    $("#mcp-add-msg").textContent = "Connecting… (first run may download the server)";
    const ok = await mcpAction(`/api/mcp/servers/${encodeURIComponent(r.name)}`, "PUT", r.cfg, $("#mcp-add-btn"), "Add & connect");
    $("#mcp-add-btn").disabled = false; $("#mcp-add-btn").textContent = "Add & connect";
    $("#mcp-add-msg").textContent = ok ? `Added "${r.name}". Check its status above.` : "";
    if (ok) { $("#mcp-env").value = ""; $("#mcp-headers").value = ""; }
  });
  $("#mcp-json-save").addEventListener("click", async () => {
    let j;
    try { j = JSON.parse($("#mcp-json").value); } catch (e) { $("#mcp-json-msg").textContent = "Invalid JSON: " + e.message; return; }
    $("#mcp-json-msg").textContent = "Saving and reconnecting…";
    const ok = await mcpAction("/api/mcp", "PUT", { mcpServers: j.mcpServers ?? j });
    $("#mcp-json-msg").textContent = ok ? "Saved ✓" : "";
  });

  // ---------- Public API ----------

// ---------- Scheduled Routines UI & Browser/Search Config (v2.0.0) ----------
  let rtData = { routines: [], unreadTotal: 0, runningIds: [] };
  function updateRoutinesBadge(n) {
    const count = Math.max(0, Number(n) || 0);
    for (const id of ["#routines-badge", "#tab-routines-badge"]) {
      const el = $(id);
      if (!el) continue;
      el.textContent = count > 99 ? "99+" : String(count);
      show(el, count > 0);
    }
  }
  function fmtRtTime(ts) {
    if (!ts) return "—";
    try { return new Date(ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }); }
    catch { return String(ts); }
  }
  function openRoutineForm(r = null) {
    const wrap = $("#rt-form-wrap");
    if (!wrap) return;
    $("#rt-form-title").textContent = r ? `Edit routine: ${r.name}` : "New routine";
    $("#rt-edit-id").value = r?.id || "";
    $("#rt-name").value = r?.name || "";
    $("#rt-schedule").value = r?.schedule || "@daily 09:00";
    $("#rt-prompt").value = r?.prompt || "";
    $("#rt-approve").value = r?.autoApprove || "read";
    $("#rt-steps").value = r?.maxSteps || 15;
    $("#rt-model").value = r?.model || "";
    $("#rt-form-msg").textContent = "";
    show(wrap, true);
    $("#rt-name").focus();
  }
  function closeRoutineForm() { show($("#rt-form-wrap"), false); }

  async function loadRoutines() {
    const listEl = $("#rt-list");
    if (!listEl) return;
    if (!helperBase()) { listEl.innerHTML = '<div class="muted small">Connect your rig helper first to manage scheduled routines.</div>'; return; }
    try {
      rtData = await helperJson("/api/routines", { timeout: 10000 });
      updateRoutinesBadge(rtData.unreadTotal || 0);
      renderRoutines();
    } catch (e) {
      listEl.innerHTML = `<div class="err-text small">Couldn't load routines: ${esc(e.message)}</div>`;
    }
  }

  function renderRoutines() {
    const listEl = $("#rt-list");
    if (!listEl) return;
    const items = rtData.routines || [];
    if (!items.length) {
      listEl.innerHTML = '<div class="rt-empty muted small">No scheduled routines yet. Click <b>＋ New routine</b> to automate recurring checks or reports on your rig.</div>';
      return;
    }
    listEl.innerHTML = items.map((r) => {
      const running = !!r.running || (rtData.runningIds || []).includes(r.id);
      const unread = Number(r.unreadCount) || 0;
      const hist = (r.history || []).slice(0, 8);
      return `<div class="rt-card ${r.enabled ? "" : "paused"}" data-rt-id="${esc(r.id)}">
        <div class="rt-head">
          <span class="rt-dot ${running ? "running" : r.enabled ? "on" : "off"}" title="${running ? "Running" : r.enabled ? "Active" : "Paused"}"></span>
          <div class="rt-meta">
            <div class="rt-name">${esc(r.name)} ${unread ? `<span class="rt-badge">${unread} new</span>` : ""}</div>
            <div class="rt-sub muted small">
              <span class="rt-sched">${esc(r.scheduleLabel || r.schedule)}</span>
              · approve: ${esc(r.autoApprove || "read")}
              · next: ${r.enabled ? esc(fmtRtTime(r.nextRunAt)) : "paused"}
            </div>
          </div>
        </div>
        <div class="rt-actions">
          <button type="button" class="btn xs ${r.enabled ? "" : "primary"}" data-rt-toggle="${esc(r.id)}">${r.enabled ? "Pause" : "Resume"}</button>
          ${running
            ? `<button type="button" class="btn xs danger" data-rt-stop="${esc(r.id)}">Stop</button>`
            : `<button type="button" class="btn xs primary" data-rt-run="${esc(r.id)}">Run now</button>`}
          <button type="button" class="btn xs" data-rt-edit="${esc(r.id)}">Edit</button>
          <button type="button" class="btn xs danger" data-rt-del="${esc(r.id)}">Delete</button>
          ${hist.length ? `<button type="button" class="link rt-hist-btn" data-rt-hist="${esc(r.id)}">History (${hist.length})</button>` : ""}
        </div>
        ${hist.length ? `<div class="rt-hist hidden" data-rt-hist-box="${esc(r.id)}">${hist.map((h) => `
          <div class="rt-hist-row ${h.unread ? "unread" : ""}">
            <div class="rt-hist-meta">
              <span class="badge ${h.status === "done" ? "done" : h.status === "error" ? "error" : "cancelled"}">${esc(h.status)}</span>
              <span class="muted small">${esc(fmtRtTime(h.startedAt))} · ${Math.max(1, Math.round((h.durationMs || 0) / 1000))}s · ${esc(h.trigger || "schedule")}</span>
            </div>
            <pre class="rt-hist-out">${esc(h.summary || "")}</pre>
          </div>`).join("")}</div>` : ""}
      </div>`;
    }).join("");

    listEl.querySelectorAll("[data-rt-toggle]").forEach((btn) => btn.addEventListener("click", async () => {
      const id = btn.dataset.rtToggle, r = items.find((x) => x.id === id);
      if (!r) return;
      btn.disabled = true;
      try { await helperJson(`/api/routines/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ enabled: !r.enabled }) }); await loadRoutines(); }
      catch (e) { toast(e.message, true); btn.disabled = false; }
    }));
    listEl.querySelectorAll("[data-rt-run]").forEach((btn) => btn.addEventListener("click", async () => {
      const id = btn.dataset.rtRun;
      btn.disabled = true; btn.textContent = "Running…";
      try { await helperJson(`/api/routines/${encodeURIComponent(id)}/run`, { method: "POST", timeout: 300000 }); await loadRoutines(); toast("Routine finished"); }
      catch (e) { toast(e.message, true); await loadRoutines(); }
    }));
    listEl.querySelectorAll("[data-rt-stop]").forEach((btn) => btn.addEventListener("click", async () => {
      const id = btn.dataset.rtStop;
      btn.disabled = true;
      try { await helperJson(`/api/routines/${encodeURIComponent(id)}/stop`, { method: "POST" }); await loadRoutines(); }
      catch (e) { toast(e.message, true); }
    }));
    listEl.querySelectorAll("[data-rt-edit]").forEach((btn) => btn.addEventListener("click", () => {
      const r = items.find((x) => x.id === btn.dataset.rtEdit);
      if (r) openRoutineForm(r);
    }));
    listEl.querySelectorAll("[data-rt-del]").forEach((btn) => btn.addEventListener("click", async () => {
      const id = btn.dataset.rtDel, r = items.find((x) => x.id === id);
      if (!r) return;
      const ok = await lmwAsk(`Delete routine "${r.name}" and its run history?`, { ok: "Delete", danger: true });
      if (!ok) return;
      try { await helperJson(`/api/routines/${encodeURIComponent(id)}`, { method: "DELETE" }); await loadRoutines(); }
      catch (e) { toast(e.message, true); }
    }));
    listEl.querySelectorAll("[data-rt-hist]").forEach((btn) => btn.addEventListener("click", async () => {
      const id = btn.dataset.rtHist;
      const box = listEl.querySelector(`[data-rt-hist-box="${id}"]`);
      if (!box) return;
      const opening = box.classList.toggle("hidden") === false;
      const r = items.find((x) => x.id === id);
      if (opening && r && r.unreadCount > 0) {
        try { await helperJson(`/api/routines/${encodeURIComponent(id)}/read`, { method: "POST" }); await loadRoutines(); } catch {}
      }
    }));
  }

  $("#rt-new-btn")?.addEventListener("click", () => openRoutineForm(null));
  $("#rt-refresh")?.addEventListener("click", loadRoutines);
  $("#rt-form-cancel")?.addEventListener("click", closeRoutineForm);
  $("#rt-cancel-btn")?.addEventListener("click", closeRoutineForm);
  modal.querySelectorAll("[data-rt-preset]").forEach((b) => b.addEventListener("click", () => { $("#rt-schedule").value = b.dataset.rtPreset; }));
  $("#rt-save-btn")?.addEventListener("click", async () => {
    const id = $("#rt-edit-id").value.trim();
    const payload = {
      name: $("#rt-name").value.trim(),
      schedule: $("#rt-schedule").value.trim(),
      prompt: $("#rt-prompt").value.trim(),
      autoApprove: $("#rt-approve").value,
      maxSteps: Math.max(1, Math.min(50, Number($("#rt-steps").value) || 15)),
      model: $("#rt-model").value.trim(),
    };
    $("#rt-form-msg").textContent = "Saving…";
    try {
      if (id) await helperJson(`/api/routines/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(payload) });
      else await helperJson("/api/routines", { method: "POST", body: JSON.stringify(payload) });
      closeRoutineForm();
      await loadRoutines();
      toast(id ? "Routine updated" : "Routine created");
    } catch (e) {
      $("#rt-form-msg").textContent = e.message;
    }
  });

  $("#ag-save-browser")?.addEventListener("click", async () => {
    try {
      await helperJson("/api/config", {
        method: "PUT",
        body: JSON.stringify({
          browser: { persistentProfile: !!$("#ag-browser-persist")?.checked },
          searchEndpoint: ($("#ag-search-endpoint")?.value || "").trim(),
        }),
      });
      toast("Browser & search settings saved");
      await connectHelper(true);
      renderInfo();
    } catch (e) { toast(e.message, true); }
  });
  $("#ag-browser-clear")?.addEventListener("click", async () => {
    const ok = await lmwAsk("Clear the rig's persistent browser profile? This signs out of any sites saved in the headless browser.", { ok: "Clear profile", danger: true });
    if (!ok) return;
    try {
      await helperJson("/api/browser/profile", { method: "DELETE" });
      toast("Browser profile cleared");
      await connectHelper(true);
      renderInfo();
    } catch (e) { toast(e.message, true); }
  });

  window.Agent = {
    get busy() { return A.cur.busy; },
    get current() { return A.cur; },
    init() { if (state.mode === "agent") ensureSkillBodies(); connectHelper(true).then(() => { if (state.mode === "agent" && !A.cur.history.length) setEmpty(); }); },
    activate() { renderHelperStatus(); renderUsage(); if (helperBase() && !A.helperOk) connectHelper(true).then(setEmpty); },
    // Show a fresh, empty task in the given pane (a running task elsewhere is left alone).
    reset(pane) { A.cur = newCtx(null, [], pane || L.mountPane(L.newPane())); renderUsage(); setEmpty(); },
    // Show a saved task that isn't running.
    // A task that isn't shown (a queued message for a chat that isn't open): same as open() but leaves the view alone.
    makeCtx(conv, messages) { const c = newCtx(conv.id, messages.map((m) => ({ ...m })), L.newPane()); c.skillOverrides = { ...(conv.agent_settings?.skills || {}) }; renderHistory(c); return c; },
    open(conv, messages, pane) { A.cur = newCtx(conv.id, messages.map((m) => ({ ...m })), pane || L.mountPane(L.newPane())); A.cur.skillOverrides = { ...(conv.agent_settings?.skills || {}) }; renderUsage(); renderHistory(A.cur); window.LMWOutbox?.decorate(A.cur.pane, conv.id); window.LMWLong?.onOpen(conv.id, null, A.cur); },
    // Show a task that is running (or finished in the background); its pane is already mounted.
    attach(ctx) { A.cur = ctx; renderUsage(); setEmpty(); L.updateSend(); },
    // Re-attach to a task still running on the rig (after a reload, or started on another device).
    attachRemote(conv, s, pane) {
      const ctx = newCtx(conv?.id || s.convId, [], pane);
      ctx.model = s.model || state.model;
      ctx.skillOverrides = { ...(conv?.agent_settings?.skills || {}) };
      ctx.status = s.status; ctx.remote = true;
      if (s.progress || s.stage) { L.initProg(ctx); if (s.progress) { ctx.prog.source = "helper"; Object.assign(ctx.prog, s.progress); ctx.prog.stage = s.progress.stage || s.stage; ctx.prog.text = s.progress.text || ""; } else ctx.prog.stage = s.stage; ctx.prog.phaseSeen = !!L.rigPhases; if (s.createdAt) ctx.prog.startedAt = s.createdAt; }
      if (L.isShown(pane)) A.cur = ctx;
      L.registerRun(ctx);
      bindAgentRun(ctx, s.id, true);
      renderUsage(ctx);
      L.updateSend();
      return ctx;
    },
    submit,
    // Message actions: redraw a task after its history changed, re-run it from the end of the (already truncated) history, or carry on.
    prependHistory(pane, msgs, add) { if (!A.cur) return; if (Array.isArray(add)) { const have = new Set(A.cur.history.map((m) => m.id).filter(Boolean)); A.cur.history.splice(0, 0, ...add.filter((m) => !have.has(m.id)).map((m) => ({ ...m }))); } const snap = L.captureScroll?.(); renderHistory(A.cur, { keepScroll: snap }); },
    rerender(ctx, opts) { renderHistory(ctx, opts); renderUsage(ctx); setEmpty(); },
    async rerunFrom(ctx, opts = {}) {
      if (opts.model) ctx.model = opts.model;
      ctx.levelOverride = opts.level || null;
      renderHistory(ctx); renderUsage(ctx);
      await ensureSkillBodies();
      return runLoop(ctx);
    },
    async continueRun(ctx) {
      const last = ctx.history[ctx.history.length - 1];
      if (last && last.role === "assistant" && !last.tool_calls?.length) {
        const msg = { role: "user", content: "Continue from where you stopped." };
        ctx.history.push(msg);
        ctx.pane.appendChild(userRow(msg.content, msg));
        await persist(ctx, msg);
      }
      await ensureSkillBodies();
      return runLoop(ctx);
    },
    stop: () => stop(A.cur),
    openSettings: openAgentSettings,
    onRoutinesEvent(ev) { if (typeof ev?.unreadTotal === "number") updateRoutinesBadge(ev.unreadTotal); if (!modal.classList.contains("hidden") && modal.querySelector('.as-tab[data-tab="routines"]')?.classList.contains("active")) loadRoutines(); },
    openAiTools, textModeFor: (ctx) => textModeFor(ctx), renderUsage: (ctx) => renderUsage(ctx),
    allSkills, activeSkills, skillMode, skillMatchReason, systemPrompt, ensureSkillBodies,
    get workspaceHints() { return A.workspaceHints; },
    _state: A,
  };
};


(() => {
  // Help subtitles: agent
  const HELP_AGENT = {
    "start=>.as-pane[data-pane=connection]": "Check the helper connection and choose where the agent works on your PC.",
    "#ag-roots": "Folders on your PC the agent may use; put one folder on each line.",
    "after=>.as-pane h4~~Browser": "Set whether the agent's browser keeps logins and which service it uses for searches.",
    "#ag-browser-persist": "Keep website logins between browser sessions on your PC.",
    "#ag-search-endpoint": "Enter a SearXNG address that returns JSON, or leave blank for DuckDuckGo.",
    "start=>.as-pane[data-pane=approvals]": "Decide which agent actions run without asking for your approval first.",
    "#ap-read": "Skip approval for actions that only look at files, pages, or other information.",
    "#ap-edit": "Let the agent create and change files without asking each time.",
    "#ap-cmd": "Run terminal commands without asking, except commands flagged as dangerous.",
    "#ap-browser": "Let the agent interact with websites without requesting approval for each action.",
    "#ap-mcp": "Allow tools from connected MCP services to run without asking.",
    "#ap-memory": "Let the agent save or forget memories without asking you first.",
    "#ap-all": "Approve every category of action automatically; use only when you trust the task.",
    "#ap-steps": "Stop a run after this many tool steps, up to 500.",
    "before=>#tools-table~~~~#tools-table [data-on], #tools-table [data-allow]": "On makes a tool available to the agent; Always allow skips its approval prompt.",
    "after=>.as-pane h4~~Connected~~[data-mcp-toggle]": "Services already connected to your helper; switch one off to hide its tools.",
    "after=>.as-pane h4~~Add a tool~~#mcp-search": "Search the catalog or pick a category to connect another service.",
    "#ms-name": "The name used to identify this connection in your list of servers.",
    "before=>#ms-fields~~~~#ms-fields input, #ms-fields select, #ms-fields textarea": "Fill in the connection details required by this service; follow the steps above.",
    "end=>.mcp-add > summary": "Connect a server that isn't in the catalog by entering its command or address.",
    "#mcp-name": "A unique name for this server, e.g. files.",
    "#mcp-type": "Choose Local command for a program on your PC, or a remote option for a URL.",
    "#mcp-command": "Program the helper starts on your PC, e.g. npx.",
    "#mcp-args": "Arguments passed to that program; enter one argument per line.",
    "#mcp-env": "Settings or tokens passed to the local program, one KEY=value per line.",
    "#mcp-url": "Address of the remote MCP server.",
    "#mcp-headers": "Extra request headers, such as an authorization token, one per line.",
    "#mcp-oauth": "Sign in through the service instead of entering an access token.",
    "end=>.mcp-json > summary~~~~#mcp-json": "Paste or edit a complete server configuration, then save to reconnect.",
    "#in-rules": "Rules included in every agent task, e.g. run the tests after changing code.",
    "#in-protocol": "Choose how the model calls tools; Auto is recommended for most models.",
    "#in-outlimit": "Limit how much of each tool result is passed back to the model.",
    "#rt-name": "A short name to recognize this scheduled task.",
    "#rt-schedule": "Enter when it runs, e.g. @daily 09:00, or tap a preset below.",
    "#rt-prompt": "The task the agent should perform each time this routine runs.",
    "#rt-approve": "Choose which actions this routine may perform while you are away.",
    "#rt-steps": "Maximum tool steps for each run of this routine.",
    "#rt-model": "Enter a specific model name, or leave blank to use the loaded model.",
    "end=>#skill-add > summary": "Write your own instructions that the agent can load for certain tasks.",
    "#sk-name": "A name to recognize this skill in the list.",
    "#sk-keys": "Turn this skill on automatically when the task mentions one of these keywords.",
    "#sk-desc": "A brief explanation shown in your skills list.",
    "#sk-body": "The instructions the model receives whenever this skill is enabled.",
  };
  window.LMWUI?.hints("agent", HELP_AGENT, "");
})();
