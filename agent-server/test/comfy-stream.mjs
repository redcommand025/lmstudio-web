// 2.0.3: the helper captures images a running ComfyUI prompt produces ("executed" websocket events) in first-produced
// order, keeps the job running until the prompt ends, survives a browser reconnect mid-run, orders the vault's results
// by first produced (node "12" before node "5"), and with Privacy Lock on hands out only vault ids (423 when locked)
// and leaves no plaintext behind.
// node agent-server/test/comfy-stream.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = "stream-test-token";
let fails = 0;
const ok = (c, m, x) => { console.log((c ? "PASS " : "FAIL ") + m + (c || x === undefined ? "" : "  — " + JSON.stringify(x))); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });

function crc32(buf) { let c, crc = 0xffffffff; for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; } return (crc ^ 0xffffffff) >>> 0; }
function png(w, h, [r, g, b]) {
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

// ---- mock ComfyUI: node "12" (SaveImage) finishes first, then later node "5" (SaveImage, 2 images), then the end.
const cdir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-stream-comfy-"));
fs.mkdirSync(path.join(cdir, "output")); fs.mkdirSync(path.join(cdir, "temp")); fs.mkdirSync(path.join(cdir, "input"));
const jobs = new Map(); // pid → { stage, done }
const historyText = new Map();
const clients = new Map();
let seq = 0;
const frame = (obj) => { const p = Buffer.from(JSON.stringify(obj)); const l = p.length; let h; if (l < 126) h = Buffer.from([0x81, l]); else { h = Buffer.alloc(4); h[0] = 0x81; h[1] = 126; h.writeUInt16BE(l, 2); } return Buffer.concat([h, p]); };
const send = (cid, obj) => { for (const s of clients.get(cid) || []) try { s.write(frame(obj)); } catch {} };
const GAP = Number(process.env.STREAM_GAP_MS || 2500);
const mock = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const json = (o, st = 200) => { res.writeHead(st, { "Content-Type": "application/json" }); res.end(typeof o === "string" ? o : JSON.stringify(o)); };
  if (u.pathname === "/system_stats") return json({ system: { comfyui_version: "0.3.60", argv: ["main.py", "--output-directory", path.join(cdir, "output")] }, devices: [] });
  if (u.pathname === "/object_info") return json({});
  if (u.pathname === "/queue" && req.method === "GET") {
    const running = [...jobs.entries()].filter(([, j]) => !j.done).map(([id, j]) => [0, id, j.prompt, { client_id: j.cid }]);
    return json({ queue_running: running, queue_pending: [] });
  }
  if (u.pathname === "/prompt" && req.method === "POST") {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const j = JSON.parse(b); const pid = "pid-" + (++seq);
      const job = { prompt: j.prompt, cid: j.client_id, done: false, stage: "start" };
      jobs.set(pid, job);
      json({ prompt_id: pid, number: seq });
      run(pid, job);
    });
    return;
  }
  if (u.pathname.startsWith("/history/")) { const id = decodeURIComponent(u.pathname.slice(9)); return json(historyText.has(id) ? `{"${id}": ${historyText.get(id)}}` : "{}"); }
  if (u.pathname === "/history" && req.method === "POST") { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { try { for (const id of JSON.parse(b).delete || []) historyText.delete(id); } catch {} json({}); }); return; }
  if (u.pathname === "/view") { const f = path.join(cdir, u.searchParams.get("type") || "output", u.searchParams.get("filename") || ""); if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); } res.writeHead(200, { "Content-Type": "image/png" }); return fs.createReadStream(f).pipe(res); }
  res.writeHead(404); res.end();
});
async function run(pid, job) {
  const cid = job.cid;
  send(cid, { type: "execution_start", data: { prompt_id: pid } });
  await sleep(200);
  send(cid, { type: "executing", data: { node: "12", prompt_id: pid } });
  const a = `s_a_${seq}.png`; fs.writeFileSync(path.join(cdir, "output", a), png(32, 32, [200, 30, 30]));
  send(cid, { type: "executed", data: { node: "12", output: { images: [{ filename: a, subfolder: "", type: "output" }] }, prompt_id: pid } });
  job.stage = "one"; job.files = { a };
  await sleep(GAP);
  send(cid, { type: "executing", data: { node: "5", prompt_id: pid } });
  const b = `s_b_${seq}.png`, c = `s_c_${seq}.png`;
  fs.writeFileSync(path.join(cdir, "output", b), png(32, 32, [30, 200, 30]));
  fs.writeFileSync(path.join(cdir, "output", c), png(32, 32, [30, 30, 200]));
  send(cid, { type: "executed", data: { node: "5", output: { images: [{ filename: b, subfolder: "", type: "output" }, { filename: c, subfolder: "", type: "output" }] }, prompt_id: pid } });
  job.stage = "three"; job.files = { a, b, c };
  await sleep(GAP);
  // History text written by hand so node "12" comes before node "5" in the text (JSON.stringify would sort them).
  historyText.set(pid, `{"prompt": [1, "${pid}", {}, {"client_id": "${cid}"}, []], "outputs": {"12": {"images": [{"filename": "${a}", "subfolder": "", "type": "output"}]}, "5": {"images": [{"filename": "${b}", "subfolder": "", "type": "output"}, {"filename": "${c}", "subfolder": "", "type": "output"}]}}, "status": {"status_str": "success", "completed": true, "messages": [["execution_start", {"prompt_id": "${pid}"}], ["execution_success", {"prompt_id": "${pid}"}]]}}`);
  job.done = true; job.stage = "done";
  send(cid, { type: "execution_success", data: { prompt_id: pid } });
  send(cid, { type: "executing", data: { node: null, prompt_id: pid } });
}
mock.on("upgrade", (req, sock) => {
  const key = req.headers["sec-websocket-key"] || "";
  sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64") + "\r\n\r\n");
  const cid = new URL(req.url, "http://x").searchParams.get("clientId") || "x";
  if (!clients.has(cid)) clients.set(cid, new Set());
  clients.get(cid).add(sock);
  sock.on("data", () => {});
  sock.on("close", () => clients.get(cid)?.delete(sock));
  sock.on("error", () => clients.get(cid)?.delete(sock));
});
await new Promise((r) => mock.listen(0, "127.0.0.1", r));

const port = await freePort();
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-stream-home-"));
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ token: TOKEN, workspaceRoots: [home], browser: { enabled: false } }));
const helper = spawn(process.execPath, [path.join(here, "..", "server.js"), "--port", String(port), "--config", path.join(home, "config.json"), "--comfyui-url", `http://127.0.0.1:${mock.address().port}`, "--origin", "http://localhost:9999", "--no-sillytavern"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LMW_VAULT_SCRYPT_N: "1024", LMW_VAULT_NO_DPAPI: "1" } });
let hout = ""; helper.stdout.on("data", (d) => (hout += d)); helper.stderr.on("data", (d) => (hout += d));
const H = `http://127.0.0.1:${port}`;
const auth = (sess) => ({ Authorization: "Bearer " + TOKEN, "Content-Type": "application/json", ...(sess ? { "X-LMW-Vault": sess } : {}) });
const api = async (p, body, sess) => { const r = await fetch(H + p, { method: body ? "POST" : "GET", headers: auth(sess), body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch {} return { status: r.status, j }; };
const streamed = (pid, sess) => api("/api/comfyui/streamed?prompt_id=" + pid, null, sess);
const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(80); } return null; };
const plain = () => fs.readdirSync(path.join(cdir, "output")).filter((n) => n.endsWith(".png"));

function openWs(cid) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/comfyui/ws?clientId=${cid}&token=${TOKEN}`);
    const msgs = [];
    ws.onmessage = (e) => { if (typeof e.data === "string") msgs.push(JSON.parse(e.data)); };
    ws.onopen = () => resolve({ ws, msgs });
    ws.onerror = (e) => reject(new Error("ws error"));
  });
}

try {
  await until(() => /rig helper v/.test(hout), 10000);
  ok((await api("/api/comfyui/streamed?prompt_id=none")).status === 200, "streamed endpoint exists");
  ok((await fetch(H + "/api/comfyui/streamed?prompt_id=none")).status === 401, "streamed endpoint needs the helper token");

  // ---------- plain ----------
  const cid = "lmw-stream-1";
  let c = await openWs(cid);
  const q = await api("/comfyui/prompt", { prompt: { "12": { class_type: "SaveImage", inputs: {} } }, client_id: cid });
  const pid = q.j.prompt_id;
  await until(() => jobs.get(pid)?.stage === "one");
  await sleep(200);
  let s = (await streamed(pid)).j;
  ok(s.images.length === 1 && s.done === false, "plain: first image captured while the prompt is still running", s);
  ok(jobs.get(pid) && !jobs.get(pid).done, "plain: the job is still running after the first image");
  ok(c.msgs.some((m) => m.type === "executed" && m.data.node === "12"), "plain: websocket frames still reach the browser unchanged");
  // browser goes away and comes back mid-run
  c.ws.close();
  await sleep(200);
  await until(() => jobs.get(pid)?.stage === "three");
  await sleep(300);
  s = (await streamed(pid)).j;
  ok(s.images.map((i) => i.node).join(",") === "12,5,5" && s.done === false, "plain: after reconnect the helper still lists all 3 images in first-produced order, job running", s);
  c = await openWs(cid);
  await until(() => jobs.get(pid)?.done);
  await sleep(200);
  s = (await streamed(pid)).j;
  ok(s.images.map((i) => i.filename).join(",") === [jobs.get(pid).files.a, jobs.get(pid).files.b, jobs.get(pid).files.c].join(","), "plain: final list keeps first-produced order (no duplicates)", s);
  const ht = await (await fetch(H + "/comfyui/history/" + pid, { headers: auth() })).text();
  ok(ht.indexOf('"12"') < ht.indexOf('"5": {"images"'), "plain: history text passes through the proxy with ComfyUI's node order");
  c.ws.close();

  // ---------- vault (password mode) ----------
  const det = await api("/api/comfyui/vault/detect", {});
  const en = await api("/api/comfyui/vault/config", { mode: "password", password: "stream-password-1", acknowledge: true, idleMinutes: 15, outputDir: path.join(cdir, "output"), tempDir: path.join(cdir, "temp"), inputDir: path.join(cdir, "input") });
  ok(en.j?.active === true, "vault: password protection on", en.j?.error || det.j);
  const sess = en.j.session;
  const cid2 = "lmw-stream-2";
  const c2 = await openWs(cid2);
  const q2 = await api("/comfyui/prompt", { prompt: { "12": { class_type: "SaveImage", inputs: {} } }, client_id: cid2 });
  const pid2 = q2.j.prompt_id;
  await until(() => jobs.get(pid2)?.stage === "one");
  const mid = await until(async () => { const x = (await streamed(pid2, sess)).j; return x?.images?.length ? x : null; });
  ok(mid && mid.images.length === 1 && mid.images[0].vault && mid.protected, "vault: mid-run image is offered as a vault id", mid);
  ok(mid && !jobs.get(pid2).done, "vault: job still running when the mid-run image is offered");
  if (mid?.images?.[0]?.vault) {
    const r = await fetch(H + "/api/comfyui/vault/img/" + mid.images[0].vault, { headers: auth(sess) });
    const buf = Buffer.from(await r.arrayBuffer());
    ok(r.status === 200 && buf[0] === 137, "vault: unlocked session can open the sealed mid-run image", r.status);
  }
  await api("/api/comfyui/vault/lock", { all: true }, sess);
  ok((await streamed(pid2)).status === 423, "vault: locking hides the mid-run list (423 without a session)");
  const un = await api("/api/comfyui/vault/unlock", { password: "stream-password-1" });
  const sess2 = un.j?.session;
  ok((await streamed(pid2, sess2)).status === 200, "vault: unlocking again shows it");
  await until(() => jobs.get(pid2)?.done, 12000);
  let v = null;
  for (let i = 0; i < 100; i++) { const x = await api("/api/comfyui/vault/prompt/" + pid2, null, sess2); if (x.j?.state === "done") { v = x.j; break; } await sleep(100); }
  ok(v && v.status === "done", "vault: prompt finishes and is vaulted", v);
  ok(v && v.images.map((i) => i.node).join(",") === "12,5,5", "vault: vaulted results are in first-produced order (node 12 before node 5)", v?.images);
  ok(v && v.images[0]?.filename === jobs.get(pid2).files.a, "vault: first vaulted result is node 12's image", v?.images);
  await sleep(800);
  ok(plain().filter((n) => n.endsWith("_2.png")).length === 0, "vault: no plaintext images left in ComfyUI's output folder", plain());
  c2.ws.close();
} catch (e) { ok(false, "crashed: " + (e.stack || e)); }
finally { helper.kill(); mock.close(); }
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
