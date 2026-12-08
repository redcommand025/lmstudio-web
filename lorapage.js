/* LoRA library page for ComfyUI mode (helper 1.6.0+). Full-screen view with Library / Browse / Downloads / Stacks tabs.
 * Everything is kept by the helper on the rig (~/.lmstudio-agent/loras.json): categories, trigger words, favorites,
 * default strengths, stacks. Only layout/sort choices live in the account's ComfyUI prefs (Supabase), never in
 * localStorage, so it works on browsers without storage. Remote text (Civitai / Hugging Face) is always escaped. */
window.__startLoras = () => {
  const L = window.LMW;
  const { state, esc, toast, $ } = L;
  const LC = () => window.LMWLoraCore;
  const CF = () => window.LMWComfy;
  const S = {
    lib: null, err: "", loading: null, old: false, at: 0,
    tab: "library", el: null, detail: null, q: "",
    previews: new Map(), prevMiss: new Set(),
    browse: { src: "civitai", q: "", base: "", sort: "rated", nsfw: false, items: [], next: "", loading: false, err: "" },
    jobs: [], jobsT: null, ckpt: { name: "", base: "", src: "" }, ckptReq: "",
  };
  const base = () => L.rigBase;
  const vsess = () => CF()?.state?.vsess || "";
  async function api(path, body = null, opts = {}) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), opts.timeout || 20000);
    try {
      const r = await fetch(base() + "/api/loras" + path, { method: body ? "POST" : "GET", signal: ctrl.signal, headers: { Authorization: "Bearer " + L.helperToken(), ...(vsess() ? { "X-LMW-Vault": vsess() } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      let j = null; try { j = await r.json(); } catch {}
      if (!r.ok) { const e = new Error((j && j.error) || (r.status === 404 ? "old" : `Helper error ${r.status}`)); e.status = r.status; throw e; }
      return j;
    } catch (e) { if (e.name === "AbortError") throw new Error("The helper didn't answer in time"); throw e; }
    finally { clearTimeout(t); }
  }
  const P = () => CF().prefs();
  const params = () => P().params;
  const view = () => (P().loraView ||= { layout: "grid", sort: "name", cat: "", base: "", fav: false });
  const saveView = () => CF().savePrefs();
  const norm = (n) => String(n || "").replace(/\\/g, "/").toLowerCase();
  const fmtBytes = (n) => (n > 1e9 ? (n / 1e9).toFixed(1) + " GB" : n > 1e6 ? (n / 1e6).toFixed(0) + " MB" : Math.round((n || 0) / 1e3) + " KB");
  const fmtNum = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n || 0));
  const httpsUrl = (u) => (typeof u === "string" && /^https:\/\/[^\s"'<>]+$/.test(u) ? u : "");

  // ---------- library data ----------
  async function load(force = false) {
    if (!base()) { S.err = "Connect the rig helper in Settings first."; return null; }
    if (S.loading) return S.loading;
    if (S.lib && !force && Date.now() - S.at < 15000) return S.lib;
    S.loading = (async () => {
      try { S.lib = await api(force === "rescan" ? "?rescan=1" : "", null, { timeout: 30000 }); S.err = ""; S.old = false; S.at = Date.now(); S.jobs = S.lib.jobs || S.jobs; }
      catch (e) { if (e.status === 404 || e.message === "old") { S.old = true; S.err = ""; } else S.err = e.message; }
      S.loading = null;
      if (S.lib?.hashing?.pending || S.lib?.looking) setTimeout(() => { if (S.el || C().panel) load(true).then(repaint); }, 2500);
      return S.lib;
    })();
    return S.loading;
  }
  const C = () => CF().state;
  function items() {
    if (S.lib) return S.lib.items;
    // Helper older than 1.6.0: names from ComfyUI only, no metadata.
    return (C().obj?.loras || []).map((n) => ({ id: "n:" + n, file: n, name: n.replace(/\\/g, "/").split("/").pop().replace(/\.(safetensors|pt|ckpt)$/i, ""), triggers: [], categories: [], autoAdd: true, strength: 1, clipStrength: 1, base: "", size: 0, uses: 0, lastUsed: 0, addedAt: 0, readonly: true }));
  }
  function byName(name) { const n = norm(name); return items().find((x) => norm(x.file) === n) || null; }
  function byId(id) { return items().find((x) => x.id === id) || null; }
  function repaint() { if (S.el) paint(); CF()?.lorasChanged?.(); }

  // ---------- checkpoint base ----------
  function ckptName() { const s = CF()?.loadSpec?.(); return s?.ckpt || ""; }
  function ckptBase() {
    const n = ckptName();
    if (!n) return "";
    if (S.ckpt.name === n) return S.ckpt.base;
    if (S.ckptReq !== n) {
      S.ckptReq = n;
      const guess = LC().baseFromName(n);
      S.ckpt = { name: n, base: guess, src: guess ? "name" : "" };
      if (base() && !S.old) api("/ckpt?name=" + encodeURIComponent(n)).then((r) => { if (S.ckptReq === n && r) { S.ckpt = { name: n, base: r.base || guess, src: r.src || "" }; repaint(); } }).catch(() => {});
    }
    return S.ckpt.base;
  }
  function matchNote(it) {
    const cb = ckptBase(), m = LC().baseMatch(it?.base, cb);
    if (m === "bad") return { cls: "bad", text: `Made for ${it.base}; your checkpoint is ${cb}. It may not work.` };
    if (m === "soft") return { cls: "soft", text: `Made for ${it.base}; your checkpoint is ${cb}.` };
    return null;
  }

  // ---------- using LoRAs in the next image ----------
  const inUse = (it) => params().loras.some((l) => l.name && norm(l.name) === norm(it.file));
  function use(it, on = true) {
    const p = params();
    if (on && !inUse(it)) p.loras.push({ name: it.file, strength: Number(it.strength ?? 1), clipStrength: Number(it.clipStrength ?? it.strength ?? 1) });
    if (!on) p.loras = p.loras.filter((l) => norm(l.name) !== norm(it.file));
    if (P().useAdvanced && P().advanced && on && P().advanced.applyLoras === undefined) P().advanced.applyLoras = true;
    CF().savePrefs(); CF().paint();
    const n = matchNote(it);
    toast(on ? (n ? "⚠ " + n.text : `LoRA on: ${it.name}`) : `LoRA off: ${it.name}`, !!(on && n?.cls === "bad"));
  }
  function applyStack(st, mode = "replace") {
    const p = params();
    if (mode === "replace") p.loras = [];
    const missing = [];
    for (const l of st.loras) {
      if (C().obj && !C().obj.loras.some((x) => norm(x) === norm(l.name))) { missing.push(l.name); continue; }
      const i = p.loras.findIndex((x) => norm(x.name) === norm(l.name));
      const row = { name: l.name, strength: l.strength, clipStrength: l.clipStrength ?? l.strength };
      if (i >= 0) p.loras[i] = { ...p.loras[i], ...row }; else p.loras.push(row);
    }
    CF().savePrefs(); CF().paint(); if (S.el) paint();
    toast(`Stack “${st.name}” on${missing.length ? ` · ${missing.length} LoRA${missing.length > 1 ? "s" : ""} not found on the rig` : ""}`, !!missing.length);
  }
  async function saveStack(name, loras) {
    const list = (S.lib?.stacks || []).slice();
    list.push({ name, loras: loras.map((l) => ({ name: l.name, strength: Number(l.strength ?? 1), clipStrength: Number(l.clipStrength ?? l.strength ?? 1) })), at: Date.now() });
    const r = await api("/stacks", { stacks: list }); if (S.lib) S.lib.stacks = r.stacks;
    toast(`Stack “${name}” saved`); repaint();
  }
  async function setStacks(list) { const r = await api("/stacks", { stacks: list }); if (S.lib) S.lib.stacks = r.stacks; repaint(); }
  // Trigger words for the next image (comfy.js puts them in the prompt and shows them as chips).
  function triggers() { return LC() ? LC().activeTriggers(params().loras.filter((l) => l.name), byName) : []; }
  function removeTrigger(w, lora) {
    const p = params(); const l = p.loras.find((x) => norm(x.name) === norm(lora)); if (!l) return;
    const cur = Array.isArray(l.words) ? l.words : (byName(lora)?.triggers || []).filter((x) => x.on).map((x) => x.w);
    l.words = cur.filter((x) => x.toLowerCase() !== String(w).toLowerCase());
    CF().savePrefs(); CF().paint();
  }
  function used(names) { if (!S.old && base() && names.length) api("/used", { files: names }).then(() => { for (const n of names) { const it = byName(n); if (it) { it.uses = (it.uses || 0) + 1; it.lastUsed = Date.now(); } } }).catch(() => {}); }

  // ---------- previews (fetched with the helper token + vault session; blob URLs in memory only) ----------
  async function previewUrl(it) {
    if (!it?.preview || !it.hash) return null;
    if (S.previews.has(it.hash)) return S.previews.get(it.hash);
    if (S.prevMiss.has(it.hash)) return null;
    const p = (async () => {
      const r = await fetch(base() + "/api/loras/preview/" + it.hash, { headers: { Authorization: "Bearer " + L.helperToken(), ...(vsess() ? { "X-LMW-Vault": vsess() } : {}) } });
      if (r.status === 423) { S.previews.delete(it.hash); return "locked"; }
      if (!r.ok) { S.prevMiss.add(it.hash); S.previews.delete(it.hash); return null; }
      const u = URL.createObjectURL(await r.blob()); S.previews.set(it.hash, u); return u;
    })().catch(() => { S.previews.delete(it.hash); return null; });
    S.previews.set(it.hash, p);
    return p;
  }
  function fillPreviews(root) {
    root.querySelectorAll("[data-pv]").forEach(async (box) => {
      const it = byId(box.dataset.pv); if (!it) return;
      const u = await previewUrl(it);
      if (!box.isConnected) return;
      if (u === "locked") box.innerHTML = `<span class="lp-ph" title="Unlock the gallery to see previews">🔒</span>`;
      else if (typeof u === "string") { box.innerHTML = ""; const img = document.createElement("img"); img.alt = ""; img.src = u; img.loading = "lazy"; box.appendChild(img); }
    });
  }
  function dropPreviews() { for (const u of S.previews.values()) if (typeof u === "string" && u.startsWith("blob:")) URL.revokeObjectURL(u); S.previews.clear(); S.prevMiss.clear(); }

  // ---------- page ----------
  function open(tab) {
    if (tab) S.tab = tab;
    if (!S.el) {
      const el = document.createElement("div");
      el.className = "lora-page"; el.id = "lora-page"; el.setAttribute("role", "dialog"); el.setAttribute("aria-label", "LoRA library");
      document.body.appendChild(el); S.el = el;
      el.addEventListener("click", onClick); el.addEventListener("input", onInput); el.addEventListener("change", onChange);
      el.addEventListener("keydown", onKey);
      document.body.classList.add("lora-open");
    }
    paint();
    CF().loadObj?.();
    load(true).then(() => { paint(); if (S.tab === "browse" && !S.browse.items.length) search(); if (S.tab === "downloads") pollJobs(); });
    if (S.tab === "browse" && !S.browse.items.length && S.lib) search();
  }
  function onKey(e) {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (S.detail) closeDetail(); else close(); return; }
    if (e.key === "Enter" && e.target.dataset?.enter) {
      e.preventDefault();
      if (e.target.dataset.lk === "bq") { S.browse.q = e.target.value; search(); return; }
      e.target.closest(".lp-addrow")?.querySelector("button[data-l]")?.click();
    }
  }
  function close() { closeDetail(); S.el?.remove(); S.el = null; document.body.classList.remove("lora-open"); clearTimeout(S.jobsT); S.jobsT = null; CF()?.paint?.(); }
  function tabsHtml() {
    const act = (S.jobs || []).filter((j) => ["queued", "downloading", "verifying"].includes(j.state)).length;
    return [["library", "Library"], ["browse", "Browse"], ["downloads", `Downloads${act ? ` <b>${act}</b>` : ""}`], ["stacks", "Stacks"], ["settings", "⚙"]]
      .map(([k, n]) => `<button type="button" class="as-tab ${S.tab === k ? "active" : ""}" role="tab" aria-selected="${S.tab === k}" data-l="tab" data-t="${k}" ${k === "settings" ? 'aria-label="LoRA settings" title="LoRA settings"' : ""}>${n}</button>`).join("");
  }
  function paint() {
    const el = S.el; if (!el) return;
    const y = el.querySelector(".lp-body")?.scrollTop || 0;
    const ae = document.activeElement, aeKey = ae?.dataset?.lk || "", selStart = ae?.selectionStart;
    let body = "";
    if (!base()) body = `<div class="lp-empty"><p>Connect the rig helper in Settings to manage LoRAs.</p></div>`;
    else if (S.old) body = `<div class="lp-empty"><p>The LoRA library needs helper <b>1.6.0</b>. Restart the helper on your PC (<code>npx github:redcommand025/lmstudio-web</code>) to get it.</p>${S.tab === "library" ? libraryHtml() : ""}</div>`;
    else if (S.err && !S.lib) body = `<div class="lp-empty"><p>${esc(S.err)}</p><button type="button" class="btn sm" data-l="reload">Try again</button></div>`;
    else body = S.tab === "browse" ? browseHtml() : S.tab === "downloads" ? downloadsHtml() : S.tab === "stacks" ? stacksHtml() : S.tab === "settings" ? settingsHtml() : libraryHtml();
    el.innerHTML = `<div class="lp-head"><button type="button" class="icon-btn lp-back" data-l="close" aria-label="Close LoRA library">←</button><h2>LoRAs</h2><div class="as-tabs lp-tabs" role="tablist">${tabsHtml()}</div></div><div class="lp-body">${body}</div>`;
    const b = el.querySelector(".lp-body"); if (b) b.scrollTop = y;
    if (aeKey) { const n = el.querySelector(`[data-lk="${aeKey}"]`); if (n) { n.focus(); try { if (selStart != null) n.setSelectionRange(selStart, selStart); } catch {} } }
    fillPreviews(el);
    if (S.detail) paintDetail();
  }

  // ----- Library -----
  function filtered() {
    const v = view(), q = S.q.trim().toLowerCase();
    let list = items().filter((it) => {
      if (v.fav && !it.favorite) return false;
      if (v.cat === "__none") { if (it.categories?.length) return false; }
      else if (v.cat && !(it.categories || []).includes(v.cat)) return false;
      if (v.base && (it.base || "") !== (v.base === "__none" ? "" : v.base)) return false;
      if (v.inuse && !inUse(it)) return false;
      if (q && !(`${it.name} ${it.file} ${(it.triggers || []).map((t) => t.w).join(" ")} ${(it.categories || []).join(" ")} ${it.civitai?.name || ""}`.toLowerCase().includes(q))) return false;
      return true;
    });
    const by = { name: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }), added: (a, b) => (b.addedAt || 0) - (a.addedAt || 0), used: (a, b) => (b.lastUsed || 0) - (a.lastUsed || 0), uses: (a, b) => (b.uses || 0) - (a.uses || 0), size: (a, b) => (b.size || 0) - (a.size || 0), base: (a, b) => (a.base || "~").localeCompare(b.base || "~") }[v.sort] || ((a, b) => a.name.localeCompare(b.name));
    list.sort((a, b) => (b.favorite ? 1 : 0) - (a.favorite ? 1 : 0) || by(a, b) || a.name.localeCompare(b.name));
    return list;
  }
  function baseBadge(it) {
    if (!it.base) return "";
    const m = matchNote(it);
    return `<span class="lp-base ${m ? m.cls : ""}" title="${esc(m ? m.text : "Base model: " + it.base)}">${m ? "⚠ " : ""}${esc(it.base)}</span>`;
  }
  function libraryHtml() {
    const v = view(), all = items(), list = filtered(), cats = S.lib?.categories || [];
    const bases = [...new Set(all.map((x) => x.base).filter(Boolean))].sort();
    const cb = ckptBase();
    const hs = S.lib?.hashing?.pending ? `<span class="muted small">Reading ${S.lib.hashing.pending} file${S.lib.hashing.pending > 1 ? "s" : ""}…</span>` : S.lib?.looking ? `<span class="muted small">Checking Civitai…</span>` : "";
    const toolbar = `<div class="lp-tools">
      <input type="search" class="search lp-q" data-lk="q" placeholder="Search LoRAs, trigger words…" value="${esc(S.q)}" aria-label="Search LoRAs"/>
      <select data-lv="cat" aria-label="Category"><option value="">All categories</option><option value="__none" ${v.cat === "__none" ? "selected" : ""}>Uncategorized</option>${cats.map((c) => `<option value="${esc(c)}" ${v.cat === c ? "selected" : ""}>${esc(c)}</option>`).join("")}</select>
      <select data-lv="base" aria-label="Base model"><option value="">All base models</option>${bases.map((b) => `<option ${v.base === b ? "selected" : ""}>${esc(b)}</option>`).join("")}<option value="__none" ${v.base === "__none" ? "selected" : ""}>Unknown</option></select>
      <select data-lv="sort" aria-label="Sort">${[["name", "Name"], ["added", "Date added"], ["used", "Last used"], ["uses", "Most used"], ["size", "Size"], ["base", "Base model"]].map(([k, n]) => `<option value="${k}" ${v.sort === k ? "selected" : ""}>${n}</option>`).join("")}</select>
      <button type="button" class="gal-chip" data-l="fav" aria-pressed="${!!v.fav}" title="Favorites only">★</button>
      <button type="button" class="gal-chip" data-l="inuse" aria-pressed="${!!v.inuse}" title="Only LoRAs on for the next image">On</button>
      <button type="button" class="gal-chip" data-l="layout" aria-label="${v.layout === "list" ? "Grid view" : "List view"}" title="${v.layout === "list" ? "Grid view" : "List view"}">${v.layout === "list" ? "▦" : "☰"}</button>
      <button type="button" class="gal-chip" data-l="rescan" title="Rescan the loras folder">↻</button>
    </div>
    <div class="lp-cats">${cats.map((c) => `<button type="button" class="lp-cat ${v.cat === c ? "on" : ""}" data-l="cat" data-c="${esc(c)}">${esc(c)} <span class="muted">${all.filter((x) => (x.categories || []).includes(c)).length}</span></button>`).join("")}<button type="button" class="lp-cat add" data-l="catmanage" aria-expanded="${!!S.catEdit}">✎ Categories</button></div>
    ${S.catEdit ? catEditHtml() : ""}
    <div class="lp-sub muted small">${list.length} of ${all.length} LoRA${all.length === 1 ? "" : "s"}${cb ? ` · checkpoint: <b>${esc(cb)}</b>` : ""} ${hs} ${params().loras.filter((l) => l.name).length ? ` · <b>${params().loras.filter((l) => l.name).length}</b> on for the next image` : ""}</div>`;
    if (!all.length) return toolbar + `<div class="lp-empty"><p>No LoRAs found${S.lib?.dir ? ` in <code>${esc(S.lib.dir)}</code>` : ""}.</p><p class="muted small">Find some in the <a href="#" data-l="tab" data-t="browse">Browse</a> tab${S.lib && !S.lib.dir ? `, and set the loras folder in <a href="#" data-l="tab" data-t="settings">⚙ settings</a>` : ""}.</p></div>`;
    if (!list.length) return toolbar + `<div class="lp-empty"><p class="muted">Nothing matches these filters.</p></div>`;
    const card = (it) => {
      const on = inUse(it);
      const trig = (it.triggers || []).filter((t) => t.on).slice(0, 3);
      if (v.layout === "list") return `<div class="lp-row ${on ? "on" : ""}" data-id="${esc(it.id)}">
        <div class="lp-thumb sm" data-pv="${esc(it.id)}">${phHtml(it)}</div>
        <button type="button" class="lp-main" data-l="detail"><span class="lp-name">${esc(it.name)}</span><span class="muted small">${[it.base ? "" : "", (it.categories || []).join(", "), it.size ? fmtBytes(it.size) : "", it.uses ? `used ${it.uses}×` : ""].filter(Boolean).map(esc).join(" · ")}</span></button>
        ${baseBadge(it)}
        <button type="button" class="icon-btn lp-star ${it.favorite ? "on" : ""}" data-l="star" aria-pressed="${!!it.favorite}" aria-label="Favorite" ${it.readonly ? "disabled" : ""}>${it.favorite ? "★" : "☆"}</button>
        <button type="button" class="btn sm lp-use ${on ? "on" : ""}" data-l="use" aria-pressed="${on}">${on ? "✓ On" : "＋ Use"}</button></div>`;
      return `<div class="lp-card ${on ? "on" : ""}" data-id="${esc(it.id)}">
        <button type="button" class="lp-thumb" data-l="detail" data-pv="${esc(it.id)}" aria-label="Details for ${esc(it.name)}">${phHtml(it)}</button>
        <button type="button" class="icon-btn lp-star ${it.favorite ? "on" : ""}" data-l="star" aria-pressed="${!!it.favorite}" aria-label="Favorite" ${it.readonly ? "disabled" : ""}>${it.favorite ? "★" : "☆"}</button>
        <div class="lp-card-b"><button type="button" class="lp-name" data-l="detail" title="${esc(it.file)}">${esc(it.name)}</button>
        <div class="lp-meta">${baseBadge(it)}${it.hashing ? `<span class="muted small">reading…</span>` : ""}</div>
        <div class="lp-trig">${trig.map((t) => `<span class="lp-tw">${esc(t.w)}</span>`).join("")}</div>
        <button type="button" class="btn sm lp-use ${on ? "on" : ""}" data-l="use" aria-pressed="${on}">${on ? "✓ On" : "＋ Use"}</button></div></div>`;
    };
    return toolbar + `<div class="${v.layout === "list" ? "lp-list" : "lp-grid"}">${list.map(card).join("")}</div>`;
  }
  const phHtml = (it) => `<span class="lp-ph">${esc((it.name || "?").replace(/[^\p{L}\p{N}]/gu, "").slice(0, 2).toUpperCase() || "◇")}</span>`;

  // ----- Detail sheet -----
  function openDetail(id) { S.detail = { id }; paintDetail(); }
  function closeDetail() { S.detail?.el?.remove(); S.detail?.scrim?.remove(); S.detail = null; }
  function paintDetail() {
    const d = S.detail; if (!d || !S.el) return;
    const it = byId(d.id); if (!it) return closeDetail();
    if (!d.el) {
      d.scrim = document.createElement("div"); d.scrim.className = "lp-scrim"; d.scrim.addEventListener("click", closeDetail);
      d.el = document.createElement("div"); d.el.className = "lp-detail" + (L.isPhoneUi() ? " sheet" : ""); d.el.setAttribute("role", "dialog"); d.el.setAttribute("aria-label", "LoRA details");
      d.el.addEventListener("click", onClick); d.el.addEventListener("input", onInput); d.el.addEventListener("change", onChange);
      d.el.addEventListener("keydown", onKey);
      document.body.appendChild(d.scrim); document.body.appendChild(d.el);
    }
    const ro = it.readonly || it.hashing;
    const m = matchNote(it), on = inUse(it);
    const civ = it.civitai;
    const sugg = [...new Set((civ?.tags || []).filter((t) => !(it.categories || []).some((c) => c.toLowerCase() === t.toLowerCase())))].slice(0, 10);
    const cats = (S.lib?.categories || []).filter((c) => !(it.categories || []).includes(c));
    const srcLabel = { civitai: "Civitai", file: "file", tags: "captions", user: "you" };
    const y = d.el.querySelector(".lp-d-body")?.scrollTop || 0;
    d.el.innerHTML = `<div class="lp-d-head"><div class="lp-thumb sm" data-pv="${esc(it.id)}">${phHtml(it)}</div><div class="lp-d-title"><b>${esc(it.name)}</b><span class="muted small">${esc(it.file)}${it.size ? " · " + fmtBytes(it.size) : ""}${it.uses ? ` · used ${it.uses}×` : ""}</span></div><button type="button" class="icon-btn" data-l="dclose" aria-label="Close">✕</button></div>
      <div class="lp-d-body">
        ${ro ? `<p class="muted small">${it.hashing ? "Reading this file… details appear in a moment." : "Restart the helper to 1.6.0 to edit LoRA details."}</p>` : ""}
        <div class="lp-d-row"><button type="button" class="btn sm lp-use ${on ? "on" : ""}" data-l="use" data-id="${esc(it.id)}">${on ? "✓ On for the next image" : "＋ Use in the next image"}</button><button type="button" class="btn sm ${it.favorite ? "on" : ""}" data-l="star" data-id="${esc(it.id)}" ${ro ? "disabled" : ""}>${it.favorite ? "★ Favorite" : "☆ Favorite"}</button></div>
        <div class="cf-sec"><div class="cf-sec-h">Base model</div>
          <div class="cf-inline"><select data-d="base" ${ro ? "disabled" : ""}><option value="">Unknown</option>${LC().BASES.map((b) => `<option ${it.base === b ? "selected" : ""}>${esc(b)}</option>`).join("")}</select><span class="muted small">${it.baseSrc ? `from ${esc(srcLabel[it.baseSrc] || it.baseSrc)}` : ""}</span></div>
          ${m ? `<p class="lp-warn ${m.cls}">⚠ ${esc(m.text)}</p>` : ""}</div>
        <div class="cf-sec"><div class="cf-sec-h">Trigger words</div>
          <p class="muted small">Selected words are added to your prompt when this LoRA is on. Tap a word to select or unselect it.</p>
          <div class="lp-words">${(it.triggers || []).map((t, i) => `<span class="lp-word ${t.on ? "on" : ""}"><button type="button" data-l="wtoggle" data-i="${i}" aria-pressed="${!!t.on}" title="From ${esc(srcLabel[t.src] || "you")}" ${ro ? "disabled" : ""}>${t.on ? "✓ " : ""}${esc(t.w)}</button><button type="button" class="x" data-l="wdel" data-i="${i}" aria-label="Remove ${esc(t.w)}" ${ro ? "disabled" : ""}>✕</button></span>`).join("") || `<span class="muted small">No trigger words found${civ && !civ.found ? " (not on Civitai)" : ""}. Add your own below.</span>`}</div>
          <div class="cf-inline lp-addrow"><input type="text" data-lk="neww" data-enter="1" placeholder="Add trigger words (comma separated)" maxlength="300" ${ro ? "disabled" : ""}/><button type="button" class="btn sm" data-l="wadd" ${ro ? "disabled" : ""}>Add</button></div>
          <label class="row-check"><input type="checkbox" data-d="autoAdd" ${it.autoAdd !== false ? "checked" : ""} ${ro ? "disabled" : ""}/> Auto-add the selected words to my prompt</label></div>
        <div class="cf-sec"><div class="cf-sec-h">Default strength</div>
          <div class="cf-grid"><label class="cf-l">Model<input type="number" step="0.05" min="-4" max="4" data-d="strength" value="${esc(it.strength ?? 1)}" ${ro ? "disabled" : ""}/></label><label class="cf-l">CLIP<input type="number" step="0.05" min="-4" max="4" data-d="clipStrength" value="${esc(it.clipStrength ?? it.strength ?? 1)}" ${ro ? "disabled" : ""}/></label></div>
          <p class="muted small">Used when you turn this LoRA on. You can still change it per image in ⚙ Settings.</p></div>
        <div class="cf-sec"><div class="cf-sec-h">Categories</div>
          <div class="lp-words">${(it.categories || []).map((c) => `<span class="lp-word on"><span class="lbl">${esc(c)}</span><button type="button" class="x" data-l="cdel" data-c="${esc(c)}" aria-label="Remove from ${esc(c)}" ${ro ? "disabled" : ""}>✕</button></span>`).join("") || `<span class="muted small">Not in any category yet.</span>`}</div>
          <div class="cf-inline lp-addrow"><input type="text" list="lp-catlist" data-lk="newc" data-enter="1" placeholder="Add to a category" maxlength="40" ${ro ? "disabled" : ""}/><datalist id="lp-catlist">${cats.map((c) => `<option value="${esc(c)}"></option>`).join("")}</datalist><button type="button" class="btn sm" data-l="cadd" ${ro ? "disabled" : ""}>Add</button></div>
          ${cats.length ? `<div class="lp-sugg"><span class="muted small">Your categories:</span>${cats.slice(0, 16).map((c) => `<button type="button" class="lp-cat" data-l="cpick" data-c="${esc(c)}" ${ro ? "disabled" : ""}>＋ ${esc(c)}</button>`).join("")}</div>` : ""}
          ${sugg.length ? `<div class="lp-sugg"><span class="muted small">Suggested from Civitai:</span>${sugg.map((c) => `<button type="button" class="lp-cat sugg" data-l="cpick" data-c="${esc(c)}" ${ro ? "disabled" : ""}>＋ ${esc(c)}</button>`).join("")}</div>` : ""}</div>
        ${civ?.found ? `<div class="cf-sec"><div class="cf-sec-h">On Civitai</div><p class="small">${esc(civ.name)}${civ.version ? ` · ${esc(civ.version)}` : ""}${httpsUrl(civ.url) ? ` · <a href="${esc(httpsUrl(civ.url))}" target="_blank" rel="noopener noreferrer">Open page ↗</a>` : ""}</p>${civ.description ? `<p class="lp-desc small">${esc(civ.description)}</p>` : ""}</div>` : ""}
        <div class="cf-sec lp-d-row">${it.hash ? `<button type="button" class="btn sm" data-l="lookup" data-id="${esc(it.id)}" ${ro ? "disabled" : ""}>↻ Read file + look up on Civitai</button>` : ""}<span class="spacer"></span><button type="button" class="btn sm danger" data-l="delete" data-id="${esc(it.id)}" ${it.readonly ? "disabled" : ""}>🗑 Delete file</button></div>
      </div>`;
    const nb = d.el.querySelector(".lp-d-body"); if (nb) nb.scrollTop = y;
    fillPreviews(d.el);
  }
  async function patch(it, p) {
    try { const r = await api("/item", { id: it.id, patch: p }); if (r.item) { const i = S.lib.items.findIndex((x) => x.id === it.id); if (i >= 0) S.lib.items[i] = r.item; if (S.detail && S.detail.id === it.id) S.detail.id = r.item.id; } const cs = new Set(S.lib.categories); for (const c of p.categories || []) if (!cs.has(c)) S.lib.categories.push(c); repaint(); }
    catch (e) { toast(e.message, true); }
  }

  // ----- Browse -----
  function browseHtml() {
    const b = S.browse;
    const bases = ["SD 1.5", "SDXL", "Pony", "Illustrious", "NoobAI", "Flux", "SD 3.5"];
    const cb = ckptBase();
    const tools = `<div class="lp-tools">
      <div class="lp-seg" role="group" aria-label="Source"><button type="button" data-l="src" data-s="civitai" aria-pressed="${b.src === "civitai"}">Civitai</button><button type="button" data-l="src" data-s="hf" aria-pressed="${b.src === "hf"}">Hugging Face</button></div>
      <input type="search" class="search lp-q" data-lk="bq" data-enter="1" placeholder="Search ${b.src === "hf" ? "Hugging Face" : "Civitai"} LoRAs" value="${esc(b.q)}" aria-label="Search"/>
      <select data-lb="base" aria-label="Base model"><option value="">Any base model</option>${bases.map((x) => `<option ${b.base === x ? "selected" : ""}>${x}</option>`).join("")}</select>
      <select data-lb="sort" aria-label="Sort"><option value="rated" ${b.sort === "rated" ? "selected" : ""}>${b.src === "hf" ? "Most liked" : "Highest rated"}</option><option value="downloads" ${b.sort === "downloads" ? "selected" : ""}>Most downloaded</option><option value="newest" ${b.sort === "newest" ? "selected" : ""}>Newest</option></select>
      <label class="row-check small"><input type="checkbox" data-lb="nsfw" ${b.nsfw ? "checked" : ""}/> Include NSFW</label>
      <button type="button" class="btn sm primary" data-l="search">Search</button>
    </div>
    ${cb && !b.base ? `<div class="lp-sub muted small">Your checkpoint is ${esc(cb)}. <a href="#" data-l="basematch">Only show ${esc(cb)} LoRAs</a></div>` : ""}
    ${S.lib && !S.lib.dir ? `<p class="lp-warn bad">The helper couldn't find ComfyUI's loras folder. Set it in <a href="#" data-l="tab" data-t="settings">⚙ settings</a> before installing.</p>` : ""}`;
    if (b.err) return tools + `<div class="lp-empty"><p>${esc(b.err)}</p><button type="button" class="btn sm" data-l="search">Try again</button></div>`;
    if (b.loading && !b.items.length) return tools + `<div class="lp-empty"><div class="spinner"></div></div>`;
    if (!b.items.length) return tools + `<div class="lp-empty"><p class="muted">${b.searched ? "No LoRAs found." : "Search to find LoRAs."}</p></div>`;
    const active = new Set((S.jobs || []).filter((j) => ["queued", "downloading", "verifying"].includes(j.state)).map((j) => j.fileName.toLowerCase()));
    const card = (x, i) => {
      const vi = Number(x.vSel || 0), v = x.versions?.[vi] || null;
      const files = v ? v.files : x.files || [];
      const f = files.find((y) => y.primary) || files[0];
      const img = httpsUrl(v?.image || x.image);
      const xb = v?.base || x.base, m = LC().baseMatch(xb, cb);
      const words = (v ? v.triggers : x.triggers) || [];
      const busy = f && active.has(f.name.toLowerCase());
      const inst = x.installed || (f?.sha256 && items().some((it) => it.hash && it.hash === f.sha256));
      return `<div class="lp-card lp-bcard" data-bi="${i}">
        <div class="lp-thumb">${img ? `<img src="${esc(img)}" alt="" loading="lazy" referrerpolicy="no-referrer"/>` : `<span class="lp-ph">${esc((x.name || "?").slice(0, 2).toUpperCase())}</span>`}${x.nsfw ? `<span class="lp-nsfw">NSFW</span>` : ""}</div>
        <div class="lp-card-b"><span class="lp-name" title="${esc(x.name)}">${esc(x.name)}</span>
        <span class="muted small">${x.creator ? "by " + esc(x.creator) + " · " : ""}⬇ ${fmtNum(x.downloads)}${x.rating ? ` · ★ ${x.rating.toFixed(1)}` : x.likes ? ` · ♥ ${fmtNum(x.likes)}` : ""}</span>
        <div class="lp-meta">${xb ? `<span class="lp-base ${m === "bad" ? "bad" : m === "soft" ? "soft" : ""}" title="${m === "bad" ? esc(`Your checkpoint is ${cb}`) : ""}">${m === "bad" ? "⚠ " : ""}${esc(xb)}</span>` : ""}${(x.versions?.length || 0) > 1 ? `<select data-lb="ver" data-bi="${i}" aria-label="Version">${x.versions.map((y, k) => `<option value="${k}" ${k === vi ? "selected" : ""}>${esc(y.name)}</option>`).join("")}</select>` : ""}</div>
        <div class="lp-trig">${words.slice(0, 4).map((w) => `<span class="lp-tw">${esc(w)}</span>`).join("")}</div>
        ${x.description ? `<p class="lp-desc small clamp">${esc(x.description)}</p>` : ""}
        <div class="lp-d-row">${inst ? `<span class="lp-inst">✓ Installed</span>` : busy ? `<span class="muted small">Downloading…</span>` : x.src === "hf" ? `<button type="button" class="btn sm primary" data-l="install" data-bi="${i}">⬇ Install</button>` : f ? `<button type="button" class="btn sm primary" data-l="install" data-bi="${i}">⬇ Install${f.size ? " · " + fmtBytes(f.size) : ""}</button>` : `<span class="muted small">No .safetensors file</span>`}${httpsUrl(x.url) ? `<a class="small" href="${esc(httpsUrl(x.url))}" target="_blank" rel="noopener noreferrer">Page ↗</a>` : ""}</div></div></div>`;
    };
    return tools + `<div class="lp-grid browse">${b.items.map(card).join("")}</div>${b.next ? `<div class="lp-more"><button type="button" class="btn sm" data-l="more" ${b.loading ? "disabled" : ""}>${b.loading ? "Loading…" : "Load more"}</button></div>` : ""}`;
  }
  async function search(more = false) {
    const b = S.browse;
    if (!base() || S.old) return;
    b.loading = true; b.err = ""; if (!more) { b.items = []; b.next = ""; } paint();
    try {
      const qs = new URLSearchParams({ src: b.src, q: b.q, base: b.base, sort: b.sort, nsfw: b.nsfw ? "1" : "0", ...(more && b.next ? { cursor: b.next } : {}) });
      const r = await api("/browse?" + qs, null, { timeout: 30000 });
      b.items = more ? b.items.concat(r.items) : r.items; b.next = r.next || ""; b.searched = true;
    } catch (e) { b.err = "Couldn't search: " + e.message; }
    b.loading = false; paint();
  }
  async function install(x) {
    try {
      let f, meta;
      const cats = view().cat && view().cat !== "__none" ? [view().cat] : [];
      if (x.src === "hf") {
        const r = await api("/hf?repo=" + encodeURIComponent(x.id), null, { timeout: 30000 });
        if (!r.files.length) return toast("That repo has no .safetensors file", true);
        f = r.files[0];
        if (r.files.length > 1) {
          const pick = prompt(`This repo has ${r.files.length} files. Type the number to install:\n` + r.files.map((y, i) => `${i + 1}. ${y.path} (${fmtBytes(y.size)})`).join("\n"), "1");
          if (!pick) return; f = r.files[Number(pick) - 1]; if (!f) return toast("No such file", true);
        }
        meta = { name: x.id, base: r.base || x.base, triggers: r.triggers, image: r.image, url: x.url, tags: x.tags, categories: cats };
      } else {
        const v = x.versions[Number(x.vSel || 0)];
        f = v.files.find((y) => y.primary) || v.files[0];
        meta = { name: x.name, base: v.base, triggers: v.triggers, image: v.image, url: x.url, tags: x.tags, categories: cats };
      }
      const fileName = f.name.replace(/[\\/]/g, "_");
      await api("/download", { src: x.src, url: f.url, fileName, sha256: f.sha256 || "", size: f.size || 0, meta });
      toast(`Downloading ${fileName} to the rig…`);
      pollJobs(true); paint();
    } catch (e) { toast(e.message, true); }
  }

  // ----- Downloads -----
  function downloadsHtml() {
    const js = S.jobs || [];
    if (!js.length) return `<div class="lp-empty"><p class="muted">No downloads yet. Install LoRAs from the <a href="#" data-l="tab" data-t="browse">Browse</a> tab; they download straight to the rig, even with this page closed.</p></div>`;
    const label = { queued: "Waiting", downloading: "Downloading", verifying: "Checking the file", done: "Installed", error: "Failed", paused: "Paused" };
    return `<div class="lp-jobs">${js.map((j) => { const pct = j.total ? Math.min(100, Math.round((j.got / j.total) * 100)) : 0; return `<div class="lp-job ${esc(j.state)}" data-job="${esc(j.id)}">
      <div class="lp-job-h"><b>${esc(j.name || j.fileName)}</b><span class="muted small">${esc(label[j.state] || j.state)}${j.state === "downloading" ? ` · ${pct}%${j.speed ? ` · ${fmtBytes(j.speed)}/s` : ""}` : ""}${j.total ? ` · ${fmtBytes(j.got)} / ${fmtBytes(j.total)}` : ""}</span></div>
      <div class="lp-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${j.state === "done" ? 100 : pct}%"></i></div>
      ${j.error ? `<p class="lp-warn bad small">${esc(j.error)}</p>` : ""}
      <div class="lp-d-row">${["downloading", "queued", "verifying"].includes(j.state) ? `<button type="button" class="btn sm" data-l="jcancel">Pause</button>` : ""}${["paused", "error"].includes(j.state) ? `<button type="button" class="btn sm" data-l="jresume">${j.state === "error" ? "Retry" : "Resume"}</button><button type="button" class="btn sm danger" data-l="jdiscard">Discard</button>` : ""}${j.state === "done" ? `<button type="button" class="btn sm" data-l="jshow" data-f="${esc(j.fileName)}">Show in library</button>` : ""}</div></div>`; }).join("")}</div>`;
  }
  async function pollJobs(now = false) {
    clearTimeout(S.jobsT);
    const tick = async () => {
      let r = null; try { r = await api("/jobs", null, { timeout: 9000 }); } catch {}
      if (r) {
        const wasDone = new Set((S.jobs || []).filter((j) => j.state === "done").map((j) => j.id));
        S.jobs = r.jobs;
        if (r.jobs.some((j) => j.state === "done" && !wasDone.has(j.id))) { await load(true); CF().loadObj?.(true); }
        if (S.el) { if (S.tab === "downloads") paint(); else S.el.querySelector(".lp-tabs").innerHTML = tabsHtml(); }
      }
      if (S.el && (S.jobs || []).some((j) => ["queued", "downloading", "verifying"].includes(j.state))) S.jobsT = setTimeout(tick, 1000);
    };
    if (now) tick(); else S.jobsT = setTimeout(tick, 1000);
  }

  // ----- Stacks -----
  function stacksHtml() {
    const st = S.lib?.stacks || [], cur = params().loras.filter((l) => l.name);
    const short = (n) => n.replace(/\\/g, "/").split("/").pop().replace(/\.(safetensors|pt|ckpt)$/i, "");
    return `<div class="lp-stacks">
      <div class="lp-stack cur"><div class="lp-job-h"><b>On for the next image</b><span class="muted small">${cur.length} LoRA${cur.length === 1 ? "" : "s"}</span></div>
        <div class="lp-trig">${cur.map((l) => `<span class="lp-tw">${esc(short(l.name))} ${Number(l.strength ?? 1)}</span>`).join("") || `<span class="muted small">Turn LoRAs on in the Library first.</span>`}</div>
        <div class="cf-inline lp-addrow"><input type="text" data-lk="stackname" data-enter="1" placeholder="Name this combo, e.g. Anime + detail" maxlength="60" ${cur.length ? "" : "disabled"}/><button type="button" class="btn sm primary" data-l="stacksave" ${cur.length ? "" : "disabled"}>Save stack</button></div></div>
      ${st.map((s) => `<div class="lp-stack" data-st="${esc(s.id)}"><div class="lp-job-h"><b>${esc(s.name)}</b><span class="muted small">${s.loras.length} LoRA${s.loras.length === 1 ? "" : "s"}</span></div>
        <div class="lp-trig">${s.loras.map((l) => { const ok = !C().obj || C().obj.loras.some((x) => norm(x) === norm(l.name)); return `<span class="lp-tw ${ok ? "" : "miss"}" title="${ok ? "" : "Not found on the rig"}">${esc(short(l.name))} ${l.strength}</span>`; }).join("")}</div>
        <div class="lp-d-row"><button type="button" class="btn sm primary" data-l="stackon">Turn on</button><button type="button" class="btn sm" data-l="stackadd">Add to current</button><button type="button" class="btn sm" data-l="stackupd" ${cur.length ? "" : "disabled"} title="Replace with the LoRAs on now">Update</button><button type="button" class="btn sm" data-l="stackren">Rename</button><button type="button" class="btn sm danger" data-l="stackdel">Delete</button></div></div>`).join("")}
      ${st.length ? "" : `<p class="muted small">Stacks are named LoRA combos with their strengths, like “anime style + detail tweaker”. Turn one on in one click here or from ⚙ Settings.</p>`}</div>`;
  }

  // ----- Settings -----
  function settingsHtml() {
    const l = S.lib || {};
    return `<div class="lp-settings">
      <div class="cf-sec"><div class="cf-sec-h">LoRA folder on the PC</div>
        <p class="small">${l.dir ? `<code>${esc(l.dir)}</code> <span class="muted">(${esc(l.dirSet ? "set by you" : l.dirHow || "found automatically")})</span>` : `<span class="lp-warn bad">Not found.</span> Set ComfyUI's <code>models\\loras</code> folder.`}</p>
        <div class="cf-inline lp-addrow"><input type="text" data-lk="dir" placeholder="C:\\ComfyUI\\models\\loras" value="${esc(l.dirSet ? l.dir : "")}"/><button type="button" class="btn sm" data-l="setdir">Save</button>${l.dirSet ? `<button type="button" class="btn sm" data-l="autodir">Find automatically</button>` : ""}</div></div>
      <div class="cf-sec"><div class="cf-sec-h">Civitai API key ${l.civitaiKey ? `<span class="lp-inst">✓ saved</span>` : ""}</div>
        <p class="muted small">Some Civitai downloads need one (civitai.com → Account settings → API keys). It's stored in the helper config on your PC and never sent back to this page.</p>
        <div class="cf-inline lp-addrow"><input type="password" data-lk="civkey" autocomplete="off" placeholder="${l.civitaiKey ? "•••••••• (saved)" : "Paste your API key"}"/><button type="button" class="btn sm" data-l="setkey">Save</button>${l.civitaiKey ? `<button type="button" class="btn sm danger" data-l="clearkey">Remove</button>` : ""}</div></div>
      <div class="cf-sec"><div class="cf-sec-h">Hugging Face token ${l.hfToken ? `<span class="lp-inst">✓ saved</span>` : ""}</div>
        <p class="muted small">Only needed for gated repos. Kept on the PC like the Civitai key.</p>
        <div class="cf-inline lp-addrow"><input type="password" data-lk="hftok" autocomplete="off" placeholder="${l.hfToken ? "•••••••• (saved)" : "hf_…"}"/><button type="button" class="btn sm" data-l="sethf">Save</button>${l.hfToken ? `<button type="button" class="btn sm danger" data-l="clearhf">Remove</button>` : ""}</div></div>
      <div class="cf-sec"><div class="cf-sec-h">Previews</div><p class="muted small">${l.vault ? "🔒 Preview images are encrypted in the image vault on the PC and shown only while it's unlocked." : "Preview images are kept in the helper's private folder (~/.lmstudio-agent/lora-previews), not in ComfyUI. Turn on image protection (⚙ Settings → Privacy) to encrypt them."}</p></div>
    </div>`;
  }

  // ---------- events ----------
  async function onClick(e) {
    const b = e.target.closest("[data-l]"); if (!b || b.disabled) return;
    if (b.tagName === "A") e.preventDefault?.();
    const a = b.dataset.l, v = view();
    const it = byId(b.dataset.id || b.closest("[data-id]")?.dataset.id || (a.startsWith("w") || a.startsWith("c") ? S.detail?.id : ""));
    const bx = S.browse.items[Number(b.dataset.bi ?? b.closest("[data-bi]")?.dataset.bi)];
    const stk = (S.lib?.stacks || []).find((s) => s.id === b.closest("[data-st]")?.dataset.st);
    const job = b.closest("[data-job]")?.dataset.job;
    const val = (k) => (S.el.querySelector(`[data-lk="${k}"]`) || S.detail?.el?.querySelector(`[data-lk="${k}"]`))?.value ?? "";
    switch (a) {
      case "close": return close();
      case "dclose": return closeDetail();
      case "reload": return load(true).then(paint);
      case "tab": S.tab = b.dataset.t; closeDetail(); paint(); if (S.tab === "browse" && !S.browse.items.length) search(); if (S.tab === "downloads") pollJobs(true); return;
      case "fav": v.fav = !v.fav; saveView(); return paint();
      case "inuse": v.inuse = !v.inuse; return paint();
      case "layout": v.layout = v.layout === "list" ? "grid" : "list"; saveView(); return paint();
      case "rescan": toast("Rescanning the loras folder…"); await load("rescan"); CF().loadObj?.(true); return paint();
      case "cat": v.cat = v.cat === b.dataset.c ? "" : b.dataset.c; saveView(); return paint();
      case "catmanage": S.catEdit = !S.catEdit; return paint();
      case "catadd": { const n = val("catnew").trim(); if (n) await catOp({ add: n }); S.el.querySelector('[data-lk="catnew"]')?.focus(); return; }
      case "catren": { const from = b.closest("[data-cat]").dataset.cat, to = val("cat" + b.dataset.i).trim(); if (to && to !== from) { await catOp({ rename: { from, to } }); if (view().cat === from) { view().cat = to; saveView(); } } return; }
      case "catdel": { const c = b.closest("[data-cat]").dataset.cat; if (confirm(`Delete the category “${c}”? The LoRAs in it stay in your library.`)) { if (view().cat === c) { view().cat = ""; saveView(); } await catOp({ remove: c }); } return; }
      case "detail": if (it) openDetail(it.id); return;
      case "use": if (it) { use(it, !inUse(it)); paint(); } return;
      case "star": if (it && !it.readonly) { await patch(it, { favorite: !it.favorite }); } return;
      case "wtoggle": if (it) { const t = it.triggers.map((x, i) => (i === Number(b.dataset.i) ? { ...x, on: !x.on } : x)); await patch(it, { triggers: t }); } return;
      case "wdel": if (it) { await patch(it, { triggers: it.triggers.filter((_, i) => i !== Number(b.dataset.i)) }); } return;
      case "wadd": { const nw = LC().splitWords(S.detail?.el?.querySelector('[data-lk="neww"]')?.value); if (it && nw.length) await patch(it, { triggers: [...it.triggers, ...nw.map((w) => ({ w, on: true, src: "user" }))] }); S.detail?.el?.querySelector('[data-lk="neww"]')?.focus(); return; }
      case "cdel": if (it) await patch(it, { categories: it.categories.filter((c) => c !== b.dataset.c) }); return;
      case "cpick": if (it) await patch(it, { categories: [...(it.categories || []), b.dataset.c] }); return;
      case "cadd": { const c = String(S.detail?.el?.querySelector('[data-lk="newc"]')?.value || "").trim(); if (it && c) await patch(it, { categories: [...(it.categories || []), c] }); return; }
      case "lookup": if (it) { toast("Reading the file and checking Civitai…"); try { await api("/lookup", { id: it.id }, { timeout: 60000 }); await load(true); repaint(); toast(byId(it.id)?.civitai?.found ? "Found on Civitai" : "Not on Civitai; read what the file has"); } catch (er) { toast(er.message, true); } } return;
      case "delete": if (it && confirm(`Delete ${it.file} from the PC? This removes the LoRA file from ComfyUI's loras folder and can't be undone.`)) { try { await api("/delete", { id: it.id }); use(it, false); closeDetail(); await load(true); CF().loadObj?.(true); paint(); toast("LoRA deleted"); } catch (er) { toast(er.message, true); } } return;
      case "src": S.browse.src = b.dataset.s; S.browse.items = []; return search();
      case "search": S.browse.q = val("bq"); return search();
      case "more": return search(true);
      case "basematch": S.browse.base = ckptBase(); return search();
      case "install": if (bx) { b.disabled = true; await install(bx); } return;
      case "jcancel": case "jresume": case "jdiscard": try { const r = await api(`/jobs/${job}/${a.slice(1)}`, {}); S.jobs = r.jobs; paint(); pollJobs(true); } catch (er) { toast(er.message, true); } return;
      case "jshow": S.tab = "library"; S.q = (b.dataset.f || "").replace(/\.safetensors$/i, ""); paint(); return;
      case "stacksave": { const n = val("stackname").trim(); if (!n) { toast("Give the stack a name", true); S.el.querySelector('[data-lk="stackname"]')?.focus(); return; } try { await saveStack(n, params().loras.filter((l) => l.name)); } catch (er) { toast(er.message, true); } return; }
      case "stackon": if (stk) applyStack(stk, "replace"); return;
      case "stackadd": if (stk) applyStack(stk, "add"); return;
      case "stackupd": if (stk && confirm(`Replace “${stk.name}” with the LoRAs that are on now?`)) await setStacks(S.lib.stacks.map((s) => (s.id === stk.id ? { ...s, loras: params().loras.filter((l) => l.name).map((l) => ({ name: l.name, strength: l.strength ?? 1, clipStrength: l.clipStrength ?? l.strength ?? 1 })) } : s))).catch((er) => toast(er.message, true)); return;
      case "stackren": if (stk) { const n = prompt("Stack name", stk.name); if (n && n.trim()) await setStacks(S.lib.stacks.map((s) => (s.id === stk.id ? { ...s, name: n.trim() } : s))).catch((er) => toast(er.message, true)); } return;
      case "stackdel": if (stk && confirm(`Delete the stack “${stk.name}”? The LoRA files stay.`)) await setStacks(S.lib.stacks.filter((s) => s.id !== stk.id)).catch((er) => toast(er.message, true)); return;
      case "setdir": case "autodir": try { S.lib = await api("/config", { dir: a === "autodir" ? "" : val("dir") }, { timeout: 30000 }); toast("Folder saved"); CF().loadObj?.(true); paint(); } catch (er) { toast(er.message, true); } return;
      case "setkey": case "clearkey": try { const k = a === "clearkey" ? "" : val("civkey").trim(); if (a === "setkey" && !k) return toast("Paste the key first", true); S.lib = await api("/config", { civitaiKey: k }, { timeout: 30000 }); toast(k ? "Civitai key saved on the PC" : "Civitai key removed"); paint(); } catch (er) { toast(er.message, true); } return;
      case "sethf": case "clearhf": try { const k = a === "clearhf" ? "" : val("hftok").trim(); if (a === "sethf" && !k) return toast("Paste the token first", true); S.lib = await api("/config", { hfToken: k }, { timeout: 30000 }); toast(k ? "Token saved on the PC" : "Token removed"); paint(); } catch (er) { toast(er.message, true); } return;
    }
  }
  let qT = null;
  function onInput(e) {
    const t = e.target;
    if (t.dataset.lk === "q") { S.q = t.value; clearTimeout(qT); qT = setTimeout(paint, 150); }
    if (t.dataset.lk === "bq") S.browse.q = t.value;
  }
  async function onChange(e) {
    const t = e.target, v = view();
    if (t.dataset.lv) { v[t.dataset.lv] = t.value; saveView(); return paint(); }
    if (t.dataset.lb === "ver") { const x = S.browse.items[Number(t.dataset.bi)]; if (x) x.vSel = Number(t.value); return paint(); }
    if (t.dataset.lb) { S.browse[t.dataset.lb] = t.type === "checkbox" ? t.checked : t.value; return search(); }
    if (t.dataset.d && S.detail) {
      const it = byId(S.detail.id); if (!it) return;
      const k = t.dataset.d;
      if (k === "autoAdd") return patch(it, { autoAdd: t.checked }).then(() => CF().paint());
      if (k === "base") return patch(it, { base: t.value });
      if (k === "strength" || k === "clipStrength") { const n = parseFloat(t.value); if (Number.isFinite(n)) await patch(it, { [k]: n }); }
    }
  }
  function catEditHtml() {
    const cats = S.lib?.categories || [];
    return `<div class="lp-catedit"><div class="lp-job-h"><b>Categories</b><button type="button" class="icon-btn" data-l="catmanage" aria-label="Close">✕</button></div>
      ${cats.map((c, i) => `<div class="cf-inline lp-addrow" data-cat="${esc(c)}"><input type="text" data-lk="cat${i}" value="${esc(c)}" maxlength="40" aria-label="Category name"/><button type="button" class="btn sm" data-l="catren" data-i="${i}">Rename</button><button type="button" class="btn sm danger" data-l="catdel">Delete</button></div>`).join("") || `<p class="muted small">No categories yet.</p>`}
      <div class="cf-inline lp-addrow"><input type="text" data-lk="catnew" data-enter="1" placeholder="New category" maxlength="40"/><button type="button" class="btn sm primary" data-l="catadd">Add</button></div></div>`;
  }
  async function catOp(body) { try { await api("/categories", body); await load(true); paint(); } catch (er) { toast(er.message, true); } }
  window.LMWLoras = { open, close, load, ensure: () => (S.lib || S.old ? Promise.resolve(S.lib) : load().catch(() => null)), byName, triggers, removeTrigger, used, ckptBase, matchNote, applyStack, saveStack, get stacks() { return S.lib?.stacks || []; }, get lib() { return S.lib; }, get old() { return S.old; }, onLocked: () => { dropPreviews(); if (S.el) paint(); }, get isOpen() { return !!S.el; } };
};
