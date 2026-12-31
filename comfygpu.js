/* GPU memory controls (helper 1.5.0): unload / load ComfyUI, VRAM readout, auto-free, "Make room automatically" with LM Studio,
 * and the helper-managed ComfyUI process. One state shared by the ComfyUI mode strip and ⚙ panel, the mode menu and the
 * SillyTavern panel. Everything real happens on the rig (works with this tab closed); this file only shows it and sends the buttons. */
window.__startGpu = () => {
  const lmwAsk = (t, o) => (window.lmwConfirm ? window.lmwConfirm(t, o) : Promise.resolve(confirm(t)));
  const lmwAskText = (t, o = {}) => (window.lmwPrompt ? window.lmwPrompt(t, o) : Promise.resolve(prompt(t, o.value || "")));
  const L = window.LMW;
  const { state, esc, toast } = L;
  const G = { gpu: null, proc: null, old: false, down: false, pend: "", last: null, sig: "", logs: [], logSeq: 0, timer: 0, fetching: null, fetchedAt: 0, kickUntil: 0, detectNote: "" };
  const GiB = 1024 ** 3;
  const gb = (n) => (n == null ? "?" : (n / GiB >= 10 ? (n / GiB).toFixed(1) : (n / GiB).toFixed(1)) + " GB");
  const base = () => L.rigBase;
  const api = (p, o = {}) => L.rigApi(p, { timeout: 20000, ...o });
  const post = (p, body = {}, timeout) => api(p, { method: "POST", body: JSON.stringify(body), ...(timeout ? { timeout } : {}) });
  const cfg = () => G.gpu?.config || { autoFreeMin: 10, idleAction: "free", startOnGenerate: true, makeRoom: {} };
  const dev = () => (G.gpu?.devices || [])[0] || null;
  const ready = () => !!(base() && G.gpu && !G.old);
  const GEAR = "⚙";
  // Helper 1.5.1+: measured per-process memory (nvidia-smi / Windows GPU counters / RAM). null on older helpers.
  const meas = () => (G.gpu?.mem && G.gpu.mem.ok ? G.gpu.mem : null);
  const comfyVram = () => meas()?.comfy?.vram ?? G.gpu?.held ?? null;
  const devM = () => { const m = meas()?.device; if (m && m.total) return { name: m.name, total: m.total, used: m.used, free: m.free }; return dev(); };

  // ---------- state ----------
  async function refresh(fresh = false) {
    if (!base()) { G.gpu = null; return changed(); }
    if (G.fetching) return G.fetching;
    G.fetching = (async () => {
      try { const r = await api("/api/comfyui/gpu" + (fresh ? "?fresh=1" : ""), { timeout: 9000 }); G.gpu = r.gpu; G.proc = r.proc; G.old = false; G.down = false; }
      catch (e) { if (e.status === 404) { G.old = true; G.gpu = null; } else G.down = true; }
      G.fetching = null; G.fetchedAt = Date.now();
      pushToRun(); changed(); schedule();
    })();
    return G.fetching;
  }
  function wantFast() {
    if (G.pend || G.gpu?.activity || Date.now() < G.kickUntil) return true;
    const r = window.LMWComfy?.current; if (r && L.isActive(r)) return true;
    if (window.LMWComfy?.state?.panel?.tab === "gpu") return true;
    return false;
  }
  function schedule() {
    clearTimeout(G.timer);
    if (!state.user || !base()) return;
    const inMode = state.mode === "comfy" || state.mode === "st";
    const fast = wantFast();
    G.timer = setTimeout(() => refresh(false), fast ? (document.hidden ? 15000 : 900) : (L.pollDelay ? L.pollDelay(inMode ? 6000 : 45000) : inMode ? 6000 : 45000));
  }
  // A generation waiting on the GPU (freeing LM Studio, starting ComfyUI) shows it in its progress bar.
  function pushToRun() {
    const a = G.gpu?.activity, r = window.LMWComfy?.current;
    if (a && r && L.isActive(r)) { try { L.pushPhase(r, { kind: "loading", label: a.label, detail: a.detail || "" }); L.renderBar(); } catch {} }
  }
  function sigOf() { const g = G.gpu, p = G.proc; return JSON.stringify([!!g, G.old, G.down, G.pend, g?.reachable, g?.loaded, g?.held, g?.busy, (g?.devices || []).map((d) => d.used), g?.mem && [g.mem.device?.used, g.mem.comfy?.vram, g.mem.comfy?.shared, g.mem.comfy?.ram, g.mem.lm?.vram, g.mem.lm?.ram, g.mem.other, (g.mem.notes || []).join("|")].map((x) => (typeof x === "number" ? Math.round(x / 1e7) : x)), g?.activity && [g.activity.label, g.activity.detail], g?.config, g?.freeInSec != null, g?.lm?.models?.map((m) => m.key), g?.lm?.saved?.map((m) => m.key), p?.state, p?.owned, p?.launch?.label, p?.lastError, p?.mode, G.last?.at, G.detectNote]); }
  function changed() {
    const s = sigOf(); if (s === G.sig) return; G.sig = s;
    try { window.LMWComfy?.gpuChanged?.(); } catch (e) { console.warn(e); }
    try { window.LMWST?.repaint?.(); } catch (e) { console.warn(e); }
  }

  // ---------- summaries ----------
  function summary() {
    if (!base()) return null;
    if (G.old) return { cls: "", text: "Restart the helper for GPU controls" };
    if (!G.gpu) return null;
    if (!G.gpu.reachable) return { cls: "grey", text: G.proc?.canStart ? "ComfyUI off · starts when needed" : "ComfyUI off" };
    if (G.gpu.loaded === false) return { cls: "grey", text: "Unloaded" };
    if (G.gpu.loaded === true) return { cls: "green", text: `Models loaded · ${gb(comfyVram())}${meas()?.comfy?.ram != null ? ` GPU · ${gb(meas().comfy.ram)} RAM` : ""}` };
    const d = devM(); return { cls: "", text: d ? `GPU ${gb(d.used)} used` : "GPU memory unknown" };
  }
  function menuText() {
    const d = devM(); if (!ready() || !G.gpu.reachable || !d) return "";
    const c = G.gpu.loaded === true ? null : meas()?.comfy;   // the status text already has ComfyUI's numbers when loaded
    return ` · GPU ${gb(d.used)} / ${gb(d.total)}${c && (c.vram != null || c.ram != null) ? ` · ComfyUI ${c.vram != null ? gb(c.vram) + " GPU" : ""}${c.vram != null && c.ram != null ? " + " : ""}${c.ram != null ? gb(c.ram) + " RAM" : ""}` : ""}`;
  }
  function menuAction() {
    if (!ready() || !G.gpu.reachable) return "";
    if (G.gpu.loaded === false) return "";
    return `<button type="button" class="mo-act" data-gact="free" ${G.pend || G.gpu.busy ? "disabled" : ""} title="Give ComfyUI's models back to the GPU (it holds about ${esc(gb(comfyVram()))})">⏏ Unload from GPU</button>`;
  }
  async function menuClick(a) { if (a === "free") { await doFree(false); window.LMW.closeModeMenu?.(); } }
  function lineHtml() {
    const a = G.gpu?.activity;
    const text = a ? `${a.label}${a.detail ? " · " + a.detail : ""}` : G.pend === "free" ? "Unloading ComfyUI from the GPU…" : G.pend === "load" ? "Loading model…" : G.pend === "start" ? "Starting ComfyUI…" : "";
    return text ? `<div class="cf-gpu-line" role="status"><span class="cf-gpu-spin" aria-hidden="true"></span>${GEAR} ${esc(text)}</div>` : "";
  }
  function chipHtml() {
    if (!ready()) return "";
    const g = G.gpu;
    if (G.pend === "load" || g.activity?.kind === "load") return `<button type="button" class="cf-chip" data-a="gpu" disabled title="Loading the model into GPU memory">⏳ Loading model…</button>`;
    if (G.pend === "free" || g.activity?.kind === "free") return `<button type="button" class="cf-chip" data-a="gpu" disabled>⏳ Unloading…</button>`;
    if (!g.reachable) return `<button type="button" class="cf-chip" data-a="gpu" title="${esc(G.proc?.canStart ? "Start ComfyUI and load the selected model" : "ComfyUI isn't running")}">⚡ ${G.proc?.canStart ? "Start & load" : "ComfyUI off"}</button>`;
    if (g.loaded === false) return `<button type="button" class="cf-chip gpu-load" data-a="gpu" title="Load the selected checkpoint into GPU memory now, so the first image is fast">⚡ Load model</button>`;
    return `<button type="button" class="cf-chip gpu-unload" data-a="gpu" title="ComfyUI holds ${esc(gb(comfyVram()))} of GPU memory${meas()?.comfy?.ram != null ? ` and ${esc(gb(meas().comfy.ram))} of RAM` : ""}. Press to unload its models.">⏏ Unload · ${esc(gb(comfyVram()))}</button>`;
  }
  async function chipClick() {
    if (!ready() || G.pend) return;
    if (!G.gpu.reachable || G.gpu.loaded === false) return doLoad();
    return doFree(false);
  }

  // ---------- actions ----------
  const vline = (b) => {
    if (!b) return "?";
    const m = b.mem;
    if (m && (m.comfyVram != null || m.comfyRam != null)) return `ComfyUI ${m.comfyVram != null ? gb(m.comfyVram) + " GPU" : ""}${m.comfyVram != null && m.comfyRam != null ? ", " : ""}${m.comfyRam != null ? gb(m.comfyRam) + " RAM" : ""}${m.gpuUsed != null ? ` · GPU ${gb(m.gpuUsed)} / ${gb(m.gpuTotal)} used` : ""}`;
    return `${gb(b.devices?.[0]?.used)} / ${gb(b.devices?.[0]?.total)} used`;
  };
  async function doFree(interrupt) {
    if (G.pend) return;
    if (!interrupt && G.gpu?.busy) { if (!(await lmwAsk("ComfyUI is making an image. Stop it, clear its queue and unload?", { ok: "Stop and unload", danger: true }))) return; interrupt = true; }
    G.pend = "free"; changed(); schedule();
    try {
      const r = await post("/api/comfyui/gpu/free", { interrupt });
      G.last = { kind: "free", at: Date.now(), before: r.before, after: r.after, freed: r.freedBytes, freedRam: r.freedRamBytes, residual: r.residual || "" };
      toast(`Unloaded · freed ${gb(r.freedBytes)} GPU${r.freedRamBytes != null ? ` + ${gb(r.freedRamBytes)} RAM` : ""} (${vline(r.after)})`);
    } catch (e) { toast(e.message || String(e), true); }
    G.pend = ""; await refresh(true);
  }
  async function doLoad() {
    if (G.pend) return;
    let spec = window.LMWComfy?.loadSpec?.();
    G.pend = G.gpu?.reachable ? "load" : "start"; changed(); schedule();
    try {
      if (!spec?.ckpt) {
        // Nothing picked yet (ComfyUI was off, so its checkpoint list never loaded): start it, read the list, use the first.
        if (!G.gpu?.reachable) await ensureStarted();
        await window.LMWComfy?.probe?.(); await window.LMWComfy?.loadObj?.(true);
        spec = window.LMWComfy?.loadSpec?.();
        if (!spec?.ckpt) { toast("Pick a checkpoint first: ComfyUI mode → ⚙ Settings → Checkpoint.", true); G.pend = ""; changed(); return; }
        G.pend = "load"; changed();
      }
      const r = await post("/api/comfyui/gpu/load", spec, 20 * 60 * 1000);
      G.last = { kind: "load", at: Date.now(), before: r.before, after: r.after, ms: r.ms, ckpt: spec.ckpt };
      toast(`Model loaded in ${(r.ms / 1000).toFixed(1)}s (${vline(r.after)})`);
    } catch (e) { toast(e.message || String(e), true); }
    G.pend = ""; await refresh(true); window.LMWComfy?.probe?.();
  }
  async function setCfg(patch) {
    try { const r = await post("/api/comfyui/gpu/config", patch); G.gpu = r.gpu; G.proc = r.proc; } catch (e) { toast(e.message || String(e), true); }
    G.sig = ""; changed();
  }
  async function proc(action, body = {}) {
    if (G.pend) return;   // a Start/Stop/Restart is already on its way (double tap, slow connection)
    G.pend = "p" + action; changed();
    try { const r = await post("/api/comfyui/proc/" + action, body, 30000); G.proc = r; if (action === "detect") G.detectNote = r.launch ? "" : "Nothing found. Point it at your ComfyUI folder or enter a command."; else G.detectNote = ""; }
    catch (e) { toast(e.message || String(e), true); G.detectNote = e.message || ""; }
    G.pend = ""; await refresh(true); if (action === "start" || action === "restart" || action === "stop") setTimeout(() => window.LMWComfy?.probe?.(), 1500);
  }
  // Used by ComfyUI mode when you press generate with ComfyUI off: start it (if the helper may) and wait for it.
  let ensuring = null;
  async function ensureStarted() {
    if (ensuring) return ensuring;   // two generates while ComfyUI boots: one start, both wait for it
    ensuring = ensureStartedNow().finally(() => { ensuring = null; });
    return ensuring;
  }
  async function ensureStartedNow() {
    await refresh(true);
    if (!ready() || G.gpu.reachable) return !!G.gpu?.reachable;
    if (!G.proc?.canStart || G.gpu.config.startOnGenerate === false) return false;
    G.pend = "start"; changed(); schedule();
    try {
      await post("/api/comfyui/proc/start", {}, 30000);
      const t0 = Date.now(), limit = (G.proc?.startTimeoutSec || 180) * 1000 + 5000;
      while (Date.now() - t0 < limit) { await new Promise((r) => setTimeout(r, 1000)); await refresh(true); if (G.gpu?.reachable) break; if (G.proc && !G.proc.owned && !["starting"].includes(G.proc.state)) break; }
    } catch (e) {
      // 409 "already running / still starting": not a failure to report; the wait below sees whether it comes up.
      if (e.status !== 409) toast(e.message || String(e), true);
      else if (/still starting/i.test(e.message || "")) {
        const t0 = Date.now(), limit = (G.proc?.startTimeoutSec || 180) * 1000 + 5000;
        while (Date.now() - t0 < limit) { await new Promise((r) => setTimeout(r, 1000)); await refresh(true); if (G.gpu?.reachable) break; }
      }
    }
    G.pend = ""; changed();
    return !!G.gpu?.reachable;
  }

  // ---------- views ----------
  function vramHtml(compact = false) {
    const g = G.gpu, m = meas(), d = devM();
    if (!g.reachable) return `<p class="muted small">ComfyUI isn't running${G.proc?.canStart ? ", so it uses no GPU memory. The helper starts it when you make an image." : "."}</p>${lmHtml()}`;
    if (!d) return `<p class="muted small">ComfyUI didn't report a GPU (running on CPU?).</p>${m?.comfy?.ram != null ? `<p class="small">ComfyUI uses <b>${esc(gb(m.comfy.ram))}</b> of RAM <span class="muted">(measured)</span>.</p>` : ""}`;
    const mc = m?.comfy, ml = m?.lm;
    const comfy = Math.min(d.total, mc?.vram ?? g.held ?? 0);
    const lmV = Math.min(Math.max(0, d.total - comfy), ml?.vram ?? 0);
    const other = m && m.other != null ? m.other : Math.max(0, (d.used || 0) - comfy - lmV);
    const pc = (n) => Math.max(0, Math.min(100, (n / d.total) * 100)).toFixed(1);
    const src = mc?.vramSource === "windows-gpu-counters" ? "Windows GPU counters" : mc?.vramSource === "nvidia-smi" ? "nvidia-smi" : "";
    const row = (dot, name, x, tag) => `<div class="gx-row"><span class="gx-n">${dot ? `<i class="gx-dot ${dot}"></i>` : ""}${name}${tag ? ` <span class="gx-tag">${tag}</span>` : ""}</span><span class="gx-v">${x}</span></div>`;
    const parts = (o) => [o.vram != null ? `<b>${esc(gb(o.vram))}</b> GPU` : "GPU ?", o.shared ? `${esc(gb(o.shared))} shared GPU` : "", o.ram != null ? `<b>${esc(gb(o.ram))}</b> RAM` : ""].filter(Boolean).join(" · ");
    const rows = [];
    if (mc) rows.push(row("c", "ComfyUI", parts(mc), "measured" + (src ? " · " + src : "")));
    else rows.push(row("c", "ComfyUI", g.held == null ? "can't tell" : `<b>${esc(gb(g.held))}</b> GPU`, "reported by ComfyUI"));
    if (ml) rows.push(row("l", "LM Studio", parts(ml), "measured"));
    rows.push(row("o", m ? "Other apps on the GPU" : "Everything else", esc(gb(other)), m?.other != null ? "measured" : ""));
    if (mc && g.held != null) rows.push(row("", `<span class="muted">ComfyUI's own report</span>`, `<span class="muted">PyTorch reserved ${esc(gb(g.held))}${g.allocated != null ? `, in use ${esc(gb(g.allocated))}` : ""}</span>`, "reported by ComfyUI"));
    const notes = m?.notes || [];
    return `<div class="gx-vram" role="img" aria-label="GPU memory: ${esc(gb(d.used))} of ${esc(gb(d.total))} used">
      <div class="gx-bar"><span class="gx-comfy" style="width:${pc(comfy)}%"></span><span class="gx-lmseg" style="width:${pc(lmV)}%"></span><span class="gx-other" style="width:${pc(other)}%"></span></div>
      <div class="gx-nums"><span><b>${esc(gb(d.used))}</b> of ${esc(gb(d.total))} used · <b>${esc(gb(d.free))}</b> free</span><span class="muted">${esc(d.name)}</span></div>
      <div class="gx-rows">${rows.join("")}</div>
      ${!m ? `<p class="muted small">ComfyUI's number is what PyTorch reserved; the real total is higher (CUDA context, workspaces, models kept in RAM). Restart the helper (1.5.1+) to see measured numbers.</p>` : ""}
      ${notes.length ? `<p class="muted small gx-notes">${notes.map(esc).join(" ")}</p>` : ""}</div>
      ${compact ? "" : lmHtml()}${lastHtml()}`;
  }
  function lastHtml() {
    const l = G.last; if (!l) return "";
    const head = l.kind === "free" ? "Last unload" : `Last load (${esc(String(l.ckpt || "").replace(/\.(safetensors|ckpt|pt)$/i, ""))})`;
    return `<p class="small gx-last">${head}: ${esc(vline(l.before))} → <b>${esc(vline(l.after))}</b>${l.kind === "load" && l.ms ? ` in ${(l.ms / 1000).toFixed(1)}s` : ""}</p>${l.residual ? `<p class="small msg gx-resid">${esc(l.residual)}${G.proc?.owned ? ` <button type="button" class="btn sm" data-gx="pstop">Stop ComfyUI</button>` : ""}</p>` : ""}`;
  }
  function lmHtml() {
    const lm = G.gpu?.lm; if (!lm) return "";
    if (!lm.reachable) return `<p class="muted small gx-lm">LM Studio isn't answering, so its models aren't listed.</p>`;
    const saved = (lm.saved || []).length ? ` <span class="muted">· unloaded for an image, will reload: ${esc(lm.saved.map((m) => m.name).join(", "))}</span>` : "";
    return `<p class="small gx-lm"><b>LM Studio:</b> ${lm.models.length ? lm.models.map((m) => `${esc(m.name)} · ${esc(gb(m.sizeBytes))}${m.contextLength ? ` · ${m.contextLength.toLocaleString("en-US")} ctx` : ""}`).join("; ") + ` <span class="muted">(sizes are the model files)</span>` : "no model loaded"}${saved}</p>`;
  }
  function statusHtml() {
    const s = summary();
    return `<div class="gx-status"><span class="run-dot sm ${esc(s?.cls || "")}"></span><b>${esc(s?.text || "Checking…")}</b></div>`;
  }
  function buttonsHtml() {
    const g = G.gpu, busy = !!G.pend || !!g.activity;
    const spec = window.LMWComfy?.loadSpec?.();
    const name = String(spec?.ckpt || "").replace(/\.(safetensors|ckpt|pt)$/i, "");
    return `<div class="row-btns gx-btns">
      <button type="button" class="btn sm" data-gx="free" ${busy || !g.reachable || g.loaded === false ? "disabled" : ""}>⏏ Unload from GPU</button>
      <button type="button" class="btn sm primary" data-gx="load" ${busy || (g.reachable && g.busy) ? "disabled" : ""} title="Loads ${esc(name || "the selected checkpoint")} (and its LoRAs) now">⚡ ${g.reachable ? "Load model" : G.proc?.canStart ? "Start ComfyUI & load" : "Load model"}${name ? ` <span class="muted">· ${esc(name)}</span>` : ""}</button>
      ${g.busy ? `<button type="button" class="btn sm" data-gx="stopfree" ${G.pend ? "disabled" : ""} title="Stops the image being made, clears ComfyUI's queue, then unloads">Stop image & unload</button>` : ""}</div>
      ${g.busy ? `<p class="muted small">An image is being made, so unloading waits. “Stop image & unload” cancels it first.</p>` : ""}`;
  }
  const selOpts = (list, cur) => list.map(([v, n]) => `<option value="${v}" ${Number(cur) === Number(v) ? "selected" : ""}>${n}</option>`).join("");
  function settingsHtml() {
    const c = cfg(), m = c.makeRoom || {}, p = G.proc || {};
    const stopOk = !!p.owned;
    const af = [[0, "Off"], [2, "2 minutes"], [5, "5 minutes"], [10, "10 minutes"], [30, "30 minutes"]];
    const known = af.some(([v]) => v === c.autoFreeMin) ? af : [...af, [c.autoFreeMin, c.autoFreeMin + " minutes"]];
    const off = m.enabled ? "" : "disabled";
    return `<div class="cf-sec"><div class="cf-sec-h">Free GPU when idle</div>
      <label class="cf-l">Free GPU after<select data-gxk="autoFreeMin">${selOpts(known, c.autoFreeMin)}</select></label>
      <label class="cf-l">When idle<select data-gxk="idleAction"><option value="free" ${c.idleAction !== "stop" ? "selected" : ""}>Unload models (ComfyUI keeps running)</option><option value="stop" ${c.idleAction === "stop" ? "selected" : ""} ${stopOk ? "" : "disabled"}>Stop ComfyUI completely${stopOk ? "" : " (only if the helper started it)"}</option></select></label>
      <p class="muted small">The helper watches ComfyUI's queue itself, so this works with every tab closed, for images from this site, SillyTavern or ComfyUI's own page.${G.gpu.freeInSec != null ? ` Frees in about ${Math.max(1, Math.round(G.gpu.freeInSec / 60))} min if nothing else is made.` : ""} The next image then loads the model again, which takes a few seconds longer.</p></div>
      <div class="cf-sec"><div class="cf-sec-h">Make room with LM Studio</div>
      <label class="row-check"><input type="checkbox" data-gxk="mr.enabled" ${m.enabled ? "checked" : ""}/> Make room automatically</label>
      <p class="muted small">One GPU, two apps. When you make an image, the helper unloads your LM Studio model first (remembering its settings). When you chat again, it frees ComfyUI and reloads the model exactly as it was. Off by default; it never interrupts a reply LM Studio is writing.</p>
      <label class="row-check gx-sub"><input type="checkbox" data-gxk="mr.imageUnloadsLm" ${m.imageUnloadsLm !== false ? "checked" : ""} ${off}/> Before an image: unload LM Studio</label>
      <label class="row-check gx-sub"><input type="checkbox" data-gxk="mr.lmFreesImage" ${m.lmFreesImage !== false ? "checked" : ""} ${off}/> Before LM Studio loads or answers: free ComfyUI, then reload the model</label>
      <label class="row-check gx-sub"><input type="checkbox" data-gxk="mr.st" ${m.st !== false ? "checked" : ""} ${off}/> Also for SillyTavern (images and chat)</label>
      <label class="cf-l gx-sub">Reload LM Studio after ComfyUI is idle for<select data-gxk="mr.reloadAfterMin" ${off}>${selOpts([[0, "Never (only when I chat)"], [1, "1 minute"], [2, "2 minutes"], [5, "5 minutes"], [10, "10 minutes"], [30, "30 minutes"]], m.reloadAfterMin ?? 2)}</select></label></div>`;
  }
  // ComfyUI is on its way up: the helper's process is starting, or the helper reports one that is running but not answering yet.
  const booting = (p) => !!p && !G.gpu?.reachable && (p.state === "starting" || !!p.booting);
  const PSTATE = { stopped: ["grey", "Stopped"], starting: ["amber pulse", "Starting…"], running: ["green", "Running"], stopping: ["amber", "Stopping…"], crashed: ["red", "Crashed"], error: ["red", "Error"], external: ["green", "Running (not started by the helper)"] };
  function procHtml() {
    const p = G.proc; if (!p) return "";
    const ps = G.gpu?.reachable ? (p.owned ? PSTATE[p.state] || PSTATE.running : PSTATE.external) : PSTATE[p.state] || PSTATE.stopped;
    const lines = (G.logs || []).slice(-60).map((l) => esc(l.line)).join("\n");
    return `<div class="cf-sec"><div class="cf-sec-h">ComfyUI process</div>
      <p class="small gx-status"><span class="run-dot sm ${esc(ps[0])}"></span><b>${esc(ps[1])}</b>${p.launch ? ` <span class="muted">· ${esc(p.launch.label)}</span>` : ""}</p>
      ${p.lastError ? `<p class="msg error small">${esc(p.lastError)}</p>` : ""}
      <div class="row-btns">
        <button type="button" class="btn sm" data-gx="pstart" ${!p.canStart || p.owned || G.gpu?.reachable || G.pend || booting(p) ? "disabled" : ""}>${G.pend === "pstart" || G.pend === "start" || booting(p) ? "Starting…" : "▶ Start"}</button>
        <button type="button" class="btn sm" data-gx="pstop" ${!p.canStop || G.pend ? "disabled" : ""}>■ Stop</button>
        <button type="button" class="btn sm" data-gx="prestart" ${!p.canStop || G.pend ? "disabled" : ""}>↻ Restart</button></div>
      ${!p.canStop ? `<p class="muted small">${G.gpu?.reachable ? "Stop is off because you started this ComfyUI yourself: the helper only stops what it started, so nothing gets killed by mistake." : p.canStart ? "Not running." : esc(p.reason || "")}</p>` : ""}
      <label class="cf-l">How the helper starts ComfyUI<select data-gxk="proc.mode"><option value="auto" ${p.mode === "auto" ? "selected" : ""}>Auto-detected folder</option><option value="custom" ${p.mode === "custom" ? "selected" : ""}>My own command</option><option value="manual" ${p.mode === "manual" ? "selected" : ""}>Manual: I start it myself</option></select></label>
      ${p.mode === "auto" ? `<div class="cf-inline"><input type="text" class="gx-path" placeholder="ComfyUI folder or ComfyUI.exe (leave empty to search)" value=""/><button type="button" class="btn sm" data-gx="pdetect">Detect</button></div>
        <p class="muted small">${p.launch ? `Will run: <code>${esc(p.launch.command)}</code>` : "Looks for run_nvidia_gpu.bat / python_embeded (portable), a ComfyUI folder with main.py, or the desktop app."} ${esc(G.detectNote || "")}</p>
        ${(p.candidates || []).length > 1 ? `<p class="muted small">Also found: ${p.candidates.slice(1, 4).map((c) => esc(c.label)).join("; ")}</p>` : ""}` : ""}
      ${p.mode === "custom" ? `<label class="cf-l">Command<input type="text" class="gx-cmd" value="${esc(p.command || "")}" placeholder="C:\\ComfyUI\\run_nvidia_gpu.bat or python main.py --port 8188"/></label><label class="cf-l">Start in folder<input type="text" class="gx-cwd" value="${esc(p.cwd || "")}" placeholder="optional"/></label><div class="row-btns"><button type="button" class="btn sm" data-gx="psavecmd">Save command</button></div>
        <p class="muted small">The command must start ComfyUI on the address in Connection (${esc(G.gpu?.reachable ? "" : "")}the helper waits for it to answer).</p>` : ""}
      <label class="row-check"><input type="checkbox" data-gxk="startOnGenerate" ${cfg().startOnGenerate !== false ? "checked" : ""}/> Start ComfyUI automatically when I make an image (site or SillyTavern)</label>
      <label class="row-check"><input type="checkbox" data-gxk="proc.startWithHelper" ${p.startWithHelper ? "checked" : ""}/> Start ComfyUI when the helper starts</label>
      <details class="gx-logs"><summary>Logs</summary><pre class="st-log-pre mono">${lines || "No output yet."}</pre></details></div>`;
  }
  function panelHtml() {
    if (!base()) return `<p class="muted">Connect the rig helper first (Settings).</p>`;
    if (G.old) return `<p class="msg small">GPU controls need helper 1.5.0. Restart it on your PC with <code>npx github:redcommand025/lmstudio-web</code>.</p>`;
    if (!G.gpu) return `<p class="muted small">${G.down ? "The helper isn't answering." : "Checking the GPU…"}</p>`;
    return `<div class="gx">${statusHtml()}${lineHtml()}${vramHtml()}${buttonsHtml()}${settingsHtml()}${procHtml()}</div>`;
  }
  // The compact card in the SillyTavern panel.
  function cardHtml() {
    if (!base()) return "";
    if (G.old) return `<div class="st-card gx"><h3>GPU memory</h3><p class="muted small">Restart the helper on your PC (<code>npx github:redcommand025/lmstudio-web</code>) to get v1.5.0: unload ComfyUI from the GPU, and share it with LM Studio automatically.</p></div>`;
    if (!G.gpu) return "";
    const m = cfg().makeRoom || {};
    return `<div class="st-card st-gpu gx"><h3>GPU memory</h3>
      ${statusHtml()}${lineHtml()}${vramHtml(false)}${buttonsHtml()}
      <label class="row-check"><input type="checkbox" data-gxk="mr.enabled" ${m.enabled ? "checked" : ""}/> Make room automatically (shared with ComfyUI mode)</label>
      <label class="row-check gx-sub"><input type="checkbox" data-gxk="mr.st" ${m.st !== false ? "checked" : ""} ${m.enabled ? "" : "disabled"}/> Apply to SillyTavern</label>
      <p class="muted small">When SillyTavern makes an image, the helper starts ComfyUI if you set that up, and (with Make room on) unloads your LM Studio model first. When you chat again it frees ComfyUI and reloads the model with its old settings. Status shows inside SillyTavern as “⚙ Freeing GPU for image…”. Auto-free after ${cfg().autoFreeMin ? cfg().autoFreeMin + " min idle" : "idle is off"}. All settings: ComfyUI mode → ⚙ → GPU.</p></div>`;
  }

  // ---------- events ----------
  async function pullLogs() { try { const r = await api("/api/comfyui/proc/logs?since=" + G.logSeq); if (r.lines.length) { G.logs = [...G.logs, ...r.lines].slice(-200); G.logSeq = r.seq; G.sig = ""; changed(); } } catch {} }
  function click(b, ev) {
    const a = b.dataset.gx, root = b.closest(".gx") || document;
    if (a === "free") doFree(false);
    else if (a === "stopfree") { lmwAsk("Stop the image being made, clear ComfyUI's queue and unload its models?", { ok: "Stop and unload", danger: true }).then((ok) => ok && doFree(true)); }
    else if (a === "load") doLoad();
    else if (a === "pstart") proc("start");
    else if (a === "pstop") { lmwAsk("Stop ComfyUI? Any image in progress is lost.", { ok: "Stop ComfyUI", danger: true }).then((ok) => ok && proc("stop")); }
    else if (a === "prestart") { lmwAsk("Restart ComfyUI? Any image in progress is lost.", { ok: "Restart ComfyUI", danger: true }).then((ok) => ok && proc("restart")); }
    else if (a === "pdetect") { const v = root.querySelector(".gx-path")?.value?.trim(); proc("detect", v ? { path: v } : {}); }
    else if (a === "psavecmd") setProc({ command: root.querySelector(".gx-cmd")?.value || "", cwd: root.querySelector(".gx-cwd")?.value || "" }, "Command saved");
    ev?.stopPropagation?.();
  }
  async function setProc(patch, msg) { try { G.proc = await post("/api/comfyui/proc/config", patch); if (msg) toast(msg); } catch (e) { toast(e.message || String(e), true); } G.sig = ""; await refresh(true); }
  function input(t) {
    const k = t.dataset.gxk; if (!k) return false;
    const v = t.type === "checkbox" ? t.checked : t.value;
    if (k.startsWith("mr.")) { const key = k.slice(3); setCfg({ makeRoom: { [key]: key === "reloadAfterMin" ? Number(v) : v } }); }
    else if (k.startsWith("proc.")) setProc({ [k.slice(5)]: v });
    else setCfg({ [k]: k === "autoFreeMin" ? Number(v) : v });
    return true;
  }
  document.addEventListener("toggle", (e) => { if (e.target?.classList?.contains("gx-logs") && e.target.open) pullLogs(); }, true);

  // Sending something (image, chat) may make the helper free or reload models first: poll quickly for a while so the bar shows it.
  const kick = () => { if (!base() || G.old) return; G.kickUntil = Date.now() + 25000; refresh(false); };
  document.addEventListener("click", (e) => { if (e.target.closest?.("#send")) kick(); }, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && e.target?.id === "input") kick(); }, true);

  window.LMWGpu = { kick, refresh, summary, menuText, menuAction, menuClick, lineHtml, chipHtml, chipClick, panelHtml, cardHtml, click, input, ensureStarted, doFree, doLoad, pullLogs, get state() { return G; } };
  setTimeout(function boot() { if (!state.user) return setTimeout(boot, 1500); if (base()) refresh(true); }, 2500);
};

(() => {
  // Help subtitles: gpu
  const HELP_GPU = {
    "[data-gxk=\"autoFreeMin\"]": "Choose how long ComfyUI can sit idle before freeing GPU memory.",
    "[data-gxk=\"idleAction\"]": "Unload models to keep ComfyUI running, or stop ComfyUI completely.",
    "[data-gxk=\"mr.enabled\"]": "Automatically free GPU memory when switching between language models and ComfyUI.",
    "[data-gxk=\"mr.imageUnloadsLm\"]": "Unload the LM Studio model before generating an image.",
    "[data-gxk=\"mr.lmFreesImage\"]": "Free ComfyUI's GPU memory before chatting, then reload your language model.",
    "[data-gxk=\"mr.st\"]": "Use the same automatic GPU sharing for SillyTavern images and chat.",
    "[data-gxk=\"mr.reloadAfterMin\"]": "Reload LM Studio after ComfyUI has been idle this long, or wait until you chat.",
    "[data-gxk=\"proc.mode\"]": "Let the helper detect ComfyUI, enter your own launch command, or start it yourself.",
    "[data-gxk=\"startOnGenerate\"]": "Start ComfyUI when a generation request arrives and it isn't running.",
    "[data-gxk=\"proc.startWithHelper\"]": "Launch ComfyUI whenever the helper starts on your PC.",
    "after=>.gx .cf-sec-h~~Free GPU": "Release graphics memory after ComfyUI finishes working.",
    "after=>.gx .cf-sec-h~~Make room": "Share one graphics card between image generation and chat.",
    "after=>.gx .cf-sec-h~~ComfyUI process": "View, start, or stop the ComfyUI process on your PC.",
    "parent-before=>.gx-path~~~~.gx-path": "Enter the ComfyUI folder or executable, or leave empty to search for it.",
    ".gx-cmd": "Command the helper runs to start ComfyUI on the configured address.",
    ".gx-cwd": "Folder where the launch command should run; optional.",
    "after=>.gx h3~~GPU memory": "Manage graphics memory shared by ComfyUI and LM Studio.",
  };
  window.LMWUI?.hints("gpu", HELP_GPU, "");
})();
