// 1.7.36: renaming a LoRA file from the LoRA tab (POST /api/loras/rename).
// node agent-server/test/lorarename.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeLoras } from "../loras.js";
import { makeSafetensors } from "./mock-civitai.mjs";

let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const errOf = async (p) => { try { await p; return null; } catch (e) { return e; } };

const home = tmp("lmw-ren-"), ldir = path.join(home, "loras");
fs.mkdirSync(path.join(ldir, "styles"), { recursive: true });
const mk = (meta) => makeSafetensors(meta, ["lora_te2_x"], 2048);
fs.writeFileSync(path.join(ldir, "styles", "hero.safetensors"), mk({ "modelspec.trigger_phrase": "hero" }));
fs.writeFileSync(path.join(ldir, "styles", "hero.preview.png"), Buffer.from("png"));
fs.writeFileSync(path.join(ldir, "other.safetensors"), mk({ k: "other" }));
fs.writeFileSync(path.join(ldir, "CaseMe.safetensors"), mk({}));
const outside = path.join(home, "outside.safetensors"); fs.writeFileSync(outside, mk({}));

const L = makeLoras({ cfg: { loras: { dir: ldir } }, save() {}, dir: home, env: {}, log: { info() {}, warn() {} } });
let changes = 0; L.onChange(() => changes++);
await L.list();
await until(async () => { await L._pump(); return (await L.list()).items.every((x) => x.hash); });
const find = async (name) => (await L.list()).items.find((x) => x.name === name);
let hero = await find("hero");
L.patch(hero.id, { triggers: [{ w: "my hero", on: true, src: "user" }], categories: ["Chars"], strength: 0.65, clipStrength: 0.7, favorite: true, base: "SDXL" });
L.stacks({ op: { add: { name: "S", loras: [{ name: hero.file, strength: 0.65 }] } } });
const before = L.itemDetail(hero.id).item;
ok(before.preview === false, "setup: hero has no preview yet (preview checked below if present)");
const hashBefore = L._data().files[hero.file]?.hash;

// happy path
const c0 = changes;
const r = await L.rename(hero.id, "Hero Prime");
const rel = path.join("styles", "Hero Prime.safetensors");
ok(r.ok && r.item.name === "Hero Prime" && r.item.id === hero.id, "rename keeps the id (hash) and returns the new name");
ok(fs.existsSync(path.join(ldir, rel)) && !fs.existsSync(path.join(ldir, "styles", "hero.safetensors")), "file moved on disk, subfolder and extension kept");
ok(fs.existsSync(path.join(ldir, "styles", "Hero Prime.preview.png")) && !fs.existsSync(path.join(ldir, "styles", "hero.preview.png")), "sidecar preview renamed along with it");
const after = L.itemDetail(hero.id).item;
ok(JSON.stringify(after.triggers) === JSON.stringify(before.triggers) && after.triggers.some((t) => t.w === "my hero"), "trigger words kept");
ok(after.categories.includes("Chars") && after.strength === 0.65 && after.clipStrength === 0.7 && after.favorite && after.base === "SDXL", "categories, strengths, favorite and base kept");
ok(JSON.stringify(after.civitai) === JSON.stringify(before.civitai) && after.preview === before.preview, "Civitai info and preview flag kept");
ok(L._data().files[rel]?.hash === hashBefore && !L._data().files[hero.file], "hash cache moved to the new path (no rehash needed)");
ok(L._data().stacks[0].loras[0].name.replace(/\\/g, "/") === "styles/Hero Prime.safetensors", "stack entry follows the new name: " + L._data().stacks[0].loras[0].name);
ok(changes > c0, "onChange fired (imagegen refreshes its LoRA list)");
const saved = JSON.parse(fs.readFileSync(path.join(home, "loras.json"), "utf8"));
ok(saved.files[rel] && !saved.files[hero.file], "rename saved to loras.json");

// extension typed by the user is not doubled
hero = await find("Hero Prime");
const r2 = await L.rename(hero.id, "Hero Two.safetensors");
ok(r2.item.file.endsWith("Hero Two.safetensors") && fs.existsSync(path.join(ldir, "styles", "Hero Two.safetensors")), "typed .safetensors isn't doubled");

// case-only rename
const cm = await find("CaseMe");
await L.rename(cm.id, "caseme");
ok(fs.readdirSync(ldir).includes("caseme.safetensors") && !fs.readdirSync(ldir).includes("CaseMe.safetensors"), "case-only rename works");

// rejections
hero = await find("Hero Two");
const names = () => fs.readdirSync(path.join(ldir, "styles")).sort().join(",");
const snap = names();
for (const bad of ["", "   ", "../outside", "..\\outside", "a/b", "a\\b", "x:y", "q?", "a*b", "a|b", 'q"q', "<x>", ".hidden", "trail.", "con", "LPT1", "x..y"]) {
  const e = await errOf(L.rename(hero.id, bad));
  ok(e && e.status === 400, `rejects ${JSON.stringify(bad)} (${e?.status} ${e?.message || ""})`);
}
ok((await errOf(L.rename(hero.id, "Hero Two")))?.status === 400, "same name rejected");
let e = await errOf(L.rename(hero.id, "OTHER"));
ok(!e, "a name used only in another folder is fine (different folder)");
hero = await find("OTHER");
// move back check: other.safetensors at root still exists
ok(fs.existsSync(path.join(ldir, "other.safetensors")), "root other.safetensors untouched");
e = await errOf(L.rename(hero.id, "other"));
ok(!e, "case-only rename of OTHER to other works");
// collision: rename caseme to other (root)
const cs = await find("caseme");
e = await errOf(L.rename(cs.id, "Other"));
ok(e && e.status === 409 && fs.existsSync(path.join(ldir, "caseme.safetensors")) && fs.existsSync(path.join(ldir, "other.safetensors")), "collision with an existing file rejected, nothing overwritten");
// collision with a non-LoRA file
fs.writeFileSync(path.join(ldir, "notes.safetensors.txt"), "x");
fs.writeFileSync(path.join(ldir, "taken.safetensors.x"), "x");
e = await errOf(L.rename(cs.id, "caseme"));
ok(e && e.status === 400, "same name (exact) rejected");
// missing
e = await errOf(L.rename("f:nope.safetensors", "abc"));
ok(e && e.status === 404, "unknown id → 404");
await L.rescan(true); const gone = (await L.list()).items.find((x) => x.file === "other.safetensors");
fs.unlinkSync(path.join(ldir, "other.safetensors"));
e = await errOf(L.rename(gone.id, "other2"));
ok(e && e.status === 404, "file deleted behind the helper's back → 404 (" + (e?.status) + " " + (e?.message) + ")");
ok(fs.existsSync(outside), "nothing written outside the loras folder");
void snap;

console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
