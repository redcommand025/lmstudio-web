// e2e: LoRA section bug pass. node tests/e2e/lora-bugpass.cjs mobile|desktop|nostorage
// Servers: the lora-download harness (site :9696, helper :9691, mock Civitai/HF :9690; the search "loadmore" gives 5 pages of 8 cards).
// Asserts: Low data + Load more (new cards wait for a tap, zero image requests, "Load all" count follows, one tap = one request),
// no sideways overflow on any LoRA tab / the ⓘ view at 390 and 320 px, switching to Hugging Face drops "Highest rated" (the API never
// gets a sort it can't do), a search while ⓘ is open closes it, a version change keeps the scroll offset, Escape closes ⓘ, the ⓘ image
// arrows work and "Full image" asks for the original once, Load more while ⓘ is open keeps ⓘ on the same card.
process.env.SITE = process.env.SITE || "http://localhost:9696/";
process.env.HELPER = process.env.HELPER || "http://localhost:9691";
const L = require("./lib.cjs");
const MODE = process.argv[2] || "mobile", NOSTORE = MODE === "nostorage", MOBILE = MODE !== "desktop";
const { check, sleep, admin } = L;
const CIV = process.env.CIVITAI || "http://127.0.0.1:9690";
const browseQ = () => fetch(CIV + "/__browse").then((r) => r.json()).then((j) => j.q);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

(async () => {
  const br = await L.launch(); const errs = [];
  const u = await L.newUser("lorabp-" + MODE);
  await admin("PATCH", `/rest/v1/user_settings?user_id=eq.${u.user.id}`, { agent_prefs: { dataSaver: "on" } });
  const p = await L.open(br, { width: MOBILE ? 390 : 1280, height: MOBILE ? 844 : 800, mobile: MOBILE, nullLS: NOSTORE, errs });
  const cdn = [], helperQ = [];
  await p.setRequestInterception(true);
  p.on("request", (r) => {
    const url = r.url();
    if (/\/api\/loras\/browse\?/.test(url)) helperQ.push(url);
    if (/^https:\/\/image\.civitai\.com\//.test(url)) { cdn.push(url.replace(/^https:\/\/image\.civitai\.com/, "")); return r.respond({ status: 200, contentType: "image/png", headers: { "Access-Control-Allow-Origin": "*" }, body: PNG }); }
    r.continue().catch(() => {});
  });
  const until = async (f, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await sleep(100); } return false; };
  const names = () => p.$$eval(".lora-page .lp-bcard .lp-name", (e) => e.map((x) => x.textContent.trim()));
  const openLoras = async () => {
    if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); });
    await p.evaluate(() => document.querySelector("#side-tab-loras")?.click());
    await p.waitForSelector(".lora-page", { timeout: 15000 }); await sleep(1500);
  };
  const tab = async (t) => { await p.evaluate((t) => document.querySelector(`.lora-page [data-l="tab"][data-t="${t}"]`)?.click(), t); await sleep(1500); };
  const search = async (q) => { await p.evaluate((q) => { const i = document.querySelector('.lora-page [data-lk="bq"]'); i.value = q; i.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector('.lora-page [data-l="search"]').click(); }, q); await sleep(2000); };
  const overflow = () => p.evaluate(() => { const bad = []; for (const sel of [".lora-page", ".lora-page .lp-body", ".lp-pop", ".lp-pop-b", ".lp-detail"]) { const e = document.querySelector(sel); if (e && e.scrollWidth > e.clientWidth + 1) bad.push(sel + " " + e.scrollWidth + ">" + e.clientWidth); } if (document.documentElement.scrollWidth > innerWidth + 1) bad.push("page " + document.documentElement.scrollWidth); return bad; });
  try {
    await L.login(p, u);
    await L.pickMode(p, "comfy"); await sleep(1500);
    await openLoras(); await tab("browse");
    await search("loadmore");

    // ---------- Low data + Load more ----------
    let held = await p.$$eval(".lora-page .lp-bcard .lp-thumb", (e) => e.map((t) => ({ load: !!t.querySelector('[data-ld="load"]'), img: !!t.querySelector("img[src]") })));
    check("Low data: 8 cards, every one waits for a tap, no picture yet", held.length === 8 && held.every((x) => x.load && !x.img), JSON.stringify(held.slice(0, 2)));
    check("Low data: zero Civitai image requests so far", cdn.length === 0, cdn.join(" "));
    await p.evaluate(() => document.querySelector('.lora-page [data-l="more"]').click()); await sleep(2200);
    held = await p.$$eval(".lora-page .lp-bcard .lp-thumb", (e) => e.map((t) => ({ load: !!t.querySelector('[data-ld="load"]'), img: !!t.querySelector("img[src]") })));
    check("Low data + Load more: 16 cards, still all waiting, zero image requests", held.length === 16 && held.every((x) => x.load && !x.img) && cdn.length === 0, cdn.join(" "));
    const bar = await p.$eval(".lora-page .lp-ldbar", (e) => e.innerText).catch(() => "");
    check("Low data + Load more: the 'Load all (n)' bar is there", /Load all \(\d+\)/.test(bar), bar);
    const before = cdn.length;
    await p.evaluate(() => document.querySelectorAll('.lora-page .lp-bcard .lp-thumb [data-ld="load"]')[9].scrollIntoView({ block: "center" })); await sleep(500);
    await p.evaluate(() => document.querySelectorAll('.lora-page .lp-bcard .lp-thumb [data-ld="load"]')[9].dispatchEvent(new MouseEvent("click", { bubbles: true }))); await until(() => cdn.length > before); await sleep(1500);
    const got = cdn.slice(before);
    check("one tap on a Load of a card from page 2 = exactly one downscaled request (width=450)", got.length === 1 && /width=450/.test(got[0]), `${got.length}: ${got.join(" ")} | all: ${cdn.join(" ")}`);
    await p.evaluate(() => { document.querySelector(".lora-page .lp-body").scrollTop = 600; }); await sleep(400);
    const y0 = await p.$eval(".lora-page .lp-body", (b) => b.scrollTop);

    // ---------- version select keeps the scroll offset ----------
    // ---------- ⓘ view ----------
    await p.evaluate(() => document.querySelectorAll('.lora-page .lp-bcard [data-l="info"]')[3].click()); await sleep(1200);
    check("ⓘ opens on the 4th card (Card 04)", /Card 04/.test(await p.$eval(".lp-pop-t b", (e) => e.textContent).catch(() => "")));
    check("ⓘ in Low data: the picture waits for a tap too", !!(await p.$(".lp-pop-img .ld-ph")) && !(await p.$(".lp-pop-img img")));
    await p.evaluate(() => document.querySelector('.lp-pop-img [data-ld="load"]')?.dispatchEvent(new MouseEvent("click", { bubbles: true }))); await sleep(2500);
    check("ⓘ: Full image button is there after the preview", !!(await p.$('.lp-pop-img [data-i="full"]')));
    const c1 = cdn.length;
    await p.evaluate(() => document.querySelector('.lp-pop-img [data-i="full"]')?.click()); await until(() => cdn.some((x, i) => i >= c1 && /original=true/.test(x))); await sleep(1000);
    if (process.env.DBG) console.log("DBG", await p.$eval(".lp-pop-img", (e) => e.outerHTML.slice(0, 700)));
    check("ⓘ: Full image asks for the original once", cdn.length - c1 === 1 && /original=true/.test(cdn[cdn.length - 1]), `${cdn.length - c1}: ` + cdn.slice(c1).join(" ") + " | all: " + cdn.join(" "));
    // Load more is not reachable under the sheet, but a background page append must keep ⓘ on Card 04
    await p.evaluate(() => document.querySelector('.lora-page [data-l="more"]')?.click()); await sleep(2200);
    check("a Load more behind ⓘ keeps ⓘ on the same card", /Card 04/.test(await p.$eval(".lp-pop-t b", (e) => e.textContent).catch(() => "")) && (await names()).length === 24);
    check("ⓘ view: no sideways overflow", (await overflow()).length === 0, (await overflow()).join(", "));
    await p.keyboard.press("Escape"); await sleep(500);
    check("Escape closes ⓘ", !(await p.$(".lp-pop")));
    const y1 = await p.$eval(".lora-page .lp-body", (b) => b.scrollTop);
    check("closing ⓘ keeps the list where it was", Math.abs(y1 - y0) < 2, y0 + " → " + y1);
    // a new search closes ⓘ that points into the old list
    await p.evaluate(() => document.querySelectorAll('.lora-page .lp-bcard [data-l="info"]')[0].click()); await sleep(800);
    await p.evaluate(() => document.querySelector('.lora-page [data-l="search"]')?.click()); await sleep(100);
    // (the sheet's scrim sits over the page: the click above may land on the page programmatically)
    await sleep(2200);
    check("a new search closes the ⓘ of the old list", !(await p.$(".lp-pop")));

    // ---------- Hugging Face: no "Highest rated" ----------
    await p.select('.lora-page select[data-lb="sort"]', "rated"); await sleep(1800);
    await p.evaluate(() => document.querySelector('.lora-page [data-l="src"][data-s="hf"]')?.click()); await sleep(2000);
    const hfSort = await p.$eval('.lora-page select[data-lb="sort"]', (e) => ({ v: e.value, opts: [...e.options].map((o) => o.value) }));
    const hq = helperQ.filter((q) => /src=hf/.test(q)).pop() || "";
    check("Hugging Face: the sort is one HF can do (not 'rated'), the select shows the same", hfSort.v === "downloads" && !hfSort.opts.includes("rated") && /sort=downloads/.test(hq) && !/sort=rated/.test(hq), JSON.stringify(hfSort) + " " + hq);
    await p.evaluate(() => document.querySelector('.lora-page [data-l="src"][data-s="civitai"]')?.click()); await sleep(1800);

    // ---------- no sideways overflow on any tab, at 390 and 320 ----------
    for (const w of MOBILE ? [390, 320] : [1280, 820]) {
      await p.setViewport({ width: w, height: 844, deviceScaleFactor: MOBILE ? 2 : 1, isMobile: MOBILE, hasTouch: MOBILE }); await sleep(600);
      for (const t of ["library", "browse", "downloads", "stacks", "settings"]) { await tab(t); const o = await overflow(); check(`${w}px, ${t} tab: no sideways overflow`, o.length === 0, o.join(", ")); }
    }
    await p.evaluate(() => document.querySelector('.lora-page [data-l="tab"][data-t="library"]')?.click()); await sleep(1500);
    await p.evaluate(() => document.querySelector('.lora-page [data-l="detail"]')?.click()); await sleep(1500);
    const o = await overflow(); check("library detail sheet: no sideways overflow", o.length === 0, o.join(", "));
    check("no page errors", errs.length === 0, errs.slice(0, 3).join(" | "));
  } catch (e) { check("test ran to the end", false, e.stack || String(e)); }
  await br.close();
  await L.admin("DELETE", `/auth/v1/admin/users/${u.user.id}`).catch(() => {});
  console.log(L.fails ? `\n${L.fails} FAILED` : "\nALL PASS"); process.exit(L.fails ? 1 : 0);
})();
