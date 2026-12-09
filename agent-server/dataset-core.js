// Create LoRA (1.7.14): the pure parts shared by the rig helper (agent-server/loracreate.js) and the site
// (loracreate.js): the banned-tags file format, banned-tag matching, picking the smallest usable image variant,
// trimming booru tags into short training captions, and recommended training settings.
// No I/O here. The locked banned list itself lives in ONE place: banned-tags.txt at the repo root.

export const SIZES = [512, 640, 768, 896, 1024, 1280];
export const GRAB_ORDERS = { score: "Highest score first", favs: "Most favorited", newest: "Newest", random: "Random" };
export const DEFAULT_COUNT = 150;
export const COUNT_MIN = 10, COUNT_MAX = 1000;

// "SD 1.5" → 512, SD 2.x → 768, SDXL / Pony / Illustrious / NoobAI → 1024.
export function familyOfBase(base) {
  const b = String(base || "").toLowerCase().replace(/\s+/g, "");
  if (/^sd1|sd1\.5|^1\.5/.test(b)) return "sd15";
  if (/^sd2/.test(b)) return "sd2";
  if (/sdxl|pony|illustrious|noob/.test(b)) return "sdxl";
  if (/flux|sd3|wan|hunyuan/.test(b)) return "other";
  return "";
}
export function recommendedSize(base) {
  const f = familyOfBase(base);
  return f === "sd15" ? 512 : f === "sd2" ? 768 : 1024;
}
export const trainable = (base) => ["sd15", "sd2", "sdxl"].includes(familyOfBase(base));

// ---------- tags ----------
export function normTag(t) { return String(t ?? "").trim().toLowerCase().replace(/\s+/g, "_").slice(0, 120); }
export function splitTags(s) { return String(s || "").split(/[\s,]+/).map(normTag).filter(Boolean); }

// banned-tags.txt: "# comment", "[group]", one tag per line, "*" wildcard.
export function parseBannedText(txt) {
  const groups = []; let g = null;
  for (const raw of String(txt || "").split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const h = /^\[(.+)\]$/.exec(line);
    if (h) { g = { name: h[1].trim(), tags: [] }; groups.push(g); continue; }
    if (!g) { g = { name: "other", tags: [] }; groups.push(g); }
    const t = normTag(line);
    if (/^[a-z0-9_*()'.:!?&+\-/\\~^]+$/.test(t) && t.replace(/\*/g, "").length >= 2 && !g.tags.includes(t)) g.tags.push(t);
  }
  return { groups, tags: [...new Set(groups.flatMap((x) => x.tags))] };
}
// Union of every list given (the bundled copy is always one of them, so the result can't shrink below it).
export function mergeBanned(...lists) {
  const out = []; const seen = new Set();
  for (const l of lists) for (const t of l || []) { const n = normTag(t); if (n && !seen.has(n)) { seen.add(n); out.push(n); } }
  return out;
}
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function banMatcher(patterns) {
  const exact = new Set(), wild = [];
  for (const p0 of patterns || []) {
    const p = normTag(p0); if (!p) continue;
    if (p.includes("*")) wild.push([p, new RegExp("^" + p.split("*").map(reEsc).join(".*") + "$")]);
    else exact.add(p);
  }
  return (tag) => {
    const t = normTag(tag);
    if (exact.has(t)) return t;
    // "loli_(character)" style qualifiers: the part before "_(" counts too.
    const bare = t.replace(/_\([^)]*\)$/, "");
    if (bare !== t && exact.has(bare)) return bare;
    for (const [p, re] of wild) if (re.test(t) || (bare !== t && re.test(bare))) return p;
    return "";
  };
}
export function bannedHit(tags, match) {
  for (const t of tags || []) { const p = match(t); if (p) return { tag: normTag(t), pattern: p }; }
  return null;
}
// Plain (non-wildcard) tags to put in the search as "-tag", most important first, up to a budget.
export function queryExclusions(patterns, budget) {
  return (patterns || []).map(normTag).filter((t) => t && !t.includes("*")).slice(0, Math.max(0, budget));
}

// ---------- image variants ----------
// variants: [{ w, h, url, kind }]. The smallest one whose pixel count reaches size² (5% slack) wins: training buckets
// keep about size×size pixels, so e.g. a 480×640 sample is enough for 512 and the original is never fetched.
export function pickVariant(variants, size, slack = 0.95) {
  const need = size * size * slack;
  const ok = (variants || []).filter((v) => v && v.url && v.w > 0 && v.h > 0 && v.w * v.h >= need && Math.min(v.w, v.h) >= size * 0.5);
  ok.sort((a, b) => a.w * a.h - b.w * b.h);
  return ok[0] || null;
}
const ANIM_EXT = /^(gif|webm|mp4|swf|zip|mov|avi|mkv|apng)$/i;
const ANIM_TAGS = new Set(["animated", "animated_gif", "animated_png", "video", "webm", "gif", "sound", "has_audio", "music", "3d_animation", "2d_animation", "loop", "animated_image", "flash"]);
export function isAnimated(ext, tags) {
  if (ANIM_EXT.test(String(ext || "").replace(/^\./, ""))) return true;
  return (tags || []).some((t) => ANIM_TAGS.has(normTag(t)));
}
const IMG_EXT = /^(jpe?g|png|webp)$/i;
export const isStillImage = (ext) => IMG_EXT.test(String(ext || "").replace(/^\./, ""));

// ---------- captions ----------
// Tags that never help a caption: resolution, years, request/commentary tags, site meta.
const META_RE = [
  /^(hi_?res|highres|absurd_?res|absurdres|lowres|low_res|superabsurd_res|incredibly_absurdres|huge_filesize|large_filesize)$/,
  /^\d+(k|p)$/, /^(19|20)\d\d$/, /^\d+:\d+$/, /_aspect_ratio$/, /^(widescreen|wallpaper)$/,
  /request$/, /^tagme$/, /^(bad|unknown)_(tag|artist|source)/, /commentary/, /^translat/, /_text$/, /^text$/, /^(english|japanese|chinese|korean|russian|spanish)_/,
  /^(watermark|signature|artist_name|username|web_address|url|logo|patreon.*|twitter.*|pixiv.*|fanbox.*|subscribestar.*|gumroad.*|onlyfans.*)$/,
  /^(conditional_dnp|avoid_posting|third-party_edit|edit|edited|sketch_page|official_art|sample|thumbnail|uncensored_version|alternate_version.*|variant_set|comic|multiple_images|sequence)$/,
  /^(rating|source|score|md5|id|width|height|order|sort):/,
  /^(safe|questionable|explicit|sensitive|general)$/, /^(digital_media_\(artwork\)|traditional_media_\(artwork\)|digital_drawing_\(artwork\)|\d+d_\(artwork\)|.*_\(artwork\)|.*_\(medium\))$/,
  /^(ai_generated|ai_assisted|stable_diffusion|novelai|midjourney)$/, /^(animated|video|webm|gif|sound|has_audio|music|loop)$/,
];
export const isMetaTag = (t) => META_RE.some((re) => re.test(t));
const CAT_DROP = new Set(["artist", "meta", "invalid", "lore", "contributor", "metadata", "deprecated"]);
const CAT_RANK = { character: 0, species: 1, general: 2, "": 2, copyright: 3 };
// Rule34 tag types (dapi s=tag): 0 general, 1 artist, 3 copyright, 4 character, 5 metadata, 6 deprecated.
export const R34_TYPES = { 0: "general", 1: "artist", 2: "deprecated", 3: "copyright", 4: "character", 5: "meta", 6: "deprecated" };

// items: [{ tags: { category: [tag,…] } }] (category "" = unknown). Returns one caption string per item.
// opts: trigger, drop (search + excluded tags), banned (matcher), maxTags, nearAll, keepCopyright, implies (Map a → [b…]).
export function buildCaptions(items, opts = {}) {
  const n = items.length;
  const maxTags = clampInt(opts.maxTags, 5, 80, 25);
  const nearAll = Math.min(1, Math.max(0.5, Number(opts.nearAll) || 0.9));
  const drop = new Set((opts.drop || []).map(normTag));
  const banned = opts.banned || (() => "");
  const implies = opts.implies || new Map();
  const trig = normTag(opts.trigger);
  const lists = items.map((it) => {
    const out = new Map(); // tag → category
    for (const [cat0, tags] of Object.entries(it.tags || {})) {
      const cat = cat0 === "unknown" ? "" : cat0;
      if (CAT_DROP.has(cat)) continue;
      if (cat === "copyright" && !opts.keepCopyright) continue;
      for (const t0 of tags || []) {
        const t = normTag(t0);
        if (!t || t === trig || drop.has(t) || banned(t) || isMetaTag(t)) continue;
        if (!out.has(t)) out.set(t, cat);
      }
    }
    // Implied tags add nothing: "big_breasts" already says "breasts"; e621 implications ("canine" ← "wolf") too.
    const keys = [...out.keys()];
    for (const t of keys) {
      for (const c of implies.get(t) || []) out.delete(normTag(c));
      for (const u of keys) if (u !== t && out.has(t) && u.endsWith("_" + t)) { out.delete(t); break; }
    }
    return out;
  });
  const df = new Map();
  for (const m of lists) for (const t of m.keys()) df.set(t, (df.get(t) || 0) + 1);
  // Tags on (nearly) every image describe the concept itself: the trigger word learns them.
  const universal = new Set(n >= 8 ? [...df].filter(([, c]) => c / n >= nearAll).map(([t]) => t) : []);
  return lists.map((m) => {
    const kept = [...m].filter(([t]) => !universal.has(t) && !(n >= 20 && df.get(t) === 1 && m.size > maxTags));
    kept.sort((a, b) => (CAT_RANK[a[1]] ?? 2) - (CAT_RANK[b[1]] ?? 2) || df.get(b[0]) - df.get(a[0]) || (a[0] < b[0] ? -1 : 1));
    const words = kept.slice(0, maxTags).map(([t]) => t.replace(/_/g, " "));
    return [String(opts.trigger || "").trim(), ...words].filter(Boolean).join(", ");
  });
}
export function clampInt(v, lo, hi, d) { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; }

// ---------- training settings ----------
// Kohya sd-scripts defaults that work on a 8–12 GB card, scaled by how many images there are.
export function recommendSettings(base, count, size) {
  const fam = familyOfBase(base) || "sdxl";
  const n = Math.max(1, Number(count) || 1);
  const res = Number(size) || recommendedSize(base);
  const xl = fam === "sdxl";
  const batch = xl ? 1 : 2;
  const target = Math.round(Math.min(xl ? 2400 : 3000, Math.max(800, n * (xl ? 10 : 14))));
  const epochs = n >= 300 ? 8 : 10;
  const repeats = Math.max(1, Math.round((target * batch) / (n * epochs)));
  const steps = Math.ceil((n * repeats) / batch) * epochs;
  return {
    family: fam, resolution: res, rank: xl ? 16 : 32, alpha: xl ? 8 : 16,
    unetLr: 1e-4, teLr: xl ? 0 : 5e-5, unetOnly: xl, batch, epochs, repeats, steps,
    optimizer: "AdamW8bit", scheduler: "cosine_with_restarts", warmup: Math.round(steps * 0.05),
    precision: xl ? "bf16" : "fp16", gradCheckpoint: xl, noiseOffset: 0.03, maxTags: 25, nearAll: 0.9, keepCopyright: false,
    samples: true, flipAug: false, keepTokens: 1, shuffle: true,
  };
}
export const ADV_KEYS = ["rank", "alpha", "unetLr", "teLr", "unetOnly", "batch", "epochs", "repeats", "optimizer", "scheduler", "precision", "gradCheckpoint", "noiseOffset", "maxTags", "nearAll", "keepCopyright", "samples", "flipAug", "shuffle"];
export function cleanAdvanced(a = {}, rec) {
  const o = { ...rec };
  const num = (k, lo, hi) => { if (a[k] !== undefined && a[k] !== "" && Number.isFinite(Number(a[k]))) o[k] = Math.min(hi, Math.max(lo, Number(a[k]))); };
  num("rank", 1, 256); num("alpha", 0.1, 256); num("unetLr", 1e-7, 1e-2); num("teLr", 0, 1e-2); num("batch", 1, 16); num("epochs", 1, 100); num("repeats", 1, 100);
  num("noiseOffset", 0, 0.2); num("maxTags", 5, 80); num("nearAll", 0.5, 1);
  for (const k of ["rank", "batch", "epochs", "repeats", "maxTags"]) o[k] = Math.round(o[k]);
  for (const k of ["unetOnly", "gradCheckpoint", "keepCopyright", "samples", "flipAug", "shuffle"]) if (typeof a[k] === "boolean") o[k] = a[k];
  if (["AdamW8bit", "AdamW", "Prodigy", "Adafactor", "Lion"].includes(a.optimizer)) o.optimizer = a.optimizer;
  if (["cosine_with_restarts", "cosine", "constant", "constant_with_warmup", "linear"].includes(a.scheduler)) o.scheduler = a.scheduler;
  if (["fp16", "bf16"].includes(a.precision)) o.precision = a.precision;
  return o;
}
export function totalSteps(n, s) { return Math.ceil((Math.max(1, n) * s.repeats) / s.batch) * s.epochs; }
