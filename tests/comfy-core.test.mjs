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

// ✨ Expand idea: extract + clean
const fin = (m) => K.cleanExpandedPrompt(K.extractExpandedText(m));
ok(fin({ content: "a red fox in snow, cinematic lighting, 35mm" }) === "a red fox in snow, cinematic lighting, 35mm", "plain content kept");
ok(fin({ content: "<think>I will add details</think>\nA red fox in snow, cinematic lighting" }) === "A red fox in snow, cinematic lighting", "text after </think>");
ok(fin({ content: "<think>still thinking, used up the budget" }) === "", "unclosed think is empty, not used as the prompt");
ok(fin({ content: "", reasoning_content: "long chain of thought, no prompt" }) === "", "reasoning_content alone is not the prompt");
ok(fin({ content: "<|channel|>analysis<|message|>plan the shot<|channel|>final<|message|>A red fox in snow, rim light<|end|>" }) === "A red fox in snow, rim light", "Harmony final channel");
ok(fin({ content: "", reasoning_content: "<|channel|>final<|message|>A lantern in fog, oil painting" }) === "A lantern in fog, oil painting", "Harmony final inside reasoning_content");
ok(fin({ content: "\"A lantern in fog, oil painting\"" }) === "A lantern in fog, oil painting", "wrapped in quotes");
ok(fin({ content: "Here is your prompt:\n\nA lantern in fog, oil painting" }) === "A lantern in fog, oil painting", "Here is your prompt preamble");
ok(fin({ content: "```\nA lantern in fog, oil painting\n```" }) === "A lantern in fog, oil painting", "markdown fence");
ok(fin({ content: "Prompt: a cat, studio lighting" }) === "a cat, studio lighting", "Prompt: prefix");
const split = K.splitExpandResult("a cat, studio lighting\nNegative prompt: blurry, extra fingers");
ok(split.positive === "a cat, studio lighting" && split.negative === "blurry, extra fingers", "splits a trailing Negative prompt line");
const bodyOff = K.expandChatBody({ model: "qwen/qwen3-8b", idea: "a fox", effort: { soft_off: true, reasoning_effort: "off" } });
ok(bodyOff.max_tokens >= 4096 && bodyOff.stream === true && bodyOff.messages[1].content.endsWith("/no_think") && bodyOff.reasoning_effort === "none" && bodyOff.chat_template_kwargs?.enable_thinking === false, "off effort: /no_think, enable_thinking false, generous max_tokens");
const bodyLow = K.expandChatBody({ model: "openai/gpt-oss-20b", idea: "a fox", effort: { reasoning_effort: "low" } });
ok(bodyLow.reasoning_effort === "low" && bodyLow.max_tokens >= 4096 && !bodyLow.chat_template_kwargs, "gpt-oss low effort, generous max_tokens, no force-off kwargs");
const bodyMax = K.expandChatBody({ model: "m", idea: "x", effort: { max_tokens: -1 } });
ok(bodyMax.max_tokens === -1, "max token budget of -1 is kept");
ok(K.expandChatBody({ model: "m", idea: "x", sys: "Custom instruction." }).messages[0].content === "Custom instruction.", "custom instruction template");
ok(K.finalizeExpand({ content: "Here is your prompt: \"a fox, rim light\"" }) === "a fox, rim light", "finalizeExpand composes extract + clean");

// Bug pass regressions (v1.7.34)
const apClear = K.applyFields(api, { "17.text": "", "3.steps": "not-a-number" });
ok(apClear.workflow["17"].inputs.text === "" && apClear.workflow["3"].inputs.steps === 12, "applyFields: empty text prompt clears the field; non-numeric input keeps existing number (no NaN)");
const customWf = {
  "1": { class_type: "MyCustomPicLoader", inputs: {} },
  "2": { class_type: "VAEEncode", inputs: { pixels: ["1", 0], vae: ["4", 2] } },
  "3": { class_type: "KSamplerAdvanced", inputs: { steps: 20, start_at_step: 0, add_noise: "disable", latent_image: ["2", 0] } },
  "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "m.safetensors" } },
};
const customInfo = { MyCustomPicLoader: { input: { required: { image: [["a.png"], { image_upload: true }] } } } };
const apCustom = K.applyFields(customWf, { "1.image": "start.png" }, { info: customInfo });
const stCustom = K.applyStrengths(apCustom.workflow, { "3": 0.5 }, customInfo);
ok(apCustom.workflow["1"].inputs.image === "start.png" && stCustom["3"] === 10 && apCustom.workflow["3"].inputs.start_at_step === 10 && apCustom.workflow["3"].inputs.add_noise === "enable", "applyFields + applyStrengths: custom image_upload loader from object_info with empty inputs works");

console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
