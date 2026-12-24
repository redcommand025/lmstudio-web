// 2.0.5: Simple Image mode with split files. Self-contained headless Chromium e2e.
// Mock ComfyUI has 0 checkpoints and models only in diffusion_models. Checks desktop, 390px mobile and no-storage Chrome:
// no "no checkpoints" error, Split files picked automatically, clean Image Settings, prompt submitted with UNETLoader.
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
const check = (label, cond, extra = "") => { if (!cond) fails++; console.log((cond ? "✓ " : "✗ ") + label + (extra ? " — " + extra : "")); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-imgsplit-e2e-"));
const outDir = path.join(tmp, "comfy-out");
const inDir = path.join(tmp, "comfy-in");
const cfgDir = path.join(tmp, "helper-cfg");
for (const d of [outDir, inDir, cfgDir]) fs.mkdirSync(d, { recursive: true });
const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const wavBytes = pngBytes, mp3Bytes = pngBytes;
let dualModels = false;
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
    const L = (a) => [a];
    const TE = ["clip_l.safetensors", "t5xxl_fp16.safetensors", "qwen_2.5_vl_7b_fp8.safetensors", "umt5_xxl_fp8.safetensors"];
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      CheckpointLoaderSimple: { input: { required: { ckpt_name: L([]) } } },
      UNETLoader: { input: { required: { unet_name: L(["wan2.2_t2v_high_noise_14B_fp8.safetensors", "audio\\acestep_v1.5_turbo.safetensors", "flux1-dev.safetensors", "qwen_image_fp8.safetensors"]), weight_dtype: L(["default", "fp8_e4m3fn"]) } } },
      CLIPLoader: { input: { required: { clip_name: L(TE), type: L(["stable_diffusion", "sd3", "lumina2", "wan", "chroma", "qwen_image"]) } } },
      DualCLIPLoader: { input: { required: { clip_name1: L(TE), clip_name2: L(TE), type: L(["sdxl", "sd3", "flux"]) } } },
      VAELoader: { input: { required: { vae_name: L(["wan_2.1_vae.safetensors", "ae.safetensors", "qwen_image_vae.safetensors"]) } } },
      LoraLoader: { input: { required: { lora_name: L([]) } } },
      KSampler: { input: { required: { sampler_name: L(["euler", "dpmpp_2m"]), scheduler: L(["simple", "normal"]) } } },
      LoadImage: {}, VAEEncode: {}, EmptyLatentImage: {}, EmptySD3LatentImage: {}, VAEDecode: {}, SaveImage: {}, CLIPTextEncode: {},
    }));
  }
  if (u.pathname === "/upload/image" && req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      fs.writeFileSync(path.join(inDir, "ref.png"), pngBytes);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ name: "ref.png", subfolder: "", type: "input" }));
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
      const fname = `img_${promptSeq}.png`;
      fs.writeFileSync(path.join(outDir, fname), pngBytes);
      comfyHistory[pid] = {
        prompt: [1, pid, {}, { client_id: "e2e-browser" }],
        status: { completed: true, status_str: "success", messages: [["execution_start", { timestamp: Date.now() }], ["execution_success", {}]] },
        outputs: { "9": { images: [{ filename: fname, subfolder: "", type: "output" }] } },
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
    const ct = "image/png";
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
const TOKEN = "e2e-imgsplit-token-999";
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
const pageErrors = [];
let nativeDialogs = 0;
function watchPage(page) {
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("dialog", async (d) => { nativeDialogs++; await d.dismiss(); });
}
const SHOTS = process.env.SHOTS_DIR || "/workspace/lmweb-diff-models-notes";
async function shot(page, name) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name + ".png") }); }
const setVal = (page, sel, val) => page.evaluate((sel, val) => { const el = document.querySelector(sel); el.value = val; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); }, sel, val);
const byType = (wf, t) => Object.values(wf || {}).filter((n) => n.class_type === t);
const panelSel = (page) => page.evaluate(() => {
  const q = (s) => document.querySelector(".cf-panel-body " + s);
  const v = (k) => q("select[data-k='" + k + "']")?.value ?? null;
  return { ckpt: v("ckpt"), unet: v("unet"), clip: v("clip"), clip2: v("clip2"), clipType: v("clipType"), vae: v("vae"),
    seg: [...document.querySelectorAll(".cf-panel-body .cf-img-seg button")].map((b) => b.textContent.trim()),
    note: q(".cf-img-note")?.textContent.trim() || "",
    overflowPanel: (() => { const b = document.querySelector(".cf-panel-body"); return b ? b.scrollWidth - b.clientWidth : 0; })(),
    overflowDoc: document.documentElement.scrollWidth - window.innerWidth };
});
const openPanel = async (page) => { await page.click('#comfy-strip button[data-a="panel-ckpt"]'); await page.waitForSelector(".cf-panel-body", { timeout: 5000 }); await sleep(250); };
const closePanel = async (page) => { await page.click(".cf-panel-foot button[data-p='close']"); await sleep(150); };

async function generate(page, text, n) {
  await page.evaluate(() => { document.querySelector("#input").value = ""; });
  await page.type("#input", text);
  await page.click("#send");
  for (let i = 0; i < 120 && submitted.length < n; i++) await sleep(100);
  await sleep(800);
  return submitted[n - 1];
}

async function scenario(label, { width = 1280, mobile = false, nullLS = false, shotName }) {
  const page = await browser.newPage();
  await page.setViewport({ width, height: mobile ? 844 : 860, isMobile: mobile, hasTouch: mobile });
  watchPage(page);
  await installMockSupabase(page, { helperUrl: HELPER_URL, token: TOKEN, nullLS });
  await page.goto(SITE_URL, { waitUntil: "networkidle2" });
  await page.waitForSelector("#mode-btn", { timeout: 10000 });
  await page.click("#mode-btn");
  await page.waitForSelector("#mode-opt-comfy", { timeout: 5000 });
  await page.click("#mode-opt-comfy");
  await page.waitForSelector("#comfy-strip .cf-chip", { timeout: 10000 });
  await sleep(600);
  const strip = await page.$eval("#comfy-strip", (el) => el.textContent.replace(/\s+/g, " "));
  check(label + ": top strip shows the diffusion model, not 'No checkpoint'", /flux1-dev/.test(strip) && !/No checkpoint/.test(strip), strip.slice(0, 120));
  await openPanel(page);
  let st = await panelSel(page);
  check(label + ": Image Settings shows split-file fields with Flux paired to clip_l + t5xxl + ae", st.unet === "flux1-dev.safetensors" && st.clip === "clip_l.safetensors" && st.clip2 === "t5xxl_fp16.safetensors" && st.vae === "ae.safetensors" && st.ckpt === null, JSON.stringify(st));
  check(label + ": no Model files toggle when there are no checkpoints (split is automatic)", st.seg.length === 0 && /no checkpoints/.test(st.note), st.note);
  check(label + ": no horizontal overflow in settings", st.overflowPanel <= 0 && st.overflowDoc <= 0, JSON.stringify({ p: st.overflowPanel, d: st.overflowDoc }));
  await shot(page, shotName + "-settings");
  await setVal(page, ".cf-panel-body select[data-k='unet']", "qwen_image_fp8.safetensors");
  await sleep(300);
  st = await panelSel(page);
  check(label + ": picking Qwen-Image pairs qwen_2.5_vl encoder, no second encoder, qwen_image_vae", st.unet === "qwen_image_fp8.safetensors" && st.clip === "qwen_2.5_vl_7b_fp8.safetensors" && st.clip2 === "" && st.vae === "qwen_image_vae.safetensors", JSON.stringify(st));
  await shot(page, shotName + "-qwen");
  await closePanel(page);
  const strip2 = await page.$eval("#comfy-strip", (el) => el.textContent.replace(/\s+/g, " "));
  check(label + ": strip follows the chosen diffusion model", /qwen_image_fp8/.test(strip2), strip2.slice(0, 120));
  let n = submitted.length + 1;
  let wf = await generate(page, "a fox in snow " + label, n);
  const tt = await page.evaluate(() => document.body.innerText);
  check(label + ": no 'no checkpoints' error", !/no checkpoints/i.test(tt), (tt.match(/.{0,60}no checkpoints.{0,60}/i) || [""])[0]);
  check(label + ": prompt submitted", !!wf, "submitted=" + submitted.length);
  if (wf) {
    const un = byType(wf, "UNETLoader")[0], cl = byType(wf, "CLIPLoader")[0], va = byType(wf, "VAELoader")[0];
    check(label + ": submitted workflow uses UNETLoader + CLIPLoader(qwen_image) + VAELoader", un?.inputs.unet_name === "qwen_image_fp8.safetensors" && cl?.inputs.clip_name === "qwen_2.5_vl_7b_fp8.safetensors" && cl?.inputs.type === "qwen_image" && va?.inputs.vae_name === "qwen_image_vae.safetensors" && byType(wf, "CheckpointLoaderSimple").length === 0, JSON.stringify(Object.values(wf).map((x) => [x.class_type, x.inputs.unet_name || x.inputs.clip_name || x.inputs.vae_name || ""])));
  }
  await page.waitForSelector(".cf-card .cf-fig img", { timeout: 10000 }).catch(() => {});
  const card = await page.$$eval(".cf-card", (els) => els.map((e) => e.textContent.replace(/\s+/g, " ")).join(" | "));
  check(label + ": result card names the diffusion model", /qwen_image_fp8/.test(card), card.slice(0, 200));
  await shot(page, shotName + "-result");
  const reuseBtn = await page.$(".cf-card [data-a='reuse']");
  if (reuseBtn) {
    await reuseBtn.click(); await sleep(400);
    await openPanel(page);
    st = await panelSel(page);
    check(label + ": Reuse settings restores the split-file models", st.unet === "qwen_image_fp8.safetensors" && st.vae === "qwen_image_vae.safetensors", JSON.stringify(st));
    await closePanel(page);
  } else check(label + ": Reuse settings button found", false);
  await openPanel(page);
  await setVal(page, ".cf-panel-body select[data-k='unet']", "flux1-dev.safetensors");
  await sleep(300);
  st = await panelSel(page);
  check(label + ": back to Flux shows clip_l + t5xxl in the dropdowns", st.clip === "clip_l.safetensors" && st.clip2 === "t5xxl_fp16.safetensors", JSON.stringify(st));
  await closePanel(page);
  n = submitted.length + 1;
  wf = await generate(page, "flux fox " + label, n);
  const du = wf && byType(wf, "DualCLIPLoader")[0];
  check(label + ": Flux submits DualCLIPLoader(clip_l, t5xxl, flux) + EmptySD3LatentImage", !!du && du.inputs.clip_name1 === "clip_l.safetensors" && du.inputs.clip_name2 === "t5xxl_fp16.safetensors" && du.inputs.type === "flux" && byType(wf, "EmptySD3LatentImage").length === 1, wf ? JSON.stringify(Object.values(wf).map((x) => x.class_type)) : "none");
  const ov = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check(label + ": no page horizontal overflow", ov <= 0, String(ov));
  await page.close();
}

try {
  await scenario("Desktop", { shotName: "diff-models-desktop" });
  await scenario("Mobile 390px", { width: 390, mobile: true, shotName: "diff-models-mobile390" });
  await scenario("No-Storage Chrome", { nullLS: true, shotName: "diff-models-nostorage" });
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
console.log(fails ? fails + " IMAGE SPLIT E2E CHECK(S) FAILED" : "ALL IMAGE SPLIT E2E CHECKS PASSED");
process.exit(fails ? 1 : 0);
