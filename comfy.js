/* ComfyUI mode: make images with ComfyUI on the rig, through the helper (1.3.0+) at /comfyui/* (HTTP + websocket).
 * Simple mode builds the bundled txt2img / img2img workflow (comfy-core.js); Advanced mode runs an imported API-format
 * workflow with its editable inputs. Jobs live in ComfyUI's queue, so they keep going with this tab closed: every job is
 * saved in Supabase (comfy_generations) and re-checked against ComfyUI's /history when the page comes back. */
window.__startComfy = () => {
  const lmwAsk = (t, o) => (window.lmwConfirm ? window.lmwConfirm(t, o) : Promise.resolve(confirm(t)));
  const lmwAskText = (t, o = {}) => (window.lmwPrompt ? window.lmwPrompt(t, o) : Promise.resolve(prompt(t, o.value || "")));
  const L = window.LMW;
  const { state, esc, toast, $, sb } = L;
  const K = () => window.LMWComfyCore;
  const isVideo = () => state.mode === "video";
  const isMusic = () => state.mode === "music";
  const isComfyAny = () => state.mode === "comfy" || state.mode === "video" || state.mode === "music";
  const scope = () => (isMusic() ? prefs().music : isVideo() ? prefs().video : prefs());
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
    vault: undefined,     // helper 1.4.0 image vault status (null = helper too old)
    vsess: "",            // this browser's vault session secret (memory, and sessionStorage when available)
    open: new Map(),      // generation id → decrypted { positive, negative, workflow } (memory only)
    initBlob: null, fupBlobs: new Map(), mig: null,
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
  const cEtagCache = new Map();
  const cInflight = new Map();
  async function cjson(path, opts = {}) {
    const method = (opts.method || "GET").toUpperCase();
    const key = method === "GET" ? `${base()}|${path}` : "";
    if (key && cInflight.has(key)) return cInflight.get(key);
    const run = (async () => {
      const cached = key ? cEtagCache.get(key) : null;
      const headers = { ...(opts.headers || {}) };
      if (cached?.etag && !headers["If-None-Match"]) headers["If-None-Match"] = cached.etag;
      const r = await cfetch(path, { ...opts, headers });
      if (r.status === 304 && cached) return cached.data;
      let j = null; try { j = await r.json(); } catch {}
      if (!r.ok) { const e = new Error((j && (j.error?.message || j.error)) || `ComfyUI error ${r.status}`); e.status = r.status; e.body = j; throw e; }
      const etag = key ? r.headers.get("etag") : null;
      if (key && etag && r.status === 200) {
        cEtagCache.set(key, { etag, data: j });
        if (cEtagCache.size > 24) cEtagCache.delete(cEtagCache.keys().next().value);
      }
      return j;
    })();
    if (key) {
      cInflight.set(key, run);
      run.finally(() => { if (cInflight.get(key) === run) cInflight.delete(key); }).catch(() => {});
    }
    return run;
  }

  // ---------- image vault (helper 1.4.0) ----------
  // Protection keeps ComfyUI's images encrypted on the PC. In Password mode each browser unlocks its own session:
  // the helper needs the helper token AND this session secret to show anything.
  const VS_KEY = "lmw-vault-sess";
  try { C.vsess = sessionStorage.getItem(VS_KEY) || ""; } catch {}
  function setSess(s) { C.vsess = s || ""; try { if (s) sessionStorage.setItem(VS_KEY, s); else sessionStorage.removeItem(VS_KEY); } catch {} }
  const protOn = () => !!(C.vault && C.vault.active);
  const pwMode = () => !!(C.vault && C.vault.needsSession);
  const vLocked = () => pwMode() && !C.vault.unlocked;
  const hidePrompts = () => protOn() && !!C.vault.hidePrompts;
  const LOCK_SVG = `<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="currentColor" d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z"/></svg>`;
  async function vraw(path, opts = {}) {
    const { timeout = 30000, ...rest } = opts;
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeout);
    try { return await fetch(base() + "/api/comfyui/vault" + path, { ...rest, signal: ctrl.signal, headers: { Authorization: "Bearer " + tok(), ...(C.vsess ? { "X-LMW-Vault": C.vsess } : {}), ...(rest.headers || {}) } }); }
    finally { clearTimeout(t); }
  }
  async function vapi(path, body = null, opts = {}) {
    const r = await vraw(path, { method: body ? "POST" : "GET", headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined, ...opts });
    let j = null; try { j = await r.json(); } catch {}
    if (r.status === 423) onLocked();
    if (!r.ok) { const e = new Error((j && j.error) || `Helper error ${r.status}`); Object.assign(e, { status: r.status, locked: r.status === 423, wrong: !!j?.wrong, retryAfter: j?.retryAfter || 0 }); throw e; }
    return j;
  }
  async function loadVault() {
    if (!base()) { C.vault = undefined; return null; }
    const prevOpen = C.vault === undefined ? null : vaultOpen();
    try { C.vault = await vapi("/", null, { timeout: 9000 }); }
    catch (e) { if (e.status === 404) C.vault = null; else if (C.vault === undefined) C.vault = undefined; }
    if (C.vault && pwMode() && !C.vault.unlocked && C.vsess) setSess("");
    if (C.vault?.unlocked && pwMode() && C.sessIdle == null) C.sessIdle = C.vault.idleMinutes;
    if (prevOpen !== null && vaultWasOpen === null) vaultWasOpen = prevOpen;
    vaultStateChanged();
    return C.vault;
  }
  function dropVaultBlobs() {
    queueMicrotask(() => { try { gpCurrent?.privacy(); } catch {} });
    openEpoch++;
    privTitles.clear(); titlesAt = 0;
    for (const [k, u] of [...C.blobs]) if (k.startsWith("vault:")) { URL.revokeObjectURL(u); C.blobs.delete(k); }
    for (const g of C.gens.values()) {
      if (g.live?.preview) { URL.revokeObjectURL(g.live.preview); g.live.preview = null; }
      delete g.initPreview; delete g.advInitPreview;
      if (g.params?.sealed) g.workflow = null;
    }
    C.i2iPv?.clear?.(); C.fupBlobs?.clear?.(); C.fupGal?.clear?.(); C.i2iPending = null; C.initBlob = null;
    C.open.clear();
    cEtagCache.clear();
    L.clearRigCache?.();
    try { window.LMWAiImage?.onLocked?.(); } catch {} // the AI's images in chats are protected too
  }
  function onLocked() {
    if (!C.vault) return;
    C.vault.unlocked = false; setSess(""); dropVaultBlobs(); window.LMWLoras?.onLocked?.(); window.LMWRoleplay?.onVaultChange?.();
    repaintAll();
  }
  // Lock/unlock changes made elsewhere (Lock everywhere in another tab or device, the idle timeout on the helper,
  // a helper restart, or an unlock that another tab of this browser shares the session with) are noticed by re-reading
  // the vault status: on the visibility change, on the existing probe, and on a slow poll while the tab is visible.
  let openEpoch = 0;          // bumped on every lock, so an unseal that was in flight while locking can't refill C.open
  let vaultWasOpen = null;    // last known "this browser can see the vault" state (null = unknown)
  const vaultOpen = () => !!C.vault && !vLocked();
  function vaultStateChanged() {
    const now = C.vault === undefined ? null : vaultOpen();
    const was = vaultWasOpen;
    if (now !== null) vaultWasOpen = now;
    if (was === null || now === null || was === now) return;
    if (!now) { setSess(""); dropVaultBlobs(); try { window.LMWLoras?.onLocked?.(); } catch {} repaintAll(); return; }
    onUnlocked();
  }
  // Unlocked (here or noticed by the status check): decrypt the sealed prompts again and repaint every view.
  function onUnlocked() {
    if (vLocked()) return;
    vaultWasOpen = vaultOpen();
    ensureOpen();
    repaintAll();
    loadTitles();
    try { window.LMWAiImage?.onUnlocked?.(); } catch {}
  }
  let vcheckP = null;
  function checkVault() {
    if (!base() || vcheckP) return vcheckP;
    vcheckP = loadVault().then(() => { vaultStateChanged(); if (vaultOpen()) loadTitles(); }).catch(() => {}).finally(() => { vcheckP = null; });
    return vcheckP;
  }
  setInterval(() => { if (!document.hidden && pwMode()) checkVault(); }, 20000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && C.vault) checkVault(); });
  function repaintAll() {
    try { gpCurrent?.privacy(); } catch {}
    try { L.renderSidebar(); } catch {}   // sidebar titles: the prompt while open, "Private image" while locked
    if (C.queuePop) refreshQueue().catch(() => {});
    for (const g of C.gens.values()) if (g.el?.isConnected) paintCard(g);
    if (G.tab === "gallery" && isComfyAny()) galRender();
    if (G.lb) G.lb.repaint?.();
    paintStrip();
    if (C.panel) paintPanel();
  }
  // Sidebar titles: with "hide prompts" a ComfyUI chat is saved as "Private image". While this browser can see the
  // vault, show the chat's first prompt instead (decrypted in memory only; the saved title stays "Private image").
  const privTitles = new Map();   // conversation id → first prompt
  let titlesP = null, titlesAt = 0;
  const isPrivTitle = (c) => c && (c.title === "Private image" || c.title === "Private video" || c.title === "Private song") && (c.mode === "comfy" || c.mode === "video" || c.mode === "music");
  function convTitle(c) {
    if (!isPrivTitle(c) || !vaultOpen()) return null;
    return privTitles.get(c.id) || null;
  }
  function loadTitles(force = false) {
    if (!vaultOpen() || !state.conversations.some(isPrivTitle)) return Promise.resolve();
    if (titlesP) return titlesP;
    const missing = state.conversations.some((c) => isPrivTitle(c) && !privTitles.has(c.id));
    if (!force && (!missing || Date.now() - titlesAt < 60000)) return Promise.resolve();
    titlesP = (async () => {
      const ep = openEpoch;
      try {
        const { data } = await sb.from("comfy_generations").select("id,conversation_id,params,created_at").order("created_at").limit(2000);
        if (!data || ep !== openEpoch || !vaultOpen()) return;
        const first = new Map();
        for (const r of data) if (r.conversation_id && !first.has(r.conversation_id)) first.set(r.conversation_id, r);
        const need = [...first.values()].filter((r) => r.params?.sealed);
        const got = new Map();
        for (let i = 0; i < need.length; i += 50) {
          const part = need.slice(i, i + 50);
          const res = await vapi("/unseal", { items: part.map((r) => r.params.sealed) });
          if (ep !== openEpoch || vLocked()) return;
          part.forEach((r, k) => { let o = null; try { o = JSON.parse(res.texts[k]); } catch {} if (o) got.set(r.id, o); });
        }
        let changed = false;
        for (const [cid, r] of first) {
          const t = String((r.params?.sealed ? got.get(r.id)?.positive : r.params?.positive) || "").replace(/\s+/g, " ").trim().slice(0, 60);
          if (t && privTitles.get(cid) !== t) { privTitles.set(cid, t); changed = true; }
        }
        titlesAt = Date.now();
        if (changed) L.renderSidebar();
      } catch {}
    })().finally(() => { titlesP = null; });
    return titlesP;
  }

  // Prompt text: generations saved with "hide prompts" keep it sealed in params.sealed; this tab decrypts it on demand.
  function prm(g) {
    const p = g?.params || {};
    if (!p.sealed) return p;
    const o = C.open.get(g.id);
    return o ? { ...p, positive: o.positive || "", negative: o.negative || "" } : { ...p, hidden: true };
  }
  let openT = null;
  function ensureOpen(gens) {
    clearTimeout(openT);
    openT = setTimeout(async () => {
      if (vLocked() || !C.vault) return;
      const list = [...(gens || C.gens.values())].filter((g) => g?.params?.sealed && !C.open.has(g.id));
      const ep = openEpoch;
      for (let i = 0; i < list.length; i += 50) {
        const part = list.slice(i, i + 50);
        try {
          const r = await vapi("/unseal", { items: part.map((g) => g.params.sealed) });
          if (ep !== openEpoch || vLocked()) return;   // locked while this was in flight: keep the prompts hidden
          part.forEach((g, k) => { let o = null; try { o = JSON.parse(r.texts[k]); } catch {} C.open.set(g.id, o || { positive: "", negative: "" }); if (o?.workflow && !g.workflow) g.workflow = o.workflow; });
        } catch { return; }
      }
      if (list.length) repaintAll();
    }, 60);
  }
  const imKey = (im) => (im && im.vault ? "vault:" + im.vault : K().viewQuery(im || {}));
  const outImages = (list) => { const a = (list || []).filter((x) => x.out); return (a.length ? a : list || []).map((x) => { const m = x.mime ? K().mediaKind({ mime: x.mime }) : "image"; return { vault: x.vault, w: x.w, h: x.h, ...(x.node != null ? { node: x.node } : {}), ...(x.filename ? { filename: x.filename, subfolder: x.subfolder || "", type: x.type || "output" } : {}), ...(x.mime ? { mime: x.mime } : {}), ...(x.size ? { size: x.size } : {}), ...(m !== "image" ? { media: m } : {}) }; }); };
  async function sealParams(params, workflow) {
    const r = await vapi("/seal", { texts: [JSON.stringify({ positive: params.positive || "", negative: params.negative || "", workflow: workflow || null })] });
    return { ...params, positive: "", negative: "", sealed: r.sealed[0] };
  }
  const stripInit = (init) => (init ? { name: init.name, subfolder: init.subfolder || "" } : null);

  // ---------- preferences ----------
  function prefs() {
    if (!C.prefs) {
      const p = state.settings.comfy_prefs || {};
      const vp = p.video && typeof p.video === "object" ? p.video : {};
      const mp = p.music && typeof p.music === "object" ? p.music : {};
      // 2.0.2: a High-Noise + Low-Noise ACE-Step 1.5 pair turns 2-stage on until the user chooses otherwise.
      C.musicDualUnset = !(mp.params && typeof mp.params === "object" && typeof mp.params.dualStage === "boolean");
      C.prefs = { params: { ...K().DEFAULT_PARAMS, ...(p.params || {}) }, useAdvanced: !!p.useAdvanced, advanced: p.advanced || null, video: { params: { ...K().DEFAULT_VIDEO_PARAMS, ...(vp.params || {}) }, useAdvanced: !!vp.useAdvanced, advanced: vp.advanced || null }, videoWorkflowIds: Array.isArray(p.videoWorkflowIds) ? p.videoWorkflowIds.slice(0, 500) : [], music: { params: { ...K().DEFAULT_MUSIC_PARAMS, ...(mp.params || {}) }, useAdvanced: !!mp.useAdvanced, advanced: mp.advanced || null }, musicWorkflowIds: Array.isArray(p.musicWorkflowIds) ? p.musicWorkflowIds.slice(0, 500) : [], helper: p.helper !== false, galleryTab: p.galleryTab === "gallery" ? "gallery" : "chats", expandModel: p.expandModel || "", expandSys: typeof p.expandSys === "string" ? p.expandSys : "", expandNeg: !!p.expandNeg, loraView: p.loraView && typeof p.loraView === "object" ? { ...p.loraView } : null, loraCreate: p.loraCreate && typeof p.loraCreate === "object" ? { form: { ...(p.loraCreate.form || {}) }, userBanned: Array.isArray(p.loraCreate.userBanned) ? p.loraCreate.userBanned.slice(0, 2000) : [] } : null };
      C.prefs.params.loras = Array.isArray(C.prefs.params.loras) ? C.prefs.params.loras : [];
      C.prefs.video.params.loras = Array.isArray(C.prefs.video.params.loras) ? C.prefs.video.params.loras : [];
      C.prefs.music.params.loras = Array.isArray(C.prefs.music.params.loras) ? C.prefs.music.params.loras : [];
    }
    return C.prefs;
  }
  let saveT = null;
  function savePrefs() {
    clearTimeout(saveT);
    saveT = setTimeout(() => { const p = prefs(); const vp = p.video || { params: {}, useAdvanced: false, advanced: null }; const mp = p.music || { params: {}, useAdvanced: false, advanced: null }; L.saveSettings({ comfy_prefs: { params: { ...p.params, positive: "", init: protOn() ? null : p.params.init }, useAdvanced: p.useAdvanced, advanced: p.advanced, video: { params: { ...vp.params, positive: "", init: protOn() ? null : vp.params?.init }, useAdvanced: !!vp.useAdvanced, advanced: vp.advanced || null }, videoWorkflowIds: p.videoWorkflowIds || [], music: { params: (() => { const m = { ...mp.params, positive: "" }; if (C.musicDualUnset) { delete m.dualStage; delete m.unetLow; delete m.ckptLow; delete m.splitStep; delete m.cfgLow; } return m; })(), useAdvanced: !!mp.useAdvanced, advanced: mp.advanced || null }, musicWorkflowIds: p.musicWorkflowIds || [], helper: p.helper, galleryTab: p.galleryTab || "chats", expandModel: p.expandModel || "", expandSys: p.expandSys || "", expandNeg: !!p.expandNeg, ...(p.loraView ? { loraView: { layout: p.loraView.layout, sort: p.loraView.sort, cat: p.loraView.cat, base: p.loraView.base, fav: !!p.loraView.fav, ...(p.loraView.browse ? { browse: p.loraView.browse } : {}) } } : {}), ...(p.loraCreate ? { loraCreate: { form: p.loraCreate.form || {}, userBanned: p.loraCreate.userBanned || [] } } : {}) } }).catch((e) => console.warn("ComfyUI prefs:", e)); }, 700);
    paintStrip();
    if (isComfyAny()) L.updateSend?.();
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
    else if (s && C.info?.ok) { const gm = window.LMWGpu?.summary?.(); if (gm && gm.cls) s = { ...s, text: gm.text + (window.LMWGpu.menuText?.() || "") }; }
    L.setModeStatus("comfy", s);
    L.setModeStatus("video", s);
    L.setModeStatus("music", s);
    galUpdateNote();
  }
  async function probe(force = false) {
    if (!base()) { C.info = null; C.infoKind = "nohelper"; menuStatus(); return null; }
    if (C.probing) return C.probing;
    if (!force && C.info && Date.now() - C.infoAt < 8000) return C.info;
    C.probing = (async () => {
      try { C.info = await L.rigApi("/api/comfyui", { timeout: 9000 }); C.infoKind = ""; C.infoErr = ""; }
      catch (e) { C.info = null; C.infoKind = e.status === 404 ? "old" : e.status === 401 ? "auth" : "down"; C.infoErr = e.message || String(e); }
      if (!C.infoKind) { await loadVault(); ensureOpen(); if (vaultOpen()) loadTitles(); }
      C.infoAt = Date.now(); C.probing = null;
      menuStatus(); L.renderBar();
      if (C.info?.ok) { connectWs(); loadObjectInfo(); reconcile(); }
      if (isComfyAny()) { paintStrip(); if (!C.conv) paintEmpty(); }
      return C.info;
    })();
    return C.probing;
  }
  function workflowNodeClasses(...wfs) {
    const set = new Set();
    for (const wf of wfs) {
      if (!wf || typeof wf !== "object") continue;
      for (const n of Object.values(wf)) if (n && typeof n.class_type === "string" && n.class_type) set.add(n.class_type);
    }
    return [...set];
  }
  async function ensureObjectInfoNodes(wf) {
    if (!wf || !C.objInfo || !base()) return;
    const missing = workflowNodeClasses(wf).filter((ct) => !(ct in C.objInfo));
    if (!missing.length) return;
    try {
      const qs = new URLSearchParams({ slim: "1", extra: missing.join(",") });
      const more = await cjson("/object_info?" + qs.toString(), { timeout: 20000 });
      if (more && typeof more === "object") Object.assign(C.objInfo, more);
    } catch {}
  }
  async function loadObjectInfo(force = false) {
    if (C.objLoading) return C.objLoading;
    if (C.obj && !force && Date.now() - C.objAt < 5 * 60_000) return C.obj;
    C.objLoading = (async () => {
      try {
        const P = prefs();
        const extra = workflowNodeClasses(P.advanced?.workflow, P.video?.advanced?.workflow, P.music?.advanced?.workflow);
        const qs = new URLSearchParams({ slim: "1" });
        if (extra.length) qs.set("extra", extra.join(","));
        if (force) qs.set("fresh", "1");
        const raw = await cjson("/object_info?" + qs.toString(), { timeout: 30000 });
        C.obj = K().parseObjectInfo(raw); C.vobj = K().parseVideoObjectInfo(raw); C.mobj = K().parseMusicObjectInfo(raw); C.objInfo = raw; C.objAt = Date.now();
        const p = prefs().params;
        if (!p.ckpt || (C.obj.checkpoints.length && !C.obj.checkpoints.includes(p.ckpt))) { p.ckpt = C.obj.checkpoints[0] || ""; }
        if (K().imageSplitAvailable(C.obj)) K().fillImageSplit(p, C.obj);
        if (C.obj.samplers.length && !C.obj.samplers.includes(p.sampler)) p.sampler = C.obj.samplers[0];
        if (C.obj.schedulers.length && !C.obj.schedulers.includes(p.scheduler)) p.scheduler = C.obj.schedulers[0];
        const vp = prefs().video.params;
        if (C.vobj) {
          if (!vp.engine || vp.engine === "auto" || (C.vobj.engines.length && !C.vobj.engines.some((e) => e.id === vp.engine))) vp.engine = C.vobj.bestEngine || "auto";
          if (!vp.ckpt && C.vobj.checkpoints.length) vp.ckpt = C.vobj.checkpoints[0];
          if (!vp.unet && C.vobj.unets.length) vp.unet = C.vobj.unets[0];
          if (!vp.clip && C.vobj.clips.length) vp.clip = C.vobj.clips[0];
          if (!vp.vae && C.vobj.vaes.length) vp.vae = C.vobj.vaes[0];
          if (!vp.adeModel && C.vobj.adeModels.length) vp.adeModel = C.vobj.adeModels[0];
          if (C.vobj.samplers.length && !C.vobj.samplers.includes(vp.sampler)) vp.sampler = C.vobj.samplers[0];
          if (C.vobj.schedulers.length && !C.vobj.schedulers.includes(vp.scheduler)) vp.scheduler = C.vobj.schedulers[0];
        }
        const mp = prefs().music.params;
        if (C.mobj) {
          if (!mp.engine || mp.engine === "auto" || (C.mobj.engines.length && !C.mobj.engines.some((e) => e.id === mp.engine))) mp.engine = C.mobj.bestEngine || "auto";
          if (!mp.saveNode || mp.saveNode === "auto" || (C.mobj.saveNodes.length && !C.mobj.saveNodes.includes(mp.saveNode))) mp.saveNode = (C.mobj.saveNodes.length ? K().bestAudioSaveNode(C.mobj.saveNodes, isUltra()) : C.mobj.bestSave) || "auto";
          // 2.0.4: the shared music model slots default to music files, but ACE-Step 1.5 gets its own files (see syncAce15Models).
          if (mp.engine !== "acestep15") {
            if (!mp.ckpt && C.mobj.checkpoints.length) mp.ckpt = C.mobj.checkpoints[0];
            if (!mp.unet && C.mobj.unets.length) mp.unet = C.mobj.unets[0];
            if (!mp.clip && C.mobj.clips.length) mp.clip = C.mobj.clips[0];
            if (!mp.vae && C.mobj.vaes.length) mp.vae = C.mobj.vaes[0];
          }
          const a15 = C.mobj.ace15;
          if (a15 && mp.engine === "acestep15") {
            syncAce15Models(mp);
            if (C.musicDualUnset && a15.hasHighLowPair && C.mobj.canDualStage) {
              mp.dualStage = true;
              autoPairMusicDual(mp, a15);
              syncAce15Models(mp);
            }
          }
          if (C.mobj.samplers.length && !C.mobj.samplers.includes(mp.sampler)) mp.sampler = C.mobj.samplers[0];
          if (C.mobj.schedulers.length && !C.mobj.schedulers.includes(mp.scheduler)) mp.scheduler = C.mobj.schedulers[0];
        }
      } catch (e) { console.warn("object_info:", e); }
      C.objLoading = null;
      paintStrip(); if (C.panel) paintPanel();
      return C.obj;
    })();
    return C.objLoading;
  }

  // ---------- websocket ----------
  async function connectWs() {
    if (!base() || (C.ws && C.ws.readyState <= 1) || C.wsConnecting) return;
    // Helper 1.4.0+: a one-time ticket keeps the main token out of the websocket URL.
    let auth = "&token=" + encodeURIComponent(tok());
    // Ask for a ticket unless we know the helper predates 1.4.0 (vault endpoint 404 → C.vault === null); C.vault can still be
    // undefined (not read yet) on the first connect, which used to put the main token in the URL.
    if (C.vault !== null) { C.wsConnecting = true; try { const r = await L.rigApi("/api/comfyui/ws-ticket", { method: "POST", body: "{}", timeout: 8000 }); if (r.ticket) auth = "&ticket=" + encodeURIComponent(r.ticket); } catch {} C.wsConnecting = false; if (C.ws && C.ws.readyState <= 1) return; }
    const url = base().replace(/^http/i, "ws") + "/comfyui/ws?clientId=" + encodeURIComponent(clientId) + auth + (isUltra() || ldOn() ? "&previews=0" : "");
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
      C.wsTimer = setTimeout(() => { if (pending || isComfyAny()) probe(true); }, Math.min(30000, 1000 * 2 ** C.wsTries++));
    };
  }
  const waitWs = (ms = 3000) => new Promise((res) => { const t0 = Date.now(); const tick = () => (C.wsOpen || Date.now() - t0 > ms ? res(C.wsOpen) : setTimeout(tick, 100)); tick(); });
  function onWs(data) {
    if (typeof data !== "string") {
      if (vLocked() || ldOn() || document.hidden) return;
      const g = C.executing && C.byPrompt.get(C.executing);
      if (!g) return;
      const now = Date.now(), minGap = saver() ? 750 : 350;
      if (g.live.pvAt && now - g.live.pvAt < minGap) return;
      const f = K().parsePreviewFrame(data);
      if (f) { g.live.pvAt = now; const old = g.live.preview; g.live.preview = URL.createObjectURL(new Blob([f.bytes], { type: f.mime })); if (old) setTimeout(() => URL.revokeObjectURL(old), 2000); paintLive(g); }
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
      // Progress from a non-sampler node (a detailer, an upscaler…) keeps that node's name: "Running FaceDetailer step 3/8".
      const pn = d.node != null ? g.workflow?.[d.node] : null;
      const pph = pn ? K().phaseForNode(pn.class_type, pn._meta?.title) : null;
      const label = pph && pph.kind !== "sampling" ? pph.label : g.live.kind === "sampling" ? g.live.label : "Sampling";
      if (pph && pph.kind !== "sampling") g.live.label = pph.label;
      g.live.kind = "sampling"; g.live.pct = pct; g.live.step = d.value; g.live.max = d.max;
      phase(g, { kind: "sampling", label, detail: `step ${d.value}/${d.max}`, pct });
    } else if (m.type === "executed") {
      // An output node finished (e.g. a PreviewImage before a detailer). That is NOT the end of the prompt: show its image
      // as an in-progress preview on the card and keep waiting for execution_success / executing node null (1.7.30).
      const ims = [...(d.output?.images || []), ...(d.output?.gifs || [])].filter((i) => i && i.filename).map((i) => ({ ...i, node: d.node }));
      if (ims.length) {
        g.live.images = [...(g.live.images || []), ...ims];
        // 2.0.3: produced images show in a strip under the progress bar, in first-produced order.
        if (!protOn()) addProduced(g, ims);
        else pullStreamed(g);
        showStepPreview(g, ims[ims.length - 1]);
      }
    }
    else if (m.type === "execution_success") finish(g);
    else if (m.type === "execution_error") finish(g, { status: "error", error: [d.exception_type, d.exception_message].filter(Boolean).join(": ") || "ComfyUI reported an error" });
    else if (m.type === "execution_interrupted") finish(g, { status: "interrupted" });
  }
  // 2.0.3: images produced so far by a running job, in first-produced order, de-duplicated by (type, subfolder, filename).
  const outKey = (im) => K().outputKey(im);
  function addProduced(g, ims) {
    if (!PENDING.includes(g.status) || g.finishing) return;
    const list = g.live.produced || (g.live.produced = []);
    const seen = new Set(list.map(outKey));
    let added = false;
    for (const im of ims || []) {
      if (!im || !(im.filename || im.vault)) continue;
      const k = im.filename ? outKey(im) : "vault:" + im.vault;
      if (seen.has(k)) continue;
      seen.add(k);
      list.push({ ...im });
      added = true;
    }
    if (added) paintCard(g);
  }
  const streamedOK = () => C.streamedApi !== false;
  async function pullStreamed(g) {
    if (!g.prompt_id || !streamedOK() || !PENDING.includes(g.status) || g.finishing) return;
    try {
      const r = await vraw("/../../../api/comfyui/streamed?prompt_id=" + encodeURIComponent(g.prompt_id), { timeout: 10000 });
      if (r.status === 404) { C.streamedApi = false; return; }
      if (r.status === 423) return;
      if (!r.ok) return;
      C.streamedApi = true;
      const j = await r.json();
      const ims = (j.images || []).filter((im) => !protOn() || im.vault);
      addProduced(g, ims);
    } catch {}
  }
  // Intermediate image → the card's live preview (memory only: a blob: URL that is revoked when replaced or when the job ends).
  async function showStepPreview(g, im) {
    if (ldOn() || vLocked()) return;
    try {
      const r = await cfetch("/view?" + new URLSearchParams({ filename: im.filename, subfolder: im.subfolder || "", type: im.type || "output" }), { timeout: 30000 });
      if (!r.ok || !PENDING.includes(g.status) || g.finishing) return;
      const blob = await r.blob();
      if (!PENDING.includes(g.status) || g.finishing || vLocked()) return;
      const old = g.live.preview; g.live.preview = URL.createObjectURL(blob); g.live.stepPreview = true;
      if (old) setTimeout(() => URL.revokeObjectURL(old), 2000);
      paintLive(g);
    } catch {}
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
    const delay = document.hidden ? 16000 : saver() ? 6000 : 4000;
    C.pollTimer = setTimeout(async () => {
      if (!C.wsOpen && !document.hidden) connectWs();
      for (const g of pend) if (Date.now() - (g.live.at || 0) > 6000) await checkHistory(g);
      for (const g of pend) if (g.status === "running") await pullStreamed(g); // 2.0.3: images produced while the socket was away
      await refreshQueue();
      schedulePoll();
    }, delay);
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && [...C.gens.values()].some((g) => PENDING.includes(g.status) && g.prompt_id)) {
      if (!C.wsOpen) connectWs();
      schedulePoll();
    }
  });
  async function checkHistory(g) {
    if (!g.prompt_id || g.finishing) return;
    if (C.vault) {
      try {
        const v = await vapi("/prompt/" + encodeURIComponent(g.prompt_id), null, { timeout: 15000 });
        if (v.state === "done") return finish(g);
        if (v.state === "pending") return;
      } catch { return; }
    }
    try {
      const h = await cjson("/history/" + encodeURIComponent(g.prompt_id), { timeout: 10000 });
      if (h && h[g.prompt_id] && K().historyFinished(h[g.prompt_id])) return finish(g);
      if (h && h[g.prompt_id]) return; // an entry that isn't finished yet: keep waiting
      const q = await cjson("/queue", { timeout: 10000 });
      const all = [...(q.queue_running || []), ...(q.queue_pending || [])].map((x) => x[1]);
      if (!all.includes(g.prompt_id)) finish(g, { status: "error", error: "ComfyUI no longer has this job (was it restarted, or the queue cleared?)" , force: true });
    } catch {}
  }

  // ---------- runs (progress bar + sidebar dots) ----------
  function runFor(convId) {
    let r = C.runs.get(convId);
    if (!r) {
      const convObj = state.conversations.find((x) => x.id === convId);
      const cm = convObj ? L.convMode(convObj) : (isMusic() ? "music" : isVideo() ? "video" : "comfy");
      r = { id: convId, kind: cm === "music" ? "music" : cm === "video" ? "video" : "comfy", remote: true, status: null, pane: null, stop: () => interruptConv(convId) };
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
    if (!hint?.force && C.vault) {
      // The helper vaults the outputs and removes the prompt from ComfyUI's history; ask it for the vault ids.
      let v = null;
      try { v = await vapi("/prompt/" + encodeURIComponent(g.prompt_id) + "?wait=20000", null, { timeout: 30000 }); } catch {}
      if (v?.state === "done") res = { status: v.status, images: outImages(v.images), error: v.error || undefined, vaultOrder: true };
      else if (v?.state === "pending" || (!v && protOn())) { g.finishing = false; schedulePoll(); return; }
      else if (v?.state === "unknown" && protOn()) { hint = { status: "error", error: "ComfyUI no longer has this job (was it restarted, or the queue cleared?)", force: true }; }
    }
    if (!hint?.force && !res) {
      for (let i = 0; i < 6 && !res; i++) {
        try {
          // 2.0.3: read the text so output nodes keep the order ComfyUI wrote them (first produced), not JS key order.
          const hr = await cfetch("/history/" + encodeURIComponent(g.prompt_id), { timeout: 10000 });
          const ht = hr.ok ? await hr.text() : "";
          const h = ht ? JSON.parse(ht) : null;
          if (h && h[g.prompt_id]) { const e = K().parseHistoryEntry(h[g.prompt_id]); if (e.status !== "pending") { e.nodeOrder = K().outputsKeyOrder(ht, g.prompt_id); res = e; } }
        } catch {}
        if (!res) await new Promise((r) => setTimeout(r, 600));
      }
    }
    if (!res) res = { status: hint?.status || (g.live.images?.length ? "done" : "error"), images: K().finalImages(g.live.images || []), error: hint?.error };
    if (hint?.status === "error" && hint.error) res.error = hint.error;
    if (hint?.status === "interrupted") res.status = "interrupted";
    if (res.status === "done" && !(res.images || []).length && !g.live.images?.length && !hint?.force) { res.status = "error"; res.error = "ComfyUI finished without making a new image. It skips a job it has already run with the same prompt, seed and settings. Change the seed (🎲 Random) or the prompt and try again."; }
    // 2.0.3: final images in first-produced order: what arrived over the websocket / helper capture first, then anything
    // missed, in the order ComfyUI wrote it to history.
    if ((res.images || []).length > 1) {
      let produced = [...(g.live.produced || []), ...(g.live.images || [])];
      if (streamedOK()) {
        try {
          const sr = await vraw("/../../../api/comfyui/streamed?prompt_id=" + encodeURIComponent(g.prompt_id), { timeout: 8000 });
          if (sr.status === 404) C.streamedApi = false;
          else if (sr.ok) { const sj = await sr.json(); produced = [...produced, ...(sj.images || [])]; }
        } catch {}
      }
      res.images = K().orderByProduced(res.images, produced, res.nodeOrder || []);
    }
    g.status = res.status; g.images = res.images || []; g.error = res.error || null;
    if (C.executing === g.prompt_id) C.executing = null;
    if (g.live.preview) { const u = g.live.preview; setTimeout(() => URL.revokeObjectURL(u), 3000); }
    g.live = { at: Date.now() };
    let thumb = null;
    // With protection on, no image data goes to your account: only vault ids (thumbnails come from the PC).
    // Low data: don't download the finished image just to make a thumbnail (it waits for a tap on Load).
    if (g.images[0] && !protOn() && !g.images[0].vault && !ldOn()) thumb = await makeThumb(g.images[0]).catch(() => null);
    g.thumb = protOn() ? null : thumb || g.thumb;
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
  const lockedErr = () => Object.assign(new Error("Locked. Unlock the gallery with your password."), { locked: true });
  // thumb: false = the full file, true = small gallery preview, "display" = the copy shown in a chat (a JPEG of the PNG,
  // a fraction of the size; the viewer, Download and img2img still use the full file). Data saver makes it lighter.
  const saver = () => !!window.LMWNet?.slow?.();

  // ---------- Low data (Settings → Slow connection → Data saver) ----------
  // While it's on, no image bytes are requested until the user taps Load on that image (gallery tile, viewer, chat card,
  // the AI's images). Images tapped once stay loaded for this session (memory only, shared with aiimage.js).
  // The saved thumbnail in the account (a data URL) is left out of the queries too, so it isn't downloaded either.
  const LD = (window.LMWLowData ||= { ok: new Set() });
  const ldOn = () => !!window.LMWNet?.slow?.();
  const isUltra = () => !!window.LMWNet?.ultra?.();
  const netMode = () => window.LMWNet?.mode?.() || (ldOn() ? "low" : "off");
  const ldId = (im) => (!im ? "" : im.vault ? "v:" + im.vault : `${im.type || "output"}|${im.subfolder || ""}|${im.filename || ""}`);
  const ldHeld = (im) => ldOn() && !!im && !LD.ok.has(ldId(im));
  const ldAllow = (im) => { if (im) LD.ok.add(ldId(im)); };
  const ldCached = (im) => { const k = imKey(im); return C.blobs.has(k) || C.blobs.has(k + "#thumb") || C.blobs.has(k + "#disp") || C.blobs.has(k + "#pv") || C.blobs.has(k + "#p360") || C.blobs.has(k + "#p768") || C.blobs.has(k + "#pfull"); };
  const GEN_COLS = "id,conversation_id,client_id,prompt_id,status,params,images,thumb,error,favorited,created_at,updated_at";
  const genCols = (extra = "") => (ldOn() ? GEN_COLS.replace(",thumb", "") : GEN_COLS) + extra;
  const ldFmt = (n) => (!n ? "" : n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`);
  function ldSize(im, g) { const b = im?.bytes || im?.size || g?.bytes; return typeof b === "number" ? ldFmt(b) : ""; }
  function ldDims(im, g) { const p = prm(g); const w = Number(im?.w || p.width) || 0, h = Number(im?.h || p.height) || 0; return w > 0 && h > 0 ? `${w} / ${h}` : ""; }
  // Placeholder with a Load button. `btn` = real <button> (the box around it isn't one); otherwise a span (inside a button).
  function ldPhHtml(im, g, btn, cls = "") {
    const size = ldSize(im, g), dims = ldDims(im, g);
    const label = `Load image${size ? " (" + size + ")" : ""}`;
    const inner = btn ? `<button type="button" class="ld-btn" data-ld="load" aria-label="${label}">Load</button>` : `<span class="ld-btn" data-ld="load" aria-hidden="true">Load</span>`;
    return `<span class="ld-ph ${cls}">${inner}${size ? `<span class="ld-size">${esc(size)}</span>` : dims && cls.includes("chat") ? `<span class="ld-size">${esc(dims.replace(" / ", "×"))}</span>` : ""}</span>`;
  }
  // Every picture on screen is a downscaled preview from the helper (1.7.1, /health "previews"): a JPEG with a long edge of
  // 768 px, quality 70. The original is only fetched for Download, img2img and the viewer's "Full image" button.
  // Older helpers: the previous behaviour (ComfyUI's preview= re-encode, which keeps the full resolution).
  const PV_W = 768;
  // Helper 1.7.1+ makes downscaled previews. Unknown until the ComfyUI probe answers; a 404 from the preview route means older.
  const PV = (window.LMWPreviews ||= { ok: null });
  const previewsOn = () => { if (PV.ok == null && C.info && "previews" in C.info) PV.ok = !!C.info.previews; return PV.ok !== false; };
  // Progressive image loading helpers:
  //   Stage 1: tiny blur-up placeholder (w=96, q=35, fmt=pjpg — ~2-4 KB)
  //   Stage 2: progressive JPEG preview (ultra: w=360&q=55; low: w=768&q=70; off: w=768&q=75)
  //   Full upgrade ("pfull"): full-res progressive JPEG (full=1&q=85&fmt=pjpg) without blank flash
  //   Download / img2img ("full"): exact lossless original file
  const canProgressive = (im) => !!im && previewsOn() && !vLocked() && !K().isAudioOutput(im) && !K().isVideoOutput(im) && !K().isAnimatedOutput(im);
  function pvSpecFor(thumb) {
    const pp = K().progressivePreviewParams(netMode());
    if (thumb === "p1") return { tag: "#p96", ...pp.stage1 };
    if (thumb === "picker") return { tag: "#picker", w: isUltra() ? 160 : 240, q: saver() ? 55 : 65, fmt: "pjpg" };
    if (thumb === "pfull") return { tag: "#pfull", ...pp.full };
    if (thumb === "pv" || thumb === "display" || thumb === false || thumb === true) {
      const s2 = pp.stage2;
      return { tag: s2.w === 360 ? "#p360" : "#p768", ...s2 };
    }
    return null;
  }
  async function imageUrl(im, thumb = false) {
    const mk0 = imKey(im);
    if (K().isAudioOutput(im) || K().isVideoOutput(im) || K().isAnimatedOutput(im)) thumb = "full";
    if (thumb === false) thumb = "pv";
    const spec = (thumb !== "full" && previewsOn()) ? pvSpecFor(thumb) : null;
    const mk = mk0;
    const key = thumb === "full" ? mk : (spec ? mk + spec.tag : mk + (thumb === true ? "#thumb" : "#pv"));
    if (thumb !== "full" && thumb !== "p1" && !C.blobs.has(key)) {
      if (C.blobs.has(mk)) return C.blobs.get(mk);
      if (thumb !== "pfull" && C.blobs.has(mk + "#pfull")) return C.blobs.get(mk + "#pfull");
      if (spec?.tag === "#p360" && C.blobs.has(mk + "#p768")) return C.blobs.get(mk + "#p768");
      if (thumb === "picker") { for (const suffix of ["#p360", "#p768", "#thumb", "#disp", "#pv"]) if (C.blobs.has(mk + suffix)) return C.blobs.get(mk + suffix); }
    }
    if (C.blobs.has(key)) return C.blobs.get(key);
    if (G.missing.has(mk)) { const e = new Error("missing on PC"); e.missing = true; throw e; }
    if (vLocked()) throw lockedErr();
    let r;
    const qsOf = (s) => (s.full ? "full=1" : "w=" + s.w) + "&q=" + s.q + (s.fmt ? "&fmt=" + s.fmt : "");
    if (im.vault) {
      const vq = thumb === "full" ? "?download=1" : (spec ? "?" + qsOf(spec) : thumb === true ? "?size=thumb" : "");
      r = await vraw("/img/" + encodeURIComponent(im.vault) + vq, { timeout: 60000 });
      if (r.status === 423) { onLocked(); throw lockedErr(); }
      if (r.status === 404) { G.missing.add(mk); const e = new Error("missing from the vault"); e.missing = true; throw e; }
      if (!r.ok) throw new Error("The helper couldn't open the image (" + r.status + ")");
    } else {
      if (spec && previewsOn()) {
        const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 60000);
        try { r = await fetch(base() + "/api/comfyui/preview?" + mk + "&" + qsOf(spec), { signal: ctrl.signal, headers: { Authorization: "Bearer " + tok() } }); }
        finally { clearTimeout(t); }
      } else {
        r = await cfetch("/view?" + mk + (thumb === "full" ? "" : "&preview=" + encodeURIComponent(saver() ? "jpeg;55" : "jpeg;75")), { timeout: 60000 });
      }
      if (spec && r && r.status === 404 && previewsOn() && PV.ok == null) {
        PV.ok = false;
        r = await cfetch("/view?" + mk + "&preview=" + encodeURIComponent(saver() ? "jpeg;55" : "jpeg;75"), { timeout: 60000 });
      } else if (spec && r?.ok) PV.ok = true;
      if (r.status === 404) { G.missing.add(mk); const e = new Error("missing on PC"); e.missing = true; throw e; }
      if (!r.ok) throw new Error("ComfyUI couldn't send the image (" + r.status + ")");
    }
    const u = URL.createObjectURL(await r.blob());
    C.blobs.set(key, u);
    return u;
  }
  function preloadBlob(u) {
    return new Promise((res) => {
      const tmp = new Image();
      tmp.onload = () => { if (tmp.decode) tmp.decode().catch(() => {}).finally(() => res(u)); else res(u); };
      tmp.onerror = () => res(u);
      tmp.src = u;
    });
  }
  async function loadProgressiveImg(img, im, { onErr, checkAlive } = {}) {
    const alive = () => (checkAlive ? checkAlive() : img.isConnected);
    const token = String((Number(img.dataset.progSeq || 0) + 1));
    img.dataset.progSeq = token;
    const stillMine = () => alive() && img.dataset.progSeq === token && !vLocked();
    try {
      if (!canProgressive(im)) {
        const u = await imageUrl(im, "display");
        if (stillMine()) { img.classList.remove("cf-img-prog"); img.src = u; }
        return u;
      }
      const mk = imKey(im), s2 = pvSpecFor("pv");
      const cached = C.blobs.get(mk) || C.blobs.get(mk + "#pfull") || C.blobs.get(mk + s2.tag) || (s2.tag === "#p360" ? C.blobs.get(mk + "#p768") : null);
      if (cached) {
        if (stillMine()) { img.classList.remove("cf-img-prog"); img.classList.add("cf-img-ready"); img.src = cached; }
        return cached;
      }
      await imageUrl(im, "p1").then((u1) => {
        if (stillMine() && img.dataset.progDone !== token) {
          img.classList.remove("cf-img-ready");
          img.classList.add("cf-img-prog");
          img.src = u1;
        }
      }).catch(() => {});
      const u2 = await imageUrl(im, "pv");
      await preloadBlob(u2);
      if (stillMine()) {
        img.dataset.progDone = token;
        img.src = u2;
        img.classList.remove("cf-img-prog");
        img.classList.add("cf-img-ready");
      }
      return u2;
    } catch (err) {
      if (stillMine()) img.classList.remove("cf-img-prog");
      if (onErr) onErr(err);
      else throw err;
    }
  }
  const thumbOf = (g) => (vLocked() ? null : g?.thumb || null);
  const fileNameOf = (im) => {
    if (im?.filename) return im.filename;
    const mime = K().mimeForOutput(im);
    const ext = mime === "audio/flac" ? "flac" : mime === "audio/mpeg" ? "mp3" : mime === "audio/wav" ? "wav" : mime === "audio/opus" ? "opus" : mime === "audio/ogg" ? "ogg" : mime === "audio/mp4" ? "m4a" : mime === "audio/aac" ? "aac" : /mp4/.test(mime) ? "mp4" : /webm/.test(mime) ? "webm" : /quicktime/.test(mime) ? "mov" : /matroska/.test(mime) ? "mkv" : /gif/.test(mime) ? "gif" : /webp/.test(mime) ? "webp" : /jpeg/.test(mime) ? "jpg" : "png";
    return `${mime.startsWith("audio/") ? "audio" : mime.startsWith("video/") ? "video" : "image"}-${String(im?.vault || "x").slice(0, 8)}.${ext}`;
  };
  // Download names come from the prompt (or a title/caption), cleaned and shortened locally; promptless or hidden-prompt
  // items keep their existing file name. Multi-output generations number the 2nd, 3rd... file -2, -3.
  function downloadNameOf(im, g) {
    const orig = fileNameOf(im);
    try {
      const p = g ? prm(g) : {};
      if (!g || p.hidden) return orig;
      const imgs = Array.isArray(g.images) && g.images.length ? g.images : shownImages(g);
      let idx = imgs.indexOf(im);
      if (idx < 0) idx = imgs.findIndex((x) => x && im && imKey(x) === imKey(im));
      const music = p.media === "music" || K().isAudioOutput(im);
      const prompt = String(p.positive || "").trim() || (music ? String(p.lyrics || "") : "");
      return K().promptDownloadName({
        prompt, title: typeof p.title === "string" ? p.title : "", caption: typeof im?.caption === "string" ? im.caption : "",
        originalName: orig, mime: K().mimeForOutput(im), index: Math.max(0, idx), count: imgs.length || 1,
      }) || orig;
    } catch { return orig; }
  }
  const uniqueDownloadName = (name, used) => (K().uniqueDownloadName ? K().uniqueDownloadName(name, used) : name);
  const audioFormatBadge = (im) => {
    const mime = K().mimeForOutput(im);
    if (mime === "audio/mpeg") return "MP3";
    if (mime === "audio/flac") return "FLAC";
    if (mime === "audio/wav") return "WAV";
    if (mime === "audio/opus") return "OPUS";
    if (mime === "audio/ogg") return "OGG";
    if (mime === "audio/mp4") return "M4A";
    if (mime === "audio/aac") return "AAC";
    const m = String(im?.filename || "").match(/\.([a-z0-9]+)$/i);
    return m ? m[1].toUpperCase() : "AUDIO";
  };
  async function makeThumb(im) {
    if (K().isAudioOutput(im) || K().isVideoOutput(im)) return null;
    const u = await imageUrl(im);
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = u; });
    const s = Math.min(1, 320 / Math.max(img.naturalWidth, img.naturalHeight));
    const cv = document.createElement("canvas"); cv.width = Math.max(1, Math.round(img.naturalWidth * s)); cv.height = Math.max(1, Math.round(img.naturalHeight * s));
    cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
    return cv.toDataURL("image/jpeg", 0.72);
  }
  async function uploadImage(blob, name) {
    const fd = new FormData();
    // Protected: a random name (no prompt or original name on disk); the helper wipes it after the prompt that uses it.
    if (protOn()) name = "lmw-in-" + Math.random().toString(36).slice(2, 10) + (/\.(jpe?g|webp)$/i.exec(name || "")?.[0] || ".png");
    fd.append("image", blob, name || "init.png");
    fd.append("overwrite", "false");
    const r = await cfetch("/upload/image", { method: "POST", body: fd, timeout: 60000 });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j?.name) throw new Error((j && j.error) || "ComfyUI didn't accept the image");
    return j; // { name, subfolder, type }
  }
  async function uploadAudio(blob, name) {
    const fd = new FormData();
    const ext = /\.(wav|mp3|flac|ogg|opus|m4a|aac)$/i.exec(name || "")?.[0] || ".wav";
    if (protOn()) name = "lmw-in-" + Math.random().toString(36).slice(2, 10) + ext;
    fd.append("image", blob, name || ("audio" + ext));
    fd.append("overwrite", "false");
    const r = await cfetch("/upload/image", { method: "POST", body: fd, timeout: 60000 });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j?.name) throw new Error((j && j.error) || "ComfyUI didn't accept the audio file");
    return j;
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
  // ---------- img2img for Advanced workflows (1.7.32) ----------
  // adv.i2i = { ["<node>.image"]: { name, subfolder, preview, w, h } }: the start image(s) the user picked for the workflow's
  // image-input nodes. The file name goes into adv.values[key]. Protected: the picture stays in this tab (C.fupBlobs) and is
  // uploaded fresh for each run; the preview is kept in memory only (C.i2iPv), never saved to the account.
  C.i2iPv = C.i2iPv || new Map();
  const advOn = () => { const S = scope(); return !!(S.useAdvanced && S.advanced?.workflow); };
  const advInputs = () => { const S = scope(); return advOn() ? K().imageInputs(S.advanced.workflow, C.objInfo) : []; };
  const i2iOf = (adv, key) => { const m = adv?.i2i?.[key]; if (!m) return null; const pv = C.i2iPv.get(key); return pv && !m.preview ? { ...m, preview: pv } : m; };
  const NO_INPUT_MSG = "This workflow has no image input (a Load Image node), so it can't use a start image. Add a Load Image node in ComfyUI, export it again with Workflow → Export (API), and import it here.";
  async function setAdvInit(blob, name, onlyKey = null) {
    const P = scope(), adv = P.advanced;
    const ins = K().imageInputs(adv.workflow, C.objInfo);
    if (!ins.length) { adv.i2iMsg = NO_INPUT_MSG; savePrefs(); openPanel("advanced"); paintPanel(); toast(NO_INPUT_MSG, true); return false; }
    delete adv.i2iMsg;
    const keys = onlyKey && ins.some((x) => x.key === onlyKey) ? [onlyKey] : ins.length === 1 ? [ins[0].key] : ins.filter((x) => adv.i2iTarget === x.key).map((x) => x.key);
    if (!keys.length) {
      // Several image inputs and none chosen yet: hold the picture in this tab and ask which node gets it.
      C.i2iPending = { blob, name };
      savePrefs(); openPanel("advanced"); paintPanel();
      toast("This workflow has several image inputs. Choose which one gets the start image (Advanced tab).");
      return true;
    }
    try {
      const up = protOn() ? { name: "(start image)", subfolder: "" } : (toast("Uploading image to ComfyUI…"), await uploadImage(blob, name));
      const pv = await smallPreview(blob).catch(() => null);
      const path = up.subfolder ? `${up.subfolder}/${up.name}` : up.name;
      adv.values = { ...(adv.values || {}) }; adv.i2i = { ...(adv.i2i || {}) };
      for (const k of keys) {
        adv.values[k] = path;
        if (protOn()) { C.fupBlobs.set(k, blob); C.i2iPv.set(k, pv?.data || ""); } C.fupGal?.delete(k);
        adv.i2i[k] = { name: up.name, subfolder: up.subfolder || "", preview: protOn() ? "" : pv?.data || "", w: pv?.w, h: pv?.h };
      }
      C.i2iPending = null;
      savePrefs(); if (C.panel) paintPanel();
      toast(ins.length > 1 ? `Image to image: on (${keys.map((k) => ins.find((x) => x.key === k).label).join(", ")})` : "Image to image: on");
      return true;
    } catch (e) { toast(e.message || String(e), true); return false; }
  }
  function clearAdvInit(key) {
    const adv = scope().advanced; if (!adv) return;
    const inp = K().imageInputs(adv.workflow, C.objInfo).find((x) => x.key === key);
    if (adv.i2i) delete adv.i2i[key];
    if (adv.values) { if (inp) adv.values[key] = inp.value; else delete adv.values[key]; }
    C.fupBlobs.delete(key); C.fupGal?.delete(key); C.i2iPv.delete(key);
    savePrefs(); if (C.panel) paintPanel();
  }
  function advI2iHtml(adv, fields) {
    const ins = K().imageInputs(adv.workflow, C.objInfo);
    const pend = C.i2iPending;
    const needMsg = ins.length && adv.i2iMsg && /^Pick a start image/.test(adv.i2iMsg) ? `<p class="msg error small cf-i2i-need">${esc(adv.i2iMsg)}</p>` : "";
    if (!ins.length) return adv.i2iMsg ? `<div class="cf-sec cf-adv-i2i"><div class="cf-sec-h">🖼 Image to image</div><p class="msg error small cf-i2i-none">${esc(adv.i2iMsg)}</p></div>` : `<div class="cf-sec cf-adv-i2i"><div class="cf-sec-h">🖼 Image to image</div><p class="muted small cf-i2i-none">This workflow has no image input (a Load Image node), so it can't use a start image.</p></div>`;
    const hide = vLocked();
    const rows = ins.map((x) => {
      const m = i2iOf(adv, x.key);
      const cur = adv.values?.[x.key] ?? x.value;
      const pick = `<label class="btn sm cf-upload">Choose image<input type="file" accept="image/*" data-i2i="${esc(x.key)}" hidden/></label>${galBtn(x.key)}`;
      const body = m ? `<div class="cf-init-row">${m.preview && !hide ? `<img src="${esc(m.preview)}" alt="Start image"/>` : ""}<div><div class="small">${esc(protOn() ? "Start image (kept in this tab)" : m.name)}${m.w ? ` · ${m.w}×${m.h}` : ""}</div><div class="row-btns">${pick}<button type="button" class="btn sm" data-p="i2iclear" data-k="${esc(x.key)}">Remove</button></div></div></div>`
        : `<div class="row-btns">${pick}<span class="muted small"> or press ↺ on any result · workflow's own: ${esc(cur || "none")}</span></div>`;
      return `<div class="cf-i2i-node" data-node="${esc(x.node)}">${ins.length > 1 ? `<div class="cf-l"><b>${esc(x.label)}</b> <span class="muted small">(node ${esc(x.node)})</span></div>` : ""}${body}</div>`;
    }).join("");
    const chooser = ins.length > 1 ? `<label class="cf-l">Send a start image (↺ on a result) to<select data-p="i2itarget"><option value="" ${!adv.i2iTarget ? "selected" : ""}>Ask each time…</option>${ins.map((x) => `<option value="${esc(x.key)}" ${adv.i2iTarget === x.key ? "selected" : ""}>${esc(x.label)} (node ${esc(x.node)})</option>`).join("")}</select></label>` : "";
    const pendHtml = pend ? `<div class="cf-i2i-pending"><p class="small">Which image input should get the start image?</p><div class="row-btns">${ins.map((x) => `<button type="button" class="btn sm" data-p="i2ipick" data-k="${esc(x.key)}">${esc(x.label)} (node ${esc(x.node)})</button>`).join("")}<button type="button" class="btn sm" data-p="i2ipick" data-k="*">All of them</button><button type="button" class="btn sm" data-p="i2icancel">Cancel</button></div></div>` : "";
    const dn = K().denoiseFields(adv.workflow, C.objInfo);
    // 1.7.33: steps may be edited through the workflow's own controls; use the values that will be sent.
    const eff = (() => { try { return K().applyFields(adv.workflow, K().sanitizeWorkflowValues(adv.workflow, adv.values || {}, C.objInfo).values, { randomizeSeeds: false, info: C.objInfo }).workflow; } catch { return adv.workflow; } })();
    const st = K().strengthSamplers(eff, C.objInfo);
    const dnHtml = dn.length ? dn.map((f) => { const v = Number(adv.values?.[f.key] ?? f.value); return `<label class="cf-l">${/^denoise/i.test(f.label) ? "" : "Denoise · "}${esc(f.label)} <b class="cf-dn">${Number.isFinite(v) ? v.toFixed(2) : ""}</b><input class="cf-f-advdn" type="range" min="${esc(Math.max(0.01, f.min))}" max="${esc(f.max)}" step="${esc(f.step)}" data-fk="${esc(f.key)}" value="${esc(v)}"/></label>`; }).join("")
      : st.length ? "" : `<p class="muted small">This workflow has no editable denoise (it's fixed in the workflow or set by a node this site can't edit).</p>`;
    const stHtml = st.map((sm) => {
      const saved = adv.strength?.[sm.node];
      const cur = saved !== undefined && saved !== "" && Number.isFinite(Number(saved)) ? Number(saved) : null;
      const steps = sm.steps;
      const start = cur !== null && steps ? K().startStepFor(steps, cur) : sm.start;
      const shown = cur !== null ? cur : steps ? K().strengthFor(steps, sm.start) : 1;
      const imgLabel = ins.find((x) => x.node === sm.image)?.label || "start image";
      return `<label class="cf-l cf-i2i-strength">Strength (how much to change the ${esc(imgLabel)}) <b class="cf-st">${shown.toFixed(2)}</b><input class="cf-f-strength" type="range" min="0.05" max="1" step="0.01" data-st="${esc(sm.node)}" value="${esc(shown)}"/></label>
        <p class="muted small cf-st-info" data-stinfo="${esc(sm.node)}">${esc(sm.label)} (node ${esc(sm.node)}) starts at step ${esc(start)}${steps ? ` of ${esc(steps)}` : ""}${cur === null ? " (workflow's own setting)" : ""}.${steps === 1 ? " This sampler has only 1 step, so it always starts at step 0 and strength can't change it. Raise Steps to use lower strengths." : ""}${sm.addNoise === "disable" && cur !== null ? "" : ""}</p>`;
    }).join("");
    return `<div class="cf-sec cf-adv-i2i"><div class="cf-sec-h">🖼 Image to image</div>${needMsg}${pendHtml}${rows}${chooser}${dnHtml}${stHtml}</div>`;
  }


  // ---------- 2.2.0: pick a start image from the Gallery ----------
  // Every img2img box gets "Choose image" (local file) and "Gallery" (in-page picker). A gallery pick asks the helper
  // (2.2.0+) to copy the picture into ComfyUI's input folder on the PC, so it isn't downloaded and re-uploaded.
  C.initGal = null; C.fupGal = C.fupGal || new Map();
  const galBtn = (key) => '<button type="button" class="btn sm cf-gal-pick" data-p="galpick"' + (key ? ' data-k="' + esc(key) + '"' : '') + ' title="Use a picture from your Gallery">🖼 Gallery</button>';
  async function galleryToInput(im) {
    const body = im.vault ? { vault: im.vault } : { filename: im.filename, subfolder: im.subfolder || "", type: im.type || "output" };
    const r = await fetch(base() + "/api/comfyui/gallery-input", { method: "POST", headers: { Authorization: "Bearer " + tok(), "Content-Type": "application/json", ...(C.vsess ? { "X-LMW-Vault": C.vsess } : {}) }, body: JSON.stringify(body) });
    if (r.status === 404 && !((await r.clone().json().catch(() => ({}))) || {}).missing) return null; // older helper: fall back
    const j = await r.json().catch(() => null);
    if (r.status === 423 || j?.locked) { onLocked?.(); throw Object.assign(new Error("Locked. Unlock the gallery with your password."), { locked: true }); }
    if (!r.ok || !j?.name) throw new Error((j && j.error) || "The helper couldn't use that gallery image (" + r.status + ")");
    return j;
  }
  async function galleryBlob(im) {
    const u = await imageUrl(im, "full");
    return (await fetch(u)).blob();
  }
  async function thumbData(im) {
    try { const u = await imageUrl(im, true); const b = await (await fetch(u)).blob(); return await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result)); fr.onerror = () => res(""); fr.readAsDataURL(b); }); } catch { return ""; }
  }
  async function applyGalleryPick(im, label, target) {
    if (vLocked()) { toast("Unlock the gallery first.", true); return; }
    toast("Using the gallery image…");
    let up = null, blob = null;
    try { up = await galleryToInput(im); } catch (e) { if (e.locked) { toast(e.message, true); return; } if (!/helper can't|404/.test(e.message)) { /* try fallback below */ } }
    if (!up) { try { blob = await galleryBlob(im); } catch (e) { toast(e.message || String(e), true); return; } }
    const pv = vLocked() ? "" : await thumbData(im);
    const name = label || "Gallery image";
    if (advOn() && (!target || target === "init")) { const ins0 = K().imageInputs(scope().advanced.workflow, C.objInfo); if (ins0.length === 1) target = ins0[0].key; else { if (!blob) blob = await galleryBlob(im).catch(() => null); if (blob) return setAdvInit(blob, name); toast("Couldn't load that gallery image.", true); return; } }
    if (target && target !== "init") {
      // Advanced LoadImage node
      if (!up && blob) return setAdvInit(blob, name, target);
      const P = scope(), adv = P.advanced;
      const path = up.subfolder ? up.subfolder + "/" + up.name : up.name;
      adv.values = { ...(adv.values || {}) }; adv.i2i = { ...(adv.i2i || {}) };
      adv.values[target] = path;
      adv.i2i[target] = { name: name, subfolder: "", preview: protOn() ? "" : pv, gal: true };
      if (protOn()) { C.fupGal.set(target, im); C.fupBlobs.delete(target); C.i2iPv.set(target, pv || ""); if (pv) adv.i2i[target].preview = ""; }
      delete adv.i2iMsg;
      savePrefs(); if (C.panel) paintPanel();
      toast("Image to image: on (from Gallery)");
      return;
    }
    if (advOn() && !(target === "init")) {
      if (!up && blob) return setAdvInit(blob, name);
      const ins = K().imageInputs(scope().advanced.workflow, C.objInfo);
      if (ins.length !== 1) { if (!blob) blob = await galleryBlob(im).catch(() => null); if (blob) return setAdvInit(blob, name); }
    }
    if (!up && blob) return setInit(blob, name);
    const p = scope().params;
    C.initBlob = null;
    C.initGal = protOn() ? im : null;
    p.init = { name: protOn() ? name : up.name, subfolder: protOn() ? "" : up.subfolder || "", preview: pv || "", gal: true, ...(protOn() ? {} : { uploaded: up.name }) };
    if (!protOn()) { p.init.name = up.name; }
    if (prefs().useAdvanced) prefs().useAdvanced = false;
    savePrefs(); if (C.panel) paintPanel();
    toast("Image to image: on (from Gallery)");
  }
  let gpActive = 0;
  let gpCurrent = null;
  function closeGalPicker() {
    if (gpCurrent) { const c = gpCurrent; gpCurrent = null; c.dispose(); }
    document.querySelectorAll(".cf-galpick").forEach((ov) => ov.remove());
  }
  async function openGalPicker(target) {
    closeGalPicker();
    const prevFocus = document.activeElement;
    const ov = document.createElement("div");
    ov.className = "modal cf-galpick"; ov.setAttribute("role", "dialog"); ov.setAttribute("aria-modal", "true"); ov.setAttribute("aria-label", "Pick a Gallery image");
    ov.innerHTML = '<div class="modal-card cf-galpick-card"><div class="cf-galpick-head"><h2>Gallery</h2><button type="button" class="btn sm cf-galpick-all" data-gp="loadall" hidden>Load all</button><button type="button" class="icon-btn" data-gp="close" aria-label="Close">✕</button></div><input type="search" class="cf-galpick-q" placeholder="Search prompts…" aria-label="Search gallery" /><div class="cf-galpick-note muted small"></div><div class="cf-galpick-grid" tabindex="0"></div><div class="cf-galpick-foot"><button type="button" class="btn sm" data-gp="more" hidden>Load more</button></div></div>';
    document.body.appendChild(ov);
    const grid = ov.querySelector(".cf-galpick-grid"), note = ov.querySelector(".cf-galpick-note"), more = ov.querySelector('[data-gp="more"]'), q = ov.querySelector(".cf-galpick-q"), all = ov.querySelector('[data-gp="loadall"]');
    const PAGE = 18;
    let offset = 0, done = false, loading = false, items = [], buffer = [], seq = 0, failed = false, closed = false, wasLocked = vLocked(), qt = 0;
    const queue = new Set();
    const alive = () => !closed && ov.isConnected;
    const near = (tile) => {
      if (!alive() || !tile.isConnected) return false;
      const a = grid.getBoundingClientRect(), b = tile.getBoundingClientRect();
      return b.bottom >= a.top - 100 && b.top <= a.bottom + 100 && b.height > 0;
    };
    const held = (im) => ldHeld(im) && !ldCached(im) && !C.blobs.has(imKey(im) + "#picker");
    const io = "IntersectionObserver" in window ? new IntersectionObserver((ents) => {
      for (const e of ents) {
        const t = e.target;
        if (e.isIntersecting) queue.add(t);
        else queue.delete(t);
      }
      pump();
    }, { root: grid, rootMargin: "100px 0px" }) : null;

    const syncAll = () => { all.hidden = vLocked() || !grid.querySelector(".cf-galpick-cell.ld-held"); };
    function clearGrid() {
      io?.disconnect(); queue.clear();
      items = []; buffer = []; grid.replaceChildren(); grid.scrollTop = 0;
      syncAll();
    }
    function lockedView() {
      seq++; loading = false;
      clearGrid();
      wasLocked = true;
      more.hidden = true;
      q.value = "";
      note.innerHTML = '🔒 Privacy Lock is on and the gallery is locked. <button type="button" class="btn sm" data-gp="unlock">Unlock</button> to pick a gallery image.';
    }
    function pump() {
      for (const t of queue) {
        if (!alive() || vLocked()) { queue.clear(); return; }
        if (!t.isConnected) { queue.delete(t); continue; }
        if (!near(t)) { queue.delete(t); if (io) { io.unobserve(t); io.observe(t); } continue; }
        const it = t._gp;
        if (held(it.im)) { queue.delete(t); hold(t); continue; }
        if (gpActive >= 3) return;
        queue.delete(t);
        gpActive++;
        io?.unobserve(t);
        const my = seq, ep = openEpoch;
        (async () => {
          try {
            const u = await imageUrl(it.im, "picker");
            if (!alive() || my !== seq || !t.isConnected || vLocked() || ep !== openEpoch) return;
            const img = document.createElement("img");
            img.alt = ""; img.decoding = "async"; img.src = u;
            t.replaceChildren(img);
            t.classList.remove("missing");
          } catch (e) {
            if (alive() && my === seq && t.isConnected && !vLocked()) {
              t.classList.add("missing");
              const s = document.createElement("span"); s.className = "cf-galpick-miss";
              s.textContent = e?.locked ? "Locked" : "Unavailable";
              t.replaceChildren(s);
            }
          } finally {
            gpActive--;
            gpCurrent?.pump();
          }
        })();
      }
    }
    function observe(t) { if (io) io.observe(t); else if (near(t)) { queue.add(t); pump(); } }
    function hold(t) {
      const cell = t.parentElement;
      cell.classList.add("ld-held"); t.classList.add("ld-held");
      t.innerHTML = '<span class="cf-galpick-ph"></span>';
      if (!cell.querySelector(".cf-galpick-load")) {
        const b = document.createElement("button");
        b.type = "button"; b.className = "ld-btn cf-galpick-load"; b.dataset.gp = "load";
        b.textContent = "Load"; b.setAttribute("aria-label", "Load preview");
        b._gpTile = t;
        cell.appendChild(b);
      }
      syncAll();
    }
    function release(t) {
      t.parentElement?.classList.remove("ld-held"); t.classList.remove("ld-held");
      t.parentElement?.querySelector(".cf-galpick-load")?.remove();
      observe(t);
    }
    function render(it) {
      const idx = items.length; items.push(it);
      const cell = document.createElement("div"); cell.className = "cf-galpick-cell";
      const b = document.createElement("button");
      b.type = "button"; b.className = "cf-galpick-tile"; b.dataset.gp = "pick"; b.dataset.idx = String(idx);
      b._gp = it;
      const p = prm(it.g);
      b.title = String(p.hidden ? "Protected image" : p.positive || "Gallery image").slice(0, 80);
      b.setAttribute("aria-label", b.title);
      b.innerHTML = '<span class="cf-galpick-ph"></span>';
      cell.appendChild(b); grid.appendChild(cell);
      if (held(it.im)) hold(b); else observe(b);
    }
    async function load(reset) {
      if (!alive()) return;
      if (vLocked()) { lockedView(); return; }
      if (!reset && (loading || (done && !buffer.length))) return;
      if (reset) { seq++; offset = 0; done = false; clearGrid(); }
      const my = seq, ep = openEpoch;
      failed = false; note.textContent = "";
      let rendered = 0;
      loading = true;
      more.disabled = true;
      if (reset) grid.innerHTML = '<div class="muted small cf-galpick-empty" data-loading="1">Loading…</div>';
      try {
        // Skip runs of audio/video-only generations in small steps, yielding if there are many.
        let tries = 0;
        while (!buffer.length && !done && tries++ < 5) {
          let query = sb.from("comfy_generations").select(GEN_COLS.replace(",thumb", "")).order("created_at", { ascending: false }).order("id", { ascending: false }).range(offset, offset + PAGE - 1);
          const term = q.value.trim();
          if (term && !hidePrompts()) query = query.filter("params->>positive", "ilike", "%" + term.replace(/%/g, "\\%") + "%");
          const { data, error } = await query;
          if (!alive() || my !== seq) return;
          if (vLocked() || ep !== openEpoch) { if (vLocked()) lockedView(); else { loading = false; load(true); } return; }
          if (error) throw new Error(error.message);
          const rows = data || [];
          offset += rows.length;
          if (rows.length < PAGE) done = true;
          for (const row of rows) {
            const g = addGen(row);
            (g.images || []).forEach((im, i) => {
              if (!im || K().isAudioOutput(im) || K().isVideoOutput(im)) return;
              buffer.push({ g, im, i });
            });
          }
        }
        grid.querySelector("[data-loading]")?.remove();
        for (const it of buffer.splice(0, PAGE)) { rendered++; render(it); }
        if (!items.length && done) grid.innerHTML = '<div class="muted small cf-galpick-empty">No pictures in the Gallery yet.</div>';
      } catch (e) {
        if (!alive() || my !== seq) return;
        grid.querySelector("[data-loading]")?.remove();
        failed = true; note.textContent = e.message || String(e);
      } finally {
        if (alive() && my === seq) {
          loading = false; more.disabled = false;
          more.hidden = vLocked() || (done && !buffer.length);
          syncAll();
          // If the rendered items don't fill the grid (e.g. a tall screen), fill it gradually.
          if (!failed && rendered > 0 && !more.hidden && grid.scrollHeight <= grid.clientHeight + 2) setTimeout(() => { if (alive() && my === seq && !vLocked()) load(false); }, 0);
        }
      }
    }
    ov.addEventListener("click", async (e) => {
      if (e.target === ov) return closeGalPicker();
      const b = e.target.closest("[data-gp]"); if (!b) return;
      const a = b.dataset.gp;
      if (a === "close") return closeGalPicker();
      if (a === "unlock") { const ok = await openUnlock(); if (alive() && ok !== false && !vLocked() && wasLocked) { wasLocked = false; load(true); } return; }
      if (vLocked()) { lockedView(); return; }
      if (a === "more") return load(false);
      if (a === "load") {
        const t = b._gpTile; if (t) { ldAllow(t._gp.im); release(t); syncAll(); }
        return;
      }
      if (a === "loadall") {
        grid.querySelectorAll(".cf-galpick-tile.ld-held").forEach((t) => { ldAllow(t._gp.im); release(t); });
        syncAll(); return;
      }
      if (a === "pick") {
        const it = items[Number(b.dataset.idx)]; if (!it) return;
        closeGalPicker();
        const p = prm(it.g);
        const lbl = "Gallery · " + String(p.hidden ? "protected image" : p.positive || it.im.filename || "image").slice(0, 40);
        if (typeof target === "function") await target(it.im, lbl, it.g);
        else await applyGalleryPick(it.im, lbl, target);
      }
    });
    const onKey = (e) => {
      if (e.key !== "Escape" || C.unlockP || document.querySelector(".cf-modal-ov")) return;
      e.stopPropagation(); e.preventDefault(); closeGalPicker();
    };
    document.addEventListener("keydown", onKey, true);
    const checkScroll = () => {
      if (!io) grid.querySelectorAll(".cf-galpick-tile:not(.ld-held):not(.missing)").forEach((t) => { if (!t.querySelector("img") && near(t)) queue.add(t); });
      pump();
      if (!failed && grid.scrollTop + grid.clientHeight > grid.scrollHeight - 200) load(false);
    };
    gpCurrent = {
      dispose() {
        closed = true; seq++; clearTimeout(qt);
        io?.disconnect(); queue.clear(); items = []; buffer = [];
        document.removeEventListener("keydown", onKey, true);
        ov.remove();
        if (prevFocus?.isConnected && typeof prevFocus.focus === "function" && !(matchMedia("(max-width: 820px)").matches && prevFocus.matches?.("input, textarea, [contenteditable=true]"))) { try { prevFocus.focus({ preventScroll: true }); } catch {} }
      },
      pump,
      network() {
        if (vLocked()) return;
        for (const t of grid.querySelectorAll(".cf-galpick-tile")) {
          if (t.querySelector("img")) continue;
          if (held(t._gp.im)) {
            io?.unobserve(t); queue.delete(t);
            if (!t.classList.contains("ld-held")) hold(t);
          } else if (t.classList.contains("ld-held")) release(t);
        }
        syncAll();
      },
      privacy() {
        if (vLocked()) { if (!wasLocked || items.length) lockedView(); return; }
        if (wasLocked) { wasLocked = false; load(true); }
      },
    };
    q.addEventListener("input", () => { clearTimeout(qt); qt = setTimeout(() => load(true), 250); });
    grid.addEventListener("scroll", checkScroll, { passive: true });
    ov.querySelector(".cf-galpick-card").tabIndex = -1;
    ov.querySelector(".cf-galpick-card").focus({ preventScroll: true });
    load(true);
  }
  async function setInit(blob, name) {
    if (advOn()) return setAdvInit(blob, name);
    try {
      // Protected: keep the image in this tab only; it's uploaded fresh for each run and wiped after it.
      const up = protOn() ? { name: "(start image)", subfolder: "" } : (toast("Uploading image to ComfyUI…"), await uploadImage(blob, name));
      const pv = await smallPreview(blob).catch(() => null);
      C.initBlob = protOn() ? blob : null; C.initGal = null;
      const p = scope().params;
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
    // 2.0.4: ACE-Step 1.5 split files: the card names the diffusion model actually used, not the checkpoint slot.
    const mShown = (p.media === "music" && p.engine === "acestep15" || (!p.media && p.mode !== "advanced")) && p.loader === "split" && p.unet ? p.unet : p.ckpt;
    if (mShown) bits.push(String(mShown).replace(/\.(safetensors|ckpt|pt|gguf)$/i, ""));
    if (p.media === "video" && p.dualStage) bits.push("High/Low · split " + (p.splitUsed || K().dualSplitStep(p.steps || 20, p.splitStep || 0)) + "/" + (p.steps || 20) + (Number(p.shift) > 0 ? " · shift " + p.shift : ""));
    if (p.width && p.height && (!p.init || p.media === "video")) bits.push(`${p.width}×${p.height}`);
    if (p.frames) bits.push(`${p.frames}f`);
    if (p.fps) bits.push(`${p.fps} fps`);
    if (p.seconds) bits.push(`${p.seconds}s`);
    if (p.media === "music") bits.push(p.lyrics && String(p.lyrics).trim() ? "with lyrics" : "instrumental");
    if (p.init) bits.push(`img2img ${Number(p.denoise).toFixed(2)}`);
    if (p.steps) bits.push(`${p.steps} steps`);
    if (p.cfg != null) bits.push(`CFG ${p.cfg}`);
    if (p.sampler) bits.push(`${p.sampler}${p.scheduler ? "/" + p.scheduler : ""}`);
    if (p.batch > 1) bits.push(`×${p.batch}`);
    if (p.loras?.length) bits.push(p.loras.map((l) => `LoRA ${l.name.replace(/\.(safetensors|pt)$/i, "")} ${l.strength}`).join(", "));
    if (p.seed != null) bits.push(`seed ${p.seed}`);
    return bits.join(" · ");
  }
  const LCore = () => window.LMWLoraCore;
  const loraRow = (l) => ({ name: l.name, strength: Number(l.strength ?? 1), ...(l.stage === "high" || l.stage === "low" ? { stage: l.stage } : {}), ...(l.clipStrength != null && Number(l.clipStrength) !== Number(l.strength ?? 1) ? { clipStrength: Number(l.clipStrength) } : {}) });
  // What an Advanced run used for img2img, saved with the image so Reuse settings can restore it.
  function advI2iParams(adv, workflow) {
    const out = {};
    const imgs = {};
    for (const x of K().imageInputs(adv.workflow, C.objInfo)) {
      const m = i2iOf(adv, x.key); if (!m) continue;
      const sent = workflow?.[x.node]?.inputs?.image;
      imgs[x.key] = { name: typeof sent === "string" && !protOn() ? sent : protOn() ? "" : m.name, subfolder: protOn() ? "" : m.subfolder || "", preview: protOn() ? "" : m.preview || "", ...(m.w ? { w: m.w, h: m.h } : {}) };
    }
    if (Object.keys(imgs).length) out.advImages = imgs;
    const dn = {};
    for (const f of K().denoiseFields(adv.workflow, C.objInfo)) { const [nd, inp] = f.key.split("."); const v = workflow?.[nd]?.inputs?.[inp]; if (typeof v === "number") dn[f.key] = v; }
    if (Object.keys(dn).length) out.advDenoise = dn;
    return out;
  }
  function build(text) {
    const vid = isVideo(), mus = isMusic();
    const P = scope();
    if (P.useAdvanced && P.advanced?.workflow) {
      const adv = P.advanced;
      ensureObjectInfoNodes(adv.workflow); const fields = K().detectFields(adv.workflow, C.objInfo);
      const vals = K().sanitizeWorkflowValues(adv.workflow, adv.values || {}, C.objInfo).values;
      const pos = fields.find((f) => f.role === "positive") || fields.find((f) => f.kind === "text");
      // LoRAs from the library / Simple tab chained into the imported workflow, with their trigger words.
      const extra = adv.applyLoras ? (P.params.loras || []).filter((l) => l.name && l.on !== false) : [];
      if (extra.length) text = LCore().withTriggers(text, window.LMWLoras?.triggers?.() || []);
      if (pos) vals[pos.key] = text;
      let { workflow, usedSeeds } = K().applyFields(adv.workflow, vals, { randomizeSeeds: adv.seedMode !== "fixed", info: C.objInfo });
      if (extra.length) workflow = LCore().chainLoras(workflow, extra).workflow;
      const runSteps = K().stepValues(workflow, C.objInfo); // 1.7.39: before Strength may override a start step
      const usedStrength = adv.strength && typeof adv.strength === "object" ? K().applyStrengths(workflow, adv.strength, C.objInfo) : {};
      const sm = K().summarizeWorkflow(workflow);
      const seed = Object.values(usedSeeds)[0];
      const advMusic = {};
      if (mus || sm.lyrics || sm.seconds != null) {
        for (const f of fields) if (f.kind === "lyrics" || f.kind === "seconds" || f.kind === "lyrics_strength") {
          const [nd, inp] = f.key.split(".");
          if (workflow?.[nd]?.inputs?.[inp] !== undefined) advMusic[f.key] = workflow[nd].inputs[inp];
        }
      }
      return { workflow, params: { mode: "advanced", ...(mus ? { media: "music" } : vid ? { media: "video" } : {}), workflowName: adv.name || "", positive: text, negative: sm.negative, ...(sm.lyrics ? { lyrics: sm.lyrics } : {}), ...(sm.lyricsStrength != null ? { lyricsStrength: sm.lyricsStrength } : {}), ...(sm.seconds != null ? { seconds: sm.seconds } : {}), ...(Object.keys(advMusic).length ? { advMusic } : {}), ckpt: sm.ckpt, steps: sm.steps, cfg: sm.cfg, sampler: sm.sampler, scheduler: sm.scheduler, width: sm.width, height: sm.height, ...(sm.frames != null ? { frames: sm.frames } : {}), ...(sm.fps != null ? { fps: sm.fps } : {}), seed, seeds: usedSeeds, wfValues: K().primitiveValues(workflow, C.objInfo), ...(Object.keys(runSteps).length ? { advSteps: runSteps } : {}), ...advI2iParams(adv, workflow), ...(Object.keys(usedStrength).length ? { advStrength: Object.fromEntries(Object.keys(usedStrength).map((n) => [n, Number(adv.strength[n])])), advStartSteps: usedStrength } : {}), ...(extra.length ? { loras: extra.map(loraRow) } : {}) } };
    }
    if (mus) {
      const on = (P.params.loras || []).filter((l) => l.name && l.on !== false);
      if (on.length && LCore()) text = LCore().withTriggers(text, window.LMWLoras?.triggers?.() || []);
      const p = { ...P.params, positive: text, loras: on };
      const builtM = K().defaultMusicWorkflow({ ...p, seed: p.seedMode === "fixed" ? p.seed : -1 }, C.mobj, { ultra: isUltra() });
      const { workflow, seed, engine, saveNode } = builtM;
      const params = { mode: "simple", media: "music", engine, saveNode, positive: text, negative: p.negative, lyrics: p.lyrics || "", lyricsStrength: p.lyricsStrength, ckpt: p.ckpt, unet: p.unet, clip: p.clip, vae: p.vae, sampler: p.sampler, scheduler: p.scheduler, steps: p.steps, cfg: p.cfg, seconds: p.seconds, seed, seedMode: p.seedMode, loras: on.map(loraRow), ...(engine === "acestep15" ? { loader: K().ace15LoaderFor(p, C.mobj), clip2: p.clip2 || "", ...(builtM.dualStage ? { dualStage: true, unetLow: p.unetLow || "", ckptLow: p.ckptLow || "", splitStep: Number(p.splitStep) || 0, splitUsed: builtM.splitStep, cfgLow: Number(p.cfgLow) || 0 } : { dualStage: false }), bpm: p.bpm, timesignature: p.timesignature, language: p.language, keyscale: p.keyscale, generateAudioCodes: p.generateAudioCodes !== false, cfgScale: p.cfgScale, temperature: p.temperature, topP: p.topP, topK: p.topK, minP: p.minP, shift: p.shift } : {}) };
      return { workflow, params };
    }
    if (vid) {
      const on = (P.params.loras || []).filter((l) => l.name && l.on !== false);
      if (on.length && LCore()) text = LCore().withTriggers(text, window.LMWLoras?.triggers?.() || []);
      const p = { ...P.params, positive: text, loras: on };
      const builtV = K().defaultVideoWorkflow({ ...p, seed: p.seedMode === "fixed" ? p.seed : -1 }, C.vobj);
      const { workflow, seed, engine, saveNode } = builtV;
      const dualP = builtV.dualStage ? { dualStage: true, unetLow: p.unetLow || "", splitStep: Number(p.splitStep) || 0, splitUsed: builtV.splitStep, cfgLow: Number(p.cfgLow) || 0, shift: Number(p.shift) || 0 } : { dualStage: false };
      const params = { mode: "simple", media: "video", ...dualP, engine, saveNode, positive: text, negative: p.negative, ckpt: p.ckpt, unet: p.unet, clip: p.clip, vae: p.vae, adeModel: p.adeModel, sampler: p.sampler, scheduler: p.scheduler, steps: p.steps, cfg: p.cfg, width: p.width, height: p.height, frames: p.frames, fps: p.fps, seed, seedMode: p.seedMode, loras: on.map(loraRow), init: p.init ? { name: p.init.name, subfolder: p.init.subfolder, preview: p.init.preview } : null };
      return { workflow, params };
    }
    const on = (P.params.loras || []).filter((l) => l.name && l.on !== false);
    if (on.length && LCore()) text = LCore().withTriggers(text, window.LMWLoras?.triggers?.() || []);
    const p = { ...P.params, positive: text, loras: on };
    const splitImg = imgSplitOn(P.params);
    const { workflow, seed } = K().defaultWorkflow({ ...p, loader: splitImg ? "split" : p.loader === "ckpt" ? "ckpt" : p.ckpt ? "ckpt" : p.loader, seed: p.seedMode === "fixed" ? p.seed : -1 }, splitImg ? C.obj : null);
    const splitP = splitImg ? { loader: "split", unet: p.unet || "", weightDtype: p.weightDtype || "default", clip: p.clip || "", clip2: p.clip2 || "", clipType: p.clipType || "", clipTypeUsed: K().imageClipTypeFor(p, C.obj), vae: p.vae || "" } : { loader: "ckpt" };
    const params = { mode: "simple", ...splitP, positive: text, negative: p.negative, ckpt: splitImg ? "" : p.ckpt, sampler: p.sampler, scheduler: p.scheduler, steps: p.steps, cfg: p.cfg, width: p.width, height: p.height, batch: p.batch, seed, seedMode: p.seedMode, loras: on.map(loraRow), denoise: p.denoise, init: p.init ? { name: p.init.name, subfolder: p.init.subfolder, preview: p.init.preview } : null };
    if (!params.init) delete params.denoise;
    return { workflow, params };
  }
  async function submit(text, opts = {}) {
    try { return await submitNow(text, opts); }
    catch (e) { console.warn("ComfyUI send:", e); toast("Couldn't send to ComfyUI: " + (e?.message || e), true); return false; }
  }
  // Before an Advanced run: a protected start image must still be in this tab, and an unprotected one restored by Reuse
  // must still be in ComfyUI's input folder. Otherwise say so instead of letting ComfyUI refuse the prompt.
  async function advI2iCheck() {
    const adv = scope().advanced;
    {
      // 1.7.33: an image input with no file (LoadImage exported with nothing selected, and no start image picked) would make ComfyUI reject the prompt.
      let eff = null;
      try { eff = K().applyFields(adv.workflow, K().sanitizeWorkflowValues(adv.workflow, adv.values || {}, C.objInfo).values, { randomizeSeeds: false, info: C.objInfo }).workflow; } catch {}
      const empty = eff ? K().emptyImageInputs(eff, C.objInfo).filter((x) => !(protOn() && (C.fupBlobs.get(x.key) || C.fupGal?.get(x.key)))) : [];
      if (empty.length) {
        const msg = `Pick a start image for ${empty.map((x) => x.label + " (node " + x.node + ")").join(", ")} first. This workflow's Load Image has no image, so ComfyUI would refuse the prompt.`;
        adv.i2iMsg = msg; savePrefs(); openPanel("advanced"); paintPanel(); toast(msg, true); return true;
      }
      if (adv.i2iMsg && /^Pick a start image/.test(adv.i2iMsg)) { delete adv.i2iMsg; savePrefs(); }
    }
    const ins = K().imageInputs(adv.workflow, C.objInfo);
    const i2i = adv.i2i || {};
    for (const x of ins) {
      const m = i2i[x.key]; if (!m) continue;
      if (protOn()) {
        if (!C.fupBlobs.get(x.key) && !C.fupGal?.get(x.key)) { clearAdvInit(x.key); toast(`Pick the start image for ${x.label} again (protected start images are removed from the PC after each run).`, true); return true; }
        continue;
      }
      const path = String(adv.values?.[x.key] ?? "");
      if (!path) continue;
      const i = path.lastIndexOf("/");
      const filename = m.subfolder ? path.slice(m.subfolder.length + 1) : path;
      let gone = false;
      try { gone = (await cfetch("/view?" + new URLSearchParams({ filename, subfolder: m.subfolder || "", type: "input" }), { method: "HEAD", timeout: 8000 })).status === 404; } catch {}
      if (gone) { clearAdvInit(x.key); toast(`The start image for ${x.label} is no longer in ComfyUI's input folder, so it was removed. Pick it again to use img2img.`, true); return true; }
    }
    return false;
  }
  async function submitNow(text, opts = {}) {
    if (!base()) { toast("Connect the rig helper first (Settings)", true); L.openSettings(); return false; }
    // The helper can't be reached (or earlier prompts are still waiting): keep the prompt and send it when it's back.
    // The settings in use at that moment are the ones it runs with.
    const OB = window.LMWOutbox, here = C.conv?.id || null;
    if (!opts.fromQueue && OB && (OB.pending(here, "comfy") || !(await OB.probe()))) { OB.holdComfy(text, here, C.pane); return true; }
    let info = await probe(true);
    if (!info?.ok && C.infoKind !== "old" && window.LMWGpu) {
      // ComfyUI is off: start it when the helper manages it (setting: start when I make an image), then carry on.
      if (await window.LMWGpu?.ensureStarted?.()) info = await probe(true);
    }
    if (!info?.ok) { toast(C.infoKind === "old" ? "Restart the helper to version 1.3.0 for ComfyUI" : "ComfyUI isn't reachable. See the steps on screen.", true); paintEmpty(true); return false; }
    await loadObjectInfo();
    const vid = isVideo(), mus = isMusic();
    const P = scope();
    if (!(P.useAdvanced && P.advanced?.workflow)) {
      if (mus) {
        if (!C.mobj?.ready) {
          const miss = C.mobj?.missing?.length ? "Missing: " + C.mobj.missing.join(" and ") + "." : "No supported Simple music nodes detected.";
          toast("Simple music mode needs " + miss + " Import a ComfyUI song workflow JSON in Settings → Advanced.", true);
          openPanel("simple");
          return false;
        }
        const fix = K().sanitizeMusicParams(P.params, C.mobj, K().DEFAULT_MUSIC_PARAMS);
        if (fix.notes.length) { Object.assign(P.params, fix.params); savePrefs(); toast(fix.notes.join(" "), true); }
      } else if (vid) {
        if (!C.vobj?.ready) {
          const miss = C.vobj?.missing?.length ? "Missing: " + C.vobj.missing.join(" and ") + "." : "No supported Simple video nodes detected.";
          toast("Simple video mode needs " + miss + " Import a ComfyUI video workflow JSON in Settings → Advanced.", true);
          openPanel("simple");
          return false;
        }
        const fix = K().sanitizeVideoParams(P.params, C.vobj, K().DEFAULT_VIDEO_PARAMS);
        if (fix.notes.length) { Object.assign(P.params, fix.params); savePrefs(); toast(fix.notes.join(" "), true); }
        const eng = (C.vobj.engines || []).find((e) => e.id === P.params.engine);
        if (eng?.requiresInit && !P.params.init) { toast("SVD requires a start image (I2V). Upload one in Settings → Simple.", true); openPanel("simple"); return false; }
      } else if (C.obj) {
        // Values restored from an older image (Reuse settings) can name a model, sampler or LoRA this ComfyUI no longer has: swap them now and say so.
        const fix = K().sanitizeParams(P.params, C.obj, K().DEFAULT_PARAMS);
        if (fix.notes.length) { Object.assign(P.params, fix.params); savePrefs(); toast(fix.notes.join(" "), true); }
      }
    }
    if (!(P.useAdvanced && P.advanced?.workflow) && !protOn() && !opts.built && P.params.init?.name) {
      // A start image restored by Reuse settings may have been cleaned out of ComfyUI's input folder since: ComfyUI would refuse the prompt.
      let gone = false;
      try { gone = (await cfetch("/view?" + new URLSearchParams({ filename: P.params.init.name, subfolder: P.params.init.subfolder || "", type: "input" }), { method: "HEAD", timeout: 8000 })).status === 404; } catch {}
      if (gone) { P.params.init = null; savePrefs(); toast("The start image is no longer in ComfyUI's input folder, so it was removed. Pick it again to use it.", true); }
    }
    if (advOn() && !opts.built) {
      const bad = await advI2iCheck();
      if (bad) return false;
    }
    // 2.0.5: only Simple Image needs this check. Music used to reach it too, and split-file music/ACE-Step 1.5 with no checkpoints was refused.
    if (!vid && !mus && !(P.useAdvanced && P.advanced?.workflow)) {
      const ip = P.params;
      if (imgSplitOn(ip)) {
        const miss = !ip.unet ? "a diffusion model (ComfyUI/models/diffusion_models)" : !ip.clip ? "a text encoder (ComfyUI/models/text_encoders)" : !ip.vae ? "a VAE (ComfyUI/models/vae)" : "";
        if (miss) { toast("Split files needs " + miss + ". Pick it in ⚙ Settings → Simple, or press ↻ there after adding the file.", true); openPanel("simple"); return false; }
      } else if (!ip.ckpt) {
        if (C.obj && !C.obj.checkpoints.length && !K().imageSplitAvailable(C.obj)) toast("ComfyUI has no image models. Put a checkpoint in ComfyUI/models/checkpoints or a diffusion model in ComfyUI/models/diffusion_models (with its text encoder and VAE) and press ↻ in ⚙ Settings.", true);
        else toast("ComfyUI has no checkpoints. Put a model in ComfyUI/models/checkpoints and press ↻ in ⚙ Settings.", true);
        return false;
      }
    }
    if (protOn()) {
      // Protected inputs are wiped after each prompt, so upload the start image(s) fresh for every run.
      try {
        if (!P.useAdvanced && P.params.init) {
          if (!C.initBlob && C.initGal) { const up0 = (await galleryToInput(C.initGal)) || (await uploadImage(await galleryBlob(C.initGal), "init.png")); P.params.init = { ...P.params.init, name: up0.name, subfolder: up0.subfolder || "" }; }
          else {
          if (!C.initBlob) { P.params.init = null; savePrefs(); toast("Pick the start image again (protected start images are removed from the PC after each run).", true); return false; }
          const up = await uploadImage(C.initBlob, "init.png"); P.params.init = { ...P.params.init, name: up.name, subfolder: up.subfolder || "" };
          }
        }
        if (P.useAdvanced && P.advanced) {
          const imgKeys = new Set(K().imageInputs(P.advanced.workflow, C.objInfo).map((x) => x.key));
          const audKeys = new Set(K().audioInputs(P.advanced.workflow, C.objInfo).map((x) => x.key));
          for (const [k, im] of C.fupGal || []) {
            if (!imgKeys.has(k) || C.fupBlobs.get(k)) continue;
            const up = (await galleryToInput(im)) || (await uploadImage(await galleryBlob(im), "init.png"));
            P.advanced.values = { ...(P.advanced.values || {}), [k]: up.subfolder ? up.subfolder + "/" + up.name : up.name };
          }
          for (const [k, b] of C.fupBlobs) {
            if (imgKeys.has(k)) { const up = await uploadImage(b, b.name || "init.png"); P.advanced.values = { ...(P.advanced.values || {}), [k]: up.subfolder ? `${up.subfolder}/${up.name}` : up.name }; }
            else if (audKeys.has(k)) { const up = await uploadAudio(b, b.name || "audio.wav"); P.advanced.values = { ...(P.advanced.values || {}), [k]: up.subfolder ? `${up.subfolder}/${up.name}` : up.name }; }
          }
        }
      } catch (e) { toast(e.message || String(e), true); return false; }
    }
    if (!opts.built && P.params.loras?.some((l) => l.name)) await window.LMWLoras?.ensure?.();
    let built;
    try { built = opts.built || build(text); } catch (e) { toast(e.message || String(e), true); return false; }
    let rowParams = built.params, rowWf = built.workflow;
    if (protOn()) rowParams = { ...rowParams, init: stripInit(rowParams.init) };
    if (hidePrompts()) { try { rowParams = await sealParams(rowParams, built.workflow); rowWf = null; } catch (e) { toast("Couldn't hide the prompt: " + (e.message || e), true); return false; } }
    let convId = state.currentId;
    if (!convId || L.convMode(state.conversations.find((c) => c.id === convId)) !== state.mode) {
      try {
        const c = await L.createConversation(hidePrompts() ? (mus ? "Private song" : vid ? "Private video" : "Private image") : text.replace(/\s+/g, " ").slice(0, 60) || (mus ? "Song" : vid ? "Video" : "Image"), mus ? "comfy:music" : vid ? "comfy:video" : (state.model || null), "comfy");
        convId = c.id; state.currentId = c.id;
        C.conv = c; runFor(c.id).pane = C.pane;
        L.renderSidebar();
      } catch (e) { toast(e.message || String(e), true); return false; }
    }
    await waitWs(2500);
    const { data: row, error } = await sb.from("comfy_generations").insert({ conversation_id: convId, client_id: clientId, status: "queued", params: rowParams, workflow: rowWf }).select().single();
    if (error) { toast(error.message, true); return false; }
    const g = addGen(row);
    if (!g.workflow) g.workflow = built.workflow;
    if (rowParams.sealed) C.open.set(g.id, { positive: built.params.positive || "", negative: built.params.negative || "" });
    if (protOn() && built.params.init?.preview) g.initPreview = built.params.init.preview;
    if (protOn() && built.params.mode === "advanced") { const k = Object.keys(built.params.advImages || {}).find((k) => C.i2iPv.get(k)); if (k) g.advInitPreview = C.i2iPv.get(k); }
    if (C.conv?.id === convId) { hideEmptyCard(); C.pane.appendChild(cardEl(g)); scrollEnd(); }
    galNotify(g);
    startRun(g);
    // The same prompt + seed + settings sent twice (Reuse settings keeps the seed) would be skipped by ComfyUI's cache and make no new image: give the repeat's file its own name so the save step runs again (the sampler stays cached, so it is quick).
    try {
      const sig = JSON.stringify(built.workflow), seen = (C.sentSigs ||= new Set());
      if (seen.has(sig)) K().bustOutputPrefixes(built.workflow, Date.now().toString(36));
      if (seen.size > 60) seen.clear(); seen.add(sig);
    } catch {}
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
      if (built.params.loras?.length) window.LMWLoras?.used?.(built.params.loras.map((l) => l.name));
      refreshQueueSoon();
    } catch (e) {
      const msg = e.body ? K().errorText(e.body) : e.name === "AbortError" ? "ComfyUI didn't answer within 30 seconds." : e.message || String(e);
      g.status = "queued"; // let finish() record it
      await finish(g, { status: "error", error: msg, force: true });
      toast("ComfyUI didn't take the prompt: " + msg, true);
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
    const { data, error } = await sb.from("comfy_generations").select(ldOn() ? genCols(",workflow") : "*").in("status", PENDING).order("created_at").limit(100);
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
  const scrollEnd = (pin = false) => { if (pin && C.pane) L.pinBottom?.(C.pane); else if (L.jumpToBottom) L.jumpToBottom({ instant: true }); else { const b = $("#messages"); b.scrollTop = b.scrollHeight; } };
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
      <p class="muted small">Describe ${isMusic() ? "a song or music style below and press 🎵" : isVideo() ? "a video below and press 🎬" : "an image below and press 🎨"}. ${P.helper ? "✨ turns a short idea into a detailed prompt with your LM Studio model. " : ""}Jobs keep running in ComfyUI if you close this tab.</p></div>`;
  }
  function paintEmpty(force = false) {
    if (!C.pane || !C.pane.isConnected || !isComfyAny()) return;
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
    window.LMWOutbox?.decorate(pane, null, "comfy");
    probe();
  }
  const cfOlderLeft = new Map();
  const cfOlderCursor = new Map();
  const cfSeenIds = new Map();
  let cfOlderBusy = false;
  function cfPaintOlderBar() {
    if (!C.pane || !C.conv || !isComfyAny()) return;
    const left = cfOlderLeft.get(C.conv.id) || 0;
    const label = isMusic() ? "Load older tracks" : isVideo() ? "Load older videos" : "Load older images";
    L.chatView?.renderOlderBar(C.pane, left, label, () => cfLoadOlderChunk());
  }
  async function cfLoadOlderChunk() {
    const c = C.conv;
    if (!c || cfOlderBusy || !cfOlderLeft.get(c.id)) return;
    cfOlderBusy = true;
    const btn = C.pane?.querySelector(".older-btn");
    if (btn) { btn.disabled = true; btn.textContent = "Loading older items…"; }
    try {
      const seen = cfSeenIds.get(c.id) || new Set();
      const page = await L.chatView.fetchRecentPage(sb, {
        table: "comfy_generations",
        convId: c.id,
        columns: ldOn() ? genCols(",workflow") : "*",
        want: L.chatView.MSG_PAGE,
        before: cfOlderCursor.get(c.id) || null,
        seenIds: [...seen],
      });
      if (C.conv !== c) return;
      cfOlderLeft.set(c.id, page.left);
      if (page.oldest) cfOlderCursor.set(c.id, page.oldest);
      const add = page.rows.filter((r) => !seen.has(r.id));
      for (const r of add) seen.add(r.id);
      cfSeenIds.set(c.id, seen);
      ensureOpen(add.map((r) => addGen(r)));
      const snap = L.captureScroll?.();
      const barEl = C.pane.querySelector(":scope > .older-bar");
      const anchor = barEl ? barEl.nextSibling : C.pane.firstChild;
      for (const row of add) {
        const g = addGen(row);
        C.pane.insertBefore(cardEl(g), anchor);
      }
      cfPaintOlderBar();
      L.restoreScroll?.(snap);
    } catch (e) { toast(e.message || String(e), true); }
    finally { cfOlderBusy = false; cfPaintOlderBar(); }
  }
  L.chatView?.scroller?.onNearTop(() => {
    if (isComfyAny() && C.conv && cfOlderLeft.get(C.conv.id)) cfLoadOlderChunk();
  });

  async function open(c, pane, opts = {}) {
    C.conv = c; C.pane = pane;
    pane.classList.add("comfy-pane"); wirePane(pane);
    $("#empty")?.classList.add("hidden");
    L.mountPane(pane);
    const r = C.runs.get(c.id); if (r) { r.pane = pane; r.unseen = false; }
    pane.innerHTML = `<div class="cf-loading"><div class="spinner"></div></div>`;
    probe();
    let rows = [], left = 0, oldest = null;
    try {
      if (L.chatView && !opts.highlight) {
        const page = await L.chatView.fetchRecentPage(sb, {
          table: "comfy_generations",
          convId: c.id,
          columns: ldOn() ? genCols(",workflow") : "*",
          want: L.chatView.MSG_PAGE,
        });
        rows = page.rows; left = page.left; oldest = page.oldest;
      } else {
        const { data, error } = await sb.from("comfy_generations").select(ldOn() ? genCols(",workflow") : "*").eq("conversation_id", c.id).order("created_at");
        if (error) throw new Error(error.message);
        rows = data || [];
      }
    } catch (err) {
      if (C.conv !== c || C.pane !== pane) return;
      pane.innerHTML = `<div class="msg error">${esc(err.message || String(err))}</div>`;
      return;
    }
    if (C.conv !== c || C.pane !== pane) return;
    cfOlderLeft.set(c.id, left);
    if (oldest) cfOlderCursor.set(c.id, oldest);
    cfSeenIds.set(c.id, new Set(rows.map((x) => x.id).filter(Boolean)));
    pane.replaceChildren();
    ensureOpen(rows.map((r) => addGen(r)));
    for (const row of rows) { const g = addGen(row); pane.appendChild(cardEl(g)); if (PENDING.includes(g.status) && g.prompt_id && !L.isActive(C.runs.get(c.id))) { startRun(g); checkHistory(g); } }
    if (!rows.length) paintEmpty(true);
    else if (C.info && !C.info.ok) paintEmpty(true);
    window.LMWOutbox?.decorate(pane, c.id, "comfy");
    cfPaintOlderBar();
    if (opts.highlight) {
      const el = pane.querySelector(`.cf-card[data-id="${opts.highlight}"]`);
      if (el) { el.scrollIntoView({ block: "center" }); el.classList.add("cf-flash"); }
      else scrollEnd(true);
    } else scrollEnd(true);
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
    const dupStep = g.live.stepPreview && (g.live.produced || []).length; // 2.0.3: already shown in the strip below
    if (g.live.preview && !ldOn() && !vLocked() && !dupStep) { pv.src = g.live.preview; pv.classList.remove("hidden"); }
    else if (pv) { pv.removeAttribute("src"); pv.classList.add("hidden"); }
    galPaintTile(g);
  }
  // 2.0.3: the images a card shows: finished results, or (while running) the images produced so far.
  function shownImages(g) {
    if (PENDING.includes(g.status)) return vLocked() ? [] : (g.live.produced || []).filter((im) => !protOn() || im.vault);
    return g.images || [];
  }
  function paintCard(g) {
    const el = g.el;
    if (!el || !el.isConnected && el.parentNode) return;
    const p = prm(g);
    const pending = PENDING.includes(g.status);
    // 2.0.3: while running, show the images produced so far (first-produced order) under the progress bar.
    const mid = pending && !vLocked() ? (g.live.produced || []).filter((im) => !protOn() || im.vault) : [];
    const imgs = pending ? mid : (g.images || []);
    const locked = vLocked() && (pending ? (g.live.produced || []).length > 0 : imgs.length > 0) && !pending ? true : (vLocked() && imgs.length > 0);
    const lockedPending = pending && vLocked() && (g.live.produced || []).length > 0;
    const initPv = vLocked() || ldOn() ? "" : p.init?.preview || g.initPreview || (p.advImages && typeof p.advImages === "object" ? Object.values(p.advImages).find((m) => m?.preview)?.preview || "" : "") || g.advInitPreview || "";
    const wasConnected = el.isConnected;
    const prevStrip = el.querySelector(".cf-images.cf-strip");
    const prevStripX = prevStrip ? prevStrip.scrollLeft : 0;
    const prevLyricsOpen = !!el.querySelector(".cf-audio-lyrics")?.open;
    const paintBody = () => {
    el.dataset.status = g.status;
    el.innerHTML = `
      <div class="cf-head"><div class="cf-prompt${p.hidden ? " cf-hidden-prompt" : ""}">${p.hidden ? "🔒 Prompt hidden" + (vLocked() ? " · unlock to see it" : "") : esc(p.positive || "")}</div>${initPv ? `<img class="cf-init" alt="Start image" title="Image to image" src="${esc(initPv)}"/>` : ""}</div>
      <div class="cf-params muted">${esc(summaryOf(p))}</div>
      ${pending ? `<div class="cf-live"><div class="cf-live-row"><span class="spinner sm"></span><span class="cf-live-label"></span><button type="button" class="btn sm" data-a="interrupt">${g.status === "running" ? "Interrupt" : "Cancel"}</button></div><div class="cf-prog"><i></i></div><img class="cf-preview hidden" alt="Live preview"/></div>` : ""}
      ${g.status === "error" ? `<div class="msg error cf-err">${esc(g.error || "Something went wrong")}</div>` : ""}
      ${g.status === "interrupted" ? `<div class="cf-note muted">Stopped.</div>` : ""}
      ${lockedPending ? `<div class="cf-locked">${LOCK_SVG}<span>${(g.live.produced || []).length} protected ${(g.live.produced || []).length === 1 ? "image" : "images"} so far</span><button type="button" class="btn sm primary" data-a="unlock">Unlock</button></div>` : ""}
      ${locked ? `<div class="cf-locked">${LOCK_SVG}<span>${imgs.length} protected ${imgs.some((im) => K().isAudioOutput(im)) ? (imgs.length === 1 ? "audio" : "audio files") : imgs.some((im) => K().isVideoOutput(im)) ? (imgs.length === 1 ? "video" : "videos") : (imgs.length === 1 ? "image" : "images")}</span><button type="button" class="btn sm primary" data-a="unlock">Unlock</button></div>` : ""}
      ${imgs.length && !locked ? `<div class="cf-images n${Math.min(imgs.length, 4)}${imgs.length > 1 ? " cf-strip" : ""}${pending ? " cf-mid" : ""}" data-n="${imgs.length}">${imgs.map((im, i) => {
        const audOut = K().isAudioOutput(im);
        const vidOut = !audOut && K().isVideoOutput(im);
        const held = ldHeld(im) && !ldCached(im), ar = ldDims(im, g) || "1 / 1";
        if (audOut) {
          const size = ldSize(im, g), badge = audioFormatBadge(im), fname = im.filename || (badge + " audio");
          const dur = p.seconds ? `${p.seconds}s` : "";
          const lyr = !p.hidden && typeof p.lyrics === "string" && p.lyrics.trim() ? p.lyrics.trim() : "";
          return `<figure class="cf-fig is-audio${held ? " ld-held" : ""}" data-i="${i}">${held
            ? `<div class="cf-aud-ph"><span class="cf-aud-ph-ic" aria-hidden="true">🎵</span><span class="cf-aud-ph-meta"><span class="cf-audio-badge">${esc(badge)}</span> ${esc(fname)}${dur ? " · " + esc(dur) : ""}${size ? " · " + esc(size) : ""}</span><button type="button" class="ld-btn" data-ld="load" aria-label="Load audio${size ? " (" + size + ")" : ""}">Load audio</button></div>`
            : `<div class="cf-audio-head"><span class="cf-audio-badge">${esc(badge)}</span><span class="cf-audio-name" title="${esc(fname)}">${esc(fname)}</span>${dur ? `<span class="cf-audio-meta">${esc(dur)}</span>` : ""}${size ? `<span class="cf-audio-meta">${esc(size)}</span>` : ""}</div><audio class="cf-audio" controls preload="metadata" aria-label="${esc((p.positive || "Generated song").slice(0, 80))}"></audio>${lyr ? `<details class="cf-audio-lyrics"><summary>Lyrics</summary><pre>${esc(lyr)}</pre></details>` : ""}`}
            <div class="cf-img-acts"><button type="button" class="ma-btn" data-a="view" title="Open player">⤢</button><button type="button" class="ma-btn" data-a="download" title="Download">⤓</button></div></figure>`;
        }
        if (vidOut) {
          const size = ldSize(im, g), fname = im.filename || (K().mimeForOutput(im).replace("video/", "").toUpperCase() + " video");
          return `<figure class="cf-fig is-video${held ? " ld-held" : ""}" data-i="${i}">${held
            ? `<div class="cf-vid-ph"><span class="cf-vid-ph-ic" aria-hidden="true">🎬</span><span class="cf-vid-ph-meta">${esc(fname)}${size ? " · " + esc(size) : ""}</span><button type="button" class="ld-btn" data-ld="load" aria-label="Load video${size ? " (" + size + ")" : ""}">Load video</button></div>`
            : `<video class="cf-video" controls playsinline loop preload="metadata" aria-label="${esc((p.positive || "Generated video").slice(0, 80))}"></video>`}
            <div class="cf-img-acts"><button type="button" class="ma-btn" data-a="view" title="Open viewer">⤢</button><button type="button" class="ma-btn" data-a="download" title="Download">⤓</button></div></figure>`;
        }
        return `<figure class="cf-fig${held ? " ld-held" : ""}" data-i="${i}"><button type="button" class="cf-imgbtn" data-a="view" aria-label="Open image ${i + 1}"${ar ? ` style="aspect-ratio:${ar}"` : ""}><img alt="${esc((p.positive || "").slice(0, 80))}" ${!held && thumbOf(g) && i === 0 ? `src="${esc(thumbOf(g))}"` : ""}/></button>${held ? ldPhHtml(im, g, true, "chat") : ""}
        <div class="cf-img-acts">${isUltra() && previewsOn() && !C.blobs.has(imKey(im)) && !C.blobs.has(imKey(im) + "#pfull") ? `<button type="button" class="ma-btn cf-loadfull" data-a="loadfull" title="Load full resolution progressive image">Load full</button>` : ""}<button type="button" class="ma-btn" data-a="download" title="Download">⤓</button><button type="button" class="ma-btn" data-a="toimg2img" title="Use as start image (img2img)">↺</button></div></figure>`;
      }).join("")}</div>` : ""}
      ${pending ? "" : `<div class="cf-acts">
        ${p.seed != null ? `<button type="button" class="ma-btn" data-a="seed" title="Copy seed">🌱 ${esc(String(p.seed))}</button>` : ""}
        <button type="button" class="ma-btn" data-a="reuse" title="Load these settings and prompt">⟲ Reuse settings</button>
        <button type="button" class="ma-btn" data-a="again" title="Run again with a new seed">↻ Again</button>
        <button type="button" class="ma-btn" data-a="delete" title="Delete">🗑</button></div>`}`;
    if (pending) paintLive(g);
    // Full images & videos from ComfyUI (thumbnail from the database first for images).
    if (!locked) imgs.forEach((im, i) => {
      if (ldHeld(im) && !ldCached(im)) return;
      const audEl = el.querySelector(`.cf-fig[data-i="${i}"] audio`);
      if (audEl) {
        whenNear(audEl, () => imageUrl(im, "full").then((u) => { if (audEl.isConnected || !el.isConnected) audEl.src = u; }).catch((err) => {
          const fig = audEl.closest(".cf-fig");
          fig?.classList.add(err?.missing ? "missing" : "offline");
          if (err?.missing) fig.title = "Missing on PC";
        }));
        return;
      }
      const vidEl = el.querySelector(`.cf-fig[data-i="${i}"] video`);
      if (vidEl) {
        whenNear(vidEl, () => imageUrl(im, "full").then((u) => { if (vidEl.isConnected || !el.isConnected) vidEl.src = u; }).catch((err) => {
          const fig = vidEl.closest(".cf-fig");
          fig?.classList.add(err?.missing ? "missing" : "offline");
          if (err?.missing) fig.title = "Missing on PC";
        }));
        return;
      }
      const img = el.querySelector(`.cf-fig[data-i="${i}"] img`);
      if (!img) return;
      // Only images near the screen are fetched, progressively (blur-up -> crisp progressive JPEG).
      // 2.0.3: in a sideways strip, images to the right are clipped by the strip itself, so load them once the strip is near.
      whenNear(img.closest(".cf-images.cf-strip") || img, () => loadProgressiveImg(img, im, {
        checkAlive: () => img.isConnected || !el.isConnected,
        onErr: (err) => {
          const fig = img.closest(".cf-fig");
          fig?.classList.add(err?.missing ? "missing" : "offline");
          if (err?.missing) { img.alt = "Missing on PC"; if (fig) fig.title = "Missing on PC"; }
          else if (err?.locked) { img.alt = "Locked"; }
          else if (!img.getAttribute("src")) { img.alt = "Image not available (is ComfyUI running?)"; }
        },
      }));
    });
    if (prevStripX) { const ns = el.querySelector(".cf-images.cf-strip"); if (ns) ns.scrollLeft = prevStripX; }
    if (prevLyricsOpen) { const nl = el.querySelector(".cf-audio-lyrics"); if (nl) nl.open = true; }
    };
    if (wasConnected && L.withSteadyScroll) L.withSteadyScroll(paintBody);
    else paintBody();
    galPaintTile(g);
  }
  let nearObs = null; const nearFns = new WeakMap();
  function whenNear(el, fn) {
    if (!("IntersectionObserver" in window)) return fn();
    if (!nearObs) nearObs = new IntersectionObserver((ents) => { for (const e of ents) if (e.isIntersecting) { nearObs.unobserve(e.target); const fs = nearFns.get(e.target) || []; nearFns.delete(e.target); for (const f of fs) f?.(); } else if (!e.target.isConnected) { nearObs.unobserve(e.target); nearFns.delete(e.target); } }, { root: $("#messages") || null, rootMargin: "600px 0px" });
    // 2.0.3: several callbacks can wait on the same element (every image of a sideways strip waits on the strip).
    const fs = nearFns.get(el);
    if (fs) fs.push(fn); else { nearFns.set(el, [fn]); nearObs.observe(el); }
  }
  function genOf(target) { const id = target.closest(".cf-card")?.dataset.id; return id ? C.gens.get(id) : null; }
  function wirePane(pane) {
    if (pane._cfWired) return;
    pane._cfWired = true;
    pane.addEventListener("click", async (e) => {
      const ld = e.target.closest('[data-ld="load"]');
      const b = ld || e.target.closest("[data-a]");
      if (!b) return;
      if (ld) {
        const gl = genOf(ld), im0 = gl?.images?.[Number(ld.closest(".cf-fig")?.dataset.i || 0)];
        if (im0 && !vLocked()) { ldAllow(im0); paintCard(gl); ldSyncTiles(im0); }
        return;
      }
      const a = b.dataset.a, g = genOf(b);
      if (a === "settings") return L.openSettings();
      if (a === "probe") { C.info = null; paintEmpty(true); await probe(true); return paintEmpty(true); }
      if (a === "saveurl") return saveUrl(pane.querySelector(".cf-url").value);
      if (a === "unlock") return openUnlock();
      if (!g) return;
      const im = shownImages(g)[Number(b.closest(".cf-fig")?.dataset.i || 0)];
      if (a === "interrupt") cancelGen(g);
      else if (a === "seed") L.copyText(String(g.params.seed)).then((ok) => toast(ok ? "Seed copied" : "Couldn't copy", !ok));
      else if (a === "reuse") reuse(g);
      else if (a === "again") { const P = scope(), gp = prm(g); if (gp.hidden) return toast("Unlock first to run it again", true); if (gp.mode === "simple") { const keep = { ...P.params }; reuse(g, true); P.params.seedMode = "random"; await submit(gp.positive); P.params = keep; savePrefs(); } else await submit(gp.positive); }
      else if (a === "delete") delGen(g);
      else if (a === "download" && im) { try { const u = await imageUrl(im, "full"); const x = document.createElement("a"); x.href = u; x.download = downloadNameOf(im, g); document.body.appendChild(x); x.click(); x.remove(); } catch (err) { toast(err.message, true); } }
      else if (a === "toimg2img" && im) { try { const blob = await (await fetch(await imageUrl(im, "full"))).blob(); await setInit(blob, fileNameOf(im)); } catch (err) { toast(err.message, true); } }
      else if (a === "loadfull" && im) {
        if (vLocked()) return;
        const fig = b.closest(".cf-fig"), img = fig?.querySelector("img");
        b.disabled = true; b.textContent = "Loading…";
        try {
          const u = await imageUrl(im, previewsOn() ? "pfull" : "full");
          await preloadBlob(u);
          if (img && img.isConnected && !vLocked()) { img.classList.remove("cf-img-prog"); img.classList.add("cf-img-ready"); img.src = u; }
          b.remove();
        } catch (err) { b.disabled = false; b.textContent = "Load full"; toast(err.message || String(err), true); }
      }
      else if (a === "view" && im) { const k = Number(b.closest(".cf-fig").dataset.i); if (PENDING.includes(g.status)) openLightbox(g, k, { list: shownImages(g).map((im, j) => ({ g, i: j, im })) }); else lightbox(g, k); }
    });
  }
  // Reuse settings: loads a finished image's prompt and settings back into the composer. Everything is cleaned on the way in
  // (numbers, seed, dropdown names, LoRAs), anything this ComfyUI doesn't have is swapped for what it does and said so, and a
  // failure is shown instead of leaving a half-loaded form.
  function reuse(g, quiet = false) {
    try { reuseNow(g, quiet); }
    catch (err) { console.warn("Reuse settings:", err); if (!quiet) toast("Couldn't load these settings: " + (err?.message || err), true); }
  }
  function reuseNow(g, quiet) {
    const p = prm(g), mus = p.media === "music" || (typeof state !== "undefined" && state?.mode === "music"), vid = !mus && (p.media === "video" || (typeof state !== "undefined" && state?.mode === "video")), P = mus && prefs().music ? prefs().music : vid && prefs().video ? prefs().video : prefs();
    if (p.hidden && !quiet) { toast("Unlock first to reuse this prompt", true); openUnlock(); return; }
    const notes = [];
    const hasAdv = !!P.advanced?.workflow;
    // An imported-workflow image goes back to Advanced only when that same workflow is still loaded; otherwise its settings go into Simple.
    const advOk = p.mode === "advanced" && hasAdv && (!p.workflowName || !P.advanced.name || p.workflowName === P.advanced.name);
    if (advOk) {
      const keys = new Set(Object.keys(P.advanced.workflow || {}));
      const vals = { ...(P.advanced.values || {}) };
      for (const [k, v] of Object.entries(p.seeds || {})) if (keys.has(String(k).split(".")[0]) && Number.isFinite(Number(v)) && Number(v) >= 0) vals[k] = Number(v);
      // Integer/float primitive values the image used (1.7.31).
      const prim = new Set(K().detectFields(P.advanced.workflow, C.objInfo).filter((f) => f.prim).map((f) => f.key));
      for (const [k, v] of Object.entries(p.wfValues || {})) if (prim.has(k) && Number.isFinite(Number(v))) vals[k] = Number(v);
      // Start step / End at step the image used (1.7.39).
      const stf = new Set(K().detectFields(P.advanced.workflow, C.objInfo).filter((f) => K().isStepKind(f.kind)).map((f) => f.key));
      for (const [k, v] of Object.entries(p.advSteps || {})) if (stf.has(k) && Number.isFinite(Number(v))) vals[k] = Math.round(Number(v));
      Object.assign(vals, K().sanitizeWorkflowValues(P.advanced.workflow, vals, C.objInfo).values);
      // img2img (1.7.32): restore the start image(s) and denoise the image used.
      const ins = K().imageInputs(P.advanced.workflow, C.objInfo);
      const ai = p.advImages && typeof p.advImages === "object" ? p.advImages : {};
      const restored = {};
      for (const x of ins) {
        const m = ai[x.key];
        if (m && !protOn() && typeof m.name === "string" && m.name) { vals[x.key] = m.subfolder && !m.name.startsWith(m.subfolder + "/") ? `${m.subfolder}/${m.name}` : m.name; restored[x.key] = { name: m.name, subfolder: m.subfolder || "", preview: m.preview || "", w: m.w, h: m.h }; }
        else if (P.advanced.i2i?.[x.key] && !(protOn() && (C.fupBlobs.get(x.key) || C.fupGal?.get(x.key)))) { vals[x.key] = x.value; }
      }
      if (protOn() && Object.keys(ai).length) {
        // Protected start images are wiped after each run and never saved: keep the current one only if it's still in this tab.
        for (const x of ins) if (ai[x.key] && P.advanced.i2i?.[x.key] && C.fupBlobs.get(x.key)) restored[x.key] = P.advanced.i2i[x.key];
        if (Object.keys(ai).length !== Object.keys(restored).length) notes.push("Protected start images aren't kept, so pick the start image again for img2img.");
      } else if (Object.keys(ai).length && !Object.keys(restored).length) notes.push("The start image went to an image input this workflow doesn't have.");
      // nodes that had a start image before but not in this image: back to the workflow's own image
      for (const x of ins) if (P.advanced.i2i?.[x.key] && !restored[x.key]) { vals[x.key] = x.value; C.fupBlobs.delete(x.key); C.i2iPv.delete(x.key); }
      P.advanced.i2i = restored;
      {
        const sms = new Set(K().strengthSamplers(P.advanced.workflow, C.objInfo).map((x) => x.node));
        const rs = {};
        for (const [n, v] of Object.entries(p.advStrength || {})) if (sms.has(String(n)) && Number.isFinite(Number(v))) rs[n] = Math.max(0, Math.min(1, Number(v)));
        P.advanced.strength = rs;
      }
      const dnf = new Set(K().denoiseFields(P.advanced.workflow, C.objInfo).map((f) => f.key));
      for (const [k, v] of Object.entries(p.advDenoise || {})) if (dnf.has(k) && Number.isFinite(Number(v))) vals[k] = Number(v);
      if (p.advMusic && typeof p.advMusic === "object") {
        const mf = new Set(K().detectFields(P.advanced.workflow, C.objInfo).filter((f) => f.kind === "lyrics" || f.kind === "seconds" || f.kind === "lyrics_strength").map((f) => f.key));
        for (const [k, v] of Object.entries(p.advMusic)) if (mf.has(k)) vals[k] = v;
      }
      Object.assign(vals, K().sanitizeWorkflowValues(P.advanced.workflow, vals, C.objInfo).values);
      P.advanced.values = vals; P.advanced.seedMode = "fixed"; P.useAdvanced = true;
    } else {
      if (p.mode === "advanced") notes.push(hasAdv ? "It used a different imported workflow, so its settings went into Simple." : "It used an imported workflow that isn't loaded, so its settings went into Simple.");
      if (mus) {
        const s = K().sanitizeMusicParams({ ...p, dualStage: typeof p.dualStage === "boolean" ? (C.musicDualUnset = false, p.dualStage) : !!P.params.dualStage, seed: p.seed, seedMode: "fixed" }, C.mobj, P.params);
        Object.assign(P.params, s.params);
        if (s.params.seedMode !== "fixed") notes.push("This song has no saved seed, so the seed is random.");
        notes.push(...s.notes);
      } else if (vid) {
        const s = K().sanitizeVideoParams({ ...p, seed: p.seed, seedMode: "fixed" }, C.vobj, P.params);
        const keepInit = !protOn() && p.init && typeof p.init.name === "string" && p.init.name;
        Object.assign(P.params, s.params, { init: keepInit ? { name: p.init.name, subfolder: p.init.subfolder || "", preview: p.init.preview || "" } : null });
        if (s.params.seedMode !== "fixed") notes.push("This video has no saved seed, so the seed is random.");
        notes.push(...s.notes);
      } else {
        const s = K().sanitizeParams({ ...p, seed: p.seed, seedMode: "fixed" }, C.obj, P.params);
        const keepInit = !protOn() && p.init && typeof p.init.name === "string" && p.init.name;
        Object.assign(P.params, s.params, { init: keepInit ? { name: p.init.name, subfolder: p.init.subfolder || "", preview: p.init.preview || "" } : null });
        if (!keepInit) P.params.denoise = s.params.denoise;
        if (s.params.seedMode !== "fixed") notes.push("This image has no saved seed, so the seed is random.");
        notes.push(...s.notes);
      }
      P.useAdvanced = false;
    }
    if (!quiet) {
      const inp = $("#input"); inp.value = typeof p.positive === "string" ? p.positive : ""; L.autosize(); inp.focus();
      const ic = mus ? "🎵" : vid ? "🎬" : "🎨";
      toast(notes.length ? "Settings loaded. " + notes.join(" ") : advOk || P.params.seedMode === "fixed" ? `Settings loaded (seed fixed). Press ${ic} to run.` : `Settings loaded. Press ${ic} to run.`, notes.length > 0);
    }
    savePrefs(); if (C.panel) paintPanel();
  }
  async function delGen(g, opts = {}) {
    const vids = (g.images || []).filter((im) => im.vault).map((im) => im.vault);
    if (opts.confirm !== false && !(await lmwAsk(vids.length ? "Delete this generation? Its protected image files are deleted from the PC too." : "Delete this generation from the chat? (The files stay in ComfyUI's output folder.)", { ok: "Delete", danger: true }))) return false;
    if (vids.length) {
      if (vLocked() && !(await openUnlock())) return false;
      try { await vapi("/delete", { ids: vids }); } catch (e) { toast(e.message || String(e), true); return false; }
    }
    if (PENDING.includes(g.status)) await cancelGen(g);
    const { error } = await sb.from("comfy_generations").delete().eq("id", g.id);
    if (error) { toast(error.message, true); return false; }
    { const el = g.el; const snap = L.captureScroll?.(el);
      el?.remove(); if (snap) L.restoreScroll?.(snap); }
    C.gens.delete(g.id); if (g.prompt_id) C.byPrompt.delete(g.prompt_id);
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
  // 1.7.26: GPU numbers repaint the strip about once a second while an image is made; patch it in place (LMWUI.morph)
  // and hold the repaint while a finger is down, so a chip tapped mid-tick still opens.
  const setHtml = (node, html) => { if (window.LMWUI) window.LMWUI.morph(node, html); else node.innerHTML = html; };
  // 2.0.5: Simple Image uses split files (diffusion_models) when chosen, or automatically when ComfyUI has no checkpoints.
  const imgSplitOn = (p = prefs().params) => !!C.obj && K().imageLoaderFor(p, C.obj) === "split";
  function paintStrip() { if (window.LMWUI) window.LMWUI.defer("comfy-strip", paintStripNow); else paintStripNow(); }
  function paintStripNow() { L.syncAttachButton?.();
    const el = $("#comfy-strip");
    if (!el) return;
    if (!isComfyAny()) { el.innerHTML = ""; return; }
    const vid = isVideo(), mus = isMusic();
    const rootP = prefs(), P = scope(), p = P.params;
    const nq = [...C.gens.values()].filter((g) => PENDING.includes(g.status)).length;
    const chip = (a, html, title, cls = "") => `<button type="button" class="cf-chip ${cls}" data-a="${a}" title="${esc(title)}">${html}</button>`;
    const parts = [];
    if (P.useAdvanced && P.advanced?.workflow) {
      parts.push(chip("panel-advanced", `${mus ? "🎵" : vid ? "🎬" : "🧩"} ${esc(P.advanced.name || "Workflow")}`, "Imported workflow (Advanced)", "wide"));
      const used = K().imageInputs(P.advanced.workflow, C.objInfo).map((x) => i2iOf(P.advanced, x.key)).filter(Boolean);
      if (used.length && !vLocked()) parts.push(chip("panel-advanced", `${used[0].preview && !ldOn() ? `<img src="${esc(used[0].preview)}" alt=""/>` : "🖼"} ${vid ? "I2V" : "img2img"}${used.length > 1 ? ` ×${used.length}` : ""}`, vid ? "Start image (I2V)" : "Image to image (Advanced)"));
    }
    else if (mus) {
      const mo = C.mobj;
      const engObj = mo?.engines?.find((e) => e.id === p.engine);
      const modelLabel = !mo ? "Music…" : !mo.ready ? "Import workflow →" : engObj?.label || p.engine || "Music";
      parts.push(chip(mo && !mo.ready ? "panel-advanced" : "panel-simple", `🎵 ${esc(modelLabel)}`, "Music engine", "wide"));
      parts.push(chip("panel-simple", `⏱ ${p.seconds || 30}s`, "Song duration"));
      if (engObj?.id === "acestep15" && !(P.useAdvanced && P.advanced?.workflow)) parts.push(chip("panel-simple", `♩ ${esc(p.bpm ?? 120)} BPM · ${esc(p.keyscale || "E minor")}`, "ACE-Step 1.5 tempo and key"));
      if (engObj?.id === "acestep15" && p.dualStage && !(P.useAdvanced && P.advanced?.workflow)) parts.push(chip("panel-simple", `🎚 2-stage`, "High-Noise + Low-Noise is on (split " + K().musicDualSplitStep(p.steps, p.splitStep) + "/" + p.steps + ")"));
      parts.push(chip("panel-simple", p.lyrics && String(p.lyrics).trim() ? "📝 Lyrics" : "🎹 Instrumental", "Lyrics (click to edit)"));
      parts.push(chip("panel-steps", `${p.steps} steps · CFG ${p.cfg}`, "Steps and CFG"));
      parts.push(chip("panel-seed", p.seedMode === "fixed" ? `🌱 ${p.seed}` : "🎲 Random", "Seed"));
    }
    else if (vid) {
      const vo = C.vobj;
      const engObj = vo?.engines?.find((e) => e.id === p.engine);
      const modelLabel = !vo ? "Video…" : !vo.ready ? "Import workflow →" : engObj?.label || p.engine || "Video";
      parts.push(chip(vo && !vo.ready ? "panel-advanced" : "panel-simple", `🎬 ${esc(modelLabel)}`, "Video engine", "wide"));
      if (p.dualStage && !(P.useAdvanced && P.advanced?.workflow) && (!engObj || engObj.id === "wan" || engObj.id === "ltx")) parts.push(chip("panel-simple", `🎚 2-stage (split ${K().dualSplitStep(p.steps, p.splitStep)}/${p.steps})`, "High-Noise + Low-Noise is on"));
      parts.push(chip("panel-size", `⬚ ${p.width}×${p.height} · ${p.frames}f @ ${p.fps}fps`, "Size, frames and FPS"));
      parts.push(chip("panel-steps", `${p.steps} steps · CFG ${p.cfg}`, "Steps and CFG"));
      parts.push(chip("panel-seed", p.seedMode === "fixed" ? `🌱 ${p.seed}` : "🎲 Random", "Seed"));
      if (p.init) parts.push(chip("panel-img2img", `${p.init.preview && !vLocked() && !ldOn() ? `<img src="${esc(p.init.preview)}" alt=""/>` : "🖼"} I2V`, "Start image (I2V)"));
    }
    else {
      if (imgSplitOn(p)) parts.push(chip("panel-ckpt", `🖼 ${esc((p.unet || "Diffusion model…").replace(/\.(safetensors|ckpt|pt|gguf)$/i, ""))}`, "Diffusion model (split files)", "wide"));
      else parts.push(chip("panel-ckpt", `🖼 ${esc((p.ckpt || (C.obj ? "No checkpoint" : "Checkpoint…")).replace(/\.(safetensors|ckpt|pt)$/i, ""))}`, "Checkpoint", "wide"));
      parts.push(p.init ? chip("panel-img2img", `${p.init.preview && !vLocked() && !ldOn() ? `<img src="${esc(p.init.preview)}" alt=""/>` : "🖼"} img2img ${Number(p.denoise).toFixed(2)}`, "Image to image") : chip("panel-size", `⬚ ${p.width}×${p.height}`, "Size"));
      parts.push(chip("panel-steps", `${p.steps} steps · CFG ${p.cfg}`, "Steps and CFG"));
      parts.push(chip("panel-seed", p.seedMode === "fixed" ? `🌱 ${p.seed}` : "🎲 Random", "Seed"));
      if (p.batch > 1) parts.push(chip("panel-batch", `×${p.batch}`, "Batch"));
    }
    const trigChips = [];
    {
      const on = (p.loras || []).filter((l) => l.name && l.on !== false), LW = window.LMWLoras;
      const show = !(P.useAdvanced && P.advanced?.workflow) || P.advanced.applyLoras;
      const bad = show && LW ? on.some((l) => { const it = LW.byName(l.name); return it && LW.matchNote(it)?.cls === "bad"; }) : false;
      parts.push(chip("loras", show && on.length ? `${bad ? "⚠ " : "🧬 "}LoRA ×${on.length}` : "🧬 LoRAs", bad ? "A LoRA doesn't match your checkpoint. Open the LoRA library" : "LoRA library", bad ? "warn" : ""));
      if (show && on.length && LW) for (const t of LW.triggers()) trigChips.push(`<span class="cf-chip cf-trig" title="Trigger word for ${esc(t.lora)}, added to your prompt"><span>${esc(t.w)}</span><button type="button" data-a="trig" data-w="${esc(t.w)}" data-l="${esc(t.lora)}" aria-label="Don't add ${esc(t.w)}">✕</button></span>`);
    }
    if (vid || mus) parts.push(chip("ckpts", "📦 Models", "Browse and install checkpoints"));
    if (vid || mus) parts.push(chip("gallery", "🖼 Gallery", mus ? "Open music gallery" : "Open video gallery"));
    { const gc = window.LMWGpu?.chipHtml?.(); if (gc) parts.push(gc); }
    parts.push(chip("panel", "⚙ Settings", mus ? "All music settings" : vid ? "All video settings" : "All image settings"));
    if (rootP.helper) parts.push(C.expanding
      ? `<button type="button" class="cf-chip" disabled aria-busy="true">✨ Writing…</button>`
      : chip("expand", "✨ Expand idea", "Turn a short idea into a detailed prompt with your LM Studio model"));
    parts.push(chip("queue", `Queue${nq ? ` <b>${nq}</b>` : ""}`, "ComfyUI's queue"));
    setHtml(el, `${window.LMWGpu?.lineHtml?.() || ""}<div class="cf-strip-in">${parts.concat(trigChips).join("")}</div>`);
  }
  $("#comfy-strip")?.addEventListener("click", (e) => {
    const b = e.target.closest("[data-a]"); if (!b) return;
    const a = b.dataset.a;
    if (a === "expand") return expandIdea(b);
    if (a === "queue") return openQueue(b);
    if (a === "gpu") return window.LMWGpu?.chipClick?.();
    if (a === "loras") return window.LMWLoras?.open?.("library", "lora");
    if (a === "ckpts") return window.LMWLoras?.open?.("library", "checkpoint");
    if (a === "gallery") return openGallery();
    if (a === "trig") return window.LMWLoras?.removeTrigger?.(b.dataset.w, b.dataset.l);
    if (a.startsWith("panel")) openPanel(a.split("-")[1] || "");
  });

  // ---------- prompt helper (LM Studio) ----------
  function expandModelKey() {
    const want = prefs().expandModel;
    const valid = (k) => k && state.models.some((m) => m.key === k);
    if (valid(want)) return want;
    if (valid(state.model)) return state.model;
    return state.models.find((m) => m.loaded)?.key || "";
  }
  function expandEffort(model) {
    const M = window.LMWModels;
    if (!M?.requestFor) return { reasoning_effort: "low" };
    return M.requestFor(model, "off") || M.requestFor(model, "low") || null;
  }
  function toastAction(label, fn, { error = false, ms = 0 } = {}) {
    const t = $("#toast");
    if (!t) return;
    if (ms) { clearTimeout(window.__lmwToastTimer); const hide = () => t.classList.add("hidden"); window.__lmwToastTimer = setTimeout(hide, ms); }
    const u = document.createElement("button"); u.type = "button"; u.className = "link toast-undo"; u.textContent = label;
    u.addEventListener("click", () => { t.classList.add("hidden"); fn(); });
    t.appendChild(document.createTextNode(" ")); t.appendChild(u);
  }
  function expandErrText(e) {
    const m = String(e?.message || e || "");
    if (e?.peg || window.LMWRecover?.isPeg(e) || window.LMWRecover?.isPeg(m)) return window.LMWRecover.CHAT_MSG;
    if (e?.name === "TimeoutError" || /timed out|didn't answer|did not answer|too long/i.test(m)) return "The model took too long. Press Retry, or pick a faster model.";
    if (/returned nothing|only returned thinking|no visible content/i.test(m)) return "The model only returned thinking, not a prompt. Press Retry — thinking is turned down for this button.";
    return m || "Something went wrong";
  }
  async function readExpandStream(res, onText, onChunk) {
    const ctype = (res.headers.get("content-type") || "").toLowerCase();
    const isSse = /event-stream|text\/event/.test(ctype);
    if (!isSse) {
      const j = await res.json();
      const msg = j.choices?.[0]?.message || j;
      const text = K().finalizeExpand(msg);
      if (text) onText(text);
      return { text, finish: j.choices?.[0]?.finish_reason || "" };
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "", content = "", reasoning = "", finish = "";
    const emit = () => { const text = K().finalizeExpand({ content, reasoning_content: reasoning }); if (text) onText(text); };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      onChunk?.();
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line || line.startsWith(":")) continue;
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        if (data[0] !== "{" && window.LMWRecover?.isPeg(data)) throw window.LMWRecover.pegError(data);
        let j; try { j = JSON.parse(data); } catch { continue; }
        const inBand = j.error || (Number(j.code) >= 400 && j.message ? j : null);
        if (inBand) {
          const raw = JSON.stringify(inBand);
          if (window.LMWRecover?.isPeg(raw)) throw window.LMWRecover.pegError(raw);
          throw new Error(inBand.message || String(inBand));
        }
        if (j.choices?.[0]?.finish_reason) finish = j.choices[0].finish_reason;
        const d = j.choices?.[0]?.delta || {}, msg = j.choices?.[0]?.message;
        if (msg?.content) content = msg.content;
        if (msg?.reasoning_content || msg?.reasoning) reasoning = msg.reasoning_content || msg.reasoning;
        if (d.content) content += d.content;
        if (d.reasoning_content || d.reasoning) reasoning += d.reasoning_content || d.reasoning;
        emit();
      }
    }
    emit();
    return { text: K().finalizeExpand({ content, reasoning_content: reasoning }), finish };
  }
  // LM Studio refused reasoning_effort (older builds / models that don't take it): remember it for this page and
  // send the prompt helper without the field from now on.
  let expandNoEffort = false;
  const effortRejected = (m) => /reasoning_effort/i.test(String(m || ""));
  function dropExpandEffort(body) {
    const next = { ...body };
    delete next.reasoning_effort;
    return next;
  }
  async function postExpand(body, signal) {
    const M = window.LMWModels;
    if (expandNoEffort && "reasoning_effort" in body) body = dropExpandEffort(body);
    const post = (b) => (M?.chatFetch ? M.chatFetch(b, signal, null) : L.rigFetch("/v1/chat/completions", { method: "POST", body: JSON.stringify(b), signal }));
    let res = await post(body);
    if (res.ok) return { res, body };
    const em = await L.readError(res.clone ? res.clone() : res);
    if (window.LMWRecover?.isPeg(em)) throw window.LMWRecover.pegError(em);
    if ("reasoning_effort" in body && res.status >= 400 && res.status < 500 && effortRejected(em)) {
      expandNoEffort = true;
      body = dropExpandEffort(body);
      res = await post(body);
      if (res.ok) return { res, body };
      const em1 = await L.readError(res.clone ? res.clone() : res);
      if (window.LMWRecover?.isPeg(em1)) throw window.LMWRecover.pegError(em1);
      if (!(body.chat_template_kwargs && /chat_template|enable_thinking/i.test(em1))) throw new Error(em1);
    }
    if (body.chat_template_kwargs && /chat_template|enable_thinking|unrecognized|unknown parameter/i.test(em)) {
      const next = { ...body }; delete next.chat_template_kwargs;
      res = await L.rigFetch("/v1/chat/completions", { method: "POST", body: JSON.stringify(next), signal });
      if (res.ok) return { res, body: next };
      const em2 = await L.readError(res);
      if (window.LMWRecover?.isPeg(em2)) throw window.LMWRecover.pegError(em2);
      throw new Error(em2);
    }
    throw new Error(em);
  }
  async function expandIdea() {
    if (C.expanding) return;
    const inp = $("#input"), idea = (inp?.value || "").trim();
    if (!idea) { toast("Type a short idea first, then press ✨"); inp?.focus(); return; }
    const model = expandModelKey();
    if (!model) { toast("Pick an LM Studio model (top bar) for the prompt helper", true); L.openModelMenu(); return; }
    const P = prefs();
    const ctrl = new AbortController();
    let last = Date.now(), timedOut = false;
    const idle = setInterval(() => { if (Date.now() - last > 300000) { timedOut = true; ctrl.abort(); } }, 2000);
    const hard = setTimeout(() => { timedOut = true; ctrl.abort(); }, 600000);
    C.expanding = true; C.expandCtrl = ctrl; paintStrip();
    try {
      let attempt = 0, result = null;
      for (;;) {
        try {
          let body = K().expandChatBody({ model, idea, sys: P.expandSys, suggestNegative: P.expandNeg, effort: expandEffort(model) });
          if (attempt) body.temperature = window.LMWRecover?.retryTemp(0.7, attempt) ?? 0.4;
          const posted = await postExpand(body, ctrl.signal);
          body = posted.body;
          try {
            result = await readExpandStream(posted.res, (text) => { inp.value = text; L.autosize(); }, () => { last = Date.now(); });
          } catch (se) {
            // The helper's proxy turns an LM Studio 400 into a 200 stream carrying the error, so the rejection can show up here.
            if (!(se?.name === "AbortError") && "reasoning_effort" in body && !expandNoEffort && effortRejected(se?.message)) {
              expandNoEffort = true;
              const posted2 = await postExpand(dropExpandEffort(body), ctrl.signal);
              result = await readExpandStream(posted2.res, (text) => { inp.value = text; L.autosize(); }, () => { last = Date.now(); });
            } else throw se;
          }
          break;
        } catch (e) {
          if (e?.name === "AbortError") throw e;
          if (window.LMWRecover?.isPeg(e) && attempt < 2) { toast(window.LMWRecover.NOTE); attempt++; last = Date.now(); continue; }
          throw e;
        }
      }
      const text = result?.text || "";
      if (!text) throw new Error("The model only returned thinking, not a prompt");
      const parts = K().splitExpandResult(text);
      inp.value = parts.positive; L.autosize(); inp.focus();
      if (P.expandNeg && parts.negative) { P.params.negative = parts.negative; savePrefs(); if (C.panel) paintPanel(); }
      showUndo(idea);
    } catch (e) {
      if (e?.name === "AbortError" && !timedOut) { inp.value = idea; L.autosize(); return; }
      inp.value = idea; L.autosize();
      const msg = timedOut || e?.name === "TimeoutError" ? "The model took too long. Press Retry, or pick a faster model." : expandErrText(e);
      toast("Prompt helper: " + msg, true, 15000);
      toastAction("Retry", () => expandIdea());
    } finally {
      clearInterval(idle); clearTimeout(hard);
      C.expanding = false; C.expandCtrl = null; paintStrip();
    }
  }
  function showUndo(prev) {
    const t = $("#toast");
    toast("Prompt expanded");
    toastAction("Undo", () => { const inp = $("#input"); inp.value = prev; L.autosize(); });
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
    const row = (x, running) => { const id = x[1], mine = C.byPrompt.get(id); return `<div class="cf-q-row"><span class="run-dot sm ${running ? "green pulse" : "grey"}"></span><span class="cf-q-text">${esc((mine ? (prm(mine).positive || (prm(mine).hidden ? "🔒 Private image" : textOf(x[2]))) : textOf(x[2])).slice(0, 90))}</span>${mine ? `<span class="cf-q-mine">yours</span>` : x[3]?.client_id ? `<span class="muted small">other</span>` : ""}<button type="button" class="btn sm" data-q="${running ? "interrupt" : "cancel"}" data-id="${esc(id)}">${running ? "Interrupt" : "Cancel"}</button></div>`; };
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
    C.panel = { pop, scrim, tab: focus === "advanced" || (prefs().useAdvanced && !focus) ? "advanced" : focus === "conn" ? "conn" : focus === "privacy" ? "privacy" : focus === "gpu" ? "gpu" : "simple", focus };
    if (C.panel.tab === "gpu") window.LMWGpu?.refresh?.(true);
    if (C.panel.tab === "privacy") loadVault().then(() => C.panel && paintPanel());
    pop.addEventListener("toggle", (e) => { if (e.target?.matches?.("details[data-wfvals]")) C.wfValsOpen = e.target.open; }, true); // in memory only
    pop.addEventListener("input", onPanelInput); pop.addEventListener("change", onPanelInput); pop.addEventListener("click", onPanelClick);
    pop.addEventListener("click", (e) => { const g = e.target.closest("[data-gx]"); if (g) window.LMWGpu?.click(g, e); });
    pop.addEventListener("change", (e) => { if (e.target?.dataset?.gxk) window.LMWGpu?.input(e.target); });
    pop.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); closePanel(); $("#input").focus(); } });
    loadObjectInfo();
    paintPanel();
    const f = { ckpt: ".cf-f-ckpt", size: ".cf-f-size", steps: ".cf-f-steps", seed: ".cf-f-seedmode", batch: ".cf-f-batch", lora: ".cf-add-lora", loras: ".cf-add-lora", img2img: ".cf-f-denoise" }[focus];
    (f && pop.querySelector(f) || pop.querySelector("select, input, textarea, button"))?.focus();
  }
  function closePanel() { if (!C.panel) return; C.panel.pop.remove(); C.panel.scrim.remove(); C.panel = null; paintStrip(); }
  // 2.0.4: ACE-Step 1.5 dropdowns list the ACE-Step 1.5 files first; files from other modes go under "Other files".
  const ACE15_SLOT = { ckpt: "isAce15Checkpoint", ckptLow: "isAce15Checkpoint", unet: "isAce15Unet", unetLow: "isAce15Unet", clip: "isAce15Clip", clip2: "isAce15Clip", vae: "isAce15Vae" };
  const ACE15_SLOT_LABEL = { ckpt: "checkpoint", ckptLow: "checkpoint", unet: "diffusion model", unetLow: "diffusion model", clip: "text encoder", clip2: "text encoder", vae: "VAE" };
  const opt15 = (list, cur, slot) => {
    const isAce = K()[ACE15_SLOT[slot]];
    const l = list.includes(cur) || !cur ? list : [cur, ...list];
    const ace = l.filter((v) => isAce(v)), other = l.filter((v) => !isAce(v));
    const o = (v) => '<option value="' + esc(v) + '"' + (v === cur ? " selected" : "") + '>' + esc(v) + '</option>';
    const none = !cur ? '<option value="" selected>' + (ace.length ? "Pick an ACE-Step 1.5 file…" : "(no ACE-Step 1.5 " + ACE15_SLOT_LABEL[slot] + " found)") + '</option>' : "";
    return none + (ace.length ? '<optgroup label="ACE-Step 1.5">' + ace.map(o).join("") + '</optgroup>' : "") + (other.length ? '<optgroup label="Other files (other modes)">' + other.map(o).join("") + '</optgroup>' : "");
  };
  const opt = (list, cur) => { const l = list.includes(cur) || !cur ? list : [cur, ...list]; return l.map((v) => `<option value="${esc(v)}" ${v === cur ? "selected" : ""}>${esc(v)}</option>`).join(""); };
  // LoRAs for the next image: on/off, file, model + CLIP strength, base-model warning, stacks and trigger words.
  // 1.9.4: per-LoRA stage (Both | High | Low) only in Simple Video with High-Noise + Low-Noise on.
  const dualOnFor = (p, eng) => !!p.dualStage && (!eng || eng.id === "wan" || eng.id === "ltx");
  function dualToggleHtml(p, vo, eng) {
    const noKSA = !!C.vobj && vo.hasKSamplerAdvanced === false;
    return `<label class="row-check cf-dual-toggle"><input type="checkbox" data-p="dualstage" ${p.dualStage ? "checked" : ""} ${noKSA && !p.dualStage ? "disabled" : ""}/> High-Noise + Low-Noise (2-stage, e.g. Wan 2.2)</label>${noKSA ? `<div class="muted small">Needs ComfyUI's KSamplerAdvanced node, which this ComfyUI doesn't list.</div>` : ""}`;
  }
  function dualFieldsHtml(p, vo) {
    const split = K().dualSplitStep(p.steps, p.splitStep);
    const showShift = !C.vobj || vo.hasModelSamplingSD3 !== false;
    return `<label class="cf-l">Low-Noise Model (UNET)<span class="cf-inline"><select data-k="unetLow">${vo.unets.length || p.unetLow ? `<option value="">Pick the Low-Noise model…</option>` + opt(vo.unets, p.unetLow || "") : `<option value="">${C.vobj ? "No UNET models found" : "Loading…"}</option>`}</select><button type="button" class="btn sm" data-p="reloadinfo" title="Reload models from ComfyUI">↻</button><button type="button" class="btn sm" data-p="ckptlib" title="View and download checkpoints">Models</button></span></label>
      <div class="cf-grid">
        <label class="cf-l">Split step<input class="cf-f-split" type="number" min="0" max="199" step="1" data-k="splitStep" value="${p.splitStep > 0 ? esc(p.splitStep) : ""}" placeholder="Auto (half)"/><span class="muted small cf-split-hint">High: 0→${split} · Low: ${split}→${esc(p.steps)}</span></label>
        <label class="cf-l">Low-Noise CFG<input type="number" min="0" max="30" step="0.5" data-k="cfgLow" value="${p.cfgLow > 0 ? esc(p.cfgLow) : ""}" placeholder="Same as CFG"/></label>
        ${showShift ? `<label class="cf-l">Shift <span class="muted small">(ModelSamplingSD3)</span><input type="number" min="0" max="20" step="0.5" data-k="shift" value="${p.shift > 0 ? esc(p.shift) : ""}" placeholder="Default (e.g. 5 or 8)"/></label>` : ""}
      </div>`;
  }
  // 2.0.2: ACE-Step 1.5 High-Noise + Low-Noise auto-pairing (split UNETs and all-in-one checkpoints).
  function autoPairMusicDual(p, a15) {
    if (!a15) return;
    const mo = C.mobj || {};
    if (a15.unet && a15.unetLow) {
      if (K().inferNoiseStage(p.unet) !== "high" && (!p.unetLow || a15.unet !== p.unetLow)) p.unet = a15.unet;
      if (!p.unetLow || !(mo.unets || []).includes(p.unetLow) || p.unetLow === p.unet) p.unetLow = a15.unetLow;
    }
    if (a15.ckpt && a15.ckptLow) {
      if (K().inferNoiseStage(p.ckpt) !== "high" && (!p.ckptLow || a15.ckpt !== p.ckptLow)) p.ckpt = a15.ckpt;
      if (!p.ckptLow || !(mo.checkpoints || []).includes(p.ckptLow) || p.ckptLow === p.ckpt) p.ckptLow = a15.ckptLow;
    }
    if ((!p.loader || p.loader === "auto")) {
      if (!(a15.unet && a15.unetLow) && a15.ckpt && a15.ckptLow) p.loader = "ckpt";
      else if (a15.unet && a15.unetLow && !(a15.ckpt && a15.ckptLow)) p.loader = "split";
    }
  }
  // 2.0.4: ACE-Step 1.5 model slots follow the ACE-Step 1.5 files (never Image / Video / ACE-Step 1.0 files left in the
  // shared music settings), unless the user explicitly picked a file from "Other files" in ACE-Step 1.5 mode.
  function syncAce15Models(p) {
    if (!p || !C.mobj || p.engine !== "acestep15") return;
    const f = K().sanitizeMusicParams(p, C.mobj, K().DEFAULT_MUSIC_PARAMS).params;
    for (const k of ["ckpt", "unet", "clip", "clip2", "vae", "unetLow", "ckptLow", "loader"]) if (f[k] !== undefined) p[k] = f[k];
    if (f.ace15Other) p.ace15Other = true; else delete p.ace15Other;
  }
  function autoPairDual(p) {
    const unets = C.vobj?.unets || [];
    if (!unets.length) return;
    const pair = K().inferDualStageModels(unets, p.unet);
    if (pair.high && K().inferNoiseStage(p.unet) !== "high" && (!p.unetLow || pair.high !== p.unetLow)) p.unet = pair.high;
    if (!p.unetLow || !unets.includes(p.unetLow)) { if (pair.low && pair.low !== p.unet) p.unetLow = pair.low; }
  }
  function loraStageOn() {
    if (!isVideo()) return false;
    const P = prefs().video, p = P?.params || {};
    if (P?.useAdvanced && P?.advanced?.workflow) return false;
    const eng = (C.vobj?.engines || []).find((e) => e.id === p.engine) || (C.vobj?.engines || [])[0];
    return !!p.dualStage && (!eng || eng.id === "wan" || eng.id === "ltx");
  }
  // 2.0.5: Simple Image model picker: Checkpoint (All-in-One) or Split files (diffusion_models + text encoders + VAE).
  function imgModelHtml(p, o) {
    const reload = `<button type="button" class="btn sm" data-p="reloadinfo" title="Reload models from ComfyUI">↻</button><button type="button" class="btn sm" data-p="ckptlib" title="View and download checkpoints">Models</button>`;
    const splitAvail = K().imageSplitAvailable(o), hasCk = o.checkpoints.length > 0;
    const split = !!C.obj && K().imageLoaderFor(p, C.obj) === "split";
    const none = (what) => `<option value="">${C.obj ? "No " + what + " found" : "Loading…"}</option>`;
    let h = "";
    if (splitAvail && hasCk) h += `<div class="cf-l cf-img-loader"><span>Model files</span><div class="seg cf-img-seg" role="group" aria-label="Image model files"><button type="button" data-p="imgloader" data-v="ckpt" class="${!split ? "active" : ""}" aria-pressed="${!split}">Checkpoint (All-in-One)</button><button type="button" data-p="imgloader" data-v="split" class="${split ? "active" : ""}" aria-pressed="${split}">Split files (diffusion_models)</button></div></div>`;
    else if (split) h += `<p class="muted small cf-img-note">ComfyUI has no checkpoints, so split files are used: diffusion model (ComfyUI/models/diffusion_models) + text encoder + VAE.</p>`;
    if (!split) return h + `<label class="cf-l">Checkpoint <span class="cf-inline"><select class="cf-f-ckpt" data-k="ckpt">${o.checkpoints.length || p.ckpt ? opt(o.checkpoints, p.ckpt) : none("checkpoints")}</select>${reload}</span></label>`;
    const types = o.clipTypes || [];
    const auto = K().inferImageClipType(p.unet, p.clip, p.clip2, types.length ? types : null);
    const wd = o.weightDtypes || [];
    return h + `<label class="cf-l">Diffusion model (diffusion_models)<span class="cf-inline"><select class="cf-f-unet" data-k="unet">${o.unets?.length || p.unet ? opt(o.unets || [], p.unet || "") : none("diffusion models")}</select>${reload}</span></label>
      <div class="cf-grid">
        <label class="cf-l">Text encoder 1<select data-k="clip">${o.clips?.length || p.clip ? opt(o.clips || [], p.clip || "") : none("text encoders")}</select></label>
        <label class="cf-l">Text encoder 2 (optional)<select data-k="clip2"><option value="" ${!p.clip2 ? "selected" : ""}>None (single encoder)</option>${(o.clips || []).map((v) => `<option value="${esc(v)}" ${v === p.clip2 ? "selected" : ""}>${esc(v)}</option>`).join("")}${p.clip2 && !(o.clips || []).includes(p.clip2) ? `<option value="${esc(p.clip2)}" selected>${esc(p.clip2)}</option>` : ""}</select></label>
        <label class="cf-l">Text encoder type<select data-k="clipType"><option value="" ${!p.clipType ? "selected" : ""}>Auto (${esc(auto)})</option>${types.map((v) => `<option value="${esc(v)}" ${v === p.clipType ? "selected" : ""}>${esc(v)}</option>`).join("")}</select></label>
        <label class="cf-l">VAE<select data-k="vae">${o.vaes?.length || p.vae ? opt(o.vaes || [], p.vae || "") : none("VAEs")}</select></label>
        ${wd.length > 1 ? `<label class="cf-l">Weight dtype<select data-k="weightDtype">${opt(wd, p.weightDtype || "default")}</select></label>` : ""}
      </div>`;
  }
  function loraSecHtml(p, o) {
    const stageOn = loraStageOn();
    const LW = window.LMWLoras, stacks = LW?.stacks || [];
    const trig = LW ? LW.triggers() : [];
    const rows = p.loras.map((l, i) => {
      const it = LW?.byName(l.name), m = it ? LW.matchNote(it) : null;
      return `<div class="cf-lora ${l.on === false ? "off" : ""}" data-i="${i}"><input type="checkbox" data-lk="on" ${l.on !== false ? "checked" : ""} aria-label="Use this LoRA"/><select data-lk="name"><option value="">Pick a LoRA…</option>${opt(o.loras, l.name)}</select><input type="number" step="0.05" min="-4" max="4" data-lk="strength" value="${esc(l.strength ?? 1)}" aria-label="Model strength" title="Model strength"/><input type="number" step="0.05" min="-4" max="4" data-lk="clipStrength" value="${esc(l.clipStrength ?? l.strength ?? 1)}" aria-label="CLIP strength" title="CLIP strength"/>${stageOn ? `<select class="cf-lora-stage" data-lk="stage" aria-label="Which noise stage uses this LoRA" title="Apply this LoRA to Both passes, High-Noise only, or Low-Noise only">${["both", "high", "low"].map((st) => `<option value="${st}" ${(l.stage || "both") === st ? "selected" : ""}>${st === "both" ? "Both" : st === "high" ? "High" : "Low"}</option>`).join("")}</select>` : ""}${it && !it.readonly ? `<button type="button" class="lp-info inline" data-p="lorainfo" data-name="${esc(l.name)}" aria-label="Info about this LoRA: author, preview and description" title="Info: author, preview and description">ⓘ</button>` : ""}<button type="button" class="icon-btn" data-p="dellora" aria-label="Remove LoRA">✕</button></div>${m ? `<div class="cf-lora-warn ${m.cls}">⚠ ${esc(m.text)}</div>` : ""}`;
    }).join("");
    return `<div class="cf-sec"><div class="cf-sec-h cf-inline">LoRAs <span class="muted small">model · CLIP</span><span class="spacer"></span><button type="button" class="btn sm" data-p="loralib">🧬 LoRA library</button></div>${rows}
      <div class="row-btns"><button type="button" class="btn sm cf-add-lora" data-p="addlora" ${o.loras.length ? "" : "disabled"}>＋ Add LoRA</button>${stacks.length ? `<select class="cf-stack-pick" data-p="stackpick" aria-label="Turn on a saved stack"><option value="">Turn on a stack…</option>${stacks.map((st) => `<option value="${esc(st.id)}">${esc(st.name)} (${st.loras.length})</option>`).join("")}</select>` : ""}${p.loras.some((l) => l.name) && LW && !LW.old ? `<button type="button" class="btn sm" data-p="stacksave">Save as stack</button>` : ""}</div>
      ${o.loras.length ? "" : `<span class="muted small">No LoRAs in ComfyUI/models/loras. Find some in the library's Browse tab.</span>`}
      ${trig.length ? `<div class="small cf-trig-note">Adds to your prompt: ${trig.map((t) => `<span class="lp-tw">${esc(t.w)}</span>`).join(" ")}</div>` : ""}</div>`;
  }
  function paintPanel() { if (window.LMWUI) window.LMWUI.defer("comfy-panel", paintPanelNow); else paintPanelNow(); }
  function paintPanelNow() {
    const pn = C.panel; if (!pn) return;
    const vid = isVideo(), mus = isMusic();
    const rootP = prefs(), P = scope(), p = P.params, o = C.obj || { checkpoints: [], samplers: [], schedulers: [], loras: [], hasLora: false };
    const vo = C.vobj || { ready: false, engines: [], saveNodes: [], missing: [], checkpoints: o.checkpoints, svdCkpts: [], unets: [], clips: [], vaes: [], adeModels: [], samplers: o.samplers, schedulers: o.schedulers };
    const mo = C.mobj || { ready: false, engines: [], saveNodes: [], missing: [], checkpoints: o.checkpoints, unets: [], clips: [], vaes: [], samplers: o.samplers, schedulers: o.schedulers };
    const tab = pn.tab;
    const presets = vid ? K().VIDEO_SIZE_PRESETS : K().SIZE_PRESETS;
    const preset = presets.find((s) => s.w === Number(p.width) && s.h === Number(p.height));
    let body = "";
    if (tab === "simple" && mus) {
      if (p.engine === "acestep15" && C.mobj) syncAce15Models(p);
      const eng = mo.engines.find((e) => e.id === p.engine) || mo.engines[0] || null;
      const is15 = eng?.id === "acestep15";
      const loader15 = is15 ? K().ace15LoaderFor(p, mo) : "";
      const useCkpt = is15 ? loader15 === "ckpt" : eng ? eng.useCkpt : (mo.checkpoints.length > 0 || !!p.ckpt);
      const reloadBtns = `<button type="button" class="btn sm" data-p="reloadinfo" title="Reload models from ComfyUI">↻</button><button type="button" class="btn sm" data-p="ckptlib" title="View and download checkpoints">Models</button>`;
      const a15opts = mo.ace15 || {};
      const langName = (c) => { try { return c === "unknown" ? "Unknown" : (new Intl.DisplayNames(["en"], { type: "language" }).of(c) || c) + ` (${c})`; } catch { return c; } };
      const selOpts = (arr, cur) => arr.map((v) => `<option value="${esc(v)}" ${String(v) === String(cur) ? "selected" : ""}>${esc(v)}</option>`).join("");
      const mDualAvail = is15 && !!mo.canDualStage;
      const mDual = mDualAvail && !!p.dualStage;
      const reloadBtns2 = reloadBtns;
      const mDualToggle = !mDualAvail ? "" : `<label class="row-check cf-dual-toggle cf-music-dual-toggle"><input type="checkbox" data-p="musicdual" ${p.dualStage ? "checked" : ""}/> High-Noise + Low-Noise (2-stage)</label>`;
      const mSplit = K().musicDualSplitStep(p.steps, p.splitStep);
      const mLowHtml = !mDual ? "" : loader15 === "ckpt"
        ? `<label class="cf-l">Low-Noise checkpoint<span class="cf-inline"><select data-k="ckptLow">${mo.checkpoints.length || p.ckptLow ? opt15(mo.checkpoints, p.ckptLow || "", "ckptLow") : `<option value="">No checkpoints found</option>`}</select>${reloadBtns2}</span></label>`
        : `<label class="cf-l">Low-Noise model (UNET)<span class="cf-inline"><select data-k="unetLow">${mo.unets.length || p.unetLow ? opt15(mo.unets, p.unetLow || "", "unetLow") : `<option value="">No UNET models found</option>`}</select>${reloadBtns2}</span></label>`;
      const mDualFields = !mDual ? "" : `<div class="cf-grid cf-music-dual-fields">
        <label class="cf-l">Split step<input class="cf-f-split cf-f-msplit" type="number" min="0" max="199" step="1" data-k="splitStep" value="${p.splitStep > 0 ? esc(p.splitStep) : ""}" placeholder="Auto (${mSplit})"/><span class="muted small cf-msplit-hint">High: 0→${mSplit} · Low: ${mSplit}→${esc(p.steps)}</span></label>
        <label class="cf-l">Low-Noise CFG<input type="number" min="0" max="30" step="0.5" data-k="cfgLow" value="${p.cfgLow > 0 ? esc(p.cfgLow) : ""}" placeholder="Same (${esc(p.cfg)})"/></label>
      </div>`;
      const ace15ModelsHtml = !is15 ? "" : `
      ${mDualToggle}
      ${eng.hasAio && eng.hasSplit ? `<div class="cf-l cf-ace15-loader"><span>Model files</span><div class="seg cf-ace15-seg" role="group" aria-label="ACE-Step 1.5 model files"><button type="button" data-p="ace15loader" data-v="ckpt" class="${loader15 === "ckpt" ? "active" : ""}" aria-pressed="${loader15 === "ckpt"}">Checkpoint (All-in-One)</button><button type="button" data-p="ace15loader" data-v="split" class="${loader15 === "split" ? "active" : ""}" aria-pressed="${loader15 === "split"}">Split files</button></div></div>` : `<p class="muted small cf-ace15-note">${loader15 === "ckpt" ? "Using the all-in-one ACE-Step 1.5 checkpoint." : "Using split ACE-Step 1.5 files (diffusion model + text encoders + VAE)."}</p>`}
      ${loader15 === "ckpt"
        ? `<label class="cf-l">${mDual ? "High-Noise checkpoint" : "Checkpoint (All-in-One)"}<span class="cf-inline"><select class="cf-f-ckpt" data-k="ckpt">${mo.checkpoints.length || p.ckpt ? opt15(mo.checkpoints, p.ckpt, "ckpt") : `<option value="">${C.mobj ? "No checkpoints found" : "Loading…"}</option>`}</select>${reloadBtns}</span></label>
      ${mLowHtml}`
        : `<label class="cf-l">${mDual ? "High-Noise model (UNET)" : "Diffusion model (UNET)"}<span class="cf-inline"><select data-k="unet">${mo.unets.length || p.unet ? opt15(mo.unets, p.unet, "unet") : `<option value="">${C.mobj ? "No UNET models found" : "Loading…"}</option>`}</select>${reloadBtns}</span></label>
           ${mLowHtml}
           <div class="cf-grid">
             <label class="cf-l">${eng.hasDualClip ? "Text encoder 1" : "Text encoder (CLIP)"}<select data-k="clip">${mo.clips.length || p.clip ? opt15(mo.clips, p.clip, "clip") : `<option value="">None found</option>`}</select></label>
             ${eng.hasDualClip ? `<label class="cf-l">Text encoder 2<select data-k="clip2">${mo.clips.length || p.clip2 ? opt15(mo.clips, p.clip2 || "", "clip2") : `<option value="">None found</option>`}</select></label>` : ""}
             <label class="cf-l">VAE<select data-k="vae">${mo.vaes.length || p.vae ? opt15(mo.vaes, p.vae, "vae") : `<option value="">None found</option>`}</select></label>
           </div>`}
      ${mDualFields}`;
      const ace15SongHtml = !is15 ? "" : `
      <div class="cf-sec cf-ace15-song"><div class="cf-sec-h">Song details <span class="muted small">ACE-Step 1.5</span></div>
        <div class="cf-grid">
          <label class="cf-l">BPM<input type="number" min="10" max="300" step="1" data-k="bpm" value="${esc(p.bpm ?? 120)}"/></label>
          <label class="cf-l">Time signature<select data-k="timesignature">${selOpts(a15opts.timesignatures?.length ? a15opts.timesignatures : ["2", "3", "4", "6"], p.timesignature ?? "4")}</select></label>
          <label class="cf-l">Key<select data-k="keyscale">${selOpts(a15opts.keyscales?.length ? a15opts.keyscales : K().ACE15_FALLBACKS.keyscales, p.keyscale ?? "E minor")}</select></label>
          <label class="cf-l">Language<select data-k="language">${(a15opts.languages?.length ? a15opts.languages : K().ACE15_FALLBACKS.languages).map((v) => `<option value="${esc(v)}" ${v === (p.language ?? "en") ? "selected" : ""}>${esc(langName(v))}</option>`).join("")}</select></label>
        </div>
        <label class="row-check cf-ace15-codes"><input type="checkbox" data-p="ace15codes" ${p.generateAudioCodes !== false ? "checked" : ""}/> Generate audio codes <span class="muted small">(better quality, a bit slower)</span></label>
      </div>`;
      const saveLabel = (s) => s === "SaveAudioMP3" ? "MP3 (light, fast)" : s === "SaveAudioOpus" ? "Opus (smallest)" : s === "SaveAudioFLAC" || s === "SaveAudio" ? "FLAC (lossless)" : s === "SaveAudioWAV" ? "WAV (uncompressed)" : s;
      body = `
      ${!mo.ready ? `<div class="cf-vid-notice"><p><b>Simple music mode isn't ready on this ComfyUI yet.</b></p><p class="muted">Missing ${esc(mo.missing.join(" and ") || "supported music nodes/models")}. You can still run any ComfyUI song/audio workflow (ACE-Step, Stable Audio Open, DiffRhythm, YuE, AudioLDM…) by importing its API JSON.</p><button type="button" class="btn sm primary" data-p="goadv">Switch to Advanced → Import workflow JSON</button></div>` : ""}
      ${mo.engines.length > 1 ? `<label class="cf-l">Music engine<select data-k="engine">${mo.engines.map((e) => `<option value="${esc(e.id)}" ${e.id === p.engine ? "selected" : ""}>${esc(e.label)}</option>`).join("")}</select></label>` : ""}
      ${is15 ? ace15ModelsHtml : useCkpt
        ? `<label class="cf-l">Checkpoint<span class="cf-inline"><select class="cf-f-ckpt" data-k="ckpt">${mo.checkpoints.length || p.ckpt ? opt(mo.checkpoints, p.ckpt) : `<option value="">${C.mobj ? "No checkpoints found" : "Loading…"}</option>`}</select><button type="button" class="btn sm" data-p="reloadinfo" title="Reload models from ComfyUI">↻</button><button type="button" class="btn sm" data-p="ckptlib" title="View and download checkpoints">Models</button></span></label>`
        : `<label class="cf-l">Diffusion model (UNET)<span class="cf-inline"><select data-k="unet">${mo.unets.length || p.unet ? opt(mo.unets, p.unet) : `<option value="">${C.mobj ? "No UNET models found" : "Loading…"}</option>`}</select><button type="button" class="btn sm" data-p="reloadinfo" title="Reload models from ComfyUI">↻</button><button type="button" class="btn sm" data-p="ckptlib" title="View and download checkpoints">Models</button></span></label>
           <div class="cf-grid">
             <label class="cf-l">CLIP<select data-k="clip">${mo.clips.length || p.clip ? opt(mo.clips, p.clip) : `<option value="">None found</option>`}</select></label>
             <label class="cf-l">VAE<select data-k="vae">${mo.vaes.length || p.vae ? opt(mo.vaes, p.vae) : `<option value="">None found</option>`}</select></label>
           </div>`}
      <div class="cf-grid">
        <label class="cf-l">Duration (seconds)<input type="number" min="1" max="600" step="1" data-k="seconds" value="${esc(p.seconds ?? 30)}"/><div class="cf-aud-presets">${K().MUSIC_DURATION_PRESETS.slice(0, 4).map((d) => `<button type="button" class="btn sm" data-p="durpreset" data-s="${d.s}">${d.s}s</button>`).join("")}</div></label>
        ${mo.saveNodes.length > 1 ? `<label class="cf-l">Audio format<select data-k="saveNode">${mo.saveNodes.map((s) => `<option value="${esc(s)}" ${s === p.saveNode ? "selected" : ""}>${esc(saveLabel(s))}</option>`).join("")}</select></label>` : `<label class="cf-l">Audio format<input type="text" value="${esc(saveLabel(mo.saveNodes[0] || "SaveAudioMP3"))}" class="cf-fixed-audio" disabled/></label>`}
      </div>
      <label class="cf-l">Lyrics <span class="muted small">(optional — leave blank for instrumental)</span><textarea class="cf-f-lyrics" rows="4" data-k="lyrics" placeholder="[verse]&#10;Write your song lyrics here…&#10;&#10;[chorus]&#10;Or leave empty for an instrumental track">${esc(p.lyrics || "")}</textarea></label>
      ${ace15SongHtml}
      ${(!eng || eng.supportsLyrics) && eng?.id !== "acestep15" ? `<label class="cf-l">Lyrics strength <span class="muted cf-ls">${Number(p.lyricsStrength ?? 0.99).toFixed(2)}</span><input type="range" min="0" max="2" step="0.01" data-k="lyricsStrength" value="${esc(p.lyricsStrength ?? 0.99)}"/></label>` : ""}
      <label class="cf-l">Negative prompt <span class="muted small">(optional)</span><textarea class="cf-f-neg" rows="2" data-k="negative">${esc(p.negative || "")}</textarea></label>
      <div class="cf-grid">
        <label class="cf-l">Steps<input type="number" min="1" max="200" data-k="steps" value="${esc(p.steps)}"/></label>
        <label class="cf-l">CFG<input type="number" min="0" max="30" step="0.5" data-k="cfg" value="${esc(p.cfg)}"/></label>
        <label class="cf-l">Sampler<select data-k="sampler">${opt(mo.samplers, p.sampler)}</select></label>
        <label class="cf-l">Scheduler<select data-k="scheduler">${opt(mo.schedulers, p.scheduler)}</select></label>
      </div>
      <div class="cf-grid">
        <label class="cf-l">Seed<select data-k="seedMode"><option value="random" ${p.seedMode !== "fixed" ? "selected" : ""}>Random each run</option><option value="fixed" ${p.seedMode === "fixed" ? "selected" : ""}>Fixed</option></select></label>
        ${p.seedMode === "fixed" ? `<label class="cf-l">Seed value<span class="cf-inline"><input type="number" min="0" data-k="seed" value="${esc(p.seed >= 0 ? p.seed : 0)}"/><button type="button" class="btn sm" data-p="dice" title="Random seed">🎲</button></span></label>` : ""}
      </div>
      ${loraSecHtml(p, { ...o, loras: mo.loras?.length ? mo.loras : o.loras, hasLora: mo.hasLora || o.hasLora })}`;
    } else if (tab === "simple" && vid) {
      const eng = vo.engines.find((e) => e.id === p.engine) || vo.engines[0] || null;
      const needsUnet = !eng || eng.id === "wan" || (eng.id === "ltx" && !eng.useCkpt);
      const ckptList = eng?.id === "svd" ? vo.svdCkpts : vo.checkpoints;
      body = `
      ${!vo.ready ? `<div class="cf-vid-notice"><p><b>Simple video mode isn't ready on this ComfyUI yet.</b></p><p class="muted">Missing ${esc(vo.missing.join(" and ") || "supported video nodes/models")}. You can still run any ComfyUI video workflow (Wan, LTX, HunyuanVideo, SVD, AnimateDiff, VHS…) by importing its API JSON.</p><button type="button" class="btn sm primary" data-p="goadv">Switch to Advanced → Import workflow JSON</button></div>` : ""}
      ${vo.engines.length > 1 ? `<label class="cf-l">Video engine<select data-k="engine">${vo.engines.map((e) => `<option value="${esc(e.id)}" ${e.id === p.engine ? "selected" : ""}>${esc(e.label)}</option>`).join("")}</select></label>` : ""}
      <label class="cf-l">Negative prompt<textarea class="cf-f-neg" rows="2" data-k="negative">${esc(p.negative || "")}</textarea></label>
      ${needsUnet ? dualToggleHtml(p, vo, eng) : ""}
      ${needsUnet
        ? `<label class="cf-l">${dualOnFor(p, eng) ? "High-Noise Model (UNET)" : "Diffusion model (UNET)"}<span class="cf-inline"><select data-k="unet">${vo.unets.length || p.unet ? opt(vo.unets, p.unet) : `<option value="">${C.vobj ? "No UNET models found" : "Loading…"}</option>`}</select><button type="button" class="btn sm" data-p="reloadinfo" title="Reload models from ComfyUI">↻</button><button type="button" class="btn sm" data-p="ckptlib" title="View and download checkpoints">Models</button></span></label>
           <div class="cf-grid">
             <label class="cf-l">CLIP<select data-k="clip">${vo.clips.length || p.clip ? opt(vo.clips, p.clip) : `<option value="">None found</option>`}</select></label>
             <label class="cf-l">VAE<select data-k="vae">${vo.vaes.length || p.vae ? opt(vo.vaes, p.vae) : `<option value="">None found</option>`}</select></label>
           </div>
           ${dualOnFor(p, eng) ? dualFieldsHtml(p, vo) : ""}`
        : `<label class="cf-l">Checkpoint<span class="cf-inline"><select class="cf-f-ckpt" data-k="ckpt">${ckptList.length || p.ckpt ? opt(ckptList, p.ckpt) : `<option value="">${C.vobj ? "No checkpoints found" : "Loading…"}</option>`}</select><button type="button" class="btn sm" data-p="reloadinfo" title="Reload models from ComfyUI">↻</button><button type="button" class="btn sm" data-p="ckptlib" title="View and download checkpoints">Models</button></span></label>`}
      ${eng?.id === "animatediff" ? `<label class="cf-l">AnimateDiff motion model<select data-k="adeModel">${opt(vo.adeModels, p.adeModel)}</select></label>` : ""}
      <div class="cf-grid">
        <label class="cf-l">Size<select class="cf-f-size" data-k="size">${presets.map((s) => `<option value="${s.w}x${s.h}" ${preset === s ? "selected" : ""}>${esc(s.label)}</option>`).join("")}<option value="custom" ${preset ? "" : "selected"}>Custom</option></select></label>
        <label class="cf-l">Width<input type="number" min="64" max="4096" step="8" data-k="width" value="${esc(p.width)}"/></label>
        <label class="cf-l">Height<input type="number" min="64" max="4096" step="8" data-k="height" value="${esc(p.height)}"/></label>
        <label class="cf-l">Frames<input type="number" min="1" max="1024" step="1" data-k="frames" value="${esc(p.frames)}"/></label>
        <label class="cf-l">FPS<input type="number" min="1" max="120" step="1" data-k="fps" value="${esc(p.fps)}"/></label>
        <label class="cf-l">Steps<input class="cf-f-steps" type="number" min="1" max="150" data-k="steps" value="${esc(p.steps)}"/></label>
        <label class="cf-l">CFG<input type="number" min="0" max="30" step="0.5" data-k="cfg" value="${esc(p.cfg)}"/></label>
        <label class="cf-l">Sampler<select data-k="sampler">${opt(vo.samplers, p.sampler)}</select></label>
        <label class="cf-l">Scheduler<select data-k="scheduler">${opt(vo.schedulers, p.scheduler)}</select></label>
        <label class="cf-l">Seed<span class="cf-inline"><select class="cf-f-seedmode" data-k="seedMode"><option value="random" ${p.seedMode !== "fixed" ? "selected" : ""}>Random</option><option value="fixed" ${p.seedMode === "fixed" ? "selected" : ""}>Fixed</option></select><input type="number" min="0" data-k="seed" value="${p.seed >= 0 ? esc(p.seed) : ""}" placeholder="random" ${p.seedMode === "fixed" ? "" : "disabled"}/><button type="button" class="btn sm" data-p="dice" title="New random seed">🎲</button></span></label>
      </div>
      <div class="cf-sec"><div class="cf-sec-h">Start image (Image-to-Video)</div>
        ${p.init ? `<div class="cf-init-row">${p.init.preview && !vLocked() ? `<img src="${esc(p.init.preview)}" alt="Start image"/>` : ""}<div><div class="small">${esc(p.init.name)}${p.init.w ? ` · ${p.init.w}×${p.init.h}` : ""}</div><span class="muted small">Used when the video engine supports Image-to-Video (Wan I2V, LTX I2V, SVD).</span></div><span class="cf-i2i-btns"><label class="btn sm cf-upload">Choose image<input type="file" accept="image/*" data-p="initfile" hidden/></label>${galBtn("")}</span><button type="button" class="icon-btn" data-p="clearinit" aria-label="Remove start image">✕</button></div>`
          : `<label class="btn sm cf-upload">Choose image<input type="file" accept="image/*" data-p="initfile" hidden/></label>${galBtn("")}<span class="muted small"> optional (required for SVD)</span>`}
      </div>
      ${loraSecHtml(p, { ...o, loras: vo.loras?.length ? vo.loras : o.loras, hasLora: vo.hasLora || o.hasLora })}`;
    } else if (tab === "simple") body = `
      <label class="cf-l">Negative prompt<textarea class="cf-f-neg" rows="2" data-k="negative">${esc(p.negative || "")}</textarea></label>
      ${imgModelHtml(p, o)}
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
      ${o.hasLora || p.loras.length ? loraSecHtml(p, o) : ""}
      <div class="cf-sec"><div class="cf-sec-h">Image to image</div>
        ${p.init ? `<div class="cf-init-row">${p.init.preview && !vLocked() ? `<img src="${esc(p.init.preview)}" alt="Start image"/>` : ""}<div><div class="small">${esc(p.init.name)}${p.init.w ? ` · ${p.init.w}×${p.init.h}` : ""}</div><label class="cf-l">Denoise <b class="cf-dn">${Number(p.denoise).toFixed(2)}</b><input class="cf-f-denoise" type="range" min="0.05" max="1" step="0.01" data-k="denoise" value="${esc(p.denoise)}"/></label><span class="muted small">Low keeps the picture, high changes more.</span></div><span class="cf-i2i-btns"><label class="btn sm cf-upload">Choose image<input type="file" accept="image/*" data-p="initfile" hidden/></label>${galBtn("")}</span><button type="button" class="icon-btn" data-p="clearinit" aria-label="Stop using the start image">✕</button></div>`
          : `<label class="btn sm cf-upload">Choose image<input type="file" accept="image/*" data-p="initfile" hidden/></label>${galBtn("")}<span class="muted small"> or press ↺ on any result</span>`}
      </div>`;
    else if (tab === "advanced") {
      const adv = P.advanced;
      const fields = adv?.workflow ? K().detectFields(adv.workflow, C.objInfo) : [];
      const pos = fields.find((f) => f.role === "positive") || fields.find((f) => f.kind === "text");
      const vals = adv?.values || {};
      const strengthNodes = new Set((() => { try { if (!adv?.strength || typeof adv.strength !== "object") return []; const eff = K().applyFields(adv.workflow, K().sanitizeWorkflowValues(adv.workflow, vals, C.objInfo).values, { randomizeSeeds: false, info: C.objInfo }).workflow; return K().strengthSamplers(eff, C.objInfo).filter((sm) => { const sv = adv.strength[sm.node]; return sv !== undefined && sv !== "" && Number.isFinite(Number(sv)) && sm.steps && String(eff[sm.image]?.inputs?.image ?? "").trim(); }).map((sm) => String(sm.node)); } catch { return []; } })());
      const fieldHtml = (f) => {
        const v = vals[f.key] ?? f.value;
        if (pos && f.key === pos.key) return `<div class="cf-l">${esc(f.label)} <span class="muted small">— uses the message box</span></div>`;
        if (f.kind === "seed") return `<label class="cf-l">${esc(f.label)}<input type="number" data-fk="${esc(f.key)}" value="${esc(v)}" ${adv.seedMode === "fixed" ? "" : "disabled"}/></label>`;
        if (f.kind === "startstep" || f.kind === "endstep") {
          // 1.7.39: Start step / End at step on Advanced samplers. While img2img Strength is set for this sampler with a start image,
          // Strength decides its start step; say so instead of silently ignoring the typed value.
          const iv = Number(v);
          const byStrength = f.kind === "startstep" && strengthNodes.has(String(f.node));
          return `<label class="cf-l">${esc(f.label)}<input type="number" inputmode="numeric" data-fk="${esc(f.key)}" value="${esc(Number.isFinite(iv) ? iv : f.value)}" min="${esc(f.min ?? 0)}" max="${esc(f.max ?? 10000)}" step="1"/>${byStrength ? `<span class="muted small cf-step-note">Image to image Strength sets this start step while a start image is used.</span>` : ""}</label>`;
        }
        if (f.prim) return `<label class="cf-l">${esc(f.label)}<input type="number" data-fk="${esc(f.key)}" value="${esc(v)}"${f.min != null ? ` min="${esc(f.min)}"` : ""}${f.max != null ? ` max="${esc(f.max)}"` : ""} step="${esc(f.step ?? (f.kind === "int" ? 1 : "any"))}"/>${f.feeds ? `<span class="muted small">feeds ${esc(f.feeds)}</span>` : ""}</label>`;
        if (f.kind === "text") return `<label class="cf-l">${esc(f.label)}<textarea rows="2" data-fk="${esc(f.key)}">${esc(v)}</textarea></label>`;
        if (f.kind === "sampler" && C.obj) return `<label class="cf-l">${esc(f.label)}<select data-fk="${esc(f.key)}">${opt(o.samplers, v)}</select></label>`;
        if (f.kind === "scheduler" && C.obj) return `<label class="cf-l">${esc(f.label)}<select data-fk="${esc(f.key)}">${opt(o.schedulers, v)}</select></label>`;
        if (f.kind === "ckpt" && C.obj) return `<label class="cf-l">${esc(f.label)}<select data-fk="${esc(f.key)}">${opt(o.checkpoints, v)}</select></label>`;
        if (f.kind === "lora" && C.obj) return `<label class="cf-l">${esc(f.label)}<select data-fk="${esc(f.key)}">${opt(o.loras, v)}</select></label>`;
        if (f.kind === "image") return ""; // shown in the Image to image section (1.7.32)
        if (f.kind === "audio") return `<label class="cf-l">${esc(f.label)}<span class="cf-inline"><input type="text" data-fk="${esc(f.key)}" value="${esc(v)}" placeholder="Audio file in ComfyUI input/"/><label class="btn sm">Upload…<input type="file" accept="audio/*,.wav,.mp3,.flac,.ogg,.opus,.m4a" data-aup="${esc(f.key)}" hidden/></label></span></label>`;
        if (f.kind === "lyrics") return `<label class="cf-l">${esc(f.label)}<textarea class="cf-f-lyrics" rows="4" data-fk="${esc(f.key)}" placeholder="Song lyrics (leave blank for instrumental)">${esc(v)}</textarea></label>`;
        if (f.kind === "lyrics_strength") return `<label class="cf-l">${esc(f.label)}<input type="number" min="0" max="2" step="0.01" data-fk="${esc(f.key)}" value="${esc(v)}"/></label>`;
        if (f.kind === "seconds") return `<label class="cf-l">${esc(f.label)}<input type="number" min="1" max="600" step="1" data-fk="${esc(f.key)}" value="${esc(v)}"/></label>`;
        if (f.kind === "frames") return `<label class="cf-l">${esc(f.label)}<input type="number" min="1" max="1024" step="1" data-fk="${esc(f.key)}" value="${esc(v)}"/></label>`;
        if (f.kind === "fps") return `<label class="cf-l">${esc(f.label)}<input type="number" min="1" max="120" step="1" data-fk="${esc(f.key)}" value="${esc(v)}"/></label>`;
        return `<label class="cf-l">${esc(f.label)}<input type="number" step="any" data-fk="${esc(f.key)}" value="${esc(v)}"/></label>`;
      };
      const vidIds = new Set(rootP.videoWorkflowIds || []);
      const musIds = new Set(rootP.musicWorkflowIds || []);
      const saved = (C.workflows || []).filter((w) => (mus ? musIds.has(w.id) : vid ? vidIds.has(w.id) : !vidIds.has(w.id) && !musIds.has(w.id)));
      body = `
        <p class="muted small">Run any ComfyUI workflow: in ComfyUI use <b>Workflow → Export (API)</b>, then import the .json here. Its prompt, seed, steps and other inputs show up below.</p>
        <div class="row-btns"><label class="btn sm">Import workflow JSON…<input type="file" accept=".json,application/json" data-p="wffile" hidden/></label><button type="button" class="btn sm" data-p="wfpaste">Paste JSON…</button>${saved.length ? `<select class="cf-wf-saved" aria-label="Saved workflows"><option value="">Saved workflows…</option>${saved.map((w) => `<option value="${esc(w.id)}">${esc(w.name)}</option>`).join("")}</select>` : ""}</div>
        ${adv?.workflow ? `<div class="cf-sec"><div class="cf-sec-h">${esc(adv.name || "Imported workflow")} <span class="muted small">${Object.keys(adv.workflow).length} nodes</span></div>
          <label class="row-check"><input type="checkbox" data-p="useadv" ${P.useAdvanced ? "checked" : ""}/> Use this workflow for new ${mus ? "songs" : vid ? "videos" : "images"}</label>
          ${advI2iHtml(adv, fields)}
          <label class="cf-l">Seed<select data-p="advseed"><option value="random" ${adv.seedMode !== "fixed" ? "selected" : ""}>Random each run</option><option value="fixed" ${adv.seedMode === "fixed" ? "selected" : ""}>Fixed</option></select></label>
          ${(() => { const base = fields.filter((f) => !f.prim), extra = fields.filter((f) => f.prim); const main = base.length || !extra.length ? base.map(fieldHtml).join("") : ""; if (extra.length > 4) return `${main}<details class="cf-wfvals" data-wfvals ${C.wfValsOpen ? "open" : ""}><summary>Workflow values (${extra.length})</summary>${extra.map(fieldHtml).join("")}</details>`; return main + extra.map(fieldHtml).join(""); })() || `<p class="muted">No editable inputs found; it runs as is.</p>`}
          ${pos ? "" : `<p class="muted small cf-noprompt">This workflow has no prompt input, so the message box isn't needed: set its values and press ${mus ? "🎵" : vid ? "🎬" : "🎨"} Generate with the message box empty.</p>`}
          <div class="cf-sec"><label class="row-check"><input type="checkbox" data-p="advloras" ${adv.applyLoras ? "checked" : ""}/> Add my LoRAs to this workflow (${(p.loras || []).filter((l) => l.name && l.on !== false).length} on, with their trigger words)</label>
          ${adv.applyLoras ? loraSecHtml(p, o) : `<p class="muted small">LoRA nodes are chained after the workflow's model loader. LoRAs it already loads aren't added twice.</p>`}</div>
          <div class="row-btns"><input type="text" class="cf-wf-name" placeholder="Name" value="${esc(adv.name || "")}"/><button type="button" class="btn sm" data-p="wfsave">Save to my workflows</button>${adv.savedId ? `<button type="button" class="btn sm" data-p="wfdel">Delete saved</button>` : ""}<button type="button" class="btn sm" data-p="wfclear">Remove</button></div></div>` : ""}`;
    } else if (tab === "gpu") {
      body = window.LMWGpu ? window.LMWGpu.panelHtml() : "";
    } else if (tab === "privacy") {
      body = privacyHtml();
    } else {
      body = `<label class="cf-l">ComfyUI address (as seen from your PC)<span class="cf-inline"><input type="url" class="cf-url" value="${esc(C.info?.url || "http://127.0.0.1:8188")}"/><button type="button" class="btn sm" data-p="saveurl">Save</button></span></label>
        <p class="small">${C.info?.ok ? `✓ Connected · ComfyUI ${esc(C.info.version || "")}${C.info.devices?.[0]?.name ? " · " + esc(String(C.info.devices[0].name).replace(/^cuda:\d+\s*/, "").replace(/\s*:.*$/, "")) : ""}` : `✗ ${esc(C.info?.error || C.infoErr || "Not detected")}`}</p>
        <p class="muted small">Start ComfyUI with <code>${START_CMD}</code>. The helper reaches it on your PC and proxies it to this site, signed in with your helper token.</p>
        <div class="cf-sec"><div class="cf-sec-h">✨ Expand idea</div>
        <label class="row-check"><input type="checkbox" data-p="helpertoggle" ${rootP.helper ? "checked" : ""}/> Show ✨ Expand idea (uses your LM Studio model)</label>
        <p class="muted small">Turns a short idea in the message box into a detailed prompt. Thinking models (Qwen3, gpt-oss) have thinking turned down so the prompt isn't eaten by reasoning.</p>
        <label class="cf-l">Prompt model<select data-p="expandmodel"><option value="" ${!rootP.expandModel ? "selected" : ""}>Auto — currently loaded or last used chat model</option>${state.models.filter((m) => m.type !== "embedding").map((m) => `<option value="${esc(m.key)}" ${rootP.expandModel === m.key ? "selected" : ""}>${esc(m.name || m.key)}${m.loaded ? " (loaded)" : ""}</option>`).join("")}</select></label>
        <label class="cf-l">Instruction<textarea rows="5" data-p="expandsys" placeholder="${esc(K().DEFAULT_EXPAND_SYS)}">${esc(rootP.expandSys || K().DEFAULT_EXPAND_SYS)}</textarea></label>
        <div class="row-btns"><button type="button" class="btn sm" data-p="expandreset">Reset instruction</button></div>
        <label class="row-check"><input type="checkbox" data-p="expandneg" ${rootP.expandNeg ? "checked" : ""}/> Also suggest a negative prompt</label>
        </div>`;
    }
    setHtml(pn.pop, `<div class="cf-panel-head"><div class="as-tabs cf-tabs" role="tablist">${[["simple", "Simple"], ["advanced", "Advanced"], ["conn", "Connection"], ["gpu", "GPU"], ["privacy", protOn() ? "🔒 Privacy" : "Privacy"]].map(([k, n]) => `<button type="button" class="as-tab ${tab === k ? "active" : ""}" role="tab" aria-selected="${tab === k}" data-p="tab" data-t="${k}">${n}</button>`).join("")}</div><button type="button" class="icon-btn" data-p="close" aria-label="Close">✕</button></div>
      <div class="cf-panel-body">${body}</div>
      <div class="cf-panel-foot"><span class="muted small">${P.useAdvanced && P.advanced?.workflow ? "Using: " + esc(P.advanced.name || "imported workflow") : "Using: simple mode"}</span><button type="button" class="btn primary sm" data-p="close">Done</button></div>`);
    // 2.0.4: the DOM morph keeps a reused <select>'s previous choice when the panel layout changes (e.g. All-in-One → Split files),
    // so ACE-Step 1.5 model dropdowns are set explicitly to the stored value.
    if (isMusic() && p.engine === "acestep15" && tab === "simple") {
      for (const k of ["ckpt", "unet", "clip", "clip2", "vae", "unetLow", "ckptLow"]) {
        const el = pn.pop.querySelector(`.cf-panel-body select[data-k="${k}"]`);
        const want = p[k] || "";
        if (el && el.value !== want && [...el.options].some((o) => o.value === want)) el.value = want;
      }
    }
    // 2.0.5: same for Simple Image when switching Checkpoint ↔ Split files.
    if (!isMusic() && !isVideo() && tab === "simple") {
      for (const k of ["ckpt", "unet", "clip", "clip2", "clipType", "vae", "weightDtype", "sampler", "scheduler"]) {
        const el = pn.pop.querySelector(`.cf-panel-body select[data-k="${k}"]`);
        const want = p[k] ?? "";
        if (el && el.value !== String(want) && [...el.options].some((o) => o.value === String(want))) el.value = String(want);
      }
    }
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
    const t = e.target, rootP = prefs(), P = scope(), p = P.params;
    if (t.dataset.k) {
      const k = t.dataset.k;
      const presets = isVideo() ? K().VIDEO_SIZE_PRESETS : K().SIZE_PRESETS;
      if (k === "size") { if (t.value !== "custom") { const [w, h] = t.value.split("x").map(Number); p.width = w; p.height = h; if (e.type === "change") paintPanel(); } }
      else if (k === "bpm") { const v = parseInt(t.value, 10); if (Number.isFinite(v)) p.bpm = Math.max(10, Math.min(300, v)); }
      else if (k === "ckpt" && isMusic() && p.engine === "acestep15") { p.ckpt = t.value; p.loader = "ckpt"; if (t.value && !K().isAce15Checkpoint(t.value)) p.ace15Other = true; if (e.type === "change") { savePrefs(); return paintPanel(); } }
      else if (k === "unet" && isMusic() && p.engine === "acestep15") { p.unet = t.value; p.loader = "split"; if (t.value && !K().isAce15Unet(t.value)) p.ace15Other = true; if (e.type === "change") { savePrefs(); return paintPanel(); } }
      else if (["width", "height", "steps", "batch", "seed", "frames", "seconds"].includes(k)) { const v = parseInt(t.value, 10); if (Number.isFinite(v)) p[k] = k === "batch" ? Math.max(1, Math.min(8, v)) : k === "frames" ? Math.max(1, Math.min(1024, v)) : k === "seconds" ? Math.max(1, Math.min(600, v)) : v; if (k === "width" || k === "height") { const s = C.panel.pop.querySelector(".cf-f-size"); if (s) s.value = presets.some((x) => x.w === p.width && x.h === p.height) ? `${p.width}x${p.height}` : "custom"; } }
      else if (k === "splitStep" || k === "cfgLow" || k === "shift") {
        const v = k === "splitStep" ? parseInt(t.value, 10) : parseFloat(t.value);
        p[k] = Number.isFinite(v) ? (k === "splitStep" ? Math.max(0, Math.min(199, v)) : k === "shift" ? Math.max(0, Math.min(20, v)) : Math.max(0, Math.min(30, v))) : 0;
        if (k === "splitStep") { const h = C.panel?.pop.querySelector(".cf-split-hint"); if (h) { const sp = K().dualSplitStep(p.steps, p.splitStep); h.textContent = "High: 0→" + sp + " · Low: " + sp + "→" + p.steps; } }
        if (k === "splitStep") { const h = C.panel?.pop.querySelector(".cf-msplit-hint"); if (h) { const sp = K().musicDualSplitStep(p.steps, p.splitStep); h.textContent = "High: 0→" + sp + " · Low: " + sp + "→" + p.steps; } }
        return savePrefs();
      }
      else if (k === "cfg" || k === "denoise" || k === "fps" || k === "lyricsStrength") { const v = parseFloat(t.value); if (Number.isFinite(v)) p[k] = k === "fps" ? Math.max(1, Math.min(120, v)) : k === "lyricsStrength" ? Math.max(0, Math.min(2, v)) : v; const dn = C.panel.pop.querySelector(".cf-dn"); if (dn && k === "denoise") dn.textContent = v.toFixed(2); const ls = C.panel.pop.querySelector(".cf-ls"); if (ls && k === "lyricsStrength" && Number.isFinite(v)) ls.textContent = v.toFixed(2); }
      else if (k === "seedMode") { p.seedMode = t.value; if (p.seedMode === "fixed" && !(p.seed >= 0)) p.seed = K().randomSeed(); paintPanel(); }
      else if (k === "clip2" && !isMusic() && !isVideo()) { p.clip2 = t.value; if (t.value) delete p.clip2None; else p.clip2None = true; }
      else if (k === "unet" && !isMusic() && !isVideo()) { p.unet = t.value; if (C.obj) K().fillImageSplit(p, C.obj, { repair: true }); if (e.type === "change") { savePrefs(); paintStrip(); return paintPanel(); } }
      else if (k === "engine") {
        p.engine = t.value;
        // 2.0.1 / 2.0.4: switching to ACE-Step 1.5 selects its own model files, never the previous engine's models.
        if (isMusic() && p.engine === "acestep15") { delete p.ace15Other; syncAce15Models(p); if (p.dualStage) { autoPairMusicDual(p, C.mobj?.ace15); syncAce15Models(p); } }
        if (e.type === "change") paintPanel();
      }
      else {
        p[k] = t.value;
        // 2.0.4: remember an explicit "Other files" pick in ACE-Step 1.5 so it isn't swapped back to the detected file.
        if (isMusic() && p.engine === "acestep15" && t.value) {
          const kk = K();
          if ((k === "clip" || k === "clip2") && !kk.isAce15Clip(t.value)) p.ace15Other = true;
          else if (k === "vae" && !kk.isAce15Vae(t.value)) p.ace15Other = true;
          else if (k === "unetLow" && !kk.isAce15Unet(t.value)) p.ace15Other = true;
          else if (k === "ckptLow" && !kk.isAce15Checkpoint(t.value)) p.ace15Other = true;
        }
      }
      return savePrefs();
    }
    if (t.dataset.lk) {
      const i = Number(t.closest(".cf-lora").dataset.i), k = t.dataset.lk, cur = p.loras[i] || {};
      if (k === "on") { if (e.type !== "change") return; p.loras[i] = { ...cur, on: t.checked }; savePrefs(); window.LMWLoras?.isOpen && window.LMWLoras.repaint(); return paintPanel(); }
      if (k === "stage") { if (e.type !== "change") return; const { stage, ...rest } = cur; void stage; p.loras[i] = { ...rest, ...(t.value === "high" || t.value === "low" ? { stage: t.value } : {}) }; savePrefs(); return paintPanel(); }
      if (k === "name") {
        if (e.type !== "change") return;
        const it = window.LMWLoras?.byName(t.value);
        const { words, stage: prevStage, ...rest } = cur; void words; void prevStage;
        const st = loraStageOn() && t.value ? K().inferLoraStage(t.value) : "";
        p.loras[i] = { ...rest, ...(st === "high" || st === "low" ? { stage: st } : {}), name: t.value, ...(it ? { strength: Number(it.strength ?? 1), clipStrength: Number(it.clipStrength ?? it.strength ?? 1) } : {}) };
        savePrefs(); window.LMWLoras?.isOpen && window.LMWLoras.repaint(); return paintPanel();
      }
      const n = parseFloat(t.value);
      p.loras[i] = { ...cur, [k]: Number.isFinite(n) ? n : 0, ...(k === "strength" && (cur.clipStrength == null || cur.clipStrength === cur.strength) && Number.isFinite(n) ? { clipStrength: n } : {}) };
      window.LMWLoras?.rowEdited?.(p.loras[i].name, { strength: p.loras[i].strength, clipStrength: p.loras[i].clipStrength ?? p.loras[i].strength }, e.type === "change");   // the library item follows
      if (k === "strength" && e.type === "change") { savePrefs(); return paintPanel(); }
      return savePrefs();
    }
    if (t.dataset.st) {
      const adv = P.advanced; const v = Math.max(0, Math.min(1, Number(t.value)));
      adv.strength = { ...(adv.strength || {}), [t.dataset.st]: v };
      const b = t.closest("label")?.querySelector(".cf-st"); if (b) b.textContent = v.toFixed(2);
      const info = C.panel.pop.querySelector(`[data-stinfo="${CSS.escape(t.dataset.st)}"]`);
      if (info && e.type === "change") { savePrefs(); paintPanel(); return; }
      return savePrefs();
    }
    if (t.dataset.fk) {
      const adv = P.advanced; adv.values = { ...(adv.values || {}), [t.dataset.fk]: t.value };
      // Keep the Image to image denoise slider and the field's own number box in step (1.7.32).
      const sel = '[data-fk="' + CSS.escape(t.dataset.fk) + '"]';
      const show = (el) => { const b = el?.closest("label")?.querySelector(".cf-dn"); if (b && Number.isFinite(Number(t.value))) b.textContent = Number(t.value).toFixed(2); };
      if (t.classList.contains("cf-f-advdn")) { show(t); const o = C.panel.pop.querySelector(sel + ":not(.cf-f-advdn)"); if (o) o.value = t.value; }
      else { const sl = C.panel.pop.querySelector(".cf-f-advdn" + sel); if (sl) { sl.value = t.value; show(sl); } }
      return savePrefs();
    }
    if (t.dataset.p === "expandsys") { rootP.expandSys = t.value; return savePrefs(); }
    if (e.type !== "change") return;
    if (t.dataset.p === "expandmodel") { rootP.expandModel = t.value; return savePrefs(); }
    if (t.dataset.p === "expandneg") { rootP.expandNeg = t.checked; return savePrefs(); }
    if (t.dataset.p === "advloras") { P.advanced.applyLoras = t.checked; savePrefs(); return paintPanel(); }
    if (t.dataset.p === "stackpick" && t.value) { const st = (window.LMWLoras?.stacks || []).find((x) => x.id === t.value); if (st) window.LMWLoras.applyStack(st, "replace"); return; }
    if (t.dataset.p === "vchoice") { C.pv = { ...(C.pv || {}), choice: t.value }; return paintPanel(); }
    if (t.dataset.p === "vhide") return privacySet({ hidePrompts: t.checked });
    if (t.dataset.p === "vpreview") return privacySet({ usePreview: t.checked });
    if (t.dataset.p === "vallp") return privacySet({ allPrompts: t.checked });
    if (t.dataset.p === "vidle") return privacySet({ idleMinutes: Number(t.value) });
    if (t.dataset.p === "vall") { C.pv = { ...(C.pv || {}), all: t.checked }; return; }
    if (t.dataset.p === "initfile" && t.files?.[0]) { await setInit(t.files[0], t.files[0].name); }
    else if (t.dataset.i2i && t.files?.[0]) { await setAdvInit(t.files[0], t.files[0].name, t.dataset.i2i); }
    else if (t.dataset.fup && t.files?.[0]) { try { if (protOn()) C.fupBlobs.set(t.dataset.fup, t.files[0]); const up = await uploadImage(t.files[0], t.files[0].name); P.advanced.values = { ...(P.advanced.values || {}), [t.dataset.fup]: up.subfolder ? `${up.subfolder}/${up.name}` : up.name }; savePrefs(); paintPanel(); } catch (err) { toast(err.message, true); } }
    else if (t.dataset.aup && t.files?.[0]) { try { if (protOn()) C.fupBlobs.set(t.dataset.aup, t.files[0]); const up = await uploadAudio(t.files[0], t.files[0].name); P.advanced.values = { ...(P.advanced.values || {}), [t.dataset.aup]: up.subfolder ? `${up.subfolder}/${up.name}` : up.name }; savePrefs(); paintPanel(); toast("Audio uploaded"); } catch (err) { toast(err.message, true); } }
    else if (t.dataset.p === "wffile" && t.files?.[0]) { importWorkflow(await t.files[0].text(), t.files[0].name.replace(/\.json$/i, "")); }
    else if (t.dataset.p === "ace15codes") { p.generateAudioCodes = t.checked; return savePrefs(); }
    else if (t.dataset.p === "musicdual") { p.dualStage = t.checked; C.musicDualUnset = false; if (p.dualStage) autoPairMusicDual(p, C.mobj?.ace15); syncAce15Models(p); savePrefs(); paintPanel(); }
    else if (t.dataset.p === "dualstage") { p.dualStage = t.checked; if (p.dualStage) autoPairDual(p); savePrefs(); paintPanel(); }
    else if (t.dataset.p === "useadv") { P.useAdvanced = t.checked; savePrefs(); paintPanel(); }
    else if (t.dataset.p === "i2itarget") { P.advanced.i2iTarget = t.value || ""; savePrefs(); }
    else if (t.dataset.p === "advseed") { P.advanced.seedMode = t.value; savePrefs(); paintPanel(); }
    else if (t.dataset.p === "helpertoggle") { rootP.helper = t.checked; savePrefs(); }
    else if (t.classList.contains("cf-wf-saved") && t.value) { const w = (C.workflows || []).find((x) => x.id === t.value); if (w) { C.fupBlobs.clear(); C.i2iPv.clear(); C.i2iPending = null; const fl = K().detectFields(w.workflow, C.objInfo); P.advanced = { name: w.name, workflow: w.workflow, fields: fl, values: {}, seedMode: K().seedModeFromFields?.(fl) || "random", savedId: w.id }; P.useAdvanced = true; savePrefs(); paintPanel(); toast(`Workflow “${w.name}” loaded`); } }
  }
  function importWorkflow(text, name) {
    let wf;
    try { wf = JSON.parse(text); } catch { return toast("That file isn't valid JSON", true); }
    if (wf && wf.prompt && K().isApiWorkflow(wf.prompt)) wf = wf.prompt;
    try {
      const fields = K().detectFields(wf, C.objInfo);
      const P = scope();
      C.fupBlobs.clear(); C.i2iPv.clear(); C.i2iPending = null;
      P.advanced = { name: name || "Imported workflow", workflow: wf, fields, values: {}, seedMode: K().seedModeFromFields?.(fields) || "random" };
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
    const rootP = prefs(), P = scope(), p = P.params, a = b.dataset.p;
    if (a === "close") { closePanel(); return; }
    if (a === "goadv") { C.panel.tab = "advanced"; if (!C.workflows) loadWorkflows(); paintPanel(); return; }
    if (a === "tab") { C.panel.tab = b.dataset.t; if (b.dataset.t === "advanced" && !C.workflows) loadWorkflows(); if (b.dataset.t === "privacy") loadVault().then(() => C.panel && paintPanel()); paintPanel(); return; }
    if (a === "expandreset") { rootP.expandSys = ""; savePrefs(); paintPanel(); toast("Instruction reset to the default"); return; }
    if (a.startsWith("v")) return privacyClick(a, b);
    if (a === "dice") { p.seed = K().randomSeed(); p.seedMode = "fixed"; savePrefs(); paintPanel(); }
    else if (a === "imgloader") { const v = b.dataset.v; if (v === "ckpt" || v === "split") { p.loader = v; if (v === "split" && C.obj) K().fillImageSplit(p, C.obj); savePrefs(); paintPanel(); paintStrip(); } }
    else if (a === "ace15loader") { const v = b.dataset.v; if (v === "ckpt" || v === "split") { p.loader = v; syncAce15Models(p); savePrefs(); paintPanel(); } }
    else if (a === "durpreset") { const s = parseInt(b.dataset.s, 10); if (Number.isFinite(s)) { p.seconds = Math.max(1, Math.min(600, s)); savePrefs(); paintPanel(); } }
    else if (a === "addlora") { p.loras.push({ name: "", strength: 1, clipStrength: 1 }); savePrefs(); paintPanel(); C.panel?.pop.querySelector(`.cf-lora[data-i="${p.loras.length - 1}"] select`)?.focus(); }
    else if (a === "lorainfo") { window.LMWLoras?.openInfo?.(b.dataset.name, b); }
    else if (a === "loralib") { closePanel(); window.LMWLoras?.open?.("library"); }
    else if (a === "ckptlib") { closePanel(); window.LMWLoras?.open?.("library", "checkpoint"); }
    else if (a === "stacksave") { const n = await lmwAskText("Name this LoRA stack", { ok: "Save stack", maxLength: 60 }); if (n && n.trim()) window.LMWLoras?.saveStack(n.trim(), p.loras.filter((l) => l.name)).catch((er) => toast(er.message, true)); }
    else if (a === "dellora") { p.loras.splice(Number(b.closest(".cf-lora").dataset.i), 1); savePrefs(); window.LMWLoras?.isOpen && window.LMWLoras.repaint(); paintPanel(); }
    else if (a === "clearinit") { p.init = null; C.initBlob = null; C.initGal = null; savePrefs(); paintPanel(); }
    else if (a === "galpick") { openGalPicker(b.dataset.k || "init"); }
    else if (a === "i2iclear") { clearAdvInit(b.dataset.k); }
    else if (a === "i2icancel") { C.i2iPending = null; paintPanel(); }
    else if (a === "i2ipick") {
      const pend = C.i2iPending; if (!pend) return;
      if (b.dataset.k === "*") { for (const x of advInputs()) await setAdvInit(pend.blob, pend.name, x.key); C.i2iPending = null; if (C.panel) paintPanel(); }
      else await setAdvInit(pend.blob, pend.name, b.dataset.k);
    }
    else if (a === "reloadinfo") { await loadObjectInfo(true); toast("Models reloaded from ComfyUI"); }
    else if (a === "saveurl") saveUrl(C.panel.pop.querySelector(".cf-url").value);
    else if (a === "wfpaste") { const t = await lmwAskText("Paste the workflow JSON (ComfyUI → Workflow → Export (API)):", { ok: "Import", multiline: true }); if (t) importWorkflow(t, "Pasted workflow"); }
    else if (a === "wfclear") { P.advanced = null; P.useAdvanced = false; C.fupBlobs.clear(); C.i2iPv.clear(); C.i2iPending = null; savePrefs(); paintPanel(); }
    else if (a === "wfsave") {
      const name = C.panel.pop.querySelector(".cf-wf-name").value.trim() || P.advanced.name || "Workflow";
      const row = { name, workflow: P.advanced.workflow, fields: P.advanced.fields || [], updated_at: new Date().toISOString() };
      const q = P.advanced.savedId ? sb.from("comfy_workflows").update(row).eq("id", P.advanced.savedId).select().single() : sb.from("comfy_workflows").insert(row).select().single();
      const { data, error } = await q;
      if (error) return toast(error.message, true);
      P.advanced.name = name; P.advanced.savedId = data.id;
      if (isMusic() && !rootP.musicWorkflowIds.includes(data.id)) rootP.musicWorkflowIds.push(data.id);
      else if (isVideo() && !rootP.videoWorkflowIds.includes(data.id)) rootP.videoWorkflowIds.push(data.id);
      savePrefs(); await loadWorkflows(); paintPanel(); toast("Workflow saved");
    } else if (a === "wfdel") { if (!(await lmwAsk("Delete this saved workflow?", { ok: "Delete", danger: true }))) return; const delId = P.advanced.savedId; await sb.from("comfy_workflows").delete().eq("id", delId); rootP.videoWorkflowIds = (rootP.videoWorkflowIds || []).filter((x) => x !== delId); rootP.musicWorkflowIds = (rootP.musicWorkflowIds || []).filter((x) => x !== delId); delete P.advanced.savedId; savePrefs(); await loadWorkflows(); paintPanel(); }
  }

  // ---------- privacy (image vault) ----------
  const fmtBytes = (n) => (n > 1e9 ? (n / 1e9).toFixed(1) + " GB" : n > 1e6 ? (n / 1e6).toFixed(1) + " MB" : Math.round((n || 0) / 1e3) + " KB");
  const IDLE_OPTS = [[15, "15 minutes idle"], [60, "1 hour idle"], [480, "8 hours idle"], [0, "Until the helper restarts"]];
  function privacyHtml() {
    const v = C.vault;
    if (!base()) return `<p>Connect the rig helper first (Settings).</p>`;
    if (v === null) return `<div class="cf-sec"><div class="cf-sec-h">Restart your helper for image protection</div><p class="small">Protection needs helper 1.4.0. Stop the helper on your PC (<kbd>Ctrl</kbd>+<kbd>C</kbd>) and run it again:</p><pre class="st-cmd"><code>${HELPER_CMD}</code></pre><button type="button" class="btn sm" data-p="vrefresh">Check again</button></div>`;
    if (v === undefined) return `<p class="muted">Checking the helper…</p><button type="button" class="btn sm" data-p="vrefresh">Check again</button>`;
    const pv = (C.pv ||= {});
    const choice = pv.choice || (v.mode === "off" ? "password" : v.mode);
    const head = v.mode === "off" ? `<div class="vp-state off">Off · ComfyUI's images are plain files on your PC.</div>`
      : v.mode === "password" ? `<div class="vp-state on">${LOCK_SVG}<div><b>Password protected</b> · ${v.count} image${v.count === 1 ? "" : "s"} (${fmtBytes(v.bytes)})<br><span class="small">${v.unlocked ? "🔓 Unlocked in this browser" : "🔒 Locked in this browser"}${v.sessions > (v.unlocked ? 1 : 0) ? ` · ${v.sessions} unlocked browser${v.sessions === 1 ? "" : "s"}` : ""}</span></div></div>`
      : `<div class="vp-state mid">${LOCK_SVG}<div><b>Encrypted (key on PC)</b> · ${v.count} image${v.count === 1 ? "" : "s"} (${fmtBytes(v.bytes)})<br><span class="small">Anyone using your Windows account can still view them through the helper.</span></div></div>`;
    const radio = (val, title, desc) => `<label class="vp-opt${choice === val ? " sel" : ""}"><input type="radio" name="vchoice" value="${val}" data-p="vchoice" ${choice === val ? "checked" : ""}/><span><b>${title}</b><span class="small muted">${desc}</span></span></label>`;
    let act = "";
    const pwFields = (lab) => `<label class="cf-l">${lab}<input type="password" class="vp-pw" autocomplete="new-password" minlength="8" placeholder="At least 8 characters"/></label><label class="cf-l">Type it again<input type="password" class="vp-pw2" autocomplete="new-password"/></label>`;
    if (choice === "password" && v.mode !== "password") act = `
      ${pwFields("New protection password")}
      <p class="msg warn small"><b>There's no way to reset this password.</b> If you forget it and lose the recovery key (shown once, next), your protected images can't be recovered by anyone, including me.</p>
      <label class="row-check"><input type="checkbox" class="vp-ack"/> I understand: no password and no recovery key means the images are gone</label>
      <div class="row-btns"><button type="button" class="btn primary sm" data-p="venablepw">Turn on password protection</button></div>`;
    else if (choice === "password") act = `<details class="vp-more"><summary>Change password</summary>
      <label class="cf-l">Current password (or recovery key)<input type="password" class="vp-cur" autocomplete="current-password"/></label>
      ${pwFields("New password")}
      <label class="row-check"><input type="checkbox" class="vp-newrec"/> Also make a new recovery key</label>
      <div class="row-btns"><button type="button" class="btn sm" data-p="vchpw">Change password</button></div></details>`;
    else if (choice === "encrypted" && v.mode !== "encrypted") act = `
      <p class="msg warn small">Weaker: the key stays on this PC (protected by Windows for your account). It stops other Windows accounts and anyone who copies the files, but <b>not someone using your PC account</b>, who can run the helper and view everything without a password.</p>
      ${v.mode === "password" && !v.unlocked ? `<p class="small">Unlock first: switching re-wraps the key from your password.</p>` : ""}
      <div class="row-btns"><button type="button" class="btn sm" data-p="venableenc">Use Encrypted (key on PC)</button></div>`;
    else if (choice === "off" && v.mode !== "off") act = `<p class="small muted">New images are saved as plain files in ComfyUI's output folder again. Images already protected stay encrypted and keep working here.</p><div class="row-btns"><button type="button" class="btn sm" data-p="voff">Turn protection off</button></div>`;
    const session = v.mode === "password" ? `<div class="cf-sec"><div class="cf-sec-h">This browser</div>
      <label class="cf-l">Lock again after<select data-p="vidle">${IDLE_OPTS.map(([n, l]) => `<option value="${n}" ${Number(v.idleMinutes) === n ? "selected" : ""}>${l}</option>`).join("")}</select></label>
      <div class="row-btns">${v.unlocked ? `<button type="button" class="btn sm" data-p="vlock">Lock now</button>` : `<button type="button" class="btn sm primary" data-p="vunlock">Unlock…</button>`}<button type="button" class="btn sm" data-p="vlockall" title="Locks every browser and device">Lock everywhere</button></div>
      <p class="muted small">Unlocking is per browser: the helper needs your helper token <i>and</i> this browser's unlock, so someone at your PC with the helper's config still sees nothing without the password. Restarting the helper locks everything.</p></div>` : "";
    const mig = C.mig;
    const migLine = mig ? `<div class="vp-prog"><div class="small">${esc(mig.msg || "")}</div>${mig.total ? `<div class="cf-prog"><i style="width:${Math.round((mig.done / Math.max(1, mig.total)) * 100)}%"></i></div>` : ""}</div>` : "";
    const on = v.mode !== "off";
    return `${head}
      ${v.lastError ? `<p class="msg error small">${esc(v.lastError)}</p>` : ""}
      ${v.retryAfter ? `<p class="msg error small">Too many wrong passwords. Try again in ${v.retryAfter} s.</p>` : ""}
      <div class="cf-sec"><div class="cf-sec-h">Protect images on this PC</div>
        ${radio("password", "Password protected (recommended)", "Encrypted, and viewing needs your password. The gallery stays locked until you unlock it in a browser.")}
        ${radio("encrypted", "Encrypted (key on PC)", "Hard to browse to, but doesn't stop someone using your PC account.")}
        ${radio("off", "Off", "Images stay as normal files in ComfyUI's output folder.")}
        ${act}
      </div>
      ${session}
      <div class="cf-sec"><div class="cf-sec-h">ComfyUI's output folder</div>
        <p class="muted small">The helper encrypts each image the moment ComfyUI finishes it, then overwrites and deletes the plain file here.</p>
        <span class="cf-inline"><input type="text" class="vp-out" placeholder="C:\\ComfyUI\\output" value="${esc(v.outputDir || "")}" aria-label="Output folder"/><button type="button" class="btn sm" data-p="vdetect">Auto-detect</button><button type="button" class="btn sm" data-p="vtest">Test</button></span>
        <details class="vp-more"><summary>Temp and input folders</summary>
          <label class="cf-l">Temp (previews)<input type="text" class="vp-tmp" value="${esc(v.tempDir || "")}" placeholder="next to output"/></label>
          <label class="cf-l">Input (img2img uploads)<input type="text" class="vp-in" value="${esc(v.inputDir || "")}" placeholder="next to output"/></label></details>
        <div class="row-btns"><button type="button" class="btn sm" data-p="vsavedirs">Save folders</button><span class="small vp-dirmsg">${pv.dirMsg ? esc(pv.dirMsg) : v.outputDir ? (v.dirOk ? "✓ Folder found" : "✗ Folder not found") : on ? "⚠ Not set: new images can't be protected yet" : ""}</span></div>
      </div>
      <div class="cf-sec"><div class="cf-sec-h">Options</div>
        <label class="row-check"><input type="checkbox" data-p="vhide" ${v.hidePrompts ? "checked" : ""} ${on ? "" : "disabled"}/> Hide prompts in my account (stored encrypted; search can't look inside them)</label>
        <label class="row-check"><input type="checkbox" data-p="vpreview" ${v.usePreview ? "checked" : ""} ${on ? "" : "disabled"}/> Save through ComfyUI's temp folder (PreviewImage instead of SaveImage), so nothing lands in the output folder</label>
        ${v.allPrompts === undefined ? "" : `<label class="row-check"><input type="checkbox" data-p="vallp" ${v.allPrompts ? "checked" : ""} ${on ? "" : "disabled"}/> Also protect images other apps make with this ComfyUI (SillyTavern, ComfyUI's own window, scripts)</label>
        <p class="muted small">Those apps talk to ComfyUI directly, so the helper waits ${Number(v.graceSec) || 8} s after each of their images finishes (time for the app to download its copy), then encrypts the file and clears it from ComfyUI's history. SillyTavern's own copies are covered under SillyTavern → Privacy.</p>`}
      </div>
      <div class="cf-sec"><div class="cf-sec-h">Images made before</div>
        <p class="muted small">Encrypts the images this site made that are still plain files in ComfyUI's output folder, and removes their thumbnails from your account${v.hidePrompts ? " and hides their prompts" : ""}.</p>
        <label class="row-check"><input type="checkbox" data-p="vall" ${pv.all ? "checked" : ""}/> Also protect every other image in the output folder</label>
        <div class="row-btns"><button type="button" class="btn sm" data-p="vmigrate" ${on && !(mig && mig.state === "running") ? "" : "disabled"}>Protect existing images</button><button type="button" class="btn sm" data-p="vthumbs">Remove stored thumbnails from my account</button></div>
        ${migLine}
      </div>
      <details class="vp-more vp-notes"><summary>What this protects, and what it doesn't</summary><ul class="small">
        <li>Protected: the image files on your PC (encrypted with AES-256-GCM, random file names), ComfyUI's history of the site's jobs (removed), img2img uploads and temp previews (removed after use), thumbnails and${v.hidePrompts ? "" : " (with Hide prompts)"} prompts in your account.</li>
        <li>ComfyUI's own history and <code>/view</code> will show these images as missing. That's expected.</li>
        <li>For a moment after it finishes, each image is a plain file in ComfyUI's folder, and it's in ComfyUI's memory and GPU while it renders. Don't keep ComfyUI's own window or web page open: it can show the last image.</li>
        <li>Deleted files can leave traces on SSDs (overwriting isn't guaranteed there), in Windows' page file, and in anything else that saw the image (screenshots, other apps, LM Studio's logs for ✨ Expand idea).</li>
        <li>Encrypted (key on PC) doesn't stop someone using your Windows account. Password protected does, as long as no browser is left unlocked.</li></ul></details>`;
  }
  async function privacySet(b) {
    try { const r = await vapi("/config", b); const { recoveryKey, session, sessionIdle, ...st } = r; C.vault = st; if (session) { setSess(session); C.sessIdle = sessionIdle; lastAct = Date.now(); } repaintAll(); paintStrip(); return r; }
    catch (e) { toast(e.message || String(e), true); await loadVault(); if (C.panel) paintPanel(); return null; }
  }
  function panelVal(sel) { return C.panel?.pop.querySelector(sel)?.value ?? ""; }
  async function privacyClick(a, btn) {
    const v = C.vault || {};
    const busy = (on) => { if (btn) btn.disabled = on; };
    if (a === "vrefresh") { await loadVault(); return paintPanel(); }
    if (a === "venablepw") {
      const pw = panelVal(".vp-pw"), pw2 = panelVal(".vp-pw2"), ack = C.panel.pop.querySelector(".vp-ack")?.checked;
      if (pw.length < 8) return toast("Use at least 8 characters", true);
      if (pw !== pw2) return toast("The two passwords don't match", true);
      if (!ack) return toast("Tick the box to confirm you understand there's no reset", true);
      if (v.mode === "password" || (v.keyStorage === "password" && !v.unlocked)) { if (!(await openUnlock())) return; }
      busy(true);
      const r = await privacySet({ mode: "password", password: pw, acknowledge: true, outputDir: v.outputDir ? undefined : await autoDir() });
      busy(false);
      if (r) { if (r.recoveryKey) showRecovery(r.recoveryKey); toast("Password protection is on"); C.pv = {}; paintPanel(); }
      return;
    }
    if (a === "venableenc") {
      if (v.mode === "password" && !v.unlocked && !(await openUnlock())) return;
      busy(true);
      const r = await privacySet({ mode: "encrypted", outputDir: v.outputDir ? undefined : await autoDir() });
      busy(false);
      if (r) { setSess(""); toast("Encrypted (key on PC) is on"); C.pv = {}; paintPanel(); }
      return;
    }
    if (a === "voff") { if (!(await lmwAsk("Turn protection off? New images will be plain files again.", { ok: "Turn off", danger: true }))) return; const r = await privacySet({ mode: "off" }); if (r) { toast("Protection is off for new images"); C.pv = {}; paintPanel(); } return; }
    if (a === "vchpw") {
      const cur = panelVal(".vp-cur"), pw = panelVal(".vp-pw"), pw2 = panelVal(".vp-pw2");
      if (pw.length < 8) return toast("Use at least 8 characters", true);
      if (pw !== pw2) return toast("The two passwords don't match", true);
      const isRec = /^([0-9a-z]{4}[-\s]?){7}[0-9a-z]{4}$/i.test(cur.trim());
      busy(true);
      try {
        const r = await vapi("/password", { [isRec ? "recoveryKey" : "current"]: cur, newPassword: pw, newRecovery: !!C.panel.pop.querySelector(".vp-newrec")?.checked });
        toast("Password changed"); if (r.recoveryKey) showRecovery(r.recoveryKey);
      } catch (e) { toast(e.status === 403 ? "That current password (or recovery key) is wrong" : e.message, true); }
      busy(false); await loadVault(); return paintPanel();
    }
    if (a === "vunlock") { await openUnlock(); return; }
    if (a === "vlock") return lockNow();
    if (a === "vlockall") { try { await vapi("/lock", { all: true }); } catch {} C.vault && (C.vault.unlocked = false); setSess(""); dropVaultBlobs(); await loadVault(); repaintAll(); return toast("Locked on every browser"); }
    if (a === "vdetect") {
      busy(true); C.pv.dirMsg = "Looking for ComfyUI's folders…"; paintPanel();
      try {
        const d = await vapi("/detect", {});
        if (d.ok) { await vapi("/config", { outputDir: d.outputDir, tempDir: d.tempDir || "", inputDir: d.inputDir || "" }); C.pv.dirMsg = `✓ Found ${d.outputDir} (from ${d.how}${d.matched ? `, matches ${d.matched} recent image${d.matched === 1 ? "" : "s"}` : ""})`; }
        else C.pv.dirMsg = "Couldn't find it. Paste the folder path (ComfyUI → Settings → Server Config, or the output folder next to main.py) and press Test.";
      } catch (e) { C.pv.dirMsg = e.message; }
      await loadVault(); return paintPanel();
    }
    if (a === "vtest") {
      try {
        const t = await vapi("/test", { dir: panelVal(".vp-out") });
        C.pv.dirMsg = t.ok ? `✓ ${t.confirmed ? `Matches ${t.matched} of ComfyUI's recent images` : "Folder found and writable (no recent ComfyUI images to compare yet)"}` : "✗ " + (t.error || "Not usable");
      } catch (e) { C.pv.dirMsg = "✗ " + e.message; }
      return paintPanel();
    }
    if (a === "vsavedirs") {
      const r = await privacySet({ outputDir: panelVal(".vp-out"), tempDir: panelVal(".vp-tmp") === v.tempDir && !v.outputDir ? "" : panelVal(".vp-tmp"), inputDir: panelVal(".vp-in") === v.inputDir && !v.outputDir ? "" : panelVal(".vp-in") });
      if (r) { C.pv.dirMsg = r.dirOk ? "✓ Saved" : "✗ Saved, but that folder doesn't exist"; paintPanel(); }
      return;
    }
    if (a === "vmigrate") return protectExisting(!!C.pv.all);
    if (a === "vthumbs") return removeThumbs();
  }
  async function autoDir() { try { const d = await vapi("/detect", {}); return d.ok ? d.outputDir : undefined; } catch { return undefined; } }
  async function lockNow() {
    try { await vapi("/lock", {}); } catch {}
    if (C.vault) C.vault.unlocked = false;
    setSess(""); dropVaultBlobs(); repaintAll(); toast("Locked");
  }
  // Browser-side idle lock too, so decrypted images on screen go away even if the page stays open.
  let lastAct = Date.now();
  for (const ev of ["pointerdown", "keydown", "wheel", "touchstart"]) document.addEventListener(ev, () => { lastAct = Date.now(); }, { passive: true, capture: true });
  setInterval(() => { if (pwMode() && C.vault.unlocked && C.sessIdle && Date.now() - lastAct > C.sessIdle * 60_000) lockNow(); }, 20_000);
  function openUnlock() {
    if (!pwMode() || !vLocked()) return Promise.resolve(true);
    if (C.unlockP) return C.unlockP;
    C.unlockP = new Promise((resolve) => {
      const ov = document.createElement("div");
      ov.className = "cf-modal-ov";
      ov.innerHTML = `<div class="cf-modal" role="dialog" aria-modal="true" aria-label="Unlock images">
        <div class="cf-modal-h">${LOCK_SVG}<h3>Unlock your images</h3></div>
        <p class="muted small">Your ComfyUI images are encrypted on your PC. Enter your protection password to view them in this browser.</p>
        <form class="vu-form">
          <label class="cf-l"><span class="vu-lab">Password</span><input type="password" class="vu-pw" autocomplete="current-password" required/></label>
          <label class="cf-l">Lock again after<select class="vu-idle">${IDLE_OPTS.map(([n, l]) => `<option value="${n}" ${Number(C.vault?.idleMinutes ?? 15) === n ? "selected" : ""}>${l}</option>`).join("")}</select></label>
          <div class="msg error small vu-err hidden"></div>
          <div class="row-btns"><button type="submit" class="btn primary">Unlock</button><button type="button" class="btn" data-u="cancel">Cancel</button><span class="spacer"></span><button type="button" class="link small" data-u="rec">Use recovery key</button></div>
        </form></div>`;
      document.body.appendChild(ov);
      let rec = false;
      const pw = ov.querySelector(".vu-pw"), errEl = ov.querySelector(".vu-err");
      const done = (v) => { ov.remove(); document.removeEventListener("keydown", esc_, true); resolve(v); };
      const esc_ = (e) => { if (e.key === "Escape") { e.stopPropagation(); done(false); } };
      document.addEventListener("keydown", esc_, true);
      ov.addEventListener("click", (e) => {
        if (e.target === ov || e.target.closest('[data-u="cancel"]')) return done(false);
        if (e.target.closest('[data-u="rec"]')) { rec = !rec; ov.querySelector(".vu-lab").textContent = rec ? "Recovery key" : "Password"; pw.type = rec ? "text" : "password"; pw.placeholder = rec ? "XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" : ""; e.target.textContent = rec ? "Use password" : "Use recovery key"; pw.value = ""; pw.focus(); }
      });
      ov.querySelector("form").addEventListener("submit", async (e) => {
        e.preventDefault();
        const sub = ov.querySelector('button[type="submit"]');
        sub.disabled = true; sub.textContent = "Unlocking…"; errEl.classList.add("hidden");
        try {
          const idle = Number(ov.querySelector(".vu-idle").value);
          const r = await vapi("/unlock", { [rec ? "recoveryKey" : "password"]: pw.value, idleMinutes: idle });
          pw.value = "";
          setSess(r.session); C.sessIdle = r.idleMinutes; lastAct = Date.now();
          if (C.vault) { C.vault.unlocked = true; window.LMWRoleplay?.onVaultChange?.(); }
          done(true);
          await loadVault(); onUnlocked();
          toast(rec ? "Unlocked with the recovery key. Set a new password in ⚙ → Privacy." : "Unlocked");
        } catch (x) {
          errEl.textContent = x.status === 429 ? `Too many wrong tries. Wait ${x.retryAfter || 60} s and try again.` : x.status === 403 ? (rec ? "That recovery key is wrong." : "Wrong password.") + (x.retryAfter ? ` Wait ${x.retryAfter} s before the next try.` : "") : x.message;
          errEl.classList.remove("hidden");
          sub.disabled = false; sub.textContent = "Unlock"; pw.select();
        }
      });
      setTimeout(() => pw.focus(), 30);
    }).finally(() => { C.unlockP = null; });
    return C.unlockP;
  }
  function showRecovery(key) {
    const ov = document.createElement("div");
    ov.className = "cf-modal-ov";
    ov.innerHTML = `<div class="cf-modal" role="dialog" aria-modal="true" aria-label="Recovery key">
      <div class="cf-modal-h"><span style="font-size:22px">🗝</span><h3>Save your recovery key</h3></div>
      <p class="small">If you forget your password, this key is the only other way to open your images. It's shown <b>only this once</b>. Copy it somewhere safe that isn't this PC (a password manager, or on paper).</p>
      <div class="vp-reckey" tabindex="0">${esc(key)}</div>
      <div class="row-btns"><button type="button" class="btn sm" data-r="copy">Copy</button><span class="spacer"></span><button type="button" class="btn primary sm" data-r="done">I saved it</button></div></div>`;
    document.body.appendChild(ov);
    ov.addEventListener("click", async (e) => {
      const a = e.target.closest("[data-r]")?.dataset.r;
      if (a === "copy") { const ok = await L.copyText(key); toast(ok ? "Recovery key copied" : "Couldn't copy. Select it and copy by hand.", !ok); }
      if (a === "done") { if (await lmwAsk("Did you save the recovery key? It won't be shown again.", { ok: "Yes, I saved it" })) ov.remove(); }
    });
  }
  async function allRows(cols) {
    const out = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb.from("comfy_generations").select(cols).order("created_at").range(from, from + 999);
      if (error) throw new Error(error.message);
      out.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    return out;
  }
  async function protectExisting(all) {
    const v = C.vault;
    if (!protOn()) return toast("Turn protection on first", true);
    if (!v.outputDir) return toast("Set ComfyUI's output folder first (Auto-detect)", true);
    if (!(await lmwAsk(`Encrypt ${all ? "every image in ComfyUI's output folder" : "the images this site made"} and delete the plain files? ${v.hidePrompts ? "Their prompts and chat titles are hidden in your account too. " : ""}ComfyUI's own history will show them as missing.`, { ok: "Encrypt" }))) return;
    const set = (o) => { C.mig = { ...(C.mig || {}), ...o }; if (C.panel?.tab === "privacy") paintPanel(); };
    set({ state: "running", msg: "Reading your image records…", done: 0, total: 0 });
    try {
      const rows = await allRows("id,conversation_id,images,thumb,params,workflow,prompt_id,status");
      const keyOf = (im) => `${im.type || "output"}/${im.subfolder || ""}/${im.filename}`;
      const files = [];
      for (const r of rows) for (const im of r.images || []) if (im && !im.vault && im.filename && (im.type || "output") !== "temp") files.push({ filename: im.filename, subfolder: im.subfolder || "", type: im.type || "output" });
      await vapi("/migrate", { files, all, promptIds: rows.map((r) => r.prompt_id).filter(Boolean) });
      let m;
      for (;;) { m = await vapi("/migrate"); set({ msg: `Encrypting… ${m.done || 0} of ${m.total || 0}`, done: m.done || 0, total: m.total || 0 }); if (m.state !== "running") break; await new Promise((r) => setTimeout(r, 600)); }
      if (m.state === "error") throw new Error(m.error || "Migration failed");
      set({ msg: "Updating your records…" });
      const hide = hidePrompts();
      const toSeal = rows.filter((r) => hide && !r.params?.sealed && (r.params?.positive || r.params?.negative || r.workflow));
      const sealed = new Map();
      for (let i = 0; i < toSeal.length; i += 40) {
        const part = toSeal.slice(i, i + 40);
        const res = await vapi("/seal", { texts: part.map((r) => JSON.stringify({ positive: r.params?.positive || "", negative: r.params?.negative || "", workflow: r.workflow || null })) });
        part.forEach((r, k) => sealed.set(r.id, res.sealed[k]));
      }
      let changed = 0;
      for (const r of rows) {
        const imgs = (r.images || []).map((im) => (im && !im.vault && im.filename && m.map?.[keyOf(im)] ? { vault: m.map[keyOf(im)].vault, w: m.map[keyOf(im)].w, h: m.map[keyOf(im)].h } : im));
        const patch = {};
        if (JSON.stringify(imgs) !== JSON.stringify(r.images || [])) patch.images = imgs;
        if (r.thumb) patch.thumb = null;
        if (r.params?.init?.preview) patch.params = { ...r.params, init: stripInit(r.params.init) };
        if (sealed.has(r.id)) { patch.params = { ...(patch.params || r.params || {}), positive: "", negative: "", sealed: sealed.get(r.id) }; patch.workflow = null; }
        if (!Object.keys(patch).length) continue;
        const { error } = await sb.from("comfy_generations").update(patch).eq("id", r.id);
        if (error) throw new Error(error.message);
        const g = C.gens.get(r.id); if (g) Object.assign(g, patch);
        changed++;
        if (changed % 10 === 0) set({ msg: `Updating your records… ${changed}` });
      }
      if (hide) {
        await sb.from("conversations").update({ title: "Private image" }).eq("mode", "comfy");
        for (const c of state.conversations) if (L.convMode(c) === "comfy") c.title = "Private image";
        L.renderSidebar();
      }
      if (m.extra?.length) {
        set({ msg: `Adding ${m.extra.length} other image${m.extra.length === 1 ? "" : "s"} to the gallery…` });
        const c = await L.createConversation(hide ? "Private image" : "Protected from ComfyUI's folder", null, "comfy");
        for (let i = 0; i < m.extra.length; i += 100) {
          const { error } = await sb.from("comfy_generations").insert(m.extra.slice(i, i + 100).map((x) => ({ conversation_id: c.id, client_id: clientId, status: "done", params: { mode: "import" }, images: [{ vault: x.vault, w: x.w, h: x.h }] })));
          if (error) throw new Error(error.message);
        }
        L.renderSidebar();
      }
      const n = Object.values(m.map || {}).filter(Boolean).length + (m.extra?.length || 0);
      const missing = Object.values(m.map || {}).filter((x) => x === null).length;
      set({ state: "done", msg: `✓ Protected ${n} image${n === 1 ? "" : "s"}${missing ? ` · ${missing} were already gone from the PC` : ""} · updated ${changed} record${changed === 1 ? "" : "s"}` });
      G.missing.clear(); C.blobs.forEach((u) => URL.revokeObjectURL(u)); C.blobs.clear();
      await loadVault(); repaintAll(); if (G.tab === "gallery") galLoad(true);
    } catch (e) { set({ state: "error", msg: "✗ " + (e.message || e) }); }
  }
  async function removeThumbs() {
    if (!(await lmwAsk("Remove every stored image thumbnail from your account? Images still show from your PC when the helper is on.", { ok: "Remove", danger: true }))) return;
    const { error, count } = await sb.from("comfy_generations").update({ thumb: null }, { count: "exact" }).not("thumb", "is", null);
    if (error) return toast(error.message, true);
    for (const g of C.gens.values()) g.thumb = null;
    if (protOn() && prefs().params.init) { prefs().params.init = null; savePrefs(); }
    toast(`Removed ${count ?? "all"} thumbnail${count === 1 ? "" : "s"}`);
    repaintAll();
  }

  // ---------- sidebar gallery ----------
  const PAGE = 48;
  const G = {
    tab: "chats", rows: [], done: false, loading: false, offset: 0, req: 0,
    q: "", scope: "all", ckpt: "", favOnly: false, sort: "newest",
    selectOn: false, selected: new Set(), missing: new Set(),
    ckpts: [], wired: false, observer: null, filtersOpen: false,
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
  // Vault images only need the helper (not ComfyUI); plain images need ComfyUI too.
  const imgOffline = (im) => (im?.vault ? !base() || !!C.infoKind : galOffline());
  function galUpdateNote() {
    const note = $("#gallery-note");
    if (!note) return;
    if (G.tab !== "gallery") { note.classList.add("hidden"); note.textContent = ""; return; }
    if (!base() || C.infoKind) {
      note.classList.remove("hidden");
      note.textContent = protOn() || C.vault?.hasKeys ? "Can't reach the helper. Protected images are only on your PC, so they show when it's back." : "Can't reach the helper. Thumbnails stay here; full-size images need the PC.";
    } else if (galOffline() && !(C.vault?.count)) {
      note.classList.remove("hidden");
      note.textContent = "ComfyUI isn't reachable. Showing saved thumbnails. Full-size images need the PC.";
    } else { note.classList.add("hidden"); note.textContent = ""; }
  }
  const defaultGalMedia = () => (isMusic() ? "music" : isVideo() ? "video" : "image");
  function setGalMedia(m, render = true) {
    G.media = ["all", "image", "video", "music"].includes(m) ? m : "all";
    $("#gallery-media")?.querySelectorAll("button[data-gm]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.gm === G.media ? "true" : "false"));
    if (render && G.tab === "gallery") galRender();
  }
  function openGallery() {
    galWire();
    setGalMedia(defaultGalMedia(), false);
    setSideTab("gallery", true);
    if (L.isPhoneUi()) { $("#sidebar")?.classList.add("open"); $("#scrim")?.classList.add("open"); }
  }
  function setSideTab(tab, persist = true) {
    G.tab = tab === "gallery" ? "gallery" : "chats";
    if (persist) { prefs().galleryTab = G.tab; savePrefs(); }
    const on = isComfyAny() && G.tab === "gallery";
    document.body.classList.toggle("gallery-on", on);
    document.body.classList.toggle("gal-selecting", on && G.selectOn);
    const tabs = $("#side-tabs");
    if (tabs) {
      tabs.classList.toggle("hidden", !isComfyAny());
      tabs.querySelectorAll("[data-tab]").forEach((b) => { if (b.dataset.tab !== "loras") b.setAttribute("aria-selected", b.dataset.tab === G.tab ? "true" : "false"); });
    }
    $("#gallery-tools")?.classList.toggle("hidden", !on);
    $("#gallery-list")?.classList.toggle("hidden", !on);
    if (on) { galReset(); galLoad(true); } else galUpdateNote();
  }
  function galActivate() {
    galWire();
    setGalMedia(defaultGalMedia(), false);
    setSideTab(prefs().galleryTab || "chats", false);
  }
  function galDeactivate() {
    document.body.classList.remove("gallery-on", "gal-selecting");
    $("#side-tabs")?.classList.add("hidden");
    $("#gallery-tools")?.classList.add("hidden");
    $("#gallery-list")?.classList.add("hidden");
  }
  function galOnSidebar() {
    if (vaultWasOpen && vaultOpen()) loadTitles();
    if (isComfyAny()) {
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
      if (b.dataset.tab === "loras") { if (L.isPhoneUi()) { $("#sidebar")?.classList.remove("open"); $("#scrim")?.classList.remove("open"); } return window.LMWLoras?.open?.("library"); }
      setSideTab(b.dataset.tab);
    });
    let qT = null;
    $("#gallery-search")?.addEventListener("input", (e) => { G.q = e.target.value; clearTimeout(qT); qT = setTimeout(() => galLoad(true), 200); });
    $("#gallery-media")?.addEventListener("click", (e) => { const b = e.target.closest("button[data-gm]"); if (b) setGalMedia(b.dataset.gm, true); });
    $("#gallery-scope")?.addEventListener("change", (e) => { G.scope = e.target.value; galPaintFilterBadge(); galLoad(true); });
    $("#gallery-ckpt")?.addEventListener("change", (e) => { G.ckpt = e.target.value; galPaintFilterBadge(); galLoad(true); });
    $("#gallery-sort")?.addEventListener("change", (e) => { G.sort = e.target.value; galPaintFilterBadge(); galLoad(true); });
    $("#gallery-filters-btn")?.addEventListener("click", () => galSetFiltersOpen(!G.filtersOpen));
    $("#gallery-filter-panel")?.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && G.filtersOpen) { e.stopPropagation(); galSetFiltersOpen(false); $("#gallery-filters-btn")?.focus(); }
    });
    $("#gallery-fav")?.addEventListener("click", () => {
      G.favOnly = !G.favOnly;
      $("#gallery-fav").setAttribute("aria-pressed", G.favOnly ? "true" : "false");
      galPaintFilterBadge();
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
    document.addEventListener("visibilitychange", () => { if (!document.hidden && G.tab === "gallery" && isComfyAny()) galLoad(true); });
  }
  function galSetFiltersOpen(on) {
    G.filtersOpen = !!on;
    $("#gallery-filter-panel")?.classList.toggle("hidden", !G.filtersOpen);
    $("#gallery-filters-btn")?.setAttribute("aria-expanded", G.filtersOpen ? "true" : "false");
  }
  // Count of filters that differ from their defaults (chat scope, model, sort, favorites only).
  function galActiveFilters() {
    return (G.scope !== "all" ? 1 : 0) + (G.ckpt ? 1 : 0) + (G.sort !== "newest" ? 1 : 0) + (G.favOnly ? 1 : 0);
  }
  function galPaintFilterBadge() {
    const n = galActiveFilters();
    const b = $("#gallery-filters-n");
    if (b) { b.textContent = n ? String(n) : ""; b.classList.toggle("hidden", !n); }
    const btn = $("#gallery-filters-btn");
    if (btn) {
      btn.classList.toggle("on", n > 0);
      btn.dataset.active = String(n);
      btn.setAttribute("aria-label", n ? "Filters, " + n + " active" : "Filters");
      btn.title = n ? "Filters (" + n + " active)" : "Filters";
    }
    $("#gallery-filter-panel")?.querySelectorAll("select").forEach((sel) => {
      const def = sel.id === "gallery-scope" ? "all" : sel.id === "gallery-sort" ? "newest" : "";
      sel.classList.toggle("gal-changed", sel.value !== def);
    });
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
    if (q && !(prm(g).positive || "").toLowerCase().includes(q)) return false;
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
      .select(genCols())
      .order("created_at", { ascending: G.sort === "oldest" })
      .range(G.offset, G.offset + PAGE - 1);
    if (G.favOnly) q = q.eq("favorited", true);
    if (G.scope === "current") {
      if (!state.currentId) { G.loading = false; G.done = true; galRender(); return; }
      q = q.eq("conversation_id", state.currentId);
    }
    if (G.q.trim() && !hidePrompts()) q = q.filter("params->>positive", "ilike", "%" + G.q.trim().replace(/%/g, "\\%") + "%");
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
    ensureOpen(G.rows);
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
    galPaintFilterBadge();
  }
  function galItems(rows) {
    const out = [];
    const media = G.media || "all";
    for (const g of galSorted(rows.filter(galMatch))) {
      if (PENDING.includes(g.status) || g.status === "error" || g.status === "interrupted") {
        if (!(g.images || []).length && K().matchesGalleryMedia(null, g, media)) out.push({ g, i: 0, pending: PENDING.includes(g.status) });
      }
      (g.images || []).forEach((im, i) => { if (K().matchesGalleryMedia(im, g, media)) out.push({ g, i, im }); });
    }
    return out;
  }
  function galRender() {
    const list = $("#gallery-list"); if (!list) return;
    galUpdateNote();
    const items = galItems(G.rows);
    const bar = pwMode() ? (vLocked()
      ? `<div class="gal-lockbar locked">${LOCK_SVG}<span>Gallery locked</span><button type="button" class="btn sm primary" data-gl="unlock">Unlock</button></div>`
      : `<div class="gal-lockbar"><span>🔓 Unlocked</span><button type="button" class="btn sm" data-gl="lock" title="Lock this browser now">Lock</button></div>`) : "";
    if (!items.length && !G.loading) {
      let msg = G.media === "music" ? "No songs yet. Describe a song and press 🎵." : G.media === "video" ? "No videos yet. Describe a video and press 🎬." : "No images yet. Describe an image and press 🎨.";
      if (G.q || G.ckpt || G.favOnly) msg = "No matches.";
      else if (G.scope === "current" && !state.currentId) msg = "Open a session to filter to it, or switch to All chats.";
      else if (G.scope === "current") msg = "Nothing in this chat yet.";
      list.innerHTML = bar + `<div class="gal-empty">${msg}</div>`;
      return;
    }
    const parts = [];
    if (ldOn() && !vLocked()) {
      const held = items.filter((it) => it.im && ldHeld(it.im) && !ldCached(it.im)).length;
      if (held) parts.push(`<div class="gal-ldbar"><span>Low data: tap Load on an image to see it</span><button type="button" class="btn sm" data-gl="ldall">Load all (${held})</button></div>`);
    }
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
    list.innerHTML = bar + parts.join("");
    list.querySelectorAll(".gal-tile img[data-fill]").forEach((img) => galObserve(img));
    galPaintSelected();
    galWatch();
  }
  function galTileHtml(it) {
    const { g, i, im, pending } = it;
    const k = galKey(g, i);
    const p = prm(g);
    const alt = esc((p.hidden ? "Protected image" : p.positive || "Generated image").slice(0, 80));
    const cls = ["gal-tile"];
    const locked = !pending && vLocked();
    if (pending) cls.push("pending");
    if (locked) cls.push("locked");
    if (im && G.missing.has(imKey(im))) cls.push("missing");
    if (G.selected.has(k)) cls.push("sel");
    const live = pending ? (liveText(g) || "Queued") : "";
    const pct = pending && g.live?.kind === "sampling" && g.live.pct != null ? g.live.pct : (pending && g.status === "running" ? 4 : 0);
    const held = !pending && !locked && !!im && ldHeld(im) && !ldCached(im);
    if (held) cls.push("ld-held");
    const audOut = !pending && im && K().isAudioOutput(im);
    const vidOut = !pending && im && !audOut && K().isVideoOutput(im);
    if (audOut) cls.push("is-audio");
    if (vidOut) cls.push("is-video");
    const src = held ? "" : pending && g.live?.preview && !ldOn() ? g.live.preview : (i === 0 && thumbOf(g) ? thumbOf(g) : "");
    const n = (g.images || []).length;
    if (locked) return `<button type="button" class="${cls.join(" ")}" data-k="${esc(k)}" data-id="${esc(g.id)}" data-i="${i}" title="Locked" aria-label="Locked"><div class="gal-lock">${LOCK_SVG}</div>${g.favorited ? `<span class="gal-star" title="Favorite">★</span>` : ""}<span class="gal-check" aria-hidden="true">✓</span></button>`;
    return `<button type="button" class="${cls.join(" ")}" data-k="${esc(k)}" data-id="${esc(g.id)}" data-i="${i}" title="${alt}" aria-label="${held ? alt + " (not loaded, Load)" : alt}">
      ${held ? ldPhHtml(im, g, false) : audOut ? (() => { const pp = prm(g), dur = pp.seconds ? `${pp.seconds}s` : ""; return `<div class="gal-aud-thumb"><span class="gal-kind-ic" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg></span><div class="gal-tile-name">${esc((pp.hidden ? "Protected audio" : (pp.positive || im.filename || "Song")).slice(0, 40))}</div>${dur ? `<span class="gal-corner">${esc(dur)}</span>` : ""}</div>`; })() : vidOut ? `<div class="gal-vid-thumb"><span class="gal-kind-ic gal-play-ic" aria-hidden="true"><svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"/></svg></span></div>` : src ? `<img alt="${alt}" src="${esc(src)}" ${src.startsWith("data:") || src.startsWith("blob:") ? "" : `data-fill="1"`} loading="lazy"/>` : (im ? `<img alt="${alt}" data-fill="1" loading="lazy"/>` : "")}
      ${pending ? `<div class="gal-pending">${g.live?.preview ? "" : `<span class="spinner sm"></span>`}<span class="gal-pl">${esc(live)}</span></div><div class="gal-prog"><i style="width:${pct}%"></i></div>` : ""}
      ${!pending && im && G.missing.has(imKey(im)) ? `<div class="gal-miss">Missing on PC</div>` : ""}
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
    if (tile.classList.contains("ld-held")) return;
    const g = C.gens.get(tile.dataset.id) || G.rows.find((x) => x.id === tile.dataset.id);
    const i = Number(tile.dataset.i) || 0;
    const im = g?.images?.[i];
    if (!g || !im) return;
    if (vLocked()) return;
    { const k = imKey(im), have = C.blobs.get(k) || C.blobs.get(k + "#pfull") || C.blobs.get(k + "#p768") || C.blobs.get(k + "#p360") || C.blobs.get(k + "#pv") || C.blobs.get(k + "#disp"); if (have) { img.src = have; return; } }   // already in memory: no second download for a thumbnail
    if (i === 0 && thumbOf(g) && !img.getAttribute("src")) img.src = thumbOf(g);
    const key = imKey(im);
    if (G.missing.has(key)) { tile.classList.add("missing"); if (!tile.querySelector(".gal-miss")) galMarkMissing(tile); return; }
    if (imgOffline(im)) {
      if (!img.getAttribute("src") && thumbOf(g) && i === 0) img.src = thumbOf(g);
      else if (!img.getAttribute("src")) galMarkMissing(tile, "offline");
      return;
    }
    try { const u = await imageUrl(im, true); if (img.isConnected) img.src = u; }
    catch (err) {
      if (err.missing) { galMarkMissing(tile); return; }
      if (err.locked) return;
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
      if (g.live?.preview && !ldOn()) {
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
  // Load one held gallery tile (in place, so the rest of the gallery isn't rebuilt).
  function ldFillTile(tile, g, i) {
    const im = g?.images?.[i]; if (!tile || !im) return;
    tile.classList.remove("ld-held");
    tile.querySelector(".ld-ph")?.remove();
    let img = tile.querySelector("img");
    if (!img) { img = document.createElement("img"); img.alt = ""; img.loading = "lazy"; tile.prepend(img); }
    img.dataset.fill = "1";
    galFillImg(img);
    ldPaintBar();
  }
  // An image loaded somewhere (viewer, chat card) also fills its held gallery tile / chat card, if on screen.
  function ldSyncTiles(im) {
    const k = ldId(im);
    document.querySelectorAll(".gal-tile.ld-held").forEach((t) => {
      const g = C.gens.get(t.dataset.id) || G.rows.find((x) => x.id === t.dataset.id);
      const m = g?.images?.[Number(t.dataset.i) || 0];
      if (m && ldId(m) === k) ldFillTile(t, g, Number(t.dataset.i) || 0);
    });
    for (const g of C.gens.values()) if (g.el?.isConnected && (g.images || []).some((m) => ldId(m) === k) && g.el.querySelector(".ld-ph")) paintCard(g);
  }
  // Data saver changed (Settings) or the browser's connection changed: rebuild what's on screen.
  let ldWas = null;
  function ldRefresh() {
    const m = netMode(); if (m === ldWas) return;
    const prevWas = ldWas; ldWas = m;
    if (prevWas !== null && (prevWas === "off") !== (m === "off") && C.ws && C.ws.readyState <= 1) {
      try { C.ws.close(); } catch {}
      setTimeout(() => connectWs(), 100);
    }
    repaintAll();
    try { gpCurrent?.network(); } catch {}
    try { window.LMWAiImage?.ldRefresh?.(); } catch {}
  }
  window.addEventListener("lmw:netmode", () => setTimeout(ldRefresh, 0));
  $("#set-datasaver")?.addEventListener("change", () => setTimeout(ldRefresh, 0));
  try { navigator.connection?.addEventListener?.("change", () => ldRefresh()); } catch {}
  function ldPaintBar() {
    const list = $("#gallery-list"); const bar = list?.querySelector(".gal-ldbar"); if (!list) return;
    const held = [...list.querySelectorAll(".gal-tile.ld-held")].length;
    if (!held || !ldOn() || vLocked()) { bar?.remove(); return; }
    const b = bar?.querySelector('[data-gl="ldall"]'); if (b) b.textContent = `Load all (${held})`;
  }
  // 2.3.1: "Load all (N)" unlocks EVERY held tile in the gallery list, on screen or scrolled far off (it used to skip
  // tiles outside the visible area ±200 px, so the bar stayed and off-screen tiles kept their Load placeholder).
  // Unlocked tiles get their <img loading="lazy"> and are filled through the gallery's IntersectionObserver, so a tile
  // only asks the PC / vault for its picture when it comes near the visible area: gentle on a slow link.
  function ldLoadAll() {
    const list = $("#gallery-list"); if (!list || vLocked()) return;
    const todo = [];
    let rerender = false;
    for (const t of [...list.querySelectorAll(".gal-tile.ld-held")]) {
      const g = C.gens.get(t.dataset.id) || G.rows.find((x) => x.id === t.dataset.id);
      const i = Number(t.dataset.i) || 0;
      const im = g?.images?.[i];
      if (!im) continue;
      ldAllow(im);
      if (K().isAudioOutput(im) || K().isVideoOutput(im)) rerender = true;
      else todo.push([t, g, i]);
    }
    // Audio / video tiles show their own thumbnail markup, so rebuild the list once for them; image tiles unlock in place.
    if (rerender) galRender();
    else for (const [t, g, i] of todo) ldUnlockTile(t, g, i);
    ldPaintBar();
  }
  // Unlock a held tile in place without fetching yet: audio / video tiles get their normal thumbnail back (a re-render),
  // image tiles get a lazy <img> that loads when it nears the screen.
  function ldUnlockTile(tile, g, i) {
    const im = g?.images?.[i]; if (!tile || !im) return;
    tile.classList.remove("ld-held");
    tile.querySelector(".ld-ph")?.remove();
    tile.setAttribute("aria-label", (tile.getAttribute("aria-label") || "").replace(/ \(not loaded, Load\)$/, ""));
    let img = tile.querySelector("img");
    if (!img) { img = document.createElement("img"); img.alt = ""; tile.prepend(img); }
    img.loading = "lazy"; img.decoding = "async";
    img.dataset.fill = "1";
    galObserve(img);
  }
  function onGalClick(e) {
    const gl = e.target.closest("[data-gl]")?.dataset.gl;
    if (gl === "unlock") return openUnlock();
    if (gl === "lock") return lockNow();
    if (gl === "ldall") return ldLoadAll();
    const ld = e.target.closest('[data-ld="load"]');
    if (ld) {
      const t = ld.closest(".gal-tile");
      const gg = t && (C.gens.get(t.dataset.id) || G.rows.find((x) => x.id === t.dataset.id));
      const im = gg?.images?.[Number(t.dataset.i) || 0];
      if (im && !vLocked()) { ldAllow(im); ldFillTile(t, gg, Number(t.dataset.i) || 0); }
      return;
    }
    const tile = e.target.closest(".gal-tile"); if (!tile) return;
    if (tile.classList.contains("locked") && !G.selectOn) { openUnlock(); return; }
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

  let zoomRO = null;
  function closeLightbox() {
    if (!G.lb) return;
    zoomRO?.disconnect(); zoomRO = null;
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
    let shownKey = null;
    const paintMeta = () => {
      const { g: gg, i: ii, im } = cur();
      const p = prm(gg);
      const bits = [];
      const add = (label, v) => { if (v != null && v !== "") bits.push(`<span><strong>${label}</strong> ${esc(String(v))}</span>`); };
      add("Seed", p.seed);
      add("Steps", p.steps);
      add("CFG", p.cfg);
      add("Sampler", p.sampler ? p.sampler + (p.scheduler ? "/" + p.scheduler : "") : "");
      add("Size", p.width && p.height ? `${p.width}×${p.height}` : "");
      if (p.loader === "split" && p.unet && !p.media && p.mode !== "advanced") { add("Diffusion model", galCkptName(p.unet)); add("Text encoder", [p.clip, p.clip2].filter(Boolean).map(galCkptName).join(" + ")); add("VAE", galCkptName(p.vae)); }
      else add("Checkpoint", galCkptName(p.ckpt));
      if (p.loras?.length) add("LoRAs", p.loras.map((l) => `${galCkptName(l.name)} ${l.strength}`).join(", "));
      add("Workflow", p.workflowName || (p.mode === "advanced" ? "custom workflow" : ""));
      add("Date", gg.created_at ? new Date(gg.created_at).toLocaleString() : "");
      const n = list.length;
      meta.innerHTML = `
        <p class="gal-lb-prompt">${p.hidden ? "🔒 Prompt hidden" : esc(p.positive || "(no prompt)")}</p>
        ${p.negative ? `<p class="muted small">Negative: ${esc(p.negative)}</p>` : ""}
        <div class="gal-lb-kv">${bits.join("")}${n ? `<span>${im ? (ii + 1) : "1"} / ${n}${im?.filename ? " · " + esc(im.filename) : im?.vault ? " · 🔒 protected" : ""}</span>` : ""}</div>
        <div class="gal-lb-acts">
          ${im && previewsOn() && !vLocked() && !(ldHeld(im) && !ldCached(im)) ? (C.blobs.has(imKey(im)) || C.blobs.has(imKey(im) + "#pfull") ? `<span class="gal-lb-full muted small" title="Full resolution is shown">Full image ✓</span>` : `<button type="button" class="btn sm gal-lb-full" data-lb="full" title="Load the original file (the viewer shows a downscaled preview)">Full image${ldSize(im, gg) ? " · " + esc(ldSize(im, gg)) : ""}</button>`) : ""}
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
      // A new image starts at 1x (a repaint of the same image, e.g. vault lock/unlock, keeps the zoom).
      const zk = im ? imKey(im) : "none:" + idx; if (zk !== shownKey) { shownKey = zk; resetZoom(); }
      navBtns();
      paintMeta();
      miss.classList.add("hidden"); img.classList.remove("hidden"); img.removeAttribute("src");
      if (pending && !im) {
        if (gg.live?.preview && !ldOn()) img.src = gg.live.preview;
        else if (thumbOf(gg) && !ldOn()) img.src = thumbOf(gg);
        else { img.classList.add("hidden"); miss.classList.remove("hidden"); miss.textContent = liveText(gg) || "Generating…"; }
        return;
      }
      if (!im) { img.classList.add("hidden"); miss.classList.remove("hidden"); miss.textContent = "No image"; return; }
      if (vLocked()) {
        img.classList.add("hidden"); miss.classList.remove("hidden");
        miss.innerHTML = `${LOCK_SVG}<span>Locked</span><button type="button" class="btn sm primary" data-lb="unlock">Unlock</button>`;
        return;
      }
      // Low data: an image the user hasn't tapped Load on isn't fetched, not even the saved thumbnail.
      if (ldHeld(im) && !ldCached(im)) {
        img.classList.add("hidden"); miss.classList.remove("hidden");
        const size = ldSize(im, gg), dims = ldDims(im, gg);
        miss.innerHTML = `<span class="ld-lb-ic" aria-hidden="true">🖼</span><button type="button" class="btn sm primary" data-lb="ldload">Load${size ? " · " + esc(size) : ""}</button>${dims ? `<span class="muted small">${esc(dims.replace(" / ", "×"))}</span>` : ""}<span class="muted small">Low data is on</span>`;
        return;
      }
      const key = imKey(im);
      const offline = imgOffline(im);
      const oldVid = stage.querySelector("video.lb-video");
      if (oldVid) oldVid.remove();
      const oldAud = stage.querySelector(".lb-audio-wrap");
      if (oldAud) oldAud.remove();
      try {
        if (G.missing.has(key)) throw Object.assign(new Error("missing on PC"), { missing: true });
        if (offline) throw Object.assign(new Error("offline"), { offline: true });
        if (K().isAudioOutput(im)) {
          img.classList.add("hidden");
          const pp = prm(gg), bdg = audioFormatBadge(im), lyr = !pp.hidden && typeof pp.lyrics === "string" && pp.lyrics.trim() ? pp.lyrics.trim() : "";
          const wrap = document.createElement("div");
          wrap.className = "lb-audio-wrap";
          wrap.innerHTML = `<span class="lb-audio-ic" aria-hidden="true">🎵</span><div class="gal-tile-meta"><span class="cf-audio-badge">${esc(bdg)}</span>${pp.seconds ? `<span class="cf-audio-meta">${esc(String(pp.seconds))}s</span>` : ""}</div><div class="small">${esc(im.filename || fileNameOf(im))}</div>`;
          const a = document.createElement("audio");
          a.className = "lb-audio";
          a.controls = true; a.autoplay = true; a.preload = "metadata";
          a.src = await imageUrl(im, "full");
          wrap.appendChild(a);
          if (lyr) {
            const det = document.createElement("details");
            det.className = "cf-audio-lyrics";
            det.innerHTML = `<summary>Lyrics</summary><pre>${esc(lyr)}</pre>`;
            wrap.appendChild(det);
          }
          stage.appendChild(wrap);
        } else if (K().isVideoOutput(im)) {
          img.classList.add("hidden");
          const v = document.createElement("video");
          v.className = "lb-video";
          v.controls = true; v.autoplay = true; v.playsInline = true; v.loop = true; v.preload = "metadata";
          v.src = await imageUrl(im, "full");
          stage.appendChild(v);
        } else {
          await loadProgressiveImg(img, im);
        }
      } catch (e) {
        if (e.locked) { img.classList.add("hidden"); miss.classList.remove("hidden"); miss.innerHTML = `${LOCK_SVG}<span>Locked</span><button type="button" class="btn sm primary" data-lb="unlock">Unlock</button>`; }
        else if (e.missing) {
          G.missing.add(key);
          if (thumbOf(gg) && ii === 0) { img.src = thumbOf(gg); miss.classList.remove("hidden"); miss.textContent = "Missing on PC"; miss.style.position = "absolute"; miss.style.inset = "auto 8px 8px 8px"; miss.style.flex = "none"; }
          else { img.classList.add("hidden"); miss.classList.remove("hidden"); miss.textContent = "Missing on PC"; }
        } else if (thumbOf(gg) && ii === 0) {
          img.src = thumbOf(gg);
          miss.classList.remove("hidden");
          miss.textContent = "Full-size image needs the PC";
          miss.style.position = "absolute"; miss.style.inset = "auto 8px 8px 8px"; miss.style.flex = "none";
        } else { img.classList.add("hidden"); miss.classList.remove("hidden"); miss.textContent = "Full-size image needs the PC"; }
      }
    };
    const go = (d) => { if (list.length < 2) return; idx = (idx + d + list.length) % list.length; resetZoom(); paintImg(); };
    const key = (e) => {
      if (e.key === "Escape") { e.stopPropagation(); closeLightbox(); }
      else if (e.key === "ArrowRight") { e.preventDefault(); go(1); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); go(-1); }
    };
    // Pinch / double-tap zoom + pan (Pointer Events, no library). Transform: translate(tx,ty) scale(s), origin at the image centre.
    const Z = { s: 1, tx: 0, ty: 0 };
    const pts = new Map(); // active pointers on the stage
    let gest = null, pinch = null, lastTap = { t: 0, x: 0, y: 0 };
    const zoomed = () => Z.s > 1.01;
    const span = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    // Stage box and the image's layout box (untransformed) in client coordinates. offsetLeft is from the stage's padding edge.
    const geom = () => {
      const r = stage.getBoundingClientRect();
      const sl = r.left + stage.clientLeft, st = r.top + stage.clientTop;
      const il = sl + img.offsetLeft, it = st + img.offsetTop, iw = img.offsetWidth, ih = img.offsetHeight;
      return { sl, st, sw: stage.clientWidth, sh: stage.clientHeight, il, it, iw, ih, cx: il + iw / 2, cy: it + ih / 2 };
    };
    const clampZoom = () => {
      if (!img.offsetWidth) return;
      const g = geom();
      // Per axis: smaller than the stage → stays fully inside it; larger → the stage stays covered (no gaps).
      const lim = (t, start, size, s0, ss) => {
        const half = (size * Z.s) / 2, c = start + size / 2;
        // Scaled image smaller than the stage on this axis → keep it fully inside the stage (centred if it was).
        if (size * Z.s <= ss + 0.5) return Math.min(s0 + ss - (c + half), Math.max(s0 - (c - half), t));
        return Math.min(s0 - (c - half), Math.max(s0 + ss - (c + half), t));
      };
      Z.tx = lim(Z.tx, g.il, g.iw, g.sl, g.sw);
      Z.ty = lim(Z.ty, g.it, g.ih, g.st, g.sh);
      if (Z.s <= 1.001) { Z.s = 1; Z.tx = 0; Z.ty = 0; }
    };
    const applyZoom = (animate = false) => {
      img.classList.toggle("zoom-anim", animate);
      img.style.transform = Z.s === 1 && !Z.tx && !Z.ty ? "" : `translate(${Z.tx.toFixed(2)}px, ${Z.ty.toFixed(2)}px) scale(${Z.s.toFixed(4)})`;
      stage.classList.toggle("zoomed", zoomed());
      stage.dataset.zoom = Z.s.toFixed(3);
    };
    // Scale to ns, so the image point that was under (mx,my) with transform `from` ends up under (nx,ny).
    const zoomTo = (ns, mx, my, nx = mx, ny = my, from = Z, animate = false) => {
      ns = Math.min(5, Math.max(1, ns));
      const g = geom();
      const k = ns / from.s;
      Z.tx = nx - g.cx - k * (mx - g.cx - from.tx);
      Z.ty = ny - g.cy - k * (my - g.cy - from.ty);
      Z.s = ns;
      clampZoom(); applyZoom(animate);
    };
    const resetZoom = (animate = false) => { Z.s = 1; Z.tx = 0; Z.ty = 0; pts.clear(); gest = pinch = null; applyZoom(animate); };
    const toggleZoom = (x, y) => { if (zoomed()) resetZoom(true); else zoomTo(2.5, x, y, x, y, Z, true); };
    stage.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button) return;
      // Buttons on the stage (🔒 Unlock, Retry): capturing the pointer would send their click to the stage instead.
      if (e.target.closest("button, a, input, select, textarea")) return;
      try { stage.setPointerCapture(e.pointerId); } catch {}
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 1) gest = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), tx: Z.tx, ty: Z.ty, moved: false, multi: false };
      else if (pts.size === 2) {
        const [a, b] = [...pts.values()];
        pinch = { d: span(a, b) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, s: Z.s, tx: Z.tx, ty: Z.ty };
        if (gest) gest.multi = true;
        lastTap.t = 0;
      }
    });
    stage.addEventListener("pointermove", (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size >= 2 && pinch) {
        const [a, b] = [...pts.values()];
        // Always relative to the pinch start, so the two fingers' staggered moves don't drift.
        zoomTo(pinch.s * (span(a, b) / pinch.d), pinch.mx, pinch.my, (a.x + b.x) / 2, (a.y + b.y) / 2, pinch);
        return;
      }
      if (gest && gest.id === e.pointerId) {
        const dx = e.clientX - gest.x, dy = e.clientY - gest.y;
        if (Math.hypot(dx, dy) > 8) gest.moved = true;
        if (zoomed()) { Z.tx = gest.tx + dx; Z.ty = gest.ty + dy; clampZoom(); applyZoom(); }
      }
    });
    const endPtr = (e, cancelled) => {
      if (!pts.has(e.pointerId)) return;
      pts.delete(e.pointerId);
      if (pts.size < 2) pinch = null;
      if (pts.size === 1) { // a finger lifted after a pinch: the other one continues as a pan
        const [id, p] = [...pts.entries()][0];
        gest = { id, x: p.x, y: p.y, t: performance.now(), tx: Z.tx, ty: Z.ty, moved: true, multi: true };
        return;
      }
      if (pts.size) return;
      const g0 = gest; gest = null;
      if (!g0 || g0.id !== e.pointerId || cancelled) return;
      const dx = e.clientX - g0.x, dy = e.clientY - g0.y;
      if (g0.multi) { if (Z.s < 1.05) resetZoom(true); return; }
      const isTap = !g0.moved && Math.hypot(dx, dy) < 10 && performance.now() - g0.t < 350;
      if (isTap) {
        const now = performance.now();
        if (now - lastTap.t < 320 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40) { lastTap.t = 0; toggleZoom(e.clientX, e.clientY); }
        else lastTap = { t: now, x: e.clientX, y: e.clientY };
        return;
      }
      if (!zoomed() && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.2) go(dx < 0 ? 1 : -1);
    };
    stage.addEventListener("pointerup", (e) => endPtr(e, false));
    stage.addEventListener("pointercancel", (e) => endPtr(e, true));
    stage.addEventListener("dblclick", (e) => e.preventDefault());
    // Wheel (mouse) and trackpad pinch (wheel with ctrlKey): zoom around the cursor.
    stage.addEventListener("wheel", (e) => {
      if (!img.offsetWidth || img.classList.contains("hidden")) return;
      e.preventDefault();
      let dy = e.deltaY; if (e.deltaMode === 1) dy *= 16; else if (e.deltaMode === 2) dy *= 400;
      zoomTo(Z.s * Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.002)), e.clientX, e.clientY);
    }, { passive: false });
    if (window.ResizeObserver) { zoomRO = new ResizeObserver(() => { if (zoomed()) { clampZoom(); applyZoom(); } }); zoomRO.observe(stage); }
    ov.addEventListener("click", async (e) => {
      if (e.target === ov || e.target.closest(".cf-lb-close")) return closeLightbox();
      if (e.target.closest(".cf-lb-next")) return go(1);
      if (e.target.closest(".cf-lb-prev")) return go(-1);
      const a = e.target.closest("[data-lb]")?.dataset.lb; if (!a) return;
      const { g: gg, i: ii, im } = cur();
      const p = prm(gg);
      try {
        if (a === "unlock") { await openUnlock(); return; }
        if (a === "full" && im) {
          if (vLocked()) return;
          ldAllow(im);
          const b = e.target.closest("button"); if (b) { b.disabled = true; b.textContent = "Loading full image…"; }
          const u = await imageUrl(im, isUltra() && previewsOn() ? "pfull" : "full");
          await preloadBlob(u);
          if (cur().im === im && img.isConnected && !vLocked()) { img.classList.remove("cf-img-prog"); img.classList.add("cf-img-ready"); img.src = u; img.classList.remove("hidden"); miss.classList.add("hidden"); }
          paintMeta();
          ldSyncTiles(im);
          return;
        }
        if (a === "ldload" && im) { if (vLocked()) return; ldAllow(im); await paintImg(); ldSyncTiles(im); return; }
        if (a === "download" && im) {
          const u = await imageUrl(im, "full");
          const x = document.createElement("a"); x.href = u; x.download = downloadNameOf(im, gg); document.body.appendChild(x); x.click(); x.remove();
        } else if (a === "copyprompt") { if (p.hidden) { toast("Unlock to see the prompt", true); return; } await L.copyText(p.positive || ""); toast("Prompt copied"); }
        else if (a === "copyseed") { await L.copyText(String(p.seed ?? "")); toast("Seed copied"); }
        else if (a === "reuse") { reuse(gg); closeLightbox(); L.closeSidebar?.(); }
        else if (a === "img2img" && im) { const blob = await (await fetch(await imageUrl(im, "full"))).blob(); await setInit(blob, fileNameOf(im)); closeLightbox(); L.closeSidebar?.(); }
        else if (a === "goto") await galGoTo(gg);
        else if (a === "fav") { await toggleFav(gg); paintMeta(); }
        else if (a === "delete") { if (await delGen(gg)) closeLightbox(); }
      } catch (err) { toast(err.message || String(err), true); }
    });
    document.addEventListener("keydown", key, true);
    document.body.appendChild(ov);
    G.lb = { ov, key, g, get idx() { return idx; }, repaint: () => paintImg() };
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
    const files = [], usedNames = new Set();
    for (const it of items) {
      try {
        const u = await imageUrl(it.im, "full");
        const blob = await (await fetch(u)).blob();
        files.push({ name: uniqueDownloadName(downloadNameOf(it.im, it.g), usedNames), blob });
      } catch (e) { toast(fileNameOf(it.im) + ": " + (e.message || e), true); if (e.locked) break; }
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
    if (!(await lmwAsk(`Delete ${ids.length} generation${ids.length === 1 ? "" : "s"} from the gallery and their chats? ${protOn() || C.vault?.count ? "Protected image files are deleted from the PC too; others stay in ComfyUI's output folder." : "The files stay in ComfyUI's output folder."}`, { ok: "Delete", danger: true }))) return;
    if (vLocked() && !(await openUnlock())) return;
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


  // ---------- images made by the AI (aiimage.js) ----------
  // The chat keeps only a small record (ids, prompt, seed, size). The full gallery row is read when an image is opened.
  const COLS = () => genCols();
  async function genFromRecord(rec, convId) {
    let row = null;
    if (rec.gen) { try { const { data } = await sb.from("comfy_generations").select(COLS()).eq("id", rec.gen).maybeSingle(); row = data || null; } catch {} }
    if (!row) row = { id: rec.gen || "ai-" + Math.random().toString(36).slice(2), conversation_id: convId || null, status: "done", images: rec.images || [], params: rec.priv ? { sealed: "x", positive: "", negative: "" } : { mode: "simple", positive: rec.prompt || "", negative: rec.negative || "", ckpt: rec.ckpt || "", seed: rec.seed, width: rec.w, height: rec.h, batch: rec.n || 1, loras: (rec.loras || []).map((n) => ({ name: n, strength: 1 })) } };
    const g = addGen(row);
    if (g.params?.sealed) ensureOpen([g]);
    return g;
  }

  // ---------- module API ----------
  window.LMWComfy = {
    imageUrl: (im, mode) => imageUrl(im, mode), vaultLocked: () => vLocked(), convTitle,
    vaultOpen: () => vaultOpen(), vaultSecret: () => C.vsess || "",
    // The sealed prompt of a gallery row (AI image cards whose chat record has no prompt). → { positive, negative } or null.
    async recordPrompt(genId) {
      if (!genId || !vaultOpen()) return null;
      const ep = openEpoch;
      try {
        let g = C.gens.get(genId);
        if (!g?.params?.sealed && !g?.params?.positive) { const { data } = await sb.from("comfy_generations").select("id,params").eq("id", genId).maybeSingle(); if (data) g = addGen(data); }
        if (!g) return null;
        if (!g.params?.sealed) return g.params?.positive ? { positive: g.params.positive, negative: g.params.negative || "" } : null;
        if (!C.open.has(g.id)) {
          const r = await vapi("/unseal", { items: [g.params.sealed] });
          if (ep !== openEpoch || vLocked()) return null;
          let o = null; try { o = JSON.parse(r.texts[0]); } catch {}
          C.open.set(g.id, o || { positive: "", negative: "" });
        }
        const o = C.open.get(g.id);
        return o?.positive ? { positive: o.positive, negative: o.negative || "" } : null;
      } catch { return null; }
    },
    async openRecord(rec, i = 0, convId = null) { const g = await genFromRecord(rec, convId); openLightbox(g, i, { list: (g.images || []).map((im, j) => ({ g, i: j, im })) }); },
    async reuseRecord(rec, convId = null) { const g = await genFromRecord(rec, convId); if (prm(g).hidden) { toast("Unlock first to reuse this prompt", true); openUnlock(); return false; } reuse(g); return true; },
    get current() { const id = state.currentId; const r = id && C.runs.get(id); return r || null; },
    idleMeta() {
      const label = isMusic() ? "ComfyUI Music" : isVideo() ? "ComfyUI Video" : "ComfyUI";
      if (!C.info) return !base() ? `${label} · connect your helper in Settings` : C.infoKind === "old" ? `${label} · restart the helper to get v1.3.0` : C.infoKind ? `${label} · helper not reachable` : `${label} · checking…`;
      if (!C.info.ok) return "ComfyUI not detected";
      const P = scope();
      if (P.useAdvanced && P.advanced?.workflow) return `${label} ${C.info.version || ""} · ${P.advanced.name || "workflow"}`;
      if (isVideo()) return `${label} ${C.info.version || ""} · ${P.params.width}×${P.params.height} · ${P.params.frames}f`;
      if (!isMusic() && imgSplitOn(P.params)) return `${label} ${C.info.version || ""} · ${(P.params.unet || "no diffusion model").replace(/\.(safetensors|ckpt|pt|gguf)$/i, "")}`;
      return `${label} ${C.info.version || ""} · ${(P.params.ckpt || "no checkpoint").replace(/\.(safetensors|ckpt|pt)$/i, "")}`;
    },
    activate() { closePanel(); const P = prefs(); paintStrip(); probe(true); $("#empty")?.classList.add("hidden"); galActivate(); const hasLoras = (scope()?.params?.loras || []).some((l) => l && l.name); if ((window.LMWLazy?.ready?.("loras") || !window.LMWLoras?.__lazy || hasLoras) && window.LMWLoras?.load) window.LMWLoras.load().then(() => paintStrip()).catch(() => {}); },
    // 1.7.42: true when the Advanced workflow in use has no prompt input, so an empty message box can still Generate.
    promptless() { try { const P = scope(); return !!(P.useAdvanced && P.advanced?.workflow && !K().workflowNeedsPrompt(P.advanced.workflow, C.objInfo)); } catch { return false; } },
    deactivate() { closePanel(); closeQueue(); closeLightbox(); window.LMWLoras?.close?.(); paintStrip(); galDeactivate(); },
    reset, open, submit, probe: () => probe(false), convId: () => C.conv?.id || null, helperDown: () => C.infoKind === "down",
    // GPU memory (comfygpu.js): what to warm up, and repaint hooks.
    loadSpec() {
      const P = prefs();
      if (P.useAdvanced && P.advanced?.workflow) {
        const wf = P.advanced.workflow, v = P.advanced.values || {};
        let ckpt = "", loras = [];
        for (const [id, n] of Object.entries(wf)) {
          if (n?.class_type === "CheckpointLoaderSimple" && !ckpt) ckpt = String(v[`${id}.ckpt_name`] ?? n.inputs?.ckpt_name ?? "");
          else if (/^LoraLoader/.test(n?.class_type || "") && typeof (v[`${id}.lora_name`] ?? n.inputs?.lora_name) === "string") loras.push({ name: v[`${id}.lora_name`] ?? n.inputs.lora_name, strength: Number(v[`${id}.strength_model`] ?? n.inputs.strength_model ?? 1), clipStrength: Number(v[`${id}.strength_clip`] ?? n.inputs.strength_clip ?? 1) });
        }
        if (P.advanced.applyLoras) for (const l of (P.params.loras || []).filter((x) => x.name && x.on !== false)) if (!loras.some((x) => x.name === l.name)) loras.push({ name: l.name, strength: Number(l.strength ?? 1), clipStrength: Number(l.clipStrength ?? l.strength ?? 1) });
        return { ckpt, loras };
      }
      return { ckpt: P.params.ckpt || "", loras: (P.params.loras || []).filter((l) => l.name && l.on !== false).map((l) => ({ name: l.name, strength: Number(l.strength ?? 1), clipStrength: Number(l.clipStrength ?? l.strength ?? 1) })) };
    },
    loadObj: (f) => loadObjectInfo(f),
    gpuChanged() {
      menuStatus();
      if (isComfyAny()) paintStrip();
      if (C.panel?.tab === "gpu") { const b = C.panel.pop.querySelector(".cf-panel-body"), y = b ? b.scrollTop : 0, ae = document.activeElement; const key = ae?.dataset?.gxk; paintPanel(); const nb = C.panel?.pop.querySelector(".cf-panel-body"); if (nb) nb.scrollTop = y; if (key) C.panel?.pop.querySelector(`[data-gxk="${key}"]`)?.focus?.(); }
    },
    onSidebar: galOnSidebar, goToGen: galGoTo,
    // Composer + menu helpers (v2.4.0)
    supportsStartImage() {
      if (isMusic()) return false;
      const P = scope();
      if (P.useAdvanced && P.advanced?.workflow) return (K().imageInputs(P.advanced.workflow, C.objInfo) || []).length > 0;
      return true; // Simple Image and Simple Video both support a start/img2img image
    },
    openGalleryPicker(cb) { return openGalPicker(typeof cb === "function" ? cb : "init"); },
    async attachStartFile(file) { if (!file) return; return setInit(file, file.name || "image.png"); },
    // LoRA library page (lorapage.js)
    prefs: () => prefs(), scope: () => scope(), savePrefs: () => savePrefs(), openGallery,
    paint() { paintStrip(); if (C.panel && C.panel.tab !== "gpu") paintPanel(); },
    lorasChanged() { if (isComfyAny()) paintStrip(); if (C.panel && (C.panel.tab === "simple" || C.panel.tab === "advanced")) paintPanel(); },
    get state() { return C; },
  };
  // Pick up jobs that finished while every tab was closed, even before the user opens ComfyUI mode (for the sidebar dots).
  setTimeout(function boot() { if (!state.user) return setTimeout(boot, 1500); if (base()) probe(true); }, 2000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && [...C.gens.values()].some((g) => PENDING.includes(g.status))) { connectWs(); schedulePoll(); } });
};

(() => {
  // Help subtitles: comfy
  const HELP_COMFY = {
    ".cf-fixed-audio": "The audio format available in this ComfyUI; songs are saved in this format.",
    ":is(input,select,textarea)[data-k=\"ckpt\"]": "An all-in-one model file that determines the visual or musical style.",
    ":is(input,select,textarea)[data-k=\"unet\"]": "The main generation model; choose one that matches your selected engine.",
    ":is(input,select,textarea)[data-k=\"unetLow\"]": "Second-stage model that refines details after the split step.",
    ":is(input,select,textarea)[data-k=\"ckptLow\"]": "All-in-one model used for the second, low-noise stage.",
    ":is(input,select,textarea)[data-k=\"clip\"]": "Converts your text prompt into information the generation model can use.",
    ":is(input,select,textarea)[data-k=\"clip2\"]": "An additional text encoder; select one only if your model requires it.",
    ":is(input,select,textarea)[data-k=\"clipType\"]": "Set the encoder type expected by your model, or leave Auto to detect it.",
    ":is(input,select,textarea)[data-k=\"vae\"]": "Converts between generated data and viewable images or playable audio; match it to your model.",
    ":is(input,select,textarea)[data-k=\"weightDtype\"]": "Sets the precision used to load model weights; default is usually safest.",
    ":is(input,select,textarea)[data-k=\"dualstage\"]": "Generate in two stages, using separate models for early structure and later detail.",
    ":is(input,select,textarea)[data-k=\"splitStep\"]": "Step where generation switches to the low-noise model; leave blank for an automatic split.",
    ":is(input,select,textarea)[data-k=\"cfgLow\"]": "How strictly the second stage follows the prompt; leave blank to use the main CFG.",
    ":is(input,select,textarea)[data-k=\"shift\"]": "Changes how noise is distributed across steps; leave blank for the model default.",
    ":is(input,select,textarea)[data-k=\"bpm\"]": "Tempo of the song in beats per minute.",
    ":is(input,select,textarea)[data-k=\"timesignature\"]": "Choose the rhythmic pattern, such as 4/4 for common time.",
    ":is(input,select,textarea)[data-k=\"keyscale\"]": "Choose the musical key and whether the song is major or minor.",
    ":is(input,select,textarea)[data-k=\"language\"]": "Choose the language of the sung lyrics.",
    ":is(input,select,textarea)[data-k=\"seconds\"]": "Length of the generated song in seconds.",
    ":is(input,select,textarea)[data-k=\"saveNode\"]": "Choose the audio format used to save the song.",
    ":is(input,select,textarea)[data-k=\"lyrics\"]": "Write the words to sing, or leave blank for an instrumental.",
    ":is(input,select,textarea)[data-k=\"lyricsStrength\"]": "Adjust how strongly the supplied lyrics influence the generated song.",
    ":is(input,select,textarea)[data-k=\"negative\"]": "List things you don't want in the result, e.g. blurry, distorted, extra text.",
    ":is(input,select,textarea)[data-k=\"steps\"]": "Number of refinement passes; more steps take longer and don't always improve results.",
    ":is(input,select,textarea)[data-k=\"cfg\"]": "How closely to follow your prompt; very high values can look or sound unnatural.",
    ":is(input,select,textarea)[data-k=\"sampler\"]": "Algorithm that turns noise into the result; use one recommended for your model.",
    ":is(input,select,textarea)[data-k=\"scheduler\"]": "Controls how much noise remains at each sampling step.",
    ":is(input,select,textarea)[data-k=\"seedMode\"]": "Choose a new random seed each run, or fix one to reproduce a result.",
    ":is(input,select,textarea)[data-k=\"seed\"]": "Enter a number to reuse the same starting noise when the seed is fixed.",
    ":is(input,select,textarea)[data-k=\"engine\"]": "Choose which type of model and workflow to use for this generation.",
    ":is(input,select,textarea)[data-k=\"adeModel\"]": "Choose the motion model that animates images with AnimateDiff.",
    ":is(input,select,textarea)[data-k=\"size\"]": "Pick preset dimensions; larger sizes need more memory and time.",
    ":is(input,select,textarea)[data-k=\"width\"]": "Output width in pixels, in multiples of 8.",
    ":is(input,select,textarea)[data-k=\"height\"]": "Output height in pixels, in multiples of 8.",
    ":is(input,select,textarea)[data-k=\"frames\"]": "Number of video frames; more frames make a longer video at the same FPS.",
    ":is(input,select,textarea)[data-k=\"fps\"]": "Frames played per second; higher values make motion smoother.",
    ":is(input,select,textarea)[data-k=\"batch\"]": "Number of images to generate in one run, from 1 to 8.",
    ":is(input,select,textarea)[data-k=\"denoise\"]": "Use a low value to keep the start image, or a higher one to change it more.",
    "[data-p=\"dualstage\"]": "Generate early structure and later detail with two separate models.",
    "[data-p=\"musicdual\"]": "Use separate high-noise and low-noise models to generate the song in two stages.",
    "[data-p=\"ace15codes\"]": "Generate audio codes for better quality at the cost of some speed.",
    "after=>.cf-sec-h~~LoRAs~~.cf-lora [data-lk]": "Add styles or subjects with LoRAs; set each one's model and text-encoder strength.",
    "after=>.cf-sec-h~~Start image~~[data-p=\"initfile\"]": "Upload a starting image, or send one from an existing result.",
    "after=>.cf-sec-h~~Image to image~~[data-p=\"initfile\"]": "Choose an existing image to transform using your prompt.",
    "[data-p=\"i2itarget\"]": "Choose which workflow input receives an image sent from a result.",
    ".cf-f-strength": "Lower values stay closer to the starting image; higher values change more.",
    ".cf-f-advdn": "Lower values keep more of the start image; higher values change more.",
    "parent-before=>[data-p=\"wffile\"]~~~~[data-p=\"wffile\"], .cf-wf-saved": "Import an API-format workflow from ComfyUI, paste its JSON, or open a saved workflow.",
    "[data-p=\"useadv\"]": "Generate new results with this imported workflow instead of the simple settings.",
    "[data-p=\"advseed\"]": "Randomize the workflow's seed each run, or keep it fixed.",
    "[data-p=\"advloras\"]": "Insert your enabled LoRAs and their trigger words into this workflow.",
    "parent-before=>.cf-wf-name~~~~.cf-wf-name": "Name this workflow to save it for later.",
    "before=>.cf-panel label:has([data-p=\"advseed\"])~~~~:is(input,select,textarea)[data-fk]:not(.cf-f-advdn)": "Workflow inputs come from the imported file; edit a value to override it for new runs.",
    "label.cf-l input.cf-url": "Address where your PC can reach ComfyUI, usually http://127.0.0.1:8188.",
    "before=>input.cf-url~~~~input.cf-url": "Address where your PC can reach ComfyUI; enter it and reconnect.",
    "[data-p=\"helpertoggle\"]": "Show a control that turns a short idea into a detailed generation prompt.",
    "[data-p=\"expandmodel\"]": "Choose the language model that writes expanded prompts, or use Auto.",
    "[data-p=\"expandsys\"]": "Tell the prompt model how to expand your ideas.",
    "[data-p=\"expandneg\"]": "Also ask the prompt model to suggest things the generation should avoid.",
  };
  window.LMWUI?.hints("comfy", HELP_COMFY, ".cf-panel");
})();

(() => {
  // Help subtitles: privacy
  const HELP_PRIVACY = {
    "after=>.cf-sec-h~~Protect images on this PC~~[data-p=\"vchoice\"]": "Choose a protection level for images; each option below describes what it does.",
    ".vp-pw": "Create a password of at least eight characters and keep it somewhere safe.",
    ".vp-pw2": "Enter the same password again to check for typing mistakes.",
    ".vp-ack": "Confirm that protected images cannot be recovered without the password or recovery key.",
    ".vp-cur": "Enter your current password or saved recovery key to authorize this change.",
    ".vp-newrec": "Replace the existing recovery key; save the new key when it appears.",
    "[data-p=\"vidle\"], .vu-idle": "Automatically lock protected content after this period of inactivity.",
    "after=>.cf-sec-h~~ComfyUI's output folder~~.vp-out": "Folder on your PC where ComfyUI saves images; use Auto-detect or enter the path.",
    ".vp-tmp": "Folder ComfyUI uses for temporary previews.",
    ".vp-in": "Folder ComfyUI uses for uploaded images used as generation inputs.",
    "after=>.cf-sec-h~~Options": "Choose additional ways to protect prompts and images.",
    "[data-p=\"vhide\"]": "Encrypt prompts in your account; encrypted prompts won't match searches.",
    "[data-p=\"vpreview\"]": "Use temporary previews so new images aren't written to the output folder.",
    "[data-p=\"vallp\"]": "Also encrypt images created by other apps using this ComfyUI.",
    "after=>.cf-sec-h~~Images made before": "Protect images that were created before you turned protection on.",
    "[data-p=\"vall\"]": "Include all other images in the output folder when protecting existing images.",
    ".vu-pw": "Enter your protection password to view private content in this browser.",
    "end=>.vp-more > summary~~Temp and input folders": "Set these folders only if they aren't located next to the output folder.",
  };
  window.LMWUI?.hints("privacy", HELP_PRIVACY, "");
})();
