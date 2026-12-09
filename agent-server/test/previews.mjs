// Helper downscaled previews test (1.7.1): GET /api/comfyui/preview?…&w=768 returns a JPEG with a 768 px long edge, is cached
// on disk while image protection is off, and /health + /api/comfyui advertise previews: true. With the vault on (password),
// vault previews (?w=) need the session (423 when locked), are never written to disk, and the plain disk cache is cleared.
//      node agent-server/test/previews.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { startMockComfy } from "./mock-comfy.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const jpeg = createRequire(import.meta.url)(path.join(here, "..", "vendor", "jpeg-js", "index.js"));
const TOKEN = "preview-test-token", PW = "preview-pass-1234";
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(100); } return false; };
const dims = (b) => { try { const d = jpeg.decode(b, { useTArray: true }); return [d.width, d.height]; } catch { return null; } };

const cdir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-mockcomfy-"));
const mock = await startMockComfy(0, { dir: cdir });
const port = await freePort();
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-previews-"));
const CACHE = path.join(home, "preview-cache");
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ token: TOKEN, workspaceRoots: [home], browser: { enabled: false } }));
let helper, out = "";
const start = async () => {
  out = "";
  helper = spawn(process.execPath, [path.join(here, "..", "server.js"), "--port", String(port), "--config", path.join(home, "config.json"), "--comfyui-url", `http://127.0.0.1:${mock.port}`, "--origin", "http://localhost:9999"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LMW_VAULT_SCRYPT_N: "1024", LMW_VAULT_NO_DPAPI: "1" } });
  helper.stdout.on("data", (d) => { out += d; }); helper.stderr.on("data", (d) => { out += d; });
  await until(() => /rig helper v/.test(out) && /Image vault/.test(out), 8000);
};
const stop = async () => { if (!helper) return; const h = helper; helper = null; h.kill(); await new Promise((r) => h.once("exit", r)); };
const H = `http://127.0.0.1:${port}`;
const auth = { Authorization: "Bearer " + TOKEN };
const api = async (p, body, sess) => { const r = await fetch(H + p, { method: body ? "POST" : "GET", headers: { ...auth, "Content-Type": "application/json", ...(sess ? { "X-LMW-Vault": sess } : {}) }, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch {} return { status: r.status, j }; };
const get = async (p, sess) => { const r = await fetch(H + p, { headers: { ...auth, ...(sess ? { "X-LMW-Vault": sess } : {}) } }); return { status: r.status, h: r.headers, b: Buffer.from(await r.arrayBuffer()) }; };
const cacheFiles = () => { try { return fs.readdirSync(CACHE).filter((n) => n.endsWith(".jpg")); } catch { return []; } };
const GRID = fs.readFileSync(process.env.LMW_PHOTO_PNG || "/workspace/lmweb-lowdata-tests/photo-like.png");
const wf = (text) => ({
  "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "dreamshaper_8.safetensors" } },
  "5": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
  "6": { class_type: "CLIPTextEncode", inputs: { text, clip: ["4", 1] } },
  "7": { class_type: "CLIPTextEncode", inputs: { text: "blurry", clip: ["4", 1] } },
  "3": { class_type: "KSampler", inputs: { seed: 7, steps: 3, cfg: 7, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] } },
  "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] } },
  "9": { class_type: "SaveImage", inputs: { filename_prefix: "LMStudioWeb", images: ["8", 0] } },
});
const queue = async (w) => (await (await fetch(H + "/comfyui/prompt", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ prompt: w, client_id: "lmw-test" }) })).json()).prompt_id;
const outs = () => { try { return fs.readdirSync(path.join(cdir, "output")).filter((n) => n.endsWith(".png")); } catch { return []; } };

try {
  await start();
  const h = (await api("/health")).j;
  ok(h.previews === true, "/health advertises previews: true");
<<<<<<< HEAD
  ok(h.version.localeCompare("1.7.1", undefined, { numeric: true }) >= 0, "helper version 1.7.1 or later (" + h.version + ")");
=======
  ok(/^1\.7\.([1-9]|\d\d)$|^1\.([89]|\d\d)\.\d+$/.test(h.version) && h.previews === true, "helper 1.7.1+ with previews (" + h.version + ")");
>>>>>>> b1309f9 (previews test: accept 1.7.1 or later)
  ok((await fetch(H + "/api/comfyui/preview?filename=x.png")).status === 401, "preview needs the helper token (401)");
  ok((await get("/api/comfyui/preview?filename=..%2F..%2Fetc%2Fpasswd")).status === 400, "bad filename → 400");

  // plain image, 1536×1024
  await queue(wf("plain"));
  await until(() => outs().length >= 1);
  const f = outs()[0];
  fs.writeFileSync(path.join(cdir, "output", f), GRID);
  const q = `filename=${encodeURIComponent(f)}&subfolder=&type=output`;
  const orig = await get("/comfyui/view?" + q);
  ok(orig.b.readUInt32BE(16) === 1536, "original is 1536×1024");
  const pv = await get("/api/comfyui/preview?" + q + "&w=768");
  const d = dims(pv.b);
  ok(pv.status === 200 && pv.h.get("content-type") === "image/jpeg" && d && d[0] === 768 && d[1] === 512, "preview: JPEG 768×512 " + JSON.stringify(d));
  ok(pv.b.length < orig.b.length / 3, `preview is much smaller (${pv.b.length} vs ${orig.b.length} bytes)`);
  ok(pv.h.get("x-lmw-preview") === "1", "X-LMW-Preview: 1");
  ok(await until(() => cacheFiles().length === 1), "plain preview cached on disk (protection off)");
  const w512 = dims((await get("/api/comfyui/preview?" + q + "&w=512")).b);
  ok(w512 && w512[0] === 512, "?w=512 → 512 px " + JSON.stringify(w512));
  const big = dims((await get("/api/comfyui/preview?" + q + "&w=5000")).b);
  ok(big && big[0] === 1024, "?w=5000 clamped to 1024 " + JSON.stringify(big));


  // ---------- vault password ----------
  const det = (await api("/api/comfyui/vault/detect", {})).j;
  const en = (await api("/api/comfyui/vault/config", { mode: "password", password: PW, acknowledge: true, idleMinutes: 15, outputDir: det.outputDir, tempDir: det.tempDir, inputDir: det.inputDir })).j;
  ok(en.mode === "password" && en.active, "vault in password mode");
  const plainPv = await get("/api/comfyui/preview?" + q + "&w=768");
  ok(plainPv.status === 404 || plainPv.status === 200, "plain preview route after protection on: " + plainPv.status);
  ok(await until(() => cacheFiles().length === 0), "protection on: plain preview disk cache cleared");

  const pid2 = await queue(wf("vaulted"));
  const vaulted = await until(async () => (await api("/api/comfyui/vault/prompt/" + pid2)).j?.state === "done", 10000);
  const vid = (await api("/api/comfyui/vault/prompt/" + pid2)).j?.images?.[0]?.vault;
  ok(vaulted && !!vid, "a vaulted image exists");
  await api("/api/comfyui/vault/lock", { all: true });
  const locked = await get(`/api/comfyui/vault/img/${vid}?w=768`);
  ok(locked.status === 423, "locked: vault preview → 423 (" + locked.status + ")");
  const un = (await api("/api/comfyui/vault/unlock", { password: PW })).j;
  const sess = un.session;
  ok(!!sess, "unlock gives a session");
  const vp = await get(`/api/comfyui/vault/img/${vid}?w=768`, sess);
  const vd = dims(vp.b);
  ok(vp.status === 200 && vp.h.get("content-type") === "image/jpeg", "unlocked: vault preview 200 JPEG " + vp.h.get("content-type") + " " + JSON.stringify(vd));
  ok(/no-store/.test(vp.h.get("cache-control") || ""), "vault preview: no-store");
  ok(cacheFiles().length === 0, "vault preview not written to disk");
  await api("/api/comfyui/vault/lock", { all: true });
  ok((await get(`/api/comfyui/vault/img/${vid}?w=768`, sess)).status === 423, "after lock: old session's vault preview → 423");
  ok(cacheFiles().length === 0, "still no disk cache");
} catch (e) {
  fails++; console.log("CRASH", e);
} finally {
  await stop(); await mock.close?.();
  console.log(fails ? `FAILED ${fails}` : "ALL PASS");
  process.exit(fails ? 1 : 0);
}
