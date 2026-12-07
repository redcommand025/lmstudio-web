// GPU memory management for ComfyUI (helper 1.5.0). Runs on the rig, so it works with every browser tab closed.
//  · free():   POST /free {unload_models, free_memory} (ComfyUI server.py). It only sets flags that ComfyUI's worker handles
//              between prompts, so while an image is being made it waits; "stop and free" interrupts first.
//  · load():   ComfyUI has no load API, so a tiny warm-up prompt (checkpoint [+ LoRAs] → 1-step KSampler at 64×64 → PreviewImage)
//              makes it load the weights. Its history entry is deleted and the vault ignores it (client id "lmw-helper-…").
//  · auto:     "Free GPU after N minutes idle". Idle = no ComfyUI queue activity (prompts from the site, SillyTavern, ComfyUI's
//              own page or anything else: the helper watches /queue) and no prompt through the proxy.
//  · make room: unload LM Studio models before an image (remembering their load settings), then free ComfyUI and reload them
//              when you chat again or ComfyUI has been idle. Per direction, default off.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { cleanLoadConfig } from "./modeljobs.js";

const MB = 1024 * 1024;
const LOADED_MIN = 256 * MB;      // ComfyUI holding more than this counts as "models loaded"
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const prettyModel = (k) => String(k || "").split("/").pop().replace(/[-_]gguf$/i, "").replace(/[-_]/g, " ").replace(/\b(\w)/g, (c) => c.toUpperCase()).replace(/\b(\d+(?:\.\d+)?[bm])\b/gi, (x) => x.toUpperCase());

export function gpuDefaults() {
  return { autoFreeMin: 10, idleAction: "free", startOnGenerate: true, makeRoom: { enabled: false, imageUnloadsLm: true, lmFreesImage: true, st: true, reloadAfterMin: 2 } };
}
export const CLIENT_PREFIX = "lmw-helper-";

export function warmupWorkflow(ckpt, loras = []) {
  const wf = { "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: ckpt } } };
  let model = ["1", 0], clip = ["1", 1], n = 10;
  for (const l of (loras || []).filter((x) => x && x.name)) {
    const id = String(n++), s = Number(l.strength ?? l.strength_model ?? 1) || 0;
    wf[id] = { class_type: "LoraLoader", inputs: { lora_name: l.name, strength_model: s, strength_clip: Number(l.clipStrength ?? l.strength_clip ?? s), model, clip } };
    model = [id, 0]; clip = [id, 1];
  }
  wf["2"] = { class_type: "CLIPTextEncode", inputs: { text: "", clip } };
  wf["3"] = { class_type: "CLIPTextEncode", inputs: { text: "", clip } };
  wf["4"] = { class_type: "EmptyLatentImage", inputs: { width: 64, height: 64, batch_size: 1 } };
  wf["5"] = { class_type: "KSampler", inputs: { seed: 0, steps: 1, cfg: 1, sampler_name: "euler", scheduler: "normal", denoise: 1, model, positive: ["2", 0], negative: ["3", 0], latent_image: ["4", 0] } };
  wf["6"] = { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["1", 2] } };
  wf["7"] = { class_type: "PreviewImage", inputs: { images: ["6", 0] } };
  return wf;
}

export function parseStats(j) {
  const devices = (j?.devices || []).map((d) => {
    const total = Number(d.vram_total) || 0, free = Number(d.vram_free) || 0;
    const tt = d.torch_vram_total, tf = d.torch_vram_free;
    const hasTorch = tt !== undefined && tt !== null;
    return { name: String(d.name || "GPU").replace(/^cuda:\d+\s*/, "").replace(/\s*:.*$/, ""), type: d.type, total, free, used: Math.max(0, total - free), torchTotal: hasTorch ? Number(tt) || 0 : null, torchFree: hasTorch ? Number(tf) || 0 : null };
  });
  const gpu = devices.filter((d) => d.type !== "cpu" && d.total > 0);
  const hasTorch = gpu.length > 0 && gpu.every((d) => d.torchTotal !== null);
  const held = hasTorch ? gpu.reduce((a, d) => a + d.torchTotal, 0) : null;                    // what ComfyUI's process has reserved on the GPU
  const allocated = hasTorch ? gpu.reduce((a, d) => a + Math.max(0, d.torchTotal - d.torchFree), 0) : null; // weights + tensors in use
  return { devices, held, allocated, loaded: allocated === null ? null : allocated > LOADED_MIN };
}

// Compact measured numbers (gpumem.js) for before/after reports.
export function memBrief(m) {
  if (!m || !m.ok) return null;
  const d = m.device;
  return { gpuUsed: d?.used ?? null, gpuTotal: d?.total ?? null, comfyVram: m.comfy?.vram ?? null, comfyShared: m.comfy?.shared ?? null, comfyRam: m.comfy?.ram ?? null, lmVram: m.lm?.vram ?? null, lmRam: m.lm?.ram ?? null };
}
const GiB = 1024 ** 3;
// What's still held after /free, and what to tell the user about it.
export function residualNote(after, { owned = false } = {}) {
  const v = after?.comfyVram, r = after?.comfyRam, bits = [];
  if (v != null && v > 0.9 * GiB) bits.push(`${(v / GiB).toFixed(1)} GB of GPU memory`);
  if (r != null && r > 2.5 * GiB) bits.push(`${(r / GiB).toFixed(1)} GB of RAM`);
  if (!bits.length) return null;
  return `ComfyUI still holds ${bits.join(" and ")} after unloading (its CUDA context, cached and pinned memory, and Python's own heap don't go back while it runs). ${owned ? "Stop ComfyUI to release all of it." : "Close ComfyUI (or let the helper start it, then use Stop) to release all of it."}`;
}

export function makeComfyGpu({ cfg, save, comfyBase, lm, proc, dir, log = console, lmBusy = () => 0, isVaultActive = () => false, meter = null }) {
  const memNow = async (fresh = false) => { if (!meter) return null; try { return await meter.measure(fresh); } catch { return null; } };
  const conf = () => {
    cfg.comfyGpu ||= {};
    const d = gpuDefaults(); let ch = false;
    for (const k of Object.keys(d)) if (cfg.comfyGpu[k] === undefined) { cfg.comfyGpu[k] = JSON.parse(JSON.stringify(d[k])); ch = true; }
    for (const k of Object.keys(d.makeRoom)) if (cfg.comfyGpu.makeRoom[k] === undefined) { cfg.comfyGpu.makeRoom[k] = d.makeRoom[k]; ch = true; }
    if (ch) save();
    return cfg.comfyGpu;
  };
  conf();
  const stateFile = dir ? path.join(dir, "comfy-gpu-state.json") : null;
  const A = { lastAt: Date.now(), freedAt: 0, busy: false, reachable: null, stats: null, statsAt: 0, loadedAt: 0, seenBusy: false, sourceOfBusy: "", lastErr: "", warm: null };
  let lmSaved = null;                 // { models: [{ key, name, config }], at, why }
  try { if (stateFile && fs.existsSync(stateFile)) lmSaved = JSON.parse(fs.readFileSync(stateFile, "utf8")).lmSaved || null; } catch {}
  const persist = () => { try { if (stateFile) { fs.mkdirSync(path.dirname(stateFile), { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify({ lmSaved })); } } catch {} };
  const setSaved = (v) => { lmSaved = v; persist(); };

  // ---- current operation (what the progress bar and the SillyTavern pill show) ----
  const ops = new Map(), subs = new Set();
  function begin(kind, label, detail = "") {
    const op = { id: crypto.randomUUID(), kind, label, detail, startedAt: Date.now(), pct: null };
    ops.set(op.id, op); emit(op);
    return { op, update: (p) => { Object.assign(op, p); emit(op); }, end: () => { ops.delete(op.id); emit(null); } };
  }
  function emit(op) { for (const f of subs) { try { f(op); } catch {} } }
  const current = () => { const l = [...ops.values()]; const o = l[l.length - 1]; return o ? { kind: o.kind, label: o.label, detail: o.detail, pct: o.pct, elapsedMs: Date.now() - o.startedAt } : null; };
  // Run fn while reporting its steps to `onStep` too (used to put them in a chat run's phases).
  async function step(onStep, kind, label, detail, fn) {
    const h = begin(kind, label, detail);
    try { onStep?.(label, detail); return await fn(h); } finally { h.end(); }
  }

  // ---- talking to ComfyUI ----
  async function cj(p, opts = {}) {
    const { timeout = 8000, ...rest } = opts;
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeout);
    try {
      const r = await fetch(comfyBase() + p, { ...rest, signal: ctrl.signal, headers: { "Content-Type": "application/json", ...(rest.headers || {}) } });
      const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch {}
      if (!r.ok) throw Object.assign(new Error((j?.error?.message || j?.error || txt || `HTTP ${r.status}`).toString().slice(0, 400)), { status: r.status, body: j });
      return j ?? {};
    } finally { clearTimeout(t); }
  }
  async function stats(fresh = false) {
    if (!fresh && A.stats?.ok && Date.now() - A.statsAt < 1500) return A.stats;
    try { const j = await cj("/system_stats", { timeout: 4000 }); A.stats = { ok: true, ...parseStats(j) }; A.reachable = true; }
    catch { A.stats = { ok: false, devices: [], held: null, allocated: null, loaded: null }; A.reachable = false; }
    A.statsAt = Date.now();
    return A.stats;
  }
  async function queueInfo() {
    try { const q = await cj("/queue", { timeout: 4000 }); return { ok: true, running: (q.queue_running || []).length, pending: (q.queue_pending || []).length }; }
    catch { return { ok: false, running: 0, pending: 0 }; }
  }
  function noteActivity(src = "") { A.lastAt = Date.now(); A.needsFree = true; if (src) A.sourceOfBusy = src; }

  // ---- LM Studio ----
  async function lmLoaded() {
    const j = await lm.get("/api/v1/models");
    const out = [];
    for (const m of j.models || []) {
      if (m.type && m.type !== "llm") continue;
      for (const i of m.loaded_instances || []) out.push({ key: m.key, name: m.display_name || m.key, instanceId: i.id, config: cleanLoadConfig(i.config), contextLength: i.config?.context_length || null, sizeBytes: m.size_bytes || 0 });
    }
    return out;
  }
  let lmCache = null, lmCacheAt = 0;
  async function lmInfo(fresh = false) {
    if (!fresh && lmCache && Date.now() - lmCacheAt < 4000) return lmCache;
    try { const m = await lmLoaded(); lmCache = { reachable: true, models: m.map(({ key, name, instanceId, sizeBytes, contextLength }) => ({ key, name, instanceId, sizeBytes, contextLength })), totalBytes: m.reduce((a, x) => a + (x.sizeBytes || 0), 0) }; }
    catch (e) { lmCache = { reachable: false, models: [], totalBytes: 0, error: String(e.message || e).slice(0, 160) }; }
    lmCacheAt = Date.now();
    return lmCache;
  }
  async function unloadLm(why, onStep) {
    if (lmBusy() > 0) { log.info?.("[gpu] LM Studio is busy answering; not unloading it for an image."); return { skipped: "lm-busy" }; }
    let loaded; try { loaded = await lmLoaded(); } catch (e) { return { skipped: "lm-unreachable", error: e.message }; }
    if (!loaded.length) return { skipped: "nothing-loaded" };
    const label = loaded.length === 1 ? `Freeing GPU for image… unloading ${prettyModel(loaded[0].key)}` : `Freeing GPU for image… unloading ${loaded.length} models`;
    return step(onStep, "free-for-image", "Freeing GPU for image…", loaded.map((m) => prettyModel(m.key)).join(", "), async () => {
      const keep = [];
      for (const m of loaded) {
        try { await lm.post("/api/v1/models/unload", { instance_id: m.instanceId }); keep.push({ key: m.key, name: m.name, config: m.config }); }
        catch (e) { log.warn?.(`[gpu] couldn't unload ${m.instanceId}: ${e.message}`); }
      }
      if (keep.length) setSaved({ models: keep, at: Date.now(), why });
      lmCacheAt = 0;
      log.info?.(`[gpu] unloaded LM Studio ${keep.map((k) => k.key).join(", ")} for an image (${why}); will reload with the same settings`);
      return { unloaded: keep.map((k) => k.key), label };
    });
  }
  let reloading = null;
  async function reloadLm(onStep) {
    if (!lmSaved) return { skipped: "nothing-saved" };
    if (reloading) return reloading.then(() => ({ joined: true }));
    const saved = lmSaved;
    reloading = (async () => {
      let have = []; try { have = (await lmLoaded()).map((x) => x.key); } catch (e) { throw new Error("LM Studio isn't reachable: " + e.message); }
      const done = [];
      for (const m of saved.models) {
        if (have.includes(m.key)) { done.push(m.key); continue; }                     // already loaded (JIT or by hand): never load twice
        await step(onStep, "reload-lm", `Reloading ${prettyModel(m.key)}…`, "", async (h) => {
          const t0 = Date.now();
          const tick = setInterval(() => h.update({ detail: `${Math.round((Date.now() - t0) / 1000)}s` }), 1000); tick.unref?.();
          try { await lm.post("/api/v1/models/load", { model: m.key, ...cleanLoadConfig(m.config), echo_load_config: true }); done.push(m.key); }
          finally { clearInterval(tick); }
        });
      }
      setSaved(null); lmCacheAt = 0;
      log.info?.(`[gpu] reloaded LM Studio ${done.join(", ")} with its previous settings`);
      return { reloaded: done };
    })().finally(() => { reloading = null; });
    return reloading;
  }

  // ---- ComfyUI free / load ----
  let freeing = null;
  async function waitIdle(ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const q = await queueInfo(); if (!q.ok || (!q.running && !q.pending)) return true; await sleep(400); } return false; }
  async function free({ interrupt = false, why = "manual", onStep = null, wait = 0 } = {}) {
    if (freeing) return freeing;
    freeing = (async () => {
      const s0 = await stats(true);
      if (!s0.ok) throw Object.assign(new Error("ComfyUI isn't reachable, so there's nothing to free."), { status: 502 });
      let q = await queueInfo();
      if (q.running || q.pending) {
        if (interrupt) {
          await cj("/interrupt", { method: "POST", body: "{}" }).catch(() => {});
          await cj("/queue", { method: "POST", body: JSON.stringify({ clear: true }) }).catch(() => {});
          if (!(await waitIdle(20000))) throw Object.assign(new Error("ComfyUI didn't stop its current image in time."), { status: 504 });
        } else if (wait && (await waitIdle(wait))) { /* finished by itself */ }
        else throw Object.assign(new Error("ComfyUI is making an image right now. Wait for it, or use Stop and unload."), { status: 409, busy: true });
      }
      return step(onStep, "free", "Unloading ComfyUI from the GPU…", "", async () => {
        const before = await stats(true);
        const mBefore = memBrief(await memNow(true));
        await cj("/free", { method: "POST", body: JSON.stringify({ unload_models: true, free_memory: true }), timeout: 15000 });
        let after = before;
        for (let i = 0; i < 20; i++) { await sleep(i < 4 ? 250 : 500); after = await stats(true); if (after.loaded === false || (after.loaded === null && i >= 3)) break; }
        A.freedAt = Date.now(); A.needsFree = false;
        // ComfyUI handles the flags right away when idle (gc.collect + empty_cache); give the OS a moment to show it.
        let mAfter = null;
        if (mBefore) { await sleep(800); mAfter = memBrief(await memNow(true)); }
        const reportedFreed = Math.max(0, (before.held ?? before.devices.reduce((a, d) => a + d.used, 0)) - (after.held ?? after.devices.reduce((a, d) => a + d.used, 0)));
        const measuredFreed = mBefore?.comfyVram != null && mAfter?.comfyVram != null ? Math.max(0, mBefore.comfyVram - mAfter.comfyVram) : null;
        const ramFreed = mBefore?.comfyRam != null && mAfter?.comfyRam != null ? Math.max(0, mBefore.comfyRam - mAfter.comfyRam) : null;
        const freed = measuredFreed ?? reportedFreed;
        const residual = residualNote(mAfter, { owned: !!proc?.owned?.() });
        log.info?.(`[gpu] freed ComfyUI (${why}): ${(freed / 1e9).toFixed(1)} GB VRAM${ramFreed != null ? `, ${(ramFreed / 1e9).toFixed(1)} GB RAM` : ""}${residual ? " · " + residual : ""}`);
        return { ok: true, why, before: brief(before, mBefore), after: brief(after, mAfter), freedBytes: freed, freedRamBytes: ramFreed, measured: measuredFreed != null, residual };
      });
    })().finally(() => { freeing = null; });
    return freeing;
  }
  const brief = (s, m = null) => ({ held: s.held, loaded: s.loaded, devices: s.devices.map((d) => ({ name: d.name, total: d.total, free: d.free, used: d.used })), mem: m });
  // Free ComfyUI the configured idle way: stop the process if the helper owns it and you chose stop, else /free.
  async function release(why, onStep) {
    if (conf().idleAction === "stop" && proc?.owned()) { return step(onStep, "free", "Stopping ComfyUI…", "", async () => { await proc.stop(); A.freedAt = Date.now(); A.needsFree = false; A.stats = null; return { ok: true, stopped: true, why }; }); }
    return free({ why, onStep, wait: 20000 });
  }

  let loading = null;
  async function load({ ckpt, loras = [], onStep = null } = {}) {
    if (loading) throw Object.assign(new Error("A model is already being loaded."), { status: 409 });
    if (!ckpt || typeof ckpt !== "string") throw Object.assign(new Error("Pick a checkpoint first (ComfyUI ⚙ → Simple → Checkpoint)."), { status: 400 });
    loading = (async () => {
      noteActivity("load");
      // Start ComfyUI first when the helper manages it and it's stopped.
      if (!(await stats(true)).ok) {
        if (!proc?.canStart()) throw Object.assign(new Error("ComfyUI isn't running, and the helper has no launch command for it (⚙ → Connection)."), { status: 502 });
        const r = await step(onStep, "start", "Starting ComfyUI…", "", () => proc.ensureRunning());
        if (!r.ok) throw Object.assign(new Error(r.error), { status: 504 });
      }
      await beforeImage("load", onStep);
      const q = await queueInfo();
      if (q.running || q.pending) throw Object.assign(new Error("ComfyUI is busy making an image. Try again when it's done."), { status: 409, busy: true });
      const before = await stats(true);
      const mBefore = memBrief(await memNow(true));
      const wf = warmupWorkflow(ckpt, loras);
      return step(onStep, "load", "Loading model…", ckpt.replace(/\.(safetensors|ckpt|pt)$/i, ""), async (h) => {
        const t0 = Date.now();
        const r = await cj("/prompt", { method: "POST", body: JSON.stringify({ prompt: wf, client_id: CLIENT_PREFIX + "warmup" }), timeout: 20000 }).catch((e) => { throw Object.assign(new Error(e.body?.node_errors ? warmErr(e.body) : e.message), { status: 400 }); });
        const pid = r.prompt_id;
        const tick = setInterval(() => h.update({ detail: `${ckpt.replace(/\.(safetensors|ckpt|pt)$/i, "")} · ${Math.round((Date.now() - t0) / 1000)}s` }), 1000); tick.unref?.();
        try {
          let entry = null;
          while (Date.now() - t0 < 20 * 60_000) {
            const hh = await cj("/history/" + encodeURIComponent(pid), { timeout: 8000 }).catch(() => null);
            entry = hh?.[pid];
            if (entry?.status?.completed || entry?.status?.status_str === "error") break;
            if (entry && entry.outputs && Object.keys(entry.outputs).length) break;
            await sleep(400);
          }
          if (!entry) throw Object.assign(new Error("ComfyUI didn't finish loading the model within 20 minutes."), { status: 504 });
          if (entry.status?.status_str === "error") throw Object.assign(new Error(execErr(entry)), { status: 500 });
        } finally {
          clearInterval(tick);
          await cj("/history", { method: "POST", body: JSON.stringify({ delete: [pid] }) }).catch(() => {});   // never leaves a trace in ComfyUI's history
        }
        noteActivity("load"); A.needsFree = true; A.warm = { ckpt, at: Date.now() };
        const after = await stats(true);
        const mAfter = mBefore ? memBrief(await memNow(true)) : null;
        return { ok: true, ms: Date.now() - t0, ckpt, before: brief(before, mBefore), after: brief(after, mAfter) };
      });
    })().finally(() => { loading = null; A.busy = false; });
    return loading;
  }
  const warmErr = (b) => { const first = Object.values(b.node_errors || {})[0]?.errors?.[0]; return first ? `${first.message}${first.details ? ": " + first.details : ""}` : "ComfyUI rejected the warm-up workflow."; };
  const execErr = (e) => { const m = (e.status?.messages || []).find((x) => x[0] === "execution_error")?.[1]; return m?.exception_message ? String(m.exception_message).slice(0, 300) : "Loading the model failed."; };

  // ---- hooks ----
  let preImage = null;
  // Before something makes an image (the site's POST /prompt, SillyTavern's /api/sd/comfy/generate, a Load).
  //   src: "site" | "st" | "load". Starts ComfyUI if it's helper-managed and stopped; unloads LM Studio when Make room is on.
  async function beforeImage(src, onStep = null, opts = {}) {
    noteActivity(src);
    if (src === "st" && conf().makeRoom.st === false) A.stOffAt = Date.now();   // so the queue watcher doesn't make room for this image either
    if (preImage) return preImage;
    preImage = (async () => {
      const out = { ok: true };
      if (opts.autostart !== false && conf().startOnGenerate && proc?.canStart() && !(await stats(true)).ok) {
        const r = await step(onStep, "start", "Starting ComfyUI…", "", () => proc.ensureRunning());
        if (!r.ok) return { ok: false, error: r.error, timeout: !!r.timeout };
        out.started = true;
      }
      const mr = conf().makeRoom;
      if (mr.enabled && mr.imageUnloadsLm && !(src === "st" && mr.st === false)) out.lm = await unloadLm(src, onStep).catch((e) => ({ error: e.message }));
      return out;
    })().finally(() => { preImage = null; });
    return preImage;
  }
  // Before LM Studio is asked for text or told to load a model (chat, rig-side run, SillyTavern text request, load job).
  //   kind: "chat" (model needs to be answering) | "load" (the user is loading this model now)
  let preLm = null;
  async function beforeLm({ model = "", kind = "chat", src = "", onStep = null } = {}) {
    const mr = conf().makeRoom;
    if (!mr.enabled) return { ok: true, skipped: "off" };
    if (src === "st" && mr.st === false) return { ok: true, skipped: "st-off" };
    if (preLm) { await preLm.catch(() => {}); }
    preLm = (async () => {
      const out = { ok: true };
      let need = false;
      const saved = lmSaved;
      if (kind === "load") need = true;
      else {
        let have = null; try { have = (await lmLoaded()).map((x) => x.key); } catch {}
        if (have && model && have.includes(model)) { if (saved) setSaved(null); return { ok: true, skipped: "loaded" }; }   // already answering
        need = true;
        if (saved && model && !saved.models.some((m) => m.key === model)) setSaved(null);   // you moved on to another model
      }
      if (!need) return out;
      if (mr.lmFreesImage) {
        const s = await stats();
        if (s.ok && s.loaded !== false) {
          try { out.freed = await release("lm", onStep); } catch (e) { out.freeError = e.message; log.warn?.("[gpu] couldn't free ComfyUI before LM Studio: " + e.message); }
        }
      }
      if (kind === "load") { setSaved(null); return out; }               // the model you picked replaces whatever we had remembered
      if (lmSaved) {
        try { out.reload = await reloadLm(onStep); } catch (e) { out.reloadError = e.message; log.warn?.("[gpu] couldn't reload LM Studio: " + e.message); }
      }
      return out;
    })().finally(() => { preLm = null; });
    return preLm;
  }

  // ---- watcher: idle tracking, auto-free, reload after idle ----
  let tickBusy = false;
  async function tick() {
    if (tickBusy) return; tickBusy = true;
    try {
      const q = await queueInfo();
      A.reachable = q.ok;
      const busy = q.ok && (q.running + q.pending) > 0;
      if (busy) {
        if (!A.busy && !A.mine) { /* a job we didn't see start */ }
        noteActivity("queue");
        const lmq = conf().makeRoom;
        // An image started by another app that bypasses the helper: make room for it, best effort.
        if (!A.seenBusy && lmq.enabled && lmq.imageUnloadsLm && !freeing && !preImage && !loading && Date.now() - (A.stOffAt || 0) > 120000) beforeImage("queue", null, { autostart: false }).catch(() => {});
        A.seenBusy = true;
      } else A.seenBusy = false;
      A.busy = busy;
      if (!q.ok || busy || loading || freeing) return;
      const idleMs = Date.now() - A.lastAt, c = conf();
      const mr = c.makeRoom;
      // Reload LM Studio (after freeing ComfyUI) once images have stopped for a while.
      if (mr.enabled && lmSaved && mr.reloadAfterMin > 0 && idleMs >= mr.reloadAfterMin * 60_000 && !reloading) {
        log.info?.("[gpu] ComfyUI is idle: freeing it and reloading LM Studio");
        try { await release("idle-reload"); } catch (e) { log.warn?.("[gpu] " + e.message); }
        await reloadLm().catch((e) => log.warn?.("[gpu] reload failed: " + e.message));
        return;
      }
      if (c.autoFreeMin > 0 && idleMs >= c.autoFreeMin * 60_000 && A.needsFree) {
        const s = await stats(true);
        if (s.ok && s.loaded !== false) { log.info?.(`[gpu] ComfyUI idle for ${Math.round(idleMs / 60000)} min: freeing GPU memory`); try { await release("idle"); } catch (e) { log.warn?.("[gpu] auto-free failed: " + e.message); } }
        else A.needsFree = false;
      }
    } catch (e) { log.warn?.("[gpu] watcher: " + e.message); }
    finally { tickBusy = false; }
  }
  const timer = setInterval(() => { tick(); }, Number(process.env.LMW_GPU_TICK_MS) || 4000);
  timer.unref?.();

  function setConfig(b = {}) {
    const c = conf();
    if (b.autoFreeMin !== undefined) { const n = Number(b.autoFreeMin); if (!Number.isFinite(n) || n < 0 || n > 1440) throw Object.assign(new Error("autoFreeMin must be 0 (off) to 1440"), { status: 400 }); c.autoFreeMin = n; }
    if (b.idleAction !== undefined) { if (!["free", "stop"].includes(b.idleAction)) throw Object.assign(new Error('idleAction must be "free" or "stop"'), { status: 400 }); c.idleAction = b.idleAction; }
    if (typeof b.startOnGenerate === "boolean") c.startOnGenerate = b.startOnGenerate;
    if (b.makeRoom && typeof b.makeRoom === "object") {
      for (const k of ["enabled", "imageUnloadsLm", "lmFreesImage", "st"]) if (typeof b.makeRoom[k] === "boolean") c.makeRoom[k] = b.makeRoom[k];
      if (b.makeRoom.st === true || b.makeRoom.enabled === true) A.stOffAt = 0;
      if (b.makeRoom.reloadAfterMin !== undefined) { const n = Number(b.makeRoom.reloadAfterMin); if (Number.isFinite(n) && n >= 0 && n <= 240) c.makeRoom.reloadAfterMin = n; }
    }
    save();
    return conf();
  }
  async function status({ fresh = false } = {}) {
    if (fresh) await tick().catch(() => {});
    const [s, lmi, mem] = await Promise.all([stats(fresh), lmInfo(fresh), memNow(fresh)]);
    const c = conf(), idleMs = Date.now() - A.lastAt;
    return {
      reachable: s.ok, loaded: s.loaded, held: s.held, allocated: s.allocated, mem, devices: s.devices.map((d) => ({ name: d.name, total: d.total, free: d.free, used: d.used })),
      busy: A.busy && !loading, lastActivityAt: A.lastAt, idleSec: Math.round(idleMs / 1000), lastFreeAt: A.freedAt || null,
      freeInSec: c.autoFreeMin > 0 && A.needsFree && s.loaded !== false && !A.busy ? Math.max(0, Math.round(c.autoFreeMin * 60 - idleMs / 1000)) : null,
      warm: A.warm, config: { autoFreeMin: c.autoFreeMin, idleAction: c.idleAction, startOnGenerate: c.startOnGenerate, makeRoom: { ...c.makeRoom } },
      activity: current(), lm: { ...lmi, saved: lmSaved ? lmSaved.models.map((m) => ({ key: m.key, name: prettyModel(m.key), contextLength: m.config?.context_length || null })) : [] },
    };
  }
  return { status, stats, free, load, release, beforeImage, beforeLm, noteActivity, setConfig, conf, current, subscribe: (f) => { subs.add(f); return () => subs.delete(f); }, lmInfo, tick, prettyModel, hasSaved: () => !!lmSaved, busy: () => A.busy, isHolding: async () => (await stats()).loaded };
}
