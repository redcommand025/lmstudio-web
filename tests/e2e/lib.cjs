const puppeteer = require("puppeteer-core");
const fs = require("fs");
const env = Object.fromEntries(fs.readFileSync("/workspace/lmstudio-site-secrets/supabase.env", "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const U = env.SUPABASE_URL, SK = env.SUPABASE_SECRET_KEY;
const SITE = process.env.SITE || "http://localhost:8096/";
const HELPER = process.env.HELPER || "http://localhost:8799", TOKEN = "modes-token";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const admin = (method, path, body, extra = {}) => fetch(U + path, { method, headers: { apikey: SK, Authorization: "Bearer " + SK, "Content-Type": "application/json", ...extra }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => [r.status, await r.json().catch(() => null)]);
let fails = 0;
const check = (label, cond, extra = "") => { if (!cond) fails++; console.log(`${cond ? "✓" : "✗"} ${label}${extra ? "  — " + extra : ""}`); };
async function newUser(tag) {
  const email = `lmweb-modes-${tag}-${Date.now()}@example.com`, pw = "Test-" + Math.random().toString(36).slice(2) + "A1";
  const [st, user] = await admin("POST", "/auth/v1/admin/users", { email, password: pw, email_confirm: true });
  if (st >= 300) throw new Error("create user failed " + st + JSON.stringify(user));
  await admin("POST", "/rest/v1/user_settings", { user_id: user.id, server_url: HELPER, api_token: TOKEN, agent_url: HELPER, agent_token: TOKEN, default_model: "openai/gpt-oss-20b", agent_prefs: { autoApprove: { readOnly: true, edits: true, commands: !process.env.ASK, browser: true, mcp: true, all: !process.env.ASK, tools: [] } } }, { Prefer: "resolution=merge-duplicates" });
  return { email, pw, user };
}
async function open(br, { width = 1366, height = 860, mobile = false, nullLS = false, intab = false, errs = [] } = {}) {
  const p = await br.newPage();
  await p.setViewport({ width, height, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
  p.on("pageerror", (e) => errs.push("pageerror: " + e.message));
  p.on("console", (m) => { if (m.type() === "error" && !/favicon|500 \(Internal|Failed to load resource/.test(m.text())) errs.push("console: " + m.text()); });
  if (nullLS) await p.evaluateOnNewDocument(() => { for (const k of ["localStorage", "sessionStorage"]) Object.defineProperty(window, k, { get() { throw new DOMException("The operation is insecure.", "SecurityError"); } }); });
  if (intab) await p.evaluateOnNewDocument(() => {
    // Pretend the helper predates rig-side runs, so chats and tasks run in this tab.
    const of = window.fetch;
    window.fetch = async (u, o) => {
      const r = await of(u, o);
      if (String(u).endsWith("/health")) { const j = await r.clone().json().catch(() => null); if (j) { delete j.runs; return new Response(JSON.stringify(j), { status: 200, headers: { "Content-Type": "application/json" } }); } }
      return r;
    };
  });
  await p.evaluateOnNewDocument(() => setInterval(() => { for (const [r, k] of [["assistant", "a"], ["user", "u"]]) { const rows = [...document.querySelectorAll("#messages .conv-pane > .row." + r)]; const last = rows[rows.length - 1]; document.querySelectorAll(`[data-tt="${k}"]`).forEach((e) => e !== last && e.removeAttribute("data-tt")); last?.setAttribute("data-tt", k); } }, 80));
  p.sleep = sleep;
  p.text = () => p.$eval("#messages", (e) => e.innerText);
  p.rows = () => p.$$eval("#messages .conv-pane > .row", (els) => els.map((e) => ({ cls: e.className, text: e.innerText.replace(/\s+/g, " ").trim().slice(0, 140) })));
  p.waitIdle = (ms = 30000) => p.waitForFunction(() => document.querySelector("#send")?.title === "Send", { timeout: ms });
  p.send = async (t) => { await p.click("#input"); await p.type("#input", t); await p.keyboard.press("Enter"); };
  p.hover = async (sel) => { const e = await p.$(sel); await e.hover(); };
  // Tag the n-th (default last) assistant/user row and return a selector for it.
  p.row = async (role, n = -1) => { await p.evaluate((role, n) => { document.querySelectorAll("[data-tx]").forEach((e) => e.removeAttribute("data-tx")); const rows = [...document.querySelectorAll("#messages .conv-pane > .row." + role)]; const r = n < 0 ? rows[rows.length + n] : rows[n]; r?.setAttribute("data-tx", "1"); }, role, n); return '[data-tx="1"]'; };
  return p;
}
async function login(p, { email, pw }) {
  await p.goto(SITE, { waitUntil: "networkidle0" });
  await p.type("#auth-email", email); await p.type("#auth-password", pw); await p.click("#auth-submit");
  await p.waitForSelector("#app-view:not(.hidden)"); await sleep(1200);
}
const msgsOf = async (convId, all = true) => (await admin("GET", `/rest/v1/messages?conversation_id=eq.${convId}&select=id,role,content,archived,branch_id,fork_after,meta,created_at&order=created_at`))[1];
const convByTitle = async (uid, t) => (await admin("GET", `/rest/v1/conversations?user_id=eq.${uid}&title=like.${encodeURIComponent(t + "*")}&select=id,title,mode`))[1][0];
async function launch() { return puppeteer.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox", "--disable-dev-shm-usage"] }); }
module.exports = { puppeteer, admin, sleep, check, newUser, open, login, msgsOf, msgsOf2: msgsOf, convByTitle, launch, SITE, HELPER, get fails() { return fails; } };
// Switch mode through the new menu.
async function pickMode(p, mode) {
  await p.click("#mode-btn");
  await p.waitForSelector(`#mode-menu:not(.hidden) .mode-opt[data-mode="${mode}"]`);
  await p.click(`#mode-menu .mode-opt[data-mode="${mode}"]`);
  await sleep(600);
}
module.exports.pickMode = pickMode;
