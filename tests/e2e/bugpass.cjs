// Bug-pass scenarios: chat switch mid-stream, delete via the on-page dialog, stack save dialog, sign-out → other user.
process.env.SITE ||= "http://localhost:8596/"; process.env.HELPER ||= "http://localhost:8990";
const L = require("./lib.cjs");
const MODE = process.argv[2] || "desktop";
const MOBILE = /mobile/.test(MODE), NOSTORE = /nostorage/.test(MODE);
const { check, sleep } = L;
(async () => {
  const br = await L.launch(); const errs = [], dialogs = [];
  const u = await L.newUser("scen-" + MODE), u2 = await L.newUser("scen2-" + MODE);
  const p = await L.open(br, MOBILE ? { width: 390, height: 844, mobile: true, errs, nullLS: NOSTORE } : { width: 1366, height: 860, errs, nullLS: NOSTORE });
  p.setDefaultTimeout(60000);
  p.on("dialog", async (d) => { dialogs.push(d.type() + ": " + d.message().slice(0, 80)); await d.dismiss().catch(() => {}); });
  const side = async () => { if (MOBILE) { await p.evaluate(() => { document.querySelector("#sidebar")?.classList.add("open"); document.querySelector("#scrim")?.classList.add("open"); }); await sleep(300); } };
  const closeSide = async () => { if (MOBILE) await p.evaluate(() => { document.querySelector("#sidebar")?.classList.remove("open"); document.querySelector("#scrim")?.classList.remove("open"); }); };
  await L.login(p, u);
  // 1. switch chats while a reply streams
  await p.send("slow alpha"); await sleep(2500);
  await side(); await p.click("#new-chat"); await sleep(800); await closeSide();
  await p.send("beta here"); await p.waitIdle(60000); await sleep(9000);
  const convs = (await L.admin("GET", `/rest/v1/conversations?user_id=eq.${u.user.id}&select=id,title`))[1];
  const A = convs.find((c) => /alpha/.test(c.title)), B = convs.find((c) => /beta/.test(c.title));
  const ma = A ? await L.msgsOf(A.id) : [], mb = B ? await L.msgsOf(B.id) : [];
  check("chat A got its full slow reply", ma.some((m) => m.role === "assistant" && /w69/.test(m.content)), JSON.stringify(ma.map((m) => m.role + ":" + String(m.content).slice(-20))));
  check("chat B got its own reply", mb.some((m) => m.role === "assistant" && /to: beta/.test(m.content)) && !mb.some((m) => /w69|alpha/.test(m.content)), JSON.stringify(mb.map((m) => m.role + ":" + String(m.content).slice(0, 30))));
  await side(); await p.evaluate((id) => document.querySelector(`#conv-list .conv[data-id="${id}"]`)?.click(), A?.id); await sleep(2500); await closeSide();
  check("chat A shows its reply after switching back", /w69/.test(await p.text()));
  // 2. delete chat B through the on-page dialog
  await side();
  await p.evaluate((id) => document.querySelector(`#conv-list .conv[data-id="${id}"] [data-act="delete"]`)?.click(), B?.id); await sleep(600);
  check("delete asks on the page", !!(await p.$(".lmw-ask")));
  await p.evaluate(() => document.querySelector('.lmw-ask [data-r="1"]')?.click()); await sleep(2000); await closeSide();
  check("chat B deleted", !((await L.admin("GET", `/rest/v1/conversations?id=eq.${B?.id}&select=id`))[1] || []).length);
  // 3. LoRA stack save (was the last native prompt)
  await L.pickMode(p, "comfy"); await sleep(3000);
  const opened = await p.evaluate(async () => { const C = window.LMWComfy; if (!C) return "no comfy"; const P = C.prefs(); P.params.loras = [{ name: "pixel_art.safetensors", strength: 1, clipStrength: 1 }]; C.savePrefs(); await window.LMWLoras?.load?.(); document.querySelector('#comfy-strip [data-a^="panel"]')?.click(); await new Promise((r) => setTimeout(r, 2500)); C.paint(); await new Promise((r) => setTimeout(r, 800)); const b = document.querySelector('[data-p="stacksave"]'); if (!b) return "no button"; b.click(); return "ok"; });
  await sleep(800);
  check("save stack opens an on-page name box", opened === "ok" && !!(await p.$(".lmw-ask .lmw-ask-in")), opened);
  if (await p.$(".lmw-ask .lmw-ask-in")) { await p.type(".lmw-ask .lmw-ask-in", "My Stack " + MODE); await p.keyboard.press("Enter"); await sleep(2500); }
  const lib = await fetch(L.HELPER + "/api/loras", { headers: { Authorization: "Bearer modes-token" } }).then((r) => r.json());
  check("stack saved on the rig", (lib.stacks || []).some((s) => s.name === "My Stack " + MODE), JSON.stringify((lib.stacks || []).map((s) => s.name)));
  await p.keyboard.press("Escape"); await sleep(500);
  // 4. sign out, sign in as someone else: nothing from the first account shows
  await p.evaluate(() => window.LMW?.setMode?.("chat")); await sleep(800);
  await side(); await p.evaluate(() => document.querySelector("#sign-out").click()); await sleep(2500);
  await p.waitForSelector("#auth-email", { visible: true });
  await p.$eval("#auth-email", (e) => (e.value = "")); await p.$eval("#auth-password", (e) => (e.value = ""));
  await p.type("#auth-email", u2.email); await p.type("#auth-password", u2.pw); await p.click("#auth-submit");
  await p.waitForSelector("#app-view:not(.hidden)"); await sleep(3000);
  const txt = await p.evaluate(() => document.body.innerText);
  check("second account sees nothing of the first", !/alpha|beta here|w69/.test(txt));
  await p.screenshot({ path: `/workspace/screens-lmweb/bugpass-${MODE}.png` });
  console.log("errors:", errs.join("\n") || "none"); console.log("dialogs:", dialogs.join(" | ") || "none");
  check("no page errors", !errs.length); check("no native dialogs", !dialogs.length);
  await br.close(); process.exit(L.fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
