// Web tool output quality (search results, web_browse readability, images) using saved pages.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeEntities, decodeBytes, unwrapRedirectUrl, extractReadable, detectPageProblem, splitPages, pageSlice,
  cleanSearchResults, formatSearchResults, summarizeJson, parseHtml,
} from "../webclean.js";
import { parseDdgHtml, parseBingHtml, parseBingRss, webSearchTool } from "../websearch.js";
import { browseWeb } from "../chatrefs.js";

const FX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "webtools");
const fx = (name) => fs.readFileSync(path.join(FX, name), "utf8");

test("entities, including named Latin-1 and Windows-1252 numeric entities, decode", () => {
  assert.equal(decodeEntities("Pok&eacute;mon &#0183; &#8217; &amp;amp; &#x2014; &unknownthing;"), "Pokémon · ’ & — &unknownthing;");
});

test("legacy charsets decode without mojibake", () => {
  const buf = fs.readFileSync(path.join(FX, "latin1.txt"));
  assert.match(decodeBytes(buf, "text/plain; charset=iso-8859-1"), /Café menu: crème brûlée and jalapeño & piña/);
  assert.match(decodeBytes(buf, "text/plain"), /crème brûlée/); // undeclared: falls back from invalid UTF-8
  const meta = Buffer.from('<html><head><meta charset="windows-1252"></head><body>\x93quoted\x94</body></html>', "latin1");
  assert.match(decodeBytes(meta, "text/html"), /\u201cquoted\u201d/);
});

test("redirect and tracking URLs are unwrapped to the real destination", () => {
  assert.equal(unwrapRedirectUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs"), "https://example.com/docs");
  const bing = "https://www.bing.com/ck/a?!&&p=x&u=a1" + Buffer.from("https://docs.comfy.org/installation").toString("base64url") + "&ntb=1";
  assert.equal(unwrapRedirectUrl(bing), "https://docs.comfy.org/installation");
  assert.equal(unwrapRedirectUrl("https://www.google.com/url?q=https://example.org/page&sa=U"), "https://example.org/page");
  assert.equal(unwrapRedirectUrl("https://example.com/a?utm_source=news&id=4&fbclid=zz"), "https://example.com/a?id=4");
});

test("search engine fixtures parse into clean results with real URLs", () => {
  const ddg = cleanSearchResults(parseDdgHtml(fx("ddg-html.html"), 30), "how to install ComfyUI on Windows", { maxResults: 6 });
  const lite = cleanSearchResults(parseDdgHtml(fx("ddg-lite.html"), 30), "how to install ComfyUI on Windows", { maxResults: 6 });
  const bing = cleanSearchResults(parseBingHtml(fx("bing-html.html"), 30), "how to install ComfyUI on Windows", { maxResults: 6 });
  const rss = cleanSearchResults(parseBingRss(fx("bing-rss.xml"), 30), "how to install ComfyUI on Windows", { maxResults: 6 });
  for (const [name, items] of Object.entries({ ddg, lite, bing, rss })) {
    assert.ok(items.length >= 2, name + " parsed results");
    for (const r of items) {
      assert.match(r.url, /^https?:\/\//, name);
      assert.doesNotMatch(r.url, /duckduckgo\.com\/l\/|bing\.com\/ck\/a|uddg=/, name + " redirect left");
      assert.doesNotMatch(r.title + r.snippet, /<[^>]+>|&[a-z]+;|&#\d+;/, name + " markup left");
    }
    assert.ok(items.some((r) => /comfy/i.test(r.url)), name + " relevant");
  }
  const text = formatSearchResults(ddg);
  assert.match(text, /^1\. \*\*/);
});

test("irrelevant results are dropped and duplicates collapse", () => {
  const items = [
    { title: "Word Unscrambler", url: "https://www.wordunscrambler.net/", snippet: "Unscramble letters" },
    { title: "Vaporeon", url: "https://example.com/vaporeon?utm_source=x", snippet: "Water type" },
    { title: "Vaporeon copy", url: "https://www.example.com/vaporeon/", snippet: "dup" },
  ];
  const out = cleanSearchResults(items, "vaporeon art", { maxResults: 6 });
  assert.equal(out.length, 1);
  assert.match(out[0].title, /Vaporeon/);
  assert.equal(cleanSearchResults(items.slice(0, 1), "zzqx nonexistent", { maxResults: 6 }).length, 0);
});

test("web_search reports unrelated engine results instead of passing them on", async () => {
  const html = '<a class="result__a" href="https://www.wordunscrambler.net/">Word Unscrambler</a><a class="result__snippet">Unscramble letters</a>';
  const ws = webSearchTool({}, { minIntervalMs: 0, fetchImpl: async () => ({ ok: true, status: 200, text: async () => html }) });
  const out = await ws.web_search.run({ query: "zzqx nonexistent query" }, {});
  assert.match(out.content, /No relevant web search results/);
});

test("article, Wikipedia, and GitHub README extraction keeps main content and drops boilerplate", () => {
  const bbc = extractReadable(fx("bbc-article.html"), "https://www.bbc.com/news/articles/cmeqqj05qlj4o");
  assert.match(bbc.markdown, /At least three people have died/);
  assert.doesNotMatch(bbc.markdown, /Skip to content|Watch Live \(|Documentaries/);

  const wiki = extractReadable(fx("wikipedia.html"), "https://en.wikipedia.org/wiki/Vaporeon");
  assert.match(wiki.markdown, /Vaporeon/);
  assert.doesNotMatch(wiki.markdown, /Jump to content|Main menu|Create account|Donate/);
  assert.doesNotMatch(wiki.markdown, /\]\(\/wiki\//, "relative links resolved");
  assert.match(wiki.markdown, /\]\(https:\/\/en\.wikipedia\.org\/wiki\//);

  const gh = extractReadable(fx("github-comfyui.html"), "https://github.com/Comfy-Org/ComfyUI");
  assert.match(gh.markdown, /^# ComfyUI/);
  assert.match(gh.markdown, /models\/checkpoints/);
  assert.doesNotMatch(gh.markdown, /Navigation Menu|Skip to content|Sign in/);
  assert.doesNotMatch(gh.markdown, /\]\(\/Comfy-Org/, "relative links resolved");
});

test("cookie banners, nav, and footers are removed; lists, tables, code, and relative links survive", () => {
  const ex = extractReadable(fx("cookie-wall.html"), "https://kitchen.example/recipes/sourdough");
  const md = ex.markdown;
  assert.match(md, /# Best sourdough recipe/);
  assert.match(md, /- 500 g bread flour/);
  assert.match(md, /1\. Mix the flour and water/);
  assert.match(md, /240°C/);
  assert.match(md, /\[starter guide\]\(https:\/\/kitchen\.example\/recipes\/starter\)/);
  assert.match(md, /```\nratio = flour \/ water/);
  assert.match(md, /\| Flour \| Hydration \|/);
  assert.doesNotMatch(md, /cookies|newsletter|Privacy policy|Sign in|Recipes About/i);
});

test("challenge, login, and JavaScript-only pages are reported clearly", () => {
  const ch = fx("apnews-challenge.html");
  const p1 = detectPageProblem({ status: 403, html: ch, url: "https://apnews.com/" });
  assert.equal(p1.kind, "challenge");
  assert.match(p1.message, /bot-check/);
  const js = fx("js-only.html");
  const p2 = detectPageProblem({ status: 200, html: js, extracted: extractReadable(js, "https://app.example/"), url: "https://app.example/" });
  assert.equal(p2.kind, "js");
  assert.match(p2.message, /JavaScript/);
  const lw = fx("login-wall.html");
  const p3 = detectPageProblem({ status: 200, html: lw, extracted: extractReadable(lw, "https://site.example/"), url: "https://site.example/" });
  assert.equal(p3.kind, "login");
});

test("long output is cut at paragraph or sentence boundaries and paged", () => {
  const paras = Array.from({ length: 40 }, (_, i) => "Paragraph " + i + ". " + "Sentence text here. ".repeat(12).trim());
  const text = paras.join("\n\n");
  const pages = splitPages(text, 1500);
  assert.ok(pages.length > 2);
  for (const p of pages) {
    assert.ok(p.length <= 1500);
    assert.match(p, /^(Paragraph|Sentence)/);
    assert.match(p, /\.$/);
  }
  assert.equal(pages.join("\n\n").replace(/\s+/g, " "), text.replace(/\s+/g, " "));
  const s = pageSlice(text, { page: 2, budget: 1500 });
  assert.match(s.text, /\[Page 2 of \d+\. To read more, call web_browse again with the same url and page: 3\.\]/);
});

test("JSON summaries drop API URL templates", () => {
  const out = summarizeJson(JSON.stringify({ name: "x", node_id: "abc", contents_url: "https://api.github.com/repos/x/{+path}", html_url: "https://github.com/x", empty: null }));
  assert.match(out, /"name": "x"/);
  assert.doesNotMatch(out, /contents_url|node_id|empty/);
  assert.match(out, /html_url/);
});

test("browseWeb handles PDF, challenge, JS-only, charset, and paging end to end", async () => {
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Length 60 >>\nstream\nBT /F1 12 Tf (Hello PDF text for the model.) Tj ET\nendstream\nendobj\n%%EOF\n", "latin1");
  const routes = {
    "/doc.pdf": { status: 200, type: "application/pdf", body: pdf },
    "/challenge": { status: 403, type: "text/html", body: Buffer.from(fx("apnews-challenge.html")) },
    "/js": { status: 200, type: "text/html; charset=utf-8", body: Buffer.from(fx("js-only.html")) },
    "/latin1": { status: 200, type: "text/plain; charset=iso-8859-1", body: fs.readFileSync(path.join(FX, "latin1.txt")) },
    "/wiki": { status: 200, type: "text/html; charset=UTF-8", body: Buffer.from(fx("wikipedia.html")) },
  };
  const fetchImpl = async (url) => {
    const r = routes[new URL(url).pathname];
    return {
      ok: r.status < 400, status: r.status, url,
      headers: { get: (k) => (k.toLowerCase() === "content-type" ? r.type : null) },
      arrayBuffer: async () => r.body.buffer.slice(r.body.byteOffset, r.body.byteOffset + r.body.byteLength),
    };
  };
  const opts = { fetchImpl, allowPrivate: true };
  const p = await browseWeb("http://example.test/doc.pdf", opts);
  assert.match(p.content, /Hello PDF text for the model\./);
  assert.doesNotMatch(p.content, /endstream/);
  const c = await browseWeb("http://example.test/challenge", opts);
  assert.match(c.content, /bot-check/);
  const j = await browseWeb("http://example.test/js", opts);
  assert.match(j.content, /rendered by JavaScript/);
  const l = await browseWeb("http://example.test/latin1", opts);
  assert.match(l.content, /crème brûlée/);
  const w1 = await browseWeb("http://example.test/wiki", opts);
  assert.match(w1.content, /\[Page 1 of \d+\. To read more, call web_browse again with the same url and page: 2\.\]/);
  const w2 = await browseWeb("http://example.test/wiki", { ...opts, page: 2 });
  assert.match(w2.content, /\[Page 2 of/);
  assert.notEqual(w1.text, w2.text);
  assert.ok(w1.content.length < 8000);
});

test("parser tolerates malformed markup", () => {
  const root = parseHtml("<div><p>one<p>two<ul><li>a<li>b</ul></div>");
  assert.equal(root.children.length, 1);
});

test("code blocks keep repeated lines and closing fences", () => {
  const block = "<pre>if (a) {\n}\n}\n</pre>";
  const ex = extractReadable("<html><body><main><p>" + "This paragraph explains the following code examples in detail. ".repeat(4) + "</p>" + block + block + "<pre>x = 1\ny = 2</pre></main></body></html>", "https://example.com/");
  assert.equal((ex.markdown.match(/^\x60{3}$/gm) || []).length, 6);
  assert.equal((ex.markdown.match(/^}$/gm) || []).length, 4);
});

test("plain text preserves comparisons and fenced Markdown code", async () => {
  const fence = "\x60".repeat(3);
  const body = "<p align=\"center\">Welcome <b>home</b></p>\n\n" + fence + "html\n<div>keep this</div>\n" + fence + "\n\nUse Array<string> here.\n";
  const fetchImpl = async (url) => new Response(body, { headers: { "content-type": "text/plain; charset=utf-8" } });
  const r = await browseWeb("https://example.com/README.md", { fetchImpl });
  assert.match(r.text, /<div>keep this<\/div>/);
  assert.match(r.text, /Array<string>/);
  assert.match(r.text, /<b>home<\/b>/);
});

test("PDFs with custom font encodings decode through ToUnicode maps", async () => {
  const stream = (s) => "<< /Length " + Buffer.byteLength(s) + " >>\nstream\n" + s + "\nendstream";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    stream("BT /F1 12 Tf 0 0 Td <010203> Tj ET"),
    "<< /Type /Font /Subtype /TrueType /ToUnicode 6 0 R >>",
    stream("begincmap\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n3 beginbfchar\n<01> <0043>\n<02> <0061>\n<03> <0074>\nendbfchar\nendcmap"),
  ];
  const pdf = "%PDF-1.4\n" + objects.map((o, i) => (i + 1) + " 0 obj\n" + o + "\nendobj\n").join("") + "%%EOF";
  const r = await browseWeb("https://example.com/custom.pdf", { fetchImpl: async () => new Response(pdf, { headers: { "content-type": "application/pdf" } }) });
  assert.equal(r.text, "Cat");
});

test("Wikipedia rate limits retry with backoff and fall back to its article API", async () => {
  let calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const u = new URL(url);
    if (u.pathname === "/w/api.php") {
      return new Response(JSON.stringify({ parse: { title: "ComfyUI", text: "<div class=\"mw-parser-output\"><p>" + "ComfyUI is an open-source node-based program for generating images. ".repeat(4) + "</p></div>" } }), { headers: { "content-type": "application/json" } });
    }
    return new Response("Too many requests", { status: 429, headers: { "content-type": "text/html" } });
  };
  const times = [];
  const ok = await browseWeb("https://en.wikipedia.org/wiki/ComfyUI", { fetchImpl: async (url) => {
    times.push(Date.now());
    if (times.length === 1) return new Response("limited", { status: 429 });
    return new Response("<html><head><title>ComfyUI</title></head><body><p>" + "ComfyUI generates images using a node-based workflow. ".repeat(5) + "</p></body></html>", { headers: { "content-type": "text/html" } });
  } });
  assert.equal(ok.status, 200);
  assert.equal(times.length, 2);
  assert.ok(times[1] - times[0] >= 400);

  const fallback = await browseWeb("https://en.wikipedia.org/wiki/ComfyUI", { fetchImpl, retryDelayMs: 0 });
  assert.equal(fallback.status, 200);
  assert.match(fallback.content, /ComfyUI is an open-source/);
  assert.equal(calls.length, 4);

  const failed = await browseWeb("https://en.wikipedia.org/wiki/ComfyUI", {
    retryDelayMs: 0,
    fetchImpl: async () => new Response("limited", { status: 429, headers: { "retry-after": "60" } }),
  });
  assert.equal(failed.problem, "rate-limit");
  assert.match(failed.content, /Wikipedia is limiting requests/);
  assert.doesNotMatch(failed.content, /bot-check/);
});

test("search engines that all return challenge pages report a challenge", async () => {
  const ws = webSearchTool({}, { minIntervalMs: 0, fetchImpl: async () => new Response("<html><title>Just a moment...</title>captcha</html>", { status: 429 }) });
  const out = await ws.web_search.run({ query: "ComfyUI" }, {});
  assert.equal(out.display?.searchChallenged, true);
  assert.match(out.content, /rate-limited or bot-challenged/);
});


test("every search provider receives the complete MoE query, correctly URL-encoded", async () => {
  const query = "best mixture of experts MoE LLM local inference 2026 512GB RAM";
  const extras = " C++ & AI #1 + 50% \"quotes\" ? / café";
  for (const q of [query, query + extras]) {
    const verify = (url, init) => {
      const u = new URL(url);
      assert.ok(!/\s/.test(String(url)), "URL must not contain raw spaces");
      assert.equal(u.hash, "", "a # in the query must be encoded");
      const key = u.hostname === "en.wikipedia.org" ? "srsearch" : "q";
      let sent = u.searchParams.get(key);
      if (init?.body) {
        const body = new URLSearchParams(String(init.body));
        if (body.has(key)) sent = body.get(key);
      }
      assert.equal(sent, q, u.hostname);
      for (const word of query.split(" ")) assert.ok(sent.split(" ").includes(word), u.hostname + " lost " + word);
      assert.equal(u.searchParams.getAll(key).length, 1);
    };
    const calls = [];
    const ws = webSearchTool({}, { minIntervalMs: 0, fetchImpl: async (url, init) => {
      calls.push(new URL(url).hostname);
      verify(url, init);
      return new Response(new URL(url).hostname === "en.wikipedia.org" ? '{"query":{"search":[]}}' : "", { status: 200 });
    } });
    await ws.web_search.run({ query: q, max_results: 10 }, {});
    assert.deepEqual(calls, ["html.duckduckgo.com", "lite.duckduckgo.com", "www.bing.com", "www.bing.com", "en.wikipedia.org"]);

    let customCalls = 0;
    const custom = webSearchTool({ searchEndpoint: "https://searx.example/search?language=en" }, { minIntervalMs: 0, fetchImpl: async (url, init) => {
      customCalls++;
      verify(url, init);
      assert.equal(new URL(url).searchParams.get("language"), "en");
      return new Response('{"results":[]}');
    } });
    await custom.web_search.run({ query: q, max_results: 10 }, {});
    assert.equal(customCalls, 1);
  }
});

test("search skips providers that only match the first or generic query word", async () => {
  const query = "best mixture of experts MoE LLM local inference 2026 512GB RAM";
  const bad = [
    ["Best Buy | Official Online Store | Shop Now & Save", "https://www.bestbuy.com/"],
    ["Best Buy Store Locator: Store Hours, Directions & Events", "https://www.bestbuy.com/site/store-locator"],
    ["BEST Definition & Meaning - Merriam-Webster", "https://www.merriam-webster.com/dictionary/best"],
    ["BEST | English meaning - Cambridge Dictionary", "https://dictionary.cambridge.org/dictionary/english/best"],
    ["BEST - Door Hardware & Access Control Solutions", "https://www.bestaccess.com/"],
    ["best - Wiktionary, the free dictionary", "https://en.m.wiktionary.org/wiki/best"],
    ["Best Products - Wikipedia", "https://en.wikipedia.org/wiki/Best_Products"],
    ["Best Movies to Stream at Home (2026) - Rotten Tomatoes", "https://www.rottentomatoes.com/browse/movies_at_home/sort:popular"],
  ];
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  // One relevant result hidden among mostly unrelated ones is still a poor provider response.
  const mixed = [...bad, ["Sparse result about MoE local inference", "https://example.com/sparse"]];
  for (const extra of [false, true]) {
    const rows = extra ? mixed : bad;
    const calls = [];
    const ws = webSearchTool({}, { minIntervalMs: 0, fetchImpl: async (url) => {
      const u = new URL(url);
      calls.push(u.hostname + (u.searchParams.get("format") || ""));
      if (u.hostname === "html.duckduckgo.com") {
        return new Response(rows.map(([title, link]) => '<a class="result__a" href="' + esc(link) + '">' + esc(title) + '</a>').join(""));
      }
      if (u.hostname === "lite.duckduckgo.com") {
        return new Response(rows.map(([title, link]) => '<a rel="nofollow" href="' + esc(link) + '" class="result-link">' + esc(title) + '</a>').join(""));
      }
      if (u.searchParams.get("format") === "rss") {
        return new Response("<rss><channel>" + rows.map(([title, link]) => "<item><title>" + esc(title) + "</title><link>" + esc(link) + "</link><description></description></item>").join("") + "</channel></rss>");
      }
      return new Response('<ol><li class="b_algo"><h2><a href="https://example.org/moe">Running MoE LLMs locally</a></h2><div class="b_caption"><p>Mixture of experts local inference with 512GB RAM.</p></div></li><li class="b_algo"><h2><a href="https://www.bestbuy.com/">Best Buy</a></h2></li></ol>');
    } });
    const out = await ws.web_search.run({ query, max_results: 10 }, {});
    assert.deepEqual(calls, ["html.duckduckgo.com", "lite.duckduckgo.com", "www.bing.comrss", "www.bing.com"]);
    assert.deepEqual(out.display.searchResults.map((r) => r.url), ["https://example.org/moe"]);
    assert.doesNotMatch(out.content, /Best Buy/);
  }
});
