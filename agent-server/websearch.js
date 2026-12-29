// Built-in web_search tool for LM Studio Web rig helper (v2.0.0).
// Works out of the box with DuckDuckGo HTML/Lite, falling back to Bing RSS, Bing HTML and
// Wikipedia search (no API key or MCP server required) when DuckDuckGo is bot-challenged,
// or with a custom SearXNG JSON endpoint configured via cfg.searchEndpoint.

import { filterRelevantSearchResults, formatSearchResults, decodeBytes } from "./webclean.js";

function decodeEntities(s) {
  return String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)));
}

function stripTags(s) {
  return decodeEntities(String(s || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

export function unwrapDdgUrl(href) {
  let u = decodeEntities(String(href || "").trim());
  if (!u) return "";
  if (u.startsWith("//")) u = "https:" + u;
  try {
    const parsed = new URL(u, "https://duckduckgo.com");
    if (parsed.hostname.endsWith("duckduckgo.com") && parsed.searchParams.has("uddg")) {
      return parsed.searchParams.get("uddg") || u;
    }
    return parsed.href;
  } catch {
    return u;
  }
}

export function parseDdgHtml(html, maxResults = 6) {
  const results = [];
  const seen = new Set();
  const src = String(html || "");

  // Standard html.duckduckgo.com/html/ markup: <a class="result__a" href="...">Title</a> ... <a class="result__snippet">...</a>
  const linkRe = /<a[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const matches = [];
  let m;
  while ((m = linkRe.exec(src))) {
    matches.push({ idx: m.index, end: linkRe.lastIndex, href: m[1], titleHtml: m[2] });
  }
  for (let i = 0; i < matches.length && results.length < maxResults; i++) {
    const cur = matches[i];
    const nextIdx = i + 1 < matches.length ? matches[i + 1].idx : Math.min(src.length, cur.end + 2500);
    const slice = src.slice(cur.end, nextIdx);
    const snipM = slice.match(/class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i);
    const url = unwrapDdgUrl(cur.href);
    const title = stripTags(cur.titleHtml);
    const snippet = snipM ? stripTags(snipM[1]) : "";
    if (!url || !title || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    results.push({ title, url, snippet });
  }

  // Fallback for lite.duckduckgo.com/lite/ markup: <a rel="nofollow" href="..." class='result-link'>Title</a> ... <td class='result-snippet'>...</td>
  if (!results.length) {
    const liteRe = /<a[^>]*class=['"][^'"]*\bresult-link\b[^'"]*['"][^>]*href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>|<a[^>]*href=['"]([^'"]+)['"][^>]*class=['"][^'"]*\bresult-link\b[^'"]*['"][^>]*>([\s\S]*?)<\/a>/gi;
    const lm = [];
    while ((m = liteRe.exec(src))) {
      lm.push({ idx: m.index, end: liteRe.lastIndex, href: m[1] || m[3], titleHtml: m[2] || m[4] });
    }
    for (let i = 0; i < lm.length && results.length < maxResults; i++) {
      const cur = lm[i];
      const nextIdx = i + 1 < lm.length ? lm[i + 1].idx : Math.min(src.length, cur.end + 2000);
      const slice = src.slice(cur.end, nextIdx);
      const snipM = slice.match(/class=['"][^'"]*\bresult-snippet\b[^'"]*['"][^>]*>([\s\S]*?)<\/td>/i);
      const url = unwrapDdgUrl(cur.href);
      const title = stripTags(cur.titleHtml);
      const snippet = snipM ? stripTags(snipM[1]) : "";
      if (!url || !title || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
      seen.add(url);
      results.push({ title, url, snippet });
    }
  }
  return results;
}

export function parseSearxngJson(json, maxResults = 6) {
  const arr = Array.isArray(json?.results) ? json.results : [];
  const out = [];
  const seen = new Set();
  for (const r of arr) {
    if (out.length >= maxResults) break;
    const url = String(r.url || "").trim();
    const title = String(r.title || "").trim();
    const snippet = String(r.content || r.snippet || "").replace(/\s+/g, " ").trim();
    if (!url || !title || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    out.push({ title, url, snippet });
  }
  return out;
}

const UA = "LMStudioWeb/2.4 (rig helper web_search; https://github.com/redcommand025/lmstudio-web)";

// Build every provider URL the same way so the entire query, including &, +, # and digits, is preserved.
function buildSearchUrl(base, params) {
  const u = new URL(base);
  for (const [key, value] of Object.entries(params)) u.searchParams.set(key, String(value));
  return u.href;
}
const WIKI_UA = UA;

// Per-provider timeout and overall budget keep slow connections from waiting forever.
export const PROVIDER_TIMEOUT_MS = 9000;
export const TOTAL_BUDGET_MS = 24000;

export const SEARCH_CHALLENGED_MESSAGE =
  "Web search is temporarily unavailable: the search providers rate-limited or bot-challenged this request, so no results could be retrieved (this does not mean there are no results). " +
  "Try again in a moment, try a simpler or differently worded query, or use web_browse on a known URL instead.";

// DuckDuckGo answers automated-looking requests with HTTP 202 and an "anomaly" challenge page
// ("Unfortunately, bots use DuckDuckGo too"). That is not a real zero-result response.
export function isDdgChallenge(status, html) {
  if (status === 202 || status === 403 || status === 429) return true;
  const s = String(html || "");
  if (/\bresult__a\b|\bresult-link\b/.test(s)) return false;
  return /anomaly-modal|anomaly\.js|challenge-form|bots use DuckDuckGo too|captcha/i.test(s);
}

function isBlockedStatus(status) {
  return status === 202 || status === 403 || status === 429 || status === 503;
}

function b64urlDecode(s) {
  let b = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  while (b.length % 4) b += "=";
  try {
    const bin = atob(b);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return "";
  }
}

// Bing HTML wraps results in https://www.bing.com/ck/a?...&u=a1<base64url of destination>.
export function unwrapBingUrl(href) {
  let u = decodeEntities(String(href || "").trim());
  if (!u) return "";
  if (u.startsWith("//")) u = "https:" + u;
  try {
    const parsed = new URL(u, "https://www.bing.com");
    if (/(^|\.)bing\.com$/i.test(parsed.hostname) && /^\/ck\/a/i.test(parsed.pathname)) {
      const p = parsed.searchParams.get("u") || "";
      const decoded = b64urlDecode(p.startsWith("a1") ? p.slice(2) : p);
      return /^https?:\/\//i.test(decoded) ? decoded : "";
    }
    return parsed.href;
  } catch {
    return u;
  }
}

function xmlText(s) {
  const t = String(s || "").replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, "$1");
  return stripTags(t);
}

function pushResult(out, seen, maxResults, title, url, snippet) {
  if (out.length >= maxResults) return;
  url = String(url || "").trim();
  title = String(title || "").trim();
  if (!url || !title || !/^https?:\/\//i.test(url) || seen.has(url)) return;
  seen.add(url);
  out.push({ title, url, snippet: String(snippet || "").replace(/\s+/g, " ").trim() });
}

export function parseBingRss(xml, maxResults = 6) {
  const out = [];
  const seen = new Set();
  const src = String(xml || "");
  const re = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = re.exec(src)) && out.length < maxResults) {
    const item = m[1];
    const title = xmlText((item.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i) || [])[1]);
    const rawLink = String((item.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i) || [])[1] || "").replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, "$1");
    const link = unwrapBingUrl(rawLink);
    const snippet = xmlText((item.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i) || [])[1]);
    pushResult(out, seen, maxResults, title, link, snippet);
  }
  return out;
}

export function parseBingHtml(html, maxResults = 6) {
  const out = [];
  const seen = new Set();
  const src = String(html || "");
  const blocks = src.split(/<li[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>/i).slice(1);
  for (const raw of blocks) {
    if (out.length >= maxResults) break;
    const block = raw.split(/<\/ol>/i)[0];
    const h2 = block.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!h2) continue;
    const url = unwrapBingUrl(h2[1]);
    const title = stripTags(h2[2]);
    const snipM = block.match(/<p[^>]*class="[^"]*\bb_lineclamp\d*\b[^"]*"[^>]*>([\s\S]*?)<\/p>/i)
      || block.match(/<div[^>]*class="[^"]*\bb_caption\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const snippet = snipM ? stripTags(snipM[1]).replace(/\s*Read more$/i, "") : "";
    pushResult(out, seen, maxResults, title, url, snippet);
  }
  return out;
}

export function parseWikipediaJson(json, maxResults = 6) {
  const arr = Array.isArray(json?.query?.search) ? json.query.search : [];
  const out = [];
  const seen = new Set();
  for (const r of arr) {
    if (out.length >= maxResults) break;
    const title = String(r?.title || "").trim();
    if (!title) continue;
    const url = "https://en.wikipedia.org/wiki/" + encodeURIComponent(title.replace(/ /g, "_")).replace(/%2F/g, "/").replace(/%3A/gi, ":");
    pushResult(out, seen, maxResults, `${title} - Wikipedia`, url, stripTags(r.snippet || ""));
  }
  return out;
}

export function webSearchTool(cfg = {}, { fetchImpl = globalThis.fetch, minIntervalMs = 600, providerTimeoutMs = PROVIDER_TIMEOUT_MS, totalBudgetMs = TOTAL_BUDGET_MS } = {}) {
  let lastReqAt = 0;

  async function search(query, { maxResults = 6, region = "" } = {}, signal = null) {
    const q = String(query || "").trim();
    if (!q) throw new Error("query is required.");
    const n = Math.max(1, Math.min(12, Number(maxResults) || 6));
    const wait = minIntervalMs - (Date.now() - lastReqAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastReqAt = Date.now();

    const custom = String(cfg?.searchEndpoint || "").trim();
    if (custom) {
      const makeSig = () => {
        const t = AbortSignal.timeout(15000);
        return signal ? AbortSignal.any([signal, t]) : t;
      };
      const u = new URL(custom);
      u.searchParams.set("q", q);
      u.searchParams.set("format", "json");
      const res = await fetchImpl(u.href, { headers: { Accept: "application/json", "User-Agent": UA }, signal: makeSig() });
      if (!res.ok) throw new Error(`Search endpoint returned HTTP ${res.status}`);
      const json = await res.json();
      const parsed = parseSearxngJson(json, Math.min(30, n * 3));
      const { items } = filterRelevantSearchResults(parsed, q, { maxResults: n });
      return { items, challenged: false, irrelevant: parsed.length > 0 && items.length === 0 };
    }

    const deadline = Date.now() + totalBudgetMs;
    const makeSig = () => {
      const remaining = Math.max(1000, Math.min(providerTimeoutMs, deadline - Date.now()));
      const t = AbortSignal.timeout(remaining);
      return signal ? AbortSignal.any([signal, t]) : t;
    };
    const htmlHeaders = { "User-Agent": UA, Accept: "text/html,application/xhtml+xml", "Accept-Language": "en-US,en;q=0.9" };

    const ddgUrl = (base) => buildSearchUrl(base, region ? { q, kl: region } : { q });

    // Order: DuckDuckGo HTML, DuckDuckGo Lite, Bing RSS, Bing HTML, Wikipedia (last resort).
    const providers = [
      {
        name: "ddg-html",
        url: () => ddgUrl("https://html.duckduckgo.com/html/"),
        headers: htmlHeaders,
        parse: (body) => parseDdgHtml(body, Math.min(30, n * 3)),
        challenged: (status, body) => isDdgChallenge(status, body),
      },
      {
        name: "ddg-lite",
        url: () => ddgUrl("https://lite.duckduckgo.com/lite/"),
        headers: htmlHeaders,
        parse: (body) => parseDdgHtml(body, Math.min(30, n * 3)),
        challenged: (status, body) => isDdgChallenge(status, body),
      },
      {
        name: "bing-rss",
        url: () => buildSearchUrl("https://www.bing.com/search", { q, format: "rss" }),
        headers: { "User-Agent": UA, Accept: "application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.9" },
        parse: (body) => parseBingRss(body, Math.min(30, n * 3)),
        challenged: (status, body) => isBlockedStatus(status) || (!/<rss\b/i.test(body) && /captcha|challenge/i.test(body)),
      },
      {
        name: "bing-html",
        url: () => buildSearchUrl("https://www.bing.com/search", { q, setlang: "en" }),
        headers: htmlHeaders,
        parse: (body) => parseBingHtml(body, Math.min(30, n * 3)),
        challenged: (status, body) => isBlockedStatus(status) || (!/\bb_algo\b/.test(body) && /captcha|verify you are (a )?human/i.test(body)),
      },
      {
        name: "wikipedia",
        url: () => buildSearchUrl("https://en.wikipedia.org/w/api.php", { action: "query", list: "search", srsearch: q, format: "json", srlimit: n, utf8: 1 }),
        headers: { "User-Agent": WIKI_UA, Accept: "application/json" },
        json: true,
        parse: (_body, json) => parseWikipediaJson(json, Math.min(30, n * 3)),
        challenged: (status) => isBlockedStatus(status),
      },
    ];

    let lastErr = null;
    let challenged = false;
    let answered = false; // at least one provider responded normally (even with zero results)
    let irrelevant = false; // a provider returned results, but none were related to the query
    let partial = null;
    for (const p of providers) {
      if (signal?.aborted) throw signal.reason || new Error("Aborted");
      if (Date.now() >= deadline) { lastErr = lastErr || new Error("search timed out"); break; }
      try {
        const res = await fetchImpl(p.url(), { headers: p.headers, signal: makeSig() });
        const status = Number(res.status) || 0;
        const body = typeof res.arrayBuffer === "function"
          ? decodeBytes(Buffer.from(await res.arrayBuffer()), res.headers.get?.("content-type") || "")
          : await res.text();
        if (p.challenged(status, body)) { challenged = true; continue; }
        if (!res.ok) { lastErr = new Error(`HTTP ${status}`); continue; }
        let json = null;
        if (p.json) {
          try { json = JSON.parse(body); } catch { lastErr = new Error("invalid JSON"); continue; }
        }
        const parsed = p.parse(body, json);
        answered = true;
        // If a provider ignores most of the query, discard its answer and try the next one.
        const { items, weak } = filterRelevantSearchResults(parsed, q, { maxResults: n });
        if (items.length && !weak) return { items, challenged, provider: p.name };
        if (items.length && (!partial || items.length > partial.items.length)) partial = { items, challenged, provider: p.name };
        if (parsed.length) irrelevant = true;
      } catch (e) {
        if (signal?.aborted) throw e;
        lastErr = e;
      }
    }
    if (partial) return partial;
    if (irrelevant && challenged) return { items: [], challenged: true };
    if (irrelevant) return { items: [], challenged: false, irrelevant: true };
    if (challenged) return { items: [], challenged: true };
    if (lastErr && !answered) throw new Error(`Web search failed: ${lastErr.message || lastErr}`);
    return { items: [], challenged: false };
  }

  return {
    web_search: {
      description: "Search the public web and return titles, URLs, and snippets (built-in, no API key needed). Use fetch_url or browser_navigate to read a result page in full.",
      readOnly: true,
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query." },
          max_results: { type: "integer", description: "Number of results (1–12, default 6)." },
          region: { type: "string", description: "Optional region code (e.g. us-en, uk-en)." },
        },
        required: ["query"],
        additionalProperties: false,
      },
      async run(args, ctx = {}) {
        const { items, challenged, irrelevant } = await search(args.query, { maxResults: args.max_results, region: args.region }, ctx.signal);
        if (!items.length) {
          if (challenged) return { content: SEARCH_CHALLENGED_MESSAGE, display: { searchChallenged: true } };
          if (irrelevant) return { content: 'No relevant web search results found for "' + args.query + '". The search engines only returned pages unrelated to the query. Try different or more specific keywords.' };
          return { content: 'No web search results found for "' + args.query + '".' };
        }
        return { content: formatSearchResults(items), display: { searchResults: items } };
      },
    },
  };
}
