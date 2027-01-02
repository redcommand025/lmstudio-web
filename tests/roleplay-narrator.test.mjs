import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import * as RP from "../roleplay-core.js";
import { RunEngine } from "../agent-server/runs.js";

test("v2.12.2 resolveNarratorSampler raises small budgets to NARRATOR_MIN_TOKENS and keeps larger budgets", () => {
  assert.equal(RP.resolveNarratorSampler({ max_tokens: 512 }).max_tokens, RP.NARRATOR_MIN_TOKENS);
  assert.equal(RP.resolveNarratorSampler({ max_tokens: 700 }).max_tokens, RP.NARRATOR_MIN_TOKENS);
  assert.equal(RP.resolveNarratorSampler({}).max_tokens, RP.NARRATOR_MIN_TOKENS);
  assert.equal(RP.resolveNarratorSampler({ max_tokens: 2048 }).max_tokens, 2048);
});

test("v2.12.2 extractNarratorText strips closed <think> and handles unclosed <think> fallback", () => {
  const closed = RP.extractNarratorText("<think>plan the scene</think>\n\nRain tapped against the tavern windows.");
  assert.equal(closed.empty, false);
  assert.equal(closed.prose, "Rain tapped against the tavern windows.");
  assert.equal(closed.hadUnclosedThink, false);

  const unclosedRaw = "<think>Okay, let's describe the arrival.\n\nRain hammered the cobblestones as Mara pushed open the heavy oak door and stepped into the warm glow of the hearth.";
  const strict = RP.extractNarratorText(unclosedRaw, "", { allowThinkFallback: false });
  assert.equal(strict.empty, true);
  assert.equal(strict.hadUnclosedThink, true);

  const fb = RP.extractNarratorText(unclosedRaw, "", { allowThinkFallback: true });
  assert.equal(fb.empty, false);
  assert.equal(fb.usedFallback, true);
  assert.ok(fb.prose.includes("Rain hammered the cobblestones"));
  assert.ok(!fb.prose.includes("Okay, let's"));
});

test("v2.12.2 helper narrator raises budget, retries once with noThink on empty <think>, and saves prose", async () => {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (req.url.includes("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models: [{ key: "reasoner", loaded_instances: [{ id: "i", config: { context_length: 32768 } }] }] }));
        return;
      }
      const j = JSON.parse(body || "{}");
      calls.push({ max_tokens: j.max_tokens, reasoning_effort: j.reasoning_effort, lastMsg: j.messages?.[j.messages.length - 1]?.content });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (calls.length === 1) {
        // Attempt 1: burns budget inside unclosed <think>
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: "<think>Thinking deeply about the rainy street..." } }] }) + "\n\n");
      } else {
        // Attempt 2 (noThink): returns clean narration
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: "The lantern swayed above the wet alley as footsteps echoed nearby." } }] }) + "\n\n");
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-narr-"));
  try {
    const rm = new RunEngine({ cfg: { lmstudioUrl: "http://127.0.0.1:" + port }, dir: tmpDir });
    rm._flush = async () => {};
    rm._patchConv = async () => {};
    rm._rpStorySlot = async () => null;
    const saved = [];
    const r = {
      id: "narr-1", kind: "roleplay", convId: "c1", userId: "u1", model: "reasoner",
      effort: null, stopRequested: false, pendingRpSave: [], pendingSave: [],
      subs: new Set(), seq: 0, events: [], bytes: 0, partial: { content: "", reasoning: "" },
    };
    rm._emit = (_r, ev, data) => { if (ev === "rpmsg") saved.push(data); };
    rm._finish = (_r, status) => status;
    const storyState = RP.normalizeStoryState({ settings: { narratorMode: true, autoExtract: false } });
    const plan = {
      group: { id: "g1", name: "G", members: [{ character_id: "c1" }] },
      characters: [{ id: "c1", name: "Mara", description: "Adult botanist." }],
      presentIds: ["c1"],
      messages: [{ role: "user", speaker_name: "Boe", swipes: ["We step outside into the rain."], swipe_id: 0 }],
      persona: { name: "Boe", description: "" },
      sampler: { max_tokens: 512, temperature: 0.7 },
      storyState,
      loadedContext: 32768,
    };
    await rm._runRoleplayTurnPlan(r, plan, plan.sampler);
    assert.equal(calls.length, 2, "retried once with noThink");
    assert.ok(calls[0].max_tokens >= RP.NARRATOR_MIN_TOKENS, "attempt 1 raised narrator budget");
    assert.equal(calls[1].reasoning_effort, "none", "attempt 2 set reasoning_effort=none");
    assert.equal(saved.length, 1, "saved narrator message");
    assert.ok(saved[0].content.includes("lantern swayed"), "saved clean prose");
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.12.2 helper narrator falls back to unclosed <think> if retry also has no visible prose", async () => {
  let n = 0;
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (req.url.includes("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models: [{ key: "reasoner", loaded_instances: [{ id: "i", config: { context_length: 32768 } }] }] }));
        return;
      }
      n++;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: "<think>Okay, let\'s write this.\n\nMist rolled off the river as the bells rang midnight." } }] }) + "\n\n");
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-narr2-"));
  try {
    const rm = new RunEngine({ cfg: { lmstudioUrl: "http://127.0.0.1:" + port }, dir: tmpDir });
    rm._flush = async () => {};
    rm._patchConv = async () => {};
    rm._rpStorySlot = async () => null;
    const saved = [];
    const r = {
      id: "narr-2", kind: "roleplay", convId: "c1", userId: "u1", model: "reasoner",
      effort: null, stopRequested: false, pendingRpSave: [], pendingSave: [],
      subs: new Set(), seq: 0, events: [], bytes: 0, partial: { content: "", reasoning: "" },
    };
    rm._emit = (_r, ev, data) => { if (ev === "rpmsg") saved.push(data); };
    rm._finish = (_r, status) => status;
    const storyState = RP.normalizeStoryState({ settings: { narratorMode: true, autoExtract: false } });
    const plan2 = {
      group: { id: "g1", name: "G", members: [{ character_id: "c1" }] },
      characters: [{ id: "c1", name: "Mara", description: "Adult botanist." }],
      presentIds: ["c1"],
      messages: [{ role: "user", speaker_name: "Boe", swipes: ["We listen."], swipe_id: 0 }],
      persona: { name: "Boe", description: "" },
      sampler: { max_tokens: 400, temperature: 0.7 },
      storyState,
      loadedContext: 32768,
    };
    await rm._runRoleplayTurnPlan(r, plan2, plan2.sampler);
    assert.equal(n, 2);
    assert.equal(saved.length, 1);
    assert.ok(saved[0].content.includes("Mist rolled off the river"));
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
