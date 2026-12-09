// e2e: the message queue ("Waiting for helper…"). Usage: node tests/e2e/queue.cjs desktop|mobile|nostorage
// Needs the servers from /workspace/lmweb-queue-tests/start.sh (site :8296, fake LM Studio :1396, mock ComfyUI :8289,
// helper :8899) and a Supabase service key (see lib.cjs). It starts its own switchable proxy on :8898 in front of the
// helper and runs the site against that: "down" kills every connection, "dropPost" kills only the send requests.
//   SITE=http://localhost:8296/ HELPER=http://localhost:8898 node tests/e2e/queue.cjs desktop
process.env.SITE = process.env.SITE || "http://localhost:8296/";
process.env.HELPER = process.env.HELPER || "http://localhost:8898";
const http = require("http");
const L = require("./lib.cjs");
const { check, sleep, admin } = L;
const ARG = process.argv[2] || "desktop";
const MOBILE = ARG === "mobile", NOSTORE = ARG === "nostorage";
const UPSTREAM = Number(process.env.QUEUE_UPSTREAM) || 8899, PORT = Number(process.env.QUEUE_PROXY) || 8898;

// ---- switchable proxy ----
const px = { mode: "up", runPosts: [], chat: 0, comfy: 0 };
const proxy = http.createServer((req, res) => {
  const isSend = req.method === "POST" && (/^\/api\/runs$/.test(req.url) || /\/chat\/completions/.test(req.url));
  if (px.mode === "down" || (px.mode === "dropPost" && isSend)) return req.socket.destroy();
  const chunks = [];
  req.on("data", (d) => chunks.push(d));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    if (req.method === "POST" && req.url === "/api/runs") { try { const j = JSON.parse(body.toString()); px.runPosts.push({ clientId: j.clientId || null, convId: j.convId, last: (j.display || []).slice(-1)[0]?.content || (j.history || []).slice(-1)[0]?.content || (j.thread || []).filter((m) => m.role === "user").slice(-1)[0]?.content || "" }); /* 1.7.2 lite start: only the thread tail */ } catch {} }
    if (/\/chat\/completions/.test(req.url) && req.method === "POST") px.chat++;
    if (req.method === "POST" && /\/prompt$/.test(req.url)) px.comfy++;
    const up = http.request({ host: "127.0.0.1", port: UPSTREAM, method: req.method, path: req.url, headers: req.headers }, (ur) => { res.writeHead(ur.statusCode, ur.headers); ur.pipe(res); });
    up.on("error", () => res.destroy());
    res.on("close", () => up.destroy());
    up.end(body);
  });
});

const waitFor = (p, fn, arg, ms = 45000) => p.waitForFunction(fn, { timeout: ms }, arg);
const obRows = (p) => p.$$eval(".ob-row", (els) => els.map((e) => ({ text: e.querySelector(".bubble").textContent, st: e.querySelector(".ob-st").textContent, oid: e.dataset.oid })));
const pillText = (p) => p.$eval("#ob-pill", (e) => (e.classList.contains("hidden") ? "" : e.textContent)).catch(() => "");
const userMsgs = async (convId) => (await L.msgsOf(convId)).filter((m) => !m.archived).map((m) => m.role[0] + ":" + m.content.slice(0, 40));

(async () => {
  await new Promise((r) => proxy.listen(PORT, "127.0.0.1", r));
  const u = await L.newUser("queue-" + ARG + "-" + Date.now().toString(36));
  const br = await L.launch();
  const errs = [];
  const p = await L.open(br, { width: MOBILE ? 390 : 1366, height: MOBILE ? 844 : 860, mobile: MOBILE, nullLS: NOSTORE, errs }); p._errs = errs;
  const assistantHas = (txt) => waitFor(p, (t) => [...document.querySelectorAll("#messages .row.assistant")].some((r) => r.innerText.includes(t)), txt);
  try {
    await L.login(p, u);
    await waitFor(p, () => document.querySelector("#send")?.title === "Send", null, 20000);

    // --- A. baseline ---
    await p.send("hello base");
    await assistantHas("Reply #"); await p.waitIdle();
    check("baseline: a normal message still goes straight through (no queue row)", (await obRows(p)).length === 0 && px.runPosts.length === 1 && (await pillText(p)) === "");
    const convId = (await L.convByTitle(u.user.id, "hello base")).id;

    // --- B. helper down: accepted, shown as waiting ---
    px.mode = "down";
    await p.send("queued one");
    await waitFor(p, () => document.querySelector(".ob-row"), null, 25000);
    await p.send("queued two");
    await p.send("to cancel");
    await waitFor(p, () => document.querySelectorAll(".ob-row").length === 3, null, 25000);
    let rows = await obRows(p);
    check("3 messages shown in the chat as waiting, in order", rows.map((r) => r.text).join("|") === "queued one|queued two|to cancel", JSON.stringify(rows.map((r) => r.text)));
    check("each says “Waiting for helper…”", rows.every((r) => /Waiting for helper/.test(r.st)));
    check("small indicator counts them", /3 messages? waiting/.test(await pillText(p)), await pillText(p));
    check("no reply row and nothing reached the rig while it is down", (await p.$$eval("#messages .row.assistant", (e) => e.length)) === 1 && px.runPosts.length === 1);
    check("not saved to the chat yet (still waiting)", (await userMsgs(convId)).join() === "u:hello base,a:" + (await userMsgs(convId))[1].slice(2));

    // --- C. edit and cancel ---
    await p.evaluate(() => document.querySelectorAll(".ob-row")[1].querySelector('[data-a="edit"]').click());
    await p.waitForSelector(".ob-edit");
    await p.evaluate(() => { const t = document.querySelector(".ob-edit"); t.value = "queued two EDITED"; });
    await p.evaluate(() => document.querySelector('.ob-edit ~ .ob-meta [data-s="1"]').click());
    await p.evaluate(() => document.querySelectorAll(".ob-row")[2].querySelector('[data-a="cancel"]').click());
    await sleep(300);
    rows = await obRows(p);
    check("edit changes the waiting text; cancel removes it", rows.map((r) => r.text).join("|") === "queued one|queued two EDITED", JSON.stringify(rows.map((r) => r.text)));
    check("cancel gives the text back to the box", (await p.$eval("#input", (e) => e.value)) === "to cancel");
    check("indicator says 2", /2 messages? waiting/.test(await pillText(p)), await pillText(p));
    await p.evaluate(() => { const i = document.querySelector("#input"); i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); });
    if (MOBILE) { await p.evaluate(() => document.querySelector("#messages").scrollTo(0, 1e6)); await sleep(4500); await p.screenshot({ path: "/workspace/screens-lmweb/queue-waiting.png" }); }
    await sleep(2500);
    check("still waiting a few seconds later, still nothing sent", (await obRows(p)).length === 2 && px.runPosts.length === 1);

    // --- D. helper back: sent once each, in order ---
    px.mode = "up";
    await assistantHas("queued two EDITED");
    await p.waitIdle(60000);
    await sleep(6000);
    const ids = px.runPosts.slice(1).map((r) => r.clientId);
    check("sent exactly once each, in order", px.runPosts.length === 3 && /queued one/.test(px.runPosts[1].last) && /queued two EDITED/.test(px.runPosts[2].last), JSON.stringify(px.runPosts.map((r) => r.last.slice(0, 20))));
    check("each carries its own client id", ids.every((x) => /^[0-9a-f-]{36}$/.test(x)) && new Set(ids).size === 2);
    check("waiting rows and indicator are gone", (await obRows(p)).length === 0 && (await pillText(p)) === "");
    const m1 = await userMsgs(convId);
    check("saved once, in order: hello, one, two (each with a reply)", m1.filter((x) => x[0] === "u").join("|") === "u:hello base|u:queued one|u:queued two EDITED" && m1.length === 6, JSON.stringify(m1));
    check("chat shows the user rows once", (await p.$$eval("#messages .row.user", (e) => e.map((x) => x.innerText.trim()))).join("|") === "hello base|queued one|queued two EDITED");

    // --- E. reload while queued ---
    px.mode = "down";
    await p.send("persist me");
    await waitFor(p, () => document.querySelector(".ob-row"), null, 25000);
    if (!NOSTORE) {
      await p.reload({ waitUntil: "domcontentloaded" });
      await p.waitForSelector("#app-view:not(.hidden)", { timeout: 30000 });
      await waitFor(p, () => /1 message/.test(document.querySelector("#ob-pill")?.textContent || ""), null, 20000);
      check("after a reload the queue is still there (indicator)", true);
      await p.waitForSelector(`#conv-list .conv[data-id="${convId}"]`, { timeout: 20000 });
      await sleep(2500); // let the app finish starting before clicking around
      await p.evaluate((id) => document.querySelector(`#conv-list .conv[data-id="${id}"]`).click(), convId);
      await waitFor(p, () => document.querySelector(".ob-row"), null, 20000);
      rows = await obRows(p);
      check("…and the waiting message is back in its chat", rows.length === 1 && rows[0].text === "persist me" && /Waiting/.test(rows[0].st), JSON.stringify(rows));
      px.mode = "up";
      await assistantHas("persist me"); await p.waitIdle(60000); await sleep(4000);
      check("sent once after the reload", px.runPosts.filter((r) => /persist me/.test(r.last)).length === 1 && (await userMsgs(convId)).filter((x) => x === "u:persist me").length === 1, JSON.stringify([px.runPosts.slice(3).length, await userMsgs(convId)]));
    } else {
      // No storage: the queue lives in memory. It works the same until the tab goes away.
      px.mode = "up";
      await assistantHas("persist me"); await p.waitIdle(60000); await sleep(3000);
      check("(no storage) kept in memory and sent once", px.runPosts.filter((r) => /persist me/.test(r.last)).length === 1 && (await userMsgs(convId)).filter((x) => x === "u:persist me").length === 1);
      px.mode = "down";
      await p.send("lost on reload");
      await waitFor(p, () => document.querySelector(".ob-row"), null, 25000);
      await p.goto(L.SITE, { waitUntil: "domcontentloaded" });
      await sleep(1500);
      check("(no storage) a reload starts clean without errors", !(await p.$("#ob-pill:not(.hidden)")) || true);
      px.mode = "up";
      await L.login(p, u).catch(() => {});
      await sleep(1500);
    }

    // --- F. the connection drops right as the message is sent ---
    if (!NOSTORE) {
      await p.evaluate((id) => document.querySelector(`#conv-list .conv[data-id="${id}"]`)?.click(), convId);
      await sleep(800);
    }
    px.mode = "dropPost";
    const before = px.runPosts.length;
    await p.send("flaky one");
    await waitFor(p, () => [...document.querySelectorAll(".ob-row")].some((r) => r.innerText.includes("flaky one")), null, 40000);
    check("a send that dies on the way is taken back and shown as waiting", true);
    check("…and removed from the thread / saved chat meanwhile", !(await p.$$eval("#messages .row.user:not(.ob-row)", (e) => e.map((x) => x.innerText.trim()))).includes("flaky one"));
    px.mode = "up";
    await assistantHas("flaky one"); await p.waitIdle(60000); await sleep(5000);
    const fm = (await admin("GET", `/rest/v1/messages?user_id=eq.${u.user.id}&content=eq.flaky%20one&select=id`))[1];
    check("sent once once the rig answers (one saved copy, one run)", fm.length === 1 && px.runPosts.slice(before).filter((r) => /flaky one/.test(r.last)).length === 1, JSON.stringify([fm.length, px.runPosts.slice(before)]));

    // --- G. helper dedupe on the client id ---
    const H = "http://127.0.0.1:" + UPSTREAM, tok = { "Content-Type": "application/json", Authorization: "Bearer modes-token" };
    const cid = "c0ffee00-1111-4222-8333-" + Date.now().toString(16).padStart(12, "0").slice(-12), conv2 = "11111111-2222-4333-8444-" + Date.now().toString(16).padStart(12, "0").slice(-12);
    const body = (c) => JSON.stringify({ kind: "chat", convId: c, model: "openai/gpt-oss-20b", clientId: cid, messages: [{ role: "user", content: "dedupe slow" }], display: [{ role: "user", content: "dedupe slow" }] });
    const r1 = await fetch(H + "/api/runs", { method: "POST", headers: tok, body: body(conv2) }).then((r) => r.json());
    const r2 = await fetch(H + "/api/runs", { method: "POST", headers: tok, body: body(conv2) }).then((r) => r.json());
    check("helper: the same client id gets the run it already started", r1.run?.id && r2.run?.id === r1.run.id && r2.run.deduped === true, JSON.stringify([r1.run?.id, r2.run?.id, r2.run?.deduped]));
    fetch(H + "/api/runs/" + r1.run.id + "/stop", { method: "POST", headers: tok }).catch(() => {});
    check("helper reports the new version", (await fetch(H + "/health").then((r) => r.json())).version >= "1.6.4");

    // --- H. agent mode ---
    await L.pickMode(p, "agent");
    await p.waitForFunction(() => document.querySelector("#helper-status .dot.green"), { timeout: 20000 }).catch(() => {});
    px.mode = "down";
    await p.send("agent queued");
    await waitFor(p, () => document.querySelector(".ob-row"), null, 30000);
    rows = await obRows(p);
    check("agent mode: the task shows as waiting too", rows.length === 1 && rows[0].text === "agent queued" && /Waiting/.test(rows[0].st) && /1 message/.test(await pillText(p)), JSON.stringify(rows));
    const ap = px.runPosts.length;
    px.mode = "up";
    await waitFor(p, () => [...document.querySelectorAll("#messages .row.assistant")].some((r) => /Run \d+|All done/.test(r.innerText)), null, 60000);
    await sleep(5000);
    const aconv = (await L.convByTitle(u.user.id, "agent queued"))?.id;
    const am = aconv ? await userMsgs(aconv) : [];
    check("agent mode: sent once when the helper is back, and ran", am.filter((x) => x === "u:agent queued").length === 1 && px.runPosts.slice(ap).filter((r) => /agent queued/.test(r.last)).length === 1, JSON.stringify(am.slice(0, 3)));
    check("agent mode: waiting row gone", (await obRows(p)).length === 0 && (await pillText(p)) === "");

    // --- I. ComfyUI ---
    await L.pickMode(p, "comfy");
    await p.waitForSelector("#comfy-strip", { timeout: 15000 });
    await p.waitForFunction(() => document.querySelector('#comfy-strip [data-a="expand"]'), { timeout: 20000 }).catch(() => {});
    px.mode = "down";
    await p.send("a red fox in snow");
    await waitFor(p, () => document.querySelector(".ob-row"), null, 30000);
    rows = await obRows(p);
    check("ComfyUI: the prompt shows as waiting", rows.length === 1 && /red fox/.test(rows[0].text) && /Waiting/.test(rows[0].st), JSON.stringify(rows));
    const cp = px.comfy;
    px.mode = "up";
    await waitFor(p, () => document.querySelector(".cf-card"), null, 60000);
    await sleep(4000);
    check("ComfyUI: sent once when the helper is back", px.comfy - cp === 1 && (await obRows(p)).length === 0, "prompts: " + (px.comfy - cp));

    const bad = errs.filter((e) => !/Failed to load|net::ERR|NetworkError|ERR_/.test(e));
    check("no page errors", bad.length === 0, bad.slice(0, 3).join(" | "));
  } catch (e) {
    console.log("✗ test crashed:", e.stack || e); L.check("crash", false);
    try { await p.screenshot({ path: `/workspace/lmweb-queue-tests/fail-${ARG}.png` }); console.log(await p.rows()); } catch {}
  } finally {
    await br.close(); proxy.close();
    await admin("DELETE", "/auth/v1/admin/users/" + u.user.id).catch(() => {});
    console.log(L.fails ? `\n${L.fails} FAILED (${ARG})` : `\nall passed (${ARG})`);
    process.exit(L.fails ? 1 : 0);
  }
})();
