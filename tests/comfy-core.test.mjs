// Unit tests for comfy-core.js (the site's ComfyUI workflow logic).  node tests/comfy-core.test.mjs
import fs from "node:fs";
import * as K from "../comfy-core.js";
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const api = JSON.parse(fs.readFileSync(new URL("./fixtures/workflow-api.json", import.meta.url)));
const ui = JSON.parse(fs.readFileSync(new URL("./fixtures/workflow-ui.json", import.meta.url)));
// bundled workflow
const t2i = K.defaultWorkflow({ positive: "a fox", ckpt: "m.safetensors", steps: 12, width: 512, height: 768, batch: 2, seed: 42, loras: [{ name: "a.safetensors", strength: 0.8 }, { name: "b.safetensors", strength: 0.5 }] });
const N = (wf, ct) => Object.entries(wf).filter(([, n]) => n.class_type === ct);
ok(t2i.seed === 42 && N(t2i.workflow, "KSampler")[0][1].inputs.seed === 42, "fixed seed kept");
ok(N(t2i.workflow, "EmptyLatentImage")[0][1].inputs.batch_size === 2 && N(t2i.workflow, "EmptyLatentImage")[0][1].inputs.width === 512, "size + batch");
const loras = N(t2i.workflow, "LoraLoader");
ok(loras.length === 2 && loras[1][1].inputs.model[0] === loras[0][0] && t2i.workflow["3"].inputs.model[0] === loras[1][0] && t2i.workflow["6"].inputs.clip[0] === loras[1][0], "LoRA chain wired into sampler + CLIP");
const rnd = K.defaultWorkflow({ positive: "x", ckpt: "m", seed: -1 });
ok(rnd.seed >= 0 && rnd.seed < K.MAX_SEED, "random seed when -1");
const i2i = K.defaultWorkflow({ positive: "x", ckpt: "m", init: { name: "in.png", subfolder: "" }, denoise: 0.6, batch: 3 });
ok(K.usesImg2img(i2i.workflow) && i2i.workflow["3"].inputs.denoise === 0.6 && N(i2i.workflow, "RepeatLatentBatch").length === 1 && !N(i2i.workflow, "EmptyLatentImage").length, "img2img: LoadImage → VAEEncode → RepeatLatentBatch, denoise");
// imported workflows
ok(K.isApiWorkflow(api) && !K.isApiWorkflow(ui), "API format accepted, UI format rejected");
let threw = ""; try { K.detectFields(ui); } catch (e) { threw = e.message; }
ok(/Export \(API\)/.test(threw), "UI-format import explains Export (API)");
const f = K.detectFields(api);
ok(f.find((x) => x.role === "positive")?.node === "16" && f.find((x) => x.role === "negative")?.node === "17", "positive/negative found by following the sampler links");
ok(["seed", "steps", "cfg", "sampler", "scheduler", "ckpt", "width", "height", "batch"].every((k) => f.some((x) => x.kind === k)), "seed/steps/cfg/sampler/scheduler/ckpt/size/batch detected");
const ap = K.applyFields(api, { "16.text": "new prompt", "3.steps": "30" }, { randomizeSeeds: true, rng: () => 0.5 });
ok(ap.workflow["16"].inputs.text === "new prompt" && ap.workflow["3"].inputs.steps === 30 && ap.workflow["3"].inputs.seed === Math.floor(0.5 * K.MAX_SEED) && api["3"].inputs.seed === 123, "applyFields edits a copy, numbers stay numbers, seeds randomized");
const sm = K.summarizeWorkflow(api);
ok(sm.positive === "a lighthouse at dusk, oil painting" && sm.steps === 12 && sm.width === 512, "summary");
// progress + history
ok(K.phaseForNode("CheckpointLoaderSimple").kind === "loading" && K.phaseForNode("KSampler").kind === "sampling" && K.phaseForNode("VAEDecode").kind === "decoding" && K.phaseForNode("SaveImage").kind === "saving" && K.phaseForNode("EmptyLatentImage").label === "Preparing latent", "node → phase");
const h = K.parseHistoryEntry({ outputs: { 9: { images: [{ filename: "a.png", subfolder: "", type: "output" }, { filename: "p.png", type: "temp" }] } }, status: { completed: true, status_str: "success", messages: [] } });
ok(h.status === "done" && h.images.length === 1 && h.images[0].filename === "a.png", "history: done, output images only");
ok(K.parseHistoryEntry({ outputs: {}, status: { messages: [["execution_error", { exception_message: "OOM" }]] } }).error === "OOM", "history: error message");
ok(K.parseHistoryEntry({ outputs: {}, status: { messages: [["execution_interrupted", {}]] } }).status === "interrupted", "history: interrupted");
const fr = new Uint8Array(12); new DataView(fr.buffer).setUint32(0, 1); new DataView(fr.buffer).setUint32(4, 2); fr.set([1, 2, 3, 4], 8);
const pf = K.parsePreviewFrame(fr.buffer);
ok(pf.mime === "image/png" && pf.bytes.length === 4, "preview frame (type 1, PNG)");
ok(/CheckpointLoaderSimple: Value not in list/.test(K.errorText({ error: { message: "Prompt outputs failed validation" }, node_errors: { 4: { class_type: "CheckpointLoaderSimple", errors: [{ message: "x", details: "Value not in list" }] } } })), "validation errors are readable");
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
