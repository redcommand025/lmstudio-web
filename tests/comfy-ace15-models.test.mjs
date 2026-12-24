import test from "node:test";
import assert from "node:assert/strict";
import * as K from "../comfy-core.js";

const L = (a) => [a];
const CK = ["Face model-00001-of-00002.safetensors", "sd_xl_base_1.0.safetensors", "ace_step_v1_3.5b.safetensors", "ace_step_1.5_turbo_aio.safetensors"];
const UN = ["wan2.2_t2v_high_noise_14B_fp8.safetensors", "flux1-dev.safetensors", "audio\\acestep_v1.5_turbo.safetensors"];
const CL = ["qwen_2.5_vl_7b.safetensors", "qwen_3_4b.safetensors", "umt5_xxl_fp8.safetensors", "qwen_0.6b_ace15.safetensors", "qwen_1.7b_ace15.safetensors", "qwen_4b_ace15.safetensors"];
const VA = ["ae.safetensors", "wan_2.1_vae.safetensors", "ace_1.5_vae.safetensors"];
function info({ ck = CK, un = UN, cl = CL, va = VA, dual = true } = {}) {
  return {
    CheckpointLoaderSimple: { input: { required: { ckpt_name: L(ck) } } },
    UNETLoader: { input: { required: { unet_name: L(un) } } },
    CLIPLoader: { input: { required: { clip_name: L(cl) } } },
    ...(dual ? { DualCLIPLoader: { input: { required: { clip_name1: L(cl), clip_name2: L(cl) } } } } : {}),
    VAELoader: { input: { required: { vae_name: L(va) } } },
    KSampler: { input: { required: { sampler_name: L(["euler"]), scheduler: L(["simple"]) } } },
    KSamplerAdvanced: {}, EmptyAceStepLatentAudio: {}, TextEncodeAceStepAudio: {},
    "EmptyAceStep1.5LatentAudio": {}, "TextEncodeAceStepAudio1.5": {}, VAEDecodeAudio: {}, SaveAudioMP3: {}, ConditioningZeroOut: {}, ModelSamplingAuraFlow: {},
  };
}
const loaders = (wf) => Object.values(wf).filter((n) => /Loader/.test(n.class_type));

test("2.0.4: ACE-Step 1.5 matchers never match names that merely contain 'ace' (Face, surface, space…)", () => {
  for (const n of ["Face model-00001-of-00002.safetensors", "surface.safetensors", "space_ace.safetensors", "replace_15.safetensors", "grace15.safetensors"]) {
    assert.equal(K.isAce15Checkpoint(n), false, n);
    assert.equal(K.isAce15Unet(n), false, n);
    assert.equal(K.isAce15Clip(n), false, n);
    assert.equal(K.isAce15Vae(n), false, n);
    assert.equal(K.isAceStep15Model(n), false, n);
  }
  assert.equal(K.isAce15Checkpoint("ace_step_v1_3.5b.safetensors"), false, "ACE-Step 1.0 is not 1.5");
});

test("2.0.4: ACE-Step 1.5 matchers recognise real 1.5 file names, subfolders and formats", () => {
  for (const n of ["ace_step_1.5_turbo_aio.safetensors", "acestep_v1.5_turbo.safetensors", "ace-step-1.5.safetensors", "ace1.5_base.gguf", "ACE_Step_v1_5.ckpt"]) assert.equal(K.isAce15Checkpoint(n), true, n);
  for (const n of ["acestep_v1.5_xl_turbo.safetensors", "audio\\acestep_v1.5_high_noise.safetensors", "ace1.5/diffusion_model.safetensors", "acestep_v1.5_low_noise.gguf"]) assert.equal(K.isAce15Unet(n), true, n);
  assert.equal(K.isAce15Unet("ace_step_1.5_turbo_aio.safetensors"), false);
  for (const n of ["qwen_0.6b_ace15.safetensors", "qwen_1.7b_ace15.safetensors", "qwen_4b_ace15.safetensors", "text_encoders\\qwen_4b_ace_15.safetensors"]) assert.equal(K.isAce15Clip(n), true, n);
  for (const n of ["qwen_2.5_vl_7b.safetensors", "qwen_3_4b.safetensors", "umt5_xxl_fp8.safetensors"]) assert.equal(K.isAce15Clip(n), false, n);
  assert.equal(K.isAce15Vae("vae\\ace_1.5_vae.safetensors"), true);
  assert.equal(K.isAce15Vae("ae.safetensors"), false);
  assert.equal(K.ace15ClipSize("qwen_0.6b_ace15.safetensors"), "06");
  assert.equal(K.ace15ClipSize("qwen_1.7b_ace15.safetensors"), "17");
  assert.equal(K.ace15ClipSize("qwen_4b_ace15.safetensors"), "4");
});

test("2.0.4: detection picks ACE-Step 1.5 files from mixed Image/Video/ACE-1.0 lists, never 'Face model'", () => {
  const m = K.parseMusicObjectInfo(info());
  assert.equal(m.bestEngine, "acestep15");
  assert.equal(m.ace15.ckpt, "ace_step_1.5_turbo_aio.safetensors");
  assert.equal(m.ace15.unet, "audio\\acestep_v1.5_turbo.safetensors");
  assert.equal(m.ace15.clip, "qwen_0.6b_ace15.safetensors");
  assert.equal(m.ace15.clip2, "qwen_1.7b_ace15.safetensors");
  assert.equal(m.ace15.vae, "ace_1.5_vae.safetensors");
  const faceOnly = K.parseMusicObjectInfo(info({ ck: ["Face model-00001-of-00002.safetensors", "ace_step_v1_3.5b.safetensors"] }));
  assert.equal(faceOnly.ace15.ckpt, "");
  assert.equal(faceOnly.bestEngine, "acestep15", "split ACE-Step 1.5 files still select 1.5");
});

test("2.0.4: High-Noise + Low-Noise ACE-Step 1.5 pair in subfolders is detected among other modes' pairs", () => {
  const m = K.parseMusicObjectInfo(info({ un: ["wan2.2_t2v_high_noise_14B.safetensors", "wan2.2_t2v_low_noise_14B.safetensors", "ace15/acestep_v1.5_high_noise.safetensors", "ace15/acestep_v1.5_low_noise.safetensors"] }));
  assert.equal(m.ace15.unet, "ace15/acestep_v1.5_high_noise.safetensors");
  assert.equal(m.ace15.unetLow, "ace15/acestep_v1.5_low_noise.safetensors");
  assert.equal(m.ace15.hasHighLowPair, true);
});

test("2.0.4: saved prefs with Image/Video/other-mode models are replaced by ACE-Step 1.5 models", () => {
  const m = K.parseMusicObjectInfo(info());
  const saved = { engine: "acestep15", ckpt: "Face model-00001-of-00002.safetensors", unet: "wan2.2_t2v_high_noise_14B_fp8.safetensors", clip: "qwen_2.5_vl_7b.safetensors", clip2: "qwen_3_4b.safetensors", vae: "ae.safetensors", unetLow: "flux1-dev.safetensors", ckptLow: "sd_xl_base_1.0.safetensors" };
  const p = K.sanitizeMusicParams(saved, m).params;
  assert.equal(p.ckpt, "ace_step_1.5_turbo_aio.safetensors");
  assert.equal(p.unet, "audio\\acestep_v1.5_turbo.safetensors");
  assert.equal(p.clip, "qwen_0.6b_ace15.safetensors");
  assert.equal(p.clip2, "qwen_1.7b_ace15.safetensors");
  assert.equal(p.vae, "ace_1.5_vae.safetensors");
  assert.notEqual(p.unetLow, "flux1-dev.safetensors");
  assert.notEqual(p.ckptLow, "sd_xl_base_1.0.safetensors");
  const empty = K.sanitizeMusicParams({ engine: "acestep15" }, m).params;
  assert.equal(empty.ckpt, "ace_step_1.5_turbo_aio.safetensors");
  assert.equal(empty.clip, "qwen_0.6b_ace15.safetensors");
  assert.equal(empty.vae, "ace_1.5_vae.safetensors");
  // other music engines keep their own behaviour
  const ace10 = K.sanitizeMusicParams({ engine: "acestep", ckpt: "ace_step_v1_3.5b.safetensors" }, m).params;
  assert.equal(ace10.ckpt, "ace_step_v1_3.5b.safetensors");
});

test("2.0.4: an explicit 'Other files' pick in ACE-Step 1.5 is kept", () => {
  const m = K.parseMusicObjectInfo(info());
  const p = K.sanitizeMusicParams({ engine: "acestep15", loader: "split", ace15Other: true, unet: "flux1-dev.safetensors", clip: "qwen_0.6b_ace15.safetensors", clip2: "qwen_1.7b_ace15.safetensors", vae: "ace_1.5_vae.safetensors" }, m).params;
  assert.equal(p.unet, "flux1-dev.safetensors");
  assert.equal(p.ace15Other, true);
});

test("2.0.4: buildMusicWorkflow ACE-Step 1.5 AIO never loads 'Face model-00001-of-00002'", () => {
  const m = K.parseMusicObjectInfo(info());
  const r = K.defaultMusicWorkflow({ engine: "acestep15", loader: "auto", ckpt: "Face model-00001-of-00002.safetensors", dualStage: false }, m);
  assert.equal(r.loader, "ckpt");
  assert.equal(r.workflow["4"].inputs.ckpt_name, "ace_step_1.5_turbo_aio.safetensors");
  const r2 = K.defaultMusicWorkflow({ engine: "acestep15", loader: "ckpt", ckpt: "sd_xl_base_1.0.safetensors", dualStage: false }, m);
  assert.equal(r2.workflow["4"].inputs.ckpt_name, "ace_step_1.5_turbo_aio.safetensors");
});

test("2.0.4: buildMusicWorkflow ACE-Step 1.5 split uses ACE-Step 1.5 UNET + qwen ace15 encoders + ace_1.5_vae", () => {
  const m = K.parseMusicObjectInfo(info());
  const r = K.defaultMusicWorkflow({ engine: "acestep15", loader: "split", ckpt: "Face model-00001-of-00002.safetensors", unet: "wan2.2_t2v_high_noise_14B_fp8.safetensors", clip: "qwen_3_4b.safetensors", clip2: "qwen_2.5_vl_7b.safetensors", vae: "wan_2.1_vae.safetensors", dualStage: false }, m);
  assert.equal(r.loader, "split");
  assert.equal(r.workflow["4"].inputs.unet_name, "audio\\acestep_v1.5_turbo.safetensors");
  assert.deepEqual(r.workflow["10"].inputs, { clip_name1: "qwen_0.6b_ace15.safetensors", clip_name2: "qwen_1.7b_ace15.safetensors", type: "ace" });
  assert.equal(r.workflow["11"].inputs.vae_name, "ace_1.5_vae.safetensors");
});

test("2.0.4: saved 'ckpt' loader without any ACE-Step 1.5 all-in-one falls back to split ACE-Step 1.5 files", () => {
  const m = K.parseMusicObjectInfo(info({ ck: ["Face model-00001-of-00002.safetensors", "sd_xl_base_1.0.safetensors"] }));
  const p = K.sanitizeMusicParams({ engine: "acestep15", loader: "ckpt", ckpt: "Face model-00001-of-00002.safetensors" }, m).params;
  assert.equal(p.ckpt, "");
  assert.equal(K.ace15LoaderFor(p, m), "split");
  const r = K.defaultMusicWorkflow({ engine: "acestep15", loader: "ckpt", ckpt: "Face model-00001-of-00002.safetensors", dualStage: false }, m);
  assert.equal(r.loader, "split");
  assert.equal(r.workflow["4"].class_type, "UNETLoader");
  assert.equal(r.workflow["4"].inputs.unet_name, "audio\\acestep_v1.5_turbo.safetensors");
});

test("2.0.4: no ACE-Step 1.5 files at all → slots are cleared, not filled with other modes' models", () => {
  const m = K.parseMusicObjectInfo(info({ ck: ["Face model-00001-of-00002.safetensors"], un: ["wan2.2_t2v_high_noise_14B_fp8.safetensors"], cl: ["qwen_3_4b.safetensors"], va: ["ae.safetensors"] }));
  const p = K.sanitizeMusicParams({ engine: "acestep15" }, m).params;
  assert.deepEqual([p.ckpt, p.unet, p.clip, p.vae], ["", "", "", ""]);
});

test("2.0.4: mixed 1.7B + 4B ACE-Step 1.5 text encoders (2048 vs 2560 wide) go back to the detected pair", () => {
  const m = K.parseMusicObjectInfo(info());
  const p = K.sanitizeMusicParams({ engine: "acestep15", loader: "split", clip: "qwen_4b_ace15.safetensors", clip2: "qwen_1.7b_ace15.safetensors" }, m).params;
  assert.equal(p.clip, "qwen_0.6b_ace15.safetensors");
  assert.equal(p.clip2, "qwen_1.7b_ace15.safetensors");
  // 0.6B + 4B is a valid pair and is kept
  const q = K.sanitizeMusicParams({ engine: "acestep15", loader: "split", clip: "qwen_0.6b_ace15.safetensors", clip2: "qwen_4b_ace15.safetensors" }, m).params;
  assert.equal(q.clip2, "qwen_4b_ace15.safetensors");
});

test("2.0.4: 2-stage High/Low ACE-Step 1.5 uses only ACE-Step 1.5 files", () => {
  const m = K.parseMusicObjectInfo(info({ un: ["wan2.2_t2v_high_noise_14B.safetensors", "wan2.2_t2v_low_noise_14B.safetensors", "acestep_v1.5_high_noise.safetensors", "acestep_v1.5_low_noise.safetensors"] }));
  const r = K.defaultMusicWorkflow({ engine: "acestep15", loader: "split", dualStage: true, unet: "wan2.2_t2v_high_noise_14B.safetensors", unetLow: "wan2.2_t2v_low_noise_14B.safetensors", clip: "qwen_3_4b.safetensors", vae: "ae.safetensors" }, m);
  assert.equal(r.workflow["4"].inputs.unet_name, "acestep_v1.5_high_noise.safetensors");
  assert.equal(r.workflow["14"].inputs.unet_name, "acestep_v1.5_low_noise.safetensors");
  assert.equal(r.workflow["10"].inputs.clip_name1, "qwen_0.6b_ace15.safetensors");
  assert.equal(r.workflow["11"].inputs.vae_name, "ace_1.5_vae.safetensors");
  const mc = K.parseMusicObjectInfo(info({ ck: ["Face model-00001-of-00002.safetensors", "ace_step_1.5_high_noise_aio.safetensors", "ace_step_1.5_low_noise_aio.safetensors"] }));
  const rc = K.defaultMusicWorkflow({ engine: "acestep15", loader: "ckpt", dualStage: true, ckpt: "Face model-00001-of-00002.safetensors", ckptLow: "sd_xl_base_1.0.safetensors" }, mc);
  assert.equal(rc.workflow["4"].inputs.ckpt_name, "ace_step_1.5_high_noise_aio.safetensors");
  assert.equal(rc.workflow["14"].inputs.ckpt_name, "ace_step_1.5_low_noise_aio.safetensors");
  assert.equal(loaders(rc.workflow).length, 2);
});
