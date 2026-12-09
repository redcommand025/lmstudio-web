// e2e: pinch / double-tap / wheel zoom + pan in the image viewer (gallery + in-chat lightbox, comfy.js).
// node tests/e2e/gallery-zoom.cjs mobile|desktop
// Touch uses CDP Input.dispatchTouchEvent (two touch points for pinch). Images are a 1536×1024 grid pattern.
const L = require("./lib.cjs");
const fs = require("fs");
const COMFY = process.env.COMFY || "http://127.0.0.1:8189";
const MOBILE = process.argv[2] !== "desktop";
const { check, sleep } = L;
const SHOT = "/workspace/screens-lmweb/gallery-zoom.png";
const GRID = process.env.LMW_GRID_PNG || __dirname + "/zoom-grid.png";

(async () => {
  await fetch(COMFY + "/__reset").catch(() => {});
  const br = await L.launch(); const errs = [];
  const u = await L.newUser(MOBILE ? "zoom-m" : "zoom-d");
  const p = await L.open(br, MOBILE ? { width: 390, height: 844, mobile: true, errs } : { width: 1280, height: 800, errs });
  p.on("dialog", (d) => d.accept());
  const IMG = fs.readFileSync(GRID);
  await p.setRequestInterception(true);
  p.on("request", (r) => { if ((/\/comfyui\/view\?/.test(r.url()) && !/preview=/.test(r.url()) || /\/api\/comfyui\/preview\?/.test(r.url())) && r.method() === "GET")   /* 1.7.1: the viewer shows the helper's downscaled preview by default */ r.respond({ status: 200, contentType: "image/png", headers: { "Access-Control-Allow-Origin": "*" }, body: IMG }); else r.continue(); });
  await L.login(p, u);
  await L.pickMode(p, "comfy"); await sleep(1200);
  await p.evaluate(() => document.querySelector('#comfy-strip [data-a="panel"]')?.click());
  await p.waitForSelector(".cf-panel input[data-k='batch']", { timeout: 8000 });
  await p.$eval('.cf-panel input[data-k="batch"]', (e) => { e.value = "3"; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); });
  await p.evaluate(() => document.querySelector('.cf-panel-foot [data-p="close"]')?.click()); await sleep(300);
  await p.click("#input"); await p.type("#input", "three foxes"); await p.keyboard.press("Enter");
  await p.waitForSelector('.cf-card[data-status="done"]', { timeout: 25000 }); await sleep(800);
  const waitImg = () => p.waitForFunction(() => { const i = document.querySelector(".gal-lb-stage img"); return i && i.complete && i.naturalWidth > 0 && !i.classList.contains("hidden"); }, { timeout: 10000 });
  // Open from the in-chat image (same viewer as the gallery).
  await p.evaluate(() => document.querySelector(".cf-imgbtn")?.click());
  await p.waitForSelector(".cf-lightbox.gal-lb"); await waitImg(); await sleep(300);

  const cdp = await p.target().createCDPSession();
  const touch = (type, points) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y, id]) => ({ x, y, id })) });
  // Zoom state + geometry: transformed image rect and stage rect.
  const st = () => p.evaluate(() => {
    const s = document.querySelector(".gal-lb-stage"), im = s.querySelector("img");
    const r = im.getBoundingClientRect(), b = s.getBoundingClientRect();
    const m = new DOMMatrixReadOnly(getComputedStyle(im).transform === "none" ? "" : getComputedStyle(im).transform);
    return { z: +(s.dataset.zoom || 1), scale: +m.a.toFixed(3), tx: +m.e.toFixed(1), ty: +m.f.toFixed(1),
      img: { l: r.left, t: r.top, r: r.right, b: r.bottom }, stage: { l: b.left + s.clientLeft, t: b.top + s.clientTop, r: b.left + s.clientLeft + s.clientWidth, b: b.top + s.clientTop + s.clientHeight },
      nat: [im.naturalWidth, im.naturalHeight], pos: (document.querySelector(".gal-lb-kv")?.innerText.match(/(\d+) \/ (\d+)/) || [])[0],
      ta: getComputedStyle(s).touchAction, page: +(window.visualViewport?.scale || 1).toFixed(3) };
  });
  const stageBox = async () => { const b = await (await p.$(".gal-lb-stage")).boundingBox(); return b; };
  const near = (a, b, tol = 2) => Math.abs(a - b) <= tol;
  const layout = () => p.evaluate(() => { const s = document.querySelector(".gal-lb-stage"), im = s.querySelector("img"); const b = s.getBoundingClientRect(); return { l: b.left + s.clientLeft + im.offsetLeft, t: b.top + s.clientTop + im.offsetTop, w: im.offsetWidth, h: im.offsetHeight }; });
  // Screen position of layout-image fraction (fx,fy) given state s and layout L0.
  const screenOf = (s, L0, fx, fy) => { const cx = L0.l + L0.w / 2, cy = L0.t + L0.h / 2; return [cx + s.tx + s.scale * (L0.l + fx * L0.w - cx), cy + s.ty + s.scale * (L0.t + fy * L0.h - cy)]; };

  // Two-finger pinch: from span d0 to d1 around (mx,my), fingers move together in `steps`.
  async function pinch(mx, my, d0, d1, steps = 10) {
    const at = (d) => [[mx - d / 2, my, 1], [mx + d / 2, my, 2]];
    await touch("touchStart", [at(d0)[0]]);
    await touch("touchStart", at(d0));
    for (let i = 1; i <= steps; i++) { const d = d0 + (d1 - d0) * i / steps; await touch("touchMove", at(d)); await sleep(16); }
    // lift one finger at a time (like real fingers)
    await touch("touchEnd", [at(d1)[0]]);
    await touch("touchEnd", []);
    await sleep(150);
  }
  async function oneFinger(x0, y0, x1, y1, steps = 8) {
    if (MOBILE) {
      await touch("touchStart", [[x0, y0, 1]]);
      for (let i = 1; i <= steps; i++) { await touch("touchMove", [[x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps, 1]]); await sleep(16); }
      await touch("touchEnd", []);
    } else {
      await p.mouse.move(x0, y0); await p.mouse.down();
      await p.mouse.move(x1, y1, { steps }); await p.mouse.up();
    }
    await sleep(250);
  }
  async function doubleTap(x, y) {
    if (MOBILE) { await touch("touchStart", [[x, y, 1]]); await touch("touchEnd", []); await sleep(80); await touch("touchStart", [[x, y, 1]]); await touch("touchEnd", []); }
    else { await p.mouse.click(x, y); await sleep(80); await p.mouse.click(x, y); }
    await sleep(400);
  }

  let s = await st();
  check("viewer open at 1x with the full-size 1536×1024 image", s.z === 1 && s.nat[0] === 1536, JSON.stringify({ z: s.z, nat: s.nat, pos: s.pos }));
  check("stage has touch-action: none", s.ta === "none", s.ta);
  const sb = await stageBox();
  const cx = sb.x + sb.width / 2, cy = sb.y + sb.height / 2;

  if (MOBILE) {
    // ---- pinch out around an off-centre point ----
    const L0 = await layout();
    const px = cx + 60, py = cy - 10;
    const before = await st();
    // image fraction under the pinch point before
    const frac = (scr, L0, s) => { const c = [L0.l + L0.w / 2, L0.t + L0.h / 2]; return [(scr[0] - c[0] - s.tx) / s.scale + c[0], (scr[1] - c[1] - s.ty) / s.scale + c[1]]; };
    const f0 = frac([px, py], L0, before);
    await pinch(px, py, 60, 180);
    s = await st();
    check("two-finger pinch zooms in (≈3x)", s.scale > 2.8 && s.scale < 3.2, `scale ${s.scale}`);
    const after = screenOf(s, L0, (f0[0] - L0.l) / L0.w, (f0[1] - L0.t) / L0.h);
    check("pinch zooms around the pinch point (image point stays under the fingers)", near(after[0], px, 4) && near(after[1], py, 4), `point now at ${after.map(Math.round)} vs pinch ${[px, py].map(Math.round)}`);
    check("page itself is not zoomed", s.page === 1, String(s.page));
    await p.screenshot({ path: SHOT });

    // ---- max 5x ----
    await pinch(cx, cy, 30, 360, 12);
    s = await st();
    check("pinch is capped at 5x", near(s.scale, 5, 0.01), `scale ${s.scale}`);

    // ---- one-finger drag while zoomed pans, doesn't change image ----
    const pos0 = s.pos;
    const b0 = s;
    await oneFinger(cx, cy, cx - 120, cy + 40);
    s = await st();
    check("one-finger drag while zoomed pans", Math.abs(s.tx - b0.tx) > 30 || Math.abs(s.ty - b0.ty) > 30, `t ${[b0.tx, b0.ty]} → ${[s.tx, s.ty]}`);
    check("…and does not swipe to another image", s.pos === pos0, `${pos0} → ${s.pos}`);
    check("…and keeps the zoom", near(s.scale, 5, 0.01), `scale ${s.scale}`);

    // ---- pan clamping: drag far in every direction ----
    for (const [dx, dy] of [[-3000, 0], [3000, 0], [0, -3000], [0, 3000], [-3000, -3000], [3000, 3000]]) {
      await oneFinger(cx, cy, cx + dx, cy + dy, 6);
      s = await st();
      const gap = s.img.l > s.stage.l + 1 || s.img.r < s.stage.r - 1 || s.img.t > s.stage.t + 1 || s.img.b < s.stage.b - 1;
      check(`pan clamp (${dx},${dy}): image still covers the stage`, !gap, `img ${[s.img.l, s.img.t, s.img.r, s.img.b].map(Math.round)} stage ${[s.stage.l, s.stage.t, s.stage.r, s.stage.b].map(Math.round)}`);
    }

    // ---- pinch in back to 1x ----
    await pinch(cx, cy, 300, 20, 12);
    s = await st();
    check("pinch in goes back to 1x (and recentres)", s.scale === 1 && s.tx === 0 && s.ty === 0, JSON.stringify({ s: s.scale, tx: s.tx, ty: s.ty }));

    // ---- swipe at 1x still navigates ----
    const p0 = s.pos;
    await oneFinger(sb.x + sb.width * 0.85, cy, sb.x + sb.width * 0.15, cy);
    s = await st();
    check("swipe left at 1x moves to the next image", s.pos !== p0, `${p0} → ${s.pos}`);
    await waitImg();

    // ---- double-tap → 2.5x at the tap point ----
    const L1 = await layout();
    const dx0 = cx - 70, dy0 = cy + 20;
    s = await st();
    const fr = (() => { const c = [L1.l + L1.w / 2, L1.t + L1.h / 2]; return [(dx0 - c[0] - s.tx) / s.scale + c[0], (dy0 - c[1] - s.ty) / s.scale + c[1]]; })();
    await doubleTap(dx0, dy0);
    s = await st();
    check("double-tap zooms to 2.5x", near(s.scale, 2.5, 0.01), `scale ${s.scale}`);
    const aft = screenOf(s, L1, (fr[0] - L1.l) / L1.w, (fr[1] - L1.t) / L1.h);
    check("double-tap zooms at the tap point", near(aft[0], dx0, 4) && near(aft[1], dy0, 4), `point now ${aft.map(Math.round)} vs tap ${[dx0, dy0].map(Math.round)}`);
    await doubleTap(dx0, dy0);
    s = await st();
    check("double-tap again returns to 1x", s.scale === 1 && s.tx === 0 && s.ty === 0, JSON.stringify({ s: s.scale, tx: s.tx, ty: s.ty }));

    // ---- reset on navigation (buttons) and close ----
    await doubleTap(cx, cy);
    check("zoomed before ›", (await st()).scale > 2);
    await p.touchscreen.tap(...await p.evaluate(() => { const r = document.querySelector(".cf-lb-next").getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; }));
    await sleep(400); await waitImg();
    s = await st();
    check("› resets the zoom", s.scale === 1 && s.tx === 0 && s.ty === 0, JSON.stringify({ s: s.scale, tx: s.tx, ty: s.ty, pos: s.pos }));
    await doubleTap(cx, cy);
    check("zoomed before Esc", (await st()).scale > 2);
    await p.keyboard.press("Escape"); await sleep(300);
    check("Esc closes", !(await p.$(".cf-lightbox.gal-lb")));
  } else {
    // ---- desktop: wheel zoom around the cursor ----
    const L0 = await layout();
    const px = cx + 40, py = cy - 40; // near the centre, so the no-gap clamp doesn't override the anchor
    s = await st();
    const fr = (() => { const c = [L0.l + L0.w / 2, L0.t + L0.h / 2]; return [(px - c[0] - s.tx) / s.scale + c[0], (py - c[1] - s.ty) / s.scale + c[1]]; })();
    await p.mouse.move(px, py);
    for (let i = 0; i < 4; i++) { await p.mouse.wheel({ deltaY: -120 }); await sleep(40); }
    await sleep(150);
    s = await st();
    check("mouse wheel up zooms in", s.scale > 1.5, `scale ${s.scale}`);
    const aft = screenOf(s, L0, (fr[0] - L0.l) / L0.w, (fr[1] - L0.t) / L0.h);
    check("wheel zooms around the cursor", near(aft[0], px, 4) && near(aft[1], py, 4), `point now ${aft.map(Math.round)} vs cursor ${[px, py].map(Math.round)}`);
    await p.screenshot({ path: SHOT.replace(".png", "-desktop.png") });
    // ctrl+wheel = trackpad pinch
    const z1 = s.scale;
    await p.keyboard.down("Control");
    await p.mouse.wheel({ deltaY: -40 }); await sleep(60);
    await p.keyboard.up("Control"); await sleep(100);
    s = await st();
    check("Ctrl+wheel (trackpad pinch) zooms in", s.scale > z1, `${z1} → ${s.scale}`);
    for (let i = 0; i < 30; i++) { await p.mouse.wheel({ deltaY: -200 }); }
    await sleep(150);
    s = await st();
    check("wheel zoom is capped at 5x", near(s.scale, 5, 0.01), `scale ${s.scale}`);

    // drag pans while zoomed
    const pos0 = s.pos, b0 = s;
    await oneFinger(cx, cy, cx - 150, cy + 60);
    s = await st();
    check("mouse drag while zoomed pans", Math.abs(s.tx - b0.tx) > 30 || Math.abs(s.ty - b0.ty) > 30, `t ${[b0.tx, b0.ty]} → ${[s.tx, s.ty]}`);
    check("…and does not change image", s.pos === pos0, `${pos0} → ${s.pos}`);
    for (const [dx, dy] of [[-4000, 0], [4000, 0], [0, -4000], [0, 4000]]) {
      await oneFinger(cx, cy, cx + dx, cy + dy, 6);
      s = await st();
      const gap = s.img.l > s.stage.l + 1 || s.img.r < s.stage.r - 1 || s.img.t > s.stage.t + 1 || s.img.b < s.stage.b - 1;
      check(`pan clamp (${dx},${dy}): image still covers the stage`, !gap, `img ${[s.img.l, s.img.t, s.img.r, s.img.b].map(Math.round)} stage ${[s.stage.l, s.stage.t, s.stage.r, s.stage.b].map(Math.round)}`);
    }
    await p.mouse.move(cx, cy);
    for (let i = 0; i < 40; i++) { await p.mouse.wheel({ deltaY: 200 }); }
    await sleep(150);
    s = await st();
    check("wheel down returns to 1x", s.scale === 1 && s.tx === 0 && s.ty === 0, JSON.stringify({ s: s.scale, tx: s.tx, ty: s.ty }));
    const p0 = s.pos;
    await oneFinger(sb.x + sb.width * 0.8, cy, sb.x + sb.width * 0.2, cy);
    s = await st();
    check("mouse drag at 1x swipes to the next image", s.pos !== p0, `${p0} → ${s.pos}`);
    await waitImg();
    await doubleTap(cx + 100, cy);
    s = await st();
    check("double-click zooms to 2.5x", near(s.scale, 2.5, 0.01), `scale ${s.scale}`);
    await doubleTap(cx + 100, cy);
    s = await st();
    check("double-click again returns to 1x", s.scale === 1, `scale ${s.scale}`);
    await doubleTap(cx, cy);
    await p.keyboard.press("ArrowRight"); await sleep(400); await waitImg();
    s = await st();
    check("→ key resets the zoom", s.scale === 1 && s.tx === 0 && s.ty === 0, JSON.stringify({ s: s.scale, tx: s.tx, ty: s.ty }));
    await doubleTap(cx, cy);
    await p.keyboard.press("Escape"); await sleep(300);
    check("Esc closes", !(await p.$(".cf-lightbox.gal-lb")));
  }

  // ---- gallery tile opens the same viewer, zoom works there, close resets ----
  if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); });
  await p.evaluate(() => document.querySelector("#side-tab-gallery")?.click());
  await p.waitForFunction(() => document.querySelectorAll("#gallery-list .gal-tile").length >= 3, { timeout: 15000 });
  await sleep(400);
  await p.evaluate(() => document.querySelector("#gallery-list .gal-tile")?.click());
  await p.waitForSelector(".cf-lightbox.gal-lb"); await waitImg(); await sleep(300);
  s = await st();
  check("gallery viewer opens at 1x", s.scale === 1, `scale ${s.scale}`);
  await doubleTap(cx, cy);
  s = await st();
  check("gallery viewer: double-tap zooms to 2.5x", near(s.scale, 2.5, 0.01), `scale ${s.scale}`);
  if (MOBILE) await p.screenshot({ path: SHOT.replace(".png", "-gallery.png") });
  await p.evaluate(() => document.querySelector(".cf-lb-close").click()); await sleep(300);
  check("✕ closes", !(await p.$(".cf-lightbox.gal-lb")));
  await p.evaluate(() => document.querySelector("#gallery-list .gal-tile")?.click());
  await p.waitForSelector(".cf-lightbox.gal-lb"); await waitImg(); await sleep(300);
  s = await st();
  check("reopening after close starts at 1x", s.scale === 1 && s.tx === 0 && s.ty === 0, JSON.stringify({ s: s.scale, tx: s.tx, ty: s.ty }));

  check("no console errors", !errs.length, errs.join(" | "));
  await br.close();
  console.log(L.fails ? `FAILED ${L.fails}` : "ALL PASS");
  process.exit(L.fails ? 1 : 0);
})().catch((e) => { console.error("crashed", e); process.exit(2); });
