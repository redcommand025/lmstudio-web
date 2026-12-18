// SillyTavern image protection (helper 1.4.0) with the REAL SillyTavern (1.19.x) + the mock ComfyUI writing real files:
// · ST's own ComfyUI path (POST /api/sd/comfy/generate → ComfyUI /prompt, /history poll, /view) still gets its image, and
//   the helper then vaults that foreign prompt's output and deletes its history entry (grace period).
// · Saving through the gateway (POST /api/images/upload, what ST's Image Generation / Gallery / chat attachments call)
//   never writes the plain image: ST's file is the lock placeholder; no plaintext anywhere under ST's data dir.
// · The gateway serves the real image only to a browser with an unlocked vault session; the sign-in cookie alone, Basic
//   auth or the helper token get the placeholder / 423, even while another browser is unlocked. Wrong password → 403,
//   backoff; lock; helper restart locks; files written straight into the folder (watcher); "Protect existing" migration;
//   pill + unlock page in a real browser (Playwright, screenshots).
//   LMW_ST_SRC=<installed SillyTavern dir> LMW_PLAYWRIGHT=<dir with node_modules/playwright> node agent-server/test/st-vault.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { startMockComfy, solidPng } from "./mock-comfy.mjs";
import * as V from "../vault-crypto.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = process.env.LMW_ST_SRC || "/workspace/st-work/home/sillytavern";
const SHOTS = process.env.LMW_SHOTS || "/workspace/screens-lmweb";
const TOKEN = "stv-test-token", PW = "correct-horse-battery";
const SECRET = "a secret moonlit lighthouse " + Math.random().toString(36).slice(2, 8);
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; return c; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const until = async (fn, ms = 8000, step = 200) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(step); } return false; };
const isPng = (b) => b && b[0] === 137 && b[1] === 80 && b[2] === 78 && b[3] === 71;

// A private copy of the installed SillyTavern (node_modules linked) so the test never touches the original.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-stv-"));
const stDir = path.join(home, "sillytavern");
fs.mkdirSync(stDir);
const cp = spawnSync("bash", ["-c", `tar -C "${SRC}" --exclude=./node_modules --exclude=./.git -cf - . | tar -C "${stDir}" -xf - && ln -s "${SRC}/node_modules" "${stDir}/node_modules"`]);
if (cp.status !== 0) { console.error("copy failed", cp.stderr.toString()); process.exit(2); }
const U = path.join(stDir, "data", "default-user");
const IMG = path.join(U, "user", "images");

const cdir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-stv-comfy-"));
const mock = await startMockComfy(0, { dir: cdir });
const MOCK = `http://127.0.0.1:${mock.port}`;
const port = await freePort(), stPort = await freePort(), gwPort = await freePort();
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ token: TOKEN, workspaceRoots: [home], browser: { enabled: false }, sillytavern: { port: stPort, gatewayPort: gwPort, autostart: true, preconfigured: true, dir: stDir } }));
let helper, out = "", all = "";
const start = async () => {
  out = "";
  helper = spawn(process.execPath, [path.join(here, "..", "server.js"), "--port", String(port), "--config", path.join(home, "config.json"), "--comfyui-url", MOCK, "--origin", "http://localhost:9999"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LMW_VAULT_SCRYPT_N: "1024", LMW_VAULT_NO_DPAPI: "1" } });
  helper.stdout.on("data", (d) => { out += d; all += d; }); helper.stderr.on("data", (d) => { out += d; all += d; });
  await until(() => /Image vault/.test(out), 10000, 100);
};
const stop = async () => { if (!helper) return; const h = helper; helper = null; h.kill("SIGTERM"); await new Promise((r) => h.once("exit", r)); };
const H = `http://127.0.0.1:${port}`, G = `http://127.0.0.1:${gwPort}`;
const api = async (p, body, sess) => { const r = await fetch(H + p, { method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json", ...(sess ? { "X-LMW-Vault": sess } : {}) }, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch {} return { status: r.status, j }; };
const waitRunning = () => until(async () => (await api("/api/sillytavern")).j?.state === "running", 180_000, 1000);

// A gateway "browser": cookie jar + CSRF.
async function browser() {
  const lk = (await api("/api/sillytavern/link", {})).j;
  const jar = new Map();
  const take = (r) => { for (const c of r.headers.getSetCookie?.() || []) { const [kv] = c.split(";"); const i = kv.indexOf("="); const v = kv.slice(i + 1); if (v) jar.set(kv.slice(0, i), v); else jar.delete(kv.slice(0, i)); } };
  const g = async (p, opts = {}) => { const r = await fetch(G + p, { redirect: "manual", ...opts, headers: { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(opts.headers || {}) } }); take(r); return r; };
  await g(lk.path); await g("/__lmw/check?" + "x"); // check link needs its own token; the cookie is already set
  const csrf = (await (await g("/csrf-token")).json()).token;
  const post = (p, body) => g(p, { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: JSON.stringify(body) });
  return { g, post, jar, raw: async (p) => { const r = await g(p); return { r, b: Buffer.from(await r.arrayBuffer()) }; } };
}
const filesUnder = (d) => { const o = []; const rec = (x) => { let e = []; try { e = fs.readdirSync(x, { withFileTypes: true }); } catch { return; } for (const n of e) { const f = path.join(x, n.name); if (n.isDirectory()) rec(f); else o.push(f); } }; rec(d); return o; };
const contains = (dirs, needle) => dirs.flatMap(filesUnder).filter((f) => { try { return fs.readFileSync(f).includes(needle); } catch { return false; } });
const wf = (text) => ({
  "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "dreamshaper_8.safetensors" } },
  "5": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
  "6": { class_type: "CLIPTextEncode", inputs: { text, clip: ["4", 1] } },
  "7": { class_type: "CLIPTextEncode", inputs: { text: "blurry", clip: ["4", 1] } },
  "3": { class_type: "KSampler", inputs: { seed: 11, steps: 3, cfg: 7, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] } },
  "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] } },
  "9": { class_type: "SaveImage", inputs: { filename_prefix: "SillyTavern", images: ["8", 0] } },
});
const outPngs = () => filesUnder(path.join(cdir, "output")).filter((f) => /\.png$/i.test(f));

try {
  await start();
  ok(await waitRunning(), "real SillyTavern running behind the gateway");
  const ver = JSON.parse(fs.readFileSync(path.join(stDir, "package.json"), "utf8")).version;
  console.log("  SillyTavern " + ver);
  const A = await browser(), B = await browser();
  ok(!!A.jar.get("lmw_st") && !!B.jar.get("lmw_st"), "two gateway browsers signed in (cookie)");

  // Before protection: a plain old image in ST's folder (for the migration later)
  fs.mkdirSync(path.join(IMG, "Old"), { recursive: true });
  const OLD = solidPng(64, 48, [200, 30, 30]);
  fs.writeFileSync(path.join(IMG, "Old", "old.png"), OLD);
  const old0 = await A.raw("/user/images/Old/old.png");
  ok(old0.b.equals(OLD), "before protection ST serves its images as usual");

  // Vault in password mode (the site's ComfyUI Privacy), then SillyTavern protection
  ok((await api("/api/sillytavern/vault/config", { stImages: true })).status === 409, "SillyTavern protection needs the vault turned on first");
  await api("/api/comfyui/vault/config", { outputDir: path.join(cdir, "output") });
  const en = await api("/api/comfyui/vault/config", { mode: "password", password: PW, acknowledge: true });
  ok(en.status === 200 && !!en.j.session && en.j.allPrompts === true, "password mode on; every ComfyUI prompt watched by default");
  const SITE = en.j.session;
  const sc = await api("/api/sillytavern/vault/config", { stImages: true });
  ok(sc.status === 200 && sc.j.stImages && sc.j.watching >= 1, `SillyTavern images protected; watching ${sc.j.watching} folder(s)`);
  ok((await api("/api/sillytavern")).j.vault?.stImages === true, "SillyTavern status reports the protection");
  await sleep(1500);
  ok(fs.readFileSync(path.join(IMG, "Old", "old.png")).equals(OLD), "existing images stay as they are until “Protect existing”");

  // ---- ST's own ComfyUI path ----
  const t0 = Date.now();
  const gen = await A.post("/api/sd/comfy/generate", { url: MOCK, prompt: JSON.stringify({ prompt: wf(SECRET), client_id: "sillytavern-test" }) });
  const gj = await gen.json().catch(() => ({}));
  const STIMG = Buffer.from(gj.data || "", "base64");
  ok(gen.status === 200 && isPng(STIMG) && gj.format === "png", `SillyTavern got its image from ComfyUI (${STIMG.length} bytes, ${Date.now() - t0} ms)`);
  const pid = (await (await fetch(MOCK + "/__state")).json()).prompts.find((p) => p.client_id === "sillytavern-test")?.id;
  ok(!!pid, "ST queued straight to ComfyUI (not through the helper)");
  ok(outPngs().length >= 1, "right after: ComfyUI's output file still there (grace period for the app that queued it)");
  const vaulted = await until(async () => outPngs().length === 0 && !(await (await fetch(MOCK + "/__state")).json()).history.includes(pid), 25000, 500);
  ok(vaulted, `ST's ComfyUI output vaulted + history entry deleted after the grace period (${Date.now() - t0} ms)`);

  // ---- save through the gateway (what ST's Image Generation does next) ----
  const up = await A.post("/api/images/upload", { image: gj.data, format: "png", ch_name: "Seraphina", filename: "Seraphina_2026-12-06@18h30m00s" });
  const uj = await up.json();
  const rel = "/" + String(uj.path || "").replace(/\\/g, "/").replace(/^\//, "");
  ok(up.status === 200 && /^\/user\/images\/Seraphina\/Seraphina_2026-12-06@18h30m00s\.png$/.test(rel), "upload answered with ST's usual path " + rel);
  const disk = fs.readFileSync(path.join(U, rel));
  const vid = V.placeholderId(disk);
  ok(!!vid && !disk.equals(STIMG) && disk.length < 4000, "ST's file on disk is the lock placeholder (vault id inside, no image)");
  const needle = STIMG.subarray(STIMG.length - 40, STIMG.length - 12);
  const leaks = contains([path.join(stDir, "data"), path.join(cdir, "output"), path.join(cdir, "temp")], needle);
  ok(leaks.length === 0, "no plaintext copy of the image anywhere under ST's data or ComfyUI's output" + (leaks.length ? ": " + leaks.join(", ") : ""));
  ok(!fs.readdirSync(path.join(home, "comfy-vault")).filter((n) => n.endsWith(".bin")).some((n) => isPng(fs.readFileSync(path.join(home, "comfy-vault", n)))), "vault files aren't PNGs");

  // ---- who can see it ----
  const lockedA = await A.raw(rel);
  ok(lockedA.r.status === 200 && lockedA.r.headers.get("x-lmw-vault") === "locked" && lockedA.b.equals(disk) && /no-store/.test(lockedA.r.headers.get("cache-control") || ""), "gateway cookie only → lock placeholder (no-store)");
  const creds = (await api("/api/sillytavern/credentials")).j;
  const basic = await fetch(G + rel, { headers: { Authorization: "Basic " + Buffer.from(`${creds.username}:${creds.password}`).toString("base64") } });
  ok(Buffer.from(await basic.arrayBuffer()).equals(disk), "Basic auth only → lock placeholder");
  ok((await fetch(G + rel)).status === 401, "no sign-in at all → 401");
  ok((await fetch(`${H}/api/comfyui/vault/img/${vid}`, { headers: { Authorization: "Bearer " + TOKEN } })).status === 423, "helper token without a vault session → 423");
  ok((await fetch(`${H}/api/comfyui/vault/img/${vid}`)).status === 401, "no token → 401");

  const wrong = await A.post("/__lmw/vault/unlock", { password: "not-it-at-all" });
  ok(wrong.status === 403 && (await wrong.json()).wrong, "gateway unlock: wrong password → 403");
  const good = await A.post("/__lmw/vault/unlock", { password: PW, idleMinutes: 15 });
  const sck = (good.headers.getSetCookie?.() || []).join("\n");
  ok(good.status === 200 && /lmw_vs=[A-Za-z0-9_-]{30,}; Path=\/; HttpOnly; SameSite=Strict/.test(sck), "right password → vault session cookie (HttpOnly, SameSite=Strict, memory-only on the helper)");
  const openA = await A.raw(rel);
  ok(openA.b.equals(STIMG) && openA.r.headers.get("x-lmw-vault") === "open" && /private, no-store/.test(openA.r.headers.get("cache-control") || ""), "unlocked browser → the real image, private no-store");
  const stillB = await B.raw(rel);
  ok(stillB.b.equals(disk) && stillB.r.headers.get("x-lmw-vault") === "locked", "another browser (cookie only) stays locked while A is unlocked");
  ok((await fetch(`${H}/api/comfyui/vault/img/${vid}`, { headers: { Authorization: "Bearer " + TOKEN } })).status === 423, "token-only stays 423 while A is unlocked");
  const stolen = await fetch(G + rel, { headers: { Cookie: "lmw_vs=" + A.jar.get("lmw_vs") } });
  ok(stolen.status === 401, "the vault cookie without the gateway sign-in → 401");
  const st0 = await (await A.g("/__lmw/vault/status")).json();
  ok(st0.protect && st0.unlocked && !(await (await B.g("/__lmw/vault/status")).json()).unlocked, "pill status: A unlocked, B locked");
  const pg = await (await A.g("/", { headers: { Accept: "text/html", "Sec-Fetch-Dest": "document" } })).text();
  ok(/lmw-vault-settings/.test(pg) && !/lmw-vault-pill/.test(pg), "SillyTavern's page gets the vault script, and no floating vault pill");
  const site = await fetch(`${H}/api/comfyui/vault/img/${vid}`, { headers: { Authorization: "Bearer " + TOKEN, "X-LMW-Vault": SITE } });
  ok(site.status === 200 && Buffer.from(await site.arrayBuffer()).equals(STIMG), "the site's unlocked session opens SillyTavern images too (one vault)");

  // ---- files written straight into ST's folder (imports, copies) ----
  fs.mkdirSync(path.join(IMG, "Direct"), { recursive: true });
  const DIRECT = solidPng(80, 60, [20, 160, 90]);
  fs.writeFileSync(path.join(IMG, "Direct", "d.png"), DIRECT);
  const wat = await until(() => !!V.placeholderId(fs.readFileSync(path.join(IMG, "Direct", "d.png"))), 15000, 300);
  ok(wat, "watcher: a file written directly into user/images becomes a placeholder within seconds");
  ok((await A.raw("/user/images/Direct/d.png")).b.equals(DIRECT), "…and opens for the unlocked browser");

  // ---- Protect existing ----
  const mg = await api("/api/sillytavern/vault/migrate", {}, SITE);
  ok(mg.status === 200 && mg.j.state === "running", "Protect existing SillyTavern images: started");
  await until(async () => (await api("/api/sillytavern/vault")).j.migration?.state === "done", 20000, 300);
  const mj = (await api("/api/sillytavern/vault")).j.migration;
  ok(mj?.state === "done" && mj.protected >= 1 && !!V.placeholderId(fs.readFileSync(path.join(IMG, "Old", "old.png"))), `migration done: ${mj?.protected} protected, ${mj?.already} already`);
  ok((await A.raw("/user/images/Old/old.png")).b.equals(OLD) && (await B.raw("/user/images/Old/old.png")).b.equals(fs.readFileSync(path.join(IMG, "Old", "old.png"))), "migrated image: real for A, placeholder for B");
  ok(contains([path.join(stDir, "data")], OLD.subarray(OLD.length - 40, OLD.length - 12)).length === 0, "no plaintext of the old image left in ST's data");

  // ---- ST's own listing still works ----
  const list = await (await A.post("/api/images/list", { folder: "Seraphina" })).json();
  ok(Array.isArray(list) && list.some((x) => /Seraphina_2026/.test(JSON.stringify(x))), "ST's gallery listing still shows the image");

  // ---- opt-in: backgrounds + persona avatars (and their /thumbnail) ----
  await api("/api/sillytavern/vault/config", { stExtra: true });
  const BG = solidPng(160, 90, [230, 180, 20]);
  const bgName = "lmw-test-bg-" + Date.now() + ".png";
  fs.writeFileSync(path.join(U, "backgrounds", bgName), BG);
  ok(await until(() => !!V.placeholderId(fs.readFileSync(path.join(U, "backgrounds", bgName))), 15000, 300), "opt-in: a new background becomes a placeholder");
  ok((await A.raw("/backgrounds/" + bgName)).b.equals(BG), "…the unlocked browser gets the real background");
  const thA = await A.raw(`/thumbnail?type=bg&file=${encodeURIComponent(bgName)}`);
  ok(thA.b.equals(BG) && thA.r.headers.get("x-lmw-vault") === "open", "…and its /thumbnail (the original, decrypted)");
  const thB = await B.raw(`/thumbnail?type=bg&file=${encodeURIComponent(bgName)}`);
  ok(thB.r.status === 200 && !thB.b.equals(BG) && !thB.b.includes(BG.subarray(BG.length - 40, BG.length - 12)), "locked browser's /thumbnail is made from the lock picture");
  ok(fs.existsSync(path.join(stDir, "data", "default-user", "characters")) && filesUnder(path.join(U, "characters")).every((f) => !V.placeholderId(fs.readFileSync(f))), "character cards are never touched");

  // ---- lock ----
  await A.post("/__lmw/vault/lock", {});
  ok((await A.raw(rel)).r.headers.get("x-lmw-vault") === "locked", "Lock → placeholder again");
  await A.post("/__lmw/vault/unlock", { password: PW });
  ok((await A.raw(rel)).b.equals(STIMG), "unlock again");
  await api("/api/comfyui/vault/lock", { all: true }, SITE);
  ok((await A.raw(rel)).r.headers.get("x-lmw-vault") === "locked", "Lock everywhere (site) also locks SillyTavern browsers");

  // ---- backoff ----
  let last;
  for (let i = 0; i < 3; i++) last = await A.post("/__lmw/vault/unlock", { password: "nope-nope-" + i });
  const lj = await last.json();
  ok([403, 429].includes(last.status) && lj.retryAfter > 0, `repeated wrong passwords back off (retry after ${lj.retryAfter} s)`);
  await sleep((lj.retryAfter + 1) * 1000);

  // ---- restart locks ----
  await A.post("/__lmw/vault/unlock", { password: PW });
  ok((await A.raw(rel)).b.equals(STIMG), "unlocked before restart");
  await stop(); await start();
  ok(await waitRunning(), "helper + SillyTavern restarted");
  ok((await A.raw(rel)).r.headers.get("x-lmw-vault") === "locked", "helper restart locks every browser");

  // ---- real browser: vault section in User Settings (no overlay pill) ----
  if (process.env.LMW_PLAYWRIGHT) {
    const require = createRequire(path.join(process.env.LMW_PLAYWRIGHT, "x.js"));
    const { chromium } = require("playwright");
    fs.mkdirSync(SHOTS, { recursive: true });
    const br = await chromium.launch();
    for (const [name, vp] of [["desktop", { width: 1280, height: 800 }], ["mobile", { width: 390, height: 844 }]]) {
      const ctx = await br.newContext({ viewport: vp, ...(name === "mobile" ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
      const page = await ctx.newPage();
      const errs = []; page.on("pageerror", (e) => errs.push(e.message));
      const lk = (await api("/api/sillytavern/link", {})).j;
      await page.goto(G + lk.path, { waitUntil: "domcontentloaded" });
      const ready = async () => { await page.waitForFunction(() => !document.getElementById("preloader") && document.getElementById("send_textarea"), null, { timeout: 90000 }).catch(() => console.log("  (SillyTavern still initializing)")); await sleep(1500); };
      await ready();
      ok(!(await page.$("#lmw-vault-pill")), `${name}` + ": no vault pill element");
      const fx = await page.evaluate(() => Array.from(document.querySelectorAll("body *, html > *")).filter((e) => getComputedStyle(e).position === "fixed" && /vault/i.test(e.textContent || "") && e.children.length < 3 && !e.closest(".drawer-content, .drawer")).map((e) => e.tagName + "#" + e.id + "." + e.className + " " + (e.textContent||"").slice(0,60)));
      ok(fx.length === 0, `${name}` + ": no floating vault button / overlay over SillyTavern " + JSON.stringify(fx));
      const openSettings = async () => {
        if (!(await page.evaluate(() => { const b = document.getElementById("lmw-vault-settings"); return !!b && b.getClientRects().length > 0 && getComputedStyle(b).display !== "none"; }))) await page.click("#user-settings-button .drawer-toggle");
        await page.waitForSelector("#lmw-vault-settings", { state: "visible", timeout: 30000 });
      };
      const status = () => page.textContent("#lmw-vs-status");
      await openSettings();
      await page.waitForFunction(() => /Status: Locked/.test(document.querySelector("#lmw-vs-status")?.textContent || ""), null, { timeout: 15000 });
      const show = async () => page.evaluate((src) => { let d = document.getElementById("lmw-test-img"); if (!d) { d = document.createElement("div"); d.id = "lmw-test-img"; d.style.cssText = "position:fixed;right:12px;top:60px;z-index:99999;background:#111;padding:6px;border-radius:8px"; document.body.appendChild(d); } d.innerHTML = '<img style="max-width:240px;display:block" src="' + src + "?t=" + Date.now() + '">'; return new Promise((r) => { const i = d.querySelector("img"); i.onload = async () => { let ph = null; try { const b = new Uint8Array(await (await fetch(i.src, { credentials: "same-origin" })).arrayBuffer()); ph = b.length > 40 && new TextDecoder("latin1").decode(b.slice(0, 400)).includes("lmw"); } catch {} r([i.naturalWidth, i.naturalHeight, ph]); }; i.onerror = () => r(null); }); }, rel);
      const lockedSize = await show();
      await sleep(400);
      await page.screenshot({ path: path.join(SHOTS, "vault-st-locked" + (name === "mobile" ? "-mobile" : "") + ".png") });
      ok(!!lockedSize && /Unlock vault/.test(await page.textContent("#lmw-vs-unlock")), `${name}` + ": Settings says locked (" + (await status()) + "); the image shows the lock picture (" + lockedSize + ")");
      await page.fill("#lmw-vs-pw", "wrong-password-1");
      await page.click("#lmw-vs-unlock");
      await page.waitForFunction(() => /Wrong|Wait/.test(document.getElementById("lmw-vs-msg").textContent), null, { timeout: 15000 });
      await page.screenshot({ path: path.join(SHOTS, "vault-st-unlock" + (name === "mobile" ? "-mobile" : "") + ".png") });
      ok(true, `${name}` + ": Settings unlock rejects a wrong password");
      const ra = (await (await fetch(G + "/__lmw/vault/status", { headers: { Cookie: (await ctx.cookies()).map((c) => c.name + "=" + c.value).join("; ") } })).json()).retryAfter;
      if (ra) await sleep((ra + 1) * 1000);
      await page.fill("#lmw-vs-pw", PW);
      await page.click("#lmw-vs-unlock");
      await page.waitForFunction(() => /Status: Unlocked/.test(document.querySelector("#lmw-vs-status")?.textContent || ""), null, { timeout: 15000 });
      ok(await page.isVisible("#lmw-vs-lock"), `${name}` + ": Settings unlock shows Unlocked and the Lock vault button");
      await page.screenshot({ path: path.join(SHOTS, "vault-st-settings-unlocked" + (name === "mobile" ? "-mobile" : "") + ".png") });
      await page.click("#user-settings-button .drawer-toggle"); await sleep(800);
      const openSize = await show();
      await sleep(400);
      await page.screenshot({ path: path.join(SHOTS, "vault-st-unlocked" + (name === "mobile" ? "-mobile" : "") + ".png") });
      ok(openSize && openSize[0] === V.pngSize(STIMG).w && openSize[1] === V.pngSize(STIMG).h, `${name}` + ": after unlocking, the real image shows (" + openSize + ")");
      await openSettings();
      await page.click("#lmw-vs-lock");
      await page.waitForFunction(() => /Status: Locked/.test(document.querySelector("#lmw-vs-status")?.textContent || ""), null, { timeout: 15000 });
      await page.click("#user-settings-button .drawer-toggle"); await sleep(800);
      const relocked = await show();
      ok(relocked && relocked[2] === true && openSize[2] === false && lockedSize[2] === true, `${name}` + ": Settings -> Lock vault hides the image again (" + relocked + ")");
      ok(errs.length === 0, `${name}: no page errors ${errs.slice(0, 2).join(" | ")}`);
      await ctx.close();
    }
    await br.close();
  }

  // ---- SillyTavern vault browser script: refreshImages keeps valid query strings across multiple lock/unlock cycles ----
  {
    const src = fs.readFileSync(path.join(here, "..", "sillytavern-vault.browser.js"), "utf8");
    const m = src.match(/function refreshImages\(\) \{[\s\S]*?\n  \}/);
    ok(!!m, "sillytavern-vault.browser.js has refreshImages()");
    if (m) {
      const attrs = [
        "/backgrounds/bg.png",
        "/user/images/char/pic.png?foo=1",
        "/thumbnail?type=bg&file=a.png",
      ];
      const imgs = attrs.map((v) => ({ _s: v, getAttribute() { return this._s; }, setAttribute(_k, x) { this._s = x; } }));
      const fn = new Function("document", m[0] + "; refreshImages(); refreshImages();");
      fn({ querySelectorAll: () => imgs });
      ok(imgs[0]._s.startsWith("/backgrounds/bg.png?lmwv=") && !imgs[0]._s.includes("&lmwv="), "refreshImages: 2nd cycle on queryless URL still uses ?lmwv= (" + imgs[0]._s + ")");
      ok(/^\/user\/images\/char\/pic\.png\?foo=1&lmwv=\d+$/.test(imgs[1]._s), "refreshImages: 2nd cycle preserves existing query params (" + imgs[1]._s + ")");
      ok(/^\/thumbnail\?type=bg&file=a\.png&lmwv=\d+$/.test(imgs[2]._s), "refreshImages: 2nd cycle preserves thumbnail query params (" + imgs[2]._s + ")");
    }
  }

  // ---- nothing sensitive in logs ----
  const stLogs = JSON.stringify((await api("/api/sillytavern/logs")).j);
  ok(!all.includes(PW) && !stLogs.includes(PW), "the password never appears in the helper's output or SillyTavern's log");
  ok(!all.includes(SECRET), "the image prompt never appears in the helper's output");
  console.log("  (SillyTavern's own log " + (stLogs.includes(SECRET) ? "DOES" : "does not") + " contain the prompt text)");
  const homeLeak = filesUnder(home).filter((f) => !f.startsWith(stDir) && !f.includes("node_modules")).filter((f) => { try { const b = fs.readFileSync(f); return b.includes(PW) || b.includes(SECRET) || b.includes(needle); } catch { return false; } });
  ok(homeLeak.length === 0, "helper home has no password, prompt or image bytes" + (homeLeak.length ? ": " + homeLeak.join(", ") : ""));
} catch (e) { console.error(e); fails++; }
finally {
  await stop().catch(() => {});
  mock.server?.close?.();
  if (!process.env.KEEP) { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(cdir, { recursive: true, force: true }); }
}
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
