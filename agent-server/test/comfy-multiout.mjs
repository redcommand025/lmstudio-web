// Advanced workflows with a preview before a detailer (1.7.30): the mock runs KSampler → PreviewImage (temp output,
// "executed") → FaceDetailer with progress → SaveImage → execution_success, and (MOCK_EARLY_HISTORY) exposes a partial
// history entry after the preview. The helper vault must not treat the preview as the end: the prompt stays pending
// until ComfyUI finishes, and the vaulted result is the final SaveImage, with nothing left as plaintext.
// Also: a shared Int seed node feeding both KSamplers is randomised once (comfy-core).
// node agent-server/test/comfy-multiout.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startMockComfy } from "./mock-comfy.mjs";
import * as K from "../../comfy-core.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = "multiout-token";
let fails = 0;
const ok = (c, m, x) => { console.log((c ? "PASS " : "FAIL ") + m + (c || x === undefined ? "" : "  — " + JSON.stringify(x))); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });

// colour of a PNG pixel (mock images are solid-ish checkerboards; sample at 12,1)
function pixel(buf) {
  let off = 8; const idat = [];
  while (off < buf.length) { const len = buf.readUInt32BE(off), type = buf.toString("latin1", off + 4, off + 8); if (type === "IDAT") idat.push(buf.subarray(off + 8, off + 8 + len)); off += 12 + len; }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const w = buf.readUInt32BE(16), stride = w * 3 + 1;
  const o = 1 * stride + 1 + 12 * 3;
  return [raw[o], raw[o + 1], raw[o + 2]];
}
const isGreen = (p) => p[1] > p[0] && p[1] > p[2];
const isRed = (p) => p[0] > p[1] && p[0] > p[2];

const wf = {
  "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "dreamshaper_8.safetensors" } },
  "5": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
  "6": { class_type: "CLIPTextEncode", inputs: { text: "a fox", clip: ["4", 1] } },
  "7": { class_type: "CLIPTextEncode", inputs: { text: "blurry", clip: ["4", 1] } },
  "10": { class_type: "PrimitiveInt", inputs: { value: 12345 }, _meta: { title: "Int" } },
  "3": { class_type: "KSampler", inputs: { seed: ["10", 0], steps: 3, cfg: 7, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] } },
  "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] } },
  "11": { class_type: "PreviewImage", inputs: { images: ["8", 0] } },
  "12": { class_type: "FaceDetailer", inputs: { image: ["8", 0], seed: ["10", 0] } },
  "20": { class_type: "KSampler", inputs: { seed: ["10", 0], steps: 2, cfg: 7, sampler_name: "euler", scheduler: "normal", denoise: 0.4, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] } },
  "9": { class_type: "SaveImage", inputs: { filename_prefix: "Final", images: ["12", 0] } },
};

// ---------- shared seed (pure) ----------
{
  const f = K.detectFields(wf).filter((x) => x.kind === "seed");
  ok(f.length === 1 && f[0].key === "10.value" && f[0].value === 12345, "shared Int seed: one Seed control bound to the Int node", f);
  ok(f[0]?.label === "Seed (shared by 2 samplers)", "shared Int seed: label says it is shared by 2 samplers", f[0]?.label);
  const fixed = K.applyFields(wf, { "10.value": 777 }, { randomizeSeeds: false });
  ok(fixed.workflow["10"].inputs.value === 777 && Array.isArray(fixed.workflow["3"].inputs.seed) && Array.isArray(fixed.workflow["20"].inputs.seed) && fixed.usedSeeds["10.value"] === 777, "fixed seed is written to the Int node; both samplers stay linked to it", fixed.usedSeeds);
  const r1 = K.applyFields(wf, {}, { randomizeSeeds: true }), r2 = K.applyFields(wf, {}, { randomizeSeeds: true });
  ok(r1.workflow["10"].inputs.value !== 12345 && r1.workflow["10"].inputs.value !== r2.workflow["10"].inputs.value && Array.isArray(r1.workflow["12"].inputs.seed), "random gives a new seed on the Int node each run (shared by both samplers and the detailer)", [r1.usedSeeds, r2.usedSeeds]);
  const rg = { ...wf, "10": { class_type: "Seed (rgthree)", inputs: { seed: 5 } } };
  ok(K.detectFields(rg).some((x) => x.kind === "seed" && x.key === "10.seed"), "Seed (rgthree) node linked to the samplers is found");
  const rr = { ...wf, "30": { class_type: "Reroute", inputs: { "": ["10", 0] } }, "3": { ...wf["3"], inputs: { ...wf["3"].inputs, seed: ["30", 0] } } };
  ok(K.detectFields(rr).filter((x) => x.kind === "seed").length === 1, "a seed through a Reroute is followed back to the Int node");
  const unk = { ...wf, "10": { class_type: "SomeMathNode", inputs: { a: 1 } } };
  ok(!K.detectFields(unk).some((x) => x.kind === "seed") && JSON.stringify(K.applyFields(unk, {}, { randomizeSeeds: true }).workflow["10"]) === JSON.stringify(unk["10"]), "an unknown linked source gets no control and is left unchanged");
  ok(K.seedModeFromFields([{ kind: "seed", after: "fixed" }]) === "fixed" && K.seedModeFromFields([{ kind: "seed", after: "randomize" }]) === "random" && K.seedModeFromFields([]) === null, "control_after_generate sets the default seed mode");
  const simple = K.defaultWorkflow({ ...K.DEFAULT_PARAMS, ckpt: "dreamshaper_8.safetensors", seed: 9 }).workflow;
  ok(K.detectFields(simple).some((x) => x.kind === "seed" && !x.shared), "simple mode workflow still has its own literal seed field");
  // history completion
  const partial = { outputs: { "11": { images: [{ filename: "p.png", type: "temp" }] } }, status: { status_str: "", completed: false, messages: [["execution_start", {}]] } };
  ok(K.parseHistoryEntry(partial).status === "pending" && !K.historyFinished(partial), "a history entry with outputs but completed: false is still pending");
  const fin = { outputs: { "11": { images: [{ filename: "p.png", type: "temp" }] }, "9": { images: [{ filename: "f.png", type: "output" }] } }, status: { status_str: "success", completed: true, messages: [["execution_success", {}]] } };
  ok(K.parseHistoryEntry(fin).status === "done" && K.parseHistoryEntry(fin).images.map((i) => i.filename).join() === "f.png", "finished entry: result is the SaveImage output, not the preview");
  const temps = { outputs: { "11": { images: [{ filename: "p.png", type: "temp" }] }, "21": { images: [{ filename: "last.png", type: "temp" }] } }, status: { status_str: "success", completed: true, messages: [] } };
  ok(K.parseHistoryEntry(temps).images.map((i) => i.filename).join() === "last.png", "only temp outputs: the last output node's image is the result");
}

// ---------- helper vault + mock ----------
process.env.MOCK_EARLY_HISTORY = "1";
const cdir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-multiout-comfy-"));
const mock = await startMockComfy(0, { dir: cdir, detailMs: 5000 });
const port = await freePort();
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-multiout-"));
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ token: TOKEN, workspaceRoots: [home], browser: { enabled: false } }));
const helper = spawn(process.execPath, [path.join(here, "..", "server.js"), "--port", String(port), "--config", path.join(home, "config.json"), "--comfyui-url", `http://127.0.0.1:${mock.port}`, "--origin", "http://localhost:9999", "--no-sillytavern"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LMW_VAULT_SCRYPT_N: "1024", LMW_VAULT_NO_DPAPI: "1" } });
let out = ""; helper.stdout.on("data", (d) => (out += d)); helper.stderr.on("data", (d) => (out += d));
const H = `http://127.0.0.1:${port}`;
const auth = { Authorization: "Bearer " + TOKEN };
const api = async (p, body) => { const r = await fetch(H + p, { method: body ? "POST" : "GET", headers: { ...auth, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch {} return { status: r.status, j }; };
const state = async () => (await (await fetch(`http://127.0.0.1:${mock.port}/__state`)).json());
const plain = (sub) => { try { return fs.readdirSync(path.join(cdir, sub)).filter((n) => n.endsWith(".png")); } catch { return []; } };
try {
  for (let i = 0; i < 80 && !/rig helper v/.test(out); i++) await sleep(100);
  const det = await api("/api/comfyui/vault/detect", {});
  const en = await api("/api/comfyui/vault/config", { mode: "encrypted", outputDir: det.j.outputDir, tempDir: det.j.tempDir, inputDir: det.j.inputDir });
  ok(en.j?.active === true, "vault protection on", en.j?.error);

  for (const vaultOn of [true, false]) {
    if (!vaultOn) { await api("/api/comfyui/vault/config", { mode: "off" }); }
    const q = await (await fetch(H + "/comfyui/prompt", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ prompt: wf, client_id: "lmw-multiout" }) })).json();
    const pid = q.prompt_id;
    // wait until the preview is out and the detailer is running
    for (let i = 0; i < 100; i++) { const s = await state(); if (s.stage?.id === pid && s.stage.stage === "preview") break; await sleep(50); }
    await sleep(1500);
    const s1 = await state();
    ok(s1.stage?.stage === "preview" && s1.running, `${vaultOn ? "vault" : "plain"}: mock is still running the detailer after the preview`, s1.stage);
    const hist = await (await fetch(`${H}/comfyui/history/${pid}`, { headers: auth })).json();
    ok(hist[pid] && hist[pid].status.completed === false, `${vaultOn ? "vault" : "plain"}: partial history entry exists while the detailer runs`);
    if (vaultOn) {
      const v = await api(`/api/comfyui/vault/prompt/${pid}`);
      ok(v.j?.state === "pending", "vault: prompt is still pending after the preview (not done)", v.j);
      const v2 = await api(`/api/comfyui/vault/prompt/${pid}?wait=1500`);
      ok(v2.j?.state === "pending", "vault: ?wait does not report done while the detailer runs", v2.j);
    } else {
      ok(K.parseHistoryEntry(hist[pid]).status === "pending", "plain: the page reads the partial history entry as still pending");
    }
    let res = null;
    for (let i = 0; i < 200; i++) {
      if (vaultOn) { const v = await api(`/api/comfyui/vault/prompt/${pid}`); if (v.j?.state === "done") { res = v.j; break; } }
      else { const h = await (await fetch(`${H}/comfyui/history/${pid}`, { headers: auth })).json(); if (h[pid] && K.historyFinished(h[pid])) { res = K.parseHistoryEntry(h[pid]); break; } }
      await sleep(100);
    }
    ok(res && res.status === "done", `${vaultOn ? "vault" : "plain"}: prompt finishes after the detailer and final save`, res);
    ok((await state()).stage?.stage === "done", `${vaultOn ? "vault" : "plain"}: ComfyUI finished the whole workflow`);
    if (vaultOn && res) {
      const outs = res.images.filter((x) => x.out);
      ok(outs.length === 1, "vault: exactly one result image (the final one)", res.images);
      const img = Buffer.from(await (await fetch(`${H}/api/comfyui/vault/img/${(outs[0] || res.images[0]).vault}`, { headers: auth })).arrayBuffer());
      const px = pixel(img);
      ok(isGreen(px) && !isRed(px), "vault: the saved result is the final SaveImage (green), not the preview (red)", px);
      await sleep(500);
      ok(plain("output").length === 0 && plain("temp").length === 0, "vault: no plaintext images left in ComfyUI's output/temp folders", [plain("output"), plain("temp")]);
    } else if (res) {
      ok(res.images.length === 1 && res.images[0].filename.startsWith("Final"), "plain: the result is the final SaveImage", res.images);
    }
  }

  // Simple mode still works with the vault on again
  await api("/api/comfyui/vault/config", { mode: "encrypted" });
  const sw = { ...wf }; delete sw["11"]; delete sw["12"]; delete sw["20"]; delete sw["10"];
  sw["3"] = { ...wf["3"], inputs: { ...wf["3"].inputs, seed: 4 } };
  sw["9"] = { class_type: "SaveImage", inputs: { filename_prefix: "Simple", images: ["8", 0] } };
  const q2 = await (await fetch(H + "/comfyui/prompt", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ prompt: sw, client_id: "lmw-multiout" }) })).json();
  let r2 = null;
  for (let i = 0; i < 150; i++) { const v = await api(`/api/comfyui/vault/prompt/${q2.prompt_id}`); if (v.j?.state === "done") { r2 = v.j; break; } await sleep(100); }
  ok(r2 && r2.status === "done" && r2.images.length === 1 && r2.images[0].out, "simple mode: finishes and vaults its image as before", r2);
} catch (e) { ok(false, "crashed: " + (e.stack || e)); }
finally { helper.kill(); mock.server.close(); }
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
