import test from "node:test";
import assert from "node:assert/strict";
import * as RP from "../roleplay-core.js";

const A = { id: "a", name: "Bram", description: "Bram is a gruff blacksmith." };
const B = { id: "b", name: "Mira", description: "Mira is a cheerful bard." };
const C = { id: "c", name: "Sela", description: "Sela is a quiet mage." };
const members = [A, B, C];
const messages = [
  { id: "1", role: "user", speaker_name: "Alex", content: "Hello everyone" },
  { id: "2", role: "assistant", speaker_id: "a", speaker_name: "Bram", content: "Forging." },
  { id: "3", role: "assistant", speaker_id: "b", speaker_name: "Mira", content: "Singing." },
  { id: "4", role: "assistant", speaker_id: "c", speaker_name: "Sela", content: "Studying." },
];
const nat = RP.normalizeNaturalSettings({}, {});

function build(character, join, tpl, extra = {}) {
  return RP.buildRoleplayPrompt({
    character, group: { join_mode: join, members: members.map((m) => ({ character_id: m.id })) },
    groupMembers: members, persona: { name: "Alex" }, messages, templatePreset: tpl,
    naturalSettings: nat, ...extra,
  });
}

for (const tpl of Object.keys(RP.TEMPLATE_PRESETS)) {
  for (const join of ["swap", "join"]) {
    test(`group prompt for Mira keeps only Mira's lines as assistant (${tpl}, ${join})`, () => {
      const built = build(B, join, tpl);
      const hist = built.messages.filter((m) => /^(Alex|Bram|Mira|Sela): /.test(m.content));
      const by = Object.fromEntries(hist.map((m) => [m.content.split(":")[0], m]));
      assert.equal(by.Bram.role, "user");
      assert.equal(by.Sela.role, "user");
      assert.equal(by.Alex.role, "user");
      assert.equal(by.Mira.role, "assistant");
      assert.match(by.Bram.content, /^Bram: /);
      assert.match(by.Sela.content, /^Sela: /);
      const sys = built.messages[0].content;
      assert.match(sys, /You are Mira only\. Write only Mira's next reply\. Never write as Bram, Sela, Alex\./);
      const last = built.messages[built.messages.length - 1];
      assert.equal(last.role, "system");
      assert.match(last.content, /Now write Mira's next reply, as Mira only/);
      if (built.template.mode === "instruct") assert.match(built.formattedText, /Mira: $/);
      if (join === "swap") {
        assert.match(sys, /Mira's description/);
        assert.doesNotMatch(sys, /Bram's description/);
      } else {
        assert.match(sys, /Now write the next reply as Mira/);
        assert.match(sys, /### Mira/);
      }
      assert.equal(built.naturalMeta.speakerId, "b");
    });
  }
}

test("unknown assistant speaker is not labeled as the current character", () => {
  const built = build(B, "swap", "chat_completion", {
    messages: [...messages, { id: "5", role: "assistant", content: "Mystery line." }],
  });
  const mystery = built.messages.find((m) => m.content.includes("Mystery line."));
  assert.ok(mystery);
  assert.equal(mystery.role, "user");
  assert.doesNotMatch(mystery.content, /^Mira:/);
});

test("private mind block belongs to the speaking character", () => {
  const storyState = RP.normalizeStoryState({
    settings: { characterSpaces: true },
    spaces: {
      a: { mood: "angry", goals: { longTerm: [{ text: "Bram secret forge goal" }] } },
      b: { mood: "happy", goals: { longTerm: [{ text: "Mira wants to sing" }] } },
    },
  });
  const built = build(B, "swap", "chat_completion", { storyState });
  const sys = built.messages.map((m) => m.content).join("\n");
  assert.match(sys, /PRIVATE MIND OF MIRA/);
  assert.match(sys, /Mira wants to sing/);
  assert.doesNotMatch(sys, /Bram secret forge goal/);
  assert.doesNotMatch(sys, /PRIVATE MIND OF BRAM/);
});

test("cleaner reports another character's leading name label", () => {
  const cleaned = RP.cleanReplyText("Bram: I forge blades.", { speakerName: "Mira", userName: "Alex", otherNames: ["Bram", "Sela"] });
  assert.equal(cleaned.leadingOtherName, "Bram");
  assert.equal(cleaned.text, "I forge blades.");
  const own = RP.cleanReplyText("Mira: Hello.", { speakerName: "Mira", userName: "Alex", otherNames: ["Bram", "Sela"] });
  assert.equal(own.leadingOtherName, "");
  assert.equal(own.text, "Hello.");
  const rr = RP.rerouteLeadingOtherSpeaker(cleaned, { speaker: B, members });
  assert.equal(rr.rerouted, true);
  assert.equal(rr.speaker.id, "a");
});

test("name matching does not confuse shared prefixes", () => {
  const chars = [{ id: "1", name: "Ann" }, { id: "2", name: "Anna" }, { id: "3", name: "Mira" }, { id: "4", name: "Mirabel" }];
  assert.equal(RP.matchCharacterByName("Ann", chars)?.id, "1");
  assert.equal(RP.matchCharacterByName("Anna", chars)?.id, "2");
  assert.equal(RP.matchCharacterByName("An", chars), null);
  assert.equal(RP.matchCharacterByName("Mir", chars), null);
  assert.equal(RP.matchCharacterByName("Mira", chars)?.id, "3");
  assert.equal(RP.matchCharacterByName("Mirabel", chars)?.id, "4");
});

test("1:1 chats keep assistant role for the character", () => {
  const built = RP.buildRoleplayPrompt({
    character: B, persona: { name: "Alex" },
    messages: [
      { id: "1", role: "user", content: "Hi" },
      { id: "2", role: "assistant", speaker_id: "b", speaker_name: "Mira", content: "Hello." },
    ],
    naturalSettings: nat,
  });
  const reply = built.messages.find((m) => m.content.includes("Hello."));
  assert.equal(reply.role, "assistant");
  assert.ok(!built.messages.some((m) => /Now write Mira's next reply, as Mira only/.test(m.content)));
});

test("reasoning-only and thought-only replies count as empty", () => {
  assert.equal(RP.isEmptyVisibleReply("<think>Jenny wonders</think>"), true);
  assert.equal(RP.isEmptyVisibleReply("<thought>hmm</thought>"), true);
  assert.equal(RP.isEmptyVisibleReply("Jenny:"), true);
  assert.equal(RP.isEmptyVisibleReply("<think>x</think>\nHello."), false);
});

test("empty prior character turn is dropped from the next speaker's prompt", () => {
  const J = { id: "j", name: "Jenny", description: "Jenny reads." };
  const L = { id: "l", name: "Lucy", description: "Lucy helps." };
  const built = RP.buildRoleplayPrompt({
    character: L, group: { join_mode: "swap", members: [] }, groupMembers: [J, L], persona: { name: "Boe" },
    messages: [
      { id: "1", role: "user", speaker_name: "Boe", content: "I'm home. Can you come help?" },
      { id: "2", role: "assistant", speaker_id: "j", speaker_name: "Jenny", content: "<think>Jenny wonders whether to get up.</think>" },
    ],
    naturalSettings: RP.normalizeNaturalSettings({}, {}),
  });
  assert.ok(!built.messages.some((m) => /Jenny:/.test(m.content) && m.role !== "system"));
  const last = built.messages[built.messages.length - 1];
  assert.match(last.content, /Now write Lucy's next reply, as Lucy only/);
  assert.ok(!built.messages.some((m) => m.role === "assistant"));
});

test("identity bleed detects narration that starts as another character", () => {
  const lucy = "Jenny abandoned her book at the sound of the door unlocking, padding silently from the living room to find Boe unpacking.";
  assert.equal(RP.detectIdentityBleed(lucy, { speakerName: "Lucy", otherNames: ["Jenny", "Boe"] }).bleed, true);
  assert.equal(RP.detectIdentityBleed("Lucy smiled at Jenny.", { speakerName: "Lucy", otherNames: ["Jenny"] }).bleed, false);
  assert.equal(RP.detectIdentityBleed("Jenny, can you help?", { speakerName: "Lucy", otherNames: ["Jenny"] }).bleed, false);
  const retry = RP.identityRetryMessages([{ role: "system", content: "base" }], "Lucy", "Jenny");
  assert.match(retry.at(-1).content, /You are Lucy/);
  assert.equal(RP.normalizeNaturalSettings({}, {}).identityCheck, true);
});
