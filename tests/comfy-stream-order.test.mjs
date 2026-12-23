// 2.0.3: first-produced order helpers (comfy-core).
import assert from "node:assert/strict";
import * as K from "../comfy-core.js";

let n = 0;
const t = (name, fn) => { fn(); n++; console.log("PASS " + name); };

t("outputsKeyOrder keeps the order ComfyUI wrote, even when node ids would sort numerically", () => {
  const text = '{"p1": {"prompt": [1, "p1", {}, {}, ["12", "5"]], "outputs": {"12": {"images": [{"filename": "a.png", "subfolder": "", "type": "output"}]}, "5": {"images": [{"filename": "b.png"}, {"filename": "c.png"}]}}, "status": {"completed": true}}}';
  assert.deepEqual(Object.keys(JSON.parse(text).p1.outputs), ["5", "12"], "JS itself sorts numeric keys");
  assert.deepEqual(K.outputsKeyOrder(text, "p1"), ["12", "5"]);
});
t("outputsKeyOrder handles escaped quotes, nested objects and a bare entry", () => {
  assert.deepEqual(K.outputsKeyOrder(String.raw`{"outputs":{"12":{"images":[{"filename":"x\"}y.png"}]},"5":{"outputs":{}}}}`), ["12", "5"]);
  assert.deepEqual(K.outputsKeyOrder('{"zz":{"outputs":{"1":{}}},"p2":{"outputs":{"9":{},"3":{}}}}', "p2"), ["9", "3"]);
  assert.deepEqual(K.outputsKeyOrder("not json"), []);
});
t("orderByProduced: node 12 finished before node 5 → node 12's image stays first", () => {
  const hist = [{ filename: "b.png", type: "output", node: "5" }, { filename: "c.png", type: "output", node: "5" }, { filename: "a.png", type: "output", node: "12" }];
  const produced = [{ filename: "a.png", type: "output", node: "12" }, { filename: "b.png", type: "output", node: "5" }, { filename: "c.png", type: "output", node: "5" }];
  assert.deepEqual(K.orderByProduced(hist, produced, []).map((i) => i.filename), ["a.png", "b.png", "c.png"]);
});
t("orderByProduced: images missed by the capture are appended in history text order, without reordering seen ones", () => {
  const hist = [{ filename: "b.png", node: "5" }, { filename: "d.png", node: "7" }, { filename: "a.png", node: "12" }];
  const produced = [{ filename: "a.png", node: "12" }];
  assert.deepEqual(K.orderByProduced(hist, produced, ["12", "5", "7"]).map((i) => i.filename), ["a.png", "b.png", "d.png"]);
  assert.deepEqual(K.orderByProduced(hist, [], ["12", "5", "7"]).map((i) => i.filename), ["a.png", "b.png", "d.png"]);
});
t("orderByProduced: vault results match by node", () => {
  const v = [{ vault: "v5", node: "5" }, { vault: "v12", node: "12" }];
  assert.deepEqual(K.orderByProduced(v, [{ filename: "a.png", node: "12" }], []).map((i) => i.vault), ["v12", "v5"]);
});
console.log(`${n} passed`);
