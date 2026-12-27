// LoRA library for the LM Studio Web helper (1.6.0).
//   GET  /api/loras                → library: files in ComfyUI's loras folder + per-file metadata, categories, stacks
//   POST /api/loras/item           → { id, patch } edit categories, trigger words, auto-add, favorite, strengths, base
//   GET  /api/loras/item/<id>      → one LoRA with the full info block (description, all tags, training tags, previews) (1.6.3)
//   POST /api/loras/used           → { files } bump use counts / last used
//   POST /api/loras/rescan | lookup { id } | delete { id } | rename { id, name } (1.7.36) | categories | stacks | config { dir, civitaiKey, hfToken }
//   GET  /api/loras/preview/<id>   → preview image (vault-encrypted at rest; needs the vault session when locked)
//   GET  /api/loras/ckpt?name=     → base model of a checkpoint
//   GET  /api/loras/browse         → search Civitai / Hugging Face (normalised, descriptions as plain text)
//   GET  /api/loras/hf?repo=       → .safetensors files of a Hugging Face repo
//   POST /api/loras/get            → (1.7.5) ONE request: { src, id, versionId?, hfFile?, ckpt?, base?, categories?, clientId? } — the helper resolves, downloads, verifies, files and registers it; progress is pushed on /api/runs/watch
//   POST /api/loras/download       → download a .safetensors into the loras folder (civitai.com / huggingface.co only)
//   GET  /api/loras/jobs, POST /api/loras/jobs/<id>/(cancel|resume|discard)
// Data lives in ~/.lmstudio-agent/loras.json keyed by the file's SHA256 (hashed once, cached by size + mtime).
// The Civitai key / HF token stay in the helper config and are never sent to the browser.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import * as LC from "./lora-core.js";
import { previewWidth, previewQuality, isProgressiveFmt, makePreview } from "./previews.js";

export const STARTER_CATEGORIES = ["Pokemon_anthro", "Pokemon_feral"];
const EXT = /\.(safetensors|sft|pt|ckpt|pth)$/i; // 2.3.3: also .pth / .sft, which ComfyUI lists as LoRAs
const MAX_HEADER = 100 * 1024 * 1024;
const MAX_PREVIEW = 12 * 1024 * 1024;
export const INFO_V = 2; // bumps when the stored info (author, description, tags, preview list) gains fields

// ---------- safetensors ----------
// Reads only the 8-byte length and the JSON header, never the tensors.
export async function readSafetensorsHeader(file) {
  const fh = await fsp.open(file, "r");
  try {
    const b = Buffer.alloc(8);
    const { bytesRead } = await fh.read(b, 0, 8, 0);
    if (bytesRead < 8) throw new Error("Not a safetensors file");
    const n = Number(b.readBigUInt64LE(0));
    const st = await fh.stat();
    if (!n || n > MAX_HEADER || n + 8 > st.size) throw new Error("Not a safetensors file");
    const hb = Buffer.alloc(n);
    await fh.read(hb, 0, n, 8);
    const j = JSON.parse(hb.toString("utf8"));
    const meta = j.__metadata__ && typeof j.__metadata__ === "object" ? j.__metadata__ : {};
    const keys = Object.keys(j).filter((k) => k !== "__metadata__");
    return { meta, keys, headerBytes: n };
  } finally { await fh.close(); }
}
export async function sha256File(file, signal) {
  const h = crypto.createHash("sha256");
  await new Promise((res, rej) => {
    const s = fs.createReadStream(file, { highWaterMark: 4 * 1024 * 1024 });
    const onAbort = () => s.destroy(new Error("aborted"));
    signal?.addEventListener?.("abort", onAbort, { once: true });
    s.on("data", (c) => h.update(c)); s.on("error", rej); s.on("end", res);
  });
  return h.digest("hex");
}

// ---------- plain text from Civitai's HTML ----------
// Like htmlToText, but http(s) links are kept as \u0002href\u0003text\u0004 markers so the site can show them as
// links (anchors only, only http/https). Everything else comes out as plain text: no tags, scripts or styles.
export function htmlToBlocks(html, max = 6000) {
  let s = String(html || "");
  s = s.replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style|iframe|object|embed|svg|math)\b[\s\S]*?<\/\1\s*>/gi, " ").replace(/<(script|style|iframe|object|embed)\b[^>]*>/gi, " ");
  const links = [];
  s = s.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (m, attrs, inner) => {
    const h = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    let href = h ? (h[1] ?? h[2] ?? h[3] ?? "") : "";
    href = href.replace(/&amp;/gi, "&").trim();
    try { const u = new URL(href); href = /^https?:$/.test(u.protocol) ? u.toString() : ""; } catch { href = ""; }
    const text = inner.replace(/<[^>]*>/g, "");
    if (!href) return text;
    const i = links.push({ href, text }) - 1;
    return `\u0002${i}\u0003`;
  });
  s = htmlToText(s, Infinity);
  s = s.replace(/\u0002(\d+)\u0003/g, (m, i) => { const l = links[Number(i)]; return `\u0002${l.href}\u0003${l.text || l.href}\u0004`; });
  return s.length > max ? s.slice(0, max).replace(/\u0002[^\u0004]*$/, "") + "…" : s;
}

// Markdown model cards → the same safe text (+ link markers). Images, HTML and code fences are dropped.
export function mdToBlocks(md, max = 8000) {
  let s = String(md || "").replace(/^\uFEFF?\s*---\r?\n[\s\S]*?\r?\n---[^\n]*\r?\n?/, "");
  s = s.replace(/```[\s\S]*?```/g, " ").replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  const links = [];
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (m, text, href) => { try { const u = new URL(href); if (!/^https?:$/.test(u.protocol)) return text; const i = links.push({ href: u.toString(), text }) - 1; return `\u0002${i}\u0003`; } catch { return text; } });
  s = s.replace(/<[^>]*>/g, " ").replace(/^#{1,6}\s*/gm, "").replace(/(\*\*|__)(.*?)\1/g, "$2").replace(/`([^`]*)`/g, "$1");
  s = htmlToText(s, Infinity);
  s = s.replace(/\u0002(\d+)\u0003/g, (m, i) => { const l = links[Number(i)]; return `\u0002${l.href}\u0003${l.text || l.href}\u0004`; });
  return s.length > max ? s.slice(0, max).replace(/\u0002[^\u0004]*$/, "") + "…" : s;
}

export function htmlToText(html, max = 1200) {
  let s = String(html || "");
  s = s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h\d)>/gi, "\n").replace(/<li[^>]*>/gi, "• ").replace(/<[^>]*>/g, "");
  const ent = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
  s = s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => { if (ent[e.toLowerCase()] != null) return ent[e.toLowerCase()]; if (/^#x/i.test(e)) return String.fromCodePoint(parseInt(e.slice(2), 16) || 32); if (/^#/.test(e)) return String.fromCodePoint(Number(e.slice(1)) || 32); return m; });
  s = s.replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

// ---------- URL safety ----------
function privateHost(h) {
  const host = String(h || "").replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (net.isIP(host) === 4) { const [a, b] = host.split(".").map(Number); return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b < 128) || a >= 224; }
  if (net.isIP(host) === 6) return host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80") || host === "::";
  return false;
}
// The first URL must be civitai.com / huggingface.co (https). Redirects from them may go to their CDNs, but only over
// https and never to localhost / private addresses. extraHosts is for tests (LMW_LORA_TEST_HOSTS).
export function checkDownloadUrl(u, { extraHosts = [], redirect = false } = {}) {
  let url; try { url = new URL(String(u)); } catch { throw new Error("That download link isn't a valid URL."); }
  const test = extraHosts.includes(url.host);
  if (url.protocol !== "https:" && !(test && url.protocol === "http:")) throw new Error("Downloads must use https.");
  if (url.username || url.password) throw new Error("That download link isn't allowed.");
  if (!test && privateHost(url.hostname)) throw new Error("That download link points at a private address.");
  if (!redirect && !test && !LC.hostAllowed(url.hostname)) throw new Error("Only civitai.com and huggingface.co downloads are allowed.");
  return url;
}

// ---------- 1.9.x: auto-route model downloads into the right ComfyUI models/ folder ----------
// A VAE / text encoder / CLIP vision / diffusion model downloaded from the Checkpoints tab must not land in
// models/checkpoints (ComfyUI: "Could not detect model type of: ...Wan2.2_VAE.safetensors").
export const MODEL_SUBDIRS = ["loras", "checkpoints", "vae", "text_encoders", "clip_vision", "diffusion_models"];
export function inferModelSubdir(filename, repoPath = "", kind = "checkpoint") {
  if (kind === "lora") return "loras";
  const fn = String(filename || "").replace(/\\/g, "/").split("/").pop() || "";
  const rp = String(repoPath || filename || "").replace(/\\/g, "/");
  // 2.0.1: ACE-Step 1.5 split files (Comfy-Org/ace_step_1.5_ComfyUI_files). The all-in-one
  // ace_step_1.5_*_aio*.safetensors stays a checkpoint (handled by the default below).
  if (/^acestep[_ .-]?v?1[._-]?5(?:[_ .-]|$)/i.test(fn) && !/(?:^|[_ .-])aio(?:[_ .-]|\.|$)/i.test(fn)) return "diffusion_models";
  if (/^qwen[_ .-]?(?:0[._]6b|1[._]7b|4b)[_ .-]?ace[_ .-]?15/i.test(fn)) return "text_encoders";
  if (/(?:^|\/)vae\//i.test(rp) || /(?:^|[_.\-/ ])vae(?:[_.\-/ ]|\.)|^ae\.(?:safetensors|sft|pt|ckpt)$/i.test(fn)) return "vae";
  if (/(?:^|\/)clip_vision\//i.test(rp) || /clip[_ -]?vision|sigclip[_ -]?vision/i.test(fn)) return "clip_vision";
  if (/(?:^|\/)(?:text_encoders?|clip)\//i.test(rp) || /(?:^|[_.\-/ ])(umt5|t5[_ -]?xxl|clip[_ -]?[lg]|open[_ -]?clip|qwen[_ -]?2\.5[_ -]?vl|llava|text[_ -]?encoder)(?:[_.\-/ ]|\.)/i.test(fn)) return "text_encoders";
  const labeledCkpt = /(?:^|[_.\-/ ])(checkpoints?|all[_ -]?in[_ -]?one|aio)(?:[_.\-/ ]|\.|$)/i.test(fn);
  if (!labeledCkpt) {
    if (/(?:^|\/)(?:diffusion_models|unet|transformer)\//i.test(rp)) return "diffusion_models";
    if (/(?:^|[_.\-/ ])(high[_ -]?noise|low[_ -]?noise|wan2\.[12]|hunyuan[_ -]?video|ltxv?[_ -]|flux1?[_ -](?:dev|schnell|kontext)|dit|unet)(?:[_.\-/ ]|\.)/i.test(fn)) return "diffusion_models";
  }
  return "checkpoints";
}
// Repo-relative path of a download, from an explicit repoPath or from the download URL (HF /resolve/, ModelScope FilePath).
export function repoPathOfUrl(u) {
  try {
    const url = u instanceof URL ? u : new URL(String(u));
    const fp = url.searchParams.get("FilePath"); if (fp) return fp;
    const m = /\/resolve\/[^/]+\/(.+)$/.exec(url.pathname);
    if (m) return decodeURIComponent(m[1]);
  } catch {}
  return "";
}
const isDirSync = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
// models/ root: from the configured checkpoints folder (its parent when it is .../checkpoints), else the ComfyUI root.
export function modelsRootFor(comfyRoot, configuredCkptDir) {
  const ck = configuredCkptDir ? path.resolve(String(configuredCkptDir)) : "";
  if (ck) {
    if (/^checkpoints$/i.test(path.basename(ck))) return path.dirname(ck);
    if (/^models$/i.test(path.basename(path.dirname(ck)))) return path.dirname(ck);
    if (/^models$/i.test(path.basename(ck))) return ck;
    return path.dirname(ck);
  }
  const root = comfyRoot ? path.resolve(String(comfyRoot)) : "";
  if (!root) return "";
  return /^models$/i.test(path.basename(root)) ? root : path.join(root, "models");
}
export function resolveModelDir(comfyRoot, subdir, configuredCkptDir, { create = true } = {}) {
  const models = modelsRootFor(comfyRoot, configuredCkptDir);
  if (!models) throw Object.assign(new Error("The helper couldn't find ComfyUI's models folder."), { status: 409, fix: "folder" });
  let sub = MODEL_SUBDIRS.includes(subdir) ? subdir : "checkpoints";
  if (sub === "text_encoders" && !isDirSync(path.join(models, "text_encoders")) && isDirSync(path.join(models, "clip"))) sub = "clip";
  if (sub === "diffusion_models" && !isDirSync(path.join(models, "diffusion_models")) && isDirSync(path.join(models, "unet"))) sub = "unet";
  const dest = path.resolve(models, sub);
  if (path.dirname(dest) !== path.resolve(models)) throw Object.assign(new Error("That model folder isn't inside ComfyUI's models folder."), { status: 400 });
  if (create) { try { fs.mkdirSync(dest, { recursive: true }); } catch {} }
  return dest;
}

// ---------- retroactive auto-sort of misplaced files in models/checkpoints ----------
const within = (root, p) => { const r = path.resolve(root); const q = path.resolve(p); return q === r || q.startsWith(r.endsWith(path.sep) ? r : r + path.sep); };
function listCkptFilesOnDisk(ckptDir) {
  const out = [];
  const walkDir = (sub, depth) => {
    let ents = []; try { ents = fs.readdirSync(path.join(ckptDir, sub), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith(".")) continue;
      const rel = sub ? path.join(sub, e.name) : e.name;
      if (e.isDirectory() && depth < 6) walkDir(rel, depth + 1);
      else if (e.isFile() && /\.(safetensors|ckpt)$/i.test(e.name)) out.push(rel);
    }
  };
  if (ckptDir) walkDir("", 0);
  return out;
}
// items: relative paths (or { rel | file }) inside ckptDir; omitted = every model file in ckptDir.
export function planCheckpointSort(ckptDir, items) {
  if (!ckptDir) return [];
  const rels = Array.isArray(items) ? items.map((x) => (typeof x === "string" ? x : String(x?.rel || x?.file || ""))).filter(Boolean) : listCkptFilesOnDisk(ckptDir);
  const plan = [];
  for (const rel0 of rels) {
    const rel = String(rel0).replace(/\\/g, "/");
    const full = path.resolve(ckptDir, rel);
    if (!within(ckptDir, full) || full === path.resolve(ckptDir)) continue;
    const name = path.basename(rel);
    const sub = inferModelSubdir(name, rel, "checkpoint");
    if (sub === "checkpoints") continue;
    let destDir = "";
    try { destDir = resolveModelDir("", sub, ckptDir, { create: false }); } catch {}
    if (!destDir || !within(modelsRootFor("", ckptDir), destDir) || path.resolve(destDir) === path.resolve(ckptDir)) continue;
    plan.push({ name: rel, file: name, subdir: path.basename(destDir), destDir, exists: fs.existsSync(path.join(destDir, name)) });
  }
  return plan;
}
async function moveNoOverwrite(src, dest) {
  // link() fails with EEXIST instead of overwriting, so a file that appears meanwhile is never replaced.
  try { await fsp.link(src, dest); await fsp.unlink(src); return; }
  catch (e) { if (e.code === "EEXIST") throw e; }
  await fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
  await fsp.unlink(src);
}
export async function sortMisplacedCheckpoints(ckptDir, { names, dryRun = false } = {}) {
  if (!ckptDir) throw Object.assign(new Error("The helper couldn't find ComfyUI's checkpoints folder. Set it in settings."), { status: 409, fix: "folder" });
  let plan = planCheckpointSort(ckptDir);
  if (Array.isArray(names)) {
    const want = new Set(names.map((n) => String(n || "").replace(/\\/g, "/")));
    plan = plan.filter((x) => want.has(x.name) || (!x.name.includes("/") && want.has(x.file)));
  }
  if (dryRun) return { ok: true, dryRun: true, plan: plan.map(({ name, subdir, exists }) => ({ name, subdir, exists })) };
  const moved = [], skipped = [];
  for (const x of plan) {
    const src = path.resolve(ckptDir, x.name);
    const dest = path.join(x.destDir, x.file);
    if (!within(ckptDir, src) || !within(modelsRootFor("", ckptDir), dest)) { skipped.push({ name: x.name, subdir: x.subdir, reason: "outside the models folder" }); continue; }
    try {
      const st = await fsp.lstat(src);
      if (!st.isFile()) { skipped.push({ name: x.name, subdir: x.subdir, reason: "not a regular file" }); continue; }
    } catch { skipped.push({ name: x.name, subdir: x.subdir, reason: "not found" }); continue; }
    if (fs.existsSync(dest)) { skipped.push({ name: x.name, subdir: x.subdir, reason: "already exists" }); continue; }
    try { await fsp.mkdir(x.destDir, { recursive: true }); } catch {}
    try { await moveNoOverwrite(src, dest); moved.push({ name: x.name, subdir: x.subdir, destDir: x.destDir }); }
    catch (e) { skipped.push({ name: x.name, subdir: x.subdir, reason: e.code === "EEXIST" ? "already exists" : String(e.message || e).slice(0, 160) }); }
  }
  return { ok: true, moved, skipped };
}

export function makeLoras({ cfg, save, dir, vault = null, keepAwake = null, helperInfo = () => undefined, comfyBase = () => "http://127.0.0.1:8188", log = console, fetchImpl = (...a) => fetch(...a), env = process.env, previews = null }) {
  const FILE = path.join(dir, "loras.json");
  const PDIR = path.join(dir, "lora-previews");
  const CIV = (env.LMW_CIVITAI_BASE || "https://civitai.com").replace(/\/+$/, "");
  const HF = (env.LMW_HF_BASE || "https://huggingface.co").replace(/\/+$/, "");
  const hfImgOpts = { base: HF, extraHosts: String(env.LMW_LORA_TEST_HOSTS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean), max: 6 };
  const extraHosts = String(env.LMW_LORA_TEST_HOSTS || "").split(",").map((s) => s.trim()).filter(Boolean);
  let data = load();
  let saveT = null;
  function load() {
    let d = {};
    try { d = JSON.parse(fs.readFileSync(FILE, "utf8")) || {}; } catch {}
    d.v = 1; d.items ||= {}; d.files ||= {}; d.ckptItems ||= {}; d.ckptFiles ||= {}; d.stacks ||= []; d.downloads ||= [];
    if (!Array.isArray(d.categories)) d.categories = [];
    // Starter categories: added once (fresh file or upgrade); deleting one keeps it deleted (d.seeded remembers).
    d.seeded = Array.isArray(d.seeded) ? d.seeded : [];
    let ch = false;
    for (const c of STARTER_CATEGORIES) if (!d.seeded.includes(c)) { if (!d.categories.includes(c)) d.categories.push(c); d.seeded.push(c); ch = true; }
    if (ch) { try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(d, null, 1), { mode: 0o600 }); } catch {} }
    return d;
  }
  function persist(now = false) {
    clearTimeout(saveT);
    const w = () => { try { fs.mkdirSync(dir, { recursive: true }); const tmp = FILE + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(data, null, 1), { mode: 0o600 }); fs.renameSync(tmp, FILE); } catch (e) { log.warn?.("[loras] couldn't save loras.json: " + e.message); } };
    if (now) w(); else saveT = setTimeout(w, 400);
  }
  const conf = () => (cfg.loras ||= {});

  // ---------- the loras folder ----------
  let dirCache = null; // { dir, how, at }
  async function comfyJson(p, timeout = 8000) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeout);
    try { const r = await fetchImpl(comfyBase() + p, { signal: ctrl.signal }); if (!r.ok) throw new Error(String(r.status)); return await r.json(); } finally { clearTimeout(t); }
  }
  function yamlPaths(root, key = "loras") {
    // extra_model_paths.yaml: "<name>:\n  base_path: X\n  <key>: models/<key>" (tiny parser for this shape only)
    const out = [];
    let txt = ""; try { txt = fs.readFileSync(path.join(root, "extra_model_paths.yaml"), "utf8"); } catch { return out; }
    let base = "";
    const re = new RegExp("^\\s+" + key + ":\\s*[|>]?\\s*[\"']?(.*?)[\"']?\\s*$");
    for (const raw of txt.split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, "");
      if (/^\S/.test(line)) base = "";
      const b = /^\s+base_path:\s*["']?(.+?)["']?\s*$/.exec(line); if (b) base = b[1];
      const l = re.exec(line);
      if (l && l[1]) for (const p of l[1].split(/\s+(?=[A-Za-z]:|\/)/)) out.push(path.isAbsolute(p) ? p : path.join(base || root, p));
    }
    return out;
  }
  const yamlLoras = (root) => yamlPaths(root, "loras");
  const yamlCkpts = (root) => yamlPaths(root, "checkpoints");
  async function detectDir(force = false) {
    if (conf().dir) return { dir: path.resolve(conf().dir), how: "set in Settings" };
    if (dirCache && !force && Date.now() - dirCache.at < 120_000) return dirCache;
    const roots = [];
    const pc = cfg.comfyProc || {};
    for (const d of [pc.cwd, pc.launch?.cwd, pc.launch?.dir]) if (typeof d === "string" && d) roots.push(d, path.join(d, "ComfyUI"));
    let names = [];
    try {
      const s = await comfyJson("/system_stats");
      const argv = Array.isArray(s.system?.argv) ? s.system.argv : [];
      const flag = (n) => { const i = argv.findIndex((a) => a === n || a.startsWith(n + "=")); if (i < 0) return ""; return argv[i].includes("=") ? argv[i].split("=").slice(1).join("=") : argv[i + 1] || ""; };
      if (flag("--base-directory")) roots.unshift(flag("--base-directory"));
      const main = argv.find((a) => /main\.py$/i.test(a)); if (main && path.isAbsolute(main)) roots.unshift(path.dirname(main));
    } catch {}
    try { const j = await comfyJson("/models/loras"); if (Array.isArray(j)) names = j; } catch {}
    const home = os.homedir();
    roots.push(path.join(home, "Documents", "ComfyUI"), path.join(home, "ComfyUI"), "C:\\ComfyUI_windows_portable\\ComfyUI", "D:\\ComfyUI_windows_portable\\ComfyUI", path.join(home, "Desktop", "ComfyUI_windows_portable", "ComfyUI"), path.join(home, "Downloads", "ComfyUI_windows_portable", "ComfyUI"));
    const cands = [];
    for (const r of roots) { cands.push({ dir: path.join(r, "models", "loras"), how: "ComfyUI's models/loras" }); for (const y of yamlLoras(r)) cands.push({ dir: y, how: "extra_model_paths.yaml" }); }
    const seen = new Set(); let best = null;
    for (const c of cands) {
      const d = path.resolve(c.dir); if (seen.has(d)) continue; seen.add(d);
      let ok = false; try { ok = fs.statSync(d).isDirectory(); } catch {}
      if (!ok) continue;
      const matched = names.filter((n) => { try { return fs.existsSync(path.join(d, n)); } catch { return false; } }).length;
      if (!best || matched > best.matched) best = { dir: d, how: c.how, matched };
    }
    dirCache = { dir: best?.dir || "", how: best?.how || "", at: Date.now(), comfyNames: names.length };
    return dirCache;
  }
  let ckptDirCache = null;
  async function detectCkptDir(force = false) {
    const custom = conf().ckptDir || cfg.checkpoints?.dir || "";
    if (custom) return { dir: path.resolve(custom), how: "set in Settings" };
    if (ckptDirCache && !force && Date.now() - ckptDirCache.at < 120_000) return ckptDirCache;
    const roots = [];
    const pc = cfg.comfyProc || {};
    for (const d of [pc.cwd, pc.launch?.cwd, pc.launch?.dir]) if (typeof d === "string" && d) roots.push(d, path.join(d, "ComfyUI"));
    let names = [];
    try {
      const s0 = await comfyJson("/system_stats");
      const argv = Array.isArray(s0.system?.argv) ? s0.system.argv : [];
      const flag = (n) => { const i = argv.findIndex((a) => a === n || a.startsWith(n + "=")); if (i < 0) return ""; return argv[i].includes("=") ? argv[i].split("=").slice(1).join("=") : argv[i + 1] || ""; };
      if (flag("--base-directory")) roots.unshift(flag("--base-directory"));
      const main = argv.find((a) => /main\.py$/i.test(a)); if (main && path.isAbsolute(main)) roots.unshift(path.dirname(main));
    } catch {}
    try { const j = await comfyJson("/models/checkpoints"); if (Array.isArray(j)) names = j; } catch {}
    const home = os.homedir();
    roots.push(path.join(home, "Documents", "ComfyUI"), path.join(home, "ComfyUI"), "C:\\ComfyUI_windows_portable\\ComfyUI", "D:\\ComfyUI_windows_portable\\ComfyUI", path.join(home, "Desktop", "ComfyUI_windows_portable", "ComfyUI"), path.join(home, "Downloads", "ComfyUI_windows_portable", "ComfyUI"));
    const cands = [];
    const ld = scan.dir || (await detectDir(force)).dir;
    if (ld) cands.push({ dir: path.join(path.dirname(ld), "checkpoints"), how: "ComfyUI's models/checkpoints" });
    for (const r of roots) { cands.push({ dir: path.join(r, "models", "checkpoints"), how: "ComfyUI's models/checkpoints" }); for (const y of yamlCkpts(r)) cands.push({ dir: y, how: "extra_model_paths.yaml" }); }
    const seen = new Set(); let best = null;
    for (const c of cands) {
      const p = path.resolve(c.dir);
      if (seen.has(p)) continue; seen.add(p);
      let ok = false; try { ok = fs.statSync(p).isDirectory(); } catch {}
      if (!ok) continue;
      let score = 1;
      if (names.length) {
        const files = walk(p).map((f) => f.rel.replace(/\\/g, "/"));
        score += names.filter((n) => files.includes(String(n).replace(/\\/g, "/"))).length * 10;
      }
      if (!best || score > best.score) best = { dir: p, how: c.how, score };
    }
    ckptDirCache = best ? { dir: best.dir, how: best.how, at: Date.now() } : { dir: "", how: "", at: Date.now() };
    return ckptDirCache;
  }
  function inside(root, rel, label = "loras") {
    const f = path.resolve(root, rel);
    if (f !== root && !f.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) throw Object.assign(new Error(`That file isn't in the ${label} folder.`), { status: 400 });
    return f;
  }
  // 2.3.3: follows symlinks (linked LoRA files and linked subfolders, which ComfyUI lists but Dirent.isFile() skips),
  // guards against link loops, and goes 16 folders deep.
  function walk(root, sub = "", out = [], depth = 0, seen = null) {
    if (!seen) { seen = new Set(); try { seen.add(fs.realpathSync(root)); } catch {} }
    let ents = []; try { ents = fs.readdirSync(path.join(root, sub), { withFileTypes: true }); } catch { return out; }
    for (const e of ents) {
      if (e.name.startsWith(".")) continue;
      const rel = sub ? path.join(sub, e.name) : e.name;
      let isDir = e.isDirectory(), isFile = e.isFile();
      if (e.isSymbolicLink()) { try { const st = fs.statSync(path.join(root, rel)); isDir = st.isDirectory(); isFile = st.isFile(); } catch { continue; } }
      if (isDir && depth < 16) {
        let real = ""; try { real = fs.realpathSync(path.join(root, rel)); } catch { continue; }
        if (seen.has(real)) continue;
        seen.add(real);
        walk(root, rel, out, depth + 1, seen);
      } else if (isFile && EXT.test(e.name)) { try { const st = fs.statSync(path.join(root, rel)); out.push({ rel, size: st.size, mtimeMs: Math.round(st.mtimeMs) }); } catch {} }
    }
    return out;
  }

  // ---------- scanning, hashing, metadata ----------
  let scan = { files: [], dir: "", how: "", at: 0 };
  const hashQ = []; let hashing = null; let hashTotal = 0;
  const lookQ = []; let looking = null;
  const full_of = (f) => path.join(scan.dir, f.rel);
  const needsInfoLookup = (it) => !!it.hash && (!it.civitai || (it.civitai.found && it.civitai.infoV !== INFO_V));
  // Backfill (1.6.1): entries saved by 1.6.0 have no author / description / tag list. The header is re-read (header only,
  // no rehash) and Civitai is asked again by the cached hash.
  const bfQ = []; let bfRun = null;
  function backfillLater(hash, full, online) { if (!bfQ.some((x) => x.hash === hash)) bfQ.push({ hash, full, online }); if (bfRun) return; bfRun = (async () => { while (bfQ.length) { const x = bfQ.shift(); const it = data.items[x.hash]; if (!it) continue; if (it.infoV !== INFO_V) await readMeta(it, x.full); if (needsInfoLookup(it) || x.online) queueLookup(x.hash, "backfill"); } })().finally(() => { bfRun = null; }); }
  async function rescan(force = false) {
    const d = await detectDir(force);
    scan = { files: d.dir ? walk(d.dir) : [], dir: d.dir || "", how: d.how || "", at: Date.now() };
    for (const f of scan.files) {
      const c = data.files[f.rel];
      if (c && c.size === f.size && c.mtimeMs === f.mtimeMs && c.hash) {
        const it = ensureItem(c.hash, f);
        if (it.infoV !== INFO_V && /\.safetensors$/i.test(f.rel)) backfillLater(c.hash, full_of(f), false);
        else if (needsInfoLookup(it)) queueLookup(c.hash, "backfill");
        continue;
      }
      if (!hashQ.some((x) => x.rel === f.rel)) { hashQ.push(f); hashTotal++; }
    }
    pumpHash();
    return scan;
  }
  function ensureItem(hash, f) {
    let it = data.items[hash];
    const pend = data.items["f:" + f.rel];
    if (!it) {
      it = data.items[hash] = { hash, addedAt: Date.now(), uses: 0, lastUsed: 0, categories: [], triggers: [], autoAdd: true, favorite: false, strength: 1, clipStrength: 1, base: "", baseSrc: "" , ...(pend || {}), id: undefined };
      delete it.id;
      persist();
    } else if (pend) Object.assign(it, { ...pend, hash, id: undefined }), delete it.id;
    if (pend) { delete data.items["f:" + f.rel]; persist(); }
    it.file = f.rel; it.size = f.size;
    return it;
  }
  async function pumpHash() {
    if (hashing) return;
    hashing = (async () => {
      while (hashQ.length) {
        const f = hashQ.shift();
        const full = path.join(scan.dir, f.rel);
        try {
          const hash = await sha256File(full);
          data.files[f.rel] = { size: f.size, mtimeMs: f.mtimeMs, hash };
          const it = ensureItem(hash, f);
          if (!it.metaAt) await readMeta(it, full);
          persist();
          if (!it.civitai) queueLookup(hash);
        } catch (e) { log.warn?.(`[loras] couldn't hash ${f.rel}: ${e.message}`); }
      }
      hashTotal = 0;
    })().finally(() => { hashing = null; });
  }
  async function readMeta(it, full) {
    it.metaAt = Date.now();
    if (!/\.safetensors$/i.test(full)) return;
    try {
      const { meta, keys } = await readSafetensorsHeader(full);
      it.triggers = LC.mergeWords(it.triggers, LC.triggersFromMeta(meta));
      const b = LC.baseFromMeta(meta, keys);
      if (b && (!it.base || it.baseSrc !== "user")) { it.base = b; it.baseSrc = "file"; }
      if (meta.ss_output_name) it.outputName = String(meta.ss_output_name).slice(0, 120);
      const author = String(meta["modelspec.author"] || meta.ss_author || "").trim().slice(0, 120);
      if (author) it.fileAuthor = author;
      const desc = htmlToText(meta["modelspec.description"] || "", 3000);
      if (desc) it.fileDescription = desc;
      it.trainTags = trainingTags(meta).slice(0, 2000);
      it.infoV = INFO_V;
    } catch (e) { it.metaError = e.message; }
  }
  const lookupWhy = new Map();
  function queueLookup(hash, reason = "") { if (reason) lookupWhy.set(hash, reason); if (!lookQ.includes(hash)) lookQ.push(hash); pumpLook(); }
  async function pumpLook() {
    if (looking) return;
    looking = (async () => { while (lookQ.length) { const h = lookQ.shift(); try { await civitaiLookup(h); emitChange(); } catch (e) { log.warn?.(`[loras] Civitai lookup failed: ${e.message}`); } await new Promise((r) => setTimeout(r, 300)); } })().finally(() => { looking = null; });
  }
  const civHeaders = () => (conf().civitaiKey ? { Authorization: "Bearer " + conf().civitaiKey } : {});
  async function getJson(url, headers = {}, timeout = 15000) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeout);
    try {
      const r = await fetchImpl(url, { headers: { Accept: "application/json", "User-Agent": "lmstudio-web-helper", ...headers }, signal: ctrl.signal });
      const txt = await r.text();
      let j = null; try { j = JSON.parse(txt); } catch {}
      return { status: r.status, ok: r.ok, j, link: r.headers.get("link") || "" };
    } finally { clearTimeout(t); }
  }
  // All tags of a Civitai model, in its order, as plain text.
  const tagList = (tags) => [...new Set((tags || []).map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean).map((t) => htmlToText(String(t), 60)).filter(Boolean))].slice(0, 100);
  async function civitaiLookup(hash) {
    const it = data.items[hash]; if (!it) return null;
    const r = await getJson(`${CIV}/api/v1/model-versions/by-hash/${hash}`, civHeaders());
    if (r.status === 404 || (r.ok && !r.j?.id)) { it.civitai = { found: false, at: Date.now(), infoV: INFO_V }; persist(); return it; }
    if (!r.ok) throw new Error(`Civitai answered ${r.status}`);
    const v = r.j;
    let tags = [], desc = v.description || "", nsfw = !!v.model?.nsfw, creator = v.creator?.username || "";
    if (v.modelId) { try { const m = await getJson(`${CIV}/api/v1/models/${v.modelId}`, civHeaders()); if (m.ok && m.j) { tags = tagList(m.j.tags); desc = m.j.description || desc; nsfw = nsfw || !!m.j.nsfw; creator = creator || m.j.creator?.username || ""; } } catch {} }
    creator = htmlToText(String(creator || ""), 80);
    it.civitai = { found: true, at: Date.now(), infoV: INFO_V, modelId: v.modelId, versionId: v.id, name: htmlToText(String(v.model?.name || ""), 200), version: htmlToText(String(v.name || ""), 120), url: v.modelId ? `https://civitai.com/models/${v.modelId}?modelVersionId=${v.id}` : "", tags, nsfw,
      description: htmlToText(desc, 1500), info: htmlToBlocks(desc, 8000),
      author: creator, authorUrl: creator ? `https://civitai.com/user/${encodeURIComponent(creator)}` : "",
      images: imageList(v.images || []), baseModel: String(v.baseModel || "") };
    it.triggers = LC.mergeWords(it.triggers, (v.trainedWords || []).flatMap((w) => LC.splitWords(w)).map((w) => ({ w, on: true, src: "civitai" })));
    const b = LC.normBase(v.baseModel);
    if (b && it.baseSrc !== "user") { it.base = b; it.baseSrc = "civitai"; }
    if (!it.preview) await savePreviewFrom(it, v.images || []).catch((e) => log.warn?.(`[loras] preview: ${e.message}`));
    await saveExtraPreviews(it, it.civitai.images).catch(() => {});
    persist();
    return it;
  }
  // Up to 6 non-video preview images, SFW first, stored as URLs (served through the helper later, never fetched by the browser).
  function imageList(images) {
    const imgs = (images || []).filter((x) => x && typeof x.url === "string" && (x.type || "image") === "image" && /^https?:\/\//.test(x.url));
    const lvl = (x) => (x.nsfwLevel != null ? Number(x.nsfwLevel) : x.nsfw && x.nsfw !== "None" ? 4 : 1);
    return [...imgs.filter((x) => lvl(x) <= 1), ...imgs.filter((x) => lvl(x) > 1)].slice(0, 6).map((x) => { let u = x.url; if (/image\.civitai\.com/.test(u)) u = u.replace(/\/(width|original)=[^/]*\//, "/width=450/"); return u; });
  }
  // The full training tag list from a safetensors header (kohya ss_tag_frequency), merged over all datasets, most frequent first.
  function trainingTags(meta = {}) {
    let freq = null;
    try { freq = typeof meta.ss_tag_frequency === "string" ? JSON.parse(meta.ss_tag_frequency) : meta.ss_tag_frequency; } catch {}
    if (!freq || typeof freq !== "object") return [];
    const tot = new Map();
    for (const set of Object.values(freq)) if (set && typeof set === "object") for (const [tag, n] of Object.entries(set)) { const t = htmlToText(tag, 120); if (t) tot.set(t, (tot.get(t) || 0) + (Number(n) || 0)); }
    return [...tot.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2000).map(([t, n]) => ({ t, n }));
  }
  function pickImage(images) {
    const imgs = (images || []).filter((x) => x && typeof x.url === "string" && (x.type || "image") === "image");
    const sfw = imgs.find((x) => (x.nsfwLevel != null ? Number(x.nsfwLevel) <= 1 : !x.nsfw || x.nsfw === "None"));
    return sfw || imgs[0] || null;
  }
  // ---------- previews (vault when protection is on, otherwise a private folder under ~/.lmstudio-agent) ----------
  async function fetchImage(u) {
    const url = new URL(u);
    if (url.protocol !== "https:" && !extraHosts.includes(url.host)) throw new Error("preview must be https");
    if (!extraHosts.includes(url.host) && !/(^|\.)civitai\.com$|(^|\.)huggingface\.co$|(^|\.)hf\.co$/i.test(url.hostname) && !LC.msImageOk(url.toString())) throw new Error("preview host not allowed");
    const r = await fetchImpl(url, { headers: { "User-Agent": "lmstudio-web-helper" } });
    if (!r.ok) throw new Error("preview " + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > MAX_PREVIEW) throw new Error("preview too big");
    return buf;
  }
  async function storePreview(it, buf) {
    await dropPreview(it, "");
    if (vault?.active?.()) { const r = await vault.storePrivate(buf, { lora: true }); it.preview = { vault: r.id }; }
    else {
      fs.mkdirSync(PDIR, { recursive: true, mode: 0o700 });
      const f = path.join(PDIR, it.hash + ".img");
      fs.writeFileSync(f, buf, { mode: 0o600 });
      it.preview = { file: it.hash + ".img" };
    }
    persist();
  }
  async function savePreviewFrom(it, images) {
    const im = pickImage(images); if (!im) return;
    let u = im.url;
    if (/image\.civitai\.com/.test(u)) u = u.replace(/\/(width|original)=[^/]*\//, "/width=450/");
    await storePreview(it, await fetchImage(u));
  }
  async function dropPreview(it, sid) {
    const p = it.preview; if (!p) return;
    it.preview = null;
    try { if (p.vault && vault) await vault.deleteItems([p.vault], sid); } catch {}
    try { if (p.file) fs.unlinkSync(path.join(PDIR, path.basename(p.file))); } catch {}
    for (const r of it.more || []) { try { if (r?.vault && vault) await vault.deleteItems([r.vault], sid); } catch {} try { if (r?.file) fs.unlinkSync(path.join(PDIR, path.basename(r.file))); } catch {} }
    it.more = []; it.moreUrls = [];
  }
  const previewCount = (it) => (it.preview ? 1 + (it.more || []).filter(Boolean).length : 0);
  const PVNAME = /^[0-9a-f]{64}(-\d+)?\.img$/;
  async function storeAt(it, buf, slot) {
    // slot 0 = it.preview; slots 1.. = it.more
    const old = slot === 0 ? it.preview : (it.more || [])[slot - 1];
    if (old?.vault && vault) await vault.deleteItems([old.vault], "").catch(() => {});
    if (old?.file) { try { fs.rmSync(path.join(PDIR, path.basename(old.file))); } catch {} }
    let ref;
    if (vault?.active?.()) { const r = await vault.storePrivate(buf, { lora: true }); ref = { vault: r.id }; }
    else {
      fs.mkdirSync(PDIR, { recursive: true, mode: 0o700 });
      const name = `${it.hash}${slot ? "-" + slot : ""}.img`;
      fs.writeFileSync(path.join(PDIR, name), buf, { mode: 0o600 });
      ref = { file: name };
    }
    if (slot === 0) it.preview = ref; else { it.more ||= []; it.more[slot - 1] = ref; }
    persist();
  }
  // Hugging Face: repo owner = author; description from the model card (README.md), stored as sanitised text.
  const hfQ = []; let hfRun = null;
  function hfInfoLater(hash, repo) { hfQ.push({ hash, repo }); if (hfRun) return; hfRun = (async () => { while (hfQ.length) { const x = hfQ.shift(); try { await hfInfo(x.hash, x.repo); } catch {} } })().finally(() => { hfRun = null; }); }
  // 1.7.37: Hugging Face sample pictures are often 0.5–8 MB originals (HF has no thumbnail transform like Civitai's
  // /width=450/). The page asks the helper for a downscaled copy instead: GET /api/loras/hfimg?u=<hf image>&w=450.
  // Only huggingface.co / hf.co image links (or a test host) are fetched, and the small copies live in memory only,
  // so browsing never writes pictures to disk.
  const hfThumb = new Map(); let hfThumbBytes = 0; const HF_THUMB_MAX = 32 << 20;
  function hfThumbPut(k, v) {
    hfThumb.set(k, v); hfThumbBytes += v.body.length;
    while (hfThumbBytes > HF_THUMB_MAX && hfThumb.size) { const [k0, v0] = hfThumb.entries().next().value; hfThumb.delete(k0); hfThumbBytes -= v0.body.length; }
  }
  const sniff = (buf) => (buf[0] === 0x89 ? "image/png" : buf[0] === 0xff ? "image/jpeg" : buf.subarray(0, 3).toString() === "GIF" ? "image/gif" : buf.subarray(8, 12).toString() === "WEBP" ? "image/webp" : "");
  async function hfImage(raw, wq, qq, fmt) {
    let url; try { url = new URL(String(raw || "")); } catch { throw Object.assign(new Error("Bad image link"), { status: 400 }); }
    const testHost = hfImgOpts.extraHosts.includes(url.host.toLowerCase());
    const msImg = LC.msImageOk(url.toString(), hfImgOpts.extraHosts) && (/\.(png|jpe?g|webp|gif|avif)$/i.test(url.pathname) || /^\/api\/v1\/models\/[^/]+\/[^/]+\/repo$/.test(url.pathname));
    if (!msImg && ((url.protocol !== "https:" && !(url.protocol === "http:" && testHost)) || !(LC.hostAllowed(url.hostname, []) || testHost) || url.username || url.password || !/\.(png|jpe?g|webp|gif|avif)$/i.test(url.pathname))) throw Object.assign(new Error("Only Hugging Face or ModelScope image links are allowed."), { status: 400 });
    if (!msImg && /(^|\.)modelscope\.cn$/i.test(url.hostname) && !testHost) throw Object.assign(new Error("Only Hugging Face or ModelScope image links are allowed."), { status: 400 });
    const w = wq ? previewWidth(wq) : 0;
    const quality = previewQuality(qq);
    const progressive = isProgressiveFmt(fmt);
    const key = url.toString() + "|" + w + (qq || progressive ? "|" + quality + "|" + (progressive ? "p" : "b") : "");
    if (hfThumb.has(key)) return hfThumb.get(key);
    const h = { "User-Agent": "lmstudio-web-helper" };
    if (conf().hfToken && /(^|\.)(huggingface\.co|hf\.co)$/i.test(url.hostname) && url.origin === new URL(HF).origin) h.Authorization = "Bearer " + conf().hfToken;
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 25000);
    let buf, mime;
    try {
      const r = await fetchImpl(url, { headers: h, signal: ctrl.signal });
      if (!r.ok) throw Object.assign(new Error("preview " + r.status), { status: 404 });
      buf = Buffer.from(await r.arrayBuffer());
    } finally { clearTimeout(t); }
    if (buf.length > MAX_PREVIEW) throw Object.assign(new Error("preview too big"), { status: 413 });
    mime = sniff(buf);
    if (!mime) throw Object.assign(new Error("not an image"), { status: 415 });
    let out = { body: buf, mime };
    if (w || progressive) { const pv = makePreview(buf, w, quality, { progressive }); if (pv && (progressive || pv.buf.length < buf.length)) out = { body: pv.buf, mime: "image/jpeg" }; }
    hfThumbPut(key, out);
    return out;
  }

  async function hfInfo(hash, repo) {
    const it = data.items[hash] || data.ckptItems[hash]; if (!it) return;
    let readme = "";
    try {
      const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 15000);
      const r = await fetchImpl(`${HF}/${repo}/raw/main/README.md`, { headers: conf().hfToken ? { Authorization: "Bearer " + conf().hfToken } : {}, signal: ctrl.signal });
      clearTimeout(t);
      if (r.ok) readme = await r.text();
    } catch {}
    readme = readme.replace(/^\uFEFF?\s*---\r?\n[\s\S]*?\r?\n---[^\n]*\r?\n?/, ""); // YAML front matter
    const desc = mdToBlocks(readme, 8000);
    it.hf = { ...(it.hf || {}), ...(desc ? { description: desc } : {}), infoV: INFO_V };
    persist();
  }
  async function readRef(ref, sid) {
    if (ref.vault) { const x = await vault.readItem(ref.vault, sid); return { body: x.image, mime: x.meta.mime || "image/jpeg" }; }
    return { body: fs.readFileSync(path.join(PDIR, path.basename(ref.file))), mime: "" };
  }
  async function saveExtraPreviews(it, urls) {
    // images 2..6 of the Civitai list
    const list = (urls || []).slice(1, 6);
    const have = it.moreUrls || [];
    if (JSON.stringify(have) === JSON.stringify(list) && (it.more || []).length === list.length) return;
    for (let i = list.length; i < (it.more || []).length; i++) { const r = it.more[i]; if (r?.vault && vault) await vault.deleteItems([r.vault], "").catch(() => {}); if (r?.file) { try { fs.rmSync(path.join(PDIR, path.basename(r.file))); } catch {} } }
    const next = [];
    for (let i = 0; i < list.length; i++) {
      if (have[i] === list[i] && it.more?.[i]) { next.push(it.more[i]); continue; }
      try { const buf = await fetchImage(list[i]); await storeAt(it, buf, i + 1); next.push(it.more[i]); } catch { next.push(null); }
    }
    const kept = next.map((r, i) => [r, list[i]]).filter(([r]) => r);
    it.more = kept.map(([r]) => r); it.moreUrls = kept.map(([, u]) => u); persist();
  }
  async function readPreviewN(id, n, sid) {
    if (!n) return readPreview(id, sid);
    const it = data.items[id]; const ref = it?.more?.[n - 1];
    if (!ref) throw Object.assign(new Error("No preview"), { status: 404 });
    const r = await readRef(ref, sid);
    const buf = r.body;
    const mime = r.mime || (buf[0] === 0x89 ? "image/png" : buf[0] === 0xff ? "image/jpeg" : buf.subarray(8, 12).toString() === "WEBP" ? "image/webp" : "application/octet-stream");
    return { body: buf, mime };
  }
  async function readPreview(id, sid) {
    const it = data.items[id]; if (!it?.preview) throw Object.assign(new Error("No preview"), { status: 404 });
    const p = it.preview;
    if (p.vault) { const x = await vault.readItem(p.vault, sid); return { body: x.image, mime: x.meta.mime || "image/jpeg" }; }
    if (vault?.active?.()) { await migratePlain(); if (it.preview?.vault) { const x = await vault.readItem(it.preview.vault, sid); return { body: x.image, mime: x.meta.mime || "image/jpeg" }; } }
    const buf = fs.readFileSync(path.join(PDIR, path.basename(p.file)));
    const mime = buf[0] === 0x89 ? "image/png" : buf[0] === 0xff ? "image/jpeg" : buf.subarray(8, 12).toString() === "WEBP" ? "image/webp" : "application/octet-stream";
    return { body: buf, mime };
  }

  // Protection turned on after previews were saved in the plain folder: move them into the vault (needs only the public key).
  let migrating = null;
  function migratePlain() {
    if (!vault?.active?.() || migrating) return migrating || Promise.resolve();
    const todo = [...Object.values(data.items), ...Object.values(data.ckptItems)].filter((it) => it.preview?.file || (it.more || []).some((r) => r?.file));
    if (!todo.length) return Promise.resolve();
    migrating = (async () => {
      for (const it of todo) {
        for (const ref of [it.preview, ...(it.more || [])]) {
          if (!ref?.file) continue;
          const f = path.join(PDIR, path.basename(ref.file));
          try { const buf = fs.readFileSync(f); const r = await vault.storePrivate(buf, { lora: true }); buf.fill(0); if (ref === it.preview) it.preview = { vault: r.id }; else { ref.vault = r.id; delete ref.file; } fs.rmSync(f, { force: true }); } catch (e) { log.warn?.("[loras] couldn't move a preview into the vault: " + e.message); }
        }
      }
      persist();
    })().finally(() => { migrating = null; });
    return migrating;
  }

  // ---------- library API ----------
  // 1.6.3: the library list is slim. Full descriptions, all tags, training tags and the preview list go to
  // GET /api/loras/item/<id>, loaded only when the ⓘ popover or the detail sheet opens. A list of 250 LoRAs with
  // big ss_tag_frequency was ~6 MB, which on a slow link ran past the page's 30 s timeout while the body streamed.
  function view(it, f, full = false) {
    const c = it.civitai || null;
    const info = {
        author: it.userAuthor ?? (c?.author || it.hf?.author || it.fileAuthor || ""), authorSrc: it.userAuthor != null ? "you" : c?.author ? "civitai" : it.hf?.author ? (it.hf.site === "modelscope" ? "modelscope" : "hf") : it.fileAuthor ? "file" : "",
        authorUrl: it.userAuthor != null ? "" : c?.authorUrl || it.hf?.authorUrl || "",
        description: it.userDescription ?? (c?.info || c?.description || it.hf?.description || it.fileDescription || ""), descSrc: it.userDescription != null ? "you" : c?.info || c?.description ? "civitai" : it.hf?.description ? "hf" : it.fileDescription ? "file" : "",
        editedAuthor: it.userAuthor != null, editedDescription: it.userDescription != null,
        modelName: c?.name || it.hf?.name || "", versionName: c?.version || "", url: c?.url || it.hf?.url || "",
        tags: c?.found ? c.tags || [] : it.hf?.tags || [], tagsSrc: c?.found ? "civitai" : it.hf?.tags?.length ? "hf" : "",
        trainTags: it.trainTags || [],
        previews: previewCount(it),
    };
    const allTags = c?.tags || [];
    return {
      id: it.hash || "f:" + f.rel, hash: it.hash || "", file: f.rel, size: f.size, mtime: f.mtimeMs,
      name: path.basename(f.rel).replace(EXT, ""), addedAt: it.addedAt || f.mtimeMs, lastUsed: it.lastUsed || 0, uses: it.uses || 0,
      categories: it.categories || [], triggers: it.triggers || [], autoAdd: it.autoAdd !== false, favorite: !!it.favorite,
      strength: it.strength ?? 1, clipStrength: it.clipStrength ?? it.strength ?? 1, base: it.base || "", baseSrc: it.baseSrc || "",
      civitai: c ? (full
        ? { found: !!c.found, name: c.name || "", version: c.version || "", url: c.url || "", tags: c.tags || [], nsfw: !!c.nsfw, description: c.description || "", baseModel: c.baseModel || "", modelId: c.modelId || null }
        : { found: !!c.found, name: c.name || "", nsfw: !!c.nsfw, tags: allTags.slice(0, 10), modelId: c.modelId || null }) : null,
      preview: !!it.preview, hashing: !it.hash, source: it.source || "",
      // Slim summary for cards (author line) and the popover's instant first paint; the full block only in /item/<id>.
      ...(full ? { info } : { author: info.author, previews: info.previews, trainTagCount: info.trainTags.length, tagCount: info.tags.length }),
    };
  }
  function itemDetail(id) {
    const key = String(id || "");
    const f = scan.files.find((x) => (data.files[x.rel]?.hash || "f:" + x.rel) === key);
    if (!f) throw Object.assign(new Error("That LoRA isn't in the library any more."), { status: 404 });
    const h = data.files[f.rel]?.hash; const it = (h && data.items[h]) || data.items["f:" + f.rel] || {};
    return { ok: true, item: view(h ? { ...it, hash: h } : it, f, true) };
  }
  async function list() {
    if (!scan.at || Date.now() - scan.at > 30_000) await rescan();
    await migratePlain();
    const items = scan.files.map((f) => { const h = data.files[f.rel]?.hash; const it = (h && data.items[h]) || data.items["f:" + f.rel] || {}; return view(h ? { ...it, hash: h } : it, f); });
    return {
      ok: true, helper: helperInfo(), loraDl: true, checkpoints: true, dir: scan.dir, dirHow: scan.how, dirSet: !!conf().dir, ckptDir: ckptScan.dir || conf().ckptDir || "", ckptDirHow: ckptScan.how || "", ckptDirSet: !!conf().ckptDir, items, categories: data.categories, stacks: data.stacks,
      hashing: { pending: hashQ.length + (hashing ? 1 : 0), total: hashTotal }, looking: lookQ.length + (looking ? 1 : 0),
      civitaiKey: !!conf().civitaiKey, hfToken: !!conf().hfToken, msToken: !!conf().msToken, modelscope: true, jobs: jobsView(), vault: !!vault?.active?.(),
    };
  }
  // 2.3.3: the list for list_loras. Every installed LoRA file, with the extra fields the forgiving search looks at
  // (description, tags, training tags, author, folder) that the slim page list leaves out, plus LoRA names ComfyUI
  // itself lists that the folder scan didn't find (another loras folder, e.g. from extra_model_paths.yaml).
  async function comfyLoraNames() {
    try { const j = await comfyJson("/models/loras", 2500); return Array.isArray(j) ? j.map((n) => String(n).replace(/\\/g, "/")) : []; } catch { return []; }
  }
  async function listForTools() {
    const base = await list();
    const items = scan.files.map((f, k) => {
      const h = data.files[f.rel]?.hash; const it = (h && data.items[h]) || data.items["f:" + f.rel] || {};
      const v = base.items[k] || view(h ? { ...it, hash: h } : it, f);
      const c = it.civitai || null;
      return { ...v, file: String(f.rel).split(path.sep).join("/"),
        civitai: c ? { ...(v.civitai || {}), name: c.name || "", version: c.version || "", tags: c.tags || [], description: c.info || c.description || "", author: c.author || "", modelId: c.modelId || null } : v.civitai,
        hf: it.hf ? { name: it.hf.name || "", tags: it.hf.tags || [], description: it.hf.description || "", author: it.hf.author || "" } : undefined,
        trainTags: (it.trainTags || []).slice(0, 60), userDescription: it.userDescription, fileDescription: it.fileDescription, userAuthor: it.userAuthor, fileAuthor: it.fileAuthor };
    });
    const have = new Set(items.map((i) => i.file.toLowerCase()));
    const haveBase = new Map();
    for (const i of items) { const b = i.file.split("/").pop().toLowerCase(); haveBase.set(b, (haveBase.get(b) || 0) + 1); }
    for (const n of await comfyLoraNames()) {
      if (!EXT.test(n) || have.has(n.toLowerCase())) continue;
      // Same file name in a subfolder is the same file when ComfyUI reports it without its folder.
      if (!n.includes("/") && haveBase.get(n.toLowerCase())) continue;
      have.add(n.toLowerCase());
      items.push({ id: "c:" + n, hash: "", file: n, name: n.split("/").pop().replace(EXT, ""), categories: [], triggers: [], base: LC.normBase(LC.baseFromName(n)) || "", civitai: null, favorite: false, strength: 1, clipStrength: 1, comfyOnly: true });
    }
    return { ...base, items };
  }
  const itemFor = (id) => {
    if (data.items[id]) return data.items[id];
    if (String(id).startsWith("f:")) { const rel = String(id).slice(2); if (!scan.files.some((f) => f.rel === rel)) return null; return (data.items[id] ||= { categories: [], triggers: [], autoAdd: true, favorite: false, strength: 1, clipStrength: 1 }); }
    return null;
  };
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? Math.max(-10, Math.min(10, n)) : d; };
  function patch(id, p = {}) {
    const it = itemFor(id); if (!it) throw Object.assign(new Error("That LoRA isn't in the library any more."), { status: 404 });
    if (Array.isArray(p.categories)) { it.categories = [...new Set(p.categories.map((c) => String(c).trim().slice(0, 40)).filter(Boolean))].slice(0, 30); for (const c of it.categories) if (!data.categories.includes(c)) data.categories.push(c); }
    if (Array.isArray(p.triggers)) it.triggers = LC.mergeWords(p.triggers.slice(0, 60).map((x) => ({ w: String(x?.w ?? x).slice(0, 120), on: x?.on !== false, src: x?.src || "user" })));
    if ("autoAdd" in p) it.autoAdd = !!p.autoAdd;
    if ("favorite" in p) it.favorite = !!p.favorite;
    if ("strength" in p) it.strength = num(p.strength, 1);
    if ("clipStrength" in p) it.clipStrength = num(p.clipStrength, 1);
    if ("base" in p) { it.base = LC.normBase(p.base) || ""; it.baseSrc = it.base ? "user" : ""; }
    // User's own author / description (null = go back to what Civitai / the file says)
    if ("author" in p) { if (p.author == null) delete it.userAuthor; else it.userAuthor = htmlToText(String(p.author), 120); }
    if ("description" in p) { if (p.description == null) delete it.userDescription; else it.userDescription = htmlToText(String(p.description), 6000); }
    persist();
    const f = scan.files.find((x) => x.rel === it.file || data.files[x.rel]?.hash === it.hash || "f:" + x.rel === id);
    return f ? view(it, f, true) : null;
  }
  function used(files) {
    for (const name of files || []) {
      const h = data.files[name]?.hash; const it = h && data.items[h];
      if (it) { it.uses = (it.uses || 0) + 1; it.lastUsed = Date.now(); }
    }
    persist();
    return { ok: true };
  }
  function categories(b = {}) {
    if (Array.isArray(b.categories)) data.categories = [...new Set(b.categories.map((c) => String(c).trim().slice(0, 40)).filter(Boolean))].slice(0, 200);
    if (b.rename?.from && b.rename?.to) {
      const from = String(b.rename.from), to = String(b.rename.to).trim().slice(0, 40);
      if (to) { data.categories = [...new Set(data.categories.map((c) => (c === from ? to : c)))]; for (const it of Object.values(data.items)) if (it.categories?.includes(from)) it.categories = [...new Set(it.categories.map((c) => (c === from ? to : c)))]; }
    }
    if (b.remove) { const r = String(b.remove); data.categories = data.categories.filter((c) => c !== r); for (const it of Object.values(data.items)) if (it.categories) it.categories = it.categories.filter((c) => c !== r); }
    if (b.add) { const a = String(b.add).trim().slice(0, 40); if (a && !data.categories.includes(a)) data.categories.push(a); }
    persist();
    return { ok: true, categories: data.categories };
  }
  const cleanStack = (s) => ({
    id: /^[\w-]{4,40}$/.test(String(s?.id || "")) ? String(s.id) : crypto.randomBytes(6).toString("hex"),
    name: String(s?.name || "Stack").trim().slice(0, 60) || "Stack", at: Number(s?.at) || Date.now(),
    loras: (Array.isArray(s?.loras) ? s.loras : []).slice(0, 20).map((l) => ({ name: String(l?.name || "").slice(0, 300), strength: num(l?.strength, 1), clipStrength: num(l?.clipStrength ?? l?.strength, 1) })).filter((l) => l.name),
  });
  // 1.6.7: { op: { add } | { update: { id, ... } } | { remove: id } } changes the rig's own list, so a page with an old
  // copy can't wipe stacks saved elsewhere. A plain { stacks: [...] } (older sites) still replaces the list.
  function stacks(b = {}) {
    const op = b.op && typeof b.op === "object" ? b.op : null;
    if (op) {
      const cur = Array.isArray(data.stacks) ? data.stacks : [];
      if (op.add && typeof op.add === "object") { if (cur.length >= 100) throw Object.assign(new Error("You have 100 stacks already. Delete one first."), { status: 409 }); data.stacks = [...cur, cleanStack({ ...op.add, id: "" })]; }
      else if (op.update && typeof op.update === "object") {
        const i = cur.findIndex((s) => s.id === String(op.update.id || ""));
        if (i < 0) throw Object.assign(new Error("That stack isn't on the rig any more."), { status: 404 });
        const u = op.update, s = cur[i];
        cur[i] = cleanStack({ ...s, ...(typeof u.name === "string" ? { name: u.name } : {}), ...(Array.isArray(u.loras) ? { loras: u.loras } : {}), id: s.id, at: s.at });
        data.stacks = cur;
      } else if (op.remove != null) data.stacks = cur.filter((s) => s.id !== String(op.remove));
      else throw Object.assign(new Error("Unknown stack change"), { status: 400 });
    } else {
      if (!Array.isArray(b.stacks)) throw Object.assign(new Error("stacks must be a list"), { status: 400 });
      data.stacks = b.stacks.slice(0, 100).map(cleanStack);
    }
    persist();
    return { ok: true, stacks: data.stacks };
  }
  async function lookup(id) {
    const it = data.items[id]; if (!it) throw Object.assign(new Error("Wait for this LoRA to finish hashing first."), { status: 409 });
    const f = scan.files.find((x) => data.files[x.rel]?.hash === id);
    if (f) { it.metaAt = 0; await readMeta(it, path.join(scan.dir, f.rel)); }
    try { await civitaiLookup(id); } catch (e) { persist(); throw Object.assign(new Error("Civitai lookup failed: " + e.message), { status: 502 }); }
    return f ? view(it, f, true) : null;
  }
  // ---------- rename (1.7.36) ----------
  // POST /api/loras/rename { id, name } renames the LoRA file in place (same folder, same extension). Metadata is keyed by
  // the file's SHA256, so triggers, categories, strengths, base model, Civitai info and previews stay with it; the hash
  // cache entry, stacks and queued backfills follow the new path.
  const ACTIVE_DL = ["queued", "downloading", "verifying", "paused"];
  function cleanRename(raw, ext) {
    let n = String(raw ?? "").normalize("NFC").trim();
    if (n.toLowerCase().endsWith(ext.toLowerCase())) n = n.slice(0, -ext.length).trim();
    if (!n) throw Object.assign(new Error("Type a new name for the LoRA."), { status: 400 });
    if (/[\\\\/]/.test(n) || n.includes("..") || /^\./.test(n)) throw Object.assign(new Error("The name can't contain / or \\ or .. or start with a dot."), { status: 400 });
    if (/[<>:"|?*\x00-\x1f]/.test(n)) throw Object.assign(new Error('The name can\'t contain any of < > : " | ? *'), { status: 400 });
    if (/[. ]$/.test(n)) throw Object.assign(new Error("The name can't end with a dot or a space."), { status: 400 });
    if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(n)) throw Object.assign(new Error("That name is reserved by Windows."), { status: 400 });
    if ((n + ext).length > 180) throw Object.assign(new Error("That name is too long."), { status: 400 });
    return n;
  }
  const existsNoFollow = async (p) => { try { await fsp.lstat(p); return true; } catch { return false; } };
  let renaming = Promise.resolve();
  function rename(id, name, file = "") {
    const run = renaming.catch(() => {}).then(() => renameNow(String(id || ""), name, String(file || "")));
    renaming = run;
    return run;
  }
  async function renameNow(id, rawName, wantFile = "") {
    if (!scan.at || !scan.dir) await rescan();
    const idOf = (x) => data.files[x.rel]?.hash || "f:" + x.rel;
    const sl = (v) => String(v || "").replace(/\\/g, "/");
    // Two identical copies share a hash (= id); the page also sends the file path so the right copy is renamed.
    const f = (wantFile && scan.files.find((x) => sl(x.rel) === sl(wantFile) && idOf(x) === id)) || scan.files.find((x) => idOf(x) === id);
    if (!f || !scan.dir) throw Object.assign(new Error("That LoRA file wasn't found."), { status: 404 });
    const oldFull = inside(scan.dir, f.rel);
    const oldBase = path.basename(f.rel);
    const ext = (EXT.exec(oldBase) || [".safetensors"])[0];
    const stem = cleanRename(rawName, ext);
    const newBase = stem + ext;
    if (newBase === oldBase) throw Object.assign(new Error("That's already this LoRA's name."), { status: 400 });
    const sub = path.dirname(f.rel);
    const newRel = sub === "." ? newBase : path.join(sub, newBase);
    const newFull = inside(scan.dir, newRel);
    if (path.dirname(newFull) !== path.dirname(oldFull)) throw Object.assign(new Error("That name isn't allowed."), { status: 400 });
    let ost = null; try { ost = await fsp.stat(oldFull); } catch {}
    if (!ost || !ost.isFile()) throw Object.assign(new Error("That LoRA file wasn't found."), { status: 404 });
    const caseOnly = newBase.toLowerCase() === oldBase.toLowerCase();
    const dir = path.dirname(oldFull);
    const dirents = await fsp.readdir(dir).catch(() => []);
    const clash = dirents.find((n) => n.toLowerCase() === newBase.toLowerCase() && !(caseOnly && n === oldBase));
    if (clash || (!caseOnly && (await existsNoFollow(newFull)))) throw Object.assign(new Error(`There's already a file called ${clash || newBase} in that folder.`), { status: 409 });
    if ([...jobs.values()].some((j) => ACTIVE_DL.includes(j.state) && String(j.fileName || "").toLowerCase() === newBase.toLowerCase())) throw Object.assign(new Error(`${newBase} is being downloaded right now.`), { status: 409 });
    // Sidecar files some tools keep next to a LoRA (preview images, info json, notes) follow it.
    const oldStem = oldBase.slice(0, -ext.length);
    const sideSuffix = (n) => {
      if (n.length <= oldStem.length + 1 || n.slice(0, oldStem.length + 1) !== oldStem + ".") return null;
      const s = n.slice(oldStem.length);
      return /^(\.preview)?\.(png|jpe?g|webp|gif|json|txt|info|yaml|yml|toml)$/i.test(s) || /^\.metadata\.json$/i.test(s) ? s : null;
    };
    const sides = [];
    for (const n of dirents) {
      const s = sideSuffix(n); if (!s) continue;
      const target = stem + s;
      if (dirents.some((m) => m.toLowerCase() === target.toLowerCase() && !(caseOnly && m === n))) continue; // never overwrite
      sides.push({ from: path.join(dir, n), to: path.join(dir, target), n });
    }
    const move = async (from, to) => {
      if (from.toLowerCase() === to.toLowerCase()) {
        const tmp = from + ".lmw-rename-" + crypto.randomBytes(4).toString("hex");
        await fsp.rename(from, tmp);
        try { await fsp.rename(tmp, to); } catch (e) { await fsp.rename(tmp, from).catch(() => {}); throw e; }
      } else await fsp.rename(from, to);
    };
    try { await move(oldFull, newFull); }
    catch (e) {
      if (e.code === "ENOENT") throw Object.assign(new Error("That LoRA file wasn't found."), { status: 404 });
      if (["EBUSY", "EPERM", "EACCES", "EXDEV"].includes(e.code)) throw Object.assign(new Error("The file couldn't be renamed (it may be in use, or the folder isn't writable)."), { status: 409 });
      throw e;
    }
    let movedSides = 0;
    for (const s of sides) { try { if (s.from.toLowerCase() === s.to.toLowerCase() || !(await existsNoFollow(s.to))) { await move(s.from, s.to); movedSides++; } } catch (e) { log.warn?.(`[loras] couldn't rename a sidecar file: ${e.message}`); } }
    const cached = data.files[f.rel];
    let st = null; try { st = fs.statSync(newFull); } catch {}
    delete data.files[f.rel];
    if (cached) data.files[newRel] = { ...cached, ...(st ? { size: st.size, mtimeMs: Math.round(st.mtimeMs) } : {}) };
    const pend = data.items["f:" + f.rel];
    if (pend) { delete data.items["f:" + f.rel]; data.items["f:" + newRel] = pend; }
    for (const it of Object.values(data.items)) if (it && it.file === f.rel) it.file = newRel;
    const slash = (x) => String(x || "").replace(/\\/g, "/");
    const newSlash = newRel.split(path.sep).join("/");
    for (const s of data.stacks || []) for (const l of s.loras || []) if (slash(l.name) === slash(f.rel)) l.name = String(l.name).includes("\\") ? newRel : newSlash;
    for (const x of bfQ) if (x.full === oldFull) x.full = newFull;
    for (const x of hashQ) if (x.rel === f.rel) x.rel = newRel;
    const oldSlash = f.rel.split(path.sep).join("/");
    f.rel = newRel;
    if (st) { f.size = st.size; f.mtimeMs = Math.round(st.mtimeMs); }
    persist(true);
    emitChange();
    const h = data.files[newRel]?.hash;
    const it = (h && data.items[h]) || data.items["f:" + newRel] || {};
    log.info?.("[loras] renamed a LoRA file" + (movedSides ? ` (+${movedSides} sidecar)` : ""));
    return { ok: true, from: oldSlash, file: newSlash, sidecars: movedSides, item: view(h ? { ...it, hash: h } : it, f, true), stacks: data.stacks };
  }

  async function remove(id, sid) {
    const f = scan.files.find((x) => data.files[x.rel]?.hash === id || "f:" + x.rel === id);
    if (!f || !scan.dir) throw Object.assign(new Error("That LoRA file wasn't found."), { status: 404 });
    const full = inside(scan.dir, f.rel);
    await fsp.unlink(full);
    const it = data.items[id];
    if (it) { await dropPreview(it, sid); delete data.items[id]; }
    delete data.files[f.rel];
    for (const s of data.stacks) s.loras = s.loras.filter((l) => l.name !== f.rel);
    scan.files = scan.files.filter((x) => x !== f);
    persist(true);
    return { ok: true };
  }
  async function setConfig(b = {}) {
    const c = conf();
    if ("dir" in b) {
      const d = String(b.dir || "").trim();
      if (d) { let ok = false; try { ok = fs.statSync(path.resolve(d)).isDirectory(); } catch {} if (!ok) throw Object.assign(new Error("That folder doesn't exist on the PC."), { status: 400 }); c.dir = path.resolve(d); }
      else delete c.dir;
      dirCache = null; ckptDirCache = null;
    }
    if ("ckptDir" in b) {
      const d = String(b.ckptDir || "").trim();
      if (d) { let ok = false; try { ok = fs.statSync(path.resolve(d)).isDirectory(); } catch {} if (!ok) throw Object.assign(new Error("That checkpoints folder doesn't exist on the PC."), { status: 400 }); c.ckptDir = path.resolve(d); }
      else delete c.ckptDir;
      ckptDirCache = null;
    }
    if ("civitaiKey" in b) { const k = String(b.civitaiKey || "").trim(); if (k && !/^[\w-]{10,200}$/.test(k)) throw Object.assign(new Error("That doesn't look like a Civitai API key."), { status: 400 }); if (k) c.civitaiKey = k; else delete c.civitaiKey; }
    if ("msToken" in b) { const k = String(b.msToken || "").trim(); if (k && !/^[\x21-\x7e]{8,300}$/.test(k)) throw Object.assign(new Error("That doesn't look like a ModelScope token."), { status: 400 }); if (k) c.msToken = k; else delete c.msToken; }
    if ("hfToken" in b) { const k = String(b.hfToken || "").trim(); if (k && !/^hf_[\w]{10,200}$/.test(k)) throw Object.assign(new Error("Hugging Face tokens start with hf_."), { status: 400 }); if (k) c.hfToken = k; else delete c.hfToken; }
    save();
    await rescan(true);
    await rescanCkpts(true).catch(() => {});
    return list();
  }
  async function ckptBase(name) {
    const n = String(name || "");
    const guess = LC.baseFromName(n);
    const d = scan.dir || (await detectDir()).dir;
    if (!d || !n) return { base: guess, src: guess ? "name" : "" };
    data.ckpts ||= {};
    for (const root of [path.join(path.dirname(d), "checkpoints"), path.join(path.dirname(d), "unet"), path.join(path.dirname(d), "diffusion_models")]) {
      let f; try { f = inside(root, n); } catch { continue; }
      let st; try { st = fs.statSync(f); } catch { continue; }
      const k = `${n}|${st.size}|${Math.round(st.mtimeMs)}`;
      if (data.ckpts[k]) return data.ckpts[k];
      let r = { base: guess, src: guess ? "name" : "" };
      if (/\.safetensors$/i.test(f)) { try { const h = await readSafetensorsHeader(f); const b = LC.baseFromMeta(h.meta, h.keys); const nb = LC.normBase(guess); if (b) r = { base: ["Pony", "Illustrious", "NoobAI"].includes(nb) && LC.familyOf(b) === "sdxl" ? nb : b, src: "file" }; } catch {} }
      data.ckpts[k] = r; persist();
      return r;
    }
    return { base: guess, src: guess ? "name" : "" };
  }


  // ---------- Checkpoints library (1.7.40) ----------
  let ckptScan = { files: [], dir: "", how: "", at: 0 };
  const slPath = (v) => String(v || "").replace(/\\/g, "/");
  const installedCkptHashes = () => new Set(ckptScan.files.map((f) => String(data.ckptFiles[f.rel]?.hash || "").toLowerCase()).filter(Boolean));
  const installedCkptNames = () => new Set(ckptScan.files.map((f) => path.basename(f.rel).toLowerCase()));
  function sidecarPreviewOf(root, rel) {
    if (!root || !rel) return "";
    const full = inside(root, rel, "checkpoints");
    const stem = full.replace(EXT, "");
    for (const sfx of [".preview.png", ".preview.jpg", ".preview.jpeg", ".preview.webp", ".png", ".jpg", ".jpeg", ".webp"]) {
      const cand = stem + sfx;
      try { if (fs.statSync(cand).isFile()) return cand; } catch {}
    }
    return "";
  }
  function ckptItemFor(f) {
    const cf = data.ckptFiles[f.rel] || {};
    const h = cf.hash || "";
    const key = h || "c:" + slPath(f.rel);
    return { key, hash: h, it: (h && data.ckptItems[h]) || data.ckptItems["c:" + slPath(f.rel)] || {}, cf };
  }
  async function rescanCkpts(force = false) {
    const d = await detectCkptDir(force);
    ckptScan = { files: d.dir ? walk(d.dir) : [], dir: d.dir || "", how: d.how || "", at: Date.now() };
    let changed = false;
    for (const f of ckptScan.files) {
      const prev = data.ckptFiles[f.rel];
      if (prev && prev.size === f.size && prev.mtimeMs === f.mtimeMs && prev.metaRead) continue;
      const full = path.join(ckptScan.dir, f.rel);
      const guess = LC.baseFromName(f.rel);
      let base = guess, baseSrc = guess ? "name" : "", fileAuthor = "", fileDescription = "";
      if (/\.safetensors$/i.test(f.rel)) {
        try {
          const { meta, keys } = await readSafetensorsHeader(full);
          const b = LC.baseFromMeta(meta, keys);
          const nb = LC.normBase(guess);
          if (b) { base = ["Pony", "Illustrious", "NoobAI"].includes(nb) && LC.familyOf(b) === "sdxl" ? nb : b; baseSrc = "file"; }
          fileAuthor = String(meta["modelspec.author"] || meta.ss_author || "").trim().slice(0, 120);
          fileDescription = htmlToText(meta["modelspec.description"] || "", 3000);
        } catch {}
      }
      data.ckptFiles[f.rel] = { ...(prev || {}), size: f.size, mtimeMs: f.mtimeMs, base, baseSrc, ...(fileAuthor ? { fileAuthor } : {}), ...(fileDescription ? { fileDescription } : {}), metaRead: true };
      changed = true;
    }
    if (changed) persist();
    return ckptScan;
  }
  function ckptView(it, f, full = false) {
    const cf = data.ckptFiles[f.rel] || {};
    const hash = it.hash || cf.hash || "";
    const id = hash || "c:" + slPath(f.rel);
    const name = path.basename(f.rel).replace(EXT, "");
    const civ = it.civitai?.found ? it.civitai : null;
    const hf = it.hf || null;
    const side = ckptScan.dir ? sidecarPreviewOf(ckptScan.dir, f.rel) : "";
    const pCount = it.preview ? previewCount(it) : side ? 1 : 0;
    const base = it.base || cf.base || LC.baseFromName(f.rel) || "";
    const baseSrc = it.base ? (it.baseSrc || "") : (cf.baseSrc || (base ? "name" : ""));
    const author = it.userAuthor || civ?.author || hf?.author || cf.fileAuthor || "";
    const authorUrl = civ?.authorUrl || hf?.authorUrl || "";
    const url = civ?.url || hf?.url || "";
    const desc = it.userDescription || civ?.info || civ?.description || hf?.description || cf.fileDescription || "";
    const tags = civ?.tags || hf?.tags || [];
    const baseObj = {
      id, kind: "checkpoint", file: slPath(f.rel), name, size: f.size, mtimeMs: f.mtimeMs,
      base, baseSrc, hash, addedAt: it.addedAt || f.mtimeMs || 0, source: it.source || "",
      preview: pCount > 0, previews: pCount, author, url,
      civitai: civ ? { found: true, name: civ.name, version: civ.version, url: civ.url, nsfw: !!civ.nsfw } : it.civitai ? { found: false } : null,
      hf: hf ? { name: hf.name, url: hf.url, author: hf.author } : null,
    };
    if (!full) return baseObj;
    return {
      ...baseObj,
      info: {
        modelName: civ?.name || hf?.name || name, versionName: civ?.version || "",
        author, authorUrl, authorSrc: civ?.author ? "civitai" : hf?.author ? (hf.site === "modelscope" ? "modelscope" : "hf") : cf.fileAuthor ? "file" : "",
        description: desc, descSrc: civ?.info || civ?.description ? "civitai" : hf?.description ? "hf" : cf.fileDescription ? "file" : "",
        tags, tagsSrc: civ?.tags?.length ? "civitai" : hf?.tags?.length ? "hf" : "",
        previews: pCount, url,
      },
    };
  }
  async function listCkpts() {
    if (!ckptScan.at || Date.now() - ckptScan.at > 30_000) await rescanCkpts();
    await migratePlain();
    const items = ckptScan.files.map((f) => {
      const { it, hash } = ckptItemFor(f);
      const v = ckptView(hash ? { ...it, hash } : it, f);
      const sug = inferModelSubdir(path.basename(f.rel), slPath(f.rel), "checkpoint");
      if (sug !== "checkpoints") v.suggestedSubdir = sug;
      return v;
    });
    return { ok: true, dir: ckptScan.dir, dirHow: ckptScan.how, dirSet: !!conf().ckptDir, items, jobs: jobsView() };
  }
  function findCkptFile(id, wantFile = "") {
    const idStr = String(id || "");
    const sl = slPath(wantFile);
    if (sl) {
      const hit = ckptScan.files.find((x) => slPath(x.rel) === sl);
      if (hit) return hit;
    }
    return ckptScan.files.find((x) => data.ckptFiles[x.rel]?.hash === idStr || "c:" + slPath(x.rel) === idStr || slPath(x.rel) === idStr) || null;
  }
  async function ckptItemDetail(id) {
    if (!ckptScan.at) await rescanCkpts();
    const f = findCkptFile(id);
    if (!f) throw Object.assign(new Error("That checkpoint wasn't found."), { status: 404 });
    const { it, hash } = ckptItemFor(f);
    return { ok: true, item: ckptView(hash ? { ...it, hash } : it, f, true) };
  }
  function ckptItemViewByHash(h) {
    const f = ckptScan.files.find((x) => data.ckptFiles[x.rel]?.hash === h);
    const it = data.ckptItems[h];
    return f && it ? ckptView({ ...it, hash: h }, f) : null;
  }
  async function readCkptPreviewN(id, n, sid) {
    if (!ckptScan.at) await rescanCkpts();
    const f = findCkptFile(id);
    const it = data.ckptItems[id] || (f ? ckptItemFor(f).it : null);
    if (it?.preview) {
      if (!n) {
        const p = it.preview;
        if (p.vault) { const x = await vault.readItem(p.vault, sid); return { body: x.image, mime: x.meta.mime || "image/jpeg" }; }
        if (vault?.active?.()) { await migratePlain(); if (it.preview?.vault) { const x = await vault.readItem(it.preview.vault, sid); return { body: x.image, mime: x.meta.mime || "image/jpeg" }; } }
        const buf = fs.readFileSync(path.join(PDIR, path.basename(p.file)));
        const mime = sniff(buf) || "application/octet-stream";
        return { body: buf, mime };
      }
      const ref = it.more?.[n - 1];
      if (!ref) throw Object.assign(new Error("No preview"), { status: 404 });
      const r = await readRef(ref, sid);
      return { body: r.body, mime: r.mime || sniff(r.body) || "application/octet-stream" };
    }
    if (!n && f && ckptScan.dir) {
      const side = sidecarPreviewOf(ckptScan.dir, f.rel);
      if (side) {
        const st = fs.statSync(side);
        if (st.size > MAX_PREVIEW) throw Object.assign(new Error("preview too big"), { status: 413 });
        const buf = fs.readFileSync(side);
        const mime = sniff(buf);
        if (!mime) throw Object.assign(new Error("not an image"), { status: 415 });
        return { body: buf, mime };
      }
    }
    throw Object.assign(new Error("No preview"), { status: 404 });
  }
  async function renameCkpt(id, rawName, wantFile = "") {
    if (!ckptScan.at || !ckptScan.dir) await rescanCkpts();
    const f = findCkptFile(id, wantFile);
    if (!f || !ckptScan.dir) throw Object.assign(new Error("That checkpoint file wasn't found."), { status: 404 });
    const oldFull = inside(ckptScan.dir, f.rel, "checkpoints");
    const oldBase = path.basename(f.rel);
    const ext = (EXT.exec(oldBase) || [".safetensors"])[0];
    const stem = cleanRename(rawName, ext);
    const newBase = stem + ext;
    if (newBase === oldBase) throw Object.assign(new Error("That's already this checkpoint's name."), { status: 400 });
    const sub = path.dirname(f.rel);
    const newRel = sub === "." ? newBase : path.join(sub, newBase);
    const newFull = inside(ckptScan.dir, newRel, "checkpoints");
    if (path.dirname(newFull) !== path.dirname(oldFull)) throw Object.assign(new Error("That name isn't allowed."), { status: 400 });
    if ([...jobs.values()].some((j) => ACTIVE_DL.includes(j.state) && j.kind === "checkpoint" && [oldBase.toLowerCase(), newBase.toLowerCase()].includes(j.fileName.toLowerCase()))) {
      throw Object.assign(new Error("Wait for that checkpoint's download to finish before renaming it."), { status: 409 });
    }
    const caseOnly = oldBase.toLowerCase() === newBase.toLowerCase();
    if (!caseOnly && await existsNoFollow(newFull)) throw Object.assign(new Error(`A checkpoint named "${newBase}" already exists in that folder.`), { status: 409 });
    await fsp.rename(oldFull, newFull);
    // Move matching sidecar files (preview images, .civitai.info, .json)
    const oldStem = oldFull.slice(0, -ext.length), newStem = newFull.slice(0, -ext.length);
    for (const sfx of [".preview.png", ".preview.jpg", ".preview.jpeg", ".preview.webp", ".png", ".jpg", ".jpeg", ".webp", ".civitai.info", ".json", ".txt"]) {
      const a = oldStem + sfx, b = newStem + sfx;
      if (await existsNoFollow(a) && !(await existsNoFollow(b))) { try { await fsp.rename(a, b); } catch {} }
    }
    const oldRel = f.rel;
    const oldCf = data.ckptFiles[oldRel];
    if (oldCf) { data.ckptFiles[newRel] = oldCf; delete data.ckptFiles[oldRel]; }
    const oldKey = "c:" + slPath(oldRel), newKey = "c:" + slPath(newRel);
    if (data.ckptItems[oldKey]) { data.ckptItems[newKey] = { ...data.ckptItems[oldKey], file: newRel }; delete data.ckptItems[oldKey]; }
    if (oldCf?.hash && data.ckptItems[oldCf.hash]) data.ckptItems[oldCf.hash].file = newRel;
    f.rel = newRel;
    persist(true); emitChange();
    const { it, hash } = ckptItemFor(f);
    return { ok: true, from: slPath(oldRel), file: slPath(newRel), item: ckptView(hash ? { ...it, hash } : it, f, true) };
  }
  async function removeCkpt(id, sid, wantFile = "") {
    if (!ckptScan.at || !ckptScan.dir) await rescanCkpts();
    const f = findCkptFile(id, wantFile);
    if (!f || !ckptScan.dir) throw Object.assign(new Error("That checkpoint file wasn't found."), { status: 404 });
    const oldBase = path.basename(f.rel);
    if ([...jobs.values()].some((j) => ACTIVE_DL.includes(j.state) && j.kind === "checkpoint" && j.fileName.toLowerCase() === oldBase.toLowerCase())) {
      throw Object.assign(new Error("Cancel this checkpoint's download before deleting it."), { status: 409 });
    }
    const full = inside(ckptScan.dir, f.rel, "checkpoints");
    await fsp.unlink(full);
    const { key, it } = ckptItemFor(f);
    if (it && data.ckptItems[key]) { await dropPreview(data.ckptItems[key], sid); delete data.ckptItems[key]; }
    delete data.ckptFiles[f.rel];
    ckptScan.files = ckptScan.files.filter((x) => x !== f);
    persist(true); emitChange();
    return { ok: true };
  }
  async function lookupCkpt(id, wantFile = "") {
    if (!ckptScan.at || !ckptScan.dir) await rescanCkpts();
    const f = findCkptFile(id, wantFile);
    if (!f || !ckptScan.dir) throw Object.assign(new Error("That checkpoint file wasn't found."), { status: 404 });
    const full = inside(ckptScan.dir, f.rel, "checkpoints");
    const cf = (data.ckptFiles[f.rel] ||= { size: f.size, mtimeMs: f.mtimeMs });
    if (!cf.hash) cf.hash = await sha256File(full);
    const hash = cf.hash;
    const oldKey = "c:" + slPath(f.rel);
    const it = (data.ckptItems[hash] ||= { ...(data.ckptItems[oldKey] || {}), hash, file: f.rel, addedAt: Date.now() });
    if (data.ckptItems[oldKey]) delete data.ckptItems[oldKey];
    const r = await getJson(`${CIV}/api/v1/model-versions/by-hash/${hash}`, civHeaders());
    if (r.status === 404 || (r.ok && !r.j?.id)) { it.civitai = { found: false, at: Date.now(), infoV: INFO_V }; persist(); return ckptView(it, f, true); }
    if (!r.ok) throw Object.assign(new Error(`Civitai answered ${r.status}`), { status: 502 });
    const v = r.j;
    let tags = [], desc = v.description || "", nsfw = !!v.model?.nsfw, creator = v.creator?.username || "";
    if (v.modelId) { try { const m = await getJson(`${CIV}/api/v1/models/${v.modelId}`, civHeaders()); if (m.ok && m.j) { tags = tagList(m.j.tags); desc = m.j.description || desc; nsfw = nsfw || !!m.j.nsfw; creator = creator || m.j.creator?.username || ""; } } catch {} }
    creator = htmlToText(String(creator || ""), 80);
    it.civitai = { found: true, at: Date.now(), infoV: INFO_V, modelId: v.modelId, versionId: v.id, name: htmlToText(String(v.model?.name || ""), 200), version: htmlToText(String(v.name || ""), 120), url: v.modelId ? `https://civitai.com/models/${v.modelId}?modelVersionId=${v.id}` : "", tags, nsfw, description: htmlToText(desc, 1500), info: htmlToBlocks(desc, 8000), author: creator, authorUrl: creator ? `https://civitai.com/user/${encodeURIComponent(creator)}` : "", images: imageList(v.images || []), baseModel: String(v.baseModel || "") };
    const b = LC.normBase(v.baseModel);
    if (b) { it.base = b; it.baseSrc = "civitai"; }
    if (!it.preview) await savePreviewFrom(it, v.images || []).catch(() => {});
    await saveExtraPreviews(it, it.civitai.images).catch(() => {});
    persist();
    return ckptView(it, f, true);
  }

  // ---------- Browse ----------
  const CIV_SORT = { rated: "Highest Rated", likes: "Most Liked", downloads: "Most Downloaded", newest: "Newest" };
  const CIV_BASES = { "SD 1.5": "SD 1.5", SDXL: "SDXL 1.0", Pony: "Pony", Illustrious: "Illustrious", NoobAI: "NoobAI", Flux: "Flux.1 D", "SD 3.5": "SD 3.5", "SD 3": "SD 3", "SD 2.x": "SD 2.1" };
  const installedHashes = () => new Set(scan.files.map((f) => String(data.files[f.rel]?.hash || "").toLowerCase()).filter(Boolean));
  function civFile(f, kind = "lora") {
    const nm = String(f.name || "");
    const ok = kind === "checkpoint" ? /\.(safetensors|ckpt)$/i.test(nm) : /\.safetensors$/i.test(nm);
    return { id: f.id, name: nm, size: Math.round((Number(f.sizeKB) || 0) * 1024), sha256: String(f.hashes?.SHA256 || "").toLowerCase(), url: String(f.downloadUrl || ""), primary: !!f.primary, ok, ...(kind === "checkpoint" ? { targetSubdir: inferModelSubdir(nm, "", kind) } : {}) };
  }

  // ---------- ModelScope (1.7.41) ----------
  // Public ModelScope endpoints, no login needed for public repos:
  //   search   PUT  /api/v1/dolphin/models   { PageSize, PageNumber, SortBy, Name, Criterion: [aigc_type = LoRA | Checkpoint] }
  //   detail   GET  /api/v1/models/<owner>/<name>                 (README, Muse covers, base model, trigger words)
  //   files    GET  /api/v1/models/<owner>/<name>/repo/files?Recursive=true
  //   download GET  /api/v1/models/<owner>/<name>/repo?Revision=master&FilePath=<path>   (Range / resume supported)
  // An optional ModelScope access token is sent as "Authorization: Bearer" plus the m_session_id cookie (what the
  // official modelscope_hub client sends) and only to ModelScope itself, never to its CDN on a redirect.
  const MS = (env.LMW_MS_BASE || "https://www.modelscope.cn").replace(/\/+$/, "");
  const msImgExtra = hfImgOpts.extraHosts;
  const msHeaders = () => { const t = String(conf().msToken || ""); return t ? { Authorization: "Bearer " + t, Cookie: "m_session_id=" + t } : {}; };
  async function msJson(url, body, timeout = 20000) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeout);
    try {
      const r = await fetchImpl(url, { method: body ? "PUT" : "GET", headers: { Accept: "application/json", "User-Agent": "lmstudio-web-helper", ...(body ? { "Content-Type": "application/json" } : {}), ...msHeaders() }, ...(body ? { body: JSON.stringify(body) } : {}), signal: ctrl.signal });
      const txt = await r.text();
      let j = null; try { j = JSON.parse(txt); } catch {}
      return { status: r.status, ok: r.ok, j };
    } finally { clearTimeout(t); }
  }
  const msId = (m) => (m.Path && m.Name ? String(m.Path) + "/" + String(m.Name) : String(m.BackendSupport?.model_id || ""));
  const msTasks = (m) => (Array.isArray(m.Tasks) ? m.Tasks : []).map((t) => String(t?.Name || ""));
  const msIsImage = (m) => msTasks(m).some((t) => /^(text-to-image-synthesis|image-to-image)$/.test(t));
  const MS_NOT_CKPT = /(^|[\/_.\- ])(loras?|lycoris|vaes?|controlnets?|text[_\- ]?encoders?|embeddings?|gguf|workflows?|upscal\w*|clip)([\/_.\- ]|$)/i;
  // Keep only models that fit the LoRA / Checkpoint tab.
  function msFits(m, kind) {
    const aigc = String(m.AigcType || "");
    const libs = (Array.isArray(m.Libraries) ? m.Libraries : []).map((x) => String(x).toLowerCase());
    const id = msId(m);
    if (kind === "lora") {
      if (aigc === "LoRA") return true;
      if (aigc) return false;
      return (libs.includes("lora") || /(^|[\/_.\- ])loras?([\/_.\- ]|$)/i.test(id)) && (msIsImage(m) || !msTasks(m).filter(Boolean).length);
    }
    if (aigc === "Checkpoint") return !msTasks(m).filter(Boolean).length || msIsImage(m); // not music / video checkpoints
    if (aigc) return false;
    // Official base models (SD 1.5, SDXL, Flux…) carry no AigcType: keep image models that aren't LoRAs / VAEs / GGUF…
    if (!msIsImage(m) || MS_NOT_CKPT.test(id) || libs.includes("gguf") || libs.includes("lora") && !libs.includes("diffusers")) return false;
    return libs.includes("safetensors") || libs.includes("diffusers") || libs.includes("pytorch");
  }
  const msBase = (m) => {
    const muse = m.MuseInfo && typeof m.MuseInfo === "object" ? m.MuseInfo : {};
    const cands = [muse.stableDiffusionSubVersionDesc, muse.stableDiffusionVersionDesc, m.SubVisionFoundation, m.VisionFoundation, muse.stableDiffusionVersion, ...(Array.isArray(m.BaseModel) ? m.BaseModel : [])];
    for (const c of cands) { const b = LC.normBase(String(c || "").split("@")[0]); if (b) return b; }
    return LC.baseFromName(msId(m)) || "";
  };
  const msWords = (w) => { let arr = w; if (typeof w === "string") { try { arr = JSON.parse(w); } catch { arr = LC.splitWords(w); } } return (Array.isArray(arr) ? arr : []).flatMap((x) => LC.splitWords(String(x || ""))).filter(Boolean); };
  function msItem(m, kind) {
    const id = msId(m);
    const imgs = LC.msCovers(m, msImgExtra, 6);
    const muse = m.MuseInfo && typeof m.MuseInfo === "object" ? m.MuseInfo : {};
    const show = String(muse.model?.showName || "").trim();
    const tags = [...new Set([...(Array.isArray(m.Tags) ? m.Tags : []), ...(Array.isArray(m.OfficialTags) ? m.OfficialTags : [])].map((t) => htmlToText(String(t || ""), 40)).filter(Boolean))].slice(0, 10);
    const trig = [...new Set([...msWords(m.TriggerWords), ...(Array.isArray(muse.versions) ? muse.versions : []).slice(0, 3).flatMap((v) => msWords(v?.modelVersion?.triggerWords))])].slice(0, 20);
    const owner = id.split("/")[0];
    return {
      src: "modelscope", kind, id, name: (show || String(m.Name || id.split("/").pop())).slice(0, 200), creator: owner.slice(0, 80), nsfw: false,
      tags, downloads: Number(m.Downloads) || 0, likes: Number(m.Stars) || 0, rating: 0,
      lastModified: m.LastUpdatedTime ? new Date(Number(m.LastUpdatedTime) * 1000).toISOString() : "",
      url: "https://modelscope.cn/models/" + id, authorUrl: "https://modelscope.cn/profile/" + encodeURIComponent(owner),
      description: htmlToText(m.Description || "", 600), info: "", base: msBase(m), triggers: kind === "lora" ? trig : [],
      image: imgs[0] || "", images: imgs, installed: false,
    };
  }
  const MS_SORT = { downloads: "DownloadsCount", likes: "StarsCount", rated: "StarsCount", newest: "GmtModified" };
  async function msSearch(q, kind, page, size) {
    const body = { PageSize: size, PageNumber: page, SortBy: MS_SORT[q.sort] || "Default", Target: "", SingleCriterion: [], Name: String(q.q || "").slice(0, 100), Criterion: [{ category: "aigc_type", predicate: "contains", values: [kind === "checkpoint" ? "Checkpoint" : "LoRA"] }] };
    return msJson(MS + "/api/v1/dolphin/models", body, 25000);
  }
  async function msBrowse(q, kind) {
    const want = Math.min(40, Number(q.limit) || 24);
    const page = /^\d{1,5}$/.test(String(q.cursor || "")) ? Math.max(1, Number(q.cursor)) : 1;
    const cat = kind === "checkpoint" && ["image", "video", "music"].includes(q.cat) ? q.cat : "all";
    const qText = String(q.q || "").trim();
    const effQ = qText || (cat === "video" ? "video" : cat === "music" ? "audio" : "");
    // Checkpoints with search words or video/music category: also look through ModelScope's plain search, because official
    // base models (SDXL, FLUX, Wan, LTX-Video, ACE-Step, Stable Audio…) aren't tagged as AIGC "Checkpoint".
    const extra = kind === "checkpoint" && !!effQ;
    const [r, r2] = await Promise.all([
      msSearch({ ...q, q: effQ }, kind, page, want),
      extra ? msJson(MS + "/api/v1/dolphin/models", { PageSize: 50, PageNumber: page, SortBy: MS_SORT[q.sort] || "Default", Target: "", SingleCriterion: [], Name: effQ.slice(0, 100), Criterion: [] }, 25000).catch(() => null) : null,
    ]);
    if (!r.ok || r.j?.Code !== 200) throw Object.assign(new Error("ModelScope answered " + r.status + (r.j?.Message ? ": " + htmlToText(String(r.j.Message), 120) : "")), { status: 502 });
    const M = r.j?.Data?.Model || {};
    let models = (Array.isArray(M.Models) ? M.Models : []).filter((m) => msFits(m, kind));
    let total = Number(M.TotalCount) || 0, raw = (M.Models || []).length;
    if (r2 && r2.ok && r2.j?.Code === 200) {
      const M2 = r2.j?.Data?.Model || {};
      const seen = new Set(models.map(msId));
      const more = (Array.isArray(M2.Models) ? M2.Models : []).filter((m) => !m.AigcType && msFits(m, kind) && !seen.has(msId(m)));
      models = models.concat(more);
      if ((M2.Models || []).length >= 50) { total = Math.max(total, page * 50 + 1); raw = Math.max(raw, 50); }
    }
    if (kind === "checkpoint" && !ckptScan.at) await rescanCkpts().catch(() => {});
    const instNames = kind === "checkpoint" ? installedCkptNames() : new Set();
    const inst = kind === "checkpoint" ? null : installedHashes();
    void inst;
    let items = models.filter((m) => LC.MS_REPO.test(msId(m))).map((m) => msItem(m, kind));
    if (q.base) items = items.filter((x) => !x.base || x.base === q.base);
    if (kind === "checkpoint") for (const x of items) x.installed = instNames.has((x.id.split("/").pop() + ".safetensors").toLowerCase());
    const next = raw >= want && page * Math.max(want, 1) < Math.max(total, raw) || (extra && total > page * 50) ? String(page + 1) : "";
    return { ok: true, src: "modelscope", kind, items, next };
  }
  async function msRepo(repo, q0 = {}) {
    repo = String(repo || "");
    if (!LC.MS_REPO.test(repo)) throw Object.assign(new Error("That isn't a ModelScope model id."), { status: 400 });
    const kind = q0.kind === "checkpoint" ? "checkpoint" : "lora";
    const enc = repo.split("/").map(encodeURIComponent).join("/");
    const [fr, dr] = await Promise.all([
      msJson(MS + "/api/v1/models/" + enc + "/repo/files?Recursive=true", null, 20000),
      msJson(MS + "/api/v1/models/" + enc, null, 20000).catch(() => null),
    ]);
    if (!fr.ok || fr.j?.Code !== 200) {
      const prot = dr?.j?.Data && Number(dr.j.Data.ProtectedMode) > 0;
      throw Object.assign(new Error(prot || fr.status === 401 || fr.status === 403 ? "This ModelScope model is private or needs access approval." + (conf().msToken ? " The saved ModelScope token doesn't have access." : " Add a ModelScope token in Models → ⚙ settings if you have access.") : fr.j?.Code && fr.j.Code !== 200 ? "ModelScope couldn't list that model's files." : "ModelScope answered " + fr.status), { status: 502 });
    }
    const d = dr?.j?.Code === 200 ? dr.j.Data || {} : {};
    if (kind === "checkpoint" && !ckptScan.at) await rescanCkpts().catch(() => {});
    const inst = kind === "checkpoint" ? installedCkptHashes() : installedHashes();
    const instNames = kind === "checkpoint" ? installedCkptNames() : new Set();
    const fileRe = kind === "checkpoint" ? /\.(safetensors|ckpt)$/i : /\.safetensors$/i;
    const compRe = /^(text_encoder\d*|vae[^/]*|tokenizer\d*|scheduler|safety_checker|feature_extractor|image_encoder|transformer\d*|unet)\//i;
    let rawFiles = (Array.isArray(fr.j?.Data?.Files) ? fr.j.Data.Files : []).filter((f) => f && f.Type !== "tree" && fileRe.test(f.Path || ""));
    if (kind === "checkpoint") {
      const nonComp = rawFiles.filter((f) => !compRe.test(f.Path || ""));
      if (nonComp.length) rawFiles = nonComp;
      rawFiles = [...rawFiles].sort((a, b) => {
        const ad = (a.Path || "").includes("/") ? 1 : 0, bd = (b.Path || "").includes("/") ? 1 : 0;
        if (ad !== bd) return ad - bd;
        return (Number(b.Size) || 0) - (Number(a.Size) || 0);
      });
    }
    // Only LFS files carry the content SHA256 (small files carry the git blob id), so verify by hash for LFS only.
    const files = rawFiles.slice(0, 100).map((f) => ({ ...(kind === "checkpoint" ? { targetSubdir: inferModelSubdir(path.posix.basename(f.Path), f.Path, kind) } : {}), name: path.posix.basename(f.Path), path: f.Path, size: Number(f.Size) || 0, sha256: f.IsLFS && /^[0-9a-f]{64}$/i.test(f.Sha256 || "") ? String(f.Sha256).toLowerCase() : "", url: MS + "/api/v1/models/" + enc + "/repo?Revision=master&FilePath=" + encodeURIComponent(f.Path) }));
    let imgs = LC.msCovers(d, msImgExtra, 6);
    if (!imgs.length) {
      const cov = (Array.isArray(fr.j?.Data?.Files) ? fr.j.Data.Files : []).filter((f) => f && f.Type !== "tree" && /^_cover_images_\/.+\.(png|jpe?g|webp)$/i.test(f.Path || "")).map((f) => MS + "/models/" + enc + "/resolve/master/" + encPathMs(f.Path));
      imgs = cov.map((u) => LC.msCoverUrl(u, msImgExtra)).filter(Boolean).slice(0, 6);
    }
    if (!imgs.length && q0.readme && d.ReadMeContent) imgs = LC.msReadmeImages(String(d.ReadMeContent).slice(0, 400000), repo, MS, msImgExtra, 6);
    const muse = d.MuseInfo && typeof d.MuseInfo === "object" ? d.MuseInfo : {};
    const trig = [...new Set([...msWords(d.TriggerWords), ...(Array.isArray(muse.versions) ? muse.versions : []).flatMap((v) => msWords(v?.modelVersion?.triggerWords))])].slice(0, 30);
    const readme = String(d.ReadMeContent || "");
    const desc = /未提供更加详细的模型介绍/.test(readme) ? "" : mdToBlocks(readme, 8000);
    return {
      ok: true, repo, kind, files: files.map((f) => ({ ...f, installed: (!!f.sha256 && inst.has(f.sha256)) || (kind === "checkpoint" && instNames.has(f.name.toLowerCase())) })),
      triggers: trig, base: msBase(d), image: imgs[0] || "", images: imgs, nsfw: false, gated: Number(d.ProtectedMode) > 0,
      tags: [...new Set([...(Array.isArray(d.Tags) ? d.Tags : [])].map((t) => htmlToText(String(t || ""), 40)).filter(Boolean))].slice(0, 10),
      description: desc, name: String(muse.model?.showName || d.Name || repo.split("/").pop()).slice(0, 200),
    };
  }
  const encPathMs = (p) => String(p).split("/").map(encodeURIComponent).join("/");
  async function resolveMs(b, kind = "lora") {
    const repo = String(b.id || "");
    const r = await msRepo(repo, { readme: true, kind });
    if (!r.files.length) throw Object.assign(new Error(kind === "checkpoint" ? "That ModelScope model has no .safetensors or .ckpt file." : "That ModelScope model has no .safetensors file."), { status: 409 });
    const want = b.hfFile || b.msFile;
    let f = want ? r.files.find((x) => x.path === String(want)) : r.files.length === 1 ? r.files[0] : null;
    if (want && !f) throw Object.assign(new Error("That file isn't in the ModelScope model any more."), { status: 404 });
    if (!f) return { pick: r.files.map((x) => ({ path: x.path, name: x.name, size: x.size, ...(x.targetSubdir ? { targetSubdir: x.targetSubdir } : {}) })) };
    const pref = kind === "checkpoint" ? "ckpt:" : "";
    return {
      src: "modelscope", repoPath: f.path, key: pref + "modelscope:" + repo + "/" + f.path, ref: pref + "modelscope:" + repo, vid: "", fileName: kind === "checkpoint" ? LC.safeCheckpointName(f.name) : LC.safeLoraName(f.name), url: f.url, sha256: f.sha256 || "", size: f.size || 0, note: "",
      meta: { name: r.name || repo, base: r.base || LC.normBase(b.base) || "", triggers: r.triggers || [], image: r.image || "", images: r.images || [], url: "https://modelscope.cn/models/" + repo, tags: r.tags || [], categories: [], author: repo.split("/")[0], description: r.description || "", repo },
    };
  }

  async function browse(q = {}) {
    const src = q.src === "hf" ? "hf" : q.src === "modelscope" || q.src === "ms" ? "modelscope" : "civitai";
    const kind = q.kind === "checkpoint" ? "checkpoint" : "lora";
    if (kind === "checkpoint" && !ckptScan.at) await rescanCkpts().catch(() => {});
    const inst = kind === "checkpoint" ? installedCkptHashes() : installedHashes();
    const instNames = kind === "checkpoint" ? installedCkptNames() : new Set();
    if (src === "modelscope") return msBrowse(q, kind);
    if (src === "civitai") {
      const u = new URL(CIV + "/api/v1/models");
      u.searchParams.set("types", kind === "checkpoint" ? "Checkpoint" : "LORA"); u.searchParams.set("limit", String(Math.min(40, Number(q.limit) || 24)));
      const cat = kind === "checkpoint" && ["image", "video", "music"].includes(q.cat) ? q.cat : "all";
      if (q.q) u.searchParams.set("query", String(q.q).slice(0, 100));
      else if (cat === "video") u.searchParams.set("tag", "video");
      else if (cat === "music") u.searchParams.set("tag", "audio");
      // 1.7.12 Relevance: Civitai's REST API has no "Relevancy" sort (400), but with `sort` left out a search comes back in Civitai's own
      // ranking (the same order as sort=Hot). So relevance sends no sort and no period; with no search words that is Civitai's default order.
      if (q.sort !== "relevance") {
        u.searchParams.set("sort", CIV_SORT[q.sort] || "Most Downloaded");
        u.searchParams.set("period", q.period && /^(AllTime|Year|Month|Week|Day)$/.test(q.period) ? q.period : "AllTime");
      }
      if (q.base && CIV_BASES[q.base]) u.searchParams.set("baseModels", CIV_BASES[q.base]);
      u.searchParams.set("nsfw", q.nsfw === "1" ? "true" : "false");
      if (q.cursor) u.searchParams.set("cursor", String(q.cursor).slice(0, 200));
      const r = await getJson(u.toString(), civHeaders(), 20000);
      if (!r.ok) throw Object.assign(new Error(r.j?.error || `Civitai answered ${r.status}`), { status: 502 });
      const items = (r.j?.items || []).map((m) => {
        const versions = (m.modelVersions || []).slice(0, 100).map((v) => ({ id: v.id, name: String(v.name || "").slice(0, 120), base: LC.normBase(v.baseModel) || String(v.baseModel || ""), baseModel: String(v.baseModel || ""), triggers: (v.trainedWords || []).flatMap((w) => LC.splitWords(w)).slice(0, 20), files: (v.files || []).map((f) => civFile(f, kind)).filter((f) => f.ok), image: pickImage(v.images || [])?.url || "" }));
        const v0 = versions[0] || {};
        return {
          src: "civitai", kind, id: String(m.id), name: String(m.name || "").slice(0, 200), creator: String(m.creator?.username || "").slice(0, 80), nsfw: !!m.nsfw,
          tags: (m.tags || []).map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean).slice(0, 12).map((t) => String(t).slice(0, 40)),
          published: String((m.modelVersions || []).map((v) => v?.publishedAt || "").filter(Boolean).sort().pop() || ""),
          downloads: Number(m.stats?.downloadCount) || 0, rating: Number(m.stats?.rating) || 0, ratingCount: Number(m.stats?.ratingCount) || 0, likes: Number(m.stats?.thumbsUpCount) || 0,
          description: htmlToText(m.description, 600), url: `https://civitai.com/models/${m.id}`,
          base: v0.base || "", triggers: v0.triggers || [], image: /^https:\/\//.test(v0.image || "") ? v0.image : "", versions,
          info: htmlToBlocks(m.description, 8000), authorUrl: m.creator?.username ? `https://civitai.com/user/${encodeURIComponent(String(m.creator.username))}` : "",
          images: [...new Set((m.modelVersions || []).slice(0, 3).flatMap((v) => imageList(v.images || [])))].slice(0, 6),
          installed: versions.some((v) => v.files.some((f) => (f.sha256 && inst.has(f.sha256)) || (kind === "checkpoint" && f.name && instNames.has(f.name.toLowerCase())))),
        };
      });
      return { ok: true, src, kind, items, next: r.j?.metadata?.nextCursor ? String(r.j.metadata.nextCursor) : "" };
    }
    const u = new URL(HF + "/api/models");
    const cat = kind === "checkpoint" && ["all", "image", "video", "music"].includes(q.cat) ? q.cat : "";
    const hasQ = !!String(q.q || "").trim();
    if (kind === "checkpoint") {
      if (cat === "video") { if (!hasQ) u.searchParams.set("pipeline_tag", "text-to-video"); }
      else if (cat === "music") { if (!hasQ) u.searchParams.set("pipeline_tag", "text-to-audio"); }
      else if (cat === "all") { if (!hasQ) u.searchParams.set("pipeline_tag", "text-to-image"); }
      else { u.searchParams.set("pipeline_tag", "text-to-image"); }
    } else u.searchParams.set("filter", "lora");
    u.searchParams.set("limit", String(Math.min(40, Number(q.limit) || 24)));
    // 1.7.37: expand[] instead of full=true. full=true never includes cardData (the model card's thumbnail / widget
    // sample pictures); asking for cardData + siblings (+ the fields the cards show) is about the same size on the wire.
    for (const k of ["cardData", "siblings", "tags", "author", "lastModified"]) u.searchParams.append("expand[]", k);
    if (q.q) u.searchParams.set("search", String(q.q).slice(0, 100));
    // 1.7.12 Relevance: the Hub has no relevance sort either; without `sort` it uses its default ranking, so relevance sends none.
    if (q.sort !== "relevance") { u.searchParams.set("sort", q.sort === "newest" ? "lastModified" : q.sort === "rated" || q.sort === "likes" ? "likes" : "downloads"); u.searchParams.set("direction", "-1"); }
    // Hugging Face pages with a cursor from the Link header (there is no page number). The page hands it back as `cursor`.
    if (q.cursor && /^[\w%=+\/.\-]{1,2000}$/.test(String(q.cursor))) u.searchParams.set("cursor", String(q.cursor));
    const r = await getJson(u.toString(), conf().hfToken ? { Authorization: "Bearer " + conf().hfToken } : {}, 20000);
    if (!r.ok) throw Object.assign(new Error(`Hugging Face answered ${r.status}`), { status: 502 });
    let items = (Array.isArray(r.j) ? r.j : []).map((m) => {
      const tags = (m.tags || []).map(String);
      const bm = tags.find((t) => t.startsWith("base_model:") && !t.startsWith("base_model:adapter:")) || tags.find((t) => t.startsWith("base_model:")) || "";
      const x0 = { src: "hf", kind, id: String(m.id || m.modelId || ""), name: String(m.id || "").split("/").pop().slice(0, 200), creator: String(m.author || String(m.id || "").split("/")[0]).slice(0, 80), nsfw: tags.includes("not-for-all-audiences"), tags: tags.filter((t) => !/[:/]/.test(t)).slice(0, 10), downloads: Number(m.downloads) || 0, likes: Number(m.likes) || 0, rating: 0, lastModified: String(m.lastModified || ""), url: `https://huggingface.co/${m.id}`, authorUrl: `https://huggingface.co/${encodeURIComponent(String(m.author || String(m.id || "").split("/")[0]))}`, info: "", base: LC.normBase(bm.replace(/^base_model:(adapter:)?/, "")) || "", triggers: [], image: "", images: [], description: "", installed: false };
      const imgs = LC.hfPreviewList(m, x0.id, hfImgOpts);
      x0.images = imgs; x0.image = imgs[0] || "";
      return x0;
    });
    if (kind === "checkpoint") items = items.filter((x) => !(x.tags || []).some((t) => /^(lora|lycoris|textual-inversion|controlnet)$/i.test(t)));
    if (q.base) items = items.filter((x) => !x.base || x.base === q.base);
    if (q.nsfw !== "1") items = items.filter((x) => !x.nsfw);
    const nx = /<([^>]+)>;\s*rel="next"/.exec(r.link || "");
    let next = ""; try { next = nx ? new URL(nx[1]).searchParams.get("cursor") || "" : ""; } catch {}
    return { ok: true, src, kind, items, next };
  }
  async function hfRepo(repo, q0 = {}) {
    if (!/^[\w.-]{1,96}\/[\w.-]{1,96}$/.test(String(repo || ""))) throw Object.assign(new Error("That isn't a Hugging Face repo id."), { status: 400 });
    const r = await getJson(`${HF}/api/models/${repo}?blobs=true`, conf().hfToken ? { Authorization: "Bearer " + conf().hfToken } : {}, 20000);
    if (!r.ok) throw Object.assign(new Error(r.status === 401 || r.status === 403 ? "This repo is gated. Add a Hugging Face token in LoRA settings." : `Hugging Face answered ${r.status}`), { status: 502 });
    const m = r.j || {}, card = m.cardData || {};
    const kind = q0.kind === "checkpoint" ? "checkpoint" : "lora";
    if (kind === "checkpoint" && !ckptScan.at) await rescanCkpts().catch(() => {});
    const inst = kind === "checkpoint" ? installedCkptHashes() : installedHashes();
    const instNames = kind === "checkpoint" ? installedCkptNames() : new Set();
    const fileRe = kind === "checkpoint" ? /\.(safetensors|ckpt)$/i : /\.safetensors$/i;
    const compRe = /^(text_encoder\d*|vae[^/]*|tokenizer\d*|scheduler|safety_checker|feature_extractor|image_encoder)\//i;
    let rawFiles = (m.siblings || []).filter((s) => fileRe.test(s.rfilename || ""));
    if (kind === "checkpoint") {
      const nonComp = rawFiles.filter((s) => !compRe.test(s.rfilename || ""));
      if (nonComp.length) rawFiles = nonComp;
      rawFiles = [...rawFiles].sort((a, b) => {
        const ad = (a.rfilename || "").includes("/") ? 1 : 0, bd = (b.rfilename || "").includes("/") ? 1 : 0;
        if (ad !== bd) return ad - bd;
        return (Number(b.lfs?.size || b.size) || 0) - (Number(a.lfs?.size || a.size) || 0);
      });
    }
    const files = rawFiles.slice(0, 100).map((s) => ({ ...(kind === "checkpoint" ? { targetSubdir: inferModelSubdir(path.posix.basename(s.rfilename), s.rfilename, kind) } : {}), name: path.posix.basename(s.rfilename), path: s.rfilename, size: Number(s.lfs?.size || s.size) || 0, sha256: String(s.lfs?.sha256 || "").toLowerCase(), url: `${HF}/${repo}/resolve/main/${s.rfilename.split("/").map(encodeURIComponent).join("/")}` }));
    let imgs = LC.hfPreviewList(m, repo, hfImgOpts);
    if (!imgs.length && q0.readme) {
      // 1.7.37: detail view only (the page asks with readme=1): pictures linked from the model card.
      try {
        const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 10000);
        const rr = await fetchImpl(`${HF}/${repo}/raw/main/README.md`, { headers: conf().hfToken ? { Authorization: "Bearer " + conf().hfToken } : {}, signal: ctrl.signal });
        clearTimeout(t);
        if (rr.ok) imgs = LC.hfReadmeImages((await rr.text()).slice(0, 400000), repo, hfImgOpts);
      } catch {}
    }
    const words = LC.splitWords([card.instance_prompt, ...(Array.isArray(card.widget) ? [] : [])].filter(Boolean).join(","));
    const tags = (m.tags || []).map(String);
    const bm = card.base_model ? (Array.isArray(card.base_model) ? card.base_model[0] : card.base_model) : "";
    return { ok: true, repo, kind, files: files.map((f) => ({ ...f, installed: (!!f.sha256 && inst.has(f.sha256)) || (kind === "checkpoint" && instNames.has(f.name.toLowerCase())) })), triggers: words, base: LC.normBase(bm) || "", image: imgs[0] || "", images: imgs, nsfw: tags.includes("not-for-all-audiences"), gated: !!m.gated, tags: tags.filter((t) => !/[:/]/.test(t)).slice(0, 10) };
  }

  // ---------- downloads ----------
  // 1.7.5: the page presses ONE button (POST /api/loras/get with a model/version/repo id). The helper resolves the
  // version that fits the checkpoint, downloads straight from Civitai / Hugging Face (Range resume, backoff, two at a
  // time), verifies size + SHA256, files it, fetches the preview and info, adds it to the library and the chosen
  // category, and pushes small throttled progress events to every open page (GET /api/runs/watch).
  // The older POST /api/loras/download (page-resolved url) still works for older sites.
  const MAX_ACTIVE = Math.max(1, Number(env.LMW_LORA_DL_CONCURRENCY) || 2);
  const RETRY_BASE = Number(env.LMW_LORA_DL_BACKOFF_MS) || 2000;   // 2 s, 4 s, 8 s … capped at 30 s
  const MAX_RETRIES = Number(env.LMW_LORA_DL_RETRIES) || 8;
  const STALL_MS = Number(env.LMW_LORA_DL_STALL_MS) || 60_000;
  const MIN_FREE = Number(env.LMW_LORA_MIN_FREE) || 256 * 1024 * 1024;
  const ACTIVE = ["queued", "downloading", "verifying"];
  const jobs = new Map();
  for (const d of data.downloads) if (d && d.id && d.fileName) jobs.set(d.id, { ...d, state: d.state === "done" ? "done" : d.state === "error" ? "error" : "paused", speed: 0 });
  const toView = (j) => ({ id: j.id, kind: j.kind || "lora", targetSubdir: j.targetSubdir || (j.kind === "checkpoint" ? "checkpoints" : "loras"), fileName: j.fileName, name: j.meta?.name || j.fileName, src: j.src, ref: j.ref || "", vid: j.vid || "", key: j.key || "", state: j.state, got: j.got || 0, total: j.total || 0, speed: Math.round(j.speed || 0), error: j.error || "", fix: j.fix || "", note: j.note || "", at: j.at, hash: j.hash || "" });
  function jobsView(limit = 30) { return [...jobs.values()].sort((a, b) => b.at - a.at).slice(0, limit).map(toView); }
  const persistable = ({ ctrl, speed, running, ...j }) => Object.fromEntries(Object.entries(j).filter(([k]) => !k.startsWith("_")));
  function persistJobs() { data.downloads = [...jobs.values()].filter((j) => j.state !== "done" || Date.now() - j.at < 86400_000).slice(-30).map(persistable); persist(); }
  // Push stream: small events, progress at most once a second per job. A state change sends the whole (small) job; a
  // progress tick sends only the numbers; "done" carries the slim library row so pages don't re-fetch the list.
  const dlListeners = new Set(), changeListeners = new Set();
  const onDl = (fn) => { dlListeners.add(fn); return () => dlListeners.delete(fn); };
  const onChange = (fn) => { changeListeners.add(fn); return () => changeListeners.delete(fn); };
  const emitDl = (ev) => { for (const fn of dlListeners) { try { fn(ev); } catch {} } };
  const emitChange = () => { for (const fn of changeListeners) { try { fn(); } catch {} } };
  function pushJob(j, force = false) {
    const now = Date.now();
    const sig = `${j.state}|${j.note || ""}|${j.error || ""}`;
    const stateChanged = sig !== j._sig;
    if (!force && !stateChanged && j._at && now - j._at < 1000) {
      if (!j._t && dlListeners.size) j._t = setTimeout(() => { j._t = null; pushJob(j, false); }, 1000 - (now - j._at));
      return;
    }
    clearTimeout(j._t); j._t = null; j._at = now; j._sig = sig;
    if (!dlListeners.size) return;
    if (j.state === "discarded") return emitDl({ type: "dl", jobs: [{ id: j.id, state: "cancelled" }] });
    const v = toView(j);
    const out = stateChanged || force ? v : { id: v.id, state: v.state, got: v.got, total: v.total, speed: v.speed };
    if (j.state === "done" && j.hash) { const item = j.kind === "checkpoint" ? ckptItemViewByHash(j.hash) : itemViewByHash(j.hash); if (item) out.item = item; }
    emitDl({ type: "dl", jobs: [out] });
  }
  function itemViewByHash(h) {
    const f = scan.files.find((x) => data.files[x.rel]?.hash === h), it = data.items[h];
    return f && it ? view({ ...it, hash: h }, f) : null;
  }
  const keyOfUrl = (src, u) => { const m = /\/api\/download\/models\/(\d+)/.exec(u.pathname || ""); return src === "civitai" && m ? `civitai:v${m[1]}` : ""; };
  function queueJob(job) { jobs.set(job.id, job); persistJobs(); pushJob(job, true); pump(); }
  const runningCount = () => [...jobs.values()].filter((j) => j.state === "downloading" || j.state === "verifying").length;
  function pump() {
    const q = [...jobs.values()].filter((j) => j.state === "queued" && !j.ctrl).sort((a, b) => a.at - b.at);
    for (const j of q) { if (runningCount() >= MAX_ACTIVE) break; run(j); }
  }
  // Free space on the drive that holds the loras folder (null when this Node can't tell).
  async function freeBytes(dirPath) {
    if (env.LMW_LORA_FAKE_FREE) return Number(env.LMW_LORA_FAKE_FREE);
    try { if (typeof fsp.statfs !== "function") return null; const s = await fsp.statfs(dirPath); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
  }
  const fmtB = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + " GB" : n >= 1e6 ? Math.round(n / 1e6) + " MB" : Math.round(n / 1e3) + " KB");
  const civKeyMsg = (withKey) => withKey
    ? "Civitai turned down the saved API key (or this download needs a Civitai login). Check the key in the LoRA tab → ⚙ → Civitai API key (civitai.com → Account settings → API keys)."
    : "Civitai needs an API key for this download. Add one in the LoRA tab → ⚙ → Civitai API key (civitai.com → Account settings → API keys), then press Download again.";
  const withFix = (msg, fix, status) => Object.assign(new Error(msg), { fix, ...(status ? { status } : {}) });
  // Plain-language errors for disk / permission trouble; everything else keeps its own (already plain) message.
  function plainError(e, job) {
    const c = e?.code;
    const what = job?.kind === "checkpoint" ? "checkpoints" : "loras";
    if (c === "ENOSPC") return withFix(`The PC's disk is full, so the file couldn't be saved. Free some space (or pick another ${what} folder in settings) and press Download again.`, "disk");
    if (c === "EACCES" || c === "EPERM" || c === "EROFS" || c === "EBUSY") return withFix(`The helper isn't allowed to write to the ${what} folder${job?.dir ? " (" + job.dir + ")" : ""}. Check the folder's permissions, or choose another folder in settings.`, "folder");
    return e;
  }
  const NET_CODES = /^(ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH|UND_ERR_.*)$/;
  function retryable(e) {
    if (e?.retry === true) return true;
    if (e?.retry === false || e?.fix) return false;
    if (["ENOSPC", "EACCES", "EPERM", "EROFS", "EBUSY", "EISDIR", "ENOENT"].includes(e?.code)) return false;
    const c = e?.cause?.code || e?.code || "";
    if (NET_CODES.test(String(c))) return true;
    return e instanceof TypeError || /terminated|fetch failed|socket|network|ended early|stalled/i.test(String(e?.message || ""));
  }
  const sleepAbortable = (ms, signal) => new Promise((res, rej) => {
    const t = setTimeout(() => { signal.removeEventListener("abort", onA); res(); }, ms);
    const onA = () => { clearTimeout(t); rej(Object.assign(new Error("aborted"), { name: "AbortError" })); };
    if (signal.aborted) return onA();
    signal.addEventListener("abort", onA, { once: true });
  });

  // 1.9.x: checkpoint-tab downloads are routed to the ComfyUI folder the file belongs in (vae, text_encoders, ...).
  async function routeCkptDir(ckptD, fileName, repoPath) {
    const sub = inferModelSubdir(fileName, repoPath || "", "checkpoint");
    if (sub === "checkpoints") return { dir: ckptD, sub: "checkpoints" };
    const dir = resolveModelDir("", sub, ckptD);
    return { dir, sub: path.basename(dir) };
  }

  // ----- old explicit download (the page resolved everything) -----
  async function download(b = {}) {
    const kind = b.kind === "checkpoint" ? "checkpoint" : "lora";
    const fileName = kind === "checkpoint" ? LC.safeCheckpointName(b.fileName) : LC.safeLoraName(b.fileName);
    const src = b.src === "hf" ? "hf" : b.src === "modelscope" || b.src === "ms" ? "modelscope" : "civitai";
    const url = checkDownloadUrl(b.url, { extraHosts });
    const hfPathRe = kind === "checkpoint" ? /\/resolve\/[^/]+\/.+\.(safetensors|ckpt)$/i : /\/resolve\/[^/]+\/.+\.safetensors$/i;
    if (!extraHosts.includes(url.host)) {
      if (src === "civitai" && !(/(^|\.)civitai\.com$/i.test(url.hostname) && /^\/api\/download\/models\/\d+/.test(url.pathname))) throw Object.assign(new Error("That isn't a Civitai download link."), { status: 400 });
      if (src === "hf" && !(/(^|\.)(huggingface\.co|hf\.co)$/i.test(url.hostname) && hfPathRe.test(url.pathname))) throw Object.assign(new Error("That isn't a Hugging Face file link."), { status: 400 });
      if (src === "modelscope" && !(/(^|\.)modelscope\.cn$/i.test(url.hostname) && (/^\/api\/v1\/models\/[^/]+\/[^/]+\/repo$/.test(url.pathname) || /^\/models\/[^/]+\/[^/]+\/resolve\//.test(url.pathname)))) throw Object.assign(new Error("That isn't a ModelScope file link."), { status: 400 });
    }
    let d = kind === "checkpoint" ? (ckptScan.dir || (await detectCkptDir()).dir) : (scan.dir || (await detectDir()).dir);
    if (!d) throw Object.assign(new Error(kind === "checkpoint" ? "The helper couldn't find ComfyUI's checkpoints folder. Set it in settings." : "The helper couldn't find ComfyUI's loras folder. Set it in LoRA settings."), { status: 409, fix: "folder" });
    let targetSubdir = kind === "checkpoint" ? "checkpoints" : "loras";
    if (kind === "checkpoint") {
      const rp = String(b.repoPath || b.path || b.hfFile || "").slice(0, 500) || repoPathOfUrl(url);
      ({ dir: d, sub: targetSubdir } = await routeCkptDir(d, fileName, rp));
    }
    const sha = String(b.sha256 || "").toLowerCase();
    if (sha && !/^[0-9a-f]{64}$/.test(sha)) throw Object.assign(new Error("Bad SHA256"), { status: 400 });
    const inst = kind === "checkpoint" ? installedCkptHashes() : installedHashes();
    if (sha && inst.has(sha)) throw Object.assign(new Error(kind === "checkpoint" ? "You already have this checkpoint." : "You already have this LoRA."), { status: 409 });
    if ([...jobs.values()].some((j) => (j.kind || "lora") === kind && j.fileName.toLowerCase() === fileName.toLowerCase() && ACTIVE.includes(j.state))) throw Object.assign(new Error("That file is already downloading."), { status: 409 });
    if (fs.existsSync(path.join(d, fileName))) throw Object.assign(new Error(`${fileName} is already in the ${kind === "checkpoint" ? targetSubdir : "loras"} folder.`), { status: 409 });
    const bm = b.meta && typeof b.meta === "object" ? b.meta : {};
    const meta = {
      name: String(bm.name || "").slice(0, 200), base: LC.normBase(bm.base) || "", triggers: (bm.triggers || []).slice(0, 30).map((w) => String(w).slice(0, 120)),
      image: typeof bm.image === "string" && /^https:\/\//.test(bm.image) ? bm.image : "", url: typeof bm.url === "string" && /^https:\/\/(civitai\.com|huggingface\.co|(www\.)?modelscope\.cn)\//.test(bm.url) ? bm.url : "",
      tags: (bm.tags || []).slice(0, 100).map((t) => String(t).slice(0, 60)), categories: (bm.categories || []).slice(0, 10).map((t) => String(t).slice(0, 40)),
      author: htmlToText(String(bm.author || ""), 80), description: htmlToBlocks(String(bm.description || ""), 8000),
    };
    const key = keyOfUrl(src, url);
    const job = { id: crypto.randomBytes(6).toString("hex"), kind, src, key, url: url.toString(), fileName, sha256: sha, size: Number(b.size) || 0, meta, dir: d, targetSubdir, state: "queued", got: 0, total: Number(b.size) || 0, at: Date.now() };
    queueJob(job);
    return { ok: true, job: toView(job) };
  }

  // ----- 1.7.5: one request does it all -----
  const civAuthFail = (r) => (r.status === 401 || r.status === 403 ? withFix(civKeyMsg(!!conf().civitaiKey), "civkey", 409) : null);
  const bestFit = (versions, target) => {
    if (!target || versions.length < 2) return versions[0];
    const rank = { ok: 3, soft: 2, "": 1, bad: 0 };
    let best = versions[0], br = rank[LC.baseMatch(LC.normBase(best.baseModel), target)] ?? 1;
    for (const v of versions.slice(1)) { const r = rank[LC.baseMatch(LC.normBase(v.baseModel), target)] ?? 1; if (r > br) { best = v; br = r; } }
    return best;
  };
  async function resolveCivitai(b, kind = "lora") {
    let modelId = /^\d{1,10}$/.test(String(b.id || "")) ? String(b.id) : "";
    const versionId = /^\d{1,10}$/.test(String(b.versionId || "")) ? String(b.versionId) : "";
    const fileId = /^\d{1,12}$/.test(String(b.fileId || "")) ? String(b.fileId) : "";
    if (!modelId && !versionId) throw Object.assign(new Error("Say which Civitai model to download."), { status: 400 });
    if (!modelId) {
      const rv = await getJson(`${CIV}/api/v1/model-versions/${versionId}`, civHeaders());
      const af = civAuthFail(rv); if (af) throw af;
      if (!rv.ok || !rv.j?.modelId) throw Object.assign(new Error(rv.status === 404 ? "Civitai doesn't have that version any more." : `Civitai answered ${rv.status}`), { status: rv.status === 404 ? 404 : 502 });
      modelId = String(rv.j.modelId);
    }
    const r = await getJson(`${CIV}/api/v1/models/${modelId}`, civHeaders());
    const af = civAuthFail(r); if (af) throw af;
    if (r.status === 404) throw Object.assign(new Error("Civitai doesn't have that model any more."), { status: 404 });
    if (!r.ok || !r.j) throw Object.assign(new Error(r.j?.error || `Civitai answered ${r.status}`), { status: 502 });
    const m = r.j;
    const vers = (m.modelVersions || []).filter((v) => v && v.id);
    const okRe = kind === "checkpoint" ? /\.(safetensors|ckpt)$/i : /\.safetensors$/i;
    const withFile = vers.filter((v) => (v.files || []).some((f) => okRe.test(String(f.name || ""))));
    if (!withFile.length) throw Object.assign(new Error(kind === "checkpoint" ? "That checkpoint has no .safetensors or .ckpt file to download." : "That model has no .safetensors file to download."), { status: 409 });
    let v = versionId ? vers.find((x) => String(x.id) === versionId) : null;
    if (versionId && !v) throw Object.assign(new Error("That version isn't on Civitai any more."), { status: 404 });
    let fit = "";
    if (!v) {
      let target = "";
      if (b.ckpt) { try { target = LC.normBase((await ckptBase(String(b.ckpt))).base) || ""; } catch {} }
      if (!target) target = LC.normBase(b.base) || "";
      v = bestFit(withFile, target);
      if (target && withFile.length > 1) fit = `Picked ${String(v.name || "").slice(0, 60)} (${LC.normBase(v.baseModel) || v.baseModel || "?"}) for ${target}`;
    }
    const files = (v.files || []).map((x) => civFile(x, kind)).filter((f) => f.ok);
    const f = (fileId && files.find((x) => String(x.id) === fileId)) || files.find((x) => x.primary) || files[0];
    if (!f) throw Object.assign(new Error(kind === "checkpoint" ? "That version has no .safetensors or .ckpt file to download." : "That version has no .safetensors file to download."), { status: 409 });
    const fileName = kind === "checkpoint" ? LC.safeCheckpointName(f.name) : LC.safeLoraName(f.name);
    const dl = f.url || `${CIV}/api/download/models/${v.id}`;
    const img = pickImage(v.images || [])?.url || "";
    const creator = htmlToText(String(m.creator?.username || ""), 80);
    const tags = tagList(m.tags);
    const triggers = (v.trainedWords || []).flatMap((w) => LC.splitWords(w)).slice(0, 30).map((w) => String(w).slice(0, 120));
    const baseModel = String(v.baseModel || "");
    const key = kind === "checkpoint" ? (fileId ? `ckpt:civitai:v${v.id}:f${f.id}` : `ckpt:civitai:v${v.id}`) : `civitai:v${v.id}`;
    const ref = kind === "checkpoint" ? `ckpt:civitai:${m.id}` : `civitai:${m.id}`;
    return {
      src: "civitai", key, ref, vid: String(v.id), fileName, url: dl, sha256: f.sha256, size: f.size,
      note: fit,
      meta: { name: htmlToText(String(m.name || ""), 200), base: LC.normBase(baseModel) || "", triggers, image: /^https:\/\//.test(img) || extraHosts.includes(safeHost(img)) ? img : "", url: `https://civitai.com/models/${m.id}`, tags, categories: [], author: creator, description: "" },
      civ: {
        modelId: m.id, versionId: v.id, name: htmlToText(String(m.name || ""), 200), version: htmlToText(String(v.name || ""), 120), url: `https://civitai.com/models/${m.id}?modelVersionId=${v.id}`,
        tags, nsfw: !!m.nsfw, description: htmlToText(m.description || "", 1500), info: htmlToBlocks(m.description || "", 8000), author: creator,
        authorUrl: creator ? `https://civitai.com/user/${encodeURIComponent(creator)}` : "", images: imageList(v.images || []), baseModel,
      },
    };
  }
  const safeHost = (u) => { try { return new URL(u).host; } catch { return ""; } };
  async function resolveHf(b, kind = "lora") {
    const repo = String(b.id || "");
    const r = await hfRepo(repo, { readme: true, kind });
    if (!r.files.length) throw Object.assign(new Error(kind === "checkpoint" ? "That repo has no .safetensors or .ckpt file." : "That repo has no .safetensors file."), { status: 409 });
    let f = b.hfFile ? r.files.find((x) => x.path === String(b.hfFile)) : r.files.length === 1 ? r.files[0] : null;
    if (b.hfFile && !f) throw Object.assign(new Error("That file isn't in the repo any more."), { status: 404 });
    if (!f) return { pick: r.files.map((x) => ({ path: x.path, name: x.name, size: x.size, ...(x.targetSubdir ? { targetSubdir: x.targetSubdir } : {}) })) };
    const pref = kind === "checkpoint" ? "ckpt:" : "";
    return {
      src: "hf", repoPath: f.path, key: `${pref}hf:${repo}/${f.path}`, ref: `${pref}hf:${repo}`, vid: "", fileName: kind === "checkpoint" ? LC.safeCheckpointName(f.name) : LC.safeLoraName(f.name), url: f.url, sha256: f.sha256 || "", size: f.size || 0, note: "",
      meta: { name: repo, base: r.base || LC.normBase(b.base) || "", triggers: r.triggers || [], image: r.image || "", images: r.images || [], url: `https://huggingface.co/${repo}`, tags: r.tags || [], categories: [], author: "", description: "" },
    };
  }
  const uniqueName = (d, name, vid) => {
    const taken = (n) => fs.existsSync(path.join(d, n)) || [...jobs.values()].some((j) => ACTIVE.includes(j.state) && j.dir === d && j.fileName.toLowerCase() === n.toLowerCase());
    if (!taken(name)) return name;
    const m = /^(.*?)(\.(?:safetensors|ckpt))$/i.exec(name); const stem = m ? m[1] : name, ext = m ? m[2] : ".safetensors";
    let n = `${stem}${vid ? "_v" + vid : ""}${ext}`;
    for (let i = 2; taken(n); i++) n = `${stem}${vid ? "_v" + vid : ""}_${i}${ext}`;
    return n;
  };
  function resumeJob(j) { j.error = ""; j.fix = ""; j.note = ""; j.state = "queued"; j.at = Date.now(); persistJobs(); pushJob(j, true); pump(); }
  async function get(b = {}) {
    const src = b.src === "hf" ? "hf" : b.src === "modelscope" || b.src === "ms" ? "modelscope" : "civitai";
    const kind = b.kind === "checkpoint" ? "checkpoint" : "lora";
    const clientId = /^[\w-]{8,64}$/.test(String(b.clientId || "")) ? String(b.clientId) : "";
    const cats = (Array.isArray(b.categories) ? b.categories : []).slice(0, 10).map((t) => String(t).trim().slice(0, 40)).filter(Boolean);
    // A repeated press (same page retry, or the outbox re-sending) is answered before any network call.
    const dup = (j) => ({ ok: true, deduped: true, job: toView(j) });
    if (clientId) { const j = [...jobs.values()].find((x) => x.clientId === clientId); if (j) return dup(j); }
    const early = src === "civitai" && /^\d{1,10}$/.test(String(b.versionId || "")) ? (kind === "checkpoint" ? (b.fileId ? `ckpt:civitai:v${b.versionId}:f${b.fileId}` : `ckpt:civitai:v${b.versionId}`) : `civitai:v${b.versionId}`) : "";
    const byKey = (key) => [...jobs.values()].find((x) => x.key === key && ACTIVE.includes(x.state));
    if (early && byKey(early)) return dup(byKey(early));
    let d = kind === "checkpoint" ? (ckptScan.dir || (await detectCkptDir()).dir) : (scan.dir || (await detectDir()).dir);
    if (!d) throw Object.assign(new Error(kind === "checkpoint" ? "The helper couldn't find ComfyUI's checkpoints folder. Set it in settings." : "The helper couldn't find ComfyUI's loras folder. Set it in LoRA settings."), { status: 409, fix: "folder" });
    const r = src === "hf" ? await resolveHf(b, kind) : src === "modelscope" ? await resolveMs(b, kind) : await resolveCivitai(b, kind);
    if (r.pick) return { ok: true, pick: r.pick };
    const sha = /^[0-9a-f]{64}$/.test(r.sha256 || "") ? r.sha256 : "";
    // Same version/file already in the library: nothing to do (add the category if one was chosen).
    const inst = kind === "checkpoint" ? installedCkptHashes() : installedHashes();
    if (sha && inst.has(sha)) {
      if (kind === "checkpoint") return { ok: true, already: true, item: ckptItemViewByHash(sha) };
      const hit = itemViewByHash(sha);
      const it = data.items[sha];
      if (it && cats.length) { it.categories = [...new Set([...(it.categories || []), ...cats])]; persist(); }
      return { ok: true, already: true, item: itemViewByHash(sha) || hit };
    }
    const same = [...jobs.values()].find((x) => x.key === r.key && x.state !== "discarded" && x.state !== "done");
    if (same) { const was = same.state; if (["paused", "error"].includes(was)) resumeJob(same); if (clientId && !same.clientId) same.clientId = clientId; return { ok: true, deduped: true, resumed: ["paused", "error"].includes(was), job: toView(same) }; }
    let targetSubdir = kind === "checkpoint" ? "checkpoints" : "loras";
    if (kind === "checkpoint") {
      const rp = String(r.repoPath || b.repoPath || b.hfFile || "").slice(0, 500) || repoPathOfUrl(r.url);
      ({ dir: d, sub: targetSubdir } = await routeCkptDir(d, r.fileName, rp));
    }
    const fileName = uniqueName(d, r.fileName, r.vid);
    const free = await freeBytes(d);
    if (free != null && r.size && free < r.size + MIN_FREE) throw withFix(`There isn't enough free space on the PC: this needs ${fmtB(r.size)} and the ${kind === "checkpoint" ? "checkpoints" : "loras"} drive has ${fmtB(Math.max(0, free))} free. Free some space and press Download again.`, "disk", 409);
    const url = checkDownloadUrl(r.url, { extraHosts });
    const hfPathRe = kind === "checkpoint" ? /\/resolve\/[^/]+\/.+\.(safetensors|ckpt)$/i : /\/resolve\/[^/]+\/.+\.safetensors$/i;
    if (!extraHosts.includes(url.host)) {
      if (src === "civitai" && !(/(^|\.)civitai\.com$/i.test(url.hostname) && /^\/api\/download\/models\/\d+/.test(url.pathname))) throw Object.assign(new Error("That isn't a Civitai download link."), { status: 400 });
      if (src === "hf" && !(/(^|\.)(huggingface\.co|hf\.co)$/i.test(url.hostname) && hfPathRe.test(url.pathname))) throw Object.assign(new Error("That isn't a Hugging Face file link."), { status: 400 });
      if (src === "modelscope" && !(/(^|\.)modelscope\.cn$/i.test(url.hostname) && (/^\/api\/v1\/models\/[^/]+\/[^/]+\/repo$/.test(url.pathname) || /^\/models\/[^/]+\/[^/]+\/resolve\//.test(url.pathname)))) throw Object.assign(new Error("That isn't a ModelScope file link."), { status: 400 });
    }
    r.meta.categories = cats;
    const job = { id: crypto.randomBytes(6).toString("hex"), kind, src, key: r.key, ref: r.ref, vid: r.vid, clientId, url: url.toString(), fileName, sha256: sha, size: r.size || 0, verifySize: true, meta: r.meta, civ: r.civ || null, dir: d, targetSubdir, state: "queued", got: 0, total: r.size || 0, note: r.note || "", at: Date.now() };
    queueJob(job);
    log.info?.(`[loras] queued ${kind === "checkpoint" ? "checkpoint " : ""}${fileName}`);
    return { ok: true, job: toView(job), ...(r.note ? { note: r.note } : {}) };
  }

  const partOf = (job) => path.join(job.dir, ".lmw-downloads", job.fileName + ".part");
  // One network attempt: GET (with Range when a partial file exists), following redirects by hand (every hop is
  // re-checked against the host allowlist, and the API key only goes to civitai.com). Appends to the .part file.
  async function fetchPart(job, part) {
    let have = 0; try { have = fs.statSync(part).size; } catch {}
    const ac = new AbortController();
    const link = () => ac.abort(); job.ctrl.signal.addEventListener("abort", link, { once: true });
    let stalled = false, wd = null, fh = null;
    const poke = () => { clearTimeout(wd); wd = setTimeout(() => { stalled = true; ac.abort(); }, STALL_MS); };
    try {
      poke();
      let u = new URL(job.url), res = null;
      const origin = u.hostname;
      for (let hop = 0; hop < 8; hop++) {
        const h = { "User-Agent": "lmstudio-web-helper", Accept: "*/*" };
        if (/(^|\.)civitai\.com$/i.test(u.hostname) && conf().civitaiKey) h.Authorization = "Bearer " + conf().civitaiKey;
        if (/(^|\.)(huggingface\.co|hf\.co)$/i.test(u.hostname) && u.hostname === origin && conf().hfToken) h.Authorization = "Bearer " + conf().hfToken;
        if (extraHosts.includes(u.host) && conf().civitaiKey && /^\/api\//.test(u.pathname)) h.Authorization = "Bearer " + conf().civitaiKey;
        if (conf().msToken && /(^|\.)modelscope\.cn$/i.test(u.hostname) && u.origin === new URL(MS).origin) { h.Authorization = "Bearer " + conf().msToken; h.Cookie = "m_session_id=" + conf().msToken; }
        if (have) h.Range = `bytes=${have}-`;
        res = await fetchImpl(u, { headers: h, redirect: "manual", signal: ac.signal });
        if (res.status >= 300 && res.status < 400 && res.headers.get("location")) { u = checkDownloadUrl(new URL(res.headers.get("location"), u).toString(), { extraHosts, redirect: true }); try { await res.body?.cancel(); } catch {} continue; }
        break;
      }
      if (res.status === 401 || res.status === 403) throw job.src === "civitai" ? withFix(civKeyMsg(!!conf().civitaiKey), "civkey") : job.src === "modelscope" ? withFix("ModelScope refused this download (private or access-approval model)." + (conf().msToken ? " The saved ModelScope token doesn't have access." : " Add a ModelScope token in Models → ⚙ settings if you have access."), "mstoken") : withFix("This Hugging Face file is gated. Add a token in the LoRA tab → ⚙ → Hugging Face token.", "hftoken");
      if (res.status === 404) throw Object.assign(new Error("The file isn't on the server any more (404)."), { retry: false });
      if (res.status === 416 && have) { try { await res.body?.cancel(); } catch {} return; } // already complete
      if (!res.ok) throw Object.assign(new Error(`Download failed (${res.status})`), { retry: res.status >= 500 || res.status === 429 || res.status === 408 });
      if (/text\/html/i.test(res.headers.get("content-type") || "")) throw job.src === "civitai" ? withFix(civKeyMsg(!!conf().civitaiKey), "civkey") : Object.assign(new Error("The server sent a web page instead of the file."), { retry: false });
      const append = res.status === 206 && have > 0;
      if (!append) have = 0;
      const len = Number(res.headers.get("content-length")) || 0;
      job.total = len ? len + have : job.total; job.got = have;
      const free = await freeBytes(job.dir);
      const need = job.total ? job.total - have : 0;
      if (free != null && need > 0 && free < need + MIN_FREE) { try { await res.body?.cancel(); } catch {} throw withFix(`There isn't enough free space on the PC: this needs ${fmtB(need)} more and the ${job.kind === "checkpoint" ? "checkpoints" : "loras"} drive has ${fmtB(Math.max(0, free))} free. Free some space and press Download again.`, "disk"); }
      fh = await fsp.open(part, append ? "a" : "w", 0o600);
      let t0 = Date.now(), g0 = have;
      for await (const c of res.body) {
        poke();
        await fh.write(c);
        job.got += c.length;
        const dt = Date.now() - t0; if (dt > 1000) { job.speed = ((job.got - g0) * 1000) / dt; t0 = Date.now(); g0 = job.got; }
        if (job.got > 30 * 1024 ** 3) throw Object.assign(new Error("That file is too big."), { retry: false });
        pushJob(job);
      }
      if (job.total && job.got < job.total) throw Object.assign(new Error("The connection ended early"), { retry: true });
    } catch (e) {
      if (stalled && !job.ctrl.signal.aborted) throw Object.assign(new Error("The download stalled"), { retry: true });
      throw e;
    } finally { clearTimeout(wd); job.ctrl?.signal.removeEventListener("abort", link); try { await fh?.close(); } catch {} }
  }
  async function run(job) {
    const awake = keepAwake?.acquire("downloading " + (job.meta?.name || job.fileName || "a LoRA")) || (() => {}); // released in finally{}: done, error, cancel
    job.ctrl = new AbortController(); job.state = "downloading"; job.error = ""; job.fix = ""; job.speed = 0; job.running = true;
    if (!/^Picked /.test(job.note || "")) job.note = "";
    pushJob(job, true);
    log.info?.(`[loras] downloading ${job.fileName}`);
    const part = partOf(job);
    try {
      try { fs.mkdirSync(path.dirname(part), { recursive: true }); } catch (e) { throw plainError(e, job); }
      const keepNote = job.note;
      for (let attempt = 0; ; attempt++) {
        try { await fetchPart(job, part); break; }
        catch (e0) {
          const e = plainError(e0, job);
          if (job.ctrl.signal.aborted || e.fix || !retryable(e)) throw e;
          if (attempt >= MAX_RETRIES) throw Object.assign(new Error(`The connection kept dropping (${fmtB(job.got)} of ${job.total ? fmtB(job.total) : "?"} saved). Press Retry to continue from where it stopped.`), { retry: false });
          const wait = Math.min(30000, RETRY_BASE * 2 ** attempt);
          job.speed = 0; job.note = `Connection problem, retrying in ${Math.max(1, Math.round(wait / 1000))} s (${attempt + 1}/${MAX_RETRIES})`; pushJob(job, true);
          await sleepAbortable(wait, job.ctrl.signal);
          job.note = keepNote; pushJob(job, true);
        }
      }
      job.state = "verifying"; job.speed = 0; pushJob(job, true);
      if (/\.safetensors$/i.test(job.fileName)) {
        await readSafetensorsHeader(part).catch(() => { throw Object.assign(new Error("The downloaded file isn't a valid .safetensors file."), { retry: false }); });
      } else {
        const sz0 = fs.statSync(part).size;
        if (sz0 < 16) throw Object.assign(new Error("The downloaded checkpoint file is empty."), { retry: false });
      }
      if (job.verifySize && job.size) { const sz = fs.statSync(part).size; if (Math.abs(sz - job.size) > Math.max(2048, job.size * 0.001)) { try { fs.unlinkSync(part); } catch {} throw new Error(`The file size (${fmtB(sz)}) doesn't match what the site lists (${fmtB(job.size)}), so it was deleted. Press Download again.`); } }
      const hash = await sha256File(part, job.ctrl.signal);
      if (job.sha256 && hash !== job.sha256) { try { fs.unlinkSync(part); } catch {} throw new Error("The file's SHA256 didn't match, so it was deleted. Press Download again."); }
      const isCkpt = job.kind === "checkpoint";
      const instSet = isCkpt ? installedCkptHashes() : installedHashes();
      if (instSet.has(hash)) { try { fs.unlinkSync(part); } catch {} job.hash = hash; job.state = "done"; job.note = "Already in your library"; job.got = job.total = job.total || job.got; log.info?.(`[loras] ${job.fileName}: already in the library`); return; }
      const dest = path.join(job.dir, job.fileName);
      if (fs.existsSync(dest)) throw new Error(`${job.fileName} is already in the ${isCkpt ? (job.targetSubdir || "checkpoints") : "loras"} folder.`);
      await fsp.rename(part, dest);
      job.hash = hash; job.got = job.total = fs.statSync(dest).size;
      const st = fs.statSync(dest);
      const f = { rel: job.fileName, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
      let it;
      // Files routed to vae / text_encoders / diffusion_models / clip_vision aren't checkpoints: don't register them as such.
      const routedOut = isCkpt && !!ckptScan.dir && path.resolve(ckptScan.dir) !== path.resolve(job.dir);
      if (routedOut) {
        it = {};
      } else if (isCkpt) {
        let base = job.meta.base || LC.baseFromName(f.rel) || "", baseSrc = job.meta.base ? (job.src === "civitai" ? "civitai" : job.src) : (base ? "name" : "");
        if (/\.safetensors$/i.test(dest)) {
          try { const h0 = await readSafetensorsHeader(dest); const b0 = LC.baseFromMeta(h0.meta, h0.keys); if (b0 && !job.meta.base) { base = b0; baseSrc = "file"; } } catch {}
        }
        data.ckptFiles[f.rel] = { size: f.size, mtimeMs: f.mtimeMs, hash, base, baseSrc, metaRead: true };
        it = (data.ckptItems[hash] ||= { hash, file: f.rel, addedAt: Date.now() });
        it.file = f.rel; it.size = f.size; it.source = job.src; it.addedAt = Date.now();
        if (base) { it.base = base; it.baseSrc = baseSrc; }
        if (ckptScan.dir === job.dir && !ckptScan.files.some((x) => x.rel === f.rel)) ckptScan.files.push(f);
      } else {
        data.files[f.rel] = { size: f.size, mtimeMs: f.mtimeMs, hash };
        it = ensureItem(hash, f);
        it.source = job.src; it.addedAt = Date.now();
        it.triggers = LC.mergeWords(it.triggers, job.meta.triggers.map((w) => ({ w, on: true, src: job.src === "civitai" ? "civitai" : "user" })));
        if (job.meta.categories?.length) it.categories = [...new Set([...(it.categories || []), ...job.meta.categories])];
        await readMeta(it, dest);
        if (job.meta.base) { it.base = job.meta.base; it.baseSrc = job.src === "civitai" ? "civitai" : job.src; } // what the site says beats a guess from tensor names
        if (scan.dir === job.dir && !scan.files.some((x) => x.rel === f.rel)) scan.files.push(f);
      }
      if (!routedOut) {
      if (job.civ) it.civitai = { found: true, at: Date.now(), infoV: INFO_V, ...job.civ };
      if (!isCkpt && job.src === "civitai" && !job.civ) queueLookup(hash);
      else if (job.meta.image) {
        let u = job.meta.image; if (/image\.civitai\.com/.test(u)) u = u.replace(/\/(width|original)=[^/]*\//, "/width=450/");
        await storePreview(it, await fetchImage(u)).catch((e) => log.warn?.(`[loras] preview for ${job.fileName}: ${e.message}`));
      }
      if (job.civ?.images?.length > 1) saveExtraPreviews(it, job.civ.images).catch(() => {});
      else if ((job.src === "hf" || job.src === "modelscope") && Array.isArray(job.meta.images) && job.meta.images.length > 1 && it.preview) saveExtraPreviews(it, [job.meta.image, ...job.meta.images.filter((u) => u !== job.meta.image)]).catch(() => {});
      if (job.src === "hf") {
        const repo = /^https:\/\/huggingface\.co\/([^/]+\/[^/?#]+)/.exec(job.meta.url || "")?.[1] || "";
        const owner = repo.split("/")[0] || job.meta.author || "";
        it.hf = { ...(it.hf || {}), author: owner, authorUrl: owner ? `https://huggingface.co/${encodeURIComponent(owner)}` : "", name: job.meta.name || repo, url: job.meta.url || (repo ? `https://huggingface.co/${repo}` : ""), tags: job.meta.tags || [], ...(job.meta.description ? { description: job.meta.description } : {}), at: Date.now(), infoV: INFO_V };
        persist();
        if (repo) hfInfoLater(hash, repo);
      }
      if (job.src === "modelscope") {
        const repo = String(job.meta.repo || /^https:\/\/modelscope\.cn\/models\/([^/?#]+\/[^/?#]+)/.exec(job.meta.url || "")?.[1] || "");
        const owner = repo.split("/")[0] || job.meta.author || "";
        it.hf = { ...(it.hf || {}), site: "modelscope", author: owner, authorUrl: owner ? "https://modelscope.cn/profile/" + encodeURIComponent(owner) : "", name: job.meta.name || repo, url: repo ? "https://modelscope.cn/models/" + repo : job.meta.url || "", tags: job.meta.tags || [], ...(job.meta.description ? { description: job.meta.description } : {}), at: Date.now(), infoV: INFO_V };
        persist();
      }
      }
      job.state = "done"; job.note = routedOut ? `Saved to models/${job.targetSubdir || path.basename(job.dir)}` : "";
      persist();
      log.info?.(`[loras] downloaded ${isCkpt ? "checkpoint " : ""}${job.fileName}${routedOut ? " into models/" + (job.targetSubdir || path.basename(job.dir)) : ""}`);
    } catch (e0) {
      const e = plainError(e0, job);
      if (job.ctrl?.signal.aborted) { job.state = job.discard ? "discarded" : "paused"; job.error = ""; job.note = ""; }
      else { job.state = "error"; job.error = String(e.message || e).slice(0, 300); job.fix = e.fix || ""; job.note = ""; log.warn?.(`[loras] ${job.fileName}: failed (${job.error.slice(0, 120)})`); }
      if (job.discard) { try { fs.unlinkSync(part); } catch {} jobs.delete(job.id); }
    } finally {
      awake();
      job.ctrl = null; job.speed = 0; job.running = false; persistJobs(); pushJob(job, true);
      if (job.state === "done") emitChange();
      pump();
    }
  }
  function jobAction(id, act) {
    const job = jobs.get(id); if (!job) throw Object.assign(new Error("No such download"), { status: 404 });
    if (act === "cancel") { job.ctrl?.abort(); if (!job.ctrl) { job.state = "paused"; persistJobs(); pushJob(job, true); } }
    else if (act === "resume") { if (["paused", "error"].includes(job.state)) resumeJob(job); }
    else if (act === "discard") {
      // Gone at once (the answer below and the pushed "cancelled" event agree); a running download unwinds in the background.
      job.discard = true; job.ctrl?.abort();
      if (!job.ctrl) { try { fs.unlinkSync(partOf(job)); } catch {} }
      job.state = "discarded"; jobs.delete(id); persistJobs(); pushJob(job, true);
    }
    else throw Object.assign(new Error("Unknown action"), { status: 400 });
    return { ok: true, jobs: jobsView() };
  }

  // ---------- HTTP ----------
  async function route(req, res, url, { send, readJson, cors }) {
    const p = url.pathname.replace(/\/+$/, "");
    const nc = { ...cors, "Cache-Control": "private, no-store" };
    const cc = { ...cors, "Cache-Control": "private, no-cache" };
    const sid = String(req.headers["x-lmw-vault"] || "");
    // 1.6.2: a successful answer is always a JSON object, and lists the page reads (items, jobs, …) are always arrays.
    const LISTS = ["items", "jobs", "categories", "stacks", "files"];
    const ok = (body, { etag = false } = {}) => {
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        log.warn?.(`[loras] ${req.method} ${p} produced ${body === null ? "null" : Array.isArray(body) ? "a list" : typeof body} instead of an object; sending an empty library answer`);
        body = { ok: true, items: [], jobs: [], categories: data.categories || [], stacks: data.stacks || [] };
      }
      for (const k of LISTS) if (k in body && !Array.isArray(body[k])) { log.warn?.(`[loras] ${req.method} ${p}: "${k}" wasn't a list; sent []`); body[k] = []; }
      if ((p === "/api/loras" || p === "/api/loras/jobs") && !Array.isArray(body.jobs)) body.jobs = [];
      return send(res, 200, body, etag ? cc : nc, etag ? { etag: true } : undefined);
    };
    try {
      if (p === "/api/loras" && req.method === "GET") { if (url.searchParams.get("rescan") === "1") await rescan(true); return ok(await list(), { etag: true }); }
      if (p === "/api/loras/jobs" && req.method === "GET") return ok({ ok: true, jobs: jobsView(), hashing: { pending: hashQ.length + (hashing ? 1 : 0) } });
      if (p === "/api/loras/browse" && req.method === "GET") return ok(await browse(Object.fromEntries(url.searchParams)), { etag: true });
      if (p === "/api/loras/hf" && req.method === "GET") return ok(await hfRepo(url.searchParams.get("repo"), { readme: url.searchParams.get("readme") === "1", kind: url.searchParams.get("kind") || "" }));
      if (p === "/api/loras/ms" && req.method === "GET") return ok(await msRepo(url.searchParams.get("repo"), { readme: url.searchParams.get("readme") === "1", kind: url.searchParams.get("kind") || "" }));
      if (p === "/api/loras/ckpt" && req.method === "GET") return ok(await ckptBase(url.searchParams.get("name")));
      if (p === "/api/loras/checkpoints" && req.method === "GET") { if (url.searchParams.get("rescan") === "1") await rescanCkpts(true); return ok(await listCkpts(), { etag: true }); }
      const cim = p.match(/^\/api\/loras\/checkpoints\/item\/(.+)$/);
      if (cim && req.method === "GET") return ok(await ckptItemDetail(decodeURIComponent(cim[1])), { etag: true });
      const cpm = p.match(/^\/api\/loras\/checkpoints\/preview\/([^/]+?)(?:\/([1-5]))?$/);
      if (cpm && req.method === "GET") {
        const cid = decodeURIComponent(cpm[1]);
        const r = await readCkptPreviewN(cid, Number(cpm[2] || 0), sid);
        const wq = url.searchParams.get("w");
        const prog = isProgressiveFmt(url.searchParams.get("fmt"));
        if ((wq || prog) && previews) {
          const w = wq ? previewWidth(wq) : 0;
          const quality = previewQuality(url.searchParams.get("q"));
          const pv = await previews.get(`ckpt:${cid}:${cpm[2] || 0}:${crypto.createHash("sha1").update(r.body).digest("hex").slice(0, 16)}`, w, async () => r.body, { memoryOnly: true, quality, progressive: prog });
          if (!pv.original) {
            res.writeHead(200, { ...nc, "Content-Type": "image/jpeg", "Content-Length": pv.buf.length, "X-Content-Type-Options": "nosniff", "X-LMW-Preview": "1" });
            return res.end(pv.buf);
          }
        }
        res.writeHead(200, { ...Object.fromEntries(Object.entries(nc).filter(([k]) => k.toLowerCase() !== "content-type")), "Content-Type": r.mime, "Content-Length": r.body.length, "X-Content-Type-Options": "nosniff" });
        return res.end(r.body);
      }
      const im = p.match(/^\/api\/loras\/item\/(.+)$/);
      if (im && req.method === "GET") return ok(itemDetail(im[1]), { etag: true });
      if (p === "/api/loras/hfimg" && req.method === "GET") {
        const r = await hfImage(url.searchParams.get("u"), url.searchParams.get("w"), url.searchParams.get("q"), url.searchParams.get("fmt"));
        res.writeHead(200, { ...Object.fromEntries(Object.entries(nc).filter(([k]) => k.toLowerCase() !== "content-type")), "Content-Type": r.mime, "Content-Length": r.body.length, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600" });
        return res.end(r.body);
      }
      const pm = p.match(/^\/api\/loras\/preview\/([0-9a-f]{64})(?:\/([1-5]))?$/);
      if (pm && req.method === "GET") {
        const r = await readPreviewN(pm[1], Number(pm[2] || 0), sid);   // 423 when the vault is locked (readItem checks the session)
        const wq = url.searchParams.get("w");
        const prog = isProgressiveFmt(url.searchParams.get("fmt"));
        if ((wq || prog) && previews) {
          // 1.7.3+ / 1.9.5+: downscaled / progressive JPEG preview. Memory-only: LoRA previews are protected like
          // the vault when protection is on, so nothing new is written to disk in plain form.
          const w = wq ? previewWidth(wq) : 0;
          const quality = previewQuality(url.searchParams.get("q"));
          const pv = await previews.get(`lora:${pm[1]}:${pm[2] || 0}:${crypto.createHash("sha1").update(r.body).digest("hex").slice(0, 16)}`, w, async () => r.body, { memoryOnly: true, quality, progressive: prog });
          if (!pv.original) {
            res.writeHead(200, { ...nc, "Content-Type": "image/jpeg", "Content-Length": pv.buf.length, "X-Content-Type-Options": "nosniff", "X-LMW-Preview": "1" });
            return res.end(pv.buf);
          }
        }
        res.writeHead(200, { ...Object.fromEntries(Object.entries(nc).filter(([k]) => k.toLowerCase() !== "content-type")), "Content-Type": r.mime, "Content-Length": r.body.length, "X-Content-Type-Options": "nosniff" });
        return res.end(r.body);
      }
      if (req.method !== "POST") return send(res, 404, { error: "Not found" }, nc);
      const b = await readJson(req);
      if (p === "/api/loras/rescan") { await rescan(true); return ok(await list()); }
      if (p === "/api/loras/item") return ok({ ok: true, item: patch(String(b.id || ""), b.patch || {}) });
      if (p === "/api/loras/used") return ok(used(Array.isArray(b.files) ? b.files.map(String) : []));
      if (p === "/api/loras/lookup") return ok({ ok: true, item: await lookup(String(b.id || "")) });
      if (p === "/api/loras/delete") return ok(await remove(String(b.id || ""), sid));
      if (p === "/api/loras/rename") return ok(await rename(String(b.id || ""), b.name, b.file));
      if (p === "/api/loras/categories") return ok(categories(b));
      if (p === "/api/loras/stacks") return ok(stacks(b));
      if (p === "/api/loras/config") return ok(await setConfig(b));
      if ((p === "/api/loras/checkpoints/sort" || p === "/api/checkpoints/sort") && req.method === "POST") return ok(await sortCkpts(b && typeof b === "object" ? b : {}));
      if (p === "/api/loras/checkpoints/rescan") { await rescanCkpts(true); return ok(await listCkpts()); }
      if (p === "/api/loras/checkpoints/rename") return ok(await renameCkpt(String(b.id || ""), b.name, b.file));
      if (p === "/api/loras/checkpoints/delete") return ok(await removeCkpt(String(b.id || ""), sid, b.file));
      if (p === "/api/loras/checkpoints/lookup") return ok({ ok: true, item: await lookupCkpt(String(b.id || ""), b.file) });
      if (p === "/api/loras/download") return ok(await download(b));
      if (p === "/api/loras/get") return ok(await get(b));
      const jm = p.match(/^\/api\/loras\/jobs\/([0-9a-f]{12})\/(cancel|resume|discard)$/);
      if (jm) return ok(jobAction(jm[1], jm[2]));
      return send(res, 404, { error: "Not found" }, nc);
    } catch (e) {
      const st = e.status || (e.locked ? 423 : 500);
      if (st >= 500) log.warn?.(`[loras] ${req.method} ${p} failed: ${e.stack || e.message || e}`);
      if (res.headersSent) { try { res.end(); } catch {} return; }
      return send(res, st, { error: e.message || String(e), locked: !!e.locked, ...(e.fix ? { fix: e.fix } : {}) }, nc);
    }
  }
  function boot() { rescan().catch(() => {}); for (const j of jobs.values()) if (j.state === "paused" && !fs.existsSync(partOf(j))) jobs.delete(j.id); }
  // ---------- Create LoRA (1.7.14): a LoRA trained on the rig joins the library ----------
  async function loraDir() { const d = scan.dir || (await detectDir()).dir; if (!d) throw Object.assign(new Error("The helper couldn't find ComfyUI's loras folder. Set it in LoRA ⚙ settings."), { status: 409, fix: "dir" }); return d; }
  async function importTrained(src, { fileName, triggers = [], base = "", categories = [] } = {}) {
    const d = await loraDir();
    let name = LC.safeLoraName(String(fileName || "trained").replace(/\.safetensors$/i, "") + ".safetensors");
    for (let i = 2; fs.existsSync(path.join(d, name)); i++) name = LC.safeLoraName(String(fileName).replace(/\.safetensors$/i, "") + "-" + i + ".safetensors");
    const dest = path.join(d, name), part = dest + ".part";
    await fsp.copyFile(src, part); await fsp.rename(part, dest);
    const hash = await sha256File(dest);
    const st = fs.statSync(dest);
    const f = { rel: name, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
    data.files[f.rel] = { size: f.size, mtimeMs: f.mtimeMs, hash };
    const it = ensureItem(hash, f);
    it.source = "trained"; it.addedAt = Date.now();
    it.triggers = LC.mergeWords(it.triggers, triggers.filter(Boolean).map((w) => ({ w, on: true, src: "user" })));
    if (categories.length) it.categories = [...new Set([...(it.categories || []), ...categories])];
    await readMeta(it, dest);
    if (base) { it.base = base; it.baseSrc = "trained"; }
    if (scan.dir === d && !scan.files.some((x) => x.rel === f.rel)) scan.files.push(f);
    persist(true); emitChange();
    return { file: name, hash };
  }
  // Checkpoints folder (models/checkpoints): the base model to train on or generate with.
  async function sortCkpts(b = {}) {
    if (!ckptScan.dir) await rescanCkpts();
    const d = ckptScan.dir || (await detectCkptDir()).dir;
    const names = Array.isArray(b.names) ? b.names.slice(0, 2000).map((n) => String(n)) : undefined;
    const r = await sortMisplacedCheckpoints(d, { names, dryRun: b.dryRun === true });
    if (!r.dryRun && r.moved.length) {
      for (const m of r.moved) {
        const rel = m.name.split("/").join(path.sep);
        const cf = data.ckptFiles[rel];
        delete data.ckptFiles[rel];
        const h = cf?.hash;
        if (h && data.ckptItems[h]?.file === rel) delete data.ckptItems[h];
        delete data.ckptItems["c:" + slPath(rel)];
      }
      await rescanCkpts(true);
      persist(true); emitChange();
    }
    return r;
  }
  async function ckptDir() { const d = ckptScan.dir || (await detectCkptDir()).dir; if (!d) throw Object.assign(new Error("The helper couldn't find ComfyUI's checkpoints folder. Set it in settings."), { status: 409, fix: "folder" }); return d; }
  async function ckptFiles() {
    const d = (await detectCkptDir().catch(() => ({ dir: "" }))).dir || (await loraDir().then((l) => path.join(path.dirname(l), "checkpoints")).catch(() => ""));
    if (!d) return [];
    return walk(d).filter((f) => /\.safetensors$/i.test(f.rel)).map((f) => ({ name: f.rel.split(path.sep).join("/"), size: f.size, full: path.join(d, f.rel) }));
  }

  return { sortCkpts, route, boot, rescan, rescanCkpts, importTrained, ckptFiles, ckptDir, loraDir, list, listCkpts, ckptItemDetail, renameCkpt, removeCkpt, lookupCkpt, patch, used, categories, stacks, browse, hfRepo, msRepo, download, get, onDl, onChange, jobsView, jobAction, ckptBase, lookup, listForTools, remove, rename, setConfig, itemDetail, _data: () => data, _jobs: jobs, _pump: () => Promise.all([hashing, looking]) };
}
