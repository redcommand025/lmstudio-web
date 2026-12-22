// Auto-route checkpoint-tab downloads into vae / text_encoders / clip_vision / diffusion_models / checkpoints.
// node agent-server/test/model-routing.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { makeLoras, inferModelSubdir, resolveModelDir, modelsRootFor, repoPathOfUrl } from "../loras.js";

let passes = 0, fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (c) passes++; else fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(40); } return false; };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
function makeSafetensors(meta = {}, tensorKeys = ["x.weight"]) {
  const hdrObj = { __metadata__: meta };
  let off = 0;
  for (const k of tensorKeys) { hdrObj[k] = { dtype: "F16", shape: [2], data_offsets: [off, off + 4] }; off += 4; }
  const hbuf = Buffer.from(JSON.stringify(hdrObj), "utf8");
  const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(hbuf.length), 0);
  return Buffer.concat([len, hbuf, Buffer.alloc(off, 1)]);
}

// ---------- inferModelSubdir ----------
const cases = [
  ["Wan2.2_VAE.safetensors", "", "vae"],
  ["wan_2.1_vae.safetensors", "split_files/vae/wan_2.1_vae.safetensors", "vae"],
  ["diffusion_pytorch_model.safetensors", "vae/diffusion_pytorch_model.safetensors", "vae"],
  ["wan_2.1_vae.safetensors", "", "vae"],
  ["sdxl_vae.safetensors", "", "vae"],
  ["ae.safetensors", "", "vae"],
  ["umt5_xxl_fp8_e4m3fn_scaled.safetensors", "", "text_encoders"],
  ["t5xxl_fp8_e4m3fn.safetensors", "split_files/text_encoders/t5xxl_fp8_e4m3fn.safetensors", "text_encoders"],
  ["model.safetensors", "text_encoder/model.safetensors", "text_encoders"],
  ["clip_l.safetensors", "", "text_encoders"],
  ["clip_vision_h.safetensors", "", "clip_vision"],
  ["model.safetensors", "clip_vision/model.safetensors", "clip_vision"],
  ["wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors", "", "diffusion_models"],
  ["wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors", "", "diffusion_models"],
  ["wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors", "split_files/diffusion_models/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors", "diffusion_models"],
  ["hunyuan_video_t2v_720p_bf16.safetensors", "split_files/diffusion_models/hunyuan_video_t2v_720p_bf16.safetensors", "diffusion_models"],
  ["flux1-dev.safetensors", "", "diffusion_models"],
  ["flux1-dev-aio.safetensors", "", "checkpoints"],
  ["ponyDiffusionV6XL_v6.safetensors", "", "checkpoints"],
  ["ace_step_v1_3.5b.safetensors", "", "checkpoints"],
  ["sd_xl_base_1.0.safetensors", "", "checkpoints"],
  ["illustriousXL_v01.safetensors", "", "checkpoints"],
];
for (const [f, p, want] of cases) {
  const got = inferModelSubdir(f, p, "checkpoint");
  ok(got === want, `inferModelSubdir(${f}${p ? ", " + p : ""}) = ${got} (want ${want})`);
}
ok(inferModelSubdir("my_vae_lora.safetensors", "", "lora") === "loras", "kind=lora always -> loras");
ok(repoPathOfUrl("https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/split_files/vae/wan_2.1_vae.safetensors") === "split_files/vae/wan_2.1_vae.safetensors", "repoPathOfUrl reads HF /resolve/ paths");
ok(repoPathOfUrl("https://www.modelscope.cn/api/v1/models/a/b/repo?Revision=master&FilePath=split_files%2Fvae%2Fx.safetensors") === "split_files/vae/x.safetensors", "repoPathOfUrl reads ModelScope FilePath");

// ---------- resolveModelDir ----------
{
  const root = tmp("lmw-route-dirs-");
  const models = path.join(root, "models");
  const cdir = path.join(models, "checkpoints");
  fs.mkdirSync(cdir, { recursive: true });
  ok(modelsRootFor("", cdir) === models, "models root = parent of .../checkpoints");
  ok(resolveModelDir("", "vae", cdir) === path.join(models, "vae") && fs.existsSync(path.join(models, "vae")), "vae -> models/vae (created)");
  ok(resolveModelDir("", "checkpoints", cdir) === cdir, "checkpoints -> models/checkpoints");
  ok(resolveModelDir("", "text_encoders", cdir) === path.join(models, "text_encoders"), "text_encoders created when neither exists");
  fs.rmSync(path.join(models, "text_encoders"), { recursive: true });
  fs.mkdirSync(path.join(models, "clip"));
  ok(resolveModelDir("", "text_encoders", cdir) === path.join(models, "clip"), "text_encoders falls back to existing models/clip");
  fs.mkdirSync(path.join(models, "text_encoders"));
  ok(resolveModelDir("", "text_encoders", cdir) === path.join(models, "text_encoders"), "text_encoders preferred when it exists");
  fs.mkdirSync(path.join(models, "unet"));
  ok(resolveModelDir("", "diffusion_models", cdir) === path.join(models, "unet"), "diffusion_models falls back to existing models/unet");
  fs.mkdirSync(path.join(models, "diffusion_models"));
  ok(resolveModelDir("", "diffusion_models", cdir) === path.join(models, "diffusion_models"), "diffusion_models preferred when it exists");
  ok(resolveModelDir("", "clip_vision", cdir) === path.join(models, "clip_vision"), "clip_vision -> models/clip_vision");
  ok(resolveModelDir(root, "vae", "") === path.join(models, "vae"), "ComfyUI root works without a checkpoints dir");
  const esc = resolveModelDir("", "../../etc", cdir);
  ok(path.dirname(esc) === models, "unknown/traversal subdir stays inside models/ (" + esc + ")");
}

// ---------- end-to-end mock downloads ----------
const vaeBuf = makeSafetensors({}, ["decoder.conv_in.weight"]);
const ponyBuf = makeSafetensors({ "modelspec.architecture": "stable-diffusion-xl-v1-base" }, ["conditioner.embedders.1.x"]);
const wanBuf = makeSafetensors({}, ["blocks.0.x"]);
const umt5Buf = makeSafetensors({}, ["encoder.block.0.x"]);
const genericBuf = makeSafetensors({}, ["g.x"]);
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const json = (o, st = 200) => { res.writeHead(st, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
  const send = (b) => { res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": b.length }); res.end(b); };
  const sib = (rfilename, b) => ({ rfilename, size: b.length, lfs: { size: b.length } });
  if (u.pathname === "/api/models/Comfy-Org/Wan_2.2_ComfyUI_Repackaged") return json({ id: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged", tags: [], siblings: [
    sib("split_files/vae/wan_2.1_vae.safetensors", vaeBuf),
    sib("split_files/diffusion_models/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors", wanBuf),
    sib("split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors", umt5Buf),
    sib("Wan2.2_VAE.safetensors", vaeBuf),
    sib("blobs/generic_weights.safetensors", genericBuf),
  ] });
  if (u.pathname === "/api/models/org/pony") return json({ id: "org/pony", tags: [], siblings: [sib("ponyDiffusionV6XL_v6.safetensors", ponyBuf)] });
  const files = {
    "/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/split_files/vae/wan_2.1_vae.safetensors": vaeBuf,
    "/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/split_files/diffusion_models/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors": wanBuf,
    "/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors": umt5Buf,
    "/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/Wan2.2_VAE.safetensors": vaeBuf,
    "/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/blobs/generic_weights.safetensors": genericBuf,
    "/org/pony/resolve/main/ponyDiffusionV6XL_v6.safetensors": ponyBuf,
    "/dl/Wan2.2_VAE.safetensors": vaeBuf,
  };
  if (files[u.pathname]) return send(files[u.pathname]);
  res.writeHead(404); res.end("not found");
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const port = srv.address().port;
const base = `http://127.0.0.1:${port}`;
try {
  const home = tmp("lmw-route-");
  const models = path.join(home, "models");
  const ldir = path.join(models, "loras"), cdir = path.join(models, "checkpoints");
  fs.mkdirSync(ldir, { recursive: true }); fs.mkdirSync(cdir, { recursive: true });
  const L = makeLoras({ cfg: { loras: { dir: ldir } }, save: () => {}, dir: home, env: { LMW_CIVITAI_BASE: base, LMW_HF_BASE: base, LMW_LORA_TEST_HOSTS: `127.0.0.1:${port}` }, log: { info() {}, warn() {} } });
  await L.listCkpts();
  const repo = await L.hfRepo("Comfy-Org/Wan_2.2_ComfyUI_Repackaged", { kind: "checkpoint" });
  const sub = (n) => repo.files.find((f) => f.name === n)?.targetSubdir;
  ok(sub("wan_2.1_vae.safetensors") === "vae", "HF repo listing: split_files/vae/... tagged targetSubdir=vae");
  ok(sub("wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors") === "diffusion_models", "HF repo listing: high noise tagged diffusion_models");
  ok(sub("umt5_xxl_fp8_e4m3fn_scaled.safetensors") === "text_encoders", "HF repo listing: umt5 tagged text_encoders");

  const run = async (body) => {
    const g = await L.get(body);
    const done = await until(() => ["done", "error"].includes(L._jobs.get(g.job?.id)?.state), 8000);
    return { g, j: L._jobs.get(g.job?.id), done };
  };
  // The reported bug: Wan2.2_VAE.safetensors from the Checkpoints tab
  let r = await run({ src: "hf", kind: "checkpoint", id: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged", hfFile: "Wan2.2_VAE.safetensors" });
  ok(r.done && r.j.state === "done", "Wan2.2_VAE download finished (" + (r.j?.error || r.j?.state) + ")");
  ok(fs.existsSync(path.join(models, "vae", "Wan2.2_VAE.safetensors")), "Wan2.2_VAE.safetensors landed in models/vae/");
  ok(!fs.existsSync(path.join(cdir, "Wan2.2_VAE.safetensors")), "Wan2.2_VAE.safetensors NOT in models/checkpoints/");
  ok(r.g.job.targetSubdir === "vae", "job records targetSubdir=vae");
  const listed = await L.listCkpts();
  ok(!listed.items.some((x) => /Wan2\.2_VAE/i.test(x.file)), "routed VAE is not listed as an installed checkpoint");

  r = await run({ src: "hf", kind: "checkpoint", id: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged", hfFile: "split_files/diffusion_models/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors" });
  ok(r.j?.state === "done" && fs.existsSync(path.join(models, "diffusion_models", "wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors")), "Wan 2.2 high-noise model landed in models/diffusion_models/");
  r = await run({ src: "hf", kind: "checkpoint", id: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged", hfFile: "split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors" });
  ok(r.j?.state === "done" && fs.existsSync(path.join(models, "text_encoders", "umt5_xxl_fp8_e4m3fn_scaled.safetensors")), "umt5 text encoder landed in models/text_encoders/");
  r = await run({ src: "hf", kind: "checkpoint", id: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged", hfFile: "split_files/vae/wan_2.1_vae.safetensors" });
  ok(r.j?.state === "done" && fs.existsSync(path.join(models, "vae", "wan_2.1_vae.safetensors")), "split_files/vae/wan_2.1_vae.safetensors landed in models/vae/");

  // Older POST /api/loras/download with only the URL: path comes from the URL
  const d1 = await L.download({ src: "hf", kind: "checkpoint", url: `${base}/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/blobs/generic_weights.safetensors`, fileName: "generic_weights.safetensors", repoPath: "split_files/vae/generic_weights.safetensors" });
  await until(() => ["done", "error"].includes(L._jobs.get(d1.job.id)?.state), 8000);
  ok(fs.existsSync(path.join(models, "vae", "generic_weights.safetensors")), "POST download with repoPath routes generic name by its repo folder");

  r = await run({ src: "hf", kind: "checkpoint", id: "org/pony" });
  ok(r.j?.state === "done" && fs.existsSync(path.join(cdir, "ponyDiffusionV6XL_v6.safetensors")), "Pony checkpoint still lands in models/checkpoints/");
  ok(r.g.job.targetSubdir === "checkpoints", "checkpoint job records targetSubdir=checkpoints");
  const after = await L.listCkpts();
  ok(after.items.some((x) => x.file === "ponyDiffusionV6XL_v6.safetensors"), "Pony checkpoint is listed in the checkpoint library");

  // duplicate in routed folder
  let dup = false;
  try { await L.download({ src: "hf", kind: "checkpoint", url: `${base}/dl/Wan2.2_VAE.safetensors`, fileName: "Wan2.2_VAE.safetensors" }); } catch (e) { dup = /already in the vae folder/.test(e.message); }
  ok(dup, "re-downloading an installed VAE says it is already in the vae folder");
} finally {
  srv.close();
}
console.log(`\n${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
