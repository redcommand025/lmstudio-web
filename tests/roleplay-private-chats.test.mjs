import test from "node:test";
import assert from "node:assert/strict";
import * as RP from "../roleplay-core.js";

const jenny = RP.normalizeCharacter({
  id: "c-jenny",
  name: "Jenny",
  description: "Jenny is a sea-elf scholar with fin-like ears.",
  personality: "Warm, observant, slightly teasing.",
});
const lucy = RP.normalizeCharacter({
  id: "c-lucy",
  name: "Lucy",
  description: "Lucy is a fox-kin blacksmith who carries an iron hammer.",
  personality: "Blunt, loyal, energetic.",
});
const bram = RP.normalizeCharacter({
  id: "c-bram",
  name: "Bram",
  description: "Bram is a quiet dwarven baker.",
  personality: "Calm, practical.",
});
const members = [jenny, lucy, bram];
const charsById = new Map(members.map((c) => [c.id, c]));
const group = {
  id: "g-1",
  name: "Cottage",
  join_mode: "join",
  members: members.map((c) => ({ character_id: c.id, muted: false })),
};

test("separateChats defaults to false and clamps summary budget", () => {
  const def = RP.normalizeNaturalSettings();
  assert.equal(def.separateChats, false);
  assert.equal(def.separateChatsDraftRevise, false);
  assert.equal(def.separateChatsSummaryBudget, 2400);

  const on = RP.normalizeNaturalSettings({ separateChats: true, separateChatsDraftRevise: true, separateChatsSummaryBudget: 200 });
  assert.equal(on.separateChats, true);
  assert.equal(on.separateChatsDraftRevise, true);
  assert.equal(on.separateChatsSummaryBudget, 600);
});

test("renderPerceptionForCharacter excludes whispers, asleep, absent and strips other characters thoughts", () => {
  const userMsg = {
    id: "m1", role: "user", speaker_name: "Boe",
    swipes: ['"I am home!"'], swipe_id: 0,
    extra: { witnesses: ["c-jenny", "c-lucy"], perception: { "c-jenny": "present", "c-lucy": "present", "c-bram": "asleep" } },
  };
  const pj = RP.renderPerceptionForCharacter(userMsg, "c-jenny", { userName: "Boe", charsById });
  assert.equal(pj.witnessed, true);
  assert.equal(pj.kind, "perception");
  assert.match(pj.content, /^\[Scene\] Boe:/);

  const pb = RP.renderPerceptionForCharacter(userMsg, "c-bram", { userName: "Boe", charsById });
  assert.equal(pb.witnessed, false);
  assert.equal(pb.reason, "asleep");

  const lucyReply = {
    id: "m2", role: "assistant", speaker_id: "c-lucy", speaker_name: "Lucy",
    swipes: ['<thought>SECRET_LUCY_PLAN: hide the key</thought> "Welcome back, Boe!"'], swipe_id: 0,
    extra: { witnesses: ["c-jenny", "c-lucy"], thoughts: ["SECRET_LUCY_PLAN: hide the key"] },
  };
  const jHeard = RP.renderPerceptionForCharacter(lucyReply, "c-jenny", { userName: "Boe", charsById });
  assert.equal(jHeard.witnessed, true);
  assert.equal(jHeard.kind, "perception");
  assert.match(jHeard.content, /^\[Heard\] Lucy:/);
  assert.doesNotMatch(jHeard.content, /SECRET_LUCY_PLAN/);

  const lSelf = RP.renderPerceptionForCharacter(lucyReply, "c-lucy", { userName: "Boe", charsById });
  assert.equal(lSelf.witnessed, true);
  assert.equal(lSelf.isSelf, true);
  assert.equal(lSelf.kind, "turn");
  assert.match(lSelf.thought, /SECRET_LUCY_PLAN/);

  const whisper = {
    id: "m3", role: "user", speaker_name: "Boe",
    swipes: ["Meet me by the harbor at midnight."], swipe_id: 0,
    extra: { whisper_to: "c-jenny", witnesses: ["c-jenny"] },
  };
  const wj = RP.renderPerceptionForCharacter(whisper, "c-jenny", { userName: "Boe", charsById });
  assert.equal(wj.witnessed, true);
  assert.match(wj.content, /^\[Whispered to you by Boe\]/);
  const wl = RP.renderPerceptionForCharacter(whisper, "c-lucy", { userName: "Boe", charsById });
  assert.equal(wl.witnessed, false);
  assert.equal(wl.reason, "whisper");
});

test("buildPrivateChatPrompt isolates character X card, private space, and assistant turns", () => {
  const storyState = RP.normalizeStoryState({
    settings: { characterSpaces: true, sceneHeader: true, needsEnabled: true },
    scene: { location: "Kitchen", time: "Evening" },
    spaces: {
      "c-jenny": {
        mood: "curious",
        secrets: [{ text: "JENNY_ONLY_SECRET_PEARL", stressThreshold: 70 }],
        goals: { longTerm: [], shortTerm: ["JENNY_GOAL_MUSHROOMS"] },
      },
      "c-lucy": {
        mood: "suspicious",
        secrets: [{ text: "LUCY_ONLY_SECRET_HAMMER", stressThreshold: 70 }],
        goals: { longTerm: [], shortTerm: ["LUCY_GOAL_FORGE"] },
      },
    },
  });

  const jennyEntries = [
    { seq: 0, kind: "perception", content: '[Scene] Boe: "I brought mushrooms."' },
    { seq: 1, kind: "turn", thought: "I love mushrooms!", content: '"You brought the good ones!"' },
    { seq: 2, kind: "perception", content: '[Heard] Lucy: "Save some for stew."' },
  ];

  const built = RP.buildPrivateChatPrompt({
    character: jenny,
    group,
    groupMembers: members,
    persona: { name: "Boe", description: "A traveler." },
    privateEntries: jennyEntries,
    privateSummary: "Earlier Jenny unpacked groceries with Boe.",
    privateSummaryUpToSeq: -1,
    storyState,
    recalledMemories: [{ content: "JENNY_MEM_RAINWATER", importance: 0.9 }],
    naturalSettings: { separateChats: true },
  });

  assert.equal(built.privateChatMeta.isolated, true);
  assert.equal(built.privateChatMeta.characterId, "c-jenny");
  assert.equal(built.privateChatMeta.summaryUsed, true);

  const fullText = built.formattedText;
  assert.match(fullText, /Jenny is a sea-elf scholar/);
  assert.match(fullText, /JENNY_ONLY_SECRET_PEARL/);
  assert.match(fullText, /JENNY_GOAL_MUSHROOMS/);
  assert.match(fullText, /JENNY_MEM_RAINWATER/);
  assert.match(fullText, /Earlier Jenny unpacked groceries/);

  // Must NOT contain Lucy's card or Lucy's private space even though group.join_mode === "join"
  assert.doesNotMatch(fullText, /fox-kin blacksmith/);
  assert.doesNotMatch(fullText, /LUCY_ONLY_SECRET_HAMMER/);
  assert.doesNotMatch(fullText, /LUCY_GOAL_FORGE/);

  // Only Jenny's own turns are assistant role; perceptions are user role
  const asstMsgs = built.messages.filter((m) => m.role === "assistant");
  assert.equal(asstMsgs.length, 1);
  assert.match(asstMsgs[0].content, /I love mushrooms!/);
  assert.match(asstMsgs[0].content, /You brought the good ones!/);
});

test("parsePrivateChatReply handles structured tags, unclosed reply, reasoning, and plain fallback", () => {
  const p1 = RP.parsePrivateChatReply("<thought>Stay calm.</thought>\n<reply>\"Hello, Boe.\"</reply>");
  assert.equal(p1.usedReplyTag, true);
  assert.equal(p1.thought, "Stay calm.");
  assert.equal(p1.reply, '"Hello, Boe."');

  const p2 = RP.parsePrivateChatReply("<think>Deep reasoning</think><thought>Inner note</thought><reply>Smiling softly.", { reasoning: "API reasoning" });
  assert.equal(p2.usedReplyTag, true);
  assert.match(p2.thought, /API reasoning/);
  assert.match(p2.thought, /Deep reasoning/);
  assert.match(p2.thought, /Inner note/);
  assert.equal(p2.reply, "Smiling softly.");

  const p3 = RP.parsePrivateChatReply("<thought>Just thinking</thought>\nShe nods quietly.");
  assert.equal(p3.usedReplyTag, false);
  assert.equal(p3.thought, "Just thinking");
  assert.equal(p3.reply, "She nods quietly.");
});

test("propagateMainMessageToPrivateChats skips speaker, duplicates, and non-witnesses", () => {
  const existing = new Map([
    ["c-jenny", [{ seq: 0, main_msg_id: "m0", kind: "perception", content: "old" }]],
    ["c-lucy", []],
    ["c-bram", []],
  ]);
  const msg = {
    id: "m10", role: "assistant", speaker_id: "c-lucy", speaker_name: "Lucy",
    swipes: ['<thought>hidden</thought> "Dinner is ready!"'], swipe_id: 0,
    extra: { witnesses: ["c-jenny", "c-lucy"], perception: { "c-bram": "asleep" } },
  };
  const prop = RP.propagateMainMessageToPrivateChats(msg, members, {
    userName: "Boe", charsById, existingByChar: existing, skipCharIds: ["c-lucy"],
  });
  assert.equal(prop.entries.length, 1);
  assert.equal(prop.entries[0].character_id, "c-jenny");
  assert.equal(prop.entries[0].seq, 1);
  assert.doesNotMatch(prop.entries[0].content, /hidden/);

  // Re-propagating same main_msg_id is a no-op
  existing.get("c-jenny").push(prop.entries[0]);
  const prop2 = RP.propagateMainMessageToPrivateChats(msg, members, {
    userName: "Boe", charsById, existingByChar: existing, skipCharIds: ["c-lucy"],
  });
  assert.equal(prop2.entries.length, 0);
});

test("shouldSummarizePrivateChat triggers above token budget and preserves recent entries", () => {
  const big = "x".repeat(400); // ~100 tokens each
  const entries = Array.from({ length: 12 }, (_, i) => ({
    seq: i, kind: i % 2 === 0 ? "perception" : "turn", content: big, thought: "",
  }));
  const no = RP.shouldSummarizePrivateChat(entries, { summaryUpToSeq: -1, budgetTokens: 3000, keepRecent: 6 });
  assert.equal(no.needed, false);

  const yes = RP.shouldSummarizePrivateChat(entries, { summaryUpToSeq: -1, budgetTokens: 600, keepRecent: 6 });
  assert.equal(yes.needed, true);
  assert.equal(yes.slice.length, 6);
  assert.equal(yes.nextUpToSeq, 5);

  const msgs = RP.buildPrivateSummaryMessages("Old summary.", yes.slice, { charName: "Jenny" });
  assert.equal(msgs.length, 2);
  assert.match(msgs[0].content, /Jenny's perspective/);
  assert.match(msgs[1].content, /Old summary\./);
});

test("seedPrivateChatFromHistory seeds witnessed messages and inserts gap markers", () => {
  const history = [
    { id: "h0", seq: 0, role: "user", speaker_name: "Boe", swipes: ["Morning!"], swipe_id: 0, extra: { witnesses: ["c-jenny", "c-lucy"] } },
    { id: "h1", seq: 1, role: "assistant", speaker_id: "c-lucy", speaker_name: "Lucy", swipes: ["<thought>secret</thought> Coffee is on."], swipe_id: 0, extra: { witnesses: ["c-lucy"], perception: { "c-jenny": "asleep" } } },
    { id: "h2", seq: 2, role: "user", speaker_name: "Boe", swipes: ["Thanks Lucy."], swipe_id: 0, extra: { witnesses: ["c-lucy"], perception: { "c-jenny": "asleep" } } },
    { id: "h3", seq: 3, role: "assistant", speaker_id: "c-jenny", speaker_name: "Jenny", swipes: ["<thought>I overslept.</thought> Yawn, morning!"], swipe_id: 0, extra: { witnesses: ["c-jenny", "c-lucy"] } },
  ];
  const seeded = RP.seedPrivateChatFromHistory(history, jenny, { userName: "Boe", charsById });
  assert.equal(seeded.seededUpToSeq, 3);
  assert.equal(seeded.entries.length, 3);
  assert.equal(seeded.entries[0].kind, "perception");
  assert.equal(seeded.entries[1].kind, "note");
  assert.match(seeded.entries[1].content, /2 messages occurred while you were asleep/);
  assert.equal(seeded.entries[2].kind, "turn");
  assert.equal(seeded.entries[2].thought, "I overslept.");
  assert.equal(seeded.entries[2].content, "Yawn, morning!");
});

test("all private-chat prompts never emit non-initial system messages or consecutive same-role messages", () => {
  const built = RP.buildPrivateChatPrompt({
    character: jenny,
    group,
    groupMembers: members,
    persona: { name: "Boe", description: "Traveler" },
    privateEntries: [
      { seq: 0, kind: "perception", content: "[Scene] Boe enters." },
      { seq: 1, kind: "note", content: "[Note: 1 message occurred while you were asleep.]" },
      { seq: 2, kind: "perception", content: "[Heard] Lucy: Hello!" },
      { seq: 3, kind: "turn", thought: "Hi", content: "Welcome!" },
    ],
    authorNote: { content: "Keep it cozy.", depth: 2, role: "system" },
    naturalSettings: { separateChats: true },
  });
  const checkSeq = (msgs, label) => {
    for (let i = 0; i < msgs.length; i++) {
      if (i > 0) assert.notEqual(msgs[i].role, "system", label + " non-initial system at " + i);
      if (i > 0) assert.notEqual(msgs[i].role, msgs[i - 1].role, label + " consecutive same role at " + i);
    }
  };
  checkSeq(built.messages, "buildPrivateChatPrompt");
  checkSeq(RP.buildPrivateDraftRevisePrompt({ character: jenny, draftReply: "Hi!", draftThought: "Nice" }), "buildPrivateDraftRevisePrompt");
  checkSeq(RP.buildPrivateSummaryMessages("Old", [{ kind: "perception", content: "[Scene] Boe: Hi" }], { charName: "Jenny" }), "buildPrivateSummaryMessages");
});

test("v2.10.0: buildPrivateChatPrompt injects prose rules, needsConfig, inner state, voice anchors, and autonomy rules", () => {
  const pip = {
    id: "c_pip",
    name: "Pip",
    description: "Restless street scavenger.",
    personality: "Fast-talking, defensive, cocky on the surface.",
    mes_example: '<START>\n{{user}}: Empty your pockets.\n{{char}}: "What, now I\'m on trial?"',
  };
  let st = RP.normalizeStoryState({
    settings: {
      characterSpaces: true,
      proseRulesEnabled: true,
      proseRulesPreset: "third_person",
      proseRulesText: "Write in third-person past tense. Never switch to first person.",
      characterAutonomy: true,
    },
  });
  st = RP.applyCharacterSeedResult(st, pip.id, {
    longTerm: ["Prove worth to the crew"],
    shortTerm: ["Keep the stolen badge hidden"],
    secret: "Pocketed a Watch sergeant badge",
    inner: { mood: "nervous", cause: "Gideon is glaring", want: "change the subject", hiding: "the silver badge" },
  }, { char: pip });

  const built = RP.buildPrivateChatPrompt({
    character: pip,
    groupMembers: [pip],
    persona: { name: "Rowan" },
    privateEntries: [{ seq: 0, kind: "perception", content: "[Scene] Rowan: Tell me that isn't a badge." }],
    storyState: st,
    naturalSettings: { separateChats: true },
  });
  const sys = built.messages[0].content;
  assert.equal(built.storyMeta.proseRulesApplied, true, "proseRulesApplied should be true");
  assert.equal(built.storyMeta.goalsCount, 2, "goalsCount should reflect seeded goals");
  assert.ok(sys.includes("Write in third-person past tense"), "prose rules injected in private chat");
  assert.ok(sys.includes("Current feeling: nervous"), "inner state injected in private chat");
  assert.ok(sys.includes("[Living Character Rules for Pip]"), "autonomy block injected in private chat");
  assert.ok(sys.includes("[Voice anchor for Pip:"), "voice anchor injected in private chat");
});
