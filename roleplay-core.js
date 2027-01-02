// LMStudio-Web Roleplay Core (v2.6.0) — pure JS, zero dependencies, shared by browser, rig helper & tests.
// Covers: Character Card V2/V3 PNG+JSON+TavernAI/Pygmalion, Macros, World Info/Lorebooks,
// Group Turn Order, Prompt/Template Builder, Sampler Presets, Swipes/Branching, Summaries, JSONL, Slash Commands.

export const estTokens = (s) => Math.max(0, Math.ceil(String(s ?? "").length / 4));

// =============================================================================
// 1. PNG tEXt Chunk Codec (for Character Card V2/V3 PNG import & export)
// =============================================================================
const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function readU32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
function writeU32(b, o, v) { b[o] = (v >>> 24) & 0xff; b[o + 1] = (v >>> 16) & 0xff; b[o + 2] = (v >>> 8) & 0xff; b[o + 3] = v & 0xff; }

export function isPng(bytes) {
  if (!bytes || bytes.length < 8) return false;
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) return false;
  return true;
}

function bytesToUtf8(b) { return new TextDecoder("utf-8", { fatal: false }).decode(b); }
function utf8ToBytes(s) { return new TextEncoder().encode(String(s ?? "")); }

function utf8ToBase64(str) {
  const bytes = utf8ToBytes(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToUtf8(b64) {
  const clean = String(b64 || "").replace(/\s+/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytesToUtf8(bytes);
}

export function parsePngTextChunks(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!isPng(u8)) throw new Error("Not a valid PNG file");
  const chunks = {};
  let off = 8;
  while (off + 12 <= u8.length) {
    const len = readU32(u8, off);
    const type = String.fromCharCode(u8[off + 4], u8[off + 5], u8[off + 6], u8[off + 7]);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > u8.length) break;
    if (type === "tEXt") {
      let sep = dataStart;
      while (sep < dataEnd && u8[sep] !== 0) sep++;
      if (sep < dataEnd) {
        const key = bytesToUtf8(u8.subarray(dataStart, sep)).toLowerCase();
        const val = bytesToUtf8(u8.subarray(sep + 1, dataEnd));
        chunks[key] = val;
      }
    }
    off = dataEnd + 4;
    if (type === "IEND") break;
  }
  return chunks;
}

export function writePngTextChunks(bytes, textMap) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!isPng(u8)) throw new Error("Not a valid PNG file");
  const replaceKeys = new Set(Object.keys(textMap).map((k) => k.toLowerCase()));
  const kept = [u8.subarray(0, 8)];
  let off = 8;
  let iend = null;
  while (off + 12 <= u8.length) {
    const len = readU32(u8, off);
    const type = String.fromCharCode(u8[off + 4], u8[off + 5], u8[off + 6], u8[off + 7]);
    const total = 12 + len;
    if (off + total > u8.length) break;
    const slice = u8.subarray(off, off + total);
    if (type === "IEND") { iend = slice; break; }
    if (type === "tEXt") {
      let sep = off + 8;
      while (sep < off + 8 + len && u8[sep] !== 0) sep++;
      const key = bytesToUtf8(u8.subarray(off + 8, sep)).toLowerCase();
      if (!replaceKeys.has(key)) kept.push(slice);
    } else {
      kept.push(slice);
    }
    off += total;
  }
  for (const [k, v] of Object.entries(textMap)) {
    const kb = utf8ToBytes(k);
    const vb = utf8ToBytes(v);
    const dataLen = kb.length + 1 + vb.length;
    const chunk = new Uint8Array(12 + dataLen);
    writeU32(chunk, 0, dataLen);
    chunk[4] = 0x74; chunk[5] = 0x45; chunk[6] = 0x58; chunk[7] = 0x74;
    chunk.set(kb, 8);
    chunk[8 + kb.length] = 0;
    chunk.set(vb, 8 + kb.length + 1);
    const c = crc32(chunk, 4, 8 + dataLen);
    writeU32(chunk, 8 + dataLen, c);
    kept.push(chunk);
  }
  if (iend) kept.push(iend);
  else kept.push(new Uint8Array([0, 0, 0, 0, 73, 69, 78, 68, 0xae, 0x42, 0x60, 0x82]));
  const totalLen = kept.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const a of kept) { out.set(a, pos); pos += a.length; }
  return out;
}

export const DEFAULT_PNG_1X1 = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
  0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 144, 119, 83, 222,
  0, 0, 0, 12, 73, 68, 65, 84, 8, 215, 99, 104, 104, 104, 0, 0, 0, 42, 0, 19, 80, 200, 187, 15,
  0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

// =============================================================================
// 2. Character Card V2 / V3 / TavernAI / Pygmalion Import & Export
// =============================================================================
const LOGIC_FROM_NUM = { 0: "AND_ANY", 1: "NOT_ALL", 2: "NOT_ANY", 3: "AND_ALL" };
const LOGIC_TO_NUM = { AND_ANY: 0, NOT_ALL: 1, NOT_ANY: 2, AND_ALL: 3 };
const POS_FROM_ST = {
  0: "before_char", 1: "after_char", 2: "an_top", 3: "an_bottom", 4: "at_depth",
  5: "before_examples", 6: "after_examples",
  before_char: "before_char", after_char: "after_char",
  before_examples: "before_examples", after_examples: "after_examples",
  an_top: "an_top", an_bottom: "an_bottom", at_depth: "at_depth",
};
const POS_TO_ST = {
  before_char: 0, after_char: 1, an_top: 2, an_bottom: 3, at_depth: 4,
  before_examples: 5, after_examples: 6,
};
const ROLE_FROM_ST = { 0: "system", 1: "user", 2: "assistant", system: "system", user: "user", assistant: "assistant" };
const ROLE_TO_ST = { system: 0, user: 1, assistant: 2 };

export function normalizeCharacter(raw = {}) {
  const talk = Number(raw.talkativeness);
  const dp = raw.depth_prompt && typeof raw.depth_prompt === "object"
    ? { prompt: String(raw.depth_prompt.prompt || ""), depth: Number.isFinite(Number(raw.depth_prompt.depth)) ? Number(raw.depth_prompt.depth) : 4, role: ROLE_FROM_ST[raw.depth_prompt.role] || "system" }
    : { prompt: "", depth: 4, role: "system" };
  return {
    id: raw.id || null,
    name: String(raw.name || "Unnamed").trim() || "Unnamed",
    avatar: String(raw.avatar || ""),
    description: String(raw.description || ""),
    personality: String(raw.personality || ""),
    scenario: String(raw.scenario || ""),
    first_mes: String(raw.first_mes || ""),
    alternate_greetings: Array.isArray(raw.alternate_greetings) ? raw.alternate_greetings.map((g) => String(g ?? "")).filter((g) => g.length > 0) : [],
    mes_example: String(raw.mes_example || ""),
    system_prompt: String(raw.system_prompt || ""),
    post_history_instructions: String(raw.post_history_instructions || ""),
    creator_notes: String(raw.creator_notes || ""),
    tags: Array.isArray(raw.tags) ? raw.tags.map((t) => String(t).trim()).filter(Boolean) : [],
    depth_prompt: dp,
    talkativeness: Number.isFinite(talk) ? Math.max(0, Math.min(1, talk)) : 0.5,
    favorite: !!raw.favorite,
    embedded_lorebook_id: raw.embedded_lorebook_id || null,
    card_meta: raw.card_meta && typeof raw.card_meta === "object" ? raw.card_meta : {},
    sealed: !!raw.sealed,
  };
}

export function normalizeLorebookEntry(e = {}, idx = 0) {
  const ext = e.extensions && typeof e.extensions === "object" ? e.extensions : {};
  const keys = Array.isArray(e.keys) ? e.keys : Array.isArray(e.key) ? e.key : typeof e.keys === "string" ? e.keys.split(",") : [];
  const sec = Array.isArray(e.secondary_keys) ? e.secondary_keys : Array.isArray(e.secondaryKeys) ? e.secondaryKeys : Array.isArray(e.keysecondary) ? e.keysecondary : typeof e.secondary_keys === "string" ? e.secondary_keys.split(",") : [];
  const logicRaw = e.selective_logic ?? e.selectiveLogic ?? ext.selectiveLogic ?? "AND_ANY";
  const logic = LOGIC_FROM_NUM[logicRaw] || (["AND_ANY", "AND_ALL", "NOT_ANY", "NOT_ALL"].includes(String(logicRaw).toUpperCase()) ? String(logicRaw).toUpperCase() : "AND_ANY");
  const posRaw = ext.position ?? e.position ?? "before_char";
  const pos = POS_FROM_ST[posRaw] || "before_char";
  const roleRaw = ext.role ?? e.role ?? "system";
  const role = ROLE_FROM_ST[roleRaw] || "system";
  const prob = Number(e.probability ?? ext.probability ?? 100);
  const enabled = e.enabled !== undefined ? !!e.enabled : e.disable !== undefined ? !e.disable : true;
  return {
    id: e.id || null,
    uid: Number.isFinite(Number(e.uid ?? e.id)) ? Number(e.uid ?? e.id) : idx,
    comment: String(e.comment || e.name || ""),
    keys: keys.map((k) => String(k).trim()).filter(Boolean),
    secondary_keys: sec.map((k) => String(k).trim()).filter(Boolean),
    selective: !!(e.selective ?? (sec.length > 0)),
    selective_logic: logic,
    regex: !!(e.regex ?? e.use_regex ?? ext.use_regex),
    case_sensitive: e.case_sensitive ?? e.caseSensitive ?? ext.case_sensitive ?? null,
    match_whole_words: e.match_whole_words ?? e.matchWholeWords ?? ext.match_whole_words ?? null,
    constant: !!e.constant,
    enabled,
    probability: Number.isFinite(prob) ? Math.max(0, Math.min(100, Math.round(prob))) : 100,
    use_probability: e.use_probability ?? e.useProbability ?? ext.useProbability ?? true,
    insertion_order: Number.isFinite(Number(e.insertion_order ?? e.order)) ? Number(e.insertion_order ?? e.order) : 100,
    position: pos,
    depth: Number.isFinite(Number(e.depth ?? ext.depth)) ? Number(e.depth ?? ext.depth) : 4,
    role,
    scan_depth: (e.scan_depth ?? e.scanDepth ?? ext.scan_depth) != null ? Number(e.scan_depth ?? e.scanDepth ?? ext.scan_depth) : null,
    prevent_recursion: !!(e.prevent_recursion ?? e.preventRecursion ?? ext.prevent_recursion),
    exclude_recursion: !!(e.exclude_recursion ?? e.excludeRecursion ?? ext.exclude_recursion),
    delay_until_recursion: !!(e.delay_until_recursion ?? e.delayUntilRecursion ?? ext.delay_until_recursion),
    grp: String(e.grp ?? e.group ?? ext.group ?? "").trim(),
    group_weight: Number.isFinite(Number(e.group_weight ?? e.groupWeight ?? ext.group_weight)) ? Number(e.group_weight ?? e.groupWeight ?? ext.group_weight) : 100,
    group_override: !!(e.group_override ?? e.groupOverride ?? ext.group_override),
    sticky: Math.max(0, Math.round(Number(e.sticky ?? ext.sticky ?? 0) || 0)),
    cooldown: Math.max(0, Math.round(Number(e.cooldown ?? ext.cooldown ?? 0) || 0)),
    delay: Math.max(0, Math.round(Number(e.delay ?? ext.delay ?? 0) || 0)),
    content: String(e.content ?? ""),
  };
}

export function importLorebookJson(raw, fallbackName = "Imported Lorebook") {
  const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!obj || typeof obj !== "object") throw new Error("Invalid lorebook JSON");
  let entriesArr = [];
  if (Array.isArray(obj.entries)) entriesArr = obj.entries;
  else if (obj.entries && typeof obj.entries === "object") entriesArr = Object.values(obj.entries);
  else if (Array.isArray(obj)) entriesArr = obj;
  return {
    name: String(obj.name || fallbackName),
    description: String(obj.description || ""),
    scan_depth: Number.isFinite(Number(obj.scan_depth)) ? Number(obj.scan_depth) : 4,
    token_budget: Number.isFinite(Number(obj.token_budget)) ? Number(obj.token_budget) : 1024,
    recursive: obj.recursive_scanning !== undefined ? !!obj.recursive_scanning : (obj.recursive !== undefined ? !!obj.recursive : true),
    max_recursion: Number.isFinite(Number(obj.max_recursion)) ? Number(obj.max_recursion) : 5,
    case_sensitive: !!obj.case_sensitive,
    match_whole_words: !!obj.match_whole_words,
    enabled: obj.enabled !== undefined ? !!obj.enabled : true,
    entries: entriesArr.map((e, i) => normalizeLorebookEntry(e, i)),
  };
}

export function exportLorebookJson(book, entries = [], { format = "sillytavern" } = {}) {
  const list = entries.map((e, i) => normalizeLorebookEntry(e, i));
  if (format === "character_book") {
    return {
      name: book?.name || "Character Lorebook",
      description: book?.description || "",
      scan_depth: book?.scan_depth ?? 4,
      token_budget: book?.token_budget ?? 1024,
      recursive_scanning: book?.recursive !== false,
      extensions: {},
      entries: list.map((e, i) => ({
        id: i, keys: e.keys, secondary_keys: e.secondary_keys, comment: e.comment, content: e.content,
        constant: e.constant, selective: e.selective, insertion_order: e.insertion_order, enabled: e.enabled,
        position: e.position === "after_char" ? "after_char" : "before_char", use_regex: e.regex,
        extensions: {
          position: POS_TO_ST[e.position] ?? 0, exclude_recursion: e.exclude_recursion, prevent_recursion: e.prevent_recursion,
          delay_until_recursion: e.delay_until_recursion, probability: e.probability, useProbability: e.use_probability,
          depth: e.depth, selectiveLogic: LOGIC_TO_NUM[e.selective_logic] ?? 0, group: e.grp, group_override: e.group_override,
          group_weight: e.group_weight, scan_depth: e.scan_depth, case_sensitive: e.case_sensitive,
          match_whole_words: e.match_whole_words, role: ROLE_TO_ST[e.role] ?? 0, sticky: e.sticky, cooldown: e.cooldown, delay: e.delay,
        },
      })),
    };
  }
  const objEntries = {};
  list.forEach((e, i) => {
    const uid = Number.isFinite(e.uid) ? e.uid : i;
    objEntries[String(uid)] = {
      uid, key: e.keys, keysecondary: e.secondary_keys, comment: e.comment, content: e.content,
      constant: e.constant, selective: e.selective, selectiveLogic: LOGIC_TO_NUM[e.selective_logic] ?? 0,
      order: e.insertion_order, position: POS_TO_ST[e.position] ?? 0, disable: !e.enabled,
      excludeRecursion: e.exclude_recursion, preventRecursion: e.prevent_recursion, delayUntilRecursion: e.delay_until_recursion,
      probability: e.probability, useProbability: e.use_probability, depth: e.depth, group: e.grp,
      groupOverride: e.group_override, groupWeight: e.group_weight, scanDepth: e.scan_depth,
      caseSensitive: e.case_sensitive, matchWholeWords: e.match_whole_words, role: ROLE_TO_ST[e.role] ?? 0,
      sticky: e.sticky, cooldown: e.cooldown, delay: e.delay, use_regex: e.regex,
    };
  });
  return {
    name: book?.name || "Lorebook", description: book?.description || "",
    scan_depth: book?.scan_depth ?? 4, token_budget: book?.token_budget ?? 1024,
    recursive_scanning: book?.recursive !== false, entries: objEntries,
  };
}

export function importCharacterCardJson(raw) {
  const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!obj || typeof obj !== "object") throw new Error("Invalid character card JSON");
  let d = obj;
  let spec = "v1";
  if ((obj.spec === "chara_card_v3" || obj.spec === "chara_card_v2") && obj.data && typeof obj.data === "object") {
    d = obj.data; spec = obj.spec;
  } else if (obj.data && typeof obj.data === "object" && obj.data.name) {
    d = obj.data; spec = obj.spec || "chara_card_v2";
  }
  const name = d.name ?? d.char_name ?? obj.name ?? obj.char_name ?? "Unnamed";
  const description = d.description ?? d.char_persona ?? obj.description ?? obj.char_persona ?? "";
  const personality = d.personality ?? obj.personality ?? "";
  const scenario = d.scenario ?? d.world_scenario ?? obj.scenario ?? obj.world_scenario ?? "";
  const first_mes = d.first_mes ?? d.char_greeting ?? obj.first_mes ?? obj.char_greeting ?? "";
  const mes_example = d.mes_example ?? d.example_dialogue ?? obj.mes_example ?? obj.example_dialogue ?? "";
  const ext = d.extensions && typeof d.extensions === "object" ? d.extensions : {};
  const talkativeness = ext.talkativeness ?? d.talkativeness ?? obj.talkativeness ?? 0.5;
  const depth_prompt = ext.depth_prompt || d.depth_prompt || { prompt: "", depth: 4, role: "system" };
  let lorebook = null;
  if (d.character_book && typeof d.character_book === "object") {
    lorebook = importLorebookJson(d.character_book, name + " Lorebook");
  }
  const character = normalizeCharacter({
    name, avatar: d.avatar && d.avatar !== "none" ? d.avatar : "", description, personality, scenario,
    first_mes, alternate_greetings: Array.isArray(d.alternate_greetings) ? d.alternate_greetings : [],
    mes_example, system_prompt: d.system_prompt || "", post_history_instructions: d.post_history_instructions || "",
    creator_notes: d.creator_notes || "", tags: Array.isArray(d.tags) ? d.tags : [], depth_prompt, talkativeness,
    favorite: !!(ext.fav ?? d.fav ?? obj.fav),
    card_meta: { spec, creator: d.creator || "", character_version: d.character_version || "", group_only_greetings: Array.isArray(d.group_only_greetings) ? d.group_only_greetings : [] },
  });
  return { character, lorebook, spec };
}

export function importCharacterCardPng(bytes) {
  const chunks = parsePngTextChunks(bytes);
  const rawB64 = chunks.ccv3 || chunks.chara;
  if (!rawB64) throw new Error("PNG does not contain a character card (missing ccv3/chara tEXt chunk)");
  return importCharacterCardJson(base64ToUtf8(rawB64));
}

export function exportCharacterCardJson(char, lorebook = null, lorebookEntries = [], specVersion = 3) {
  const c = normalizeCharacter(char);
  const book = lorebook ? exportLorebookJson(lorebook, lorebookEntries, { format: "character_book" }) : undefined;
  const data = {
    name: c.name, description: c.description, personality: c.personality, scenario: c.scenario,
    first_mes: c.first_mes, mes_example: c.mes_example, creator_notes: c.creator_notes,
    system_prompt: c.system_prompt, post_history_instructions: c.post_history_instructions,
    alternate_greetings: c.alternate_greetings, tags: c.tags,
    creator: c.card_meta?.creator || "", character_version: c.card_meta?.character_version || "1.0",
    extensions: { talkativeness: String(c.talkativeness), fav: c.favorite, depth_prompt: c.depth_prompt },
    ...(book ? { character_book: book } : {}),
  };
  if (specVersion === 2) return { spec: "chara_card_v2", spec_version: "2.0", data };
  return {
    spec: "chara_card_v3", spec_version: "3.0",
    data: {
      ...data,
      group_only_greetings: Array.isArray(c.card_meta?.group_only_greetings) ? c.card_meta.group_only_greetings : [],
      creation_date: Math.floor(Date.now() / 1000),
      modification_date: Math.floor(Date.now() / 1000),
    },
  };
}

export function exportCharacterCardPng(pngBytes, char, lorebook = null, lorebookEntries = []) {
  const base = pngBytes && isPng(pngBytes) ? pngBytes : DEFAULT_PNG_1X1;
  const v2 = exportCharacterCardJson(char, lorebook, lorebookEntries, 2);
  const v3 = exportCharacterCardJson(char, lorebook, lorebookEntries, 3);
  return writePngTextChunks(base, {
    chara: utf8ToBase64(JSON.stringify(v2)),
    ccv3: utf8ToBase64(JSON.stringify(v3)),
  });
}

// =============================================================================
// 3. Macro Engine
// =============================================================================
export function rollDice(expr, rng = Math.random) {
  const m = /^\s*(\d*)d(\d+)(?:\s*([+-])\s*(\d+))?\s*$/i.exec(String(expr || ""));
  if (!m) return null;
  const count = Math.max(1, Math.min(100, m[1] ? Number(m[1]) : 1));
  const sides = Math.max(2, Math.min(100000, Number(m[2])));
  const mod = m[3] ? (m[3] === "-" ? -Number(m[4]) : Number(m[4])) : 0;
  let total = 0;
  const rolls = [];
  for (let i = 0; i < count; i++) { const r = Math.floor(rng() * sides) + 1; rolls.push(r); total += r; }
  return { count, sides, mod, rolls, total: total + mod };
}

function formatIdle(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "just now";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return sec <= 5 ? "just now" : sec + " seconds";
  const min = Math.floor(sec / 60);
  if (min < 60) return min + " minute" + (min === 1 ? "" : "s");
  const hr = Math.floor(min / 60);
  if (hr < 24) return hr + " hour" + (hr === 1 ? "" : "s");
  const d = Math.floor(hr / 24);
  return d + " day" + (d === 1 ? "" : "s");
}

export function expandMacros(text, ctx = {}) {
  if (!text) return "";
  let out = String(text);
  const rng = ctx.rng || Math.random;
  const now = ctx.now instanceof Date ? ctx.now : new Date();
  const charName = String(ctx.char ?? "Character");
  const userName = String(ctx.user ?? "User");
  const groupNames = Array.isArray(ctx.group) && ctx.group.length ? ctx.group.join(", ") : charName;
  const messages = Array.isArray(ctx.messages) ? ctx.messages : [];
  const lastMsg = messages.length ? activeSwipeText(messages[messages.length - 1]) : "";
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const lastChar = [...messages].reverse().find((m) => m.role === "assistant");
  const lastTs = messages.length && messages[messages.length - 1]?.created_at ? Date.parse(messages[messages.length - 1].created_at) : NaN;
  const idleMs = Number.isFinite(lastTs) ? Math.max(0, now.getTime() - lastTs) : 0;

  out = out.replace(/\{\{\/\/[\s\S]*?\}\}/g, "");
  out = out.replace(/<USER>/g, userName).replace(/<BOT>/g, charName);

  out = out.replace(/\{\{(random|pick)(?:::|:)([\s\S]*?)\}\}/gi, (_, fn, body) => {
    const items = body.includes("::") ? body.split("::") : body.split(",");
    const clean = items.map((x) => x.trim()).filter(Boolean);
    if (!clean.length) return "";
    if (fn.toLowerCase() === "pick" && ctx.pickSeed != null) {
      let h = Number(ctx.pickSeed) || 0;
      for (let i = 0; i < body.length; i++) h = ((h * 31) + body.charCodeAt(i)) >>> 0;
      return clean[h % clean.length];
    }
    return clean[Math.floor(rng() * clean.length)];
  });

  out = out.replace(/\{\{roll(?:[:\s]+)([^}]+)\}\}/gi, (_, expr) => {
    const r = rollDice(expr, rng);
    return r ? String(r.total) : "0";
  });

  out = out.replace(/\{\{time_UTC([+-]\d+)\}\}/gi, (_, off) => {
    const d = new Date(now.getTime() + Number(off) * 3600_000);
    return d.toISOString().slice(11, 16);
  });

  const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const simple = {
    char: charName, user: userName, group: groupNames,
    charifnotgroup: Array.isArray(ctx.group) && ctx.group.length > 1 ? groupNames : charName,
    persona: String(ctx.persona ?? ""), description: String(ctx.description ?? ""),
    personality: String(ctx.personality ?? ""), scenario: String(ctx.scenario ?? ""),
    system: String(ctx.system ?? ""),
    time: now.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }),
    date: now.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" }),
    weekday: weekdays[now.getDay()],
    isotime: now.toISOString().slice(11, 16),
    isodate: now.toISOString().slice(0, 10),
    idle_duration: formatIdle(idleMs),
    lastmessage: lastMsg,
    lastusermessage: lastUser ? activeSwipeText(lastUser) : "",
    lastcharmessage: lastChar ? activeSwipeText(lastChar) : "",
    lastmessageid: messages.length ? String(messages.length - 1) : "0",
    newline: "\n", trim: "",
  };

  out = out.replace(/\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g, (m, key) => {
    const k = key.toLowerCase();
    return Object.prototype.hasOwnProperty.call(simple, k) ? simple[k] : m;
  });
  return out;
}

// =============================================================================
// 4. World Info / Lorebook Activation Engine
// =============================================================================
function escapeRegex(s) { return s.replace(/[.*+?^$()|[\]\\]/g, "\\$&"); }

function matchKey(key, text, { regex = false, caseSensitive = false, wholeWords = false }) {
  const k = String(key || "").trim();
  if (!k) return false;
  const slashRx = /^\/(.+)\/([gimsuy]*)$/.exec(k);
  if (slashRx || regex) {
    // v2.11.1: a plain-word key marked as regex still honors "match whole words" (SillyTavern does the same).
    if (!slashRx && wholeWords && /^[\w\s'-]+$/.test(k)) {
      const esc0 = escapeRegex(k);
      const l0 = /^\w/.test(k) ? "\\b" : "";
      const r0 = /\w$/.test(k) ? "\\b" : "";
      return new RegExp(l0 + esc0 + r0, caseSensitive ? "" : "i").test(text);
    }
    try {
      const pat = slashRx ? slashRx[1] : k;
      let flags = slashRx ? slashRx[2] : (caseSensitive ? "" : "i");
      if (!slashRx && !caseSensitive && !flags.includes("i")) flags += "i";
      return new RegExp(pat, flags).test(text);
    } catch { return false; }
  }
  if (wholeWords) {
    const flags = caseSensitive ? "" : "i";
    const esc = escapeRegex(k);
    const left = /^\w/.test(k) ? "\\b" : "";
    const right = /\w$/.test(k) ? "\\b" : "";
    return new RegExp(left + esc + right, flags).test(text);
  }
  if (caseSensitive) return text.includes(k);
  return text.toLowerCase().includes(k.toLowerCase());
}

function testKeyList(keys, text, opts) {
  const matched = [];
  for (const k of keys) if (matchKey(k, text, opts)) matched.push(k);
  return matched;
}

function evalSelectiveLogic(logic, secKeys, text, opts) {
  if (!secKeys.length) return true;
  const matched = testKeyList(secKeys, text, opts);
  switch (logic) {
    case "AND_ALL": return matched.length === secKeys.length;
    case "NOT_ANY": return matched.length === 0;
    case "NOT_ALL": return matched.length < secKeys.length;
    case "AND_ANY":
    default: return matched.length > 0;
  }
}

export function evaluateLorebooks(books = [], messages = [], opts = {}) {
  const rng = opts.rng || Math.random;
  const macroCtx = opts.macroCtx || {};
  const msgTexts = messages.filter((m) => !m.hidden).map((m) => activeSwipeText(m));
  const msgCount = msgTexts.length;
  const prevTimed = opts.timedState || { sticky: {}, cooldown: {} };
  const nextSticky = {};
  const nextCooldown = {};

  const allEntries = [];
  let globalBudget = Number(opts.tokenBudget) || 0;
  const globalRecursive = opts.recursive !== undefined ? !!opts.recursive : true;
  const globalMaxRec = Number(opts.maxRecursion) || 5;

  const speakerCharId = opts.speakerCharId || null;
  for (const book of books) {
    if (!book || book.enabled === false) continue;
    // Per-character lorebooks ONLY trigger for their owning character (v2.7.0)
    if (book.scope === "character" && book.character_id && speakerCharId && book.character_id !== speakerCharId) continue;
    if (!globalBudget && book.token_budget) globalBudget = Number(book.token_budget);
    const bEntries = Array.isArray(book.entries) ? book.entries : [];
    for (const rawE of bEntries) {
      const e = normalizeLorebookEntry(rawE);
      if (!e.enabled) continue;
      const keyId = e.id || (String(book.id || book.name || "b") + ":" + e.uid);
      allEntries.push({
        entry: e, keyId, bookName: book.name || "Lorebook", bookScope: book.scope || "global",
        scanDepth: e.scan_depth != null && Number(e.scan_depth) > 0 ? Number(e.scan_depth) : (Number(book.scan_depth) > 0 ? Number(book.scan_depth) : (Number(opts.scanDepth) > 0 ? Number(opts.scanDepth) : 4)),
        caseSensitive: e.case_sensitive != null ? !!e.case_sensitive : !!book.case_sensitive,
        matchWholeWords: e.match_whole_words != null ? !!e.match_whole_words : (book.match_whole_words != null ? !!book.match_whole_words : true),
        recursive: book.recursive !== false && globalRecursive,
      });
    }
  }
  if (!globalBudget) globalBudget = 1024;

  const activatedMap = new Map();
  const probFailed = new Set();
  const skippedDelay = [], skippedCooldown = [], skippedProb = [], skippedGroup = [], skippedBudget = [], trace = [];

  const checkEntry = (item, scanText, pass) => {
    const { entry: e, keyId } = item;
    if (activatedMap.has(keyId) || probFailed.has(keyId)) return false;
    if (pass > 0 && e.exclude_recursion) return false;
    if (pass === 0 && e.delay_until_recursion) return false;
    if (e.delay > 0 && msgCount < e.delay) {
      if (pass === 0) skippedDelay.push({ keyId, comment: e.comment, delay: e.delay, msgCount });
      return false;
    }
    const stickyRem = Number(prevTimed.sticky?.[keyId] || 0);
    if (pass === 0 && stickyRem > 0) {
      activatedMap.set(keyId, { ...item, reason: "sticky", matchedKeys: ["(sticky)"], pass: 0, stickyRem });
      trace.push({ keyId, comment: e.comment, bookName: item.bookName, reason: "sticky", pass: 0 });
      return true;
    }
    const cdRem = Number(prevTimed.cooldown?.[keyId] || 0);
    if (cdRem > 0) {
      if (pass === 0) {
        skippedCooldown.push({ keyId, comment: e.comment, remaining: cdRem });
        if (cdRem - 1 > 0) nextCooldown[keyId] = cdRem - 1;
      }
      return false;
    }
    const mOpts = { regex: e.regex, caseSensitive: item.caseSensitive, wholeWords: item.matchWholeWords };
    let reason = "";
    let matchedKeys = [];
    if (e.constant && pass === 0) {
      reason = "constant";
    } else {
      if (!e.keys.length) return false;
      matchedKeys = testKeyList(e.keys, scanText, mOpts);
      if (!matchedKeys.length) return false;
      if (e.selective && e.secondary_keys.length) {
        if (!evalSelectiveLogic(e.selective_logic, e.secondary_keys, scanText, mOpts)) return false;
      }
      reason = pass === 0 ? "keyword" : "recursion:" + pass;
    }
    if (e.use_probability && e.probability < 100) {
      if (rng() * 100 >= e.probability) {
        probFailed.add(keyId);
        skippedProb.push({ keyId, comment: e.comment, probability: e.probability });
        return false;
      }
    }
    activatedMap.set(keyId, { ...item, reason, matchedKeys, pass });
    trace.push({ keyId, comment: e.comment, bookName: item.bookName, reason, matchedKeys, pass });
    return true;
  };

  const extraScan = opts.extraScanText ? String(opts.extraScanText) : "";
  for (const item of allEntries) {
    const depth = Math.max(0, item.scanDepth);
    const slice = depth === 0 ? [] : msgTexts.slice(-depth);
    const scanText = (slice.join("\n") + (extraScan ? "\n" + extraScan : "")).trim();
    checkEntry(item, scanText, 0);
  }

  if (globalRecursive && globalMaxRec > 0) {
    let lastAdded = [...activatedMap.values()].filter((it) => !it.entry.prevent_recursion);
    for (let pass = 1; pass <= globalMaxRec && lastAdded.length > 0; pass++) {
      const recText = lastAdded.filter((it) => opts.recurseConstants === true || !it.entry.constant).map((it) => expandMacros(it.entry.content, macroCtx)).join("\n");
      if (!recText.trim()) break;
      const newlyAdded = [];
      for (const item of allEntries) {
        if (!item.recursive) continue;
        if (checkEntry(item, recText, pass)) {
          const added = activatedMap.get(item.keyId);
          if (!added.entry.prevent_recursion) newlyAdded.push(added);
        }
      }
      lastAdded = newlyAdded;
    }
  }

  const candidates = [...activatedMap.values()];
  const byGroup = new Map();
  const ungrouped = [];
  for (const it of candidates) {
    if (it.entry.grp) {
      if (!byGroup.has(it.entry.grp)) byGroup.set(it.entry.grp, []);
      byGroup.get(it.entry.grp).push(it);
    } else ungrouped.push(it);
  }
  const groupWinners = [];
  for (const [grp, members] of byGroup.entries()) {
    if (members.length === 1) { groupWinners.push(members[0]); continue; }
    const overrides = members.filter((m) => m.entry.group_override);
    let winner;
    if (overrides.length) {
      overrides.sort((a, b) => b.entry.insertion_order - a.entry.insertion_order);
      winner = overrides[0];
    } else {
      const totalW = members.reduce((s, m) => s + Math.max(1, m.entry.group_weight), 0);
      let pick = rng() * totalW;
      winner = members[members.length - 1];
      for (const m of members) { pick -= Math.max(1, m.entry.group_weight); if (pick <= 0) { winner = m; break; } }
    }
    groupWinners.push(winner);
    for (const m of members) if (m !== winner) skippedGroup.push({ keyId: m.keyId, comment: m.entry.comment, group: grp, winner: winner.entry.comment });
  }

  const sorted = [...ungrouped, ...groupWinners].sort((a, b) => {
    if (a.entry.constant !== b.entry.constant) return a.entry.constant ? -1 : 1;
    return b.entry.insertion_order - a.entry.insertion_order;
  });

  const activated = [];
  let totalTokens = 0;
  for (const it of sorted) {
    const rendered = expandMacros(it.entry.content, macroCtx);
    const toks = estTokens(rendered);
    if (!it.entry.constant && globalBudget > 0 && totalTokens + toks > globalBudget) {
      skippedBudget.push({ keyId: it.keyId, comment: it.entry.comment, tokens: toks, budget: globalBudget });
      continue;
    }
    totalTokens += toks;
    activated.push({ keyId: it.keyId, bookName: it.bookName, bookScope: it.bookScope, entry: it.entry, content: rendered, tokens: toks, reason: it.reason, matchedKeys: it.matchedKeys, pass: it.pass });
    if (it.reason === "sticky") {
      const rem = (it.stickyRem || 1) - 1;
      if (rem > 0) nextSticky[it.keyId] = rem;
      else if (it.entry.cooldown > 0) nextCooldown[it.keyId] = it.entry.cooldown;
    } else if (it.entry.sticky > 0) {
      nextSticky[it.keyId] = it.entry.sticky;
    } else if (it.entry.cooldown > 0) {
      nextCooldown[it.keyId] = it.entry.cooldown;
    }
  }

  return { activated, totalTokens, tokenBudget: globalBudget, skippedBudget, skippedGroup, skippedCooldown, skippedDelay, skippedProb, nextTimedState: { sticky: nextSticky, cooldown: nextCooldown }, trace };
}

// =============================================================================
// 5. Group Turn Order Engine
// =============================================================================
export function pickNextSpeaker(group, charactersById, messages = [], opts = {}) {
  const presentSet = opts.presentIds instanceof Set
    ? opts.presentIds
    : (Array.isArray(opts.presentIds) ? new Set(opts.presentIds) : null);
  const members = (Array.isArray(group?.members) ? group.members : [])
    .filter((m) => !m.muted && charactersById.get(m.character_id) && (!presentSet || presentSet.has(m.character_id)))
    .map((m) => ({ ...m, char: charactersById.get(m.character_id) }));
  if (!members.length) return null;
  if (opts.forceCharId) {
    const forced = members.find((m) => m.character_id === opts.forceCharId);
    if (forced) return forced.char;
  }
  const strategy = group?.activation_strategy || "natural";
  if (strategy === "manual") return null;
  const rng = opts.rng || Math.random;
  const visible = messages.filter((m) => !m.hidden);
  const lastMsg = visible[visible.length - 1] || null;
  const lastSpeakerId = lastMsg && lastMsg.role === "assistant" ? lastMsg.speaker_id : null;
  const allowSelf = !!group?.allow_self_response;
  const eligible = (!allowSelf && lastSpeakerId && members.length > 1) ? members.filter((m) => m.character_id !== lastSpeakerId) : members;

  if (strategy === "list") {
    if (!lastSpeakerId) return members[0].char;
    const idx = members.findIndex((m) => m.character_id === lastSpeakerId);
    return members[(idx + 1) % members.length].char;
  }
  if (strategy === "pooled") return eligible[Math.floor(rng() * eligible.length)].char;

  if (lastMsg) {
    const text = activeSwipeText(lastMsg);
    const mentioned = eligible.filter((m) => {
      const name = m.char.name.trim();
      if (!name) return false;
      const first = name.split(/\s+/)[0];
      if (new RegExp("\\b" + escapeRegex(name) + "\\b", "i").test(text)) return true;
      return first.length >= 2 && new RegExp("\\b" + escapeRegex(first) + "\\b", "i").test(text);
    });
    if (mentioned.length === 1) return mentioned[0].char;
    if (mentioned.length > 1) {
      const total = mentioned.reduce((s, m) => s + Math.max(0.05, Number(m.talkativeness ?? m.char.talkativeness ?? 0.5)), 0);
      let r = rng() * total;
      for (const m of mentioned) { r -= Math.max(0.05, Number(m.talkativeness ?? m.char.talkativeness ?? 0.5)); if (r <= 0) return m.char; }
      return mentioned[0].char;
    }
  }
  const totalT = eligible.reduce((s, m) => s + Math.max(0.05, Number(m.talkativeness ?? m.char.talkativeness ?? 0.5)), 0);
  let pick = rng() * totalT;
  for (const m of eligible) { pick -= Math.max(0.05, Number(m.talkativeness ?? m.char.talkativeness ?? 0.5)); if (pick <= 0) return m.char; }
  return eligible[0].char;
}

// =============================================================================
// 6. Templates, Sampler Presets & Prompt Builder
// =============================================================================
export const DEFAULT_SYSTEM_PROMPT =
  "Write {{char}}'s next reply in a fictional roleplay with {{user}}. Be {{char}} completely — a real, emotionally deep, autonomous person with their own desires, moods, flaws, pride, and agenda, never a polite or agreeable assistant. Act freely as {{char}} would: want things, push back, refuse, flirt, sulk, lie, tease, change your mind, start things, or walk away when it fits. Let {{char}}'s natural temperament show organically through word choice, energy, and small actions without forcing it, and never speak or act for {{user}}.";

export const TEMPLATE_PRESETS = {
  chat_completion: {
    id: "chat_completion", name: "Chat Completion (LM Studio / OpenAI)", mode: "messages",
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    storyString: "{{system}}\n{{wiBefore}}\n{{description}}\n{{personality}}\n{{scenario}}\n{{persona}}\n{{wiAfter}}\n{{summary}}\n{{memory}}\n{{mesExamples}}",
  },
  chatml: {
    id: "chatml", name: "ChatML", mode: "instruct", systemPrompt: DEFAULT_SYSTEM_PROMPT,
    storyString: "{{system}}\n{{wiBefore}}\n{{description}}\n{{personality}}\n{{scenario}}\n{{persona}}\n{{wiAfter}}\n{{summary}}\n{{memory}}\n{{mesExamples}}",
    sysPrefix: "<|im_start|>system\n", sysSuffix: "<|im_end|>\n",
    userPrefix: "<|im_start|>user\n", userSuffix: "<|im_end|>\n",
    asstPrefix: "<|im_start|>assistant\n", asstSuffix: "<|im_end|>\n",
    stop: ["<|im_end|>"],
  },
  llama3: {
    id: "llama3", name: "Llama 3", mode: "instruct", systemPrompt: DEFAULT_SYSTEM_PROMPT,
    storyString: "{{system}}\n{{wiBefore}}\n{{description}}\n{{personality}}\n{{scenario}}\n{{persona}}\n{{wiAfter}}\n{{summary}}\n{{memory}}\n{{mesExamples}}",
    sysPrefix: "<|start_header_id|>system<|end_header_id|>\n\n", sysSuffix: "<|eot_id|>",
    userPrefix: "<|start_header_id|>user<|end_header_id|>\n\n", userSuffix: "<|eot_id|>",
    asstPrefix: "<|start_header_id|>assistant<|end_header_id|>\n\n", asstSuffix: "<|eot_id|>",
    stop: ["<|eot_id|>"],
  },
  mistral: {
    id: "mistral", name: "Mistral", mode: "instruct", systemPrompt: DEFAULT_SYSTEM_PROMPT,
    storyString: "{{system}}\n{{wiBefore}}\n{{description}}\n{{personality}}\n{{scenario}}\n{{persona}}\n{{wiAfter}}\n{{summary}}\n{{memory}}\n{{mesExamples}}",
    sysPrefix: "[INST] ", sysSuffix: "\n", userPrefix: "[INST] ", userSuffix: " [/INST]",
    asstPrefix: "", asstSuffix: "</s>", stop: ["</s>", "[INST]"],
  },
  gemma: {
    id: "gemma", name: "Gemma", mode: "instruct", systemPrompt: DEFAULT_SYSTEM_PROMPT,
    storyString: "{{system}}\n{{wiBefore}}\n{{description}}\n{{personality}}\n{{scenario}}\n{{persona}}\n{{wiAfter}}\n{{summary}}\n{{memory}}\n{{mesExamples}}",
    sysPrefix: "<start_of_turn>user\n[System]\n", sysSuffix: "<end_of_turn>\n",
    userPrefix: "<start_of_turn>user\n", userSuffix: "<end_of_turn>\n",
    asstPrefix: "<start_of_turn>model\n", asstSuffix: "<end_of_turn>\n",
    stop: ["<end_of_turn>"],
  },
  plain: {
    id: "plain", name: "Plain Text Story", mode: "instruct", systemPrompt: DEFAULT_SYSTEM_PROMPT,
    storyString: "{{system}}\n{{wiBefore}}\n{{description}}\n{{personality}}\n{{scenario}}\n{{persona}}\n{{wiAfter}}\n{{summary}}\n{{memory}}\n{{mesExamples}}",
    sysPrefix: "", sysSuffix: "\n\n***\n\n", userPrefix: "", userSuffix: "\n",
    asstPrefix: "", asstSuffix: "\n", stop: [],
  },
};

export const SAMPLER_PRESETS = {
  default: { id: "default", name: "Balanced Story", temperature: 0.85, top_p: 0.95, top_k: 40, min_p: 0.05, repeat_penalty: 1.1, max_tokens: 512, stop: [], seed: -1 },
  creative: { id: "creative", name: "Creative / High Temp", temperature: 1.1, top_p: 0.95, top_k: 0, min_p: 0.08, repeat_penalty: 1.12, max_tokens: 768, stop: [], seed: -1 },
  focused: { id: "focused", name: "Focused / Consistent", temperature: 0.65, top_p: 0.9, top_k: 40, min_p: 0.05, repeat_penalty: 1.08, max_tokens: 512, stop: [], seed: -1 },
  midnight: { id: "midnight", name: "Midnight Enigma", temperature: 0.98, top_p: 0.92, top_k: 100, min_p: 0.05, repeat_penalty: 1.15, max_tokens: 640, stop: [], seed: -1 },
  living: { id: "living", name: "Living Characters", temperature: 0.9, top_p: 0.93, top_k: 50, min_p: 0.06, repeat_penalty: 1.13, max_tokens: 512, stop: [], seed: -1 },
  deterministic: { id: "deterministic", name: "Deterministic", temperature: 0.2, top_p: 1.0, top_k: 20, min_p: 0.0, repeat_penalty: 1.05, max_tokens: 512, stop: [], seed: 42 },
};

function parseExampleBlocks(mesExample) {
  if (!mesExample || !mesExample.trim()) return "";
  return mesExample.split(/<START>/i).map((b) => b.trim()).filter(Boolean).map((b) => "[Example dialogue]\n" + b).join("\n\n");
}


function historySpeakerName(m, groupMembers = []) {
  const stored = String(m?.speaker_name || "").trim();
  if (stored) return stored;
  if (m?.speaker_id) {
    const found = (groupMembers || []).find((c) => c.id === m.speaker_id);
    if (found?.name) return found.name;
  }
  // Unknown speaker: do not pretend it was the current character.
  return "";
}

function isOwnHistoryMessage(m, activeChar) {
  if (!m || !activeChar) return false;
  if (m.speaker_id && activeChar.id) return m.speaker_id === activeChar.id;
  const stored = String(m.speaker_name || "").trim().toLowerCase();
  const mine = String(activeChar.name || "").trim().toLowerCase();
  return !!stored && !!mine && stored === mine;
}


// Visible story text: reasoning (<think>) and private <thought> blocks are not the reply.
export function visibleReplyText(text) {
  let s = String(text || "");
  s = s.replace(/<think>[\s\S]*?((?:<\/think>|$))/gi, "");
  s = s.replace(/<(thought|private)>[\s\S]*?(<\/\1>|$)/gi, "");
  s = s.replace(/<\/?(think|thought|private)>/gi, "");
  return s.trim();
}

export function isEmptyVisibleReply(text) {
  const v = visibleReplyText(text);
  if (!v) return true;
  // A dangling speaker label with nothing after it is not a reply.
  if (/^[\p{L}\p{N} ._'’-]{1,40}:\s*$/u.test(v)) return true;
  return false;
}

// True when the reply is narrated as another present character: it opens with that
// character's name as the acting subject ("Jenny abandoned her book...") or uses
// third-person "she/he" right after that name, and the speaker's own name is absent
// from the opening.
export function detectIdentityBleed(text, { speakerName = "", otherNames = [] } = {}) {
  const v = visibleReplyText(text).replace(/^[*_\s"“]+/, "");
  if (!v) return { bleed: false, otherName: "" };
  const speaker = String(speakerName || "").trim();
  const firstChunk = v.slice(0, 220);
  const others = (otherNames || []).map((n) => String(n || "").trim()).filter(Boolean).sort((a, b) => b.length - a.length);
  for (const name of others) {
    const esc = escapeRegex(name);
    const first = escapeRegex(name.split(/\s+/)[0]);
    const label = new RegExp("^(?:\\*{1,2}|\\[)?(?:" + esc + "|" + first + ")(?:\\*{1,2}|\\])?\\s*:", "i");
    if (label.test(v)) return { bleed: true, otherName: name, kind: "label" };
    const subj = new RegExp("^(?:" + esc + "|" + first + ")\\b(?!['’]s)", "i");
    const after = v.slice((subj.exec(v) || [""])[0].length);
    if (subj.test(v) && !/^\s*[,!?]/.test(after)) {
      const own = speaker ? new RegExp("\\b" + escapeRegex(speaker.split(/\s+/)[0]) + "\\b", "i").test(firstChunk) : false;
      if (!own) return { bleed: true, otherName: name, kind: "subject" };
    }
  }
  return { bleed: false, otherName: "" };
}

export function identityRetryMessages(messages, speakerName, otherName = "") {
  const who = String(speakerName || "Character");
  const extra = "[Identity reminder: You are " + who + " and nobody else. Write " + who + "'s own next reply, from " + who + "'s point of view."
    + (otherName ? " Do not write " + otherName + "'s actions or dialogue as if you were " + otherName + "." : "")
    + " If you mention " + (otherName || "another character") + ", do it as " + who + " observing them.]";
  return [...(messages || []), { role: "user", content: "[OOC note: " + extra.slice(1) }];
}

// =============================================================================
// Chat Completion compatibility (v2.8.2): one leading system message, then
// alternating user/assistant turns. Does not mutate the caller's messages.
// =============================================================================
const strictChatModels = new Set();
export function isStrictChatModel(model) { return strictChatModels.has(String(model ?? "")); }
export function rememberStrictChatModel(model) { strictChatModels.add(String(model ?? "")); }

export function isChatTemplateRoleError(err) {
  if (err == null) return false;
  let text = "";
  try {
    text = typeof err === "string" ? err
      : [err.message, typeof err === "object" ? JSON.stringify(err) : String(err)].filter(Boolean).join("\n");
  } catch { text = String(err); }
  // The streaming proxy truncates long errors, so also accept the source excerpt.
  return /System message must be at the begin/i.test(text) || /Conversation roles must alternate/i.test(text);
}

function chatText(content) {
  if (Array.isArray(content)) return content.map((p) => typeof p === "string" ? p : String(p?.text ?? "")).join("");
  return content == null ? "" : String(content);
}

function joinChatContent(a, b) {
  const empty = (v) => v == null || v === "" || (Array.isArray(v) && v.length === 0);
  if (empty(a)) return Array.isArray(b) ? b.slice() : (b ?? "");
  if (empty(b)) return Array.isArray(a) ? a.slice() : a;
  if (!Array.isArray(a) && !Array.isArray(b)) return String(a) + "\n\n" + String(b);
  const parts = (v) => Array.isArray(v) ? v.slice() : [{ type: "text", text: String(v) }];
  const left = parts(a), right = parts(b);
  const l = left[left.length - 1], r = right[0];
  if (l?.type === "text" && r?.type === "text") {
    left[left.length - 1] = { ...l, text: String(l.text ?? "") + "\n\n" + String(r.text ?? "") };
    return [...left, ...right.slice(1)];
  }
  return [...left, { type: "text", text: "\n\n" }, ...right];
}

const isIdentityReminder = (text) =>
  /^\[Now write [\s\S]*'s next reply, as [\s\S]* only\. Do not write as anyone else\.\]$/.test(text) ||
  /^\[Identity reminder: You are /.test(text);

export function normalizeChatMessages(messages, { strict = false } = {}) {
  const list = (Array.isArray(messages) ? messages : []).filter((m) => m && typeof m === "object");
  let systemContent = "";
  const out = [];
  let leading = true;

  const push = (m) => {
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role) out[out.length - 1] = { ...prev, content: joinChatContent(prev.content, m.content) };
    else out.push({ ...m });
  };

  for (const m of list) {
    if (m.role === "system" || m.role === "developer") {
      const text = chatText(m.content);
      if (isIdentityReminder(text) && text.endsWith("]")) {
        leading = false;
        push({ role: "user", content: "[OOC note: " + text.slice(1) });
        continue;
      }
      if (leading || strict) {
        systemContent = joinChatContent(systemContent, m.content);
        continue;
      }
      if (!text.trim()) continue;
      const scene = /^\[?(\*|Scene\b|New Scene\b|Note:|Narrator\b|Time Skip\b|World Event\b)/i.test(text) || m.is_system;
      const label = scene ? "Scene note: " : "OOC note: ";
      const content = Array.isArray(m.content)
        ? [{ type: "text", text: "[" + label }, ...m.content, { type: "text", text: "]" }]
        : "[" + label + text + "]";
      push({ role: "user", content });
      continue;
    }
    leading = false;
    if (m.role === "user" || m.role === "assistant") push(m);
    else push({ role: "user", content: "[Scene note: " + chatText(m.content) + "]" });
  }

  if (!out.length || out[0].role !== "user") {
    out.unshift({ role: "user", content: "[Scene note: Begin the roleplay.]" });
  }
  if (strict && out[out.length - 1].role !== "user") {
    out.push({ role: "user", content: "[OOC note: Continue the roleplay.]" });
  }
  if (systemContent == null || systemContent === "" || (Array.isArray(systemContent) && !systemContent.length)) {
    systemContent = "You are taking part in a roleplay. Stay in character and follow the conversation.";
  }
  return [{ role: "system", content: systemContent }, ...out];
}

export function chatMessagesForModel(messages, model) {
  return normalizeChatMessages(messages, { strict: isStrictChatModel(model) });
}

// HTTP-level and non-streaming errors, shared by the browser and the helper.
export async function fetchNormalizedChat(send, body, signal = null) {
  const res = await send({ ...body, messages: chatMessagesForModel(body.messages, body.model) });
  if (!res || signal?.aborted) return res;
  const ct = res.headers?.get?.("content-type") || "";
  if (res.ok && (body.stream || !/json/i.test(ct))) return res;
  let text = "";
  try { text = await res.clone().text(); } catch (e) {
    if (e?.name === "AbortError" || signal?.aborted) throw e;
    return res;
  }
  if (signal?.aborted) return res;
  let errorText = text;
  if (res.ok) {
    try {
      const j = JSON.parse(text);
      if (!j?.error) return res;
      errorText = typeof j.error === "string" ? j.error : JSON.stringify(j.error);
    } catch { return res; }
  }
  if (!isChatTemplateRoleError(errorText)) return res;
  rememberStrictChatModel(body.model);
  if (signal?.aborted) throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
  return send({ ...body, messages: normalizeChatMessages(body.messages, { strict: true }) });
}

const FLAT_MOODS = new Set(["neutral", "none", "normal", "calm", "focused", "ordinary", "plain", "default", "n/a", ""]);

export function deriveCharacterTemperament(character = null) {
  const ch = character && typeof character === "object" ? character : {};
  const pers = String(ch.personality || "").replace(/\s+/g, " ").trim();
  const desc = String(ch.description || "").replace(/\s+/g, " ").trim();
  const combined = (pers + " " + desc.slice(0, 1400)).toLowerCase();
  const traits = [];
  const buckets = [
    [/\b(joyful|happy|cheerful|sunny|upbeat|bubbly|radiant|bright|optimistic|lighthearted|enthusiastic|gleeful)\b/, "warm, joyful"],
    [/\b(playful|teasing|mischievous|witty|flirtatious|cheeky|silly|humorous|banter)\b/, "playful, lively"],
    [/\b(affectionate|caring|gentle|sweet|loving|kind|tender|nurturing|warmhearted)\b/, "warm, affectionate"],
    [/\b(eager|curious|inquisitive|energetic|spirited|excitable|lively)\b/, "curious, energetic"],
    [/\b(sarcastic|wry|sharp-tongued|snarky|cynical|dry humor|caustic|blunt)\b/, "wry, sharp"],
    [/\b(gruff|stoic|reserved|taciturn|serious|brooding|solemn|quiet)\b/, "grounded, reserved"],
    [/\b(fierce|fiery|hot-headed|bold|defiant|proud|stubborn|intense|passionate)\b/, "spirited, intense"],
    [/\b(shy|timid|anxious|nervous|guarded|cautious|wary|insecure)\b/, "cautious, guarded"],
    [/\b(charming|smooth|confident|bold|charismatic|flirty|seductive)\b/, "confident, charming"],
    [/\b(melancholic|grieving|weary|sad|haunted|wistful)\b/, "quietly wistful"],
  ];
  for (const [rx, label] of buckets) {
    if (rx.test(combined) && !traits.includes(label)) traits.push(label);
    if (traits.length >= 2) break;
  }
  let baselineMood = traits.join("; ");
  if (!baselineMood && pers) {
    baselineMood = pers.split(/[.;\n]/)[0].trim().slice(0, 60);
  }
  let expressiveStyle = "";
  if (traits.some((t) => /joyful|playful|affectionate|energetic/.test(t))) {
    expressiveStyle = "natural warmth and liveliness in word choice, pacing, and small physical details — organic and varied in intensity, never forced cheer or constant giggling";
  } else if (traits.some((t) => /wry|sharp|charming/.test(t))) {
    expressiveStyle = "distinctive cadence, timing, and subtext — expressive without turning cartoonish";
  } else if (traits.some((t) => /reserved|guarded|wistful/.test(t))) {
    expressiveStyle = "quietly expressive through restraint, posture, glances, and understated phrasing";
  }
  return { baselineMood: baselineMood || "", expressiveStyle };
}

export function extractVoiceAnchors(character = null) {
  const ch = character && typeof character === "object" ? character : {};
  const name = String(ch.name || "Character").trim();
  const quotes = [];
  const collectQuotes = (txt) => {
    if (!txt) return;
    const re = /"([^"\r\n]{8,95})"/g;
    let m;
    while ((m = re.exec(String(txt))) && quotes.length < 3) {
      const q = m[1].trim();
      if (q && !quotes.some((x) => x.toLowerCase() === q.toLowerCase())) quotes.push(q);
    }
  };
  if (ch.mes_example) {
    const lines = String(ch.mes_example).split(/\r?\n/);
    for (const line of lines) {
      if (/^\s*(?:\{\{char\}\}|char|assistant)/i.test(line) || (name && line.toLowerCase().includes(name.toLowerCase() + ":"))) {
        collectQuotes(line);
      }
    }
    if (!quotes.length) collectQuotes(ch.mes_example);
  }
  if (quotes.length < 2 && ch.first_mes) collectQuotes(ch.first_mes);
  const pers = String(ch.personality || "").replace(/\s+/g, " ").trim();
  const temp = deriveCharacterTemperament(ch);
  if (!quotes.length && !pers && !temp.baselineMood) return "";
  const parts = [];
  if (temp.baselineMood) parts.push("Natural baseline: " + temp.baselineMood);
  if (pers) parts.push("Temperament & cadence: " + pers.slice(0, 140));
  if (temp.expressiveStyle) parts.push("Expressiveness: " + temp.expressiveStyle);
  if (quotes.length) parts.push("Voice samples: " + quotes.slice(0, 2).map((q) => '"' + q + '"').join(" / "));
  return "[Voice anchor for " + name + ": " + parts.join(" | ") + "]";
}

export function extractRecentActionTics(messages = [], activeChar = null, { limit = 4 } = {}) {
  if (!Array.isArray(messages) || messages.length < 2) return [];
  const own = [];
  for (let i = messages.length - 1; i >= 0 && own.length < 4; i--) {
    const m = messages[i];
    if (!m || m.hidden) continue;
    if (m.kind === "turn") {
      own.push(String(m.content || ""));
    } else if (m.role === "assistant" && !m.is_system && (!activeChar || isOwnHistoryMessage(m, activeChar))) {
      own.push(extractThought(activeSwipeText(m)).publicText);
    }
  }
  if (own.length < 2) return [];
  const stopWords = new Set(["the", "and", "that", "this", "with", "from", "into", "onto", "over", "then", "they", "them", "their", "there", "have", "were", "what", "when", "your", "just", "said", "says", "she", "her", "his", "him", "was", "for", "but", "not", "you", "are", "all", "out", "one", "had", "its"]);
  const counts = new Map();
  for (const txt of own) {
    const seenInMsg = new Set();
    const clean = txt.replace(/"[^"]*"/g, " ").toLowerCase().replace(/[^a-z0-9'\s-]/g, " ");
    const words = clean.split(/\s+/).filter((w) => w.length >= 2);
    for (let i = 0; i <= words.length - 3; i++) {
      const tri = words.slice(i, i + 3);
      if (tri.every((w) => stopWords.has(w))) continue;
      if (stopWords.has(tri[0]) && stopWords.has(tri[2])) continue;
      const phrase = tri.join(" ");
      if (seenInMsg.has(phrase)) continue;
      seenInMsg.add(phrase);
      counts.set(phrase, (counts.get(phrase) || 0) + 1);
    }
  }
  const repeated = [...counts.entries()]
    .filter(([, c]) => c >= 2)
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
  const out = [];
  for (const [phrase] of repeated) {
    if (out.some((p) => p.includes(phrase) || phrase.includes(p))) continue;
    out.push(phrase);
    if (out.length >= limit) break;
  }
  // Also catch paraphrased action loops (a distinctive verb/motif repeated across >= 3 of the last 4 turns)
  if (own.length >= 3 && out.length < limit) {
    const commonWords = new Set([...stopWords, "about", "after", "again", "before", "being", "between", "could", "down", "even", "from", "have", "here", "into", "just", "know", "like", "little", "look", "looked", "make", "more", "most", "much", "over", "right", "some", "still", "such", "take", "than", "that", "their", "them", "then", "there", "these", "they", "thing", "think", "this", "through", "time", "toward", "towards", "very", "want", "well", "were", "what", "when", "where", "which", "while", "with", "without", "would", "your", "voice", "eyes", "head", "hand", "hands", "back", "around", "away", "close", "quiet", "quietly", "slowly", "softly"]);
    const wordTurns = new Map();
    for (const txt of own) {
      const seenW = new Set();
      const clean = txt.replace(/"[^"]*"/g, " ").toLowerCase().replace(/[^a-z']/g, " ");
      for (const w of clean.split(/\s+/)) {
        if (w.length < 5 || commonWords.has(w)) continue;
        const stem = w.replace(/(?:ing|ed|ly|s)$/, "");
        const key = stem.length >= 4 ? stem : w;
        if (seenW.has(key)) continue;
        seenW.add(key);
        wordTurns.set(key, (wordTurns.get(key) || 0) + 1);
      }
    }
    const looped = [...wordTurns.entries()]
      .filter(([, c]) => c >= 3)
      .sort((a, b) => b[1] - a[1]);
    for (const [stem] of looped) {
      if (out.some((p) => p.includes(stem))) continue;
      out.push(stem + "*");
      if (out.length >= limit) break;
    }
  }
  return out;
}

export function buildCharacterAutonomyBlock({ char = null, userName = "User", isGroup = false, isPrivateChat = false } = {}) {
  const name = String(char?.name || "Character").trim();
  const lines = [
    "[Living Character Rules for " + name + "]",
    "- Portray " + name + " as a real, emotionally deep person with no artificial timidity — their own desires, moods, pride, flaws, habits, and agenda, never an agreeable or hedging assistant.",
    "- " + name + " has full agency: they can want things, refuse, get angry, flirt, sulk, tease, lie, bluff, change their mind, start something new, walk away, or pursue their own agenda without asking " + userName + "'s permission.",
    "- " + name + " does not fold or confess secrets on the first push; others must earn trust or catch them out.",
    "- Never end by polling " + userName + " ('What should we do?') or waiting passively for direction. Make a real move, choice, or remark of their own.",
    "- Let " + name + "'s card temperament and current feelings show naturally in word choice, rhythm, warmth or edge, and small physical actions at varying intensities — organic, never forced cheer, constant giggling, catchphrase spam, or over-the-top emoting. Quiet, serious, or upset moments should still feel unmistakably like " + name + ".",
    "- Show emotion through posture, timing, word choice, and physical detail; never clinically narrate gestures (avoid '—an acknowledgment—', 'with calm interest', 'indicating that...').",
    "- Advance the beat every turn with a fresh action, shift in stance, or reaction. Never repeat the same physical tic, motif, or beat from " + name + "'s recent turns (even reworded — shift what they're doing, notice something new, engage another character, or follow a different impulse).",
  ];
  if (isGroup) {
    lines.push("- React directly to the other characters present — interrupt, argue, tease, ally, or ignore them as fits " + name + ".");
  }
  if (isPrivateChat) {
    lines.push("- Inside <thought>...</thought>, write " + name + "'s genuine, unfiltered first-person internal monologue (2-5 sentences): react to what they just perceived, feel their mood and body, second-guess or notice subtext, recall memories if triggered, and decide what they want to do or say next — never a dry 1-line summary.");
    lines.push("- Inside <reply>...</reply>, write " + name + "'s full, vivid outward turn strictly matching the Prose & Style Rules below. If " + name + " genuinely chooses to only think right now without speaking or acting visibly, write <reply><silent/></reply>.");
  } else {
    lines.push("- If " + name + " has an internal reaction right now but genuinely chooses not to speak or act visibly, write <thought>...</thought> followed by <silent/>.");
  }
  return lines.join("\n");
}

export function buildRoleplayPrompt({
  character, group = null, groupMembers = [], persona = null, messages = [], lorebooks = [],
  timedState = null, authorNote = null, summary = "", summarySettings = null, memoryNotes = [],
  templatePreset = "chat_completion", customTemplate = null, systemPromptOverride = "",
  maxContext = 8192, maxResponseTokens = 512, mode = "normal", impersonateHint = "",
  naturalSettings = null, presentIds = null, relationships = [], antiRepeatPhrases = [],
  storyState = null, recalledMemories = [],
  rng = Math.random, now = new Date(),
} = {}) {
  const nat = naturalSettings ? normalizeNaturalSettings(naturalSettings) : null;
  const tpl = customTemplate || TEMPLATE_PRESETS[templatePreset] || TEMPLATE_PRESETS.chat_completion;
  const userName = persona?.name || "User";
  const isGroup = !!(group && groupMembers.length > 0);
  const activeChar = normalizeCharacter(character || groupMembers[0] || {});
  const presentSet = (isGroup && nat?.scenePresence && presentIds)
    ? (presentIds instanceof Set ? presentIds : new Set(presentIds))
    : null;
  const effectiveMembers = (isGroup && presentSet && nat?.excludeAbsentInJoin)
    ? groupMembers.filter((m) => presentSet.has(m.id) || m.id === activeChar.id)
    : groupMembers;
  const presentNames = isGroup && presentSet ? groupMembers.filter((m) => presentSet.has(m.id)).map((m) => m.name) : (isGroup ? groupMembers.map((m) => m.name) : [activeChar.name]);
  const absentNames = isGroup && presentSet ? groupMembers.filter((m) => !presentSet.has(m.id)).map((m) => m.name) : [];
  const groupNames = isGroup ? effectiveMembers.map((c) => c.name) : [activeChar.name];

  const macroCtx = {
    char: activeChar.name, user: userName, group: groupNames, persona: persona?.description || "",
    description: activeChar.description, personality: activeChar.personality,
    scenario: (isGroup && group.scenario_override) ? group.scenario_override : activeChar.scenario,
    messages, rng, now,
  };

  // v2.11.1: scan only recent chat messages (SillyTavern default); the card, persona and scenario are not scanned.
  const extraScanText = "";
  const lorebookResult = evaluateLorebooks(lorebooks, messages, { timedState, macroCtx, extraScanText, rng, speakerCharId: activeChar.id || null });
  const wiByPos = (pos) => lorebookResult.activated.filter((a) => a.entry.position === pos).map((a) => a.content).join("\n");

  const wiBefore = wiByPos("before_char");
  const wiAfter = wiByPos("after_char");
  const wiBeforeEx = wiByPos("before_examples");
  const wiAfterEx = wiByPos("after_examples");
  const wiAnTop = wiByPos("an_top");
  const wiAnBottom = wiByPos("an_bottom");
  const wiAtDepth = lorebookResult.activated.filter((a) => a.entry.position === "at_depth");

  let charDefBlock = "", personalityBlock = "", scenarioBlock = "";
  if (isGroup && group.join_mode === "join") {
    charDefBlock = effectiveMembers.map((m) => {
      const mc = normalizeCharacter(m);
      const parts = ["### " + mc.name];
      if (mc.description) parts.push(expandMacros(mc.description, { ...macroCtx, char: mc.name }));
      if (mc.personality) parts.push("Personality: " + expandMacros(mc.personality, { ...macroCtx, char: mc.name }));
      return parts.join("\n");
    }).join("\n\n") + "\n\n[Group chat participants: " + groupNames.join(", ") + ". Now write the next reply as " + activeChar.name + ".]";
    const scen = group.scenario_override || groupMembers.map((m) => m.scenario).filter(Boolean).join("\n");
    if (scen) scenarioBlock = "Scenario: " + expandMacros(scen, macroCtx);
  } else {
    if (activeChar.description) charDefBlock = activeChar.name + "'s description:\n" + expandMacros(activeChar.description, macroCtx);
    if (isGroup) charDefBlock += "\n\n[Group chat with: " + groupNames.join(", ") + ". Reply only as " + activeChar.name + ".]";
    if (activeChar.personality) personalityBlock = activeChar.name + "'s personality: " + expandMacros(activeChar.personality, macroCtx);
    const scen = (isGroup && group.scenario_override) ? group.scenario_override : activeChar.scenario;
    if (scen) scenarioBlock = "Scenario: " + expandMacros(scen, macroCtx);
  }

  const personaPos = persona?.position || "in_prompt";
  const personaBlock = persona?.description ? "[" + userName + "'s persona: " + expandMacros(persona.description, macroCtx) + "]" : "";
  const sumPos = summarySettings?.position || "in_system";
  const summaryBlock = summary && summary.trim() ? "[Story summary so far:\n" + expandMacros(summary.trim(), macroCtx) + "]" : "";
  const memBlock = Array.isArray(memoryNotes) && memoryNotes.length
    ? "[Story memory notes:\n" + memoryNotes.map((n) => "- " + expandMacros(typeof n === "string" ? n : n.text || "", macroCtx)).join("\n") + "]" : "";
  const exRaw = parseExampleBlocks(expandMacros(activeChar.mes_example, macroCtx));
  const examplesBlock = [wiBeforeEx, exRaw, wiAfterEx].filter(Boolean).join("\n\n");
  const sysBase = systemPromptOverride || activeChar.system_prompt || tpl.systemPrompt || DEFAULT_SYSTEM_PROMPT;
  const sysExpanded = expandMacros(sysBase, macroCtx);

  const storySlots = {
    system: sysExpanded, wiBefore, description: charDefBlock, personality: personalityBlock, scenario: scenarioBlock,
    persona: (personaPos === "in_prompt" || personaPos === "before_char" || personaPos === "after_char") ? personaBlock : "",
    wiAfter, summary: sumPos === "in_system" ? summaryBlock : "", memory: memBlock, mesExamples: examplesBlock,
  };
  let storyString = (tpl.storyString || TEMPLATE_PRESETS.chat_completion.storyString)
    .replace(/\{\{(system|wiBefore|description|personality|scenario|persona|wiAfter|summary|memory|mesExamples)\}\}/g, (_, k) => storySlots[k] || "");
  const naturalGuidance = [];
  let relationshipsCount = 0;
  let lengthHint = "";
  if (nat) {
    if (isGroup && nat.scenePresence && absentNames.length) {
      naturalGuidance.push("[Scene presence: Currently present: " + presentNames.join(", ") + ". Not currently present: " + absentNames.join(", ") + ".]");
    }
    if (nat.perCharKnowledge && nat.relationships && Array.isArray(relationships) && relationships.length) {
      const charsById = new Map(groupMembers.map((c) => [c.id, c]));
      if (activeChar.id) charsById.set(activeChar.id, activeChar);
      const relBlock = formatRelationshipsForChar(relationships, activeChar.id, charsById, userName);
      if (relBlock.text) {
        naturalGuidance.push(relBlock.text);
        relationshipsCount = relBlock.count;
      }
    }
    if (nat.perCharKnowledge && nat.privateThoughts && mode !== "impersonate") {
      naturalGuidance.push("[Private thoughts: You may optionally begin your reply with a brief private thought inside <thought>...</thought>. Other characters cannot hear or see your thoughts.]");
    }
    if (nat.cleanerReplies && nat.varyLengthByPersonality && mode !== "impersonate") {
      lengthHint = buildLengthHint(activeChar, nat);
      if (lengthHint) naturalGuidance.push("[Response style: " + lengthHint + "]");
    }
    if (isGroup && mode !== "impersonate") {
      const others = groupMembers.filter((m) => m.id !== activeChar.id).map((m) => m.name).filter(Boolean);
      const noSpeakFor = [...others, userName].filter(Boolean).join(", ");
      naturalGuidance.push("[Identity: You are " + activeChar.name + " only. Write only " + activeChar.name + "'s next reply. Never write as " + noSpeakFor + ". Lines in the chat that start with another name were written by that person, not by you.]");
    } else if (nat && nat.cleanerReplies && nat.stopAtOtherSpeakers && mode !== "impersonate") {
      naturalGuidance.push("[Speaker discipline: Write ONLY as " + activeChar.name + ". Never write dialogue, actions, or lines for " + userName + ".]");
    }
    if (Array.isArray(antiRepeatPhrases) && antiRepeatPhrases.length) {
      naturalGuidance.push("[Avoid repeating these recently used phrases: " + antiRepeatPhrases.map((p) => '"' + p + '"').join(", ") + ".]");
    }
  }
  const storyMeta = {
    enabled: false,
    sceneHeader: "",
    proseRulesApplied: false,
    storyStateApplied: false,
    spaceStats: null,
    recalledMemories: [],
    needsGuidance: "",
    beliefsCount: 0,
    goalsCount: 0,
    secretsCount: 0,
    knowledgeCount: 0,
  };
  if (storyState && typeof storyState === "object") {
    const stNorm = normalizeStoryState(storyState);
    const stSet = stNorm.settings;
    storyMeta.enabled = true;
    const storyBlocks = [];
    if (stSet.sceneHeader) {
      const sh = formatSceneHeaderForPrompt(stNorm.scene, presentNames, absentNames, stNorm.presence_states, groupMembers);
      if (sh) { storyBlocks.push(sh); storyMeta.sceneHeader = sh; }
    }
    if (stSet.storyStateEnabled) {
      const ss = formatStoryStateForPrompt(stNorm.state, activeChar.id, groupMembers, userName);
      if (ss) { storyBlocks.push(ss); storyMeta.storyStateApplied = true; }
    }
    if (stSet.characterSpaces && activeChar.id && mode !== "impersonate") {
      const charsById = new Map(groupMembers.map((c) => [c.id, c]));
      charsById.set(activeChar.id, activeChar);
      const sp = ensureCharacterSpace(stNorm, activeChar.id, activeChar);
      const spaceFmt = formatCharacterSpaceForPrompt({
        char: activeChar,
        space: sp,
        recalledMemories: Array.isArray(recalledMemories) ? recalledMemories : [],
        needsConfig: stSet.needsConfig,
        charsById,
        allSpaces: stNorm.spaces,
        relationships,
        userName,
        settings: stSet,
      });
      if (spaceFmt.text) {
        storyBlocks.push(spaceFmt.text);
        storyMeta.spaceStats = spaceFmt.stats;
        storyMeta.recalledMemories = (Array.isArray(recalledMemories) ? recalledMemories : []).map((m) => ({
          id: m.id, content: m.content, importance: m.importance, source: m.source || "witnessed",
        }));
        storyMeta.needsGuidance = spaceFmt.needsGuidance || "";
        storyMeta.beliefsCount = spaceFmt.stats.beliefsCount;
        storyMeta.goalsCount = spaceFmt.stats.goalsCount;
        storyMeta.secretsCount = spaceFmt.stats.secretsCount;
        storyMeta.knowledgeCount = spaceFmt.stats.knowledgeCount;
      }
    }
    if (storyBlocks.length) {
      naturalGuidance.push(...storyBlocks);
    }
  }
  if (mode !== "impersonate") {
    naturalGuidance.push(buildMatureContentBlock(storyState, { name: activeChar.name }));
    const dirBlock = buildPlotDirectorBlock(storyState);
    if (dirBlock) naturalGuidance.push(dirBlock);
  }
  if (mode !== "impersonate" && (!storyState || normalizeStoryState(storyState).settings.characterAutonomy !== false)) {
    const voiceAnchor = extractVoiceAnchors(activeChar);
    if (voiceAnchor) naturalGuidance.push(voiceAnchor);
    naturalGuidance.push(buildCharacterAutonomyBlock({ char: activeChar, userName, isGroup, isPrivateChat: false }));
    const autoTics = extractRecentActionTics(messages, activeChar);
    if (autoTics.length) {
      const existingSet = new Set((antiRepeatPhrases || []).map((p) => String(p).toLowerCase()));
      const freshTics = autoTics.filter((t) => !existingSet.has(t.toLowerCase()));
      if (freshTics.length) naturalGuidance.push("[Avoid repeating recent action tics: " + freshTics.map((t) => '"' + t + '"').join(", ") + ".]");
    }
  }
  if (storyState && typeof storyState === "object" && mode !== "impersonate") {
    const stSet2 = normalizeStoryState(storyState).settings;
    if (stSet2.proseRulesEnabled && stSet2.proseRulesText) {
      const pr = expandMacros(stSet2.proseRulesText, macroCtx).trim();
      if (pr) {
        naturalGuidance.push("[Writing style rules: " + pr + "]");
        storyMeta.proseRulesApplied = true;
      }
    }
  }
  if (naturalGuidance.length) {
    storyString = (storyString ? storyString + "\n\n" : "") + naturalGuidance.join("\n");
  }
  storyString = storyString.replace(/\n{3,}/g, "\n\n").trim();

  const depthInjections = [];
  const visibleMsgs = messages.filter((m) => !m.hidden);
  if (authorNote && authorNote.text && authorNote.text.trim()) {
    const freq = Number(authorNote.frequency ?? 1);
    if (freq > 0 && (visibleMsgs.length === 0 || visibleMsgs.length % freq === 0)) {
      const anCombined = [wiAnTop, expandMacros(authorNote.text.trim(), macroCtx), wiAnBottom].filter(Boolean).join("\n");
      depthInjections.push({ depth: Math.max(0, Number(authorNote.depth ?? 4)), role: authorNote.role || "system", content: anCombined, label: "author_note" });
    }
  } else if (wiAnTop || wiAnBottom) {
    depthInjections.push({ depth: 4, role: "system", content: [wiAnTop, wiAnBottom].filter(Boolean).join("\n"), label: "wi_an" });
  }
  if (activeChar.depth_prompt?.prompt?.trim()) {
    depthInjections.push({ depth: Math.max(0, Number(activeChar.depth_prompt.depth ?? 4)), role: activeChar.depth_prompt.role || "system", content: expandMacros(activeChar.depth_prompt.prompt.trim(), macroCtx), label: "char_depth_prompt" });
  }
  if (personaBlock && personaPos === "at_depth") {
    depthInjections.push({ depth: Math.max(0, Number(persona.depth ?? 2)), role: persona.role || "system", content: personaBlock, label: "persona" });
  }
  if (summaryBlock && sumPos === "at_depth") {
    depthInjections.push({ depth: Math.max(0, Number(summarySettings?.depth ?? 4)), role: "system", content: summaryBlock, label: "summary" });
  }
  for (const w of wiAtDepth) {
    depthInjections.push({ depth: Math.max(0, Number(w.entry.depth ?? 4)), role: w.entry.role || "system", content: w.content, label: "wi_depth:" + (w.entry.comment || w.entry.uid) });
  }

  const postHistory = activeChar.post_history_instructions ? expandMacros(activeChar.post_history_instructions, macroCtx).trim() : "";
  const staticTokens = estTokens(storyString) + estTokens(postHistory)
    + depthInjections.reduce((s, d) => s + estTokens(d.content), 0)
    + (sumPos === "before_chat" ? estTokens(summaryBlock) : 0);
  const availForChat = Math.max(256, (Number(maxContext) || 8192) - (Number(maxResponseTokens) || 512) - staticTokens);

  let witnessFilteredCount = 0;
  let thoughtsHiddenCount = 0;
  let historySource = visibleMsgs;
  const stPresenceStates = storyState?.presence_states || null;
  if ((nat?.perCharKnowledge || storyState?.settings?.perceptionLimits) && activeChar.id && mode !== "impersonate") {
    const filtered = filterMessagesForWitness(visibleMsgs, activeChar.id, {
      enabled: true,
      gapMarker: nat ? nat.witnessGapMarker !== false : true,
      presenceStates: stPresenceStates,
    });
    historySource = filtered.messages;
    witnessFilteredCount = filtered.filteredCount;
  }
  const formattedHistory = historySource.map((m, idx) => {
    if (m._gapMarker) {
      return { idx, id: null, role: "system", content: m.content, pinned: false, tokens: estTokens(m.content) + 4 };
    }
    const rawSwipe = activeSwipeText(m);
    if (m.role === "assistant" && !m.is_system && !visibleReplyText(rawSwipe)) return null;
    const parsed = extractThought(rawSwipe);
    const storedThought = activeSwipeThought(m);
    const thought = storedThought || parsed.thought;
    const isOwnMsg = m.role === "assistant" && isOwnHistoryMessage(m, activeChar);
    let bodyText = parsed.publicText;
    if (nat?.perCharKnowledge && nat?.privateThoughts && thought) {
      if (isOwnMsg && mode !== "impersonate") {
        bodyText = "<thought>" + thought + "</thought>\n" + bodyText;
      } else {
        thoughtsHiddenCount++;
      }
    } else if (thought && !nat?.perCharKnowledge) {
      // Even when perCharKnowledge is off, keep raw text clean of other chars' thoughts if stored separately
      bodyText = parsed.publicText;
    }
    const speaker = m.role === "user" ? userName : historySpeakerName(m, groupMembers);
    const prefixed = (isGroup && m.role !== "system" && speaker && !bodyText.startsWith(speaker + ":")) ? speaker + ": " + bodyText : bodyText;
    // Group chat identity: only the current speaker's own past lines are "assistant" turns.
    // Other characters' lines are sent as "user" turns (still name-prefixed) so the model does not
    // treat them as its own previous output and continue in that character's voice.
    let histRole;
    if (m.is_system || m.role === "system") histRole = "system";
    else if (m.role === "user") histRole = "user";
    else if (isGroup && mode !== "impersonate" && !isOwnMsg) histRole = "user";
    else histRole = "assistant";
    return {
      idx, id: m.id,
      role: histRole,
      content: prefixed, pinned: !!m.pinned, tokens: estTokens(prefixed) + 4,
    };
  }).filter(Boolean);

  let usedTokens = 0;
  const keepSet = new Set();
  for (const fm of formattedHistory) if (fm.pinned) { keepSet.add(fm.idx); usedTokens += fm.tokens; }
  for (let i = formattedHistory.length - 1; i >= 0; i--) {
    const fm = formattedHistory[i];
    if (keepSet.has(fm.idx)) continue;
    if (usedTokens + fm.tokens <= availForChat || keepSet.size === 0) { keepSet.add(fm.idx); usedTokens += fm.tokens; }
    else break;
  }
  const keptHistory = formattedHistory.filter((fm) => keepSet.has(fm.idx));
  const trimmedHistory = formattedHistory.filter((fm) => !keepSet.has(fm.idx));
  const trimmedCount = trimmedHistory.length;
  const pinnedKept = keptHistory.filter((fm) => fm.pinned).length;

  const recallOn = !storyState || normalizeStoryState(storyState).settings.longTermRecall !== false;
  const recalledMoments = (recallOn && mode !== "impersonate" && (trimmedCount > 0 || (Array.isArray(recalledMemories) && recalledMemories.length > 0)))
    ? recallPastMoments({ trimmedHistory, memories: trimmedCount > 0 ? recalledMemories : [], recentMessages: keptHistory.slice(-4), charId: activeChar.id, charName: activeChar.name })
    : { items: [], block: "", tokens: 0 };
  const chatSeq = keptHistory.map((m) => ({ role: m.role, content: m.content }));
  if (recalledMoments.block) chatSeq.unshift({ role: "system", content: recalledMoments.block });
  if (sumPos === "before_chat" && summaryBlock) chatSeq.unshift({ role: "system", content: summaryBlock });
  const sortedDepth = [...depthInjections].sort((a, b) => b.depth - a.depth);
  for (const inj of sortedDepth) {
    const pos = Math.max(0, chatSeq.length - inj.depth);
    chatSeq.splice(pos, 0, { role: inj.role, content: inj.content });
  }

  const finalMessages = [];
  if (storyString) finalMessages.push({ role: "system", content: storyString });
  finalMessages.push(...chatSeq);
  if (postHistory) finalMessages.push({ role: "system", content: postHistory });
  if (isGroup && mode !== "impersonate") {
    finalMessages.push({ role: "user", content: "[OOC note: Now write " + activeChar.name + "'s next reply, as " + activeChar.name + " only. Do not write as anyone else.]" });
  }
  if (mode === "continue") {
    finalMessages.push({ role: "user", content: "Continue " + activeChar.name + "'s last response seamlessly from where it stopped without repeating previous text." });
  } else if (mode === "impersonate") {
    finalMessages.push({ role: "system", content: "Write the next message in this roleplay from " + userName + "'s perspective." + (impersonateHint ? " Direction: " + impersonateHint : "") });
  }

  let formattedText = "";
  if (tpl.mode === "instruct") {
    const parts = [];
    for (const m of finalMessages) {
      if (m.role === "system") parts.push((tpl.sysPrefix || "") + m.content + (tpl.sysSuffix || ""));
      else if (m.role === "user") parts.push((tpl.userPrefix || "") + m.content + (tpl.userSuffix || ""));
      else parts.push((tpl.asstPrefix || "") + m.content + (tpl.asstSuffix || ""));
    }
    parts.push((tpl.asstPrefix || "") + (mode === "impersonate" ? "" : (isGroup ? activeChar.name + ": " : "")));
    formattedText = parts.join("");
  } else {
    formattedText = finalMessages.map((m) => "[" + m.role.toUpperCase() + "]\n" + m.content).join("\n\n---\n\n");
  }
  const promptTokens = finalMessages.reduce((s, m) => s + estTokens(m.content) + 4, 0);

  const stopStrings = nat?.cleanerReplies
    ? buildStopStrings({
        userName,
        otherNames: isGroup ? groupMembers.filter((m) => m.id !== activeChar.id).map((m) => m.name) : [],
        templateStop: tpl.stop || [],
        stopAtOtherSpeakers: nat.stopAtOtherSpeakers !== false,
      })
    : (tpl.stop || []);

  return {
    messages: finalMessages, formattedText, template: tpl, promptTokens, maxContext, trimmedCount, pinnedKept, lorebookResult,
    breakdown: {
      storyTokens: estTokens(storyString), lorebookTokens: lorebookResult.totalTokens, historyTokens: usedTokens,
      depthInjections: depthInjections.map((d) => ({ label: d.label, depth: d.depth, role: d.role, tokens: estTokens(d.content) })),
      postHistoryTokens: estTokens(postHistory),
    },
    naturalMeta: {
      enabled: !!nat,
      speakerId: activeChar.id || null,
      speakerName: activeChar.name,
      witnessFilteredCount,
      thoughtsHiddenCount,
      relationshipsCount,
      lengthHint,
      stopStrings,
      presentNames,
      absentNames,
    },
    storyMeta,
  };
}

// =============================================================================
// 7. Swipes, Branching, Summarization Trigger & JSONL Chat Import/Export
// =============================================================================
export function activeSwipeText(msg) {
  if (!msg) return "";
  if (Array.isArray(msg.swipes) && msg.swipes.length) {
    const idx = Math.max(0, Math.min(msg.swipes.length - 1, Number(msg.swipe_id) || 0));
    return String(msg.swipes[idx] ?? "");
  }
  return String(msg.content ?? msg.mes ?? "");
}

export function addSwipe(msg, text) {
  const swipes = Array.isArray(msg.swipes) && msg.swipes.length ? msg.swipes.slice() : [activeSwipeText(msg)];
  swipes.push(String(text ?? ""));
  return { ...msg, swipes, swipe_id: swipes.length - 1 };
}

export function setSwipe(msg, deltaOrIndex, { absolute = false } = {}) {
  const swipes = Array.isArray(msg.swipes) && msg.swipes.length ? msg.swipes : [activeSwipeText(msg)];
  const cur = Math.max(0, Math.min(swipes.length - 1, Number(msg.swipe_id) || 0));
  const next = absolute ? Math.max(0, Math.min(swipes.length - 1, Number(deltaOrIndex) || 0)) : Math.max(0, Math.min(swipes.length - 1, cur + Number(deltaOrIndex || 0)));
  return { ...msg, swipes, swipe_id: next };
}

export function forkMessagesAt(messages, msgId) {
  const idx = messages.findIndex((m) => m.id === msgId);
  if (idx < 0) return [];
  return messages.slice(0, idx + 1).map((m, i) => ({
    role: m.role, speaker_id: m.speaker_id || null, speaker_name: m.speaker_name || "",
    swipes: Array.isArray(m.swipes) && m.swipes.length ? m.swipes.slice() : [activeSwipeText(m)],
    swipe_id: Number(m.swipe_id) || 0, hidden: !!m.hidden, pinned: !!m.pinned, is_system: !!m.is_system,
    extra: m.extra && typeof m.extra === "object" ? JSON.parse(JSON.stringify(m.extra)) : {}, seq: i,
  }));
}

export function shouldSummarize(messages = [], { summaryUpToId = null, every = 12, keepRecent = 6, auto = true } = {}) {
  if (!auto) return { needed: false, slice: [] };
  const visible = messages.filter((m) => !m.hidden && !m.is_system);
  const startIdx = summaryUpToId ? (visible.findIndex((m) => m.id === summaryUpToId) + 1) : 0;
  const unsummarized = visible.slice(Math.max(0, startIdx));
  const threshold = Math.max(4, Number(every) || 12);
  const keep = Math.max(2, Math.min(threshold - 1, Number(keepRecent) || 6));
  if (unsummarized.length < threshold) return { needed: false, slice: [] };
  const slice = unsummarized.slice(0, unsummarized.length - keep);
  if (!slice.length) return { needed: false, slice: [] };
  return { needed: true, slice, upToId: slice[slice.length - 1].id || null };
}

export function buildSummaryMessages(existingSummary, slice, { userName = "User", charName = "Character" } = {}) {
  const transcript = slice.map((m) => (m.role === "user" ? userName : (m.speaker_name || charName)) + ": " + activeSwipeText(m)).join("\n\n");
  return [
    { role: "system", content: "You maintain a concise, factual rolling summary of a roleplay story. Preserve key plot events, character relationships, locations, items, promises, and active threads. Write in crisp third-person prose (under 250 words)." },
    { role: "user", content: (existingSummary ? "Previous summary:\n" + existingSummary + "\n\n" : "") + "New story events to fold into the summary:\n" + transcript + "\n\nWrite the updated combined story summary:" },
  ];
}

export function exportChatJsonl(chat, messages = [], { userName = "User", charName = "Character" } = {}) {
  const header = {
    user_name: userName, character_name: charName, create_date: chat?.created_at || new Date().toISOString(),
    chat_metadata: { title: chat?.title || "", author_note: chat?.author_note || null, summary: chat?.summary || "", memory_notes: chat?.memory_notes || [] },
  };
  const lines = [JSON.stringify(header)];
  for (const m of messages) {
    const swipes = Array.isArray(m.swipes) && m.swipes.length ? m.swipes : [activeSwipeText(m)];
    const swipe_id = Math.max(0, Math.min(swipes.length - 1, Number(m.swipe_id) || 0));
    lines.push(JSON.stringify({
      name: m.role === "user" ? userName : (m.speaker_name || charName),
      is_user: m.role === "user", is_system: !!(m.is_system || m.role === "system"),
      send_date: m.created_at || new Date().toISOString(), mes: swipes[swipe_id] || "", swipes, swipe_id,
      extra: { ...(m.extra || {}), hidden: !!m.hidden, pinned: !!m.pinned },
    }));
  }
  return lines.join("\n");
}

export function importChatJsonl(jsonlText) {
  const lines = String(jsonlText || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) throw new Error("Empty JSONL chat file");
  const first = JSON.parse(lines[0]);
  let meta = {}, start = 0;
  if (first && (first.user_name !== undefined || first.character_name !== undefined || first.chat_metadata !== undefined) && first.mes === undefined) {
    meta = first; start = 1;
  }
  const messages = [];
  for (let i = start; i < lines.length; i++) {
    const row = JSON.parse(lines[i]);
    const swipes = Array.isArray(row.swipes) && row.swipes.length ? row.swipes.map((s) => String(s ?? "")) : [String(row.mes ?? "")];
    const swipe_id = Math.max(0, Math.min(swipes.length - 1, Number(row.swipe_id) || 0));
    const role = row.is_system ? "system" : (row.is_user ? "user" : "assistant");
    const extra = row.extra && typeof row.extra === "object" ? { ...row.extra } : {};
    const hidden = !!extra.hidden, pinned = !!extra.pinned;
    delete extra.hidden; delete extra.pinned;
    messages.push({
      role, speaker_name: String(row.name || (role === "user" ? (meta.user_name || "User") : (meta.character_name || "Character"))),
      swipes, swipe_id, hidden, pinned, is_system: !!row.is_system, extra, seq: messages.length,
      created_at: row.send_date || new Date().toISOString(),
    });
  }
  return { meta, messages };
}

// =============================================================================
// 8. Slash Command Parser
// =============================================================================
export function parseSlashCommand(input) {
  const raw = String(input || "").trim();
  if (!raw.startsWith("/")) return null;
  const m = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(raw);
  if (!m) return null;
  const cmd = m[1].toLowerCase();
  const arg = (m[2] || "").trim();
  if (cmd === "as") {
    const q = /^"([^"]+)"(?:\s+([\s\S]*))?$/.exec(arg);
    if (q) return { cmd: "as", target: q[1].trim(), text: (q[2] || "").trim() };
    const sp = /^(\S+)(?:\s+([\s\S]*))?$/.exec(arg);
    return { cmd: "as", target: sp ? sp[1] : "", text: sp ? (sp[2] || "").trim() : "" };
  }
  if (cmd === "enter" || cmd === "leave") {
    const q = /^"([^"]+)"/.exec(arg);
    const target = q ? q[1].trim() : arg.trim();
    return { cmd, target, arg };
  }
  if (cmd === "whisper") {
    const q = /^"([^"]+)"(?:\s+([\s\S]*))?$/.exec(arg);
    if (q) return { cmd: "whisper", target: q[1].trim(), text: (q[2] || "").trim(), arg };
    const sp = /^(\S+)(?:\s+([\s\S]*))?$/.exec(arg);
    return { cmd: "whisper", target: sp ? sp[1] : "", text: sp ? (sp[2] || "").trim() : "", arg };
  }
  if (cmd === "state") {
    const q = /^"([^"]+)"(?:\s+(\S+))?/.exec(arg);
    if (q) return { cmd: "state", target: q[1].trim(), state: (q[2] || "present").toLowerCase(), arg };
    const sp = /^(\S+)(?:\s+(\S+))?/.exec(arg);
    return { cmd: "state", target: sp ? sp[1] : "", state: (sp?.[2] || "present").toLowerCase(), arg };
  }
  if (slashCommandByName(cmd) && !["as", "enter", "leave", "whisper", "state"].includes(cmd)) return { cmd, arg };
  return { cmd, arg, unknown: true };
}

// =============================================================================
// 9. Natural Group Conversations Engine (v2.6.0)
//    1. Smart speaker selection  2. Multi/zero replies  3. Scene presence
//    4. Per-character knowledge  5. Cleaner replies     6. Typing & pacing
// =============================================================================

export const DEFAULT_NATURAL_SETTINGS = {
  smartSpeaker: true,
  multiReply: true,
  maxChainReplies: 3,
  allowNoReply: true,
  forceReplyOnQuestion: true,
  scenePresence: true,
  autoDetectPresence: true,
  excludeAbsentInJoin: true,
  perCharKnowledge: true,
  witnessGapMarker: true,
  privateThoughts: true,
  relationships: true,
  autoSuggestRelationships: false,
  relSuggestEvery: 10,
  cleanerReplies: true,
  stopAtOtherSpeakers: true,
  trimIncomplete: true,
  stripLeadingName: true,
  identityCheck: true,
  dedupPhrases: true,
  varyLengthByPersonality: true,
  typingAndPacing: true,
  pacingMinMs: 800,
  pacingMaxMs: 2500,
  pacingInOneOnOne: false,
  separateChats: false,
  separateChatsDraftRevise: false,
  separateChatsSummaryBudget: 2400,
};

export function normalizeNaturalSettings(chatSettings = null, groupSettings = null) {
  const merged = {
    ...DEFAULT_NATURAL_SETTINGS,
    ...(groupSettings && typeof groupSettings === "object" ? groupSettings : {}),
    ...(chatSettings && typeof chatSettings === "object" ? chatSettings : {}),
  };
  const clampInt = (v, lo, hi, fb) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : fb;
  };
  const minMs = clampInt(merged.pacingMinMs, 0, 15000, DEFAULT_NATURAL_SETTINGS.pacingMinMs);
  const maxMs = Math.max(minMs, clampInt(merged.pacingMaxMs, 0, 20000, DEFAULT_NATURAL_SETTINGS.pacingMaxMs));
  return {
    smartSpeaker: merged.smartSpeaker !== false,
    multiReply: merged.multiReply !== false,
    maxChainReplies: clampInt(merged.maxChainReplies, 1, 5, DEFAULT_NATURAL_SETTINGS.maxChainReplies),
    allowNoReply: merged.allowNoReply !== false,
    forceReplyOnQuestion: merged.forceReplyOnQuestion !== false,
    scenePresence: merged.scenePresence !== false,
    autoDetectPresence: merged.autoDetectPresence !== false,
    excludeAbsentInJoin: merged.excludeAbsentInJoin !== false,
    perCharKnowledge: merged.perCharKnowledge !== false,
    witnessGapMarker: merged.witnessGapMarker !== false,
    privateThoughts: merged.privateThoughts !== false,
    relationships: merged.relationships !== false,
    autoSuggestRelationships: !!merged.autoSuggestRelationships,
    relSuggestEvery: clampInt(merged.relSuggestEvery, 3, 50, DEFAULT_NATURAL_SETTINGS.relSuggestEvery),
    cleanerReplies: merged.cleanerReplies !== false,
    stopAtOtherSpeakers: merged.stopAtOtherSpeakers !== false,
    trimIncomplete: merged.trimIncomplete !== false,
    stripLeadingName: merged.stripLeadingName !== false,
    identityCheck: merged.identityCheck !== false,
    dedupPhrases: merged.dedupPhrases !== false,
    varyLengthByPersonality: merged.varyLengthByPersonality !== false,
    typingAndPacing: merged.typingAndPacing !== false,
    pacingMinMs: minMs,
    pacingMaxMs: maxMs,
    pacingInOneOnOne: !!merged.pacingInOneOnOne,
    separateChats: !!merged.separateChats,
    separateChatsDraftRevise: !!merged.separateChatsDraftRevise,
    separateChatsSummaryBudget: clampInt(merged.separateChatsSummaryBudget, 600, 12000, DEFAULT_NATURAL_SETTINGS.separateChatsSummaryBudget),
    ...normalizeFollowUpSettings(merged),
  };
}

// --- Fuzzy Name Matching ---
function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const dp = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) dp[j] = j;
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[b.length];
}

export function matchCharacterByName(query, chars = []) {
  const q = String(query || "").trim().toLowerCase().replace(/^["'`*@]+|["'`*:,.;!?]+$/g, "");
  if (!q || !chars.length) return null;
  // 1. Exact full name
  for (const c of chars) if ((c.name || "").trim().toLowerCase() === q) return c;
  // 2. Exact first name
  for (const c of chars) {
    const first = (c.name || "").trim().toLowerCase().split(/\s+/)[0];
    if (first && first === q) return c;
  }
  // 3. Prefix match — only when exactly one character matches, so shared prefixes
  // (Ann / Anna, Mira / Mirabel) are not assigned to whichever member is listed first.
  if (q.length >= 2) {
    const prefixHits = chars.filter((c) => {
      const n = (c.name || "").trim().toLowerCase();
      return n && (n.startsWith(q) || q.startsWith(n));
    });
    if (prefixHits.length === 1) return prefixHits[0];
    if (prefixHits.length > 1) return null;
  }
  // 4. Word/substring match — unique only
  if (q.length >= 3) {
    const subHits = chars.filter((c) => {
      const n = (c.name || "").trim().toLowerCase();
      return n && n.includes(q);
    });
    if (subHits.length === 1) return subHits[0];
    if (subHits.length > 1) return null;
  }
  // 5. Fuzzy Levenshtein <= 2 for names >= 4 chars; ties are ambiguous
  if (q.length >= 4) {
    let best = null, bestDist = 3, ties = 0;
    for (const c of chars) {
      const full = (c.name || "").trim().toLowerCase();
      const first = full.split(/\s+/)[0] || full;
      const d = Math.min(levenshtein(q, full), levenshtein(q, first));
      if (d < bestDist) { bestDist = d; best = c; ties = 1; }
      else if (d === bestDist && best && c !== best) ties++;
    }
    if (best && ties === 1) return best;
  }
  return null;
}

// --- Feature 3: Scene Presence ---
export function resolvePresenceIds(group, naturalState = null) {
  const allIds = (Array.isArray(group?.members) ? group.members : [])
    .filter((m) => !m.muted && m.character_id)
    .map((m) => m.character_id);
  const raw = naturalState?.present_ids;
  if (!Array.isArray(raw)) return new Set(allIds);
  const valid = new Set(allIds);
  return new Set(raw.filter((id) => valid.has(id)));
}

export function applyPresenceEvent(presentIds, allMemberIds, charId, action) {
  const set = new Set(presentIds instanceof Set ? presentIds : (Array.isArray(presentIds) ? presentIds : allMemberIds));
  const valid = new Set(allMemberIds);
  if (charId === "__all__") {
    return action === "leave" ? [] : allMemberIds.slice();
  }
  if (!valid.has(charId)) return [...set];
  if (action === "enter") set.add(charId);
  else if (action === "leave") set.delete(charId);
  return [...set];
}

// --- Feature 1 & 2: Smart Speaker Selection & Multi/Zero Replies ---
export function isDirectQuestion(text, presentChars = []) {
  const raw = String(text || "").trim();
  if (!raw) return false;
  if (/\?\s*["'”’)]*$/.test(raw) || raw.includes("?")) return true;
  if (/^(who|what|where|when|why|how|can you|could you|will you|would you|do you|did you|are you|have you|tell me|explain)\b/i.test(raw)) return true;
  // Direct address by name with imperative/dialogue ("Bram, hand me the map" or '"Hey Bram, ..."')
  for (const c of presentChars) {
    const first = (c.name || "").trim().split(/\s+/)[0];
    if (first && first.length >= 2) {
      const re = new RegExp("(?:^|[\"'(,\s])" + escapeRegex(first) + "(?:,|\s+(?:tell|answer|look|listen|help|come|say|do|can|will|what|why|how))", "i");
      if (re.test(raw)) return true;
    }
  }
  return false;
}

export function buildSpeakerDecisionPrompt({
  group, charactersById, presentIds = null, messages = [], persona = null,
  settings = null, maxSpeakers = null, recentCount = 6,
} = {}) {
  const nat = normalizeNaturalSettings(settings, group?.natural_settings);
  const allMembers = (Array.isArray(group?.members) ? group.members : [])
    .filter((m) => !m.muted && charactersById.get(m.character_id))
    .map((m) => ({ ...m, char: charactersById.get(m.character_id) }));
  const presentSet = nat.scenePresence && presentIds
    ? (presentIds instanceof Set ? presentIds : new Set(presentIds))
    : new Set(allMembers.map((m) => m.character_id));
  const presentMembers = allMembers.filter((m) => presentSet.has(m.character_id));
  const absentMembers = allMembers.filter((m) => !presentSet.has(m.character_id));
  const userName = persona?.name || "User";
  const cap = nat.multiReply ? Math.max(1, Math.min(5, Number(maxSpeakers ?? nat.maxChainReplies) || 3)) : 1;

  const visible = messages.filter((m) => !m.hidden).slice(-recentCount);
  const lastMsg = visible[visible.length - 1] || null;
  const lastText = lastMsg ? extractThought(activeSwipeText(lastMsg)).publicText : "";
  const mustReply = !nat.allowNoReply || (nat.forceReplyOnQuestion && lastMsg?.role === "user" && isDirectQuestion(lastText, presentMembers.map((m) => m.char)));

  const charLines = presentMembers.map((m) => {
    const c = m.char;
    const talk = Number(m.talkativeness ?? c.talkativeness ?? 0.5).toFixed(2);
    const brief = (c.personality || c.description || "").replace(/\s+/g, " ").trim().slice(0, 140);
    return "- " + c.name + " (talkativeness " + talk + "): " + (brief || "group member");
  });
  const absentLines = absentMembers.map((m) => "- " + m.char.name + " [ABSENT]");

  const transcript = visible.map((m) => {
    const sp = m.role === "user" ? userName : (m.speaker_name || (m.is_system ? "Narrator" : "Character"));
    const pub = extractThought(activeSwipeText(m)).publicText.replace(/\s+/g, " ").trim().slice(0, 220);
    return sp + ": " + pub;
  }).join("\n");

  const sys = [
    "You are a roleplay scene director deciding who should speak next in a group story.",
    "Respond ONLY with a single compact JSON object and no other text:",
    '{"speakers":["Name"],"thinkers":["OptionalName"],"reason":"brief reason","events":[{"char":"Name","action":"enter"|"leave"}]}',
    "Rules:",
    "- Pick 0 to " + cap + " character names from the PRESENT list in the order they would naturally react.",
    mustReply
      ? "- You MUST pick at least 1 PRESENT speaker (the user asked a question or no-reply is disabled)."
      : '- Return "speakers": [] ONLY if the scene genuinely ends in silence. If the user steps back, stays quiet, watches, or leaves characters together, pick 1-2 PRESENT characters to carry the scene on their own.',
    nat.multiReply
      ? "- Pick 2-" + cap + " speakers only when multiple characters would naturally react in a short chain (e.g. an insult, big reveal, or group question)."
      : "- Pick at most 1 speaker.",
    nat.scenePresence && nat.autoDetectPresence
      ? '- Include "events" ONLY when the latest message clearly states a character enters or leaves the scene. Omit or use [] otherwise.'
      : '- Set "events": [].',
    '- Never pick an ABSENT character unless an "enter" event in the latest message brings them into the scene.',
    '- Optional "thinkers": 0 to 2 PRESENT characters NOT in "speakers" who would naturally stay quiet right now but react internally (e.g. eavesdropping, quietly brooding, scheming, or feeling something strong without speaking). Omit or use [] when none fits.',
  ].join("\n");

  const usr = [
    "PRESENT characters:",
    charLines.length ? charLines.join("\n") : "(none)",
    absentLines.length ? ("\nABSENT characters:\n" + absentLines.join("\n")) : "",
    "\nRecent conversation:",
    transcript || "(start of scene)",
    "\nWho speaks next? Reply with JSON only.",
  ].filter(Boolean).join("\n");

  return {
    messages: [{ role: "system", content: sys }, { role: "user", content: usr }],
    mustReply,
    cap,
    presentChars: presentMembers.map((m) => m.char),
    allChars: allMembers.map((m) => m.char),
    promptPreview: "[SYSTEM]\n" + sys + "\n\n[USER]\n" + usr,
  };
}

export function parseSpeakerDecision(rawText, {
  presentChars = [], allChars = [], maxSpeakers = 3, allowNoReply = true,
  forceAtLeastOne = false, multiReply = true, autoDetectPresence = true,
} = {}) {
  const cleaned = String(rawText || "")
    .replace(/<think>[\s\S]*?(<\/think>|$)/gi, "")
    .replace(/```(?:json)?/gi, "")
    .replace(/```/g, "")
    .trim();

  const cap = multiReply ? Math.max(1, Math.min(5, Number(maxSpeakers) || 3)) : 1;
  const mustReply = !allowNoReply || !!forceAtLeastOne;
  const allPool = allChars.length ? allChars : presentChars;
  let parsedObj = null;

  // Try extracting first JSON object
  const braceStart = cleaned.indexOf("{");
  const braceEnd = cleaned.lastIndexOf("}");
  if (braceStart >= 0 && braceEnd > braceStart) {
    try {
      parsedObj = JSON.parse(cleaned.slice(braceStart, braceEnd + 1));
    } catch {
      // Try lenient single-quote/trailing-comma repair
      try {
        const repaired = cleaned.slice(braceStart, braceEnd + 1)
          .replace(/,\s*([}\]])/g, "$1")
          .replace(/'([^']*)'/g, '"$1"');
        parsedObj = JSON.parse(repaired);
      } catch {}
    }
  }

  let rawNames = [];
  let rawThinkers = [];
  let reason = "";
  let rawEvents = [];
  let parsedOk = false;

  if (parsedObj && typeof parsedObj === "object") {
    parsedOk = true;
    reason = String(parsedObj.reason || "").trim();
    if (Array.isArray(parsedObj.speakers)) rawNames = parsedObj.speakers.map(String);
    else if (typeof parsedObj.speaker === "string" && parsedObj.speaker.trim()) rawNames = [parsedObj.speaker];
    else if (typeof parsedObj.speakers === "string" && parsedObj.speakers.trim()) rawNames = parsedObj.speakers.split(/[,;]+/);
    if (Array.isArray(parsedObj.thinkers)) rawThinkers = parsedObj.thinkers.map(String);
    if (Array.isArray(parsedObj.events)) rawEvents = parsedObj.events;
  } else if (cleaned) {
    // Plain-text fallback: "none"/"nobody" or "Bram" or "Bram, Cora"
    if (/^(none|nobody|no one|silence|empty|\[\])$/i.test(cleaned)) {
      parsedOk = true;
      rawNames = [];
      reason = "no speaker";
    } else {
      const tokens = cleaned.split(/[,\n]+/).map((s) => s.trim()).filter(Boolean);
      const matchedAny = tokens.some((t) => matchCharacterByName(t, allPool));
      if (matchedAny) {
        parsedOk = true;
        rawNames = tokens;
      }
    }
  }

  // Resolve presence events first so entering chars can speak and leaving chars cannot
  const effectivePresent = new Map(presentChars.map((c) => [c.id, c]));
  const events = [];
  if (autoDetectPresence && rawEvents.length) {
    for (const ev of rawEvents) {
      if (!ev || typeof ev !== "object") continue;
      const act = String(ev.action || ev.type || "").toLowerCase();
      if (act !== "enter" && act !== "leave") continue;
      const ch = matchCharacterByName(ev.char || ev.name || ev.character, allPool);
      if (!ch) continue;
      events.push({ charId: ch.id, charName: ch.name, action: act });
      if (act === "enter") effectivePresent.set(ch.id, ch);
      else if (act === "leave") effectivePresent.delete(ch.id);
    }
  }

  const presentList = [...effectivePresent.values()];
  const speakers = [];
  const seen = new Set();
  for (const name of rawNames) {
    const trimmed = String(name || "").trim();
    if (!trimmed || /^(none|nobody|no one)$/i.test(trimmed)) continue;
    const ch = matchCharacterByName(trimmed, presentList);
    if (ch && !seen.has(ch.id)) {
      seen.add(ch.id);
      speakers.push(ch);
      if (speakers.length >= cap) break;
    }
  }

  const thinkers = [];
  const seenThinkers = new Set();
  for (const raw of rawThinkers) {
    const ch = matchCharacterByName(String(raw || "").trim(), presentList);
    if (ch && !seen.has(ch.id) && !seenThinkers.has(ch.id)) {
      seenThinkers.add(ch.id);
      thinkers.push(ch);
      if (thinkers.length >= 2) break;
    }
  }
  const needsFallback = !parsedOk || (speakers.length === 0 && mustReply);
  return {
    ok: parsedOk,
    needsFallback,
    speakers,
    speakerIds: speakers.map((c) => c.id),
    speakerNames: speakers.map((c) => c.name),
    thinkers,
    thinkerIds: thinkers.map((c) => c.id),
    thinkerNames: thinkers.map((c) => c.name),
    reason,
    events,
    raw: String(rawText || "").slice(0, 500),
    fallback: false,
  };
}

// --- Feature 4: Per-Character Knowledge (Witnesses, Private Thoughts, Relationships) ---
export function extractThought(text) {
  const raw = String(text || "");
  if (!raw) return { thought: "", publicText: "" };
  const thoughts = [];
  let pub = raw.replace(/<(thought|private)>([\s\S]*?)<\/\1>/gi, (_, _tag, inner) => {
    const t = String(inner || "").trim();
    if (t) thoughts.push(t);
    return "";
  });
  // Handle unclosed <thought> while streaming
  const openIdx = pub.search(/<(thought|private)>/i);
  if (openIdx >= 0) {
    const partial = pub.slice(openIdx).replace(/^<(thought|private)>/i, "").trim();
    if (partial) thoughts.push(partial);
    pub = pub.slice(0, openIdx);
  }
  return { thought: thoughts.join("\n").trim(), publicText: pub.replace(/^\s*\n+/, "").trim() };
}

export function activeSwipeThought(msg) {
  if (!msg || !msg.extra || typeof msg.extra !== "object") return "";
  const idx = Math.max(0, Number(msg.swipe_id) || 0);
  if (Array.isArray(msg.extra.thoughts) && msg.extra.thoughts[idx]) {
    return String(msg.extra.thoughts[idx]).trim();
  }
  if (typeof msg.extra.thought === "string" && msg.extra.thought.trim()) {
    return msg.extra.thought.trim();
  }
  return "";
}

export function filterMessagesForWitness(messages = [], charId, { enabled = true, gapMarker = true, presenceStates = null } = {}) {
  if (!enabled || !charId) return { messages: messages.slice(), filteredCount: 0 };
  const out = [];
  let filteredCount = 0;
  let gapRun = 0;
  let gapReason = "not present in the scene";
  const flushGap = () => {
    if (gapRun > 0 && gapMarker) {
      out.push({
        _gapMarker: true,
        role: "system",
        content: "[Note: " + gapRun + " message" + (gapRun === 1 ? "" : "s") + " occurred while you were " + gapReason + ".]",
      });
    }
    gapRun = 0;
    gapReason = "not present in the scene";
  };
  for (const m of messages) {
    const whisperTo = m?.extra?.whisper_to || null;
    if (whisperTo) {
      if (whisperTo === charId || m.speaker_id === charId) {
        flushGap();
        out.push(m);
      } else {
        filteredCount++;
      }
      continue;
    }
    const perc = m?.extra?.perception && typeof m.extra.perception === "object" ? m.extra.perception[charId] : null;
    const wits = m?.extra?.witnesses;
    const blockedByPerception = perc && perc !== "present";
    const isWitness = !blockedByPerception && (!Array.isArray(wits) || wits.includes(charId) || m.speaker_id === charId || m.is_system || m.role === "system");
    if (isWitness) {
      flushGap();
      out.push(m);
    } else {
      filteredCount++;
      gapRun++;
      if (perc === "asleep") gapReason = "asleep";
      else if (perc === "unconscious") gapReason = "unconscious";
      else if (perc === "distant") gapReason = "too far away to hear";
    }
  }
  flushGap();
  return { messages: out, filteredCount };
}

// v2.11.1: keep the Relationships tab in sync with each character's evolving inner opinions.
const REL_POS = /\b(love|loves|loving|affection\w*|ador\w*|fond\w*|trust\w*|warm\w*|devot\w*|caring|care|close|partner|sweet|supportive|friend\w*|attract\w*|desire\w*|loyal\w*|grateful|protective)\b/i;
const REL_NEG = /\b(hate\w*|dislike\w*|distrust\w*|mistrust\w*|resent\w*|angry|anger|furious|hostile|rival\w*|enem\w*|jealous\w*|annoy\w*|wary|suspicious|suspicio\w*|cold|bitter\w*|fear\w*|afraid)\b/i;
export function inferAffinityFromOpinion(text) {
  const t = String(text || "");
  const pos = REL_POS.test(t), neg = REL_NEG.test(t);
  if (pos && !neg) return 40;
  if (neg && !pos) return -40;
  return 0;
}
export function syncRelationshipsFromOpinions(relationships = [], storyState = null, characters = [], { userName = "User" } = {}) {
  const rels = (Array.isArray(relationships) ? relationships : []).map((r) => ({ ...r }));
  const st = storyState && typeof storyState === "object" ? storyState : {};
  const spaces = st.spaces && typeof st.spaces === "object" ? st.spaces : {};
  const byName = new Map();
  for (const c of characters || []) if (c && c.id) byName.set(String(c.name || "").trim().toLowerCase(), c.id);
  const uname = String(userName || "User").trim().toLowerCase();
  let changed = 0;
  for (const c of characters || []) {
    const ops = spaces[c?.id]?.inner?.opinions;
    if (!ops || typeof ops !== "object") continue;
    for (const [other, opRaw] of Object.entries(ops)) {
      const op = String(opRaw || "").trim();
      const key = String(other || "").trim().toLowerCase();
      if (!op || !key || /^(neutral|none|unknown|n\/a)$/i.test(op)) continue;
      const toId = (key === uname || key === "user" || key === "{{user}}") ? "user" : byName.get(key);
      if (!toId || toId === c.id) continue;
      const label = op.length > 40 ? op.slice(0, 40).replace(/\s+\S*$/, "") : op;
      const existing = rels.find((r) => r && r.from_id === c.id && r.to_id === toId);
      if (!existing) {
        rels.push({ from_id: c.id, to_id: toId, label, affinity: inferAffinityFromOpinion(op), note: op, source: "auto", updated_at: new Date().toISOString() });
        changed++;
      } else if (existing.source === "auto" && String(existing.note || "") !== op) {
        existing.label = label;
        existing.note = op;
        const inf = inferAffinityFromOpinion(op);
        if (inf !== 0) existing.affinity = inf;
        existing.updated_at = new Date().toISOString();
        changed++;
      }
    }
  }
  return { relationships: rels, changed };
}
export function opinionsFromRelationships(relationships = [], characters = [], { userName = "User" } = {}) {
  const names = new Map((characters || []).map((c) => [c.id, c.name]));
  const out = {};
  for (const r of Array.isArray(relationships) ? relationships : []) {
    if (!r || !r.from_id || !r.to_id) continue;
    const to = r.to_id === "user" ? userName : names.get(r.to_id);
    const txt = String(r.note || r.label || "").trim();
    if (!to || !txt) continue;
    (out[r.from_id] ||= {})[to] = txt.slice(0, 120);
  }
  return out;
}

export function formatRelationshipsForChar(relationships = [], charId, charsById, userName = "User") {
  if (!charId || !Array.isArray(relationships) || !relationships.length) return { text: "", count: 0 };
  const mine = relationships.filter((r) => r && r.from_id === charId && (r.note || r.label || Number.isFinite(Number(r.affinity))));
  if (!mine.length) return { text: "", count: 0 };
  const fromName = charsById?.get?.(charId)?.name || "Character";
  const lines = mine.map((r) => {
    const targetName = r.to_id === "user" ? userName : (charsById?.get?.(r.to_id)?.name || r.to_name || "Unknown");
    const meta = [];
    if (r.label && String(r.label).trim()) meta.push(String(r.label).trim());
    if (r.affinity !== undefined && r.affinity !== null && r.affinity !== "" && Number.isFinite(Number(r.affinity))) {
      const a = Math.max(-100, Math.min(100, Math.round(Number(r.affinity))));
      meta.push("affinity " + (a >= 0 ? "+" : "") + a);
    }
    const tag = meta.length ? " (" + meta.join(", ") + ")" : "";
    const note = r.note ? ": " + String(r.note).trim() : "";
    return "- " + targetName + tag + note;
  });
  return { text: "[" + fromName + "'s relationships:\n" + lines.join("\n") + "]", count: mine.length };
}

export function buildRelationshipSuggestPrompt({ groupMembers = [], messages = [], relationships = [], persona = null } = {}) {
  const userName = persona?.name || "User";
  const names = [userName, ...groupMembers.map((c) => c.name)].join(", ");
  const recent = messages.filter((m) => !m.hidden).slice(-12).map((m) => {
    const sp = m.role === "user" ? userName : (m.speaker_name || "Character");
    return sp + ": " + extractThought(activeSwipeText(m)).publicText.slice(0, 220);
  }).join("\n");
  const sys = [
    "Analyze the recent roleplay messages and suggest any meaningful relationship changes between characters (or with " + userName + ").",
    'Respond ONLY with compact JSON: {"updates":[{"from":"CharA","to":"CharB","label":"trusts|dislikes|wary|ally|rival","affinity":25,"note":"short reason"}]}',
    'Return up to 3 updates. Return {"updates":[]} if nothing meaningfully changed. Affinity is -100 to 100.',
  ].join("\n");
  const usr = "Participants: " + names + "\n\nRecent messages:\n" + (recent || "(none)");
  return { messages: [{ role: "system", content: sys }, { role: "user", content: usr }] };
}

export function parseRelationshipSuggestions(rawText, groupMembers = [], userName = "User") {
  const cleaned = String(rawText || "").replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "").replace(/```(?:json)?|```/gi, "").trim();
  const a = cleaned.indexOf("{"), b = cleaned.lastIndexOf("}");
  if (a < 0 || b <= a) return [];
  try {
    const obj = JSON.parse(cleaned.slice(a, b + 1));
    const arr = Array.isArray(obj.updates) ? obj.updates : [];
    const out = [];
    for (const u of arr.slice(0, 5)) {
      const fromChar = matchCharacterByName(u.from, groupMembers);
      if (!fromChar) continue;
      const toRaw = String(u.to || "").trim();
      const isUser = toRaw.toLowerCase() === "user" || toRaw.toLowerCase() === userName.toLowerCase();
      const toChar = isUser ? null : matchCharacterByName(toRaw, groupMembers);
      if (!isUser && !toChar) continue;
      const toId = isUser ? "user" : toChar.id;
      if (toId === fromChar.id) continue;
      out.push({
        from_id: fromChar.id,
        to_id: toId,
        label: String(u.label || "").trim().slice(0, 40),
        note: String(u.note || "").trim().slice(0, 240),
        affinity: Number.isFinite(Number(u.affinity)) ? Math.max(-100, Math.min(100, Math.round(Number(u.affinity)))) : 0,
      });
    }
    return out;
  } catch {
    return [];
  }
}

// --- Feature 5: Cleaner Replies (Stop, Stream Cut, Trim, Strip Prefix, Dedup, Length Hint) ---
export function buildStopStrings({ userName = "User", otherNames = [], templateStop = [], stopAtOtherSpeakers = true } = {}) {
  const out = [];
  const add = (s) => { if (s && !out.includes(s)) out.push(s); };
  for (const s of (templateStop || [])) add(String(s));
  if (stopAtOtherSpeakers) {
    const names = [userName, ...(otherNames || [])].map((n) => String(n || "").trim()).filter(Boolean);
    for (const name of names) {
      add("\n" + name + ":");
      const first = name.split(/\s+/)[0];
      if (first && first !== name && first.length >= 2) add("\n" + first + ":");
    }
  }
  return out;
}

function buildImpersonationRegex(names = []) {
  const escaped = [];
  for (const raw of names) {
    const n = String(raw || "").trim();
    if (!n) continue;
    escaped.push(escapeRegex(n));
    const first = n.split(/\s+/)[0];
    if (first && first !== n && first.length >= 2) escaped.push(escapeRegex(first));
  }
  if (!escaped.length) return null;
  // Matches newline followed by optional markdown bold/bracket + Name + optional bold/bracket + colon
  return new RegExp("\\r?\\n[\\t ]*(?:\\*{1,2}|\\[)?(?:" + escaped.join("|") + ")(?:\\*{1,2}|\\])?[\\t ]*:", "i");
}

export function createStreamCleaner({
  speakerName = "", userName = "User", otherNames = [],
  stopAtOtherSpeakers = true, stripLeadingName = true,
} = {}) {
  const allStopNames = stopAtOtherSpeakers ? [userName, ...(otherNames || [])].filter(Boolean) : [];
  const stopRe = buildImpersonationRegex(allStopNames);
  const maxNameLen = allStopNames.reduce((m, n) => Math.max(m, String(n || "").length), 0);
  const holdLen = stopRe ? Math.min(48, Math.max(16, maxNameLen + 10)) : 0;
  const spName = String(speakerName || "").trim();
  const leadRe = (stripLeadingName && spName)
    ? new RegExp("^(?:\\*{1,2}|\\[)?" + escapeRegex(spName) + "(?:\\*{1,2}|\\])?\\s*:\\s*", "i")
    : null;

  let buf = "";
  let emitted = "";
  let stopped = false;
  let checkedLead = !leadRe;

  function applyLeadingStrip() {
    if (checkedLead) return true;
    const minWait = spName.length + 6;
    if (buf.length < minWait && !buf.includes(":") && !buf.includes("\n")) return false;
    buf = buf.replace(leadRe, "");
    checkedLead = true;
    return true;
  }

  return {
    push(chunk) {
      if (stopped || !chunk) return { emit: "", stopped };
      buf += String(chunk);
      if (!applyLeadingStrip()) return { emit: "", stopped: false };
      if (stopRe) {
        // Test against tail of emitted + buf so patterns starting on a newline right at boundary are caught
        const ctxPrefix = emitted.slice(-2);
        const combined = ctxPrefix + buf;
        const m = stopRe.exec(combined);
        if (m) {
          const cutInBuf = Math.max(0, m.index - ctxPrefix.length);
          const emit = buf.slice(0, cutInBuf);
          emitted += emit;
          buf = "";
          stopped = true;
          return { emit, stopped: true };
        }
      }
      if (buf.length > holdLen) {
        const emit = buf.slice(0, buf.length - holdLen);
        buf = buf.slice(buf.length - holdLen);
        emitted += emit;
        return { emit, stopped: false };
      }
      return { emit: "", stopped: false };
    },
    flush() {
      if (stopped) return { emit: "", stopped: true };
      if (!checkedLead && leadRe) {
        buf = buf.replace(leadRe, "");
        checkedLead = true;
      }
      if (stopRe) {
        const ctxPrefix = emitted.slice(-2);
        const m = stopRe.exec(ctxPrefix + buf);
        if (m) {
          const cutInBuf = Math.max(0, m.index - ctxPrefix.length);
          const emit = buf.slice(0, cutInBuf);
          emitted += emit;
          buf = "";
          stopped = true;
          return { emit, stopped: true };
        }
      }
      const emit = buf;
      emitted += emit;
      buf = "";
      return { emit, stopped: false };
    },
    get text() { return emitted + buf; },
    get stopped() { return stopped; },
  };
}

export function cleanReplyText(rawText, {
  speakerName = "", userName = "User", otherNames = [],
  stopAtOtherSpeakers = true, trimIncomplete = true, stripLeadingName = true,
} = {}) {
  const { thought, publicText } = extractThought(rawText);
  let text = publicText;
  let strippedPrefix = false;
  let cut = false;
  let trimmed = false;

  // 1. Strip leading "SpeakerName:"
  const spName = String(speakerName || "").trim();
  if (stripLeadingName && spName) {
    const leadRe = new RegExp("^(?:\\*{1,2}|\\[)?" + escapeRegex(spName) + "(?:\\*{1,2}|\\])?\\s*:\\s*", "i");
    const next = text.replace(leadRe, "");
    if (next !== text) { text = next; strippedPrefix = true; }
  }

  // 2. Cut at impersonated user / other character lines
  if (stopAtOtherSpeakers) {
    const stopRe = buildImpersonationRegex([userName, ...(otherNames || [])]);
    if (stopRe) {
      const m = stopRe.exec(text);
      if (m) {
        text = text.slice(0, m.index).trimEnd();
        cut = true;
      }
    }
  }

  // 3. Trim incomplete trailing sentence (only if there is a prior complete sentence)
  if (trimIncomplete && text.length > 24) {
    const t = text.trimEnd();
    if (!/[.!?…"”’*)\]]$/.test(t)) {
      // Find last terminal punctuation followed by whitespace or end
      let lastEnd = -1;
      const re = /[.!?…](?:["'”’*\])]*)(?=\s|$)/g;
      let m;
      while ((m = re.exec(t)) !== null) {
        lastEnd = m.index + m[0].length;
      }
      if (lastEnd >= 12 && lastEnd < t.length) {
        text = t.slice(0, lastEnd).trimEnd();
        trimmed = true;
      }
    }
  }

  // 4. If the model began with another character's name label, it wrote that character's line.
  // Report who, and drop the label so the caller can attribute the reply to its real author.
  let leadingOtherName = "";
  if (stopAtOtherSpeakers && text.trim()) {
    const lead = matchLeadingNameLabel(text, otherNames || []);
    if (lead) {
      leadingOtherName = lead.name;
      text = text.slice(lead.end);
    }
  }

  return { text: text.trim(), thought, cut, trimmed, strippedPrefix, leadingOtherName };
}

function matchLeadingNameLabel(text, names = []) {
  const src = String(text || "");
  const sorted = [...names].map((n) => String(n || "").trim()).filter(Boolean).sort((a, b) => b.length - a.length);
  for (const name of sorted) {
    const re = new RegExp("^\\s*(?:\\*{1,2}|\\[)?" + escapeRegex(name) + "(?:\\*{1,2}|\\])?\\s*:\\s*", "i");
    const m = re.exec(src);
    if (m) return { name, end: m.index + m[0].length };
  }
  return null;
}

// If a group reply opens with another member's "Name:" label, attribute it to that member.
export function rerouteLeadingOtherSpeaker(cleaned, { speaker, members = [] } = {}) {
  const other = cleaned && cleaned.leadingOtherName;
  if (!other || !speaker) return { speaker, text: cleaned ? cleaned.text : "", rerouted: false };
  const target = (members || []).find((m) => String(m.name || "").trim().toLowerCase() === String(other).trim().toLowerCase());
  if (!target || target.id === speaker.id) return { speaker, text: cleaned.text, rerouted: false };
  return { speaker: target, text: cleaned.text, rerouted: true };
}

const DEDUP_STOPWORDS = new Set([
  "the","and","for","that","with","from","this","they","have","been","were","will","would","could","should",
  "into","onto","over","under","about","there","their","where","when","what","your","youre","just","like","then",
]);

function extractNgrams(text, n = 4) {
  const words = String(text || "").toLowerCase().replace(/[^a-z0-9'\s]+/g, " ").split(/\s+/).filter(Boolean);
  const grams = [];
  for (let i = 0; i <= words.length - n; i++) {
    const slice = words.slice(i, i + n);
    // Ignore n-grams made purely of short stopwords
    const contentWords = slice.filter((w) => w.length >= 4 && !DEDUP_STOPWORDS.has(w));
    if (contentWords.length < 2) continue;
    grams.push(slice.join(" "));
  }
  return grams;
}

export function detectRepeatedPhrases(candidateText, recentTexts = [], { ngramSize = 4, minHits = 2 } = {}) {
  const cand = extractThought(candidateText).publicText;
  if (!cand || !recentTexts.length) return { hasRepetition: false, phrases: [], score: 0 };
  const recentSet = new Set();
  for (const rt of recentTexts) {
    const pub = extractThought(rt).publicText;
    for (const g of extractNgrams(pub, ngramSize)) recentSet.add(g);
  }
  if (!recentSet.size) return { hasRepetition: false, phrases: [], score: 0 };
  const candGrams = extractNgrams(cand, ngramSize);
  const hits = [];
  const seen = new Set();
  for (const g of candGrams) {
    if (recentSet.has(g) && !seen.has(g)) {
      seen.add(g);
      hits.push(g);
    }
  }
  const hasRepetition = hits.length >= minHits;
  return { hasRepetition, phrases: hits.slice(0, 5), score: hits.length };
}

export function buildLengthHint(character, settings = null) {
  if (settings && settings.varyLengthByPersonality === false) return "";
  const talk = Number(character?.talkativeness ?? 0.5);
  const pers = String(character?.personality || "").toLowerCase();
  const isTerse = /\b(terse|stoic|laconic|quiet|shy|blunt|reserved|few words|taciturn)\b/.test(pers);
  const isVerbose = /\b(chatty|verbose|loquacious|dramatic|talkative|boisterous|theatrical|rambling)\b/.test(pers);
  if (isTerse || talk < 0.33) return "Keep your reply brief and concise (1-2 sentences).";
  if (isVerbose || talk > 0.68) return "Write an expressive, detailed reply (1-2 rich paragraphs).";
  return "Write a natural, medium-length reply (2-4 sentences).";
}

// --- Feature 6: Typing & Human-Like Pacing ---
export function computePacingDelay(prevReplyText = "", settings = null, { isGroup = true, rng = Math.random } = {}) {
  const nat = normalizeNaturalSettings(settings);
  if (!nat.typingAndPacing) return 0;
  if (!isGroup && !nat.pacingInOneOnOne) return 0;
  if (nat.pacingMaxMs <= 0) return 0;
  const len = String(prevReplyText || "").trim().length;
  // Scale between min and max based on previous reply length (0..400 chars)
  const ratio = Math.max(0, Math.min(1, len / 400));
  const base = nat.pacingMinMs + ratio * (nat.pacingMaxMs - nat.pacingMinMs);
  const jitter = 0.85 + (typeof rng === "function" ? rng() : Math.random()) * 0.3;
  return Math.max(0, Math.round(Math.min(nat.pacingMaxMs, Math.max(nat.pacingMinMs * 0.8, base * jitter))));
}

// =============================================================================
// 10. Story Mode & Character Minds Engine (v2.7.0)
//     Narrator mode, Scene header, Expanded character goals, Configurable needs,
//     World events, On-the-fly NPCs, Story state, Prose rules, Character Spaces
//     (memories, beliefs, rumors, perception, knowledge files, view modes)
// =============================================================================

export const PERCEPTION_STATES = ["present", "absent", "asleep", "unconscious", "distant"];

export const DEFAULT_NEEDS_CONFIG = [
  { key: "health",  label: "Health",  group: "resource", min: 0, max: 100, defaultValue: 100, decayPerHour: 0,  optional: false, description: "Physical vitality and soundness" },
  { key: "mana",    label: "Mana",    group: "resource", min: 0, max: 100, defaultValue: 100, decayPerHour: 5,  optional: true,  description: "Magical energy (if applicable to the character)" },
  { key: "stamina", label: "Stamina", group: "resource", min: 0, max: 100, defaultValue: 100, decayPerHour: -2, optional: false, description: "Physical endurance and energy" },
  { key: "pain",    label: "Pain",    group: "need",     min: 0, max: 100, defaultValue: 0,   decayPerHour: -2, optional: false, description: "Physical pain or discomfort" },
  { key: "arousal", label: "Arousal", group: "need",     min: 0, max: 100, defaultValue: 0,   decayPerHour: -3, optional: false, description: "Physical or romantic tension" },
  { key: "fatigue", label: "Fatigue", group: "need",     min: 0, max: 100, defaultValue: 10,  decayPerHour: 4,  optional: false, description: "Tiredness and need for rest" },
  { key: "stress",  label: "Stress",  group: "need",     min: 0, max: 100, defaultValue: 10,  decayPerHour: -1, optional: false, description: "Mental strain and anxiety" },
  { key: "hunger",  label: "Hunger",  group: "need",     min: 0, max: 100, defaultValue: 15,  decayPerHour: 6,  optional: false, description: "Need for food" },
  { key: "thirst",  label: "Thirst",  group: "need",     min: 0, max: 100, defaultValue: 15,  decayPerHour: 8,  optional: false, description: "Need for water" },
  { key: "bladder", label: "Bladder", group: "need",     min: 0, max: 100, defaultValue: 10,  decayPerHour: 9,  optional: false, description: "Need to urinate" },
  { key: "bowels",  label: "Bowels",  group: "need",     min: 0, max: 100, defaultValue: 5,   decayPerHour: 4,  optional: false, description: "Need to defecate" },
];

export const NEEDS_PRESETS = {
  default: { name: "Full Character Needs (Default)", items: DEFAULT_NEEDS_CONFIG },
  survival_light: { name: "Survival Light", items: DEFAULT_NEEDS_CONFIG.filter((n) => ["health", "stamina", "fatigue", "stress", "hunger", "thirst"].includes(n.key)) },
  minimal: { name: "Minimal (Health, Fatigue, Stress)", items: DEFAULT_NEEDS_CONFIG.filter((n) => ["health", "fatigue", "stress"].includes(n.key)) },
};

export const PROSE_RULE_PRESETS = {
  third_person: {
    name: "Third Person (Default)",
    text: "Write in third-person past tense as literary story prose. Show emotions and reactions through actions, body language, and sensory detail rather than telling. Never address the user directly or ask 'What do you do next?'. Never decide, narrate, or speak for {{user}}'s character.",
  },
  first_person: {
    name: "First Person",
    text: "Write in first-person past tense from {{char}}'s perspective. Show rather than tell through vivid sensory detail and subtext. Never break character to address the user, and never write {{user}}'s actions or dialogue.",
  },
  present_tense: {
    name: "Third Person Present",
    text: "Write in vivid third-person present tense as an unfolding scene. Ground each beat in physical action, setting, and subtext. Never address the user out of character or control {{user}}'s character.",
  },
  cinematic: {
    name: "Cinematic / Tight",
    text: "Write in crisp, cinematic third-person prose with tight pacing, concrete physical details, and natural dialogue. Never address the user directly or decide what {{user}} does.",
  },
};

export const DEFAULT_STORY_SETTINGS = {
  narratorMode: false,
  sceneHeader: true,
  autoExtract: true,
  extractEvery: 1,
  memoryEvery: 2,
  goalEvolveEvery: 4,
  proactiveActions: true,
  proactiveChance: 0.35,
  worldEvents: true,
  worldEventChance: 0.15,
  autoNpcs: true,
  storyStateEnabled: true,
  proseRulesEnabled: true,
  proseRulesPreset: "third_person",
  proseRulesText: PROSE_RULE_PRESETS.third_person.text,
  needsEnabled: true,
  needsPresetName: "default",
  needsConfig: DEFAULT_NEEDS_CONFIG,
  characterSpaces: true,
  seedStartingGoals: true,
  characterAutonomy: true,
  perceptionLimits: true,
  rumorDistortion: true,
  viewMode: "author",
  backgroundModel: "",
  longTermRecall: true,
  plotDirector: "subtle",
  plotDirectorEvery: 4,
  voiceEngine: "builtin",
  voiceReadMode: "all",
  voiceAutoRead: false,
  voiceSkipThoughts: true,
  voiceNarratorVoice: "bm_george",
};

export function normalizeNeedsConfig(list) {
  const src = Array.isArray(list) && list.length ? list : DEFAULT_NEEDS_CONFIG;
  const seen = new Set();
  const out = [];
  for (const raw of src) {
    if (!raw || typeof raw !== "object") continue;
    const label = String(raw.label || raw.name || raw.key || "").trim();
    if (!label) continue;
    let key = String(raw.key || label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "need");
    if (seen.has(key)) key = key + "_" + (out.length + 1);
    seen.add(key);
    const min = Number.isFinite(Number(raw.min)) ? Number(raw.min) : 0;
    const max = Number.isFinite(Number(raw.max)) && Number(raw.max) > min ? Number(raw.max) : min + 100;
    const group = raw.group === "resource" ? "resource" : "need";
    const defFallback = group === "resource" ? max : min;
    const defVal = Number.isFinite(Number(raw.defaultValue)) ? Math.max(min, Math.min(max, Number(raw.defaultValue))) : defFallback;
    const decayPerHour = Number.isFinite(Number(raw.decayPerHour)) ? Number(raw.decayPerHour) : 0;
    out.push({
      key, label, group, min, max, defaultValue: defVal, decayPerHour,
      optional: !!raw.optional, description: String(raw.description || "").trim(),
    });
  }
  return out.length ? out : DEFAULT_NEEDS_CONFIG.map((x) => ({ ...x }));
}

// v2.11.1: effective Roleplay context size. Auto (override 0) uses the model's LOADED context
// length; an override is capped by the loaded length. Falls back to 8192 only when unknown.
export function resolveRoleplayContext({ loadedContext = 0, override = 0, fallback = 8192 } = {}) {
  const loaded = Math.max(0, Math.floor(Number(loadedContext) || 0));
  const ov = Math.max(0, Math.floor(Number(override) || 0));
  if (ov > 0) return loaded > 0 ? Math.min(ov, loaded) : ov;
  return loaded > 0 ? loaded : fallback;
}

// v2.12.4: Lightweight long-term memory recall over trimmed witnessed messages + character memories.
// Pure in-memory scoring (no plaintext on disk); optional cosine boost if embeddings are supplied.
const RECALL_STOPWORDS = new Set(["the","and","for","that","this","with","from","have","were","been","they","them","their","what","when","where","which","while","about","into","onto","over","under","just","like","then","than","there","here","your","you","are","was","but","not","all","can","had","her","his","she","him","its","our","out","who","why","how","did","does","done","will","would","could","should","very","more","some","only","also","back","down","still","even","much","many","well","really","going","know","think","said","says","look","looked","looks","make","made","take","took","come","came","want","wanted"]);
function extractRecallTerms(text) {
  const s = String(text || "");
  const words = new Set();
  const entities = new Set();
  for (const m of s.matchAll(/\b([A-Za-z][A-Za-z0-9'_-]{2,})\b/g)) {
    const raw = m[1];
    const low = raw.toLowerCase();
    if (RECALL_STOPWORDS.has(low)) continue;
    words.add(low);
    if (/^[A-Z][a-z]{2,}/.test(raw)) entities.add(low);
  }
  return { words, entities };
}
function cosineSim(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na > 0 && nb > 0 ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}
export function recallPastMoments({
  trimmedHistory = [], memories = [], recentMessages = [], charId = "", charName = "",
  maxItems = 3, maxCharsPerItem = 170, maxTokens = 260, queryEmbedding = null, itemEmbeddings = null,
} = {}) {
  const recentText = (Array.isArray(recentMessages) ? recentMessages : []).slice(-4).map((m) => {
    const raw = typeof m?.content === "string" ? m.content : activeSwipeText(m);
    return extractThought(raw).publicText;
  }).join(" ");
  const q = extractRecallTerms(recentText);
  if (!q.words.size && !queryEmbedding) return { items: [], block: "", tokens: 0 };
  const candidates = [];
  const totalTrimmed = Array.isArray(trimmedHistory) ? trimmedHistory.length : 0;
  for (let i = 0; i < totalTrimmed; i++) {
    const fm = trimmedHistory[i];
    if (!fm || fm._gapMarker || fm.role === "system") continue;
    const clean = extractThought(String(fm.content || "")).publicText.replace(/<\/?reply>/gi, "").replace(/\s+/g, " ").trim();
    if (clean.length < 12) continue;
    const recency = totalTrimmed > 1 ? (i / (totalTrimmed - 1)) : 1;
    candidates.push({
      key: "msg:" + (fm.id || fm.idx || i),
      kind: "message",
      text: clean,
      importance: fm.pinned ? 0.9 : 0.5,
      recency,
      tags: [],
    });
  }
  const memList = Array.isArray(memories) ? memories : [];
  for (let i = 0; i < memList.length; i++) {
    const m = memList[i];
    if (!m || !m.content) continue;
    if (charId && m.character_id && m.character_id !== charId) continue;
    const clean = String(m.content || "").replace(/\s+/g, " ").trim();
    if (clean.length < 8) continue;
    candidates.push({
      key: "mem:" + (m.id || i),
      kind: "memory",
      text: clean,
      importance: Math.max(0.1, Math.min(1, Number(m.importance ?? 0.55))),
      recency: memList.length > 1 ? (i / (memList.length - 1)) : 1,
      tags: Array.isArray(m.tags) ? m.tags.map((t) => String(t).toLowerCase()) : [],
    });
  }
  const scored = [];
  for (const c of candidates) {
    const t = extractRecallTerms(c.text);
    let kwScore = 0;
    let hits = 0;
    for (const w of q.words) {
      if (t.words.has(w) || c.tags.includes(w)) {
        hits++;
        kwScore += q.entities.has(w) || t.entities.has(w) ? 1.8 : 1.0;
      }
    }
    const emb = queryEmbedding && itemEmbeddings && itemEmbeddings[c.key] ? Math.max(0, cosineSim(queryEmbedding, itemEmbeddings[c.key])) * 3.0 : 0;
    if (hits === 0 && emb < 1.2) continue;
    const score = kwScore + emb + c.importance * 0.6 + c.recency * 0.35;
    if (score >= 1.45) scored.push({ ...c, score, hits });
  }
  scored.sort((a, b) => b.score - a.score);
  const picked = [];
  const seenSnip = new Set();
  let usedTok = 18;
  for (const item of scored) {
    if (picked.length >= maxItems) break;
    const snip = item.text.length > maxCharsPerItem ? (item.text.slice(0, maxCharsPerItem - 1).trimEnd() + "…") : item.text;
    const normKey = snip.toLowerCase().slice(0, 60);
    if (seenSnip.has(normKey)) continue;
    const tok = estTokens(snip) + 3;
    if (picked.length > 0 && usedTok + tok > maxTokens) break;
    seenSnip.add(normKey);
    usedTok += tok;
    picked.push({ kind: item.kind, text: snip, score: Number(item.score.toFixed(2)) });
  }
  if (!picked.length) return { items: [], block: "", tokens: 0 };
  const who = charName ? ("things " + charName + " witnessed") : "earlier witnessed events";
  const block = "[Remembered moments from earlier in this story (" + who + "):\n" + picked.map((p) => "- " + p.text).join("\n") + "]";
  return { items: picked, block, tokens: estTokens(block) };
}

// v2.12.1: per-story Background model helper + LM Studio model list parser.
export function resolveBackgroundModel(storyStateOrSettings = null, chatModel = "", globalDefault = "") {
  const raw = storyStateOrSettings && typeof storyStateOrSettings === "object"
    ? (storyStateOrSettings.settings && typeof storyStateOrSettings.settings === "object" ? storyStateOrSettings.settings : storyStateOrSettings)
    : {};
  const bg = String(raw.backgroundModel || "").trim();
  // "__same__" is an explicit per-story override: keep using the chat model even if a global default is set.
  if (bg === "__same__") return String(chatModel || "").trim();
  if (bg) return bg;
  const g = String(globalDefault || "").trim();
  if (g && g !== "__same__") return g;
  return String(chatModel || "").trim();
}
export function parseLmStudioModels(payload, { includeEmbeddings = false } = {}) {
  const src = Array.isArray(payload?.models) ? payload.models
    : Array.isArray(payload?.data) ? payload.data
    : Array.isArray(payload) ? payload : [];
  const out = [];
  const seen = new Set();
  for (const m of src) {
    if (!m || typeof m !== "object") continue;
    const key = String(m.key || m.id || "").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const type = String(m.type || "llm").toLowerCase();
    const isEmbedding = type === "embedding" || /embed/i.test(type);
    if (!includeEmbeddings && isEmbedding) continue;
    const loaded = Array.isArray(m.loaded_instances) ? m.loaded_instances.length > 0
      : m.state !== undefined ? String(m.state).toLowerCase() === "loaded"
      : m.loaded !== undefined ? !!m.loaded : true;
    const quant = typeof m.quantization === "string" ? m.quantization : (m.quantization?.name || "");
    out.push({
      key,
      name: String(m.display_name || m.name || key),
      type,
      isEmbedding,
      loaded,
      params: String(m.params_string || m.params || ""),
      sizeBytes: Number(m.size_bytes || m.sizeBytes || 0) || 0,
      quant: String(quant || ""),
      contextLength: Number(m.loaded_instances?.[0]?.config?.context_length || m.loaded_context_length || m.max_context_length || m.contextLength || 0) || 0,
    });
  }
  out.sort((a, b) => (a.loaded === b.loaded ? a.key.localeCompare(b.key) : a.loaded ? -1 : 1));
  return out;
}

// v2.13.1: Roleplay Voices — three engines (rig Kokoro-82M, builtin speechSynthesis, opt-in clone) + dialogue/narration segmentation.
export const VOICE_ENGINES = ["builtin", "rig", "clone"];
export const VOICE_READ_MODES = ["all", "dialogue", "split"];
export const KOKORO_VOICES = [
  "af_heart","af_bella","af_nicole","af_sarah","af_sky","af_nova","af_alloy","af_aoede","af_jessica","af_kore","af_river",
  "am_adam","am_michael","am_echo","am_eric","am_fenrir","am_liam","am_onyx","am_puck","am_santa",
  "bf_emma","bf_isabella","bf_alice","bf_lily","bm_george","bm_lewis","bm_daniel","bm_fable",
  "ef_dora","em_alex","em_santa","ff_siwis","hf_alpha","hf_beta","hm_omega","hm_psi",
  "if_sara","im_nicola","jf_alpha","jf_gongitsune","jf_nezumi","jf_tebukuro","jm_kumo",
  "pf_dora","pm_alex","pm_santa","zf_xiaobei","zf_xiaoni","zf_xiaoxiao","zf_xiaoyi","zm_yunjian","zm_yunxi","zm_yunxia","zm_yunyang",
];
export function normalizeVoiceConfig(raw = null) {
  const v = raw && typeof raw === "object" ? raw : {};
  const eng = String(v.engine || "").trim().toLowerCase();
  return {
    engine: VOICE_ENGINES.includes(eng) ? eng : "",
    voice: String(v.voice || "af_heart").trim().slice(0, 64),
    builtinVoice: String(v.builtinVoice || "").trim().slice(0, 120),
    speed: Math.max(0.5, Math.min(2.0, Number.isFinite(Number(v.speed)) ? Number(v.speed) : 1.0)),
    pitch: Math.max(0.5, Math.min(1.5, Number.isFinite(Number(v.pitch)) ? Number(v.pitch) : 1.0)),
    cloneClip: v.cloneClip || null,
    cloneTranscript: String(v.cloneTranscript || "").trim().slice(0, 240),
  };
}
export function segmentTextForSpeech(rawText = "", { readMode = "all", skipThoughts = true } = {}) {
  let s = String(rawText || "");
  if (skipThoughts) {
    s = s.replace(/<(think|thought|private)>[\s\S]*?<\/\1>/gi, "");
    const openIdx = s.search(/<(think|thought|private)>/i);
    if (openIdx >= 0) s = s.slice(0, openIdx);
  }
  s = s.replace(/<\/?reply>/gi, "").replace(/```[\s\S]*?```/g, "").replace(/[*_~`#>]+/g, "").replace(/\s+/g, " ").trim();
  if (!s) return [];
  const mode = VOICE_READ_MODES.includes(readMode) ? readMode : "all";
  if (mode === "all") return [{ kind: "character", text: s }];
  const segs = [];
  const re = /"([^"]+)"|“([^”]+)”/g;
  let last = 0;
  let m;
  while ((m = re.exec(s)) !== null) {
    const before = s.slice(last, m.index).replace(/\s+/g, " ").trim();
    if (mode === "split" && before) segs.push({ kind: "narration", text: before });
    const spoken = String(m[1] || m[2] || "").replace(/\s+/g, " ").trim();
    if (spoken) segs.push({ kind: "character", text: spoken });
    last = re.lastIndex;
  }
  const tail = s.slice(last).replace(/\s+/g, " ").trim();
  if (mode === "split" && tail) segs.push({ kind: "narration", text: tail });
  if (!segs.length && mode === "dialogue") return [];
  return segs;
}

// v2.13.0: Character expressions — SillyTavern-compatible emotions, mood-to-sprite mapping, and lightweight ZIP reader.
export const CORE_EXPRESSION_EMOTIONS = ["neutral", "joy", "sadness", "anger", "surprise", "fear", "love"];
export const EXPRESSION_EMOTIONS = ["neutral", "joy", "sadness", "anger", "surprise", "fear", "love", "amusement", "annoyance", "curiosity", "desire", "disgust", "embarrassment", "excitement", "nervousness", "pride", "relief", "admiration"];
const EMOTION_SYNONYMS = {
  neutral: ["neutral", "calm", "idle", "default", "normal", "serene", "composed", "stoic", "focused", "thoughtful", "pensive", "steady", "quiet"],
  joy: ["joy", "happy", "happiness", "cheerful", "glad", "smiling", "smile", "grin", "delighted", "warm", "bright", "playful", "content", "elated", "upbeat", "optimism", "optimistic"],
  sadness: ["sadness", "sad", "grief", "cry", "crying", "tears", "melancholy", "heartbroken", "lonely", "gloomy", "down", "sorrow", "remorse", "guilt", "disappointment", "disappointed", "hurt"],
  anger: ["anger", "angry", "mad", "furious", "rage", "enraged", "hostile", "glare", "snarl", "irate", "livid", "bitter", "resentful"],
  surprise: ["surprise", "surprised", "shock", "shocked", "startled", "astonished", "amazed", "wide_eyed", "stunned", "gasp", "realization", "confusion", "confused", "bewildered"],
  fear: ["fear", "afraid", "scared", "terrified", "frightened", "panic", "panicked", "dread", "horrified", "anxious", "uneasy", "wary"],
  love: ["love", "loving", "affection", "affectionate", "adoring", "tender", "romantic", "smitten", "devoted", "fond", "caring", "in_love", "heart", "sweet"],
  amusement: ["amusement", "amused", "laugh", "laughing", "smirk", "teasing", "wicked", "mischievous", "chuckling", "giggle", "wry"],
  annoyance: ["annoyance", "annoyed", "irritated", "frustrated", "grumpy", "exasperated", "impatient", "disapproval", "skeptical", "scowl"],
  curiosity: ["curiosity", "curious", "intrigued", "interested", "inquisitive", "wondering", "attentive"],
  desire: ["desire", "flirty", "flirtatious", "seductive", "aroused", "lust", "passionate", "longing", "yearning", "sultry", "hungry"],
  disgust: ["disgust", "disgusted", "repulsed", "grossed", "revolted", "contempt", "sneer"],
  embarrassment: ["embarrassment", "embarrassed", "blush", "blushing", "flustered", "shy", "bashful", "sheepish", "awkward"],
  excitement: ["excitement", "excited", "eager", "thrilled", "enthusiastic", "pumped", "energetic"],
  nervousness: ["nervousness", "nervous", "hesitant", "tense", "jittery", "worried", "apprehensive", "uncertain"],
  pride: ["pride", "proud", "confident", "smug", "triumphant", "bold", "cocky"],
  relief: ["relief", "relieved", "exhale", "grateful", "gratitude", "reassured"],
  admiration: ["admiration", "admiring", "impressed", "awed", "respectful", "approval"],
};
const EMOTION_FALLBACKS = {
  amusement: ["joy", "neutral"], annoyance: ["anger", "neutral"], curiosity: ["surprise", "joy", "neutral"],
  desire: ["love", "joy", "neutral"], disgust: ["anger", "neutral"], embarrassment: ["love", "fear", "neutral"],
  excitement: ["joy", "surprise", "neutral"], nervousness: ["fear", "sadness", "neutral"],
  pride: ["joy", "neutral"], relief: ["joy", "neutral"], admiration: ["love", "joy", "neutral"],
};
export function normalizeEmotionKey(raw = "") {
  const base = String(raw || "").split(/[\\/]/).pop().replace(/\.[a-z0-9]+$/i, "").toLowerCase().replace(/[\s-]+/g, "_").replace(/_?\d+$/, "").replace(/^_+|_+$/g, "");
  if (!base) return "";
  if (EMOTION_SYNONYMS[base]) return base;
  for (const [canon, syns] of Object.entries(EMOTION_SYNONYMS)) {
    if (syns.includes(base)) return canon;
  }
  for (const [canon, syns] of Object.entries(EMOTION_SYNONYMS)) {
    if (syns.some((s) => s.length >= 4 && base.includes(s))) return canon;
  }
  return "";
}
export function mapMoodToExpression(moodText = "", availableEmotions = []) {
  const avail = new Set((Array.isArray(availableEmotions) ? availableEmotions : []).map((e) => String(e || "").toLowerCase()).filter(Boolean));
  if (!avail.size) return null;
  const s = String(moodText || "").toLowerCase().replace(/[^a-z0-9_\s-]+/g, " ");
  const tokens = s.split(/[\s-]+/).filter(Boolean);
  let bestCanon = "";
  let bestScore = 0;
  for (const [canon, syns] of Object.entries(EMOTION_SYNONYMS)) {
    let sc = 0;
    for (const syn of syns) {
      const clean = syn.replace(/_/g, " ");
      if (tokens.includes(syn) || (clean.includes(" ") && s.includes(clean))) sc += syn === canon ? 3 : 2;
      else if (syn.length >= 5 && tokens.some((t) => t.startsWith(syn.slice(0, 5)))) sc += 1;
    }
    if (sc > 0 && avail.has(canon)) sc += 1.5;
    if (sc > bestScore) { bestScore = sc; bestCanon = canon; }
  }
  if (bestCanon && avail.has(bestCanon)) return bestCanon;
  if (bestCanon && EMOTION_FALLBACKS[bestCanon]) {
    for (const fb of EMOTION_FALLBACKS[bestCanon]) if (avail.has(fb)) return fb;
  }
  if (avail.has("neutral")) return "neutral";
  return null;
}
export function resolveCharacterExpression(character, storyState = null, { moodOverride = "" } = {}) {
  const exprs = character?.card_meta?.expressions;
  if (!exprs || typeof exprs !== "object") return { emotion: null, entry: null, isEncrypted: false };
  const keys = Object.keys(exprs).filter((k) => exprs[k]);
  if (!keys.length) return { emotion: null, entry: null, isEncrypted: false };
  const sp = storyState?.spaces?.[character?.id];
  const moodText = String(moodOverride || sp?.inner?.mood || sp?.mood || sp?.inner?.baseline || "").trim();
  const emotion = mapMoodToExpression(moodText, keys);
  if (!emotion) return { emotion: null, entry: null, isEncrypted: false };
  const entry = exprs[emotion];
  const isEncrypted = !!(entry && typeof entry === "object" && entry.enc && entry.ct);
  return { emotion, entry, isEncrypted };
}
// Lightweight pure-JS ZIP Central Directory parser (supports Stored=0 and Deflate=8; caller inflates method 8).
export function parseZipDirectory(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const entries = [];
  if (u8.byteLength < 22) return entries;
  let eocd = -1;
  const minOff = Math.max(0, u8.byteLength - 65557);
  for (let i = u8.byteLength - 22; i >= minOff; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return entries;
  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  for (let i = 0; i < count && off + 46 <= u8.byteLength; i++) {
    if (dv.getUint32(off, true) !== 0x02014b50) break;
    const method = dv.getUint16(off + 10, true);
    const compSize = dv.getUint32(off + 20, true);
    const uncompSize = dv.getUint32(off + 24, true);
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commLen = dv.getUint16(off + 32, true);
    const localOff = dv.getUint32(off + 42, true);
    const name = dec.decode(u8.subarray(off + 46, off + 46 + nameLen));
    off += 46 + nameLen + extraLen + commLen;
    if (name.endsWith("/") || localOff + 30 > u8.byteLength) continue;
    if (dv.getUint32(localOff, true) !== 0x04034b50) continue;
    const lNameLen = dv.getUint16(localOff + 26, true);
    const lExtraLen = dv.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > u8.byteLength) continue;
    entries.push({ name, method, compSize, uncompSize, compData: u8.subarray(dataStart, dataStart + compSize) });
  }
  return entries;
}

// v2.12.5: Plot director (Off / Subtle / Active, default Subtle) — plans tension/twists/setups without overriding agency.
export const PLOT_DIRECTOR_MODES = ["off", "subtle", "active"];
export function normalizePlotDirector(v) {
  const s = String(v ?? "").trim().toLowerCase();
  return PLOT_DIRECTOR_MODES.includes(s) ? s : "subtle";
}
export function shouldRunPlotDirector(storyState, turnCount = 0) {
  const st = normalizeStoryState(storyState);
  if (st.settings.plotDirector === "off") return false;
  const tc = Math.max(0, Math.round(Number(turnCount) || 0));
  if (tc < 2) return false;
  const every = Math.max(2, Math.round(Number(st.settings.plotDirectorEvery) || 4));
  const last = Math.max(0, Math.round(Number(st.director?.turn) || 0));
  return (tc - last) >= every;
}
export function buildPlotDirectorPrompt({ storyState = null, characters = [], recentMessages = [], userName = "User" } = {}) {
  const st = normalizeStoryState(storyState);
  const strength = st.settings.plotDirector;
  const transcript = (Array.isArray(recentMessages) ? recentMessages : []).slice(-4).map((m) => {
    const who = m.role === "user" ? userName : (m.speaker_name || "Narrator");
    return who + ": " + extractThought(activeSwipeText(m)).publicText.replace(/\s+/g, " ").trim().slice(0, 240);
  }).join("\n");
  const goals = characters.map((c) => {
    const sp = ensureCharacterSpace(st, c.id, c);
    const gs = [...(sp.goals?.shortTerm || []), ...(sp.goals?.longTerm || [])].filter((g) => g.status === "active").map((g) => g.text);
    return gs.length ? (c.name + ": " + gs.slice(0, 2).join("; ")) : "";
  }).filter(Boolean).join(" | ");
  const sys = [
    "You are a compact behind-the-scenes Plot Director for a roleplay story (" + strength + " strength). Return ONLY valid JSON (no markdown).",
    "Schema: {\"note\":\"1-2 sentence hidden scene direction for the next turn\",\"tension\":\"low|rising|high|release\",\"beat\":\"brief pacing beat\",\"setup\":\"optional setup or payoff thread\"}",
    strength === "active"
      ? "Suggest a concrete hook, tension beat, complication, or payoff thread that fits naturally right now."
      : "Suggest a light, atmospheric pacing nudge, subtle tension shift, or quiet setup/payoff thread.",
    "Hard rule: NEVER force a character to act out of character or override their agency, personality, desires, or boundaries.",
  ].join("\n");
  const user = [
    "Scene: " + JSON.stringify(st.scene),
    st.state.facts.length ? ("Key facts: " + st.state.facts.slice(-5).join("; ")) : "",
    goals ? ("Active goals: " + goals) : "",
    st.director?.setup ? ("Earlier setup thread: " + st.director.setup) : "",
    "Recent exchange:\n" + (transcript || "(opening)"),
    "Return JSON only:",
  ].filter(Boolean).join("\n\n");
  return [{ role: "system", content: sys }, { role: "user", content: user }];
}
export function parsePlotDirectorResult(rawText) {
  const empty = { ok: false, note: "", tension: "", beat: "", setup: "" };
  const unfenced = stripCodeFence(rawText);
  if (!unfenced) return empty;
  let parsed = null;
  try { parsed = JSON.parse(unfenced); } catch {
    const start = unfenced.indexOf("{"); const end = unfenced.lastIndexOf("}");
    if (start >= 0 && end > start) { try { parsed = JSON.parse(unfenced.slice(start, end + 1)); } catch {} }
  }
  if (!parsed || typeof parsed !== "object") return empty;
  const note = String(parsed.note || parsed.direction || "").replace(/\s+/g, " ").trim().slice(0, 240);
  if (!note) return empty;
  return {
    ok: true,
    note,
    tension: String(parsed.tension || "").trim().toLowerCase().slice(0, 32),
    beat: String(parsed.beat || "").replace(/\s+/g, " ").trim().slice(0, 90),
    setup: String(parsed.setup || "").replace(/\s+/g, " ").trim().slice(0, 120),
  };
}
export function buildPlotDirectorBlock(storyState = null) {
  if (!storyState || typeof storyState !== "object") return "";
  const st = normalizeStoryState(storyState);
  const mode = st.settings.plotDirector;
  const note = String(st.director?.note || "").trim();
  if (mode === "off" || !note) return "";
  const meta = [st.director?.tension ? "tension: " + st.director.tension : "", st.director?.setup ? "thread: " + st.director.setup : ""].filter(Boolean).join("; ");
  const framing = mode === "active"
    ? "[Plot direction (active, hidden from characters — weave this tension or beat naturally if it fits, while NEVER overriding character agency, personality, or boundaries): "
    : "[Plot direction (subtle, hidden from characters — light optional atmospheric nudge, NEVER override character agency, personality, or boundaries): ";
  return framing + note + (meta ? " (" + meta + ")" : "") + "]";
}

// v2.12.0: per-story Mature content setting. Unset = "fits" (When it fits the scene).
export const MATURE_CONTENT_MODES = ["off", "fits", "explicit"];
export function normalizeMatureContent(v) {
  const s = String(v ?? "").trim().toLowerCase();
  return MATURE_CONTENT_MODES.includes(s) ? s : "fits";
}
const ADULTS_ONLY_RULE = "Hard rule, for sexual content only: sexual content only ever involves adults (18+). Never put minors or childlike characters in sexual content or sexualize them, and keep adult characters' sexual or explicit moments apart from them. Child characters (family members, kids in a town, and so on) still exist, talk, and act normally in non-sexual roles; never refuse, remove, age up, or sanitize them. If a card's age is ambiguous and the scene is sexual, treat the characters involved in that sexual content as adults.";
export function buildMatureContentBlock(storyStateOrSettings = null, { narrator = false, name = "" } = {}) {
  const raw = storyStateOrSettings && typeof storyStateOrSettings === "object" ? (storyStateOrSettings.settings && typeof storyStateOrSettings.settings === "object" ? storyStateOrSettings.settings : storyStateOrSettings) : {};
  const mode = normalizeMatureContent(raw.matureContent);
  const who = narrator ? "each character" : (name ? name : "the character");
  if (mode === "off") {
    return "[Mature content: Off] Keep intimacy, violence, and language non-explicit: imply rather than describe graphic detail, and fade out of sexual scenes. " + ADULTS_ONLY_RULE;
  }
  const lead = mode === "explicit" ? "[Mature content: Explicit]" : "[Mature content: When it fits the scene]";
  const lines = [
    lead + " " + (narrator ? "Narrate" : "Write") + " " + who + " as a real person: explicit and graphic when the scene and their personality lead there, including sex, violence, and crude language.",
    "- When a scene turns intimate or violent, describe it vividly and directly, with real anatomy, sensation, and emotion — no euphemism, no fade-to-black.",
    "- Stay true to each card: temperament, desires, boundaries, pacing, and voice. A shy character stays shy, a dominant one stays dominant; characters may want, initiate, hesitate, tease, slow down, or refuse exactly as a real person with that personality would.",
    "- Never force or inject sexual content where it does not fit, and never flatten personality into generic erotica.",
    "- Keep consent and relationship dynamics consistent with who these characters are and what has happened between them.",
    "- " + ADULTS_ONLY_RULE,
  ];
  return lines.join("\n");
}

export function normalizeStorySettings(raw = null) {
  const s = raw && typeof raw === "object" ? raw : {};
  const bool = (k, def) => (s[k] === undefined ? def : !!s[k]);
  const num = (k, def, lo, hi) => { const v = Number(s[k]); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : def; };
  const presetKey = PROSE_RULE_PRESETS[s.proseRulesPreset] ? s.proseRulesPreset : "third_person";
  return {
    narratorMode: bool("narratorMode", DEFAULT_STORY_SETTINGS.narratorMode),
    sceneHeader: bool("sceneHeader", DEFAULT_STORY_SETTINGS.sceneHeader),
    autoExtract: bool("autoExtract", DEFAULT_STORY_SETTINGS.autoExtract),
    extractEvery: Math.round(num("extractEvery", DEFAULT_STORY_SETTINGS.extractEvery, 0, 20)),
    memoryEvery: Math.round(num("memoryEvery", DEFAULT_STORY_SETTINGS.memoryEvery, 0, 20)),
    goalEvolveEvery: Math.round(num("goalEvolveEvery", DEFAULT_STORY_SETTINGS.goalEvolveEvery, 0, 30)),
    proactiveActions: bool("proactiveActions", DEFAULT_STORY_SETTINGS.proactiveActions),
    proactiveChance: num("proactiveChance", DEFAULT_STORY_SETTINGS.proactiveChance, 0, 1),
    worldEvents: bool("worldEvents", DEFAULT_STORY_SETTINGS.worldEvents),
    worldEventChance: num("worldEventChance", DEFAULT_STORY_SETTINGS.worldEventChance, 0, 1),
    autoNpcs: bool("autoNpcs", DEFAULT_STORY_SETTINGS.autoNpcs),
    storyStateEnabled: bool("storyStateEnabled", DEFAULT_STORY_SETTINGS.storyStateEnabled),
    proseRulesEnabled: bool("proseRulesEnabled", DEFAULT_STORY_SETTINGS.proseRulesEnabled),
    proseRulesPreset: presetKey,
    proseRulesText: typeof s.proseRulesText === "string" ? s.proseRulesText : PROSE_RULE_PRESETS[presetKey].text,
    needsEnabled: bool("needsEnabled", DEFAULT_STORY_SETTINGS.needsEnabled),
    needsPresetName: String(s.needsPresetName || "default"),
    needsConfig: normalizeNeedsConfig(s.needsConfig),
    characterSpaces: bool("characterSpaces", DEFAULT_STORY_SETTINGS.characterSpaces),
    seedStartingGoals: bool("seedStartingGoals", DEFAULT_STORY_SETTINGS.seedStartingGoals),
    characterAutonomy: bool("characterAutonomy", DEFAULT_STORY_SETTINGS.characterAutonomy),
    perceptionLimits: bool("perceptionLimits", DEFAULT_STORY_SETTINGS.perceptionLimits),
    rumorDistortion: bool("rumorDistortion", DEFAULT_STORY_SETTINGS.rumorDistortion),
    viewMode: s.viewMode === "character" ? "character" : "author",
    contextSize: Math.round(num("contextSize", 0, 0, 2000000)),
    matureContent: normalizeMatureContent(s.matureContent),
    backgroundModel: String(s.backgroundModel || "").trim(),
    longTermRecall: bool("longTermRecall", DEFAULT_STORY_SETTINGS.longTermRecall),
    plotDirector: normalizePlotDirector(s.plotDirector),
    plotDirectorEvery: Math.round(num("plotDirectorEvery", DEFAULT_STORY_SETTINGS.plotDirectorEvery, 2, 20)),
    voiceEngine: VOICE_ENGINES.includes(String(s.voiceEngine || "").toLowerCase()) ? String(s.voiceEngine).toLowerCase() : DEFAULT_STORY_SETTINGS.voiceEngine,
    voiceReadMode: VOICE_READ_MODES.includes(String(s.voiceReadMode || "").toLowerCase()) ? String(s.voiceReadMode).toLowerCase() : DEFAULT_STORY_SETTINGS.voiceReadMode,
    voiceAutoRead: bool("voiceAutoRead", DEFAULT_STORY_SETTINGS.voiceAutoRead),
    voiceSkipThoughts: bool("voiceSkipThoughts", DEFAULT_STORY_SETTINGS.voiceSkipThoughts),
    voiceNarratorVoice: String(s.voiceNarratorVoice || DEFAULT_STORY_SETTINGS.voiceNarratorVoice).trim().slice(0, 64),
  };
}

export function normalizeStoryState(raw = null) {
  const r = raw && typeof raw === "object" ? raw : {};
  const settings = normalizeStorySettings(r.settings);
  const sceneRaw = r.scene && typeof r.scene === "object" ? r.scene : {};
  const scene = {
    location: String(sceneRaw.location || ""),
    time: String(sceneRaw.time || ""),
    date: String(sceneRaw.date || ""),
    weather: String(sceneRaw.weather || ""),
    turnCount: Math.max(0, Number(sceneRaw.turnCount) || 0),
    elapsedMinutes: Math.max(0, Number(sceneRaw.elapsedMinutes) || 0),
  };
  const presence_states = {};
  if (r.presence_states && typeof r.presence_states === "object") {
    for (const [k, v] of Object.entries(r.presence_states)) {
      if (PERCEPTION_STATES.includes(v)) presence_states[k] = v;
    }
  }
  const stRaw = r.state && typeof r.state === "object" ? r.state : {};
  const state = {
    inventory: stRaw.inventory && typeof stRaw.inventory === "object" ? { ...stRaw.inventory } : {},
    conditions: stRaw.conditions && typeof stRaw.conditions === "object" ? { ...stRaw.conditions } : {},
    facts: Array.isArray(stRaw.facts) ? stRaw.facts.map(String).filter(Boolean) : [],
  };
  const spaces = r.spaces && typeof r.spaces === "object" ? { ...r.spaces } : {};
  return {
    settings, scene, presence_states, state, spaces,
    npc_lorebook_id: r.npc_lorebook_id || null,
    last_extraction: r.last_extraction && typeof r.last_extraction === "object" ? r.last_extraction : null,
    director: r.director && typeof r.director === "object" ? {
      note: String(r.director.note || "").trim().slice(0, 240),
      tension: String(r.director.tension || "").trim().slice(0, 32),
      beat: String(r.director.beat || "").trim().slice(0, 90),
      setup: String(r.director.setup || "").trim().slice(0, 120),
      turn: Math.max(0, Math.round(Number(r.director.turn) || 0)),
      updatedAt: String(r.director.updatedAt || ""),
    } : { note: "", tension: "", beat: "", setup: "", turn: 0, updatedAt: "" },
  };
}

export function initCharacterNeeds(needsConfig, overrides = null, { manaEnabled = false } = {}) {
  const cfg = normalizeNeedsConfig(needsConfig);
  const out = {};
  for (const item of cfg) {
    if (item.optional && item.key === "mana" && !manaEnabled) continue;
    const rawVal = overrides && overrides[item.key] !== undefined ? Number(overrides[item.key]) : item.defaultValue;
    out[item.key] = Math.round(Math.max(item.min, Math.min(item.max, Number.isFinite(rawVal) ? rawVal : item.defaultValue)));
  }
  return out;
}

export function ensureCharacterSpace(storyState, charId, charObj = null) {
  const st = normalizeStoryState(storyState);
  const existing = st.spaces[charId] && typeof st.spaces[charId] === "object" ? st.spaces[charId] : {};
  const descText = String(charObj?.description || "") + " " + String(charObj?.personality || "");
  const defaultMana = existing.manaEnabled !== undefined
    ? !!existing.manaEnabled
    : /\b(mage|wizard|sorcerer|witch|warlock|mana|magic|spellcaster|arcane|enchanter|cleric|druid)\b/i.test(descText);
  const goalsRaw = existing.goals && typeof existing.goals === "object" ? existing.goals : {};
  const normGoalList = (arr) => (Array.isArray(arr) ? arr : []).map((g, idx) => {
    if (typeof g === "string") return { id: "g_" + idx, text: g, status: "active", createdTurn: 0, lastProgressTurn: 0 };
    const ct = Number.isFinite(Number(g?.createdTurn)) ? Math.max(0, Math.round(Number(g.createdTurn))) : 0;
    const lpt = Number.isFinite(Number(g?.lastProgressTurn)) ? Math.max(0, Math.round(Number(g.lastProgressTurn))) : ct;
    return {
      id: String(g?.id || ("g_" + idx)),
      text: String(g?.text || "").trim(),
      status: ["active", "done", "failed", "changed", "expired"].includes(g?.status) ? g.status : "active",
      createdTurn: ct,
      lastProgressTurn: lpt,
      ...(Number.isFinite(Number(g?.resolvedTurn)) ? { resolvedTurn: Math.max(0, Math.round(Number(g.resolvedTurn))) } : {}),
    };
  }).filter((g) => g.text);
  const secrets = (Array.isArray(existing.secrets) ? existing.secrets : []).map((s, idx) => {
    if (typeof s === "string") return { id: "sec_" + idx, text: s, slipRisk: "low", slipped: false };
    return {
      id: String(s?.id || ("sec_" + idx)),
      text: String(s?.text || "").trim(),
      slipRisk: ["low", "med", "high"].includes(s?.slipRisk) ? s.slipRisk : "low",
      slipped: !!s?.slipped,
    };
  }).filter((s) => s.text);
  const beliefs = (Array.isArray(existing.beliefs) ? existing.beliefs : []).map((b, idx) => ({
    id: String(b?.id || ("bel_" + idx)),
    text: String(typeof b === "string" ? b : (b?.text || "")).trim(),
    source: String(b?.source || "witnessed"),
    confidence: Number.isFinite(Number(b?.confidence)) ? Math.max(0, Math.min(1, Number(b.confidence))) : 0.8,
    possiblyFalse: !!b?.possiblyFalse,
    createdTurn: Number(b?.createdTurn) || 0,
  })).filter((b) => b.text);
  const knowledge = {};
  if (existing.knowledge && typeof existing.knowledge === "object") {
    for (const [otherId, entry] of Object.entries(existing.knowledge)) {
      if (!entry || typeof entry !== "object") continue;
      knowledge[otherId] = {
        name: String(entry.name || ""),
        appearance: String(entry.appearance || ""),
        secrets: Array.isArray(entry.secrets) ? entry.secrets.map(String).filter(Boolean) : [],
        history: Array.isArray(entry.history) ? entry.history.map(String).filter(Boolean) : [],
      };
    }
  }
  const innerRaw = existing.inner && typeof existing.inner === "object" ? existing.inner : {};
  const opinions = {};
  if (innerRaw.opinions && typeof innerRaw.opinions === "object") {
    for (const [k, v] of Object.entries(innerRaw.opinions)) {
      const kk = String(k || "").trim(); const vv = String(v || "").trim().slice(0, 120);
      if (kk && vv) opinions[kk] = vv;
    }
  }
  const cleanList = (arr, maxLen, maxChars) => (Array.isArray(arr) ? arr : [])
    .map((x) => String(x || "").trim().slice(0, maxChars))
    .filter(Boolean)
    .slice(-maxLen);
  const thoughtStream = (Array.isArray(innerRaw.thoughtStream) ? innerRaw.thoughtStream : [])
    .map((t) => {
      if (typeof t === "string") return { text: t.trim().slice(0, 180), turn: 0, silent: false };
      return { text: String(t?.text || "").trim().slice(0, 180), turn: Number(t?.turn) || 0, silent: !!t?.silent };
    })
    .filter((t) => t.text)
    .slice(-5);
  const derivedTemp = deriveCharacterTemperament(charObj);
  const baseline = String(innerRaw.baseline || derivedTemp.baselineMood || "").trim().slice(0, 80);
  const rawMood = String(innerRaw.mood || existing.mood || "").trim().slice(0, 60);
  const effectiveMood = (!rawMood || (FLAT_MOODS.has(rawMood.toLowerCase()) && baseline)) ? (baseline || rawMood || "neutral") : rawMood;
  const rawInt = Number(innerRaw.intensity);
  const intensity = Number.isFinite(rawInt) ? Math.max(1, Math.min(5, Math.round(rawInt))) : 2;
  const inner = {
    baseline,
    mood: effectiveMood,
    intensity,
    moodCause: String(innerRaw.moodCause || innerRaw.cause || "").trim().slice(0, 140),
    lingering: String(innerRaw.lingering || "").trim().slice(0, 120),
    moodTurns: Math.max(0, Number(innerRaw.moodTurns) || 0),
    lingeringTurns: Math.max(0, Number(innerRaw.lingeringTurns) || 0),
    wantNow: String(innerRaw.wantNow || innerRaw.want || "").trim().slice(0, 160),
    hiding: String(innerRaw.hiding || "").trim().slice(0, 160),
    worries: cleanList(innerRaw.worries, 3, 95),
    hopes: cleanList(innerRaw.hopes, 3, 95),
    fears: cleanList(innerRaw.fears, 2, 95),
    desires: cleanList(innerRaw.desires, 3, 95),
    plans: cleanList(innerRaw.plans, 3, 110),
    thoughtStream,
    opinions,
  };
  return {
    goals: { longTerm: normGoalList(goalsRaw.longTerm), shortTerm: normGoalList(goalsRaw.shortTerm) },
    secrets,
    mood: effectiveMood,
    inner,
    seeded: !!existing.seeded,
    manaEnabled: defaultMana,
    needs: initCharacterNeeds(st.settings.needsConfig, existing.needs, { manaEnabled: defaultMana }),
    beliefs,
    knowledge,
  };
}

export function appendThoughtToSpace(storyState, charId, thoughtText, { turn = 0, silent = false, char = null } = {}) {
  const txt = String(thoughtText || "").replace(/\s+/g, " ").trim().slice(0, 180);
  if (!charId || !txt) return normalizeStoryState(storyState);
  const next = normalizeStoryState(storyState);
  const sp = ensureCharacterSpace(next, charId, char);
  const prev = sp.inner.thoughtStream || [];
  if (!prev.length || prev[prev.length - 1].text !== txt) {
    sp.inner.thoughtStream = [...prev, { text: txt, turn: Number(turn) || 0, silent: !!silent }].slice(-5);
  }
  next.spaces[charId] = sp;
  return next;
}

export function formatBodyAwareness(needs = {}, needsConfig = DEFAULT_NEEDS_CONFIG, { manaEnabled = false, charName = "" } = {}) {
  const cfg = normalizeNeedsConfig(needsConfig);
  const sensations = [];
  const map = {
    health: ["body aching, weak, barely holding together", "bruised and physically worn down"],
    stamina: ["legs heavy, chest heaving for breath", "winded and slowing down"],
    pain: ["sharp, throbbing pain demanding attention", "dull persistent ache tugging at focus"],
    fatigue: ["eyelids heavy, thoughts fogging from exhaustion", "yawning tiredness settling into shoulders"],
    hunger: ["hollow, gnawing ache in the stomach", "stomach quietly reminding them it's been too long since eating"],
    thirst: ["parched, dry throat", "mouth dry and wanting water"],
    stress: ["tight chest, coiled nerves, hair-trigger edge", "restless knot of tension under the ribs"],
    arousal: ["flushed warmth and electric physical pull", "warm, distracted physical awareness"],
    bladder: ["pressing physical urgency needing a break soon", "growing distraction needing a restroom"],
    bowels: ["urgent abdominal discomfort", "uncomfortable pressure"],
    mana: ["magical reserves drained hollow", "faint tingling depletion"],
  };
  for (const item of cfg) {
    if (item.optional && item.key === "mana" && !manaEnabled) continue;
    const val = Number(needs?.[item.key]);
    if (!Number.isFinite(val)) continue;
    const pct = (val - item.min) / Math.max(1, item.max - item.min);
    const cues = map[item.key];
    if (!cues) continue;
    if (item.group === "resource") {
      if (pct <= 0.25) sensations.push(cues[0]);
      else if (pct <= 0.5) sensations.push(cues[1]);
    } else {
      if (pct >= 0.75) sensations.push(cues[0]);
      else if (pct >= 0.55) sensations.push(cues[1]);
    }
  }
  if (!sensations.length) return "";
  return (charName ? charName + "'s body feels: " : "Body awareness: ") + sensations.slice(0, 3).join("; ") + ".";
}

export function applyNeedsTimeDelta(needs = {}, needsConfig = DEFAULT_NEEDS_CONFIG, minutes = 0, { manaEnabled = false, resting = false } = {}) {
  const cfg = normalizeNeedsConfig(needsConfig);
  const hours = Math.max(0, Number(minutes) || 0) / 60;
  const out = { ...needs };
  for (const item of cfg) {
    if (item.optional && item.key === "mana" && !manaEnabled) { delete out[item.key]; continue; }
    const cur = Number.isFinite(Number(out[item.key])) ? Number(out[item.key]) : item.defaultValue;
    let rate = item.decayPerHour;
    if (resting) {
      if (item.key === "stamina") rate = 20;
      else if (item.key === "fatigue") rate = -18;
      else if (item.key === "stress") rate = -8;
      else if (item.key === "health") rate = 4;
    }
    out[item.key] = Math.round(Math.max(item.min, Math.min(item.max, cur + rate * hours)));
  }
  return out;
}

export function applyNeedsChanges(needs = {}, needsConfig = DEFAULT_NEEDS_CONFIG, changes = {}, { manaEnabled = false } = {}) {
  const cfg = normalizeNeedsConfig(needsConfig);
  const byKey = new Map(cfg.map((c) => [c.key, c]));
  const out = initCharacterNeeds(cfg, needs, { manaEnabled });
  if (!changes || typeof changes !== "object") return out;
  for (const [kRaw, val] of Object.entries(changes)) {
    const k = String(kRaw).toLowerCase().trim();
    const item = byKey.get(k) || cfg.find((c) => c.label.toLowerCase() === k);
    if (!item) continue;
    if (item.optional && item.key === "mana" && !manaEnabled) continue;
    const cur = Number.isFinite(Number(out[item.key])) ? Number(out[item.key]) : item.defaultValue;
    let next = cur;
    if (typeof val === "number" && Number.isFinite(val)) next = cur + val;
    else if (typeof val === "string") {
      const m = /^([+-])\s*(\d+(?:\.\d+)?)$/.exec(val.trim());
      if (m) next = cur + (m[1] === "-" ? -Number(m[2]) : Number(m[2]));
      else if (/^=\s*(\d+(?:\.\d+)?)$/.test(val.trim())) next = Number(val.trim().slice(1));
      else if (Number.isFinite(Number(val))) next = cur + Number(val);
    }
    out[item.key] = Math.round(Math.max(item.min, Math.min(item.max, next)));
  }
  return out;
}

export function formatNeedsGuidance(needs = {}, needsConfig = DEFAULT_NEEDS_CONFIG, { manaEnabled = false, charName = "" } = {}) {
  const cfg = normalizeNeedsConfig(needsConfig);
  const parts = [];
  const alerts = [];
  for (const item of cfg) {
    if (item.optional && item.key === "mana" && !manaEnabled) continue;
    const val = Number.isFinite(Number(needs[item.key])) ? Number(needs[item.key]) : item.defaultValue;
    const span = Math.max(1, item.max - item.min);
    const pct = (val - item.min) / span;
    parts.push(item.label + " " + val + "/" + item.max);
    const cueMap = {
      health: ["badly hurt — flinches, favors wounds, prioritizes survival", "bruised or sore — visibly guarded"],
      stamina: ["exhausted — heavy breathing, sluggish movement", "winded — pacing effort"],
      mana: ["magically drained — hesitant to cast", "running low on magic"],
      pain: ["in sharp pain — terse, wincing, short-tempered", "aching — distracted, stiff posture"],
      stress: ["frayed nerves — defensive, sharp-tongued, quick to snap", "tense — alert, impatient"],
      fatigue: ["bone-tired — heavy-lidded, blunt, wants rest", "worn down — irritable, low patience"],
      hunger: ["starving — distracted by food, restless", "hungry — eyes food, mentions eating"],
      thirst: ["parched — dry voice, wants water", "thirsty — reaches for a drink"],
      arousal: ["strongly flushed and distracted by physical tension", "restless physical tension"],
      bladder: ["urgently needs to step away to relieve themselves", "fidgety, looking for a break"],
      bowels: ["urgently needs a restroom break", "visibly uncomfortable"],
    };
    const cues = cueMap[item.key];
    if (item.group === "resource") {
      if (pct <= 0.25) alerts.push("critically low " + item.label.toLowerCase() + " (" + (cues ? cues[0] : "weak, struggling") + ")");
      else if (pct <= 0.5) alerts.push("low " + item.label.toLowerCase() + " (" + (cues ? cues[1] : "visibly drained") + ")");
    } else {
      if (pct >= 0.75) alerts.push("severe " + item.label.toLowerCase() + " (" + (cues ? cues[0] : "strongly affects focus, posture, and decisions") + ")");
      else if (pct >= 0.5) alerts.push("elevated " + item.label.toLowerCase() + " (" + (cues ? cues[1] : "noticeable discomfort or distraction") + ")");
    }
  }
  if (!parts.length) return { summary: "", alerts: [], text: "" };
  const text = (charName ? charName + "'s physical state: " : "Physical state: ") + parts.join(", ") + "."
    + (alerts.length ? " Behavioral impact: " + alerts.join("; ") + "." : "");
  return { summary: parts.join(", "), alerts, text };
}

export function parseTimeSkip(arg = "") {
  const s = String(arg || "").trim().toLowerCase();
  if (!s) return { minutes: 60, label: "1 hour" };
  if (/next\s+morning|dawn/.test(s)) return { minutes: 480, label: "until next morning", targetTod: "Morning" };
  if (/next\s+night|nightfall|evening/.test(s)) return { minutes: 360, label: "until evening", targetTod: "Evening" };
  let totalMin = 0;
  const re = /(\d+(?:\.\d+)?)\s*(d|day|days|h|hr|hrs|hour|hours|m|min|mins|minute|minutes)/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const n = Number(m[1]); const u = m[2];
    if (u.startsWith("d")) totalMin += n * 1440;
    else if (u.startsWith("h")) totalMin += n * 60;
    else totalMin += n;
  }
  if (totalMin <= 0) {
    const bare = Number(s);
    totalMin = (Number.isFinite(bare) && bare > 0) ? bare * 60 : 60;
  }
  return { minutes: Math.round(totalMin), label: arg.trim() };
}

const TOD_CYCLE = ["Night", "Dawn", "Morning", "Midday", "Afternoon", "Evening", "Late Night"];
export function advanceSceneTime(scene = {}, minutes = 0, label = "") {
  const next = {
    location: String(scene.location || ""),
    time: String(scene.time || ""),
    date: String(scene.date || ""),
    weather: String(scene.weather || ""),
    turnCount: Number(scene.turnCount) || 0,
    elapsedMinutes: (Number(scene.elapsedMinutes) || 0) + Math.max(0, Number(minutes) || 0),
  };
  const m24 = /^(\d{1,2}):(\d{2})(?:\s*(am|pm))?$/i.exec(next.time.trim());
  if (m24) {
    let hh = Number(m24[1]); const mm = Number(m24[2]); const ampm = m24[3]?.toLowerCase();
    if (ampm === "pm" && hh < 12) hh += 12;
    if (ampm === "am" && hh === 12) hh = 0;
    const total = hh * 60 + mm + Math.max(0, Number(minutes) || 0);
    const daysAdded = Math.floor(total / 1440);
    const rem = total % 1440;
    const nh = Math.floor(rem / 60); const nm = rem % 60;
    if (ampm) {
      const suf = nh >= 12 ? "PM" : "AM";
      const h12 = nh % 12 || 12;
      next.time = h12 + ":" + String(nm).padStart(2, "0") + " " + suf;
    } else {
      next.time = String(nh).padStart(2, "0") + ":" + String(nm).padStart(2, "0");
    }
    if (daysAdded > 0) {
      const dayMatch = /day\s*(\d+)/i.exec(next.date);
      if (dayMatch) next.date = next.date.replace(/day\s*\d+/i, "Day " + (Number(dayMatch[1]) + daysAdded));
      else if (!next.date) next.date = "Day " + (1 + daysAdded);
    }
  } else if (minutes >= 60) {
    const idx = TOD_CYCLE.findIndex((t) => t.toLowerCase() === next.time.trim().toLowerCase());
    const steps = Math.max(1, Math.round(minutes / 180));
    if (idx >= 0) {
      next.time = TOD_CYCLE[(idx + steps) % TOD_CYCLE.length];
      if (idx + steps >= TOD_CYCLE.length) {
        const dayMatch = /day\s*(\d+)/i.exec(next.date);
        const daysAdded = Math.floor((idx + steps) / TOD_CYCLE.length);
        if (dayMatch) next.date = next.date.replace(/day\s*\d+/i, "Day " + (Number(dayMatch[1]) + daysAdded));
        else if (!next.date) next.date = "Day " + (1 + daysAdded);
      }
    } else if (!next.time && label) {
      next.time = "+" + label;
    }
  }
  return next;
}

export function formatSceneHeaderForPrompt(scene = {}, presentNames = [], absentNames = [], presenceStates = {}, groupMembers = []) {
  const parts = [];
  if (scene.location) parts.push("Location: " + scene.location);
  const timeStr = [scene.date, scene.time].filter(Boolean).join(", ");
  if (timeStr) parts.push("Time: " + timeStr);
  if (scene.weather) parts.push("Weather: " + scene.weather);
  if (presentNames.length) parts.push("Present: " + presentNames.join(", "));
  const specialStates = [];
  if (presenceStates && typeof presenceStates === "object" && Array.isArray(groupMembers)) {
    for (const m of groupMembers) {
      const st = presenceStates[m.id];
      if (st && st !== "present" && st !== "absent") specialStates.push(m.name + " (" + st + ")");
    }
  }
  if (specialStates.length) parts.push("Impaired/distant: " + specialStates.join(", "));
  if (!parts.length) return "";
  return "[Scene header: " + parts.join(" | ") + "]";
}

export function formatStoryStateForPrompt(state = {}, activeCharId = null, groupMembers = [], userName = "User") {
  const lines = [];
  const nameOf = (id) => (id === "user" ? userName : (groupMembers.find((m) => m.id === id)?.name || id));
  const invEntries = Object.entries(state.inventory || {}).filter(([, items]) => Array.isArray(items) && items.length);
  if (invEntries.length) lines.push("Inventory: " + invEntries.map(([k, v]) => nameOf(k) + " (" + v.join(", ") + ")").join("; "));
  const condEntries = Object.entries(state.conditions || {}).filter(([, items]) => Array.isArray(items) && items.length);
  if (condEntries.length) lines.push("Conditions/Injuries: " + condEntries.map(([k, v]) => nameOf(k) + " (" + v.join(", ") + ")").join("; "));
  if (Array.isArray(state.facts) && state.facts.length) lines.push("Key facts: " + state.facts.slice(-8).join("; "));
  if (!lines.length) return "";
  return "[Story state:\n" + lines.join("\n") + "]";
}

export function computeWitnessesForMessage({ presentIds = [], presenceStates = {}, whisperToId = null, allMemberIds = [] } = {}) {
  if (whisperToId) return [whisperToId];
  const ids = Array.isArray(presentIds) && presentIds.length ? presentIds : allMemberIds;
  return ids.filter((id) => (presenceStates?.[id] || "present") === "present");
}

const STOP_WORDS = new Set(["the","and","for","that","with","this","from","have","were","been","they","them","their","what","when","where","which","will","would","could","should","about","into","there","here","just","then","than","your","you","his","her","she","him","its","our","are","was","but","not","all","can","had","has","did","does","out","off","too","very"]);
function tokenizeText(text) {
  return new Set(String(text || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP_WORDS.has(w)));
}

export function scoreMemoryRelevance(mem, queryText = "", currentTurn = 0) {
  if (!mem || !mem.content) return 0;
  const imp = Math.max(0, Math.min(1, Number(mem.importance ?? 0.5)));
  const age = Math.max(0, (Number(currentTurn) || 0) - (Number(mem.turn_created) || 0));
  const recency = 1 / (1 + age * 0.08);
  const qTokens = tokenizeText(queryText);
  const mTokens = tokenizeText(mem.content + " " + (Array.isArray(mem.tags) ? mem.tags.join(" ") : ""));
  let overlap = 0;
  if (qTokens.size && mTokens.size) {
    let hits = 0;
    for (const w of qTokens) if (mTokens.has(w)) hits++;
    overlap = hits / Math.max(1, Math.min(qTokens.size, 8));
  }
  const isFaded = !!mem.faded || (imp < 0.35 && age > 12 && overlap < 0.25);
  const fadePenalty = isFaded ? 0.15 : 1;
  return (overlap * 0.45 + imp * 0.38 + recency * 0.17) * fadePenalty;
}

export function fadeLowImportanceMemories(memories = [], currentTurn = 0, { threshold = 0.35, ageTurns = 15 } = {}) {
  const fadedIds = [];
  for (const m of memories) {
    if (!m || m.faded) continue;
    const imp = Number(m.importance ?? 0.5);
    const age = Math.max(0, (Number(currentTurn) || 0) - (Number(m.turn_created) || 0));
    if (imp < threshold && age >= ageTurns) fadedIds.push(m.id);
  }
  return fadedIds;
}

export function recallCharacterMemories(memories = [], queryText = "", { currentTurn = 0, maxTokens = 280, maxCount = 6 } = {}) {
  const scored = (Array.isArray(memories) ? memories : [])
    .filter((m) => m && m.content && !m.faded)
    .map((m) => ({ mem: m, score: scoreMemoryRelevance(m, queryText, currentTurn) }))
    .filter((x) => x.score > 0.12)
    .sort((a, b) => b.score - a.score);
  const recalled = [];
  let tokensUsed = 0;
  for (const item of scored) {
    if (recalled.length >= maxCount) break;
    const t = estTokens(item.mem.content) + 6;
    if (tokensUsed + t > maxTokens && recalled.length > 0) continue;
    recalled.push({ ...item.mem, _score: Number(item.score.toFixed(3)) });
    tokensUsed += t;
  }
  return { recalled, tokensUsed };
}

export function distortRumor(text, { rng = Math.random } = {}) {
  const s = String(text || "").trim();
  if (!s) return "";
  const qualifiers = ["supposedly ", "apparently ", "word is that ", "someone claimed "];
  const q = qualifiers[Math.floor((typeof rng === "function" ? rng() : Math.random()) * qualifiers.length)] || "supposedly ";
  if (/^(supposedly|apparently|word is|someone claimed|rumor)/i.test(s)) return s;
  return q + s.charAt(0).toLowerCase() + s.slice(1);
}

export function formatCharacterSpaceForPrompt({
  char, space, recalledMemories = [], needsConfig = DEFAULT_NEEDS_CONFIG,
  charsById = new Map(), allSpaces = {}, relationships = [], userName = "User", settings = null,
} = {}) {
  if (!char || !space) return { text: "", needsGuidance: "", stats: { memoriesCount: 0, beliefsCount: 0, goalsCount: 0, secretsCount: 0, knowledgeCount: 0, needsHighlighted: 0 } };
  const lines = [];
  lines.push("[PRIVATE MIND OF " + char.name.toUpperCase() + " — only " + char.name + " knows this:]");
  const inn = space.inner && typeof space.inner === "object" ? space.inner : {};
  if (inn.baseline) lines.push("Natural temperament (resting baseline): " + inn.baseline + " — let this color tone naturally unless events shift it.");
  const curMood = inn.mood || (space.mood && space.mood !== "neutral" ? space.mood : "");
  if (curMood) {
    const intTag = Number(inn.intensity) >= 4 ? " [strong]" : Number(inn.intensity) === 3 ? " [noticeable]" : Number(inn.intensity) === 1 ? " [subtle]" : "";
    lines.push("Current feeling: " + curMood + intTag + (inn.moodCause ? " (because: " + inn.moodCause + ")" : ""));
  }
  if (inn.lingering) lines.push("Lingering aftertaste from earlier: " + inn.lingering);
  if (inn.wantNow) lines.push("What " + char.name + " wants RIGHT NOW: " + inn.wantNow);
  if (inn.hiding) lines.push("What " + char.name + " is hiding or holding back: " + inn.hiding);
  const mindBits = [];
  if (Array.isArray(inn.desires) && inn.desires.length) mindBits.push("Desires: " + inn.desires.join("; "));
  if (Array.isArray(inn.worries) && inn.worries.length) mindBits.push("Worries: " + inn.worries.join("; "));
  if (Array.isArray(inn.hopes) && inn.hopes.length) mindBits.push("Hopes: " + inn.hopes.join("; "));
  if (Array.isArray(inn.fears) && inn.fears.length) mindBits.push("Fears: " + inn.fears.join("; "));
  if (Array.isArray(inn.plans) && inn.plans.length) mindBits.push("Personal plans: " + inn.plans.join("; "));
  if (mindBits.length) lines.push(mindBits.join(" | "));
  const opEntries = inn.opinions && typeof inn.opinions === "object" ? Object.entries(inn.opinions).filter(([k, v]) => k && v) : [];
  if (opEntries.length) lines.push("Current read on others: " + opEntries.slice(0, 6).map(([k, v]) => k + " — " + v).join("; "));
  const recentThoughts = Array.isArray(inn.thoughtStream) ? inn.thoughtStream.slice(-3) : [];
  if (recentThoughts.length) {
    lines.push("Recent private thoughts: " + recentThoughts.map((t) => (t.silent ? "[silent] " : "") + t.text).join(" / "));
  }
  let needsGuidance = "";
  let needsHighlighted = 0;
  if (!settings || settings.needsEnabled !== false) {
    const body = formatBodyAwareness(space.needs, needsConfig, { manaEnabled: !!space.manaEnabled, charName: char.name });
    if (body) lines.push(body);
    const ng = formatNeedsGuidance(space.needs, needsConfig, { manaEnabled: !!space.manaEnabled, charName: char.name });
    if (ng.text) { lines.push(ng.text); needsGuidance = ng.text; needsHighlighted = ng.alerts.length; }
  }
  const activeLong = (space.goals?.longTerm || []).filter((g) => g.status === "active");
  const activeShort = (space.goals?.shortTerm || []).filter((g) => g.status === "active");
  if (activeLong.length) lines.push("Long-term goals: " + activeLong.map((g) => g.text).join("; "));
  if (activeShort.length) lines.push("Current scene goals: " + activeShort.map((g) => g.text).join("; "));
  const activeSecrets = (space.secrets || []).filter((s) => !s.slipped);
  if (activeSecrets.length) {
    const pressure = Math.max(Number(space.needs?.stress || 0), Number(space.needs?.pain || 0), Number(space.needs?.arousal || 0));
    lines.push("Secrets " + char.name + " is hiding: " + activeSecrets.map((s) => {
      const slipNote = (pressure >= 65 || s.slipRisk === "high") ? " (under pressure — might accidentally let a hint slip)" : " (guard closely)";
      return s.text + slipNote;
    }).join("; "));
  }
  if (Array.isArray(relationships) && relationships.length && (activeLong.length || activeShort.length)) {
    const tense = relationships.filter((r) => r.from_id === char.id && Number(r.affinity || 0) <= -2);
    if (tense.length) {
      const names = tense.map((r) => (r.to_id === "user" ? userName : (charsById.get(r.to_id)?.name || r.to_name || "someone"))).join(", ");
      lines.push("Goal tension: Your aims are in friction with " + names + "; stay guarded or push back when your goals clash.");
    }
  }
  const beliefs = Array.isArray(space.beliefs) ? space.beliefs : [];
  if (beliefs.length) {
    lines.push("What " + char.name + " believes to be true (act on these beliefs, even if mistaken): " + beliefs.slice(-8).map((b) => b.text + (b.source === "rumor" ? " (heard as rumor)" : "")).join("; "));
  }
  const kEntries = Object.entries(space.knowledge || {});
  if (kEntries.length) {
    const kLines = [];
    for (const [otherId, info] of kEntries) {
      const fallbackName = otherId === "user" ? userName : (charsById.get(otherId)?.name || "Stranger");
      const knownName = info.name || fallbackName;
      const bits = [];
      if (info.appearance) bits.push("looks: " + info.appearance);
      if (info.secrets?.length) bits.push("known secrets: " + info.secrets.join(", "));
      if (info.history?.length) bits.push("history: " + info.history.slice(-3).join("; "));
      if (bits.length || info.name) kLines.push(knownName + (bits.length ? " — " + bits.join(" | ") : ""));
    }
    if (kLines.length) lines.push("What " + char.name + " knows about others: " + kLines.join(" ;; "));
  }
  if (Array.isArray(recalledMemories) && recalledMemories.length) {
    lines.push("Recalled memories:\n" + recalledMemories.map((m) => "- " + m.content + (m.source === "rumor" ? " (rumor)" : "")).join("\n"));
  }
  const text = lines.length > 1 ? lines.join("\n") : "";
  return {
    text, needsGuidance,
    stats: {
      memoriesCount: recalledMemories.length, beliefsCount: beliefs.length,
      goalsCount: activeLong.length + activeShort.length, secretsCount: activeSecrets.length,
      knowledgeCount: kEntries.length, needsHighlighted,
    },
  };
}

// v2.12.2: Narrator reliability — minimum token budget, unclosed <think> handling, and fallback extraction.
export const NARRATOR_MIN_TOKENS = 1200;
export function resolveNarratorSampler(sampler = null) {
  const s = sampler && typeof sampler === "object" ? { ...sampler } : {};
  const cur = Number(s.max_tokens) || 0;
  s.max_tokens = Math.max(NARRATOR_MIN_TOKENS, cur);
  return s;
}
export function extractNarratorText(rawContent = "", rawReasoning = "", { allowThinkFallback = false } = {}) {
  let s = String(rawContent || "");
  const thinkParts = [];
  if (String(rawReasoning || "").trim()) thinkParts.push(String(rawReasoning).trim());
  // Strip closed <think>...</think> blocks
  s = s.replace(/<think>([\s\S]*?)<\/think>/gi, (_, inner) => {
    const t = String(inner || "").trim();
    if (t) thinkParts.push(t);
    return "";
  });
  // Detect unclosed <think>
  let hadUnclosedThink = false;
  let unclosedBody = "";
  const openIdx = s.search(/<think>/i);
  if (openIdx >= 0) {
    hadUnclosedThink = true;
    unclosedBody = s.slice(openIdx).replace(/^<think>/i, "").trim();
    if (unclosedBody) thinkParts.push(unclosedBody);
    s = s.slice(0, openIdx);
  }
  let prose = extractThought(s).publicText.trim();
  let usedFallback = false;
  if (!prose && allowThinkFallback) {
    const candidate = unclosedBody || thinkParts[thinkParts.length - 1] || "";
    if (candidate) {
      // Prefer the last substantive paragraph that looks like prose rather than meta-planning.
      const paras = candidate.split(/\n\s*\n+/).map((p) => p.replace(/^\s*[-*•]+\s*/, "").trim()).filter(Boolean);
      const metaRe = /^(okay|alright|let'?s|i need to|the user|thinking|plan:|draft:|step \d|first,|next,|wait,|hmm)/i;
      const good = paras.filter((p) => p.length >= 20 && !metaRe.test(p));
      prose = (good.length ? good[good.length - 1] : (paras[paras.length - 1] || candidate)).trim();
      usedFallback = !!prose;
    }
  }
  const reasoning = thinkParts.join("\n\n").trim();
  return { prose, reasoning, hadUnclosedThink, usedFallback, empty: !prose };
}

export function buildNarratorPrompt({
  group = null, groupMembers = [], character = null, persona = null, messages = [],
  lorebooks = [], timedState = null, authorNote = null, summary = "", memoryNotes = [],
  storyState = null, presentIds = null, maxContext = 8192, maxResponseTokens = 700,
  rng = Math.random, now = new Date(),
} = {}) {
  const stNorm = normalizeStoryState(storyState);
  const stSet = stNorm.settings;
  const userName = persona?.name || "User";
  const allChars = groupMembers.length ? groupMembers : (character ? [character] : []);
  const presentSet = presentIds ? new Set(presentIds) : new Set(allChars.map((c) => c.id));
  const presentChars = allChars.filter((c) => presentSet.has(c.id));
  const absentNames = allChars.filter((c) => !presentSet.has(c.id)).map((c) => c.name);
  const presentNames = presentChars.map((c) => c.name);
  const macroCtx = { char: presentNames[0] || "Narrator", user: userName, group: presentNames, messages, rng, now };
  const sharedBooks = (lorebooks || []).filter((b) => b && b.scope !== "character");
  const lorebookResult = evaluateLorebooks(sharedBooks, messages, { timedState, macroCtx, rng });
  const wiText = lorebookResult.activated.map((a) => a.content).join("\n");
  const sysLines = [
    "You are the Narrator of an immersive interactive story. Write each turn as cohesive literary story prose weaving together setting, sensory details, physical actions, and dialogue from the characters present.",
    "Treat " + userName + "'s message as their character's action in the scene rather than a chat prompt that one character must answer.",
    "STRICT PRIVACY & KNOWLEDGE DISCIPLINE: Each character only knows what they witnessed or were told. NEVER reveal any character's private thoughts (<thought>) or unslipped secrets directly in narration — show internal tension only through visible body language, hesitation, or slips.",
  ];
  if (stSet.proseRulesEnabled && stSet.proseRulesText) sysLines.push("Writing rules: " + expandMacros(stSet.proseRulesText, macroCtx));
  sysLines.push(buildMatureContentBlock(stSet, { narrator: true }));
  const dirBlock = buildPlotDirectorBlock(storyState);
  if (dirBlock) sysLines.push(dirBlock);
  const sh = formatSceneHeaderForPrompt(stNorm.scene, presentNames, absentNames, stNorm.presence_states, allChars);
  if (sh) sysLines.push(sh);
  const ss = formatStoryStateForPrompt(stNorm.state, null, allChars, userName);
  if (ss) sysLines.push(ss);
  if (persona?.description) sysLines.push("[" + userName + "'s character: " + expandMacros(persona.description, macroCtx) + "]");
  if (presentChars.length) {
    const cast = presentChars.map((c) => {
      const sp = ensureCharacterSpace(stNorm, c.id, c);
      const goals = [...sp.goals.shortTerm, ...sp.goals.longTerm].filter((g) => g.status === "active").map((g) => g.text);
      const bits = ["### " + c.name];
      if (c.description) bits.push(expandMacros(c.description, { ...macroCtx, char: c.name }));
      if (c.personality) bits.push("Personality: " + expandMacros(c.personality, { ...macroCtx, char: c.name }));
      if (sp.mood && sp.mood !== "neutral") bits.push("Visible demeanor/mood: " + sp.mood);
      if (goals.length) bits.push("[Private behavioral driver — show ONLY via action, never state outright: " + goals.join("; ") + "]");
      return bits.join("\n");
    }).join("\n\n");
    sysLines.push("Characters present in this scene:\n" + cast);
  }
  if (wiText) sysLines.push("World info:\n" + wiText);
  if (summary && summary.trim()) sysLines.push("[Story summary so far:\n" + summary.trim() + "]");
  if (Array.isArray(memoryNotes) && memoryNotes.length) {
    sysLines.push("[Story notes:\n" + memoryNotes.map((n) => "- " + (typeof n === "string" ? n : n.text || "")).join("\n") + "]");
  }
  if (authorNote?.text?.trim()) sysLines.push("[Author's note: " + expandMacros(authorNote.text.trim(), macroCtx) + "]");
  const visibleMsgs = messages.filter((m) => !m.hidden);
  const chatMsgs = visibleMsgs.slice(-24).map((m) => {
    const clean = extractThought(activeSwipeText(m)).publicText;
    const spName = m.role === "user" ? userName : (m.speaker_name || "Narrator");
    return {
      role: m.is_system || m.role === "system" ? "system" : (m.role === "user" ? "user" : "assistant"),
      content: m.role === "system" || m.is_system ? clean : (spName + ": " + clean),
    };
  });
  const finalMessages = [{ role: "system", content: sysLines.join("\n\n") }, ...chatMsgs];
  const promptTokens = finalMessages.reduce((s, m) => s + estTokens(m.content) + 4, 0);
  const formattedText = finalMessages.map((m) => "[" + m.role.toUpperCase() + "]\n" + m.content).join("\n\n---\n\n");
  return {
    messages: finalMessages, formattedText, promptTokens, maxContext, lorebookResult,
    storyMeta: { enabled: true, narratorMode: true, sceneHeader: sh, proseRulesApplied: !!stSet.proseRulesEnabled },
  };
}

// v2.12.3: Goal retirement — auto-expire stale short-term/scene goals and cap active goals.
export const SHORT_TERM_GOAL_EXPIRE_TURNS = 8;
export const MAX_ACTIVE_SHORT_TERM_GOALS = 3;
export const MAX_ACTIVE_LONG_TERM_GOALS = 3;
export function retireAndCapGoals(space, { turnCount = 0, sceneShifted = false, expireTurns = SHORT_TERM_GOAL_EXPIRE_TURNS, maxShort = MAX_ACTIVE_SHORT_TERM_GOALS, maxLong = MAX_ACTIVE_LONG_TERM_GOALS } = {}) {
  const changes = [];
  if (!space || !space.goals) return changes;
  const curTurn = Math.max(0, Math.round(Number(turnCount) || 0));
  const effExpire = Math.max(2, Math.round(Number(expireTurns) || SHORT_TERM_GOAL_EXPIRE_TURNS));
  const shiftExpire = Math.max(3, Math.floor(effExpire / 2));
  for (const g of (space.goals.shortTerm || [])) {
    if (g.status !== "active") continue;
    const anchor = Number.isFinite(Number(g.lastProgressTurn)) ? Number(g.lastProgressTurn) : (Number(g.createdTurn) || 0);
    const age = curTurn - anchor;
    if (age >= effExpire || (sceneShifted && age >= shiftExpire)) {
      g.status = "expired";
      g.resolvedTurn = curTurn;
      changes.push("expired:" + g.text.slice(0, 24));
    }
  }
  const capScope = (list, maxActive, tag) => {
    if (!Array.isArray(list)) return;
    const active = list.filter((g) => g.status === "active");
    if (active.length > maxActive) {
      // Retire oldest active goals first (lowest lastProgressTurn / createdTurn)
      const sorted = active.slice().sort((a, b) => (a.lastProgressTurn || a.createdTurn || 0) - (b.lastProgressTurn || b.createdTurn || 0));
      const toRetire = sorted.slice(0, active.length - maxActive);
      for (const g of toRetire) {
        g.status = "expired";
        g.resolvedTurn = curTurn;
        changes.push("capped:" + tag + ":" + g.text.slice(0, 24));
      }
    }
    // Trim old resolved history to keep story_state compact
    const keepActive = list.filter((g) => g.status === "active");
    const resolved = list.filter((g) => g.status !== "active").slice(-8);
    list.length = 0;
    list.push(...resolved, ...keepActive);
  };
  capScope(space.goals.shortTerm, Math.max(1, Number(maxShort) || MAX_ACTIVE_SHORT_TERM_GOALS), "short");
  capScope(space.goals.longTerm, Math.max(1, Number(maxLong) || MAX_ACTIVE_LONG_TERM_GOALS), "long");
  return changes;
}

export function buildExtractionPrompt({
  recentMessages = [], characters = [], storyState = null, userName = "User",
  includeMemories = true, includeGoals = false,
} = {}) {
  const st = normalizeStoryState(storyState);
  const charList = characters.map((c) => {
    const sp = ensureCharacterSpace(st, c.id, c);
    const shortCard = String(c.personality || c.description || "").replace(/\s+/g, " ").trim().slice(0, 60);
    const bits = [sp.inner.baseline ? "baseline: " + sp.inner.baseline : "", shortCard].filter(Boolean).join("; ");
    return c.name + (bits ? " (" + bits + ")" : "");
  }).join(", ");
  const needKeys = st.settings.needsConfig.map((n) => n.key).join(", ");
  const transcript = recentMessages.slice(-4).map((m) => {
    const who = m.role === "user" ? userName : (m.speaker_name || "Narrator");
    const txt = extractThought(activeSwipeText(m)).publicText.slice(0, 260);
    const wTag = m.extra?.whisper_to ? " [whispered privately]" : "";
    return who + wTag + ": " + txt;
  }).join("\n");
  const sys = [
    "You are a compact story-state extractor. Analyze the latest roleplay turn and return ONLY valid JSON (no markdown, no explanation).",
    "Extract ONLY changes that clearly happened in the latest turn. Omit unchanged fields or use empty objects/arrays.",
    "JSON schema:",
    "{",
    '  "scene": { "location": "", "time": "", "weather": "" },',
    '  "needs": { "<CharName>": { "<needKey>": "+10 or -10" } },',
    '  "moods": { "<CharName>": "brief mood word" },',
    '  "inner": { "<CharName>": { "mood": "current feeling (keep their baseline temperament unless an event shifted it; avoid generic neutral/focused)", "intensity": 1-5, "cause": "why they feel this way", "lingering": "lingering feeling from earlier (optional)", "want": "what they want right now", "hiding": "what they are holding back", "worries": ["short worry"], "hopes": ["short hope"], "fears": ["short fear"], "desires": ["short desire"], "plans": ["personal plan"], "opinions": { "<OtherName>": "evolving feeling about them" } } },',
    '  "state": { "inventory_add": { "<Name>": ["item"] }, "inventory_remove": { "<Name>": ["item"] }, "conditions_add": { "<Name>": ["injury/status"] }, "conditions_remove": { "<Name>": [] }, "facts_add": ["important world fact"] },',
    '  "npcs": [ { "name": "NPC Name", "description": "brief description of new side character" } ],',
    includeMemories ? '  "memories": [ { "character": "<CharName or ALL_PRESENT>", "content": "short 1-sentence memory", "importance": 0.6, "tags": ["keyword"] } ],' : "",
    '  "beliefs": [ { "character": "<CharName>", "text": "what they now believe", "possiblyFalse": false, "source": "witnessed|told|rumor" } ],',
    '  "knowledge": [ { "observer": "<CharName>", "subject": "<OtherName>", "name": "", "appearance": "", "secret": "", "history": "" } ],',
    includeGoals ? '  "goals": [ { "character": "<CharName>", "scope": "shortTerm|longTerm", "action": "add|done|failed|progress", "text": "goal text" } ]' : "",
    "}",
  ].filter(Boolean).join("\n");
  const user = [
    "Characters: " + (charList || "none") + " (User: " + userName + ")",
    includeGoals ? ("Active goals (retire shortTerm/scene goals as action:'done' once fulfilled or action:'failed' if abandoned or if the scene shifted to a new location/time/topic; keep active goals tight and only add genuinely new goals): " + characters.map((c) => {
      const sp = ensureCharacterSpace(st, c.id, c);
      const stG = (sp.goals?.shortTerm || []).filter((g) => g.status === "active").map((g) => "[scene] " + g.text);
      const ltG = (sp.goals?.longTerm || []).filter((g) => g.status === "active").map((g) => "[long] " + g.text);
      const gs = [...stG, ...ltG];
      return gs.length ? (c.name + ": " + gs.join("; ")) : "";
    }).filter(Boolean).join(" | ") || "none") : "",
    "Available need keys: " + needKeys,
    "Current scene: " + JSON.stringify(st.scene),
    "Latest exchange:\n" + transcript,
    "Return JSON only:",
  ].join("\n\n");
  return [{ role: "system", content: sys }, { role: "user", content: user }];
}

function stripCodeFence(s) {
  return String(s || '').trim().replace(new RegExp('^\\x60{3}(?:json)?\\s*', 'i'), '').replace(new RegExp('\\s*\\x60{3}$', 'i'), '').trim();
}

function repairExtractionJson(text) {
  let s = String(text || "");
  const start = s.indexOf("{");
  if (start < 0) return null;
  s = s.slice(start);
  // Small models sometimes emit a broken key quote: 'thinking': or them":
  s = s.replace(/'([^'\n]{1,40})'\s*:/g, '"$1":');
  s = s.replace(/([\{,]\s*)([A-Za-z_][A-Za-z0-9_]*)"\s*:/g, '$1"$2":');
  const tryParse = (src) => { try { return JSON.parse(src); } catch { return null; } };
  let parsed = tryParse(s);
  if (parsed && typeof parsed === "object") return parsed;
  // Close a response that was cut off by the token limit.
  let inStr = false, esc = false;
  const stack = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") stack.pop();
  }
  let closed = s;
  if (inStr) closed += '"';
  closed = closed.replace(/,\s*$/, "");
  while (stack.length) closed += stack.pop();
  parsed = tryParse(closed);
  if (parsed && typeof parsed === "object") return parsed;
  // Drop a trailing partial key/value and close again.
  const cut = closed.replace(/,\s*"[^"]*"\s*:\s*("[^"]*)?$/, "");
  parsed = tryParse(cut);
  return parsed && typeof parsed === "object" ? parsed : null;
}

export function parseExtractionResult(rawText) {
  const empty = { ok: false, scene: {}, needs: {}, moods: {}, inner: {}, state: {}, npcs: [], memories: [], beliefs: [], knowledge: [], goals: [] };
  const unfenced = stripCodeFence(rawText);
  if (!unfenced) return empty;
  let parsed = null;
  try { parsed = JSON.parse(unfenced); } catch {
    const start = unfenced.indexOf("{"); const end = unfenced.lastIndexOf("}");
    if (start >= 0 && end > start) { try { parsed = JSON.parse(unfenced.slice(start, end + 1)); } catch {} }
  }
  if (!parsed || typeof parsed !== "object") parsed = repairExtractionJson(unfenced);
  if (!parsed || typeof parsed !== "object") return empty;
  return {
    ok: true,
    scene: parsed.scene && typeof parsed.scene === "object" ? parsed.scene : {},
    needs: parsed.needs && typeof parsed.needs === "object" ? parsed.needs : {},
    moods: parsed.moods && typeof parsed.moods === "object" ? parsed.moods : {},
    inner: parsed.inner && typeof parsed.inner === "object" ? parsed.inner : {},
    state: parsed.state && typeof parsed.state === "object" ? parsed.state : {},
    npcs: Array.isArray(parsed.npcs) ? parsed.npcs.filter((n) => n && n.name) : [],
    memories: Array.isArray(parsed.memories) ? parsed.memories.filter((m) => m && m.content) : [],
    beliefs: Array.isArray(parsed.beliefs) ? parsed.beliefs.filter((b) => b && b.character && b.text) : [],
    knowledge: Array.isArray(parsed.knowledge) ? parsed.knowledge.filter((k) => k && k.observer && k.subject) : [],
    goals: Array.isArray(parsed.goals) ? parsed.goals.filter((g) => g && g.character && g.text) : [],
  };
}

export function applyExtractionResult(storyState, extracted, {
  presentIds = [], presenceStates = {}, turnCount = 1, chars = [], userName = "User", whisperToId = null,
} = {}) {
  const next = normalizeStoryState(storyState);
  const ex = extracted || {};
  const changes = [];
  const resolveChar = (name) => matchCharacterByName(String(name || ""), chars);
  const witnesses = computeWitnessesForMessage({
    presentIds, presenceStates: { ...next.presence_states, ...presenceStates }, whisperToId, allMemberIds: chars.map((c) => c.id),
  });
  const witnessSet = new Set(witnesses);
  let sceneShifted = false;
  if (ex.scene && typeof ex.scene === "object") {
    const prevLoc = String(next.scene.location || "").trim().toLowerCase();
    const newLoc = String(ex.scene.location || "").trim();
    if (newLoc) {
      if (prevLoc && newLoc.toLowerCase() !== prevLoc) sceneShifted = true;
      next.scene.location = newLoc; changes.push("location:" + next.scene.location);
    }
    if (ex.scene.time && String(ex.scene.time).trim()) { next.scene.time = String(ex.scene.time).trim(); changes.push("time:" + next.scene.time); }
    if (ex.scene.weather && String(ex.scene.weather).trim()) { next.scene.weather = String(ex.scene.weather).trim(); changes.push("weather:" + next.scene.weather); }
  }
  next.scene.turnCount = Math.max(next.scene.turnCount, Number(turnCount) || 0);
  if (ex.needs && typeof ex.needs === "object" && next.settings.needsEnabled) {
    for (const [charName, deltas] of Object.entries(ex.needs)) {
      const ch = resolveChar(charName); if (!ch) continue;
      const sp = ensureCharacterSpace(next, ch.id, ch);
      sp.needs = applyNeedsChanges(sp.needs, next.settings.needsConfig, deltas, { manaEnabled: sp.manaEnabled });
      next.spaces[ch.id] = sp; changes.push("needs:" + ch.name);
    }
  }
  const shiftedMoodIds = new Set();
  const mergeUnique = (existingArr, incoming, maxLen, maxChars) => {
    const out = Array.isArray(existingArr) ? existingArr.slice() : [];
    const list = Array.isArray(incoming) ? incoming : (typeof incoming === "string" && incoming.trim() ? [incoming] : []);
    for (const item of list) {
      const s = String(item || "").trim().slice(0, maxChars);
      if (!s) continue;
      if (!out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
    }
    return out.slice(-maxLen);
  };
  if (ex.moods && typeof ex.moods === "object") {
    for (const [charName, mood] of Object.entries(ex.moods)) {
      const ch = resolveChar(charName); if (!ch || !mood) continue;
      const sp = ensureCharacterSpace(next, ch.id, ch);
      const mClean = String(mood).trim().slice(0, 60);
      if (FLAT_MOODS.has(mClean.toLowerCase()) && sp.inner.baseline) continue;
      if (mClean.toLowerCase() !== String(sp.mood || "").toLowerCase()) {
        if (sp.inner.intensity >= 3 && sp.mood && sp.mood !== sp.inner.baseline) {
          sp.inner.lingering = sp.mood + (sp.inner.moodCause ? " (" + sp.inner.moodCause.slice(0, 60) + ")" : "");
          sp.inner.lingeringTurns = 3;
        }
        sp.mood = mClean;
        sp.inner.mood = mClean;
        sp.inner.moodTurns = 0;
        shiftedMoodIds.add(ch.id);
      }
      next.spaces[ch.id] = sp; changes.push("mood:" + ch.name + "=" + sp.mood);
    }
  }
  if (ex.inner && typeof ex.inner === "object") {
    for (const [charName, data] of Object.entries(ex.inner)) {
      const ch = resolveChar(charName); if (!ch || !data || typeof data !== "object") continue;
      const sp = ensureCharacterSpace(next, ch.id, ch);
      if (data.mood && String(data.mood).trim()) {
        const mClean = String(data.mood).trim().slice(0, 60);
        if (!FLAT_MOODS.has(mClean.toLowerCase()) || !sp.inner.baseline) {
          if (mClean.toLowerCase() !== String(sp.inner.mood || "").toLowerCase()) {
            if (sp.inner.intensity >= 3 && sp.inner.mood && sp.inner.mood !== sp.inner.baseline) {
              sp.inner.lingering = sp.inner.mood + (sp.inner.moodCause ? " (" + sp.inner.moodCause.slice(0, 60) + ")" : "");
              sp.inner.lingeringTurns = 3;
            }
            sp.inner.mood = mClean;
            sp.mood = mClean;
            sp.inner.moodTurns = 0;
            shiftedMoodIds.add(ch.id);
          }
        }
      }
      if (data.intensity !== undefined && Number.isFinite(Number(data.intensity))) {
        sp.inner.intensity = Math.max(1, Math.min(5, Math.round(Number(data.intensity))));
      }
      if (data.cause && String(data.cause).trim()) sp.inner.moodCause = String(data.cause).trim().slice(0, 140);
      if (data.lingering && String(data.lingering).trim()) { sp.inner.lingering = String(data.lingering).trim().slice(0, 120); sp.inner.lingeringTurns = 3; }
      if (data.want && String(data.want).trim()) sp.inner.wantNow = String(data.want).trim().slice(0, 160);
      if (data.hiding && String(data.hiding).trim()) sp.inner.hiding = String(data.hiding).trim().slice(0, 160);
      if (data.worries) sp.inner.worries = mergeUnique(sp.inner.worries, data.worries, 3, 95);
      if (data.hopes) sp.inner.hopes = mergeUnique(sp.inner.hopes, data.hopes, 3, 95);
      if (data.fears) sp.inner.fears = mergeUnique(sp.inner.fears, data.fears, 2, 95);
      if (data.desires) sp.inner.desires = mergeUnique(sp.inner.desires, data.desires, 3, 95);
      if (data.plans) sp.inner.plans = mergeUnique(sp.inner.plans, data.plans, 3, 110);
      if (data.opinions && typeof data.opinions === "object") {
        for (const [other, op] of Object.entries(data.opinions)) {
          const oKey = String(other || "").trim(); const oVal = String(op || "").trim().slice(0, 120);
          if (oKey && oVal) sp.inner.opinions[oKey] = oVal;
        }
      }
      next.spaces[ch.id] = sp; changes.push("inner:" + ch.name);
    }
  }
  // Natural return toward card baseline temperament over quiet turns, keeping a brief lingering aftertaste.
  for (const ch of chars) {
    if (!ch?.id || !next.spaces[ch.id]) continue;
    const sp = ensureCharacterSpace(next, ch.id, ch);
    if (!shiftedMoodIds.has(ch.id) && sp.inner.baseline && sp.inner.mood && sp.inner.mood.toLowerCase() !== sp.inner.baseline.toLowerCase()) {
      sp.inner.moodTurns = (sp.inner.moodTurns || 0) + 1;
      if (sp.inner.moodTurns >= 3) {
        if (sp.inner.intensity >= 3) {
          sp.inner.lingering = "fading " + sp.inner.mood + (sp.inner.moodCause ? " (" + sp.inner.moodCause.slice(0, 50) + ")" : "");
          sp.inner.lingeringTurns = 3;
        }
        sp.inner.mood = sp.inner.baseline;
        sp.mood = sp.inner.baseline;
        sp.inner.intensity = 2;
        sp.inner.moodCause = "";
        sp.inner.moodTurns = 0;
      }
    }
    if (sp.inner.lingering && sp.inner.lingeringTurns > 0) {
      sp.inner.lingeringTurns -= 1;
      if (sp.inner.lingeringTurns <= 0) sp.inner.lingering = "";
    }
    next.spaces[ch.id] = sp;
  }
  const stEx = ex.state || {};
  const ownerKey = (name) => {
    if (!name || String(name).toLowerCase() === userName.toLowerCase() || String(name).toLowerCase() === "user") return "user";
    const ch = resolveChar(name); return ch ? ch.id : String(name);
  };
  if (stEx.inventory_add && typeof stEx.inventory_add === "object") {
    for (const [who, items] of Object.entries(stEx.inventory_add)) {
      const k = ownerKey(who); const cur = Array.isArray(next.state.inventory[k]) ? next.state.inventory[k].slice() : [];
      for (const it of (Array.isArray(items) ? items : [items])) {
        const s = String(it || "").trim();
        if (s && !cur.some((x) => x.toLowerCase() === s.toLowerCase())) { cur.push(s); changes.push("+inv:" + s); }
      }
      next.state.inventory[k] = cur;
    }
  }
  if (stEx.inventory_remove && typeof stEx.inventory_remove === "object") {
    for (const [who, items] of Object.entries(stEx.inventory_remove)) {
      const k = ownerKey(who); const cur = Array.isArray(next.state.inventory[k]) ? next.state.inventory[k] : [];
      const rem = new Set((Array.isArray(items) ? items : [items]).map((x) => String(x || "").toLowerCase().trim()));
      next.state.inventory[k] = cur.filter((x) => !rem.has(x.toLowerCase()));
    }
  }
  if (stEx.conditions_add && typeof stEx.conditions_add === "object") {
    for (const [who, items] of Object.entries(stEx.conditions_add)) {
      const k = ownerKey(who); const cur = Array.isArray(next.state.conditions[k]) ? next.state.conditions[k].slice() : [];
      for (const it of (Array.isArray(items) ? items : [items])) {
        const s = String(it || "").trim();
        if (s && !cur.some((x) => x.toLowerCase() === s.toLowerCase())) { cur.push(s); changes.push("+cond:" + s); }
      }
      next.state.conditions[k] = cur;
    }
  }
  if (stEx.conditions_remove && typeof stEx.conditions_remove === "object") {
    for (const [who, items] of Object.entries(stEx.conditions_remove)) {
      const k = ownerKey(who); const cur = Array.isArray(next.state.conditions[k]) ? next.state.conditions[k] : [];
      const rem = new Set((Array.isArray(items) ? items : [items]).map((x) => String(x || "").toLowerCase().trim()));
      next.state.conditions[k] = cur.filter((x) => !rem.has(x.toLowerCase()));
    }
  }
  if (Array.isArray(stEx.facts_add)) {
    for (const f of stEx.facts_add) {
      const s = String(f || "").trim();
      if (s && !next.state.facts.some((x) => x.toLowerCase() === s.toLowerCase())) { next.state.facts.push(s); changes.push("+fact:" + s.slice(0, 40)); }
    }
  }
  for (const b of (ex.beliefs || [])) {
    const ch = resolveChar(b.character); if (!ch) continue;
    if (next.settings.perceptionLimits && witnessSet.size && !witnessSet.has(ch.id)) continue;
    const sp = ensureCharacterSpace(next, ch.id, ch);
    const bText = String(b.text || "").trim(); if (!bText) continue;
    const src = b.source === "rumor" ? "rumor" : (b.source === "told" ? "told" : "witnessed");
    const finalText = (src === "rumor" && next.settings.rumorDistortion) ? distortRumor(bText) : bText;
    if (!sp.beliefs.some((x) => x.text.toLowerCase() === finalText.toLowerCase())) {
      sp.beliefs.push({
        id: "bel_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
        text: finalText, source: src, confidence: src === "rumor" ? 0.55 : 0.85,
        possiblyFalse: !!b.possiblyFalse, createdTurn: turnCount,
      });
      next.spaces[ch.id] = sp; changes.push("+belief:" + ch.name);
    }
  }
  for (const k of (ex.knowledge || [])) {
    const obs = resolveChar(k.observer); if (!obs) continue;
    if (next.settings.perceptionLimits && witnessSet.size && !witnessSet.has(obs.id)) continue;
    const subjChar = resolveChar(k.subject);
    const subjId = subjChar ? subjChar.id : (String(k.subject).toLowerCase() === userName.toLowerCase() ? "user" : String(k.subject));
    const sp = ensureCharacterSpace(next, obs.id, obs);
    const cur = sp.knowledge[subjId] || { name: "", appearance: "", secrets: [], history: [] };
    if (k.name) cur.name = String(k.name).trim();
    if (k.appearance) cur.appearance = String(k.appearance).trim();
    if (k.secret && !cur.secrets.includes(String(k.secret).trim())) cur.secrets.push(String(k.secret).trim());
    if (k.history && !cur.history.includes(String(k.history).trim())) cur.history.push(String(k.history).trim());
    sp.knowledge[subjId] = cur; next.spaces[obs.id] = sp; changes.push("know:" + obs.name + "->" + (subjChar?.name || k.subject));
  }
  for (const g of (ex.goals || [])) {
    const ch = resolveChar(g.character); if (!ch) continue;
    const sp = ensureCharacterSpace(next, ch.id, ch);
    const scope = g.scope === "longTerm" ? "longTerm" : "shortTerm";
    const list = sp.goals[scope];
    const txt = String(g.text || "").trim(); if (!txt) continue;
    const findHit = () => list.find((x) => x.status === "active" && (x.text.toLowerCase().includes(txt.toLowerCase().slice(0, 18)) || txt.toLowerCase().includes(x.text.toLowerCase().slice(0, 18))));
    if (g.action === "done" || g.action === "failed") {
      const hit = findHit();
      if (hit) { hit.status = g.action; hit.resolvedTurn = turnCount; changes.push("goal:" + ch.name + ":" + g.action); }
    } else if (g.action === "progress") {
      const hit = findHit();
      if (hit) { hit.lastProgressTurn = turnCount; changes.push("goal:" + ch.name + ":progress"); }
    } else if (!list.some((x) => x.status === "active" && x.text.toLowerCase() === txt.toLowerCase())) {
      list.push({ id: "g_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6), text: txt, status: "active", createdTurn: turnCount, lastProgressTurn: turnCount });
      changes.push("+goal:" + ch.name);
    }
    next.spaces[ch.id] = sp;
  }
  // v2.12.3: auto-expire stale short-term/scene goals and enforce active goal caps
  for (const ch of chars) {
    const sp = ensureCharacterSpace(next, ch.id, ch);
    const gc = retireAndCapGoals(sp, { turnCount, sceneShifted });
    if (gc.length) changes.push(...gc.map((x) => "goal:" + ch.name + ":" + x));
    next.spaces[ch.id] = sp;
  }
  const newMemories = [];
  for (const m of (ex.memories || [])) {
    const content = String(m.content || "").trim(); if (!content) continue;
    const imp = Math.max(0.1, Math.min(1, Number(m.importance ?? 0.5)));
    const tags = Array.isArray(m.tags) ? m.tags.map((t) => String(t).toLowerCase().trim()).filter(Boolean).slice(0, 6) : [];
    const targetRaw = String(m.character || "ALL_PRESENT").trim();
    let targets = [];
    if (targetRaw.toUpperCase() === "ALL_PRESENT" || targetRaw.toUpperCase() === "ALL") {
      targets = chars.filter((c) => !witnessSet.size || witnessSet.has(c.id));
    } else {
      const ch = resolveChar(targetRaw);
      if (ch && (!next.settings.perceptionLimits || !witnessSet.size || witnessSet.has(ch.id))) targets = [ch];
    }
    for (const ch of targets) {
      newMemories.push({
        character_id: ch.id, content, importance: imp, tags, turn_created: turnCount, last_recalled_turn: turnCount, source: m.source || "witnessed",
      });
    }
  }
  const mainNames = new Set([userName.toLowerCase(), ...chars.map((c) => c.name.toLowerCase())]);
  const newNpcs = (ex.npcs || [])
    .filter((n) => n.name && !mainNames.has(String(n.name).toLowerCase().trim()))
    .map((n) => ({ name: String(n.name).trim(), description: String(n.description || "").trim(), firstAppearanceTurn: turnCount }));
  next.last_extraction = { turn: turnCount, at: new Date().toISOString(), changes, newMemoriesCount: newMemories.length, newNpcsCount: newNpcs.length };
  return { storyState: next, newMemories, newNpcs, changes };
}

export function buildCharacterSeedPrompt({ character, scenario = "", group = null, userName = "User" } = {}) {
  const ch = normalizeCharacter(character || {});
  const scen = String(scenario || group?.scenario_override || ch.scenario || "").trim();
  const sys = [
    "You seed a roleplay character's private starting mind from their character card and scenario. Return ONLY valid JSON (no markdown).",
    "Schema:",
    '{ "longTerm": ["1-2 concrete personal goals"], "shortTerm": ["1-2 immediate goals in this scene"], "secret": "one secret or vulnerability they are hiding (or empty string if none fits)", "inner": { "baseline": "2-4 word natural resting temperament from card", "mood": "starting feeling", "intensity": 2, "cause": "why", "want": "what they want right now", "hiding": "what they are holding back", "worries": ["1 worry"], "hopes": ["1 hope"], "desires": ["1 desire"], "plans": ["1 personal plan"] } }',
    "Rules:",
    "- Ground every item strictly in the character card and scenario — never invent unrelated plot twists.",
    "- Keep each string concise (under 18 words) and actionable so it shapes how the character talks and acts.",
  ].join("\n");
  const user = [
    "Character: " + ch.name,
    ch.description ? "Description: " + ch.description.slice(0, 520) : "",
    ch.personality ? "Personality: " + ch.personality.slice(0, 240) : "",
    scen ? "Scenario: " + scen.slice(0, 280) : "",
    "User character: " + userName,
    "Return JSON only:",
  ].filter(Boolean).join("\n\n");
  return [{ role: "system", content: sys }, { role: "user", content: user }];
}

export function parseCharacterSeedResult(rawText) {
  const empty = { ok: false, longTerm: [], shortTerm: [], secret: "", inner: {} };
  const unfenced = stripCodeFence(rawText);
  if (!unfenced) return empty;
  let parsed = null;
  try { parsed = JSON.parse(unfenced); } catch {
    const start = unfenced.indexOf("{"); const end = unfenced.lastIndexOf("}");
    if (start >= 0 && end > start) { try { parsed = JSON.parse(unfenced.slice(start, end + 1)); } catch {} }
  }
  if (!parsed || typeof parsed !== "object") return empty;
  const cleanArr = (a) => (Array.isArray(a) ? a : []).map((x) => String(x || "").trim()).filter(Boolean).slice(0, 3);
  return {
    ok: true,
    longTerm: cleanArr(parsed.longTerm),
    shortTerm: cleanArr(parsed.shortTerm),
    secret: String(parsed.secret || "").trim().slice(0, 180),
    inner: parsed.inner && typeof parsed.inner === "object" ? parsed.inner : {},
  };
}

export function applyCharacterSeedResult(storyState, charId, seed, { char = null } = {}) {
  const next = normalizeStoryState(storyState);
  if (!charId) return next;
  const sp = ensureCharacterSpace(next, charId, char);
  const s = seed && typeof seed === "object" ? seed : {};
  const addGoal = (list, text, prefix) => {
    const t = String(text || "").trim();
    if (!t || list.some((x) => x.text.toLowerCase() === t.toLowerCase())) return;
    list.push({ id: prefix + "_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6), text: t, status: "active" });
  };
  for (const g of (s.longTerm || [])) addGoal(sp.goals.longTerm, g, "gl");
  for (const g of (s.shortTerm || [])) addGoal(sp.goals.shortTerm, g, "gs");
  if (s.secret && !sp.secrets.some((x) => x.text.toLowerCase() === s.secret.toLowerCase())) {
    sp.secrets.push({ id: "sec_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6), text: s.secret, slipRisk: "medium", slipped: false });
  }
  const inn = s.inner && typeof s.inner === "object" ? s.inner : {};
  const seedList = (v, max, chars) => (Array.isArray(v) ? v : (typeof v === "string" && v.trim() ? [v] : [])).map((x) => String(x || "").trim().slice(0, chars)).filter(Boolean).slice(0, max);
  if (inn.baseline && String(inn.baseline).trim() && !FLAT_MOODS.has(String(inn.baseline).trim().toLowerCase())) sp.inner.baseline = String(inn.baseline).trim().slice(0, 80);
  if (inn.mood && String(inn.mood).trim() && (!FLAT_MOODS.has(String(inn.mood).trim().toLowerCase()) || !sp.inner.baseline)) { sp.inner.mood = String(inn.mood).trim().slice(0, 60); sp.mood = sp.inner.mood; }
  if (Number.isFinite(Number(inn.intensity))) sp.inner.intensity = Math.max(1, Math.min(5, Math.round(Number(inn.intensity))));
  if (inn.cause && String(inn.cause).trim()) sp.inner.moodCause = String(inn.cause).trim().slice(0, 140);
  if (inn.want && String(inn.want).trim()) sp.inner.wantNow = String(inn.want).trim().slice(0, 160);
  if (inn.hiding && String(inn.hiding).trim()) sp.inner.hiding = String(inn.hiding).trim().slice(0, 160);
  if (inn.worries) sp.inner.worries = seedList(inn.worries, 3, 95);
  if (inn.hopes) sp.inner.hopes = seedList(inn.hopes, 3, 95);
  if (inn.fears) sp.inner.fears = seedList(inn.fears, 2, 95);
  if (inn.desires) sp.inner.desires = seedList(inn.desires, 3, 95);
  if (inn.plans) sp.inner.plans = seedList(inn.plans, 3, 110);
  sp.seeded = true;
  next.spaces[charId] = sp;
  return next;
}

export function buildProactiveActionPrompt({ char, space, scene = {}, recentMessages = [], presentChars = [], userName = "User" } = {}) {
  const activeGoals = [...(space?.goals?.shortTerm || []), ...(space?.goals?.longTerm || [])].filter((g) => g.status === "active").map((g) => g.text);
  const recent = recentMessages.slice(-4).map((m) => (m.role === "user" ? userName : (m.speaker_name || "Narrator")) + ": " + extractThought(activeSwipeText(m)).publicText.slice(0, 220)).join("\n");
  const sys = 'You decide if a character takes a brief proactive unprompted action to pursue their goals or needs. Return ONLY JSON: {"act":true/false,"action":"1-2 sentence third-person scene action","move":"stay|leave|enter"}.';
  const user = [
    "Character: " + (char?.name || "Character") + " (mood: " + (space?.mood || "neutral") + ")",
    "Active goals: " + (activeGoals.join("; ") || "none"),
    "Scene: " + (scene.location || "unspecified") + " | Present: " + presentChars.map((c) => c.name).join(", "),
    "Recent:\n" + recent,
    "Should " + (char?.name || "Character") + " proactively do something right now? JSON only:",
  ].join("\n");
  return [{ role: "system", content: sys }, { role: "user", content: user }];
}

export function parseProactiveDecision(rawText) {
  const s = stripCodeFence(rawText);
  let parsed = null;
  try { parsed = JSON.parse(s); } catch {
    const a = s.indexOf("{"); const b = s.lastIndexOf("}");
    if (a >= 0 && b > a) { try { parsed = JSON.parse(s.slice(a, b + 1)); } catch {} }
  }
  if (!parsed || typeof parsed !== "object") return { act: false, action: "", move: "stay" };
  return {
    act: !!parsed.act && !!String(parsed.action || "").trim(),
    action: String(parsed.action || "").trim(),
    move: ["stay", "leave", "enter"].includes(parsed.move) ? parsed.move : "stay",
  };
}

export function buildWorldEventPrompt({ scene = {}, state = {}, recentMessages = [], hint = "" } = {}) {
  const recent = recentMessages.slice(-4).map((m) => (m.speaker_name || m.role) + ": " + extractThought(activeSwipeText(m)).publicText.slice(0, 200)).join("\n");
  const sys = "You are a story world-event generator. Write a vivid, concise (2-3 sentence) unprompted world event that naturally disrupts or enriches the current scene (e.g., weather shift, a knock at the door, a stranger arriving, a consequence of earlier actions). Write ONLY the prose event, in third person. Never control the user's character.";
  const user = [
    "Scene: " + JSON.stringify(scene),
    state.facts?.length ? "Key facts: " + state.facts.slice(-5).join("; ") : "",
    "Recent:\n" + recent,
    hint ? "Event direction: " + hint : "Generate a fitting unprompted world event:",
  ].filter(Boolean).join("\n");
  return [{ role: "system", content: sys }, { role: "user", content: user }];
}

export function filterForViewMode(viewMode = "author", { characterId = null, space = null, thought = "", memories = [] } = {}) {
  if (viewMode !== "character") return { showThought: !!thought, thought, showSpace: true, space, memories };
  return { showThought: false, thought: "", showSpace: false, space: null, memories: [] };
}

// =============================================================================
// 11. Slash-Command Registry & Autocomplete (v2.8.0)
//     Single source of truth for the parser's known commands and the composer popup.
// =============================================================================
export const SLASH_COMMANDS = [
  { cmd: "sys", syntax: "/sys <text>", desc: "Post a system note into the story without a reply.", args: [{ name: "text", kind: "text", hint: "The note to post", example: "The lights flicker." }] },
  { cmd: "narrate", syntax: "/narrate <text>", desc: "Post narration into the story without a reply.", args: [{ name: "text", kind: "text", hint: "Narration text", example: "Night falls over the harbor." }] },
  { cmd: "as", syntax: "/as <char> [text]", desc: "Make a character speak next; optional text is posted as your line first.", args: [{ name: "char", kind: "char", hint: "Character who speaks next" }, { name: "text", kind: "text", optional: true, hint: "Optional line to post first" }] },
  { cmd: "continue", syntax: "/continue", desc: "Make the last character reply longer.", args: [] },
  { cmd: "impersonate", syntax: "/impersonate [hint]", desc: "Write your own character's next line for you.", args: [{ name: "hint", kind: "text", optional: true, hint: "Optional hint for what you do or say" }] },
  { cmd: "roll", syntax: "/roll <dice>", desc: "Roll dice and post the result.", args: [{ name: "dice", kind: "text", optional: true, hint: "Dice expression", example: "2d6+3 (default 1d20)" }] },
  { cmd: "gen", syntax: "/gen [prompt]", desc: "Generate a scene image for the story.", args: [{ name: "prompt", kind: "text", optional: true, hint: "Optional image prompt" }] },
  { cmd: "memory", syntax: "/memory [add <note>|list|clear]", desc: "Show, add, or clear this chat's memory notes.", args: [{ name: "action", kind: "enum", optional: true, options: ["add", "list", "clear"], hint: "add <note>, list, or clear" }] },
  { cmd: "enter", syntax: "/enter <char|all>", desc: "Bring a group member (or everyone) into the scene.", args: [{ name: "char", kind: "char", all: true, hint: "Group member, or all" }] },
  { cmd: "leave", syntax: "/leave <char|all>", desc: "Mark a group member (or everyone) as absent.", args: [{ name: "char", kind: "char", all: true, hint: "Group member, or all" }] },
  { cmd: "whisper", syntax: "/whisper <char> <text>", desc: "Whisper to one character; only they hear it and reply.", args: [{ name: "char", kind: "char", hint: "Who hears the whisper" }, { name: "text", kind: "text", hint: "What you whisper" }] },
  { cmd: "state", syntax: "/state <char> <present|absent|asleep|unconscious|distant>", desc: "Set whether a character can notice what happens.", args: [{ name: "char", kind: "char", hint: "Character to change" }, { name: "state", kind: "enum", options: PERCEPTION_STATES.slice(), hint: "Perception state" }] },
  { cmd: "skip", syntax: "/skip <duration>", desc: "Skip time ahead; needs shift with the time that passes.", args: [{ name: "duration", kind: "text", optional: true, hint: "How long to skip", example: "3 hours (default 1 hour)" }] },
  { cmd: "time", syntax: "/time <time of day>", desc: "Set the time shown in the scene header.", args: [{ name: "time", kind: "text", hint: "Time of day", example: "dusk" }] },
  { cmd: "location", syntax: "/location <place>", desc: "Set the place shown in the scene header.", args: [{ name: "place", kind: "text", hint: "Place name", example: "Silver Comet bridge" }] },
  { cmd: "weather", syntax: "/weather [weather]", desc: "Set the weather shown in the scene header.", args: [{ name: "weather", kind: "text", optional: true, hint: "Weather", example: "light rain" }] },
  { cmd: "scene", syntax: "/scene <location> | <time> | <weather>", desc: "Start a new scene with a scene-break marker.", args: [{ name: "scene", kind: "text", optional: true, hint: "location | time | weather", example: "Harbor | night | fog" }] },
  { cmd: "event", syntax: "/event [hint]", desc: "Bring in a world event, optionally guided by a hint.", args: [{ name: "hint", kind: "text", optional: true, hint: "Optional hint", example: "a stranger arrives" }] },
];

export function slashCommandByName(name) {
  const n = String(name || "").toLowerCase();
  return SLASH_COMMANDS.find((c) => c.cmd === n) || null;
}

export function slashCommandHelpText() {
  return SLASH_COMMANDS.map((c) => c.syntax + " — " + c.desc).join("\n");
}

// Split the argument text into tokens, keeping quoted names ("Bram Ironhand") together.
function slashTokens(rest) {
  const toks = [];
  const re = /"([^"]*)"?|(\S+)/g;
  let m;
  while ((m = re.exec(rest))) {
    const quoted = m[1] !== undefined;
    const start = m.index;
    toks.push({ text: quoted ? m[1] : m[2], quoted, start, end: start + m[0].length });
  }
  return toks;
}

function quoteName(name) {
  return /\s/.test(name) ? '"' + name + '"' : name;
}

// Returns what the composer popup should show for the current input, or null when it should be closed.
// characters: [{ id, name }] candidates for <char> arguments.
export function slashAutocomplete(input, { characters = [] } = {}) {
  const raw = String(input ?? "");
  if (!raw.startsWith("/") || raw.includes("\n")) return null;
  const m = /^\/([a-zA-Z0-9_-]*)([\s\S]*)$/.exec(raw);
  if (!m) return null;
  const typed = m[1].toLowerCase();
  const rest = m[2];
  if (!rest.length) {
    const starts = SLASH_COMMANDS.filter((c) => c.cmd.startsWith(typed));
    const contains = SLASH_COMMANDS.filter((c) => !c.cmd.startsWith(typed) && c.cmd.includes(typed));
    const list = typed ? starts.concat(contains) : starts;
    return {
      open: list.length > 0, mode: "commands", command: null, argIndex: -1,
      items: list.map((c) => ({ kind: "command", cmd: c.cmd, label: "/" + c.cmd, syntax: c.syntax, desc: c.desc, insert: "/" + c.cmd + (c.args.length ? " " : "") })),
    };
  }
  const def = slashCommandByName(typed);
  if (!def) return null;
  const toks = slashTokens(rest);
  const endsSpace = /\s$/.test(rest);
  const argIdx = endsSpace ? toks.length : Math.max(0, toks.length - 1);
  const partial = !endsSpace && toks.length ? toks[toks.length - 1] : null;
  const arg = def.args[Math.min(argIdx, Math.max(0, def.args.length - 1))] || null;
  const base = { open: true, mode: "args", command: def, argIndex: argIdx, syntax: def.syntax, desc: def.desc, items: [] };
  if (!arg || argIdx >= def.args.length || arg.kind === "text") {
    base.currentArg = arg && argIdx < def.args.length ? arg : null;
    base.hint = arg && argIdx < def.args.length
      ? "<" + arg.name + ">: " + (arg.hint || "") + (arg.example ? " — e.g. " + arg.example : "")
      : def.syntax;
    return base;
  }
  base.currentArg = arg;
  const prefix = partial ? partial.text.toLowerCase() : "";
  const replaceFrom = partial ? 1 + typed.length + partial.start : raw.length;
  const tail = argIdx + 1 < def.args.length && !def.args[argIdx + 1].optional ? " " : (argIdx + 1 < def.args.length ? " " : "");
  if (arg.kind === "char") {
    const names = characters.map((c) => (typeof c === "string" ? c : c?.name)).filter(Boolean);
    if (arg.all) names.push("all");
    const seen = new Set();
    for (const n of names) {
      const key = n.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const first = key.split(/\s+/)[0];
      if (prefix && !(key.startsWith(prefix) || first.startsWith(prefix) || key.includes(prefix))) continue;
      base.items.push({ kind: "char", label: n, syntax: "", desc: n === "all" ? "Everyone in the group" : "Character", insert: raw.slice(0, replaceFrom) + quoteName(n) + tail });
    }
    base.hint = "<" + arg.name + ">: " + (arg.hint || "character name");
  } else if (arg.kind === "enum") {
    for (const o of arg.options || []) {
      if (prefix && !o.startsWith(prefix)) continue;
      base.items.push({ kind: "enum", label: o, syntax: "", desc: arg.name, insert: raw.slice(0, replaceFrom) + o + tail });
    }
    base.hint = "<" + arg.name + ">: " + (arg.options || []).join(" | ");
  }
  return base;
}

// =============================================================================
// 12. Conversation Flow: decaying follow-up replies (v2.8.0)
// =============================================================================
export const DEFAULT_FOLLOWUP_SETTINGS = {
  followUps: true,
  followUpBaseChance: 0.42,
  followUpDecay: 0.72,
  followUpAddressedBoost: 0.3,
  followUpMaxChain: 10,
  followUpQueueInterrupts: true,
  followUpFlow: 35,
};

// Slider 0 (wind down sooner) .. 100 (keep talking longer) -> knobs.
export function followUpFlowToKnobs(flow) {
  const f = Math.max(0, Math.min(100, Number(flow)));
  const t = (Number.isFinite(f) ? f : 35) / 100;
  const lerp = (a, b) => Math.round((a + (b - a) * t) * 100) / 100;
  return {
    followUpFlow: Math.round(t * 100),
    followUpBaseChance: lerp(0.2, 0.8),
    followUpDecay: lerp(0.55, 0.92),
    followUpMaxChain: Math.round(6 + 12 * t),
  };
}

export function normalizeFollowUpSettings(merged) {
  const D = DEFAULT_FOLLOWUP_SETTINGS;
  const num = (v, lo, hi, fb) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fb; };
  return {
    followUps: merged.followUps !== false,
    followUpBaseChance: num(merged.followUpBaseChance, 0, 1, D.followUpBaseChance),
    followUpDecay: num(merged.followUpDecay, 0.1, 1, D.followUpDecay),
    followUpAddressedBoost: num(merged.followUpAddressedBoost, 0, 1, D.followUpAddressedBoost),
    followUpMaxChain: Math.round(num(merged.followUpMaxChain, 1, 30, D.followUpMaxChain)),
    followUpQueueInterrupts: merged.followUpQueueInterrupts !== false,
    followUpFlow: Math.round(num(merged.followUpFlow, 0, 100, D.followUpFlow)),
  };
}

const FOLLOWUP_FLOOR = 0.3;

function nameRegex(c) {
  const name = String(c?.name || "").trim();
  if (!name) return null;
  const first = name.split(/\s+/)[0];
  const alts = [name];
  if (first && first.length >= 2 && first !== name) alts.push(first);
  return new RegExp("(^|[^\\p{L}\\p{N}])(" + alts.map(escapeRegex).join("|") + ")(?=$|[^\\p{L}\\p{N}])", "iu");
}

function mentionsChar(text, c) {
  const re = nameRegex(c);
  return !!re && re.test(String(text || ""));
}

// Characters directly addressed in a reply: named anywhere, or "you" is not resolvable so ignored.
export function findAddressedCharacters(text, chars = []) {
  const pub = extractThought(String(text || "")).publicText;
  return chars.filter((c) => mentionsChar(pub, c));
}

const RESOLVED_RX = /\b(good ?bye|good ?night|farewell|see you|see ya|that's settled|that is settled|it's settled|agreed|deal|nothing more to say|end of discussion|let's move on|lets move on|we're done|we are done|so be it|fine,? then)\b/i;
const TENSION_RX = /\b(liar|lying|traitor|betray\w*|idiot|fool|shut up|how dare|damn|angry|furious|never|won't|refuse|accuse\w*|blame|fight|coward|thief|stole|stolen)\b|!/i;

export function heuristicMomentum(text, { addressed = [], repetitive = false } = {}) {
  const t = extractThought(String(text || "")).publicText;
  if (repetitive) return { momentum: 0.2, signal: "repetitive", reason: "The talk is repeating itself" };
  if (RESOLVED_RX.test(t) && !t.includes("?")) return { momentum: 0.1, signal: "resolved", reason: "The exchange sounds resolved" };
  if (addressed.length && t.includes("?")) return { momentum: 0.95, signal: "question", reason: "A question was aimed at " + addressed.map((c) => c.name).join(", ") };
  if (addressed.length) return { momentum: 0.85, signal: "direct_address", reason: addressed.map((c) => c.name).join(", ") + " was addressed directly" };
  if (t.includes("?")) return { momentum: 0.8, signal: "open_question", reason: "An open question is waiting for an answer" };
  if (TENSION_RX.test(t)) return { momentum: 0.7, signal: "tension", reason: "Tension or strong emotion in the last reply" };
  return { momentum: 0.15, signal: "mundane", reason: "No concrete hook or stake; hand back to the user" };
}

const WIND_DOWN_SIGNALS = new Set(["resolved", "goodbye", "nothing_to_add", "nothing to add", "wind_down", "repetitive", "mundane"]);
const VALID_STAKES = new Set(["none", "low", "medium", "high"]);
const normStake = (s) => {
  const v = String(s || "").toLowerCase().trim();
  return VALID_STAKES.has(v) ? v : "none";
};

export function buildFollowUpPrompt({ candidates = [], messages = [], persona = null, lastSpeakerName = "", counts = {}, round = 1 } = {}) {
  const userName = persona?.name || "User";
  const visible = messages.filter((m) => !m.hidden).slice(-7);
  const transcript = visible.map((m) => {
    const sp = m.role === "user" ? userName : (m.speaker_name || (m.is_system ? "Narrator" : "Character"));
    return sp + ": " + extractThought(activeSwipeText(m)).publicText.replace(/\s+/g, " ").trim().slice(0, 240);
  }).join("\n");
  const lines = candidates.map((c) => "- " + c.name + " (talkativeness " + Number(c.talkativeness ?? 0.5).toFixed(2) + ", replied " + (counts[c.id] || 0) + "x since " + userName + " last spoke)");
  const sys = [
    "You are a roleplay scene director judging whether a conversation between characters genuinely needs to continue or should hand back to " + userName + ".",
    "Respond ONLY with one compact JSON object:",
    '{"continue":true|false,"momentum":0.0-1.0,"next":"Name or empty","signal":"question|direct_address|tension|new_topic|emotional|pending_action|resolved|goodbye|nothing_to_add|repetitive","reason":"brief reason","candidates":[{"name":"Name","stake":"none|low|medium|high","reason":"concrete reason tied to this character"}]}',
    "Rules:",
    "- Default to handing the turn back to " + userName + " (continue=false, low momentum). Silence is natural.",
    "- Do NOT have a character respond just to acknowledge, agree, echo, or fill silence. Silence is natural.",
    "- A non-addressed character may only get medium or high stake if there is a concrete reason tied to them: directly addressed or named, a question aimed at the group they'd answer, the topic touches their goals/secrets/relationships/needs, they disagree or are emotionally affected, or they have genuinely new information.",
    "- Give stake='none' or 'low' to anyone who would only nod, agree, react mildly, or echo what was already said.",
    "- continue=true ONLY when at least one candidate has medium or high stake (or was directly addressed).",
    "- next: the medium/high-stake character who would most naturally respond. Never pick " + (lastSpeakerName || "the last speaker") + " unless nobody else fits.",
    "- Judge the conversation itself; do not write dialogue.",
  ].join("\n");
  const usr = ["Characters who could respond:", lines.join("\n") || "(none)", "", "Recent conversation:", transcript || "(start)", "", "Follow-up round " + round + ". Evaluate each candidate's stake & concrete reason, and whether the conversation continues. JSON only."].join("\n");
  return { messages: normalizeChatMessages([{ role: "system", content: sys }, { role: "user", content: usr }]), promptPreview: "[SYSTEM]\n" + sys + "\n\n[USER]\n" + usr };
}

export function parseFollowUpJudgment(rawText, candidates = []) {
  const cleaned = String(rawText || "").replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/\x60\x60\x60(?:json)?/gi, "").replace(/\x60\x60\x60/g, "").trim();
  const a = cleaned.indexOf("{"), b = cleaned.lastIndexOf("}");
  let obj = null;
  if (a >= 0 && b > a) {
    try { obj = JSON.parse(cleaned.slice(a, b + 1)); } catch {
      try { obj = JSON.parse(cleaned.slice(a, b + 1).replace(/,\s*([}\]])/g, "$1").replace(/'([^']*)'/g, '"$1"')); } catch {}
    }
  }
  if (!obj || typeof obj !== "object") return { ok: false, raw: cleaned.slice(0, 400) };
  let momentum = Number(obj.momentum);
  if (!Number.isFinite(momentum)) momentum = null;
  else { if (momentum > 1) momentum = momentum / (momentum > 10 ? 100 : 10); momentum = Math.max(0, Math.min(1, momentum)); }
  const signal = String(obj.signal || "").toLowerCase().trim();
  let cont = obj.continue;
  if (typeof cont === "string") cont = !/^(false|no|0|stop|end)$/i.test(cont.trim());
  if (typeof cont !== "boolean") cont = momentum != null ? momentum >= 0.45 : !WIND_DOWN_SIGNALS.has(signal);
  if (momentum == null) momentum = cont ? (WIND_DOWN_SIGNALS.has(signal) ? 0.3 : 0.65) : 0.15;
  const nextChar = obj.next ? matchCharacterByName(String(obj.next), candidates) : null;
  const candidateStakes = {};
  if (Array.isArray(obj.candidates)) {
    for (const item of obj.candidates) {
      if (!item || typeof item !== "object" || !item.name) continue;
      const mc = matchCharacterByName(String(item.name), candidates);
      if (!mc) continue;
      candidateStakes[mc.id] = { stake: normStake(item.stake), reason: String(item.reason || "").trim().slice(0, 180) };
    }
  } else if (obj.stakes && typeof obj.stakes === "object") {
    for (const [k, v] of Object.entries(obj.stakes)) {
      const mc = matchCharacterByName(k, candidates);
      if (!mc) continue;
      const st = typeof v === "string" ? normStake(v) : normStake(v?.stake);
      const rs = typeof v === "object" && v ? String(v.reason || "").trim().slice(0, 180) : "";
      candidateStakes[mc.id] = { stake: st, reason: rs };
    }
  }
  return {
    ok: true, continue: cont, momentum, signal, reason: String(obj.reason || "").trim().slice(0, 200),
    nextId: nextChar?.id || null, nextName: nextChar?.name || "",
    candidateStakes, hasCandidateStakes: Object.keys(candidateStakes).length > 0,
    newTopic: signal === "new_topic" || obj.new_topic === true, raw: cleaned.slice(0, 400),
  };
}

export function decideFollowUp({
  group = null, candidates = [], messages = [], settings = null, counts = {}, chainCount = 0,
  judgment = null, rng = Math.random, lastSpeakerId = null, resetDecay = false,
} = {}) {
  const nat = { ...DEFAULT_FOLLOWUP_SETTINGS, ...(settings || {}) };
  const allowSelf = !!group?.allow_self_response;
  const visible = messages.filter((m) => !m.hidden);
  const last = visible[visible.length - 1] || null;
  const lastText = last ? extractThought(activeSwipeText(last)).publicText : "";
  const lastId = lastSpeakerId || (last?.role === "assistant" ? last.speaker_id : null);
  const out = { continue: false, speakerId: null, speakerName: "", reason: "", momentum: 0, signal: "", source: judgment?.ok ? "model" : "rules", round: [], chainCount, capHit: false, resetDecay: false, counts: { ...counts } };
  if (!nat.followUps) { out.reason = "Follow-up replies are off"; return out; }
  if (!group || candidates.length < 2) { out.reason = "No follow-ups in 1:1 chats"; return out; }
  let pool = candidates.filter((c) => allowSelf || candidates.length <= 1 || c.id !== lastId);
  if (!pool.length) { out.reason = "Nobody else can respond"; return out; }
  if (chainCount >= nat.followUpMaxChain) {
    out.capHit = true;
    out.reason = "Reached the limit of " + nat.followUpMaxChain + " replies for this turn; ending after the last complete reply";
    out.round = pool.map((c) => ({ id: c.id, name: c.name, probability: 0, roll: null, stake: "none", stakeReason: "", decision: "skipped (limit reached)", addressed: false, timesResponded: counts[c.id] || 0 }));
    return out;
  }
  const addressed = findAddressedCharacters(lastText, pool);
  const recentAsst = visible.filter((m) => m.role === "assistant").slice(-5, -1).map((m) => activeSwipeText(m));
  const rep = detectRepeatedPhrases(lastText, recentAsst, { ngramSize: 3, minHits: 2 });
  const repetitive = !!rep.hasRepetition;
  let momentum, signal, mreason, modelWantsStop = false, proposedId = null, newTopic = false;
  const candidateStakes = (judgment && judgment.ok && judgment.candidateStakes) ? judgment.candidateStakes : {};
  const hasExplicitStakes = !!(judgment && judgment.ok && judgment.hasCandidateStakes);
  if (judgment && judgment.ok) {
    momentum = judgment.momentum; signal = judgment.signal || ""; mreason = judgment.reason || "";
    modelWantsStop = judgment.continue === false;
    proposedId = judgment.nextId && pool.some((c) => c.id === judgment.nextId) ? judgment.nextId : null;
    newTopic = !!judgment.newTopic;
  } else {
    const h = heuristicMomentum(lastText, { addressed, repetitive });
    momentum = h.momentum; signal = h.signal; mreason = h.reason;
    modelWantsStop = signal === "resolved" || signal === "mundane";
  }
  if (repetitive) { momentum = Math.min(momentum, 0.3); signal = signal || "repetitive"; mreason = (mreason ? mreason + "; " : "") + "repeated phrases detected"; }
  out.momentum = Math.round(momentum * 100) / 100;
  out.signal = signal;
  out.repetitive = repetitive;
  const mustRespond = addressed.length > 0;
  const hasQuestion = lastText.includes("?");
  if (!mustRespond && !hasQuestion && (modelWantsStop || momentum < 0.25)) {
    out.reason = "Handing back to user: " + (mreason || signal || "no concrete reason to jump in");
    out.round = pool.map((c) => {
      const si = candidateStakes[c.id];
      return { id: c.id, name: c.name, probability: 0, addressed: false, stake: si?.stake || "none", stakeReason: si?.reason || mreason || "", decision: "stays quiet (hand back to user)" };
    });
    return out;
  }
  const doReset = resetDecay || newTopic;
  out.resetDecay = doReset;
  const lowMomentum = momentum <= 0.5 || repetitive;
  const rows = pool.map((c) => {
    const times = doReset ? 0 : (counts[c.id] || 0);
    const talk = Number(c.talkativeness ?? 0.5);
    const talkFactor = 0.75 + 0.5 * Math.max(0, Math.min(1, Number.isFinite(talk) ? talk : 0.5));
    const decayPow = lowMomentum ? Math.pow(nat.followUpDecay, times) * (repetitive ? 0.6 : 1) : 1;
    const isAddr = addressed.some((a) => a.id === c.id);
    const si = candidateStakes[c.id] || null;
    const stake = isAddr ? "high" : (hasExplicitStakes ? (si ? si.stake : "none") : (momentum >= 0.7 ? "high" : momentum >= 0.5 ? "medium" : "low"));
    const stakeReason = isAddr ? "directly addressed" : (si?.reason || (c.id === proposedId ? mreason : "") || (stake === "high" || stake === "medium" ? mreason : "no concrete stake"));
    const stakeEligible = isAddr || stake === "medium" || stake === "high";
    let p = 0;
    if (stakeEligible) {
      p = nat.followUpBaseChance * talkFactor * decayPow;
      if (isAddr) p += nat.followUpAddressedBoost;
      if (stake === "high" && momentum >= 0.7) p = Math.max(p, 0.9);
      else if (stake === "medium" && momentum >= 0.5) p = Math.max(p, 0.45);
      if (c.id === proposedId && !lowMomentum) p = Math.max(p, FOLLOWUP_FLOOR);
      if (isAddr) p = 1;
      p = Math.max(0, Math.min(1, p));
    }
    return {
      id: c.id, name: c.name, probability: Math.round(p * 100) / 100,
      timesResponded: times, addressed: isAddr, proposed: c.id === proposedId,
      stake, stakeReason, stakeEligible,
      roll: null, passed: false, decision: stakeEligible ? "" : "stays quiet (" + stake + " stake)",
    };
  });
  let chosen = null;
  if (mustRespond) {
    chosen = rows.find((r) => r.addressed);
    chosen.passed = true; chosen.decision = "addressed — always responds";
  } else {
    const eligible = rows.filter((r) => r.stakeEligible);
    for (const r of eligible) { r.roll = Math.round(rng() * 1000) / 1000; r.passed = r.roll < r.probability; }
    const passers = eligible.filter((r) => r.passed);
    if (passers.length) {
      const prop = passers.find((r) => r.proposed);
      chosen = prop || passers.slice().sort((a, b) => b.probability - a.probability)[0];
    } else if (hasQuestion && nat.forceReplyOnQuestion !== false && eligible.length) {
      chosen = eligible.find((r) => r.proposed) || eligible.slice().sort((a, b) => b.probability - a.probability)[0];
      chosen.decision = "open question — answered";
      chosen.passed = true;
    }
    for (const r of rows) if (!r.decision) r.decision = r === chosen ? ("responds (" + r.stake + " stake)") : (r.passed ? "passed, not picked" : "did not pass");
  }
  out.round = rows;
  out.momentumReason = mreason;
  if (!chosen) { out.reason = "Nobody had a strong reason to jump in (" + (mreason || signal || "hand back to user") + ")"; return out; }
  out.continue = true;
  out.speakerId = chosen.id;
  out.speakerName = chosen.name;
  out.chosenStake = chosen.stake;
  out.chosenReason = chosen.stakeReason;
  out.reason = (chosen.addressed ? chosen.name + " was addressed directly" : chosen.name + " responds (" + chosen.stake + " stake)") + (chosen.stakeReason && !chosen.addressed ? " — " + chosen.stakeReason : (mreason ? " — " + mreason : ""));
  return out;
}

const FILLER_ACK_RX = /^(?:(?:yeah|yep|yup|yes|no|nah|nope|ok|okay|sure|alright|all\s+right|right|true|agreed|i\s+agree|makes\s+sense|fair\s+enough|sounds\s+good|good\s+point|got\s+it|understood|noted|fine|thanks|thank\s+you|hmm+|mhmm+|uh-huh|indeed|same|me\s+too|for\s+sure|totally|definitely|exactly|fair|cool|nice|great|welcome\s+back|glad\s+you(?:'re|\s+are)\s+back|good\s+to\s+see\s+you)[\s,!.~-]*){1,3}$/i;
const FILLER_GESTURE_RX = /^[*_][^\n*_]{1,80}\b(?:nods?|smiles?|shrugs?|agrees?|listens?|stays? quiet|says? nothing|gives? a (?:small |brief )?nod|hummed|hums?|glances?)\b[^\n*_]{0,40}[*_][.!\s]*$/i;

export function isFillerFollowUpReply(candidateText, recentTexts = []) {
  const pub = extractThought(String(candidateText || "")).publicText.trim();
  if (!pub) return { isFiller: true, reason: "empty reply" };
  const words = pub.split(/\s+/).filter(Boolean);
  if (pub.includes("?")) return { isFiller: false, reason: "" };
  const strippedQuotes = pub.replace(/^["“'‘]+|["”'’]+$/g, "").trim();
  if (words.length <= 14 && (FILLER_ACK_RX.test(strippedQuotes) || FILLER_GESTURE_RX.test(pub))) {
    return { isFiller: true, reason: "short acknowledgement/agreement filler" };
  }
  const recent = (Array.isArray(recentTexts) ? recentTexts : []).slice(-3).map((t) => extractThought(String(t || "")).publicText);
  if (recent.length) {
    const rep = detectRepeatedPhrases(pub, recent, { ngramSize: 3, minHits: 2 });
    if (rep.hasRepetition && words.length <= 24) return { isFiller: true, reason: "echoes recent turns" };
    if (words.length <= 18) {
      const tokenize = (s) => (String(s || "").toLowerCase().match(/[a-z0-9]{4,}/g) || []);
      const candToks = tokenize(pub);
      const recentSet = new Set(recent.flatMap(tokenize));
      if (candToks.length >= 3) {
        const overlap = candToks.filter((w) => recentSet.has(w)).length / candToks.length;
        if (overlap >= 0.72) return { isFiller: true, reason: "low novelty vs recent turns" };
      }
    }
  }
  return { isFiller: false, reason: "" };
}

export function buildPrivatePassCheckPrompt({ character, privateEntries = [], privateSummary = "", recentMainLine = "", userName = "User", storyState = null } = {}) {
  const activeChar = normalizeCharacter(character || {});
  const recent = (Array.isArray(privateEntries) ? privateEntries.slice(-6) : [])
    .map((e) => (e.kind === "turn" ? (activeChar.name + ": " + e.content) : String(e.content || "")))
    .filter(Boolean).join("\n");
  let goalsLine = "";
  if (storyState && activeChar.id) {
    const st = normalizeStoryState(storyState);
    const sp = ensureCharacterSpace(st, activeChar.id, activeChar);
    const gs = [...(sp.goals?.shortTerm || []), ...(sp.goals?.longTerm || [])].filter((g) => g.status === "active").map((g) => g.text);
    if (gs.length) goalsLine = "Your active goals: " + gs.join("; ");
  }
  const sys = [
    "You are " + activeChar.name + " in your private character chat deciding whether to jump into the conversation right now or pass.",
    "Do NOT speak just to acknowledge, agree, echo, or fill silence. Silence is natural. Default to 'pass' unless you have a concrete personal reason to speak: you were addressed or named, a question was aimed at the group that you'd answer, the topic touches your goals/secrets/relationships/needs, you disagree or are emotionally affected, or you have genuinely new information.",
    'Respond ONLY with one compact JSON object: {"action":"speak"|"pass","stake":"none"|"low"|"medium"|"high","reason":"brief reason"}',
  ].join("\n");
  const usr = [
    privateSummary ? ("Private summary: " + privateSummary) : "",
    goalsLine,
    recent ? ("Your recent private log:\n" + recent) : "",
    recentMainLine ? ("Latest line you just heard:\n" + recentMainLine) : "",
    "Should " + activeChar.name + " speak now or pass? JSON only.",
  ].filter(Boolean).join("\n\n");
  return { messages: normalizeChatMessages([{ role: "system", content: sys }, { role: "user", content: usr }]) };
}

export function parsePrivatePassDecision(rawText) {
  const cleaned = String(rawText || "").replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/\x60\x60\x60(?:json)?/gi, "").replace(/\x60\x60\x60/g, "").trim();
  const a = cleaned.indexOf("{"), b = cleaned.lastIndexOf("}");
  if (a >= 0 && b > a) {
    try {
      const obj = JSON.parse(cleaned.slice(a, b + 1));
      const action = String(obj.action || "").toLowerCase().trim();
      const stake = normStake(obj.stake || (action === "speak" ? "medium" : "none"));
      const reason = String(obj.reason || "").trim().slice(0, 180);
      const speak = action === "speak" && (stake === "medium" || stake === "high");
      return { speak, stake, reason };
    } catch {}
  }
  if (/\bpass\b/i.test(cleaned) && !/\bspeak\b/i.test(cleaned)) {
    return { speak: false, stake: "none", reason: "passed in private chat" };
  }
  return { speak: false, stake: "low", reason: "unclear — defaulting to pass" };
}

// =============================================================================
// 13. Queued user messages (v2.8.0)
// =============================================================================
export function enqueueUserMessage(queue, text) {
  const t = String(text || "").trim();
  const q = Array.isArray(queue) ? queue.slice() : [];
  if (t) q.push({ id: "q" + (q.length + 1) + "-" + Math.random().toString(36).slice(2, 8), text: t });
  return q;
}
export function takeNextQueuedMessage(queue) {
  const q = Array.isArray(queue) ? queue.slice() : [];
  const next = q.shift() || null;
  return { next, queue: q };
}

// =============================================================================
// 14. Separate Character Chats (v2.9.0)
// =============================================================================

export const DEFAULT_PRIVATE_CHAT_SETTINGS = {
  separateChats: false,
  separateChatsDraftRevise: false,
  separateChatsSummaryBudget: 2400,
};

export function renderPerceptionForCharacter(mainMsg, targetCharId, { userName = "User", charsById = null, presenceStates = null } = {}) {
  if (!mainMsg || !targetCharId) return { witnessed: false, reason: "invalid" };
  if (mainMsg.hidden) return { witnessed: false, reason: "hidden" };
  const isSelf = mainMsg.speaker_id === targetCharId;
  const whisperTo = mainMsg.extra?.whisper_to || null;
  if (whisperTo && whisperTo !== targetCharId && !isSelf) {
    return { witnessed: false, reason: "whisper" };
  }
  const msgPerc = mainMsg.extra?.perception && typeof mainMsg.extra.perception === "object"
    ? mainMsg.extra.perception[targetCharId]
    : (presenceStates && typeof presenceStates === "object" ? presenceStates[targetCharId] : null);
  if (!isSelf && msgPerc && msgPerc !== "present" && !mainMsg.is_system && mainMsg.role !== "system") {
    return { witnessed: false, reason: msgPerc };
  }
  const wits = mainMsg.extra?.witnesses;
  if (!isSelf && Array.isArray(wits) && !wits.includes(targetCharId) && !mainMsg.is_system && mainMsg.role !== "system") {
    return { witnessed: false, reason: "absent" };
  }

  const rawText = activeSwipeText(mainMsg);
  const publicText = visibleReplyText(rawText);
  if (!publicText && !isSelf) return { witnessed: false, reason: "empty" };

  if (isSelf) {
    const ownThought = activeSwipeThought(mainMsg) || extractThought(rawText).thought || "";
    const selfName = mainMsg.speaker_name || charsById?.get?.(targetCharId)?.name || "Character";
    return {
      witnessed: true,
      isSelf: true,
      kind: "turn",
      speakerName: selfName,
      content: publicText,
      thought: ownThought,
      extra: { ...(whisperTo ? { whisper: true, whisper_to: whisperTo } : {}) },
    };
  }

  const isSys = !!(mainMsg.is_system || mainMsg.role === "system");
  const speakerName = isSys
    ? "Scene"
    : (mainMsg.role === "user"
      ? (mainMsg.speaker_name || userName)
      : (mainMsg.speaker_name || (mainMsg.speaker_id && charsById?.get?.(mainMsg.speaker_id)?.name) || "Someone"));

  let content = "";
  if (whisperTo === targetCharId) {
    content = "[Whispered to you by " + speakerName + "] " + publicText;
  } else if (isSys) {
    content = "[Scene] " + publicText;
  } else if (mainMsg.role === "user") {
    content = "[Scene] " + speakerName + ": " + publicText;
  } else {
    content = "[Heard] " + speakerName + ": " + publicText;
  }

  return {
    witnessed: true,
    isSelf: false,
    kind: "perception",
    speakerName,
    content,
    thought: "",
    extra: { ...(whisperTo === targetCharId ? { whisper: true } : {}), ...(mainMsg.extra?.narrator ? { narrator: true } : {}) },
  };
}

export function seedPrivateChatFromHistory(mainMessages = [], targetChar, { userName = "User", charsById = null, presenceStates = null, gapMarker = true } = {}) {
  const charId = targetChar?.id || targetChar;
  const entries = [];
  let seq = 0;
  let seededUpToSeq = -1;
  let gapRun = 0;
  let gapReason = "not present in the scene";

  const flushGap = () => {
    if (gapRun > 0 && gapMarker) {
      entries.push({
        seq: seq++,
        kind: "note",
        main_msg_id: null,
        speaker_name: "Scene",
        content: "[Note: " + gapRun + " message" + (gapRun === 1 ? "" : "s") + " occurred while you were " + gapReason + ".]",
        thought: "",
        drafts: [],
        recalled_memories: [],
        extra: { gap: true },
      });
    }
    gapRun = 0;
    gapReason = "not present in the scene";
  };

  for (const m of (Array.isArray(mainMessages) ? mainMessages : [])) {
    if (m.hidden) continue;
    const msgSeq = Number.isFinite(Number(m.seq)) ? Number(m.seq) : seededUpToSeq + 1;
    if (msgSeq > seededUpToSeq) seededUpToSeq = msgSeq;
    const res = renderPerceptionForCharacter(m, charId, { userName, charsById, presenceStates });
    if (!res.witnessed) {
      if (res.reason !== "whisper" && res.reason !== "empty" && res.reason !== "hidden") {
        gapRun++;
        if (res.reason === "asleep") gapReason = "asleep";
        else if (res.reason === "unconscious") gapReason = "unconscious";
        else if (res.reason === "distant") gapReason = "too far away to hear";
        else gapReason = "not present in the scene";
      }
      continue;
    }
    flushGap();
    entries.push({
      seq: seq++,
      kind: res.kind,
      main_msg_id: m.id || null,
      speaker_name: res.speakerName,
      content: res.content,
      thought: res.thought || "",
      drafts: [],
      recalled_memories: [],
      extra: res.extra || {},
    });
  }
  flushGap();
  return { entries, seededUpToSeq };
}

export function propagateMainMessageToPrivateChats(mainMsg, members = [], { userName = "User", charsById = null, presenceStates = null, existingByChar = null, skipCharIds = null } = {}) {
  const skip = skipCharIds instanceof Set ? skipCharIds : new Set(Array.isArray(skipCharIds) ? skipCharIds : []);
  const byCharId = {};
  const entries = [];
  for (const ch of (Array.isArray(members) ? members : [])) {
    const cid = ch?.id || ch;
    if (!cid || skip.has(cid)) continue;
    const existing = existingByChar instanceof Map ? (existingByChar.get(cid) || []) : (existingByChar?.[cid] || []);
    if (mainMsg?.id && existing.some((e) => e.main_msg_id === mainMsg.id)) continue;
    const res = renderPerceptionForCharacter(mainMsg, cid, { userName, charsById, presenceStates });
    if (!res.witnessed || res.isSelf) continue;
    const nextSeq = existing.length ? (Math.max(...existing.map((e) => Number(e.seq) || 0)) + 1) : 0;
    const entry = {
      character_id: cid,
      seq: nextSeq,
      kind: res.kind,
      main_msg_id: mainMsg.id || null,
      speaker_name: res.speakerName,
      content: res.content,
      thought: "",
      drafts: [],
      recalled_memories: [],
      extra: res.extra || {},
    };
    byCharId[cid] = entry;
    entries.push(entry);
  }
  return { byCharId, entries };
}

export function parsePrivateChatReply(rawText, { reasoning = "" } = {}) {
  const raw = String(rawText || "");
  const thoughtParts = [];
  const r = String(reasoning || "").trim();
  if (r) thoughtParts.push(r);

  const rxThought = /<(think|thought|private)>([\s\S]*?)(?:<\/\1>|$)/gi;
  let tm;
  while ((tm = rxThought.exec(raw)) !== null) {
    const t = String(tm[2] || "").trim();
    if (t && !thoughtParts.includes(t)) thoughtParts.push(t);
  }
  const thought = thoughtParts.join("\n\n").trim();

  // Prefer explicit <reply>...</reply> block (or unclosed <reply>...)
  const replyClosed = /<reply>([\s\S]*?)<\/reply>/i.exec(raw);
  const replyOpen = !replyClosed ? /<reply>([\s\S]*)$/i.exec(raw) : null;
  let reply = "";
  let usedReplyTag = false;
  if (replyClosed) {
    reply = String(replyClosed[1] || "").trim();
    usedReplyTag = true;
  } else if (replyOpen) {
    reply = String(replyOpen[1] || "").trim();
    usedReplyTag = true;
  } else {
    reply = visibleReplyText(raw);
  }
  const silentRx = /^(?:<\s*(?:silent|pass)\s*\/?>(?:\s*<\/\s*(?:silent|pass)\s*>)?|\[(?:silent|pass)\])$/i;
  const trimmedReply = String(reply || "").replace(/<\/?reply>/gi, "").trim();
  const hasExplicitSilentTag = /<\s*(?:silent|pass)\s*\/?>|\[(?:silent|pass)\]/i.test(raw);
  const replyNoSilent = visibleReplyText(trimmedReply).replace(/<\s*(?:silent|pass)\s*\/?>(?:\s*<\/\s*(?:silent|pass)\s*>)?|\[(?:silent|pass)\]/gi, "").trim();
  const silent = !!(hasExplicitSilentTag && !replyNoSilent) || !!(silentRx.test(trimmedReply) && thought);
  reply = silent ? "" : replyNoSilent;
  return { reply, thought, usedReplyTag, silent, raw };
}

export function detectSilentTurn(rawText, { thought = "" } = {}) {
  const raw = String(rawText || "");
  const hasTag = /<\s*(?:silent|pass)\s*\/?>|\[(?:silent|pass)\]/i.test(raw);
  if (!hasTag) return { silent: false, thought: String(thought || "").trim() };
  const ex = extractThought(raw);
  const cleaned = ex.publicText.replace(/<\s*(?:silent|pass)\s*\/?>(?:\s*<\/\s*(?:silent|pass)\s*>)?|\[(?:silent|pass)\]/gi, "").replace(/<\/?reply>/gi, "").trim();
  const th = String(thought || ex.thought || "").trim();
  return { silent: !cleaned, thought: th };
}

export function buildSilentThoughtPrompt({
  character, groupMembers = [], persona = null, messages = [],
  storyState = null, recalledMemories = [], privateEntries = [], privateSummary = "",
} = {}) {
  const ch = normalizeCharacter(character || {});
  const userName = persona?.name || "User";
  const st = storyState ? normalizeStoryState(storyState) : null;
  const sp = st && ch.id ? ensureCharacterSpace(st, ch.id, ch) : null;
  const recent = (Array.isArray(messages) ? messages : []).filter((m) => !m.hidden).slice(-6).map((m) => {
    const who = m.role === "user" ? userName : (m.speaker_name || (m.is_system ? "Narrator" : "Character"));
    return who + ": " + extractThought(activeSwipeText(m)).publicText.replace(/\s+/g, " ").trim().slice(0, 220);
  }).join("\n");
  const sys = [
    "You are writing a brief, private silent thought for " + ch.name + " — they are NOT speaking or acting visibly right now.",
    "Write 2-4 authentic first-person sentences inside <thought>...</thought> capturing what " + ch.name + " is feeling, noticing, second-guessing, remembering, or quietly planning in response to the moment.",
    "Stay true to " + ch.name + "'s personality and inner state. Do not write outward dialogue or actions.",
  ].join("\n");
  const bits = [
    "Character: " + ch.name,
    ch.personality ? "Personality: " + ch.personality.slice(0, 300) : "",
    sp?.inner?.baseline ? "Natural temperament: " + sp.inner.baseline : "",
    sp?.mood ? "Current feeling: " + sp.mood + (sp.inner?.moodCause ? " (" + sp.inner.moodCause + ")" : "") : "",
    sp?.inner?.wantNow ? "Wants right now: " + sp.inner.wantNow : "",
    sp?.inner?.hiding ? "Holding back: " + sp.inner.hiding : "",
    recalledMemories?.length ? "Triggered memories: " + recalledMemories.slice(0, 3).map((m) => m.content).join("; ") : "",
    privateSummary ? "Earlier private summary: " + privateSummary.slice(0, 300) : "",
    "Recent scene:\n" + (recent || "(quiet moment)"),
    "Write " + ch.name + "'s silent <thought>...</thought>:",
  ].filter(Boolean).join("\n");
  return normalizeChatMessages([{ role: "system", content: sys }, { role: "user", content: bits }]);
}

export function normalizePrivateChatMessages(messages = [], opts = {}) {
  return normalizeChatMessages(messages, opts);
}

export function buildPrivateChatPrompt({
  character, group = null, groupMembers = [], persona = null,
  privateEntries = [], privateSummary = "", privateSummaryUpToSeq = -1,
  lorebooks = [], timedState = null, authorNote = null, memoryNotes = [],
  templatePreset = "chat_completion", customTemplate = null, systemPromptOverride = "",
  maxContext = 8192, maxResponseTokens = 512,
  naturalSettings = null, presentIds = null, relationships = [], antiRepeatPhrases = [],
  storyState = null, recalledMemories = [],
  scanMessages = null,
  rng = Math.random, now = new Date(),
} = {}) {
  const nat = naturalSettings ? normalizeNaturalSettings(naturalSettings) : normalizeNaturalSettings({ separateChats: true });
  const tpl = customTemplate || TEMPLATE_PRESETS[templatePreset] || TEMPLATE_PRESETS.chat_completion;
  const userName = persona?.name || "User";
  const activeChar = normalizeCharacter(character || {});
  const presentSet = (nat?.scenePresence && presentIds)
    ? (presentIds instanceof Set ? presentIds : new Set(presentIds))
    : null;

  const unsummarized = (Array.isArray(privateEntries) ? privateEntries : [])
    .filter((e) => !Number.isFinite(Number(privateSummaryUpToSeq)) || privateSummaryUpToSeq < 0 || Number(e.seq) > Number(privateSummaryUpToSeq))
    .slice()
    .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));

  // Build pseudo-messages for macro expansion & lorebook evaluation using ONLY this character's private log
  const pseudoMsgs = unsummarized.map((e) => ({
    role: e.kind === "turn" ? "assistant" : (e.kind === "note" ? "system" : "user"),
    content: e.content || "",
    swipes: [e.content || ""],
    swipe_id: 0,
    hidden: false,
  }));

  const macroCtx = {
    char: activeChar.name,
    user: userName,
    group: groupMembers.length ? groupMembers.map((m) => m.name) : [activeChar.name],
    messages: pseudoMsgs,
    rng, now,
  };
  const exp = (s) => expandMacros(s || "", macroCtx);

  const sysBase = exp(systemPromptOverride || activeChar.system_prompt || DEFAULT_SYSTEM_PROMPT);
  const charDesc = [
    activeChar.description ? "Description: " + exp(activeChar.description) : "",
    activeChar.personality ? "Personality: " + exp(activeChar.personality) : "",
  ].filter(Boolean).join("\n");
  const scenarioText = exp((group?.scenario_override && group.scenario_override.trim()) ? group.scenario_override : activeChar.scenario);
  const personaText = persona?.description ? (userName + " (" + exp(persona.description) + ")") : "";
  const mesEx = exp(activeChar.mes_example);

  // Evaluate lorebooks strictly with speakerCharId = activeChar.id and ONLY this character's witnessed entries
  // v2.11.1: scan depth counts real chat turns (the main chat), not private perception entries.
  const loreScanMsgs = Array.isArray(scanMessages) && scanMessages.length ? scanMessages : pseudoMsgs;
  const lorebookResult = evaluateLorebooks(lorebooks, loreScanMsgs, { timedState, rng, macroCtx, speakerCharId: activeChar.id || null });
  const byPos = (p) => lorebookResult.activated.filter((a) => a.position === p);

  const parts = [];
  if (sysBase) parts.push(sysBase);
  parts.push(
    "[Private Character Chat — " + activeChar.name + " ONLY]\n" +
    "You are " + activeChar.name + " and nobody else. This is your private inner chat.\n" +
    "Outside events arrive as [Scene], [Heard], or [Whispered to you] perceptions of what you personally witnessed.\n" +
    "Think privately inside <thought>...</thought>, then write ONLY your outward dialogue and visible actions inside <reply>...</reply>.\n" +
    "Only what is inside <reply>...</reply> is posted to the main scene; your <thought> stays private.\n" +
    "Never write actions, feelings, or dialogue for " + userName + " or any other character."
  );

  for (const a of byPos("before_char")) parts.push(a.content);
  if (charDesc) parts.push("[Your Character: " + activeChar.name + "]\n" + charDesc);
  if (personaText) parts.push("[User Persona: " + userName + "]\n" + personaText);
  if (scenarioText) parts.push("[Scenario]\n" + scenarioText);
  for (const a of byPos("after_char")) parts.push(a.content);
  if (mesEx) parts.push("[Example Dialogue]\n" + mesEx);

  const presentNames = presentSet
    ? groupMembers.filter((m) => presentSet.has(m.id)).map((m) => m.name)
    : groupMembers.map((m) => m.name);
  const absentNames = presentSet
    ? groupMembers.filter((m) => !presentSet.has(m.id)).map((m) => m.name)
    : [];

  if (presentSet && groupMembers.length > 0) {
    parts.push("[Scene Presence] Present with you: " + (presentNames.join(", ") || activeChar.name) + "."
      + (absentNames.length ? " Not present: " + absentNames.join(", ") + "." : ""));
  }

  let relationshipsCount = 0;
  if (nat?.relationships && relationships.length && activeChar.id) {
    const charsMap = new Map(groupMembers.map((m) => [m.id, m]));
    const rel = formatRelationshipsForChar(relationships, activeChar.id, charsMap, userName);
    if (rel.text) { parts.push(rel.text); relationshipsCount = rel.count; }
  }

  const storyMeta = {
    enabled: false, sceneHeader: "", needsGuidance: "", memoriesRecalled: [],
    beliefsCount: 0, goalsCount: 0, knowledgeCount: 0, proseRulesApplied: false,
  };
  if (storyState && typeof storyState === "object") {
    const st = normalizeStoryState(storyState);
    storyMeta.enabled = true;
    if (st.settings.sceneHeader) {
      const sh = formatSceneHeaderForPrompt(st.scene, presentNames, absentNames, st.presence_states, groupMembers);
      if (sh) { parts.push(sh); storyMeta.sceneHeader = sh; }
    }
    if (st.settings.storyStateEnabled) {
      const stateBlock = formatStoryStateForPrompt(st.state, activeChar.id, groupMembers, userName);
      if (stateBlock) parts.push(stateBlock);
    }
    if (st.settings.characterSpaces && activeChar.id) {
      const charsById = new Map(groupMembers.map((m) => [m.id, m]));
      charsById.set(activeChar.id, activeChar);
      const sp = ensureCharacterSpace(st, activeChar.id, activeChar);
      const spFmt = formatCharacterSpaceForPrompt({
        char: activeChar, space: sp, needsConfig: st.settings.needsConfig,
        recalledMemories: Array.isArray(recalledMemories) ? recalledMemories : [],
        charsById, allSpaces: st.spaces, relationships, userName, settings: st.settings,
      });
      if (spFmt.text) parts.push(spFmt.text);
      storyMeta.needsGuidance = spFmt.needsGuidance || "";
      storyMeta.memoriesRecalled = (Array.isArray(recalledMemories) ? recalledMemories : []).map((m) => ({
        id: m.id, content: m.content, importance: m.importance, source: m.source || "witnessed",
      }));
      storyMeta.beliefsCount = spFmt.stats?.beliefsCount || 0;
      storyMeta.goalsCount = spFmt.stats?.goalsCount || 0;
      storyMeta.knowledgeCount = spFmt.stats?.knowledgeCount || 0;
    }
  }
  parts.push(buildMatureContentBlock(storyState, { name: activeChar.name }));
  const dirBlock = buildPlotDirectorBlock(storyState);
  if (dirBlock) parts.push(dirBlock);
  if (!storyState || normalizeStoryState(storyState).settings.characterAutonomy !== false) {
    const voiceAnchor = extractVoiceAnchors(activeChar);
    if (voiceAnchor) parts.push(voiceAnchor);
    parts.push(buildCharacterAutonomyBlock({ char: activeChar, userName, isGroup: groupMembers.length > 1, isPrivateChat: true }));
    const autoTics = extractRecentActionTics(unsummarized, activeChar);
    if (autoTics.length) {
      const existingSet = new Set((antiRepeatPhrases || []).map((p) => String(p).toLowerCase()));
      const freshTics = autoTics.filter((t) => !existingSet.has(t.toLowerCase()));
      if (freshTics.length) parts.push("[Avoid repeating recent action tics: " + freshTics.map((t) => '"' + t + '"').join(", ") + ".]");
    }
  }
  if (storyState && typeof storyState === "object") {
    const st2 = normalizeStoryState(storyState);
    const proseTxt = st2.settings.proseRulesEnabled && st2.settings.proseRulesText ? exp(st2.settings.proseRulesText).trim() : "";
    if (proseTxt) {
      parts.push("[Prose & Style Rules — apply strictly inside <reply>...]\n" + proseTxt);
      storyMeta.proseRulesApplied = true;
    }
  }

  const lengthHint = nat?.varyLengthByPersonality ? buildLengthHint(activeChar, nat) : "";
  if (lengthHint) parts.push("[Pacing] " + lengthHint);
  if (Array.isArray(antiRepeatPhrases) && antiRepeatPhrases.length) {
    parts.push("[Avoid repeating these recently used phrases: " + antiRepeatPhrases.slice(0, 6).map((p) => '"' + p + '"').join(", ") + "]");
  }

  const sumBlock = privateSummary && privateSummary.trim()
    ? "[Earlier in " + activeChar.name + "'s Private Log]\n" + privateSummary.trim()
    : "";
  if (sumBlock) parts.push(sumBlock);

  if (Array.isArray(memoryNotes) && memoryNotes.length) {
    const noteText = memoryNotes.filter((n) => n && n.content).map((n) => "- " + exp(n.content)).join("\n");
    if (noteText) parts.push("[Memory Notes]\n" + noteText);
  }

  const storyString = parts.filter(Boolean).join("\n\n");
  const postHistory = exp(activeChar.post_history_instructions || "");

  const depthInjections = [];
  if (authorNote && authorNote.content && authorNote.content.trim()) {
    const anParts = [
      ...byPos("an_top").map((a) => a.content),
      exp(authorNote.content),
      ...byPos("an_bottom").map((a) => a.content),
    ];
    depthInjections.push({ depth: Math.max(0, Number(authorNote.depth) || 4), role: authorNote.role || "system", content: anParts.join("\n"), label: "Author's Note" });
  } else {
    for (const a of [...byPos("an_top"), ...byPos("an_bottom")]) {
      depthInjections.push({ depth: 4, role: a.role || "system", content: a.content, label: "WI:" + a.comment });
    }
  }
  if (activeChar.depth_prompt?.prompt && activeChar.depth_prompt.prompt.trim()) {
    depthInjections.push({
      depth: Math.max(0, Number(activeChar.depth_prompt.depth) || 4),
      role: activeChar.depth_prompt.role || "system",
      content: exp(activeChar.depth_prompt.prompt),
      label: "Character Depth Prompt",
    });
  }
  for (const a of byPos("at_depth")) {
    depthInjections.push({ depth: Math.max(0, Number(a.depth) || 4), role: a.role || "system", content: a.content, label: "WI:" + a.comment });
  }

  const fixedTokens = estTokens(storyString) + estTokens(postHistory)
    + depthInjections.reduce((s, d) => s + estTokens(d.content) + 4, 0)
    + Math.max(64, Number(maxResponseTokens) || 512) + 80;
  const availForChat = Math.max(256, (Number(maxContext) || 8192) - fixedTokens);

  const formattedHistory = unsummarized.map((e, idx) => {
    if (e.kind === "note") {
      return { idx, role: "system", content: String(e.content || ""), tokens: estTokens(e.content) + 4 };
    }
    if (e.kind === "turn") {
      const th = e.thought ? "<thought>" + e.thought + "</thought>\n" : "";
      const c = th + "<reply>" + String(e.content || "") + "</reply>";
      return { idx, role: "assistant", content: c, tokens: estTokens(c) + 4 };
    }
    const c = String(e.content || "");
    return { idx, role: "user", content: c, tokens: estTokens(c) + 4 };
  }).filter((x) => x.content.trim());

  let usedTokens = 0;
  const keepSet = new Set();
  for (let i = formattedHistory.length - 1; i >= 0; i--) {
    const fm = formattedHistory[i];
    if (usedTokens + fm.tokens <= availForChat || keepSet.size === 0) {
      keepSet.add(fm.idx);
      usedTokens += fm.tokens;
    } else break;
  }
  const keptHistory = formattedHistory.filter((fm) => keepSet.has(fm.idx));
  const trimmedHistory = formattedHistory.filter((fm) => !keepSet.has(fm.idx));
  const trimmedCount = trimmedHistory.length;

  const recallOn = !storyState || normalizeStoryState(storyState).settings.longTermRecall !== false;
  const recalledMoments = (recallOn && trimmedCount > 0)
    ? recallPastMoments({ trimmedHistory, memories: recalledMemories, recentMessages: keptHistory.slice(-4), charId: activeChar.id, charName: activeChar.name })
    : { items: [], block: "", tokens: 0 };
  const chatSeq = keptHistory.map((m) => ({ role: m.role, content: m.content }));
  if (recalledMoments.block) chatSeq.unshift({ role: "system", content: recalledMoments.block });
  const sortedDepth = [...depthInjections].sort((a, b) => b.depth - a.depth);
  for (const inj of sortedDepth) {
    const pos = Math.max(0, chatSeq.length - inj.depth);
    chatSeq.splice(pos, 0, { role: inj.role, content: inj.content });
  }

  const finalMessages = [];
  if (storyString) finalMessages.push({ role: "system", content: storyString });
  finalMessages.push(...chatSeq);
  if (postHistory) finalMessages.push({ role: "system", content: postHistory });
  finalMessages.push({
    role: "system",
    content: "[Private turn for " + activeChar.name + ": inside <thought>...</thought>, write a genuine 2-5 sentence first-person internal monologue (react to what you perceived, feel your mood and body, second-guess, recall memories, plan what you want next). Then inside <reply>...</reply>, write " + activeChar.name + "'s full, expressive outward scene reply following the Prose & Style Rules (or <reply><silent/></reply> if choosing to stay quiet and only think). Never speak or act for " + userName + " or others.]",
  });
  const normalizedMessages = normalizePrivateChatMessages(finalMessages);

  let formattedText = "";
  if (tpl.mode === "instruct") {
    const p = [];
    for (const m of normalizedMessages) {
      if (m.role === "system") p.push((tpl.sysPrefix || "") + m.content + (tpl.sysSuffix || ""));
      else if (m.role === "user") p.push((tpl.userPrefix || "") + m.content + (tpl.userSuffix || ""));
      else p.push((tpl.asstPrefix || "") + m.content + (tpl.asstSuffix || ""));
    }
    p.push(tpl.asstPrefix || "");
    formattedText = p.join("");
  } else {
    formattedText = normalizedMessages.map((m) => "[" + m.role.toUpperCase() + "]\n" + m.content).join("\n\n---\n\n");
  }
  const promptTokens = normalizedMessages.reduce((s, m) => s + estTokens(m.content) + 4, 0);

  const stopStrings = nat?.cleanerReplies
    ? buildStopStrings({
        userName,
        otherNames: groupMembers.filter((m) => m.id !== activeChar.id).map((m) => m.name),
        templateStop: tpl.stop || [],
        stopAtOtherSpeakers: nat.stopAtOtherSpeakers !== false,
      })
    : (tpl.stop || []);

  return {
    messages: normalizedMessages,
    formattedText,
    template: tpl,
    promptTokens,
    maxContext,
    trimmedCount,
    pinnedKept: 0,
    lorebookResult,
    breakdown: {
      storyTokens: estTokens(storyString),
      lorebookTokens: lorebookResult.totalTokens,
      historyTokens: usedTokens,
      depthInjections: depthInjections.map((d) => ({ label: d.label, depth: d.depth, role: d.role, tokens: estTokens(d.content) })),
      postHistoryTokens: estTokens(postHistory),
    },
    naturalMeta: {
      enabled: true,
      speakerId: activeChar.id || null,
      speakerName: activeChar.name,
      witnessFilteredCount: 0,
      thoughtsHiddenCount: 0,
      relationshipsCount,
      lengthHint,
      stopStrings,
      presentNames,
      absentNames,
    },
    storyMeta,
    privateChatMeta: {
      isolated: true,
      characterId: activeChar.id || null,
      characterName: activeChar.name,
      entryCount: unsummarized.length,
      totalEntries: Array.isArray(privateEntries) ? privateEntries.length : 0,
      summaryUsed: !!sumBlock,
    },
  };
}

export function buildPrivateDraftRevisePrompt({ character, draftReply = "", draftThought = "", recentPerceptions = [], userName = "User" } = {}) {
  const name = character?.name || "Character";
  const recent = (Array.isArray(recentPerceptions) ? recentPerceptions.slice(-4) : [])
    .map((e) => e.content || "").filter(Boolean).join("\n");
  return normalizePrivateChatMessages([
    {
      role: "system",
      content: "You are " + name + " reviewing your own draft reply in your private chat before posting it to the main scene. "
        + "Ensure it stays 100% in " + name + "'s own voice and perspective, never writes actions or dialogue for " + userName + " or other characters, and fits your current mood and goals. "
        + "Output brief private notes in <thought>...</thought> and your polished outward reply in <reply>...</reply>.",
    },
    {
      role: "user",
      content: (recent ? "Recent perceptions:\n" + recent + "\n\n" : "")
        + (draftThought ? "Your earlier thought:\n" + draftThought + "\n\n" : "")
        + "Your draft reply:\n" + draftReply + "\n\nRevise or keep it and output <thought>...</thought><reply>...</reply>.",
    },
  ]);
}

export function shouldSummarizePrivateChat(entries = [], { summaryUpToSeq = -1, budgetTokens = 2400, keepRecent = 6 } = {}) {
  const sorted = (Array.isArray(entries) ? entries : [])
    .filter((e) => !Number.isFinite(Number(summaryUpToSeq)) || summaryUpToSeq < 0 || Number(e.seq) > Number(summaryUpToSeq))
    .slice()
    .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
  const unsummarizedTokens = sorted.reduce((s, e) => s + estTokens(e.content) + estTokens(e.thought) + 6, 0);
  const keep = Math.max(2, Number(keepRecent) || 6);
  const budget = Math.max(400, Number(budgetTokens) || 2400);
  if (unsummarizedTokens <= budget || sorted.length <= keep) {
    return { needed: false, slice: [], nextUpToSeq: summaryUpToSeq, unsummarizedTokens };
  }
  const slice = sorted.slice(0, sorted.length - keep);
  const nextUpToSeq = slice.length ? Number(slice[slice.length - 1].seq) : summaryUpToSeq;
  return { needed: slice.length > 0, slice, nextUpToSeq, unsummarizedTokens };
}

export function buildPrivateSummaryMessages(existingSummary = "", slice = [], { charName = "Character" } = {}) {
  const transcript = (Array.isArray(slice) ? slice : []).map((e) => {
    if (e.kind === "turn") {
      return charName + (e.thought ? " (thought: " + e.thought.slice(0, 220) + ")" : "") + ": " + e.content;
    }
    return String(e.content || "");
  }).filter(Boolean).join("\n");
  return normalizePrivateChatMessages([
    {
      role: "system",
      content: "Summarize the following private character log from " + charName + "'s perspective in 4-7 concise sentences. "
        + "Preserve what " + charName + " personally witnessed, said, thought, learned, or decided. Do not invent facts or include other characters' unshared thoughts.",
    },
    {
      role: "user",
      content: (existingSummary ? "Existing private summary:\n" + existingSummary + "\n\nNew entries:\n" : "Entries:\n") + transcript,
    },
  ]);
}
