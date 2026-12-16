// Reuse settings: restored values must be cleaned so ComfyUI accepts the prompt (mock ComfyUI validates like the real one).
//   node agent-server/test/comfy-reuse.mjs
import { startMockComfy } from "./mock-comfy.mjs";
import * as K from "../../comfy-core.js";
let fails = 0;
const ok = (c, m, extra) => { console.log((c ? "PASS " : "FAIL ") + m + (c || extra === undefined ? "" : "  " + JSON.stringify(extra))); if (!c) fails++; };
const mock = await startMockComfy(0);
const base = "http://127.0.0.1:" + mock.port;
const post = async (workflow) => { const r = await fetch(base + "/prompt", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: workflow, client_id: "t" }) }); return { status: r.status, j: await r.json() }; };
const obj = K.parseObjectInfo(await (await fetch(base + "/object_info")).json());
const send = (p) => { const { workflow } = K.defaultWorkflow({ ...K.DEFAULT_PARAMS, positive: "a fox", ...p, seed: p.seedMode === "fixed" ? p.seed : -1 }); return post(workflow); };
const good = { ckpt: "dreamshaper_8.safetensors", sampler: "euler", scheduler: "normal", steps: 20, cfg: 7, width: 512, height: 512, seed: 42, seedMode: "fixed", loras: [{ name: "add_detail.safetensors", strength: 0.8 }] };

let r = await send(good);
ok(r.status === 200, "a clean saved generation is accepted by the validating mock");

// What an old image can carry: a checkpoint, sampler and LoRA that are gone, plus odd values.
const stale = { ...good, ckpt: "old_model.safetensors", sampler: "dpmpp_3m_sde_gpu", scheduler: "beta", loras: [{ name: "gone.safetensors", strength: 1 }, { name: "pixel_art.safetensors", strength: "0.6" }] };
r = await send(stale);
const msg = K.errorText(r.j);
ok(r.status === 400 && /old_model/.test(msg) && /dpmpp_3m_sde_gpu/.test(msg) && /gone\.safetensors/.test(msg), "stale checkpoint/sampler/LoRA are rejected by the mock with node_errors", msg);
const fix = K.sanitizeParams(stale, obj, good);
ok(fix.params.ckpt === good.ckpt && fix.params.sampler === "euler" && fix.params.scheduler === "normal", "sanitizeParams swaps the missing checkpoint/sampler/scheduler for the current/first installed ones", fix.params);
ok(fix.params.loras.length === 1 && fix.params.loras[0].name === "pixel_art.safetensors" && fix.params.loras[0].strength === 0.6, "missing LoRA dropped, strength string turned into a number", fix.params.loras);
ok(fix.notes.length === 4 && fix.notes.some((n) => /Checkpoint "old_model/.test(n)) && fix.notes.some((n) => /"gone\.safetensors"/.test(n)), "and every swap is described in plain words", fix.notes);
r = await send({ ...stale, ...fix.params, seedMode: "fixed", seed: 42 });
ok(r.status === 200, "the cleaned settings are accepted by ComfyUI");

// Odd numbers (strings, NaN, empty, out of range) never reach the workflow.
const odd = K.sanitizeParams({ ...good, steps: "", cfg: "abc", width: "768", height: null, batch: 99, seed: "", seedMode: "fixed", denoise: 5 }, obj, good);
ok(odd.params.steps === 20 && odd.params.cfg === 7 && odd.params.width === 768 && odd.params.height === 512 && odd.params.batch === 8 && odd.params.denoise === 1, "empty / NaN / string / out-of-range numbers are repaired", odd.params);
ok(odd.params.seed === -1 && odd.params.seedMode === "random", "an unusable seed means a random seed instead of a fixed NaN");
r = await send({ ...good, ...odd.params });
ok(r.status === 200, "workflow from the repaired numbers is accepted");
const str = K.sanitizeParams({ ...good, seed: "123456789012", seedMode: "fixed" }, obj, good);
ok(str.params.seed === 123456789012 && str.params.seedMode === "fixed", "a seed saved as text stays a fixed whole number");
ok(K.sanitizeParams({ ...good, seed: -5, seedMode: "fixed" }, obj, good).params.seedMode === "random", "a negative seed isn't kept as fixed");

// LoRA shapes and a ComfyUI without a LoRA loader / without a list yet.
const shapes = K.sanitizeParams({ ...good, loras: ["add_detail.safetensors", null, {}, { name: 5 }, { name: "pixel_art.safetensors", strength: "x", clipStrength: "0.3" }] }, obj, good);
ok(shapes.params.loras.length === 2 && shapes.params.loras[0].strength === 1 && shapes.params.loras[1].strength === 1 && shapes.params.loras[1].clipStrength === 0.3, "plain-name, empty and malformed LoRA rows are handled", shapes.params.loras);
ok(K.sanitizeParams(good, { ...obj, hasLora: false, loras: [] }, good).params.loras.length === 0, "no LoRA loader in ComfyUI: LoRAs left out");
const none = K.sanitizeParams(stale, null, good);
ok(none.params.ckpt === "old_model.safetensors" && none.notes.length === 0, "before ComfyUI's lists are known nothing is swapped (the send-time check does it)");
const gen = { params: { ...good }, sealedMode: true };
const again = K.sanitizeParams(K.sanitizeParams(gen.params, obj, good).params, obj, good);
ok(JSON.stringify(again.params) === JSON.stringify(K.sanitizeParams(gen.params, obj, good).params) && again.notes.length === 0, "cleaning is stable (clean values pass through unchanged)");

// img2img: a start image that is gone is refused by ComfyUI.
const wfI = K.defaultWorkflow({ ...K.DEFAULT_PARAMS, ...good, positive: "x", init: { name: "missing.png", subfolder: "" } }).workflow;
r = await post(wfI);
ok(r.status === 400 && /missing\.png/.test(K.errorText(r.j)), "a missing img2img start image is rejected (the page now checks it and drops it with a message)", K.errorText(r.j));
// a 200 response now needs a valid shape for numbers like a string seed
const wfS = K.defaultWorkflow({ ...K.DEFAULT_PARAMS, ...good, positive: "x" }).workflow; wfS["3"].inputs.steps = "abc";
r = await post(wfS);
ok(r.status === 400 && /steps/.test(K.errorText(r.j)), "the mock rejects a non-numeric steps like ComfyUI does", K.errorText(r.j));
await mock.close?.();
console.log(fails ? fails + " FAILED" : "ALL PASS");
process.exit(fails ? 1 : 0);
