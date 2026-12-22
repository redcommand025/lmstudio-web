import test from "node:test";
import assert from "node:assert/strict";
import * as K from "../comfy-core.js";

const videoInfo = {
  CheckpointLoaderSimple: { input: { required: { ckpt_name: [["ltx_v09.safetensors", "sd15.safetensors"]] } } },
  ImageOnlyCheckpointLoader: { input: { required: { ckpt_name: [["svd_xt.safetensors"]] } } },
  UNETLoader: { input: { required: { unet_name: [["wan2.1_t2v.safetensors"]] } } },
  CLIPLoader: { input: { required: { clip_name: [["umt5_xxl.safetensors"]] } } },
  VAELoader: { input: { required: { vae_name: [["wan_vae.safetensors"]] } } },
  EmptyHunyuanLatentVideo: { input: { required: {} } },
  EmptyLTXVLatentVideo: { input: { required: {} } },
  LTXVConditioning: { input: { required: {} } },
  SVD_img2vid_Conditioning: { input: { required: {} } },
  VHS_VideoCombine: { input: { required: {} } },
  LoraLoader: { input: { required: { lora_name: [["motion_boost.safetensors", "cinematic.safetensors"]] } } },
  LoraLoaderModelOnly: { input: { required: { lora_name: [["motion_boost.safetensors", "cinematic.safetensors"]] } } },
  KSampler: { input: { required: { sampler_name: [["euler"]], scheduler: [["normal"]] } } },
};

const musicInfo = {
  CheckpointLoaderSimple: { input: { required: { ckpt_name: [["ace_step_v1_3.5b.safetensors", "stable_audio_open.safetensors"]] } } },
  EmptyAceStepLatentAudio: { input: { required: {} } },
  TextEncodeAceStepAudio: { input: { required: {} } },
  ConditioningZeroOut: { input: { required: {} } },
  EmptyLatentAudio: { input: { required: {} } },
  CLIPTextEncode: { input: { required: {} } },
  VAEDecodeAudio: { input: { required: {} } },
  SaveAudioMP3: { input: { required: {} } },
  LoraLoader: { input: { required: { lora_name: [["synth_style.safetensors", "vocal_clarity.safetensors"]] } } },
  LoraLoaderModelOnly: { input: { required: { lora_name: [["synth_style.safetensors", "vocal_clarity.safetensors"]] } } },
  KSampler: { input: { required: { sampler_name: [["euler"]], scheduler: [["simple"]] } } },
};

test("Simple Video chains LoraLoader for Wan/LTX and LoraLoaderModelOnly for SVD", () => {
  const vobj = K.parseVideoObjectInfo(videoInfo);
  assert.equal(vobj.hasLora, true);
  assert.deepEqual(vobj.loras, ["motion_boost.safetensors", "cinematic.safetensors"]);

  // Wan (UNET + CLIP) -> LoraLoader chains both model & clip
  const wan = K.defaultVideoWorkflow({
    engine: "wan", unet: "wan2.1_t2v.safetensors", clip: "umt5_xxl.safetensors", vae: "wan_vae.safetensors",
    positive: "waves crashing", loras: [{ name: "motion_boost.safetensors", strength: 0.8, clipStrength: 0.6 }],
  }, vobj);
  assert.equal(wan.workflow["20"].class_type, "LoraLoader");
  assert.equal(wan.workflow["20"].inputs.lora_name, "motion_boost.safetensors");
  assert.equal(wan.workflow["20"].inputs.strength_model, 0.8);
  assert.equal(wan.workflow["20"].inputs.strength_clip, 0.6);
  assert.deepEqual(wan.workflow["3"].inputs.model, ["20", 0]);
  assert.deepEqual(wan.workflow["6"].inputs.clip, ["20", 1]);
  assert.deepEqual(wan.workflow["7"].inputs.clip, ["20", 1]);

  // SVD (model-only, no CLIP) -> LoraLoaderModelOnly
  const svd = K.defaultVideoWorkflow({
    engine: "svd", ckpt: "svd_xt.safetensors", init: { name: "start.png" },
    loras: [{ name: "cinematic.safetensors", strength: 0.75 }],
  }, vobj);
  assert.equal(svd.workflow["20"].class_type, "LoraLoaderModelOnly");
  assert.equal(svd.workflow["20"].inputs.lora_name, "cinematic.safetensors");
  assert.equal(svd.workflow["20"].inputs.strength_model, 0.75);
  assert.deepEqual(svd.workflow["3"].inputs.model, ["20", 0]);
});

test("Simple Music chains LoraLoader for ACE-Step and falls back to LoraLoaderModelOnly when only model-only exists", () => {
  const mobj = K.parseMusicObjectInfo(musicInfo);
  assert.equal(mobj.hasLora, true);
  assert.deepEqual(mobj.loras, ["synth_style.safetensors", "vocal_clarity.safetensors"]);

  const ace = K.defaultMusicWorkflow({
    engine: "acestep", ckpt: "ace_step_v1_3.5b.safetensors", positive: "synthpop",
    loras: [
      { name: "synth_style.safetensors", strength: 0.9, clipStrength: 0.85 },
      { name: "vocal_clarity.safetensors", strength: 0.5, on: false },
    ],
  }, mobj);
  assert.equal(ace.workflow["20"].class_type, "LoraLoader");
  assert.equal(ace.workflow["21"], undefined, "disabled LoRA is skipped");
  assert.deepEqual(ace.workflow["3"].inputs.model, ["20", 0]);
  assert.deepEqual(ace.workflow["6"].inputs.clip, ["20", 1]);

  // Model-only fallback when ComfyUI only has LoraLoaderModelOnly
  const { LoraLoader, ...modelOnlyInfo } = musicInfo;
  void LoraLoader;
  const mobjMO = K.parseMusicObjectInfo(modelOnlyInfo);
  const aceMO = K.defaultMusicWorkflow({
    engine: "acestep", ckpt: "ace_step_v1_3.5b.safetensors", positive: "synthpop",
    loras: [{ name: "synth_style.safetensors", strength: 0.7 }],
  }, mobjMO);
  assert.equal(aceMO.workflow["20"].class_type, "LoraLoaderModelOnly");
  assert.deepEqual(aceMO.workflow["3"].inputs.model, ["20", 0]);
  assert.deepEqual(aceMO.workflow["6"].inputs.clip, ["4", 1]);
});

test("sanitizeVideoParams & sanitizeMusicParams restore valid LoRAs and note missing ones for Reuse settings", () => {
  const vobj = K.parseVideoObjectInfo(videoInfo);
  const sv = K.sanitizeVideoParams({
    loras: [
      { name: "motion_boost.safetensors", strength: 0.8, clipStrength: 0.7 },
      { name: "missing_lora.safetensors", strength: 1 },
    ],
  }, vobj);
  assert.equal(sv.params.loras.length, 1);
  assert.equal(sv.params.loras[0].name, "motion_boost.safetensors");
  assert.ok(sv.notes.some((n) => n.includes("missing_lora.safetensors")));

  const mobj = K.parseMusicObjectInfo(musicInfo);
  const sm = K.sanitizeMusicParams({
    loras: [
      { name: "synth_style.safetensors", strength: 0.6 },
      { name: "gone.safetensors", strength: 1 },
    ],
  }, mobj);
  assert.equal(sm.params.loras.length, 1);
  assert.equal(sm.params.loras[0].name, "synth_style.safetensors");
  assert.ok(sm.notes.some((n) => n.includes("gone.safetensors")));
});

test("matchesGalleryMedia filters images, videos, music, and all cleanly", () => {
  const img = { filename: "pic.png" };
  const vid = { filename: "clip.mp4" };
  const aud = { filename: "song.mp3" };
  assert.equal(K.matchesGalleryMedia(img, null, "all"), true);
  assert.equal(K.matchesGalleryMedia(img, null, "image"), true);
  assert.equal(K.matchesGalleryMedia(img, null, "video"), false);
  assert.equal(K.matchesGalleryMedia(img, null, "music"), false);

  assert.equal(K.matchesGalleryMedia(vid, null, "video"), true);
  assert.equal(K.matchesGalleryMedia(vid, null, "image"), false);
  assert.equal(K.matchesGalleryMedia(vid, null, "music"), false);

  assert.equal(K.matchesGalleryMedia(aud, null, "music"), true);
  assert.equal(K.matchesGalleryMedia(aud, null, "image"), false);
  assert.equal(K.matchesGalleryMedia(aud, null, "video"), false);

  // Pending generation with no output yet falls back to g.params.media
  assert.equal(K.matchesGalleryMedia(null, { params: { media: "video" } }, "video"), true);
  assert.equal(K.matchesGalleryMedia(null, { params: { media: "music" } }, "music"), true);
  assert.equal(K.matchesGalleryMedia(null, { params: { media: "music" } }, "video"), false);
});
