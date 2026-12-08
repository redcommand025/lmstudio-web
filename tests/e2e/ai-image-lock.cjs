// e2e (1.6.7 bug pass): the AI's images in a chat with the password vault on. Usage: node tests/e2e/ai-image-lock.cjs desktop|nostorage
// Servers: the ai-image harness (SITE, HELPER, COMFY, LM env; see README). Checks: on a browser with no storage the inline
// preview uses the vault session kept in memory (before, it only looked in sessionStorage and stayed "Locked"); locking the
// vault (gallery 🔒) removes the decrypted previews from the chat, and unlocking brings them back.
process.env.SITE = process.env.SITE || "http://localhost:8396/";
process.env.HELPER = process.env.HELPER || "http://localhost:8999";
const L = require("./lib.cjs");
const { check, sleep, admin } = L;
const ARG = process.argv[2] || "desktop", NOSTORE = ARG === "nostorage";
const H = process.env.HELPER, PW = "lock-test-pass-123";
const hapi = (path, body) => fetch(H + path, { method: body ? "POST" : "GET", headers: { Authorization: "Bearer modes-token", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
const figs = (p) => p.$$eval("#messages .ai-img .ai-fig", (els) => els.map((b) => ({ src: b.querySelector("img")?.getAttribute("src") || "", state: b.dataset.state || "", locked: b.classList.contains("locked") })));
(async () => {
  const det = await hapi("/api/comfyui/vault/detect", {});
  const en = await hapi("/api/comfyui/vault/config", { mode: "password", password: PW, acknowledge: true, idleMinutes: 15, outputDir: det.outputDir, tempDir: det.tempDir, inputDir: det.inputDir });
  check("vault in password mode", en.mode === "password" && !!en.session, JSON.stringify({ mode: en.mode, err: en.error }));
  const u = await L.newUser("ailock-" + ARG);
  await admin("PATCH", `/rest/v1/user_settings?user_id=eq.${u.user.id}`, { comfy_prefs: { params: { ckpt: "dreamshaper_8.safetensors", sampler: "euler", scheduler: "normal", steps: 8, cfg: 6, negative: "blurry", width: 512, height: 512, loras: [], batch: 1, seedMode: "random" } } });
  const br = await L.launch(); const errs = [];
  const p = await L.open(br, { width: 1366, height: 860, nullLS: NOSTORE, errs });
  try {
    await L.login(p, u);
    await p.waitForFunction(() => document.querySelector("#send")?.title === "Send", { timeout: 20000 }); await sleep(800);
    await p.send("draw a fox in the vault");
    await p.waitForFunction(() => document.querySelector("#messages .ai-img .ai-fig"), { timeout: 90000 });
    await p.waitIdle(90000); await sleep(2500);
    let f = await figs(p);
    check("before unlocking, the preview is locked (no session in this browser)", f.length && f.every((x) => x.locked && !x.src), JSON.stringify(f));
    // Unlock through the page's own unlock box (gallery → 🔒 Unlock), as the user would.
    await p.evaluate(() => window.LMWLazy?.need("comfy"));
    await p.evaluate(() => document.querySelector("#messages .ai-img .ai-fig")?.click());
    await p.waitForSelector('.cf-lightbox [data-lb="unlock"]', { visible: true, timeout: 20000 });
    await p.click('.cf-lightbox [data-lb="unlock"]');
    await p.waitForSelector(".cf-modal-ov .vu-pw", { visible: true, timeout: 20000 });
    await p.type(".cf-modal-ov .vu-pw", PW); await p.keyboard.press("Enter");
    await p.waitForFunction(() => [...document.querySelectorAll("#messages .ai-img .ai-fig img")].some((i) => (i.getAttribute("src") || "").startsWith("blob:")), { timeout: 20000 }).catch(() => {});
    await p.keyboard.press("Escape"); await sleep(800);
    f = await figs(p);
    check("after unlocking, the inline preview shows (session from memory on no-storage)", f.some((x) => x.src.startsWith("blob:") && !x.locked), JSON.stringify(f));
    // Lock again from the page.
    // Lock again from the page: ComfyUI mode → Gallery tab → Lock (the chat with the AI image stays in the DOM).
    const before = await figs(p);
    await L.pickMode(p, "comfy"); await sleep(1200);
    await p.evaluate(() => document.querySelector("#side-tab-gallery")?.click());
    await p.waitForSelector('#gallery-list [data-gl="lock"]', { timeout: 20000 });
    await p.evaluate(() => document.querySelector('#gallery-list [data-gl="lock"]').click());
    await sleep(1500);
    const blobGone = await p.evaluate((u) => fetch(u).then(() => false, () => true), before.find((x) => x.src)?.src || "blob:x");
    check("locking revokes the decrypted blob URL", blobGone);
    await L.pickMode(p, "chat"); await sleep(1500);
    await p.evaluate(() => document.querySelector("#chat-list .conv, .conv")?.click());
    await p.waitForFunction(() => document.querySelector("#messages .ai-img .ai-fig"), { timeout: 20000 }); await sleep(2500);
    f = await figs(p);
    check("after locking, the chat shows the image locked again", f.length && f.every((x) => x.locked && !x.src), JSON.stringify(f));
    console.log("errors:", errs.join(" | ") || "none");
    check("no page errors", !errs.filter((e) => !/40[13]|423/.test(e)).length);
  } finally {
    await hapi("/api/comfyui/vault/config", { mode: "off", password: PW }).catch(() => {});
    await br.close();
  }
  process.exit(L.fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
