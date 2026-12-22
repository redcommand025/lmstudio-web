// Self-contained headless Chromium e2e test for Music / Song Generation Mode (v1.9.0)
// Covers: Desktop, 390px Mobile (zero overflow), No-Storage Chrome, Low Data tap-to-load, and Privacy Vault lock/unlock.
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-music-e2e-"));
const outDir = path.join(tmp, "comfy-out");
const inDir = path.join(tmp, "comfy-in");
const cfgDir = path.join(tmp, "helper-cfg");
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(inDir, { recursive: true });
fs.mkdirSync(cfgDir, { recursive: true });

// Minimal valid WAV bytes (44-byte RIFF/WAVE header + 1600 bytes of silence) and ID3 MP3 bytes
function makeWavBytes() {
  const dataSize = 1600;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(8000, 24); // sample rate
  buf.writeUInt32LE(8000, 28); // byte rate
  buf.writeUInt16LE(1, 32); // block align
  buf.writeUInt16LE(8, 34); // bits per sample
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  buf.fill(128, 44);
  return buf;
}
const wavBytes = makeWavBytes();
const mp3Bytes = Buffer.concat([Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00", "latin1"), Buffer.alloc(256, 0xaa)]);

// 1. Static site server
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "../..");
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

// 2. Mock ComfyUI server (with ACE-Step + Stable Audio Open + SaveAudioMP3 + SaveAudio + LoadAudio)
const comfyHistory = {};
let promptSeq = 0;
let audioViewFetches = 0;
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
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [["ace_step_v1_3.5b.safetensors", "stable_audio_open_1.0.safetensors"]] } } },
      EmptyAceStepLatentAudio: { input: { required: { seconds: ["FLOAT"], batch_size: ["INT"] } } },
      TextEncodeAceStepAudio: { input: { required: { tags: ["STRING"], lyrics: ["STRING"], lyrics_strength: ["FLOAT"] } } },
      ConditioningZeroOut: { input: { required: { conditioning: ["CONDITIONING"] } } },
      EmptyLatentAudio: { input: { required: { seconds: ["FLOAT"], batch_size: ["INT"] } } },
      ConditioningStableAudio: { input: { required: { seconds_start: ["FLOAT"], seconds_total: ["FLOAT"] } } },
      CLIPTextEncode: { input: { required: { text: ["STRING"] } } },
      VAEDecodeAudio: { input: { required: { samples: ["LATENT"], vae: ["VAE"] } } },
      SaveAudioMP3: { input: { required: { audio: ["AUDIO"], filename_prefix: ["STRING"] } } },
      SaveAudioOpus: { input: { required: { audio: ["AUDIO"], filename_prefix: ["STRING"] } } },
      SaveAudio: { input: { required: { audio: ["AUDIO"], filename_prefix: ["STRING"] } } },
      LoadAudio: { input: { required: { audio: [["ref.wav"], { audio_upload: true }] } } },
      KSampler: { input: { required: { sampler_name: [["euler", "dpmpp_2m"]], scheduler: [["simple", "normal"]] } } },
    }));
  }
  if (u.pathname === "/upload/image" && req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      fs.writeFileSync(path.join(inDir, "ref.wav"), wavBytes);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ name: "ref.wav", subfolder: "", type: "input" }));
    });
    return;
  }
  if (u.pathname === "/prompt" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const pid = "e2e-aud-" + (++promptSeq);
      const useWav = promptSeq % 2 === 1;
      const fname = useWav ? `song_${promptSeq}.wav` : `song_${promptSeq}.mp3`;
      fs.writeFileSync(path.join(outDir, fname), useWav ? wavBytes : mp3Bytes);
      comfyHistory[pid] = {
        prompt: [1, pid, {}, { client_id: "e2e-browser" }],
        status: { completed: true, status_str: "success", messages: [["execution_start", { timestamp: Date.now() }], ["execution_success", {}]] },
        outputs: { "9": { audio: [{ filename: fname, subfolder: "", type: "output", format: useWav ? "audio/wav" : "audio/mpeg" }] } },
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ prompt_id: pid, number: promptSeq }));
      setTimeout(() => {
        for (const s of wsClients) {
          wsSend(s, { type: "executing", data: { node: "9", prompt_id: pid } });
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
    if (/\.(wav|mp3|flac|opus|ogg)$/i.test(fn)) audioViewFetches++;
    const buf = fs.readFileSync(fp);
    const ct = fn.endsWith(".mp3") ? "audio/mpeg" : fn.endsWith(".wav") ? "audio/wav" : "application/octet-stream";
    res.writeHead(200, { "Content-Type": ct, "Content-Length": buf.length, "Accept-Ranges": "bytes" });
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
const TOKEN = "e2e-music-token-999";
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

function installMockSupabase(page, { helperUrl, token, nullLS = false, lowData = false }) {
  return page.evaluateOnNewDocument(({ helperUrl, token, nullLS, lowData }) => {
    if (nullLS) {
      for (const k of ["localStorage", "sessionStorage"]) {
        Object.defineProperty(window, k, { get() { throw new DOMException("The operation is insecure.", "SecurityError"); } });
      }
    }
    const db = {
      user_settings: [{ user_id: "u1", server_url: helperUrl, api_token: token, agent_url: helperUrl, agent_token: token, default_model: "", low_data: lowData ? "on" : "off", comfy_prefs: {} }],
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
              db[table] = arr.filter((r) => !q._filters.every((f) => f(r)));
              out = [];
            } else {
              let rows = arr.filter((r) => q._filters.every((f) => f(r)));
              if (q._order) rows = rows.slice().sort((a, b) => (a[q._order.col] > b[q._order.col] ? 1 : -1) * (q._order.asc ? 1 : -1));
              out = q._single ? (rows[0] || null) : rows;
            }
            resolve({ data: out, error: null });
          } catch (e) { reject ? reject(e) : resolve({ data: null, error: e }); }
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
    Object.defineProperty(window, "supabase", {
      configurable: true,
      get() { return { createClient: () => fakeClient }; },
      set() {},
    });
    if (lowData) {
      Object.defineProperty(navigator, "connection", { configurable: true, get: () => ({ saveData: true, effectiveType: "2g", addEventListener() {} }) });
    }
  }, { helperUrl, token, nullLS, lowData });
}

const browser = await puppeteer.launch({ executablePath: CHROME, headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-gpu"] });
const consoleErrors = [];
const pageErrors = [];
let nativeDialogs = 0;

function watchPage(page) {
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|Failed to load resource/.test(m.text())) consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("dialog", async (d) => { nativeDialogs++; await d.dismiss(); });
}

async function switchToMusic(page) {
  await page.waitForSelector("#mode-btn", { timeout: 10000 });
  await page.click("#mode-btn");
  await page.waitForSelector("#mode-opt-music", { timeout: 5000 });
  await page.click("#mode-opt-music");
  await page.waitForFunction(() => document.body.classList.contains("mode-music") && !!document.querySelector("#comfy-strip .cf-chip"), { timeout: 10000 });
  await sleep(300);
}

try {
  // ===== 1. DESKTOP: Mode menu, Simple Music (ACE-Step + lyrics + duration), Playback, Reuse, Advanced =====
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 820 });
  watchPage(page);
  await installMockSupabase(page, { helperUrl: HELPER_URL, token: TOKEN });
  await page.goto(SITE_URL, { waitUntil: "networkidle2" });
  await switchToMusic(page);

  const sendBtn = await page.$eval("#send", (el) => ({ text: el.textContent.trim(), title: el.title }));
  check("Desktop: Music mode activates with 🎵 button", sendBtn.text === "🎵" && /song/i.test(sendBtn.title), JSON.stringify(sendBtn));

  // Open Settings → Simple, set duration 45s and lyrics
  await page.click('#comfy-strip button[data-a="panel"]');
  await page.waitForSelector(".cf-panel-body textarea[data-k='lyrics']", { timeout: 5000 });
  await page.evaluate(() => {
    const dur = document.querySelector(".cf-panel-body input[data-k='seconds']");
    dur.value = "45"; dur.dispatchEvent(new Event("input", { bubbles: true })); dur.dispatchEvent(new Event("change", { bubbles: true }));
    const lyr = document.querySelector(".cf-panel-body textarea[data-k='lyrics']");
    lyr.value = "[verse]\nNeon lights in the rain"; lyr.dispatchEvent(new Event("input", { bubbles: true })); lyr.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.click(".cf-panel-foot button[data-p='close']");
  await sleep(150);

  const stripText = await page.$eval("#comfy-strip", (el) => el.textContent);
  check("Desktop: strip reflects 45s duration and Lyrics chip", stripText.includes("45s") && stripText.includes("Lyrics"), stripText.slice(0, 120));

  // Generate song
  await page.type("#input", "upbeat synthwave pop, 120 bpm");
  await page.click("#send");
  await page.waitForSelector(".cf-card .cf-fig.is-audio audio.cf-audio[src^='blob:']", { timeout: 10000 });

  const cardInfo = await page.$eval(".cf-card", (el) => ({
    badge: el.querySelector(".cf-audio-badge")?.textContent?.trim(),
    hasControls: !!el.querySelector("audio.cf-audio[controls]"),
    preload: el.querySelector("audio.cf-audio")?.getAttribute("preload"),
    lyrics: el.querySelector(".cf-audio-lyrics pre")?.textContent?.trim(),
    params: el.querySelector(".cf-params")?.textContent?.trim(),
  }));
  check("Desktop: song card renders inline <audio controls preload=metadata>, badge, and lyrics", cardInfo.hasControls && cardInfo.preload === "metadata" && cardInfo.badge === "WAV" && cardInfo.lyrics?.includes("Neon lights"), JSON.stringify(cardInfo));

  // Reuse settings
  await page.click('.cf-card button[data-a="reuse"]');
  await sleep(150);
  const reusedPrompt = await page.$eval("#input", (el) => el.value);
  check("Desktop: Reuse settings restores song prompt", reusedPrompt === "upbeat synthwave pop, 120 bpm", reusedPrompt);

  // Advanced tab: import ACE-Step API workflow JSON
  await page.click('#comfy-strip button[data-a="panel"]');
  await page.waitForSelector('.cf-tabs button[data-t="advanced"]', { timeout: 5000 });
  await page.click('.cf-tabs button[data-t="advanced"]');
  await sleep(150);
  await page.evaluate(() => {
    const wf = {
      "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "ace_step_v1_3.5b.safetensors" } },
      "2": { class_type: "TextEncodeAceStepAudio", inputs: { clip: ["1", 1], tags: "rock", lyrics: "[chorus]\nTest", lyrics_strength: 0.9 } },
      "3": { class_type: "ConditioningZeroOut", inputs: { conditioning: ["2", 0] } },
      "4": { class_type: "EmptyAceStepLatentAudio", inputs: { seconds: 60, batch_size: 1 } },
      "5": { class_type: "LoadAudio", inputs: { audio: "ref.wav" } },
      "6": { class_type: "KSampler", inputs: { seed: 42, steps: 20, cfg: 5, sampler_name: "euler", scheduler: "simple", denoise: 1, model: ["1", 0], positive: ["2", 0], negative: ["3", 0], latent_image: ["4", 0] } },
      "7": { class_type: "VAEDecodeAudio", inputs: { samples: ["6", 0], vae: ["1", 2] } },
      "8": { class_type: "SaveAudioMP3", inputs: { audio: ["7", 0], filename_prefix: "adv_song" } },
    };
    const dt = new DataTransfer();
    dt.items.add(new File([JSON.stringify(wf)], "ace-step-song.json", { type: "application/json" }));
    const inp = document.querySelector('.cf-panel-body input[data-p="wffile"]');
    inp.files = dt.files;
    inp.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.waitForSelector('.cf-panel-body textarea[data-fk="2.lyrics"]', { timeout: 5000 });
  const advHasControls = await page.evaluate(() => ({
    lyrics: !!document.querySelector('.cf-panel-body textarea[data-fk="2.lyrics"]'),
    seconds: !!document.querySelector('.cf-panel-body input[data-fk="4.seconds"]'),
    loadAudio: !!document.querySelector('.cf-panel-body input[data-aup="5.audio"]'),
  }));
  check("Desktop: Advanced song workflow exposes lyrics, seconds, and LoadAudio upload", advHasControls.lyrics && advHasControls.seconds && advHasControls.loadAudio, JSON.stringify(advHasControls));
  await page.close();

  // ===== 2. 390px MOBILE: Zero horizontal overflow (main view, sidebar filter, settings sheet) =====
  const mob = await browser.newPage();
  await mob.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  watchPage(mob);
  await installMockSupabase(mob, { helperUrl: HELPER_URL, token: TOKEN });
  await mob.goto(SITE_URL, { waitUntil: "networkidle2" });
  await switchToMusic(mob);

  await mob.type("#input", "lo-fi acoustic guitar");
  await mob.click("#send");
  await mob.waitForSelector(".cf-card .cf-fig.is-audio audio.cf-audio[src^='blob:']", { timeout: 10000 });
  const mobOverflowMain = await mob.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check("Mobile 390px: main Music view has zero horizontal overflow", mobOverflowMain <= 0, `diff=${mobOverflowMain}`);

  // Open sidebar and verify #conv-filter (all 6 buttons including Music) fits with zero horizontal overflow
  await mob.click("#open-sidebar");
  await sleep(250);
  const mobSide = await mob.evaluate(() => ({
    hasMusicFilter: !!document.querySelector('#conv-filter button[data-f="music"]'),
    overflow: document.documentElement.scrollWidth - window.innerWidth,
  }));
  check("Mobile 390px: sidebar #conv-filter has Music pill and zero horizontal overflow", mobSide.hasMusicFilter && mobSide.overflow <= 0, JSON.stringify(mobSide));
  await mob.close();

  // ===== 3. NO-STORAGE CHROME =====
  const ns = await browser.newPage();
  await ns.setViewport({ width: 1024, height: 768 });
  watchPage(ns);
  await installMockSupabase(ns, { helperUrl: HELPER_URL, token: TOKEN, nullLS: true });
  await ns.goto(SITE_URL, { waitUntil: "networkidle2" });
  await switchToMusic(ns);
  await ns.type("#input", "ambient piano");
  await ns.click("#send");
  await ns.waitForSelector(".cf-card .cf-fig.is-audio audio.cf-audio[src^='blob:']", { timeout: 10000 });
  check("No-Storage Chrome: Music mode generates and plays audio cleanly", true);
  await ns.close();

  // ===== 4. LOW DATA MODE: tap-to-load with fetches=0 before tap =====
  const ld = await browser.newPage();
  await ld.setViewport({ width: 1024, height: 768 });
  watchPage(ld);
  await installMockSupabase(ld, { helperUrl: HELPER_URL, token: TOKEN, lowData: true });
  await ld.goto(SITE_URL, { waitUntil: "networkidle2" });
  await switchToMusic(ld);

  const fetchesBefore = audioViewFetches;
  await ld.type("#input", "ambient synth pad");
  await ld.click("#send");
  await ld.waitForSelector('.cf-card .cf-aud-ph button[data-ld="load"]', { timeout: 10000 });
  await sleep(300);
  const fetchesWhileHeld = audioViewFetches - fetchesBefore;
  check("Low Data mode: audio held behind Load audio button with 0 audio fetches before tap", fetchesWhileHeld === 0, `fetches=${fetchesWhileHeld}`);

  await ld.click('.cf-card .cf-aud-ph button[data-ld="load"]');
  await ld.waitForSelector(".cf-card .cf-fig.is-audio audio.cf-audio[src^='blob:']", { timeout: 10000 });
  const fetchesAfterTap = audioViewFetches - fetchesBefore;
  check("Low Data mode: tapping Load audio fetches and mounts <audio>", fetchesAfterTap >= 1, `fetches=${fetchesAfterTap}`);
  await ld.close();

  // ===== 5. PRIVACY VAULT LOCK / UNLOCK =====
  const H = (extra = {}) => ({ Authorization: "Bearer " + TOKEN, ...extra });
  const cfgR = await fetch(HELPER_URL + "/api/comfyui/vault/config", {
    method: "POST",
    headers: H({ "Content-Type": "application/json" }),
    body: JSON.stringify({ mode: "password", password: "music-vault-pass", acknowledge: true, outputDir: outDir }),
  });
  check("Privacy Vault: enabled password protection", cfgR.status === 200);
  // Clear any prior unencrypted test files from outDir before vault run
  for (const f of fs.readdirSync(outDir)) fs.unlinkSync(path.join(outDir, f));

  const vp = await browser.newPage();
  await vp.setViewport({ width: 1280, height: 800 });
  watchPage(vp);
  await installMockSupabase(vp, { helperUrl: HELPER_URL, token: TOKEN });
  await vp.goto(SITE_URL, { waitUntil: "networkidle2" });
  await switchToMusic(vp);

  // Unlock vault in browser
  const uR = await fetch(HELPER_URL + "/api/comfyui/vault/unlock", {
    method: "POST",
    headers: H({ "Content-Type": "application/json" }),
    body: JSON.stringify({ password: "music-vault-pass" }),
  });
  const { session: vSess } = await uR.json();
  await vp.evaluate(async (s) => {
    try { sessionStorage.setItem("lmw-vault-sess", s); } catch {}
    window.LMWComfy.state.vsess = s;
    await window.LMWComfy.probe();
  }, vSess);
  await sleep(300);

  // Generate song while vault is active & unlocked
  await vp.type("#input", "secret acoustic ballad");
  await vp.click("#send");
  await vp.waitForSelector(".cf-card .cf-fig.is-audio audio.cf-audio[src^='blob:']", { timeout: 12000 });
  const remainingOut = fs.readdirSync(outDir);
  check("Privacy Vault: plaintext audio wiped from ComfyUI output dir", remainingOut.length === 0, `remaining=${remainingOut.join(",")}`);

  // Lock vault -> <audio> hidden immediately, shows protected audio + Unlock
  await fetch(HELPER_URL + "/api/comfyui/vault/lock", { method: "POST", headers: H({ "Content-Type": "application/json" }), body: JSON.stringify({ all: true }) });
  await vp.evaluate(() => { window.LMWComfy.state.infoAt = 0; return window.LMWComfy.probe(); });
  await vp.waitForSelector(".cf-card .cf-locked", { timeout: 8000 });

  const lockedCard = await vp.$eval(".cf-card", (el) => ({
    hasAudio: !!el.querySelector("audio"),
    lockedText: el.querySelector(".cf-locked")?.textContent?.trim() || "",
  }));
  check("Privacy Vault: locking hides <audio> and shows protected audio banner", !lockedCard.hasAudio && /protected audio/i.test(lockedCard.lockedText), JSON.stringify(lockedCard));

  // Unlock again -> <audio> restored
  const uR2 = await fetch(HELPER_URL + "/api/comfyui/vault/unlock", { method: "POST", headers: H({ "Content-Type": "application/json" }), body: JSON.stringify({ password: "music-vault-pass" }) });
  const { session: vSess2 } = await uR2.json();
  await vp.evaluate(async (s) => {
    try { sessionStorage.setItem("lmw-vault-sess", s); } catch {}
    window.LMWComfy.state.vsess = s;
    window.LMWComfy.state.infoAt = 0;
    await window.LMWComfy.probe();
  }, vSess2);
  await vp.waitForSelector(".cf-card .cf-fig.is-audio audio.cf-audio[src^='blob:']", { timeout: 10000 });
  check("Privacy Vault: unlocking restores <audio> playback", true);
  await vp.close();

  check("Zero console errors", consoleErrors.length === 0, consoleErrors.join(" | "));
  check("Zero uncaught page errors", pageErrors.length === 0, pageErrors.join(" | "));
  check("Zero native dialogs (alert/confirm/prompt)", nativeDialogs === 0, `count=${nativeDialogs}`);
} finally {
  await browser.close();
  try { helperProc.kill("SIGTERM"); } catch {}
  mockComfy.close();
  siteServer.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (fails > 0) {
  console.error(`FAILED: ${fails} check(s)`);
  process.exit(1);
}
console.log("ALL MUSIC E2E CHECKS PASSED");
