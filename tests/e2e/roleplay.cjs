// v2.6.0 e2e: Native Roleplay Mode + Natural Group Conversations (desktop 1366x860 & mobile 390x844, nullLS: true)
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
const SHOT_DIR = process.env.LMW_SHOT_DIR || path.join("/workspace/lmweb-chain-notes");
const REPO = path.resolve(__dirname, "../..");

const POFF = Number(process.env.LMW_PORT_OFFSET || 0);
const SITE_PORT = (MOBILE ? 8699 : 8698) + POFF;
const LM_PORT = (MOBILE ? 1699 : 1698) + POFF;
const COMFY_PORT = (MOBILE ? 8599 : 8598) + POFF;
const HELPER_PORT = (MOBILE ? 8999 : 8998) + POFF;
const SITE_URL = `http://127.0.0.1:${SITE_PORT}/`;
const HELPER_URL = `http://127.0.0.1:${HELPER_PORT}`;
const TOKEN = "rp-e2e-token";
const lmStats = { active: 0, max: 0, calls: 0, extract: 0, overlaps: [], order: [], privateCalls: [] };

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

  // 2. Smart Mock LM Studio (answers speaker-decision calls + character replies with thoughts, impersonation, streaming)
  const lmSrv = http.createServer((req, res) => {
    if (req.url === "/v1/models" || req.url === "/api/v0/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: "openai/gpt-oss-20b", state: "loaded", max_context_length: 8192 }] }));
    }
    if (req.url === "/__lmstats") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ maxConcurrent: lmStats.max, calls: lmStats.calls, extractionCalls: lmStats.extract, overlaps: lmStats.overlaps, order: lmStats.order, scene: lmStats.scene || {}, templateRejected: lmStats.templateRejected || 0, templateErrors: lmStats.templateErrors || [], privateCalls: lmStats.privateCalls }));
    }
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      lmStats.active++; lmStats.calls++; if (lmStats.active > lmStats.max) lmStats.max = lmStats.active;
      let lmDone = false; const lmEnd = () => { if (!lmDone) { lmDone = true; lmStats.active--; } };
      res.on("close", lmEnd); res.on("finish", lmEnd);
      let raw = ""; req.on("data", (c) => (raw += c));
      req.on("end", async () => {
        const j = JSON.parse(raw || "{}");

        // v2.8.2: emulate strict chat templates.
        const templateMsgs = j.messages || [];
        const badSystem = templateMsgs.some((m, i) => (m.role === "system" || m.role === "developer") && i !== 0);
        const convo = templateMsgs[0]?.role === "system" ? templateMsgs.slice(1) : templateMsgs;
        const badOrder = convo.some((m, i) => m.role !== (i % 2 === 0 ? "user" : "assistant"));
        if (badSystem || badOrder) {
          lmStats.templateRejected = (lmStats.templateRejected || 0) + 1;
          (lmStats.templateErrors = lmStats.templateErrors || []).push(templateMsgs.map((m) => m.role).join(","));
          res.writeHead(500, { "Content-Type": "application/json" });
          return res.end(JSON.stringify(badSystem ? {"error":{"code":500,"message":"\n------------\nWhile executing CallExpression at line 3498, column 32 in source:\n...first %}↵ {{- raise_exception('System message must be at the beginnin...\n ^\nError: Jinja Exception: System message must be at the beginning.","type":"server_error"}} : { error: { code: 500, message: "Error: Jinja Exception: Conversation roles must alternate user/assistant/user/assistant/...", type: "server_error" } }));
        }
        const sys = (j.messages || []).find((m) => m.role === "system")?.content || "";
        const lastUser = [...(j.messages || [])].reverse().find((m) => m.role === "user")?.content || "";
        {
          const all = sys + "\n" + lastUser;
          const kind = /compact story-state extractor/i.test(sys) ? "extract" : /judging whether a conversation between characters/i.test(sys) ? "followup" : /deciding who should speak next/i.test(sys) ? "speaker" : /queuetest/.test(all) ? "reply" : "other";
          lmStats.order.push(kind + (lmStats.active > 1 ? "!overlap" : ""));
        }

        // v2.9.0: Private Character Chat handler (enforces single initial system message & captures isolation)
        if (/\[Private Character Chat —/i.test(sys)) {
          const msgs = Array.isArray(j.messages) ? j.messages : [];
          const nonInitialSys = msgs.some((m, idx) => idx > 0 && m.role === "system");
          if (nonInitialSys) {
            res.writeHead(500, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: "System message must be at the beginning" }));
          }
          const nameM = /\[Private Character Chat — (.+?) ONLY\]/i.exec(sys);
          const who = nameM ? nameM[1].trim() : "Character";
          const allStr = msgs.map((m) => m.content || "").join("\n");
          const hasBramCard = /\[Your Character: Bram Ironhand\]/.test(sys);
          const hasCoraCard = /\[Your Character: Cora Vance\]/.test(sys);
          const hasOtherThought = /PRIV_THOUGHT_(?!${who.split(' ')[0]})/i.test(allStr);
          lmStats.privateCalls.push({
            who,
            nonInitialSys,
            hasBramCard,
            hasCoraCard,
            hasOtherThought,
            asstCount: msgs.filter((m) => m.role === "assistant").length,
          });
          const shortName = who.split(" ")[0];
          const replyText = "<thought>PRIV_THOUGHT_" + shortName + ": staying strictly in my own private chat.</thought>\n<reply>" + who + " smiles and pours a cup of tea.</reply>";
          if (!j.stream) {
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: replyText } }] }));
          }
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          res.write("data: " + JSON.stringify({ choices: [{ delta: { content: replyText } }] }) + "\n\n");
          res.write("data: [DONE]\n\n");
          return res.end();
        }

        // 0. Story Mode v2.7.0 handlers: extraction, proactive action, world event, narrator
        if (/compact story-state extractor/i.test(sys)) {
          lmStats.extract++;
          let ex = {};
          if (/lietest/i.test(lastUser)) {
            ex = {
              state: { inventory_add: { "Bram Ironhand": ["copper wrench"] }, facts_add: ["Harbor curfew begins at midnight"] },
              npcs: [{ name: "Harbor Quartermaster", description: "Stern dock official with a brass clipboard" }],
              memories: [{ character: "Bram Ironhand", content: "Captain Rowan told Bram the reactor core was replaced.", importance: 0.85, tags: ["reactor", "core"] }],
              beliefs: [{ character: "Bram Ironhand", text: "The reactor core was replaced yesterday.", possiblyFalse: true, source: "told" }],
            };
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(ex) } }] }));
        }
        if (/proactive unprompted action/i.test(sys)) {
          const dec = { act: true, action: "Bram checks the pressure gauge and quietly pockets the spare fuse.", move: "stay" };
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(dec) } }] }));
        }
        if (/story world-event generator/i.test(sys)) {
          const evTxt = /Event direction:/i.test(lastUser)
            ? "A sudden squall lashes the viewport as a distant foghorn echoes across the harbor."
            : "";
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: evTxt } }] }));
        }
        if (/Narrator of an immersive interactive story/i.test(sys)) {
          const prose = "Lantern light flickered across the wet steel deck as Bram leaned over the console and Cora traced the star chart.";
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          res.write("data: " + JSON.stringify({ choices: [{ delta: { content: prose } }] }) + "\n\n");
          res.write("data: [DONE]\n\n");
          return res.end();
        }

        // v2.9.0 private-chat pass check
        if (/deciding whether to jump into the conversation right now or pass/i.test(sys)) {
          const d = /argue/i.test(lastUser)
            ? { action: "speak", stake: "high", reason: "mock: directly challenged in argument" }
            : { action: "pass", stake: "none", reason: "mock: nothing new to add" };
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(d) } }] }));
        }

        // v2.8.0 / v2.9.0 follow-up momentum judgment with per-candidate stakes
        if (/judging whether a conversation between characters/i.test(sys)) {
          const convLines = lastUser.split("\n").filter((l) => l.includes(":") && !l.startsWith("Characters who") && !l.startsWith("Recent conversation") && !l.startsWith("- "));
          const latestLine = convLines[convLines.length - 1] || "";
          const transcript = convLines.join("\n");
          let j = { continue: false, momentum: 0.1, next: "", signal: "resolved", reason: "mock: conversation settled", candidates: [] };
          const roundNo = Number((/Follow-up round (\d+)/.exec(lastUser) || [])[1] || 1);
          if (/fillertest/i.test(transcript) && roundNo === 1) {
            j = { continue: true, momentum: 0.78, next: "Cora Vance", signal: "ongoing", reason: "mock: Cora wants to chime in", candidates: [{ name: "Cora Vance", stake: "high", reason: "mock: wants to chime in on log" }] };
          } else if (/argue/i.test(transcript) && roundNo <= 4 && !/settles the argument/i.test(latestLine)) {
            const lastSpeaker = (latestLine.split(":")[0] || "").trim();
            const next = /Bram/.test(lastSpeaker) ? "Cora Vance" : "Bram Ironhand";
            j = { continue: true, momentum: 0.85, next, signal: "tension", reason: "mock: argument still open", candidates: [{ name: next, stake: "high", reason: "mock: directly involved in argument" }] };
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(j) } }] }));
        }

        // A. Speaker-decision call
        if (/roleplay scene director/i.test(sys)) {
          const convLines = lastUser.split("\n").filter((l) => l.includes(":") && !l.startsWith("PRESENT") && !l.startsWith("ABSENT") && !l.startsWith("Recent conversation"));
          const latestLine = convLines[convLines.length - 1] || lastUser;
          let decision = { speakers: ["Bram Ironhand"], reason: "Default speaker", events: [] };
          if (/quiet rain/i.test(latestLine)) {
            decision = { speakers: [], reason: "Pure atmospheric narration; nobody was addressed", events: [] };
          } else if (/privchattest|chaintest|both react/i.test(latestLine)) {
            decision = { speakers: ["Bram Ironhand", "Cora Vance"], reason: "Bram reacts first and Cora follows up", events: [] };
          } else if (/stoptest/i.test(latestLine)) {
            decision = { speakers: ["Bram Ironhand", "Lyra Dawn"], reason: "Two-speaker chain for stop test", events: [] };
          } else if (/Bram, report on the starlight reactor/i.test(latestLine)) {
            decision = { speakers: ["Bram Ironhand"], reason: "User directly asked Bram about the reactor", events: [] };
          } else if (/secret code/i.test(latestLine)) {
            decision = { speakers: ["Bram Ironhand"], reason: "Bram responds while Cora is absent", events: [] };
          } else {
            // Pick first present character from user prompt
            const m = /PRESENT characters:\n- ([^(\n]+)/.exec(lastUser);
            decision = { speakers: m ? [m[1].trim()] : ["Bram Ironhand"], reason: "Most relevant present speaker", events: [] };
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(decision) } }] }));
        }

        // B. Character reply
        const allText = (j.messages || []).map((m) => m.content).join("\n");
        // v2.8.1: other characters' lines are sent as user-role turns, so scenario keywords
        // are looked up across the whole prompt rather than only the last user-role message.
        const lastUserRaw = lastUser;
        let scenarioText = lastUserRaw;
        {
          // v2.8.2: consecutive turns are merged; recover individual turns for scenario detection.
          const lines = [];
          for (const m of (j.messages || []).filter((m) => m.role !== "system")) {
            for (const content of String(m.content || "").split(String.fromCharCode(10, 10))) {
              const prev = lines[lines.length - 1];
              if (prev && prev.source === m && /^(Bram Ironhand|Cora Vance|Lyra Dawn):/.test(prev.content) &&
                  !/^(Captain Rowan|Bram Ironhand|Cora Vance|Lyra Dawn):/.test(content) &&
                  !content.startsWith("[OOC note:") && !content.startsWith("[Scene note:")) {
                prev.content += String.fromCharCode(10, 10) + content;
              } else lines.push({ role: m.role, content, source: m });
            }
          }
          for (let k = lines.length - 1; k >= 0; k--) {
            const c = String(lines[k].content || "");
            if (lines[k].role === "user" && !/^(Bram Ironhand|Cora Vance|Lyra Dawn):/.test(c) && !c.startsWith("[OOC note:") && !c.startsWith("[Scene note:")) { scenarioText = c; break; }
          }
        }
        if (/emptyjenny/i.test(allText)) {
          const sysAll = (j.messages || []).filter((m) => m.role === "system").map((m) => m.content).join("\n");
          const reqM = /You are (.+?) only\./.exec(sysAll);
          const requested = reqM ? reqM[1].trim() : "";
          const reminded = /Identity reminder:/i.test(allText);
          lmStats.scene = lmStats.scene || { calls: [] };
          const jennyLines = (j.messages || []).filter((m) => /^Bram Ironhand:/.test(m.content));
          const emptyJenny = jennyLines.some((m) => !m.content.replace(/^Bram Ironhand:\s*/, "").replace(/<think>[\s\S]*?<\/think>/g, "").trim());
          lmStats.scene.calls.push({ requested, reminded, emptyJenny, roles: (j.messages || []).map((m) => m.role + ":" + String(m.content).slice(0, 40)) });
          let content = "";
          let reasoning = "";
          if (/Bram/.test(requested)) {
            if (!lmStats.scene.bramRetried) {
              lmStats.scene.bramRetried = true;
              reasoning = "Bram wonders whether to get up and help with the groceries.";
            } else {
              content = "Bram sets his book down and heads for the kitchen.";
            }
          } else if (/Cora/.test(requested)) {
            if (!reminded) content = "Bram abandoned his book at the sound of the door unlocking, padding silently from the living room to find the groceries.";
            else content = "Cora walks over and lifts a grocery bag onto the counter.";
          } else {
            content = (requested || "Someone") + " waits quietly.";
          }
          if (!j.stream) {
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content, reasoning } }] }));
          }
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          if (reasoning) res.write("data: " + JSON.stringify({ choices: [{ delta: { reasoning } }] }) + "\n\n");
          if (content) res.write("data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n");
          res.write("data: [DONE]\n\n");
          return res.end();
        }
        if (/identitytest/i.test(allText)) {
          const sysAll = (j.messages || []).filter((m) => m.role === "system").map((m) => m.content).join("\n");
          const reqM = /You are (.+?) only\./.exec(sysAll);
          const requested = reqM ? reqM[1].trim() : "";
          // A confused model copies the voice of the last assistant-role line that belongs to someone else.
          const foreign = (j.messages || []).filter((m) => m.role === "assistant" && /^([^:\n]+):/.test(m.content) && requested && !m.content.startsWith(requested + ":"));
          const voice = foreign.length ? foreign[foreign.length - 1].content.split(":")[0].trim() : (requested || "unknown");
          const reply = "I am " + voice + ".";
          if (!j.stream) {
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: reply } }] }));
          }
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          res.write("data: " + JSON.stringify({ choices: [{ delta: { content: reply } }] }) + "\n\n");
          res.write("data: [DONE]\n\n");
          return res.end();
        }
        const isCont = /Continue .* seamlessly/i.test(scenarioText);
        const isBram = sys.includes("Bram Ironhand's description") || sys.includes("Reply only as Bram Ironhand");
        const isCora = sys.includes("Cora Vance's description") || sys.includes("Reply only as Cora Vance");
        const speaker = isBram ? "Bram Ironhand" : isCora ? "Cora Vance" : "Lyra Dawn";

        let reply = "";
        let chunkDelay = 0;
        if (/fillertest/i.test(scenarioText) && speaker === "Cora Vance") {
          reply = "Yeah, sounds good.";
        } else if (isCont) {
          reply = "And furthermore, the stars aligned over the observatory.";
        } else if (isBram && /starlight reactor/i.test(scenarioText)) {
          // Tests private thought + leading Name: strip + user impersonation cutoff!
          reply = "<thought>Bram's secret thought: the coil is cracked.</thought>\nBram Ironhand: The starlight reactor is holding steady at ninety percent!\nCaptain Rowan: Thanks Bram, let's jump now!";
        } else if (/stoptest/i.test(scenarioText)) {
          reply = `${speaker} begins a long tactical briefing across the deck.`;
          chunkDelay = 80;
        } else if (/secret code/i.test(scenarioText)) {
          reply = "The vault secret code is 8841, keep it quiet.";
        } else if (/queuetest/i.test(scenarioText)) {
          reply = `${speaker} takes a slow breath and answers carefully.`;
          chunkDelay = 120;
        } else if (/argue/i.test(scenarioText)) {
          reply = isBram ? "Bram slams the ledger down. Who moved the cargo, Cora?" : isCora ? "Cora folds her arms. Why would you accuse me, Bram?" : "Lyra sighs. Why are you two fighting again?";
          chunkDelay = 25;
        } else if (/chaintest|both react/i.test(scenarioText)) {
          reply = isBram
            ? "Bram checks the gauges with a grin."
            : "Cora nods and locks in the coordinates.";
          chunkDelay = 30;
        } else {
          reply = `Reply in character (${speaker}): I hear you clearly!`;
        }

        if (!j.stream) {
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: reply } }] }));
        }
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        // Stream in small chunks to test chunk-boundary stop detection & typing indicator
        const parts = chunkDelay ? reply.match(/.{1,12}/g) || [reply] : [reply.slice(0, Math.ceil(reply.length / 2)), reply.slice(Math.ceil(reply.length / 2))];
        for (const part of parts) {
          if (res.writableEnded || res.destroyed) return;
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`);
          if (chunkDelay) await sleep(chunkDelay);
        }
        if (!res.writableEnded && !res.destroyed) {
          res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 18 } })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        }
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
  ], { stdio: ["ignore", "ignore", "pipe"] });
  helperSrv.stderr.on("data", (d) => process.stderr.write("[helper] " + d));
  pids.push(helperSrv.pid);

  await Promise.all([
    waitPort(SITE_URL),
    waitPort(`http://127.0.0.1:${COMFY_PORT}/object_info`),
    waitPort(`${HELPER_URL}/health`),
  ]);
  return { lmSrv, tmp };
}

// v2.7.1: on mobile the toolbar buttons sit behind the ⋯ Story tools sheet; open them the way a user would.
async function openRpTool(p, id) {
  const hidden = await p.evaluate((id) => { const el = document.getElementById(id); return !el || el.getClientRects().length === 0; }, id);
  if (hidden) {
    await p.click("#rp-btn-more");
    await p.waitForSelector('#rp-tools-sheet [data-for="' + id + '"]', { visible: true });
    await p.click('#rp-tools-sheet [data-for="' + id + '"]');
  } else {
    await p.click("#" + id);
  }
}

async function signIn(p, email, pw) {
  await p.goto(SITE_URL + "?nosw", { waitUntil: "networkidle2" });
  await p.waitForSelector("#auth-email", { visible: true, timeout: 15000 });
  await p.type("#auth-email", email);
  await p.type("#auth-password", pw);
  await p.click("#auth-form button[type=submit]");
  await p.waitForSelector("#mode-btn", { visible: true, timeout: 20000 });
}

(async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const srv = await startServers();
  const br = await L.launch();
  const errs = [];
  const dialogs = [];
  const u = await L.newUser("rp-" + TAG);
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

    // 2. Create character "Lyra Dawn"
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
    await p.click("#rp-ch-save");
    await p.waitForSelector(".rp-msg", { visible: true, timeout: 10000 });
    check("1:1 chat opened with character greeting", await p.evaluate(() => document.querySelector(".rp-msg-body")?.textContent.includes("Welcome aboard")));

    // 3. Import V3 character card JSON ("Bram Ironhand")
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
    await p.waitForFunction(() => !window.LMWRoleplay.isGenerating() && window.LMWRoleplay.state.messages.length >= 3, { timeout: 15000 }).catch(async (e) => { console.error("GEN DEBUG:", await p.evaluate(() => ({ msgs: window.LMWRoleplay.state.messages.length, gen: window.LMWRoleplay.isGenerating(), model: window.LMW.state.model, rig: window.LMW.rigBase, runs: window.LMW.rigRunsUsable(), toast: document.querySelector(".toast")?.textContent })), "ERRS:", errs); throw e; });
    check("1:1 message sent & assistant replied", await p.evaluate(() => window.LMWRoleplay.state.messages.length >= 3));

    await p.evaluate(() => { const btns = [...document.querySelectorAll(".rp-msg button[data-act=regen]")]; btns[btns.length - 1]?.click(); });
    await p.waitForFunction(() => [...document.querySelectorAll(".rp-swipes span")].some((s) => s.textContent === "2/2"), { timeout: 15000 });
    check("Swipe regenerated (2/2)", true);
    await p.evaluate(() => { const btns = [...document.querySelectorAll(".rp-msg button[data-act=prev]")]; btns[btns.length - 1]?.click(); });
    await p.waitForFunction(() => [...document.querySelectorAll(".rp-swipes span")].some((s) => s.textContent === "1/2"), { timeout: 5000 });
    check("Swipe flipped back to 1/2", true);

    await p.evaluate(() => { const btns = [...document.querySelectorAll(".rp-msg button[data-act=edit]")]; btns[btns.length - 1]?.click(); });
    await p.waitForSelector("#rp-ed-txt", { visible: true });
    await p.evaluate(() => { document.getElementById("rp-ed-txt").value = "Edited reply about the starlight drive."; });
    await p.click("#rp-ed-save");
    await sleep(400);
    check("Message edited", await p.evaluate(() => document.body.innerText.includes("Edited reply about the starlight drive.")));

    await p.evaluate(() => { const btns = [...document.querySelectorAll(".rp-msg button[data-act=cont]")]; btns[btns.length - 1]?.click(); });
    await p.waitForFunction(() => !window.LMWRoleplay.isGenerating() && document.body.innerText.includes("stars aligned"), { timeout: 15000 });
    check("Continue appended seamlessly", true);

    const prevChatCount = await p.evaluate(() => window.LMWRoleplay.state.chats.length);
    await p.evaluate(() => { const btns = [...document.querySelectorAll(".rp-msg button[data-act=branch]")]; btns[btns.length - 1]?.click(); });
    await p.waitForFunction((n) => window.LMWRoleplay.state.chats.length > n, { timeout: 10000 }, prevChatCount);
    check("Branch forked new chat cleanly", true);

    // 5. Lorebook creation + Persona + Author's Note + Summary
    await openRpTool(p, "rp-btn-lore");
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
    await p.click("#rp-lb-done");
    await sleep(200);

    await openRpTool(p, "rp-btn-persona");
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

    await openRpTool(p, "rp-btn-story");
    await p.waitForSelector("#rp-an-txt", { visible: true });
    await p.evaluate(() => {
      document.getElementById("rp-an-txt").value = "Keep the tone mysterious and cinematic.";
      document.getElementById("rp-sum-txt").value = "The crew crossed the Nebula safely.";
    });
    await p.click("#rp-st-save");
    await sleep(400);

    await p.evaluate(() => { const el = document.getElementById("rp-btn-inspect"); el?.scrollIntoView(); el?.click(); });
    await p.waitForSelector("#rp-insp-pre", { visible: true, timeout: 10000 }).catch(async (e) => { console.error("INSP DEBUG:", await p.evaluate(() => ({ modalHidden: document.getElementById("rp-modal")?.hidden, title: document.getElementById("rp-m-title")?.textContent, toast: document.querySelector(".toast")?.textContent })), "ERRS:", errs); throw e; });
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

    // 6. Create 3rd character ("Cora Vance") & 3-character group chat (default Natural smart)
    await p.evaluate(async () => {
      const now = new Date().toISOString();
      const { data } = await window.LMW.sb.from("rp_characters").insert({
        user_id: window.LMW.state.user.id, name: "Cora Vance", description: "Tactical officer.", personality: "Sharp.", scenario: "Bridge.", first_mes: "Sensors clear.", talkativeness: 0.7, created_at: now, updated_at: now,
      }).select().single();
      window.LMWRoleplay.state.characters.push(data);
      window.LMWRoleplay.openGroupModal(null);
    });
    await p.waitForSelector("#rp-grp-name", { visible: true });
    const defStrat = await p.evaluate(() => document.getElementById("rp-grp-strat").value);
    check("New group defaults to Natural (smart)", defStrat === "natural_smart", defStrat);
    await p.evaluate(() => {
      document.getElementById("rp-grp-name").value = "Silver Comet Crew";
      let next; while ((next = document.querySelector("#rp-grp-memlist input[data-cid]:not(:checked)"))) { next.click(); }
    });
    await sleep(200);
    await p.click("#rp-grp-save");
    await p.waitForSelector(".rp-member-chip", { visible: true, timeout: 10000 });
    check("3-character group chat created with avatar chips", await p.evaluate(() => document.querySelectorAll(".rp-member-chip").length === 3));

    // 7. Smart speaker picks addressed character + private thought + cleaner cut (impersonation & prefix strip)
    await p.type("#input", "Bram, report on the starlight reactor!");
    await p.click("#send");
    await p.waitForFunction(() => !window.LMWRoleplay.state.generating && window.LMWRoleplay.state.messages.length >= 3, { timeout: 15000 });
    const smartRes = await p.evaluate(() => {
      const m = window.LMWRoleplay.state.messages[2];
      const text = window.LMWRoleplayCore.activeSwipeText(m);
      const thought = window.LMWRoleplayCore.activeSwipeThought(m);
      const hasThoughtEl = !!document.querySelector(".rp-thought");
      return { speaker: m?.speaker_name, text, thought, hasThoughtEl, dec: window.LMWRoleplay.state.lastDecision };
    });
    check("Smart speaker picked addressed character (Bram)", (smartRes.speaker || "").includes("Bram"), JSON.stringify(smartRes));
    check("Cleaner cut user impersonation line (Captain Rowan:)", smartRes.text.includes("ninety percent") && !smartRes.text.includes("Captain Rowan") && !smartRes.text.startsWith("Bram Ironhand:"), smartRes.text);
    check("Private thought extracted & rendered collapsed", smartRes.thought.includes("coil is cracked") && smartRes.hasThoughtEl);

    // 8. Chained 2-speaker reply ("chaintest") + typing indicator check
    const beforeChain = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
    await p.type("#input", "chaintest: let's see both react!");
    await p.click("#send");
    let sawTyping = false;
    try {
      await p.waitForSelector("#rp-typing", { visible: true, timeout: 6000 }).catch(async (e) => { console.error("STOPTEST DEBUG:", await p.evaluate(() => ({ gen: window.LMWRoleplay.isGenerating(), typing: window.LMWRoleplay.state.typingInfo, msgs: window.LMWRoleplay.state.messages.length, input: document.getElementById("input")?.value, modal: document.getElementById("rp-modal")?.hidden, toast: document.querySelector(".toast")?.textContent }))); throw e; });
      sawTyping = true;
    } catch {}
    await p.waitForFunction((n) => !window.LMWRoleplay.state.generating && window.LMWRoleplay.state.messages.length >= n + 3, { timeout: 20000 }, beforeChain);
    const chainSpeakers = await p.evaluate((n) => window.LMWRoleplay.state.messages.slice(n + 1).map((m) => m.speaker_name), beforeChain);
    check("Chained 2-speaker reply completed (Bram -> Cora)", chainSpeakers.length === 2 && chainSpeakers[0].includes("Bram") && chainSpeakers[1].includes("Cora"), JSON.stringify(chainSpeakers));
    check("Typing indicator visible during group turn", sawTyping);

    // 9. No-reply case (pure narration)
    const beforeNoReply = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
    await p.type("#input", "*The quiet rain patters against the viewport.*");
    await p.click("#send");
    await p.waitForFunction((n) => !window.LMWRoleplay.state.generating && window.LMWRoleplay.state.messages.length === n + 1 && window.LMWRoleplay.state.lastDecision?.speakerIds?.length === 0, { timeout: 15000 }, beforeNoReply);
    check("No-reply case produced 0 assistant replies", await p.evaluate((n) => window.LMWRoleplay.state.messages.length === n + 1, beforeNoReply));

    // 10. /leave Cora makes Cora dimmed & silent; send secret message while Cora is absent
    await p.type("#input", "/leave Cora");
    await p.click("#send");
    await p.waitForFunction(() => [...document.querySelectorAll(".rp-member-chip.absent")].some((el) => el.textContent.includes("Cora")), { timeout: 10000 });
    await p.waitForFunction(() => document.body.innerText.includes("leaves the scene"), { timeout: 5000 });
    check("/leave Cora dimmed Cora's chip as absent", true);

    const beforeSecret = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
    await p.type("#input", "Bram, tell me the secret code.");
    await p.click("#send");
    await p.waitForFunction((n) => !window.LMWRoleplay.state.generating && window.LMWRoleplay.state.messages.length >= n + 2, { timeout: 15000 }, beforeSecret);
    const secTxt = await p.evaluate(() => window.LMWRoleplay.state.messages.slice(-2).map((m) => m.speaker_name + ": " + window.LMWRoleplayCore.activeSwipeText(m)).join(" | "));
    check("Secret message sent while Cora absent", secTxt.includes("8841"), secTxt);

    // 11. Naturalness Settings drawer + Relationships tab + screenshot
    await p.evaluate(() => { const el = document.getElementById("rp-btn-natural"); el?.scrollIntoView(); el?.click(); });
    await p.waitForSelector("#rp-nat-smart", { visible: true });
    if (!MOBILE) await p.screenshot({ path: path.join(SHOT_DIR, "naturalness-drawer.png") });
    await p.click('[data-ntab="relationships"]');
    await p.waitForSelector("#rp-rel-add", { visible: true });
    await p.click("#rp-rel-add");
    await p.evaluate(() => {
      const row = document.querySelector(".rp-rel-row");
      const selFrom = row.querySelector(".r-from");
      const coraOpt = [...selFrom.options].find((o) => o.textContent.includes("Cora"));
      if (coraOpt) { selFrom.value = coraOpt.value; selFrom.dispatchEvent(new Event("change")); }
      const lab = row.querySelector(".r-label"); lab.value = "trusts"; lab.dispatchEvent(new Event("input"));
      const note = row.querySelector(".r-note"); note.value = "Cora relies on Bram in emergencies."; note.dispatchEvent(new Event("input"));
    });
    await p.click("#rp-nat-save");
    await p.waitForFunction(() => !document.getElementById("rp-nat-save"), { timeout: 8000 });
    await sleep(150);
    check("Naturalness drawer & relationship note saved", true);

    // 12. Inspector: Speaker Decision + per-character filtering (Cora cannot see Bram's thought OR unwitnessed 8841)
    await p.evaluate(() => { const el = document.getElementById("rp-btn-inspect"); el?.scrollIntoView(); el?.click(); });
    await p.waitForSelector("#rp-insp-char", { visible: true });
    if (!MOBILE) await p.screenshot({ path: path.join(SHOT_DIR, "inspector-speaker-decision.png") });
    await p.evaluate(() => {
      const sel = document.getElementById("rp-insp-char");
      const coraOpt = [...sel.options].find((o) => o.textContent.includes("Cora"));
      if (coraOpt) { sel.value = coraOpt.value; sel.dispatchEvent(new Event("change")); }
    });
    await sleep(300);
    const coraInsp = await p.evaluate(() => {
      const txt = document.getElementById("rp-insp-pre")?.textContent || "";
      const body = document.querySelector(".rp-modal-body")?.innerText || "";
      return {
        hasDecision: body.includes("Speaker Decision"),
        thoughtHidden: !txt.includes("coil is cracked"),
        unwitnessedHidden: !txt.includes("8841"),
        hasGapMarker: txt.includes("not present in the scene"),
        hasRel: txt.includes("relies on Bram in emergencies"),
      };
    });
    check("Inspector shows Speaker Decision", coraInsp.hasDecision);
    check("Bram's private thought hidden from Cora's prompt", coraInsp.thoughtHidden);
    check("Unwitnessed message (8841) hidden from Cora's prompt with gap marker", coraInsp.unwitnessedHidden && coraInsp.hasGapMarker, JSON.stringify(coraInsp));
    check("Relationship note injected into Cora's prompt", coraInsp.hasRel);
    await p.click("#rp-insp-ok");

    // 13. Stop cancels chained reply + mobile screenshot with typing indicator & dimmed absent member
    const beforeStop = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
    await p.type("#input", "stoptest: trigger a two-speaker chain");
    await p.click("#send");
    await p.waitForSelector("#rp-typing", { visible: true, timeout: 6000 });
    if (MOBILE) { await p.evaluate(() => { document.querySelector(".storage-warn button, .toast")?.remove(); document.getElementById("rp-typing")?.scrollIntoView({ block: "end" }); }); await sleep(100); await p.screenshot({ path: path.join(SHOT_DIR, "group-typing-absent-mobile.png") }); }
    // Stop immediately via Stop button / LMWRoleplay.stop()
    await p.evaluate(() => window.LMWRoleplay.stop());
    await p.waitForFunction(() => !window.LMWRoleplay.isGenerating(), { timeout: 10000 });
    await sleep(400);
    const afterStopCount = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
    // Should NOT have completed both speakers (at most user msg + 1st speaker, never both)
    check("Stop cancelled chained replies cleanly", afterStopCount < beforeStop + 3 && !(await p.evaluate(() => !!document.getElementById("rp-typing"))), `before=${beforeStop} after=${afterStopCount}`);

    // 14. Scene image generation via mock ComfyUI
    await p.evaluate(() => { const el = document.getElementById("rp-btn-scene"); el?.scrollIntoView(); el?.click(); });
    await p.waitForSelector(".rp-scene-img", { visible: true, timeout: 15000 });
    check("Scene image generated inline via ComfyUI", true);

    // 14b. Story Mode v2.7.0 checks: Scene header, /skip + needs decay, Minds panel (2 groups, Mana hidden),
    //      /whisper isolation, lie->belief + NPC + memory extraction, Inspector memories, Narrator mode,
    //      Proactive action in auto mode, /event world event, Character View hiding thoughts & needs
    await p.type("#input", "/location Silver Comet Bridge");
    await p.click("#send");
    await sleep(300);
    await p.type("#input", "/time 8:00 PM");
    await p.click("#send");
    await p.waitForFunction(() => document.getElementById("rp-sc-time")?.textContent?.includes("8:00 PM"), { timeout: 6000 });
    const beforeSkipHunger = await p.evaluate(() => {
      const c = window.LMWRoleplay.state.chats.find((x) => x.id === window.LMWRoleplay.state.currentChatId);
      const bram = window.LMWRoleplay.state.characters.find((x) => x.name.includes("Bram"));
      const sp = window.LMWRoleplayCore.ensureCharacterSpace(c.story_state, bram.id, bram);
      return sp.needs.hunger;
    });
    await p.type("#input", "/skip 3 hours");
    await p.click("#send");
    await p.waitForFunction(() => document.getElementById("rp-sc-time")?.textContent?.includes("11:00 PM"), { timeout: 8000 });
    const afterSkipHunger = await p.evaluate(() => {
      const c = window.LMWRoleplay.state.chats.find((x) => x.id === window.LMWRoleplay.state.currentChatId);
      const bram = window.LMWRoleplay.state.characters.find((x) => x.name.includes("Bram"));
      const sp = window.LMWRoleplayCore.ensureCharacterSpace(c.story_state, bram.id, bram);
      return sp.needs.hunger;
    });
    check("Scene header shows location & /skip advances time + increases needs", afterSkipHunger > beforeSkipHunger, `before=${beforeSkipHunger} after=${afterSkipHunger}`);
    if (MOBILE) {
      await p.evaluate(() => document.querySelector(".storage-warn button, .toast")?.remove());
      await p.screenshot({ path: path.join(SHOT_DIR, "mobile-chat-scene-header.png") });
    }

    // Character Minds panel: 2 groups (Resources + Needs) & Mana hidden for non-mana Bram
    await p.evaluate(() => { const el = document.getElementById("rp-btn-minds"); el?.scrollIntoView(); el?.click(); });
    await p.waitForSelector(".rp-needs-group", { visible: true, timeout: 6000 });
    const needsCheck = await p.evaluate(() => {
      const bramBtn = [...document.querySelectorAll("[data-mchar]")].find((b) => b.textContent.includes("Bram"));
      if (bramBtn) bramBtn.click();
      const resGrp = document.querySelector('.rp-needs-group[data-group="resource"]');
      const needGrp = document.querySelector('.rp-needs-group[data-group="need"]');
      const hasMana = !!document.querySelector('.rp-need-row[data-need="mana"]');
      const hasHealth = !!document.querySelector('.rp-need-row[data-need="health"]');
      const hasBowels = !!document.querySelector('.rp-need-row[data-need="bowels"]');
      return { twoGroups: !!resGrp && !!needGrp, hasMana, hasHealth, hasBowels };
    });
    check("Needs bars render in 2 groups & Mana hidden for non-mana character", needsCheck.twoGroups && !needsCheck.hasMana && needsCheck.hasHealth && needsCheck.hasBowels, JSON.stringify(needsCheck));
    if (MOBILE) await p.screenshot({ path: path.join(SHOT_DIR, "mobile-character-minds-needs.png") });
    await p.click("#rp-mind-done");

    // Whisper reaches ONLY target (Bram), NOT Cora
    const beforeWhisper = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
    await p.type("#input", '/whisper "Bram Ironhand" meet me in the cargo bay');
    await p.click("#send");
    await p.waitForFunction((n) => !window.LMWRoleplay.state.generating && window.LMWRoleplay.state.messages.length >= n + 2, { timeout: 15000 }, beforeWhisper);
    await p.evaluate(() => { const el = document.getElementById("rp-btn-inspect"); el?.scrollIntoView(); el?.click(); });
    await p.waitForSelector("#rp-insp-char", { visible: true });
    await p.evaluate(() => {
      const sel = document.getElementById("rp-insp-char");
      const coraOpt = [...sel.options].find((o) => o.textContent.includes("Cora"));
      if (coraOpt) { sel.value = coraOpt.value; sel.dispatchEvent(new Event("change")); }
    });
    await sleep(300);
    const coraWhisperHidden = await p.evaluate(() => !(document.getElementById("rp-insp-pre")?.textContent || "").includes("cargo bay"));
    check("Whisper reaches only target (hidden from Cora in Inspector)", coraWhisperHidden);
    await p.click("#rp-insp-ok");

    // Lie -> belief + NPC auto-added to chat lorebook + episodic memory extracted
    // Ensure memoryEvery = 1 so memory extraction triggers on this turn
    await p.evaluate(() => { const el = document.getElementById("rp-btn-storymode"); el?.scrollIntoView(); el?.click(); });
    await p.waitForSelector("#rp-sm-memn", { visible: true });
    if (!MOBILE) await p.screenshot({ path: path.join(SHOT_DIR, "story-drawer-settings.png") });
    const segLabels = await p.evaluate(() => {
      const labels = (id) => [...document.querySelectorAll("#" + id + "-seg .rp-seg-btn")].map((b) => (b.textContent || "").trim());
      const active = (id) => [...document.querySelectorAll("#" + id + "-seg .rp-seg-btn.active")].map((b) => (b.textContent || "").trim());
      return {
        mature: labels("rp-sm-mature"),
        matureActive: active("rp-sm-mature"),
        director: labels("rp-sm-director"),
        voiceMode: labels("rp-sm-vmode"),
        voiceEngine: labels("rp-sm-veng"),
      };
    });
    check("v2.13.3 Mature content segmented buttons show Off, When it fits the scene, Explicit", JSON.stringify(segLabels.mature) === JSON.stringify(["Off", "When it fits the scene", "Explicit"]) && segLabels.matureActive.length === 1, JSON.stringify(segLabels));
    check("v2.13.3 Plot director and voice segmented buttons keep their labels", segLabels.director.join("|") === "Off|Subtle (default)|Active" && segLabels.voiceMode.join("|") === "Read everything|Dialogue only|Dialogue + narrator voice" && segLabels.voiceEngine.join("|") === "Built-in (browser)|Rig voices (Kokoro-82M)|Custom voice (clone)", JSON.stringify(segLabels));
    const narrDefaultOff = await p.evaluate(() => !document.getElementById("rp-sm-narrator").checked);
    check("Narrator mode is OFF by default", narrDefaultOff);
    await p.evaluate(() => {
      document.getElementById("rp-sm-memn").value = "1";
      document.getElementById("rp-sm-pchance").value = "1";
    });
    await p.click("#rp-sm-save");
    await p.waitForFunction(() => !document.getElementById("rp-sm-save"), { timeout: 10000 });
    await sleep(150);

    const beforeLie = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
    await p.type("#input", "lietest: Bram, the reactor core was already replaced yesterday!");
    await p.click("#send");
    await p.waitForFunction((n) => !window.LMWRoleplay.state.generating && window.LMWRoleplay.state.messages.length >= n + 2, { timeout: 20000 }, beforeLie);
    await sleep(500);
    const lieCheck = await p.evaluate(() => {
      const c = window.LMWRoleplay.state.chats.find((x) => x.id === window.LMWRoleplay.state.currentChatId);
      const bram = window.LMWRoleplay.state.characters.find((x) => x.name.includes("Bram"));
      const sp = c?.story_state?.spaces?.[bram?.id];
      const hasBelief = (sp?.beliefs || []).some((b) => /replaced yesterday/i.test(b.text) && b.possiblyFalse);
      const npcBook = window.LMWRoleplay.state.lorebooks.find((b) => b.scope === "chat" && b.chat_id === c.id);
      const npcEntries = npcBook ? (window.LMWRoleplay.state.entriesByBook.get(npcBook.id) || []) : [];
      const hasNpc = npcEntries.some((e) => /Quartermaster/i.test(e.comment || e.content));
      const hasMem = (window.LMWRoleplay.state.memories || []).some((m) => m.character_id === bram.id && /replaced/i.test(m.content));
      return { hasBelief, hasNpc, hasMem };
    });
    check("Lie stored as possiblyFalse belief in Bram's private space", lieCheck.hasBelief, JSON.stringify(lieCheck));
    check("On-the-fly NPC auto-added to chat lorebook", lieCheck.hasNpc, JSON.stringify(lieCheck));
    check("Episodic memory stored for Bram", lieCheck.hasMem, JSON.stringify(lieCheck));

    // Story State panel screenshot (desktop)
    await p.evaluate(() => { const el = document.getElementById("rp-btn-state"); el?.scrollIntoView(); el?.click(); });
    await p.waitForSelector("#rp-ss-inv", { visible: true });
    if (!MOBILE) await p.screenshot({ path: path.join(SHOT_DIR, "story-state-panel.png") });
    await p.click("#rp-ss-ok");

    // Inspector with recalled memories screenshot
    await p.evaluate(() => { const el = document.getElementById("rp-btn-inspect"); el?.scrollIntoView(); el?.click(); });
    await p.waitForSelector("#rp-insp-memories", { visible: true });
    await p.evaluate(() => {
      const sel = document.getElementById("rp-insp-char");
      const bramOpt = [...sel.options].find((o) => o.textContent.includes("Bram"));
      if (bramOpt) { sel.value = bramOpt.value; sel.dispatchEvent(new Event("change")); }
    });
    await sleep(300);
    const inspMemOk = await p.evaluate(() => (document.getElementById("rp-insp-memories")?.textContent || "").includes("reactor core"));
    check("Inspector displays recalled memories for Bram", inspMemOk);
    if (!MOBILE) await p.screenshot({ path: path.join(SHOT_DIR, "inspector-recalled-memories.png") });
    await p.click("#rp-insp-ok");

    // World event via /event
    const beforeEv = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
    await p.type("#input", "/event sudden storm");
    await p.click("#send");
    await p.waitForFunction((n) => window.LMWRoleplay.state.messages.length >= n + 1 && document.body.innerText.includes("squall"), { timeout: 15000 }, beforeEv);
    check("World event generated via /event", true);

    // Narrator mode toggle -> produces prose turn
    await p.evaluate(() => { const el = document.getElementById("rp-btn-storymode"); el?.scrollIntoView(); el?.click(); });
    await p.waitForSelector("#rp-sm-narrator", { visible: true });
    await p.click("#rp-sm-narrator");
    await p.click("#rp-sm-save");
    await p.waitForFunction(() => !document.getElementById("rp-sm-save"), { timeout: 10000 });
    await sleep(150);
    const beforeNar = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
    await p.type("#input", "I scan the dark horizon from the bridge.");
    await p.click("#send");
    await p.waitForFunction((n) => !window.LMWRoleplay.state.generating && window.LMWRoleplay.state.messages.length >= n + 2, { timeout: 15000 }, beforeNar);
    const narOk = await p.evaluate(() => window.LMWRoleplay.state.messages.some((m) => m.extra?.narrator && window.LMWRoleplayCore.activeSwipeText(m).includes("Lantern light")));
    check("Narrator mode toggle produced story prose turn", narOk);
    // Turn Narrator mode back OFF before proactive auto test
    await p.evaluate(() => { const el = document.getElementById("rp-btn-storymode"); el?.scrollIntoView(); el?.click(); });
    await p.waitForSelector("#rp-sm-narrator", { visible: true });
    await p.click("#rp-sm-narrator");
    await p.click("#rp-sm-save");
    await p.waitForFunction(() => !document.getElementById("rp-sm-save"), { timeout: 10000 });
    await sleep(150);

    // Proactive action in Auto mode
    const beforeAuto = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
    await p.evaluate(() => { const el = document.getElementById("rp-btn-auto"); el?.scrollIntoView(); el?.click(); });
    await p.waitForFunction((n) => window.LMWRoleplay.state.messages.some((m, idx) => idx >= n && m.extra?.proactive), { timeout: 20000 }, beforeAuto);
    await p.evaluate(() => window.LMWRoleplay.stop());
    await p.waitForFunction(() => !window.LMWRoleplay.isGenerating(), { timeout: 10000 });
    check("Proactive character action appeared in Auto mode", true);

    // Character View hides another character's thoughts & needs
    await p.evaluate(() => { const el = document.getElementById("rp-btn-viewmode"); el?.scrollIntoView(); el?.click(); });
    // Switching views saves the setting asynchronously before re-rendering.
    await p.waitForFunction(() => {
      const b = document.getElementById("rp-btn-viewmode");
      return b && /Character/.test(b.textContent || "");
    }, { timeout: 10000 }).catch(() => {});
    await sleep(300);
    const cvThoughtHidden = await p.evaluate(() => !document.querySelector(".rp-thought"));
    await p.evaluate(() => { const el = document.getElementById("rp-btn-minds"); el?.scrollIntoView(); el?.click(); });
    await p.waitForSelector("#rp-charview-notice", { visible: true, timeout: 5000 });
    const cvNeedsHidden = await p.evaluate(() => !document.querySelector(".rp-need-row") && !!document.getElementById("rp-charview-notice"));
    await p.click("#rp-cv-ok");
    check("Character View hides other characters' thoughts & needs", cvThoughtHidden && cvNeedsHidden, `thoughtHidden=${cvThoughtHidden} needsHidden=${cvNeedsHidden}`);

    // 14b. v2.7.2: every labeled field in the character and group editors has an accessible subtitle
    {
      const originalViewport = p.viewport();
      const sizes = MOBILE ? [[390, 844], [360, 740]] : [[VIEW.width, VIEW.height]];
      for (const [w, h] of sizes) {
        if (MOBILE) {
          await p.setViewport({ ...originalViewport, width: w, height: h });
          await sleep(250);
        }
        for (const kind of ["character", "group"]) {
          for (const editing of [false, true]) {
            await p.evaluate((kind, editing) => {
              const st = window.LMWRoleplay.state;
              if (kind === "character") window.LMWRoleplay.openCharacterModal(editing ? st.characters[0] : null);
              else window.LMWRoleplay.openGroupModal(editing ? st.groups[0] : null);
            }, kind, editing);
            await p.waitForSelector(kind === "character" ? "#rp-ch-name" : "#rp-grp-name", { visible: true });
            const res = await p.evaluate((kind) => {
              const card = document.querySelector("#rp-modal-root .rp-modal-card");
              const body = card.querySelector(".rp-modal-body");
              const missing = [], over = [];
              const hints = [...card.querySelectorAll(".rp-editor-hint")];
              const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
              const controls = [...body.querySelectorAll("input, textarea, select")];
              for (const c of controls) {
                const name = c.id || (c.dataset.cid ? "member " + c.dataset.cid : c.dataset.mute ? "mute " + c.dataset.mute : "unnamed");
                const ids = (c.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
                const described = ids.map((id) => document.getElementById(id));
                const linked = described.filter((d) => d && d.classList.contains("rp-editor-hint"));
                if (!ids.length || described.some((d) => !d) || !linked.length || !linked.every((d) => d.textContent.trim() && visible(d))) {
                  missing.push(name);
                  continue;
                }
                if (c.dataset.cid || c.dataset.mute) continue;
                const label = c.closest("label");
                const own = c.type === "file" ? [...(c.closest(".rp-editor-section") || c.parentElement).querySelectorAll(".rp-editor-hint")] : label ? [...label.querySelectorAll(".rp-editor-hint")] : linked;
                if (!own.includes(linked[0])) missing.push(name + " (not under its own title)");
                const title = c.getAttribute("aria-labelledby") ? document.getElementById(c.getAttribute("aria-labelledby")) : null;
                if (c.type !== "file") {
                  if (!title || !title.textContent.trim()) missing.push(name + " (title)");
                  else if (linked[0].getBoundingClientRect().top < title.getBoundingClientRect().bottom - 2) missing.push(name + " (subtitle position)");
                }
              }
              body.querySelectorAll(".rp-editor-section > strong").forEach((title) => {
                const d = title.nextElementSibling;
                if (!d || !d.classList.contains("rp-editor-hint") || !d.textContent.trim()) missing.push("section " + title.textContent);
              });
              const cr = card.getBoundingClientRect();
              for (const el of [card, body, ...controls.filter((c) => c.type !== "file"), ...hints]) {
                const r = el.getBoundingClientRect();
                if (r.left < cr.left - 1 || r.right > cr.right + 1) over.push(el.id || el.className || el.tagName);
                if (el.classList.contains("rp-editor-hint") && el.scrollWidth > el.clientWidth + 1) over.push(el.id + " text");
              }
              if (body.scrollWidth > body.clientWidth + 1) over.push("modal body scrolls horizontally");
              if (document.documentElement.scrollWidth > window.innerWidth + 1) over.push("document scrolls horizontally");
              const ids = [...card.querySelectorAll("[id]")].map((e) => e.id);
              const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
              const expected = kind === "character" ? 15 : 7;
              return { controls: controls.length, expected, subtitles: hints.filter((d) => d.textContent.trim()).length, missing, over, dup };
            }, kind);
            const name = "Editor subtitles " + w + "px: " + (editing ? "edit " : "new ") + kind;
            check(name + " fields all have subtitles", res.controls >= res.expected && res.subtitles > 0 && res.missing.length === 0 && res.dup.length === 0, JSON.stringify(res));
            if (MOBILE) check(name + " no horizontal overflow", res.over.length === 0, JSON.stringify(res.over));
            else check(name + " no horizontal overflow", res.over.length === 0, JSON.stringify(res.over));

            if (editing && (!MOBILE || w === 390)) {
              await p.evaluate(() => { document.querySelector("#rp-modal-root .rp-modal-body").scrollTop = 0; });
              await sleep(100);
              await p.screenshot({ path: path.join(SHOT_DIR, kind + "-editor-" + TAG + "-" + w + "-top.png") });
              if (kind === "character" && MOBILE) {
                await p.evaluate(() => { document.getElementById("rp-title-chEx").scrollIntoView({ block: "start" }); });
                await sleep(100);
                await p.screenshot({ path: path.join(SHOT_DIR, "character-editor-mobile-390-scrolled.png") });
              }
              if (kind === "group" && MOBILE) {
                await p.evaluate(() => { const b = document.querySelector("#rp-modal-root .rp-modal-body"); b.scrollTop = b.scrollHeight; });
                await sleep(100);
                await p.screenshot({ path: path.join(SHOT_DIR, "group-editor-mobile-390-scrolled.png") });
              }
            }
            await p.evaluate(() => document.getElementById("rp-m-close")?.click());
          }
        }
      }
      if (MOBILE) {
        await p.setViewport(originalViewport);
        await sleep(250);
      }
    }

    // v2.7.2: help subtitles in the remaining Roleplay panels and app settings
    {
      const originalViewport = p.viewport();
      const widths = MOBILE ? [390, 360] : [VIEW.width];
      const rpPanels = [
        ['persona', 'openPersonaModal', null],
        ['lorebook', 'openLorebookModal', null],
        ['author\'s note and memory', 'openStoryModal', null],
        ['prompt and sampler', 'openPromptModal', null],
        ['natural', 'openNaturalModal', 'settings'],
        ['relationships', 'openNaturalModal', 'relationships'],
        ['story', 'openStoryModeModal', 'settings'],
        ['minds', 'openCharacterSpaceModal', null],
        ['state', 'openStoryStateModal', 'state'],
        ['scene header', 'openStoryStateModal', 'scene'],
      ];
      const inspect = async (selector) => p.evaluate((selector) => {
        const root = document.querySelector(selector);
        if (!root) return { exists: false, missing: [], overflow: [], broken: [] };
        const missing = [], overflow = [], broken = [];
        const controls = [...root.querySelectorAll('input:not([type=hidden]),select,textarea')];
        for (const c of controls) {
          const ids = (c.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
          const ds = ids.map((id) => document.getElementById(id));
          if (!ds.some((d) => d && (d.classList.contains('help-sub') || d.classList.contains('rp-editor-hint')) && d.textContent.trim())) {
            missing.push(c.id || c.getAttribute('data-k') || c.getAttribute('data-p') || c.getAttribute('data-lk') || c.className || c.outerHTML.slice(0, 100));
          }
        }
        for (const h of root.querySelectorAll('.help-sub')) {
          if (!h.textContent.trim()) broken.push(h.id);
          const r = h.getBoundingClientRect();
          if (!r.width && !r.height) continue;
          if (r.left < -1 || r.right > window.innerWidth + 1 || h.scrollWidth > h.clientWidth + 2) overflow.push(h.id + ':' + Math.round(r.left) + '-' + Math.round(r.right));
        }
        const body = root.querySelector('.rp-modal-body') || root;
        if (body.scrollWidth > body.clientWidth + 2 && getComputedStyle(body).overflowX !== 'hidden') overflow.push('container ' + body.scrollWidth + '>' + body.clientWidth);
        return { exists: true, controls: controls.length, hints: root.querySelectorAll('.help-sub').length, missing, overflow, broken };
      }, selector);
      const report = (w, name, res) => {
        res.missing = [...new Set(res.missing || [])];
        check('Help subtitles ' + w + 'px: ' + name, res.exists && res.hints > 0 && !res.missing.length && !res.broken.length && !res.overflow.length, JSON.stringify(res));
      };
      for (const w of widths) {
        if (MOBILE) {
          await p.setViewport({ ...originalViewport, width: w, height: w === 360 ? 740 : 844 });
          await sleep(200);
        }
        await p.evaluate(() => window.LMWRoleplay.openStoryModeModal('settings'));
        await sleep(150);
        const viewChanged = await p.evaluate(() => {
          const v = document.getElementById('rp-sm-view');
          if (v && v.value !== 'author') { v.value = 'author'; document.getElementById('rp-sm-save').click(); return true; }
          document.getElementById('rp-m-close')?.click();
          return false;
        });
        if (viewChanged) await sleep(400);
        for (const [name, fn, arg] of rpPanels) {
          await p.evaluate((fn, arg) => { window.LMWRoleplay[fn](arg || undefined); }, fn, arg);
          await sleep(150);
          if (name === 'lorebook') {
            const none = await p.evaluate(() => !document.getElementById('rp-e-keys'));
            if (none) { await p.evaluate(() => document.getElementById('rp-lb-new')?.click()); await p.waitForSelector('#rp-e-keys', { timeout: 10000 }); await sleep(100); }
          }
          if (name === 'relationships') {
            await p.evaluate(() => {
              if (!document.querySelector('.rp-rel-row')) document.querySelector('#rp-nat-pane-relationships button')?.click();
            });
            await sleep(100);
          }
          const res = await inspect('#rp-modal-root .rp-modal-card');
          const subtabs = [];
          if (name === 'minds') subtabs.push(['data-mtab', ['goals', 'memories', 'beliefs']]);
          if (name === 'state') subtabs.push(['data-sst', ['scene', 'npcs']]);
          if (name === 'story') subtabs.push(['data-smt', ['prose', 'needs']]);
          for (const [attr, tabs] of subtabs) {
            for (const tab of tabs) {
              await p.evaluate((attr, tab) => document.querySelector('[' + attr + '="' + tab + '"]')?.click(), attr, tab);
              await sleep(100);
              const more = await inspect('#rp-modal-root .rp-modal-card');
              res.missing.push(...(more.missing || []).map((x) => tab + ':' + x));
              res.overflow.push(...(more.overflow || []).map((x) => tab + ':' + x));
              res.broken.push(...(more.broken || []));
            }
          }
          report(w, name, res);
          if (MOBILE && w === 390 && ['lorebook', 'natural', 'story', 'minds'].includes(name)) {
            await p.evaluate((name) => { if (name === 'minds') document.querySelector('[data-mtab="needs"]')?.click(); }, name);
            await sleep(100);
            if (name === 'lorebook') await p.evaluate(() => document.getElementById('rp-e-keys')?.closest('label')?.scrollIntoView({ block: 'center' }));
            await p.screenshot({ path: path.join(SHOT_DIR, 'help-' + name + '-mobile-390.png') });
          }
          await p.evaluate(() => document.getElementById('rp-m-close')?.click());
        }
        for (const [name, open, root, close] of [
          ['main settings', '#open-settings', '#settings', '#settings-cancel'],
          ['agent settings', '#open-agent-settings', '#agent-settings', '#agent-settings-close'],
        ]) {
          await p.evaluate((open) => document.querySelector(open)?.click(), open);
          await sleep(500);
          report(w, name, await inspect(root));
          if (w === 390 || !MOBILE) await p.screenshot({ path: path.join(SHOT_DIR, 'help-' + name.replace(/ /g, '-') + '-' + TAG + '.png') });
          await p.evaluate((close) => document.querySelector(close)?.click(), close);
        }
        report(w, 'Gallery filters', await inspect('#gallery-filter-panel'));
        const switchMode = async (mode) => {
          await p.evaluate((mode) => {
            document.getElementById('mode-btn')?.click();
            document.getElementById('mode-opt-' + mode)?.click();
          }, mode);
          await sleep(400);
        };
        for (const mode of ['comfy', 'video', 'music']) {
          await switchMode(mode);
          await p.evaluate(() => document.querySelector('#comfy-strip [data-a="panel"]')?.click());
          await sleep(500);
          for (const tab of (mode === 'comfy' ? ['simple', 'conn', 'gpu', 'privacy'] : ['simple'])) {
            await p.evaluate((tab) => document.querySelector('.cf-panel [data-p="tab"][data-t="' + tab + '"]')?.click(), tab);
            await sleep(350);
            report(w, mode + ' settings ' + tab, await inspect('.cf-panel'));
            if (MOBILE && w === 390 && tab === 'simple' && mode === 'comfy') await p.screenshot({ path: path.join(SHOT_DIR, 'help-comfy-mobile-390.png') });
          }
          await p.evaluate(() => document.querySelector('.cf-panel [data-p="close"]')?.click());
        }
        await switchMode('roleplay');
        if (await p.evaluate(() => !!window.LMWLoras?.open)) {
          await p.evaluate(() => window.LMWLoras.open('library', 'lora'));
          await sleep(600);
          report(w, 'LoRA library', await inspect('#lora-page'));
          await p.evaluate(() => window.LMWLoras.open('create'));
          await sleep(700);
          const create = await inspect('#lora-page');
          if (create.exists && create.controls > 5) report(w, 'Create LoRA', create);
          await p.evaluate(() => document.querySelector('#lora-page [data-l="close"]')?.click());
          await p.keyboard.press('Escape');
          await sleep(150);
        }
      }
      if (MOBILE) { await p.setViewport(originalViewport); await sleep(250); }
    }

    // 14c. v2.7.1 mobile declutter: bars stay on one line, every former toolbar control is reachable in <= 2 taps
    if (MOBILE) {
      for (const [w, h] of [[390, 844], [360, 740]]) {
        await p.setViewport({ width: w, height: h, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
        await sleep(400);
        const lay = await p.evaluate(() => {
          const vis = (el) => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
          const rows = [...document.querySelectorAll("#rp-bar .rp-bar-row, #rp-scene-header")].filter(vis);
          const wrapped = rows.filter((r) => {
            const kids = [...r.children].filter(vis);
            if (kids.length < 2) return false;
            const tops = kids.map((k) => k.getBoundingClientRect().top + k.getBoundingClientRect().height / 2);
            return Math.max(...tops) - Math.min(...tops) > 12;
          }).map((r) => r.className || r.id);
          const over = rows.filter((r) => r.scrollWidth > r.clientWidth + 1 && getComputedStyle(r).overflowX !== "auto" && !r.querySelector(".rp-members, .rp-scene-meta")).map((r) => r.className || r.id);
          const bar = document.getElementById("rp-bar").getBoundingClientRect();
          const more = document.getElementById("rp-btn-more");
          const mr = more?.getBoundingClientRect();
          return {
            wrapped, over, docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
            toolsHidden: !vis(document.querySelector(".rp-bar-tools")), moreVisible: vis(more),
            moreTap: mr ? Math.min(mr.width, mr.height) : 0,
            chromeBottom: Math.round(bar.bottom),
            chipsScroll: (() => { const m = document.querySelector(".rp-members"); return m ? getComputedStyle(m).overflowX : "none"; })(),
            msgActsHidden: [...document.querySelectorAll(".rp-msg .rp-act:not(.rp-msg-more)")].every((b) => !vis(b)),
          };
        });
        check("Declutter " + w + "x" + h + ": Roleplay rows do not wrap", lay.wrapped.length === 0, JSON.stringify(lay.wrapped));
        check("Declutter " + w + "x" + h + ": no horizontal overflow", lay.over.length === 0 && !lay.docOverflow, JSON.stringify(lay));
        check("Declutter " + w + "x" + h + ": toolbar collapsed behind ⋯ (>=40px tap target)", lay.toolsHidden && lay.moreVisible && lay.moreTap >= 40, JSON.stringify(lay));
        check("Declutter " + w + "x" + h + ": member chips scroll sideways", lay.chipsScroll === "auto", lay.chipsScroll);
        check("Declutter " + w + "x" + h + ": message actions tucked behind ⋯", lay.msgActsHidden);
        check("Declutter " + w + "x" + h + ": header + Roleplay bars use under 40% of the screen", lay.chromeBottom < h * 0.4, "bottom=" + lay.chromeBottom + " of " + h);
        const ids = ["rp-btn-persona", "rp-btn-lore", "rp-btn-story", "rp-btn-storymode", "rp-btn-minds", "rp-btn-state", "rp-btn-natural", "rp-btn-prompt", "rp-btn-inspect", "rp-btn-scene", "rp-btn-grp-edit"];
        const missing = [];
        for (const id of ids) {
          await p.click("#rp-btn-more");
          const sel = '#rp-tools-sheet [data-for="' + id + '"]';
          const ok = await p.waitForSelector(sel, { visible: true, timeout: 3000 }).then(() => true).catch(() => false);
          if (!ok) { missing.push(id); await p.keyboard.press("Escape"); continue; }
          const tap = await p.$eval(sel, (b) => Math.min(b.getBoundingClientRect().width, b.getBoundingClientRect().height));
          if (tap < 40) missing.push(id + " small");
          if (id === "rp-btn-scene") { await p.evaluate(() => document.querySelector("#rp-tools-sheet [data-close]")?.click()); await sleep(200); continue; }
          await p.click(sel);
          await sleep(600);
          const opened = await p.evaluate(() => !!document.querySelector(".rp-modal:not(.hidden) .rp-modal-card") && !document.getElementById("rp-tools-sheet"));
          if (!opened) missing.push(id + " no panel");
          await p.evaluate(() => { document.querySelector(".rp-modal:not(.hidden) #rp-m-close")?.click(); });
          await sleep(300);
        }
        check("Declutter " + w + "x" + h + ": all 11 toolbar controls reachable via ⋯ in 2 taps", missing.length === 0, missing.join(", "));
        await p.evaluate(() => { const b = [...document.querySelectorAll(".rp-msg .rp-msg-more")].pop(); b?.scrollIntoView({ block: "center" }); b?.click(); });
        await sleep(200);
        const actsShown = await p.evaluate(() => { const r = [...document.querySelectorAll(".rp-msg.rp-acts-open")].pop(); return !!r && [...r.querySelectorAll(".rp-act[data-act=edit], .rp-act[data-act=branch], .rp-act[data-act=del]")].every((b) => b.getClientRects().length > 0); });
        check("Declutter " + w + "x" + h + ": message ⋯ reveals Edit / Branch / Delete", actsShown);
        await p.evaluate(() => { document.querySelectorAll(".rp-msg.rp-acts-open .rp-msg-more").forEach((b) => b.click()); });
        await p.evaluate(() => document.getElementById("rp-scene-header")?.click());
        await sleep(200);
        const scOpen = await p.evaluate(() => ["rp-btn-viewmode", "rp-btn-skip1h", "rp-btn-sc-edit"].every((id) => document.getElementById(id)?.getClientRects().length > 0));
        check("Declutter " + w + "x" + h + ": tapping the scene header reveals Author, +1h and edit", scOpen);
        await p.screenshot({ path: path.join(SHOT_DIR, "declutter-" + w + "x" + h + "-scene-open.png") });
        await p.evaluate(() => document.getElementById("rp-scene-header")?.click());
        await p.evaluate(() => document.getElementById("open-sidebar").click());
        await sleep(600);
        const sbTop = await p.evaluate(() => { const s = document.getElementById("sidebar"); const sb = s.getBoundingClientRect(); const el = document.elementFromPoint(sb.left + sb.width / 2, window.innerHeight - 30); const chain = []; let n = el; while (n && chain.length < 5) { chain.push(n.tagName + (n.id ? "#" + n.id : "") + (typeof n.className === "string" && n.className ? "." + n.className.trim().replace(/\s+/g, ".") : "")); n = n.parentElement; } return { open: s.classList.contains("open"), hit: el ? (el.id || String(el.className)) : "none", chain, notice: !document.getElementById("storage-notice")?.classList.contains("hidden"), sb: [sb.left, sb.top, sb.width, sb.height, sb.bottom], ok: !!el?.closest("#sidebar") }; });
        check("Declutter " + w + "x" + h + ": sidebar stays above the composer", sbTop.ok, JSON.stringify(sbTop));
        await p.evaluate(() => document.querySelector("#close-sidebar")?.click());
        await sleep(400);
        await p.evaluate(() => document.getElementById("sidebar")?.classList.remove("open"));
      }
      await p.setViewport({ width: VIEW.width, height: VIEW.height, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      await sleep(300);
    }

    // 14e. v2.8.0: slash-command autocomplete, follow-up conversations, queued messages
    {
      const typeInto = async (text) => {
        await p.evaluate(() => { const i = document.getElementById("input"); i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); i.focus(); });
        await p.type("#input", text);
        await sleep(120);
      };
      // Make sure narrator mode is off and Cora is back in the scene.
      await p.evaluate(() => window.LMWRoleplay.openStoryModeModal());
      await p.waitForSelector("#rp-sm-narrator", { visible: true });
      if (await p.$eval("#rp-sm-narrator", (el) => el.checked)) await p.click("#rp-sm-narrator");
      await p.click("#rp-sm-save");
      await p.waitForFunction(() => !document.getElementById("rp-sm-save"), { timeout: 10000 });
      await typeInto("/enter Cora");
      await p.click("#send");
      await sleep(500);

      await typeInto("/");
      await p.waitForSelector("#rp-cmd-ac", { visible: true, timeout: 5000 });
      const acAll = await p.evaluate(() => {
        const rows = [...document.querySelectorAll("#rp-cmd-ac .rp-cmd-ac-row")];
        const ac = document.getElementById("rp-cmd-ac").getBoundingClientRect();
        const send = document.getElementById("send").getBoundingClientRect();
        return { n: rows.length, minH: Math.min(...rows.map((r) => r.getBoundingClientRect().height)), syntax: rows.map((r) => r.querySelector("code").textContent), overlapSend: !(ac.right <= send.left || ac.left >= send.right || ac.bottom <= send.top || ac.top >= send.bottom), overflow: document.documentElement.scrollWidth > window.innerWidth, acRight: ac.right, vw: window.innerWidth };
      });
      check("v2.8 '/' opens command popup listing every command with syntax", acAll.n === 18 && acAll.syntax.includes("/whisper <char> <text>") && acAll.syntax.includes("/state <char> <present|absent|asleep|unconscious|distant>"), JSON.stringify(acAll).slice(0, 400));
      check("v2.8 command rows are >=40px, popup avoids the send button, no overflow", acAll.minH >= 40 && !acAll.overlapSend && !acAll.overflow && acAll.acRight <= acAll.vw, JSON.stringify(acAll).slice(0, 300));
      if (MOBILE) await p.screenshot({ path: path.join(SHOT_DIR, "v280-autocomplete-mobile.png") });
      else await p.screenshot({ path: path.join(SHOT_DIR, "v280-autocomplete-desktop.png") });
      await p.type("#input", "wh");
      await sleep(120);
      const filtered = await p.evaluate(() => [...document.querySelectorAll("#rp-cmd-ac .rp-cmd-ac-syn")].map((e) => e.textContent));
      check("v2.8 typing filters commands (/wh -> /whisper)", filtered.length === 1 && filtered[0].startsWith("/whisper"), JSON.stringify(filtered));
      if (MOBILE) {
        await p.keyboard.press("Enter");
        await sleep(100);
        const v = await p.$eval("#input", (el) => el.value);
        check("v2.8 mobile Enter keeps newline behaviour while popup open (tap accepts)", v.includes("\n"), JSON.stringify(v));
        await typeInto("/wh");
        await p.waitForSelector("#rp-cmd-ac .rp-cmd-ac-row", { visible: true });
await p.tap("#rp-cmd-ac .rp-cmd-ac-row");
        await sleep(200);
      } else {
        await p.keyboard.press("ArrowDown");
        await p.keyboard.press("Enter");
      }
      await sleep(150);
      const accepted = await p.$eval("#input", (el) => el.value);
      const argRows = await p.evaluate(() => ({ open: !!document.getElementById("rp-cmd-ac"), rows: [...document.querySelectorAll("#rp-cmd-ac .rp-cmd-ac-syn")].map((e) => e.textContent), head: document.querySelector("#rp-cmd-ac .rp-cmd-ac-head")?.textContent || "" }));
      check("v2.8 accepting /whisper inserts it and offers character names", accepted === "/whisper " && argRows.open && argRows.rows.includes("Cora Vance") && /whisper <char> <text>/.test(argRows.head), JSON.stringify({ accepted, ...argRows }));
      if (MOBILE) await p.tap('#rp-cmd-ac .rp-cmd-ac-row:nth-child(3)');
      else { await p.keyboard.press("Tab"); }
      await sleep(150);
      const afterChar = await p.$eval("#input", (el) => el.value);
      check("v2.8 character argument completes to a member name", /^\/whisper "?[A-Z]/.test(afterChar) && afterChar.length > 9, JSON.stringify(afterChar));
      await p.keyboard.press("Escape");
      await sleep(100);
      await typeInto("/");
      await p.waitForSelector("#rp-cmd-ac", { visible: true });
      await p.keyboard.press("Escape");
      await sleep(100);
      check("v2.8 Esc closes the command popup", !(await p.$("#rp-cmd-ac")));
      await typeInto("");
      if (MOBILE) {
        await p.type("#input", "line one");
        await p.keyboard.press("Enter");
        await p.type("#input", "line two");
        const v = await p.$eval("#input", (el) => el.value);
        check("v2.8 mobile Enter still inserts a newline when popup is closed", v === "line one\nline two", JSON.stringify(v));
        await typeInto("");
      }

      // Follow-up chain: argument continues without user input, then ends.
      const beforeArg = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
      await typeInto("argue: who moved the cargo?");
      await p.click("#send");
      await p.waitForFunction(() => window.LMWRoleplay.state.generating, { timeout: 8000 }).catch(() => {});
      await p.waitForFunction(() => !window.LMWRoleplay.state.generating, { timeout: 60000 });
      await sleep(300);
      const argMsgs = await p.evaluate((n) => window.LMWRoleplay.state.messages.slice(n).map((m) => ({ s: m.speaker_name, r: m.role, fu: !!m.extra?.follow_up })), beforeArg);
      const fuCount = argMsgs.filter((m) => m.fu).length;
      const fuSpeakers = new Set(argMsgs.filter((m) => m.r === "assistant").map((m) => m.s));
      check("v2.8 follow-up chain: 2+ characters talk without user input", fuCount >= 2 && fuSpeakers.size >= 2, JSON.stringify(argMsgs));
      check("v2.8 follow-up chain ends on its own", !(await p.evaluate(() => window.LMWRoleplay.state.generating)) && fuCount < 12, "followUps=" + fuCount);

      await openRpTool(p, "rp-btn-inspect");
      await p.waitForSelector(".rp-insp-followup", { visible: true, timeout: 8000 });
      const fuInsp = await p.$eval(".rp-insp-followup", (el) => el.textContent.replace(/\s+/g, " "));
      check("v2.9 Inspector shows momentum, stake, reason, and per-character chances for the last follow-up round", /Momentum/.test(fuInsp) && /Stake/.test(fuInsp) && /Reason/.test(fuInsp) && /Chance/.test(fuInsp) && /Decision/.test(fuInsp), fuInsp.slice(0, 350));
      await p.click("#rp-insp-ok");
      await sleep(200);

      // Natural settings
      await openRpTool(p, "rp-btn-natural");
      await p.waitForSelector("#rp-nat-flow", { visible: true });
      await p.$eval("#rp-nat-flow", (el) => el.scrollIntoView({ block: "center" }));
      const natFu = await p.evaluate(() => ({ on: document.getElementById("rp-nat-fu").checked, flow: document.getElementById("rp-nat-flow").value, cap: document.getElementById("rp-nat-fucap").value, decay: document.getElementById("rp-nat-fudecay").value, hint: !!document.getElementById("rp-hint-natFlow") }));
      check("v2.9 Natural drawer has conservative Conversation flow default (35) and advanced knobs", natFu.on && natFu.flow === "35" && natFu.cap === "10" && Number(natFu.decay) === 0.72 && natFu.hint, JSON.stringify(natFu));
      await sleep(200);
      await p.screenshot({ path: path.join(SHOT_DIR, "v280-natural-flow-" + TAG + ".png") });
      await p.click("#rp-nat-cancel");
      await sleep(200);

      // v2.9.0: Mundane line -> only direct responder replies, no filler follow-up chain
      const beforeMundane = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
      await typeInto("I'm home.");
      await p.click("#send");
      await p.waitForFunction(() => window.LMWRoleplay.state.generating, { timeout: 8000 }).catch(() => {});
      await p.waitForFunction(() => !window.LMWRoleplay.state.generating, { timeout: 30000 });
      await sleep(300);
      const mundaneMsgs = await p.evaluate((n) => window.LMWRoleplay.state.messages.slice(n).map((m) => ({ s: m.speaker_name, r: m.role, fu: !!m.extra?.follow_up })), beforeMundane);
      check("v2.9 mundane line hands back to user with 0 follow-ups", mundaneMsgs.filter((m) => m.r === "assistant").length === 1 && mundaneMsgs.filter((m) => m.fu).length === 0, JSON.stringify(mundaneMsgs));

      // v2.9.0: Filler follow-up reply is silently discarded (not saved) and ends the chain
      const beforeFiller = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
      await typeInto("fillertest: check the log");
      await p.click("#send");
      await p.waitForFunction(() => window.LMWRoleplay.state.generating, { timeout: 8000 }).catch(() => {});
      await p.waitForFunction(() => !window.LMWRoleplay.state.generating, { timeout: 30000 });
      await sleep(300);
      const fillerMsgs = await p.evaluate((n) => window.LMWRoleplay.state.messages.slice(n).map((m) => ({ s: m.speaker_name, r: m.role, fu: !!m.extra?.follow_up, c: m.content })), beforeFiller);
      check("v2.9 filler follow-up reply is silently discarded and not saved", fillerMsgs.filter((m) => m.r === "assistant").length === 1 && !fillerMsgs.some((m) => /Yeah, sounds good/i.test(m.c)), JSON.stringify(fillerMsgs));

      // Queue while generating
      const beforeQ = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
      await typeInto("argue queuetest: slow reply please");
      await p.click("#send");
      await p.waitForFunction(() => window.LMWRoleplay.state.generating, { timeout: 8000 });
      await sleep(300);
      await typeInto("queued hello from me");
      await p.waitForSelector("#rp-queue-btn", { visible: true, timeout: 5000 });
      const qbtn = await p.evaluate(() => ({ send: document.getElementById("send").textContent, q: document.getElementById("rp-queue-btn")?.textContent }));
      check("v2.8 queue button appears beside Stop while generating", qbtn.send.includes("■") && !!qbtn.q, JSON.stringify(qbtn));
      const queuedOk = await p.evaluate(() => {
        if (!window.LMWRoleplay.state.generating) return false;
        window.LMWRoleplay.queueMessage(document.getElementById("input").value);
        document.getElementById("input").value = "";
        return true;
      });
      if (!queuedOk) { await p.click("#send"); }
      await p.waitForSelector("#rp-queue-pill", { visible: true, timeout: 5000 });
      const pill = await p.$eval("#rp-queue-pill", (el) => el.innerText);
      check("v2.8 queued message shows pending pill", /Queued — will send after/.test(pill) && /queued hello/.test(pill), pill);
      if (MOBILE) await p.screenshot({ path: path.join(SHOT_DIR, "v280-queued-pill-mobile.png") });
      await p.waitForFunction(() => !window.LMWRoleplay.state.generating && !window.LMWRoleplay.state.drainingQueue, { timeout: 60000 });
      await sleep(400);
      const qMsgs = await p.evaluate((n) => window.LMWRoleplay.state.messages.slice(n).map((m) => ({ s: m.speaker_name, r: m.role, t: window.LMWRoleplayCore.activeSwipeText(m).slice(0, 40), fu: !!m.extra?.follow_up })), beforeQ);
      const qi = qMsgs.findIndex((m) => m.r === "user" && m.t.includes("queued hello"));
      const fuBeforeQueue = qMsgs.slice(0, qi).filter((m) => m.fu).length;
      check("v2.8 queued message posts right after the current reply and cancels follow-ups", qi >= 2 && fuBeforeQueue === 0 && !(await p.$("#rp-queue-pill")), JSON.stringify(qMsgs));

      // Stop keeps queued text
      await typeInto("argue queuetest: another slow one");
      await p.click("#send");
      await p.waitForFunction(() => window.LMWRoleplay.state.generating, { timeout: 8000 });
      await sleep(300);
      await typeInto("keep me queued");
      await p.evaluate(() => window.LMWRoleplay.queueMessage(document.getElementById("input").value));
      await p.evaluate(() => { document.getElementById("input").value = ""; });
      await p.click("#send");
      await p.waitForFunction(() => !window.LMWRoleplay.state.generating, { timeout: 20000 });
      await sleep(800);
      const kept = await p.evaluate(() => ({ q: window.LMWRoleplay.state.queue.map((x) => x.text), pill: document.getElementById("rp-queue-pill")?.innerText || "", posted: window.LMWRoleplay.state.messages.some((m) => m.role === "user" && window.LMWRoleplayCore.activeSwipeText(m).includes("keep me queued")) }));
      check("v2.8 Stop keeps the queued text", kept.q.includes("keep me queued") && /keep me queued/.test(kept.pill) && !kept.posted, JSON.stringify(kept));
      await p.click('#rp-queue-pill [data-q="cancel"]');
      await sleep(200);
    }

    // 14f. v2.8.0: serialized per-chat jobs — story updates run after the chain, never overlapping replies
    {
      const stats = async () => (await fetch(`http://127.0.0.1:${LM_PORT}/__lmstats`)).json();
      await sleep(4000);
      const st = await stats();
      check("v2.8 story update ran after the conversation settled", st.extractionCalls >= 1, JSON.stringify(st));
      check("v2.8 LM requests never overlap (max concurrency 1)", st.maxConcurrent === 1, JSON.stringify(st));
      {
        const ord = st.order || [];
        // Between two character replies of the argument chain there must be a story update when one is due.
        let between = 0, pairs = 0;
        for (let i = 0; i < ord.length; i++) {
          if (ord[i] !== "reply" && ord[i] !== "other") continue;
        }
        const idxExtract = ord.map((k, i) => (k === "extract" ? i : -1)).filter((i) => i >= 0);
        const idxFollow = ord.map((k, i) => (k === "followup" ? i : -1)).filter((i) => i >= 0);
        const extractBetweenFollowups = idxFollow.some((f, n) => n > 0 && idxExtract.some((e) => e > idxFollow[n - 1] && e < f));
        check("v2.8 due story update runs between chained replies", extractBetweenFollowups, JSON.stringify(ord));
      }
      // Next user message still gets a reply after story updates (stuck-chain regression)
      const before = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
      await p.evaluate(() => { const i = document.getElementById("input"); i.value = ""; i.focus(); });
      await p.type("#input", "Is everyone still with me?");
      await p.click("#send");
      await p.waitForFunction((n) => window.LMWRoleplay.state.messages.slice(n).some((m) => m.role === "assistant"), { timeout: 30000 }, before).catch(() => {});
      await p.waitForFunction(() => !window.LMWRoleplay.state.generating, { timeout: 30000 }).catch(() => {});
      const replied = await p.evaluate((n) => window.LMWRoleplay.state.messages.slice(n).some((m) => m.role === "assistant"), before);
      check("v2.8 regression: characters keep replying on later turns (no stuck chain)", replied && !(await p.evaluate(() => window.LMWRoleplay.state.generating)));
      const st2 = await stats();
      check("v2.8 LM requests still never overlap after later turns", st2.maxConcurrent === 1, JSON.stringify(st2));
    }

    // 14d. v2.7.2: switching away from Roleplay restores the other modes.
    {
      const errorStart = errs.length;
      const go = async (mode) => {
        await p.click("#mode-btn");
        await p.waitForSelector("#mode-opt-" + mode, { visible: true, timeout: 10000 });
        await p.click("#mode-opt-" + mode);
        await p.waitForFunction((mode) => document.body.classList.contains("mode-" + mode), { timeout: 10000 }, mode);
        await sleep(500);
      };
      const setInput = async (text) => {
        await p.click("#input");
        await p.$eval("#input", (el) => { el.value = ""; });
        await p.type("#input", text);
      };
      const waitText = async (text, timeout = 10000) => {
        await p.waitForFunction((text) => document.getElementById("messages").innerText.includes(text), { timeout }, text);
      };
      const cleanView = () => p.evaluate(() => ({
        empty: !!document.getElementById("empty"),
        pane: !!document.querySelector("#messages > .conv-pane"),
        leftovers: [...document.querySelectorAll("#messages .rp-msg, #messages #rp-typing, #rp-tools-sheet, #rp-modal-root .rp-modal")].length,
      }));
      const endRun = async () => {
        await p.waitForFunction(() => !document.body.classList.contains("run-active"), { timeout: 15000 }).catch(() => {});
      };

      await go("roleplay");
      await go("chat");
      let view = await cleanView();
      check("Switching Roleplay to Chat restores the chat view", view.empty && view.pane && view.leftovers === 0 &&
        await p.evaluate(() => !document.getElementById("empty").classList.contains("hidden")), JSON.stringify(view));

      await setInput("Hello from Chat after Roleplay");
      await p.click("#send");
      await waitText("Hello from Chat after Roleplay");
      await endRun();
      check("Chat can send after leaving Roleplay", await p.evaluate(() => document.getElementById("messages").innerText.includes("Hello from Chat after Roleplay")));

      await p.click("#model-btn");
      check("Model menu opens after leaving Roleplay", await p.$eval("#model-menu", (el) => !el.classList.contains("hidden")));
      await p.click("#model-btn");
      if (MOBILE) {
        await p.click("#open-sidebar");
        await sleep(300);
        check("Sidebar opens after leaving Roleplay", await p.$eval("#sidebar", (el) => el.classList.contains("open")));
      }
      await p.click("#new-chat");
      await sleep(300);
      check("New chat works after leaving Roleplay", await p.evaluate(() => {
        const empty = document.getElementById("empty");
        return !!empty && !empty.classList.contains("hidden") && !document.getElementById("messages").innerText.includes("Hello from Chat after Roleplay");
      }));
      if (MOBILE) await p.evaluate(() => { document.getElementById("sidebar").classList.remove("open"); document.getElementById("scrim")?.classList.remove("open"); });

      await go("roleplay");
      await go("comfy");
      view = await cleanView();
      await p.evaluate(() => {
        const notice = document.getElementById("storage-notice");
        if (notice && notice.getClientRects().length) notice.querySelector("button")?.click();
      });
      await p.click('#comfy-strip [data-a="panel"]');
      await p.waitForSelector(".cf-panel", { visible: true, timeout: 10000 });
      await p.click('.cf-panel [data-p="close"]');
      await setInput("Image after Roleplay");
      await p.click("#send");
      await waitText("Image after Roleplay");
      check("Image controls and generation work after leaving Roleplay", view.leftovers === 0, JSON.stringify(view));

      await go("video");
      check("Video controls work after leaving Roleplay", await p.evaluate(() => {
        document.querySelector('#comfy-strip [data-a="panel"]')?.click();
        const ok = !!document.querySelector(".cf-panel") && !document.querySelector("#messages .rp-msg");
        document.querySelector('.cf-panel [data-p="close"]')?.click();
        return ok;
      }));
      await go("roleplay");
      await go("music");
      check("Music controls work after leaving Roleplay", await p.evaluate(() => {
        document.querySelector('#comfy-strip [data-a="panel"]')?.click();
        const ok = !!document.querySelector(".cf-panel") && !document.querySelector("#messages .rp-msg");
        document.querySelector('.cf-panel [data-p="close"]')?.click();
        return ok;
      }));
      await go("roleplay");
      await go("st");
      view = await cleanView();
      check("SillyTavern view is restored after leaving Roleplay", view.leftovers === 0 && view.empty, JSON.stringify(view));

      await go("roleplay");
      await p.waitForSelector("#messages .rp-msg", { visible: true, timeout: 10000 });
      const rpCount = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
      await setInput("Back in the Roleplay story");
      await p.click("#send");
      await p.waitForFunction((n) => window.LMWRoleplay.state.messages.length > n && !window.LMWRoleplay.isGenerating(), { timeout: 15000 }, rpCount);
      await waitText("Back in the Roleplay story");
      check("Roleplay can send after switching back", await p.evaluate(() => document.getElementById("messages").innerText.includes("Back in the Roleplay story")));

      await p.evaluate(() => window.LMWRoleplay.openPersonaModal());
      await p.waitForSelector("#rp-modal-root .rp-modal", { visible: true });
      await p.evaluate(() => {
        document.getElementById("mode-btn").click();
        document.getElementById("mode-opt-agent").click();
      });
      await p.waitForFunction(() => document.body.classList.contains("mode-agent"), { timeout: 10000 });
      await sleep(500);
      view = await cleanView();
      check("Leaving Roleplay closes its open dialogs", view.leftovers === 0 && view.empty, JSON.stringify(view));
      await setInput("Hello from Agent after Roleplay");
      await p.click("#send");
      await waitText("Hello from Agent after Roleplay");
      await endRun();
      check("Agent can send after leaving Roleplay", true);
      await go("roleplay");
      check("Mode switching causes no page errors", errs.length === errorStart, errs.slice(errorStart).join("; "));
    }

    // 14g. v2.8.1: character identity — each reply's author matches the character the model was asked to be
    {
      await p.waitForFunction(() => !window.LMWRoleplay.state.generating && !window.LMWRoleplay.state.drainingQueue, { timeout: 60000 }).catch(() => {});
      await sleep(800);
      const beforeId = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
      const typeId = async (text) => {
        await p.evaluate(() => { const i = document.getElementById("input"); i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); i.focus(); });
        await p.type("#input", text);
        await sleep(120);
      };
      await typeId("identitytest argue: who speaks as themselves?");
      await p.click("#send");
      await p.waitForFunction(() => window.LMWRoleplay.state.generating, { timeout: 8000 }).catch(() => {});
      await sleep(250);
      await typeId("identitytest queued follow-up from me");
      if (MOBILE) await p.tap("#rp-queue-btn"); else await p.click("#send");
      await p.waitForFunction(() => {
        const msgs = window.LMWRoleplay.state.messages;
        const qi = msgs.map((m) => m.role === "user" && window.LMWRoleplayCore.activeSwipeText(m).includes("queued follow-up")).lastIndexOf(true);
        const replied = qi >= 0 && msgs.slice(qi + 1).some((m) => m.role === "assistant");
        return replied && !window.LMWRoleplay.state.generating && !window.LMWRoleplay.state.drainingQueue;
      }, { timeout: 90000 }).catch(() => {});
      await sleep(500);
      const idMsgs = await p.evaluate((n) => window.LMWRoleplay.state.messages.slice(n).map((m) => ({
        s: m.speaker_name, r: m.role, fu: !!m.extra?.follow_up,
        t: window.LMWRoleplayCore.activeSwipeText(m),
        shown: null,
      })), beforeId);
      const replies = idMsgs.filter((m) => m.r === "assistant");
      const mismatches = replies.filter((m) => {
        const said = (/I am (.+?)\./.exec(m.t) || [])[1] || "";
        return !said || said !== m.s;
      });
      const speakers = new Set(replies.map((m) => m.s));
      const queuedIdx = idMsgs.findIndex((m) => m.r === "user" && m.t.includes("queued follow-up"));
      const afterQueue = queuedIdx >= 0 ? idMsgs.slice(queuedIdx + 1).filter((m) => m.r === "assistant") : [];
      check("v2.8.1 each group reply is written as its displayed author", replies.length >= 2 && mismatches.length === 0, JSON.stringify(idMsgs));
      check("v2.8.1 identity holds across follow-up rounds", replies.some((m) => m.fu) && speakers.size >= 2 && mismatches.length === 0, JSON.stringify({ fu: replies.filter((m) => m.fu).length, speakers: [...speakers] }));
      check("v2.8.1 identity holds after a queued user message", queuedIdx >= 0 && afterQueue.length >= 1 && afterQueue.every((m) => {
        const said = (/I am (.+?)\./.exec(m.t) || [])[1] || "";
        return said === m.s;
      }), JSON.stringify({ queuedIdx, afterQueue }));
    }

    // 14h. v2.8.1 regression: empty reasoning-only reply + next character written as the previous one
    {
      await p.waitForFunction(() => !window.LMWRoleplay.state.generating && !window.LMWRoleplay.state.drainingQueue, { timeout: 60000 }).catch(() => {});
      await sleep(800);
      const beforeScene = await p.evaluate(() => window.LMWRoleplay.state.messages.length);
      await p.evaluate(() => { const i = document.getElementById("input"); i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); i.focus(); });
      await p.type("#input", "emptyjenny chaintest: I'm home. Can you come help?");
      await p.click("#send");
      await p.waitForFunction(() => window.LMWRoleplay.state.generating, { timeout: 8000 }).catch(() => {});
      await p.waitForFunction(() => !window.LMWRoleplay.state.generating, { timeout: 90000 });
      await sleep(600);
      const sceneMsgs = await p.evaluate((n) => window.LMWRoleplay.state.messages.slice(n).map((m) => ({ s: m.speaker_name, r: m.role, t: window.LMWRoleplayCore.activeSwipeText(m) })), beforeScene);
      const stats = await (await fetch(`http://127.0.0.1:${LM_PORT}/__lmstats`)).json();
      const replies = sceneMsgs.filter((m) => m.r === "assistant");
      const emptySaved = replies.filter((m) => !String(m.t || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim());
      const cora = replies.filter((m) => /Cora/.test(m.s));
      const coraAsBram = cora.filter((m) => /^Bram\b/.test(String(m.t || "").trim()));
      const coraCalls = (stats.scene?.calls || []).filter((c) => /Cora/.test(c.requested));
      check("v2.8.1 reasoning-only reply is retried and no empty turn is saved", replies.some((m) => /Bram/.test(m.s) && /sets his book down/.test(m.t)) && emptySaved.length === 0, JSON.stringify(sceneMsgs));
      check("v2.8.1 next character is not left speaking as the previous one", cora.length >= 1 && coraAsBram.length === 0 && cora.some((m) => /Cora walks over/.test(m.t)), JSON.stringify({ cora, coraCalls }));
      check("v2.8.1 Lucy/Cora prompt did not include an empty prior turn", coraCalls.length >= 1 && coraCalls.every((c) => !c.emptyJenny), JSON.stringify(coraCalls));
    }

    // 14c. Separate Character Chats (v2.9.0)
    {
      // Open Group Settings (via ⋯ sheet on mobile, direct button on desktop)
      if (MOBILE) {
        await p.click("#rp-btn-more");
        await p.waitForSelector("#rp-tools-sheet", { visible: true, timeout: 4000 });
        await p.click('#rp-tools-sheet [data-for="rp-btn-grp-edit"]');
      } else {
        await p.click("#rp-btn-grp-edit");
      }
      await p.waitForSelector("#rp-grp-sepchats", { visible: true, timeout: 5000 });
      const sepDefaultOff = await p.evaluate(() => !document.getElementById("rp-grp-sepchats").checked);
      const sepHintText = await p.evaluate(() => document.getElementById("rp-hint-grpSepChats")?.textContent || "");
      check("v2.9.0 Separate character chats defaults to OFF with speed-tradeoff help text", sepDefaultOff && /prompt caching|slower/i.test(sepHintText), sepHintText);
      await p.evaluate(() => document.getElementById("rp-grp-sepchats").scrollIntoView({ block: "center" }));
      await sleep(150);
      await p.screenshot({ path: path.join(SHOT_DIR, `priv-group-settings-${TAG}.png`) });
      await p.click("#rp-grp-sepchats");
      await p.click("#rp-grp-save");
      await p.waitForSelector("#rp-private-tabs", { visible: true, timeout: 6000 });
      const privTabsCount = await p.evaluate(() => document.querySelectorAll("#rp-private-tabs .rp-priv-tab").length);
      check("v2.9.0 Author-view private chat tabs render after enabling", privTabsCount >= 2, "tabs=" + privTabsCount);
      await p.screenshot({ path: path.join(SHOT_DIR, `priv-tabs-${TAG}.png`) });

      // Send a group message triggering both Bram and Cora in separate private chats
      const beforeMsgs = await p.evaluate(() => document.querySelectorAll(".rp-msg").length);
      await p.type("#input", "privchattest Hello everyone, who wants tea?");
      await p.click("#send");
      await p.waitForFunction((n) => document.querySelectorAll(".rp-msg").length >= n + 3 && !document.getElementById("rp-typing"), { timeout: 25000 }, beforeMsgs);
      await sleep(500);

      const pStats = await fetch(`http://127.0.0.1:${LM_PORT}/__lmstats`).then((r) => r.json());
      const pCalls = pStats.privateCalls || [];
      const bramCall = pCalls.find((c) => /Bram/.test(c.who));
      const coraCall = pCalls.find((c) => /Cora/.test(c.who));
      check("v2.9.0 mock LM captured isolated private-chat prompts for Bram & Cora with 0 non-initial system msgs",
        !!bramCall && !!coraCall && pCalls.every((c) => !c.nonInitialSys) && bramCall.hasBramCard && !bramCall.hasCoraCard && coraCall.hasCoraCard && !coraCall.hasBramCard,
        JSON.stringify(pCalls));
      check("v2.9.0 max LM concurrency remains 1 with separate character chats", pStats.maxConcurrent === 1, "max=" + pStats.maxConcurrent);

      const mainTextClean = await p.evaluate(() => {
        const bodies = [...document.querySelectorAll(".rp-msg-body")].slice(-2).map((el) => el.textContent || "");
        return bodies.length >= 2 && bodies.every((t) => !t.includes("PRIV_THOUGHT_") && !t.includes("<reply>")) && bodies.some((t) => /pours a cup of tea/i.test(t));
      });
      check("v2.9.0 main chat displays only clean outward replies (no inner thoughts or <reply> tags)", mainTextClean);

      // Open Bram's private chat tab in Author view
      await p.click('#rp-private-tabs .rp-priv-tab');
      await p.waitForSelector("#rp-priv-entries .rp-priv-entry", { visible: true, timeout: 6000 });
      const viewerOk = await p.evaluate(() => {
        const txt = document.getElementById("rp-priv-entries")?.textContent || "";
        return txt.includes("Witnessed") && txt.includes("PRIV_THOUGHT_") && txt.includes("Posted to main chat");
      });
      check("v2.9.0 Author-view private chat modal shows witnessed perceptions, private reasoning & posted reply", viewerOk);
      await p.screenshot({ path: path.join(SHOT_DIR, `priv-viewer-${TAG}.png`) });

      // Open Inspector from Private Chat viewer and verify private chat badge
      await p.click("#rp-priv-inspect");
      await p.waitForSelector("#rp-insp-priv-tag", { visible: true, timeout: 5000 });
      const inspPrivOk = await p.evaluate(() => /Private Chat:/i.test(document.getElementById("rp-insp-priv-tag")?.textContent || ""));
      check("v2.9.0 Inspector shows Private Chat isolation badge", inspPrivOk);
      await p.click("#rp-insp-ok");
      await sleep(200);

      // Whisper to Cora -> only Cora's private chat receives it
      const beforeW = await p.evaluate(() => document.querySelectorAll(".rp-msg").length);
      await p.type("#input", "/whisper Cora secret_whisper_42");
      await p.click("#send");
      await p.waitForFunction((n) => document.querySelectorAll(".rp-msg").length >= n + 1 && !document.getElementById("rp-typing"), { timeout: 20000 }, beforeW);
      await sleep(500);

      // Check Cora's private chat has secret_whisper_42 and Bram's does not
      const whisperIsolation = await p.evaluate(async () => {
        const tabs = [...document.querySelectorAll("#rp-private-tabs .rp-priv-tab")];
        const bramTab = tabs.find((t) => /Bram/i.test(t.textContent || ""));
        const coraTab = tabs.find((t) => /Cora/i.test(t.textContent || ""));
        if (!bramTab || !coraTab) return { ok: false, reason: "missing tabs" };
        bramTab.click();
        await new Promise((r) => setTimeout(r, 150));
        const bramTxt = document.getElementById("rp-priv-entries")?.textContent || "";
        document.getElementById("rp-priv-close")?.click();
        await new Promise((r) => setTimeout(r, 100));
        coraTab.click();
        await new Promise((r) => setTimeout(r, 150));
        const coraTxt = document.getElementById("rp-priv-entries")?.textContent || "";
        document.getElementById("rp-priv-close")?.click();
        return { ok: coraTxt.includes("secret_whisper_42") && !bramTxt.includes("secret_whisper_42"), coraHas: coraTxt.includes("secret_whisper_42"), bramHas: bramTxt.includes("secret_whisper_42") };
      });
      check("v2.9.0 /whisper reaches only target character's private chat", whisperIsolation.ok, JSON.stringify(whisperIsolation));

      // Switch to Character view -> private chat tabs hidden
      if (MOBILE) {
        const sc = await p.$("#rp-scene-header");
        if (sc) await p.click("#rp-scene-header");
        await sleep(150);
      }
      await p.click("#rp-btn-viewmode");
      await sleep(300);
      const hiddenInCharView = await p.evaluate(() => !document.getElementById("rp-private-tabs"));
      check("v2.9.0 Character view hides private character chat tabs", hiddenInCharView);
      // Switch back to Author view so Privacy Lock test verifies locking hides them too
      await p.click("#rp-btn-viewmode");
      await sleep(300);
    }

    // 15. Privacy Lock hides everything immediately
    await p.evaluate(() => {
      window.LMWComfy = Object.assign(window.LMWComfy || {}, { vaultLocked: () => true });
      window.LMWRoleplay.onVaultChange();
    });
    await p.waitForSelector(".rp-lock-banner", { visible: true, timeout: 5000 });
    check("Privacy Lock immediately hides Roleplay content & scene header", await p.evaluate(() => !document.querySelector(".rp-msg") && !document.querySelector(".rp-thought") && !document.getElementById("rp-typing") && !document.getElementById("rp-scene-header") && !document.getElementById("rp-private-tabs") && !!document.querySelector(".rp-lock-banner")));

    const templateStats = await (await fetch("http://127.0.0.1:" + LM_PORT + "/__lmstats")).json();
    check("v2.8.2 strict mock template accepted every roleplay request", templateStats.calls > 0 && templateStats.templateRejected === 0, JSON.stringify(templateStats.templateErrors));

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
