// e2e: vault locked → prompts/titles hidden → unlock → real prompt and chat title back, without reload;
// "Lock everywhere" from elsewhere hides them again (status poll).
// usage: SITE=... HELPER=... node tests/e2e/vault-unlock.cjs   (ai-image harness servers; vault is switched to password mode)
const L = require("./lib.cjs");
const { sleep, admin, check } = L;
const H = L.HELPER, PW = "lock-test-pass-123";
const hapi = (path, body) => fetch(H + path, { method: body ? "POST" : "GET", headers: { Authorization: "Bearer modes-token", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
const snap = (p) => p.evaluate(() => ({
  cards: [...document.querySelectorAll(".cf-card .cf-prompt")].map((e) => e.textContent.trim().slice(0, 50)),
  side: [...document.querySelectorAll("#conv-list .conv .title")].map((e) => e.textContent.trim().slice(0, 40)),
  ai: [...document.querySelectorAll(".ai-img .ai-prompt")].map((e) => e.textContent.trim().slice(0, 50)),
  aiFig: [...document.querySelectorAll(".ai-img .ai-fig")].map((b) => (b.querySelector("img")?.getAttribute("src") || "").slice(0, 5) + (b.classList.contains("locked") ? "L" : "")),
  lockbar: document.querySelector(".gal-lockbar")?.textContent.trim() || "",
  tiles: [...document.querySelectorAll(".gal-tile")].map((t) => (t.classList.contains("locked") ? "L:" : "") + (t.getAttribute("title") || "")).slice(0, 6),
  lb: document.querySelector(".gal-lb-prompt")?.textContent.trim().slice(0, 50) || "",
}));
(async () => {
  const det = await hapi("/api/comfyui/vault/detect", {});
  const en = await hapi("/api/comfyui/vault/config", { mode: "password", password: PW, acknowledge: true, idleMinutes: 15, outputDir: det.outputDir, tempDir: det.tempDir, inputDir: det.inputDir });
  console.log("vault", en.mode, en.hidePrompts, en.error || "");
  const u = await L.newUser("vaultfix");
  await admin("PATCH", `/rest/v1/user_settings?user_id=eq.${u.user.id}`, { comfy_prefs: { params: { ckpt: "dreamshaper_8.safetensors", sampler: "euler", scheduler: "normal", steps: 4, cfg: 6, negative: "blurry", width: 512, height: 512, loras: [], batch: 1, seedMode: "random" } } });
  const br = await L.launch(); const errs = [];
  const p = await L.open(br, { width: 1366, height: 860, errs });
  try {
    await L.login(p, u);
    await p.waitForFunction(() => document.querySelector("#send")?.title === "Send", { timeout: 20000 }); await sleep(800);
    await L.pickMode(p, "comfy"); await sleep(1500);
    const unl = async () => {
      let b = await p.$('#gallery-list [data-gl="unlock"], .cf-locked [data-a="unlock"]');
      if (!b) { await p.evaluate(() => document.querySelector("#side-tab-gallery")?.click()); await sleep(800); b = await p.$('#gallery-list [data-gl="unlock"]'); }
      if (b) await b.evaluate((e) => e.click()); else console.log("no unlock button");
      await p.waitForSelector(".cf-modal-ov .vu-pw", { visible: true, timeout: 10000 });
      await p.type(".cf-modal-ov .vu-pw", PW); await p.keyboard.press("Enter"); await sleep(1500);
    };
    await p.evaluate(() => document.querySelector("#side-tab-gallery")?.click()); await sleep(800);
    console.log("start", JSON.stringify(await snap(p)));
    await unl();
    await p.evaluate(() => document.querySelector("#side-tab-chats")?.click()); await sleep(500);
    await p.send("a red fox in snow"); await sleep(8000);
    console.log("after gen", JSON.stringify(await snap(p)));
    await sleep(2000); console.log("after gen +2s", JSON.stringify(await snap(p)));
    await L.pickMode(p, "chat"); await sleep(1000);
    await p.send("draw a fox in the vault"); await sleep(12000); console.log("chat text", (await p.text()).slice(0,300));
    await p.waitForFunction(() => document.querySelector("#messages .ai-img .ai-fig"), { timeout: 90000 }).catch(() => {});
    await p.waitIdle(90000).catch(() => {}); await sleep(3000);
    console.log("ai", JSON.stringify(await snap(p)));
    await hapi("/api/comfyui/vault/lock", { all: true });
    await sleep(1000);
    await L.pickMode(p, "comfy"); await sleep(1500);
    await p.evaluate(() => document.querySelector("#side-tab-gallery")?.click()); await sleep(1000);
    console.log("locked", JSON.stringify(await snap(p)));
    await p.reload({ waitUntil: "networkidle2" }); await sleep(4000);
    await L.pickMode(p, "comfy"); await sleep(1500);
    await p.evaluate(() => document.querySelector("#side-tab-chats")?.click()); await sleep(400);
    await p.evaluate(() => document.querySelector("#conv-list .conv")?.click()); await sleep(2500);
    let S = await snap(p); console.log("reloaded locked", JSON.stringify(S));
    check("locked: card prompt hidden, sidebar title Private image", S.cards.some((c) => /Prompt hidden/.test(c)) && S.side.every((t) => t === "Private image"), JSON.stringify(S));
    await unl(); await sleep(3000);
    console.log("unlocked gallery", JSON.stringify(await snap(p)));
    await p.evaluate(() => document.querySelector("#side-tab-chats")?.click()); await sleep(500);
    await p.evaluate(() => document.querySelector("#conv-list .conv")?.click()); await sleep(2500);
    S = await snap(p); console.log("unlocked chats", JSON.stringify(S));
    check("after unlock: card prompt and sidebar title show the real prompt", S.cards.includes("a red fox in snow") && S.side.includes("a red fox in snow"), JSON.stringify(S));
    await hapi("/api/comfyui/vault/lock", { all: true }); await sleep(24000);
    S = await snap(p); console.log("locked elsewhere (poll)", JSON.stringify(S));
    check("locked elsewhere: prompt and title hidden again without reload", S.cards.some((c) => /Prompt hidden/.test(c)) && S.side.every((t) => t === "Private image"), JSON.stringify(S));
    await p.evaluate(() => document.querySelector("#side-tab-gallery")?.click()); await sleep(800);
    console.log("locked elsewhere gallery", JSON.stringify(await snap(p)));
    await L.pickMode(p, "chat"); await sleep(2500);
    console.log("unlocked ai chat", JSON.stringify(await snap(p)));
    console.log("errors:", errs.join(" | ") || "none");
  } finally { await br.close(); }
  process.exit(L.fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
