import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import * as RP from "../roleplay-core.js";
import { makeTts, pythonSupportedForTts, shouldRebuildTtsVenv } from "../agent-server/tts.js";

test("v2.13.1 voice settings normalize cleanly and Kokoro exposes 50+ preset voices", () => {
  assert.ok(RP.KOKORO_VOICES.length >= 50, "has 50+ Kokoro preset voices: " + RP.KOKORO_VOICES.length);
  const st = RP.normalizeStorySettings({});
  assert.equal(st.voiceEngine, "builtin");
  assert.equal(st.voiceReadMode, "all");
  assert.equal(st.voiceAutoRead, false);
  assert.equal(st.voiceSkipThoughts, true);

  const vc = RP.normalizeVoiceConfig({ engine: "rig", voice: "af_bella", speed: 1.15, pitch: 0.95 });
  assert.equal(vc.engine, "rig");
  assert.equal(vc.voice, "af_bella");
  assert.equal(vc.speed, 1.15);
  assert.equal(vc.pitch, 0.95);
});

test("v2.13.1 segmentTextForSpeech skips thoughts by default and handles dialogue-only and split modes", () => {
  const sample = '<thought>She is nervous.</thought> Mara stepped closer. "Are you coming?" she whispered, smiling. "Right now."';
  const all = RP.segmentTextForSpeech(sample, { readMode: "all", skipThoughts: true });
  assert.equal(all.length, 1);
  assert.ok(!all[0].text.includes("nervous"), "private thought skipped");
  assert.ok(all[0].text.includes("Mara stepped closer"));

  const dlg = RP.segmentTextForSpeech(sample, { readMode: "dialogue", skipThoughts: true });
  assert.deepEqual(dlg, [
    { kind: "character", text: "Are you coming?" },
    { kind: "character", text: "Right now." },
  ]);

  const split = RP.segmentTextForSpeech(sample, { readMode: "split", skipThoughts: true });
  assert.deepEqual(split.map((s) => s.kind), ["narration", "character", "narration", "character"]);
  assert.equal(split[0].text, "Mara stepped closer.");
  assert.equal(split[1].text, "Are you coming?");
});

test("v2.13.1 helper makeTts reports models, never auto-installs, and yields low-priority queue while LM is busy", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-tts-test-"));
  let busy = true;
  const order = [];
  try {
    const tts = makeTts({
      dir: tmpDir,
      isLmBusy: () => busy,
      synthRunner: async (req) => {
        order.push("tts:" + req.text);
        return { buffer: Buffer.from("FAKE_MP3_" + req.text), contentType: "audio/mpeg" };
      },
    });
    const st = tts.status();
    assert.equal(st.rig.engine, "kokoro-82m");
    assert.equal(st.rig.installed, false);
    assert.equal(st.clone.engine, "f5-tts");
    assert.equal(st.clone.installed, false);
    assert.ok(st.voices.length >= 50);

    const p = tts.speak({ engine: "rig", text: "hello", voice: "af_heart" });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(order.length, 0, "TTS yielded while LM generation was active");
    order.push("lm:done");
    busy = false;
    const out = await p;
    assert.equal(out.contentType, "audio/mpeg");
    assert.equal(out.buffer.toString(), "FAKE_MP3_hello");
    assert.deepEqual(order, ["lm:done", "tts:hello"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.13.3 pythonSupportedForTts accepts 64-bit CPython 3.10-3.13 only", () => {
  assert.equal(pythonSupportedForTts({ major: 3, minor: 10, bits: 64 }), true);
  assert.equal(pythonSupportedForTts({ major: 3, minor: 12, bits: 64 }), true);
  assert.equal(pythonSupportedForTts({ major: 3, minor: 13, bits: 64 }), true);
  assert.equal(pythonSupportedForTts({ major: 3, minor: 9, bits: 64 }), false);
  assert.equal(pythonSupportedForTts({ major: 3, minor: 14, bits: 64 }), false);
  assert.equal(pythonSupportedForTts({ major: 3, minor: 12, bits: 32 }), false);
  assert.equal(pythonSupportedForTts(null), false);
});

test("v2.13.3 shouldRebuildTtsVenv rebuilds unsupported or unknown Python", () => {
  assert.equal(shouldRebuildTtsVenv({ major: 3, minor: 12, bits: 64 }), false);
  assert.equal(shouldRebuildTtsVenv({ major: 3, minor: 14, bits: 64 }), true);
  assert.equal(shouldRebuildTtsVenv({ major: 3, minor: 11, bits: 32 }), true);
  assert.equal(shouldRebuildTtsVenv(null), true);
});
