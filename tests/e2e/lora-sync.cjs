// e2e: LoRA settings are ONE setting seen from two places — the LoRA tab (library sheet) and ⚙ Settings → LoRAs (the rows
// the next image uses). Strength / CLIP strength, on/off and trigger words edited in either place show in the other at once,
// survive a reload (account prefs + helper library), and the ComfyUI request carries them (LoraLoader strength_model / _clip).
// node tests/e2e/lora-sync.cjs desktop|mobile|nostorage
// Servers: tests/e2e/bugpass-harness/start.sh (site :6796, helper :6290, mock ComfyUI :6789 when edited with sed, see README).
process.env.SITE = process.env.SITE || "http://localhost:6796/";
process.env.HELPER = process.env.HELPER || "http://localhost:6290";
const L = require("./lib.cjs");
const MODE = process.argv[2] || "desktop", MOBILE = MODE === "mobile", NOSTORE = MODE === "nostorage";
const COMFY = process.env.COMFY || "http://127.0.0.1:6789";
const { check, sleep } = L;
(async () => {
  await fetch(COMFY + "/__reset");
  const br = await L.launch(), errs = [];
  const u = await L.newUser("lsync-" + MODE);
  const p = await L.open(br, MOBILE ? { width: 390, height: 844, mobile: true, errs } : { width: 1366, height: 860, errs, nullLS: NOSTORE });
  p.on("dialog", (d) => d.accept());
  const start = async () => { await L.pickMode(p, "comfy"); await sleep(1500); };
  await L.login(p, u); await start();
  const PX = "pixel_art.safetensors", AD = "add_detail.safetensors";
  const setv = (sel, v) => p.evaluate((s, v) => { const i = document.querySelector(s); if (!i) return false; i.value = String(v); i.dispatchEvent(new Event("input", { bubbles: true })); i.dispatchEvent(new Event("change", { bubbles: true })); return true; }, sel, v);
  const openTab = async () => {
    if (MOBILE) { await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); }); await sleep(300); }
    await p.evaluate(() => document.querySelector("#side-tab-loras")?.click());
    await p.waitForSelector(".lora-page .lp-card", { timeout: 15000 }); await sleep(500);
  };
  const closeTab = async () => { await p.evaluate(() => document.querySelector(".lora-page [data-l='close'], .lora-page .lp-back")?.click()); await sleep(300); };
  const detail = async (name) => {
    await p.evaluate((n) => { const c = [...document.querySelectorAll(".lora-page [data-id]")].find((e) => e.querySelector(".lp-name")?.title === n); c?.querySelector('.lp-name').click(); }, name);
    await p.waitForSelector(".lp-detail"); await sleep(300);
  };
  const dclose = async () => { await p.evaluate(() => document.querySelector('.lp-detail [data-l="dclose"]')?.click()); await sleep(300); };
  const dval = (k) => p.evaluate((k) => document.querySelector(`.lp-detail [data-d="${k}"]`)?.value, k);
  const setRow = (file, k, v) => p.evaluate((f, k, v) => { const rr = [...document.querySelectorAll(".cf-panel .cf-lora")].find((e) => e.querySelector("select")?.value === f); const i = rr?.querySelector(`[data-lk="${k}"]`); if (!i) return false; i.value = String(v); i.dispatchEvent(new Event("input", { bubbles: true })); i.dispatchEvent(new Event("change", { bubbles: true })); return true; }, file, k, v);
  const openPanel = async () => { await p.evaluate(() => document.querySelector('#comfy-strip [data-a="panel"]')?.click()); await p.waitForSelector(".cf-panel .cf-lora, .cf-panel .cf-sec", { timeout: 8000 }); await sleep(400); };
  const closePanel = async () => { await p.evaluate(() => document.querySelector('.cf-panel-foot [data-p="close"]')?.click()); await sleep(400); };
  const row = (file) => p.evaluate((f) => { const r = [...document.querySelectorAll(".cf-panel .cf-lora")].find((e) => e.querySelector("select")?.value === f); return r ? { s: r.querySelector('[data-lk="strength"]').value, c: r.querySelector('[data-lk="clipStrength"]').value, on: r.querySelector('[data-lk="on"]').checked } : null; }, file);
  const lib = async (file) => { const r = await fetch(process.env.HELPER + "/api/loras", { headers: { authorization: "Bearer modes-token" } }).then((r) => r.json()); return (r.items || []).find((i) => i.file === file); };
  const acct = async () => { await sleep(1300); const [, rows] = await L.admin("GET", `/rest/v1/user_settings?user_id=eq.${u.user.id}&select=comfy_prefs`); return (rows?.[0]?.comfy_prefs?.params?.loras || []).find((l) => l.name === PX); };

  // ---- 1. LoRA tab: add pixel_art, then edit its strength in the sheet → the Settings row follows ----
  await openTab();
    await detail(PX);
  await p.evaluate(() => document.querySelector('.lp-detail [data-l="use"]')?.click()); await sleep(500);
  await setv('.lp-detail [data-d="strength"]', 0.7); await sleep(700);
  await setv('.lp-detail [data-d="clipStrength"]', 0.4); await sleep(700);
  await dclose(); await closeTab(); await openPanel();
  let r = await row(PX);
  check("LoRA tab strength + CLIP edit shows in the Settings row", r && r.s === "0.7" && r.c === "0.4" && r.on, JSON.stringify(r));

  // ---- 2. Settings row edit → the library sheet follows (and the helper's saved default, which the agent tool uses) ----
  await setRow(PX, "strength", 0.3); await sleep(1500);
  r = await row(PX);
  check("a model-strength edit in Settings keeps CLIP as it was (not tied: 0.4)", r && r.s === "0.3" && r.c === "0.4", JSON.stringify(r));
  await setRow(PX, "clipStrength", 0.9);
  await sleep(1500);
  const it = await lib(PX);
  check("the helper's library item got the Settings values (agent tool default)", it && it.strength === 0.3 && it.clipStrength === 0.9, JSON.stringify(it && [it.strength, it.clipStrength]));
  await closePanel(); await openTab(); await detail(PX);
  check("LoRA tab sheet shows the Settings edit", (await dval("strength")) === "0.3" && (await dval("clipStrength")) === "0.9", (await dval("strength")) + "/" + (await dval("clipStrength")));
  await dclose();

  // ---- 3. on/off both ways ----
  await closeTab(); await openPanel();
  await p.evaluate(() => { const rr = [...document.querySelectorAll(".cf-panel .cf-lora")].find((e) => e.querySelector("select")?.value === "pixel_art.safetensors"); const c = rr.querySelector('[data-lk="on"]'); c.checked = false; c.dispatchEvent(new Event("change", { bubbles: true })); }); await sleep(500);
  await closePanel(); await openTab();
  const cardOn = () => p.evaluate(() => { const c = [...document.querySelectorAll(".lora-page [data-id]")].find((e) => e.querySelector(".lp-name")?.title === "pixel_art.safetensors"); return c?.classList.contains("on"); });
  check("switching a LoRA off in Settings shows it off in the LoRA tab", (await cardOn()) === false);
  await detail(PX);
  await p.evaluate(() => document.querySelector('.lp-detail [data-l="use"]')?.click()); await sleep(500);
  await dclose(); await closeTab(); await openPanel();
  r = await row(PX);
  check("turning it on in the LoRA tab ticks the Settings row again (same row, same strength)", r && r.on && r.s === "0.3" && r.c === "0.9", JSON.stringify(r));
  const rowsN = await p.evaluate(() => [...document.querySelectorAll(".cf-panel .cf-lora")].filter((e) => e.querySelector("select")?.value === "pixel_art.safetensors").length);
  check("no duplicate row", rowsN === 1, String(rowsN));
  await closePanel();

  // ---- 4. trigger words both ways ----
  await openTab(); await detail(PX);
  const words = () => p.evaluate(() => [...document.querySelectorAll(".lp-detail .lp-word")].map((e) => ({ t: e.innerText.replace(/[×✕]/g, "").trim(), on: e.classList.contains("on") })));
  const w0 = await words(); const heroOn = w0.find((w) => /pixel hero/.test(w.t));
  check("sheet has the trigger word 'pixel hero' switched on", heroOn && heroOn.on, JSON.stringify(w0));
  await dclose(); await closeTab(); await sleep(400);
  const chips = () => p.$$eval("#comfy-strip .cf-trig span", (els) => els.map((e) => e.textContent));
  check("chip 'pixel hero' in the prompt strip", (await chips()).includes("pixel hero"), (await chips()).join("|"));
  await p.evaluate(() => document.querySelector('#comfy-strip [data-a="trig"][data-w="pixel hero"]')?.click()); await sleep(1200);
  await openTab(); await detail(PX);
  const w1 = await words();
  check("removing the chip switched the word off in the LoRA sheet", w1.find((w) => /pixel hero/.test(w.t)) && !w1.find((w) => /pixel hero/.test(w.t)).on, JSON.stringify(w1));
  await p.evaluate(() => [...document.querySelectorAll('.lp-detail [data-l="wtoggle"]')].find((b) => /pixel hero/.test(b.textContent))?.click()); await sleep(1000);
  await dclose(); await closeTab(); await sleep(400);
  check("switching it on in the sheet brings the chip back", (await chips()).includes("pixel hero"), (await chips()).join("|"));

  // ---- 5. survives a reload (account prefs + helper library) ----
  const a1 = await acct();
  check("account prefs hold the row (0.3 / 0.9, on)", a1 && a1.strength === 0.3 && a1.clipStrength === 0.9 && a1.on !== false, JSON.stringify(a1));
  await p.goto(process.env.SITE, { waitUntil: "networkidle2" });
  if (NOSTORE || !(await p.$("#app-view:not(.hidden)"))) { await L.login(p, u); }
  await sleep(800); await start(); await openPanel();
  r = await row(PX);
  check("Settings row after reload", r && r.s === "0.3" && r.c === "0.9" && r.on, JSON.stringify(r));
  await closePanel(); await openTab(); await detail(PX);
  check("LoRA sheet after reload", (await dval("strength")) === "0.3" && (await dval("clipStrength")) === "0.9");
  await dclose(); await closeTab();

  // ---- 6. the ComfyUI request uses the synced values ----
  await p.click("#input"); await p.type("#input", "a pixel castle"); await p.keyboard.press("Enter");
  await p.waitForSelector('.cf-card[data-status="done"]', { timeout: 25000 }).catch(() => {});
  const st = await fetch(COMFY + "/__state").then((x) => x.json());
  const wf = st.prompts[st.prompts.length - 1]?.prompt || st.prompts[st.prompts.length - 1] || {};
  const ll = Object.values(wf.prompt || wf).filter((n) => n.class_type === "LoraLoader" && n.inputs.lora_name === PX);
  check("workflow LoraLoader has strength_model 0.3 and strength_clip 0.9", ll.length === 1 && ll[0].inputs.strength_model === 0.3 && ll[0].inputs.strength_clip === 0.9, JSON.stringify(ll.map((n) => n.inputs)));
  void AD;
  check("no page errors", errs.length === 0, errs.slice(0, 5).join(" | "));
  await br.close();
  console.log(L.fails ? `\n${L.fails} FAILED` : "\nALL PASS");
  process.exit(L.fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
