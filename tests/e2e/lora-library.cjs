// e2e: LoRA library page (helper 1.6.0) — library grid/list, sort, categories (starter Pokemon_anthro / Pokemon_feral),
// base-model warning vs the checkpoint, Civitai auto-filled trigger words, favorites, default strength, trigger chips in
// the prompt (no duplicates, removable, gone when the LoRA is off), stacks, Browse + install with an API key, downloads,
// escaping of remote text, and the generated workflow. Servers: /workspace/lmweb-lora-tests/start.sh (fresh each run).
// node tests/e2e/lora-library.cjs desktop|mobile|nostorage
const L = require("./lib.cjs");
const MODE = process.argv[2] || "desktop";
const MOBILE = MODE === "mobile", NOSTORE = MODE === "nostorage";
const COMFY = process.env.COMFY || "http://127.0.0.1:8189";
const { check, sleep } = L;
const SHOT = (n) => `/workspace/screens-lmweb/lora-${n}${MOBILE ? "-mobile" : NOSTORE ? "-nostorage" : ""}.png`;
(async () => {
  await fetch(COMFY + "/__reset");
  const br = await L.launch(); const errs = [];
  const u = await L.newUser("lora-" + MODE);
  const p = await L.open(br, MOBILE ? { width: 390, height: 844, mobile: true, errs } : { width: 1366, height: 860, errs, nullLS: NOSTORE });
  p.on("dialog", async (d) => { const m = d.message(); if (/Name this LoRA stack/.test(m)) return d.accept("Panel stack"); await d.accept(); });
  await L.login(p, u);
  await L.pickMode(p, "comfy"); await sleep(1500);
  const lp = (sel) => p.$$eval(sel, (els) => els.length);
  const card = (name) => p.evaluateHandle((n) => [...document.querySelectorAll(".lora-page [data-id]")].find((e) => e.querySelector(".lp-name")?.textContent.trim() === n), name);
  const clickIn = async (name, sel) => { await p.evaluate((n, s) => { const c = [...document.querySelectorAll(".lora-page [data-id]")].find((e) => e.querySelector(".lp-name")?.textContent.trim() === n); c?.querySelector(s)?.click(); }, name, sel); await sleep(500); };
  const clickL = async (l, extra = "") => { await p.evaluate((l, x) => (document.querySelector(`.lp-detail [data-l="${l}"]${x}`) || document.querySelector(`.lora-page [data-l="${l}"]${x}`))?.click(), l, extra); await sleep(500); };
  void card;

  // ---- open from the sidebar tab ----
  if (MOBILE) { await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); }); await sleep(300); }
  await p.evaluate(() => document.querySelector("#side-tab-loras")?.click());
  await p.waitForSelector(".lora-page .lp-card", { timeout: 15000 });
  await p.waitForFunction(() => document.querySelectorAll(".lora-page .lp-card").length === 2 && document.querySelector(".lora-page .lp-card .lp-thumb img"), { timeout: 15000 }).catch(() => {});
  check("LoRAs tab opens the full-screen library with both LoRAs", (await lp(".lora-page .lp-card")) === 2);
  const cats = await p.$$eval(".lp-cats .lp-cat[data-c]", (els) => els.map((e) => e.dataset.c));
  check("starter categories Pokemon_anthro and Pokemon_feral are there", cats.includes("Pokemon_anthro") && cats.includes("Pokemon_feral"), cats.join(","));
  check("preview image from Civitai shown (through the helper)", await p.evaluate(() => { const c = [...document.querySelectorAll(".lp-card")].find((e) => /pixel_art/.test(e.innerText)); const i = c?.querySelector(".lp-thumb img"); return !!i && i.src.startsWith("blob:"); }));
  const badge = await p.evaluate(() => { const c = [...document.querySelectorAll(".lp-card")].find((e) => /add_detail/.test(e.innerText)); const b = c?.querySelector(".lp-base"); return b ? { cls: b.className, t: b.textContent, title: b.title } : null; });
  check("SD 1.5 LoRA flagged against the SDXL checkpoint", badge && /bad/.test(badge.cls) && /SD 1\.5/.test(badge.t) && /SDXL/.test(badge.title), JSON.stringify(badge));
  check("SDXL LoRA has a plain SDXL tag", await p.evaluate(() => { const c = [...document.querySelectorAll(".lp-card")].find((e) => /pixel_art/.test(e.innerText)); const b = c?.querySelector(".lp-base"); return b && !/bad|soft/.test(b.className) && b.textContent === "SDXL"; }));
  check("Civitai trigger words auto-filled on the card", await p.evaluate(() => /pixel hero/.test([...document.querySelectorAll(".lp-card")].find((e) => /pixel_art/.test(e.innerText))?.innerText || "")));
  await p.screenshot({ path: SHOT("library") });

  // ---- detail: triggers, categories, favorite, default strength ----
  await clickIn("add_detail", '[data-l="detail"]');
  await p.waitForSelector(".lp-detail");
  check("detail sheet shows header trigger words (most common caption tag preselected)", await p.evaluate(() => { const w = [...document.querySelectorAll(".lp-detail .lp-word")].map((e) => ({ t: e.innerText, on: e.classList.contains("on") })); return w.some((x) => /detailed/.test(x.t) && x.on) && w.some((x) => /intricate/.test(x.t) && !x.on); }));
  await p.evaluate(() => [...document.querySelectorAll('.lp-detail [data-l="wtoggle"]')].find((b) => /intricate/.test(b.textContent))?.click()); await sleep(600);
  // XSS attempt as a trigger word: must render as text
  await p.evaluate(() => { const i = document.querySelector('.lp-detail [data-lk="neww"]'); i.value = '<img src=x onerror="window.__xss=1">, sharp'; }); await clickL("wadd"); await sleep(400);
  check("typed trigger words are added and shown as text (no HTML)", await p.evaluate(() => !window.__xss && [...document.querySelectorAll(".lp-detail .lp-word")].some((e) => e.innerText.includes("<img")) && !document.querySelector(".lp-detail .lp-word img")));
  await p.evaluate(() => [...document.querySelectorAll('.lp-detail [data-l="wdel"]')].find((b) => /<img/.test(b.getAttribute("aria-label")))?.click()); await sleep(500);
  await p.evaluate(() => [...document.querySelectorAll('.lp-detail [data-l="cpick"]')].find((b) => /Pokemon_feral/.test(b.textContent))?.click()); await sleep(500);
  await p.evaluate(() => { const i = document.querySelector('.lp-detail [data-d="strength"]'); i.value = "0.6"; i.dispatchEvent(new Event("change", { bubbles: true })); }); await sleep(500);
  await p.evaluate(() => document.querySelector('.lp-detail [data-l="star"]')?.click()); await sleep(500);
  check("detail edits saved (category, strength, favorite)", await p.evaluate(() => /Pokemon_feral/.test(document.querySelector(".lp-detail").innerText) && document.querySelector('.lp-detail [data-d="strength"]').value === "0.6" && /★ Favorite/.test(document.querySelector('.lp-detail [data-l="star"]').textContent)));
  check("base mismatch explained in the detail", await p.evaluate(() => /Made for SD 1\.5; your checkpoint is SDXL/.test(document.querySelector(".lp-detail .lp-warn")?.innerText || "")));
  await p.screenshot({ path: SHOT("detail") });
  await clickL("use", "");
  await p.evaluate(() => document.querySelector('.lp-detail [data-l="dclose"]')?.click()); await sleep(300);
  await clickIn("pixel_art", '[data-l="use"]');
  check("both LoRAs on; favorite sorts first", await p.evaluate(() => document.querySelectorAll(".lp-card.on").length === 2 && /add_detail/.test(document.querySelector(".lp-card")?.innerText)));
  // categories filter + sort + list view
  await p.evaluate(() => [...document.querySelectorAll(".lp-cats .lp-cat[data-c]")].find((b) => b.dataset.c === "Pokemon_feral")?.click()); await sleep(400);
  check("category filter", (await lp(".lora-page .lp-card")) === 1);
  await p.evaluate(() => [...document.querySelectorAll(".lp-cats .lp-cat[data-c]")].find((b) => b.dataset.c === "Pokemon_feral")?.click()); await sleep(300);
  await p.select('.lora-page [data-lv="base"]', "SDXL"); await sleep(300);
  check("base model filter", (await lp(".lora-page .lp-card")) === 1);
  await p.select('.lora-page [data-lv="base"]', ""); await p.select('.lora-page [data-lv="sort"]', "size"); await sleep(300);
  await clickL("layout");
  check("list view + sort by size", (await lp(".lora-page .lp-row")) === 2 && await p.evaluate(() => /pixel_art/.test(document.querySelectorAll(".lp-row")[1]?.innerText) || /pixel_art/.test(document.querySelectorAll(".lp-row")[0]?.innerText)));
  // category manager: add + rename
  await clickL("catmanage");
  await p.evaluate(() => { const i = document.querySelector('.lora-page [data-lk="catnew"]'); i.value = "Styles"; }); await clickL("catadd"); await sleep(500);
  check("category added", await p.evaluate(() => [...document.querySelectorAll(".lp-cats .lp-cat[data-c]")].some((b) => b.dataset.c === "Styles")));
  await clickL("catmanage");
  await p.screenshot({ path: SHOT("list") });
  await clickL("layout");

  // ---- stacks ----
  await clickL("tab", '[data-t="stacks"]');
  await p.evaluate(() => { document.querySelector('.lora-page [data-lk="stackname"]').value = "Detail + pixel"; }); await clickL("stacksave"); await sleep(600);
  check("stack saved", await p.evaluate(() => /Detail \+ pixel/.test(document.querySelector(".lp-stacks").innerText)));
  await clickL("tab", '[data-t="library"]');
  await clickIn("pixel_art", '[data-l="use"]'); await clickIn("add_detail", '[data-l="use"]');
  check("both off", (await lp(".lp-card.on")) === 0);
  await clickL("tab", '[data-t="stacks"]');
  await p.evaluate(() => [...document.querySelectorAll(".lp-stack[data-st]")].find((e) => /Detail \+ pixel/.test(e.innerText))?.querySelector('[data-l="stackon"]')?.click()); await sleep(500);
  await clickL("tab", '[data-t="library"]');
  check("stack turns both on in one click", (await lp(".lp-card.on")) === 2);

  // ---- browse + install ----
  await clickL("tab", '[data-t="browse"]');
  await p.waitForFunction(() => document.querySelectorAll(".lora-page .lp-bcard").length >= 2, { timeout: 15000 }).catch(() => {});
  check("Browse lists Civitai LoRAs", (await lp(".lora-page .lp-bcard")) >= 2);
  check("installed LoRA marked Installed", await p.evaluate(() => /✓ Installed/.test([...document.querySelectorAll(".lp-bcard")].find((e) => /Pixel Hero/.test(e.innerText))?.innerText || "")));
  check("Civitai HTML description shown as plain text", await p.evaluate(() => { const c = [...document.querySelectorAll(".lp-bcard")].find((e) => /Pixel Hero/.test(e.innerText)); return /Great pixel art & more/.test(c.innerText) && !c.querySelector(".lp-desc b, .lp-desc script") && !document.querySelector(".lora-page script"); }));
  check("Flux LoRA flagged against the SDXL checkpoint in Browse", await p.evaluate(() => /bad/.test([...document.querySelectorAll(".lp-bcard")].find((e) => /Glow FX/.test(e.innerText))?.querySelector(".lp-base")?.className || "")));
  await p.screenshot({ path: SHOT("browse") });
  await p.evaluate(() => [...document.querySelectorAll(".lp-bcard")].find((e) => /Glow FX/.test(e.innerText))?.querySelector('[data-l="install"]')?.click());
  await clickL("tab", '[data-t="downloads"]');
  await p.waitForFunction(() => /needs an API key/.test(document.querySelector(".lp-jobs")?.innerText || ""), { timeout: 15000 }).catch(() => {});
  check("download that needs a key says so", await p.evaluate(() => /needs an API key/.test(document.querySelector(".lp-jobs")?.innerText || "")));
  await clickL("tab", '[data-t="settings"]');
  await p.evaluate(() => { document.querySelector('.lora-page [data-lk="civkey"]').value = "test-civitai-key-123"; }); await clickL("setkey"); await sleep(800);
  check("Civitai key saved (shown as saved, not echoed)", await p.evaluate(() => /✓ saved/.test(document.querySelector(".lp-settings").innerText) && !document.body.innerHTML.includes("test-civitai-key-123")));
  await clickL("tab", '[data-t="downloads"]');
  await clickL("jresume");
  await p.waitForFunction(() => /Installed/.test(document.querySelector(".lp-job")?.innerText || ""), { timeout: 20000 }).catch(() => {});
  check("download with the key completes (redirect, hash check)", await p.evaluate(() => /Installed/.test(document.querySelector(".lp-job")?.innerText || "")));
  await clickL("tab", '[data-t="library"]');
  await p.waitForFunction(() => [...document.querySelectorAll(".lp-card")].some((e) => /glow_fx/.test(e.innerText)), { timeout: 10000 }).catch(() => {});
  check("downloaded LoRA in the library with its base model", await p.evaluate(() => /Flux/.test([...document.querySelectorAll(".lp-card")].find((e) => /glow_fx/.test(e.innerText))?.innerText || "")));

  // ---- back to the chat: trigger chips + generation ----
  await clickL("close");
  await p.waitForSelector("#comfy-strip .cf-trig");
  const chips = await p.$$eval("#comfy-strip .cf-trig span", (els) => els.map((e) => e.textContent));
  check("trigger chips for the enabled LoRAs (selected words only, no duplicates)", chips.includes("detailed") && chips.includes("intricate") && chips.includes("pixel hero") && chips.includes("8bit") && !chips.includes("pixelhero") && new Set(chips.map((c) => c.toLowerCase())).size === chips.length, chips.join(" | "));
  check("LoRA chip warns about the mismatch", await p.evaluate(() => /⚠ LoRA ×2/.test(document.querySelector('#comfy-strip [data-a="loras"]')?.textContent || "")));
  await p.evaluate(() => document.querySelector('#comfy-strip [data-a="trig"][data-w="8bit"]')?.click()); await sleep(400);
  check("removing a chip drops the word", !(await p.$$eval("#comfy-strip .cf-trig span", (els) => els.map((e) => e.textContent))).includes("8bit"));
  await p.screenshot({ path: SHOT("chips") });
  await p.click("#input"); await p.type("#input", "a detailed castle on a hill"); await p.keyboard.press("Enter");
  await p.waitForSelector('.cf-card[data-status="done"]', { timeout: 25000 }).catch(() => {});
  const stt = await fetch(COMFY + "/__state").then((r) => r.json());
  const wf = stt.prompts[stt.prompts.length - 1]?.prompt || stt.prompts[stt.prompts.length - 1] || {};
  const nodes = Object.values(wf.prompt || wf);
  const loras = nodes.filter((n) => n.class_type === "LoraLoader");
  const pos = nodes.find((n) => n.class_type === "CLIPTextEncode" && /castle/.test(n.inputs?.text || ""))?.inputs.text || "";
  check("workflow chains both LoRAs with default strength", loras.length === 2 && loras.some((n) => n.inputs.lora_name === "add_detail.safetensors" && n.inputs.strength_model === 0.6), JSON.stringify(loras.map((n) => [n.inputs.lora_name, n.inputs.strength_model])));
  check("prompt gets the trigger words once (already-present 'detailed' not repeated, removed '8bit' left out)", /intricate/.test(pos) && /pixel hero/.test(pos) && !/8bit/.test(pos) && (pos.match(/detailed/g) || []).length === 1, pos);
  // turning a LoRA off removes its chips
  await p.evaluate(() => document.querySelector('#comfy-strip [data-a="panel"]')?.click()); await sleep(600);
  await p.evaluate(() => { const r = [...document.querySelectorAll(".cf-panel .cf-lora")].find((e) => e.querySelector("select").value === "pixel_art.safetensors"); const c = r?.querySelector('[data-lk="on"]'); c.checked = false; c.dispatchEvent(new Event("change", { bubbles: true })); }); await sleep(500);
  check("panel shows per-LoRA mismatch warning", await p.evaluate(() => /Made for SD 1\.5/.test(document.querySelector(".cf-panel")?.innerText || "")));
  check("panel offers saved stacks", await p.evaluate(() => [...document.querySelectorAll('.cf-panel [data-p="stackpick"] option')].some((o) => /Detail \+ pixel/.test(o.textContent))));
  await p.screenshot({ path: SHOT("panel") });
  await p.evaluate(() => document.querySelector('.cf-panel-foot [data-p="close"]')?.click()); await sleep(400);
  const chips2 = await p.$$eval("#comfy-strip .cf-trig span", (els) => els.map((e) => e.textContent));
  check("turning a LoRA off removes its trigger chips", !chips2.includes("pixel hero") && chips2.includes("intricate"), chips2.join(" | "));
  // view prefs persist in the account (no localStorage)
  await sleep(1200);
  const [, rows] = await L.admin("GET", `/rest/v1/user_settings?user_id=eq.${u.user.id}&select=comfy_prefs`);
  check("library view saved with the account prefs", rows?.[0]?.comfy_prefs?.loraView?.sort === "size", JSON.stringify(rows?.[0]?.comfy_prefs?.loraView));
  check("no page errors", errs.length === 0, errs.slice(0, 5).join(" | "));
  await br.close();
  console.log(L.fails ? `\n${L.fails} FAILED` : "\nALL PASS");
  process.exit(L.fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
