// v2.3.3: list_loras lists every installed LoRA and searches forgivingly; the LoRA Library search box uses the same search.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as LC from "../agent-server/lora-core.js";
import * as AL from "../agent-server/ailora.js";
import { makeLoras } from "../agent-server/loras.js";

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; console.log("PASS " + m); };
const names = (t) => t.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).split(/ [\["]/)[0]);
const found = (q, lib) => LC.searchLoras(lib, q).items.map((x) => x.item.name);

const lib = [
  { file: "vaporeon_anthro.safetensors", name: "vaporeon_anthro", categories: ["Pokemon_anthro"], base: "SDXL", triggers: [{ w: "vaporeon" }] },
  { file: "chars/anthro_vaporeon_v2.safetensors", name: "anthro_vaporeon_v2", categories: [], base: "", triggers: [] },
  { file: "VaporeonStyle.safetensors", name: "VaporeonStyle", categories: ["Style"], base: "Pony", triggers: [{ w: "vapstyle" }] },
  { file: "pokemon/eeveelutions.safetensors", name: "eeveelutions", categories: [], base: "SDXL", triggers: [{ w: "jolteon" }, { w: "vaporeon" }] },
  { file: "asuka_xl.safetensors", name: "asuka_xl", categories: ["Character"], base: "SDXL", triggers: [{ w: "asuka langley" }], civitai: { name: "Asuka Langley", modelId: 7, tags: ["evangelion"], description: "Neon Genesis pilot in a red plugsuit" } },
  { file: "asuka_pony.safetensors", name: "asuka_pony", categories: ["Character"], base: "Pony", triggers: [{ w: "asuka langley" }], civitai: { name: "Asuka Langley", modelId: 7 } },
  { file: "plain.safetensors", name: "plain", categories: [], base: "", triggers: [] },
  { file: "a/detail_tweaker.safetensors", name: "detail_tweaker", categories: ["Quality"], base: "SD 1.5", triggers: [] },
  { file: "b/detail_tweaker.safetensors", name: "detail_tweaker", categories: ["Quality"], base: "SDXL", triggers: [] },
  { file: "artist/wlop_style.pth", name: "wlop_style", categories: ["Style"], base: "SD 1.5", triggers: [], userAuthor: "Wlop fan" },
];

// ---- listing everything ----
{
  const t = AL.listLorasText(lib, {});
  const got = names(t);
  ok(/^10 LoRAs \(of 10 in the library\)/.test(t) && got.length === 10, "list_loras lists every installed file, one line each", t);
  ok(got.includes("asuka_xl") && got.includes("asuka_pony"), "versions of one character (same Civitai model / trigger) are each listed");
  ok(got.includes("a/detail_tweaker") && got.includes("b/detail_tweaker"), "same file name in two subfolders: both listed, with their folder");
  ok(got.includes("chars/anthro_vaporeon_v2") && got.includes !== 0, "LoRAs in nested subfolders are listed");
  ok(got.includes("plain"), "a LoRA without metadata, category, base or triggers is still listed");
  ok(got.includes("artist/wlop_style"), ".pth LoRAs are listed");
  ok(!/versions, use this one/.test(t), "no '(N versions, use this one)' collapsing");
  const big = Array.from({ length: 350 }, (_, i) => ({ file: `bulk/lora_${i}.safetensors`, name: `lora_${i}` }));
  const b = AL.listLorasText(big, {});
  ok(/^350 LoRAs/.test(b) && names(b).length === 200 && /Showing 1-200 of 350/.test(b) && /next_offset 200/.test(b), "large library: default page is 200 (was 40) and reports the next offset", b.slice(0, 200));
  const b2 = AL.listLorasText(big, { offset: 200 });
  ok(names(b2).length === 150 && /Showing 201-350 of 350/.test(b2) && !/more/.test(b2), "large library: offset reaches the rest");
  const b3 = AL.listLorasText(big, { limit: 500 });
  ok(names(b3).length === 350, "large library: limit up to 500 lists all 350");
  const q = AL.listLorasText(big, { query: "lora" });
  ok(names(q).length === 200, "search results are paged generously too (was 20)");
}

// ---- forgiving search ----
{
  ok(found("vaporeon anthro", lib).slice(0, 2).sort().join() === "anthro_vaporeon_v2,vaporeon_anthro", "multi-word, out of order: 'vaporeon anthro' finds anthro_vaporeon_v2", found("vaporeon anthro", lib));
  ok(found("anthro_vaporeon", lib).includes("vaporeon_anthro"), "separator-insensitive: 'anthro_vaporeon' finds vaporeon_anthro");
  ok(found("vaporeon-style", lib).includes("VaporeonStyle") && found("vaporeon style", lib).includes("VaporeonStyle"), "camelCase: 'vaporeon style' finds VaporeonStyle");
  ok(found("VAPOREON", lib).length >= 3, "case-insensitive");
  ok(found("vaporeons", lib).includes("vaporeon_anthro"), "plural: 'vaporeons' matches vaporeon");
  ok(found("styles", lib).includes("VaporeonStyle") && found("styles", lib).includes("wlop_style"), "plural: 'styles' matches style");
  ok(found("vaperon", lib).includes("vaporeon_anthro"), "light typo: 'vaperon' matches vaporeon");
  ok(found("eeveelutions", lib).includes("eeveelutions") && found("pokemon", lib).includes("eeveelutions"), "folder name is searched: 'pokemon' finds pokemon/eeveelutions");
  ok(found("plugsuit", lib).includes("asuka_xl"), "description is searched");
  ok(found("evangelion", lib).includes("asuka_xl"), "tags are searched");
  ok(found("wlop fan", lib).includes("wlop_style"), "author is searched");
  ok(found("langley", lib).includes("asuka_pony"), "trigger words are searched");
  ok(found("ayanami", [{ file: "rei.safetensors", name: "rei", civitai: { name: "Ayanami Rei" } }]).includes("rei"), "Civitai title is searched");
  const r = LC.searchLoras(lib, "vaporeon anthro");
  ok(r.items[0].item.name === "vaporeon_anthro" && r.mode === "all", "ranking: the exact name/phrase match comes first", r.items.map((x) => x.item.name));
  const p = LC.searchLoras(lib, "asuka plugsuit watercolor");
  ok(p.mode === "partial" && p.items[0].item.name === "asuka_xl", "partial fallback when no LoRA matches every word", p);
  ok(LC.searchLoras(lib, "qqzzxxvv").mode === "none", "nonsense query returns nothing (no garbage)");
  ok(/No LoRA matches every word/.test(AL.listLorasText(lib, { query: "asuka plugsuit watercolor" })), "list_loras says when results are closest matches");
  const t = AL.listLorasText(lib, { query: "anthro vaporeon" });
  ok(/chars\/anthro_vaporeon_v2/.test(t) && /vaporeon_anthro/.test(t) && !/asuka/.test(t), "list_loras query is order- and separator-insensitive", t);
  ok(/VaporeonStyle/.test(AL.listLorasText(lib, { query: "vaperon style" })), "list_loras query tolerates a typo");
}

// ---- forgiving category / base filters ----
{
  ok(/asuka_xl/.test(AL.listLorasText(lib, { category: "characters" })), "category 'characters' matches 'Character'");
  ok(/vaporeon_anthro/.test(AL.listLorasText(lib, { category: "pokemon anthro" })), "category 'pokemon anthro' matches 'Pokemon_anthro'");
  const s = AL.listLorasText(lib, { base: "sdxl" });
  ok(/vaporeon_anthro/.test(s) && /b\/detail_tweaker/.test(s) && !/wlop_style/.test(s), "base 'sdxl' matches SDXL only", s);
  ok(/b\/detail_tweaker/.test(AL.listLorasText(lib, { base_model: "SDXL 1.0" })), "base 'SDXL 1.0' matches SDXL");
  ok(/wlop_style/.test(AL.listLorasText(lib, { base: "sd15" })) && /a\/detail_tweaker/.test(AL.listLorasText(lib, { base: "SD 1.5" })), "base 'sd15' matches SD 1.5");
  ok(names(AL.listLorasText(lib, {})).includes("plain"), "no base filter: unknown-base LoRAs are listed");
}

// ---- folder scan: symlinks, extensions, deep folders ----
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-listloras-"));
  const ld = path.join(tmp, "loras"), ext = path.join(tmp, "elsewhere");
  fs.mkdirSync(ld); fs.mkdirSync(ext);
  const w = (p) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, "x"); };
  w(path.join(ld, "top.safetensors"));
  w(path.join(ld, "old.pth"));
  w(path.join(ld, "d1/d2/d3/d4/d5/d6/d7/deep.safetensors"));
  w(path.join(ext, "linked_file.safetensors"));
  w(path.join(ext, "linkeddir/inside.safetensors"));
  let links = true;
  try { fs.symlinkSync(path.join(ext, "linked_file.safetensors"), path.join(ld, "linked_file.safetensors")); fs.symlinkSync(path.join(ext, "linkeddir"), path.join(ld, "linkeddir"), "dir"); fs.symlinkSync(ld, path.join(ld, "loop"), "dir"); } catch { links = false; }
  const L = makeLoras({ cfg: { loras: { dir: ld } }, save() {}, dir: path.join(tmp, "home"), log: { info() {}, warn() {} }, fetchImpl: async () => ({ ok: true, json: async () => ["top.safetensors", "comfy_extra/only_in_comfy.safetensors", "old.pth"] }) });
  fs.mkdirSync(path.join(tmp, "home"), { recursive: true });
  const items = (await L.list()).items.map((i) => i.file.replace(/\\/g, "/"));
  ok(items.includes("old.pth"), "scan includes .pth LoRAs", items);
  ok(items.some((f) => f.endsWith("d7/deep.safetensors")), "scan finds LoRAs in deeply nested folders", items);
  if (links) {
    ok(items.includes("linked_file.safetensors"), "scan follows a symlinked LoRA file", items);
    ok(items.some((f) => f.replace(/\\/g, "/") === "linkeddir/inside.safetensors"), "scan follows a symlinked subfolder", items);
    ok(items.filter((f) => f.startsWith("loop")).length === 0, "a symlink loop back to the root is not walked again", items);
  }
  const tool = (await L.listForTools()).items.map((i) => i.file);
  ok(tool.includes("comfy_extra/only_in_comfy.safetensors"), "list_loras adds LoRAs that ComfyUI lists but the folder scan didn't find", tool);
  ok(tool.filter((f) => f === "top.safetensors").length === 1 && tool.filter((f) => f.endsWith("old.pth")).length === 1, "ComfyUI names already on disk are not duplicated", tool);
  const txt = AL.listLorasText((await L.listForTools()).items, {});
  ok(/only_in_comfy/.test(txt) && /deep/.test(txt), "list_loras text includes nested and ComfyUI-only LoRAs", txt);
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- UI wiring ----
{
  const lp = fs.readFileSync(new URL("../lorapage.js", import.meta.url), "utf8");
  ok(/core\.searchLoras\(list, q\)/.test(lp), "LoRA Library search box uses the forgiving shared search");
  const lg = fs.readFileSync(new URL("../longchat.js", import.meta.url), "utf8");
  ok(/qs\.set\("list", "1"\)/.test(lg), "browser-tab list_loras without filters asks for the full list, not the grouped catalog");
}
console.log(`\n${n} checks passed`);
