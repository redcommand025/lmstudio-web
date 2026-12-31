/* LM Studio Web — long chats and memory (chat + agent mode).
 * The logic (when to compact, summarizing, shrinking tool output, fitting the window, history lookback, memory tools)
 * lives in agent-server/context-core.js, shared with the rig helper. Rig-side runs (helper 1.2.4+) do all of it on the
 * rig with no tab open; this file is the in-tab fallback plus the UI: the divider + summary viewer, the token meter's
 * breakdown and Compact now, Settings → Long chats & memory, and the Memory page.
 */
window.__startLong = () => {
  "use strict";
  const L = window.LMW;
  if (!L) return;
  const { sb, state, $, esc, toast, show } = L;
  const Cx = () => window.LMWContext;
  state.ckpts = new Map();   // convId -> summary checkpoints (newest first)
  state.memories = null;     // the user's memory rows, once loaded
  state.ctxBreak = null;     // token breakdown of what the current view sends
  let pendingNoMemory = false;
  const isLive = (ev) => Date.now() - (ev?.t || 0) < 15000;

  // ---------- settings ----------
  const prefs = () => (Cx() ? Cx().normSettings(state.settings.context_prefs || {}) : { memory: true, memoryCap: 600, chatTools: "auto" });
  const convOf = (id) => state.conversations.find((c) => c.id === id) || null;
  const memoryOn = (convId) => prefs().memory && !(convId ? convOf(convId)?.agent_settings?.noMemory : pendingNoMemory);
  const modelOf = (key) => state.models.find((m) => m.key === key) || null;
  const ctxLen = (key) => modelOf(key)?.contextLength || 0;
  function chatMode(model) {
    const s = prefs().chatTools;
    if (s !== "auto") return s;
    if ((state.settings.agent_prefs || {}).textToolModels?.[model]) return "text";
    const m = modelOf(model);
    return m && m.toolUse === false ? "text" : "native";
  }
  // ---------- "Let AI make images" (helper 1.6.5): the generate_image tool ----------
  // Auto = on when the helper has it and ComfyUI is reachable (or can be started); On forces it; Off removes it. The tool
  // runs on the rig with the user's ComfyUI settings, which are read here from the account (or the live ComfyUI mode).
  function imageOn() {
    const m = L.rigImage, v = prefs().imageTool;
    return !!(m?.cap && Cx() && (v === "on" || (v !== "off" && m.ready)));
  }
  function webOn() {
    return !!(L.rigChatWebRefs && Cx() && prefs().webTools !== false);
  }
  function imageSettings() {
    const p = window.LMWComfy?.prefs?.() || state.settings.comfy_prefs || {}, q = p.params || {}, a = p.advanced;
    return { params: { ckpt: q.ckpt, sampler: q.sampler, scheduler: q.scheduler, steps: q.steps, cfg: q.cfg, negative: q.negative, width: q.width, height: q.height },
      useAdvanced: !!(p.useAdvanced && a?.workflow), advanced: p.useAdvanced && a?.workflow ? { workflow: a.workflow, values: a.values || {}, name: a.name || "" } : null };
  }
  // 1.6.6: the compact LoRA list for the generate_image description (helper endpoint; older helpers → ""). Cached 2 min per checkpoint.
  const loraCat = new Map(); let loraCatText = "";
  // For synchronous callers (agent mode builds its tool list synchronously): the last list fetched; starts a fetch if stale.
  function loraCatalogSync() {
    if (!imageOn()) return "";
    if (L.serverLoops) return loraCatText; // helper 1.7.4 adds the list to rig tasks itself: no extra round trip
    const ckpt = String(imageSettings().params.ckpt || ""), c = loraCat.get(ckpt);
    if (!c || Date.now() - c.at >= 120000) loraCatalog();
    return loraCatText;
  }
  async function loraCatalog() {
    if (!imageOn()) return "";
    const ckpt = String(imageSettings().params.ckpt || "");
    const c = loraCat.get(ckpt);
    if (c && Date.now() - c.at < 120000) return c.p;
    // The helper's own address (not the LM Studio address: with a separate LM Studio URL, or ".../lmstudio", this went to
    // LM Studio, got a 404, and the model never saw the LoRA list).
    const hb = L.rigBase;
    const p = !hb ? Promise.resolve("") : (async () => {
      const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), window.LMWNet?.slow?.() ? 16000 : 8000);
      try { const r = await fetch(hb + "/api/images/loras?ckpt=" + encodeURIComponent(ckpt), { headers: { Authorization: "Bearer " + L.helperToken() }, signal: ctrl.signal }); const j = r.ok ? await r.json() : null; return String(j?.text || ""); }
      catch { return ""; } finally { clearTimeout(t); }
    })();
    loraCat.set(ckpt, { at: Date.now(), p });
    p.then((t) => { loraCatText = t; });
    return p;
  }
  // 1.7.35: list_loras passes the model's filters to the helper. No filters → the cached plain list (older helpers ignore
  // filters and answer with the plain list too).
  async function loraList(args) {
    const a = args && typeof args === "object" ? args : {};
    const qs = new URLSearchParams();
    for (const k of ["query", "q", "search", "name", "category", "base", "base_model", "limit", "offset"]) if (a[k] != null && a[k] !== "" && typeof a[k] !== "object") qs.set(k, String(a[k]).slice(0, 120));
    if (!imageOn()) return loraCatalog();
    // 2.3.3: with no filters, ask for the full list_loras list (every file, paged generously) instead of the compact
    // catalog, which groups versions into one entry.
    if (![...qs.keys()].length) qs.set("list", "1");
    const hb = L.rigBase;
    if (!hb) return "";
    qs.set("ckpt", String(imageSettings().params.ckpt || ""));
    const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), window.LMWNet?.slow?.() ? 16000 : 8000);
    try { const r = await fetch(hb + "/api/images/loras?" + qs.toString(), { headers: { Authorization: "Bearer " + L.helperToken() }, signal: ctrl.signal }); const j = r.ok ? await r.json() : null; return String(j?.text || ""); }
    catch { return ""; } finally { clearTimeout(t); }
  }
  const agentImageOn = () => imageOn() && !((state.settings.agent_prefs || {}).disabledTools || []).includes("generate_image");
  async function savePrefs(patch) {
    const p = { ...(state.settings.context_prefs || {}), ...patch };
    state.settings.context_prefs = p;
    await L.saveSettings({ context_prefs: p });
  }

  // ---------- data ----------
  async function loadMemories(force = false) {
    if (state.memories && !force) return state.memories;
    const { data, error } = await sb.from("memories").select("*").order("created_at", { ascending: false }).limit(500);
    if (error) { console.warn("Memory:", error.message); state.memories = state.memories || []; return state.memories; }
    state.memories = data || [];
    return state.memories;
  }
  async function loadCkpts(convId, force = false) {
    if (!convId) return [];
    if (state.ckpts.has(convId) && !force) return state.ckpts.get(convId);
    const { data, error } = await sb.from("context_summaries").select("*").eq("conversation_id", convId).order("created_at", { ascending: false }).limit(50);
    if (error) { console.warn("Summaries:", error.message); return state.ckpts.get(convId) || []; }
    state.ckpts.set(convId, data || []);
    return data || [];
  }
  function addCkpt(convId, cp) {
    const l = (state.ckpts.get(convId) || []).filter((x) => x.id !== cp.id);
    l.unshift(cp);
    state.ckpts.set(convId, l);
  }
  const activeInfo = (convId, msgs) => (Cx() ? Cx().activeCheckpoint(state.ckpts.get(convId) || [], msgs || []) : null);

  // ---------- in-tab IO (same contract as the helper's) ----------
  function siteIO(convId, model, run) {
    return {
      complete: async (messages, maxTokens) => {
        const body = { model, messages, stream: false, temperature: 0.2, max_tokens: maxTokens };
        const signal = run?.ctrl?.signal;
        const res = window.LMWModels ? await window.LMWModels.chatFetch(body, signal, null) : await L.rigFetch("/v1/chat/completions", { method: "POST", body: JSON.stringify(body), signal });
        if (!res.ok) throw new Error(await L.readError(res));
        const j = await res.json();
        return Cx().stripThink(j.choices?.[0]?.message?.content || "");
      },
      save: async (cp) => {
        if (!convId) throw new Error("the chat isn't saved yet");
        const { data, error } = await sb.from("context_summaries").insert({ id: crypto.randomUUID(), conversation_id: convId, ...cp }).select().single();
        if (error) throw new Error(error.message);
        return data;
      },
      onStage: (t) => { if (run) L.setProgress(run, "compacting", { text: t, reviewText: t }); },
      onCompact: (c) => onCompacted(convId, c, run, true),
      onNotice: (t) => notice(run?.pane || state.pane, t),
    };
  }
  async function onCompacted(convId, c, run, mine) {
    if (convId && c.checkpoint) addCkpt(convId, c.checkpoint);
    toast(`Summarized ${c.summarized} earlier message${c.summarized === 1 ? "" : "s"} to free up context. The full history is still here.`);
    if (run?.pane) decorate(run.pane);
    if (!mine || !c.facts?.length || !prefs().suggestMemories || !memoryOn(convId)) return;
    const mems = await loadMemories();
    const have = new Set(mems.map((m) => String(m.content || "").trim().toLowerCase()));
    const rows = c.facts.filter((f) => !have.has(f.toLowerCase())).map((f) => ({ id: crypto.randomUUID(), content: f.slice(0, 300), enabled: false, source: "suggested", conversation_id: convId }));
    if (!rows.length) return;
    const { data, error } = await sb.from("memories").insert(rows).select();
    if (error) return console.warn("Memory suggestions:", error.message);
    state.memories.unshift(...(data || []));
    suggestToast((data || []).length);
  }
  function suggestToast(n) { if (n) toast(`${n} memory suggestion${n === 1 ? "" : "s"} to review in Settings → Long chats & memory → Manage memory.`); }
  function notice(pane, text) {
    if (!pane) return;
    const d = document.createElement("div");
    d.className = "ctx-note";
    d.textContent = text;
    pane.appendChild(d);
  }
  function siteMemoryIO(convId) {
    return {
      add: async (fact) => {
        const { data, error } = await sb.from("memories").insert({ id: crypto.randomUUID(), content: fact, source: "model", conversation_id: convId || null }).select().single();
        if (error) throw new Error(error.message);
        setTimeout(() => { toast("🧠 Saved to memory: " + fact.slice(0, 80)); renderMemory(); }, 0);
        return data;
      },
      remove: async (id) => {
        const { error } = await sb.from("memories").delete().eq("id", id);
        if (error) throw new Error(error.message);
        setTimeout(renderMemory, 0);
      },
    };
  }
  async function execTool(convId, msgs, name, args) {
    const C = Cx();
    if (C.MEMORY_TOOLS.includes(name)) await loadMemories();
    return C.execTool(name, args, { msgs: (msgs || []).filter((m) => m.role !== "system"), memories: state.memories || [], memoryIO: memoryOn(convId) ? siteMemoryIO(convId) : null,
      imageIO: name === "generate_image" && imageOn() ? async (a) => { if (!window.LMWAiImage) await L.lazy.need("aiimg"); return window.LMWAiImage.generate(convId, a, imageSettings()); } : null,
      loraIO: imageOn() ? (a) => loraList(a) : null,
      webIO: webOn() ? async (n, a) => {
        const res = await L.rigApi("/api/chat-web/exec", { method: "POST", headers: L.vaultHeaders?.() || {}, body: JSON.stringify({ convId, name: n, args: a }), timeout: 30000 });
        return res;
      } : null });
  }

  // ---------- prompt building (in-tab fallback; the helper runs the same core) ----------
  function memBlock(convId, st) { return memoryOn(convId) ? Cx().memoryBlock(state.memories || [], st.memoryCap) : { text: "", tokens: 0, used: [], omitted: 0 }; }
  async function prepareChat({ run, convId, messages, model }) {
    const C = Cx();
    if (!C) return null;
    const st = prefs(), len = ctxLen(model), memOn = memoryOn(convId);
    const [, cks] = await Promise.all([memOn ? loadMemories() : null, loadCkpts(convId)]);
    const mem = memBlock(convId, st);
    let mode = chatMode(model);
    const wOn = webOn();
    const allNames = mode === "off" ? [] : C.toolNames({ history: true, memory: memOn, image: imageOn(), web: wOn });
    // LoRA catalog no longer injected into prompts (it was a permanent block in every request; the unknown-LoRA error lists what's available).
    const cat = "";
    const webNote = wOn ? C.webToolsPrompt(imageOn()) : "";
    const base = C.composeSystem((state.settings.system_prompt || "").trim(), webNote);
    const sysT = C.est(C.composeSystem(base, mode === "text" ? C.textToolPrompt(allNames, cat) : ""));
    const toolsT = mode === "native" ? C.est(JSON.stringify(C.openAiDefs(allNames, cat))) : 0;
    const msgs = messages.filter((m) => m.role === "user" || m.role === "assistant");
    const res = await C.prepare({ msgs, checkpoints: cks, ctxLen: len, settings: st, agent: false, model, fixedFor: (cp) => sysT + mem.tokens + C.est(C.summaryBlock(cp)) + toolsT, io: siteIO(convId, model, run) });
    if (convId) state.ckpts.set(convId, res.checkpoints);
    const names = mode === "off" ? [] : C.chatToolNames({ hasCheckpoint: !!res.cpInfo, memoryOn: memOn, imageOn: imageOn(), webOn: wOn });
    if (!names.length) mode = "off";
    const sys = C.composeSystem(base, mode === "text" ? C.textToolPrompt(names, cat) : "", mem.text, C.summaryBlock(res.cpInfo));
    let history = [...(sys ? [{ role: "system", content: sys }] : []), ...C.withLeadingUser(res.list).map((m) => ({ role: m.role, content: m.role === "assistant" ? C.stripThink(m.content) : m.content }))];
    if (convId && L.rigChatWebRefs) {
      try {
        const refData = await L.rigApi(`/api/chat-refs/${encodeURIComponent(convId)}/prompt-data`, { headers: L.vaultHeaders?.() || {}, dedup: false });
        if (refData?.refs?.length) history = C.attachPromptRefs(history, refData);
      } catch {}
    }
    setBreak(run, { ctxLen: len, system: sysT, memory: mem.tokens, summary: C.est(C.summaryBlock(res.cpInfo)), messages: res.messageTokens, tools: mode === "native" ? C.est(JSON.stringify(C.openAiDefs(names, cat))) : 0, covered: res.cpInfo ? res.cpInfo.idx + 1 : 0, dropped: res.dropped });
    if (res.compacted && run?.pane) decorate(run.pane);
    return { history, names, mode, res, loraCatalog: cat };
  }
  function ctxPayload(convId, model, kind) {
    const memOn = memoryOn(convId);
    return {
      len: ctxLen(model), settings: prefs(),
      checkpoints: (state.ckpts.get(convId) || []).slice(0, 20),
      memories: memOn ? (state.memories || []).slice(0, 300) : [],
      memoryOn: memOn, chatMode: kind === "chat" ? chatMode(model) : "off",
      ...((kind === "chat" ? imageOn() : agentImageOn()) ? { imageOn: true, image: imageSettings() } : {}),
      ...(kind === "chat" ? { webOn: webOn() } : {}),
    };
  }
  function rigChatPayload(convId, msgs, model) {
    return {
      system: (state.settings.system_prompt || "").trim(),
      thread: msgs.filter((m) => m.role === "user" || m.role === "assistant").map((m) => ({ id: m.id || null, role: m.role, content: m.content || "", created_at: m.created_at || null })),
      ctx: ctxPayload(convId, model, "chat"),
    };
  }
  const agentToolNames = (ctx) => (Cx() ? Cx().toolNames({ history: true, memory: memoryOn(ctx?.id), image: agentImageOn(), plan: true }) : []);
  async function agentPrepare(ctx, sysBase, toolsT) {
    const C = Cx();
    if (!C) return null;
    const st = prefs(), len = ctxLen(ctx.model), memOn = memoryOn(ctx.id);
    const [, cks] = await Promise.all([memOn ? loadMemories() : null, loadCkpts(ctx.id)]);
    const mem = memBlock(ctx.id, st);
    const sysT = C.est(sysBase);
    const res = await C.prepare({ msgs: ctx.history, checkpoints: cks, ctxLen: len, settings: st, agent: true, model: ctx.model, fixedFor: (cp) => sysT + mem.tokens + C.est(C.summaryBlock(cp)) + toolsT, io: siteIO(ctx.id, ctx.model, ctx) });
    if (ctx.id) state.ckpts.set(ctx.id, res.checkpoints);
    ctx.ctxBuild = { ...res, memText: mem.text };
    setBreak(ctx, { ctxLen: len, system: sysT, memory: mem.tokens, summary: C.est(C.summaryBlock(res.cpInfo)), messages: res.messageTokens, tools: toolsT, covered: res.cpInfo ? res.cpInfo.idx + 1 : 0, dropped: res.dropped, shrunk: res.shrunk });
    if (res.compacted) decorate(ctx.pane);
    return ctx.ctxBuild;
  }

  // ---------- estimates for the meter (what would be sent now) ----------
  function setBreak(run, b) {
    if (run) run.ctxBreak = b;
    if (!run || L.isShown(run.pane)) state.ctxBreak = b;
  }
  function estimate({ convId, msgs, model, sysBase, agent, toolsT = 0 }) {
    const C = Cx();
    if (!C) return;
    const st = prefs(), len = ctxLen(model);
    const mem = memBlock(convId, st);
    const sysT = C.est(sysBase);
    const cpInfo = activeInfo(convId, msgs);
    const fixed = sysT + mem.tokens + C.est(C.summaryBlock(cpInfo)) + toolsT;
    const b = C.build({ msgs: msgs.filter((m) => agent || m.role === "user" || m.role === "assistant"), cpInfo, ctxLen: len, settings: st, fixed, agent });
    state.ctxBreak = { ctxLen: len, system: sysT, memory: mem.tokens, summary: C.est(C.summaryBlock(cpInfo)), messages: b.messageTokens, tools: toolsT, covered: cpInfo ? cpInfo.idx + 1 : 0, dropped: b.dropped, estimated: true };
    if (msgs.length) L.setUsage(b.tokens, true);
  }
  function estimateChat(convId, msgs) {
    if (state.mode !== "chat" || convId !== state.currentId) return;
    estimate({ convId, msgs: msgs || [], model: state.model, sysBase: state.settings.system_prompt || "", agent: false });
  }
  function estimateAgent(ctx, sys) {
    const tools = window.Agent?.openAiTools ? Math.ceil(JSON.stringify(window.Agent.openAiTools(ctx)).length / 4) : 0;
    estimate({ convId: ctx.id, msgs: ctx.history, model: ctx.model || state.model, sysBase: sys, agent: true, toolsT: tools });
  }
  async function onOpen(convId, chatMsgs, ctx) {
    await Promise.all([loadCkpts(convId, true), memoryOn(convId) ? loadMemories() : null]);
    if (state.currentId !== convId) return;
    if (ctx) { window.Agent?.renderUsage?.(ctx); decorate(ctx.pane); }
    else { estimateChat(convId, chatMsgs || state.messages); decorate(state.pane); }
  }

  // ---------- rig run events (both modes) ----------
  function onRunEvent(run, ev, msgs) {
    const d = ev.data || {};
    switch (ev.type) {
      case "compact": {
        if (d.checkpoint?.id) {
          addCkpt(run.id, d.checkpoint);
          // The helper couldn't save it (login expired while away)? Save it from here; it retries too.
          if (!d.saved) sb.from("context_summaries").upsert({ ...d.checkpoint }, { onConflict: "id", ignoreDuplicates: true }).then(({ error }) => error && console.warn("summary sync:", error.message));
        }
        if (isLive(ev)) toast(`Summarized ${d.summarized} earlier message${d.summarized === 1 ? "" : "s"} on the rig to free up context.`);
        setTimeout(() => decorate(run.pane), 0);
        break;
      }
      case "memory": {
        if (!state.memories) break;
        if (d.op === "add" && d.item && !state.memories.some((m) => m.id === d.item.id)) { state.memories.unshift(d.item); if (isLive(ev)) toast("🧠 Saved to memory: " + String(d.item.content || "").slice(0, 80)); }
        if (d.op === "remove" && d.item) state.memories = state.memories.filter((m) => m.id !== d.item.id);
        if (d.op === "suggest" && Array.isArray(d.items)) { const fresh = d.items.filter((x) => !state.memories.some((m) => m.id === x.id)); state.memories.unshift(...fresh); if (isLive(ev)) suggestToast(fresh.length); }
        renderMemory();
        break;
      }
      case "ctx": setBreak(run, { ...d }); break;
      case "notice":
        if (d.kind === "context" && run.kind !== "agent") notice(run.pane, d.text || "");
        break;
      case "end": setTimeout(() => decorate(run.pane), 0); break;
    }
  }

  // ---------- transcript: divider + chips ----------
  function addChip(row, label) {
    if (!row || !label) return;
    const bubble = row.querySelector(".bubble");
    if (!bubble) return;
    let box = bubble.querySelector(":scope > .ctx-chips");
    if (!box) { box = document.createElement("div"); box.className = "ctx-chips"; bubble.prepend(box); }
    const isRef = /^Grabbed (\d+ )?reference/.test(label);
    const c = document.createElement(isRef ? "button" : "span");
    c.className = "ctx-chip" + (isRef ? " ctx-chip-btn" : "");
    if (isRef) { c.type = "button"; c.title = "View reference images"; c.addEventListener("click", () => L.openChatRefsModal?.()); }
    const ico = /^(Remembered|Forgot|Saved memory)/.test(label) ? "🧠 " : (/^(Image|Grabbed (\d+ )?reference)/.test(label) ? "🖼 " : /^(Searched web|Browsed|Searched images)/.test(label) ? "🌐 " : "🔎 ");
    c.textContent = ico + label;
    box.appendChild(c);
  }
  function decorate(pane) {
    if (!pane || !Cx()) return;
    pane.querySelectorAll(":scope > .ctx-divider").forEach((e) => e.remove());
    const rows = [...pane.querySelectorAll(":scope > .row")].filter((r) => r._msg);
    if (!rows.length) return;
    const th = window.LMWActions?.threadOf(rows[rows.length - 1]._msg);
    if (!th?.id) return;
    const info = activeInfo(th.id, th.arr);
    if (!info) return;
    let target = null;
    for (const r of rows) { const i = th.arr.indexOf(r._msg); if (i >= 0 && i <= info.idx) target = r; }
    if (!target) return;
    const div = document.createElement("div");
    div.className = "ctx-divider";
    div.innerHTML = `<span class="ctx-div-line"></span><span class="ctx-div-text">Earlier messages summarized · <button type="button" class="link">View summary</button></span><span class="ctx-div-line"></span>`;
    div.querySelector("button").addEventListener("click", () => showSummary(th.id, th.arr));
    target.after(div);
  }
  function showSummary(convId, msgs) {
    const info = activeInfo(convId, msgs);
    if (!info) return toast("This chat has no summary yet.");
    const cp = info.cp;
    const when = cp.created_at ? new Date(cp.created_at).toLocaleString() : "";
    $("#sum-meta").textContent = `Covers the first ${info.idx + 1} message${info.idx ? "s" : ""} · ~${(cp.tokens || Cx().est(cp.summary)).toLocaleString()} tokens sent instead of ~${Cx().sumTokens(msgs.slice(0, info.idx + 1)).toLocaleString()}${cp.model ? " · by " + (modelOf(cp.model)?.name || cp.model) : ""}${when ? " · " + when : ""}. The model can still look up exact text with search_history / read_history.`;
    $("#sum-body").innerHTML = L.renderMarkdown(cp.summary || "");
    $("#summary-modal").dataset.conv = convId;
    show("#summary-modal", true);
    $("#sum-copy").onclick = () => L.copyText(cp.summary || "").then(() => toast("Copied"));
    $("#sum-discard").onclick = async () => {
      const { error } = await sb.from("context_summaries").delete().eq("conversation_id", convId);
      if (error) return toast(error.message, true);
      state.ckpts.set(convId, []);
      show("#summary-modal", false);
      decorate(state.pane);
      refreshEstimate();
      toast("Summary discarded. Older messages will be summarized again when needed.");
    };
  }
  for (const id of ["#sum-close", "#sum-ok"]) $(id).addEventListener("click", () => show("#summary-modal", false));
  $("#summary-modal").addEventListener("click", (e) => { if (e.target.id === "summary-modal") show("#summary-modal", false); });

  function refreshEstimate() {
    if (state.mode === "agent") { const c = window.Agent?.current; if (c) window.Agent.renderUsage(c); }
    else estimateChat(state.currentId, state.messages);
  }

  // ---------- Compact now + meter popover ----------
  const compactBtn = $("#ctx-compact");
  const curThread = () => {
    if (state.mode === "agent") { const c = window.Agent?.current; return c ? { convId: c.id, msgs: c.history, model: c.model || state.model, agent: true, ctx: c, pane: c.pane } : null; }
    return { convId: state.currentId, msgs: state.messages, model: state.model, agent: false, pane: state.pane };
  };
  async function compactNow() {
    const C = Cx(), t = curThread();
    if (!C || !t?.convId || !t.msgs.length) return toast("Nothing to compact yet.");
    if (L.isActive(L.currentRun) || t.ctx?.busy) return toast("Wait for the current reply to finish, then compact.");
    const st = prefs(), memOn = memoryOn(t.convId);
    const fake = { id: t.convId, kind: t.agent ? "agent" : "chat", status: "running", pane: t.pane, fake: true };
    compactBtn.disabled = true;
    L.setProgress(fake, "compacting", { text: "Summarizing earlier messages…", reviewText: "Summarizing earlier messages…" });
    try {
      const [, cks] = await Promise.all([memOn ? loadMemories() : null, loadCkpts(t.convId)]);
      const mem = memBlock(t.convId, st);
      const sysBase = t.agent ? window.Agent.systemPrompt("native", t.ctx) : (state.settings.system_prompt || "");
      const toolsT = t.agent ? Math.ceil(JSON.stringify(window.Agent.openAiTools(t.ctx)).length / 4) : 0;
      const msgs = t.agent ? t.msgs : t.msgs.filter((m) => m.role === "user" || m.role === "assistant");
      const res = await C.prepare({ msgs, checkpoints: cks, ctxLen: ctxLen(t.model), settings: st, agent: t.agent, model: t.model, force: true, fixedFor: (cp) => C.est(sysBase) + mem.tokens + C.est(C.summaryBlock(cp)) + toolsT, io: siteIO(t.convId, t.model, fake) });
      state.ckpts.set(t.convId, res.checkpoints);
      if (!res.compacted && !res.failed) toast(`Nothing older to summarize yet. The last ${st.keepMessages} messages are always kept word for word.`);
    } catch (e) { toast("Couldn't compact: " + e.message, true); }
    finally {
      fake.status = "done"; L.hideStage(fake); compactBtn.disabled = false;
      decorate(t.pane); refreshEstimate(); closePop();
    }
  }
  compactBtn.addEventListener("click", (e) => { e.stopPropagation(); compactNow(); });
  // Keep the button next to the meter, visible whenever the meter is.
  new MutationObserver(() => show(compactBtn, !$("#ctx-meter").classList.contains("hidden"))).observe($("#ctx-meter"), { attributes: true, attributeFilter: ["class"] });

  let pop = null;
  function closePop() { if (!pop) return; pop.remove(); document.removeEventListener("pointerdown", popOut, true); pop = null; $("#ctx-meter").setAttribute("aria-expanded", "false"); }
  function popOut(e) { if (pop && !pop.contains(e.target) && !e.target.closest("#ctx-meter")) closePop(); }
  function openCtxPop(anchor) {
    if (pop) return closePop();
    const t = curThread(), b = state.ctxBreak || {}, fmt = (n) => "~" + Math.round(n || 0).toLocaleString();
    const info = t?.convId ? activeInfo(t.convId, t.msgs) : null;
    const memOnGlobal = prefs().memory;
    pop = document.createElement("div");
    pop.className = "ctx-pop" + (window.matchMedia("(max-width: 820px)").matches ? " sheet" : "");
    pop.setAttribute("role", "dialog");
    pop.innerHTML = `
      <div class="cp-head">${esc($("#ctx-text").textContent || "")}</div>
      <div class="cp-sub muted small">What the next request sends${b.estimated ? " (estimated)" : ""}:</div>
      <table class="cp-table">
        <tr><td>System prompt</td><td>${fmt(b.system)}</td></tr>
        <tr><td>Memory</td><td>${memOnGlobal ? fmt(b.memory) : "off"}</td></tr>
        <tr><td>Summary${b.covered ? ` <span class="muted">(replaces ${b.covered} older message${b.covered === 1 ? "" : "s"})</span>` : ""}</td><td>${fmt(b.summary)}</td></tr>
        <tr><td>Messages</td><td>${fmt(b.messages)}</td></tr>
        ${b.tools ? `<tr><td>Tool definitions</td><td>${fmt(b.tools)}</td></tr>` : ""}
      </table>
      ${b.dropped ? `<div class="cp-warn">${b.dropped} older message${b.dropped === 1 ? "" : "s"} don't fit and are left out of requests.</div>` : ""}
      <div class="cp-actions">
        <button type="button" class="btn sm primary" data-a="compact">Compact now</button>
        ${info ? `<button type="button" class="btn sm" data-a="summary">View summary</button>` : ""}
      </div>
      <label class="row-check cp-mem"><input type="checkbox" data-a="mem" ${memoryOn(t?.convId) ? "checked" : ""} ${memOnGlobal ? "" : "disabled"} /> Use memory in this ${state.mode === "agent" ? "task" : "chat"}${memOnGlobal ? "" : " <span class='muted'>(memory is off)</span>"}</label>
      <button type="button" class="link small" data-a="settings">Long chats &amp; memory settings →</button>`;
    document.body.appendChild(pop);
    if (!pop.classList.contains("sheet")) {
      const r = anchor.getBoundingClientRect();
      pop.style.top = Math.round(r.bottom + 8) + "px";
      pop.style.left = Math.max(8, Math.min(window.innerWidth - pop.offsetWidth - 8, r.left)) + "px";
    }
    anchor.setAttribute("aria-expanded", "true");
    pop.addEventListener("click", async (e) => {
      const a = e.target.closest("[data-a]")?.dataset.a;
      if (a === "compact") compactNow();
      if (a === "summary") { closePop(); showSummary(t.convId, t.msgs); }
      if (a === "settings") { closePop(); L.openSettings(); $("#set-long").open = true; }
    });
    pop.querySelector('[data-a="mem"]').addEventListener("change", async (e) => {
      const on = e.target.checked;
      if (!t?.convId) { pendingNoMemory = !on; return refreshEstimate(); }
      const c = convOf(t.convId);
      const next = { ...(c?.agent_settings || {}) };
      if (on) delete next.noMemory; else next.noMemory = true;
      try { await L.updateConversation(t.convId, { agent_settings: next }); if (c) c.agent_settings = next; refreshEstimate(); toast(on ? "Memory on for this chat" : "Memory off for this chat"); }
      catch (err) { toast(err.message, true); e.target.checked = !on; }
    });
    setTimeout(() => document.addEventListener("pointerdown", popOut, true), 0);
  }
  function adoptPending(c) {
    if (!pendingNoMemory || !c?.id) return;
    pendingNoMemory = false;
    c.agent_settings = { ...(c.agent_settings || {}), noMemory: true };
    L.updateConversation(c.id, { agent_settings: c.agent_settings }).catch(() => {});
  }

  // ---------- Settings → Long chats & memory ----------
  const F = { auto: "#lc-auto", threshold: "#lc-threshold", keep: "#lc-keep", keeppct: "#lc-keeppct", memory: "#lc-memory", memcap: "#lc-memcap", chattools: "#lc-chattools", suggest: "#lc-suggest", webtools: "#lc-webtools", image: "#lc-image" };
  function fillLong() {
    const p = prefs();
    $(F.auto).checked = p.autoCompact; $(F.threshold).value = p.threshold; $(F.keep).value = p.keepMessages; $(F.keeppct).value = p.keepPct;
    $(F.memory).checked = p.memory; $(F.memcap).value = p.memoryCap; $(F.chattools).value = p.chatTools; $(F.suggest).checked = p.suggestMemories; $(F.webtools).checked = p.webTools !== false;
    $(F.image).value = p.imageTool; $("#lc-image-row").classList.toggle("hidden", !L.rigImage?.cap);
    $("#lc-image-note").textContent = L.rigImage?.cap ? (p.imageTool === "auto" ? (L.rigImage.ready ? "Auto: on now, ComfyUI answers." : "Auto: off right now, ComfyUI isn't reachable.") : "") : "";
  }
  new MutationObserver(() => { if (!$("#settings").classList.contains("hidden")) fillLong(); }).observe($("#settings"), { attributes: true, attributeFilter: ["class"] });
  let saveT = 0;
  const saveLong = () => {
    clearTimeout(saveT);
    saveT = setTimeout(async () => {
      const patch = { autoCompact: $(F.auto).checked, threshold: Number($(F.threshold).value), keepMessages: Number($(F.keep).value), keepPct: Number($(F.keeppct).value), memory: $(F.memory).checked, memoryCap: Number($(F.memcap).value), chatTools: $(F.chattools).value, imageTool: $(F.image).value, suggestMemories: $(F.suggest).checked, webTools: $(F.webtools).checked };
      try { await savePrefs(Cx() ? Cx().normSettings(patch) : patch); $("#lc-saved").textContent = "Saved"; setTimeout(() => ($("#lc-saved").textContent = ""), 1500); refreshEstimate(); }
      catch (e) { $("#lc-saved").textContent = "Couldn't save: " + e.message; }
    }, 300);
  };
  Object.values(F).forEach((s) => $(s).addEventListener("change", saveLong));
  $("#open-memory").addEventListener("click", () => openMemory());

  // ---------- Memory page ----------
  async function openMemory() {
    show("#memory-modal", true);
    $("#mem-list").innerHTML = `<div class="muted small">Loading…</div>`;
    await loadMemories(true);
    renderMemory();
  }
  const SRC = { user: "You", model: "Model", suggested: "Suggested" };
  function renderMemory() {
    if ($("#memory-modal").classList.contains("hidden") || !state.memories) return;
    const p = prefs(), C = Cx();
    $("#mem-on").checked = p.memory;
    const blk = C ? C.memoryBlock(state.memories, p.memoryCap) : { tokens: 0, used: [], omitted: 0 };
    const active = state.memories.filter((m) => m.enabled !== false && m.source !== "suggested").length;
    $("#mem-cost").textContent = p.memory ? `${active} active · ~${blk.tokens.toLocaleString()} tokens added to each prompt (budget ${p.memoryCap.toLocaleString()})${blk.omitted ? ` · ${blk.omitted} don't fit the budget` : ""}` : "Memory is off: nothing is added to prompts.";
    const list = [...state.memories].sort((a, b) => (a.source === "suggested") - (b.source === "suggested") || String(b.created_at).localeCompare(String(a.created_at)));
    const sugg = state.memories.filter((m) => m.source === "suggested").length;
    $("#mem-list").innerHTML = (list.length ? "" : `<div class="muted small mem-empty">No memories yet. Add one above, or ask a model to “remember” something.</div>`) +
      list.map((m) => `
      <div class="mem-item${m.enabled === false ? " off" : ""}${m.source === "suggested" ? " suggested" : ""}" data-id="${esc(m.id)}">
        ${m.source === "suggested" ? "" : `<label class="mem-tog" title="${m.enabled === false ? "Off: not used" : "On: used in prompts"}"><input type="checkbox" data-m="toggle" ${m.enabled === false ? "" : "checked"} aria-label="Use this memory" /></label>`}
        <div class="mem-body"><div class="mem-text">${esc(m.content)}</div><div class="mem-meta muted small">${SRC[m.source] || m.source} · m:${esc(C ? C.short(m.id) : m.id.slice(0, 8))} · ~${C ? C.est(m.content) : 0} tokens</div></div>
        <div class="mem-btns">${m.source === "suggested"
          ? `<button type="button" class="btn sm primary" data-m="keep">Keep</button><button type="button" class="btn sm" data-m="del">Dismiss</button>`
          : `<button type="button" class="btn sm" data-m="edit">Edit</button><button type="button" class="btn sm danger" data-m="del" aria-label="Delete">Delete</button>`}</div>
      </div>`).join("") + (sugg ? "" : "");
  }
  async function memUpdate(id, patch) {
    const { data, error } = await sb.from("memories").update(patch).eq("id", id).select().single();
    if (error) throw new Error(error.message);
    const i = state.memories.findIndex((m) => m.id === id);
    if (i >= 0) state.memories[i] = data;
  }
  $("#mem-list").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-m]");
    if (!b || b.dataset.m === "toggle") return;
    const item = b.closest(".mem-item"), id = item.dataset.id, m = state.memories.find((x) => x.id === id);
    try {
      if (b.dataset.m === "del") { const { error } = await sb.from("memories").delete().eq("id", id); if (error) throw new Error(error.message); state.memories = state.memories.filter((x) => x.id !== id); renderMemory(); }
      if (b.dataset.m === "keep") { await memUpdate(id, { source: "user", enabled: true }); renderMemory(); toast("Kept"); }
      if (b.dataset.m === "edit") {
        const body = item.querySelector(".mem-body");
        body.innerHTML = `<textarea class="mem-edit" rows="2" maxlength="300">${esc(m.content)}</textarea><div class="row-btns"><button type="button" class="btn sm primary" data-m="save">Save</button><button type="button" class="btn sm" data-m="cancel">Cancel</button></div>`;
        body.querySelector("textarea").focus();
      }
      if (b.dataset.m === "save") { const v = item.querySelector(".mem-edit").value.trim().slice(0, 300); if (!v) return; await memUpdate(id, { content: v }); renderMemory(); }
      if (b.dataset.m === "cancel") renderMemory();
    } catch (err) { toast(err.message, true); }
  });
  $("#mem-list").addEventListener("change", async (e) => {
    if (e.target.dataset.m !== "toggle") return;
    const id = e.target.closest(".mem-item").dataset.id;
    try { await memUpdate(id, { enabled: e.target.checked }); renderMemory(); } catch (err) { toast(err.message, true); e.target.checked = !e.target.checked; }
  });
  $("#mem-add").addEventListener("submit", async (e) => {
    e.preventDefault();
    const v = $("#mem-new").value.trim().replace(/\s+/g, " ").slice(0, 300);
    if (!v) return;
    const { data, error } = await sb.from("memories").insert({ id: crypto.randomUUID(), content: v, source: "user" }).select().single();
    if (error) return toast(error.message, true);
    state.memories.unshift(data);
    $("#mem-new").value = "";
    renderMemory();
  });
  $("#mem-on").addEventListener("change", async (e) => { try { await savePrefs({ memory: e.target.checked }); renderMemory(); refreshEstimate(); } catch (err) { toast(err.message, true); } });
  $("#mem-close").addEventListener("click", () => show("#memory-modal", false));
  $("#memory-modal").addEventListener("click", (e) => { if (e.target.id === "memory-modal") show("#memory-modal", false); });
  document.addEventListener("keydown", (e) => { if (e.key !== "Escape") return; if (pop) closePop(); for (const id of ["#memory-modal", "#summary-modal"]) if (!$(id).classList.contains("hidden")) show(id, false); });

  // Branching copies the messages with new ids; carry over the newest summary that ends inside the copied part.
  async function copyCheckpoint(fromConv, rows, payload, toConv) {
    const info = activeInfo(fromConv, rows.concat([]));
    if (!info || info.idx >= rows.length) return;
    const cp = info.cp, upto = payload[info.idx];
    const row = { id: crypto.randomUUID(), conversation_id: toConv, upto_message_id: upto.id, upto_created_at: upto.created_at, covered: info.idx + 1, summary: cp.summary, tokens: cp.tokens, model: cp.model };
    const { error } = await sb.from("context_summaries").insert(row);
    if (!error) addCkpt(toConv, { ...row, created_at: new Date().toISOString() });
  }

  window.LMWLong = {
    prefs, memoryOn, chatMode, imageOn, imageSettings, loraCatalog, loraCatalogSync, loadMemories, loadCkpts,
    prepareChat, rigChatPayload, ctxPayload, agentPrepare, agentToolNames, execTool,
    onRunEvent, onOpen, decorate, addChip, showSummary, openCtxPop, compactNow, openMemory, adoptPending, copyCheckpoint,
    estimateChat, estimateAgent,
  };
  // Memory is used by every chat; load it once signed in.
  setTimeout(() => { if (state.user) loadMemories().catch(() => {}); }, 1500);
};

(() => {
  // Help subtitles: memory
  const HELP_MEMORY = {
    ".ctx-pop input[data-a=mem]": "Turn memory on or off for this conversation only.",
    "#mem-on": "Include active saved facts in chats and agent tasks.",
    "before=>#mem-add~~~~#mem-new, #mem-list [data-m=toggle]": "Add a fact to remember across chats; untick a saved fact to stop using it.",
    ".mem-edit": "Edit this saved fact, then press Save to keep the change.",
    "after=>#summary-modal h2": "Earlier messages summarized for future requests; discarding it lets them be summarized again.",
  };
  window.LMWUI?.hints("memory", HELP_MEMORY, "");
})();
