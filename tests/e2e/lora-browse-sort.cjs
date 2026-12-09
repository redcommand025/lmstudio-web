// e2e: LoRA Browse sorting and filters. node tests/e2e/lora-browse-sort.cjs mobile|desktop
// Servers: H=/workspace/lmweb-dl-tests R=<repo> tests/e2e/lora-download-harness/start.sh (mock Civitai/HF :9690 with LMW_MOCK_SORTTEST=1:
// 6 Civitai LoRAs with distinct downloads / rating / date, 3 per page; 4 HF repos, 2 per page via the Link cursor).
// Asserts: each sort option sends the right Civitai `sort` (and HF `sort`) value, the cards come back in that order, Load more keeps the
// order and uses the cursor, base-model filter is passed, an older (slower) answer can't overwrite a newer sort, the chosen sort survives a reload.
process.env.SITE = process.env.SITE || "http://localhost:9696/";
process.env.HELPER = process.env.HELPER || "http://localhost:9691";
const L = require("./lib.cjs");
const CIV = process.env.CIVITAI || "http://127.0.0.1:9690";
const MODE = process.argv[2] || "mobile";
const MOBILE = MODE !== "desktop";
const { check, sleep } = L;
const browseQ = () => fetch(CIV + "/__browse").then((r) => r.json()).then((j) => j.q);

(async () => {
  const br = await L.launch(); const errs = [];
  const u = await L.newUser("lorasort-" + MODE);
  const p = await L.open(br, { width: MOBILE ? 390 : 1280, height: MOBILE ? 844 : 800, mobile: MOBILE, errs });
  const names = () => p.$$eval(".lora-page .lp-bcard .lp-name", (e) => e.map((x) => x.textContent.trim()));
  const openLoras = async () => {
    if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); });
    await p.evaluate(() => document.querySelector("#side-tab-loras")?.click());
    await p.waitForSelector(".lora-page", { timeout: 15000 }); await sleep(1500);
  };
  const tab = async (t) => { await p.evaluate((t) => document.querySelector(`.lora-page [data-l="tab"][data-t="${t}"]`)?.click(), t); await sleep(1500); };
  const setSort = async (v) => { await p.select('.lora-page select[data-lb="sort"]', v); await sleep(1500); };
  const lastCiv = async () => (await browseQ()).filter((q) => /types=LORA/.test(q)).pop() || "";
  const lastHf = async () => (await browseQ()).filter((q) => /filter=lora/.test(q)).pop() || "";
  try {
    await L.login(p, u);
    await L.pickMode(p, "comfy"); await sleep(1500);
    await openLoras(); await tab("browse");
    const bq = async (q) => { await p.evaluate((q) => { const i = document.querySelector('.lora-page [data-lk="bq"]'); i.value = q; i.dispatchEvent(new Event("input", { bubbles: true })); }, q); await p.evaluate(() => document.querySelector('.lora-page [data-l="search"]')?.click()); await sleep(1800); };
    await bq("sorttest");

    // Civitai sorts
    const want = {
      downloads: { api: "Most Downloaded", order: ["Bravo", "Charlie", "Alpha"] },
      newest: { api: "Newest", order: ["Charlie", "Alpha", "Bravo"] },
      rated: { api: "Highest Rated", order: ["Charlie", "Alpha", "Bravo"] },
    };
    want.likes = { api: "Most Liked", order: ["Bravo", "Charlie", "Alpha"] };
    for (const k of ["downloads", "likes", "newest", "rated"]) {
      await setSort(k);
      const q = await lastCiv(), n = await names();
      check(`Civitai "${k}": API gets sort=${want[k].api}`, new URLSearchParams(q).get("sort") === want[k].api, q);
      check(`Civitai "${k}": cards in that order (${want[k].order.join(" > ")})`, JSON.stringify(n) === JSON.stringify(want[k].order), n.join(" > "));
      check(`Civitai "${k}": types=LORA and nsfw=false are passed`, /types=LORA/.test(q) && /nsfw=false/.test(q), q);
      check(`Civitai "${k}": period=AllTime is sent`, new URLSearchParams(q).get("period") === "AllTime", q);
    }
    // Load more keeps the order and sends the cursor
    await setSort("downloads");
    await p.evaluate(() => document.querySelector('.lora-page [data-l="more"]')?.click()); await sleep(1800);
    let n = await names();
    check("Load more: page 2 is appended below, shown cards keep their place", JSON.stringify(n) === JSON.stringify(["Bravo", "Charlie", "Alpha", "Delta", "Foxtrot", "Echo"]), n.join(" > "));
    check("Load more: the request carries the cursor", /cursor=c1/.test(await lastCiv()), await lastCiv());

    // base model filter
    await p.select('.lora-page select[data-lb="base"]', "Pony"); await sleep(1800);
    n = await names();
    check("base model Pony: API gets baseModels=Pony", new URLSearchParams(await lastCiv()).get("baseModels") === "Pony", await lastCiv());
    check("base model Pony: only Pony LoRAs, still in downloads order", JSON.stringify(n) === JSON.stringify(["Bravo", "Echo"]), n.join(" > "));
    await p.select('.lora-page select[data-lb="base"]', ""); await sleep(1500);

    // stale answer: make the old sort's answer slow, change sort twice quickly
    await p.setRequestInterception(true);
    let slowNext = false;
    p.on("request", (r) => {
      if (slowNext && /\/api\/loras\/browse/.test(r.url()) && /sort=newest/.test(r.url())) { slowNext = false; return setTimeout(() => r.continue().catch(() => {}), 4000); }
      r.continue().catch(() => {});
    });
    slowNext = true;
    await p.select('.lora-page select[data-lb="sort"]', "newest"); await sleep(300);
    await p.select('.lora-page select[data-lb="sort"]', "rated"); await sleep(6000);
    n = await names();
    check("a slow answer for the previous sort doesn't overwrite the newer sort", JSON.stringify(n) === JSON.stringify(["Charlie", "Alpha", "Bravo"]), n.join(" > "));
    await p.setRequestInterception(false).catch(() => {});

    // persisted sort across reload
    await setSort("downloads");
    await p.reload({ waitUntil: "networkidle2" }); await sleep(2500);
    await openLoras(); await tab("browse"); await sleep(1500);
    await bq("sorttest");
    const sel = await p.$eval('.lora-page select[data-lb="sort"]', (e) => e.value).catch(() => "");
    n = await names();
    check("after a reload the chosen sort (Most downloaded) is still selected", sel === "downloads", sel);
    check("…and the results are in that order", JSON.stringify(n) === JSON.stringify(["Bravo", "Charlie", "Alpha"]), n.join(" > "));

    // Hugging Face
    await p.evaluate(() => [...document.querySelectorAll('[data-l="src"][data-s="hf"]')].find((e) => e.offsetParent)?.click()); await sleep(2000);
    const hfWant = { downloads: ["h-bravo", "h-alpha"], likes: ["h-alpha", "h-bravo"], rated: ["h-alpha", "h-bravo"], newest: ["h-alpha", "h-bravo"] };
    const hfApi = { downloads: "downloads", likes: "likes", rated: "likes", newest: "lastModified" };
    for (const k of ["downloads", "likes", "newest"]) {
      await setSort(k);
      const q = await lastHf(); n = await names();
      check(`HF "${k}": API gets sort=${hfApi[k]}&direction=-1`, new URLSearchParams(q).get("sort") === hfApi[k] && /direction=-1/.test(q), q);
      check(`HF "${k}": cards in that order`, JSON.stringify(n) === JSON.stringify(hfWant[k]), n.join(" > "));
    }
    await setSort("downloads");
    await p.evaluate(() => document.querySelector('.lora-page [data-l="more"]')?.click()); await sleep(1800);
    n = await names();
    check("HF Load more: uses the Link cursor, page 2 appended without repeats", JSON.stringify(n) === JSON.stringify(["h-bravo", "h-alpha", "h-delta", "h-charlie"]) && /cursor=hc1/.test(await lastHf()), n.join(" > ") + " | " + (await lastHf()));
    check("no page errors", errs.length === 0, errs.join(" | ").slice(0, 300));
  } catch (e) { check("test ran to the end", false, e.stack || String(e)); }
  await br.close();
  await L.admin("DELETE", `/auth/v1/admin/users/${u.user.id}`).catch(() => {});
  console.log(L.fails ? `\n${L.fails} FAILED` : "\nALL PASS"); process.exit(L.fails ? 1 : 0);
})();
