// e2e: LoRA Browse — Load more doesn't move anything, and pictures are never cropped. node tests/e2e/lora-loadmore.cjs mobile|desktop|nostorage [tag]
// Servers: the lora-download harness (site :9696, helper :9691, mock Civitai/HF :9690). The mock serves the search "loadmore": 5 pages x 8 cards
// (cursor p1..p4), page 3 has bigger download numbers than the end of page 1 (the old code re-sorted everything and pushed cards around),
// card descriptions of different lengths. The Civitai CDN is answered here with tall / wide / square PNGs that arrive late (so a box without
// reserved space would shift). Screenshots: /workspace/screens-lmweb/lora-loadmore-<tag>-*.png and lora-uncropped-<tag>-*.png (tag: before|after).
process.env.SITE = process.env.SITE || "http://localhost:9696/";
process.env.HELPER = process.env.HELPER || "http://localhost:9691";
const L = require("./lib.cjs");
const zlib = require("zlib");
const CIV = process.env.CIVITAI || "http://127.0.0.1:9690";
const MODE = process.argv[2] || "mobile", NOSTORE = MODE === "nostorage";
const MOBILE = MODE !== "desktop";
const TAG = process.argv[3] || "after";
const { check, sleep } = L;
const SHOT = (k, n) => `/workspace/screens-lmweb/lora-${k}-${TAG}-${MODE}-${n}.png`;
const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
// A w×h PNG: a coloured frame with a red cross in the corners so cropping is visible in screenshots.
function png(w, h, rgb) {
  const row = (y) => { const r = Buffer.alloc(1 + w * 3); for (let x = 0; x < w; x++) { const edge = x < 6 || y < 6 || x >= w - 6 || y >= h - 6; const o = 1 + x * 3; const c = edge ? [255, 255, 255] : rgb; r[o] = c[0]; r[o + 1] = c[1]; r[o + 2] = c[2]; } return r; };
  const raw = Buffer.concat(Array.from({ length: h }, (_, y) => row(y)));
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const SHAPES = { tall: [300, 450, [60, 90, 200]], wide: [450, 240, [200, 90, 60]], square: [320, 320, [60, 170, 90]] };
const browseQ = () => fetch(CIV + "/__browse").then((r) => r.json()).then((j) => j.q);

(async () => {
  const br = await L.launch(); const errs = [];
  const u = await L.newUser("lorals-" + (MOBILE ? "m" : "d"));
  const p = await L.open(br, { width: MOBILE ? 390 : 1280, height: MOBILE ? 844 : 800, mobile: MOBILE, nullLS: NOSTORE, errs });
  let failMore = false, fulls = 0;
  await p.setRequestInterception(true);
  p.on("request", (r) => {
    const url = r.url();
    const m = /^https:\/\/image\.civitai\.com\/.*?(?:width=(\d+)\/)?lm-(tall|wide|square)-(\d+)\.png/.exec(url);
    if (m) { if (m[1] === "1200") fulls++; const [w, h, c] = SHAPES[m[2]]; return setTimeout(() => r.respond({ status: 200, contentType: "image/png", headers: { "Access-Control-Allow-Origin": "*" }, body: png(w, h, c) }).catch(() => {}), 150 + (Number(m[3]) % 5) * 120); }
    if (failMore && /\/api\/loras\/browse\?.*cursor=/.test(url) && r.method() === "GET") { failMore = false; return r.respond({ status: 500, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify({ error: "boom" }) }); }
    r.continue().catch(() => {});
  });
  const body = () => p.$eval(".lora-page .lp-body", (b) => b.scrollTop);
  const names = () => p.$$eval(".lora-page .lp-bcard .lp-name", (e) => e.map((x) => x.textContent.trim()));
  // viewport top of every card (by name), the scroll offset, and how many cards there are
  const snap = () => p.evaluate(() => { const b = document.querySelector(".lora-page .lp-body"); return { st: b.scrollTop, h: b.scrollHeight, cards: Object.fromEntries([...document.querySelectorAll(".lora-page .lp-bcard")].map((c) => [c.querySelector(".lp-name").textContent.trim(), Math.round(c.getBoundingClientRect().top * 10) / 10])) }; });
  const openLoras = async () => {
    if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); });
    await p.evaluate(() => document.querySelector("#side-tab-loras")?.click());
    await p.waitForSelector(".lora-page", { timeout: 15000 }); await sleep(1500);
  };
  const allLoaded = () => p.waitForFunction(() => [...document.querySelectorAll(".lora-page .lp-bcard .lp-thumb img")].every((i) => i.complete && i.naturalWidth > 0), { timeout: 20000 }).catch(() => {});
  const tapMore = async () => { const sel = '.lora-page [data-l="more"]'; const b = await p.$(sel); await b.evaluate((e) => e.scrollIntoView({ block: "center" })); await sleep(200); if (MOBILE) await b.tap(); else await b.click(); };
  try {
    await L.login(p, u);
    await L.pickMode(p, "comfy"); await sleep(1500);
    await openLoras();
    await p.evaluate(() => document.querySelector('.lora-page [data-l="tab"][data-t="browse"]')?.click()); await sleep(1500);
    await p.evaluate(() => { const i = document.querySelector('.lora-page [data-lk="bq"]'); i.value = "loadmore"; i.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector('.lora-page [data-l="search"]').click(); });
    await p.waitForSelector(".lora-page .lp-bcard", { timeout: 15000 }); await allLoaded(); await sleep(500);
    let n = await names();
    check("page 1: 8 cards, in downloads order", n.length === 8 && n.join() === [...n].sort().join(), n.join(" "));

    // ---------- Load more x4: nothing already shown moves ----------
    let worst = 0, moved = [], dups = 0, scrollJumps = 0;
    for (let page = 2; page <= 5; page++) {
      await p.evaluate(() => { const b = document.querySelector(".lora-page .lp-body"); b.scrollTop = b.scrollHeight; }); await sleep(500);
      const before = await snap();
      if (page === 2) await p.screenshot({ path: SHOT("loadmore", "1-before-tap") });
      const q0 = (await browseQ()).length;
      // the tap, then a second tap straight after (double-tap): must be ONE request
      await tapMore(); await p.evaluate(() => document.querySelector('.lora-page [data-l="more"]')?.click());
      const samples = [];
      const t0 = Date.now();
      while (Date.now() - t0 < 2600) { samples.push(await snap()); await sleep(40); }
      const after = samples[samples.length - 1];
      for (const s of samples) {
        if (Math.abs(s.st - before.st) > 0.5) scrollJumps++;
        for (const [k, top] of Object.entries(before.cards)) { if (s.cards[k] == null) { moved.push(k + " gone"); continue; } const d = Math.abs(s.cards[k] - top); if (d > worst) worst = d; if (d > 0.5) moved.push(`${k} ${top}→${s.cards[k]}`); }
      }
      const nn = await names();
      dups += nn.length - new Set(nn).size;
      check(`Load more #${page - 1}: ${page * 8} cards, existing ones keep their order`, nn.length === page * 8 && nn.slice(0, (page - 1) * 8).join() === n.join(), nn.length + " cards");
      check(`Load more #${page - 1}: exactly one request for the page (double tap)`, (await browseQ()).length - q0 === 1, String((await browseQ()).length - q0));
      n = nn;
      if (page === 2) await p.screenshot({ path: SHOT("loadmore", "2-after") });
    }
    check("Load more: no already-shown card moved by more than half a pixel (while the page arrived and its images loaded)", moved.length === 0, `worst ${worst}px; ${moved.slice(0, 4).join(", ")}`);
    check("Load more: the scroll offset never changed", scrollJumps === 0, scrollJumps + " samples");
    check("Load more: no duplicate cards", dups === 0);
    // the end
    const end = await p.evaluate(() => ({ btn: !!document.querySelector('.lora-page [data-l="more"]'), end: document.querySelector(".lora-page .lp-end")?.textContent || "" }));
    check("end of results: no Load more button, a short 'everything' note", !end.btn && /everything/.test(end.end), JSON.stringify(end));
    await p.evaluate(() => { const b = document.querySelector(".lora-page .lp-body"); b.scrollTop = b.scrollHeight; }); await sleep(400);
    await p.screenshot({ path: SHOT("loadmore", "3-end") });

    // ---------- a failed Load more keeps the list ----------
    await p.evaluate(() => document.querySelector('.lora-page [data-l="src"][data-s="civitai"]')?.click()); await sleep(1800);
    await p.evaluate(() => { const i = document.querySelector('.lora-page [data-lk="bq"]'); i.value = "loadmore"; i.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector('.lora-page [data-l="search"]').click(); });
    await sleep(2500);
    failMore = true;
    await p.evaluate(() => document.querySelector('.lora-page [data-l="more"]')?.click()); await sleep(1500);
    const kept = await p.evaluate(() => ({ cards: document.querySelectorAll(".lora-page .lp-bcard").length, btn: document.querySelector('.lora-page [data-l="more"]')?.disabled === false, toast: document.body.innerText.includes("Couldn't load more") }));
    check("a failed Load more keeps the 8 cards, re-enables the button and says so", kept.cards === 8 && kept.btn && kept.toast, JSON.stringify(kept));
    await p.evaluate(() => document.querySelector('.lora-page [data-l="more"]')?.click()); await sleep(2500);
    check("…and Load more works again afterwards", (await names()).length === 16);

    // ---------- images are not cropped ----------
    await p.evaluate(() => document.querySelector('.lora-page [data-l="search"]').click()); await sleep(2500);
    await p.evaluate(() => document.querySelector('.lora-page [data-l="more"]')?.click()); await sleep(2500);
    await allLoaded();
    await p.evaluate(() => { document.querySelector(".lora-page .lp-body").scrollTop = 0; }); await sleep(400);
    const imgs = await p.$$eval(".lora-page .lp-bcard .lp-thumb", (els) => els.map((t) => { const i = t.querySelector("img"); const tb = t.getBoundingClientRect(), ib = i.getBoundingClientRect(); const cs = getComputedStyle(i); const nr = i.naturalWidth / i.naturalHeight; const br = tb.width / tb.height; const vw = nr > br ? tb.width : tb.height * nr, vh = nr > br ? tb.width / nr : tb.height; return { fit: cs.objectFit, nr: +nr.toFixed(2), boxR: +br.toFixed(2), full: Math.abs(ib.width - tb.width) < 1.5 && Math.abs(ib.height - tb.height) < 1.5, shownW: Math.round(vw), shownH: Math.round(vh), tbW: Math.round(tb.width), tbH: Math.round(tb.height) }; }));
    // "not cropped" = the object-fit keeps the whole picture: contain, (or fill/scale-down), not cover/none
    const cropped = imgs.filter((x) => !["contain", "scale-down"].includes(x.fit));
    check(`Browse thumbnails: object-fit keeps the whole picture (${imgs.length} images, tall/wide/square)`, imgs.length >= 12 && cropped.length === 0, cropped.length + " cropped; " + JSON.stringify(imgs.slice(0, 3)));
    check("Browse thumbnails: every box has the same size (±1px) whatever the picture's shape (tidy, no shift)", Math.max(...imgs.map((x) => x.tbW)) - Math.min(...imgs.map((x) => x.tbW)) <= 1.5 && Math.max(...imgs.map((x) => x.tbH)) - Math.min(...imgs.map((x) => x.tbH)) <= 1.5, [...new Set(imgs.map((x) => x.tbW + "x" + x.tbH))].join(","));
    const cardH = await p.$$eval(".lora-page .lp-bcard .lp-thumb", (e) => e.map((t) => Math.round(t.getBoundingClientRect().height)));
    await p.screenshot({ path: SHOT("uncropped", "1-browse") });

    // ⓘ info view
    await p.evaluate(() => document.querySelector('.lora-page .lp-bcard [data-l="info"]')?.click()); await sleep(1800);
    await p.waitForFunction(() => { const i = document.querySelector(".lp-pop-img img"); return i && i.complete && i.naturalWidth > 0; }, { timeout: 15000 }).catch(() => {});
    const inf = await p.evaluate(() => { const box = document.querySelector(".lp-pop-img"), i = box?.querySelector("img"); if (!i) return null; const bb = box.getBoundingClientRect(), ib = i.getBoundingClientRect(); return { fit: getComputedStyle(i).objectFit, ib: [ib.left, ib.top, ib.right, ib.bottom].map(Math.round), bb: [bb.left, bb.top, bb.right, bb.bottom].map(Math.round), inside: ib.left >= bb.left - 1 && ib.right <= bb.right + 1 && ib.top >= bb.top - 1 && ib.bottom <= bb.bottom + 1, nr: i.naturalWidth / i.naturalHeight, boxW: Math.round(bb.width), boxH: Math.round(bb.height), vh: innerHeight, popBottom: Math.round(document.querySelector(".lp-pop").getBoundingClientRect().bottom) }; });
    check("ⓘ info image: whole picture shown (object-fit contain, inside its box)", !!inf && inf.fit === "contain" && inf.inside, JSON.stringify(inf));
    check("ⓘ info image: the box fits on the screen", !!inf && inf.boxH <= inf.vh * 0.64 && inf.popBottom <= inf.vh + 1, JSON.stringify(inf));
    await p.screenshot({ path: SHOT("uncropped", "2-info") });
    await p.evaluate(() => document.querySelector(".lp-pop [data-i='close'], .lp-pop .icon-btn")?.click()); await sleep(500);

    // ---------- installed (library) thumbnails ----------
    await p.evaluate(() => document.querySelector('.lora-page [data-l="tab"][data-t="library"]')?.click()); await sleep(1800);
    const lib = await p.$$eval(".lora-page .lp-thumb img", (els) => els.map((i) => getComputedStyle(i).objectFit));
    check("Library thumbnails (if any have a picture): not cropped", lib.every((f) => f === "contain"), lib.join());
    await p.screenshot({ path: SHOT("uncropped", "3-library") });

    check("no page errors", errs.length === 0, errs.slice(0, 3).join(" | "));
  } catch (e) { check("test ran to the end", false, e.stack || String(e)); }
  await br.close();
  await L.admin("DELETE", `/auth/v1/admin/users/${u.user.id}`).catch(() => {});
  console.log(L.fails ? `\n${L.fails} FAILED` : "\nALL PASS"); process.exit(L.fails ? 1 : 0);
})();
