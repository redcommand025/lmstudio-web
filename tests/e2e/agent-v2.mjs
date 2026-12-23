// Headless Chromium e2e test for Agent mode v2.0.0:
// - Task checklist card (plan_tasks)
// - Memory tool pills (save_memory / recall_memory)
// - Sub-task card (spawn_subtask / check_subtask)
// - Inline browser screenshots (normal progressive + 600 kbps tap-to-load)
// - Scheduled Routines panel (create, pause/resume, run-now, history, unread badge)
// - Desktop (1440x900), Mobile (390x844), Small Mobile (360x740): 0 console/page errors, 0 native dialogs, 0 horizontal overflow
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
const SHOTS = "/workspace/lmweb-agent-v2-shots";
fs.mkdirSync(SHOTS, { recursive: true });

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fails = 0;
const check = (label, cond, extra = "") => {
  if (!cond) fails++;
  console.log((cond ? "✓ " : "✗ ") + label + (extra ? " — " + extra : ""));
};

function makeTestPng(w = 640, h = 360) {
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
      const band = y < 44 ? 38 : 20;
      raw[o] = band + Math.round((x / w) * 65);
      raw[o + 1] = band + Math.round((y / h) * 55);
      raw[o + 2] = band + 100;
    }
  }
  const idat = zlib.deflateSync(raw, { level: 3 });
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

const PNG_B64 = makeTestPng(640, 360).toString("base64");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-agentv2-e2e-"));
const cfgDir = path.join(tmp, "helper-cfg");
const wsDir = path.join(tmp, "ws");
fs.mkdirSync(cfgDir, { recursive: true });
fs.mkdirSync(wsDir, { recursive: true });

// 1. Mock LM Studio server
const lmPort = await freePort();
const lmSrv = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.url === "/v1/models" || req.url === "/api/v1/models" || req.url === "/api/v0/models") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ data: [{ id: "qwen2.5-coder-14b", key: "qwen2.5-coder-14b", state: "loaded", max_context_length: 32768 }], models: [{ key: "qwen2.5-coder-14b", state: "loaded", max_context_length: 32768 }] }));
  }
  if (req.url === "/v1/chat/completions" && req.method === "POST") {
    let body = ""; req.on("data", (c) => body += c);
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "Routine summary: repository is clean, 0 failing tests, ready for deployment." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 40, completion_tokens: 18 },
      }));
    });
    return;
  }
  res.writeHead(404); res.end("{}");
});
await new Promise((r) => lmSrv.listen(lmPort, "127.0.0.1", r));

// 2. Start real rig helper v2.0.0
const helperPort = await freePort();
const sitePort = await freePort();
const helperToken = "e2e-agentv2-" + crypto.randomBytes(6).toString("hex");
const siteOrigin = `http://127.0.0.1:${sitePort}`;
const helperUrl = `http://127.0.0.1:${helperPort}`;

fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({
  port: helperPort,
  host: "127.0.0.1",
  token: helperToken,
  workspaceRoots: [wsDir],
  allowedOrigins: [siteOrigin],
  lmstudioUrl: `http://127.0.0.1:${lmPort}`,
  proxyLmStudio: true,
}, null, 2));

const helperProc = spawn(process.execPath, [path.join(REPO, "agent-server", "server.js"), "--config", path.join(cfgDir, "config.json"), "--no-panic-window", "--no-tailscale-check"], {
  env: { ...process.env, LMW_AGENT_HOME: cfgDir },
  stdio: ["ignore", "pipe", "pipe"],
});

for (let i = 0; i < 60; i++) {
  try { const r = await fetch(helperUrl + "/health"); if (r.ok) break; } catch {}
  await sleep(150);
}

// 3. Static site server
const MIME = { ".html": "text/html", ".js": "application/javascript", ".mjs": "application/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png" };
const siteSrv = http.createServer((req, res) => {
  const u = new URL(req.url, siteOrigin);
  const p = u.pathname;
  let file = path.join(REPO, p === "/" ? "index.html" : p.replace(/^\/+/, ""));
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end("Not found"); }
  const ext = path.extname(file);
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => siteSrv.listen(sitePort, "127.0.0.1", r));

let browser;
try {
  browser = await puppeteer.launch({ executablePath: CHROME, headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-gpu"] });
  const page = await browser.newPage();
  const consoleErrs = [];
  const pageErrs = [];
  let nativeDialogs = 0;

  page.on("console", (m) => { if (m.type() === "error" && !/favicon|Failed to load resource/.test(m.text())) consoleErrs.push(m.text()); });
  page.on("pageerror", (e) => pageErrs.push(String(e)));
  page.on("dialog", async (d) => { nativeDialogs++; await d.dismiss(); });

  await page.evaluateOnNewDocument(({ helperUrl, helperToken, pngB64 }) => {
    const now = new Date().toISOString();
    const convId = "00000000-0000-4000-8000-0000000000aa";
    const db = {
      user_settings: [{
        user_id: "u1",
        server_url: helperUrl + "/lmstudio",
        api_token: helperToken,
        agent_url: helperUrl,
        agent_token: helperToken,
        default_model: "qwen2.5-coder-14b",
        comfy_prefs: {},
        agent_prefs: { dataSaver: "off", autoApprove: { readOnly: true, memory: true, tools: [] } },
      }],
      conversations: [
        { id: convId, user_id: "u1", title: "Agent v2.0.0 audit", mode: "agent", model: "qwen2.5-coder-14b", created_at: now, updated_at: now },
      ],
      messages: [
        { id: "m1", conversation_id: convId, role: "user", content: "Audit the repo, save my dark-theme preference, run a background dependency check, and capture the docs homepage.", archived: false, created_at: new Date(Date.now() - 9000).toISOString() },
        {
          id: "m2", conversation_id: convId, role: "assistant", archived: false, created_at: new Date(Date.now() - 8000).toISOString(),
          content: "I'll track the steps with a live checklist, save your preference, spin up a read-only sub-task for the dependency audit, and capture the docs page.",
          tool_calls: [
            { id: "tc_plan", type: "function", function: { name: "plan_tasks", arguments: JSON.stringify({ title: "Agent v2.0.0 audit", tasks: [{ id: "t1", title: "Save user theme preference", status: "done" }, { id: "t2", title: "Run background dependency sub-task", status: "done", note: "0 vulnerabilities" }, { id: "t3", title: "Capture docs screenshot", status: "in_progress" }, { id: "t4", title: "Summarize findings", status: "pending" }] }) } },
            { id: "tc_mem", type: "function", function: { name: "save_memory", arguments: JSON.stringify({ fact: "User prefers Obsidian Slate dark themes", category: "preference" }) } },
            { id: "tc_sub", type: "function", function: { name: "check_subtask", arguments: JSON.stringify({ id: "sub_demo01", wait: true }) } },
            { id: "tc_brw", type: "function", function: { name: "browser_screenshot", arguments: JSON.stringify({ full_page: false }) } },
          ],
        },
        {
          id: "m3", conversation_id: convId, role: "tool", tool_call_id: "tc_plan", name: "plan_tasks", archived: false, created_at: new Date(Date.now() - 7000).toISOString(),
          content: "Checklist updated (2/4 done)",
          meta: {
            status: "done",
            display: {
              checklist: {
                title: "Agent v2.0.0 audit",
                done: 2,
                total: 4,
                tasks: [
                  { id: "t1", title: "Save user theme preference", status: "done" },
                  { id: "t2", title: "Run background dependency sub-task", status: "done", note: "0 vulnerabilities" },
                  { id: "t3", title: "Capture docs screenshot", status: "in_progress" },
                  { id: "t4", title: "Summarize findings", status: "pending" },
                ],
              },
            },
          },
        },
        {
          id: "m4", conversation_id: convId, role: "tool", tool_call_id: "tc_mem", name: "save_memory", archived: false, created_at: new Date(Date.now() - 6000).toISOString(),
          content: "Saved to memory as [m:11223344].",
          meta: { status: "done" },
        },
        {
          id: "m5", conversation_id: convId, role: "tool", tool_call_id: "tc_sub", name: "check_subtask", archived: false, created_at: new Date(Date.now() - 5000).toISOString(),
          content: "Sub-task finished: 0 outdated packages, 0 vulnerabilities.",
          meta: {
            status: "done",
            display: {
              subtask: {
                id: "sub_demo01",
                title: "Dependency & license audit",
                readOnly: true,
                status: "done",
                steps: 3,
                durationMs: 4200,
                summary: "Checked package.json and agent-server/package.json.\n- 3 runtime dependencies (@modelcontextprotocol/sdk, diff, undici)\n- 0 critical or high advisories\n- Build freshness verified",
              },
            },
          },
        },
        {
          id: "m6", conversation_id: convId, role: "tool", tool_call_id: "tc_brw", name: "browser_screenshot", archived: false, created_at: new Date(Date.now() - 4000).toISOString(),
          content: "URL: https://docs.example.com\nTitle: Docs",
          meta: { status: "done", display: { image: { mime: "image/png", data: pngB64 } } },
        },
      ],
      memories: [{ id: "11223344-0000-4000-8000-000000000000", user_id: "u1", content: "[preference] User prefers Obsidian Slate dark themes", enabled: true, source: "assistant", created_at: now }],
      context_summaries: [],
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
        filter() { return api; },
        order(col, opts) { q._order = { col, asc: opts?.ascending !== false }; return api; },
        range() { return api; }, limit() { return api; },
        single() { q._single = true; return api; },
        maybeSingle() { q._single = true; return api; },
        then(resolve) {
          const arr = db[table] || (db[table] = []);
          let out;
          if (q._op === "insert") { const added = q._payload.map((r) => ({ id: r.id || (table + "-" + (seq++)), user_id: "u1", created_at: now, updated_at: now, ...r })); arr.push(...added); out = q._single ? added[0] : added; }
          else if (q._op === "upsert") { for (const r of q._payload) { const i = arr.findIndex((x) => (r.user_id && x.user_id === r.user_id) || (r.id && x.id === r.id)); if (i >= 0) Object.assign(arr[i], r); else arr.push({ user_id: "u1", ...r }); } out = q._single ? arr[0] : arr; }
          else if (q._op === "update") { const hits = arr.filter((r) => q._filters.every((f) => f(r))); hits.forEach((r) => Object.assign(r, q._payload)); out = q._single ? hits[0] : hits; }
          else if (q._op === "delete") { db[table] = arr.filter((r) => !q._filters.every((f) => f(r))); out = []; }
          else { let rows = arr.filter((r) => q._filters.every((f) => f(r))); if (q._order) rows = rows.slice().sort((a, b) => (a[q._order.col] > b[q._order.col] ? 1 : a[q._order.col] < b[q._order.col] ? -1 : 0) * (q._order.asc ? 1 : -1)); out = q._single ? (rows[0] || null) : rows; }
          resolve({ data: out, error: null });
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
  }, { helperUrl, helperToken, pngB64: PNG_B64 });

  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(siteOrigin + "/", { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#mode-btn", { timeout: 15000 });
  await sleep(400);

  // Switch to Agent mode
  await page.click("#mode-btn");
  await page.waitForSelector("#mode-opt-agent", { timeout: 5000 });
  await page.click("#mode-opt-agent");
  await page.waitForFunction(() => document.body.classList.contains("agent-mode") && !!window.Agent, { timeout: 15000 });
  await sleep(400);

  // Open the Agent conversation from sidebar
  await page.waitForSelector("#conv-list .conv", { timeout: 10000 });
  await page.click("#conv-list .conv");
  await page.waitForSelector(".task-checklist-card", { timeout: 10000 });
  await sleep(500);

  // Verify desktop cards
  const desk = await page.evaluate(() => {
    const cl = document.querySelector(".task-checklist-card");
    const mem = document.querySelector(".tool-card.mem-pill");
    const sub = document.querySelector(".subtask-card");
    const shot = document.querySelector(".tc-shot-img");
    const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
    return {
      hasChecklist: !!cl,
      clProg: cl?.querySelector(".cl-prog")?.textContent?.trim(),
      hasMemPill: !!mem,
      hasSubtask: !!sub,
      subTitle: sub?.querySelector(".sub-title")?.textContent?.trim(),
      hasInlineShot: !!shot,
      overflow,
    };
  });
  check("Desktop: Task checklist card rendered (2/4)", desk.hasChecklist && desk.clProg === "2/4", JSON.stringify(desk));
  check("Desktop: Memory tool pill rendered", desk.hasMemPill);
  check("Desktop: Sub-task card rendered", desk.hasSubtask && desk.subTitle === "Dependency & license audit");
  check("Desktop: Inline browser screenshot auto-rendered in Off mode", desk.hasInlineShot);
  check("Desktop (1440px): 0 horizontal overflow", !desk.overflow);

  await page.screenshot({ path: path.join(SHOTS, "desktop-agent-cards.png") });

  // Test collapsible checklist toggle
  await page.click(".cl-head");
  const clCollapsed = await page.evaluate(() => document.querySelector(".task-checklist-card")?.classList.contains("collapsed"));
  check("Checklist collapses cleanly on click", clCollapsed);
  await page.click(".cl-head");

  // Open Routines panel via topbar button
  await page.click("#agent-routines-btn");
  await page.waitForSelector("#agent-settings:not(.hidden)", { timeout: 5000 });
  await sleep(400);

  // Create a routine via in-page form
  await page.click("#rt-new-btn");
  await page.type("#rt-name", "Daily repo health check");
  await page.click('[data-rt-preset="@daily 09:00"]');
  await page.type("#rt-prompt", "Check git status and summarize open work.");
  await page.click("#rt-save-btn");
  await page.waitForSelector(".rt-card", { timeout: 8000 });
  await sleep(300);

  // Run the routine now against mock LM Studio
  await page.click("[data-rt-run]");
  await page.waitForSelector(".rt-hist-btn", { timeout: 10000 });
  await sleep(400);

  const rtCheck = await page.evaluate(() => ({
    cardCount: document.querySelectorAll(".rt-card").length,
    badge: document.querySelector("#routines-badge")?.textContent?.trim(),
    histBtn: document.querySelector(".rt-hist-btn")?.textContent?.trim(),
  }));
  check("Routines: created, ran on demand, and surfaced unread badge", rtCheck.cardCount === 1 && rtCheck.badge === "1" && rtCheck.histBtn?.includes("1"), JSON.stringify(rtCheck));

  await page.click(".rt-hist-btn");
  await sleep(350);
  await page.screenshot({ path: path.join(SHOTS, "desktop-routines-modal.png") });

  await page.click("[data-rt-toggle]");
  await sleep(300);
  const paused = await page.evaluate(() => document.querySelector(".rt-card")?.classList.contains("paused"));
  check("Routines: pause toggle works", paused);

  await page.click('.as-tab[data-tab="approvals"]');
  const hasApMem = await page.evaluate(() => !!document.querySelector("#ap-memory"));
  check("Approvals tab has #ap-memory toggle", hasApMem);

  await page.click('.as-tab[data-tab="connection"]');
  const hasBrw = await page.evaluate(() => !!document.querySelector("#ag-browser-persist") && !!document.querySelector("#ag-browser-clear") && !!document.querySelector("#ag-search-endpoint"));
  check("Connection tab has persistent browser profile & search endpoint controls", hasBrw);

  await page.click("#agent-settings-close");
  await sleep(250);

  // Switch to 600 kbps mode via real Settings UI and verify tap-to-load browser screenshot + mobile viewports (390px & 360px)
  await page.click("#open-settings");
  await page.waitForSelector("#set-net", { timeout: 5000 });
  await page.evaluate(() => { const d = document.querySelector("#set-net"); if (d) d.open = true; });
  await page.click("#net-seg [data-net=ultra]");
  await sleep(250);
  await page.keyboard.press("Escape");
  await sleep(200);
  await page.evaluate(() => window.Agent.rerender(window.Agent._state.cur));
  await sleep(250);
  const tapBtn = await page.evaluate(() => document.querySelector(".tc-load-shot")?.textContent?.trim() || "");
  check("600 kbps mode: browser screenshot switches to tap-to-load button", tapBtn.includes("Load screenshot"), tapBtn);

  // 390px mobile check + screenshot
  await page.setViewport({ width: 390, height: 844 });
  await sleep(350);
  const mob390 = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    scrollW: document.documentElement.scrollWidth,
    innerW: window.innerWidth,
  }));
  check("Mobile (390px): 0 horizontal overflow on Agent cards", !mob390.overflow, JSON.stringify(mob390));
  await page.screenshot({ path: path.join(SHOTS, "mobile-390-agent-cards.png") });

  // Open Routines modal at 390px and screenshot
  await page.click("#agent-routines-btn");
  await sleep(400);
  const mob390Rt = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
  }));
  check("Mobile (390px): 0 horizontal overflow on Routines modal", !mob390Rt.overflow);
  await page.screenshot({ path: path.join(SHOTS, "mobile-390-routines.png") });

  // 360px small phone check
  await page.setViewport({ width: 360, height: 740 });
  await sleep(300);
  const mob360Rt = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  await page.click("#agent-settings-close");
  await sleep(200);
  const mob360Chat = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  check("Small Mobile (360px): 0 horizontal overflow (modal & chat)", !mob360Rt && !mob360Chat);

  check("0 console errors", consoleErrs.length === 0, consoleErrs.join(" | "));
  check("0 page errors", pageErrs.length === 0, pageErrs.join(" | "));
  check("0 native dialogs (alert/confirm/prompt)", nativeDialogs === 0);
} finally {
  try { await browser?.close(); } catch {}
  try { helperProc.kill("SIGTERM"); } catch {}
  try { lmSrv.close(); } catch {}
  try { siteSrv.close(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(fails ? `\n${fails} CHECK(S) FAILED` : "\nALL AGENT V2 E2E CHECKS PASSED!");
process.exit(fails ? 1 : 0);
