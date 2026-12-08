// GPU memory management (helper 1.5.0) against the mock ComfyUI + mock LM Studio, with no browser anywhere:
// unload (/free), load (warm-up leaves no history), busy / interrupt-then-unload, auto-free on idle (also for prompts that
// bypass the helper), make room with LM Studio in both directions with the same load settings, idle reload, autostart of a
// helper-managed (fake) ComfyUI on generate, stop-on-idle, the start timeout, Stop disabled for a ComfyUI the helper didn't start,
// and detection of a portable layout.      node agent-server/test/comfy-gpu.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startMockComfy } from "./mock-comfy.mjs";
import { createMock } from "./mock-lmstudio.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = "gpu-test-token";
let fails = 0;
const ok = (c, m, x = "") => { console.log((c ? "PASS " : "FAIL ") + m + (!c && x ? "  — " + x : "")); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(100); } return false; };

const lmMock = createMock({ loadDelayMs: 120 });
await new Promise((r) => lmMock.server.listen(0, "127.0.0.1", r));
const lmPort = lmMock.server.address().port;
const cport = await freePort(), port = await freePort();
const cdir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-gpu-comfy-"));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-gpu-"));
const fake = `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(here, "mock-comfy.mjs"))} ${cport} ${JSON.stringify(cdir)}`;
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ token: TOKEN, workspaceRoots: [home], browser: { enabled: false }, comfyProc: { mode: "custom", command: fake, startTimeoutSec: 30 }, comfyGpu: { autoFreeMin: 0 } }));
let helper, out = "";
const H = `http://127.0.0.1:${port}`, C = `http://127.0.0.1:${cport}`;
const auth = { Authorization: "Bearer " + TOKEN };
const api = async (p, body, method) => { const r = await fetch(H + p, { method: method || (body ? "POST" : "GET"), headers: { ...auth, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch {} return { status: r.status, j }; };
const cstate = () => fetch(C + "/__state").then((r) => r.json()).catch(() => null);
const up = async () => !!(await cstate());
helper = spawn(process.execPath, [path.join(here, "..", "server.js"), "--port", String(port), "--config", path.join(home, "config.json"), "--comfyui-url", C, "--lmstudio-url", `http://127.0.0.1:${lmPort}`, "--origin", "http://localhost:9999", "--no-sillytavern"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LMW_GPU_TICK_MS: "250" } });
helper.stdout.on("data", (d) => (out += d)); helper.stderr.on("data", (d) => (out += d));
await until(() => /rig helper v1\.([5-9]|\d{2,})\.\d+/.test(out), 8000);
ok(/rig helper v1\.([5-9]|\d{2,})\.\d+/.test(out), "helper 1.5+ starts");
const wf = (text, steps = 3, ckpt = "dreamshaper_8.safetensors") => ({
  "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: ckpt } },
  "5": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
  "6": { class_type: "CLIPTextEncode", inputs: { text, clip: ["4", 1] } },
  "7": { class_type: "CLIPTextEncode", inputs: { text: "blurry", clip: ["4", 1] } },
  "3": { class_type: "KSampler", inputs: { seed: 7, steps, cfg: 7, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] } },
  "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] } },
  "9": { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "t" } },
});
const prompt = (w, direct = false, cid = "lmw-test") => fetch((direct ? C : H + "/comfyui") + "/prompt", { method: "POST", headers: direct ? { "Content-Type": "application/json" } : { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ prompt: w, client_id: cid }) }).then(async (r) => ({ status: r.status, j: await r.json().catch(() => null) }));
const idleQueue = () => until(async () => { const s = await cstate(); return s && !s.running && !s.queue; }, 15000);

// --- 1. ComfyUI down, helper can start it ---
let r = await api("/api/comfyui");
ok(r.j.ok === false && r.j.proc?.canStart === true && r.j.proc.canStop === false && r.j.proc.launch?.kind === "custom", "ComfyUI not running: the helper can start it (custom command), Stop is disabled", JSON.stringify(r.j.proc));
r = await api("/api/comfyui/proc/stop", {});
ok(r.status === 409 && /didn't start/.test(r.j.error), "Stop refuses when the helper didn't start ComfyUI", r.j?.error);
r = await api("/api/comfyui/gpu/free", {});
ok(r.status === 502, "unload with ComfyUI down → clear error");

// --- 2. start, load, free ---
r = await api("/api/comfyui/proc/start", {});
ok(r.status === 200, "start via the helper", JSON.stringify(r.j));
ok(await until(up, 15000), "fake ComfyUI answers after start");
r = await api("/api/comfyui");
ok(r.j.ok && r.j.proc.owned && r.j.proc.canStop && r.j.gpu.loaded === false && r.j.gpu.devices[0].total > 20e9, "status: running, owned, models Unloaded, VRAM numbers present", JSON.stringify(r.j.gpu?.devices));
const idleFree = r.j.gpu.devices[0].free;
const t0 = Date.now();
r = await api("/api/comfyui/gpu/load", { ckpt: "dreamshaper_8.safetensors", loras: [{ name: "add_detail.safetensors", strength: 0.8 }] });
ok(r.status === 200 && r.j.ok && r.j.after.loaded === true && r.j.after.held > 5e9 && r.j.before.loaded === false, "Load model: warm-up loads the checkpoint (VRAM before/after)", JSON.stringify(r.j).slice(0, 300));
let cs = await cstate();
const last = cs.prompts?.[cs.prompts.length - 1] || null;
ok(cs.loaded === "dreamshaper_8.safetensors" && cs.history.length === 0, "warm-up leaves no history entry in ComfyUI", JSON.stringify(cs.history));
r = await api("/api/comfyui");
ok(r.j.gpu.loaded === true && r.j.gpu.devices[0].free < idleFree - 5e9 && r.j.gpu.warm?.ckpt === "dreamshaper_8.safetensors", "status now: Models loaded, VRAM used", `${(idleFree - r.j.gpu.devices[0].free) / 1e9}`);
r = await api("/api/comfyui/gpu/load", { ckpt: "nope.safetensors" });
ok(r.status === 400, "Load with an unknown checkpoint → error", r.j?.error);
r = await api("/api/comfyui/gpu/free", {});
ok(r.status === 200 && r.j.after.loaded === false && r.j.freedBytes > 5e9, "Unload from GPU: memory returned", JSON.stringify({ freed: r.j.freedBytes }));
cs = await cstate();
ok(cs.frees.length >= 1 && cs.frees[cs.frees.length - 1].unload_models === true && cs.frees[cs.frees.length - 1].free_memory === true, "calls ComfyUI POST /free {unload_models:true, free_memory:true}", JSON.stringify(cs.frees));

// --- 3. busy: refuse, or interrupt then unload ---
let p = await prompt(wf("a slow cat", 12));
ok(p.status === 200, "image queued through the proxy");
await until(async () => (await cstate()).running, 4000);
r = await api("/api/comfyui/gpu/free", {});
ok(r.status === 409 && r.j.busy === true, "Unload while an image is running → refused (busy)", JSON.stringify(r.j));
r = await api("/api/comfyui/gpu/free", { interrupt: true });
ok(r.status === 200 && (await cstate()).interrupts >= 1, "Stop and unload: interrupts the image, then frees", JSON.stringify(r.j).slice(0, 200));
ok(await idleQueue(), "queue is empty afterwards");
cs = await cstate(); ok(cs.loaded === null, "models unloaded after stop-and-unload");

// --- 4. auto-free on idle, no tab; prompts that bypass the helper count as activity ---
r = await api("/api/comfyui/gpu/config", { autoFreeMin: 0.05 });   // 3 s
ok(r.status === 200 && r.j.gpu.config.autoFreeMin === 0.05, "auto-free setting saved");
const tp = Date.now();
await prompt(wf("direct app prompt", 25), true, "some-other-app");   // like SillyTavern: straight to ComfyUI
await idleQueue();
const tEnd = Date.now();
ok(await until(async () => (await cstate()).loaded === null, 9000), "auto-free: ComfyUI unloaded after idle with no browser");
ok(Date.now() - tp >= 3000, "…and not before the idle time (a prompt that bypassed the helper counted as activity)", `${Date.now() - tp} ms`);
await until(async () => (await api("/api/comfyui")).j.gpu.lastFreeAt > tp, 4000);
r = await api("/api/comfyui");
ok(r.j.gpu.lastFreeAt > tp && r.j.gpu.config.idleAction === "free", "state exposes lastFreeAt and the setting", JSON.stringify({ l: r.j.gpu.lastFreeAt, tp, c: r.j.gpu.config }));
await api("/api/comfyui/gpu/config", { autoFreeMin: 0 });

// --- 5. make room with LM Studio ---
lmMock.loaded.clear();
lmMock.loaded.set("qwen/qwen3-8b", { context_length: 12345, eval_batch_size: 256, parallel: 4, flash_attention: false, offload_kv_cache_to_gpu: false });
const loadsBefore = lmMock.state.loads.length;
p = await prompt(wf("room test 1", 3));
await idleQueue();
ok(lmMock.loaded.size === 1, "Make room OFF (default): LM Studio untouched by an image");
await api("/api/comfyui/gpu/config", { makeRoom: { enabled: true } });
p = await prompt(wf("room test 2", 6));
ok(p.status === 200 && lmMock.loaded.size === 0 && lmMock.state.unloads.includes("qwen/qwen3-8b"), "Make room ON: the image unloads LM Studio first", JSON.stringify([...lmMock.loaded.keys()]));
r = await api("/api/comfyui");
ok(r.j.gpu.lm.saved[0]?.name === "Qwen3 8b" || /Qwen3/i.test(r.j.gpu.lm.saved[0]?.name || ""), "the unloaded model is remembered", JSON.stringify(r.j.gpu.lm.saved));
await idleQueue();
// the next chat: free ComfyUI first, reload the model with the same settings, then stream
const comfyLoaded = (await cstate()).loaded;
const fr0 = (await cstate()).frees.length;
const chat = await fetch(H + "/lmstudio/v1/chat/completions", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ model: "qwen/qwen3-8b", stream: true, messages: [{ role: "user", content: "hi" }] }) });
const txt = await chat.text();
ok(chat.status === 200 && /data: /.test(txt) && /\[DONE\]/.test(txt), "the chat still streams (the request was only held at the start)", txt.slice(0, 80));
ok(comfyLoaded === "dreamshaper_8.safetensors" && (await cstate()).frees.length > fr0 && (await cstate()).loaded === null, "…ComfyUI was freed first", JSON.stringify({ comfyLoaded }));
const reload = lmMock.state.loads.slice(loadsBefore).filter((l) => l.model === "qwen/qwen3-8b");
ok(reload.length === 1 && reload[0].context_length === 12345 && reload[0].eval_batch_size === 256 && reload[0].flash_attention === false && reload[0].offload_kv_cache_to_gpu === false && !("parallel" in reload[0]), "…and Qwen3 reloaded once with its previous settings", JSON.stringify(reload));
ok(lmMock.loaded.get("qwen/qwen3-8b")?.context_length === 12345, "LM Studio has it loaded with context 12345");
r = await api("/api/comfyui"); ok(r.j.gpu.lm.saved.length === 0, "nothing left to remember");
// concurrent chats must not double-load: unload again, then two chats at once
p = await prompt(wf("room test 3", 4)); await idleQueue();
ok(lmMock.loaded.size === 0, "second image unloads LM Studio again");
const n0 = lmMock.state.loads.length;
await Promise.all([1, 2].map(() => fetch(H + "/lmstudio/v1/chat/completions", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ model: "qwen/qwen3-8b", stream: false, messages: [{ role: "user", content: "hi" }] }) }).then((x) => x.text())));
ok(lmMock.state.loads.slice(n0).filter((l) => l.model === "qwen/qwen3-8b").length === 1, "two chats at once → one reload (no double load)", String(lmMock.state.loads.length - n0));
// direction toggles
await api("/api/comfyui/gpu/config", { makeRoom: { imageUnloadsLm: false } });
p = await prompt(wf("room test 4", 3)); await idleQueue();
ok(lmMock.loaded.size === 1, "per direction: “image unloads LM Studio” off → LM Studio stays loaded");
await api("/api/comfyui/gpu/config", { makeRoom: { imageUnloadsLm: true, lmFreesImage: false } });
p = await prompt(wf("room test 5", 3)); await idleQueue();
ok(lmMock.loaded.size === 0, "image unloads LM Studio again");
const fr1 = (await cstate()).frees.length;
await fetch(H + "/lmstudio/v1/chat/completions", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ model: "qwen/qwen3-8b", stream: false, messages: [{ role: "user", content: "hi" }] }) }).then((x) => x.text());
ok((await cstate()).frees.length === fr1 && lmMock.loaded.size === 1, "per direction: “chat frees ComfyUI” off → ComfyUI left alone, LM Studio reloaded");
// loading a model by hand while ComfyUI holds memory frees ComfyUI first (job) and forgets the remembered model
await api("/api/comfyui/gpu/config", { makeRoom: { lmFreesImage: true } });
lmMock.loaded.clear();
p = await prompt(wf("room test 6", 3)); await idleQueue();
const fr2 = (await cstate()).frees.length;
const job = await api("/api/model-jobs", { model: "google/gemma-3-12b", config: {} });
ok(job.status === 200, "model load job accepted");
await until(async () => (await api("/api/model-jobs/" + job.j.job.id)).j.job.phase === "done", 8000);
ok((await cstate()).frees.length > fr2 && lmMock.loaded.has("google/gemma-3-12b"), "loading an LM Studio model while ComfyUI holds memory frees ComfyUI first");
r = await api("/api/comfyui?fresh=1"); ok(r.j.gpu.lm.saved.length === 0 && r.j.gpu.lm.models.some((m) => m.key === "google/gemma-3-12b" && m.sizeBytes > 0) && !r.j.gpu.lm.models.some((m) => m.key === "qwen/qwen3-8b"), "status lists LM Studio's loaded models with size; the old one is forgotten", JSON.stringify(r.j.gpu.lm.models));
// reload after idle with no chat
lmMock.loaded.clear(); lmMock.loaded.set("qwen/qwen3-8b", { context_length: 9999, flash_attention: true });
await api("/api/comfyui/gpu/config", { makeRoom: { enabled: true, imageUnloadsLm: true, lmFreesImage: true, reloadAfterMin: 0.05 } });
p = await prompt(wf("room test 7", 3)); await idleQueue();
ok(lmMock.loaded.size === 0, "image unloads LM Studio (idle-reload test)");
ok(await until(() => lmMock.loaded.get("qwen/qwen3-8b")?.context_length === 9999, 12000) && (await cstate()).loaded === null, "ComfyUI idle: it's freed and LM Studio comes back with context 9999, with no chat");
await api("/api/comfyui/gpu/config", { makeRoom: { enabled: false } });

// --- 6. helper-managed ComfyUI: autostart on generate, stop on idle, timeout ---
r = await api("/api/comfyui/proc/stop", {});
ok(r.status === 200 && await until(async () => !(await up()), 10000), "Stop (helper-started): the process ends");
const ts = Date.now();
p = await prompt(wf("autostart me", 3));
ok(p.status === 200 && p.j.prompt_id && await up(), "autostart on generate: the request was held, ComfyUI started, the prompt went through", `${p.status} ${Date.now() - ts}ms`);
await idleQueue();
await api("/api/comfyui/gpu/config", { autoFreeMin: 0.05, idleAction: "stop" });
ok(await until(async () => !(await up()), 14000), "stop-on-idle: the helper stops ComfyUI itself after idle");
r = await api("/api/comfyui"); ok(r.j.proc.state === "stopped" && r.j.proc.owned === false, "state: stopped");
await api("/api/comfyui/gpu/config", { autoFreeMin: 0, idleAction: "free" });
// timeout: a command that never listens
await api("/api/comfyui/proc/config", { command: `${JSON.stringify(process.execPath)} -e "setInterval(()=>{},1000)"`, startTimeoutSec: 5 });
const tt = Date.now();
p = await prompt(wf("never starts", 3));
ok(p.status === 503 && /didn't become ready within 5 seconds/.test(p.j?.error || "") && Date.now() - tt < 12000, "timeout path: clear error after the wait", `${p.status} ${p.j?.error}`);
await api("/api/comfyui/proc/stop", {});
await api("/api/comfyui/proc/config", { command: fake, startTimeoutSec: 30 });

// --- 7. a ComfyUI the helper didn't start: Stop/Start refused, never killed ---
const mine = await startMockComfy(cport, { dir: cdir });
r = await api("/api/comfyui/proc/stop", {}); ok(r.status === 409 && (await up()), "Stop is refused for a ComfyUI you started yourself (and it's still running)");
r = await api("/api/comfyui/proc/start", {}); ok(r.status === 409 && /already running/.test(r.j.error), "Start refuses when something already answers on that address", r.j?.error);
r = await api("/api/comfyui"); ok(r.j.proc.owned === false && r.j.proc.canStop === false, "status says the helper doesn't own it");
mine.server.close();

// --- 8. detection ---
const pdir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-portable-"));
fs.mkdirSync(path.join(pdir, "python_embeded"), { recursive: true }); fs.mkdirSync(path.join(pdir, "ComfyUI"), { recursive: true });
fs.writeFileSync(path.join(pdir, "python_embeded", process.platform === "win32" ? "python.exe" : "python"), "");
fs.writeFileSync(path.join(pdir, "ComfyUI", "main.py"), "");
fs.writeFileSync(path.join(pdir, "run_nvidia_gpu.bat"), ".\\python_embeded\\python.exe -s ComfyUI\\main.py --windows-standalone-build --fast\r\npause\r\n");
r = await api("/api/comfyui/proc/detect", { path: pdir });
ok(r.status === 200 && r.j.mode === "auto" && r.j.launch?.kind === "portable" && /--windows-standalone-build --fast --listen 127\.0\.0\.1 --port \d+/.test(r.j.launch.command), "detects the portable layout and reuses run_nvidia_gpu.bat's arguments", r.j.launch?.command);
r = await api("/api/comfyui/proc/config", { path: "/definitely/not/here" });
ok(r.status === 400, "a wrong path gives a helpful error", r.j?.error);
r = await api("/api/comfyui/proc/config", { mode: "manual" });
ok(r.j.mode === "manual" && r.j.canStart === false && /manual/i.test(r.j.reason), "manual mode: the helper never starts it");

helper.kill();
await new Promise((rr) => helper.once("exit", rr));
lmMock.server.close();
console.log(fails ? `\n${fails} FAILED` : "\nAll GPU tests passed");
process.exit(fails ? 1 : 0);
