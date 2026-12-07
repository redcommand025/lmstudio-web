/* ComfyUI mode: make images with ComfyUI on the rig, through the helper (1.3.0+) at /comfyui/* (HTTP + websocket).
 * Simple mode builds the bundled txt2img / img2img workflow (comfy-core.js); Advanced mode runs an imported API-format
 * workflow with its editable inputs. Jobs live in ComfyUI's queue, so they keep going with this tab closed: every job is
 * saved in Supabase (comfy_generations) and re-checked against ComfyUI's /history when the page comes back. */
window.__startComfy = () => {
  const L = window.LMW;
  const { state, esc, toast, $, sb } = L;
  const K = () => window.LMWComfyCore;
  const HELPER_CMD = "npx github:redcommand025/lmstudio-web";
  const START_CMD = "python main.py --listen 127.0.0.1 --port 8188";
  const PENDING = ["queued", "running"];
  const C = {
    info: null, infoErr: "", infoKind: "", infoAt: 0, probing: null,
    obj: null, objAt: 0, objLoading: null,
    ws: null, wsOpen: false, wsTries: 0, wsTimer: null,
    gens: new Map(),      // generation row id → gen
    byPrompt: new Map(),  // ComfyUI prompt_id → gen
    runs: new Map(),      // conversation id → bar run
    executing: null,      // prompt_id ComfyUI is running for us
    pane: null, conv: null, panel: null, queuePop: null,
    blobs: new Map(), pollTimer: null, early: new Map(), reconciled: false, workflows: null,
  };
  const clientId = (() => { let id = ""; try { id = localStorage.getItem("lmw-comfy-client") || ""; } catch {} if (!id) { id = "lmw-" + (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2)); try { localStorage.setItem("lmw-comfy-client", id); } catch {} } return id; })();
  const base = () => L.rigBase;
  const tok = () => L.helperToken();
  async function cfetch(path, opts = {}) {
    const { timeout = 20000, ...rest } = opts;
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeout);
    try { return await fetch(base() + "/comfyui" + path, { ...rest, signal: ctrl.signal, headers: { Authorization: "Bearer " + tok(), ...(rest.headers || {}) } }); }
    finally { clearTimeout(t); }
  }
  async function cjson(path, opts = {}) {
    const r = await cfetch(path, opts);
    let j = null; try { j = await r.json(); } catch {}
    if (!r.ok) { const e = new Error((j && (j.error?.message || j.error)) || `ComfyUI error ${r.status}`); e.status = r.status; e.body = j; throw e; }
    return j;
  }

  // ---------- preferences ----------
  function prefs() {
    if (!C.prefs) {
      const p = state.settings.comfy_prefs || {};
      C.prefs = { params: { ...K().DEFAULT_PARAMS, ...(p.params || {}) }, useAdvanced: !!p.useAdvanced, advanced: p.advanced || null, helper: p.helper !== false, galleryTab: p.galleryTab === "gallery" ? "gallery" : "chats" };
      C.prefs.params.loras = Array.isArray(C.prefs.params.loras) ? C.prefs.params.loras : [];
    }
    return C.prefs;
  }
  let saveT = null;
  function savePrefs() {
    clearTimeout(saveT);
    saveT = setTimeout(() => { const p = prefs(); L.saveSettings({ comfy_prefs: { params: { ...p.params, positive: "" }, useAdvanced: p.useAdvanced, advanced: p.advanced, helper: p.helper, galleryTab: p.galleryTab || "chats" } }).catch((e) => console.warn("ComfyUI prefs:", e)); }, 700);
    paintStrip();
  }

  // ---------- detection ----------
  function menuStatus() {
    let s;
    if (!base()) s = { cls: "", text: "Needs the rig helper" };
    else if (C.infoKind === "old") s = { cls: "", text: "Update the helper to 1.3.0" };
    else if (!C.info) s = C.infoKind ? { cls: "", text: "Helper not reachable" } : null;
    else if (C.info.ok) s = { cls: "green", text: "Detected" + (C.info.version ? " · v" + C.info.version : "") };
    else s = { cls: "grey", text: "ComfyUI not detected" };
    const n = [...C.gens.values()].filter((g) => PENDING.includes(g.status)).length;
    if (n && s) s = { cls: "green pulse", text: `${n} image job${n === 1 ? "" : "s"} running` };
    L.setModeStatus("comfy", s);
    galUpdateNote();
  }
  async function probe(force = false) {
    if (!base()) { C.info = null; C.infoKind = "nohelper"; menuStatus(); return null; }
    if (C.probing) return C.probing;
    if (!force && C.info && Date.now() - C.infoAt < 8000) return C.info;
    C.probing = (async () => {
      try { C.info = await L.rigApi("/api/comfyui", { timeout: 9000 }); C.infoKind = ""; C.infoErr = ""; }
      catch (e) { C.info = null; C.infoKind = e.status === 404 ? "old" : e.status === 401 ? "auth" : "down"; C.infoErr = e.message || String(e); }
      C.infoAt = Date.now(); C.probing = null;
      menuStatus(); L.renderBar();
      if (C.info?.ok) { connectWs(); loadObjectInfo(); reconcile(); }
      if (state.mode === "comfy") { paintStrip(); if (!C.conv) paintEmpty(); }
      return C.info;
    })();
    return C.probing;
  }
  async function loadObjectInfo(force = false) {
    if (C.objLoading) return C.objLoading;
    if (C.obj && !force && Date.now() - C.objAt < 5 * 60_000) return C.obj;
    C.objLoading = (async () => {
      try {
        const raw = await cjson("/object_info", { timeout: 30000 });
        C.obj = K().parseObjectInfo(raw); C.objAt = Date.now();
        const p = prefs().params;
        if (!p.ckpt || (C.obj.checkpoints.length && !C.obj.checkpoints.includes(p.ckpt))) { p.ckpt = C.obj.checkpoints[0] || ""; }
        if (C.obj.samplers.length && !C.obj.samplers.includes(p.sampler)) p.sampler = C.obj.samplers[0];
        if (C.obj.schedulers.length && !C.obj.schedulers.includes(p.scheduler)) p.scheduler = C.obj.schedulers[0];
      } catch (e) { console.warn("object_info:", e); }
      C.objLoading = null;
      paintStrip(); if (C.panel) paintPanel();
      return C.obj;
    })();
    return C.objLoading;
  }

  // ---------- websocket ----------
  function connectWs() {
    if (!base() || (C.ws && C.ws.readyState <= 1)) return;
    const url = base().replace(/^http/i, "ws") + "/comfyui/ws?clientId=" + encodeURIComponent(clientId) + "&token=" + encodeURIComponent(tok());
    let ws;
    try { ws = new WebSocket(url); } catch (e) { console.warn("ComfyUI ws:", e); return; }
    ws.binaryType = "arraybuffer";
    C.ws = ws;
    ws.onopen = () => { C.wsOpen = true; C.wsTries = 0; refreshQueue(); };
    ws.onmessage = (ev) => { try { onWs(ev.data); } catch (e) { console.warn("ComfyUI event:", e); } };
    ws.onclose = () => {
      C.wsOpen = false; if (C.ws === ws) C.ws = null;
      const pending = [...C.gens.values()].some((g) => PENDING.includes(g.status));
      if (!state.user) return;
      clearTimeout(C.wsTimer);
      C.wsTimer = setTimeout(() => { if (pending || state.mode === "comfy") probe(true); }, Math.min(30000, 1000 * 2 ** C.wsTries++));
    };
  }
  const waitWs = (ms = 3000) => new Promise((res) => { const t0 = Date.now(); const tick = () => (C.wsOpen || Date.now() - t0 > ms ? res(C.wsOpen) : setTimeout(tick, 100)); tick(); });
  function onWs(data) {
    if (typeof data !== "string") {
      const f = K().parsePreviewFrame(data);
      const g = C.executing && C.byPrompt.get(C.executing);
      if (f && g) { const old = g.live.preview; g.live.preview = URL.createObjectURL(new Blob([f.bytes], { type: f.mime })); if (old) setTimeout(() => URL.revokeObjectURL(old), 2000); paintLive(g); }
      return;
    }
    const m = JSON.parse(data), d = m.data || {};
    if (m.type === "status") { refreshQueueSoon(); return; }
    const g = d.prompt_id ? C.byPrompt.get(d.prompt_id) : null;
    if (!g) {
      // ComfyUI can start a job before POST /prompt has answered with its id: keep its first events and replay them.
      if (d.prompt_id && m.type !== "status") { const a = C.early.get(d.prompt_id) || []; if (a.length < 400) a.push(data); C.early.set(d.prompt_id, a); if (C.early.size > 50) C.early.delete(C.early.keys().next().value); }
      return;
    }
    g.live.at = Date.now();
    if (m.type === "execution_start") { C.executing = d.prompt_id; setGenStatus(g, "running"); phase(g, { kind: "loading", label: "Starting", detail: "" }); }
    else if (m.type === "executing") {
      if (d.node == null) { if (C.executing === d.prompt_id) C.executing = null; finish(g); return; }
      C.executing = d.prompt_id;
      if (g.status !== "running") setGenStatus(g, "running");
      const n = g.workflow?.[d.node] || {};
      const ph = K().phaseForNode(n.class_type, n._meta?.title);
      g.live.node = d.node; g.live.kind = ph.kind; g.live.label = ph.label; g.live.pct = null;
      phase(g, ph);
    } else if (m.type === "progress") {
      C.executing = d.prompt_id;
      if (g.status !== "running") setGenStatus(g, "running");
      const pct = d.max ? Math.round((d.value / d.max) * 100) : null;
      const label = g.live.kind === "sampling" ? g.live.label : "Sampling";
      g.live.kind = "sampling"; g.live.pct = pct; g.live.step = d.value; g.live.max = d.max;
      phase(g, { kind: "sampling", label, detail: `step ${d.value}/${d.max}`, pct });
    } else if (m.type === "executed") { const ims = d.output?.images || []; g.live.images = [...(g.live.images || []), ...ims]; }
    else if (m.type === "execution_success") finish(g);
    else if (m.type === "execution_error") finish(g, { status: "error", error: [d.exception_type, d.exception_message].filter(Boolean).join(": ") || "ComfyUI reported an error" });
    else if (m.type === "execution_interrupted") finish(g, { status: "interrupted" });
  }
  let qT = null;
  function refreshQueueSoon() { clearTimeout(qT); qT = setTimeout(refreshQueue, 250); }
  async function refreshQueue() {
    const pend = [...C.gens.values()].filter((g) => PENDING.includes(g.status) && g.prompt_id);
    if (!pend.length && !C.queuePop) return null;
    let q;
    try { q = await cjson("/queue", { timeout: 10000 }); } catch { return null; }
    const running = (q.queue_running || []).map((x) => x[1]);
    const pending = (q.queue_pending || []).slice().sort((a, b) => a[0] - b[0]).map((x) => x[1]);
    for (const g of pend) {
      const i = pending.indexOf(g.prompt_id);
      if (i >= 0 && g.status === "queued") { g.live.pos = i + 1 + running.length; phase(g, { kind: "queued", label: "Queued", detail: `position ${g.live.pos}` }); }
      else if (i < 0 && !running.includes(g.prompt_id) && Date.now() - (g.live.at || 0) > 1500) checkHistory(g);
    }
    if (C.queuePop) paintQueue(q);
    return q;
  }
  // Safety net: if events stop (another tab took the socket, or the socket dropped), poll ComfyUI.
  function schedulePoll() {
    clearTimeout(C.pollTimer);
    const pend = [...C.gens.values()].filter((g) => PENDING.includes(g.status) && g.prompt_id);
    if (!pend.length) return;
    C.pollTimer = setTimeout(async () => {
      if (!C.wsOpen) connectWs();
      for (const g of pend) if (Date.now() - (g.live.at || 0) > 6000) await checkHistory(g);
      await refreshQueue();
      schedulePoll();
    }, 4000);
  }
  async function checkHistory(g) {
    if (!g.prompt_id || g.finishing) return;
    try {
      const h = await cjson("/history/" + encodeURIComponent(g.prompt_id), { timeout: 10000 });
      if (h && h[g.prompt_id]) return finish(g);
      const q = await cjson("/queue", { timeout: 10000 });
      const all = [...(q.queue_running || []), ...(q.queue_pending || [])].map((x) => x[1]);
      if (!all.includes(g.prompt_id)) finish(g, { status: "error", error: "ComfyUI no longer has this job (was it restarted, or the queue cleared?)" , force: true });
    } catch {}
  }

  // ---------- runs (progress bar + sidebar dots) ----------
  function runFor(convId) {
    let r = C.runs.get(convId);
    if (!r) {
      r = { id: convId, kind: "comfy", remote: true, status: null, pane: null, stop: () => interruptConv(convId) };
      C.runs.set(convId, r);
    }
    if (C.conv?.id === convId && C.pane) r.pane = C.pane;
    return r;
  }
  function startRun(g) {
    const r = runFor(g.conversation_id);
    if (!L.isActive(r)) { L.setRunStatus(r, "running"); const p = L.initProg(r); p.source = "helper"; p.startedAt = Date.now(); L.pushPhase(r, { kind: "queued", label: "Queued", detail: "" }); }
    L.registerRun(r);
    menuStatus();
    schedulePoll();
  }
  function phase(g, ph) {
    const r = C.runs.get(g.conversation_id);
    if (r && L.isActive(r)) { L.pushPhase(r, ph); L.renderBar(); L.updateRunIndicators(); }
    paintLive(g);
  }
  function setGenStatus(g, st) {
    if (g.status === st) return;
    g.status = st;
    if (g.id) sb.from("comfy_generations").update({ status: st, updated_at: new Date().toISOString() }).eq("id", g.id).then(({ error }) => error && console.warn(error.message));
    paintCard(g);
  }
  async function finish(g, hint = null) {
    if (g.finishing || !PENDING.includes(g.status)) return;
    g.finishing = true;
    let res = null;
    if (!hint?.force) {
      for (let i = 0; i < 6 && !res; i++) {
        try { const h = await cjson("/history/" + encodeURIComponent(g.prompt_id), { timeout: 10000 }); if (h && h[g.prompt_id]) res = K().parseHistoryEntry(h[g.prompt_id]); } catch {}
        if (!res) await new Promise((r) => setTimeout(r, 600));
      }
    }
    if (!res) res = { status: hint?.status || (g.live.images?.length ? "done" : "error"), images: (g.live.images || []).filter((i) => i.type !== "temp"), error: hint?.error };
    if (hint?.status === "error" && hint.error) res.error = hint.error;
    if (hint?.status === "interrupted") res.status = "interrupted";
    g.status = res.status; g.images = res.images || []; g.error = res.error || null;
    if (C.executing === g.prompt_id) C.executing = null;
    if (g.live.preview) { const u = g.live.preview; setTimeout(() => URL.revokeObjectURL(u), 3000); }
    g.live = { at: Date.now() };
    let thumb = null;
    if (g.images[0]) thumb = await makeThumb(g.images[0]).catch(() => null);
    g.thumb = thumb || g.thumb;
    if (g.id) { const { error } = await sb.from("comfy_generations").update({ status: g.status, images: g.images, error: g.error, thumb: g.thumb, updated_at: new Date().toISOString() }).eq("id", g.id); if (error) console.warn(error.message); }
    paintCard(g);
    // End the conversation's run once nothing of it is left in ComfyUI's queue.
    const left = [...C.gens.values()].some((x) => x.conversation_id === g.conversation_id && PENDING.includes(x.status) && x !== g);
    const r = C.runs.get(g.conversation_id);
    if (!left && r && L.isActive(r)) {
      const st = g.status === "done" ? "done" : g.status === "interrupted" ? "stopped" : "error";
      if (st === "error") L.initProg(r).message = g.error || "ComfyUI reported an error";
      if (st === "done") L.pushPhase(r, { kind: "saving", label: `Saved ${g.images.length} image${g.images.length === 1 ? "" : "s"}`, detail: "" });
      L.setRunStatus(r, st);
      const c = state.conversations.find((x) => x.id === g.conversation_id);
      if (c) sb.from("conversations").update({ run_status: c.run_status ?? null, unseen: !!c.unseen }).eq("id", c.id).then(() => {});
    }
    menuStatus();
    if (st0()) toast(g.status === "done" ? `Image ready${g.images.length > 1 ? ` (${g.images.length})` : ""}` : g.status === "interrupted" ? "Generation stopped" : "Generation failed", g.status === "error");
    schedulePoll();
    function st0() { return document.hidden === false && C.conv?.id !== g.conversation_id; }
  }
  async function interruptConv(convId) {
    const mine = [...C.gens.values()].filter((g) => g.conversation_id === convId && PENDING.includes(g.status));
    for (const g of mine) await cancelGen(g);
  }
  async function cancelGen(g) {
    try {
      if (g.prompt_id && C.executing === g.prompt_id) await cfetch("/interrupt", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      else if (g.prompt_id) { await cfetch("/queue", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ delete: [g.prompt_id] }) }); finish(g, { status: "interrupted", force: true }); }
    } catch (e) { toast("Couldn't stop it: " + (e.message || e), true); }
  }

  // ---------- images ----------
  async function imageUrl(im) {
    const key = K().viewQuery(im);
    if (C.blobs.has(key)) return C.blobs.get(key);
    if (G.missing.has(key)) { const e = new Error("missing on PC"); e.missing = true; throw e; }
    const r = await cfetch("/view?" + key, { timeout: 60000 });
    if (r.status === 404) { G.missing.add(key); const e = new Error("missing on PC"); e.missing = true; throw e; }
    if (!r.ok) throw new Error("ComfyUI couldn't send the image (" + r.status + ")");
    const u = URL.createObjectURL(await r.blob());
    C.blobs.set(key, u);
    return u;
  }
  async function makeThumb(im) {
    const u = await imageUrl(im);
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = u; });
    const s = Math.min(1, 320 / Math.max(img.naturalWidth, img.naturalHeight));
    const cv = document.createElement("canvas"); cv.width = Math.max(1, Math.round(img.naturalWidth * s)); cv.height = Math.max(1, Math.round(img.naturalHeight * s));
    cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
    return cv.toDataURL("image/jpeg", 0.72);
  }
  async function uploadImage(blob, name) {
    const fd = new FormData();
    fd.append("image", blob, name || "init.png");
    fd.append("overwrite", "false");
    const r = await cfetch("/upload/image", { method: "POST", body: fd, timeout: 60000 });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j?.name) throw new Error((j && j.error) || "ComfyUI didn't accept the image");
    return j; // { name, subfolder, type }
  }
  async function smallPreview(blob) {
    const u = URL.createObjectURL(blob);
    try {
      const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = u; });
      const s = Math.min(1, 160 / Math.max(img.naturalWidth, img.naturalHeight));
      const cv = document.createElement("canvas"); cv.width = Math.round(img.naturalWidth * s) || 1; cv.height = Math.round(img.naturalHeight * s) || 1;
      cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
      return { data: cv.toDataURL("image/jpeg", 0.7), w: img.naturalWidth, h: img.naturalHeight };
    } finally { URL.revokeObjectURL(u); }
  }
  async function setInit(blob, name) {
    try {
      toast("Uploading image to ComfyUI…");
      const up = await uploadImage(blob, name);
      const pv = await smallPreview(blob).catch(() => null);
      const p = prefs().params;
      p.init = { name: up.name, subfolder: up.subfolder || "", preview: pv?.data || "", w: pv?.w, h: pv?.h };
      if (prefs().useAdvanced) prefs().useAdvanced = false;
      savePrefs(); if (C.panel) paintPanel();
      toast("Image to image: on");
    } catch (e) { toast(e.message || String(e), true); }
  }

  // ---------- generate ----------
  function summaryOf(p) {
    const bits = [];
    if (p.mode === "advanced") bits.push("🧩 " + (p.workflowName || "custom workflow"));
    if (p.ckpt) bits.push(String(p.ckpt).replace(/\.(safetensors|ckpt|pt)$/i, ""));
    if (p.width && p.height && !p.init) bits.push(`${p.width}×${p.height}`);
    if (p.init) bits.push(`img2img ${Number(p.denoise).toFixed(2)}`);
    if (p.steps) bits.push(`${p.steps} steps`);
    if (p.cfg != null) bits.push(`CFG ${p.cfg}`);
    if (p.sampler) bits.push(`${p.sampler}${p.scheduler ? "/" + p.scheduler : ""}`);
    if (p.batch > 1) bits.push(`×${p.batch}`);
    if (p.loras?.length) bits.push(p.loras.map((l) => `LoRA ${l.name.replace(/\.(safetensors|pt)$/i, "")} ${l.strength}`).join(", "));
    if (p.seed != null) bits.push(`seed ${p.seed}`);
    return bits.join(" · ");
  }
  function build(text) {
    const P = prefs();
    if (P.useAdvanced && P.advanced?.workflow) {
      const adv = P.advanced, vals = { ...(adv.values || {}) };
      const fields = adv.fields || K().detectFields(adv.workflow);
      const pos = fields.find((f) => f.role === "positive") || fields.find((f) => f.kind === "text");
      if (pos) vals[pos.key] = text;
      const { workflow, usedSeeds } = K().applyFields(adv.workflow, vals, { randomizeSeeds: adv.seedMode !== "fixed" });
      const sm = K().summarizeWorkflow(workflow);
      const seed = Object.values(usedSeeds)[0];
      return { workflow, params: { mode: "advanced", workflowName: adv.name || "", positive: text, negative: sm.negative, ckpt: sm.ckpt, steps: sm.steps, cfg: sm.cfg, sampler: sm.sampler, scheduler: sm.scheduler, width: sm.width, height: sm.height, seed, seeds: usedSeeds } };
    }
    const p = { ...P.params, positive: text };
    const { workflow, seed } = K().defaultWorkflow({ ...p, seed: p.seedMode === "fixed" ? p.seed : -1 });
    const params = { mode: "simple", positive: text, negative: p.negative, ckpt: p.ckpt, sampler: p.sampler, scheduler: p.scheduler, steps: p.steps, cfg: p.cfg, width: p.width, height: p.height, batch: p.batch, seed, seedMode: p.seedMode, loras: p.loras.filter((l) => l.name), denoise: p.denoise, init: p.init ? { name: p.init.name, subfolder: p.init.subfolder, preview: p.init.preview } : null };
    if (!params.init) delete params.denoise;
    return { workflow, params };
  }
  async function submit(text, opts = {}) {
    if (!base()) { toast("Connect the rig helper first (Settings)", true); L.openSettings(); return false; }
    const info = await probe(true);
    if (!info?.ok) { toast(C.infoKind === "old" ? "Restart the helper to version 1.3.0 for ComfyUI" : "ComfyUI isn't reachable. See the steps on screen.", true); paintEmpty(true); return false; }
    await loadObjectInfo();
    const P = prefs();
    if (!(P.useAdvanced && P.advanced?.workflow) && !P.params.ckpt) { toast("ComfyUI has no checkpoints. Put a model in ComfyUI/models/checkpoints and press ↻ in ⚙ Settings.", true); return false; }
    let built;
    try { built = opts.built || build(text); } catch (e) { toast(e.message || String(e), true); return false; }
    let convId = state.currentId;
    if (!convId || L.convMode(state.conversations.find((c) => c.id === convId)) !== "comfy") {
      try {
        const c = await L.createConversation(text.replace(/\s+/g, " ").slice(0, 60) || "Image", state.model || null, "comfy");
        convId = c.id; state.currentId = c.id;
        C.conv = c; runFor(c.id).pane = C.pane;
        L.renderSidebar();
      } catch (e) { toast(e.message || String(e), true); return false; }
    }
    await waitWs(2500);
    const { data: row, error } = await sb.from("comfy_generations").insert({ conversation_id: convId, client_id: clientId, status: "queued", params: built.params, workflow: built.workflow }).select().single();
    if (error) { toast(error.message, true); return false; }
    const g = addGen(row);
    if (C.conv?.id === convId) { hideEmptyCard(); C.pane.appendChild(cardEl(g)); scrollEnd(); }
    galNotify(g);
    startRun(g);
    try {
      const j = await cjson("/prompt", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: built.workflow, client_id: clientId }), timeout: 30000 });
      g.prompt_id = j.prompt_id; C.byPrompt.set(g.prompt_id, g);
      g.live.at = Date.now();
      const early = C.early.get(g.prompt_id); C.early.delete(g.prompt_id);
      for (const ev of early || []) try { onWs(ev); } catch {}
      await sb.from("comfy_generations").update({ prompt_id: g.prompt_id }).eq("id", g.id);
      sb.from("conversations").update({ run_status: "running", unseen: false }).eq("id", convId).then(() => {});
      const c = state.conversations.find((x) => x.id === convId); if (c) c.run_status = "running";
      L.bumpConversation(convId);
      phase(g, { kind: "queued", label: "Queued", detail: j.number != null ? "" : "" });
      refreshQueueSoon();
    } catch (e) {
      const msg = e.body ? K().errorText(e.body) : e.message || String(e);
      g.status = "queued"; // let finish() record it
      await finish(g, { status: "error", error: msg, force: true });
    }
    return true;
  }
  function addGen(row) {
    let g = C.gens.get(row.id);
    if (g) { Object.assign(g, { ...row, live: g.live, el: g.el, finishing: g.finishing }); }
    else { g = { ...row, images: row.images || [], live: { at: Date.now() } }; C.gens.set(row.id, g); }
    if (g.prompt_id) C.byPrompt.set(g.prompt_id, g);
    return g;
  }
  // Jobs that were queued/running when a page closed: ask ComfyUI how they ended (or attach to them if still going).
  async function reconcile() {
    if (C.reconciled || !state.user) return;
    C.reconciled = true;
    const { data, error } = await sb.from("comfy_generations").select("*").in("status", PENDING).order("created_at").limit(100);
    if (error) { console.warn(error.message); C.reconciled = false; return; }
    if (!data?.length) return;
    let q = null;
    try { q = await cjson("/queue", { timeout: 10000 }); } catch {}
    const inQueue = new Set([...(q?.queue_running || []), ...(q?.queue_pending || [])].map((x) => x[1]));
    for (const row of data) {
      const g = addGen(row);
      if (!g.prompt_id) { g.status = "queued"; await finish(g, { status: "error", error: "This job never reached ComfyUI (the page closed while sending it). Run it again.", force: true }); continue; }
      startRun(g);
      g.live.at = 0;
      if (inQueue.has(g.prompt_id)) { phase(g, { kind: "queued", label: "Queued", detail: "" }); continue; }
      await checkHistory(g);
    }
    refreshQueueSoon();
  }

  // ---------- conversation view ----------
  const scrollEnd = () => { const b = $("#messages"); b.scrollTop = b.scrollHeight; };
  function hideEmptyCard() { C.pane?.querySelector(".cf-empty")?.remove(); }
  function emptyHtml() {
    const P = prefs();
    if (!base()) return `<div class="cf-help"><h3>Connect your rig helper</h3><p>ComfyUI runs on your PC; the site talks to it through the rig helper. Start the helper (<code>${HELPER_CMD}</code>) and add its address in Settings.</p><div class="row-btns"><button class="btn primary" type="button" data-a="settings">Open Settings</button></div></div>`;
    if (C.infoKind === "old") return `<div class="cf-help"><h3>Restart your helper for ComfyUI</h3><p>Your rig helper is older than 1.3.0. Stop it on your PC (<kbd>Ctrl</kbd>+<kbd>C</kbd>) and run it again:</p><pre class="st-cmd"><code>${HELPER_CMD}</code></pre><div class="row-btns"><button class="btn" type="button" data-a="probe">Check again</button></div></div>`;
    if (C.infoKind) return `<div class="cf-help"><h3>Can't reach the helper</h3><p>${esc(C.infoErr)}</p><div class="row-btns"><button class="btn" type="button" data-a="probe">Try again</button></div></div>`;
    if (!C.info) return `<div class="cf-help"><div class="spinner"></div></div>`;
    if (!C.info.ok) return `<div class="cf-help"><h3>ComfyUI not detected</h3><p>The helper couldn't reach ComfyUI at <code>${esc(C.info.url || "")}</code>${C.info.error ? ` (${esc(C.info.error)})` : ""}.</p>
      <ol><li>Start ComfyUI on your PC:<pre class="st-cmd"><code>${START_CMD}</code></pre>or open the ComfyUI desktop app (it uses port 8000 by default; check Settings → Server Config).</li><li>If it runs on another address or port, set it here:</li></ol>
      <div class="cf-url-row"><input class="cf-url" type="url" value="${esc(C.info.url || "http://127.0.0.1:8188")}" aria-label="ComfyUI address"/><button class="btn" type="button" data-a="saveurl">Save</button><button class="btn primary" type="button" data-a="probe">Check again</button></div>
      <p class="muted small">ComfyUI only needs to listen on 127.0.0.1: the helper connects to it on your PC, so nothing extra is exposed to the internet.</p></div>`;
    const o = C.obj;
    const dev = C.info.devices?.[0]?.name ? String(C.info.devices[0].name).replace(/^cuda:\d+\s*/, "").replace(/\s*:.*$/, "") : "";
    return `<div class="cf-ready"><div class="logo big cf-logo">🎨</div><h1>What should we make?</h1>
      <p class="muted">ComfyUI ${esc(C.info.version || "")} is ready${dev ? " on " + esc(dev) : ""}. ${o ? `${o.checkpoints.length} checkpoint${o.checkpoints.length === 1 ? "" : "s"}${o.hasLora ? `, ${o.loras.length} LoRA${o.loras.length === 1 ? "" : "s"}` : ""}.` : ""}</p>
      ${o && !o.checkpoints.length ? `<p class="msg error">No checkpoints found. Put a model (.safetensors) in <code>ComfyUI/models/checkpoints</code>, then press ↻ in ⚙ Settings.</p>` : ""}
      <p class="muted small">Describe an image below and press 🎨. ${P.helper ? "✨ turns a short idea into a detailed prompt with your LM Studio model. " : ""}Jobs keep running in ComfyUI if you close this tab.</p></div>`;
  }
  function paintEmpty(force = false) {
    if (!C.pane || !C.pane.isConnected || state.mode !== "comfy") return;
    if (C.conv && !force) return;
    let box = C.pane.querySelector(".cf-empty");
    if (C.conv && C.pane.querySelector(".cf-card") && !(C.info && !C.info.ok)) { box?.remove(); return; }
    if (!box) { box = document.createElement("div"); box.className = "cf-empty"; C.pane.prepend(box); }
    box.innerHTML = emptyHtml();
  }
  function reset(pane) {
    C.conv = null; C.pane = pane;
    pane.classList.add("comfy-pane");
    wirePane(pane);
    $("#empty")?.classList.add("hidden");
    pane.replaceChildren();
    paintEmpty();
    probe();
  }
  async function open(c, pane, opts = {}) {
    C.conv = c; C.pane = pane;
    pane.classList.add("comfy-pane"); wirePane(pane);
    $("#empty")?.classList.add("hidden");
    L.mountPane(pane);
    const r = C.runs.get(c.id); if (r) { r.pane = pane; r.unseen = false; }
    pane.innerHTML = `<div class="cf-loading"><div class="spinner"></div></div>`;
    probe();
    const { data, error } = await sb.from("comfy_generations").select("*").eq("conversation_id", c.id).order("created_at");
    if (C.conv !== c || C.pane !== pane) return;
    if (error) { pane.innerHTML = `<div class="msg error">${esc(error.message)}</div>`; return; }
    pane.replaceChildren();
    for (const row of data || []) { const g = addGen(row); pane.appendChild(cardEl(g)); if (PENDING.includes(g.status) && g.prompt_id && !L.isActive(C.runs.get(c.id))) { startRun(g); checkHistory(g); } }
    if (!data?.length) paintEmpty(true);
    else if (C.info && !C.info.ok) paintEmpty(true);
    if (opts.highlight) {
      const el = pane.querySelector(`.cf-card[data-id="${opts.highlight}"]`);
      if (el) { el.scrollIntoView({ block: "center" }); el.classList.add("cf-flash"); }
      else scrollEnd();
    } else scrollEnd();
    L.markSeen(c.id);
    L.updateRunIndicators();
  }
  function cardEl(g) {
    const el = document.createElement("div");
    el.className = "cf-card"; el.dataset.id = g.id;
    g.el = el;
    paintCard(g);
    return el;
  }
  function liveText(g) {
    if (g.status === "queued") return g.prompt_id ? `Queued${g.live.pos ? ` · position ${g.live.pos}` : ""}` : "Sending to ComfyUI…";
    if (g.status === "running") {
      if (g.live.kind === "sampling" && g.live.max) return `${g.live.label || "Sampling"} step ${g.live.step}/${g.live.max}`;
      return g.live.label || "Starting";
    }
    return "";
  }
  function paintLive(g) {
    const el = g.el;
    if (!el || !el.isConnected) return;
    const live = el.querySelector(".cf-live");
    if (!live) return paintCard(g);
    live.querySelector(".cf-live-label").textContent = liveText(g);
    const bar = live.querySelector(".cf-prog i");
    bar.style.width = (g.live.kind === "sampling" && g.live.pct != null ? g.live.pct : g.status === "running" ? 4 : 0) + "%";
    const pv = live.querySelector(".cf-preview");
    if (g.live.preview) { pv.src = g.live.preview; pv.classList.remove("hidden"); }
    galPaintTile(g);
  }
  function paintCard(g) {
    const el = g.el;
    if (!el || !el.isConnected && el.parentNode) return;
    const p = g.params || {};
    const pending = PENDING.includes(g.status);
    const imgs = g.images || [];
    el.dataset.status = g.status;
    el.innerHTML = `
      <div class="cf-head"><div class="cf-prompt">${esc(p.positive || "")}</div>${p.init?.preview ? `<img class="cf-init" alt="Start image" title="Image to image" src="${esc(p.init.preview)}"/>` : ""}</div>
      <div class="cf-params muted">${esc(summaryOf(p))}</div>
      ${pending ? `<div class="cf-live"><img class="cf-preview hidden" alt="Live preview"/><div class="cf-live-row"><span class="spinner sm"></span><span class="cf-live-label"></span><button type="button" class="btn sm" data-a="interrupt">${g.status === "running" ? "Interrupt" : "Cancel"}</button></div><div class="cf-prog"><i></i></div></div>` : ""}
      ${g.status === "error" ? `<div class="msg error cf-err">${esc(g.error || "Something went wrong")}</div>` : ""}
      ${g.status === "interrupted" ? `<div class="cf-note muted">Stopped.</div>` : ""}
      ${imgs.length ? `<div class="cf-images n${Math.min(imgs.length, 4)}">${imgs.map((im, i) => `<figure class="cf-fig" data-i="${i}"><button type="button" class="cf-imgbtn" data-a="view" aria-label="Open image ${i + 1}"><img alt="${esc((p.positive || "").slice(0, 80))}" ${g.thumb && i === 0 ? `src="${esc(g.thumb)}"` : ""}/></button>
        <div class="cf-img-acts"><button type="button" class="ma-btn" data-a="download" title="Download">⤓</button><button type="button" class="ma-btn" data-a="toimg2img" title="Use as start image (img2img)">↺</button></div></figure>`).join("")}</div>` : ""}
      ${pending ? "" : `<div class="cf-acts">
        ${p.seed != null ? `<button type="button" class="ma-btn" data-a="seed" title="Copy seed">🌱 ${esc(String(p.seed))}</button>` : ""}
        <button type="button" class="ma-btn" data-a="reuse" title="Load these settings and prompt">⟲ Reuse settings</button>
        <button type="button" class="ma-btn" data-a="again" title="Run again with a new seed">↻ Again</button>
        <button type="button" class="ma-btn" data-a="delete" title="Delete">🗑</button></div>`}`;
    if (pending) paintLive(g);
    // Full images from ComfyUI (thumbnail from the database first, so it shows even when ComfyUI is off).
    imgs.forEach((im, i) => {
      const img = el.querySelector(`.cf-fig[data-i="${i}"] img`);
      imageUrl(im).then((u) => { if (img.isConnected || !el.isConnected) img.src = u; }).catch((err) => {
        const fig = img.closest(".cf-fig");
        fig.classList.add(err?.missing ? "missing" : "offline");
        if (err?.missing) { img.alt = "Missing on PC"; fig.title = "Missing on PC"; }
        else if (!img.getAttribute("src")) { img.alt = "Image not available (is ComfyUI running?)"; }
      });
    });
    galPaintTile(g);
  }
  function genOf(target) { const id = target.closest(".cf-card")?.dataset.id; return id ? C.gens.get(id) : null; }
  function wirePane(pane) {
    if (pane._cfWired) return;
    pane._cfWired = true;
    pane.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-a]");
      if (!b) return;
      const a = b.dataset.a, g = genOf(b);
      if (a === "settings") return L.openSettings();
      if (a === "probe") { C.info = null; paintEmpty(true); await probe(true); return paintEmpty(true); }
      if (a === "saveurl") return saveUrl(pane.querySelector(".cf-url").value);
      if (!g) return;
      const im = g.images?.[Number(b.closest(".cf-fig")?.dataset.i || 0)];
      if (a === "interrupt") cancelGen(g);
      else if (a === "seed") L.copyText(String(g.params.seed)).then((ok) => toast(ok ? "Seed copied" : "Couldn't copy", !ok));
      else if (a === "reuse") reuse(g);
      else if (a === "again") { const P = prefs(); if (g.params.mode === "simple") { const keep = { ...P.params }; reuse(g, true); P.params.seedMode = "random"; await submit(g.params.positive); P.params = keep; savePrefs(); } else await submit(g.params.positive); }
      else if (a === "delete") delGen(g);
      else if (a === "download" && im) { try { const u = await imageUrl(im); const x = document.createElement("a"); x.href = u; x.download = im.filename; document.body.appendChild(x); x.click(); x.remove(); } catch (err) { toast(err.message, true); } }
      else if (a === "toimg2img" && im) { try { const blob = await (await fetch(await imageUrl(im))).blob(); await setInit(blob, im.filename); } catch (err) { toast(err.message, true); } }
      else if (a === "view" && im) lightbox(g, Number(b.closest(".cf-fig").dataset.i));
    });
  }
  function reuse(g, quiet = false) {
    const p = g.params || {}, P = prefs();
    if (p.mode === "simple") {
      Object.assign(P.params, { negative: p.negative ?? P.params.negative, ckpt: p.ckpt || P.params.ckpt, sampler: p.sampler || P.params.sampler, scheduler: p.scheduler || P.params.scheduler, steps: p.steps || P.params.steps, cfg: p.cfg ?? P.params.cfg, width: p.width || P.params.width, height: p.height || P.params.height, batch: p.batch || 1, loras: p.loras || [], seed: p.seed, seedMode: "fixed", init: p.init || null, denoise: p.denoise ?? P.params.denoise });
      P.useAdvanced = false;
    } else if (P.advanced) { P.useAdvanced = true; P.advanced.seedMode = "fixed"; for (const [k, v] of Object.entries(p.seeds || {})) P.advanced.values = { ...(P.advanced.values || {}), [k]: v }; }
    if (!quiet) { const inp = $("#input"); inp.value = p.positive || ""; L.autosize(); inp.focus(); toast("Settings loaded (seed fixed). Press 🎨 to run."); }
    savePrefs(); if (C.panel) paintPanel();
  }
  async function delGen(g, opts = {}) {
    if (opts.confirm !== false && !confirm("Delete this generation from the chat? (The files stay in ComfyUI's output folder.)")) return false;
    if (PENDING.includes(g.status)) await cancelGen(g);
    const { error } = await sb.from("comfy_generations").delete().eq("id", g.id);
    if (error) { toast(error.message, true); return false; }
    g.el?.remove(); C.gens.delete(g.id); if (g.prompt_id) C.byPrompt.delete(g.prompt_id);
    if (g.prompt_id) cfetch("/history", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ delete: [g.prompt_id] }) }).catch(() => {});
    galOnDelete(g);
    if (opts.quiet !== true) toast("Deleted");
    return true;
  }
  function lightbox(g, i, opts = {}) { openLightbox(g, i, opts); }
    async function saveUrl(u) {
    try { const r = await L.rigApi("/api/comfyui/config", { method: "POST", body: JSON.stringify({ url: u }) }); C.info = r.health || null; toast("ComfyUI address saved"); }
    catch (e) { toast(e.message || String(e), true); }
    C.obj = null; await probe(true); paintEmpty(true); if (C.panel) paintPanel();
  }

  // ---------- strip above the composer ----------
  function paintStrip() {
    const el = $("#comfy-strip");
    if (!el) return;
    if (state.mode !== "comfy") { el.innerHTML = ""; return; }
    const P = prefs(), p = P.params;
    const nq = [...C.gens.values()].filter((g) => PENDING.includes(g.status)).length;
    const chip = (a, html, title, cls = "") => `<button type="button" class="cf-chip ${cls}" data-a="${a}" title="${esc(title)}">${html}</button>`;
    const parts = [];
    if (P.useAdvanced && P.advanced?.workflow) parts.push(chip("panel-advanced", `🧩 ${esc(P.advanced.name || "Workflow")}`, "Imported workflow (Advanced)", "wide"));
    else {
      parts.push(chip("panel-ckpt", `🖼 ${esc((p.ckpt || (C.obj ? "No checkpoint" : "Checkpoint…")).replace(/\.(safetensors|ckpt|pt)$/i, ""))}`, "Checkpoint", "wide"));
      parts.push(p.init ? chip("panel-img2img", `<img src="${esc(p.init.preview || "")}" alt=""/> img2img ${Number(p.denoise).toFixed(2)}`, "Image to image") : chip("panel-size", `⬚ ${p.width}×${p.height}`, "Size"));
      parts.push(chip("panel-steps", `${p.steps} steps · CFG ${p.cfg}`, "Steps and CFG"));
      parts.push(chip("panel-seed", p.seedMode === "fixed" ? `🌱 ${p.seed}` : "🎲 Random", "Seed"));
      if (p.batch > 1) parts.push(chip("panel-batch", `×${p.batch}`, "Batch"));
      if (p.loras.filter((l) => l.name).length) parts.push(chip("panel-lora", `LoRA ×${p.loras.filter((l) => l.name).length}`, "LoRAs"));
    }
    parts.push(chip("panel", "⚙ Settings", "All image settings"));
    if (P.helper) parts.push(chip("expand", "✨ Expand idea", "Turn a short idea into a detailed prompt with your LM Studio model"));
    parts.push(chip("queue", `Queue${nq ? ` <b>${nq}</b>` : ""}`, "ComfyUI's queue"));
    el.innerHTML = `<div class="cf-strip-in">${parts.join("")}</div>`;
  }
  $("#comfy-strip")?.addEventListener("click", (e) => {
    const b = e.target.closest("[data-a]"); if (!b) return;
    const a = b.dataset.a;
    if (a === "expand") return expandIdea(b);
    if (a === "queue") return openQueue(b);
    if (a.startsWith("panel")) openPanel(a.split("-")[1] || "");
  });

  // ---------- prompt helper (LM Studio) ----------
  const HELPER_SYS = "You write prompts for Stable Diffusion / SDXL / Flux image models. Rewrite the user's idea as ONE detailed image prompt: subject, setting, composition, lighting, style, camera or medium, quality tags. Comma-separated phrases, under 75 words. Reply with the prompt only: no quotes, no explanations.";
  async function expandIdea(btn) {
    const inp = $("#input"), idea = inp.value.trim();
    if (!idea) { toast("Type a short idea first, then press ✨"); inp.focus(); return; }
    if (!state.model) { toast("Pick an LM Studio model (top bar) for the prompt helper", true); L.openModelMenu(); return; }
    btn.disabled = true; const old = btn.innerHTML; btn.innerHTML = "✨ Writing…";
    try {
      const res = await L.rigFetch("/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: state.model, messages: [{ role: "system", content: HELPER_SYS }, { role: "user", content: idea }], temperature: 0.7, max_tokens: 600, stream: false }), timeout: 120000 });
      if (!res.ok) throw new Error(await L.readError(res));
      const j = await res.json();
      let out = L.stripThink(j.choices?.[0]?.message?.content || "").trim().replace(/^["'`]+|["'`]+$/g, "").replace(/^prompt:\s*/i, "");
      if (!out) throw new Error("The model returned nothing");
      inp.value = out; L.autosize(); inp.focus();
      showUndo(idea);
    } catch (e) { toast("Prompt helper: " + (e.message || e), true); }
    btn.disabled = false; btn.innerHTML = old;
  }
  function showUndo(prev) {
    const t = $("#toast");
    toast("Prompt expanded");
    const u = document.createElement("button"); u.type = "button"; u.className = "link toast-undo"; u.textContent = "Undo";
    u.addEventListener("click", () => { const inp = $("#input"); inp.value = prev; L.autosize(); t.classList.add("hidden"); });
    t.appendChild(document.createTextNode(" ")); t.appendChild(u);
  }

  // ---------- queue popover ----------
  async function openQueue(anchor) {
    closeQueue();
    const pop = document.createElement("div");
    pop.className = "ma-pop cf-queue" + (L.isPhoneUi() ? " sheet" : "");
    pop.innerHTML = `<div class="cf-q-head"><b>ComfyUI queue</b><span class="spacer"></span><button type="button" class="link" data-q="refresh">↻</button><button type="button" class="icon-btn" data-q="close" aria-label="Close">✕</button></div><div class="cf-q-list"><div class="spinner"></div></div>`;
    let scrim = null;
    if (L.isPhoneUi()) { scrim = document.createElement("div"); scrim.className = "ma-scrim"; scrim.addEventListener("click", closeQueue); document.body.appendChild(scrim); }
    document.body.appendChild(pop);
    if (!L.isPhoneUi()) { const r = anchor.getBoundingClientRect(); pop.style.left = Math.max(8, Math.min(r.left, innerWidth - 340)) + "px"; pop.style.bottom = (innerHeight - r.top + 8) + "px"; }
    C.queuePop = { pop, scrim };
    pop.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-q]"); if (!b) return;
      if (b.dataset.q === "close") return closeQueue();
      if (b.dataset.q === "refresh") return refreshQueue();
      const id = b.dataset.id;
      if (b.dataset.q === "cancel") { const g = C.byPrompt.get(id); if (g) await cancelGen(g); else await cfetch("/queue", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ delete: [id] }) }).catch(() => {}); refreshQueue(); }
      if (b.dataset.q === "interrupt") { await cfetch("/interrupt", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => {}); setTimeout(refreshQueue, 400); }
    });
    const q = await refreshQueue();
    if (!q && C.queuePop) pop.querySelector(".cf-q-list").innerHTML = `<p class="muted">Couldn't read the queue (is ComfyUI running?).</p>`;
  }
  function paintQueue(q) {
    const list = C.queuePop?.pop.querySelector(".cf-q-list");
    if (!list) return;
    const textOf = (prompt) => Object.values(prompt || {}).filter((n) => n.class_type === "CLIPTextEncode").map((n) => n.inputs?.text).find((t) => typeof t === "string" && t) || "(workflow)";
    const row = (x, running) => { const id = x[1], mine = C.byPrompt.get(id); return `<div class="cf-q-row"><span class="run-dot sm ${running ? "green pulse" : "grey"}"></span><span class="cf-q-text">${esc((mine?.params?.positive || textOf(x[2])).slice(0, 90))}</span>${mine ? `<span class="cf-q-mine">yours</span>` : x[3]?.client_id ? `<span class="muted small">other</span>` : ""}<button type="button" class="btn sm" data-q="${running ? "interrupt" : "cancel"}" data-id="${esc(id)}">${running ? "Interrupt" : "Cancel"}</button></div>`; };
    const run = q.queue_running || [], pend = (q.queue_pending || []).slice().sort((a, b) => a[0] - b[0]);
    list.innerHTML = run.length + pend.length ? run.map((x) => row(x, true)).join("") + pend.map((x) => row(x, false)).join("") : `<p class="muted">The queue is empty.</p>`;
  }
  function closeQueue() { if (!C.queuePop) return; C.queuePop.pop.remove(); C.queuePop.scrim?.remove(); C.queuePop = null; }
  document.addEventListener("pointerdown", (e) => { if (C.queuePop && !e.target.closest(".cf-queue, [data-a=queue], .ma-scrim")) closeQueue(); }, true);

  // ---------- settings panel ----------
  function openPanel(focus = "") {
    closePanel();
    const sheet = L.isPhoneUi();
    const pop = document.createElement("div");
    pop.className = "cf-panel" + (sheet ? " sheet" : "");
    pop.setAttribute("role", "dialog"); pop.setAttribute("aria-label", "Image settings");
    const scrim = document.createElement("div"); scrim.className = "ma-scrim cf-scrim"; scrim.addEventListener("click", closePanel);
    document.body.appendChild(scrim); document.body.appendChild(pop);
    C.panel = { pop, scrim, tab: focus === "advanced" || (prefs().useAdvanced && !focus) ? "advanced" : focus === "conn" ? "conn" : "simple", focus };
    pop.addEventListener("input", onPanelInput); pop.addEventListener("change", onPanelInput); pop.addEventListener("click", onPanelClick);
    pop.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); closePanel(); $("#input").focus(); } });
    loadObjectInfo();
    paintPanel();
    const f = { ckpt: ".cf-f-ckpt", size: ".cf-f-size", steps: ".cf-f-steps", seed: ".cf-f-seedmode", batch: ".cf-f-batch", lora: ".cf-add-lora", img2img: ".cf-f-denoise" }[focus];
    (f && pop.querySelector(f) || pop.querySelector("select, input, textarea, button"))?.focus();
  }
  function closePanel() { if (!C.panel) return; C.panel.pop.remove(); C.panel.scrim.remove(); C.panel = null; paintStrip(); }
  const opt = (list, cur) => { const l = list.includes(cur) || !cur ? list : [cur, ...list]; return l.map((v) => `<option value="${esc(v)}" ${v === cur ? "selected" : ""}>${esc(v)}</option>`).join(""); };
  function paintPanel() {
    const pn = C.panel; if (!pn) return;
    const P = prefs(), p = P.params, o = C.obj || { checkpoints: [], samplers: [], schedulers: [], loras: [], hasLora: false };
    const tab = pn.tab;
    const preset = K().SIZE_PRESETS.find((s) => s.w === Number(p.width) && s.h === Number(p.height));
    let body = "";
    if (tab === "simple") body = `
      <label class="cf-l">Negative prompt<textarea class="cf-f-neg" rows="2" data-k="negative">${esc(p.negative || "")}</textarea></label>
      <label class="cf-l">Checkpoint <span class="cf-inline"><select class="cf-f-ckpt" data-k="ckpt">${o.checkpoints.length || p.ckpt ? opt(o.checkpoints, p.ckpt) : `<option value="">${C.obj ? "No checkpoints found" : "Loading…"}</option>`}</select><button type="button" class="btn sm" data-p="reloadinfo" title="Reload models from ComfyUI">↻</button></span></label>
      <div class="cf-grid">
        <label class="cf-l">Size<select class="cf-f-size" data-k="size">${K().SIZE_PRESETS.map((s) => `<option value="${s.w}x${s.h}" ${preset === s ? "selected" : ""}>${esc(s.label)}</option>`).join("")}<option value="custom" ${preset ? "" : "selected"}>Custom</option></select></label>
        <label class="cf-l">Width<input type="number" min="64" max="4096" step="8" data-k="width" value="${esc(p.width)}"/></label>
        <label class="cf-l">Height<input type="number" min="64" max="4096" step="8" data-k="height" value="${esc(p.height)}"/></label>
        <label class="cf-l">Steps<input class="cf-f-steps" type="number" min="1" max="150" data-k="steps" value="${esc(p.steps)}"/></label>
        <label class="cf-l">CFG<input type="number" min="0" max="30" step="0.5" data-k="cfg" value="${esc(p.cfg)}"/></label>
        <label class="cf-l">Batch<input class="cf-f-batch" type="number" min="1" max="8" data-k="batch" value="${esc(p.batch)}"/></label>
        <label class="cf-l">Sampler<select data-k="sampler">${opt(o.samplers, p.sampler)}</select></label>
        <label class="cf-l">Scheduler<select data-k="scheduler">${opt(o.schedulers, p.scheduler)}</select></label>
        <label class="cf-l">Seed<span class="cf-inline"><select class="cf-f-seedmode" data-k="seedMode"><option value="random" ${p.seedMode !== "fixed" ? "selected" : ""}>Random</option><option value="fixed" ${p.seedMode === "fixed" ? "selected" : ""}>Fixed</option></select><input type="number" min="0" data-k="seed" value="${p.seed >= 0 ? esc(p.seed) : ""}" placeholder="random" ${p.seedMode === "fixed" ? "" : "disabled"}/><button type="button" class="btn sm" data-p="dice" title="New random seed">🎲</button></span></label>
      </div>
      ${o.hasLora || p.loras.length ? `<div class="cf-sec"><div class="cf-sec-h">LoRAs</div>${p.loras.map((l, i) => `<div class="cf-lora" data-i="${i}"><select data-lk="name"><option value="">Pick a LoRA…</option>${opt(o.loras, l.name)}</select><input type="number" step="0.05" min="-4" max="4" data-lk="strength" value="${esc(l.strength ?? 1)}" aria-label="Strength"/><button type="button" class="icon-btn" data-p="dellora" aria-label="Remove LoRA">✕</button></div>`).join("")}<button type="button" class="btn sm cf-add-lora" data-p="addlora" ${o.loras.length ? "" : "disabled"}>＋ Add LoRA</button>${o.loras.length ? "" : `<span class="muted small"> No LoRAs in ComfyUI/models/loras</span>`}</div>` : ""}
      <div class="cf-sec"><div class="cf-sec-h">Image to image</div>
        ${p.init ? `<div class="cf-init-row"><img src="${esc(p.init.preview || "")}" alt="Start image"/><div><div class="small">${esc(p.init.name)}${p.init.w ? ` · ${p.init.w}×${p.init.h}` : ""}</div><label class="cf-l">Denoise <b class="cf-dn">${Number(p.denoise).toFixed(2)}</b><input class="cf-f-denoise" type="range" min="0.05" max="1" step="0.01" data-k="denoise" value="${esc(p.denoise)}"/></label><span class="muted small">Low keeps the picture, high changes more.</span></div><button type="button" class="icon-btn" data-p="clearinit" aria-label="Stop using the start image">✕</button></div>`
          : `<label class="btn sm cf-upload">Upload a start image…<input type="file" accept="image/*" data-p="initfile" hidden/></label><span class="muted small"> or press ↺ on any result</span>`}
      </div>`;
    else if (tab === "advanced") {
      const adv = P.advanced;
      const fields = adv?.workflow ? (adv.fields || K().detectFields(adv.workflow)) : [];
      const pos = fields.find((f) => f.role === "positive") || fields.find((f) => f.kind === "text");
      const vals = adv?.values || {};
      const fieldHtml = (f) => {
        const v = vals[f.key] ?? f.value;
        if (pos && f.key === pos.key) return `<div class="cf-l">${esc(f.label)} <span class="muted small">— uses the message box</span></div>`;
        if (f.kind === "seed") return `<label class="cf-l">${esc(f.label)}<input type="number" data-fk="${esc(f.key)}" value="${esc(v)}" ${adv.seedMode === "fixed" ? "" : "disabled"}/></label>`;
        if (f.kind === "text") return `<label class="cf-l">${esc(f.label)}<textarea rows="2" data-fk="${esc(f.key)}">${esc(v)}</textarea></label>`;
        if (f.kind === "sampler" && C.obj) return `<label class="cf-l">${esc(f.label)}<select data-fk="${esc(f.key)}">${opt(o.samplers, v)}</select></label>`;
        if (f.kind === "scheduler" && C.obj) return `<label class="cf-l">${esc(f.label)}<select data-fk="${esc(f.key)}">${opt(o.schedulers, v)}</select></label>`;
        if (f.kind === "ckpt" && C.obj) return `<label class="cf-l">${esc(f.label)}<select data-fk="${esc(f.key)}">${opt(o.checkpoints, v)}</select></label>`;
        if (f.kind === "lora" && C.obj) return `<label class="cf-l">${esc(f.label)}<select data-fk="${esc(f.key)}">${opt(o.loras, v)}</select></label>`;
        if (f.kind === "image") return `<label class="cf-l">${esc(f.label)}<span class="cf-inline"><input type="text" data-fk="${esc(f.key)}" value="${esc(v)}"/><label class="btn sm">Upload…<input type="file" accept="image/*" data-fup="${esc(f.key)}" hidden/></label></span></label>`;
        return `<label class="cf-l">${esc(f.label)}<input type="number" step="any" data-fk="${esc(f.key)}" value="${esc(v)}"/></label>`;
      };
      const saved = C.workflows || [];
      body = `
        <p class="muted small">Run any ComfyUI workflow: in ComfyUI use <b>Workflow → Export (API)</b>, then import the .json here. Its prompt, seed, steps and other inputs show up below.</p>
        <div class="row-btns"><label class="btn sm">Import workflow JSON…<input type="file" accept=".json,application/json" data-p="wffile" hidden/></label><button type="button" class="btn sm" data-p="wfpaste">Paste JSON…</button>${saved.length ? `<select class="cf-wf-saved" aria-label="Saved workflows"><option value="">Saved workflows…</option>${saved.map((w) => `<option value="${esc(w.id)}">${esc(w.name)}</option>`).join("")}</select>` : ""}</div>
        ${adv?.workflow ? `<div class="cf-sec"><div class="cf-sec-h">${esc(adv.name || "Imported workflow")} <span class="muted small">${Object.keys(adv.workflow).length} nodes</span></div>
          <label class="row-check"><input type="checkbox" data-p="useadv" ${P.useAdvanced ? "checked" : ""}/> Use this workflow for new images</label>
          <label class="cf-l">Seed<select data-p="advseed"><option value="random" ${adv.seedMode !== "fixed" ? "selected" : ""}>Random each run</option><option value="fixed" ${adv.seedMode === "fixed" ? "selected" : ""}>Fixed</option></select></label>
          ${fields.length ? fields.map(fieldHtml).join("") : `<p class="muted">No editable inputs found; it runs as is.</p>`}
          ${pos ? "" : `<p class="msg error small">No prompt input found: the message box text won't be used.</p>`}
          <div class="row-btns"><input type="text" class="cf-wf-name" placeholder="Name" value="${esc(adv.name || "")}"/><button type="button" class="btn sm" data-p="wfsave">Save to my workflows</button>${adv.savedId ? `<button type="button" class="btn sm" data-p="wfdel">Delete saved</button>` : ""}<button type="button" class="btn sm" data-p="wfclear">Remove</button></div></div>` : ""}`;
    } else {
      body = `<label class="cf-l">ComfyUI address (as seen from your PC)<span class="cf-inline"><input type="url" class="cf-url" value="${esc(C.info?.url || "http://127.0.0.1:8188")}"/><button type="button" class="btn sm" data-p="saveurl">Save</button></span></label>
        <p class="small">${C.info?.ok ? `✓ Connected · ComfyUI ${esc(C.info.version || "")}${C.info.devices?.[0]?.name ? " · " + esc(String(C.info.devices[0].name).replace(/^cuda:\d+\s*/, "").replace(/\s*:.*$/, "")) : ""}` : `✗ ${esc(C.info?.error || C.infoErr || "Not detected")}`}</p>
        <p class="muted small">Start ComfyUI with <code>${START_CMD}</code>. The helper reaches it on your PC and proxies it to this site, signed in with your helper token.</p>
        <label class="row-check"><input type="checkbox" data-p="helpertoggle" ${P.helper ? "checked" : ""}/> Show ✨ Expand idea (uses your LM Studio model)</label>`;
    }
    pn.pop.innerHTML = `<div class="cf-panel-head"><div class="as-tabs cf-tabs" role="tablist">${[["simple", "Simple"], ["advanced", "Advanced"], ["conn", "Connection"]].map(([k, n]) => `<button type="button" class="as-tab ${tab === k ? "active" : ""}" role="tab" aria-selected="${tab === k}" data-p="tab" data-t="${k}">${n}</button>`).join("")}</div><button type="button" class="icon-btn" data-p="close" aria-label="Close">✕</button></div>
      <div class="cf-panel-body">${body}</div>
      <div class="cf-panel-foot"><span class="muted small">${P.useAdvanced && P.advanced?.workflow ? "Using: " + esc(P.advanced.name || "imported workflow") : "Using: simple mode"}</span><button type="button" class="btn primary sm" data-p="close">Done</button></div>`;
    if (!sheet()) placePanel();
    function sheet() { return pn.pop.classList.contains("sheet"); }
  }
  function placePanel() {
    const pn = C.panel; if (!pn) return;
    const r = $("#comfy-strip").getBoundingClientRect();
    pn.pop.style.left = Math.max(8, Math.min(r.left, innerWidth - pn.pop.offsetWidth - 8)) + "px";
    pn.pop.style.bottom = Math.max(8, innerHeight - r.top + 8) + "px";
  }
  async function onPanelInput(e) {
    const t = e.target, P = prefs(), p = P.params;
    if (t.dataset.k) {
      const k = t.dataset.k;
      if (k === "size") { if (t.value !== "custom") { const [w, h] = t.value.split("x").map(Number); p.width = w; p.height = h; if (e.type === "change") paintPanel(); } }
      else if (["width", "height", "steps", "batch", "seed"].includes(k)) { const v = parseInt(t.value, 10); if (Number.isFinite(v)) p[k] = k === "batch" ? Math.max(1, Math.min(8, v)) : v; if (k === "width" || k === "height") { const s = C.panel.pop.querySelector(".cf-f-size"); if (s) s.value = K().SIZE_PRESETS.some((x) => x.w === p.width && x.h === p.height) ? `${p.width}x${p.height}` : "custom"; } }
      else if (k === "cfg" || k === "denoise") { const v = parseFloat(t.value); if (Number.isFinite(v)) p[k] = v; const dn = C.panel.pop.querySelector(".cf-dn"); if (dn && k === "denoise") dn.textContent = v.toFixed(2); }
      else if (k === "seedMode") { p.seedMode = t.value; if (p.seedMode === "fixed" && !(p.seed >= 0)) p.seed = K().randomSeed(); paintPanel(); }
      else p[k] = t.value;
      return savePrefs();
    }
    if (t.dataset.lk) { const i = Number(t.closest(".cf-lora").dataset.i); p.loras[i] = { ...p.loras[i], [t.dataset.lk]: t.dataset.lk === "strength" ? parseFloat(t.value) || 0 : t.value }; return savePrefs(); }
    if (t.dataset.fk) { const adv = P.advanced; adv.values = { ...(adv.values || {}), [t.dataset.fk]: t.value }; return savePrefs(); }
    if (e.type !== "change") return;
    if (t.dataset.p === "initfile" && t.files?.[0]) { await setInit(t.files[0], t.files[0].name); }
    else if (t.dataset.fup && t.files?.[0]) { try { const up = await uploadImage(t.files[0], t.files[0].name); P.advanced.values = { ...(P.advanced.values || {}), [t.dataset.fup]: up.subfolder ? `${up.subfolder}/${up.name}` : up.name }; savePrefs(); paintPanel(); } catch (err) { toast(err.message, true); } }
    else if (t.dataset.p === "wffile" && t.files?.[0]) { importWorkflow(await t.files[0].text(), t.files[0].name.replace(/\.json$/i, "")); }
    else if (t.dataset.p === "useadv") { P.useAdvanced = t.checked; savePrefs(); paintPanel(); }
    else if (t.dataset.p === "advseed") { P.advanced.seedMode = t.value; savePrefs(); paintPanel(); }
    else if (t.dataset.p === "helpertoggle") { P.helper = t.checked; savePrefs(); }
    else if (t.classList.contains("cf-wf-saved") && t.value) { const w = (C.workflows || []).find((x) => x.id === t.value); if (w) { P.advanced = { name: w.name, workflow: w.workflow, fields: K().detectFields(w.workflow), values: {}, seedMode: "random", savedId: w.id }; P.useAdvanced = true; savePrefs(); paintPanel(); toast(`Workflow “${w.name}” loaded`); } }
  }
  function importWorkflow(text, name) {
    let wf;
    try { wf = JSON.parse(text); } catch { return toast("That file isn't valid JSON", true); }
    if (wf && wf.prompt && K().isApiWorkflow(wf.prompt)) wf = wf.prompt;
    try {
      const fields = K().detectFields(wf);
      const P = prefs();
      P.advanced = { name: name || "Imported workflow", workflow: wf, fields, values: {}, seedMode: "random" };
      P.useAdvanced = true;
      savePrefs(); paintPanel();
      toast(`Workflow imported: ${fields.length} editable input${fields.length === 1 ? "" : "s"}`);
    } catch (e) { toast(e.message, true); }
  }
  async function loadWorkflows() {
    const { data, error } = await sb.from("comfy_workflows").select("id,name,workflow,updated_at").order("updated_at", { ascending: false });
    if (!error) { C.workflows = data || []; if (C.panel?.tab === "advanced") paintPanel(); }
  }
  async function onPanelClick(e) {
    const b = e.target.closest("[data-p]"); if (!b || b.tagName === "INPUT" || b.tagName === "SELECT") return;
    const P = prefs(), p = P.params, a = b.dataset.p;
    if (a === "close") { closePanel(); return; }
    if (a === "tab") { C.panel.tab = b.dataset.t; if (b.dataset.t === "advanced" && !C.workflows) loadWorkflows(); paintPanel(); return; }
    if (a === "dice") { p.seed = K().randomSeed(); p.seedMode = "fixed"; savePrefs(); paintPanel(); }
    else if (a === "addlora") { p.loras.push({ name: C.obj?.loras?.[0] || "", strength: 1 }); savePrefs(); paintPanel(); }
    else if (a === "dellora") { p.loras.splice(Number(b.closest(".cf-lora").dataset.i), 1); savePrefs(); paintPanel(); }
    else if (a === "clearinit") { p.init = null; savePrefs(); paintPanel(); }
    else if (a === "reloadinfo") { await loadObjectInfo(true); toast("Models reloaded from ComfyUI"); }
    else if (a === "saveurl") saveUrl(C.panel.pop.querySelector(".cf-url").value);
    else if (a === "wfpaste") { const t = prompt("Paste the workflow JSON (ComfyUI → Workflow → Export (API)):"); if (t) importWorkflow(t, "Pasted workflow"); }
    else if (a === "wfclear") { P.advanced = null; P.useAdvanced = false; savePrefs(); paintPanel(); }
    else if (a === "wfsave") {
      const name = C.panel.pop.querySelector(".cf-wf-name").value.trim() || P.advanced.name || "Workflow";
      const row = { name, workflow: P.advanced.workflow, fields: P.advanced.fields || [], updated_at: new Date().toISOString() };
      const q = P.advanced.savedId ? sb.from("comfy_workflows").update(row).eq("id", P.advanced.savedId).select().single() : sb.from("comfy_workflows").insert(row).select().single();
      const { data, error } = await q;
      if (error) return toast(error.message, true);
      P.advanced.name = name; P.advanced.savedId = data.id; savePrefs(); await loadWorkflows(); paintPanel(); toast("Workflow saved");
    } else if (a === "wfdel") { if (!confirm("Delete this saved workflow?")) return; await sb.from("comfy_workflows").delete().eq("id", P.advanced.savedId); delete P.advanced.savedId; savePrefs(); await loadWorkflows(); paintPanel(); }
  }

  // ---------- sidebar gallery ----------
  const PAGE = 48;
  const G = {
    tab: "chats", rows: [], done: false, loading: false, offset: 0, req: 0,
    q: "", scope: "all", ckpt: "", favOnly: false, sort: "newest",
    selectOn: false, selected: new Set(), missing: new Set(),
    ckpts: [], wired: false, observer: null,
  };
  function galKey(g, i) { return g.id + "#" + i; }
  function galDay(iso) {
    const dt = new Date(iso), now = new Date();
    const days = Math.floor((new Date(now.toDateString()) - new Date(dt.toDateString())) / 86400000);
    if (days <= 0) return "Today";
    if (days === 1) return "Yesterday";
    const opts = { weekday: "short", month: "short", day: "numeric" };
    if (dt.getFullYear() !== now.getFullYear()) opts.year = "numeric";
    return dt.toLocaleDateString(undefined, opts);
  }
  function galCkptName(c) { return String(c || "").replace(/\.(safetensors|ckpt|pt)$/i, ""); }
  function galOffline() { return !base() || !!C.infoKind || (C.info && !C.info.ok); }
  function galUpdateNote() {
    const note = $("#gallery-note");
    if (!note) return;
    if (G.tab !== "gallery") { note.classList.add("hidden"); note.textContent = ""; return; }
    if (galOffline()) {
      note.classList.remove("hidden");
      note.textContent = C.infoKind || !base()
        ? "Can't reach the helper. Thumbnails stay here; full-size images need the PC."
        : "ComfyUI isn't reachable. Showing saved thumbnails. Full-size images need the PC.";
    } else { note.classList.add("hidden"); note.textContent = ""; }
  }
  function setSideTab(tab, persist = true) {
    G.tab = tab === "gallery" ? "gallery" : "chats";
    if (persist) { prefs().galleryTab = G.tab; savePrefs(); }
    const on = state.mode === "comfy" && G.tab === "gallery";
    document.body.classList.toggle("gallery-on", on);
    document.body.classList.toggle("gal-selecting", on && G.selectOn);
    const tabs = $("#side-tabs");
    if (tabs) {
      tabs.classList.toggle("hidden", state.mode !== "comfy");
      tabs.querySelectorAll("[data-tab]").forEach((b) => b.setAttribute("aria-selected", b.dataset.tab === G.tab ? "true" : "false"));
    }
    $("#gallery-tools")?.classList.toggle("hidden", !on);
    $("#gallery-list")?.classList.toggle("hidden", !on);
    if (on) { galReset(); galLoad(true); } else galUpdateNote();
  }
  function galActivate() {
    galWire();
    setSideTab(prefs().galleryTab || "chats", false);
  }
  function galDeactivate() {
    document.body.classList.remove("gallery-on", "gal-selecting");
    $("#side-tabs")?.classList.add("hidden");
    $("#gallery-tools")?.classList.add("hidden");
    $("#gallery-list")?.classList.add("hidden");
  }
  function galOnSidebar() {
    if (state.mode === "comfy") {
      $("#side-tabs")?.classList.remove("hidden");
      if (G.tab === "gallery") {
        document.body.classList.add("gallery-on");
        $("#gallery-tools")?.classList.remove("hidden");
        $("#gallery-list")?.classList.remove("hidden");
        galPaintCkpts();
      }
    } else galDeactivate();
  }
  function galWire() {
    if (G.wired) return;
    G.wired = true;
    $("#side-tabs")?.addEventListener("click", (e) => {
      const b = e.target.closest("[data-tab]"); if (!b) return;
      setSideTab(b.dataset.tab);
    });
    let qT = null;
    $("#gallery-search")?.addEventListener("input", (e) => { G.q = e.target.value; clearTimeout(qT); qT = setTimeout(() => galLoad(true), 200); });
    $("#gallery-scope")?.addEventListener("change", (e) => { G.scope = e.target.value; galLoad(true); });
    $("#gallery-ckpt")?.addEventListener("change", (e) => { G.ckpt = e.target.value; galLoad(true); });
    $("#gallery-sort")?.addEventListener("change", (e) => { G.sort = e.target.value; galLoad(true); });
    $("#gallery-fav")?.addEventListener("click", () => {
      G.favOnly = !G.favOnly;
      $("#gallery-fav").setAttribute("aria-pressed", G.favOnly ? "true" : "false");
      galLoad(true);
    });
    $("#gallery-select")?.addEventListener("click", () => galSetSelect(!G.selectOn));
    $("#gallery-bulk")?.addEventListener("click", (e) => {
      const a = e.target.closest("[data-g]")?.dataset.g;
      if (a === "download") galBulkDownload();
      else if (a === "delete") galBulkDelete();
      else if (a === "cancel") galSetSelect(false);
    });
    $("#gallery-list")?.addEventListener("scroll", () => {
      const el = $("#gallery-list");
      if (!el || G.tab !== "gallery") return;
      if (el.scrollTop + el.clientHeight > el.scrollHeight - 240) galLoad(false);
    });
    $("#gallery-list")?.addEventListener("click", onGalClick);
    document.addEventListener("visibilitychange", () => { if (!document.hidden && G.tab === "gallery" && state.mode === "comfy") galLoad(true); });
  }
  function galSetSelect(on) {
    G.selectOn = !!on;
    if (!on) G.selected.clear();
    $("#gallery-select")?.setAttribute("aria-pressed", on ? "true" : "false");
    $("#gallery-bulk")?.classList.toggle("hidden", !on);
    document.body.classList.toggle("gal-selecting", G.tab === "gallery" && on);
    galPaintSelected();
  }
  function galPaintSelected() {
    const n = G.selected.size;
    const lab = $("#gallery-bulk-n"); if (lab) lab.textContent = n + " selected";
    $("#gallery-list")?.querySelectorAll(".gal-tile").forEach((t) => t.classList.toggle("sel", G.selected.has(t.dataset.k)));
  }
  function galReset() {
    G.offset = 0; G.done = false; G.rows = []; G.req++;
    const list = $("#gallery-list");
    if (list) list.innerHTML = `<div class="gal-empty"><div class="spinner"></div></div>`;
  }
  function galMatch(g) {
    if (G.favOnly && !g.favorited) return false;
    if (G.scope === "current") {
      if (!state.currentId) return false;
      if (g.conversation_id !== state.currentId) return false;
    }
    if (G.ckpt && (g.params?.ckpt || "") !== G.ckpt) return false;
    const q = G.q.trim().toLowerCase();
    if (q && !(g.params?.positive || "").toLowerCase().includes(q)) return false;
    return true;
  }
  function galSorted(rows) {
    const dir = G.sort === "oldest" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const da = new Date(a.created_at).getTime(), db = new Date(b.created_at).getTime();
      return da === db ? (a.id < b.id ? -dir : dir) : (da - db) * dir;
    });
  }
  async function galLoad(reset) {
    if (G.tab !== "gallery") return;
    if (reset) galReset();
    if (G.loading || (!reset && G.done)) return;
    const req = G.req;
    G.loading = true;
    let q = sb.from("comfy_generations")
      .select("id,conversation_id,status,params,images,thumb,error,favorited,created_at,updated_at,prompt_id")
      .order("created_at", { ascending: G.sort === "oldest" })
      .range(G.offset, G.offset + PAGE - 1);
    if (G.favOnly) q = q.eq("favorited", true);
    if (G.scope === "current") {
      if (!state.currentId) { G.loading = false; G.done = true; galRender(); return; }
      q = q.eq("conversation_id", state.currentId);
    }
    if (G.q.trim()) q = q.filter("params->>positive", "ilike", "%" + G.q.trim().replace(/%/g, "\\%") + "%");
    if (G.ckpt) q = q.filter("params->>ckpt", "eq", G.ckpt);
    const { data, error } = await q;
    if (req !== G.req) { G.loading = false; return; }
    if (error) { G.loading = false; const list = $("#gallery-list"); if (list) list.innerHTML = `<div class="gal-empty">${esc(error.message)}</div>`; toast(error.message, true); return; }
    const rows = data || [];
    G.offset += rows.length;
    if (rows.length < PAGE) G.done = true;
    const seen = new Set(G.rows.map((r) => r.id));
    for (const row of rows) {
      const g = addGen(row);
      if (!seen.has(g.id)) { G.rows.push(g); seen.add(g.id); }
    }
    for (const g of C.gens.values()) {
      if (seen.has(g.id) || !galMatch(g)) continue;
      if (PENDING.includes(g.status) || (reset && G.offset <= PAGE)) { G.rows.push(g); seen.add(g.id); }
    }
    G.rows = galSorted(G.rows.filter((g, i, a) => a.findIndex((x) => x.id === g.id) === i));
    G.loading = false;
    galCollectCkpts();
    galRender();
  }
  async function galCollectCkpts() {
    try {
      const { data } = await sb.from("comfy_generations").select("params->ckpt").limit(500);
      const set = new Set(G.ckpts);
      for (const r of data || []) {
        const c = r?.ckpt || r?.params?.ckpt;
        if (c) set.add(c);
      }
      for (const g of C.gens.values()) if (g.params?.ckpt) set.add(g.params.ckpt);
      G.ckpts = [...set].sort((a, b) => galCkptName(a).localeCompare(galCkptName(b)));
      galPaintCkpts();
    } catch {}
  }
  function galPaintCkpts() {
    const sel = $("#gallery-ckpt"); if (!sel) return;
    const cur = G.ckpt;
    const opts = [`<option value="">All checkpoints</option>`].concat(G.ckpts.map((c) => `<option value="${esc(c)}"${c === cur ? " selected" : ""}>${esc(galCkptName(c))}</option>`));
    if (cur && !G.ckpts.includes(cur)) opts.push(`<option value="${esc(cur)}" selected>${esc(galCkptName(cur))}</option>`);
    sel.innerHTML = opts.join("");
  }
  function galItems(rows) {
    const out = [];
    for (const g of galSorted(rows.filter(galMatch))) {
      if (PENDING.includes(g.status) || g.status === "error" || g.status === "interrupted") {
        if (!(g.images || []).length) out.push({ g, i: 0, pending: PENDING.includes(g.status) });
      }
      (g.images || []).forEach((im, i) => out.push({ g, i, im }));
    }
    return out;
  }
  function galRender() {
    const list = $("#gallery-list"); if (!list) return;
    galUpdateNote();
    const items = galItems(G.rows);
    if (!items.length && !G.loading) {
      let msg = "No images yet. Describe an image and press 🎨.";
      if (G.q || G.ckpt || G.favOnly) msg = "No matches.";
      else if (G.scope === "current" && !state.currentId) msg = "Open an image session to filter to it, or switch to All chats.";
      else if (G.scope === "current") msg = "No images in this chat yet.";
      list.innerHTML = `<div class="gal-empty">${msg}</div>`;
      return;
    }
    const parts = [];
    let last = "", n = 0;
    for (const it of items) {
      const day = galDay(it.g.created_at);
      if (day !== last) {
        if (n) parts.push("</div>");
        parts.push(`<div class="gal-day">${esc(day)}</div><div class="gal-grid">`);
        last = day; n++;
      }
      parts.push(galTileHtml(it));
    }
    if (n) parts.push("</div>");
    if (G.loading) parts.push(`<div class="gal-more"><div class="spinner sm"></div></div>`);
    else if (!G.done) parts.push(`<div class="gal-more muted">Scroll for more</div>`);
    list.innerHTML = parts.join("");
    list.querySelectorAll(".gal-tile img[data-fill]").forEach((img) => galObserve(img));
    galPaintSelected();
    galWatch();
  }
  function galTileHtml(it) {
    const { g, i, im, pending } = it;
    const k = galKey(g, i);
    const p = g.params || {};
    const alt = esc((p.positive || "Generated image").slice(0, 80));
    const cls = ["gal-tile"];
    if (pending) cls.push("pending");
    if (im && G.missing.has(K().viewQuery(im))) cls.push("missing");
    if (G.selected.has(k)) cls.push("sel");
    const live = pending ? (liveText(g) || "Queued") : "";
    const pct = pending && g.live?.kind === "sampling" && g.live.pct != null ? g.live.pct : (pending && g.status === "running" ? 4 : 0);
    const src = pending && g.live?.preview ? g.live.preview : (i === 0 && g.thumb ? g.thumb : "");
    const n = (g.images || []).length;
    return `<button type="button" class="${cls.join(" ")}" data-k="${esc(k)}" data-id="${esc(g.id)}" data-i="${i}" title="${alt}" aria-label="${alt}">
      ${src ? `<img alt="${alt}" src="${esc(src)}" ${src.startsWith("data:") || src.startsWith("blob:") ? "" : `data-fill="1"`} loading="lazy"/>` : (im ? `<img alt="${alt}" data-fill="1" loading="lazy"/>` : "")}
      ${pending ? `<div class="gal-pending">${g.live?.preview ? "" : `<span class="spinner sm"></span>`}<span class="gal-pl">${esc(live)}</span></div><div class="gal-prog"><i style="width:${pct}%"></i></div>` : ""}
      ${!pending && im && G.missing.has(K().viewQuery(im)) ? `<div class="gal-miss">Missing on PC</div>` : ""}
      ${g.favorited ? `<span class="gal-star" title="Favorite">★</span>` : ""}
      ${n > 1 && !pending ? `<span class="gal-badge">×${n}</span>` : ""}
      <span class="gal-check" aria-hidden="true">✓</span>
    </button>`;
  }
  function galWatch() {
    if (G.observer) return;
    G.observer = new IntersectionObserver((ents) => {
      for (const e of ents) if (e.isIntersecting) { G.observer.unobserve(e.target); galFillImg(e.target); }
    }, { root: $("#gallery-list"), rootMargin: "80px" });
  }
  function galObserve(img) {
    galWatch();
    if (img.getAttribute("src") && !img.dataset.fill) return;
    G.observer.observe(img);
  }
  async function galFillImg(img) {
    const tile = img.closest(".gal-tile"); if (!tile) return;
    const g = C.gens.get(tile.dataset.id) || G.rows.find((x) => x.id === tile.dataset.id);
    const i = Number(tile.dataset.i) || 0;
    const im = g?.images?.[i];
    if (!g || !im) return;
    if (i === 0 && g.thumb && !img.getAttribute("src")) img.src = g.thumb;
    const key = K().viewQuery(im);
    if (G.missing.has(key)) { tile.classList.add("missing"); if (!tile.querySelector(".gal-miss")) galMarkMissing(tile); return; }
    if (galOffline()) {
      if (!img.getAttribute("src") && g.thumb && i === 0) img.src = g.thumb;
      else if (!img.getAttribute("src")) galMarkMissing(tile, "offline");
      return;
    }
    try {
      const r = await cfetch("/view?" + key + "&preview=" + encodeURIComponent("jpeg;70"), { timeout: 20000 });
      if (r.status === 404) { G.missing.add(key); galMarkMissing(tile); return; }
      if (!r.ok) throw new Error("view " + r.status);
      const u = URL.createObjectURL(await r.blob());
      if (img.isConnected) img.src = u;
    } catch (err) {
      try { const u = await imageUrl(im); if (img.isConnected) img.src = u; }
      catch (e) { galMarkMissing(tile, e.missing ? "missing" : "offline"); }
    }
  }
  function galMarkMissing(tile, kind = "missing") {
    tile.classList.add(kind === "missing" ? "missing" : "offline");
    if (!tile.querySelector(".gal-miss")) {
      const d = document.createElement("div");
      d.className = "gal-miss";
      d.textContent = kind === "missing" ? "Missing on PC" : "Needs the PC";
      tile.appendChild(d);
    }
  }
  function galNotify(g) {
    if (!g) return;
    if (!G.rows.some((x) => x.id === g.id)) G.rows.unshift(g);
    if (g.params?.ckpt && !G.ckpts.includes(g.params.ckpt)) { G.ckpts.push(g.params.ckpt); galPaintCkpts(); }
    if (G.tab === "gallery") galRender();
  }
  function galPaintTile(g) {
    if (!g || G.tab !== "gallery") return;
    const tiles = $("#gallery-list")?.querySelectorAll(`.gal-tile[data-id="${g.id}"]`);
    if (!tiles?.length) { if (galMatch(g)) galNotify(g); return; }
    if (!PENDING.includes(g.status) || (g.images || []).length) return galNotify(g);
    tiles.forEach((tile) => {
      const lab = tile.querySelector(".gal-pl"); if (lab) lab.textContent = liveText(g) || "Queued";
      const bar = tile.querySelector(".gal-prog i"); if (bar) bar.style.width = (g.live?.kind === "sampling" && g.live.pct != null ? g.live.pct : g.status === "running" ? 4 : 0) + "%";
      if (g.live?.preview) {
        let img = tile.querySelector("img");
        if (!img) { img = document.createElement("img"); img.alt = ""; tile.prepend(img); }
        img.src = g.live.preview;
      }
    });
  }
  function galOnDelete(g) {
    G.rows = G.rows.filter((x) => x.id !== g.id);
    for (const k of [...G.selected]) if (k.startsWith(g.id + "#")) G.selected.delete(k);
    if (G.lb?.g?.id === g.id) closeLightbox();
    if (G.tab === "gallery") galRender();
  }
  function onGalClick(e) {
    const tile = e.target.closest(".gal-tile"); if (!tile) return;
    const g = C.gens.get(tile.dataset.id) || G.rows.find((x) => x.id === tile.dataset.id);
    if (!g) return;
    const i = Number(tile.dataset.i) || 0;
    const k = tile.dataset.k;
    if (G.selectOn) {
      if (G.selected.has(k)) G.selected.delete(k); else G.selected.add(k);
      galPaintSelected();
      return;
    }
    openLightbox(g, i, { list: galItems(G.rows).filter((x) => !x.pending || x.g.id === g.id) });
  }
  async function toggleFav(g, on) {
    const v = on == null ? !g.favorited : !!on;
    const prev = !!g.favorited;
    g.favorited = v;
    const { error } = await sb.from("comfy_generations").update({ favorited: v, updated_at: new Date().toISOString() }).eq("id", g.id);
    if (error) { g.favorited = prev; toast(error.message, true); return false; }
    if (G.tab === "gallery") { if (G.favOnly && !v) galRender(); else galPaintTile(g); }
    return true;
  }
  async function galGoTo(g) {
    closeLightbox();
    setSideTab("chats");
    if (state.currentId === g.conversation_id && C.pane?.isConnected) {
      const el = C.pane.querySelector(`.cf-card[data-id="${g.id}"]`);
      el?.scrollIntoView({ block: "center" }); el?.classList.add("cf-flash");
      L.closeSidebar?.();
      return;
    }
    await L.openConversation(g.conversation_id);
    const el = C.pane?.querySelector(`.cf-card[data-id="${g.id}"]`);
    el?.scrollIntoView({ block: "center" }); el?.classList.add("cf-flash");
  }

  function closeLightbox() {
    if (!G.lb) return;
    G.lb.ov.remove();
    document.removeEventListener("keydown", G.lb.key, true);
    G.lb = null;
  }
  function openLightbox(g, i, opts = {}) {
    closeLightbox();
    const list = (opts.list && opts.list.length) ? opts.list : (g.images || []).map((im, j) => ({ g, i: j, im }));
    let idx = Math.max(0, list.findIndex((x) => x.g.id === g.id && x.i === i));
    if (idx < 0) idx = 0;
    const ov = document.createElement("div");
    ov.className = "cf-lightbox gal-lb"; ov.setAttribute("role", "dialog"); ov.setAttribute("aria-modal", "true"); ov.setAttribute("aria-label", "Image");
    ov.innerHTML = `<button type="button" class="icon-btn cf-lb-close" aria-label="Close">✕</button>
      <button type="button" class="icon-btn cf-lb-prev" aria-label="Previous">‹</button>
      <button type="button" class="icon-btn cf-lb-next" aria-label="Next">›</button>
      <div class="gal-lb-stage"><img alt=""/><div class="gal-miss hidden">Missing on PC</div></div>
      <div class="gal-lb-meta"></div>`;
    const stage = ov.querySelector(".gal-lb-stage");
    const img = ov.querySelector(".gal-lb-stage img");
    const miss = ov.querySelector(".gal-lb-stage .gal-miss");
    const meta = ov.querySelector(".gal-lb-meta");
    const navBtns = () => {
      const many = list.length > 1;
      ov.querySelector(".cf-lb-prev").style.display = many ? "" : "none";
      ov.querySelector(".cf-lb-next").style.display = many ? "" : "none";
    };
    const cur = () => list[idx];
    const paintMeta = () => {
      const { g: gg, i: ii, im } = cur();
      const p = gg.params || {};
      const bits = [];
      const add = (label, v) => { if (v != null && v !== "") bits.push(`<span><strong>${label}</strong> ${esc(String(v))}</span>`); };
      add("Seed", p.seed);
      add("Steps", p.steps);
      add("CFG", p.cfg);
      add("Sampler", p.sampler ? p.sampler + (p.scheduler ? "/" + p.scheduler : "") : "");
      add("Size", p.width && p.height ? `${p.width}×${p.height}` : "");
      add("Checkpoint", galCkptName(p.ckpt));
      if (p.loras?.length) add("LoRAs", p.loras.map((l) => `${galCkptName(l.name)} ${l.strength}`).join(", "));
      add("Workflow", p.workflowName || (p.mode === "advanced" ? "custom workflow" : ""));
      add("Date", gg.created_at ? new Date(gg.created_at).toLocaleString() : "");
      const n = list.length;
      meta.innerHTML = `
        <p class="gal-lb-prompt">${esc(p.positive || "(no prompt)")}</p>
        ${p.negative ? `<p class="muted small">Negative: ${esc(p.negative)}</p>` : ""}
        <div class="gal-lb-kv">${bits.join("")}${n ? `<span>${im ? (ii + 1) : "1"} / ${n}${im?.filename ? " · " + esc(im.filename) : ""}</span>` : ""}</div>
        <div class="gal-lb-acts">
          <button type="button" class="btn sm" data-lb="download">Download</button>
          <button type="button" class="btn sm" data-lb="copyprompt">Copy prompt</button>
          ${p.seed != null ? `<button type="button" class="btn sm" data-lb="copyseed">Copy seed</button>` : ""}
          <button type="button" class="btn sm" data-lb="reuse">Reuse settings</button>
          ${im ? `<button type="button" class="btn sm" data-lb="img2img">Send to img2img</button>` : ""}
          <button type="button" class="btn sm" data-lb="goto">Go to chat</button>
          <button type="button" class="btn sm gal-lb-fav" data-lb="fav" aria-pressed="${gg.favorited ? "true" : "false"}">${gg.favorited ? "★ Favorited" : "☆ Favorite"}</button>
          <button type="button" class="btn sm danger" data-lb="delete">Delete</button>
        </div>`;
    };
    const paintImg = async () => {
      const { g: gg, i: ii, im, pending } = cur();
      miss.style.position = ""; miss.style.bottom = ""; miss.style.inset = ""; miss.style.flex = "";
      navBtns();
      paintMeta();
      miss.classList.add("hidden"); img.classList.remove("hidden"); img.removeAttribute("src");
      if (pending && !im) {
        if (gg.live?.preview) img.src = gg.live.preview;
        else if (gg.thumb) img.src = gg.thumb;
        else { img.classList.add("hidden"); miss.classList.remove("hidden"); miss.textContent = liveText(gg) || "Generating…"; }
        return;
      }
      if (!im) { img.classList.add("hidden"); miss.classList.remove("hidden"); miss.textContent = "No image"; return; }
      const key = K().viewQuery(im);
      const offline = galOffline();
      try {
        if (G.missing.has(key)) throw Object.assign(new Error("missing on PC"), { missing: true });
        if (offline) throw Object.assign(new Error("offline"), { offline: true });
        img.src = await imageUrl(im);
      } catch (e) {
        if (e.missing) {
          G.missing.add(key);
          if (gg.thumb && ii === 0) { img.src = gg.thumb; miss.classList.remove("hidden"); miss.textContent = "Missing on PC"; miss.style.position = "absolute"; miss.style.inset = "auto 8px 8px 8px"; miss.style.flex = "none"; }
          else { img.classList.add("hidden"); miss.classList.remove("hidden"); miss.textContent = "Missing on PC"; }
        } else if (gg.thumb && ii === 0) {
          img.src = gg.thumb;
          miss.classList.remove("hidden");
          miss.textContent = "Full-size image needs the PC";
          miss.style.position = "absolute"; miss.style.inset = "auto 8px 8px 8px"; miss.style.flex = "none";
        } else { img.classList.add("hidden"); miss.classList.remove("hidden"); miss.textContent = "Full-size image needs the PC"; }
      }
    };
    const go = (d) => { if (list.length < 2) return; idx = (idx + d + list.length) % list.length; paintImg(); };
    const key = (e) => {
      if (e.key === "Escape") { e.stopPropagation(); closeLightbox(); }
      else if (e.key === "ArrowRight") { e.preventDefault(); go(1); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); go(-1); }
    };
    let sx = 0, sy = 0, tracking = false;
    stage.addEventListener("pointerdown", (e) => { if (e.button) return; tracking = true; sx = e.clientX; sy = e.clientY; try { stage.setPointerCapture(e.pointerId); } catch {} });
    stage.addEventListener("pointerup", (e) => {
      if (!tracking) return; tracking = false;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.2) go(dx < 0 ? 1 : -1);
    });
    ov.addEventListener("click", async (e) => {
      if (e.target === ov || e.target.closest(".cf-lb-close")) return closeLightbox();
      if (e.target.closest(".cf-lb-next")) return go(1);
      if (e.target.closest(".cf-lb-prev")) return go(-1);
      const a = e.target.closest("[data-lb]")?.dataset.lb; if (!a) return;
      const { g: gg, i: ii, im } = cur();
      const p = gg.params || {};
      try {
        if (a === "download" && im) {
          const u = await imageUrl(im);
          const x = document.createElement("a"); x.href = u; x.download = im.filename || "image.png"; document.body.appendChild(x); x.click(); x.remove();
        } else if (a === "copyprompt") { await L.copyText(p.positive || ""); toast("Prompt copied"); }
        else if (a === "copyseed") { await L.copyText(String(p.seed ?? "")); toast("Seed copied"); }
        else if (a === "reuse") { reuse(gg); closeLightbox(); L.closeSidebar?.(); }
        else if (a === "img2img" && im) { const blob = await (await fetch(await imageUrl(im))).blob(); await setInit(blob, im.filename); closeLightbox(); L.closeSidebar?.(); }
        else if (a === "goto") await galGoTo(gg);
        else if (a === "fav") { await toggleFav(gg); paintMeta(); }
        else if (a === "delete") { if (await delGen(gg)) closeLightbox(); }
      } catch (err) { toast(err.message || String(err), true); }
    });
    document.addEventListener("keydown", key, true);
    document.body.appendChild(ov);
    G.lb = { ov, key, g, get idx() { return idx; } };
    paintImg();
    ov.querySelector(".cf-lb-close").focus();
  }

  async function galBulkDownload() {
    const items = [...G.selected].map((k) => {
      const cut = k.lastIndexOf("#");
      const id = k.slice(0, cut), i = Number(k.slice(cut + 1));
      const g = C.gens.get(id) || G.rows.find((x) => x.id === id);
      return g?.images?.[i] ? { g, i, im: g.images[i] } : null;
    }).filter(Boolean);
    if (!items.length) return toast("Nothing selected");
    const files = [];
    for (const it of items) {
      try {
        const u = await imageUrl(it.im);
        const blob = await (await fetch(u)).blob();
        const base = (it.im.filename || "image.png").replace(/[^\w.-]+/g, "_");
        files.push({ name: `${it.g.id.slice(0, 8)}-${it.i}-${base}`, blob });
      } catch (e) { toast((it.im.filename || "image") + ": " + (e.message || e), true); }
    }
    if (!files.length) return;
    try {
      const zip = await zipBlobs(files);
      const u = URL.createObjectURL(zip);
      const a = document.createElement("a"); a.href = u; a.download = "comfy-gallery.zip"; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(u), 4000);
      toast(`Downloaded ${files.length} image${files.length === 1 ? "" : "s"}`);
    } catch (e) {
      for (const f of files) {
        const u = URL.createObjectURL(f.blob);
        const a = document.createElement("a"); a.href = u; a.download = f.name; document.body.appendChild(a); a.click(); a.remove();
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }
  async function galBulkDelete() {
    const ids = [...new Set([...G.selected].map((k) => k.slice(0, k.lastIndexOf("#"))))];
    if (!ids.length) return;
    if (!confirm(`Delete ${ids.length} generation${ids.length === 1 ? "" : "s"} from the gallery and their chats? The files stay in ComfyUI's output folder.`)) return;
    let n = 0;
    for (const id of ids) {
      const g = C.gens.get(id) || G.rows.find((x) => x.id === id);
      if (g && await delGen(g, { confirm: false, quiet: true })) n++;
    }
    galSetSelect(false);
    toast(n ? `Deleted ${n}` : "Nothing deleted");
  }

  function crc32(buf) {
    let t = crc32.t;
    if (!t) {
      t = crc32.t = new Uint32Array(256);
      for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c; }
    }
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = t[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  async function zipBlobs(files) {
    const enc = new TextEncoder();
    const locals = [], centrals = [];
    let offset = 0;
    for (const f of files) {
      const name = enc.encode(f.name);
      const data = new Uint8Array(await f.blob.arrayBuffer());
      const crc = crc32(data);
      const loc = new Uint8Array(30 + name.length);
      const v = new DataView(loc.buffer);
      v.setUint32(0, 0x04034b50, true);
      v.setUint16(4, 20, true);
      v.setUint32(14, crc, true);
      v.setUint32(18, data.length, true);
      v.setUint32(22, data.length, true);
      v.setUint16(26, name.length, true);
      loc.set(name, 30);
      locals.push(loc, data);
      const cen = new Uint8Array(46 + name.length);
      const w = new DataView(cen.buffer);
      w.setUint32(0, 0x02014b50, true);
      w.setUint16(4, 20, true);
      w.setUint16(6, 20, true);
      w.setUint32(16, crc, true);
      w.setUint32(20, data.length, true);
      w.setUint32(24, data.length, true);
      w.setUint16(28, name.length, true);
      w.setUint32(42, offset, true);
      cen.set(name, 46);
      centrals.push(cen);
      offset += loc.length + data.length;
    }
    const centralStart = offset;
    let clen = 0; for (const c of centrals) clen += c.length;
    const end = new Uint8Array(22);
    const e = new DataView(end.buffer);
    e.setUint32(0, 0x06054b50, true);
    e.setUint16(8, files.length, true);
    e.setUint16(10, files.length, true);
    e.setUint32(12, clen, true);
    e.setUint32(16, centralStart, true);
    return new Blob([...locals, ...centrals, end], { type: "application/zip" });
  }


  // ---------- module API ----------
  window.LMWComfy = {
    get current() { const id = state.currentId; const r = id && C.runs.get(id); return r || null; },
    idleMeta() {
      if (!C.info) return !base() ? "ComfyUI · connect your helper in Settings" : C.infoKind === "old" ? "ComfyUI · restart the helper to get v1.3.0" : C.infoKind ? "ComfyUI · helper not reachable" : "ComfyUI · checking…";
      if (!C.info.ok) return "ComfyUI not detected";
      const P = prefs();
      if (P.useAdvanced && P.advanced?.workflow) return `ComfyUI ${C.info.version || ""} · ${P.advanced.name || "workflow"}`;
      return `ComfyUI ${C.info.version || ""} · ${(P.params.ckpt || "no checkpoint").replace(/\.(safetensors|ckpt|pt)$/i, "")}`;
    },
    activate() { prefs(); paintStrip(); probe(true); $("#empty")?.classList.add("hidden"); galActivate(); },
    deactivate() { closePanel(); closeQueue(); closeLightbox(); paintStrip(); galDeactivate(); },
    reset, open, submit, probe: () => probe(false),
    onSidebar: galOnSidebar, goToGen: galGoTo,
    get state() { return C; },
  };
  // Pick up jobs that finished while every tab was closed, even before the user opens ComfyUI mode (for the sidebar dots).
  setTimeout(function boot() { if (!state.user) return setTimeout(boot, 1500); if (base()) probe(true); }, 2000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && [...C.gens.values()].some((g) => PENDING.includes(g.status))) { connectWs(); schedulePoll(); } });
};
