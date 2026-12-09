// e2e (helper 1.7.0, serverLoops): multi-step work runs on the rig; the page sends one request and reads one stream.
// Usage: R=<repo> tests/e2e/server-loops-harness/start.sh, then node tests/e2e/server-loops.cjs desktop|mobile|nostorage
// 1. an agent task with 3 tool calls: page→helper task requests on the rig path vs the in-tab loop (older helper)
// 2. the phone drops off mid-task (offline 6 s): the task keeps going on the rig, the page reattaches from where it was
// 3. Continue a stopped reply: runs on the rig (one request), appended to the same message
// 4. reload while a reply streams: the thread comes back from the account, the reply lands once
// 5. no polling while idle (the run list is pushed), no native dialogs, no page errors
process.env.SITE ||= "http://localhost:8796/"; process.env.HELPER ||= "http://localhost:9190";
const L = require("./lib.cjs");
const MODE = process.argv[2] || "desktop";
const MOBILE = /mobile/.test(MODE), NOSTORE = /nostorage/.test(MODE);
const { check, sleep } = L;
const view = (errs, extra = {}) => (MOBILE ? { width: 390, height: 844, mobile: true, errs, nullLS: NOSTORE, ...extra } : { width: 1366, height: 860, errs, nullLS: NOSTORE, ...extra });
const TASK_RE = /\/api\/runs$|\/api\/runs\/[\w-]+\/events|\/v1\/chat\/completions|\/api\/tools\/call|\/api\/images\/loras|\/api\/runs\/[\w-]+$/;
function track(p) {
  const reqs = [];
  p.on("request", (r) => { const u = r.url(); if (u.startsWith(L.HELPER) && r.method() !== "OPTIONS") reqs.push({ path: u.slice(L.HELPER.length), method: r.method(), body: r.postData() || "", t: Date.now() }); });
  return reqs;
}
async function newChat(p) {
  if (MOBILE) await p.evaluate(() => document.querySelector("#sidebar")?.classList.add("open"));
  await p.evaluate(() => document.querySelector("#new-chat")?.click()); await sleep(800);
  if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.remove("open"); document.querySelector("#scrim")?.classList.remove("open"); });
}
async function waitDb(fn, ms = 60000) { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return null; await sleep(1000); } }
async function agentTask(p, u, reqs, text) {
  await L.pickMode(p, "agent"); await sleep(2000);
  const mark = reqs.length;
  await p.send(text);
  const conv = await waitDb(async () => L.convByTitle(u.user.id, text.slice(0, 12)));
  const done = conv && await waitDb(async () => { const m = await L.msgsOf(conv.id); return m.some((x) => x.role === "assistant" && /All done/.test(x.content)) ? m : null; }, 90000);
  await sleep(1500);
  return { conv, msgs: done || [], task: reqs.slice(mark).filter((r) => TASK_RE.test(r.path.split("?")[0])) };
}
(async () => {
  const br = await L.launch(); const errs = [], dialogs = [];
  const u = await L.newUser("sl-" + MODE), u2 = await L.newUser("sl2-" + MODE);
  const p = await L.open(br, view(errs));
  p.setDefaultTimeout(60000);
  p.on("dialog", async (d) => { dialogs.push(d.type() + ": " + d.message().slice(0, 80)); await d.dismiss().catch(() => {}); });
  const reqs = track(p);
  await L.login(p, u); await sleep(2500);
  check("the page sees helper 1.7.0 serverLoops", await p.evaluate(() => !!window.LMW.serverLoops));

  // 1. rig path
  const a = await agentTask(p, u, reqs, "tools=3 rig task");
  const tools = a.msgs.filter((m) => m.role === "tool");
  const kinds = a.task.map((r) => r.method + " " + r.path.split("?")[0].replace(/[0-9a-f-]{36}/g, ":id"));
  const nTask = a.task.filter((r) => !/^GET \/api\/runs\/:id$/.test(r.method + " " + r.path.split("?")[0].replace(/[0-9a-f-]{36}/g, ":id"))).length;
  check("agent task with 3 tool calls ran on the rig", tools.length === 3 && !kinds.some((k) => /completions|tools\/call/.test(k)), kinds.join(", "));
  check(`rig path: ${nTask} task request(s) from the page (start + one stream)`, nTask === 2, kinds.join(", "));
  const startReq = a.task.find((r) => r.method === "POST" && /\/api\/runs$/.test(r.path));
  check("no LoRA-list round trip before the task; screenshots asked for by reference", !a.task.some((r) => /images\/loras/.test(r.path)) && /"imgRefs":true/.test(startReq?.body || ""));

  // ... vs the old in-tab loop (helper without runs)
  const errs2 = [];
  const ctx2 = await br.createBrowserContext();
  const p2 = await L.open(ctx2, view(errs2, { intab: true }));
  const reqs2 = track(p2);
  await L.login(p2, u2); await sleep(2500);
  const b = await agentTask(p2, u2, reqs2, "tools=3 tab task");
  const loop = b.task.filter((r) => /completions|tools\/call/.test(r.path));
  check(`in-tab loop: ${loop.length} round trips for the same task (rig path: ${nTask})`, loop.length === 7, b.task.map((r) => r.path.split("?")[0]).join(", "));
  await ctx2.close();

  // 2. drop off mid-task
  const mark2 = reqs.length;
  await L.pickMode(p, "agent"); await sleep(1500); await newChat(p);
  const cdp = await p.target().createCDPSession();
  await p.send("tools=4 offline task");
  const conv2 = await waitDb(async () => L.convByTitle(u.user.id, "tools=4 offl"));
  if (!conv2) throw new Error("the offline task's conversation never appeared");
  await waitDb(async () => (await L.msgsOf(conv2.id)).some((m) => m.role === "tool") || null, 30000);
  await cdp.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await sleep(6000);
  const whileAway = (await L.msgsOf(conv2.id)).filter((m) => m.role === "tool").length;
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  const fin = await waitDb(async () => { const m = await L.msgsOf(conv2.id); return m.some((x) => x.role === "assistant" && /All done/.test(x.content)) ? m : null; }, 60000);
  await sleep(5000);
  const evReqs = reqs.slice(mark2).filter((r) => /\/events/.test(r.path)).map((r) => Number((r.path.match(/after=(\d+)/) || [])[1]));
  check("the task kept going on the rig while the page was offline", whileAway >= 2 && fin && fin.filter((m) => m.role === "tool").length === 4, `tool results while away: ${whileAway}`);
  check("the page reattached from where it was (after=N>0)", evReqs.length >= 2 && evReqs.slice(1).some((n) => n > 0), JSON.stringify(evReqs));
  const shown = await p.evaluate(() => ({ done: (document.querySelector("#messages").innerText.match(/All done/g) || []).length }));
  check("after reconnecting the page shows the finished task once", shown.done === 1, JSON.stringify(shown));

  // 3. Continue a stopped reply on the rig
  await L.pickMode(p, "chat"); await sleep(1000);
  if (MOBILE) await p.evaluate(() => document.querySelector("#sidebar")?.classList.add("open"));
  await p.evaluate(() => document.querySelector("#new-chat")?.click()); await sleep(800);
  if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.remove("open"); document.querySelector("#scrim")?.classList.remove("open"); });
  await p.send("slow story please"); await sleep(4500);
  await p.evaluate(() => document.querySelector("#send")?.click());
  await p.waitIdle(30000); await sleep(2500);
  const conv3 = await L.convByTitle(u.user.id, "slow story");
  const before = (await L.msgsOf(conv3.id)).filter((m) => m.role === "assistant");
  const mark3 = reqs.length;
  const clicked = await p.evaluate(() => { const rows = [...document.querySelectorAll("#messages .conv-pane > .row.assistant")]; const b = rows.at(-1)?.querySelector('[data-act="cont"]'); if (!b) return false; b.click(); return true; });
  await sleep(1500); await p.waitIdle(60000); await sleep(3000);
  const after = (await L.msgsOf(conv3.id)).filter((m) => m.role === "assistant");
  const cReqs = reqs.slice(mark3).filter((r) => TASK_RE.test(r.path.split("?")[0]));
  check("stopped reply has a Continue button", clicked && before.length === 1 && before[0].meta?.partial, JSON.stringify(before.map((m) => m.meta)));
  check("Continue ran on the rig (one start + one stream, no in-tab model call)", cReqs.some((r) => r.method === "POST" && /"cont":\{/.test(r.body)) && !cReqs.some((r) => /completions/.test(r.path)), cReqs.map((r) => r.method + " " + r.path.split("?")[0]).join(", "));
  check("the continuation is appended to the same message", after.length === 1 && after[0].id === before[0]?.id && after[0].content.startsWith(before[0].content.replace(/\s+$/, "").slice(0, 40)) && /Reply #\d+ to: Continue exactly/.test(after[0].content), JSON.stringify(after.map((m) => m.content.slice(-60))));
  check("the page shows the continued reply", /Reply #\d+ to: Continue exactly/.test(await p.text()));

  // 4. reload mid-reply (the reattach loads the thread from the account)
  if (MOBILE) await p.evaluate(() => document.querySelector("#sidebar")?.classList.add("open"));
  await p.evaluate(() => document.querySelector("#new-chat")?.click()); await sleep(800);
  if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.remove("open"); document.querySelector("#scrim")?.classList.remove("open"); });
  await p.send("first message"); await p.waitIdle(30000); await sleep(1500);
  await p.send("slow reload check"); await sleep(3000);
  // (no-storage device: a reload signs out, so sign in again; the run is picked up the same way)
  if (NOSTORE) { await L.login(p, u); await sleep(3000); } else { await p.reload({ waitUntil: "domcontentloaded" }); await sleep(5000); }
  const conv4 = await L.convByTitle(u.user.id, "first message");
  await p.evaluate((id) => document.querySelector(`#conv-list .conv[data-id="${id}"]`)?.click(), conv4?.id);
  await waitDb(async () => (await L.msgsOf(conv4.id)).some((m) => m.role === "assistant" && /w69/.test(m.content)) || null, 60000);
  await sleep(3000);
  const rows = await p.rows();
  const t4 = rows.map((r) => r.text).join(" | ");
  check("after reload: earlier messages, the prompt and the finished reply each show once", rows.filter((r) => /user/.test(r.cls) && /first message/.test(r.text)).length === 1 && rows.filter((r) => /user/.test(r.cls) && /slow reload check/.test(r.text)).length === 1 && ((await p.text()).match(/w69/g) || []).length === 1 && rows.filter((r) => /assistant/.test(r.cls)).length === 2, JSON.stringify({ rows: rows.map((r) => r.cls.replace(/\s+/g, ".")), w69: ((await p.text()).match(/w69/g) || []).length, tail: (await p.text()).slice(-160) }));

  // 5. idle: no polling
  const mark5 = reqs.length; await sleep(25000);
  const idle = reqs.slice(mark5).map((r) => r.path.split("?")[0]);
  const polls = idle.filter((x) => /^\/api\/runs$|^\/api\/session$/.test(x));
  check(`idle 25 s: ${polls.length} run-list/session polls (was ~6-12 at 4-15 s)`, polls.length <= 1 && reqs.some((r) => /\/api\/runs\/watch/.test(r.path)), idle.join(", "));
  check("no native dialogs", !dialogs.length, dialogs.join(" | "));
  check("no page errors", !errs.length && !errs2.length, [...errs, ...errs2].slice(0, 5).join(" | "));
  await br.close();
  console.log(L.fails ? `\n${L.fails} FAILED` : "\nall passed");
  process.exit(L.fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
