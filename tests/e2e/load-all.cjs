// v2.3.1 e2e: "Load all" in Low data / 600 kbps unlocks every held preview, including ones scrolled far off screen.
// node tests/e2e/load-all.cjs desktop|mobile [baseline]   (baseline = run against the unfixed build to show the bug)
// Servers: site :24196, helper :24191 (token modes-token), mock Civitai/HF :24190, mock ModelScope :24195, mock ComfyUI :24189.
const L = require("./lib.cjs");
const { check, sleep, admin } = L;
const MOBILE = process.argv[2] === "mobile";
const TAG = (MOBILE ? "mobile" : "desktop") + (process.argv[3] ? "-" + process.argv[3] : "");
const SHOT = (n) => "/workspace/lmweb-loadall-notes/" + TAG + "-" + n + ".png";
const H = process.env.HELPER || "http://localhost:24191";

(async () => {
  const br = await L.launch(); const errs = []; const dialogs = [];
  const u = await L.newUser("loadall-" + TAG);
  await admin("PATCH", "/rest/v1/user_settings?user_id=eq." + u.user.id, { agent_prefs: { dataSaver: "ultra" } });
  const p = await L.open(br, { width: MOBILE ? 390 : 1280, height: MOBILE ? 844 : 800, mobile: MOBILE, errs });
  p.on("dialog", async (d) => { dialogs.push(d.type()); await d.dismiss(); });
  const overflow = () => p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  const openSide = async (sel) => {
    if (MOBILE) { await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); }); await sleep(300); }
    await p.evaluate((s) => document.querySelector(s)?.click(), sel);
  };
  const lpState = (listSel) => p.evaluate((listSel) => {
    const body = document.querySelector(".lora-page .lp-body");
    const list = listSel ? document.querySelector(listSel) : body;
    const br = body.getBoundingClientRect();
    const phs = [...list.querySelectorAll(".ld-ph")];
    const off = phs.filter((x) => { const r = x.getBoundingClientRect(); return r.bottom < br.top - 200 || r.top > br.bottom + 200; }).length;
    const thumbs = [...list.querySelectorAll(".lp-thumb")];
    return { held: phs.length, offscreenHeld: off, thumbs: thumbs.length, imgs: thumbs.filter((t) => { const i = t.querySelector("img"); return i && i.getAttribute("src") && !i.hidden; }).length,
      bar: document.querySelector(".lora-page .lp-ldbar [data-l='ldall']")?.textContent || "" };
  }, listSel);
  try {
    await p.goto(process.env.SITE || "http://localhost:24196/", { waitUntil: "networkidle2" });
    await p.type("#auth-email", u.email); await p.type("#auth-password", u.pw); await p.click("#auth-submit");
    await p.waitForSelector("#app-view:not(.hidden)"); await sleep(1500);
    check("600 kbps mode is on", (await p.evaluate(() => window.LMWNet?.mode?.())) === "ultra");
    await L.pickMode(p, "comfy"); await sleep(1500);

    // A vault left in password mode by an earlier run starts locked: unlock it first (the locked state is checked at the end).
    await openSide("#side-tab-gallery"); await sleep(2500);
    if (await p.$('#gallery-list [data-gl="unlock"]')) {
      await p.evaluate(() => document.querySelector('#gallery-list [data-gl="unlock"]').click());
      await p.waitForSelector(".cf-modal-ov .vu-pw", { visible: true, timeout: 15000 });
      await p.type(".cf-modal-ov .vu-pw", "low-data-pass-123"); await p.keyboard.press("Enter");
      await p.waitForFunction(() => !document.querySelector(".cf-modal-ov .vu-pw"), { timeout: 15000 }).catch(() => {});
      await sleep(2500);
    }
    // ---- LoRAs: Library ----
    await openSide("#side-tab-loras");
    await p.waitForSelector(".lora-page", { timeout: 15000 }); await sleep(3500);
    let s = await lpState();
    check("Library: tall list with held previews off screen", s.held >= 20 && s.offscreenHeld >= 5, JSON.stringify(s));
    await p.screenshot({ path: SHOT("lib-before") });
    await p.evaluate(() => document.querySelector('.lora-page [data-l="ldall"]')?.click()); await sleep(6000);
    s = await lpState();
    check("Library: Load all unlocks every held preview (none left on Load)", s.held === 0, JSON.stringify(s));
    check("Library: Load all bar is gone", !s.bar, JSON.stringify(s));
    await p.evaluate(() => { document.querySelector(".lora-page .lp-body").scrollTop = 99999; }); await sleep(5000);
    s = await lpState();
    check("Library: after scrolling down, the previously off-screen previews show images", s.imgs >= s.thumbs - 0 && s.imgs > 0, JSON.stringify(s));
    await p.screenshot({ path: SHOT("lib-after") });
    check("Library: no horizontal overflow", (await overflow()) <= 0, String(await overflow()));

    // ---- Checkpoints: Library ----
    await p.evaluate(() => { document.querySelector(".lora-page .lp-body").scrollTop = 0; });
    await p.evaluate(() => document.querySelector('.lora-page [data-l="mode"][data-m="checkpoint"]')?.click()); await sleep(3500);
    s = await lpState();
    check("Checkpoints library: tall list with held previews off screen", s.held >= 16 && s.offscreenHeld >= 3, JSON.stringify(s));
    await p.evaluate(() => document.querySelector('.lora-page [data-l="ldall"]')?.click()); await sleep(6000);
    let a = await lpState();
    check("Checkpoints library: Load all unlocks every held preview and removes the bar", a.held === 0 && !a.bar, JSON.stringify({ before: s, after: a }));
    await p.evaluate(() => { document.querySelector(".lora-page .lp-body").scrollTop = 99999; }); await sleep(5000);
    a = await lpState();
    check("Checkpoints library: previously off-screen previews show images after scrolling", a.imgs === a.thumbs && a.imgs > 0, JSON.stringify(a));
    await p.evaluate(() => document.querySelector('.lora-page [data-l="mode"][data-m="lora"]')?.click()); await sleep(1500);

    // ---- Browse: Civitai (query loadmore, Load more until 40 cards) ----
    const browse = async (src, q) => {
      await p.evaluate(() => document.querySelector('.lora-page [data-l="tab"][data-t="browse"]')?.click()); await sleep(1500);
      await p.evaluate((src) => document.querySelector('.lora-page [data-l="src"][data-s="' + src + '"]')?.click(), src); await sleep(1500);
      if (q != null) await p.evaluate((q) => { const i = document.querySelector('.lora-page [data-lk="bq"]'); i.value = q; i.dispatchEvent(new Event("input", { bubbles: true })); i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); }, q);
      await sleep(3500);
    };
    await browse("civitai", "loadmore");
    for (let k = 0; k < 6; k++) { const more = await p.evaluate(() => { const b = document.querySelector('.lora-page [data-l="more"]'); if (b && !b.disabled) { b.click(); return true; } return false; }); if (!more) break; await sleep(2000); }
    await p.evaluate(() => { document.querySelector(".lora-page .lp-body").scrollTop = 0; }); await sleep(500);
    s = await lpState(".lora-page .lp-grid.browse");
    check("Browse Civitai: tall list with held previews off screen", s.held >= 16 && s.offscreenHeld >= 5, JSON.stringify(s));
    await p.evaluate(() => document.querySelector('.lora-page [data-l="ldall"]')?.click()); await sleep(6000);
    s = await lpState(".lora-page .lp-grid.browse");
    check("Browse Civitai: Load all unlocks every held preview (none left on Load)", s.held === 0, JSON.stringify(s));
    check("Browse Civitai: Load all bar is gone", !s.bar, JSON.stringify(s));
    await p.evaluate(() => { document.querySelector(".lora-page .lp-body").scrollTop = 99999; }); await sleep(5000);
    s = await lpState(".lora-page .lp-grid.browse");
    check("Browse Civitai: previously off-screen cards show images after scrolling", s.imgs >= Math.min(s.thumbs, 16), JSON.stringify(s));
    await p.screenshot({ path: SHOT("browse-civ-after") });

    // ---- Browse: Hugging Face ----
    await browse("hf", "hfprev");
    await p.evaluate(() => { document.querySelector(".lora-page .lp-body").scrollTop = 0; });
    s = await lpState(".lora-page .lp-grid.browse");
    console.log("  HF before", JSON.stringify(s));
    check("Browse Hugging Face: held previews shown", s.held >= 3, JSON.stringify(s));
    {
      await p.evaluate(() => document.querySelector('.lora-page [data-l="ldall"]')?.click()); await sleep(6000);
      await p.evaluate(() => { document.querySelector(".lora-page .lp-body").scrollTop = 99999; }); await sleep(4000);
      const a = await lpState(".lora-page .lp-grid.browse");
      check("Browse Hugging Face: Load all unlocks every held preview and removes the bar", a.held === 0 && !a.bar, JSON.stringify({ before: s, after: a }));
      console.log("  HF thumbs", await p.$$eval(".lora-page .lp-bcard .lp-thumb", (e) => e.map((t) => t.innerHTML.slice(0, 90))));
    }

    // ---- Browse: ModelScope ----
    await browse("modelscope", "");
    await p.evaluate(() => { document.querySelector(".lora-page .lp-body").scrollTop = 0; });
    s = await lpState(".lora-page .lp-grid.browse");
    console.log("  MS before", JSON.stringify(s), await p.$$eval(".lora-page .lp-bcard .lp-thumb", (e) => e.map((t) => t.innerHTML.slice(0, 90))));
    check("Browse ModelScope: held previews shown", s.held >= 1, JSON.stringify(s));
    {
      await p.evaluate(() => document.querySelector('.lora-page [data-l="ldall"]')?.click()); await sleep(6000);
      const a = await lpState(".lora-page .lp-grid.browse");
      check("Browse ModelScope: Load all unlocks every held preview and removes the bar", a.held === 0 && !a.bar, JSON.stringify({ before: s, after: a }));
    }
    await p.evaluate(() => document.querySelector('.lora-page [data-l="close"]')?.click()); await sleep(800);

    // ---- Gallery ----
    for (let k = 0; k < 22; k++) {
      await p.evaluate((k) => { const i = document.querySelector("#input"); i.value = "fox number " + k; i.dispatchEvent(new Event("input", { bubbles: true })); }, k);
      await p.evaluate(() => document.querySelector("#send")?.click()); // mobile Enter inserts a newline instead of sending
      await p.waitForFunction((k) => document.querySelectorAll('.cf-card[data-status="done"]').length >= k + 1, { timeout: 40000 }, k).catch(() => {});
      await sleep(800);
    }
    await sleep(1500);
    await openSide("#side-tab-gallery"); await sleep(3000);
    const gState = () => p.evaluate(() => {
      const list = document.querySelector("#gallery-list"); const lr = list.getBoundingClientRect();
      const tiles = [...list.querySelectorAll(".gal-tile")];
      const held = tiles.filter((t) => t.classList.contains("ld-held"));
      const off = held.filter((x) => { const r = x.getBoundingClientRect(); return r.bottom < lr.top - 200 || r.top > lr.bottom + 200; }).length;
      return { tiles: tiles.length, held: held.length, offscreenHeld: off, withImg: tiles.filter((t) => t.querySelector("img")).length, loaded: tiles.filter((t) => t.querySelector("img[src]")).length,
        bar: list.querySelector('.gal-ldbar [data-gl="ldall"]')?.textContent || "" };
    });
    if (await p.$('#gallery-list [data-gl="unlock"]')) {
      await p.evaluate(() => document.querySelector('#gallery-list [data-gl="unlock"]').click());
      await p.waitForSelector(".cf-modal-ov .vu-pw", { visible: true, timeout: 15000 });
      await p.type(".cf-modal-ov .vu-pw", "low-data-pass-123"); await p.keyboard.press("Enter");
      await p.waitForFunction(() => !document.querySelector(".cf-modal-ov .vu-pw"), { timeout: 15000 }).catch(() => {});
      await sleep(3000);
    }
    let g = await gState();
    check("Gallery: tall list with held tiles off screen", g.held >= 8 && g.offscreenHeld >= 2, JSON.stringify(g));
    await p.screenshot({ path: SHOT("gal-before") });
    await p.evaluate(() => document.querySelector('#gallery-list [data-gl="ldall"]')?.click()); await sleep(4000);
    g = await gState();
    check("Gallery: Load all unlocks every held tile (none left held)", g.held === 0, JSON.stringify(g));
    check("Gallery: Load all bar is gone", !g.bar, JSON.stringify(g));
    await sleep(2000);
    g = await gState();
    check("Gallery: visible tiles got their image", g.loaded >= 1, JSON.stringify(g));
    await p.evaluate(async () => { const l = document.querySelector("#gallery-list"); for (let y = 0; y <= l.scrollHeight; y += 300) { l.scrollTop = y; await new Promise((r) => setTimeout(r, 700)); } l.scrollTop = l.scrollHeight; }); await sleep(6000);
    g = await gState();
    check("Gallery: previously off-screen tiles load their image after scrolling", g.loaded === g.tiles, JSON.stringify(g));
    await p.screenshot({ path: SHOT("gal-after") });
    check("Gallery: no horizontal overflow", (await overflow()) <= 0, String(await overflow()));


    // ---- Privacy Lock: locked previews stay hidden and there is no Load all ----
    const hapi = (path, body) => fetch(H + path, { method: body ? "POST" : "GET", headers: { Authorization: "Bearer modes-token", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
    const PW = "low-data-pass-123";
    const det = await hapi("/api/comfyui/vault/detect", {});
    const en = await hapi("/api/comfyui/vault/config", { mode: "password", password: PW, acknowledge: true, idleMinutes: 15, outputDir: det.outputDir, tempDir: det.tempDir, inputDir: det.inputDir });
    check("vault in password mode", en.mode === "password", JSON.stringify({ mode: en.mode, err: en.error }));
    await p.reload({ waitUntil: "networkidle2" }); await sleep(2500);
    await L.pickMode(p, "comfy").catch(() => {});
    await openSide("#side-tab-gallery"); await sleep(3000);
    if (!(await p.$('#gallery-list [data-gl="unlock"]'))) { await p.evaluate(() => document.querySelector('#gallery-list [data-gl="lock"]')?.click()); await sleep(3000); }
    const lt = await p.$$eval("#gallery-list .gal-tile", (els) => els.map((t) => ({ locked: t.classList.contains("locked"), load: !!t.querySelector('[data-ld="load"]'), img: !!t.querySelector("img[src]") })));
    const lbar = await p.$('#gallery-list [data-gl="ldall"]');
    check("Privacy Lock locked: gallery tiles show the lock, no Load, no images", lt.length >= 3 && lt.every((x) => x.locked && !x.load && !x.img), JSON.stringify(lt.slice(0, 4)));
    check("Privacy Lock locked: no gallery Load all button", !lbar);
    await openSide("#side-tab-loras"); await sleep(3500);
    console.log("  lora page when locked:", await p.evaluate(() => document.querySelector(".lora-page .lp-body")?.innerText.slice(0, 300)));
    const ll = await p.evaluate(() => ({ lock: [...document.querySelectorAll(".lora-page [data-pv]")].filter((t) => t.textContent.includes("\uD83D\uDD12")).length, load: document.querySelectorAll('.lora-page [data-ld="load"]').length, imgs: document.querySelectorAll(".lora-page [data-pv] img").length, bar: !!document.querySelector('.lora-page [data-l="ldall"]') }));
    check("Privacy Lock locked: LoRA library previews stay hidden (lock icon), no Load", ll.lock >= 1 && ll.load === 0 && ll.imgs === 0, JSON.stringify(ll));
    check("Privacy Lock locked: no LoRA Load all button", !ll.bar, JSON.stringify(ll));
    await p.screenshot({ path: SHOT("locked") });
    await hapi("/api/comfyui/vault/config", { mode: "off", password: PW }).catch(() => {});

    check("no page errors", errs.length === 0, errs.join(" | "));
    check("no native dialogs", dialogs.length === 0, dialogs.join(","));
  } catch (e) { check("script error", false, e.stack); }
  console.log(L.fails ? L.fails + " FAILED" : "ALL PASSED");
  await br.close(); process.exit(L.fails ? 1 : 0);
})();
