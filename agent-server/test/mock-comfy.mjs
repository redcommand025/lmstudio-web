// Mock ComfyUI server for the helper and site tests: object_info, prompt, queue, history, view, upload, interrupt,
// system_stats and the /ws progress websocket (text events + binary latent previews), with ComfyUI's same-origin check.
// node agent-server/test/mock-comfy.mjs [port]      (GET /__reset clears state; GET /__state shows it)
import http from "node:http";
import crypto from "node:crypto";
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, "latin1"), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, c]); };
export function solidPng(w, h, [r, g, b]) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; const k = ((x >> 3) + (y >> 3)) & 1; raw[o] = k ? r : r >> 1; raw[o + 1] = k ? g : g >> 1; raw[o + 2] = k ? b : b >> 1; } }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const colorOf = (seed) => { const h = crypto.createHash("md5").update(String(seed)).digest(); return [h[0], h[1], h[2]]; };

// opts.dir: write images to <dir>/output, <dir>/temp and <dir>/input on disk like real ComfyUI (and read /view from disk),
// and report the folders in /system_stats argv.
export function startMockComfy(port = 0, opts = {}) {
  const D = opts.dir ? { output: path.join(opts.dir, "output"), temp: path.join(opts.dir, "temp"), input: path.join(opts.dir, "input") } : null;
  if (D) for (const d of Object.values(D)) fs.mkdirSync(d, { recursive: true });
  const fput = (key, buf) => { if (!D) return st.files.set(key, buf); const [t, ...rest] = key.split("/"); const f = path.join(D[t], ...rest); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, buf); };
  const fget = (key) => { if (!D) return st.files.get(key); const [t, ...rest] = key.split("/"); if (!D[t]) return null; try { return fs.readFileSync(path.join(D[t], ...rest)); } catch { return null; } };
  let st;
  const reset = () => { st = { n: 0, queue: [], running: null, history: {}, files: new Map(), uploads: [], prompts: [], interrupts: 0, originRejects: 0, clients: new Map(), loaded: null, loadMs: 300, loads: 0, frees: [], freeFlag: false, memGB: 5.9 }; };
  reset();
  const OBJECT_INFO = {
    CheckpointLoaderSimple: { input: { required: { ckpt_name: [["sd_xl_base_1.0.safetensors", "dreamshaper_8.safetensors", "NovaFurryILV18A.safetensors"]] } }, output: ["MODEL", "CLIP", "VAE"], category: "loaders" },
    LoraLoader: { input: { required: { model: ["MODEL"], clip: ["CLIP"], lora_name: [["add_detail.safetensors", "pixel_art.safetensors", ...(opts.loras || [])]], strength_model: ["FLOAT", { default: 1, min: -100, max: 100 }], strength_clip: ["FLOAT", { default: 1, min: -100, max: 100 }] } }, output: ["MODEL", "CLIP"] },
    KSampler: { input: { required: { model: ["MODEL"], seed: ["INT", { default: 0, min: 0, max: 2 ** 64 - 1 }], steps: ["INT", { default: 20, min: 1, max: 10000 }], cfg: ["FLOAT", { default: 8, min: 0, max: 100 }], sampler_name: [["euler", "euler_ancestral", "dpmpp_2m", "dpmpp_2m_sde"]], scheduler: [["normal", "karras", "exponential", "simple"]], positive: ["CONDITIONING"], negative: ["CONDITIONING"], latent_image: ["LATENT"], denoise: ["FLOAT", { default: 1 }] } } },
    CLIPTextEncode: { input: { required: { text: ["STRING", { multiline: true }], clip: ["CLIP"] } } },
    EmptyLatentImage: { input: { required: { width: ["INT", { default: 512, min: 16, max: 16384 }], height: ["INT", { default: 512, min: 16, max: 16384 }], batch_size: ["INT", { default: 1, min: 1, max: 4096 }] } } },
    VAEDecode: { input: { required: { samples: ["LATENT"], vae: ["VAE"] } } },
    VAEEncode: { input: { required: { pixels: ["IMAGE"], vae: ["VAE"] } } },
    LoadImage: { input: { required: { image: [["example.png"], { image_upload: true }] } } },
    LoadImageMask: { input: { required: { image: [["example.png"], { image_upload: true }], channel: [["alpha", "red", "green", "blue"]] } } },
    KSamplerAdvanced: { input: { required: { model: ["MODEL"], add_noise: [["enable", "disable"]], noise_seed: ["INT", { default: 0, min: 0, max: 2 ** 64 - 1 }], steps: ["INT", { default: 20, min: 1, max: 10000 }], cfg: ["FLOAT", { default: 8, min: 0, max: 100 }], sampler_name: [["euler", "euler_ancestral", "dpmpp_2m"]], scheduler: [["normal", "karras", "simple"]], positive: ["CONDITIONING"], negative: ["CONDITIONING"], latent_image: ["LATENT"], start_at_step: ["INT", { default: 0, min: 0, max: 10000 }], end_at_step: ["INT", { default: 10000, min: 0, max: 10000 }], return_with_leftover_noise: [["disable", "enable"]] } } },
    LoadLoraModel: { input: { required: { model: ["MODEL"] } } },
    SaveImageAdvanced: { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING", { default: "ComfyUI" }] } } },
    SaveImage: { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING", { default: "ComfyUI" }] } } },
    GetImageSize: { input: { required: { image: ['IMAGE'] } }, output: ['INT', 'INT', 'INT'] },
    ComfyMathExpression: { input: { required: { expression: ['STRING', { default: 'a + b' }] } }, output: ['FLOAT', 'INT', 'BOOLEAN'] },
    ImageScale: { input: { required: { image: ['IMAGE'], upscale_method: [['nearest-exact', 'bilinear', 'area', 'bicubic', 'lanczos']], width: ['INT', { default: 512, min: 0 }], height: ['INT', { default: 512, min: 0 }], crop: [['disabled', 'center']] } } },
    PreviewImage: { input: { required: { images: ["IMAGE"] } } },
    FaceDetailer: { input: { required: { image: ["IMAGE"], seed: ["INT", { default: 0 }] } }, output: ["IMAGE"] },
    PrimitiveInt: { input: { required: { value: ["INT", { default: 0 }] } }, output: ["INT"] },
    PrimitiveFloat: { input: { required: { value: ["FLOAT", { default: 0 }] } }, output: ["FLOAT"] },
    RepeatLatentBatch: { input: { required: { samples: ["LATENT"], amount: ["INT", { default: 1 }] } } },
  };
  // Like ComfyUI's validate_prompt: every required input present, links point at real nodes, dropdown values in their list (LoadImage: or an
  // uploaded file), numbers convertible and inside min/max. Fails with the same 400 + node_errors shape.
  function validatePrompt(prompt) {
    const nodeErrors = {};
    for (const [id, n] of Object.entries(prompt)) {
      const errs = [], req = OBJECT_INFO[n.class_type]?.input?.required || {}, inp = n.inputs || {};
      for (const [name, spec] of Object.entries(req)) {
        const v = inp[name], kind = spec[0], cfg = spec[1] || {};
        const bad = (type, message, details) => errs.push({ type, message, details, extra_info: { input_name: name, input_config: spec, received_value: v } });
        if (v === undefined || v === null) { bad("required_input_missing", "Required input is missing", name); continue; }
        if (Array.isArray(v)) { if (!prompt[String(v[0])]) bad("bad_linked_input", "Bad linked input, must be a length-2 list of [node_id, slot_index]", name + ", received_value=" + JSON.stringify(v)); continue; }
        if (Array.isArray(kind)) {
          const okFile = n.class_type === "LoadImage" && name === "image" && !!fget("input/" + String(v).replace(/ \[input\]$/, ""));
          if (!kind.includes(v) && !okFile) bad("value_not_in_list", "Value not in list", name + ": '" + v + "' not in " + JSON.stringify(kind.slice(0, 8)));
        } else if (kind === "INT" || kind === "FLOAT") {
          const x = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
          if (!Number.isFinite(x) || (kind === "INT" && !Number.isInteger(x))) { bad("invalid_input_type", "Failed to convert an input value to a " + kind + " value", name + ", " + v + ", could not convert " + JSON.stringify(v)); continue; }
          if (cfg.min != null && x < cfg.min) bad("value_smaller_than_min", "Value " + x + " smaller than min of " + cfg.min, name);
          else if (cfg.max != null && x > cfg.max) bad("value_bigger_than_max", "Value " + x + " bigger than max of " + cfg.max, name);
        } else if (kind === "STRING" && typeof v !== "string") bad("invalid_input_type", "Failed to convert an input value to a STRING value", name);
      }
      if (errs.length) nodeErrors[id] = { errors: errs, dependent_outputs: [], class_type: n.class_type };
    }
    return nodeErrors;
  }
  const wsSend = (sock, data, bin = false) => {
    if (!sock || sock.destroyed) return;
    const payload = bin ? data : Buffer.from(JSON.stringify(data));
    const len = payload.length;
    let hdr;
    if (len < 126) hdr = Buffer.from([bin ? 0x82 : 0x81, len]);
    else if (len < 65536) { hdr = Buffer.alloc(4); hdr[0] = bin ? 0x82 : 0x81; hdr[1] = 126; hdr.writeUInt16BE(len, 2); }
    else { hdr = Buffer.alloc(10); hdr[0] = bin ? 0x82 : 0x81; hdr[1] = 127; hdr.writeBigUInt64BE(BigInt(len), 2); }
    try { sock.write(Buffer.concat([hdr, payload])); } catch {}
  };
  const toClient = (cid, data, bin) => { for (const s of st.clients.get(cid) || []) wsSend(s, data, bin); };
  const toAll = (data) => { for (const set of st.clients.values()) for (const s of set) wsSend(s, data); };
  const queueRemaining = () => st.queue.length + (st.running ? 1 : 0);
  const status = () => toAll({ type: "status", data: { status: { exec_info: { queue_remaining: queueRemaining() } } } });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Two-stage workflow (preview before a detailer): KSampler → VAEDecode → PreviewImage (temp output, "executed"),
  // then FaceDetailer with progress for opts.detailMs (or MOCK_DETAIL_MS), then the final SaveImage, then execution_success.
  // History is only written at the end, like real ComfyUI. MOCK_EARLY_HISTORY=1 makes the mock expose a partial history
  // entry (preview outputs, completed: false) while the detailer runs, to test clients that must not trust "has outputs".
  async function executeTwoStage(job) {
    st.running = job; status();
    const { id, prompt, client_id: cid } = job;
    const nodes = Object.entries(prompt);
    const find = (ct) => nodes.filter(([, n]) => n.class_type === ct).map(([k]) => k);
    const ks = nodes.find(([, n]) => ["KSampler", "KSamplerAdvanced"].includes(n.class_type));
    const seedOf = (n) => { const v = n?.inputs.seed ?? n?.inputs.noise_seed; return Array.isArray(v) ? prompt[String(v[0])]?.inputs.value ?? prompt[String(v[0])]?.inputs.seed : v; };
    const steps = Math.max(1, Math.min(200, Number(ks?.[1].inputs.steps) || 20));
    const t0 = Date.now(), outputs = {}, order = [];
    const hist = (done) => { st.history[id] = { prompt: [job.number, id, prompt, { client_id: cid }, order.slice()], outputs: JSON.parse(JSON.stringify(outputs)), status: { status_str: done ? "success" : "", completed: !!done, messages: [["execution_start", { prompt_id: id, timestamp: t0 }], ...(done ? [["execution_success", { prompt_id: id, timestamp: Date.now() }]] : [])] } }; };
    toClient(cid, { type: "execution_start", data: { prompt_id: id, timestamp: t0 } });
    const exec = async (node) => { toClient(cid, { type: "executing", data: { node, display_node: node, prompt_id: id } }); await sleep(40); };
    const emit = (k, temp, seed, color) => {
      st.n++;
      const filename = temp ? `ComfyUI_temp_${crypto.randomBytes(3).toString("hex")}_${String(st.n).padStart(5, "0")}_.png` : `${prompt[k].inputs.filename_prefix || "ComfyUI"}_${String(st.n).padStart(5, "0")}_.png`;
      fput((temp ? "temp/" : "output/") + filename, solidPng(64, 64, color || colorOf(String(seed))));
      outputs[k] = { images: [{ filename, subfolder: "", type: temp ? "temp" : "output" }] }; order.push(k);
      toClient(cid, { type: "executed", data: { node: k, display_node: k, output: outputs[k], prompt_id: id } });
      return filename;
    };
    try {
      for (const k of [...find("CheckpointLoaderSimple"), ...find("PrimitiveInt"), ...find("CLIPTextEncode"), ...find("EmptyLatentImage"), ...find("KSampler"), ...find("KSamplerAdvanced")]) { if (job.interrupted) throw new Error("interrupted"); await exec(k); }
      for (let i = 1; i <= steps; i++) { if (job.interrupted) throw new Error("interrupted"); await sleep(20); toClient(cid, { type: "progress", data: { value: i, max: steps, prompt_id: id, node: ks?.[0] } }); }
      for (const k of find("VAEDecode")) { if (job.interrupted) throw new Error("interrupted"); await exec(k); }
      for (const k of find("PreviewImage").slice(0, 1)) { if (job.interrupted) throw new Error("interrupted"); await exec(k); emit(k, true, seedOf(ks?.[1]), [200, 40, 40]); }
      st.stage = { id, stage: "preview" };
      if (process.env.MOCK_EARLY_HISTORY === "1" || opts.earlyHistory) hist(false);
      const fd = find("FaceDetailer")[0];
      if (fd) {
        await exec(fd);
        const dm = Number(process.env.MOCK_DETAIL_MS || opts.detailMs || 4000), n = 8;
        for (let i = 1; i <= n; i++) { if (job.interrupted) throw new Error("interrupted"); await sleep(dm / n); toClient(cid, { type: "progress", data: { value: i, max: n, prompt_id: id, node: fd } }); }
      }
      st.stage = { id, stage: "detailer-done" };
      for (const k of find("SaveImage")) { if (job.interrupted) throw new Error("interrupted"); await exec(k); emit(k, false, seedOf(ks?.[1]), [40, 200, 40]); }
      for (const k of find("PreviewImage").slice(1)) { await exec(k); emit(k, true, seedOf(ks?.[1]), [40, 40, 200]); }
      hist(true);
      st.stage = { id, stage: "done" };
      toClient(cid, { type: "executing", data: { node: null, prompt_id: id } });
      toClient(cid, { type: "execution_success", data: { prompt_id: id, timestamp: Date.now() } });
    } catch (e) {
      st.history[id] = { prompt: [job.number, id, prompt, { client_id: cid }, []], outputs: {}, status: { status_str: "error", completed: false, messages: [[job.interrupted ? "execution_interrupted" : "execution_error", { prompt_id: id, exception_message: "mock error" }]] } };
      toClient(cid, { type: job.interrupted ? "execution_interrupted" : "execution_error", data: { prompt_id: id, exception_message: "mock error" } });
      toClient(cid, { type: "executing", data: { node: null, prompt_id: id } });
    }
    st.running = null; status();
  }
  async function execute(job) {
    if (Object.values(job.prompt || {}).some((n) => n && n.class_type === "FaceDetailer")) return executeTwoStage(job);
    st.running = job; status();
    const { id, prompt, client_id: cid } = job;
    const nodes = Object.entries(prompt);
    const find = (ct) => nodes.filter(([, n]) => n.class_type === ct).map(([k]) => k);
    const ks = nodes.find(([, n]) => n.class_type === "KSampler");
    const steps = Math.max(1, Math.min(200, Number(ks?.[1].inputs.steps) || 20));
    const texts = nodes.filter(([, n]) => n.class_type === "CLIPTextEncode").map(([, n]) => String(n.inputs.text || "")).join(" ");
    const per = /\bslow\b/.test(texts) ? 450 : /\bfail\b/.test(texts) ? 30 : 40;
    const t0 = Date.now();
    toClient(cid, { type: "execution_start", data: { prompt_id: id, timestamp: t0 } });
    toClient(cid, { type: "execution_cached", data: { nodes: [], prompt_id: id } });
    const exec = async (node) => { toClient(cid, { type: "executing", data: { node, display_node: node, prompt_id: id } }); await sleep(60); };
    try {
      { const ck = nodes.find(([, n]) => n.class_type === "CheckpointLoaderSimple"); if (ck) { if (st.loaded !== ck[1].inputs.ckpt_name) { await sleep(st.loadMs); st.loads++; } st.loaded = ck[1].inputs.ckpt_name; } }
      for (const k of [...find("CheckpointLoaderSimple"), ...find("LoraLoader"), ...find("LoadImage"), ...find("CLIPTextEncode"), ...find("EmptyLatentImage"), ...find("VAEEncode")]) { if (job.interrupted) throw new Error("interrupted"); await exec(k); }
      if (ks) {
        await exec(ks[0]);
        for (let i = 1; i <= steps; i++) {
          if (job.interrupted) throw new Error("interrupted");
          await sleep(per);
          if (/\bfail\b/.test(texts) && i === 2) throw Object.assign(new Error("fail"), { fail: true });
          toClient(cid, { type: "progress", data: { value: i, max: steps, prompt_id: id, node: ks[0] } });
          const pv = solidPng(16, 16, colorOf(i));
          const head = Buffer.alloc(8); head.writeUInt32BE(1, 0); head.writeUInt32BE(2, 4);
          toClient(cid, Buffer.concat([head, pv]), true);
        }
      }
      for (const k of find("VAEDecode")) { if (job.interrupted) throw new Error("interrupted"); await exec(k); }
      const outputs = {};
      for (const k of [...find("SaveImage"), ...find("SaveImageAdvanced"), ...find("PreviewImage")]) {
        await exec(k);
        const temp = prompt[k].class_type === "PreviewImage";
        const el = nodes.find(([, n]) => n.class_type === "EmptyLatentImage")?.[1].inputs || {};
        const batch = Math.max(1, Math.min(8, Number(el.batch_size) || 1));
        const seed = ks?.[1].inputs.seed ?? 0;
        const images = [];
        for (let b = 0; b < batch; b++) {
          st.n++;
          const filename = temp ? `ComfyUI_temp_${crypto.randomBytes(3).toString("hex")}_${String(st.n).padStart(5, "0")}_.png` : `${prompt[k].inputs.filename_prefix || "ComfyUI"}_${String(st.n).padStart(5, "0")}_.png`;
          fput((temp ? "temp/" : "output/") + filename, solidPng(64, 64, colorOf(String(seed) + ":" + b)));
          images.push({ filename, subfolder: "", type: temp ? "temp" : "output" });
        }
        outputs[k] = { images };
        toClient(cid, { type: "executed", data: { node: k, display_node: k, output: { images }, prompt_id: id } });
      }
      st.history[id] = { prompt: [job.number, id, prompt, { client_id: cid }, Object.keys(outputs)], outputs, status: { status_str: "success", completed: true, messages: [["execution_start", { prompt_id: id, timestamp: t0 }], ["execution_success", { prompt_id: id, timestamp: Date.now() }]] } };
      toClient(cid, { type: "executing", data: { node: null, prompt_id: id } });
      toClient(cid, { type: "execution_success", data: { prompt_id: id, timestamp: Date.now() } });
    } catch (e) {
      if (job.interrupted) {
        st.history[id] = { prompt: [job.number, id, prompt, { client_id: cid }, []], outputs: {}, status: { status_str: "error", completed: false, messages: [["execution_interrupted", { prompt_id: id }]] } };
        toClient(cid, { type: "execution_interrupted", data: { prompt_id: id, node_id: ks?.[0] || null } });
      } else {
        st.history[id] = { prompt: [job.number, id, prompt, { client_id: cid }, []], outputs: {}, status: { status_str: "error", completed: false, messages: [["execution_error", { prompt_id: id, exception_message: "CUDA out of memory (mock)" }]] } };
        toClient(cid, { type: "execution_error", data: { prompt_id: id, node_id: ks?.[0], node_type: "KSampler", exception_message: "CUDA out of memory (mock)", exception_type: "torch.OutOfMemoryError" } });
      }
      toClient(cid, { type: "executing", data: { node: null, prompt_id: id } });
    }
    st.running = null; status();
    applyFree();
  }
  function applyFree() { if (st.running || !st.freeFlag) return; st.freeFlag = false; st.loaded = null; }
  async function pump() { if (st.running) return; const j = st.queue.shift(); if (!j) return; await execute(j); pump(); }

  const readBody = (req) => new Promise((res) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => res(Buffer.concat(c))); });
  const json = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const p = url.pathname;
    if (p === "/__reset") { reset(); return json(res, 200, { ok: true }); }
    if (p === "/__state") return json(res, 200, { prompts: st.prompts, uploads: st.uploads, interrupts: st.interrupts, loaded: st.loaded, loads: st.loads, frees: st.frees, originRejects: st.originRejects, queue: st.queue.length, running: !!st.running, history: Object.keys(st.history), stage: st.stage || null });
    // ComfyUI rejects requests whose Origin doesn't match Host (CSRF protection); the helper must not forward the site's Origin.
    if (req.headers.origin) { try { if (new URL(req.headers.origin).host !== req.headers.host) { st.originRejects++; res.writeHead(403); return res.end("Forbidden"); } } catch {} }
    const body = await readBody(req);
    if (p === "/system_stats") {
      // VRAM numbers move like real ComfyUI's: loading a checkpoint reserves memory in torch, /free gives it back (the CUDA context stays).
      const total = 25757220864, ctx = 600e6, torchTotal = st.loaded ? Math.round((st.memGB + 0.5) * 1e9) : 0, torchFree = st.loaded ? 0.5e9 : 0;
      return json(res, 200, { system: { os: "posix", comfyui_version: "0.3.99-mock", python_version: "3.12.0", argv: D ? ["main.py", "--listen", "127.0.0.1", "--output-directory", D.output, "--temp-directory", D.temp, "--input-directory", D.input] : ["main.py"] }, devices: [{ name: "cuda:0 NVIDIA GeForce RTX 4090 : cudaMallocAsync", type: "cuda", index: 0, vram_total: total, vram_free: Math.round(total - ctx - torchTotal - (opts.otherVram || 0)), torch_vram_total: torchTotal, torch_vram_free: torchFree }] });
    }
    if (p === "/free" && req.method === "POST") {
      let j = {}; try { j = JSON.parse(body.toString() || "{}"); } catch {}
      st.frees.push(j);
      // ComfyUI only sets flags; its worker applies them between prompts.
      if (j.unload_models || j.free_memory) st.freeFlag = true;
      setTimeout(applyFree, 250);
      return json(res, 200, {});
    }
    if (p === "/__cfg") { for (const [k, v] of url.searchParams) st[k] = Number(v); return json(res, 200, { loadMs: st.loadMs, memGB: st.memGB }); }
    if (p === "/object_info") return json(res, 200, OBJECT_INFO);
    if (p.startsWith("/object_info/")) { const k = decodeURIComponent(p.slice(13)); return json(res, 200, OBJECT_INFO[k] ? { [k]: OBJECT_INFO[k] } : {}); }
    if (p === "/prompt" && req.method === "POST") {
      let j; try { j = JSON.parse(body.toString("utf8")); } catch { return json(res, 400, { error: { type: "invalid_prompt", message: "bad json" } }); }
      if (!j || typeof j !== "object") return json(res, 400, { error: { type: "invalid_prompt", message: "no prompt" } });
      const prompt = j.prompt || {};
      const bad = Object.entries(prompt).find(([, n]) => !OBJECT_INFO[n.class_type]);
      if (bad) return json(res, 400, { error: { type: "invalid_prompt", message: `Cannot execute because node ${bad[1].class_type} does not exist.`, details: "" }, node_errors: {} });
      const ne = validatePrompt(prompt);
      if (Object.keys(ne).length) return json(res, 400, { error: { type: "prompt_outputs_failed_validation", message: "Prompt outputs failed validation", details: "", extra_info: {} }, node_errors: ne });
      const id = crypto.randomUUID();
      const job = { id, prompt, client_id: j.client_id || "", number: st.prompts.length };
      st.prompts.push({ id, client_id: job.client_id, prompt });
      st.queue.push(job); status();
      setTimeout(pump, 30);
      return json(res, 200, { prompt_id: id, number: job.number, node_errors: {} });
    }
    if (p === "/queue" && req.method === "GET") return json(res, 200, { queue_running: st.running ? [[st.running.number, st.running.id, st.running.prompt, { client_id: st.running.client_id }, []]] : [], queue_pending: st.queue.map((q) => [q.number, q.id, q.prompt, { client_id: q.client_id }, []]) });
    if (p === "/queue" && req.method === "POST") { const j = JSON.parse(body.toString() || "{}"); if (j.clear) st.queue = []; if (j.delete) st.queue = st.queue.filter((q) => !j.delete.includes(q.id)); status(); return json(res, 200, {}); }
    if (p === "/interrupt" && req.method === "POST") { st.interrupts++; if (st.running) st.running.interrupted = true; return json(res, 200, {}); }
    if (p === "/history" && req.method === "GET") return json(res, 200, st.history);
    if (p === "/history" && req.method === "POST") { const j = JSON.parse(body.toString() || "{}"); for (const id of j.delete || []) delete st.history[id]; if (j.clear) st.history = {}; return json(res, 200, {}); }
    if (p.startsWith("/history/")) { const id = decodeURIComponent(p.slice(9)); return json(res, 200, st.history[id] ? { [id]: st.history[id] } : {}); }
    if (p === "/view") {
      const key = (url.searchParams.get("type") || "output") + "/" + (url.searchParams.get("subfolder") ? url.searchParams.get("subfolder") + "/" : "") + url.searchParams.get("filename");
      const f = fget(key);
      if (!f) { res.writeHead(404); return res.end("not found"); }
      // preview=jpeg|webp is accepted (same bytes: tests only need the query to succeed)
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": f.length }); return res.end(f);
    }
    if (p === "/__forget") {
      const key = (url.searchParams.get("type") || "output") + "/" + (url.searchParams.get("subfolder") ? url.searchParams.get("subfolder") + "/" : "") + url.searchParams.get("filename");
      const ok = st.files.delete(key);
      return json(res, 200, { ok, key });
    }
    if (p === "/upload/image" && req.method === "POST") {
      const ct = req.headers["content-type"] || "";
      const bnd = (ct.match(/boundary=(.+)$/) || [])[1];
      if (!bnd) return json(res, 400, { error: "no multipart" });
      const s = body.toString("latin1");
      const m = s.match(/name="image"; filename="([^"]+)"[\s\S]*?\r\n\r\n/);
      if (!m) return json(res, 400, { error: "no image field" });
      const start = s.indexOf(m[0]) + m[0].length, end = s.indexOf("\r\n--" + bnd, start);
      const data = Buffer.from(s.slice(start, end), "latin1");
      const name = m[1].replace(/[^\w.-]/g, "_");
      fput("input/" + name, data); st.uploads.push({ name, bytes: data.length });
      return json(res, 200, { name, subfolder: "", type: "input" });
    }
    res.writeHead(404); res.end("not found");
  });
  server.on("upgrade", (req, sock) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname !== "/ws") return sock.end("HTTP/1.1 404 Not Found\r\n\r\n");
    if (req.headers.origin && (() => { try { return new URL(req.headers.origin).host !== req.headers.host; } catch { return false; } })()) { st.originRejects++; return sock.end("HTTP/1.1 403 Forbidden\r\n\r\n"); }
    const key = req.headers["sec-websocket-key"];
    const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const cid = url.searchParams.get("clientId") || crypto.randomUUID();
    if (!st.clients.has(cid)) st.clients.set(cid, new Set());
    st.clients.get(cid).add(sock);
    wsSend(sock, { type: "status", data: { status: { exec_info: { queue_remaining: queueRemaining() } }, sid: cid } });
    if (st.running && st.running.client_id === cid) wsSend(sock, { type: "executing", data: { node: null, prompt_id: null } });
    sock.on("data", (d) => { if ((d[0] & 0x0f) === 8) { try { sock.end(Buffer.from([0x88, 0])); } catch {} } });
    const drop = () => st.clients.get(cid)?.delete(sock);
    sock.on("close", drop); sock.on("error", drop);
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ server, port: server.address().port, state: () => st, reset, dirs: D })));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] || 8188);
  if (process.env.MOCK_COMFY_START_MS) await new Promise((r) => setTimeout(r, Number(process.env.MOCK_COMFY_START_MS)));
  startMockComfy(port, { dir: process.argv[3] || process.env.MOCK_COMFY_DIR || undefined }).then((m) => console.log(`mock ComfyUI on http://127.0.0.1:${m.port}`));
}
