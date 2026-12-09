// e2e: LoRA page — downscaled previews by default + Low data (Data saver) tap-to-load. node tests/e2e/lora-lowdata.cjs mobile|desktop
// Servers: site SITE (default :9396), helper HELPER (default :9491, token modes-token, loras dir with previews from mock Civitai).
// Counts image requests: helper /api/loras/preview, Civitai image CDN (image.civitai.com), mock Civitai /img/.
const L = require("./lib.cjs");
const fs = require("fs");
process.env.SITE = process.env.SITE || "http://localhost:9396/";
const H = process.env.HELPER || "http://localhost:9491";
const MOBILE = process.argv[2] !== "desktop";
const PW = "low-data-pass-123";
const hapi = (path, body) => fetch(H + path, { method: body ? "POST" : "GET", headers: { Authorization: "Bearer modes-token", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
const { check, sleep, admin } = L;
const SHOT = (n) => `/workspace/screens-lmweb/lora-lowdata-${n}.png`;
const isImg = (u) => /\/api\/loras\/preview\/|image\.civitai\.com|\/img\/\d+\.(png|jpe?g|webp|mp4)/.test(u);
const isPreview = (u) => /\/api\/loras\/preview\/[^?]*\?w=\d+/.test(u) || /image\.civitai\.com\/.*\/width=\d+\//.test(u);

(async () => {
  const br = await L.launch(); const errs = [];
  const u = await L.newUser("lorald-" + (MOBILE ? "m" : "d"));
  await admin("PATCH", `/rest/v1/user_settings?user_id=eq.${u.user.id}`, { agent_prefs: { dataSaver: "on" } });
  const p = await L.open(br, { width: MOBILE ? 390 : 1280, height: MOBILE ? 844 : 800, mobile: MOBILE, errs });
  const reqs = [];
  await p.setRequestInterception(true);
  p.on("request", (r) => {
    const url = r.url();
    if (/^https:\/\/image\.civitai\.com\//.test(url)) {
      // Pretend the Civitai CDN: serve the big photo-like image, record the width transform used.
      reqs.push(url.replace(/^https?:\/\/[^/]+/, "image.civitai.com"));
      return r.respond({ status: 200, contentType: "image/png", headers: { "Access-Control-Allow-Origin": "*" }, body: fs.readFileSync("/workspace/lmweb-lowdata-tests/photo-like.png") });
    }
    if (isImg(url) && r.method() === "GET") reqs.push(url.replace(/^https?:\/\/[^/]+/, ""));
    r.continue();
  });
  const libCards = () => p.$$eval(".lora-page .lp-card .lp-thumb, .lora-page .lp-row .lp-thumb", (els) => els.map((t) => ({ held: t.classList.contains("ld-held"), load: !!t.querySelector('[data-ld="load"]'), img: !!t.querySelector("img[src]"), lock: /🔒/.test(t.textContent) })));
  const bCards = () => p.$$eval(".lora-page .lp-bcard .lp-thumb", (els) => els.map((t) => ({ load: !!t.querySelector('[data-ld="load"]'), src: t.querySelector("img")?.getAttribute("src") || "" })));
  const openLoras = async () => {
    if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); });
    await p.evaluate(() => document.querySelector("#side-tab-loras")?.click());
    await p.waitForSelector(".lora-page", { timeout: 15000 }); await sleep(2500);
  };
  try {
    await L.login(p, u);
    await L.pickMode(p, "comfy"); await sleep(1500);
    let m = reqs.length;
    await openLoras();
    let c = await libCards();
    const withPv = c.filter((x) => x.load || x.img);
    check("Low data: library thumbnails with a preview show Load, no image", withPv.length >= 1 && withPv.every((x) => x.load && !x.img), JSON.stringify(c));
    check("Low data: zero LoRA image requests before a tap", reqs.length - m === 0, reqs.slice(m).join(" "));
    const bar = await p.$eval(".lora-page .lp-ldbar", (e) => e.innerText).catch(() => "");
    check("Low data: 'Load all (n)' bar shown", /Load all \(\d+\)/.test(bar), bar);
    await p.screenshot({ path: SHOT("library-held") });

    // tap Load on one library thumbnail
    m = reqs.length;
    await p.evaluate(() => document.querySelector('.lora-page .lp-thumb [data-ld="load"]')?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await sleep(2500);
    c = await libCards();
    const got = reqs.slice(m);
    check("tap Load on one library thumbnail → exactly one preview request", got.length === 1 && isPreview(got[0]), got.join(" "));
    check("…and only that thumbnail is loaded", c.filter((x) => x.img).length === 1, JSON.stringify(c));
    await p.screenshot({ path: SHOT("library-one-loaded") });

    // typed input preserved + loaded image kept across a redraw (layout toggle)
    await p.type(".lora-page input.search, .lora-page [data-lk='q']", "pix").catch(() => {});
    await sleep(800);
    m = reqs.length;
    await p.evaluate(() => document.querySelector('.lora-page [data-l="layout"]')?.click()); await sleep(1500);
    const q = await p.$eval(".lora-page input.search, .lora-page [data-lk='q']", (e) => e.value).catch(() => null);
    check("typed search text is kept across a redraw", q === "pix", String(q));
    check("redraw doesn't refetch a loaded preview", reqs.length - m === 0, reqs.slice(m).join(" "));
    await p.evaluate(() => { const i = document.querySelector(".lora-page input.search, .lora-page [data-lk='q']"); if (i) { i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); } });
    await p.evaluate(() => document.querySelector('.lora-page [data-l="layout"]')?.click()); await sleep(1200);

    // Load all
    m = reqs.length;
    await p.evaluate(() => document.querySelector('.lora-page [data-l="ldall"]')?.click()); await sleep(2500);
    c = await libCards();
    check("Load all: remaining visible library previews load", c.filter((x) => x.load).length === 0, JSON.stringify(c));

    // ⓘ info view (library): held? loaded already via load all for slot 0; other slots?
    m = reqs.length;
    await p.evaluate(() => [...document.querySelectorAll(".lora-page [data-id]")].find((e) => /pixel_art/.test(e.innerText))?.querySelector('[data-l="info"]')?.click());
    await p.waitForSelector(".lp-pop [data-img]", { timeout: 8000 }); await sleep(2500);
    const info = await p.$eval(".lp-pop [data-img]", (b) => ({ img: !!b.querySelector("img[src]"), load: !!b.querySelector('[data-ld="load"]'), full: b.querySelector(".lp-full")?.textContent || "", nat: b.querySelector("img")?.naturalWidth || 0 })).catch(() => null);
    check("info view: image shown (loaded by Load all), 'Full image' button", info && info.img && /Full image/.test(info.full) && !/✓/.test(info.full), JSON.stringify(info));
    await p.screenshot({ path: SHOT("info-preview") });
    m = reqs.length;
    await p.evaluate(() => document.querySelector('.lp-pop [data-i="full"]')?.click()); await sleep(2500);
    const got2 = reqs.slice(m);
    const info2 = await p.$eval(".lp-pop [data-img]", (b) => ({ full: b.querySelector(".lp-full")?.textContent || "", nat: b.querySelector("img")?.naturalWidth || 0 })).catch(() => null);
    check("info view: Full image → one request for the stored original (no ?w=)", got2.length === 1 && /\/api\/loras\/preview\//.test(got2[0]) && !isPreview(got2[0]), got2.join(" "));
    check("info view: button turns into 'Full image ✓'", info2 && /✓/.test(info2.full), JSON.stringify(info2));
    await p.screenshot({ path: SHOT("info-full") });
    await p.evaluate(() => document.querySelector('.lp-pop [data-i="close"]')?.click()); await sleep(500);

    // Browse (Civitai): rewrite the result image URLs to image.civitai.com so the CDN width transform is exercised.
    m = reqs.length;
    await p.evaluate(() => document.querySelector('.lora-page [data-l="tab"][data-t="browse"]')?.click()); await sleep(800);
    await p.evaluate(() => { const i = document.querySelector('.lora-page [data-lk="bq"]'); if (i) { i.value = "pixel"; i.dispatchEvent(new Event("input", { bubbles: true })); } });
    await p.evaluate(() => document.querySelector('.lora-page [data-l="search"]')?.click());
    await p.waitForSelector(".lora-page .lp-bcard", { timeout: 20000 }).catch(() => {}); await sleep(2000);
    // Make the Browse results look like Civitai CDN URLs (…/<uuid>/original=true/<file>) so the /width=NNN/ transform is exercised.
    await p.evaluate(() => {
      const fix = (u) => (typeof u === "string" && u ? u.replace(/^http:\/\/127\.0\.0\.1:\d+\/img\/(\d+)\.png$/, "https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/uuid-$1/original=true/$1.jpeg") : u);
      for (const x of window.LMWLoras.browseItems || []) { x.image = fix(x.image); x.images = (x.images || []).map(fix); for (const v of x.versions || []) v.image = fix(v.image); }
      window.LMWLoras.repaint?.();
    });
    await sleep(800);
    let bc = await bCards();
    check("Low data: Browse cards show Load, no image", bc.length >= 1 && bc.every((x) => x.load && !x.src), JSON.stringify(bc));
    check("Low data: Browse made no image requests", reqs.length - m === 0, reqs.slice(m).join(" "));
    await p.screenshot({ path: SHOT("browse-held") });
    m = reqs.length;
    await p.evaluate(() => document.querySelector('.lora-page .lp-bcard .lp-thumb [data-ld="load"]')?.click()); await sleep(2500);
    bc = await bCards();
    check("Browse: tap Load → one image request, only that card", reqs.length - m === 1 && bc.filter((x) => x.src).length === 1, reqs.slice(m).join(" ") + " " + JSON.stringify(bc));
    await p.screenshot({ path: SHOT("browse-one-loaded") });

    // Data saver off → previews load by themselves, downscaled
    await admin("PATCH", `/rest/v1/user_settings?user_id=eq.${u.user.id}`, { agent_prefs: { dataSaver: "off" } });
    m = reqs.length;
    await p.reload({ waitUntil: "networkidle2" }); await sleep(2000);
    await L.pickMode(p, "comfy").catch(() => {});
    await openLoras();
    c = await libCards();
    const off = reqs.slice(m);
    check("Data saver off: library previews load by themselves", c.some((x) => x.img) && c.every((x) => !x.load), JSON.stringify(c));
    check("Data saver off: library requests are downscaled previews (?w=450)", off.filter((x) => /\/api\/loras\/preview\//.test(x)).length >= 1 && off.filter((x) => /\/api\/loras\/preview\//.test(x)).every((x) => /[?&]w=450/.test(x)), off.join(" "));
    check("no Load-all bar when Data saver is off", !(await p.$(".lora-page .lp-ldbar")));
    await p.screenshot({ path: SHOT("library-off") });
    // Locked vault (password mode): LoRA previews show the lock, never a Load shortcut, and nothing is fetched.
    await admin("PATCH", `/rest/v1/user_settings?user_id=eq.${u.user.id}`, { agent_prefs: { dataSaver: "on" } });
    const det = await hapi("/api/comfyui/vault/detect", {});
    const en = await hapi("/api/comfyui/vault/config", { mode: "password", password: PW, acknowledge: true, idleMinutes: 15, outputDir: det.outputDir, tempDir: det.tempDir, inputDir: det.inputDir });
    check("vault in password mode", en.mode === "password", JSON.stringify({ mode: en.mode, err: en.error }));
    m = reqs.length;
    await p.reload({ waitUntil: "networkidle2" }); await sleep(2000);
    await L.pickMode(p, "comfy").catch(() => {});
    await openLoras();
    c = await libCards();
    const withP = c.filter((x) => x.lock || x.load || x.img);
    check("locked vault: library preview shows the lock, no Load", withP.length >= 1 && withP.every((x) => x.lock && !x.load && !x.img), JSON.stringify(c));
    check("locked vault: no LoRA image requests", reqs.length - m === 0, reqs.slice(m).join(" "));
    check("locked vault: no Load-all bar", !(await p.$(".lora-page .lp-ldbar")));
    await p.screenshot({ path: SHOT("locked") });
    check("no page errors", !errs.filter((e) => !/40[134]|423/.test(e)).length, errs.join(" | "));
  } catch (e) { check("test crashed: " + e.message, false); }
  finally { await hapi("/api/comfyui/vault/config", { mode: "off", password: PW }).catch(() => {}); await br.close(); }
  console.log(L.fails ? `FAILED ${L.fails}` : "ALL PASS");
  process.exit(L.fails ? 1 : 0);
})();
