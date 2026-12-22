import test from "node:test";
import assert from "node:assert/strict";
import { netModeFromPrefs, progressivePreviewParams, bestAudioSaveNode, defaultMusicWorkflow, parseMusicObjectInfo } from "../comfy-core.js";

test("netModeFromPrefs: explicit modes and legacy lowData backwards compatibility", () => {
  assert.equal(netModeFromPrefs({ dataSaver: "off" }), "off");
  assert.equal(netModeFromPrefs({ dataSaver: "on" }), "low");
  assert.equal(netModeFromPrefs({ dataSaver: "low" }), "low");
  assert.equal(netModeFromPrefs({ dataSaver: "ultra" }), "ultra");
  assert.equal(netModeFromPrefs({ lowData: true }), "low");
  assert.equal(netModeFromPrefs({ lowData: false }), "off");
  // Explicit dataSaver overrides legacy lowData
  assert.equal(netModeFromPrefs({ dataSaver: "ultra", lowData: false }), "ultra");
  assert.equal(netModeFromPrefs({ dataSaver: "off", lowData: true }), "off");
});

test("netModeFromPrefs: auto mode respects navigator.connection downlink <= 0.7 and effectiveType", () => {
  assert.equal(netModeFromPrefs({ dataSaver: "auto" }, { downlink: 0.6, effectiveType: "4g" }), "ultra");
  assert.equal(netModeFromPrefs({ dataSaver: "auto" }, { downlink: 0.7, effectiveType: "3g" }), "ultra");
  assert.equal(netModeFromPrefs({ dataSaver: "auto" }, { effectiveType: "2g" }), "ultra");
  assert.equal(netModeFromPrefs({ dataSaver: "auto" }, { effectiveType: "slow-2g" }), "ultra");
  assert.equal(netModeFromPrefs({ dataSaver: "auto" }, { downlink: 2.5, saveData: true, effectiveType: "4g" }), "low");
  assert.equal(netModeFromPrefs({ dataSaver: "auto" }, { downlink: 1.5, effectiveType: "3g" }), "low");
  assert.equal(netModeFromPrefs({ dataSaver: "auto" }, { downlink: 10, effectiveType: "4g" }), "off");
  // Explicit "off" overrides slow browser hint
  assert.equal(netModeFromPrefs({ dataSaver: "off" }, { downlink: 0.4, saveData: true, effectiveType: "2g" }), "off");
});

test("progressivePreviewParams: stage1, stage2, full, and browse sizes per mode", () => {
  const u = progressivePreviewParams("ultra");
  assert.deepEqual(u.stage1, { w: 96, q: 35, fmt: "pjpg" });
  assert.deepEqual(u.stage2, { w: 360, q: 55, fmt: "pjpg" });
  assert.deepEqual(u.full, { full: true, q: 85, fmt: "pjpg" });
  assert.deepEqual(u.browse, { limit: 10, w: 240, q: 55, fmt: "pjpg" });

  const l = progressivePreviewParams("low");
  assert.deepEqual(l.stage1, { w: 96, q: 35, fmt: "pjpg" });
  assert.deepEqual(l.stage2, { w: 768, q: 70, fmt: "pjpg" });
  assert.equal(l.browse.limit, 24);

  const o = progressivePreviewParams("off");
  assert.deepEqual(o.stage2, { w: 768, q: 75, fmt: "pjpg" });
});

test("Simple Music auto saveNode prefers SaveAudioOpus / SaveAudioMP3 in 600 kbps (ultra) mode", () => {
  const nodes = ["SaveAudioWAV", "SaveAudioFLAC", "SaveAudioMP3", "SaveAudioOpus"];
  assert.equal(bestAudioSaveNode(nodes, false), "SaveAudioWAV");
  assert.equal(bestAudioSaveNode(nodes, true), "SaveAudioOpus");
  assert.equal(bestAudioSaveNode(["SaveAudioWAV", "SaveAudioFLAC", "SaveAudioMP3"], true), "SaveAudioMP3");
  assert.equal(bestAudioSaveNode(["SaveAudioWAV", "SaveAudioFLAC"], true), "SaveAudioFLAC");

  const obj = {
    CheckpointLoaderSimple: { input: { required: { ckpt_name: [["ace_step_v1_3.5b.safetensors"]] } } },
    TextEncodeAceStepAudio: { input: { required: {} } },
    EmptyAceStepLatentAudio: { input: { required: {} } },
    VAEDecodeAudio: { input: { required: {} } },
    ConditioningZeroOut: { input: { required: {} } },
    SaveAudioWAV: { input: { required: {} } },
    SaveAudioFLAC: { input: { required: {} } },
    SaveAudioMP3: { input: { required: {} } },
    SaveAudioOpus: { input: { required: {} } },
  };
  const mobj = parseMusicObjectInfo(obj);
  const builtUltra = defaultMusicWorkflow({ engine: "acestep", ckpt: "ace_step_v1_3.5b.safetensors", saveNode: "auto", positive: "lofi", steps: 10, cfg: 4, seconds: 15, sampler: "euler", scheduler: "normal" }, mobj, { ultra: true });
  assert.equal(builtUltra.saveNode, "SaveAudioOpus");
  assert.equal(builtUltra.workflow["9"].class_type, "SaveAudioOpus");

  const builtNormal = defaultMusicWorkflow({ engine: "acestep", ckpt: "ace_step_v1_3.5b.safetensors", saveNode: "auto", positive: "lofi", steps: 10, cfg: 4, seconds: 15, sampler: "euler", scheduler: "normal" }, mobj, { ultra: false });
  assert.equal(builtNormal.saveNode, "SaveAudioMP3");
});
