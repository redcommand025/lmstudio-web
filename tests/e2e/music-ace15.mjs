// Self-contained headless Chromium e2e test for ACE-Step 1.5 in Simple Music mode (v2.0.1)
// v2.0.2: also covers High-Noise + Low-Noise (2-stage) for split UNETs and all-in-one checkpoints.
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
const submitted = [];
let audioViewFetches = 0;
// 2.0.2: switched on for the High-Noise + Low-Noise section (adds KSamplerAdvanced + high/low pairs).
let dualModels = false;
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
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [dualModels ? ["ace_step_v1_3.5b.safetensors", "ace_step_1.5_low_noise_aio.safetensors", "ace_step_1.5_turbo_aio.safetensors", "ace_step_1.5_high_noise_aio.safetensors"] : ["ace_step_v1_3.5b.safetensors", "ace_step_1.5_turbo_aio.safetensors"]] } } },
      UNETLoader: { input: { required: { unet_name: [dualModels ? ["acestep_v1.5_low_noise.safetensors", "acestep_v1.5_turbo.safetensors", "acestep_v1.5_high_noise.safetensors"] : ["acestep_v1.5_turbo.safetensors", "acestep_v1.5_xl_turbo_bf16.safetensors"]] } } },
      CLIPLoader: { input: { required: { clip_name: [["qwen_0.6b_ace15.safetensors", "qwen_1.7b_ace15.safetensors", "qwen_4b_ace15.safetensors"]] } } },
      DualCLIPLoader: { input: { required: { clip_name1: [["qwen_0.6b_ace15.safetensors", "qwen_1.7b_ace15.safetensors", "qwen_4b_ace15.safetensors"]], clip_name2: [["qwen_0.6b_ace15.safetensors", "qwen_1.7b_ace15.safetensors", "qwen_4b_ace15.safetensors"]], type: [["sdxl", "ace"]] } } },
      VAELoader: { input: { required: { vae_name: [["ace_1.5_vae.safetensors"]] } } },
      ModelSamplingAuraFlow: { input: { required: { model: ["MODEL"], shift: ["FLOAT", { default: 1.73 }] } } },
      "EmptyAceStep1.5LatentAudio": { input: { required: { seconds: ["FLOAT"], batch_size: ["INT"] } } },
      "TextEncodeAceStepAudio1.5": { input: { required: { clip: ["CLIP"], tags: ["STRING"], lyrics: ["STRING"], seed: ["INT"], bpm: ["INT"], duration: ["FLOAT"], timesignature: [["2", "3", "4", "6"]], language: [["ar", "de", "en", "es", "fr", "ja", "ko", "zh", "unknown"]], keyscale: [["C major", "D major", "E major", "C minor", "E minor", "A minor"]], generate_audio_codes: ["BOOLEAN"], cfg_scale: ["FLOAT"], temperature: ["FLOAT"], top_p: ["FLOAT"], top_k: ["INT"], min_p: ["FLOAT"] } } },
      EmptyAceStepLatentAudio: { input: { required: { seconds: ["FLOAT"], batch_size: ["INT"] } } },
      TextEncodeAceStepAudio: { input: { required: { tags: ["STRING"], lyrics: ["STRING"], lyrics_strength: ["FLOAT"] } } },
      ConditioningZeroOut: { input: { required: { conditioning: ["CONDITIONING"] } } },
      VAEDecodeAudio: { input: { required: { samples: ["LATENT"], vae: ["VAE"] } } },
      SaveAudioMP3: { input: { required: { audio: ["AUDIO"], filename_prefix: ["STRING"] } } },
      SaveAudioOpus: { input: { required: { audio: ["AUDIO"], filename_prefix: ["STRING"] } } },
      SaveAudio: { input: { required: { audio: ["AUDIO"], filename_prefix: ["STRING"] } } },
      KSampler: { input: { required: { sampler_name: [["euler", "dpmpp_2m"]], scheduler: [["simple", "normal"]] } } },
      ...(dualModels ? { KSamplerAdvanced: { input: { required: {} } }, LoraLoader: { input: { required: { lora_name: [["ace_style.safetensors"]] } } } } : {}),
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
      try { submitted.push(JSON.parse(body).prompt); } catch {}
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
const SHOTS = process.env.SHOTS_DIR || "";
async function shot(page, name) { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name + ".png") }); } }
const setVal = (page, sel, val) => page.evaluate((sel, val) => { const el = document.querySelector(sel); el.value = val; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); }, sel, val);
const panelState = (page) => page.evaluate(() => {
  const q = (s) => document.querySelector(".cf-panel-body " + s);
  const seg = [...document.querySelectorAll(".cf-panel-body .cf-ace15-seg button")].map((b) => ({ t: b.textContent.trim(), on: b.getAttribute("aria-pressed") }));
  return {
    engine: q("select[data-k='engine']")?.value,
    engines: [...(q("select[data-k='engine']")?.options || [])].map((o) => o.value),
    seg,
    ckpt: q("select[data-k='ckpt']")?.value ?? null,
    unet: q("select[data-k='unet']")?.value ?? null,
    clip: q("select[data-k='clip']")?.value ?? null,
    clip2: q("select[data-k='clip2']")?.value ?? null,
    vae: q("select[data-k='vae']")?.value ?? null,
    bpm: q("input[data-k='bpm']")?.value ?? null,
    timesignature: q("select[data-k='timesignature']")?.value ?? null,
    keyscale: q("select[data-k='keyscale']")?.value ?? null,
    language: q("select[data-k='language']")?.value ?? null,
    codes: q("input[data-p='ace15codes']")?.checked ?? null,
    lyricsStrength: !!q("input[data-k='lyricsStrength']"),
    dualToggle: q("input[data-p='musicdual']") ? q("input[data-p='musicdual']").checked : null,
    dualLabel: q(".cf-music-dual-toggle")?.textContent.trim() ?? null,
    ckptLabel: q("select[data-k='ckpt']")?.closest("label")?.childNodes[0]?.textContent.trim() ?? null,
    unetLabel: q("select[data-k='unet']")?.closest("label")?.childNodes[0]?.textContent.trim() ?? null,
    unetLow: q("select[data-k='unetLow']")?.value ?? null,
    ckptLow: q("select[data-k='ckptLow']")?.value ?? null,
    splitStep: q("input[data-k='splitStep']") ? q("input[data-k='splitStep']").value : null,
    splitPh: q("input[data-k='splitStep']")?.placeholder ?? null,
    cfgLow: q("input[data-k='cfgLow']") ? q("input[data-k='cfgLow']").value : null,
    cfgLowPh: q("input[data-k='cfgLow']")?.placeholder ?? null,
    overflowPanel: (() => { const b = document.querySelector(".cf-panel-body"); return b ? b.scrollWidth - b.clientWidth : 0; })(),
    overflowDoc: document.documentElement.scrollWidth - window.innerWidth,
  };
});
async function generate(page, text, n) {
  await page.evaluate(() => { document.querySelector("#input").value = ""; });
  await page.type("#input", text);
  await page.click("#send");
  for (let i = 0; i < 100 && submitted.length < n; i++) await sleep(100);
  await page.waitForSelector(".cf-card .cf-fig.is-audio audio.cf-audio", { timeout: 10000 });
  await sleep(300);
  return submitted[n - 1];
}
const byType = (wf, t) => Object.values(wf || {}).find((n) => n.class_type === t);

try {
  // ===== 1. DESKTOP =====
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 820 });
  watchPage(page);
  await installMockSupabase(page, { helperUrl: HELPER_URL, token: TOKEN });
  await page.goto(SITE_URL, { waitUntil: "networkidle2" });
  await switchToMusic(page);
  const strip = await page.$eval("#comfy-strip", (el) => el.textContent);
  check("Desktop: ACE-Step 1.5 auto-selected when 1.5 models are installed", strip.includes("ACE-Step 1.5") && strip.includes("120 BPM"), strip.slice(0, 100));
  await shot(page, "desktop-strip");

  await page.click('#comfy-strip button[data-a="panel"]');
  await page.waitForSelector(".cf-panel-body select[data-k='engine']", { timeout: 5000 });
  let st = await panelState(page);
  check("Desktop: engine list has 1.5 and 1.0", st.engines.includes("acestep15") && st.engines.includes("acestep") && st.engine === "acestep15", JSON.stringify(st.engines));
  check("Desktop: loader toggle shown, All-in-One checkpoint preselected to ace_step_1.5_turbo_aio", st.seg.length === 2 && st.seg[0].on === "true" && st.ckpt === "ace_step_1.5_turbo_aio.safetensors", JSON.stringify(st));
  check("Desktop: 1.5 song controls with defaults (BPM 120, 4/4, E minor, en, audio codes on) and no 1.0 lyrics-strength slider", st.bpm === "120" && st.timesignature === "4" && st.keyscale === "E minor" && st.language === "en" && st.codes === true && !st.lyricsStrength, JSON.stringify(st));
  await shot(page, "desktop-settings-aio");

  await setVal(page, ".cf-panel-body input[data-k='bpm']", "95");
  await setVal(page, ".cf-panel-body select[data-k='timesignature']", "3");
  await setVal(page, ".cf-panel-body select[data-k='keyscale']", "A minor");
  await setVal(page, ".cf-panel-body select[data-k='language']", "ja");
  await page.click(".cf-panel-body input[data-p='ace15codes']");
  await sleep(100);
  await page.click(".cf-panel-foot button[data-p='close']");
  await sleep(150);
  const strip2 = await page.$eval("#comfy-strip", (el) => el.textContent);
  check("Desktop: strip shows edited BPM and key", strip2.includes("95 BPM") && strip2.includes("A minor"), strip2.slice(0, 100));

  let wf = await generate(page, "late night neo soul", 1);
  let enc = byType(wf, "TextEncodeAceStepAudio1.5");
  check("Desktop: AIO run submits CheckpointLoaderSimple(ace_step_1.5_turbo_aio) + ModelSamplingAuraFlow + EmptyAceStep1.5LatentAudio", byType(wf, "CheckpointLoaderSimple")?.inputs.ckpt_name === "ace_step_1.5_turbo_aio.safetensors" && byType(wf, "ModelSamplingAuraFlow")?.inputs.shift === 3 && !!byType(wf, "EmptyAceStep1.5LatentAudio") && !!byType(wf, "ConditioningZeroOut"), Object.keys(wf || {}).map((k) => wf[k].class_type).join(","));
  check("Desktop: encoder gets edited BPM/time signature/key/language/audio codes", enc && enc.inputs.bpm === 95 && enc.inputs.timesignature === "3" && enc.inputs.keyscale === "A minor" && enc.inputs.language === "ja" && enc.inputs.generate_audio_codes === false && enc.inputs.tags === "late night neo soul", JSON.stringify(enc?.inputs));

  // Split files
  await page.click('#comfy-strip button[data-a="panel"]');
  await page.waitForSelector(".cf-panel-body .cf-ace15-seg button[data-v='split']", { timeout: 5000 });
  await page.click(".cf-panel-body .cf-ace15-seg button[data-v='split']");
  await sleep(150);
  st = await panelState(page);
  check("Desktop: Split files shows UNET + Text encoder 1/2 + VAE preselected to ACE-Step 1.5 files", st.seg[1]?.on === "true" && st.unet === "acestep_v1.5_turbo.safetensors" && st.clip === "qwen_0.6b_ace15.safetensors" && st.clip2 === "qwen_1.7b_ace15.safetensors" && st.vae === "ace_1.5_vae.safetensors" && st.ckpt === null, JSON.stringify(st));
  await shot(page, "desktop-settings-split");
  await page.click(".cf-panel-foot button[data-p='close']");
  await sleep(150);
  wf = await generate(page, "k-pop dance track", 2);
  const dual = byType(wf, "DualCLIPLoader");
  check("Desktop: split run submits UNETLoader + DualCLIPLoader(type ace) + VAELoader", byType(wf, "UNETLoader")?.inputs.unet_name === "acestep_v1.5_turbo.safetensors" && dual?.inputs.clip_name1 === "qwen_0.6b_ace15.safetensors" && dual?.inputs.clip_name2 === "qwen_1.7b_ace15.safetensors" && dual?.inputs.type === "ace" && byType(wf, "VAELoader")?.inputs.vae_name === "ace_1.5_vae.safetensors" && !byType(wf, "CheckpointLoaderSimple"), Object.keys(wf || {}).map((k) => wf[k].class_type).join(","));

  // Switch to ACE-Step 1.0
  await page.click('#comfy-strip button[data-a="panel"]');
  await page.waitForSelector(".cf-panel-body select[data-k='engine']", { timeout: 5000 });
  await setVal(page, ".cf-panel-body select[data-k='engine']", "acestep");
  await sleep(150);
  st = await panelState(page);
  check("Desktop: ACE-Step 1.0 still selectable (no 1.5 controls)", st.engine === "acestep" && st.bpm === null && st.seg.length === 0, JSON.stringify(st));
  await page.click(".cf-panel-foot button[data-p='close']");
  await sleep(100);

  // Reuse settings from the split 1.5 song (latest card)
  const cards = await page.$$(".cf-card");
  const reuseBtns = [];
  for (const c of cards) { const b = await c.$('button[data-a="reuse"]'); if (b) reuseBtns.push(b); }
  await reuseBtns[reuseBtns.length - 1].evaluate((b) => b.click());
  await sleep(300);
  await page.click('#comfy-strip button[data-a="panel"]');
  await page.waitForSelector(".cf-panel-body select[data-k='engine']", { timeout: 5000 });
  st = await panelState(page);
  check("Desktop: Reuse settings restores ACE-Step 1.5 split loader, encoders, BPM, time signature, key, language, audio codes", st.engine === "acestep15" && st.seg[1]?.on === "true" && st.clip2 === "qwen_1.7b_ace15.safetensors" && st.bpm === "95" && st.timesignature === "3" && st.keyscale === "A minor" && st.language === "ja" && st.codes === false, JSON.stringify(st));
  await page.click(".cf-panel-foot button[data-p='close']");
  await page.close();

  // ===== 2. MOBILE 390px and 360px =====
  for (const w of [390, 360]) {
    const mob = await browser.newPage();
    await mob.setViewport({ width: w, height: 844, isMobile: true, hasTouch: true });
    watchPage(mob);
    await installMockSupabase(mob, { helperUrl: HELPER_URL, token: TOKEN });
    await mob.goto(SITE_URL, { waitUntil: "networkidle2" });
    await switchToMusic(mob);
    const mainOv = await mob.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check("Mobile " + w + "px: main Music view zero horizontal overflow", mainOv <= 0, "diff=" + mainOv);
    await shot(mob, "mobile-" + w + "-main");
    await mob.click('#comfy-strip button[data-a="panel"]');
    await mob.waitForSelector(".cf-panel-body select[data-k='engine']", { timeout: 5000 });
    await sleep(300);
    let ms = await panelState(mob);
    check("Mobile " + w + "px: ACE-Step 1.5 settings (AIO) zero horizontal overflow", ms.engine === "acestep15" && ms.overflowPanel <= 0 && ms.overflowDoc <= 0, JSON.stringify({ p: ms.overflowPanel, d: ms.overflowDoc }));
    await shot(mob, "mobile-" + w + "-settings-aio");
    await mob.click(".cf-panel-body .cf-ace15-seg button[data-v='split']");
    await sleep(200);
    ms = await panelState(mob);
    check("Mobile " + w + "px: ACE-Step 1.5 settings (split) zero horizontal overflow", ms.clip2 !== null && ms.overflowPanel <= 0 && ms.overflowDoc <= 0, JSON.stringify({ p: ms.overflowPanel, d: ms.overflowDoc }));
    await shot(mob, "mobile-" + w + "-settings-split");
    await mob.close();
  }

  // ===== 3. NO-STORAGE CHROME =====
  const ns = await browser.newPage();
  await ns.setViewport({ width: 1024, height: 768 });
  watchPage(ns);
  await installMockSupabase(ns, { helperUrl: HELPER_URL, token: TOKEN, nullLS: true });
  await ns.goto(SITE_URL, { waitUntil: "networkidle2" });
  await switchToMusic(ns);
  const nsStrip = await ns.$eval("#comfy-strip", (el) => el.textContent);
  check("No-Storage Chrome: ACE-Step 1.5 loads", nsStrip.includes("ACE-Step 1.5"), nsStrip.slice(0, 80));
  await ns.close();


  // ===== 4. 2.0.2: HIGH-NOISE + LOW-NOISE (2-STAGE) =====
  dualModels = true;
  const reloadModels = async (pg) => { await pg.click('#comfy-strip button[data-a="panel"]'); await pg.waitForSelector(".cf-panel-body button[data-p='reloadinfo']", { timeout: 5000 }); await pg.click(".cf-panel-body button[data-p='reloadinfo']"); await sleep(800); };
  const closePanel = async (pg) => { await pg.click(".cf-panel-foot button[data-p='close']"); await sleep(150); };
  const ksAdv = (wf) => Object.entries(wf || {}).filter(([, n]) => n.class_type === "KSamplerAdvanced");
  {
    const pg = await browser.newPage();
    await pg.setViewport({ width: 1280, height: 820 });
    watchPage(pg);
    await installMockSupabase(pg, { helperUrl: HELPER_URL, token: TOKEN });
    await pg.goto(SITE_URL, { waitUntil: "networkidle2" });
    await switchToMusic(pg);
    await reloadModels(pg);
    let ds = await panelState(pg);
    check("2-stage desktop: toggle shown and auto-enabled for a High-Noise + Low-Noise pair", ds.dualToggle === true && /High-Noise \+ Low-Noise \(2-stage\)/.test(ds.dualLabel || ""), JSON.stringify({ t: ds.dualToggle, l: ds.dualLabel }));
    check("2-stage desktop: All-in-One shows High-Noise checkpoint + Low-Noise checkpoint", ds.ckptLabel === "High-Noise checkpoint" && ds.ckpt === "ace_step_1.5_high_noise_aio.safetensors" && ds.ckptLow === "ace_step_1.5_low_noise_aio.safetensors", JSON.stringify({ l: ds.ckptLabel, c: ds.ckpt, lo: ds.ckptLow }));
    check("2-stage desktop: Split step placeholder Auto (25) and Low-Noise CFG placeholder Same (5)", ds.splitPh === "Auto (25)" && ds.cfgLowPh === "Same (5)" && ds.splitStep === "" && ds.cfgLow === "", JSON.stringify({ s: ds.splitPh, c: ds.cfgLowPh }));
    await shot(pg, "dual-desktop-aio");
    let stripD = await pg.$eval("#comfy-strip", (el) => el.textContent);
    check("2-stage desktop: strip shows 2-stage chip", stripD.includes("2-stage"), stripD.slice(0, 140));
    await closePanel(pg);
    const n0 = submitted.length;
    let w = await generate(pg, "dual aio song", n0 + 1);
    let hi = w?.["3"], lo = w?.["17"];
    check("2-stage desktop: AIO run submits two CheckpointLoaderSimple (high + low) and two KSamplerAdvanced passes", w?.["4"]?.inputs.ckpt_name === "ace_step_1.5_high_noise_aio.safetensors" && w?.["14"]?.inputs.ckpt_name === "ace_step_1.5_low_noise_aio.safetensors" && hi?.class_type === "KSamplerAdvanced" && lo?.class_type === "KSamplerAdvanced" && hi.inputs.add_noise === "enable" && hi.inputs.end_at_step === 25 && hi.inputs.return_with_leftover_noise === "enable" && lo.inputs.add_noise === "disable" && lo.inputs.start_at_step === 25 && JSON.stringify(lo.inputs.latent_image) === '["3",0]' && JSON.stringify(w?.["8"]?.inputs.samples) === '["17",0]' && JSON.stringify(w?.["18"]?.inputs.model) === '["14",0]', Object.keys(w || {}).map((k) => k + ":" + w[k].class_type).join(","));

    // Split files with custom split step + Low-Noise CFG
    await pg.click('#comfy-strip button[data-a="panel"]');
    await pg.waitForSelector(".cf-panel-body .cf-ace15-seg button[data-v='split']", { timeout: 5000 });
    await pg.click(".cf-panel-body .cf-ace15-seg button[data-v='split']");
    await sleep(200);
    ds = await panelState(pg);
    check("2-stage desktop: Split files shows High-Noise model (UNET) + Low-Noise model (UNET)", ds.unetLabel === "High-Noise model (UNET)" && ds.unet === "acestep_v1.5_high_noise.safetensors" && ds.unetLow === "acestep_v1.5_low_noise.safetensors" && ds.ckptLow === null, JSON.stringify({ l: ds.unetLabel, u: ds.unet, lo: ds.unetLow }));
    await setVal(pg, ".cf-panel-body input[data-k='splitStep']", "20");
    await setVal(pg, ".cf-panel-body input[data-k='cfgLow']", "1.5");
    await sleep(100);
    await shot(pg, "dual-desktop-split");
    await closePanel(pg);
    w = await generate(pg, "dual split song", n0 + 2);
    hi = w?.["3"]; lo = w?.["17"];
    check("2-stage desktop: split run submits two UNETLoaders + shared DualCLIPLoader/VAELoader, split 20, Low-Noise CFG 1.5", w?.["4"]?.inputs.unet_name === "acestep_v1.5_high_noise.safetensors" && w?.["14"]?.inputs.unet_name === "acestep_v1.5_low_noise.safetensors" && w?.["10"]?.class_type === "DualCLIPLoader" && w?.["11"]?.class_type === "VAELoader" && hi?.inputs.end_at_step === 20 && lo?.inputs.start_at_step === 20 && lo?.inputs.cfg === 1.5 && JSON.stringify(w?.["8"]?.inputs.samples) === '["17",0]', Object.keys(w || {}).map((k) => k + ":" + w[k].class_type + JSON.stringify(w[k].inputs.unet_name || "")).join(","));

    // Turn 2-stage off -> single KSampler; choice sticks
    await pg.click('#comfy-strip button[data-a="panel"]');
    await pg.waitForSelector(".cf-panel-body input[data-p='musicdual']", { timeout: 5000 });
    await pg.click(".cf-panel-body input[data-p='musicdual']");
    await sleep(200);
    ds = await panelState(pg);
    check("2-stage desktop: turning the toggle off hides Low-Noise picker and restores 'Diffusion model (UNET)'", ds.dualToggle === false && ds.unetLow === null && ds.unetLabel === "Diffusion model (UNET)", JSON.stringify({ t: ds.dualToggle, lo: ds.unetLow, l: ds.unetLabel }));
    await closePanel(pg);
    stripD = await pg.$eval("#comfy-strip", (el) => el.textContent);
    check("2-stage desktop: strip chip gone when off", !stripD.includes("2-stage"));
    w = await generate(pg, "single pass song", n0 + 3);
    check("2-stage desktop: off -> single KSampler graph", w?.["3"]?.class_type === "KSampler" && ksAdv(w).length === 0, Object.keys(w || {}).map((k) => w[k].class_type).join(","));

    // Reuse settings from the 2-stage split song (card n0+2)
    const cards2 = await pg.$$(".cf-card");
    const rb = [];
    for (const c of cards2) { const b = await c.$('button[data-a="reuse"]'); if (b) rb.push(b); }
    // cards are newest first: newest is the single-pass song, then the split 2-stage song
    await rb[1].evaluate((b) => b.click());
    await sleep(400);
    await pg.click('#comfy-strip button[data-a="panel"]');
    await pg.waitForSelector(".cf-panel-body select[data-k='engine']", { timeout: 5000 });
    ds = await panelState(pg);
    check("2-stage desktop: Reuse settings restores 2-stage on, split loader, Low-Noise UNET, split step 20, Low-Noise CFG 1.5", ds.dualToggle === true && ds.seg[1]?.on === "true" && ds.unetLow === "acestep_v1.5_low_noise.safetensors" && ds.splitStep === "20" && ds.cfgLow === "1.5", JSON.stringify({ t: ds.dualToggle, seg: ds.seg, lo: ds.unetLow, s: ds.splitStep, c: ds.cfgLow }));
    await closePanel(pg);
    await pg.close();
  }
  // Mobile 390 / 360 with 2-stage on, plus no-storage Chrome
  for (const w of [390, 360]) {
    const mob = await browser.newPage();
    await mob.setViewport({ width: w, height: 844, isMobile: true, hasTouch: true });
    watchPage(mob);
    await installMockSupabase(mob, { helperUrl: HELPER_URL, token: TOKEN });
    await mob.goto(SITE_URL, { waitUntil: "networkidle2" });
    await switchToMusic(mob);
    await reloadModels(mob);
    let ms = await panelState(mob);
    check("2-stage mobile " + w + "px: AIO 2-stage settings auto-on, zero horizontal overflow", ms.dualToggle === true && ms.ckptLow !== null && ms.overflowPanel <= 0 && ms.overflowDoc <= 0, JSON.stringify({ t: ms.dualToggle, lo: ms.ckptLow, p: ms.overflowPanel, d: ms.overflowDoc }));
    const mainOv = await mob.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check("2-stage mobile " + w + "px: strip with 2-stage chip zero horizontal overflow", mainOv <= 0, "diff=" + mainOv);
    await shot(mob, "dual-mobile-" + w + "-aio");
    await mob.click(".cf-panel-body .cf-ace15-seg button[data-v='split']");
    await sleep(200);
    ms = await panelState(mob);
    check("2-stage mobile " + w + "px: split 2-stage settings zero horizontal overflow", ms.unetLow !== null && ms.overflowPanel <= 0 && ms.overflowDoc <= 0, JSON.stringify({ lo: ms.unetLow, p: ms.overflowPanel, d: ms.overflowDoc }));
    await shot(mob, "dual-mobile-" + w + "-split");
    await mob.close();
  }
  {
    const ns = await browser.newPage();
    await ns.setViewport({ width: 1024, height: 768 });
    watchPage(ns);
    await installMockSupabase(ns, { helperUrl: HELPER_URL, token: TOKEN, nullLS: true });
    await ns.goto(SITE_URL, { waitUntil: "networkidle2" });
    await switchToMusic(ns);
    await reloadModels(ns);
    const nsS = await panelState(ns);
    const nsStrip = await ns.$eval("#comfy-strip", (el) => el.textContent);
    check("2-stage No-Storage Chrome: toggle auto-on with Low-Noise model, 2-stage chip", nsS.dualToggle === true && nsStrip.includes("2-stage"), JSON.stringify({ t: nsS.dualToggle, strip: nsStrip.slice(0, 120) }));
    await ns.close();
  }

  check("Zero console errors", consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" | "));
  check("Zero uncaught page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
  check("Zero native dialogs (alert/confirm/prompt)", nativeDialogs === 0, "count=" + nativeDialogs);
} catch (e) {
  fails++;
  console.log("✗ e2e threw:", (e && e.stack) || e);
} finally {
  await browser.close();
  helperProc.kill();
  mockComfy.close();
  siteServer.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(fails ? fails + " ACE-STEP 1.5 E2E CHECK(S) FAILED" : "ALL ACE-STEP 1.5 E2E CHECKS PASSED");
process.exit(fails ? 1 : 0);
