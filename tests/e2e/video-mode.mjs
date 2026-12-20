// Self-contained headless Chromium e2e test for Video Generation Mode (v1.8.0)
// Covers: Desktop, 390px Mobile (zero overflow), No-Storage Chrome, Low Data tap-to-load, and Privacy Vault lock/unlock.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import net from "node:net";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const puppeteer = require("/workspace/lmweb-inputfix-scratch/node_modules/puppeteer-core");
const CHROME = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find((p) => fs.existsSync(p));
if (!CHROME) throw new Error("No Chromium binary found");

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fails = 0;
const check = (label, cond, extra = "") => {
  if (!cond) fails++;
  console.log(`${cond ? "✓" : "✗"} ${label}${extra ? " — " + extra : ""}`);
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-video-e2e-"));
const outDir = path.join(tmp, "comfy-out");
const inDir = path.join(tmp, "comfy-in");
const cfgDir = path.join(tmp, "helper-cfg");
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(inDir, { recursive: true });
fs.mkdirSync(cfgDir, { recursive: true });

// Minimal valid ftyp+moov MP4 bytes (recognized as video/mp4 by sniffMime and browser)
const mp4Bytes = Buffer.concat([
  Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.from([0, 0, 2, 0]), Buffer.from("isomiso2mp41"),
  Buffer.from([0, 0, 0, 8]), Buffer.from("mdat"), Buffer.alloc(64, 0),
]);
const png1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

// 1. Static site server
const ROOT = path.resolve("/workspace/lmweb-video");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".mjs": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };
const siteServer = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  let fp = path.join(ROOT, u.pathname === "/" ? "index.html" : u.pathname);
  if (!fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404); return res.end(); }
  const ext = path.extname(fp);
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-store" });
  fs.createReadStream(fp).pipe(res);
});
await new Promise((r) => siteServer.listen(0, "127.0.0.1", r));
const sitePort = siteServer.address().port;
const SITE_URL = `http://127.0.0.1:${sitePort}/`;

// 2. Mock ComfyUI server (with video nodes + VHS_VideoCombine + /view + /upload/image + /prompt + /history)
const comfyHistory = {};
let promptSeq = 0;
let videoViewFetches = 0;
const mockComfy = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname === "/system_stats") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ system: { comfyui_version: "0.3.20" }, devices: [{ name: "MockGPU", type: "cuda", vram_total: 24e9, vram_free: 20e9 }] }));
  }
  if (u.pathname === "/queue") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
  }
  if (u.pathname === "/object_info") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [["sdxl_base.safetensors"]] } } },
      UNETLoader: { input: { required: { unet_name: [["wan2.1_t2v.safetensors"]] } } },
      CLIPLoader: { input: { required: { clip_name: [["umt5_xxl.safetensors"]] } } },
      VAELoader: { input: { required: { vae_name: [["wan_vae.safetensors"]] } } },
      EmptyHunyuanLatentVideo: { input: { required: {} } },
      WanImageToVideo: { input: { required: {} } },
      VHS_VideoCombine: { input: { required: {} } },
      LoadImage: { input: { required: { image: [["start.png"], { image_upload: true }] } } },
      VAEEncode: { input: { required: {} } },
      LoraLoader: { input: { required: { lora_name: [["style.safetensors"]] } } },
      KSampler: { input: { required: { sampler_name: [["euler", "uni_pc"]], scheduler: [["normal", "simple"]] } } },
    }));
  }
  if (u.pathname === "/upload/image" && req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      fs.writeFileSync(path.join(inDir, "start.png"), png1x1);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ name: "start.png", subfolder: "", type: "input" }));
    });
    return;
  }
  if (u.pathname === "/prompt" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const pid = "e2e-vid-" + (++promptSeq);
      const fname = `wan_clip_${promptSeq}.mp4`;
      fs.writeFileSync(path.join(outDir, fname), mp4Bytes);
      comfyHistory[pid] = {
        prompt: [1, pid, {}, { client_id: "e2e-browser" }],
        status: { completed: true, status_str: "success", messages: [["execution_start", { timestamp: Date.now() }], ["execution_success", {}]] },
        outputs: { "90": { videos: [{ filename: fname, subfolder: "", type: "output", format: "video/h264-mp4" }] } },
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ prompt_id: pid, number: promptSeq }));
      setTimeout(() => {
        for (const s of wsClients) {
          wsSend(s, { type: "executing", data: { node: "90", prompt_id: pid } });
          wsSend(s, { type: "execution_success", data: { prompt_id: pid } });
          wsSend(s, { type: "executing", data: { node: null, prompt_id: pid } });
        }
      }, 150);
    });
    return;
  }
  if (u.pathname.startsWith("/history/")) {
    const pid = decodeURIComponent(u.pathname.slice("/history/".length));
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify(comfyHistory[pid] ? { [pid]: comfyHistory[pid] } : {}));
  }
  if (u.pathname === "/history" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try { const j = JSON.parse(body); for (const id of j.delete || []) delete comfyHistory[id]; } catch {}
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
    return;
  }
  if (u.pathname === "/view") {
    const fn = u.searchParams.get("filename") || "";
    const ty = u.searchParams.get("type") || "output";
    const fp = path.join(ty === "input" ? inDir : outDir, path.basename(fn));
    if (!fs.existsSync(fp)) { res.writeHead(404); return res.end(); }
    if (fn.endsWith(".mp4")) videoViewFetches++;
    const buf = fs.readFileSync(fp);
    res.writeHead(200, { "Content-Type": fn.endsWith(".mp4") ? "video/mp4" : "image/png", "Content-Length": buf.length, "Accept-Ranges": "bytes" });
    return res.end(req.method === "HEAD" ? undefined : buf);
  }
  res.writeHead(404); res.end();
});

const wsClients = new Set();
function wsSend(sock, obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x81, len]);
  else { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(len, 2); }
  try { sock.write(Buffer.concat([head, payload])); } catch {}
}
mockComfy.on("upgrade", (req, sock) => {
  const key = req.headers["sec-websocket-key"] || "";
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
  wsClients.add(sock);
  sock.on("close", () => wsClients.delete(sock));
  sock.on("error", () => wsClients.delete(sock));
  wsSend(sock, { type: "status", data: { status: { exec_info: { queue_remaining: 0 } } } });
});

await new Promise((r) => mockComfy.listen(0, "127.0.0.1", r));
const comfyPort = mockComfy.address().port;

// 3. Real Helper server
const helperPort = await freePort();
const HELPER_URL = `http://127.0.0.1:${helperPort}`;
const TOKEN = "e2e-video-token-999";
const cfgPath = path.join(cfgDir, "config.json");
fs.writeFileSync(cfgPath, JSON.stringify({ token: TOKEN, workspaceRoots: [cfgDir], browser: { enabled: false } }));

const helperProc = spawn(process.execPath, [
  path.join(ROOT, "agent-server/server.js"),
  "--port", String(helperPort),
  "--config", cfgPath,
  "--comfyui-url", `http://127.0.0.1:${comfyPort}`,
  "--origin", `http://127.0.0.1:${sitePort}`,
], {
  env: { ...process.env, LMW_VAULT_SCRYPT_N: "1024", LMW_VAULT_NO_DPAPI: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});

let helperOut = "";
helperProc.stdout.on("data", (d) => (helperOut += d.toString()));
helperProc.stderr.on("data", (d) => (helperOut += d.toString()));
for (let i = 0; i < 100 && !/rig helper v/.test(helperOut); i++) await sleep(100);
if (!/rig helper v/.test(helperOut)) throw new Error("Helper failed to start: " + helperOut);

// Helper to inject a mock Supabase client right after vendor/supabase.slim.min.js loads
function installMockSupabase(page, { helperUrl, token, nullLS = false, lowData = false }) {
  return page.evaluateOnNewDocument(({ helperUrl, token, nullLS, lowData }) => {
    if (nullLS) {
      for (const k of ["localStorage", "sessionStorage"]) {
        Object.defineProperty(window, k, { get() { throw new DOMException("The operation is insecure.", "SecurityError"); } });
      }
    }
    const db = {
      user_settings: [{ user_id: "u1", server_url: helperUrl, api_token: token, agent_url: helperUrl, agent_token: token, default_model: "", comfy_prefs: {} }],
      conversations: [],
      messages: [],
      comfy_generations: [],
      comfy_workflows: [],
    };
    let seq = 1;
    const mkQuery = (table) => {
      const q = { _filters: [], _op: "select", _payload: null, _single: false, _order: null };
      const api = {
        select() { return api; },
        insert(row) { q._op = "insert"; q._payload = Array.isArray(row) ? row : [row]; return api; },
        update(patch) { q._op = "update"; q._payload = patch; return api; },
        upsert(row) { q._op = "upsert"; q._payload = Array.isArray(row) ? row : [row]; return api; },
        delete() { q._op = "delete"; return api; },
        eq(col, val) { q._filters.push((r) => r[col] === val); return api; },
        in(col, vals) { q._filters.push((r) => vals.includes(r[col])); return api; },
        order(col, opts) { q._order = { col, asc: opts?.ascending !== false }; return api; },
        limit() { return api; },
        single() { q._single = true; return api; },
        maybeSingle() { q._single = true; return api; },
        then(resolve, reject) {
          try {
            const arr = db[table] || (db[table] = []);
            let out;
            if (q._op === "insert") {
              const added = q._payload.map((r) => ({ id: r.id || (table + "-" + (seq++)), user_id: "u1", created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...r }));
              arr.push(...added);
              out = q._single ? added[0] : added;
            } else if (q._op === "upsert") {
              for (const r of q._payload) {
                const i = arr.findIndex((x) => (r.user_id && x.user_id === r.user_id) || (r.id && x.id === r.id));
                if (i >= 0) Object.assign(arr[i], r); else arr.push({ user_id: "u1", ...r });
              }
              out = q._single ? arr[0] : arr;
            } else if (q._op === "update") {
              const hits = arr.filter((r) => q._filters.every((f) => f(r)));
              hits.forEach((r) => Object.assign(r, q._payload));
              out = q._single ? hits[0] : hits;
            } else if (q._op === "delete") {
              const keep = arr.filter((r) => !q._filters.every((f) => f(r)));
              db[table] = keep;
              out = [];
            } else {
              let hits = arr.filter((r) => q._filters.every((f) => f(r)));
              if (q._order) hits = [...hits].sort((a, b) => String(a[q._order.col] || "").localeCompare(String(b[q._order.col] || "")) * (q._order.asc ? 1 : -1));
              out = q._single ? (hits[0] || null) : hits;
            }
            resolve({ data: out, error: null });
          } catch (e) { reject ? reject(e) : resolve({ data: null, error: e }); }
        },
      };
      return api;
    };
    const fakeUser = { id: "u1", email: "test@example.com" };
    const fakeSess = { access_token: "tok", refresh_token: "ref", user: fakeUser };
    const listeners = [];
    const client = {
      auth: {
        getSession: async () => ({ data: { session: fakeSess }, error: null }),
        onAuthStateChange: (cb) => { listeners.push(cb); setTimeout(() => cb("SIGNED_IN", fakeSess), 10); return { data: { subscription: { unsubscribe() {} } } }; },
        signOut: async () => ({ error: null }),
      },
      from: mkQuery,
    };
    Object.defineProperty(window, "supabase", {
      configurable: true,
      get() { return { createClient: () => client }; },
      set() {},
    });
    if (lowData) {
      Object.defineProperty(navigator, "connection", { configurable: true, get: () => ({ saveData: true, effectiveType: "2g", addEventListener() {} }) });
    }
    window.__E2E_DB = db;
  }, { helperUrl, token, nullLS, lowData });
}

const br = await puppeteer.launch({ executablePath: CHROME, headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox"] });
try {
  // ===== TEST 1: DESKTOP (Video mode, Simple/Advanced, Playback, Reuse, Privacy Vault) =====
  {
    const errs = [], dialogs = [];
    const p = await br.newPage();
    await p.setViewport({ width: 1366, height: 860 });
    p.on("pageerror", (e) => errs.push("pageerror: " + e.message));
    p.on("console", (m) => { if (m.type() === "error" && !/favicon|Failed to load resource/.test(m.text())) errs.push("console: " + m.text()); });
    p.on("dialog", (d) => { dialogs.push(d.type() + ": " + d.message()); d.dismiss(); });
    await installMockSupabase(p, { helperUrl: HELPER_URL, token: TOKEN });
    await p.goto(SITE_URL, { waitUntil: "domcontentloaded" });
    await p.waitForSelector("#mode-btn", { timeout: 18000 });

    // Switch to ComfyUI (Images) first, set custom image steps=35, then switch to Video
    await p.click("#mode-btn");
    await p.waitForSelector('#mode-opt-comfy');
    await p.click('#mode-opt-comfy');
    await p.waitForFunction(() => document.body.classList.contains("mode-comfy") && !!window.LMWComfy);
    await p.evaluate(() => { window.LMWComfy.prefs().params.steps = 35; window.LMWComfy.savePrefs(); });

    // Switch to Video mode via Mode menu
    await p.click("#mode-btn");
    await p.waitForSelector('#mode-opt-video');
    await p.click('#mode-opt-video');
    await p.waitForFunction(() => document.body.classList.contains("mode-video"));
    const sendTxt = await p.$eval("#send", (e) => e.textContent);
    check("Desktop: switched to Video mode (🎬 button)", sendTxt === "🎬", sendTxt);

    // Wait for object_info so Simple Video detects Wan + VHS_VideoCombine
    await p.waitForFunction(() => !!window.LMWComfy.state.vobj?.ready, { timeout: 8000 });
    const stripText = await p.$eval("#comfy-strip", (e) => e.innerText);
    check("Desktop: Video strip shows frames & fps", /33f @ 16fps/.test(stripText), stripText.slice(0, 80));

    // Open Settings panel → Simple tab shows Frames & FPS
    await p.click('#comfy-strip [data-a="panel"]');
    await p.waitForSelector('.cf-panel input[data-k="frames"]');
    const hasFps = !!(await p.$('.cf-panel input[data-k="fps"]'));
    check("Desktop: Video Simple panel has Frames & FPS inputs", hasFps);

    // Switch to Advanced tab and import a video workflow JSON (with frames, fps, LoadImage, VHS_VideoCombine)
    await p.click('.cf-panel [data-t="advanced"]');
    const advWf = {
      "1": { class_type: "UNETLoader", inputs: { unet_name: "wan2.1_t2v.safetensors", weight_dtype: "default" } },
      "2": { class_type: "CLIPTextEncode", inputs: { text: "ocean waves", clip: ["10", 0] }, _meta: { title: "Positive" } },
      "3": { class_type: "CLIPTextEncode", inputs: { text: "blurry", clip: ["10", 0] }, _meta: { title: "Negative" } },
      "5": { class_type: "EmptyHunyuanLatentVideo", inputs: { width: 832, height: 480, length: 49, batch_size: 1 }, _meta: { title: "Latent Video" } },
      "6": { class_type: "KSampler", inputs: { seed: 77, steps: 15, cfg: 6, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["1", 0], positive: ["2", 0], negative: ["3", 0], latent_image: ["5", 0] } },
      "90": { class_type: "VHS_VideoCombine", inputs: { images: ["8", 0], frame_rate: 24, filename_prefix: "WanAdv", format: "video/h264-mp4" }, _meta: { title: "VHS Video" } },
    };
    await p.evaluate((wfStr) => {
      const inp = document.querySelector('.cf-panel input[data-p="wffile"]');
      const dt = new DataTransfer();
      dt.items.add(new File([wfStr], "wan-video.json", { type: "application/json" }));
      inp.files = dt.files;
      inp.dispatchEvent(new Event("change", { bubbles: true }));
    }, JSON.stringify(advWf));
    await p.waitForSelector('.cf-panel input[data-fk="5.length"]');
    const hasAdvFps = !!(await p.$('.cf-panel input[data-fk="90.frame_rate"]'));
    check("Desktop: Advanced Video workflow exposes Frames (5.length) & FPS (90.frame_rate)", hasAdvFps);
    await p.click('.cf-panel [data-p="close"]');

    // Generate a video!
    await p.click("#input");
    await p.type("#input", "cinematic drone shot over snowy mountains");
    await p.click("#send");
    await p.waitForSelector(".cf-card video.cf-video", { timeout: 15000 });
    await p.waitForFunction(() => document.querySelector(".cf-card video.cf-video")?.src?.startsWith("blob:"), { timeout: 18000 });
    const vidAttrs = await p.$eval(".cf-card video.cf-video", (v) => ({ controls: v.controls, loop: v.loop, playsInline: v.playsInline, preload: v.getAttribute("preload"), hasSrc: v.src.startsWith("blob:") }));
    check("Desktop: generated .mp4 renders in <video controls playsinline loop preload='metadata'> with blob src", vidAttrs.controls && vidAttrs.loop && vidAttrs.playsInline && vidAttrs.preload === "metadata" && vidAttrs.hasSrc, JSON.stringify(vidAttrs));

    // Reuse settings restores prompt
    await p.evaluate(() => { document.querySelector("#input").value = ""; });
    await p.click('.cf-card [data-a="reuse"]');
    const reusedPrompt = await p.$eval("#input", (e) => e.value);
    check("Desktop: Reuse settings restores video prompt", reusedPrompt === "cinematic drone shot over snowy mountains", reusedPrompt);

    // Switch back to ComfyUI (Images) and verify image steps=35 and image useAdvanced=false were NOT clobbered!
    await p.click("#mode-btn");
    await p.click("#mode-opt-comfy");
    await p.waitForFunction(() => document.body.classList.contains("mode-comfy"));
    const imgPreserved = await p.evaluate(() => ({ steps: window.LMWComfy.prefs().params.steps, useAdv: window.LMWComfy.prefs().useAdvanced }));
    check("Desktop: Image mode settings preserved independently of Video mode", imgPreserved.steps === 35 && imgPreserved.useAdv === false, JSON.stringify(imgPreserved));

    check("Desktop: 0 console/page errors", errs.length === 0, errs.join(" | "));
    check("Desktop: 0 native dialogs", dialogs.length === 0, dialogs.join(" | "));
    await p.close();
  }

  // ===== TEST 2: MOBILE (390px, zero horizontal overflow) =====
  {
    const errs = [], dialogs = [];
    const p = await br.newPage();
    await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    p.on("pageerror", (e) => errs.push("pageerror: " + e.message));
    p.on("console", (m) => { if (m.type() === "error" && !/favicon|Failed to load resource/.test(m.text())) errs.push("console: " + m.text()); });
    p.on("dialog", (d) => { dialogs.push(d.type() + ": " + d.message()); d.dismiss(); });
    await installMockSupabase(p, { helperUrl: HELPER_URL, token: TOKEN });
    await p.goto(SITE_URL, { waitUntil: "domcontentloaded" });
    await p.waitForSelector("#mode-btn", { timeout: 18000 });
    await p.click("#mode-btn");
    await p.waitForSelector("#mode-opt-video");
    await p.click("#mode-opt-video");
    await p.waitForFunction(() => document.body.classList.contains("mode-video") && !!window.LMWComfy?.state?.vobj?.ready && window.LMWComfy?.state?.wsOpen, { timeout: 8000 });
    await p.click("#input");
    await p.type("#input", "mobile video test");
    await p.click("#send");
    await p.waitForSelector(".cf-card video.cf-video", { timeout: 15000 });
    const overflow = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    check("Mobile 390px: zero horizontal overflow in Video mode", overflow.sw <= overflow.cw, JSON.stringify(overflow));
    check("Mobile 390px: 0 console/page errors", errs.length === 0, errs.join(" | "));
    await p.close();
  }

  // ===== TEST 3: NO-STORAGE CHROME =====
  {
    const errs = [], dialogs = [];
    const p = await br.newPage();
    await p.setViewport({ width: 1280, height: 800 });
    p.on("pageerror", (e) => errs.push("pageerror: " + e.message));
    p.on("console", (m) => { if (m.type() === "error" && !/favicon|Failed to load resource/.test(m.text())) errs.push("console: " + m.text()); });
    p.on("dialog", (d) => { dialogs.push(d.type() + ": " + d.message()); d.dismiss(); });
    await installMockSupabase(p, { helperUrl: HELPER_URL, token: TOKEN, nullLS: true });
    await p.goto(SITE_URL, { waitUntil: "domcontentloaded" });
    await p.waitForSelector("#mode-btn", { timeout: 18000 });
    await p.click("#mode-btn");
    await p.waitForSelector("#mode-opt-video");
    await p.click("#mode-opt-video");
    await p.waitForFunction(() => document.body.classList.contains("mode-video") && !!window.LMWComfy?.state?.vobj?.ready && window.LMWComfy?.state?.wsOpen, { timeout: 8000 });
    await p.click("#input");
    await p.type("#input", "no-storage video test");
    await p.click("#send");
    await p.waitForSelector(".cf-card video.cf-video", { timeout: 18000 });
    check("No-Storage Chrome: Video mode works with 0 console/page errors", errs.length === 0, errs.join(" | "));
    await p.close();
  }

  // ===== TEST 4: LOW DATA MODE (tap-to-load video placeholder, no auto-fetch) =====
  {
    const errs = [];
    const p = await br.newPage();
    await p.setViewport({ width: 1280, height: 800 });
    p.on("pageerror", (e) => errs.push("pageerror: " + e.message));
    p.on("console", (m) => { if (m.type() === "error" && !/favicon|Failed to load resource/.test(m.text())) errs.push("console: " + m.text()); });
    await installMockSupabase(p, { helperUrl: HELPER_URL, token: TOKEN, lowData: true });
    await p.goto(SITE_URL, { waitUntil: "domcontentloaded" });
    await p.waitForSelector("#mode-btn", { timeout: 18000 });
    await p.click("#mode-btn");
    await p.waitForSelector("#mode-opt-video");
    await p.click("#mode-opt-video");
    await p.waitForFunction(() => document.body.classList.contains("mode-video") && !!window.LMWComfy?.state?.vobj?.ready && window.LMWComfy?.state?.wsOpen, { timeout: 8000 });

    const fetchesBefore = videoViewFetches;
    await p.click("#input");
    await p.type("#input", "low data video test");
    await p.click("#send");
    await p.waitForSelector(".cf-card .cf-vid-ph button[data-ld='load']", { timeout: 18000 });
    await sleep(400);
    const fetchesWhileHeld = videoViewFetches - fetchesBefore;
    check("Low Data mode: video shows tap-to-load placeholder and does NOT auto-fetch .mp4", fetchesWhileHeld === 0, `fetches=${fetchesWhileHeld}`);

    await p.click(".cf-card .cf-vid-ph button[data-ld='load']");
    await p.waitForSelector(".cf-card video.cf-video", { timeout: 18000 });
    await p.waitForFunction(() => document.querySelector(".cf-card video.cf-video")?.src?.startsWith("blob:"), { timeout: 18000 });
    const fetchesAfterTap = videoViewFetches - fetchesBefore;
    check("Low Data mode: clicking 'Load video' fetches and renders <video>", fetchesAfterTap >= 1, `fetches=${fetchesAfterTap}`);
    check("Low Data mode: 0 console/page errors", errs.length === 0, errs.join(" | "));
    await p.close();
  }

  // ===== TEST 5: PRIVACY VAULT (encrypt + wipe + lock hides video + unlock restores video) =====
  {
    const errs = [], dialogs = [];
    const p = await br.newPage();
    await p.setViewport({ width: 1366, height: 860 });
    p.on("pageerror", (e) => errs.push("pageerror: " + e.message));
    p.on("console", (m) => { if (m.type() === "error" && !/favicon|Failed to load resource/.test(m.text())) errs.push("console: " + m.text()); });
    p.on("dialog", (d) => { dialogs.push(d.type() + ": " + d.message()); d.dismiss(); });
    await installMockSupabase(p, { helperUrl: HELPER_URL, token: TOKEN });
    await p.goto(SITE_URL, { waitUntil: "domcontentloaded" });
    await p.waitForSelector("#mode-btn", { timeout: 10000 });
    // Switch back to Video mode and test Privacy Vault (encrypt + wipe + lock hides video + unlock restores video)
    await p.click("#mode-btn");
    await p.click("#mode-opt-video");
    await p.waitForFunction(() => document.body.classList.contains("mode-video"));
    // Enable password vault via helper API directly, then refresh vault status in UI
    const cfgR = await fetch(HELPER_URL + "/api/comfyui/vault/config", {
      method: "POST",
      headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "password", password: "e2e-vault-password", acknowledge: true, outputDir: outDir }),
    });
    check("Desktop Privacy: enabled password vault", cfgR.status === 200);
    // Unlock in browser
    const uR = await fetch(HELPER_URL + "/api/comfyui/vault/unlock", {
      method: "POST",
      headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ password: "e2e-vault-password" }),
    });
    const { session: vSess } = await uR.json();
    await p.evaluate(async (s) => {
      try { sessionStorage.setItem("lmw-vault-sess", s); } catch {}
      window.LMWComfy.state.vsess = s;
      await window.LMWComfy.probe();
    }, vSess);
    await sleep(300);

    // Clear plaintext files left from earlier unprotected run
    for (const f of fs.readdirSync(outDir)) fs.unlinkSync(path.join(outDir, f));

    // Generate protected video
    await p.click("#input");
    await p.evaluate(() => { document.querySelector("#input").value = ""; });
    await p.type("#input", "secret vaulted video clip");
    await p.click("#send");
    await p.waitForSelector(".cf-card video.cf-video", { timeout: 18000 });
    await p.waitForFunction(() => document.querySelector(".cf-card video.cf-video")?.src?.startsWith("blob:"), { timeout: 18000 });
    const remainingPlain = fs.readdirSync(outDir);
    check("Desktop Privacy: plaintext .mp4 wiped from ComfyUI output dir", remainingPlain.length === 0, JSON.stringify(remainingPlain));

    // Lock vault → video MUST be hidden immediately
    await fetch(HELPER_URL + "/api/comfyui/vault/lock", { method: "POST", headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ all: true }) });
    await p.evaluate(() => { window.LMWComfy.state.infoAt = 0; return window.LMWComfy.probe(); });
    await p.waitForSelector(".cf-card .cf-locked", { timeout: 8000 });
    const lockedTxt = await p.$eval(".cf-card .cf-locked", (e) => e.innerText);
    const vidCountLocked = (await p.$$(".cf-card video.cf-video")).length;
    check("Desktop Privacy: locking vault immediately hides <video> and shows locked placeholder", vidCountLocked === 0 && /protected video/i.test(lockedTxt), lockedTxt);


    // Unlock again -> video reappears and loads!
    const uR2 = await fetch(HELPER_URL + "/api/comfyui/vault/unlock", { method: "POST", headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ password: "e2e-vault-password" }) });
    const { session: vSess2 } = await uR2.json();
    await p.evaluate(async (s) => {
      try { sessionStorage.setItem("lmw-vault-sess", s); } catch {}
      window.LMWComfy.state.vsess = s;
      window.LMWComfy.state.infoAt = 0;
      await window.LMWComfy.probe();
    }, vSess2);
    await p.waitForSelector(".cf-card video.cf-video", { timeout: 10000 });
    await p.waitForFunction(() => document.querySelector(".cf-card video.cf-video")?.src?.startsWith("blob:"), { timeout: 10000 });
    check("Desktop Privacy: unlocking vault restores <video> playback", true);
    check("Desktop Privacy: 0 console/page errors", errs.length === 0, errs.join(" | "));
    await p.close();
  }
} finally {
  await br.close();
  try { helperProc.kill("SIGTERM"); } catch {}
  try { mockComfy.close(); } catch {}
  try { siteServer.close(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

if (fails) { console.error(`\n${fails} FAILED`); process.exit(1); }
console.log("\nALL E2E CHECKS PASSED");
