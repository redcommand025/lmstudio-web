// 2.0.5: Simple Image mode with split files (ComfyUI/models/diffusion_models + text encoders + VAE).
import test from "node:test";
import assert from "node:assert/strict";
import * as K from "../comfy-core.js";

const L = (a) => [a];
const TYPES = ["stable_diffusion", "stable_cascade", "sd3", "stable_audio", "mochi", "ltxv", "pixart", "cosmos", "lumina2", "wan", "hidream", "chroma", "ace", "omnigen2", "qwen_image", "hunyuan_image", "flux2"];
const UN = ["wan2.2_t2v_high_noise_14B_fp8.safetensors", "audio\\acestep_v1.5_turbo.safetensors", "flux1-dev.safetensors", "qwen_image_fp8.safetensors", "sd3.5_large.safetensors", "z_image_turbo.safetensors"];
const CL = ["clip_l.safetensors", "t5xxl_fp16.safetensors", "qwen_2.5_vl_7b_fp8.safetensors", "qwen_3_4b.safetensors", "umt5_xxl_fp8.safetensors", "qwen_0.6b_ace15.safetensors"];
const VA = ["wan_2.1_vae.safetensors", "ace_1.5_vae.safetensors", "ae.safetensors", "qwen_image_vae.safetensors"];
function info({ ck = [], un = UN, cl = CL, va = VA, dual = true, lora = true } = {}) {
  return {
    CheckpointLoaderSimple: { input: { required: { ckpt_name: L(ck) } } },
    UNETLoader: { input: { required: { unet_name: L(un), weight_dtype: L(["default", "fp8_e4m3fn"]) } } },
    CLIPLoader: { input: { required: { clip_name: L(cl), type: L(TYPES) } } },
    ...(dual ? { DualCLIPLoader: { input: { required: { clip_name1: L(cl), clip_name2: L(cl), type: L(["sdxl", "sd3", "flux", "hunyuan_video", "hidream"]) } } } } : {}),
    VAELoader: { input: { required: { vae_name: L(va) } } },
    KSampler: { input: { required: { sampler_name: L(["euler"]), scheduler: L(["simple", "normal"]) } } },
    ...(lora ? { LoraLoader: { input: { required: { lora_name: L(["style.safetensors"]) } } } } : {}),
    LoadImage: {}, VAEEncode: {}, EmptySD3LatentImage: {},
  };
}
const byType = (wf, t) => Object.values(wf).filter((n) => n.class_type === t);
const one = (wf, t) => byType(wf, t)[0];
const splitParams = (o, extra = {}) => K.sanitizeParams({ ...extra }, o, K.DEFAULT_PARAMS).params;

test("2.0.5: 0 checkpoints + diffusion_models → Split files is chosen automatically", () => {
  const o = K.parseObjectInfo(info());
  assert.deepEqual(o.checkpoints, []);
  assert.equal(o.unets.length, UN.length);
  assert.ok(o.clips.includes("t5xxl_fp16.safetensors"));
  assert.ok(K.imageSplitAvailable(o));
  assert.equal(K.imageLoaderFor({ loader: "auto" }, o), "split");
  assert.equal(K.imageLoaderFor({ loader: "ckpt" }, o), "split", "saved checkpoint choice falls back to split when there are no checkpoints");
  const p = splitParams(o);
  assert.equal(p.unet, "flux1-dev.safetensors", "auto-pick prefers an image model over Wan / ACE-Step");
  assert.equal(p.clip, "clip_l.safetensors");
  assert.equal(p.clip2, "t5xxl_fp16.safetensors");
  assert.equal(p.vae, "ae.safetensors");
});

test("2.0.5: both checkpoints and diffusion_models → Checkpoint by default, Split when chosen", () => {
  const o = K.parseObjectInfo(info({ ck: ["sd_xl_base_1.0.safetensors"] }));
  assert.equal(K.imageLoaderFor({ loader: "auto" }, o), "ckpt");
  assert.equal(K.imageLoaderFor({}, o), "ckpt");
  assert.equal(K.imageLoaderFor({ loader: "split" }, o), "split");
  const { workflow } = K.defaultWorkflow({ ckpt: "sd_xl_base_1.0.safetensors", positive: "cat" }, o);
  assert.equal(one(workflow, "CheckpointLoaderSimple").inputs.ckpt_name, "sd_xl_base_1.0.safetensors");
  assert.equal(byType(workflow, "UNETLoader").length, 0);
  const p = K.sanitizeParams({ loader: "split", ckpt: "sd_xl_base_1.0.safetensors" }, o, K.DEFAULT_PARAMS).params;
  assert.equal(p.loader, "split");
  const wf2 = K.defaultWorkflow({ ...p, positive: "cat" }, o).workflow;
  assert.equal(byType(wf2, "UNETLoader").length, 1);
  assert.equal(byType(wf2, "CheckpointLoaderSimple").length, 0);
});

test("2.0.5: split txt2img builds UNETLoader + DualCLIPLoader (Flux) + VAELoader, 16-channel latent", () => {
  const o = K.parseObjectInfo(info());
  const p = splitParams(o);
  const { workflow: wf } = K.defaultWorkflow({ ...p, loader: "split", positive: "a fox", seed: 5, seedMode: "fixed" }, o);
  assert.deepEqual(one(wf, "UNETLoader").inputs, { unet_name: "flux1-dev.safetensors", weight_dtype: "default" });
  assert.deepEqual(one(wf, "DualCLIPLoader").inputs, { clip_name1: "clip_l.safetensors", clip_name2: "t5xxl_fp16.safetensors", type: "flux" });
  assert.equal(one(wf, "VAELoader").inputs.vae_name, "ae.safetensors");
  assert.equal(one(wf, "EmptySD3LatentImage").class_type, "EmptySD3LatentImage");
  const clipId = Object.keys(wf).find((k) => wf[k].class_type === "DualCLIPLoader");
  const vaeId = Object.keys(wf).find((k) => wf[k].class_type === "VAELoader");
  for (const n of byType(wf, "CLIPTextEncode")) assert.equal(n.inputs.clip[0], clipId);
  assert.equal(one(wf, "VAEDecode").inputs.vae[0], vaeId);
  assert.equal(one(wf, "KSampler").inputs.seed, 5);
  assert.equal(one(wf, "SaveImage").class_type, "SaveImage");
  assert.equal(byType(wf, "CheckpointLoaderSimple").length, 0);
});

test("2.0.5: single-encoder models use CLIPLoader with the inferred type; img2img encodes with the VAELoader output", () => {
  const o = K.parseObjectInfo(info());
  for (const [unet, type, clip, vae] of [
    ["qwen_image_fp8.safetensors", "qwen_image", "qwen_2.5_vl_7b_fp8.safetensors", "qwen_image_vae.safetensors"],
    ["z_image_turbo.safetensors", "lumina2", "qwen_3_4b.safetensors", "ae.safetensors"],
  ]) {
    const p = { loader: "split", unet };
    K.fillImageSplit(p, o, { repair: true });
    assert.equal(p.clip, clip, unet);
    assert.equal(p.clip2, "", unet + " is single-encoder");
    assert.equal(p.vae, vae, unet);
    const { workflow: wf } = K.defaultWorkflow({ ...p, positive: "x", init: { name: "start.png", subfolder: "" } }, o);
    assert.equal(one(wf, "CLIPLoader").inputs.type, type);
    assert.equal(one(wf, "CLIPLoader").inputs.clip_name, clip);
    assert.equal(byType(wf, "DualCLIPLoader").length, 0);
    const vaeId = Object.keys(wf).find((k) => wf[k].class_type === "VAELoader");
    assert.equal(one(wf, "VAEEncode").inputs.vae[0], vaeId);
    assert.equal(one(wf, "VAEDecode").inputs.vae[0], vaeId);
    assert.equal(one(wf, "LoadImage").inputs.image, "start.png");
  }
});

test("2.0.5: SD3 pairing and clip type; explicit clipType override wins", () => {
  const o = K.parseObjectInfo(info());
  const p = { loader: "split", unet: "sd3.5_large.safetensors" };
  K.fillImageSplit(p, o, { repair: true });
  assert.equal(K.imageClipTypeFor(p, o), "sd3");
  assert.equal(K.inferImageClipType("chroma_v1.safetensors"), "chroma");
  assert.equal(K.inferImageClipType("sdxl_base_unet.safetensors"), "sdxl");
  assert.equal(K.inferImageClipType("my_custom_model.safetensors"), "stable_diffusion");
  assert.equal(K.inferImageClipType("flux1.safetensors", "", "", ["stable_diffusion"]), "stable_diffusion", "falls back to a valid option");
  const wf = K.defaultWorkflow({ ...p, clipType: "flux" }, o).workflow;
  assert.equal((one(wf, "DualCLIPLoader") || one(wf, "CLIPLoader")).inputs.type, "flux");
});

test("2.0.5: LoRAs chain between the split loaders and the sampler / text encoders", () => {
  const o = K.parseObjectInfo(info());
  const p = splitParams(o);
  const { workflow: wf } = K.defaultWorkflow({ ...p, loader: "split", loras: [{ name: "style.safetensors", strength: 0.8 }] }, o);
  const lora = one(wf, "LoraLoader");
  assert.ok(lora);
  assert.equal(wf[lora.inputs.model[0]].class_type, "UNETLoader");
  assert.equal(wf[lora.inputs.clip[0]].class_type, "DualCLIPLoader");
  const lid = Object.keys(wf).find((k) => wf[k] === lora);
  assert.equal(one(wf, "KSampler").inputs.model[0], lid);
  for (const n of byType(wf, "CLIPTextEncode")) assert.equal(n.inputs.clip[0], lid);
  // Only LoraLoaderModelOnly available: model-only chain
  const raw = info({ lora: false });
  raw.LoraLoaderModelOnly = { input: { required: { lora_name: L(["style.safetensors"]) } } };
  const o2 = K.parseObjectInfo(raw);
  const wf2 = K.defaultWorkflow({ ...splitParams(o2), loader: "split", loras: [{ name: "style.safetensors", strength: 1 }] }, o2).workflow;
  assert.ok(one(wf2, "LoraLoaderModelOnly"));
});

test("2.0.5: without DualCLIPLoader a dual-encoder model falls back to CLIPLoader", () => {
  const o = K.parseObjectInfo(info({ dual: false }));
  const p = splitParams(o);
  const wf = K.defaultWorkflow({ ...p, loader: "split", clip2: "t5xxl_fp16.safetensors" }, o).workflow;
  assert.equal(byType(wf, "DualCLIPLoader").length, 0);
  assert.equal(byType(wf, "CLIPLoader").length, 1);
});

test("2.0.5: missing split files give specific errors, not 'no checkpoints'", () => {
  assert.throws(() => K.defaultWorkflow({ loader: "split", unet: "", clip: "a", vae: "b" }), /diffusion model/);
  assert.throws(() => K.defaultWorkflow({ loader: "split", unet: "a", clip: "", vae: "b" }), /text encoder/);
  assert.throws(() => K.defaultWorkflow({ loader: "split", unet: "a", clip: "b", vae: "" }), /VAE/);
});

test("2.0.5: Reuse settings round-trip keeps split files", () => {
  const o = K.parseObjectInfo(info({ ck: ["sd_xl_base_1.0.safetensors"] }));
  const saved = { mode: "simple", loader: "split", unet: "qwen_image_fp8.safetensors", weightDtype: "default", clip: "qwen_2.5_vl_7b_fp8.safetensors", clip2: "", clipType: "", vae: "qwen_image_vae.safetensors", ckpt: "", sampler: "euler", scheduler: "normal", steps: 30, cfg: 4, seed: 77, seedMode: "fixed", loras: [] };
  const cur = { ...K.DEFAULT_PARAMS, ckpt: "sd_xl_base_1.0.safetensors", loader: "ckpt" };
  const r = K.sanitizeParams({ ...saved, seed: saved.seed, seedMode: "fixed" }, o, cur);
  for (const k of ["loader", "unet", "clip", "clip2", "clipType", "vae", "weightDtype"]) assert.equal(r.params[k], saved[k], k);
  assert.equal(r.params.seed, 77);
  assert.equal(r.notes.length, 0, r.notes.join(" "));
  const wf = K.defaultWorkflow(r.params, o).workflow;
  assert.equal(one(wf, "UNETLoader").inputs.unet_name, "qwen_image_fp8.safetensors");
  // A split image whose diffusion model was removed is swapped and reported.
  const r2 = K.sanitizeParams({ ...saved, unet: "gone.safetensors" }, o, cur);
  assert.notEqual(r2.params.unet, "gone.safetensors");
  assert.ok(r2.notes.some((n) => /Diffusion model/.test(n)));
  // Old checkpoint images (no loader saved) stay on checkpoints when checkpoints exist.
  const r3 = K.sanitizeParams({ ckpt: "sd_xl_base_1.0.safetensors" }, o, K.DEFAULT_PARAMS);
  assert.equal(K.imageLoaderFor(r3.params, o), "ckpt");
});

test("2.0.5: auto-pick only uses a video/music UNET when nothing else exists", () => {
  const o = K.parseObjectInfo(info({ un: ["wan2.2_t2v_high_noise_14B_fp8.safetensors", "audio\\acestep_v1.5_turbo.safetensors"] }));
  assert.equal(K.defaultImageUnet(o), "wan2.2_t2v_high_noise_14B_fp8.safetensors");
  assert.equal(K.isNonImageUnet("flux1-dev.safetensors"), false);
  assert.equal(K.isNonImageUnet("qwen_image.safetensors"), false);
});
