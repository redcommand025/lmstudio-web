/* LM Studio Web — Agent mode.
 * A Cline-style agent loop in the browser: the model (LM Studio, OpenAI-compatible
 * tool calling or a text-tag fallback) plans and calls tools; tools execute on the
 * user's rig through the rig helper (agent-server/), including MCP servers. */
// Started by app.js (window.__startAgent) once the core app and window.LMW are ready.
window.__startAgent = () => {
  "use strict";
  const L = window.LMW;
  if (!L) return;
  const { $, esc, toast, show, setMsg, state } = L;

  const DEFAULT_PREFS = {
    protocol: "auto",
    autoApprove: { readOnly: true, edits: false, commands: false, browser: false, mcp: false, all: false, tools: [] },
    maxSteps: 25,
    instructions: "",
    disabledTools: [],
    toolOutputLimit: 12000,
  };
  const A = {
    busy: false,
    tools: [],          // from helper
    info: null,         // helper /api/info
    helperOk: false,
    planAct: "act",
    history: [],        // DB-shaped messages for the current task
    abort: null,        // AbortController for the current model stream / tool
    pendingApproval: null,
    stopRequested: false,
    lastUsage: null,
  };
  const prefs = () => {
    const p = state.settings.agent_prefs || {};
    return { ...DEFAULT_PREFS, ...p, autoApprove: { ...DEFAULT_PREFS.autoApprove, ...(p.autoApprove || {}) } };
  };

  // ---------- Helper client ----------
  const helperBase = () => (state.settings.agent_url || "").trim().replace(/\/+$/, "");
  class HelperError extends Error {}
  async function helperFetch(path, opts = {}, override) {
    const { timeout, ...rest } = opts;
    opts = rest;
    const base = override?.url ?? helperBase();
    const token = override?.token ?? state.settings.agent_token ?? "";
    if (!base) throw new HelperError("No rig helper connected. Open Agent settings → Connection.");
    let res;
    try {
      const init = { ...opts, headers: { "Content-Type": "application/json", Authorization: "Bearer " + token.trim(), ...(opts.headers || {}) } };
      res = timeout ? await window.fetchWithTimeout(base + path, init, timeout) : await fetch(base + path, init);
    } catch (e) {
      if (e.name === "AbortError") throw e;
      if (e.name === "TimeoutError") throw new HelperError(`The rig helper at ${base} didn't answer within ${Math.round(timeout / 1000)}s. Is it running, and is its tunnel up?`);
      if (location.protocol === "https:" && /^http:\/\//i.test(base)) throw new HelperError("The helper URL is http://, which browsers block from this https site. Use the https tunnel URL (cloudflared).");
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
    } catch (e) {
      A.helperOk = false;
      if (!quiet) toast(e.message, true);
    }
    renderHelperStatus();
    return A.helperOk;
  }
  function renderHelperStatus() {
    const btn = $("#helper-status");
    const enabled = activeTools().length;
    btn.querySelector(".dot").className = "dot " + (A.helperOk ? "green" : helperBase() ? "red" : "");
    btn.querySelector(".label").textContent = A.helperOk ? `Helper · ${enabled} tools` : helperBase() ? "Helper offline" : "Connect helper";
  }

  // ---------- Tools ----------
  function activeTools() {
    const off = new Set(prefs().disabledTools);
    return A.tools.filter((t) => !off.has(t.name));
  }
  function toolsForMode() {
    const t = activeTools();
    return A.planAct === "plan" ? t.filter((x) => x.readOnly) : t;
  }
  function cleanSchema(schema) {
    const s = JSON.parse(JSON.stringify(schema || { type: "object", properties: {} }));
    delete s.$schema;
    if (!s.type) s.type = "object";
    if (s.type === "object" && !s.properties) s.properties = {};
    return s;
  }
  function openAiTools() {
    return toolsForMode().map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: cleanSchema(t.parameters) } }));
  }
  const toolDef = (name) => A.tools.find((t) => t.name === name);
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
    const c = category(t);
    if (t.readOnly && ap.readOnly) return true;
    if (c === "edit" && ap.edits) return true;
    if (c === "command" && ap.commands) return true;
    if (c === "browser" && ap.browser) return true;
    if (c === "mcp" && ap.mcp) return true;
    return false;
  }

  // ---------- Prompt ----------
  function systemPrompt(protocol) {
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
      for (const t of toolsForMode()) lines.push(`## ${t.name}\n${t.description}\nParameters (JSON Schema): ${JSON.stringify(cleanSchema(t.parameters))}`);
    }
    return lines.join("\n");
  }

  // Build the OpenAI messages array from stored history.
  function buildMessages(protocol) {
    const out = [{ role: "system", content: systemPrompt(protocol) }];
    const limit = prefs().toolOutputLimit || 12000;
    const clip = (s) => (s && s.length > limit ? s.slice(0, limit / 2) + `\n…[${s.length - limit} chars truncated]…\n` + s.slice(-limit / 2) : s || "");
    const h = A.history;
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
          out.push(msg);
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
  async function callModel(onUpdate) {
    const p = prefs();
    const protocol = p.protocol === "xml" ? "xml" : "native";
    const body = {
      model: state.model,
      messages: buildMessages(protocol),
      stream: true,
      stream_options: { include_usage: true },
      temperature: Number(state.settings.temperature ?? 0.7),
    };
    const tools = openAiTools();
    if (protocol === "native" && tools.length) { body.tools = tools; body.tool_choice = "auto"; }
    const ctrl = new AbortController();
    A.abort = ctrl;
    const res = await L.rigFetch("/v1/chat/completions", { method: "POST", body: JSON.stringify(body), signal: ctrl.signal });
    if (!res.ok) throw new Error(`The model returned an error: ${await L.readError(res)}`);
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
        if (!j) continue;
        if (j.error) throw new Error(j.error.message || String(j.error));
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
    A.abort = null;
    let toolCalls = calls.filter(Boolean);
    if (!toolCalls.length && p.protocol !== "native" && /<tool_call>/.test(content)) toolCalls = parseXmlCalls(content);
    if (!usage) usage = { prompt_tokens: Math.round(promptChars / 4), completion_tokens: Math.round((content.length + reasoning.length) / 4), estimated: true };
    A.lastUsage = usage;
    renderUsage();
    const full = (reasoning ? `<think>${reasoning}</think>\n\n` : "") + content;
    return { content: full, toolCalls };
  }

  function renderUsage() {
    const u = A.lastUsage;
    if (state.mode !== "agent") return;
    if (!u) return L.setUsage(A.history.length ? L.estimateTokens(A.history, systemPrompt(prefs().protocol)) : 0, A.history.length > 0);
    L.setUsage((u.prompt_tokens || 0) + (u.completion_tokens || 0), !!u.estimated);
  }

  // ---------- Tool execution ----------
  async function previewTool(name, args) {
    const t = toolDef(name);
    if (!t || t.source !== "builtin") return { ok: true, danger: [] };
    try { return await helperJson("/api/tools/preview", { method: "POST", body: JSON.stringify({ name, arguments: args }) }); }
    catch (e) { return { ok: false, error: e.message, danger: [] }; }
  }
  async function executeTool(name, args, onOutput) {
    const id = crypto.randomUUID();
    const ctrl = new AbortController();
    A.abort = ctrl;
    A.runningToolId = id;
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
    } finally { A.abort = null; A.runningToolId = null; }
  }

  // ---------- Rendering ----------
  const box = () => $("#messages");
  function clearView() { box().querySelectorAll(".row, .agent-row").forEach((r) => r.remove()); }
  function setEmpty() {
    const empty = $("#empty");
    show(empty, A.history.length === 0);
    if (state.mode !== "agent") return;
    empty.querySelector("h1").textContent = "What should the agent do?";
    const hint = $("#empty-hint");
    if (!helperBase()) hint.innerHTML = `Agent mode needs the rig helper running on your computer. <button class="link inline-link" id="empty-connect">Set it up →</button>`;
    else if (!A.helperOk) hint.innerHTML = `The rig helper isn't reachable. <button class="link inline-link" id="empty-connect">Check connection →</button>`;
    else hint.textContent = `${activeTools().length} tools ready · workspace ${A.info?.workspaceRoots?.[0] || ""} · ${A.planAct === "plan" ? "Plan mode (read-only)" : "Act mode"}`;
    $("#empty-connect")?.addEventListener("click", () => openAgentSettings("connection"));
  }
  function scrollDown(force) { const b = box(); if (force || L.nearBottom(b)) b.scrollTop = b.scrollHeight; }

  function userRow(text) {
    const row = document.createElement("div");
    row.className = "row user";
    row.innerHTML = `<div class="bubble"></div>`;
    row.querySelector(".bubble").textContent = text;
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
    md.innerHTML = visible ? L.renderMarkdown(visible) : "";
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
  function toolCard(call, argsObj) {
    const name = call.function.name;
    const t = toolDef(name);
    const cat = category(t);
    const el = document.createElement("div");
    el.className = "tool-card";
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
    if (display?.image?.data) el.querySelector(".tc-img").innerHTML = `<img alt="Tool screenshot" src="data:${esc(display.image.mime || "image/png")};base64,${display.image.data}" />`;
  }

  function renderHistory() {
    clearView();
    setEmpty();
    const b = box();
    let curRow = null;
    const cards = {};
    for (const m of A.history) {
      if (m.role === "user") { b.appendChild(userRow(m.content)); curRow = null; }
      else if (m.role === "assistant") {
        curRow = assistantRow();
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
    b.scrollTop = b.scrollHeight;
  }

  function noticeRow(html, actions = []) {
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
    box().appendChild(row);
    scrollDown(true);
    return row;
  }

  // ---------- Persistence ----------
  async function persist(msg) {
    if (!state.currentId) return;
    try {
      await L.insertMessage(state.currentId, msg.role, msg.content || "", state.model, {
        tool_calls: msg.tool_calls?.length ? msg.tool_calls : null,
        tool_call_id: msg.tool_call_id || null,
        name: msg.name || null,
        meta: msg.meta || null,
      });
      L.bumpConversation(state.currentId);
    } catch (e) { toast("Couldn't save to history: " + e.message, true); }
  }
  function slimDisplay(d) {
    if (!d) return null;
    const o = {};
    if (d.diff) o.diff = d.diff.length > 60000 ? d.diff.slice(0, 60000) + "\n… (diff truncated)" : d.diff;
    if (d.exitCode !== undefined) o.exitCode = d.exitCode;
    if (d.image?.data && d.image.data.length < 400000) o.image = d.image;
    return Object.keys(o).length ? o : null;
  }

  // ---------- Approval ----------
  function askApproval(el, name) {
    return new Promise((resolve) => {
      const ap = el.querySelector(".tc-approve");
      show(ap, true);
      setCardStatus(el, "waiting", "needs approval");
      el.classList.add("attention");
      scrollDown(true);
      const done = (ok) => {
        show(ap, false);
        el.classList.remove("attention");
        A.pendingApproval = null;
        if (ok && el.querySelector(".tc-always").checked) {
          const p = prefs();
          if (!p.autoApprove.tools.includes(name)) p.autoApprove.tools.push(name);
          savePrefs(p).catch(() => {});
        }
        resolve(ok);
      };
      el.querySelector(".tc-ok").onclick = () => done(true);
      el.querySelector(".tc-reject").onclick = () => done(false);
      A.pendingApproval = () => done(false);
      L.updateSend();
    });
  }

  // ---------- Agent loop ----------
  function setBusy(b) { A.busy = b; L.updateSend(); }

  async function submit(text) {
    if (!A.helperOk) {
      const ok = await connectHelper(true);
      if (!ok) { openAgentSettings("connection"); toast(helperBase() ? "Can't reach the rig helper" : "Connect the rig helper first", true); L.$("#input").value = text; return; }
    }
    if (!state.currentId) {
      try {
        const title = text.replace(/\s+/g, " ").slice(0, 60) + (text.length > 60 ? "…" : "");
        const c = await L.createConversation(title, state.model, "agent");
        state.currentId = c.id;
        L.renderSidebar();
      } catch (e) { toast(e.message, true); return; }
    }
    const msg = { role: "user", content: text };
    A.history.push(msg);
    show("#empty", false);
    box().appendChild(userRow(text));
    scrollDown(true);
    await persist(msg);
    await runLoop();
  }

  async function runLoop() {
    setBusy(true);
    A.stopRequested = false;
    const maxSteps = Math.max(1, Number(prefs().maxSteps) || 25);
    let step = 0;
    try {
      while (!A.stopRequested) {
        if (step >= maxSteps) {
          noticeRow(`Reached the limit of <b>${maxSteps}</b> steps for this run.`, [["Continue", () => runLoop(), true]]);
          break;
        }
        step++;
        // 1) Ask the model.
        const row = assistantRow();
        box().appendChild(row);
        setAssistantText(row, "", true);
        scrollDown(true);
        let raf = 0, latest = null;
        let resp;
        try {
          resp = await callModel((u) => {
            latest = u;
            if (!raf) raf = requestAnimationFrame(() => {
              raf = 0;
              const t = (latest.reasoning ? `<think>${latest.reasoning}${latest.content ? "</think>" : ""}\n\n` : "") + latest.content;
              setAssistantText(row, t, true);
              const pending = latest.calls.filter(Boolean).map((c) => c.function.name).filter(Boolean);
              row.querySelector(".calls").innerHTML = pending.length ? `<div class="muted small">Preparing ${esc(pending.join(", "))}…</div>` : "";
              scrollDown();
            });
          });
        } catch (e) {
          if (raf) cancelAnimationFrame(raf);
          if (e.name === "AbortError") { setAssistantText(row, latest?.content || "", false); row.querySelector(".calls").innerHTML = ""; if (!latest?.content) row.remove(); break; }
          setAssistantText(row, "", false);
          row.querySelector(".md").innerHTML = `<div class="err-text">${esc(e.message)}</div>`;
          if (/tool/i.test(e.message) && prefs().protocol !== "xml") row.querySelector(".md").insertAdjacentHTML("beforeend", `<div class="muted small">Tip: this model may not support native tool calling. Switch "Tool-calling format" to Text tags in Agent settings → Instructions.</div>`);
          break;
        }
        if (raf) cancelAnimationFrame(raf);
        setAssistantText(row, resp.content, false);
        row.querySelector(".calls").innerHTML = "";
        const amsg = { role: "assistant", content: resp.content, tool_calls: resp.toolCalls.length ? resp.toolCalls : null };
        A.history.push(amsg);
        await persist(amsg);
        if (!resp.toolCalls.length) {
          if (!resp.content.trim()) setAssistantText(row, "_(The model returned an empty reply.)_", false);
          break; // Task finished or the model is asking the user something.
        }

        // 2) Run each tool call.
        let halt = false;
        for (const call of resp.toolCalls) {
          const name = call.function.name;
          const args = safeParse(call.function.arguments);
          const el = toolCard(call, args);
          row.querySelector(".calls").appendChild(el);
          scrollDown(true);
          const finish = async (status, content, display, extraMeta = {}) => {
            setCardStatus(el, status, status === "done" ? "done" : status);
            setCardOutput(el, content, display, status === "error");
            const tmsg = { role: "tool", tool_call_id: call.id, name, content, meta: { status, args, display: slimDisplay(display), ...extraMeta } };
            A.history.push(tmsg);
            await persist(tmsg);
          };
          if (halt || A.stopRequested) { await finish("skipped", "Skipped: an earlier action was rejected or the run was stopped."); continue; }
          const t = toolDef(name);
          if (name === "__invalid__" || args === undefined) { await finish("error", `Error: the tool call could not be parsed as JSON. Send arguments as a valid JSON object.\nReceived: ${call.function.arguments}`); continue; }
          if (!t) { await finish("error", `Error: unknown tool "${name}". Available tools: ${toolsForMode().map((x) => x.name).join(", ")}`); continue; }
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
            const ok = await askApproval(el, name);
            if (!ok) {
              await finish("rejected", "The user rejected this action. Do not retry it; ask the user how they would like to proceed.");
              halt = true;
              continue;
            }
          }
          if (A.stopRequested) { await finish("skipped", "Skipped: the run was stopped."); continue; }
          setCardStatus(el, "running", "running…");
          let live = "";
          const outWrap = el.querySelector(".tc-out-wrap"), out = el.querySelector(".tc-out");
          const r = await executeTool(name, args, (chunk) => {
            live += chunk;
            show(outWrap, true);
            out.textContent = live.length > 20000 ? "…" + live.slice(-20000) : live;
            out.scrollTop = out.scrollHeight;
            scrollDown();
          });
          await finish(r.stopped ? "stopped" : r.ok ? "done" : "error", r.content || "", r.display, { ms: r.ms });
        }
        if (halt) { noticeRow("Action rejected. Tell the agent what to do instead, or start a new task."); break; }
      }
    } finally {
      A.abort = null;
      setBusy(false);
      if (A.stopRequested) noticeRow("Stopped.", [["Resume", () => runLoop(), true]]);
      A.stopRequested = false;
    }
  }

  function stop() {
    if (!A.busy) return;
    A.stopRequested = true;
    A.pendingApproval?.();
    A.abort?.abort();
  }

  // ---------- Plan / Act ----------
  document.querySelectorAll(".pa-btn").forEach((b) => b.addEventListener("click", () => setPlanAct(b.dataset.pa)));
  function setPlanAct(m) {
    A.planAct = m;
    document.querySelectorAll(".pa-btn").forEach((b) => b.classList.toggle("active", b.dataset.pa === m));
    document.body.classList.toggle("plan-mode", m === "plan");
    if (!A.history.length) setEmpty();
  }

  // ---------- Settings persistence ----------
  async function savePrefs(p) { await L.saveSettings({ agent_prefs: p }); }

  // ---------- Agent settings modal ----------
  const PRESETS = [
    { label: "Filesystem", name: "filesystem", type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "{WORKSPACE}"] },
    { label: "Fetch", name: "fetch", type: "stdio", command: "uvx", args: ["mcp-server-fetch"] },
    { label: "Memory", name: "memory", type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] },
    { label: "Sequential thinking", name: "sequential-thinking", type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-sequential-thinking"] },
    { label: "Playwright browser", name: "playwright", type: "stdio", command: "npx", args: ["-y", "@playwright/mcp@latest", "--headless"] },
    { label: "GitHub (remote)", name: "github", type: "http", url: "https://api.githubcopilot.com/mcp/", headers: "Authorization: Bearer YOUR_GITHUB_TOKEN" },
    { label: "Git", name: "git", type: "stdio", command: "uvx", args: ["mcp-server-git", "--repository", "{WORKSPACE}"] },
    { label: "Everything (test)", name: "everything", type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-everything"] },
  ];
  const modal = $("#agent-settings");
  function openAgentSettings(tab = "connection") {
    const p = prefs();
    $("#ag-url").value = state.settings.agent_url || "";
    $("#ag-token").value = state.settings.agent_token || "";
    $("#ap-read").checked = p.autoApprove.readOnly;
    $("#ap-edit").checked = p.autoApprove.edits;
    $("#ap-cmd").checked = p.autoApprove.commands;
    $("#ap-browser").checked = p.autoApprove.browser;
    $("#ap-mcp").checked = p.autoApprove.mcp;
    $("#ap-all").checked = p.autoApprove.all;
    $("#ap-steps").value = p.maxSteps;
    $("#in-rules").value = p.instructions || "";
    $("#in-protocol").value = p.protocol;
    $("#in-outlimit").value = p.toolOutputLimit;
    $("#as-saved").textContent = "";
    setMsg($("#ag-conn-msg"), "");
    renderInfo();
    renderToolsTable();
    renderPresets();
    show(modal, true);
    switchTab(tab);
    L.closeSidebar();
    if (helperBase()) connectHelper(true).then(() => { renderInfo(); renderToolsTable(); loadMcp(); });
  }
  function switchTab(tab) {
    modal.querySelectorAll(".as-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    modal.querySelectorAll(".as-pane").forEach((p) => show(p, p.dataset.pane === tab));
    if (tab === "mcp") loadMcp();
  }
  modal.querySelectorAll(".as-tab").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
  $("#agent-settings-close").addEventListener("click", () => show(modal, false));
  modal.addEventListener("click", (e) => { if (e.target === modal) show(modal, false); });
  $("#open-agent-settings").addEventListener("click", () => openAgentSettings());
  $("#helper-status").addEventListener("click", () => openAgentSettings(A.helperOk ? "tools" : "connection"));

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
      ["LM Studio proxy", i.lmstudioProxy ? `on → ${esc(i.lmstudioUrl)}` : "off"],
      ["Helper", `v${esc(i.version)} · config ${esc(i.configFile)}`],
    ].map(([k, v]) => `<div class="k">${k}</div><div class="v">${v}</div>`).join("");
    show(el, true);
    $("#ag-roots").value = i.workspaceRoots.join("\n");
    $("#in-project-rules").innerHTML = i.rules?.length ? `Project rules found and applied automatically: ${i.rules.map((r) => `<code>${esc(r.file)}</code>`).join(", ")}` : "Tip: put a <code>.clinerules</code> or <code>AGENTS.md</code> file in the workspace folder and the agent will follow it.";
  }

  $("#ag-test").addEventListener("click", async () => {
    setMsg($("#ag-conn-msg"), "Testing…");
    const override = { url: $("#ag-url").value.trim().replace(/\/+$/, ""), token: $("#ag-token").value };
    try {
      const info = await helperJson("/api/info", {}, override);
      const tools = await helperJson("/api/tools", {}, override);
      setMsg($("#ag-conn-msg"), `Connected to ${info.hostname} ✓  ${tools.tools.length} tools available. Click Save to keep this connection.`, "ok");
    } catch (e) { setMsg($("#ag-conn-msg"), e.message, "error"); }
  });
  $("#ag-save-conn").addEventListener("click", async () => {
    try {
      await L.saveSettings({ agent_url: $("#ag-url").value.trim().replace(/\/+$/, ""), agent_token: $("#ag-token").value.trim() });
      const ok = await connectHelper(true);
      setMsg($("#ag-conn-msg"), ok ? `Saved and connected ✓  ${A.tools.length} tools.` : "Saved, but the helper isn't reachable yet. Use Test connection to see why.", ok ? "ok" : "error");
      renderInfo(); renderToolsTable(); setEmpty();
    } catch (e) { setMsg($("#ag-conn-msg"), e.message, "error"); }
  });
  $("#ag-use-proxy").addEventListener("click", async () => {
    const url = $("#ag-url").value.trim().replace(/\/+$/, "");
    if (!url) return setMsg($("#ag-conn-msg"), "Enter the helper URL first.", "error");
    if (!confirm(`Point the chat's LM Studio connection at ${url}/lmstudio ? (The helper forwards to LM Studio on your rig, so you only need one tunnel.)`)) return;
    try {
      await L.saveSettings({ server_url: url + "/lmstudio", api_token: $("#ag-token").value.trim(), agent_url: url, agent_token: $("#ag-token").value.trim() });
      setMsg($("#ag-conn-msg"), "LM Studio now goes through the helper ✓", "ok");
      L.refreshModels();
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

  function collectPrefs() {
    const p = prefs();
    p.autoApprove.readOnly = $("#ap-read").checked;
    p.autoApprove.edits = $("#ap-edit").checked;
    p.autoApprove.commands = $("#ap-cmd").checked;
    p.autoApprove.browser = $("#ap-browser").checked;
    p.autoApprove.mcp = $("#ap-mcp").checked;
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
    if (e.target.checked && !confirm("Auto-approve EVERYTHING? The agent will write files, run commands and use MCP tools on your rig without asking (dangerous-looking commands still ask). Only do this in a disposable workspace.")) e.target.checked = false;
  });
  $("#as-save").addEventListener("click", async () => {
    try {
      const p = collectPrefs();
      const url = $("#ag-url").value.trim().replace(/\/+$/, ""), token = $("#ag-token").value.trim();
      await L.saveSettings({ agent_prefs: p, agent_url: url, agent_token: token });
      $("#as-saved").textContent = "Saved ✓";
      await connectHelper(true);
      renderToolsTable(); setEmpty();
    } catch (e) { $("#as-saved").textContent = ""; toast(e.message, true); }
  });

  // MCP management
  function renderPresets() {
    const el = $("#mcp-presets");
    el.innerHTML = `<span class="muted small">Quick add:</span> ` + PRESETS.map((p, i) => `<button class="btn sm" type="button" data-preset="${i}">${esc(p.label)}</button>`).join(" ");
    el.querySelectorAll("[data-preset]").forEach((b) => b.addEventListener("click", () => {
      const p = PRESETS[b.dataset.preset];
      const ws = A.info?.workspaceRoots?.[0] || "~/agent-workspace";
      $("#mcp-name").value = p.name;
      $("#mcp-type").value = p.type;
      $("#mcp-command").value = p.command || "";
      $("#mcp-args").value = (p.args || []).map((a) => a.replace("{WORKSPACE}", ws)).join("\n");
      $("#mcp-env").value = p.env || "";
      $("#mcp-url").value = p.url || "";
      $("#mcp-headers").value = p.headers || "";
      syncMcpType();
    }));
  }
  function syncMcpType() {
    const remote = $("#mcp-type").value !== "stdio";
    show(modal.querySelector(".mcp-stdio"), !remote);
    show(modal.querySelector(".mcp-remote"), remote);
  }
  $("#mcp-type").addEventListener("change", syncMcpType);
  const kv = (text, sep) => Object.fromEntries(text.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => { const i = l.indexOf(sep); return i < 0 ? [l, ""] : [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));

  function renderMcp(data) {
    const el = $("#mcp-list");
    const servers = data.servers || [];
    $("#mcp-json").value = JSON.stringify({ mcpServers: data.config || {} }, null, 2);
    if (!servers.length) { el.innerHTML = `<div class="muted small">No MCP servers yet. Add one below.</div>`; return; }
    el.innerHTML = servers.map((s) => `
      <div class="mcp-item">
        <div class="mcp-top">
          <span class="dot ${s.status === "connected" ? "green" : s.status === "connecting" ? "amber" : s.status === "disabled" ? "" : "red"}"></span>
          <b>${esc(s.name)}</b>
          <span class="muted small">${esc(s.config.command ? [s.config.command, ...(s.config.args || [])].join(" ") : s.config.url || "")}</span>
          <span class="spacer"></span>
          <span class="badge">${esc(s.status)}${s.status === "connected" ? ` · ${s.tools.length} tools` : ""}</span>
          <button class="btn sm" data-mcp-restart="${esc(s.name)}" type="button">Restart</button>
          <button class="btn sm danger" data-mcp-del="${esc(s.name)}" type="button">Remove</button>
        </div>
        ${s.error ? `<div class="err-text small">${esc(s.error)}</div>` : ""}
        ${s.status !== "connected" && s.stderr ? `<details><summary class="small muted">Server log</summary><pre class="tc-out">${esc(s.stderr)}</pre></details>` : ""}
        ${s.tools.length ? `<div class="muted small mcp-tools">${s.tools.map((t) => esc(t.name)).join(" · ")}</div>` : ""}
      </div>`).join("");
    el.querySelectorAll("[data-mcp-restart]").forEach((b) => b.addEventListener("click", () => mcpAction(`/api/mcp/servers/${encodeURIComponent(b.dataset.mcpRestart)}/restart`, "POST", null, b)));
    el.querySelectorAll("[data-mcp-del]").forEach((b) => b.addEventListener("click", () => confirm(`Remove MCP server "${b.dataset.mcpDel}"?`) && mcpAction(`/api/mcp/servers/${encodeURIComponent(b.dataset.mcpDel)}`, "DELETE", null, b)));
  }
  async function loadMcp() {
    if (!helperBase()) { $("#mcp-list").innerHTML = `<div class="muted small">Connect the helper first (Connection tab).</div>`; return; }
    try { renderMcp(await helperJson("/api/mcp")); } catch (e) { $("#mcp-list").innerHTML = `<div class="err-text small">${esc(e.message)}</div>`; }
  }
  async function mcpAction(path, method, body, btn) {
    if (btn) { btn.disabled = true; btn.textContent = "…"; }
    try {
      renderMcp(await helperJson(path, { method, body: body ? JSON.stringify(body) : undefined }));
      await connectHelper(true); renderToolsTable(); renderInfo();
      return true;
    } catch (e) { toast(e.message, true); if (btn) { btn.disabled = false; } return false; }
  }
  $("#mcp-add-btn").addEventListener("click", async () => {
    const name = $("#mcp-name").value.trim().replace(/[^\w.-]/g, "-");
    if (!name) return ($("#mcp-add-msg").textContent = "Give it a name.");
    const type = $("#mcp-type").value;
    let cfg;
    if (type === "stdio") {
      const command = $("#mcp-command").value.trim();
      if (!command) return ($("#mcp-add-msg").textContent = "Enter a command (e.g. npx).");
      cfg = { command, args: $("#mcp-args").value.split("\n").map((s) => s.trim()).filter(Boolean) };
      const env = kv($("#mcp-env").value, "=");
      if (Object.keys(env).length) cfg.env = env;
    } else {
      const url = $("#mcp-url").value.trim();
      if (!url) return ($("#mcp-add-msg").textContent = "Enter the server URL.");
      cfg = { url, type };
      const headers = kv($("#mcp-headers").value, ":");
      if (Object.keys(headers).length) cfg.headers = headers;
    }
    $("#mcp-add-msg").textContent = "Connecting… (first run may download the server)";
    const btn = $("#mcp-add-btn");
    btn.disabled = true;
    const ok = await mcpAction(`/api/mcp/servers/${encodeURIComponent(name)}`, "PUT", cfg);
    btn.disabled = false;
    $("#mcp-add-msg").textContent = ok ? `Added "${name}". Check its status above.` : "";
  });
  $("#mcp-json-save").addEventListener("click", async () => {
    let j;
    try { j = JSON.parse($("#mcp-json").value); } catch (e) { $("#mcp-json-msg").textContent = "Invalid JSON: " + e.message; return; }
    $("#mcp-json-msg").textContent = "Saving and reconnecting…";
    const ok = await mcpAction("/api/mcp", "PUT", { mcpServers: j.mcpServers ?? j });
    $("#mcp-json-msg").textContent = ok ? "Saved ✓" : "";
  });

  // ---------- Public API ----------
  window.Agent = {
    get busy() { return A.busy; },
    init() { connectHelper(true).then(() => { if (state.mode === "agent" && !A.history.length) setEmpty(); }); },
    activate() { renderHelperStatus(); renderUsage(); if (helperBase() && !A.helperOk) connectHelper(true).then(setEmpty); },
    reset() { A.history = []; A.lastUsage = null; renderUsage(); clearView(); setEmpty(); },
    open(conv, messages) { A.history = messages.map((m) => ({ ...m })); A.lastUsage = null; renderUsage(); renderHistory(); },
    submit,
    stop,
    openSettings: openAgentSettings,
    _state: A,
  };
};
