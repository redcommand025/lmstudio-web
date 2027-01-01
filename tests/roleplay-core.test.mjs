import test from "node:test";
import assert from "node:assert/strict";
import * as RP from "../roleplay-core.js";

function makeRng(vals) {
  let i = 0;
  return () => vals[i++ % vals.length];
}

test("Character Card V2/V3 JSON & PNG round-trips with embedded character_book + TavernAI/Pygmalion", () => {
  const char = {
    name: "Aria Starweaver",
    description: "An astral cartographer aboard the Silver Comet.",
    personality: "Curious, witty, fiercely loyal.",
    scenario: "{{user}} meets {{char}} in the observatory.",
    first_mes: "*Aria looks up from her brass astrolabe.* Welcome aboard, {{user}}!",
    alternate_greetings: ["*She waves from the helm.* Ready to jump?", "*Quietly sketching star charts.*"],
    mes_example: "<START>\n{{user}}: Where are we?\n{{char}}: Three parsecs past the Veil.",
    system_prompt: "Stay grounded in space-opera tone.",
    post_history_instructions: "Keep replies vivid and concise.",
    creator_notes: "Best with temp 0.85",
    tags: ["sci-fi", "navigator", "space"],
    depth_prompt: { prompt: "Remember Aria fears the Void.", depth: 3, role: "system" },
    talkativeness: 0.75,
    favorite: true,
  };
  const book = { name: "Silver Comet Lore", scan_depth: 6, token_budget: 800, recursive: true };
  const entries = [{
    uid: 1, comment: "The Veil", keys: ["veil", "nebula"], secondary_keys: ["parsecs"],
    selective: true, selective_logic: "AND_ANY", content: "The Veil is a glowing rift.",
    position: "after_char", insertion_order: 150, sticky: 2, cooldown: 1, delay: 0,
  }];

  // V2 JSON round-trip
  const v2 = RP.exportCharacterCardJson(char, book, entries, 2);
  assert.equal(v2.spec, "chara_card_v2");
  const impV2 = RP.importCharacterCardJson(v2);
  assert.equal(impV2.character.name, "Aria Starweaver");
  assert.equal(impV2.character.alternate_greetings.length, 2);
  assert.equal(impV2.character.talkativeness, 0.75);
  assert.equal(impV2.character.depth_prompt.depth, 3);
  assert.equal(impV2.lorebook.entries.length, 1);
  assert.equal(impV2.lorebook.entries[0].sticky, 2);

  // V3 JSON round-trip
  const v3 = RP.exportCharacterCardJson(char, book, entries, 3);
  assert.equal(v3.spec, "chara_card_v3");
  const impV3 = RP.importCharacterCardJson(v3);
  assert.equal(impV3.spec, "chara_card_v3");
  assert.equal(impV3.character.name, "Aria Starweaver");
  assert.equal(impV3.lorebook.entries[0].comment, "The Veil");

  // PNG round-trip (embeds both chara V2 and ccv3 V3 chunks)
  const png = RP.exportCharacterCardPng(RP.DEFAULT_PNG_1X1, char, book, entries);
  assert.ok(RP.isPng(png));
  const chunks = RP.parsePngTextChunks(png);
  assert.ok(chunks.chara && chunks.ccv3);
  const impPng = RP.importCharacterCardPng(png);
  assert.equal(impPng.character.name, "Aria Starweaver");
  assert.deepEqual(impPng.character.tags, ["sci-fi", "navigator", "space"]);
  assert.equal(impPng.lorebook.entries[0].position, "after_char");

  // Legacy Pygmalion / TavernAI JSON
  const pyg = RP.importCharacterCardJson({
    char_name: "Kael", char_persona: "A weary blacksmith.", world_scenario: "Ironhold forge.",
    char_greeting: "Need a blade?", example_dialogue: "<START>\n<USER>: Hi\n<BOT>: Aye.",
  });
  assert.equal(pyg.character.name, "Kael");
  assert.equal(pyg.character.description, "A weary blacksmith.");
  assert.equal(pyg.character.scenario, "Ironhold forge.");
  assert.equal(pyg.character.first_mes, "Need a blade?");
});

test("Macro expansion covers char, user, group, random, roll, time/date, idle, lastMessage, comments", () => {
  const now = new Date("2026-12-30T15:30:00Z");
  const msgs = [
    { role: "user", swipes: ["Hello team!"], swipe_id: 0, created_at: "2026-12-30T15:10:00Z" },
    { role: "assistant", speaker_name: "Aria", swipes: ["Ready when you are."], swipe_id: 0, created_at: "2026-12-30T15:25:00Z" },
  ];
  const out = RP.expandMacros(
    "{{// hidden note}}{{char}} greets {{user}} in {{group}}! Pick={{random::red::blue::green}} Roll={{roll:2d6+3}} Date={{isodate}} Idle={{idle_duration}} Last={{lastMessage}} UserLast={{lastUserMessage}} <USER>/<BOT>",
    { char: "Aria", user: "Rowan", group: ["Aria", "Bram"], messages: msgs, now, rng: makeRng([0.5, 0.0, 0.9]) }
  );
  assert.ok(!out.includes("hidden note"));
  assert.ok(out.includes("Aria greets Rowan in Aria, Bram!"));
  assert.ok(out.includes("Pick=blue"));
  assert.ok(out.includes("Roll=10")); // 1 + 6 + 3 = 10
  assert.ok(out.includes("Date=2026-12-30"));
  assert.ok(out.includes("Idle=5 minutes"));
  assert.ok(out.includes("Last=Ready when you are."));
  assert.ok(out.includes("UserLast=Hello team!"));
  assert.ok(out.includes("Rowan/Aria"));
});

test("Lorebook engine: selective logic, regex, case/whole-word, recursion, budget, groups, timed effects, positions", () => {
  const book = {
    id: "b1", name: "Realm", scan_depth: 4, token_budget: 1000, recursive: true, max_recursion: 4,
    entries: [
      { uid: 1, comment: "Constant", constant: true, content: "Always active.", position: "before_char", insertion_order: 200 },
      { uid: 2, comment: "AND_ALL", keys: ["dragon"], secondary_keys: ["fire", "scale"], selective: true, selective_logic: "AND_ALL", content: "Ancient wyrm lore mentioning Citadel.", position: "after_char", insertion_order: 150 },
      { uid: 3, comment: "NOT_ANY", keys: ["dragon"], secondary_keys: ["ice"], selective: true, selective_logic: "NOT_ANY", content: "No ice dragons here.", position: "before_examples", insertion_order: 140 },
      { uid: 4, comment: "NOT_ALL", keys: ["dragon"], secondary_keys: ["fire", "water"], selective: true, selective_logic: "NOT_ALL", content: "Missing water.", position: "after_examples", insertion_order: 130 },
      { uid: 5, comment: "Regex+WholeWord", keys: ["/wyrm\\s+king/i"], content: "Wyrm King decree.", position: "an_top", insertion_order: 120 },
      { uid: 6, comment: "CaseSensitive", keys: ["SunBlade"], case_sensitive: true, match_whole_words: true, content: "Legendary SunBlade.", position: "an_bottom", insertion_order: 110 },
      { uid: 7, comment: "RecursiveTarget", keys: ["citadel"], delay_until_recursion: true, content: "Citadel of Glass.", position: "at_depth", depth: 2, role: "system", insertion_order: 100 },
      { uid: 8, comment: "NoRecurse", keys: ["citadel"], exclude_recursion: true, content: "Should not trigger via recursion.", insertion_order: 95 },
      { uid: 9, comment: "GroupA", keys: ["dragon"], grp: "mood", group_weight: 10, content: "Mood A", insertion_order: 90 },
      { uid: 10, comment: "GroupB", keys: ["dragon"], grp: "mood", group_weight: 90, group_override: true, content: "Mood B wins", insertion_order: 92 },
      { uid: 11, comment: "StickyEntry", keys: ["relic"], sticky: 2, cooldown: 2, content: "Relic glows.", insertion_order: 85 },
      { uid: 12, comment: "DelayedEntry", keys: ["dragon"], delay: 5, content: "Late game secret.", insertion_order: 80 },
      { uid: 13, comment: "ProbZero", keys: ["dragon"], probability: 0, use_probability: true, content: "Never fires.", insertion_order: 75 },
    ],
  };
  const msgs = [
    { role: "user", swipes: ["The dragon breathes fire over a scale of the Wyrm King near SunBlade and the relic!"], swipe_id: 0 },
  ];
  const r1 = RP.evaluateLorebooks([book], msgs, { rng: makeRng([0.5]) });
  const names1 = r1.activated.map((a) => a.entry.comment);
  assert.ok(names1.includes("Constant"));
  assert.ok(names1.includes("AND_ALL"));
  assert.ok(names1.includes("NOT_ANY"));
  assert.ok(names1.includes("NOT_ALL"));
  assert.ok(names1.includes("Regex+WholeWord"));
  assert.ok(names1.includes("CaseSensitive"));
  assert.ok(names1.includes("RecursiveTarget"), "delay_until_recursion should trigger on pass 1 from AND_ALL content");
  assert.ok(!names1.includes("NoRecurse"), "exclude_recursion should not trigger on pass 1");
  assert.ok(names1.includes("GroupB") && !names1.includes("GroupA"), "group_override should pick GroupB");
  assert.ok(names1.includes("StickyEntry"));
  assert.ok(!names1.includes("DelayedEntry"), "delay: 5 should block when msgCount=1");
  assert.ok(!names1.includes("ProbZero"), "probability 0 should skip");
  assert.equal(r1.skippedGroup.length, 1);
  assert.equal(r1.skippedDelay.length, 1);
  assert.equal(r1.skippedProb.length, 1);

  // Turn 2: no keywords at all -> StickyEntry still active via sticky!
  const r2 = RP.evaluateLorebooks([book], [{ role: "user", swipes: ["Quiet evening."], swipe_id: 0 }], { timedState: r1.nextTimedState });
  assert.ok(r2.activated.some((a) => a.entry.comment === "StickyEntry" && a.reason === "sticky"));
  // Turn 3: sticky finishes (rem 1->0 -> enters cooldown=2)
  const r3 = RP.evaluateLorebooks([book], [{ role: "user", swipes: ["Quiet night."], swipe_id: 0 }], { timedState: r2.nextTimedState });
  assert.ok(r3.activated.some((a) => a.entry.comment === "StickyEntry" && a.reason === "sticky"));
  // Turn 4: keyword "relic" appears, but entry is on cooldown!
  const r4 = RP.evaluateLorebooks([book], [{ role: "user", swipes: ["Look at the relic!"], swipe_id: 0 }], { timedState: r3.nextTimedState });
  assert.ok(!r4.activated.some((a) => a.entry.comment === "StickyEntry"));
  assert.equal(r4.skippedCooldown.length, 1);

  // Token budget enforcement
  const rBudget = RP.evaluateLorebooks([{
    name: "Tight", token_budget: 10, entries: [
      { uid: 1, comment: "High", keys: ["x"], insertion_order: 200, content: "12345678901234567890" }, // 5 tokens
      { uid: 2, comment: "Low", keys: ["x"], insertion_order: 100, content: "1234567890123456789012345678901234567890" }, // 10 tokens -> over budget
    ],
  }], [{ role: "user", swipes: ["x"], swipe_id: 0 }]);
  assert.deepEqual(rBudget.activated.map((a) => a.entry.comment), ["High"]);
  assert.equal(rBudget.skippedBudget.length, 1);

  // SillyTavern lorebook JSON import/export round-trip
  const exp = RP.exportLorebookJson(book, book.entries);
  const imp = RP.importLorebookJson(exp);
  assert.equal(imp.entries.length, book.entries.length);
  assert.equal(imp.entries.find((e) => e.comment === "AND_ALL").selective_logic, "AND_ALL");
});

test("Prompt builder for all 6 templates, group swap/join, author note, persona, summary, pins & budget", () => {
  const c1 = { id: "c1", name: "Aria", description: "Navigator.", personality: "Bold.", scenario: "Bridge." };
  const c2 = { id: "c2", name: "Bram", description: "Engineer.", personality: "Stoic.", scenario: "Engine room." };
  const persona = { name: "Rowan", description: "Captain of the ship.", position: "at_depth", depth: 1, role: "system" };
  const msgs = [
    { id: "m1", role: "user", swipes: ["Old pinned oath: Never abandon the crew."], swipe_id: 0, pinned: true },
    { id: "m2", role: "assistant", speaker_name: "Aria", swipes: ["Hidden debug line."], swipe_id: 0, hidden: true },
    { id: "m3", role: "user", swipes: ["Filler ".repeat(80)], swipe_id: 0 },
    { id: "m4", role: "assistant", speaker_name: "Bram", swipes: ["Reactor is steady."], swipe_id: 0 },
  ];
  for (const tplId of Object.keys(RP.TEMPLATE_PRESETS)) {
    const built = RP.buildRoleplayPrompt({
      character: c1, group: { join_mode: "join", scenario_override: "Red alert!" }, groupMembers: [c1, c2],
      persona, messages: msgs, authorNote: { text: "Keep tension high.", depth: 1, frequency: 1, role: "system" },
      summary: "They survived the nebula ambush.", memoryNotes: [{ text: "Rowan lost his compass." }],
      templatePreset: tplId, maxContext: 760, maxResponseTokens: 128,
    });
    assert.ok(built.messages.length >= 3, "template " + tplId + " builds messages");
    assert.ok(built.formattedText.includes("Aria") && built.formattedText.includes("Bram"), "join mode includes both chars");
    assert.ok(built.formattedText.includes("Red alert!"), "group scenario override applied");
    assert.ok(built.formattedText.includes("Keep tension high."), "author note injected");
    assert.ok(built.formattedText.includes("survived the nebula ambush"), "summary injected");
    assert.ok(built.formattedText.includes("lost his compass"), "memory note injected");
    assert.ok(built.formattedText.includes("Old pinned oath"), "pinned message preserved despite tight budget");
    assert.ok(!built.formattedText.includes("Hidden debug line"), "hidden message excluded");
    assert.equal(built.pinnedKept, 1);
  }
});

test("Group turn order: natural (mentions + talkativeness), list round-robin, manual, pooled, muted", () => {
  const chars = new Map([
    ["a", { id: "a", name: "Aria", talkativeness: 0.9 }],
    ["b", { id: "b", name: "Bram", talkativeness: 0.2 }],
    ["c", { id: "c", name: "Cora", talkativeness: 0.5 }],
  ]);
  const baseGroup = { members: [{ character_id: "a", muted: false }, { character_id: "b", muted: false }, { character_id: "c", muted: true }] };

  // Natural: mention Bram -> picks Bram
  const n1 = RP.pickNextSpeaker({ ...baseGroup, activation_strategy: "natural" }, chars, [{ role: "user", swipes: ["Hey Bram, check the valves."], swipe_id: 0 }]);
  assert.equal(n1.id, "b");

  // Round-robin: after a -> b; after b -> a (since c is muted)
  const l1 = RP.pickNextSpeaker({ ...baseGroup, activation_strategy: "list" }, chars, [{ role: "assistant", speaker_id: "a", swipes: ["Hi"], swipe_id: 0 }]);
  assert.equal(l1.id, "b");
  const l2 = RP.pickNextSpeaker({ ...baseGroup, activation_strategy: "list" }, chars, [{ role: "assistant", speaker_id: "b", swipes: ["Yo"], swipe_id: 0 }]);
  assert.equal(l2.id, "a");

  // Manual returns null unless forced
  assert.equal(RP.pickNextSpeaker({ ...baseGroup, activation_strategy: "manual" }, chars, []), null);
  assert.equal(RP.pickNextSpeaker({ ...baseGroup, activation_strategy: "manual" }, chars, [], { forceCharId: "b" }).id, "b");

  // Pooled skips last speaker
  const p1 = RP.pickNextSpeaker({ ...baseGroup, activation_strategy: "pooled" }, chars, [{ role: "assistant", speaker_id: "a", swipes: ["Hi"], swipe_id: 0 }], { rng: makeRng([0.1]) });
  assert.equal(p1.id, "b");
});

test("Swipes, branching, summarization trigger, JSONL round-trip, and slash commands", () => {
  let m = { id: "m1", role: "assistant", speaker_name: "Aria", swipes: ["First take"], swipe_id: 0 };
  m = RP.addSwipe(m, "Second take");
  assert.equal(RP.activeSwipeText(m), "Second take");
  m = RP.setSwipe(m, -1);
  assert.equal(RP.activeSwipeText(m), "First take");

  const thread = [
    { id: "m1", role: "assistant", speaker_name: "Aria", swipes: ["Hello"], swipe_id: 0 },
    { id: "m2", role: "user", swipes: ["Go left"], swipe_id: 0 },
    { id: "m3", role: "assistant", speaker_name: "Aria", swipes: ["Left it is"], swipe_id: 0 },
  ];
  const forked = RP.forkMessagesAt(thread, "m2");
  assert.equal(forked.length, 2);
  assert.equal(RP.activeSwipeText(forked[1]), "Go left");

  // Summarization trigger
  const longThread = Array.from({ length: 14 }, (_, i) => ({ id: "id-" + i, role: i % 2 ? "assistant" : "user", swipes: ["Turn " + i], swipe_id: 0 }));
  const sumCheck = RP.shouldSummarize(longThread, { every: 12, keepRecent: 6, auto: true });
  assert.equal(sumCheck.needed, true);
  assert.equal(sumCheck.slice.length, 8);
  assert.equal(sumCheck.upToId, "id-7");
  const sumCheckAfter = RP.shouldSummarize(longThread, { summaryUpToId: "id-7", every: 12, keepRecent: 6, auto: true });
  assert.equal(sumCheckAfter.needed, false);

  // JSONL export & import round-trip
  const jsonl = RP.exportChatJsonl({ title: "Star Voyage", summary: "Summary text" }, [m, thread[1]], { userName: "Rowan", charName: "Aria" });
  const parsed = RP.importChatJsonl(jsonl);
  assert.equal(parsed.meta.user_name, "Rowan");
  assert.equal(parsed.meta.chat_metadata.summary, "Summary text");
  assert.equal(parsed.messages.length, 2);
  assert.deepEqual(parsed.messages[0].swipes, ["First take", "Second take"]);
  assert.equal(parsed.messages[0].swipe_id, 0);

  // Slash commands
  assert.deepEqual(RP.parseSlashCommand('/as "Aria Starweaver" smile softly'), { cmd: "as", target: "Aria Starweaver", text: "smile softly" });
  assert.deepEqual(RP.parseSlashCommand("/roll 2d20+5"), { cmd: "roll", arg: "2d20+5" });
  assert.deepEqual(RP.parseSlashCommand("/memory add Rowan found the key"), { cmd: "memory", arg: "add Rowan found the key" });
  assert.equal(RP.parseSlashCommand("normal message"), null);
});


// =============================================================================
// v2.6.0 Natural Group Conversations Unit Tests
// =============================================================================

test("Natural 1 & 2: Speaker-decision prompt, JSON/fuzzy parsing, fallback, multi/zero & direct-question force", () => {
  const bram = RP.normalizeCharacter({ id: "b1", name: "Bram Ironwood", personality: "gruff, loyal", talkativeness: 0.7 });
  const cora = RP.normalizeCharacter({ id: "c1", name: "Cora Vance", personality: "witty, observant", talkativeness: 0.6 });
  const rowan = RP.normalizeCharacter({ id: "r1", name: "Rowan", personality: "quiet, stoic", talkativeness: 0.2 });
  const charsById = new Map([[bram.id, bram], [cora.id, cora], [rowan.id, rowan]]);
  const group = {
    id: "g1", name: "Tavern", activation_strategy: "natural_smart",
    members: [
      { character_id: "b1", muted: false, talkativeness: 0.7 },
      { character_id: "c1", muted: false, talkativeness: 0.6 },
      { character_id: "r1", muted: false, talkativeness: 0.2 },
    ],
  };

  // Direct question detection
  assert.equal(RP.isDirectQuestion("Bram, where did you hide the key?", [bram, cora]), true);
  assert.equal(RP.isDirectQuestion("What do you all think about this", [bram, cora]), true);
  assert.equal(RP.isDirectQuestion("*The rain patters softly against the windowpane.*", [bram, cora]), false);

  // Prompt includes present & absent characters and mustReply flag
  const qMsgs = [{ role: "user", speaker_name: "Alex", swipes: ["Bram, what happened to the map?"], swipe_id: 0 }];
  const decPrompt = RP.buildSpeakerDecisionPrompt({
    group, charactersById: charsById, presentIds: ["b1", "c1"], messages: qMsgs, persona: { name: "Alex" },
  });
  assert.equal(decPrompt.mustReply, true);
  assert.ok(decPrompt.messages[1].content.includes("Bram Ironwood"));
  assert.ok(decPrompt.messages[1].content.includes("Rowan [ABSENT]"));

  // Parse valid multi-speaker JSON (respects cap)
  const parsedMulti = RP.parseSpeakerDecision(
    '```json\n{"speakers":["Bram","Cora","Rowan"],"reason":"Bram answers, Cora chimes in","events":[]}\n```',
    { presentChars: [bram, cora], allChars: [bram, cora, rowan], maxSpeakers: 2, allowNoReply: true, multiReply: true }
  );
  assert.equal(parsedMulti.ok, true);
  assert.equal(parsedMulti.needsFallback, false);
  assert.deepEqual(parsedMulti.speakerIds, ["b1", "c1"]); // Rowan is absent so excluded

  // Fuzzy name match (typo "Braam")
  const parsedFuzzy = RP.parseSpeakerDecision('{"speakers":["Braam"],"reason":"addressed"}', {
    presentChars: [bram, cora], allChars: [bram, cora, rowan],
  });
  assert.deepEqual(parsedFuzzy.speakerIds, ["b1"]);

  // Zero-speaker allowed on narration
  const parsedNone = RP.parseSpeakerDecision('{"speakers":[],"reason":"pure narration"}', {
    presentChars: [bram, cora], allChars: [bram, cora, rowan], allowNoReply: true, forceAtLeastOne: false,
  });
  assert.equal(parsedNone.ok, true);
  assert.equal(parsedNone.needsFallback, false);
  assert.equal(parsedNone.speakers.length, 0);

  // Zero-speaker triggers fallback when forceAtLeastOne (direct question) is true
  const parsedForced = RP.parseSpeakerDecision('{"speakers":[],"reason":"quiet"}', {
    presentChars: [bram, cora], allChars: [bram, cora, rowan], allowNoReply: true, forceAtLeastOne: true,
  });
  assert.equal(parsedForced.needsFallback, true);

  // Garbage output triggers fallback
  const parsedGarbage = RP.parseSpeakerDecision("I cannot decide right now sorry!", {
    presentChars: [bram, cora], allChars: [bram, cora, rowan],
  });
  assert.equal(parsedGarbage.ok, false);
  assert.equal(parsedGarbage.needsFallback, true);

  // multiReply: false caps at 1 speaker
  const parsedSingle = RP.parseSpeakerDecision('{"speakers":["Bram","Cora"]}', {
    presentChars: [bram, cora], allChars: [bram, cora, rowan], multiReply: false,
  });
  assert.deepEqual(parsedSingle.speakerIds, ["b1"]);
});

test("Natural 3: Scene presence filtering, enter/leave events, Join mode exclusion & slash commands", () => {
  const bram = RP.normalizeCharacter({ id: "b1", name: "Bram", description: "Blacksmith" });
  const cora = RP.normalizeCharacter({ id: "c1", name: "Cora", description: "Scout" });
  const rowan = RP.normalizeCharacter({ id: "r1", name: "Rowan", description: "Alchemist" });
  const charsById = new Map([[bram.id, bram], [cora.id, cora], [rowan.id, rowan]]);
  const group = {
    id: "g1", name: "Camp", activation_strategy: "natural", join_mode: "join",
    members: [{ character_id: "b1" }, { character_id: "c1" }, { character_id: "r1" }],
  };

  // Default: all present
  const defPres = RP.resolvePresenceIds(group, {});
  assert.deepEqual([...defPres].sort(), ["b1", "c1", "r1"]);

  // Leave event removes Bram; enter adds back
  const afterLeave = RP.applyPresenceEvent(defPres, ["b1", "c1", "r1"], "b1", "leave");
  assert.ok(!afterLeave.includes("b1"));
  const afterEnter = RP.applyPresenceEvent(afterLeave, ["b1", "c1", "r1"], "b1", "enter");
  assert.ok(afterEnter.includes("b1"));

  // pickNextSpeaker skips absent member even if mentioned
  const picked = RP.pickNextSpeaker(group, charsById, [
    { role: "user", swipes: ["Hey Bram, what do you think?"], swipe_id: 0 },
  ], { presentIds: ["c1", "r1"], rng: () => 0.1 });
  assert.ok(picked && picked.id !== "b1");

  // Auto-detected enter event allows entering character to speak in same turn
  const withEnter = RP.parseSpeakerDecision(
    '{"speakers":["Rowan"],"events":[{"char":"Rowan","action":"enter"}]}',
    { presentChars: [bram, cora], allChars: [bram, cora, rowan], autoDetectPresence: true }
  );
  assert.equal(withEnter.events.length, 1);
  assert.equal(withEnter.events[0].action, "enter");
  assert.deepEqual(withEnter.speakerIds, ["r1"]);

  // Join mode prompt excludes absent character's card
  const prompt = RP.buildRoleplayPrompt({
    character: cora, group, groupMembers: [bram, cora, rowan],
    presentIds: ["c1", "r1"],
    naturalSettings: { scenePresence: true, excludeAbsentInJoin: true },
  });
  assert.ok(prompt.formattedText.includes("### Cora"));
  assert.ok(prompt.formattedText.includes("### Rowan"));
  assert.ok(!prompt.formattedText.includes("### Bram"));
  assert.deepEqual(prompt.naturalMeta.absentNames, ["Bram"]);

  // Slash commands /enter and /leave
  assert.deepEqual(RP.parseSlashCommand('/leave "Bram Ironwood"'), { cmd: "leave", target: "Bram Ironwood", arg: '"Bram Ironwood"' });
  assert.deepEqual(RP.parseSlashCommand("/enter Rowan"), { cmd: "enter", target: "Rowan", arg: "Rowan" });
});

test("Natural 4: Per-character knowledge — witnesses, gap markers, private thoughts & relationships", () => {
  const bram = RP.normalizeCharacter({ id: "b1", name: "Bram" });
  const rowan = RP.normalizeCharacter({ id: "r1", name: "Rowan" });
  const group = { id: "g1", name: "Hall", join_mode: "swap", members: [{ character_id: "b1" }, { character_id: "r1" }] };

  // Private thought extraction (closed & streaming unclosed)
  const ex1 = RP.extractThought("<thought>I do not trust Rowan with the compass.</thought>\nSure, take a look.");
  assert.equal(ex1.thought, "I do not trust Rowan with the compass.");
  assert.equal(ex1.publicText, "Sure, take a look.");
  const ex2 = RP.extractThought("Hello! <thought>still thinking...");
  assert.equal(ex2.thought, "still thinking...");
  assert.equal(ex2.publicText, "Hello!");

  const messages = [
    { id: "m1", role: "user", speaker_name: "Alex", swipes: ["Hello everyone."], swipe_id: 0, extra: { witnesses: ["b1", "r1"] } },
    { id: "m2", role: "assistant", speaker_id: "b1", speaker_name: "Bram", swipes: ["The vault code is 4912."], swipe_id: 0, extra: { witnesses: ["b1"], thoughts: ["Secretly hiding the key in my boot."] } },
    { id: "m3", role: "assistant", speaker_id: "b1", speaker_name: "Bram", swipes: ["Good to see you back, Rowan."], swipe_id: 0, extra: { witnesses: ["b1", "r1"], thoughts: ["Hope he did not hear the code."] } },
  ];

  // Prompt for Rowan: m2 unwitnessed -> hidden + gap marker; Bram's thoughts hidden!
  const rowanPrompt = RP.buildRoleplayPrompt({
    character: rowan, group, groupMembers: [bram, rowan], persona: { name: "Alex" }, messages,
    presentIds: ["b1", "r1"],
    relationships: [
      { from_id: "r1", to_id: "b1", label: "suspicious", affinity: -40, note: "Thinks Bram is hiding something" },
      { from_id: "b1", to_id: "r1", label: "distrusts", affinity: -50, note: "Should NOT leak into Rowan prompt" },
    ],
    naturalSettings: RP.DEFAULT_NATURAL_SETTINGS,
  });
  assert.ok(!rowanPrompt.formattedText.includes("4912"), "Unwitnessed message must not appear in Rowan's prompt");
  assert.ok(rowanPrompt.formattedText.includes("not present in the scene"), "Gap marker should appear");
  assert.ok(!rowanPrompt.formattedText.includes("hiding the key"), "Bram's private thought must not leak to Rowan");
  assert.ok(!rowanPrompt.formattedText.includes("Hope he did not hear"), "Bram's private thought on witnessed msg must not leak to Rowan");
  assert.ok(rowanPrompt.formattedText.includes("Thinks Bram is hiding something"), "Rowan's own relationship note injected");
  assert.ok(!rowanPrompt.formattedText.includes("Should NOT leak"), "Bram's relationship note must not leak to Rowan");
  assert.equal(rowanPrompt.naturalMeta.witnessFilteredCount, 1);
  assert.equal(rowanPrompt.naturalMeta.thoughtsHiddenCount, 1);
  assert.equal(rowanPrompt.naturalMeta.relationshipsCount, 1);

  // Prompt for Bram: sees m2 AND his own private thoughts!
  const bramPrompt = RP.buildRoleplayPrompt({
    character: bram, group, groupMembers: [bram, rowan], persona: { name: "Alex" }, messages,
    presentIds: ["b1", "r1"],
    naturalSettings: RP.DEFAULT_NATURAL_SETTINGS,
  });
  assert.ok(bramPrompt.formattedText.includes("4912"));
  assert.ok(bramPrompt.formattedText.includes("Hope he did not hear"));

  // Relationship suggestion parser
  const sugg = RP.parseRelationshipSuggestions(
    '{"updates":[{"from":"Rowan","to":"Bram","label":"wary","affinity":-35,"note":"Caught him whispering"}]}',
    [bram, rowan], "Alex"
  );
  assert.equal(sugg.length, 1);
  assert.equal(sugg[0].from_id, "r1");
  assert.equal(sugg[0].to_id, "b1");
  assert.equal(sugg[0].affinity, -35);
});

test("Natural 5: Cleaner replies — streaming chunk-boundary cut, prefix strip, trim, n-gram dedup & length hint", () => {
  // Streaming cleaner cuts cleanly when "\nAlex:" is split across chunks!
  const cleaner = RP.createStreamCleaner({
    speakerName: "Bram", userName: "Alex", otherNames: ["Cora"],
    stopAtOtherSpeakers: true, stripLeadingName: true,
  });
  const chunks = ["Bra", "m: I agree with ", "that plan.\nAl", "ex: Wait no!", " Let me speak."];
  let out = "";
  let hitStop = false;
  for (const ch of chunks) {
    const r = cleaner.push(ch);
    out += r.emit;
    if (r.stopped) { hitStop = true; break; }
  }
  if (!hitStop) out += cleaner.flush().emit;
  assert.equal(hitStop, true);
  assert.equal(out.trim(), "I agree with that plan.");

  // Post-processor: strips prefix, cuts impersonation, trims trailing incomplete sentence, preserves thought
  const cleaned = RP.cleanReplyText(
    "<thought>Stay calm.</thought>\nBram: We leave at dawn. Pack your gear and meet me at the\nAlex: Sure thing!",
    { speakerName: "Bram", userName: "Alex", otherNames: ["Cora"], stopAtOtherSpeakers: true, trimIncomplete: true, stripLeadingName: true }
  );
  assert.equal(cleaned.thought, "Stay calm.");
  assert.equal(cleaned.strippedPrefix, true);
  assert.equal(cleaned.cut, true);
  assert.equal(cleaned.trimmed, true);
  assert.equal(cleaned.text, "We leave at dawn.");

  // N-gram repetition detector
  const recent = [
    "He leaned against the weathered oak doorframe and let out a slow breath.",
    "The lanterns flickered across the rain-slicked cobblestones outside the tavern.",
  ];
  const rep = RP.detectRepeatedPhrases(
    "He leaned against the weathered oak doorframe while the lanterns flickered across the rain-slicked cobblestones.",
    recent
  );
  assert.equal(rep.hasRepetition, true);
  assert.ok(rep.phrases.length >= 2);

  const fresh = RP.detectRepeatedPhrases("She drew her sword and stepped into the courtyard.", recent);
  assert.equal(fresh.hasRepetition, false);

  // Length hint driven by talkativeness / personality
  assert.ok(/brief|concise/i.test(RP.buildLengthHint({ talkativeness: 0.15, personality: "stoic" })));
  assert.ok(/medium/i.test(RP.buildLengthHint({ talkativeness: 0.5, personality: "friendly" })));
  assert.ok(/expressive|detailed/i.test(RP.buildLengthHint({ talkativeness: 0.9, personality: "dramatic" })));
});

test("Natural 6: Typing & pacing delay calculation", () => {
  // Group chat scales between min and max
  const shortD = RP.computePacingDelay("Hi!", { typingAndPacing: true, pacingMinMs: 800, pacingMaxMs: 2500 }, { isGroup: true, rng: () => 0.5 });
  const longD = RP.computePacingDelay("A".repeat(400), { typingAndPacing: true, pacingMinMs: 800, pacingMaxMs: 2500 }, { isGroup: true, rng: () => 0.5 });
  assert.ok(shortD >= 640 && shortD <= 1200, "short delay reasonable: " + shortD);
  assert.ok(longD > shortD && longD <= 2500, "long delay > short delay: " + longD);

  // 1:1 chat is 0 by default
  assert.equal(RP.computePacingDelay("Hello there", { typingAndPacing: true }, { isGroup: false }), 0);
  // 1:1 chat non-zero if opted in
  assert.ok(RP.computePacingDelay("Hello there", { typingAndPacing: true, pacingInOneOnOne: true }, { isGroup: false }) > 0);
  // Disabled or max=0 returns 0
  assert.equal(RP.computePacingDelay("Hello", { typingAndPacing: false }, { isGroup: true }), 0);
  assert.equal(RP.computePacingDelay("Hello", { typingAndPacing: true, pacingMinMs: 0, pacingMaxMs: 0 }, { isGroup: true }), 0);
});

// =============================================================================
// v2.7.0 Story Mode & Character Minds unit tests
// =============================================================================

test("Story 1: Needs preset two groups, optional Mana, time-skip decay & prompt guidance", () => {
  const cfg = RP.DEFAULT_NEEDS_CONFIG;
  const resKeys = cfg.filter((n) => n.group === "resource").map((n) => n.key);
  const needKeys = cfg.filter((n) => n.group === "need").map((n) => n.key);
  assert.deepEqual(resKeys, ["health", "mana", "stamina"]);
  assert.deepEqual(needKeys, ["pain", "arousal", "fatigue", "stress", "hunger", "thirst", "bladder", "bowels"]);

  const nonMage = RP.initCharacterNeeds(cfg, null, { manaEnabled: false });
  assert.equal("mana" in nonMage, false);
  assert.equal(nonMage.health, 100);
  assert.equal(nonMage.hunger, 15);

  const mage = RP.initCharacterNeeds(cfg, null, { manaEnabled: true });
  assert.equal(mage.mana, 100);

  const skip = RP.parseTimeSkip("3 hours");
  assert.equal(skip.minutes, 180);
  const after = RP.applyNeedsTimeDelta(nonMage, cfg, skip.minutes, { manaEnabled: false });
  assert.ok(after.hunger > nonMage.hunger, "hunger should rise after 3h");
  assert.ok(after.thirst > nonMage.thirst, "thirst should rise after 3h");
  assert.ok(after.fatigue > nonMage.fatigue, "fatigue should rise after 3h");
  assert.equal("mana" in after, false);

  const scNext = RP.advanceSceneTime({ location: "Bridge", time: "8:00 PM", date: "Day 1" }, 300, "5 hours");
  assert.equal(scNext.time, "1:00 AM");
  assert.equal(scNext.date, "Day 2");

  const stressed = RP.applyNeedsChanges(nonMage, cfg, { fatigue: "+75", health: "-80" }, { manaEnabled: false });
  const guide = RP.formatNeedsGuidance(stressed, cfg, { manaEnabled: false, charName: "Bram" });
  assert.ok(guide.alerts.some((a) => /critically low health/i.test(a)));
  assert.ok(guide.alerts.some((a) => /severe fatigue/i.test(a)));
  assert.ok(guide.text.includes("Bram's physical state:"));
});

test("Story 2: Extraction prompt/parser with fenced JSON & messy fallback + applyExtractionResult", () => {
  const chars = [
    { id: "c1", name: "Bram Ironhand", description: "Engineer" },
    { id: "c2", name: "Cora Vance", description: "Arcane mage" },
  ];
  const st0 = RP.normalizeStoryState({ scene: { location: "Deck", time: "Night" }, presence_states: { c1: "present", c2: "asleep" } });
  const msgs = [{ role: "user", speaker_name: "Rowan", swipes: ["I hand Bram the bronze key and tell him the reactor is totally safe."], swipe_id: 0 }];
  const exPrompt = RP.buildExtractionPrompt({ recentMessages: msgs, characters: chars, storyState: st0, userName: "Rowan" });
  assert.equal(exPrompt.length, 2);

  // Garbage fallback
  const bad = RP.parseExtractionResult("sorry I cannot output json");
  assert.equal(bad.ok, false);

  // Fenced JSON
  const raw = [
    "```json",
    JSON.stringify({
      scene: { location: "Engine Room", weather: "Humid" },
      needs: { "Bram Ironhand": { stress: "+15", thirst: "+10" } },
      moods: { "Bram Ironhand": "suspicious" },
      state: { inventory_add: { "Bram Ironhand": ["bronze key"] }, conditions_add: { Rowan: ["sprained wrist"] }, facts_add: ["Reactor hatch is unlocked"] },
      npcs: [{ name: "Old Dockmaster", description: "Grumpy harbor keeper with a brass lantern" }],
      memories: [{ character: "ALL_PRESENT", content: "Rowan handed Bram the bronze key in the engine room.", importance: 0.85, tags: ["key", "reactor"] }],
      beliefs: [{ character: "Bram Ironhand", text: "The reactor is totally safe.", possiblyFalse: true, source: "told" }],
      knowledge: [{ observer: "Bram Ironhand", subject: "Rowan", name: "Captain Rowan", history: ["Trusted Bram with the bronze key"] }],
      goals: [{ character: "Bram Ironhand", scope: "shortTerm", action: "add", text: "Inspect the reactor core" }],
    }),
    "```",
  ].join("\n");
  const parsed = RP.parseExtractionResult(raw);
  assert.equal(parsed.ok, true);

  const res = RP.applyExtractionResult(st0, parsed, { presentIds: ["c1", "c2"], turnCount: 3, chars, userName: "Rowan" });
  assert.equal(res.storyState.scene.location, "Engine Room");
  assert.equal(res.storyState.spaces.c1.mood, "suspicious");
  assert.ok(res.storyState.state.inventory.c1.includes("bronze key"));
  assert.ok(res.storyState.state.conditions.user.includes("sprained wrist"));
  assert.equal(res.newNpcs.length, 1);
  assert.equal(res.newNpcs[0].name, "Old Dockmaster");
  // Perception check: Cora is asleep, so ONLY Bram gets the memory!
  assert.equal(res.newMemories.length, 1);
  assert.equal(res.newMemories[0].character_id, "c1");
  // Belief (lie) stored in Bram's private space
  assert.equal(res.storyState.spaces.c1.beliefs.length, 1);
  assert.equal(res.storyState.spaces.c1.beliefs[0].possiblyFalse, true);
  // Knowledge file updated
  assert.equal(res.storyState.spaces.c1.knowledge.user.name, "Captain Rowan");
  // Goal added
  assert.equal(res.storyState.spaces.c1.goals.shortTerm.length, 1);
});

test("Story 3: Episodic memory importance, fading & relevance recall budget", () => {
  const mems = [
    { id: "m1", content: "Had bland oatmeal for breakfast.", importance: 0.2, tags: ["food"], turn_created: 1, faded: false },
    { id: "m2", content: "Bram discovered the cracked reactor coil hidden behind panel 4.", importance: 0.9, tags: ["reactor", "coil"], turn_created: 2, faded: false },
    { id: "m3", content: "Saw a seagull on the pier.", importance: 0.15, tags: ["bird"], turn_created: 2, faded: false },
    { id: "m4", content: "Lyra warned about the reactor coolant leak.", importance: 0.75, tags: ["reactor", "coolant"], turn_created: 18, faded: false },
  ];
  const fadedIds = RP.fadeLowImportanceMemories(mems, 20);
  assert.ok(fadedIds.includes("m1") && fadedIds.includes("m3"));
  assert.ok(!fadedIds.includes("m2"));

  const rec = RP.recallCharacterMemories(mems, "What is wrong with the reactor coil?", { currentTurn: 20, maxTokens: 60, maxCount: 2 });
  assert.equal(rec.recalled.length, 2);
  assert.equal(rec.recalled[0].id, "m2");
  assert.ok(rec.tokensUsed <= 80);
});

test("Story 4: Whisper perception, asleep filtering, rumor distortion & per-character lorebooks", () => {
  const msgs = [
    { id: "1", role: "user", speaker_name: "Rowan", swipes: ["Hello everyone."], swipe_id: 0, extra: { witnesses: ["c1", "c2"], perception: { c1: "present", c2: "present" } } },
    { id: "2", role: "user", speaker_name: "Rowan", swipes: ["Meet me at midnight with the cipher."], swipe_id: 0, extra: { whisper_to: "c1", witnesses: ["c1"] } },
    { id: "3", role: "assistant", speaker_id: "c1", speaker_name: "Bram", swipes: ["The alarm tripped!"], swipe_id: 0, extra: { witnesses: ["c1"], perception: { c1: "present", c2: "asleep" } } },
  ];
  const forBram = RP.filterMessagesForWitness(msgs, "c1", { enabled: true, gapMarker: true });
  assert.equal(forBram.messages.length, 3);

  const forCora = RP.filterMessagesForWitness(msgs, "c2", { enabled: true, gapMarker: true });
  assert.ok(!forCora.messages.some((m) => RP.activeSwipeText(m).includes("cipher")), "Cora must not see whisper to Bram");
  assert.ok(!forCora.messages.some((m) => RP.activeSwipeText(m).includes("alarm")), "Asleep Cora must not witness alarm");
  assert.ok(forCora.messages.some((m) => m._gapMarker && /asleep/i.test(m.content)), "Gap marker should note asleep");

  const rum = RP.distortRumor("Bram stole the crystal.", { rng: () => 0.1 });
  assert.ok(/supposedly/i.test(rum));

  // Per-character lorebook scoping
  const books = [
    { id: "b1", name: "Bram's Past", scope: "character", character_id: "c1", enabled: true, entries: [{ uid: 1, keys: ["forge"], content: "Bram's secret forge oath.", enabled: true }] },
    { id: "b2", name: "Global", scope: "global", enabled: true, entries: [{ uid: 2, keys: ["forge"], content: "The harbor forge is old.", enabled: true }] },
  ];
  const evalBram = RP.evaluateLorebooks(books, [{ role: "user", swipes: ["Tell me about the forge."], swipe_id: 0 }], { speakerCharId: "c1" });
  const evalCora = RP.evaluateLorebooks(books, [{ role: "user", swipes: ["Tell me about the forge."], swipe_id: 0 }], { speakerCharId: "c2" });
  assert.equal(evalBram.activated.length, 2);
  assert.equal(evalCora.activated.length, 1);
  assert.equal(evalCora.activated[0].bookName, "Global");
});

test("Story 5: Narrator prompt never leaks private thoughts, prose rules inject, proactive & Author/Character view", () => {
  const chars = [{ id: "c1", name: "Bram Ironhand", description: "Engineer", personality: "Guarded" }];
  const st = RP.normalizeStoryState({
    settings: { narratorMode: true, proseRulesEnabled: true, proseRulesPreset: "third_person", viewMode: "character" },
    scene: { location: "Silver Comet Bridge", time: "Night", weather: "Stormy" },
    spaces: { c1: { mood: "tense", goals: { longTerm: [{ id: "g1", text: "Protect the ship", status: "active" }], shortTerm: [] }, secrets: [{ id: "s1", text: "Hid the fuel rods", slipRisk: "low", slipped: false }] } },
  });
  const msgs = [
    { id: "m1", role: "assistant", speaker_id: "c1", speaker_name: "Bram Ironhand", swipes: ["<thought>TOP_SECRET_THOUGHT_999</thought>\nBram grips the railing."], swipe_id: 0 },
  ];
  const nar = RP.buildNarratorPrompt({
    groupMembers: chars, persona: { name: "Rowan" }, messages: msgs, storyState: st, presentIds: ["c1"],
  });
  assert.ok(!nar.formattedText.includes("TOP_SECRET_THOUGHT_999"), "Narrator prompt must never leak <thought>");
  assert.ok(nar.formattedText.includes("Silver Comet Bridge"));
  assert.ok(nar.formattedText.includes("third-person past tense"));

  // Proactive action parser
  const pDec = RP.parseProactiveDecision('{"act":true,"action":"Bram slips toward the engine hatch.","move":"leave"}');
  assert.equal(pDec.act, true);
  assert.equal(pDec.move, "leave");

  // Author vs Character view
  const av = RP.filterForViewMode("author", { thought: "Secret!", space: st.spaces.c1 });
  const cv = RP.filterForViewMode("character", { thought: "Secret!", space: st.spaces.c1 });
  assert.equal(av.showThought, true);
  assert.equal(av.showSpace, true);
  assert.equal(cv.showThought, false);
  assert.equal(cv.showSpace, false);

  // New slash commands
  assert.deepEqual(RP.parseSlashCommand("/skip 3 hours"), { cmd: "skip", arg: "3 hours" });
  assert.deepEqual(RP.parseSlashCommand('/whisper "Bram Ironhand" meet me at dusk'), { cmd: "whisper", target: "Bram Ironhand", text: "meet me at dusk", arg: '"Bram Ironhand" meet me at dusk' });
  assert.deepEqual(RP.parseSlashCommand("/state Cora asleep"), { cmd: "state", target: "Cora", state: "asleep", arg: "Cora asleep" });
  assert.deepEqual(RP.parseSlashCommand("/event a sudden storm"), { cmd: "event", arg: "a sudden storm" });
});

test("v2.10.0: inner state, voice anchors, autonomy rules, action-tic anti-repeat, and character seeding", () => {
  const mara = {
    id: "c_mara",
    name: "Mara",
    description: "Unlicensed alchemist-mechanic hiding a stolen Iron Guild regulator under her workbench.",
    personality: "Blunt, practical, prickly when cornered, dryly sarcastic.",
    scenario: "Midnight rainstorm in Mara's cramped repair shop.",
    first_mes: 'Mara squinted through the smoke. "Door sticks if you don\'t lift the latch."',
    mes_example: '<START>\n{{user}}: Are you okay?\n{{char}}: "Save the bedside manner," Mara snapped.\n<START>\n{{user}}: What is under the bench?\n{{char}}: "Rat traps. Touch them and lose a finger."',
  };

  const anchor = RP.extractVoiceAnchors(mara);
  assert.ok(anchor.includes("[Voice anchor for Mara:"), "voice anchor header");
  assert.ok(anchor.includes("Blunt, practical"), "voice anchor temperament");
  assert.ok(anchor.includes("Save the bedside manner"), "voice anchor example quote");

  const repMsgs = [
    { role: "assistant", speaker_id: "c_mara", speaker_name: "Mara", swipes: ["Mara kept stroking the brass valve in slow circles while staring at the door."], swipe_id: 0 },
    { role: "user", speaker_name: "Rowan", swipes: ["Hello?"], swipe_id: 0 },
    { role: "assistant", speaker_id: "c_mara", speaker_name: "Mara", swipes: ["Still stroking the brass valve in slow circles, Mara muttered something under her breath."], swipe_id: 0 },
  ];
  const tics = RP.extractRecentActionTics(repMsgs, mara);
  assert.ok(tics.some((t) => t.includes("slow circles") || t.includes("brass valve")), "detects repeated action tic: " + JSON.stringify(tics));

  let st = RP.normalizeStoryState({ settings: { characterSpaces: true, seedStartingGoals: true, characterAutonomy: true } });
  assert.equal(st.settings.seedStartingGoals, true);
  assert.equal(st.settings.characterAutonomy, true);
  const seedMsgs = RP.buildCharacterSeedPrompt({ character: mara, scenario: mara.scenario, userName: "Rowan" });
  assert.equal(seedMsgs.length, 2);
  assert.ok(seedMsgs[1].content.includes("Mara"));
  const parsedSeed = RP.parseCharacterSeedResult(JSON.stringify({ longTerm: ["Keep her shop independent"], shortTerm: ["Get Rowan out before he sees the loose plank"], secret: "Hiding a stolen Iron Guild regulator", inner: { mood: "on edge", cause: "Rowan arrived unannounced", want: "finish soldering and send him away", hiding: "the regulator under the floorboards" } }));
  assert.equal(parsedSeed.ok, true);
  st = RP.applyCharacterSeedResult(st, mara.id, parsedSeed, { char: mara });
  const sp = RP.ensureCharacterSpace(st, mara.id, mara);
  assert.equal(sp.seeded, true);
  assert.equal(sp.goals.longTerm.length, 1);
  assert.equal(sp.goals.shortTerm.length, 1);
  assert.equal(sp.secrets.length, 1);
  assert.equal(sp.inner.mood, "on edge");
  assert.equal(sp.inner.wantNow, "finish soldering and send him away");

  const exParsed = RP.parseExtractionResult(JSON.stringify({
    inner: {
      Mara: { mood: "defensive", cause: "Rowan spotted the sagging plank", want: "deflect him without admitting anything", hiding: "stolen regulator", opinions: { Rowan: "nosy and dangerous" } },
    },
  }));
  assert.equal(exParsed.ok, true);
  const applied = RP.applyExtractionResult(st, exParsed, { presentIds: [mara.id], chars: [mara], userName: "Rowan", turnCount: 2 });
  const sp2 = RP.ensureCharacterSpace(applied.storyState, mara.id, mara);
  assert.equal(sp2.inner.mood, "defensive");
  assert.equal(sp2.inner.opinions.Rowan, "nosy and dangerous");

  const built = RP.buildRoleplayPrompt({
    character: mara,
    persona: { name: "Rowan", description: "Courier" },
    messages: repMsgs,
    storyState: applied.storyState,
  });
  const sys = built.messages[0].content;
  assert.ok(sys.includes("Current feeling: defensive (because: Rowan spotted the sagging plank)"), "inner feeling");
  assert.ok(sys.includes("What Mara wants RIGHT NOW: deflect him without admitting anything"), "inner want");
  assert.ok(sys.includes("Current read on others: Rowan — nosy and dangerous"), "inner opinions");
  assert.ok(sys.includes("[Living Character Rules for Mara]"), "autonomy block");
  assert.ok(sys.includes("[Voice anchor for Mara:"), "voice anchor");
  assert.ok(sys.includes("Avoid repeating recent action tics"), "action tics");

  const noAuto = RP.buildRoleplayPrompt({
    character: mara,
    persona: { name: "Rowan" },
    messages: repMsgs,
    storyState: { ...applied.storyState, settings: { ...applied.storyState.settings, characterAutonomy: false } },
  });
  assert.ok(!noAuto.messages[0].content.includes("[Living Character Rules for Mara]"), "autonomy omitted when off");
  assert.ok(RP.SAMPLER_PRESETS.living && RP.SAMPLER_PRESETS.living.repeat_penalty >= 1.12);
});

test("v2.11.0: card-derived temperament, baseline mood return, expansive Mind, body awareness, and silent turns", () => {
  const jenny = {
    id: "j1",
    name: "Jenny",
    description: "Jenny is warm, joyful, and affectionate, quick to laugh and light up a room.",
    personality: "Cheerful, sunny, playful, warmhearted",
    mes_example: '{{user}}: Hey\n{{char}}: "Hey yourself! Coffee is already on."',
  };
  const temp = RP.deriveCharacterTemperament(jenny);
  assert.match(temp.baselineMood, /joyful|warm/i, "derives joyful baseline");
  assert.match(temp.expressiveStyle, /never forced/i, "natural non-forced guidance");

  // Space defaults to baseline, not flat neutral
  let st = RP.normalizeStoryState({ settings: { characterSpaces: true, needsEnabled: true } });
  let sp = RP.ensureCharacterSpace(st, jenny.id, jenny);
  assert.equal(sp.mood, temp.baselineMood);
  assert.equal(sp.inner.baseline, temp.baselineMood);

  // Flat mood ("focused"/"neutral") from extractor does NOT override joyful baseline
  const exFlat = RP.parseExtractionResult(JSON.stringify({
    moods: { Jenny: "focused" },
    inner: { Jenny: { mood: "neutral", want: "finish cooking", worries: ["soup might burn"], hopes: ["everyone enjoys dinner"], desires: ["a quiet evening together"], plans: ["serve soup with fresh bread"] } },
  }));
  st = RP.applyExtractionResult(st, exFlat, { chars: [jenny], presentIds: [jenny.id], turnCount: 1 }).storyState;
  sp = RP.ensureCharacterSpace(st, jenny.id, jenny);
  assert.equal(sp.mood, temp.baselineMood, "flat mood must not overwrite joyful baseline");
  assert.deepEqual(sp.inner.worries, ["soup might burn"]);
  assert.deepEqual(sp.inner.hopes, ["everyone enjoys dinner"]);
  assert.deepEqual(sp.inner.desires, ["a quiet evening together"]);
  assert.deepEqual(sp.inner.plans, ["serve soup with fresh bread"]);

  // Real emotional shift (upset, intensity 4) DOES override, then drifts back to baseline after 3 quiet turns leaving a lingering aftertaste
  const exUpset = RP.parseExtractionResult(JSON.stringify({
    inner: { Jenny: { mood: "hurt", intensity: 4, cause: "harsh words at the table" } },
  }));
  st = RP.applyExtractionResult(st, exUpset, { chars: [jenny], presentIds: [jenny.id], turnCount: 2 }).storyState;
  assert.equal(RP.ensureCharacterSpace(st, jenny.id, jenny).mood, "hurt");
  const exQuiet = RP.parseExtractionResult("{}");
  st = RP.applyExtractionResult(st, exQuiet, { chars: [jenny], presentIds: [jenny.id], turnCount: 3 }).storyState;
  st = RP.applyExtractionResult(st, exQuiet, { chars: [jenny], presentIds: [jenny.id], turnCount: 4 }).storyState;
  st = RP.applyExtractionResult(st, exQuiet, { chars: [jenny], presentIds: [jenny.id], turnCount: 5 }).storyState;
  sp = RP.ensureCharacterSpace(st, jenny.id, jenny);
  assert.equal(sp.mood, temp.baselineMood, "mood returns to card baseline after quiet turns");
  assert.match(sp.inner.lingering, /hurt/i, "lingering aftertaste preserved");

  // Thought stream + body awareness + prompt formatting
  st = RP.appendThoughtToSpace(st, jenny.id, "That stung more than I let on, even if they didn't mean it.", { turn: 5, silent: true, char: jenny });
  sp = RP.ensureCharacterSpace(st, jenny.id, jenny);
  sp.needs.hunger = 80;
  sp.needs.fatigue = 78;
  const fmt = RP.formatCharacterSpaceForPrompt({ char: jenny, space: sp, needsConfig: st.settings.needsConfig, settings: st.settings });
  assert.match(fmt.text, /Natural temperament/i);
  assert.match(fmt.text, /Lingering aftertaste/i);
  assert.match(fmt.text, /Worries:/i);
  assert.match(fmt.text, /Personal plans:/i);
  assert.match(fmt.text, /body feels:/i);
  assert.match(fmt.text, /\[silent\] That stung/i);

  // First-class silent turns (private chat + shared mode) vs accidental empty reply
  const privSilent = RP.parsePrivateChatReply("<thought>I'll keep quiet and watch.</thought>\n<reply><silent/></reply>");
  assert.equal(privSilent.silent, true);
  assert.equal(privSilent.reply, "");
  assert.match(privSilent.thought, /keep quiet/);

  const privEmptyAccidental = RP.parsePrivateChatReply("<thought>Just thinking...</thought>");
  assert.equal(privEmptyAccidental.silent, false);

  const sharedSilent = RP.detectSilentTurn("<thought>Better not interrupt them yet.</thought>\n<silent/>");
  assert.equal(sharedSilent.silent, true);
  assert.match(sharedSilent.thought, /Better not interrupt/);

  // Speaker decision thinkers
  const lucy = { id: "l1", name: "Lucy", description: "Curious" };
  const dec = RP.parseSpeakerDecision(
    JSON.stringify({ speakers: ["Jenny"], thinkers: ["Lucy", "Jenny"], reason: "Jenny answers while Lucy broods" }),
    { presentChars: [jenny, lucy], allChars: [jenny, lucy] }
  );
  assert.deepEqual(dec.speakerNames, ["Jenny"]);
  assert.deepEqual(dec.thinkerNames, ["Lucy"], "thinkers excludes active speakers");

  const thPrompt = RP.buildSilentThoughtPrompt({ character: lucy, persona: { name: "Boe" }, messages: [], storyState: st });
  assert.ok(thPrompt.length >= 2 && thPrompt[0].role === "system");
});
