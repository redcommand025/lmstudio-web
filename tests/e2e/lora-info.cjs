// e2e: ⓘ info popover on LoRA cards (grid/list), Browse results and the Settings panel: author, previews (prev/next),
// description with Show more and safe links, tags, collapsible training tags with filter, "Look up again", edit.
// node tests/e2e/lora-info.cjs desktop|mobile|nostorage   (servers: /workspace/lmweb-lora-tests/start.sh)
const L = require("./lib.cjs");
const MODE = process.argv[2] || "desktop";
const MOBILE = MODE === "mobile", NOSTORE = MODE === "nostorage";
const { check, sleep } = L;
const SHOT = (n) => `/workspace/screens-lmweb/lora-${n}${MOBILE ? "-mobile" : NOSTORE ? "-nostorage" : ""}.png`;
(async () => {
  const br = await L.launch(); const errs = [];
  const u = await L.newUser("lorainfo-" + MODE);
  const p = await L.open(br, MOBILE ? { width: 390, height: 844, mobile: true, errs } : { width: 1366, height: 860, errs, nullLS: NOSTORE });
  await L.login(p, u);
  await L.pickMode(p, "comfy"); await sleep(1500);
  if (MOBILE) { await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); }); await sleep(300); }
  await p.evaluate(() => document.querySelector("#side-tab-loras")?.click());
  await p.waitForSelector(".lora-page .lp-card", { timeout: 15000 }); await sleep(1500);
  const openInfoFor = async (name) => { await p.evaluate((n) => { const c = [...document.querySelectorAll(".lora-page [data-id]")].find((e) => e.querySelector(".lp-name")?.textContent.trim() === n); c?.querySelector('[data-l="info"]')?.click(); }, name); await p.waitForSelector(".lp-pop"); await sleep(700); };
  check("ⓘ button on every grid card", await p.evaluate(() => { const c = [...document.querySelectorAll(".lp-card")]; return c.length === 2 && c.every((e) => e.querySelector('[data-l="info"]')); }));
  await openInfoFor("pixel_art");
  const txt = () => p.$eval(".lp-pop", (e) => e.innerText);
  let t = await txt();
  check("popover shows the Civitai author as a profile link", await p.evaluate(() => { const a = [...document.querySelectorAll(".lp-pop .lp-kv a")].find((x) => x.textContent === "artist"); return !!a && a.href === "https://civitai.com/user/artist" && a.target === "_blank"; }));
  check("popover shows model + version names, base model, source link", /Pixel Hero/.test(t) && /v1\.0/.test(t) && /SDXL/.test(t) && /Civitai page/.test(t));
  await p.waitForFunction(() => document.querySelector(".lp-pop-img img"), { timeout: 8000 }).catch(() => {});
  check("preview image loaded through the helper (blob)", await p.evaluate(() => (document.querySelector(".lp-pop-img img")?.src || "").startsWith("blob:")));
  check("prev/next for multiple previews", await p.evaluate(() => !!document.querySelector('.lp-pop [data-i="next"]') && /1 \/ 2/.test(document.querySelector(".lp-nav-n")?.textContent || "")));
  await p.evaluate(() => document.querySelector('.lp-pop [data-i="next"]')?.click()); await sleep(700);
  check("next shows image 2", await p.evaluate(() => /2 \/ 2/.test(document.querySelector(".lp-nav-n")?.textContent || "") && (document.querySelector(".lp-pop-img img")?.src || "").startsWith("blob:")));
  check("description as plain text with a safe link, no scripts", await p.evaluate(() => { const d = document.querySelector(".lp-pop-desc"); const a = d?.querySelector("a"); return !!d && /Model page: artist bad/.test(d.textContent) && !d.querySelector("script") && !!a && /^https:\/\/civitai\.com\/user\/artist/.test(a.href); }));
  check("full Civitai tag list as chips", await p.evaluate(() => [...document.querySelectorAll(".lp-pop .lp-tag:not(.train)")].map((e) => e.textContent).join(",") === "pixel art,style,game"));
  check("trigger words shown", /Trigger words/.test(t) && /pixel hero/.test(t));
  await p.screenshot({ path: SHOT("info") });
  await p.keyboard.press("Escape"); await sleep(300);
  check("Esc closes the popover (not the library)", !(await p.$(".lp-pop")) && !!(await p.$(".lora-page")));
  // local-only LoRA: header info, training tags, edit
  await openInfoFor("add_detail");
  t = await txt();
  check("local LoRA: says no author / offers edit", /Unknown/.test(t) && /✎ Edit/.test(t));
  await p.evaluate(() => document.querySelector('.lp-pop [data-i="train"]')?.click()); await sleep(300);
  check("training tags in a collapsible section with counts", await p.evaluate(() => { const ts = [...document.querySelectorAll(".lp-pop .lp-tag.train")]; return ts.length === 2 && /30/.test(ts[0].innerText) && /detailed/.test(ts[0].innerText); }));
  await p.evaluate(() => { const i = document.querySelector('.lp-pop [data-ip="tq"]'); i.value = "intr"; i.dispatchEvent(new Event("input", { bubbles: true })); }); await sleep(300);
  check("training tag filter", await p.evaluate(() => document.querySelectorAll(".lp-pop .lp-tag.train").length === 1));
  await p.evaluate(() => { const i = document.querySelector('.lp-pop [data-ip="tq"]'); i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); }); await sleep(200);
  await p.evaluate(() => [...document.querySelectorAll('.lp-pop [data-i="tadd"]')].find((b) => b.dataset.t === "intricate")?.click()); await sleep(600);
  const lib = await fetch(L.HELPER + "/api/loras", { headers: { Authorization: "Bearer modes-token" } }).then((r) => r.json());
  check("tap a training tag adds it to the trigger words (saved on the rig)", lib.items.find((x) => x.name === "add_detail").triggers.some((w) => w.w === "intricate" && w.on));
  await p.evaluate(() => [...document.querySelectorAll('.lp-pop [data-i="tprompt"]')].find((b) => b.dataset.t === "detailed")?.click()); await sleep(300);
  check("＋P adds the tag to the prompt", await p.$eval("#input", (e) => /detailed/.test(e.value)));
  await p.evaluate(() => document.querySelector('.lp-pop [data-i="edit"]')?.click()); await sleep(300);
  await p.evaluate(() => { document.querySelector('.lp-pop [data-ip="author"]').value = '<img src=x onerror="window.__xss=1">Artist'; document.querySelector('.lp-pop [data-ip="desc"]').value = "My own notes <script>window.__xss=1</script>"; });
  await p.evaluate(() => document.querySelector('.lp-pop [data-i="save"]')?.click()); await sleep(800);
  t = await txt();
  check("edited author/description shown as text, no HTML executed", /Artist/.test(t) && /My own notes/.test(t) && !(await p.evaluate(() => window.__xss)) && !(await p.$(".lp-pop img[src=x]")) && !(await p.$(".lp-pop script")));
  await p.screenshot({ path: SHOT("info-local") });
  await p.evaluate(() => document.querySelector(".lp-pop-scrim")?.click()); await sleep(300);
  check("tap outside closes", !(await p.$(".lp-pop")));
  // list view
  await p.evaluate(() => document.querySelector('.lora-page [data-l="layout"]')?.click()); await sleep(400);
  check("ⓘ button on list rows", await p.evaluate(() => { const r = [...document.querySelectorAll(".lp-row")]; return r.length === 2 && r.every((e) => e.querySelector('[data-l="info"]')); }));
  await p.evaluate(() => document.querySelector('.lp-row [data-l="info"]')?.click()); await sleep(500);
  check("list ⓘ opens the popover", !!(await p.$(".lp-pop")));
  await p.evaluate(() => document.querySelector('.lp-pop [data-i="close"]')?.click()); await sleep(200);
  // browse
  await p.evaluate(() => document.querySelector('.lora-page [data-l="tab"][data-t="browse"]')?.click());
  await p.waitForFunction(() => document.querySelectorAll(".lp-bcard").length >= 2, { timeout: 15000 }); await sleep(500);
  check("ⓘ button on Browse cards", await p.evaluate(() => [...document.querySelectorAll(".lp-bcard")].every((e) => e.querySelector('[data-l="info"]'))));
  // the default sort is Most downloaded since 1.7.7, so the first card isn't Pixel Hero any more: pick it by name
  await p.evaluate(() => [...document.querySelectorAll(".lp-bcard")].find((e) => /Pixel Hero/.test(e.querySelector(".lp-name")?.textContent || ""))?.querySelector('[data-l="info"]')?.click()); await p.waitForSelector(".lp-pop"); await sleep(800);
  check("Browse ⓘ shows author and description", await p.evaluate(() => /tester/.test(document.querySelector(".lp-pop").innerText) && /Great pixel art|Glow/.test(document.querySelector(".lp-pop-desc")?.textContent || "")));
  await p.evaluate(() => document.querySelector('.lp-pop [data-i="close"]')?.click()); await sleep(200);
  await p.evaluate(() => document.querySelector('.lora-page [data-l="close"]')?.click()); await sleep(300);
  // settings panel
  await p.evaluate(() => document.querySelector('#comfy-strip [data-a="panel"]')?.click()); await sleep(800);
  await p.evaluate(() => document.querySelector(".cf-panel .cf-add-lora")?.click()); await sleep(400);
  await p.select(".cf-panel .cf-lora select", "pixel_art.safetensors"); await sleep(600);
  check("ⓘ on the LoRA row in ⚙ Settings", !!(await p.$('.cf-panel [data-p="lorainfo"][data-name="pixel_art.safetensors"]')));
  await p.evaluate(() => document.querySelector('.cf-panel [data-p="lorainfo"]')?.click()); await p.waitForSelector(".lp-pop"); await sleep(600);
  check("Settings ⓘ opens the popover", /Pixel Hero/.test(await txt()));
  check("no page errors", errs.length === 0, errs.slice(0, 4).join(" | "));
  await br.close();
  console.log(L.fails ? `\n${L.fails} FAILED` : "\nALL PASS");
  process.exit(L.fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
