/* LM Studio Web — message queue ("Waiting for helper…").
 * When the rig can't be reached while you send (or the send fails before the rig accepted it), the message is kept here,
 * shown in the chat as waiting (you can edit or cancel it), and sent automatically, in order and one at a time per chat,
 * once the rig answers again. Every message has a client id (the helper 1.6.4+ dedupes runs on it), so it is never sent twice.
 * Kept in browser storage when there is some (per account), else in memory only. Covers chat, agent mode and ComfyUI prompts, and (helper 1.7.5) LoRA Download presses, which show on their card as waiting.
 */
window.__startOutbox = () => {
  "use strict";
  const L = window.LMW;
  if (!L || window.LMWOutbox) return;
  const { state, toast } = L;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => { const r = (Math.random() * 16) | 0; return (c === "x" ? r : (r & 3) | 8).toString(16); }));
  const MAX_AGE = 3 * 86400000;
  let items = [], owner = null, timer = 0, backoff = 2000, lastOk = 0, lastDown = 0, lastNudge = 0, pillEl = null;
  const busy = new Set(); // chats whose queue is being sent right now
  const ck = (i) => i.kind + ":" + (i.conv || "");

  // ---------- storage (account-keyed; memory only when the browser has none) ----------
  const key = () => "lmw-outbox:" + (state.user?.id || "");
  function save() {
    try {
      const rows = items.map(({ id, kind, conv, text, model, level, at, del, body }) => ({ id, kind, conv, text, model, level, at, del, body }));
      if (rows.length) window.safeStorage?.setItem(key(), JSON.stringify(rows)); else window.safeStorage?.removeItem(key());
    } catch {}
  }
  function load() {
    if (!state.user || owner === state.user.id) return;
    owner = state.user.id;
    let rows = [];
    try { rows = JSON.parse(window.safeStorage?.getItem(key()) || "[]"); } catch {}
    const have = new Set(items.map((i) => i.id));
    for (const r of Array.isArray(rows) ? rows : []) {
      if (r && r.id && r.text && r.kind && Date.now() - (r.at || 0) < MAX_AGE && !have.has(r.id)) items.push({ ...r, tries: 0 });
    }
  }

  // ---------- is the rig reachable? ----------
  // Any answer from the rig counts (even an error page); only "no answer" is down. rigApi/rigFetch report here too.
  function seen(ok) {
    if (ok) { const was = lastDown; lastOk = Date.now(); lastDown = 0; if (was && items.length) nudge(); }
    else if (!lastDown) lastDown = Date.now();
  }
  async function probe() {
    const helper = L.rigBase;
    if (!helper && !L.baseUrl()) return true; // nothing set up: the normal error says so
    const ms = window.LMWNet?.slow() ? 9000 : 5000;
    try {
      if (helper) {
        const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), ms);
        try { await fetch(helper + "/health", { signal: ctrl.signal, cache: "no-store" }); } finally { clearTimeout(t); }
      } else await L.rigFetch("/v1/models", { timeout: ms });
      const back = !lastOk || lastDown;
      seen(true);
      if (back && helper) await L.detectRigRuns(true).catch(() => {}); // runs on the rig again (a stale "no" would run the reply in this tab)
      return true;
    } catch (e) {
      if (e && e.kind && e.kind !== "network") { seen(true); return true; } // e.g. a rejected token: it answered
      seen(false); return false;
    }
  }
  async function reachable() { return (Date.now() - lastOk < 5000 && !lastDown) || probe(); }

  // ---------- the queue ----------
  const pending = (conv, kind) => (!!conv || kind === "comfy") && items.some((i) => i.kind === kind && i.conv === (conv || null));
  function add(it, pane) {
    load();
    Object.assign(it, { id: it.id || uuid(), at: Date.now(), tries: 0, conv: it.conv || null });
    items.push(it); save(); if (pane) place(it, pane);
    pill(); schedule(1500);
    return it;
  }
  function drop(it) {
    const i = items.indexOf(it); if (i >= 0) items.splice(i, 1);
    it._row?.remove(); save(); pill();
  }
  const accepted = (it) => { drop(it); reflow(it.conv); };

  // ---------- rows in the chat ----------
  function rowOf(it) {
    const r = document.createElement("div");
    r.className = "row user ob-row"; r.dataset.oid = it.id;
    r.innerHTML = `<div class="bubble"></div><div class="ob-meta"><span class="ob-st" role="status"></span><button type="button" class="ob-b" data-a="edit">Edit</button><button type="button" class="ob-b" data-a="cancel">Cancel</button></div>`;
    r.querySelector(".bubble").textContent = it.text;
    r.addEventListener("click", (e) => { const b = e.target.closest("[data-a]"); if (b && !it.sending) (b.dataset.a === "edit" ? edit : cancel)(it); });
    return r;
  }
  function paintRow(it) {
    const r = it._row; if (!r) return;
    r.classList.toggle("sending", !!it.sending);
    r.querySelector(".ob-st").textContent = it.sending ? "Sending…" : it.err ? "Couldn't send yet: " + it.err : "⏳ Waiting for helper…";
    r.querySelectorAll(".ob-b").forEach((b) => (b.disabled = !!it.sending));
  }
  function place(it, pane) {
    it._row?.remove(); it._pane = pane;
    it._row = rowOf(it); paintRow(it);
    pane.appendChild(it._row);
    if (L.isShown(pane)) { if (it.kind !== "comfy") L.show("#empty", false); const box = L.$("#messages"); box.scrollTop = box.scrollHeight; }
  }
  // Waiting rows stay below everything that is already in (or being added to) the thread.
  function reflow(conv) { for (const i of items) if (i.conv === (conv || null) && i._row?.isConnected) i._row.parentNode.appendChild(i._row); }
  function decorate(pane, conv, kind) {
    load();
    if (!conv && kind !== "comfy") return;
    let any = false;
    for (const it of items) if (it.conv === (conv || null) && (!kind || it.kind === kind) && !it.sending) { any = true; if (it._row?.parentNode !== pane) place(it, pane); }
    if (any) nudge();
  }
  function cancel(it) {
    const text = it.text;
    drop(it);
    const input = L.$("#input");
    if (input && !input.value && (it.conv === state.currentId || (!it.conv && state.mode === "comfy"))) { input.value = text; L.autosize?.(); }
    toast("Cancelled. Nothing was sent.");
  }
  function edit(it) {
    const r = it._row, b = r?.querySelector(".bubble"); if (!b || r.classList.contains("editing-ob")) return;
    r.classList.add("editing-ob");
    const ta = document.createElement("textarea"); ta.className = "ob-edit"; ta.value = it.text; ta.rows = Math.min(8, Math.max(2, it.text.split("\n").length));
    const bar = document.createElement("div"); bar.className = "ob-meta";
    bar.innerHTML = `<button type="button" class="ob-b" data-s="1">Save</button><button type="button" class="ob-b" data-s="0">Discard</button>`;
    b.hidden = true; r.querySelector(".ob-meta").hidden = true; r.append(ta, bar); ta.focus();
    const done = (saveIt) => {
      const v = ta.value.trim();
      if (saveIt && v && !it.sending) { it.text = v; save(); b.textContent = v; }
      ta.remove(); bar.remove(); b.hidden = false; r.querySelector(".ob-meta").hidden = false; r.classList.remove("editing-ob");
    };
    bar.addEventListener("click", (e) => { const x = e.target.closest("[data-s]"); if (x) done(x.dataset.s === "1"); });
    ta.addEventListener("keydown", (e) => { if (e.key === "Escape") done(false); else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) done(true); });
  }

  // ---------- indicator ----------
  function pill() {
    if (!pillEl) {
      const comp = L.$("#composer"); if (!comp) return;
      pillEl = document.createElement("button"); pillEl.type = "button"; pillEl.id = "ob-pill"; pillEl.className = "ob-pill hidden";
      comp.parentNode.insertBefore(pillEl, comp);
      pillEl.addEventListener("click", () => { const it = items.find((i) => i.conv && i.conv !== state.currentId); if (it) L.openConversation(it.conv); else nudge(true); });
    }
    const n = items.length, sending = items.some((i) => i.sending);
    const nl = items.filter((i) => i.kind === "lora").length, nm = n - nl;
    pillEl.classList.toggle("hidden", !n);
    pillEl.textContent = n ? (sending ? `Sending ${n} waiting item${n > 1 ? "s" : ""}…` : `⏳ ${[nm ? `${nm} message${nm > 1 ? "s" : ""}` : "", nl ? `${nl} LoRA download${nl > 1 ? "s" : ""}` : ""].filter(Boolean).join(" + ")} waiting for helper`) : "";
    pillEl.title = "Messages are kept here and sent automatically when your rig helper is reachable again.";
  }

  // ---------- sending ----------
  function delay() {
    let d = backoff;
    if (document.hidden) d = Math.max(d, 60000);
    if (window.LMWNet?.slow()) d *= 2;
    return Math.min(d, 60000);
  }
  function schedule(ms) {
    clearTimeout(timer); timer = 0;
    if (!state.user || !items.some((i) => !busy.has(ck(i)) && canRun(i))) return; // the rest waits for decorate()/nudge()
    timer = setTimeout(tick, ms ?? delay());
  }
  function nudge(force) {
    if (!items.length || !state.user) return;
    const now = Date.now(); if (!force && now - lastNudge < 2000) return;
    lastNudge = now; backoff = 2000; schedule(300);
  }
  async function tick() {
    timer = 0;
    if (!state.user || !items.length) return;
    if (navigator.onLine === false) { backoff = Math.min(backoff * 2, 30000); return schedule(); }
    if (!(Date.now() - lastOk < 3000 && !lastDown) && !(await probe())) { backoff = Math.min(backoff * 2, 30000); return schedule(); }
    backoff = 2000;
    for (const k of new Set(items.map(ck))) if (!busy.has(k)) chain(k);
    schedule();
  }
  const canRun = (it) => it.kind !== "comfy" || (state.mode === "comfy" && (window.LMWComfy?.convId() || null) === it.conv);
  async function chain(k) {
    busy.add(k);
    try {
      for (;;) {
        const it = items.find((i) => ck(i) === k);
        if (!it || !canRun(it)) break;
        it.sending = true; it.err = ""; paintRow(it); pill();
        let r = "retry";
        try { r = await HANDLERS[it.kind](it); }
        catch (e) { console.warn("[queue]", e); it.err = e.message || String(e); }
        it.sending = false;
        if (r === "retry") { it.tries++; if (!it._row?.isConnected && it._pane?.isConnected) place(it, it._pane); paintRow(it); break; }
        drop(it); reflow(it.conv);
        if (r === "sent" && it.kind !== "comfy" && it.kind !== "lora") await settle(it.conv);
      }
    } finally { busy.delete(k); pill(); schedule(); }
  }
  // One run at a time per chat: the next message waits for this reply (or the agent's task) to finish.
  async function settle(conv) {
    for (const t0 = Date.now(); Date.now() - t0 < 3 * 3600000; await sleep(500)) {
      const r = L.runs.get(conv);
      if (!(L.isActive(r) || r?.busy)) return;
    }
  }
  const HANDLERS = {
    // 1.7.5: a LoRA Download press made while the helper was unreachable. The helper dedupes on the client id, so a press that
    // did arrive before the connection died is never started twice. An answer from the helper (even an error) ends it.
    async lora(it) {
      try { await window.LMWLazy?.need("comfy"); } catch {}
      const LP = window.LMWLoras; if (!LP?.sendQueued) return "retry";
      try { await LP.sendQueued({ ...it.body, clientId: it.id }); return "sent"; }
      catch (e) { if (e && e.net) return "retry"; toast(e.message || String(e), true); return "sent"; }
    },
    async chat(it) {
      const c = state.conversations.find((x) => x.id === it.conv);
      if (!c) return "gone";
      const opts = { fromQueue: true, clientId: it.id, model: it.model || undefined, level: it.level || undefined, onAccepted: () => accepted(it) };
      const open = state.currentId === it.conv && state.pane?.isConnected && L.convMode(c) === state.mode;
      if (!open) {
        const r = L.runs.get(it.conv);
        if (L.isActive(r)) return "retry";
        let pane, messages;
        if (r && r.kind === "chat" && r.pane && r.messages) { pane = r.pane; messages = r.messages; }
        else { pane = L.newPane(); messages = await L.loadMessages(it.conv); for (const m of messages) if (m.role !== "system") pane.appendChild(L.messageRow(m)); }
        opts.target = { convId: it.conv, pane, messages };
      } else if (L.isActive(L.currentRun)) return "retry";
      await unsave(it);
      it._row?.remove();
      await L.send(it.text, opts);
      return it._failed ? ((it._failed = false), "retry") : "sent";
    },
    async agent(it) {
      const c = state.conversations.find((x) => x.id === it.conv);
      if (!c) return "gone";
      await window.LMWLazy?.need("agent");
      const A = window.Agent; if (!A) return "retry";
      let ctx = A.current?.id === it.conv ? A.current : null;
      if (!ctx) { const r = L.runs.get(it.conv); ctx = r && r.kind === "agent" ? r : null; }
      if (ctx?.busy || L.isActive(ctx)) return "retry";
      if (!ctx) ctx = A.makeCtx(c, await L.loadMessages(it.conv));
      it._row?.remove();
      const r = await A.submit(it.text, { ctx, fromQueue: true, clientId: it.id, onAccepted: () => accepted(it) });
      return r === "retry" ? "retry" : "sent";
    },
    async comfy(it) {
      const C = window.LMWComfy; if (!C) return "retry";
      it._row?.remove();
      const ok = await C.submit(it.text, { fromQueue: true });
      if (!ok && C.helperDown()) return "retry";
      const input = L.$("#input"); if (!ok && input && !input.value) { input.value = it.text; L.autosize?.(); } // ComfyUI itself said no: give the prompt back
      return "sent";
    },
  };

  // ---------- entry points (called by app.js / agent.js / comfy.js) ----------
  // Chat: queue instead of sending when the rig can't be reached (or earlier messages are still waiting). True = queued.
  async function holdChat(text, o = {}) {
    load();
    const cur = state.currentId;
    if (!L.rigBase && !L.baseUrl()) return false;
    if (!(cur && pending(cur, "chat")) && (await reachable())) return false;
    const pane = state.pane?.isConnected ? state.pane : L.mountPane(L.newPane());
    let conv = cur;
    if (!conv) {
      try {
        const c = await L.createConversation(text.replace(/\s+/g, " ").slice(0, 60) + (text.length > 60 ? "…" : ""), o.model || state.model);
        conv = c.id;
        if (state.pane === pane) { state.currentId = c.id; L.renderSidebar(); }
      } catch (e) { toast(e.message, true); return false; }
    }
    add({ kind: "chat", conv, text, model: o.model || state.model || null, level: o.level || null }, pane);
    return true;
  }
  const holdAgent = (ctx, text) => add({ kind: "agent", conv: ctx.id, text, model: ctx.model || null }, ctx.pane);
  const holdComfy = (text, conv, pane) => add({ kind: "comfy", conv, text }, pane);
  // LoRA Download press (no chat row; the LoRA card shows it as waiting). Returns the queued item's id.
  const holdLora = (label, body, id) => add({ kind: "lora", conv: null, text: String(label || "LoRA").slice(0, 120), body, ...(id ? { id } : {}) }, null).id;
  const loraPending = () => items.filter((i) => i.kind === "lora").map((i) => ({ id: i.id, ref: i.body?.ref || "", versionId: String(i.body?.versionId || ""), hfFile: String(i.body?.hfFile || ""), vkey: String(i.body?.vkey || ""), label: i.text, sending: !!i.sending }));
  const dropLora = (id) => { const it = items.find((i) => i.id === id && i.kind === "lora"); if (it && !it.sending) { drop(it); return true; } return false; };
  // The send failed before the rig took it: take the message back out of the thread (and the saved copy) and queue it.
  async function requeueFailed(f) {
    // A timeout can just be a model that is slow to start: only queue it if the rig really doesn't answer. A dropped connection always queues.
    if (/answer within|timed out/i.test(f.err?.message || "") && (await probe())) return false;
    const out = (a, x) => { const i = a.indexOf(x); if (i >= 0) a.splice(i, 1); };
    out(f.messages, f.asst); out(f.messages, f.userMsg); f.row?.remove(); f.userRow?.remove();
    let it = f.clientId && items.find((i) => i.id === f.clientId);
    if (it) { it._failed = true; it.sending = false; place(it, f.pane); }
    else it = add({ kind: "chat", conv: f.convId, text: f.text, model: f.model || null, level: f.level || null }, f.pane);
    // The saved copy of this message goes too (it is saved again when the message is really sent). If that can't be done
    // right now (no connection at all), its id stays with the queued message and it is removed just before it is sent.
    it.del = f.userMsg.id || null; save();
    Promise.resolve(f.saving).then((r) => { it.del = it.del || r?.id || null; save(); return unsave(it); }).catch(() => {});
    return true;
  }
  async function unsave(it) {
    if (!it.del) return;
    const { error } = await L.sb.from("messages").delete().eq("id", it.del);
    if (error) throw error;
    it.del = null; save();
  }

  function start() { load(); pill(); schedule(1500); }
  function stop() { clearTimeout(timer); timer = 0; items = []; owner = null; busy.clear(); pill(); }
  window.addEventListener("online", () => nudge());
  document.addEventListener("visibilitychange", () => { if (!document.hidden) nudge(); });
  window.LMWOutbox = { seen, probe, reachable, pending, holdChat, holdAgent, holdComfy, holdLora, loraPending, dropLora, requeueFailed, decorate, start, stop, nudge, get count() { return items.length; } };
};
// If the app was already up when this file arrived (it is the last boot script), start now; otherwise app.js calls it.
if (window.LMW) window.__startOutbox();
