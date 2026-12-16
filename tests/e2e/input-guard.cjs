// e2e: taps, typing and focus survive background repaints (site 1.7.26).
// node tests/e2e/input-guard.cjs [desktop|mobile] [legacy]
// Self-contained: serves the repo on a free port and runs the real lorapage.js + loracreate.js + ui-guard.js against an
// in-page fake helper (tests/e2e/input-guard-harness). While the LoRA page is repainted every 25 ms (like download ticks
// and Create LoRA's long poll on a busy job), it presses tabs and Gather with a human-length press (110 ms between down
// and up), types into fields, leaves a changed number field by pressing Gather (change → repaint on blur), and presses
// Gather with the tag autocomplete open. "legacy" runs the same against the pre-1.7.26 innerHTML repaints to show the
// bug (expect failures there). Needs puppeteer-core (NODE_PATH) and Chrome (CHROME or /usr/bin/google-chrome).
const http = require("http"), fs = require("fs"), path = require("path");
const puppeteer = require("puppeteer-core");
const ROOT = path.resolve(__dirname, "..", "..");
const MODE = process.argv[2] || "desktop", LEGACY = process.argv.includes("legacy"), MOBILE = MODE === "mobile";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".txt": "text/plain", ".json": "application/json" };
const srv = http.createServer((q, s) => {
  const p = path.join(ROOT, decodeURIComponent(new URL(q.url, "http://x").pathname));
  if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { s.writeHead(404); return s.end(); }
  s.writeHead(200, { "Content-Type": TYPES[path.extname(p)] || "application/octet-stream" }); fs.createReadStream(p).pipe(s);
});
let fails = 0; const res = [];
const check = (ok, name, extra = "") => { res.push({ ok, name }); if (!ok) fails++; console.log((ok ? "  ok   " : "  FAIL ") + name + (extra ? "  (" + extra + ")" : "")); };

(async () => {
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = "http://127.0.0.1:" + srv.address().port + "/tests/e2e/input-guard-harness/index.html" + (LEGACY ? "?legacy=1" : "");
  const br = await puppeteer.launch({ executablePath: process.env.CHROME || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox", "--disable-gpu"] });
  const p = await br.newPage();
  const errs = []; let dialogs = 0;
  p.on("pageerror", (e) => errs.push(e.message)); p.on("dialog", (d) => { dialogs++; d.dismiss().catch(() => {}); });
  p.on("console", (m) => { if (m.type() === "error" && !/favicon|404/.test(m.text())) errs.push(m.text()); });
  await p.setViewport(MOBILE ? { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { width: 1280, height: 860 });
  const cdp = await p.target().createCDPSession();
  await p.evaluateOnNewDocument(() => { window.__long = []; try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__long.push(Math.round(e.duration)); }).observe({ type: "longtask", buffered: true }); } catch {} });
  await p.goto(url);
  await p.waitForFunction(() => window.__ready, { timeout: 15000 }).catch((e) => { console.log("page errors:", errs.join(" | ")); throw e; });
  // A human press: down, 110 ms, up, at the element's centre (found again right before the press).
  const press = async (sel, hold = 110) => {
    const box = await p.evaluate((sel) => { const e = document.querySelector(sel); if (!e) return null; e.scrollIntoView({ block: "nearest" }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }, sel);
    if (!box) throw new Error("no " + sel);
    if (MOBILE) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x, y: box.y }] }); await sleep(hold);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } else { await p.mouse.move(box.x, box.y); await p.mouse.down(); await sleep(hold); await p.mouse.up(); }
  };
  const storm = (on) => p.evaluate((on) => { clearInterval(window.__storm); if (on) window.__storm = setInterval(() => window.LMWLoras.repaint(), 25); }, on);
  const activeTab = () => p.$eval(".lp-tabs .as-tab.active", (e) => e.dataset.t).catch(() => "");
  try {
    await p.evaluate(() => window.LMWLoras.open("library")); await p.waitForSelector(".lp-tabs");
    await storm(true);
    // 1. Tabs while the page repaints every 25 ms.
    let hit = 0; const seq = ["downloads", "stacks", "settings", "library", "stacks", "downloads", "library", "settings", "stacks", "library"];
    for (const t of seq) { await press('.lp-tabs [data-t="' + t + '"]'); await sleep(120); if ((await activeTab()) === t) hit++; }
    check(hit === seq.length, "tab presses during repaints", hit + "/" + seq.length);
    // 2. Create LoRA: status box first, then typing.
    await press('.lp-tabs [data-t="create"]');
    // (legacy: that press is often swallowed too; open the tab directly so the rest still runs)
    if (!(await p.waitForSelector('[data-lk="lc-trigger"]', { timeout: 3000 }).catch(() => null))) { check(false, "Create tab press"); await p.evaluate(() => window.LMWLoras.open("create")); await p.waitForSelector('[data-lk="lc-trigger"]', { timeout: 10000 }); }
    await sleep(400);
    const st0 = await p.$eval("#lc-status", (e) => ({ role: e.getAttribute("role"), live: e.getAttribute("aria-live"), text: e.textContent })).catch(() => null);
    if (!LEGACY) check(!!st0 && st0.role === "status" && st0.live === "polite" && /Ready/.test(st0.text), "status box at the top (role=status, aria-live=polite)", st0 && st0.text);
    const sameEl = await p.evaluate(async () => { const a = document.querySelector('[data-lk="lc-trigger"]'); await new Promise((r) => setTimeout(r, 300)); return a === document.querySelector('[data-lk="lc-trigger"]'); });
    if (!LEGACY) check(sameEl, "fields stay the same element across repaints");
    await press('[data-lk="lc-trigger"]'); await sleep(50);
    const word = "hello_world_123";
    await p.keyboard.type(word, { delay: 35 });
    const tv = await p.evaluate(() => { const e = document.querySelector('[data-lk="lc-trigger"]'); return { v: e.value, focus: document.activeElement === e, caret: e.selectionStart }; });
    check(tv.v === word && tv.focus && tv.caret === word.length, "typing while repaints run (value, focus, caret)", JSON.stringify(tv));
    // 3. Gather pressed while polls tick, right after changing the count (change fires on blur → repaint).
    const gather = async (label, prep) => {
      let ok = 0, instant = 0; const N = 4;
      for (let i = 0; i < N; i++) {
        await p.evaluate(() => { window.__T.gathering = false; window.__T.posts = []; }); await sleep(350);
        await prep(i);
        const before = await p.evaluate(() => window.__T.posts.length);
        await press('[data-lc="start"]');
        const quick = await p.evaluate(() => new Promise((r) => setTimeout(() => r(document.querySelector("#lc-status")?.textContent || ""), 60)));
        if (/Starting gather/.test(quick)) instant++;
        await sleep(1500);
        if ((await p.evaluate(() => window.__T.posts.length)) > before) ok++;
      }
      check(ok === N, label, ok + "/" + N + " started");
      if (!LEGACY) check(instant === N, label + ": status says Starting gather… within 60 ms", instant + "/" + N);
    };
    await p.evaluate(() => { const e = document.querySelector('[data-lk="lc-tags"]'); e.value = "jett_fillmore"; e.dispatchEvent(new Event("input", { bubbles: true })); });
    await gather("Gather pressed during poll ticks", async () => {});
    await gather("Gather pressed straight after editing How many pictures", async (i) => { await press('[data-lk="lc-count"]'); await p.keyboard.down("Control"); await p.keyboard.press("a"); await p.keyboard.up("Control"); await p.keyboard.type(String(150 + 10 * (i + 1)), { delay: 20 }); });
    // 4. With the autocomplete list open.
    await gather("Gather pressed with the tag autocomplete open", async () => {
      await press('[data-lk="lc-tags"]'); await p.keyboard.down("Control"); await p.keyboard.press("a"); await p.keyboard.up("Control");
      await p.keyboard.type("jett", { delay: 30 });
      await p.waitForFunction(() => { const e = document.querySelector(".lc-ac"); return e && getComputedStyle(e).display !== "none"; }, { timeout: 4000 }).catch(() => {});
    });
    const acSeen = await p.evaluate(() => window.__T.acCalls);
    check(acSeen > 0, "autocomplete was asked", String(acSeen));
    // 5. A second press while the first gather is still starting does nothing twice and says so.
    await p.evaluate(() => { window.__T.gathering = false; window.__T.posts = []; }); await sleep(300);
    await press('[data-lc="start"]'); await sleep(150); await press('[data-lc="start"]');
    await sleep(1600);
    const nPosts = await p.evaluate(() => window.__T.posts.length);
    check(nPosts === 1, "double press starts one gather", String(nPosts));
    // 6. Status box follows the job, and a validation error is not wiped by the next poll.
    if (!LEGACY) {
      await sleep(400);
      const g = await p.$eval("#lc-status", (e) => e.textContent);
      check(/Gathering/.test(g) && /posts checked/.test(g), "status shows the gathering job", g);
      await p.evaluate(() => { window.__T.gathering = false; const e = document.querySelector('[data-lk="lc-tags"]'); e.value = ""; e.dispatchEvent(new Event("input", { bubbles: true })); window.LMWLoraCreate.state.st.jobs = []; });
      await sleep(400);
      await press('[data-lc="start"]'); await sleep(1200);
      const e1 = await p.$eval("#lc-status", (e) => ({ t: e.textContent, c: e.className }));
      check(/Type a tag to learn first/.test(e1.t) && /k-error/.test(e1.c), "validation error shown in the status box and kept across polls", e1.t);
    }
    // 7. Tabs again with the autocomplete open.
    await press('[data-lk="lc-tags"]'); await p.keyboard.type("je", { delay: 30 }); await sleep(500);
    await press('.lp-tabs [data-t="stacks"]'); await sleep(200);
    check((await activeTab()) === "stacks", "tab press with the autocomplete open");
    const lt = await p.evaluate(() => window.__long || []);
    console.log("  info long tasks (>50 ms) during the run: " + lt.length + (lt.length ? ", longest " + Math.max(...lt) + " ms" : ""));
    await storm(false);
    check(dialogs === 0, "no native dialogs");
    check(errs.length === 0, "no page errors", errs.slice(0, 3).join(" | "));
  } catch (e) { console.log("ERROR", e.stack || e); fails++; }
  await br.close(); srv.close();
  console.log((LEGACY ? "[legacy] " : "") + MODE + ": " + (res.length - res.filter((r) => !r.ok).length) + "/" + res.length + " checks passed");
  process.exit(fails ? 1 : 0);
})();
