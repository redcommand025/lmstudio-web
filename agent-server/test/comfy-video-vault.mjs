// Video Privacy Vault + HTTP Range (206) test: verifies .mp4 & .webm outputs from ComfyUI
// are sealed into the encrypted vault, wiped from ComfyUI's output folder, blocked when locked,
// and served with proper Content-Type + Accept-Ranges + 206 Partial Content when unlocked.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as V from "../vault-crypto.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-vid-vault-"));
const outDir = path.join(tmp, "comfy-out");
const cfgDir = path.join(tmp, "helper-cfg");
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(cfgDir, { recursive: true });

// 1. Unit check on sniffMime for video formats
const mp4Bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.from([0, 0, 2, 0]), Buffer.from("isomiso2mp41"), Buffer.alloc(64, 0xab)]);
const webmBytes = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84]), Buffer.from("webm"), Buffer.alloc(48, 0xcd)]);
const movBytes = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from("ftypqt  "), Buffer.alloc(32, 0x11)]);
assert.equal(V.sniffMime(mp4Bytes), "video/mp4");
assert.equal(V.sniffMime(webmBytes), "video/webm");
assert.equal(V.sniffMime(movBytes), "video/quicktime");
assert.equal(V.sniffMime(Buffer.from("unknown"), "clip.mp4"), "video/mp4");
console.log("PASS sniffMime detects mp4, webm, mov, and filename fallback");

// 2. Mock ComfyUI that writes real .mp4 and .webm files into outDir and puts them in outputs.videos / outputs.gifs
const history = {};
let nPrompt = 0;
const mockComfy = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname === "/system_stats") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ system: { comfyui_version: "0.3.20" }, devices: [] }));
  }
  if (u.pathname === "/queue") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
  }
  if (u.pathname === "/prompt" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const pid = "vid-prompt-" + (++nPrompt);
      const mp4Name = `wan_${nPrompt}.mp4`;
      const webmName = `loop_${nPrompt}.webm`;
      fs.writeFileSync(path.join(outDir, mp4Name), mp4Bytes);
      fs.writeFileSync(path.join(outDir, webmName), webmBytes);
      history[pid] = {
        prompt: [1, pid, {}, { client_id: "browser-test" }],
        status: { completed: true, status_str: "success", messages: [["execution_start", { timestamp: Date.now() }], ["execution_success", {}]] },
        outputs: {
          "90": { videos: [{ filename: mp4Name, subfolder: "", type: "output", format: "video/h264-mp4" }] },
          "91": { gifs: [{ filename: webmName, subfolder: "", type: "output", format: "video/webm" }] },
        },
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ prompt_id: pid, number: nPrompt }));
    });
    return;
  }
  if (u.pathname.startsWith("/history/")) {
    const pid = decodeURIComponent(u.pathname.slice("/history/".length));
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify(history[pid] ? { [pid]: history[pid] } : {}));
  }
  if (u.pathname === "/history" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try { const j = JSON.parse(body); for (const id of j.delete || []) delete history[id]; } catch {}
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
    return;
  }
  res.writeHead(404); res.end();
});

await new Promise((r) => mockComfy.listen(0, "127.0.0.1", r));
const comfyPort = mockComfy.address().port;
const helperPort = await freePort();
const helperUrl = `http://127.0.0.1:${helperPort}`;

const token = "test-video-vault-token-1234";
const cfgPath = path.join(cfgDir, "config.json");
fs.writeFileSync(cfgPath, JSON.stringify({ token, workspaceRoots: [cfgDir], browser: { enabled: false } }));

const srv = spawn(process.execPath, [
  path.join(here, "..", "server.js"),
  "--port", String(helperPort),
  "--config", cfgPath,
  "--comfyui-url", `http://127.0.0.1:${comfyPort}`,
], {
  env: { ...process.env, LMW_VAULT_SCRYPT_N: "1024", LMW_VAULT_NO_DPAPI: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});

try {
  let out = "";
  srv.stdout.on("data", (d) => (out += d.toString()));
  srv.stderr.on("data", (d) => (out += d.toString()));
  const t0 = Date.now();
  while (Date.now() - t0 < 10000) {
    if (/rig helper v/.test(out) && /Image vault/.test(out)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(/rig helper v/.test(out), "helper started: " + out);

  const H = (extra = {}) => ({ Authorization: "Bearer " + token, ...extra });

  // Enable password protection
  const cfgR = await fetch(helperUrl + "/api/comfyui/vault/config", {
    method: "POST",
    headers: H({ "Content-Type": "application/json" }),
    body: JSON.stringify({ mode: "password", password: "video-secret-pass", acknowledge: true, outputDir: outDir }),
  });
  assert.equal(cfgR.status, 200);
  console.log("PASS enabled password Privacy Vault");

  // Queue a video prompt through /comfyui/prompt
  const pR = await fetch(helperUrl + "/comfyui/prompt", {
    method: "POST",
    headers: H({ "Content-Type": "application/json" }),
    body: JSON.stringify({ prompt: { "90": { class_type: "SaveVideo", inputs: { filename_prefix: "wan" } } } }),
  });
  assert.equal(pR.status, 200);
  const { prompt_id } = await pR.json();

  // Wait for vault to ingest both .mp4 and .webm outputs
  const vR = await fetch(helperUrl + "/api/comfyui/vault/prompt/" + encodeURIComponent(prompt_id) + "?wait=10000", { headers: H() });
  assert.equal(vR.status, 200);
  const vData = await vR.json();
  assert.equal(vData.state, "done");
  assert.equal(vData.images.length, 2);
  const mp4Item = vData.images.find((x) => x.mime === "video/mp4");
  const webmItem = vData.images.find((x) => x.mime === "video/webm");
  assert.ok(mp4Item?.vault, "mp4 vaulted with mime");
  assert.ok(webmItem?.vault, "webm vaulted with mime");
  assert.ok(mp4Item.size > 0);
  console.log("PASS both .mp4 and .webm outputs vaulted with MIME metadata");

  // Plaintext files MUST be wiped from ComfyUI output dir
  assert.equal(fs.readdirSync(outDir).length, 0, "no plaintext video left in ComfyUI output folder");
  console.log("PASS plaintext videos wiped from ComfyUI output directory");

  // Locked read MUST be rejected with 423
  const lockedR = await fetch(helperUrl + "/api/comfyui/vault/img/" + mp4Item.vault, { headers: H() });
  assert.equal(lockedR.status, 423);
  console.log("PASS locked vault video returns 423");

  // Unlock session
  const uR = await fetch(helperUrl + "/api/comfyui/vault/unlock", {
    method: "POST",
    headers: H({ "Content-Type": "application/json" }),
    body: JSON.stringify({ password: "video-secret-pass" }),
  });
  assert.equal(uR.status, 200);
  const { session } = await uR.json();
  assert.ok(session);

  // Full GET returns video/mp4 + Accept-Ranges: bytes + exact bytes
  const fullR = await fetch(helperUrl + "/api/comfyui/vault/img/" + mp4Item.vault, { headers: H({ "X-LMW-Vault": session }) });
  assert.equal(fullR.status, 200);
  assert.equal(fullR.headers.get("content-type"), "video/mp4");
  assert.equal(fullR.headers.get("accept-ranges"), "bytes");
  const fullBuf = Buffer.from(await fullR.arrayBuffer());
  assert.ok(fullBuf.equals(mp4Bytes));
  console.log("PASS unlocked GET serves exact video/mp4 with Accept-Ranges: bytes");

  // Range GET returns 206 Partial Content with exact slice
  const rangeR = await fetch(helperUrl + "/api/comfyui/vault/img/" + mp4Item.vault, { headers: H({ "X-LMW-Vault": session, Range: "bytes=4-19" }) });
  assert.equal(rangeR.status, 206);
  assert.equal(rangeR.headers.get("content-range"), `bytes 4-19/${mp4Bytes.length}`);
  assert.equal(rangeR.headers.get("content-length"), "16");
  const sliceBuf = Buffer.from(await rangeR.arrayBuffer());
  assert.ok(sliceBuf.equals(mp4Bytes.subarray(4, 20)));
  console.log("PASS Range request returns 206 Partial Content with exact byte slice");

  // Out-of-bounds Range returns 416
  const badRangeR = await fetch(helperUrl + "/api/comfyui/vault/img/" + mp4Item.vault, { headers: H({ "X-LMW-Vault": session, Range: "bytes=99999-100000" }) });
  assert.equal(badRangeR.status, 416);
  console.log("PASS out-of-bounds Range returns 416");

  // HEAD request returns 200 + Accept-Ranges + empty body
  const headR = await fetch(helperUrl + "/api/comfyui/vault/img/" + webmItem.vault, { method: "HEAD", headers: H({ "X-LMW-Vault": session }) });
  assert.equal(headR.status, 200);
  assert.equal(headR.headers.get("content-type"), "video/webm");
  assert.equal(headR.headers.get("accept-ranges"), "bytes");
  assert.equal((await headR.arrayBuffer()).byteLength, 0);
  console.log("PASS HEAD request works for video/webm");

  // Download disposition uses video-*.mp4
  const dlR = await fetch(helperUrl + "/api/comfyui/vault/img/" + mp4Item.vault + "?download=1", { headers: H({ "X-LMW-Vault": session }) });
  assert.equal(dlR.status, 200);
  assert.match(dlR.headers.get("content-disposition") || "", /attachment; filename="video-.*\.mp4"/);
  console.log("PASS download Content-Disposition uses video-*.mp4");

  console.log("ALL PASS");
} finally {
  try { srv.kill("SIGTERM"); } catch {}
  try { mockComfy.close(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
