// Built-in web_search tool for LM Studio Web rig helper (v2.0.0).
// Works out of the box with DuckDuckGo HTML/Lite (no API key or MCP server required),
// or with a custom SearXNG JSON endpoint configured via cfg.searchEndpoint.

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

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function webSearchTool(cfg = {}, { fetchImpl = globalThis.fetch, minIntervalMs = 600 } = {}) {
  let lastReqAt = 0;

  async function search(query, { maxResults = 6, region = "" } = {}, signal = null) {
    const q = String(query || "").trim();
    if (!q) throw new Error("query is required.");
    const n = Math.max(1, Math.min(12, Number(maxResults) || 6));
    const wait = minIntervalMs - (Date.now() - lastReqAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastReqAt = Date.now();

    const makeSig = () => {
      const t = AbortSignal.timeout(15000);
      return signal ? AbortSignal.any([signal, t]) : t;
    };

    const custom = String(cfg?.searchEndpoint || "").trim();
    if (custom) {
      const u = new URL(custom);
      u.searchParams.set("q", q);
      u.searchParams.set("format", "json");
      const res = await fetchImpl(u.href, { headers: { Accept: "application/json", "User-Agent": UA }, signal: makeSig() });
      if (!res.ok) throw new Error(`Search endpoint returned HTTP ${res.status}`);
      const json = await res.json();
      return parseSearxngJson(json, n);
    }

    // Try DuckDuckGo HTML first, then Lite fallback
    const endpoints = [
      () => {
        const u = new URL("https://html.duckduckgo.com/html/");
        u.searchParams.set("q", q);
        if (region) u.searchParams.set("kl", region);
        return u.href;
      },
      () => {
        const u = new URL("https://lite.duckduckgo.com/lite/");
        u.searchParams.set("q", q);
        if (region) u.searchParams.set("kl", region);
        return u.href;
      },
    ];
    let lastErr = null;
    for (const makeUrl of endpoints) {
      try {
        const res = await fetchImpl(makeUrl(), {
          headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml", "Accept-Language": "en-US,en;q=0.9" },
          signal: makeSig(),
        });
        if (!res.ok) { lastErr = new Error(`HTTP ${res.status}`); continue; }
        const html = await res.text();
        const items = parseDdgHtml(html, n);
        if (items.length) return items;
      } catch (e) {
        if (signal?.aborted) throw e;
        lastErr = e;
      }
    }
    if (lastErr) throw new Error(`Web search failed: ${lastErr.message || lastErr}`);
    return [];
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
        const items = await search(args.query, { maxResults: args.max_results, region: args.region }, ctx.signal);
        if (!items.length) return { content: `No web search results found for "${args.query}".` };
        const text = items.map((r, i) => `${i + 1}. **${r.title}**\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`).join("\n\n");
        return { content: text, display: { searchResults: items } };
      },
    },
  };
}
