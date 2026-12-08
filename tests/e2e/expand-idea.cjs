// e2e: ComfyUI "✨ Expand idea" — reasoning-only, think tags, Harmony, preamble/quotes, peg retry, undo,
// settings, Make room on. Usage: node tests/e2e/expand-idea.cjs desktop|mobile
const L = require("./lib.cjs");
const MOBILE = process.argv[2] === "mobile";
const NOSTORE = process.argv[2] === "nostorage" || process.argv[3] === "nostorage";
const FOX = "a red fox standing in fresh snow at dusk, cinematic rim light, shallow depth of field, 35mm, highly detailed";
const { check, sleep } = L;

async function setInput(p, text) {
  await p.waitForSelector("#input");
  await p.evaluate((t) => { const i = document.querySelector("#input"); i.value = t; i.dispatchEvent(new Event("input", { bubbles: true })); }, text);
}

async function clickExpand(p) {
  await p.waitForFunction(() => document.querySelector('#comfy-strip [data-a="expand"]') && !document.querySelector('#comfy-strip [data-a="expand"]').disabled, { timeout: 15000 });
  await p.evaluate(() => document.querySelector('#comfy-strip [data-a="expand"]').click());
}

async function waitDone(p, ms = 20000) {
  await p.waitForFunction(() => !document.querySelector("#comfy-strip .cf-chip[disabled][aria-busy]") && document.querySelector('#comfy-strip [data-a="expand"]'), { timeout: ms });
  await sleep(200);
}

async function inputVal(p) { return p.$eval("#input", (e) => e.value.trim()); }
async function toastText(p) { return p.$eval("#toast", (e) => (e.classList.contains("hidden") ? "" : e.innerText)); }

async function openConn(p) {
  await p.evaluate(() => document.querySelector('#comfy-strip [data-a="panel"]')?.click());
  await p.waitForSelector(".cf-panel-body, .cf-panel .cf-panel-body, .cf-tabs");
  await sleep(200);
  await p.evaluate(() => document.querySelector('.cf-tabs [data-t="conn"], [data-p="tab"][data-t="conn"]')?.click());
  await sleep(300);
}

(async () => {
  const u = await L.newUser("expand-" + (MOBILE ? "m" : "d") + "-" + Date.now().toString(36));
  const br = await L.launch();
  const errs = []; const p = await L.open(br, { width: MOBILE ? 390 : 1366, height: MOBILE ? 844 : 860, mobile: MOBILE, nullLS: NOSTORE, errs }); p._errs = errs;
  try {
    await L.login(p, u);
    await L.pickMode(p, "comfy");
    await p.waitForSelector("#comfy-strip", { timeout: 15000 });
    await sleep(800);
    // The button is on if helper is detected; give probe a moment.
    const hasBtn = await p.waitForFunction(() => !!document.querySelector('#comfy-strip [data-a="expand"]'), { timeout: 20000 }).then(() => true).catch(() => false);
    check("Expand idea chip is visible", hasBtn);

    // Settings live in ⚙ → Connection.
    await openConn(p);
    const settings = await p.evaluate(() => ({
      model: !!document.querySelector("[data-p=expandmodel]"),
      sys: !!document.querySelector("[data-p=expandsys]"),
      neg: !!document.querySelector("[data-p=expandneg]"),
      reset: !!document.querySelector("[data-p=expandreset]"),
    }));
    check("Connection tab has prompt model, instruction, negative toggle, reset", settings.model && settings.sys && settings.neg && settings.reset);
    await p.evaluate(() => document.querySelector('[data-p="close"]')?.click());
    await sleep(200);

    for (const [kind, label] of [["THINK", "think tags"], ["QUOTED", "quoted output"], ["PREAMBLE", "Here is your prompt preamble"], ["HARMONY", "Harmony final channel"], ["OK", "plain prompt"]]) {
      await setInput(p, "EXPAND:" + kind + " a fox");
      await clickExpand(p);
      await waitDone(p);
      const v = await inputVal(p);
      check(label + " expands to the cleaned prompt", v === FOX, v.slice(0, 80));
    }

    // Undo restores the idea.
    const undo = await p.evaluate(() => { const b = [...document.querySelectorAll("#toast button, #toast .toast-undo")].find((x) => /undo/i.test(x.textContent)); b?.click(); return !!b; });
    await sleep(200);
    check("Undo restores the short idea", undo && /^EXPAND:OK/.test(await inputVal(p)));

    // Reasoning-only → error toast + Retry, input kept.
    await setInput(p, "EXPAND:REASONONLY a fox");
    await clickExpand(p);
    await waitDone(p);
    const afterFail = await inputVal(p);
    const toast = await toastText(p);
    const hasRetry = await p.evaluate(() => [...document.querySelectorAll("#toast button, #toast .toast-undo")].some((x) => /retry/i.test(x.textContent)));
    check("reasoning-only keeps the idea and shows an error + Retry", afterFail.startsWith("EXPAND:REASONONLY") && /prompt helper|thinking/i.test(toast) && hasRetry, toast);

    // Peg then success via the mock script queue (Retry path is the same request after a 500).
    await fetch((process.env.LM || "http://127.0.0.1:1296") + "/__test/script", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ responses: ["peg", "ok"] }) });
    await setInput(p, "a fox in snow");
    await clickExpand(p);
    await waitDone(p, 30000);
    const pegFirst = await toastText(p);
    // Either the auto-retry already recovered, or we need to press Retry once more if both scripted replies were consumed oddly.
    let got = await inputVal(p);
    if (got !== FOX && /peg|couldn't read|retry/i.test(pegFirst + got)) {
      const clicked = await p.evaluate(() => { const b = [...document.querySelectorAll("#toast button, #toast .toast-undo")].find((x) => /retry/i.test(x.textContent)); b?.click(); return !!b; });
      if (clicked) await waitDone(p, 30000);
      got = await inputVal(p);
    }
    check("peg-native error is retried and then yields a prompt", got === FOX, (pegFirst + " | " + got).slice(0, 160));

    // Make room automatically: expanding is a chat-direction action and should still work.
    const cfg = await fetch((process.env.HELPER || "http://127.0.0.1:8799") + "/api/comfyui/gpu/config", { method: "POST", headers: { Authorization: "Bearer modes-token", "Content-Type": "application/json" }, body: JSON.stringify({ makeRoom: { enabled: true, imageUnloadsLm: true, lmFreesImage: true } }) });
    check("enabled Make room automatically", cfg.ok, String(cfg.status));
    await setInput(p, "EXPAND:OK a fox");
    await clickExpand(p);
    await waitDone(p, 30000);
    check("expand still works with Make room on", (await inputVal(p)) === FOX);

    const pageErrs = (p._errs || []).filter((e) => !/favicon|Failed to load resource/.test(e));
    check("no unexpected page errors", pageErrs.length === 0, pageErrs.slice(0, 3).join(" | "));
  } catch (e) {
    check("expand-idea e2e threw: " + e.message, false);
    try { await p.screenshot({ path: "/tmp/expand-idea-" + (MOBILE ? "mobile" : "desktop") + "-fail.png", fullPage: true }); } catch {}
  } finally {
    await br.close();
  }
  console.log(L.fails ? `${L.fails} FAILED` : "ALL PASS");
  process.exit(L.fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
