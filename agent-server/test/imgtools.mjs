// 1.7.35: list_loras and generate_image smoothed out. Pure checks (LoRA lookup, list_loras filters, argument shapes,
// tool definitions), then the real helper with a fake LM Studio that calls list_loras / generate_image, and mock ComfyUI.
// node agent-server/test/imgtools.mjs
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
import * as AL from "../ailora.js";
import { startMockComfy } from "./mock-comfy.mjs";
import { makeSafetensors } from "./mock-civitai.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = "imgtools-token";
let fails = 0;
const ok = (c, m, extra) => { console.log((c ? "PASS " : "FAIL ") + m + (!c && extra !== undefined ? "  -> " + JSON.stringify(extra).slice(0, 900) : "")); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(60); } return false; };
const uuid = () => crypto.randomUUID();
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

// ---------- 1) LoRA lookup ----------
const lib = [
  { name: "asuka_xl", file: "asuka_xl.safetensors", hash: "h1", base: "SDXL", categories: ["Character"], triggers: [{ w: "asuka langley", on: true }, { w: "souryuu", on: true }] },
  { name: "asuka_pony_v2", file: "chars/asuka_pony_v2.safetensors", hash: "h2", base: "Pony", triggers: [{ w: "asuka langley", on: true }] },
  { name: "Asuka Illustrious", file: "Asuka Illustrious.safetensors", hash: "h3", base: "Illustrious", triggers: [{ w: "asuka soryu", on: true }] },
  { name: "rei_v1", file: "rei_v1.safetensors", hash: "h4", base: "SDXL", civitai: { modelId: 77, name: "Ayanami Rei - Evangelion" }, triggers: [{ w: "ayanami rei", on: true }] },
  { name: "pixel_art_sd15", file: "pixel_art_sd15.safetensors", hash: "h8", base: "SD 1.5", categories: ["Style"], strength: 0.8, triggers: [{ w: "pixelwiz", on: true }] },
  { name: "anime_style_a", file: "anime_style_a.safetensors", hash: "h6", categories: ["Style"], triggers: [{ w: "anime", on: true }] },
  { name: "anime_style_b", file: "anime_style_b.safetensors", hash: "h7", categories: ["Style"], triggers: [{ w: "anime", on: true }] },
];
const known = lib.map((l) => l.file);
const one = (name, o = {}) => AL.resolveChoice({ wanted: [{ name }], lib, known, ckptBase: "SDXL", ...o });
{
  let r = one("asuka");
  ok(r.list[0]?.name === "asuka_xl.safetensors" && r.matched[0]?.want === "asuka", "lookup: a character name (\"asuka\") finds the version that fits the checkpoint", r);
  r = one("asuka", { ckptBase: "Pony" });
  ok(r.list[0]?.name === "chars/asuka_pony_v2.safetensors", "lookup: …the Pony version on a Pony checkpoint", r.list);
  ok(one("Asuka Langley").list[0]?.name === "asuka_xl.safetensors", "lookup: by trigger word / character name with spaces");
  ok(one("asuka-xl").list[0]?.name === "asuka_xl.safetensors" && one("ASUKA XL.safetensors").list[0]?.name === "asuka_xl.safetensors", "lookup: hyphens, spaces, case and extension don't matter");
  ok(one("asukaa_xl").list[0]?.name === "asuka_xl.safetensors" && one("asukaa_xl").matched.length === 1, "lookup: a small typo is matched and reported");
  ok(one("Ayanami Rei - Evangelion").list[0]?.name === "rei_v1.safetensors", "lookup: by the Civitai model name");
  ok(one("<lora:pixel_art_sd15:0.8>").list[0]?.name === "pixel_art_sd15.safetensors", "lookup: <lora:…> syntax");
  r = one("anime");
  ok(!r.list.length && r.missing[0] === "anime" && r.ambiguous[0]?.options.length === 2, "lookup: a generic word shared by two different LoRAs is ambiguous, not guessed", r);
  r = one("nope_lora");
  ok(!r.list.length && r.missing[0] === "nope_lora" && !r.ambiguous.length, "lookup: an unknown name is still missing", r);
  r = AL.resolveChoice({ wanted: [{ name: "asuka_xl" }, { name: "asuka" }], lib, known, ckptBase: "SDXL" });
  ok(r.list.length === 1, "lookup: exact + loose names of the same character → one LoRA", r.list);
  r = AL.resolveChoice({ wanted: [{ name: "pixel_art_sd15" }], lib, known, ckptBase: "SDXL" });
  ok(/pixel_art_sd15 \(made for SD 1\.5, checkpoint is SDXL\)/.test(AL.loraNote(r.used, r.collapsed, r.matched)), "note: a LoRA for a different base model is pointed out", AL.loraNote(r.used, r.collapsed, r.matched));
  r = one("asuka");
  ok(/Matched: "asuka" → asuka_xl/.test(AL.loraNote(r.used, r.collapsed, r.matched)), "note: the loose match is reported to the model", AL.loraNote(r.used, r.collapsed, r.matched));
  r = AL.resolveChoice({ wanted: [{ name: "detail tweaker" }], lib: [], known: ["detail_tweaker_xl.safetensors"] });
  ok(r.list[0]?.name === "detail_tweaker_xl.safetensors", "lookup: a ComfyUI LoRA file not in the library still matches loosely", r);
  ok(AL.suggestLoras(lib, "pixel art", 3)[0]?.it.name === "pixel_art_sd15", "suggestions: close names for an unknown LoRA");
}

// ---------- 2) list_loras ----------
{
  const t = AL.listLorasText(lib, {}, { ckptBase: "SDXL" });
  ok(/^7 LoRAs \(of 7 in the library\); checkpoint base: SDXL/.test(t) && /^- asuka_xl \[Character · SDXL · fits\] · triggers: asuka langley, souryuu$/m.test(t) && (t.match(/asuka/gi) || []).length >= 3, "list_loras: one line per installed file (every version), name first, category, base, fit, triggers", t);
  ok(/^- rei_v1 "Ayanami Rei - Evangelion"/m.test(t) && /pixel_art_sd15 \[Style · SD 1.5 · other base\] · strength 0.8/.test(t), "list_loras: Civitai name, base mismatch and saved strength are shown", t);
  const q = AL.listLorasText(lib, { query: "rei" }, { ckptBase: "SDXL" });
  ok(/matching "rei"/.test(q) && /rei_v1/.test(q) && !/asuka/.test(q), "list_loras: query filters", q);
  ok(/pixel_art_sd15/.test(AL.listLorasText(lib, { query: "pixelwiz" })) && /asuka_xl/.test(AL.listLorasText(lib, { q: "Asuka-Langley" })), "list_loras: search by trigger word, aliases (q), punctuation");
  const c = AL.listLorasText(lib, { category: "style" });
  ok(/in category "style"/.test(c) && !/rei_v1/.test(c) && /anime_style_a/.test(c), "list_loras: category filter", c);
  const b = AL.listLorasText(lib, { base: "pony" }, { ckptBase: "SDXL" });
  ok(/asuka_pony_v2 \[Pony/.test(b), "list_loras: base filter shows the version for that base", b);
  const none = AL.listLorasText(lib, { query: "zzzz" });
  ok(/^No LoRA matching "zzzz" was found/.test(none) && /list_loras with no query/.test(none), "list_loras: no match → says so and how to see the list", none);
  ok(AL.listLorasText([], {}) === "The user's LoRA library is empty. Call generate_image without loras." && /couldn't be read/.test(AL.listLorasText([], {}, { libKnown: false })), "list_loras: empty library / unreadable library");
  const big = Array.from({ length: 120 }, (_, i) => ({ name: "style_" + i, file: "style_" + i + ".safetensors", categories: ["Style"], triggers: [] }));
  const p1 = AL.listLorasText(big, {}), p2 = AL.listLorasText(big, { offset: "40" });
  ok(/^120 LoRAs/.test(p1) && (p1.match(/^- style_/gm) || []).length === 120, "list_loras: a 120-LoRA library is listed in full by default (no 40-line cap)", p1.slice(0, 300));
  const p3 = AL.listLorasText(big, { limit: 40 }), p4 = AL.listLorasText(big, { offset: "40", limit: 40 });
  ok(/Showing 1-40 of 120\./.test(p3) && /next_offset 40/.test(p3), "list_loras: an explicit limit pages, with the next offset", p3.slice(0, 300));
  ok(/Showing 41-80 of 120\./.test(p4) && /style_/.test(p4) && /style_/.test(p2), "list_loras: offset (as text) shows the next page", p4.slice(0, 200));
  ok(/past the end/.test(AL.listLorasText(big, { offset: 500 })), "list_loras: offset past the end");
  ok(/style_0/.test(AL.listLorasText(big, "style 0")), "list_loras: a plain string argument is taken as the query");
}

// ---------- 3) generate_image arguments ----------
{
  const sdxl = { width: 1024, height: 1024 };
  let n = I.normArgs({ prompt: "x", loras: "pixel_art, asuka_xl:0.7" }, sdxl);
  ok(n.loras.length === 2 && n.loras[1].name === "asuka_xl" && n.loras[1].strength === 0.7, "args: loras as a comma-separated string, with ':strength'", n.loras);
  n = I.normArgs({ prompt: "x", loras: "<lora:pixel_art:0.6>, <lora:asuka_xl:0.8:0.8>" }, sdxl);
  ok(n.loras[0].strength === 0.6 && n.loras[1].name === "asuka_xl" && n.loras[1].strength === 0.8, "args: <lora:name:strength> tags", n.loras);
  n = I.normArgs({ prompt: "x", loras: '[{"name":"pixel_art","strength":0.5}]' }, sdxl);
  ok(n.loras[0]?.strength === 0.5, "args: loras as a JSON string", n.loras);
  n = I.normArgs({ prompt: "x", loras: { name: "pixel_art", weight: "80%" } }, sdxl);
  ok(n.loras[0]?.strength === 0.8, "args: a single LoRA object, 'weight', percent", n.loras);
  n = I.normArgs({ prompt: "x", lora: "rei_v1@0.9" }, sdxl);
  ok(n.loras[0]?.name === "rei_v1" && n.loras[0].strength === 0.9, "args: 'lora' key, '@strength'", n.loras);
  n = I.normArgs({ positive_prompt: "a dog", negative: "bad", aspect_ratio: "9:16", seed: "1234", count: "2" }, sdxl);
  ok(n.prompt === "a dog" && n.negative === "bad" && n.width === 832 && n.height === 1216 && n.seed === 1234 && n.count === 2, "args: aliases and numbers sent as text", n);
  ok(I.normArgs({ prompt: "x", aspect: "16:9" }, sdxl).width === 1216 && I.normArgs({ prompt: "x", aspect: "1:1" }, sdxl).width === 1024, "args: aspect ratios like 16:9 / 1:1");
  n = I.normArgs({ prompt: "x", size: "832x1216" }, sdxl);
  ok(n.width === 832 && n.height === 1216, "args: size '832x1216'", n);
  n = I.normArgs({ prompt: "x", width: "512px", height: "768" }, sdxl);
  ok(n.width === 512 && n.height === 768, "args: '512px'", n);
  ok(I.normArgs({ prompt: "x", seed: "random" }, sdxl).seed === -1, "args: seed 'random' → random");
  let err = ""; try { I.normArgs({}, {}); } catch (e) { err = e.message; } ok(/prompt is required/.test(err), "args: missing prompt still a clear error");
  const r = await C.execTool("generate_image", { positive_prompt: "a dog" }, { imageIO: async () => ({ ok: true, content: "Generated 1 image" }) });
  ok(r.ok, "execTool: positive_prompt alias reaches the image tool", r);
  const l = await C.execTool("list_loras", { query: "asuka" }, { loraIO: async (a) => "got " + JSON.stringify(a) });
  ok(l.ok && l.content === 'got {"query":"asuka"}' && /matching “asuka”/.test(l.label), "execTool: list_loras passes its filters on and labels the search", l);
  const d = C.openAiDefs(["list_loras"])[0].function;
  ok(["query", "category", "base", "limit", "offset"].every((k) => d.parameters.properties[k]) && C.textToolPrompt(["list_loras"]).includes('"query"'), "list_loras: filters are described (native and text-tag modes)");
  ok(/list_loras/.test(C.openAiDefs(["generate_image"])[0].function.description) && JSON.stringify(C.openAiDefs(["generate_image"])[0]).length < 1400, "generate_image: points to list_loras, still short");
}

// ---------- 4) helper end to end ----------
const user = "44444444-4444-4444-8444-444444444444";
const access = [b64({ alg: "HS256" }), b64({ sub: user, exp: Math.floor(Date.now() / 1000) + 3600, role: "authenticated" }), "sig"].join(".");
const db = { messages: [], context_summaries: [], memories: [], conversations: [], comfy_generations: [] };
const supa = http.createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    const t = new URL(req.url, "http://x").pathname.replace("/rest/v1/", "");
    if ((req.headers.authorization || "").replace(/^Bearer\s+/i, "") !== access) { res.writeHead(401); return res.end("{}"); }
    if (!db[t]) { res.writeHead(404); return res.end("{}"); }
    if (req.method === "GET") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify(db[t])); }
    if (req.method === "POST") { for (const r of [].concat(JSON.parse(body || "[]"))) if (!db[t].some((x) => x.id === r.id)) db[t].push({ created_at: new Date().toISOString(), ...r, user_id: user }); res.writeHead(201); return res.end(); }
    res.writeHead(204); res.end();
  });
}).listen(0);
await new Promise((r) => supa.once("listening", r));

// Fake LM Studio: a user turn "draw…" / "loras…" makes the model call SCEN steps in order, one per step.
const SCEN = { steps: [] };
const lmLog = { chats: [] };
const lms = http.createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    if (!req.url.includes("/chat/completions")) { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ data: [{ id: "qwen/qwen3-8b" }] })); }
    const j = JSON.parse(body || "{}"); lmLog.chats.push(j);
    const msgs = j.messages || [];
    let lastUser = -1; msgs.forEach((m, i) => { if (m.role === "user") lastUser = i; });
    const after = msgs.slice(lastUser + 1);
    const doneTools = after.filter((m) => m.role === "tool" || /^<tool_result/.test(String(m.content))).length;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (d) => res.write("data: " + JSON.stringify({ choices: [{ delta: d }] }) + "\n\n");
    const done = () => { res.write("data: " + JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } }) + "\n\ndata: [DONE]\n\n"); res.end(); };
    const step = SCEN.steps[doneTools];
    if (/^(draw|loras)/i.test(String(msgs[lastUser]?.content)) && step) {
      if (j.tools?.some((t) => t.function?.name === step.name)) send({ tool_calls: [{ index: 0, id: "call_" + doneTools, type: "function", function: { name: step.name, arguments: JSON.stringify(step.args) } }] });
      else send({ content: "<tool_call>\n" + JSON.stringify({ name: step.name, arguments: step.args }) + "\n</tool_call>" });
      return done();
    }
    send({ content: "Done." }); return done();
  });
}).listen(0);
await new Promise((r) => lms.once("listening", r));

const cdir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-imgtools-comfy-"));
const mock = await startMockComfy(0, { dir: cdir, loras: ["asuka_xl.safetensors", "asuka_pony_v2.safetensors", "pixel_art.safetensors"] });
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-imgtools-"));
const ldir = path.join(home, "loras"); fs.mkdirSync(ldir); fs.mkdirSync(path.join(home, "ws"));
fs.writeFileSync(path.join(ldir, "pixel_art.safetensors"), makeSafetensors({ "modelspec.trigger_phrase": "pixelwiz" }));
fs.writeFileSync(path.join(ldir, "asuka_xl.safetensors"), makeSafetensors({ "modelspec.trigger_phrase": "asuka langley" }));
fs.writeFileSync(path.join(ldir, "asuka_pony_v2.safetensors"), makeSafetensors({ "modelspec.trigger_phrase": "asuka langley" }));
const port = await freePort();
const cfg = { port, host: "127.0.0.1", token: TOKEN, workspaceRoots: [path.join(home, "ws")], allowedOrigins: ["http://localhost:8080"], proxyLmStudio: true, lmstudioUrl: "http://127.0.0.1:" + lms.address().port, lmstudioToken: "", browser: { enabled: false }, loras: { dir: ldir } };
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(cfg));
const helper = spawn(process.execPath, [path.join(here, "..", "server.js"), "--config", path.join(home, "config.json"), "--comfyui-url", "http://127.0.0.1:" + mock.port, "--no-sillytavern"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: home, USERPROFILE: home, LMW_LORAS_DIR: ldir } });
let out = ""; helper.stdout.on("data", (d) => (out += d)); helper.stderr.on("data", (d) => (out += d));
const H = "http://127.0.0.1:" + port;
const api = async (p, body, method) => { const r = await fetch(H + p, { method: method || (body ? "POST" : "GET"), headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); let json = null; try { json = await r.json(); } catch {} return { status: r.status, json }; };
const session = { url: "http://127.0.0.1:" + supa.address().port, key: "anon", access, refresh: "r", user: { id: user } };
const SETTINGS = { params: { ckpt: "sd_xl_base_1.0.safetensors", sampler: "euler", scheduler: "normal", steps: 12, cfg: 5.5, negative: "ugly", width: 1024, height: 1024 }, useAdvanced: false };
const startChat = (text, ctx = {}) => { const conv = uuid(), u = { id: uuid(), role: "user", content: text, created_at: new Date().toISOString() }; db.conversations.push({ id: conv }); db.messages.push({ ...u, conversation_id: conv });
  return api("/api/runs", { kind: "chat", convId: conv, model: "qwen/qwen3-8b", session, system: "", thread: [u], display: [], afterTs: u.created_at, ctx: { len: 8192, settings: {}, checkpoints: [], memories: [], memoryOn: false, chatMode: "native", imageOn: true, image: SETTINGS, ...ctx } }).then((r) => ({ ...r, conv })); };
const waitRun = async (id, ms = 60000) => { const t = Date.now(); while (Date.now() - t < ms) { const { json } = await api("/api/runs/" + id); if (json.run && !["running", "waiting"].includes(json.run.status)) return json.run; await sleep(100); } return null; };
const toolTexts = () => [...new Set(lmLog.chats.flatMap((c) => c.messages || []).filter((m) => m.role === "tool" || /^<tool_result/.test(String(m.content))).map((m) => String(m.content)))];
const lastLoras = () => { const hs = Object.values(mock.state().history); const p = hs.at(-1)?.prompt?.[2] || {}; return Object.values(p).filter((n) => n.class_type === "LoraLoader").map((n) => n.inputs.lora_name + "@" + n.inputs.strength_model); };
const gen = async (args) => { const t = await (await fetch(H + "/api/images/generate", { method: "POST", headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ args, settings: SETTINGS }) })).text(); return JSON.parse(t.trim().split("\n").at(-1)); };

try {
  await until(async () => (await fetch(H + "/health").catch(() => null))?.ok, 15000);
  const lib0 = await until(async () => ((await api("/api/loras")).json.items || []).filter((i) => i.hash && i.triggers?.length).length >= 3, 20000);
  if (!lib0) console.log("library items:", JSON.stringify((await api("/api/loras")).json.items?.map((i) => [i.file, i.triggers])), out.slice(-800));

  lmLog.chats.length = 0;
  SCEN.steps = [{ name: "list_loras", args: { query: "asuka" } }];
  let s = await startChat("loras for asuka?"); await waitRun(s.json.run.id);
  let tm = toolTexts().find((t) => /LoRA/.test(t));
  ok(lmLog.chats[0]?.tools?.some((t) => t.function.name === "list_loras" && t.function.parameters?.properties?.query), "rig chat: list_loras is offered with its query filter", lmLog.chats[0]?.tools?.map((t) => t.function.name));
  ok(tm && /matching "asuka"/.test(tm) && /asuka_\w+/.test(tm) && /asuka_pony_v2/.test(tm) && /asuka_xl/.test(tm) && !/pixel_art/.test(tm), "rig chat: list_loras query returns only matching LoRAs, each version on its own line", tm);

  SCEN.steps = [{ name: "list_loras", args: {} }];
  lmLog.chats.length = 0;
  s = await startChat("loras?"); await waitRun(s.json.run.id);
  tm = toolTexts().find((t) => /LoRA/.test(t));
  ok(tm && /^- pixel_art/m.test(tm) && /triggers: pixelwiz/.test(tm), "rig chat: list_loras with no filter lists the library, one per line", tm);

  lmLog.chats.length = 0;
  SCEN.steps = [{ name: "list_loras", args: { query: "pixel" } }];
  s = await startChat("loras pixel", { chatMode: "text" }); await waitRun(s.json.run.id);
  tm = toolTexts().find((t) => /pixel_art/.test(t));
  ok(tm && /matching "pixel"/.test(tm), "text-tag chat: list_loras filters work too", tm || toolTexts());

  let e = (await api("/api/images/loras?query=asuka")).json;
  ok(/matching "asuka"/.test(e.text) && !/pixel_art/.test(e.text), "GET /api/images/loras?query= filters (browser-tab chats)", e.text);
  e = (await api("/api/images/loras?ckpt=sd_xl_base_1.0.safetensors")).json;
  ok(/LoRAs in the user's library/.test(e.text), "GET /api/images/loras without filters keeps the old catalog text", e.text);

  let g = await gen({ prompt: "a girl", loras: "Asuka, pixel art:0.5" });
  ok(g.ok && /Matched: "Asuka" → asuka_\w+/.test(g.content), "generate_image: loose LoRA names in a string are matched (and a punctuation-only difference is used silently)", g.content);
  ok(/^asuka_\w+\.safetensors@1,pixel_art\.safetensors@0\.5$/.test(lastLoras().sort().join()), "…and loaded in ComfyUI with the given strength", lastLoras());
  const before = Object.keys(mock.state().history).length;
  g = await gen({ prompt: "a girl", loras: [{ name: "asuka_deluxe_v9" }] });
  ok(!g.ok && /Unknown LoRA "asuka_deluxe_v9"/.test(g.content) && /Did you mean: .*asuka/.test(g.content) && /list_loras/.test(g.content) && /No image was made/.test(g.content), "generate_image: unknown LoRA → suggestions + list_loras hint", g.content);
  ok(Object.keys(mock.state().history).length === before, "…and nothing was generated");
  g = await gen({ positive_prompt: "a cat", aspect_ratio: "16:9", loras: "<lora:pixel_art:0.7>" });
  ok(g.ok && g.row?.params?.width === 1216 && lastLoras().join() === "pixel_art.safetensors@0.7", "generate_image: positive_prompt, 16:9 and <lora:> tag", { ok: g.ok, w: g.row?.params?.width, l: lastLoras(), c: g.content });

  lmLog.chats.length = 0;
  SCEN.steps = [{ name: "generate_image", args: { prompt: "a girl", loras: ["poxel_art"] } }, { name: "generate_image", args: { prompt: "a girl", loras: ["pixel_art"] } }];
  s = await startChat("draw a pixel girl"); await waitRun(s.json.run.id);
  const errs = toolTexts();
  ok(errs.some((t) => /pixel_art/.test(t) && /(Did you mean|Matched)/.test(t)), "chat: a misspelt LoRA is matched or suggested", errs);
} catch (e) { ok(false, "exception " + (e.stack || e)); }
finally {
  helper.kill(); mock.server.close(); lms.close(); supa.close();
}
console.log(fails ? "\n" + fails + " FAILED" : "\nAll tests passed");
process.exit(fails ? 1 : 0);
