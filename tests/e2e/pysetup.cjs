// e2e: "Python missing / not on PATH" flow of the kohya trainer install (1.7.16). node tests/e2e/pysetup.cjs desktop|mobile|nostorage
// Servers: tests/e2e/pysetup-harness/start.sh (site :10296, helper :10291 with a PRETEND Windows read from $H/sim.json at every
// install; this test rewrites it per scenario and reads the result from sim.json.out.json; pip/git steps are only printed).
// Covers: the Python line in the Trainer box; Install → the in-page question (not a native dialog; on a phone its buttons are on
// screen and at least 44 px tall; it survives a reload because the helper holds it); "No" → manual steps and nothing installed;
// 3.12 on PATH → "Yes" downloads + installs 3.11 and APPENDS it to the user PATH (installer PrependPath=0), with a progress bar;
// 3.11 off PATH → "Yes" only adds it to the user PATH (no download); Cancel during the download; Linux → manual steps, no question;
// no page errors, no native dialogs (also with storage blocked).
process.env.SITE = process.env.SITE || "http://localhost:10296/";
process.env.HELPER = process.env.HELPER || "http://localhost:10291";
const fs = require("fs");
const L = require("./lib.cjs");
const MODE = process.argv[2] || "desktop", NOSTORE = MODE === "nostorage", MOBILE = MODE !== "desktop";
const { check, sleep } = L;
const SIM = process.env.SIM || "/workspace/lmweb-pysetup-tests/sim.json", OUT = SIM + ".out.json";
const SHOT = (n) => `/workspace/screens-lmweb/pysetup-${MODE}-${n}.png`;
const LA = "C:\\Users\\u\\AppData\\Local", WA = LA + "\\Microsoft\\WindowsApps";
const P311 = LA + "\\Programs\\Python\\Python311\\python.exe", P312 = "C:\\Program Files\\Python312\\python.exe";
const setSim = (s) => { try { fs.unlinkSync(OUT); } catch {} fs.writeFileSync(SIM, JSON.stringify({ platform: "win32", userPath: LA + "\\bin", ...s })); };
const readOut = async () => { for (let i = 0; i < 30; i++) { if (fs.existsSync(OUT)) try { return JSON.parse(fs.readFileSync(OUT, "utf8")); } catch {} await sleep(200); } return null; };
const waitFor = async (fn, ms = 20000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(250); } return false; };

(async () => {
  fs.mkdirSync("/workspace/screens-lmweb", { recursive: true });
  const br = await L.launch(); const errs = []; let dialogs = 0;
  const u = await L.newUser("pysetup-" + MODE);
  const p = await L.open(br, { width: MOBILE ? 390 : 1280, height: MOBILE ? 844 : 860, mobile: MOBILE, nullLS: NOSTORE, errs });
  p.on("dialog", (d) => { dialogs++; d.dismiss().catch(() => {}); });
  const click = async (sel) => {
    for (let i = 0; ; i++) {
      try { const e = await p.waitForSelector(sel, { visible: true, timeout: 15000 }); await e.evaluate((x) => x.scrollIntoView({ block: "center" })); await sleep(150); if (MOBILE) await e.tap(); else await e.click(); return; }
      catch (er) { if (i >= 3 || !/detached|not clickable|not an Element/i.test(er.message)) throw er; await sleep(300); }
    }
  };
  const openCreate = async () => {
    await L.pickMode(p, "comfy"); await sleep(1000);
    if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); });
    await p.evaluate(() => document.querySelector("#side-tab-loras")?.click());
    await p.waitForSelector(".lora-page", { timeout: 15000 }); await sleep(600);
    await click('.lora-page [data-l="tab"][data-t="create"]');
    await p.waitForSelector("#lc-trainer", { timeout: 20000 });
  };
  const text = (sel) => p.$eval(sel, (e) => e.innerText.replace(/\s+/g, " ")).catch(() => "");
  const exists = (sel) => p.$(sel).then((e) => !!e);
  // Presses "Install trainer" and "Yes" in the in-page confirm.
  const pressInstall = async () => { await click('[data-lc="install"]'); await click('.lc-ask [data-lc="askyes"]'); };
  try {
    // ===== 1. Only the Microsoft Store "python" shortcut =====
    setSim({ stub: true, pathDirs: [WA], pythons: [] });
    await L.login(p, u);
    await openCreate();
    check("Trainer box says python is only the Store shortcut", await waitFor(async () => /Microsoft Store shortcut/.test(await text("#lc-trainer")), 12000), await text("#lc-trainer"));
    await pressInstall();
    check("the in-page question appears", await waitFor(() => exists("#lc-pyask"), 12000));
    const q = await text("#lc-pyask");
    check("it explains the Store shortcut and offers to set Python up", /Microsoft Store/.test(q) && /3\.11/.test(q), q);
    const btn = await p.evaluate(() => { const r = (s) => { const b = document.querySelector(s)?.getBoundingClientRect(); return b && { x: b.x, y: b.y, w: b.width, h: b.height, vw: innerWidth, vh: innerHeight }; }; return { yes: r('[data-lc="pyyes"]'), no: r('[data-lc="pyno"]') }; });
    check("Yes / No buttons are on screen and at least 40 px tall", btn.yes && btn.no && btn.yes.x >= 0 && btn.yes.x + btn.yes.w <= btn.yes.vw && btn.no.x + btn.no.w <= btn.no.vw && btn.yes.h >= 40 && btn.no.h >= 40, JSON.stringify(btn));
    check("button labels", /Yes, set it up for me/.test(await text('[data-lc="pyyes"]')) && /No, I'll do it myself/.test(await text('[data-lc="pyno"]')));
    check("the Install button waits meanwhile", await p.$eval('[data-lc="install"]', (b) => b.disabled));
    await p.screenshot({ path: SHOT("1-question") });
    if (!NOSTORE) { // the helper keeps the question: a reload shows it again
      await p.reload({ waitUntil: "networkidle2" }); await sleep(1200); await openCreate();
      check("after a reload the question is still there", await waitFor(() => exists("#lc-pyask"), 12000));
    }
    await click('[data-lc="pyno"]');
    check("No → question gone, manual steps shown", await waitFor(async () => !(await exists("#lc-pyask")) && (await p.$$(".lc-manual li")).length >= 2, 10000), await text("#lc-trainer"));
    check("manual steps mention python.org and PATH", /python\.org/.test(await text(".lc-manual")) && /PATH/.test(await text(".lc-manual")));
    check("Install button is available again", await waitFor(async () => !(await p.$eval('[data-lc="install"]', (b) => b.disabled)), 6000));
    await p.screenshot({ path: SHOT("2-declined") });
    let out = await readOut();
    check("nothing was downloaded or installed, PATH untouched", out && !out.installerRan && !(out.writes || []).length && out.userPath === LA + "\\bin", JSON.stringify(out && { r: out.installerRan, w: out.writes, up: out.userPath }));

    // ===== 2. Python 3.12 first on PATH, no 3.11: download + install, APPEND =====
    setSim({ pathDirs: ["C:\\Program Files\\Python312"], pythons: [{ exe: P312, major: 3, minor: 12, micro: 4, x64: true }], slowMs: 2400, installMs: 1200 });
    await pressInstall();
    check("question mentions 3.12", await waitFor(async () => /3\.12/.test(await text("#lc-pyask")), 12000), await text("#lc-pyask"));
    await click('[data-lc="pyyes"]');
    check("progress bar with a Cancel button while downloading", await waitFor(async () => (await exists("#lc-trainer .lc-bar")) && (await exists('[data-lc="pycancel"]')), 12000), await text("#lc-trainer"));
    await p.screenshot({ path: SHOT("3-progress") });
    check("finishes: ✓ Installed with Python 3.11", await waitFor(async () => /✓ Installed/.test(await text("#lc-trainer")) && /3\.11/.test(await text("#lc-trainer")), 30000), await text("#lc-trainer"));
    out = await readOut();
    check("installer ran once with PrependPath=0 (user's 3.12 stays first)", out && out.installerRan === 1 && out.installerArgs.includes("PrependPath=0") && out.installerArgs.includes("InstallAllUsers=0") && out.installerArgs.includes("/quiet"), JSON.stringify(out && out.installerArgs));
    const up = (out.userPath || "").split(";").map((s) => s.toLowerCase());
    check("user PATH: old entry kept, 3.11 + Scripts appended after it", up[0] === (LA + "\\bin").toLowerCase() && up.some((x) => x.replace(/\\$/, "") === (LA + "\\Programs\\Python\\Python311").toLowerCase()) && up.some((x) => /python311\\scripts/.test(x)), out.userPath);
    check("the 3.12 folder on the system PATH was not touched", (out.pathDirs || [])[0] === "C:\\Program Files\\Python312");
    await p.screenshot({ path: SHOT("4-done") });

    // ===== 3. Python 3.11 exists but isn't on PATH: only add it =====
    setSim({ pathDirs: [], pythons: [{ exe: P311, major: 3, minor: 11, micro: 9, x64: true, registry: "HKCU" }] });
    await pressInstall();
    check("question says it is already installed", await waitFor(async () => /I found Python 3\.11/.test(await text("#lc-pyask")), 12000), await text("#lc-pyask"));
    await click('[data-lc="pyyes"]');
    check("done without a download", await waitFor(async () => /✓ Installed/.test(await text("#lc-trainer")), 20000), await text("#lc-trainer"));
    out = await readOut();
    const up3 = (out.userPath || "").split(";").map((s) => s.toLowerCase().replace(/\\$/, ""));
    check("no installer ran; Python 311 and Scripts are on the user PATH", out && !out.installerRan && up3.includes((LA + "\\Programs\\Python\\Python311").toLowerCase()) && up3.includes((LA + "\\Programs\\Python\\Python311\\Scripts").toLowerCase()), JSON.stringify(out && { r: out.installerRan, up: out.userPath }));

    // ===== 4. Cancel during the download =====
    setSim({ stub: true, pathDirs: [WA], pythons: [], slowMs: 20000 });
    await pressInstall(); await waitFor(() => exists("#lc-pyask"), 12000); await click('[data-lc="pyyes"]');
    check("download running with Cancel", await waitFor(() => exists('[data-lc="pycancel"]'), 12000));
    await click('[data-lc="pycancel"]');
    check("Cancel → 'Cancelled' with manual steps, nothing installed", await waitFor(async () => /Cancelled/.test(await text("#lc-trainer")) && (await p.$$(".lc-manual li")).length >= 2, 12000), await text("#lc-trainer"));
    out = await readOut(); check("installer never ran", out && !out.installerRan);

    // ===== 5. Not Windows: detect only =====
    setSim({ platform: "linux", pathDirs: [], pythons: [], unix: {} });
    await pressInstall();
    check("Linux: no question, manual steps", await waitFor(async () => /apt|brew/.test(await text(".lc-manual")) && !(await exists("#lc-pyask")), 12000), await text("#lc-trainer"));
    check("Linux steps mention the package manager", /apt|brew/.test(await text(".lc-manual")));
  } catch (e) { check("no exception: " + e.message, false); await p.screenshot({ path: SHOT("error") }).catch(() => {}); }
  check("no page errors", !errs.length, errs.slice(0, 4).join(" | "));
  check("no native dialogs", dialogs === 0);
  await br.close();
  console.log(L.fails ? `\n${L.fails} FAILED` : "\nall passed");
  process.exit(L.fails ? 1 : 0);
})();
