// Runs comfy.js's real "Reuse settings" code (reuse / reuseNow) against stubs.  node tests/reuse-settings.test.mjs
import fs from "node:fs";
import * as K0 from "../comfy-core.js";
let fails = 0;
const ok = (c, m, x) => { console.log((c ? "PASS " : "FAIL ") + m + (c || x === undefined ? "" : "  " + JSON.stringify(x))); if (!c) fails++; };
const src = fs.readFileSync(new URL("../comfy.js", import.meta.url), "utf8");
const a = src.indexOf("  function reuse(g, quiet = false) {"), b = src.indexOf("  async function delGen(");
if (a < 0 || b < a) throw new Error("reuse() not found in comfy.js");
const body = src.slice(a, b), toasts = [];
const mk = (P, C, prot = false) => new Function("K", "C", "prefs", "prm", "protOn", "toast", "$", "L", "openUnlock", "savePrefs", "paintPanel", body + "; return reuse;")(
  () => K0, C, () => P, (g) => g.params, () => prot, (m, e) => toasts.push([m, !!e]), () => ({ value: "", focus() {} }), { autosize() {} }, () => {}, () => {}, () => {});
const obj = { checkpoints: ["a.safetensors"], samplers: ["euler"], schedulers: ["normal"], loras: ["l.safetensors"], hasLora: true };
const P = { params: { ...K0.DEFAULT_PARAMS, ckpt: "a.safetensors", loras: [] }, useAdvanced: true, advanced: null };
const reuse = mk(P, { obj, panel: null });
reuse({ params: { mode: "simple", positive: "fox", ckpt: "gone", sampler: "x", steps: 30, seed: 7, loras: [{ name: "zz", strength: 1 }, { name: "l.safetensors", strength: 0.5 }], init: null } });
ok(P.params.ckpt === "a.safetensors" && P.params.sampler === "euler" && P.params.steps === 30 && P.params.seed === 7 && P.params.seedMode === "fixed" && P.useAdvanced === false, "simple image: values restored, missing model/sampler swapped, seed fixed, back on Simple", P.params);
ok(P.params.loras.length === 1 && P.params.loras[0].name === "l.safetensors", "missing LoRA left out, installed one kept");
ok(/isn't installed/.test(toasts.at(-1)[0]) && toasts.at(-1)[1] === true, "the user is told what was swapped", toasts.at(-1));
reuse({ params: { positive: "x" } });
ok(P.params.seedMode === "random" && /no saved seed/.test(toasts.at(-1)[0]), "an old row without mode/seed loads as Simple with a random seed (not a fixed undefined)", toasts.at(-1));
reuse({ params: { mode: "advanced", positive: "x", ckpt: "a.safetensors", steps: 9, seed: 5, seeds: { "3.seed": 5 }, workflowName: "wf" } });
ok(P.useAdvanced === false && P.params.steps === 9 && /isn't loaded/.test(toasts.at(-1)[0]), "an imported-workflow image with no workflow loaded goes into Simple, and says so", toasts.at(-1));
P.advanced = { name: "wf", workflow: { "3": { class_type: "KSampler", inputs: { seed: 1 } } }, values: {} };
reuse({ params: { mode: "advanced", positive: "x", seeds: { "3.seed": 5, "99.seed": 6 }, workflowName: "wf" } });
ok(P.useAdvanced === true && JSON.stringify(P.advanced.values) === '{"3.seed":5}' && P.advanced.seedMode === "fixed", "same workflow still loaded: Advanced with its seeds (unknown nodes ignored)", P.advanced.values);
// 1.7.39: Reuse settings restores Start step / End at step of an Advanced image.
{
  const uwf = JSON.parse(fs.readFileSync(new URL("./fixtures/user-img2img-workflow.json", import.meta.url)));
  const P2 = { params: { ...K0.DEFAULT_PARAMS, loras: [] }, useAdvanced: true, advanced: { name: "user-wf", workflow: uwf, values: { "2.start_at_step": 1 } } };
  const r2 = mk(P2, { obj, objInfo: null, panel: null });
  r2({ params: { mode: "advanced", positive: "x", workflowName: "user-wf", seeds: {}, advSteps: { "2.start_at_step": 3, "2.end_at_step": 12, "7.start_at_step": 4.4, "7.end_at_step": 99999, "99.start_at_step": 1, "2.cfg": 5 } } });
  const v = P2.advanced.values;
  ok(P2.useAdvanced === true && v["2.start_at_step"] === 3 && v["2.end_at_step"] === 12 && v["7.start_at_step"] === 4 && v["7.end_at_step"] === 10000, "advanced image: Start step / End at step restored (rounded, clamped)", v);
  ok(!("99.start_at_step" in v) && !("2.cfg" in v), "unknown nodes and non-step keys are ignored", v);
  const built = K0.applyFields(uwf, K0.sanitizeWorkflowValues(uwf, v).values, { randomizeSeeds: false }).workflow;
  ok(built["2"].inputs.start_at_step === 3 && built["7"].inputs.end_at_step === 10000, "the restored values are what the next run sends");
}
const bad = mk({ get params() { throw new Error("boom"); } }, {});
const warn = console.warn; console.warn = () => {};
bad({ params: {} }); console.warn = warn;
ok(/Couldn't load these settings: boom/.test(toasts.at(-1)[0]) && toasts.at(-1)[1], "an exception while restoring is shown to the user, not swallowed", toasts.at(-1));
console.log(fails ? fails + " FAILED" : "ALL PASS"); process.exit(fails ? 1 : 0);
