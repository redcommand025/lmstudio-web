// v2.3.4: restoreScroll must stop correcting after its two follow-ups. In 2.2.0-2.3.3 the follow-up call passed
// again = 2, "if (again)" was true, and it re-scheduled itself every animation frame forever, pinning the view so the
// user could no longer scroll up (after loading older messages, or after deleting a prompt / reply / image).
import assert from "node:assert/strict";
import fs from "node:fs";

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; console.log("PASS " + m); };

const app = fs.readFileSync(new URL("../app.js", import.meta.url), "utf8");
const start = app.indexOf("  function restoreScroll(");
const end = app.indexOf("\n  }\n", start) + 4;
const src = app.slice(start, end);
ok(start > 0 && /box\.scrollTop \+= delta/.test(src), "found restoreScroll in app.js");

// Run the real function with a fake clock: count how many times it writes scrollTop over ~2 s.
function run(source) {
  let rafs = [], timers = [], writes = 0, top = 500;
  const box = {
    style: {},
    get scrollTop() { return top; },
    set scrollTop(v) { writes++; top = v; },
    scrollHeight: 5000, clientHeight: 600,
    getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () => [],
  };
  const anchor = { el: { isConnected: true, getBoundingClientRect: () => ({ top: 40 }) }, off: 10, msg: null };
  const fn = new Function("$", "requestAnimationFrame", "setTimeout", source + "\nreturn restoreScroll;")(() => box, (f) => rafs.push(f), (f) => timers.push(f));
  fn({ top: 500, anchor });
  for (let frame = 0; frame < 120; frame++) { const r = rafs; rafs = []; r.forEach((f) => f()); if (frame === 8) { const t = timers; timers = []; t.forEach((f) => f()); } }
  const t = timers; timers = []; t.forEach((f) => f());
  return { writes, pending: rafs.length + timers.length };
}
const r = run(src);
ok(r.writes <= 3, "restoreScroll corrects at most 3 times (now, next frame, after 120 ms): " + r.writes + " writes");
ok(r.pending === 0, "no restore is still scheduled after the follow-ups: " + r.pending + " pending");

// The user scrolling afterwards is not undone: nothing runs later.
const buggy = src.replace("if (again === true)", "if (again)");
if (buggy !== src) { const b = run(buggy); ok(b.writes > 50, "the old \"if (again)\" check would loop forever (" + b.writes + " writes in 120 frames)"); }
console.log(n + " passed");
