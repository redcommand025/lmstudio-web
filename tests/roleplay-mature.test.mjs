
import test from "node:test";
import assert from "node:assert/strict";
import * as RP from "../roleplay-core.js";

const jenny = { id: "j", name: "Jenny", description: "Jenny is a cheerful 27-year-old woman.", personality: "warm, playful" };
const lucy = { id: "l", name: "Lucy", description: "Lucy is a 30-year-old woman.", personality: "quiet, reserved" };
const persona = { name: "Boe", description: "A 29-year-old man." };
const msgs = [{ role: "user", speaker_name: "Boe", swipes: ["I sit beside you on the couch."], swipe_id: 0 }];
const text = (b) => b.messages.map((m) => m.content).join("\n");
const st = (matureContent) => RP.normalizeStoryState(matureContent === undefined ? {} : { settings: { matureContent } });

test("v2.12.0 mature content setting normalizes; unset means fits", () => {
  assert.equal(RP.normalizeStorySettings({}).matureContent, "fits");
  assert.equal(RP.normalizeStorySettings({ matureContent: "explicit" }).matureContent, "explicit");
  assert.equal(RP.normalizeStorySettings({ matureContent: "off" }).matureContent, "off");
  assert.equal(RP.normalizeStorySettings({ matureContent: "bogus" }).matureContent, "fits");
  assert.equal(RP.normalizeStorySettings(null).matureContent, "fits");
});

for (const mode of ["fits", "explicit", "off"]) {
  test("v2.12.0 mature content '" + mode + "' injected in main, private, narrator prompts", () => {
    const storyState = st(mode);
    const main = text(RP.buildRoleplayPrompt({ character: jenny, persona, messages: msgs, storyState }));
    const group = text(RP.buildRoleplayPrompt({ character: jenny, group: { id: "g", members: [] }, groupMembers: [jenny, lucy], persona, messages: msgs, storyState }));
    const priv = text(RP.buildPrivateChatPrompt({ character: lucy, groupMembers: [jenny, lucy], persona, privateEntries: [], scanMessages: msgs, storyState }));
    const narr = text(RP.buildNarratorPrompt({ groupMembers: [jenny, lucy], persona, messages: msgs, storyState }));
    for (const [label, t] of [["main", main], ["group", group], ["private", priv], ["narrator", narr]]) {
      assert.ok(t.includes("sexual content only ever involves adults (18+)"), label + " adults rule");
      assert.ok(t.includes("Never put minors or childlike characters in sexual content or sexualize them"), label + " minors rule");
      if (mode === "off") {
        assert.ok(t.includes("[Mature content: Off]"), label + " off");
        assert.ok(!t.includes("no euphemism, no fade-to-black"), label + " off not explicit");
      } else {
        assert.ok(t.includes(mode === "explicit" ? "[Mature content: Explicit]" : "[Mature content: When it fits the scene]"), label + " mode label");
        assert.ok(t.includes("no euphemism, no fade-to-black"), label + " vivid");
        assert.ok(t.includes("A shy character stays shy, a dominant one stays dominant"), label + " in character");
        assert.ok(t.includes("Never force or inject sexual content where it does not fit"), label + " no forcing");
      }
    }
  });
}

test("v2.12.0 unset story settings behave as 'When it fits the scene'", () => {
  const main = text(RP.buildRoleplayPrompt({ character: jenny, persona, messages: msgs, storyState: st(undefined) }));
  assert.ok(main.includes("[Mature content: When it fits the scene]"));
  const none = text(RP.buildRoleplayPrompt({ character: jenny, persona, messages: msgs }));
  assert.ok(none.includes("[Mature content: When it fits the scene]"));
});

test("v2.12.0 adults-only rule targets sexual content only and keeps child characters normal otherwise", () => {
  for (const mode of ["off", "fits", "explicit"]) {
    const storyState = st(mode);
    const texts = [
      text(RP.buildRoleplayPrompt({ character: jenny, persona, messages: msgs, storyState })),
      text(RP.buildPrivateChatPrompt({ character: lucy, groupMembers: [jenny, lucy], persona, privateEntries: [], scanMessages: msgs, storyState })),
      text(RP.buildNarratorPrompt({ groupMembers: [jenny, lucy], persona, messages: msgs, storyState })),
    ];
    for (const t of texts) {
      assert.ok(t.includes("Hard rule, for sexual content only: sexual content only ever involves adults (18+)"));
      assert.ok(t.includes("Never put minors or childlike characters in sexual content or sexualize them"));
      assert.ok(t.includes("keep adult characters' sexual or explicit moments apart from them"));
      assert.ok(t.includes("still exist, talk, and act normally in non-sexual roles"));
      assert.ok(t.includes("never refuse, remove, age up, or sanitize them"));
      assert.ok(!/as a real adult person/.test(t), "does not describe every character as an adult");
    }
  }
});
