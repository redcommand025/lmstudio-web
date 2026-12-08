// e2e: LoRA library categories on a SLOW link + no native dialogs.
// Regression: background answers (checkpoint base, lazy item details, list reloads) repainted the page and wiped what the
// user had typed in "New category" / "Add to a category", so pressing Add did nothing; a list reload that started before
// an edit could also bring back the old categories. Delete / rename / stack prompts used native confirm()/prompt(), which
// some browsers (kiosk / no-storage Chrome) never show.
// node tests/e2e/lora-categories.cjs desktop|mobile|nostorage
// Servers: /workspace/lmweb-lora-tests/start.sh (site :8096, helper :8799, mock ComfyUI :8189); override with SITE / HELPER.
const L = require("./lib.cjs");
const MODE = process.argv[2] || "desktop";
const MOBILE = MODE === "mobile", NOSTORE = MODE === "nostorage";
const { check, sleep } = L;
const SHOT = `/workspace/screens-lmweb/lora-categories${MOBILE ? "" : "-" + MODE}.png`;
(async () => {
  const br = await L.launch(); const errs = [];
  const u = await L.newUser("loracats-" + MODE);
  const p = await L.open(br, MOBILE ? { width: 390, height: 844, mobile: true, errs } : { width: 1366, height: 860, errs, nullLS: NOSTORE });
  // Native dialogs are "blocked" (as on the user's kiosk Chrome): record and dismiss.
  const dialogs = [];
  p.on("dialog", async (d) => { dialogs.push(d.type() + ": " + d.message().slice(0, 60)); await d.dismiss().catch(() => {}); });
  // Slow link: checkpoint lookup and lazy item details take 6 s.
  await p.setRequestInterception(true);
  let slowReload = false;
  p.on("request", (r) => {
    const url = r.url();
    const slow = r.method() === "GET" && (/\/api\/loras\/item\/|\/api\/loras\/ckpt/.test(url) || (slowReload && /\/api\/loras(\?|$)/.test(url)));
    if (slow) setTimeout(() => r.continue().catch(() => {}), 6000); else r.continue().catch(() => {});
  });
  await L.login(p, u);
  await L.pickMode(p, "comfy"); await sleep(1500);
  const openLib = async () => {
    if (MOBILE) { await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); }); await sleep(300); }
    await p.evaluate(() => document.querySelector("#side-tab-loras")?.click());
    await p.waitForSelector(".lora-page .lp-card", { timeout: 20000 }); await sleep(800);
  };
  await openLib();
  // Real taps / clicks at the element's centre (not element.click()), so overlays would be caught.
  const tap = async (sel, text) => {
    const h = await p.evaluateHandle((s, t) => [...document.querySelectorAll(s)].find((e) => !t || e.textContent.trim().includes(t)), sel, text || "");
    const el = h.asElement(); if (!el) { console.log("  MISSING", sel, text || ""); return false; }
    await el.evaluate((e) => e.scrollIntoView({ block: "center" })); await sleep(150);
    const b = await el.boundingBox(); if (!b) { console.log("  NOT VISIBLE", sel, text || ""); return false; }
    if (MOBILE) await p.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2); else await p.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
    await sleep(800); return true;
  };
  const type = async (sel, text) => { await tap(sel); await p.keyboard.type(text); };
  const val = (sel) => p.$eval(sel, (e) => e.value).catch(() => "<gone>");
  const chips = () => p.$$eval(".lp-cats .lp-cat[data-c]", (els) => els.map((e) => e.dataset.c));
  const mgr = () => p.$$eval(".lp-catedit [data-cat]", (els) => els.map((e) => e.dataset.cat));
  const dcats = () => p.$$eval(".lp-detail .cf-sec", (els) => { const s = els.find((e) => e.querySelector(".cf-sec-h")?.textContent === "Categories"); return s ? [...s.querySelectorAll(".lp-words .lp-word .lbl")].map((e) => e.textContent) : null; });
  const stored = async () => (await fetch(L.HELPER + "/api/loras", { headers: { Authorization: "Bearer modes-token" } }).then((r) => r.json()));
  const tag = (MODE === "desktop" ? "D" : MOBILE ? "M" : "N") + Date.now().toString(36).slice(-4);

  // ---- 1. category manager: type a new category while the slow checkpoint answer is still on its way ----
  await tap('.lp-cat[data-l="catmanage"]');
  check("✎ Categories opens the category manager", (await p.$(".lp-catedit")) !== null);
  await type('[data-lk="catnew"]', "New" + tag);
  await sleep(7000); // the checkpoint answer lands and repaints
  check("typed new-category name survives a background repaint (slow link)", (await val('[data-lk="catnew"]')) === "New" + tag, await val('[data-lk="catnew"]'));
  await tap('[data-l="catadd"]'); await sleep(800);
  check("Add creates the new category (chip row)", (await chips()).includes("New" + tag), (await chips()).join(","));
  check("new category is listed in the manager", (await mgr()).includes("New" + tag), (await mgr()).join(","));
  check("new-category box is cleared after adding", (await val('[data-lk="catnew"]')) === "");
  check("new category saved on the rig", (await stored()).categories.includes("New" + tag));
  // Enter key in the box also adds
  await type('[data-lk="catnew"]', "Enter" + tag);
  await p.keyboard.press("Enter"); await sleep(1200);
  check("Enter in the new-category box adds it", (await chips()).includes("Enter" + tag), (await chips()).join(","));
  await p.screenshot({ path: SHOT });

  // ---- 2. a list reload that started before the edit must not undo it ----
  slowReload = true;
  await p.evaluate(() => { window.LMWLoras.load(true); });
  await sleep(300);
  await type('[data-lk="catnew"]', "Race" + tag);
  await tap('[data-l="catadd"]'); await sleep(1500);
  check("category added while an older list reload is in flight shows right away", (await chips()).includes("Race" + tag), (await chips()).join(","));
  await sleep(7000); slowReload = false;
  check("older list reload doesn't remove it afterwards", (await chips()).includes("Race" + tag), (await chips()).join(","));

  // ---- 3. rename + delete inline (no native dialog) ----
  const renIdx = (await mgr()).indexOf("Enter" + tag);
  await p.evaluate((i, v) => { const el = document.querySelector(`.lp-catedit [data-lk="cat${i}"]`); el.value = v; }, renIdx, "Renamed" + tag);
  await p.evaluate((i) => { document.querySelector(`.lp-catedit [data-l="catren"][data-i="${i}"]`)?.click(); }, renIdx); await sleep(1500);
  check("Rename renames the category", (await chips()).includes("Renamed" + tag) && !(await chips()).includes("Enter" + tag), (await chips()).join(","));
  await p.evaluate((c) => { [...document.querySelectorAll(".lp-catedit [data-cat]")].find((e) => e.dataset.cat === c)?.querySelector('[data-l="catdel"]')?.click(); }, "Renamed" + tag); await sleep(600);
  check("Delete asks inline (no native confirm)", (await p.$$(".lp-catedit .lp-ask")).length === 1 && dialogs.length === 0, dialogs.join(" | "));
  await tap('.lp-catedit .lp-ask [data-l="askno"]');
  check("Cancel keeps the category", (await chips()).includes("Renamed" + tag));
  await p.evaluate((c) => { [...document.querySelectorAll(".lp-catedit [data-cat]")].find((e) => e.dataset.cat === c)?.querySelector('[data-l="catdel"]')?.click(); }, "Renamed" + tag); await sleep(500);
  await tap('.lp-catedit .lp-ask [data-l="askyes"]'); await sleep(1200);
  check("inline Delete removes the category", !(await chips()).includes("Renamed" + tag) && !(await stored()).categories.includes("Renamed" + tag), (await chips()).join(","));
  await tap('.lp-catedit [data-l="catmanage"]');

  // ---- 4. detail: add the LoRA to a category (chip + typed) while its lazy details are still loading ----
  await tap(".lp-card .lp-name", "pixel_art");
  check("detail sheet opens", (await p.$(".lp-detail")) !== null);
  const before = (await dcats()) || [];
  const pick = await p.$$eval('.lp-detail [data-l="cpick"]:not(.sugg)', (els) => els.map((e) => e.dataset.c));
  check("detail offers the user's categories as ＋ chips", pick.length > 0, pick.join(","));
  await tap('.lp-detail [data-l="cpick"]:not(.sugg)');
  await sleep(6500); // lazy /item/<id> answer lands and repaints the detail
  const after = (await dcats()) || [];
  check("＋ category chip adds the LoRA to that category", pick.length > 0 && after.includes(pick[0]) && after.length === before.length + 1, JSON.stringify({ pick: pick[0], before, after }));
  await type('.lp-detail [data-lk="newc"]', "Typed" + tag);
  await sleep(1000);
  check("typed category in the detail survives", (await val('.lp-detail [data-lk="newc"]')) === "Typed" + tag, await val('.lp-detail [data-lk="newc"]'));
  await tap('.lp-detail [data-l="cadd"]'); await sleep(1200);
  const d1 = (await dcats()) || [];
  check("Add in the detail puts the LoRA in the typed category", d1.includes("Typed" + tag) && d1.includes("Pokemon_anthro"), JSON.stringify(d1));
  let st = await stored();
  let px = st.items.find((x) => x.name === "pixel_art");
  check("LoRA categories saved on the rig", px.categories.includes("Pokemon_anthro") && px.categories.includes("Typed" + tag) && st.categories.includes("Typed" + tag), JSON.stringify(px.categories));
  check("category chip count updates", await p.evaluate((c) => [...document.querySelectorAll(".lp-cats .lp-cat[data-c]")].some((b) => b.dataset.c === c && b.querySelector("span")?.textContent.trim() === "1"), "Typed" + tag));
  // remove one
  await p.evaluate((c) => { [...document.querySelectorAll('.lp-detail [data-l="cdel"]')].find((b) => b.dataset.c === c)?.click(); }, pick[0]); await sleep(1200);
  check("✕ removes the LoRA from a category", pick.length > 0 && !((await dcats()) || []).includes(pick[0]), JSON.stringify(await dcats()));

  // ---- 5. other detail edits: favorite + default strength kept across repaint ----
  await p.evaluate(() => { const i = document.querySelector('.lp-detail [data-d="strength"]'); i.focus(); i.value = ""; });
  await p.keyboard.type("0.45");
  await p.evaluate(() => window.LMWLoras.load(true)); await sleep(1500);
  check("default strength being typed survives a repaint", (await val('.lp-detail [data-d="strength"]')) === "0.45", await val('.lp-detail [data-d="strength"]'));
  await p.evaluate(() => { const i = document.querySelector('.lp-detail [data-d="strength"]'); i.dispatchEvent(new Event("change", { bubbles: true })); }); await sleep(1000);
  await tap('.lp-detail [data-l="star"]'); await sleep(1000);
  st = await stored(); px = st.items.find((x) => x.name === "pixel_art");
  check("favorite + default strength saved", px.favorite === true && px.strength === 0.45, JSON.stringify({ fav: px.favorite, s: px.strength }));
  await p.evaluate(() => document.querySelector('.lp-detail [data-l="dclose"]')?.click()); await sleep(400);

  // ---- 6. filter by category ----
  await tap(".lp-cats .lp-cat[data-c]", "Typed" + tag);
  const shown = await p.$$eval(".lora-page .lp-card .lp-name", (els) => els.map((e) => e.textContent.trim()));
  check("category filter shows only the LoRAs in it", shown.length === 1 && shown[0] === "pixel_art", shown.join(","));
  await tap(".lp-cats .lp-cat[data-c]", "Typed" + tag);

  // ---- 7. stacks: save, rename, delete inline ----
  await tap('.lp-card [data-l="use"]', "");
  await tap('.lora-page [data-l="tab"]', "Stacks");
  await type('.lora-page [data-lk="stackname"]', "Stack" + tag);
  await tap('[data-l="stacksave"]'); await sleep(1200);
  check("stack saved", await p.evaluate((n) => [...document.querySelectorAll(".lp-stack[data-st]")].some((e) => e.textContent.includes(n)), "Stack" + tag));
  await p.evaluate((n) => { [...document.querySelectorAll(".lp-stack[data-st]")].find((e) => e.textContent.includes(n))?.querySelector('[data-l="stackren"]')?.click(); }, "Stack" + tag); await sleep(500);
  check("stack Rename is inline (no native prompt)", (await p.$('[data-lk="stackrename"]')) !== null && dialogs.length === 0);
  await p.evaluate((v) => { const i = document.querySelector('[data-lk="stackrename"]'); i.value = v; }, "StackR" + tag);
  await tap('.lp-ask [data-l="askyes"]'); await sleep(1200);
  st = await stored();
  check("stack renamed and saved", st.stacks.some((s) => s.name === "StackR" + tag), JSON.stringify(st.stacks.map((s) => s.name)));
  await p.evaluate((n) => { [...document.querySelectorAll(".lp-stack[data-st]")].find((e) => e.textContent.includes(n))?.querySelector('[data-l="stackdel"]')?.click(); }, "StackR" + tag); await sleep(500);
  await tap('.lp-ask [data-l="askyes"]'); await sleep(1200);
  st = await stored();
  check("stack deleted inline", !st.stacks.some((s) => s.name === "StackR" + tag), JSON.stringify(st.stacks.map((s) => s.name)));

  // ---- 8. survives a page reload ----
  await p.reload({ waitUntil: "networkidle0" }); await sleep(2500);
  if (NOSTORE) { await L.login(p, u); } // no-storage browser: the saved login is gone after a reload
  await L.pickMode(p, "comfy").catch(() => {}); await sleep(1000);
  await openLib();
  st = await stored(); px = st.items.find((x) => x.name === "pixel_art");
  check("after reload: new categories still there", (await chips()).includes("New" + tag) && (await chips()).includes("Typed" + tag) && (await chips()).includes("Race" + tag), (await chips()).join(","));
  check("after reload: LoRA still in its category, favorite kept", px.categories.includes("Typed" + tag) && px.favorite === true, JSON.stringify(px.categories));
  check("no native dialogs were used", dialogs.length === 0, dialogs.join(" | "));
  check("no page errors", errs.length === 0, errs.slice(0, 5).join(" | "));
  await br.close();
  console.log(L.fails ? `\n${L.fails} FAILED` : "\nALL PASS");
  process.exit(L.fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
