import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import * as RP from "../roleplay-core.js";
import { RunEngine } from "../agent-server/runs.js";

test("v2.12.1 backgroundModel normalizes and resolves to chat model by default", () => {
  assert.equal(RP.normalizeStorySettings({}).backgroundModel, "");
  assert.equal(RP.normalizeStorySettings({ backgroundModel: "  qwen-4b  " }).backgroundModel, "qwen-4b");
  assert.equal(RP.resolveBackgroundModel({}, "big-27b"), "big-27b");
  assert.equal(RP.resolveBackgroundModel({ settings: { backgroundModel: "" } }, "big-27b"), "big-27b");
  assert.equal(RP.resolveBackgroundModel({ settings: { backgroundModel: "fast-4b" } }, "big-27b"), "fast-4b");
  assert.equal(RP.resolveBackgroundModel({ backgroundModel: "fast-4b" }, "big-27b"), "fast-4b");
});

test("v2.12.1 parseLmStudioModels handles v1, v0, OpenAI formats, filters embeddings, and sorts loaded first", () => {
  const v1 = RP.parseLmStudioModels({
    models: [
      { key: "z-unloaded", type: "llm", params_string: "20B", size_bytes: 12e9, quantization: { name: "IQ4_NL" }, loaded_instances: [] },
      { key: "embed-1", type: "embedding", size_bytes: 8e7, loaded_instances: [] },
      { key: "a-loaded", type: "llm", params_string: "27B", size_bytes: 18e9, loaded_instances: [{ id: "inst", config: { context_length: 65536 } }] },
    ],
  });
  assert.equal(v1.length, 2);
  assert.equal(v1[0].key, "a-loaded");
  assert.equal(v1[0].loaded, true);
  assert.equal(v1[0].contextLength, 65536);
  assert.equal(v1[1].key, "z-unloaded");
  assert.equal(v1[1].loaded, false);
  assert.equal(v1[1].quant, "IQ4_NL");

  const v1WithEmb = RP.parseLmStudioModels({ models: [{ key: "embed-1", type: "embedding", loaded_instances: [] }] }, { includeEmbeddings: true });
  assert.equal(v1WithEmb.length, 1);
  assert.equal(v1WithEmb[0].isEmbedding, true);

  const v0 = RP.parseLmStudioModels({
    data: [
      { id: "m-off", type: "llm", state: "not-loaded" },
      { id: "m-on", type: "vlm", state: "loaded", loaded_context_length: 32768 },
    ],
  });
  assert.deepEqual(v0.map((m) => [m.key, m.loaded]), [["m-on", true], ["m-off", false]]);
});

test("v2.12.1 helper _lmSimpleCall routes background calls to bgModel and honors explicit override", async () => {
  const seenModels = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const j = JSON.parse(body || "{}");
      seenModels.push(j.model);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  try {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-bg-"));
    const rm = new RunEngine({ cfg: { lmstudioUrl: "http://127.0.0.1:" + port }, dir: tmpDir });
    const run = { id: "t1", model: "chat-27b", bgModel: "fast-4b", stopRequested: false };
    await rm._lmSimpleCall(run, [{ role: "user", content: "hi" }]);
    await rm._lmSimpleCall(run, [{ role: "user", content: "hi" }], { model: run.model });
    const runSame = { id: "t2", model: "chat-27b", bgModel: "", stopRequested: false };
    await rm._lmSimpleCall(runSame, [{ role: "user", content: "hi" }]);
    assert.deepEqual(seenModels, ["fast-4b", "chat-27b", "chat-27b"]);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test("v2.12.1 trimmed background prompts stay compact and retain required schema", () => {
  const longText = "x".repeat(600);
  const msgs = Array.from({ length: 12 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    speaker_name: i % 2 ? "Mara" : "Boe",
    swipes: [longText + " #" + i],
    swipe_id: 0,
  }));
  const ex = RP.buildExtractionPrompt({ recentMessages: msgs, characters: [{ id: "m", name: "Mara" }], storyState: RP.normalizeStoryState({}), userName: "Boe" });
  const exUser = ex.find((m) => m.role === "user").content;
  assert.ok(!exUser.includes("#0"), "extraction trims older messages");
  assert.ok(ex.find((m) => m.role === "system").content.includes('"inner"'), "extraction keeps schema");

  const fu = RP.buildFollowUpPrompt({ candidates: [{ id: "m", name: "Mara", talkativeness: 0.5 }], messages: msgs, persona: { name: "Boe" }, lastSpeakerName: "Mara" });
  assert.ok(!fu.messages[1].content.includes("#0"), "follow-up trims older messages");
});
