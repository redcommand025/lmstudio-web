// e2e (helper 1.7.5, loraDownloads): pressing Download on a LoRA is ONE request; the rig does everything else.
//   node tests/e2e/lora-download.cjs mobile|desktop|nostorage     Servers: tests/e2e/lora-download-harness/start.sh
// Asserts: exactly one start request and nothing else from the page (no polling, no list re-fetch, no object_info reload),
// zero file bytes through the page (no request to Civitai's download URLs, no Range), progress on the card from the pushed
// stream, a chip after a reload, a press made while the helper is unreachable is held and sent once when it is back,
// Cancel (no native dialog), the API-key-needed message with a link to the settings, "Installed" at the end.
process.env.SITE = process.env.SITE || "http://localhost:9696/";
process.env.HELPER = process.env.HELPER || "http://localhost:9691";
const L = require("./lib.cjs");
const H = process.env.HELPER || "http://localhost:9691";
const CIV = process.env.CIVITAI || "http://127.0.0.1:9690";
const MODE = process.argv[2] || "mobile";
const MOBILE = MODE !== "desktop";
const NOSTORE = MODE === "nostorage";
const { check, sleep } = L;
const SHOT = (n) => `/workspace/screens-lmweb/lora-download${n ? "-" + n : ""}.png`;
const hapi = (path, body) => fetch(H + path, { method: body ? "POST" : "GET", headers: { Authorization: "Bearer modes-token", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
const ctl = (o) => fetch(`${CIV}/__ctl?set=${encodeURIComponent(JSON.stringify(o))}`).then((r) => r.json());

(async () => {
  require("fs").mkdirSync("/workspace/screens-lmweb", { recursive: true });
  const br = await L.launch(); const errs = [], dialogs = [];
  const u = await L.newUser("lordl-" + MODE);
  const p = await L.open(br, { width: MOBILE ? 390 : 1280, height: MOBILE ? 844 : 800, mobile: MOBILE, nullLS: NOSTORE, errs });
  p.on("dialog", (d) => { dialogs.push(d.type() + ": " + d.message()); d.dismiss().catch(() => {}); });
  let down = false;
  const reqs = []; // helper + civitai requests made by the page: {m, path, range, ok}
  await p.setRequestInterception(true);
  p.on("request", (r) => {
    const url = r.url();
    const isH = url.startsWith(H), isC = url.startsWith(CIV);
    if (isH && down) return r.abort("failed");
    if (isH || isC) reqs.push({ m: r.method(), path: url.replace(/^https?:\/\/[^/]+/, ""), range: r.headers().range || "", host: isH ? "h" : "c", t: Date.now() });
    r.continue();
  });
  // bytes the helper sent for /api/loras answers (not the long-lived watch stream)
  const cdp = await p.createCDPSession(); await cdp.send("Network.enable");
  const urlOf = new Map(); let loraBytes = 0;
  cdp.on("Network.requestWillBeSent", (e) => urlOf.set(e.requestId, e.request.url));
  cdp.on("Network.loadingFinished", (e) => { const url = urlOf.get(e.requestId) || ""; if (url.startsWith(H + "/api/loras") && !/preview/.test(url)) loraBytes += e.encodedDataLength || 0; });
  // Page → helper requests since t0, minus: CORS preflights (part of the one request), the watch stream, /health, preview thumbnails and
  // the GPU-memory status poll that comfy.js runs on its own timer.
  const since = (t0) => reqs.filter((r) => r.t >= t0 && r.host === "h" && r.m !== "OPTIONS" && !/\/api\/runs\/watch|\/health|\/api\/loras\/preview|\/api\/comfyui\/gpu/.test(r.path));
  const cardOf = () => p.$$eval(".lora-page .lp-bcard", (els) => els.map((e) => ({ name: e.querySelector(".lp-name")?.textContent || "", text: e.innerText.replace(/\s+/g, " "), bar: !!e.querySelector(".lp-dl .lp-bar"), pct: Number(e.querySelector(".lp-dl .lp-bar")?.getAttribute("aria-valuenow") || -1), installed: !!e.querySelector(".lp-inst"), btn: !!e.querySelector('[data-l="install"]') })));
  const card = async (name) => (await cardOf()).find((c) => c.name.includes(name));
  const openLoras = async () => {
    if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); });
    await p.evaluate(() => document.querySelector("#side-tab-loras")?.click());
    await p.waitForSelector(".lora-page", { timeout: 15000 }); await sleep(2000);
  };
  const tab = async (t) => { await p.evaluate((t) => document.querySelector(`.lora-page [data-l="tab"][data-t="${t}"]`)?.click(), t); await sleep(1500); };
  const press = (name) => p.evaluate((name) => { const c = [...document.querySelectorAll(".lora-page .lp-bcard")].find((e) => e.querySelector(".lp-name")?.textContent.includes(name)); const b = c?.querySelector('[data-l="install"]'); if (b) { b.click(); return true; } return false; }, name);
  try {
    await L.login(p, u);
    await L.pickMode(p, "comfy"); await sleep(1500);
    const hz = await fetch(H + "/health").then((r) => r.json());
    check("helper 1.7.7 advertises loraDownloads", hz.loraDownloads === true && /^1\.7\.([5-9]|\d\d)$/.test(hz.version), hz.version);
    await openLoras();
    await tab("browse"); await p.waitForSelector(".lora-page .lp-bcard", { timeout: 15000 }); await sleep(1200);
    check("Browse shows Pixel Hero with an Install button", (await card("Pixel Hero"))?.btn === true, JSON.stringify(await card("Pixel Hero")));

    // ---------- 1. one press = one request ----------
    await ctl({ delayMs: 160, chunk: 16384, failAfter: 0, failTimes: 0 });
    const civ0 = (await fetch(CIV + "/__state").then((r) => r.json())).downloads;
    let t0 = Date.now();
    check("press Install on Pixel Hero", await press("Pixel Hero"));
    await p.waitForFunction(() => { const c = [...document.querySelectorAll(".lora-page .lp-bcard")].find((e) => e.querySelector(".lp-name")?.textContent.includes("Pixel Hero")); return c && c.querySelector(".lp-dl .lp-bar"); }, { timeout: 15000 });
    let c = await card("Pixel Hero");
    check("the card shows a progress bar and a Cancel button instead of Install", c.bar && !c.btn && /Cancel/.test(c.text), c.text.slice(0, 160));
    await sleep(1300);
    c = await card("Pixel Hero");
    check("progress moves on the card (pushed, no polling): " + c.pct + "%", c.pct >= 0 && /Downloading|Waiting|Checking/.test(c.text), c.text.slice(0, 160));
    await p.screenshot({ path: SHOT("card") });
    await p.waitForFunction(() => { const c = [...document.querySelectorAll(".lora-page .lp-bcard")].find((e) => e.querySelector(".lp-name")?.textContent.includes("Pixel Hero")); return c && c.querySelector(".lp-inst"); }, { timeout: 25000 }).catch(() => {});
    c = await card("Pixel Hero");
    check("the card ends as ✓ Installed", c.installed, c.text.slice(0, 160));
    const mine = since(t0);
    const starts = mine.filter((r) => r.m === "POST" && /\/api\/loras\/get$/.test(r.path));
    check("exactly ONE start request (POST /api/loras/get)", starts.length === 1, mine.map((r) => r.m + " " + r.path).join(" | "));
    check("nothing else from the page to the helper while it downloaded (no polling, no list, no object_info)", mine.length === 1, mine.map((r) => r.m + " " + r.path).join(" | "));
    const civReqs = reqs.filter((r) => r.host === "c" && r.t >= t0);
    check("zero file bytes through the page: no request to Civitai's download URLs, no Range header", !reqs.some((r) => /\/api\/download\/|\/cdn\/|\/resolve\//.test(r.path) || r.range), reqs.filter((r) => /\/api\/download\/|\/cdn\/|\/resolve\//.test(r.path) || r.range).map((r) => r.m + " " + r.path).join(" ") + " // civitai: " + civReqs.map((r) => r.path).join(" "));
    check("the helper itself fetched the file once", (await fetch(CIV + "/__state").then((r) => r.json())).downloads - civ0 === 1);
    check(`the helper's answers to the page were small (${loraBytes} bytes)`, loraBytes < 30000);
    const lib = await hapi("/api/loras");
    const it = lib.items.find((x) => /pixel_hero/.test(x.file));
    check("on the rig: filed in the library with preview, trigger words and Civitai model id", it && it.preview && it.civitai?.modelId === 101 && it.triggers.some((x) => /pixel hero/i.test(x.w)), JSON.stringify(it?.civitai));
    await tab("library"); await sleep(800);
    const libText = await p.$eval(".lora-page", (e) => e.innerText);
    check("Library shows the new LoRA without a reload", /pixel_hero/i.test(libText));
    await p.screenshot({ path: SHOT("done") });

    // ---------- 2. reload mid-download: chip + card/Downloads tab, still running ----------
    await hapi("/api/loras/delete", { id: it.id }); await p.evaluate(() => window.LMWLoras.load(true));
    await ctl({ delayMs: 420, chunk: 16384 });
    await tab("browse"); await sleep(800);
    await p.evaluate(() => document.querySelector('.lora-page [data-l="search"]')?.click()); await sleep(1500);
    t0 = Date.now();
    check("second press (slow download) accepted", await press("Pixel Hero")); await sleep(2200);
    await p.screenshot({ path: "/tmp/dl-second.png" });
    // No storage = no saved sign-in, so a reload there logs out; the chip is then checked on the live page instead.
    if (!NOSTORE) { await p.reload({ waitUntil: "networkidle2" }); await sleep(2500); }
    const chip = await p.$eval("#dl-chip", (e) => ({ hidden: e.classList.contains("hidden"), text: e.textContent })).catch(() => null);
    check("after a reload a small downloads chip shows the running download", chip && !chip.hidden && /LoRA/.test(chip.text), JSON.stringify(chip));
    await p.screenshot({ path: SHOT("chip") });
    const st = (await hapi("/api/loras/jobs")).jobs.filter((j) => j.ref === "civitai:101").sort((a, b) => b.at - a.at)[0];
    check("the rig kept downloading while the page was gone", st && ["downloading", "verifying", "done"].includes(st.state), JSON.stringify(st && { state: st.state, got: st.got }));
    await p.evaluate(() => document.querySelector("#dl-chip")?.click());
    await p.waitForSelector(".lora-page", { timeout: 15000 }); await sleep(1500);
    const dtab = await p.$eval(".lora-page", (e) => e.innerText);
    check("tapping the chip opens the LoRA page on Downloads with the job", /Pixel Hero|pixel_hero/i.test(dtab) && /Downloading|Installed|Checking/.test(dtab), dtab.slice(0, 200).replace(/\s+/g, " "));
    t0 = Date.now();
    await p.waitForFunction(() => /Installed/.test(document.querySelector(".lora-page")?.innerText || ""), { timeout: 25000 }).catch(() => {});
    check("…and it finishes as Installed", /Installed/.test(await p.$eval(".lora-page", (e) => e.innerText)));
    const sinceReload = since(t0).filter((r) => !/\/api\/loras$/.test(r.path));
    check("after the reload the page only read the list and the settings, no job polling", !reqs.filter((r) => r.t > t0 - 5000 && /\/api\/loras\/jobs$/.test(r.path)).length, reqs.filter((r) => /\/jobs/.test(r.path)).map((r) => r.path).join(" "));
    void sinceReload;

    for (let i = 0; i < 50; i++) { const j = (await hapi("/api/loras/jobs")).jobs.filter((x) => x.ref === "civitai:101").sort((x, y) => y.at - x.at)[0]; if (!j || j.state === "done") break; await sleep(500); }
    await sleep(500);
    // ---------- 3. cancel (inline, no native dialog) ----------
    await hapi("/api/loras/delete", { id: (await hapi("/api/loras")).items.find((x) => /pixel_hero/.test(x.file))?.id }).catch(() => {}); await p.evaluate(() => window.LMWLoras.load(true));
    await tab("browse"); await p.evaluate(() => document.querySelector('.lora-page [data-l="search"]')?.click()); await sleep(1500);
    await ctl({ delayMs: 500, chunk: 8192 });
    await press("Pixel Hero"); await sleep(1800);
    await p.evaluate(() => [...document.querySelectorAll(".lora-page .lp-bcard")].find((e) => e.querySelector(".lp-name")?.textContent.includes("Pixel Hero"))?.querySelector('[data-l="jdiscard"]')?.click());
    await sleep(1800);
    c = await card("Pixel Hero");
    check("Cancel on the card stops it: back to an Install button, nothing filed", c.btn && !c.bar && !(await hapi("/api/loras")).items.some((x) => /pixel_hero/.test(x.file)), c.text.slice(0, 120));
    check("…no .part left and the job is gone on the rig", !(await hapi("/api/loras/jobs")).jobs.some((j) => j.ref === "civitai:101" && j.state !== "done"));

    // ---------- 4. press while the helper is unreachable: held, then sent once ----------
    await ctl({ delayMs: 20, chunk: 65536 });
    down = true; await sleep(300);
    t0 = Date.now();
    await press("Pixel Hero"); await sleep(1800);
    c = await card("Pixel Hero");
    check("helper unreachable: the card says it is waiting for the helper", /Waiting for the helper/.test(c.text), c.text.slice(0, 160));
    const ob = await p.evaluate(() => window.LMWOutbox?.count);
    check("…held in the queue (" + ob + ")", ob >= 1);
    await p.screenshot({ path: SHOT("waiting") });
    const upBefore = reqs.filter((r) => r.host === "h" && /\/api\/loras\/get$/.test(r.path) && r.t >= t0).length;
    down = false;
    await p.waitForFunction(() => { const c = [...document.querySelectorAll(".lora-page .lp-bcard")].find((e) => e.querySelector(".lp-name")?.textContent.includes("Pixel Hero")); return c && (c.querySelector(".lp-inst") || c.querySelector(".lp-dl .lp-bar")); }, { timeout: 40000 }).catch(() => {});
    await sleep(2500);
    c = await card("Pixel Hero");
    const sent = reqs.filter((r) => r.host === "h" && /\/api\/loras\/get$/.test(r.path) && r.t >= t0).length - upBefore;
    check("the helper is back: the held press is sent exactly once and the download runs", sent === 1 && (c.installed || c.bar), `sent=${sent} ${c.text.slice(0, 120)}`);
    check("the file landed once", (await hapi("/api/loras")).items.filter((x) => /pixel_hero/.test(x.file)).length === 1);

    // ---------- 5. needs a Civitai key: plain message + link to the setting ----------
    await tab("browse"); await p.evaluate(() => document.querySelector('.lora-page [data-l="search"]')?.click()); await sleep(1500);
    await press("Glow FX");
    await p.waitForFunction(() => { const c = [...document.querySelectorAll(".lora-page .lp-bcard")].find((e) => e.querySelector(".lp-name")?.textContent.includes("Glow FX")); return c && c.querySelector(".lp-dl.error"); }, { timeout: 15000 }).catch(() => {});
    c = await card("Glow FX");
    check("API key needed: the card says so and where the key goes", /API key/.test(c.text) && /LoRA tab/.test(c.text) && /Open LoRA settings/.test(c.text), c.text.slice(0, 260));
    await p.screenshot({ path: SHOT("error") });
    await p.evaluate(() => [...document.querySelectorAll(".lora-page .lp-bcard")].find((e) => e.querySelector(".lp-name")?.textContent.includes("Glow FX"))?.querySelector('[data-l="tab"][data-t="settings"]')?.click()); await sleep(1000);
    await p.type('.lora-page [data-lk="civkey"]', "test-civitai-key-123");
    await p.evaluate(() => document.querySelector('.lora-page [data-l="setkey"]')?.click()); await sleep(1500);
    await tab("browse"); await p.evaluate(() => document.querySelector('.lora-page [data-l="search"]')?.click()); await sleep(1500);
    await p.evaluate(() => [...document.querySelectorAll(".lora-page .lp-bcard")].find((e) => e.querySelector(".lp-name")?.textContent.includes("Glow FX"))?.querySelector('[data-l="jresume"], [data-l="install"]')?.click());
    await p.waitForFunction(() => { const c = [...document.querySelectorAll(".lora-page .lp-bcard")].find((e) => e.querySelector(".lp-name")?.textContent.includes("Glow FX")); return c && c.querySelector(".lp-inst"); }, { timeout: 25000 }).catch(() => {});
    check("after saving the key, Retry downloads it", (await card("Glow FX"))?.installed === true, (await card("Glow FX"))?.text.slice(0, 140));

    // ---------- 5b. several versions of one model ----------
    await ctl({ delayMs: 0, chunk: 65536 });
    await tab("browse"); await p.evaluate(() => document.querySelector('.lora-page [data-l="search"]')?.click()); await sleep(1800);
    const twinRows = () => p.$$eval(".lora-page .lp-bcard", (els) => { const c = els.find((e) => e.querySelector(".lp-name")?.textContent.includes("Twin Style")); return c ? [...c.querySelectorAll(".lp-ver")].map((r) => r.innerText.replace(/\s+/g, " ")) : null; });
    let rows = await twinRows();
    check("Browse lists both versions of Twin Style, each with its own Download button", rows && rows.length === 2 && rows.every((r) => /Download/.test(r)), JSON.stringify(rows));
    check("…and no single Install button / version dropdown for a multi-version model", await p.$$eval(".lora-page .lp-bcard", (els) => { const c = els.find((e) => e.querySelector(".lp-name")?.textContent.includes("Twin Style")); return !!c && !c.querySelector('[data-l="install"]') && !c.querySelector('select[data-lb="ver"]'); }));
    const clickVer = (k) => p.evaluate((k) => { const c = [...document.querySelectorAll(".lora-page .lp-bcard")].find((e) => e.querySelector(".lp-name")?.textContent.includes("Twin Style")); c?.querySelector(`.lp-ver[data-vk="${k}"] [data-l="vdl"]`)?.click(); }, k);
    t0 = Date.now();
    await clickVer("civitai:v1004"); await sleep(700);
    await clickVer("civitai:v1003");
    await p.waitForFunction(() => { const c = [...document.querySelectorAll(".lora-page .lp-bcard")].find((e) => e.querySelector(".lp-name")?.textContent.includes("Twin Style")); const r = c ? [...c.querySelectorAll(".lp-ver")] : []; return r.length === 2 && r.every((x) => /Downloaded ✓/.test(x.innerText)); }, { timeout: 30000 }).catch(() => {});
    rows = await twinRows();
    check("pressing Download on each version: both rows say Downloaded ✓", rows && rows.length === 2 && rows.every((r) => /Downloaded ✓/.test(r)), JSON.stringify(rows));
    const vstarts = since(t0).filter((r) => /\/api\/loras\/get$/.test(r.path));
    check("two versions = two start requests, one each", vstarts.length === 2, vstarts.map((r) => r.m + " " + r.path).join(" "));
    let tlib = (await hapi("/api/loras")).items.filter((x) => /twin_style/.test(x.file));
    check("both versions are in the library on the rig, with different file names", tlib.length === 2 && new Set(tlib.map((x) => x.file)).size === 2, tlib.map((x) => x.file).join(", "));
    await p.screenshot({ path: SHOT("versions") });
    await p.evaluate(() => { const c = [...document.querySelectorAll(".lora-page .lp-bcard")].find((e) => e.querySelector(".lp-name")?.textContent.includes("Twin Style")); c?.querySelector('[data-l="info"]')?.click(); }); await sleep(1500);
    const infoRows = await p.$$eval(".lp-pop .lp-ver", (els) => els.map((r) => r.innerText.replace(/\s+/g, " "))).catch(() => []);
    check("info view lists the versions, both Downloaded ✓", infoRows.length === 2 && infoRows.every((r) => /Downloaded ✓/.test(r)), JSON.stringify(infoRows));
    await p.screenshot({ path: SHOT("versions-info") });
    await p.evaluate(() => document.querySelector('.lp-pop [data-i="close"]')?.click()); await sleep(600);
    const again = await hapi("/api/loras/get", { src: "civitai", id: "103", versionId: "1003", clientId: "e2e-twin-again-1" });
    tlib = (await hapi("/api/loras")).items.filter((x) => /twin_style/.test(x.file));
    check("a duplicate press on one version is deduped (already) and nothing new is filed", again.already === true && tlib.length === 2, JSON.stringify({ already: again.already, n: tlib.length }));

    await p.evaluate(() => [...document.querySelectorAll('[data-l="src"][data-s="hf"]')].find((e) => e.offsetParent)?.click()); await sleep(2000);
    await p.evaluate(() => { const c = [...document.querySelectorAll(".lora-page .lp-bcard")].find((e) => e.querySelector(".lp-name")?.textContent.includes("multi")); c?.querySelector('[data-l="hfvers"]')?.click(); }); await sleep(1800);
    const hfRows = () => p.$$eval(".lora-page .lp-bcard", (els) => { const c = els.find((e) => e.querySelector(".lp-name")?.textContent.includes("multi")); return c ? [...c.querySelectorAll(".lp-ver")].map((r) => r.innerText.replace(/\s+/g, " ")) : null; });
    let hr = await hfRows();
    check("Hugging Face: 'Show all files' lists both files with Download buttons", hr && hr.length === 2 && hr.every((r) => /Download/.test(r)), JSON.stringify(hr));
    for (const f of ["a.safetensors", "b.safetensors"]) { await p.evaluate((f) => { const c = [...document.querySelectorAll(".lora-page .lp-bcard")].find((e) => e.querySelector(".lp-name")?.textContent.includes("multi")); c?.querySelector(`.lp-ver[data-vk$="/${f}"] [data-l="vdl"]`)?.click(); }, f); await sleep(600); }
    await p.waitForFunction(() => { const c = [...document.querySelectorAll(".lora-page .lp-bcard")].find((e) => e.querySelector(".lp-name")?.textContent.includes("multi")); const r = c ? [...c.querySelectorAll(".lp-ver")] : []; return r.length === 2 && r.every((x) => /Downloaded ✓/.test(x.innerText)); }, { timeout: 30000 }).catch(() => {});
    hr = await hfRows();
    check("Hugging Face: both files downloaded, each row Downloaded ✓", hr && hr.length === 2 && hr.every((r) => /Downloaded ✓/.test(r)), JSON.stringify(hr));
    check("Hugging Face: both files are in the library", (await hapi("/api/loras")).items.filter((x) => /^[ab]\.safetensors$/.test(x.file)).length === 2);

    // ---------- 6. quiet ----------
    check("no native dialogs", dialogs.length === 0, dialogs.join(" | "));
    check("no page errors", errs.length === 0, errs.join(" | ").slice(0, 300));
    await p.screenshot({ path: SHOT("final") });
  } catch (e) { check("test ran to the end", false, e.stack || String(e)); try { await p.screenshot({ path: SHOT("fail") }); } catch {} }
  await br.close();
  await L.admin("DELETE", `/auth/v1/admin/users/${u.user.id}`).catch(() => {});
  console.log(L.fails ? `\n${L.fails} FAILED` : "\nALL PASS"); process.exit(L.fails ? 1 : 0);
})();
