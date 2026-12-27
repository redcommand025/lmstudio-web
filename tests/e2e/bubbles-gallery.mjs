
// 2.2.0 e2e: multiple thought bubbles, clickable tool/image bubbles, img2img Gallery picker, delete scroll, recent-window loading.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { startMockComfy, solidPng } from "../../agent-server/test/mock-comfy.mjs";

const require = createRequire(import.meta.url);
const puppeteer = require("/workspace/lmweb-inputfix-scratch/node_modules/puppeteer-core");
const CHROME = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find((p) => fs.existsSync(p));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NOTES = "/workspace/lmweb-bubbles-gallery-notes";
fs.mkdirSync(NOTES, { recursive: true });
let fails = 0;
const check = (label, cond, extra = "") => { if (!cond) fails++; console.log((cond ? "✓ " : "✗ ") + label + (extra ? " — " + extra : "")); };

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "../..");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };
const siteServer = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const fp = path.join(ROOT, u.pathname === "/" ? "index.html" : u.pathname);
  if (!fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": MIME[path.extname(fp)] || "application/octet-stream", "Cache-Control": "no-store" });
  fs.createReadStream(fp).pipe(res);
});
await new Promise((r) => siteServer.listen(0, "127.0.0.1", r));
const sitePort = siteServer.address().port;
const SITE_URL = "http://127.0.0.1:" + sitePort + "/";

const comfyDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-bg-comfy-"));
const mockComfy = await startMockComfy(0, { dir: comfyDir });
fs.writeFileSync(path.join(comfyDir, "output", "gal_a.png"), solidPng(256, 256, [220, 120, 40]));
fs.writeFileSync(path.join(comfyDir, "output", "gal_b.png"), solidPng(256, 256, [40, 120, 220]));

const lmServer = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  if (/models/.test(u.pathname)) {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ data: [{ id: "mock-7b" }], models: [{ key: "mock-7b", display_name: "Mock 7B", max_context_length: 8192, capabilities: { trained_for_tool_use: true }, loaded_instances: [{ id: "i1", config: { context_length: 8192 } }] }] }));
  }
  if (u.pathname === "/v1/chat/completions") {
    let raw = ""; req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const sse = (d) => res.write("data: " + JSON.stringify({ choices: [{ delta: d }] }) + "\n\n");
      const tools = body.messages.filter((m) => m.role === "tool" || (m.role === "user" && /^<tool_result/.test(String(m.content)))).length;
      const last = body.messages[body.messages.length - 1];
      if (!body.tools) { sse({ content: "plain" }); }
      else if (last?.role === "user" && tools === 0) {
        sse({ reasoning_content: "Think one: I should search the web." });
        sse({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "web_search", arguments: JSON.stringify({ query: "arctic fox" }) } }] });
      } else if (tools === 1) {
        sse({ reasoning_content: "Think two: now open a page." });
        sse({ tool_calls: [{ index: 0, id: "c2", type: "function", function: { name: "web_browse", arguments: JSON.stringify({ url: "https://example.com/" }) } }] });
      } else {
        sse({ reasoning_content: "Think three: summarize." });
        sse({ content: "Final answer about arctic foxes." });
      }
      res.write("data: [DONE]\n\n"); res.end();
    });
    return;
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => lmServer.listen(0, "127.0.0.1", r));
const lmPort = lmServer.address().port;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-bg-"));
const helperPort = await freePort();
const HELPER_URL = "http://127.0.0.1:" + helperPort;
const TOKEN = "e2e-bg-token";
const cfgPath = path.join(tmp, "config.json");
fs.writeFileSync(cfgPath, JSON.stringify({ token: TOKEN, workspaceRoots: [tmp], browser: { enabled: false }, comfyuiUrl: "http://127.0.0.1:" + mockComfy.port }));
const helperProc = spawn(process.execPath, [path.join(ROOT, "agent-server/server.js"), "--port", String(helperPort), "--config", cfgPath, "--lmstudio-url", "http://127.0.0.1:" + lmPort, "--comfyui-url", "http://127.0.0.1:" + mockComfy.port, "--origin", "http://127.0.0.1:" + sitePort, "--no-sillytavern", "--no-panic-window", "--no-tailscale-check"], { env: { ...process.env, LMW_NO_PANIC_WINDOW: "1", LMW_NO_TAILSCALE_CHECK: "1" }, stdio: ["ignore", "pipe", "pipe"] });
let helperOut = "";
helperProc.stdout.on("data", (d) => (helperOut += d)); helperProc.stderr.on("data", (d) => (helperOut += d));
for (let i = 0; i < 100 && !/rig helper v/.test(helperOut); i++) await sleep(100);
if (!/rig helper v/.test(helperOut)) throw new Error("helper failed " + helperOut);

const iso = (n) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
const LONG = "aaaaaaaa-0000-0000-0000-000000000001";
const STEP = "aaaaaaaa-0000-0000-0000-000000000002";
const IMG = "aaaaaaaa-0000-0000-0000-000000000003";
const sharedDb = {
  user_settings: [{ user_id: "u1", server_url: HELPER_URL, api_token: TOKEN, agent_url: HELPER_URL, agent_token: TOKEN, default_model: "mock-7b", context_prefs: { webTools: true, memory: false } }],
  conversations: [
    { id: LONG, user_id: "u1", title: "Long chat", mode: "chat", model: "mock-7b", created_at: iso(0), updated_at: iso(59) },
    { id: STEP, user_id: "u1", title: "Steps chat", mode: "chat", model: "mock-7b", created_at: iso(0), updated_at: iso(58) },
    { id: IMG, user_id: "u1", title: "Image session", mode: "comfy", model: null, created_at: iso(0), updated_at: iso(57) },
  ],
  messages: [],
  comfy_generations: [
    { id: "g1", conversation_id: IMG, status: "done", params: { positive: "orange fox", ckpt: "sd_xl_base_1.0.safetensors" }, images: [{ filename: "gal_a.png", subfolder: "", type: "output" }], created_at: iso(10), updated_at: iso(10) },
    { id: "g2", conversation_id: IMG, status: "done", params: { positive: "blue fox", ckpt: "sd_xl_base_1.0.safetensors" }, images: [{ filename: "gal_b.png", subfolder: "", type: "output" }], created_at: iso(11), updated_at: iso(11) },
  ],
  context_summaries: [], memories: [],
};
for (let i = 0; i < 30; i++) {
  sharedDb.messages.push({ id: "u" + i, conversation_id: LONG, role: "user", content: "Question number " + i + " " + "lorem ipsum ".repeat(6), created_at: iso(i * 2) });
  sharedDb.messages.push({ id: "a" + i, conversation_id: LONG, role: "assistant", content: "Answer number " + i + " " + "dolor sit amet ".repeat(6), created_at: iso(i * 2 + 1) });
}
sharedDb.messages.push({ id: "s1", conversation_id: STEP, role: "user", content: "Draw a fox", created_at: iso(1) });
sharedDb.messages.push({ id: "s2", conversation_id: STEP, role: "assistant", content: "<think>Think three saved</think>\n\nHere is the fox.", created_at: iso(2), meta: { tools: [{ name: "web_search", label: "Searched web: fox", ok: true }], steps: [
  { k: "think", text: "Think one saved: search first." },
  { k: "tool", name: "web_search", label: "Searched web: fox", ok: true, args: "{\n  \"query\": \"fox watercolor\"\n}", result: "1. Fox painting guide\n2. Watercolor fox references" },
  { k: "think", text: "Think two saved: make the image." },
  { k: "tool", name: "generate_image", label: "Image", ok: true, image: true, prompt: "a red fox in the snow, watercolor" },
  { k: "think", text: "Think three saved" },
  { k: "text", text: "Here is the fox." },
] } });

const sbServer = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*", "Access-Control-Expose-Headers": "*" };
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  let raw = ""; req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const table = u.pathname.replace(/^\/rest\/v1\//, "").split("?")[0];
    const arr = sharedDb[table] || (sharedDb[table] = []);
    const wantSingle = String(req.headers.accept || "").includes("vnd.pgrst.object+json");
    let out = arr.slice();
    for (const [k, v] of u.searchParams.entries()) {
      if (["select", "order", "limit", "offset"].includes(k)) continue;
      if (v.startsWith("eq.")) out = out.filter((r) => String(r[k]) === v.slice(3));
      else if (v.startsWith("lt.")) out = out.filter((r) => String(r[k]) < v.slice(3));
      else if (v.startsWith("in.")) { const ids = v.slice(4, -1).split(",").map((x) => x.replace(/"/g, "")); out = out.filter((r) => ids.includes(String(r[k]))); }
    }
    const order = u.searchParams.get("order");
    if (order) { const [col, dir] = order.split("."); out.sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : String(a[col]) > String(b[col]) ? 1 : 0) * (dir === "desc" ? -1 : 1)); }
    const total = out.length;
    const range = req.headers.range;
    let off = Number(u.searchParams.get("offset") || 0), lim = Number(u.searchParams.get("limit") || 0);
    if (range) { const [a, b] = range.split("-").map(Number); off = a; lim = b - a + 1; }
    if (lim) out = out.slice(off, off + lim);
    const hdr = { ...cors, "Content-Type": "application/json", "Content-Range": "0-" + Math.max(0, out.length - 1) + "/" + total };
    if (req.method === "GET" || req.method === "HEAD") { res.writeHead(200, hdr); return res.end(req.method === "HEAD" ? undefined : JSON.stringify(wantSingle ? out[0] || null : out)); }
    if (req.method === "POST") {
      const parsed = JSON.parse(raw || "{}");
      const items = (Array.isArray(parsed) ? parsed : [parsed]).map((r) => ({ id: r.id || crypto.randomUUID(), user_id: "u1", created_at: new Date().toISOString(), ...r }));
      arr.push(...items); res.writeHead(201, hdr); return res.end(JSON.stringify(wantSingle ? items[0] : items));
    }
    if (req.method === "PATCH") { const patch = JSON.parse(raw || "{}"); for (const r of out) Object.assign(r, patch); res.writeHead(200, hdr); return res.end(JSON.stringify(out)); }
    if (req.method === "DELETE") { const del = new Set(out); sharedDb[table] = arr.filter((r) => !del.has(r)); res.writeHead(200, hdr); return res.end(JSON.stringify(out)); }
    res.writeHead(200, hdr); res.end("[]");
  });
});
await new Promise((r) => sbServer.listen(0, "127.0.0.1", r));
const SB_URL = "http://127.0.0.1:" + sbServer.address().port;

function installMockSupabase(page, { nullLS = false } = {}) {
  return page.evaluateOnNewDocument(({ sbUrl, nullLS }) => {
    if (nullLS) for (const k of ["localStorage", "sessionStorage"]) Object.defineProperty(window, k, { get() { throw new DOMException("insecure", "SecurityError"); } });
    const fakeSession = { access_token: "tok", refresh_token: "rtok", expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: "u1", email: "user@example.com" } };
    const mkQuery = (table) => {
      const q = { filters: [], op: "select", payload: null, single: false, order: null, limit: 0, head: false, range: null, count: false };
      const api = {
        select(cols, opts) { if (opts?.head) q.head = true; if (opts?.count) q.count = true; return api; },
        insert(row) { q.op = "insert"; q.payload = row; return api; },
        update(patch) { q.op = "update"; q.payload = patch; return api; },
        upsert(row) { q.op = "insert"; q.payload = row; return api; },
        delete() { q.op = "delete"; return api; },
        eq(c, v) { q.filters.push([c, "eq." + v]); return api; },
        lt(c, v) { q.filters.push([c, "lt." + v]); return api; },
        neq() { return api; }, is() { return api; }, not() { return api; }, or() { return api; }, filter(c, op, v) { q.filters.push([c, op + "." + v]); return api; },
        in(c, v) { q.filters.push([c, "in.(" + v.join(",") + ")"]); return api; },
        order(c, o) { q.order = c + (o?.ascending === false ? ".desc" : ".asc"); return api; },
        limit(n) { q.limit = n; return api; },
        range(a, b) { q.range = [a, b]; return api; },
        single() { q.single = true; return api; }, maybeSingle() { q.single = true; return api; },
        then(resolve, reject) {
          const qs = new URLSearchParams();
          for (const [k, v] of q.filters) qs.append(k, v);
          if (q.order) qs.set("order", q.order);
          if (q.limit) qs.set("limit", q.limit);
          const method = q.head ? "HEAD" : q.op === "select" ? "GET" : q.op === "insert" ? "POST" : q.op === "update" ? "PATCH" : "DELETE";
          const headers = { "Content-Type": "application/json", ...(q.single ? { Accept: "application/vnd.pgrst.object+json" } : {}) };
          if (q.range) headers.Range = q.range[0] + "-" + q.range[1];
          fetch(sbUrl + "/rest/v1/" + table + "?" + qs, { method, headers, body: q.payload != null ? JSON.stringify(q.payload) : undefined })
            .then(async (r) => { const cr = r.headers.get("content-range") || ""; const count = cr.includes("/") ? Number(cr.split("/")[1]) : null; const data = q.head ? null : await r.json(); resolve({ data, error: null, count }); }, reject);
        },
      };
      return api;
    };
    Object.defineProperty(window, "supabase", { configurable: true, get() { return { createClient: () => ({ auth: { getSession: async () => ({ data: { session: fakeSession }, error: null }), onAuthStateChange: (cb) => { setTimeout(() => cb("SIGNED_IN", fakeSession), 10); return { data: { subscription: { unsubscribe() {} } } }; }, signOut: async () => ({ error: null }) }, from: mkQuery }) }; }, set() {} });
    window.LMSTUDIO_WEB_CONFIG = { SUPABASE_URL: sbUrl, SUPABASE_ANON_KEY: "anon" };
  }, { sbUrl: SB_URL, nullLS });
}

async function openConv(page, title) {
  await page.evaluate(() => { const b = [...document.querySelectorAll("#mode-menu button, #mode-menu [role=option]")].find((x) => /Chat/.test(x.textContent) && !/Agent/.test(x.textContent)); });
  await page.evaluate(() => { if (/ComfyUI|Video|Music/.test(document.querySelector("#mode-btn")?.textContent || "")) document.querySelector("#mode-btn")?.click(); });
  await sleep(200);
  await page.evaluate(() => { if (!/ComfyUI|Video|Music/.test(document.querySelector("#mode-btn")?.textContent || "")) return; const b = [...document.querySelectorAll("#mode-menu button, #mode-menu [role=option]")].find((x) => /Chat/.test(x.textContent) && !/Agent/.test(x.textContent)); b?.click(); });
  await sleep(400);
  await page.evaluate(() => { const sb = document.querySelector("#sidebar"); if (sb && sb.getBoundingClientRect().right <= 0) document.querySelector("#open-sidebar")?.click(); });
  await sleep(300);
  await page.waitForSelector("#conv-list .conv", { timeout: 10000 });
  const ids = { "Long chat": LONG, "Steps chat": STEP, "Image session": IMG };
  const ok = await page.evaluate((t, id) => { const el = [...document.querySelectorAll("#conv-list .conv")].find((c) => c.dataset.id === id || c.textContent.includes(t)); if (!el) return false; el.click(); return true; }, title, ids[title]);
  if (!ok) throw new Error("no conversation " + title);
  await sleep(1000);
}
const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

const browser = await puppeteer.launch({ executablePath: CHROME, headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox"] });
try {
  for (const vp of [{ name: "desktop", width: 1280, height: 800 }, { name: "mobile390", width: 390, height: 844 }, { name: "mobile360", width: 360, height: 800 }, { name: "nostorage", width: 390, height: 844, nullLS: true }]) {
    console.log("--- " + vp.name);
    const page = await browser.newPage();
    const errs = [];
    page.on("pageerror", (e) => errs.push(e.message));
    await page.setViewport({ width: vp.width, height: vp.height, isMobile: vp.width < 500, hasTouch: vp.width < 500 });
    await installMockSupabase(page, { nullLS: vp.nullLS });
    await page.goto(SITE_URL, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#input", { timeout: 10000 });
    await sleep(800);

    await openConv(page, "Long chat");
    let rows = await page.$$eval("#messages .row", (r) => r.length);
    const bar = await page.$eval(".older-bar .older-btn", (b) => b.textContent).catch(() => "");
    check(vp.name + ": opening a 60-message chat renders only the recent window", rows > 0 && rows <= 26, "rows=" + rows);
    check(vp.name + ": Load older messages button shows remaining count", /Load older messages \(\d+ remaining\)/.test(bar), bar);
    await page.evaluate(() => { const b = document.querySelector("#messages"); b.style.scrollBehavior = "auto"; b.scrollTop = 300; });
    await sleep(200);
    const before = await page.evaluate(() => { const b = document.querySelector("#messages"); const top = b.getBoundingClientRect().top; const el = [...b.querySelectorAll(".row")].find((r) => r.getBoundingClientRect().bottom > top + 1); return { text: el?.textContent.slice(0, 30), off: el ? el.getBoundingClientRect().top - top : 0, rows: b.querySelectorAll(".row").length }; });
    await page.evaluate(() => { document.querySelector(".older-btn")?.click(); });
    await sleep(1200);
    const after = await page.evaluate((bt) => { const b = document.querySelector("#messages"); const top = b.getBoundingClientRect().top; const el = [...b.querySelectorAll(".row")].find((r) => (r.textContent || "").slice(0, 30) === bt); return { off: el ? el.getBoundingClientRect().top - top : null, rows: b.querySelectorAll(".row").length }; }, before.text);
    check(vp.name + ": loading older messages adds the next chunk", after.rows > before.rows, before.rows + " -> " + after.rows);
    check(vp.name + ": loading older messages keeps the scroll anchor", after.off != null && Math.abs(after.off - before.off) < 4, "off " + before.off + " -> " + after.off);
    check(vp.name + ": no horizontal overflow (long chat)", (await overflow(page)) <= 0, String(await overflow(page)));

    await page.evaluate(() => { const b = document.querySelector("#messages"); b.style.scrollBehavior = "auto"; b.scrollTop = Math.round(b.scrollHeight * 0.4); });
    await sleep(300);
    await page.evaluate(() => {
      const b = document.querySelector("#messages"); const top = b.getBoundingClientRect().top;
      const rows = [...b.querySelectorAll(".row.user")];
      const target = rows.find((r) => r.getBoundingClientRect().top > top + 60) || rows[1];
      const anchor = [...b.querySelectorAll(".row")].find((r) => r.getBoundingClientRect().bottom > top + 1);
      window.__anchorText = anchor.textContent.slice(0, 30); window.__anchorOff = anchor.getBoundingClientRect().top - top;
      window.__target = target;
      target.querySelector('[data-act="del"]').click();
    });
    await sleep(300);
    await page.evaluate(() => { document.querySelector(".ma-confirm [data-r='1']")?.click(); });
    await sleep(800);
    const delAfter = await page.evaluate(() => { const b = document.querySelector("#messages"); const top = b.getBoundingClientRect().top; const el = [...b.querySelectorAll(".row")].find((r) => r.textContent.slice(0, 30) === window.__anchorText); return { off: el ? el.getBoundingClientRect().top - top : null, want: window.__anchorOff, gone: !window.__target.isConnected, st: b.scrollTop }; });
    check(vp.name + ": deleting a message keeps the scroll position", delAfter.gone && delAfter.off != null && Math.abs(delAfter.off - delAfter.want) < 4, JSON.stringify(delAfter));

    await openConv(page, "Steps chat");
    const thinks = await page.evaluate(() => [...document.querySelector("#messages .row.assistant").querySelectorAll("details.think summary")].map((x) => x.textContent));
    check(vp.name + ": saved reply shows 3 separate thought bubbles", thinks.length === 3 && thinks[0] === "Thought process · 1" && thinks[2] === "Thought process · 3", thinks.join(" | "));
    const order = await page.evaluate(() => [...document.querySelector("#messages .row.assistant").querySelectorAll(".md > *")].map((e) => e.matches("details.think") ? "think" : e.classList.contains("step-tool") ? (e.querySelector(".is-image") ? "image" : "tool") : "text").join(","));
    check(vp.name + ": thoughts and tool/image bubbles are interleaved in order", order === "think,tool,think,image,think,text", order);
    await page.evaluate(() => { [...document.querySelectorAll(".step-chip")].find((x) => !x.classList.contains("is-image"))?.click(); });
    const toolDetail = await page.evaluate(() => [...document.querySelectorAll(".step-tool")].find((x) => !x.querySelector(".is-image"))?.querySelector(".step-detail")?.textContent || "");
    check(vp.name + ": tapping a tool bubble shows Command and Result", /Command/.test(toolDetail) && /fox watercolor/.test(toolDetail) && /Result/.test(toolDetail) && /Fox painting guide/.test(toolDetail), toolDetail.slice(0, 120));
    await page.evaluate(() => document.querySelector(".step-chip.is-image")?.click());
    const imgDetail = await page.evaluate(() => document.querySelector(".step-chip.is-image")?.closest(".step-tool").querySelector(".step-detail").textContent || "");
    check(vp.name + ": tapping an image bubble shows just the prompt", /Prompt/.test(imgDetail) && /a red fox in the snow, watercolor/.test(imgDetail) && !/Command|Result/.test(imgDetail), imgDetail);
    await page.evaluate(() => { document.querySelectorAll("#messages details.think").forEach((d) => (d.open = true)); document.querySelector("#messages").scrollTop = 0; });
    await sleep(300);
    check(vp.name + ": no horizontal overflow (bubbles)", (await overflow(page)) <= 0, String(await overflow(page)));
    if (vp.name === "desktop") await page.screenshot({ path: NOTES + "/desktop-chat-bubbles.png" });
    if (vp.name === "mobile390") await page.screenshot({ path: NOTES + "/mobile390-bubbles-or-gallery.png" });

    await page.evaluate(() => { const i = document.querySelector("#input"); i.value = "Search for arctic fox"; i.dispatchEvent(new Event("input", { bubbles: true })); });
    await page.focus("#input"); await page.keyboard.press("Enter");
    await sleep(7000);
    const liveThinks = await page.$$eval("#messages .row.assistant", (rows) => { const r = rows[rows.length - 1]; return [...r.querySelectorAll("details.think summary")].map((x) => x.textContent); }).catch(() => []);
    check(vp.name + ": live turn keeps multiple thought bubbles", liveThinks.length >= 2, liveThinks.join(" | "));

    await page.click("#mode-btn"); await sleep(300);
    await page.evaluate(() => { const b = [...document.querySelectorAll("#mode-menu button, #mode-menu [role=option]")].find((x) => /image/i.test(x.textContent) && !/video/i.test(x.textContent)); b?.click(); });
    await sleep(1500);
    await openConv(page, "Image session").catch(() => {});
    await page.evaluate(() => { (document.querySelector('[data-a="panel-img2img"]') || document.querySelector(".cf-chip"))?.click(); });
    await sleep(900);
    const btns = await page.evaluate(() => [...document.querySelectorAll(".cf-upload, .cf-gal-pick")].map((b) => b.textContent.trim()));
    check(vp.name + ": img2img box has Choose image and Gallery", btns.some((t) => /Choose image/.test(t)) && btns.some((t) => /Gallery/.test(t)), btns.join(" | "));
    await page.evaluate(() => document.querySelector(".cf-gal-pick")?.click());
    await sleep(1500);
    const tiles = await page.$$eval(".cf-galpick-tile", (t) => t.length).catch(() => 0);
    check(vp.name + ": Gallery picker opens with gallery images", tiles >= 2, "tiles=" + tiles);
    check(vp.name + ": no horizontal overflow (gallery picker)", (await overflow(page)) <= 0, String(await overflow(page)));
    if (vp.name === "desktop") await page.screenshot({ path: NOTES + "/desktop-img2img-gallery.png" });
    await page.evaluate(() => document.querySelector(".cf-galpick-tile")?.click());
    await sleep(1800);
    const initShown = await page.evaluate(() => !!document.querySelector(".cf-init-row"));
    const inputFiles = fs.readdirSync(path.join(comfyDir, "input")).filter((f) => f.startsWith("lmw-gal-"));
    check(vp.name + ": picked gallery image fills the img2img box", initShown);
    check(vp.name + ": helper copied the gallery image into ComfyUI input (no download/re-upload)", inputFiles.length >= 1, inputFiles.join(","));
    check(vp.name + ": no page errors", errs.length === 0, errs.join(" | "));
    await page.close();
  }
} catch (e) { fails++; console.log("✗ e2e crashed: " + (e.stack || e)); }
await browser.close();
helperProc.kill(); siteServer.close(); sbServer.close(); lmServer.close(); mockComfy.server.close();
console.log(fails ? fails + " FAILED" : "ALL PASSED");
process.exit(fails ? 1 : 0);
