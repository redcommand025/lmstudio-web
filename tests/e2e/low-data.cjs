// e2e: Low data (Settings → Slow connection → Data saver). Usage: node tests/e2e/low-data.cjs mobile|desktop|nostorage
// Servers: site SITE, mock ComfyUI COMFY, helper HELPER (token modes-token). Counts every image request the page makes
// (ComfyUI /view, vault /img, the AI-image previews) and every Supabase query that asks for the saved thumbnail column.
// Checks: zero image requests before a tap; exactly one after tapping Load on one gallery tile; the viewer shows Load on an
// unloaded image and loads it on tap; chat cards (ComfyUI) wait for Load; "Load all" loads the visible tiles; a locked vault
// image shows the lock (no Load) and Load never bypasses it; turning Data saver off loads images as before.
process.env.SITE = process.env.SITE || "http://localhost:9396/";
process.env.HELPER = process.env.HELPER || "http://localhost:9390";
const L = require("./lib.cjs");
const fs = require("fs");
const COMFY = process.env.COMFY || "http://127.0.0.1:9389";
const ARG = process.argv[2] || "mobile", MOBILE = ARG !== "desktop", NOSTORE = ARG === "nostorage";
const { check, sleep, admin } = L;
const H = process.env.HELPER, PW = "low-data-pass-123";
const SHOT = (n) => `/workspace/screens-lmweb/low-data-${n}${NOSTORE ? "-nostorage" : ""}.png`;
const hapi = (path, body) => fetch(H + path, { method: body ? "POST" : "GET", headers: { Authorization: "Bearer modes-token", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
const IMG = fs.readFileSync(__dirname + "/zoom-grid.png");
const isImg = (u) => /\/comfyui\/view\?|\/api\/comfyui\/vault\/img\/|\/api\/comfyui\/preview\?/.test(u);
const isPreview = (u) => /\/api\/comfyui\/preview\?|[?&]w=\d+/.test(u) && !/download=/.test(u);
const tiles = (p) => p.$$eval("#gallery-list .gal-tile", (els) => els.map((t) => ({ held: t.classList.contains("ld-held"), locked: t.classList.contains("locked"), load: !!t.querySelector('[data-ld="load"]'), img: !!t.querySelector("img[src]") })));
const openGallery = async (p) => {
  if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); });
  await p.evaluate(() => document.querySelector("#side-tab-gallery")?.click());
  await p.waitForFunction(() => document.querySelectorAll("#gallery-list .gal-tile").length >= 3, { timeout: 20000 });
  await sleep(1500);
};
const closeSidebar = async (p) => { if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.remove("open"); document.querySelector("#scrim")?.classList.remove("open"); }); await sleep(300); };

(async () => {
  await fetch(COMFY + "/__reset").catch(() => {});
  { const v = await hapi("/api/comfyui/vault/"); if (v.needsSession) throw new Error("the helper's vault needs a password from an earlier run; reset the helper home first"); }
  const br = await L.launch(); const errs = [];
  const u = await L.newUser("lowdata-" + ARG);
  await admin("PATCH", `/rest/v1/user_settings?user_id=eq.${u.user.id}`, { agent_prefs: { dataSaver: "on" }, comfy_prefs: { params: { ckpt: "dreamshaper_8.safetensors", sampler: "euler", scheduler: "normal", steps: 4, cfg: 6, negative: "blurry", width: 768, height: 512, loras: [], batch: 3, seedMode: "random" } } });
  const p = await L.open(br, { width: MOBILE ? 390 : 1280, height: MOBILE ? 844 : 800, mobile: MOBILE, nullLS: NOSTORE, errs });
  const reqs = [];   // image requests
  const thumbQ = []; // supabase queries selecting thumb
  await p.setRequestInterception(true);
  p.on("request", (r) => {
    const url = r.url();
    // Preview requests go to the real (mock) helper so the downscaling is tested; originals from /view get the 1536×1024 grid.
    if (isImg(url) && r.method() === "GET") { reqs.push(url.replace(/^https?:\/\/[^/]+/, "")); if (isPreview(url)) return r.continue(); return r.respond({ status: 200, contentType: "image/png", headers: { "Access-Control-Allow-Origin": "*" }, body: IMG }); }
    if (/comfy_generations\?/.test(url) && /select=[^&]*thumb/.test(decodeURIComponent(url))) thumbQ.push(url);
    r.continue();
  });
  const mark = () => ({ n: reqs.length, t: thumbQ.length });
  const since = (m) => ({ imgs: reqs.length - m.n, thumbs: thumbQ.length - m.t });
  try {
    // The mock ComfyUI writes 64×64 files; put the 1536×1024 grid there so the preview downscale is visible.
    const bigFiles = () => { if (!process.env.COMFY_DIR) return; const d = process.env.COMFY_DIR + "/output"; for (const f of fs.readdirSync(d)) if (/\.png$/.test(f)) fs.writeFileSync(d + "/" + f, IMG); };
    bigFiles();
    await L.login(p, u);
    await L.pickMode(p, "comfy"); await sleep(1500);
    let m = mark();
    await p.click("#input"); await p.type("#input", "three foxes"); await p.keyboard.press("Enter");
    await p.waitForSelector('.cf-card[data-status="done"]', { timeout: 30000 }); await sleep(1500); bigFiles(); await sleep(1000);
    const chat = await p.$$eval(".cf-card .cf-fig", (els) => els.map((f) => ({ held: f.classList.contains("ld-held"), load: !!f.querySelector('[data-ld="load"]'), src: f.querySelector("img")?.getAttribute("src") || "" })));
    let s = since(m);
    check("ComfyUI chat: finished images show a Load placeholder", chat.length >= 3 && chat.every((f) => f.held && f.load && !f.src), JSON.stringify(chat));
    check("ComfyUI chat: no image requests while waiting", s.imgs === 0, JSON.stringify(s) + " " + reqs.join(" "));

    m = mark();
    await openGallery(p);
    let t = await tiles(p);
    s = since(m);
    check("gallery: tiles are Load placeholders (no <img src>)", t.length >= 3 && t.every((x) => x.held && x.load && !x.img), JSON.stringify(t));
    check("gallery: zero image requests before a tap", s.imgs === 0, JSON.stringify(s));
    check("gallery: the saved thumbnail column isn't requested", s.thumbs === 0, JSON.stringify(thumbQ.slice(m.t)));
    check("gallery: 'Load all' bar shown", await p.$eval("#gallery-list", (e) => !!e.querySelector('.gal-ldbar [data-gl="ldall"]')).catch(() => false));
    await p.screenshot({ path: SHOT("gallery") });

    // Tap Load on one tile.
    m = mark();
    await p.evaluate(() => document.querySelector('#gallery-list .gal-tile.ld-held [data-ld="load"]')?.click());
    await p.waitForFunction(() => [...document.querySelectorAll("#gallery-list .gal-tile img")].some((i) => i.complete && i.naturalWidth > 0), { timeout: 10000 }).catch(() => {});
    await sleep(1500);
    t = await tiles(p); s = since(m);
    check("tap Load on one tile → exactly one image request", s.imgs === 1, JSON.stringify(s) + " " + reqs.slice(m.n).join(" "));
    check("tap Load on one tile → only that tile is loaded", t.filter((x) => x.img).length === 1 && t.filter((x) => x.held).length === t.length - 1, JSON.stringify(t));
    await p.screenshot({ path: SHOT("gallery-one-loaded") });

    // Open the viewer on a still-held tile (tap the tile, not Load).
    m = mark();
    await p.evaluate(() => document.querySelector("#gallery-list .gal-tile.ld-held")?.click());
    await p.waitForSelector(".cf-lightbox.gal-lb", { timeout: 8000 }); await sleep(1500);
    const lb = await p.$eval(".gal-lb-stage", (e) => ({ load: !!e.querySelector('[data-lb="ldload"]'), src: e.querySelector("img")?.getAttribute("src") || "" }));
    s = since(m);
    check("viewer: an unloaded image shows Load, no fetch", lb.load && !lb.src && s.imgs === 0, JSON.stringify({ lb, s }));
    await p.screenshot({ path: SHOT("viewer-load") });
    m = mark();
    await p.evaluate(() => document.querySelector('.gal-lb-stage [data-lb="ldload"]')?.click());
    await p.waitForFunction(() => { const i = document.querySelector(".gal-lb-stage img"); return i && i.complete && i.naturalWidth > 0 && !i.classList.contains("hidden"); }, { timeout: 10000 }).catch(() => {});
    await sleep(1000);
    s = since(m);
    check("viewer: tapping Load loads that image (one request)", s.imgs === 1, JSON.stringify(s) + " " + reqs.slice(m.n).join(" "));
    await p.keyboard.press("Escape"); await sleep(600);
    t = await tiles(p);
    check("viewer: the loaded image now shows in its gallery tile too", t.filter((x) => x.img).length === 2, JSON.stringify(t));

    // Load all (visible tiles).
    m = mark();
    const before = (await tiles(p)).filter((x) => x.held).length;
    await p.evaluate(() => document.querySelector('#gallery-list [data-gl="ldall"]')?.click());
    await sleep(2500);
    t = await tiles(p); s = since(m);
    check("Load all: the remaining visible tiles load", before > 0 && t.every((x) => !x.held), JSON.stringify({ before, t }));
    check("Load all: one request per newly loaded image", s.imgs <= before && s.imgs >= 1, JSON.stringify({ before, s }));
    await closeSidebar(p);

    // Chat card: tap Load on one image in the ComfyUI chat.
    m = mark();
    const chatHeld = await p.$$eval(".cf-card .cf-fig.ld-held", (e) => e.length);
    await p.evaluate(() => document.querySelector('.cf-card .cf-fig.ld-held [data-ld="load"]')?.click());
    await sleep(2000);
    const chat2 = await p.$$eval(".cf-card .cf-fig", (els) => els.map((f) => ({ held: f.classList.contains("ld-held"), src: (f.querySelector("img")?.getAttribute("src") || "").slice(0, 12) })));
    s = since(m);
    const loadedBefore = 3 - chatHeld;
    check("chat card: Load loads the tapped image; images loaded earlier in the viewer show from memory", chat2.filter((f) => f.src).length === loadedBefore + 1 && chat2.filter((f) => f.held).length === chatHeld - 1 && s.imgs <= 1, JSON.stringify({ chatHeld, chat2, s }));
    await p.screenshot({ path: SHOT("chat") });

    // Reload: loaded state is per session, so everything waits again.
    m = mark();
    await p.reload({ waitUntil: "networkidle0" }); await sleep(2500);
    if (NOSTORE) { await p.waitForSelector("#auth-email", { visible: true, timeout: 20000 }); await L.login(p, u); }   // no storage: sign in again
    await L.pickMode(p, "comfy").catch(() => {});
    await openGallery(p);
    t = await tiles(p); s = since(m);
    check("after reload, images wait for Load again and nothing was fetched", t.length >= 3 && t.every((x) => x.held && !x.img) && s.imgs === 0, JSON.stringify({ t, s }));

    // Vault with a password: locked images show the lock, never a Load button.
    const det = await hapi("/api/comfyui/vault/detect", {});
    const en = await hapi("/api/comfyui/vault/config", { mode: "password", password: PW, acknowledge: true, idleMinutes: 15, outputDir: det.outputDir, tempDir: det.tempDir, inputDir: det.inputDir });
    check("vault in password mode", en.mode === "password", JSON.stringify({ mode: en.mode, err: en.error }));
    await p.reload({ waitUntil: "networkidle0" }); await sleep(2500);
    if (NOSTORE) { await p.waitForSelector("#auth-email", { visible: true, timeout: 20000 }); await L.login(p, u); }
    await L.pickMode(p, "comfy").catch(() => {});
    m = mark();
    await openGallery(p);
    t = await tiles(p); s = since(m);
    check("locked vault: gallery tiles show the lock, no Load button", t.length >= 3 && t.every((x) => x.locked && !x.load && !x.img), JSON.stringify(t));
    check("locked vault: zero image requests", s.imgs === 0, JSON.stringify(s));
    await p.screenshot({ path: SHOT("locked") });
    await p.evaluate(() => document.querySelector('#gallery-list [data-gl="unlock"], .cf-locked [data-a="unlock"]')?.click());
    await p.waitForSelector(".cf-modal-ov .vu-pw", { visible: true, timeout: 15000 });
    check("locked vault: tapping Unlock opens the password box (no Load shortcut)", !(await p.$('[data-lb="ldload"], .cf-modal-ov [data-ld="load"]')) && since(m).imgs === 0);
    await p.type(".cf-modal-ov .vu-pw", PW); await p.keyboard.press("Enter");
    await p.waitForFunction(() => !document.querySelector(".cf-modal-ov .vu-pw"), { timeout: 15000 }).catch(() => {});
    await sleep(3000);
    t = await tiles(p); s = since(m);
    check("after unlocking, gallery tiles are Load placeholders and nothing was fetched", t.length >= 3 && t.every((x) => x.held && x.load && !x.locked && !x.img) && s.imgs === 0, JSON.stringify({ t, s }));
    await p.screenshot({ path: SHOT("unlocked-held") });
    await hapi("/api/comfyui/vault/config", { mode: "off", password: PW }).catch(() => {});

    // Data saver off → images load as before.
    await admin("PATCH", `/rest/v1/user_settings?user_id=eq.${u.user.id}`, { agent_prefs: { dataSaver: "off" } });
    m = mark();
    await p.reload({ waitUntil: "networkidle0" }); await sleep(2500);
    if (NOSTORE) { await p.waitForSelector("#auth-email", { visible: true, timeout: 20000 }); await L.login(p, u); }
    await L.pickMode(p, "comfy").catch(() => {});
    await openGallery(p);
    if (NOSTORE && (await p.$('#gallery-list [data-gl="unlock"]'))) {   // no storage: the vault session lived in memory only
      await p.evaluate(() => document.querySelector('#gallery-list [data-gl="unlock"]').click());
      await p.waitForSelector(".cf-modal-ov .vu-pw", { visible: true, timeout: 15000 });
      await p.type(".cf-modal-ov .vu-pw", PW); await p.keyboard.press("Enter");
      await p.waitForFunction(() => !document.querySelector(".cf-modal-ov .vu-pw"), { timeout: 15000 }).catch(() => {});
      await sleep(3000);
    }
    t = await tiles(p); s = since(m);
    check("Data saver off: gallery images load by themselves", t.length >= 3 && t.every((x) => !x.held && !x.load) && s.imgs >= 1, JSON.stringify({ t, s }));
    const offReqs = reqs.slice(m.n);
    check("Data saver off: those are preview requests, no originals", offReqs.length >= 1 && offReqs.every(isPreview), offReqs.join(" "));

    // Viewer: default view is the preview; "Full image" fetches the original.
    await p.evaluate(() => document.querySelector("#gallery-list .gal-tile")?.click());
    await p.waitForSelector(".cf-lightbox.gal-lb", { timeout: 8000 });
    await p.waitForFunction(() => { const i = document.querySelector(".gal-lb-stage img"); return i && i.complete && i.naturalWidth > 0 && !i.classList.contains("hidden"); }, { timeout: 10000 }).catch(() => {});
    await sleep(800);
    const nat = () => p.evaluate(() => { const i = document.querySelector(".gal-lb-stage img"); return [i.naturalWidth, i.naturalHeight]; });
    const btn = await p.$eval(".gal-lb-acts", (e) => ({ full: !!e.querySelector('[data-lb="full"]'), text: e.querySelector(".gal-lb-full")?.textContent || "" })).catch(() => null);
    let n0 = await nat();
    check("viewer: default view is the downscaled preview (768 px long edge)", Math.max(...n0) === 768, JSON.stringify(n0));
    check("viewer: 'Full image' button shown", btn && btn.full, JSON.stringify(btn));
    await p.screenshot({ path: SHOT("viewer-preview") });
    m = mark();
    await p.evaluate(() => document.querySelector('.gal-lb-acts [data-lb="full"]')?.click());
    await p.waitForFunction(() => document.querySelector(".gal-lb-stage img")?.naturalWidth === 1536, { timeout: 10000 }).catch(() => {});
    await sleep(800);
    const n1 = await nat(); const fr = reqs.slice(m.n);
    check("viewer: Full image loads the original (1536 px)", n1[0] === 1536, JSON.stringify(n1));
    check("viewer: Full image → one original request, no preview", fr.length === 1 && !isPreview(fr[0]) && /\/comfyui\/view\?/.test(fr[0]), fr.join(" "));
    const btn2 = await p.$eval(".gal-lb-acts", (e) => e.querySelector(".gal-lb-full")?.textContent || "").catch(() => "");
    check("viewer: button turns into 'Full image ✓'", /✓/.test(btn2), btn2);
    await p.screenshot({ path: SHOT("viewer-full") });
    check("no page errors", !errs.filter((e) => !/40[134]|423/.test(e)).length, errs.join(" | "));
  } finally {
    await hapi("/api/comfyui/vault/config", { mode: "off", password: PW }).catch(() => {});
    await br.close();
  }
  console.log(L.fails ? `FAILED ${L.fails}` : "ALL PASS");
  process.exit(L.fails ? 1 : 0);
})().catch((e) => { console.error("crashed", e); process.exit(2); });
