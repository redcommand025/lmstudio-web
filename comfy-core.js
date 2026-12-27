// LM Studio Web — ComfyUI core. Pure ES module (site: window.LMWComfyCore; tests import it in Node).
// Builds the bundled txt2img / img2img workflow (API format), reads /object_info, finds the editable inputs of an
// imported API-format workflow, maps executing nodes to progress phases, and parses /history and preview frames.

// The one shared reasoning_effort mapper (agent-server/effort.js), used by the helper and the site alike.
import { normalizeReasoningEffort as normRE } from "./agent-server/effort.js";
export { normalizeReasoningEffort } from "./agent-server/effort.js";

export const SIZE_PRESETS = [
  { label: "Square 512", w: 512, h: 512 }, { label: "Portrait 512×768", w: 512, h: 768 }, { label: "Landscape 768×512", w: 768, h: 512 },
  { label: "Square 1024", w: 1024, h: 1024 }, { label: "Portrait 832×1216", w: 832, h: 1216 }, { label: "Landscape 1216×832", w: 1216, h: 832 },
  { label: "Wide 1344×768", w: 1344, h: 768 }, { label: "Tall 768×1344", w: 768, h: 1344 },
];
export const DEFAULT_PARAMS = Object.freeze({ positive: "", negative: "blurry, low quality, watermark, text", ckpt: "", sampler: "euler", scheduler: "normal", steps: 20, cfg: 7, seed: -1, seedMode: "random", width: 1024, height: 1024, batch: 1, loras: [], init: null, denoise: 0.75, prefix: "LMStudioWeb",
  // 2.0.5: split files (diffusion_models)
  loader: "auto", unet: "", weightDtype: "default", clip: "", clip2: "", clipType: "", vae: "" });
export const MAX_SEED = 2 ** 48;
export const randomSeed = (rng = Math.random) => Math.floor(rng() * MAX_SEED);
const list = (v) => (Array.isArray(v) && Array.isArray(v[0]) ? v[0] : Array.isArray(v?.[1]?.options) ? v[1].options : Array.isArray(v) && v[0] === "COMBO" && Array.isArray(v[1]?.options) ? v[1].options : []);

export function parseObjectInfo(info = {}) {
  const req = (n) => info[n]?.input?.required || {};
  const ks = req("KSampler");
  return {
    checkpoints: list(req("CheckpointLoaderSimple").ckpt_name),
    samplers: list(ks.sampler_name),
    schedulers: list(ks.scheduler),
    loras: list(req("LoraLoader").lora_name || req("LoraLoaderModelOnly").lora_name),
    hasLora: !!(info.LoraLoader || info.LoraLoaderModelOnly),
    hasLoraLoader: !!info.LoraLoader,
    hasLoraModelOnly: !!info.LoraLoaderModelOnly,
    hasImg2img: !!(info.LoadImage && info.VAEEncode),
    nodeCount: Object.keys(info).length,
    // 2.0.5: split files for Simple Image (diffusion_models + text_encoders + vae)
    ...imageSplitInfo(info),
  };
}
function imageSplitInfo(info) {
  const req = (n) => info[n]?.input?.required || {};
  const opt = (n) => info[n]?.input?.optional || {};
  const unets = list(req("UNETLoader").unet_name);
  const single = info.CLIPLoader ? list(req("CLIPLoader").clip_name) : [];
  const dreq = { ...req("DualCLIPLoader"), ...opt("DualCLIPLoader") };
  const dual = info.DualCLIPLoader ? [...new Set([...list(dreq.clip_name1), ...list(dreq.clip_name2)])] : [];
  const vaes = list(req("VAELoader").vae_name);
  const types = [...new Set([...list(req("CLIPLoader").type), ...list(req("DualCLIPLoader").type)].map(String))];
  return {
    unets, clips: [...new Set([...single, ...dual])], vaes, clipTypes: types,
    weightDtypes: list(req("UNETLoader").weight_dtype).map(String),
    hasUnetLoader: !!info.UNETLoader, hasClipLoader: !!info.CLIPLoader, hasDualClipLoader: !!info.DualCLIPLoader, hasVaeLoader: !!info.VAELoader,
    hasSD3Latent: !!info.EmptySD3LatentImage,
  };
}

// The bundled workflow: Checkpoint → (LoRAs) → CLIP encode ± → KSampler(Empty latent | LoadImage→VAEEncode) → VAEDecode → SaveImage.
export function defaultWorkflow(p = {}, obj = null) {
  p = { ...DEFAULT_PARAMS, ...p };
  // 2.0.5: split files (UNETLoader + CLIPLoader/DualCLIPLoader + VAELoader)
  if (p.loader === "split" || (obj && imageLoaderFor(p, obj) === "split" && !p.ckpt)) return splitImageWorkflow(p, obj);
  const seed = Number(p.seed) >= 0 ? Math.floor(Number(p.seed)) : randomSeed();
  const wf = {
    "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: p.ckpt }, _meta: { title: "Load Checkpoint" } },
    "6": { class_type: "CLIPTextEncode", inputs: { text: p.positive, clip: ["4", 1] }, _meta: { title: "Positive prompt" } },
    "7": { class_type: "CLIPTextEncode", inputs: { text: p.negative || "", clip: ["4", 1] }, _meta: { title: "Negative prompt" } },
    "3": { class_type: "KSampler", inputs: { seed, steps: Math.max(1, Math.round(Number(p.steps) || 20)), cfg: Number(p.cfg) || 7, sampler_name: p.sampler, scheduler: p.scheduler, denoise: 1, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] }, _meta: { title: "KSampler" } },
    "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] }, _meta: { title: "VAE Decode" } },
    "9": { class_type: "SaveImage", inputs: { filename_prefix: p.prefix || "LMStudioWeb", images: ["8", 0] }, _meta: { title: "Save Image" } },
  };
  if (p.init && p.init.name) {
    wf["12"] = { class_type: "LoadImage", inputs: { image: p.init.subfolder ? `${p.init.subfolder}/${p.init.name}` : p.init.name }, _meta: { title: "Load Image" } };
    wf["13"] = { class_type: "VAEEncode", inputs: { pixels: ["12", 0], vae: ["4", 2] }, _meta: { title: "VAE Encode" } };
    wf["3"].inputs.latent_image = ["13", 0];
    wf["3"].inputs.denoise = Math.max(0.01, Math.min(1, Number(p.denoise) || 0.75));
    if ((Number(p.batch) || 1) > 1) { wf["14"] = { class_type: "RepeatLatentBatch", inputs: { samples: ["13", 0], amount: Math.min(8, Math.round(p.batch)) } }; wf["3"].inputs.latent_image = ["14", 0]; }
  } else {
    wf["5"] = { class_type: "EmptyLatentImage", inputs: { width: Math.round(Number(p.width) || 1024), height: Math.round(Number(p.height) || 1024), batch_size: Math.max(1, Math.min(8, Math.round(Number(p.batch) || 1))) }, _meta: { title: "Empty Latent Image" } };
  }
  // LoRA chain between the checkpoint and everything that uses MODEL / CLIP.
  let model = ["4", 0], clip = ["4", 1], nid = 20;
  for (const l of (p.loras || []).filter((x) => x && x.name)) {
    const id = String(nid++);
    const s = Number(l.strength ?? 1);
    wf[id] = { class_type: "LoraLoader", inputs: { lora_name: l.name, strength_model: s, strength_clip: Number(l.clipStrength ?? s), model, clip }, _meta: { title: "LoRA " + l.name } };
    model = [id, 0]; clip = [id, 1];
  }
  wf["3"].inputs.model = model; wf["6"].inputs.clip = clip; wf["7"].inputs.clip = clip;
  return { workflow: wf, seed };
}
// ---------- 2.0.5: Simple Image mode with split files (ComfyUI/models/diffusion_models + text_encoders + vae) ----------
// loader: "auto" (Checkpoint when ComfyUI has checkpoints, else Split files when it has diffusion models), "ckpt", or "split".
export const IMAGE_SPLIT_DEFAULTS = Object.freeze({ loader: "auto", unet: "", weightDtype: "default", clip: "", clip2: "", clipType: "", vae: "" });
const imgBase = (s) => String(s || "").replace(/\\/g, "/").split("/").pop() || "";
// Diffusion models that belong to Video or Music, not images (still selectable, just not auto-picked first).
const NON_IMAGE_UNET = /(?:^|[^a-z])(?:wan[_ .-]?2|wanvideo|hunyuan[_ .-]?video|ltx[_ .-]?v|acestep|ace[_ .-]?step|stable[_ .-]?audio|svd|mochi|cosmos[_ .-]?predict)/i;
export const isNonImageUnet = (n) => NON_IMAGE_UNET.test(String(n || "").replace(/\\/g, "/"));
export function imageSplitAvailable(obj) {
  return !!(obj && obj.hasUnetLoader && obj.hasVaeLoader && (obj.hasClipLoader || obj.hasDualClipLoader) && obj.unets?.length && obj.clips?.length && obj.vaes?.length);
}
export function imageLoaderFor(p = {}, obj = null) {
  const hasCk = !!(obj?.checkpoints?.length);
  const hasSplit = imageSplitAvailable(obj);
  if (!obj) return p.loader === "split" ? "split" : "ckpt";
  if (p.loader === "split") return hasSplit || !hasCk ? "split" : "ckpt";
  if (p.loader === "ckpt") return hasCk || !hasSplit ? "ckpt" : "split";
  return !hasCk && hasSplit ? "split" : "ckpt";
}
// Model family from the diffusion model (and text encoder) file names.
export function inferImageFamily(unet, clip = "", clip2 = "") {
  const u = String(unet || "").replace(/\\/g, "/").toLowerCase();
  const all = (u + " " + String(clip || "") + " " + String(clip2 || "")).toLowerCase();
  if (/qwen[_ .-]?image/.test(u) || (!u && /qwen[_ .-]?image/.test(all))) return "qwen_image";
  if (/chroma/.test(u)) return "chroma";
  if (/z[_ .-]?image|lumina/.test(u)) return "lumina2";
  if (/flux/.test(u)) return "flux";
  if (/sd[_ .-]?3|stable[_ .-]?diffusion[_ .-]?3/.test(u)) return "sd3";
  if (/sdxl|sd[_ .-]?xl|illustrious|pony|noob/.test(u)) return "sdxl";
  if (/qwen[_ .-]?2[._]?5[_ .-]?vl/.test(all) && !u) return "qwen_image";
  return "";
}
export function inferImageClipType(unet, clip = "", clip2 = "", types = null) {
  const fam = inferImageFamily(unet, clip, clip2);
  const want = fam || (clip2 ? "sdxl" : "stable_diffusion");
  if (!Array.isArray(types) || !types.length || types.includes(want)) return want;
  if (want === "stable_diffusion" && types.includes("sd")) return "sd";
  return types[0];
}
const pickBy = (arr, res) => { for (const re of res) { const hit = (arr || []).find((n) => re.test(imgBase(n))); if (hit) return hit; } return ""; };
// Sensible text encoder(s) + VAE for a diffusion model. Returns { clip, clip2, vae } ("" when nothing fits).
export function pairImageSplit(unet, obj = {}) {
  const clips = obj.clips || [], vaes = obj.vaes || [];
  const fam = inferImageFamily(unet);
  const dualOk = !!obj.hasDualClipLoader;
  let clip = "", clip2 = "", vae = "";
  const clipL = () => pickBy(clips, [/^clip[_ .-]?l\b/i, /clip[_ .-]?l[_.-]/i]);
  const t5 = () => pickBy(clips, [/^t5[_ .-]?xxl/i, /t5/i]);
  const clipG = () => pickBy(clips, [/^clip[_ .-]?g\b/i, /clip[_ .-]?g[_.-]/i]);
  if (fam === "flux") {
    if (dualOk && t5() && clipL()) { clip = clipL(); clip2 = t5(); }
    else { clip = t5() || clipL(); clip2 = ""; }
    vae = pickBy(vaes, [/^ae\.(safetensors|sft|pt)$/i, /flux.*vae|vae.*flux/i, /^ae[_ .-]/i]);
  } else if (fam === "sd3") {
    const c1 = clipG() || clipL();
    clip = c1; clip2 = dualOk && t5() && c1 ? t5() : "";
    vae = pickBy(vaes, [/sd3.*vae|vae.*sd3/i]);
  } else if (fam === "sdxl") {
    clip = clipL(); clip2 = dualOk && clip && clipG() ? clipG() : "";
    vae = pickBy(vaes, [/sdxl.*vae|vae.*sdxl/i]);
  } else if (fam === "qwen_image") {
    clip = pickBy(clips, [/qwen[_ .-]?2[._]?5[_ .-]?vl[_ .-]?7b/i, /qwen.*vl/i, /qwen[_ .-]?image/i]);
    vae = pickBy(vaes, [/qwen[_ .-]?image[_ .-]?vae/i, /qwen.*vae/i]);
  } else if (fam === "lumina2") {
    clip = pickBy(clips, [/qwen[_ .-]?3[_ .-]?4b/i, /qwen/i, /gemma/i]);
    vae = pickBy(vaes, [/^ae\.(safetensors|sft|pt)$/i, /flux.*vae/i]);
  } else if (fam === "chroma") {
    clip = t5();
    vae = pickBy(vaes, [/^ae\.(safetensors|sft|pt)$/i, /flux.*vae/i]);
  }
  if (!clip) {
    // Unknown family: a text encoder that isn't plainly for video/music, else the first one.
    clip = clips.find((n) => !/(?:^|[^a-z])(?:umt5|ace15|ace[_ .-]?step)/i.test(imgBase(n))) || clips[0] || "";
  }
  if (!vae) vae = vaes.find((n) => !/(?:^|[^a-z])(?:wan|ace[_ .-]?1|hunyuan[_ .-]?video|ltx)/i.test(imgBase(n))) || vaes[0] || "";
  return { clip, clip2, vae };
}
export function defaultImageUnet(obj = {}) {
  const unets = obj.unets || [];
  return unets.find((n) => !isNonImageUnet(n)) || unets[0] || "";
}
// Fills the split-file slots of simple image params in place (keeps valid choices, pairs missing ones). Returns p.
export function fillImageSplit(p, obj, { repair = false } = {}) {
  if (!obj) return p;
  const unets = obj.unets || [], clips = obj.clips || [], vaes = obj.vaes || [];
  const unetChanged = !p.unet || (unets.length && !unets.includes(p.unet));
  if (unetChanged) p.unet = defaultImageUnet(obj);
  const pair = pairImageSplit(p.unet, obj);
  if (repair || !p.clip || (clips.length && !clips.includes(p.clip))) p.clip = pair.clip;
  if (repair) p.clip2 = pair.clip2;
  // clip2 "" means "single encoder". It is only auto-paired when the slot was never set, or when the diffusion model changed (repair).
  else if (p.clip2 == null || (unetChanged && !p.clip2None)) p.clip2 = pair.clip2;
  else if (p.clip2 && clips.length && !clips.includes(p.clip2)) p.clip2 = "";
  if (repair || !p.vae || (vaes.length && !vaes.includes(p.vae))) p.vae = pair.vae;
  if (p.clipType && Array.isArray(obj.clipTypes) && obj.clipTypes.length && !obj.clipTypes.includes(p.clipType)) p.clipType = "";
  if (obj.weightDtypes?.length && !obj.weightDtypes.includes(p.weightDtype)) p.weightDtype = obj.weightDtypes.includes("default") ? "default" : obj.weightDtypes[0];
  return p;
}
export function imageClipTypeFor(p, obj) {
  const types = obj?.clipTypes?.length ? obj.clipTypes : null;
  if (p.clipType && (!types || types.includes(p.clipType))) return p.clipType;
  return inferImageClipType(p.unet, p.clip, p.clip2, types);
}

// 2.0.5: Simple Image with split files. UNETLoader → CLIPLoader (one encoder) or DualCLIPLoader (two) → (LoRAs) →
// CLIP encode ± → KSampler (Empty latent | LoadImage → VAEEncode) → VAEDecode → SaveImage, VAE from VAELoader.
const SD3_LATENT_TYPES = new Set(["sd3", "flux", "chroma", "lumina2", "qwen_image", "auraflow", "hunyuan_image", "hidream", "flux2", "omnigen2", "pixart", "cosmos"]);
function splitImageWorkflow(p, obj) {
  const q = { ...p };
  if (obj) fillImageSplit(q, obj);
  if (!q.unet) throw new Error("Pick a diffusion model first (ComfyUI/models/diffusion_models) in ⚙ Settings → Simple.");
  if (!q.clip) throw new Error("Pick a text encoder first (ComfyUI/models/text_encoders or clip) in ⚙ Settings → Simple.");
  if (!q.vae) throw new Error("Pick a VAE first (ComfyUI/models/vae) in ⚙ Settings → Simple.");
  const seed = Number(q.seed) >= 0 ? Math.floor(Number(q.seed)) : randomSeed();
  const type = imageClipTypeFor(q, obj);
  const useDual = !!q.clip2 && (!obj || obj.hasDualClipLoader !== false);
  const wf = {
    "4": { class_type: "UNETLoader", inputs: { unet_name: q.unet, weight_dtype: q.weightDtype || "default" }, _meta: { title: "Load Diffusion Model" } },
    "11": useDual
      ? { class_type: "DualCLIPLoader", inputs: { clip_name1: q.clip, clip_name2: q.clip2, type }, _meta: { title: "Load Text Encoders" } }
      : { class_type: "CLIPLoader", inputs: { clip_name: q.clip, type }, _meta: { title: "Load Text Encoder" } },
    "10": { class_type: "VAELoader", inputs: { vae_name: q.vae }, _meta: { title: "Load VAE" } },
    "6": { class_type: "CLIPTextEncode", inputs: { text: q.positive, clip: ["11", 0] }, _meta: { title: "Positive prompt" } },
    "7": { class_type: "CLIPTextEncode", inputs: { text: q.negative || "", clip: ["11", 0] }, _meta: { title: "Negative prompt" } },
    "3": { class_type: "KSampler", inputs: { seed, steps: Math.max(1, Math.round(Number(q.steps) || 20)), cfg: Number(q.cfg) || 7, sampler_name: q.sampler, scheduler: q.scheduler, denoise: 1, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] }, _meta: { title: "KSampler" } },
    "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["10", 0] }, _meta: { title: "VAE Decode" } },
    "9": { class_type: "SaveImage", inputs: { filename_prefix: q.prefix || "LMStudioWeb", images: ["8", 0] }, _meta: { title: "Save Image" } },
  };
  if (q.init && q.init.name) {
    wf["12"] = { class_type: "LoadImage", inputs: { image: q.init.subfolder ? `${q.init.subfolder}/${q.init.name}` : q.init.name }, _meta: { title: "Load Image" } };
    wf["13"] = { class_type: "VAEEncode", inputs: { pixels: ["12", 0], vae: ["10", 0] }, _meta: { title: "VAE Encode" } };
    wf["3"].inputs.latent_image = ["13", 0];
    wf["3"].inputs.denoise = Math.max(0.01, Math.min(1, Number(q.denoise) || 0.75));
    if ((Number(q.batch) || 1) > 1) { wf["14"] = { class_type: "RepeatLatentBatch", inputs: { samples: ["13", 0], amount: Math.min(8, Math.round(q.batch)) } }; wf["3"].inputs.latent_image = ["14", 0]; }
  } else {
    // 16-channel models (Flux, SD3, Qwen-Image, Lumina2/Z-Image, Chroma) need EmptySD3LatentImage when ComfyUI has it.
    const sd3 = SD3_LATENT_TYPES.has(type); // core ComfyUI node; sent even when the helper's slim object_info leaves it out
    wf["5"] = sd3
      ? { class_type: "EmptySD3LatentImage", inputs: { width: Math.round(Number(q.width) || 1024), height: Math.round(Number(q.height) || 1024), batch_size: Math.max(1, Math.min(8, Math.round(Number(q.batch) || 1))) }, _meta: { title: "Empty Latent Image" } }
      : { class_type: "EmptyLatentImage", inputs: { width: Math.round(Number(q.width) || 1024), height: Math.round(Number(q.height) || 1024), batch_size: Math.max(1, Math.min(8, Math.round(Number(q.batch) || 1))) }, _meta: { title: "Empty Latent Image" } };
  }
  const cap = obj ? { hasLoraLoader: obj.hasLoraLoader !== false, hasLoraModelOnly: !!obj.hasLoraModelOnly } : null;
  const { model, clip } = chainSimpleLoras(wf, ["4", 0], ["11", 0], q.loras, cap);
  wf["3"].inputs.model = model; wf["6"].inputs.clip = clip || ["11", 0]; wf["7"].inputs.clip = clip || ["11", 0];
  return { workflow: wf, seed };
}

export const usesImg2img = (wf) => Object.values(wf || {}).some((n) => n.class_type === "LoadImage");

// ---------- video mode & outputs (1.8.0) ----------
export const VIDEO_EXT = /\.(mp4|webm|mov|mkv|m4v)$/i;
export const AUDIO_EXT = /\.(flac|mp3|wav|ogg|opus|m4a|aac)$/i;
export const ANIM_EXT = /\.(gif|webp|apng)$/i;
const MIME_BY_EXT = { mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska", flac: "audio/flac", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", opus: "audio/opus", m4a: "audio/mp4", aac: "audio/aac", gif: "image/gif", webp: "image/webp", apng: "image/apng", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg" };
export function mimeForOutput(im) {
  if (!im || typeof im !== "object") return "application/octet-stream";
  if (typeof im.mime === "string" && im.mime) return im.mime;
  const fmt = String(im.format || "").toLowerCase();
  if (fmt.startsWith("audio/")) return fmt.includes("mpeg") || fmt.includes("mp3") ? "audio/mpeg" : fmt.includes("flac") ? "audio/flac" : fmt.includes("wav") ? "audio/wav" : fmt.includes("opus") ? "audio/opus" : fmt.includes("ogg") ? "audio/ogg" : fmt.includes("mp4") || fmt.includes("m4a") ? "audio/mp4" : fmt.includes("aac") ? "audio/aac" : fmt;
  if (fmt.startsWith("video/")) return fmt.includes("mp4") ? "video/mp4" : fmt.includes("webm") ? "video/webm" : fmt.includes("quicktime") || fmt.includes("mov") ? "video/quicktime" : "video/mp4";
  if (fmt.startsWith("image/")) return fmt;
  const m = String(im.filename || "").match(/\.([a-z0-9]+)$/i);
  return (m && MIME_BY_EXT[m[1].toLowerCase()]) || "application/octet-stream";
}
export function isAudioOutput(im) {
  if (!im || typeof im !== "object") return false;
  if (im.media === "audio") return true;
  const mime = mimeForOutput(im);
  return mime.startsWith("audio/") || AUDIO_EXT.test(String(im.filename || ""));
}
export function isVideoOutput(im) {
  if (!im || typeof im !== "object") return false;
  if (im.media === "video") return true;
  const mime = mimeForOutput(im);
  return mime.startsWith("video/") || VIDEO_EXT.test(String(im.filename || ""));
}
export function isAnimatedOutput(im) {
  if (!im || typeof im !== "object") return false;
  const mime = mimeForOutput(im);
  return mime === "image/gif" || mime === "image/apng" || (mime === "image/webp" && (im.animated || im.media === "animated")) || ANIM_EXT.test(String(im.filename || ""));
}
export const mediaKind = (im) => (isAudioOutput(im) ? "audio" : isVideoOutput(im) ? "video" : isAnimatedOutput(im) ? "animated" : "image");
export function matchesGalleryMedia(im, g, media = "all") {
  if (!media || media === "all") return true;
  if (im) {
    if (media === "music") return isAudioOutput(im);
    if (media === "video") return isVideoOutput(im);
    if (media === "image") return !isAudioOutput(im) && !isVideoOutput(im);
  }
  const m = g?.params?.media || "";
  if (media === "music") return m === "music";
  if (media === "video") return m === "video";
  if (media === "image") return m !== "video" && m !== "music";
  return true;
}

function sanitizeLoras(raw, avail, notes) {
  const listIn = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const l of listIn) {
    if (!l || typeof l.name !== "string" || !l.name) continue;
    if (Array.isArray(avail) && avail.length && !avail.includes(l.name)) { notes.push(`LoRA “${base(l.name)}” isn't installed and was left out.`); continue; }
    const s = numIn(l.strength ?? l.strength_model, 1, -4, 4);
    const cs = l.clipStrength != null || l.strength_clip != null ? numIn(l.clipStrength ?? l.strength_clip, s, -4, 4) : s;
    const st = l.stage === "high" || l.stage === "low" ? { stage: l.stage } : {};
    out.push({ name: l.name, strength: s, clipStrength: cs, ...(l.on === false ? { on: false } : {}), ...st });
  }
  return out;
}

function chainSimpleLoras(wf, modelLink, clipLink, loras, cap = null) {
  let model = modelLink, clip = clipLink, nid = 20;
  const active = (Array.isArray(loras) ? loras : []).filter((x) => x && x.name && x.on !== false);
  if (!active.length) return { model, clip };
  const hasLoader = cap ? cap.hasLoraLoader !== false : true;
  const hasModelOnly = cap ? !!cap.hasLoraModelOnly : false;
  const useModelOnly = !clip || (!hasLoader && hasModelOnly);
  for (const l of active) {
    const id = String(nid++);
    const s = Number(l.strength ?? l.strength_model ?? 1);
    if (useModelOnly) {
      wf[id] = { class_type: "LoraLoaderModelOnly", inputs: { lora_name: l.name, strength_model: s, model }, _meta: { title: "LoRA " + l.name } };
      model = [id, 0];
    } else {
      const cs = Number(l.clipStrength ?? l.strength_clip ?? s);
      wf[id] = { class_type: "LoraLoader", inputs: { lora_name: l.name, strength_model: s, strength_clip: cs, model, clip }, _meta: { title: "LoRA " + l.name } };
      model = [id, 0]; clip = [id, 1];
    }
  }
  return { model, clip };
}

export const MUSIC_DURATION_PRESETS = [
  { label: "15s (short clip)", s: 15 },
  { label: "30s (standard)", s: 30 },
  { label: "60s (1 minute)", s: 60 },
  { label: "120s (2 minutes)", s: 120 },
  { label: "180s (3 minutes)", s: 180 },
];
export const DEFAULT_MUSIC_PARAMS = Object.freeze({
  positive: "", negative: "", lyrics: "", lyricsStrength: 0.99,
  engine: "auto", ckpt: "", unet: "", clip: "", vae: "", saveNode: "auto",
  sampler: "euler", scheduler: "simple", steps: 50, cfg: 5, seed: -1, seedMode: "random",
  seconds: 30, loras: [], prefix: "LMStudioWeb_song",
  // 2.0.1: ACE-Step 1.5
  loader: "auto", clip2: "", bpm: 120, timesignature: "4", language: "en", keyscale: "E minor",
  generateAudioCodes: true, cfgScale: 2, temperature: 0.85, topP: 0.9, topK: 0, minP: 0, shift: 3,
  // 2.0.2: High-Noise + Low-Noise (2-stage KSamplerAdvanced) for ACE-Step 1.5. "unet"/"ckpt" is the High-Noise file when dualStage is on.
  dualStage: false, unetLow: "", ckptLow: "", splitStep: 0, cfgLow: 0,
});

// ---------- 2.0.1: ACE-Step 1.5 ----------
// File-name checks for the Comfy-Org ACE-Step 1.5 files:
//   checkpoints/ace_step_1.5_turbo_aio.safetensors                      (all-in-one)
//   diffusion_models/acestep_v1.5_{base,turbo,xl_base,xl_sft,xl_turbo}.safetensors
//   text_encoders/qwen_{0.6b,1.7b,4b}_ace15.safetensors, vae/ace_1.5_vae.safetensors
const aceBase = (s) => String(s || "").replace(/\\/g, "/").split("/").pop() || "";
// 2.0.4: ACE-Step 1.5 name checks. "ace" must start the name or follow a non-letter, so names that merely contain "ace"
// inside a word (e.g. "Face model-00001-of-00002", "surface", "space", "replace") never count as ACE-Step.
// Accepts ace_step_1.5, acestep_v1.5, ace-step-1.5, ace_step1.5, ace1.5, ace_15, ace15 … (but not ACE-Step 1.0 like ace_step_v1_3.5b).
const ACE15_RE = /(?:^|[^a-z])ace(?:[_ .-]?step)?[_ .-]?(?:v?1[._-]?5|15)(?![0-9])/i;
const aceHit = (n) => { const full = String(n || "").replace(/\\/g, "/"); return ACE15_RE.test(aceBase(full)) || ACE15_RE.test(full); };
// Size tag of an ACE-Step 1.5 text encoder: "06" (Qwen3-0.6B text encoder), "17" (1.7B LM), "4" (4B LM) or "".
export function ace15ClipSize(n) {
  const b = aceBase(n);
  if (/0[._]?6[_ .-]?b/i.test(b)) return "06";
  if (/1[._]?7[_ .-]?b/i.test(b)) return "17";
  if (/(?:^|[^0-9.])4[_ .-]?b/i.test(b)) return "4";
  return "";
}
const isAioName = (n) => /(?:^|[^a-z])aio(?:[^a-z]|$)|all[_ .-]?in[_ .-]?one/i.test(aceBase(n));
export const isAce15Checkpoint = (n) => aceHit(n);
export const isAce15Unet = (n) => aceHit(n) && !isAioName(n) && !/vae/i.test(aceBase(n));
// Text encoders: any ACE-Step 1.5 encoder (qwen_0.6b_ace15, qwen_1.7b_ace15, qwen_4b_ace15, ace_step_1.5 text encoders…).
// Non-ACE Qwen encoders from image/video modes (qwen_2.5_vl_7b, qwen_3_4b, umt5…) never match.
export const isAce15Clip = (n) => aceHit(n) && !/vae/i.test(aceBase(n)) && !isAioName(n);
export const isAce15Vae = (n) => aceHit(n) && /vae/i.test(aceBase(n));
export const isAceStep15Model = (n) => isAce15Checkpoint(n) || isAce15Unet(n);
const ACE15_LANGS = ["ar", "az", "bg", "bn", "ca", "cs", "da", "de", "el", "en", "es", "fa", "fi", "fr", "he", "hi", "hr", "ht", "hu", "id", "is", "it", "ja", "ko", "la", "lt", "ms", "ne", "nl", "no", "pa", "pl", "pt", "ro", "ru", "sa", "sk", "sr", "sv", "sw", "ta", "te", "th", "tl", "tr", "uk", "ur", "vi", "yue", "zh", "unknown"];
const ACE15_ROOTS = ["C", "C#", "Db", "D", "D#", "Eb", "E", "F", "F#", "Gb", "G", "G#", "Ab", "A", "A#", "Bb", "B"];
export const ACE15_FALLBACKS = Object.freeze({
  timesignatures: ["2", "3", "4", "6"],
  languages: ACE15_LANGS,
  keyscales: [...ACE15_ROOTS.map((r) => r + " major"), ...ACE15_ROOTS.map((r) => r + " minor")],
});
export const ACE15_DEFAULTS = Object.freeze({
  loader: "auto", clip2: "", bpm: 120, timesignature: "4", language: "en", keyscale: "E minor",
  generateAudioCodes: true, cfgScale: 2, temperature: 0.85, topP: 0.9, topK: 0, minP: 0, shift: 3,
});
// Standard TextEncodeAceStepAudio1.5 inputs (all required in ComfyUI), used when the node schema isn't known.
const ACE15_ENC_INPUTS = ["clip", "tags", "lyrics", "seed", "bpm", "duration", "timesignature", "language", "keyscale", "generate_audio_codes", "cfg_scale", "temperature", "top_p", "top_k", "min_p"];

const uniq = (a) => [...new Set(a.filter((x) => typeof x === "string" && x))];
const findName = (arr, re, not) => arr.find((n) => re.test(aceBase(n)) && !(not && not.test(aceBase(n)))) || "";

// Which loader ACE-Step 1.5 uses: "ckpt" (all-in-one CheckpointLoaderSimple) or "split" (UNET + text encoders + VAE).
export function ace15LoaderFor(p = {}, mobj = null) {
  const eng = (mobj?.engines || []).find((e) => e.id === "acestep15") || null;
  const canCkpt = eng ? eng.hasAio !== false : true;
  const canSplit = eng ? eng.hasSplit !== false : true;
  // 2.0.4: a saved "ckpt" choice only counts when an ACE-Step 1.5 all-in-one checkpoint exists.
  const aioOk = canCkpt && (!mobj?.ace15 || !!mobj.ace15.ckpt || p.ace15Other === true);
  if (p.loader === "ckpt" && aioOk) return "ckpt";
  if (p.loader === "split" && canSplit) return "split";
  // auto: follow the chosen file names, then whichever 1.5 files exist.
  if (canCkpt && p.ckpt && isAce15Checkpoint(p.ckpt)) return "ckpt";
  if (canSplit && p.unet && isAce15Unet(p.unet) && !(canCkpt && !p.ckpt)) return "split";
  if (canCkpt && (mobj?.ace15?.ckpt || (!canSplit && (mobj?.checkpoints || []).length))) return "ckpt";
  if (canSplit && (mobj?.ace15?.unet || (mobj?.unets || []).length)) return "split";
  if (canCkpt && p.ckpt) return "ckpt";
  if (canSplit && p.unet && p.clip && p.vae) return "split";
  return canCkpt ? "ckpt" : "split";
}

function comboOr(v, fb) { const l = list(v).map(String); return l.length ? l : fb.slice(); }
function pickCombo(v, avail, d, fb) {
  const s = v == null ? "" : String(v);
  if (s && avail.includes(s)) return s;
  if (d && avail.includes(d)) return d;
  if (fb && avail.includes(fb)) return fb;
  return avail[0] || d || "";
}
function ace15Fields(s, d, mobj) {
  const o = mobj?.ace15 || {};
  const ts = o.timesignatures?.length ? o.timesignatures : ACE15_FALLBACKS.timesignatures;
  const langs = o.languages?.length ? o.languages : ACE15_FALLBACKS.languages;
  const keys = o.keyscales?.length ? o.keyscales : ACE15_FALLBACKS.keyscales;
  const gac = s.generateAudioCodes ?? s.generate_audio_codes;
  return {
    loader: ["auto", "ckpt", "split"].includes(s.loader) ? s.loader : (["auto", "ckpt", "split"].includes(d.loader) ? d.loader : "auto"),
    bpm: numIn(s.bpm, numIn(d.bpm, 120, 10, 300, true), 10, 300, true),
    timesignature: pickCombo(s.timesignature, ts, d.timesignature != null ? String(d.timesignature) : "4", "4"),
    language: pickCombo(s.language, langs, d.language, "en"),
    keyscale: pickCombo(s.keyscale, keys, d.keyscale, "E minor"),
    generateAudioCodes: typeof gac === "boolean" ? gac : (typeof d.generateAudioCodes === "boolean" ? d.generateAudioCodes : true),
    cfgScale: numIn(s.cfgScale ?? s.cfg_scale, numIn(d.cfgScale, 2, 0, 100), 0, 100),
    temperature: numIn(s.temperature, numIn(d.temperature, 0.85, 0, 2), 0, 2),
    topP: numIn(s.topP ?? s.top_p, numIn(d.topP, 0.9, 0, 2000), 0, 2000),
    topK: numIn(s.topK ?? s.top_k, numIn(d.topK, 0, 0, 100, true), 0, 100, true),
    minP: numIn(s.minP ?? s.min_p, numIn(d.minP, 0, 0, 1), 0, 1),
    shift: numIn(s.shift, numIn(d.shift, 3, 0.1, 20), 0.1, 20),
  };
}

// 2.0.2: High-Noise / Low-Noise ACE-Step 1.5 pair among the installed files of one kind (UNETs or checkpoints).
// Returns the preferred High-Noise file and its matching Low-Noise file (names that agree apart from high/low first).
function ace15HighLowPair(files, isAce) {
  const cands = (Array.isArray(files) ? files : []).filter((n) => typeof n === "string" && isAce(n));
  const highs = cands.filter((n) => inferNoiseStage(n) === "high"), lows = cands.filter((n) => inferNoiseStage(n) === "low");
  if (!highs.length || !lows.length) return { high: "", low: "" };
  const pair = inferDualStageModels(cands, highs[0]);
  return { high: pair.high || highs[0], low: pair.low && pair.low !== (pair.high || highs[0]) ? pair.low : (lows.find((l) => l !== highs[0]) || "") };
}
// Split step for the ACE-Step 1.5 2-stage pass: 0 = auto (Math.ceil(steps / 2)), else clamped to 1 .. steps - 1.
export function musicDualSplitStep(steps, splitStep) {
  const n = Math.max(1, Math.round(Number(steps) || 50));
  if (n <= 1) return 1;
  const want = Number(splitStep) > 0 ? Math.round(Number(splitStep)) : Math.ceil(n / 2);
  return Math.max(1, Math.min(n - 1, want));
}

export function parseMusicObjectInfo(info = {}) {
  const req = (n) => info[n]?.input?.required || {};
  const ks = req("KSampler");
  const checkpoints = list(req("CheckpointLoaderSimple").ckpt_name);
  const unets = list(req("UNETLoader").unet_name);
  const clipsSingle = list(req("CLIPLoader").clip_name);
  const dualReq = { ...req("DualCLIPLoader"), ...(info.DualCLIPLoader?.input?.optional || {}) };
  const dualClips1 = info.DualCLIPLoader ? list(dualReq.clip_name1) : [];
  const dualClips2 = info.DualCLIPLoader ? list(dualReq.clip_name2) : [];
  // 2.0.1: text encoders listed by CLIPLoader and/or DualCLIPLoader (ACE-Step 1.5 split files use DualCLIPLoader).
  const clips = uniq([...clipsSingle, ...dualClips1, ...dualClips2]);
  const vaes = list(req("VAELoader").vae_name);
  const saveNodes = [];
  if (info.SaveAudioMP3) saveNodes.push("SaveAudioMP3");
  if (info.SaveAudioOpus) saveNodes.push("SaveAudioOpus");
  if (info.SaveAudio) saveNodes.push("SaveAudio");
  if (info.SaveAudioFLAC) saveNodes.push("SaveAudioFLAC");
  if (info.SaveAudioWAV) saveNodes.push("SaveAudioWAV");
  const hasCkpt = !!(info.CheckpointLoaderSimple && checkpoints.length);
  const hasUnet = !!(info.UNETLoader && info.CLIPLoader && info.VAELoader && unets.length && clips.length && vaes.length);
  const engines = [];
  if (info.EmptyAceStepLatentAudio && info.TextEncodeAceStepAudio && info.VAEDecodeAudio && (hasCkpt || hasUnet)) {
    engines.push({ id: "acestep", label: "ACE-Step (Songs & Lyrics)", supportsLyrics: true, useCkpt: hasCkpt, hasCondZeroOut: !!info.ConditioningZeroOut });
  }
  if (info.EmptyLatentAudio && info.VAEDecodeAudio && info.CLIPTextEncode && (hasCkpt || hasUnet)) {
    engines.push({ id: "stableaudio", label: "Stable Audio Open", supportsLyrics: false, useCkpt: hasCkpt, hasCondStable: !!info.ConditioningStableAudio });
  }
  // 2.0.1: ACE-Step 1.5
  // 2.0.4: "All-in-one" is only offered when an ACE-Step 1.5 checkpoint is installed (not just any image/other checkpoint).
  const hasAio15 = !!(info.CheckpointLoaderSimple && checkpoints.length);
  const hasClipAny = !!((info.CLIPLoader && clipsSingle.length) || (info.DualCLIPLoader && (dualClips1.length || dualClips2.length)));
  const aceSplitFiles = unets.some(isAce15Unet);
  const hasSplit15 = !!(info.UNETLoader && info.VAELoader && unets.length && vaes.length && hasClipAny && (aceSplitFiles || !checkpoints.some(isAce15Checkpoint)));
  let ace15 = null;
  if (info["EmptyAceStep1.5LatentAudio"] && info["TextEncodeAceStepAudio1.5"] && info.VAEDecodeAudio && (hasAio15 || hasSplit15)) {
    const enc = info["TextEncodeAceStepAudio1.5"]?.input || {};
    const encAll = { ...(enc.required || {}), ...(enc.optional || {}) };
    ace15 = {
      timesignatures: comboOr(encAll.timesignature, ACE15_FALLBACKS.timesignatures),
      languages: comboOr(encAll.language, ACE15_FALLBACKS.languages),
      keyscales: comboOr(encAll.keyscale, ACE15_FALLBACKS.keyscales),
      inputs: Object.keys(encAll).length ? Object.keys(encAll) : null,
      ckpt: checkpoints.find(isAce15Checkpoint) || "",
      unet: unets.find((n) => isAce15Unet(n) && /^acestep/i.test(aceBase(n))) || unets.find(isAce15Unet) || "",
      clip: clips.find((n) => isAce15Clip(n) && ace15ClipSize(n) === "06") || clips.find(isAce15Clip) || "",
      clip2: clips.find((n) => isAce15Clip(n) && ace15ClipSize(n) === "17") || clips.find((n) => isAce15Clip(n) && ace15ClipSize(n) === "4") || clips.find((n) => isAce15Clip(n) && ace15ClipSize(n) !== "06") || "",
      vae: vaes.find(isAce15Vae) || "",
    };
    if (!ace15.clip2) ace15.clip2 = ace15.clip;
    // 2.0.2: High-Noise + Low-Noise pairs (e.g. acestep_v1.5_high_noise + acestep_v1.5_low_noise).
    const up = ace15HighLowPair(unets, isAce15Unet);
    if (up.high && up.low) { ace15.unet = up.high; ace15.unetLow = up.low; } else ace15.unetLow = "";
    const cp = ace15HighLowPair(checkpoints, isAce15Checkpoint);
    if (cp.high && cp.low) { ace15.ckpt = cp.high; ace15.ckptLow = cp.low; } else ace15.ckptLow = "";
    ace15.hasHighLowPair = !!((ace15.unet && ace15.unetLow && ace15.unet !== ace15.unetLow) || (ace15.ckpt && ace15.ckptLow && ace15.ckpt !== ace15.ckptLow));
    engines.push({ id: "acestep15", label: "ACE-Step 1.5 (Songs & Lyrics)", supportsLyrics: true, useCkpt: hasAio15 && !hasSplit15, hasAio: hasAio15, hasSplit: hasSplit15, hasDualClip: !!info.DualCLIPLoader, hasSingleClip: !!info.CLIPLoader, hasAuraFlow: !!info.ModelSamplingAuraFlow, hasCondZeroOut: !!info.ConditioningZeroOut });
  }
  const has15Models = !!(ace15 && (ace15.ckpt || ace15.unet || checkpoints.some(isAceStep15Model) || unets.some(isAceStep15Model)));
  const bestEngine = ace15 && has15Models ? "acestep15" : (engines[0]?.id || "");
  const missing = [];
  if (!saveNodes.length) missing.push("an audio save node (SaveAudio, SaveAudioMP3, or SaveAudioOpus)");
  if (!engines.length) {
    if (!info.EmptyAceStepLatentAudio && !info["EmptyAceStep1.5LatentAudio"] && !info.EmptyLatentAudio) missing.push("ComfyUI audio nodes (ACE-Step or Stable Audio Open)");
    else if (!info.VAEDecodeAudio) missing.push("VAEDecodeAudio node");
    else if (!hasCkpt && !hasUnet) missing.push("a music checkpoint or UNET/CLIP/VAE model");
    else missing.push("music model nodes (ACE-Step or Stable Audio Open)");
  }
  const loras = list(req("LoraLoader").lora_name || req("LoraLoaderModelOnly").lora_name);
  return {
    ready: engines.length > 0 && saveNodes.length > 0,
    engines, saveNodes, missing,
    bestEngine,
    bestSave: saveNodes[0] || "",
    checkpoints, unets, clips, vaes, loras,
    clipsSingle, dualClips1, dualClips2, ace15,
    hasLora: !!(info.LoraLoader || info.LoraLoaderModelOnly),
    hasLoraLoader: !!info.LoraLoader,
    hasLoraModelOnly: !!info.LoraLoaderModelOnly,
    samplers: list(ks.sampler_name),
    schedulers: list(ks.scheduler),
    // 2.0.2: 2-stage High-Noise + Low-Noise needs KSamplerAdvanced and the ACE-Step 1.5 engine.
    hasKSamplerAdvanced: !!info.KSamplerAdvanced,
    canDualStage: !!(info.KSamplerAdvanced && engines.some((e) => e.id === "acestep15")),
  };
}

// 2.0.4: keep ACE-Step 1.5 model slots on ACE-Step 1.5 files. Mutates and returns m (a sanitized music params object).
export function fixAce15Models(m, mobj, s = m, fillLow = true) {
  let { ckpt, unet, clip, clip2, vae, unetLow, ckptLow } = m;
  const a15o = mobj?.ace15 || null;
  const clip2List = mobj?.dualClips2?.length ? uniq([...mobj.dualClips2, ...(mobj.clips || [])]) : mobj?.clips;
  const dualStage = !!m.dualStage;
  const a15 = m;
// 2.0.4: ACE-Step 1.5 never silently uses models from other modes (Image / Video / ACE-Step 1.0). Every model slot that
// holds a non-ACE-Step-1.5 file (saved prefs from another engine, the first-installed-file fallback, …) is replaced by the
// detected ACE-Step 1.5 file, or cleared when none is installed. A file from "Other files" is kept only when the user
// explicitly picked it in ACE-Step 1.5 mode (ace15Other).
let ace15Other = s.ace15Other === true || s.ace15Other === "true";
  if (mobj) {
  const fixSlot = (cur, isAce, detected, avail) => {
    if (cur && isAce(cur)) return cur;
    if (cur && ace15Other && (!Array.isArray(avail) || !avail.length || avail.includes(cur))) return cur;
    return detected || "";
  };
  ckpt = fixSlot(ckpt, isAce15Checkpoint, a15o?.ckpt, mobj.checkpoints);
  unet = fixSlot(unet, isAce15Unet, a15o?.unet, mobj.unets);
  clip = fixSlot(clip, isAce15Clip, a15o?.clip, mobj.clips);
  clip2 = fixSlot(clip2, isAce15Clip, a15o?.clip2 || a15o?.clip, clip2List);
  vae = fixSlot(vae, isAce15Vae, a15o?.vae, mobj.vaes);
  const badLowU = !!unetLow && !isAce15Unet(unetLow) && !ace15Other, badLowC = !!ckptLow && !isAce15Checkpoint(ckptLow) && !ace15Other;
  unetLow = fixSlot(unetLow, isAce15Unet, "", mobj.unets);
  ckptLow = fixSlot(ckptLow, isAce15Checkpoint, "", mobj.checkpoints);
  if ((fillLow || badLowU) && dualStage && !unetLow && unet) {
    const cand = a15o?.unetLow || (Array.isArray(mobj.unets) ? inferDualStageModels(mobj.unets.filter(isAce15Unet), unet).low : "");
    if (cand && cand !== unet) unetLow = cand;
  }
  if ((fillLow || badLowC) && dualStage && !ckptLow && ckpt) {
    const cand = a15o?.ckptLow || (Array.isArray(mobj.checkpoints) ? inferDualStageModels(mobj.checkpoints.filter(isAce15Checkpoint), ckpt).low : "");
    if (cand && cand !== ckpt) ckptLow = cand;
  }
  // Text encoder pairing: DualCLIPLoader(type "ace") builds the 4B LM when either file is a 4B encoder, and loads every
  // non-0.6B file into it. A 1.7B (2048-wide) file next to a 4B (2560-wide) file fails with a size mismatch, so a mixed
  // 1.7B + 4B pair (or a lone 1.7B/4B without the 0.6B encoder) goes back to the detected pair.
  if (clip && clip2 && isAce15Clip(clip) && isAce15Clip(clip2)) {
    const a = ace15ClipSize(clip), b = ace15ClipSize(clip2);
    const mixed = (a === "17" && b === "4") || (a === "4" && b === "17");
    const noSmall = a && b && a !== "06" && b !== "06" && clip !== clip2 && a15o?.clip && ace15ClipSize(a15o.clip) === "06";
    if ((mixed || noSmall) && a15o?.clip) { clip = a15o.clip; clip2 = a15o.clip2 || a15o.clip; }
  }
  if (a15.loader === "ckpt" && a15o && !a15o.ckpt && !ace15Other && a15o.unet) a15.loader = "split";
}
  Object.assign(m, { ckpt, unet, clip, clip2, vae, unetLow, ckptLow, ace15Other });
  if (!ace15Other) delete m.ace15Other;
  return m;
}

export function sanitizeMusicParams(src = {}, mobj = null, fb = DEFAULT_MUSIC_PARAMS) {
  const s = src && typeof src === "object" ? src : {};
  const notes = [];
  const holder = {};
  let ace15Other = false;
  const d = fb || DEFAULT_MUSIC_PARAMS;
  const engines = (mobj?.engines || []).map((e) => e.id);
  const saveNodes = mobj?.saveNodes || [];
  let engine = typeof s.engine === "string" && s.engine && s.engine !== "auto" ? s.engine : (mobj?.bestEngine || d.engine || "auto");
  if (engines.length && !engines.includes(engine)) engine = engines[0];
  let saveNode = typeof s.saveNode === "string" && s.saveNode && s.saveNode !== "auto" ? s.saveNode : (mobj?.bestSave || d.saveNode || "auto");
  if (saveNodes.length && !saveNodes.includes(saveNode)) saveNode = saveNodes[0];
  let ckpt = pick(s.ckpt, mobj?.checkpoints, d.ckpt, "Checkpoint", notes);
  let unet = pick(s.unet, mobj?.unets, d.unet, "UNET", notes);
  let clip = pick(s.clip, mobj?.clips, d.clip, "CLIP", notes);
  let vae = pick(s.vae, mobj?.vaes, d.vae, "VAE", notes);
  const sampler = pick(s.sampler, mobj?.samplers, d.sampler, "Sampler", notes);
  const scheduler = pick(s.scheduler, mobj?.schedulers, d.scheduler, "Scheduler", notes);
  const steps = numIn(s.steps, d.steps, 1, 200, true);
  const cfg = numIn(s.cfg, d.cfg, 0, 30);
  const seconds = numIn(s.seconds, d.seconds, 1, 600);
  const lyricsStrength = numIn(s.lyricsStrength, d.lyricsStrength, 0, 2);
  const rawSeed = s.seed === "" || s.seed == null ? NaN : Number(s.seed);
  const seedOk = Number.isFinite(rawSeed) && rawSeed >= 0 && rawSeed < MAX_SEED;
  const seedMode = s.seedMode === "fixed" && seedOk ? "fixed" : "random";
  const seed = seedOk ? Math.floor(rawSeed) : -1;
  const loras = sanitizeLoras(s.loras, mobj?.loras, notes);
  // 2.0.1: ACE-Step 1.5 fields (loader choice, 2nd text encoder, BPM, time signature, key, language, audio codes…).
  const a15 = ace15Fields(s, d, mobj);
  const clip2List = mobj?.dualClips2?.length ? uniq([...mobj.dualClips2, ...(mobj.clips || [])]) : mobj?.clips;
  let clip2 = pick(s.clip2 ?? (s.clip2 === undefined ? d.clip2 : ""), clip2List, d.clip2 || mobj?.ace15?.clip2, "Text encoder 2", notes);
  // 2.0.2: High-Noise + Low-Noise (2-stage) for ACE-Step 1.5.
  const a15o = mobj?.ace15 || null;
  const pairOk = engine === "acestep15" && !!a15o?.hasHighLowPair;
  let dualStage;
  if (s.dualStage === undefined) dualStage = pairOk && (!mobj || mobj.hasKSamplerAdvanced !== false);
  else if (s.dualStage === null && d.dualStage === undefined) dualStage = pairOk; // prefs that never stored the choice
  else dualStage = s.dualStage === true || s.dualStage === "true";
  const validLow = (v, avail) => typeof v === "string" && v && (!Array.isArray(avail) || !avail.length || avail.includes(v)) ? v : "";
  let unetLow = validLow(s.unetLow, mobj?.unets) || (s.unetLow === undefined || s.unetLow === "" ? validLow(d.unetLow, mobj?.unets) : "");
  let ckptLow = validLow(s.ckptLow, mobj?.checkpoints) || (s.ckptLow === undefined || s.ckptLow === "" ? validLow(d.ckptLow, mobj?.checkpoints) : "");
  // Nothing chosen yet (falls back to the first installed file): start from the detected High-Noise file.
  if (dualStage && a15o) {
    const chose = (v) => typeof v === "string" && !!v;
    if (a15o.unet && !chose(s.unet) && !chose(d.unet) && unet !== a15o.unet && isAce15Unet(a15o.unet)) unet = a15o.unet;
    if (a15o.ckpt && !chose(s.ckpt) && !chose(d.ckpt) && ckpt !== a15o.ckpt && isAce15Checkpoint(a15o.ckpt)) ckpt = a15o.ckpt;
  }
  if (dualStage && !unetLow) {
    const cand = a15o?.unetLow || (Array.isArray(mobj?.unets) ? inferDualStageModels(mobj.unets.filter(isAce15Unet), unet).low : "");
    if (cand && cand !== unet) unetLow = cand;
  }
  if (dualStage && !ckptLow) {
    const cand = a15o?.ckptLow || (Array.isArray(mobj?.checkpoints) ? inferDualStageModels(mobj.checkpoints.filter(isAce15Checkpoint), ckpt).low : "");
    if (cand && cand !== ckpt) ckptLow = cand;
  }
  if (engine === "acestep15" && mobj) fixAce15Models(Object.assign(holder, { ckpt, unet, clip, clip2, vae, unetLow, ckptLow, dualStage, loader: a15.loader }), mobj, s);
  if (engine === "acestep15" && mobj) { ({ ckpt, unet, clip, clip2, vae, unetLow, ckptLow } = holder); if (holder.loader) a15.loader = holder.loader; ace15Other = !!holder.ace15Other; }
  let splitStep = numIn(s.splitStep, numIn(d.splitStep, 0, 0, 199, true), 0, 199, true);
  if (splitStep > 0) splitStep = steps > 1 ? Math.max(1, Math.min(steps - 1, splitStep)) : 0;
  let cfgLow = numIn(s.cfgLow, numIn(d.cfgLow, 0, 0, 30), 0, 30);
  if (cfgLow > 0) cfgLow = Math.max(0.1, Math.min(30, cfgLow));
  return {
    params: {
      positive: typeof s.positive === "string" ? s.positive : "",
      negative: typeof s.negative === "string" ? s.negative : d.negative,
      lyrics: typeof s.lyrics === "string" ? s.lyrics : "",
      lyricsStrength,
      engine, saveNode, ckpt, unet, clip, vae, sampler, scheduler, steps, cfg, seconds, seed, seedMode, loras,
      prefix: typeof s.prefix === "string" && s.prefix ? s.prefix : d.prefix,
      ...a15, clip2,
      dualStage, unetLow, ckptLow, splitStep, cfgLow,
      ...(ace15Other ? { ace15Other: true } : {}),
    },
    notes,
  };
}

function attachAudioSave(wf, audioLink, p, saveNode) {
  const prefix = p.prefix || "LMStudioWeb_song";
  if (saveNode === "SaveAudioMP3") {
    wf["9"] = { class_type: "SaveAudioMP3", inputs: { audio: audioLink, filename_prefix: prefix, quality: "V0" }, _meta: { title: "Save Audio (MP3)" } };
  } else if (saveNode === "SaveAudioOpus") {
    wf["9"] = { class_type: "SaveAudioOpus", inputs: { audio: audioLink, filename_prefix: prefix, quality: "128k" }, _meta: { title: "Save Audio (Opus)" } };
  } else if (saveNode === "SaveAudioFLAC") {
    wf["9"] = { class_type: "SaveAudioFLAC", inputs: { audio: audioLink, filename_prefix: prefix }, _meta: { title: "Save Audio (FLAC)" } };
  } else if (saveNode === "SaveAudioWAV") {
    wf["9"] = { class_type: "SaveAudioWAV", inputs: { audio: audioLink, filename_prefix: prefix }, _meta: { title: "Save Audio (WAV)" } };
  } else {
    wf["9"] = { class_type: "SaveAudio", inputs: { audio: audioLink, filename_prefix: prefix }, _meta: { title: "Save Audio" } };
  }
}

// 2.0.2: ACE-Step 1.5 High-Noise + Low-Noise two-pass song: the High-Noise model runs steps 0 -> split, then the
// Low-Noise model continues split -> end with KSamplerAdvanced, keeping the leftover noise between passes.
// Works with split files (two UNETLoaders sharing DualCLIPLoader/CLIPLoader + VAELoader) and all-in-one checkpoints.
function dualStageMusicWorkflow(wf, p, mobj, eng, d) {
  const { seed, steps, cfg, seconds, saveNode, useCkpt } = d;
  if (mobj && !mobj.hasKSamplerAdvanced) throw new Error("High-Noise + Low-Noise needs ComfyUI's KSamplerAdvanced node, which this ComfyUI doesn't have. Update ComfyUI or turn off 2-stage.");
  let clipLink, vaeLink, highSrc, lowSrc;
  if (useCkpt) {
    if (!p.ckpt) throw new Error("Pick a High-Noise ACE-Step 1.5 checkpoint first (in Settings).");
    if (!p.ckptLow) throw new Error("Pick a Low-Noise ACE-Step 1.5 checkpoint in Settings -> Simple.");
    wf["4"] = { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: p.ckpt }, _meta: { title: "Load High-Noise Checkpoint" } };
    wf["14"] = { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: p.ckptLow }, _meta: { title: "Load Low-Noise Checkpoint" } };
    highSrc = ["4", 0]; lowSrc = ["14", 0]; clipLink = ["4", 1]; vaeLink = ["4", 2];
  } else {
    if (!p.unet) throw new Error("Pick a High-Noise ACE-Step 1.5 model (UNET) in Settings -> Simple.");
    if (!p.unetLow) throw new Error("Pick a Low-Noise ACE-Step 1.5 model (UNET) in Settings -> Simple.");
    if (!p.clip || !p.vae) throw new Error("Pick the text encoders and VAE for the 2-stage ACE-Step 1.5 models in Settings -> Simple.");
    wf["4"] = { class_type: "UNETLoader", inputs: { unet_name: p.unet, weight_dtype: "default" }, _meta: { title: "Load High-Noise Model" } };
    wf["14"] = { class_type: "UNETLoader", inputs: { unet_name: p.unetLow, weight_dtype: "default" }, _meta: { title: "Load Low-Noise Model" } };
    const dual = eng ? eng.hasDualClip !== false : true;
    if (dual) wf["10"] = { class_type: "DualCLIPLoader", inputs: { clip_name1: p.clip, clip_name2: p.clip2 || p.clip, type: "ace" }, _meta: { title: "Load ACE-Step 1.5 Text Encoders" } };
    else wf["10"] = { class_type: "CLIPLoader", inputs: { clip_name: p.clip, type: "ace" }, _meta: { title: "Load CLIP" } };
    wf["11"] = { class_type: "VAELoader", inputs: { vae_name: p.vae }, _meta: { title: "Load VAE" } };
    highSrc = ["4", 0]; lowSrc = ["14", 0]; clipLink = ["10", 0]; vaeLink = ["11", 0];
  }
  // LoRAs on both branches: the High-Noise branch patches the shared CLIP like the single-stage graph, the Low-Noise
  // branch is model-only so the text encoders are patched once. Per-stage LoRAs ("high"/"low") only go on that pass.
  const active = (Array.isArray(p.loras) ? p.loras : []).filter((l) => l && l.name && l.on !== false);
  const hasLoader = mobj ? mobj.hasLoraLoader !== false : true;
  const hasModelOnly = mobj ? !!mobj.hasLoraModelOnly : false;
  const highModelOnly = !clipLink || (!hasLoader && hasModelOnly);
  const lowModelOnly = hasModelOnly || !hasLoader;
  const forStage = (st) => active.filter((l) => !l.stage || l.stage === "both" || l.stage === st);
  const chain = (start, list, tag) => {
    let model = start, nid = tag === "high" ? 20 : 40;
    const tl = tag === "high" ? "High" : "Low";
    for (const l of list) {
      const id = String(nid++), sm = Number(l.strength ?? l.strength_model ?? 1);
      if (tag === "high" && !highModelOnly) {
        const cs = Number(l.clipStrength ?? l.strength_clip ?? sm);
        wf[id] = { class_type: "LoraLoader", inputs: { lora_name: l.name, strength_model: sm, strength_clip: cs, model, clip: clipLink }, _meta: { title: "LoRA (High) " + l.name } };
        clipLink = [id, 1];
      } else if (tag === "low" ? lowModelOnly : highModelOnly) {
        wf[id] = { class_type: "LoraLoaderModelOnly", inputs: { lora_name: l.name, strength_model: sm, model }, _meta: { title: "LoRA (" + tl + ") " + l.name } };
      } else {
        wf[id] = { class_type: "LoraLoader", inputs: { lora_name: l.name, strength_model: sm, strength_clip: 0, model, clip: clipLink }, _meta: { title: "LoRA (Low) " + l.name } };
      }
      model = [id, 0];
    }
    return model;
  };
  let highModel = chain(highSrc, forStage("high"), "high");
  let lowModel = chain(lowSrc, forStage("low"), "low");
  if (!eng || eng.hasAuraFlow !== false || mobj?.hasAuraFlow) {
    const shift = Math.max(0.01, Math.min(100, Number(p.shift) || 3));
    wf["13"] = { class_type: "ModelSamplingAuraFlow", inputs: { model: highModel, shift }, _meta: { title: "Model Sampling (AuraFlow, High-Noise)" } };
    wf["18"] = { class_type: "ModelSamplingAuraFlow", inputs: { model: lowModel, shift }, _meta: { title: "Model Sampling (AuraFlow, Low-Noise)" } };
    highModel = ["13", 0]; lowModel = ["18", 0];
  }
  const f = ace15Fields(p, DEFAULT_MUSIC_PARAMS, mobj);
  const schema = mobj?.ace15?.inputs;
  const has = (k) => !schema || schema.includes(k);
  const enc = (tags, lyrics, codes, title) => {
    const all = {
      clip: clipLink, tags, lyrics, seed: Math.min(seed, 2 ** 50), bpm: f.bpm, duration: seconds,
      timesignature: f.timesignature, language: f.language, keyscale: f.keyscale,
      generate_audio_codes: codes, cfg_scale: f.cfgScale, temperature: f.temperature,
      top_p: f.topP, top_k: f.topK, min_p: f.minP,
    };
    const inputs = {};
    for (const k of ACE15_ENC_INPUTS) if (k in all && (k === "clip" || k === "tags" || k === "lyrics" || has(k))) inputs[k] = all[k];
    return { class_type: "TextEncodeAceStepAudio1.5", inputs, _meta: { title } };
  };
  wf["6"] = enc(p.positive || "", p.lyrics || "", f.generateAudioCodes, "ACE-Step 1.5 Prompt & Lyrics");
  if (p.negative && String(p.negative).trim()) {
    wf["7"] = enc(String(p.negative), "", false, "Negative Prompt");
  } else if (!eng || eng.hasCondZeroOut) {
    wf["7"] = { class_type: "ConditioningZeroOut", inputs: { conditioning: ["6", 0] }, _meta: { title: "Zero Out Negative" } };
  } else {
    wf["7"] = enc("", "", false, "Negative Prompt");
  }
  wf["5"] = { class_type: "EmptyAceStep1.5LatentAudio", inputs: { seconds, batch_size: 1 }, _meta: { title: "Empty ACE-Step 1.5 Latent Audio" } };
  const split = musicDualSplitStep(steps, p.splitStep);
  const cfgLow = Number(p.cfgLow) > 0 ? Math.max(0.1, Math.min(30, Number(p.cfgLow))) : cfg;
  const samp = p.sampler || "euler", sched = p.scheduler || "simple";
  wf["3"] = { class_type: "KSamplerAdvanced", inputs: { model: highModel, add_noise: "enable", noise_seed: seed, steps, cfg, sampler_name: samp, scheduler: sched, positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0], start_at_step: 0, end_at_step: split, return_with_leftover_noise: "enable" }, _meta: { title: "High-Noise pass" } };
  wf["17"] = { class_type: "KSamplerAdvanced", inputs: { model: lowModel, add_noise: "disable", noise_seed: seed, steps, cfg: cfgLow, sampler_name: samp, scheduler: sched, positive: ["6", 0], negative: ["7", 0], latent_image: ["3", 0], start_at_step: split, end_at_step: 10000, return_with_leftover_noise: "disable" }, _meta: { title: "Low-Noise pass" } };
  wf["8"] = { class_type: "VAEDecodeAudio", inputs: { samples: ["17", 0], vae: vaeLink }, _meta: { title: "VAE Decode Audio" } };
  attachAudioSave(wf, ["8", 0], p, saveNode);
  return { workflow: wf, seed, engine: "acestep15", saveNode, loader: useCkpt ? "ckpt" : "split", dualStage: true, splitStep: split };
}

export function defaultMusicWorkflow(p, mobj = null, opts = {}) {
  p = { ...DEFAULT_MUSIC_PARAMS, ...p };
  // 2.0.4: with object info available, ACE-Step 1.5 runs only use ACE-Step 1.5 files unless the user explicitly chose "Other files".
  if (mobj && (p.engine === "acestep15" || ((!p.engine || p.engine === "auto") && mobj.bestEngine === "acestep15"))) {
    p = fixAce15Models({ ...p, engine: "acestep15" }, mobj, p, false);
  }
  const seed = p.seedMode === "fixed" && Number(p.seed) >= 0 ? Math.floor(Number(p.seed)) : randomSeed();
  const steps = Math.max(1, Math.min(200, Math.round(Number(p.steps) || 50)));
  const cfg = Math.max(0, Math.min(30, Number(p.cfg) || 5));
  const seconds = Math.max(1, Math.min(600, Number(p.seconds) || 30));
  const lyricsStrength = Math.max(0, Math.min(2, Number(p.lyricsStrength ?? 0.99)));
  const engines = mobj?.engines || [];
  const eng = engines.find((e) => e.id === p.engine) || engines[0] || null;
  const saveNodes = mobj?.saveNodes || [];
  const saveNode = (p.saveNode && p.saveNode !== "auto" && saveNodes.includes(p.saveNode)) ? p.saveNode : bestAudioSaveNode(saveNodes, !!(opts?.ultra || p.ultra));
  if (!eng && mobj && !mobj.ready) throw new Error("No supported ComfyUI music nodes/models detected. Import a ComfyUI song workflow JSON in Settings → Advanced.");
  const kind = eng?.id || (p.engine && p.engine !== "auto" ? p.engine : "acestep");
  const wf = {};
  const useCkpt = kind === "acestep15" ? ace15LoaderFor(p, mobj) === "ckpt" : eng ? eng.useCkpt : !!p.ckpt;
  // 2.0.2: ACE-Step 1.5 High-Noise + Low-Noise (2-stage KSamplerAdvanced).
  if (kind === "acestep15" && (p.dualStage === true || p.dualStage === "true")) {
    return dualStageMusicWorkflow(wf, p, mobj, eng, { seed, steps, cfg, seconds, saveNode, useCkpt });
  }
  let modelLink, clipLink, vaeLink;
  if (useCkpt) {
    if (!p.ckpt) throw new Error("Pick a checkpoint first (in Settings).");
    wf["4"] = { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: p.ckpt }, _meta: { title: "Load Checkpoint" } };
    modelLink = ["4", 0]; clipLink = ["4", 1]; vaeLink = ["4", 2];
  } else {
    if (!p.unet || !p.clip || !p.vae) throw new Error("Pick UNET, CLIP and VAE models first (in Settings).");
    wf["4"] = { class_type: "UNETLoader", inputs: { unet_name: p.unet, weight_dtype: "default" }, _meta: { title: "Load Diffusion Model" } };
    const dual = kind === "acestep15" && (eng ? eng.hasDualClip !== false : true);
    if (dual) {
      if (!p.unet || !p.clip || !p.vae) throw new Error("Pick the diffusion model, text encoders and VAE first (in Settings).");
      // ACE-Step 1.5 split files: DualCLIPLoader(qwen_0.6b_ace15 + qwen_1.7b/4b_ace15, type "ace").
      wf["10"] = { class_type: "DualCLIPLoader", inputs: { clip_name1: p.clip, clip_name2: p.clip2 || p.clip, type: "ace" }, _meta: { title: "Load ACE-Step 1.5 Text Encoders" } };
    } else {
      if (!p.unet || !p.clip || !p.vae) throw new Error("Pick UNET, CLIP and VAE models first (in Settings).");
      wf["10"] = { class_type: "CLIPLoader", inputs: { clip_name: p.clip, type: kind === "acestep" || kind === "acestep15" ? "ace" : "stable_audio" }, _meta: { title: "Load CLIP" } };
    }
    wf["11"] = { class_type: "VAELoader", inputs: { vae_name: p.vae }, _meta: { title: "Load VAE" } };
    modelLink = ["4", 0]; clipLink = ["10", 0]; vaeLink = ["11", 0];
  }

  ({ model: modelLink, clip: clipLink } = chainSimpleLoras(wf, modelLink, clipLink, p.loras, mobj));

  if (kind === "acestep15") {
    // 2.0.1: ACE-Step 1.5 — ModelSamplingAuraFlow(shift 3) → TextEncodeAceStepAudio1.5 → KSampler.
    if (!eng || eng.hasAuraFlow !== false || mobj?.hasAuraFlow) {
      const shift = Math.max(0.01, Math.min(100, Number(p.shift) || 3));
      wf["13"] = { class_type: "ModelSamplingAuraFlow", inputs: { model: modelLink, shift }, _meta: { title: "Model Sampling (AuraFlow)" } };
      modelLink = ["13", 0];
    }
    const f = ace15Fields(p, DEFAULT_MUSIC_PARAMS, mobj);
    const schema = mobj?.ace15?.inputs;
    const has = (k) => !schema || schema.includes(k);
    const enc = (tags, lyrics, codes, title) => {
      const all = {
        clip: clipLink, tags, lyrics, seed: Math.min(seed, 2 ** 50), bpm: f.bpm, duration: seconds,
        timesignature: f.timesignature, language: f.language, keyscale: f.keyscale,
        generate_audio_codes: codes, cfg_scale: f.cfgScale, temperature: f.temperature,
        top_p: f.topP, top_k: f.topK, min_p: f.minP,
      };
      const inputs = {};
      for (const k of ACE15_ENC_INPUTS) if (k in all && (k === "clip" || k === "tags" || k === "lyrics" || has(k))) inputs[k] = all[k];
      // Any extra required inputs a future ComfyUI adds: fill from the schema default so validation passes.
      return { class_type: "TextEncodeAceStepAudio1.5", inputs, _meta: { title } };
    };
    wf["6"] = enc(p.positive || "", p.lyrics || "", f.generateAudioCodes, "ACE-Step 1.5 Prompt & Lyrics");
    if (p.negative && String(p.negative).trim()) {
      wf["7"] = enc(String(p.negative), "", false, "Negative Prompt");
    } else if (!eng || eng.hasCondZeroOut) {
      wf["7"] = { class_type: "ConditioningZeroOut", inputs: { conditioning: ["6", 0] }, _meta: { title: "Zero Out Negative" } };
    } else {
      wf["7"] = enc("", "", false, "Negative Prompt");
    }
    wf["5"] = { class_type: "EmptyAceStep1.5LatentAudio", inputs: { seconds, batch_size: 1 }, _meta: { title: "Empty ACE-Step 1.5 Latent Audio" } };
    wf["3"] = { class_type: "KSampler", inputs: { seed, steps, cfg, sampler_name: p.sampler, scheduler: p.scheduler, denoise: 1, model: modelLink, positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] }, _meta: { title: "KSampler" } };
    wf["8"] = { class_type: "VAEDecodeAudio", inputs: { samples: ["3", 0], vae: vaeLink }, _meta: { title: "VAE Decode Audio" } };
    attachAudioSave(wf, ["8", 0], p, saveNode);
    return { workflow: wf, seed, engine: "acestep15", saveNode, loader: useCkpt ? "ckpt" : "split" };
  }

  if (kind === "stableaudio") {
    wf["6"] = { class_type: "CLIPTextEncode", inputs: { text: p.positive || "", clip: clipLink }, _meta: { title: "Style / Prompt" } };
    wf["7"] = { class_type: "CLIPTextEncode", inputs: { text: p.negative || "", clip: clipLink }, _meta: { title: "Negative Prompt" } };
    let posLink = ["6", 0], negLink = ["7", 0];
    if (eng?.hasCondStable) {
      wf["12"] = { class_type: "ConditioningStableAudio", inputs: { positive: ["6", 0], negative: ["7", 0], seconds_start: 0, seconds_total: seconds }, _meta: { title: "Stable Audio Conditioning" } };
      posLink = ["12", 0]; negLink = ["12", 1];
    }
    wf["5"] = { class_type: "EmptyLatentAudio", inputs: { seconds, batch_size: 1 }, _meta: { title: "Empty Latent Audio" } };
    wf["3"] = { class_type: "KSampler", inputs: { seed, steps, cfg, sampler_name: p.sampler, scheduler: p.scheduler, denoise: 1, model: modelLink, positive: posLink, negative: negLink, latent_image: ["5", 0] }, _meta: { title: "KSampler" } };
    wf["8"] = { class_type: "VAEDecodeAudio", inputs: { samples: ["3", 0], vae: vaeLink }, _meta: { title: "VAE Decode Audio" } };
    attachAudioSave(wf, ["8", 0], p, saveNode);
    return { workflow: wf, seed, engine: "stableaudio", saveNode };
  }

  // Default: ACE-Step
  wf["6"] = { class_type: "TextEncodeAceStepAudio", inputs: { clip: clipLink, tags: p.positive || "", lyrics: p.lyrics || "", lyrics_strength: lyricsStrength }, _meta: { title: "ACE-Step Prompt & Lyrics" } };
  if (p.negative && String(p.negative).trim()) {
    wf["7"] = { class_type: "TextEncodeAceStepAudio", inputs: { clip: clipLink, tags: p.negative, lyrics: "", lyrics_strength: 0 }, _meta: { title: "Negative Prompt" } };
  } else if (!eng || eng.hasCondZeroOut) {
    wf["7"] = { class_type: "ConditioningZeroOut", inputs: { conditioning: ["6", 0] }, _meta: { title: "Zero Out Negative" } };
  } else {
    wf["7"] = { class_type: "TextEncodeAceStepAudio", inputs: { clip: clipLink, tags: "", lyrics: "", lyrics_strength: 0 }, _meta: { title: "Negative Prompt" } };
  }
  wf["5"] = { class_type: "EmptyAceStepLatentAudio", inputs: { seconds, batch_size: 1 }, _meta: { title: "Empty ACE-Step Latent Audio" } };
  wf["3"] = { class_type: "KSampler", inputs: { seed, steps, cfg, sampler_name: p.sampler, scheduler: p.scheduler, denoise: 1, model: modelLink, positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] }, _meta: { title: "KSampler" } };
  wf["8"] = { class_type: "VAEDecodeAudio", inputs: { samples: ["3", 0], vae: vaeLink }, _meta: { title: "VAE Decode Audio" } };
  attachAudioSave(wf, ["8", 0], p, saveNode);
  return { workflow: wf, seed, engine: "acestep", saveNode };
}

export const VIDEO_SIZE_PRESETS = [
  { label: "Square 480", w: 480, h: 480 }, { label: "Square 512", w: 512, h: 512 },
  { label: "Wide 832×480 (Wan)", w: 832, h: 480 }, { label: "Tall 480×832 (Wan)", w: 480, h: 832 },
  { label: "Landscape 768×512 (LTX)", w: 768, h: 512 }, { label: "Portrait 512×768 (LTX)", w: 512, h: 768 },
  { label: "Wide 1024×576 (SVD)", w: 1024, h: 576 }, { label: "HD 1280×720", w: 1280, h: 720 },
];
export const DEFAULT_VIDEO_PARAMS = Object.freeze({
  positive: "", negative: "blurry, low quality, watermark, text, static, distorted",
  engine: "auto", ckpt: "", unet: "", clip: "", vae: "", adeModel: "",
  sampler: "euler", scheduler: "normal", steps: 20, cfg: 6, seed: -1, seedMode: "random",
  width: 832, height: 480, frames: 33, fps: 16, loras: [], init: null, prefix: "LMStudioWeb_vid",
  // 1.9.4: High-Noise + Low-Noise (2-stage, e.g. Wan 2.2 MoE). 'unet' is the High-Noise model when dualStage is on.
  dualStage: false, unetLow: "", splitStep: 0, cfgLow: 0, shift: 0,
});

// 1.9.4: which noise stage a model / LoRA file name points at ("high", "low" or "").
const HIGH_RE = /high[_ .-]?noise|\bhigh\b/i, LOW_RE = /low[_ .-]?noise|\blow\b/i;
const baseName = (n) => String(n || "").replace(/\\/g, "/").split("/").pop();
export function inferNoiseStage(name) {
  const b = baseName(name);
  const h = HIGH_RE.test(b), l = LOW_RE.test(b);
  return h && !l ? "high" : l && !h ? "low" : "";
}
export function inferLoraStage(name) { return inferNoiseStage(name) || "both"; }
// Picks a matching High-Noise / Low-Noise pair from the installed UNETs (preferring names that agree apart from high/low).
export function inferDualStageModels(unets = [], cur = "") {
  const list = (Array.isArray(unets) ? unets : []).filter((u) => typeof u === "string");
  const highs = list.filter((u) => inferNoiseStage(u) === "high"), lows = list.filter((u) => inferNoiseStage(u) === "low");
  const norm = (u) => baseName(u).toLowerCase().replace(/high|low/g, "");
  let high = "", low = "";
  if (cur && inferNoiseStage(cur) === "high") high = cur;
  if (cur && inferNoiseStage(cur) === "low") low = cur;
  if (!high) high = (low && highs.find((h) => norm(h) === norm(low))) || highs[0] || "";
  if (!low) low = (high && lows.find((l) => norm(l) === norm(high))) || lows[0] || "";
  return { high, low };
}
// Split step for the 2-stage pass: 0 = auto (half of steps), else clamped to 1 .. steps - 1.
export function dualSplitStep(steps, splitStep) {
  const n = Math.max(1, Math.round(Number(steps) || 20));
  if (n <= 1) return 1;
  const want = Number(splitStep) > 0 ? Math.round(Number(splitStep)) : Math.floor(n / 2);
  return Math.max(1, Math.min(n - 1, want));
}

export function parseVideoObjectInfo(info = {}) {
  const req = (n) => info[n]?.input?.required || {};
  const opt = (n) => info[n]?.input?.optional || {};
  const ks = req("KSampler");
  const checkpoints = list(req("CheckpointLoaderSimple").ckpt_name);
  const unets = list(req("UNETLoader").unet_name);
  const clipsSingle = list(req("CLIPLoader").clip_name);
  const dualReq = { ...req("DualCLIPLoader"), ...(info.DualCLIPLoader?.input?.optional || {}) };
  const dualClips1 = info.DualCLIPLoader ? list(dualReq.clip_name1) : [];
  const dualClips2 = info.DualCLIPLoader ? list(dualReq.clip_name2) : [];
  // 2.0.1: text encoders listed by CLIPLoader and/or DualCLIPLoader (ACE-Step 1.5 split files use DualCLIPLoader).
  const clips = uniq([...clipsSingle, ...dualClips1, ...dualClips2]);
  const vaes = list(req("VAELoader").vae_name);
  const svdCkpts = list(req("ImageOnlyCheckpointLoader").ckpt_name);
  const adeModels = list(req("ADE_LoadAnimateDiffModel").model_name || req("ADE_AnimateDiffLoaderWithContext").model_name);
  const saveNodes = [];
  if (info.VHS_VideoCombine) saveNodes.push("VHS_VideoCombine");
  if (info.SaveVideo && info.CreateVideo) saveNodes.push("SaveVideo");
  if (info.SaveWEBM) saveNodes.push("SaveWEBM");
  if (info.SaveAnimatedWEBP) saveNodes.push("SaveAnimatedWEBP");
  if (info.SaveAnimatedPNG) saveNodes.push("SaveAnimatedPNG");
  const engines = [];
  const hasWanLatent = !!(info.EmptyHunyuanLatentVideo || info.EmptyWanLatentVideo);
  if (info.UNETLoader && info.CLIPLoader && info.VAELoader && hasWanLatent && unets.length && clips.length && vaes.length) {
    engines.push({ id: "wan", label: info.EmptyWanLatentVideo ? "Wan / HunyuanVideo (UNET)" : "HunyuanVideo / Wan (UNET)", latentNode: info.EmptyWanLatentVideo ? "EmptyWanLatentVideo" : "EmptyHunyuanLatentVideo", i2vNode: info.WanImageToVideo ? "WanImageToVideo" : null });
  }
  if (info.EmptyLTXVLatentVideo && info.LTXVConditioning && ((info.CheckpointLoaderSimple && checkpoints.length) || (info.UNETLoader && info.CLIPLoader && info.VAELoader && unets.length && clips.length && vaes.length))) {
    engines.push({ id: "ltx", label: "LTX-Video", useCkpt: !!(info.CheckpointLoaderSimple && checkpoints.length), i2vNode: info.LTXVImgToVideo ? "LTXVImgToVideo" : null });
  }
  if (info.ImageOnlyCheckpointLoader && info.SVD_img2vid_Conditioning && info.LoadImage && svdCkpts.length) {
    engines.push({ id: "svd", label: "Stable Video Diffusion (I2V)", requiresInit: true });
  }
  if ((info.ADE_LoadAnimateDiffModel || info.ADE_AnimateDiffLoaderWithContext) && info.CheckpointLoaderSimple && checkpoints.length && adeModels.length) {
    engines.push({ id: "animatediff", label: "AnimateDiff", loaderNode: info.ADE_AnimateDiffLoaderWithContext ? "ADE_AnimateDiffLoaderWithContext" : "ADE_LoadAnimateDiffModel" });
  }
  const missing = [];
  if (!saveNodes.length) missing.push("a video save node (SaveVideo + CreateVideo, SaveWEBM, SaveAnimatedWEBP, or VHS_VideoCombine)");
  if (!engines.length) missing.push("a supported video model setup (Wan/HunyuanVideo UNET+CLIP+VAE, LTX-Video, SVD, or AnimateDiff)");
  const bestEngine = engines[0]?.id || "";
  const bestSave = saveNodes[0] || "";
  const loras = list(req("LoraLoader").lora_name || req("LoraLoaderModelOnly").lora_name);
  const hasI2V = engines.some((e) => e.i2vNode || e.requiresInit);
  return {
    ready: !!(bestEngine && bestSave),
    engines, saveNodes, bestEngine, bestSave, missing, hasI2V,
    checkpoints, svdCkpts, unets, clips, vaes, adeModels, loras,
    hasLora: !!(info.LoraLoader || info.LoraLoaderModelOnly),
    hasLoraLoader: !!info.LoraLoader,
    hasLoraModelOnly: !!info.LoraLoaderModelOnly,
    hasKSamplerAdvanced: !!info.KSamplerAdvanced,
    hasModelSamplingSD3: !!info.ModelSamplingSD3,
    canDualStage: !!(info.KSamplerAdvanced && info.UNETLoader && unets.length && engines.some((e) => e.id === "wan" || e.id === "ltx")),
    samplers: list(ks.sampler_name), schedulers: list(ks.scheduler),
    nodeCount: Object.keys(info).length,
    saveSpecs: { vhs: !!opt("VHS_VideoCombine") },
  };
}

export function sanitizeVideoParams(src = {}, vobj = null, fb = DEFAULT_VIDEO_PARAMS) {
  const s = src && typeof src === "object" ? src : {}, f = { ...DEFAULT_VIDEO_PARAMS, ...(fb || {}) }, notes = [];
  const out = {};
  out.negative = typeof s.negative === "string" ? s.negative : f.negative;
  const engIds = vobj?.engines?.map((e) => e.id) || [];
  out.engine = s.engine && s.engine !== "auto" && (!engIds.length || engIds.includes(s.engine)) ? s.engine : (vobj?.bestEngine || f.engine || "auto");
  out.ckpt = pick(s.ckpt || "", out.engine === "svd" ? vobj?.svdCkpts : vobj?.checkpoints, f.ckpt, "Checkpoint", notes);
  out.unet = pick(s.unet || "", vobj?.unets, f.unet, "Diffusion model", notes);
  out.clip = pick(s.clip || "", vobj?.clips, f.clip, "CLIP", notes);
  out.vae = pick(s.vae || "", vobj?.vaes, f.vae, "VAE", notes);
  out.adeModel = pick(s.adeModel || "", vobj?.adeModels, f.adeModel, "AnimateDiff model", notes);
  out.sampler = pick(s.sampler || "", vobj?.samplers, f.sampler, "Sampler", notes) || f.sampler;
  out.scheduler = pick(s.scheduler || "", vobj?.schedulers, f.scheduler, "Scheduler", notes) || f.scheduler;
  out.steps = numIn(s.steps, numIn(f.steps, 20, 1, 200, true), 1, 200, true);
  out.cfg = numIn(s.cfg, numIn(f.cfg, 6, 0, 50), 0, 50);
  out.width = numIn(s.width, numIn(f.width, 832, 64, 4096, true), 64, 4096, true);
  out.height = numIn(s.height, numIn(f.height, 480, 64, 4096, true), 64, 4096, true);
  out.frames = numIn(s.frames, numIn(f.frames, 33, 1, 1024, true), 1, 1024, true);
  out.fps = numIn(s.fps, numIn(f.fps, 16, 1, 120), 1, 120);
  const sd = typeof s.seed === "string" ? (s.seed.trim() === "" ? NaN : Number(s.seed)) : s.seed;
  const okSeed = typeof sd === "number" && Number.isFinite(sd) && sd >= 0;
  out.seed = okSeed ? Math.floor(sd) : -1;
  out.seedMode = s.seedMode === "fixed" && okSeed ? "fixed" : s.seedMode === "random" || !okSeed ? "random" : "fixed";
  out.loras = sanitizeLoras(s.loras, vobj?.loras, notes);
  out.dualStage = s.dualStage === true || s.dualStage === "true";
  out.splitStep = numIn(s.splitStep, numIn(f.splitStep, 0, 0, 199, true), 0, 199, true);
  out.cfgLow = numIn(s.cfgLow, numIn(f.cfgLow, 0, 0, 30), 0, 30);
  out.shift = numIn(s.shift, numIn(f.shift, 0, 0, 20), 0, 20);
  const lowIn = typeof s.unetLow === "string" ? s.unetLow : "";
  out.unetLow = lowIn ? pick(lowIn, vobj?.unets, f.unetLow || "", "Low-Noise model", notes) : "";
  if (out.dualStage && !out.unetLow && Array.isArray(vobj?.unets) && vobj.unets.length) {
    const pair = inferDualStageModels(vobj.unets, out.unet);
    if (pair.low && pair.low !== out.unet) out.unetLow = pair.low;
  }
  return { params: out, notes };
}

function attachVideoSave(wf, imagesLink, p, saveNode) {
  const fps = Math.max(1, Number(p.fps) || 16);
  const prefix = p.prefix || "LMStudioWeb_vid";
  if (saveNode === "VHS_VideoCombine") {
    wf["90"] = { class_type: "VHS_VideoCombine", inputs: { images: imagesLink, frame_rate: fps, loop_count: 0, filename_prefix: prefix, format: "video/h264-mp4", pingpong: false, save_output: true }, _meta: { title: "Save Video (VHS)" } };
  } else if (saveNode === "SaveVideo") {
    wf["89"] = { class_type: "CreateVideo", inputs: { images: imagesLink, fps }, _meta: { title: "Create Video" } };
    wf["90"] = { class_type: "SaveVideo", inputs: { video: ["89", 0], filename_prefix: prefix, format: "mp4", codec: "auto" }, _meta: { title: "Save Video" } };
  } else if (saveNode === "SaveWEBM") {
    wf["90"] = { class_type: "SaveWEBM", inputs: { images: imagesLink, filename_prefix: prefix, codec: "vp9", fps, crf: 32 }, _meta: { title: "Save WEBM" } };
  } else if (saveNode === "SaveAnimatedWEBP") {
    wf["90"] = { class_type: "SaveAnimatedWEBP", inputs: { images: imagesLink, filename_prefix: prefix, fps, lossless: false, quality: 80, method: "default" }, _meta: { title: "Save Animated WEBP" } };
  } else {
    wf["90"] = { class_type: "SaveAnimatedPNG", inputs: { images: imagesLink, filename_prefix: prefix, fps, compress_level: 4 }, _meta: { title: "Save Animated PNG" } };
  }
}

// 1.9.4: High-Noise + Low-Noise two-pass video (Wan 2.2 MoE and similar): the High-Noise UNET runs steps 0 -> split,
// then the Low-Noise UNET continues split -> end with KSamplerAdvanced, keeping the leftover noise between passes.
function dualStageVideoWorkflow(wf, p, vobj, eng, d) {
  const { seed, width, height, frames, fps, steps, cfg, saveNode } = d;
  const kind = eng.id;
  const label = kind === "ltx" ? "LTX-Video" : "Wan";
  if (vobj && !vobj.hasKSamplerAdvanced) throw new Error("High-Noise + Low-Noise needs ComfyUI's KSamplerAdvanced node, which this ComfyUI doesn't have. Update ComfyUI or turn off 2-stage.");
  if (!p.unet) throw new Error("Pick a High-Noise " + label + " model (UNET) in Settings -> Simple.");
  if (!p.unetLow) throw new Error("Pick a Low-Noise " + label + " model (UNET) in Settings -> Simple.");
  if (!p.clip || !p.vae) throw new Error("Pick the CLIP and VAE for the 2-stage " + label + " models in Settings -> Simple.");
  wf["4"] = { class_type: "UNETLoader", inputs: { unet_name: p.unet, weight_dtype: "default" }, _meta: { title: "Load High-Noise Model" } };
  wf["16"] = { class_type: "UNETLoader", inputs: { unet_name: p.unetLow, weight_dtype: "default" }, _meta: { title: "Load Low-Noise Model" } };
  wf["10"] = { class_type: "CLIPLoader", inputs: { clip_name: p.clip, type: kind === "ltx" ? "ltxv" : "wan" }, _meta: { title: "Load CLIP" } };
  wf["11"] = { class_type: "VAELoader", inputs: { vae_name: p.vae }, _meta: { title: "Load VAE" } };
  // Per-stage LoRAs: "both" (or no stage) goes on both models, "high"/"low" only on that pass. Model-only loaders keep CLIP untouched.
  const active = (Array.isArray(p.loras) ? p.loras : []).filter((l) => l && l.name && l.on !== false);
  const modelOnly = vobj ? !!vobj.hasLoraModelOnly || vobj.hasLoraLoader === false : true;
  const chain = (start, list, tag) => {
    let model = start, nid = tag === "high" ? 20 : 40;
    for (const l of list) {
      const id = String(nid++), sm = Number(l.strength ?? l.strength_model ?? 1);
      const tl = tag === "high" ? "High" : "Low";
      if (modelOnly) wf[id] = { class_type: "LoraLoaderModelOnly", inputs: { model, lora_name: l.name, strength_model: sm }, _meta: { title: "LoRA (" + tl + ") " + l.name } };
      else wf[id] = { class_type: "LoraLoader", inputs: { model, clip: ["10", 0], lora_name: l.name, strength_model: sm, strength_clip: 0 }, _meta: { title: "LoRA (" + tl + ") " + l.name } };
      model = [id, 0];
    }
    return model;
  };
  const forStage = (st) => active.filter((l) => !l.stage || l.stage === "both" || l.stage === st);
  let highModel = chain(["4", 0], forStage("high"), "high");
  let lowModel = chain(["16", 0], forStage("low"), "low");
  const shift = Number(p.shift) || 0;
  if (shift > 0 && (!vobj || vobj.hasModelSamplingSD3 !== false)) {
    wf["18"] = { class_type: "ModelSamplingSD3", inputs: { model: highModel, shift }, _meta: { title: "Shift (High-Noise)" } };
    wf["19"] = { class_type: "ModelSamplingSD3", inputs: { model: lowModel, shift }, _meta: { title: "Shift (Low-Noise)" } };
    highModel = ["18", 0]; lowModel = ["19", 0];
  }
  const clip = ["10", 0];
  wf["6"] = { class_type: "CLIPTextEncode", inputs: { text: p.positive, clip }, _meta: { title: "Positive prompt" } };
  wf["7"] = { class_type: "CLIPTextEncode", inputs: { text: p.negative || "", clip }, _meta: { title: "Negative prompt" } };
  let posLink, negLink, latentLink;
  const initPath = p.init?.name ? (p.init.subfolder ? p.init.subfolder + "/" + p.init.name : p.init.name) : "";
  if (kind === "ltx") {
    wf["15"] = { class_type: "LTXVConditioning", inputs: { positive: ["6", 0], negative: ["7", 0], frame_rate: fps }, _meta: { title: "LTXV Conditioning" } };
    if (initPath && eng.i2vNode === "LTXVImgToVideo") {
      wf["12"] = { class_type: "LoadImage", inputs: { image: initPath }, _meta: { title: "Start Image" } };
      wf["5"] = { class_type: "LTXVImgToVideo", inputs: { positive: ["15", 0], negative: ["15", 1], vae: ["11", 0], image: ["12", 0], width, height, length: frames, batch_size: 1 }, _meta: { title: "LTXV Image to Video" } };
      posLink = ["5", 0]; negLink = ["5", 1]; latentLink = ["5", 2];
    } else {
      wf["5"] = { class_type: "EmptyLTXVLatentVideo", inputs: { width, height, length: frames, batch_size: 1 }, _meta: { title: "Empty LTXV Latent Video" } };
      posLink = ["15", 0]; negLink = ["15", 1]; latentLink = ["5", 0];
    }
  } else if (initPath && eng.i2vNode === "WanImageToVideo") {
    wf["12"] = { class_type: "LoadImage", inputs: { image: initPath }, _meta: { title: "Start Image" } };
    wf["5"] = { class_type: "WanImageToVideo", inputs: { positive: ["6", 0], negative: ["7", 0], vae: ["11", 0], start_image: ["12", 0], width, height, length: frames, batch_size: 1 }, _meta: { title: "Wan Image to Video" } };
    posLink = ["5", 0]; negLink = ["5", 1]; latentLink = ["5", 2];
  } else {
    wf["5"] = { class_type: eng.latentNode || "EmptyHunyuanLatentVideo", inputs: { width, height, length: frames, batch_size: 1 }, _meta: { title: "Empty Latent Video" } };
    posLink = ["6", 0]; negLink = ["7", 0]; latentLink = ["5", 0];
  }
  const split = dualSplitStep(steps, p.splitStep);
  const cfgLow = Number(p.cfgLow) > 0 ? Number(p.cfgLow) : cfg;
  wf["3"] = { class_type: "KSamplerAdvanced", inputs: { model: highModel, add_noise: "enable", noise_seed: seed, steps, cfg, sampler_name: p.sampler, scheduler: p.scheduler, positive: posLink, negative: negLink, latent_image: latentLink, start_at_step: 0, end_at_step: split, return_with_leftover_noise: "enable" }, _meta: { title: "High-Noise pass" } };
  wf["17"] = { class_type: "KSamplerAdvanced", inputs: { model: lowModel, add_noise: "disable", noise_seed: seed, steps, cfg: cfgLow, sampler_name: p.sampler, scheduler: p.scheduler, positive: posLink, negative: negLink, latent_image: ["3", 0], start_at_step: split, end_at_step: 10000, return_with_leftover_noise: "disable" }, _meta: { title: "Low-Noise pass" } };
  wf["8"] = { class_type: "VAEDecode", inputs: { samples: ["17", 0], vae: ["11", 0] }, _meta: { title: "VAE Decode" } };
  attachVideoSave(wf, ["8", 0], p, saveNode);
  return { workflow: wf, seed, engine: kind, saveNode, dualStage: true, splitStep: split };
}

export function defaultVideoWorkflow(p = {}, vobj = null) {
  p = { ...DEFAULT_VIDEO_PARAMS, ...p };
  const cap = vobj || {};
  const engId = p.engine && p.engine !== "auto" ? p.engine : (cap.bestEngine || "wan");
  const eng = (cap.engines || []).find((e) => e.id === engId) || { id: engId };
  const saveNode = cap.bestSave || "SaveVideo";
  const seed = Number(p.seed) >= 0 ? Math.floor(Number(p.seed)) : randomSeed();
  const width = Math.max(64, Math.round(Number(p.width) || 832));
  const height = Math.max(64, Math.round(Number(p.height) || 480));
  const frames = Math.max(1, Math.round(Number(p.frames) || 33));
  const fps = Math.max(1, Number(p.fps) || 16);
  const steps = Math.max(1, Math.round(Number(p.steps) || 20));
  const cfg = Number(p.cfg ?? 6);
  const wf = {};
  if (p.dualStage && (eng.id === "wan" || (eng.id === "ltx" && !(eng.useCkpt !== false && p.ckpt)))) {
    return dualStageVideoWorkflow(wf, p, vobj, eng, { seed, width, height, frames, fps, steps, cfg, saveNode });
  }
  if (eng.id === "svd") {
    const initPath = p.init?.name ? (p.init.subfolder ? `${p.init.subfolder}/${p.init.name}` : p.init.name) : "";
    wf["4"] = { class_type: "ImageOnlyCheckpointLoader", inputs: { ckpt_name: p.ckpt }, _meta: { title: "Load SVD Checkpoint" } };
    const { model } = chainSimpleLoras(wf, ["4", 0], null, p.loras, vobj);
    wf["12"] = { class_type: "LoadImage", inputs: initPath ? { image: initPath } : {}, _meta: { title: "Start Image" } };
    wf["5"] = { class_type: "SVD_img2vid_Conditioning", inputs: { clip_vision: ["4", 1], init_image: ["12", 0], vae: ["4", 2], width, height, video_frames: frames, motion_bucket_id: 127, fps: Math.round(fps), augmentation_level: 0 }, _meta: { title: "SVD Conditioning" } };
    wf["3"] = { class_type: "KSampler", inputs: { seed, steps, cfg, sampler_name: p.sampler, scheduler: p.scheduler, denoise: 1, model, positive: ["5", 0], negative: ["5", 1], latent_image: ["5", 2] }, _meta: { title: "KSampler" } };
    wf["8"] = { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] }, _meta: { title: "VAE Decode" } };
    attachVideoSave(wf, ["8", 0], p, saveNode);
    return { workflow: wf, seed, engine: "svd", saveNode };
  }
  if (eng.id === "ltx") {
    let model, clip, vae;
    if (eng.useCkpt !== false && p.ckpt) {
      wf["4"] = { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: p.ckpt }, _meta: { title: "Load LTX Checkpoint" } };
      model = ["4", 0]; clip = ["4", 1]; vae = ["4", 2];
    } else {
      wf["4"] = { class_type: "UNETLoader", inputs: { unet_name: p.unet, weight_dtype: "default" }, _meta: { title: "Load Diffusion Model" } };
      wf["10"] = { class_type: "CLIPLoader", inputs: { clip_name: p.clip, type: "ltxv" }, _meta: { title: "Load CLIP" } };
      wf["11"] = { class_type: "VAELoader", inputs: { vae_name: p.vae }, _meta: { title: "Load VAE" } };
      model = ["4", 0]; clip = ["10", 0]; vae = ["11", 0];
    }
    ({ model, clip } = chainSimpleLoras(wf, model, clip, p.loras, vobj));
    wf["6"] = { class_type: "CLIPTextEncode", inputs: { text: p.positive, clip }, _meta: { title: "Positive prompt" } };
    wf["7"] = { class_type: "CLIPTextEncode", inputs: { text: p.negative || "", clip }, _meta: { title: "Negative prompt" } };
    wf["15"] = { class_type: "LTXVConditioning", inputs: { positive: ["6", 0], negative: ["7", 0], frame_rate: fps }, _meta: { title: "LTXV Conditioning" } };
    if (p.init?.name && eng.i2vNode === "LTXVImgToVideo") {
      wf["12"] = { class_type: "LoadImage", inputs: { image: p.init.subfolder ? `${p.init.subfolder}/${p.init.name}` : p.init.name }, _meta: { title: "Start Image" } };
      wf["5"] = { class_type: "LTXVImgToVideo", inputs: { positive: ["15", 0], negative: ["15", 1], vae, image: ["12", 0], width, height, length: frames, batch_size: 1 }, _meta: { title: "LTXV Image to Video" } };
      wf["3"] = { class_type: "KSampler", inputs: { seed, steps, cfg, sampler_name: p.sampler, scheduler: p.scheduler, denoise: 1, model, positive: ["5", 0], negative: ["5", 1], latent_image: ["5", 2] }, _meta: { title: "KSampler" } };
    } else {
      wf["5"] = { class_type: "EmptyLTXVLatentVideo", inputs: { width, height, length: frames, batch_size: 1 }, _meta: { title: "Empty LTXV Latent Video" } };
      wf["3"] = { class_type: "KSampler", inputs: { seed, steps, cfg, sampler_name: p.sampler, scheduler: p.scheduler, denoise: 1, model, positive: ["15", 0], negative: ["15", 1], latent_image: ["5", 0] }, _meta: { title: "KSampler" } };
    }
    wf["8"] = { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae }, _meta: { title: "VAE Decode" } };
    attachVideoSave(wf, ["8", 0], p, saveNode);
    return { workflow: wf, seed, engine: "ltx", saveNode };
  }
  if (eng.id === "animatediff") {
    wf["4"] = { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: p.ckpt }, _meta: { title: "Load Checkpoint" } };
    const { model: adeModel, clip: adeClip } = chainSimpleLoras(wf, ["4", 0], ["4", 1], p.loras, vobj);
    wf["14"] = { class_type: eng.loaderNode || "ADE_AnimateDiffLoaderWithContext", inputs: { model: adeModel, model_name: p.adeModel, beta_schedule: "autoselect" }, _meta: { title: "AnimateDiff Loader" } };
    wf["6"] = { class_type: "CLIPTextEncode", inputs: { text: p.positive, clip: adeClip }, _meta: { title: "Positive prompt" } };
    wf["7"] = { class_type: "CLIPTextEncode", inputs: { text: p.negative || "", clip: adeClip }, _meta: { title: "Negative prompt" } };
    wf["5"] = { class_type: "EmptyLatentImage", inputs: { width, height, batch_size: frames }, _meta: { title: "Video Frames Latent" } };
    wf["3"] = { class_type: "KSampler", inputs: { seed, steps, cfg, sampler_name: p.sampler, scheduler: p.scheduler, denoise: 1, model: ["14", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] }, _meta: { title: "KSampler" } };
    wf["8"] = { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] }, _meta: { title: "VAE Decode" } };
    attachVideoSave(wf, ["8", 0], p, saveNode);
    return { workflow: wf, seed, engine: "animatediff", saveNode };
  }
  // Default: Wan / HunyuanVideo (UNET + CLIP + VAE)
  wf["4"] = { class_type: "UNETLoader", inputs: { unet_name: p.unet, weight_dtype: "default" }, _meta: { title: "Load Diffusion Model" } };
  wf["10"] = { class_type: "CLIPLoader", inputs: { clip_name: p.clip, type: "wan" }, _meta: { title: "Load CLIP" } };
  wf["11"] = { class_type: "VAELoader", inputs: { vae_name: p.vae }, _meta: { title: "Load VAE" } };
  const { model: wanModel, clip: wanClip } = chainSimpleLoras(wf, ["4", 0], ["10", 0], p.loras, vobj);
  wf["6"] = { class_type: "CLIPTextEncode", inputs: { text: p.positive, clip: wanClip }, _meta: { title: "Positive prompt" } };
  wf["7"] = { class_type: "CLIPTextEncode", inputs: { text: p.negative || "", clip: wanClip }, _meta: { title: "Negative prompt" } };
  if (p.init?.name && eng.i2vNode === "WanImageToVideo") {
    wf["12"] = { class_type: "LoadImage", inputs: { image: p.init.subfolder ? `${p.init.subfolder}/${p.init.name}` : p.init.name }, _meta: { title: "Start Image" } };
    wf["5"] = { class_type: "WanImageToVideo", inputs: { positive: ["6", 0], negative: ["7", 0], vae: ["11", 0], start_image: ["12", 0], width, height, length: frames, batch_size: 1 }, _meta: { title: "Wan Image to Video" } };
    wf["3"] = { class_type: "KSampler", inputs: { seed, steps, cfg, sampler_name: p.sampler, scheduler: p.scheduler, denoise: 1, model: wanModel, positive: ["5", 0], negative: ["5", 1], latent_image: ["5", 2] }, _meta: { title: "KSampler" } };
  } else {
    wf["5"] = { class_type: eng.latentNode || "EmptyHunyuanLatentVideo", inputs: { width, height, length: frames, batch_size: 1 }, _meta: { title: "Empty Latent Video" } };
    wf["3"] = { class_type: "KSampler", inputs: { seed, steps, cfg, sampler_name: p.sampler, scheduler: p.scheduler, denoise: 1, model: wanModel, positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] }, _meta: { title: "KSampler" } };
  }
  wf["8"] = { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["11", 0] }, _meta: { title: "VAE Decode" } };
  attachVideoSave(wf, ["8", 0], p, saveNode);
  return { workflow: wf, seed, engine: "wan", saveNode };
}


// ---------- imported workflows ----------
// ---------- restoring / checking saved settings (Reuse settings, and a last check before every send) ----------
const numIn = (v, d, lo, hi, int = false) => { const n = typeof v === "string" ? (v.trim() === "" ? NaN : Number(v)) : typeof v === "number" ? v : NaN; if (!Number.isFinite(n)) return d; const c = Math.min(hi, Math.max(lo, n)); return int ? Math.round(c) : c; };
const base = (s) => String(s || "").replace(/\\/g, "/").split("/").pop();
// A saved/restored value for a ComfyUI dropdown: kept when ComfyUI lists it (or when the list isn't known), else the
// fallback, else the first one in the list. 'notes' says in plain words what was swapped.
function pick(val, avail, fb, label, notes) {
  const v = typeof val === "string" ? val : "";
  if (!avail || !avail.length) return v || fb || "";
  if (v && avail.includes(v)) return v;
  const alt = fb && avail.includes(fb) ? fb : avail[0];
  if (v) notes.push(`${label} "${base(v)}" isn't installed in ComfyUI, using "${base(alt)}".`);
  return alt;
}
// Cleans simple-mode settings (numbers, seed, LoRAs, dropdown names) so the workflow built from them is one ComfyUI
// accepts. src: the settings to clean (e.g. a saved generation's params); fb: current settings used where a value is
// missing or unusable; obj: parseObjectInfo() result or null. Returns { params, notes } (notes = things worth telling the user).
export function sanitizeParams(src = {}, obj = null, fb = DEFAULT_PARAMS) {
  const s = src && typeof src === "object" ? src : {}, f = { ...DEFAULT_PARAMS, ...(fb || {}) }, notes = [];
  const out = {};
  out.negative = typeof s.negative === "string" ? s.negative : f.negative;
  out.ckpt = pick(s.ckpt || "", obj?.checkpoints, f.ckpt, "Checkpoint", notes);
  out.sampler = pick(s.sampler || "", obj?.samplers, f.sampler, "Sampler", notes) || f.sampler;
  out.scheduler = pick(s.scheduler || "", obj?.schedulers, f.scheduler, "Scheduler", notes) || f.scheduler;
  out.steps = numIn(s.steps, numIn(f.steps, 20, 1, 1000, true), 1, 1000, true);
  out.cfg = numIn(s.cfg, numIn(f.cfg, 7, 0, 100), 0, 100);
  out.width = numIn(s.width, numIn(f.width, 1024, 16, 16384, true), 16, 16384, true);
  out.height = numIn(s.height, numIn(f.height, 1024, 16, 16384, true), 16, 16384, true);
  out.batch = numIn(s.batch, 1, 1, 8, true);
  out.denoise = numIn(s.denoise, numIn(f.denoise, 0.75, 0.01, 1), 0.01, 1);
  // Seed: a whole number >= 0. Anything else (empty, NaN, negative, text) means "random".
  const sd = typeof s.seed === "string" ? (s.seed.trim() === "" ? NaN : Number(s.seed)) : s.seed;
  const okSeed = typeof sd === "number" && Number.isFinite(sd) && sd >= 0;
  out.seed = okSeed ? Math.floor(sd) : -1;
  out.seedMode = s.seedMode === "fixed" && okSeed ? "fixed" : s.seedMode === "random" || !okSeed ? "random" : "fixed";
  // LoRAs: objects or plain names; only ones this ComfyUI lists (when it can tell us).
  const rows = Array.isArray(s.loras) ? s.loras : [];
  const loras = [], gone = [];
  for (const r of rows) {
    const l = typeof r === "string" ? { name: r } : r && typeof r === "object" ? r : null;
    if (!l || typeof l.name !== "string" || !l.name) continue;
    if (obj && (!obj.hasLora || (obj.loras?.length && !obj.loras.includes(l.name)))) { gone.push(base(l.name)); continue; }
    const strength = numIn(l.strength, 1, -20, 20);
    const row = { ...l, name: l.name, strength };
    if (l.clipStrength != null) row.clipStrength = numIn(l.clipStrength, strength, -20, 20); else delete row.clipStrength;
    loras.push(row);
  }
  if (gone.length) notes.push(`LoRA${gone.length > 1 ? "s" : ""} ${gone.map((n) => '"' + n + '"').join(", ")} ${obj && !obj.hasLora ? "can't be used (this ComfyUI has no LoRA loader)" : gone.length > 1 ? "aren't installed" : "isn't installed"} and ${gone.length > 1 ? "were" : "was"} left out.`);
  out.loras = loras;
  // 2.0.5: split files (diffusion_models). Kept as saved; missing or uninstalled files are filled/paired for this ComfyUI.
  out.loader = s.loader === "split" || s.loader === "ckpt" ? s.loader : f.loader === "split" || f.loader === "ckpt" ? f.loader : "auto";
  for (const k of ["unet", "clip", "clip2", "clipType", "vae", "weightDtype"]) out[k] = typeof s[k] === "string" ? s[k] : typeof f[k] === "string" ? f[k] : IMAGE_SPLIT_DEFAULTS[k];
  if (typeof s.clip2 !== "string" && typeof f.clip2 !== "string") out.clip2 = null;
  if (s.clip2None === true || (s.clip2None == null && f.clip2None === true)) out.clip2None = true;
  if (!out.weightDtype) out.weightDtype = "default";
  if (obj && imageSplitAvailable(obj)) {
    const resolved = imageLoaderFor({ loader: out.loader }, obj);
    if (out.loader !== "auto" && out.loader !== resolved) {
      notes.push(resolved === "split" ? "ComfyUI has no checkpoints, so Split files (diffusion_models) is used." : "ComfyUI has no split files (diffusion_models), so the checkpoint is used.");
      out.loader = resolved;
    }
    if (resolved === "split") {
      const before = { unet: out.unet, clip: out.clip, vae: out.vae };
      fillImageSplit(out, obj);
      for (const [k, label] of [["unet", "Diffusion model"], ["clip", "Text encoder"], ["vae", "VAE"]]) {
        if (before[k] && before[k] !== out[k]) notes.push(`${label} "${base(before[k])}" isn't installed in ComfyUI, using "${base(out[k])}".`);
      }
    }
  }
  return { params: out, notes };
}

export function isApiWorkflow(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  if (obj.nodes && obj.links) return false; // UI-format save (needs "Export (API)")
  const vals = Object.values(obj);
  return vals.length > 0 && vals.every((n) => n && typeof n === "object" && typeof n.class_type === "string" && n.inputs && typeof n.inputs === "object");
}
const isLink = (v) => Array.isArray(v) && v.length === 2 && typeof v[0] === "string" && Number.isInteger(v[1]);
const SAMPLERS = /^(KSampler|KSamplerAdvanced|SamplerCustom|SamplerCustomAdvanced)$/;
// Bounds of a start_at_step / end_at_step input from object_info, else ComfyUI's own defaults (0…10000).
function stepBounds(info, classType, input) {
  const spec = info?.[classType]?.input;
  const d = spec?.required?.[input] ?? spec?.optional?.[input];
  const cfg = Array.isArray(d) && d[1] && typeof d[1] === "object" ? d[1] : {};
  return { min: Number.isFinite(cfg.min) ? Math.max(0, Math.round(cfg.min)) : 0, max: Number.isFinite(cfg.max) ? Math.round(cfg.max) : 10000 };
}
export const isStepKind = (k) => k === "startstep" || k === "endstep";
// Find the editable inputs. Prompts are labelled Positive/Negative by following the sampler's links.
export function detectFields(wf, info = null) {
  if (!isApiWorkflow(wf)) throw new Error("This isn't a ComfyUI API-format workflow. In ComfyUI use Workflow → Export (API) (enable Dev mode options in older versions) and import that file.");
  const fields = [];
  const role = {};
  const follow = (link, tag, depth = 0) => {
    if (!isLink(link) || depth > 6) return;
    const n = wf[link[0]]; if (!n) return;
    if (typeof n.inputs.text === "string" || typeof n.inputs.text_g === "string" || typeof n.inputs.prompt === "string" || typeof n.inputs.tags === "string") { role[link[0]] ||= tag; return; }
    for (const v of Object.values(n.inputs)) if (isLink(v)) follow(v, tag, depth + 1);
  };
  for (const [, n] of Object.entries(wf)) if (SAMPLERS.test(n.class_type) || n.class_type === "CFGGuider" || n.class_type === "BasicGuider") { follow(n.inputs.positive, "positive"); follow(n.inputs.negative, "negative"); follow(n.inputs.conditioning, "positive"); }
  const title = (id, n) => n._meta?.title || n.class_type;
  const order = (id) => (Number(id) || 0);
  for (const [id, n] of Object.entries(wf).sort((a, b) => order(a[0]) - order(b[0]))) {
    const inp = n.inputs, t = title(id, n);
    for (const k of ["text", "text_g", "text_l", "prompt", "tags"]) if (typeof inp[k] === "string") {
      const r = role[id] || (/neg/i.test(t) ? "negative" : "prompt");
      fields.push({ key: `${id}.${k}`, node: id, input: k, kind: "text", role: r, label: r === "positive" ? (k === "tags" ? "Style / Tags" : "Positive prompt") : r === "negative" ? "Negative prompt" : `${t} · ${k}`, value: inp[k] });
    }
    for (const k of ["lyrics", "lyric"]) if (typeof inp[k] === "string") {
      fields.push({ key: `${id}.${k}`, node: id, input: k, kind: "lyrics", label: `Lyrics (${t})`, value: inp[k] });
    }
    if (n.class_type === "TextEncodeAceStepAudio1.5" && typeof inp.bpm === "number") {
      fields.push({ key: `${id}.bpm`, node: id, input: "bpm", kind: "bpm", label: `BPM (${t})`, value: inp.bpm, min: 10, max: 300, step: 1 });
    }
    if (typeof inp.lyrics_strength === "number") {
      fields.push({ key: `${id}.lyrics_strength`, node: id, input: "lyrics_strength", kind: "lyrics_strength", label: `Lyrics strength (${t})`, value: inp.lyrics_strength, min: 0, max: 2, step: 0.01 });
    }
    for (const k of ["seconds", "duration", "audio_duration", "seconds_total", "length_seconds"]) if (typeof inp[k] === "number") {
      fields.push({ key: `${id}.${k}`, node: id, input: k, kind: "seconds", label: `Duration (s) (${t})`, value: inp[k], min: 1, max: 600, step: 1 });
    }
    for (const k of ["seed", "noise_seed"]) if (typeof inp[k] === "number") fields.push({ key: `${id}.${k}`, node: id, input: k, kind: "seed", label: `Seed (${t})`, value: inp[k] });
    // A seed/noise_seed wired from a separate integer/seed node (Int, PrimitiveInt, Seed (rgthree), CR Seed, easy seed, …):
    // one Seed control bound to that node's own value, shared by every sampler/detailer it feeds (1.7.30).
    for (const k of ["seed", "noise_seed"]) if (isLink(inp[k])) {
      const src = seedSource(wf, inp[k]);
      if (!src) continue;
      const key = `${src.node}.${src.input}`;
      let f = fields.find((x) => x.key === key && x.kind === "seed");
      if (!f) { const sn = wf[src.node]; f = { key, node: src.node, input: src.input, kind: "seed", shared: true, users: [], label: "", value: sn.inputs[src.input], ...(src.after ? { after: src.after } : {}) }; fields.push(f); }
      if (!f.users.includes(id)) f.users.push(id);
    }
    if (SAMPLERS.test(n.class_type) || n.class_type === "BasicScheduler") {
      if (typeof inp.steps === "number") fields.push({ key: `${id}.steps`, node: id, input: "steps", kind: "steps", label: `Steps (${t})`, value: inp.steps });
      if (typeof inp.cfg === "number") fields.push({ key: `${id}.cfg`, node: id, input: "cfg", kind: "cfg", label: `CFG (${t})`, value: inp.cfg });
      if (typeof inp.denoise === "number") fields.push({ key: `${id}.denoise`, node: id, input: "denoise", kind: "denoise", label: `Denoise (${t})`, value: inp.denoise });
      if (typeof inp.sampler_name === "string") fields.push({ key: `${id}.sampler_name`, node: id, input: "sampler_name", kind: "sampler", label: `Sampler (${t})`, value: inp.sampler_name });
      if (typeof inp.scheduler === "string") fields.push({ key: `${id}.scheduler`, node: id, input: "scheduler", kind: "scheduler", label: `Scheduler (${t})`, value: inp.scheduler });
    }
    // 1.7.39: Advanced samplers (KSamplerAdvanced…) have start_at_step / end_at_step. Literal whole numbers only; a wired input is left alone.
    {
      for (const [k, kind, name] of [["start_at_step", "startstep", "Start step"], ["end_at_step", "endstep", "End at step"]]) if (typeof inp[k] === "number" && Number.isFinite(inp[k])) {
        const b = stepBounds(info, n.class_type, k);
        fields.push({ key: `${id}.${k}`, node: id, input: k, kind, label: `${name} (${t})`, value: inp[k], min: b.min, max: b.max, step: 1 });
      }
    }
    if (n.class_type === "CFGGuider" && typeof inp.cfg === "number") fields.push({ key: `${id}.cfg`, node: id, input: "cfg", kind: "cfg", label: `CFG (${t})`, value: inp.cfg });
    if (typeof inp.image === "string" && isImageInputNode(n, info)) fields.push({ key: `${id}.image`, node: id, input: "image", kind: "image", label: `Image (${t})`, value: inp.image });
    if (isAudioInputNode(n, info)) fields.push({ key: `${id}.audio`, node: id, input: "audio", kind: "audio", label: `Audio (${t})`, value: typeof inp.audio === "string" ? inp.audio : "" });
    if (/EmptyLatentImage|EmptySD3LatentImage|EmptyHunyuanLatent|EmptyLTXVLatentVideo|EmptyWanLatentVideo|EmptyMochiLatentVideo|EmptyCogVideoLatent|EmptyCosmosLatentVideo|WanImageToVideo|WanFirstLastFrameToVideo|SVD_img2vid_Conditioning|LTXVImgToVideo|HunyuanImageToVideo/i.test(n.class_type)) {
      for (const k of ["width", "height", "batch_size"]) if (typeof inp[k] === "number") fields.push({ key: `${id}.${k}`, node: id, input: k, kind: k === "batch_size" ? "batch" : k, label: `${k === "batch_size" ? "Batch size" : k[0].toUpperCase() + k.slice(1)} (${t})`, value: inp[k] });
      for (const k of ["length", "video_frames", "frame_count", "num_frames"]) if (typeof inp[k] === "number") fields.push({ key: `${id}.${k}`, node: id, input: k, kind: "frames", label: `Frames (${t})`, value: inp[k] });
    } else {
      for (const k of ["video_frames", "frame_count", "num_frames"]) if (typeof inp[k] === "number") fields.push({ key: `${id}.${k}`, node: id, input: k, kind: "frames", label: `Frames (${t})`, value: inp[k] });
    }
    for (const k of ["fps", "frame_rate"]) if (typeof inp[k] === "number") fields.push({ key: `${id}.${k}`, node: id, input: k, kind: "fps", label: `FPS (${t})`, value: inp[k] });
    if (typeof inp.ckpt_name === "string") fields.push({ key: `${id}.ckpt_name`, node: id, input: "ckpt_name", kind: "ckpt", label: `Checkpoint (${t})`, value: inp.ckpt_name });
    if (typeof inp.lora_name === "string") fields.push({ key: `${id}.lora_name`, node: id, input: "lora_name", kind: "lora", label: `LoRA (${t})`, value: inp.lora_name });
  }
  // Same label on several nodes (e.g. two "KSampler (Advanced)"): add the node id so each control is clear.
  const stepLabels = {};
  for (const f of fields) if (f.kind === "startstep" || f.kind === "endstep") stepLabels[f.label] = (stepLabels[f.label] || 0) + 1;
  for (const f of fields) if ((f.kind === "startstep" || f.kind === "endstep") && stepLabels[f.label] > 1) f.label = f.label.replace(/\)$/, `, node ${f.node})`);
  addPrimitiveFields(wf, fields, info);
  for (const f of fields) if (f.shared) {
    const samplers = f.users.filter((u) => /sampler/i.test(wf[u]?.class_type || "")).length;
    const n = f.users.length;
    f.label = samplers > 1 ? `Seed (shared by ${samplers} samplers)` : n > 1 ? `Seed (shared by ${n} nodes)` : `Seed (${title(f.node, wf[f.node])})`;
  }
  return fields;
}
const INT_KEYS = ["value", "seed", "int", "number", "integer", "noise_seed"];
const INT_NODE = /(int|integer|seed)/i;
// Follow a linked seed back to the node that holds the number. Reroute nodes are passed through. Returns null for a
// source that isn't an editable integer/seed node (the workflow is then left exactly as imported).
export function seedSource(wf, link, depth = 0) {
  if (!isLink(link) || depth > 8) return null;
  const n = wf[link[0]]; if (!n) return null;
  const ct = String(n.class_type || ""), inp = n.inputs || {};
  const links = Object.values(inp).filter(isLink);
  if (/reroute/i.test(ct) || ct === "PrimitiveNode") return links.length === 1 ? seedSource(wf, links[0], depth + 1) : null;
  const key = INT_KEYS.find((k) => typeof inp[k] === "number" || (typeof inp[k] === "string" && inp[k].trim() !== "" && Number.isFinite(Number(inp[k]))));
  if (key == null) return null;
  if (!(INT_NODE.test(ct) || INT_NODE.test(n._meta?.title || ""))) return null;
  const after = [inp.control_after_generate, n.control_after_generate].find((x) => typeof x === "string");
  return { node: String(link[0]), input: key, ...(after ? { after } : {}) };
}

// ---------- image inputs of an Advanced workflow (1.7.32, img2img) ----------
// A node that loads a picture from ComfyUI's input folder: LoadImage, LoadImageMask, LoadImageOutput and custom loaders whose
// `image` input is an upload dropdown (object_info marks it image_upload). A node whose `image` is wired from another node
// isn't an input. Without object_info only nodes named like LoadImage count.
const IMAGE_LOADER = /^(LoadImage|LoadImageMask|LoadImageOutput)$/i;
export function isImageInputNode(n, info = null) {
  if (!n || typeof n.inputs !== "object" || n.inputs === null) return false;
  const img = n.inputs.image;
  if (isLink(img)) return false; // wired from another node: not a file input
  // 1.7.33: an Export (API) made with no image selected leaves LoadImage with empty inputs (no `image` key).
  // Known loaders count by class_type whatever their inputs hold.
  if (IMAGE_LOADER.test(String(n.class_type || "").trim())) return img === undefined || typeof img === "string";
  if (/LoadImage/i.test(String(n.class_type || ""))) return true;
  const spec = info?.[n.class_type]?.input;
  const d = spec && (spec.required?.image ?? spec.optional?.image);
  return !!(Array.isArray(d) && d[1] && typeof d[1] === "object" && d[1].image_upload);
}
export function imageInputs(wf, info = null) {
  if (!isApiWorkflow(wf)) return [];
  return Object.entries(wf).filter(([, n]) => isImageInputNode(n, info)).sort((a, b) => (Number(a[0]) || 0) - (Number(b[0]) || 0))
    .map(([id, n]) => ({ key: `${id}.image`, node: id, input: "image", label: n._meta?.title || n.class_type, class_type: n.class_type, value: typeof n.inputs.image === "string" ? n.inputs.image : "" }));
}
const AUDIO_LOADER = /^(LoadAudio|VHS_LoadAudio|VHS_LoadAudioUpload)$/i;
export function isAudioInputNode(n, info = null) {
  if (!n || typeof n.inputs !== "object" || n.inputs === null) return false;
  const aud = n.inputs.audio;
  if (isLink(aud)) return false;
  if (AUDIO_LOADER.test(String(n.class_type || "").trim())) return aud === undefined || typeof aud === "string";
  if (/LoadAudio/i.test(String(n.class_type || ""))) return aud === undefined || typeof aud === "string";
  const spec = info?.[n.class_type]?.input;
  const d = spec && (spec.required?.audio ?? spec.optional?.audio);
  return !!(Array.isArray(d) && d[1] && typeof d[1] === "object" && (d[1].audio_upload || d[1].image_upload));
}
export function audioInputs(wf, info = null) {
  if (!isApiWorkflow(wf)) return [];
  return Object.entries(wf).filter(([, n]) => isAudioInputNode(n, info)).sort((a, b) => (Number(a[0]) || 0) - (Number(b[0]) || 0))
    .map(([id, n]) => ({ key: `${id}.audio`, node: id, input: "audio", label: n._meta?.title || n.class_type, class_type: n.class_type, value: typeof n.inputs.audio === "string" ? n.inputs.audio : "" }));
}

// 1.7.42: an Advanced workflow with no prompt input at all (an upscaler, a resize, a face restore…): the message box isn't
// needed, so Generate can run it with the box empty.
export function workflowNeedsPrompt(wf, info = null) {
  let fields = []; try { fields = detectFields(wf, info); } catch { return true; }
  return fields.some((f) => f.kind === "text");
}
// Nodes that save a finished picture (SaveImage, SaveImageAdvanced, SaveImageKJ, Save Image With Metadata…). PreviewImage
// writes temp previews and isn't one of them.
export const isSaveImageNode = (n) => /^SaveImage/i.test(String(n?.class_type || "")) || (/^Save Image/i.test(String(n?._meta?.title || "")) && !/preview/i.test(String(n?.class_type || "")));
// Nodes that save a finished video or animation (SaveVideo, SaveWEBM, SaveAnimatedWEBP, SaveAnimatedPNG, VHS_VideoCombine…).
export const isSaveVideoNode = (n) => /^(SaveVideo|SaveWEBM|SaveAnimatedWEBP|SaveAnimatedPNG|VHS_VideoCombine)/i.test(String(n?.class_type || "")) || (/^Save\s*Video/i.test(String(n?._meta?.title || "")) && !/preview/i.test(String(n?.class_type || "")));
export const isSaveAudioNode = (n) => /^(SaveAudio|SaveAudioMP3|SaveAudioOpus|SaveAudioFLAC|SaveAudioWAV|VHS_AudioCombine)/i.test(String(n?.class_type || "")) || (/AudioSave/i.test(String(n?.class_type || "")) && !/preview/i.test(String(n?.class_type || ""))) || (/^Save\s*Audio/i.test(String(n?._meta?.title || "")) && !/preview/i.test(String(n?.class_type || "")));
export const isSaveOutputNode = (n) => isSaveImageNode(n) || isSaveVideoNode(n) || isSaveAudioNode(n);
// Append a per-run suffix to filename_prefix on all output save nodes so ComfyUI's cache doesn't skip repeat runs.
export function bustOutputPrefixes(wf, tag = Date.now().toString(36)) {
  for (const n of Object.values(wf || {})) {
    if (isSaveOutputNode(n) && typeof n?.inputs?.filename_prefix === "string") {
      n.inputs.filename_prefix = `${n.inputs.filename_prefix || "LMStudioWeb"}_${tag}`;
    }
  }
  return wf;
}

// Denoise inputs of an Advanced workflow that can be edited: a literal denoise on a sampler, or an Int/Float primitive feeding one.
export function denoiseFields(wf, info = null) {
  let fields = []; try { fields = detectFields(wf, info); } catch { return []; }
  return fields.filter((f) => f.kind === "denoise" || (f.prim && (/denoise/i.test(f.feeds || "") || /denoise/i.test(f.label || "")))).map((f) => ({ key: f.key, label: f.label, value: f.value, min: f.min ?? 0, max: f.max ?? 1, step: f.step ?? 0.01 }));
}

// Image inputs that would be sent with no file at all (empty LoadImage and nothing picked): ComfyUI would reject the prompt.
export function emptyImageInputs(wf, info = null) {
  return imageInputs(wf, info).filter((x) => !String(wf[x.node]?.inputs?.image || "").trim());
}

// ---------- img2img strength for KSamplerAdvanced (1.7.33) ----------
// KSamplerAdvanced has no denoise: how much of the start image is changed depends on start_at_step.
// strength s -> start_at_step = round(steps x (1 - s)), like ComfyUI's own denoise on KSampler. Only the KSamplerAdvanced
// whose latent comes (through VAEEncode) from an image-input node is adjusted; later samplers in a chain are left alone.
function upstreamThrough(wf, link, stopRe, depth = 0) {
  if (!isLink(link) || depth > 8) return null;
  const n = wf[link[0]]; if (!n) return null;
  if (stopRe.test(n.class_type || "")) return String(link[0]);
  if (/Sampler/i.test(n.class_type || "")) return null;
  for (const v of Object.values(n.inputs || {})) { const r = upstreamThrough(wf, v, stopRe, depth + 1); if (r) return r; }
  return null;
}
function stepsOf(wf, n, depth = 0) {
  const v = n.inputs?.steps;
  if (typeof v === "number") return v;
  if (numericLit(v)) return Number(v);
  if (isLink(v) && depth < 8) {
    const src = wf[v[0]]; if (!src) return null;
    const k = INT_KEYS.find((kk) => numericLit(src.inputs?.[kk]));
    if (k) return Number(src.inputs[k]);
    const l = Object.values(src.inputs || {}).filter(isLink);
    if (l.length === 1) return stepsOf(wf, { inputs: { steps: l[0] } }, depth + 1);
  }
  return null;
}
export function strengthSamplers(wf, info = null) {
  if (!isApiWorkflow(wf)) return [];
  const imgs = new Set(imageInputs(wf, info).map((x) => String(x.node)));
  if (!imgs.size) return [];
  const out = [];
  for (const [id, n] of Object.entries(wf)) {
    if (n.class_type !== "KSamplerAdvanced") continue;
    const enc = upstreamThrough(wf, n.inputs?.latent_image, /^VAEEncode/);
    if (!enc) continue;
    const px = wf[enc].inputs?.pixels;
    const r = isLink(px) ? (imgs.has(String(px[0])) ? String(px[0]) : upstreamThrough(wf, px, /^LoadImage/i)) : null;
    if (!r || !imgs.has(r)) continue;
    const steps = stepsOf(wf, n);
    out.push({ node: String(id), image: r, label: n._meta?.title || n.class_type, steps: Number.isFinite(steps) && steps > 0 ? Math.round(steps) : null, start: Number(n.inputs.start_at_step) || 0, addNoise: n.inputs.add_noise });
  }
  return out;
}
export function startStepFor(steps, strength) {
  const st = Math.max(1, Math.round(Number(steps) || 1));
  const s = Math.max(0, Math.min(1, Number(strength)));
  // keep at least the last step, so the sampler always runs (steps = 1 -> always start at 0)
  return Math.max(0, Math.min(st - 1, Math.round(st * (1 - s))));
}
export function strengthFor(steps, start) {
  const st = Math.max(1, Math.round(Number(steps) || 1));
  return Math.max(0, Math.min(1, Math.round((1 - (Number(start) || 0) / st) * 100) / 100));
}
// Apply saved strengths { [samplerNode]: strength } to a built workflow (in place). Returns { node: start_at_step }.
export function applyStrengths(wf, strengths = {}, info = null) {
  const used = {};
  for (const sm of strengthSamplers(wf, info)) {
    // 1.7.39: with no start image on that input, the user's own Start step is used instead.
    if (!String(wf[sm.image]?.inputs?.image ?? "").trim()) continue;
    const s = strengths?.[sm.node];
    if (s === undefined || s === null || s === "" || !Number.isFinite(Number(s)) || !sm.steps) continue;
    const start = startStepFor(sm.steps, s);
    wf[sm.node].inputs.start_at_step = start;
    if (wf[sm.node].inputs.add_noise !== undefined) wf[sm.node].inputs.add_noise = "enable";
    used[sm.node] = start;
  }
  return used;
}

// ---------- integer / float primitive nodes (1.7.31) ----------
// Any Int/Float primitive in an Advanced workflow gets one control, whatever it feeds (steps, width, height, batch,
// guide_size, denoise…). A primitive that feeds a seed keeps the seed control from 1.7.30.
const PRIM_INT = /^(primitive\s*int(eger)?|int|integer|intconstant|int constant|seed.*|.*\bseed\b.*|cr (int|integer|seed)|easy (int|integer|seed)|jw\s*integer|jwint.*|df_integer|simplemath.*int.*)$/i;
const PRIM_FLOAT = /^(primitive\s*float|float|floatconstant|float constant|cr float|easy float|jw\s*float|jwfloat.*|df_float)$/i;
const FLOAT_KEYS = ["value", "float", "number", "Number"];
const numericLit = (v) => typeof v === "number" || (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)));
function primitiveKind(n) {
  const ct = String(n?.class_type || "").trim(), ti = String(n?._meta?.title || "").trim();
  const inp = n?.inputs || {};
  if (Object.values(inp).some(isLink)) return null; // computed from other nodes: not a plain value holder
  if (PRIM_FLOAT.test(ct) || (/float/i.test(ti) && !/int/i.test(ct))) return FLOAT_KEYS.some((k) => numericLit(inp[k])) ? "float" : null;
  if (PRIM_INT.test(ct) || INT_NODE.test(ti) || ct === "PrimitiveNode") return INT_KEYS.some((k) => numericLit(inp[k])) ? "int" : null;
  return null;
}
const primKey = (n, kind) => (kind === "float" ? FLOAT_KEYS : INT_KEYS).find((k) => numericLit(n.inputs[k]));
// Who reads this node's output, looking through Reroute nodes: [{ node, input }]
function consumersOf(wf, id, depth = 0) {
  const out = [];
  if (depth > 8) return out;
  for (const [nid, n] of Object.entries(wf)) for (const [k, v] of Object.entries(n?.inputs || {})) {
    if (!isLink(v) || String(v[0]) !== String(id)) continue;
    if (/reroute/i.test(n.class_type || "")) out.push(...consumersOf(wf, nid, depth + 1));
    else out.push({ node: nid, input: k });
  }
  return out;
}
function targetSpec(info, wf, c) {
  const ct = wf[c.node]?.class_type;
  const spec = info?.[ct]?.input?.required?.[c.input] || info?.[ct]?.input?.optional?.[c.input];
  const cfg = Array.isArray(spec) && spec[1] && typeof spec[1] === "object" ? spec[1] : {};
  return { type: Array.isArray(spec) ? spec[0] : null, min: Number.isFinite(cfg.min) ? cfg.min : null, max: Number.isFinite(cfg.max) ? cfg.max : null, step: Number.isFinite(cfg.step) ? cfg.step : null };
}
const niceName = (k) => { const s = String(k).replace(/_/g, " "); return s[0].toUpperCase() + s.slice(1); };
function addPrimitiveFields(wf, fields, info) {
  const seedNodes = new Set(fields.filter((f) => f.kind === "seed" && f.shared).map((f) => String(f.node)));
  const order = (id) => (Number(id) || 0);
  for (const [id, n] of Object.entries(wf).sort((a, b) => order(a[0]) - order(b[0]))) {
    const kind = primitiveKind(n);
    if (!kind || seedNodes.has(String(id))) continue;
    const input = primKey(n, kind);
    const key = `${id}.${input}`;
    if (fields.some((f) => f.key === key)) continue;
    const users = consumersOf(wf, id);
    if (users.some((c) => c.input === "seed" || c.input === "noise_seed")) continue;
    // Tightest range across the inputs it feeds; step from the first target that has one.
    let min = null, max = null, step = null;
    for (const c of users) { const t = targetSpec(info, wf, c); if (t.min != null) min = min == null ? t.min : Math.max(min, t.min); if (t.max != null) max = max == null ? t.max : Math.min(max, t.max); if (step == null && t.step != null) step = t.step; }
    if (kind === "int" && step == null) step = 1;
    const feedNames = [...new Set(users.map((c) => wf[c.node]?._meta?.title || wf[c.node]?.class_type || c.node))];
    const feeds = feedNames.join(", ");
    const inputNames = [...new Set(users.map((c) => niceName(c.input)))];
    const own = n._meta?.title && n._meta.title !== n.class_type ? n._meta.title : "";
    const label = own || (inputNames.length ? `${inputNames.join(" / ")}${feeds ? ` (feeds ${feeds})` : ""}` : `${n.class_type} (${id})`);
    fields.push({ key, node: String(id), input, kind, prim: true, label, feeds, targets: users, value: Number(n.inputs[input]), ...(min != null ? { min } : {}), ...(max != null ? { max } : {}), ...(step != null ? { step } : {}) });
  }
}
// Clamp/round the primitive values in `values` (and the source nodes themselves) to their targets' ranges.
export function sanitizeWorkflowValues(wf, values = {}, info = null) {
  const out = { ...(values || {}) }, notes = [];
  let fields = [];
  try { fields = detectFields(wf, info); } catch { return { values: out, notes }; }
  for (const f of fields) if (f.prim || isStepKind(f.kind)) {
    const raw = out[f.key] !== undefined && out[f.key] !== null && out[f.key] !== "" ? out[f.key] : f.value;
    let v = Number(raw);
    if (!Number.isFinite(v)) { delete out[f.key]; continue; }
    if (f.kind === "int" || isStepKind(f.kind)) v = Math.round(v);
    if (f.min != null && v < f.min) v = f.min;
    if (f.max != null && v > f.max) v = f.max;
    if (f.kind === "int" || isStepKind(f.kind)) v = Math.round(v);
    if (out[f.key] !== undefined && Number(raw) !== v) notes.push(`${f.label}: ${raw} → ${v}`);
    if (out[f.key] !== undefined) out[f.key] = v;
  }
  return { values: out, notes };
}
// The primitive values a run used, for the saved metadata / Reuse settings.
export function primitiveValues(wf, info = null) {
  const out = {};
  let fields = [];
  try { fields = detectFields(wf, info); } catch { return out; }
  for (const f of fields) if (f.prim && wf[f.node] && numericLit(wf[f.node].inputs[f.input])) out[f.key] = Number(wf[f.node].inputs[f.input]);
  return out;
}
// The start_at_step / end_at_step values a run used (before any img2img Strength override), for Reuse settings (1.7.39).
export function stepValues(wf, info = null) {
  const out = {};
  let fields = [];
  try { fields = detectFields(wf, info); } catch { return out; }
  for (const f of fields) if (isStepKind(f.kind) && wf[f.node] && typeof wf[f.node].inputs[f.input] === "number") out[f.key] = wf[f.node].inputs[f.input];
  return out;
}
// Default seed mode from the source node's control_after_generate (randomize/increment/decrement → random, fixed → fixed).
export function seedModeFromFields(fields) {
  const f = (fields || []).find((x) => x.kind === "seed" && x.after);
  if (!f) return null;
  return f.after === "fixed" ? "fixed" : "random";
}
// values: { key: value }. Seeds with seedMode random get a new seed each run (returned in usedSeeds).
export function applyFields(wf, values = {}, { randomizeSeeds = false, rng = Math.random, info = null } = {}) {
  const out = JSON.parse(JSON.stringify(wf));
  const usedSeeds = {};
  for (const [key, v] of Object.entries(values)) {
    const [node, input] = key.split(".");
    const isText = input === "text" || input === "text_g" || input === "text_l" || input === "prompt" || input === "tags" || input === "lyrics" || input === "lyric";
    if (!out[node] || v === undefined || v === null || (v === "" && !isText)) continue;
    // 1.7.33: a LoadImage/LoadAudio exported with no file selected has no key yet; add it.
    if (!(input in out[node].inputs) && !(input === "image" && isImageInputNode(out[node], info)) && !(input === "audio" && isAudioInputNode(out[node], info))) continue;
    const cur = out[node].inputs[input];
    // 1.7.39: start_at_step / end_at_step are whole numbers within their bounds; unusable input keeps the workflow's own value.
    if ((input === "start_at_step" || input === "end_at_step") && typeof cur === "number") {
      const n = typeof v === "string" && v.trim() === "" ? NaN : Number(v);
      if (!Number.isFinite(n)) continue;
      const b = stepBounds(info, out[node].class_type, input);
      out[node].inputs[input] = Math.min(b.max, Math.max(b.min, Math.round(n)));
      continue;
    }
    if (typeof cur === "number" || numericLit(cur)) { if (Number.isFinite(Number(v))) out[node].inputs[input] = Number(v); }
    else out[node].inputs[input] = v;
  }
  for (const [id, n] of Object.entries(out)) for (const k of ["seed", "noise_seed"]) if (typeof n.inputs[k] === "number") {
    if (randomizeSeeds) n.inputs[k] = randomSeed(rng);
    usedSeeds[`${id}.${k}`] = n.inputs[k];
  }
  // Shared seed nodes: randomize the source once so every sampler/detailer it feeds gets the same new seed.
  for (const f of (() => { try { return detectFields(out); } catch { return []; } })()) if (f.shared) {
    const inp = out[f.node].inputs;
    if (randomizeSeeds) inp[f.input] = randomSeed(rng);
    else inp[f.input] = Math.floor(Number(inp[f.input]));
    usedSeeds[f.key] = inp[f.input];
  }
  for (const f of (() => { try { return detectFields(out, info); } catch { return []; } })()) if (f.prim) {
    const inp = out[f.node].inputs; let v = Number(inp[f.input]);
    if (!Number.isFinite(v)) continue;
    if (f.kind === "int") v = Math.round(v);
    if (f.min != null && v < f.min) v = f.min;
    if (f.max != null && v > f.max) v = f.max;
    inp[f.input] = v;
  }
  return { workflow: out, usedSeeds };
}
export function summarizeWorkflow(wf) {
  const f = (() => { try { return detectFields(wf); } catch { return []; } })();
  const get = (kind) => f.find((x) => x.kind === kind)?.value;
  return { positive: f.find((x) => x.role === "positive")?.value ?? get("text") ?? "", negative: f.find((x) => x.role === "negative")?.value ?? "", lyrics: get("lyrics") ?? "", lyricsStrength: get("lyrics_strength"), seconds: get("seconds"), seed: get("seed"), steps: get("steps"), cfg: get("cfg"), sampler: get("sampler"), scheduler: get("scheduler"), ckpt: get("ckpt"), width: get("width"), height: get("height"), frames: get("frames"), fps: get("fps") };
}

// ---------- progress ----------
export function phaseForNode(classType, title = "") {
  const c = String(classType || "");
  if (/Loader|LoadCheckpoint|UNETLoader|CLIPLoader|VAELoader|ControlNetLoader|UpscaleModelLoader/.test(c)) return { kind: "loading", label: "Loading model", detail: title && title !== c ? title : c.replace(/Loader.*$/, " loader") };
  if (SAMPLERS.test(c) || /Sampler/.test(c)) return { kind: "sampling", label: "Sampling", detail: "" };
  if (/VAEDecodeAudio/.test(c)) return { kind: "decoding", label: "Decoding audio", detail: "Audio VAE decode" };
  if (/VAEDecode/.test(c)) return { kind: "decoding", label: "Decoding", detail: "VAE decode" };
  if (/VAEEncodeAudio/.test(c)) return { kind: "prompt", label: "Encoding audio", detail: "" };
  if (/VAEEncode/.test(c)) return { kind: "prompt", label: "Encoding image", detail: "" };
  if (/SaveImage|PreviewImage|SaveVideo|SaveWEBM|CreateVideo|SaveAnimated|VHS_VideoCombine|SaveAudio|PreviewAudio|VHS_AudioCombine/.test(c)) return { kind: "saving", label: "Saving", detail: "" };
  if (/TextEncodeAceStepAudio/.test(c)) return { kind: "prompt", label: "Encoding song prompt & lyrics", detail: "" };
  if (/CLIPTextEncode|TextEncode/.test(c)) return { kind: "prompt", label: "Encoding prompt", detail: "" };
  if (/LoadAudio/.test(c)) return { kind: "prompt", label: "Loading audio", detail: "" };
  if (/LoadImage/.test(c)) return { kind: "prompt", label: "Loading image", detail: "" };
  if (/EmptyAceStep(?:1\.5)?LatentAudio|EmptyLatentAudio|ConditioningStableAudio/.test(c)) return { kind: "prompt", label: "Preparing audio latent", detail: "" };
  if (/EmptyLatentImage|EmptySD3LatentImage|EmptyHunyuanLatent|EmptyLTXVLatentVideo|EmptyWanLatentVideo|EmptyMochiLatentVideo|EmptyCogVideoLatent|EmptyCosmosLatentVideo|WanImageToVideo|LTXVImgToVideo|SVD_img2vid_Conditioning|RepeatLatentBatch/.test(c)) return { kind: "prompt", label: "Preparing latent", detail: "" };
  if (/Upscale/.test(c)) return { kind: "sampling", label: "Upscaling", detail: "" };
  return { kind: "tool", label: "Running " + (title || c || "node"), detail: "" };
}
// Has ComfyUI finished this prompt? A history entry alone isn't proof: only a finished prompt has one in real ComfyUI,
// but an entry that says completed: false without an error/interrupt message is treated as still running (1.7.30).
export function historyFinished(h) {
  if (!h) return false;
  const st = h.status;
  if (!st || typeof st !== "object") return true; // very old ComfyUI without status: the entry itself means finished
  const msgs = st.messages || [];
  if (msgs.some((m) => ["execution_success", "execution_error", "execution_interrupted"].includes(m[0]))) return true;
  if (st.completed === true || st.status_str === "success" || st.status_str === "error") return true;
  if (st.completed === false) return false;
  return true;
}
// Final results: SaveImage-type outputs (type "output") when there are any; otherwise the temp images of the LAST
// output node that ran (a workflow that ends in PreviewImage), not earlier previews shown before a detailer.
export function finalImages(images) {
  const list = (images || []).filter((i) => i && i.filename);
  const outs = list.filter((i) => (i.type || "output") === "output");
  if (outs.length) return outs;
  if (!list.length) return [];
  const last = list[list.length - 1].node;
  return last == null ? list : list.filter((i) => i.node === last);
}
export function parseHistoryEntry(h) {
  if (!h) return { status: "pending", images: [] };
  const images = [];
  const seen = new Set();
  for (const [node, o] of Object.entries(h.outputs || {})) {
    const bucket = [...(o?.audio || []), ...(o?.audios || []), ...(o?.videos || []), ...(o?.gifs || []), ...(o?.images || [])];
    for (const im of bucket) {
      if (!im || !im.filename) continue;
      const key = `${node}\0${im.type || "output"}\0${im.subfolder || ""}\0${im.filename}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const mime = mimeForOutput(im);
      const media = mediaKind({ ...im, mime });
      images.push({ filename: im.filename, subfolder: im.subfolder || "", type: im.type || "output", node, ...(im.format ? { format: im.format } : {}), ...(mime !== "application/octet-stream" ? { mime } : {}), ...(media !== "image" ? { media } : {}) });
    }
  }
  if (!historyFinished(h)) return { status: "pending", images: [] };
  const st = h.status || {};
  const msgs = st.messages || [];
  const err = msgs.find((m) => m[0] === "execution_error");
  if (err) return { status: "error", images, error: err[1]?.exception_message || "ComfyUI reported an error" };
  if (msgs.some((m) => m[0] === "execution_interrupted")) return { status: "interrupted", images };
  if (st.completed || st.status_str === "success" || images.length) return { status: "done", images: finalImages(images) };
  return { status: "error", images, error: st.status_str || "ComfyUI finished without images" };
}
// Binary websocket frame: 4-byte event (1 = preview image, 4 = preview image with metadata), then format / metadata, then image.
export function parsePreviewFrame(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (u8.length < 8) return null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const ev = dv.getUint32(0);
  if (ev === 1) { const f = dv.getUint32(4); return { mime: f === 2 ? "image/png" : "image/jpeg", bytes: u8.subarray(8) }; }
  if (ev === 4) {
    const ml = dv.getUint32(4); let meta = {};
    try { meta = JSON.parse(new TextDecoder().decode(u8.subarray(8, 8 + ml))); } catch {}
    return { mime: meta.image_type || "image/png", bytes: u8.subarray(8 + ml), meta };
  }
  return null;
}

/* ---------- ✨ Expand idea (prompt helper) ----------
 * Pure helpers so tests can cover reasoning-only replies, <think> / Harmony wrappers,
 * quotes, markdown, and "Here is your prompt:" preambles without a browser.
 */
export const DEFAULT_EXPAND_SYS = "You write prompts for Stable Diffusion / SDXL / Flux image models. Rewrite the user's idea as ONE detailed image prompt: subject, setting, composition, lighting, style, camera or medium, quality tags. Comma-separated phrases, under 75 words. Reply with the prompt only: no quotes, no explanations.";
export const DEFAULT_EXPAND_SYS_NEG = DEFAULT_EXPAND_SYS + " If a negative prompt would help, add a final line starting with exactly \"Negative prompt:\" followed by comma-separated terms to avoid.";
export const EXPAND_MIN_TOKENS = 4096;

export function expandChatBody({ model, idea, sys, suggestNegative, effort } = {}) {
  const instruction = String(sys || "").trim() || (suggestNegative ? DEFAULT_EXPAND_SYS_NEG : DEFAULT_EXPAND_SYS);
  let user = String(idea || "");
  if (effort?.soft_off && !/\/no_think\s*$/.test(user)) user += "\n/no_think";
  const body = { model, messages: [{ role: "system", content: instruction }, { role: "user", content: user }], temperature: 0.7, max_tokens: EXPAND_MIN_TOKENS, stream: true };
  const re = normRE(effort?.reasoning_effort);
  if (re !== undefined) body.reasoning_effort = re;
  if (effort?.max_tokens === -1 || (Number(effort?.max_tokens) >= EXPAND_MIN_TOKENS)) body.max_tokens = effort.max_tokens;
  // Thinking off: the level is "off" (label) or the wire value is "none" (older sites sent "off").
  if (effort?.soft_off || effort?.level === "off" || re === "none") body.chat_template_kwargs = { enable_thinking: false };
  return body;
}

export function extractExpandedText(msg) {
  if (msg == null) return "";
  if (typeof msg === "string") return fromContent(msg);
  const content = firstString(msg.content, msg.text, msg.message?.content);
  const fromMain = fromContent(content);
  if (fromMain) return fromMain;
  const harmony = fromHarmony(content);
  if (harmony) return harmony;
  // reasoning_content is thinking, not the prompt — only use it if it itself contains a closed think-block with a tail,
  // or a Harmony final channel (some servers put the whole transcript there).
  const reasoning = firstString(msg.reasoning_content, msg.reasoning, msg.message?.reasoning_content, msg.message?.reasoning);
  const fromReason = fromHarmony(reasoning) || afterThink(reasoning);
  return fromReason || "";
}

function firstString(...xs) {
  for (const x of xs) if (typeof x === "string" && x) return x;
  return "";
}
function afterThink(s) {
  const raw = String(s || "");
  const parts = raw.split(/<\/think>/i);
  if (parts.length > 1) return parts.pop().trim();
  return "";
}
function fromContent(s) {
  const raw = String(s || "");
  const tail = afterThink(raw);
  if (tail) return tail;
  if (/<think>/i.test(raw)) return ""; // unclosed think: nothing usable yet
  const harmony = fromHarmony(raw);
  if (harmony) return harmony;
  return raw.trim();
}
function fromHarmony(s) {
  const raw = String(s || "");
  const m = raw.match(/<\|channel\|>\s*final\s*<\|message\|>([\s\S]*?)(?=<\|(?:end|start|channel)\|>|$)/i);
  return m ? m[1].trim() : "";
}

export function cleanExpandedPrompt(text) {
  let s = String(text || "").replace(/^\uFEFF/, "").trim();
  if (!s) return "";
  // Whole-string (or leading/trailing) markdown fence.
  s = s.replace(/^```(?:[\w-]+)?\s*\n?([\s\S]*?)\n?```$/u, "$1").trim();
  s = s.replace(/^```(?:[\w-]+)?\s*\n?/, "").replace(/\n?```$/, "").trim();
  s = s.replace(/^(?:sure[,.]?\s+|of course[,.]?\s+|here you go[:.\s]+)+/i, "");
  s = s.replace(/^(?:here(?:'s| is)(?: your)?(?: the)?(?: expanded| detailed| image)? prompt|the (?:expanded|detailed|image) prompt(?: is)?|image prompt|prompt)\s*[:\-–—]\s*/i, "");
  // Surrounding quotes or a single wrapped line.
  if (/^["'“”‘’`][\s\S]*["'“”‘’`]$/.test(s)) s = s.slice(1, -1).trim();
  s = s.replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "").trim();
  const paras = s.split(/\n\s*\n/);
  if (paras.length > 1 && /^(?:i hope|let me know|this prompt|note:|explanation:|hope this helps)/i.test(paras[paras.length - 1].trim())) {
    s = paras.slice(0, -1).join("\n\n").trim();
  }
  return s;
}

export function splitExpandResult(text) {
  const s = String(text || "").trim();
  const m = s.match(/\n\s*(?:negative prompt|negative)\s*:\s*([\s\S]+)$/i);
  if (!m) return { positive: s, negative: "" };
  return { positive: s.slice(0, m.index).trim(), negative: m[1].replace(/\s+/g, " ").trim() };
}

export function finalizeExpand(msg) {
  return cleanExpandedPrompt(extractExpandedText(msg));
}

export function errorText(j) {
  if (!j) return "ComfyUI rejected the workflow.";
  const parts = [];
  if (j.error) parts.push(typeof j.error === "string" ? j.error : [j.error.message, j.error.details].filter(Boolean).join(": "));
  for (const [id, ne] of Object.entries(j.node_errors || {})) for (const e of ne.errors || []) parts.push(`${ne.class_type || "node " + id}: ${e.details || e.message}`);
  return parts.filter(Boolean).join(" · ") || "ComfyUI rejected the workflow.";
}
export const viewQuery = (im) => `filename=${encodeURIComponent(im.filename)}&subfolder=${encodeURIComponent(im.subfolder || "")}&type=${encodeURIComponent(im.type || "output")}`;


// ---------- 600 kbps (Ultra-Low Data) & Progressive Image Loading helpers ----------
export function bestAudioSaveNode(saveNodes = [], ultra = false) {
  const list = Array.isArray(saveNodes) ? saveNodes : [];
  if (!list.length) return ultra ? "SaveAudioOpus" : "SaveAudioMP3";
  if (ultra) {
    for (const pref of ["SaveAudioOpus", "SaveAudioMP3", "SaveAudio", "SaveAudioFLAC", "SaveAudioWAV"]) {
      if (list.includes(pref)) return pref;
    }
  }
  return list[0];
}

// Resolve effective network mode ("off" | "low" | "ultra") from saved prefs and browser navigator.connection.
// Backwards-compatible with legacy dataSaver ("auto"|"on"|"off") and lowData (boolean).
export function netModeFromPrefs(prefs = {}, conn = null) {
  const ds = prefs?.dataSaver;
  if (ds === "ultra") return "ultra";
  if (ds === "on" || ds === "low") return "low";
  if (ds === "off") return "off";
  if (ds !== "auto" && typeof prefs?.lowData === "boolean") return prefs.lowData ? "low" : "off";
  if (conn) {
    const dl = Number(conn.downlink);
    const et = String(conn.effectiveType || "").toLowerCase();
    if ((dl > 0 && dl <= 0.7) || et === "slow-2g" || et === "2g") return "ultra";
    if (conn.saveData || et === "3g") return "low";
  }
  return "off";
}

export function progressivePreviewParams(mode = "off") {
  const m = mode === "ultra" ? "ultra" : mode === "low" ? "low" : "off";
  return {
    mode: m,
    stage1: { w: 96, q: 35, fmt: "pjpg" },
    stage2: m === "ultra"
      ? { w: 360, q: 55, fmt: "pjpg" }
      : m === "low"
        ? { w: 768, q: 70, fmt: "pjpg" }
        : { w: 768, q: 75, fmt: "pjpg" },
    full: { full: true, q: 85, fmt: "pjpg" },
    browse: m === "ultra"
      ? { limit: 10, w: 240, q: 55, fmt: "pjpg" }
      : { limit: 24, w: 450, q: 70, fmt: "" },
  };
}

// 2.0.3: key order of a history entry's "outputs" object as written in the JSON text. ComfyUI writes output nodes in the
// order they ran, but JSON.parse + Object.entries sorts integer-like node ids ("5" before "12"), which loses
// first-produced order. Returns [] when the text can't be scanned.
export function outputsKeyOrder(text, promptId = null) {
  const s = String(text || "");
  let i = 0;
  const ws = () => { while (i < s.length && /\s/.test(s[i])) i++; };
  const str = () => { // assumes s[i] === '"'
    let out = "";
    i++;
    while (i < s.length && s[i] !== '"') {
      if (s[i] === "\\") {
        const c = s[i + 1];
        if (c === "u") { out += String.fromCharCode(parseInt(s.slice(i + 2, i + 6), 16)); i += 6; }
        else { out += ({ n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" })[c] ?? c; i += 2; }
      } else { out += s[i]; i++; }
    }
    i++;
    return out;
  };
  const skip = () => { // skip one value
    ws();
    if (s[i] === '"') { str(); return; }
    if (s[i] === "{" || s[i] === "[") {
      let d = 0;
      while (i < s.length) {
        const c = s[i];
        if (c === '"') { str(); continue; }
        if (c === "{" || c === "[") d++;
        else if (c === "}" || c === "]") { d--; if (!d) { i++; return; } }
        i++;
      }
      return;
    }
    while (i < s.length && !/[,}\]\s]/.test(s[i])) i++;
  };
  const keysOfObject = () => {
    const keys = [];
    ws();
    if (s[i] !== "{") return keys;
    i++;
    for (;;) {
      ws();
      if (s[i] === "}" || s[i] === undefined) break;
      if (s[i] !== '"') break;
      const k = str();
      ws(); i++; // ':'
      keys.push(k);
      skip();
      ws();
      if (s[i] === ",") i++;
    }
    return keys;
  };
  // Keys of the object that starts at the current position, but if a key is "outputs" return that object's keys.
  const scanEntry = (isTop) => {
    ws();
    if (s[i] !== "{") return null;
    i++;
    for (;;) {
      ws();
      if (s[i] === "}" || s[i] === undefined) return null;
      if (s[i] !== '"') return null;
      const k = str();
      ws(); i++; // ':'
      ws();
      if (k === "outputs") return keysOfObject();
      if (isTop && (promptId == null || k === String(promptId)) && s[i] === "{") {
        const r = scanEntry(false);
        if (r) return r;
      } else skip();
      ws();
      if (s[i] === ",") i++;
    }
  };
  return scanEntry(true) || [];
}
// 2.0.3: stable key of an output image for de-duplication.
export const outputKey = (im) => `${im?.type || "output"}\0${im?.subfolder || ""}\0${im?.filename || ""}`;
// 2.0.3: order images by first produced. `produced` is the arrival-ordered list (websocket `executed` events, helper
// capture); images it knows come first in that order, the rest follow in `restOrder` (history text order), appended and
// never reordering what was already seen.
export function orderByProduced(images, produced = [], restOrder = []) {
  const list = (images || []).filter((x) => x && (x.filename || x.vault));
  const rank = new Map(), nodeRank = new Map(), rest = new Map();
  (produced || []).forEach((p, n) => { if (!p) return; if (p.filename) { const k = outputKey(p); if (!rank.has(k)) rank.set(k, n); } if (p.node != null && !nodeRank.has(String(p.node))) nodeRank.set(String(p.node), n); });
  (restOrder || []).forEach((n, k) => { if (!rest.has(String(n))) rest.set(String(n), k); });
  const score = (im, idx) => {
    if (im.filename && rank.has(outputKey(im))) return [0, rank.get(outputKey(im)), idx];
    if (im.node != null && nodeRank.has(String(im.node))) return [0, nodeRank.get(String(im.node)), idx];
    if (im.node != null && rest.has(String(im.node))) return [1, rest.get(String(im.node)), idx];
    return [2, 0, idx];
  };
  return list.map((im, idx) => ({ im, s: score(im, idx) }))
    .sort((a, b) => a.s[0] - b.s[0] || a.s[1] - b.s[1] || a.s[2] - b.s[2]).map((x) => x.im);
}

// ---------- download file names from the prompt ----------
// Instant, local string work only (no network, no model call), so a Download tap never waits on a slow link.
const DL_BOILER = new Set([
  "masterpiece", "best quality", "best_quality", "high quality", "highquality", "amazing quality", "great quality", "good quality",
  "normal quality", "ultra quality", "very aesthetic", "aesthetic", "highres", "high res", "high resolution", "absurdres", "absurd res",
  "ultra detailed", "ultra-detailed", "extremely detailed", "highly detailed", "incredibly detailed", "insanely detailed", "detailed",
  "newest", "very awa", "veryawa", "8k", "4k", "uhd", "hdr", "ultra hd", "sharp focus", "high detail", "intricate details",
  "rating safe", "rating_safe", "rating questionable", "rating_questionable", "rating explicit", "rating_explicit",
]);
const DL_BOILER_RE = /^(?:score[_ ]?\d+(?:[_ ]up)?|rating[_ :]\w+)$/i;
const DL_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const DL_EXT_BY_MIME = { "audio/flac": "flac", "audio/x-flac": "flac", "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/opus": "opus", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/aac": "aac", "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "video/x-matroska": "mkv", "image/gif": "gif", "image/webp": "webp", "image/jpeg": "jpg", "image/png": "png", "image/apng": "png", "image/avif": "avif" };
const DL_KNOWN_EXT = /^(?:png|jpe?g|webp|gif|avif|apng|bmp|mp4|m4v|webm|mov|mkv|mp3|wav|flac|ogg|opus|m4a|aac)$/i;

export function downloadExt(originalName, mime) {
  const m = String(originalName || "").match(/\.([a-z0-9]{1,5})$/i);
  if (m && DL_KNOWN_EXT.test(m[1])) return m[1].toLowerCase();
  const mt = String(mime || "").toLowerCase().split(";")[0].trim();
  if (DL_EXT_BY_MIME[mt]) return DL_EXT_BY_MIME[mt];
  if (m) return m[1].toLowerCase();
  return mt.startsWith("audio/") ? "mp3" : mt.startsWith("video/") ? "mp4" : "png";
}

function dlCleanPrompt(text) {
  let s = String(text || "");
  s = s.replace(/<\/?(?:lora|lyco|locon|loha|ti|hypernet|embedding)\b[^>]*>/gi, " ");
  s = s.replace(/\b(?:embedding|lora):[^\s,]+/gi, " ");
  s = s.replace(/\bBREAK\b/g, ", ");
  // Unwrap emphasis / weight syntax, innermost first: (red fox:1.3) -> red fox, ((glow)) -> glow, [soft:0.7] -> soft
  for (let i = 0; i < 12; i++) {
    const before = s;
    s = s.replace(/\(([^()]*)\)/g, (_, inner) => " " + inner.replace(/:\s*-?\d+(?:\.\d+)?\s*$/, "") + " ");
    s = s.replace(/\[([^\[\]]*)\]/g, (_, inner) => " " + inner.replace(/:\s*-?\d+(?:\.\d+)?\s*$/, "") + " ");
    s = s.replace(/\{([^{}]*)\}/g, (_, inner) => " " + inner.replace(/:\s*-?\d+(?:\.\d+)?\s*$/, "") + " ");
    if (s === before) break;
  }
  return s.replace(/[()\[\]{}]/g, " ");
}

function dlIsBoiler(seg) {
  const t = seg.toLowerCase().replace(/\s+/g, " ").trim();
  if (!t) return true;
  if (DL_BOILER.has(t) || DL_BOILER.has(t.replace(/_/g, " "))) return true;
  return DL_BOILER_RE.test(t);
}

function dlDropLeadingBoiler(s) {
  const segs = s.split(/[,;\n\r|]+/).map((x) => x.trim()).filter(Boolean);
  let k = 0;
  while (k < segs.length && dlIsBoiler(segs[k])) k++;
  if (k === 0) return s;
  if (k >= segs.length) return segs.join(", ");   // only boilerplate: keep it rather than return nothing
  return segs.slice(k).join(", ");
}

function dlSlug(s, cap) {
  let t = String(s || "").normalize("NFKC").toLowerCase();
  t = t.replace(/[\p{Extended_Pictographic}\uFE0F\u200D\p{Cc}\p{Cf}]/gu, " ");
  t = t.replace(/[^\p{L}\p{N}\p{M}]+/gu, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
  if (t.length > cap) {
    const cut = t.slice(0, cap + 1);
    const at = cut.lastIndexOf("-");
    t = at > 0 ? cut.slice(0, at) : t.slice(0, cap);   // a single word longer than the cap is cut
    t = t.replace(/-+$/g, "");
  }
  return t;
}

// Turn a prompt (or an explicit title/caption) into a short lowercase-hyphenated file stem. "" when nothing usable.
export function promptFileStem(text, { cap = 56 } = {}) {
  const cleaned = dlCleanPrompt(text);
  const body = dlDropLeadingBoiler(cleaned);
  let stem = dlSlug(body, cap);
  if (!stem) stem = dlSlug(cleaned, cap);
  if (stem && DL_RESERVED.test(stem)) stem += "-file";
  return stem;
}

// Name for one downloaded media file. Falls back to the existing file name when there is no prompt/title/caption.
// index/count: position within a multi-output generation (0-based); the 2nd, 3rd... get -2, -3.
export function promptDownloadName({ prompt = "", title = "", caption = "", originalName = "", mime = "", index = 0, count = 1 } = {}) {
  const orig = String(originalName || "");
  const ext = downloadExt(orig, mime);
  let stem = "";
  for (const src of [title, caption, prompt]) {
    if (src && String(src).trim()) { stem = promptFileStem(src); if (stem) break; }
  }
  if (!stem) return orig;
  if (count > 1 && index > 0) stem += "-" + (index + 1);
  return stem + "." + ext;
}

// Make a name unique within one ZIP / bulk download: fox-in-snow.png, fox-in-snow-2.png, fox-in-snow-3.png ...
export function uniqueDownloadName(name, used) {
  const set = used instanceof Set ? used : new Set();
  const n = String(name || "download");
  const m = n.match(/^(.*)(\.[a-z0-9]{1,5})$/i);
  const base = m ? m[1] : n, ext = m ? m[2] : "";
  let out = n, k = 2;
  while (set.has(out.toLowerCase())) out = base + "-" + (k++) + ext;
  set.add(out.toLowerCase());
  return out;
}
