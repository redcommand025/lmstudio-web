// Self-contained headless Chromium e2e test with REAL CDP 600 kbps throttling:
//   - 3-mode connection selector (Off | Low | 600 kbps) + 600k topbar badge
//   - Progressive image loading (Stage 1 blur-up w=96 -> Stage 2 progressive JPEG w=360 -> Load full w=1024, zero blank flash)
//   - Browse LoRAs/Checkpoints: limit=10 & 0 thumbnails fetched until tapped
//   - Video & Music: strictly tap-to-load (0 fetches before tap)
//   - 390px mobile zero horizontal overflow, no-storage Chrome, Privacy Vault lock hiding images immediately
//   - 0 console errors, 0 page errors, 0 native dialogs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const puppeteer = require("/workspace/lmweb-inputfix-scratch/node_modules/puppeteer-core");
const CHROME = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find((p) => fs.existsSync(p));
if (!CHROME) throw new Error("No Chromium binary found");

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "..", "..");
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fails = 0;
const check = (label, cond, extra = "") => { if (!cond) fails++; console.log((cond ? "✓ " : "✗ ") + label + (extra ? " — " + extra : "")); };

function makeTestPng(w = 1024, h = 768) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); crcTable[n] = c >>> 0; }
  const crc32 = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const t = Buffer.from(type, "ascii"), len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([t, data]), crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1); raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const o = row + 1 + x * 3;
      raw[o] = Math.round((x / w) * 230 + 10);
      raw[o + 1] = Math.round((y / h) * 210 + 20);
      raw[o + 2] = Math.round(200 - (x / w) * 120);
    }
  }
  const idat = zlib.deflateSync(raw, { level: 3 });
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-600k-e2e-"));
const outDir = path.join(tmp, "comfy-out");
const cfgDir = path.join(tmp, "helper-cfg");
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(cfgDir, { recursive: true });

const PNG_1024 = makeTestPng(1024, 768);
fs.writeFileSync(path.join(outDir, "sample.png"), PNG_1024);
fs.writeFileSync(path.join(outDir, "clip.mp4"), Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex"));
fs.writeFileSync(path.join(outDir, "song.mp3"), Buffer.from("49443303000000000000fffb906400000000", "hex"));

// 1. Mock ComfyUI server
const comfyHits = [];
const comfyPort = await freePort();
const comfySrv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  comfyHits.push(u.pathname + u.search);
  if (u.pathname === "/system_stats") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ system: { comfyui_version: "0.3.20" }, devices: [{ name: "Mock GPU", type: "cuda", vram_total: 16e9, vram_free: 12e9 }] })); }
  if (u.pathname === "/queue") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ queue_running: [], queue_pending: [] })); }
  if (u.pathname === "/object_info") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [["sdxl_base.safetensors"]] } } },
      KSampler: { input: { required: { sampler_name: [["euler"]], scheduler: [["normal"]] } } },
      SaveAudioOpus: { input: { required: {} } },
      SaveAudioMP3: { input: { required: {} } },
      TextEncodeAceStepAudio: { input: { required: {} } },
      EmptyAceStepLatentAudio: { input: { required: {} } },
      VAEDecodeAudio: { input: { required: {} } },
    }));
  }
  if (u.pathname === "/view") {
    const fn = path.basename(u.searchParams.get("filename") || "");
    const fp = path.join(outDir, fn);
    if (!fs.existsSync(fp)) { res.writeHead(404); return res.end(); }
    const ct = fn.endsWith(".mp4") ? "video/mp4" : fn.endsWith(".mp3") ? "audio/mpeg" : "image/png";
    res.writeHead(200, { "Content-Type": ct });
    return res.end(fs.readFileSync(fp));
  }
  res.writeHead(404); res.end();
});
comfySrv.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"] || "";
  const acc = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + acc + "\r\n\r\n");
});
await new Promise((r) => comfySrv.listen(comfyPort, "127.0.0.1", r));

// 2. Static site server
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const sitePort = await freePort();
const siteSrv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const rel = u.pathname === "/" ? "index.html" : u.pathname.replace(/^\/+/, "");
  const fp = path.join(REPO, rel);
  if (!fp.startsWith(REPO) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": MIME[path.extname(fp)] || "application/octet-stream", "Cache-Control": "no-store" });
  fs.createReadStream(fp).pipe(res);
});
await new Promise((r) => siteSrv.listen(sitePort, "127.0.0.1", r));

// 3. Start real helper server
const TOKEN = "e2e-600k-tok";
const helperPort = await freePort();
const cfgPath = path.join(cfgDir, "config.json");
fs.writeFileSync(cfgPath, JSON.stringify({ token: TOKEN, workspaceRoots: [tmp], browser: { enabled: false }, comfyuiUrl: "http://127.0.0.1:" + comfyPort }));
const helperProc = spawn(process.execPath, [
  path.join(REPO, "agent-server", "server.js"),
  "--port", String(helperPort),
  "--config", cfgPath,
  "--comfyui-url", "http://127.0.0.1:" + comfyPort,
  "--origin", "http://127.0.0.1:" + sitePort,
], { env: { ...process.env, LMW_VAULT_SCRYPT_N: "1024", LMW_VAULT_NO_DPAPI: "1" }, stdio: ["ignore", "pipe", "pipe"] });
let helperOut = "";
helperProc.stdout.on("data", (d) => (helperOut += d.toString()));
helperProc.stderr.on("data", (d) => (helperOut += d.toString()));
for (let i = 0; i < 100 && !/rig helper v/.test(helperOut); i++) await sleep(100);
if (!/rig helper v/.test(helperOut)) throw new Error("Helper failed to start: " + helperOut);
const HELPER_URL = "http://127.0.0.1:" + helperPort;
const SITE_URL = "http://127.0.0.1:" + sitePort;

function installMockEnv(page, { noStorage = false, initialDataSaver = 'off' } = {}) {
  return page.evaluateOnNewDocument(({ helperUrl, token, noStorage, initialDataSaver }) => {
    if (noStorage) {
      const boom = () => { throw new DOMException("Storage disabled", "SecurityError"); };
      Object.defineProperty(window, "localStorage", { configurable: true, get: boom });
      Object.defineProperty(window, "sessionStorage", { configurable: true, get: boom });
    }
    const now = new Date().toISOString();
    const db = {
      user_settings: [{ user_id: 'u1', server_url: helperUrl, api_token: token, agent_url: helperUrl, agent_token: token, default_model: '', comfy_prefs: {}, agent_prefs: { dataSaver: initialDataSaver } }],
      conversations: [
        { id: 'c-img', user_id: 'u1', title: 'Images', mode: 'comfy', created_at: now, updated_at: now },
        { id: 'c-vid', user_id: 'u1', title: 'Videos', mode: 'video', created_at: now, updated_at: now },
        { id: 'c-mus', user_id: 'u1', title: 'Music', mode: 'music', created_at: now, updated_at: now },
      ],
      messages: [],
      comfy_generations: [
        { id: 'g-img1', user_id: 'u1', conversation_id: 'c-img', status: 'done', params: { mode: 'simple', positive: 'sunset valley', width: 1024, height: 768, seed: 123 }, images: [{ filename: 'sample.png', subfolder: '', type: 'output', w: 1024, h: 768, bytes: 250000 }], favorited: false, created_at: now, updated_at: now },
        { id: 'g-vid1', user_id: 'u1', conversation_id: 'c-vid', status: 'done', params: { mode: 'simple', media: 'video', positive: 'ocean wave', width: 832, height: 480, seed: 456 }, images: [{ filename: 'clip.mp4', subfolder: '', type: 'output', mime: 'video/mp4', bytes: 900000 }], favorited: false, created_at: now, updated_at: now },
        { id: 'g-mus1', user_id: 'u1', conversation_id: 'c-mus', status: 'done', params: { mode: 'simple', media: 'music', positive: 'chill lofi', seconds: 30, seed: 789 }, images: [{ filename: 'song.mp3', subfolder: '', type: 'output', mime: 'audio/mpeg', bytes: 420000 }], favorited: false, created_at: now, updated_at: now },
      ],
      comfy_workflows: [],
    };
    let seq = 1;
    const mkQuery = (table) => {
      const q = { _filters: [], _op: 'select', _payload: null, _single: false, _order: null };
      const api = {
        select() { return api; }, insert(row) { q._op = 'insert'; q._payload = Array.isArray(row) ? row : [row]; return api; },
        update(patch) { q._op = 'update'; q._payload = patch; return api; }, upsert(row) { q._op = 'upsert'; q._payload = Array.isArray(row) ? row : [row]; return api; },
        delete() { q._op = 'delete'; return api; }, eq(col, val) { q._filters.push((r) => r[col] === val); return api; },
        in(col, vals) { q._filters.push((r) => vals.includes(r[col])); return api; }, filter() { return api; },
        order(col, opts) { q._order = { col, asc: opts?.ascending !== false }; return api; },
        range() { return api; }, limit() { return api; }, single() { q._single = true; return api; }, maybeSingle() { q._single = true; return api; },
        then(resolve) {
          const arr = db[table] || (db[table] = []);
          let out;
          if (q._op === 'insert') { const added = q._payload.map((r) => ({ id: r.id || (table + '-' + (seq++)), user_id: 'u1', created_at: now, updated_at: now, ...r })); arr.push(...added); out = q._single ? added[0] : added; }
          else if (q._op === 'upsert') { for (const r of q._payload) { const i = arr.findIndex((x) => (r.user_id && x.user_id === r.user_id) || (r.id && x.id === r.id)); if (i >= 0) Object.assign(arr[i], r); else arr.push({ user_id: 'u1', ...r }); } out = q._single ? arr[0] : arr; }
          else if (q._op === 'update') { const hits = arr.filter((r) => q._filters.every((f) => f(r))); hits.forEach((r) => Object.assign(r, q._payload)); out = q._single ? hits[0] : hits; }
          else if (q._op === 'delete') { db[table] = arr.filter((r) => !q._filters.every((f) => f(r))); out = []; }
          else { let rows = arr.filter((r) => q._filters.every((f) => f(r))); if (q._order) rows = rows.slice().sort((a, b) => (a[q._order.col] > b[q._order.col] ? 1 : -1) * (q._order.asc ? 1 : -1)); out = q._single ? (rows[0] || null) : rows; }
          resolve({ data: out, error: null });
        },
      };
      return api;
    };
    const fakeClient = {
      auth: {
        async getSession() { return { data: { session: { user: { id: 'u1', email: 'test@example.com' }, access_token: 'fake-jwt' } }, error: null }; },
        onAuthStateChange(cb) { setTimeout(() => cb('SIGNED_IN', { user: { id: 'u1', email: 'test@example.com' } }), 10); return { data: { subscription: { unsubscribe() {} } } }; },
        async signOut() { return { error: null }; },
      },
      from: mkQuery,
    };
    Object.defineProperty(window, 'supabase', { configurable: true, get() { return { createClient: () => fakeClient }; }, set() {} });
  }, { helperUrl: HELPER_URL, token: TOKEN, noStorage, initialDataSaver });
}

const browser = await puppeteer.launch({ executablePath: CHROME, headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-gpu"] });
const consoleErrors = [], pageErrors = [];
let nativeDialogs = 0;
function watchPage(page) {
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|Failed to load resource/.test(m.text())) consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("dialog", async (d) => { nativeDialogs++; await d.dismiss(); });
}

try {
  // ===== 1. DESKTOP under REAL CDP 600 kbps throttling =====
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  watchPage(page);
  await installMockEnv(page, { initialDataSaver: 'off' });

  // Intercept browse requests so we can verify limit=10 & 0 thumbnail fetches without hitting public Civitai
  const reqLog = [];
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    const u = req.url();
    reqLog.push(u);
    if (u.includes("/api/loras/browse")) {
      if (req.method() === "OPTIONS") return req.respond({ status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type, X-LMW-Vault", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" }, body: "" });
      return req.respond({
        status: 200,
        contentType: "application/json",
        headers: { "Access-Control-Allow-Origin": "*" },
        body: JSON.stringify({
          ok: true,
          items: [
            { id: "m1", src: "civitai", name: "Test LoRA 1", author: "alice", downloads: 100, images: ["https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/00000000-0000-0000-0000-000000000001/width=450/thumb1.jpeg"], versions: [] },
            { id: "m2", src: "civitai", name: "Test LoRA 2", author: "bob", downloads: 80, images: ["https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/00000000-0000-0000-0000-000000000002/width=450/thumb2.jpeg"], versions: [] },
          ],
          next: "",
        }),
      });
    }
    req.continue();
  });

  await page.goto(SITE_URL, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#mode-btn", { timeout: 15000 });
  await sleep(400);

  // Enable REAL CDP 600 kbps network throttling (~75 KB/s down/up, 120ms latency)
  const cdp = await page.createCDPSession();
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    downloadThroughput: 75 * 1024,
    uploadThroughput: 75 * 1024,
    latency: 120,
  });

  // Switch to 600 kbps mode in Settings
  await page.click("#open-settings");
  await page.waitForSelector("#set-net", { timeout: 5000 });
  await page.evaluate(() => { const d = document.querySelector("#set-net"); if (d) d.open = true; });
  await page.click("#net-seg [data-net=ultra]");
  await sleep(300);
  await page.keyboard.press("Escape");
  await sleep(200);

  const netState = await page.evaluate(() => ({
    mode: window.LMWNet?.mode?.(),
    slow: window.LMWNet?.isLowData?.(),
    ultra: window.LMWNet?.isUltraLowData?.(),
    badgeVisible: !document.querySelector("#net-badge")?.classList.contains("hidden"),
    badgeText: document.querySelector("#net-badge")?.textContent?.trim(),
  }));
  check("600 kbps mode active via segmented selector", netState.mode === "ultra" && netState.slow && netState.ultra, JSON.stringify(netState));
  check("Topbar 600k badge visible", netState.badgeVisible && netState.badgeText === "600k");

  // Open Images conversation in ComfyUI mode
  await page.click("#mode-btn");
  await page.waitForSelector("#mode-opt-comfy", { timeout: 5000 });
  await page.click("#mode-opt-comfy");
  await page.waitForFunction(() => document.body.classList.contains("mode-comfy") && !!document.querySelector("#comfy-strip .cf-chip"), { timeout: 15000 });
  await page.evaluate(() => { const c = [...document.querySelectorAll("#conv-list .conv")].find((x) => x.textContent.includes("Images")); c?.click(); });
  await page.waitForSelector(".cf-card .ld-btn", { timeout: 10000 });
  await sleep(300);

  const preImgReqs = reqLog.filter((u) => u.includes("/api/comfyui/preview") || u.includes("/comfyui/view"));
  check("0 image fetches before tapping Load in 600 kbps mode", preImgReqs.length === 0, "count=" + preImgReqs.length);

  // Tap Load -> verify Stage 1 (w=96) -> Stage 2 (w=360, progressive JPEG) & blur-up class removal
  await page.click(".cf-card .ld-btn");
  await page.waitForFunction(() => { const i = document.querySelector(".cf-card .cf-fig img"); return i && i.complete && i.naturalWidth >= 300 && !i.classList.contains("cf-img-prog"); }, { timeout: 15000 });

  const stageReqs = reqLog.filter((u) => u.includes('/api/comfyui/preview'));
  const hasStage1 = stageReqs.some((u) => u.includes("w=96") && u.includes("q=35") && u.includes("fmt=pjpg"));
  const hasStage2 = stageReqs.some((u) => u.includes("w=360") && u.includes("q=55") && u.includes("fmt=pjpg"));
  const imgAfterS2 = await page.evaluate(() => {
    const i = document.querySelector(".cf-card .cf-fig img");
    return { nw: i?.naturalWidth, nh: i?.naturalHeight, prog: i?.classList.contains("cf-img-prog"), ready: i?.classList.contains("cf-img-ready"), hasLoadFull: !!document.querySelector(".cf-card [data-a=loadfull]") };
  });
  check("Progressive Stage 1 (w=96&q=35&fmt=pjpg) requested", hasStage1, JSON.stringify(stageReqs));
  check("Progressive Stage 2 (w=360&q=55&fmt=pjpg) requested", hasStage2);
  check("Stage 2 rendered cleanly (360px, blur removed, Load full visible)", imgAfterS2.nw === 360 && !imgAfterS2.prog && imgAfterS2.ready && imgAfterS2.hasLoadFull, JSON.stringify(imgAfterS2));

  // Click Load full -> verify zero blank flash & upgrade to 1024px progressive JPEG
  const blankCheck = await page.evaluate(() => {
    const i = document.querySelector(".cf-card .cf-fig img");
    window.__sawBlank = false;
    const obs = new MutationObserver(() => { if (!i.getAttribute('src')) window.__sawBlank = true; });
    obs.observe(i, { attributes: true, attributeFilter: ["src"] });
    return !!i.getAttribute('src');
  });
  await page.click(".cf-card [data-a=loadfull]");
  await page.waitForFunction(() => { const i = document.querySelector(".cf-card .cf-fig img"); return i && i.naturalWidth === 1024; }, { timeout: 15000 });
  const fullState = await page.evaluate(() => ({ nw: document.querySelector('.cf-card .cf-fig img')?.naturalWidth, sawBlank: !!window.__sawBlank }));
  const hasFullReq = reqLog.some((u) => u.includes("/api/comfyui/preview") && u.includes("full=1") && u.includes("fmt=pjpg"));
  check("Load full upgraded to 1024px progressive JPEG with zero blank flash", blankCheck && fullState.nw === 1024 && !fullState.sawBlank && hasFullReq, JSON.stringify(fullState));

  // Browse LoRAs in 600 kbps mode -> verify limit=10 and 0 thumbnail fetches
  const reqCountBeforeBrowse = reqLog.length;
  await page.evaluate(() => { const chips = [...document.querySelectorAll("#comfy-strip .cf-chip")]; const b = chips.find((x) => /LoRA/i.test(x.textContent)); b?.click(); });
  await page.waitForSelector(".lp-head", { timeout: 10000 });
  await page.click(".lp-tabs [data-l=tab][data-t=browse]");
  await page.waitForFunction(() => document.body.textContent.includes("Test LoRA 1"), { timeout: 10000 });
  await sleep(300);
  const browseReqs = reqLog.slice(reqCountBeforeBrowse);
  const browseHit = browseReqs.find((u) => u.includes("/api/loras/browse"));
  const thumbHits = browseReqs.filter((u) => u.includes("image.civitai.com") || u.includes("/api/loras/hfimg"));
  check("Browse LoRAs requests limit=10 in 600 kbps mode", !!browseHit && browseHit.includes("limit=10"), browseHit || "none");
  check("Browse LoRAs fetches 0 thumbnails before tapping Load", thumbHits.length === 0, "thumbHits=" + thumbHits.length);
  await page.click(".lp-back[data-l=close]");
  await sleep(200);

  // Video & Music strictly tap-to-load (0 fetches before tap)
  const mediaBefore = reqLog.length;
  await page.click("#mode-btn");
  await page.waitForSelector("#mode-opt-video", { timeout: 5000 });
  await page.click("#mode-opt-video");
  await page.waitForFunction(() => document.body.classList.contains("mode-video"), { timeout: 10000 });
  await page.evaluate(() => { const c = [...document.querySelectorAll("#conv-list .conv")].find((x) => x.textContent.includes("Videos")); c?.click(); });
  await page.waitForSelector(".cf-card .ld-btn", { timeout: 10000 });
  await sleep(300);
  await page.click("#mode-btn");
  await page.waitForSelector("#mode-opt-music", { timeout: 5000 });
  await page.click("#mode-opt-music");
  await page.waitForFunction(() => document.body.classList.contains("mode-music"), { timeout: 10000 });
  await page.evaluate(() => { const c = [...document.querySelectorAll("#conv-list .conv")].find((x) => x.textContent.includes("Music")); c?.click(); });
  await page.waitForSelector(".cf-card .ld-btn", { timeout: 10000 });
  await sleep(300);
  const mediaFetches = reqLog.slice(mediaBefore).filter((u) => u.includes("clip.mp4") || u.includes("song.mp3"));
  check("Video & Music stay strictly tap-to-load (0 fetches before tap)", mediaFetches.length === 0, "fetches=" + mediaFetches.length);

  // ===== 2. 390px MOBILE + NO-STORAGE CHROME =====
  const mob = await browser.newPage();
  await mob.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  watchPage(mob);
  await installMockEnv(mob, { noStorage: true, initialDataSaver: 'ultra' });
  await mob.goto(SITE_URL, { waitUntil: "domcontentloaded" });
  await mob.waitForSelector("#mode-btn", { timeout: 15000 });
  await sleep(400);
  const mobCheck = await mob.evaluate(() => ({
    overflow: document.documentElement.scrollWidth > window.innerWidth,
    sw: document.documentElement.scrollWidth, iw: window.innerWidth,
    badgeVisible: !document.querySelector("#net-badge")?.classList.contains("hidden"),
    mode: window.LMWNet?.mode?.(),
  }));
  check("390px mobile + no-storage Chrome: zero horizontal overflow & 600k badge visible", !mobCheck.overflow && mobCheck.badgeVisible && mobCheck.mode === "ultra", JSON.stringify(mobCheck));
  await mob.close();

  // ===== 3. PRIVACY VAULT LOCK HIDES IMAGES IMMEDIATELY =====
  const det = await (await fetch(HELPER_URL + "/api/comfyui/vault/detect", { method: "POST", headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" }, body: "{}" })).json();
  await fetch(HELPER_URL + "/api/comfyui/vault/config", { method: "POST", headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ mode: "password", password: "vault-e2e-pass", acknowledge: true, idleMinutes: 15, outputDir: det.outputDir, tempDir: det.tempDir, inputDir: det.inputDir }) });
  await fetch(HELPER_URL + "/api/comfyui/vault/lock", { method: "POST", headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ all: true }) });
  await page.click("#mode-btn");
  await page.waitForSelector("#mode-opt-comfy", { timeout: 5000 });
  await page.click("#mode-opt-comfy");
  await page.waitForFunction(() => document.body.classList.contains("mode-comfy"), { timeout: 10000 });
  await page.evaluate(() => { const c = [...document.querySelectorAll("#conv-list .conv")].find((x) => x.textContent.includes("Images")); c?.click(); });
  await page.waitForFunction(() => !!document.querySelector(".cf-card .cf-lock, .cf-card [data-a=unlock]") && !document.querySelector(".cf-card .cf-fig img[src]"), { timeout: 10000 });
  const vaultHidden = await page.evaluate(() => ({
    hasLock: !!document.querySelector(".cf-card .cf-lock, .cf-card [data-a=unlock]"),
    leakedImgs: document.querySelectorAll(".cf-card .cf-fig img[src]").length,
  }));
  check("Privacy Vault lock hides images immediately (0 leaked img src)", vaultHidden.hasLock && vaultHidden.leakedImgs === 0, JSON.stringify(vaultHidden));

  check("0 console errors", consoleErrors.length === 0, consoleErrors.join("; "));
  check("0 page errors", pageErrors.length === 0, pageErrors.join("; "));
  check("0 native dialogs", nativeDialogs === 0, "count=" + nativeDialogs);
} finally {
  await browser.close();
  helperProc.kill();
  comfySrv.close();
  siteSrv.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (fails) { console.error("FAILED (" + fails + ")"); process.exit(1); }
console.log("ALL mode-600kbps e2e tests PASSED");
process.exit(0);
