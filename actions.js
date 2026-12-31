/* LM Studio Web — message actions (chat + agent mode).
 * Copy, Retry/Regenerate (optionally with another model or effort), Continue, Edit & resend, Delete, Branch,
 * and "‹ 2/3 ›" navigation between versions of a reply or an edited prompt.
 *
 * Versions: messages in the visible thread have archived = false. When a reply is regenerated or a prompt is edited,
 * the old tail of the thread (from that message to the end) is *archived* as a branch: its rows get archived = true,
 * a shared branch_id and fork_after = the id of the message they followed. Switching versions flips archived on the
 * affected rows, so nothing is ever copied and rig-side runs (which just insert rows) need no special handling.
 */
window.__startActions = () => {
  "use strict";
  const L = window.LMW;
  if (!L) return;
  const { sb, state, esc, toast } = L;
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => { const r = (Math.random() * 16) | 0; return (c === "x" ? r : (r & 3) | 8).toString(16); }));
  const isPhone = () => window.matchMedia("(max-width: 820px)").matches;
  const svg = (d) => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const ICON = {
    copy: svg('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>'),
    retry: svg('<path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M3 21v-5h5"/>'),
    caret: svg('<path d="m6 9 6 6 6-6"/>'),
    edit: svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>'),
    trash: svg('<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="m19 6-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/>'),
    branch: svg('<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="9" r="2"/><path d="M6 7v10"/><path d="M18 11c0 4-6 3-12 6"/>'),
    more: svg('<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>'),
    cont: svg('<path d="m6 4 14 8-14 8Z"/>'),
    prev: svg('<path d="m15 18-6-6 6-6"/>'),
    next: svg('<path d="m9 18 6-6-6-6"/>'),
  };

  // ---------- Threads ----------
  // The message array a row belongs to (the visible one, or a run that is still alive in the background).
  function threadOf(msg) {
    const cands = [];
    if (state.mode === "agent") { const c = window.Agent?.current; if (c) cands.push({ kind: "agent", arr: c.history, id: c.id, ctx: c, pane: c.pane }); }
    else cands.push({ kind: "chat", arr: state.messages, id: state.currentId, run: state.chatRun, pane: state.pane });
    for (const r of L.runs.values()) cands.push(r.kind === "agent" ? { kind: "agent", arr: r.history, id: r.id, ctx: r, pane: r.pane } : { kind: "chat", arr: r.messages, id: r.id, run: r, pane: r.pane });
    return cands.find((c) => c.arr && c.id && c.arr.includes(msg)) || null;
  }
  const threadOfRun = (run) => run.kind === "agent" ? { kind: "agent", arr: run.history, id: run.id, ctx: run, pane: run.pane } : { kind: "chat", arr: run.messages, id: run.id, run, pane: run.pane };
  const isIdle = (th) => {
    const r = L.runs.get(th.id);
    if (th.kind === "agent") return !(th.ctx.busy || L.isActive(th.ctx) || L.isActive(r));
    return !(L.isActive(th.run) || L.isActive(r));
  };
  const convOf = (th) => state.conversations.find((c) => c.id === th.id) || null;
  const stripThink = (t) => L.stripThink(t);
  const when = (r) => (r && r.created_at ? Date.parse(r.created_at) || 0 : 0);
  const rerender = (th, opts = {}) => {
    const snap = opts.keepScroll === false ? null : L.captureScroll?.();
    if (th.kind === "agent") window.Agent.rerender(th.ctx, snap ? { keepScroll: snap } : undefined);
    else { L.renderMessages(snap ? { keepScroll: snap } : undefined); L.setUsage(L.estimateTokens(th.arr, state.settings.system_prompt), true); window.LMWLong?.estimateChat(th.id, th.arr); }
    L.updateSend();
  };
  const chunks = (a, n = 60) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
  const dbFail = (error) => { if (!error) return; throw new Error(/archived|branch_id|fork_after/.test(error.message || "") ? "Run the latest supabase/schema.sql (message actions) in Supabase to use versions." : error.message); };

  // Archived branches that follow message `prevId` (null = start of chat), oldest first.
  function branchesAt(convId, prevId) {
    const by = new Map();
    for (const r of state.archived.get(convId) || []) {
      if ((r.fork_after || null) !== (prevId || null)) continue;
      if (!by.has(r.branch_id)) by.set(r.branch_id, []);
      by.get(r.branch_id).push(r);
    }
    const out = [];
    for (const [id, rows] of by) { rows.sort((a, b) => when(a) - when(b)); out.push({ id, rows, t: when(rows[0]) }); }
    return out.sort((a, b) => a.t - b.t);
  }
  // All versions of the slot at index i: archived branches + the visible tail. null when there is only one.
  function versionsAt(th, i) {
    const m = th.arr[i];
    if (!m) return null;
    const brs = branchesAt(th.id, th.arr[i - 1]?.id || null);
    if (!brs.length) return null;
    const cur = { id: "current", rows: th.arr.slice(i), t: when(m) || Date.now() + 1e9 };
    const list = [...brs, cur].sort((a, b) => a.t - b.t);
    return { list, idx: list.indexOf(cur) };
  }

  // Make sure every message in the thread has its database id (rig runs save their own rows).
  async function fetchActive(convId) {
    const { data, error } = await sb.from("messages").select("*").eq("conversation_id", convId).eq("archived", false).order("created_at");
    if (error) throw new Error(error.message);
    return data || [];
  }
  async function ensureIds(th) {
    if (th.arr.every((m) => m.id && m.created_at)) return true;
    let rows;
    try { await flushed(th.id); rows = await fetchActive(th.id); } catch { return false; }
    let j = 0;
    for (const m of th.arr) {
      if (m.id) { const k = rows.findIndex((r) => r.id === m.id); if (k < 0) return false; j = k + 1; if (!m.created_at) m.created_at = rows[k].created_at; continue; }
      const r = rows[j];
      if (!r || r.role !== m.role) return false;
      m.id = r.id; m.created_at = r.created_at; j++;
    }
    return true;
  }
  async function patchMeta(th, tries = 0) {
    const dirty = th.arr.filter((m) => m._dirtyMeta && m.id && m.meta);
    for (const m of dirty) {
      const { data, error } = await sb.from("messages").update({ meta: m.meta }).eq("id", m.id).select("id");
      if (!error && data?.length) delete m._dirtyMeta;
    }
    if (th.arr.some((m) => m._dirtyMeta) && tries < 5) setTimeout(() => settle(th, tries + 1), 2500);
  }
  function settle(th, tries = 0) {
    ensureIds(th).then((ok) => {
      if (ok) { patchMeta(th, tries); refreshPane(th.pane); }
      else if (tries < 5) setTimeout(() => settle(th, tries + 1), 2500);
    }).catch(() => {});
  }
  function afterRun(run) {
    try {
      const th = threadOfRun(run);
      if (!run.pane) return;
      refreshPane(run.pane);
      if (th.id) settle(th);
    } catch (e) { console.warn("afterRun:", e); }
  }

  // ---------- Data operations ----------
  // Database writes for one conversation run one after another; the screen updates first (optimistic) and is
  // reloaded from the database if a write fails.
  const queues = new Map();
  const enqueue = (convId, fn) => {
    const prev = queues.get(convId) || Promise.resolve();
    const p = prev.then(fn, fn);
    queues.set(convId, p.catch(() => {}));
    return p;
  };
  const flushed = (convId) => queues.get(convId) || Promise.resolve();
  function archiveLocal(th, i) {
    const tail = th.arr.slice(i);
    if (!tail.length) return null;
    const prev = th.arr[i - 1]?.id || null, B = uuid();
    const cache = state.archived.get(th.id) || [];
    for (const m of tail) cache.push({ ...m, archived: true, branch_id: B, fork_after: prev, _dirtyMeta: undefined });
    state.archived.set(th.id, cache);
    th.arr.length = i;
    return { B, prev, ids: tail.map((m) => m.id) };
  }
  async function archiveRemote(a) {
    for (const part of chunks(a.ids)) {
      const { error } = await sb.from("messages").update({ archived: true, branch_id: a.B, fork_after: a.prev }).in("id", part);
      dbFail(error);
    }
  }
  function restoreLocal(th, i, branch) {
    state.archived.set(th.id, (state.archived.get(th.id) || []).filter((r) => r.branch_id !== branch.id));
    th.arr.splice(i, th.arr.length - i, ...branch.rows.map((r) => ({ ...r, archived: false, branch_id: null, fork_after: null })));
  }
  async function restoreRemote(branch) {
    for (const part of chunks(branch.rows.map((r) => r.id))) {
      const { error } = await sb.from("messages").update({ archived: false, branch_id: null, fork_after: null }).in("id", part);
      dbFail(error);
    }
  }
  async function archiveTail(th, i) {
    const a = archiveLocal(th, i);
    if (!a) return null;
    try { await enqueue(th.id, () => archiveRemote(a)); } catch (e) { await reloadThread(th); throw e; }
    return a.B;
  }
  // Re-read the visible thread and the archived branches from the database.
  async function reloadThread(th) {
    await flushed(th.id);
    const { data, error } = await sb.from("messages").select("*").eq("conversation_id", th.id).order("created_at");
    if (error) return;
    state.archived.set(th.id, (data || []).filter((r) => r.archived));
    th.arr.splice(0, th.arr.length, ...(data || []).filter((r) => !r.archived));
    rerender(th);
  }
  async function deleteRows(ids) {
    for (const part of chunks(ids)) { const { error } = await sb.from("messages").delete().in("id", part); dbFail(error); }
  }
  // ids + every archived row hanging off them (nested older versions).
  function cascade(convId, ids) {
    const D = new Set(ids), cache = state.archived.get(convId) || [];
    let grew = true;
    while (grew) { grew = false; for (const r of cache) if (!D.has(r.id) && D.has(r.fork_after)) { D.add(r.id); grew = true; } }
    return [...D];
  }

  // ---------- Popovers, sheets, confirmation ----------
  let pop = null;
  function closePop() { if (!pop) return; pop.el.remove(); pop.scrim?.remove(); document.removeEventListener("pointerdown", pop.out, true); pop = null; }
  function openPop(anchor, node, cls = "") {
    closePop();
    const el = document.createElement("div");
    el.className = "ma-pop " + cls; el.setAttribute("role", "menu");
    el.appendChild(node);
    document.body.appendChild(el);
    let scrim = null;
    if (isPhone()) { el.classList.add("sheet"); scrim = document.createElement("div"); scrim.className = "ma-scrim"; document.body.appendChild(scrim); scrim.addEventListener("click", closePop); }
    else {
      const r = anchor.getBoundingClientRect(), w = el.offsetWidth, h = el.offsetHeight;
      let left = Math.min(Math.max(8, r.left), window.innerWidth - w - 8);
      let top = r.bottom + 6; if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
      el.style.left = left + "px"; el.style.top = top + "px";
    }
    const out = (e) => { if (!el.contains(e.target) && !anchor.contains(e.target)) closePop(); };
    document.addEventListener("pointerdown", out, true);
    pop = { el, scrim, out, anchor };
    el.querySelector("select, button, [tabindex]")?.focus?.({ preventScroll: true });
    return el;
  }
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && pop) { closePop(); e.stopPropagation(); } }, true);

  function confirmBox({ title, body, ok = "Continue", danger = false }) {
    return new Promise((resolve) => {
      const wrap = document.createElement("div");
      wrap.className = "modal ma-confirm"; wrap.setAttribute("role", "dialog"); wrap.setAttribute("aria-modal", "true");
      wrap.innerHTML = `<div class="modal-card"><h2></h2><div class="ma-confirm-body"></div><div class="modal-actions"><span class="spacer"></span><button type="button" class="btn" data-r="0">Cancel</button><button type="button" class="btn ${danger ? "danger" : "primary"}" data-r="1"></button></div></div>`;
      wrap.querySelector("h2").textContent = title;
      wrap.querySelector(".ma-confirm-body").innerHTML = body;
      wrap.querySelector('[data-r="1"]').textContent = ok;
      const done = (v) => { document.removeEventListener("keydown", key, true); wrap.remove(); resolve(v); };
      const key = (e) => { if (e.key === "Escape") { e.stopPropagation(); done(false); } };
      document.addEventListener("keydown", key, true);
      wrap.addEventListener("click", (e) => { if (e.target === wrap) done(false); const b = e.target.closest("[data-r]"); if (b) done(b.dataset.r === "1"); });
      document.body.appendChild(wrap);
      wrap.querySelector('[data-r="1"]').focus();
    });
  }
  // Native confirm()/prompt() are blocked on some browsers (kiosk / no-storage Chrome): they return false/null at once, so
  // the action silently did nothing. These are on-page replacements: lmwConfirm(text) → true/false, lmwPrompt(text) → string|null.
  function askBox(text, { title = "", ok = "OK", danger = false, input = null } = {}) {
    return new Promise((resolve) => {
      const wrap = document.createElement("div");
      wrap.className = "modal ma-confirm lmw-ask"; wrap.setAttribute("role", "dialog"); wrap.setAttribute("aria-modal", "true");
      const field = !input ? "" : input.multiline ? `<textarea class="lmw-ask-in" rows="6" spellcheck="false"></textarea>` : `<input class="lmw-ask-in" type="text" autocomplete="off" />`;
      wrap.innerHTML = `<div class="modal-card">${title ? "<h2></h2>" : ""}<div class="ma-confirm-body"><p></p>${field}</div><div class="modal-actions"><span class="spacer"></span><button type="button" class="btn" data-r="0">Cancel</button><button type="button" class="btn ${danger ? "danger" : "primary"}" data-r="1"></button></div></div>`;
      if (title) wrap.querySelector("h2").textContent = title;
      wrap.querySelector(".ma-confirm-body p").textContent = text;
      wrap.querySelector('[data-r="1"]').textContent = ok;
      const inp = wrap.querySelector(".lmw-ask-in");
      if (inp) { inp.value = input.value || ""; if (input.placeholder) inp.placeholder = input.placeholder; if (input.maxLength) inp.maxLength = input.maxLength; }
      const done = (v) => { document.removeEventListener("keydown", key, true); wrap.remove(); resolve(inp ? (v ? inp.value : null) : !!v); };
      const key = (e) => {
        if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); done(false); }
        else if (e.key === "Enter" && inp && e.target === inp && (!input.multiline || e.ctrlKey || e.metaKey)) { e.preventDefault(); e.stopPropagation(); done(true); }
      };
      document.addEventListener("keydown", key, true);
      wrap.addEventListener("click", (e) => { if (e.target === wrap) done(false); const b = e.target.closest("[data-r]"); if (b) done(b.dataset.r === "1"); });
      document.body.appendChild(wrap);
      (inp || wrap.querySelector('[data-r="1"]')).focus();
    });
  }
  window.lmwConfirm = (text, o = {}) => askBox(text, { ok: "OK", ...o });
  window.lmwPrompt = (text, o = {}) => askBox(text, { ok: "OK", ...o, input: { value: o.value || "", multiline: !!o.multiline, placeholder: o.placeholder || "", maxLength: o.maxLength || 0 } });
  const toolCount = (rows) => rows.filter((m) => m.role === "tool").length;
  const sideEffectNote = (n) => `<p class="ma-warn">⚠️ The agent already ran <b>${n}</b> tool call${n === 1 ? "" : "s"} after this point (file edits, terminal commands, browser steps…). Those changes already happened on your machine and <b>won't be undone</b>. Running again may repeat or conflict with them.</p>`;

  // ---------- Toolbar ----------
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const btn = (act, icon, label, cls = "") => `<button type="button" class="ma-btn ${cls}" data-act="${act}" title="${esc(label)}" aria-label="${esc(label)}">${icon}</button>`;
  const modelName = (key) => state.models.find((m) => m.key === key)?.name || key || "";

  function metaParts(m, th) {
    const mt = m.meta || {}, out = [];
    if (mt.tokens) out.push(`${mt.est ? "~" : ""}${Number(mt.tokens).toLocaleString()} tokens`);
    if (mt.tps) out.push(`${mt.tps} tok/s`);
    const model = modelName(m.model || th?.ctx?.model || th?.run?.model);
    if (model) out.push(model);
    if (mt.effort) out.push(mt.effort);
    if (mt.partial) out.push("cut off");
    return out;
  }
  function decorate(row) {
    const m = row._msg;
    if (!m || (m.role !== "user" && m.role !== "assistant")) return;
    row.querySelector(":scope > .msg-actions, :scope > .bubble > .msg-actions")?.remove();
    if (row.classList.contains("editing") || row.dataset.err) return;
    if (m.role === "assistant" && (!String(m.content || "").trim() || row.querySelector(".md.cursor"))) return;
    const th = threadOf(m), i = th ? th.arr.indexOf(m) : -1;
    const ver = th && i >= 0 ? versionsAt(th, i) : null;
    const bar = el("div", "msg-actions " + m.role);
    let h = "";
    if (ver) h += `<span class="ma-ver" role="group" aria-label="Versions">${btn("prev", ICON.prev, "Previous version", ver.idx === 0 ? "dim" : "")}<span class="ma-ver-n">${ver.idx + 1}/${ver.list.length}</span>${btn("next", ICON.next, "Next version", ver.idx === ver.list.length - 1 ? "dim" : "")}</span>`;
    h += btn("copy", ICON.copy, "Copy");
    if (m.role === "user") h += btn("edit", ICON.edit, "Edit & resend", "needs-idle") + btn("branch", ICON.branch, "Branch into a new chat") + btn("del", ICON.trash, "Delete", "needs-idle");
    else {
      h += `<span class="ma-split">${btn("retry", ICON.retry, th?.kind === "agent" ? "Retry from this step" : "Regenerate", "needs-idle")}${btn("retrymenu", ICON.caret, "Retry with another model or effort", "ma-caret needs-idle")}</span>`;
      if (m.meta?.partial) h += `<button type="button" class="ma-btn ma-cont needs-idle" data-act="cont" title="Continue the reply from where it stopped">${ICON.cont}<span>Continue</span></button>`;
      h += btn("branch", ICON.branch, "Branch into a new chat") + btn("more", ICON.more, "More");
    }
    bar.innerHTML = `<div class="ma-row">${h}</div>`;
    if (m.role === "assistant") { const parts = metaParts(m, th); if (parts.length) bar.appendChild(el("div", "ma-meta", parts.map(esc).join(" · "))); }
    bar.addEventListener("click", (e) => { const b = e.target.closest("[data-act]"); if (b && bar.contains(b)) { e.stopPropagation(); handle(b.dataset.act, row, b); } });
    if (m.role === "user") row.appendChild(bar); else row.querySelector(".bubble").appendChild(bar);
  }
  function refreshPane(pane) {
    if (!pane) return;
    const rows = [...pane.querySelectorAll(":scope > .row")];
    rows.forEach((r) => r.classList.remove("latest"));
    rows.forEach(decorate);
    const last = [...rows].reverse().find((r) => r.classList.contains("assistant") && r.querySelector(".msg-actions"));
    last?.classList.add("latest");
    window.LMWLong?.decorate(pane);
  }

  // ---------- Actions ----------
  async function handle(act, row, b) {
    const m = row._msg;
    const th = threadOf(m);
    if (!th) return toast("That message isn't part of an open chat any more.", true);
    if (b?.classList.contains("needs-idle") && !isIdle(th)) return toast("Stop the current reply first (■), then try again.");
    try {
      switch (act) {
        case "copy": return copy(m, "md");
        case "copytext": return copy(m, "text", row);
        case "download": return L.downloadText(`${(convOf(th)?.title || "reply").replace(/[^\w.-]+/g, "-").slice(0, 40)}.md`, stripThink(m.content) + "\n", "text/markdown");
        case "retry": return await doRetry(th, m, {});
        case "retrymenu": return retryMenu(th, m, b);
        case "cont": return await doContinue(th, m, row);
        case "edit": return startEdit(row);
        case "branch": return await doBranch(th, m);
        case "del": return await doDelete(th, m);
        case "more": return moreMenu(th, m, row, b);
        case "prev": case "next": return await switchVersion(th, m, act === "prev" ? -1 : 1);
      }
    } catch (e) { console.error(e); toast(e.message || String(e), true); }
  }
  async function copy(m, kind, row) {
    let text = m.role === "assistant" ? stripThink(m.content) : m.content || "";
    if (kind === "text") text = plainText(text);
    const ok = await L.copyText(text);
    toast(ok ? (kind === "text" ? "Copied as plain text" : m.role === "assistant" ? "Copied (Markdown)" : "Copied") : "Couldn't copy: your browser blocked clipboard access", !ok);
  }
  function plainText(md) {
    const d = document.createElement("div");
    d.style.cssText = "position:fixed;left:-9999px;top:0;width:600px";
    d.innerHTML = L.renderMarkdown(md);
    d.querySelectorAll(".code-tools").forEach((x) => x.remove());
    document.body.appendChild(d);
    const t = d.innerText.replace(/\n{3,}/g, "\n\n").trim();
    d.remove();
    return t;
  }
  function moreMenu(th, m, row, anchor) {
    const box = el("div", "ma-menu");
    const items = [["copytext", "Copy as plain text"], ["download", "Download as Markdown"]];
    if (th.arr[th.arr.length - 1] === m || (th.kind === "agent" && th.arr.slice(th.arr.indexOf(m) + 1).every((x) => x.role !== "user"))) items.push(["cont", "Continue generating"]);
    items.push(["del", "Delete…", "danger"]);
    box.innerHTML = items.map(([a, t, c]) => `<button type="button" class="ma-item ${c || ""}" data-a="${a}" role="menuitem">${esc(t)}</button>`).join("");
    box.addEventListener("click", (e) => { const b = e.target.closest("[data-a]"); if (!b) return; closePop(); handle(b.dataset.a, row, b.dataset.a === "cont" || b.dataset.a === "del" ? { classList: { contains: (c) => c === "needs-idle" } } : null); });
    openPop(anchor, box);
  }

  // Retry (same prompt), optionally with another model / effort.
  async function doRetry(th, m, opts) {
    const i = th.arr.indexOf(m);
    if (i < 0) return;
    const tail = th.arr.slice(i);
    if (th.kind === "agent") {
      const n = toolCount(tail);
      const ok = await confirmBox({ title: "Retry from this step?", body: `<p>The agent will run again from here. The current attempt is kept as version ${(versionsAt(th, i)?.list.length || 1) + 1}.</p>${n ? sideEffectNote(n) : ""}`, ok: "Retry from here" });
      if (!ok) return;
    } else if (tail.length > 1) {
      const ok = await confirmBox({ title: "Regenerate this reply?", body: `<p>The ${tail.length - 1} later message${tail.length === 2 ? "" : "s"} will move to an older version. You can get them back with the ‹ › arrows.</p>`, ok: "Regenerate" });
      if (!ok) return;
    }
    if (!(await ensureIds(th))) return toast("Still saving this chat. Try again in a moment.", true);
    await archiveTail(th, i);
    if (th.kind === "agent") { await window.Agent.rerunFrom(th.ctx, opts); return; }
    L.renderMessages();
    await L.send(null, { resend: true, model: opts.model, level: opts.level });
  }
  function retryMenu(th, m, anchor) {
    const models = state.models.filter((x) => x.type !== "embedding");
    const cur = (m.model && models.some((x) => x.key === m.model)) ? m.model : state.model || models[0]?.key || "";
    const box = el("div", "ma-retry");
    box.innerHTML = `<div class="ma-pop-title">${th.kind === "agent" ? "Retry from this step with…" : "Regenerate with…"}</div>
      <label>Model<select class="ma-model"></select></label>
      <label>Effort<select class="ma-effort"></select></label>
      <div class="ma-pop-actions"><button type="button" class="btn primary sm ma-go">Retry</button></div>`;
    const ms = box.querySelector(".ma-model"), es = box.querySelector(".ma-effort");
    ms.innerHTML = models.map((x) => `<option value="${esc(x.key)}"${x.key === cur ? " selected" : ""}>${esc(x.name || x.key)}${x.loaded ? " ●" : ""}</option>`).join("") || `<option value="">${esc(modelName(cur) || "(no model)")}</option>`;
    const fillEffort = () => {
      const caps = window.LMWModels?.capsOf(state.models.find((x) => x.key === ms.value));
      if (!caps || caps.kind === "none") { es.innerHTML = `<option value="">Not available for this model</option>`; es.disabled = true; return; }
      es.disabled = false;
      const L2 = window.LMWModels.LABEL || {};
      const def = window.LMWModels.effective?.(ms.value)?.level;
      es.innerHTML = `<option value="">Current setting${def ? " (" + (L2[def] || def) + ")" : ""}</option>` + caps.levels.map((l) => `<option value="${l}">${esc(L2[l] || l)}</option>`).join("");
    };
    ms.addEventListener("change", fillEffort); fillEffort();
    box.querySelector(".ma-go").addEventListener("click", () => {
      const opts = { model: ms.value || undefined, level: es.value || undefined };
      closePop();
      doRetry(threadOf(m) || th, m, opts).catch((e) => toast(e.message, true));
    });
    openPop(anchor, box, "ma-retry-pop");
  }

  // Continue a reply that was cut off.
  async function doContinue(th, m, row) {
    if (th.kind === "agent") {
      const ok = toolCount(th.arr.slice(th.arr.indexOf(m) + 1)) === 0 || await confirmBox({ title: "Continue the task?", body: "<p>The agent picks up from where the history ends.</p>", ok: "Continue" });
      if (!ok) return;
      return window.Agent.continueRun(th.ctx);
    }
    if (th.arr[th.arr.length - 1] !== m) return toast("Only the last reply can be continued. Use Regenerate instead.");
    if (!(await ensureIds(th))) return toast("Still saving this chat. Try again in a moment.", true);
    await L.send(null, { cont: m, row });
  }

  // Edit & resend.
  function startEdit(row) {
    const m = row._msg, th = threadOf(m);
    if (!th) return;
    if (!isIdle(th)) return toast("Stop the current reply first (■), then try again.");
    if (row.classList.contains("editing")) return;
    closePop();
    const bubble = row.querySelector(".bubble");
    row.classList.add("editing");
    row.querySelector(":scope > .msg-actions")?.remove();
    bubble.hidden = true;
    const ed = el("div", "ma-editor");
    ed.innerHTML = `<textarea class="ma-edit-ta" rows="3" aria-label="Edit message"></textarea><div class="ma-edit-actions"><span class="ma-edit-hint">${th.kind === "agent" ? "Restarts the task from this instruction" : "Replaces everything after this message (kept as an older version)"} · Esc to cancel</span><span class="spacer"></span><button type="button" class="btn sm" data-r="cancel">Cancel</button><button type="button" class="btn primary sm" data-r="send">Save & resend</button></div>`;
    const ta = ed.querySelector("textarea");
    ta.value = m.content || "";
    row.appendChild(ed);
    const fit = () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight + 2, 320) + "px"; };
    ta.addEventListener("input", fit); fit();
    const close = () => { ed.remove(); bubble.hidden = false; row.classList.remove("editing"); decorate(row); };
    const submit = async () => {
      const text = ta.value.trim();
      if (!text) return toast("The message can't be empty.", true);
      if (text === (m.content || "").trim()) { close(); return toast("No changes"); }
      const t2 = threadOf(m);
      if (!t2) return close();
      if (!isIdle(t2)) return toast("Stop the current reply first (■), then try again.");
      const i = t2.arr.indexOf(m), tail = t2.arr.slice(i + 1);
      if (t2.kind === "agent" && toolCount(tail)) {
        const ok = await confirmBox({ title: "Restart the task from this instruction?", body: `<p>The agent will start over with your edited instruction. The earlier attempt is kept as an older version.</p>${sideEffectNote(toolCount(tail))}`, ok: "Restart task" });
        if (!ok) return;
      }
      ed.querySelectorAll("button").forEach((b) => (b.disabled = true));
      try {
        if (!(await ensureIds(t2))) { toast("Still saving this chat. Try again in a moment.", true); ed.querySelectorAll("button").forEach((b) => (b.disabled = false)); return; }
        await archiveTail(t2, i);
        if (i === 0 && t2.id) {
          const title = text.replace(/\s+/g, " ").slice(0, 60) + (text.length > 60 ? "…" : "");
          L.updateConversation(t2.id, { title }).then(L.renderSidebar).catch(() => {});
        }
        if (t2.kind === "agent") { window.Agent.rerender(t2.ctx); await window.Agent.submit(text); }
        else { L.renderMessages(); await L.submitPrompt(text); }
      } catch (e) { toast(e.message || String(e), true); close(); }
    };
    ed.addEventListener("click", (e) => { const b = e.target.closest("[data-r]"); if (!b) return; if (b.dataset.r === "cancel") close(); else submit(); });
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
      else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
    });
    ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
    row.scrollIntoView?.({ block: "nearest" });
  }
  // Up arrow in the empty composer.
  function editLast() {
    const pane = state.pane;
    if (!pane || !pane.isConnected || document.querySelector(".row.editing")) return false;
    const rows = [...pane.querySelectorAll(":scope > .row.user")].filter((r) => r._msg);
    const row = rows[rows.length - 1];
    if (!row) return false;
    const th = threadOf(row._msg);
    if (!th || !isIdle(th)) return false;
    startEdit(row);
    return true;
  }

  // Versions.
  async function switchVersion(th, m, dir) {
    if (!isIdle(th)) return toast("Stop the current reply first (■), then try again.");
    const i = th.arr.indexOf(m), v = versionsAt(th, i);
    const target = v?.list[v.idx + dir];
    if (!target || target.id === "current") return;
    if (!(await ensureIds(th))) return toast("Still saving this chat. Try again in a moment.", true);
    const a = archiveLocal(th, i);
    restoreLocal(th, i, target);
    rerender(th);
    enqueue(th.id, async () => { await archiveRemote(a); await restoreRemote(target); })
      .catch(async (e) => { toast(e.message || String(e), true); await reloadThread(th); });
  }

  // Delete.
  async function doDelete(th, m) {
    const i = th.arr.indexOf(m);
    if (i < 0) return;
    let j = i + 1;
    while (j < th.arr.length && th.arr[j].role !== "user") j++;
    const seg = th.arr.slice(i, j), atEnd = j >= th.arr.length, ver = versionsAt(th, i);
    const nMsg = seg.filter((x) => x.role !== "tool").length;
    const what = m.role === "user" ? `this message and its ${nMsg > 1 ? "reply" : "(empty) reply"}` : "this reply";
    const tools = th.kind === "agent" && toolCount(seg) ? `<p class="ma-warn">Tool results in it are removed from the history, but anything the agent already did on your machine stays done.</p>` : "";
    if (ver && atEnd) {
      const ok = await confirmBox({ title: "Delete this version?", body: `<p>Deletes ${what} (version ${ver.idx + 1} of ${ver.list.length}) and shows another version instead.</p>${tools}`, ok: "Delete version", danger: true });
      if (!ok) return;
      if (!(await ensureIds(th))) return toast("Still saving this chat. Try again in a moment.", true);
      await deleteRows(cascade(th.id, seg.map((x) => x.id)));
      state.archived.set(th.id, (state.archived.get(th.id) || []).filter((r) => !cascade(th.id, seg.map((x) => x.id)).includes(r.id)));
      th.arr.length = i;
      const next = ver.list[ver.idx - 1] && ver.list[ver.idx - 1].id !== "current" ? ver.list[ver.idx - 1] : ver.list[ver.idx + 1];
      if (next && next.id !== "current") { restoreLocal(th, i, next); await enqueue(th.id, () => restoreRemote(next)); }
      rerender(th);
      return;
    }
    const others = ver ? ver.list.filter((x) => x.id !== "current") : [];
    const ok = await confirmBox({ title: "Delete " + (m.role === "user" ? "this message" : "this reply") + "?", body: `<p>Removes ${what} from the chat.${others.length ? ` Its ${others.length} other version${others.length === 1 ? "" : "s"} will be removed too.` : ""} This can't be undone.</p>${tools}`, ok: "Delete", danger: true });
    if (!ok) return;
    if (!(await ensureIds(th))) return toast("Still saving this chat. Try again in a moment.", true);
    const start = [...seg.map((x) => x.id), ...others.flatMap((b) => b.rows.map((r) => r.id))];
    const all = cascade(th.id, start);
    const lastId = seg[seg.length - 1].id, newPrev = th.arr[i - 1]?.id || null;
    // The next slot's older versions now follow the message before the deleted turn.
    const cache = state.archived.get(th.id) || [];
    const rekey = cache.filter((r) => r.fork_after === lastId && !all.includes(r.id));
    await deleteRows(all);
    if (rekey.length) {
      for (const part of chunks(rekey.map((r) => r.id))) { const { error } = await sb.from("messages").update({ fork_after: newPrev }).in("id", part); dbFail(error); }
      rekey.forEach((r) => (r.fork_after = newPrev));
    }
    state.archived.set(th.id, cache.filter((r) => !all.includes(r.id)));
    th.arr.splice(i, seg.length);
    rerender(th);
    toast("Deleted");
  }

  // Branch into a new chat.
  async function doBranch(th, m) {
    const i = th.arr.indexOf(m);
    if (i < 0) return;
    if (!(await ensureIds(th))) return toast("Still saving this chat. Try again in a moment.", true);
    let end = i;
    if (m.role === "assistant") while (th.arr[end + 1]?.role === "tool") end++;
    const rows = th.arr.slice(0, end + 1);
    const conv = convOf(th);
    const title = "Branch · " + (conv?.title || "chat");
    const c = await L.createConversation(title.slice(0, 80), conv?.model || state.model, conv?.mode || state.mode);
    const patch = {};
    if (conv?.agent_settings && Object.keys(conv.agent_settings).length) patch.agent_settings = conv.agent_settings;
    if (conv?.effort) patch.effort = conv.effort;
    if (Object.keys(patch).length) await L.updateConversation(c.id, patch).catch(() => {});
    const base = Date.now() - rows.length - 5;
    const payload = rows.map((r, k) => ({
      id: uuid(), conversation_id: c.id, user_id: state.user.id, role: r.role, content: r.content || "", model: r.model || null,
      tool_calls: r.tool_calls?.length ? r.tool_calls : null, tool_call_id: r.tool_call_id || null, name: r.name || null, meta: r.meta || null,
      created_at: new Date(base + k).toISOString(),
    }));
    for (const part of chunks(payload, 40)) { const { error } = await sb.from("messages").insert(part); dbFail(error); }
    // Carry the summary over when the branch point is past it, so the new chat doesn't need to re-summarize.
    await window.LMWLong?.copyCheckpoint(th.id, rows, payload, c.id).catch(() => {});
    L.renderSidebar();
    await L.openConversation(c.id);
    toast("Branched into a new " + (c.mode === "agent" ? "task" : "chat"));
  }

  // A failed reply: a Retry button next to the error. Shares addRetryButton (app.js) with the peg-native recovery,
  // which already adds one for its own errors; both paths re-ask without adding the user's message twice.
  function errorRetry(row, o = {}) {
    if (!row || row.querySelector(".retry-btn")) return;
    L.addRetryButton(row.querySelector(".md") || row, async () => {
      try {
        if (o.agent) { await window.Agent.rerunFrom(o.agent, {}); return; }
        row.remove();
        await L.send(null, { retry: true, model: o.model, level: o.level });
      } catch (e) { toast(e.message, true); }
    });
  }

  window.LMWActions = { decorate, refreshPane, afterRun, errorRetry, editLast, versionsAt, branchesAt, ensureIds, threadOf, confirmBox };
};

(() => {
  // Help subtitles: actions
  const HELP_ACTIONS = {
    ".ma-model": "Choose which model should generate the new answer.",
    ".ma-effort": "Choose how much reasoning to use for this regenerated answer.",
    ".ma-edit-ta": "Change your message before sending it again.",
  };
  window.LMWUI?.hints("actions", HELP_ACTIONS, "");
})();
