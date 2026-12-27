// v2.3.4 e2e: scrolling up works again on image prompts.
// node tests/e2e/scroll-up.cjs desktop|mobile
// Checks, with real wheel (desktop) or touch swipes (mobile):
//  - Image mode feed: scroll up through older image prompts; after deleting an image prompt, scrolling up still works
//    and the delete itself keeps the view steady.
//  - Chat: scrolling up loads older messages and keeps going up to the very first message.
//  - Expanded "Image prompt" bubble in Chat, the prompt box (#input) in Image mode, and the Lightbox prompt: a long
//    prompt scrolled to its end can be scrolled back up.
// Servers: SITE (default :8096), HELPER (default :8799, token modes-token). Needs NODE_PATH with puppeteer-core.
const L = require("./lib.cjs");
const { check, sleep, admin } = L;
const MOBILE = process.argv[2] === "mobile";
const TAG = MOBILE ? "mobile" : "desktop";

(async () => {
  const br = await L.launch(); const errs = []; const dialogs = [];
  const u = await L.newUser("scrollup-" + TAG);
  const uid = u.user.id;
  const p = await L.open(br, { width: MOBILE ? 390 : 1280, height: MOBILE ? 844 : 800, mobile: MOBILE, errs });
  p.on("dialog", async (d) => { dialogs.push(d.type()); await d.dismiss(); });
  const cdp = await p.createCDPSession();
  const center = (sel) => p.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, top: r.top, bottom: r.bottom, h: r.height }; });
  // One "scroll up" gesture over the element at (x, y): wheel up on desktop, finger drag downwards on mobile.
  const gestureUp = async (x, y, dist = 400, box = { top: -1e4, bottom: 1e4, h: 800 }) => {
    if (!MOBILE) { await p.mouse.move(x, y); await p.mouse.wheel({ deltaY: -dist }); }
    else {
      // Start low inside the element and drag the finger down (never leaving the element), so the swipe scrolls it up.
      const span = Math.min(dist * 0.6, Math.max(40, box.h * 0.6));
      const y0 = Math.min(Math.max(y, box.top + 8), box.bottom - span - 8);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: y0 }] });
      for (let k = 1; k <= 10; k++) { await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y0 + k * (span / 10) }] }); await sleep(16); }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
    await sleep(MOBILE ? 900 : 600);
  };
  const topOf = (sel) => p.$eval(sel, (e) => Math.round(e.scrollTop));
  const openConv = async (cid) => {
    if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); });
    await sleep(300);
    await p.evaluate((cid) => document.querySelector('.conv[data-id="' + cid + '"]')?.click(), cid);
    await sleep(2800);
  };
  try {
    const [, conv] = await admin("POST", "/rest/v1/conversations", { user_id: uid, title: "Long image chat", mode: "chat" }, { Prefer: "return=representation" });
    const cid = conv[0].id; const t = Date.now(); const msgs = [];
    const prompt = Array.from({ length: 60 }, (_, i) => "prompt line " + i + ", highly detailed").join("\n");
    for (let i = 0; i < 80; i++) msgs.push({ user_id: uid, conversation_id: cid, role: i % 2 ? "assistant" : "user", content: "message " + i + " " + "lorem ipsum ".repeat(8 + (i % 4) * 10), meta: null, created_at: new Date(t - (300 - i) * 60000).toISOString() });
    msgs.push({ user_id: uid, conversation_id: cid, role: "assistant", content: "Here is the image.", meta: { steps: [{ k: "tool", name: "generate_image", label: "Image", ok: true, image: true, prompt }, { k: "text", text: "Here is the image." }] }, created_at: new Date(t - 1000).toISOString() });
    const [si] = await admin("POST", "/rest/v1/messages", msgs);
    check(TAG + ": seeded a long chat with an Image prompt bubble", si === 201, String(si));
    await p.goto(process.env.SITE || "http://localhost:8096/", { waitUntil: "networkidle2" });
    await p.type("#auth-email", u.email); await p.type("#auth-password", u.pw); await p.click("#auth-submit");
    await p.waitForSelector("#app-view:not(.hidden)"); await sleep(1500);

    // ---------- Image mode feed ----------
    await L.pickMode(p, "comfy"); await sleep(3000);
    for (let i = 0; i < 8; i++) {
      await p.click("#input");
      await p.evaluate((t) => { const el = document.querySelector("#input"); el.value = t; el.dispatchEvent(new Event("input", { bubbles: true })); }, "image prompt " + i + " " + "very detailed cinematic lighting, ".repeat(10));
      await p.click("#send"); await sleep(2500);
    }
    await sleep(2500);
    const feed = () => p.evaluate(() => { const b = document.querySelector("#messages"); return { top: Math.round(b.scrollTop), h: b.scrollHeight, cards: b.querySelectorAll(".cf-card").length }; });
    let f = await feed();
    check(TAG + ": Image mode feed has 8 image prompts and starts at the newest", f.cards === 8 && f.top > 300, JSON.stringify(f));
    let m = await center("#messages");
    const start = f.top; let prev = f.top, movedUp = 0;
    for (let i = 0; i < 3; i++) { await gestureUp(m.x, m.y, 300, m); f = await feed(); if (f.top < prev - 20) movedUp++; prev = f.top; }
    check(TAG + ": Image mode feed scrolls up through older image prompts", movedUp === 3 && f.top < start - 200, "start " + start + " now " + f.top);

    // Delete a visible image prompt: the view stays steady, and scrolling up still works afterwards.
    const visBefore = await p.evaluate(() => { const b = document.querySelector("#messages"); const bt = b.getBoundingClientRect().top; const cards = [...b.querySelectorAll(".cf-card")]; const c = cards.find((c) => c.getBoundingClientRect().bottom > bt + 1); return { id: c?.dataset.id, off: c ? Math.round(c.getBoundingClientRect().top - bt) : null, ids: cards.map((c) => c.dataset.id) }; });
    await p.evaluate((id) => { const cards = [...document.querySelectorAll(".cf-card")]; const i = cards.findIndex((c) => c.dataset.id === id); (cards[i + 1] || cards[i - 1]).querySelector("[data-a=delete]")?.click(); }, visBefore.id);
    await sleep(700);
    await p.evaluate(() => { const b = [...document.querySelectorAll("button")].find((x) => /^Delete$/i.test(x.textContent.trim()) && x.offsetParent && !x.closest(".cf-card")); b?.click(); });
    await sleep(1200);
    const visAfter = await p.evaluate((id) => { const b = document.querySelector("#messages"); const c = b.querySelector('.cf-card[data-id="' + id + '"]'); return { cards: b.querySelectorAll(".cf-card").length, off: c ? Math.round(c.getBoundingClientRect().top - b.getBoundingClientRect().top) : null, top: Math.round(b.scrollTop) }; }, visBefore.id);
    check(TAG + ": deleting an image prompt keeps the view steady (v2.2.0 behaviour)", visAfter.cards === 7 && visAfter.off != null && Math.abs(visAfter.off - visBefore.off) <= 4, JSON.stringify({ before: visBefore.off, after: visAfter.off }));
    await sleep(600);
    prev = (await feed()).top; movedUp = 0; const seq = [prev];
    for (let i = 0; i < 3; i++) { await gestureUp(m.x, m.y, 300, m); f = await feed(); seq.push(f.top); if (f.top < prev - 20) movedUp++; prev = f.top; }
    check(TAG + ": after deleting an image prompt, the feed still scrolls up (no snap back)", movedUp === 3, "scrollTop " + seq.join(" → "));

    // ---------- prompt box (#input) in Image mode ----------
    const long = Array.from({ length: 40 }, (_, i) => "line " + i + " of a long image prompt").join("\n");
    await p.click("#input");
    await p.evaluate((t) => { const i = document.querySelector("#input"); i.value = t; i.dispatchEvent(new Event("input", { bubbles: true })); i.scrollTop = i.scrollHeight; }, long);
    await sleep(300);
    const in0 = await topOf("#input");
    const ib = await center("#input");
    for (let i = 0; i < 2; i++) await gestureUp(ib.x, ib.y, 200, ib);
    const in1 = await topOf("#input");
    check(TAG + ": long prompt in the Image mode prompt box scrolls up", in0 > 100 && in1 < in0 - 40, in0 + " → " + in1);
    await p.evaluate(() => { const i = document.querySelector("#input"); i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); });

    // ---------- Lightbox prompt ----------
    // Give the newest image prompt many lines so the Lightbox prompt area overflows on desktop too.
    {
      const gens = (await admin("GET", `/rest/v1/comfy_generations?user_id=eq.${uid}&select=id,params&order=created_at.desc&limit=1`))[1];
      const g = gens[0];
      if (g) await admin("PATCH", "/rest/v1/comfy_generations?id=eq." + g.id, { params: { ...g.params, positive: Array.from({ length: 50 }, (_, i) => "lightbox prompt line " + i + ", very detailed").join("\n") } });
      const cid = await p.evaluate(() => document.querySelector(".conv.active, .conv[aria-current]")?.dataset.id || null);
      await p.reload({ waitUntil: "networkidle2" }); await sleep(2000);
      await L.pickMode(p, "comfy"); await sleep(1500);
      const opened = await p.evaluate(() => { const c = [...document.querySelectorAll(".conv")].find((c) => /image prompt/.test(c.innerText)); if (c) { c.click(); return c.innerText.slice(0, 30); } return [...document.querySelectorAll(".conv")].map((c) => c.innerText.slice(0, 30)); });
      console.log("  reopened image session", JSON.stringify(opened), cid || "");
      await sleep(3000);
    }
    await p.evaluate(() => { const b = document.querySelector("#messages"); b.scrollTop = b.scrollHeight; }); await sleep(800);
    await p.evaluate(() => { const bs = [...document.querySelectorAll(".cf-card .cf-imgbtn")]; bs[bs.length - 1]?.scrollIntoView({ block: "center" }); }); await sleep(600);
    const lbOpen = await p.evaluate(() => { const b = [...document.querySelectorAll(".cf-card .cf-imgbtn")].find((x) => { const r = x.getBoundingClientRect(); return r.bottom > 60 && r.top < innerHeight - 60; }); if (b) { b.click(); return true; } return false; });
    await sleep(2000);
    const lb = () => p.evaluate(() => { const m = document.querySelector(".gal-lb-meta"); return m ? { st: Math.round(m.scrollTop), sh: m.scrollHeight, ch: m.clientHeight } : null; });
    let l = await lb();
    if (lbOpen && l && l.sh > l.ch + 20) {
      await p.evaluate(() => { const m = document.querySelector(".gal-lb-meta"); m.scrollTop = m.scrollHeight; }); await sleep(200);
      const l0 = (await lb()).st; const mb = await center(".gal-lb-meta");
      for (let i = 0; i < 2; i++) await gestureUp(mb.x, mb.y, 160, mb);
      const l1 = (await lb()).st;
      check(TAG + ": long prompt in the Lightbox scrolls up", l1 < l0 - 20, l0 + " → " + l1);
    } else console.log("  (lightbox prompt fits without scrolling on " + TAG + ": " + JSON.stringify(l) + ")");
    await p.keyboard.press("Escape"); await sleep(600);

    // ---------- Chat: recent-first pagination + Image prompt bubble ----------
    await L.pickMode(p, "chat"); await sleep(1500);
    await openConv(cid);
    // Image prompt bubble
    const chip = await p.evaluate(() => { const c = document.querySelector(".step-chip.is-image"); if (!c) return false; c.click(); c.scrollIntoView({ block: "start" }); return true; });
    await sleep(600);
    const pre = () => p.evaluate(() => { const e = document.querySelector(".step-detail:not(.hidden) .step-pre"); return e ? { st: Math.round(e.scrollTop), sh: e.scrollHeight, ch: e.clientHeight } : null; });
    let pr = await pre();
    check(TAG + ": expanded Image prompt bubble shows a long, scrollable prompt", chip && pr && pr.sh > pr.ch + 100, JSON.stringify(pr));
    if (pr) {
      await p.evaluate(() => { const e = document.querySelector(".step-detail:not(.hidden) .step-pre"); e.scrollTop = e.scrollHeight; }); await sleep(200);
      const p0 = (await pre()).st; const pb = await center(".step-detail:not(.hidden) .step-pre");
      for (let i = 0; i < 2; i++) await gestureUp(pb.x, pb.y, 200, pb);
      const p1 = (await pre()).st;
      check(TAG + ": long prompt inside the expanded Image prompt bubble scrolls up", p1 < p0 - 40, p0 + " → " + p1);
      await p.evaluate(() => document.querySelector(".step-chip.is-image")?.click());
    }
    // Pagination
    await p.evaluate(() => { const b = document.querySelector("#messages"); b.scrollTop = b.scrollHeight; }); await sleep(800);
    const chat = () => p.evaluate(() => { const b = document.querySelector("#messages"); return { top: Math.round(b.scrollTop), rows: b.querySelectorAll(".row").length, first: (b.querySelector(".row")?.innerText || "").replace(/\s+/g, " ").slice(0, 20), older: b.querySelector(".older-btn")?.textContent || "" }; });
    m = await center("#messages");
    let c = await chat(); let loads = 0, stuck = 0, lastRows = c.rows, lastTop = c.top;
    for (let i = 0; i < 140 && !(c.top === 0 && !c.older); i++) {
      await gestureUp(m.x, m.y, MOBILE ? 300 : 500, m);
      c = await chat();
      if (c.rows > lastRows) { loads++; stuck = 0; }
      else if (c.top >= lastTop - 5) stuck++; else stuck = 0;
      lastRows = c.rows; lastTop = c.top;
      if (process.env.DBG) console.log("  chat up", i, JSON.stringify(c), "stuck", stuck);
      if (stuck >= 4) { console.log("  stuck at", JSON.stringify(c)); break; }
    }
    await sleep(800); c = await chat();
    check(TAG + ": scrolling up loads older messages page by page", loads >= 2, loads + " pages loaded");
    check(TAG + ": scrolling up keeps working after older messages load, up to the first message", c.top === 0 && c.rows >= 80 && /message 0\b/.test(c.first), JSON.stringify(c) + (stuck >= 4 ? " STUCK" : ""));
    check(TAG + ": no page errors", errs.length === 0, errs.join(" | "));
    check(TAG + ": no native dialogs", dialogs.length === 0, dialogs.join(","));
  } catch (e) { check(TAG + ": test ran without exceptions", false, e.stack || String(e)); }
  await br.close();
  console.log(L.fails ? L.fails + " FAILED" : "all passed");
  process.exit(L.fails ? 1 : 0);
})();
