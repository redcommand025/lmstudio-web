// LoRA library for the LM Studio Web helper (1.6.0).
//   GET  /api/loras                → library: files in ComfyUI's loras folder + per-file metadata, categories, stacks
//   POST /api/loras/item           → { id, patch } edit categories, trigger words, auto-add, favorite, strengths, base
//   POST /api/loras/used           → { files } bump use counts / last used
//   POST /api/loras/rescan | lookup { id } | delete { id } | categories | stacks | config { dir, civitaiKey, hfToken }
//   GET  /api/loras/preview/<id>   → preview image (vault-encrypted at rest; needs the vault session when locked)
//   GET  /api/loras/ckpt?name=     → base model of a checkpoint
//   GET  /api/loras/browse         → search Civitai / Hugging Face (normalised, descriptions as plain text)
//   GET  /api/loras/hf?repo=       → .safetensors files of a Hugging Face repo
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

export const STARTER_CATEGORIES = ["Pokemon_anthro", "Pokemon_feral"];
const EXT = /\.(safetensors|pt|ckpt)$/i;
const MAX_HEADER = 100 * 1024 * 1024;
const MAX_PREVIEW = 12 * 1024 * 1024;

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

export function makeLoras({ cfg, save, dir, vault = null, comfyBase = () => "http://127.0.0.1:8188", log = console, fetchImpl = (...a) => fetch(...a), env = process.env }) {
  const FILE = path.join(dir, "loras.json");
  const PDIR = path.join(dir, "lora-previews");
  const CIV = (env.LMW_CIVITAI_BASE || "https://civitai.com").replace(/\/+$/, "");
  const HF = (env.LMW_HF_BASE || "https://huggingface.co").replace(/\/+$/, "");
  const extraHosts = String(env.LMW_LORA_TEST_HOSTS || "").split(",").map((s) => s.trim()).filter(Boolean);
  let data = load();
  let saveT = null;
  function load() {
    let d = {};
    try { d = JSON.parse(fs.readFileSync(FILE, "utf8")) || {}; } catch {}
    d.v = 1; d.items ||= {}; d.files ||= {}; d.stacks ||= []; d.downloads ||= [];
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
  function yamlLoras(root) {
    // extra_model_paths.yaml: "<name>:\n  base_path: X\n  loras: models/loras" (tiny parser for this shape only)
    const out = [];
    let txt = ""; try { txt = fs.readFileSync(path.join(root, "extra_model_paths.yaml"), "utf8"); } catch { return out; }
    let base = "";
    for (const raw of txt.split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, "");
      if (/^\S/.test(line)) base = "";
      const b = /^\s+base_path:\s*["']?(.+?)["']?\s*$/.exec(line); if (b) base = b[1];
      const l = /^\s+loras:\s*[|>]?\s*["']?(.*?)["']?\s*$/.exec(line);
      if (l && l[1]) for (const p of l[1].split(/\s+(?=[A-Za-z]:|\/)/)) out.push(path.isAbsolute(p) ? p : path.join(base || root, p));
    }
    return out;
  }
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
  function inside(root, rel) {
    const f = path.resolve(root, rel);
    if (f !== root && !f.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) throw Object.assign(new Error("That file isn't in the loras folder."), { status: 400 });
    return f;
  }
  function walk(root, sub = "", out = [], depth = 0) {
    let ents = []; try { ents = fs.readdirSync(path.join(root, sub), { withFileTypes: true }); } catch { return out; }
    for (const e of ents) {
      if (e.name.startsWith(".")) continue;
      const rel = sub ? path.join(sub, e.name) : e.name;
      if (e.isDirectory() && depth < 6) walk(root, rel, out, depth + 1);
      else if (e.isFile() && EXT.test(e.name)) { try { const st = fs.statSync(path.join(root, rel)); out.push({ rel, size: st.size, mtimeMs: Math.round(st.mtimeMs) }); } catch {} }
    }
    return out;
  }

  // ---------- scanning, hashing, metadata ----------
  let scan = { files: [], dir: "", how: "", at: 0 };
  const hashQ = []; let hashing = null; let hashTotal = 0;
  const lookQ = []; let looking = null;
  async function rescan(force = false) {
    const d = await detectDir(force);
    scan = { files: d.dir ? walk(d.dir) : [], dir: d.dir || "", how: d.how || "", at: Date.now() };
    for (const f of scan.files) {
      const c = data.files[f.rel];
      if (c && c.size === f.size && c.mtimeMs === f.mtimeMs && c.hash) { ensureItem(c.hash, f); continue; }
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
    } catch (e) { it.metaError = e.message; }
  }
  function queueLookup(hash) { if (!lookQ.includes(hash)) lookQ.push(hash); pumpLook(); }
  async function pumpLook() {
    if (looking) return;
    looking = (async () => { while (lookQ.length) { const h = lookQ.shift(); try { await civitaiLookup(h); } catch (e) { log.warn?.(`[loras] Civitai lookup failed: ${e.message}`); } await new Promise((r) => setTimeout(r, 300)); } })().finally(() => { looking = null; });
  }
  const civHeaders = () => (conf().civitaiKey ? { Authorization: "Bearer " + conf().civitaiKey } : {});
  async function getJson(url, headers = {}, timeout = 15000) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeout);
    try {
      const r = await fetchImpl(url, { headers: { Accept: "application/json", "User-Agent": "lmstudio-web-helper", ...headers }, signal: ctrl.signal });
      const txt = await r.text();
      let j = null; try { j = JSON.parse(txt); } catch {}
      return { status: r.status, ok: r.ok, j };
    } finally { clearTimeout(t); }
  }
  async function civitaiLookup(hash) {
    const it = data.items[hash]; if (!it) return null;
    const r = await getJson(`${CIV}/api/v1/model-versions/by-hash/${hash}`, civHeaders());
    if (r.status === 404 || (r.ok && !r.j?.id)) { it.civitai = { found: false, at: Date.now() }; persist(); return it; }
    if (!r.ok) throw new Error(`Civitai answered ${r.status}`);
    const v = r.j;
    let tags = [], desc = v.description || "", nsfw = !!v.model?.nsfw;
    if (v.modelId) { try { const m = await getJson(`${CIV}/api/v1/models/${v.modelId}`, civHeaders()); if (m.ok && m.j) { tags = (m.j.tags || []).map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean).slice(0, 20); desc = desc || m.j.description || ""; nsfw = nsfw || !!m.j.nsfw; } } catch {} }
    it.civitai = { found: true, at: Date.now(), modelId: v.modelId, versionId: v.id, name: String(v.model?.name || "").slice(0, 200), version: String(v.name || "").slice(0, 120), url: v.modelId ? `https://civitai.com/models/${v.modelId}?modelVersionId=${v.id}` : "", tags: tags.map((t) => String(t).slice(0, 40)), nsfw, description: htmlToText(desc, 1500), baseModel: String(v.baseModel || "") };
    it.triggers = LC.mergeWords(it.triggers, (v.trainedWords || []).flatMap((w) => LC.splitWords(w)).map((w) => ({ w, on: true, src: "civitai" })));
    const b = LC.normBase(v.baseModel);
    if (b && it.baseSrc !== "user") { it.base = b; it.baseSrc = "civitai"; }
    if (!it.preview) await savePreviewFrom(it, v.images || []).catch((e) => log.warn?.(`[loras] preview: ${e.message}`));
    persist();
    return it;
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
    if (!extraHosts.includes(url.host) && !/(^|\.)civitai\.com$|(^|\.)huggingface\.co$|(^|\.)hf\.co$/i.test(url.hostname)) throw new Error("preview host not allowed");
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
    const todo = Object.values(data.items).filter((it) => it.preview?.file);
    if (!todo.length) return Promise.resolve();
    migrating = (async () => {
      for (const it of todo) {
        const f = path.join(PDIR, path.basename(it.preview.file));
        try { const buf = fs.readFileSync(f); const r = await vault.storePrivate(buf, { lora: true }); buf.fill(0); it.preview = { vault: r.id }; fs.rmSync(f, { force: true }); } catch (e) { log.warn?.("[loras] couldn't move a preview into the vault: " + e.message); }
      }
      persist();
    })().finally(() => { migrating = null; });
    return migrating;
  }

  // ---------- library API ----------
  function view(it, f) {
    const c = it.civitai || null;
    return {
      id: it.hash || "f:" + f.rel, hash: it.hash || "", file: f.rel, size: f.size, mtime: f.mtimeMs,
      name: path.basename(f.rel).replace(EXT, ""), addedAt: it.addedAt || f.mtimeMs, lastUsed: it.lastUsed || 0, uses: it.uses || 0,
      categories: it.categories || [], triggers: it.triggers || [], autoAdd: it.autoAdd !== false, favorite: !!it.favorite,
      strength: it.strength ?? 1, clipStrength: it.clipStrength ?? it.strength ?? 1, base: it.base || "", baseSrc: it.baseSrc || "",
      civitai: c ? { found: !!c.found, name: c.name || "", version: c.version || "", url: c.url || "", tags: c.tags || [], nsfw: !!c.nsfw, description: c.description || "", baseModel: c.baseModel || "", modelId: c.modelId || null } : null,
      preview: !!it.preview, hashing: !it.hash, source: it.source || "",
    };
  }
  async function list() {
    if (!scan.at || Date.now() - scan.at > 30_000) await rescan();
    await migratePlain();
    const items = scan.files.map((f) => { const h = data.files[f.rel]?.hash; const it = (h && data.items[h]) || data.items["f:" + f.rel] || {}; return view(h ? { ...it, hash: h } : it, f); });
    return {
      ok: true, dir: scan.dir, dirHow: scan.how, dirSet: !!conf().dir, items, categories: data.categories, stacks: data.stacks,
      hashing: { pending: hashQ.length + (hashing ? 1 : 0), total: hashTotal }, looking: lookQ.length + (looking ? 1 : 0),
      civitaiKey: !!conf().civitaiKey, hfToken: !!conf().hfToken, jobs: jobsView(), vault: !!vault?.active?.(),
    };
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
    persist();
    const f = scan.files.find((x) => x.rel === it.file || data.files[x.rel]?.hash === it.hash || "f:" + x.rel === id);
    return f ? view(it, f) : null;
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
  function stacks(b = {}) {
    if (!Array.isArray(b.stacks)) throw Object.assign(new Error("stacks must be a list"), { status: 400 });
    data.stacks = b.stacks.slice(0, 100).map((s) => ({
      id: /^[\w-]{4,40}$/.test(String(s.id || "")) ? String(s.id) : crypto.randomBytes(6).toString("hex"),
      name: String(s.name || "Stack").trim().slice(0, 60) || "Stack", at: Number(s.at) || Date.now(),
      loras: (s.loras || []).slice(0, 20).map((l) => ({ name: String(l.name || "").slice(0, 300), strength: num(l.strength, 1), clipStrength: num(l.clipStrength ?? l.strength, 1) })).filter((l) => l.name),
    }));
    persist();
    return { ok: true, stacks: data.stacks };
  }
  async function lookup(id) {
    const it = data.items[id]; if (!it) throw Object.assign(new Error("Wait for this LoRA to finish hashing first."), { status: 409 });
    const f = scan.files.find((x) => data.files[x.rel]?.hash === id);
    if (f) { it.metaAt = 0; await readMeta(it, path.join(scan.dir, f.rel)); }
    try { await civitaiLookup(id); } catch (e) { persist(); throw Object.assign(new Error("Civitai lookup failed: " + e.message), { status: 502 }); }
    return f ? view(it, f) : null;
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
      dirCache = null;
    }
    if ("civitaiKey" in b) { const k = String(b.civitaiKey || "").trim(); if (k && !/^[\w-]{10,200}$/.test(k)) throw Object.assign(new Error("That doesn't look like a Civitai API key."), { status: 400 }); if (k) c.civitaiKey = k; else delete c.civitaiKey; }
    if ("hfToken" in b) { const k = String(b.hfToken || "").trim(); if (k && !/^hf_[\w]{10,200}$/.test(k)) throw Object.assign(new Error("Hugging Face tokens start with hf_."), { status: 400 }); if (k) c.hfToken = k; else delete c.hfToken; }
    save();
    await rescan(true);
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

  // ---------- Browse ----------
  const CIV_SORT = { rated: "Highest Rated", downloads: "Most Downloaded", newest: "Newest" };
  const CIV_BASES = { "SD 1.5": "SD 1.5", SDXL: "SDXL 1.0", Pony: "Pony", Illustrious: "Illustrious", NoobAI: "NoobAI", Flux: "Flux.1 D", "SD 3.5": "SD 3.5", "SD 3": "SD 3", "SD 2.x": "SD 2.1" };
  const installedHashes = () => new Set(scan.files.map((f) => String(data.files[f.rel]?.hash || "").toLowerCase()).filter(Boolean));
  function civFile(f) {
    return { id: f.id, name: String(f.name || ""), size: Math.round((Number(f.sizeKB) || 0) * 1024), sha256: String(f.hashes?.SHA256 || "").toLowerCase(), url: String(f.downloadUrl || ""), primary: !!f.primary, ok: /\.safetensors$/i.test(String(f.name || "")) };
  }
  async function browse(q = {}) {
    const src = q.src === "hf" ? "hf" : "civitai";
    const inst = installedHashes();
    if (src === "civitai") {
      const u = new URL(CIV + "/api/v1/models");
      u.searchParams.set("types", "LORA"); u.searchParams.set("limit", String(Math.min(40, Number(q.limit) || 24)));
      if (q.q) u.searchParams.set("query", String(q.q).slice(0, 100));
      u.searchParams.set("sort", CIV_SORT[q.sort] || "Highest Rated");
      if (q.period && /^(AllTime|Year|Month|Week|Day)$/.test(q.period)) u.searchParams.set("period", q.period);
      if (q.base && CIV_BASES[q.base]) u.searchParams.set("baseModels", CIV_BASES[q.base]);
      u.searchParams.set("nsfw", q.nsfw === "1" ? "true" : "false");
      if (q.cursor) u.searchParams.set("cursor", String(q.cursor).slice(0, 200));
      const r = await getJson(u.toString(), civHeaders(), 20000);
      if (!r.ok) throw Object.assign(new Error(r.j?.error || `Civitai answered ${r.status}`), { status: 502 });
      const items = (r.j?.items || []).map((m) => {
        const versions = (m.modelVersions || []).slice(0, 6).map((v) => ({ id: v.id, name: String(v.name || "").slice(0, 120), base: LC.normBase(v.baseModel) || String(v.baseModel || ""), baseModel: String(v.baseModel || ""), triggers: (v.trainedWords || []).flatMap((w) => LC.splitWords(w)).slice(0, 20), files: (v.files || []).map(civFile).filter((f) => f.ok), image: pickImage(v.images || [])?.url || "" }));
        const v0 = versions[0] || {};
        return {
          src: "civitai", id: String(m.id), name: String(m.name || "").slice(0, 200), creator: String(m.creator?.username || "").slice(0, 80), nsfw: !!m.nsfw,
          tags: (m.tags || []).map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean).slice(0, 12).map((t) => String(t).slice(0, 40)),
          downloads: Number(m.stats?.downloadCount) || 0, rating: Number(m.stats?.rating) || 0, ratingCount: Number(m.stats?.ratingCount) || 0, likes: Number(m.stats?.thumbsUpCount) || 0,
          description: htmlToText(m.description, 600), url: `https://civitai.com/models/${m.id}`,
          base: v0.base || "", triggers: v0.triggers || [], image: /^https:\/\//.test(v0.image || "") ? v0.image : "", versions,
          installed: versions.some((v) => v.files.some((f) => f.sha256 && inst.has(f.sha256))),
        };
      });
      return { ok: true, src, items, next: r.j?.metadata?.nextCursor ? String(r.j.metadata.nextCursor) : "" };
    }
    const u = new URL(HF + "/api/models");
    u.searchParams.set("filter", "lora"); u.searchParams.set("limit", String(Math.min(40, Number(q.limit) || 24))); u.searchParams.set("full", "true");
    if (q.q) u.searchParams.set("search", String(q.q).slice(0, 100));
    u.searchParams.set("sort", q.sort === "newest" ? "lastModified" : q.sort === "rated" ? "likes" : "downloads"); u.searchParams.set("direction", "-1");
    if (q.cursor) u.searchParams.set("p", String(Number(q.cursor) || 0));
    const r = await getJson(u.toString(), conf().hfToken ? { Authorization: "Bearer " + conf().hfToken } : {}, 20000);
    if (!r.ok) throw Object.assign(new Error(`Hugging Face answered ${r.status}`), { status: 502 });
    let items = (Array.isArray(r.j) ? r.j : []).map((m) => {
      const tags = (m.tags || []).map(String);
      const bm = tags.find((t) => t.startsWith("base_model:") && !t.startsWith("base_model:adapter:")) || tags.find((t) => t.startsWith("base_model:")) || "";
      return { src: "hf", id: String(m.id || m.modelId || ""), name: String(m.id || "").split("/").pop().slice(0, 200), creator: String(m.author || String(m.id || "").split("/")[0]).slice(0, 80), nsfw: tags.includes("not-for-all-audiences"), tags: tags.filter((t) => !/[:/]/.test(t)).slice(0, 10), downloads: Number(m.downloads) || 0, likes: Number(m.likes) || 0, rating: 0, url: `https://huggingface.co/${m.id}`, base: LC.normBase(bm.replace(/^base_model:(adapter:)?/, "")) || "", triggers: [], image: "", description: "", installed: false };
    });
    if (q.base) items = items.filter((x) => !x.base || x.base === q.base);
    if (q.nsfw !== "1") items = items.filter((x) => !x.nsfw);
    return { ok: true, src, items, next: (Array.isArray(r.j) && r.j.length >= (Number(q.limit) || 24)) ? String((Number(q.cursor) || 0) + 1) : "" };
  }
  async function hfRepo(repo) {
    if (!/^[\w.-]{1,96}\/[\w.-]{1,96}$/.test(String(repo || ""))) throw Object.assign(new Error("That isn't a Hugging Face repo id."), { status: 400 });
    const r = await getJson(`${HF}/api/models/${repo}?blobs=true`, conf().hfToken ? { Authorization: "Bearer " + conf().hfToken } : {}, 20000);
    if (!r.ok) throw Object.assign(new Error(r.status === 401 || r.status === 403 ? "This repo is gated. Add a Hugging Face token in LoRA settings." : `Hugging Face answered ${r.status}`), { status: 502 });
    const m = r.j || {}, card = m.cardData || {};
    const inst = installedHashes();
    const files = (m.siblings || []).filter((s) => /\.safetensors$/i.test(s.rfilename || "")).slice(0, 40).map((s) => ({ name: path.posix.basename(s.rfilename), path: s.rfilename, size: Number(s.lfs?.size || s.size) || 0, sha256: String(s.lfs?.sha256 || "").toLowerCase(), url: `${HF}/${repo}/resolve/main/${s.rfilename.split("/").map(encodeURIComponent).join("/")}` }));
    const img = (m.siblings || []).map((s) => s.rfilename).find((n) => /\.(png|jpe?g|webp)$/i.test(n || ""));
    const words = LC.splitWords([card.instance_prompt, ...(Array.isArray(card.widget) ? [] : [])].filter(Boolean).join(","));
    const tags = (m.tags || []).map(String);
    const bm = card.base_model ? (Array.isArray(card.base_model) ? card.base_model[0] : card.base_model) : "";
    return { ok: true, repo, files: files.map((f) => ({ ...f, installed: !!f.sha256 && inst.has(f.sha256) })), triggers: words, base: LC.normBase(bm) || "", image: img ? `${HF}/${repo}/resolve/main/${img.split("/").map(encodeURIComponent).join("/")}` : "", nsfw: tags.includes("not-for-all-audiences"), gated: !!m.gated };
  }

  // ---------- downloads ----------
  const jobs = new Map();
  for (const d of data.downloads) if (d && d.id && d.fileName) jobs.set(d.id, { ...d, state: d.state === "done" ? "done" : d.state === "error" ? "error" : "paused", speed: 0 });
  function jobsView() { return [...jobs.values()].sort((a, b) => b.at - a.at).slice(0, 30).map((j) => ({ id: j.id, fileName: j.fileName, name: j.meta?.name || j.fileName, src: j.src, state: j.state, got: j.got || 0, total: j.total || 0, speed: Math.round(j.speed || 0), error: j.error || "", at: j.at, hash: j.hash || "" })); }
  function persistJobs() { data.downloads = [...jobs.values()].filter((j) => j.state !== "done" || Date.now() - j.at < 86400_000).slice(-30).map(({ ctrl, speed, ...j }) => j); persist(); }
  async function download(b = {}) {
    const fileName = LC.safeLoraName(b.fileName);
    const src = b.src === "hf" ? "hf" : "civitai";
    const url = checkDownloadUrl(b.url, { extraHosts });
    if (!extraHosts.includes(url.host)) {
      if (src === "civitai" && !(/(^|\.)civitai\.com$/i.test(url.hostname) && /^\/api\/download\/models\/\d+/.test(url.pathname))) throw Object.assign(new Error("That isn't a Civitai download link."), { status: 400 });
      if (src === "hf" && !(/(^|\.)(huggingface\.co|hf\.co)$/i.test(url.hostname) && /\/resolve\/[^/]+\/.+\.safetensors$/i.test(url.pathname))) throw Object.assign(new Error("That isn't a Hugging Face file link."), { status: 400 });
    }
    const d = scan.dir || (await detectDir()).dir;
    if (!d) throw Object.assign(new Error("The helper couldn't find ComfyUI's loras folder. Set it in LoRA settings."), { status: 409 });
    const sha = String(b.sha256 || "").toLowerCase();
    if (sha && !/^[0-9a-f]{64}$/.test(sha)) throw Object.assign(new Error("Bad SHA256"), { status: 400 });
    if (sha && installedHashes().has(sha)) throw Object.assign(new Error("You already have this LoRA."), { status: 409 });
    if ([...jobs.values()].some((j) => j.fileName.toLowerCase() === fileName.toLowerCase() && ["queued", "downloading", "verifying"].includes(j.state))) throw Object.assign(new Error("That file is already downloading."), { status: 409 });
    if (fs.existsSync(path.join(d, fileName))) throw Object.assign(new Error(`${fileName} is already in the loras folder.`), { status: 409 });
    const bm = b.meta && typeof b.meta === "object" ? b.meta : {};
    const meta = {
      name: String(bm.name || "").slice(0, 200), base: LC.normBase(bm.base) || "", triggers: (bm.triggers || []).slice(0, 30).map((w) => String(w).slice(0, 120)),
      image: typeof bm.image === "string" && /^https:\/\//.test(bm.image) ? bm.image : "", url: typeof bm.url === "string" && /^https:\/\/(civitai\.com|huggingface\.co)\//.test(bm.url) ? bm.url : "",
      tags: (bm.tags || []).slice(0, 20).map((t) => String(t).slice(0, 40)), categories: (bm.categories || []).slice(0, 10).map((t) => String(t).slice(0, 40)),
    };
    const job = { id: crypto.randomBytes(6).toString("hex"), src, url: url.toString(), fileName, sha256: sha, size: Number(b.size) || 0, meta, dir: d, state: "queued", got: 0, total: Number(b.size) || 0, at: Date.now() };
    jobs.set(job.id, job); persistJobs();
    run(job);
    return { ok: true, job: jobsView().find((x) => x.id === job.id) };
  }
  const partOf = (job) => path.join(job.dir, ".lmw-downloads", job.fileName + ".part");
  async function run(job) {
    job.ctrl = new AbortController(); job.state = "downloading"; job.error = ""; job.speed = 0;
    const part = partOf(job);
    fs.mkdirSync(path.dirname(part), { recursive: true });
    try {
      let have = 0; try { have = fs.statSync(part).size; } catch {}
      let u = new URL(job.url), res = null;
      const origin = u.hostname;
      for (let hop = 0; hop < 8; hop++) {
        const h = { "User-Agent": "lmstudio-web-helper", Accept: "*/*" };
        if (/(^|\.)civitai\.com$/i.test(u.hostname) && conf().civitaiKey) h.Authorization = "Bearer " + conf().civitaiKey;
        if (/(^|\.)(huggingface\.co|hf\.co)$/i.test(u.hostname) && u.hostname === origin && conf().hfToken) h.Authorization = "Bearer " + conf().hfToken;
        if (extraHosts.includes(u.host) && conf().civitaiKey && /^\/api\//.test(u.pathname)) h.Authorization = "Bearer " + conf().civitaiKey;
        if (have) h.Range = `bytes=${have}-`;
        res = await fetchImpl(u, { headers: h, redirect: "manual", signal: job.ctrl.signal });
        if (res.status >= 300 && res.status < 400 && res.headers.get("location")) { u = checkDownloadUrl(new URL(res.headers.get("location"), u).toString(), { extraHosts, redirect: true }); try { await res.body?.cancel(); } catch {} continue; }
        break;
      }
      if (res.status === 401 || res.status === 403) throw new Error(job.src === "civitai" ? "Civitai needs an API key for this download. Add one in LoRA settings (civitai.com → Account → API keys)." : "This Hugging Face file is gated. Add a token in LoRA settings.");
      if (res.status === 416 && have) { /* already complete */ }
      else {
        if (!res.ok) throw new Error(`Download failed (${res.status})`);
        if (/text\/html/i.test(res.headers.get("content-type") || "")) throw new Error(job.src === "civitai" ? "Civitai sent a web page instead of the file (it may need an API key or a login)." : "The server sent a web page instead of the file.");
        const append = res.status === 206 && have > 0;
        if (!append) have = 0;
        const len = Number(res.headers.get("content-length")) || 0;
        job.total = len ? len + have : job.total; job.got = have;
        const out = fs.createWriteStream(part, { flags: append ? "a" : "w", mode: 0o600 });
        let t0 = Date.now(), g0 = have;
        try {
          for await (const c of res.body) {
            if (!out.write(c)) await new Promise((r) => out.once("drain", r));
            job.got += c.length;
            const dt = Date.now() - t0; if (dt > 1000) { job.speed = ((job.got - g0) * 1000) / dt; t0 = Date.now(); g0 = job.got; }
            if (job.got > 20 * 1024 ** 3) throw new Error("That file is too big.");
          }
        } finally { await new Promise((r) => out.end(r)); }
      }
      job.state = "verifying"; job.speed = 0;
      const { headerBytes } = await readSafetensorsHeader(part).catch(() => { throw new Error("The downloaded file isn't a valid .safetensors file."); });
      void headerBytes;
      const hash = await sha256File(part, job.ctrl.signal);
      if (job.sha256 && hash !== job.sha256) { try { fs.unlinkSync(part); } catch {} throw new Error("The file's SHA256 didn't match, so it was deleted. Try again."); }
      const dest = path.join(job.dir, job.fileName);
      if (fs.existsSync(dest)) throw new Error(`${job.fileName} is already in the loras folder.`);
      await fsp.rename(part, dest);
      job.hash = hash; job.state = "done"; job.got = job.total = fs.statSync(dest).size;
      const st = fs.statSync(dest);
      const f = { rel: job.fileName, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
      data.files[f.rel] = { size: f.size, mtimeMs: f.mtimeMs, hash };
      const it = ensureItem(hash, f);
      it.source = job.src; it.addedAt = Date.now();
      if (job.meta.base) { it.base = job.meta.base; it.baseSrc = job.src === "civitai" ? "civitai" : "hf"; }
      it.triggers = LC.mergeWords(it.triggers, job.meta.triggers.map((w) => ({ w, on: true, src: job.src === "civitai" ? "civitai" : "user" })));
      if (job.meta.categories?.length) it.categories = [...new Set([...(it.categories || []), ...job.meta.categories])];
      await readMeta(it, dest);
      if (scan.dir === job.dir && !scan.files.some((x) => x.rel === f.rel)) scan.files.push(f);
      if (job.src === "civitai") queueLookup(hash);
      else if (job.meta.image) storePreview(it, await fetchImage(job.meta.image)).catch(() => {});
      persist();
      log.info?.(`[loras] downloaded ${job.fileName}`);
    } catch (e) {
      if (job.ctrl?.signal.aborted) { job.state = job.discard ? "discarded" : "paused"; job.error = ""; }
      else { job.state = "error"; job.error = String(e.message || e).slice(0, 300); }
      if (job.discard) { try { fs.unlinkSync(part); } catch {} jobs.delete(job.id); }
    } finally { job.ctrl = null; job.speed = 0; persistJobs(); }
  }
  function jobAction(id, act) {
    const job = jobs.get(id); if (!job) throw Object.assign(new Error("No such download"), { status: 404 });
    if (act === "cancel") { job.ctrl?.abort(); if (!job.ctrl) { job.state = "paused"; persistJobs(); } }
    else if (act === "resume") { if (["paused", "error"].includes(job.state)) run(job); }
    else if (act === "discard") { job.discard = true; if (job.ctrl) job.ctrl.abort(); else { try { fs.unlinkSync(partOf(job)); } catch {} jobs.delete(id); persistJobs(); } }
    else throw Object.assign(new Error("Unknown action"), { status: 400 });
    return { ok: true, jobs: jobsView() };
  }

  // ---------- HTTP ----------
  async function route(req, res, url, { send, readJson, cors }) {
    const p = url.pathname.replace(/\/+$/, "");
    const nc = { ...cors, "Cache-Control": "private, no-store" };
    const sid = String(req.headers["x-lmw-vault"] || "");
    const ok = (body) => send(res, 200, body, nc);
    try {
      if (p === "/api/loras" && req.method === "GET") { if (url.searchParams.get("rescan") === "1") await rescan(true); return ok(await list()); }
      if (p === "/api/loras/jobs" && req.method === "GET") return ok({ ok: true, jobs: jobsView(), hashing: { pending: hashQ.length + (hashing ? 1 : 0) } });
      if (p === "/api/loras/browse" && req.method === "GET") return ok(await browse(Object.fromEntries(url.searchParams)));
      if (p === "/api/loras/hf" && req.method === "GET") return ok(await hfRepo(url.searchParams.get("repo")));
      if (p === "/api/loras/ckpt" && req.method === "GET") return ok(await ckptBase(url.searchParams.get("name")));
      const pm = p.match(/^\/api\/loras\/preview\/([0-9a-f]{64})$/);
      if (pm && req.method === "GET") {
        const r = await readPreview(pm[1], sid);
        res.writeHead(200, { ...nc, "Content-Type": r.mime, "Content-Length": r.body.length, "X-Content-Type-Options": "nosniff" });
        return res.end(r.body);
      }
      if (req.method !== "POST") return send(res, 404, { error: "Not found" }, nc);
      const b = await readJson(req);
      if (p === "/api/loras/rescan") { await rescan(true); return ok(await list()); }
      if (p === "/api/loras/item") return ok({ ok: true, item: patch(String(b.id || ""), b.patch || {}) });
      if (p === "/api/loras/used") return ok(used(Array.isArray(b.files) ? b.files.map(String) : []));
      if (p === "/api/loras/lookup") return ok({ ok: true, item: await lookup(String(b.id || "")) });
      if (p === "/api/loras/delete") return ok(await remove(String(b.id || ""), sid));
      if (p === "/api/loras/categories") return ok(categories(b));
      if (p === "/api/loras/stacks") return ok(stacks(b));
      if (p === "/api/loras/config") return ok(await setConfig(b));
      if (p === "/api/loras/download") return ok(await download(b));
      const jm = p.match(/^\/api\/loras\/jobs\/([0-9a-f]{12})\/(cancel|resume|discard)$/);
      if (jm) return ok(jobAction(jm[1], jm[2]));
      return send(res, 404, { error: "Not found" }, nc);
    } catch (e) {
      const st = e.status || (e.locked ? 423 : 500);
      return send(res, st, { error: e.message || String(e), locked: !!e.locked }, nc);
    }
  }
  function boot() { rescan().catch(() => {}); for (const j of jobs.values()) if (j.state === "paused" && !fs.existsSync(partOf(j))) jobs.delete(j.id); }
  return { route, boot, rescan, list, patch, used, categories, stacks, browse, hfRepo, download, jobAction, ckptBase, lookup, remove, setConfig, _data: () => data, _jobs: jobs, _pump: () => Promise.all([hashing, looking]) };
}
