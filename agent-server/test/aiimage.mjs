// "Let AI make images" (helper 1.6.5): the generate_image tool end to end on the rig with no browser attached. A fake
// LM Studio that emits a tool call, the mock ComfyUI, and a fake Supabase.
//   chat run (native) → tool call → image on ComfyUI (user's checkpoint/settings, LoRA + trigger words, portrait size, count, seed)
//   → gallery row saved as the user → short text to the model → inline record in the saved message
//   agent run, text-tag chat mode, ComfyUI down (clear error to the model), vault on (vault ids), Stop cancels the job,
//   POST /api/images/generate (NDJSON), /health flags.
// node agent-server/test/aiimage.mjs
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as C from "../context-core.js";
import * as I from "../imagegen.js";
import { startMockComfy } from "./mock-comfy.mjs";
import { makeSafetensors } from "./mock-civitai.mjs";
import * as AL from "../ailora.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = "aiimage-token";
let fails = 0;
const ok = (c, m, extra) => { console.log((c ? "PASS " : "FAIL ") + m + (!c && extra !== undefined ? "  -> " + JSON.stringify(extra).slice(0, 700) : "")); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(60); } return false; };
const uuid = () => crypto.randomUUID();
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

// ---------- 1) pure pieces ----------
{
  const sd15 = { width: 512, height: 512 }, sdxl = { width: 1024, height: 1024 };
  ok(JSON.stringify(I.pickSize({ aspect: "portrait" }, sdxl)) === '{"width":832,"height":1216}' && JSON.stringify(I.pickSize({ aspect: "landscape" }, sdxl)) === '{"width":1216,"height":832}' && JSON.stringify(I.pickSize({}, sdxl)) === '{"width":1024,"height":1024}', "size: aspect presets follow SDXL-sized settings");
  ok(JSON.stringify(I.pickSize({ aspect: "portrait" }, sd15)) === '{"width":512,"height":768}' && JSON.stringify(I.pickSize({ aspect: "wide" }, sd15)) === '{"width":768,"height":512}', "size: SD1.5-sized settings keep ~512");
  const big = I.pickSize({ width: 5000, height: 5000 }, sdxl); ok(big.width <= 2048 && big.width * big.height <= 1536 * 1536 && big.width % 8 === 0, "size: explicit size is capped (≤ 2.4 MP) and a multiple of 8", big);
  ok(I.pickSize({ width: 640 }, sdxl).height === 640 && I.pickSize({ width: 7, height: 9 }, sdxl).width === 256, "size: one side given → square; tiny → 256");
  let n = I.normArgs({ prompt: "  a cat ", count: 9, seed: -5, loras: ["pixel_art", { name: "x", strength: "0.5" }, {}], negative_prompt: "blurry" }, sdxl);
  ok(n.prompt === "a cat" && n.count === 4 && n.seed === -1 && n.loras.length === 2 && n.negative === "blurry", "args: trimmed, count ≤ 4, bad seed → random, LoRA names or objects", n);
  ok(I.normArgs({ prompt: "x", count: 0 }, {}).count === 1 && I.normArgs({ prompt: "x", seed: 7.9 }, {}).seed === 7, "args: count ≥ 1, seed floored");
  let err = ""; try { I.normArgs({ prompt: "  " }, {}); } catch (e) { err = e.message; } ok(/prompt is required/.test(err), "args: empty prompt is an error the model can read");
  ok(I.normArgs({ prompt: "p".repeat(9000) }, {}).prompt.length === I.MAX_PROMPT, "args: prompt length is capped");
  const s = I.normSettings({ params: { ckpt: "m.safetensors", steps: 9999, cfg: "x", sampler: 5 }, useAdvanced: true, advanced: { workflow: { a: 1 } } });
  ok(s.params.steps === 150 && s.params.cfg === 7 && s.params.sampler === "euler" && s.advanced === null, "settings: sanitised; a non-API workflow is ignored", s);
  const tool = C.openAiDefs(["generate_image"])[0].function;
  ok(tool.parameters.required.join() === "prompt" && ["prompt", "negative_prompt", "aspect", "width", "height", "loras", "seed", "count"].every((k) => tool.parameters.properties[k]) && JSON.stringify(tool).length < 1400, `tool definition: OpenAI function format, all params, short (${JSON.stringify(tool).length} chars)`);
  ok(C.toolNames({ history: false, memory: false, image: true }).join() === "generate_image,list_loras" && !C.toolNames({}).includes("generate_image") && !C.toolNames({}).includes("list_loras") && C.chatToolNames({ hasCheckpoint: false, memoryOn: false, imageOn: true }).join() === "generate_image,list_loras", "tool names: only when image is on");
  ok(C.normSettings({}).imageTool === "auto" && C.normSettings({ imageTool: "off" }).imageTool === "off" && C.normSettings({ imageTool: "zzz" }).imageTool === "auto", "setting: Let AI make images defaults to auto");
  const r0 = await C.execTool("generate_image", { prompt: "x" }, {}); ok(!r0.ok && /turned off|isn't available/.test(r0.content), "execTool without an image backend → error text, no crash");
  const r1 = await C.execTool("generate_image", { prompt: "a fox in snow" }, { imageIO: async () => ({ ok: true, content: "Generated 1 image", image: { images: [{ vault: "v" }] } }) });
  ok(r1.ok && r1.image?.images?.length === 1 && /fox/.test(r1.label), "execTool passes the image record through with a label");
  const pk = I.packResult({ images: [{ filename: "a.png", subfolder: "", type: "output" }], seed: 5, promptId: "p1", params: { positive: "secret fox", negative: "n", width: 512, height: 768, ckpt: "m", loras: [{ name: "l.safetensors" }] } }, {});
  const pkh = I.packResult({ images: [{ vault: "v1" }], seed: 5, promptId: "p1", params: { positive: "secret fox", negative: "n", width: 512, height: 768, ckpt: "m", loras: [] } }, { hide: true, sealed: "SEALED" });
  ok(pk.meta.prompt === "secret fox" && pk.row.params.positive === "secret fox" && /^[0-9a-f-]{36}$/.test(pk.row.id), "packResult: row + record with the prompt");
  ok(!JSON.stringify(pkh).includes("secret fox") && pkh.row.params.sealed === "SEALED" && pkh.meta.priv === 1, "packResult with hidden prompts: nothing readable in the row or the record");
}


// ---------- 1b) LoRAs: one per character, one trigger word (1.6.6) ----------
{
  const lib = [
    { name: "asuka_xl", file: "asuka_xl.safetensors", hash: "h1", base: "SDXL", categories: ["Character"], triggers: [{ w: "asuka langley", on: true }, { w: "souryuu", on: true }, { w: "red plugsuit", on: false }] },
    { name: "asuka_pony_v2", file: "chars/asuka_pony_v2.safetensors", hash: "h2", base: "Pony", triggers: [{ w: "asuka langley", on: true }] },
    { name: "Asuka Illustrious", file: "Asuka Illustrious.safetensors", hash: "h3", base: "Illustrious", favorite: true, triggers: [{ w: "asuka soryu", on: true }] },
    { name: "rei_v1", file: "rei_v1.safetensors", hash: "h4", civitai: { modelId: 77 }, triggers: [{ w: "ayanami rei", on: true }] },
    { name: "rei_v3_alt", file: "rei_v3_alt.safetensors", hash: "h5", civitai: { modelId: 77 }, triggers: [{ w: "rei ayanami blue", on: true }] },
    { name: "anime_style_a", file: "anime_style_a.safetensors", hash: "h6", categories: ["Style"], triggers: [{ w: "anime", on: true }] },
    { name: "anime_style_b", file: "anime_style_b.safetensors", hash: "h7", categories: ["Style"], triggers: [{ w: "anime", on: true }] },
    { name: "dup_copy", file: "dup_copy.safetensors", hash: "h8", triggers: [] },
  ];
  const known = lib.map((l) => l.file);
  const names = (r) => r.list.map((l) => l.name);
  const gs = AL.groupCharacters(lib).map((g) => g.items.map((i) => i.name));
  ok(gs.some((g) => g.length === 3 && g.includes("asuka_xl") && g.includes("asuka_pony_v2") && g.includes("Asuka Illustrious")), "character grouping: shared distinctive trigger + cleaned-up name join 3 Asuka LoRAs", gs);
  ok(gs.some((g) => g.length === 2 && g.includes("rei_v1") && g.includes("rei_v3_alt")), "character grouping: same Civitai model id joins versions", gs);
  ok(gs.filter((g) => g.some((n) => /anime_style/.test(n))).length === 2, "character grouping: a generic trigger word (anime) doesn't merge style LoRAs", gs);

  let r = AL.resolveChoice({ wanted: [{ name: "asuka_xl", strength: 0.7 }, { name: "ASUKA_XL.safetensors", strength: 0.3 }, { name: "chars/asuka_pony_v2" }], lib, known });
  ok(r.list.length === 1 && r.list[0].strength === 0.7, "dedupe: same LoRA by name (any case) / file → once, first strength kept", r.list);

  r = AL.resolveChoice({ wanted: [{ name: "asuka_pony_v2", strength: 0.4 }, { name: "Asuka Illustrious" }, { name: "asuka_xl" }], lib, known, ckptBase: "SDXL" });
  ok(names(r).join() === "asuka_xl.safetensors" && r.list[0].strength === 0.4, "same character: one LoRA kept, the one that fits the checkpoint (SDXL), first chosen strength", { l: r.list, c: r.collapsed });
  ok(r.collapsed.length === 1 && r.collapsed[0].dropped.length === 2, "…and the collapse is recorded", r.collapsed);
  r = AL.resolveChoice({ wanted: [{ name: "asuka_pony_v2" }, { name: "asuka_xl" }, { name: "Asuka Illustrious" }], lib, known, ckptBase: "Flux" });
  ok(names(r).join() === "Asuka Illustrious.safetensors", "same character, none fits the checkpoint → the favorite", names(r));
  r = AL.resolveChoice({ wanted: [{ name: "asuka_pony_v2" }, { name: "asuka_xl" }], lib: lib.map((l) => ({ ...l, favorite: false })), known, ckptBase: "" });
  ok(names(r).join() === "chars/asuka_pony_v2.safetensors", "same character, no fit, no favorite → the first chosen", names(r));
  r = AL.resolveChoice({ wanted: [{ name: "asuka_pony_v2" }], lib, known, existing: ["asuka_xl.safetensors"] });
  ok(r.list.length === 0 && r.collapsed[0]?.workflow, "a LoRA of a character the workflow already loads isn't added again", r);
  r = AL.resolveChoice({ wanted: [{ name: "rei_v3_alt" }, { name: "rei_v1" }], lib, known });
  ok(r.list.length === 1, "same Civitai model, two versions chosen → one", names(r));

  // triggers
  const trig = (prompt, wanted, extra = {}) => { const rr = AL.resolveChoice({ wanted, lib, known, ...extra }); const t = AL.addOneTrigger(prompt, rr.used); return { ...t, note: AL.loraNote(t.used, rr.collapsed) }; };
  let t = trig("a girl in a city", [{ name: "asuka_xl" }]);
  ok(t.prompt === "asuka langley, a girl in a city", "one trigger word per LoRA: the main one, not all of them", t.prompt);
  t = trig("a girl", [{ name: "asuka_xl", trigger: "Souryuu" }]);
  ok(t.prompt === "Souryuu, a girl" || t.prompt === "souryuu, a girl", "the model's trigger choice is used when it is one of the LoRA's trigger words", t.prompt);
  t = trig("a girl", [{ name: "asuka_xl", trigger: "evangelion" }]);
  ok(t.prompt === "asuka langley, a girl" && t.used[0].choseInvalid, "an invalid trigger choice falls back to the main trigger word", t);
  t = trig("portrait of asuka langley smiling", [{ name: "asuka_xl" }]);
  ok(t.prompt === "portrait of asuka langley smiling", "a trigger word already in the prompt isn't added again", t.prompt);
  t = trig("portrait of (Asuka-Langley:1.2) smiling", [{ name: "asuka_xl" }]);
  ok(t.prompt === "portrait of (Asuka-Langley:1.2) smiling", "…also with weight syntax and punctuation: (Asuka-Langley:1.2)", t.prompt);
  t = trig("ASUKA  LANGLEY!", [{ name: "asuka_xl" }]);
  ok(t.prompt === "ASUKA  LANGLEY!", "…case-insensitive, extra spaces", t.prompt);
  ok(!AL.promptHasTrigger("pixel wizard", "pixelwiz") && AL.promptHasTrigger("a pixelwiz fox", "pixel wiz"), "trigger matching compares whole words, not substrings");
  t = trig("a girl", [{ name: "asuka_pony_v2" }, { name: "asuka_xl" }, { name: "rei_v1" }], { ckptBase: "SDXL" });
  ok(t.prompt === "asuka langley, ayanami rei, a girl", "two characters → one trigger each", t.prompt);
  ok(/LoRAs used: asuka_xl \(trigger "asuka langley" added\); rei_v1 \(trigger "ayanami rei" added\)/.test(t.note) && /Same character, only one LoRA kept: asuka_pony_v2 → asuka_xl/.test(t.note), "the text result lists LoRAs used, trigger words, and collapsed characters", t.note);

  const cat = AL.catalogText(lib, { ckptBase: "SDXL" });
  ok(/asuka_xl \[Character · SDXL\] triggers: asuka langley, souryuu, red plugsuit \(3 versions, use this one\)/.test(cat) && (cat.match(/asuka/gi) || []).length < 6, "the list the model sees groups the versions of a character into one entry", cat);
  ok(AL.catalogText(lib, { maxChars: 260 }).length <= 300 && /more/.test(AL.catalogText(lib, { maxChars: 260 })), "the list is capped in length", AL.catalogText(lib, { maxChars: 260 }));
  const d = C.openAiDefs(["generate_image"], cat)[0].function.description;
  ok(d.includes("LoRAs in the user's library") && C.textToolPrompt(["generate_image"], cat).includes("LoRAs in the user's library") && C.withImageCatalog(C.openAiDefs(["generate_image"]), cat)[0].function.description.includes(cat), "the LoRA list is added to the generate_image description (native, text-tag, site-built agent tools)");
  ok(JSON.stringify(C.withImageCatalog(C.withImageCatalog(C.openAiDefs(["generate_image"]), cat), cat)).split("LoRAs in the user's library").length === 2, "…only once");
}

// ---------- 2) fake Supabase ----------
const user = "33333333-3333-4333-8333-333333333333";
const access = `${b64({ alg: "HS256" })}.${b64({ sub: user, exp: Math.floor(Date.now() / 1000) + 3600, role: "authenticated" })}.sig`;
const db = { messages: [], context_summaries: [], memories: [], conversations: [], comfy_generations: [] };
const supa = http.createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    const u = new URL(req.url, "http://x"), t = u.pathname.replace("/rest/v1/", "");
    if ((req.headers.authorization || "").replace(/^Bearer\s+/i, "") !== access) { res.writeHead(401); return res.end("{}"); }
    if (!db[t]) { res.writeHead(404); return res.end("{}"); }
    if (req.method === "GET") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify(db[t])); }
    if (req.method === "POST") { for (const r of [].concat(JSON.parse(body || "[]"))) if (!db[t].some((x) => x.id === r.id)) db[t].push({ created_at: new Date().toISOString(), ...r, user_id: user }); res.writeHead(201); return res.end(); }
    res.writeHead(204); res.end();
  });
}).listen(0);
await new Promise((r) => supa.once("listening", r));
const session = { supabaseUrl: `http://127.0.0.1:${supa.address().port}`, anonKey: "anon-pub", accessToken: access, refreshToken: null };

// ---------- 3) fake LM Studio: emits generate_image once per user turn that says "draw" ----------
const lmLog = { chats: [], loads: [] };
const SCEN = { current: null };
const lms = http.createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    const json = (o, c = 200) => { res.writeHead(c, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.url.startsWith("/v1/models") || req.url === "/api/v0/models") return json({ data: [{ id: "qwen/qwen3-8b", object: "model" }] });
    if (req.url === "/api/v1/models/load") { lmLog.loads.push(JSON.parse(body || "{}")); return json({ ok: true }); }
    if (req.url.startsWith("/api/v1/models")) return json({ models: [] });
    if (req.url === "/v1/chat/completions") {
      const j = JSON.parse(body); lmLog.chats.push(j);
      const msgs = j.messages, lastUser = [...msgs].reverse().find((m) => m.role === "user" && !/^<tool_result/.test(String(m.content)));
      const toolRes = msgs.slice(msgs.lastIndexOf(lastUser)).filter((m) => m.role === "tool" || /^<tool_result/.test(String(m.content)));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (d) => res.write(`data: ${JSON.stringify({ choices: [{ delta: d }] })}\n\n`);
      const done = () => { res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } })}\n\ndata: [DONE]\n\n`); res.end(); };
      if (/^draw/i.test(String(lastUser?.content)) && !toolRes.length) {
        const args = SCEN.current || { prompt: "a red fox in snow" };
        if (j.tools?.some((t) => t.function?.name === "generate_image")) send({ tool_calls: [{ index: 0, id: "call_img1", type: "function", function: { name: "generate_image", arguments: JSON.stringify(args) } }] });
        else send({ content: `<tool_call>\n${JSON.stringify({ name: "generate_image", arguments: args })}\n</tool_call>` });
        return done();
      }
      if (toolRes.length) { const t = String(toolRes[0].content); send({ content: /Error/.test(t) ? "Sorry, I couldn't make the image: " + t.replace(/^[\s\S]*?Error:\s*/, "").slice(0, 80) : "Here is your image. " + t.slice(0, 60) }); return done(); }
      send({ content: "No image needed." }); return done();
    }
    json({ error: "not found" }, 404);
  });
}).listen(0);
await new Promise((r) => lms.once("listening", r));
const lmsUrl = `http://127.0.0.1:${lms.address().port}`;

// ---------- 4) mock ComfyUI + helper (with a LoRA in the library) ----------
const cdir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-aiimg-comfy-"));
const mock = await startMockComfy(0, { dir: cdir, loras: ["asuka_xl.safetensors", "asuka_pony_v2.safetensors", "asuka_illustrious.safetensors"] });
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-aiimg-"));
const ldir = path.join(home, "loras"); fs.mkdirSync(ldir); fs.mkdirSync(path.join(home, "ws"));
fs.writeFileSync(path.join(ldir, "pixel_art.safetensors"), makeSafetensors({ "modelspec.trigger_phrase": "pixelwiz" }));
for (const [f, trig] of [["asuka_xl", "asuka langley, souryuu"], ["asuka_pony_v2", "asuka langley"], ["asuka_illustrious", "asuka soryu"]]) fs.writeFileSync(path.join(ldir, f + ".safetensors"), makeSafetensors({ "modelspec.trigger_phrase": trig }, undefined, 4096 + f.length));
const port = await freePort();
const mk = (extra = {}) => ({ port, host: "127.0.0.1", token: TOKEN, workspaceRoots: [path.join(home, "ws")], allowedOrigins: ["http://localhost:8080"], proxyLmStudio: true, lmstudioUrl: lmsUrl, lmstudioToken: "", browser: { enabled: false }, loras: { dir: ldir }, ...extra });
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(mk()));
const helper = spawn(process.execPath, [path.join(here, "..", "server.js"), "--config", path.join(home, "config.json"), "--comfyui-url", `http://127.0.0.1:${mock.port}`, "--no-sillytavern"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LMW_TEST_SUPABASE: "1", HOME: home, USERPROFILE: home } });
let out = ""; helper.stdout.on("data", (d) => (out += d)); helper.stderr.on("data", (d) => (out += d));
const H = `http://127.0.0.1:${port}`;
const api = async (p, body, method) => { const r = await fetch(H + p, { method: method || (body ? "POST" : "GET"), headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json().catch(() => ({})) }; };
async function waitRun(id, ms = 60000) { const t = Date.now(); while (Date.now() - t < ms) { const { json } = await api(`/api/runs/${id}`); if (json.run && !["running", "waiting"].includes(json.run.status)) return json.run; await sleep(200); } return null; }
async function events(id) {
  const ctrl = new AbortController(); setTimeout(() => ctrl.abort(), 2500); const evs = [];
  try { const r = await fetch(`${H}/api/runs/${id}/events?after=0`, { headers: { Authorization: "Bearer " + TOKEN }, signal: ctrl.signal }); const reader = r.body.getReader(), dec = new TextDecoder(); let buf = "";
    for (;;) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const d = buf.slice(0, i).split("\n").find((l) => l.startsWith("data:")); buf = buf.slice(i + 2); if (d) try { evs.push(JSON.parse(d.slice(5))); } catch {} } } } catch {}
  return evs;
}
const SETTINGS = { params: { ckpt: "dreamshaper_8.safetensors", sampler: "dpmpp_2m", scheduler: "karras", steps: 12, cfg: 5.5, negative: "ugly, blurry", width: 512, height: 512 }, useAdvanced: false };
const startChat = (text, extra = {}) => { const conv = uuid(), u = { id: uuid(), role: "user", content: text, created_at: new Date().toISOString() }; db.conversations.push({ id: conv }); db.messages.push({ ...u, conversation_id: conv });
  return api("/api/runs", { kind: "chat", convId: conv, model: "qwen/qwen3-8b", session, system: "", thread: [u], display: [], afterTs: u.created_at, ctx: { len: 8192, settings: {}, checkpoints: [], memories: [], memoryOn: false, chatMode: "native", imageOn: true, image: SETTINGS, ...extra } }).then((r) => ({ ...r, conv })); };
const lastPrompts = () => Object.values(mock.state().history).map((h) => h.prompt[2]);

try {
  await until(() => /rig helper v1\.6\.6/.test(out), 10000);
  const health = (await fetch(H + "/health").then((r) => r.json()));
  ok(String(health.version).split(".").map(Number).reduce((a, n) => a * 1000 + n, 0) >= 1006006 && health.aiImage === true, "helper 1.6.6+ advertises aiImage in /health");
  await sleep(300);
  ok((await fetch(H + "/health").then((r) => r.json())).aiImageReady === true, "…and aiImageReady once ComfyUI answers");
  ok((await api("/api/info")).json.features.includes("ai-image"), "/api/info lists the ai-image feature");
  ok((await fetch(H + "/api/images/generate", { method: "POST", body: "{}" })).status === 401, "image route needs the helper token");
  // 1.6.7: a stale tab hammering with a wrong token (through Funnel everything is 127.0.0.1) can't lock the right token out
  for (let i = 0; i < 24; i++) await fetch(H + "/api/info", { headers: { Authorization: "Bearer wrong-token" } }).catch(() => {});
  ok((await fetch(H + "/api/info", { headers: { Authorization: "Bearer wrong-token" } })).status === 429, "wrong tokens get rate limited after 20 tries");
  ok((await fetch(H + "/api/info", { headers: { Authorization: "Bearer " + TOKEN } })).status === 200, "the right token still gets in while wrong ones are rate limited");
  // Wait for the library to hash the LoRA (trigger words come from the safetensors header)
  await until(async () => (await api("/api/loras")).json.items?.some((i) => i.hash && i.triggers?.length), 10000);

  // ---- A) chat run, native tool calls, nobody watching ----
  SCEN.current = { prompt: "a red fox in snow", negative_prompt: "text", aspect: "portrait", count: 2, seed: 1234, loras: [{ name: "pixel_art", strength: 0.6 }] };
  lmLog.chats.length = 0;
  const a = await startChat("draw me a fox");
  ok(a.status === 200 && a.json.run?.id, "chat run started with the image tool on", a.json);
  if (process.env.DBG) { await sleep(1500); console.log(JSON.stringify(lmLog.chats.map(c=>({tools:!!c.tools, n:c.messages.length, last:c.messages.at(-1)})))); console.log(out.slice(-1500)); }
  const ra = await waitRun(a.json.run.id);
  ok(ra?.status === "done", "run finished on its own (no browser attached)", ra);
  const firstReq = lmLog.chats[0];
  ok(firstReq.tools?.some((t) => t.function.name === "generate_image") && JSON.stringify(firstReq.tools).length < 2500, "LM Studio got the generate_image tool (short)");
  const wf = Object.values(mock.state().history).map((h) => h.prompt[2]).find((p) => Object.values(p).some((n) => n.class_type === "LoraLoader"));
  ok(!!wf, "ComfyUI received a workflow with the LoRA chained in");
  if (wf) {
    const get = (ct) => Object.values(wf).filter((n) => n.class_type === ct);
    ok(get("CheckpointLoaderSimple")[0].inputs.ckpt_name === "dreamshaper_8.safetensors", "uses the checkpoint from the user's ComfyUI settings");
    const ks = get("KSampler")[0].inputs; ok(ks.sampler_name === "dpmpp_2m" && ks.scheduler === "karras" && ks.steps === 12 && ks.cfg === 5.5 && ks.seed === 1234, "uses the user's sampler / scheduler / steps / CFG and the model's seed", ks);
    const el = get("EmptyLatentImage")[0].inputs; ok(el.width === 512 && el.height === 768 && el.batch_size === 2, "portrait → 512×768 for a 512-sized setup, count 2 → batch", el);
    const lo = get("LoraLoader")[0].inputs; ok(lo.lora_name === "pixel_art.safetensors" && lo.strength_model === 0.6, "LoRA matched by name with the strength asked for", lo);
    const texts = get("CLIPTextEncode").map((n) => n.inputs.text); ok(texts.some((t) => t.startsWith("pixelwiz, a red fox in snow")) && texts.includes("text"), "trigger word added to the prompt; the model's negative prompt used", texts);
  }
  const row = db.comfy_generations.find((g) => g.conversation_id === a.conv);
  ok(row && row.user_id === user && row.status === "done" && row.images.length === 2 && row.params.source === "ai" && /fox/.test(row.params.positive) && row.params.seed === 1234 && row.prompt_id, "gallery row saved as the user under the chat's conversation", row);
  const toolMsg = lmLog.chats[1]?.messages.find((m) => m.role === "tool");
  ok(toolMsg && /^Generated 2 images \(seed 1234, 512×768, dreamshaper_8\)/.test(toolMsg.content) && toolMsg.content.length < 260 && !/base64|data:image/.test(toolMsg.content), "the model gets a short text result, not image bytes", toolMsg?.content);
  const reply = db.messages.find((m) => m.conversation_id === a.conv && m.role === "assistant");
  ok(reply && /Here is your image/.test(reply.content), "the reply after the tool is saved");
  const rec = reply?.meta?.tools?.[0];
  ok(rec?.name === "generate_image" && rec.ok && rec.image?.gen === row?.id && rec.image.images.length === 2 && /fox/.test(rec.image.prompt) && rec.image.seed === 1234 && rec.image.w === 512 && rec.image.h === 768, "the saved message keeps a light inline record (ids, prompt, seed, size)", rec);
  ok(JSON.stringify(rec).length < 900, `…small (${JSON.stringify(rec).length} bytes)`);
  const eva = await events(a.json.run.id);
  const tool = eva.find((e) => e.type === "ctool"); ok(tool?.data.name === "generate_image" && tool.data.image?.images?.length === 2, "a ctool event carries the image for a reconnecting tab");
  const ph = eva.filter((e) => e.type === "phase").map((e) => e.data);
  ok(ph.some((x) => /Making an image/.test(x.label)) || ph.some((x) => /ComfyUI|image/i.test(x.label)), "phase events show the image step in the progress bar", ph.map((x) => x.label));

  // ---- B) text-tag chat mode (no native tool calling) ----
  SCEN.current = { prompt: "a lighthouse at dusk" };
  const b = await startChat("draw a lighthouse", { chatMode: "text" });
  const rb = await waitRun(b.json.run.id);
  ok(rb?.status === "done" && db.comfy_generations.some((g) => g.conversation_id === b.conv && /lighthouse/.test(g.params.positive)), "text-tag tool mode also makes the image");
  ok(/generate_image/.test(lmLog.chats.at(-2).messages[0].content) && !lmLog.chats.at(-2).tools, "…with the tool described in the system prompt, no native tools field");

  // ---- C) image tool off: not offered ----
  lmLog.chats.length = 0;
  const off = await startChat("draw nothing", { imageOn: false });
  await waitRun(off.json.run.id);
  ok(!lmLog.chats.some((c) => c.tools?.some((t) => t.function.name === "generate_image")), "imageOn:false → the tool isn't sent to the model");

  // ---- D) unknown LoRA → a useful error for the model ----
  SCEN.current = { prompt: "x", loras: [{ name: "nope_lora" }] };
  const d = await startChat("draw with lora"); const rd = await waitRun(d.json.run.id);
  const dm = lmLog.chats.at(-1).messages.find((m) => m.role === "tool");
  ok(rd?.status === "done" && /Unknown LoRA "nope_lora"\. Available: .*pixel_art/.test(dm?.content || ""), "unknown LoRA → error naming the available ones", dm?.content);

  // ---- E) ComfyUI down ----
  await api("/api/comfyui/config", { url: "http://127.0.0.1:9" });
  SCEN.current = { prompt: "a cat" };
  const e = await startChat("draw a cat"); const re = await waitRun(e.json.run.id);
  const em = lmLog.chats.at(-1).messages.find((m) => m.role === "tool");
  ok(re?.status === "done" && /^Error: ComfyUI isn't running/.test(em?.content || ""), "ComfyUI down → clear error to the model, the run still finishes", em?.content);
  const eMsg = db.messages.find((m) => m.conversation_id === e.conv && m.role === "assistant");
  ok(/couldn't make the image/.test(eMsg?.content || "") && eMsg.meta.tools[0].ok === false && /ComfyUI isn't running/.test(eMsg.meta.tools[0].label), "…and the chat says so (message + failed chip label)", eMsg?.meta);
  ok(!db.comfy_generations.some((g) => g.conversation_id === e.conv), "no gallery row for a failed image");
  await api("/api/comfyui/config", { url: `http://127.0.0.1:${mock.port}` });

  // ---- F) agent run: tool card gets the image as its display ----
  SCEN.current = { prompt: "an agent made owl", aspect: "square" };
  const conv = uuid(), u = { id: uuid(), role: "user", content: "draw an owl", created_at: new Date().toISOString() }; db.conversations.push({ id: conv }); db.messages.push({ ...u, conversation_id: conv });
  const ag = await api("/api/runs", { kind: "agent", convId: conv, model: "qwen/qwen3-8b", session, history: [u], system: "You are an expert autonomous software engineer and computer agent.", protocol: "native",
    tools: C.openAiDefs(["generate_image"]), allowed: ["generate_image"], maxSteps: 5, toolOutputLimit: 12000, autoApprove: {}, planAct: "act", afterTs: u.created_at,
    ctx: { len: 8192, settings: {}, checkpoints: [], memories: [], memoryOn: false, chatMode: "off", imageOn: true, image: SETTINGS } });
  const rag = await waitRun(ag.json.run.id);
  ok(rag?.status === "done", "agent run with the image tool finished (auto-approved, no prompt to the user)", rag);
  const tmsg = db.messages.find((m) => m.conversation_id === conv && m.role === "tool" && m.name === "generate_image");
  ok(tmsg && /^Generated 1 image/.test(tmsg.content) && tmsg.meta.display?.aiimage?.images?.length === 1 && tmsg.meta.display.aiimage.gen && tmsg.meta.status === "done", "agent tool message carries the inline image record in its display", tmsg?.meta);
  ok(db.comfy_generations.some((g) => g.conversation_id === conv), "agent image saved to the gallery too");

  // ---- G) browser-tab path: POST /api/images/generate (NDJSON) ----
  const r = await fetch(H + "/api/images/generate", { method: "POST", headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ args: { prompt: "tab made frog", count: 1 }, settings: SETTINGS }) });
  const lines = (await r.text()).trim().split("\n").map((l) => JSON.parse(l));
  const res = lines.at(-1);
  ok(r.status === 200 && res.type === "result" && res.ok && res.image.images.length === 1 && res.row?.id && res.row.params.source === "ai" && res.row.images.length === 1, "POST /api/images/generate streams phases and ends with the result + gallery row (the tab saves it)", res);
  ok(lines.some((x) => x.type === "phase"), "…with progress phases", lines.map((x) => x.type));
  ok(!out.includes("tab made frog"), "the helper's console never shows an AI image prompt (people at the PC must not see it)");
  const bad = await (await fetch(H + "/api/images/generate", { method: "POST", headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ args: {}, settings: SETTINGS }) })).text();
  ok(/"ok":false/.test(bad) && /prompt is required/.test(bad), "…and a missing prompt is a clean error");

  // ---- H) Stop cancels the job in ComfyUI ----
  SCEN.current = { prompt: "a very slow dragon", count: 1 };
  const before = mock.state().interrupts;
  const h = await startChat("draw slow");
  await until(() => mock.state().running || mock.state().queue.length, 8000);
  await api(`/api/runs/${h.json.run.id}/stop`, {});
  const rh = await waitRun(h.json.run.id, 20000);
  ok(["stopped", "done", "error"].includes(rh?.status) && mock.state().interrupts > before, "Stop interrupts the job in ComfyUI", { status: rh?.status, interrupts: mock.state().interrupts - before });


  // ---- J) 1.6.6: LoRA list for the model, one LoRA per character, one trigger word ----
  await until(async () => ((await api("/api/loras")).json.items || []).filter((i) => /^asuka/i.test(i.name) && i.hash).length === 3, 15000);
  const cat = (await api("/api/images/loras?ckpt=sd_xl_base_1.0.safetensors")).json;
  ok(/LoRAs in the user's library/.test(cat.text) && /\(3 versions, use this one\)/.test(cat.text) && /pixelwiz/.test(cat.text), "GET /api/images/loras: compact list, the 3 Asuka versions as one entry", cat.text);
  lmLog.chats.length = 0;
  SCEN.current = { prompt: "a girl in a city", loras: [{ name: "asuka_pony_v2", strength: 0.5 }, { name: "asuka_illustrious" }, { name: "ASUKA_XL" }] };
  const j = await startChat("draw asuka"); await waitRun(j.json.run.id);
  const jreq = lmLog.chats[0];
  ok(/LoRAs in the user's library/.test(JSON.stringify(jreq.tools || []) ), "rig chat: LM Studio sees the LoRA list in the generate_image description");
  const jwf = Object.values(mock.state().history).map((h) => h.prompt[2]).filter((p) => Object.values(p).some((n) => n.class_type === "LoraLoader" && /asuka/i.test(n.inputs.lora_name)));
  const jloads = jwf.length ? Object.values(jwf.at(-1)).filter((n) => n.class_type === "LoraLoader").map((n) => n.inputs.lora_name) : [];
  ok(jloads.length === 1, "three Asuka LoRAs chosen → only one loaded in ComfyUI", jloads);
  const jtext = jwf.length ? Object.values(jwf.at(-1)).filter((n) => n.class_type === "CLIPTextEncode").map((n) => n.inputs.text).find((t) => /city/.test(t)) : "";
  ok((jtext.match(/asuka/gi) || []).length === 1 && /^asuka \w+, a girl in a city$/.test(jtext), "exactly one trigger word in the prompt", jtext);
  const jtool = lmLog.chats.slice(1).flatMap((c) => c.messages).find((m) => m.role === "tool" && /LoRAs used/.test(m.content));
  ok(jtool && /LoRAs used: \S+ \(trigger "asuka \w+" added\)/.test(jtool.content) && /Same character, only one LoRA kept:/.test(jtool.content), "the tool result tells the model the LoRA used, its trigger word, and the collapsed character", jtool?.content);

  // ---- I) vault on: results are vault ids, never plain files ----
  const det = (await api("/api/comfyui/vault/detect", {})).json;
  await api("/api/comfyui/vault/config", { mode: "encrypted", outputDir: det.outputDir || path.join(cdir, "output"), tempDir: det.tempDir, inputDir: det.inputDir });
  const vs = (await api("/api/comfyui/vault")).json;
  if (vs.active) {
    SCEN.current = { prompt: "a vaulted heron", count: 2 };
    const v = await startChat("draw vaulted"); const rv = await waitRun(v.json.run.id, 40000);
    const vr = db.comfy_generations.find((g) => g.conversation_id === v.conv);
    ok(rv?.status === "done" && vr?.images.length >= 1 && vr.images.every((i) => i.vault && !i.filename), "vault on → the gallery row holds vault ids, no ComfyUI file names", vr?.images);
    const vm = db.messages.find((m) => m.conversation_id === v.conv && m.role === "assistant");
    ok(vm?.meta?.tools?.[0]?.image?.images?.every((i) => i.vault), "…and so does the chat message");
    await api("/api/comfyui/vault/config", { allPrompts: true });
    SCEN.current = { prompt: "a secret heron", count: 1 };
    const p = await startChat("draw private"); await waitRun(p.json.run.id, 40000);
    const pr = db.comfy_generations.find((g) => g.conversation_id === p.conv), pm = db.messages.find((m) => m.conversation_id === p.conv && m.role === "assistant");
    ok(pr?.params.sealed && !JSON.stringify(pr).includes("secret heron") && pm?.meta?.tools?.[0]?.image?.priv === 1 && !JSON.stringify(pm.meta).includes("secret heron"), "'hide all prompts' on → the row's prompt is sealed and the chat record has no prompt", { sealed: !!pr?.params.sealed });
  } else ok(false, "vault could not be turned on for the test", vs);

} finally {
  helper.kill(); mock.server.close(); lms.close(); supa.close();
}
console.log(fails ? `\n${fails} FAILED` : "\nAll tests passed");
process.exit(fails ? 1 : 0);
