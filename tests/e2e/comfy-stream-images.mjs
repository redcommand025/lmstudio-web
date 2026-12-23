// 2.0.3: mid-workflow ComfyUI images. Self-contained headless Chromium e2e.
// Mock ComfyUI: node "12" saves image 1 while the workflow keeps running, then node "5" saves images 2 and 3, then ends.
// Checks: image 1 appears below the progress bar while running; images stay in first-produced order (1, 2, 3) during and
// after the run; several images form a sideways-scrolling strip where each preview keeps the single-image size; zero
// document horizontal overflow on desktop, 390px and 360px, and in no-storage Chrome; no console/page errors or dialogs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import net from "node:net";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const puppeteer = require(process.env.PUPPETEER_CORE || "/workspace/lmweb-inputfix-scratch/node_modules/puppeteer-core");
const CHROME = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find((p) => fs.existsSync(p));
if (!CHROME) throw new Error("No Chromium binary found");
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (label, cond, extra = "") => { if (!cond) fails++; console.log(`${cond ? "✓" : "✗"} ${label}${extra ? " — " + extra : ""}`); };
const SHOTS = process.env.SHOTS_DIR || "/workspace/lmweb-img-stream-notes/shots";
fs.mkdirSync(SHOTS, { recursive: true });

function crc32(buf) { let c, crc = 0xffffffff; for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; } return (crc ^ 0xffffffff) >>> 0; }
function png(w, h, [r, g, b]) {
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = r ^ ((x >> 4) & 1 ? 30 : 0); raw[o + 1] = g; raw[o + 2] = b; }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const COLORS = { 1: [220, 40, 40], 2: [40, 190, 60], 3: [50, 80, 230], 9: [230, 180, 30] };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-stream-e2e-"));
const outDir = path.join(tmp, "output");
fs.mkdirSync(outDir); fs.mkdirSync(path.join(tmp, "temp"));
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "../..");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".mjs": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };
const siteServer = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const fp = path.join(ROOT, u.pathname === "/" ? "index.html" : u.pathname);
  if (!fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": MIME[path.extname(fp)] || "application/octet-stream", "Cache-Control": "no-store" });
  fs.createReadStream(fp).pipe(res);
});
await new Promise((r) => siteServer.listen(0, "127.0.0.1", r));
const sitePort = siteServer.address().port;
const SITE_URL = `http://127.0.0.1:${sitePort}/`;

// Timing: prompt containing "single" → one image; otherwise 3 images with gaps.
const GAP1 = 5000, GAP2 = 5000;
const jobs = new Map();
const histText = new Map();
const clients = new Map();
let seq = 0;
const frame = (obj) => { const p = Buffer.from(JSON.stringify(obj)); const l = p.length; let h; if (l < 126) h = Buffer.from([0x81, l]); else { h = Buffer.alloc(4); h[0] = 0x81; h[1] = 126; h.writeUInt16BE(l, 2); } return Buffer.concat([h, p]); };
const send = (cid, obj) => { for (const s of clients.get(cid) || []) try { s.write(frame(obj)); } catch {} };
const OBJ = {
  CheckpointLoaderSimple: { input: { required: { ckpt_name: [["dreamshaper_8.safetensors"]] } }, output: ["MODEL", "CLIP", "VAE"] },
  LoraLoader: { input: { required: { model: ["MODEL"], clip: ["CLIP"], lora_name: [["add_detail.safetensors"]], strength_model: ["FLOAT"], strength_clip: ["FLOAT"] } } },
  KSampler: { input: { required: { model: ["MODEL"], seed: ["INT", { default: 0 }], steps: ["INT", { default: 20 }], cfg: ["FLOAT", { default: 8 }], sampler_name: [["euler", "dpmpp_2m"]], scheduler: [["normal", "karras"]], positive: ["CONDITIONING"], negative: ["CONDITIONING"], latent_image: ["LATENT"], denoise: ["FLOAT", { default: 1 }] } } },
  CLIPTextEncode: { input: { required: { text: ["STRING", { multiline: true }], clip: ["CLIP"] } } },
  EmptyLatentImage: { input: { required: { width: ["INT", { default: 512 }], height: ["INT", { default: 512 }], batch_size: ["INT", { default: 1 }] } } },
  VAEDecode: { input: { required: { samples: ["LATENT"], vae: ["VAE"] } } },
  SaveImage: { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING", { default: "ComfyUI" }] } } },
};
const mock = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const json = (o) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(typeof o === "string" ? o : JSON.stringify(o)); };
  if (u.pathname === "/system_stats") return json({ system: { comfyui_version: "0.3.60" }, devices: [{ name: "MockGPU", type: "cuda", vram_total: 8e9, vram_free: 6e9 }] });
  if (u.pathname === "/object_info") return json(OBJ);
  if (u.pathname === "/queue" && req.method === "GET") return json({ queue_running: [...jobs.entries()].filter(([, j]) => !j.done).map(([id, j]) => [0, id, j.prompt, { client_id: j.cid }]), queue_pending: [] });
  if (u.pathname === "/prompt" && req.method === "POST") {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const j = JSON.parse(b); const pid = "e2e-" + (++seq);
      const single = JSON.stringify(j.prompt).includes("single");
      const job = { prompt: j.prompt, cid: j.client_id, done: false, stage: "start", single };
      jobs.set(pid, job);
      json({ prompt_id: pid, number: seq });
      run(pid, job).catch((e) => console.error(e));
    });
    return;
  }
  if (u.pathname.startsWith("/history/")) { const id = decodeURIComponent(u.pathname.slice(9)); return json(histText.has(id) ? `{"${id}": ${histText.get(id)}}` : "{}"); }
  if (u.pathname === "/history" && req.method === "GET") return json("{}");
  if (u.pathname === "/history" && req.method === "POST") { req.on("data", () => {}); req.on("end", () => json({})); return; }
  if (u.pathname === "/view") {
    const f = path.join(tmp, u.searchParams.get("type") || "output", path.basename(u.searchParams.get("filename") || ""));
    if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": "image/png" });
    return fs.createReadStream(f).pipe(res);
  }
  res.writeHead(404); res.end();
});
const img = (n, tag) => { const name = `e2e_${tag}_${n}.png`; fs.writeFileSync(path.join(outDir, name), png(768, 512, COLORS[n])); return name; };
const entry = (pid, cid, outs) => `{"prompt": [1, "${pid}", {}, {"client_id": "${cid}"}, []], "outputs": {${outs}}, "status": {"status_str": "success", "completed": true, "messages": [["execution_start", {"prompt_id": "${pid}"}], ["execution_success", {"prompt_id": "${pid}"}]]}}`;
const outJson = (names) => `{"images": [${names.map((f) => `{"filename": "${f}", "subfolder": "", "type": "output"}`).join(", ")}]}`;
async function run(pid, job) {
  const cid = job.cid, tag = pid;
  send(cid, { type: "execution_start", data: { prompt_id: pid } });
  send(cid, { type: "executing", data: { node: "3", prompt_id: pid } });
  for (let i = 1; i <= 4; i++) { await sleep(150); send(cid, { type: "progress", data: { value: i, max: 8, prompt_id: pid, node: "3" } }); }
  if (job.single) {
    const s = img(9, tag);
    send(cid, { type: "executed", data: { node: "9", output: JSON.parse(outJson([s])), prompt_id: pid } });
    histText.set(pid, entry(pid, cid, `"9": ${outJson([s])}`));
    job.done = true;
    send(cid, { type: "execution_success", data: { prompt_id: pid } });
    send(cid, { type: "executing", data: { node: null, prompt_id: pid } });
    return;
  }
  const a = img(1, tag);
  send(cid, { type: "executed", data: { node: "12", output: JSON.parse(outJson([a])), prompt_id: pid } });
  job.stage = "one";
  send(cid, { type: "executing", data: { node: "3", prompt_id: pid } });
  for (let i = 5; i <= 8; i++) { await sleep(GAP1 / 4); send(cid, { type: "progress", data: { value: i, max: 8, prompt_id: pid, node: "3" } }); }
  const b = img(2, tag), c = img(3, tag);
  send(cid, { type: "executed", data: { node: "5", output: JSON.parse(outJson([b, c])), prompt_id: pid } });
  job.stage = "three";
  await sleep(GAP2);
  histText.set(pid, entry(pid, cid, `"12": ${outJson([a])}, "5": ${outJson([b, c])}`));
  job.done = true; job.stage = "done";
  send(cid, { type: "execution_success", data: { prompt_id: pid } });
  send(cid, { type: "executing", data: { node: null, prompt_id: pid } });
}
mock.on("upgrade", (req, sock) => {
  const key = req.headers["sec-websocket-key"] || "";
  sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64") + "\r\n\r\n");
  const cid = new URL(req.url, "http://x").searchParams.get("clientId") || "x";
  if (!clients.has(cid)) clients.set(cid, new Set());
  clients.get(cid).add(sock);
  sock.on("data", () => {});
  sock.on("close", () => clients.get(cid)?.delete(sock));
  sock.on("error", () => clients.get(cid)?.delete(sock));
});
await new Promise((r) => mock.listen(0, "127.0.0.1", r));

const helperPort = await freePort();
const HELPER_URL = `http://127.0.0.1:${helperPort}`;
const TOKEN = "e2e-stream-token";
const cfgDir = path.join(tmp, "cfg"); fs.mkdirSync(cfgDir);
const cfgPath = path.join(cfgDir, "config.json");
fs.writeFileSync(cfgPath, JSON.stringify({ token: TOKEN, workspaceRoots: [cfgDir], browser: { enabled: false } }));
const helperProc = spawn(process.execPath, [path.join(ROOT, "agent-server/server.js"), "--port", String(helperPort), "--config", cfgPath, "--comfyui-url", `http://127.0.0.1:${mock.address().port}`, "--origin", `http://127.0.0.1:${sitePort}`, "--no-sillytavern"], { env: { ...process.env, LMW_VAULT_SCRYPT_N: "1024", LMW_VAULT_NO_DPAPI: "1" }, stdio: ["ignore", "pipe", "pipe"] });
let helperOut = "";
helperProc.stdout.on("data", (d) => (helperOut += d)); helperProc.stderr.on("data", (d) => (helperOut += d));
for (let i = 0; i < 100 && !/rig helper v/.test(helperOut); i++) await sleep(100);
if (!/rig helper v/.test(helperOut)) throw new Error("Helper failed to start: " + helperOut);

function installMockSupabase(page, { helperUrl, token, nullLS = false }) {
  return page.evaluateOnNewDocument(({ helperUrl, token, nullLS }) => {
    if (nullLS) {
      for (const k of ["localStorage", "sessionStorage"]) Object.defineProperty(window, k, { get() { throw new DOMException("The operation is insecure.", "SecurityError"); } });
    }
    const db = { user_settings: [{ user_id: "u1", server_url: helperUrl, api_token: token, agent_url: helperUrl, agent_token: token, default_model: "", comfy_prefs: {} }], conversations: [], messages: [], comfy_generations: [], comfy_workflows: [] };
    let sq = 1;
    const mkQuery = (table) => {
      const q = { _filters: [], _op: "select", _payload: null, _single: false, _order: null };
      const api = {
        select() { return api; }, insert(row) { q._op = "insert"; q._payload = Array.isArray(row) ? row : [row]; return api; },
        update(patch) { q._op = "update"; q._payload = patch; return api; }, upsert(row) { q._op = "upsert"; q._payload = Array.isArray(row) ? row : [row]; return api; },
        delete() { q._op = "delete"; return api; }, eq(col, val) { q._filters.push((r) => r[col] === val); return api; },
        in(col, vals) { q._filters.push((r) => vals.includes(r[col])); return api; }, order(col, opts) { q._order = { col, asc: opts?.ascending !== false }; return api; },
        limit() { return api; }, range() { return api; }, single() { q._single = true; return api; }, maybeSingle() { q._single = true; return api; },
        then(resolve, reject) {
          try {
            const arr = db[table] || (db[table] = []);
            let out;
            if (q._op === "insert") { const added = q._payload.map((r) => ({ id: r.id || (table + "-" + (sq++)), user_id: "u1", created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...r })); arr.push(...added); out = q._single ? added[0] : added; }
            else if (q._op === "upsert") { for (const r of q._payload) { const i = arr.findIndex((x) => (r.user_id && x.user_id === r.user_id) || (r.id && x.id === r.id)); if (i >= 0) Object.assign(arr[i], r); else arr.push({ user_id: "u1", ...r }); } out = q._single ? arr[0] : arr; }
            else if (q._op === "update") { const hits = arr.filter((r) => q._filters.every((f) => f(r))); hits.forEach((r) => Object.assign(r, q._payload)); out = q._single ? hits[0] : hits; }
            else if (q._op === "delete") { db[table] = arr.filter((r) => !q._filters.every((f) => f(r))); out = []; }
            else { let rows = arr.filter((r) => q._filters.every((f) => f(r))); if (q._order) rows = rows.slice().sort((a, b) => (a[q._order.col] > b[q._order.col] ? 1 : -1) * (q._order.asc ? 1 : -1)); out = q._single ? (rows[0] || null) : rows; }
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
    Object.defineProperty(window, "supabase", { configurable: true, get() { return { createClient: () => fakeClient }; }, set() {} });
  }, { helperUrl, token, nullLS });
}

const browser = await puppeteer.launch({ executablePath: CHROME, headless: "new", ignoreDefaultArgs: ["--hide-scrollbars"], args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-gpu"] });
const consoleErrors = [], pageErrors = [];
let nativeDialogs = 0;
function watchPage(page) {
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|Failed to load resource/.test(m.text())) consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("dialog", async (d) => { nativeDialogs++; await d.dismiss(); });
}
async function toImageMode(page) {
  await page.waitForSelector("#mode-btn", { timeout: 15000 });
  await page.click("#mode-btn");
  await page.waitForSelector("#mode-opt-comfy", { timeout: 5000 });
  await page.click("#mode-opt-comfy");
  await page.waitForFunction(() => !!document.querySelector("#comfy-strip .cf-chip"), { timeout: 15000 });
  await sleep(400);
}
async function submit(page, text) {
  await page.evaluate(() => { document.querySelector("#input").value = ""; });
  await page.type("#input", text);
  await page.click("#send");
}
// Card state of the newest card.
const cardState = (page) => page.evaluate(async () => {
  const cards = [...document.querySelectorAll(".cf-card")];
  const card = cards[cards.length - 1];
  if (!card) return null;
  const live = card.querySelector(".cf-live");
  const prog = card.querySelector(".cf-prog");
  const strip = card.querySelector(".cf-images");
  const figs = [...card.querySelectorAll(".cf-images .cf-fig")];
  const colors = [];
  for (const f of figs) {
    const im = f.querySelector("img");
    let c = null;
    if (im && im.naturalWidth) {
      try { const cv = document.createElement("canvas"); cv.width = 1; cv.height = 1; const cx = cv.getContext("2d"); cx.drawImage(im, im.naturalWidth / 2, im.naturalHeight / 2, 1, 1, 0, 0, 1, 1); c = [...cx.getImageData(0, 0, 1, 1).data.slice(0, 3)]; } catch (e) { c = "err"; }
    }
    const r = f.getBoundingClientRect();
    colors.push({ c, w: Math.round(r.width), h: Math.round(r.height), loaded: !!(im && im.naturalWidth) });
  }
  const name = (c) => { if (!Array.isArray(c)) return c; const [r, g, b] = c; if (r > 150 && g < 110 && b < 110) return "img1"; if (g > 140 && r < 110) return "img2"; if (b > 150 && r < 120) return "img3"; if (r > 150 && g > 120 && b < 110) return "single"; return c.join(","); };
  const cs = strip ? getComputedStyle(strip) : null;
  return {
    status: card.dataset.status,
    running: !!live,
    progBottom: prog ? prog.getBoundingClientRect().bottom : null,
    liveBottom: live ? live.getBoundingClientRect().bottom : null,
    stripTop: strip ? strip.getBoundingClientRect().top : null,
    firstImgTop: figs[0] ? figs[0].getBoundingClientRect().top : null,
    n: figs.length,
    order: colors.map((x) => name(x.c)),
    sizes: colors.map((x) => [x.w, x.h]),
    loaded: colors.every((x) => x.loaded),
    strip: strip ? { cls: strip.className, scrollWidth: strip.scrollWidth, clientWidth: strip.clientWidth, overflowX: cs.overflowX, display: cs.display, wrap: cs.flexWrap } : null,
    overflowDoc: document.documentElement.scrollWidth - window.innerWidth,
    overflowBody: document.body.scrollWidth - window.innerWidth,
  };
});
const waitCard = async (page, fn, ms = 15000) => { const t0 = Date.now(); let s = null; while (Date.now() - t0 < ms) { s = await cardState(page); if (s && (await fn(s))) return s; await sleep(150); } return s; };

async function scenario(label, viewport, nullLS) {
  const page = await browser.newPage();
  await page.setViewport(viewport);
  watchPage(page);
  await installMockSupabase(page, { helperUrl: HELPER_URL, token: TOKEN, nullLS });
  await page.goto(SITE_URL, { waitUntil: "networkidle2" });
  await toImageMode(page);
  const tag = label.replace(/[^a-z0-9]+/gi, "-").toLowerCase();

  // Single image reference size
  await submit(page, "single image please");
  const single = await waitCard(page, (s) => s.status === "done" && s.n === 1 && s.loaded, 20000);
  check(`${label}: single image finishes`, single && single.n === 1 && single.status === "done", JSON.stringify(single && { status: single.status, n: single.n }));
  check(`${label}: one image has no sideways strip`, single && single.strip && !/cf-strip/.test(single.strip.cls) && single.strip.scrollWidth <= single.strip.clientWidth + 1, JSON.stringify(single?.strip));
  const singleSize = single?.sizes?.[0] || [0, 0];

  // Multi-image run
  await submit(page, "three images in stages");
  if (process.env.DBG) for (let k = 0; k < 16; k++) { await sleep(1000); const s = await cardState(page); console.log(k, JSON.stringify({ st: s.status, run: s.running, n: s.n, order: s.order }), [...jobs.values()].map((j) => j.stage + (j.done ? "/done" : "")).join(",")); }
  const scrollToCard = () => page.evaluate(() => { const cards = [...document.querySelectorAll(".cf-card")]; cards[cards.length - 1]?.scrollIntoView({ block: "center" }); }).catch(() => {});
  await scrollToCard();
  const mid1 = await waitCard(page, async (s) => { await scrollToCard(); return s.running && s.n >= 1 && s.loaded; }, 15000);
  if (process.env.DBG) console.log(await page.evaluate(() => [...document.querySelectorAll(".cf-card")].map((c) => c.dataset.status + ":" + c.querySelectorAll(".cf-fig").length + ":" + !!c.querySelector(".cf-live")).join(" | ")), [...jobs.values()].map((j) => j.stage + (j.done ? "/done" : "")).join(","));
  check(`${label}: mid-run image 1 appears while the workflow is still running`, mid1 && mid1.running && mid1.n === 1 && mid1.order[0] === "img1", JSON.stringify(mid1 && { status: mid1.status, n: mid1.n, order: mid1.order }));
  check(`${label}: progress bar is above the image (progressRect.bottom <= imgRect.top)`, mid1 && mid1.progBottom != null && mid1.firstImgTop != null && mid1.progBottom <= mid1.firstImgTop + 0.5, JSON.stringify(mid1 && { progBottom: mid1.progBottom, imgTop: mid1.firstImgTop }));
  if (viewport.width > 1000) await scrollToCard(); await sleep(150); await page.screenshot({ path: path.join(SHOTS, `${tag}-midrun-progress-above.png`) }); if (tag === "desktop") await page.screenshot({ path: path.join(SHOTS, "midrun-desktop.png") });
  const mid3 = await waitCard(page, async (s) => { await scrollToCard(); return s.running && s.n >= 3 && s.loaded; }, 15000);
  check(`${label}: images 2 and 3 appear while still running, in first-produced order`, mid3 && mid3.running && mid3.n === 3 && mid3.order.join(",") === "img1,img2,img3", JSON.stringify(mid3 && { status: mid3.status, n: mid3.n, order: mid3.order }));
  check(`${label}: progress stays above the strip with 3 images`, mid3 && mid3.progBottom <= mid3.firstImgTop + 0.5);
  const done = await waitCard(page, async (s) => { await scrollToCard(); return !s.running && s.status === "done" && s.n === 3 && s.loaded; }, 20000);
  check(`${label}: finished — progress cleared, 3 images kept in first-produced order`, done && !done.running && done.order.join(",") === "img1,img2,img3", JSON.stringify(done && { status: done.status, order: done.order }));
  check(`${label}: several images are in a sideways-scrolling strip`, done?.strip && /cf-strip/.test(done.strip.cls) && done.strip.scrollWidth > done.strip.clientWidth && ["auto", "scroll"].includes(done.strip.overflowX) && done.strip.display === "flex" && done.strip.wrap === "nowrap", JSON.stringify(done?.strip));
  const sz = done?.sizes || [];
  check(`${label}: each preview keeps the single-image size (${singleSize.join("×")})`, sz.length === 3 && sz.every(([w, h]) => Math.abs(w - singleSize[0]) <= 2 && Math.abs(h - singleSize[1]) <= 2), JSON.stringify(sz));
  check(`${label}: zero document horizontal overflow`, done && done.overflowDoc <= 0 && done.overflowBody <= 0, JSON.stringify(done && { doc: done.overflowDoc, body: done.overflowBody }));
  const acts = await page.evaluate(() => { const cards = [...document.querySelectorAll(".cf-card")]; const c = cards[cards.length - 1]; return [...c.querySelectorAll(".cf-acts [data-a]")].map((b) => b.dataset.a); });
  check(`${label}: finished card keeps Reuse settings and actions`, acts.includes("reuse"), acts.join(","));
  await page.evaluate(() => { const cards = [...document.querySelectorAll(".cf-card")]; cards[cards.length - 1].scrollIntoView({ block: "center" }); });
  await sleep(200);
  await page.screenshot({ path: path.join(SHOTS, `${tag}-done-strip.png`) });
  if (tag === "mobile-390") await page.screenshot({ path: path.join(SHOTS, "multi-mobile-390.png") });
  await page.close();
}

try {
  await scenario("Desktop", { width: 1280, height: 860 }, false);
  await scenario("Mobile 390", { width: 390, height: 844, isMobile: true, hasTouch: true }, false);
  await scenario("Mobile 360", { width: 360, height: 780, isMobile: true, hasTouch: true }, false);
  await scenario("No-storage Chrome", { width: 390, height: 844, isMobile: true, hasTouch: true }, true);
} catch (e) { check("e2e crashed", false, e.stack || String(e)); }
check("zero console errors", consoleErrors.length === 0, consoleErrors.slice(0, 5).join(" | "));
check("zero page errors", pageErrors.length === 0, pageErrors.slice(0, 5).join(" | "));
check("zero native dialogs", nativeDialogs === 0, String(nativeDialogs));
await browser.close();
helperProc.kill(); siteServer.close(); mock.close();
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
