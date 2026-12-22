// Audio Privacy Vault + HTTP Range (206) test: verifies .mp3, .flac, and .wav outputs from ComfyUI
// are sealed into the encrypted vault, wiped from ComfyUI's output folder, blocked when locked,
// and served with accurate audio Content-Type + Accept-Ranges + 206 Partial Content when unlocked.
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-aud-vault-"));
const outDir = path.join(tmp, "comfy-out");
const cfgDir = path.join(tmp, "helper-cfg");
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(cfgDir, { recursive: true });

// 1. Unit check on sniffMime for audio formats
const mp3Bytes = Buffer.concat([Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00", "latin1"), Buffer.alloc(128, 0xaa)]);
const flacBytes = Buffer.concat([Buffer.from("fLaC"), Buffer.alloc(96, 0xbb)]);
const wavBytes = Buffer.concat([Buffer.from("RIFF"), Buffer.from([100, 0, 0, 0]), Buffer.from("WAVEfmt "), Buffer.alloc(84, 0xcc)]);
const opusBytes = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(24, 0), Buffer.from("OpusHead"), Buffer.alloc(32, 0xdd)]);
const oggBytes = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(24, 0), Buffer.from("vorbis"), Buffer.alloc(32, 0xee)]);
assert.equal(V.sniffMime(mp3Bytes), "audio/mpeg");
assert.equal(V.sniffMime(flacBytes), "audio/flac");
assert.equal(V.sniffMime(wavBytes), "audio/wav");
assert.equal(V.sniffMime(opusBytes), "audio/opus");
assert.equal(V.sniffMime(oggBytes), "audio/ogg");
assert.equal(V.sniffMime(Buffer.from("unknown"), "song.mp3"), "audio/mpeg");
assert.equal(V.sniffMime(Buffer.from("unknown"), "song.flac"), "audio/flac");
assert.equal(V.sniffMime(Buffer.from("unknown"), "song.m4a"), "audio/mp4");
console.log("PASS sniffMime detects mp3, flac, wav, opus, ogg, and filename fallback");

// 2. Mock ComfyUI that writes real .mp3, .flac, and .wav files into outDir and puts them in outputs.audio / outputs.audios
const history = {};
let nPrompt = 0;
const mockComfy = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname === "/system_stats") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ system: { comfyui_version: "0.3.25" }, devices: [] }));
  }
  if (u.pathname === "/queue") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
  }
  if (u.pathname === "/prompt" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const pid = "aud-prompt-" + (++nPrompt);
      const mp3Name = `song_${nPrompt}.mp3`;
      const flacName = `song_${nPrompt}.flac`;
      const wavName = `song_${nPrompt}.wav`;
      fs.writeFileSync(path.join(outDir, mp3Name), mp3Bytes);
      fs.writeFileSync(path.join(outDir, flacName), flacBytes);
      fs.writeFileSync(path.join(outDir, wavName), wavBytes);
      history[pid] = {
        prompt: [1, pid, {}, { client_id: "browser-test" }],
        status: { completed: true, status_str: "success", messages: [["execution_start", { timestamp: Date.now() }], ["execution_success", {}]] },
        outputs: {
          "9": { audio: [{ filename: mp3Name, subfolder: "", type: "output", format: "audio/mpeg" }] },
          "10": { audio: [{ filename: flacName, subfolder: "", type: "output", format: "audio/flac" }] },
          "11": { audios: [{ filename: wavName, subfolder: "", type: "output", format: "audio/wav" }] },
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

const token = "test-audio-vault-token-1234";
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
    body: JSON.stringify({ mode: "password", password: "audio-secret-pass", acknowledge: true, outputDir: outDir }),
  });
  assert.equal(cfgR.status, 200);
  console.log("PASS enabled password Privacy Vault");

  // Queue an audio prompt through /comfyui/prompt
  const pR = await fetch(helperUrl + "/comfyui/prompt", {
    method: "POST",
    headers: H({ "Content-Type": "application/json" }),
    body: JSON.stringify({ prompt: { "9": { class_type: "SaveAudioMP3", inputs: { filename_prefix: "song" } } } }),
  });
  assert.equal(pR.status, 200);
  const { prompt_id } = await pR.json();

  // Wait for vault to ingest .mp3, .flac, and .wav outputs
  const vR = await fetch(helperUrl + "/api/comfyui/vault/prompt/" + encodeURIComponent(prompt_id) + "?wait=10000", { headers: H() });
  assert.equal(vR.status, 200);
  const vData = await vR.json();
  assert.equal(vData.state, "done");
  assert.equal(vData.images.length, 3, "expected 3 vaulted audio files");
  const byMime = Object.fromEntries(vData.images.map((im) => [im.mime, im]));
  assert.ok(byMime["audio/mpeg"], "expected audio/mpeg");
  assert.ok(byMime["audio/flac"], "expected audio/flac");
  assert.ok(byMime["audio/wav"], "expected audio/wav");

  // Plaintext audio files must be wiped from ComfyUI output folder
  assert.deepEqual(fs.readdirSync(outDir), [], "ComfyUI output dir must be wiped after vault ingestion");
  console.log("PASS audio files sealed into vault and wiped from ComfyUI output folder");

  // Without unlock session -> 423 Locked
  const lockedR = await fetch(helperUrl + "/api/comfyui/vault/img/" + byMime["audio/mpeg"].vault, { headers: H() });
  assert.equal(lockedR.status, 423);
  console.log("PASS locked vault returns 423 for audio");

  // Unlock vault
  const unR = await fetch(helperUrl + "/api/comfyui/vault/unlock", {
    method: "POST",
    headers: H({ "Content-Type": "application/json" }),
    body: JSON.stringify({ password: "audio-secret-pass" }),
  });
  assert.equal(unR.status, 200);
  const { session } = await unR.json();
  const HU = (extra = {}) => H({ "X-LMW-Vault": session, ...extra });

  // Verify full GET, HEAD, ?download=1, and HTTP 206 Range streaming for mp3, flac, and wav
  for (const [mime, expected, ext] of [
    ["audio/mpeg", mp3Bytes, "mp3"],
    ["audio/flac", flacBytes, "flac"],
    ["audio/wav", wavBytes, "wav"],
  ]) {
    const id = byMime[mime].vault;
    const full = await fetch(helperUrl + "/api/comfyui/vault/img/" + id, { headers: HU() });
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("content-type"), mime);
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), expected);

    const head = await fetch(helperUrl + "/api/comfyui/vault/img/" + id, { method: "HEAD", headers: HU() });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-type"), mime);
    assert.equal(Number(head.headers.get("content-length")), expected.length);

    const part = await fetch(helperUrl + "/api/comfyui/vault/img/" + id, { headers: HU({ Range: "bytes=0-15" }) });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-type"), mime);
    assert.equal(part.headers.get("content-range"), `bytes 0-15/${expected.length}`);
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), expected.subarray(0, 16));

    const dl = await fetch(helperUrl + "/api/comfyui/vault/img/" + id + "?download=1", { headers: HU() });
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get("content-disposition") || "", new RegExp(`filename="audio-[a-zA-Z0-9_-]+\\.${ext}"`));
  }
  console.log("PASS audio vault GET, HEAD, Range 206, and download headers verified");

  // Lock vault -> must return 423 Locked again
  const lkR = await fetch(helperUrl + "/api/comfyui/vault/lock", { method: "POST", headers: HU() });
  assert.equal(lkR.status, 200);
  const afterLock = await fetch(helperUrl + "/api/comfyui/vault/img/" + byMime["audio/mpeg"].vault, { headers: HU() });
  assert.equal(afterLock.status, 423);
  console.log("PASS locked vault blocks audio access with 423");
} finally {
  try { srv.kill("SIGTERM"); } catch {}
  mockComfy.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
