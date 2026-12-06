// Part 2 (helper 1.3.2): the ways an embedded/locked-down Chromium "has no storage" besides throwing getters.
// (a) storage APIs null, (b) indexedDB.open failing asynchronously, (c) indexedDB.open never answering, (d) quota 0 +
// setItem throwing QuotaExceededError, (e) cookies blocked + IndexedDB hanging + sessionStorage null, (f) an Android-WebView
// UA opened with window.open from a site page (popup, no address bar), plus no-storage mode (sign-in link flag, helper
// setting, "Try no-storage mode") and the diagnostics panel with "Send report to my PC".
// Original part 1 header follows.
// The real SillyTavern through the helper's gateway in a browser with NO storage ("strict storage mode"):
// Chromium with "block all cookies" (cookies off, localStorage/sessionStorage throw SecurityError) plus indexedDB made to
// throw like Firefox/Safari strict modes. Checks: ST loads (no white screen), connects to a mock LM Studio, sends a message
// and gets the reply, settings persist across reload with no browser storage, normal mode still works, Basic auth without
// cookies, credential rotation revokes cookieless sessions, unauthenticated requests get no /api.
// Needs an installed SillyTavern (run test/sillytavern.mjs with LMW_ST_HOME first) and Playwright:
//   LMW_ST_HOME=<dir> LMW_PLAYWRIGHT=<dir with node_modules/playwright> node agent-server/test/sillytavern-nostorage.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(process.env.LMW_PLAYWRIGHT || process.cwd(), "x.js"));
const { chromium } = require("playwright");
const SHOTS = process.env.LMW_SHOTS || "/workspace/screens-lmweb";
fs.mkdirSync(SHOTS, { recursive: true });
const TOKEN = "st-test-token";
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; return c; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });

const REPLY = "Hello from mock LM Studio!";
let gens = 0;
const lms = http.createServer((req, res) => {
  let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
    if (req.url === "/v1/models") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ object: "list", data: [{ id: "mock-rp-model", object: "model" }] })); }
    if (req.url === "/v1/chat/completions") {
      gens++;
      const j = JSON.parse(b || "{}");
      if (j.stream) { res.writeHead(200, { "Content-Type": "text/event-stream" }); for (const w of ["Hello ", "from ", "mock ", "LM ", "Studio!"]) res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: w } }] }) + "\n\n"); res.write("data: [DONE]\n\n"); return res.end(); }
      res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ id: "x", object: "chat.completion", model: j.model, choices: [{ index: 0, message: { role: "assistant", content: REPLY }, finish_reason: "stop" }] }));
    }
    res.writeHead(404); res.end("{}");
  });
}).listen(0, "127.0.0.1");
await new Promise((r) => lms.once("listening", r));
const lmUrl = `http://127.0.0.1:${lms.address().port}`;

const home = process.env.LMW_ST_HOME;
if (!home || !fs.existsSync(path.join(home, "config.json"))) { console.error("Set LMW_ST_HOME to a home where test/sillytavern.mjs installed SillyTavern"); process.exit(2); }
const port = await freePort(), stPort = await freePort(), gwPort = await freePort();
const cfgFile = path.join(home, "config.json");
{ const c = JSON.parse(fs.readFileSync(cfgFile, "utf8")); c.sillytavern.port = stPort; c.sillytavern.gatewayPort = gwPort; c.token = TOKEN; fs.writeFileSync(cfgFile, JSON.stringify(c)); }
// SillyTavern points at this run's mock LM Studio.
const helper = spawn(process.execPath, [path.join(here, "..", "server.js"), "--port", String(port), "--config", cfgFile, "--lmstudio-url", lmUrl, "--origin", "http://localhost:9999"], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
let out = ""; helper.stdout.on("data", (d) => (out += d)); helper.stderr.on("data", (d) => (out += d));
const H = `http://127.0.0.1:${port}`, G = `http://127.0.0.1:${gwPort}`;
const api = async (p, opts = {}) => { const r = await fetch(H + p, { ...opts, headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json", ...(opts.headers || {}) } }); return [r.status, await r.json().catch(() => null)]; };
const status = async () => (await api("/api/sillytavern"))[1];
const waitState = async (want, ms) => { const t = Date.now(); let s; while (Date.now() - t < ms) { s = await status(); if (want.includes(s?.state)) return s; await sleep(1000); } return s; };
const link = async () => G + (await api("/api/sillytavern/link", { method: "POST" }))[1].path;

// Firefox/Safari strict modes throw SecurityError from the storage getters themselves.
const THROW_STORAGE = (names) => `(() => { for (const n of ${JSON.stringify(names)}) { try { Object.defineProperty(window, n, { configurable: true, get() { throw new DOMException("The operation is insecure.", "SecurityError"); } }); } catch (e) {} } })();`;
const browser = await chromium.launch({ headless: true });
const tmpProfiles = [];
async function strictContext({ extraHTTPHeaders, storageThrows = ["indexedDB"], ...more } = {}) {
  // Chromium's own "Block all cookies" (Preferences → cookies: 2): no cookies at all, localStorage/sessionStorage throw.
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-pw-")); tmpProfiles.push(ud);
  fs.mkdirSync(path.join(ud, "Default"), { recursive: true });
  fs.writeFileSync(path.join(ud, "Default", "Preferences"), JSON.stringify({ profile: { default_content_setting_values: { cookies: 2 } } }));
  const ctx = await chromium.launchPersistentContext(ud, { headless: true, channel: "chromium", viewport: { width: 1280, height: 860 }, extraHTTPHeaders, ...more });
  if (storageThrows.length) await ctx.addInitScript(THROW_STORAGE(storageThrows));
  return ctx;
}
async function watch(page, tag) {
  const log = [];
  page.on("pageerror", (e) => log.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") log.push("console: " + m.text().slice(0, 300)); });
  page.on("response", async (r) => { if (r.status() >= 400 && new URL(r.url()).port === String(gwPort)) { const h = await r.request().allHeaders().catch(() => ({})); log.push(`${r.status()} ${r.request().method()} ${new URL(r.url()).pathname} ${r.status() === 403 ? (await r.text().catch(() => "")).slice(0, 200) : ""} referer=${(h.referer || "-").replace(/__lmw_s=[^&]+/, "__lmw_s=…")} session=${h["x-lmw-session"] ? "yes" : "no"}`); } });
  page.__log = log; page.__tag = tag;
  const pending = new Map(); page.__pending = pending;
  page.on("request", (r) => pending.set(r, r.method() + " " + r.url().replace(/__lmw_s=[^&]+/, "S") + " " + r.resourceType()));
  page.on("requestfinished", (r) => pending.delete(r)); page.on("requestfailed", (r) => pending.delete(r));
  return log;
}
async function stReady(page, ms = 120_000) {
  try {
    await page.waitForFunction(() => !document.getElementById("preloader") && document.querySelector("#send_textarea") && window.jQuery && (document.querySelectorAll("#rm_print_characters_block .character_select").length > 0 || document.querySelector(".popup")), null, { timeout: ms, polling: 500 });
    // first run: SillyTavern asks for a persona name
    const save = page.locator(".popup:visible").getByText("Save", { exact: true });
    if (await save.count()) { await save.first().click(); await page.waitForFunction(() => document.querySelectorAll("#rm_print_characters_block .character_select").length > 0, null, { timeout: 30_000 }); }
    return true;
  } catch (e) {
    console.log("NOT READY", e.message.split("\n")[0], JSON.stringify(await page.evaluate(() => ({ url: location.pathname, pre: !!document.getElementById("preloader"), block: document.getElementById("rm_print_characters_block")?.innerHTML.slice(0, 300), ready: document.readyState, shim: window.__LMW_ST_SHIM, popup: document.querySelector(".popup")?.innerText.slice(0, 200) })).catch((x) => x.message)), "\nPENDING " + [...(page.__pending || new Map()).values()].join("\n  ") + "\n" + (page.__log || []).join("\n"));
    return false;
  }
}
async function chat(page) {
  await page.evaluate(() => document.querySelector("#rm_print_characters_block .character_select").click());
  await page.waitForFunction(() => document.querySelectorAll("#chat .mes").length >= 1, null, { timeout: 30_000 });
  // Connect (Chat Completion → Custom → LM Studio), then send like a user would.
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => document.getElementById("api_button_openai")?.click());
    if (await page.waitForFunction(() => document.querySelector(".online_status_indicator.success") && getComputedStyle(document.getElementById("send_but")).display !== "none", null, { timeout: 15_000 }).then(() => true, () => false)) break;
  }
  const before = gens;
  const bots = await page.evaluate(() => document.querySelectorAll("#chat .mes[is_user='false']").length);
  await page.fill("#send_textarea", "Hi there, testing strict storage mode");
  // (on a phone/tablet browser SillyTavern's Enter makes a new line, so tap Send like a user would)
  await page.evaluate(() => document.getElementById("send_but").click());
  const got = await page.waitForFunction(([r, n]) => { const m = [...document.querySelectorAll("#chat .mes[is_user='false']")]; return m.length > n && m[m.length - 1].querySelector(".mes_text").textContent.includes(r) && getComputedStyle(document.getElementById("send_but")).display !== "none"; }, [REPLY, bots], { timeout: 60_000 }).then(() => true, () => false);
  return got && gens > before;
}
const want = (k) => !process.env.ONLY || process.env.ONLY.split(",").includes(k);
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, `st-nostorage2-${name}.png`) }).catch(() => {});
const settingsSaved = (page) => page.waitForResponse((r) => r.url().endsWith("/api/settings/save") && r.request().method() === "POST", { timeout: 20_000 }).then((r) => r.status(), () => 0);


// ---- ways storage can be "unavailable" without throwing ----
const NULL_STORAGE = (names) => `(() => { for (const n of ${JSON.stringify(names)}) { try { Object.defineProperty(window, n, { configurable: true, get() { return null; } }); } catch (e) {} } })();`;
// indexedDB.open answers with an error event later (UnknownError, like a broken/blocked backing store) or never.
const IDB_FAILS = `(() => { const mk = (hang) => function () { const r = new EventTarget(); r.readyState = "pending"; r.result = undefined; r.error = null; r.onsuccess = r.onerror = r.onupgradeneeded = r.onblocked = null;
  if (!hang) setTimeout(() => { r.error = new DOMException("Internal error opening backing store for indexedDB.open.", "UnknownError"); r.readyState = "done"; const e = new Event("error", { cancelable: true }); r.dispatchEvent(e); r.onerror && r.onerror(e); }, 60);
  return r; }; IDBFactory.prototype.open = mk(false); IDBFactory.prototype.deleteDatabase = mk(false); })();`;
const IDB_HANGS = IDB_FAILS.replace("mk(false); IDBFactory.prototype.deleteDatabase = mk(false)", "mk(true); IDBFactory.prototype.deleteDatabase = mk(true)");
const QUOTA_SETITEM = `(() => { Storage.prototype.setItem = function () { throw new DOMException("Setting the value exceeded the quota.", "QuotaExceededError"); }; })();`;
const WV_UA = "Mozilla/5.0 (Linux; Android 14; SM-T220 Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/153.0.7000.10 Safari/537.36";
const diagDir = path.join(home, "sillytavern-diag");
const diagFiles = () => { try { return fs.readdirSync(diagDir).filter((f) => f.endsWith(".json")); } catch { return []; } };

async function scenario(name, label, { ctx, init = [], cdp, open, expect = {} }) {
  let page;
  try {
    for (const sc of init) await ctx.addInitScript(sc);
    page = open ? null : await ctx.newPage();
    if (page) { await watch(page, name); if (cdp) await cdp(page); await page.goto(await link()); }
    else { page = await open(ctx); await watch(page, name); }
    const loaded = await stReady(page);
    const D = await page.evaluate(() => window.__LMW_ST_SHIM && { apis: window.__LMW_ST_SHIM.apis, shimmed: window.__LMW_ST_SHIM.shimmed, force: window.__LMW_ST_SHIM.force, sid: window.__LMW_ST_SHIM.sid }).catch(() => null);
    console.log(`     ${name}: ${JSON.stringify(D)}`);
    ok(loaded, `${label}: SillyTavern loads`);
    for (const k of expect.shimmed || []) ok(D?.shimmed?.includes(k), `${label}: ${k} replaced in memory`);
    if (expect.idb) ok(expect.idb.test(D?.apis?.indexedDB || ""), `${label}: IndexedDB detected as ${D?.apis?.indexedDB}`);
    if (expect.sid != null) ok(D?.sid === expect.sid, `${label}: ${expect.sid ? "cookieless session" : "cookie sign-in"}`);
    if (expect.force != null) ok(D?.force === expect.force, `${label}: no-storage mode ${expect.force ? "on" : "off"}`);
    if (loaded) ok(await chat(page), `${label}: message → LM Studio (mock) → reply`);
    ok(!(await page.$("#lmw-st-diag")), `${label}: no diagnostics panel`);
    await shot(page, name);
    if (fails) console.log((page.__log || []).join("\n"));
  } catch (e) { ok(false, `${label}: ${e.message}`); if (page) await shot(page, name + "-error"); }
  await ctx.close().catch(() => {});
}
const newCtx = (o = {}) => browser.newContext({ viewport: { width: 1280, height: 860 }, ...o });

try {
  for (let i = 0; i < 50 && !/rig helper v/.test(out); i++) await sleep(100);
  await api("/api/sillytavern/config", { method: "POST", body: JSON.stringify({ forceNoStorage: false }) });
  await api("/api/sillytavern/start", { method: "POST" });
  const s = await waitState(["running", "error"], 180_000);
  ok(s?.state === "running" && s.forceNoStorage === false, `SillyTavern ${s?.version} running, no-storage mode setting reported`);
  await api("/api/sillytavern/preset", { method: "POST" });

  if (want("normal")) await scenario("normal", "normal browser", { ctx: await newCtx(), expect: { sid: false, force: false } });
  if (want("a")) await scenario("a-null", "(a) storage APIs null", { ctx: await newCtx(), init: [NULL_STORAGE(["localStorage", "sessionStorage", "indexedDB"])], expect: { shimmed: ["localStorage", "sessionStorage", "indexedDB"], idb: /missing \(null\)/ } });
  if (want("b")) await scenario("b-idb-fails", "(b) indexedDB.open fails asynchronously", { ctx: await newCtx(), init: [IDB_FAILS], expect: { shimmed: ["indexedDB"], idb: /open fails \(UnknownError/ } });
  if (want("c")) await scenario("c-idb-hangs", "(c) indexedDB.open never answers", { ctx: await newCtx(), init: [IDB_HANGS], expect: { shimmed: ["indexedDB"], idb: /hangs/ } });
  if (want("d")) await scenario("d-quota0", "(d) quota 0 + setItem QuotaExceededError", { ctx: await newCtx(), init: [QUOTA_SETITEM], cdp: async (page) => { const c = await page.context().newCDPSession(page); await c.send("Storage.overrideQuotaForOrigin", { origin: G, quotaSize: 0 }); }, expect: { shimmed: ["localStorage", "sessionStorage", "indexedDB"] } });
  if (want("e")) await scenario("e-strict-all", "(e) cookies blocked + IndexedDB hangs + sessionStorage null", { ctx: await strictContext({ storageThrows: [] }), init: [IDB_HANGS, NULL_STORAGE(["sessionStorage"])], expect: { shimmed: ["localStorage", "sessionStorage", "indexedDB"], sid: true } });
  if (want("f")) {
    // a stand-in for the LMStudio-Web site (the helper's allowed origin) that opens SillyTavern like its button does
    const site = http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end(`<!doctype html><meta name=viewport content="width=device-width"><button id=open>Open SillyTavern</button><script>
      document.getElementById("open").onclick = async () => { const w = window.open("about:blank", "_blank"); try { w.document.body.textContent = "Signing you in to SillyTavern…"; } catch {}
        const lk = await (await fetch(${JSON.stringify(H)} + "/api/sillytavern/link", { method: "POST", headers: { Authorization: "Bearer ${TOKEN}", "Content-Type": "application/json" } })).json();
        try { w.opener = null; } catch {} w.location.replace(${JSON.stringify(G)} + lk.path); };</script>`); }).listen(9999, "127.0.0.1");
    await new Promise((r) => site.once("listening", r));
    const ctx = await strictContext({ storageThrows: [], userAgent: WV_UA, viewport: { width: 800, height: 1280 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
    await scenario("f-webview-popup", "(f) Android-WebView-like Chrome 153, opened by window.open from the site", { ctx, init: [NULL_STORAGE(["localStorage", "sessionStorage", "indexedDB"])], expect: { shimmed: ["localStorage", "sessionStorage", "indexedDB"], sid: true },
      open: async (c) => { const p = await c.newPage(); await p.goto("http://localhost:9999/"); const [pop] = await Promise.all([c.waitForEvent("page"), p.click("#open")]); await pop.waitForURL(/__lmw_s=/, { timeout: 30_000 }); return pop; } });
    site.close();
  }
  if (want("force")) {
    await scenario("force-link", "no-storage mode from the sign-in link (?lmw-nostorage=1)", { ctx: await newCtx(), open: async (c) => { const p = await c.newPage(); await p.goto((await link()) + "&lmw-nostorage=1"); return p; }, expect: { force: true, shimmed: ["localStorage", "sessionStorage", "indexedDB", "caches"] } });
    await api("/api/sillytavern/config", { method: "POST", body: JSON.stringify({ forceNoStorage: true }) });
    ok((await status()).forceNoStorage === true, "helper setting 'Always use no-storage mode' saved");
    await scenario("force-setting", "no-storage mode from the helper setting", { ctx: await newCtx(), expect: { force: true, shimmed: ["localStorage", "sessionStorage", "indexedDB"] } });
    await api("/api/sillytavern/config", { method: "POST", body: JSON.stringify({ forceNoStorage: false }) });
    await scenario("force-off", "setting off again", { ctx: await newCtx(), expect: { force: false } });
  }
  if (want("diag")) {
    // SillyTavern can't start (its main script is blocked): the diagnostics panel appears instead of a blank page.
    const before = diagFiles().length;
    const ctx = await strictContext({ storageThrows: [], userAgent: WV_UA });
    await ctx.addInitScript(NULL_STORAGE(["localStorage", "sessionStorage", "indexedDB"]));
    await ctx.route(/\/script\.js(\?|$)/, (r) => r.abort());
    const page = await ctx.newPage(); await watch(page, "diag");
    await page.goto(await link());
    const shown = await page.waitForSelector("#lmw-st-diag", { timeout: 25_000 }).then(() => true, () => false);
    ok(shown, "SillyTavern can't start → diagnostics panel (no blank page)");
    const txt = shown ? await page.textContent("#lmw-st-diag") : "";
    ok(/Couldn't load script \/script\.js/.test(txt) && /localStorage missing \(null\)/.test(txt) && /cookieless session/.test(txt) && /Chrome\/153/.test(txt), "panel shows the failed script, storage state, sign-in and browser");
    await shot(page, "diagnostics-panel");
    await page.click("#lmw-st-diag button:has-text(\"Send report to my PC\")");
    ok(await page.waitForFunction(() => /Sent\. Saved on your PC/.test(document.getElementById("lmw-st-diag")?.textContent || ""), null, { timeout: 10_000 }).then(() => true, () => false), "Send report to my PC → saved") || console.log("     panel:", (await page.textContent("#lmw-st-diag").catch(() => "")).slice(0, 600));
    const files = diagFiles();
    const rep = files.length > before ? JSON.parse(fs.readFileSync(path.join(diagDir, files.sort().pop()), "utf8")) : null;
    ok(rep && /Chrome\/153/.test(rep.report.ua) && rep.report.shimmed.includes("localStorage") && rep.via === "session", `report saved in ${diagDir}`);
    ok((await status()).diagReports >= 1 && /diagnostics from a browser saved/.test((await api("/api/sillytavern/logs"))[1].lines.map((l) => l.line).join("\n")), "helper status + one log line");
    await shot(page, "diagnostics-sent");
    await page.click("#lmw-st-diag button:has-text(\"Try no-storage mode\")");
    await page.waitForFunction(() => window.__LMW_ST_SHIM && window.__LMW_ST_SHIM.force === true, null, { timeout: 20_000 }).catch(() => {});
    ok(await page.evaluate(() => window.__LMW_ST_SHIM?.force === true && !/lmw-nostorage/.test(location.search) && /__lmw_s=/.test(location.search)), "Try no-storage mode → remembered for the session, URL cleaned");
    await ctx.unroute(/\/script\.js(\?|$)/);
    await page.reload();
    ok(await stReady(page) && await page.evaluate(() => window.__LMW_ST_SHIM?.force === true), "after reload: still no-storage mode, SillyTavern loads");
    ok(await chat(page), "no-storage mode (cookieless): chat works");
    await shot(page, "diag-then-nostorage");
    await page.goto(page.url().replace(/\?/, "?lmw-nostorage=0&"));
    ok(await stReady(page) && await page.evaluate(() => window.__LMW_ST_SHIM?.force === false), "?lmw-nostorage=0 turns it off again");
    const unauth = await fetch(G + "/__lmw/diag", { method: "POST", body: "{}" });
    ok(unauth.status === 401, "diagnostics upload needs sign-in");
    await ctx.close();
  }
} catch (e) { console.error(e); fails++; }
finally {
  await browser.close().catch(() => {});
  await api("/api/sillytavern/stop", { method: "POST" }).catch(() => {});
  helper.kill("SIGTERM"); await sleep(1500); lms.close();
  for (const d of tmpProfiles) fs.rmSync(d, { recursive: true, force: true });
}
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
