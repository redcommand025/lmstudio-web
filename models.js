/* LMStudio-Web: model load dialog + adaptive effort selector.
 * Started by app.js (window.__startModels) once window.LMW exists, before agent mode starts.
 *
 * LOAD OPTIONS: only what LM Studio's REST API v1 (POST /api/v1/models/load) accepts:
 *   context_length, eval_batch_size, flash_attention, num_experts, offload_kv_cache_to_gpu.
 * EFFORT: each model gets the levels it really supports, worked out from LM Studio's model info
 *   (capabilities.reasoning.allowed_options + architecture) with a small known-family fallback.
 */
window.__startModels = function () {
  "use strict";
  const L = window.LMW;
  if (!L) return;
  const { state, $, esc, toast, show } = L;
  const store = window.safeStorage;
  const fmtN = (n) => Number(n).toLocaleString("en-US");
  const fmtGB = (b) => (b ? (b >= 1024 ** 3 ? (b / 1024 ** 3).toFixed(1) + " GB" : (b / 1024 ** 2).toFixed(0) + " MB") : "");
  const readLocal = (k, d) => { try { return JSON.parse(store.getItem(k) || "null") ?? d; } catch { return d; } };
  const writeLocal = (k, v) => { try { store.setItem(k, JSON.stringify(v)); } catch {} };

  // Settings that need a Supabase column: try the DB; if it's missing or fails, keep a local copy and never poison
  // state.settings (a bad key there would make every later settings save fail).
  async function persistSetting(key, value) {
    try { await L.saveSettings({ [key]: value }); return true; }
    catch (e) { delete state.settings[key]; writeLocal("lmw-" + key, value); return false; }
  }
  const readSetting = (key, d) => state.settings[key] ?? readLocal("lmw-" + key, d);

  /* ==================================================================== */
  /*  Effort                                                               */
  /* ==================================================================== */
  const ORDER = ["off", "low", "normal", "high", "max"];
  const LABEL = { off: "Off", low: "Low", normal: "Normal", high: "High", max: "Max" };
  const BUDGET = { low: 2048, high: 16384, max: -1 };
  const budgetTxt = (n) => (n === -1 ? "no output cap (max_tokens −1)" : `output capped at ${fmtN(n)} tokens`);

  // Known families, used only when LM Studio's model info has no reasoning capability.
  const FAMILY = [
    [/gpt-oss/i, "graded"],
    [/qwen3(?:[\w.\-/]*)?(?:instruct|coder|embedding)/i, "none"],
    [/qwen3(?:[\w.\-/]*)?thinking/i, "always"],
    [/qwen3|smollm3/i, "hybrid"],
    [/deepseek[-_ ]?r1|qwq|magistral|reasoner|exaone-deep|phi-4-reasoning|[-_/]thinking|-r1\b/i, "always"],
  ];
  const SOFT_OFF = /qwen3|smollm3/i; // understand the "/no_think" soft switch

  function capsOf(m) {
    if (!m || m.type === "embedding") return { kind: "none", levels: [], why: "This model doesn't support effort levels." };
    const hay = `${m.key} ${m.arch || ""} ${m.name || ""}`;
    const ro = Array.isArray(m.reasoning?.allowed_options) ? m.reasoning.allowed_options : null;
    let kind = null, source = "lm-studio";
    if (ro) {
      const graded = ro.some((x) => ["low", "medium", "high"].includes(x));
      if (graded) kind = "graded";
      else if (ro.includes("off") && ro.includes("on")) kind = "hybrid";
      else if (ro.includes("on")) kind = "always";
      else kind = "none";
    } else source = "family"; // no reasoning block in the model info: fall back to well-known families
    if (!kind) {
      kind = "none";
      for (const [re, k] of FAMILY) if (re.test(hay)) { kind = k; break; }
    }
    if (kind === "none") return { kind, levels: [], why: "This model doesn't support effort levels." };
    const has = (x) => !ro || ro.includes(x);
    let levels;
    if (kind === "graded") levels = [...(ro?.includes("off") ? ["off"] : []), ...(has("low") ? ["low"] : []), "normal", ...(has("high") ? ["high", "max"] : [])];
    else if (kind === "hybrid") levels = [...(ro ? (ro.includes("off") ? ["off"] : []) : SOFT_OFF.test(hay) ? ["off"] : []), "low", "normal", "high", "max"];
    else levels = ["low", "normal", "high", "max"];
    const softOff = SOFT_OFF.test(hay);
    return { kind, levels, source, allowed: ro, def: m.reasoning?.default || null, softOff, has };
  }

  const nearest = (levels, want) => {
    if (!levels.length) return null;
    if (levels.includes(want)) return want;
    const w = ORDER.indexOf(want);
    let best = levels[0], bd = 99;
    for (const l of levels) { const d = Math.abs(ORDER.indexOf(l) - w); if (d < bd) { bd = d; best = l; } }
    return best;
  };

  // The exact parameters a level sends for a model (also what the helper receives for rig-side runs).
  function requestFor(modelKey, level) {
    const m = state.models.find((x) => x.key === modelKey);
    const caps = capsOf(m);
    if (caps.kind === "none") return null;
    const lv = nearest(caps.levels, level || effective(modelKey).level);
    const out = { level: lv, label: LABEL[lv] };
    if (caps.kind === "graded") {
      if (lv === "off") out.reasoning_effort = "off";
      else if (lv === "low") out.reasoning_effort = "low";
      else if (lv === "normal") { if (caps.has("medium")) out.reasoning_effort = "medium"; }
      else { out.reasoning_effort = "high"; if (lv === "max") out.max_tokens = BUDGET.max; }
      return out;
    }
    if (lv === "off") {
      if (caps.allowed?.includes("off")) out.reasoning_effort = "off";
      if (caps.softOff) out.soft_off = true;
      return out;
    }
    if (caps.def === "off" && caps.allowed?.includes("on")) out.reasoning_effort = "on";
    if (BUDGET[lv] !== undefined) out.max_tokens = BUDGET[lv];
    return out;
  }

  function describe(caps, lv, m) {
    const name = m?.name || "this model";
    if (caps.kind === "none") return "This model doesn't support effort levels.";
    const src = caps.source === "lm-studio" ? "from LM Studio's model info" : "recognized by model name";
    if (caps.kind === "graded") {
      const t = {
        off: "Reasoning off.",
        low: "reasoning_effort = low: thinks briefly. Fastest.",
        normal: caps.has("medium") ? "reasoning_effort = medium: the balanced default." : "LM Studio's default for this model (nothing is sent).",
        high: "reasoning_effort = high: thinks longer on hard problems.",
        max: "reasoning_effort = high plus " + budgetTxt(BUDGET.max) + ", so very long thinking isn't cut off.",
      };
      return t[lv];
    }
    const alw = caps.kind === "always" ? " " + name + " always thinks; levels only set a token budget." : "";
    const t = {
      off: caps.allowed?.includes("off") ? `Turns thinking off${caps.softOff ? " (reasoning off + the /no_think switch)" : ""}: answers directly.` : "Turns thinking off with the /no_think switch (" + src + "): answers directly.",
      low: `Thinking on, ${budgetTxt(BUDGET.low)} (thinking + answer together).${alw}`,
      normal: "Thinking on at the model's default. Nothing is capped." + alw,
      high: `Thinking on, ${budgetTxt(BUDGET.high)} (raises any cap set in LM Studio).${alw}`,
      max: `Thinking on, ${budgetTxt(BUDGET.max)}.${alw}`,
    };
    return t[lv];
  }

  let pendingLevel = null; // chosen on a chat that doesn't exist yet
  let lastModelKey = null;
  const curConv = () => state.conversations.find((c) => c.id === state.currentId) || null;
  function savedLevel() {
    const c = curConv();
    const localMap = readLocal("lmw-effort-conv", {});
    return (c && (c.effort || localMap[c.id])) || (!c && pendingLevel) || readSetting("default_effort", null) || "normal";
  }
  function effective(modelKey) {
    const m = state.models.find((x) => x.key === (modelKey || state.model));
    const caps = capsOf(m);
    const saved = savedLevel();
    return { m, caps, saved, level: nearest(caps.levels, saved) };
  }

  const menu = () => $("#effort-menu");
  function renderEffort(notify) {
    const btn = $("#effort-btn");
    if (!btn) return;
    const { m, caps, saved, level } = effective();
    const wrap = $(".effort-picker");
    wrap.dataset.kind = m ? caps.kind : "none";
    if (!m || caps.kind === "none") {
      btn.disabled = true;
      btn.classList.add("disabled");
      $("#effort-label").textContent = "Effort";
      const why = !m ? "Pick a model to set its effort." : caps.why;
      btn.title = why; btn.setAttribute("aria-label", "Effort: " + why);
      hideMenu();
      return;
    }
    btn.disabled = false; btn.classList.remove("disabled");
    $("#effort-label").textContent = LABEL[level];
    const tip = `Effort: ${LABEL[level]}. ${describe(caps, level, m)}` + (saved !== level ? ` (Your saved level, ${LABEL[saved]}, isn't available on this model.)` : "");
    btn.title = tip; btn.setAttribute("aria-label", tip);
    if (!menu().classList.contains("hidden")) renderMenu();
    if (notify && saved !== level) toast(`${LABEL[saved]} effort isn't available on ${m.name}. Using ${LABEL[level]}.`);
  }
  function renderMenu() {
    const { m, caps, level } = effective();
    const kindTxt = { graded: "Reasoning effort model", hybrid: "Hybrid thinking model (can turn thinking off)", always: "Always-thinking model (token budget only)" }[caps.kind] || "";
    let html = `<div class="menu-head"><span>Effort · ${esc(kindTxt)}</span></div>`;
    for (const lv of caps.levels) {
      html += `<button type="button" class="ef-item${lv === level ? " on" : ""}" role="menuitemradio" aria-checked="${lv === level}" data-lv="${lv}" title="${esc(describe(caps, lv, m))}"><span class="ef-name">${LABEL[lv]}</span><span class="ef-desc">${esc(describe(caps, lv, m))}</span></button>`;
    }
    const def = readSetting("default_effort", null) || "normal";
    html += `<div class="ef-foot"><button type="button" class="link" id="effort-default">${def === level ? "✓ Default for new chats" : "Make " + LABEL[level] + " my default for new chats"}</button></div>`;
    menu().innerHTML = html;
  }
  function hideMenu() { menu()?.classList.add("hidden"); }
  async function chooseLevel(lv) {
    const c = curConv();
    if (c) {
      c.effort = lv;
      const { error } = await L.sb.from("conversations").update({ effort: lv }).eq("id", c.id);
      if (error) { const mp = readLocal("lmw-effort-conv", {}); mp[c.id] = lv; writeLocal("lmw-effort-conv", mp); }
    } else pendingLevel = lv;
    renderEffort();
    hideMenu();
  }
  async function setDefault() {
    const lv = effective().level;
    await persistSetting("default_effort", lv);
    toast(`${LABEL[lv]} is now your default effort for new chats.`);
    renderMenu();
  }
  function initEffortUI() {
    const btn = $("#effort-btn");
    if (!btn || btn.dataset.bound) return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (btn.disabled) return;
      const mn = menu();
      if (mn.classList.contains("hidden")) { renderMenu(); mn.classList.remove("hidden"); } else hideMenu();
    });
    menu().addEventListener("click", (e) => {
      e.stopPropagation();
      const it = e.target.closest(".ef-item");
      if (it) chooseLevel(it.dataset.lv);
      else if (e.target.id === "effort-default") setDefault();
    });
    document.addEventListener("click", (e) => { if (!e.target.closest(".effort-picker")) hideMenu(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideMenu(); });
  }

  // Called by app.js: model picked / list refreshed / conversation opened.
  function onModelChange() {
    initEffortUI();
    const changed = lastModelKey !== null && lastModelKey !== state.model;
    lastModelKey = state.model;
    renderEffort(changed);
  }
  function onConversationChange() { pendingLevel = null; renderEffort(); }
  function adoptPending(conv) {
    if (pendingLevel && conv) {
      conv.effort = pendingLevel;
      L.sb.from("conversations").update({ effort: pendingLevel }).eq("id", conv.id).then(({ error }) => {
        if (error) { const mp = readLocal("lmw-effort-conv", {}); mp[conv.id] = conv.effort; writeLocal("lmw-effort-conv", mp); }
      });
    }
    pendingLevel = null;
  }

  // ---- apply to a /v1/chat/completions body (in-tab runs; the helper does the same for rig-side runs) ----
  function applyToBody(body, eff) {
    if (!eff) return body;
    if (eff.reasoning_effort) body.reasoning_effort = eff.reasoning_effort;
    if (eff.max_tokens !== undefined) body.max_tokens = eff.max_tokens;
    if (eff.soft_off && Array.isArray(body.messages)) {
      const i = body.messages.map((m) => m.role).lastIndexOf("user");
      if (i >= 0 && typeof body.messages[i].content === "string" && !/\/no_think\s*$/.test(body.messages[i].content)) {
        body.messages = body.messages.slice();
        body.messages[i] = { ...body.messages[i], content: body.messages[i].content + "\n/no_think" };
      }
    }
    return body;
  }
  // POST a chat completion; if LM Studio refuses the effort parameters, run again at the model's default.
  async function chatFetch(body, signal, eff) {
    applyToBody(body, eff);
    let res = await L.rigFetch("/v1/chat/completions", { method: "POST", body: JSON.stringify(body), signal });
    if (!res.ok && eff && (res.status >= 400 && res.status < 500)) {
      const msg = await L.readError(res.clone());
      const next = { ...body };
      let changed = false;
      if ("reasoning_effort" in next && /reasoning|effort/i.test(msg)) { delete next.reasoning_effort; changed = true; }
      if ("max_tokens" in next && /max_tokens|max tokens|maximum/i.test(msg)) { delete next.max_tokens; changed = true; }
      if (changed) {
        toast("This model didn't accept the effort setting, so it ran at its default.");
        res = await L.rigFetch("/v1/chat/completions", { method: "POST", body: JSON.stringify(next), signal });
      }
    }
    return res;
  }

  /* ==================================================================== */
  /*  Load dialog                                                          */
  /* ==================================================================== */
  const DEFAULT_CTX = 4096;
  // Only the settings /api/v1/models/load accepts (a loaded instance's config also lists read-only fields like `parallel`).
  const pickLoad = (c) => { const o = {}; for (const k of ["context_length", "eval_batch_size", "num_experts"]) if (Number(c?.[k]) > 0) o[k] = Math.round(Number(c[k])); for (const k of ["flash_attention", "offload_kv_cache_to_gpu"]) if (typeof c?.[k] === "boolean") o[k] = c[k]; return o; };
  const prefsAll = () => readSetting("model_load_prefs", {}) || {};
  const NOT_IN_API = "GPU offload layers, KV cache quantization, CPU threads, RoPE base/scale, mmap, keep-in-memory, seed and idle TTL aren't settable through LM Studio's API, so they're not shown here. Set them in the LM Studio app.";
  const isMoe = (m, cfg) => cfg?.num_experts != null || /\bA\d+B\b|moe|mixtral|gpt-oss|-a\d+b/i.test(`${m.paramsString || ""} ${m.key} ${m.arch || ""}`);

  function friendlyLoadError(msg, model, cfg = {}) {
    const raw = String(msg || "").trim();
    if (/out of memory|insufficient|not enough (?:vram|memory|ram)|failed to allocate|cuda error|oom|memory/i.test(raw)) {
      const hints = [];
      if (cfg.context_length) hints.push(`a smaller context length (now ${fmtN(cfg.context_length)})`);
      hints.push("a smaller eval batch size", "KV cache on CPU (turn off “Offload KV cache to GPU”)", "a smaller quantization");
      return `Not enough memory to load ${model} with these settings. Try ${hints.join(", ")}. LM Studio said: ${raw.slice(0, 300)}`;
    }
    if (/not found|no such model|unknown model|does not exist/i.test(raw)) return `LM Studio can't find the model “${model}”. Refresh the model list. (${raw.slice(0, 200)})`;
    if (/unknown (?:key|field|param)|unrecognized|invalid|expected|must be/i.test(raw)) return `LM Studio rejected one of the load settings: ${raw.slice(0, 300)}`;
    return raw.slice(0, 400) || "LM Studio couldn't load the model.";
  }

  let jobsSupported = null; // helper has /api/model-jobs?
  async function helperHasJobs() {
    if (!state.settings.agent_url) return false;
    if (jobsSupported !== null) return jobsSupported;
    try { const h = await (await fetch(L.rigBase + "/health", { cache: "no-store" })).json(); jobsSupported = !!h.modelJobs; }
    catch { jobsSupported = false; }
    return jobsSupported;
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Unload (if reloading) then load, through the helper when it can do it (survives slow loads and flaky tunnels).
  async function performLoad(m, config, { reload, previous }, onPhase) {
    if (state.apiVersion !== "v1") { onPhase("loading"); return { result: await L.loadModelPlain(m.key) }; }
    if (await helperHasJobs()) {
      let job;
      try { job = (await L.rigApi("/api/model-jobs", { method: "POST", timeout: 20000, body: JSON.stringify({ model: m.key, config, previousConfig: previous || {}, instanceIds: reload ? (m.instances.length ? m.instances : [m.key]) : [] }) })).job; }
      catch (e) { if (e.status === 404 || e.status === 405) jobsSupported = false; else throw e; }
      if (job) {
        let fails = 0;
        for (;;) {
          onPhase(job.phase, job.elapsedMs);
          if (job.phase === "done") return { result: job.result };
          if (job.phase === "error") { const e = new Error(job.error || "Load failed"); e.restored = job.restored; throw e; }
          await sleep(900);
          try { job = (await L.rigApi("/api/model-jobs/" + encodeURIComponent(job.id), { timeout: 8000 })).job; fails = 0; }
          catch (e) { if (e.status === 404) throw new Error("The helper lost track of this load (it may have restarted). Refresh the model list to see whether the model loaded."); if (++fails > 120) throw e; }
        }
      }
    }
    // Direct to LM Studio.
    let previousOk = false;
    if (reload) {
      onPhase("unloading");
      for (const id of m.instances.length ? m.instances : [m.key]) {
        const r = await L.rigFetch("/api/v1/models/unload", { method: "POST", body: JSON.stringify({ instance_id: id }) });
        if (!r.ok) { const t = await L.readError(r); if (!/not found|not loaded|no such|unknown/i.test(t)) throw new Error(`Couldn't unload ${id} first: ${t}`); }
      }
      previousOk = true;
    }
    onPhase("loading");
    const doLoad = async (cfg) => {
      const res = await L.rigFetch("/api/v1/models/load", { method: "POST", body: JSON.stringify({ model: m.key, ...cfg, echo_load_config: true }) });
      if (!res.ok) throw new Error(await L.readError(res));
      return res.json();
    };
    try { return { result: await doLoad(config) }; }
    catch (e) {
      let msg = friendlyLoadError(e.message, m.name, config);
      if (previousOk) {
        try { await doLoad(previous || {}); msg += " The previous settings were loaded again."; const er = new Error(msg); er.restored = true; throw er; }
        catch (e2) { if (e2.restored) throw e2; msg += " The model is now unloaded (restoring it also failed)."; }
      }
      throw new Error(msg);
    }
  }

  let dlg = null;
  function ensureDialog() {
    if (dlg) return dlg;
    const el = document.createElement("div");
    el.id = "load-modal"; el.className = "modal hidden"; el.setAttribute("role", "dialog"); el.setAttribute("aria-modal", "true");
    el.innerHTML = `<form class="modal-card load-card" id="load-form" autocomplete="off" novalidate>
      <div class="modal-head"><h2 id="load-title">Load model</h2><button type="button" class="icon-btn" id="load-x" aria-label="Close">✕</button></div>
      <div id="load-sub" class="load-sub muted"></div>
      <div id="load-fields"></div>
      <div id="load-note" class="load-note muted"></div>
      <div id="load-msg" class="msg hidden"></div>
      <label class="load-skip"><input type="checkbox" id="load-skip" /> Don't ask next time — load with these settings (use ⚙ on a model to change them)</label>
      <div class="modal-actions">
        <button type="button" class="btn" id="load-reset">Reset to defaults</button>
        <span class="spacer"></span>
        <button type="button" class="btn" id="load-cancel">Cancel</button>
        <button type="submit" class="btn primary" id="load-go">Load</button>
      </div></form>`;
    document.body.appendChild(el);
    dlg = el;
    const close = () => { if (!dlg._busy) show(el, false); };
    el.querySelector("#load-x").onclick = close; el.querySelector("#load-cancel").onclick = close;
    el.addEventListener("mousedown", (e) => { if (e.target === el) close(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !el.classList.contains("hidden")) close(); });
    return el;
  }
  const triOpts = (v) => `<option value="">Auto (LM Studio default)</option><option value="true"${v === true ? " selected" : ""}>On</option><option value="false"${v === false ? " selected" : ""}>Off</option>`;
  const tri = (s) => (s === "true" ? true : s === "false" ? false : undefined);

  function openLoadDialog(m, { reload = false } = {}) {
    const el = ensureDialog();
    const prefs = prefsAll();
    const loadedCfg = reload ? (m.loadConfig || {}) : {};
    const last = prefs[m.key] || {};
    const maxCtx = m.maxContext || 131072;
    const init = {};
    for (const k of ["context_length", "eval_batch_size", "flash_attention", "offload_kv_cache_to_gpu", "num_experts"]) init[k] = loadedCfg[k] ?? last[k];
    const moe = isMoe(m, loadedCfg) || last.num_experts != null;
    const v1 = state.apiVersion === "v1";
    const ctxDef = Math.min(DEFAULT_CTX, maxCtx);
    el.querySelector("#load-title").textContent = reload ? "Reload with new settings" : "Load model";
    el.querySelector("#load-go").textContent = reload ? "Reload" : "Load";
    el.querySelector("#load-sub").innerHTML = `<b>${esc(m.name)}</b> · ${esc(m.key)}${m.meta ? " · " + esc(m.meta) : ""}${reload && loadedCfg.context_length ? ` · loaded now with ${fmtN(loadedCfg.context_length)} context` : ""}`;
    const box = el.querySelector("#load-fields");
    if (!v1) {
      box.innerHTML = `<p class="muted">Your LM Studio doesn't have the v1 load API (needs LM Studio 0.4+), so load settings can't be changed from here. The model will be loaded with LM Studio's defaults.</p>`;
    } else {
      const ctx = init.context_length || ctxDef;
      box.innerHTML = `
        <div class="lf" data-k="context_length"><label for="lf-ctx">Context length</label>
          <div class="lf-row"><input id="lf-ctx-r" type="range" min="256" max="${maxCtx}" step="256" value="${Math.min(ctx, maxCtx)}" /><input id="lf-ctx" type="number" min="1" max="${maxCtx}" step="256" value="${ctx}" /></div>
          <small class="muted">Tokens the model considers. Max for this model: ${fmtN(maxCtx)}. LM Studio's default is ${fmtN(ctxDef)}. More context uses more memory.</small></div>
        <div class="lf-grid"><div class="lf" data-k="eval_batch_size"><label for="lf-batch">Evaluation batch size</label>
          <input id="lf-batch" type="number" min="1" step="64" placeholder="Auto (LM Studio default, usually 512)" value="${init.eval_batch_size ?? ""}" />
          <small class="muted">Input tokens processed together. Only applies to models run by LM Studio's llama.cpp engine.</small></div>
        <div class="lf" data-k="flash_attention"><label for="lf-fa">Flash attention</label>
          <select id="lf-fa">${triOpts(init.flash_attention)}</select>
          <small class="muted">Can reduce memory use and speed things up (llama.cpp engine).</small></div>
        <div class="lf" data-k="offload_kv_cache_to_gpu"><label for="lf-kv">Offload KV cache to GPU</label>
          <select id="lf-kv">${triOpts(init.offload_kv_cache_to_gpu)}</select>
          <small class="muted">Off keeps the KV cache in system RAM, which frees GPU memory but is slower.</small></div>
        ${moe ? `<div class="lf" data-k="num_experts"><label for="lf-exp">Number of experts</label>
          <input id="lf-exp" type="number" min="1" step="1" placeholder="Auto (model default)" value="${init.num_experts ?? ""}" />
          <small class="muted">For Mixture-of-Experts models: how many experts are used per token.</small></div>` : ""}</div>`;
      const r = box.querySelector("#lf-ctx-r"), n = box.querySelector("#lf-ctx");
      r.oninput = () => { n.value = r.value; est(); };
      n.oninput = () => { if (n.value) r.value = Math.min(Number(n.value), maxCtx); est(); };
    }
    const est = () => {
      const c = Number(el.querySelector("#lf-ctx")?.value) || 0;
      const size = fmtGB(m.sizeBytes);
      el.querySelector("#load-note").innerHTML =
        `<b>Memory:</b> ${size ? `the weights take about ${esc(size)} (file size). ` : ""}LM Studio's API doesn't give a memory estimate; the KV cache grows with context length${c > 32768 ? ` — ${fmtN(c)} tokens is large, so watch for out-of-memory errors` : ""}. If a load fails you'll see the reason here.` +
        `<br><span class="load-na">Not shown: ${esc(NOT_IN_API)}</span>`;
    };
    est();
    const msg = el.querySelector("#load-msg");
    const setMsg = (t, kind) => { msg.className = "msg " + (kind || "") + (t ? "" : " hidden"); msg.textContent = t || ""; };
    setMsg("");
    el.querySelector("#load-skip").checked = !!prefs._skipDialog;
    const go = el.querySelector("#load-go"), form = el.querySelector("#load-form");
    const collect = () => {
      const cfg = {};
      if (!v1) return cfg;
      const c = Number(el.querySelector("#lf-ctx").value); if (c > 0) cfg.context_length = Math.round(c);
      const b = Number(el.querySelector("#lf-batch").value); if (b > 0) cfg.eval_batch_size = Math.round(b);
      const fa = tri(el.querySelector("#lf-fa").value); if (fa !== undefined) cfg.flash_attention = fa;
      const kv = tri(el.querySelector("#lf-kv").value); if (kv !== undefined) cfg.offload_kv_cache_to_gpu = kv;
      const ex = el.querySelector("#lf-exp"); if (ex && Number(ex.value) > 0) cfg.num_experts = Math.round(Number(ex.value));
      return cfg;
    };
    el.querySelector("#load-reset").onclick = () => {
      if (!v1) return;
      el.querySelector("#lf-ctx").value = ctxDef; el.querySelector("#lf-ctx-r").value = ctxDef;
      el.querySelector("#lf-batch").value = ""; el.querySelector("#lf-fa").value = ""; el.querySelector("#lf-kv").value = "";
      const ex = el.querySelector("#lf-exp"); if (ex) ex.value = "";
      setMsg("Reset to LM Studio's defaults. Nothing is sent for the blank settings.", "ok"); est();
    };
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (el._busy) return;
      const config = collect();
      el._busy = true;
      for (const x of el.querySelectorAll("input,select,button")) if (x.id !== "load-x") x.disabled = true;
      go.textContent = reload ? "Reloading…" : "Loading…";
      setMsg("Starting…", "");
      const t0 = Date.now();
      const phase = (ph, ms) => { const s = Math.round((ms ?? Date.now() - t0) / 1000); setMsg(`${ph === "unloading" ? "Unloading the current copy" : "Loading into memory"}… ${s}s. Big models can take a while; you can close this page, the rig keeps going.`, ""); };
      const key = m.key;
      state.busyModels.add(key); L.renderModelList?.(); L.setModel?.(state.model, false);
      let ok = false;
      try {
        const { result } = await performLoad(m, config, { reload, previous: pickLoad(loadedCfg) }, phase);
        ok = true;
        const applied = result?.load_config || config;
        const bits = [applied.context_length ? fmtN(applied.context_length) + " ctx" : "", result?.load_time_seconds ? Number(result.load_time_seconds).toFixed(1) + "s" : ""].filter(Boolean).join(" · ");
        toast(`${m.name} ${reload ? "reloaded" : "loaded"}${bits ? " (" + bits + ")" : ""}`);
        if (v1) {
          const all = { ...prefsAll() };
          all[key] = { ...config, at: Date.now() };
          all._skipDialog = el.querySelector("#load-skip").checked;
          await persistSetting("model_load_prefs", all);
        }
        el._busy = false;
        show(el, false);
      } catch (err) {
        setMsg(err.message || String(err), "error");
      } finally {
        el._busy = false;
        for (const x of el.querySelectorAll("input,select,button")) x.disabled = false;
        go.textContent = reload ? "Reload" : "Load";
        state.busyModels.delete(key);
        await L.refreshModels(true);
        if (ok && !m.loaded) { /* list refreshed above */ }
      }
    };
    show(el, true);
    setTimeout(() => el.querySelector("#lf-ctx")?.focus(), 30);
  }

  // Load button / picking a model that isn't loaded: ask, unless the user chose to skip the dialog.
  function loadWithPrefs(m) {
    const prefs = prefsAll();
    if (!prefs._skipDialog || state.apiVersion !== "v1") return openLoadDialog(m);
    const cfg = { ...(prefs[m.key] || {}) }; delete cfg.at;
    state.busyModels.add(m.key); L.renderModelList?.();
    toast(`Loading ${m.name}…`);
    performLoad(m, cfg, { reload: false }, () => {})
      .then(() => toast(`${m.name} loaded`))
      .catch((e) => { toast(e.message, true); openLoadDialog(m); })
      .finally(async () => { state.busyModels.delete(m.key); await L.refreshModels(true); });
  }
  const skipOn = () => !!prefsAll()._skipDialog;

  window.LMWModels = {
    capsOf, requestFor, effective, describe, onModelChange, onConversationChange, adoptPending, applyToBody, chatFetch,
    openLoadDialog, loadWithPrefs, skipOn, friendlyLoadError, renderEffort, LABEL,
    labelFor: (key) => requestFor(key)?.label || "",
  };
  initEffortUI();
  onModelChange();
};
