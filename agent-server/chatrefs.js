// Chat mode web search, web browsing, image search, and per-chat reference image store (v2.1.0).
// - Zero API keys required (DuckDuckGo + Wikimedia Commons fallback, or custom SearXNG endpoint).
// - Slow-internet friendly: compressed JPEG thumbnails (<=320px) and prompt-sized images (<=1024px).
// - Privacy Lock compliant: when vault.active() is true, image bytes are sealed with vault.sealBuffer()
//   and NEVER written to disk in plaintext (no plaintext originals, no plaintext thumbnails).
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import {
  decodeBytes, stripTracking, extractReadable, detectPageProblem, pageSlice, extractPdfText, summarizeJson, cleanInline, unwrapRedirectUrl, canonicalUrlKey,
} from "./webclean.js";
import { htmlToText } from "./tools.js";
import { makePreview } from "./previews.js";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_REFS_PER_CHAT = 30;
const THUMB_MAX = 320;
const THUMB_QUALITY = 68;
const PROMPT_IMG_MAX = 1024;
const PROMPT_IMG_QUALITY = 80;

export function sniffImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return "image/png";
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) return "image/gif";
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return "image/webp";
  return null;
}

function extForMime(mime) {
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  if (mime === "image/gif") return "gif";
  return "jpg";
}

function isPrivateIp(ip) {
  const fam = net.isIP(ip);
  if (fam === 4) {
    const p = ip.split(".").map(Number);
    if (p[0] === 10 || p[0] === 127 || p[0] === 0) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    return false;
  }
  if (fam === 6) {
    const low = ip.toLowerCase();
    if (low === "::1" || low === "::" || low.startsWith("fc") || low.startsWith("fd") || low.startsWith("fe80:") || low.startsWith("::ffff:127.") || low.startsWith("::ffff:10.") || low.startsWith("::ffff:192.168.")) return true;
    return false;
  }
  return false;
}

export function isPrivateHost(hostname) {
  const h = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (net.isIP(h)) return isPrivateIp(h);
  return false;
}

export function validatePublicUrl(rawUrl, { allowPrivate = false } = {}) {
  let u;
  try { u = new URL(String(rawUrl || "").trim()); }
  catch { throw new Error(`Invalid URL: "${String(rawUrl || "").slice(0, 120)}"`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`Only http and https URLs are allowed (got ${u.protocol})`);
  }
  if (!allowPrivate && isPrivateHost(u.hostname)) {
    throw new Error(`Refused to fetch private or local address (${u.hostname})`);
  }
  return u;
}

function decodeEntities(s) {
  return String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)));
}

function pickAttr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = tag.match(re);
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? "").trim() : "";
}

function pickBestSrcset(srcset) {
  const parts = String(srcset || "").split(",").map((s) => s.trim()).filter(Boolean);
  let bestUrl = "", bestScore = -1;
  for (const part of parts) {
    const toks = part.split(/\s+/);
    const url = toks[0];
    if (!url) continue;
    let sc = 1;
    const desc = toks[1] || "";
    if (/^\d+w$/i.test(desc)) sc = parseInt(desc, 10);
    else if (/^[\d.]+x$/i.test(desc)) sc = parseFloat(desc) * 1000;
    if (sc >= bestScore) { bestScore = sc; bestUrl = url; }
  }
  return bestUrl;
}

function isSkippableImgUrl(u) {
  const low = u.toLowerCase();
  if (!/^https?:\/\//i.test(low)) return true;
  if (/\.svg(?:$|[?#])/i.test(low)) return true;
  if (/(?:spacer|pixel|beacon|tracking|blank|1x1|favicon|sprite)\.(?:gif|png|jpg|jpeg|webp)/i.test(low)) return true;
  if (/placeholder|github\.githubassets\.com\/assets\//i.test(low)) return true;
  return false;
}

// Extract title, readable text, links, and notable image URLs from an HTML page.
export function extractPageContent(html, pageUrl, { maxChars = 12000, maxImages = 12, maxLinks = 15 } = {}) {
  const src = String(html || "");
  const titleM = src.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleM ? decodeEntities(titleM[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : "";

  const images = [];
  const seenImg = new Set();
  const addImg = (rawUrl, alt = "", width = null, height = null) => {
    if (!rawUrl || images.length >= maxImages) return;
    let resolved;
    try { resolved = new URL(rawUrl, pageUrl).href; } catch { return; }
    if (isSkippableImgUrl(resolved) || seenImg.has(resolved)) return;
    if ((width && width < 48) || (height && height < 48)) return;
    seenImg.add(resolved);
    images.push({
      url: resolved,
      alt: String(alt || "").replace(/\s+/g, " ").trim().slice(0, 140),
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
    });
  };

  // OpenGraph / Twitter hero images first
  const metaRe = /<meta\b[^>]*>/gi;
  let m;
  while ((m = metaRe.exec(src))) {
    const tag = m[0];
    const prop = (pickAttr(tag, "property") || pickAttr(tag, "name")).toLowerCase();
    if (prop === "og:image" || prop === "og:image:secure_url" || prop === "twitter:image" || prop === "twitter:image:src") {
      addImg(pickAttr(tag, "content"), title || "Page hero image");
    }
  }

  // <img> tags
  const imgRe = /<img\b[^>]*>/gi;
  while ((m = imgRe.exec(src)) && images.length < maxImages) {
    const tag = m[0];
    const raw = pickAttr(tag, "data-original") || pickAttr(tag, "data-src") || pickBestSrcset(pickAttr(tag, "srcset")) || pickAttr(tag, "src");
    if (!raw) continue;
    const alt = pickAttr(tag, "alt") || pickAttr(tag, "title");
    const w = parseInt(pickAttr(tag, "width"), 10) || null;
    const h = parseInt(pickAttr(tag, "height"), 10) || null;
    addImg(raw, alt, w, h);
  }

  // Links
  const links = [];
  const seenLinks = new Set();
  const aRe = /<a\b[^>]*href\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = aRe.exec(src)) && links.length < maxLinks) {
    const href = decodeEntities(m[1] || m[2] || "").trim();
    const label = decodeEntities(m[3].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim().slice(0, 100);
    if (!href || !label || href.startsWith("#") || /^javascript:/i.test(href)) continue;
    try {
      const resolved = new URL(href, pageUrl).href;
      if (!/^https?:\/\//i.test(resolved) || seenLinks.has(resolved)) continue;
      seenLinks.add(resolved);
      links.push({ label, url: resolved });
    } catch {}
  }

  let text = htmlToText(src);
  if (text.length > maxChars) {
    const half = Math.floor(maxChars / 2);
    text = text.slice(0, half) + `\n…[${text.length - maxChars} chars truncated]…\n` + text.slice(-half);
  }
  return { title, text, images, links };
}

async function readBodyCapped(res, maxBytes) {
  if (!res.body?.getReader) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(`Response exceeded ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch {}
      throw new Error(`Response exceeded ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks, total);
}

const BROWSE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const BROWSE_UA_FALLBACK = "LMStudioWeb/2.4 (rig helper web_browse; https://github.com/redcommand025/lmstudio-web)";
export const BROWSE_PAGE_CHARS = 6000;

function looksBinary(buf) {
  const n = Math.min(buf.length, 4096);
  if (!n) return false;
  let bad = 0;
  for (let i = 0; i < n; i++) { const c = buf[i]; if (c === 0 || c < 9 || (c > 13 && c < 32)) bad++; }
  return bad / n > 0.05;
}

function isBadgeImage(url) {
  try {
    const u = new URL(url);
    if (/(^|\.)(shields\.io|badgen\.net|badge\.fury\.io)$/i.test(u.hostname)) return true;
    if (u.hostname === "camo.githubusercontent.com") {
      const hex = u.pathname.split("/").pop() || "";
      if (/^[0-9a-f]+$/i.test(hex) && hex.length % 2 === 0) {
        const decoded = Buffer.from(hex, "hex").toString("utf8");
        if (/shields\.io|badgen\.net|badge\.fury\.io|travis-ci|codecov\.io|circleci\.com|\/badge\.svg/i.test(decoded)) return true;
      }
    }
    return /\/(Symbol_category_class|Symbol_support_vote|Ambox|Question_book)[^/]*\.svg/i.test(u.pathname);
  } catch { return false; }
}

function pageImages(images) {
  const out = [];
  const seen = new Set();
  for (const im of images || []) {
    if (isBadgeImage(im.url)) continue;
    const url = stripTracking(im.url);
    let key = canonicalUrlKey(url);
    try {
      const u = new URL(url);
      // Wikimedia serves the same picture at several thumbnail sizes.
      if (/(^|\.)wikimedia\.org$/i.test(u.hostname)) {
        const parts = u.pathname.split("/").filter(Boolean);
        const ti = parts.indexOf("thumb");
        const file = ti >= 0 ? parts[ti + 3] : parts[parts.length - 1];
        if (file) key = "wikimedia:" + file;
      }
    } catch {}
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...im, url, alt: cleanInline(im.alt || "").slice(0, 140) });
    if (out.length >= 8) break;
  }
  return out;
}

function isWikimedia(u) {
  return /(^|\.)(wikipedia\.org|wikimedia\.org|wiktionary\.org|wikibooks\.org|wikiquote\.org|wikisource\.org|wikinews\.org|wikivoyage\.org|mediawiki\.org)$/i.test(u.hostname);
}

function wikiArticle(u) {
  if (!/(^|\.)(wikipedia\.org|wiktionary\.org|wikibooks\.org|wikiquote\.org|wikisource\.org|wikinews\.org|wikivoyage\.org)$/i.test(u.hostname)) return null;
  let title = "";
  if (u.pathname.startsWith("/wiki/")) {
    try { title = decodeURIComponent(u.pathname.slice(6)); } catch { return null; }
  } else if (u.pathname === "/w/index.php") title = u.searchParams.get("title") || "";
  if (!title) return null;
  return { origin: "https://" + u.hostname, title: title.replace(/_/g, " ") };
}

function retryDelay(res, attempt) {
  const value = String(res.headers?.get?.("retry-after") || "").trim();
  if (value) {
    const seconds = Number(value);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
    if (Number.isFinite(ms) && ms >= 0) return ms;
  }
  return 500 * (2 ** attempt);
}

function abortableDelay(ms, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason || new Error("Aborted"));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal.reason || new Error("Aborted")); };
    const timer = setTimeout(() => { signal?.removeEventListener?.("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

// Cache recent public Wikipedia articles briefly so paging doesn't cause more rate limits.
const wikiCache = new Map();
const WIKI_CACHE_MS = 5 * 60 * 1000;
const MAX_PDF_BYTES = 12 * 1024 * 1024;

function escapeHtml(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function wikipediaFallback(u, fetchImpl, signal) {
  const article = wikiArticle(u);
  if (!article) return null;
  const parse = new URL("/w/api.php", article.origin);
  parse.search = new URLSearchParams({
    action: "parse", page: article.title, prop: "text", format: "json", formatversion: "2",
    redirects: "1", disableeditsection: "1",
  }).toString();
  const summary = new URL("/api/rest_v1/page/summary/" + encodeURIComponent(article.title.replace(/ /g, "_")), article.origin);
  for (const endpoint of [parse, summary]) {
    if (signal?.aborted) throw signal.reason || new Error("Aborted");
    try {
      const t = AbortSignal.timeout(10000);
      const res = await fetchImpl(endpoint.href, {
        headers: { "User-Agent": BROWSE_UA_FALLBACK, Accept: "application/json" },
        redirect: "follow", signal: signal ? AbortSignal.any([signal, t]) : t,
      });
      if (!res.ok) { try { await res.body?.cancel?.(); } catch {} continue; }
      validatePublicUrl(res.url || endpoint.href);
      const j = JSON.parse((await readBodyCapped(res, MAX_PAGE_BYTES)).toString("utf8"));
      let title = "", body = "";
      if (endpoint === parse && typeof j?.parse?.text === "string") {
        title = j.parse.title || article.title;
        body = j.parse.text;
      } else if (endpoint === summary && typeof j?.extract === "string" && j.extract.trim()) {
        title = j.title || article.title;
        body = "<main><h1>" + escapeHtml(title) + "</h1><p>" + escapeHtml(j.extract) + "</p><p>(Wikipedia was rate-limiting requests, so this is only the article summary.)</p></main>";
      }
      if (!body.trim()) continue;
      const canonical = article.origin + "/wiki/" + encodeURIComponent(title.replace(/ /g, "_"));
      return { html: "<!doctype html><html><head><title>" + escapeHtml(title) + "</title></head><body>" + body + "</body></html>", url: canonical };
    } catch (e) {
      if (signal?.aborted) throw e;
    }
  }
  return null;
}

function snapshotResponse(data) {
  const r = new Response(data.body, { status: data.status, headers: { "content-type": data.type } });
  Object.defineProperty(r, "url", { value: data.url });
  return r;
}

function formatImages(images) {
  if (!images.length) return "";
  return "\n\nImages found on page (" + images.length + " — pass any URL to grab_image to attach as a prompt reference):\n" +
    images.map((im, i) => (i + 1) + ". " + im.url + (im.alt ? " — " + im.alt : "") + (im.width && im.height ? " [" + im.width + "×" + im.height + "]" : "")).join("\n");
}

export async function browseWeb(rawUrl, { maxChars = BROWSE_PAGE_CHARS, page = 1, fetchImpl = globalThis.fetch, allowPrivate = false, signal = null, retryDelayMs = null, tool = "web_browse" } = {}) {
  const u = validatePublicUrl(rawUrl, { allowPrivate });
  const doFetch = async (ua) => {
    const t = AbortSignal.timeout(20000);
    const sig = signal ? AbortSignal.any([signal, t]) : t;
    return fetchImpl(u.href, {
      headers: { "User-Agent": ua, Accept: "text/html,application/xhtml+xml,application/pdf;q=0.9,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.7", "Accept-Language": "en-US,en;q=0.9" },
      redirect: "follow",
      signal: sig,
    });
  };
  const wiki = isWikimedia(u);
  const cacheKey = u.origin + u.pathname + u.search;
  const useCache = wiki && fetchImpl === globalThis.fetch;
  const entry = useCache ? wikiCache.get(cacheKey) : null;
  const cached = entry && Date.now() - entry.at < WIKI_CACHE_MS ? entry : null;
  // Wikimedia asks automated clients to identify themselves.
  let res = cached ? snapshotResponse(cached) : await doFetch(wiki ? BROWSE_UA_FALLBACK : BROWSE_UA);

  // Retry transient failures with exponential backoff, honoring Retry-After.
  for (let attempt = 0; attempt < 2 && [429, 503].includes(res.status); attempt++) {
    const delay = retryDelayMs != null ? retryDelayMs : retryDelay(res, attempt);
    // If the server wants a long wait, don't hammer it; try the Wikipedia API instead.
    if (delay > 4000) break;
    await abortableDelay(delay, signal);
    try {
      const next = await doFetch(BROWSE_UA_FALLBACK);
      try { await res.body?.cancel?.(); } catch {}
      res = next;
    } catch (e) {
      if (signal?.aborted) throw e;
      break;
    }
  }
  // Some sites reject browser-like user agents from scripts; try an identifying one.
  if (res.status === 403 && !wiki) {
    try {
      const r2 = await doFetch(BROWSE_UA_FALLBACK);
      if (r2.ok || ![403, 429, 503].includes(r2.status)) {
        try { await res.body?.cancel?.(); } catch {}
        res = r2;
      } else { try { await r2.body?.cancel?.(); } catch {} }
    } catch (e) { if (signal?.aborted) throw e; }
  }
  if (wiki && [403, 429, 503].includes(res.status)) {
    const fallback = await wikipediaFallback(u, fetchImpl, signal);
    const status = res.status;
    const retryAfter = res.headers?.get?.("retry-after");
    try { await res.body?.cancel?.(); } catch {}
    if (fallback) {
      res = snapshotResponse({ body: fallback.html, status: 200, type: "text/html; charset=utf-8", url: fallback.url });
    } else {
      let message;
      if (status === 429 || status === 503) {
        message = "Could not read " + u.href + ": Wikipedia is limiting requests or temporarily unavailable (HTTP " + status + "), and its fallback API did not return the article either. "
          + (retryAfter ? "Follow the server's Retry-After: " + String(retryAfter).slice(0, 60) + ", or " : "Try again later, or ")
          + "use web_search to get a summary or find another source.";
      } else {
        message = "Could not read " + u.href + ": Wikipedia refused access (HTTP " + status + "), and its fallback API did not return the article. Try another source from web_search.";
      }
      return { url: u.href, status, title: "", text: "", links: [], images: [], problem: status === 403 ? "challenge" : "rate-limit", content: message };
    }
  }
  const finalUrl = res.url || u.href;
  validatePublicUrl(finalUrl, { allowPrivate });
  const ct = String(res.headers.get("content-type") || "");
  const budget = Math.max(1000, Math.min(tool === "web_fetch" ? 40000 : 12000, Number(maxChars) || BROWSE_PAGE_CHARS));
  const pg = Math.max(1, parseInt(page, 10) || 1);

  if (/^image\//i.test(ct) && res.ok) {
    return {
      url: finalUrl, status: res.status, title: "", text: "", links: [],
      images: [{ url: finalUrl, alt: "" }],
      content: "URL: " + finalUrl + "\nContent-Type: " + ct + "\nThis URL points directly to an image. Call grab_image with this URL to attach it as a reference image.",
    };
  }

  let buf;
  const pdfResponse = /application\/pdf/i.test(ct) || /\.pdf$/i.test(new URL(finalUrl).pathname);
  try { buf = await readBodyCapped(res, pdfResponse ? MAX_PDF_BYTES : MAX_PAGE_BYTES); } catch (e) {
    if (!res.ok) buf = Buffer.alloc(0); else throw e;
  }
  if (useCache && res.ok && !cached) {
    wikiCache.delete(cacheKey);
    wikiCache.set(cacheKey, { at: Date.now(), body: buf, status: res.status, type: ct, url: finalUrl });
    while (wikiCache.size > 8) wikiCache.delete(wikiCache.keys().next().value);
  }
  const isPdf = /application\/pdf/i.test(ct) || buf.subarray(0, 5).toString("latin1") === "%PDF-";
  const raw = isPdf ? "" : decodeBytes(buf, ct);

  if (res.status === 429) {
    return { url: finalUrl, status: res.status, title: "", text: "", links: [], images: [], problem: "rate-limit", content: "Could not read " + finalUrl + ": the site is limiting requests (HTTP 429). Try again later or choose another result from web_search." };
  }
  if (!res.ok) {
    const problem = detectPageProblem({ status: res.status, html: raw, url: finalUrl });
    return { url: finalUrl, status: res.status, title: "", text: "", links: [], images: [], problem: problem?.kind || "http", content: problem ? problem.message : "Could not read " + finalUrl + ": the server answered HTTP " + res.status + "." };
  }

  if (isPdf) {
    const pdf = extractPdfText(buf);
    const head = "URL: " + finalUrl + "\nContent-Type: application/pdf" + (pdf.title ? "\nTitle: " + pdf.title : "");
    if (!pdf.text) return { url: finalUrl, status: res.status, title: pdf.title, text: "", links: [], images: [], content: head + "\n\nThis is a PDF file (" + Math.round(buf.length / 1024) + " KB), but no readable text could be extracted from it (it may be scanned images or use custom font encodings). Try an HTML version of the same document." };
    const sl = pageSlice(pdf.text, { page: pg, budget, tool });
    return { url: finalUrl, status: res.status, title: pdf.title, text: sl.text, links: [], images: [], content: head + "\n\n" + sl.text };
  }

  // text/plain (e.g. raw GitHub READMEs) is Markdown even when it embeds a few HTML tags.
  const isHtml = /html|xhtml/i.test(ct) || (!/text\/plain|markdown|json|xml/i.test(ct) && /<html|<body|<article|<main|<!doctype html/i.test(raw.slice(0, 2000)));
  if (isHtml) {
    const ex = extractReadable(raw, finalUrl);
    const problem = detectPageProblem({ status: res.status, html: raw, extracted: ex, url: finalUrl });
    if (problem) return { url: finalUrl, status: res.status, title: ex.title, text: "", links: [], images: [], problem: problem.kind, content: problem.message };
    const parsed = extractPageContent(raw, finalUrl, { maxChars: budget, maxImages: 24, maxLinks: 12 });
    const sl = pageSlice(ex.markdown, { page: pg, budget, tool });
    const parts = [
      "Title: " + (ex.title || "(untitled)"),
      "URL: " + finalUrl,
      "",
      sl.text || "(no readable text extracted)",
    ];
    // Image list only on the first page, to keep later pages compact.
    const images = pageImages(parsed.images);
    const content = parts.join("\n") + (pg === 1 ? formatImages(images) : "");
    return { url: finalUrl, status: res.status, title: ex.title, text: sl.text, links: ex.links.slice(0, 15), images, content };
  }

  if (/json/i.test(ct) || /^\s*[\[{]/.test(raw)) {
    const pretty = summarizeJson(raw);
    if (pretty != null) {
      const sl = pageSlice(pretty, { page: pg, budget, tool });
      return { url: finalUrl, status: res.status, title: "", text: sl.text, images: [], links: [], content: "URL: " + finalUrl + "\nContent-Type: " + (ct || "application/json") + "\n\n" + sl.text };
    }
  }

  if (looksBinary(buf) || /^(audio|video|application\/(zip|octet-stream|x-|gzip))/i.test(ct)) {
    return { url: finalUrl, status: res.status, title: "", text: "", images: [], links: [], content: "URL: " + finalUrl + "\nContent-Type: " + (ct || "unknown") + "\n\nThis URL returned binary data (" + buf.length + " bytes), not readable text." };
  }

  // Plain text / Markdown. Clean embedded HTML in Markdown without changing code or XML.
  let text = raw.replace(/\r\n?/g, "\n");
  const pathName = new URL(finalUrl).pathname;
  if (!/xml/i.test(ct) && (/markdown/i.test(ct) || /\.(?:md|markdown)$/i.test(pathName)
      || /^\s*<(?:div|p|img|a|h[1-6]|picture|br)\b/i.test(text) || /<\/(?:div|p|a)>/i.test(text))) {
    const cleanMarkdown = (part) => part
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<img\b[^>]*>/gi, (m) => { const alt = pickAttr(m, "alt"); return alt ? "[image: " + cleanInline(alt) + "]" : ""; })
      .replace(/<\/?(?:div|p|picture|source|br|span|details|summary|kbd|sub|sup|center)\b[^>]*>/gi, "\n")
      .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (m, attrs, label) => {
        const href = pickAttr("<a " + attrs + ">", "href");
        const name = cleanInline(label);
        if (!name) return "";
        try {
          const target = href ? new URL(href, finalUrl) : null;
          return target && /^https?:$/.test(target.protocol) ? "[" + name + "](" + target.href + ")" : name;
        } catch { return name; }
      });
    const lines = text.split("\n");
    // Process contiguous non-code sections together so multiline anchors are cleaned.
    let fenced = false;
    const sections = [];
    for (const line of lines) {
      const boundary = /^\s*(?:\x60\x60\x60|~~~)/.test(line);
      const code = fenced || boundary;
      if (!sections.length || sections[sections.length - 1].code !== code) sections.push({ code, lines: [] });
      sections[sections.length - 1].lines.push(line);
      if (boundary) fenced = !fenced;
    }
    text = sections.map((sec) => sec.code ? sec.lines.join("\n") : cleanMarkdown(sec.lines.join("\n"))).join("\n").replace(/\n{3,}/g, "\n\n");
  }
  const sl = pageSlice(text, { page: pg, budget, tool });
  return { url: finalUrl, status: res.status, title: "", text: sl.text, images: [], links: [], content: "URL: " + finalUrl + "\nContent-Type: " + ct + "\n\n" + sl.text };
}
export function parseImageSearchJson(json, maxResults = 6) {
  const arr = Array.isArray(json?.results) ? json.results : [];
  const out = [];
  const seen = new Set();
  for (const r of arr) {
    if (out.length >= maxResults) break;
    const imageUrl = String(r.image || r.img_src || r.image_url || "").trim();
    if (!imageUrl || !/^https?:\/\//i.test(imageUrl) || seen.has(imageUrl)) continue;
    seen.add(imageUrl);
    out.push({
      title: String(r.title || "").replace(/\s+/g, " ").trim().slice(0, 140),
      image_url: imageUrl,
      source_url: String(r.url || r.source_url || "").trim(),
      ...(Number(r.width) > 0 ? { width: Number(r.width) } : {}),
      ...(Number(r.height) > 0 ? { height: Number(r.height) } : {}),
    });
  }
  return out;
}

export async function searchImages(query, { maxResults = 6, cfg = {}, fetchImpl = globalThis.fetch, signal = null } = {}) {
  const q = String(query || "").trim();
  if (!q) throw new Error("query is required.");
  const n = Math.max(1, Math.min(12, Number(maxResults) || 6));
  const makeSig = () => {
    const t = AbortSignal.timeout(15000);
    return signal ? AbortSignal.any([signal, t]) : t;
  };

  // 1. Custom image search endpoint (e.g. SearXNG or test harness)
  const custom = String(cfg?.imageSearchEndpoint || "").trim() || String(cfg?.searchEndpoint || "").trim();
  if (custom) {
    const u = new URL(custom);
    u.searchParams.set("q", q);
    u.searchParams.set("format", "json");
    if (!cfg?.imageSearchEndpoint) u.searchParams.set("categories", "images");
    const res = await fetchImpl(u.href, { headers: { Accept: "application/json", "User-Agent": UA }, signal: makeSig() });
    if (!res.ok) throw new Error(`Image search endpoint returned HTTP ${res.status}`);
    const items = parseImageSearchJson(await res.json(), n);
    return formatImageSearch(q, items);
  }

  // 2. DuckDuckGo Image Search (vqd token + /i.js)
  let items = [];
  try {
    const pageRes = await fetchImpl(`https://duckduckgo.com/?q=${encodeURIComponent(q)}&iax=images&ia=images`, {
      headers: { "User-Agent": UA, Accept: "text/html", "Accept-Language": "en-US,en;q=0.9" },
      signal: makeSig(),
    });
    if (pageRes.ok) {
      const html = await pageRes.text();
      const vqdM = html.match(/vqd=["']?([\w-]+)["']?/i) || html.match(/vqd=([\d-]+)/i);
      if (vqdM?.[1]) {
        const apiUrl = `https://duckduckgo.com/i.js?l=us-en&o=json&q=${encodeURIComponent(q)}&vqd=${encodeURIComponent(vqdM[1])}&f=,,,,,&p=1`;
        const apiRes = await fetchImpl(apiUrl, {
          headers: { "User-Agent": UA, Accept: "application/json", Referer: "https://duckduckgo.com/" },
          signal: makeSig(),
        });
        if (apiRes.ok) items = parseImageSearchJson(await apiRes.json(), n);
      }
    }
  } catch (e) {
    if (signal?.aborted) throw e;
  }

  // 3. Fallback: Wikimedia Commons public image search
  if (!items.length) {
    try {
      const wmUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(q)}&gsrlimit=${n}&prop=imageinfo&iiprop=url|size|mime&format=json`;
      const wmRes = await fetchImpl(wmUrl, { headers: { "User-Agent": "LMStudioWeb/2.1 (image reference search)", Accept: "application/json" }, signal: makeSig() });
      if (wmRes.ok) {
        const j = await wmRes.json();
        const pages = Object.values(j?.query?.pages || {});
        for (const pg of pages) {
          if (items.length >= n) break;
          const ii = pg?.imageinfo?.[0];
          if (!ii?.url || !/^image\/(jpeg|png|webp|gif)$/i.test(ii.mime || "")) continue;
          items.push({
            title: String(pg.title || "").replace(/^File:/i, "").replace(/_/g, " ").slice(0, 140),
            image_url: ii.url,
            source_url: ii.descriptionurl || "",
            ...(ii.width ? { width: ii.width } : {}),
            ...(ii.height ? { height: ii.height } : {}),
          });
        }
      }
    } catch (e) {
      if (signal?.aborted) throw e;
    }
  }

  return formatImageSearch(q, items);
}

function cleanImageItems(q, items) {
  const out = [];
  const seen = new Set();
  for (const r of items || []) {
    const image_url = unwrapRedirectUrl(String(r.image_url || "").trim());
    if (!/^https?:\/\//i.test(image_url)) continue;
    const key = canonicalUrlKey(image_url);
    if (seen.has(key)) continue;
    seen.add(key);
    let title = cleanInline(r.title || "");
    if (!title) {
      try { title = decodeURIComponent(new URL(image_url).pathname.split("/").pop() || "").replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[_-]+/g, " ").trim(); } catch {}
    }
    if (title.length > 140) title = title.slice(0, 140).replace(/\s+\S*$/, "") + "…";
    const source_url = r.source_url ? unwrapRedirectUrl(String(r.source_url).trim()) : "";
    out.push({ ...r, title, image_url, source_url });
  }
  return out;
}

function formatImageSearch(q, items) {
  items = cleanImageItems(q, items);
  if (!items.length) return { results: [], content: `No images found for "${q}". Try different keywords or use web_search + web_browse to find pages with images.` };
  const lines = items.map((r, i) => {
    const dim = r.width && r.height ? ` [${r.width}×${r.height}]` : "";
    return `${i + 1}. ${r.title || "(untitled)"}${dim}\n   Image URL: ${r.image_url}${r.source_url ? `\n   Source: ${r.source_url}` : ""}`;
  });
  return {
    results: items,
    content: `Found ${items.length} image${items.length === 1 ? "" : "s"} for "${q}". Call grab_image with any Image URL to attach it to this chat as a prompt reference:\n\n` + lines.join("\n\n"),
  };
}

function safeConvId(convId) {
  const s = String(convId || "").trim();
  if (!/^[a-zA-Z0-9_-]{4,80}$/.test(s)) throw Object.assign(new Error("Invalid conversation id"), { status: 400 });
  return s;
}

function safeRefId(refId) {
  const s = String(refId || "").trim();
  if (!/^ref_\d{1,6}$/.test(s)) throw Object.assign(new Error("Invalid reference image id"), { status: 400 });
  return s;
}

function truthyFlag(v) {
  return v === true || v === 1 || (typeof v === "string" && /^(true|yes|1)$/i.test(v.trim()));
}
function refIdArgs(args) {
  const out = [];
  const add = (v) => { if (typeof v === "string") for (const p of v.split(/[\s,]+/)) if (p.trim()) out.push(p.trim().replace(/^ref:/i, "")); };
  if (Array.isArray(args.ref_ids)) args.ref_ids.forEach(add); else add(args.ref_ids);
  if (Array.isArray(args.refIds)) args.refIds.forEach(add);
  add(args.ref_id);
  return [...new Set(out)].slice(0, 12);
}

export function createChatRefStore({ dir, vault = null, cfg = {}, fetchImpl = globalThis.fetch, allowPrivate = false, log = console } = {}) {
  const root = path.resolve(dir);

  function convDir(convId) { return path.join(root, safeConvId(convId)); }
  function indexPath(convId) { return path.join(convDir(convId), "index.json"); }

  function loadIndex(convId) {
    try {
      const raw = fs.readFileSync(indexPath(convId), "utf8");
      const j = JSON.parse(raw);
      return { next: Math.max(1, Number(j?.next) || 1), items: Array.isArray(j?.items) ? j.items : [] };
    } catch {
      return { next: 1, items: [] };
    }
  }

  async function saveIndex(convId, idx) {
    const d = convDir(convId);
    await fsp.mkdir(d, { recursive: true });
    const tmp = indexPath(convId) + ".tmp";
    await fsp.writeFile(tmp, JSON.stringify(idx, null, 2), { mode: 0o600 });
    await fsp.rename(tmp, indexPath(convId));
  }

  function publicMeta(item) {
    return {
      id: item.id,
      label: item.label || item.id,
      sourceUrl: item.sourceUrl || "",
      sourceDomain: item.sourceDomain || "",
      pageUrl: item.pageUrl || "",
      mime: item.mime || "image/jpeg",
      w: item.w || null,
      h: item.h || null,
      size: item.size || 0,
      createdAt: item.createdAt || 0,
      vaulted: !!item.vaulted,
    };
  }

  function isVaultLocked(vaultSecret = "") {
    if (!vault?.active?.()) return false;
    const st = vault.status?.(vaultSecret);
    return !!(st?.needsSession && !st?.unlocked);
  }

  function list(convId, vaultSecret = "") {
    const idx = loadIndex(convId);
    const hasVaulted = idx.items.some((x) => x.vaulted);
    return {
      refs: idx.items.map(publicMeta),
      locked: hasVaulted && isVaultLocked(vaultSecret),
    };
  }

  async function grab(convId, args = {}, { signal = null } = {}) {
    safeConvId(convId);
    const urls = [];
    if (typeof args.url === "string" && args.url.trim()) urls.push(args.url.trim());
    if (Array.isArray(args.urls)) {
      for (const u of args.urls) if (typeof u === "string" && u.trim()) urls.push(u.trim());
    }
    const unique = [...new Set(urls)].slice(0, 6);
    const showInChat = truthyFlag(args.show_in_chat ?? args.showInChat);
    const wantRefs = refIdArgs(args);
    // v2.3.0: promote already-grabbed references into the chat reply without downloading again.
    if (!unique.length && wantRefs.length) {
      if (!showInChat) return { ok: false, grabbed: [], shown: [], errors: ["show_in_chat must be true to show existing reference images"], refs: list(convId).refs, content: "Error: to show already-grabbed reference images in the chat, call grab_image with ref_ids and show_in_chat: true." };
      const idx0 = loadIndex(convId);
      const shown = [], missing = [];
      for (const rid of wantRefs) {
        const key = rid.toLowerCase();
        const item = key === "latest" || key === "last" ? idx0.items[idx0.items.length - 1] : idx0.items.find((x) => x.id.toLowerCase() === key);
        if (item) { if (!shown.some((x) => x.id === item.id)) shown.push(publicMeta(item)); } else missing.push(rid);
      }
      const allRefs0 = idx0.items.map(publicMeta);
      if (!shown.length) return { ok: false, grabbed: [], shown: [], errors: missing, refs: allRefs0, content: "Error: none of those reference images exist in this chat (" + missing.join(", ") + "). Active references: " + (allRefs0.map((x) => x.id).join(", ") || "none") + "." };
      return {
        ok: true, grabbed: [], shown, showInChat: true, errors: missing, refs: allRefs0,
        content: "Showing " + shown.length + " reference image" + (shown.length === 1 ? "" : "s") + " inline in your chat reply: " + shown.map((g) => g.id).join(", ") + "." + (missing.length ? " Not found: " + missing.join(", ") + "." : ""),
      };
    }
    if (!unique.length) return { ok: false, grabbed: [], errors: ["url or urls is required"], refs: list(convId).refs, content: "Error: provide a url (or urls array) to grab_image, or ref_ids with show_in_chat: true to show images already grabbed." };

    const caption = cleanInline(String(args.caption || args.label || "")).slice(0, 140);
    const pageUrl = String(args.page_url || args.pageUrl || "").trim().slice(0, 500);
    const idx = loadIndex(convId);
    const d = convDir(convId);
    await fsp.mkdir(d, { recursive: true });

    const grabbed = [];
    const errors = [];

    for (const rawUrl of unique) {
      if (idx.items.length >= MAX_REFS_PER_CHAT) {
        errors.push(`Limit of ${MAX_REFS_PER_CHAT} reference images per chat reached; remove some first.`);
        break;
      }
      try {
        const u = validatePublicUrl(rawUrl, { allowPrivate });
        const t = AbortSignal.timeout(20000);
        const sig = signal ? AbortSignal.any([signal, t]) : t;
        const res = await fetchImpl(u.href, {
          headers: { "User-Agent": UA, Accept: "image/jpeg,image/png,image/webp,image/gif,image/*;q=0.8,*/*;q=0.5" },
          redirect: "follow",
          signal: sig,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const finalUrl = res.url || u.href;
        validatePublicUrl(finalUrl, { allowPrivate });
        const buf = await readBodyCapped(res, MAX_IMAGE_BYTES);
        const mime = sniffImageMime(buf);
        if (!mime) {
          const head = buf.subarray(0, 2048).toString("latin1");
          if (/<html|<!doctype html/i.test(head)) throw new Error("URL did not return a valid JPEG, PNG, WebP, or GIF image; it returned a web page instead. Use web_browse on it to find image URLs, then grab one of those");
          if (buf.subarray(0, 5).toString("latin1") === "%PDF-") throw new Error("URL did not return a valid JPEG, PNG, WebP, or GIF image; it returned a PDF instead");
          throw new Error("URL did not return a valid JPEG, PNG, WebP, or GIF image");
        }

        const id = `ref_${idx.next++}`;
        const ext = extForMime(mime);
        let w = null, h = null, thumbBuf = null;
        const prev = makePreview(buf, THUMB_MAX, THUMB_QUALITY);
        if (prev) { w = prev.ow; h = prev.oh; thumbBuf = prev.buf; }

        const useVault = !!vault?.active?.();
        let file = "", thumbFile = "";
        if (useVault) {
          // Privacy Lock ON: seal bytes with vault public key; NEVER write plaintext image or thumb to disk.
          const sealed = vault.sealBuffer(buf);
          file = `${id}.vault`;
          await fsp.writeFile(path.join(d, file), sealed, { mode: 0o600 });
        } else {
          file = `${id}.${ext}`;
          await fsp.writeFile(path.join(d, file), buf, { mode: 0o600 });
          if (thumbBuf) {
            thumbFile = `${id}.thumb.jpg`;
            await fsp.writeFile(path.join(d, thumbFile), thumbBuf, { mode: 0o600 });
          }
        }

        const baseName = decodeURIComponent(path.basename(u.pathname || "").replace(/\.[a-z0-9]{2,5}$/i, "")).replace(/[_-]+/g, " ").trim().slice(0, 80);
        const item = {
          id,
          label: caption || baseName || `Reference ${id}`,
          sourceUrl: finalUrl,
          sourceDomain: u.hostname,
          pageUrl,
          mime,
          w,
          h,
          size: buf.length,
          createdAt: Date.now(),
          vaulted: useVault,
          file,
          ...(thumbFile ? { thumbFile } : {}),
        };
        idx.items.push(item);
        grabbed.push(publicMeta(item));
      } catch (e) {
        errors.push(`${rawUrl}: ${e.message || e}`);
      }
    }

    if (grabbed.length) await saveIndex(convId, idx);
    const allRefs = idx.items.map(publicMeta);
    if (!grabbed.length) {
      return { ok: false, grabbed: [], errors, refs: allRefs, content: `Error: couldn't grab image(s): ${errors.join("; ")}` };
    }
    const lines = grabbed.map((g) => `- ${g.id}: ${g.label}${g.w && g.h ? ` (${g.w}×${g.h})` : ""} from ${g.sourceDomain}`);
    const note = errors.length ? `\nSome URLs failed: ${errors.join("; ")}` : "";
    // v2.3.0: show_in_chat also promotes any requested existing ref_ids.
    const shown = [];
    if (showInChat) {
      for (const g of grabbed) shown.push(g);
      for (const rid of wantRefs) {
        const key = rid.toLowerCase();
        const item = key === "latest" || key === "last" ? idx.items[idx.items.length - 1] : idx.items.find((x) => x.id.toLowerCase() === key);
        if (item && !shown.some((x) => x.id === item.id)) shown.push(publicMeta(item));
      }
    }
    const shownNote = showInChat && shown.length ? "\n" + "These image" + (shown.length === 1 ? " is" : "s are") + " shown inline in your chat reply (" + shown.map((g) => g.id).join(", ") + "), so you don't need to paste image links." : "";
    return {
      ok: true,
      grabbed,
      ...(showInChat ? { shown, showInChat: true } : {}),
      errors,
      refs: allRefs,
      content: `Grabbed ${grabbed.length} reference image${grabbed.length === 1 ? "" : "s"} and attached ${grabbed.length === 1 ? "it" : "them"} to this chat:\n${lines.join("\n")}${note}\nThe user can view or remove them from the References button in chat. You can reference them by id (e.g. ${grabbed[0].id}) in replies or pass reference_image="${grabbed[0].id}" to generate_image.${shownNote}`,
    };
  }

  async function readImage(convId, refId, { thumb = false, promptSize = false, vaultSecret = "" } = {}) {
    safeConvId(convId);
    safeRefId(refId);
    const idx = loadIndex(convId);
    const item = idx.items.find((x) => x.id === refId);
    if (!item) throw Object.assign(new Error("Reference image not found"), { status: 404 });
    const d = convDir(convId);

    if (item.vaulted) {
      if (!vault?.openBuffer) throw Object.assign(new Error("Vault is unavailable"), { status: 500 });
      const sealed = await fsp.readFile(path.join(d, item.file));
      const plain = await vault.openBuffer(sealed, vaultSecret); // throws 423 if locked
      if (thumb) {
        const p = makePreview(plain, THUMB_MAX, THUMB_QUALITY);
        if (p) return { buf: p.buf, mime: "image/jpeg", ref: publicMeta(item) };
      } else if (promptSize) {
        const p = makePreview(plain, PROMPT_IMG_MAX, PROMPT_IMG_QUALITY);
        if (p) return { buf: p.buf, mime: "image/jpeg", ref: publicMeta(item) };
      }
      return { buf: plain, mime: item.mime || "image/jpeg", ref: publicMeta(item) };
    }

    if (thumb && item.thumbFile) {
      try {
        const tb = await fsp.readFile(path.join(d, item.thumbFile));
        return { buf: tb, mime: "image/jpeg", ref: publicMeta(item) };
      } catch {}
    }
    const plain = await fsp.readFile(path.join(d, item.file));
    if (thumb) {
      const p = makePreview(plain, THUMB_MAX, THUMB_QUALITY);
      if (p) return { buf: p.buf, mime: "image/jpeg", ref: publicMeta(item) };
    } else if (promptSize) {
      const p = makePreview(plain, PROMPT_IMG_MAX, PROMPT_IMG_QUALITY);
      if (p) return { buf: p.buf, mime: "image/jpeg", ref: publicMeta(item) };
    }
    return { buf: plain, mime: item.mime || "image/jpeg", ref: publicMeta(item) };
  }

  async function remove(convId, refId) {
    safeConvId(convId);
    safeRefId(refId);
    const idx = loadIndex(convId);
    const k = idx.items.findIndex((x) => x.id === refId);
    if (k < 0) return { ok: true, removed: false, refs: idx.items.map(publicMeta) };
    const [item] = idx.items.splice(k, 1);
    const d = convDir(convId);
    for (const f of [item.file, item.thumbFile].filter(Boolean)) {
      try { await fsp.unlink(path.join(d, f)); } catch {}
    }
    await saveIndex(convId, idx);
    return { ok: true, removed: true, refs: idx.items.map(publicMeta) };
  }

  async function clear(convId) {
    safeConvId(convId);
    const idx = loadIndex(convId);
    const count = idx.items.length;
    const d = convDir(convId);
    for (const item of idx.items) {
      for (const f of [item.file, item.thumbFile].filter(Boolean)) {
        try { await fsp.unlink(path.join(d, f)); } catch {}
      }
    }
    idx.items = [];
    await saveIndex(convId, idx);
    return { ok: true, removed: count, refs: [] };
  }

  async function promptData(convId, { vaultSecret = "", maxImages = 6 } = {}) {
    let idx;
    try { idx = loadIndex(convId); } catch { return { refs: [], textNote: "", imageParts: [], locked: false }; }
    if (!idx.items.length) return { refs: [], textNote: "", imageParts: [], locked: false };
    const refs = idx.items.map(publicMeta);
    const lines = refs.map((r) => `- ${r.id}: ${r.label}${r.w && r.h ? ` (${r.w}×${r.h})` : ""}${r.sourceDomain ? ` — from ${r.sourceDomain}` : ""}`);
    const textNote = [
      "ACTIVE REFERENCE IMAGES (gathered for this chat — use them as visual/prompt references, or pass reference_image=\"<id>\" to generate_image):",
      ...lines,
    ].join("\n");

    const imageParts = [];
    let locked = false;
    const slice = idx.items.slice(-Math.max(1, Math.min(8, maxImages)));
    for (const item of slice) {
      try {
        const { buf, mime } = await readImage(convId, item.id, { promptSize: true, vaultSecret });
        imageParts.push({ id: item.id, label: item.label || item.id, dataUrl: `data:${mime};base64,${buf.toString("base64")}` });
      } catch (e) {
        if (e.status === 423 || e.locked) locked = true;
        else log.warn?.(`[chatrefs] could not read ${item.id}: ${e.message}`);
      }
    }
    return { refs, textNote, imageParts, locked };
  }

  async function resolveRef(convId, refIdOrLatest, { vaultSecret = "" } = {}) {
    const idx = loadIndex(convId);
    if (!idx.items.length) throw new Error("No reference images are attached to this chat.");
    const key = String(refIdOrLatest || "latest").trim().toLowerCase();
    const item = key === "latest" || key === "last" ? idx.items[idx.items.length - 1] : idx.items.find((x) => x.id.toLowerCase() === key);
    if (!item) throw new Error(`Reference image "${refIdOrLatest}" not found. Active references: ${idx.items.map((x) => x.id).join(", ")}.`);
    const { buf, mime, ref } = await readImage(convId, item.id, { vaultSecret });
    return { buf, mime, ref, filename: `${item.id}.${extForMime(mime)}` };
  }

  async function execChatWebTool(convId, name, args = {}, { signal = null, webSearch = null } = {}) {
    const a = args && typeof args === "object" ? args : {};
    if (name === "web_search") {
      if (!webSearch?.web_search?.run) return { ok: false, content: "Error: web_search is unavailable on this helper." };
      const r = await webSearch.web_search.run(a, { signal });
      return { ok: true, content: r.content };
    }
    if (name === "web_browse") {
      const r = await browseWeb(a.url, { maxChars: a.max_chars, page: a.page, fetchImpl, allowPrivate, signal });
      return { ok: true, content: r.content };
    }
    if (name === "search_images") {
      const r = await searchImages(a.query, { maxResults: a.max_results, cfg, fetchImpl, signal });
      return { ok: true, content: r.content };
    }
    if (name === "grab_image") {
      const r = await grab(convId, a, { signal });
      return { ok: r.ok, content: r.content, refs: r.refs, grabbed: r.grabbed, ...(Array.isArray(r.shown) ? { shown: r.shown } : {}) };
    }
    return { ok: false, content: `Error: unknown web tool "${name}".` };
  }


  async function addBuffer(convId, buf, { label = "", sourceDomain = "upload", vaultSecret = "" } = {}) {
    safeConvId(convId);
    if (!Buffer.isBuffer(buf) || !buf.length) throw Object.assign(new Error("Empty image"), { status: 400 });
    if (buf.length > MAX_IMAGE_BYTES) throw Object.assign(new Error("Image is too large (max 12 MB)"), { status: 413 });
    const mime = sniffImageMime(buf);
    if (!mime) throw Object.assign(new Error("Unsupported image format (use JPEG, PNG, WebP, or GIF)"), { status: 400 });
    const idx = loadIndex(convId);
    if (idx.items.length >= MAX_REFS_PER_CHAT) {
      throw Object.assign(new Error(`Limit of ${MAX_REFS_PER_CHAT} reference images per chat reached; remove some first.`), { status: 400 });
    }
    const d = convDir(convId);
    await fsp.mkdir(d, { recursive: true });
    const id = `ref_${idx.next++}`;
    const ext = extForMime(mime);
    let w = null, h = null, thumbBuf = null;
    const prev = makePreview(buf, THUMB_MAX, THUMB_QUALITY);
    if (prev) { w = prev.ow; h = prev.oh; thumbBuf = prev.buf; }

    const useVault = !!vault?.active?.();
    let file = "", thumbFile = "";
    if (useVault) {
      const sealed = vault.sealBuffer(buf);
      file = `${id}.vault`;
      await fsp.writeFile(path.join(d, file), sealed, { mode: 0o600 });
    } else {
      file = `${id}.${ext}`;
      await fsp.writeFile(path.join(d, file), buf, { mode: 0o600 });
      if (thumbBuf) {
        thumbFile = `${id}.thumb.jpg`;
        await fsp.writeFile(path.join(d, thumbFile), thumbBuf, { mode: 0o600 });
      }
    }
    const cleanLabel = String(label || "").replace(/\s+/g, " ").trim().slice(0, 140);
    const item = {
      id,
      label: cleanLabel || `Reference ${id}`,
      sourceUrl: "",
      sourceDomain: String(sourceDomain || "upload").slice(0, 80),
      pageUrl: "",
      mime,
      w,
      h,
      size: buf.length,
      createdAt: Date.now(),
      vaulted: useVault,
      file,
      ...(thumbFile ? { thumbFile } : {}),
    };
    idx.items.push(item);
    await saveIndex(convId, idx);
    const cur = list(convId, vaultSecret);
    return { ok: true, ref: publicMeta(item), refs: cur.refs, locked: cur.locked };
  }

  return { list, grab, addBuffer, readImage, remove, clear, promptData, resolveRef, execChatWebTool };
}
