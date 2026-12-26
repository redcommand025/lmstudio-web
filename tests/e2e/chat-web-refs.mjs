// Self-contained headless Chromium e2e test for Chat mode web search, browsing, image gathering & reference images (v2.1.0).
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

const NOTES_DIR = process.env.LMW_E2E_SHOTS || "/workspace/lmweb-chat-web-refs-notes";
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

      if (lastMsg?.role === "user" && !userText.startsWith("<tool_result") && /gather|sunset/i.test(userText)) {
        sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_ws", type: "function", function: { name: "web_search", arguments: JSON.stringify({ query: "mood board concept art" }) } }] } }] });
      } else if (lastMsg?.role === "tool" && lastMsg.tool_call_id === "call_ws") {
        sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_wb", type: "function", function: { name: "web_browse", arguments: JSON.stringify({ url: webBase + "/gallery" }) } }] } }] });
      } else if (lastMsg?.role === "tool" && lastMsg.tool_call_id === "call_wb") {
        sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_gi", type: "function", function: { name: "grab_image", arguments: JSON.stringify({ urls: [webBase + "/img/sunset.png", webBase + "/img/forest.png"], caption: "Lighting concept ref", page_url: webBase + "/gallery" }) } }] } }] });
      } else if (lastMsg?.role === "user" && /attached reference image/i.test(userText)) {
        sse({ choices: [{ delta: { content: "I searched the web, browsed the Mood Board Gallery, and grabbed two reference images (ref_1 and ref_2). You can inspect or remove them anytime using the References button below." } }] });
      } else {
        sse({ choices: [{ delta: { content: "Using your remaining reference image for the next concept!" } }] });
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

const browser = await puppeteer.launch({ executablePath: CHROME, headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox"] });
try {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.setViewport({ width: 1280, height: 800 });
  await installMockSupabase(page);
  await page.goto(SITE_URL, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#input", { timeout: 10000 });
  await sleep(600);

  // Open our chat conversation
  await page.waitForSelector("#conv-list .conv", { timeout: 10000 });
  await page.click("#conv-list .conv");
  await sleep(400);

  // Verify References button is hidden initially (0 refs)
  const hiddenBefore = await page.$eval("#chat-refs-bar", (el) => el.classList.contains("hidden"));
  check("Desktop: References bar is hidden when 0 images grabbed", hiddenBefore);

  // Wait until model & rig helper are ready before sending
  await page.waitForFunction(() => !!window.LMW?.state?.model && !!window.LMW?.rigChatWebRefs, { timeout: 10000 });
  // Send a prompt that triggers web_search -> web_browse -> grab_image (2 images)
  await page.type("#input", "Search the web and gather sunset & forest reference images for our concept art");
  await page.click("#send");

  // Wait for #chat-refs-btn to appear with count 2 and reply to finish
  try {
    await page.waitForFunction(() => document.querySelector("#chat-refs-btn .chat-refs-count")?.textContent?.trim() === "2", { timeout: 15000 });
  } catch (e) {
    console.error("DIAG lmChatCalls:", lmChatCalls.length, "calls:", JSON.stringify(lmChatCalls.slice(0, 4).map((c) => ({ tools: (c.tools || []).map((t) => t.function.name), last: c.messages[c.messages.length - 1] }))));
    console.error("DIAG helperOut:", helperOut.slice(-800));
    throw e;
  }
  await page.waitForFunction(() => document.body.innerText.includes("grabbed two reference images"), { timeout: 15000 });
  await sleep(500);

  const btnText = await page.$eval("#chat-refs-btn", (el) => el.innerText.replace(/\s+/g, " ").trim());
  check("Desktop: References button appears live with count 2", /References\s*2/.test(btnText), btnText);

  const miniLoaded = await page.$$eval("#chat-refs-btn .chat-refs-mini", (imgs) => imgs.length > 0 && imgs.every((i) => i.complete && i.naturalWidth > 0));
  check("Desktop: References button renders compressed mini thumbnails", miniLoaded);

  await page.screenshot({ path: path.join(NOTES_DIR, "desktop-refs-btn.png") });

  // Click References button -> opens modal showing ref_1 and ref_2
  await page.click("#chat-refs-btn");
  await page.waitForFunction(() => !document.querySelector("#refs-modal")?.classList.contains("hidden"), { timeout: 5000 });
  await page.waitForFunction(() => document.querySelectorAll("#refs-grid .ref-thumb-img").length === 2, { timeout: 8000 });
  await sleep(300);

  const cards = await page.$$eval("#refs-grid .ref-card", (els) => els.map((e) => ({ id: e.dataset.refId, ok: e.querySelector("img")?.naturalWidth > 0 })));
  check("Desktop: Viewer modal shows both ref_1 and ref_2 thumbnails", cards.length === 2 && cards.every((c) => c.ok), JSON.stringify(cards));

  await page.screenshot({ path: path.join(NOTES_DIR, "desktop-refs-modal.png") });

  // Remove ref_1 inside modal
  await page.click('[data-remove-ref="ref_1"]');
  await page.waitForFunction(() => document.querySelectorAll("#refs-grid .ref-card").length === 1, { timeout: 5000 });
  const afterCount = await page.$eval("#chat-refs-btn .chat-refs-count", (el) => el.textContent.trim());
  check("Desktop: Removing ref_1 updates count live to 1", afterCount === "1", `count=${afterCount}`);

  // Close modal
  await page.click("#refs-close");
  await sleep(200);

  // Send follow-up turn -> verify LM Studio gets ref_2 (image_url + textNote) and NOT ref_1
  const callsBeforeFollowup = lmChatCalls.length;
  await page.type("#input", "Now sketch a scene using the remaining reference.");
  await page.click("#send");
  await page.waitForFunction(() => document.body.innerText.includes("remaining reference image"), { timeout: 15000 });
  const followupCall = lmChatCalls[callsBeforeFollowup];
  const sysText = followupCall?.messages?.[0]?.content || "";
  const lastUser = [...(followupCall?.messages || [])].reverse().find((m) => m.role === "user");
  const imgCount = Array.isArray(lastUser?.content) ? lastUser.content.filter((p) => p.type === "image_url").length : 0;
  const activeSection = sysText.split("ACTIVE REFERENCE IMAGES")[1] || "";
  check("Desktop: Follow-up prompt includes ref_2 as image_url & textNote, omits removed ref_1",
    activeSection.includes("ref_2") && !activeSection.includes("ref_1") && imgCount === 1,
    `imgParts=${imgCount}`);

  // Reload page -> verify remaining ref_2 still shows on #chat-refs-btn!
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.LMW?.state?.model && !!document.querySelector("#conv-list .conv"), { timeout: 10000 });
  await page.click("#conv-list .conv");
  await page.waitForFunction(() => document.querySelector("#chat-refs-btn .chat-refs-count")?.textContent?.trim() === "1", { timeout: 10000 });
  check("Desktop: Reloading chat preserves remaining References (1)", true);

  // Mobile 390px
  await page.setViewport({ width: 390, height: 844 });
  await sleep(300);
  const ov390 = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  check("Mobile 390px: Zero horizontal overflow on chat with References button", ov390);
  await page.screenshot({ path: path.join(NOTES_DIR, "mobile390-refs-btn.png") });

  await page.click("#chat-refs-btn");
  await page.waitForFunction(() => !document.querySelector("#refs-modal")?.classList.contains("hidden"), { timeout: 5000 });
  await sleep(300);
  const ov390Modal = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  check("Mobile 390px: Zero horizontal overflow with References sheet open", ov390Modal);
  await page.screenshot({ path: path.join(NOTES_DIR, "mobile390-refs-modal.png") });
  await page.click("#refs-close");
  await sleep(200);

  // Mobile 360px
  await page.setViewport({ width: 360, height: 780 });
  await sleep(200);
  const ov360 = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  await page.click("#chat-refs-btn");
  await sleep(250);
  const ov360Modal = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  check("Mobile 360px: Zero horizontal overflow on chat and References sheet", ov360 && ov360Modal);
  await page.click("#refs-close");

  // No-storage Chrome
  const nsPage = await browser.newPage();
  const nsErrors = [];
  nsPage.on("pageerror", (e) => nsErrors.push(e.message));
  await nsPage.setViewport({ width: 1280, height: 800 });
  await installMockSupabase(nsPage, { nullLS: true });
  await nsPage.goto(SITE_URL, { waitUntil: "domcontentloaded" });
  await nsPage.waitForFunction(() => !!window.LMW?.state?.model && !!document.querySelector("#conv-list .conv"), { timeout: 10000 });
  await nsPage.click("#conv-list .conv");
  await nsPage.waitForFunction(() => document.querySelector("#chat-refs-btn .chat-refs-count")?.textContent?.trim() === "1", { timeout: 10000 });
  await nsPage.click("#chat-refs-btn");
  await nsPage.waitForFunction(() => document.querySelectorAll("#refs-grid .ref-thumb-img").length === 1, { timeout: 8000 });
  check("No-Storage Chrome: Chat References button & viewer work with 0 page errors", nsErrors.length === 0, nsErrors.join("; "));
  await nsPage.close();

  check("Desktop/Mobile: Zero uncaught page errors", pageErrors.length === 0, pageErrors.join("; "));
} finally {
  await browser.close();
  helperProc.kill("SIGTERM");
  siteServer.close();
  webServer.close();
  lmServer.close();
  sbServer.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (fails > 0) { console.error(`FAILED: ${fails} check(s)`); process.exit(1); }
console.log("ALL E2E CHECKS PASSED!");
