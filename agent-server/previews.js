// Downscaled previews (helper 1.7.1+, progressive JPEG 1.9.5+): the site shows a JPEG preview (long edge ≤ 768 px by default,
// quality 70) everywhere and only fetches the original when the user taps "Full image" in the viewer. Resizing and progressive
// JPEG encoding happen on the PC with pure-JS code (the PNG decoder in vault-crypto.js, the vendored jpeg-js BSD-3-Clause, and
// pjpeg.js), so there's no native dependency.
//   plain ComfyUI files → cached on disk in <helper home>/preview-cache (the originals are plain files too); while image
//                         protection (the vault) is on, plain previews are memory-only too and the disk cache is cleared
//   vault images        → cached in memory only, after the vault has checked this browser's session, and dropped on lock
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import * as V from "./vault-crypto.js";
import { encodeProgressiveJpeg } from "./pjpeg.js";

const require = createRequire(import.meta.url);
let jpeg = null;
const jpegLib = () => (jpeg ||= require("./vendor/jpeg-js/index.js"));

export const PREVIEW_DEFAULT = 768, PREVIEW_MIN = 48, PREVIEW_MAX = 1024, PREVIEW_QUALITY = 70, PREVIEW_Q_MIN = 25, PREVIEW_Q_MAX = 95;
export function previewWidth(v) {
  const n = Math.round(Number(v) || PREVIEW_DEFAULT);
  return Math.min(PREVIEW_MAX, Math.max(PREVIEW_MIN, n));
}
export function previewQuality(v) {
  const n = Math.round(Number(v) || PREVIEW_QUALITY);
  return Math.min(PREVIEW_Q_MAX, Math.max(PREVIEW_Q_MIN, n));
}
export function isProgressiveFmt(v) {
  return String(v || "").toLowerCase() === "pjpg";
}

// → { data: RGBA Buffer, width, height } or null when the format isn't supported (WebP, GIF, 16-bit / interlaced PNG…).
function decode(buf) {
  const mime = V.sniffMime(buf);
  if (mime === "image/png") {
    const d = V.pngDecode(buf); if (!d) return null;
    const { px, w, h, ch } = d, out = Buffer.alloc(w * h * 4);
    for (let i = 0, j = 0; i < w * h; i++, j += 4) {
      const k = i * ch;
      if (ch >= 3) { out[j] = px[k]; out[j + 1] = px[k + 1]; out[j + 2] = px[k + 2]; out[j + 3] = ch === 4 ? px[k + 3] : 255; }
      else { out[j] = out[j + 1] = out[j + 2] = px[k]; out[j + 3] = ch === 2 ? px[k + 1] : 255; }
    }
    return { data: out, width: w, height: h };
  }
  if (mime === "image/jpeg") {
    try { const d = jpegLib().decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 1024 }); return { data: Buffer.from(d.data.buffer, d.data.byteOffset, d.data.byteLength), width: d.width, height: d.height }; }
    catch { return null; }
  }
  return null;
}

// Box-average downscale to a long edge of max (0 = keep original dimensions, still flattening alpha onto white).
function downscale(img, max) {
  const { width: w, height: h, data } = img;
  const effMax = max > 0 ? max : Math.max(w, h);
  const s = Math.min(1, effMax / Math.max(w, h)), tw = Math.max(1, Math.round(w * s)), th = Math.max(1, Math.round(h * s));
  const out = Buffer.alloc(tw * th * 4);
  for (let ty = 0; ty < th; ty++) {
    const y0 = Math.floor(ty * h / th), y1 = Math.max(y0 + 1, Math.floor((ty + 1) * h / th));
    for (let tx = 0; tx < tw; tx++) {
      const x0 = Math.floor(tx * w / tw), x1 = Math.max(x0 + 1, Math.floor((tx + 1) * w / tw));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const i = (y * w + x) * 4, al = data[i + 3];
        r += data[i] * al; g += data[i + 1] * al; b += data[i + 2] * al; a += al; n++;
      }
      const j = (ty * tw + tx) * 4;
      // Average colour weighted by alpha, then flatten onto white.
      const cov = a / (n * 255);
      for (let c = 0, sum = r; c < 3; c++, sum = c === 1 ? g : b) out[j + c] = a > 0 ? Math.round((sum / a) * cov + 255 * (1 - cov)) : 255;
      out[j + 3] = 255;
    }
  }
  return { data: out, width: tw, height: th };
}

// → { buf: JPEG, w, h, ow, oh, progressive } or null if it can't be decoded.
export function makePreview(src, max = PREVIEW_DEFAULT, quality = PREVIEW_QUALITY, { progressive = false } = {}) {
  const img = decode(src); if (!img) return null;
  const q = previewQuality(quality);
  const small = downscale(img, max);
  const buf = progressive
    ? encodeProgressiveJpeg({ data: small.data, width: small.width, height: small.height }, q)
    : Buffer.from(jpegLib().encode({ data: small.data, width: small.width, height: small.height }, q).data);
  return { buf, w: small.width, h: small.height, ow: img.width, oh: img.height, progressive: !!progressive };
}

export function makePreviewStore({ dir, log = console }) {
  const mem = new Map();          // vault previews: key → { buf, w, h, ow, oh, progressive }
  let memBytes = 0; const MEM_MAX = 48 << 20;
  const inflight = new Map();
  const keyOf = (id, w, q, prog) => crypto.createHash("sha1").update(id + "|" + w + (q !== PREVIEW_QUALITY || prog ? "|" + q + "|" + (prog ? "p" : "b") : "")).digest("hex");
  function memPut(k, v) {
    mem.set(k, v); memBytes += v.buf.length;
    while (memBytes > MEM_MAX && mem.size) { const [k0, v0] = mem.entries().next().value; mem.delete(k0); memBytes -= v0.buf.length; }
  }
  async function diskGet(k) { try { return await fsp.readFile(path.join(dir, k + ".jpg")); } catch { return null; } }
  async function diskPut(k, buf) {
    try { await fsp.mkdir(dir, { recursive: true }); const tmp = path.join(dir, k + "." + process.pid + ".tmp"); await fsp.writeFile(tmp, buf); await fsp.rename(tmp, path.join(dir, k + ".jpg")); } catch (e) { log.warn?.("[previews] cache write: " + e.message); }
  }
  // id: stable identity of the source (path + mtime + size, or vault id). load: () → original bytes.
  // memoryOnly: vault images (never written to disk in plain form).
  async function get(id, w, load, { memoryOnly = false, quality = PREVIEW_QUALITY, progressive = false } = {}) {
    const q = previewQuality(quality);
    const prog = !!progressive;
    const k = keyOf(id, w, q, prog);
    if (mem.has(k)) return mem.get(k);
    if (!memoryOnly) { const b = await diskGet(k); if (b) { const v = { buf: b, cached: true, progressive: prog }; memPut(k, v); return v; } }
    if (inflight.has(k)) return inflight.get(k);
    const p = (async () => {
      const src = await load();
      const v = makePreview(src, w, q, { progressive: prog });
      if (!v) return { buf: src, original: true };
      if (memoryOnly) memPut(k, v); else { await diskPut(k, v.buf); memPut(k, v); }
      return v;
    })().finally(() => inflight.delete(k));
    inflight.set(k, p);
    return p;
  }
  function clearMemory() { mem.clear(); memBytes = 0; }
  // 1.7.1: image protection turned on → drop plain previews written to disk while it was off.
  async function clearDisk() {
    try { for (const f of await fsp.readdir(dir)) if (/\.(jpg|tmp)$/.test(f)) await fsp.unlink(path.join(dir, f)).catch(() => {}); } catch {}
  }
  return { get, clearMemory, clearDisk };
}
