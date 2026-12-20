import test from "node:test";
import assert from "node:assert/strict";
import * as K from "../comfy-core.js";

test("video & animated output classification and MIME inference", () => {
  assert.equal(K.isVideoOutput({ filename: "clip_0001.mp4" }), true);
  assert.equal(K.isVideoOutput({ filename: "clip_0001.webm" }), true);
  assert.equal(K.isVideoOutput({ filename: "clip_0001.mov" }), true);
  assert.equal(K.isVideoOutput({ filename: "clip_0001.mkv" }), true);
  assert.equal(K.isVideoOutput({ vault: "abc", mime: "video/mp4" }), true);
  assert.equal(K.isVideoOutput({ filename: "out.bin", format: "video/h264-mp4" }), true);
  assert.equal(K.isVideoOutput({ filename: "anim.gif" }), false);
  assert.equal(K.isVideoOutput({ filename: "pic.png" }), false);

  assert.equal(K.isAnimatedOutput({ filename: "anim.gif" }), true);
  assert.equal(K.isAnimatedOutput({ filename: "anim.webp" }), true);
  assert.equal(K.isAnimatedOutput({ filename: "anim.apng" }), true);
  assert.equal(K.isAnimatedOutput({ filename: "pic.png" }), false);

  assert.equal(K.mediaKind({ filename: "clip.mp4" }), "video");
  assert.equal(K.mediaKind({ filename: "anim.gif" }), "animated");
  assert.equal(K.mediaKind({ filename: "pic.png" }), "image");
  assert.equal(K.mimeForOutput({ filename: "x.mp4" }), "video/mp4");
  assert.equal(K.mimeForOutput({ filename: "x.webm" }), "video/webm");
  assert.equal(K.mimeForOutput({ format: "video/h264-mp4" }), "video/mp4");
});

test("video save node detection and repeat-run filename_prefix cache-busting", () => {
  for (const ct of ["SaveVideo", "SaveWEBM", "SaveAnimatedWEBP", "SaveAnimatedPNG", "VHS_VideoCombine"]) {
    assert.equal(K.isSaveVideoNode({ class_type: ct }), true, ct);
    assert.equal(K.isSaveOutputNode({ class_type: ct }), true, ct);
  }
  assert.equal(K.isSaveVideoNode({ class_type: "SaveImage" }), false);
  assert.equal(K.isSaveOutputNode({ class_type: "SaveImage" }), true);
  assert.equal(K.isSaveOutputNode({ class_type: "SaveImageAdvanced" }), true);
  assert.equal(K.isSaveOutputNode({ class_type: "PreviewImage" }), false);

  const wf = {
    "1": { class_type: "SaveVideo", inputs: { filename_prefix: "WanVid" } },
    "2": { class_type: "VHS_VideoCombine", inputs: { filename_prefix: "VHS_out" } },
    "3": { class_type: "SaveWEBM", inputs: { filename_prefix: "WebmOut" } },
    "4": { class_type: "SaveAnimatedWEBP", inputs: { filename_prefix: "WebpOut" } },
    "5": { class_type: "PreviewImage", inputs: { filename_prefix: "KeepMe" } },
  };
  K.bustOutputPrefixes(wf, "run42");
  assert.equal(wf["1"].inputs.filename_prefix, "WanVid_run42");
  assert.equal(wf["2"].inputs.filename_prefix, "VHS_out_run42");
  assert.equal(wf["3"].inputs.filename_prefix, "WebmOut_run42");
  assert.equal(wf["4"].inputs.filename_prefix, "WebpOut_run42");
  assert.equal(wf["5"].inputs.filename_prefix, "KeepMe");
});

test("parseHistoryEntry extracts videos, gifs, and images without duplicates", () => {
  const h = {
    status: { completed: true, status_str: "success", messages: [["execution_success", {}]] },
    outputs: {
      "90": {
        videos: [{ filename: "wan_001.mp4", subfolder: "", type: "output", format: "video/h264-mp4" }],
        gifs: [
          { filename: "wan_001.mp4", subfolder: "", type: "output", format: "video/h264-mp4" },
          { filename: "preview_001.webp", subfolder: "anim", type: "output" },
        ],
      },
      "91": {
        images: [{ filename: "loop_001.webm", subfolder: "", type: "output" }],
      },
    },
  };
  const r = K.parseHistoryEntry(h);
  assert.equal(r.status, "done");
  assert.equal(r.images.length, 3);
  assert.equal(r.images[0].filename, "wan_001.mp4");
  assert.equal(r.images[0].mime, "video/mp4");
  assert.equal(r.images[0].media, "video");
  assert.equal(r.images[1].filename, "preview_001.webp");
  assert.equal(r.images[1].media, "animated");
  assert.equal(r.images[2].filename, "loop_001.webm");
  assert.equal(r.images[2].mime, "video/webm");
  assert.equal(r.images[2].media, "video");
});

test("detectFields, applyFields, and summarizeWorkflow expose frames, fps, width, height, and I2V LoadImage", () => {
  const wf = {
    "1": { class_type: "UNETLoader", inputs: { unet_name: "wan2.1.safetensors", weight_dtype: "default" } },
    "2": { class_type: "CLIPTextEncode", inputs: { text: "ocean waves at sunset", clip: ["10", 0] }, _meta: { title: "Positive" } },
    "3": { class_type: "CLIPTextEncode", inputs: { text: "blurry", clip: ["10", 0] }, _meta: { title: "Negative" } },
    "4": { class_type: "LoadImage", inputs: {}, _meta: { title: "Start Frame" } },
    "5": { class_type: "WanImageToVideo", inputs: { positive: ["2", 0], negative: ["3", 0], start_image: ["4", 0], width: 832, height: 480, length: 49, batch_size: 1 }, _meta: { title: "Wan I2V" } },
    "6": { class_type: "KSampler", inputs: { seed: 123, steps: 20, cfg: 6, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["1", 0], positive: ["5", 0], negative: ["5", 1], latent_image: ["5", 2] } },
    "7": { class_type: "VHS_VideoCombine", inputs: { images: ["8", 0], frame_rate: 16, filename_prefix: "Wan", format: "video/h264-mp4" }, _meta: { title: "VHS Combine" } },
  };
  const fields = K.detectFields(wf);
  assert.ok(fields.some((f) => f.kind === "frames" && f.key === "5.length" && f.value === 49));
  assert.ok(fields.some((f) => f.kind === "fps" && f.key === "7.frame_rate" && f.value === 16));
  assert.ok(fields.some((f) => f.kind === "width" && f.key === "5.width" && f.value === 832));
  assert.ok(fields.some((f) => f.kind === "height" && f.key === "5.height" && f.value === 480));
  assert.equal(K.imageInputs(wf).length, 1);
  assert.equal(K.emptyImageInputs(wf).length, 1);

  const applied = K.applyFields(wf, { "5.length": 65, "7.frame_rate": 24, "4.image": "start.png" }, { randomizeSeeds: false });
  assert.equal(applied.workflow["5"].inputs.length, 65);
  assert.equal(applied.workflow["7"].inputs.frame_rate, 24);
  assert.equal(applied.workflow["4"].inputs.image, "start.png");
  assert.equal(K.emptyImageInputs(applied.workflow).length, 0);

  const sm = K.summarizeWorkflow(applied.workflow);
  assert.equal(sm.frames, 65);
  assert.equal(sm.fps, 24);
  assert.equal(sm.width, 832);
  assert.equal(sm.height, 480);
});

test("promptless video workflow (I2V / SVD / interpolation) does not require a prompt", () => {
  const svdWf = {
    "1": { class_type: "ImageOnlyCheckpointLoader", inputs: { ckpt_name: "svd_xt.safetensors" } },
    "2": { class_type: "LoadImage", inputs: { image: "hero.png" } },
    "3": { class_type: "SVD_img2vid_Conditioning", inputs: { clip_vision: ["1", 1], init_image: ["2", 0], vae: ["1", 2], width: 1024, height: 576, video_frames: 25, fps: 8 } },
    "4": { class_type: "KSampler", inputs: { seed: 7, steps: 20, cfg: 2.5, sampler_name: "euler", scheduler: "karras", denoise: 1, model: ["1", 0], positive: ["3", 0], negative: ["3", 1], latent_image: ["3", 2] } },
    "5": { class_type: "SaveVideo", inputs: { video: ["6", 0], filename_prefix: "SVD" } },
  };
  assert.equal(K.workflowNeedsPrompt(svdWf), false);
  const fields = K.detectFields(svdWf);
  assert.ok(fields.some((f) => f.kind === "frames" && f.key === "3.video_frames" && f.value === 25));
  assert.ok(fields.some((f) => f.kind === "fps" && f.key === "3.fps" && f.value === 8));
});

test("parseVideoObjectInfo and defaultVideoWorkflow detect engines, save nodes, and missing requirements", () => {
  // Missing everything
  const emptyCap = K.parseVideoObjectInfo({});
  assert.equal(emptyCap.ready, false);
  assert.equal(emptyCap.missing.length, 2);

  // Wan + VHS_VideoCombine
  const wanInfo = {
    UNETLoader: { input: { required: { unet_name: [["wan2.1_t2v.safetensors"]] } } },
    CLIPLoader: { input: { required: { clip_name: [["umt5_xxl.safetensors"]] } } },
    VAELoader: { input: { required: { vae_name: [["wan_vae.safetensors"]] } } },
    EmptyHunyuanLatentVideo: { input: { required: {} } },
    WanImageToVideo: { input: { required: {} } },
    VHS_VideoCombine: { input: { required: {} } },
    KSampler: { input: { required: { sampler_name: [["euler", "uni_pc"]], scheduler: [["normal", "simple"]] } } },
  };
  const cap = K.parseVideoObjectInfo(wanInfo);
  assert.equal(cap.ready, true);
  assert.equal(cap.bestEngine, "wan");
  assert.equal(cap.bestSave, "VHS_VideoCombine");
  assert.equal(cap.hasI2V, true);

  const built = K.defaultVideoWorkflow({ positive: "a fox running in snow", unet: "wan2.1_t2v.safetensors", clip: "umt5_xxl.safetensors", vae: "wan_vae.safetensors", width: 832, height: 480, frames: 33, fps: 16, seed: 42 }, cap);
  assert.equal(built.engine, "wan");
  assert.equal(built.saveNode, "VHS_VideoCombine");
  assert.equal(built.seed, 42);
  assert.equal(built.workflow["5"].inputs.length, 33);
  assert.equal(built.workflow["90"].class_type, "VHS_VideoCombine");
  assert.equal(built.workflow["90"].inputs.frame_rate, 16);

  // Sanitize video params clamps bounds
  const san = K.sanitizeVideoParams({ width: 99999, height: 10, frames: 5000, fps: 0, steps: -5, seed: "abc" }, cap);
  assert.equal(san.params.width, 4096);
  assert.equal(san.params.height, 64);
  assert.equal(san.params.frames, 1024);
  assert.equal(san.params.fps, 1);
  assert.equal(san.params.steps, 1);
  assert.equal(san.params.seedMode, "random");
});
