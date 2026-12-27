// 2.2.0: ordered chat steps (multiple thought bubbles + tool bubbles), bubble payloads, caps.
import assert from "node:assert/strict";
import * as C from "../agent-server/context-core.js";
import fs from "node:fs";

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; console.log("PASS " + m); };

{
  const L = C.makeStepLog();
  L.roundStart(); L.addReasoning("Thought A"); L.addContent("Searching now.");
  L.addTool({ name: "web_search", args: { query: "foxes" }, label: "Searched web: foxes", ok: true, result: { content: "1. Fox facts" } });
  L.roundStart(); L.addReasoning("Thought B");
  L.addTool({ name: "generate_image", args: { prompt: "a fox in snow", width: 1024 }, label: "Image", ok: true, result: { content: "{\"seed\":1}", image: { prompt: "a fox in snow" } } });
  L.roundStart(); L.addReasoning("Thought C"); L.addContent("Here is your fox.");
  const st = L.out();
  ok(st.map((s) => s.k).join(",") === "think,text,tool,think,tool,think,text", "steps keep chronological order: think, tool, think, tool, think, answer");
  ok(st.filter((s) => s.k === "think").map((s) => s.text).join("|") === "Thought A|Thought B|Thought C", "three distinct thought bubbles, not merged");
  const ws = st[2];
  ok(ws.name === "web_search" && /"query": "foxes"/.test(ws.args) && ws.result === "1. Fox facts", "tool bubble keeps command (name + args) and result");
  const gi = st[4];
  ok(gi.image === true && gi.prompt === "a fox in snow" && !("args" in gi) && !("result" in gi), "image bubble keeps just the prompt (no args/result)");
  ok(C.stepsWorthSaving(st), "steps with tools are saved");
}
{
  const L = C.makeStepLog();
  L.roundStart(); L.addReasoning("only one"); L.addContent("answer");
  ok(!C.stepsWorthSaving(L.out()), "a plain reply with one thought keeps the old rendering (no steps saved)");
}
{
  const L = C.makeStepLog();
  L.roundStart(); L.addReasoning("bad try"); L.retry(); L.addReasoning("good try");
  ok(L.out().length === 1 && L.out()[0].text === "good try", "a silent retry drops the failed attempt's thought");
}
{
  const L = C.makeStepLog();
  L.addContent("<think>inline thought</think>Visible");
  const st = L.out();
  ok(st[0].k === "think" && st[0].text === "inline thought" && st[1].text === "Visible", "text-mode <think> tags become thought steps");
}
{
  const L = C.makeStepLog();
  L.addTool({ name: "web_browse", args: {}, label: "Browsed", ok: true, result: { content: "x".repeat(50000) } });
  const st = L.out();
  ok(st[0].result.length < C.STEP_RESULT_CAP + 80 && /more characters not kept/.test(st[0].result), "huge tool results are capped (~6 KB)");
  L.addTool({ name: "generate_image", args: { prompt: "secret" }, label: "Image (prompt hidden)", ok: true, result: { image: { priv: 1 } } });
  const g = L.out()[1];
  ok(g.priv === true && g.prompt === "", "Privacy Lock: hidden image prompts are not stored in the bubble");
}
{
  const app = fs.readFileSync(new URL("../app.js", import.meta.url), "utf8");
  ok(/function paintAssistant/.test(app) && /Thought process · /.test(app), "page renders numbered thought bubbles");
  ok(/step-chip/.test(app) && /aria-expanded/.test(app), "tool bubbles are accessible buttons");
  ok(/function captureScroll/.test(app) && /function restoreScroll/.test(app), "delete keeps the scroll anchor");
  ok(/Load older messages/.test(app) && /loadRecentMessages/.test(app), "recent-window loading + Load older messages button");
  const runs = fs.readFileSync(new URL("../agent-server/runs.js", import.meta.url), "utf8");
  ok(/makeStepLog/.test(runs) && /steps: st/.test(runs), "rig-side chat runs save ordered steps");
  const comfy = fs.readFileSync(new URL("../comfy.js", import.meta.url), "utf8");
  ok((comfy.match(/galBtn\(/g) || []).length >= 5, "Gallery button on simple image, video and Advanced LoadImage boxes");
  const srv = fs.readFileSync(new URL("../agent-server/server.js", import.meta.url), "utf8");
  ok(/gallery-input/.test(srv), "helper copies gallery images into ComfyUI input on the PC");
}
console.log(n + " passed");
