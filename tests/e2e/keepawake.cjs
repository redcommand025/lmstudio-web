// e2e: "Keep PC awake while working" (1.7.15). node tests/e2e/keepawake.cjs desktop|mobile|nostorage
// Servers: tests/e2e/keepawake-harness/start.sh (site :10196, helper :10191 that pretends to be Windows and "starts PowerShell"
// = agent-server/test/fake-powershell.mjs, which logs to /workspace/lmweb-keepawake-tests/ps.log; grace 4 s; mock ComfyUI :10189).
// Covers: the Settings checkbox is on by default, a slow ComfyUI prompt makes the helper hold (one fake PowerShell, the pill says
// "Keeping PC awake: generating an image"), the hold is let go after the prompt ends + grace, turning the setting off is saved to
// the account (agent_prefs.keepAwake) and sent to the helper (no new PowerShell for the next prompt, no pill), turning it back on
// holds again, and no page errors / native dialogs (also with storage blocked).
process.env.SITE = process.env.SITE || "http://localhost:10196/";
process.env.HELPER = process.env.HELPER || "http://localhost:10191";
const fs = require("fs");
const L = require("./lib.cjs");
const MODE = process.argv[2] || "desktop", NOSTORE = MODE === "nostorage", MOBILE = MODE === "mobile";
const { check, sleep, admin } = L;
const PSLOG = process.env.PSLOG || "/workspace/lmweb-keepawake-tests/ps.log";
const TOKEN = "modes-token", H = process.env.HELPER;
const SHOT = (n) => `/workspace/screens-lmweb/keepawake-${MODE}-${n}.png`;
const starts = () => (fs.existsSync(PSLOG) ? fs.readFileSync(PSLOG, "utf8").split("\n").filter((l) => l.startsWith("start")).length : 0);
const stops = () => (fs.existsSync(PSLOG) ? fs.readFileSync(PSLOG, "utf8").split("\n").filter((l) => l.startsWith("stop")).length : 0);
const status = () => fetch(H + "/api/keepawake", { headers: { Authorization: "Bearer " + TOKEN } }).then((r) => r.json());
// A slow ComfyUI prompt through the helper's proxy (the mock takes 450 ms a step for "slow").
const slowPrompt = async (steps = 12) => (await fetch(H + "/comfyui/prompt", { method: "POST", headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ client_id: "ka-test", prompt: { 1: { class_type: "CLIPTextEncode", inputs: { text: "slow" } }, 2: { class_type: "KSampler", inputs: { steps } } } }) })).json();
const waitFor = async (fn, ms = 20000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(300); } return false; };

(async () => {
  fs.mkdirSync("/workspace/screens-lmweb", { recursive: true });
  const br = await L.launch(); const errs = []; let dialogs = 0;
  const u = await L.newUser("keepawake-" + MODE);
  const p = await L.open(br, { width: MOBILE ? 390 : 1280, height: MOBILE ? 844 : 860, mobile: MOBILE, nullLS: NOSTORE, errs });
  p.on("dialog", (d) => { dialogs++; d.dismiss().catch(() => {}); });
  const pill = () => p.evaluate(() => { const e = document.querySelector("#ka-pill"); return e && !e.classList.contains("hidden") ? e.textContent : ""; });
  const openSettings = async () => {
    if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); });
    await p.evaluate(() => document.querySelector("#open-settings")?.click());
    await p.waitForSelector("#settings:not(.hidden)", { timeout: 8000 }); await sleep(400);
  };
  const toggle = async () => { await p.evaluate(() => document.querySelector("#set-keepawake")?.scrollIntoView({ block: "center" })); await p.evaluate(() => document.querySelector("#set-keepawake").click()); await sleep(1500); };
  const prefOf = async () => { const [, rows] = await admin("GET", `/rest/v1/user_settings?user_id=eq.${u.user.id}&select=agent_prefs`); return rows?.[0]?.agent_prefs?.keepAwake; };
  try {
    // A fresh start: the helper may still be holding for a previous run (grace) with the setting off.
    await fetch(H + "/api/keepawake", { method: "POST", headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ enabled: true }) });
    await waitFor(async () => (await status()).state === "idle", 40000);
    await L.login(p, u);
    await waitFor(async () => (await p.evaluate(() => !!window.LMWKeepAwake)), 8000);
    const s0 = await status();
    check("helper reports the setting (Windows pretend), idle", s0.supported === true && s0.enabled === true && s0.state === "idle", JSON.stringify(s0));
    check("no pill while idle", (await pill()) === "");
    await openSettings();
    check("Settings has 'Keep PC awake while working', on by default", await p.evaluate(() => { const c = document.querySelector("#set-keepawake"); return !!c && c.checked && /Keep PC awake while working/.test(c.parentElement.textContent); }));
    await p.evaluate(() => window.LMWKeepAwake.poll(true)); await sleep(800);
    check("Settings says nothing is running", /nothing is running/.test(await p.$eval("#ka-state", (e) => e.textContent)), await p.$eval("#ka-state", (e) => e.textContent));
    await p.screenshot({ path: SHOT("1-settings") });
    await p.evaluate(() => document.querySelector("#settings-cancel").click()); await sleep(300);

    // ---- a job: the helper holds, the page shows the pill ----
    const before = starts();
    const r = await slowPrompt(12);
    check("prompt queued", !!r.prompt_id, JSON.stringify(r).slice(0, 120));
    check("helper: awake while the prompt runs", await waitFor(async () => (await status()).state === "awake", 8000), JSON.stringify(await status()));
    const st = await status();
    check("reason is 'generating an image'", (st.reasons || []).join() === "generating an image", JSON.stringify(st.reasons));
    check("exactly one PowerShell was started", await waitFor(async () => starts() === before + 1, 6000) && (await sleep(800), starts() === before + 1), `${starts() - before}`);
    await p.evaluate(() => window.LMWKeepAwake.poll(true));
    check("pill: 'Keeping PC awake: generating an image'", await waitFor(async () => /Keeping PC awake: generating an image/.test(await pill()), 8000), await pill());
    await p.screenshot({ path: SHOT("2-pill") });
    // ---- the prompt ends; grace (4 s) later the hold is let go ----
    check("hold released after the prompt + grace", await waitFor(async () => stops() >= 1 && (await status()).state === "idle", 30000), JSON.stringify(await status()));
    await p.evaluate(() => window.LMWKeepAwake.poll(true));
    check("pill gone when idle", await waitFor(async () => (await pill()) === "", 6000));

    // ---- turn it off: saved to the account and sent to the helper ----
    await openSettings(); await toggle();
    check("unchecked in the form", await p.$eval("#set-keepawake", (e) => !e.checked));
    check("saved to the account (agent_prefs.keepAwake = false)", (await prefOf()) === false, String(await prefOf()));
    check("sent to the helper (off)", await waitFor(async () => { const s = await status(); return s.enabled === false && s.state === "off"; }, 6000), JSON.stringify(await status()));
    await p.evaluate(() => document.querySelector("#settings-cancel").click());
    const s1 = starts();
    await slowPrompt(6); await sleep(2500);
    check("setting off: no PowerShell started for the next prompt", starts() === s1 && (await status()).state === "off", `${starts() - s1}`);
    await p.evaluate(() => window.LMWKeepAwake.poll(true)); check("setting off: no pill", (await pill()) === "");
    await waitFor(async () => !(await fetch("http://127.0.0.1:10189/queue").then((x) => x.json()).then((q) => q.queue_running.length + q.queue_pending.length)), 15000);
    await waitFor(async () => (await status()).jobs === 0, 10000); // the helper notices the finished prompt on its next queue check

    // ---- reload keeps it off (from the account), then on again ----
    if (!NOSTORE) { await p.reload({ waitUntil: "networkidle2" }); await sleep(1200); }
    await openSettings();
    check("after a reload the box is still unchecked", await p.$eval("#set-keepawake", (e) => !e.checked));
    await toggle();
    check("saved to the account (true)", (await prefOf()) === true, String(await prefOf()));
    check("sent to the helper (on)", await waitFor(async () => (await status()).enabled === true, 6000));
    await p.evaluate(() => document.querySelector("#settings-cancel").click());
    const s2 = starts(); await slowPrompt(8);
    check("on again: held for the next prompt", await waitFor(async () => starts() === s2 + 1 && (await status()).state === "awake", 8000), JSON.stringify(await status()));
    // stop it so the harness is left idle
    await fetch("http://127.0.0.1:10189/interrupt", { method: "POST" }).catch(() => {});
  } catch (e) { check("no exception: " + e.message, false); await p.screenshot({ path: SHOT("error") }).catch(() => {}); }
  check("no page errors", !errs.length, errs.slice(0, 4).join(" | "));
  check("no native dialogs", dialogs === 0);
  await br.close();
  console.log(L.fails ? `\n${L.fails} FAILED` : "\nall passed");
  process.exit(L.fails ? 1 : 0);
})();
