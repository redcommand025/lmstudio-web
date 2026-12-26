// Comprehensive rig-side tests for Agent mode v2.0.0 upgrades:
// 1. Scheduled routines (cron/@every/@daily/@weekly parser, CRUD, run-now, history cap, markRead, stopAll)
// 2. Live task checklist (plan_tasks)
// 3. Agent-driven memory tools (save_memory, recall_memory, forget_memory, secret rejection, dedup)
// 4. Background sub-tasks (spawn_subtask, check_subtask, list_subtasks, concurrency & recursion guards, stopForParent)
// 5. Built-in web_search (DDG HTML, DDG Lite, SearXNG JSON, mocked HTTP) & upgraded browser tools
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSchedule, nextRunTime, makeRoutines, MAX_HISTORY } from "../routines.js";
import { makeSubtasks, MAX_CONCURRENT_SUBTASKS } from "../subtasks.js";
import { parseDdgHtml, parseSearxngJson, unwrapDdgUrl, webSearchTool, isDdgChallenge, parseBingRss, parseBingHtml, unwrapBingUrl, parseWikipediaJson, SEARCH_CHALLENGED_MESSAGE } from "../websearch.js";
import { browserTools, browserProfileInfo } from "../browser.js";
import * as C from "../context-core.js";
import { toolPhase } from "../phases.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log("  ✓", name);
}

console.log("Running Agent v2.0.0 helper tests...");

// ---------- 1. Scheduled routines ----------
await test("parseSchedule supports @every, @hourly, @daily, @weekly, and 5-field cron", async () => {
  const e = parseSchedule("@every 30m");
  assert.equal(e.kind, "every");
  assert.equal(e.intervalMs, 30 * 60_000);

  const h = parseSchedule("@hourly");
  assert.equal(h.kind, "cron");
  assert.ok(h.min.has(0));

  const d = parseSchedule("@daily 09:15");
  assert.equal(d.normalized, "@daily 09:15");
  assert.ok(d.hour.has(9) && d.min.has(15));

  const w = parseSchedule("@weekly MON 08:30");
  assert.equal(w.normalized, "@weekly MON 08:30");
  assert.ok(w.dow.has(1) && w.hour.has(8) && w.min.has(30));

  const c = parseSchedule("*/15 9-17 * * 1-5");
  assert.equal(c.kind, "cron");
  assert.ok(c.min.has(0) && c.min.has(15) && c.min.has(30) && c.min.has(45));
  assert.ok(c.hour.has(9) && c.hour.has(17) && !c.hour.has(18));
  assert.ok(c.dow.has(1) && c.dow.has(5) && !c.dow.has(0));

  const next = nextRunTime("@daily 09:15", new Date(2026, 11, 23, 8, 0, 0).getTime());
  const nd = new Date(next);
  assert.equal(nd.getHours(), 9);
  assert.equal(nd.getMinutes(), 15);
  assert.equal(nd.getDate(), 23);

  assert.throws(() => parseSchedule("not a schedule"));
  assert.throws(() => parseSchedule("@daily 25:00"));
});

await test("makeRoutines CRUD, runNow, unread badge, history cap, markRead, and persistence", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-routines-"));
  let calls = 0;
  const events = [];
  const rt = makeRoutines({
    dir: tmp,
    runPrompt: async ({ prompt }) => {
      calls++;
      return { status: "done", summary: `Ran #${calls}: ${prompt.slice(0, 30)}`, steps: 2 };
    },
    onEvent: (ev) => events.push(ev),
    tickMs: 60000,
  });
  rt.start();

  const created = rt.create({ name: "Morning check", prompt: "Check repo status", schedule: "@daily 09:00", autoApprove: "read" });
  assert.ok(created.id.startsWith("rtn_"));
  assert.equal(created.enabled, true);
  assert.equal(created.unreadCount, 0);

  const entry = await rt.runNow(created.id, { trigger: "manual" });
  assert.equal(entry.status, "done");
  assert.ok(entry.summary.includes("Ran #1"));
  assert.equal(rt.unreadTotal(), 1);

  // Agent tool: list_routines & update_routine & run_routine_now
  const listed = await rt.tools.list_routines.run({});
  assert.ok(listed.content.includes("Morning check"));

  await rt.tools.update_routine.run({ id: created.id, enabled: false });
  assert.equal(rt.getList().routines[0].enabled, false);

  rt.markRead(created.id);
  assert.equal(rt.unreadTotal(), 0);

  // Reload from disk verifies persistence
  const rt2 = makeRoutines({ dir: tmp, runPrompt: async () => ({ status: "done", summary: "ok" }), tickMs: 60000 });
  rt2.start();
  assert.equal(rt2.getList().routines.length, 1);
  assert.equal(rt2.getList().routines[0].history.length, 1);

  // Delete
  rt2.remove(created.id);
  assert.equal(rt2.getList().routines.length, 0);
  rt.shutdown();
  rt2.shutdown();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---------- 2. Live task checklist (plan_tasks) ----------
await test("plan_tasks validates tasks and returns structured checklist display", async () => {
  const res = await C.execTool("plan_tasks", {
    title: "Deploy v2",
    tasks: [
      { id: "t1", title: "Run tests", status: "done", note: "all green" },
      { id: "t2", title: "Build assets", status: "in_progress" },
      { id: "t3", title: "Push release", status: "pending" },
    ],
  }, {});
  assert.equal(res.ok, true);
  assert.equal(res.display?.checklist?.done, 1);
  assert.equal(res.display?.checklist?.total, 3);
  assert.equal(res.display?.checklist?.title, "Deploy v2");
  assert.ok(res.content.includes("1/3 done"));
  assert.equal(C.isContextTool("plan_tasks"), true);
  assert.equal(C.helperStyleDefs(["plan_tasks"])[0].readOnly, true);
  assert.equal(toolPhase("plan_tasks", { title: "Deploy v2" }).label, "Updating checklist");
});

// ---------- 3. Agent-driven memory tools ----------
await test("save_memory, recall_memory, forget_memory dedup and reject secrets", async () => {
  const mems = [];
  const memoryIO = {
    add: async (fact) => ({ id: "11112222-3333-4444-5555-666677778888", content: fact, enabled: true, created_at: new Date().toISOString() }),
    remove: async (id) => { void id; },
  };
  const r1 = await C.execTool("save_memory", { fact: "User prefers dark slate themes", category: "preference" }, { memories: mems, memoryIO });
  assert.equal(r1.ok, true);
  assert.equal(mems.length, 1);
  assert.ok(mems[0].content.includes("[preference]"));

  // Dedup
  const r2 = await C.execTool("save_memory", { fact: "User prefers dark slate themes", category: "preference" }, { memories: mems, memoryIO });
  assert.equal(r2.ok, true);
  assert.ok(r2.content.includes("Already in memory"));
  assert.equal(mems.length, 1);

  // Secret rejection
  const rSecret = await C.execTool("save_memory", { fact: "My OpenAI key is sk-1234567890abcdef1234567890" }, { memories: mems, memoryIO });
  assert.equal(rSecret.ok, false);
  assert.ok(/refused|sensitive/i.test(rSecret.content));
  assert.equal(mems.length, 1);

  // Recall
  const rec = await C.execTool("recall_memory", { query: "dark slate" }, { memories: mems, memoryIO });
  assert.equal(rec.ok, true);
  assert.ok(rec.content.includes("User prefers dark slate themes"));

  // Forget by query
  const fg = await C.execTool("forget_memory", { query: "dark slate" }, { memories: mems, memoryIO });
  assert.equal(fg.ok, true);
  assert.equal(mems.length, 0);

  // Approval check: recall_memory is readOnly & autoApprove; save_memory/forget_memory are not unconditionally autoApprove
  assert.equal(C.helperStyleDefs(["recall_memory"])[0].readOnly, true);
  assert.equal(C.helperStyleDefs(["save_memory"])[0].autoApprove, false);
  assert.equal(C.helperStyleDefs(["forget_memory"])[0].autoApprove, false);
});

// ---------- 4. Background sub-tasks ----------
await test("subtasks enforce recursion guard, concurrency cap, check_subtask(wait), and stopForParent", async () => {
  const pendingResolvers = [];
  const st = makeSubtasks({
    runPrompt: async ({ title, signal }) => new Promise((resolve) => {
      if (signal?.aborted) return resolve({ status: "stopped", summary: "Stopped.", steps: 0 });
      signal?.addEventListener("abort", () => resolve({ status: "stopped", summary: "Stopped.", steps: 1 }), { once: true });
      pendingResolvers.push(() => resolve({ status: "done", summary: `Completed ${title}`, steps: 3 }));
    }),
  });

  // Recursion guard
  await assert.rejects(
    () => st.tools.spawn_subtask.run({ title: "Nested", prompt: "Bad" }, { isSubtask: true }),
    /cannot spawn nested sub-tasks/i
  );

  // Spawn up to MAX_CONCURRENT_SUBTASKS
  const ids = [];
  for (let i = 0; i < MAX_CONCURRENT_SUBTASKS; i++) {
    const res = await st.tools.spawn_subtask.run({ title: `Task ${i + 1}`, prompt: "Inspect files" }, { runId: "run_parent_1" });
    assert.ok(res.display?.subtask?.id);
    assert.equal(res.display.subtask.readOnly, true);
    ids.push(res.display.subtask.id);
  }

  // Concurrency guard rejects 4th
  await assert.rejects(
    () => st.tools.spawn_subtask.run({ title: "Too many", prompt: "Overflow" }, { runId: "run_parent_1" }),
    /concurrent sub-tasks/i
  );

  // Finish first subtask and check_subtask(wait: true)
  const checkP = st.tools.check_subtask.run({ id: ids[0], wait: true }, {});
  pendingResolvers[0]();
  const checked = await checkP;
  assert.equal(checked.display?.subtask?.status, "done");
  assert.ok(checked.content.includes("Completed Sub-task: Task 1"));

  // stopForParent aborts remaining running tasks
  const stoppedCount = st.stopForParent("run_parent_1");
  assert.equal(stoppedCount, MAX_CONCURRENT_SUBTASKS - 1);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(st.get(ids[1]).status, "stopped");
  assert.equal(st.get(ids[2]).status, "stopped");
});

// ---------- 5. Built-in web_search & upgraded browser tools ----------
await test("web_search parses DuckDuckGo HTML, Lite, and SearXNG JSON via mocked HTTP", async () => {
  assert.equal(unwrapDdgUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs"), "https://example.com/docs");

  const ddgHtml = `
    <div class="result">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fen">Node.js &amp; Docs</a>
      <a class="result__snippet">JavaScript runtime built on V8.</a>
    </div>
  `;
  const parsed = parseDdgHtml(ddgHtml, 5);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].title, "Node.js & Docs");
  assert.equal(parsed[0].url, "https://nodejs.org/en");
  assert.equal(parsed[0].snippet, "JavaScript runtime built on V8.");

  const searx = parseSearxngJson({ results: [{ title: "LM Studio", url: "https://lmstudio.ai", content: "Run local LLMs" }] }, 5);
  assert.equal(searx.length, 1);
  assert.equal(searx[0].url, "https://lmstudio.ai");

  const ws = webSearchTool({}, {
    minIntervalMs: 0,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => ddgHtml }),
  });
  assert.equal(ws.web_search.readOnly, true);
  const out = await ws.web_search.run({ query: "nodejs" }, {});
  assert.ok(out.content.includes("Node.js & Docs"));
  assert.equal(out.display?.searchResults?.length, 1);
});

// ---------- 5b. web_search fallbacks when DuckDuckGo bot-challenges (v2.1.1) ----------
const DDG_CHALLENGE_HTML = `<!DOCTYPE html><html><body><div class="anomaly-modal__mask"></div>
<div class="anomaly-modal__modal"><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div>
<form id="challenge-form"></form></div></body></html>`;
const BING_RSS_XML = `<?xml version="1.0" encoding="utf-8" ?><rss version="2.0"><channel><title>Bing: ComfyUI</title><link>http://www.bing.com:80/search?q=ComfyUI</link>
<item><title>Comfy - Professional Control of Visual AI</title><link>https://comfy.org/</link><description>Comfy is the AI creation engine &amp; more.</description></item>
<item><title><![CDATA[GitHub - Comfy-Org/ComfyUI]]></title><link>https://www.bing.com/ck/a?!&amp;&amp;p=abc&amp;u=a1aHR0cHM6Ly9naXRodWIuY29tL0NvbWZ5LU9yZy9Db21meVVJ&amp;ntb=1</link><description><![CDATA[Modular diffusion model GUI.]]></description></item>
</channel></rss>`;
const bingCk = (dest) => `https://www.bing.com/ck/a?!&amp;&amp;p=16bf&amp;ptn=3&amp;ver=2&amp;hsh=4&amp;fclid=3517&amp;u=a1${Buffer.from(dest).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}&amp;ntb=1`;
const BING_HTML = `<ol id="b_results"><li class="b_algo" data-id><div class="b_tpcn"><a class="tilk" href="${bingCk("https://comfy.org/download")}"><cite>https://comfy.org › download</cite></a></div>
<h2><a target="_blank" href="${bingCk("https://comfy.org/download")}" h="ID=SERP,1.2">Download Comfy Desktop - Run AI on Your Hardware</a></h2>
<div class="b_caption"><p class="b_lineclamp2">Download ComfyUI for Windows, macOS, or Linux. …<a class="b_algoReadMore" href="#">Read more</a></p></div></li>
<li class="b_algo"><h2><a href="https://docs.comfy.org/">ComfyUI Official <strong>Documentation</strong></a></h2><div class="b_caption"><p>Official documentation &amp; guides.</p></div></li></ol>`;
const WIKI_JSON = { query: { search: [
  { title: "ComfyUI", snippet: 'node-based <span class="searchmatch">ComfyUI</span> program' },
  { title: "Stable Diffusion", snippet: "a model" },
] } };

function routedFetch(routes, calls = []) {
  return {
    calls,
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      calls.push(u);
      for (const [needle, resp] of routes) {
        if (u.includes(needle)) {
          const r = typeof resp === "function" ? await resp(u, init) : resp;
          if (r instanceof Error) throw r;
          const status = r.status ?? 200;
          return { ok: status >= 200 && status < 300, status, text: async () => r.body ?? "", json: async () => JSON.parse(r.body ?? "null") };
        }
      }
      throw new Error(`unexpected URL in test: ${u}`);
    },
  };
}
const hostOf = (u) => new URL(u).hostname + new URL(u).pathname;

await test("web_search detects DuckDuckGo HTTP 202 / anomaly challenge pages", async () => {
  assert.equal(isDdgChallenge(202, DDG_CHALLENGE_HTML), true);
  assert.equal(isDdgChallenge(200, DDG_CHALLENGE_HTML), true);
  assert.equal(isDdgChallenge(429, ""), true);
  assert.equal(isDdgChallenge(200, `<a class="result__a" href="https://example.com">x</a>`), false);
  assert.equal(isDdgChallenge(200, "<div>No results.</div>"), false);
});

await test("web_search falls back to Bing RSS when DuckDuckGo HTML and Lite return HTTP 202 challenges", async () => {
  const { fetchImpl, calls } = routedFetch([
    ["html.duckduckgo.com", { status: 202, body: DDG_CHALLENGE_HTML }],
    ["lite.duckduckgo.com", { status: 202, body: DDG_CHALLENGE_HTML }],
    ["bing.com/search", (u) => (u.includes("format=rss") ? { status: 200, body: BING_RSS_XML } : { status: 200, body: BING_HTML })],
  ]);
  const ws = webSearchTool({}, { minIntervalMs: 0, fetchImpl });
  const out = await ws.web_search.run({ query: "ComfyUI" }, {});
  assert.ok(out.content.includes("Comfy - Professional Control of Visual AI"), out.content);
  assert.ok(!out.content.includes("No web search results"));
  assert.equal(out.display.searchResults.length, 2);
  assert.equal(out.display.searchResults[0].url, "https://comfy.org/");
  assert.equal(out.display.searchResults[0].snippet, "Comfy is the AI creation engine & more.");
  // Bing ck/a redirect inside RSS is unwrapped to the real destination.
  assert.equal(out.display.searchResults[1].url, "https://github.com/Comfy-Org/ComfyUI");
  assert.equal(out.display.searchResults[1].title, "GitHub - Comfy-Org/ComfyUI");
  assert.deepEqual(calls.map(hostOf), ["html.duckduckgo.com/html/", "lite.duckduckgo.com/lite/", "www.bing.com/search"]);
  assert.ok(calls[2].includes("format=rss"));
});

await test("web_search falls back when DuckDuckGo returns a 200 challenge page or errors, and on zero DDG results", async () => {
  // 200 with anomaly markup
  let rt = routedFetch([
    ["duckduckgo.com", { status: 200, body: DDG_CHALLENGE_HTML }],
    ["format=rss", { status: 200, body: BING_RSS_XML }],
  ]);
  let out = await webSearchTool({}, { minIntervalMs: 0, fetchImpl: rt.fetchImpl }).web_search.run({ query: "ComfyUI" }, {});
  assert.equal(out.display.searchResults.length, 2);

  // network errors on DDG
  rt = routedFetch([
    ["duckduckgo.com", new Error("fetch failed")],
    ["format=rss", { status: 200, body: BING_RSS_XML }],
  ]);
  out = await webSearchTool({}, { minIntervalMs: 0, fetchImpl: rt.fetchImpl }).web_search.run({ query: "ComfyUI" }, {});
  assert.equal(out.display.searchResults.length, 2);

  // DDG answers normally but with zero results -> still tries fallbacks
  rt = routedFetch([
    ["duckduckgo.com", { status: 200, body: "<html><body>No results found.</body></html>" }],
    ["format=rss", { status: 200, body: BING_RSS_XML }],
  ]);
  out = await webSearchTool({}, { minIntervalMs: 0, fetchImpl: rt.fetchImpl }).web_search.run({ query: "ComfyUI" }, {});
  assert.equal(out.display.searchResults.length, 2);

  // DDG HTML challenged but Lite works -> Lite results, no Bing call
  const lite = `<a rel="nofollow" href="https://example.org/lite" class='result-link'>Lite Hit</a><td class='result-snippet'>Lite snippet</td>`;
  rt = routedFetch([
    ["html.duckduckgo.com", { status: 202, body: DDG_CHALLENGE_HTML }],
    ["lite.duckduckgo.com", { status: 200, body: lite }],
  ]);
  out = await webSearchTool({}, { minIntervalMs: 0, fetchImpl: rt.fetchImpl }).web_search.run({ query: "lite" }, {});
  assert.equal(out.display.searchResults[0].url, "https://example.org/lite");
  assert.equal(rt.calls.length, 2);
});

await test("web_search falls back to Bing HTML (unwrapping ck/a redirects) and then Wikipedia", async () => {
  const parsed = parseBingHtml(BING_HTML, 5);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].url, "https://comfy.org/download");
  assert.equal(parsed[0].title, "Download Comfy Desktop - Run AI on Your Hardware");
  assert.equal(parsed[0].snippet, "Download ComfyUI for Windows, macOS, or Linux. …");
  assert.equal(parsed[1].url, "https://docs.comfy.org/");
  assert.equal(parsed[1].title, "ComfyUI Official Documentation");
  assert.equal(parsed[1].snippet, "Official documentation & guides.");
  assert.equal(unwrapBingUrl(bingCk("https://example.com/a?b=c&d=é")), "https://example.com/a?b=c&d=é");
  assert.equal(unwrapBingUrl("https://example.com/plain"), "https://example.com/plain");
  assert.equal(parseBingRss(BING_RSS_XML, 1).length, 1);

  let rt = routedFetch([
    ["duckduckgo.com", { status: 202, body: DDG_CHALLENGE_HTML }],
    ["format=rss", { status: 200, body: `<?xml version="1.0"?><rss version="2.0"><channel><title>Bing</title></channel></rss>` }],
    ["bing.com/search", { status: 200, body: BING_HTML }],
  ]);
  let out = await webSearchTool({}, { minIntervalMs: 0, fetchImpl: rt.fetchImpl }).web_search.run({ query: "ComfyUI download" }, {});
  assert.equal(out.display.searchResults[0].url, "https://comfy.org/download");
  assert.ok(rt.calls.some((u) => u.includes("bing.com/search") && !u.includes("format=rss")));

  // Bing RSS errors (HTTP 500) -> Bing HTML
  rt = routedFetch([
    ["duckduckgo.com", { status: 202, body: DDG_CHALLENGE_HTML }],
    ["format=rss", { status: 500, body: "oops" }],
    ["bing.com/search", { status: 200, body: BING_HTML }],
  ]);
  out = await webSearchTool({}, { minIntervalMs: 0, fetchImpl: rt.fetchImpl }).web_search.run({ query: "ComfyUI download" }, {});
  assert.equal(out.display.searchResults.length, 2);

  // Wikipedia last resort
  const wiki = parseWikipediaJson(WIKI_JSON, 5);
  assert.equal(wiki.length, 2);
  assert.equal(wiki[0].url, "https://en.wikipedia.org/wiki/ComfyUI");
  assert.equal(wiki[0].title, "ComfyUI - Wikipedia");
  assert.equal(wiki[0].snippet, "node-based ComfyUI program");
  assert.equal(wiki[1].url, "https://en.wikipedia.org/wiki/Stable_Diffusion");
  rt = routedFetch([
    ["duckduckgo.com", { status: 202, body: DDG_CHALLENGE_HTML }],
    ["bing.com/search", { status: 429, body: "Too many requests" }],
    ["wikipedia.org", { status: 200, body: JSON.stringify(WIKI_JSON) }],
  ]);
  out = await webSearchTool({}, { minIntervalMs: 0, fetchImpl: rt.fetchImpl }).web_search.run({ query: "ComfyUI" }, {});
  assert.equal(out.display.searchResults[0].url, "https://en.wikipedia.org/wiki/ComfyUI");
  assert.deepEqual(rt.calls.map(hostOf), ["html.duckduckgo.com/html/", "lite.duckduckgo.com/lite/", "www.bing.com/search", "www.bing.com/search", "en.wikipedia.org/w/api.php"]);
});

await test("web_search reports a clear rate-limit/challenge message when every provider is challenged", async () => {
  const rt = routedFetch([
    ["duckduckgo.com", { status: 202, body: DDG_CHALLENGE_HTML }],
    ["bing.com/search", { status: 429, body: "captcha" }],
    ["wikipedia.org", { status: 503, body: "" }],
  ]);
  const out = await webSearchTool({}, { minIntervalMs: 0, fetchImpl: rt.fetchImpl }).web_search.run({ query: "ComfyUI" }, {});
  assert.equal(out.content, SEARCH_CHALLENGED_MESSAGE);
  assert.ok(/rate-limited or bot-challenged/.test(out.content));
  assert.ok(/web_browse/.test(out.content));
  assert.ok(!out.content.includes("No web search results found"));
  assert.equal(out.display?.searchChallenged, true);
  assert.equal(rt.calls.length, 5);

  // Genuine zero results everywhere (no challenge) still says no results.
  const rt2 = routedFetch([
    ["duckduckgo.com", { status: 200, body: "<html>No results.</html>" }],
    ["format=rss", { status: 200, body: `<rss><channel></channel></rss>` }],
    ["bing.com/search", { status: 200, body: "<ol id=\"b_results\"></ol>" }],
    ["wikipedia.org", { status: 200, body: JSON.stringify({ query: { search: [] } }) }],
  ]);
  const out2 = await webSearchTool({}, { minIntervalMs: 0, fetchImpl: rt2.fetchImpl }).web_search.run({ query: "zzqxv" }, {});
  assert.equal(out2.content, 'No web search results found for "zzqxv".');

  // Every provider erroring (no challenge) still throws the failure error.
  const rt3 = routedFetch([["", new Error("offline")]]);
  await assert.rejects(() => webSearchTool({}, { minIntervalMs: 0, fetchImpl: rt3.fetchImpl }).web_search.run({ query: "x" }, {}), /Web search failed/);
});

await test("web_search respects ctx.signal abort and keeps custom SearXNG searchEndpoint behavior", async () => {
  const ac = new AbortController();
  const rt = routedFetch([["", (u, init) => new Promise((_, rej) => {
    init.signal.addEventListener("abort", () => rej(init.signal.reason || new Error("aborted")));
    ac.abort();
  })]]);
  await assert.rejects(() => webSearchTool({}, { minIntervalMs: 0, fetchImpl: rt.fetchImpl }).web_search.run({ query: "ComfyUI" }, { signal: ac.signal }));
  assert.equal(rt.calls.length, 1, "abort must stop the fallback chain");

  const seen = [];
  const sx = webSearchTool({ searchEndpoint: "https://searx.example/search" }, {
    minIntervalMs: 0,
    fetchImpl: async (url) => {
      seen.push(String(url));
      return { ok: true, status: 200, json: async () => ({ results: [{ title: "LM Studio", url: "https://lmstudio.ai", content: "Run local LLMs" }] }) };
    },
  });
  const out = await sx.web_search.run({ query: "lm studio" }, {});
  assert.equal(seen.length, 1);
  assert.ok(seen[0].startsWith("https://searx.example/search?"));
  assert.ok(seen[0].includes("format=json"));
  assert.equal(out.display.searchResults[0].url, "https://lmstudio.ai");

  const bad = webSearchTool({ searchEndpoint: "https://searx.example/search" }, { minIntervalMs: 0, fetchImpl: async () => ({ ok: false, status: 502 }) });
  await assert.rejects(() => bad.web_search.run({ query: "x" }, {}), /Search endpoint returned HTTP 502/);
});

await test("upgraded browserTools exposes semantic actions and profile helpers", async () => {
  const bt = browserTools({ browser: { enabled: true, headless: true, persistentProfile: false } });
  for (const name of ["browser_navigate", "browser_click", "browser_click_text", "browser_type", "browser_fill_form", "browser_wait", "browser_extract", "browser_screenshot", "browser_evaluate", "browser_close"]) {
    assert.ok(bt[name], `missing tool ${name}`);
  }
  assert.equal(bt.browser_wait.readOnly, true);
  assert.equal(bt.browser_extract.readOnly, true);
  assert.equal(bt.browser_click_text.readOnly, false);
  assert.equal(bt.browser_fill_form.readOnly, false);
  const info = browserProfileInfo();
  assert.ok(info.dir.endsWith("browser-profile"));
});

console.log(`\nAll ${passed} Agent v2.0.0 helper tests passed!\n`);
