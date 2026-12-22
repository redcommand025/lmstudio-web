// 1.9.4: High-Noise + Low-Noise (2-stage, Wan 2.2 MoE) support in Simple Video mode.
import test from "node:test";
import assert from "node:assert/strict";
import * as K from "../comfy-core.js";

const combo = (xs) => [xs];
const UNETS = ["wan2.1_t2v_14B.safetensors", "wan2.2_t2v_high_noise_14B_fp8.safetensors", "wan2.2_t2v_low_noise_14B_fp8.safetensors", "wan2.2_i2v_low_noise_14B_fp8.safetensors"];
const LORAS = ["style_both.safetensors", "detail_high_noise.safetensors", "smooth_low_noise.safetensors"];
function info(extra = {}) {
  return {
    UNETLoader: { input: { required: { unet_name: combo(UNETS) } } },
    CLIPLoader: { input: { required: { clip_name: combo(["umt5_xxl.safetensors"]) } } },
    VAELoader: { input: { required: { vae_name: combo(["wan_2.1_vae.safetensors"]) } } },
    EmptyHunyuanLatentVideo: { input: { required: {} } },
    WanImageToVideo: { input: { required: {} } },
    LoadImage: { input: { required: {} } },
    SaveVideo: { input: { required: {} } }, CreateVideo: { input: { required: {} } },
    KSampler: { input: { required: { sampler_name: combo(["euler", "uni_pc"]), scheduler: combo(["simple", "normal"]) } } },
    KSamplerAdvanced: { input: { required: {} } },
    ModelSamplingSD3: { input: { required: {} } },
    LoraLoader: { input: { required: { lora_name: combo(LORAS) } } },
    LoraLoaderModelOnly: { input: { required: { lora_name: combo(LORAS) } } },
    ...extra,
  };
}
const base = { engine: "wan", unet: UNETS[1], unetLow: UNETS[2], clip: "umt5_xxl.safetensors", vae: "wan_2.1_vae.safetensors", steps: 20, cfg: 3.5, seed: 42, sampler: "euler", scheduler: "simple", positive: "a cat", dualStage: true };
const nodes = (wf, ct) => Object.entries(wf).filter(([, n]) => n.class_type === ct);

test("defaults include dual-stage fields", () => {
  assert.equal(K.DEFAULT_VIDEO_PARAMS.dualStage, false);
  assert.equal(K.DEFAULT_VIDEO_PARAMS.unetLow, "");
  assert.equal(K.DEFAULT_VIDEO_PARAMS.splitStep, 0);
  assert.equal(K.DEFAULT_VIDEO_PARAMS.cfgLow, 0);
  assert.equal(K.DEFAULT_VIDEO_PARAMS.shift, 0);
});

test("parseVideoObjectInfo detects KSamplerAdvanced, ModelSamplingSD3 and canDualStage", () => {
  const v = K.parseVideoObjectInfo(info());
  assert.equal(v.hasKSamplerAdvanced, true);
  assert.equal(v.hasModelSamplingSD3, true);
  assert.equal(v.canDualStage, true);
  const no = info(); delete no.KSamplerAdvanced; delete no.ModelSamplingSD3;
  const v2 = K.parseVideoObjectInfo(no);
  assert.equal(v2.hasKSamplerAdvanced, false);
  assert.equal(v2.hasModelSamplingSD3, false);
  assert.equal(v2.canDualStage, false);
});

test("infer helpers pair high/low names", () => {
  assert.equal(K.inferLoraStage("detail_high_noise.safetensors"), "high");
  assert.equal(K.inferLoraStage("Wan2.2-Low-Noise.safetensors"), "low");
  assert.equal(K.inferLoraStage("style_both.safetensors"), "both");
  assert.deepEqual(K.inferDualStageModels(UNETS, ""), { high: UNETS[1], low: UNETS[2] });
  assert.deepEqual(K.inferDualStageModels(UNETS, UNETS[3]), { high: UNETS[1], low: UNETS[3] });
  assert.equal(K.dualSplitStep(20, 0), 10);
  assert.equal(K.dualSplitStep(20, 6), 6);
  assert.equal(K.dualSplitStep(20, 50), 19);
  assert.equal(K.dualSplitStep(1, 0), 1);
});

test("sanitizeVideoParams auto-pairs low UNET and preserves LoRA stage", () => {
  const v = K.parseVideoObjectInfo(info());
  const s = K.sanitizeVideoParams({ dualStage: true, unet: UNETS[1], splitStep: "7", cfgLow: 1.5, shift: 8, loras: [{ name: LORAS[1], strength: 1, stage: "high" }, { name: LORAS[0], strength: 1, stage: "weird" }, { name: LORAS[2], strength: 1, stage: "low" }] }, v);
  assert.equal(s.params.dualStage, true);
  assert.equal(s.params.unetLow, UNETS[2]);
  assert.equal(s.params.splitStep, 7);
  assert.equal(s.params.cfgLow, 1.5);
  assert.equal(s.params.shift, 8);
  assert.deepEqual(s.params.loras.map((l) => l.stage), ["high", undefined, "low"]);
  const off = K.sanitizeVideoParams({ dualStage: false }, v);
  assert.equal(off.params.unetLow, "");
  const clamp = K.sanitizeVideoParams({ shift: 99, cfgLow: -3, splitStep: 999 }, v);
  assert.equal(clamp.params.shift, 20); assert.equal(clamp.params.cfgLow, 0); assert.equal(clamp.params.splitStep, 199);
});

test("dual-stage workflow: two UNETs, two KSamplerAdvanced passes, auto split", () => {
  const v = K.parseVideoObjectInfo(info());
  const r = K.defaultVideoWorkflow(base, v);
  const wf = r.workflow;
  assert.equal(r.dualStage, true);
  assert.equal(r.splitStep, 10);
  assert.equal(wf["4"].class_type, "UNETLoader"); assert.equal(wf["4"].inputs.unet_name, UNETS[1]);
  assert.equal(wf["16"].class_type, "UNETLoader"); assert.equal(wf["16"].inputs.unet_name, UNETS[2]);
  assert.equal(nodes(wf, "KSampler").length, 0);
  const h = wf["3"], l = wf["17"];
  assert.equal(h.class_type, "KSamplerAdvanced"); assert.equal(l.class_type, "KSamplerAdvanced");
  assert.deepEqual([h.inputs.add_noise, h.inputs.start_at_step, h.inputs.end_at_step, h.inputs.return_with_leftover_noise, h.inputs.noise_seed], ["enable", 0, 10, "enable", 42]);
  assert.deepEqual([l.inputs.add_noise, l.inputs.start_at_step, l.inputs.end_at_step, l.inputs.return_with_leftover_noise], ["disable", 10, 10000, "disable"]);
  assert.deepEqual(h.inputs.model, ["4", 0]);
  assert.deepEqual(l.inputs.model, ["16", 0]);
  assert.deepEqual(l.inputs.latent_image, ["3", 0]);
  assert.equal(l.inputs.cfg, 3.5);
  assert.equal(wf["5"].class_type, "EmptyHunyuanLatentVideo");
  assert.deepEqual(h.inputs.latent_image, ["5", 0]);
  assert.deepEqual(wf["8"].inputs.samples, ["17", 0]);
  assert.equal(nodes(wf, "ModelSamplingSD3").length, 0);
});

test("dual-stage workflow: explicit split, cfgLow, shift on both models", () => {
  const v = K.parseVideoObjectInfo(info());
  const wf = K.defaultVideoWorkflow({ ...base, splitStep: 6, cfgLow: 1, shift: 8 }, v).workflow;
  assert.equal(wf["3"].inputs.end_at_step, 6);
  assert.equal(wf["17"].inputs.start_at_step, 6);
  assert.equal(wf["17"].inputs.cfg, 1);
  assert.equal(wf["3"].inputs.cfg, 3.5);
  assert.equal(wf["18"].class_type, "ModelSamplingSD3"); assert.equal(wf["18"].inputs.shift, 8); assert.deepEqual(wf["18"].inputs.model, ["4", 0]);
  assert.equal(wf["19"].class_type, "ModelSamplingSD3"); assert.equal(wf["19"].inputs.shift, 8); assert.deepEqual(wf["19"].inputs.model, ["16", 0]);
  assert.deepEqual(wf["3"].inputs.model, ["18", 0]);
  assert.deepEqual(wf["17"].inputs.model, ["19", 0]);
  const noShift = info(); delete noShift.ModelSamplingSD3;
  const wf2 = K.defaultVideoWorkflow({ ...base, shift: 8 }, K.parseVideoObjectInfo(noShift)).workflow;
  assert.equal(nodes(wf2, "ModelSamplingSD3").length, 0);
});

test("dual-stage per-stage LoRAs chain without node ID collisions", () => {
  const v = K.parseVideoObjectInfo(info());
  const loras = [{ name: LORAS[0], strength: 0.8 }, { name: LORAS[1], strength: 1, stage: "high" }, { name: LORAS[2], strength: 0.6, stage: "low" }, { name: LORAS[0], strength: 1, on: false }];
  const wf = K.defaultVideoWorkflow({ ...base, loras, shift: 5 }, v).workflow;
  const hi = nodes(wf, "LoraLoaderModelOnly").filter(([id]) => Number(id) >= 20 && Number(id) < 40);
  const lo = nodes(wf, "LoraLoaderModelOnly").filter(([id]) => Number(id) >= 40 && Number(id) < 60);
  assert.deepEqual(hi.map(([, n]) => n.inputs.lora_name), [LORAS[0], LORAS[1]]);
  assert.deepEqual(lo.map(([, n]) => n.inputs.lora_name), [LORAS[0], LORAS[2]]);
  assert.deepEqual(hi[0][1].inputs.model, ["4", 0]);
  assert.deepEqual(lo[0][1].inputs.model, ["16", 0]);
  assert.deepEqual(wf["18"].inputs.model, [hi[1][0], 0]);
  assert.deepEqual(wf["19"].inputs.model, [lo[1][0], 0]);
  assert.deepEqual(wf["6"].inputs.clip, ["10", 0]);
  assert.equal(nodes(wf, "LoraLoader").length, 0);
  // Only LoraLoader installed: falls back to it with CLIP strength 0 (CLIP passes through unchanged).
  const onlyL = info(); delete onlyL.LoraLoaderModelOnly;
  const wf2 = K.defaultVideoWorkflow({ ...base, loras }, K.parseVideoObjectInfo(onlyL)).workflow;
  assert.equal(nodes(wf2, "LoraLoader").length, 4);
  assert.ok(nodes(wf2, "LoraLoader").every(([, n]) => n.inputs.strength_clip === 0));
});

test("dual-stage I2V wires WanImageToVideo", () => {
  const v = K.parseVideoObjectInfo(info());
  const wf = K.defaultVideoWorkflow({ ...base, init: { name: "start.png", subfolder: "" } }, v).workflow;
  assert.equal(wf["5"].class_type, "WanImageToVideo");
  assert.deepEqual(wf["3"].inputs.positive, ["5", 0]);
  assert.deepEqual(wf["3"].inputs.latent_image, ["5", 2]);
  assert.deepEqual(wf["17"].inputs.negative, ["5", 1]);
});

test("dual-stage errors clearly when KSamplerAdvanced or the Low-Noise model is missing", () => {
  const no = info(); delete no.KSamplerAdvanced;
  assert.throws(() => K.defaultVideoWorkflow(base, K.parseVideoObjectInfo(no)), /KSamplerAdvanced/);
  assert.throws(() => K.defaultVideoWorkflow({ ...base, unetLow: "" }, K.parseVideoObjectInfo(info())), /Low-Noise/);
});

test("single-stage workflow unchanged when dualStage is off", () => {
  const v = K.parseVideoObjectInfo(info());
  const wf = K.defaultVideoWorkflow({ ...base, dualStage: false }, v).workflow;
  assert.equal(nodes(wf, "KSampler").length, 1);
  assert.equal(nodes(wf, "KSamplerAdvanced").length, 0);
  assert.equal(nodes(wf, "UNETLoader").length, 1);
});
