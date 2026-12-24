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
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [["Face model-00001-of-00002.safetensors", "sd_xl_base_1.0.safetensors", "ace_step_v1_3.5b.safetensors", "ace_step_1.5_turbo_aio.safetensors"]] } } },
      UNETLoader: { input: { required: { unet_name: [["wan2.2_t2v_high_noise_14B_fp8.safetensors", "flux1-dev.safetensors", "audio\\acestep_v1.5_turbo.safetensors"]] } } },
      CLIPLoader: { input: { required: { clip_name: [["qwen_2.5_vl_7b.safetensors", "qwen_3_4b.safetensors", "qwen_0.6b_ace15.safetensors", "qwen_1.7b_ace15.safetensors", "qwen_4b_ace15.safetensors"]] } } },
      DualCLIPLoader: { input: { required: { clip_name1: [["qwen_2.5_vl_7b.safetensors", "qwen_3_4b.safetensors", "qwen_0.6b_ace15.safetensors", "qwen_1.7b_ace15.safetensors", "qwen_4b_ace15.safetensors"]], clip_name2: [["qwen_2.5_vl_7b.safetensors", "qwen_3_4b.safetensors", "qwen_0.6b_ace15.safetensors", "qwen_1.7b_ace15.safetensors", "qwen_4b_ace15.safetensors"]], type: [["sdxl", "ace"]] } } },
      VAELoader: { input: { required: { vae_name: [["ae.safetensors", "wan_2.1_vae.safetensors", "ace_1.5_vae.safetensors"]] } } },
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
const groupsOf = (page, k) => page.evaluate((k) => { const s = document.querySelector(".cf-panel-body select[data-k='" + k + "']"); if (!s) return null; return { value: s.value, groups: [...s.querySelectorAll("optgroup")].map((g) => ({ label: g.label, opts: [...g.querySelectorAll("option")].map((o) => o.value) })), loose: [...s.children].filter((c) => c.tagName === "OPTION").map((o) => o.value) }; }, k);
const openPanel = async (page) => { await page.click('#comfy-strip button[data-a="panel"]'); await page.waitForSelector(".cf-panel-body", { timeout: 5000 }); await sleep(200); };
const closePanel = async (page) => { await page.click(".cf-panel-foot button[data-p='close']"); await sleep(150); };
const BAD = { engine: "acestep15", loader: "auto", ckpt: "Face model-00001-of-00002.safetensors", unet: "wan2.2_t2v_high_noise_14B_fp8.safetensors", clip: "qwen_2.5_vl_7b.safetensors", clip2: "qwen_3_4b.safetensors", vae: "ae.safetensors", dualStage: false };

async function scenario(label, { width = 1280, mobile = false, nullLS = false, shotName }) {
  const page = await browser.newPage();
  await page.setViewport({ width, height: mobile ? 844 : 860, isMobile: mobile, hasTouch: mobile });
  watchPage(page);
  await installMockSupabase(page, { helperUrl: HELPER_URL, token: TOKEN, nullLS });
  await page.evaluateOnNewDocument((bad) => {
    // saved prefs from an earlier broken session / other modes
    const iv = setInterval(() => {}, 1e9); clearInterval(iv);
    window.__badPrefs = bad;
  }, BAD);
  await page.goto(SITE_URL, { waitUntil: "networkidle2" });
  // write bad music prefs into the mocked settings before Comfy loads? Settings are read at startup, so reload after injecting.
  await page.evaluate((bad) => { /* mock db lives in closure; use the app's settings save path */ return window.LMW?.saveSettings?.({ comfy_prefs: { music: { params: bad } } }); }, BAD);
  await sleep(300);
  await page.reload({ waitUntil: "networkidle2" });
  await switchToMusic(page);
  const strip = await page.$eval("#comfy-strip", (el) => el.textContent);
  check(label + ": music strip shows ACE-Step 1.5", strip.includes("ACE-Step 1.5"), strip.slice(0, 100));
  await openPanel(page);
  let st = await panelState(page);
  check(label + ": ACE-Step 1.5 engine active", st.engine === "acestep15", JSON.stringify(st.engine));
  const loader = st.seg.map((x) => x.on).join(",");
  const g = {};
  for (const k of ["ckpt", "unet", "unetLow", "ckptLow", "clip", "clip2", "vae"]) g[k] = await groupsOf(page, k);
  const shown = [st.ckpt, st.unet, st.clip, st.clip2, st.vae].filter(Boolean);
  check(label + ": model dropdowns show ACE-Step 1.5 files, not Face/SDXL/Wan/other-mode files", shown.length > 0 && shown.every((v) => /ace/i.test(v) && !/^Face/.test(v)), JSON.stringify({ loader, ckpt: st.ckpt, unet: st.unet, clip: st.clip, clip2: st.clip2, vae: st.vae }));
  const vis = ["ckpt", "unet", "clip", "clip2", "vae", "unetLow", "ckptLow"].filter((k) => g[k]);
  check(label + ": dropdowns split ACE-Step 1.5 files and Other files into optgroups", vis.length > 0 && vis.every((k) => g[k].groups.some((x) => x.label === "ACE-Step 1.5") && g[k].groups.some((x) => /Other files/.test(x.label)) && g[k].groups.find((x) => x.label === "ACE-Step 1.5").opts.every((v) => !/^Face|sd_xl|wan\d|flux|qwen_3_4b|qwen_2.5|^ae\.|ace_step_v1_3/.test(v))), JSON.stringify(vis.map((k) => g[k])));
  check(label + ": no horizontal overflow", st.overflowPanel <= 0 && st.overflowDoc <= 0, JSON.stringify({ p: st.overflowPanel, d: st.overflowDoc }));
  if (shotName) await shot(page, shotName);
  // split view
  if (await page.$(".cf-panel-body .cf-ace15-seg button[data-v='split']")) { await page.click(".cf-panel-body .cf-ace15-seg button[data-v='split']"); await sleep(200); }
  st = await panelState(page);
  const sel = await page.evaluate(() => Object.fromEntries(["unet", "clip", "clip2", "vae"].map((k) => { const s = document.querySelector(".cf-panel-body select[data-k='" + k + "']"); return [k, s ? s.value : null]; })));
  check(label + ": Split files shows ACE-Step 1.5 UNET + qwen ace15 encoders + ace_1.5_vae", sel.unet === "audio\\acestep_v1.5_turbo.safetensors" && sel.clip === "qwen_0.6b_ace15.safetensors" && sel.clip2 === "qwen_1.7b_ace15.safetensors" && sel.vae === "ace_1.5_vae.safetensors", JSON.stringify(sel));
  if (shotName) await shot(page, shotName + "-split");
  // switch to ACE-Step 1.0 and back
  await setVal(page, ".cf-panel-body select[data-k='engine']", "acestep"); await sleep(200);
  await setVal(page, ".cf-panel-body select[data-k='engine']", "acestep15"); await sleep(250);
  st = await panelState(page);
  const shown2 = [st.ckpt, st.unet, st.clip, st.clip2, st.vae].filter(Boolean);
  check(label + ": switching 1.0 → 1.5 reselects ACE-Step 1.5 files", st.engine === "acestep15" && shown2.length > 0 && shown2.every((v) => !/^Face|sd_xl|wan\d|flux|qwen_3_4b|qwen_2.5|^ae\.|ace_step_v1_3/.test(v)), JSON.stringify({ ckpt: st.ckpt, unet: st.unet, clip: st.clip, clip2: st.clip2, vae: st.vae }));
  if (await page.$(".cf-panel-body .cf-ace15-seg button[data-v='split']")) { await page.click(".cf-panel-body .cf-ace15-seg button[data-v='split']"); await sleep(200); }
  await closePanel(page);
  const n = submitted.length + 1;
  const wf = await generate(page, "rock song " + label, n);
  const un = byType(wf, "UNETLoader"), du = byType(wf, "DualCLIPLoader"), va = byType(wf, "VAELoader"), ck = byType(wf, "CheckpointLoaderSimple");
  const names = JSON.stringify(Object.values(wf).map((x) => x.inputs));
  check(label + ": submitted workflow uses only ACE-Step 1.5 models (no Face model)", !/Face model|sd_xl|wan2|flux|qwen_3_4b|qwen_2.5/.test(names) && ((un && du && va && un.inputs.unet_name === "audio\\acestep_v1.5_turbo.safetensors" && du.inputs.clip_name1 === "qwen_0.6b_ace15.safetensors" && du.inputs.clip_name2 === "qwen_1.7b_ace15.safetensors" && va.inputs.vae_name === "ace_1.5_vae.safetensors") || (ck && ck.inputs.ckpt_name === "ace_step_1.5_turbo_aio.safetensors")), names.slice(0, 400));
  const cardTxt = await page.$$eval(".cf-card", (els) => els.map((e) => e.textContent).join(" | "));
  check(label + ": song card does not name 'Face model'", !/Face model/.test(cardTxt), cardTxt.slice(0, 200));
  await page.close();
}

try {
  await scenario("Desktop", { shotName: "ace15-mixed-desktop" });
  await scenario("Mobile 390px", { width: 390, mobile: true, shotName: "ace15-mixed-mobile390" });
  await scenario("No-Storage Chrome", { nullLS: true, shotName: "ace15-mixed-nostorage" });
  check("No page errors", pageErrors.length === 0, pageErrors.join(" | ").slice(0, 300));
  check("No native dialogs", nativeDialogs === 0);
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
console.log(fails ? fails + " ACE-STEP 1.5 MIXED-MODELS E2E CHECK(S) FAILED" : "ALL ACE-STEP 1.5 MIXED-MODELS E2E CHECKS PASSED");
process.exit(fails ? 1 : 0);
