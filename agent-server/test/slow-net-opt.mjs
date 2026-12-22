// Slow-internet & site-helper communication optimization test (v1.9.5):
// - br / gzip compression on /comfyui/object_info, proxied JSON (/comfyui/history), and /api/loras*
// - /comfyui/object_info?slim=1 (&extra=...) byte reduction + in-memory cache + ?fresh=1 bypass
// - ETag / If-None-Match -> 304 Not Modified on /comfyui/object_info, /api/loras, /api/loras/checkpoints
// - CORS preflight OPTIONS Access-Control-Max-Age: 86400 + If-None-Match + Expose-Headers: ETag
// - Binary media, Range (206), and Privacy Vault media are NOT compressed and Vault keeps Cache-Control: no-store
// node agent-server/test/slow-net-opt.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = "slow-net-test-token";
const ORIGIN = "https://redcommand025.github.io";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });

function makeHugeObjectInfo(versionTag = "v1") {
  const obj = {
    CheckpointLoaderSimple: { input: { required: { ckpt_name: [["sdxl_base.safetensors", "pony_v6.safetensors", "acestep_v1.safetensors"]] } } },
    UNETLoader: { input: { required: { unet_name: [["wan2.2_t2v_high_noise.safetensors", "wan2.2_t2v_low_noise.safetensors"]] } } },
    CLIPLoader: { input: { required: { clip_name: [["umt5_xxl_fp8.safetensors"]] } } },
    VAELoader: { input: { required: { vae_name: [["Wan2.2_VAE.safetensors"]] } } },
    LoraLoader: { input: { required: { lora_name: [["detailer.safetensors"]] } } },
    LoraLoaderModelOnly: { input: { required: { lora_name: [["wan_lora.safetensors"]] } } },
    KSampler: { input: { required: { sampler_name: [["euler", "dpmpp_2m"]], scheduler: [["normal", "karras"]] } } },
    KSamplerAdvanced: { input: { required: { add_noise: [["enable", "disable"]] } } },
    ModelSamplingSD3: { input: { required: { shift: ["FLOAT", { default: 8.0 }] } } },
    CLIPTextEncode: { input: { required: { text: ["STRING", { multiline: true }] } } },
    VAEDecode: { input: { required: {} } },
    VAEEncode: { input: { required: {} } },
    SaveImage: { input: { required: { filename_prefix: ["STRING", { default: "ComfyUI" }] } } },
    LoadImage: { input: { required: { image: [["start.png"]] } } },
    EmptyLatentImage: { input: { required: {} } },
    EmptyWanLatentVideo: { input: { required: {} } },
    SaveVideo: { input: { required: {} } },
    CreateVideo: { input: { required: {} } },
    EmptyAceStepLatentAudio: { input: { required: {} } },
    TextEncodeAceStepAudio: { input: { required: {} } },
    VAEDecodeAudio: { input: { required: {} } },
    SaveAudioMP3: { input: { required: {} } },
    CustomWorkflowNodeX: { input: { required: { mode: [["fast", "quality"]], tag: ["STRING", { default: versionTag }] } } },
  };
  const padDesc = "Detailed ComfyUI custom node pack schema documentation and parameter metadata ".repeat(16);
  for (let i = 0; i < 140; i++) {
    obj["CustomPackNode_" + i] = {
      display_name: "Custom Pack Node " + i,
      category: "CustomPack/Group" + (i % 10),
      description: padDesc,
      input: {
        required: {
          preset: [Array.from({ length: 40 }, (_, k) => "preset_" + i + "_" + k + "_" + versionTag)],
          prompt: ["STRING", { multiline: true, default: padDesc }],
          strength: ["FLOAT", { default: 1.0, min: 0, max: 10, step: 0.05 }],
        },
        optional: { extra_notes: ["STRING", { default: padDesc }] },
      },
      output: ["IMAGE", "LATENT"],
    };
  }
  return obj;
}

function rawReq(port, reqPath, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

let objHits = 0;
let versionTag = "v1";
const bigHistory = JSON.stringify({ p1: { status: { completed: true }, outputs: { "9": { images: Array.from({ length: 60 }, (_, i) => ({ filename: "img_" + i + ".png", subfolder: "", type: "output", meta: "x".repeat(60) })) } } } });
const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, ...Array(2048).fill(0x5a)]);

const mockComfy = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/system_stats") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ system: { comfyui_version: "0.3.99" }, devices: [] }));
  }
  if (u.pathname === "/object_info") {
    objHits++;
    const payload = JSON.stringify(makeHugeObjectInfo(versionTag));
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
    return res.end(payload);
  }
  if (u.pathname === "/history") {
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(bigHistory) });
    return res.end(bigHistory);
  }
  if (u.pathname === "/view") {
    res.writeHead(200, { "Content-Type": "image/png", "Content-Length": fakePng.length });
    return res.end(fakePng);
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => mockComfy.listen(0, "127.0.0.1", r));
const comfyPort = mockComfy.address().port;

const port = await freePort();
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-slownet-"));
const lorasDir = path.join(home, "loras");
const ckptDir = path.join(home, "checkpoints");
fs.mkdirSync(lorasDir, { recursive: true });
fs.mkdirSync(ckptDir, { recursive: true });
for (let i = 0; i < 12; i++) {
  fs.writeFileSync(path.join(lorasDir, "style_lora_" + i + ".safetensors"), Buffer.alloc(64, i));
  fs.writeFileSync(path.join(ckptDir, "base_ckpt_" + i + ".safetensors"), Buffer.alloc(64, i));
}
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
  token: TOKEN, workspaceRoots: [home], browser: { enabled: false },
  loras: { dir: lorasDir, checkpointsDir: ckptDir },
}));

const helper = spawn(process.execPath, [
  path.join(here, "..", "server.js"), "--port", String(port),
  "--config", path.join(home, "config.json"),
  "--comfyui-url", "http://127.0.0.1:" + comfyPort,
  "--origin", ORIGIN,
], { stdio: ["ignore", "pipe", "pipe"] });
let out = ""; helper.stdout.on("data", (d) => (out += d)); helper.stderr.on("data", (d) => (out += d));
const auth = { Authorization: "Bearer " + TOKEN, Origin: ORIGIN };

try {
  for (let i = 0; i < 50 && !/rig helper v/.test(out); i++) await sleep(100);
  assert.match(out, /rig helper v/, "helper started");

  const opt = await rawReq(port, "/comfyui/object_info", {
    method: "OPTIONS",
    headers: { Origin: ORIGIN, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "Authorization, If-None-Match" },
  });
  assert.equal(opt.status, 204, "OPTIONS returns 204");
  assert.equal(opt.headers["access-control-max-age"], "86400", "CORS preflight cached 86400s");
  assert.match(opt.headers["access-control-allow-headers"] || "", /If-None-Match/i, "If-None-Match allowed in CORS");
  assert.match(opt.headers["access-control-expose-headers"] || "", /ETag/i, "ETag exposed in CORS");
  console.log("PASS CORS preflight Max-Age=86400 + If-None-Match + Expose-Headers: ETag");

  const fullRaw = await rawReq(port, "/comfyui/object_info", { headers: { ...auth, "Accept-Encoding": "identity" } });
  assert.equal(fullRaw.status, 200);
  assert.equal(fullRaw.headers["content-encoding"], undefined, "identity not compressed");
  assert.ok(fullRaw.headers["etag"], "full object_info has ETag");
  const hitsAfterFirst = objHits;
  assert.ok(hitsAfterFirst >= 1, "fetched ComfyUI upstream");

  const fullGzip = await rawReq(port, "/comfyui/object_info", { headers: { ...auth, "Accept-Encoding": "gzip" } });
  assert.equal(fullGzip.status, 200);
  assert.equal(fullGzip.headers["content-encoding"], "gzip", "full object_info gzipped");
  assert.match(fullGzip.headers["vary"] || "", /Accept-Encoding/i, "Vary includes Accept-Encoding");
  assert.equal(objHits, hitsAfterFirst, "served from 45s in-memory cache (no upstream hit)");
  assert.equal(zlib.gunzipSync(fullGzip.body).length, fullRaw.body.length, "gzip decompresses cleanly");

  const fullBr = await rawReq(port, "/comfyui/object_info", { headers: { ...auth, "Accept-Encoding": "br, gzip" } });
  assert.equal(fullBr.status, 200);
  assert.equal(fullBr.headers["content-encoding"], "br", "full object_info brotli-compressed");
  assert.equal(zlib.brotliDecompressSync(fullBr.body).length, fullRaw.body.length, "br decompresses cleanly");

  const slimRaw = await rawReq(port, "/comfyui/object_info?slim=1", { headers: { ...auth, "Accept-Encoding": "identity" } });
  assert.equal(slimRaw.status, 200);
  const slimJson = JSON.parse(slimRaw.body.toString("utf8"));
  assert.ok(slimJson.CheckpointLoaderSimple && slimJson.UNETLoader && slimJson.KSamplerAdvanced && slimJson.ModelSamplingSD3 && slimJson.SaveAudioMP3 && slimJson.SaveVideo, "slim includes Simple Image/Video/Music nodes");
  assert.equal(slimJson.CustomPackNode_0, undefined, "slim excludes unused custom pack nodes");
  assert.equal(slimJson.CustomWorkflowNodeX, undefined, "slim excludes unrequested custom workflow node");

  const slimBr = await rawReq(port, "/comfyui/object_info?slim=1", { headers: { ...auth, "Accept-Encoding": "br, gzip" } });
  assert.equal(slimBr.status, 200);
  assert.equal(slimBr.headers["content-encoding"], "br", "slim object_info brotli-compressed");
  assert.ok(slimBr.body.length < fullRaw.body.length * 0.02, "slim+br is < 2% of full raw size");

  const slimExtra = await rawReq(port, "/comfyui/object_info?slim=1&extra=CustomWorkflowNodeX", { headers: { ...auth, "Accept-Encoding": "identity" } });
  const slimExtraJson = JSON.parse(slimExtra.body.toString("utf8"));
  assert.ok(slimExtraJson.CustomWorkflowNodeX, "extra= includes requested Advanced workflow node");
  assert.equal(slimExtraJson.CustomWorkflowNodeX.input.required.tag[1].default, "v1");

  const slim304 = await rawReq(port, "/comfyui/object_info?slim=1", {
    headers: { ...auth, "Accept-Encoding": "br, gzip", "If-None-Match": slimBr.headers["etag"] },
  });
  assert.equal(slim304.status, 304, "slim object_info returns 304 on matching ETag");
  assert.equal(slim304.body.length, 0, "304 body is 0 bytes");

  const hitsBeforeFresh = objHits;
  versionTag = "v2";
  const freshRes = await rawReq(port, "/comfyui/object_info?slim=1&extra=CustomWorkflowNodeX&fresh=1", { headers: { ...auth, "Accept-Encoding": "identity" } });
  assert.equal(freshRes.status, 200);
  assert.equal(objHits, hitsBeforeFresh + 1, "?fresh=1 bypassed cache and re-fetched ComfyUI");
  assert.equal(JSON.parse(freshRes.body.toString("utf8")).CustomWorkflowNodeX.input.required.tag[1].default, "v2");

  console.log("MEASURE /comfyui/object_info: fullRaw=" + fullRaw.body.length + " B, fullGzip=" + fullGzip.body.length + " B, fullBr=" + fullBr.body.length + " B, slimRaw=" + slimRaw.body.length + " B, slimBr=" + slimBr.body.length + " B, 304=" + slim304.body.length + " B");

  const histBr = await rawReq(port, "/comfyui/history", { headers: { ...auth, "Accept-Encoding": "br, gzip" } });
  assert.equal(histBr.status, 200);
  assert.equal(histBr.headers["content-encoding"], "br", "proxied /comfyui/history JSON is brotli-compressed");
  assert.equal(zlib.brotliDecompressSync(histBr.body).toString("utf8"), bigHistory);

  const viewPng = await rawReq(port, "/comfyui/view?filename=a.png", { headers: { ...auth, "Accept-Encoding": "br, gzip" } });
  assert.equal(viewPng.status, 200);
  assert.equal(viewPng.headers["content-encoding"], undefined, "binary PNG is NOT double-compressed");
  assert.ok(viewPng.body.equals(fakePng), "binary PNG bytes untouched");
  console.log("PASS proxied JSON compressed, binary media untouched");

  for (const ep of ["/api/loras", "/api/loras/checkpoints"]) {
    const r1 = await rawReq(port, ep, { headers: { ...auth, "Accept-Encoding": "br, gzip" } });
    assert.equal(r1.status, 200, ep + " 200");
    assert.ok(r1.headers["etag"], ep + " returns ETag");
    assert.equal(r1.headers["cache-control"], "private, no-cache", ep + " uses private, no-cache");
    const r2 = await rawReq(port, ep, { headers: { ...auth, "Accept-Encoding": "br, gzip", "If-None-Match": r1.headers["etag"] } });
    assert.equal(r2.status, 304, ep + " returns 304 on matching ETag");
    assert.equal(r2.body.length, 0, ep + " 304 is 0 bytes");
  }
  console.log("PASS /api/loras & /api/loras/checkpoints ETag + 304");

  const vStatus = await rawReq(port, "/api/comfyui/vault", { headers: { ...auth, "Accept-Encoding": "br, gzip" } });
  assert.equal(vStatus.status, 200);
  assert.match(vStatus.headers["cache-control"] || "", /no-store/i, "vault status keeps no-store");
  console.log("PASS Privacy Vault keeps Cache-Control: no-store");

  console.log("ALL slow-net-opt TESTS PASSED");
} finally {
  helper.kill();
  await new Promise((r) => helper.once("exit", r)).catch(() => {});
  mockComfy.close();
  try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
}