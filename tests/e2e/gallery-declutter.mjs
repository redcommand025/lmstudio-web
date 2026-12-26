// v2.0.6 Gallery declutter e2e (self-contained: own static server, mock ComfyUI, rig helper, mock Supabase).
// Checks desktop 1280x800, mobile 390x844, mobile 360x780 and no-storage Chrome:
// filters panel closed by default, Filters toggles it, active-filter badge, search / media / favorites /
// select / lightbox still work, no horizontal overflow, compact header.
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
const puppeteer = require(process.env.PUPPETEER_PATH || "/workspace/lmweb-inputfix-scratch/node_modules/puppeteer-core");
const CHROME = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find((p) => fs.existsSync(p));
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0, checks = 0;
const check = (label, cond, extra = "") => { checks++; if (!cond) fails++; console.log((cond ? "✓ " : "✗ ") + label + (extra ? " — " + extra : "")); };

function crc32(buf) { let c, crc = 0xffffffff; for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; } return (crc ^ 0xffffffff) >>> 0; }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); }
function png(w, h, seed) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = (x + seed * 30) % 256; raw[o + 1] = (y * 2 + seed * 50) % 256; raw[o + 2] = (x + y + seed * 20) % 256; } }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-galdeclutter-"));
const pngs = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => png(128, 128, i));
pngs.forEach((b, i) => fs.writeFileSync(path.join(tmp, "img_" + i + ".png"), b));

const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".mjs": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };
const site = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const fp = path.join(ROOT, u.pathname === "/" ? "index.html" : decodeURIComponent(u.pathname));
  if (!fp.startsWith(ROOT) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": MIME[path.extname(fp)] || "application/octet-stream", "Cache-Control": "no-store" });
  fs.createReadStream(fp).pipe(res);
});
await new Promise((r) => site.listen(0, "127.0.0.1", r));
const sitePort = site.address().port;

const comfy = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  res.setHeader("Access-Control-Allow-Origin", "*"); res.setHeader("Access-Control-Allow-Headers", "*");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  const json = (o) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
  if (u.pathname === "/system_stats") return json({ system: { comfyui_version: "0.3.25" }, devices: [{ name: "MockGPU", type: "cuda", vram_total: 24e9, vram_free: 20e9 }] });
  if (u.pathname === "/queue") return json({ queue_running: [], queue_pending: [] });
  if (u.pathname === "/history") return json({});
  if (u.pathname === "/object_info") return json({ CheckpointLoaderSimple: { input: { required: { ckpt_name: [["dreamshaper_8.safetensors", "juggernautXL_v9.safetensors"]] } } }, KSampler: { input: { required: { sampler_name: [["euler"]], scheduler: [["normal"]] } } } });
  if (u.pathname === "/view") {
    const m = (u.searchParams.get("filename") || "").match(/img_(\d+)/);
    res.writeHead(200, { "Content-Type": "image/png" }); return res.end(pngs[m ? Number(m[1]) % 8 : 0]);
  }
  res.writeHead(404); res.end();
});
comfy.on("upgrade", (req, sock) => {
  const accept = crypto.createHash("sha1").update((req.headers["sec-websocket-key"] || "") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
  sock.on("error", () => {});
});
await new Promise((r) => comfy.listen(0, "127.0.0.1", r));
const comfyPort = comfy.address().port;

const helperPort = await freePort();
const TOKEN = "declutter-token";
const cfg = path.join(tmp, "config.json");
fs.writeFileSync(cfg, JSON.stringify({ token: TOKEN, workspaceRoots: [tmp], browser: { enabled: false } }));
const helper = spawn(process.execPath, [path.join(ROOT, "agent-server/server.js"), "--port", String(helperPort), "--config", cfg, "--comfyui-url", "http://127.0.0.1:" + comfyPort, "--origin", "http://127.0.0.1:" + sitePort], { env: { ...process.env, LMW_VAULT_SCRYPT_N: "1024", LMW_VAULT_NO_DPAPI: "1" }, stdio: ["ignore", "pipe", "pipe"] });
let hout = ""; helper.stdout.on("data", (d) => (hout += d)); helper.stderr.on("data", (d) => (hout += d));
for (let i = 0; i < 100 && !/rig helper v/.test(hout); i++) await sleep(100);
if (!/rig helper v/.test(hout)) throw new Error("helper failed: " + hout);

const now = Date.now();
const iso = (h) => new Date(now - h * 3600e3).toISOString();
const convs = [
  { id: "c-img", user_id: "u1", title: "Neon city", mode: "comfy", created_at: iso(80), updated_at: iso(1) },
  { id: "c-vid", user_id: "u1", title: "Ocean clips", mode: "video", created_at: iso(80), updated_at: iso(1) },
  { id: "c-mus", user_id: "u1", title: "Synth songs", mode: "music", created_at: iso(80), updated_at: iso(1) },
];
const gens = [];
let k = 0;
const add = (conv, h, params, images, extra = {}) => { const t = iso(h); gens.push({ id: "g" + String(++k).padStart(3, "0"), user_id: "u1", conversation_id: conv, client_id: "x", status: "done", created_at: t, updated_at: t, params, images, favorited: false, ...extra }); };
const prompts = ["neon city street in the rain", "portrait of a fox astronaut", "misty forest at dawn", "cozy cabin in snow", "watercolor lighthouse", "retro diner at night", "mountain lake reflection", "cat on a windowsill"];
for (let i = 0; i < 9; i++) add("c-img", i * 1.3, { positive: prompts[i % 8], ckpt: i % 2 ? "dreamshaper_8.safetensors" : "juggernautXL_v9.safetensors" }, [{ filename: "img_" + (i % 8) + ".png", subfolder: "", type: "output" }], { thumb: "data:image/png;base64," + pngs[i % 8].toString("base64"), favorited: i === 1 || i === 5 });
add("c-img", 2.2, { positive: "four seasons, one tree", ckpt: "dreamshaper_8.safetensors" }, [0, 1, 2, 3].map((j) => ({ filename: "img_" + j + ".png", subfolder: "", type: "output" })), { thumb: "data:image/png;base64," + pngs[3].toString("base64") });
for (let i = 0; i < 3; i++) add("c-vid", 3 + i * 5, { positive: ["ocean waves at sunset", "drone flight over canyon", "city timelapse"][i], media: "video" }, [{ filename: "clip_" + i + ".mp4", subfolder: "", type: "output" }]);
for (let i = 0; i < 3; i++) add("c-mus", 4 + i * 6, { positive: ["dreamy synthwave", "acoustic folk ballad", "lofi hip hop beat"][i], media: "music", seconds: [120, 90, 60][i] }, [{ filename: "song_" + i + ".mp3", subfolder: "", type: "output" }], { favorited: i === 2 });
for (let i = 0; i < 4; i++) add("c-img", 26 + i * 2, { positive: prompts[(i + 3) % 8], ckpt: "juggernautXL_v9.safetensors" }, [{ filename: "img_" + ((i + 4) % 8) + ".png", subfolder: "", type: "output" }], { thumb: "data:image/png;base64," + pngs[(i + 4) % 8].toString("base64") });

const browser = await puppeteer.launch({ executablePath: CHROME, headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-gpu"] });

async function scenario(label, vp, mobile, noStorage) {
  console.log("\n== " + label + " ==");
  const page = await browser.newPage();
  const errors = [];
  let dialogs = 0;
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("dialog", async (d) => { dialogs++; await d.dismiss(); });
  await page.setViewport({ width: vp[0], height: vp[1], isMobile: !!mobile, hasTouch: !!mobile, deviceScaleFactor: mobile ? 2 : 1 });
  await page.evaluateOnNewDocument(({ helperUrl, token, convs, gens, noStorage }) => {
    if (noStorage) for (const key of ["localStorage", "sessionStorage"]) Object.defineProperty(window, key, { get() { throw new DOMException("The operation is insecure.", "SecurityError"); } });
    const db = { user_settings: [{ user_id: "u1", server_url: helperUrl, api_token: token, agent_url: helperUrl, agent_token: token, default_model: "", comfy_prefs: { galleryTab: "gallery" } }], conversations: convs, messages: [], comfy_generations: gens, comfy_workflows: [] };
    let seq = 1;
    const mk = (table) => {
      const q = { f: [], op: "select", p: null, single: false, order: null, range: null };
      const api = {
        select() { return api; }, insert(r) { q.op = "insert"; q.p = Array.isArray(r) ? r : [r]; return api; },
        update(r) { q.op = "update"; q.p = r; return api; }, upsert(r) { q.op = "upsert"; q.p = Array.isArray(r) ? r : [r]; return api; },
        delete() { q.op = "delete"; return api; }, eq(c, v) { q.f.push((r) => r[c] === v); return api; }, neq(c, v) { q.f.push((r) => r[c] !== v); return api; },
        in(c, vs) { q.f.push((r) => vs.includes(r[c])); return api; }, is(c, v) { q.f.push((r) => (r[c] ?? null) === v); return api; }, not(c, o, v) { q.f.push((r) => (r[c] ?? null) !== v); return api; },
        ilike() { return api; }, or() { return api; }, gt() { return api; }, lt() { return api; }, gte() { return api; }, lte() { return api; }, contains() { return api; },
        filter(col, op, val) {
          const get = (r) => col.split(/->>|->/).reduce((o, kk) => (o == null ? o : o[kk]), r);
          if (op === "eq") q.f.push((r) => String(get(r) ?? "") === String(val));
          else if (op === "ilike") { const n = String(val).replace(/%/g, "").toLowerCase(); q.f.push((r) => String(get(r) ?? "").toLowerCase().includes(n)); }
          return api;
        },
        order(c, o) { q.order = { c, asc: o?.ascending !== false }; return api; }, range(a, b) { q.range = [a, b]; return api; }, limit(n) { q.range = [0, n - 1]; return api; },
        single() { q.single = true; return api; }, maybeSingle() { q.single = true; return api; },
        then(res) {
          const arr = db[table] || (db[table] = []);
          let out;
          if (q.op === "insert") { const a = q.p.map((r) => ({ id: r.id || table + "-" + seq++, user_id: "u1", created_at: new Date().toISOString(), ...r })); arr.push(...a); out = q.single ? a[0] : a; }
          else if (q.op === "update") { const h = arr.filter((r) => q.f.every((f) => f(r))); h.forEach((r) => Object.assign(r, q.p)); out = q.single ? h[0] : h; }
          else if (q.op === "delete") { db[table] = arr.filter((r) => !q.f.every((f) => f(r))); out = []; }
          else { let rows = arr.filter((r) => q.f.every((f) => f(r))); if (q.order) rows = rows.slice().sort((a, b) => (a[q.order.c] > b[q.order.c] ? 1 : -1) * (q.order.asc ? 1 : -1)); if (q.range) rows = rows.slice(q.range[0], q.range[1] + 1); out = q.single ? rows[0] || null : rows; }
          res({ data: out == null ? out : JSON.parse(JSON.stringify(out)), error: null });
        },
      };
      return api;
    };
    const client = {
      auth: {
        async getSession() { return { data: { session: { user: { id: "u1", email: "test@example.com" }, access_token: "fake" } }, error: null }; },
        onAuthStateChange(cb) { setTimeout(() => cb("SIGNED_IN", { user: { id: "u1", email: "test@example.com" } }), 10); return { data: { subscription: { unsubscribe() {} } } }; },
        async signOut() { return { error: null }; },
      },
      from: mk,
      channel() { const ch = { on() { return ch; }, subscribe() { return ch; }, unsubscribe() {} }; return ch; },
      removeChannel() {},
      rpc: async () => ({ data: null, error: null }),
    };
    Object.defineProperty(window, "supabase", { configurable: true, get() { return { createClient: () => client }; }, set() {} });
  }, { helperUrl: "http://127.0.0.1:" + helperPort, token: TOKEN, convs, gens, noStorage: !!noStorage });

  await page.goto("http://127.0.0.1:" + sitePort + "/", { waitUntil: "networkidle2" });
  await sleep(800);
  if (!(await page.evaluate(() => document.body.classList.contains("mode-comfy")))) {
    await page.click("#mode-btn"); await page.waitForSelector("#mode-opt-comfy"); await page.click("#mode-opt-comfy"); await sleep(600);
  }
  if (mobile && !(await page.$eval("#sidebar", (el) => el.classList.contains("open")))) { await page.click("#open-sidebar"); await sleep(500); }
  if (!(await page.evaluate(() => document.body.classList.contains("gallery-on")))) { await page.click("#side-tab-gallery"); await sleep(500); }
  await page.click('#gallery-media button[data-gm="all"]');
  await page.waitForSelector("#gallery-list .gal-tile", { timeout: 10000 });
  await sleep(1200);

  const vis = (sel) => page.$eval(sel, (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.display !== "none" && cs.visibility !== "hidden"; }).catch(() => false);
  const tiles = () => page.$$eval("#gallery-list .gal-tile", (els) => els.length);

  check(label + ": gallery tab is open", await page.evaluate(() => document.body.classList.contains("gallery-on")));
  check(label + ": Filters panel is closed by default", !(await vis("#gallery-filter-panel")) && (await page.$eval("#gallery-filters-btn", (b) => b.getAttribute("aria-expanded"))) === "false");
  check(label + ": scope / model / sort selects are hidden while closed", !(await vis("#gallery-scope")) && !(await vis("#gallery-ckpt")) && !(await vis("#gallery-sort")));
  check(label + ": no active-filter badge by default", !(await vis("#gallery-filters-n")));
  const ids = await page.evaluate(() => ["gallery-scope", "gallery-ckpt", "gallery-sort", "gallery-fav", "gallery-select", "gallery-search", "gallery-media", "gallery-bulk", "gallery-note", "gallery-list", "gallery-filters-btn"].filter((id) => !document.getElementById(id)));
  check(label + ": all gallery control IDs still exist", ids.length === 0, ids.join(","));
  check(label + ": search, Filters, ★ and Select share one row", await page.evaluate(() => {
    const ys = ["#gallery-search", "#gallery-filters-btn", "#gallery-fav", "#gallery-select"].map((s) => Math.round(document.querySelector(s).getBoundingClientRect().top));
    return Math.max(...ys) - Math.min(...ys) <= 2;
  }));
  check(label + ": '+ New …' button is hidden while the Gallery tab is open", !(await vis("#new-chat")));
  const m = await page.evaluate(() => {
    const tools = document.querySelector("#gallery-tools").getBoundingClientRect();
    const first = document.querySelector("#gallery-list .gal-tile").getBoundingClientRect();
    const sb = document.querySelector("#sidebar");
    return { toolsH: Math.round(tools.height), firstTop: Math.round(first.top), docOverflow: document.documentElement.scrollWidth > innerWidth, sideOverflow: sb.scrollWidth > sb.clientWidth + 1, tiles: document.querySelectorAll("#gallery-list .gal-tile").length };
  });
  check(label + ": header is compact (tools ≤ " + (mobile ? 96 : 84) + "px)", m.toolsH <= (mobile ? 96 : 84), "tools " + m.toolsH + "px, first tile at " + m.firstTop + "px");
  check(label + ": first thumbnail starts high on screen", m.firstTop <= (mobile ? 250 : 230), m.firstTop + "px");
  check(label + ": no horizontal overflow (page or sidebar)", !m.docOverflow && !m.sideOverflow, JSON.stringify(m));
  check(label + ": mixed media tiles are listed", m.tiles >= 20, m.tiles + " tiles");
  check(label + ": audio tile shows one small duration badge", await page.evaluate(() => { const t = document.querySelector("#gallery-list .gal-tile.is-audio"); return !!t && t.querySelectorAll(".gal-corner").length === 1 && !t.querySelector(".gal-tile-badge") && parseFloat(getComputedStyle(t.querySelector(".gal-corner")).fontSize) <= 11; }));

  // Filters toggle
  await page.click("#gallery-filters-btn"); await sleep(250);
  check(label + ": Filters opens the panel with scope / model / sort", (await vis("#gallery-filter-panel")) && (await vis("#gallery-scope")) && (await vis("#gallery-ckpt")) && (await vis("#gallery-sort")) && (await page.$eval("#gallery-filters-btn", (b) => b.getAttribute("aria-expanded"))) === "true");
  check(label + ": open panel causes no horizontal overflow", await page.evaluate(() => { const sb = document.querySelector("#sidebar"); return document.documentElement.scrollWidth <= innerWidth && sb.scrollWidth <= sb.clientWidth + 1; }));
  await page.select("#gallery-sort", "oldest"); await sleep(700);
  check(label + ": changing sort shows the active-filter badge (1)", (await vis("#gallery-filters-n")) && (await page.$eval("#gallery-filters-n", (b) => b.textContent.trim())) === "1");
  await page.select("#gallery-scope", "current"); await sleep(700);
  const badge2 = await page.$eval("#gallery-filters-n", (b) => b.textContent.trim());
  check(label + ": adding chat scope raises the badge to 2", badge2 === "2", badge2);
  await page.select("#gallery-scope", "all"); await page.select("#gallery-sort", "newest"); await sleep(700);
  check(label + ": resetting filters clears the badge", !(await vis("#gallery-filters-n")));
  const ckpts = await page.$$eval("#gallery-ckpt option", (os) => os.map((o) => o.value));
  check(label + ": model filter lists checkpoints", ckpts.includes("dreamshaper_8.safetensors"), ckpts.join(","));
  await page.select("#gallery-ckpt", "dreamshaper_8.safetensors"); await sleep(800);
  const modelTiles = await tiles();
  check(label + ": model filter narrows the grid and badges Filters", modelTiles > 0 && modelTiles < m.tiles && (await page.$eval("#gallery-filters-n", (b) => b.textContent.trim())) === "1", modelTiles + " tiles");
  await page.select("#gallery-ckpt", ""); await sleep(700);
  await page.click("#gallery-filters-btn"); await sleep(250);
  check(label + ": Filters closes the panel again", !(await vis("#gallery-filter-panel")));

  // Favorites
  await page.click("#gallery-fav"); await sleep(800);
  const favTiles = await tiles();
  check(label + ": ★ shows favorites only and badges Filters", favTiles > 0 && favTiles < m.tiles && (await page.$eval("#gallery-filters-n", (b) => b.textContent.trim())) === "1", favTiles + " tiles");
  await page.click("#gallery-fav"); await sleep(800);

  // Search
  await page.type("#gallery-search", "fox astronaut"); await sleep(900);
  const sTiles = await tiles();
  check(label + ": search narrows to matching prompts", sTiles >= 1 && sTiles < m.tiles, sTiles + " tiles");
  await page.$eval("#gallery-search", (el) => { el.value = ""; el.dispatchEvent(new Event("input", { bubbles: true })); }); await sleep(900);
  check(label + ": clearing search restores the grid", (await tiles()) === m.tiles, (await tiles()) + " tiles");

  // Media tabs
  await page.click('#gallery-media button[data-gm="music"]'); await sleep(700);
  const mus = await page.evaluate(() => ({ all: document.querySelectorAll("#gallery-list .gal-tile").length, aud: document.querySelectorAll("#gallery-list .gal-tile.is-audio").length }));
  check(label + ": Music tab shows only songs", mus.all > 0 && mus.all === mus.aud, JSON.stringify(mus));
  await page.click('#gallery-media button[data-gm="video"]'); await sleep(700);
  const vid = await page.evaluate(() => ({ all: document.querySelectorAll("#gallery-list .gal-tile").length, vid: document.querySelectorAll("#gallery-list .gal-tile.is-video").length, play: document.querySelectorAll("#gallery-list .gal-tile.is-video .gal-play-ic").length }));
  check(label + ": Videos tab shows only videos with a play badge", vid.all > 0 && vid.all === vid.vid && vid.play === vid.vid, JSON.stringify(vid));
  await page.click('#gallery-media button[data-gm="all"]'); await sleep(700);

  // Lightbox
  await page.click("#gallery-list .gal-tile:not(.is-audio):not(.is-video)"); await sleep(1200);
  const lb = await page.evaluate(() => { const el = document.querySelector(".cf-lightbox.gal-lb"); return el ? { text: el.textContent.replace(/\s+/g, " ").slice(0, 300), acts: el.querySelectorAll(".gal-lb-acts button, .gal-lb-acts a").length } : null; });
  check(label + ": tapping a tile opens the lightbox with actions", !!lb && lb.acts >= 3, lb ? lb.acts + " actions: " + lb.text.slice(0, 120) : "no lightbox");
  await page.keyboard.press("Escape"); await sleep(500);
  check(label + ": Escape closes the lightbox", !(await page.$(".cf-lightbox.gal-lb")));

  // Select / bulk
  await page.click("#gallery-select"); await sleep(400);
  check(label + ": Select shows the bulk bar and tile check marks", (await vis("#gallery-bulk")) && (await page.evaluate(() => document.body.classList.contains("gal-selecting"))));
  await page.click("#gallery-list .gal-tile"); await sleep(300);
  check(label + ": tapping a tile in Select mode selects it", (await page.$eval("#gallery-bulk-n", (b) => b.textContent)).startsWith("1 "), await page.$eval("#gallery-bulk-n", (b) => b.textContent));
  check(label + ": selecting does not open the lightbox", !(await page.$(".cf-lightbox.gal-lb")));
  await page.click('#gallery-bulk [data-g="cancel"]'); await sleep(400);
  check(label + ": Cancel leaves Select mode", !(await vis("#gallery-bulk")));

  // Back to Chats: the New button returns
  await page.click("#side-tab-chats"); await sleep(400);
  check(label + ": New button returns on the Chats tab", await vis("#new-chat"));
  check(label + ": no page errors", errors.length === 0, errors.join(" | "));
  check(label + ": no native dialogs", dialogs === 0);
  await page.close();
}

try {
  await scenario("Desktop 1280x800", [1280, 800], false, false);
  await scenario("Mobile 390x844", [390, 844], true, false);
  await scenario("Mobile 360x780", [360, 780], true, false);
  await scenario("No-storage Chrome 1280x800", [1280, 800], false, true);
} catch (e) { fails++; console.log("✗ exception", e); }
console.log("\n" + (fails ? "FAILED " + fails + " of " + checks : "ALL PASS (" + checks + " checks)"));
await browser.close();
helper.kill(); site.close(); comfy.close();
process.exit(fails ? 1 : 0);
