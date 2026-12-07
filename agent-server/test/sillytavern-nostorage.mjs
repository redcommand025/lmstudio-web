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
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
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
async function strictContext({ extraHTTPHeaders, storageThrows = ["indexedDB"] } = {}) {
  // Chromium's own "Block all cookies" (Preferences → cookies: 2): no cookies at all, localStorage/sessionStorage throw.
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-pw-")); tmpProfiles.push(ud);
  fs.mkdirSync(path.join(ud, "Default"), { recursive: true });
  fs.writeFileSync(path.join(ud, "Default", "Preferences"), JSON.stringify({ profile: { default_content_setting_values: { cookies: 2 } } }));
  const ctx = await chromium.launchPersistentContext(ud, { headless: true, channel: "chromium", viewport: { width: 1280, height: 860 }, extraHTTPHeaders });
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
  await page.press("#send_textarea", "Enter");
  const got = await page.waitForFunction(([r, n]) => { const m = [...document.querySelectorAll("#chat .mes[is_user='false']")]; return m.length > n && m[m.length - 1].querySelector(".mes_text").textContent.includes(r) && getComputedStyle(document.getElementById("send_but")).display !== "none"; }, [REPLY, bots], { timeout: 60_000 }).then(() => true, () => false);
  return got && gens > before;
}
const want = (k) => !process.env.ONLY || process.env.ONLY.split(",").includes(k);
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, `st-nostorage-${name}.png`) }).catch(() => {});
const settingsSaved = (page) => page.waitForResponse((r) => r.url().endsWith("/api/settings/save") && r.request().method() === "POST", { timeout: 20_000 }).then((r) => r.status(), () => 0);

try {
  for (let i = 0; i < 50 && !/rig helper v/.test(out); i++) await sleep(100);
  await api("/api/sillytavern/start", { method: "POST" });
  const s = await waitState(["running", "error"], 180_000);
  ok(s?.state === "running", `SillyTavern ${s?.version} running`);
  await api("/api/sillytavern/preset", { method: "POST" });

  // ---- unauthenticated ----
  if (want("unauth")) {
  const st = async (p, o = {}) => (await fetch(G + p, { redirect: "manual", ...o })).status;
  ok(await st("/") === 401, "no sign-in: / → 401");
  ok(await st("/csrf-token") === 401 && await st("/version") === 401, "no sign-in: /csrf-token, /version → 401");
  ok(await st("/api/settings/get", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }) === 401, "no sign-in: POST /api/settings/get → 401");
  ok(await st("/api/characters/all", { method: "POST" }) === 401 && await st("/api/ping", { method: "POST" }) === 401, "no sign-in: other /api → 401");
  ok(await st("/script.js") === 200 && await st("/lib.js") === 200 && await st("/css/fontawesome.min.css") === 200, "no sign-in: SillyTavern's own static frontend files load (ES modules can't carry a session)");
  ok(await st("/css/user.css") === 401 && await st("/index.html") === 401 && await st("/login") === 401, "no sign-in: user.css, index.html, /login stay private");
  ok(await st("/characters/default_Seraphina.png") === 401 && await st("/thumbnail?type=avatar&file=default_Seraphina.png") === 401 && await st("/backgrounds/__transparent.png") === 401, "no sign-in: character/avatar/background files stay private");
  ok(await st("/..%2f..%2fconfig.yaml") === 401 && await st("/scripts/..%2f..%2fconfig.yaml") === 401 && await st("/%2e%2e/config.yaml") === 401, "no sign-in: path traversal refused");
  ok(await st("/api/settings/get", { method: "POST", headers: { "X-LMW-Session": "A".repeat(43) } }) === 401 && await st("/?__lmw_s=" + "B".repeat(43)) === 401, "made-up session ids → 401");
  ok(await st("/api/settings/get", { method: "POST", headers: { Referer: G + "/?__lmw_s=" + "C".repeat(43) } }) === 401, "a Referer never authorizes a POST");
  }

  // ---- normal browser (regression) ----
  if (want("normal")) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await ctx.newPage(); const log = await watch(page, "normal");
    await page.goto(await link());
    ok(await stReady(page), "normal mode: SillyTavern loads");
    ok(!/__lmw_s=/.test(page.url()) && (await ctx.cookies()).some((c) => c.name === "lmw_st"), "normal mode: cookie sign-in, no session in the URL");
    ok(await page.evaluate(() => window.__LMW_ST_SHIM && window.__LMW_ST_SHIM.shimmed.length === 0), "normal mode: storage shim does nothing");
    ok(await chat(page), "normal mode: message → LM Studio (mock) → reply");
    await shot(page, "normal");
    if (fails) console.log(log.join("\n"));
    await ctx.close();
  }

  // ---- strict: no cookies, no storage, via the one-time link ----
  let strictSid = "";
  if (want("strict")) {
    const ctx = await strictContext();
    const page = await ctx.newPage(); const log = await watch(page, "strict");
    const probe = await page.goto(G + "/__lmw/ping").then(() => page.evaluate(() => { const o = {}; for (const k of ["localStorage", "sessionStorage", "indexedDB"]) { try { window[k]; o[k] = "ok"; } catch (e) { o[k] = e.name; } } o.cookieEnabled = navigator.cookieEnabled; return o; }));
    ok(probe.localStorage === "SecurityError" && probe.sessionStorage === "SecurityError" && probe.indexedDB === "SecurityError", `strict browser really has no storage ${JSON.stringify(probe)}`);
    await page.goto(await link());
    const loaded = await stReady(page);
    await shot(page, "strict-loaded");
    ok(loaded, "strict mode: SillyTavern loads (no white screen)");
    strictSid = new URL(page.url()).searchParams.get("__lmw_s") || "";
    ok(/^[A-Za-z0-9_-]{43}$/.test(strictSid) && (await ctx.cookies()).length === 0, "strict mode: cookieless gateway session (256-bit id in the URL), no cookies stored");
    const shim = await page.evaluate(() => window.__LMW_ST_SHIM?.shimmed || []);
    ok(["localStorage", "sessionStorage", "indexedDB"].every((k) => shim.includes(k)), `strict mode: in-memory storage installed (${shim.join(", ")})`);
    ok(await page.evaluate(async () => { const db = await new Promise((res, rej) => { const r = indexedDB.open("lmw-e2e", 1); r.onupgradeneeded = () => r.result.createObjectStore("s"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); await new Promise((res) => { const t = db.transaction("s", "readwrite"); t.objectStore("s").put("v", "k"); t.oncomplete = res; }); return await new Promise((res) => { const g = db.transaction("s").objectStore("s").get("k"); g.onsuccess = () => res(g.result === "v"); }); }), "strict mode: IndexedDB works (in memory)");
    ok(await chat(page), "strict mode: message → LM Studio (mock) → reply");
    await shot(page, "strict-chat");
    // settings: one server-side (power-user setting saved via /api/settings/save with CSRF + ST session) and one localStorage key
    const was = await page.evaluate(() => jQuery("#fast_ui_mode").prop("checked"));
    const saved = settingsSaved(page);
    await page.evaluate((v) => { jQuery("#fast_ui_mode").prop("checked", v).trigger("change"); localStorage.setItem("lmw-e2e", "kept-" + v); }, !was);
    ok(await saved === 200, "strict mode: settings save (CSRF + SillyTavern session via the gateway's cookie jar)");
    await sleep(2500); // localStorage shim flush is debounced
    await page.reload();
    ok(await stReady(page), "strict mode: reload keeps the session");
    const after = await page.evaluate(() => ({ fast: jQuery("#fast_ui_mode").prop("checked"), ls: localStorage.getItem("lmw-e2e") }));
    ok(after.fast === !was, "strict mode: server-side setting survived the reload");
    ok(after.ls === "kept-" + !was, "strict mode: localStorage (shim) survived the reload");
    await page.evaluate((v) => jQuery("#fast_ui_mode").prop("checked", v).trigger("change"), was); await sleep(2500);
    // a same-origin navigation without the query (e.g. location.href = "/") keeps the session through the Referer
    await page.evaluate(() => { location.href = "/"; });
    ok(await stReady(page) && new URL(page.url()).searchParams.get("__lmw_s") === strictSid, "strict mode: navigating to / keeps the session");
    ok(!(await page.$("#lmw-st-diag")), "strict mode: no diagnostics panel");
    await shot(page, "strict-reloaded");
    if (fails) console.log(log.join("\n"));
    await ctx.close();
  }

  // ---- cookies allowed, storage throws (e.g. Firefox/Safari storage blocked for the site) ----
  if (want("cookies")) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    await ctx.addInitScript(THROW_STORAGE(["localStorage", "sessionStorage", "indexedDB"]));
    const page = await ctx.newPage(); const log = await watch(page, "storage-throws");
    await page.goto(await link());
    ok(await stReady(page), "cookies on, storage throwing: SillyTavern loads");
    ok(!/__lmw_s=/.test(page.url()), "cookies on: the cookie is used, no URL session");
    await page.evaluate(() => localStorage.setItem("lmw-e2e2", "cookie-kept")); await sleep(2500);
    await page.reload(); await stReady(page);
    ok(await page.evaluate(() => localStorage.getItem("lmw-e2e2")) === "cookie-kept", "cookies on, storage throwing: localStorage (shim) survives reload");
    await shot(page, "cookies-storage-throws");
    if (fails) console.log(log.join("\n"));
    await ctx.close();
  }

  // ---- preferences are shared by every sign-in (helper 1.5.0: one store, not per gateway session) ----
  if (want("strict") && want("cookies")) {
    const c1 = await strictContext(); const p1 = await c1.newPage();
    await p1.goto(await link()); await stReady(p1);
    const sid2 = new URL(p1.url()).searchParams.get("__lmw_s") || "";
    ok(sid2 && sid2 !== strictSid, "fresh one-time link in a cookieless browser → a NEW gateway session");
    ok(await p1.evaluate(() => localStorage.getItem("lmw-e2e")) !== null, "cookieless: the preference set in the previous sign-in is still there");
    await p1.evaluate(() => { localStorage.setItem("lmw-e2e-new", "from-session-2"); localStorage.removeItem("lmw-e2e"); }); await sleep(2500);
    await c1.close();
    const c2 = await strictContext(); const p2 = await c2.newPage();
    await p2.goto(await link()); await stReady(p2);
    const got = await p2.evaluate(() => ({ n: localStorage.getItem("lmw-e2e-new"), old: localStorage.getItem("lmw-e2e"), c: localStorage.getItem("lmw-e2e2") }));
    ok(got.n === "from-session-2" && got.old === null, "cookieless: a third sign-in sees the new key, and the removed key stays removed", JSON.stringify(got));
    ok(got.c === "cookie-kept", "the cookie-mode preference is in the same shared store", JSON.stringify(got));
    // two tabs write different keys at once: both survive (merged by key)
    const c3 = await strictContext(); const pa = await c3.newPage(), pb = await c3.newPage();
    await pa.goto(await link()); await stReady(pa); await pb.goto(await link()); await stReady(pb);
    await pa.evaluate(() => localStorage.setItem("lmw-tab-a", "A")); await pb.evaluate(() => localStorage.setItem("lmw-tab-b", "B")); await sleep(2500);
    await c3.close();
    const c4 = await browser.newContext({ viewport: { width: 1280, height: 860 } }); await c4.addInitScript(THROW_STORAGE(["localStorage", "sessionStorage", "indexedDB"]));
    const pc = await c4.newPage(); await pc.goto(await link()); await stReady(pc);
    const tabs = await pc.evaluate(() => [localStorage.getItem("lmw-tab-a"), localStorage.getItem("lmw-tab-b")]);
    ok(tabs[0] === "A" && tabs[1] === "B", "two concurrent tabs: both writes kept (merge by key)", JSON.stringify(tabs));
    await c4.close();
    const lsf = path.join(home, "sillytavern-ls.json");
    ok(fs.existsSync(lsf) && JSON.parse(fs.readFileSync(lsf, "utf8")).ls["lmw-tab-a"] === "A" && (fs.statSync(lsf).mode & 0o077) === 0, "stored in sillytavern-ls.json in the helper's folder (0600)");
  }

  // ---- Basic auth, no cookies ----
  const creds = (await api("/api/sillytavern/credentials"))[1];
  if (want("basic")) {
    const ctx = await strictContext({ extraHTTPHeaders: { Authorization: "Basic " + Buffer.from(`${creds.username}:${creds.password}`).toString("base64") } }) // a browser that cached the Basic sign-in;
    const page = await ctx.newPage(); const log = await watch(page, "basic");
    await page.goto(G + "/");
    ok(await stReady(page), "Basic auth without cookies: SillyTavern loads");
    ok(/__lmw_s=/.test(page.url()), "Basic auth without cookies: switched to a cookieless session");
    ok(await chat(page), "Basic auth without cookies: chat works");
    await shot(page, "basic");
    if (fails) console.log(log.join("\n"));
    await ctx.close();
  }

  // ---- rotation revokes cookieless sessions ----
  if (want("strict")) {
    ok((await fetch(G + "/csrf-token", { headers: { "X-LMW-Session": strictSid } })).status === 200, "the cookieless session works before rotation");
    await api("/api/sillytavern/config", { method: "POST", body: JSON.stringify({ rotateCredentials: true }) });
    ok((await fetch(G + "/csrf-token", { headers: { "X-LMW-Session": strictSid } })).status === 401 && (await fetch(G + "/?__lmw_s=" + strictSid)).status === 401, "rotation revokes cookieless sessions");
    const ctx = await strictContext(); const page = await ctx.newPage();
    await page.goto(G + "/?__lmw_s=" + strictSid);
    ok(/Open SillyTavern from/.test(await page.textContent("body")), "old session URL shows the sign-in page");
    await shot(page, "revoked");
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
