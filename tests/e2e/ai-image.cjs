// e2e: "Let AI make images" (generate_image tool, helper 1.6.5). Usage: node tests/e2e/ai-image.cjs desktop|mobile|nostorage
// Needs /workspace/lmweb-ai-image-tests/start.sh (site :8396, fake LM Studio :1496 that calls generate_image for a message
// starting with "draw", mock ComfyUI :8389, helper :8999) and a Supabase service key (see lib.cjs).
//   SITE=http://localhost:8396/ HELPER=http://localhost:8999 node tests/e2e/ai-image.cjs mobile
// Checks: inline preview, lightbox, gallery row, progress, regenerate, open in ComfyUI mode, persisted after reload, setting
// off, older helper (no aiImage), chat running in the tab, agent mode, ComfyUI down, a rig run with the browser closed.
// `mobile` also saves /workspace/screens-lmweb/ai-image-tool.png.
process.env.SITE = process.env.SITE || "http://localhost:8396/";
process.env.HELPER = process.env.HELPER || "http://localhost:8999";
const L = require("./lib.cjs");
const { check, sleep, admin } = L;
const ARG = process.argv[2] || "desktop";
const MOBILE = ARG === "mobile", NOSTORE = ARG === "nostorage";
const H = process.env.HELPER, LM = process.env.LM || "http://127.0.0.1:1496";
const hapi = (path, body) => fetch(H + path, { method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + "modes-token", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
const lm = (p) => fetch(LM + p).then((r) => r.text()).then((t) => { try { return JSON.parse(t); } catch { return t; } });
const waitFor = (p, fn, arg, ms = 45000) => p.waitForFunction(fn, { timeout: ms }, arg);
const blocks = (p) => p.$$eval("#messages .ai-img", (els) => els.map((e) => ({ figs: e.querySelectorAll(".ai-fig").length, loaded: [...e.querySelectorAll(".ai-fig img")].filter((i) => i.complete && i.naturalWidth > 0).length, cap: e.querySelector(".ai-prompt")?.textContent || "", meta: e.querySelector(".ai-meta")?.textContent || "", acts: [...e.querySelectorAll(".ai-acts button")].map((b) => b.textContent.trim()) })));
const gens = async (uid) => (await admin("GET", `/rest/v1/comfy_generations?user_id=eq.${uid}&select=id,conversation_id,status,params,images,prompt_id&order=created_at`))[1];
const enter = async (pg, u) => { if (NOSTORE) { await pg.goto(L.SITE, { waitUntil: "networkidle2" }); await pg.waitForSelector("#auth-email", { visible: true, timeout: 20000 }); await sleep(500); await L.login(pg, u); } else { await pg.goto(L.SITE, { waitUntil: "networkidle2" }); await pg.waitForSelector("#app-view:not(.hidden)"); await sleep(1200); } if ((await pg.$eval("#send", (e) => e.title)) !== "Send") await pickMode(pg, "chat"); };
const pickMode = async (p, mode) => { await p.click("#mode-btn"); await p.waitForSelector(`#mode-menu:not(.hidden) .mode-opt[data-mode="${mode}"]`); await p.click(`#mode-menu .mode-opt[data-mode="${mode}"]`); await sleep(700); };
async function setting(p, value) {
  await p.evaluate(() => document.querySelector("#open-settings").click());
  await p.waitForSelector("#settings:not(.hidden)"); await sleep(300);
  await p.evaluate(() => { document.querySelector("#set-long").open = true; });
  const vis = await p.$eval("#lc-image-row", (e) => !e.classList.contains("hidden"));
  if (value && vis) { await p.select("#lc-image", value); await sleep(900); }
  await p.evaluate((v) => document.querySelector(v ? '#settings button[type=submit]' : "#settings-cancel").click(), !!(value && vis)); await sleep(900);
  return vis;
}

(async () => {
  const u = await L.newUser("aiimg-" + ARG + "-" + Date.now().toString(36));
  const uid = u.user.id;
  await admin("PATCH", `/rest/v1/user_settings?user_id=eq.${uid}`, { comfy_prefs: { params: { ckpt: "dreamshaper_8.safetensors", sampler: "euler", scheduler: "normal", steps: 8, cfg: 6, negative: "blurry", width: 512, height: 512, loras: [], batch: 1, seed: -1, seedMode: "random" } } });
  const br = await L.launch();
  const errs = [];
  const p = await L.open(br, { width: MOBILE ? 390 : 1366, height: MOBILE ? 844 : 860, mobile: MOBILE, nullLS: NOSTORE, errs });
  try {
    await L.login(p, u);
    await waitFor(p, () => document.querySelector("#send")?.title === "Send", null, 20000);
    await sleep(800);

    // --- A. setting visible with a 1.6.5 helper ---
    check("Settings → Let AI make images is shown (helper has it)", await setting(p, null));
    await lm("/__reset");

    // --- B. ask for a picture in normal chat (rig run) ---
    const seen = new Set();
    const sampler = setInterval(() => p.evaluate(() => { const t = document.body.innerText; return [/Making an image/.test(t), /Generating image|Waiting in ComfyUI|Sending to ComfyUI|Starting image/.test(t)]; }).then((r) => { if (r[0]) seen.add("making"); if (r[1]) seen.add("phase"); }).catch(() => {}), 120);
    await p.send("draw a red fox portrait");
    await waitFor(p, () => document.querySelector("#messages .ai-img .ai-fig img[src]"), null, 60000);
    await p.waitIdle(60000); clearInterval(sampler);
    await waitFor(p, () => [...document.querySelectorAll("#messages .row.assistant")].some((r) => /Here is your image/.test(r.innerText)), null, 20000);
    await waitFor(p, () => { const i = document.querySelector("#messages .ai-fig img"); return i && i.complete && i.naturalWidth > 0; }, null, 20000);
    let bl = await blocks(p);
    check("the image shows inline under the reply (light preview loaded)", bl.length === 1 && bl[0].figs === 1 && bl[0].loaded === 1, JSON.stringify(bl));
    check("caption shows the prompt, seed and size; has Regenerate + Open in ComfyUI", /red fox portrait/.test(bl[0]?.cap) && /seed \d+/.test(bl[0]?.meta) && /512×768/.test(bl[0]?.meta) && bl[0].acts.length === 2, JSON.stringify(bl[0]));
    check("the progress bar showed the image step while it ran", seen.has("making") || seen.has("phase"), [...seen].join());
    check("the chat has the 🖼 chip with the prompt", await p.$$eval("#messages .ctx-chip", (e) => e.some((x) => /🖼 Image: .*red fox/.test(x.textContent))));
    const st = await lm("/__stats");
    check("the model was offered the generate_image tool and called it once", st.withImageTool >= 1 && st.calls.length === 1 && /red fox/.test(st.calls[0].prompt), JSON.stringify(st.calls));
    let g = await gens(uid);
    check("saved to the gallery (comfy_generations) under the chat, as the user", g.length === 1 && g[0].status === "done" && g[0].params.source === "ai" && g[0].images.length === 1 && g[0].params.ckpt === "dreamshaper_8.safetensors" && g[0].params.height === 768, JSON.stringify(g[0] || null).slice(0, 300));
    const conv = g[0]?.conversation_id;
    const msgs = await L.msgsOf(conv);
    const am = msgs.find((m) => m.role === "assistant");
    check("the reply stores only a small record (ids, prompt), no image bytes", am?.meta?.tools?.[0]?.image?.gen === g[0]?.id && JSON.stringify(am.meta).length < 1200 && !/data:image/.test(JSON.stringify(am.meta)), JSON.stringify(am?.meta || null).slice(0, 200));
    if (MOBILE) { await p.evaluate(() => { const b = document.querySelector("#messages .ai-img"); b?.scrollIntoView({ block: "center" }); }); await sleep(500); await p.screenshot({ path: "/workspace/screens-lmweb/ai-image-tool.png" }); }

    // --- C. opens in the lightbox with the full image ---
    await p.click("#messages .ai-fig");
    await waitFor(p, () => document.querySelector(".cf-lightbox img"), null, 30000);
    await waitFor(p, () => { const i = document.querySelector(".cf-lightbox .gal-lb-stage img"); return i && i.complete && i.naturalWidth > 0; }, null, 30000);
    check("tap → the viewer opens with the full image and the prompt", await p.$eval(".cf-lightbox", (e) => /red fox portrait/.test(e.innerText)));
    await p.keyboard.press("Escape"); await sleep(400);
    if (await p.$(".cf-lightbox")) await p.click(".cf-lb-close");
    check("viewer closes", !(await p.$(".cf-lightbox")));

    // --- D. Regenerate adds another, saved too ---
    await p.click("#messages .ai-acts [data-a=regen]");
    await waitFor(p, () => document.querySelectorAll("#messages .ai-img").length === 2, null, 60000);
    await waitFor(p, () => [...document.querySelectorAll("#messages .ai-fig img")].filter((i) => i.complete && i.naturalWidth > 0).length === 2, null, 30000);
    g = await gens(uid);
    check("↻ Regenerate makes a second image (same prompt, new seed) and saves it", g.length === 2 && g[1].params.positive === g[0].params.positive && g[1].params.seed !== g[0].params.seed, JSON.stringify(g.map((x) => x.params.seed)));
    await sleep(800);
    const am2 = (await L.msgsOf(conv)).find((m) => m.role === "assistant");
    check("…and is kept with the reply after a reload", (am2?.meta?.tools || []).filter((t) => t.image).length === 2);

    // --- E. reload: still inline ---
    await p.reload({ waitUntil: "networkidle2" }); await sleep(1500);
    if (NOSTORE) { await L.login(p, u).catch(() => {}); }
    await p.evaluate((id) => document.querySelector(`#conv-list .conv[data-id="${id}"]`).click(), conv); await sleep(1500);
    await waitFor(p, () => document.querySelectorAll("#messages .ai-img").length === 2, null, 30000);
    await waitFor(p, () => [...document.querySelectorAll("#messages .ai-fig img")].filter((i) => i.complete && i.naturalWidth > 0).length === 2, null, 30000);
    check("after a reload the images are still there (from the saved record)", (await blocks(p)).length === 2);

    // --- F. Open in ComfyUI mode ---
    await p.click("#messages .ai-img [data-a=comfy]");
    await waitFor(p, () => document.querySelector("#input")?.value.includes("red fox portrait"), null, 30000);
    check("🎨 Open in ComfyUI mode switches mode and loads the prompt + seed", (await p.$eval("#mode-btn", (e) => e.innerText)).toLowerCase().includes("comfy"));
    await sleep(500);
    // gallery shows the AI images
        await pickMode(p, "chat");

    // --- G. setting off → not offered ---
    await lm("/__reset");
    await setting(p, "off");
    await p.evaluate(() => document.querySelector("#new-chat").click()); await sleep(500);
    await p.send("draw a cat"); await p.waitIdle(30000); await sleep(500);
    const st2 = await lm("/__stats");
    check("setting Off → the model isn't offered the tool; no image", st2.withImageTool === 0 && (await blocks(p)).length === 0);
    await setting(p, "auto");

    // --- H. ComfyUI down ---
    const upstream = process.env.COMFY || "http://127.0.0.1:8389";
    await hapi("/api/comfyui/config", { url: "http://127.0.0.1:9" });
    await p.evaluate(() => document.querySelector("#new-chat").click()); await sleep(500);
    await p.send("draw a dog"); await p.waitIdle(60000);
    await waitFor(p, () => [...document.querySelectorAll("#messages .row.assistant")].some((r) => /couldn't make the image/.test(r.innerText)), null, 30000);
    check("ComfyUI down → the chat says so (model got a clear error)", await p.$$eval("#messages .row.assistant", (r) => r.some((x) => /ComfyUI isn't running/.test(x.innerText))));
    check("…no image block, no gallery row", (await blocks(p)).length === 0 && (await gens(uid)).length === 2);
    await hapi("/api/comfyui/config", { url: upstream });

    // --- I. older helper (no aiImage): hidden, never offered ---
    await lm("/__reset");
    const p2 = await L.open(br, { width: 1366, height: 860, nullLS: NOSTORE, errs });
    await p2.evaluateOnNewDocument(() => { const of = window.fetch; window.fetch = async (u, o) => { const r = await of(u, o); if (String(u).endsWith("/health")) { const j = await r.clone().json().catch(() => null); if (j) { delete j.aiImage; delete j.aiImageReady; return new Response(JSON.stringify(j), { status: 200, headers: { "Content-Type": "application/json" } }); } } return r; }; });
    await enter(p2, u); await waitFor(p2, () => document.querySelector("#send")?.title === "Send", null, 20000).catch(async (e) => { console.log("DIAG", await p2.evaluate(() => JSON.stringify({ t: document.querySelector("#send")?.title, auth: !document.querySelector("#auth-view").classList.contains("hidden"), app: !document.querySelector("#app-view").classList.contains("hidden"), url: location.href })), errs.slice(-3)); throw e; });
    const visOld = await setting(p2, null);
    check("older helper → the setting is hidden", !visOld);
    await p2.send("draw a bird"); await p2.waitIdle(30000); await sleep(400);
    check("older helper → the model isn't offered the tool and nothing breaks", (await lm("/__stats")).withImageTool === 0 && (await blocks(p2)).length === 0 && errs.filter((e) => /aiimage|generate_image/.test(e)).length === 0);
    await p2.close();

    // --- J. chat running in this tab (helper without rig runs) ---
    await lm("/__reset");
    const p3 = await L.open(br, { width: 1366, height: 860, nullLS: NOSTORE, intab: true, errs });
    await enter(p3, u); await waitFor(p3, () => document.querySelector("#send")?.title === "Send", null, 20000);
    await p3.send("draw a fish");
    await waitFor(p3, () => document.querySelector("#messages .ai-fig img[src]"), null, 60000); await p3.waitIdle(60000);
    await waitFor(p3, () => { const i = document.querySelector("#messages .ai-fig img"); return i && i.complete && i.naturalWidth > 0; }, null, 20000);
    const g3 = (await gens(uid)).filter((x) => /fish/.test(x.params.positive || ""));
    check("chat running in the tab: image inline and gallery row saved by the tab", (await blocks(p3)).length === 1 && g3.length === 1 && g3[0].params.source === "ai", JSON.stringify(g3.map((x) => x.params.positive)));
    const am3 = (await L.msgsOf(g3[0]?.conversation_id)).find((m) => m.role === "assistant");
    check("…and the saved reply has the record", am3?.meta?.tools?.[0]?.image?.gen === g3[0]?.id);
    await p3.close();

    // --- K. agent mode (rig run): the tool card shows the image ---
    await pickMode(p, "agent");
    await p.send("draw an owl");
    await waitFor(p, () => document.querySelector("#messages .tool-card .ai-fig img[src], #messages .tc .ai-fig img[src], #messages .ai-fig img[src]"), null, 90000);
    await p.waitIdle(60000).catch(() => {});
    await waitFor(p, () => { const i = document.querySelector("#messages .ai-fig img"); return i && i.complete && i.naturalWidth > 0; }, null, 20000);
    const inCard = await p.$eval("#messages .ai-img", (e) => !!e.closest("[class*=tc], [class*=tool]"));
    check("agent mode: the tool card shows the image inline", (await blocks(p)).length >= 1 && inCard);
    const ga = (await gens(uid)).filter((x) => /owl/.test(x.params.positive || ""));
    check("agent mode: saved to the gallery", ga.length === 1);
    await pickMode(p, "chat");

    // --- L. rig run keeps going with the browser closed ---
    await p.evaluate(() => document.querySelector("#new-chat").click()); await sleep(500);
    const before = (await gens(uid)).length;
    await p.send("draw a slow dragon");
    await sleep(2500);
    await p.close();
    await waitFor0(async () => (await gens(uid)).length > before, 60000);
    const gl = (await gens(uid)).find((x) => /slow dragon/.test(x.params.positive || ""));
    let al = null; for (let i = 0; i < 40 && gl && !al?.meta?.tools; i++) { al = (await L.msgsOf(gl.conversation_id)).find((m) => m.role === "assistant"); if (!al?.meta?.tools) await sleep(750); }
    check("browser closed mid-image: the rig run still finished, saved the gallery row and the reply", !!gl && /Here is your image/.test(al?.content || "") && al?.meta?.tools?.[0]?.image?.gen === gl.id, JSON.stringify(al?.meta || null).slice(0, 160));
    const p4 = await L.open(br, { width: 1366, height: 860, nullLS: NOSTORE, errs });
    await enter(p4, u);
    await p4.evaluate((id) => document.querySelector(`#conv-list .conv[data-id="${id}"]`).click(), gl.conversation_id); await sleep(1500);
    await waitFor(p4, () => document.querySelector("#messages .ai-fig img[src]"), null, 30000);
    check("…and when the page comes back the image is shown", (await blocks(p4)).length === 1);
    await p4.close();
    check("no page errors", errs.length === 0, errs.slice(0, 3).join(" | "));
  } catch (e) { check("test crashed: " + e.message.slice(0, 200), false); console.error(e); }
  await br.close();
  console.log(L.fails ? `\n${L.fails} FAILED` : "\nAll passed");
  process.exit(L.fails ? 1 : 0);
})();
async function waitFor0(fn, ms) { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(500); } return false; }
