import test from "node:test";
import assert from "node:assert/strict";
import * as RP from "../roleplay-core.js";

function seeded(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
const chars = [
  { id: "b", name: "Bram Ironhand", talkativeness: 0.5 },
  { id: "c", name: "Cora Vance", talkativeness: 0.5 },
  { id: "l", name: "Lyra Dawn", talkativeness: 0.5 },
];
const group = { members: chars.map((c) => ({ character_id: c.id })), allow_self_response: false };
const msg = (id, sid, name, text) => ({ id, role: sid ? "assistant" : "user", speaker_id: sid, speaker_name: name, swipes: [text], swipe_id: 0 });

test("slash registry covers every parsed command and parser uses it", () => {
  const names = RP.SLASH_COMMANDS.map((c) => c.cmd).sort();
  assert.deepEqual(names, ["as", "continue", "enter", "event", "gen", "impersonate", "leave", "location", "memory", "narrate", "roll", "scene", "skip", "state", "sys", "time", "weather", "whisper"].sort());
  for (const c of RP.SLASH_COMMANDS) {
    assert.ok(c.syntax.startsWith("/" + c.cmd), c.cmd);
    assert.ok(c.desc.length > 5);
    assert.equal(RP.parseSlashCommand("/" + c.cmd).unknown, undefined, c.cmd);
  }
  assert.equal(RP.parseSlashCommand("/unknown").unknown, true);
  assert.match(RP.slashCommandHelpText(), /\/whisper <char> <text>/);
});

test("autocomplete filters commands and completes character / enum arguments", () => {
  const all = RP.slashAutocomplete("/");
  assert.equal(all.mode, "commands");
  assert.equal(all.items.length, RP.SLASH_COMMANDS.length);
  const wh = RP.slashAutocomplete("/wh");
  assert.deepEqual(wh.items.map((i) => i.cmd), ["whisper"]);
  assert.equal(wh.items[0].syntax, "/whisper <char> <text>");
  assert.equal(RP.slashAutocomplete("hello"), null);
  assert.equal(RP.slashAutocomplete("/zzz").open, false);
  const arg = RP.slashAutocomplete("/whisper ", { characters: chars });
  assert.equal(arg.mode, "args");
  assert.deepEqual(arg.items.map((i) => i.label), ["Bram Ironhand", "Cora Vance", "Lyra Dawn"]);
  assert.equal(arg.items[0].insert, '/whisper "Bram Ironhand" ');
  const part = RP.slashAutocomplete("/enter co", { characters: chars });
  assert.deepEqual(part.items.map((i) => i.label), ["Cora Vance"]);
  const allOpt = RP.slashAutocomplete("/leave ", { characters: chars });
  assert.ok(allOpt.items.some((i) => i.label === "all"));
  const st = RP.slashAutocomplete("/state Bram ", { characters: chars });
  assert.deepEqual(st.items.map((i) => i.label), RP.PERCEPTION_STATES);
  assert.equal(st.items[2].insert, "/state Bram asleep");
  const txt = RP.slashAutocomplete("/skip ");
  assert.equal(txt.items.length, 0);
  assert.match(txt.hint, /3 hours/);
});

test("follow-up defaults: gentle decay, cap 12, on by default", () => {
  const n = RP.normalizeNaturalSettings();
  assert.equal(n.followUps, true);
  assert.equal(n.followUpDecay, 0.8);
  assert.equal(n.followUpBaseChance, 0.6);
  assert.equal(n.followUpMaxChain, 12);
  assert.equal(n.followUpQueueInterrupts, true);
  const sooner = RP.followUpFlowToKnobs(0), longer = RP.followUpFlowToKnobs(100), mid = RP.followUpFlowToKnobs(50);
  assert.ok(sooner.followUpMaxChain < mid.followUpMaxChain && mid.followUpMaxChain < longer.followUpMaxChain);
  assert.ok(mid.followUpDecay > sooner.followUpDecay && mid.followUpDecay < longer.followUpDecay);
  assert.equal(mid.followUpMaxChain, 12);
});

test("addressed character always responds, even with unlucky rolls and prior replies", () => {
  const messages = [msg("1", null, "Rowan", "Hi"), msg("2", "b", "Bram Ironhand", "Cora, where did you hide the map?")];
  for (const seed of [1, 2, 3, 7, 99]) {
    const d = RP.decideFollowUp({ group, candidates: chars, messages, counts: { c: 4 }, chainCount: 5, rng: () => 0.999 });
    assert.equal(d.continue, true);
    assert.equal(d.speakerId, "c", "seed " + seed);
  }
});

test("decay lowers chance only when momentum is low; high momentum ignores prior replies", () => {
  const calm = [msg("1", null, "R", "Hi"), msg("2", "b", "Bram", "The soup is warm tonight.")];
  const fresh = RP.decideFollowUp({ group, candidates: chars, messages: calm, counts: {}, rng: () => 0.5 });
  const tired = RP.decideFollowUp({ group, candidates: chars, messages: calm, counts: { c: 3, l: 3 }, rng: () => 0.5 });
  const pc = (d, id) => d.round.find((r) => r.id === id).probability;
  assert.ok(pc(tired, "c") < pc(fresh, "c"), `${pc(tired, "c")} < ${pc(fresh, "c")}`);
  const tense = [msg("1", null, "R", "Hi"), msg("2", "b", "Bram", "You lied to us! I want the truth!")];
  const t1 = RP.decideFollowUp({ group, candidates: chars, messages: tense, counts: { c: 3, l: 3 }, rng: () => 0.5 });
  assert.ok(pc(t1, "c") >= 0.9);
});

function simulate({ replies, judgmentFor, seed = 5, settings = null, maxRounds = 30 }) {
  const rng = seeded(seed);
  const messages = [msg("u", null, "Rowan", "Well?")];
  const counts = {};
  let chain = 0;
  const speakers = [];
  let i = 0;
  const first = replies[0];
  messages.push(msg("a0", first.sid, first.name, first.text));
  counts[first.sid] = 1; chain = 1;
  const decisions = [];
  for (let round = 1; round <= maxRounds; round++) {
    const judgment = judgmentFor ? judgmentFor(messages, round) : null;
    const d = RP.decideFollowUp({ group, candidates: chars, messages, settings, counts, chainCount: chain, judgment, rng });
    decisions.push(d);
    if (!d.continue) break;
    if (d.resetDecay) for (const k of Object.keys(counts)) delete counts[k];
    i++;
    const next = replies[Math.min(i, replies.length - 1)];
    const text = typeof next === "function" ? next(d.speakerId, i) : next.text;
    const nm = chars.find((c) => c.id === d.speakerId).name;
    messages.push(msg("a" + i, d.speakerId, nm, text));
    speakers.push(nm);
    counts[d.speakerId] = (counts[d.speakerId] || 0) + 1;
    chain++;
  }
  return { speakers, decisions, chain };
}

test("seeded argument with open questions continues several turns without user input", () => {
  const judgmentFor = () => ({ ok: true, continue: true, momentum: 0.85, signal: "tension", reason: "argument ongoing, open question" });
  const lines = [
    { sid: "b", name: "Bram Ironhand", text: "Who moved the cargo last night?" },
    { text: "Why would you accuse me of that?" },
    { text: "Because the ledger says otherwise. Explain that!" },
    { text: "I was on watch, ask Lyra about it?" },
    { text: "Don't drag me into this." },
  ];
  const res = simulate({ replies: lines, judgmentFor, seed: 11 });
  assert.ok(res.speakers.length >= 3, "continued " + res.speakers.length);
  assert.ok(new Set(res.speakers).size >= 2, res.speakers.join(","));
});

test("resolved exchange ends", () => {
  const judgmentFor = () => ({ ok: true, continue: false, momentum: 0.1, signal: "resolved", reason: "settled" });
  const res = simulate({ replies: [{ sid: "b", name: "Bram Ironhand", text: "Good. That's settled, goodnight." }], judgmentFor });
  assert.equal(res.speakers.length, 0);
  const rules = simulate({ replies: [{ sid: "b", name: "Bram Ironhand", text: "Agreed. Goodbye then." }], judgmentFor: null });
  assert.equal(rules.speakers.length, 0);
});

test("repetition triggers wind-down", () => {
  const rep = "The soup is warm tonight and the fire crackles softly.";
  const messages = [msg("u", null, "R", "Hi"), msg("1", "c", "Cora", rep), msg("2", "l", "Lyra", rep), msg("3", "b", "Bram", rep)];
  const d = RP.decideFollowUp({ group, candidates: chars, messages, counts: { c: 1, l: 1, b: 1 }, rng: () => 0.0 });
  assert.equal(d.repetitive, true);
  assert.ok(d.momentum <= 0.3);
});

test("hard cap ends the chain gracefully", () => {
  const judgmentFor = () => ({ ok: true, continue: true, momentum: 0.9, signal: "tension", reason: "still going" });
  const res = simulate({ replies: [{ sid: "b", name: "Bram", text: "And another thing!" }, { text: "Oh really? Then prove it!" }], judgmentFor, settings: { followUpMaxChain: 6 } });
  assert.ok(res.chain <= 6, "chain " + res.chain);
  assert.equal(res.decisions[res.decisions.length - 1].capHit, true);
});

test("follow-up judgment parser reads momentum and wind-down", () => {
  const j = RP.parseFollowUpJudgment('{"continue":true,"momentum":0.8,"next":"Cora Vance","signal":"question","reason":"asked Cora"}', chars);
  assert.equal(j.ok, true); assert.equal(j.nextId, "c"); assert.equal(j.momentum, 0.8);
  const w = RP.parseFollowUpJudgment('{"continue":false,"momentum":0.1,"signal":"goodbye"}', chars);
  assert.equal(w.continue, false);
  assert.equal(RP.parseFollowUpJudgment("nonsense", chars).ok, false);
});

test("queued messages keep order and drain one at a time", () => {
  let q = [];
  q = RP.enqueueUserMessage(q, "first");
  q = RP.enqueueUserMessage(q, "  ");
  q = RP.enqueueUserMessage(q, "second");
  assert.deepEqual(q.map((x) => x.text), ["first", "second"]);
  let r = RP.takeNextQueuedMessage(q);
  assert.equal(r.next.text, "first");
  r = RP.takeNextQueuedMessage(r.queue);
  assert.equal(r.next.text, "second");
  assert.equal(r.queue.length, 0);
  assert.equal(RP.takeNextQueuedMessage([]).next, null);
});
