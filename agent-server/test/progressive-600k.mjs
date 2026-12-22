// Helper progressive JPEG & 600 kbps preview suppression tests:
//   - ?w=96&q=35&fmt=pjpg returns a valid progressive JPEG (SOF2 0xFF 0xC2) under ~5 KB
//   - ?w=360&q=55&fmt=pjpg returns a valid progressive JPEG (0xFF 0xC2) on ComfyUI preview & unlocked vault
//   - Locked vault still returns 423; unlocked vault keeps Cache-Control: private, no-store
//   - ?previews=0 on /comfyui/ws drops binary preview frames while forwarding JSON text progress frames
// Run: node agent-server/test/progressive-600k.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { startMockComfy } from "./mock-comfy.mjs";
import { makeWsPreviewFilter } from "../comfy.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const jpeg = createRequire(import.meta.url)(path.join(here, "..", "vendor", "jpeg-js", "index.js"));
const TOKEN = "prog600k-token", PW = "prog600k-pass-1234";
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(100); } return false; };

function hasSOF2(buf) {
  for (let i = 0; i < buf.length - 1; i++) if (buf[i] === 0xff && buf[i + 1] === 0xc2) return true;
  return false;
}
function dims(b) {
  try { const d = jpeg.decode(b, { useTArray: true }); return [d.width, d.height]; } catch { return null; }
}

// Build a valid 1024x768 RGB PNG with smooth gradient + shapes so JPEG compression behaves realistically
function makeTestPng(w = 1024, h = 768) {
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
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const o = row + 1 + x * 3;
      const cx = (x - w * 0.5) / w, cy = (y - h * 0.5) / h;
      const ring = Math.sin(Math.hypot(cx, cy) * 28) * 35;
      raw[o] = Math.max(0, Math.min(255, Math.round((x / w) * 220 + ring + 20)));
      raw[o + 1] = Math.max(0, Math.min(255, Math.round((y / h) * 200 + 30)));
      raw[o + 2] = Math.max(0, Math.min(255, Math.round(180 - (x / w) * 100 + ring * 0.5)));
    }
  }
  const idat = zlib.deflateSync(raw, { level: 3 });
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

function wsFrame(opcode, payload, fin = true) {
  const p = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  let hdr;
  if (p.length < 126) hdr = Buffer.from([b0, p.length]);
  else if (p.length < 65536) { hdr = Buffer.alloc(4); hdr[0] = b0; hdr[1] = 126; hdr.writeUInt16BE(p.length, 2); }
  else { hdr = Buffer.alloc(10); hdr[0] = b0; hdr[1] = 127; hdr.writeUInt32BE(0, 2); hdr.writeUInt32BE(p.length, 6); }
  return Buffer.concat([hdr, p]);
}

// 1. Unit-test makeWsPreviewFilter directly
{
  const f = makeWsPreviewFilter();
  const outChunks = [];
  f.on("data", (c) => outChunks.push(c));
  const http101 = Buffer.from("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
  const txt1 = wsFrame(1, JSON.stringify({ type: "progress", data: { value: 5, max: 20 } }));
  const bin1 = wsFrame(2, Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 1]), Buffer.alloc(4096, 0xab)]));
  const binFrag1 = wsFrame(2, Buffer.alloc(300, 0xcd), false);
  const ping = wsFrame(9, Buffer.from("hi"));
  const binFrag2 = wsFrame(0, Buffer.alloc(200, 0xef), true);
  const txt2 = wsFrame(1, JSON.stringify({ type: "progress", data: { value: 20, max: 20 } }));
  const stream = Buffer.concat([http101, txt1, bin1, binFrag1, ping, binFrag2, txt2]);
  for (let i = 0; i < stream.length; i += 37) f.write(stream.subarray(i, i + 37));
  f.end();
  await new Promise((r) => f.once("end", r));
  const out = Buffer.concat(outChunks);
  const expected = Buffer.concat([http101, txt1, ping, txt2]);
  ok(out.equals(expected), "makeWsPreviewFilter drops binary & fragmented binary preview frames (" + out.length + "B vs " + stream.length + "B)");
}

// 2. Integration test with live helper + mock ComfyUI
const cdir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-prog600k-comfy-"));
const mock = await startMockComfy(0, { dir: cdir });
const port = await freePort();
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-prog600k-home-"));
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ token: TOKEN, workspaceRoots: [home], browser: { enabled: false } }));

let helper, outLog = "";
const start = async () => {
  outLog = "";
  helper = spawn(process.execPath, [
    path.join(here, "..", "server.js"),
    "--port", String(port),
    "--config", path.join(home, "config.json"),
    "--comfyui-url", "http://127.0.0.1:" + mock.port,
    "--origin", "http://localhost:9999",
  ], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LMW_VAULT_SCRYPT_N: "1024", LMW_VAULT_NO_DPAPI: "1" } });
  helper.stdout.on("data", (d) => { outLog += d; });
  helper.stderr.on("data", (d) => { outLog += d; });
  await until(() => /rig helper v/.test(outLog) && /Image vault/.test(outLog), 8000);
};
const stop = async () => { if (!helper) return; const h = helper; helper = null; h.kill(); await new Promise((r) => h.once("exit", r)); };

const H = "http://127.0.0.1:" + port;
const auth = { Authorization: "Bearer " + TOKEN };
const api = async (p, body, sess) => {
  const r = await fetch(H + p, { method: body ? "POST" : "GET", headers: { ...auth, "Content-Type": "application/json", ...(sess ? { "X-LMW-Vault": sess } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, j };
};
const get = async (p, sess) => {
  const r = await fetch(H + p, { headers: { ...auth, ...(sess ? { "X-LMW-Vault": sess } : {}) } });
  return { status: r.status, h: r.headers, b: Buffer.from(await r.arrayBuffer()) };
};

const PNG = makeTestPng(1024, 768);
const wf = (text) => ({
  "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "dreamshaper_8.safetensors" } },
  "5": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
  "6": { class_type: "CLIPTextEncode", inputs: { text, clip: ["4", 1] } },
  "7": { class_type: "CLIPTextEncode", inputs: { text: "blurry", clip: ["4", 1] } },
  "3": { class_type: "KSampler", inputs: { seed: 42, steps: 3, cfg: 7, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] } },
  "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] } },
  "9": { class_type: "SaveImage", inputs: { filename_prefix: "LMStudioWeb", images: ["8", 0] } },
});
const queue = async (w) => (await (await fetch(H + "/comfyui/prompt", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ prompt: w, client_id: "lmw-prog-test" }) })).json()).prompt_id;
const outs = () => { try { return fs.readdirSync(path.join(cdir, "output")).filter((n) => n.endsWith(".png")); } catch { return []; } };

try {
  await start();
  await queue(wf("prog-plain"));
  await until(() => outs().length >= 1);
  const f = outs()[0];
  fs.writeFileSync(path.join(cdir, "output", f), PNG);
  const q = "filename=" + encodeURIComponent(f) + "&subfolder=&type=output";

  // Stage 1: tiny blur-up placeholder w=96&q=35&fmt=pjpg
  const s1 = await get("/api/comfyui/preview?" + q + "&w=96&q=35&fmt=pjpg");
  const d1 = dims(s1.b);
  ok(s1.status === 200 && s1.h.get("content-type") === "image/jpeg", "Stage 1 returns 200 image/jpeg");
  ok(hasSOF2(s1.b), "Stage 1 has SOF2 (0xFF 0xC2) progressive JPEG marker");
  ok(s1.h.get("x-lmw-progressive") === "1", "Stage 1 sets X-LMW-Progressive: 1");
  ok(d1 && d1[0] === 96 && d1[1] === 72, "Stage 1 dimensions 96x72 (got " + JSON.stringify(d1) + ")");
  ok(s1.b.length < 5120, "Stage 1 placeholder is under 5 KB (" + s1.b.length + " bytes)");

  // Stage 2: 600 kbps progressive preview w=360&q=55&fmt=pjpg
  const s2 = await get("/api/comfyui/preview?" + q + "&w=360&q=55&fmt=pjpg");
  const d2 = dims(s2.b);
  ok(s2.status === 200 && hasSOF2(s2.b), "Stage 2 returns 200 progressive JPEG (SOF2)");
  ok(d2 && d2[0] === 360 && d2[1] === 270, "Stage 2 dimensions 360x270 (got " + JSON.stringify(d2) + ")");
  ok(s2.b.length < 30000, "Stage 2 preview is compact (" + s2.b.length + " bytes)");

  // Full-res progressive JPEG (?full=1&q=85&fmt=pjpg)
  const sFull = await get("/api/comfyui/preview?" + q + "&full=1&q=85&fmt=pjpg");
  const dFull = dims(sFull.b);
  ok(sFull.status === 200 && hasSOF2(sFull.b) && dFull && dFull[0] === 1024 && dFull[1] === 768, "Full-res progressive JPEG is 1024x768 (" + sFull.b.length + " bytes)");

  // Privacy Vault: enable vault, vault an image, verify 423 when locked, progressive JPEG + no-store when unlocked
  const det = (await api("/api/comfyui/vault/detect", {})).j;
  const en = (await api("/api/comfyui/vault/config", { mode: "password", password: PW, acknowledge: true, idleMinutes: 15, outputDir: det.outputDir, tempDir: det.tempDir, inputDir: det.inputDir })).j;
  ok(en?.mode === "password" && en?.active, "vault configured in password mode");
  const un = (await api("/api/comfyui/vault/unlock", { password: PW })).j;
  ok(!!un?.session, "vault unlock returned session");
  const sid = un.session;

  const pid = await queue(wf("prog-vault"));
  await until(async () => (await api("/api/comfyui/vault/prompt/" + pid)).j?.state === "done", 10000);
  const vid = (await api("/api/comfyui/vault/prompt/" + pid)).j?.images?.[0]?.vault;
  ok(!!vid, "vaulted image id obtained: " + vid);

  const vp1 = await get("/api/comfyui/vault/img/" + vid + "?w=96&q=35&fmt=pjpg", sid);
  ok(vp1.status === 200 && hasSOF2(vp1.b) && vp1.b.length < 5120, "unlocked vault Stage 1 progressive JPEG (" + vp1.b.length + " bytes)");
  ok(/no-store/i.test(vp1.h.get("cache-control") || ""), "unlocked vault keeps Cache-Control: private, no-store");

  const vp2 = await get("/api/comfyui/vault/img/" + vid + "?w=360&q=55&fmt=pjpg", sid);
  ok(vp2.status === 200 && hasSOF2(vp2.b), "unlocked vault Stage 2 progressive JPEG (" + vp2.b.length + " bytes)");
  ok(/no-store/i.test(vp2.h.get("cache-control") || ""), "unlocked vault Stage 2 keeps Cache-Control: private, no-store");

  const vdl = await get("/api/comfyui/vault/img/" + vid + "?download=1&fmt=pjpg", sid);
  ok(vdl.status === 200 && vdl.b[0] === 0x89 && vdl.b[1] === 0x50, "vault ?download=1 returns original PNG");

  await api("/api/comfyui/vault/lock", { all: true }, sid);
  const vlock = await get("/api/comfyui/vault/img/" + vid + "?w=360&q=55&fmt=pjpg", sid);
  ok(vlock.status === 423, "locked vault returns 423 on progressive preview");

  // 3. WebSocket ?previews=0 end-to-end through helper /comfyui/ws
  const wsTest = async (suppress) => {
    const tRes = await api("/api/comfyui/ws-ticket", {});
    const ticket = tRes.j.ticket;
    const qs = "clientId=ws-test-" + (suppress ? "0" : "1") + "&ticket=" + encodeURIComponent(ticket) + (suppress ? "&previews=0" : "");
    const ws = new WebSocket("ws://127.0.0.1:" + port + "/comfyui/ws?" + qs);
    let binCount = 0, txtCount = 0;
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    ws.onmessage = (ev) => { if (typeof ev.data === "string") txtCount++; else binCount++; };
    await fetch(H + "/comfyui/prompt", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ prompt: wf("ws-" + suppress), client_id: "ws-test-" + (suppress ? "0" : "1") }) });
    await until(() => txtCount >= 3, 6000);
    await sleep(300);
    ws.close();
    return { binCount, txtCount };
  };
  const rWith = await wsTest(false);
  const rWithout = await wsTest(true);
  ok(rWith.txtCount >= 3, "WS without previews=0 receives text progress events (" + rWith.txtCount + ", bin=" + rWith.binCount + ")");
  ok(rWithout.txtCount >= 3 && rWithout.binCount === 0, "WS with ?previews=0 suppresses binary preview frames (bin=" + rWithout.binCount + ", txt=" + rWithout.txtCount + ")");
} finally {
  await stop();
  await mock.close?.();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(cdir, { recursive: true, force: true });
}

if (fails) { console.error("FAILED (" + fails + ")"); process.exit(1); }
console.log("ALL progressive-600k helper tests PASSED");
process.exit(0);
