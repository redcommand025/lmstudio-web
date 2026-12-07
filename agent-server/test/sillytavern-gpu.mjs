// SillyTavern + GPU memory management (helper 1.5.0): the real SillyTavern through the gateway, a mock ComfyUI that the helper
// starts and stops as a (fake) child process, and a mock LM Studio. Checks that ST's own image and chat requests drive the
// same GPU management as the site: autostart, unload LM Studio before the image, free ComfyUI + reload LM Studio with the
// same settings on the next chat (streaming intact), the held-request timeout path, activity for jobs that bypass the gateway,
// the Make-room "SillyTavern" switch, and the injected status pill (with screenshots).
//   LMW_ST_HOME=<home with an installed SillyTavern> LMW_PLAYWRIGHT=<dir with node_modules/playwright> node agent-server/test/sillytavern-gpu.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createMock } from "./mock-lmstudio.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const stHome = process.env.LMW_ST_HOME;
if (!stHome || !fs.existsSync(path.join(stHome, "config.json"))) { console.error("Set LMW_ST_HOME to a home where test/sillytavern.mjs installed SillyTavern"); process.exit(2); }
const require = createRequire(path.join(process.env.LMW_PLAYWRIGHT || process.cwd(), "x.js"));
const { chromium } = require("playwright");
const SHOTS = process.env.LMW_SHOTS || "/workspace/screens-lmweb";
fs.mkdirSync(SHOTS, { recursive: true });
const TOKEN = "st-gpu-token";
let fails = 0;
const ok = (c, m, x = "") => { console.log((c ? "PASS " : "FAIL ") + m + (!c && x ? "  — " + x : "")); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(100); } return false; };

const lm = createMock({ loadDelayMs: 2500, unloadDelayMs: 1500 });
await new Promise((r) => lm.server.listen(0, "127.0.0.1", r));
const lmUrl = `http://127.0.0.1:${lm.server.address().port}`;
const [cport, port, stPort, gwPort] = [await freePort(), await freePort(), await freePort(), await freePort()];
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-stgpu-"));
fs.symlinkSync(path.join(fs.realpathSync(stHome), "sillytavern"), path.join(home, "sillytavern"));
const cdir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-stgpu-comfy-"));
const base = JSON.parse(fs.readFileSync(path.join(stHome, "config.json"), "utf8"));
const fake = `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(here, "mock-comfy.mjs"))} ${cport} ${JSON.stringify(cdir)}`;
const cfg = { token: TOKEN, workspaceRoots: [home], browser: { enabled: false }, sillytavern: { ...base.sillytavern, port: stPort, gatewayPort: gwPort, autostart: true, dir: "" },
  comfyProc: { mode: "custom", command: fake, startTimeoutSec: 30 }, comfyGpu: { autoFreeMin: 0, makeRoom: { enabled: true, imageUnloadsLm: true, lmFreesImage: true, st: true, reloadAfterMin: 0 } } };
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(cfg));
const H = `http://127.0.0.1:${port}`, G = `http://127.0.0.1:${gwPort}`, C = `http://127.0.0.1:${cport}`;
const auth = { Authorization: "Bearer " + TOKEN };
let out = "";
const helper = spawn(process.execPath, [path.join(here, "..", "server.js"), "--port", String(port), "--config", path.join(home, "config.json"), "--comfyui-url", C, "--lmstudio-url", lmUrl, "--origin", "http://localhost:9999"],
  { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LMW_GPU_TICK_MS: "250", MOCK_COMFY_START_MS: "1800" } });
helper.stdout.on("data", (d) => (out += d)); helper.stderr.on("data", (d) => (out += d));
const api = async (p, body, method) => { const r = await fetch(H + p, { method: method || (body ? "POST" : "GET"), headers: { ...auth, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch {} return { status: r.status, j }; };
const cstate = () => fetch(C + "/__state").then((r) => r.json()).catch(() => null);
const up = async () => !!(await cstate());
const browser = await chromium.launch({ headless: true });
let ctx;
async function finish() { try { await browser?.close(); } catch {} try { helper.kill("SIGTERM"); } catch {} await sleep(1500); try { lm.server.close(); } catch {} console.log(fails ? `${fails} FAILED` : "ALL PASS"); process.exit(fails ? 1 : 0); }
try {
  await until(() => /rig helper v1\.5\.0/.test(out), 10000);
  let s;
  for (let i = 0; i < 240; i++) { s = (await api("/api/sillytavern")).j; if (["running", "error"].includes(s?.state)) break; await sleep(1000); }
  ok(s?.state === "running", `SillyTavern ${s?.version} running through helper 1.5.0`, s?.lastError);
  // ST in a signed-in cookieless session (what a locked-down browser gets), CSRF token, then ST's own API calls.
  const link = G + (await api("/api/sillytavern/link", { method: "POST" })).j.path;
  const lr = await fetch(link, { redirect: "manual" });
  const jar = new Map(); for (const c of lr.headers.getSetCookie?.() || []) { const [kv] = c.split(";"); const i = kv.indexOf("="); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
  const ck = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const g = async (p, opts = {}) => { const r = await fetch(G + p, { ...opts, headers: { Cookie: ck(), ...(opts.headers || {}) } }); for (const c of r.headers.getSetCookie?.() || []) { const [kv] = c.split(";"); const i = kv.indexOf("="); jar.set(kv.slice(0, i), kv.slice(i + 1)); } return r; };
  await g("/"); const csrf = (await (await g("/csrf-token")).json()).token;
  const stPost = (p, body) => g(p, { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: JSON.stringify(body) });
  const wf = (text, steps = 3) => ({
    "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "dreamshaper_8.safetensors" } }, "5": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
    "6": { class_type: "CLIPTextEncode", inputs: { text, clip: ["4", 1] } }, "7": { class_type: "CLIPTextEncode", inputs: { text: "blurry", clip: ["4", 1] } },
    "3": { class_type: "KSampler", inputs: { seed: 7, steps, cfg: 7, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] } },
    "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] } }, "9": { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "st" } } });
  const stImage = (text, steps) => stPost("/api/sd/comfy/generate", { url: C, prompt: JSON.stringify({ prompt: wf(text, steps) }) });
  const stChat = (stream) => stPost("/api/backends/chat-completions/generate", { chat_completion_source: "custom", custom_url: lmUrl + "/v1", model: "qwen/qwen3-8b", messages: [{ role: "user", content: "hi from ST" }], stream: true, max_tokens: 40 });
  const idleQueue = () => until(async () => { const x = await cstate(); return x && !x.running && !x.queue; }, 15000);
  const act = async () => (await fetch(G + "/__lmw/gpu/activity", { headers: { Cookie: ck() } })).json().catch(() => null);

  // LM Studio has Qwen3 loaded with non-default settings; ComfyUI is not running (the helper owns it).
  lm.loaded.set("qwen/qwen3-8b", { context_length: 12345, eval_batch_size: 256, flash_attention: false, offload_kv_cache_to_gpu: false });
  ok(!(await up()), "ComfyUI is stopped; the helper can start it");
  const t0 = Date.now();
  const pImg = stImage("a castle in ST", 4);
  const sawAct = await until(async () => { const a = await act(); return a && a.activity && a.activity.label; }, 8000);
  const midAct = await act();
  ok(sawAct && /Starting ComfyUI|Freeing GPU/.test(midAct?.activity?.label || ""), "while the ST image request is held the gateway reports what the helper is doing", JSON.stringify(midAct));
  const ri = await pImg;
  const jtxt = await ri.clone().text(); const ji = await ri.json().catch(() => ({}));
  ok(ri.status === 200 && typeof ji.data === "string" && ji.data.length > 100, `ST image request: ComfyUI was started and the image came back (${Date.now() - t0} ms)`, `${ri.status} ${jtxt.slice(0, 300)} ${JSON.stringify(await cstate()).slice(0, 700)}`);
  ok(await up() && lm.loaded.size === 0 && lm.state.unloads.includes("qwen/qwen3-8b"), "…and LM Studio's Qwen3 was unloaded to make room");
  ok((await api("/api/comfyui?fresh=1")).j.gpu.lm.saved.some((m) => m.key === "qwen/qwen3-8b"), "…and remembered with its settings");

  // Next ST chat: free ComfyUI, reload Qwen3 with the same settings, then stream.
  const fr0 = (await cstate()).frees.length, l0 = lm.state.loads.length;
  const t1 = Date.now();
  const chat = await stChat(true);
  const txt = await chat.text();
  ok(chat.status === 200 && /data: /.test(txt) && /\[DONE\]/.test(txt) && txt.split("data: ").length > 4, `ST chat streams normally after the GPU hand-over (${Date.now() - t1} ms)`, txt.slice(0, 120));
  const cs = await cstate();
  ok(cs.frees.length > fr0 && cs.loaded === null, "…ComfyUI was freed first");
  const rl = lm.state.loads.slice(l0).filter((l) => l.model === "qwen/qwen3-8b");
  ok(rl.length === 1 && rl[0].context_length === 12345 && rl[0].eval_batch_size === 256 && rl[0].flash_attention === false && rl[0].offload_kv_cache_to_gpu === false, "…and Qwen3 reloaded once with the same settings", JSON.stringify(rl));
  // a second chat right away does nothing special
  const l1 = lm.state.loads.length, f1 = (await cstate()).frees.length;
  const c2 = await stChat(false); await c2.text();
  ok(c2.status === 200 && lm.state.loads.length === l1 && (await cstate()).frees.length === f1, "a following chat: no extra load, no extra free", JSON.stringify({ st: c2.status, loads: lm.state.loads.length - l1, frees: (await cstate()).frees.length - f1 }));

  // list calls and status never start ComfyUI or move models
  await api("/api/comfyui/proc/stop", {}); await until(async () => !(await up()), 8000);
  const l2 = lm.state.loads.length;
  await stPost("/api/sd/comfy/samplers", { url: C }).then((r) => r.text()).catch(() => {});
  await act();
  ok(!(await up()) && lm.state.loads.length === l2 && lm.loaded.size === 1, "ST's list calls and the status endpoint never start ComfyUI or touch LM Studio");

  // Make room off for SillyTavern: images still autostart ComfyUI but LM Studio is left alone
  await api("/api/comfyui/gpu/config", { makeRoom: { st: false } });
  const un0 = lm.state.unloads.length;
  const r3 = await stImage("no room switch", 3); await r3.arrayBuffer();
  ok(r3.status === 200 && lm.state.unloads.length === un0 && lm.loaded.size === 1, "Make room 'SillyTavern' switch off: image works, LM Studio left alone");
  const fr3 = (await cstate()).frees.length;
  const c3 = await stChat(false); await c3.text();
  ok(c3.status === 200 && (await cstate()).frees.length === fr3, "…and a chat doesn't free ComfyUI");
  await api("/api/comfyui/gpu/config", { makeRoom: { st: true } });

  // a job that bypasses the gateway (ST talking to ComfyUI directly) still counts as activity and, with Make room on, clears LM Studio
  await idleQueue();
  const pr = await fetch(C + "/prompt", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: wf("bypass", 6), client_id: "st-direct" }) });
  ok(pr.status === 200, "an image queued straight on ComfyUI (bypassing the gateway)");
  ok(await until(() => lm.loaded.size === 0, 6000), "idle tracking notices it and unloads LM Studio (best effort)");
  await idleQueue();
  // reload happens on next chat
  const c4 = await stChat(false); await c4.text();
  ok(c4.status === 200 && lm.loaded.has("qwen/qwen3-8b"), "next ST chat brings LM Studio back");

  // timeout path: ComfyUI never answers
  await api("/api/comfyui/proc/stop", {}); await until(async () => !(await up()), 8000);
  await api("/api/comfyui/proc/config", { mode: "custom", command: `${JSON.stringify(process.execPath)} -e "setTimeout(()=>{},60000)"`, startTimeoutSec: 5 });
  const un1 = lm.state.unloads.length, t2 = Date.now();
  const r5 = await stImage("never starts", 3); const j5 = await r5.json().catch(() => ({}));
  ok((r5.status === 504 || r5.status === 503) && /ComfyUI|start|within/i.test(j5.error || "") && Date.now() - t2 < 15000, `timeout path: the held request fails with a clear error (${r5.status}, ${Date.now() - t2} ms)`, JSON.stringify(j5));
  ok(lm.state.unloads.length === un1 && lm.loaded.has("qwen/qwen3-8b"), "…and LM Studio was left loaded (nothing is unloaded for an image that can't run)");
  await api("/api/comfyui/proc/stop", {}).catch(() => {}); await sleep(800);
  await api("/api/comfyui/proc/config", { mode: "custom", command: fake, startTimeoutSec: 30 });

  // ---- the status pill in a real browser ----
  ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await ctx.newPage();
  const fresh = G + (await api("/api/sillytavern/link", { method: "POST" })).j.path;
  await page.goto(fresh);
  await page.waitForFunction(() => !document.getElementById("preloader") && document.querySelector("#send_textarea") && window.jQuery, null, { timeout: 120000 }).catch(() => {});
  const save = page.locator(".popup:visible").getByText("Save", { exact: true });
  if (await save.count()) await save.first().click().catch(() => {});
  await sleep(1500);
  await page.screenshot({ path: path.join(SHOTS, "vram-st-pill-idle.png") });
  ok(await page.evaluate(() => !!document.getElementById("lmw-gpu-pill") || !!window.__LMW_GPU), "the GPU status script is injected into SillyTavern");
  // Reset: Qwen loaded, ComfyUI stopped, then make ST do an image through the page's own fetch.
  await api("/api/comfyui/proc/stop", {}).catch(() => {}); await until(async () => !(await up()), 8000);
  if (!lm.loaded.has("qwen/qwen3-8b")) lm.loaded.set("qwen/qwen3-8b", { context_length: 12345, eval_batch_size: 256, flash_attention: false, offload_kv_cache_to_gpu: false });
  const seen = new Set(), shots = {};
  const pillText = () => page.evaluate(() => { const p = document.getElementById("lmw-gpu-pill"); return p && getComputedStyle(p).display !== "none" ? p.textContent : ""; });
  const watch = (async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < 60000 && !shots.done) {
      const t = await pillText().catch(() => "");
      if (t && !seen.has(t.replace(/\d+s/g, ""))) { seen.add(t.replace(/\d+s/g, "")); const slug = /Starting/.test(t) ? "starting" : /Freeing/.test(t) ? "freeing" : /Reloading/.test(t) ? "reloading" : /Unload/.test(t) ? "unloading" : "other"; if (!shots[slug]) { shots[slug] = t; await page.screenshot({ path: path.join(SHOTS, `vram-st-pill-${slug}.png`) }); } }
      await sleep(250);
    }
  })();
  const evalPost = (u, b) => page.evaluate(async ([u, b]) => { const t = (await (await fetch("/csrf-token")).json()).token; const r = await fetch(u, { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": t }, body: JSON.stringify(b) }); return r.status; }, [u, b]);
  const imgStatus = await evalPost("/api/sd/comfy/generate", { url: C, prompt: JSON.stringify({ prompt: wf("pill image", 3) }) });
  await sleep(500);
  const chatStatus = await evalPost("/api/backends/chat-completions/generate", { chat_completion_source: "custom", custom_url: lmUrl + "/v1", model: "qwen/qwen3-8b", messages: [{ role: "user", content: "hi" }], stream: true, max_tokens: 20 });
  shots.done = true; await watch;
  ok(imgStatus === 200 && chatStatus === 200, "image then chat from inside the SillyTavern page both succeed", `${imgStatus} ${chatStatus}`);
  ok(!!shots.starting && /Starting ComfyUI/.test(shots.starting), "pill showed “Starting ComfyUI…”", JSON.stringify(shots));
  ok(!!shots.freeing && /Freeing GPU for image/.test(shots.freeing), "pill showed “Freeing GPU for image…”", JSON.stringify(shots));
  ok(!!shots.reloading && /Reloading Qwen3 8B/.test(shots.reloading), "pill showed “Reloading Qwen3 8B…”", JSON.stringify(shots));
  await sleep(4500);
  ok((await pillText()) === "", "pill disappears when nothing is happening");
  await page.screenshot({ path: path.join(SHOTS, "vram-st-pill-done.png") });
  fs.writeFileSync(path.join(SHOTS, "vram-st-pill-states.txt"), JSON.stringify(shots, null, 2));
} catch (e) { console.error(e); fails++; }
await finish();
