// Bug-pass sweep: click through every mode watching for console errors / native dialogs.
// node sweep.cjs mobile-slow|nostorage|nostorage-mobile|desktop   (SITE/HELPER env)
process.env.SITE ||= "http://localhost:8596/"; process.env.HELPER ||= "http://localhost:8990";
const L = require("./lib.cjs");
const MODE = process.argv[2] || "desktop";
const MOBILE = /mobile/.test(MODE), NOSTORE = /nostorage/.test(MODE), SLOW = /slow/.test(MODE);
const { check, sleep } = L;
(async () => {
  const br = await L.launch(); const errs = [], dialogs = [];
  const u = await L.newUser("sweep-" + MODE);
  const p = await L.open(br, MOBILE ? { width: 390, height: 844, mobile: true, errs, nullLS: NOSTORE } : { width: 1366, height: 860, errs, nullLS: NOSTORE });
  p.setDefaultTimeout(90000);
  p.on("dialog", async (d) => { dialogs.push(d.type() + ": " + d.message().slice(0, 80)); await d.dismiss().catch(() => {}); });
  p.on("console", (m) => { if (m.type() === "warning" || m.type() === "warn") errs.push("warn: " + m.text().slice(0, 200)); });
  if (NOSTORE) await p.evaluateOnNewDocument(() => {
    const thr = () => { throw new DOMException("The operation is insecure.", "SecurityError"); };
    Object.defineProperty(window, "indexedDB", { get: thr }); Object.defineProperty(window, "caches", { get: thr });
    try { Object.defineProperty(document, "cookie", { get: () => "", set: () => {} }); } catch {}
  });
  if (SLOW) { const c = await p.target().createCDPSession(); await c.send("Network.enable"); await c.send("Network.emulateNetworkConditions", { offline: false, latency: 400, downloadThroughput: 50000, uploadThroughput: 50000 }); }
  const t0 = Date.now();
  await p.goto(process.env.SITE, { waitUntil: "load", timeout: 120000 });
  await p.waitForSelector("#auth-email", { visible: true, timeout: 120000 });
  await p.type("#auth-email", u.email); await p.type("#auth-password", u.pw); await p.click("#auth-submit");
  await p.waitForSelector("#app-view:not(.hidden)", { timeout: 120000 }); await sleep(2500);
  console.log("signed in after", Date.now() - t0, "ms");
  const step = async (name, fn) => { const n = errs.length; try { await fn(); } catch (e) { errs.push(`step ${name} threw: ${e.message.split("\n")[0]}`); } console.log(`-- ${name}${errs.length > n ? "  NEW: " + errs.slice(n).join(" | ") : ""}`); };
  const side = async () => { if (MOBILE) { await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); }); await sleep(300); } };
  const closeSide = async () => { if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.remove("open"); document.querySelector("#scrim")?.classList.remove("open"); }); };
  await step("chat send", async () => { await p.send("hello there"); await p.waitIdle(120000); await sleep(1000); });
  await step("second chat + switch back", async () => { await side(); await p.click("#new-chat"); await sleep(800); await closeSide(); await p.send("second chat"); await p.waitIdle(120000); await side(); const items = await p.$$("#conv-list .conv"); if (items[1]) await items[1].click(); await sleep(2000); await closeSide(); });
  await step("settings open/close", async () => { await side(); await p.evaluate(() => document.querySelector("#open-settings").click()); await sleep(1500); await p.evaluate(() => document.querySelector("#settings-cancel")?.click()); await sleep(500); await closeSide(); });
  for (const m of ["agent", "comfy", "st", "chat", "comfy"]) await step("mode " + m, async () => { await L.pickMode(p, m); await sleep(m === "comfy" ? 6000 : 3000); });
  await step("comfy prompt", async () => { const has = await p.$("#input"); if (has) { await p.send("a red fox in snow"); await sleep(15000); } });
  await step("gallery", async () => { await side(); await p.evaluate(() => document.querySelector("#side-tab-gallery")?.click()); await sleep(4000); const t = await p.$("#gallery-list .gal-item, #gallery-list img, #gallery-list button"); if (t) { await t.click(); await sleep(2000); await p.keyboard.press("Escape"); await sleep(500); } await p.evaluate(() => document.querySelector("#side-tab-chats")?.click()); await closeSide(); });
  await step("lora page", async () => { await side(); await p.evaluate(() => document.querySelector("#side-tab-loras")?.click()); await p.waitForSelector(".lora-page", { timeout: 60000 }); await sleep(6000);
    for (const tab of await p.$$eval(".lp-tabs [data-l]", (els) => els.map((e) => e.dataset.t || e.dataset.tab || e.textContent.trim()))) { await p.evaluate((t) => [...document.querySelectorAll(".lp-tabs [data-l]")].find((e) => (e.dataset.t || e.dataset.tab || e.textContent.trim()) === t)?.click(), tab); await sleep(4000); }
    await p.evaluate(() => document.querySelector('.lora-page [data-l="close"]')?.click()); await sleep(500); await closeSide(); });
  await step("agent task", async () => { await L.pickMode(p, "agent"); await sleep(1500); await p.send("list files"); await sleep(15000); });
  await step("reload", async () => { await p.reload({ waitUntil: "load", timeout: 120000 }); await p.waitForSelector("#app-view:not(.hidden), #auth-view:not(.hidden)", { timeout: 120000 }); await sleep(5000); });
  await p.screenshot({ path: `/workspace/screens-lmweb/sweep-${MODE}.png` });
  const real = errs.filter((e) => !/^warn: (\[lazy\]|Auth init)/.test(e) || true);
  console.log("\nERRORS/WARNINGS (" + real.length + "):\n" + real.join("\n"));
  console.log("DIALOGS:", dialogs.join(" | ") || "none");
  check("no page errors", !errs.some((e) => /^pageerror|^console|threw/.test(e)));
  check("no native dialogs", dialogs.length === 0);
  await br.close(); process.exit(L.fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
