import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import * as RP from "../roleplay-core.js";
import { RunEngine } from "../agent-server/runs.js";

const mara = { id: "m1", name: "Mara", description: "31-year-old adult botanist.", personality: "Bold, playful" };

test("v2.12.3 extractor prompt nudges retiring fulfilled/shifted scene goals", () => {
  const st = RP.normalizeStoryState({
    spaces: {
      m1: {
        goals: {
          shortTerm: [{ id: "g1", text: "Brew tea for guests", status: "active", createdTurn: 1, lastProgressTurn: 1 }],
          longTerm: [{ id: "g2", text: "Open a greenhouse", status: "active", createdTurn: 1, lastProgressTurn: 1 }],
        },
      },
    },
  });
  const msgs = RP.buildExtractionPrompt({
    recentMessages: [{ role: "user", speaker_name: "Boe", swipes: ["Thanks for the tea, let's head out."], swipe_id: 0 }],
    characters: [mara],
    storyState: st,
    userName: "Boe",
    includeGoals: true,
  });
  const userTxt = msgs[1].content;
  assert.ok(userTxt.includes("retire shortTerm/scene goals as action:'done'"));
  assert.ok(userTxt.includes("scene shifted"));
  assert.ok(userTxt.includes("[scene] Brew tea for guests"));
  assert.ok(userTxt.includes("[long] Open a greenhouse"));
});

test("v2.12.3 stale scene goals auto-expire after N turns without progress, and faster on scene shift", () => {
  const st = RP.normalizeStoryState({
    scene: { location: "Kitchen" },
    spaces: {
      m1: {
        goals: {
          shortTerm: [
            { id: "g1", text: "Find the missing spoon", status: "active", createdTurn: 1, lastProgressTurn: 1 },
            { id: "g2", text: "Keep talking with Boe", status: "active", createdTurn: 1, lastProgressTurn: 7 },
          ],
          longTerm: [
            { id: "l1", text: "Write a botany book", status: "active", createdTurn: 1, lastProgressTurn: 1 },
          ],
        },
      },
    },
  });
  // At turn 10, g1 has age 9 (>= 8) -> expired; g2 has age 3 -> stays active; long-term l1 stays active
  const r1 = RP.applyExtractionResult(st, {}, { chars: [mara], turnCount: 10, userName: "Boe" });
  const sp1 = r1.storyState.spaces.m1;
  assert.equal(sp1.goals.shortTerm.find((g) => g.id === "g1").status, "expired");
  assert.equal(sp1.goals.shortTerm.find((g) => g.id === "g2").status, "active");
  assert.equal(sp1.goals.longTerm.find((g) => g.id === "l1").status, "active");

  // Scene shift at turn 11: g2 has age 4 (>= floor(8/2)=4) and location changed -> expired
  const r2 = RP.applyExtractionResult(r1.storyState, { scene: { location: "Harbor Pier" } }, { chars: [mara], turnCount: 11, userName: "Boe" });
  assert.equal(r2.storyState.spaces.m1.goals.shortTerm.find((g) => g.id === "g2").status, "expired");
});

test("v2.12.3 active goals stay capped tightly at MAX_ACTIVE_SHORT_TERM_GOALS / LONG_TERM", () => {
  const st = RP.normalizeStoryState({
    spaces: {
      m1: {
        goals: {
          shortTerm: [
            { id: "s1", text: "Goal one", status: "active", createdTurn: 1, lastProgressTurn: 1 },
            { id: "s2", text: "Goal two", status: "active", createdTurn: 2, lastProgressTurn: 2 },
            { id: "s3", text: "Goal three", status: "active", createdTurn: 3, lastProgressTurn: 3 },
          ],
          longTerm: [],
        },
      },
    },
  });
  const res = RP.applyExtractionResult(
    st,
    {
      goals: [
        { character: "Mara", scope: "shortTerm", action: "add", text: "Goal four" },
        { character: "Mara", scope: "shortTerm", action: "add", text: "Goal five" },
      ],
    },
    { chars: [mara], turnCount: 4, userName: "Boe" }
  );
  const active = res.storyState.spaces.m1.goals.shortTerm.filter((g) => g.status === "active");
  assert.equal(active.length, RP.MAX_ACTIVE_SHORT_TERM_GOALS);
  assert.deepEqual(active.map((g) => g.text), ["Goal three", "Goal four", "Goal five"]);
});

test("v2.12.3 parallel background slot returns after short grace when bgModel differs from chat model, but serializes when same", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-par-"));
  try {
    const rm = new RunEngine({ cfg: { lmstudioUrl: "http://127.0.0.1:1" }, dir: tmpDir });
    rm.rpBgParallelGraceMs = 40;
    rm._rpLoadStoryState = async () => null;
    rm._emit = () => {};
    let finishedBg = false;
    rm._runStoryPostTurn = async (_jr, a) => {
      await new Promise((r) => setTimeout(r, 180));
      finishedBg = true;
      return a.storyState;
    };

    // Case 1: different bgModel -> returns quickly (~40ms) while bg job finishes in parallel
    const stDiff = RP.normalizeStoryState({ settings: { backgroundModel: "qwen3-4b-cpu" } });
    const t0 = Date.now();
    await rm._rpStorySlot({ id: "r1", convId: "c-par", userId: "u1", model: "qwen-27b", stopRequested: false }, { storyState: stDiff });
    const dtPar = Date.now() - t0;
    assert.ok(dtPar < 150, "parallel slot returned without blocking on slow CPU job: " + dtPar + "ms");
    assert.equal(finishedBg, false, "bg job still running in parallel");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(finishedBg, true, "bg job finished cleanly in background");

    // Case 2: same model -> serializes and waits for completion
    finishedBg = false;
    const stSame = RP.normalizeStoryState({ settings: { backgroundModel: "" } });
    await rm._rpStorySlot({ id: "r2", convId: "c-ser", userId: "u1", model: "qwen-27b", stopRequested: false }, { storyState: stSame });
    assert.equal(finishedBg, true, "same-model slot waited for background job");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
