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

  for (const book of books) {
    if (!book || book.enabled === false) continue;
    if (!globalBudget && book.token_budget) globalBudget = Number(book.token_budget);
    const bEntries = Array.isArray(book.entries) ? book.entries : [];
    for (const rawE of bEntries) {
      const e = normalizeLorebookEntry(rawE);
      if (!e.enabled) continue;
      const keyId = e.id || (String(book.id || book.name || "b") + ":" + e.uid);
      allEntries.push({
        entry: e, keyId, bookName: book.name || "Lorebook", bookScope: book.scope || "global",
        scanDepth: e.scan_depth != null ? e.scan_depth : (Number(book.scan_depth) || 4),
        caseSensitive: e.case_sensitive != null ? !!e.case_sensitive : !!book.case_sensitive,
        matchWholeWords: e.match_whole_words != null ? !!e.match_whole_words : !!book.match_whole_words,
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
      const recText = lastAdded.map((it) => expandMacros(it.entry.content, macroCtx)).join("\n");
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
  "Write {{char}}'s next reply in a fictional roleplay between {{char}} and {{user}}. Stay in character, be descriptive, and advance the story naturally without writing dialogue or actions for {{user}}.";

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
  deterministic: { id: "deterministic", name: "Deterministic", temperature: 0.2, top_p: 1.0, top_k: 20, min_p: 0.0, repeat_penalty: 1.05, max_tokens: 512, stop: [], seed: 42 },
};

function parseExampleBlocks(mesExample) {
  if (!mesExample || !mesExample.trim()) return "";
  return mesExample.split(/<START>/i).map((b) => b.trim()).filter(Boolean).map((b) => "[Example dialogue]\n" + b).join("\n\n");
}

export function buildRoleplayPrompt({
  character, group = null, groupMembers = [], persona = null, messages = [], lorebooks = [],
  timedState = null, authorNote = null, summary = "", summarySettings = null, memoryNotes = [],
  templatePreset = "chat_completion", customTemplate = null, systemPromptOverride = "",
  maxContext = 8192, maxResponseTokens = 512, mode = "normal", impersonateHint = "",
  naturalSettings = null, presentIds = null, relationships = [], antiRepeatPhrases = [],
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

  const extraScanText = [activeChar.description, activeChar.personality, macroCtx.scenario, persona?.description || ""].filter(Boolean).join("\n");
  const lorebookResult = evaluateLorebooks(lorebooks, messages, { timedState, macroCtx, extraScanText, rng });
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
    if (nat.cleanerReplies && nat.stopAtOtherSpeakers && mode !== "impersonate") {
      const others = isGroup ? groupMembers.filter((m) => m.id !== activeChar.id).map((m) => m.name) : [];
      const noSpeakFor = [userName, ...others].filter(Boolean).join(", ");
      naturalGuidance.push("[Speaker discipline: Write ONLY as " + activeChar.name + ". Never write dialogue, actions, or lines for " + noSpeakFor + ".]");
    }
    if (Array.isArray(antiRepeatPhrases) && antiRepeatPhrases.length) {
      naturalGuidance.push("[Avoid repeating these recently used phrases: " + antiRepeatPhrases.map((p) => '"' + p + '"').join(", ") + ".]");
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
  if (nat?.perCharKnowledge && isGroup && activeChar.id && mode !== "impersonate") {
    const filtered = filterMessagesForWitness(visibleMsgs, activeChar.id, {
      enabled: true,
      gapMarker: nat.witnessGapMarker !== false,
    });
    historySource = filtered.messages;
    witnessFilteredCount = filtered.filteredCount;
  }
  const formattedHistory = historySource.map((m, idx) => {
    if (m._gapMarker) {
      return { idx, id: null, role: "system", content: m.content, pinned: false, tokens: estTokens(m.content) + 4 };
    }
    const rawSwipe = activeSwipeText(m);
    const parsed = extractThought(rawSwipe);
    const storedThought = activeSwipeThought(m);
    const thought = storedThought || parsed.thought;
    const isOwnMsg = m.role === "assistant" && activeChar.id && m.speaker_id === activeChar.id;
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
    const speaker = m.role === "user" ? userName : (m.speaker_name || activeChar.name);
    const prefixed = (isGroup && m.role !== "system" && speaker && !bodyText.startsWith(speaker + ":")) ? speaker + ": " + bodyText : bodyText;
    return {
      idx, id: m.id,
      role: m.is_system || m.role === "system" ? "system" : (m.role === "user" ? "user" : "assistant"),
      content: prefixed, pinned: !!m.pinned, tokens: estTokens(prefixed) + 4,
    };
  });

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
  const trimmedCount = formattedHistory.length - keptHistory.length;
  const pinnedKept = keptHistory.filter((fm) => fm.pinned).length;

  const chatSeq = keptHistory.map((m) => ({ role: m.role, content: m.content }));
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
  if (["sys", "narrate", "continue", "impersonate", "roll", "gen", "memory"].includes(cmd)) return { cmd, arg };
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
  dedupPhrases: true,
  varyLengthByPersonality: true,
  typingAndPacing: true,
  pacingMinMs: 800,
  pacingMaxMs: 2500,
  pacingInOneOnOne: false,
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
    dedupPhrases: merged.dedupPhrases !== false,
    varyLengthByPersonality: merged.varyLengthByPersonality !== false,
    typingAndPacing: merged.typingAndPacing !== false,
    pacingMinMs: minMs,
    pacingMaxMs: maxMs,
    pacingInOneOnOne: !!merged.pacingInOneOnOne,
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
  // 3. Prefix match
  for (const c of chars) {
    const n = (c.name || "").trim().toLowerCase();
    if (q.length >= 2 && (n.startsWith(q) || q.startsWith(n))) return c;
  }
  // 4. Word/substring match
  for (const c of chars) {
    const n = (c.name || "").trim().toLowerCase();
    if (q.length >= 3 && n.includes(q)) return c;
  }
  // 5. Fuzzy Levenshtein <= 2 for names >= 4 chars
  if (q.length >= 4) {
    let best = null, bestDist = 3;
    for (const c of chars) {
      const full = (c.name || "").trim().toLowerCase();
      const first = full.split(/\s+/)[0] || full;
      const d = Math.min(levenshtein(q, full), levenshtein(q, first));
      if (d < bestDist) { bestDist = d; best = c; }
    }
    if (best) return best;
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
  settings = null, maxSpeakers = null, recentCount = 8,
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
    const pub = extractThought(activeSwipeText(m)).publicText.replace(/\s+/g, " ").trim().slice(0, 260);
    return sp + ": " + pub;
  }).join("\n");

  const sys = [
    "You are a roleplay scene director deciding who should speak next in a group story.",
    "Respond ONLY with a single compact JSON object and no other text:",
    '{"speakers":["Name"],"reason":"brief reason","events":[{"char":"Name","action":"enter"|"leave"}]}',
    "Rules:",
    "- Pick 0 to " + cap + " character names from the PRESENT list in the order they would naturally react.",
    mustReply
      ? "- You MUST pick at least 1 PRESENT speaker (the user asked a question or no-reply is disabled)."
      : '- Return "speakers": [] ONLY if the latest message is pure narration/action that does not call for any character to speak.',
    nat.multiReply
      ? "- Pick 2-" + cap + " speakers only when multiple characters would naturally react in a short chain (e.g. an insult, big reveal, or group question)."
      : "- Pick at most 1 speaker.",
    nat.scenePresence && nat.autoDetectPresence
      ? '- Include "events" ONLY when the latest message clearly states a character enters or leaves the scene. Omit or use [] otherwise.'
      : '- Set "events": [].',
    '- Never pick an ABSENT character unless an "enter" event in the latest message brings them into the scene.',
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
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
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
  let reason = "";
  let rawEvents = [];
  let parsedOk = false;

  if (parsedObj && typeof parsedObj === "object") {
    parsedOk = true;
    reason = String(parsedObj.reason || "").trim();
    if (Array.isArray(parsedObj.speakers)) rawNames = parsedObj.speakers.map(String);
    else if (typeof parsedObj.speaker === "string" && parsedObj.speaker.trim()) rawNames = [parsedObj.speaker];
    else if (typeof parsedObj.speakers === "string" && parsedObj.speakers.trim()) rawNames = parsedObj.speakers.split(/[,;]+/);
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

  const needsFallback = !parsedOk || (speakers.length === 0 && mustReply);
  return {
    ok: parsedOk,
    needsFallback,
    speakers,
    speakerIds: speakers.map((c) => c.id),
    speakerNames: speakers.map((c) => c.name),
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

export function filterMessagesForWitness(messages = [], charId, { enabled = true, gapMarker = true } = {}) {
  if (!enabled || !charId) return { messages: messages.slice(), filteredCount: 0 };
  const out = [];
  let filteredCount = 0;
  let gapRun = 0;
  const flushGap = () => {
    if (gapRun > 0 && gapMarker) {
      out.push({
        _gapMarker: true,
        role: "system",
        content: "[Note: " + gapRun + " message" + (gapRun === 1 ? "" : "s") + " occurred while you were not present in the scene.]",
      });
    }
    gapRun = 0;
  };
  for (const m of messages) {
    const wits = m?.extra?.witnesses;
    const isWitness = !Array.isArray(wits) || wits.includes(charId) || m.speaker_id === charId || m.is_system || m.role === "system";
    if (isWitness) {
      flushGap();
      out.push(m);
    } else {
      filteredCount++;
      gapRun++;
    }
  }
  flushGap();
  return { messages: out, filteredCount };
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
  const cleaned = String(rawText || "").replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/```(?:json)?|```/gi, "").trim();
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

  return { text: text.trim(), thought, cut, trimmed, strippedPrefix };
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
