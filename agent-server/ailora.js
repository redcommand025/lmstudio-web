// LoRA handling for the AI image tool (helper 1.6.6). Pure functions, no I/O.
//  - the compact LoRA list the model sees (in the generate_image description): one line per character, variants grouped
//  - resolve what the model chose: no repeated LoRA (same file / hash / name), at most one LoRA per character, and at most
//    one LoRA per character when the workflow already loads one
//  - exactly one trigger word per LoRA in the prompt, never one that is already there
import * as LC from "./lora-core.js";

const stripExt = (s) => String(s || "").replace(/\\/g, "/").replace(/\.(safetensors|ckpt|pt|pth)$/i, "");
export const fileKey = (s) => stripExt(s).toLowerCase();
const baseName = (s) => fileKey(s).split("/").pop();

// ---------- trigger words ----------
// Comparison key: lowercase, letters and digits only ("Pixel-Wiz" = "pixel wiz" = "(pixelwiz:1.2)").
export const trigKey = (w) => String(w || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
// Does the prompt already contain this trigger word? Contiguous prompt words (split on spaces / punctuation, so weight
// syntax like (word:1.2) or [word] is fine) whose letters join to the trigger's letters.
export function promptHasTrigger(prompt, trigger) {
  const want = trigKey(trigger);
  if (!want) return false;
  const toks = String(prompt || "").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  for (let i = 0; i < toks.length; i++) {
    let acc = "";
    for (let j = i; j < toks.length && acc.length < want.length; j++) { acc += toks[j]; if (acc === want) return true; }
  }
  return false;
}
// The LoRA's trigger words, main one first: the ones switched on in the library, then the rest.
export function triggerWords(item) {
  const t = Array.isArray(item?.triggers) ? item.triggers : [];
  const out = [];
  for (const x of [...t.filter((x) => x && x.on !== false), ...t.filter((x) => x && x.on === false)]) {
    const w = String(x.w ?? x ?? "").trim();
    if (w && !out.some((o) => trigKey(o) === trigKey(w))) out.push(w);
  }
  return out;
}

// ---------- characters ----------
// Generic tags that many unrelated LoRAs share: never used to decide that two LoRAs are the same character.
const GENERIC = new Set(("anime,manga,1girl,2girls,3girls,1boy,2boys,girl,girls,boy,solo,multiple girls,multiple boys,masterpiece,best quality,high quality,very aesthetic,absurdres,highres,realistic," +
  "photorealistic,photo,style,artstyle,art style,illustration,detailed,cute,beautiful,background,simple background,white background,looking at viewer,portrait,character,concept,woman,man,female,male," +
  "breasts,large breasts,long hair,short hair,smile,standing,sitting,outdoors,indoors,full body,upper body,score 9,score 8 up,score 7 up,source anime,rating safe,newest,high detail,ultra detailed," +
  "8k,4k,hdr,cinematic,dramatic lighting,sketch,lineart,monochrome,comic,cartoon,pixel art,3d,render,chibi,nsfw,sfw,sexy").split(",").map(trigKey));
const isDistinctive = (w) => { const k = trigKey(w); return k.length >= 4 && !GENERIC.has(k) && !/^\d+$/.test(k); };

// Name without version / epoch / base-model / "lora" bits: "Asuka_XL_v2" and "asuka pony epoch 5" → "asuka".
export function nameKey(name) {
  let s = baseName(name).replace(/[_\-.+()\[\]{}]+/g, " ").toLowerCase();
  s = s.replace(/\b(v|ver|version|epoch|ep|step|steps)\s*\d+(\.\d+)?\b/g, " ")
    .replace(/\b\d{3,}\s*(steps?)?\b/g, " ")
    .replace(/\b(sdxl|sd xl|xl|pony|ponyv6|illustrious|illust|il|noobai|noob|flux|sd ?1 ?5|sd15|sd ?2|sd3|lora|locon|lycoris|final|fix|fixed)\b/g, " ")
    .replace(/\bv\d+\b/g, " ");
  return s.replace(/\s+/g, " ").trim();
}
const modelIdOf = (it) => { const m = it?.civitai?.modelId ?? it?.modelId; return m ? String(m) : ""; };
const catsOf = (it) => (it?.categories || []).map((c) => String(c).toLowerCase());
const isCharacterCat = (it) => catsOf(it).some((c) => /char|oc\b|person|celeb/.test(c));

// Group library items that are versions of the same character. Signals: the same Civitai model (different versions),
// the same distinctive main trigger word, or the same cleaned-up name. Generic trigger words ("anime", "1girl") never
// join two LoRAs. Returns groups: [{ key, label, items: [...] }] in library order.
export function groupCharacters(items) {
  const parent = items.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[Math.max(a, b)] = Math.min(a, b); };
  const byModel = new Map(), byTrig = new Map(), byName = new Map();
  const put = (m, k, i) => { if (!k) return; if (m.has(k)) union(m.get(k), i); else m.set(k, i); };
  items.forEach((it, i) => {
    put(byModel, modelIdOf(it), i);
    const main = triggerWords(it)[0];
    if (main && isDistinctive(main) && (isCharacterCat(it) || !catsOf(it).some((c) => /style|concept|quality|slider/.test(c)))) put(byTrig, trigKey(main), i);
    const nk = nameKey(it.name || it.file);
    if (nk.length >= 3) put(byName, nk, i);
  });
  const groups = new Map();
  items.forEach((it, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(it); });
  return [...groups.values()].map((g) => ({ key: modelIdOf(g[0]) ? "m:" + modelIdOf(g[0]) : "n:" + nameKey(g[0].name || g[0].file), label: displayName(g[0].name || g[0].file), items: g }));
}
function displayName(n) { return stripExt(n).split("/").pop(); }

// How well a LoRA fits the checkpoint: 3 same base, 2 same family, 1 unknown, 0 different family.
export function fitScore(item, ckptBase) {
  const m = LC.baseMatch(item?.base || "", ckptBase || "");
  return m === "ok" ? 3 : m === "soft" ? 2 : m === "bad" ? 0 : 1;
}
// Best variant of a character: fits the checkpoint, then favorite, then the earlier one in `order` (choice order).
function bestOf(cands, ckptBase) {
  return cands.map((c, i) => ({ c, i })).sort((a, b) => fitScore(b.c.item, ckptBase) - fitScore(a.c.item, ckptBase) || (b.c.item?.favorite ? 1 : 0) - (a.c.item?.favorite ? 1 : 0) || a.i - b.i)[0].c;
}

// ---------- resolving the model's choice ----------
// Loose comparison key: lowercase, no extension, no folder, letters and digits only
// ("Asuka XL v2.safetensors" = "asuka-xl_v2" = "<lora:Asuka XL v2:0.8>").
export const looseKey = (s) => stripExt(String(s || "").trim().replace(/^<lora:/i, "").replace(/>$/, "")).split("/").pop().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const civName = (it) => (it?.civitai?.name ? String(it.civitai.name) : "");
const namesOf = (it) => [it.file, it.name, civName(it)].filter(Boolean);
function editDist(a, b) {
  if (a === b) return 0;
  if (!a.length || !b.length) return a.length || b.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
// How close a wanted name is to a library item: 0..1 (1 = same). Used for suggestions and typo matching.
function closeness(want, it) {
  const w = looseKey(want); if (!w) return 0;
  let best = 0;
  const cands = [...namesOf(it).map(looseKey), ...triggerWords(it).map(trigKey), looseKey(nameKey(it.name || it.file))];
  for (const c of cands) {
    if (!c) continue;
    let sc = 1 - editDist(w, c) / Math.max(w.length, c.length);
    if (c.includes(w) || w.includes(c)) sc = Math.max(sc, 0.6 + 0.3 * Math.min(w.length, c.length) / Math.max(w.length, c.length));
    best = Math.max(best, sc);
  }
  // word overlap ("asuka plugsuit" vs "asuka_xl_v2" + trigger "red plugsuit")
  const wt = new Set(String(want).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
  const it2 = new Set([...namesOf(it), ...triggerWords(it)].join(" ").toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
  if (wt.size) { let hit = 0; for (const t of wt) if (it2.has(t) || [...it2].some((x) => t.length >= 4 && x.startsWith(t))) hit++; best = Math.max(best, 0.5 * hit / wt.size + (hit === wt.size ? 0.2 : 0)); }
  return best;
}
// Library items closest to a name the model used, best first.
export function suggestLoras(lib, want, n = 5) {
  return lib.map((it) => ({ it, sc: closeness(want, it) })).filter((x) => x.sc >= 0.45).sort((a, b) => b.sc - a.sc).slice(0, n);
}
// Find the library item for a name the model used. Exact (file / name / Civitai name) first, then loose spelling,
// then the character name without version bits, then trigger words, then a close typo when it is clearly one LoRA.
// → { item, how } | { ambiguous: [items] } | null
function findItem(lib, name, ckptBase = "") {
  const key = fileKey(name), tail = key.split("/").pop();
  const ex = lib.find((i) => fileKey(i.file) === key) || lib.find((i) => fileKey(i.name) === tail || baseName(i.file) === tail)
    || lib.find((i) => i.civitai?.name && String(i.civitai.name).toLowerCase() === key) || null;
  if (ex) return { item: ex, how: "exact" };
  const lk = looseKey(name);
  if (!lk) return null;
  const pick = (cands, how) => {
    const uniq = [...new Set(cands)];
    if (!uniq.length) return null;
    if (uniq.length === 1) return { item: uniq[0], how };
    // several files: fine when they are versions of one character (the caller keeps the one that fits)
    const gs = groupCharacters(lib);
    const g = gs.find((x) => x.items.includes(uniq[0]));
    if (g && uniq.every((u) => g.items.includes(u))) return { item: bestOf(uniq.map((item) => ({ item })), ckptBase).item, how };
    return { ambiguous: uniq };
  };
  let r = pick(lib.filter((i) => namesOf(i).some((n) => looseKey(n) === lk)), "loose");
  if (r) return r;
  const nk = nameKey(name);
  if (nk.length >= 3) { r = pick(lib.filter((i) => nameKey(i.name || i.file) === nk || (civName(i) && nameKey(civName(i)) === nk)), "character"); if (r) return r; }
  r = pick(lib.filter((i) => triggerWords(i).some((t) => trigKey(t) === trigKey(name) && isDistinctive(t))), "trigger");
  if (r) return r;
  if (lk.length >= 4) {
    const near = lib.map((it) => ({ it, sc: closeness(name, it) })).filter((x) => x.sc >= 0.8).sort((a, b) => b.sc - a.sc);
    if (near.length && (near.length === 1 || near[0].sc - near[1].sc >= 0.08)) return { item: near[0].it, how: "typo" };
    if (near.length > 1) { r = pick(near.filter((x) => near[0].sc - x.sc < 0.08).map((x) => x.it), "typo"); if (r && r.item) return r; if (r) return r; }
  }
  return null;
}
const idOf = (it) => it?.hash || it?.id || "";

// wanted: [{ name, strength?, trigger? }] as the model sent it. known: ComfyUI's LoRA file names. existing: LoRA files the
// workflow already loads. → { list: [{ name (ComfyUI file), strength, clipStrength? }], used: [{ name, trigger, added, strength }],
// collapsed: [{ character, kept, dropped: [] }], missing: [] }
export function resolveChoice({ wanted = [], lib = [], known = [], existing = [], ckptBase = "" }) {
  const groups = groupCharacters(lib);
  const groupOf = new Map();
  for (const g of groups) for (const it of g.items) groupOf.set(it, g);
  const missing = [], chosen = [], matched = [], ambiguous = [];
  const seenFiles = new Set(), seenIds = new Set(), seenNames = new Set();
  for (const w of wanted) {
    const f = findItem(lib, w.name, ckptBase);
    if (f?.ambiguous) { ambiguous.push({ want: w.name, options: f.ambiguous.map((i) => displayName(i.name || i.file)) }); missing.push(w.name); continue; }
    const item = f?.item || null;
    const cand = item ? fileKey(item.file) : fileKey(w.name);
    let file = known.find((n) => fileKey(n) === cand) || known.find((n) => baseName(n) === cand.split("/").pop());
    // Not in the library: still accept a ComfyUI LoRA file whose name matches loosely.
    if (!file && !item) {
      const lk = looseKey(w.name), nk = looseKey(nameKey(w.name));
      if (lk) file = known.find((n) => looseKey(n) === lk);
      // "detail tweaker" → detail_tweaker_xl: a unique file whose name starts with it (version / base bits ignored)
      if (!file && nk.length >= 4) { const pre = known.filter((n) => looseKey(n).startsWith(lk) || (looseKey(nameKey(n)) && looseKey(nameKey(n)) === nk)); if (pre.length === 1) file = pre[0]; }
    }
    if (!file) { missing.push(w.name); continue; }
    if (item && f.how !== "exact" && looseKey(w.name) !== looseKey(file)) matched.push({ want: w.name, name: displayName(file) });
    const ids = [fileKey(file), item && idOf(item), baseName(file)].filter(Boolean);
    const dup = seenFiles.has(fileKey(file)) || (item && idOf(item) && seenIds.has(idOf(item))) || seenNames.has(baseName(file));
    if (dup) { chosen.push({ dupOf: true, file, item, w }); continue; }
    seenFiles.add(fileKey(file)); if (item && idOf(item)) seenIds.add(idOf(item)); seenNames.add(baseName(file));
    chosen.push({ file, item, w });
  }
  // Same-file duplicates: drop, keep the first strength.
  const uniq = chosen.filter((c) => !c.dupOf);
  const collapsed = [];
  // Against LoRAs the workflow already loads (same file or same character).
  const exItems = existing.map((f) => ({ file: f, item: findItem(lib, f)?.item || null }));
  const kept = [], inWorkflow = [];
  for (const c of uniq) {
    const g = c.item ? groupOf.get(c.item) : null;
    const ex = exItems.find((e) => fileKey(e.file) === fileKey(c.file) || (g && e.item && groupOf.get(e.item) === g));
    if (ex) {
      collapsed.push({ character: g && g.items.length > 1 ? g.label : displayName(c.file), kept: displayName(ex.file) + " (already in the workflow)", dropped: [displayName(c.file)], workflow: true });
      // Still one trigger word for it (the workflow's LoRA is loaded).
      const words = triggerWords(ex.item || c.item);
      const want = c.w.trigger != null ? String(c.w.trigger).trim() : "";
      const valid = want && words.find((t) => trigKey(t) === trigKey(want));
      inWorkflow.push({ name: displayName(ex.file), trigger: valid || words[0] || "", choseInvalid: !!(want && !valid), inWorkflow: true });
      continue;
    }
    kept.push({ ...c, g });
  }
  // Same character among the chosen ones: keep the variant that fits the checkpoint, then favorites, then the first chosen.
  const out = [], byGroup = new Map();
  for (const c of kept) {
    if (!c.g || c.g.items.length < 2) { out.push(c); continue; }
    if (!byGroup.has(c.g)) { byGroup.set(c.g, []); out.push(c.g); }
    byGroup.get(c.g).push(c);
  }
  const final = out.map((x) => {
    if (!byGroup.has(x)) return x;
    const cands = byGroup.get(x);
    const best = cands.length > 1 ? bestOf(cands, ckptBase) : cands[0];
    if (cands.length > 1) collapsed.push({ character: x.label, kept: displayName(best.file), dropped: cands.filter((c) => c !== best).map((c) => displayName(c.file)) });
    // The trigger choice follows what the model said for the kept variant, else for any variant of that character.
    const trig = best.w.trigger ?? cands.map((c) => c.w.trigger).find((t) => t != null);
    return { ...best, w: { ...best.w, trigger: trig, strength: cands[0].w.strength } };
  });
  const list = [], used = [];
  for (const c of final) {
    const s = Number(c.w.strength); const strength = Number.isFinite(s) ? Math.max(-4, Math.min(4, s)) : Number(c.item?.strength ?? 1);
    const clip = Number.isFinite(s) ? strength : Number(c.item?.clipStrength ?? strength);
    list.push({ name: c.file, strength, ...(clip !== strength ? { clipStrength: clip } : {}) });
    const words = triggerWords(c.item);
    const want = c.w.trigger != null ? String(c.w.trigger).trim() : "";
    const valid = want && words.find((t) => trigKey(t) === trigKey(want));
    used.push({ name: displayName(c.file), trigger: valid || words[0] || "", choseInvalid: !!(want && !valid), strength });
  }
  // Base-model fit: tell the model when a LoRA was made for a different kind of checkpoint.
  for (const u of used) { const it = lib.find((i) => displayName(i.file || i.name) === u.name); if (it && ckptBase && fitScore(it, ckptBase) === 0) u.mismatch = "made for " + it.base + ", checkpoint is " + ckptBase; }
  return { list, used: [...used, ...inWorkflow], collapsed, missing, matched, ambiguous };
}

// Put exactly one trigger word per used LoRA into the prompt (in front), skipping ones already in it. → { prompt, used }
export function addOneTrigger(prompt, used) {
  let text = String(prompt || "");
  const add = [];
  for (const u of used) {
    if (!u.trigger) { u.added = false; u.why = "no trigger word"; continue; }
    if (promptHasTrigger(text, u.trigger) || add.some((a) => trigKey(a) === trigKey(u.trigger))) { u.added = false; u.why = "already in the prompt"; continue; }
    add.push(u.trigger); u.added = true;
  }
  if (add.length) text = text.trim() ? `${add.join(", ")}, ${text}` : add.join(", ");
  return { prompt: text, used };
}

// The short note for the model: which LoRAs were used, the trigger word for each, and collapsed characters.
export function loraNote(used, collapsed, matched = []) {
  const parts = [];
  if (matched.length) parts.push("Matched: " + matched.map((m) => '"' + m.want + '" → ' + m.name).join("; ") + ".");
  const mm = used.filter((u) => u.mismatch);
  if (mm.length) parts.push("Base model differs: " + mm.map((u) => u.name + " (" + u.mismatch + ")").join("; ") + "; it may look weak or odd. list_loras shows which LoRAs fit.");
  if (used.length) parts.push("LoRAs used: " + used.map((u) => `${u.name}${u.trigger ? ` (trigger "${u.trigger}"${u.added ? " added" : `, ${u.why}`}${u.choseInvalid ? "; your trigger choice wasn't one of its trigger words" : ""})` : ""}`).join("; ") + ".");
  if (collapsed.length) parts.push("Same character, only one LoRA kept: " + collapsed.map((c) => `${c.dropped.join(", ")} → ${c.kept}`).join("; ") + ".");
  return parts.join(" ");
}

// ---------- the list the model sees ----------
// Compact, capped. One entry per character (variants grouped). Compatible LoRAs first. → text ("" when no LoRAs)
export function catalogText(lib, { ckptBase = "", maxChars = 140000000 } = {}) {
  if (!lib.length) return "";
  const groups = groupCharacters(lib).map((g) => ({ ...g, rep: g.items.length > 1 ? bestOf(g.items.map((item) => ({ item })), ckptBase).item : g.items[0] }));
  groups.sort((a, b) => fitScore(b.rep, ckptBase) - fitScore(a.rep, ckptBase) || (b.rep.favorite ? 1 : 0) - (a.rep.favorite ? 1 : 0));
  const head = `LoRAs in the user's library${ckptBase ? ` (checkpoint: ${ckptBase}; fitting ones first)` : ""}. Pick LoRAs whose trigger words match what is wanted; one LoRA per character. Format: name [category · base] triggers. `;
  const lines = []; let len = head.length, skipped = 0;
  for (const g of groups) {
    const it = g.rep;
    const cat = (it.categories || [])[0] || "";
    const meta = [cat, it.base || ""].filter(Boolean).join(" · ");
    const tw = triggerWords(it).slice(0, 3);
    const line = `${displayName(it.name || it.file)}${meta ? ` [${meta}]` : ""}${tw.length ? ` triggers: ${tw.join(", ")}` : ""}${g.items.length > 1 ? ` (${g.items.length} versions, use this one)` : ""}`;
    if (len + line.length + 3 > maxChars) { skipped++; continue; }
    lines.push(line); len += line.length + 3;
  }
  return head + lines.join("; ") + (skipped ? `; …and ${skipped} more` : "") + ".";
}

// ---------- list_loras (1.7.35, rewritten 2.3.3) ----------
// One line per installed LoRA file (every version, every subfolder), with the exact name to pass to generate_image,
// category, base model and how it fits the checkpoint, the saved strength, and trigger words.
// 2.3.3: no grouping (versions used to be collapsed into one line, which hid files), generous paging, and a forgiving,
// relevance-ranked search shared with the LoRA Library search box (lora-core.js).
const fitWord = (it, ckptBase) => { if (!ckptBase || !it.base) return ""; const f = fitScore(it, ckptBase); return f === 3 ? "fits" : f === 2 ? "same family" : f === 0 ? "other base" : ""; };
const strengthText = (it) => { const s = Number(it.strength ?? 1), c = Number(it.clipStrength ?? s); return (s !== 1 || c !== s) ? " · strength " + s + (c !== s ? " (clip " + c + ")" : "") : ""; };
const relNoExt = (f) => String(f || "").replace(/\\/g, "/").replace(/\.(safetensors|ckpt|pt|pth|bin|sft|pkl)$/i, "");
// The name the model should use: the file name, or the folder/file path when the same file name exists in two folders.
export function listName(it, lib = []) {
  const rel = relNoExt(it.file || it.name);
  const base = rel.split("/").pop();
  const dup = rel.includes("/") || lib.some((o) => o !== it && relNoExt(o.file || o.name).split("/").pop().toLowerCase() === base.toLowerCase() && relNoExt(o.file || o.name).toLowerCase() !== rel.toLowerCase());
  return dup && rel ? rel : (base || displayName(it.name || it.file));
}
function itemLine(it, lib, ckptBase) {
  const fit = fitWord(it, ckptBase);
  const meta = [(it.categories || []).slice(0, 2).join("/"), it.base || "", fit].filter(Boolean).join(" · ");
  const tw = triggerWords(it).slice(0, 4);
  const nm = listName(it, lib);
  const civ = civName(it) && looseKey(civName(it)) !== looseKey(nm.split("/").pop()) ? ' "' + String(civName(it)).slice(0, 60) + '"' : "";
  return "- " + nm + civ + (meta ? " [" + meta + "]" : "") + strengthText(it) + (tw.length ? " · triggers: " + tw.join(", ") : "");
}
const intArg = (v, d) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n > 0 ? n : d; };
const plural = (n, w) => n + " " + w + (n === 1 ? "" : "s");
export const LIST_PAGE_DEFAULT = 200, LIST_PAGE_MAX = 500;
// args: { query?, category?, base?, limit?, offset? } as the model sent them (strings are fine).
// libKnown: false when the library couldn't be read. → text for the model
export function listLorasText(lib, args = {}, { ckptBase = "", libKnown = true, maxChars = 16000 } = {}) {
  args = args && typeof args === "object" ? args : typeof args === "string" ? { query: args } : {};
  const str = (v) => (v == null ? "" : Array.isArray(v) ? v.join(" ") : String(v)).trim().slice(0, 120);
  const query = str(args.query ?? args.q ?? args.search ?? args.name ?? args.character);
  const category = str(args.category ?? args.categories ?? args.type);
  const base = str(args.base ?? args.base_model ?? args.baseModel);
  if (!libKnown) return "The LoRA library couldn't be read right now. You can still call generate_image; leave out loras unless the user named one.";
  lib = (Array.isArray(lib) ? lib : []).filter((it) => it && (it.file || it.name));
  if (!lib.length) return "The user's LoRA library is empty. Call generate_image without loras.";
  const total = lib.length;
  const cats = [...new Set(lib.flatMap((i) => i.categories || []))];
  let pool = lib;
  if (category) pool = pool.filter((i) => LC.categoryMatches(i.categories || [], category));
  if (base) {
    const m = pool.map((i) => ({ i, m: LC.baseMatches(i.base || "", base) }));
    const ok = m.filter((x) => x.m === "ok");
    pool = (ok.length ? ok : m.filter((x) => x.m === "soft")).map((x) => x.i);
  }
  const filters = [query ? 'matching "' + query + '"' : "", category ? 'in category "' + category + '"' : "", base ? 'for base "' + base + '"' : ""].filter(Boolean).join(" ");
  let scored, mode = "";
  if (query) {
    const r = LC.searchLoras(pool, query);
    mode = r.mode;
    scored = r.items.map((x) => ({ it: x.item, sc: x.score }));
    if (!scored.length) {
      const near = [...pool].sort((a, b) => fitScore(b, ckptBase) - fitScore(a, ckptBase)).slice(0, 8).map((it) => listName(it, lib));
      return "No LoRA " + (filters || "matches") + (filters ? " was found" : "") + ". The library has " + plural(total, "LoRA") + (cats.length ? " (categories: " + cats.join(", ") + ")" : "") + "."
        + (near.length ? " Some names in the library: " + near.join(", ") + (pool.length > near.length ? ", …" : "") + "." : "") + " Call list_loras with no query to see them all, or call generate_image without this LoRA.";
    }
  } else {
    scored = pool.map((it) => ({ it, sc: 0 })).sort((a, b) => fitScore(b.it, ckptBase) - fitScore(a.it, ckptBase) || (b.it.favorite ? 1 : 0) - (a.it.favorite ? 1 : 0));
  }
  const n = scored.length;
  if (!n) return "No LoRA " + filters + ". The library has " + plural(total, "LoRA") + (cats.length ? " (categories: " + cats.join(", ") + ")" : "") + ". Call list_loras with no filter to see them all.";
  const limit = Math.min(LIST_PAGE_MAX, intArg(args.limit, LIST_PAGE_DEFAULT));
  const offset = Math.max(0, Math.floor(Number(args.offset)) || 0);
  if (offset >= n) return "offset " + offset + " is past the end: " + plural(n, "LoRA") + " match. Use a smaller offset.";
  const lines = []; let len = 0, shown = 0;
  for (const { it } of scored.slice(offset, offset + limit)) {
    const line = itemLine(it, lib, ckptBase);
    if (len + line.length > maxChars && shown) break;
    lines.push(line); len += line.length + 1; shown++;
  }
  const end = offset + shown;
  const head = plural(n, "LoRA") + (filters ? " " + filters : "") + " (of " + total + " in the library)" + (ckptBase ? "; checkpoint base: " + ckptBase + (query ? "" : ", fitting ones first") : "") + "."
    + (mode === "partial" ? " No LoRA matches every word, so these are the closest matches." : "")
    + (query && mode === "all" ? " Best matches first." : "")
    + (offset || end < n ? " Showing " + (offset + 1) + "-" + end + " of " + n + "." : "")
    + " Use the name at the start of a line in generate_image loras (trigger words are added automatically).";
  const tail = [];
  if (end < n) tail.push((n - end) + " more (has_more, next_offset " + end + "): call list_loras again with offset " + end + (limit !== LIST_PAGE_DEFAULT ? " and limit " + limit : "") + (query ? ' and query "' + query + '"' : "") + (category ? ' and category "' + category + '"' : "") + (base ? ' and base "' + base + '"' : "") + ", or narrow it with query / category.");
  if (!query && !category && cats.length && n > 8) tail.push("Categories: " + cats.join(", ") + ".");
  return [head, ...lines, ...tail].join("\n");
}
