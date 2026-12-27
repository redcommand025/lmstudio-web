// Self-contained headless Chromium e2e test for inline grabbed images in Chat replies (v2.3.0).
// Covers: Desktop (1280x800), Mobile 390px, Mobile 360px, and No-Storage Chrome.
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

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const NOTES_DIR = process.env.LMW_E2E_SHOTS || "/workspace/lmweb-inline-grabbed-imgs-notes";
fs.mkdirSync(NOTES_DIR, { recursive: true });

let fails = 0;
const check = (label, cond, extra = "") => {
  if (!cond) fails++;
  console.log(`${cond ? "✓" : "✗"} ${label}${extra ? " — " + extra : ""}`);
};

// Build a clean colorful gradient PNG for crisp screenshots
function makeGradientPng(w, h, c1, c2) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([t, data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    const ty = y / Math.max(1, h - 1);
    for (let x = 0; x < w; x++) {
      const tx = x / Math.max(1, w - 1);
      const t = (tx * 0.6 + ty * 0.4);
      raw[row + 1 + x * 3] = Math.round(c1[0] * (1 - t) + c2[0] * t);
      raw[row + 1 + x * 3 + 1] = Math.round(c1[1] * (1 - t) + c2[1] * t);
      raw[row + 1 + x * 3 + 2] = Math.round(c1[2] * (1 - t) + c2[2] * t);
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const imgSunset = makeGradientPng(320, 240, [250, 110, 80], [95, 55, 220]);
const imgForest = makeGradientPng(320, 240, [30, 190, 140], [20, 75, 130]);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-chatrefs-e2e-"));
const cfgDir = path.join(tmp, "helper-cfg");
fs.mkdirSync(cfgDir, { recursive: true });

// 1. Static site server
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

// 2. Mock web & image server
const webServer = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const base = `http://127.0.0.1:${webServer.address().port}`;
  if (u.pathname === "/search") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      results: [{ title: "Mood Board Gallery", url: base + "/gallery", content: "Curated sunset and emerald forest concept art." }],
    }));
  }
  if (u.pathname === "/gallery") {
    res.writeHead(200, { "Content-Type": "text/html" });
    return res.end(`<html><head><title>Mood Board Gallery</title></head><body><h1>Concept Art</h1><p>Vibrant lighting references.</p><img src="/img/sunset.png" alt="Synthwave Sunset" width="320" height="240"><img src="/img/forest.png" alt="Emerald Forest" width="320" height="240"></body></html>`);
  }
  if (u.pathname === "/img/sunset.png") { res.writeHead(200, { "Content-Type": "image/png" }); return res.end(imgSunset); }
  if (u.pathname === "/img/forest.png") { res.writeHead(200, { "Content-Type": "image/png" }); return res.end(imgForest); }
  res.writeHead(404); res.end();
});
await new Promise((r) => webServer.listen(0, "127.0.0.1", r));
const webBase = `http://127.0.0.1:${webServer.address().port}`;

// 3. Mock LM Studio server
const lmChatCalls = [];
const lmServer = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname === "/api/v1/models" || u.pathname === "/api/v0/models" || u.pathname === "/v1/models") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      data: [{ id: "mock-vision-7b", object: "model" }],
      models: [{ key: "mock-vision-7b", display_name: "Mock Vision 7B", max_context_length: 8192, capabilities: { trained_for_tool_use: true, vision: true }, loaded_instances: [{ id: "inst1", config: { context_length: 8192 } }] }],
    }));
  }
  if (u.pathname === "/v1/chat/completions") {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      lmChatCalls.push(body);
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const sse = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      const lastMsg = body.messages[body.messages.length - 1];
      const userText = typeof lastMsg?.content === "string" ? lastMsg.content : (Array.isArray(lastMsg?.content) ? lastMsg.content.find((p) => p.type === "text")?.text || "" : "");

      // Decide from the latest user prompt in this request; a tool round is detected by a tool result after it.
      const msgs = body.messages;
      let lastUserIdx = -1;
      for (let i = msgs.length - 1; i >= 0; i--) { if (msgs[i].role === "user" && typeof msgs[i].content === "string" && !msgs[i].content.startsWith("<tool_result")) { lastUserIdx = i; break; } }
      let prompt = lastUserIdx >= 0 ? msgs[lastUserIdx].content : "";
      for (let i = msgs.length - 1; i > lastUserIdx; i--) { const c = msgs[i].content; if (msgs[i].role === "user" && Array.isArray(c)) { const tx = c.find((p) => p.type === "text")?.text || ""; if (!/^Attached reference image/i.test(tx)) { prompt = tx; break; } } }
      const afterTool = msgs.slice(lastUserIdx + 1).some((m) => m.role === "tool" || (typeof m.content === "string" && m.content.startsWith("<tool_result")) || (m.role === "user" && Array.isArray(m.content) && /^Attached reference image/i.test(m.content.find((p) => p.type === "text")?.text || "")));
      const call = (id, args) => sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: "function", function: { name: "grab_image", arguments: JSON.stringify(args) } }] } }] });
      if (/give me images/i.test(prompt)) {
        if (!afterTool) call("call_show", { urls: [webBase + "/img/sunset.png", webBase + "/img/forest.png", webBase + "/img/sunset.png?v=2"], caption: "Anthropomorphic Vaporeon", page_url: webBase + "/gallery", show_in_chat: true });
        else sse({ choices: [{ delta: { content: "Here are some images of anthropomorphic Vaporeons I found for you." } }] });
      } else if (/gather references/i.test(prompt)) {
        if (!afterTool) call("call_ref", { url: webBase + "/img/forest.png?v=ref", caption: "Background reference" });
        else sse({ choices: [{ delta: { content: "I gathered a background reference; it is in the References button." } }] });
      } else if (/show ref_1/i.test(prompt)) {
        if (!afterTool) call("call_promote", { ref_ids: ["ref_1"], show_in_chat: true });
        else sse({ choices: [{ delta: { content: "Here is ref_1 again, shown in the chat." } }] });
      } else {
        sse({ choices: [{ delta: { content: "Okay." } }] });
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
    return;
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => lmServer.listen(0, "127.0.0.1", r));
const lmPort = lmServer.address().port;

// 4. Real Rig Helper server
const helperPort = await freePort();
const HELPER_URL = `http://127.0.0.1:${helperPort}`;
const TOKEN = "e2e-chatrefs-token-123";
const cfgPath = path.join(cfgDir, "config.json");
fs.writeFileSync(cfgPath, JSON.stringify({
  token: TOKEN,
  workspaceRoots: [cfgDir],
  browser: { enabled: false },
  searchEndpoint: webBase + "/search",
  imageSearchEndpoint: webBase + "/search",
}));

const helperProc = spawn(process.execPath, [
  path.join(ROOT, "agent-server/server.js"),
  "--port", String(helperPort),
  "--config", cfgPath,
  "--lmstudio-url", `http://127.0.0.1:${lmPort}`,
  "--origin", `http://127.0.0.1:${sitePort}`,
  "--no-sillytavern",
  "--no-panic-window",
  "--no-tailscale-check",
], {
  env: { ...process.env, LMW_ALLOW_PRIVATE_FETCH: "1", LMW_NO_PANIC_WINDOW: "1", LMW_NO_TAILSCALE_CHECK: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});

let helperOut = "";
helperProc.stdout.on("data", (d) => (helperOut += d.toString()));
helperProc.stderr.on("data", (d) => (helperOut += d.toString()));
for (let i = 0; i < 100 && !/rig helper v/.test(helperOut); i++) await sleep(100);
if (!/rig helper v/.test(helperOut)) throw new Error("Helper failed to start: " + helperOut);

// Shared mock Supabase DB across reloads
const sharedDb = {
  user_settings: [{ user_id: "u1", server_url: HELPER_URL, api_token: TOKEN, agent_url: HELPER_URL, agent_token: TOKEN, default_model: "mock-vision-7b", context_prefs: { webTools: true, memory: false } }],
  conversations: [{ id: "11111111-2222-3333-4444-555555555555", user_id: "u1", title: "Concept Art Chat", mode: "chat", model: "mock-vision-7b", created_at: new Date().toISOString(), updated_at: new Date().toISOString() }],
  messages: [],
  context_summaries: [],
  memories: [],
};

// Mock Supabase HTTP backend (so reload + rig-side persistence both work seamlessly)
const sbServer = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*" };
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const table = u.pathname.replace(/^\/rest\/v1\//, "").split("?")[0];
    const arr = sharedDb[table] || (sharedDb[table] = []);
    const accept = String(req.headers.accept || "");
    const wantSingle = accept.includes("vnd.pgrst.object+json");
    const filter = (rows) => {
      let out = rows.slice();
      for (const [k, v] of u.searchParams.entries()) {
        if (k === "select" || k === "order" || k === "limit") continue;
        if (v.startsWith("eq.")) {
          const val = v.slice(3);
          out = out.filter((r) => String(r[k]) === val);
        }
      }
      return out;
    };
    if (req.method === "GET") {
      const rows = filter(arr);
      res.writeHead(200, { ...cors, "Content-Type": "application/json" });
      return res.end(JSON.stringify(wantSingle ? (rows[0] || null) : rows));
    }
    if (req.method === "POST") {
      const body = JSON.parse(raw || "{}");
      const items = (Array.isArray(body) ? body : [body]).map((r) => ({ id: r.id || crypto.randomUUID(), user_id: "u1", created_at: r.created_at || new Date().toISOString(), updated_at: new Date().toISOString(), ...r }));
      arr.push(...items);
      res.writeHead(201, { ...cors, "Content-Type": "application/json" });
      return res.end(JSON.stringify(wantSingle ? items[0] : items));
    }
    if (req.method === "PATCH") {
      const patch = JSON.parse(raw || "{}");
      const rows = filter(arr);
      for (const r of rows) Object.assign(r, patch);
      res.writeHead(200, { ...cors, "Content-Type": "application/json" });
      return res.end(JSON.stringify(wantSingle ? (rows[0] || null) : rows));
    }
    if (req.method === "DELETE") {
      const rows = filter(arr);
      const delSet = new Set(rows);
      sharedDb[table] = arr.filter((r) => !delSet.has(r));
      res.writeHead(200, { ...cors, "Content-Type": "application/json" });
      return res.end(JSON.stringify(rows));
    }
    res.writeHead(200, { ...cors, "Content-Type": "application/json" });
    res.end("[]");
  });
});
await new Promise((r) => sbServer.listen(0, "127.0.0.1", r));
const SB_URL = `http://127.0.0.1:${sbServer.address().port}`;

function installMockSupabase(page, { nullLS = false } = {}) {
  return page.evaluateOnNewDocument(({ sbUrl, nullLS }) => {
    if (nullLS) {
      for (const k of ["localStorage", "sessionStorage"]) {
        Object.defineProperty(window, k, { get() { throw new DOMException("The operation is insecure.", "SecurityError"); } });
      }
    }
    const fakeSession = { access_token: "tok", refresh_token: "rtok", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: "u1", email: "user@example.com" } };
    const mkQuery = (table) => {
      const q = { filters: [], op: "select", payload: null, single: false, order: null };
      const api = {
        select() { return api; },
        insert(row) { q.op = "insert"; q.payload = row; return api; },
        update(patch) { q.op = "update"; q.payload = patch; return api; },
        upsert(row) { q.op = "insert"; q.payload = row; return api; },
        delete() { q.op = "delete"; return api; },
        eq(col, val) { q.filters.push([col, "eq." + val]); return api; },
        in() { return api; },
        order(col, opts) { q.order = col + (opts?.ascending === false ? ".desc" : ".asc"); return api; },
        limit() { return api; },
        single() { q.single = true; return api; },
        maybeSingle() { q.single = true; return api; },
        then(resolve, reject) {
          const qs = new URLSearchParams();
          for (const [k, v] of q.filters) qs.set(k, v);
          if (q.order) qs.set("order", q.order);
          const method = q.op === "select" ? "GET" : q.op === "insert" ? "POST" : q.op === "update" ? "PATCH" : "DELETE";
          fetch(`${sbUrl}/rest/v1/${table}?${qs}`, {
            method,
            headers: { "Content-Type": "application/json", ...(q.single ? { Accept: "application/vnd.pgrst.object+json" } : {}) },
            body: q.payload != null ? JSON.stringify(q.payload) : undefined,
          }).then((r) => r.json()).then((data) => resolve({ data, error: null }), (e) => reject(e));
        },
      };
      return api;
    };
    const fakeClient = {
      auth: {
        getSession: async () => ({ data: { session: fakeSession }, error: null }),
        onAuthStateChange: (cb) => { setTimeout(() => cb("SIGNED_IN", fakeSession), 10); return { data: { subscription: { unsubscribe() {} } } }; },
        signOut: async () => ({ error: null }),
      },
      from: mkQuery,
    };
    Object.defineProperty(window, "supabase", {
      configurable: true,
      get() { return { createClient: () => fakeClient }; },
      set() {},
    });
    window.LMSTUDIO_WEB_CONFIG = { SUPABASE_URL: sbUrl, SUPABASE_ANON_KEY: "anon" };
  }, { sbUrl: SB_URL, nullLS });
}


const CONV = "11111111-2222-3333-4444-555555555555";
// Filler history so the chat scrolls (tests scroll stability when removing an inline image).
for (let i = 0; i < 14; i++) {
  const t0 = Date.now() - (100 - i) * 60000;
  sharedDb.messages.push({ id: crypto.randomUUID(), conversation_id: CONV, user_id: "u1", role: i % 2 ? "assistant" : "user", content: "Earlier message " + (i + 1) + ". " + "Filler text to make the chat tall. ".repeat(6), archived: false, created_at: new Date(t0).toISOString() });
}
const overflow = (pg) => pg.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && document.body.scrollWidth <= window.innerWidth);
const tilesInfo = (pg) => pg.evaluate(() => [...document.querySelectorAll(".row.assistant")].map((r) => ({ text: r.innerText.slice(0, 60), tiles: [...r.querySelectorAll(".inline-grab")].map((t) => ({ id: t.dataset.refId, img: (t.querySelector("img")?.naturalWidth || 0) > 0, cap: t.querySelector(".inline-grab-cap")?.innerText.replace(/\s+/g, " ").trim() })) })).filter((x) => x.tiles.length));

const browser = await puppeteer.launch({ executablePath: CHROME, headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox"] });
try {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("dialog", (d) => { pageErrors.push("native dialog: " + d.type()); d.dismiss().catch(() => {}); });
  await page.setViewport({ width: 1280, height: 800 });
  await installMockSupabase(page);
  await page.goto(SITE_URL, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#conv-list .conv", { timeout: 10000 });
  await page.click("#conv-list .conv");
  await page.waitForFunction(() => !!window.LMW?.state?.model && !!window.LMW?.rigChatWebRefs, { timeout: 10000 });
  await sleep(500);

  await page.type("#input", "give me images of anthropomorphic Vaporeons");
  await page.click("#send");
  try {
    await page.waitForFunction(() => document.querySelectorAll(".inline-grab").length === 3, { timeout: 20000 });
    await page.waitForFunction(() => [...document.querySelectorAll(".inline-grab img")].length > 0 && [...document.querySelectorAll(".inline-grab img")].every((i) => i.complete && i.naturalWidth > 0), { timeout: 10000 });
  } catch (e) {
    console.error("DIAG", JSON.stringify(lmChatCalls.map((c) => c.messages.slice(-2).map((m) => ({ role: m.role, c: typeof m.content === "string" ? m.content.slice(0, 120) : "parts" })))));
    console.error(await page.evaluate(() => document.querySelector("#messages")?.innerText.slice(-600)));
    throw e;
  }
  await page.waitForFunction(() => document.body.innerText.includes("Here are some images of anthropomorphic Vaporeons"), { timeout: 15000 });
  await sleep(800);
  let info = await tilesInfo(page);
  check("Desktop: reply to 'give me images…' shows 3 grabbed images inline with loaded thumbnails", info.length === 1 && info[0].tiles.length === 3 && info[0].tiles.every((t) => t.img), JSON.stringify(info));
  check("Desktop: inline tiles show caption and source domain", info[0]?.tiles.every((t) => /Vaporeon/.test(t.cap) && /127\.0\.0\.1/.test(t.cap)), JSON.stringify(info[0]?.tiles.map((t) => t.cap)));
  const refsCount = await page.$eval("#chat-refs-btn .chat-refs-count", (el) => el.textContent.trim()).catch(() => "");
  check("Desktop: inline images also stay available in References (3)", refsCount === "3", "count=" + refsCount);
  const savedMeta = sharedDb.messages.filter((m) => m.role === "assistant" && Array.isArray(m.meta?.shownRefs));
  check("Desktop: shownRefs persisted on the saved assistant message (metadata only, no base64)", savedMeta.length === 1 && savedMeta[0].meta.shownRefs.length === 3 && !JSON.stringify(savedMeta[0].meta).includes("base64"), JSON.stringify(savedMeta[0]?.meta?.shownRefs));
  const bubble = await page.$eval(".step-tool .step-chip", () => true).catch(() => false);
  check("Desktop: grab_image tool bubble still present/clickable", bubble);

  await page.evaluate(() => { const b = document.querySelector("#messages"); b.scrollTop = b.scrollHeight; });
  await sleep(200);
  await page.screenshot({ path: path.join(NOTES_DIR, "desktop-inline-grabbed.png") });

  // Tap tile -> full preview lightbox
  await page.click(".inline-grab .inline-grab-btn");
  await page.waitForFunction(() => { const lb = document.querySelector("#refs-lightbox"); return lb && !lb.classList.contains("hidden") && document.querySelector("#refs-lb-img")?.naturalWidth > 0; }, { timeout: 8000 });
  check("Desktop: tapping an inline image opens the full preview", true);
  await page.keyboard.press("Escape");
  await sleep(200);
  check("Desktop: Escape closes the preview", await page.$eval("#refs-lightbox", (lb) => lb.classList.contains("hidden")));

  // Scroll stability when removing an inline image: scroll so the reply is mid-viewport.
  await page.evaluate(() => { const b = document.querySelector("#messages"); const row = document.querySelector(".inline-grabs").closest(".row"); b.scrollTop += row.getBoundingClientRect().top - b.getBoundingClientRect().top - 150; });
  await sleep(300);
  const before = await page.evaluate(() => { const b = document.querySelector("#messages"); const rows = [...document.querySelectorAll("#messages .row")]; const top = b.getBoundingClientRect().top; const a = rows.find((r) => r.getBoundingClientRect().bottom > top + 1); return { st: b.scrollTop, anchorTop: a.getBoundingClientRect().top - top, idx: rows.indexOf(a) }; });
  await page.evaluate(() => { document.querySelector('.inline-grab[data-ref-id="ref_2"] .inline-grab-x').click(); });
  await page.waitForFunction(() => !document.querySelector('.inline-grab[data-ref-id="ref_2"]'), { timeout: 5000 });
  await sleep(400);
  const after = await page.evaluate((idx) => { const b = document.querySelector("#messages"); const rows = [...document.querySelectorAll("#messages .row")]; const a = rows[idx]; return { st: b.scrollTop, anchorTop: a.getBoundingClientRect().top - b.getBoundingClientRect().top }; }, before.idx);
  check("Desktop: removing an inline image keeps the scroll position steady", Math.abs(after.anchorTop - before.anchorTop) < 4, "anchor moved " + (after.anchorTop - before.anchorTop).toFixed(1) + "px");
  await sleep(1500);
  const savedAfter = sharedDb.messages.find((m) => m.id === savedMeta[0].id);
  check("Desktop: inline removal is saved (hiddenShown) and keeps the image in References", (savedAfter.meta?.hiddenShown || []).includes("ref_2") && (await page.$eval("#chat-refs-btn .chat-refs-count", (el) => el.textContent.trim())) === "3", JSON.stringify(savedAfter.meta?.hiddenShown));

  // Reference-only grab stays tucked in References
  await page.type("#input", "gather references for the background");
  await page.click("#send");
  try { await page.waitForFunction(() => document.body.innerText.includes("gathered a background reference"), { timeout: 15000 }); } catch (e) { console.error("DIAG2", JSON.stringify(lmChatCalls.slice(-3).map((c) => c.messages.slice(-2).map((m) => ({ role: m.role, c: typeof m.content === "string" ? m.content.slice(0, 160) : "parts" }))))); console.error(await page.evaluate(() => document.querySelector("#messages")?.innerText.slice(-500))); throw e; }
  await sleep(800);
  info = await tilesInfo(page);
  const refOnlyRow = await page.evaluate(() => { const r = [...document.querySelectorAll(".row.assistant")].find((x) => x.innerText.includes("gathered a background reference")); return r ? r.querySelectorAll(".inline-grab").length : -1; });
  const refsCount2 = await page.$eval("#chat-refs-btn .chat-refs-count", (el) => el.textContent.trim());
  check("Desktop: reference-only grab_image stays in References (4) and adds no inline images", refOnlyRow === 0 && refsCount2 === "4", "inline=" + refOnlyRow + " refs=" + refsCount2);

  // Promote an existing ref via ref_ids
  await page.type("#input", "show ref_1 in the chat");
  await page.click("#send");
  await page.waitForFunction(() => document.body.innerText.includes("Here is ref_1 again"), { timeout: 15000 });
  await sleep(800);
  const promoted = await page.evaluate(() => { const r = [...document.querySelectorAll(".row.assistant")].find((x) => x.innerText.includes("Here is ref_1 again")); return r ? [...r.querySelectorAll(".inline-grab")].map((t) => t.dataset.refId) : null; });
  check("Desktop: grab_image ref_ids + show_in_chat promotes an existing ref inline", JSON.stringify(promoted) === '["ref_1"]', JSON.stringify(promoted));

  // Reload persistence

  // Representative screenshots before the reload (the mock DB ignores order=, so reloaded history comes back reversed).
  await page.setViewport({ width: 1280, height: 800 });
  await sleep(300);
  await page.evaluate(() => { const g = document.querySelector(".inline-grabs"); g.scrollIntoView({ block: "center" }); });
  await sleep(400);
  await page.screenshot({ path: path.join(NOTES_DIR, "desktop-inline-grabbed.png") });
  for (const [w, h, name] of [[390, 844, "mobile390-inline-grabbed.png"], [360, 800, "mobile360-inline-grabbed.png"]]) {
    await page.setViewport({ width: w, height: h });
    await sleep(400);
    await page.evaluate(() => { const g = document.querySelector(".inline-grabs"); g.scrollIntoView({ block: "center" }); });
    await sleep(300);
    check("Mobile " + w + "px (before reload): zero horizontal overflow with inline grabbed images", await overflow(page));
    await page.screenshot({ path: path.join(NOTES_DIR, name) });
  }
  await page.setViewport({ width: 1280, height: 800 });
  await sleep(300);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.LMW?.state?.model && !!document.querySelector("#conv-list .conv"), { timeout: 10000 });
  await page.click("#conv-list .conv");
  await sleep(2500);
  await sleep(800);
  info = await tilesInfo(page);
  const groups = info.map((x) => x.tiles.map((t) => t.id).join()).sort();
  check("Desktop: after reload inline images persist (removed ref_2 stays removed)", groups.join(" | ") === "ref_1 | ref_1,ref_3", JSON.stringify(groups));
  await page.evaluate(() => document.querySelector(".inline-grabs").scrollIntoView({ block: "center" }));
  await page.waitForFunction(() => [...document.querySelectorAll(".inline-grab img")].length === 3 && [...document.querySelectorAll(".inline-grab img")].every((i) => i.complete && i.naturalWidth > 0), { timeout: 8000 }).catch(() => {});
  const loadedAfter = await page.$$eval(".inline-grab img", (imgs) => imgs.length === 3 && imgs.every((i) => i.complete && i.naturalWidth > 0));
  check("Desktop: reloaded inline thumbnails load", loadedAfter, JSON.stringify(await page.evaluate(() => [...document.querySelectorAll(".inline-grab")].map((t) => { const i = t.querySelector("img"); const r = t.getBoundingClientRect(); return { id: t.dataset.refId, img: !!i, src: i?.src?.slice(0, 12), c: i?.complete, w: i?.naturalWidth, top: Math.round(r.top), cls: t.className }; }))));
  check("Desktop: zero horizontal overflow", await overflow(page));

  // Mobile 390
  await page.setViewport({ width: 390, height: 844 });
  await sleep(400);
  await page.evaluate(() => { const b = document.querySelector("#messages"); const g = document.querySelector(".inline-grabs"); b.scrollTop += g.getBoundingClientRect().top - b.getBoundingClientRect().top - 120; });
  await sleep(300);
  check("Mobile 390px: zero horizontal overflow with inline grabbed images", await overflow(page));
  const fits390 = await page.evaluate(() => [...document.querySelectorAll(".inline-grab")].every((t) => { const r = t.getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth; }));
  check("Mobile 390px: inline tiles fit within the viewport", fits390);
  await page.tap(".inline-grab .inline-grab-btn");
  await page.waitForFunction(() => { const lb = document.querySelector("#refs-lightbox"); return lb && !lb.classList.contains("hidden"); }, { timeout: 8000 });
  check("Mobile 390px: tap opens full preview, no overflow", await overflow(page));
  await page.evaluate(() => document.querySelector("#refs-lb-close")?.click());
  await sleep(200);

  // Mobile 360
  await page.setViewport({ width: 360, height: 800 });
  await sleep(400);
  check("Mobile 360px: zero horizontal overflow with inline grabbed images", await overflow(page));
  const fits360 = await page.evaluate(() => [...document.querySelectorAll(".inline-grab")].every((t) => { const r = t.getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth; }));
  check("Mobile 360px: inline tiles fit within the viewport", fits360);

  // Removing from References removes from inline display, without scroll jump
  await page.setViewport({ width: 1280, height: 800 });
  await sleep(300);
  await page.click("#chat-refs-btn");
  await page.waitForFunction(() => !document.querySelector("#refs-modal")?.classList.contains("hidden"), { timeout: 5000 });
  await page.click('[data-remove-ref="ref_3"]');
  await page.waitForFunction(() => !document.querySelector('.inline-grab[data-ref-id="ref_3"]'), { timeout: 5000 });
  check("Desktop: removing an image from References also removes it from the inline display", true);
  await page.click("#refs-close");

  // No-storage Chrome
  const nsPage = await browser.newPage();
  const nsErrors = [];
  nsPage.on("pageerror", (e) => nsErrors.push(e.message));
  nsPage.on("dialog", (d) => { nsErrors.push("native dialog: " + d.type()); d.dismiss().catch(() => {}); });
  await nsPage.setViewport({ width: 390, height: 844 });
  await installMockSupabase(nsPage, { nullLS: true });
  await nsPage.goto(SITE_URL, { waitUntil: "domcontentloaded" });
  await nsPage.waitForFunction(() => !!window.LMW?.state?.model && !!document.querySelector("#conv-list .conv"), { timeout: 10000 });
  await nsPage.evaluate(() => document.querySelector("#conv-list .conv").click());
  await nsPage.waitForFunction(() => document.querySelectorAll(".inline-grab img").length >= 1, { timeout: 10000 });
  await sleep(600);
  await nsPage.evaluate(() => document.querySelector(".inline-grabs")?.scrollIntoView({ block: "center" }));
  await nsPage.waitForFunction(() => [...document.querySelectorAll(".inline-grab img")].length > 0 && [...document.querySelectorAll(".inline-grab img")].every((i) => i.complete && i.naturalWidth > 0), { timeout: 8000 }).catch(() => {});
  const nsTiles = await nsPage.$$eval(".inline-grab img", (imgs) => imgs.length && imgs.every((i) => i.complete && i.naturalWidth > 0));
  check("No-Storage Chrome: inline grabbed images render after reload", !!nsTiles);
  check("No-Storage Chrome: zero horizontal overflow", await overflow(nsPage));
  await nsPage.evaluate(() => { const x = document.querySelector(".inline-grab-x"); x.scrollIntoView({ block: "center" }); x.click(); });
  await sleep(500);
  check("No-Storage Chrome: inline remove works without native dialogs, zero page errors", nsErrors.length === 0, nsErrors.join("; "));
  await nsPage.close();

  check("Desktop/Mobile: zero uncaught page errors", pageErrors.length === 0, pageErrors.join("; "));
} finally {
  await browser.close();
  helperProc.kill("SIGTERM");
  siteServer.close();
  webServer.close();
  lmServer.close();
  sbServer.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (fails > 0) { console.error("FAILED: " + fails + " check(s)"); process.exit(1); }
console.log("ALL E2E CHECKS PASSED!");
