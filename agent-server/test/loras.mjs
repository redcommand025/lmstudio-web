// LoRA library (helper 1.6.0): safetensors header parse, hash cache, starter categories, Civitai auto-fill, previews in
// the vault, download path validation, host allowlist, redirects, API key, SHA256 check, cancel + resume, HF installs,
// browse, and the HTTP routes behind the helper token.
// node agent-server/test/loras.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as LC from "../lora-core.js";
import { readSafetensorsHeader, checkDownloadUrl, htmlToText, makeLoras, STARTER_CATEGORIES } from "../loras.js";
import { startMockCivitai, makeSafetensors } from "./mock-civitai.mjs";
import { startMockComfy } from "./mock-comfy.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(50); } return false; };
const throws = (fn) => { try { fn(); return false; } catch { return true; } };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

// ---------- pure helpers ----------
ok(LC.normBase("SDXL 1.0") === "SDXL" && LC.normBase("Flux.1 D") === "Flux" && LC.normBase("Pony") === "Pony" && LC.normBase("SD 1.5") === "SD 1.5" && LC.normBase("Illustrious") === "Illustrious", "base names normalise (Civitai)");
ok(LC.normBase("sdxl_base_v1-0") === "SDXL" && LC.normBase("stable-diffusion-v1/lora") === "SD 1.5" && LC.normBase("flux-1-dev/lora") === "Flux", "base names normalise (kohya / modelspec)");
ok(LC.baseMatch("Pony", "SDXL") === "soft" && LC.baseMatch("SD 1.5", "SDXL") === "bad" && LC.baseMatch("Flux", "Flux") === "ok" && LC.baseMatch("", "SDXL") === "", "base match levels");
ok(LC.baseFromKeys(["lora_te2_text_model_x"]) === "SDXL" && LC.baseFromKeys(["lora_unet_double_blocks_0"]) === "Flux" && LC.baseFromKeys(["lora_te_text_model_encoder_layers_0"]) === "SD 1.5", "base from tensor names");
const tf = LC.triggersFromMeta({ "modelspec.trigger_phrase": "zelda style, hylian", ss_tag_frequency: JSON.stringify({ "10_x": { "zelda style": 40, sword: 12, "1girl": 30 } }), ss_output_name: "zel" });
ok(tf[0].w === "zelda style" && tf[0].on && tf[1].w === "hylian" && tf.find((x) => x.w === "sword")?.on === false && tf.filter((x) => x.w.toLowerCase() === "zelda style").length === 1, "trigger words: modelspec on, caption tags as suggestions, no duplicates");
const tf2 = LC.triggersFromMeta({ ss_tag_frequency: JSON.stringify({ a: { mytok: 20, red: 3 } }) });
ok(tf2[0].w === "mytok" && tf2[0].on && !tf2[1].on, "the tag in every caption is pre-selected when there's no trigger phrase");
ok(LC.withTriggers("a cat", [{ w: "pixel" }, { w: "PIXEL" }]) === "pixel, a cat" && LC.withTriggers("pixel art of a cat", ["pixel"]) === "pixel art of a cat" && LC.withTriggers("", ["a", "b"]) === "a, b", "trigger insertion: prepended once, skipped when already present");
const lib = (n) => ({ "a.safetensors": { autoAdd: true, triggers: [{ w: "aa", on: true }, { w: "zz", on: false }] }, "b.safetensors": { autoAdd: false, triggers: [{ w: "bb", on: true }] } })[n];
const at = LC.activeTriggers([{ name: "a.safetensors" }, { name: "b.safetensors" }, { name: "a.safetensors", on: false }], lib);
ok(at.length === 1 && at[0].w === "aa", "active triggers follow selected words and the auto-add toggle");
ok(LC.activeTriggers([{ name: "a.safetensors", words: [] }], lib).length === 0, "a chip removed for this generation stays removed");
const wf = { "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "x" } }, "6": { class_type: "CLIPTextEncode", inputs: { text: "t", clip: ["4", 1] } }, "3": { class_type: "KSampler", inputs: { model: ["4", 0], positive: ["6", 0] } } };
const ch = LC.chainLoras(wf, [{ name: "a.safetensors", strength: 0.7 }, { name: "b.safetensors", strength: 1, clipStrength: 0.5 }]);
const ids = Object.keys(ch.workflow).filter((k) => ch.workflow[k].class_type === "LoraLoader");
ok(ch.added === 2 && ch.workflow["3"].inputs.model[0] === ids[1] && ch.workflow["6"].inputs.clip[0] === ids[1] && ch.workflow[ids[0]].inputs.model[0] === "4" && ch.workflow[ids[1]].inputs.strength_clip === 0.5, "LoRAs chain into an imported workflow (model + clip rewired)");
const flux = { "1": { class_type: "UNETLoader", inputs: {} }, "2": { class_type: "DualCLIPLoader", inputs: {} }, "3": { class_type: "KSampler", inputs: { model: ["1", 0] } }, "5": { class_type: "CLIPTextEncode", inputs: { clip: ["2", 0] } } };
const fx = LC.chainLoras(flux, [{ name: "f.safetensors" }]);
ok(fx.added === 1 && fx.workflow["3"].inputs.model[0] !== "1" && fx.workflow["5"].inputs.clip[0] !== "2", "UNETLoader + CLIPLoader workflows get LoRAs too");
ok(LC.chainLoras(ch.workflow, [{ name: "a.safetensors" }]).added === 0, "a LoRA the workflow already loads isn't added twice");
// path validation
ok(LC.safeLoraName("good_one.safetensors") === "good_one.safetensors", "plain .safetensors name accepted");
for (const bad of ["../evil.safetensors", "..\\evil.safetensors", "sub/x.safetensors", "x.ckpt", "x.pt", ".hidden.safetensors", "a..b.safetensors", "", "con.safetensors", "x.safetensors\0.txt"]) ok(throws(() => LC.safeLoraName(bad)), `rejects file name ${JSON.stringify(bad)}`);
ok(LC.safeLoraName("we:ird*.safetensors") === "we_ird_.safetensors", "Windows-unsafe characters replaced");
// host allowlist
ok(!throws(() => checkDownloadUrl("https://civitai.com/api/download/models/1")) && !throws(() => checkDownloadUrl("https://huggingface.co/a/b/resolve/main/x.safetensors")), "civitai.com / huggingface.co allowed");
for (const bad of ["http://civitai.com/api/download/models/1", "https://evil.com/x.safetensors", "https://civitai.com.evil.com/x", "https://user:pw@civitai.com/x", "file:///etc/passwd", "https://127.0.0.1/x", "ftp://civitai.com/x"]) ok(throws(() => checkDownloadUrl(bad)), `blocks ${bad}`);
ok(!throws(() => checkDownloadUrl("https://cdn-lfs.hf.co/x", { redirect: true })) && throws(() => checkDownloadUrl("https://10.0.0.5/x", { redirect: true })) && throws(() => checkDownloadUrl("http://cdn.example.com/x", { redirect: true })) && throws(() => checkDownloadUrl("https://localhost/x", { redirect: true })), "redirects: https CDNs ok, private addresses and plain http blocked");
const ht = htmlToText('<p>Hi <b>there</b> &amp; <a href="javascript:x">link</a><script>alert(1)</script><img src=x onerror=alert(1)></p>');
ok(ht === "Hi there & link", "Civitai HTML becomes plain text: " + JSON.stringify(ht));

// ---------- safetensors header (reads the header only) ----------
const d0 = tmp("lmw-lora-");
const big = path.join(d0, "big.safetensors");
const hdrFile = makeSafetensors({ "modelspec.trigger_phrase": "bigword" }, ["lora_te2_x"], 1024);
fs.writeFileSync(big, hdrFile); fs.appendFileSync(big, Buffer.alloc(32 * 1024 * 1024));
let readBytes = 0; const origRead = fs.promises.FileHandle;
const h = await readSafetensorsHeader(big);
ok(h.meta["modelspec.trigger_phrase"] === "bigword" && h.keys.includes("lora_te2_x") && h.headerBytes < 2048, "header parsed (metadata + tensor names)");
fs.writeFileSync(path.join(d0, "bad.safetensors"), Buffer.from("not a safetensors file at all"));
ok(await readSafetensorsHeader(path.join(d0, "bad.safetensors")).then(() => false, () => true), "junk file rejected");
const huge = Buffer.alloc(16); huge.writeBigUInt64LE(10n ** 12n); fs.writeFileSync(path.join(d0, "huge.safetensors"), huge);
ok(await readSafetensorsHeader(path.join(d0, "huge.safetensors")).then(() => false, () => true), "absurd header length rejected without allocating it");
void readBytes; void origRead;

// ---------- library in-process with mock Civitai ----------
const civ = await startMockCivitai(0);
const env = { LMW_CIVITAI_BASE: civ.base, LMW_HF_BASE: civ.base, LMW_LORA_TEST_HOSTS: `127.0.0.1:${civ.port}` };
const home = tmp("lmw-lorahome-"), ldir = path.join(home, "ComfyUI", "models", "loras");
fs.mkdirSync(path.join(ldir, "styles"), { recursive: true });
// a local file Civitai knows (pixel hero) and one it doesn't
fs.writeFileSync(path.join(ldir, "pixel_hero.safetensors"), civ.files["1001"]);
fs.writeFileSync(path.join(ldir, "styles", "mine.safetensors"), makeSafetensors({ ss_tag_frequency: JSON.stringify({ x: { mytok: 9, blue: 2 } }), ss_sd_model_name: "ponyDiffusionV6XL.safetensors" }, ["lora_te2_x"], 2048));
const cfg = { loras: { dir: ldir } }; let saves = 0;
const L = makeLoras({ cfg, save: () => saves++, dir: home, env, log: { info() {}, warn() {} } });
let lst = await L.list();
ok(JSON.stringify(lst.categories) === JSON.stringify(STARTER_CATEGORIES) && lst.categories.includes("Pokemon_anthro") && lst.categories.includes("Pokemon_feral"), "fresh loras.json has the starter categories Pokemon_anthro and Pokemon_feral");
ok(lst.items.length === 2, "both LoRAs listed (subfolders too)");
await until(async () => { await L._pump(); const l = await L.list(); return l.items.every((x) => x.hash && x.civitai) && l.items.find((x) => x.name === "pixel_hero")?.preview; }, 10000);
lst = await L.list();
const ph = lst.items.find((x) => x.name === "pixel_hero"), mine = lst.items.find((x) => x.name === "mine");
ok(ph.hash === civ.sha(civ.files["1001"]), "keyed by the file's SHA256");
ok(ph.triggers.some((t) => t.w === "pixel hero" && t.on && t.src === "civitai") && ph.triggers.some((t) => t.w === "8bit" && t.on), "Civitai trainedWords auto-filled (split on commas)");
const phF = L.itemDetail(ph.id).item;
ok(ph.base === "SDXL" && ph.civitai.tags.includes("pixel art") && phF.civitai.url.includes("/models/101"), "Civitai base model, tags and link (link in the per-item detail)");
ok(/^Model page: artist bad/.test(phF.civitai.description) && !/[<>]/.test(ph.civitai.description), "Civitai model description stored as plain text: " + JSON.stringify(ph.civitai.description));
ok(ph.preview, "preview image saved");
ok(mine.base === "Pony" && mine.triggers[0].w === "mytok" && mine.triggers[0].on && mine.civitai?.found === false, "unknown file: header triggers + Pony from ss_sd_model_name, Civitai says not found");
ok(path.sep === "/" ? mine.file === "styles/mine.safetensors" : true, "subfolder file name matches ComfyUI's lora_name");
const pv = fs.readdirSync(path.join(home, "lora-previews"));
ok(pv.length >= 1 && pv.filter((n) => !/-\d+\.img$/.test(n)).length === 1 && (fs.statSync(path.join(home, "lora-previews", pv[0])).mode & 0o077) === 0, "vault off: preview kept privately under ~/.lmstudio-agent/lora-previews (0600)");
// hash cache: same size + mtime → not re-hashed; touched → re-hashed
const pf = path.join(ldir, "pixel_hero.safetensors"), stt = fs.statSync(pf);
const swapped = Buffer.from(civ.files["1001"]); swapped[swapped.length - 1] ^= 0xff; fs.writeFileSync(pf, swapped); fs.utimesSync(pf, stt.atime, stt.mtime);
await L.rescan(true); await L._pump();
ok((await L.list()).items.find((x) => x.name === "pixel_hero").hash === ph.hash, "hash cache: unchanged size+mtime isn't re-hashed");
fs.writeFileSync(pf, civ.files["1001"]); fs.utimesSync(pf, stt.atime, new Date(stt.mtimeMs + 5000));
await L.rescan(true); await L._pump();
await until(async () => { await L._pump(); return L._data().files["pixel_hero.safetensors"]?.mtimeMs !== Math.round(stt.mtimeMs); }, 5000);
ok(Math.abs(L._data().files["pixel_hero.safetensors"]?.mtimeMs - (stt.mtimeMs + 5000)) < 2, "hash cache: a changed mtime is re-hashed");
// edits
const ed = L.patch(ph.id, { categories: ["Styles", "Pokemon_feral"], favorite: true, strength: 0.65, clipStrength: 0.4, autoAdd: false, triggers: [{ w: "pixel hero", on: true }, { w: "8bit", on: false }, { w: "PIXEL HERO", on: true }, "extra"] });
ok(ed.favorite && ed.strength === 0.65 && ed.clipStrength === 0.4 && !ed.autoAdd && ed.categories.join() === "Styles,Pokemon_feral", "favorite, default strengths, auto-add, categories saved");
ok(ed.triggers.length === 3 && ed.triggers.find((t) => t.w === "8bit").on === false, "edited trigger words de-duplicated");
ok((await L.list()).categories.includes("Styles"), "a new category joins the list");
ok(L.patch(ph.id, { base: "SD 1.5" }).baseSrc === "user", "base model can be overridden");
L.used(["pixel_hero.safetensors"]); L.used(["pixel_hero.safetensors"]);
ok((await L.list()).items.find((x) => x.name === "pixel_hero").uses === 2, "use count and last used tracked");
// categories: rename + delete a starter
L.categories({ rename: { from: "Styles", to: "Art styles" } });
ok((await L.list()).items.find((x) => x.name === "pixel_hero").categories.includes("Art styles"), "renaming a category renames it on LoRAs");
L.categories({ remove: "Pokemon_anthro" });
ok(!(await L.list()).categories.includes("Pokemon_anthro"), "starter category can be deleted");
// stacks
L.stacks({ stacks: [{ name: "Anime + detail", loras: [{ name: "pixel_hero.safetensors", strength: 0.8 }, { name: "styles/mine.safetensors", strength: 1, clipStrength: 0.5 }] }] });
ok((await L.list()).stacks[0].loras.length === 2 && (await L.list()).stacks[0].id, "stacks saved");
// 1.6.7: one-op changes on the rig's own list (a page with an old copy can't wipe stacks saved elsewhere)
{
  const id0 = (await L.list()).stacks[0].id;
  L.stacks({ stacks: [], op: { add: { name: "From phone", loras: [{ name: "a.safetensors" }] } } });
  let st = (await L.list()).stacks;
  ok(st.length === 2 && st[0].id === id0 && st[1].name === "From phone" && st[1].id !== id0, "op.add appends to the rig's list and ignores the page's stale list");
  L.stacks({ stacks: [], op: { update: { id: st[1].id, name: "Renamed" } } });
  st = (await L.list()).stacks;
  ok(st.length === 2 && st[1].name === "Renamed" && st[1].loras.length === 1 && st[0].loras.length === 2, "op.update renames one stack only");
  ok(throws(() => L.stacks({ op: { update: { id: "nope1234", name: "x" } } })), "op.update of a missing stack is an error");
  L.stacks({ stacks: [], op: { remove: st[1].id } });
  st = (await L.list()).stacks;
  ok(st.length === 1 && st[0].id === id0, "op.remove deletes just that stack");
}
await sleep(600);
// reload from disk: the deleted starter doesn't come back
const L2 = makeLoras({ cfg, save() {}, dir: home, env, log: { info() {}, warn() {} } });
const l2 = await L2.list();
ok(!l2.categories.includes("Pokemon_anthro") && l2.categories.includes("Pokemon_feral") && l2.stacks.length === 1, "after a restart the deleted starter stays deleted; data persisted");
// upgrade: an old loras.json without starters gets them once
const home2 = tmp("lmw-loraold-"); fs.writeFileSync(path.join(home2, "loras.json"), JSON.stringify({ v: 1, items: {}, files: {}, categories: ["Mine"], stacks: [] }));
const L3 = makeLoras({ cfg: { loras: { dir: ldir } }, save() {}, dir: home2, env, log: {} });
ok(JSON.stringify((await L3.list()).categories) === JSON.stringify(["Mine", "Pokemon_anthro", "Pokemon_feral"]), "upgrade adds the starter categories to an existing loras.json");
// browse
const br = await L.browse({ src: "civitai", q: "pixel", sort: "rated" });
ok(br.items.length === 1 && br.items[0].name === "Pixel Hero" && br.items[0].base === "SDXL" && br.items[0].triggers.includes("pixel hero") && br.items[0].installed && br.items[0].versions[0].files[0].sha256.length === 64, "Civitai browse: normalised card, installed detected");
ok(!/[<>]/.test(br.items[0].description), "browse descriptions are plain text");
ok((await L.browse({ src: "civitai", base: "Flux" })).items.every((x) => x.base === "Flux"), "base model filter");
const hb = await L.browse({ src: "hf" });
ok(hb.items[0].id === "someone/hfrepo" && hb.items[0].base === "SDXL", "Hugging Face browse");
const hr = await L.hfRepo("someone/hfrepo");
ok(hr.files.length === 1 && hr.files[0].sha256 && hr.triggers[0] === "hfstyle", "Hugging Face repo files + instance prompt");
ok(await L.hfRepo("../etc").then(() => false, () => true), "bad HF repo id rejected");
// downloads
const job = async (b) => { const r = await L.download(b); await until(() => ["done", "error", "paused"].includes(L._jobs.get(r.job.id).state), 10000); return L._jobs.get(r.job.id); };
const v2 = (await L.browse({ src: "civitai", q: "glow" })).items[0].versions[0];
let j = await job({ src: "civitai", url: v2.files[0].url, fileName: "glow_fx.safetensors", sha256: v2.files[0].sha256, meta: { name: "Glow FX", base: "Flux", triggers: ["glowfx"] } });
ok(j.state === "error" && /API key/.test(j.error), "download that needs a key explains it: " + j.error);
await L.setConfig({ civitaiKey: "test-civitai-key-123" });
const lk = await L.list();
ok(lk.civitaiKey === true && !JSON.stringify(lk).includes("test-civitai-key-123"), "the Civitai key is stored but never sent back");
L.jobAction(j.id, "discard");
j = await job({ src: "civitai", url: v2.files[0].url, fileName: "glow_fx.safetensors", sha256: v2.files[0].sha256, meta: { name: "Glow FX", base: "Flux", triggers: ["glowfx"], categories: ["Effects"] } });
ok(j.state === "done" && fs.existsSync(path.join(ldir, "glow_fx.safetensors")), "download follows the redirect, verifies SHA256, lands in the loras folder");
ok(civ.st.auth.some((a) => a === "Bearer test-civitai-key-123") && !civ.st.cdnAuth, "the key is sent to Civitai but not to the CDN it redirects to");
const g = (await L.list()).items.find((x) => x.name === "glow_fx");
ok(g && g.base === "Flux" && g.triggers.some((t) => t.w === "glowfx") && g.categories.includes("Effects") && g.source === "civitai", "downloaded LoRA arrives with base, triggers and category");
ok(await L.download({ src: "civitai", url: v2.files[0].url, fileName: "again.safetensors", sha256: v2.files[0].sha256 }).then(() => false, (e) => /already have/.test(e.message)), "re-downloading an installed LoRA is refused");
ok(await L.download({ src: "civitai", url: v2.files[0].url, fileName: "../../x.safetensors" }).then(() => false, () => true), "path traversal in the file name refused");
ok(await L.download({ src: "civitai", url: "https://evil.com/api/download/models/1", fileName: "x.safetensors" }).then(() => false, () => true), "non-allowlisted host refused");
ok(await L.download({ src: "civitai", url: "https://civitai.com/models/1", fileName: "x.safetensors" }).then(() => false, () => true), "a Civitai page link (not a download link) refused");
// bad hash
const v1 = br.items[0].versions[0];
fs.unlinkSync(pf); await L.rescan(true);
j = await job({ src: "civitai", url: v1.files[0].url, fileName: "pixel_hero.safetensors", sha256: "0".repeat(64) });
ok(j.state === "error" && /SHA256/.test(j.error) && !fs.existsSync(path.join(ldir, "pixel_hero.safetensors")), "SHA256 mismatch deletes the file");
// cancel + resume with a slow server
const slow = await startMockCivitai(0, { slow: true });
const envS = { LMW_CIVITAI_BASE: slow.base, LMW_HF_BASE: slow.base, LMW_LORA_TEST_HOSTS: `127.0.0.1:${slow.port}` };
const LS = makeLoras({ cfg, save() {}, dir: home, env: envS, log: {} });
await LS.list();
const r0 = await LS.download({ src: "civitai", url: slow.base + "/api/download/models/1001", fileName: "pixel_hero.safetensors", sha256: slow.sha(slow.files["1001"]) });
await until(() => LS._jobs.get(r0.job.id).got > 40000, 8000);
LS.jobAction(r0.job.id, "cancel");
await until(() => LS._jobs.get(r0.job.id).state === "paused", 5000);
const part = path.join(ldir, ".lmw-downloads", "pixel_hero.safetensors.part");
const partSize = fs.statSync(part).size;
ok(LS._jobs.get(r0.job.id).state === "paused" && partSize > 0 && partSize < slow.files["1001"].length, `cancel keeps the partial file (${partSize} bytes)`);
LS.jobAction(r0.job.id, "resume");
await until(() => ["done", "error"].includes(LS._jobs.get(r0.job.id).state), 15000);
ok(LS._jobs.get(r0.job.id).state === "done" && slow.st.hits.some((x) => x.startsWith("/cdn/1001")) && fs.readFileSync(path.join(ldir, "pixel_hero.safetensors")).equals(slow.files["1001"]), "resume continues with a Range request and the hash verifies");
// HF install
j = await job({ src: "hf", url: hr.files[0].url, fileName: "hf_style.safetensors", sha256: hr.files[0].sha256, meta: { name: "hfrepo", triggers: hr.triggers } });
ok(j.state === "done" && (await L.list()).items.find((x) => x.name === "hf_style")?.triggers.some((t) => t.w === "hfstyle"), "Hugging Face download installs with its trigger word");
// delete
const del = (await L.list()).items.find((x) => x.name === "glow_fx");
await L.remove(del.id, "");
ok(!fs.existsSync(path.join(ldir, "glow_fx.safetensors")) && !(await L.list()).items.some((x) => x.name === "glow_fx"), "delete removes the file and the entry");
// ckpt base
fs.mkdirSync(path.join(home, "ComfyUI", "models", "checkpoints"), { recursive: true });
fs.writeFileSync(path.join(home, "ComfyUI", "models", "checkpoints", "model.safetensors"), makeSafetensors({}, ["conditioner.embedders.1.model.x", "model.diffusion_model.input_blocks.0"], 1024));
ok((await L.ckptBase("model.safetensors")).base === "SDXL" && (await L.ckptBase("ponyDiffusionV6XL.safetensors")).base === "Pony" && (await L.ckptBase("../../etc/passwd")).src !== "file", "checkpoint base from its header, or its name");
await slow.close();

// ---------- through the real helper: token, routes, vault-encrypted previews ----------
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const cdir = tmp("lmw-lorcomfy-"); const mock = await startMockComfy(0, { dir: cdir });
const hhome = tmp("lmw-lorahelper-"), hl = path.join(hhome, "loras"); fs.mkdirSync(hl);
fs.writeFileSync(path.join(hl, "pixel_hero.safetensors"), civ.files["1001"]);
fs.writeFileSync(path.join(hhome, "config.json"), JSON.stringify({ token: "lora-token", workspaceRoots: [hhome], browser: { enabled: false }, loras: { dir: hl } }));
const port = await freePort();
const helper = spawn(process.execPath, [path.join(here, "..", "server.js"), "--port", String(port), "--config", path.join(hhome, "config.json"), "--comfyui-url", `http://127.0.0.1:${mock.port}`, "--origin", "http://localhost:9999", "--no-sillytavern"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env, LMW_VAULT_SCRYPT_N: "1024", LMW_VAULT_NO_DPAPI: "1" } });
let out = ""; helper.stdout.on("data", (d) => (out += d)); helper.stderr.on("data", (d) => (out += d));
await until(() => /rig helper v1\.6\.0/.test(out), 8000);
const H = `http://127.0.0.1:${port}`;
const api = async (p, body, sess, tok = "lora-token") => { const r = await fetch(H + p, { method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json", ...(sess ? { "X-LMW-Vault": sess } : {}) }, body: body ? JSON.stringify(body) : undefined }); let jj = null; try { jj = await r.clone().json(); } catch {} return { status: r.status, j: jj, r }; };
ok((await fetch(H + "/health").then((r) => r.json())).loras === true, "/health advertises loras");
ok((await api("/api/loras", null, "", "wrong")).status === 401, "library needs the helper token");
ok((await api("/api/loras/download", { src: "civitai", url: "https://civitai.com/api/download/models/1", fileName: "x.safetensors" }, "", "nope")).status === 401, "downloads need the helper token");
// turn on password protection first, then let the lookup save the preview
const det = (await api("/api/comfyui/vault/detect", {})).j;
await api("/api/comfyui/vault/config", { mode: "encrypted", outputDir: det.outputDir || path.join(cdir, "output"), tempDir: det.tempDir, inputDir: det.inputDir });
const en = (await api("/api/comfyui/vault/config", { mode: "password", password: "hunter2-hunter2", acknowledge: true })).j;
let sess = en?.session || "";
if (!sess) sess = (await api("/api/comfyui/vault/unlock", { password: "hunter2-hunter2" })).j?.session || "";
await until(async () => (await api("/api/loras")).j?.items?.[0]?.preview, 10000);
const it = (await api("/api/loras")).j.items[0];
ok(it.preview && it.civitai.found && fs.existsSync(path.join(hhome, "loras.json")), "helper library: Civitai preview saved");
ok(!fs.existsSync(path.join(hhome, "lora-previews")) || fs.readdirSync(path.join(hhome, "lora-previews")).length === 0, "vault on: no plain preview file on disk");
const locked = await api("/api/loras/preview/" + it.hash, null, "");
ok(locked.status === 423, "preview is locked without the vault session (" + locked.status + ")");
const pr = await api("/api/loras/preview/" + it.hash, null, sess);
const pb = Buffer.from(await pr.r.arrayBuffer());
ok(pr.status === 200 && pb[0] === 0x89 && /no-store/.test(pr.r.headers.get("cache-control")), "preview served decrypted with the session, not cached");
ok((await api("/api/comfyui/vault/", null, sess)).j.count === 0, "LoRA previews don't count as gallery images");
const cf = await api("/api/loras/config", { civitaiKey: "test-civitai-key-123" });
ok(cf.status === 200 && cf.j.civitaiKey === true && !JSON.stringify(cf.j).includes("test-civitai-key-123"), "key saved via the route, never echoed");
ok(JSON.parse(fs.readFileSync(path.join(hhome, "config.json"), "utf8")).loras.civitaiKey === "test-civitai-key-123", "key lives in the helper config");
ok((await api("/api/loras/config", { civitaiKey: "bad key with spaces" })).status === 400, "junk key rejected");
ok((await api("/api/loras/item", { id: "nope", patch: {} })).status === 404, "unknown LoRA → 404");
ok((await api("/api/loras/categories", { add: "Characters" })).j.categories.includes("Characters"), "category route");
helper.kill(); await new Promise((r) => helper.once("exit", r));
await civ.close(); await mock.close?.();
// ---------- 1.6.1: ⓘ info (author, description with safe links, tags, training tags, extra previews, backfill) ----------
{
  const { htmlToBlocks, mdToBlocks } = await import("../loras.js");
  const b1 = htmlToBlocks('<p>Hi <a href="https://civitai.com/user/bob">Bob</a>, <a href="javascript:alert(1)">bad</a> <a href="java&#115;cript:alert(1)">bad2</a></p><script>alert(1)</script><iframe src="https://evil"></iframe><!-- c --><img src=x onerror=alert(1)><style>p{}</style>');
  ok(b1.includes("\u0002https://civitai.com/user/bob\u0003Bob\u0004") && !/javascript/i.test(b1) && !/<|alert\(1\)|evil|c --/.test(b1) && /bad/.test(b1), "htmlToBlocks keeps http(s) links as markers, drops javascript: links, scripts, iframes, comments: " + JSON.stringify(b1));
  const m1 = mdToBlocks("---\nlicense: mit\n---\n# Title\n\nSome **bold** and [docs](https://example.com/d) [x](javascript:1)\n\n![img](a.png)\n\n```\ncode\n```");
  ok(m1.includes("\u0002https://example.com/d\u0003docs\u0004") && !/license|javascript|!\[|code|\*\*/.test(m1), "mdToBlocks: front matter, images, code fences dropped, links kept: " + JSON.stringify(m1));
}
// backfill: a 1.6.0-style loras.json without author/description/tag list
{
  const civ2 = await startMockCivitai(0);
  const env2 = { LMW_CIVITAI_BASE: civ2.base, LMW_HF_BASE: civ2.base, LMW_LORA_TEST_HOSTS: `127.0.0.1:${civ2.port}` };
  const h2 = tmp("lmw-lorabf-"), l2 = path.join(h2, "loras"); fs.mkdirSync(l2);
  const file = makeSafetensors({ "modelspec.author": "Header Author", ss_tag_frequency: JSON.stringify({ a: { "pikachu": 30, "anthro": 20 }, b: { "pikachu": 5, "fur": 3 } }) }, ["lora_te2_x"], 2048);
  fs.writeFileSync(path.join(l2, "pixel_hero.safetensors"), civ2.files["1001"]);
  fs.writeFileSync(path.join(l2, "local_only.safetensors"), file);
  const B1 = makeLoras({ cfg: { loras: { dir: l2 } }, save() {}, dir: h2, env: env2, log: {} });
  await B1.list(); await until(async () => { await B1._pump(); return (await B1.list()).items.every((x) => x.hash && x.civitai); }, 10000);
  await new Promise((r) => setTimeout(r, 600));
  // downgrade the saved data to what 1.6.0 wrote
  const saved = JSON.parse(fs.readFileSync(path.join(h2, "loras.json"), "utf8"));
  for (const it of Object.values(saved.items)) { delete it.infoV; delete it.trainTags; delete it.fileAuthor; if (it.civitai) { delete it.civitai.infoV; delete it.civitai.author; delete it.civitai.info; delete it.civitai.images; } }
  fs.writeFileSync(path.join(h2, "loras.json"), JSON.stringify(saved));
  const before = civ2.st.hits.filter((x) => x.includes("by-hash")).length;
  const B2 = makeLoras({ cfg: { loras: { dir: l2 } }, save() {}, dir: h2, env: env2, log: {} });
  await B2.list();
  await until(async () => { await B2._pump(); const l = await B2.list(); return l.items.every((x) => x.trainTagCount || x.name === "pixel_hero"); }, 10000);
  await new Promise((r) => setTimeout(r, 800));
  const l = await B2.list();
  ok(l.items.every((x) => !x.info), "1.6.3: the list is slim (no full info block)");
  const px = B2.itemDetail(l.items.find((x) => x.name === "pixel_hero").id).item, lo = B2.itemDetail(l.items.find((x) => x.name === "local_only").id).item;
  ok(px.info.author === "artist" && px.info.authorUrl === "https://civitai.com/user/artist" && px.info.authorSrc === "civitai", "backfill: Civitai creator stored as author");
  ok(/Model page: /.test(px.info.description) && / bad/.test(px.info.description) && px.info.description.includes("\u0002https://civitai.com/user/artist\u0003artist\u0004") && !/javascript|<script/.test(px.info.description) && px.info.description.includes("Second paragraph"), "backfill: description stored as safe text with link markers");
  ok(JSON.stringify(px.info.tags) === JSON.stringify(["pixel art", "style", "game"]), "backfill: all Civitai tags stored");
  ok(px.info.previews === 2, "preview list: 2 images (video skipped), got " + px.info.previews);
  ok(lo.info.author === "Header Author" && lo.info.authorSrc === "file", "file header author (modelspec.author) used when not on Civitai");
  ok(lo.info.trainTags[0]?.t === "pikachu" && lo.info.trainTags[0]?.n === 35 && lo.info.trainTags.length === 3, "training tags merged across datasets, sorted by count: " + JSON.stringify(lo.info.trainTags));
  const d2 = B2._data();
  ok(Object.values(d2.files).every((f) => f.hash), "backfill used the cached hashes");
  // user edits
  const ed = B2.patch(lo.id, { author: "Me", description: "<b>My</b> notes & stuff" });
  ok(ed.info.author === "Me" && ed.info.authorSrc === "you" && ed.info.description === "My notes & stuff", "editable author/description saved as plain text");
  const rs = B2.patch(lo.id, { author: null });
  ok(rs.info.author === "Header Author", "reset goes back to the file's author");
  // extra preview serving
  const p2 = await B2._read ? null : null;
  await civ2.close();
}

console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
