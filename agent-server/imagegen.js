// "Let AI make images" (helper 1.6.5): the generate_image tool. The model calls it (in a rig run, or through
// POST /api/images/generate from the site), and the helper makes the image on the user's ComfyUI with the same
// workflow code as ComfyUI mode (comfy-core.js): the user's checkpoint / sampler / steps / CFG, or their imported
// workflow, plus LoRAs from the library with their trigger words. Outputs go through the image vault when it is on.
// Nothing here sends image bytes anywhere: the result is a few ids, and the site loads light previews itself.
import crypto from "node:crypto";
import * as K from "../comfy-core.js";
import * as LC from "./lora-core.js";
import * as AL from "./ailora.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clampInt = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
const strip = (s) => String(s || "").replace(/\\/g, "/").replace(/\.(safetensors|ckpt|pt|pth)$/i, "").toLowerCase();
export const MAX_PROMPT = 2400;
export const DOWN_HINT = "ComfyUI isn't running. Tell the user to start ComfyUI on the rig (or turn on 'start ComfyUI when I make an image' in ComfyUI → ⚙ → GPU), then try again.";

// A number a local model may send as text: "512", "512px", "0,8" → number (NaN when there is none).
const numOf = (v) => { if (typeof v === "number") return v; const m = /-?\d+(?:[.,]\d+)?/.exec(String(v ?? "")); return m ? Number(m[0].replace(",", ".")) : NaN; };
// Size from the user's own setting: SD1.5-sized models keep ~512, everything else ~1024. Explicit width/height win.
export function pickSize(a = {}, base = {}) {
  const side = Math.max(Number(base.width) || 0, Number(base.height) || 0);
  const big = side >= 900 || !side;
  const sq = big ? [1024, 1024] : [512, 512], po = big ? [832, 1216] : [512, 768], la = big ? [1216, 832] : [768, 512];
  // "832x1216" / "832×1216" given as one size
  const pair = /^\s*(\d{3,4})\s*[x×*]\s*(\d{3,4})\s*$/i.exec(String(a.size ?? a.resolution ?? (typeof a.width === "string" && /[x×*]/.test(a.width) ? a.width : "")));
  const w0 = pair ? Number(pair[1]) : numOf(a.width), h0 = pair ? Number(pair[2]) : numOf(a.height);
  if (w0 > 0 || h0 > 0) {
    let w = clampInt(w0 > 0 ? w0 : h0, 256, 2048, sq[0]), h = clampInt(h0 > 0 ? h0 : w0, 256, 2048, sq[1]);
    w = Math.round(w / 8) * 8; h = Math.round(h / 8) * 8;
    const cap = 1536 * 1536; if (w * h > cap) { const k = Math.sqrt(cap / (w * h)); w = Math.round(w * k / 8) * 8; h = Math.round(h * k / 8) * 8; }
    return { width: w, height: h };
  }
  const asp = String(a.aspect ?? a.aspect_ratio ?? a.orientation ?? "").toLowerCase().trim();
  const ratio = /^(\d+(?:\.\d+)?)\s*[:x\/]\s*(\d+(?:\.\d+)?)$/.exec(asp);
  if (ratio) { const r = Number(ratio[1]) / Number(ratio[2]); return r < 0.9 ? { width: po[0], height: po[1] } : r > 1.1 ? { width: la[0], height: la[1] } : { width: sq[0], height: sq[1] }; }
  const [width, height] = /^p|tall|vert/.test(asp) ? po : /^l|wide|horiz/.test(asp) ? la : sq;
  return { width, height };
}
// LoRAs as local models send them: an array of objects or names, one object, a JSON string, "a, b", "a; b",
// "<lora:a:0.8>, <lora:b:1>", or "a:0.8" / "a@0.8" / "a (0.8)". → [{ name, strength?, trigger? }]
export function normLoras(v) {
  if (v == null || v === "") return [];
  if (typeof v === "string") {
    const t = v.trim();
    if (/^[\[{]/.test(t)) { try { return normLoras(JSON.parse(t)); } catch {} }
    const tags = [...t.matchAll(/<lora:([^:>]+)(?::([^:>]*))?(?::[^>]*)?>/gi)];
    const parts = tags.length ? tags.map((m) => ({ name: m[1].trim(), ...(m[2] != null && m[2] !== "" ? { strength: m[2] } : {}) })) : t.split(/\s*[,;\n]\s*|\s+\+\s+/).filter(Boolean);
    return normLoras(parts);
  }
  if (!Array.isArray(v)) v = typeof v === "object" ? (v.name || v.lora ? [v] : Object.entries(v).map(([name, strength]) => ({ name, strength }))) : [];
  const out = [];
  for (let l of v) {
    if (typeof l === "string") {
      let name = l.trim(), strength;
      const tag = /^<lora:([^:>]+)(?::([^:>]*))?(?::[^>]*)?>$/i.exec(name);
      if (tag) { name = tag[1].trim(); strength = tag[2]; }
      else { const m = /^(.+?)\s*(?::\s*|@\s*|\(\s*)(-?\d*\.?\d+)\s*\)?$/.exec(name); if (m && !/^\d+$/.test(m[1])) { name = m[1].trim(); strength = m[2]; } }
      l = { name, ...(strength != null && strength !== "" ? { strength } : {}) };
    }
    if (!l || typeof l !== "object") continue;
    const name = String(l.name ?? l.lora ?? l.file ?? "").trim();
    if (!name) continue;
    let strength = l.strength ?? l.weight ?? l.strength_model;
    if (strength != null && strength !== "") { const n = numOf(strength); strength = Number.isFinite(n) ? (/%\s*$/.test(String(strength)) ? n / 100 : n) : undefined; } else strength = undefined;
    const trig = l.trigger ?? l.trigger_word ?? l.triggerWord;
    out.push({ name, ...(strength !== undefined ? { strength } : {}), ...(trig != null ? { trigger: String(trig).slice(0, 120) } : {}) });
  }
  return out.slice(0, 6);
}
const firstStr = (...xs) => { for (const x of xs) { if (typeof x === "string" && x.trim()) return x; if (Array.isArray(x) && x.every((y) => typeof y === "string") && x.join("").trim()) return x.join(", "); } return ""; };
// Validate and clean what the model sent. Throws a short message the model can act on.
export function normArgs(a = {}, base = {}) {
  if (typeof a === "string") { try { a = JSON.parse(a); } catch { a = { prompt: a }; } }
  a = a && typeof a === "object" ? a : {};
  const prompt = firstStr(a.prompt, a.positive_prompt, a.positive, a.description, a.text).trim().slice(0, MAX_PROMPT);
  if (!prompt) throw new Error("prompt is required: describe what to draw in the \"prompt\" argument.");
  const seedN = numOf(a.seed);
  const loras = normLoras(a.loras ?? a.lora ?? a.lora_names);
  const denN = numOf(a.denoise);
  const denoise = Number.isFinite(denN) ? Math.max(0.05, Math.min(1, denN)) : 0.72;
  const referenceImage = firstStr(a.reference_image, a.referenceImage, a.ref).trim().slice(0, 80);
  return { prompt, negative: firstStr(a.negative_prompt, a.negative, a.negativePrompt).trim().slice(0, MAX_PROMPT), ...pickSize(a, base), loras, seed: Number.isFinite(seedN) && seedN >= 0 ? Math.floor(seedN) % K.MAX_SEED : -1, count: clampInt(numOf(a.count ?? a.n ?? a.num_images ?? a.batch), 1, 4, 1), referenceImage, denoise };
}
// What the user's ComfyUI settings (sent by the site) contribute. Only plain values are kept.
export function normSettings(s = {}) {
  s = s && typeof s === "object" ? s : {};
  const p = s.params && typeof s.params === "object" ? s.params : {};
  const str = (v, d = "") => (typeof v === "string" ? v.slice(0, 300) : d);
  const out = { params: { ckpt: str(p.ckpt), sampler: str(p.sampler, "euler"), scheduler: str(p.scheduler, "normal"), steps: clampInt(p.steps, 1, 150, 20), cfg: Math.max(0, Math.min(30, Number(p.cfg) || 7)), negative: str(p.negative, K.DEFAULT_PARAMS.negative), width: clampInt(p.width, 64, 4096, 1024), height: clampInt(p.height, 64, 4096, 1024) }, advanced: null };
  const adv = s.advanced;
  if (s.useAdvanced && adv && K.isApiWorkflow(adv.workflow)) out.advanced = { workflow: adv.workflow, values: adv.values && typeof adv.values === "object" ? adv.values : {}, name: str(adv.name) };
  return out;
}

export function makeImageGen({ comfyBase, vault = null, gpu = null, loras = null, canStart = null, log = console, pollMs = 700, maxWaitMs = 15 * 60_000 }) {
  const base = () => comfyBase();
  async function cj(path, opts = {}) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), opts.timeout || 15000);
    try {
      const r = await fetch(base() + path, { method: opts.method || "GET", headers: opts.body ? { "Content-Type": "application/json" } : undefined, body: opts.body ? JSON.stringify(opts.body) : undefined, signal: ctrl.signal });
      const text = await r.text(); let j = null; try { j = text ? JSON.parse(text) : null; } catch {}
      return { ok: r.ok, status: r.status, j };
    } finally { clearTimeout(t); }
  }
  // Is ComfyUI up, or can the helper start it when an image is made? (Cached 15 s: it rides on /health.)
  let readyAt = 0, readyVal = false;
  async function ready(fresh = false) {
    if (!fresh && Date.now() - readyAt < 15000) return readyVal;
    let ok = false;
    try { ok = (await cj("/system_stats", { timeout: 2500 })).ok; } catch {}
    if (!ok && canStart) { try { ok = !!canStart(); } catch {} }
    readyAt = Date.now(); readyVal = ok; return ok;
  }
  const lastReady = () => readyVal;

  async function libItems() { try { return (await loras?.list?.())?.items || []; } catch { return []; } }
  // Base model of a checkpoint (for "prefer LoRAs that fit"). Cached; falls back to a guess from the name.
  const baseCache = new Map();
  async function ckptBaseOf(ckpt) {
    const k = String(ckpt || ""); if (!k) return "";
    if (baseCache.has(k)) return baseCache.get(k);
    let b = ""; try { b = (await loras?.ckptBase?.(k))?.base || ""; } catch {}
    if (!b) b = LC.baseFromName(k);
    baseCache.set(k, b); return b;
  }
  // LoRA files an imported workflow already loads.
  const workflowLoras = (wf) => Object.values(wf || {}).filter((n) => /^LoraLoader/.test(n?.class_type || "")).map((n) => String(n.inputs?.lora_name || "")).filter(Boolean);

  // Unknown / ambiguous LoRA names: say which, suggest close names, and how to look them up. Nothing is generated, so the
  // model can retry with a corrected name instead of silently getting an image without the LoRA.
  function missingText(r, wanted, lib, known) {
    const pool = lib.length ? lib : known.map((n) => ({ name: strip(n).split("/").pop(), file: n }));
    const parts = [];
    for (const m of r.missing) {
      const amb = (r.ambiguous || []).find((x) => x.want === m);
      if (amb) { parts.push('"' + m + '" matches more than one LoRA: ' + amb.options.slice(0, 6).join(", ") + ". Use one of those names."); continue; }
      const sug = AL.suggestLoras(pool, m, 4).map((x) => String(x.it.name || strip(x.it.file)).split("/").pop());
      parts.push('Unknown LoRA "' + m + '".' + (sug.length ? " Did you mean: " + [...new Set(sug)].join(", ") + "?" : ""));
    }
    const names = (lib.length ? AL.groupCharacters(lib).map((g) => g.items[0].name) : known.map((n) => strip(n).split("/").pop())).slice(0, 25);
    parts.push(names.length ? "Available: " + names.join(", ") + (names.length === 25 ? ", …" : "") + ". Call list_loras to search the library." : "The library has no LoRAs: call generate_image again without loras.");
    parts.push("No image was made.");
    return parts.join(" ");
  }

  // 1.6.6: no repeated LoRA, one LoRA per character, one trigger word per LoRA (ailora.js).
  async function resolveLoras(wanted, info, st) {
    const lib = await libItems();
    const ckpt = st.advanced ? (K.summarizeWorkflow(st.advanced.workflow).ckpt || st.params.ckpt) : st.params.ckpt;
    const ckptBase = await ckptBaseOf(ckpt);
    const existing = st.advanced ? workflowLoras(st.advanced.workflow) : [];
    const r = AL.resolveChoice({ wanted, lib, known: info.loras || [], existing, ckptBase });
    if (r.missing.length) throw new Error(missingText(r, wanted, lib, info.loras || []));
    return r;
  }

  // The compact LoRA list for the generate_image description (cached 60 s per checkpoint).
  let catCache = { key: null, at: 0, text: "" };
  async function catalog(ckpt = "") {
    const key = String(ckpt || "");
    if (catCache.key === key && Date.now() - catCache.at < 60000) return catCache.text;
    const lib = await libItems();
    const text = AL.catalogText(lib, { ckptBase: await ckptBaseOf(key) });
    catCache = { key, at: Date.now(), text };
    return text;
  }

  async function uploadInitImage(initBuf) {
    const fd = new FormData();
    const blob = new Blob([initBuf.buf], { type: initBuf.mime || "image/jpeg" });
    fd.append("image", blob, initBuf.filename || "ref.jpg");
    fd.append("type", "input");
    fd.append("overwrite", "true");
    const r = await fetch(base() + "/upload/image", { method: "POST", body: fd, signal: AbortSignal.timeout(30000) });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j?.name) throw new Error(`ComfyUI refused the reference image upload (HTTP ${r.status})`);
    return { name: j.name, subfolder: j.subfolder || "" };
  }

  function buildWorkflow(n, st, info, lr, init = null) {
    const prompt = AL.addOneTrigger(n.prompt, lr.used).prompt;
    const adv = st.advanced;
    if (adv) {
      const fields = K.detectFields(adv.workflow), vals = { ...adv.values };
      const pos = fields.find((f) => f.role === "positive") || fields.find((f) => f.kind === "text");
      const neg = fields.find((f) => f.role === "negative");
      if (!pos) throw new Error("The user's imported ComfyUI workflow has no prompt input to fill.");
      vals[pos.key] = prompt;
      if (neg && n.negative) vals[neg.key] = n.negative;
      for (const f of fields) {
        if (f.kind === "width" && !adv.keepSize) vals[f.key] = n.width;
        if (f.kind === "height" && !adv.keepSize) vals[f.key] = n.height;
        if (f.kind === "batch") vals[f.key] = n.count;
        if (f.kind === "seed" && n.seed >= 0) vals[f.key] = n.seed;
      }
      let { workflow, usedSeeds } = K.applyFields(adv.workflow, vals, { randomizeSeeds: n.seed < 0 });
      if (lr.list.length) workflow = LC.chainLoras(workflow, lr.list).workflow;
      for (const [id, nd] of Object.entries(workflow)) if (/^SaveImage$/.test(nd.class_type)) nd.inputs.filename_prefix = "LMStudioWeb-AI";
      const sm = K.summarizeWorkflow(workflow);
      return { workflow, seed: Object.values(usedSeeds)[0] ?? n.seed, ckpt: sm.ckpt || "", mode: "advanced", workflowName: adv.name, positive: prompt, negative: sm.negative || "", width: sm.width || n.width, height: sm.height || n.height, steps: sm.steps, cfg: sm.cfg, sampler: sm.sampler, scheduler: sm.scheduler };
    }
    let ckpt = st.params.ckpt;
    if (!info.checkpoints.length) throw new Error("ComfyUI has no checkpoints. Tell the user to put a model in ComfyUI/models/checkpoints.");
    if (!info.checkpoints.includes(ckpt)) ckpt = info.checkpoints[0];
    const p = { ...st.params, ckpt, positive: prompt, negative: n.negative || st.params.negative, width: n.width, height: n.height, batch: n.count, loras: lr.list, seed: n.seed, prefix: "LMStudioWeb-AI", ...(init ? { init, denoise: n.denoise } : {}) };
    const { workflow, seed } = K.defaultWorkflow(p);
    return { workflow, seed, ckpt, mode: "simple", positive: prompt, negative: p.negative, width: n.width, height: n.height, steps: p.steps, cfg: p.cfg, sampler: p.sampler, scheduler: p.scheduler };
  }

  async function submit(workflow, clientId) {
    let body = Buffer.from(JSON.stringify({ prompt: workflow, client_id: clientId })), meta = null;
    if (vault?.active?.()) ({ body, meta } = vault.beforePrompt(body));
    const r = await fetch(base() + "/prompt", { method: "POST", headers: { "Content-Type": "application/json" }, body, signal: AbortSignal.timeout(30000) });
    const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch {}
    if (!r.ok || !j?.prompt_id) throw new Error("ComfyUI rejected the workflow: " + K.errorText(j || { error: text.slice(0, 200) }));
    if (vault?.active?.()) vault.afterPrompt(j.prompt_id, meta);
    return j.prompt_id;
  }
  // Wait until ComfyUI is done with the prompt. Vault on: the helper's own watcher moves the files; ask it for the ids.
  async function wait(pid, { signal, onPhase }) {
    let t0 = Date.now(), lastPos = -2, seenRun = false;
    for (;;) {
      if (signal?.aborted) throw Object.assign(new Error("Stopped."), { aborted: true });
      // The timeout only counts time while ComfyUI isn't working on this prompt: it restarts while the prompt is running (1.7.30).
      if (Date.now() - t0 > maxWaitMs) throw new Error("Timed out waiting for ComfyUI (the image may still finish in ComfyUI's queue).");
      if (vault?.active?.()) {
        const v = await vault.processPrompt(pid).catch(() => ({ state: "pending" }));
        if (v.state === "done") { const all = v.images || [], outs = all.filter((x) => x.out); return { status: v.status, error: v.error, images: (outs.length ? outs : all).map((x) => ({ vault: x.vault, w: x.w, h: x.h })) }; }
        if (v.state === "pending") { await progress(); await sleep(pollMs); continue; }
      }
      const h = await cj("/history/" + encodeURIComponent(pid)).catch(() => null);
      if (h?.j?.[pid] && K.historyFinished(h.j[pid])) { const e = K.parseHistoryEntry(h.j[pid]); return { status: e.status, error: e.error, images: e.images.filter((i) => i.type !== "temp").map((i) => ({ filename: i.filename, subfolder: i.subfolder, type: i.type })) }; }
      const q = await cj("/queue").catch(() => null);
      if (q && !q.ok) { /* keep trying */ }
      else if (q?.j) {
        const run = (q.j.queue_running || []).findIndex((x) => x[1] === pid), pend = (q.j.queue_pending || []).findIndex((x) => x[1] === pid);
        if (run < 0 && pend < 0 && !vault?.active?.()) { await sleep(500); const h2 = await cj("/history/" + encodeURIComponent(pid)).catch(() => null); if (!h2?.j?.[pid]) return { status: "error", error: "ComfyUI no longer has this job (was it restarted, or the queue cleared?)", images: [] }; continue; }
        if (run >= 0) { t0 = Date.now(); if (!seenRun) { seenRun = true; onPhase?.("generating", "Generating image…"); } }
        else if (pend >= 0 && pend !== lastPos) { lastPos = pend; onPhase?.("queued", pend ? `Waiting in ComfyUI's queue (${pend + 1} ahead)` : "Waiting in ComfyUI's queue"); }
      } else if (!q) { throw Object.assign(new Error("Lost contact with ComfyUI while the image was being made."), { down: true }); }
      await sleep(pollMs);
    }
    async function progress() { const q = await cj("/queue").catch(() => null); const run = (q?.j?.queue_running || []).some((x) => x[1] === pid); if (run) t0 = Date.now(); if (run && !seenRun) { seenRun = true; onPhase?.("generating", "Generating image…"); } }
  }

  // args: what the model sent. settings: the site's ComfyUI settings (see normSettings). opts: { signal, onPhase(kind, label, detail?), user }
  // → { ok, images, seed, ... } or { ok: false, error, comfyDown? }.  `content` is the short text for the model.
  async function generate(args, settings = {}, opts = {}) {
    const { signal, onPhase } = opts;
    const phase = (kind, label, detail = "") => { try { onPhase?.(kind, label, detail); } catch {} };
    let st; try { st = normSettings(settings); } catch (e) { return fail("The ComfyUI settings sent with this chat were invalid: " + e.message); }
    let n; try { n = normArgs(args, st.params); } catch (e) { return fail(e.message); }
    function fail(msg, extra = {}) { return { ok: false, error: msg, content: "Error: " + msg, ...extra }; }
    const cid = "lmw-ai-" + crypto.randomBytes(5).toString("hex");
    let pid = null;
    try {
      phase("queued", "Starting image…");
      if (gpu) {
        const g = await gpu.beforeImage("ai", (label, detail) => phase("loading", label, detail || ""), {}).catch(() => null);
        if (g && g.ok === false) return fail(g.error || DOWN_HINT, { comfyDown: true });
      }
      readyAt = 0;
      if (!(await ready(true))) return fail(DOWN_HINT, { comfyDown: true });
      const oi = await cj("/object_info", { timeout: 30000 });
      if (!oi.ok) return fail(`ComfyUI answered ${oi.status} when asked about its models.`, { comfyDown: oi.status >= 500 });
      const info = K.parseObjectInfo(oi.j || {});
      let lr; try { lr = await resolveLoras(n.loras, info, st); } catch (e) { return fail(e.message); }
      if (lr.list.length && !info.hasLora) return fail("This ComfyUI has no LoraLoader node, so LoRAs can't be used.");
      let init = null;
      if (opts.initBuffer?.buf) {
        if (!info.hasImg2img) return fail("This ComfyUI lacks LoadImage/VAEEncode nodes for reference-image generation.");
        phase("queued", "Uploading reference image…");
        init = await uploadInitImage(opts.initBuffer);
      }
      let b; try { b = buildWorkflow(n, st, info, lr, init); } catch (e) { return fail(e.message); }
      phase("queued", "Sending to ComfyUI…");
      pid = await submit(b.workflow, cid);
      gpu?.noteActivity?.("ai");
      const res = await wait(pid, { signal, onPhase: (k, l, d) => phase(k, l, d) });
      if (res.status === "interrupted") return fail("The image was stopped in ComfyUI.");
      if (res.status !== "done" || !res.images.length) return fail(res.error || "ComfyUI finished without an image.");
      phase("saving", `Made ${res.images.length} image${res.images.length === 1 ? "" : "s"}`);
      const loraRows = lr.list.map((l) => ({ name: l.name, strength: l.strength, ...(l.clipStrength != null ? { clipStrength: l.clipStrength } : {}) }));
      return {
        ok: true, images: res.images.slice(0, 4), promptId: pid, seed: b.seed,
        params: { mode: b.mode, ...(b.workflowName ? { workflowName: b.workflowName } : {}), source: "ai", positive: b.positive, negative: b.negative, ckpt: b.ckpt, sampler: b.sampler, scheduler: b.scheduler, steps: b.steps, cfg: b.cfg, width: b.width, height: b.height, batch: n.count, seed: b.seed, seedMode: "fixed", loras: loraRows },
        content: [`Generated ${res.images.length} image${res.images.length === 1 ? "" : "s"} (seed ${b.seed}, ${b.width}×${b.height}, ${String(b.ckpt || "workflow").replace(/\.(safetensors|ckpt)$/i, "")}). ${res.images.length === 1 ? "It is" : "They are"} shown to the user in the chat; don't try to describe ${res.images.length === 1 ? "it" : "them"}.`, AL.loraNote(lr.used, lr.collapsed, lr.matched)].filter(Boolean).join(" "),
      };
    } catch (e) {
      if (e.aborted || signal?.aborted) {
        if (pid) { cj("/queue", { method: "POST", body: { delete: [pid] }, timeout: 5000 }).catch(() => {}); cj("/interrupt", { method: "POST", body: {}, timeout: 5000 }).catch(() => {}); }
        return fail("Stopped.", { stopped: true });
      }
      const code = e.cause?.code || e.code;
      if (e.down || code === "ECONNREFUSED" || code === "ECONNRESET" || code === "UND_ERR_CONNECT_TIMEOUT" || e.name === "TimeoutError") return fail(DOWN_HINT, { comfyDown: true });
      log.warn?.(`[images] ${e.message}`);
      return fail(String(e.message || e).slice(0, 400));
    }
  }
  // list_loras (1.7.35): filtered, one line per character, for the model's arguments.
  async function listLoras(args = {}, ckpt = "") {
    let lib = [], libKnown = true;
    // 2.3.3: listForTools = every installed file plus descriptions / tags for search, and names only ComfyUI lists.
    try { const r = await (loras?.listForTools ? loras.listForTools() : loras?.list?.()); if (!r) libKnown = false; lib = r?.items || []; } catch { libKnown = false; }
    return AL.listLorasText(lib, args, { ckptBase: await ckptBaseOf(ckpt), libKnown });
  }
  function invalidate() { catCache = { key: null, at: 0, text: "" }; }
  return { generate, ready, lastReady, catalog, listLoras, invalidate };
}

// The gallery row (comfy_generations: id, prompt_id, client_id, params, images) and the small record the chat message keeps.
// hide: the vault's "hide all prompts" is on, so the row carries the sealed prompt and the record has none.
export function packResult(res, { hide = false, sealed = null } = {}) {
  const p = res.params, id = crypto.randomUUID();
  const params = hide ? { ...p, positive: "", negative: "", sealed } : p;
  const meta = { images: res.images, seed: res.seed, w: p.width, h: p.height, ckpt: p.ckpt, loras: (p.loras || []).map((l) => l.name), n: res.images.length, ...(hide ? { priv: 1 } : { prompt: p.positive, negative: p.negative }) };
  return { row: { id, prompt_id: res.promptId, client_id: "lmw-ai", params, images: res.images }, meta };
}
