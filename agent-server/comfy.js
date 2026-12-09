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

export function makeComfy({ cfg, save, corsHeaders, tokenOk, vault = null, keepAwake = null, log = console }) {
  const base = () => normComfyUrl(cfg.comfyuiUrl || DEFAULT_COMFY_URL);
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

  async function setUrl(u) {
    cfg.comfyuiUrl = normComfyUrl(u);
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
      res.writeHead(ur.statusCode || 502, out);
      if (req.method === "POST" && rel === "prompt" && ur.statusCode === 200) { // a queued prompt: keep the PC awake until it leaves ComfyUI's queue
        const parts = []; let n = 0;
        ur.on("data", (c) => { if ((n += c.length) < 65536) parts.push(c); });
        ur.on("end", () => { try { prompts.track(JSON.parse(Buffer.concat(parts).toString("utf8")).prompt_id); } catch {} });
      }
      ur.pipe(res);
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
    url.searchParams.delete("token"); url.searchParams.delete("ticket");
    const target = new URL(base());
    const port = Number(target.port) || (target.protocol === "https:" ? 443 : 80);
    const path = (target.pathname.replace(/\/+$/, "") || "") + "/ws" + (url.search || "");
    const up = target.protocol === "https:" ? tls.connect({ host: target.hostname, port, servername: target.hostname }) : net.connect({ host: target.hostname, port });
    const lines = [`GET ${path} HTTP/1.1`, `Host: ${target.host}`, "Upgrade: websocket", "Connection: Upgrade",
      `Sec-WebSocket-Key: ${req.headers["sec-websocket-key"] || crypto.randomBytes(16).toString("base64")}`,
      `Sec-WebSocket-Version: ${req.headers["sec-websocket-version"] || 13}`];
    if (req.headers["sec-websocket-extensions"]) lines.push(`Sec-WebSocket-Extensions: ${req.headers["sec-websocket-extensions"]}`);
    if (req.headers["sec-websocket-protocol"]) lines.push(`Sec-WebSocket-Protocol: ${req.headers["sec-websocket-protocol"]}`);
    up.once(target.protocol === "https:" ? "secureConnect" : "connect", () => {
      up.write(lines.join("\r\n") + "\r\n\r\n");
      if (head?.length) up.write(head);
      up.pipe(socket); socket.pipe(up);
    });
    const close = () => { try { socket.destroy(); } catch {} try { up.destroy(); } catch {} };
    up.on("error", (e) => { log.warn?.(`[comfyui] websocket to ${base()} failed: ${e.code || e.message}`); if (!socket.destroyed && socket.bytesWritten === 0) fail(502, "Bad Gateway"); close(); });
    socket.on("error", close); socket.on("close", close); up.on("close", close);
    socket.setNoDelay?.(true); socket.setTimeout?.(0);
    return true;
  }

  return { health, setUrl, proxy, upgrade, base, setGpu, prompts };
}
