// v2.5.0 e2e: Native Roleplay Mode (desktop 1366x860 & mobile 390x844, nullLS: true)
// Usage: NODE_PATH=/workspace/lmweb-inputfix-scratch/node_modules node tests/e2e/roleplay.cjs desktop|mobile
const L = require("./lib.cjs");
const fs = require("fs");
const path = require("path");
const http = require("http");
const os = require("os");
const { spawn } = require("child_process");
const { check, sleep, admin } = L;

const MOBILE = process.argv[2] === "mobile";
const TAG = MOBILE ? "mobile" : "desktop";
const VIEW = MOBILE ? { width: 390, height: 844 } : { width: 1366, height: 860 };
const SHOT_DIR = "/workspace/lmweb-roleplay-notes";
const REPO = path.resolve(__dirname, "../..");

const SITE_PORT = MOBILE ? 8699 : 8698;
const LM_PORT = MOBILE ? 1699 : 1698;
const COMFY_PORT = MOBILE ? 8599 : 8598;
const HELPER_PORT = MOBILE ? 8999 : 8998;
const SITE_URL = `http://127.0.0.1:${SITE_PORT}/`;
const HELPER_URL = `http://127.0.0.1:${HELPER_PORT}`;
const TOKEN = "rp-e2e-token";

process.env.SITE = SITE_URL;
process.env.HELPER = HELPER_URL;

const pids = [];
function killPids() {
  for (const pid of pids.splice(0)) {
    try { process.kill(pid, "SIGTERM"); } catch {}
  }
}

async function waitPort(url, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch(url); if (r.status < 500) return; } catch {}
    await sleep(150);
  }
  throw new Error("Timed out waiting for " + url);
}

async function startServers() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-rp-e2e-"));
  const home = path.join(tmp, "home");
  const comfyDir = path.join(tmp, "comfy");
  fs.mkdirSync(path.join(home, "ws"), { recursive: true });
  fs.mkdirSync(comfyDir, { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    token: TOKEN, lmstudioUrl: `http://127.0.0.1:${LM_PORT}`, comfyuiUrl: `http://127.0.0.1:${COMFY_PORT}`,
    workspaceRoots: [path.join(home, "ws")], allowedOrigins: [`http://127.0.0.1:${SITE_PORT}`],
    sillytavern: { autostart: false },
  }));

  // 1. Static site server
  const siteSrv = spawn("python3", ["-m", "http.server", String(SITE_PORT), "--bind", "127.0.0.1"], { cwd: REPO, stdio: "ignore" });
  pids.push(siteSrv.pid);

  // 2. Mock LM Studio
  const lmSrv = http.createServer((req, res) => {
    if (req.url === "/v1/models" || req.url === "/api/v0/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: "openai/gpt-oss-20b", state: "loaded", max_context_length: 8192 }] }));
    }
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      let raw = ""; req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const j = JSON.parse(raw || "{}");
        const sys = (j.messages || []).find((m) => m.role === "system")?.content || "";
        const lastUser = [...(j.messages || [])].reverse().find((m) => m.role === "user")?.content || "";
        const isCont = /Continue .* seamlessly/i.test(lastUser);
        const reply = isCont
          ? "And furthermore, the stars aligned over the observatory."
          : `Reply in character (${sys.includes("Bram") ? "Bram" : sys.includes("Cora") ? "Cora" : "Lyra"}): I hear you clearly!`;
        if (!j.stream) {
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: reply } }] }));
        }
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        const chunk = { choices: [{ delta: { content: reply } }] };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 18 } })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      });
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => lmSrv.listen(LM_PORT, "127.0.0.1", r));

  // 3. Mock ComfyUI
  const comfySrv = spawn("node", [path.join(REPO, "agent-server/test/mock-comfy.mjs"), String(COMFY_PORT), comfyDir], { stdio: "ignore" });
  pids.push(comfySrv.pid);

  // 4. Real agent-server helper
  const helperSrv = spawn("node", [
    path.join(REPO, "agent-server/server.js"), "--port", String(HELPER_PORT),
    "--config", path.join(home, "config.json"), "--lmstudio-url", `http://127.0.0.1:${LM_PORT}`,
    "--comfyui-url", `http://127.0.0.1:${COMFY_PORT}`, "--origin", `http://127.0.0.1:${SITE_PORT}`, "--no-sillytavern",
  ], { stdio: "ignore" });
  pids.push(helperSrv.pid);

  await Promise.all([
    waitPort(SITE_URL),
    waitPort(`http://127.0.0.1:${COMFY_PORT}/object_info`),
    waitPort(`${HELPER_URL}/health`),
  ]);
  return { lmSrv, tmp };
}

async function signIn(p, email, pw) {
  await p.goto(SITE_URL + "?nosw", { waitUntil: "networkidle2" });
  await p.waitForSelector("#auth-email", { visible: true, timeout: 15000 });
  await p.type("#auth-email", email);
  await p.type("#auth-password", pw);
  await p.click("#auth-form button[type=submit]");
  await p.waitForSelector("#mode-btn", { visible: true, timeout: 20000 });
}

async function openSideIfMobile(p) {
  if (!MOBILE) return;
  const isOpen = await p.evaluate(() => document.getElementById("sidebar")?.classList.contains("open"));
  if (!isOpen) { await p.click("#open-sidebar"); await sleep(200); }
}

(async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const srv = await startServers();
  const br = await L.launch();
  const errs = [];
  const dialogs = [];
  const u = await L.newUser("rp-" + TAG);
  // Point user_settings to our dedicated helper port & token
  await admin("PATCH", `/rest/v1/user_settings?user_id=eq.${u.user.id}`, {
    server_url: HELPER_URL, api_token: TOKEN, agent_url: HELPER_URL, agent_token: TOKEN, default_model: "openai/gpt-oss-20b",
  });

  const p = await L.open(br, { width: VIEW.width, height: VIEW.height, mobile: MOBILE, nullLS: true, errs });
  p.on("dialog", async (d) => { dialogs.push(d.type()); await d.dismiss(); });

  try {
    await signIn(p, u.email, u.pw);
    await sleep(600);

    // 1. Switch to Roleplay mode
    await p.click("#mode-btn");
    await p.waitForSelector("#mode-opt-roleplay", { visible: true });
    await p.click("#mode-opt-roleplay");
    await p.waitForSelector("#rp-bar", { visible: true, timeout: 10000 });
    check("Roleplay mode loaded lazily", await p.evaluate(() => !!window.LMWRoleplay && !!window.LMWRoleplayCore));

    // 2. Create character "Lyra Dawn" via UI modal + screenshot
    await p.waitForSelector("#rp-empty-newchar", { visible: true });
    await p.click("#rp-empty-newchar");
    await p.waitForSelector("#rp-ch-name", { visible: true });
    await p.evaluate(() => {
      document.getElementById("rp-ch-name").value = "Lyra Dawn";
      document.getElementById("rp-ch-tags").value = "sci-fi, navigator";
      document.getElementById("rp-ch-desc").value = "An astral navigator aboard the Silver Comet.";
      document.getElementById("rp-ch-pers").value = "Witty, brave, inquisitive.";
      document.getElementById("rp-ch-scen").value = "Standing on the starlight bridge.";
      document.getElementById("rp-ch-first").value = "*Lyra adjusts her brass compass.* Welcome aboard, {{user}}!";
      document.getElementById("rp-ch-alt").value = "*She waves from the helm.* Ready for jump?";
      document.getElementById("rp-ch-talk").value = "0.8";
    });
    if (!MOBILE) await p.screenshot({ path: path.join(SHOT_DIR, "character-editor.png") });
    await p.click("#rp-ch-save");
    await p.waitForSelector(".rp-msg", { visible: true, timeout: 10000 });
    check("1:1 chat opened with character greeting", await p.evaluate(() => document.querySelector(".rp-msg-body")?.textContent.includes("Welcome aboard")));

    // 3. Import a V3 character card JSON ("Bram Ironhand") via hidden file input
    const v3CardPath = path.join(srv.tmp, "bram.v3.json");
    fs.writeFileSync(v3CardPath, JSON.stringify({
      spec: "chara_card_v3", spec_version: "3.0",
      data: { name: "Bram Ironhand", description: "Chief engineer of the Silver Comet.", personality: "Gruff, dependable.", scenario: "Engine deck.", first_mes: "Engines are purring.", tags: ["engineer"], extensions: { talkativeness: "0.6" } },
    }));
    const cardInput = await p.$("#rp-file-card");
    await cardInput.uploadFile(v3CardPath);
    await sleep(900);
    check("Imported V3 character card", await p.evaluate(() => window.LMWRoleplay.state.characters.some((c) => c.name === "Bram Ironhand")));

    // 4. Send message in 1:1 chat -> swipe -> edit -> continue -> branch
    await p.type("#input", "Tell me about the starlight drive!");
    await p.click("#send");
    await p.waitForFunction(() => !window.LMWRoleplay.isGenerating() && window.LMWRoleplay.state.messages.length >= 3, { timeout: 15000 }).catch(async () => {
      const dbg = await p.evaluate(() => ({ msgs: window.LMWRoleplay.state.messages.length, gen: window.LMWRoleplay.isGenerating(), model: window.LMW.state.model, rig: window.LMW.rigBase, runs: window.LMW.rigRunsUsable(), toast: document.querySelector(".toast")?.textContent }));
      console.error("GEN DEBUG:", dbg, "ERRS:", errs);
    });
    check("1:1 message sent & assistant replied", await p.evaluate(() => window.LMWRoleplay.state.messages.length >= 3));

    // Swipe (regenerate) on last assistant message
    await p.evaluate(() => { const btns = [...document.querySelectorAll(".rp-msg button[data-act=regen]")]; btns[btns.length - 1]?.click(); });
    await p.waitForFunction(() => [...document.querySelectorAll(".rp-swipes span")].some((s) => s.textContent === "2/2"), { timeout: 15000 });
    check("Swipe regenerated (2/2)", true);
    await p.evaluate(() => { const btns = [...document.querySelectorAll(".rp-msg button[data-act=prev]")]; btns[btns.length - 1]?.click(); });
    await sleep(300);
    check("Swipe flipped back to 1/2", await p.evaluate(() => [...document.querySelectorAll(".rp-swipes span")].some((s) => s.textContent === "1/2")));

    // Edit message
    await p.evaluate(() => { const btns = [...document.querySelectorAll(".rp-msg button[data-act=edit]")]; btns[btns.length - 1]?.click(); });
    await p.waitForSelector("#rp-ed-txt", { visible: true });
    await p.evaluate(() => { document.getElementById("rp-ed-txt").value = "Edited reply about the starlight drive."; });
    await p.click("#rp-ed-save");
    await sleep(400);
    check("Message edited", await p.evaluate(() => document.body.innerText.includes("Edited reply about the starlight drive.")));

    // Continue message
    await p.evaluate(() => { const btns = [...document.querySelectorAll(".rp-msg button[data-act=cont]")]; btns[btns.length - 1]?.click(); });
    await p.waitForFunction(() => document.body.innerText.includes("stars aligned"), { timeout: 15000 });
    check("Continue extended assistant message", true);

    // Branch chat
    const chatsBeforeBranch = await p.evaluate(() => window.LMWRoleplay.state.chats.length);
    await p.evaluate(() => { const btns = [...document.querySelectorAll(".rp-msg button[data-act=branch]")]; btns[btns.length - 1]?.click(); });
    await p.waitForFunction((n) => window.LMWRoleplay.state.chats.length > n, {}, chatsBeforeBranch);
    check("Branched chat created", await p.evaluate(() => window.LMWRoleplay.state.chats[0]?.title.includes("(Branch)")));

    // 5. Lorebook creation + entry activation + Inspector + screenshot
    await p.click("#rp-btn-lore");
    await p.waitForSelector("#rp-lb-new", { visible: true });
    await p.click("#rp-lb-new");
    await p.waitForSelector("#rp-e-com", { visible: true });
    await p.evaluate(() => {
      document.getElementById("rp-e-com").value = "Starlight Drive Lore";
      document.getElementById("rp-e-keys").value = "starlight, drive";
      document.getElementById("rp-e-content").value = "The Starlight Drive bends folded space using crystal conduits.";
    });
    await p.click("#rp-e-save");
    await sleep(500);
    if (!MOBILE) await p.screenshot({ path: path.join(SHOT_DIR, "lorebook-editor.png") });
    await p.click("#rp-lb-done");
    await sleep(200);

    // 6. Persona switching
    await p.click("#rp-btn-persona");
    await p.waitForSelector("#rp-p-name", { visible: true });
    await p.evaluate(() => {
      document.getElementById("rp-p-name").value = "Captain Rowan";
      document.getElementById("rp-p-desc").value = "Seasoned starship captain with a brass astrolabe.";
      document.getElementById("rp-p-def").checked = true;
    });
    await p.click("#rp-p-save");
    await p.waitForFunction(() => document.getElementById("rp-btn-persona")?.textContent.includes("Captain Rowan"), { timeout: 10000 });
    await p.click("#rp-m-close");
    check("Persona switched to Captain Rowan", true);

    // 7. Author's Note & Story Summary -> verify in Prompt Inspector
    await p.click("#rp-btn-story");
    await p.waitForSelector("#rp-an-txt", { visible: true });
    await p.evaluate(() => {
      document.getElementById("rp-an-txt").value = "Keep the tone mysterious and cinematic.";
      document.getElementById("rp-sum-txt").value = "The crew crossed the Nebula safely.";
    });
    await p.click("#rp-st-save");
    await sleep(500);

    // Open Prompt & Lorebook Inspector (force fresh build by clearing lastPrompt)
    await p.evaluate(() => { window.LMWRoleplay.state.lastPrompt = null; });
    await p.click("#rp-btn-inspect");
    await p.waitForSelector("#rp-insp-pre", { visible: true });
    const inspCheck = await p.evaluate(() => {
      const txt = document.getElementById("rp-insp-pre")?.textContent || "";
      const body = document.querySelector(".rp-modal-body")?.innerText || "";
      return {
        hasLore: body.includes("Starlight Drive Lore") && txt.includes("crystal conduits"),
        hasAN: txt.includes("mysterious and cinematic"),
        hasSummary: txt.includes("crossed the Nebula"),
        hasPersona: txt.includes("Captain Rowan"),
      };
    });
    check("Lorebook entry activated in Inspector", inspCheck.hasLore);
    check("Author's Note appears in Prompt Inspector", inspCheck.hasAN);
    check("Rolling Summary appears in Prompt Inspector", inspCheck.hasSummary);
    check("Persona appears in Prompt Inspector", inspCheck.hasPersona);
    await p.click("#rp-insp-ok");

    // 8. Create 3rd character ("Cora Vance") & 3-character group chat -> natural, round-robin, auto & stop
    await p.evaluate(async () => {
      const now = new Date().toISOString();
      const { data } = await window.LMW.sb.from("rp_characters").insert({
        user_id: window.LMW.state.user.id, name: "Cora Vance", description: "Tactical officer.", personality: "Sharp.", scenario: "Bridge.", first_mes: "Sensors clear.", talkativeness: 0.7, created_at: now, updated_at: now,
      }).select().single();
      window.LMWRoleplay.state.characters.push(data);
      window.LMWRoleplay.openGroupModal(null);
    });
    await p.waitForSelector("#rp-grp-name", { visible: true });
    await p.evaluate(() => {
      document.getElementById("rp-grp-name").value = "Silver Comet Crew";
      let next; while ((next = document.querySelector("#rp-grp-memlist input[data-cid]:not(:checked)"))) { next.click(); }
    });
    await sleep(200);
    await p.click("#rp-grp-save");
    await p.waitForSelector(".rp-member-chip", { visible: true, timeout: 10000 });
    check("3-character group chat created with avatar chips", await p.evaluate(() => document.querySelectorAll(".rp-member-chip").length === 3));

    // Natural turn mentioning Bram
    await p.type("#input", "Bram, report on the starlight reactor!");
    await p.click("#send");
    await p.waitForFunction(() => !window.LMWRoleplay.state.generating && window.LMWRoleplay.state.messages.length >= 3 && (window.LMWRoleplay.state.messages[2]?.speaker_name || "").includes("Bram"), { timeout: 15000 });
    check("Group natural turn picked mentioned member (Bram)", true);

    // Round-robin turn
    await p.evaluate(async () => {
      const g = window.LMWRoleplay.state.groups[0];
      g.activation_strategy = "list";
      await window.LMW.sb.from("rp_groups").update({ activation_strategy: "list" }).eq("id", g.id);
    });
    await p.click("#send"); // empty input triggers next speaker turn
    await p.waitForFunction(() => !window.LMWRoleplay.isGenerating() && window.LMWRoleplay.state.messages.length >= 4, { timeout: 15000 });
    check("Group round-robin turn generated next speaker", true);

    // Auto mode -> wait for 1 turn -> stop
    await p.click("#rp-btn-auto");
    await p.waitForFunction(() => !window.LMWRoleplay.state.generating && window.LMWRoleplay.state.messages.length >= 5, { timeout: 15000 });
    await p.click("#rp-btn-auto"); // Stop Auto
    await sleep(300);
    check("Group Auto mode ran and stopped cleanly", await p.evaluate(() => !window.LMWRoleplay.state.autoRunning));

    // 9. Scene image generation via mock ComfyUI
    await p.click("#rp-btn-scene");
    await p.waitForSelector(".rp-scene-img", { visible: true, timeout: 15000 });
    check("Scene image generated inline via ComfyUI", true);

    // Screenshot group chat (desktop & mobile)
    await p.screenshot({ path: path.join(SHOT_DIR, `group-chat-${TAG}.png`) });

    // 10. Privacy Lock hiding
    await p.evaluate(() => {
      window.LMWComfy = Object.assign(window.LMWComfy || {}, { vaultLocked: () => true });
      window.LMWRoleplay.onVaultChange();
    });
    await p.waitForSelector(".rp-lock-banner", { visible: true, timeout: 5000 });
    check("Privacy Lock immediately hides Roleplay content", await p.evaluate(() => !document.querySelector(".rp-msg") && !!document.querySelector(".rp-lock-banner")));

    check("Zero page errors", errs.length === 0, errs.join("; "));
    check("Zero native dialogs", dialogs.length === 0, dialogs.join(", "));
  } finally {
    await br.close().catch(() => {});
    srv.lmSrv.close();
    killPids();
    await admin("DELETE", `/auth/v1/admin/users/${u.user.id}`).catch(() => {});
  }
  process.exit(L.fails ? 1 : 0);
})().catch((e) => { killPids(); console.error(e); process.exit(1); });
