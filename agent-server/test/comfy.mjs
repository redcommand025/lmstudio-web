// Helper ComfyUI bridge test: auth, detect, HTTP proxy (JSON, images, multipart upload), websocket proxy with progress
// and previews, interrupt, Origin stripping, URL config and the "ComfyUI is down" errors.
// node agent-server/test/comfy.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startMockComfy } from "./mock-comfy.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = "comfy-test-token";
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });

const mock = await startMockComfy(0);
const port = await freePort();
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-comfy-"));
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ token: TOKEN, workspaceRoots: [home], browser: { enabled: false } }));
const helper = spawn(process.execPath, [path.join(here, "..", "server.js"), "--port", String(port), "--config", path.join(home, "config.json"), "--comfyui-url", `http://127.0.0.1:${mock.port}`, "--origin", "http://localhost:9999"], { stdio: ["ignore", "pipe", "pipe"] });
let out = ""; helper.stdout.on("data", (d) => (out += d)); helper.stderr.on("data", (d) => (out += d));
const H = `http://127.0.0.1:${port}`;
const auth = { Authorization: "Bearer " + TOKEN };
try {
  for (let i = 0; i < 50 && !/rig helper v/.test(out); i++) await sleep(100);
  const health = await (await fetch(H + "/health")).json();
  ok(/^(?:[2-9]\.\d+\.\d+|1\.([5-9]|\d{2,})\.\d+)$/.test(health.version) && health.comfyui === true && health.comfyVault === true && health.comfyGpu === true, "health reports 1.5+ with comfyui + comfyVault + comfyGpu");
  ok(/ComfyUI\s+: proxied at \/comfyui/.test(out), "startup banner shows the ComfyUI proxy");
  ok((await fetch(H + "/api/comfyui")).status === 401, "detect needs the token");
  ok((await fetch(H + "/comfyui/object_info")).status === 401, "proxy needs the token");
  const det = await (await fetch(H + "/api/comfyui", { headers: auth })).json();
  ok(det.ok && det.version === "0.3.99-mock" && /4090/.test(det.devices?.[0]?.name || ""), "detect returns version + GPU");
  const info = await (await fetch(H + "/api/info", { headers: auth })).json();
  ok(info.features.includes("comfyui") && info.comfyuiUrl === `http://127.0.0.1:${mock.port}`, "info lists comfyui feature + URL");
  // Origin from the site must not reach ComfyUI (it would 403 the request).
  const oi = await fetch(H + "/comfyui/object_info", { headers: { ...auth, Origin: "http://localhost:9999" } });
  const oij = await oi.json();
  ok(oi.status === 200 && oij.CheckpointLoaderSimple && oi.headers.get("access-control-allow-origin") === "http://localhost:9999", "object_info through the proxy, with the site's CORS headers");
  ok(mock.state().originRejects === 0, "ComfyUI never saw the browser Origin");
  // Websocket: no token → 401; token → events
  const wsUrl = `ws://127.0.0.1:${port}/comfyui/ws?clientId=c1`;
  const noTok = await new Promise((r) => { const w = new WebSocket(wsUrl); w.onopen = () => { r("open"); w.close(); }; w.onerror = () => r("error"); });
  ok(noTok === "error", "websocket without token is refused");
  const events = [], bins = [];
  const ws = new WebSocket(wsUrl + "&token=" + TOKEN);
  ws.binaryType = "arraybuffer";
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error("ws failed")); });
  ws.onmessage = (e) => { if (typeof e.data === "string") events.push(JSON.parse(e.data)); else bins.push(new Uint8Array(e.data)); };
  const wf = {
    "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "dreamshaper_8.safetensors" } },
    "5": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 2 } },
    "6": { class_type: "CLIPTextEncode", inputs: { text: "a cat", clip: ["4", 1] } },
    "7": { class_type: "CLIPTextEncode", inputs: { text: "blurry", clip: ["4", 1] } },
    "3": { class_type: "KSampler", inputs: { seed: 42, steps: 5, cfg: 7, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] } },
    "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] } },
    "9": { class_type: "SaveImage", inputs: { filename_prefix: "LMW", images: ["8", 0] } },
  };
  const q = await (await fetch(H + "/comfyui/prompt", { method: "POST", headers: { ...auth, "Content-Type": "application/json", Origin: "http://localhost:9999" }, body: JSON.stringify({ prompt: wf, client_id: "c1" }) })).json();
  ok(!!q.prompt_id, "POST /prompt through the proxy returns a prompt_id");
  for (let i = 0; i < 60 && !events.some((e) => e.type === "execution_success"); i++) await sleep(100);
  ok(events.some((e) => e.type === "progress" && e.data.value === 5 && e.data.max === 5), "progress events arrive over the proxied websocket");
  ok(events.some((e) => e.type === "executed" && e.data.output.images.length === 2), "executed event lists 2 images");
  ok(bins.length >= 5 && bins[0][3] === 1 && bins[0][7] === 2 && bins[0][8] === 137, "binary latent previews pass through untouched (type 1, PNG)");
  const hist = await (await fetch(H + "/comfyui/history/" + q.prompt_id, { headers: auth })).json();
  const img = hist[q.prompt_id].outputs["9"].images[0];
  const v = await fetch(H + `/comfyui/view?filename=${encodeURIComponent(img.filename)}&subfolder=&type=output`, { headers: auth });
  const vb = new Uint8Array(await v.arrayBuffer());
  ok(v.status === 200 && v.headers.get("content-type") === "image/png" && vb[0] === 137 && vb[1] === 80, "/view returns the PNG bytes");
  // Upload (multipart streamed through)
  const fd = new FormData();
  fd.append("image", new Blob([vb], { type: "image/png" }), "init.png");
  fd.append("overwrite", "true");
  const up = await (await fetch(H + "/comfyui/upload/image", { method: "POST", headers: auth, body: fd })).json();
  ok(up.name === "init.png" && mock.state().uploads[0]?.bytes === vb.length, "multipart upload reaches ComfyUI intact");
  // Interrupt a slow run
  events.length = 0;
  const slow = JSON.parse(JSON.stringify(wf)); slow["6"].inputs.text = "slow castle"; slow["3"].inputs.steps = 30;
  const q2 = await (await fetch(H + "/comfyui/prompt", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ prompt: slow, client_id: "c1" }) })).json();
  for (let i = 0; i < 40 && !events.some((e) => e.type === "progress"); i++) await sleep(100);
  const qq = await (await fetch(H + "/comfyui/queue", { headers: auth })).json();
  ok(qq.queue_running.length === 1 && qq.queue_running[0][1] === q2.prompt_id, "queue view shows the running prompt");
  await fetch(H + "/comfyui/interrupt", { method: "POST", headers: auth });
  for (let i = 0; i < 30 && !events.some((e) => e.type === "execution_interrupted"); i++) await sleep(100);
  ok(events.some((e) => e.type === "execution_interrupted" && e.data.prompt_id === q2.prompt_id), "interrupt stops the run");
  // Validation errors pass through with ComfyUI's body
  const bad = JSON.parse(JSON.stringify(wf)); bad["4"].inputs.ckpt_name = "nope.safetensors";
  const br = await fetch(H + "/comfyui/prompt", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ prompt: bad, client_id: "c1" }) });
  const bj = await br.json();
  ok(br.status === 400 && bj.node_errors?.["4"], "ComfyUI validation errors come back as-is");
  ws.close();
  // Config: point at a dead port, then back
  const dead = await freePort();
  const c1 = await (await fetch(H + "/api/comfyui/config", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ url: `127.0.0.1:${dead}` }) })).json();
  ok(c1.ok === false && /Couldn't reach ComfyUI/.test(c1.error) && /--listen 127\.0\.0\.1 --port 8188/.test(c1.hint), "unreachable ComfyUI explains how to start it");
  const pr = await fetch(H + "/comfyui/object_info", { headers: auth });
  const prj = await pr.json();
  ok(pr.status === 502 && prj.comfyDown === true, "proxy answers 502 + comfyDown when ComfyUI is off");
  const saved = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
  ok(saved.comfyuiUrl === `http://127.0.0.1:${dead}`, "ComfyUI URL saved to the helper config");
  const c2 = await (await fetch(H + "/api/comfyui/config", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ url: `http://127.0.0.1:${mock.port}/` }) })).json();
  ok(c2.ok === true, "switching back finds ComfyUI again");
  const badUrl = await fetch(H + "/api/comfyui/config", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ url: "ftp://x" }) });
  ok(badUrl.status === 400, "non-http URL rejected");
} catch (e) { console.error(e); fails++; }
finally { helper.kill(); mock.server.close(); fs.rmSync(home, { recursive: true, force: true }); }
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
