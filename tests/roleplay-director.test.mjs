import test from "node:test";
import assert from "node:assert/strict";
import * as RP from "../roleplay-core.js";

const mara = { id: "m1", name: "Mara", description: "31-year-old adult botanist.", personality: "Bold" };
const elias = { id: "e1", name: "Elias", description: "34-year-old adult violin maker.", personality: "Shy" };
const persona = { name: "Boe", description: "29-year-old traveler." };
const msgs = [{ role: "user", speaker_name: "Boe", swipes: ["We step into the greenhouse."], swipe_id: 0 }];

test("v2.12.5 plot director defaults to subtle every 4 turns and normalizes invalid values", () => {
  const def = RP.normalizeStorySettings({});
  assert.equal(def.plotDirector, "subtle");
  assert.equal(def.plotDirectorEvery, 4);
  assert.equal(RP.normalizeStorySettings({ plotDirector: "active", plotDirectorEvery: 6 }).plotDirector, "active");
  assert.equal(RP.normalizeStorySettings({ plotDirector: "off" }).plotDirector, "off");
  assert.equal(RP.normalizeStorySettings({ plotDirector: "invalid" }).plotDirector, "subtle");
});

test("v2.12.5 shouldRunPlotDirector respects mode and cadence", () => {
  assert.equal(RP.shouldRunPlotDirector({ settings: { plotDirector: "off" } }, 8), false);
  assert.equal(RP.shouldRunPlotDirector({ settings: { plotDirector: "subtle", plotDirectorEvery: 4 } }, 1), false);
  assert.equal(RP.shouldRunPlotDirector({ settings: { plotDirector: "subtle", plotDirectorEvery: 4 }, director: { turn: 0 } }, 4), true);
  assert.equal(RP.shouldRunPlotDirector({ settings: { plotDirector: "subtle", plotDirectorEvery: 4 }, director: { turn: 4 } }, 6), false);
  assert.equal(RP.shouldRunPlotDirector({ settings: { plotDirector: "subtle", plotDirectorEvery: 4 }, director: { turn: 4 } }, 8), true);
});

test("v2.12.5 plot director prompt, parser, and injection preserve character agency", () => {
  const st = RP.normalizeStoryState({
    settings: { plotDirector: "subtle" },
    director: { note: "Let a quiet knock at the glass door interrupt the lull.", tension: "rising", beat: "interruption", setup: "the missing ledger", turn: 4 },
  });
  const p = RP.buildPlotDirectorPrompt({ storyState: st, characters: [mara], recentMessages: msgs, userName: "Boe" });
  assert.ok(p[0].content.includes("NEVER force a character to act out of character"));

  const parsed = RP.parsePlotDirectorResult('{"note":"A distant bell tolls.","tension":"rising","beat":"tension","setup":"harbor fog"}');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.note, "A distant bell tolls.");

  const main = RP.buildRoleplayPrompt({ character: mara, persona, messages: msgs, storyState: st }).messages.map((m) => m.content).join("\n");
  const priv = RP.buildPrivateChatPrompt({ character: elias, groupMembers: [mara, elias], persona, privateEntries: [], scanMessages: msgs, storyState: st }).messages.map((m) => m.content).join("\n");
  const narr = RP.buildNarratorPrompt({ groupMembers: [mara, elias], persona, messages: msgs, storyState: st }).messages.map((m) => m.content).join("\n");
  for (const [lbl, t] of [["main", main], ["private", priv], ["narrator", narr]]) {
    assert.ok(t.includes("quiet knock at the glass door"), lbl + " has director note");
    assert.ok(t.includes("NEVER override character agency"), lbl + " protects agency");
  }

  // Off mode injects nothing
  const stOff = RP.normalizeStoryState({ settings: { plotDirector: "off" }, director: st.director });
  const mainOff = RP.buildRoleplayPrompt({ character: mara, persona, messages: msgs, storyState: stOff }).messages.map((m) => m.content).join("\n");
  assert.ok(!mainOff.includes("quiet knock at the glass door"));
});
