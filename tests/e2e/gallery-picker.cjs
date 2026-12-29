// v2.4.1 e2e: shared Gallery picker with 72 images.
// Usage: NODE_PATH=... SITE=http://127.0.0.1:8716/ HELPER=http://127.0.0.1:9016 node tests/e2e/gallery-picker.cjs desktop|mobile
// The helper should use mock ComfyUI with picker_1.png … picker_72.png in its output directory.
const L = require("./lib.cjs");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { check, sleep, admin } = L;
const MOBILE = process.argv[2] === "mobile";
const TAG = MOBILE ? "mobile" : "desktop";
const SHOT_DIR = process.env.SHOT_DIR || os.tmpdir();
const PW = "picker-vault-pass";
const hapi = (p, body) => fetch(L.HELPER + p, { method: body ? "POST" : "GET", headers: { Authorization: "Bearer modes-token", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());

(async () => {
  const br = await L.launch();
  const errs = [], dialogs = [], reqs = [], queries = [];
  let vaultOn = false, u = null, tracking = false, active = 0, maxActive = 0, hold = false;
  const pending = new Set();
  try {
    const priorVault = await hapi("/api/comfyui/vault/");
    if (priorVault.needsSession) {
      const restored = await hapi("/api/comfyui/vault/config", { mode: "encrypted", password: PW, acknowledge: true }).then(async (r) => {
        if (r.mode === "password") return hapi("/api/comfyui/vault/config", { mode: "off" });
        return r;
      });
      if (restored.needsSession) throw new Error("Test helper still requires a vault password");
      await hapi("/api/comfyui/vault/config", { mode: "off" });
    }

    u = await L.newUser("galpick-" + TAG);
    const uid = u.user.id;
    await admin("POST", "/rest/v1/conversations", { user_id: uid, title: "Picker Chat", model: "openai/gpt-oss-20b", mode: "chat" });
    const [, [imgConv]] = await admin("POST", "/rest/v1/conversations", { user_id: uid, title: "Picker Gallery", model: "comfy:image", mode: "comfy" }, { Prefer: "return=representation" });
    const gens = [];
    for (let i = 1; i <= 72; i++) gens.push({
      conversation_id: imgConv.id, user_id: uid, status: "done",
      params: { mode: "simple", media: "image", positive: "Landscape study " + i, width: i % 3 === 0 ? 240 : 360, height: i % 3 === 0 ? 360 : 240 },
      images: [{ filename: "picker_" + i + ".png", subfolder: "", type: "output", width: i % 3 === 0 ? 240 : 360, height: i % 3 === 0 ? 360 : 240 }],
      created_at: new Date(Date.now() - (73 - i) * 1000).toISOString(),
    });
    const [seedStatus, seedBody] = await admin("POST", "/rest/v1/comfy_generations", gens);
    if (seedStatus >= 300) throw new Error("seed failed " + seedStatus + JSON.stringify(seedBody));

    const p = await L.open(br, { width: MOBILE ? 390 : 1366, height: MOBILE ? 844 : 860, mobile: MOBILE, nullLS: true, errs });
    p.on("dialog", async (d) => { dialogs.push(d.type()); await d.dismiss(); });
    await L.login(p, u);
    await p.evaluate(() => document.querySelectorAll("#storage-notice button").forEach((b) => b.click()));
    if (MOBILE) { await p.click("#open-sidebar"); await sleep(300); }
    await p.evaluate(() => [...document.querySelectorAll(".conv")].find((x) => x.textContent.includes("Picker Chat"))?.click());
    await sleep(500);

    const isImage = (r) => r.method() !== "OPTIONS" && /\/api\/comfyui\/(preview|view|vault\/img)|[?&]type=output.*filename=/.test(r.url()) && !/\/vault\/img\/?(\?|$)/.test(r.url());
    await p.setRequestInterception(true);
    p.on("request", async (r) => {
      try {
        const url = decodeURIComponent(r.url());
        if (tracking && url.includes("/rest/v1/comfy_generations") && r.method() === "GET") queries.push(url);
        if (tracking && isImage(r)) {
          reqs.push(url); pending.add(r); active++; maxActive = Math.max(maxActive, active);
          while (hold) await sleep(50);
          await sleep(120);
        }
        await r.continue();
      } catch (e) { /* request may have been cancelled with the page */ }
    });
    const finish = (r) => { if (pending.delete(r)) active--; };
    p.on("requestfinished", finish);
    p.on("requestfailed", finish);

    const tap = async (sel) => {
      const el = await p.waitForSelector(sel, { visible: true, timeout: 10000 });
      if (MOBILE) await el.tap(); else await el.click();
    };
    const open = async () => {
      await tap("#attach-btn");
      await tap('#attach-menu [data-attach="gallery"]');
      await p.waitForSelector(".cf-galpick", { visible: true });
    };
    const settle = async () => {
      for (let n = 0; n < 100; n++) {
        await sleep(150);
        if (n > 3 && active === 0) {
          await sleep(250);
          if (active === 0) return;
        }
      }
      throw new Error("thumbnail requests did not settle");
    };
    const metrics = () => p.evaluate(() => {
      const card = document.querySelector(".cf-galpick-card"), g = document.querySelector(".cf-galpick-grid");
      const tiles = [...document.querySelectorAll(".cf-galpick-tile")];
      const rects = tiles.map((t) => { const r = t.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y + g.scrollTop), w: r.width, h: r.height }; });
      const c = card.getBoundingClientRect();
      return {
        n: tiles.length, rects,
        cols: rects.filter((r) => Math.abs(r.y - (rects[0]?.y || 0)) <= 1).length,
        card: { x: c.x, y: c.y, w: c.width, h: c.height, bottom: c.bottom },
        scrollHeight: g.scrollHeight, clientHeight: g.clientHeight, scrollTop: g.scrollTop,
        overflowX: g.scrollWidth - g.clientWidth, overflowY: getComputedStyle(g).overflowY,
        imgs: [...g.querySelectorAll("img")].map((i) => ({ fit: getComputedStyle(i).objectFit, w: i.naturalWidth, h: i.naturalHeight })),
        docScroll: document.documentElement.scrollTop,
      };
    });
    const fixed = (m) => m.n > 0 && m.rects.every((r) => r.w >= 96 && r.w <= 120 && Math.abs(r.w - r.h) <= 1 && Math.abs(r.w - m.rects[0].w) <= 1);

    tracking = true; hold = true;
    await open();
    await p.waitForSelector(".cf-galpick-tile");
    await sleep(600);
    const before = await metrics();
    hold = false;
    await settle();
    const initial = await metrics();
    const firstReqs = reqs.slice();

    check("[" + TAG + "] Opens from the composer + menu with an incremental first page", initial.n > 0 && initial.n <= 36, "tiles=" + initial.n);
    check("[" + TAG + "] Tiles are fixed squares of 96–120 px", fixed(initial), JSON.stringify(initial.rects.slice(0, 3)));
    check("[" + TAG + "] Expected number of columns", MOBILE ? initial.cols === 3 : initial.cols >= 5, "cols=" + initial.cols);
    check("[" + TAG + "] Tile space is reserved before thumbnails load", JSON.stringify(before.rects.slice(0, 3)) === JSON.stringify(initial.rects.slice(0, 3)), JSON.stringify({ before: before.rects[0], after: initial.rects[0] }));
    check("[" + TAG + "] Only a handful of thumbnails load up front", firstReqs.length > 0 && firstReqs.length <= (MOBILE ? 21 : 30) && firstReqs.length <= initial.n, "requests=" + firstReqs.length);
    check("[" + TAG + "] Picker requests small thumbnails only", firstReqs.length > 0 && firstReqs.every((r) => r.includes("/preview?") && new URL(r).searchParams.get("w") === "240"), firstReqs.slice(0, 2).join(" | "));
    check("[" + TAG + "] Thumbnails load and use object-fit: cover", initial.imgs.length > 0 && initial.imgs.every((i) => i.fit === "cover" && i.w > 0 && Math.max(i.w, i.h) <= 240), "images=" + initial.imgs.length);
    check("[" + TAG + "] Gallery query leaves out saved thumbnail data", queries.length > 0 && queries.every((q) => !(new URL(q).searchParams.get("select") || "").split(",").includes("thumb")));
    check("[" + TAG + "] Picker fits the viewport and scrolls internally", initial.card.y >= 0 && initial.card.bottom <= (MOBILE ? 844 : 860) + 1 && initial.scrollHeight > initial.clientHeight && initial.overflowY === "auto" && initial.overflowX <= 1,
      JSON.stringify({ card: initial.card, scroll: initial.scrollHeight, client: initial.clientHeight }));
    const targets = await p.$$eval(".cf-galpick button, .cf-galpick input", (els) => els.filter((e) => e.getClientRects().length).map((e) => { const r = e.getBoundingClientRect(); return { name: e.getAttribute("aria-label") || e.textContent.trim(), w: r.width, h: r.height }; }));
    check("[" + TAG + "] Tap targets are at least 40 px", targets.every((t) => t.w >= 40 && t.h >= 40), JSON.stringify(targets.filter((t) => t.w < 40 || t.h < 40)));
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    await p.screenshot({ path: path.join(SHOT_DIR, "gallery-picker-" + TAG + ".png") });

    for (let n = 0; n < 12; n++) {
      const count = await p.$$eval(".cf-galpick-tile", (e) => e.length);
      if (count >= 72) break;
      await p.$eval(".cf-galpick-grid", (g) => { g.scrollTop = g.scrollHeight; g.dispatchEvent(new Event("scroll")); });
      await sleep(650);
    }
    await p.$eval(".cf-galpick-grid", (g) => { g.scrollTop = g.scrollHeight; });
    await settle();
    const all = await metrics();
    check("[" + TAG + "] Scrolling renders all 72 images without scrolling the page", all.n === 72 && all.scrollTop > 0 && all.docScroll === initial.docScroll, "tiles=" + all.n + " scrollTop=" + all.scrollTop);
    check("[" + TAG + "] Tiles keep their size after loading more", fixed(all) && Math.abs(all.rects[0].w - initial.rects[0].w) <= 1);
    check("[" + TAG + "] At most three thumbnail requests run at once", maxActive > 0 && maxActive <= 3, "max=" + maxActive);

    await tap('.cf-galpick-tile[data-idx="71"]');
    await sleep(300);
    const chip = await p.$eval("#chat-attach-bar .attach-chip", (e) => e.textContent).catch(() => "");
    check("[" + TAG + "] Picking an image attaches it and closes the picker", !(await p.$(".cf-galpick")) && chip.includes("Landscape study 1"), chip);
    if (await p.$("#chat-attach-bar .attach-chip-x")) await tap("#chat-attach-bar .attach-chip-x");

    await open(); await p.waitForSelector(".cf-galpick-tile");
    await p.$eval(".cf-galpick-q", (e) => e.blur());
    await p.keyboard.press("Escape"); await sleep(150);
    check("[" + TAG + "] Escape closes the picker", !(await p.$(".cf-galpick")));

    await open(); await p.waitForSelector(".cf-galpick-tile");
    if (MOBILE) await p.touchscreen.tap(5, 5); else await p.mouse.click(5, 5);
    await sleep(150);
    check("[" + TAG + "] Outside tap closes the picker", !(await p.$(".cf-galpick")));

    await open(); await p.waitForSelector(".cf-galpick-tile");
    await p.type(".cf-galpick-q", "Landscape study 12");
    await p.waitForFunction(() => document.querySelectorAll(".cf-galpick-tile").length === 1, { timeout: 10000 }).catch(() => {});
    const searched = await p.$$eval(".cf-galpick-tile", (e) => e.map((x) => x.title));
    check("[" + TAG + "] Search filters the gallery", searched.length === 1 && searched[0] === "Landscape study 12", JSON.stringify(searched));
    await tap('.cf-galpick [data-gp="close"]');

    for (const mode of ["comfy", "video"]) {
      await L.pickMode(p, mode);
      await sleep(400);
      await p.evaluate(() => document.querySelector('#comfy-strip [data-a="panel"]')?.click());
      await p.waitForSelector(".cf-panel", { visible: true });
      await sleep(300);
      const panelGallery = await p.evaluate(() => {
        const b = document.querySelector(".cf-panel .cf-gal-pick");
        if (b) { b.click(); return true; }
        return false;
      });
      if (panelGallery) {
        await p.waitForSelector(".cf-galpick-tile"); await sleep(200);
        const pm = await metrics();
        const onTop = await p.$eval(".cf-galpick-card", (e) => { const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + 20)); });
        await p.keyboard.press("Escape"); await sleep(150);
        check("[" + TAG + "] " + mode + " settings Gallery button opens the shared picker above settings", fixed(pm) && onTop && !(await p.$(".cf-galpick")) && !!(await p.$(".cf-panel")), JSON.stringify({ tiles: pm.n, onTop }));
      } else check("[" + TAG + "] " + mode + " settings Gallery button is available", false);
      await p.evaluate(() => document.querySelector(".cf-scrim")?.click());
      await sleep(150);
      await open(); await p.waitForSelector(".cf-galpick-tile");
      await p.waitForFunction(() => { const g = document.querySelector(".cf-galpick-grid"); return g && g.scrollHeight > g.clientHeight; }, { timeout: 10000 }).catch(() => {});
      await sleep(300);
      const m = await metrics();
      check("[" + TAG + "] " + mode + " + menu uses the fixed-size picker", fixed(m) && m.scrollHeight > m.clientHeight);
      if (mode === "video") {
        await tap('.cf-galpick-tile[data-idx="0"]'); await sleep(700);
        check("[" + TAG + "] Choosing a Video start image closes the picker", !(await p.$(".cf-galpick")));
      } else await tap('.cf-galpick [data-gp="close"]');
    }

    await L.pickMode(p, "chat"); await sleep(400);
    const setNet = async (v) => {
      await p.evaluate((v) => { const s = document.querySelector("#set-datasaver"); s.value = v; s.dispatchEvent(new Event("change", { bubbles: true })); }, v);
      await sleep(500);
    };
    await setNet("on");
    // Reload to clear in-memory previews, keeping the saved network preference.
    await p.reload({ waitUntil: "networkidle2" });
    if (await p.$("#auth-email:not(.hidden)") && await p.$eval("#auth-email", (e) => !!e.getClientRects().length).catch(() => false)) {
      await L.login(p, u);
    }
    await p.evaluate(() => document.querySelectorAll("#storage-notice button").forEach((b) => b.click()));
    await sleep(500);
    if (!(await p.evaluate(() => window.LMWNet?.slow?.()))) await setNet("on");
    reqs.length = 0;
    await open(); await p.waitForSelector(".cf-galpick-tile"); await sleep(800);
    const held = await p.$$eval(".cf-galpick-tile.ld-held", (e) => e.length);
    check("[" + TAG + "] Data saver holds previews until requested", held > 0 && reqs.length === 0, "held=" + held + " requests=" + reqs.length);
    const hm = await metrics();
    check("[" + TAG + "] Held previews reserve the same tile sizes", fixed(hm));
    const loadSize = await p.$eval(".cf-galpick-load", (e) => { const r = e.getBoundingClientRect(); return [r.width, r.height]; });
    await tap(".cf-galpick-cell:first-child .cf-galpick-load");
    await settle();
    const loadedOne = await p.$$eval(".cf-galpick-tile img", (e) => e.length);
    check("[" + TAG + "] Load requests only the chosen preview", loadedOne === 1 && reqs.length === 1 && loadSize[0] >= 40 && loadSize[1] >= 40, JSON.stringify({ loadedOne, requests: reqs.length, loadSize }));
    reqs.length = 0;
    await tap('.cf-galpick [data-gp="loadall"]');
    await settle();
    const allHeld = await p.$$eval(".cf-galpick-tile.ld-held", (e) => e.length);
    check("[" + TAG + "] Load all keeps loading limited to nearby tiles", allHeld === 0 && reqs.length > 0 && reqs.length < 36, "requests=" + reqs.length);

    // Privacy Lock: enable password protection on the isolated test helper.
    const det = await hapi("/api/comfyui/vault/detect", {});
    const en = await hapi("/api/comfyui/vault/config", { mode: "password", password: PW, acknowledge: true, idleMinutes: 15, outputDir: det.outputDir, tempDir: det.tempDir, inputDir: det.inputDir });
    vaultOn = en.mode === "password";
    check("[" + TAG + "] Test vault enabled", vaultOn, en.error || "");
    await p.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await p.waitForFunction(() => !!document.querySelector('.cf-galpick [data-gp="unlock"]'), { timeout: 10000 }).catch(() => {});
    const locked = await p.evaluate(() => ({
      tiles: document.querySelectorAll(".cf-galpick-tile").length,
      imgs: document.querySelectorAll(".cf-galpick img").length,
      unlock: !!document.querySelector('.cf-galpick [data-gp="unlock"]'),
    }));
    check("[" + TAG + "] Privacy Lock clears the open picker", locked.unlock && locked.tiles === 0 && locked.imgs === 0, JSON.stringify(locked));
    reqs.length = 0;
    await tap('.cf-galpick [data-gp="unlock"]');
    await p.waitForSelector(".vu-pw");
    await p.keyboard.press("Escape"); await sleep(150);
    check("[" + TAG + "] Cancelling unlock leaves the gallery locked", !!(await p.$('.cf-galpick [data-gp="unlock"]')) && reqs.length === 0);
    await tap('.cf-galpick [data-gp="unlock"]');
    await p.waitForSelector(".vu-pw");
    await p.type(".vu-pw", PW);
    await tap('.cf-modal-ov button[type="submit"]');
    await p.waitForSelector(".cf-galpick-tile", { timeout: 10000 });
    check("[" + TAG + "] Unlocking restores the picker", (await p.$$(".cf-galpick-tile")).length > 0);
    await tap('.cf-galpick [data-gp="close"]');
    await setNet("off");

    check("[" + TAG + "] No native dialogs", dialogs.length === 0, dialogs.join(","));
    check("[" + TAG + "] No page or console errors", errs.length === 0, errs.join(" | "));
  } catch (e) {
    console.error("E2E ERR:", e);
    if (errs.length) console.error("PAGE ERRS:", errs);
    check("[" + TAG + "] Completed without exceptions", false);
  } finally {
    hold = false;
    if (vaultOn) {
      await hapi("/api/comfyui/vault/config", { mode: "encrypted", password: PW, acknowledge: true }).catch(() => {});
      await hapi("/api/comfyui/vault/config", { mode: "off", password: PW }).catch(() => {});
    }
    if (u) await admin("DELETE", "/auth/v1/admin/users/" + u.user.id).catch(() => {});
    await br.close();
  }
  console.log("[" + TAG + "] done. failures=" + L.fails);
  process.exit(L.fails ? 1 : 0);
})();