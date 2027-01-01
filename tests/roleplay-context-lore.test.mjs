
import test from "node:test";
import assert from "node:assert/strict";
import * as RP from "../roleplay-core.js";

test("v2.11.1 context size: Auto uses loaded length, override is capped by it", () => {
  assert.equal(RP.resolveRoleplayContext({ loadedContext: 100096 }), 100096);
  assert.equal(RP.resolveRoleplayContext({ loadedContext: 100096, override: 16000 }), 16000);
  assert.equal(RP.resolveRoleplayContext({ loadedContext: 100096, override: 200000 }), 100096);
  assert.equal(RP.resolveRoleplayContext({ loadedContext: 0 }), 8192);
  assert.equal(RP.resolveRoleplayContext({ loadedContext: 0, override: 32000 }), 32000);
  assert.equal(RP.normalizeStorySettings({}).contextSize, 0);
  assert.equal(RP.normalizeStorySettings({ contextSize: 12000 }).contextSize, 12000);
});

test("v2.11.1 lorebook: constants do not seed recursion, regex plain keys honor whole words, card text not scanned", () => {
  const book = {
    id: "b", name: "World", enabled: true, scan_depth: 4, recursive: true,
    entries: [
      { uid: 0, comment: "City", keys: ["City"], constant: true, regex: true, match_whole_words: true, content: "The city treats cross-species bonds as sacred and has crystalline waterways." },
      { uid: 1, comment: "Bond Magic", keys: ["bond"], regex: true, match_whole_words: true, content: "Bond magic." },
      { uid: 2, comment: "Waterways", keys: ["crystalline waterways"], regex: true, match_whole_words: true, content: "Waterways." },
      { uid: 3, comment: "Party", keys: ["art"], regex: false, content: "Art." },
    ],
  };
  const msgs = [{ role: "user", swipes: ["We cook dinner at home."], swipe_id: 0 }];
  const r = RP.evaluateLorebooks([book], msgs, { rng: () => 0.5 });
  assert.deepEqual(r.activated.map((a) => a.entry.comment), ["City"]);
  const r2 = RP.evaluateLorebooks([book], [{ role: "user", swipes: ["Tell me about the bond and art."], swipe_id: 0 }], { rng: () => 0.5 });
  const names = r2.activated.map((a) => a.entry.comment).sort();
  assert.deepEqual(names, ["Bond Magic", "City", "Party"]);
  const r3 = RP.evaluateLorebooks([book], [{ role: "user", swipes: ["We throw a party."], swipe_id: 0 }], { rng: () => 0.5 });
  assert.ok(!r3.activated.some((a) => a.entry.comment === "Party"), "substring 'art' in 'party' must not trigger with whole-word default");

  const ch = { id: "c1", name: "Jenny", description: "She deepens your bond with others and loves art." };
  const built = RP.buildRoleplayPrompt({ character: ch, messages: msgs, lorebooks: [book], rng: () => 0.5 });
  assert.deepEqual(built.lorebookResult.activated.map((a) => a.entry.comment), ["City"]);
});

test("v2.11.1 relationships: inner opinions sync into the Relationships tab without overwriting manual notes", () => {
  const chars = [{ id: "l", name: "Lucy" }, { id: "j", name: "Jenny" }];
  const st = { spaces: {
    l: { inner: { opinions: { Boe: "affectionate, playful partner" } } },
    j: { inner: { opinions: { Boe: "supportive", Lucy: "sweet", Someone: "neutral" } } },
  } };
  const r1 = RP.syncRelationshipsFromOpinions([], st, chars, { userName: "Boe" });
  assert.equal(r1.changed, 3);
  assert.ok(r1.relationships.some((r) => r.from_id === "l" && r.to_id === "user" && r.source === "auto" && r.affinity > 0));
  assert.ok(r1.relationships.some((r) => r.from_id === "j" && r.to_id === "l"));
  const manual = [{ from_id: "j", to_id: "user", label: "wary", affinity: -20, note: "manual note", source: "manual" }];
  const r2 = RP.syncRelationshipsFromOpinions(manual, st, chars, { userName: "Boe" });
  assert.equal(r2.relationships.find((r) => r.from_id === "j" && r.to_id === "user").note, "manual note");
  const st2 = { spaces: { j: { inner: { opinions: { Boe: "cold and resentful" } } } } };
  const auto = [{ from_id: "j", to_id: "user", label: "supportive", affinity: 40, note: "supportive", source: "auto" }];
  const r3 = RP.syncRelationshipsFromOpinions(auto, st2, chars, { userName: "Boe" });
  const upd = r3.relationships.find((r) => r.from_id === "j" && r.to_id === "user");
  assert.equal(upd.note, "cold and resentful");
  assert.ok(upd.affinity < 0);
  const back = RP.opinionsFromRelationships(manual, chars, { userName: "Boe" });
  assert.equal(back.j.Boe, "manual note");
});

test("v2.11.1 relationship suggestions parse JSON after reasoning, including unclosed think", () => {
  const chars = [{ id: "l", name: "Lucy" }, { id: "j", name: "Jenny" }];
  const ok = RP.parseRelationshipSuggestions('<think>reasoning</think>\n{"updates":[{"from":"Lucy","to":"Boe","label":"trusts","affinity":35,"note":"close"}]}', chars, "Boe");
  assert.equal(ok.length, 1);
  assert.equal(ok[0].to_id, "user");
  assert.equal(RP.parseRelationshipSuggestions("<think>only reasoning, cut off", chars, "Boe").length, 0);
});
