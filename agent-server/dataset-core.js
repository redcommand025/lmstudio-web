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
// Opt-in "too small" pictures (1.7.24). A picture that can't reach the preferred size but whose shortest side is at least SMALL_FLOOR
// is kept (encrypted, like every picture), marked small and left OUT of training unless the user adds it in Review. 256 px is the
// trainer's --min_bucket_reso: with --enable_bucket --bucket_no_upscale kohya never upscales it, it just gets its own bucket (each side
// rounded DOWN to a multiple of 64), so a shortest side >= 256 always lands in a valid bucket >= min_bucket_reso. Smaller ones (e.g.
// thumbnails) are still skipped: they could round to a tiny or empty bucket and only add blur.
export const SMALL_FLOOR = 256;
export const SMALL_CAP = 100;
// At most this many small extras per job (saves bandwidth): min(100, requested count).
export const smallCap = (count) => Math.max(0, Math.min(SMALL_CAP, Math.floor(Number(count) || 0)));
// The same test pickVariant uses, for a picture's real (downloaded) size.
export const meetsSize = (w, h, size, slack = 0.95) => w > 0 && h > 0 && w * h >= size * size * slack && Math.min(w, h) >= size * 0.5;
export const aboveFloor = (w, h, floor = SMALL_FLOOR) => w > 0 && h > 0 && Math.min(w, h) >= floor;
// For a picture already too small: its largest variant (usually the original) whose shortest side is >= the floor, or null.
export function pickSmallVariant(variants, floor = SMALL_FLOOR) {
  const ok = (variants || []).filter((v) => v && v.url && aboveFloor(v.w, v.h, floor));
  ok.sort((a, b) => b.w * b.h - a.w * a.h);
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

// ---------- per-site search + tag autocomplete (1.7.23) ----------
// e621 and Rule34 name things differently, so a job can carry its own tags per site. Search operators, checked live:
//   e621:   "tag" (all of), "-tag" (none of), "~a ~b" (any of), "*" wildcard.
//   Rule34: "tag", "-tag", "( a ~ b )" (any of; the spaces matter, a trailing "~" would be a fuzzy search), "*" wildcard.
// The page always writes the e621 style ("~a ~b"); the helper turns it into "( a ~ b )" for Rule34.
export const SITES = ["e621", "rule34"];
const OP_RE = /^(order|sort|score|rating|limit|id|md5|width|height|user|pool|status|fav|parent|date|source|type|filetype):/;
// One tag box's text → { tags (with "~" for any-of), exclude (without "-") }. Bare "(", ")", "~" tokens and site operators are dropped.
export function parseTagField(s) {
  const tags = [], exclude = [];
  // A Rule34-style group "( a ~ b )" (or "(a~b)") typed by hand becomes "~a ~b"; parentheses inside a tag name (jett_(valorant)) stay.
  const txt = String(s || "").replace(/(^|[\s,])\(([^()]*~[^()]*)\)(?=[\s,]|$)/g, (_, pre, inner) => pre + inner.split("~").map((x) => x.trim()).filter(Boolean).map((x) => "~" + x).join(" "));
  for (let t of txt.split(/[\s,]+/)) {
    t = normTag(t); if (!t || /^[~()-]+$/.test(t)) continue;
    let neg = false, or = false;
    while (/^[-~]/.test(t)) { if (t[0] === "-") neg = true; else or = true; t = t.slice(1); }
    t = t.replace(/~+$/, "");
    if (!t || t.replace(/\*/g, "").length < 1 || OP_RE.test(t)) continue;
    if (neg) { if (!exclude.includes(t)) exclude.push(t); }
    else { const v = (or ? "~" : "") + t; if (!tags.includes(v)) tags.push(v); }
  }
  return { tags, exclude };
}
export const bareTag = (t) => String(t || "").replace(/^[~-]+/, "");
// The tags a site searches for: its own list when it has one, else the shared list.
export function tagsFor(req, src) { const own = req?.siteTags?.[src]; return Array.isArray(own) && own.length ? own : req?.tags || []; }
export function excludeFor(req, src) { return mergeBanned(req?.exclude || [], req?.siteExclude?.[src] || []); }
// The positive part of a site's query, in that site's syntax.
export function siteTagQuery(src, tags) {
  const and = tags.filter((t) => !t.startsWith("~")), or = tags.filter((t) => t.startsWith("~")).map(bareTag);
  if (or.length < 2) return [...and, ...or];
  return src === "e621" ? [...and, ...or.map((t) => "~" + t)] : [...and, `( ${or.join(" ~ ")} )`];
}
// Every tag a job searched for or left out on any site (bare names): banned checks and caption clean-up use these.
export function allReqTags(req) { return mergeBanned((req?.tags || []).map(bareTag), ...SITES.map((s) => (req?.siteTags?.[s] || []).map(bareTag))); }
export function allReqExclude(req) { return mergeBanned(req?.exclude || [], ...SITES.map((s) => req?.siteExclude?.[s] || [])); }

// Autocomplete answers. e621 /tags/autocomplete.json (3+ letters) and /tags.json (fallback) give
//   [{ name, post_count, category, antecedent_name }]; Rule34 autocomplete.php gives [{ label: "name (count)", value, type? }].
export const E621_CATS = { 0: "general", 1: "artist", 2: "contributor", 3: "copyright", 4: "character", 5: "species", 6: "invalid", 7: "meta", 8: "lore" };
const ENT = { quot: '"', apos: "'", lt: "<", gt: ">", eacute: "é", egrave: "è", ecirc: "ê", aacute: "á", agrave: "à", acirc: "â", auml: "ä", ouml: "ö", uuml: "ü", oacute: "ó", uacute: "ú", iacute: "í", ntilde: "ñ", ccedil: "ç" };
const unent = (s) => String(s ?? "").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&([a-z]+);/gi, (m, n) => ENT[n.toLowerCase()] ?? m).replace(/&amp;/g, "&");
export function parseE621Tags(j) {
  const arr = Array.isArray(j) ? j : Array.isArray(j?.tags) ? j.tags : [];
  return arr.filter((x) => x && typeof x === "object" && x.name).map((x) => ({ tag: normTag(unent(x.name)), count: Number(x.post_count) || 0, category: E621_CATS[x.category] || "", ...(x.antecedent_name ? { alias: normTag(unent(x.antecedent_name)) } : {}) }));
}
export function parseR34Autocomplete(j) {
  const arr = Array.isArray(j) ? j : [];
  return arr.filter((x) => x && typeof x === "object" && (x.value || x.label)).map((x) => {
    const label = unent(x.label || "");
    const m = /\((\d+)\)\s*$/.exec(label);
    const tag = normTag(unent(x.value || label.replace(/\s*\(\d+\)\s*$/, "")));
    return { tag, count: m ? Number(m[1]) : Number(x.count) || 0, category: typeof x.type === "string" ? x.type : R34_TYPES[x.type] || "" };
  }).filter((x) => x.tag);
}
// Both sites' suggestions → one list: per-site counts, banned tags (and aliases of them) removed, biggest first.
export function mergeSuggestions(bySite, { banned = () => false, limit = 12 } = {}) {
  const m = new Map();
  for (const src of SITES) for (const s of bySite?.[src] || []) {
    if (!s?.tag || banned(s.tag) || (s.alias && banned(s.alias))) continue;
    const o = m.get(s.tag) || { tag: s.tag, count: 0, category: "", sites: [], counts: {} };
    if (!o.sites.includes(src)) o.sites.push(src);
    o.counts[src] = Math.max(o.counts[src] || 0, s.count || 0);
    o.count = Math.max(o.count, s.count || 0);
    if (!o.category && s.category) o.category = s.category;
    if (s.alias && !o.alias) o.alias = s.alias;
    m.set(s.tag, o);
  }
  return [...m.values()].sort((a, b) => b.count - a.count || b.sites.length - a.sites.length || a.tag.localeCompare(b.tag)).slice(0, limit);
}
// The tag being typed at the caret of a space-separated box: { start, end, op ("-" / "~" / ""), word }.
export function tagTokenAt(value, caret) {
  const v = String(value || ""); const c = Math.max(0, Math.min(v.length, caret ?? v.length));
  let s = c; while (s > 0 && !/[\s,]/.test(v[s - 1])) s--;
  let e = c; while (e < v.length && !/[\s,]/.test(v[e])) e++;
  const raw = v.slice(s, e); const op = (/^[-~]+/.exec(raw) || [""])[0];
  return { start: s, end: e, op, word: raw.slice(op.length) };
}
// Put a picked tag in place of that token (keeping its "-" / "~"), with one space after it.
export function insertTag(value, tok, tag) {
  const v = String(value || ""); const after = v.slice(tok.end).replace(/^[ \t]+/, "");
  const ins = tok.op + tag + " ";
  return { value: v.slice(0, tok.start) + ins + after, caret: tok.start + ins.length };
}
