// Self-contained headless Chromium e2e test for v1.9.1:
// LoRAs, Gallery (All | Images | Videos | Music), and Checkpoint install/use in both Video and Music modes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import net from "node:net";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-vmlg-e2e-"));
const outDir = path.join(tmp, "comfy-out");
const ckptDir = path.join(tmp, "checkpoints");
const loraDir = path.join(tmp, "loras");
const cfgDir = path.join(tmp, "helper-cfg");
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(ckptDir, { recursive: true });
fs.mkdirSync(loraDir, { recursive: true });
fs.mkdirSync(cfgDir, { recursive: true });

// Create sample local checkpoint & LoRA files for the Models drawer
fs.writeFileSync(path.join(ckptDir, "ace_step_v1_3.5b.safetensors"), Buffer.alloc(64, 1));
fs.writeFileSync(path.join(ckptDir, "ltx_video_0.9.safetensors"), Buffer.alloc(64, 2));
fs.writeFileSync(path.join(loraDir, "motion_boost.safetensors"), Buffer.alloc(64, 3));
fs.writeFileSync(path.join(loraDir, "synth_style.safetensors"), Buffer.alloc(64, 4));

const mp4Bytes = Buffer.concat([
  Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.from([0, 0, 2, 0]), Buffer.from("isomiso2mp41"),
  Buffer.from([0, 0, 0, 8]), Buffer.from("mdat"), Buffer.alloc(64, 0),
]);
const wavBytes = (() => {
  const dataSize = 1600, buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + dataSize, 4); buf.write("WAVE", 8); buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(8000, 28); buf.writeUInt16LE(1, 32); buf.writeUInt16LE(8, 34); buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40); buf.fill(128, 44);
  return buf;
})();

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "../..");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".mjs": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };
const siteServer = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  let fp = path.join(ROOT, u.pathname === "/" ? "index.html" : u.pathname);
  if (!fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": MIME[path.extname(fp)] || "application/octet-stream", "Cache-Control": "no-store" });
  fs.createReadStream(fp).pipe(res);
});
await new Promise((r) => siteServer.listen(0, "127.0.0.1", r));
const sitePort = siteServer.address().port;
const SITE_URL = `http://127.0.0.1:${sitePort}/`;

// Mock ComfyUI
const comfyHistory = {};
const sentPrompts = [];
let promptSeq = 0;
let mediaViewFetches = 0;
const mockComfy = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname === "/system_stats") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ system: { comfyui_version: "0.3.25" }, devices: [{ name: "MockGPU", type: "cuda", vram_total: 24e9, vram_free: 20e9 }] }));
  }
  if (u.pathname === "/queue") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
  }
  if (u.pathname === "/object_info") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [["ace_step_v1_3.5b.safetensors", "ltx_video_0.9.safetensors"]] } } },
      UNETLoader: { input: { required: { unet_name: [["wan2.1_t2v.safetensors"]] } } },
      CLIPLoader: { input: { required: { clip_name: [["umt5_xxl.safetensors"]] } } },
      VAELoader: { input: { required: { vae_name: [["wan_vae.safetensors"]] } } },
      EmptyHunyuanLatentVideo: { input: { required: {} } },
      VHS_VideoCombine: { input: { required: {} } },
      EmptyAceStepLatentAudio: { input: { required: { seconds: ["FLOAT"], batch_size: ["INT"] } } },
      TextEncodeAceStepAudio: { input: { required: { tags: ["STRING"], lyrics: ["STRING"], lyrics_strength: ["FLOAT"] } } },
      ConditioningZeroOut: { input: { required: { conditioning: ["CONDITIONING"] } } },
      VAEDecodeAudio: { input: { required: { samples: ["LATENT"], vae: ["VAE"] } } },
      SaveAudioMP3: { input: { required: { audio: ["AUDIO"], filename_prefix: ["STRING"] } } },
      LoraLoader: { input: { required: { lora_name: [["motion_boost.safetensors", "synth_style.safetensors"]] } } },
      LoraLoaderModelOnly: { input: { required: { lora_name: [["motion_boost.safetensors", "synth_style.safetensors"]] } } },
      KSampler: { input: { required: { sampler_name: [["euler"]], scheduler: [["normal", "simple"]] } } },
    }));
  }
  if (u.pathname === "/prompt" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body);
      sentPrompts.push(parsed.prompt || {});
      const isAud = Object.values(parsed.prompt || {}).some((n) => /SaveAudio/i.test(n?.class_type || ""));
      const pid = "e2e-p-" + (++promptSeq);
      const fname = isAud ? `song_${promptSeq}.wav` : `clip_${promptSeq}.mp4`;
      fs.writeFileSync(path.join(outDir, fname), isAud ? wavBytes : mp4Bytes);
      comfyHistory[pid] = {
        prompt: [1, pid, {}, { client_id: "e2e-browser" }],
        status: { completed: true, status_str: "success", messages: [["execution_start", { timestamp: Date.now() }], ["execution_success", {}]] },
        outputs: isAud
          ? { "9": { audio: [{ filename: fname, subfolder: "", type: "output", format: "audio/wav" }] } }
          : { "90": { videos: [{ filename: fname, subfolder: "", type: "output", format: "video/h264-mp4" }] } },
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ prompt_id: pid, number: promptSeq }));
      setTimeout(() => {
        for (const s of wsClients) {
          wsSend(s, { type: "executing", data: { node: isAud ? "9" : "90", prompt_id: pid } });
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
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => { res.writeHead(200, { "Content-Type": "application/json" }); res.end("{}"); });
    return;
  }
  if (u.pathname === "/view") {
    const fn = u.searchParams.get("filename") || "";
    const fp = path.join(outDir, path.basename(fn));
    if (!fs.existsSync(fp)) { res.writeHead(404); return res.end(); }
    mediaViewFetches++;
    const buf = fs.readFileSync(fp);
    res.writeHead(200, { "Content-Type": fn.endsWith(".wav") ? "audio/wav" : "video/mp4", "Content-Length": buf.length, "Accept-Ranges": "bytes" });
    return res.end(req.method === "HEAD" ? undefined : buf);
  }
  res.writeHead(404); res.end();
});

const wsClients = new Set();
function wsSend(sock, obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const head = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
  try { sock.write(Buffer.concat([head, payload])); } catch {}
}
mockComfy.on("upgrade", (req, sock) => {
  const key = req.headers["sec-websocket-key"] || "";
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
  wsClients.add(sock);
  sock.on("close", () => wsClients.delete(sock));
  sock.on("error", () => wsClients.delete(sock));
});
await new Promise((r) => mockComfy.listen(0, "127.0.0.1", r));
const comfyPort = mockComfy.address().port;

// Real Helper server pointing at local loraDir and ckptDir
const helperPort = await freePort();
const HELPER_URL = `http://127.0.0.1:${helperPort}`;
const TOKEN = "e2e-vmlg-token-999";
const cfgPath = path.join(cfgDir, "config.json");
fs.writeFileSync(cfgPath, JSON.stringify({ token: TOKEN, workspaceRoots: [cfgDir], browser: { enabled: false }, loras: { dir: loraDir, ckptDir } }));

const helperProc = spawn(process.execPath, [
  path.join(ROOT, "agent-server/server.js"),
  "--port", String(helperPort),
  "--config", cfgPath,
  "--comfyui-url", `http://127.0.0.1:${comfyPort}`,
  "--origin", `http://127.0.0.1:${sitePort}`,
], { env: { ...process.env, LMW_VAULT_SCRYPT_N: "1024", LMW_VAULT_NO_DPAPI: "1" }, stdio: ["ignore", "pipe", "pipe"] });

let helperOut = "";
helperProc.stdout.on("data", (d) => (helperOut += d.toString()));
helperProc.stderr.on("data", (d) => (helperOut += d.toString()));
for (let i = 0; i < 100 && !/rig helper v/.test(helperOut); i++) await sleep(100);
if (!/rig helper v/.test(helperOut)) throw new Error("Helper failed to start: " + helperOut);

function installMockSupabase(page, { helperUrl, token, lowData = false }) {
  return page.evaluateOnNewDocument(({ helperUrl, token, lowData }) => {
    const db = {
      user_settings: [{ user_id: "u1", server_url: helperUrl, api_token: token, agent_url: helperUrl, agent_token: token, default_model: "", comfy_prefs: {} }],
      conversations: [], messages: [], comfy_generations: [], comfy_workflows: [],
    };
    let seq = 1;
    const mkQuery = (table) => {
      const q = { _filters: [], _op: "select", _payload: null, _single: false, _order: null };
      const api = {
        select() { return api; }, insert(row) { q._op = "insert"; q._payload = Array.isArray(row) ? row : [row]; return api; },
        update(patch) { q._op = "update"; q._payload = patch; return api; }, upsert(row) { q._op = "upsert"; q._payload = Array.isArray(row) ? row : [row]; return api; },
        delete() { q._op = "delete"; return api; }, eq(col, val) { q._filters.push((r) => r[col] === val); return api; },
        in(col, vals) { q._filters.push((r) => vals.includes(r[col])); return api; }, filter() { return api; },
        order(col, opts) { q._order = { col, asc: opts?.ascending !== false }; return api; },
        range() { return api; }, limit() { return api; }, single() { q._single = true; return api; }, maybeSingle() { q._single = true; return api; },
        then(resolve) {
          const arr = db[table] || (db[table] = []);
          let out;
          if (q._op === "insert") { const added = q._payload.map((r) => ({ id: r.id || (table + "-" + (seq++)), user_id: "u1", created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...r })); arr.push(...added); out = q._single ? added[0] : added; }
          else if (q._op === "upsert") { for (const r of q._payload) { const i = arr.findIndex((x) => (r.user_id && x.user_id === r.user_id) || (r.id && x.id === r.id)); if (i >= 0) Object.assign(arr[i], r); else arr.push({ user_id: "u1", ...r }); } out = q._single ? arr[0] : arr; }
          else if (q._op === "update") { const hits = arr.filter((r) => q._filters.every((f) => f(r))); hits.forEach((r) => Object.assign(r, q._payload)); out = q._single ? hits[0] : hits; }
          else if (q._op === "delete") { db[table] = arr.filter((r) => !q._filters.every((f) => f(r))); out = []; }
          else { let rows = arr.filter((r) => q._filters.every((f) => f(r))); if (q._order) rows = rows.slice().sort((a, b) => (a[q._order.col] > b[q._order.col] ? 1 : -1) * (q._order.asc ? 1 : -1)); out = q._single ? (rows[0] || null) : rows; }
          resolve({ data: out, error: null });
        },
      };
      return api;
    };
    const fakeClient = {
      auth: {
        async getSession() { return { data: { session: { user: { id: "u1", email: "test@example.com" }, access_token: "fake-jwt" } }, error: null }; },
        onAuthStateChange(cb) { setTimeout(() => cb("SIGNED_IN", { user: { id: "u1", email: "test@example.com" } }), 10); return { data: { subscription: { unsubscribe() {} } } }; },
        async signOut() { return { error: null }; },
      },
      from: mkQuery,
    };
    Object.defineProperty(window, "supabase", { configurable: true, get() { return { createClient: () => fakeClient }; }, set() {} });
    if (lowData) Object.defineProperty(navigator, "connection", { configurable: true, get: () => ({ saveData: true, effectiveType: "2g", addEventListener() {} }) });
  }, { helperUrl, token, lowData });
}

const browser = await puppeteer.launch({ executablePath: CHROME, headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-gpu"] });
const consoleErrors = [], pageErrors = [];
let nativeDialogs = 0;
function watchPage(page) {
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|Failed to load resource/.test(m.text())) consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("dialog", async (d) => { nativeDialogs++; await d.dismiss(); });
}

async function switchMode(page, mode) {
  await page.waitForSelector("#mode-btn", { timeout: 10000 });
  await page.click("#mode-btn");
  await page.waitForSelector(`#mode-opt-${mode}`, { timeout: 5000 });
  await page.click(`#mode-opt-${mode}`);
  await page.waitForFunction((m) => document.body.classList.contains("mode-" + m) && !!document.querySelector("#comfy-strip .cf-chip"), { timeout: 10000 }, mode);
  await sleep(250);
}

try {
  // ===== 1. DESKTOP: Video & Music LoRAs, Checkpoint Models drawer + Use, Gallery filter + Lightbox =====
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 820 });
  watchPage(page);
  await installMockSupabase(page, { helperUrl: HELPER_URL, token: TOKEN });
  await page.goto(SITE_URL, { waitUntil: "networkidle2" });

  // --- VIDEO MODE ---
  await switchMode(page, "video");
  const vidStrip = await page.$eval("#comfy-strip", (el) => el.textContent);
  check("Video: strip has LoRAs, Models, and Gallery chips", vidStrip.includes("LoRA") && vidStrip.includes("Models") && vidStrip.includes("Gallery"), vidStrip.slice(0, 140));

  // Open Video Settings -> add LoRA + check Models button next to UNET
  await page.click('#comfy-strip button[data-a="panel"]');
  await page.waitForSelector('.cf-panel-body button[data-p="addlora"]', { timeout: 5000 });
  const vidHasModelsBtn = await page.$eval('.cf-panel-body button[data-p="ckptlib"]', (el) => !!el);
  check("Video Settings: has Models button next to UNET/Checkpoint picker", vidHasModelsBtn);

  await page.click('.cf-panel-body button[data-p="addlora"]');
  await page.waitForSelector('.cf-panel-body .cf-lora select[data-lk="name"]', { timeout: 5000 });
  await page.select('.cf-panel-body .cf-lora select[data-lk="name"]', "motion_boost.safetensors");
  await page.click(".cf-panel-foot button[data-p='close']");
  await sleep(150);

  const vidStripLora = await page.$eval("#comfy-strip", (el) => el.textContent);
  check("Video: strip shows LoRA ×1 after adding LoRA", vidStripLora.includes("LoRA ×1"));

  // Generate Video -> verify LoraLoader in submitted workflow
  await page.type("#input", "ocean waves");
  await page.click("#send");
  await page.waitForSelector(".cf-card .cf-fig.is-video video.cf-video[src^='blob:']", { timeout: 10000 });
  const lastVidWf = sentPrompts[sentPrompts.length - 1];
  check("Video: submitted workflow chains LoraLoader with motion_boost.safetensors", lastVidWf?.["20"]?.class_type === "LoraLoader" && lastVidWf?.["20"]?.inputs?.lora_name === "motion_boost.safetensors");

  // Open Models drawer from Video strip -> Checkpoints tab, Use checkpoint sets Video ckpt
  await page.click('#comfy-strip button[data-a="ckpts"]');
  await page.waitForSelector("#lora-page .lp-mode button[data-m='checkpoint'][aria-pressed='true']", { timeout: 5000 });
  await page.waitForSelector('#lora-page button[data-l="cuse"]', { timeout: 8000 });
  await page.evaluate(() => {
    const btns = [...document.querySelectorAll('#lora-page button[data-l="cuse"]')];
    const target = btns.find((b) => !b.classList.contains("on")) || btns[1] || btns[0];
    target?.click();
  });
  await sleep(200);
  const vidCkptSet = await page.evaluate(() => ({ vid: window.LMWComfy.prefs().video.params.ckpt, img: window.LMWComfy.prefs().params.ckpt }));
  check("Video: Models drawer Use sets Video checkpoint independently of Image mode", vidCkptSet.vid === "ltx_video_0.9.safetensors" && vidCkptSet.img === "ace_step_v1_3.5b.safetensors", JSON.stringify(vidCkptSet));
  await page.click('#lora-page button[data-l="close"]');
  await sleep(150);

  // --- MUSIC MODE ---
  await switchMode(page, "music");
  const musStrip = await page.$eval("#comfy-strip", (el) => el.textContent);
  check("Music: strip has LoRAs, Models, and Gallery chips", musStrip.includes("LoRA") && musStrip.includes("Models") && musStrip.includes("Gallery"), musStrip.slice(0, 140));

  // Open Music Settings -> add LoRA + lyrics
  await page.click('#comfy-strip button[data-a="panel"]');
  await page.waitForSelector('.cf-panel-body button[data-p="addlora"]', { timeout: 5000 });
  await page.click('.cf-panel-body button[data-p="addlora"]');
  await page.waitForSelector('.cf-panel-body .cf-lora select[data-lk="name"]', { timeout: 5000 });
  await page.select('.cf-panel-body .cf-lora select[data-lk="name"]', "synth_style.safetensors");
  await page.evaluate(() => {
    const lyr = document.querySelector(".cf-panel-body textarea[data-k='lyrics']");
    lyr.value = "[verse]\nElectric stars"; lyr.dispatchEvent(new Event("input", { bubbles: true })); lyr.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.click(".cf-panel-foot button[data-p='close']");
  await sleep(150);

  await page.type("#input", "dreamy synthwave");
  await page.click("#send");
  await page.waitForSelector(".cf-card .cf-fig.is-audio audio.cf-audio[src^='blob:']", { timeout: 10000 });
  const lastMusWf = sentPrompts[sentPrompts.length - 1];
  check("Music: submitted workflow chains LoraLoader with synth_style.safetensors", lastMusWf?.["20"]?.class_type === "LoraLoader" && lastMusWf?.["20"]?.inputs?.lora_name === "synth_style.safetensors");

  // Open Gallery from Music strip -> defaults to Music filter, shows Music tile, opens Lightbox with <audio> & lyrics
  await page.click('#comfy-strip button[data-a="gallery"]');
  await page.waitForSelector('#gallery-media button[data-gm="music"][aria-pressed="true"]', { timeout: 5000 });
  await page.waitForSelector("#gallery-list .gal-tile.is-audio", { timeout: 8000 });
  const musGal = await page.evaluate(() => ({
    audioTiles: document.querySelectorAll("#gallery-list .gal-tile.is-audio").length,
    videoTiles: document.querySelectorAll("#gallery-list .gal-tile.is-video").length,
  }));
  check("Music Gallery: defaults to Music filter showing only Music tiles", musGal.audioTiles >= 1 && musGal.videoTiles === 0, JSON.stringify(musGal));

  // Click Music tile -> Lightbox opens with <audio> and Lyrics
  await page.click("#gallery-list .gal-tile.is-audio");
  await page.waitForSelector(".lb-audio-wrap audio.lb-audio[src^='blob:']", { timeout: 8000 });
  const lbHasLyrics = await page.$eval(".lb-audio-wrap .cf-audio-lyrics pre", (el) => el.textContent.includes("Electric stars"));
  check("Music Gallery Lightbox: plays <audio> and renders collapsible lyrics", lbHasLyrics);
  await page.keyboard.press("Escape");
  await sleep(150);

  // Switch Gallery filter to Videos -> shows Video tile, opens Lightbox with <video>
  await page.click('#gallery-media button[data-gm="video"]');
  await page.waitForSelector("#gallery-list .gal-tile.is-video", { timeout: 5000 });
  const vidGal = await page.evaluate(() => ({
    audioTiles: document.querySelectorAll("#gallery-list .gal-tile.is-audio").length,
    videoTiles: document.querySelectorAll("#gallery-list .gal-tile.is-video").length,
  }));
  check("Gallery filter Videos: shows only Video tiles", vidGal.videoTiles >= 1 && vidGal.audioTiles === 0, JSON.stringify(vidGal));
  await page.click("#gallery-list .gal-tile.is-video");
  await page.waitForSelector("video.lb-video[src^='blob:']", { timeout: 8000 });
  check("Video Gallery Lightbox: plays <video>", true);
  await page.keyboard.press("Escape");
  await page.close();

  // ===== 2. 390px MOBILE: Zero horizontal overflow with Video/Music strips & Gallery media filter =====
  const mob = await browser.newPage();
  await mob.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  watchPage(mob);
  await installMockSupabase(mob, { helperUrl: HELPER_URL, token: TOKEN });
  await mob.goto(SITE_URL, { waitUntil: "networkidle2" });
  await switchMode(mob, "video");
  const ovVid = await mob.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  await mob.click('#comfy-strip button[data-a="gallery"]');
  await sleep(250);
  const ovGal = await mob.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check("Mobile 390px: Video strip & Gallery media filter have zero horizontal overflow", ovVid <= 0 && ovGal <= 0, `vid=${ovVid}, gal=${ovGal}`);
  await mob.close();

  // ===== 3. PRIVACY VAULT LOCK IN GALLERY =====
  const H = (extra = {}) => ({ Authorization: "Bearer " + TOKEN, ...extra });
  await fetch(HELPER_URL + "/api/comfyui/vault/config", { method: "POST", headers: H({ "Content-Type": "application/json" }), body: JSON.stringify({ mode: "password", password: "gal-vault-pass", acknowledge: true, outputDir: outDir }) });
  for (const f of fs.readdirSync(outDir)) fs.unlinkSync(path.join(outDir, f));

  const vp = await browser.newPage();
  await vp.setViewport({ width: 1280, height: 800 });
  watchPage(vp);
  await installMockSupabase(vp, { helperUrl: HELPER_URL, token: TOKEN });
  await vp.goto(SITE_URL, { waitUntil: "networkidle2" });
  await switchMode(vp, "music");
  const uR = await fetch(HELPER_URL + "/api/comfyui/vault/unlock", { method: "POST", headers: H({ "Content-Type": "application/json" }), body: JSON.stringify({ password: "gal-vault-pass" }) });
  const { session: vSess } = await uR.json();
  await vp.evaluate(async (s) => { try { sessionStorage.setItem("lmw-vault-sess", s); } catch {} window.LMWComfy.state.vsess = s; await window.LMWComfy.probe(); }, vSess);
  await vp.type("#input", "vaulted song");
  await vp.click("#send");
  await vp.waitForSelector(".cf-card .cf-fig.is-audio audio.cf-audio[src^='blob:']", { timeout: 12000 });
  await vp.click('#comfy-strip button[data-a="gallery"]');
  await vp.waitForSelector("#gallery-list .gal-tile.is-audio", { timeout: 8000 });

  await fetch(HELPER_URL + "/api/comfyui/vault/lock", { method: "POST", headers: H({ "Content-Type": "application/json" }), body: JSON.stringify({ all: true }) });
  await vp.evaluate(() => { window.LMWComfy.state.infoAt = 0; return window.LMWComfy.probe(); });
  await vp.waitForSelector("#gallery-list .gal-lockbar.locked", { timeout: 8000 });
  const lockedGal = await vp.evaluate(() => ({
    lockbar: document.querySelector("#gallery-list .gal-lockbar.locked")?.textContent?.trim() || "",
    lockedTiles: document.querySelectorAll("#gallery-list .gal-tile.locked").length,
  }));
  check("Privacy Vault Gallery: locking hides audio tiles behind locked state", /Gallery locked/i.test(lockedGal.lockbar) && lockedGal.lockedTiles >= 1, JSON.stringify(lockedGal));
  await vp.close();

  check("Zero console errors", consoleErrors.length === 0, consoleErrors.join(" | "));
  check("Zero uncaught page errors", pageErrors.length === 0, pageErrors.join(" | "));
  check("Zero native dialogs", nativeDialogs === 0, `count=${nativeDialogs}`);
} finally {
  await browser.close();
  try { helperProc.kill("SIGTERM"); } catch {}
  mockComfy.close();
  siteServer.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (fails > 0) { console.error(`FAILED: ${fails}`); process.exit(1); }
console.log("ALL VIDEO/MUSIC LORAS + GALLERY + CHECKPOINTS E2E CHECKS PASSED");
