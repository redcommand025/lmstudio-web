// LM Studio Web — LoRA library core (1.6.0). Pure ES module shared by the helper (agent-server/loras.js) and the site
// (window.LMWLoraCore): base-model names and families, trigger words from safetensors metadata, the prompt trigger
// insertion, and adding a LoRA chain to an imported API-format workflow.

// ---------- base models ----------
// Canonical labels the site shows. Families decide whether a LoRA can load on a checkpoint at all.
export const BASES = ["SD 1.5", "SD 2.x", "SDXL", "Pony", "Illustrious", "NoobAI", "Flux", "SD 3", "SD 3.5", "Wan", "Hunyuan", "Other"];
const FAMILY = { "SD 1.5": "sd1", "SD 2.x": "sd2", SDXL: "sdxl", Pony: "sdxl", Illustrious: "sdxl", NoobAI: "sdxl", Flux: "flux", "SD 3": "sd3", "SD 3.5": "sd35", Wan: "wan", Hunyuan: "hunyuan" };
export const familyOf = (base) => FAMILY[normBase(base)] || "";

// Map anything (Civitai baseModel, kohya ss_base_model_version, modelspec.architecture, a file name) to a label.
export function normBase(s) {
  const t = String(s || "").toLowerCase().replace(/[_-]+/g, " ").trim();
  if (!t) return "";
  if (BASES.map((b) => b.toLowerCase()).includes(t)) return BASES.find((b) => b.toLowerCase() === t);
  if (/pony/.test(t)) return "Pony";
  if (/illustrious|\bilxl\b|\bil\b/.test(t)) return "Illustrious";
  if (/noob/.test(t)) return "NoobAI";
  if (/flux/.test(t)) return "Flux";
  if (/sd ?3\.5|sd35|stable diffusion 3\.5|3 5 (large|medium)/.test(t)) return "SD 3.5";
  if (/\bsd ?3\b|stable diffusion 3|sd3/.test(t)) return "SD 3";
  if (/\bwan\b|wan ?2|wan video/.test(t)) return "Wan";
  if (/hunyuan/.test(t)) return "Hunyuan";
  if (/xl|sdxl|stable diffusion xl|playground v2/.test(t)) return "SDXL";
  if (/sd ?2(\.\d)?|v2 |sd v2|stable diffusion v2|768 v/.test(t)) return "SD 2.x";
  if (/sd ?1(\.\d)?|sd v1|stable diffusion v1|\bv1\b|sd15/.test(t)) return "SD 1.5";
  return "";
}
// From a file name only (weak guess, used for checkpoints the helper can't read).
export function baseFromName(name) {
  const n = String(name || "").toLowerCase().replace(/\\/g, "/").split("/").pop();
  if (/pony/.test(n)) return "Pony";
  if (/illustrious|(^|[^a-z])il(xl)?[^a-z]/.test(n)) return "Illustrious";
  if (/noob/.test(n)) return "NoobAI";
  if (/flux/.test(n)) return "Flux";
  if (/sd3\.?5|sd35/.test(n)) return "SD 3.5";
  if (/sd3/.test(n)) return "SD 3";
  if (/xl|sdxl|juggernaut|realvisxl|dreamshaperxl/.test(n)) return "SDXL";
  if (/sd15|sd_1\.5|sd1\.5|v1-5|1\.5/.test(n)) return "SD 1.5";
  return "";
}
// From the tensor names in a safetensors header (reliable for both checkpoints and LoRAs).
export function baseFromKeys(keys) {
  const ks = Array.isArray(keys) ? keys : [];
  const has = (re) => ks.some((k) => re.test(k));
  if (has(/double_blocks|single_blocks|lora_unet_double|lora_transformer_single_transformer|transformer\.single_transformer_blocks/)) return "Flux";
  if (has(/joint_blocks|lora_unet_joint_blocks|transformer\.transformer_blocks\.\d+\.attn\.add_q_proj/)) return "SD 3";
  if (has(/conditioner\.embedders\.1|lora_te2_|text_encoder_2|lora_unet_input_blocks_4_1_transformer_blocks_1_|label_emb\.0/)) return "SDXL";
  if (has(/cond_stage_model\.model\.transformer|lora_te_text_model_encoder_layers_23/)) return "SD 2.x";
  if (has(/cond_stage_model\.transformer|lora_te_text_model|lora_unet_down_blocks|model\.diffusion_model\.input_blocks/)) return "SD 1.5";
  return "";
}
// Base model of a safetensors header's metadata (kohya / modelspec), refined with what its tensors say.
export function baseFromMeta(meta = {}, keys = []) {
  const m = meta || {};
  const sd = String(m.ss_sd_model_name || m["modelspec.title"] || "");
  const sdb = normBase(sd);
  if (["Pony", "Illustrious", "NoobAI"].includes(sdb)) return sdb;
  return normBase(m["modelspec.architecture"]) || normBase(m.ss_base_model_version) || (m.ss_v2 === "True" ? "SD 2.x" : "") || baseFromKeys(keys) || sdb;
}
// How well a LoRA fits the checkpoint: "ok", "soft" (same family, different flavour: Pony on SDXL), "bad", or "" (unknown).
export function baseMatch(loraBase, ckptBase) {
  const a = normBase(loraBase), b = normBase(ckptBase);
  if (!a || !b || a === "Other" || b === "Other") return "";
  if (a === b) return "ok";
  const fa = familyOf(a), fb = familyOf(b);
  if (fa && fa === fb) return "soft";
  return "bad";
}

// ---------- trigger words ----------
const clean = (w) => String(w || "").replace(/\s+/g, " ").replace(/^[\s,]+|[\s,]+$/g, "").trim();
export function splitWords(s) { return String(s || "").split(/[,\n]/).map(clean).filter((w) => w && w.length <= 120); }
// words: [{ w, on, src }]. Sources: "file" (modelspec / output name), "tags" (training captions), "civitai", "user".
export function triggersFromMeta(meta = {}) {
  const m = meta || {};
  const out = [];
  const add = (w, on, src) => { w = clean(w); if (!w || out.some((x) => x.w.toLowerCase() === w.toLowerCase())) return; out.push({ w, on, src }); };
  for (const w of splitWords(m["modelspec.trigger_phrase"] || m.trigger_phrase || m["ss_trigger_words"] || "")) add(w, true, "file");
  let freq = null;
  try { freq = typeof m.ss_tag_frequency === "string" ? JSON.parse(m.ss_tag_frequency) : m.ss_tag_frequency; } catch {}
  if (freq && typeof freq === "object") {
    const tot = new Map();
    for (const set of Object.values(freq)) if (set && typeof set === "object") for (const [tag, n] of Object.entries(set)) { const t = clean(tag); if (t) tot.set(t, (tot.get(t) || 0) + (Number(n) || 0)); }
    const top = [...tot.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
    // The tag in (nearly) every caption is usually the trigger token kohya users add.
    const max = top[0]?.[1] || 0;
    top.forEach(([t, n], i) => add(t, !out.length && i === 0 && n >= max * 0.9, "tags"));
  }
  if (m.ss_output_name && !out.some((x) => x.on)) add(m.ss_output_name, false, "file");
  return out;
}
export function mergeWords(...lists) {
  const out = [];
  for (const l of lists) for (const x of l || []) {
    const w = clean(x?.w ?? x); if (!w) continue;
    const i = out.findIndex((y) => y.w.toLowerCase() === w.toLowerCase());
    if (i < 0) out.push({ w, on: x?.on ?? true, src: x?.src || "user" });
    else if (x?.on && x.src === "civitai" && out[i].src === "tags") out[i] = { ...out[i], on: true, src: "civitai" };
  }
  return out;
}

// The words a generation adds for its enabled LoRAs. loras: [{ name, on?, words? }], lib(name) → library item or null.
// Per generation, entry.words (when set) overrides the library selection; library autoAdd === false adds nothing.
export function activeTriggers(loras, lib) {
  const out = [];
  for (const l of loras || []) {
    if (!l || !l.name || l.on === false) continue;
    const it = lib ? lib(l.name) : null;
    if (it && it.autoAdd === false && !Array.isArray(l.words)) continue;
    const words = Array.isArray(l.words) ? l.words : (it?.triggers || []).filter((x) => x.on).map((x) => x.w);
    for (const w of words) { const c = clean(w); if (c && !out.some((o) => o.w.toLowerCase() === c.toLowerCase())) out.push({ w: c, lora: l.name }); }
  }
  return out;
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function hasWord(text, w) { return new RegExp(`(^|[^\\p{L}\\p{N}_])${esc(w)}(?=$|[^\\p{L}\\p{N}_])`, "iu").test(String(text || "")); }
// Prepend the trigger words the prompt doesn't already contain (no duplicates; empty words skipped).
export function withTriggers(text, words) {
  const t = String(text || "");
  const add = [];
  for (const x of words || []) { const w = clean(x?.w ?? x); if (w && !hasWord(t, w) && !add.some((a) => a.toLowerCase() === w.toLowerCase())) add.push(w); }
  if (!add.length) return t;
  return t.trim() ? `${add.join(", ")}, ${t}` : add.join(", ");
}

// ---------- workflows ----------
const isLink = (v) => Array.isArray(v) && v.length === 2 && typeof v[0] === "string" && Number.isInteger(v[1]);
// Insert a LoraLoader chain right after the model source of an API-format workflow and point everything that used the
// source's MODEL / CLIP at the end of the chain. Works for CheckpointLoader* and UNETLoader + (Dual)CLIPLoader graphs.
// LoRAs the workflow already loads (same file) are skipped. Returns { workflow, added }.
export function chainLoras(wf, loras) {
  const out = JSON.parse(JSON.stringify(wf || {}));
  const list = (loras || []).filter((l) => l && l.name && l.on !== false);
  if (!list.length) return { workflow: out, added: 0 };
  const entries = Object.entries(out);
  const have = new Set(entries.filter(([, n]) => /^LoraLoader/.test(n?.class_type || "")).map(([, n]) => String(n.inputs?.lora_name || "")));
  let model = null, clip = null;
  const ck = entries.find(([, n]) => /CheckpointLoader/.test(n?.class_type || ""));
  if (ck) { model = [ck[0], 0]; clip = [ck[0], 1]; }
  else {
    const un = entries.find(([, n]) => /UNETLoader|UnetLoaderGGUF|DiffusionModelLoader/i.test(n?.class_type || ""));
    if (un) model = [un[0], 0];
    const cl = entries.find(([, n]) => /CLIPLoader/i.test(n?.class_type || ""));
    if (cl) clip = [cl[0], 0];
  }
  if (!model) throw new Error("Couldn't find the model loader in this workflow, so LoRAs can't be added to it.");
  const srcModel = model, srcClip = clip;
  let nid = Math.max(100, ...Object.keys(out).map((k) => Number(k) || 0)) + 1;
  const mine = new Set();
  let added = 0;
  for (const l of list) {
    if (have.has(l.name)) continue;
    const id = String(nid++); mine.add(id);
    const s = Number(l.strength ?? 1);
    if (clip) { out[id] = { class_type: "LoraLoader", inputs: { lora_name: l.name, strength_model: s, strength_clip: Number(l.clipStrength ?? s), model, clip }, _meta: { title: "LoRA " + l.name } }; model = [id, 0]; clip = [id, 1]; }
    else { out[id] = { class_type: "LoraLoaderModelOnly", inputs: { lora_name: l.name, strength_model: s, model }, _meta: { title: "LoRA " + l.name } }; model = [id, 0]; }
    added++;
  }
  if (!added) return { workflow: out, added: 0 };
  const same = (a, b) => a && b && a[0] === b[0] && a[1] === b[1];
  for (const [id, n] of Object.entries(out)) {
    if (mine.has(id) || !n?.inputs) continue;
    for (const [k, v] of Object.entries(n.inputs)) {
      if (!isLink(v)) continue;
      if (same(v, srcModel)) n.inputs[k] = model;
      else if (srcClip && same(v, srcClip)) n.inputs[k] = clip;
    }
  }
  return { workflow: out, added };
}

// ---------- download safety (helper side, exported for tests) ----------
export const DOWNLOAD_HOSTS = ["civitai.com", "huggingface.co", "hf.co", "modelscope.cn"]; // 1.7.41: ModelScope (redirects may go to its CDN subdomains)
export const hostAllowed = (host, extra = []) => {
  const h = String(host || "").toLowerCase().replace(/\.$/, "");
  return [...DOWNLOAD_HOSTS, ...extra].some((d) => h === d || h.endsWith("." + d));
};
// A plain file name for the loras folder: no folders, no traversal, .safetensors only.
export function safeLoraName(name) {
  let n = String(name || "").normalize("NFC").trim();
  if (!n || /[\\/]/.test(n) || n.includes("\0") || /^\.+/.test(n) || n.includes("..")) throw new Error("That file name isn't allowed.");
  n = n.replace(/[<>:"|?*\x00-\x1f]/g, "_");
  if (!/\.safetensors$/i.test(n)) throw new Error("Only .safetensors LoRA files can be downloaded.");
  if (n.length > 180) throw new Error("That file name is too long.");
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)) throw new Error("That file name isn't allowed.");
  return n;
}
// A plain file name for the checkpoints folder: no folders, no traversal, .safetensors or .ckpt only.
export function safeCheckpointName(name) {
  let n = String(name || "").normalize("NFC").trim();
  if (!n || /[\\/]/.test(n) || n.includes("\0") || /^\.+/.test(n) || n.includes("..")) throw new Error("That file name isn't allowed.");
  n = n.replace(/[<>:"|?*\x00-\x1f]/g, "_");
  if (!/\.(safetensors|ckpt)$/i.test(n)) throw new Error("Only .safetensors or .ckpt checkpoint files can be downloaded.");
  if (n.length > 180) throw new Error("That file name is too long.");
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)) throw new Error("That file name isn't allowed.");
  return n;
}


// ---------- Hugging Face preview images (1.7.37) ----------
// Browse LoRAs → Hugging Face shows the repo's sample pictures, like Civitai cards. Sources, best first:
//   1. cardData.thumbnail   2. cardData.widget[].output(.url)   3. image files in the repo (siblings), preferring
//   images/ samples/ examples/ assets/ folders and preview/sample/thumb/cover names, and skipping obvious non-previews
//   (icons, logos, badges, buttons, workflow screenshots, benchmark charts) when a better picture exists.
// Only https:// URLs on huggingface.co / hf.co (or a test host) come out; repo paths are encoded per segment.
const HF_IMG = /\.(png|jpe?g|webp|gif|avif)$/i;
const HF_BAD = /(^|[\/_.\- ])(icons?|logos?|badges?|btn|buttons?|workflows?|datasets?|benchmarks?|bench|eval|charts?|plots?|graphs?|diagrams?|kld|discord|github)([\/_.\- ]|$)/i;
const HF_GOOD_DIR = /(^|\/)(images?|samples?|examples?|assets|previews?|gallery|outputs?|results?|showcase)\//i;
const HF_GOOD_NAME = /(preview|sample|thumb|cover|example|showcase)/i;
const hfHostOk = (h, extra = []) => /(^|\.)huggingface\.co$|(^|\.)hf\.co$/i.test(h) || extra.includes(String(h).toLowerCase());
const encPath = (p) => p.split("/").map((s) => { let d = s; try { d = decodeURIComponent(s); } catch {} return encodeURIComponent(d); }).join("/");

// One candidate (absolute URL or repo-relative path) → a safe absolute image URL, or "".
export function hfImageUrl(repo, raw, { base = "https://huggingface.co", extraHosts = [] } = {}) {
  if (raw && typeof raw === "object") raw = raw.url || raw.path || raw.src || "";
  let s = String(raw || "").trim().replace(/^<|>$/g, "");
  if (!s || s.length > 2000 || !/^[\w.-]{1,96}\/[\w.-]{1,96}$/.test(String(repo || ""))) return "";
  if (/^\/\//.test(s)) s = "https:" + s;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) {
    let u; try { u = new URL(s); } catch { return ""; }
    const testHttp = u.protocol === "http:" && extraHosts.includes(u.host.toLowerCase());
    if (u.protocol !== "https:" && !testHttp) return "";
    if (!hfHostOk(u.hostname, extraHosts) && !extraHosts.includes(u.host.toLowerCase())) return "";
    if (u.username || u.password) return "";
    u.pathname = u.pathname.replace(/^(\/[^/]+\/[^/]+)\/blob\//, "$1/resolve/");
    if (!HF_IMG.test(u.pathname)) return "";
    return u.toString();
  }
  // Repo-relative path (optionally ./ or /), never climbing out of the repo.
  s = s.split(/[?#]/)[0].replace(/^\.\//, "").replace(/^\/+/, "");
  if (!s || /(^|\/)\.\.(\/|$)/.test(s) || s.includes("\\") || !HF_IMG.test(s)) return "";
  return `${String(base).replace(/\/+$/, "")}/${repo}/resolve/main/${encPath(s)}`;
}

function widgetUrls(widget) {
  const out = [];
  for (const e of Array.isArray(widget) ? widget : []) {
    const o = e && typeof e === "object" ? e.output : null;
    for (const x of Array.isArray(o) ? o : [o]) {
      if (typeof x === "string") out.push(x);
      else if (x && typeof x === "object" && (x.url || x.path)) out.push(x.url || x.path);
    }
  }
  return out;
}

// → up to `max` preview URLs for a Hugging Face model object (list entry or repo info), best first.
export function hfPreviewList(model = {}, repo = "", opts = {}) {
  const id = String(repo || model.id || model.modelId || "");
  const card = model.cardData && typeof model.cardData === "object" ? model.cardData : {};
  const seen = new Set(), out = [];
  const add = (raw) => { const u = hfImageUrl(id, raw, opts); if (u && !seen.has(u)) { seen.add(u); out.push(u); } };
  for (const t of Array.isArray(card.thumbnail) ? card.thumbnail : [card.thumbnail]) if (t) add(t);
  for (const w of widgetUrls(card.widget)) add(w);
  const sibs = (Array.isArray(model.siblings) ? model.siblings : []).map((s) => String(s?.rfilename || s || "")).filter((n) => HF_IMG.test(n));
  const score = (n) => (HF_GOOD_DIR.test(n) ? 4 : 0) + (HF_GOOD_NAME.test(n.split("/").pop()) ? 3 : 0) - (HF_BAD.test(n) ? 10 : 0) - (n.split("/").length > 3 ? 1 : 0) - (/^(wandb|logs?|\.git)\//i.test(n) ? 10 : 0);
  const ranked = sibs.map((n, i) => ({ n, i, s: score(n) })).sort((a, b) => b.s - a.s || a.i - b.i);
  const usable = ranked.some((x) => x.s >= 0) ? ranked.filter((x) => x.s >= 0) : ranked.filter((x) => x.s > -10);
  for (const x of usable) add(x.n);
  return out.slice(0, Math.max(1, opts.max || 6));
}

// Detail view fallback: pictures linked from the model card (README.md) when cardData and the file list gave none.
export function hfReadmeImages(readme, repo, opts = {}) {
  const txt = String(readme || "").replace(/^\uFEFF?\s*---\r?\n[\s\S]*?\r?\n---[^\n]*\r?\n?/, "");
  const hits = [];
  for (const m of txt.matchAll(/!\[[^\]]*\]\(\s*<?([^\s)>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g)) hits.push([m.index, m[1]]);
  for (const m of txt.matchAll(/<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi)) hits.push([m.index, m[1]]);
  const found = hits.sort((a, b) => a[0] - b[0]).map((h) => h[1]);
  const seen = new Set(), out = [];
  for (const f of found) {
    const abs = /^(?:https?:)?\/\/huggingface\.co\/([^/]+\/[^/]+)\/(?:resolve|blob)\/[^/]+\/(.+)$/i.exec(f);
    const target = abs ? abs[1] : repo;
    const raw = abs ? abs[2] : f;
    const u = hfImageUrl(target, raw, opts);
    let name = ""; try { name = decodeURIComponent((u.split("/").pop() || "")); } catch { name = u; }
    if (u && !seen.has(u) && !HF_BAD.test(name)) { seen.add(u); out.push(u); }
  }
  return out.slice(0, Math.max(1, opts.max || 6));
}

// ---------- ModelScope (1.7.41) ----------
// ModelScope repo ids look like "owner/name" (letters, digits, ".", "_", "-"; a few names carry "+").
export const MS_REPO = /^[\w.-]{1,100}\/[\w.+-]{1,120}$/;
// Preview pictures come from ModelScope's own image hosts. ModelScope's data sometimes spells the CDN "resouces."
// (a typo that still serves the same pictures). A few older Muse covers sit in one fixed Aliyun OSS bucket.
export const MS_IMG_HOSTS = ["resources.modelscope.cn", "resouces.modelscope.cn", "modelscope.cn", "www.modelscope.cn", "muse-ai.oss-cn-hangzhou.aliyuncs.com"];
export function msImageOk(raw, extraHosts = []) {
  let u; try { u = new URL(String(raw || "")); } catch { return false; }
  const h = u.hostname.toLowerCase();
  if (u.username || u.password) return false;
  if (extraHosts.includes(u.host.toLowerCase())) return u.protocol === "http:" || u.protocol === "https:";
  if (u.protocol !== "https:") return false;
  if (!MS_IMG_HOSTS.includes(h)) return false;
  // modelscope.cn itself is only allowed for repo files (covers stored in the repo), never arbitrary pages.
  if (h === "modelscope.cn" || h === "www.modelscope.cn") return /^\/models\/[^/]+\/[^/]+\/resolve\//.test(u.pathname) || /^\/api\/v1\/models\/[^/]+\/[^/]+\/repo$/.test(u.pathname);
  return true;
}
// One cover URL → a clean https URL on an allowed host ("" when not allowed). The "resouces" typo is rewritten.
export function msCoverUrl(raw, extraHosts = []) {
  let s = String((raw && typeof raw === "object" ? raw.url : raw) || "").trim();
  if (!s || s.length > 2000) return "";
  if (s.startsWith("//")) s = "https:" + s;
  if (s.startsWith("http://")) { try { if (!extraHosts.includes(new URL(s).host.toLowerCase())) s = "https://" + s.slice(7); } catch { return ""; } }
  s = s.replace(/^https:\/\/resouces\.modelscope\.cn\//i, "https://resources.modelscope.cn/");
  return msImageOk(s, extraHosts) ? s : "";
}
// Cover pictures of a ModelScope model (search hit or detail): Muse version covers first, then CoverImages.
export function msCovers(m = {}, extraHosts = [], max = 6) {
  const out = [], seen = new Set();
  const add = (c) => { const u = msCoverUrl(c, extraHosts); if (u && !seen.has(u)) { seen.add(u); out.push(u); } };
  const muse = m && typeof m.MuseInfo === "object" && m.MuseInfo ? m.MuseInfo : {};
  for (const v of Array.isArray(muse.versions) ? muse.versions : []) for (const c of Array.isArray(v?.coverImages) ? v.coverImages : []) add(c);
  for (const c of Array.isArray(m.CoverImages) ? m.CoverImages : []) add(c);
  return out.slice(0, max);
}
// Pictures linked from a ModelScope README (markdown or <img>), resolved against the repo.
export function msReadmeImages(readme, repo, base = "https://www.modelscope.cn", extraHosts = [], max = 6) {
  if (!MS_REPO.test(String(repo || ""))) return [];
  const txt = String(readme || "");
  const hits = [];
  for (const m of txt.matchAll(/!\[[^\]]*\]\(\s*<?([^\s)>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g)) hits.push([m.index, m[1]]);
  for (const m of txt.matchAll(/<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi)) hits.push([m.index, m[1]]);
  const out = [], seen = new Set();
  const root = String(base).replace(/\/+$/, "");
  for (const [, f0] of hits.sort((a, b) => a[0] - b[0])) {
    let f = String(f0 || "").trim();
    const abs = /^(?:https?:)?\/\/(?:www\.)?modelscope\.cn\/(?:models\/)?([^/]+\/[^/]+)\/(?:resolve|file\/view)\/[^/]+\/(.+)$/i.exec(f);
    if (abs) f = root + "/models/" + abs[1] + "/resolve/master/" + abs[2];
    else if (!/^[a-z][a-z0-9+.-]*:/i.test(f) && !f.startsWith("//")) {
      f = f.split(/[?#]/)[0].replace(/^\.\//, "").replace(/^\/+/, "");
      if (!f || /(^|\/)\.\.(\/|$)/.test(f) || f.includes("\\")) continue;
      f = root + "/models/" + repo + "/resolve/master/" + encPath(f);
    }
    if (!/\.(png|jpe?g|webp|gif|avif)(\?|$)/i.test(f)) continue;
    const u = msCoverUrl(f, extraHosts);
    if (u && !seen.has(u) && !HF_BAD.test(u.split("/").pop() || "")) { seen.add(u); out.push(u); }
  }
  return out.slice(0, max);
}

// ---------- forgiving search (2.3.3) ----------
// Shared by list_loras (helper) and the LoRA Library search box (site). Case-, separator- and order-insensitive,
// splits camelCase and letter/digit boundaries, light plural stemming, light typo tolerance, and a partial
// fallback only when no item matches every word. Results are ranked by match quality.
const foldText = (s) => String(s ?? "").normalize("NFKD").replace(/\p{M}+/gu, "").replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2").replace(/(\p{L})(\p{N})/gu, "$1 $2").replace(/(\p{N})(\p{L})/gu, "$1 $2").toLowerCase();
export function searchTokens(s) { return foldText(s).match(/[\p{L}\p{N}]+/gu) || []; }
export function stemToken(w) {
  w = String(w || "");
  if (w.length > 4 && /ies$/.test(w)) return w.slice(0, -3) + "y";
  if (w.length > 4 && /(ches|shes|sses|xes|zes)$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && /s$/.test(w) && !/(ss|us|is)$/.test(w)) return w.slice(0, -1);
  return w;
}
const compactText = (s) => searchTokens(s).join("");
function editDist(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]; let rowMin = i;
    for (let j = 1; j <= b.length; j++) { cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); if (cur[j] < rowMin) rowMin = cur[j]; }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
// How well one query word matches one field: 1 exact word, 0.9 prefix / joined spelling, 0.75 inside a word,
// 0.6 typo, 0.5 joined typo, 0 none.
function tokenInField(qt, f) {
  const qs = stemToken(qt);
  let best = 0;
  for (const t of f.toks) {
    if (t === qt || f.stems.has(t) && stemToken(t) === qs || stemToken(t) === qs) return 1;
  }
  if (qt.length >= 3) {
    for (const t of f.toks) if (t.startsWith(qt) || stemToken(t).startsWith(qs) && qs.length >= 3) { best = Math.max(best, 0.9); break; }
    if (best < 0.9 && qt.length >= 4 && f.compact.includes(qt)) best = 0.9;
    if (best < 0.75 && qt.length >= 4) for (const t of f.toks) if (t.length > qt.length && t.includes(qt)) { best = 0.75; break; }
  } else if (qt.length === 2 && f.compact.includes(qt) && /^\d/.test(qt)) best = Math.max(best, 0.6);
  if (best < 0.6 && qt.length >= 4) {
    const max = qt.length >= 7 ? 2 : 1;
    for (const t of f.toks) {
      if (t.length < 3) continue;
      if (editDist(qt, t, max) <= max || editDist(qs, stemToken(t), max) <= max) { best = 0.6; break; }
      // typo in the prefix ("vaperon" vs "vaporeon…")
      if (t.length > qt.length + 1 && editDist(qt, t.slice(0, qt.length), 1) <= 1 && qt.length >= 5) { best = Math.max(best, 0.5); }
    }
    if (best < 0.5 && qt.length >= 5) {
      // joined spelling with a typo: slide over the compact text
      const c = f.compact;
      for (let i = 0; i + qt.length - 1 <= c.length && best < 0.5; i++) for (const len of [qt.length - 1, qt.length, qt.length + 1]) {
        if (i + len <= c.length && editDist(qt, c.substr(i, len), 1) <= 1) { best = 0.5; break; }
      }
    }
  }
  return best;
}
const mkField = (text, weight, kind) => { const toks = searchTokens(text); return toks.length ? { toks, stems: new Set(toks.map(stemToken)), compact: toks.join(""), weight, kind } : null; };
const trigText = (t) => (Array.isArray(t) ? t : []).map((x) => String(x?.w ?? x ?? "")).join(" ");
// Searchable fields of a LoRA (library item, slim or full) with weights.
export function loraSearchFields(it = {}) {
  const file = String(it.file || "").replace(/\\/g, "/").replace(/\.(safetensors|ckpt|pt|pth|bin|sft|pkl)$/i, "");
  const c = it.civitai || {}, hf = it.hf || {}, info = it.info || {};
  const list = [
    mkField(file.split("/").pop(), 1, "name"), mkField(it.name, 1, "name"),
    mkField(c.name || hf.name || info.modelName, 0.97, "title"), mkField(c.version || info.versionName, 0.8, "title"),
    mkField(file.includes("/") ? file.split("/").slice(0, -1).join(" ") : "", 0.85, "folder"),
    mkField(trigText(it.triggers), 0.9, "trigger"),
    mkField([...(c.tags || []), ...(hf.tags || []), ...(info.tags || []), ...(it.tags || []), ...(it.trainTags || info.trainTags || [])].join(" "), 0.75, "tag"),
    mkField((it.categories || []).join(" "), 0.75, "category"),
    mkField(it.base, 0.7, "base"),
    mkField([it.userDescription, c.description, c.info, hf.description, it.fileDescription, info.description].filter(Boolean).join(" ").slice(0, 4000), 0.6, "description"),
    mkField([it.userAuthor, c.author, hf.author, it.fileAuthor, info.author, it.author].filter(Boolean).join(" "), 0.6, "author"),
  ].filter(Boolean);
  return list;
}
// Score one item against a query. → { score, all, matched, strong } (score 0 = no match)
export function scoreLoraQuery(query, it, fields = null) {
  const qTokens = [...new Set(searchTokens(query))].slice(0, 12);
  if (!qTokens.length) return { score: 1, all: true, matched: 0, strong: 0 };
  const fs = fields || loraSearchFields(it);
  const per = qTokens.map((qt) => { let best = 0, w = 0, kind = ""; for (const f of fs) { const m = tokenInField(qt, f); if (!m) continue; const s = m * f.weight; if (s > best) { best = s; w = m; kind = f.kind; } } return { qt, s: best, m: w, kind }; });
  const matched = per.filter((p) => p.s > 0).length;
  const strong = per.filter((p) => p.m >= 0.75).length;
  const qc = compactText(query), qcs = searchTokens(query).map(stemToken).join("");
  let phrase = 0, namePhrase = 0;
  for (const f of fs) {
    const fc = f.toks.map(stemToken).join("");
    if (fc === qcs || f.compact === qc) { phrase = Math.max(phrase, 1 * f.weight + 0.3); if (f.kind === "name" || f.kind === "title") namePhrase = 2; }
    else if (qc.length >= 3 && (f.compact.includes(qc) || fc.includes(qcs))) { phrase = Math.max(phrase, 0.6 * f.weight); if (f.kind === "name" || f.kind === "title") namePhrase = Math.max(namePhrase, 1); }
  }
  const avg = per.reduce((a, p) => a + p.s, 0) / qTokens.length;
  const all = matched === qTokens.length;
  const score = (all ? 10 : 0) + namePhrase * 2 + phrase + avg * 3 + (strong / qTokens.length);
  return { score: matched ? score : 0, all, matched, strong, n: qTokens.length };
}
// Rank items for a query. Every word must match (any order, any field) when anything does; otherwise the closest
// partial / fuzzy matches (at least half the words, and at least one solid word match) are returned.
// → { items: [{ item, score, all }], mode: "all" | "partial" | "none" | "empty" }
export function searchLoras(items, query) {
  const list = Array.isArray(items) ? items : [];
  if (!searchTokens(query).length) return { items: list.map((item) => ({ item, score: 1, all: true })), mode: "empty" };
  const scored = list.map((item, i) => ({ item, i, ...scoreLoraQuery(query, item) })).filter((x) => x.score > 0);
  const full = scored.filter((x) => x.all);
  let pick, mode;
  if (full.length) { pick = full; mode = "all"; }
  else {
    pick = scored.filter((x) => x.matched * 2 >= x.n && x.strong >= 1);
    if (!pick.length && scored.length) { const top = Math.max(...scored.map((x) => x.score)); pick = scored.filter((x) => x.strong >= 1 && x.score >= top - 0.5); }
    mode = pick.length ? "partial" : "none";
  }
  pick.sort((a, b) => b.score - a.score || a.i - b.i);
  return { items: pick.map(({ item, score, all }) => ({ item, score, all })), mode };
}
// Forgiving category match: case / separator / plural insensitive, partial ("char" → "Character").
export function categoryMatches(categories, want) {
  const w = searchTokens(want).map(stemToken);
  if (!w.length) return true;
  const wc = w.join("");
  return (categories || []).some((c) => {
    const ct = searchTokens(c).map(stemToken), cc = ct.join("");
    if (!cc) return false;
    if (cc === wc || cc.includes(wc) || (cc.length >= 3 && wc.includes(cc))) return true;
    return w.every((t) => ct.some((x) => x === t || (t.length >= 3 && x.startsWith(t)) || (t.length >= 4 && editDist(t, x, 1) <= 1)));
  });
}
// Forgiving base-model match: "sdxl" → "SDXL 1.0", "sd 1.5" → "SD 1.5", "pony" → "Pony". Same family
// (Pony / Illustrious on SDXL) counts as a softer match.
export function baseMatches(itemBase, want) {
  const w = String(want || "").trim();
  if (!w) return "";
  const ib = String(itemBase || "");
  if (!ib) return "";
  const nw = normBase(w), nb = normBase(ib);
  if (nw && nb) { const m = baseMatch(nb, nw); return m === "ok" ? "ok" : m === "soft" ? "soft" : ""; }
  const a = compactText(ib), b = compactText(w);
  if (a && b && (a.includes(b) || b.includes(a))) return "ok";
  return "";
}
