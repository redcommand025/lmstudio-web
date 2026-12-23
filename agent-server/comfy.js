// ComfyUI bridge for the LM Studio Web helper (1.3.0+).
// The site reaches ComfyUI through the same Rig address and token as everything else:
//   /comfyui/*      → authenticated HTTP proxy to the ComfyUI server (object_info, prompt, queue, history, view, upload, interrupt…)
//   /comfyui/ws     → authenticated websocket proxy (browsers can't send headers on a websocket, so the token rides in ?token=)
//   GET  /api/comfyui         → detect / health (version, GPU) of the configured ComfyUI
//   POST /api/comfyui/config  → { url } change the ComfyUI URL (saved to the helper config)
// ComfyUI never sees the browser's Origin (it rejects cross-origin requests), so no CORS setup is needed on ComfyUI.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import crypto from "node:crypto";
import path from "node:path";
import zlib from "node:zlib";
import { Transform } from "node:stream";

export const DEFAULT_COMFY_URL = "http://127.0.0.1:8188";
export const START_HINT = "Start ComfyUI on the rig with:  python main.py --listen 127.0.0.1 --port 8188  (or the ComfyUI desktop app), then set its address in Settings → ComfyUI.";

export function normComfyUrl(u) {
  let s = String(u || "").trim();
  if (!s) return DEFAULT_COMFY_URL;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^https?:\/\//i.test(s)) throw new Error("ComfyUI URL must start with http:// or https://");
  if (!/^https?:\/\//i.test(s)) s = "http://" + s;
  const url = new URL(s);
  if (!/^https?:$/.test(url.protocol)) throw new Error("ComfyUI URL must start with http:// or https://");
  return url.origin + url.pathname.replace(/\/+$/, "");
}


// 1.9.5: ComfyUI node classes needed by Simple Image / Video / Music modes.
// Used by GET /comfyui/object_info?slim=1 (&extra=ClassA,ClassB for Advanced workflows) to shrink a 3-10 MB
// /object_info response down to ~15-40 KB (~3-8 KB brotli/gzipped, or 0 bytes on 304 Not Modified).
export const SLIM_OBJECT_INFO_NODES = new Set([
  // Simple Image & shared loaders/samplers
  "CheckpointLoaderSimple", "CLIPTextEncode", "KSampler", "KSamplerAdvanced",
  "VAEDecode", "VAEEncode", "SaveImage", "LoadImage", "EmptyLatentImage", "RepeatLatentBatch",
  "LoraLoader", "LoraLoaderModelOnly", "UNETLoader", "CLIPLoader", "VAELoader", "ModelSamplingSD3",
  // Simple Video
  "ImageOnlyCheckpointLoader", "SVD_img2vid_Conditioning",
  "ADE_LoadAnimateDiffModel", "ADE_AnimateDiffLoaderWithContext",
  "EmptyHunyuanLatentVideo", "EmptyWanLatentVideo", "WanImageToVideo",
  "EmptyLTXVLatentVideo", "LTXVConditioning", "LTXVImgToVideo",
  "VHS_VideoCombine", "SaveVideo", "CreateVideo", "SaveWEBM", "SaveAnimatedWEBP", "SaveAnimatedPNG",
  // Simple Music
  "EmptyAceStepLatentAudio", "TextEncodeAceStepAudio", "ConditioningZeroOut",
  // 2.0.1: ACE-Step 1.5 (all-in-one checkpoint or split UNET + DualCLIPLoader + VAE)
  "EmptyAceStep1.5LatentAudio", "TextEncodeAceStepAudio1.5", "DualCLIPLoader", "ModelSamplingAuraFlow",
  "EmptyLatentAudio", "ConditioningStableAudio", "VAEDecodeAudio", "LoadAudio",
  "SaveAudio", "SaveAudioMP3", "SaveAudioOpus", "SaveAudioFLAC", "SaveAudioWAV",
]);

export function filterSlimObjectInfo(fullObj, extra = []) {
  if (!fullObj || typeof fullObj !== "object") return {};
  const out = {};
  for (const name of SLIM_OBJECT_INFO_NODES) {
    if (Object.prototype.hasOwnProperty.call(fullObj, name)) out[name] = fullObj[name];
  }
  for (const raw of extra || []) {
    const name = String(raw || "").trim();
    if (name && Object.prototype.hasOwnProperty.call(fullObj, name)) out[name] = fullObj[name];
  }
  return out;
}

const COMPRESSIBLE_CT = /^(application\/json|text\/(?!event-stream)|application\/javascript|image\/svg\+xml)/i;
function etagMatches(inm, etag) {
  if (!inm || !etag) return false;
  const norm = (s) => String(s || "").trim().replace(/^W\//i, "");
  const target = norm(etag);
  return String(inm).split(",").some((part) => { const p = part.trim(); return p === "*" || norm(p) === target; });
}
function mergeVary(existing, token) {
  const parts = String(existing || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === token.toLowerCase())) parts.push(token);
  return parts.join(", ");
}

const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host", "authorization", "origin", "referer", "cookie"]);

// Keep the PC awake while a queued ComfyUI prompt is waiting or running (1.7.15). Every prompt the helper sees go through
// POST /comfyui/prompt is watched through ComfyUI's /queue until it is in neither list; only then is its hold released.
// If ComfyUI stops answering (closed, crashed) the holds are released after a few misses, and nothing is held for more than maxAgeMs.
export function makePromptTracker({ keepAwake, base, fetchImpl = (...a) => fetch(...a), pollMs = 3000, maxMisses = 5, maxAgeMs = 6 * 3600_000, now = Date.now, log = console }) {
  const held = new Map(); // prompt_id → { rel, at }
  let timer = null, misses = 0;
  const drop = (pid) => { const h = held.get(pid); if (h) { held.delete(pid); try { h.rel(); } catch {} } };
  async function poll() {
    timer = null;
    try {
      const r = await fetchImpl(base() + "/queue", { signal: AbortSignal.timeout(4000) });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      const live = new Set([...(j.queue_running || []), ...(j.queue_pending || [])].map((x) => (Array.isArray(x) ? x[1] : x?.prompt_id)));
      misses = 0;
      for (const pid of [...held.keys()]) if (!live.has(pid)) drop(pid);
    } catch (e) {
      if (++misses >= maxMisses) { for (const pid of [...held.keys()]) drop(pid); log.warn?.("[comfyui] couldn't reach ComfyUI's queue; no longer keeping the PC awake for its prompts"); }
    }
    for (const [pid, h] of [...held]) if (now() - h.at > maxAgeMs) drop(pid);
    if (held.size && !timer) { timer = setTimeout(poll, pollMs); timer.unref?.(); }
  }
  function track(pid) {
    if (!pid || !keepAwake) return;
    pid = String(pid);
    if (held.has(pid)) return;
    held.set(pid, { rel: keepAwake.acquire("generating an image"), at: now() });
    if (!timer) { timer = setTimeout(poll, Math.min(pollMs, 1500)); timer.unref?.(); }
  }
  const stop = () => { if (timer) clearTimeout(timer); timer = null; for (const pid of [...held.keys()]) drop(pid); };
  return { track, poll, stop, size: () => held.size };
}


// RFC-6455 server->client WebSocket frame filter for ?previews=0 (600 kbps / Ultra-Low Data mode):
// passes through the HTTP 101 response header, then drops binary frames (opcode 2 + binary continuations)
// so live ComfyUI JPEG preview frames never cross the slow internet link, while keeping JSON progress/status frames intact.
export function makeWsPreviewFilter() {
  let inHeaders = true;
  let buf = Buffer.alloc(0);
  let droppingBinary = false;
  return new Transform({
    transform(chunk, _enc, cb) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
      if (inHeaders) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx === -1) return cb();
        this.push(buf.subarray(0, idx + 4));
        buf = buf.subarray(idx + 4);
        inHeaders = false;
      }
      while (buf.length >= 2) {
        const b0 = buf[0], b1 = buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let hdrLen = 2;
        if (len === 126) {
          if (buf.length < 4) break;
          len = buf.readUInt16BE(2);
          hdrLen = 4;
        } else if (len === 127) {
          if (buf.length < 10) break;
          const hi = buf.readUInt32BE(2), lo = buf.readUInt32BE(6);
          len = hi * 4294967296 + lo;
          hdrLen = 10;
        }
        if (masked) hdrLen += 4;
        const total = hdrLen + len;
        if (buf.length < total) break;
        const frame = buf.subarray(0, total);
        buf = buf.subarray(total);
        // Control frames (opcode >= 8) can be interleaved inside fragmented messages and are always forwarded.
        if (opcode >= 8) { this.push(frame); continue; }
        if (opcode === 2) {
          droppingBinary = !fin;
          continue; // drop binary preview frame
        }
        if (opcode === 0 && droppingBinary) {
          if (fin) droppingBinary = false;
          continue; // drop continuation of binary preview frame
        }
        this.push(frame);
      }
      cb();
    },
  });
}

export function makeComfy({ cfg, save, corsHeaders, tokenOk, vault = null, keepAwake = null, log = console }) {
  const base = () => normComfyUrl(cfg.comfyuiUrl || DEFAULT_COMFY_URL);
  const streamed = makeStreamCapture({ vault, log }); // 2.0.3: mid-workflow images in first-produced order
  const prompts = makePromptTracker({ keepAwake, base, log });

  async function health() {
    const url = base();
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    try {
      const r = await fetch(url + "/system_stats", { signal: ctrl.signal });
      if (!r.ok) return { ok: false, url, status: r.status, error: `ComfyUI at ${url} answered ${r.status}.`, hint: START_HINT };
      const j = await r.json().catch(() => ({}));
      const sys = j.system || {};
      return {
        ok: true, url,
        version: sys.comfyui_version || null, python: sys.python_version || null, os: sys.os || null,
        devices: (j.devices || []).map((d) => ({ name: d.name, type: d.type, vram: d.vram_total || 0, vramFree: d.vram_free || 0 })),
      };
    } catch (e) {
      const code = e.cause?.code || (e.name === "AbortError" ? "timeout" : e.message);
      return { ok: false, url, error: `Couldn't reach ComfyUI at ${url} (${code}).`, hint: START_HINT };
    } finally { clearTimeout(t); }
  }

  const OBJ_CACHE_TTL_MS = 45_000;
  let objCache = null; // { raw: Buffer, parsed: object, at: number }
  let objInflight = null;
  function invalidateObjectInfo() { objCache = null; }

  async function fetchObjectInfo(fresh = false) {
    if (!fresh && objCache && Date.now() - objCache.at < OBJ_CACHE_TTL_MS) return objCache;
    if (!fresh && objInflight) return objInflight;
    const p = (async () => {
      const r = await fetch(base() + "/object_info", { signal: AbortSignal.timeout(30_000) });
      if (!r.ok) {
        const err = new Error(`ComfyUI at ${base()} answered ${r.status} for /object_info.`);
        err.status = r.status;
        throw err;
      }
      const raw = Buffer.from(await r.arrayBuffer());
      const parsed = JSON.parse(raw.toString("utf8"));
      const entry = { raw, parsed, at: Date.now() };
      objCache = entry;
      return entry;
    })().finally(() => { if (objInflight === p) objInflight = null; });
    if (!fresh) objInflight = p;
    return p;
  }

  async function serveObjectInfo(req, res, cors, rest) {
    try {
      const u = new URL("http://x/" + String(rest || "").replace(/^\/+/, ""));
      const fresh = u.searchParams.get("fresh") === "1";
      const slim = u.searchParams.get("slim") === "1";
      const extra = (u.searchParams.get("extra") || "").split(",").map((s) => s.trim()).filter(Boolean);
      const entry = await fetchObjectInfo(fresh);
      const rawBuf = slim ? Buffer.from(JSON.stringify(filterSlimObjectInfo(entry.parsed, extra)), "utf8") : entry.raw;
      const etag = 'W/"' + crypto.createHash("sha1").update(rawBuf).digest("hex").slice(0, 20) + '"';
      const vary = mergeVary(cors.Vary, "Accept-Encoding");
      if (etagMatches(req.headers["if-none-match"], etag)) {
        res.writeHead(304, { ...cors, ETag: etag, "Cache-Control": "private, no-cache", Vary: vary });
        return res.end();
      }
      let out = rawBuf;
      const h = { ...cors, "Content-Type": "application/json; charset=utf-8", ETag: etag, "Cache-Control": "private, no-cache", Vary: vary };
      const ae = String(req.headers["accept-encoding"] || "");
      if (rawBuf.length >= 1024 && req.method !== "HEAD") {
        try {
          if (/\bbr\b/.test(ae)) { out = zlib.brotliCompressSync(rawBuf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } }); h["Content-Encoding"] = "br"; }
          else if (/\bgzip\b/.test(ae)) { out = zlib.gzipSync(rawBuf, { level: 6 }); h["Content-Encoding"] = "gzip"; }
        } catch { out = rawBuf; delete h["Content-Encoding"]; }
      }
      h["Content-Length"] = out.length;
      res.writeHead(200, h);
      return res.end(req.method === "HEAD" ? undefined : out);
    } catch (e) {
      const code = e.cause?.code || e.code || e.message;
      const st = e.status && e.status >= 400 && e.status < 600 ? e.status : 502;
      if (!res.headersSent) {
        res.writeHead(st, { "Content-Type": "application/json", ...cors });
        res.end(JSON.stringify({ error: st === 502 ? `The helper couldn't reach ComfyUI at ${base()} (${code}). ${START_HINT}` : e.message, comfyDown: st === 502 }));
      } else { try { res.end(); } catch {} }
    }
  }

  async function setUrl(u) {
    cfg.comfyuiUrl = normComfyUrl(u);
    invalidateObjectInfo();
    save();
    return health();
  }

  // With the image vault on, POST /prompt and /upload/image are buffered so the helper learns each prompt_id (to vault
  // its outputs the moment it finishes) and each uploaded img2img input (to wipe it after use). Bodies are never logged.
  // A bad body or a dropped upload used to reject with nobody listening, so the browser waited forever: always answer.
  async function hooked(req, res, cors, rel, target) {
    try { return await hookedNow(req, res, cors, rel, target); }
    catch (e) {
      log.warn?.(`[comfyui] ${rel} through the vault failed: ${e.message || e}`);
      if (!res.headersSent) { try { res.writeHead(e instanceof SyntaxError || e instanceof TypeError ? 400 : 500, { "Content-Type": "application/json", ...cors }); res.end(JSON.stringify({ error: "The helper couldn't pass this to ComfyUI: " + (e.message || e) })); } catch {} }
      else { try { res.end(); } catch {} }
    }
  }
  async function hookedNow(req, res, cors, rel, target) {
    const chunks = []; let n = 0;
    for await (const c of req) { n += c.length; if (n > 64 * 1024 * 1024) { res.writeHead(413, { "Content-Type": "application/json", ...cors }); return res.end(JSON.stringify({ error: "Body too large" })); } chunks.push(c); }
    let body = Buffer.concat(chunks), meta = null;
    if (rel === "prompt") ({ body, meta } = vault.beforePrompt(body));
    const headers = { "content-type": req.headers["content-type"] || "application/json" };
    let r;
    try { r = await fetch(target, { method: "POST", headers, body }); }
    catch (e) { res.writeHead(502, { "Content-Type": "application/json", ...cors }); return res.end(JSON.stringify({ error: `The helper couldn't reach ComfyUI at ${base()} (${e.cause?.code || e.message}). ${START_HINT}`, comfyDown: true })); }
    const buf = Buffer.from(await r.arrayBuffer());
    if (r.ok) { try { const j = JSON.parse(buf.toString("utf8")); if (rel === "prompt") { vault.afterPrompt(j.prompt_id, meta); prompts.track(j.prompt_id); } else vault.afterUpload(j); } catch {} }
    res.writeHead(r.status, { "Content-Type": r.headers.get("content-type") || "application/json", "Cache-Control": "no-store", ...cors });
    res.end(buf);
  }

  // GPU manager (1.5.0): a prompt through the proxy is activity, may start ComfyUI and may unload LM Studio first.
  let gpu = null;
  const setGpu = (g) => { gpu = g; };

  // Plain HTTP proxy (streams both ways, so uploads and big images aren't buffered).
  function proxy(req, res, cors, rest) {
    const rel = String(rest || "").split("?")[0].replace(/^\/+|\/+$/g, "");
    if (gpu && req.method === "POST" && rel === "prompt") {
      gpu.beforeImage("site").then((r) => {
        if (r && r.ok === false) { res.writeHead(503, { "Content-Type": "application/json", ...cors }); return res.end(JSON.stringify({ error: r.error || "ComfyUI isn't ready.", comfyDown: true })); }
        return proxyNow(req, res, cors, rest, rel);
      }, () => proxyNow(req, res, cors, rest, rel));
      return;
    }
    return proxyNow(req, res, cors, rest, rel);
  }
  function proxyNow(req, res, cors, rest, rel) {
    if ((req.method === "GET" || req.method === "HEAD") && rel === "object_info") {
      return serveObjectInfo(req, res, cors, rest);
    }
    if (vault?.active() && req.method === "POST" && (rel === "prompt" || rel === "upload/image")) {
      const t = new URL(base() + "/" + rel); return hooked(req, res, cors, rel, t);
    }
    const target = new URL(base() + "/" + String(rest || "").replace(/^\/+/, ""));
    target.searchParams.delete("token");
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k.toLowerCase()) && !k.toLowerCase().startsWith("sec-fetch") && !k.toLowerCase().startsWith("access-control")) headers[k] = v;
    headers.host = target.host;
    const lib = target.protocol === "https:" ? https : http;
    const up = lib.request(target, { method: req.method, headers, timeout: 0 }, (ur) => {
      const out = { ...cors };
      for (const [k, v] of Object.entries(ur.headers)) if (!HOP.has(k.toLowerCase()) && !/^access-control-/i.test(k) && k.toLowerCase() !== "set-cookie") out[k] = v;
      out["cache-control"] = out["cache-control"] || "no-cache";
      const ct = String(ur.headers["content-type"] || "");
      const cl = Number(ur.headers["content-length"] || 0);
      const ae = String(req.headers["accept-encoding"] || "");
      const canCompress = req.method !== "HEAD" && (ur.statusCode === 200) && !ur.headers["content-encoding"] && !ur.headers["content-range"] && COMPRESSIBLE_CT.test(ct) && (!cl || cl >= 1024);
      const enc = canCompress ? (/\bbr\b/.test(ae) ? "br" : /\bgzip\b/.test(ae) ? "gzip" : "") : "";
      if (enc) {
        delete out["content-length"];
        out["content-encoding"] = enc;
        out["Vary"] = mergeVary(out["Vary"] || out["vary"], "Accept-Encoding");
        delete out["vary"];
      }
      res.writeHead(ur.statusCode || 502, out);
      if (req.method === "POST" && rel === "prompt" && ur.statusCode === 200) { // a queued prompt: keep the PC awake until it leaves ComfyUI's queue
        const parts = []; let n = 0;
        ur.on("data", (c) => { if ((n += c.length) < 65536) parts.push(c); });
        ur.on("end", () => { try { prompts.track(JSON.parse(Buffer.concat(parts).toString("utf8")).prompt_id); } catch {} });
      }
      if (enc) {
        const z = enc === "br" ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } }) : zlib.createGzip({ level: 6 });
        ur.pipe(z).pipe(res);
      } else ur.pipe(res);
    });
    up.on("error", (e) => {
      const code = e.code || e.message;
      if (!res.headersSent) { res.writeHead(502, { "Content-Type": "application/json", ...cors }); res.end(JSON.stringify({ error: `The helper couldn't reach ComfyUI at ${base()} (${code}). ${START_HINT}`, comfyDown: true })); }
      else res.end();
    });
    res.on("close", () => { if (!res.writableFinished) up.destroy(); });
    if (["GET", "HEAD"].includes(req.method)) up.end(); else req.pipe(up);
  }

  // Websocket upgrade: authenticate, then splice the browser socket to ComfyUI's /ws (frames pass through untouched).
  function upgrade(req, socket, head) {
    const url = new URL(req.url, "http://x");
    if (!/^\/comfyui\/ws\/?$/.test(url.pathname)) return false;
    const fail = (code, msg) => { try { socket.end(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch {} };
    if (req.headers.origin && corsHeaders(req) === null) { fail(403, "Forbidden"); return true; }
    // A short-lived single-use ticket (POST /api/comfyui/ws-ticket) keeps the main token out of websocket URLs.
    const ticket = url.searchParams.get("ticket");
    const tok = url.searchParams.get("token") || "";
    const ok = ticket && vault ? vault.consumeTicket(ticket) : tokenOk(tok, req);
    if (ok === "ratelimited") { fail(429, "Too Many Requests"); return true; }
    if (!ok) { fail(401, "Unauthorized"); return true; }
    const suppressPreviews = url.searchParams.get("previews") === "0";
    url.searchParams.delete("token"); url.searchParams.delete("ticket"); url.searchParams.delete("previews");
    const target = new URL(base());
    const port = Number(target.port) || (target.protocol === "https:" ? 443 : 80);
    const path = (target.pathname.replace(/\/+$/, "") || "") + "/ws" + (url.search || "");
    const up = target.protocol === "https:" ? tls.connect({ host: target.hostname, port, servername: target.hostname }) : net.connect({ host: target.hostname, port });
    const lines = [`GET ${path} HTTP/1.1`, `Host: ${target.host}`, "Upgrade: websocket", "Connection: Upgrade",
      `Sec-WebSocket-Key: ${req.headers["sec-websocket-key"] || crypto.randomBytes(16).toString("base64")}`,
      `Sec-WebSocket-Version: ${req.headers["sec-websocket-version"] || 13}`];
    if (!suppressPreviews && req.headers["sec-websocket-extensions"]) lines.push(`Sec-WebSocket-Extensions: ${req.headers["sec-websocket-extensions"]}`);
    if (req.headers["sec-websocket-protocol"]) lines.push(`Sec-WebSocket-Protocol: ${req.headers["sec-websocket-protocol"]}`);
    up.once(target.protocol === "https:" ? "secureConnect" : "connect", () => {
      up.write(lines.join("\r\n") + "\r\n\r\n");
      if (head?.length) up.write(head);
      // 2.0.3: read (never change) the frames on their way to the browser to capture mid-run "executed" images.
      if (suppressPreviews) up.pipe(streamed.tap()).pipe(makeWsPreviewFilter()).pipe(socket);
      else up.pipe(streamed.tap()).pipe(socket);
      socket.pipe(up);
    });
    const close = () => { try { socket.destroy(); } catch {} try { up.destroy(); } catch {} };
    up.on("error", (e) => { log.warn?.(`[comfyui] websocket to ${base()} failed: ${e.code || e.message}`); if (!socket.destroyed && socket.bytesWritten === 0) fail(502, "Bad Gateway"); close(); });
    socket.on("error", close); socket.on("close", close); up.on("close", close);
    socket.setNoDelay?.(true); socket.setTimeout?.(0);
    return true;
  }

  return { health, setUrl, proxy, upgrade, base, setGpu, prompts, invalidateObjectInfo, streamed };
}

// 2.0.3: mid-workflow image capture. ComfyUI sends an "executed" websocket event each time an output node (SaveImage,
// PreviewImage, …) produces images, long before the prompt ends (history is only written at the end). The helper reads
// those events from the websocket frames it already passes to the browser (never changing them) and remembers, per
// prompt, every image in the exact order it was produced. The site asks GET /api/comfyui/streamed?prompt_id=… so a page
// that reloads or reconnects mid-run gets the images produced so far, still in first-produced order.
// Privacy: while image protection (the vault) is on, each captured image is copied into the vault sealed to its public
// key right away (the plain file stays where it is until the prompt ends, when the vault seals and wipes it as before,
// because later nodes may still read it), and the list only hands out vault ids, which need the vault session.
export function makeStreamCapture({ vault = null, log = console } = {}) {
  const prompts = new Map(); // prompt_id → { images: [], seen: Set, done: bool, status, at }
  const key = (im) => `${im.type || "output"}\0${im.subfolder || ""}\0${im.filename || ""}`;
  const MAX_PROMPTS = 200;
  function drop(pid) {
    const e = prompts.get(pid);
    if (!e) return;
    prompts.delete(pid);
    const ids = e.images.map((im) => im.midVault).filter(Boolean);
    if (ids.length) Promise.resolve(vault?.deleteItems?.(ids, "")).catch(() => {});
    // Locked password vaults refuse deleteItems without a session: remove our own temporary copies directly.
    if (ids.length && vault?.dir) setTimeout(async () => { const fs = await import("node:fs/promises"); for (const id of ids) if (/^[A-Za-z0-9_-]{16}$/.test(id)) await fs.rm(path.join(vault.dir, id + ".bin"), { force: true }).catch(() => {}); }, 1500).unref?.();
  }
  function entry(pid) {
    let e = prompts.get(pid);
    if (!e) { e = { images: [], seen: new Set(), done: false, status: "running", at: Date.now() }; prompts.set(pid, e); }
    e.at = Date.now();
    if (prompts.size > MAX_PROMPTS) {
      const old = [...prompts.entries()].sort((a, b) => a[1].at - b[1].at);
      for (const [k] of old.slice(0, prompts.size - MAX_PROMPTS)) drop(k);
    }
    return e;
  }
  async function protect(pid, im) {
    if (!vault?.active?.()) return;
    const fs = await import("node:fs/promises");
    for (let tries = 0; tries < 6 && !im.midVault; tries++) {
      try {
        const f = vault.fileOf?.({ filename: im.filename, subfolder: im.subfolder || "", type: im.type || "output" });
        const buf = f ? await fs.readFile(f).catch(() => null) : null;
        if (buf) {
          const r = await vault.storePrivate(buf, { filename: im.filename, subfolder: im.subfolder || "", type: im.type || "output", node: im.node, promptId: pid, mid: true });
          buf.fill(0);
          if (!prompts.get(pid)?.images.includes(im)) { Promise.resolve(vault.deleteItems?.([r.id], "")).catch(() => {}); return; }
          im.midVault = r.id;
          return;
        }
      } catch (e) { log.warn?.("[comfyui] couldn't protect a mid-run image: " + (e.message || e)); return; }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  function onEvent(m) {
    if (!m || typeof m !== "object") return;
    const d = m.data || {};
    const pid = d.prompt_id ? String(d.prompt_id) : null;
    if (!pid) return;
    if (m.type === "executed") {
      const o = d.output || {};
      const list = [...(o.images || []), ...(o.gifs || [])].filter((x) => x && x.filename);
      if (!list.length) return;
      const e = entry(pid);
      for (const x of list) {
        const im = { filename: String(x.filename), subfolder: String(x.subfolder || ""), type: String(x.type || "output"), node: d.node != null ? String(d.node) : null, ...(x.format ? { format: x.format } : {}) };
        const k = key(im);
        if (e.seen.has(k)) continue;
        e.seen.add(k);
        e.images.push(im);
        if (!/\.(mp4|webm|mkv|mov|mp3|wav|flac|opus|ogg|m4a)$/i.test(im.filename)) protect(pid, im);
      }
    } else if (m.type === "execution_success" || m.type === "execution_error" || m.type === "execution_interrupted" || (m.type === "executing" && d.node == null)) {
      const e = prompts.get(pid);
      if (e) { if (!e.done) setTimeout(() => drop(pid), 120000).unref?.(); e.done = true; e.status = m.type === "execution_error" ? "error" : m.type === "execution_interrupted" ? "interrupted" : "done"; }
    }
  }
  // Server→client frames only (never masked). Handles fragmentation; passes every byte through unchanged.
  function tap() {
    let buf = Buffer.alloc(0), frags = [], fragOp = 0, inHeaders = true, dead = false;
    return new Transform({
      transform(chunk, _enc, cb) {
        this.push(chunk);
        try {
          buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
          if (inHeaders) {
            const idx = buf.indexOf("\r\n\r\n");
            if (idx === -1) return cb();
            buf = buf.subarray(idx + 4);
            inHeaders = false;
          }
          while (!dead && buf.length >= 2) {
            const b0 = buf[0], b1 = buf[1];
            const fin = (b0 & 0x80) !== 0, op = b0 & 0x0f, rsv = b0 & 0x70, masked = (b1 & 0x80) !== 0;
            let len = b1 & 0x7f, hdr = 2;
            if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); hdr = 4; }
            else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); hdr = 10; }
            if (masked || len > 64 * 1024 * 1024) { buf = Buffer.alloc(0); dead = true; break; } // unexpected: stop reading this socket
            if (buf.length < hdr + len) break;
            const payload = buf.subarray(hdr, hdr + len);
            buf = buf.subarray(hdr + len);
            if (op === 1 || op === 0) {
              if (op === 1) { frags = []; fragOp = rsv ? -1 : 1; }
              if (fragOp === 1) frags.push(Buffer.from(payload));
              if (fin && fragOp === 1) {
                try { onEvent(JSON.parse(Buffer.concat(frags).toString("utf8"))); } catch {}
                frags = [];
              }
            }
          }
        } catch {}
        cb();
      },
    });
  }
  function list(pid) {
    const e = prompts.get(String(pid || ""));
    const prot = !!vault?.active?.();
    if (!e) return { prompt_id: pid, known: false, done: false, protected: prot, images: [] };
    const images = [];
    for (const im of e.images) {
      if (prot) { if (im.midVault) images.push({ vault: im.midVault, node: im.node, filename: im.filename, subfolder: im.subfolder, type: im.type }); }
      else images.push({ filename: im.filename, subfolder: im.subfolder, type: im.type, node: im.node, ...(im.format ? { format: im.format } : {}) });
    }
    return { prompt_id: pid, known: true, done: e.done, status: e.status, protected: prot, images };
  }
  return { tap, onEvent, list, release: drop, size: () => prompts.size };
}
