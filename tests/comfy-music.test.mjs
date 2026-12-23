import test from "node:test";
import assert from "node:assert/strict";
import * as K from "../comfy-core.js";

test("audio output detection & mimeForOutput", () => {
  assert.equal(K.isAudioOutput({ filename: "song.mp3" }), true);
  assert.equal(K.isAudioOutput({ filename: "track.flac" }), true);
  assert.equal(K.isAudioOutput({ filename: "clip.wav" }), true);
  assert.equal(K.isAudioOutput({ filename: "voice.opus" }), true);
  assert.equal(K.isAudioOutput({ filename: "loop.ogg" }), true);
  assert.equal(K.isAudioOutput({ filename: "song.m4a" }), true);
  assert.equal(K.isAudioOutput({ filename: "song.aac" }), true);
  assert.equal(K.isAudioOutput({ filename: "x.bin", format: "audio/flac" }), true);
  assert.equal(K.isAudioOutput({ filename: "pic.png" }), false);
  assert.equal(K.isAudioOutput({ filename: "vid.mp4" }), false);

  assert.equal(K.mimeForOutput({ filename: "song.mp3" }), "audio/mpeg");
  assert.equal(K.mimeForOutput({ filename: "song.flac" }), "audio/flac");
  assert.equal(K.mimeForOutput({ filename: "song.wav" }), "audio/wav");
  assert.equal(K.mimeForOutput({ filename: "song.opus" }), "audio/opus");
  assert.equal(K.mimeForOutput({ filename: "song.ogg" }), "audio/ogg");
  assert.equal(K.mimeForOutput({ filename: "song.m4a" }), "audio/mp4");
  assert.equal(K.mimeForOutput({ filename: "x.bin", format: "audio/mpeg" }), "audio/mpeg");
  assert.equal(K.mediaKind({ filename: "song.mp3" }), "audio");
  assert.equal(K.mediaKind({ filename: "vid.mp4" }), "video");
  assert.equal(K.mediaKind({ filename: "pic.png" }), "image");
});

test("parseHistoryEntry extracts audio from outputs.audio and outputs.audios", () => {
  const entry = {
    status: { completed: true, status_str: "success", messages: [["execution_success", {}]] },
    outputs: {
      "9": {
        audio: [{ filename: "LMStudioWeb_song_00001_.mp3", subfolder: "audio", type: "output" }],
      },
      "10": {
        audios: [{ filename: "alt_00001_.flac", subfolder: "", type: "output", format: "audio/flac" }],
      },
    },
  };
  const parsed = K.parseHistoryEntry(entry);
  assert.equal(parsed.status, "done");
  assert.equal(parsed.images.length, 2);
  assert.equal(parsed.images[0].filename, "LMStudioWeb_song_00001_.mp3");
  assert.equal(parsed.images[0].media, "audio");
  assert.equal(parsed.images[0].mime, "audio/mpeg");
  assert.equal(parsed.images[1].filename, "alt_00001_.flac");
  assert.equal(parsed.images[1].media, "audio");
  assert.equal(parsed.images[1].mime, "audio/flac");
});

test("isSaveAudioNode & bustOutputPrefixes cover all audio save nodes", () => {
  for (const ct of ["SaveAudio", "SaveAudioMP3", "SaveAudioOpus", "SaveAudioFLAC", "SaveAudioWAV", "VHS_AudioCombine", "CustomAudioSaveNode"]) {
    assert.equal(K.isSaveAudioNode({ class_type: ct, inputs: {} }), true, ct);
    assert.equal(K.isSaveOutputNode({ class_type: ct, inputs: {} }), true, ct);
  }
  assert.equal(K.isSaveAudioNode({ class_type: "PreviewAudio", inputs: {} }), false);

  const wf = {
    "9": { class_type: "SaveAudioMP3", inputs: { audio: ["8", 0], filename_prefix: "song" } },
    "10": { class_type: "SaveAudio", inputs: { audio: ["8", 0], filename_prefix: "flac_song" } },
  };
  K.bustOutputPrefixes(wf, "run42");
  assert.equal(wf["9"].inputs.filename_prefix, "song_run42");
  assert.equal(wf["10"].inputs.filename_prefix, "flac_song_run42");
});

test("parseMusicObjectInfo detects ACE-Step and Stable Audio Open and builds Simple workflows", () => {
  const info = {
    CheckpointLoaderSimple: { input: { required: { ckpt_name: [["ace_step_v1_3.5b.safetensors", "stable_audio_open_1.0.safetensors"]] } } },
    KSampler: { input: { required: { sampler_name: [["euler", "dpmpp_2m"]], scheduler: [["simple", "normal"]] } } },
    EmptyAceStepLatentAudio: { input: { required: { seconds: ["FLOAT"], batch_size: ["INT"] } } },
    TextEncodeAceStepAudio: { input: { required: { tags: ["STRING"], lyrics: ["STRING"], lyrics_strength: ["FLOAT"] } } },
    ConditioningZeroOut: { input: { required: { conditioning: ["CONDITIONING"] } } },
    EmptyLatentAudio: { input: { required: { seconds: ["FLOAT"], batch_size: ["INT"] } } },
    ConditioningStableAudio: { input: { required: { seconds_start: ["FLOAT"], seconds_total: ["FLOAT"] } } },
    CLIPTextEncode: { input: { required: { text: ["STRING"] } } },
    VAEDecodeAudio: { input: { required: { samples: ["LATENT"], vae: ["VAE"] } } },
    SaveAudioMP3: { input: { required: { audio: ["AUDIO"], filename_prefix: ["STRING"] } } },
    SaveAudioOpus: { input: { required: { audio: ["AUDIO"], filename_prefix: ["STRING"] } } },
    SaveAudio: { input: { required: { audio: ["AUDIO"], filename_prefix: ["STRING"] } } },
  };

  const mobj = K.parseMusicObjectInfo(info);
  assert.equal(mobj.ready, true);
  assert.equal(mobj.bestEngine, "acestep");
  assert.equal(mobj.bestSave, "SaveAudioMP3");
  assert.deepEqual(mobj.engines.map((e) => e.id), ["acestep", "stableaudio"]);
  assert.deepEqual(mobj.saveNodes, ["SaveAudioMP3", "SaveAudioOpus", "SaveAudio"]);

  // Build ACE-Step workflow with lyrics
  const ace = K.defaultMusicWorkflow({
    engine: "acestep",
    ckpt: "ace_step_v1_3.5b.safetensors",
    positive: "upbeat synthwave pop, 120 bpm, female vocals",
    lyrics: "[verse]\nNeon lights in the rain",
    lyricsStrength: 0.95,
    seconds: 45,
    steps: 40,
    cfg: 4.5,
    seedMode: "fixed",
    seed: 12345,
    saveNode: "SaveAudioOpus",
  }, mobj);
  assert.equal(ace.engine, "acestep");
  assert.equal(ace.saveNode, "SaveAudioOpus");
  assert.equal(ace.seed, 12345);
  assert.equal(ace.workflow["6"].class_type, "TextEncodeAceStepAudio");
  assert.equal(ace.workflow["6"].inputs.tags, "upbeat synthwave pop, 120 bpm, female vocals");
  assert.equal(ace.workflow["6"].inputs.lyrics, "[verse]\nNeon lights in the rain");
  assert.equal(ace.workflow["6"].inputs.lyrics_strength, 0.95);
  assert.equal(ace.workflow["5"].class_type, "EmptyAceStepLatentAudio");
  assert.equal(ace.workflow["5"].inputs.seconds, 45);
  assert.equal(ace.workflow["9"].class_type, "SaveAudioOpus");

  // Build Stable Audio Open workflow
  const sa = K.defaultMusicWorkflow({
    engine: "stableaudio",
    ckpt: "stable_audio_open_1.0.safetensors",
    positive: "warm lo-fi hip hop beat with vinyl crackle",
    negative: "harsh distortion",
    seconds: 30,
    steps: 50,
    cfg: 6,
    seedMode: "fixed",
    seed: 777,
    saveNode: "SaveAudioMP3",
  }, mobj);
  assert.equal(sa.engine, "stableaudio");
  assert.equal(sa.workflow["5"].class_type, "EmptyLatentAudio");
  assert.equal(sa.workflow["12"].class_type, "ConditioningStableAudio");
  assert.equal(sa.workflow["12"].inputs.seconds_total, 30);
  assert.equal(sa.workflow["9"].class_type, "SaveAudioMP3");
});

test("parseMusicObjectInfo reports missing nodes cleanly when ComfyUI lacks audio nodes", () => {
  const mobj = K.parseMusicObjectInfo({ KSampler: { input: { required: {} } } });
  assert.equal(mobj.ready, false);
  assert.ok(mobj.missing.length >= 2);
  assert.throws(() => K.defaultMusicWorkflow({ positive: "rock" }, mobj), /No supported ComfyUI music nodes/);
});

test("Advanced song workflow detection, applyFields, lyrics, duration, LoadAudio, and promptless workflows", () => {
  const wf = {
    "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "ace_step.safetensors" } },
    "2": { class_type: "TextEncodeAceStepAudio", inputs: { clip: ["1", 1], tags: "indie rock", lyrics: "[verse]\nHello", lyrics_strength: 0.99 } },
    "3": { class_type: "ConditioningZeroOut", inputs: { conditioning: ["2", 0] } },
    "4": { class_type: "EmptyAceStepLatentAudio", inputs: { seconds: 60, batch_size: 1 } },
    "5": { class_type: "LoadAudio", inputs: { audio: "ref.wav" } },
    "6": { class_type: "KSampler", inputs: { seed: 42, steps: 50, cfg: 5, sampler_name: "euler", scheduler: "simple", denoise: 1, model: ["1", 0], positive: ["2", 0], negative: ["3", 0], latent_image: ["4", 0] } },
    "7": { class_type: "VAEDecodeAudio", inputs: { samples: ["6", 0], vae: ["1", 2] } },
    "8": { class_type: "SaveAudioMP3", inputs: { audio: ["7", 0], filename_prefix: "song" } },
  };
  const fields = K.detectFields(wf);
  assert.ok(fields.some((f) => f.key === "2.tags" && f.kind === "text" && f.role === "positive"));
  assert.ok(fields.some((f) => f.key === "2.lyrics" && f.kind === "lyrics"));
  assert.ok(fields.some((f) => f.key === "2.lyrics_strength" && f.kind === "lyrics_strength"));
  assert.ok(fields.some((f) => f.key === "4.seconds" && f.kind === "seconds"));
  assert.ok(fields.some((f) => f.key === "5.audio" && f.kind === "audio"));
  assert.equal(K.audioInputs(wf).length, 1);
  assert.equal(K.workflowNeedsPrompt(wf), true);

  const applied = K.applyFields(wf, {
    "2.tags": "chill jazz piano",
    "2.lyrics": "",
    "2.lyrics_strength": 0.5,
    "4.seconds": 90,
    "5.audio": "uploaded_ref.mp3",
  }, { randomizeSeeds: false });
  assert.equal(applied.workflow["2"].inputs.tags, "chill jazz piano");
  assert.equal(applied.workflow["2"].inputs.lyrics, "");
  assert.equal(applied.workflow["2"].inputs.lyrics_strength, 0.5);
  assert.equal(applied.workflow["4"].inputs.seconds, 90);
  assert.equal(applied.workflow["5"].inputs.audio, "uploaded_ref.mp3");

  const sm = K.summarizeWorkflow(applied.workflow);
  assert.equal(sm.positive, "chill jazz piano");
  assert.equal(sm.lyrics, "");
  assert.equal(sm.seconds, 90);
  assert.equal(sm.lyricsStrength, 0.5);

  // Promptless audio workflow (e.g. audio stem / remix / master)
  const promptlessWf = {
    "1": { class_type: "LoadAudio", inputs: { audio: "input.wav" } },
    "2": { class_type: "SaveAudioFLAC", inputs: { audio: ["1", 0], filename_prefix: "master" } },
  };
  assert.equal(K.workflowNeedsPrompt(promptlessWf), false);
});

test("phaseForNode recognizes audio nodes", () => {
  assert.equal(K.phaseForNode("VAEDecodeAudio").kind, "decoding");
  assert.equal(K.phaseForNode("SaveAudioMP3").kind, "saving");
  assert.equal(K.phaseForNode("EmptyAceStepLatentAudio").kind, "prompt");
  assert.equal(K.phaseForNode("LoadAudio").kind, "prompt");
});

// ---------- 2.0.1: ACE-Step 1.5 ----------
const LANGS = ["en", "ja", "zh", "es", "unknown"];
const KEYS = ["C major", "D major", "E major", "C minor", "E minor", "A minor"];
const ace15Nodes = {
  "EmptyAceStep1.5LatentAudio": { input: { required: { seconds: ["FLOAT"], batch_size: ["INT"] } } },
  "TextEncodeAceStepAudio1.5": { input: { required: {
    clip: ["CLIP"], tags: ["STRING"], lyrics: ["STRING"], seed: ["INT"], bpm: ["INT"], duration: ["FLOAT"],
    timesignature: [["2", "3", "4", "6"]], language: ["COMBO", { options: LANGS }], keyscale: [KEYS],
    generate_audio_codes: ["BOOLEAN"], cfg_scale: ["FLOAT"], temperature: ["FLOAT"], top_p: ["FLOAT"], top_k: ["INT"], min_p: ["FLOAT"],
  } } },
  ModelSamplingAuraFlow: { input: { required: { shift: ["FLOAT"] } } },
};
const common = {
  KSampler: { input: { required: { sampler_name: [["euler", "dpmpp_2m"]], scheduler: [["simple", "normal"]] } } },
  ConditioningZeroOut: { input: { required: { conditioning: ["CONDITIONING"] } } },
  VAEDecodeAudio: { input: { required: { samples: ["LATENT"], vae: ["VAE"] } } },
  SaveAudioMP3: { input: { required: {} } }, SaveAudioOpus: { input: { required: {} } }, SaveAudio: { input: { required: {} } },
  LoraLoader: { input: { required: { lora_name: [["ace_style.safetensors"]] } } },
};
const ace10Nodes = {
  EmptyAceStepLatentAudio: { input: { required: { seconds: ["FLOAT"], batch_size: ["INT"] } } },
  TextEncodeAceStepAudio: { input: { required: { tags: ["STRING"], lyrics: ["STRING"], lyrics_strength: ["FLOAT"] } } },
};
const aioInfo = {
  ...common, ...ace10Nodes, ...ace15Nodes,
  CheckpointLoaderSimple: { input: { required: { ckpt_name: [["ace_step_v1_3.5b.safetensors", "ace_step_1.5_turbo_aio.safetensors"]] } } },
};
const splitInfo = {
  ...common, ...ace15Nodes,
  CheckpointLoaderSimple: { input: { required: { ckpt_name: [["sd_xl_base_1.0.safetensors"]] } } },
  UNETLoader: { input: { required: { unet_name: [["acestep_v1.5_xl_turbo_bf16.safetensors"]] } } },
  DualCLIPLoader: { input: { required: { clip_name1: [["qwen_0.6b_ace15.safetensors", "qwen_4b_ace15.safetensors"]], clip_name2: [["qwen_0.6b_ace15.safetensors", "qwen_4b_ace15.safetensors"]], type: [["sdxl", "ace"]] } } },
  VAELoader: { input: { required: { vae_name: [["ace_1.5_vae.safetensors"]] } } },
};

test("ACE-Step 1.5 detection: all-in-one checkpoint", () => {
  const m = K.parseMusicObjectInfo(aioInfo);
  assert.equal(m.ready, true);
  assert.deepEqual(m.engines.map((e) => e.id), ["acestep", "acestep15"]);
  const e = m.engines.find((x) => x.id === "acestep15");
  assert.equal(e.label, "ACE-Step 1.5 (Songs & Lyrics)");
  assert.equal(e.supportsLyrics, true);
  assert.equal(e.hasAio, true);
  assert.equal(e.hasAuraFlow, true);
  assert.equal(e.hasCondZeroOut, true);
  assert.equal(m.ace15.ckpt, "ace_step_1.5_turbo_aio.safetensors");
  assert.deepEqual(m.ace15.timesignatures, ["2", "3", "4", "6"]);
  assert.deepEqual(m.ace15.languages, LANGS);
  assert.deepEqual(m.ace15.keyscales, KEYS);
});

test("ACE-Step 1.5 detection: split files with DualCLIPLoader (no CLIPLoader)", () => {
  const m = K.parseMusicObjectInfo(splitInfo);
  assert.equal(m.ready, true);
  assert.deepEqual(m.engines.map((e) => e.id), ["acestep15"]);
  const e = m.engines[0];
  assert.equal(e.hasSplit, true);
  assert.equal(e.hasDualClip, true);
  assert.equal(m.bestEngine, "acestep15");
  assert.deepEqual(m.clips, ["qwen_0.6b_ace15.safetensors", "qwen_4b_ace15.safetensors"]);
  assert.equal(m.ace15.unet, "acestep_v1.5_xl_turbo_bf16.safetensors");
  assert.equal(m.ace15.clip, "qwen_0.6b_ace15.safetensors");
  assert.equal(m.ace15.clip2, "qwen_4b_ace15.safetensors");
  assert.equal(m.ace15.vae, "ace_1.5_vae.safetensors");
  assert.equal(K.ace15LoaderFor({ loader: "auto" }, m), "split");
});

test("ACE-Step 1.5 is preferred over 1.0 only when 1.5 model files are installed", () => {
  assert.equal(K.parseMusicObjectInfo(aioInfo).bestEngine, "acestep15");
  const only10 = { ...aioInfo, CheckpointLoaderSimple: { input: { required: { ckpt_name: [["ace_step_v1_3.5b.safetensors"]] } } } };
  const m = K.parseMusicObjectInfo(only10);
  assert.ok(m.engines.some((e) => e.id === "acestep15"), "1.5 engine still selectable");
  assert.equal(m.bestEngine, "acestep");
  const no15Nodes = { ...aioInfo }; delete no15Nodes["EmptyAceStep1.5LatentAudio"];
  assert.equal(K.parseMusicObjectInfo(no15Nodes).engines.some((e) => e.id === "acestep15"), false);
  // 1.0 still builds as before
  const wf = K.defaultMusicWorkflow({ engine: "acestep", ckpt: "ace_step_v1_3.5b.safetensors" }, m).workflow;
  assert.equal(wf["6"].class_type, "TextEncodeAceStepAudio");
  assert.equal(wf["5"].class_type, "EmptyAceStepLatentAudio");
});

test("defaultMusicWorkflow acestep15: all-in-one checkpoint + AuraFlow + ConditioningZeroOut", () => {
  const m = K.parseMusicObjectInfo(aioInfo);
  const p = K.sanitizeMusicParams({ engine: "acestep15", ckpt: "ace_step_1.5_turbo_aio.safetensors", positive: "neo-soul", lyrics: "[verse]\nhello", seconds: 60, bpm: 95, keyscale: "A minor", language: "ja", seedMode: "fixed", seed: 31 }, m).params;
  const r = K.defaultMusicWorkflow(p, m);
  const wf = r.workflow;
  assert.equal(r.engine, "acestep15");
  assert.equal(r.loader, "ckpt");
  assert.equal(wf["4"].class_type, "CheckpointLoaderSimple");
  assert.equal(wf["4"].inputs.ckpt_name, "ace_step_1.5_turbo_aio.safetensors");
  assert.equal(wf["13"].class_type, "ModelSamplingAuraFlow");
  assert.equal(wf["13"].inputs.shift, 3);
  assert.deepEqual(wf["13"].inputs.model, ["4", 0]);
  assert.deepEqual(wf["3"].inputs.model, ["13", 0]);
  const enc = wf["6"];
  assert.equal(enc.class_type, "TextEncodeAceStepAudio1.5");
  assert.deepEqual(enc.inputs, { clip: ["4", 1], tags: "neo-soul", lyrics: "[verse]\nhello", seed: 31, bpm: 95, duration: 60, timesignature: "4", language: "ja", keyscale: "A minor", generate_audio_codes: true, cfg_scale: 2, temperature: 0.85, top_p: 0.9, top_k: 0, min_p: 0 });
  assert.equal(wf["7"].class_type, "ConditioningZeroOut");
  assert.equal(wf["5"].class_type, "EmptyAceStep1.5LatentAudio");
  assert.equal(wf["5"].inputs.seconds, 60);
  assert.equal(wf["8"].class_type, "VAEDecodeAudio");
  assert.deepEqual(wf["8"].inputs.vae, ["4", 2]);
  assert.equal(wf["9"].class_type, "SaveAudioMP3");
  // auto picks the AIO checkpoint when nothing is selected explicitly
  assert.equal(K.ace15LoaderFor({ loader: "auto", ckpt: "ace_step_1.5_turbo_aio.safetensors" }, m), "ckpt");
});

test("defaultMusicWorkflow acestep15: split UNET + DualCLIPLoader + VAE, LoRA chain, negative prompt, 600 kbps Opus", () => {
  const m = K.parseMusicObjectInfo(splitInfo);
  const p = K.sanitizeMusicParams({ engine: "acestep15", loader: "split", unet: m.ace15.unet, clip: m.ace15.clip, clip2: m.ace15.clip2, vae: m.ace15.vae, negative: "low quality", generateAudioCodes: false, saveNode: "auto", loras: [{ name: "ace_style.safetensors", strength: 0.8 }] }, m).params;
  const r = K.defaultMusicWorkflow({ ...p, saveNode: "auto" }, m, { ultra: true });
  const wf = r.workflow;
  assert.equal(r.loader, "split");
  assert.equal(wf["4"].class_type, "UNETLoader");
  assert.equal(wf["10"].class_type, "DualCLIPLoader");
  assert.deepEqual(wf["10"].inputs, { clip_name1: "qwen_0.6b_ace15.safetensors", clip_name2: "qwen_4b_ace15.safetensors", type: "ace" });
  assert.equal(wf["11"].class_type, "VAELoader");
  assert.equal(wf["20"].class_type, "LoraLoader");
  assert.deepEqual(wf["20"].inputs.model, ["4", 0]);
  assert.deepEqual(wf["20"].inputs.clip, ["10", 0]);
  assert.deepEqual(wf["13"].inputs.model, ["20", 0]);
  assert.deepEqual(wf["6"].inputs.clip, ["20", 1]);
  assert.equal(wf["6"].inputs.generate_audio_codes, false);
  assert.equal(wf["7"].class_type, "TextEncodeAceStepAudio1.5");
  assert.equal(wf["7"].inputs.tags, "low quality");
  assert.equal(wf["7"].inputs.generate_audio_codes, false);
  assert.deepEqual(wf["8"].inputs.vae, ["11", 0]);
  assert.equal(r.saveNode, "SaveAudioOpus");
  assert.equal(wf["9"].class_type, "SaveAudioOpus");
  // explicit MP3 choice is kept even in 600 kbps mode
  assert.equal(K.defaultMusicWorkflow({ ...p, saveNode: "SaveAudioMP3" }, m, { ultra: true }).workflow["9"].class_type, "SaveAudioMP3");
});

test("defaultMusicWorkflow acestep15: falls back to single CLIPLoader and skips AuraFlow when absent; only schema inputs are sent", () => {
  const info = { ...splitInfo, CLIPLoader: { input: { required: { clip_name: [["qwen_1.7b_ace15.safetensors"]] } } } };
  delete info.DualCLIPLoader; delete info.ModelSamplingAuraFlow; delete info.ConditioningZeroOut;
  info["TextEncodeAceStepAudio1.5"] = { input: { required: { clip: ["CLIP"], tags: ["STRING"], lyrics: ["STRING"], seed: ["INT"], bpm: ["INT"], duration: ["FLOAT"], timesignature: [["2", "3", "4", "6"]], language: [["en"]], keyscale: [["E minor"]] } } };
  const m = K.parseMusicObjectInfo(info);
  const wf = K.defaultMusicWorkflow({ engine: "acestep15", loader: "split", unet: m.ace15.unet, clip: "qwen_1.7b_ace15.safetensors", vae: m.ace15.vae }, m).workflow;
  assert.equal(wf["10"].class_type, "CLIPLoader");
  assert.equal(wf["10"].inputs.type, "ace");
  assert.equal(wf["13"], undefined);
  assert.deepEqual(wf["3"].inputs.model, ["4", 0]);
  assert.equal(wf["7"].class_type, "TextEncodeAceStepAudio1.5");
  assert.equal("generate_audio_codes" in wf["6"].inputs, false);
  assert.equal("cfg_scale" in wf["6"].inputs, false);
  assert.equal(wf["6"].inputs.bpm, 120);
});

test("sanitizeMusicParams & Reuse settings keep ACE-Step 1.5 fields", () => {
  const m = K.parseMusicObjectInfo({ ...aioInfo, ...splitInfo, CheckpointLoaderSimple: aioInfo.CheckpointLoaderSimple });
  const s = K.sanitizeMusicParams({ engine: "acestep15", loader: "split", bpm: 999, timesignature: "7", language: "xx", keyscale: "H major", generateAudioCodes: false, clip2: "qwen_4b_ace15.safetensors" }, m).params;
  assert.equal(s.engine, "acestep15");
  assert.equal(s.loader, "split");
  assert.equal(s.bpm, 300);
  assert.equal(s.timesignature, "4");
  assert.equal(s.language, "en");
  assert.equal(s.keyscale, "E minor");
  assert.equal(s.generateAudioCodes, false);
  assert.equal(s.clip2, "qwen_4b_ace15.safetensors");
  // Reuse settings: a saved song's params are re-sanitized with the current settings as fallback.
  const saved = { mode: "simple", media: "music", engine: "acestep15", loader: "ckpt", ckpt: "ace_step_1.5_turbo_aio.safetensors", bpm: 140, timesignature: "3", language: "es", keyscale: "C minor", generateAudioCodes: true, clip2: "qwen_4b_ace15.safetensors", seed: 9 };
  const re = K.sanitizeMusicParams({ ...saved, seed: saved.seed, seedMode: "fixed" }, m, { ...K.DEFAULT_MUSIC_PARAMS, bpm: 100 }).params;
  assert.equal(re.engine, "acestep15");
  assert.equal(re.loader, "ckpt");
  assert.equal(re.bpm, 140);
  assert.equal(re.timesignature, "3");
  assert.equal(re.language, "es");
  assert.equal(re.keyscale, "C minor");
  assert.equal(re.generateAudioCodes, true);
  assert.equal(re.seedMode, "fixed");
  // missing fields fall back to current settings
  assert.equal(K.sanitizeMusicParams({ engine: "acestep15" }, m, { ...K.DEFAULT_MUSIC_PARAMS, bpm: 100 }).params.bpm, 100);
  // defaults
  const d = K.sanitizeMusicParams({}, null).params;
  assert.equal(d.bpm, 120); assert.equal(d.timesignature, "4"); assert.equal(d.keyscale, "E minor"); assert.equal(d.generateAudioCodes, true);
});

test("phaseForNode & detectFields handle ACE-Step 1.5 nodes (Advanced mode)", () => {
  assert.equal(K.phaseForNode("EmptyAceStep1.5LatentAudio").label, "Preparing audio latent");
  assert.equal(K.phaseForNode("TextEncodeAceStepAudio1.5").label, "Encoding song prompt & lyrics");
  const wf = K.defaultMusicWorkflow({ engine: "acestep15", ckpt: "ace_step_1.5_turbo_aio.safetensors", positive: "pop", lyrics: "la", bpm: 128 }, K.parseMusicObjectInfo(aioInfo)).workflow;
  const f = K.detectFields(wf);
  assert.ok(f.some((x) => x.kind === "lyrics" && x.value === "la"));
  assert.ok(f.some((x) => x.kind === "bpm" && x.value === 128));
  assert.ok(f.some((x) => x.role === "positive" && x.input === "tags"));
  assert.ok(f.some((x) => x.kind === "seconds"));
});

// ---------- 2.0.2: ACE-Step 1.5 High-Noise + Low-Noise (2-stage) ----------
const ksa = { KSamplerAdvanced: { input: { required: {} } } };
const dualSplitInfo = {
  ...splitInfo, ...ksa,
  UNETLoader: { input: { required: { unet_name: [["acestep_v1.5_low_noise.safetensors", "acestep_v1.5_turbo.safetensors", "acestep_v1.5_high_noise.safetensors"]] } } },
};
const dualAioInfo = {
  ...aioInfo, ...ksa,
  CheckpointLoaderSimple: { input: { required: { ckpt_name: [["ace_step_v1_3.5b.safetensors", "ace_step_1.5_low_noise_aio.safetensors", "ace_step_1.5_turbo_aio.safetensors", "ace_step_1.5_high_noise_aio.safetensors"]] } } },
};

test("ACE-Step 1.5 auto-pairs High-Noise + Low-Noise UNETs and checkpoints", () => {
  const s = K.parseMusicObjectInfo(dualSplitInfo);
  assert.equal(s.hasKSamplerAdvanced, true);
  assert.equal(s.canDualStage, true);
  assert.equal(s.ace15.unet, "acestep_v1.5_high_noise.safetensors");
  assert.equal(s.ace15.unetLow, "acestep_v1.5_low_noise.safetensors");
  assert.equal(s.ace15.hasHighLowPair, true);
  const a = K.parseMusicObjectInfo(dualAioInfo);
  assert.equal(a.canDualStage, true);
  assert.equal(a.ace15.ckpt, "ace_step_1.5_high_noise_aio.safetensors");
  assert.equal(a.ace15.ckptLow, "ace_step_1.5_low_noise_aio.safetensors");
  assert.equal(a.ace15.hasHighLowPair, true);
  // single-model installs: no pair, and no KSamplerAdvanced -> no 2-stage
  const one = K.parseMusicObjectInfo({ ...splitInfo, ...ksa });
  assert.equal(one.ace15.hasHighLowPair, false);
  assert.equal(one.ace15.unetLow, "");
  assert.equal(K.parseMusicObjectInfo(splitInfo).hasKSamplerAdvanced, false);
  assert.equal(K.parseMusicObjectInfo(splitInfo).canDualStage, false);
  assert.equal(K.parseMusicObjectInfo({ ...dualSplitInfo, KSamplerAdvanced: undefined }).canDualStage, false);
});

test("sanitizeMusicParams: dualStage auto-enables only when unset and a pair exists; low models, splitStep, cfgLow", () => {
  const s = K.parseMusicObjectInfo(dualSplitInfo);
  const a = K.parseMusicObjectInfo(dualAioInfo);
  assert.equal(K.DEFAULT_MUSIC_PARAMS.dualStage, false);
  // unset -> auto on with a pair
  let p = K.sanitizeMusicParams({ engine: "acestep15", loader: "split" }, s).params;
  assert.equal(p.dualStage, true);
  assert.equal(p.unetLow, "acestep_v1.5_low_noise.safetensors");
  p = K.sanitizeMusicParams({ engine: "acestep15", loader: "ckpt" }, a).params;
  assert.equal(p.dualStage, true);
  assert.equal(p.ckptLow, "ace_step_1.5_low_noise_aio.safetensors");
  // explicit false stays off
  assert.equal(K.sanitizeMusicParams({ engine: "acestep15", dualStage: false }, s).params.dualStage, false);
  assert.equal(K.sanitizeMusicParams({ engine: "acestep15", dualStage: true }, s).params.dualStage, true);
  // single model: off
  const one = K.parseMusicObjectInfo({ ...splitInfo, ...ksa });
  const o = K.sanitizeMusicParams({ engine: "acestep15" }, one).params;
  assert.equal(o.dualStage, false); assert.equal(o.unetLow, ""); assert.equal(o.ckptLow, "");
  // other engines never auto-enable
  assert.equal(K.sanitizeMusicParams({ engine: "acestep" }, a).params.dualStage, false);
  // invalid low model falls back to the auto pair
  assert.equal(K.sanitizeMusicParams({ engine: "acestep15", dualStage: true, unetLow: "gone.safetensors" }, s).params.unetLow, "acestep_v1.5_low_noise.safetensors");
  assert.equal(K.sanitizeMusicParams({ engine: "acestep15", dualStage: true, unetLow: "acestep_v1.5_turbo.safetensors" }, s).params.unetLow, "acestep_v1.5_turbo.safetensors");
  // splitStep / cfgLow clamping
  const c = (x) => K.sanitizeMusicParams({ engine: "acestep15", steps: 8, ...x }, s).params;
  assert.equal(c({}).splitStep, 0);
  assert.equal(c({ splitStep: 99 }).splitStep, 7);
  assert.equal(c({ splitStep: -3 }).splitStep, 0);
  assert.equal(c({ cfgLow: 0.01 }).cfgLow, 0.1);
  assert.equal(c({ cfgLow: 50 }).cfgLow, 30);
  assert.equal(c({ cfgLow: 0 }).cfgLow, 0);
  assert.equal(K.musicDualSplitStep(8, 0), 4);
  assert.equal(K.musicDualSplitStep(7, 0), 4);
  assert.equal(K.musicDualSplitStep(8, 3), 3);
  // Reuse settings: saved 2-stage song restored over current settings
  const saved = { mode: "simple", media: "music", engine: "acestep15", loader: "split", dualStage: true, unet: "acestep_v1.5_high_noise.safetensors", unetLow: "acestep_v1.5_low_noise.safetensors", splitStep: 3, cfgLow: 1.5, seed: 5 };
  const re = K.sanitizeMusicParams({ ...saved, seedMode: "fixed" }, s, { ...K.DEFAULT_MUSIC_PARAMS, dualStage: false }).params;
  assert.equal(re.dualStage, true); assert.equal(re.unetLow, saved.unetLow); assert.equal(re.splitStep, 3); assert.equal(re.cfgLow, 1.5);
  const savedOff = { ...saved, dualStage: false };
  assert.equal(K.sanitizeMusicParams({ ...savedOff, seedMode: "fixed" }, s, K.DEFAULT_MUSIC_PARAMS).params.dualStage, false);
  const savedAio = { mode: "simple", media: "music", engine: "acestep15", loader: "ckpt", dualStage: true, ckpt: a.ace15.ckpt, ckptLow: a.ace15.ckptLow, splitStep: 0, cfgLow: 0 };
  const ra = K.sanitizeMusicParams({ ...savedAio, seedMode: "fixed" }, a, K.DEFAULT_MUSIC_PARAMS).params;
  assert.equal(ra.dualStage, true); assert.equal(ra.ckptLow, a.ace15.ckptLow); assert.equal(ra.loader, "ckpt");
});

test("defaultMusicWorkflow acestep15 2-stage: split UNETs", () => {
  const m = K.parseMusicObjectInfo(dualSplitInfo);
  const p = K.sanitizeMusicParams({ engine: "acestep15", loader: "split", dualStage: true, unet: m.ace15.unet, clip: m.ace15.clip, clip2: m.ace15.clip2, vae: m.ace15.vae, steps: 8, cfg: 1, seedMode: "fixed", seed: 7, loras: [{ name: "ace_style.safetensors", strength: 0.8 }] }, m).params;
  const r = K.defaultMusicWorkflow(p, m);
  const wf = r.workflow;
  assert.equal(r.dualStage, true);
  assert.equal(r.splitStep, 4);
  assert.equal(r.loader, "split");
  assert.equal(wf["4"].class_type, "UNETLoader");
  assert.equal(wf["4"].inputs.unet_name, "acestep_v1.5_high_noise.safetensors");
  assert.equal(wf["14"].class_type, "UNETLoader");
  assert.equal(wf["14"].inputs.unet_name, "acestep_v1.5_low_noise.safetensors");
  assert.equal(wf["10"].class_type, "DualCLIPLoader");
  assert.equal(wf["11"].class_type, "VAELoader");
  assert.equal(wf["20"].class_type, "LoraLoader");
  assert.deepEqual(wf["20"].inputs.model, ["4", 0]);
  assert.deepEqual(wf["20"].inputs.clip, ["10", 0]);
  assert.equal(wf["40"].class_type, "LoraLoader");
  assert.deepEqual(wf["40"].inputs.model, ["14", 0]);
  assert.equal(wf["40"].inputs.strength_clip, 0);
  assert.equal(wf["13"].class_type, "ModelSamplingAuraFlow");
  assert.deepEqual(wf["13"].inputs.model, ["20", 0]);
  assert.equal(wf["18"].class_type, "ModelSamplingAuraFlow");
  assert.deepEqual(wf["18"].inputs.model, ["40", 0]);
  assert.equal(wf["18"].inputs.shift, 3);
  assert.deepEqual(wf["6"].inputs.clip, ["20", 1]);
  assert.equal(wf["7"].class_type, "ConditioningZeroOut");
  assert.equal(wf["5"].class_type, "EmptyAceStep1.5LatentAudio");
  const h = wf["3"], l = wf["17"];
  assert.equal(h.class_type, "KSamplerAdvanced"); assert.equal(h._meta.title, "High-Noise pass");
  assert.deepEqual(h.inputs, { model: ["13", 0], add_noise: "enable", noise_seed: 7, steps: 8, cfg: 1, sampler_name: "euler", scheduler: "simple", positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0], start_at_step: 0, end_at_step: 4, return_with_leftover_noise: "enable" });
  assert.equal(l.class_type, "KSamplerAdvanced"); assert.equal(l._meta.title, "Low-Noise pass");
  assert.deepEqual(l.inputs, { model: ["18", 0], add_noise: "disable", noise_seed: 7, steps: 8, cfg: 1, sampler_name: "euler", scheduler: "simple", positive: ["6", 0], negative: ["7", 0], latent_image: ["3", 0], start_at_step: 4, end_at_step: 10000, return_with_leftover_noise: "disable" });
  assert.equal(wf["8"].class_type, "VAEDecodeAudio");
  assert.deepEqual(wf["8"].inputs, { samples: ["17", 0], vae: ["11", 0] });
  assert.deepEqual(wf["9"].inputs.audio, ["8", 0]);
  assert.equal(Object.values(wf).some((n) => n.class_type === "KSampler"), false);
  // custom split + Low-Noise CFG; odd step count auto split = ceil
  const r2 = K.defaultMusicWorkflow({ ...p, splitStep: 2, cfgLow: 2.5, steps: 7 }, m);
  assert.equal(r2.splitStep, 2);
  assert.equal(r2.workflow["3"].inputs.end_at_step, 2);
  assert.equal(r2.workflow["17"].inputs.start_at_step, 2);
  assert.equal(r2.workflow["17"].inputs.cfg, 2.5);
  assert.equal(K.defaultMusicWorkflow({ ...p, steps: 7 }, m).splitStep, 4);
  // auto-enabled pair builds without explicit low model after sanitize
  const auto = K.sanitizeMusicParams({ engine: "acestep15", loader: "split", unet: m.ace15.unet, clip: m.ace15.clip, vae: m.ace15.vae }, m).params;
  assert.equal(K.defaultMusicWorkflow(auto, m).workflow["14"].inputs.unet_name, "acestep_v1.5_low_noise.safetensors");
  // missing KSamplerAdvanced / missing low model -> clear errors
  assert.throws(() => K.defaultMusicWorkflow(p, { ...m, hasKSamplerAdvanced: false }), /KSamplerAdvanced/);
  assert.throws(() => K.defaultMusicWorkflow({ ...p, unetLow: "" }, m), /Low-Noise/);
  // dualStage off keeps the single KSampler graph
  const single = K.defaultMusicWorkflow({ ...p, dualStage: false }, m);
  assert.equal(single.workflow["3"].class_type, "KSampler");
  assert.equal(single.dualStage, undefined);
});

test("defaultMusicWorkflow acestep15 2-stage: all-in-one checkpoints", () => {
  const m = K.parseMusicObjectInfo({ ...dualAioInfo, LoraLoaderModelOnly: { input: { required: { lora_name: [["ace_style.safetensors"]] } } } });
  const p = K.sanitizeMusicParams({ engine: "acestep15", loader: "ckpt", steps: 10, cfg: 2, seedMode: "fixed", seed: 3, cfgLow: 1, loras: [{ name: "ace_style.safetensors", strength: 0.7 }] }, m).params;
  assert.equal(p.dualStage, true);
  const r = K.defaultMusicWorkflow(p, m);
  const wf = r.workflow;
  assert.equal(r.loader, "ckpt");
  assert.equal(r.dualStage, true);
  assert.equal(r.splitStep, 5);
  assert.equal(wf["4"].class_type, "CheckpointLoaderSimple");
  assert.equal(wf["4"].inputs.ckpt_name, "ace_step_1.5_high_noise_aio.safetensors");
  assert.equal(wf["14"].class_type, "CheckpointLoaderSimple");
  assert.equal(wf["14"].inputs.ckpt_name, "ace_step_1.5_low_noise_aio.safetensors");
  assert.equal(wf["10"], undefined);
  assert.equal(wf["20"].class_type, "LoraLoader");
  assert.deepEqual(wf["20"].inputs.clip, ["4", 1]);
  assert.equal(wf["40"].class_type, "LoraLoaderModelOnly");
  assert.deepEqual(wf["40"].inputs.model, ["14", 0]);
  assert.deepEqual(wf["13"].inputs.model, ["20", 0]);
  assert.deepEqual(wf["18"].inputs.model, ["40", 0]);
  assert.deepEqual(wf["6"].inputs.clip, ["20", 1]);
  assert.deepEqual(wf["3"].inputs.model, ["13", 0]);
  assert.deepEqual(wf["17"].inputs.model, ["18", 0]);
  assert.equal(wf["3"].inputs.end_at_step, 5);
  assert.equal(wf["17"].inputs.cfg, 1);
  assert.deepEqual(wf["8"].inputs, { samples: ["17", 0], vae: ["4", 2] });
  assert.throws(() => K.defaultMusicWorkflow({ ...p, ckptLow: "" }, m), /Low-Noise/);
});
