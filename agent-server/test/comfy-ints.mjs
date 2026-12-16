// Advanced workflows: every integer/float primitive node gets one control (1.7.31), not only the shared seed node.
// node agent-server/test/comfy-ints.mjs
import * as K from "../../comfy-core.js";
let fails = 0;
const ok = (c, m, x) => { console.log((c ? "PASS " : "FAIL ") + m + (c || x === undefined ? "" : "  — " + JSON.stringify(x))); if (!c) fails++; };
const info = {
  KSampler: { input: { required: { steps: ["INT", { default: 20, min: 1, max: 10000 }], denoise: ["FLOAT", { default: 1, min: 0, max: 1, step: 0.01 }], seed: ["INT", { min: 0 }] } } },
  KSamplerAdvanced: { input: { required: { steps: ["INT", { default: 20, min: 1, max: 500 }] } } },
  FaceDetailer: { input: { required: { steps: ["INT", { default: 20, min: 1, max: 200 }], guide_size: ["FLOAT", { default: 512, min: 64, max: 4096, step: 8 }] } } },
  EmptyLatentImage: { input: { required: { width: ["INT", { default: 512, min: 16, max: 16384, step: 8 }], height: ["INT", { default: 512, min: 16, max: 16384, step: 8 }], batch_size: ["INT", { default: 1, min: 1, max: 4096 }] } } },
};
const wf = {
  "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "dreamshaper_8.safetensors" } },
  "6": { class_type: "CLIPTextEncode", inputs: { text: "a fox", clip: ["4", 1] } },
  "50": { class_type: "PrimitiveInt", inputs: { value: 12345 }, _meta: { title: "Int" } },
  "51": { class_type: "JWInteger", inputs: { value: 24 }, _meta: { title: "Steps" } },
  "52": { class_type: "Int", inputs: { value: 768 } },
  "53": { class_type: "easy int", inputs: { value: 640 } },
  "54": { class_type: "PrimitiveFloat", inputs: { value: 0.45 } },
  "55": { class_type: "easy float", inputs: { value: 512 } },
  "56": { class_type: "Reroute", inputs: { "": ["53", 0] } },
  "57": { class_type: "GetImageSize", inputs: { image: ["6", 0] } },
  "5": { class_type: "EmptyLatentImage", inputs: { width: ["52", 0], height: ["56", 0], batch_size: 1 } },
  "3": { class_type: "KSampler", inputs: { seed: ["50", 0], steps: ["51", 0], cfg: 7, sampler_name: "euler", scheduler: "normal", denoise: ["54", 0], model: ["4", 0], positive: ["6", 0], negative: ["6", 0], latent_image: ["5", 0] } },
  "20": { class_type: "KSamplerAdvanced", inputs: { noise_seed: ["50", 0], steps: ["51", 0], cfg: 7 } },
  "12": { class_type: "FaceDetailer", inputs: { seed: ["50", 0], steps: 12, guide_size: ["55", 0], image: ["5", 0] } },
  "9": { class_type: "SaveImage", inputs: { filename_prefix: "Final", images: ["12", 0] } },
};
const fields = K.detectFields(wf, info);
const prims = fields.filter((f) => f.prim);
const by = (k) => prims.filter((f) => f.key === k);
ok(by("51.value").length === 1 && by("52.value").length === 1 && by("53.value").length === 1 && by("54.value").length === 1 && by("55.value").length === 1, "each int/float primitive gets exactly one control", prims.map((f) => f.key));
ok(!prims.some((f) => f.node === "50") && fields.filter((f) => f.kind === "seed" && f.shared).length === 1, "the shared seed node keeps its seed control and gets no extra int control");
const st = by("51.value")[0];
ok(st.kind === "int" && st.label === "Steps" && st.feeds === "KSampler, KSamplerAdvanced" && st.min === 1 && st.max === 500 && st.step === 1, "steps int: title label, feeds text, tightest range across targets (max 500)", st);
const w = by("52.value")[0];
ok(w.label === "Width (feeds EmptyLatentImage)" && w.min === 16 && w.max === 16384 && w.step === 8, "untitled width int: label derived from what it feeds, range/step from object_info", w);
ok(by("53.value")[0].label === "Height (feeds EmptyLatentImage)", "int through a Reroute is found and labelled by its target", by("53.value")[0]);
const dn = by("54.value")[0];
ok(dn.kind === "float" && dn.min === 0 && dn.max === 1 && dn.step === 0.01, "float for denoise: float control with object_info step", dn);
ok(by("55.value")[0].kind === "float" && by("55.value")[0].step === 8, "easy float feeding guide_size is a float control", by("55.value")[0]);
ok(fields.some((f) => f.key === "5.batch_size") && !fields.some((f) => f.key === "5.width"), "literal batch size keeps its own control; linked width has no literal control (no doubling)");

// edited values reach every target's source node
const vals = { "51.value": 30, "52.value": 832, "53.value": 704, "54.value": 0.6, "55.value": 640 };
const run = K.applyFields(wf, K.sanitizeWorkflowValues(wf, vals, info).values, { randomizeSeeds: false, info }).workflow;
ok(run["51"].inputs.value === 30 && run["3"].inputs.steps[0] === "51" && run["20"].inputs.steps[0] === "51", "edited steps reach both samplers through the shared int", [run["51"], run["3"].inputs.steps]);
ok(run["52"].inputs.value === 832 && run["53"].inputs.value === 704 && run["54"].inputs.value === 0.6 && run["55"].inputs.value === 640, "width/height/denoise/guide_size values written to their source nodes");

// out-of-range values are clamped, ints rounded
const s1 = K.sanitizeWorkflowValues(wf, { "51.value": 5000, "52.value": 3, "54.value": 1.7, "53.value": "700.6" }, info);
ok(s1.values["51.value"] === 500 && s1.values["52.value"] === 16 && s1.values["54.value"] === 1 && s1.values["53.value"] === 701, "out-of-range values clamped to the targets' range, ints rounded", s1);
const r2 = K.applyFields(wf, { "51.value": 5000, "54.value": -1 }, { info }).workflow;
ok(r2["51"].inputs.value === 500 && r2["54"].inputs.value === 0, "applyFields also clamps before sending", [r2["51"].inputs.value, r2["54"].inputs.value]);
const s2 = K.sanitizeWorkflowValues(wf, { "51.value": "abc" }, info);
ok(!("51.value" in s2.values), "an unusable value falls back to the workflow's own value");

// saved metadata / Reuse
const meta = K.primitiveValues(run, info);
ok(JSON.stringify(meta) === JSON.stringify({ "51.value": 30, "52.value": 832, "53.value": 704, "54.value": 0.6, "55.value": 640 }), "saved metadata records the primitive values the run used", meta);
const restored = { ...{}, ...meta };
const again = K.applyFields(wf, restored, { info }).workflow;
ok(again["51"].inputs.value === 30 && again["54"].inputs.value === 0.6, "Reuse restores them into the same workflow");

// unknown sources left alone
const unk = { ...wf, "52": { class_type: "SomeMathNode", inputs: { a: 1 } } };
ok(!K.detectFields(unk, info).some((f) => f.node === "52" && f.prim), "an unknown linked source gets no control");
const comp = { ...wf, "52": { class_type: "Int", inputs: { value: ["57", 0] } } };
ok(!K.detectFields(comp, info).some((f) => f.node === "52" && f.prim), "an int node fed by another node isn't treated as an editable value");
// no object_info: still controls, just no ranges
const noinfo = K.detectFields(wf).filter((f) => f.prim);
ok(noinfo.length === 5 && noinfo.every((f) => f.min == null), "without object_info the controls still appear, without ranges");
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
