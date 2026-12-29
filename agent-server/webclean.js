// Clean, compact text for the chat web tools: entity/charset decoding, redirect unwrapping,
// readability-style main-content extraction to light Markdown, challenge/JS-only detection,
// PDF/JSON/plain-text handling, and sentence/paragraph-boundary paging.
import zlib from "node:zlib";
import { extractPdfTextMapped } from "./webpdf.js";

const NAMED = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ",
  ndash: "\u2013", mdash: "\u2014", hellip: "\u2026", lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d",
  sbquo: "\u201a", bdquo: "\u201e", bull: "\u2022", middot: "\u00b7", copy: "\u00a9", reg: "\u00ae", trade: "\u2122",
  deg: "\u00b0", plusmn: "\u00b1", times: "\u00d7", divide: "\u00f7", frac12: "\u00bd", frac14: "\u00bc", frac34: "\u00be",
  laquo: "\u00ab", raquo: "\u00bb", lsaquo: "\u2039", rsaquo: "\u203a", dagger: "\u2020", Dagger: "\u2021", permil: "\u2030",
  euro: "\u20ac", pound: "\u00a3", yen: "\u00a5", cent: "\u00a2", sect: "\u00a7", para: "\u00b6", micro: "\u00b5",
  larr: "\u2190", rarr: "\u2192", uarr: "\u2191", darr: "\u2193", harr: "\u2194",
  prime: "\u2032", Prime: "\u2033", ne: "\u2260", le: "\u2264", ge: "\u2265", asymp: "\u2248", infin: "\u221e", minus: "\u2212",
  shy: "", zwj: "", zwnj: "", lrm: "", rlm: "", check: "\u2713",
  aacute: "\u00e1", agrave: "\u00e0", acirc: "\u00e2", atilde: "\u00e3", auml: "\u00e4", aring: "\u00e5", aelig: "\u00e6",
  ccedil: "\u00e7", eacute: "\u00e9", egrave: "\u00e8", ecirc: "\u00ea", euml: "\u00eb", iacute: "\u00ed", igrave: "\u00ec",
  icirc: "\u00ee", iuml: "\u00ef", ntilde: "\u00f1", oacute: "\u00f3", ograve: "\u00f2", ocirc: "\u00f4", otilde: "\u00f5",
  ouml: "\u00f6", oslash: "\u00f8", oelig: "\u0153", uacute: "\u00fa", ugrave: "\u00f9", ucirc: "\u00fb", uuml: "\u00fc",
  yacute: "\u00fd", yuml: "\u00ff", szlig: "\u00df",
  Aacute: "\u00c1", Agrave: "\u00c0", Acirc: "\u00c2", Auml: "\u00c4", Aring: "\u00c5", AElig: "\u00c6",
  Ccedil: "\u00c7", Eacute: "\u00c9", Egrave: "\u00c8", Oacute: "\u00d3", Ouml: "\u00d6", Uacute: "\u00da", Uuml: "\u00dc", Ntilde: "\u00d1",
  alpha: "\u03b1", beta: "\u03b2", gamma: "\u03b3", delta: "\u03b4", pi: "\u03c0", mu: "\u03bc", Omega: "\u03a9",
};

const CP1252 = { 0x80: "\u20ac", 0x82: "\u201a", 0x83: "\u0192", 0x84: "\u201e", 0x85: "\u2026", 0x86: "\u2020", 0x87: "\u2021", 0x88: "\u02c6", 0x89: "\u2030", 0x8a: "\u0160", 0x8b: "\u2039", 0x8c: "\u0152", 0x8e: "\u017d", 0x91: "\u2018", 0x92: "\u2019", 0x93: "\u201c", 0x94: "\u201d", 0x95: "\u2022", 0x96: "\u2013", 0x97: "\u2014", 0x98: "\u02dc", 0x99: "\u2122", 0x9a: "\u0161", 0x9b: "\u203a", 0x9c: "\u0153", 0x9e: "\u017e", 0x9f: "\u0178" };

function codePoint(n) {
  if (n >= 0x80 && n <= 0x9f && CP1252[n]) return CP1252[n];
  if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return "";
  try { return String.fromCodePoint(n); } catch { return ""; }
}

export function decodeEntities(s) {
  let t = String(s ?? "");
  if (!t.includes("&")) return t;
  for (let pass = 0; pass < 2; pass++) {
    const before = t;
    t = t.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]{1,31});?/g, (m, e) => {
      if (e[0] === "#") {
        const hex = e[1] === "x" || e[1] === "X";
        return codePoint(parseInt(e.slice(hex ? 2 : 1), hex ? 16 : 10));
      }
      if (Object.prototype.hasOwnProperty.call(NAMED, e) && m.endsWith(";")) return NAMED[e];
      return m;
    });
    if (t === before || !/&(?:amp|#)/.test(t)) break;
  }
  return t;
}

export function cleanInline(s) {
  return decodeEntities(String(s ?? "").replace(/<[^>]*>/g, " "))
    .replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, "")
    .replace(/\s+/g, " ")
    .replace(/ ([,.;:!?])/g, "$1")
    .trim();
}

function normCharset(cs) {
  const c = String(cs || "").trim().toLowerCase().replace(/^["']|["']$/g, "");
  if (!c) return "";
  if (c === "utf8") return "utf-8";
  if (["latin1", "latin-1", "iso8859-1", "iso-8859-1", "windows-1252", "cp1252"].includes(c)) return "windows-1252";
  return c;
}

export function decodeBytes(buf, contentType = "") {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  let cs = normCharset((String(contentType).match(/charset\s*=\s*("[^"]+"|'[^']+'|[^;\s]+)/i) || [])[1]);
  if (!cs) {
    const head = b.subarray(0, 4096).toString("latin1");
    cs = normCharset((head.match(/<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i) || [])[1]
      || (head.match(/<\?xml[^>]+encoding\s*=\s*["']([\w.:-]+)/i) || [])[1]);
  }
  if (b[0] === 0xff && b[1] === 0xfe) cs = "utf-16le";
  if (b[0] === 0xfe && b[1] === 0xff) cs = "utf-16be";
  const tryDecode = (label) => { try { return new TextDecoder(label).decode(b); } catch { return null; } };
  if (cs && cs !== "utf-8") {
    const t = tryDecode(cs);
    if (t != null) return t;
  }
  let t = new TextDecoder("utf-8").decode(b);
  if (!cs && t.includes("\ufffd")) {
    const alt = tryDecode("windows-1252");
    if (alt != null) t = alt;
  }
  return t;
}

const TRACKING_PARAM = /^(utm_[a-z_]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|yclid|_hsenc|_hsmi|mkt_tok|ref_src|ref_url|spm|vero_id|oly_anon_id|oly_enc_id|wickedid|s_cid)$/i;

function b64urlDecode(s) {
  let b = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  while (b.length % 4) b += "=";
  try { return Buffer.from(b, "base64").toString("utf8"); } catch { return ""; }
}

export function stripTracking(href) {
  try {
    const p = new URL(href);
    const keys = [...p.searchParams.keys()].filter((k) => TRACKING_PARAM.test(k));
    if (!keys.length) return href;
    for (const k of keys) p.searchParams.delete(k);
    let out = p.href;
    if (!href.endsWith("/") && p.pathname === "/" && out.includes("/?")) out = out.replace("/?", "?");
    else if (!href.endsWith("/") && !href.includes("?") && out.endsWith("/") && p.pathname === "/") out = out.slice(0, -1);
    return out;
  } catch { return href; }
}

export function unwrapRedirectUrl(href, base = "https://example.invalid/") {
  let u = decodeEntities(String(href || "").trim());
  if (!u) return "";
  for (let depth = 0; depth < 3; depth++) {
    let p;
    try { p = new URL(u, base); } catch { return u; }
    const host = p.hostname.toLowerCase();
    let next = "";
    if (/(^|\.)duckduckgo\.com$/.test(host) && p.searchParams.has("uddg")) next = p.searchParams.get("uddg");
    else if (/(^|\.)bing\.com$/.test(host) && /^\/ck\/a/i.test(p.pathname)) {
      const q = p.searchParams.get("u") || "";
      next = b64urlDecode(q.startsWith("a1") ? q.slice(2) : q);
    } else if (/(^|\.)google\.[a-z.]+$/.test(host) && p.pathname === "/url") {
      next = p.searchParams.get("q") || p.searchParams.get("url") || "";
    } else if (/(^|\.)youtube\.com$/.test(host) && p.pathname === "/redirect") {
      next = p.searchParams.get("q") || "";
    } else if (/(^|\.)facebook\.com$/.test(host) && p.pathname === "/l.php") {
      next = p.searchParams.get("u") || "";
    }
    if (!next || !/^https?:\/\//i.test(next)) {
      // Keep the URL as given (no cosmetic normalization such as adding a trailing slash).
      u = depth === 0 ? decodeEntities(String(href || "").trim()) : u;
      const cleaned = stripTracking(u);
      return cleaned === u || cleaned.replace(/\?$/, "") === u ? cleaned : cleaned;
    }
    u = next;
  }
  return stripTracking(u);
}

export function canonicalUrlKey(href) {
  try {
    const p = new URL(unwrapRedirectUrl(href));
    const host = p.hostname.toLowerCase().replace(/^(www|m|mobile|amp)\./, "");
    let path = p.pathname.replace(/\/+$/, "") || "/";
    try { path = decodeURIComponent(path); } catch {}
    const q = [...p.searchParams.entries()].filter(([k]) => !TRACKING_PARAM.test(k)).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => k + "=" + v).join("&");
    return host + path.toLowerCase() + (q ? "?" + q : "");
  } catch { return String(href || "").toLowerCase(); }
}
// ---------------------------------------------------------------- HTML tree

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "textarea", "title", "noscript", "xmp", "iframe", "noembed", "noframes"]);
const AUTO_CLOSE = {
  p: new Set(["p", "div", "ul", "ol", "table", "section", "article", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "hr", "form", "header", "footer", "nav", "aside", "main", "figure"]),
  li: new Set(["li"]),
  dt: new Set(["dt", "dd"]),
  dd: new Set(["dt", "dd"]),
  td: new Set(["td", "th"]),
  th: new Set(["td", "th"]),
  tr: new Set(["tr"]),
  option: new Set(["option"]),
};

function parseAttrs(s) {
  const attrs = {};
  const re = /([^\s"'\>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m;
  while ((m = re.exec(s))) attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  return attrs;
}

export function parseHtml(html) {
  const root = { tag: "#document", attrs: {}, children: [], parent: null };
  let cur = root;
  const src = String(html || "");
  const re = /<!--[\s\S]*?(?:-->|$)|<![^>]*>|<\?[\s\S]*?\?>|<\/([a-zA-Z][^\s>]*)\s*>|<([a-zA-Z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^'">])*)\/?>|[^<]+|</g;
  let m;
  const pushText = (t) => { if (t) cur.children.push({ tag: "#text", text: t, parent: cur }); };
  while ((m = re.exec(src))) {
    const tok = m[0];
    if (tok[0] !== "<" || tok === "<") { pushText(tok); continue; }
    if (tok.startsWith("<!") || tok.startsWith("<?")) continue;
    if (m[1]) {
      const name = m[1].toLowerCase();
      let n = cur, found = null;
      while (n && n !== root) { if (n.tag === name) { found = n; break; } n = n.parent; }
      if (found) cur = found.parent;
      continue;
    }
    const name = m[2].toLowerCase();
    const attrs = parseAttrs(m[3] || "");
    while (cur !== root && AUTO_CLOSE[cur.tag]?.has(name)) cur = cur.parent;
    if (cur !== root && cur.tag === "p" && AUTO_CLOSE.p.has(name)) cur = cur.parent;
    const node = { tag: name, attrs, children: [], parent: cur };
    cur.children.push(node);
    if (RAW.has(name)) {
      const close = new RegExp("</" + name + "\\s*>", "ig");
      close.lastIndex = re.lastIndex;
      const c = close.exec(src);
      const end = c ? c.index : src.length;
      const raw = src.slice(re.lastIndex, end);
      if (name === "textarea" || name === "title") node.children.push({ tag: "#text", text: raw, parent: node });
      else node.raw = raw;
      re.lastIndex = c ? close.lastIndex : src.length;
      continue;
    }
    if (!VOID.has(name) && !/\/\s*>$/.test(tok)) cur = node;
  }
  return root;
}

export function walk(node, fn) {
  for (const c of node.children || []) { fn(c); if (c.children) walk(c, fn); }
}

export function textOf(node) {
  if (!node) return "";
  if (node.tag === "#text") return decodeEntities(node.text);
  if (node.tag === "script" || node.tag === "style") return "";
  return (node.children || []).map(textOf).join(node.tag === "br" ? " " : "");
}

function findAll(root, pred) {
  const out = [];
  walk(root, (n) => { if (n.tag !== "#text" && pred(n)) out.push(n); });
  return out;
}

function ancestors(n) { const a = []; for (let p = n.parent; p; p = p.parent) a.push(p); return a; }
function isInside(n, pred) { return ancestors(n).some((p) => p.tag !== "#text" && pred(p)); }

// ---------------------------------------------------------------- boilerplate removal

const DROP_TAGS = new Set(["script", "style", "noscript", "template", "svg", "canvas", "iframe", "object", "embed", "form", "button", "select", "textarea", "input", "dialog", "nav", "footer", "aside", "link", "meta", "head", "map", "audio", "video", "frame", "frameset"]);
const DROP_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary", "search", "dialog", "alertdialog", "menu", "menubar", "toolbar", "tablist"]);
const BOILER_ATTR = /(?:^|[\s_-])(?:cookie|cookies|consent|gdpr|ccpa|onetrust|truste|newsletter|social-share|share-buttons|sharing|sharedaddy|breadcrumb|breadcrumbs|advert|advertisement|ads|adsbygoogle|ad-slot|adslot|popup|modal|skip-link|skiplink|sr-only|visually-hidden|visuallyhidden|noprint|mw-editsection|mw-jump-link|navbox|vertical-navbox|sistersitebox|catlinks|mw-indicators|vector-toc|toc|sidebar|related-posts|related-articles|pagination|site-header|site-footer|masthead)(?:$|[\s_-])/i;

function isHidden(n) {
  const a = n.attrs || {};
  if ("hidden" in a) return true;
  if (String(a["aria-hidden"] || "").toLowerCase() === "true") return true;
  if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(a.style || "")) return true;
  return false;
}

function isBoiler(n) {
  if (DROP_TAGS.has(n.tag)) return true;
  const role = String(n.attrs?.role || "").toLowerCase();
  if (DROP_ROLES.has(role)) return true;
  if (isHidden(n)) return true;
  if (n.tag === "header" && !isInside(n, (p) => p.tag === "article")) return true;
  const idc = ((n.attrs?.id || "") + " " + (n.attrs?.class || "")).toLowerCase();
  if (idc.trim() && BOILER_ATTR.test(idc)) {
    if (n.tag === "main" || n.tag === "article" || n.tag === "body" || /\bmw-parser-output\b|\bmarkdown-body\b/.test(idc)) return false;
    return true;
  }
  if (n.tag === "sup" && /\breference\b/.test(n.attrs?.class || "")) return true;
  return false;
}

function prune(node) {
  node.children = (node.children || []).filter((c) => {
    if (c.tag === "#text") return true;
    // Some sites wrap their entire article in a single form.
    if (c.tag === "form" && !isHidden(c)) {
      const content = findAll(c, (n) => n.tag === "article" || n.tag === "main" || String(n.attrs?.role || "") === "main");
      const paras = findAll(c, (n) => n.tag === "p").filter((n) => textOf(n).trim().length > 80);
      return content.length > 0 || paras.length >= 2;
    }
    if (!isBoiler(c)) return true;
    // Layout wrappers can carry classes such as "has-sidebar" around the actual article.
    if (!DROP_TAGS.has(c.tag) && !DROP_ROLES.has(String(c.attrs?.role || "").toLowerCase()) && !isHidden(c)
        && /(?:^|\s)(?:has-sidebar|with-sidebar|no-sidebar)(?:$|\s)/.test(String(c.attrs?.class || ""))) return true;
    return false;
  });
  for (const c of node.children) if (c.tag !== "#text") prune(c);
}

// ---------------------------------------------------------------- main content selection

function scoreNode(n) {
  const text = textOf(n).replace(/\s+/g, " ").trim();
  if (text.length < 140) return -1;
  let linkLen = 0;
  walk(n, (c) => { if (c.tag === "a") linkLen += textOf(c).trim().length; });
  const density = linkLen / Math.max(1, text.length);
  let paras = 0, pLen = 0;
  walk(n, (c) => { if (c.tag === "p" || c.tag === "pre" || /^h[1-6]$/.test(c.tag)) { const l = textOf(c).trim().length; if (l > 40 || c.tag !== "p") paras++; pLen += l; } });
  let s = text.length * (1 - Math.min(0.9, density)) + pLen * 0.5 + paras * 20;
  const idc = ((n.attrs?.id || "") + " " + (n.attrs?.class || "")).toLowerCase();
  if (/\b(comment|comments|sidebar|footer|nav|menu|widget)\b/.test(idc)) s *= 0.4;
  if (/\b(article|post|content|entry|story|markdown|mw-parser-output|readme)\b/.test(idc)) s *= 1.2;
  return s;
}

function pickMain(root) {
  const body = findAll(root, (n) => n.tag === "body")[0] || root;
  const preferred = [
    (n) => /\bmw-parser-output\b/.test(n.attrs?.class || ""),
    (n) => /\bmarkdown-body\b/.test(n.attrs?.class || ""),
  ];
  for (const pred of preferred) {
    const hit = findAll(body, pred).sort((a, b) => textOf(b).length - textOf(a).length)[0];
    if (hit && textOf(hit).trim().length > 140) return hit;
  }
  const bodyLen = textOf(body).replace(/\s+/g, " ").trim().length;
  let best = body, bestScore = scoreNode(body);
  const candidates = findAll(body, (n) => n.tag === "article" || n.tag === "main" || String(n.attrs?.role || "") === "main" || /^(?:div|section)$/.test(n.tag));
  for (const c of candidates) {
    let s = scoreNode(c);
    if (s < 0) continue;
    if (c.tag === "article" || c.tag === "main") s *= 1.15;
    const len = textOf(c).replace(/\s+/g, " ").trim().length;
    if (len < bodyLen * 0.15 && len < 600) continue;
    // Prefer the candidate when it scores better, or when it is an article/main holding most of the body's text score.
    if (s > bestScore * 1.02) { best = c; bestScore = s; }
  }
  return best;
}
// ---------------------------------------------------------------- Markdown rendering

const BLOCK = new Set(["address", "article", "blockquote", "dd", "div", "dl", "dt", "fieldset", "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "li", "main", "ol", "p", "pre", "section", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul", "details", "summary", "center", "hgroup"]);

function resolveHref(href, base) {
  const h = decodeEntities(String(href || "").trim());
  if (!h || h.startsWith("#") || /^(javascript|mailto|tel|data):/i.test(h)) return "";
  try { const u = new URL(h, base); if (!/^https?:$/.test(u.protocol)) return ""; return unwrapRedirectUrl(u.href); } catch { return ""; }
}

function renderInline(node, base, ctx) {
  let out = "";
  for (const c of node.children || []) {
    if (c.tag === "#text") { out += decodeEntities(c.text).replace(/\s+/g, " "); continue; }
    if (c.tag === "br") { out += "\n"; continue; }
    if (c.tag === "img") {
      if (ctx.inLink) continue; // the link text already describes it
      const alt = cleanInline(c.attrs?.alt || "");
      if (alt && alt.length > 2 && !/^(image|photo|icon|logo)$/i.test(alt)) out += "[image: " + alt + "]";
      continue;
    }
    if (c.tag === "code" || c.tag === "kbd" || c.tag === "samp") {
      const t = textOf(c).replace(/\s+/g, " ").trim();
      if (t) out += "`" + t + "`";
      continue;
    }
    if (BLOCK.has(c.tag)) {
      if (ctx.inLink) { const t = renderBlock(c, base, ctx).replace(/^#+ /gm, "").replace(/^- /gm, "").replace(/\s+/g, " ").trim(); if (t) out += " " + t + " "; continue; }
      out += "\n" + renderBlock(c, base, ctx) + "\n"; continue;
    }
    if (c.tag === "a") {
      const label = renderInline(c, base, { ...ctx, inLink: true }).replace(/\s+/g, " ").trim();
      const href = resolveHref(c.attrs?.href, base);
      if (!label) continue;
      if (ctx.links && href && label.length > 1 && ctx.links.length < 60 && !ctx.links.some((l) => l.url === href)) ctx.links.push({ label: label.slice(0, 100), url: href });
      if (href && ctx.keepLinks !== false && label.length >= 3 && !/^https?:\/\//i.test(label) && href.length < 160 && !ctx.inHeading) out += "[" + label + "](" + href + ")";
      else out += label;
      continue;
    }
    out += renderInline(c, base, ctx);
  }
  return out;
}

function tidyInline(s) {
  return s.replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, "").replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{2,}/g, "\n").replace(/ ([,.;:!?])/g, "$1").trim();
}

function renderList(node, base, ctx, depth) {
  const ordered = node.tag === "ol";
  let i = parseInt(node.attrs?.start, 10) || 1;
  const lines = [];
  for (const li of node.children || []) {
    if (li.tag !== "li") {
      if (li.tag === "ul" || li.tag === "ol") lines.push(renderList(li, base, ctx, depth + 1));
      continue;
    }
    const marker = ordered ? `${i++}. ` : "- ";
    const parts = [];
    const nested = [];
    for (const c of li.children || []) {
      if (c.tag === "ul" || c.tag === "ol") nested.push(renderList(c, base, ctx, depth + 1));
      else parts.push(c);
    }
    const text = tidyInline(renderInline({ children: parts }, base, ctx)).replace(/\n/g, " ");
    const indent = "  ".repeat(depth);
    if (text) lines.push(indent + marker + text);
    for (const n of nested) if (n) lines.push(n);
  }
  return lines.join("\n");
}

function renderTable(node, base, ctx) {
  const rows = [];
  const collect = (n) => { for (const c of n.children || []) { if (c.tag === "tr") rows.push(c); else if (/^(thead|tbody|tfoot)$/.test(c.tag)) collect(c); } };
  collect(node);
  const grid = rows.map((tr) => (tr.children || []).filter((c) => c.tag === "td" || c.tag === "th").map((c) => tidyInline(renderInline(c, base, { ...ctx, keepLinks: false })).replace(/\n/g, " ").replace(/\|/g, "\\|")));
  const useful = grid.filter((r) => r.some((c) => c));
  if (!useful.length) return "";
  const cols = Math.max(...useful.map((r) => r.length));
  if (cols <= 1) return useful.map((r) => r.join(" ")).join("\n");
  if (useful.length > 80) return useful.map((r) => r.filter(Boolean).join(" | ")).join("\n");
  const pad = (r) => { const x = r.slice(); while (x.length < cols) x.push(""); return "| " + x.join(" | ") + " |"; };
  const lines = [];
  const headIsTh = (rows[0]?.children || []).some((c) => c.tag === "th");
  if (headIsTh) { lines.push(pad(useful[0])); lines.push("| " + Array(cols).fill("---").join(" | ") + " |"); useful.slice(1).forEach((r) => lines.push(pad(r))); }
  else { lines.push("| " + Array(cols).fill(" ").join(" | ") + " |"); lines.push("| " + Array(cols).fill("---").join(" | ") + " |"); useful.forEach((r) => lines.push(pad(r))); }
  return lines.join("\n");
}

function renderBlock(node, base, ctx) {
  const t = node.tag;
  if (/^h[1-6]$/.test(t)) {
    const text = tidyInline(renderInline(node, base, { ...ctx, inHeading: true })).replace(/\n/g, " ");
    return text ? "#".repeat(Number(t[1])) + " " + text : "";
  }
  if (t === "pre") {
    const code = (node.children || []).map(function raw(c) { return c.tag === "#text" ? decodeEntities(c.text) : c.tag === "br" ? "\n" : (c.children || []).map(raw).join(""); }).join("").replace(/\t/g, "  ").replace(/\n{3,}/g, "\n\n").replace(/^\n+|\n+$/g, "");
    return code.trim() ? "```\n" + code + "\n```" : "";
  }
  if (t === "ul" || t === "ol") return renderList(node, base, ctx, 0);
  if (t === "table") return renderTable(node, base, ctx);
  if (t === "hr") return "";
  if (t === "blockquote") {
    const inner = renderChildren(node, base, ctx);
    return inner ? inner.split("\n").map((l) => (l ? "> " + l : ">")).join("\n") : "";
  }
  if (t === "dl") {
    const lines = [];
    for (const c of node.children || []) {
      if (c.tag === "dt") { const x = tidyInline(renderInline(c, base, ctx)); if (x) lines.push("**" + x + "**"); }
      else if (c.tag === "dd") { const x = tidyInline(renderInline(c, base, ctx)); if (x) lines.push(": " + x); }
      else if (c.tag !== "#text") { const x = renderBlock(c, base, ctx); if (x) lines.push(x); }
    }
    return lines.join("\n");
  }
  return renderChildren(node, base, ctx);
}

function renderChildren(node, base, ctx) {
  const out = [];
  let inline = [];
  const flush = () => {
    if (!inline.length) return;
    const t = tidyInline(renderInline({ children: inline }, base, ctx));
    if (t) out.push(t);
    inline = [];
  };
  for (const c of node.children || []) {
    if (c.tag !== "#text" && BLOCK.has(c.tag)) {
      flush();
      const b = renderBlock(c, base, ctx);
      if (b) out.push(b);
    } else inline.push(c);
  }
  flush();
  return out.join("\n\n");
}

function dedupeLines(md) {
  const lines = md.split("\n");
  const out = [];
  const seenShort = new Map();
  let fence = "";
  for (const l of lines) {
    const k = l.trim();
    const fm = k.match(/^(`{3,}|~{3,})/);
    if (fence) {
      out.push(l);
      if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length && k === fm[1]) fence = "";
      continue;
    }
    if (fm) {
      fence = fm[1];
      out.push(l);
      continue;
    }
    if (k && out.length && out[out.length - 1].trim() === k && k.length < 200) continue;
    const table = k.startsWith("|") && k.endsWith("|");
    if (k && k.length <= 48 && !/^#/.test(k) && !table) {
      const n = (seenShort.get(k) || 0) + 1;
      seenShort.set(k, n);
      if (n > 2) continue;
    }
    out.push(l.replace(/[ \t]+$/g, ""));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function pageTitle(root) {
  const t = findAll(root, (n) => n.tag === "title")[0];
  const title = cleanInline(t ? (t.children || []).map((c) => c.text || "").join("") : "");
  if (title) return title;
  const og = findAll(root, (n) => n.tag === "meta" && /^(og:title|twitter:title)$/i.test(n.attrs?.property || n.attrs?.name || ""))[0];
  return cleanInline(og?.attrs?.content || "");
}

export function extractReadable(html, pageUrl) {
  const root = parseHtml(html);
  const title = pageTitle(root);
  const bodyNode = findAll(root, (n) => n.tag === "body")[0] || root;
  const bodyText = textOf(bodyNode).replace(/\s+/g, " ").trim();
  const scripts = findAll(root, (n) => n.tag === "script").length;
  const main = pickMain(root);
  prune(main);
  const ctx = { links: [] };
  const md = dedupeLines(renderChildren(main, pageUrl, ctx));
  const plainLen = md.replace(/\]\([^)]*\)/g, "]").replace(/[#*`>|\-]/g, "").trim().length;
  return { title, markdown: md, links: ctx.links, bodyTextLen: bodyText.length, mainTextLen: plainLen, scripts, root, mainTag: main.tag };
}

// ---------------------------------------------------------------- page problem detection

export function detectPageProblem({ status = 200, html = "", extracted = null, url = "" } = {}) {
  const s = String(html || "").slice(0, 80000);
  const title = cleanInline((s.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "");
  const textLen = extracted ? extracted.mainTextLen : cleanInline(s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")).length;
  const low = (title + " " + s.replace(/<[^>]+>/g, " ")).toLowerCase();
  const challengeTitle = /^(just a moment|attention required|access denied|robot check|are you a robot|security check|403 forbidden|429 too many|too many requests|wikimedia error|error 1020)/i.test(title);
  const challengeBody = /cf-browser-verification|challenge-platform|cf_chl_|captcha-delivery|px-captcha|hcaptcha\.com\/captcha|verify (that )?you are (a )?human|unusual traffic from your|bots use duckduckgo|enable javascript and cookies to continue|checking your browser before|sorry, you have been blocked|please complete the security check/i.test(s);
  const where = url ? " " + url : " this URL";
  if (challengeTitle || (challengeBody && textLen < 1500) || ((status === 403 || status === 429 || status === 503 || status === 202) && (challengeBody || challengeTitle || textLen < 600))) {
    return { kind: "challenge", message: `Could not read${where}: the site returned a bot-check / anti-automation page${status && status !== 200 ? ` (HTTP ${status})` : ""} instead of the content. Try another result from web_search, or a different URL with the same information.` };
  }
  if (status === 401 || status === 407) {
    return { kind: "login", message: `Could not read${where}: the page requires signing in (HTTP ${status}). Try a public source instead.` };
  }
  if (status >= 400) {
    return { kind: "http", message: `Could not read${where}: the server answered HTTP ${status}${title ? ` (${title})` : ""}.` };
  }
  const pwField = /<input[^>]+type=["']?password/i.test(s);
  if (pwField && textLen < 600 && /(sign in|log in|login)/i.test(low)) {
    return { kind: "login", message: `Could not read${where}: the page is a login / sign-in wall with no readable content. Try a public source instead.` };
  }
  if (extracted && textLen < 200) {
    const jsShell = /<div[^>]+id=["']?(root|app|__next|__nuxt|___gatsby)["']?[^>]*>\s*<\/div>/i.test(s) || extracted.scripts >= 3 || /enable javascript|requires javascript|javascript is (disabled|required)|you need to enable javascript/i.test(low);
    if (jsShell) return { kind: "js", message: `Could not read${where}: the page has almost no readable text in its HTML${title ? ` (title: "${title}")` : ""}. It looks like it is rendered by JavaScript in a browser, which web_browse cannot run. Try another source, or use web_search for the same information.` };
    if (textLen < 40) return { kind: "empty", message: `Could not read${where}: the page contains almost no readable text${title ? ` (title: "${title}")` : ""}.` };
  }
  return null;
}

// ---------------------------------------------------------------- paging

export function splitPages(text, budget) {
  const src = String(text || "").trim();
  if (src.length <= budget) return [src];
  const pages = [];
  let rest = src;
  while (rest.length > budget) {
    const win = rest.slice(0, budget);
    let cut = -1;
    const para = win.lastIndexOf("\n\n");
    if (para >= budget * 0.5) cut = para;
    if (cut < 0) {
      const nl = win.lastIndexOf("\n");
      if (nl >= budget * 0.6) cut = nl;
    }
    if (cut < 0) {
      const ms = [...win.matchAll(/[.!?]["')\]]?\s+/g)].pop();
      if (ms && ms.index >= budget * 0.5) cut = ms.index + ms[0].length;
    }
    if (cut < 0) {
      const sp = win.lastIndexOf(" ");
      cut = sp >= budget * 0.5 ? sp : budget;
    }
    pages.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) pages.push(rest);
  return pages;
}

export function pageSlice(text, { page = 1, budget = 6000, tool = "web_browse" } = {}) {
  const pages = splitPages(text, budget);
  const requested = Math.max(1, parseInt(page, 10) || 1);
  if (requested > pages.length) {
    return { text: "[There is no page " + requested + ". This document has " + pages.length + " page" + (pages.length === 1 ? "" : "s") + ". Call " + tool + " with page: 1 to start over.]", page: requested, pages: pages.length };
  }
  const n = requested;
  let note = "";
  if (pages.length > 1) {
    note = `\n\n[Page ${n} of ${pages.length}.` + (n < pages.length ? ` To read more, call ${tool} again with the same url and page: ${n + 1}.` : " This is the last page.") + "]";
  }
  return { text: pages[n - 1] + note, page: n, pages: pages.length };
}

// ---------------------------------------------------------------- PDF

function pdfLiteral(s) {
  return s.replace(/\\(\d{1,3}|[\s\S])/g, (m, c) => {
    if (/^\d+$/.test(c)) return String.fromCharCode(parseInt(c, 8));
    return { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "\n": "", "\r": "" }[c] ?? c;
  });
}

function pdfDecodeString(raw) {
  if (raw.startsWith("\xfe\xff")) {
    let o = "";
    for (let i = 2; i + 1 < raw.length; i += 2) o += String.fromCharCode((raw.charCodeAt(i) << 8) | raw.charCodeAt(i + 1));
    return o;
  }
  return raw;
}

export function extractPdfText(buf) {
  try {
    const mapped = extractPdfTextMapped(buf);
    if (mapped.text) return { text: mapped.text, title: cleanInline(mapped.title) };
  } catch { /* fall back to scanning individual streams */ }
  return extractPdfTextLegacy(buf);
}

function extractPdfTextLegacy(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const latin = b.toString("latin1");
  const chunks = [];
  const re = /stream\r?\n/g;
  let m;
  let total = 0;
  while ((m = re.exec(latin)) && chunks.length < 400 && total < 8e6) {
    const start = m.index + m[0].length;
    const end = latin.indexOf("endstream", start);
    if (end < 0) break;
    const dictStart = latin.lastIndexOf("<<", m.index);
    const dict = dictStart >= 0 ? latin.slice(dictStart, m.index) : "";
    re.lastIndex = end + 9;
    if (/\/Subtype\s*\/Image/.test(dict)) continue;
    let data = b.subarray(start, end);
    if (/\/FlateDecode/.test(dict)) {
      try { data = zlib.inflateSync(data); } catch { try { data = zlib.inflateRawSync(data); } catch { continue; } }
    } else if (/\/Filter/.test(dict)) continue;
    const s = data.toString("latin1");
    if (!/\bBT\b/.test(s) || !/(Tj|TJ)\b/.test(s)) continue;
    total += s.length;
    let out = "";
    const tok = /\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]*>|\b(?:T\*|Td|TD|ET)\b/g;
    let t;
    let pending = [];
    const flush = () => { if (pending.length) { out += pending.join(""); pending = []; } };
    while ((t = tok.exec(s))) {
      const k = t[0];
      if (k.startsWith("(")) pending.push(pdfDecodeString(pdfLiteral(k.slice(1, -1))));
      else if (k.startsWith("<")) {
        const hex = k.slice(1, -1).replace(/\s+/g, "");
        let str = "";
        if (/^feff/i.test(hex)) { for (let i = 4; i + 3 < hex.length; i += 4) str += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16)); }
        else for (let i = 0; i + 1 < hex.length; i += 2) str += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
        pending.push(str);
      } else { flush(); out += "\n"; }
    }
    flush();
    chunks.push(out);
  }
  let text = chunks.join("\n");
  const bad = (text.match(/[\u0000-\u0008\u000e-\u001f\ufffd]/g) || []).length;
  const printable = (text.match(/[A-Za-z0-9]/g) || []).length;
  // Common ligatures that some PDF fonts encode as Latin-1 bytes.
  text = text.replace(/\u00de(?=[a-z])/g, "fi").replace(/\ufb01/g, "fi").replace(/\ufb02/g, "fl").replace(/\ufb00/g, "ff");
  text = text.replace(/[\u0000-\u0008\u000e-\u001f]/g, "").split("\n").map((l) => l.replace(/[ \t]+/g, " ").trim()).filter(Boolean).join("\n");
  const info = { title: cleanInline(pdfLiteral((latin.match(/\/Title\s*\(((?:\\.|[^\\)])*)\)/) || [])[1] || "")) };
  if (!printable || bad > printable * 0.2) return { text: "", ...info };
  return { text, ...info };
}

// ---------------------------------------------------------------- JSON

export function summarizeJson(text) {
  let j;
  try { j = JSON.parse(text); } catch { return null; }
  const pruneVal = (v, depth) => {
    if (Array.isArray(v)) {
      const a = v.slice(0, 40).map((x) => pruneVal(x, depth + 1));
      if (v.length > 40) a.push(`… ${v.length - 40} more items`);
      return a;
    }
    if (v && typeof v === "object") {
      const o = {};
      for (const [k, val] of Object.entries(v)) {
        if (val == null || val === "") continue;
        if (typeof val === "string" && /^https?:\/\/api\./i.test(val) && /_url$/.test(k)) continue;
        if (/^(node_id|gravatar_id|avatar_url)$/.test(k)) continue;
        o[k] = depth > 6 ? (typeof val === "object" ? "[…]" : val) : pruneVal(val, depth + 1);
      }
      return o;
    }
    if (typeof v === "string" && v.length > 1500) return v.slice(0, 1500) + "…";
    return v;
  };
  return JSON.stringify(pruneVal(j, 0), null, 1);
}

// ---------------------------------------------------------------- search results

const STOP = new Set(["the", "a", "an", "of", "to", "in", "on", "for", "and", "or", "is", "are", "how", "what", "latest", "with", "by", "at", "from", "best", "www", "com"]);

export function queryTerms(q) {
  return [...new Set((String(q || "").toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}.+-]*/gu) || []).map((w) => w.replace(/^[.+-]+|[.+-]+$/g, "")).filter((w) => w.length >= 2 && !STOP.has(w) && !/^(site|filetype):?/.test(w)))];
}

function termHit(hay, term) {
  if (hay.includes(term)) return true;
  if (term.length > 4 && term.endsWith("s") && hay.includes(term.slice(0, -1))) return true;
  // Brand/compound variants: "Comfy" for the query "ComfyUI", "installing" for "install".
  if (term.length >= 6) {
    const words = hay.match(/[\p{L}\p{N}]+/gu) || [];
    const stem = term.slice(0, Math.max(4, term.length - 3));
    if (words.some((w) => w.length >= 4 && (term.startsWith(w) || w.startsWith(stem)))) return true;
  }
  return false;
}

export function cleanSearchResults(items, query, { maxResults = 6 } = {}) {
  const out = [];
  const seen = new Set();
  const seenTitles = new Set();
  const terms = queryTerms(query);
  for (const r of items || []) {
    let url = unwrapRedirectUrl(r.url || "");
    if (!/^https?:\/\//i.test(url)) continue;
    if (/(^|\/\/)([^/]*\.)?(duckduckgo\.com\/y\.js|bing\.com\/(aclick|ck\/a)|googleadservices)/i.test(url)) continue;
    let title = cleanInline(r.title || "").replace(/\s*[|\-–—]\s*$/, "");
    title = title.replace(/\(\s+/g, "(").replace(/\s+\)/g, ")");
    if (title.length > 200) title = title.slice(0, 200).replace(/\s+\S*$/, "") + "…";
    let snippet = cleanInline(r.snippet || "").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")")
      .replace(/^(?:\d[\d,.]*[KM]?\s+(?:Favourites|Favorites|Comments?|Views?)\s*)+/i, "").trim();
    if (snippet.toLowerCase().startsWith(title.toLowerCase())) {
      const rest = snippet.slice(title.length).replace(/^[\s.:…|\-–—]+/, "").trim();
      if (rest.length < 40) snippet = "";
    }
    if (!title || /^[-–—|\s]*$/.test(title)) continue;
    if (/^(just a moment|attention required|access denied)/i.test(title)) continue;
    const key = canonicalUrlKey(url);
    const tkey = title.toLowerCase();
    if (seen.has(key) || seenTitles.has(tkey)) continue;
    seen.add(key);
    seenTitles.add(tkey);
    if (snippet.length > 320) {
      const cut = snippet.slice(0, 320);
      const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf(" "));
      snippet = cut.slice(0, end > 160 ? end : 320).trim() + "…";
    }
    let hay = (title + " " + snippet + " " + url).toLowerCase();
    try { hay += " " + decodeURIComponent(url).toLowerCase(); } catch {}
    const hits = terms.filter((t) => termHit(hay, t)).length;
    out.push({ title, url, snippet, hits });
  }
  if (!terms.length) return out.slice(0, maxResults).map(({ hits, ...r }) => r);
  const relevant = out.filter((r) => r.hits > 0);
  const pool = relevant.length ? relevant : [];
  // Stable sort by relevance, keeping the engine order for ties.
  const ranked = pool.map((r, i) => [r, i]).sort((a, b) => (b[0].hits - a[0].hits) || (a[1] - b[1])).map(([r]) => r);
  return ranked.slice(0, maxResults).map(({ hits, ...r }) => r);
}

export function formatSearchResults(items) {
  return items.map((r, i) => `${i + 1}. **${r.title}**\n   ${r.url}${r.snippet ? "\n   " + r.snippet : ""}`).join("\n\n");
}


const GENERIC_SEARCH_TERMS = new Set([
  "top", "good", "great", "better", "which", "who", "whom", "why", "when", "where", "can", "could",
  "should", "would", "will", "do", "does", "did", "me", "my", "we", "our", "you", "your", "it", "its",
  "this", "that", "these", "those", "be", "please", "find", "show", "tell", "about", "recommend",
  "recommended", "recommendation", "recommendations", "new", "current", "list",
]);
const SEARCH_ALIASES = new Map([
  ["moe", ["mixture of experts", "mixture-of-experts"]],
  ["llm", ["large language model", "large language models"]],
  ["llms", ["large language model", "large language models"]],
]);

export function searchKeyTerms(query) {
  const all = queryTerms(query);
  let key = all.filter((t) => !GENERIC_SEARCH_TERMS.has(t));
  const withoutYears = key.filter((t) => !/^(?:19|20)\d{2}$/.test(t));
  if (withoutYears.length >= 2) key = withoutYears;
  const seen = new Set();
  key = key.filter((t) => {
    const k = t.length > 3 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return key.length ? key : all;
}

function searchKeyHit(hay, words, term) {
  if ((SEARCH_ALIASES.get(term) || []).some((a) => hay.includes(a))) return true;
  if (/^[\p{L}\p{N}]+$/u.test(term) && term.length <= 4) {
    return words.some((w) => w === term || w === term + "s" || (term.endsWith("s") && w === term.slice(0, -1)));
  }
  if (hay.includes(term)) return true;
  if (term.length > 4 && term.endsWith("s") && hay.includes(term.slice(0, -1))) return true;
  if (term.length >= 6) {
    const stem = term.slice(0, Math.max(4, term.length - 3));
    if (words.some((w) => w.length >= 4 && (term.startsWith(w) || w.startsWith(stem)))) return true;
  }
  const quantity = term.match(/^(\d+)(gb|tb|mb|kb)$/);
  return !!quantity && hay.includes(quantity[1] + " " + quantity[2]);
}

// Judge each provider's answer: matching only a generic first word is not a useful search.
export function filterRelevantSearchResults(items, query, { maxResults = 6 } = {}) {
  const cleaned = cleanSearchResults(items, query, { maxResults: Math.max(30, maxResults) });
  const keys = searchKeyTerms(query);
  if (!keys.length || !cleaned.length) return { items: cleaned.slice(0, maxResults), weak: false };
  const required = keys.length <= 2 ? 1 : Math.min(4, Math.max(2, Math.ceil(keys.length * 0.25)));
  const relevant = cleaned.filter((r) => {
    let hay = (r.title + " " + r.snippet + " " + r.url).toLowerCase();
    try { hay += " " + decodeURIComponent(r.url).toLowerCase(); } catch {}
    hay = hay.replace(/https?:\/\//g, " ").replace(/www\./g, " ");
    const words = hay.match(/[\p{L}\p{N}]+/gu) || [];
    return keys.filter((t) => searchKeyHit(hay, words, t)).length >= required;
  });
  // Compare against all results the provider returned: cleanSearchResults already dropped
  // those that share no query word at all.
  const total = new Set((items || []).filter((r) => r && r.title && /^https?:\/\//i.test(unwrapRedirectUrl(r.url || ""))).map((r) => canonicalUrlKey(unwrapRedirectUrl(r.url)))).size;
  const count = Math.max(total, cleaned.length);
  const weak = relevant.length > 0 && count >= 4 && relevant.length / count < 0.25;
  return { items: relevant.slice(0, maxResults), weak };
}
