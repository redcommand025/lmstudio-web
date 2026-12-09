// e2e: reasoning_effort paths after the "Assignment to constant variable" fix (site 1.7.11).
//  - ✨ Expand idea (comfy.js) with effort Off, and with a model that refuses reasoning_effort.
//  - In-tab chat + agent (app.js streamChat) with effort Off, and with a model that refuses reasoning_effort.
//    "intab" makes the page treat the helper as pre-1.7.4, so the loop runs in the tab through streamChat.
// Also fails on any page error containing "Assignment to constant".
// Usage: node tests/e2e/const-effort.cjs   (SITE, HELPER, LM from env)
const L = require("./lib.cjs");
const { check, sleep } = L;
const LM = process.env.LM || "http://127.0.0.1:1296";
const FOX = "a red fox standing in fresh snow at dusk, cinematic rim light, shallow depth of field, 35mm, highly detailed";

async function pickModel(p, key) {
  await p.evaluate(() => document.querySelector("#model-btn").click());
  await p.waitForSelector("#model-menu:not(.hidden) .model-item", { timeout: 15000 });
  const ok = await p.evaluate((key) => {
    const el = [...document.querySelectorAll("#model-list .model-item")].find((e) => e.querySelector(".meta")?.textContent.startsWith(key));
    if (!el) return false;
    el.querySelector(".info").click();
    return true;
  }, key);
  await sleep(800);
  await p.keyboard.press("Escape");
  await p.evaluate(() => document.body.click());
  return ok;
}
async function setEffort(p, lv) {
  await p.evaluate(() => document.querySelector("#effort-btn").click());
  await p.waitForSelector("#effort-menu:not(.hidden) .ef-item", { timeout: 5000 }).catch(() => {});
  const ok = await p.evaluate((lv) => { const b = document.querySelector(`#effort-menu .ef-item[data-lv="${lv}"]`); b?.click(); return !!b; }, lv);
  await sleep(300);
  return ok;
}
const stats = async () => (await (await fetch(LM + "/__test/stats")).json()).prompts;

(async () => {
  const br = await L.launch();
  try {
    // ---------- ✨ Expand idea ----------
    {
      const u = await L.newUser("const-expand-" + Date.now().toString(36));
      const errs = []; const p = await L.open(br, { errs });
      await L.login(p, u);
      await L.pickMode(p, "comfy");
      await p.waitForSelector('#comfy-strip [data-a="expand"]', { timeout: 20000 });
      await sleep(800);
      const setIn = (t) => p.evaluate((t) => { const i = document.querySelector("#input"); i.value = t; i.dispatchEvent(new Event("input", { bubbles: true })); }, t);
      const expand = async () => {
        await p.evaluate(() => document.querySelector('#comfy-strip [data-a="expand"]').click());
        await sleep(500);
        await p.waitForFunction(() => !document.querySelector('#comfy-strip [data-a="expand"]')?.disabled, { timeout: 30000 });
        await sleep(500);
        return p.$eval("#input", (e) => e.value.trim());
      };
      const toast = () => p.$eval("#toast", (e) => (e.classList.contains("hidden") ? "" : e.innerText)).catch(() => "");
      check("Expand: picked qwen3", await pickModel(p, "qwen/qwen3-8b"));
      check("Expand: effort Off chosen", await setEffort(p, "off"));
      let n = (await stats()).length;
      await setIn("EXPAND:OK a fox");
      let v = await expand();
      let sent = (await stats()).slice(n);
      check("Expand idea with effort Off expands", v === FOX, v.slice(0, 80) + " | " + (await toast()));
      check("Expand idea sent reasoning_effort 'none'", sent.some((c) => c.reasoning_effort === "none") && !sent.some((c) => c.reasoning_effort === "off"), JSON.stringify(sent.map((c) => c.reasoning_effort)));

      check("Expand: picked test/rejects-effort", await pickModel(p, "test/rejects-effort"));
      n = (await stats()).length;
      await setIn("EXPAND:OK a fox");
      v = await expand();
      sent = (await stats()).slice(n);
      check("Expand idea with a model that refuses reasoning_effort still expands", v === FOX, v.slice(0, 80) + " | " + (await toast()));
      check("…LM Studio saw the refused try, then one without the field", sent.length >= 1 && !("reasoning_effort" in sent[sent.length - 1] && sent[sent.length - 1].reasoning_effort !== undefined), JSON.stringify(sent.map((c) => c.reasoning_effort ?? null)));
      const pe = errs.filter((e) => /constant/i.test(e));
      check("Expand: no 'Assignment to constant' page errors", pe.length === 0, pe.join(" | "));
    }

    // ---------- in-tab chat + agent ----------
    for (const mode of ["chat", "agent"]) {
      const u = await L.newUser("const-" + mode + "-" + Date.now().toString(36));
      const errs = []; const ctx = await br.createBrowserContext(); const p = await L.open(ctx, { errs, intab: true });
      await p.goto(L.SITE, { waitUntil: "networkidle2" });
      await p.evaluate((em, pw) => { for (const [id, v] of [["#auth-email", em], ["#auth-password", pw]]) { const i = document.querySelector(id); i.value = v; i.dispatchEvent(new Event("input", { bubbles: true })); } document.querySelector("#auth-submit").click(); }, u.email, u.pw);
      await p.waitForSelector("#app-view:not(.hidden)"); await sleep(1200);
      await L.pickMode(p, mode);
      await sleep(800);
      for (const [model, lv] of [["qwen/qwen3-8b", "off"], ["test/rejects-effort", "off"], ["test/rejects-effort", "on"]]) {
        check(`${mode}: picked ${model}`, await pickModel(p, model));
        const lvOk = await setEffort(p, lv);
        const n = (await stats()).length;
        await p.evaluate((t) => { const i = document.querySelector("#input"); i.focus(); i.value = t; i.dispatchEvent(new Event("input", { bubbles: true })); }, `hello from ${mode}`);
        await p.keyboard.press("Enter");
        await p.waitIdle(40000).catch(() => {});
        await sleep(800);
        const rows = await p.rows();
        const last = [...rows].reverse().find((r) => /\bassistant\b/.test(r.cls)) || { text: "" };
        const sent = (await stats()).slice(n).filter((c) => c.model === model);
        const bad = /constant variable/i.test(last.text) || errs.some((e) => /constant/i.test(e));
        check(`${mode} ${model} effort ${lv}${lvOk ? "" : " (level not offered, stays at default)"}: reply arrived, no const error`, /EFFORT\[/.test(last.text) && !bad, last.text.slice(0, 140) + " | LM saw " + JSON.stringify(sent.map((c) => c.reasoning_effort ?? null)));
      }
    }
  } catch (e) {
    check("const-effort e2e threw: " + e.message, false);
  } finally {
    await br.close();
  }
  console.log(L.fails ? `${L.fails} FAILED` : "ALL PASS");
  process.exit(L.fails ? 1 : 0);
})();
