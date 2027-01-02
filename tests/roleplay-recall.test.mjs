import test from "node:test";
import assert from "node:assert/strict";
import * as RP from "../roleplay-core.js";

const mara = { id: "m1", name: "Mara", description: "31-year-old adult botanist.", personality: "Bold" };
const elias = { id: "e1", name: "Elias", description: "34-year-old adult violin maker.", personality: "Shy" };
const persona = { name: "Boe", description: "29-year-old traveler." };

test("v2.12.4 long-term recall injects matching trimmed witnessed moments and stays token-efficient", () => {
  const filler = "We talked casually about the weather and walked along the quiet road for a while. ".repeat(14);
  const msgs = [
    { id: "m0", role: "user", speaker_name: "Boe", swipes: ["Remember that silver locket from Ravenshollow?"], swipe_id: 0, extra: { witnesses: ["m1", "e1"] } },
    { id: "m1", role: "assistant", speaker_id: "m1", speaker_name: "Mara", swipes: ["Mara smiled. 'I hid the silver locket from Ravenshollow under the oak floorboards.'"], swipe_id: 0, extra: { witnesses: ["m1", "e1"] } },
    // Many filler messages to force m0/m1 to be trimmed out of a small context window
    ...Array.from({ length: 16 }, (_, i) => ({
      id: "f" + i, role: i % 2 ? "assistant" : "user",
      speaker_id: i % 2 ? "m1" : null, speaker_name: i % 2 ? "Mara" : "Boe",
      swipes: [filler + "turn " + i], swipe_id: 0, extra: { witnesses: ["m1", "e1"] },
    })),
    { id: "last", role: "user", speaker_name: "Boe", swipes: ["Hey Mara, where did you hide that silver locket from Ravenshollow?"], swipe_id: 0, extra: { witnesses: ["m1", "e1"] } },
  ];
  const st = RP.normalizeStoryState({});
  const built = RP.buildRoleplayPrompt({
    character: mara, group: { id: "g1", members: [] }, groupMembers: [mara, elias],
    persona, messages: msgs, storyState: st, maxContext: 1600, maxResponseTokens: 300,
  });
  assert.ok(built.trimmedCount > 0, "older messages were trimmed");
  const allText = built.messages.map((m) => m.content).join("\n");
  assert.ok(allText.includes("[Remembered moments from earlier in this story"), "injected remembered moments block");
  assert.ok(allText.includes("oak floorboards"), "recalled specific trimmed detail");

  // Setting longTermRecall: false disables injection
  const stOff = RP.normalizeStoryState({ settings: { longTermRecall: false } });
  const builtOff = RP.buildRoleplayPrompt({
    character: mara, group: { id: "g1", members: [] }, groupMembers: [mara, elias],
    persona, messages: msgs, storyState: stOff, maxContext: 1600, maxResponseTokens: 300,
  });
  assert.ok(!builtOff.messages.map((m) => m.content).join("\n").includes("[Remembered moments"));
});

test("v2.12.4 long-term recall respects per-character private space (never recalls unwitnessed messages)", () => {
  const filler = "Routine deck maintenance and checking the rigging in the breeze. ".repeat(14);
  const msgs = [
    // Secret whispered ONLY to Mara (Elias was NOT a witness!)
    { id: "sec", role: "user", speaker_name: "Boe", swipes: ["The secret vault password for Ravenshollow is Obsidian-99."], swipe_id: 0, extra: { witnesses: ["m1"], whisper_to: "m1" } },
    ...Array.from({ length: 16 }, (_, i) => ({
      id: "f" + i, role: i % 2 ? "assistant" : "user",
      speaker_id: i % 2 ? "e1" : null, speaker_name: i % 2 ? "Elias" : "Boe",
      swipes: [filler + "turn " + i], swipe_id: 0, extra: { witnesses: ["m1", "e1"] },
    })),
    { id: "last", role: "user", speaker_name: "Boe", swipes: ["Elias, do you know the secret vault password for Ravenshollow?"], swipe_id: 0, extra: { witnesses: ["m1", "e1"] } },
  ];
  const st = RP.normalizeStoryState({ settings: { perceptionLimits: true } });
  const builtElias = RP.buildRoleplayPrompt({
    character: elias, group: { id: "g1", members: [] }, groupMembers: [mara, elias],
    persona, messages: msgs, storyState: st, maxContext: 1600, maxResponseTokens: 300,
  });
  const eliasTxt = builtElias.messages.map((m) => m.content).join("\n");
  assert.ok(!eliasTxt.includes("Obsidian-99"), "Elias must not recall Mara's private whisper");
});

test("v2.12.4 recallPastMoments supports optional embeddings cosine boost and skips unrelated messages", () => {
  const trimmed = [
    { idx: 0, id: "a", role: "user", content: "We planted lavender beside the stone well." },
    { idx: 1, id: "b", role: "assistant", content: "The blacksmith forged a brass compass." },
  ];
  const none = RP.recallPastMoments({ trimmedHistory: trimmed, recentMessages: [{ content: "Completely unrelated astronomy discussion about Saturn." }] });
  assert.equal(none.items.length, 0);

  const emb = RP.recallPastMoments({
    trimmedHistory: trimmed,
    recentMessages: [{ content: "Looking for navigation gear" }],
    queryEmbedding: [1, 0, 0],
    itemEmbeddings: { "msg:a": [0, 1, 0], "msg:b": [0.95, 0.1, 0] },
  });
  assert.equal(emb.items.length, 1);
  assert.ok(emb.items[0].text.includes("brass compass"));
});
