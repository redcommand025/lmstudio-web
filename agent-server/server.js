#!/usr/bin/env node
// LM Studio Web — rig helper ("agent server").
// Gives the LM Studio Web agent mode sandboxed tools (files, search, terminal,
// web, browser), connects to MCP servers, and can proxy LM Studio so only one
// tunnel is needed. Every request (except /health) needs the bearer token.
import http from "node:http";
import os from "node:os";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { parseArgs, loadConfig, saveConfig, expandHome } from "./config.js";
import { builtinTools, makeSandbox, readRules, classifyCommand, scanWorkspace } from "./tools.js";
import { browserTools, browserAvailable, browserProfileInfo, installBrowser } from "./browser.js";
import { webSearchTool } from "./websearch.js";
import { createChatRefStore } from "./chatrefs.js";
import { makeRoutines } from "./routines.js";
import { makeSubtasks } from "./subtasks.js";
import { McpManager } from "./mcp.js";
import { RunEngine } from "./runs.js";
import { ModelJobs } from "./modeljobs.js";
import { longFetch, applyServerTimeouts, describeUpstreamError } from "./http-agent.js";
import { normalizeBodyReasoning } from "./effort.js";
import { makeComfy } from "./comfy.js";
import { makeComfyGpu } from "./comfygpu.js";
import { makeComfyProc } from "./comfyproc.js";
import { makeGpuMeter, fixtureRunner } from "./gpumem.js";
import { makeVault } from "./vault.js";
import { makeTts } from "./tts.js";
import { makeLoras } from "./loras.js";
import { makeImageGen, packResult } from "./imagegen.js";
import { makePreviewStore, makePreview, previewWidth, previewQuality, isProgressiveFmt } from "./previews.js";
import * as VC from "./vault-crypto.js";
import { makeSillyTavern } from "./sillytavern.js";
import { makeStVault } from "./st-vault.js";
import { maskServers, unmaskServer, unmaskServers, stillMasked, validateAndSanitizeServer } from "./secrets.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import zlib from "node:zlib";
import { makeTailscaleCheck, tailscaleOptionsFromArgs } from "./tailscale.js";
import { makePanic, panicArgs } from "./panic.js";
import { makeLoraCreate } from "./loracreate.js";
import * as DS from "./dataset-core.js";
import { makeKeepAwake } from "./keepawake.js";

const VERSION = "2.13.3";
// 1.6.3: which code is this? A stale npx cache can keep running an older helper. npx github:… unpacks the repo tarball,
// whose package.json has no commit, so the commit is stamped here on each release (and read from git when run from a clone).
const RELEASE_COMMIT = "";
function gitCommit() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const d of [here, path.dirname(here)]) if (fs.existsSync(path.join(d, ".git"))) return execFileSync("git", ["-C", d, "rev-parse", "--short=7", "HEAD"], { timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {}
  return "";
}
const COMMIT = gitCommit() || RELEASE_COMMIT;
const helperInfo = () => ({ version: VERSION, commit: COMMIT });
// A stray rejected promise (a background ComfyUI/LM Studio call, a closed socket) must not take down the helper and every
// rig-side run with it: Node exits on unhandled rejections by default. Log it instead.
process.on("unhandledRejection", (e) => { try { console.warn("[helper] unhandled rejection (kept running):", (e && (e.stack || e.message)) || e); } catch {} });
const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(`LM Studio Web rig helper v${VERSION}

Usage: npx github:redcommand025/lmstudio-web [options]
       node agent-server/server.js [options]

Options:
  --root <dir>         Workspace folder the agent may use (repeatable). Saved to config.
  --allow-outside      Let file tools use paths outside the workspace (saved).
  --sandbox            Turn outside access back off (saved).
  --port <n>           Port to listen on (default 8765).
  --host <addr>        Interface to bind (default 127.0.0.1).
  --origin <url>       Extra allowed browser origin for CORS (repeatable).
  --lmstudio-url <u>   LM Studio server to proxy at /lmstudio (default http://localhost:1234).
  --lmstudio-token <t> LM Studio API token to add when proxying.
  --no-proxy           Disable the /lmstudio proxy.
  --comfyui-url <u>    ComfyUI server to proxy at /comfyui (default http://127.0.0.1:8188). Saved.
  --sillytavern        Start SillyTavern with the helper (installs nothing; saved). --no-sillytavern turns it off.
  --no-panic-window    Don't open the "Press this to stop everything" window on the rig (env LMW_NO_PANIC_WINDOW=1).
  --panic-window       Open that window now (asks a running helper to reopen it; also forces it on non-Windows).
  --rotate-token       Generate a new access token.
  --print-token        Print the token and exit.
  --install-browser    Install Playwright + Chromium for the browser tools, then exit.
  --no-tailscale-check Skip the Tailscale/Funnel check at startup (env LMW_NO_TAILSCALE_CHECK=1).
  --no-tailscale-fix   Check Tailscale but don't try to fix problems (env LMW_NO_TAILSCALE_FIX=1).
  --no-tailscale-recheck  Don't re-check Tailscale every few minutes (env LMW_TAILSCALE_RECHECK_MIN=<minutes>, default 5).
  --config <file>      Use a different config file (default ~/.lmstudio-agent/config.json).
`);
  process.exit(0);
}
if (args.installBrowser) await installBrowser();

const { cfg, file: CONFIG_FILE, created } = loadConfig(args);
if (args.printToken) { console.log(cfg.token); process.exit(0); }
const save = () => saveConfig(cfg, CONFIG_FILE);
const panicOpts = panicArgs();
if (panicOpts.force) { // `--panic-window` while a helper is already running: ask it to (re)open its window, then leave.
  try { const r = await fetch(`http://127.0.0.1:${cfg.port}/panic/open`, { method: "POST", headers: { Authorization: "Bearer " + cfg.token }, signal: AbortSignal.timeout(4000) }); if (r.ok) { console.log(`Reached the running helper v${VERSION} on port ${cfg.port}: asked it to (re)open the stop-everything window. If nothing appears within about 8 s it opens the page in your browser instead.`); process.exit(0); } console.log(`A helper answered on port ${cfg.port} but refused (HTTP ${r.status}); starting a new one.`); } catch { console.log(`No running helper answered on port ${cfg.port}; starting one now, with the stop-everything window.`); }
}

const sandbox = makeSandbox(cfg);
const browserHandle = cfg.browser?.enabled !== false ? browserTools(cfg) : null;
const webSearch = webSearchTool(cfg);
const builtins = { ...builtinTools(cfg, sandbox), ...webSearch, ...(browserHandle || {}) };
const mcp = new McpManager({ info: (m) => console.log(m), warn: (m) => console.warn(m) }, {
  oauthDir: path.join(path.dirname(CONFIG_FILE), "oauth"),
  defaultRedirect: () => `http://localhost:${cfg.port}/oauth/callback`,
});
// Never send secrets back to the browser.
const mcpPublic = () => ({
  servers: mcp.status().map((s) => ({ ...s, config: maskServers({ x: s.config }).x })),
  config: maskServers(cfg.mcpServers),
});

// Which launchers exist on this rig (npx / uvx / docker), so the site can warn before adding a server.
const prereqCache = {};
function hasExe(name) {
  if (name in prereqCache) return prereqCache[name];
  const exts = process.platform === "win32" ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";") : [""];
  const dirs = (process.env.PATH || "").split(path.delimiter);
  let found = false;
  for (const d of dirs) for (const e of exts) { try { fs.accessSync(path.join(d, name + e), fs.constants.X_OK); found = true; } catch {} }
  return (prereqCache[name] = found);
}
const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function oauthPage(res, ok, msg) {
  res.writeHead(ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(`<!doctype html><meta name=viewport content="width=device-width"><title>LM Studio Web agent</title><body style="font-family:system-ui;background:#0f1115;color:#e6e6e6;display:grid;place-items:center;height:90vh"><div style="max-width:480px;text-align:center"><h2>${ok ? "✅ Connected" : "⚠️ Sign-in failed"}</h2><p>${esc(msg)}</p><p style="opacity:.7">You can close this tab and go back to the site.</p></div><script>setTimeout(()=>{try{window.close()}catch(e){}},${ok ? 2500 : 600000})</script>`);
}
const running = new Map(); // call id -> AbortController

// Keep the PC awake while the helper is working (1.7.15, Windows only; see keepawake.js). On unless turned off in Settings.
const keepAwake = makeKeepAwake({ enabled: cfg.keepAwake?.enabled !== false, platform: process.env.LMW_KEEPAWAKE_PLATFORM || undefined, exe: process.env.LMW_KEEPAWAKE_EXE || undefined, graceMs: Number(process.env.LMW_KEEPAWAKE_GRACE_MS) || undefined, /* the three env vars are for tests only */ log: { info: (m) => console.log(m), warn: (m) => console.warn(m) } });
// Rig-side runs (chat + agent) that keep going when the browser disconnects.
const runEngine = new RunEngine({
  cfg, dir: path.join(path.dirname(CONFIG_FILE), "runs"), builtins, mcp, keepAwake,
  toolList: () => toolList(), classifyCommand,
  log: { info: (m) => console.log(m), warn: (m) => console.warn(m) },
});
const routineListeners = new Set();
const routines = makeRoutines({
  dir: path.dirname(CONFIG_FILE),
  runPrompt: (opts) => runEngine.runHeadless(opts),
  onEvent: (ev) => { for (const fn of routineListeners) try { fn(ev); } catch {} },
  log: { info: (m) => console.log(m), warn: (m) => console.warn(m) },
});
const subtasks = makeSubtasks({
  runPrompt: (opts) => runEngine.runHeadless(opts),
  onEvent: (ev) => { for (const fn of routineListeners) try { fn(ev); } catch {} },
  log: { info: (m) => console.log(m), warn: (m) => console.warn(m) },
});
Object.assign(builtins, routines.tools, subtasks.tools);
runEngine.hooks = { ...(runEngine.hooks || {}), onStopRun: (runId) => subtasks.stopForParent(runId) };
const modelJobs = new ModelJobs(cfg, { info: (m) => console.log(m), warn: (m) => console.warn(m) }, keepAwake);
function runEvents(req, res, cors, id, after, lite = false) {
  const r = runEngine.get(id);
  if (!r) return send(res, 404, { error: "No such run (it may have expired)." }, cors);
  res.writeHead(200, { ...cors, "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no", Connection: "keep-alive" });
  res.write(": attached\n\n");
  let ended = false;
  const write = (ev) => {
    if (ended) return;
    // lite (1.7.4): the page that started the run already has the history it sent, so don't echo it back.
    const out = lite && ev.type === "init" && ev.data?.history ? { ...ev, data: { ...ev.data, history: undefined, lite: true } } : ev;
    try { res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(out)}\n\n`); } catch {}
    if (ev.type === "end") { ended = true; cleanup(); res.end(); }
  };
  const hb = setInterval(() => { try { res.write(": hb\n\n"); } catch {} }, 15000);
  let unsub = () => {};
  const cleanup = () => { clearInterval(hb); unsub(); };
  res.on("close", cleanup);
  unsub = runEngine.subscribe(id, after, write) || (() => {});
  if (!ended && !["running", "waiting"].includes(r.status)) { ended = true; cleanup(); res.end(); }
}

// 1.7.4: one push stream per page for the run list (and refreshed Supabase tokens) instead of polling.
function runWatch(req, res, cors, userId) {
  res.writeHead(200, { ...cors, "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no", Connection: "keep-alive" });
  res.write(": watching\n\n");
  const unsub = runEngine.watch(userId, (o) => { try { res.write(`data: ${JSON.stringify(o)}\n\n`); } catch {} });
  // 1.7.5: LoRA download progress rides the same stream (small, throttled events; a short snapshot on connect so a
  // reloaded page shows what is still downloading).
  const send = (o) => { try { res.write(`data: ${JSON.stringify(o)}\n\n`); } catch {} };
  send({ type: "dl", full: true, jobs: loras.jobsView(12) });
  const unDl = loras.onDl(send);
  send({ type: "routines", unreadTotal: routines.unreadTotal(), runningIds: routines.getList().runningIds });
  routineListeners.add(send);
  const hb = setInterval(() => { try { res.write(": hb\n\n"); } catch {} }, 25000);
  res.on("close", () => { clearInterval(hb); unsub(); unDl(); routineListeners.delete(send); });
}

function toolList() {
  const list = Object.entries(builtins).map(([name, t]) => ({ name, description: t.description, parameters: t.parameters, readOnly: !!t.readOnly, source: "builtin" }));
  return list.concat(mcp.toolDefs());
}

// ---------- HTTP helpers ----------
function corsHeaders(req) {
  const origin = req.headers.origin;
  if (!origin) return {};
  if (!cfg.allowedOrigins.map((o) => o.replace(/\/+$/, "")).includes(origin)) return null;
  return {
    "Access-Control-Allow-Origin": origin,
    "Vary": "Origin",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Last-Event-ID, X-LMW-Vault, If-None-Match",
    "Access-Control-Expose-Headers": "ETag",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Private-Network": "true",
    "Access-Control-Max-Age": "86400", // 1.9.5: cache CORS preflights (browsers cap at their own max)
  };
}
function etagMatches(inm, etag) {
  if (!inm || !etag) return false;
  const norm = (s) => String(s || "").trim().replace(/^W\//i, "");
  const target = norm(etag);
  return String(inm).split(",").some((part) => { const p = part.trim(); return p === "*" || norm(p) === target; });
}
function send(res, status, body, headers = {}, opts = {}) {
  // 1.6.2: encode BEFORE writing the status. Before, a body JSON.stringify couldn't encode (circular, BigInt) wrote
  // "200 OK" and then failed, so the browser got a 200 with an empty body. Now that becomes a 500 JSON error, logged here.
  let text;
  try {
    text = JSON.stringify(body);
    if (typeof text !== "string") throw new Error("the response body was " + (body === null ? "null" : typeof body));
  } catch (e) {
    console.error(`[helper] couldn't encode the JSON answer for ${res.req?.method || ""} ${res.req?.url || ""}: ${e.stack || e.message || e}`);
    status = 500;
    text = JSON.stringify({ error: `The helper couldn't encode its answer: ${String(e.message || e).split("\n")[0]}` });
  }
  if (res.headersSent) { try { res.end(); } catch {} return; }
  // 1.6.3: compress JSON over 1 KB when the browser accepts it (fetch sends Accept-Encoding and decompresses by itself).
  let out = Buffer.from(text, "utf8");
  const raw = out.length;
  const ae = String(res.req?.headers?.["accept-encoding"] || "");
  const h = { "Content-Type": "application/json; charset=utf-8", ...headers, Vary: headers.Vary ? headers.Vary + ", Accept-Encoding" : "Accept-Encoding" };
  if (opts?.etag && status === 200 && (res.req?.method === "GET" || res.req?.method === "HEAD")) {
    const etag = 'W/"' + crypto.createHash("sha1").update(out).digest("hex").slice(0, 20) + '"';
    h["ETag"] = etag;
    if (etagMatches(res.req?.headers?.["if-none-match"], etag)) {
      const h304 = { ...headers, ETag: etag, Vary: h.Vary };
      delete h304["Content-Type"]; delete h304["Content-Length"];
      res.writeHead(304, h304);
      return res.end();
    }
  }
  if (raw >= 1024 && res.req?.method !== "HEAD") {
    try {
      if (/\bbr\b/.test(ae)) { out = zlib.brotliCompressSync(out, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } }); h["Content-Encoding"] = "br"; }
      else if (/\bgzip\b/.test(ae)) { out = zlib.gzipSync(out, { level: 6 }); h["Content-Encoding"] = "gzip"; }
    } catch (e) { out = Buffer.from(text, "utf8"); delete h["Content-Encoding"]; console.warn("[helper] compression failed: " + e.message); }
  }
  h["Content-Length"] = out.length;
  res.writeHead(status, h);
  res.end(out);
  const url = res.req?.url || "";
  if (url.startsWith("/api/loras") && !url.startsWith("/api/loras/preview")) {
    const ms = res._lmwT0 ? Date.now() - res._lmwT0 : 0;
    const line = `[loras] ${res.req?.method} ${url.split("?")[0]} → ${status}, ${(raw / 1024).toFixed(0)} KB${h["Content-Encoding"] ? ` (${h["Content-Encoding"]} ${(out.length / 1024).toFixed(0)} KB)` : ""}, ${ms} ms`;
    if (raw > 2 * 1024 * 1024) console.warn(line + "  ← large answer; on a slow link the page may time out while it downloads");
    else if (process.env.LMW_DEBUG) console.log(line);
  }
}
async function readJson(req) {
  let data = "";
  for await (const chunk of req) { data += chunk; if (data.length > 20_000_000) throw new Error("Body too large"); }
  return data ? JSON.parse(data) : {};
}
const failures = new Map();
function authOk(req) {
  const h = req.headers.authorization || "";
  return tokenOk(h.startsWith("Bearer ") ? h.slice(7).trim() : "", req);
}
function tokenOk(tok, req) {
  const ip = req.headers["cf-connecting-ip"] || req.socket.remoteAddress;
  const f = failures.get(ip);
  const a = Buffer.from(tok), b = Buffer.from(cfg.token);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  // 1.6.7: the right token always gets in. Through Tailscale Funnel every request comes from 127.0.0.1, so an old tab
  // somewhere polling with a stale token used to lock the user's own devices out for a minute at a time.
  if (ok) return true;
  if (f && f.count >= 20 && Date.now() - f.t < 60_000) return "ratelimited";
  if (!ok) {
    const cur = f && Date.now() - f.t < 60_000 ? f : { count: 0, t: Date.now() };
    cur.count++; failures.set(ip, cur);
  }
  return ok;
}

const previews = makePreviewStore({ dir: path.join(path.dirname(CONFIG_FILE), "preview-cache") });
const vault = makeVault({ cfg, save, dir: path.join(path.dirname(CONFIG_FILE), "comfy-vault"), comfyBase: () => comfy.base(), log: { info: (m) => console.log(m), warn: (m) => console.warn(m) } });
const comfy = makeComfy({ cfg, save, corsHeaders, tokenOk, vault, keepAwake, log: { info: (m) => console.log(m), warn: (m) => console.warn(m) } });
// LoRA library (1.6.0): ~/.lmstudio-agent/loras.json, previews in the vault, downloads from Civitai / Hugging Face.
const loras = makeLoras({ cfg, save, dir: path.dirname(CONFIG_FILE), vault, keepAwake, helperInfo, comfyBase: () => comfy.base(), log: { info: (m) => console.log(m), warn: (m) => console.warn(m) }, previews });
loras.onChange(() => comfy.invalidateObjectInfo?.());

const tailscaleCheck = makeTailscaleCheck({ ...tailscaleOptionsFromArgs(), helperPort: cfg.port, stGatewayPort: cfg.sillytavern?.gatewayPort || 8766, stPublicPort: cfg.sillytavern?.publicPort || 8443 });
const sillyTavern = makeSillyTavern({ cfg, save, configDir: path.dirname(CONFIG_FILE), corsHeaders, keepAwake, log: { info: (m) => console.log(m), warn: (m) => console.warn(m) } });
const stVault = makeStVault({ vault, stDir: () => sillyTavern.dir(), log: { info: (m) => console.log(m), warn: (m) => console.warn(m) } });
const tts = makeTts({ isLmBusy: () => lmInflight > 0, log: { info: (m) => console.log(m), warn: (m) => console.warn(m) } });
sillyTavern.setVault(stVault);

// ---------- GPU sharing (1.5.0): ComfyUI load/unload, auto-free, make room with LM Studio, helper-managed ComfyUI ----------
const gpuLog = { info: (m) => console.log(m), warn: (m) => console.warn(m) };
let lmInflight = 0;
const comfyProc = makeComfyProc({ cfg, save, comfyUrl: () => comfy.base(), log: gpuLog, dir: path.dirname(CONFIG_FILE) });
const gpu = makeComfyGpu({
  cfg, save, comfyBase: () => comfy.base(), proc: comfyProc, dir: path.dirname(CONFIG_FILE), log: gpuLog,
  lm: { get: (p) => modelJobs._get(p), post: (p, b) => modelJobs._post(p, b) },
  lmBusy: () => lmInflight + runEngine.lmActiveCount(),
  // Measured per-process memory (nvidia-smi / Windows GPU counters / RSS). LMW_GPUMEM_FIXTURE is for tests only.
  meter: makeGpuMeter({
    comfyUrl: () => comfy.base(), comfyPid: () => comfyProc.status().pid, log: gpuLog,
    ...(process.env.LMW_GPUMEM_FIXTURE ? { run: fixtureRunner(JSON.parse(fs.readFileSync(process.env.LMW_GPUMEM_FIXTURE, "utf8"))), platform: JSON.parse(fs.readFileSync(process.env.LMW_GPUMEM_FIXTURE, "utf8")).platform || process.platform } : {}),
  }),
});
comfy.setGpu(gpu);
sillyTavern.setGpu(gpu, { lmBegin: () => { lmInflight++; const ka = keepAwake.acquire("chat reply (SillyTavern)"); let done = false; return () => { if (!done) { done = true; lmInflight--; ka(); } }; } });
// "Let AI make images" (1.6.5): the generate_image tool, for rig runs and for POST /api/images/generate.
const imagegen = makeImageGen({ comfyBase: () => comfy.base(), vault, gpu, loras, canStart: () => !!(gpu.conf().startOnGenerate && comfyProc.canStart()), log: { info: (m) => console.log(m), warn: (m) => console.warn(m) } });
// Create LoRA (1.7.14): gather a dataset from e621 / Rule34, keep it encrypted, train with kohya sd-scripts on the PC.
// Before training, the GPU is freed: ComfyUI's models are unloaded and every LM Studio model is unloaded.
async function freeGpuForTraining() {
  await gpu.free({ why: "lora-train" }).catch(() => {});
  try {
    const j = await modelJobs._get("/api/v1/models");
    for (const m of j.models || []) for (const i of m.loaded_instances || []) { try { await modelJobs._post("/api/v1/models/unload", { instance_id: i.id }); } catch {} }
  } catch {}
}
const loraCreate = makeLoraCreate({ cfg, save, dir: path.dirname(CONFIG_FILE), vault, loras, previews, keepAwake, freeGpu: freeGpuForTraining, version: VERSION, log: { info: (m) => console.log(m), warn: (m) => console.warn(m) } });
loras.onChange(() => imagegen.invalidate()); // 1.7.5: a finished LoRA download (or its Civitai info) refreshes the image tool's LoRA list at once
const imageIO = {
  generate: (a, s, o) => keepAwake.hold("generating an image", () => imagegen.generate(a, s, o)),
  catalog: (ckpt) => imagegen.catalog(ckpt),
  listLoras: (args, ckpt) => imagegen.listLoras(args, ckpt),
  // Row for the gallery (comfy_generations) + the small record kept in the chat message. With "hide all prompts" the prompt is sealed.
  pack: async (res) => { const vs = vault.status(""); const hide = !!(vs.active && vs.allPrompts); let sealed = null; if (hide) sealed = vault.seal([JSON.stringify({ positive: res.params.positive, negative: res.params.negative, workflow: null })]).sealed[0]; return packResult(res, { hide, sealed }); },
};
const chatRefs = createChatRefStore({
  dir: path.join(path.dirname(CONFIG_FILE), "chat-refs"),
  vault,
  cfg,
  allowPrivate: process.env.LMW_ALLOW_PRIVATE_FETCH === "1",
  log: { info: (m) => console.log(m), warn: (m) => console.warn(m) },
});
runEngine.hooks = {
  ...(runEngine.hooks || {}),
  beforeLm: (o) => gpu.beforeLm(o),
  image: imageIO,
  chatRefs,
  chatWeb: (convId, name, args, opts) => chatRefs.execChatWebTool(convId, name, args, { ...opts, webSearch }),
  vault,
};
runEngine.attachVault(vault).catch((e) => console.warn("[runs] couldn't load sealed run journals: " + e.message));
modelJobs.hooks = { beforeLoad: (job) => gpu.beforeLm({ model: job.model, kind: "load", src: "load" }) };

// ---------- ComfyUI image vault ----------
// Every route already passed the helper token. Reading images, prompts or deleting needs the vault session too
// (X-LMW-Vault header) when the vault is password protected.
// 1.7.1: GET /api/comfyui/preview?filename=&subfolder=&type=&w=768 → a downscaled JPEG of a plain ComfyUI image, cached on
// the PC. Vault images use /api/comfyui/vault/img/<id>?w=. If the image can't be decoded, the original bytes are returned.
async function previewRoute(req, res, cors, url) {
  const q = url.searchParams;
  const filename = q.get("filename") || "";
  if (!filename || /[\\/]/.test(filename) || /(^|[\\/])\.\.([\\/]|$)/.test(q.get("subfolder") || "")) return send(res, 400, { error: "Bad filename" }, cors);
  const vq = new URLSearchParams({ filename, subfolder: q.get("subfolder") || "", type: q.get("type") || "output" });
  const wq = q.get("w");
  const w = q.get("full") === "1" && !wq ? 0 : previewWidth(wq);
  const quality = previewQuality(q.get("q"));
  const progressive = isProgressiveFmt(q.get("fmt"));
  try {
    let stamp = "", gone = false;
    try { const f = vault.fileOf?.({ filename, subfolder: q.get("subfolder") || "", type: q.get("type") || "output" }); if (f) { try { const st = await fs.promises.stat(f); stamp = `${st.mtimeMs}:${st.size}`; } catch (e) { gone = e.code === "ENOENT"; } } } catch {}
    const guarded = vault.active();   // image protection on: no plain preview on disk
    if (guarded) await previews.clearDisk?.();
    if (guarded && gone) return send(res, 404, { error: "Not found" }, cors);   // moved into the vault: only the vault route (with its session) serves it
    const pv = await previews.get("comfy:" + vq.toString() + ":" + stamp, w, async () => {
      const r = await fetch(comfy.base() + "/view?" + vq.toString(), { signal: AbortSignal.timeout(60000) });
      if (r.status === 404) throw Object.assign(new Error("Not found"), { status: 404 });
      if (!r.ok) throw Object.assign(new Error("ComfyUI answered " + r.status), { status: 502 });
      return Buffer.from(await r.arrayBuffer());
    }, { memoryOnly: guarded, quality, progressive });
    res.writeHead(200, { ...cors, "Content-Type": pv.original ? (VC.sniffMime(pv.buf) || "application/octet-stream") : "image/jpeg", "Content-Length": pv.buf.length, "Cache-Control": guarded ? "private, no-store" : "private, max-age=86400", "X-Content-Type-Options": "nosniff", "X-LMW-Preview": pv.original ? "original" : "1", ...(progressive && !pv.original ? { "X-LMW-Progressive": "1" } : {}) });
    return res.end(pv.buf);
  } catch (e) {
    if (e.status === 404) return send(res, 404, { error: "Not found" }, cors);
    return send(res, 502, { error: e.message || String(e), comfyDown: true }, cors);
  }
}

async function vaultRoute(req, res, cors, p, url) {
  const nc = { ...cors, "Cache-Control": "private, no-store", "Pragma": "no-cache" };
  const sid = String(req.headers["x-lmw-vault"] || "");
  const fail = (e) => send(res, e.status || 500, { error: e.message || String(e), locked: !!e.locked, wrong: !!e.wrong, retryAfter: e.retryAfter || 0, missing: !!e.missing }, nc);
  try {
    const sub = p.slice("/api/comfyui/vault".length) || "/";
    if (sub === "/lock" && req.method === "POST") previews.clearMemory();
    if (sub === "/" && req.method === "GET") return send(res, 200, vault.status(sid), nc);
    if (req.method === "GET" || req.method === "HEAD") {
      const m = sub.match(/^\/img\/([A-Za-z0-9_-]{16})$/);
      if (m) {
        const it = await vault.readItem(m[1], sid);
        const mime = it.meta.mime || "application/octet-stream";
        const isVid = mime.startsWith("video/");
        const isAud = mime.startsWith("audio/");
        const isAnim = mime === "image/gif" || mime === "image/apng";
        const vWq = url.searchParams.get("w");
        const vProg = isProgressiveFmt(url.searchParams.get("fmt"));
        const vDl = url.searchParams.get("download") === "1";
        if (((vWq || vProg) && !vDl) && !isVid && !isAud && !isAnim) {   // 1.7.1+ / 1.9.5+: downscaled or progressive JPEG preview (memory cache only; readItem already checked the session)
          const w = vWq ? previewWidth(vWq) : 0;
          const quality = previewQuality(url.searchParams.get("q"));
          const pv = await previews.get("vault:" + m[1], w, async () => it.image, { memoryOnly: true, quality, progressive: vProg });
          const ph = { ...nc, "Content-Type": pv.original ? mime : "image/jpeg", "Content-Length": pv.buf.length, "X-Content-Type-Options": "nosniff", "X-LMW-Preview": pv.original ? "original" : "1", ...(vProg && !pv.original ? { "X-LMW-Progressive": "1" } : {}) };
          res.writeHead(200, ph); return res.end(req.method === "HEAD" ? undefined : pv.buf);
        }
        const thumb = url.searchParams.get("size") === "thumb" && it.thumb;
        const body = thumb ? it.thumb : it.image;
        const ct = thumb ? (it.meta.thumbMime || "image/png") : mime;
        const h = { ...nc, "Content-Type": ct, "Accept-Ranges": "bytes", "X-Content-Type-Options": "nosniff" };
        if (url.searchParams.get("download")) {
          const ext = ct === "audio/flac" ? "flac" : ct === "audio/mpeg" ? "mp3" : ct === "audio/wav" ? "wav" : ct === "audio/opus" ? "opus" : ct === "audio/ogg" ? "ogg" : ct === "audio/mp4" ? "m4a" : ct === "audio/aac" ? "aac" : /mp4/.test(ct) ? "mp4" : /webm/.test(ct) ? "webm" : /quicktime/.test(ct) ? "mov" : /matroska/.test(ct) ? "mkv" : /gif/.test(ct) ? "gif" : /jpeg/.test(ct) ? "jpg" : /webp/.test(ct) ? "webp" : "png";
          h["Content-Disposition"] = `attachment; filename="${isAud ? "audio" : isVid ? "video" : "image"}-${m[1].slice(0, 8)}.${ext}"`;
        }
        const range = req.headers.range;
        if (range && typeof range === "string" && /^bytes=/i.test(range)) {
          const rm = range.match(/^bytes=(\d*)-(\d*)$/i);
          const total = body.length;
          if (!rm || (!rm[1] && !rm[2]) || total === 0) {
            res.writeHead(416, { ...h, "Content-Range": `bytes */${total}`, "Content-Length": 0 });
            return res.end();
          }
          let start = rm[1] ? Number(rm[1]) : Math.max(0, total - Number(rm[2]));
          let end = rm[1] ? (rm[2] ? Math.min(total - 1, Number(rm[2])) : total - 1) : total - 1;
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
            res.writeHead(416, { ...h, "Content-Range": `bytes */${total}`, "Content-Length": 0 });
            return res.end();
          }
          const slice = body.subarray(start, end + 1);
          res.writeHead(206, { ...h, "Content-Range": `bytes ${start}-${end}/${total}`, "Content-Length": slice.length });
          return res.end(req.method === "HEAD" ? undefined : slice);
        }
        h["Content-Length"] = body.length;
        res.writeHead(200, h); return res.end(req.method === "HEAD" ? undefined : body);
      }
      const pm = sub.match(/^\/prompt\/([^/]+)$/);
      if (pm) {
        const pid = decodeURIComponent(pm[1]);
        const wait = Math.min(30000, Number(url.searchParams.get("wait")) || 0);
        const t0 = Date.now();
        let r = await vault.processPrompt(pid);
        while (wait && r.state === "pending" && Date.now() - t0 < wait) { await new Promise((x) => setTimeout(x, 500)); r = await vault.processPrompt(pid); }
        return send(res, 200, r, nc);
      }
      if (sub === "/migrate") return send(res, 200, vault.migration(), nc);
      return send(res, 404, { error: "Not found" }, nc);
    }
    if (req.method !== "POST") return send(res, 405, { error: "Method not allowed" }, nc);
    const b = await readJson(req);
    if (sub === "/config") return send(res, 200, await vault.setConfig(b, sid), nc);
    if (sub === "/detect") return send(res, 200, await vault.detect(), nc);
    if (sub === "/test") return send(res, 200, await vault.testDir(b.dir), nc);
    if (sub === "/unlock") { const out = await vault.unlock(b); runEngine.loadSealedJournals(String(out?.session || b.session || "")).catch(() => {}); return send(res, 200, out, nc); }
    if (sub === "/lock") return send(res, 200, vault.lock(sid, !!b.all), nc);
    if (sub === "/password") return send(res, 200, await vault.changePassword(b), nc);
    if (sub === "/seal") return send(res, 200, vault.seal(b.texts), nc);
    if (sub === "/unseal") return send(res, 200, await vault.unseal(b.items, sid), nc);
    if (sub === "/delete") return send(res, 200, await vault.deleteItems(b.ids, sid), nc);
    if (sub === "/migrate") return send(res, 200, await vault.migrate(b), nc);
    return send(res, 404, { error: "Not found" }, nc);
  } catch (e) { return fail(e); }
}

// ---------- Routes ----------
async function handleToolCall(req, res, cors) {
  const { name, arguments: a = {}, id = crypto.randomUUID() } = await readJson(req);
  res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-cache", "X-Accel-Buffering": "no", ...cors });
  const emit = (o) => { try { res.write(JSON.stringify(o) + "\n"); } catch {} };
  const ctrl = new AbortController();
  running.set(id, ctrl);
  res.on("close", () => { if (!res.writableFinished) ctrl.abort(); });
  const ctx = { emit, signal: ctrl.signal, onAbort: (fn) => ctrl.signal.addEventListener("abort", fn, { once: true }) };
  emit({ type: "start", id });
  const started = Date.now();
  console.log(`[tool] ${name}`); // never the arguments: they can hold prompts, and the console shows on the rig
  try {
    let result;
    if (builtins[name]) result = await builtins[name].run(a, ctx);
    else if (name.startsWith("mcp__")) result = await mcp.call(name, a, ctrl.signal);
    else throw new Error(`Unknown tool: ${name}`);
    emit({ type: "result", ok: !result.isError, content: String(result.content ?? ""), display: result.display || null, ms: Date.now() - started });
  } catch (e) {
    emit({ type: "result", ok: false, content: `Error: ${e.message || e}`, display: null, ms: Date.now() - started });
  } finally {
    running.delete(id);
    res.end();
  }
}

// Image tool for chats that run in the browser tab (the rig runs call imageIO directly). NDJSON: {type:"phase"} lines, then one {type:"result"}.
async function handleImageGenerate(req, res, cors) {
  const { args = {}, settings = {}, convId = "" } = await readJson(req);
  const vaultSecret = String(req.headers["x-lmw-vault"] || "");
  res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-cache", "X-Accel-Buffering": "no", ...cors });
  const emit = (o) => { try { res.write(JSON.stringify(o) + "\n"); } catch {} };
  const ctrl = new AbortController();
  res.on("close", () => { if (!res.writableFinished) ctrl.abort(); });
  const hb = setInterval(() => emit({ type: "hb" }), 10000);
  console.log(`[image] generate_image from the site${args.width && args.height ? ` (${Number(args.width)}×${Number(args.height)})` : ""}`); // never the prompt: it shows on the rig
  try {
    let initBuffer = null;
    if (args?.reference_image && convId) {
      initBuffer = await chatRefs.resolveRef(convId, args.reference_image, { vaultSecret });
    }
    const promptText = String(args?.prompt || "");
    if (promptText) {
      const locked = loraCreate.lockedTags();
      if (locked.length) {
        const hit = DS.bannedHit(DS.textSafetyTokens(promptText), DS.banMatcher(locked));
        if (hit) return emit({ type: "result", ok: false, content: "Blocked: prompt contains a restricted tag from banned-tags.txt (" + hit + ")." });
      }
    }
    const r = await imageIO.generate(args, settings, { signal: ctrl.signal, initBuffer, onPhase: (kind, label, detail) => emit({ type: "phase", kind, label, detail }) });
    if (!r.ok) return emit({ type: "result", ok: false, content: r.content, comfyDown: !!r.comfyDown });
    const pk = await imageIO.pack(r);
    emit({ type: "result", ok: true, content: r.content, image: pk.meta, row: pk.row });
  } catch (e) { emit({ type: "result", ok: false, content: "Error: " + (e.message || e) }); }
  finally { clearInterval(hb); res.end(); }
}

async function handlePreview(req, res, cors) {
  const { name, arguments: a = {} } = await readJson(req);
  const t = builtins[name];
  try {
    const pv = t?.preview ? await t.preview(a) : {};
    send(res, 200, { ok: true, diff: pv.diff || null, danger: pv.danger || (name === "run_command" ? classifyCommand(a.command) : []) }, cors);
  } catch (e) {
    send(res, 200, { ok: false, error: e.message }, cors);
  }
}

async function proxyLmStudio(req, res, cors, rest) {
  if (!cfg.proxyLmStudio) return send(res, 404, { error: "LM Studio proxy is disabled on this helper." }, cors);
  const target = cfg.lmstudioUrl.replace(/\/+$/, "") + "/" + rest;
  const headers = {};
  for (const h of ["content-type", "accept"]) if (req.headers[h]) headers[h] = req.headers[h];
  if (cfg.lmstudioToken) headers.authorization = "Bearer " + cfg.lmstudioToken;
  const ctrl = new AbortController();
  res.on("close", () => { if (!res.writableFinished) ctrl.abort(); });
  const hasBody = !["GET", "HEAD"].includes(req.method);
  let bodyBuf = null;
  if (hasBody) {
    const chunks = [];
    for await (const c of req) { chunks.push(c); if (chunks.reduce((n, x) => n + x.length, 0) > 20_000_000) throw new Error("Body too large"); }
    bodyBuf = Buffer.concat(chunks);
  }
  // reasoning_effort (1.7.8): newer LM Studio builds reject the old "off" value. Rewrite it through the shared mapper
  // (off → "none", unknown values dropped) for every chat request the site sends through the proxy, even from an old
  // cached site. If LM Studio still refuses the field, the request is sent once more without it.
  const isChat = req.method === "POST" && /(^|\/)(v1\/chat\/completions|api\/v0\/chat\/completions)$/i.test(rest.split("?")[0]);
  let effortFixed = false;
  if (isChat && bodyBuf && bodyBuf.includes("reasoning_effort")) {
    try {
      const j = JSON.parse(bodyBuf.toString("utf8"));
      const before = JSON.stringify(j.reasoning_effort);
      normalizeBodyReasoning(j);
      if (JSON.stringify(j.reasoning_effort) !== before) { bodyBuf = Buffer.from(JSON.stringify(j)); effortFixed = true; }
    } catch {}
  }
  const streamHint = /chat\/completions/i.test(rest) && bodyBuf && /"stream"\s*:\s*true/.test(bodyBuf.toString("utf8"));
  let hb = null;
  const stopHb = () => { if (hb) { clearInterval(hb); hb = null; } };
  const startSse = () => {
    if (res.headersSent) return;
    res.writeHead(200, { ...cors, "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no", Connection: "keep-alive" });
    res.write(": proxy-wait\n\n");
    let last = Date.now();
    const mark = () => { last = Date.now(); };
    res._proxyMark = mark;
    hb = setInterval(() => { if (Date.now() - last >= 14000) { try { res.write(": hb\n\n"); last = Date.now(); } catch {} } }, 5000);
  };
  if (streamHint) startSse();
  // Make room automatically (1.5.0): free ComfyUI / reload the remembered LM Studio model before this request goes out.
  let lmEnd = null;
  const gk = /(^|\/)(v1\/chat\/completions|v1\/completions|v1\/responses|api\/v1\/chat)$/i.test(rest.split("?")[0]) ? "chat" : /(^|\/)api\/v1\/models\/load$/i.test(rest.split("?")[0]) ? "load" : null;
  if (gk && req.method === "POST") {
    if (gk === "chat") { lmInflight++; const ka = keepAwake.acquire("chat reply"); let d = false; lmEnd = () => { if (!d) { d = true; lmInflight--; ka(); } }; res.on("close", lmEnd); }
    let model = ""; try { model = String(JSON.parse(bodyBuf?.toString("utf8") || "{}").model || ""); } catch {}
    try { await gpu.beforeLm({ model, kind: gk, src: "site" }); } catch (e) { console.warn("[gpu] " + e.message); }
  }
  try {
    let up = await longFetch(target, { method: req.method, headers, body: bodyBuf || undefined, signal: ctrl.signal });
    if (isChat && !up.ok && up.status >= 400 && up.status < 500 && bodyBuf && bodyBuf.includes("reasoning_effort")) {
      const t = await up.clone().text().catch(() => "");
      if (/reasoning_effort/i.test(t)) {
        try {
          const j = JSON.parse(bodyBuf.toString("utf8"));
          delete j.reasoning_effort;
          const retry = await longFetch(target, { method: req.method, headers, body: JSON.stringify(j), signal: ctrl.signal });
          console.warn(`[lmstudio] LM Studio rejected reasoning_effort (HTTP ${up.status}${effortFixed ? ", after rewriting it" : ""}); retried once without it → HTTP ${retry.status}`);
          up = retry;
        } catch (e) { if (e.name === "AbortError") throw e; }
      }
    }
    if (streamHint) {
      if (!up.ok) {
        const t = await up.text().catch(() => "");
        let msg = t;
        try { const j = JSON.parse(t); msg = j.error?.message || j.error || j.message || t; } catch {}
        res.write("data: " + JSON.stringify({ error: { message: String(msg).slice(0, 500) || ("LM Studio error " + up.status) } }) + "\n\n");
        res.write("data: [DONE]\n\n");
        stopHb(); return res.end();
      }
      if (up.body) {
        const reader = up.body.getReader();
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            res._proxyMark?.();
            res.write(value);
          }
        } finally { stopHb(); res.end(); }
      } else { stopHb(); res.end(); }
      return;
    }
    const outHeaders = { ...cors, "Content-Type": up.headers.get("content-type") || "application/json", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" };
    res.writeHead(up.status, outHeaders);
    if (up.body) Readable.fromWeb(up.body).on("error", () => res.end()).pipe(res);
    else res.end();
  } catch (e) {
    const why = describeUpstreamError(e) || e.message;
    if (streamHint && res.headersSent) {
      try { res.write("data: " + JSON.stringify({ error: { message: `Helper could not reach LM Studio at ${cfg.lmstudioUrl}: ${why}` } }) + "\n\n"); res.write("data: [DONE]\n\n"); } catch {}
      stopHb(); res.end();
    } else if (!res.headersSent) send(res, 502, { error: { message: `Helper could not reach LM Studio at ${cfg.lmstudioUrl}: ${why}. Is the LM Studio server running?` } }, cors);
    else res.end();
  }
}

// "Press this to stop everything" window on the rig (panic.js): local-only routes, handled before CORS/auth below.
const panic = makePanic({
  port: cfg.port, dir: path.dirname(CONFIG_FILE), log: { info: (m) => console.log(m), warn: (m) => console.warn(m) },
  abortRuns: async () => { let n = await loraCreate.panic().catch(() => 0); n += routines.stopAll(); n += subtasks.stopAll(); for (const r of [...runEngine.runs.values()]) if (runEngine.stop(r.id)) n++; for (const c of running.values()) { try { c.abort(); n++; } catch {} } return n; },
  comfyBase: () => comfy.base(), lmUrl: () => cfg.lmstudioUrl, lmToken: () => cfg.lmstudioToken, stPort: () => sillyTavern.conf().port,
  lockVault: () => vault.lock(null, true), stopSillyTavern: () => sillyTavern.shutdown(), stopComfyProc: () => comfyProc.stopAll(),
  stopTailscaleWatch: () => { try { typeof tailscaleCheck !== "undefined" && tailscaleCheck.stop(); } catch {} },
  bearerOk: (t) => tokenOk(t, { headers: {}, socket: { remoteAddress: "127.0.0.1" } }) === true, exit: () => shutdown(),
});

const server = http.createServer(async (req, res) => {
  if (panic.handle(req, res)) return;
  res._lmwT0 = Date.now();
  const cors = corsHeaders(req);
  if (cors === null) return send(res, 403, { error: `Origin ${req.headers.origin} is not allowed. Add it with --origin.` });
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  const url = new URL(req.url, "http://x");
  const p = url.pathname.replace(/\/+$/, "") || "/";
  try {
    if (p === "/health" || p === "/") return send(res, 200, { ok: true, name: "lmstudio-web-agent", version: VERSION, commit: COMMIT, runs: true, stages: true, phases: true, modelJobs: true, effort: true, recover: true, longchat: true, comfyui: true, comfyVault: true, comfyGpu: true, previews: true, sillytavern: true, loras: true, checkpoints: true, modelscope: true, dedupe: true, serverLoops: true, aiImage: true, tts: true, loraDownloads: true, createLora: true, keepAwake: true, chatWebRefs: true, galleryInput: true, aiImageReady: (imagegen.ready().catch(() => {}), imagegen.lastReady()), tailscale: tailscaleCheck.health() }, cors);
    if (p === "/oauth/callback" && req.method === "GET") {
      // Browser redirect from an OAuth provider. Validated by the one-time "state" value, not the helper token.
      const code = url.searchParams.get("code"), state = url.searchParams.get("state"), err = url.searchParams.get("error");
      if (err) return oauthPage(res, false, `${err}: ${url.searchParams.get("error_description") || ""}`);
      if (!code || !state) return oauthPage(res, false, "Missing code or state.");
      try {
        const r = await mcp.finishAuth(state, code);
        return oauthPage(res, r.status === "connected", r.status === "connected" ? `"${r.name}" is connected. Its tools are now available in agent mode.` : `"${r.name}": ${r.error || r.status}`);
      } catch (e) { return oauthPage(res, false, e.message); }
    }
    const auth = authOk(req);
    if (auth === "ratelimited") return send(res, 429, { error: "Too many failed attempts. Try again in a minute." }, cors);
    if (!auth) return send(res, 401, { error: "Missing or invalid helper token." }, cors);

    if (p.startsWith("/lmstudio/") || p === "/lmstudio") return await proxyLmStudio(req, res, cors, req.url.replace(/^\/lmstudio\/?/, ""));
    if (p === "/api/comfyui" && req.method === "GET") {
      const [h, g] = await Promise.all([comfy.health(), gpu.status({ fresh: url.searchParams.get("fresh") === "1" })]);
      return send(res, 200, { ...h, gpu: g, proc: comfyProc.status(), previews: true }, { ...cors, "Cache-Control": "no-store" });
    }
    if (p === "/api/comfyui/gpu" && req.method === "GET") return send(res, 200, { gpu: await gpu.status({ fresh: url.searchParams.get("fresh") === "1" }), proc: comfyProc.status() }, { ...cors, "Cache-Control": "no-store" });
    if (p.startsWith("/api/comfyui/gpu/") && req.method === "POST") {
      const nc = { ...cors, "Cache-Control": "no-store" };
      try {
        const b = await readJson(req), sub = p.slice("/api/comfyui/gpu/".length);
        if (sub === "free") return send(res, 200, await gpu.free({ interrupt: !!b.interrupt, why: "manual" }), nc);
        if (sub === "load") return send(res, 200, await gpu.load({ ckpt: b.ckpt, loras: Array.isArray(b.loras) ? b.loras.slice(0, 16) : [] }), nc);
        if (sub === "config") { gpu.setConfig(b); return send(res, 200, { gpu: await gpu.status(), proc: comfyProc.status() }, nc); }
        return send(res, 404, { error: "Not found" }, nc);
      } catch (e) { return send(res, e.status || 500, { error: e.message || String(e), busy: !!e.busy }, nc); }
    }
    if (p === "/api/comfyui/proc/logs" && req.method === "GET") return send(res, 200, comfyProc.logs(Number(url.searchParams.get("since")) || 0), { ...cors, "Cache-Control": "no-store" });
    if (p.startsWith("/api/comfyui/proc") && ["GET", "POST"].includes(req.method)) {
      const nc = { ...cors, "Cache-Control": "no-store" };
      try {
        const sub = p.slice("/api/comfyui/proc".length).replace(/^\//, "");
        if (!sub && req.method === "GET") return send(res, 200, comfyProc.status(), nc);
        const b = req.method === "POST" ? await readJson(req) : {};
        const r = sub === "config" ? comfyProc.setConfig(b) : sub === "detect" ? comfyProc.detect(b) : sub === "start" ? await comfyProc.start() : sub === "stop" ? await comfyProc.stop() : sub === "restart" ? await comfyProc.restart() : null;
        return r ? send(res, 200, r, nc) : send(res, 404, { error: "Not found" }, nc);
      } catch (e) { return send(res, e.status || 500, { error: e.message || String(e) }, nc); }
    }
    if (p === "/api/comfyui/config" && req.method === "POST") {
      try { const b = await readJson(req); const r = await comfy.setUrl(b.url); await imagegen.ready(true); return send(res, 200, r, cors); }
      catch (e) { return send(res, 400, { error: e.message }, cors); }
    }
    // 2.0.3: images a running ComfyUI prompt has produced so far, in first-produced order (captured from its websocket).
    if (p === "/api/comfyui/streamed" && req.method === "GET") {
      const sid = String(req.headers["x-lmw-vault"] || "");
      const out = comfy.streamed.list(url.searchParams.get("prompt_id") || "");
      if (out.protected && vault.status(sid).needsSession && !vault.status(sid).unlocked) return send(res, 423, { error: "Locked", locked: true, images: [] }, { ...cors, "Cache-Control": "no-store" });
      return send(res, 200, out, { ...cors, "Cache-Control": "no-store" });
    }
    if (p === "/api/comfyui/ws-ticket" && req.method === "POST") return send(res, 200, vault.issueTicket(), { ...cors, "Cache-Control": "no-store" });
    if (p.startsWith("/api/comfyui/vault")) return await vaultRoute(req, res, cors, p, url);
    if (p === "/api/loras/create" || p.startsWith("/api/loras/create/") || p === "/api/loras/tags/autocomplete") return await loraCreate.route(req, res, url, { send, readJson, cors });
    if (p === "/api/loras" || p.startsWith("/api/loras/")) return await loras.route(req, res, url, { send, readJson, cors });
    if (p === "/api/checkpoints" || p.startsWith("/api/checkpoints/")) {
      // Same auth as /api/loras/*; map onto the LoRA library's checkpoint routes.
      const u2 = new URL(url.toString()); u2.pathname = "/api/loras" + p;
      return await loras.route(req, res, u2, { send, readJson, cors });
    }
    if (p === "/api/sillytavern" && req.method === "GET") return send(res, 200, { ...sillyTavern.status(), vault: stVault.status() }, cors);
    if (p.startsWith("/api/sillytavern/vault")) {
      const nc = { ...cors, "Cache-Control": "private, no-store" };
      try {
        const sub = p.slice("/api/sillytavern/vault".length) || "/";
        if (sub === "/" && req.method === "GET") return send(res, 200, stVault.status(), nc);
        if (sub === "/config" && req.method === "POST") {
          const b = await readJson(req);
          const c = {};
          if (typeof b.stImages === "boolean") c.stImages = b.stImages;
          if (typeof b.stExtra === "boolean") c.stExtra = b.stExtra;
          if (c.stImages && !vault.active()) return send(res, 409, { error: "Turn on image protection first (ComfyUI → ⚙ → Privacy), then switch this on." }, nc);
          await vault.setConfig(c, String(req.headers["x-lmw-vault"] || ""));
          stVault.refresh();
          return send(res, 200, stVault.status(), nc);
        }
        if (sub === "/migrate" && req.method === "POST") return send(res, 200, stVault.migrate({ secret: String(req.headers["x-lmw-vault"] || "") }), nc);
        return send(res, 404, { error: "Not found" }, nc);
      } catch (e) { return send(res, e.status || 500, { error: e.message || String(e) }, nc); }
    }
    if (p === "/api/sillytavern/logs" && req.method === "GET") return send(res, 200, sillyTavern.logs(Number(url.searchParams.get("since")) || 0), cors);
    if (p === "/api/sillytavern/credentials" && req.method === "GET") return send(res, 200, sillyTavern.credentials(), { ...cors, "Cache-Control": "no-store" });
    const stm = p.match(/^\/api\/sillytavern\/(install|update|start|stop|restart|link|config|preset)$/);
    if (stm && req.method === "POST") {
      try {
        const b = stm[1] === "config" ? await readJson(req) : {};
        const r = stm[1] === "config" ? sillyTavern.setConfig(b) : stm[1] === "link" ? sillyTavern.link() : await sillyTavern[stm[1]]();
        return send(res, 200, r, { ...cors, "Cache-Control": "no-store" });
      } catch (e) { return send(res, e.status || 500, { error: e.message || String(e) }, cors); }
    }
    // 2.2.0: img2img from the Gallery. POST { vault } or { filename, subfolder, type } → the helper copies that gallery
    // image into ComfyUI's input folder itself and answers { name, subfolder, type }. The picture never travels to the
    // browser and back, so nothing is downloaded and re-uploaded over a slow connection. Vault images need the vault
    // session (X-LMW-Vault) when the vault has a password; a locked vault answers 423.
    if (p === "/api/comfyui/gallery-input" && req.method === "POST") {
      const nc = { ...cors, "Cache-Control": "no-store" };
      try {
        const b = await readJson(req);
        const sid = String(req.headers["x-lmw-vault"] || "");
        let buf, mime = "", ext = ".png";
        if (b.vault) {
          const it = await vault.readItem(String(b.vault), sid);
          buf = it.image; mime = String(it.meta?.mime || "");
        } else {
          const filename = String(b.filename || ""), subfolder = String(b.subfolder || ""), type = ["output", "temp", "input"].includes(b.type) ? b.type : "output";
          if (!filename || /[\\/]/.test(filename) || /(^|[\\/])\.\.([\\/]|$)/.test(subfolder) || subfolder.startsWith("/") || /^[a-z]:/i.test(subfolder)) return send(res, 400, { error: "Bad image name" }, nc);
          if (vault.active()) {
            const f = vault.fileOf?.({ filename, subfolder, type });
            let gone = false; if (f) { try { await fs.promises.stat(f); } catch (e) { gone = e.code === "ENOENT"; } }
            if (gone) return send(res, 404, { error: "That image was moved into the vault or is missing.", missing: true }, nc);
          }
          const vq = new URLSearchParams({ filename, subfolder, type });
          const vr = await fetch(comfy.base() + "/view?" + vq.toString(), { signal: AbortSignal.timeout(60000) });
          if (vr.status === 404) return send(res, 404, { error: "That image is missing on the PC.", missing: true }, nc);
          if (!vr.ok) return send(res, 502, { error: "ComfyUI couldn't read the image (" + vr.status + ")", comfyDown: true }, nc);
          buf = Buffer.from(await vr.arrayBuffer()); mime = String(vr.headers.get("content-type") || "");
          ext = /\.(jpe?g|webp|png|gif)$/i.exec(filename)?.[0] || ".png";
        }
        if (!buf || !buf.length) return send(res, 404, { error: "That image is empty or missing.", missing: true }, nc);
        if (mime && !/^image\//i.test(mime)) return send(res, 400, { error: "Only pictures can be used as a start image." }, nc);
        if (mime) ext = /jpeg/.test(mime) ? ".jpg" : /webp/.test(mime) ? ".webp" : /gif/.test(mime) ? ".gif" : /png/.test(mime) ? ".png" : ext;
        // Random name: no prompt or original file name ends up in ComfyUI's input folder.
        const name = "lmw-gal-" + crypto.randomBytes(6).toString("hex") + ext.toLowerCase();
        const fd = new FormData();
        fd.append("image", new Blob([buf], { type: mime || "image/png" }), name);
        fd.append("overwrite", "false");
        const ur = await fetch(comfy.base() + "/upload/image", { method: "POST", body: fd, signal: AbortSignal.timeout(60000) });
        const j = await ur.json().catch(() => null);
        if (!ur.ok || !j?.name) return send(res, 502, { error: (j && j.error) || "ComfyUI didn't accept the image", comfyDown: !ur.ok }, nc);
        if (vault.active()) vault.afterUpload(j);
        buf = null;
        return send(res, 200, { name: j.name, subfolder: j.subfolder || "", type: j.type || "input" }, nc);
      } catch (e) {
        return send(res, e.status || 500, { error: e.message || String(e), locked: !!e.locked, missing: !!e.missing }, nc);
      }
    }
    if (p === "/api/comfyui/preview" && req.method === "GET") return await previewRoute(req, res, cors, url);
    if (p.startsWith("/comfyui/") || p === "/comfyui") return comfy.proxy(req, res, cors, req.url.replace(/^\/comfyui\/?/, ""));
    // Keep the PC awake while working (1.7.15): GET = { state: "awake"|"idle"|"off", enabled, reasons, … }; POST { enabled } = the Settings toggle.
    if (p === "/api/keepawake" && (req.method === "GET" || req.method === "POST")) {
      if (req.method === "POST") {
        let b; try { b = await readJson(req); } catch (e) { return send(res, 400, { error: e.message }, cors); }
        if (typeof b?.enabled !== "boolean") return send(res, 400, { error: "enabled must be true or false." }, cors);
        if ((cfg.keepAwake?.enabled !== false) !== b.enabled) { cfg.keepAwake = { ...(cfg.keepAwake || {}), enabled: b.enabled }; save(); }
        keepAwake.setEnabled(b.enabled);
      }
      return send(res, 200, { ok: true, ...keepAwake.status() }, { ...cors, "Cache-Control": "no-store" });
    }
    if (p === "/api/info" && req.method === "GET") {
      return send(res, 200, {
        version: VERSION,
        platform: process.platform,
        keepAwake: keepAwake.status(),
        os: `${os.type()} ${os.release()} (${os.arch()})`,
        hostname: os.hostname(),
        shell: cfg.shell || (process.platform === "win32" ? "cmd.exe" : process.env.SHELL || "/bin/sh"),
        workspaceRoots: cfg.workspaceRoots,
        allowOutsideWorkspace: cfg.allowOutsideWorkspace,
        lmstudioProxy: cfg.proxyLmStudio,
        lmstudioUrl: cfg.lmstudioUrl,
        comfyuiUrl: comfy.base(),
        browserAvailable: cfg.browser?.enabled !== false && (await browserAvailable()),
        browserPersistentProfile: !!cfg.browser?.persistentProfile,
        browserProfile: browserProfileInfo(),
        searchEndpoint: cfg.searchEndpoint || "",
        routinesUnread: routines.unreadTotal(),
        rules: await readRules(cfg),
        mcp: mcp.status().map((s) => ({ name: s.name, status: s.status, error: s.error, toolCount: s.tools.length })),
        configFile: CONFIG_FILE,
        prereqs: { node: process.version, npx: hasExe("npx"), uvx: hasExe("uvx"), docker: hasExe("docker") },
        features: ["mcp-test", "mcp-oauth", "mcp-mask", "mcp-patch", "workspace-scan", "runs", "stages", "model-load", "effort", "longchat", "comfyui", "comfy-vault", "comfy-gpu", "sillytavern", "ai-image", "server-loops", "keep-awake", "agent-v2", "routines", "subtasks", "web-search", "browser-v2", "chat-web-refs"],
      }, cors);
    }
    if (p === "/api/session" && req.method === "POST") {
      try {
        const body = await readJson(req);
        const userId = runEngine.setSession(body);
        return send(res, 200, { ok: true, session: userId ? runEngine.sessionPublic(userId) : null }, cors);
      } catch (e) { return send(res, 400, { error: e.message }, cors); }
    }
    if (p === "/api/session" && req.method === "GET") {
      const userId = url.searchParams.get("user") || "";
      const sess = userId ? runEngine.sessionPublic(userId) : null;
      return sess ? send(res, 200, { ok: true, session: sess }, cors) : send(res, 404, { error: "No session for that user on this helper." }, cors);
    }
    if (p === "/api/model-jobs" && req.method === "POST") {
      try { return send(res, 200, { job: modelJobs.start(await readJson(req)) }, cors); }
      catch (e) { return send(res, e.status || 500, { error: e.message || String(e) }, cors); }
    }
    const mj = p.match(/^\/api\/model-jobs\/([\w-]{8,64})$/);
    if (mj && req.method === "GET") {
      let j = modelJobs.get(mj[1]);
      // 1.7.4: ?wait=ms&phase=<current> answers when the phase changes (or after wait), instead of the page asking every second.
      const wait = Math.min(25000, Math.max(0, Number(url.searchParams.get("wait")) || 0)), since = url.searchParams.get("phase");
      if (j && wait && since && j.phase === since) {
        const t0 = Date.now(); let gone = false;
        req.on("close", () => { gone = true; });
        while (!gone && Date.now() - t0 < wait) { await new Promise((r) => setTimeout(r, 250)); j = modelJobs.get(mj[1]); if (!j || j.phase !== since) break; }
      }
      return j ? send(res, 200, { job: j }, cors) : send(res, 404, { error: "No such model job (it may have expired)." }, cors);
    }
    if (p === "/api/runs" && req.method === "GET") return send(res, 200, { runs: runEngine.list(url.searchParams.get("user") || null) }, cors);
    if (p === "/api/runs" && req.method === "POST") {
      try { return send(res, 200, { run: runEngine.start(await readJson(req), { vaultSecret: String(req.headers["x-lmw-vault"] || "") }) }, cors); }
      catch (e) { return send(res, e.status || 500, { error: e.message || String(e) }, cors); }
    }
    if (p === "/api/runs/watch" && req.method === "GET") return runWatch(req, res, cors, url.searchParams.get("user") || null);
    const bm = p.match(/^\/api\/runs\/([\w-]{8,64})\/blob\/(\d{1,5})$/);
    if (bm && req.method === "GET") {
      const sid = String(req.headers["x-lmw-vault"] || "");
      const vs = vault.status(sid);
      if (vs.active && vs.locked) return send(res, 423, { error: "Unlock Privacy Lock to view screenshots.", locked: true }, { ...cors, "Cache-Control": "private, no-store" });
      const b = runEngine.blob(bm[1], Number(bm[2]));
      if (!b) return send(res, 404, { error: "That screenshot is no longer on the rig." }, cors);
      const wParam = url.searchParams.get("w");
      const qParam = url.searchParams.get("q");
      const prog = isProgressiveFmt(url.searchParams.get("fmt"));
      let outBuf = b.data, outMime = b.mime, isProg = false;
      if ((wParam != null || prog) && /^image\/(jpeg|png)$/i.test(b.mime)) {
        const w = wParam != null ? previewWidth(wParam) : 960;
        const q = previewQuality(qParam, 75);
        const pv = makePreview(b.data, w, q, { progressive: prog });
        if (pv?.buf) { outBuf = pv.buf; outMime = "image/jpeg"; isProg = !!pv.progressive; }
      }
      res.writeHead(200, {
        ...cors,
        "Content-Type": outMime,
        "Content-Length": outBuf.length,
        "Cache-Control": vs.active ? "private, no-store" : "private, max-age=86400",
        "X-Content-Type-Options": "nosniff",
        ...(isProg ? { "X-LMW-Progressive": "1" } : {}),
      });
      return res.end(outBuf);
    }
    const rm = p.match(/^\/api\/runs\/([\w-]{8,64})(\/events|\/stop|\/approve|\/synced|\/followup-stop)?$/);
    if (rm) {
      const id = rm[1], act = rm[2] || "";
      if (!act && req.method === "GET") {
        const r = runEngine.get(id);
        return r ? send(res, 200, { run: runEngine.summary(r), pending: r.pendingSave }, cors) : send(res, 404, { error: "No such run" }, cors);
      }
      if (act === "/events" && req.method === "GET") {
        const after = Number(url.searchParams.get("after") ?? req.headers["last-event-id"] ?? 0);
        return runEvents(req, res, cors, id, Number.isFinite(after) ? after : 0, url.searchParams.get("lite") === "1");
      }
      if (act === "/stop" && req.method === "POST") return send(res, 200, { ok: runEngine.stop(id) }, cors);
      if (act === "/followup-stop" && req.method === "POST") return send(res, 200, { ok: runEngine.interruptFollowUps(id) }, cors);
      if (act === "/approve" && req.method === "POST") {
        const b = await readJson(req);
        return send(res, 200, { ok: runEngine.approve(id, String(b.callId || ""), !!b.ok, !!b.always) }, cors);
      }
      if (act === "/synced" && req.method === "POST") {
        const b = await readJson(req);
        return send(res, 200, { ok: true, removed: runEngine.markSynced(id, Array.isArray(b.ids) ? b.ids.map(String) : undefined) }, cors);
      }
      return send(res, 405, { error: "Method not allowed" }, cors);
    }
    if (p === "/api/workspace-scan" && req.method === "GET") {
      try { return send(res, 200, await scanWorkspace(cfg), cors); }
      catch (e) { return send(res, 500, { error: e.message || String(e) }, cors); }
    }
    if (p === "/api/tools" && req.method === "GET") return send(res, 200, { tools: toolList() }, cors);
    if (p === "/api/tools/call" && req.method === "POST") return await handleToolCall(req, res, cors);
    if (p === "/api/images/generate" && req.method === "POST") return await handleImageGenerate(req, res, cors);
    if (p === "/api/tts/status" && req.method === "GET") return send(res, 200, tts.status(), cors);
    if (p === "/api/tts/logs" && req.method === "GET") return send(res, 200, { ok: true, logs: tts.logs() }, cors);
    if (p === "/api/tts/install" && req.method === "POST") {
      const b = await readJson(req, 64 * 1024).catch(() => ({}));
      const out = await tts.install(b?.engine === "clone" ? "clone" : "rig");
      return send(res, out.ok ? 200 : 500, out, cors);
    }
    if (p === "/api/tts/speak" && req.method === "POST") {
      const b = await readJson(req, 8 * 1024 * 1024).catch(() => null);
      if (!b || !b.text) return send(res, 400, { error: "Missing text" }, cors);
      try {
        const out = await tts.speak(b);
        res.writeHead(200, { ...cors, "Content-Type": out.contentType || "audio/mpeg", "Cache-Control": "no-store" });
        return res.end(out.buffer);
      } catch (e) {
        return send(res, 503, { error: String(e.message || e) }, cors);
      }
    }
    // 1.6.6: the compact LoRA list (one entry per character, with trigger words) for chats that run in the tab.
    if (p === "/api/images/loras" && req.method === "GET") { const q = Object.fromEntries(url.searchParams); const filtered = q.list === "1" || ["query", "q", "search", "category", "base", "limit", "offset"].some((k) => q[k] != null && q[k] !== ""); // 2.3.3: list=1 → the full list_loras list
      return send(res, 200, { ok: true, text: filtered ? await imagegen.listLoras(q, q.ckpt || "") : await imagegen.catalog(q.ckpt || "") }, cors); }
    // ---------- Chat mode web tools & reference images (v2.1.0) ----------
    if (p === "/api/chat-web/exec" && req.method === "POST") {
      const nc = { ...cors, "Cache-Control": "private, no-store" };
      try {
        const b = await readJson(req);
        const convId = String(b.convId || "").trim();
        const name = String(b.name || "").trim();
        const a = b.args && typeof b.args === "object" ? b.args : {};
        const r = await chatRefs.execChatWebTool(convId, name, a, { webSearch });
        return send(res, 200, r, nc);
      } catch (e) { return send(res, e.status || 400, { ok: false, error: e.message || String(e), content: "Error: " + (e.message || e) }, nc); }
    }
    const crm = p.match(/^\/api\/chat-refs\/([a-zA-Z0-9_-]{4,80})(?:\/(prompt-data|upload|from-gallery|(ref_\d{1,6})(?:\/(image))?))?$/);
    if (crm) {
      const nc = { ...cors, "Cache-Control": "private, no-store", "Pragma": "no-cache" };
      const sid = String(req.headers["x-lmw-vault"] || "");
      const convId = crm[1], sub = crm[2] || "", refId = crm[3] || "", isImg = !!crm[4];
      try {
        if (!sub && req.method === "GET") return send(res, 200, chatRefs.list(convId, sid), nc);
        if (!sub && req.method === "DELETE") return send(res, 200, await chatRefs.clear(convId), nc);
        if (sub === "prompt-data" && req.method === "GET") return send(res, 200, await chatRefs.promptData(convId, { vaultSecret: sid }), nc);
        if (sub === "upload" && req.method === "POST") {
          const b = await readJson(req, 18 * 1024 * 1024);
          let raw = String(b.base64 || b.dataUrl || "");
          const dm = raw.match(/^data:image\/[a-z0-9.+-]+;base64,([\s\S]+)$/i);
          if (dm) raw = dm[1];
          if (!raw) return send(res, 400, { error: "Missing image data" }, nc);
          const buf = Buffer.from(raw.replace(/\s+/g, ""), "base64");
          const out = await chatRefs.addBuffer(convId, buf, { label: String(b.label || ""), sourceDomain: "upload", vaultSecret: sid });
          return send(res, 200, out, nc);
        }
        if (sub === "from-gallery" && req.method === "POST") {
          const b = await readJson(req);
          let buf = null, mime = "";
          if (b.vault) {
            const it = await vault.readItem(String(b.vault), sid);
            buf = it.image; mime = String(it.meta?.mime || "");
          } else {
            const filename = String(b.filename || ""), subfolder = String(b.subfolder || ""), type = ["output", "temp", "input"].includes(b.type) ? b.type : "output";
            if (!filename || /[\\/]/.test(filename) || /(^|[\\/])\.\.([\\/]|$)/.test(subfolder) || subfolder.startsWith("/") || /^[a-z]:/i.test(subfolder)) return send(res, 400, { error: "Bad image name" }, nc);
            const vq = new URLSearchParams({ filename, subfolder, type });
            const vr = await fetch(comfy.base() + "/view?" + vq.toString(), { signal: AbortSignal.timeout(60000) });
            if (vr.status === 404) return send(res, 404, { error: "That image is missing on the PC.", missing: true }, nc);
            if (!vr.ok) return send(res, 502, { error: "ComfyUI couldn't read the image (" + vr.status + ")", comfyDown: true }, nc);
            buf = Buffer.from(await vr.arrayBuffer()); mime = String(vr.headers.get("content-type") || "");
          }
          if (!buf || !buf.length) return send(res, 404, { error: "That image is empty or missing.", missing: true }, nc);
          if (mime && !/^image\//i.test(mime)) return send(res, 400, { error: "Only pictures can be attached as reference images." }, nc);
          const out = await chatRefs.addBuffer(convId, buf, { label: String(b.label || ""), sourceDomain: "gallery", vaultSecret: sid });
          return send(res, 200, out, nc);
        }
        if (refId && isImg && (req.method === "GET" || req.method === "HEAD")) {
          const thumb = url.searchParams.get("thumb") === "1";
          const img = await chatRefs.readImage(convId, refId, { thumb, vaultSecret: sid });
          const h = { ...nc, "Content-Type": img.mime, "Content-Length": img.buf.length, "X-Content-Type-Options": "nosniff" };
          res.writeHead(200, h);
          return res.end(req.method === "HEAD" ? undefined : img.buf);
        }
        if (refId && !isImg && req.method === "DELETE") return send(res, 200, await chatRefs.remove(convId, refId), nc);
        return send(res, 405, { error: "Method not allowed" }, nc);
      } catch (e) {
        return send(res, e.status || 500, { error: e.message || String(e), locked: !!e.locked }, nc);
      }
    }
    if (p === "/api/tools/preview" && req.method === "POST") return await handlePreview(req, res, cors);
    if (p === "/api/tools/abort" && req.method === "POST") {
      const { id } = await readJson(req);
      running.get(id)?.abort();
      return send(res, 200, { ok: running.has(id) }, cors);
    }

    // ---------- Agent v2.0.0: Routines, Sub-tasks, Browser profile ----------
    if (p === "/api/routines" && req.method === "GET") return send(res, 200, routines.getList(), { ...cors, "Cache-Control": "no-store" });
    if (p === "/api/routines" && req.method === "POST") {
      try { return send(res, 200, { routine: routines.create(await readJson(req)) }, cors); }
      catch (e) { return send(res, e.status || 400, { error: e.message || String(e) }, cors); }
    }
    const rtm = p.match(/^\/api\/routines\/([\w-]{6,64})(\/run|\/stop|\/read)?$/);
    if (rtm) {
      const id = rtm[1], act = rtm[2] || "";
      try {
        if (!act && req.method === "PUT") return send(res, 200, { routine: routines.update(id, await readJson(req)) }, cors);
        if (!act && req.method === "DELETE") return send(res, 200, routines.remove(id), cors);
        if (act === "/run" && req.method === "POST") {
          const entry = await routines.runNow(id, { trigger: "manual" });
          return send(res, 200, { ok: true, entry }, cors);
        }
        if (act === "/stop" && req.method === "POST") return send(res, 200, { ok: routines.stop(id) }, cors);
        if (act === "/read" && req.method === "POST") return send(res, 200, { routine: routines.markRead(id) }, cors);
        return send(res, 405, { error: "Method not allowed" }, cors);
      } catch (e) { return send(res, e.status || 400, { error: e.message || String(e) }, cors); }
    }
    if (p === "/api/subtasks" && req.method === "GET") return send(res, 200, { subtasks: subtasks.list(url.searchParams.get("parent") || null) }, { ...cors, "Cache-Control": "no-store" });
    const subm = p.match(/^\/api\/subtasks\/([\w-]{6,64})(\/stop)?$/);
    if (subm) {
      const id = subm[1], act = subm[2] || "";
      if (!act && req.method === "GET") {
        const st = subtasks.get(id);
        return st ? send(res, 200, { subtask: st }, { ...cors, "Cache-Control": "no-store" }) : send(res, 404, { error: "Sub-task not found." }, cors);
      }
      if (act === "/stop" && req.method === "POST") return send(res, 200, { ok: subtasks.stop(id) }, cors);
      return send(res, 405, { error: "Method not allowed" }, cors);
    }
    if (p === "/api/browser/profile" && req.method === "DELETE") {
      try {
        const r = browserHandle?._clearProfile ? await browserHandle._clearProfile() : { ok: true };
        return send(res, 200, { ...r, browserProfile: browserProfileInfo() }, cors);
      } catch (e) { return send(res, 500, { error: e.message || String(e) }, cors); }
    }

    if (p === "/api/config" && req.method === "PUT") {
      const body = await readJson(req);
      if (Array.isArray(body.workspaceRoots) && body.workspaceRoots.length) {
        const roots = body.workspaceRoots.map((r) => path.resolve(expandHome(String(r))));
        for (const r of roots) fs.mkdirSync(r, { recursive: true });
        cfg.workspaceRoots = roots;
      }
      if (typeof body.commandTimeoutSeconds === "number") cfg.commandTimeoutSeconds = body.commandTimeoutSeconds;
      if (body.browser && typeof body.browser === "object") {
        cfg.browser = { ...(cfg.browser || {}), ...(typeof body.browser.persistentProfile === "boolean" ? { persistentProfile: body.browser.persistentProfile } : {}) };
      }
      if (typeof body.searchEndpoint === "string") cfg.searchEndpoint = body.searchEndpoint.trim().slice(0, 500);
      save();
      return send(res, 200, { ok: true, workspaceRoots: cfg.workspaceRoots, browserPersistentProfile: !!cfg.browser?.persistentProfile, searchEndpoint: cfg.searchEndpoint || "" }, cors);
    }
    if (p === "/api/mcp" && req.method === "GET") return send(res, 200, mcpPublic(), cors);
    if (p === "/api/mcp/relay-callback" && req.method === "POST") {
      // For MCP servers whose OAuth sign-in redirects to http://localhost:<port>/... on the rig (e.g. Google
      // Workspace). If you signed in from another device, its browser can't reach the rig's localhost; paste the
      // URL it landed on and the helper opens it on the rig.
      const { url: cb } = await readJson(req);
      let u;
      try { u = new URL(String(cb)); } catch { return send(res, 400, { error: "That isn't a URL." }, cors); }
      if (!["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) || u.protocol !== "http:") return send(res, 400, { error: "Only http://localhost/... sign-in callback URLs can be relayed." }, cors);
      if (!u.searchParams.get("code") && !u.searchParams.get("error")) return send(res, 400, { error: "This URL has no ?code=… in it. Copy the full address of the page you landed on after approving." }, cors);
      if (u.port === String(cfg.port)) return send(res, 400, { error: "That is the helper's own callback; open it directly." }, cors);
      try {
        const r = await fetch(u, { signal: AbortSignal.timeout(30000), redirect: "follow" });
        const text = (await r.text()).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
        return send(res, 200, { ok: r.ok, status: r.status, message: text.slice(0, 600) }, cors);
      } catch (e) { return send(res, 200, { ok: false, error: `Couldn't reach ${u.host} on the rig: ${e.cause?.code || e.message}. The sign-in listener only runs for a few minutes after the tool asked you to sign in; run the tool again for a fresh link.` }, cors); }
    }
    if (p === "/api/mcp/test" && req.method === "POST") {
      const body = await readJson(req);
      const name = String(body.name || "test");
      const conf = unmaskServer(body.config || {}, cfg.mcpServers[name]);
      if (!conf.command && !conf.url) return send(res, 400, { error: 'Server needs "command" or "url".' }, cors);
      try { validateAndSanitizeServer(conf, { name }); }
      catch (e) { return send(res, 400, { error: e.message }, cors); }
      return send(res, 200, await mcp.test(name, conf, (body.timeoutSeconds || 150) * 1000), cors);
    }
    if (p === "/api/mcp" && req.method === "PUT") {
      // Replace the whole mcpServers object (JSON editor).
      const body = await readJson(req);
      const servers = body.mcpServers ?? body;
      if (typeof servers !== "object" || Array.isArray(servers)) return send(res, 400, { error: "Expected {\"mcpServers\": {...}}" }, cors);
      const next = unmaskServers(servers, cfg.mcpServers);
      try {
        for (const [n, conf] of Object.entries(next)) validateAndSanitizeServer(conf, { name: n });
      } catch (e) { return send(res, 400, { error: e.message }, cors); }
      cfg.mcpServers = next; save();
      await mcp.syncAll(cfg.mcpServers);
      return send(res, 200, mcpPublic(), cors);
    }
    const m = p.match(/^\/api\/mcp\/servers\/([^/]+)(\/restart|\/oauth\/start|\/oauth\/signout)?$/);
    if (m) {
      const name = decodeURIComponent(m[1]);
      if (m[2] && req.method === "POST") {
        if (!cfg.mcpServers[name]) return send(res, 404, { error: "No such server" }, cors);
        if (m[2] === "/oauth/start") {
          const body = await readJson(req);
          const base = String(body.redirectBase || "").replace(/\/+$/, "");
          if (base && /^https?:\/\//.test(base)) cfg.mcpServers[name].oauthRedirectUrl = base + "/oauth/callback";
          cfg.mcpServers[name].auth = "oauth"; save();
        }
        if (m[2] === "/oauth/signout") mcp.signOut(name, cfg.mcpServers[name]);
        await mcp.start(name, cfg.mcpServers[name]);
      } else if (req.method === "PATCH") {
        // Small changes that don't need secrets: enable/disable, per-tool toggles, auto-approve.
        if (!cfg.mcpServers[name]) return send(res, 404, { error: "No such server" }, cors);
        const body = await readJson(req);
        const c = cfg.mcpServers[name];
        const wasDisabled = !!c.disabled;
        if (typeof body.disabled === "boolean") c.disabled = body.disabled;
        if (Array.isArray(body.disabledTools)) c.disabledTools = body.disabledTools.map(String);
        if (Array.isArray(body.autoApprove)) c.autoApprove = body.autoApprove.map(String);
        save();
        if (wasDisabled !== !!c.disabled) { if (c.disabled) await mcp.stop(name, true); await mcp.start(name, c); }
        else { const s = mcp.servers.get(name); if (s) s.config = c; }
      } else if (req.method === "PUT") {
        const body = unmaskServer(await readJson(req), cfg.mcpServers[name]);
        if (!body || (!body.command && !body.url)) return send(res, 400, { error: 'Server needs "command" or "url".' }, cors);
        try { validateAndSanitizeServer(body, { name }); }
        catch (e) { return send(res, 400, { error: e.message }, cors); }
        cfg.mcpServers[name] = body; save();
        await mcp.start(name, body);
      } else if (req.method === "DELETE") {
        const old = cfg.mcpServers[name];
        delete cfg.mcpServers[name]; save();
        await mcp.stop(name, true);
        if (old) mcp.signOut(name, old);
      } else return send(res, 405, { error: "Method not allowed" }, cors);
      return send(res, 200, mcpPublic(), cors);
    }
    return send(res, 404, { error: "Not found" }, cors);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: e.message || String(e) }, cors);
    else res.end();
  }
});

applyServerTimeouts(server);
server.on("upgrade", (req, socket, head) => {
  try { if (!comfy.upgrade(req, socket, head)) socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); }
  catch (e) { console.warn("[upgrade]", e.message); try { socket.destroy(); } catch {} }
});
server.listen(cfg.port, cfg.host, async () => {
  const line = "─".repeat(64);
  console.log(`\n${line}\n LM Studio Web rig helper v${VERSION}${COMMIT ? ` (${COMMIT})` : ""}  →  http://${cfg.host}:${cfg.port}\n${line}`);
  console.log(` Access token : ${cfg.token}`);
  console.log(` Workspace    : ${cfg.workspaceRoots.join(", ")}${cfg.allowOutsideWorkspace ? "  (outside access ALLOWED)" : "  (sandboxed)"}`);
  console.log(` Allowed sites: ${cfg.allowedOrigins.join(", ")}`);
  console.log(` LM Studio    : ${cfg.proxyLmStudio ? `proxied at /lmstudio → ${cfg.lmstudioUrl}` : "proxy off"}`);
  console.log(` ComfyUI      : proxied at /comfyui → ${comfy.base()}`);
  { const g = gpu.conf(), pr = comfyProc.status(); console.log(` GPU memory   : ${g.autoFreeMin ? `free ComfyUI after ${g.autoFreeMin} min idle` : "auto-free off"} · make room with LM Studio ${g.makeRoom.enabled ? "ON" : "off"} · ComfyUI launch: ${pr.launch ? pr.launch.label : pr.mode === "manual" ? "manual" : "not set"}`); }
  { const vs = vault.status(""); console.log(` Image vault  : ${vs.active ? (vs.mode === "password" ? "password protected (locked until you unlock it on the site)" : "encrypted") + ` · ${vs.count} image${vs.count === 1 ? "" : "s"}${vs.allPrompts ? " · all ComfyUI prompts" : ""}${vs.stImages ? " · SillyTavern images" : ""}` : "off"}`); }
  console.log(` LoRA library : ${cfg.loras?.dir ? cfg.loras.dir : "loras folder found from ComfyUI"} · Civitai key ${cfg.loras?.civitaiKey ? "set" : "not set"}`);
  console.log(` SillyTavern  : ${sillyTavern.status().installed ? "installed" : "not installed"} · gateway http://127.0.0.1:${sillyTavern.conf().gatewayPort}${sillyTavern.conf().autostart ? " · autostart on" : ""}`);
  console.log(` Config file  : ${CONFIG_FILE}${created ? "  (created)" : ""}`);
  console.log(`${line}\n Next: expose this port with a stable https URL (Tailscale Funnel is recommended):\n   tailscale funnel --bg ${cfg.port}\n or a tunnel such as cloudflared. Then paste the https address and this access token\n into the site → Settings → Rig address.\n${line}\n`);
  console.log(` Stop button  : helper v${VERSION} · ${panicOpts.off ? "window off (--no-panic-window)" : "a window on this PC with a red \"Press this to stop everything\" button"} · reopen it with: npx github:redcommand025/lmstudio-web --panic-window`);
  if (!panicOpts.off) panic.openWindow({ force: panicOpts.force });
  sillyTavern.boot();
  comfyProc.boot().catch(() => {});
  imagegen.ready(true).catch(() => {});
  vault.boot();
  loras.boot();
  loraCreate.boot();
  tailscaleCheck.boot(); // non-blocking Tailscale check + self-heal (see tailscale.js)
  stVault.refresh();
  routines.start();
  await mcp.syncAll(cfg.mcpServers);
});

const shutdown = async () => { try { routines.shutdown(); } catch {} try { subtasks.stopAll(); } catch {} try { await browserHandle?._closeAll?.(); } catch {} try { keepAwake.shutdown(); } catch {} try { tailscaleCheck.stop(); } catch {} try { runEngine.closeAll(); } catch {} try { await sillyTavern.shutdown(); } catch {} try { await comfyProc.shutdown(); } catch {} await mcp.closeAll(); process.exit(0); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
