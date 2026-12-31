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
