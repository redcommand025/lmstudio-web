// e2e: LoRA → Create (1.7.14). node tests/e2e/lora-create.cjs mobile|desktop|nostorage
// Servers: tests/e2e/lora-create-harness/start.sh (site :9896, helper :9891, mock e621/Rule34 :9890, fake trainer).
// Covers: the tab loads on demand, recommended size follows the checkpoint, LoRA ⚙ → Banned tags (locked list from
// banned-tags.txt + GitHub link, own tags saved to the account and sent to the helper), Rule34 key, Gather (a banned
// post is never downloaded), live progress, Review (downscaled previews; Data saver on mobile: nothing loads before a
// tap), reject + caption edit, Train through the in-page confirm (no native dialogs), training progress, the finished
// LoRA in the library. Screenshots: /workspace/screens-lmweb/create-lora-<mode>-*.png
process.env.SITE = process.env.SITE || "http://localhost:9896/";
process.env.HELPER = process.env.HELPER || "http://localhost:9891";
const L = require("./lib.cjs");
const BOORU = process.env.BOORU || "http://127.0.0.1:9890";
const MODE = process.argv[2] || "mobile", NOSTORE = MODE === "nostorage", MOBILE = MODE !== "desktop";
const { check, sleep, admin } = L;
const SHOT = (n) => `/workspace/screens-lmweb/create-lora-${MODE}-${n}.png`;
const stats = () => fetch(BOORU + "/__stats").then((r) => r.json());

(async () => {
  const br = await L.launch(); const errs = []; let dialogs = 0;
  const u = await L.newUser("lcreate-" + MODE);
  const p = await L.open(br, { width: MOBILE ? 390 : 1280, height: MOBILE ? 844 : 860, mobile: MOBILE, nullLS: NOSTORE, errs });
  p.on("dialog", (d) => { dialogs++; d.dismiss().catch(() => {}); });
  const imgReqs = [];
  p.on("request", (r) => { if (/\/api\/loras\/create\/jobs\/[a-z0-9]+\/img\//.test(r.url()) && r.method() === "GET") imgReqs.push(r.url()); });
  // The pane repaints when the helper pushes a change, so an element can be replaced between finding and tapping it: retry.
  const click = async (sel) => {
    for (let i = 0; ; i++) {
      try { const e = await p.waitForSelector(sel, { visible: true, timeout: 15000 }); await e.evaluate((x) => x.scrollIntoView({ block: "center" })); await sleep(150); if (MOBILE) await e.tap(); else await e.click(); return; }
      catch (er) { if (i >= 3 || !/detached|not clickable|not an Element/i.test(er.message)) throw er; await sleep(300); }
    }
  };
  const setVal = (sel, v) => p.evaluate((sel, v) => { const e = document.querySelector(sel); e.value = v; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); }, sel, v);
  const jobState = () => p.$eval(".lc-job", (e) => e.dataset.state).catch(() => "");
  const shotBody = async (n) => { await p.screenshot({ path: SHOT(n) }); };
  try {
    await fetch(BOORU + "/__reset");
    await L.login(p, u);
    await L.pickMode(p, "comfy"); await sleep(1200);
    if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); });
    await p.evaluate(() => document.querySelector("#side-tab-loras")?.click());
    await p.waitForSelector(".lora-page", { timeout: 15000 }); await sleep(800);
    check("no Create LoRA code before the tab opens", !(await p.evaluate(() => !!window.LMWLoraCreate)));
    await click('.lora-page [data-l="tab"][data-t="create"]');
    await p.waitForSelector('.lc-form [data-lk="lc-tags"]', { timeout: 20000 });
    check("Create tab loads its script on demand", await p.evaluate(() => !!window.LMWLoraCreate && !!window.LMWDatasetCore));
    await p.waitForFunction(() => document.querySelectorAll('[data-lk="lc-ckpt"] option').length >= 2, { timeout: 10000 });
    await setVal('[data-lk="lc-ckpt"]', "ponyDiffusionV6XL.safetensors"); await sleep(500);
    let sz = await p.$eval('[data-lk="lc-size"]', (s) => ({ v: s.value, star: [...s.options].find((o) => /recommended/.test(o.textContent))?.value }));
    check("Pony checkpoint → 1024 recommended and picked", sz.v === "1024" && sz.star === "1024", JSON.stringify(sz));
    await setVal('[data-lk="lc-ckpt"]', "dreamshaper_8.safetensors"); await sleep(500);
    sz = await p.$eval('[data-lk="lc-size"]', (s) => ({ v: s.value, star: [...s.options].find((o) => /recommended/.test(o.textContent))?.value }));
    check("SD 1.5 checkpoint → 512 recommended and picked", sz.v === "512" && sz.star === "512", JSON.stringify(sz));
    const ph = await p.$eval('[data-lk="lc-adv-rank"]', (e) => e.placeholder).catch(() => "");
    check("Advanced shows the recommended values as placeholders (SD 1.5 rank 32)", ph === "32", ph);
    await shotBody("1-form");

    // ---------- ⚙ → Banned tags ----------
    await click('.lora-page [data-l="tab"][data-t="settings"]');
    await p.waitForSelector(".lc-banned .lc-lock", { timeout: 15000 });
    const ban = await p.evaluate(() => ({ groups: [...document.querySelectorAll(".lc-banned .lc-lock summary")].map((s) => s.textContent), link: document.querySelector('.lc-banned a[href*="github.com"]')?.href || "", chips: [...document.querySelectorAll(".lc-banned .lc-chip.lock")].map((c) => c.textContent) }));
    check("locked list comes from banned-tags.txt, grouped", ban.groups.some((g) => /minors/.test(g)) && ban.groups.some((g) => /real people/.test(g)) && ban.chips.includes("loli") && ban.chips.includes("photo_(medium)"), ban.groups.join(" | "));
    check("links to banned-tags.txt on GitHub", ban.link === "https://github.com/redcommand025/lmstudio-web/blob/main/banned-tags.txt", ban.link);
    check("locked tags have no remove button", !(await p.$(".lc-chip.lock button")));
    await p.$eval('[data-lk="lc-bannew"]', (e) => e.scrollIntoView({ block: "center" }));
    await p.type('[data-lk="lc-bannew"]', "User_Banned_Tag");
    await click('[data-lc="bunadd"]'); await sleep(400);
    check("own banned tag added (normalised)", await p.evaluate(() => [...document.querySelectorAll(".lc-banned .lc-chip:not(.lock)")].some((c) => c.textContent.includes("user_banned_tag"))));
    await sleep(1500);
    const [, rows] = await admin("GET", `/rest/v1/user_settings?user_id=eq.${u.user.id}&select=comfy_prefs`);
    check("own banned tags saved to the account", JSON.stringify(rows?.[0]?.comfy_prefs?.loraCreate?.userBanned || []).includes("user_banned_tag"));
    const hb = await fetch(process.env.HELPER + "/api/loras/create/banned", { headers: { Authorization: "Bearer modes-token" } }).then((r) => r.json());
    check("…and on the helper", (hb.user || []).includes("user_banned_tag"));
    await shotBody("2-banned-tags");

    // ---------- Rule34 key + Gather ----------
    await click('.lora-page [data-l="tab"][data-t="create"]');
    await p.waitForSelector('[data-lk="lc-r34key"]');
    await p.type('[data-lk="lc-r34key"]', "K".repeat(128)); await p.type('[data-lk="lc-r34user"]', "1234567");
    await click('[data-lc="saver34"]');
    await p.waitForFunction(() => /key saved/.test(document.querySelector(".lc-sites")?.textContent || ""), { timeout: 10000 });
    check("Rule34 key saved (shown as saved, not echoed)", !(await p.evaluate(() => document.body.innerHTML.includes("KKKKKKKK"))));
    await p.type('[data-lk="lc-tags"]', "testchar"); await p.type('[data-lk="lc-trigger"]', "tchar");
    await setVal('[data-lk="lc-count"]', "20"); await setVal('[data-lk="lc-minScore"]', "200"); await setVal('[data-lk="lc-exclude"]', "excludeme");
    await click('[data-lc="start"]');
    await p.waitForSelector(".lc-job", { timeout: 15000 });
    const sawGather = await p.waitForFunction(() => document.querySelector(".lc-job")?.dataset.state === "gathering" && /of 20 pictures/.test(document.querySelector(".lc-job")?.textContent || ""), { timeout: 8000 }).then(() => true).catch(() => false);
    check("job card shows gathering progress (x of 20)", sawGather);
    if (sawGather) await shotBody("3-gathering");
    await p.waitForFunction(() => document.querySelector(".lc-job")?.dataset.state === "review", { timeout: 60000 });
    const card = await p.$eval(".lc-job", (e) => e.innerText);
    check("gathering ends ready to review, with what was skipped", /Ready to review/.test(card) && /\d+ banned/.test(card) && /animated/.test(card), card.replace(/\s+/g, " ").slice(0, 200));
    const s1 = await stats();
    const bad = new Set(s1.bad.filter((b) => b.why !== "file").map((b) => b.md5));   // "file" = a tag only the helper test adds to banned-tags.txt
    check("no banned / user-banned / animated / excluded post downloaded", s1.imgHits.length > 0 && !s1.imgHits.some((h) => bad.has(h.md5)), `${s1.imgHits.length} images fetched`);
    check("all fetched as the 480×640 sample (smallest that fits 512)", s1.imgHits.every((h) => h.kind === "sample"));
    check("the search carried the score filter and the order", s1.queries.some((q) => /score:>200/.test(q.q) && /order:score/.test(q.q)));

    // ---------- Review ----------
    if (MOBILE) {
      await p.evaluate(() => { const s = document.querySelector("#set-datasaver"); if (s) { s.value = "on"; s.dispatchEvent(new Event("change", { bubbles: true })); } });
      await sleep(800);
    }
    const r0 = imgReqs.length;
    await click('.lc-job [data-lc="review"]');
    await p.waitForSelector(".lc-tile", { timeout: 20000 }); await sleep(1200);
    const tiles = await p.$$eval(".lc-tile", (t) => t.length);
    check("Review grid lists the pictures", tiles >= 10, String(tiles));
    const caps = await p.$$eval(".lc-tile textarea", (t) => t.map((x) => x.value));
    check("captions start with the trigger word and leave out meta/artist tags", caps.every((c) => c.startsWith("tchar")) && !caps.some((c) => /some artist|hi res|2024|testchar/.test(c)), caps[0]);
    if (MOBILE) {
      check("Data saver: no picture requested before a tap", imgReqs.length === r0, String(imgReqs.length - r0));
      await shotBody("4-review-datasaver");
      await click(".lc-tile .ld-btn"); await sleep(1500);
      check("one tap loads exactly one downscaled preview", imgReqs.length - r0 === 1 && /\?w=256/.test(imgReqs.at(-1)), imgReqs.slice(r0).join(" "));
      await click('[data-lc="ldall"]'); await sleep(2500);
      await p.evaluate(() => { const s = document.querySelector("#set-datasaver"); if (s) { s.value = "off"; s.dispatchEvent(new Event("change", { bubbles: true })); } });
    } else {
      await p.waitForFunction(() => [...document.querySelectorAll(".lc-tile .lc-img img")].length >= 4, { timeout: 15000 }).catch(() => {});
      check("previews load as downscaled images (?w=256)", imgReqs.length > r0 && imgReqs.slice(r0).every((x) => /\?w=256/.test(x)));
    }
    await p.waitForFunction(() => [...document.querySelectorAll(".lc-tile .lc-img img")].some((i) => i.complete && i.naturalWidth > 0), { timeout: 15000 }).catch(() => {});
    check("previews decode in the page", await p.evaluate(() => [...document.querySelectorAll(".lc-tile .lc-img img")].some((i) => i.naturalWidth > 0)));
    await click('.lc-tile:nth-child(2) [data-lc="rej"]'); await sleep(600);
    check("✕ leaves a picture out", await p.$eval(".lc-tile:nth-child(2)", (e) => e.classList.contains("rej")));
    await p.evaluate(() => { const t = document.querySelector(".lc-tile:nth-child(1) textarea"); t.value = "tchar, edited by test"; t.dispatchEvent(new Event("change", { bubbles: true })); });
    await sleep(1200);
    await shotBody("5-review");
    await click('.lc-rev-h [data-lc="train"]');
    await p.waitForSelector(".lc-ask", { timeout: 5000 });
    check("Train asks in the page (no native dialog)", dialogs === 0 && /free the GPU/.test(await p.$eval(".lc-ask", (e) => e.textContent)));
    await shotBody("6-train-confirm");
    await click('[data-lc="askyes"]');
    const sawTrain = await p.waitForFunction(() => document.querySelector(".lc-job")?.dataset.state === "training" && /Step \d+ of/.test(document.querySelector(".lc-job")?.textContent || ""), { timeout: 30000 }).then(() => true).catch(() => false);
    check("live training progress (step / loss)", sawTrain);
    if (sawTrain) await shotBody("7-training");
    await p.waitForFunction(() => document.querySelector(".lc-job")?.dataset.state === "done", { timeout: 60000 });
    const done = await p.$eval(".lc-job", (e) => e.innerText);
    check("done: added to the library with its trigger word", /Added to your library/.test(done) && /tchar/.test(done), done.replace(/\s+/g, " ").slice(0, 160));
    const tr = JSON.parse(require("fs").readFileSync("/workspace/lmweb-createlora-tests/trainer.json", "utf8"));
    check("trainer got the kept pictures only, with captions, at 512", tr.images === tiles - 1 && tr.captions === tr.images && tr.opt.resolution === "512,512", `${tr.images} images`);
    check("the decrypted folder is gone", !require("fs").existsSync(tr.dataDir));
    await shotBody("8-done");
    await click('.lc-job [data-lc="showlib"]');
    await p.waitForFunction(() => [...document.querySelectorAll(".lora-page .lp-name, .lora-page .lp-card")].some((e) => /lmw_tchar/.test(e.textContent)), { timeout: 20000 }).catch(() => {});
    check("the new LoRA shows in the Library", await p.evaluate(() => [...document.querySelectorAll(".lora-page .lp-card, .lora-page .lp-row, .lora-page [data-id]")].some((e) => /lmw_tchar/.test(e.textContent))));
    await shotBody("9-library");
    // reload: the job is still listed (kept on the PC, the form in the account)
    if (!NOSTORE) {
      await p.reload({ waitUntil: "networkidle2" }); await sleep(1500);
      await L.pickMode(p, "comfy").catch(() => {}); await sleep(800);
      if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); });
      await p.evaluate(() => document.querySelector("#side-tab-loras")?.click()); await p.waitForSelector(".lora-page", { timeout: 15000 });
      await click('.lora-page [data-l="tab"][data-t="create"]'); await p.waitForSelector(".lc-job", { timeout: 20000 });
      check("after a reload: the job and the form are back", (await jobState()) === "done" && (await p.$eval('[data-lk="lc-tags"]', (e) => e.value)) === "testchar");
    }
    // delete via the in-page dialog
    if (NOSTORE) { await click('.lora-page [data-l="tab"][data-t="create"]'); await p.waitForSelector(".lc-job", { timeout: 20000 }); }
    const nJobs = await p.$$eval(".lc-job", (e) => e.length);
    await click('.lc-job [data-lc="del"]'); await p.waitForSelector(".lc-ask"); await click('[data-lc="askyes"]');
    await p.waitForFunction((n) => document.querySelectorAll(".lc-job").length === n - 1, { timeout: 10000 }, nJobs).catch(() => {});
    check("Delete through the in-page dialog", (await p.$$eval(".lc-job", (e) => e.length)) === nJobs - 1 && dialogs === 0);
  } catch (e) { check("no exception: " + e.message, false); await p.screenshot({ path: SHOT("error") }).catch(() => {}); }
  check("no page errors", !errs.length, errs.slice(0, 4).join(" | "));
  check("no native dialogs", dialogs === 0);
  await br.close();
  console.log(L.fails ? `\n${L.fails} FAILED` : "\nall passed");
  process.exit(L.fails ? 1 : 0);
})();
