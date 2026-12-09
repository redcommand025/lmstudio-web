// e2e regression: gallery lightbox ‹ › ✕ work by mouse/tap/keyboard once the full image has loaded.
// node lbnav.js desktop|mobile
const L = require("./lib.cjs");
const COMFY = process.env.COMFY || "http://127.0.0.1:8189";
const MOBILE = process.argv[2] === "mobile";
const { check, sleep } = L;
const SHOT = (n) => `/workspace/screens-lmweb/bugpass-${n}${MOBILE ? "-mobile" : ""}.png`;
(async () => {
  await fetch(COMFY + "/__reset");
  const br = await L.launch(); const errs = [];
  const u = await L.newUser(MOBILE ? "lb-m" : "lb-d");
  const p = await L.open(br, MOBILE ? { width: 390, height: 844, mobile: true, errs } : { width: 1280, height: 800, errs });
  p.on("dialog", (d) => d.accept());
  // Serve real-sized (1536×1024) full images, like a real ComfyUI; the bug only showed with big images.
  const BIG = require("fs").readFileSync(process.env.LMW_BIG_PNG || __dirname + "/big.png");
  await p.setRequestInterception(true);
  p.on("request", (r) => { if ((/\/comfyui\/view\?/.test(r.url()) && !/preview=/.test(r.url()) || /\/api\/comfyui\/preview\?/.test(r.url())) && r.method() === "GET")   /* 1.7.1: the viewer shows the helper's downscaled preview by default */ r.respond({ status: 200, contentType: "image/png", headers: { "Access-Control-Allow-Origin": "*" }, body: BIG }); else r.continue(); });
  await L.login(p, u);
  await L.pickMode(p, "comfy"); await sleep(1200);
  await p.evaluate(() => document.querySelector('#comfy-strip [data-a="panel"]')?.click());
  await p.waitForSelector(".cf-panel input[data-k='batch']", { timeout: 8000 });
  await p.$eval('.cf-panel input[data-k="batch"]', (e) => { e.value = "3"; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); });
  await p.evaluate(() => document.querySelector('.cf-panel-foot [data-p="close"]')?.click()); await sleep(300);
  await p.click("#input"); await p.type("#input", "three foxes"); await p.keyboard.press("Enter");
  await p.waitForSelector('.cf-card[data-status="done"]', { timeout: 25000 }); await sleep(800);
  if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); });
  await p.evaluate(() => document.querySelector("#side-tab-gallery")?.click());
  await p.waitForFunction(() => document.querySelectorAll("#gallery-list .gal-tile").length >= 3, { timeout: 15000 });
  await sleep(400);
  const openLb = async () => {
    await p.evaluate(() => document.querySelector("#gallery-list .gal-tile")?.click());
    await p.waitForSelector(".cf-lightbox.gal-lb");
    await p.waitForFunction(() => { const i = document.querySelector(".gal-lb-stage img"); return i && i.complete && i.naturalWidth > 0 && !i.classList.contains("hidden"); }, { timeout: 10000 });
    await sleep(300);
  };
  const pos = () => p.evaluate(() => (document.querySelector(".gal-lb-kv")?.innerText.match(/(\d+) \/ (\d+)/) || [])[1]);
  const hit = (sel) => p.evaluate((sel) => { const b = document.querySelector(sel); const r = b.getBoundingClientRect(); const t = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return { ok: !!t && (t === b || b.contains(t)), top: t?.className }; }, sel);
  const tap = async (sel) => { const b = await p.$(sel); const r = await b.boundingBox(); const x = r.x + r.width / 2, y = r.y + r.height / 2; if (MOBILE) await p.touchscreen.tap(x, y); else await p.mouse.click(x, y); await sleep(350); };

  await openLb();
  check("full image is the big one", await p.evaluate(() => document.querySelector(".gal-lb-stage img").naturalWidth === 1536));
  for (const s of [".cf-lb-close", ".cf-lb-prev", ".cf-lb-next", '[data-lb="download"]']) { const h = await hit(s); check(`${s} is on top of the loaded image (not covered)`, h.ok, JSON.stringify(h)); }
  await p.screenshot({ path: SHOT("lightbox") });
  const p0 = await pos(); await tap(".cf-lb-next"); const p1 = await pos();
  check("› button moves to the next image", p0 && p1 && p1 !== p0, `${p0} → ${p1}`);
  await p.waitForFunction(() => document.querySelector(".gal-lb-stage img")?.naturalWidth > 0, { timeout: 8000 }).catch(() => {});
  await tap(".cf-lb-prev"); const p2 = await pos();
  check("‹ button moves back", p2 === p0, `${p1} → ${p2}`);
  await tap(".cf-lb-close");
  check("✕ closes the lightbox", !(await p.$(".cf-lightbox.gal-lb")));

  await openLb();
  const k0 = await pos(); await p.keyboard.press("ArrowRight"); await sleep(300); const k1 = await pos();
  check("→ key moves next", k1 !== k0, `${k0} → ${k1}`);
  await p.keyboard.press("ArrowLeft"); await sleep(300);
  check("← key moves back", (await pos()) === k0);
  await p.keyboard.press("Escape"); await sleep(300);
  check("Esc closes", !(await p.$(".cf-lightbox.gal-lb")));

  // swipe on the image still navigates, and a plain tap on the image does nothing harmful
  await openLb();
  await p.evaluate(() => { window.__ev = []; const st = document.querySelector(".gal-lb-stage"); for (const t of ["pointerdown","pointermove","pointerup","pointercancel","dragstart","lostpointercapture"]) st.addEventListener(t, (e) => window.__ev.push(t + ":" + Math.round(e.clientX)), true); });
  const s0 = await pos();
  const box = await (await p.$(".gal-lb-stage")).boundingBox();
  const cy = box.y + box.height / 2;
  if (MOBILE) {
    await p.touchscreen.touchStart(box.x + box.width * 0.8, cy);
    for (let i = 1; i <= 6; i++) await p.touchscreen.touchMove(box.x + box.width * (0.8 - i * 0.1), cy);
    await p.touchscreen.touchEnd(); await sleep(1500);
  } else {
    await p.mouse.move(box.x + box.width * 0.8, cy); await p.mouse.down();
    await p.mouse.move(box.x + box.width * 0.2, cy, { steps: 6 }); await p.mouse.up();
  }
  await sleep(400);
  console.log("events", (await p.evaluate(() => window.__ev)).join(" "));
  check("swipe left on the image moves next", (await pos()) !== s0, `${s0} → ${await pos()}`);
  await p.evaluate(() => { window.__ev = []; for (const t of ["pointerdown","pointerup","pointercancel","click","touchstart","touchend"]) document.addEventListener(t, (e) => window.__ev.push(t + ":" + (e.target.className || e.target.tagName)), true); });
  await tap(".cf-lb-close");
  console.log("events2", (await p.evaluate(() => window.__ev || [])).join(" "), await hit(".cf-lb-close").catch(() => "gone"));
  check("✕ still closes after a swipe", !(await p.$(".cf-lightbox.gal-lb")));
  check("no console errors", !errs.length, errs.join(" | "));
  await br.close();
  console.log(L.fails ? `FAILED ${L.fails}` : "ALL PASS");
  process.exit(L.fails ? 1 : 0);
})().catch((e) => { console.error("crashed", e); process.exit(2); });
