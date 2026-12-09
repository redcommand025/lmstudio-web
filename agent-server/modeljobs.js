// Model load / reload jobs. Loading a big model can take minutes, longer than some tunnels keep one request open,
// so the helper does the unload + load itself and the site polls the job. LM Studio REST API v1 only.
import { longFetch, describeUpstreamError } from "./http-agent.js";
import crypto from "node:crypto";

// The only load settings LM Studio's /api/v1/models/load documents.
const NUM = { context_length: [1, 10_000_000], eval_batch_size: [1, 1_000_000], num_experts: [1, 4096] };
const BOOL = ["flash_attention", "offload_kv_cache_to_gpu"];

export function cleanLoadConfig(c) {
  const out = {};
  if (!c || typeof c !== "object") return out;
  for (const [k, [lo, hi]] of Object.entries(NUM)) {
    const v = Number(c[k]);
    if (c[k] !== undefined && c[k] !== null && c[k] !== "" && Number.isFinite(v) && v >= lo && v <= hi) out[k] = Math.round(v);
  }
  for (const k of BOOL) if (typeof c[k] === "boolean") out[k] = c[k];
  return out;
}

export function isGuardrailError(msg) {
  return /model loading was stopped due to insufficient system resources|adjust the model loading guardrails|would likely overload your system/i.test(String(msg || ""));
}

export function friendlyLoadError(msg, model, cfg = {}) {
  const raw = String(msg || "").trim();
  if (isGuardrailError(raw)) {
    const est = raw.match(/approximately\s+([0-9.]+\s*GB)/i);
    return `LM Studio's memory guardrail blocked loading ${model}${est ? " (it estimated " + est[1] + ")" : ""}. It sometimes under-counts RAM, and there's no way to override this from the site. In the LM Studio app, set Model loading guardrails to Off or Relaxed, then retry. LM Studio said: ${raw.slice(0, 360)}`;
  }
  if (/out of memory|insufficient|not enough (?:vram|memory|ram)|failed to allocate|cuda error|oom|memory/i.test(raw)) {
    const hints = [];
    if (cfg.context_length) hints.push(`a smaller context length (now ${cfg.context_length.toLocaleString("en-US")})`);
    hints.push("a smaller eval batch size", "KV cache on CPU (turn off “Offload KV cache to GPU”)", "a smaller quantization");
    return `Not enough memory to load ${model} with these settings. Try ${hints.join(", ")}. LM Studio said: ${raw.slice(0, 300)}`;
  }
  if (/not found|no such model|unknown model|does not exist/i.test(raw)) return `LM Studio can't find the model “${model}”. Refresh the model list. (${raw.slice(0, 200)})`;
  if (/unknown (?:key|field|param)|unrecognized|invalid|expected|must be/i.test(raw)) return `LM Studio rejected one of the load settings: ${raw.slice(0, 300)}`;
  return raw.slice(0, 400) || "LM Studio couldn't load the model.";
}

export class ModelJobs {
  constructor(cfg, log = console, keepAwake = null) { this.cfg = cfg; this.log = log; this.keepAwake = keepAwake; this.jobs = new Map(); }
  _headers() {
    const h = { "Content-Type": "application/json" };
    if (this.cfg.lmstudioToken) h.Authorization = "Bearer " + this.cfg.lmstudioToken;
    return h;
  }
  async _post(path, body) {
    const url = this.cfg.lmstudioUrl.replace(/\/+$/, "") + path;
    let res;
    try { res = await longFetch(url, { method: "POST", headers: this._headers(), body: JSON.stringify(body) }); }
    catch (e) { throw new Error(`The helper couldn't reach LM Studio at ${this.cfg.lmstudioUrl}: ${describeUpstreamError(e) || e.message}`); }
    const text = await res.text().catch(() => "");
    let json = null; try { json = JSON.parse(text); } catch {}
    if (!res.ok) throw Object.assign(new Error(json?.error?.message || json?.error || json?.message || text || `HTTP ${res.status}`), { status: res.status });
    return json || {};
  }
  async _get(path) {
    const url = this.cfg.lmstudioUrl.replace(/\/+$/, "") + path;
    let res;
    const h = {}; if (this.cfg.lmstudioToken) h.Authorization = "Bearer " + this.cfg.lmstudioToken;
    try { res = await longFetch(url, { method: "GET", headers: h }); }
    catch (e) { throw new Error(`The helper couldn't reach LM Studio at ${this.cfg.lmstudioUrl}: ${describeUpstreamError(e) || e.message}`); }
    const text = await res.text().catch(() => "");
    let json = null; try { json = JSON.parse(text); } catch {}
    if (!res.ok) throw Object.assign(new Error(json?.error?.message || json?.error || text || `HTTP ${res.status}`), { status: res.status });
    return json || {};
  }
  start(body) {
    if (!body || typeof body.model !== "string" || !body.model) throw Object.assign(new Error("model is required"), { status: 400 });
    for (const j of this.jobs.values()) if (j.model === body.model && (j.phase === "freeing" || j.phase === "unloading" || j.phase === "loading")) throw Object.assign(new Error("That model is already being loaded."), { status: 409 });
    const job = {
      id: crypto.randomUUID(), model: body.model, phase: "queued", startedAt: Date.now(), endedAt: null,
      config: cleanLoadConfig(body.config), previous: cleanLoadConfig(body.previousConfig),
      instanceIds: Array.isArray(body.instanceIds) ? body.instanceIds.filter((x) => typeof x === "string").slice(0, 8) : [],
      result: null, error: null, restored: false, unloaded: [],
    };
    this.jobs.set(job.id, job);
    const awake = this.keepAwake?.acquire("loading a model") || (() => {});
    this._run(job).catch((e) => this.log.warn?.(`[models] job ${job.id} crashed: ${e.message}`)).finally(awake);
    for (const [id, j] of this.jobs) if (j.endedAt && Date.now() - j.endedAt > 15 * 60_000) this.jobs.delete(id);
    return this.view(job);
  }
  get(id) { const j = this.jobs.get(id); return j ? this.view(j) : null; }
  view(j) {
    return { id: j.id, model: j.model, phase: j.phase, elapsedMs: (j.endedAt || Date.now()) - j.startedAt, error: j.error, restored: j.restored, unloaded: j.unloaded, result: j.result };
  }
  async _load(job, config) {
    return this._post("/api/v1/models/load", { model: job.model, ...config, echo_load_config: true });
  }
  async _run(job) {
    try {
      if (this.hooks?.beforeLoad) {
        job.phase = "freeing";
        try { await this.hooks.beforeLoad(job); } catch (e) { this.log.warn?.(`[models] make-room step failed: ${e.message}`); }
      }
      if (job.instanceIds.length) {
        job.phase = "unloading";
        for (const id of job.instanceIds) {
          try { await this._post("/api/v1/models/unload", { instance_id: id }); job.unloaded.push(id); }
          catch (e) { if (!/not found|not loaded|no such|unknown/i.test(e.message)) throw new Error(`Couldn't unload ${id} first: ${e.message}`); }
        }
      }
      job.phase = "loading";
      try {
        const r = await this._load(job, job.config);
        job.result = { instance_id: r.instance_id, load_time_seconds: r.load_time_seconds, load_config: r.load_config || null, type: r.type };
        job.phase = "done";
      } catch (e) {
        job.error = friendlyLoadError(e.message, job.model, job.config);
        // Reload failed after the old copy was unloaded: put the previous settings back so the rig isn't left empty.
        if (job.unloaded.length) {
          try {
            const r = await this._load(job, job.previous);
            job.restored = true;
            job.result = { instance_id: r.instance_id, load_time_seconds: r.load_time_seconds, load_config: r.load_config || null, type: r.type };
            job.error += " The previous settings were loaded again.";
          } catch (e2) { job.error += ` The model is now unloaded (restoring it also failed: ${String(e2.message).slice(0, 160)}).`; }
        }
        job.phase = "error";
      }
    } catch (e) { job.error = String(e.message || e); job.phase = "error"; }
    job.endedAt = Date.now();
    this.log.info?.(`[models] ${job.model}: ${job.phase}${job.error ? " — " + job.error.slice(0, 160) : ""}`);
  }
}
