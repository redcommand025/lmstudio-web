// v2.4.0: restoreScroll (now in chat-view.js) must stop correcting after at most one cancellable rAF,
// never loop forever, and never schedule a 120 ms timer that fights user scrolling.
import assert from "node:assert/strict";
import fs from "node:fs";

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; console.log("PASS " + m); };

const cv = fs.readFileSync(new URL("../chat-view.js", import.meta.url), "utf8");
ok(/restoreScroll\(snap, again\)/.test(cv), "found restoreScroll in chat-view.js");
ok(!/setTimeout\(\(\) => restoreScroll/.test(cv), "no 120 ms setTimeout fighting user scroll");

// Load chat-view.js in a minimal fake DOM and verify restoreScroll writes at most twice (sync + 1 rAF) and leaves 0 pending.
let rafs = [], timers = [], writes = 0, top = 500;
const boxEl = {
  style: {},
  get scrollTop() { return top; },
  set scrollTop(v) { writes++; top = v; },
  scrollHeight: 5000, clientHeight: 600,
  getBoundingClientRect: () => ({ top: 0 }),
  querySelectorAll: () => [],
  addEventListener: () => {},
};
const fakeWin = {
  matchMedia: () => ({ matches: false }),
  CSS: { escape: (s) => s },
};
const fakeDoc = {
  addEventListener: () => {},
  getElementById: () => null,
};
new Function("window", "document", "requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout", cv)(
  fakeWin, fakeDoc,
  (f) => { rafs.push(f); return rafs.length; },
  () => {},
  (f) => { timers.push(f); return timers.length; },
  () => {}
);
const S = fakeWin.LMWChat.scroller;
S.init(boxEl, null);
const anchor = { el: { isConnected: true, getBoundingClientRect: () => ({ top: 40 }) }, off: 10, msg: null };
S.restoreScroll({ top: 500, anchor });
for (let frame = 0; frame < 60; frame++) {
  const r = rafs; rafs = []; r.forEach((f) => f());
}
const t = timers; timers = []; t.forEach((f) => f());
ok(writes >= 1 && writes <= 2, "restoreScroll corrects at most twice (now + 1 rAF): " + writes + " writes");
ok(rafs.length === 0 && timers.length === 0, "no restore is still scheduled after the follow-up");

// Also verify app.js delegates captureScroll/restoreScroll to LMWChat.scroller.
const app = fs.readFileSync(new URL("../app.js", import.meta.url), "utf8");
ok(/function captureScroll\(/.test(app) && /function restoreScroll\(/.test(app), "app.js exposes captureScroll/restoreScroll delegates");
console.log(n + " passed");
