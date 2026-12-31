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
    mode: "lora",
    lib: null, ckptLib: null, ckptErr: "", ckptLoading: null, ckptAt: 0, err: "", loading: null, old: false, at: 0, helper: null, details: new Map(), ckptDetails: new Map(),
    tab: "library", el: null, detail: null, q: "", ckptQ: "", ckptBaseF: "", ckptSort: "name",
    previews: new Map(), prevMiss: new Set(),
    browse: { src: "civitai", q: "", base: "", sort: "downloads", nsfw: false, items: [], next: "", loading: false, err: "" },
    ckptBrowse: { src: "civitai", q: "", base: "", sort: "downloads", nsfw: false, cat: "all", items: [], next: "", loading: false, err: "" },

    jobs: [], jobsT: null, info: null, xpv: new Map(), ckpt: { name: "", base: "", src: "" }, ckptReq: "",
    ask: null, ren: null, hfPick: null, loadSeq: 0, starting: new Set(),
  };
  const base = () => L.rigBase;
  const vsess = () => CF()?.state?.vsess || "";
  const fmtKB = (n) => (n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + " MB" : n < 1024 ? n + " B" : Math.round(n / 1024) + " KB");
  // 1.6.3: the timeout is an IDLE timeout (reset whenever bytes arrive), and the body is read with progress counting.
  // Before, a fixed 30 s covered the whole download, and an abort while the body streamed was swallowed: the page then
  // said "The helper sent an empty answer (HTTP 200)" although the helper had sent everything fine.
  async function api(path, body = null, opts = {}) {
    const ctrl = new AbortController();
    const idle = opts.timeout || 30000;
    let t = null, timedOut = false;
    const arm = () => { clearTimeout(t); t = setTimeout(() => { timedOut = true; ctrl.abort(); }, idle); };
    const shown = "/api/loras" + (path.split("?")[0] || "");
    const chunks = []; let got = 0, status = 0;
    const slowMsg = () => `The helper's answer was too slow to arrive (${fmtKB(got)} received for ${shown}, nothing new for ${Math.round(idle / 1000)}s). The connection through the tunnel may be slow; try again.`;
    arm();
    try {
      let r;
      try {
        r = await fetch(base() + "/api/loras" + path, { method: body ? "POST" : "GET", signal: ctrl.signal, headers: { Authorization: "Bearer " + L.helperToken(), ...(vsess() ? { "X-LMW-Vault": vsess() } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      } catch (e) {
        if (timedOut) throw Object.assign(new Error(`The helper didn't answer within ${Math.round(idle / 1000)}s for ${shown}.`), { net: true });
        throw Object.assign(new Error("Couldn't reach the helper: the connection dropped before it answered."), { net: true });
      }
      status = r.status;
      try {
        if (r.body && r.body.getReader) {
          const rd = r.body.getReader();
          for (;;) { const { done, value } = await rd.read(); if (done) break; if (value && value.length) { chunks.push(value); got += value.length; arm(); } }
        } else { const ab = await r.arrayBuffer(); chunks.push(new Uint8Array(ab)); got += ab.byteLength; }
      } catch (e) {
        console.warn(`[loras] ${shown} → HTTP ${status}, body read failed after ${got} bytes: ${e.name}: ${e.message}`);
        if (timedOut) throw Object.assign(new Error(slowMsg()), { net: true });
        throw Object.assign(new Error(`The connection dropped while the helper's answer was downloading (${fmtKB(got)} received for ${shown}). Try again.`), { net: true });
      }
      const txt = new TextDecoder().decode(chunks.length === 1 ? chunks[0] : concatBytes(chunks, got));
      let j = null, parsed = false; try { j = JSON.parse(txt); parsed = true; } catch {}
      if (!r.ok) { const e = new Error((j && typeof j === "object" && typeof j.error === "string" && j.error) || (r.status === 404 ? "old" : `Helper error ${r.status}`)); e.status = r.status; if (j && typeof j === "object" && j.fix) e.fix = String(j.fix); throw e; }
      if (!parsed || !j || typeof j !== "object" || Array.isArray(j)) {
        const what = !txt.trim() ? "an empty answer" : !parsed ? `an answer that isn't valid JSON (${txt.trim().slice(0, 60).replace(/\s+/g, " ")})` : j === null ? "“null”" : Array.isArray(j) ? "a list" : `a ${typeof j}`;
        console.warn(`[loras] ${shown} → HTTP ${r.status}, ${what}, ${got} bytes`, txt.slice(0, 300));
        const e = new Error(txt.trim() && !parsed
          ? `The helper's answer for ${shown} isn't valid JSON (${fmtKB(got)} received, HTTP ${r.status}). Starts with: ${txt.trim().slice(0, 60)}`
          : `The helper sent ${what} (HTTP ${r.status}, ${got} bytes) for ${shown}. Check the helper's window on your PC for a “[helper]” or “[loras]” error line.`);
        e.status = r.status; e.badBody = true; throw e;
      }
      if (j.helper) S.helper = j.helper;
      return j;
    } finally { clearTimeout(t); }
  }
  function concatBytes(chunks, total) { const out = new Uint8Array(total); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; } return out; }
  const P = () => CF().prefs();
  const activeScope = () => (CF().scope ? CF().scope() : P());
  const params = () => { const p = activeScope().params; if (!Array.isArray(p.loras)) p.loras = []; return p; };
  // 1.9.4: in Simple Video with High-Noise + Low-Noise on, a newly added LoRA gets its stage from its file name.
  const stageFor = (name) => {
    try {
      const sc = activeScope();
      if (!sc || sc !== CF().prefs?.().video || sc.useAdvanced && sc.advanced?.workflow || !sc.params?.dualStage) return {};
      const st = window.LMWComfyCore?.inferLoraStage?.(name) || "both";
      return st === "high" || st === "low" ? { stage: st } : {};
    } catch { return {}; }
  };
  const view = () => (P().loraView ||= { layout: "grid", sort: "name", cat: "", base: "", fav: false });
  const saveView = () => CF().savePrefs();
  // Browse source / base model / sort / NSFW are remembered per account (loraView.browse), so a reload keeps the chosen sort.
  const saveBrowsePrefs = () => { const b = br(); view()[isCkptMode() ? "ckptBrowse" : "browse"] = { src: b.src, base: b.base, sort: b.sort, nsfw: !!b.nsfw, sortPicked: !!b.sortPicked }; saveView(); };
  // 1.7.12: a search with new words uses Relevance (the site's own ranking for the words) unless the user picked a sort themselves.
  // Clearing the words goes back to the order that was used before.
  function useRelevanceForNewWords() {
    const b = br(), q = String(b.q || "").trim();
    if (b.sortPicked) return;
    if (q && q !== b.lastQ && b.sort !== "relevance") { b.beforeRel = b.sort; b.sort = "relevance"; b.autoRel = true; }
    else if (!q && b.autoRel) { b.sort = b.beforeRel || "downloads"; b.autoRel = false; }
    b.lastQ = q;
    saveBrowsePrefs();
  }
  function restoreBrowsePrefs() {
    const b = br(), p = view()[isCkptMode() ? "ckptBrowse" : "browse"]; if (!p || b.restored) return; b.restored = true;
    if (p.src === "hf" || p.src === "civitai" || p.src === "modelscope") b.src = p.src;
    if (typeof p.base === "string") b.base = p.base;
    if (["relevance", "rated", "likes", "downloads", "newest"].includes(p.sort) && !(p.sort === "rated" && b.src !== "civitai")) { b.sort = p.sort; if (p.sortPicked) b.sortPicked = true; }   // Hugging Face has no "Highest rated"
    b.nsfw = !!p.nsfw;
  }
  const norm = (n) => String(n || "").replace(/\\/g, "/").toLowerCase();
  const fmtBytes = (n) => (n > 1e9 ? (n / 1e9).toFixed(1) + " GB" : n > 1e6 ? (n / 1e6).toFixed(0) + " MB" : Math.round((n || 0) / 1e3) + " KB");
  const fmtNum = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n || 0));
  const httpsUrl = (u) => (typeof u === "string" && (/^https:\/\/[^\s"'<>]+$/.test(u) || (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(u) && /^(localhost|127\.0\.0\.1)$/.test(location.hostname))) ? u : "");

  // ---------- library data ----------
  async function load(force = false) {
    if (!base()) { S.err = "Connect the rig helper in Settings first."; return null; }
    // Share an in-flight list request, unless something was edited after it started (then it's stale: fetch again).
    if (S.loading && (!force || S.loadingSeq === S.loadSeq)) return S.loading;
    if (S.lib && !force && Date.now() - S.at < 15000) return S.lib;
    // A forced reload while another list request is still on its way (slow link) starts a new request; the older
    // answer is dropped when it arrives, so it can't bring back a category / edit that was changed meanwhile.
    const seq = S.loadingSeq = S.loadSeq;
    const mine = S.loading = (async () => {
      try {
        const lib = await api(force === "rescan" ? "?rescan=1" : "", null, { timeout: 30000 });
        if (seq !== S.loadSeq) return S.lib;
        for (const k of ["items", "jobs", "categories", "stacks"]) if (!Array.isArray(lib[k])) lib[k] = k === "jobs" ? (Array.isArray(S.jobs) ? S.jobs : []) : [];
        S.lib = lib; S.err = ""; S.old = false; S.at = Date.now(); S.jobs = lib.jobs;
        if (lib.loraDl) { if (!L.watchLive) L.dlPush?.({ type: "dl", full: true, jobs: lib.jobs }); S.jobs = (L.dlJobs || lib.jobs).slice(); } // 1.7.5: progress is pushed, the list's copy only fills the gap before the stream is up
      }
      catch (e) { if (e.status === 404 || e.message === "old") { S.old = true; S.err = ""; } else S.err = e.message; }
      if (S.loading === mine) S.loading = null;
      // One follow-up poll at a time while the rig hashes / looks up LoRAs (before, every load started its own chain, so
      // edits during hashing multiplied the list downloads), slower when hidden or on a slow link.
      if ((S.lib?.hashing?.pending || S.lib?.looking) && !S.hashT) S.hashT = setTimeout(() => { S.hashT = null; if (S.el || C().panel) load(true).then(repaint); }, L.pollDelay ? L.pollDelay(2500, true) * (window.LMWNet?.slow?.() ? 2 : 1) : 2500);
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
  // An open detail / popover follows its LoRA when the id changes from "f:<file>" to the SHA256 once hashing finishes
  // (before, the detail sheet closed by itself and the edits in it were lost).
  function resolveId(id, file) {
    if (byId(id)) return id;
    if (file) { const x = items().find((y) => norm(y.file) === norm(file)); if (x) return x.id; }
    return id;
  }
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
  // 1.7.13: one list, one value per LoRA. The library item's strength / CLIP / trigger words and the row in ⚙ Settings
  // (params.loras) are the same setting seen from two places: an edit in either one is copied to the other at once.
  const rowsOf = (it) => params().loras.filter((l) => l.name && norm(l.name) === norm(it.file));
  const inUse = (it) => rowsOf(it).some((l) => l.on !== false);
  // Library edit → the rows already in the generation list (strength, CLIP; a word / auto-add edit drops the row's own word list).
  function syncRows(it, p) {
    const rows = rowsOf(it); if (!rows.length) return;
    for (const l of rows) {
      for (const k of ["strength", "clipStrength"]) if (k in p && Number.isFinite(Number(p[k]))) l[k] = Number(p[k]);
      if ("triggers" in p || "autoAdd" in p) delete l.words;
    }
    CF().savePrefs();
  }
  // Settings row edit → the library item (debounced; typing in a number box sends one save, not one per key).
  const rowQ = new Map();
  function rowEdited(name, v, now = false) {
    const it = byName(name); if (!it || it.readonly || it.id?.startsWith("n:")) return;
    const key = norm(it.file); const q = rowQ.get(key) || {}; clearTimeout(q.t); q.v = { ...(q.v || {}), ...v };
    const send = () => {
      rowQ.delete(key); const cur = byName(name); if (!cur) return;
      const p = {}; for (const k of ["strength", "clipStrength"]) if (k in q.v && Number.isFinite(Number(q.v[k])) && Number(cur[k] ?? (k === "clipStrength" ? cur.strength : 1) ?? 1) !== Number(q.v[k])) p[k] = Number(q.v[k]);
      if (Object.keys(p).length) patch(cur, p, { fromRow: true });
    };
    if (now) return send();
    q.t = setTimeout(send, 600); rowQ.set(key, q);
  }
  function use(it, on = true) {
    const p = params();
    const had = rowsOf(it);
    if (on && had.length) { for (const l of had) l.on = true; }
    else if (on) p.loras.push({ name: it.file, strength: Number(it.strength ?? 1), clipStrength: Number(it.clipStrength ?? it.strength ?? 1), ...stageFor(it.file) });
    if (!on) p.loras = p.loras.filter((l) => norm(l.name) !== norm(it.file));
    const sc = activeScope();
    if (sc.useAdvanced && sc.advanced && on && sc.advanced.applyLoras === undefined) sc.advanced.applyLoras = true;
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
      const row = { name: l.name, strength: l.strength, clipStrength: l.clipStrength ?? l.strength, ...(l.stage ? {} : stageFor(l.name)) };
      if (i >= 0) p.loras[i] = { ...p.loras[i], ...row }; else p.loras.push(row);
    }
    CF().savePrefs(); CF().paint(); if (S.el) paint();
    toast(`Stack “${st.name}” on${missing.length ? ` · ${missing.length} LoRA${missing.length > 1 ? "s" : ""} not found on the rig` : ""}`, !!missing.length);
  }
  // 1.6.7: stacks change by one op ({add} / {update} / {remove}) on the rig's current list. Before, the page sent its
  // whole (possibly old) list: a stack saved before the library had loaded (slow link) wiped every other stack, and one
  // saved on another device was lost. "stacks" is still sent for helpers older than 1.6.7.
  async function saveStack(name, loras) {
    if (!S.lib) await load(true);
    if (!S.lib) throw new Error(S.err || "The LoRA library hasn't loaded yet. Try again.");
    const st = { name, loras: loras.map((l) => ({ name: l.name, strength: Number(l.strength ?? 1), clipStrength: Number(l.clipStrength ?? l.strength ?? 1) })), at: Date.now() };
    const list = (S.lib.stacks || []).slice(); list.push(st);
    const r = await api("/stacks", { stacks: list, op: { add: st } }); S.loadSeq++; if (S.lib && Array.isArray(r.stacks)) S.lib.stacks = r.stacks;
    toast(`Stack “${name}” saved`); repaint();
  }
  async function setStacks(list, op) { const r = await api("/stacks", { stacks: list, ...(op ? { op } : {}) }); S.loadSeq++; if (S.lib && Array.isArray(r.stacks)) S.lib.stacks = r.stacks; repaint(); }
  // Trigger words for the next image (comfy.js puts them in the prompt and shows them as chips).
  function triggers() { return LC() ? LC().activeTriggers(params().loras.filter((l) => l.name), byName) : []; }
  function removeTrigger(w, lora) {
    const p = params(); const l = p.loras.find((x) => norm(x.name) === norm(lora)); if (!l) return;
    const it = byName(lora), lw = String(w).toLowerCase();
    // A library LoRA: turn the word off in the library too (the same switch as in its sheet), so both places agree.
    if (it && !it.readonly && !String(it.id).startsWith("n:") && Array.isArray(it.triggers) && it.triggers.some((x) => x.w.toLowerCase() === lw)) {
      delete l.words; CF().savePrefs();
      return void patch(it, { triggers: it.triggers.map((x) => (x.w.toLowerCase() === lw ? { ...x, on: false } : x)) });
    }
    const cur = Array.isArray(l.words) ? l.words : (it?.triggers || []).filter((x) => x.on).map((x) => x.w);
    l.words = cur.filter((x) => x.toLowerCase() !== lw);
    CF().savePrefs(); CF().paint();
  }
  function used(names) { if (!S.old && base() && names.length) api("/used", { files: names }).then(() => { for (const n of names) { const it = byName(n); if (it) { it.uses = (it.uses || 0) + 1; it.lastUsed = Date.now(); } } }).catch(() => {}); }

  // ---------- previews (fetched with the helper token + vault session; blob URLs in memory only) ----------
  // Low data (Data saver) and downscaled previews on the LoRA page (1.7.3), same rules as the gallery:
  //   • every LoRA picture is a downscaled preview: library previews through the helper's ?w= (450 px on cards, 768 px in
  //     the info view), Civitai images through the CDN's /width=NNN/ segment. The info view has a "Full image" button.
  //   • Data saver on: a Load placeholder until the user taps it (Load all for the visible list). Loaded = in memory only.
  const LD = (window.LMWLowData ||= { ok: new Set() });
  const ldOn = () => !!window.LMWNet?.slow?.();
  const PV = (window.LMWPreviews ||= { ok: null });
  const CARD_W = 450, INFO_W = 768;
  const isUltra = () => !!window.LMWNet?.ultra?.();
  const cardW = () => (isUltra() ? 240 : CARD_W);
  const pvExtra = () => (isUltra() ? "&q=55&fmt=pjpg" : ldOn() ? "&fmt=pjpg" : "");
  const libLocked = () => !!CF()?.vaultLocked?.();
  const isCkptMode = () => S.mode === "checkpoint";
  const br = () => (isCkptMode() ? S.ckptBrowse : S.browse);
  const ckptItems = () => S.ckptLib?.items || [];
  const ckptById = (id) => ckptItems().find((x) => x.id === id) || null;
  const ckptByFile = (f) => ckptItems().find((x) => norm(x.file) === norm(f)) || null;
  async function loadCkpts(force = false) {
    if (!base() || S.old) return null;
    if (S.ckptLoading && !force) return S.ckptLoading;
    if (!force && S.ckptLib && Date.now() - S.ckptAt < 20000) return S.ckptLib;
    const rescan = force === "rescan";
    const p = api(rescan ? "/checkpoints?rescan=1" : "/checkpoints", null, { timeout: rescan ? 60000 : 30000 }).then((r) => {
      if (!Array.isArray(r.items)) r.items = [];
      S.ckptLib = r; S.ckptErr = ""; S.ckptAt = Date.now();
      return r;
    }).catch((e) => { S.ckptErr = e.message; return null; }).finally(() => { if (S.ckptLoading === p) S.ckptLoading = null; });
    S.ckptLoading = p;
    return p;
  }
  const libKey = (it, n = 0) => (it?.kind === "checkpoint" ? "ckpt:" : "lora:") + (it?.hash || it?.id || "") + ":" + n;
  const civKey = (u) => "loraciv:" + u;
  const ldAllowed = (k) => LD.ok.has(k);
  // Civitai CDN width transform: …/<uuid>/width=NNN/<file> (or original=true). Other hosts are left alone.
  const isVideoUrl = (u) => /\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(String(u || ""));
  function civWidth(u, w) {
    if (!/^https:\/\/image\.civitai\.com\//.test(u)) return u;
    if (/\/(width|original)=[^/]*\//.test(u)) return u.replace(/\/(width|original)=[^/]*\//, `/width=${w}/`);
    return u.replace(/\/([^/]+)$/, `/width=${w}/$1`);
  }
  // The original of a Civitai picture (the helper's lists carry the /width=450/ version of every picture, so the ⓘ view's "Full image" has to ask for it).
  const civOriginal = (u) => (/^https:\/\/image\.civitai\.com\//.test(u) ? (/\/(width|original)=[^/]*\//.test(u) ? u.replace(/\/(width|original)=[^/]*\//, "/original=true/") : u.replace(/\/([^/]+)$/, "/original=true/$1")) : u);
  // Library preview at a given size. full = the stored original. Returns a blob URL, "locked" or null.
  async function libPreviewW(it, n, w) {
    const isC = it?.kind === "checkpoint";
    const pid = isC ? it?.id : it?.hash;
    if (!pid) return null;
    if (!n && !(it.preview || it.previews || it.info?.previews)) return null;
    const key = (isC ? "ckpt:" : "") + pid + "#" + n + "#" + (w || "full");
    if (S.xpv.has(key)) return S.xpv.get(key);
    if (!isC && !w && !n && S.previews.has(it.hash) && typeof S.previews.get(it.hash) !== "object") return S.previews.get(it.hash);
    const pvPath = isC ? "/api/loras/checkpoints/preview/" + encodeURIComponent(pid) : "/api/loras/preview/" + pid;
    const p = (async () => {
      const slot = n ? "/" + n : "";
      const hdr = { Authorization: "Bearer " + L.helperToken(), ...(vsess() ? { "X-LMW-Vault": vsess() } : {}) };
      let r = null;
      if (w && PV.ok !== false) {
        r = await fetch(base() + pvPath + slot + "?w=" + w + pvExtra(), { headers: hdr }).catch(() => null);
        if (r && r.status === 404) r = null;
        else if (r && r.ok) PV.ok = true;
      }
      if (!r) r = await fetch(base() + pvPath + slot, { headers: hdr });
      if (r.status === 423) { S.xpv.delete(key); if (!n && !isC) S.previews.delete(it.hash); return "locked"; }
      if (!r.ok) { S.xpv.delete(key); if (!n && !isC) S.prevMiss.add(it.hash); return null; }
      return URL.createObjectURL(await r.blob());
    })().catch(() => { S.xpv.delete(key); return null; });
    S.xpv.set(key, p);
    return p;
  }
  async function previewUrl(it) { return libPreviewW(it, 0, cardW()); }
  function setBoxImg(box, u, attrs = "") {
    const img = document.createElement("img"); img.alt = ""; img.src = u; if (attrs) img.setAttribute("referrerpolicy", "no-referrer");
    img.loading = "lazy"; img.decoding = "async";
    box.querySelectorAll("img, .ld-ph, .lp-ph").forEach((e) => e.remove());
    box.insertBefore(img, box.firstChild);
  }
  const ldPh = (btn) => `<span class="ld-ph">${btn ? `<button type="button" class="ld-btn" data-ld="load">Load</button>` : `<span class="ld-btn" data-ld="load" aria-hidden="true">Load</span>`}</span>`;
  // 2.3.1: preview fetches to the rig helper run a few at a time (4), so "Load all" on a long list stays gentle on a slow link.
  const PV_CONC = 4;
  let pvActive = 0; const pvQueue = [];
  async function pvLimit(fn) {
    if (pvActive >= PV_CONC) await new Promise((res) => pvQueue.push(res));
    else pvActive++;
    try { return await fn(); }
    finally { const next = pvQueue.shift(); if (next) next(); else pvActive--; }
  }
  function fillPreviews(root) {
    root.querySelectorAll("[data-pv]").forEach(async (box) => {
      const it = box.dataset.pvk === "checkpoint" ? ckptById(box.dataset.pv) : byId(box.dataset.pv); if (!it) return;
      if (!(it.preview || it.previews || it.info?.previews) || !(it.kind === "checkpoint" ? it.id : it.hash)) return;
      if (libLocked()) { box.innerHTML = `<span class="lp-ph" title="Unlock the gallery to see previews">🔒</span>`; return; }
      const k = libKey(it, 0);
      if (ldOn() && !ldAllowed(k)) { box.querySelectorAll("img").forEach((e) => e.remove()); if (!box.querySelector(".ld-ph")) box.insertAdjacentHTML("beforeend", ldPh(box.tagName !== "BUTTON" && !box.closest("button"))); box.classList.add("ld-held"); return; }
      box.classList.remove("ld-held");
      const u = await pvLimit(() => (box.isConnected && !libLocked() ? previewUrl(it) : null));
      if (!box.isConnected) return;
      if (libLocked()) { box.innerHTML = `<span class="lp-ph" title="Unlock the gallery to see previews">🔒</span>`; return; }
      if (u === "locked") box.innerHTML = `<span class="lp-ph" title="Unlock the gallery to see previews">🔒</span>`;
      else if (typeof u === "string") setBoxImg(box, u);
    });
  }
  // Browse cards: Civitai / HF image URLs straight from the CDN, downscaled with Civitai's width transform.
  function browseImgUrl(x) {
    const vi = Number(x?.vSel || 0), v = x?.versions?.[vi] || null;
    let img = httpsUrl(v?.image || x?.image) || (x?.images || []).map(httpsUrl).find((u) => u && !isVideoUrl(u)) || "";
    if (img && isVideoUrl(img)) img = (x.images || []).map(httpsUrl).find((u) => u && !isVideoUrl(u)) || "";
    return img;
  }
  function browseImgHtml(x, i) {
    const vi = Number(x.vSel || 0), v = x.versions?.[vi] || null;
    const img = browseImgUrl(x);
    const ph = `<span class="lp-ph">${esc((x.name || "?").slice(0, 2).toUpperCase())}</span>`;
    if (!img || hfDead.has(img)) return ph;
    const k = civKey(img);
    if (ldOn() && !ldAllowed(k)) return ldPh(true);
    // 1.7.37: Hugging Face pictures are big originals, so the card asks the helper for a small copy (filled in by fillHfThumbs).
    if (isHfImg(img)) return `<img data-hfpv="${esc(img)}" data-bi-ph="${esc((x.name || "?").slice(0, 2).toUpperCase())}" alt="" decoding="async" hidden/>`;
    return `<img src="${esc(civWidth(img, cardW()))}" data-full="${esc(img)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"/>`;
  }
  // ---------- Hugging Face browse previews (1.7.37) ----------
  // HF has no thumbnail size in its image links, so the helper fetches the picture and sends back a downscaled JPEG
  // (GET /api/loras/hfimg?u=…&w=…). Blob URLs stay in memory only. An older helper without that route → the picture is
  // loaded straight from Hugging Face instead. A picture that fails everywhere falls back to the initials placeholder.
  const isHfImg = (u) => { try { const x = new URL(u); if (/(^|\.)modelscope\.cn$/i.test(x.hostname) || x.hostname === "muse-ai.oss-cn-hangzhou.aliyuncs.com") return /\.(png|jpe?g|webp|gif|avif)$/i.test(x.pathname) || /^\/api\/v1\/models\//.test(x.pathname); return /\/(resolve|blob)\//.test(x.pathname) && !/(^|\.)civitai\.com$/i.test(x.hostname); } catch { return false; } };
  // 1.7.41: Hugging Face and ModelScope are both "repo" sources: the card lists the repo's files ("Show all files").
  const isRepoSrc = (s) => s === "hf" || s === "modelscope";
  const repoRoute = (x) => (x.src === "modelscope" ? "/ms?repo=" : "/hf?repo=");
  const SRC_NAME = { civitai: "Civitai", hf: "Hugging Face", modelscope: "ModelScope" };
  const hfDead = new Set();
  S.hfpv = new Map(); S.hfDirect = false;
  async function hfThumbUrl(u, w) {
    const key = u + "#" + (w || "full");
    if (S.hfpv.has(key)) return S.hfpv.get(key);
    const p = (async () => {
      if (!S.hfDirect) {
        const r = await fetch(base() + "/api/loras/hfimg?u=" + encodeURIComponent(u) + (w ? "&w=" + w + pvExtra() : ""), { headers: { Authorization: "Bearer " + L.helperToken() } }).catch(() => null);
        if (r && r.ok) return URL.createObjectURL(await r.blob());
        if (!r) return null;
        const json = (r.headers.get("content-type") || "").includes("json");
        if ((r.status === 404 || r.status === 405) && !json) { S.hfDirect = true; return u; }   // older helper: no such route
        return null;   // the picture is missing / not an image
      }
      return u;
    })().catch(() => null);
    S.hfpv.set(key, p);
    const v = await p; if (v == null) S.hfpv.delete(key);
    return v;
  }
  const hfPhOf = (img) => img.dataset.biPh ?? img.dataset.hfpvPh ?? "";
  function hfFail(img) {
    const u = img.dataset.hfpv || img.dataset.hfpvInfo || "";
    if (u && !img.dataset.triedDirect && img.getAttribute("src") !== u) { img.dataset.triedDirect = "1"; img.referrerPolicy = "no-referrer"; img.hidden = false; img.src = u; return; }
    if (u) hfDead.add(u);
    const box = img.parentElement, ph = hfPhOf(img), card = img.dataset.hfpv != null;
    img.remove();
    if (box && !box.querySelector("img, .lp-ph")) box.insertAdjacentHTML("afterbegin", `<span class="lp-ph">${esc(ph || "?")}</span>`);
    void card;
  }
  function fillHfThumbs(root) {
    root.querySelectorAll("img[data-hfpv]").forEach(async (img) => {
      const u = img.dataset.hfpv;
      img.onerror = () => hfFail(img);
      if (ldOn() && !ldAllowed(civKey(u))) return;
      const v = await pvLimit(() => (img.isConnected ? hfThumbUrl(u, cardW()) : null));
      if (!img.isConnected) return;
      if (!v) { img.dataset.triedDirect = "1"; return hfFail(img); }
      if (img.getAttribute("src") !== v) img.src = v;
      img.hidden = false;
    });
  }

  function dropPreviews() { for (const m of [S.previews, S.xpv, S.hfpv]) { for (const u of m.values()) if (typeof u === "string" && u.startsWith("blob:")) URL.revokeObjectURL(u); m.clear(); } S.prevMiss.clear(); }
  // Load-all bar (Low data), like the gallery.
  // Public Browse previews (Civitai / Hugging Face / ModelScope) are not in the vault, so their Load all stays available
  // while Privacy Lock is locked; Library LoRA / Checkpoint bars stay hidden until it is unlocked.
  function ldBarHtml(root, kind) {
    if (!ldOn() || (libLocked() && kind !== "browse")) return "";
    const held = root ? root.querySelectorAll(".ld-ph").length : 0;
    return held ? `<div class="gal-ldbar lp-ldbar"><span>Low data: tap Load on a preview to see it</span><button type="button" class="btn sm" data-l="ldall">Load all (${held})</button></div>` : "";
  }
  function ldAllowEl(ph) {
    const box = ph.closest("[data-pv], .lp-bcard .lp-thumb, [data-img]"); if (!box) return false;
    const lib = box.closest("[data-pv]");
    if (lib) {
      const ck = lib.dataset.pvk === "checkpoint";
      const it = ck ? ckptById(lib.dataset.pv) : byId(lib.dataset.pv);
      if (!it) return false;
      // Library cards show preview 0; allow it under both key spellings so a checkpoint item is never keyed as a LoRA.
      LD.ok.add(libKey(it, 0));
      LD.ok.add((ck ? "ckpt:" : "lora:") + (it.hash || it.id || "") + ":0");
      return true;
    }
    if (box.matches("[data-img]")) { const d = infoData(); const pv = d.previews[S.info?.idx || 0]; if (!pv) return false; LD.ok.add(pvKey(pv)); return true; }
    // Browse cards (Civitai, Hugging Face and ModelScope all key on the card's picture URL).
    const c = box.closest("[data-bi]");
    const x = br().items[Number(c?.dataset.bi)];
    const img = browseImgUrl(x) || box.querySelector("img[data-hfpv]")?.dataset.hfpv || "";
    if (!img) return false;
    LD.ok.add(civKey(img));
    return true;
  }
  // A held placeholder that shows a vaulted (library) preview: Library LoRA / Checkpoint cards, and the info view when it
  // shows a library picture. Browse cards and info-view pictures from the public sites are not vaulted.
  function ldVaultedPh(ph) {
    if (ph.closest("[data-pv]")) return true;
    const box = ph.closest("[data-img]");
    if (box) { try { return !!infoData()?.previews?.[S.info?.idx || 0]?.lib; } catch { return true; } }
    return !ph.closest(".lp-bcard");
  }
  const pvKey = (pv) => (pv?.url ? civKey(pv.url) : libKey(pv.lib, pv.n || 0));
  // 2.3.1: "Load all (N)" unlocks EVERY held preview in the list next to the clicked bar (on screen or scrolled far
  // off), not only the ones within ±200 px of the visible area. The fetches themselves are limited (pvLimit) and the
  // <img>s are loading="lazy", so a long list still loads gently. Scoped to that bar's list so Library and Browse never mix.
  function ldLoadAll(btn) {
    const body = S.el?.querySelector(".lp-body"); if (!body) return;
    const slot = btn?.closest?.("[data-ldslot]");
    const browse = slot?.dataset?.ldslot === "browse";
    // Privacy Lock locked: Library / Checkpoint Load all does nothing; public Browse Load all still works.
    if (libLocked() && !browse) return;
    const scope = slot?.nextElementSibling && body.contains(slot) ? slot.nextElementSibling : body;
    for (const ph of [...scope.querySelectorAll(".ld-ph")]) { if (libLocked() && ldVaultedPh(ph)) continue; ldAllowEl(ph); }
    paint();
  }
  function ldRefresh() { if (S.el || S.info) paint(); }
  // The bar is filled after the placeholders exist (library thumbnails are filled synchronously above).
  function ldSyncBars() {
    for (const slot of S.el?.querySelectorAll("[data-ldslot]") || []) {
      const list = slot.nextElementSibling;
      slot.innerHTML = list ? ldBarHtml(list, slot.dataset.ldslot) : "";
    }
  }

  // ---------- page ----------
  function open(tab, mode) {
    if (mode === "checkpoint" || mode === "lora") S.mode = mode;
    else if (!mode) S.mode = "lora";
    if (tab) S.tab = tab;
    if (S.mode === "checkpoint") {
      const wantCat = state.mode === "video" ? "video" : state.mode === "music" ? "music" : "all";
      if (S.ckptBrowse.cat !== wantCat) { S.ckptBrowse.cat = wantCat; S.ckptBrowse.items = []; S.ckptBrowse.next = ""; S.ckptBrowse.searched = false; }
    }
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
    load(true).then(() => { if (isCkptMode()) loadCkpts(true).then(paint); else paint(); if (S.tab === "browse" && !br().items.length && !br().loading) { restoreBrowsePrefs(); search(); } if (S.tab === "downloads") pollJobs(); });
    if (isCkptMode()) loadCkpts(true).then(paint);
    if (S.tab === "browse" && !br().items.length && !br().loading && S.lib) { restoreBrowsePrefs(); search(); }
  }
  function onKey(e) {
    if (window.LMWLoraCreate?.onKey(e)) { e.stopPropagation(); return; }
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (S.ren) { S.ren = null; paintDetail(); } else if (S.ask) { S.ask = null; paint(); } else if (S.detail) closeDetail(); else close(); return; }
    if (e.key === "Enter" && e.target.dataset?.enter) {
      e.preventDefault();
      if (e.target.dataset.lk === "bq") { br().q = e.target.value; useRelevanceForNewWords(); search(); return; }
      e.target.closest(".lp-addrow")?.querySelector("button[data-l]")?.click();
    }
  }
  function close() { window.LMWLoraCreate?.closed(); closeDetail(); closeInfo(); S.el?.remove(); S.el = null; document.body.classList.remove("lora-open"); clearTimeout(S.jobsT); S.jobsT = null; CF()?.paint?.(); }
  function tabsHtml() {
    const act = (S.jobs || []).filter((j) => ["queued", "downloading", "verifying"].includes(j.state)).length;
    const lcAct = (window.LMWLoraCreate?.state?.st?.jobs || []).some((j) => ["gathering", "training"].includes(j.state));
    const tabs = isCkptMode()
      ? [["library", "Library"], ["browse", "Browse"], ["downloads", `Downloads${act ? ` <b>${act}</b>` : ""}`], ["settings", "⚙"]]
      : [["library", "Library"], ["browse", "Browse"], ["downloads", `Downloads${act ? ` <b>${act}</b>` : ""}`], ["stacks", "Stacks"], ["create", `Create${lcAct ? " <b>●</b>" : ""}`], ["settings", "⚙"]];
    return tabs
      .map(([k, n]) => `<button type="button" class="as-tab ${S.tab === k ? "active" : ""}" role="tab" aria-selected="${S.tab === k}" data-l="tab" data-t="${k}" ${k === "settings" ? 'aria-label="Model settings" title="Model settings"' : ""}>${n}</button>`).join("");
  }
  // ---------- keep what the user typed across re-renders ----------
  // paint() / paintDetail() rebuild their HTML from state. Background answers (checkpoint base, the lazy item details,
  // hashing / Civitai lookups, download polling) repaint too, and on a slow link they can land seconds after the page
  // opened, while the user is typing a new category or a trigger word. Before, that wiped the typed text, so pressing
  // "Add" afterwards did nothing. Now every input/textarea/select value (and focus + caret) is carried over.
  const FIELD_SEL = "input[data-lk], textarea[data-lk], select[data-lk], input[data-d], select[data-d], input[data-ip], textarea[data-ip]";
  function fieldKey(el) {
    const d = el.dataset;
    const scope = el.closest("[data-cat]")?.dataset.cat ?? el.closest("[data-st]")?.dataset.st ?? "";
    return (d.lk != null ? "lk:" + d.lk : d.d != null ? "d:" + d.d : "ip:" + d.ip) + (scope !== "" ? "|" + scope : "");
  }
  function snapFields(roots) {
    const ae = document.activeElement, out = [];
    for (const root of roots) {
      if (!root) continue;
      for (const el of root.querySelectorAll(FIELD_SEL)) {
        let start = null, end = null;
        try { start = el.selectionStart; end = el.selectionEnd; } catch {}
        out.push({ root, key: fieldKey(el), value: el.value, checked: el.checked, type: el.type, focused: el === ae, start, end });
      }
    }
    return out;
  }
  function restoreFields(snap) {
    for (const f of snap) {
      if (!f.root.isConnected) continue;
      const el = [...f.root.querySelectorAll(FIELD_SEL)].find((x) => fieldKey(x) === f.key);
      if (!el || el.type !== f.type) continue;
      if (el.type === "checkbox" || el.type === "radio") el.checked = f.checked;
      // A select keeps the reader's choice only if that option still exists (1.7.26: a list that was still loading,
      // e.g. "No checkpoints found" → the real checkpoints, used to come back blank).
      else if (el.tagName === "SELECT" && ![...el.options].some((o) => o.value === f.value)) continue;
      else if (el.value !== f.value) el.value = f.value;
      if (f.focused && document.activeElement !== el) {
        try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch {} }
        try { if (f.start != null) el.setSelectionRange(f.start, f.end ?? f.start); } catch {}
      }
    }
  }
  // Forget a draft (after it was saved / added) so the next render shows the field empty / from data.
  function dropDraft(key) { for (const root of [S.el, S.detail?.el, S.info?.pop]) { const el = root && [...root.querySelectorAll(FIELD_SEL)].find((x) => fieldKey(x) === key); if (el) el.value = ""; } }
  // 1.7.26: a background repaint waits while a finger / mouse button is down (LMWUI.defer), and the page is patched in place
  // (LMWUI.morph) instead of rebuilt, so the tab, button or field under the finger stays the same element.
  const setHtml = (node, html) => { if (window.LMWUI) window.LMWUI.morph(node, html); else node.innerHTML = html; };
  function paint() {
    if (window.LMWUI && !window.LMWUI.defer("lorapage", paintNow)) return;
    paintNow();
  }
  function paintNow() {
    const el = S.el; if (!el) return;
    const y = el.querySelector(".lp-body")?.scrollTop || 0;
    const snap = snapFields([el, S.detail?.el, S.info?.pop]);
    let body = "";
    if (!base()) body = `<div class="lp-empty"><p>Connect the rig helper in Settings to manage LoRAs.</p></div>`;
    else if (S.old) body = `<div class="lp-empty"><p>The LoRA library needs helper <b>1.6.0</b>. Restart the helper on your PC (<code>npx github:redcommand025/lmstudio-web</code>) to get it.</p>${S.tab === "library" ? libraryHtml() : ""}</div>`;
    else if (S.err && !S.lib) body = `<div class="lp-empty"><p>${esc(S.err)}</p><button type="button" class="btn sm" data-l="reload">Try again</button></div>`;
    else body = S.tab === "browse" ? browseHtml() : S.tab === "downloads" ? downloadsHtml() : S.tab === "stacks" ? stacksHtml() : S.tab === "create" ? createHtml() : S.tab === "settings" ? settingsHtml() : (isCkptMode() ? ckptLibraryHtml() : libraryHtml());
    const hv = S.helper?.version || "";
    const older = hv && hv.split(".").map(Number).reduce((a, b, i) => a || (b - ([1, 6, 3][i] || 0)) * Math.pow(1000, 2 - i), 0) < 0;
    const note = older ? `<p class="lp-warn lp-hnotice">Your rig helper is v${esc(hv)}${S.helper.commit ? ` (${esc(S.helper.commit)})` : ""}. This page expects 1.6.3 or newer, which sends a much smaller LoRA list. Restart it on your PC with <code>npx github:redcommand025/lmstudio-web</code>.</p>` : "";
    setHtml(el, `<div class="lp-head"><button type="button" class="icon-btn lp-back" data-l="close" aria-label="Close models library">←</button><div class="lp-seg lp-mode" role="group" aria-label="Model type"><button type="button" data-l="mode" data-m="lora" aria-pressed="${!isCkptMode()}">LoRAs</button><button type="button" data-l="mode" data-m="checkpoint" aria-pressed="${isCkptMode()}">Checkpoints</button></div><div class="as-tabs lp-tabs" role="tablist">${tabsHtml()}</div></div>${note}<div class="lp-body">${body}</div>`);
    const b = el.querySelector(".lp-body"); if (b) b.scrollTop = y;
    fillPreviews(el);
    fillHfThumbs(el);
    ldSyncBars();
    if (S.tab === "create" || S.tab === "settings") window.LMWLoraCreate?.mounted(el);
    if (S.detail) paintDetail();
    if (S.info) paintInfo();
    restoreFields(snap);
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
      return true;
    });
    // 2.3.3: forgiving search (shared with list_loras): any word order, _ - . / spaces and camelCase ignored, plurals and
    // small typos tolerated, matches ranked best first. Falls back to the old substring test on an older cached core.
    const score = new Map();
    if (q) {
      const core = LC();
      if (core?.searchLoras) {
        const r = core.searchLoras(list, q);
        for (const x of r.items) score.set(x.item, x.score);
        list = list.filter((it) => score.has(it));
      } else list = list.filter((it) => `${it.name} ${it.file} ${(it.triggers || []).map((t) => t.w).join(" ")} ${(it.categories || []).join(" ")} ${it.civitai?.name || ""}`.toLowerCase().includes(q));
    }
    const by = { name: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }), added: (a, b) => (b.addedAt || 0) - (a.addedAt || 0), used: (a, b) => (b.lastUsed || 0) - (a.lastUsed || 0), uses: (a, b) => (b.uses || 0) - (a.uses || 0), size: (a, b) => (b.size || 0) - (a.size || 0), base: (a, b) => (a.base || "~").localeCompare(b.base || "~") }[v.sort] || ((a, b) => a.name.localeCompare(b.name));
    list.sort((a, b) => (b.favorite ? 1 : 0) - (a.favorite ? 1 : 0) || by(a, b) || a.name.localeCompare(b.name));
    if (score.size) list.sort((a, b) => (score.get(b) || 0) - (score.get(a) || 0));   // best matches first while searching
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
        <button type="button" class="lp-info" data-l="info" aria-label="Info: author, preview and description" title="Info: author, preview and description">ⓘ</button>
        <button type="button" class="icon-btn lp-star ${it.favorite ? "on" : ""}" data-l="star" aria-pressed="${!!it.favorite}" aria-label="Favorite" ${it.readonly ? "disabled" : ""}>${it.favorite ? "★" : "☆"}</button>
        <button type="button" class="btn sm lp-use ${on ? "on" : ""}" data-l="use" aria-pressed="${on}">${on ? "✓ On" : "＋ Use"}</button></div>`;
      return `<div class="lp-card ${on ? "on" : ""}" data-id="${esc(it.id)}">
        <button type="button" class="lp-thumb" data-l="detail" data-pv="${esc(it.id)}" aria-label="Details for ${esc(it.name)}">${phHtml(it)}</button>
        <button type="button" class="icon-btn lp-star ${it.favorite ? "on" : ""}" data-l="star" aria-pressed="${!!it.favorite}" aria-label="Favorite" ${it.readonly ? "disabled" : ""}>${it.favorite ? "★" : "☆"}</button>
        <button type="button" class="lp-info grid" data-l="info" aria-label="Info: author, preview and description" title="Info: author, preview and description">ⓘ</button>
        <div class="lp-card-b"><button type="button" class="lp-name" data-l="detail" title="${esc(it.file)}">${esc(it.name)}</button>
        <div class="lp-meta">${baseBadge(it)}${it.hashing ? `<span class="muted small">reading…</span>` : ""}</div>
        <div class="lp-trig">${trig.map((t) => `<span class="lp-tw">${esc(t.w)}</span>`).join("")}</div>
        <button type="button" class="btn sm lp-use ${on ? "on" : ""}" data-l="use" aria-pressed="${on}">${on ? "✓ On" : "＋ Use"}</button></div></div>`;
    };
    return toolbar + `<div class="lp-ldslot" data-ldslot="lib"></div><div class="${v.layout === "list" ? "lp-list" : "lp-grid"}">${list.map(card).join("")}</div>`;
  }
  const phHtml = (it) => `<span class="lp-ph">${esc((it.name || "?").replace(/[^\p{L}\p{N}]/gu, "").slice(0, 2).toUpperCase() || "◇")}</span>`;

  // ---------- rename a LoRA file (1.7.36) ----------
  const renExt = (it) => (/\.(safetensors|pt|ckpt)$/i.exec(it?.file || "") || [".safetensors"])[0];
  function renCheck(it, raw) {
    let n = String(raw ?? "").normalize("NFC").trim();
    const ext = renExt(it);
    if (n.toLowerCase().endsWith(ext.toLowerCase())) n = n.slice(0, -ext.length).trim();
    const base = String(it.file || "").replace(/\\/g, "/").split("/").pop();
    if (!n) return { err: "Type a new name for the LoRA." };
    if (/[\\/]/.test(n) || n.includes("..") || /^\./.test(n)) return { err: "The name can't contain / or \\ or .. or start with a dot." };
    if (/[<>:"|?*\x00-\x1f]/.test(n)) return { err: "The name can't contain any of < > : \" | ? *" };
    if (/[. ]$/.test(n)) return { err: "The name can't end with a dot or a space." };
    if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(n)) return { err: "That name is reserved by Windows." };
    if (n + ext === base) return { err: "That's already this LoRA's name." };
    const dir = String(it.file || "").replace(/\\/g, "/").split("/").slice(0, -1).join("/");
    const want = (dir ? dir + "/" : "") + n + ext;
    const clash = items().find((x) => x !== it && x.id !== it.id && norm(x.file) === norm(want));
    if (clash) return { err: `There's already a LoRA called ${n + ext} in that folder.` };
    return { name: n };
  }
  // Point saved references at the new file name: the LoRA rows for the next image (Simple mode, and "also apply"
  // in Advanced), LoRA nodes inside the loaded Advanced workflow, and stacks kept on this page.
  function retargetLora(from, to) {
    if (!from || !to || norm(from) === norm(to) && from === to) return;
    const P0 = P(), same = (n) => norm(n) === norm(from);
    let ch = false;
    for (const l of P0.params?.loras || []) if (l.name && same(l.name)) { l.name = String(l.name).includes("\\") ? to.replace(/\//g, "\\") : to; ch = true; }
    const adv = P0.advanced;
    if (adv?.workflow) {
      for (const [id, n] of Object.entries(adv.workflow)) {
        if (typeof n?.inputs?.lora_name === "string" && same(n.inputs.lora_name)) { n.inputs.lora_name = to; ch = true; }
        const k = `${id}.lora_name`;
        if (adv.values && typeof adv.values[k] === "string" && same(adv.values[k])) { adv.values[k] = to; ch = true; }
      }
    }
    if (ch) CF().savePrefs();
  }
  async function saveRename(it) {
    const ren = S.ren; if (!ren || !it) return;
    if (ren.busy) return;
    const inp = S.detail?.el?.querySelector('[data-lk="lorarename"]');
    const raw = inp ? inp.value : ren.value;
    ren.value = raw;
    const c = renCheck(it, raw);
    if (c.err) { ren.err = c.err; paintDetail(); S.detail?.el?.querySelector('[data-lk="lorarename"]')?.focus(); return; }
    ren.busy = true; ren.err = ""; paintDetail();
    const oldFile = it.file;
    try {
      const r = await api("/rename", { id: it.id, file: it.file, name: c.name });
      S.loadSeq++;
      if (S.lib && r.item) {
        const i = S.lib.items.findIndex((x) => x.id === it.id || norm(x.file) === norm(oldFile));
        if (i >= 0) S.lib.items[i] = { ...S.lib.items[i], ...r.item };
        if (Array.isArray(r.stacks)) S.lib.stacks = r.stacks;
      }
      const newFile = r.file || r.item?.file || oldFile;
      retargetLora(oldFile, newFile);
      if (S.detail) { S.detail.file = newFile; if (r.item?.id) S.detail.id = r.item.id; }
      S.ren = null;
      dropDraft("lk:lorarename");
      await load(true);
      await CF().loadObj?.(true);
      repaint(); paintDetail();
      CF().paint?.();
      toast(`Renamed to ${r.item?.name || c.name}`);
    } catch (er) {
      if (S.ren === ren) { ren.busy = false; ren.err = er.status === 404 && /Not found/i.test(er.message) ? "This helper can't rename LoRAs yet. Restart the helper with the newest command." : er.message; }
      paintDetail();
      S.detail?.el?.querySelector('[data-lk="lorarename"]')?.focus();
    }
  }

  // ----- Detail sheet -----
  function openDetail(id) { S.detail = { id, file: byId(id)?.file || "" }; paintDetail(); loadDetail(id); }
  function closeDetail() { S.detail?.el?.remove(); S.detail?.scrim?.remove(); S.detail = null; S.ren = null; }
  function paintDetail() {
    const d = S.detail; if (!d || !S.el) return;
    if (d.kind === "checkpoint") return paintCkptDetail(d);
    d.id = resolveId(d.id, d.file);
    const it = byId(d.id); if (!it) return closeDetail();
    d.file = it.file || d.file;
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
    const snap = snapFields([d.el]);
    setHtml(d.el, `<div class="lp-d-head"><div class="lp-thumb sm" data-pv="${esc(it.id)}">${phHtml(it)}</div><div class="lp-d-title"><b>${esc(it.name)}</b><span class="muted small">${esc(it.file)}${it.size ? " · " + fmtBytes(it.size) : ""}${it.uses ? ` · used ${it.uses}×` : ""}</span></div><button type="button" class="icon-btn" data-l="dclose" aria-label="Close">✕</button></div>
      <div class="lp-d-body">
        ${ro ? `<p class="muted small">${it.hashing ? "Reading this file… details appear in a moment." : "Restart the helper to 1.6.0 to edit LoRA details."}</p>` : ""}
        ${S.ren && S.ren.id === it.id ? `<div class="cf-sec lp-ren"><div class="cf-sec-h">Rename this LoRA</div>
          <div class="cf-inline lp-addrow"><input type="text" data-lk="lorarename" data-enter="1" value="${esc(S.ren.value ?? it.name)}" maxlength="180" autocomplete="off" spellcheck="false" aria-label="New name for ${esc(it.name)}" ${S.ren.busy ? "disabled" : ""}/><span class="muted small">${esc((/\.(safetensors|pt|ckpt)$/i.exec(it.file || "") || [".safetensors"])[0])}</span><button type="button" class="btn sm primary" data-l="rensave" data-id="${esc(it.id)}" ${S.ren.busy ? "disabled" : ""}>Save name</button><button type="button" class="btn sm" data-l="rencancel" ${S.ren.busy ? "disabled" : ""}>Cancel</button></div>
          ${S.ren.err ? `<p class="lp-warn bad" role="alert">${esc(S.ren.err)}</p>` : `<p class="muted small">Renames the file on the PC, so the new name shows in ComfyUI and for the AI too. Its folder and file type stay the same, and its trigger words, categories, strength and preview stay with it.</p>`}</div>` : ""}
        <div class="lp-d-row"><button type="button" class="btn sm lp-use ${on ? "on" : ""}" data-l="use" data-id="${esc(it.id)}">${on ? "✓ On for the next image" : "＋ Use in the next image"}</button><button type="button" class="btn sm ${it.favorite ? "on" : ""}" data-l="star" data-id="${esc(it.id)}" ${ro ? "disabled" : ""}>${it.favorite ? "★ Favorite" : "☆ Favorite"}</button><button type="button" class="btn sm" data-l="rename" data-id="${esc(it.id)}" ${it.readonly ? "disabled" : ""} title="Rename this LoRA file">✎ Rename</button></div>
        <div class="cf-sec"><div class="cf-sec-h">Base model</div>
          <div class="cf-inline"><select data-d="base" ${ro ? "disabled" : ""}><option value="">Unknown</option>${LC().BASES.map((b) => `<option ${it.base === b ? "selected" : ""}>${esc(b)}</option>`).join("")}</select><span class="muted small">${it.baseSrc ? `from ${esc(srcLabel[it.baseSrc] || it.baseSrc)}` : ""}</span></div>
          ${m ? `<p class="lp-warn ${m.cls}">⚠ ${esc(m.text)}</p>` : ""}</div>
        <div class="cf-sec"><div class="cf-sec-h">Trigger words</div>
          <p class="muted small">Selected words are added to your prompt when this LoRA is on. Tap a word to select or unselect it.</p>
          <div class="lp-words">${(it.triggers || []).map((t, i) => `<span class="lp-word ${t.on ? "on" : ""}"><button type="button" data-l="wtoggle" data-i="${i}" aria-pressed="${!!t.on}" title="From ${esc(srcLabel[t.src] || "you")}" ${ro ? "disabled" : ""}>${t.on ? "✓ " : ""}${esc(t.w)}</button><button type="button" class="x" data-l="wdel" data-i="${i}" aria-label="Remove ${esc(t.w)}" ${ro ? "disabled" : ""}>✕</button></span>`).join("") || `<span class="muted small">No trigger words found${civ && !civ.found ? " (not on Civitai)" : ""}. Add your own below.</span>`}</div>
          <div class="cf-inline lp-addrow"><input type="text" data-lk="neww" data-enter="1" placeholder="Add trigger words (comma separated)" maxlength="300" ${ro ? "disabled" : ""}/><button type="button" class="btn sm" data-l="wadd" ${ro ? "disabled" : ""}>Add</button></div>
          <label class="row-check"><input type="checkbox" data-d="autoAdd" ${it.autoAdd !== false ? "checked" : ""} ${ro ? "disabled" : ""}/> Auto-add the selected words to my prompt</label></div>
        <div class="cf-sec"><div class="cf-sec-h">Strength</div>
          <div class="cf-grid"><label class="cf-l">Model<input type="number" step="0.05" min="-4" max="4" data-d="strength" value="${esc(it.strength ?? 1)}" ${ro ? "disabled" : ""}/></label><label class="cf-l">CLIP<input type="number" step="0.05" min="-4" max="4" data-d="clipStrength" value="${esc(it.clipStrength ?? it.strength ?? 1)}" ${ro ? "disabled" : ""}/></label></div>
          <p class="muted small">Shared with ⚙ Settings: change it here or there and the other one follows.</p></div>
        <div class="cf-sec"><div class="cf-sec-h">Categories</div>
          <div class="lp-words">${(it.categories || []).map((c) => `<span class="lp-word on"><span class="lbl">${esc(c)}</span><button type="button" class="x" data-l="cdel" data-c="${esc(c)}" aria-label="Remove from ${esc(c)}" ${ro ? "disabled" : ""}>✕</button></span>`).join("") || `<span class="muted small">Not in any category yet.</span>`}</div>
          <div class="cf-inline lp-addrow"><input type="text" list="lp-catlist" data-lk="newc" data-enter="1" placeholder="Add to a category" maxlength="40" ${ro ? "disabled" : ""}/><datalist id="lp-catlist">${cats.map((c) => `<option value="${esc(c)}"></option>`).join("")}</datalist><button type="button" class="btn sm" data-l="cadd" ${ro ? "disabled" : ""}>Add</button></div>
          ${cats.length ? `<div class="lp-sugg"><span class="muted small">Your categories:</span>${cats.slice(0, 16).map((c) => `<button type="button" class="lp-cat" data-l="cpick" data-c="${esc(c)}" ${ro ? "disabled" : ""}>＋ ${esc(c)}</button>`).join("")}</div>` : ""}
          ${sugg.length ? `<div class="lp-sugg"><span class="muted small">Suggested from Civitai:</span>${sugg.map((c) => `<button type="button" class="lp-cat sugg" data-l="cpick" data-c="${esc(c)}" ${ro ? "disabled" : ""}>＋ ${esc(c)}</button>`).join("")}</div>` : ""}</div>
        ${civ?.found ? `<div class="cf-sec"><div class="cf-sec-h">On Civitai</div><p class="small">${esc(civ.name)}${civ.version ? ` · ${esc(civ.version)}` : ""}${httpsUrl(civ.url) ? ` · <a href="${esc(httpsUrl(civ.url))}" target="_blank" rel="noopener noreferrer">Open page ↗</a>` : ""}</p>${civ.description ? `<p class="lp-desc small">${esc(civ.description)}</p>` : ""}</div>` : ""}
        <div class="cf-sec lp-d-row">${it.hash ? `<button type="button" class="btn sm" data-l="lookup" data-id="${esc(it.id)}" ${ro ? "disabled" : ""}>↻ Read file + look up on Civitai</button>` : ""}<span class="spacer"></span><button type="button" class="btn sm danger" data-l="delete" data-id="${esc(it.id)}" ${it.readonly ? "disabled" : ""}>🗑 Delete file</button></div>
        ${asking("loradel", it.id) ? askHtml(`Delete ${it.file} from the PC? This removes the LoRA file from ComfyUI's loras folder and can't be undone.`, "Delete file") : ""}
      </div>`);
    const nb = d.el.querySelector(".lp-d-body"); if (nb) nb.scrollTop = y;
    fillPreviews(d.el);
    restoreFields(snap);
  }
  // Edits of one LoRA go to the helper one after another: two quick edits (e.g. default strength, then ★) sent in
  // parallel could be saved in the other order on a slow link, and the older answer would undo the newer edit.
  const patchQ = new Map();
  function patch(it, p, o = {}) {
    const key = it.file || it.id;
    const run = (patchQ.get(key) || Promise.resolve()).catch(() => {}).then(() => patchNow(byName(it.file) || it, p, o));
    patchQ.set(key, run);
    run.finally(() => { if (patchQ.get(key) === run) patchQ.delete(key); }).catch(() => {});
    return run;
  }
  async function patchNow(it, p, o = {}) {
    try {
      const r = await api("/item", { id: it.id, patch: p });
      S.loadSeq++; // a list request that started before this edit is stale now
      const i = S.lib.items.findIndex((x) => x.id === it.id);
      if (r.item) { if (i >= 0) S.lib.items[i] = r.item; if (S.detail && S.detail.id === it.id) S.detail.id = r.item.id; }
      else if (i >= 0) {
        // The helper saved it but couldn't send the item back (e.g. the file list changed): apply the edit locally.
        const cur = S.lib.items[i], upd = { ...cur };
        for (const k of ["categories", "triggers", "autoAdd", "favorite", "strength", "clipStrength"]) if (k in p) upd[k] = p[k];
        if ("base" in p) upd.base = p.base;
        S.lib.items[i] = upd;
      }
      const cs = new Set(S.lib.categories); for (const c of p.categories || []) if (!cs.has(c)) S.lib.categories.push(c);
      if (!o.fromRow) syncRows(it, p);
      if (o.fromRow) { if (S.el) paint(); } else repaint();   // a Settings edit must not repaint the panel under the typing finger
      return true;
    }
    catch (e) { toast(e.message, true); return false; }
  }


  // ----- Checkpoints Library (1.7.40) -----
  function filteredCkpts() {
    const q = S.ckptQ.trim().toLowerCase();
    let list = ckptItems().filter((it) => {
      if (S.ckptBaseF && (it.base || "") !== (S.ckptBaseF === "__none" ? "" : S.ckptBaseF)) return false;
      if (q && !(`${it.name} ${it.file} ${it.base || ""} ${it.author || ""} ${it.civitai?.name || ""}`.toLowerCase().includes(q))) return false;
      return true;
    });
    const by = {
      name: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }),
      size: (a, b) => (b.size || 0) - (a.size || 0),
      base: (a, b) => (a.base || "~").localeCompare(b.base || "~"),
      added: (a, b) => (b.addedAt || 0) - (a.addedAt || 0),
    }[S.ckptSort] || ((a, b) => a.name.localeCompare(b.name));
    list.sort((a, b) => by(a, b) || a.name.localeCompare(b.name));
    return list;
  }
  function useCheckpoint(it) {
    if (!it?.file) return;
    const o = C().obj;
    if (o && Array.isArray(o.checkpoints) && !o.checkpoints.includes(it.file)) o.checkpoints.push(it.file);
    if (C().vobj && Array.isArray(C().vobj.checkpoints) && !C().vobj.checkpoints.includes(it.file)) C().vobj.checkpoints.push(it.file);
    if (C().mobj && Array.isArray(C().mobj.checkpoints) && !C().mobj.checkpoints.includes(it.file)) C().mobj.checkpoints.push(it.file);
    params().ckpt = it.file;
    CF().savePrefs();
    CF().paint?.();
    if (it.base) S.ckpt = { name: it.file, base: it.base, src: it.baseSrc || "file" };
    toast(`Selected checkpoint “${it.name}”`);
    paint();
    if (S.detail) paintDetail();
  }
  function ckptLibraryHtml() {
    if (S.ckptErr && !S.ckptLib) return `<div class="lp-empty"><p>${esc(S.ckptErr)}</p><button type="button" class="btn sm" data-l="crescan">Try again</button></div>`;
    if (!S.ckptLib) return `<div class="lp-empty"><div class="spinner"></div></div>`;
    const all = ckptItems(), list = filteredCkpts();
    const misplaced = all.filter((it) => it.suggestedSubdir && it.suggestedSubdir !== "checkpoints");
    const bases = [...new Set(all.map((x) => x.base).filter(Boolean))].sort();
    const cur = norm(ckptName());
    const toolbar = `<div class="lp-tools">
      <input type="search" class="search lp-q" data-lk="cq" placeholder="Search checkpoints…" value="${esc(S.ckptQ)}" aria-label="Search checkpoints"/>
      <select data-cv="base" aria-label="Base model"><option value="">All base models</option>${bases.map((b) => `<option ${S.ckptBaseF === b ? "selected" : ""}>${esc(b)}</option>`).join("")}<option value="__none" ${S.ckptBaseF === "__none" ? "selected" : ""}>Unknown</option></select>
      <select data-cv="sort" aria-label="Sort">${[["name", "Name"], ["size", "Size"], ["base", "Base model"], ["added", "Date added"]].map(([k, n]) => `<option value="${k}" ${S.ckptSort === k ? "selected" : ""}>${n}</option>`).join("")}</select>
      <button type="button" class="btn sm" data-l="crescan" title="Rescan checkpoints folder">↻</button>
      <button type="button" class="btn sm lp-autosort ${misplaced.length ? "has-mis" : ""}" data-l="cksort" title="Move VAEs, text encoders, CLIP vision and diffusion models that landed in the checkpoints folder into their right ComfyUI folders">Auto-sort${misplaced.length ? ` (${misplaced.length})` : ""}</button>
    </div>`;
    const sortAsk = asking("cksort", "cksort") ? `<div class="lp-ask lp-sortask" role="group" aria-label="Confirm auto-sort"><span>Move ${misplaced.length} file${misplaced.length === 1 ? "" : "s"} into the right ComfyUI folders?</span><ul class="lp-sortlist">${misplaced.map((it) => `<li><span class="lp-sortname">${esc(it.file)}</span> → <b>models/${esc(it.suggestedSubdir)}</b></li>`).join("")}</ul><span class="muted small">Files that already exist at the destination are skipped, never overwritten.</span><div class="lp-d-row"><button type="button" class="btn sm primary" data-l="askyes">Move ${misplaced.length} file${misplaced.length === 1 ? "" : "s"}</button><button type="button" class="btn sm" data-l="askno">Cancel</button></div></div>` : "";
    const sortBanner = misplaced.length ? `<div class="lp-sortbanner" role="status"><span>${misplaced.length} file${misplaced.length === 1 ? "" : "s"} in checkpoints belong${misplaced.length === 1 ? "s" : ""} in other ComfyUI folders (e.g. ${esc(misplaced[0].file.split("/").pop())} → ${esc(misplaced[0].suggestedSubdir)}).</span><button type="button" class="btn sm primary" data-l="cksort">Move to right folders</button></div>` : "";
    const folderWarn = S.ckptLib && !S.ckptLib.dir ? `<p class="lp-warn bad">The helper couldn't find ComfyUI's checkpoints folder. Set it in <a href="#" data-l="tab" data-t="settings">⚙ settings</a>.</p>` : "";
    if (!all.length) return toolbar + sortAsk + folderWarn + `<div class="lp-empty"><p class="muted">No checkpoints found in ${S.ckptLib.dir ? `<code>${esc(S.ckptLib.dir)}</code>` : "ComfyUI's checkpoints folder"}.</p><button type="button" class="btn sm primary" data-l="tab" data-t="browse">Browse checkpoints</button></div>`;
    if (!list.length) return toolbar + sortAsk + sortBanner + folderWarn + `<div class="lp-empty"><p class="muted">No checkpoints match your filter.</p></div>`;
    const cards = list.map((it) => {
      const active = cur && norm(it.file) === cur;
      return `<div class="lp-card ${active ? "on" : ""}" data-cid="${esc(it.id)}">
        <div class="lp-thumb" data-pv="${esc(it.id)}" data-pvk="checkpoint" data-l="cdetail" role="button" tabindex="0" aria-label="${esc(it.name)}">${phHtml(it)}${active ? `<span class="lp-on">Active</span>` : ""}<button type="button" class="lp-info grid" data-l="cinfo" data-cid="${esc(it.id)}" aria-label="Info: author, preview and description" title="Info: author, preview and description">ⓘ</button></div>
        <div class="lp-card-b">
          <button type="button" class="lp-name" data-l="cdetail" data-cid="${esc(it.id)}" title="${esc(it.file)}">${esc(it.name)}</button>
          <div class="lp-meta">${it.base ? `<span class="lp-base">${esc(it.base)}</span>` : ""}${it.suggestedSubdir && it.suggestedSubdir !== "checkpoints" ? `<span class="lp-dest lp-mis" title="This file belongs in ComfyUI's models/${esc(it.suggestedSubdir)} folder. Use Auto-sort to move it.">→ ${esc(it.suggestedSubdir)}</span>` : ""}<span class="muted small">${fmtBytes(it.size)}</span></div>
          <div class="lp-d-row"><button type="button" class="btn sm lp-use ${active ? "on" : ""}" data-l="cuse" data-cid="${esc(it.id)}">${active ? "✓ Active" : "Use"}</button><button type="button" class="btn sm" data-l="cdetail" data-cid="${esc(it.id)}">Details</button></div>
        </div>
      </div>`;
    }).join("");
    return toolbar + sortAsk + sortBanner + folderWarn + `<div class="lp-ldslot" data-ldslot="ckptlib"></div><div class="lp-grid">${cards}</div>`;
  }
  function paintCkptDetail(d) {
    const it = ckptById(d.id) || ckptByFile(d.file);
    if (!it) return closeDetail();
    d.id = it.id; d.file = it.file;
    if (!d.el) {
      d.scrim = document.createElement("div"); d.scrim.className = "lp-scrim"; d.scrim.addEventListener("click", closeDetail);
      d.el = document.createElement("div"); d.el.className = "lp-detail" + (L.isPhoneUi() ? " sheet" : ""); d.el.setAttribute("role", "dialog"); d.el.setAttribute("aria-label", "Checkpoint details");
      d.el.addEventListener("click", onClick); d.el.addEventListener("input", onInput); d.el.addEventListener("change", onChange);
      d.el.addEventListener("keydown", onKey);
      document.body.appendChild(d.scrim); document.body.appendChild(d.el);
    }
    const full = S.ckptDetails.get(it.id) || it;
    const info = full.info || {};
    const active = norm(it.file) === norm(ckptName());
    const y = d.el.querySelector(".lp-d-body")?.scrollTop || 0;
    const snap = snapFields([d.el]);
    setHtml(d.el, `<div class="lp-d-head"><div class="lp-thumb sm" data-pv="${esc(it.id)}" data-pvk="checkpoint">${phHtml(it)}</div><div class="lp-d-title"><b>${esc(it.name)}</b><span class="muted small">${esc(it.file)}${it.size ? " · " + fmtBytes(it.size) : ""}</span></div><button type="button" class="icon-btn" data-l="dclose" aria-label="Close">✕</button></div>
      <div class="lp-d-body">
        ${S.ren && S.ren.id === it.id && S.ren.kind === "checkpoint" ? `<div class="cf-sec lp-ren"><div class="cf-sec-h">Rename this checkpoint</div>
          <div class="cf-inline lp-addrow"><input type="text" data-lk="lorarename" data-enter="1" value="${esc(S.ren.value ?? it.name)}" maxlength="180" autocomplete="off" spellcheck="false" aria-label="New name for ${esc(it.name)}" ${S.ren.busy ? "disabled" : ""}/><span class="muted small">${esc((/\.(safetensors|pt|ckpt)$/i.exec(it.file || "") || [".safetensors"])[0])}</span><button type="button" class="btn sm primary" data-l="crensave" data-cid="${esc(it.id)}" ${S.ren.busy ? "disabled" : ""}>Save name</button><button type="button" class="btn sm" data-l="rencancel" ${S.ren.busy ? "disabled" : ""}>Cancel</button></div>
          ${S.ren.err ? `<p class="lp-warn bad" role="alert">${esc(S.ren.err)}</p>` : `<p class="muted small">Renames the checkpoint file on the PC so the new name appears in ComfyUI. Its folder and extension stay the same.</p>`}</div>` : ""}
        <div class="lp-d-row">
          <button type="button" class="btn sm lp-use ${active ? "on" : ""}" data-l="cuse" data-cid="${esc(it.id)}">${active ? "✓ Active checkpoint" : "Use in ComfyUI"}</button>
          <button type="button" class="btn sm" data-l="crename" data-cid="${esc(it.id)}" title="Rename this checkpoint file">✎ Rename</button>
          <button type="button" class="btn sm" data-l="cinfo" data-cid="${esc(it.id)}">ⓘ Info</button>
        </div>
        <div class="cf-sec"><div class="cf-sec-h">Details</div>
          <p class="small">Base model: <b>${esc(it.base || "Unknown")}</b>${it.baseSrc ? ` <span class="muted">(from ${esc(it.baseSrc)})</span>` : ""}</p>
          <p class="small">File size: <b>${fmtBytes(it.size)}</b></p>
          ${info.author || it.author ? `<p class="small">Author: ${httpsUrl(info.authorUrl) ? `<a href="${esc(httpsUrl(info.authorUrl))}" target="_blank" rel="noopener noreferrer">${esc(info.author || it.author)}</a>` : esc(info.author || it.author)}</p>` : ""}
          ${httpsUrl(info.url || it.url) ? `<p class="small"><a href="${esc(httpsUrl(info.url || it.url))}" target="_blank" rel="noopener noreferrer">Open source page ↗</a></p>` : ""}
        </div>
        ${info.description ? `<div class="cf-sec"><div class="cf-sec-h">Description</div><div class="lp-pop-desc small" data-cdesc></div></div>` : ""}
        <div class="cf-sec lp-d-row"><button type="button" class="btn sm" data-l="clookup" data-cid="${esc(it.id)}">↻ Look up on Civitai</button><span class="spacer"></span><button type="button" class="btn sm danger" data-l="cdelete" data-cid="${esc(it.id)}">🗑 Delete file</button></div>
        ${asking("ckptdel", it.id) ? askHtml(`Delete ${it.file} from the PC? This removes the checkpoint file from ComfyUI's checkpoints folder and can't be undone.`, "Delete file") : ""}
      </div>`);
    const de = d.el.querySelector("[data-cdesc]"); if (de && info.description) de.appendChild(richNodes(info.description));
    const nb = d.el.querySelector(".lp-d-body"); if (nb) nb.scrollTop = y;
    fillPreviews(d.el);
    restoreFields(snap);
  }
  async function loadCkptDetail(id, force = false) {
    if (!id || S.old) return null;
    const c = S.ckptDetails.get(id);
    if (c && !force && (c.info || c.err) && Date.now() - (c.at || 0) < 60000) return c;
    S.ckptDetails.set(id, { ...(c || {}), loading: true });
    if (S.info) paintInfo();
    try {
      const r = await api("/checkpoints/item/" + encodeURIComponent(id), null, { timeout: 30000 });
      S.ckptDetails.set(id, { ...(r.item || {}), at: Date.now(), loading: false });
    } catch (e) {
      S.ckptDetails.set(id, { loading: false, err: e.message, at: Date.now() });
    }
    if (S.info && S.info.src.kind === "ckpt" && S.info.src.id === id) paintInfo();
    if (S.detail && S.detail.kind === "checkpoint" && S.detail.id === id) paintDetail();
    return S.ckptDetails.get(id);
  }
  async function saveCkptRename(it) {
    const ren = S.ren; if (!ren || !it || ren.busy) return;
    const inp = S.detail?.el?.querySelector('[data-lk="lorarename"]');
    const raw = inp ? inp.value : ren.value;
    ren.value = raw;
    const c = renCheck(it, raw);
    if (c.err) { ren.err = c.err; paintDetail(); S.detail?.el?.querySelector('[data-lk="lorarename"]')?.focus(); return; }
    ren.busy = true; ren.err = ""; paintDetail();
    const oldFile = it.file;
    try {
      const r = await api("/checkpoints/rename", { id: it.id, file: it.file, name: c.name });
      const newFile = r.file || r.item?.file || oldFile;
      if (norm(params().ckpt) === norm(oldFile)) { params().ckpt = newFile; CF().savePrefs(); }
      if (S.detail) { S.detail.file = newFile; if (r.item?.id) S.detail.id = r.item.id; }
      S.ren = null;
      dropDraft("lk:lorarename");
      await loadCkpts(true);
      await CF().loadObj?.(true);
      paint(); paintDetail(); CF().paint?.();
      toast(`Renamed to ${r.item?.name || c.name}`);
    } catch (er) {
      if (S.ren === ren) { ren.busy = false; ren.err = er.message; }
      paintDetail();
      S.detail?.el?.querySelector('[data-lk="lorarename"]')?.focus();
    }
  }

  // ----- Browse -----
  function browseHtml() {
    const b = br(), ck = isCkptMode(), noun = ck ? "checkpoints" : "LoRAs";
    const bases = ["SD 1.5", "SDXL", "Pony", "Illustrious", "NoobAI", "Flux", "SD 3.5"];
    const cb = ck ? "" : ckptBase();
    const missingDir = ck ? (S.ckptLib && !S.ckptLib.dir) : (S.lib && !S.lib.dir);
    const catBar = ck ? `<div class="lp-seg lp-bcat" role="group" aria-label="Checkpoint type">${[["all", "All"], ["image", "Image"], ["video", "Video"], ["music", "Music"]].map(([k, lab]) => `<button type="button" data-l="bcat" data-c="${k}" aria-pressed="${(b.cat || "all") === k}">${lab}</button>`).join("")}</div>` : "";
    const tools = `<div class="lp-tools">
      <div class="lp-seg" role="group" aria-label="Source"><button type="button" data-l="src" data-s="civitai" aria-pressed="${b.src === "civitai"}">Civitai</button><button type="button" data-l="src" data-s="hf" aria-pressed="${b.src === "hf"}">Hugging Face</button><button type="button" data-l="src" data-s="modelscope" aria-pressed="${b.src === "modelscope"}">ModelScope</button></div>
      ${catBar}
      <input type="search" class="search lp-q" data-lk="bq" data-enter="1" placeholder="Search ${SRC_NAME[b.src] || "Civitai"} ${noun}" value="${esc(b.q)}" aria-label="Search"/>
      <select data-lb="base" aria-label="Base model"><option value="">Any base model</option>${bases.map((x) => `<option ${b.base === x ? "selected" : ""}>${x}</option>`).join("")}</select>
      <select data-lb="sort" aria-label="Sort"><option value="relevance" ${b.sort === "relevance" ? "selected" : ""}>Relevance</option><option value="downloads" ${b.sort === "downloads" ? "selected" : ""}>Most downloaded</option><option value="likes" ${b.sort === "likes" ? "selected" : ""}>Most liked</option><option value="newest" ${b.sort === "newest" ? "selected" : ""}>Newest</option>${b.src !== "civitai" ? "" : `<option value="rated" ${b.sort === "rated" ? "selected" : ""}>Highest rated</option>`}</select>
      <label class="row-check small"><input type="checkbox" data-lb="nsfw" ${b.nsfw ? "checked" : ""}/> Include NSFW</label>
      <button type="button" class="btn sm primary" data-l="search">Search</button>
    </div>
    ${cb && !b.base ? `<div class="lp-sub muted small">Your checkpoint is ${esc(cb)}. <a href="#" data-l="basematch">Only show ${esc(cb)} LoRAs</a></div>` : ""}
    ${b.sort === "relevance" ? `<p class="lp-sub muted small lp-relnote">${String(b.q || "").trim() ? (b.src === "hf" ? "Relevance: Hugging Face's own order for these words." : b.src === "modelscope" ? "Relevance: ModelScope's own order for these words." : "Relevance: Civitai's own order for these words.") : (b.src === "hf" ? "Relevance without search words: Hugging Face's default order (trending)." : b.src === "modelscope" ? "Relevance without search words: ModelScope's default order." : "Relevance without search words: Civitai's default order (Hot).")}</p>` : ""}
    ${missingDir ? `<p class="lp-warn bad">The helper couldn't find ComfyUI's ${ck ? "checkpoints" : "loras"} folder. Set it in <a href="#" data-l="tab" data-t="settings">⚙ settings</a> before installing.</p>` : ""}`;
    if (b.err) return tools + `<div class="lp-empty"><p>${esc(b.err)}</p><button type="button" class="btn sm" data-l="search">Try again</button></div>`;
    if (b.loading && !b.items.length) return tools + `<div class="lp-empty"><div class="spinner"></div></div>`;
    if (!b.items.length) return tools + `<div class="lp-empty"><p class="muted">${b.searched ? `No ${noun} found.` : `Search to find ${noun}.`}</p></div>`;
    return tools + `<div class="lp-ldslot" data-ldslot="browse"></div><div class="lp-grid browse">${browseCards(0)}</div>${moreHtml()}`;
  }
  // Browse cards from index `from` on. Card numbers (data-bi) are positions in S.browse.items, which only ever grows at the end, so cards
  // already on screen keep their number, their place and their DOM when Load more appends.
  function browseCards(from) {
    const b = br(), ck = isCkptMode(), cb = ck ? "" : ckptBase();
    const active = new Set((S.jobs || []).filter((j) => ["queued", "downloading", "verifying"].includes(j.state)).map((j) => j.fileName.toLowerCase()));
    const libList = ck ? ckptItems() : items();
    const card = (x, i) => {
      const ref = refOf(x), dlh = dlCardHtml(ref);
      const vi = Number(x.vSel || 0), v = x.versions?.[vi] || null;
      const files = v ? v.files : x.files || [];
      const f = files.find((y) => y.primary) || files[0];
      const xb = v?.base || x.base, m = ck ? "" : LC().baseMatch(xb, cb);
      const words = ck ? [] : ((v ? v.triggers : x.triggers) || []);
      const busy = !!dlh || (f && active.has(f.name.toLowerCase()));
      const inst = x.installed || (f?.sha256 && libList.some((it) => it.hash && it.hash === f.sha256)) || (ck && f?.name && libList.some((it) => it.file.split("/").pop().toLowerCase() === f.name.toLowerCase()));
      return `<div class="lp-card lp-bcard" data-bi="${i}">
        <div class="lp-thumb">${browseImgHtml(x, i)}${x.nsfw ? `<span class="lp-nsfw">NSFW</span>` : ""}<button type="button" class="lp-info grid" data-l="info" aria-label="Info: author, preview and description" title="Info: author, preview and description">ⓘ</button></div>
        <div class="lp-card-b"><span class="lp-name" title="${esc(x.name)}">${esc(x.name)}</span>
        <span class="muted small">${x.creator ? "by " + esc(x.creator) + " · " : ""}⬇ ${fmtNum(x.downloads)}${x.likes ? ` · ♥ ${fmtNum(x.likes)}` : ""}${x.rating ? ` · ★ ${x.rating.toFixed(1)}` : ""}</span>
        <div class="lp-meta">${xb ? `<span class="lp-base ${m === "bad" ? "bad" : m === "soft" ? "soft" : ""}" title="${m === "bad" ? esc(`Your checkpoint is ${cb}`) : ""}">${m === "bad" ? "⚠ " : ""}${esc(xb)}</span>` : ""}${!multiVer(x) && (x.versions?.length || 0) > 1 ? `<select data-lb="ver" data-bi="${i}" aria-label="Version">${x.versions.map((y, k) => `<option value="${k}" ${k === vi ? "selected" : ""}>${esc(y.name)}</option>`).join("")}</select>` : ""}</div>
        <div class="lp-trig">${words.slice(0, 4).map((w) => `<span class="lp-tw">${esc(w)}</span>`).join("")}</div>
        ${x.description ? `<p class="lp-desc small clamp">${esc(x.description)}</p>` : ""}
        ${versHtml(x, i)}
        <div class="lp-d-row">${multiVer(x) ? "" : inst ? `<span class="lp-inst">✓ Installed</span>` : dlh ? "" : busy ? `<span class="muted small">Downloading…</span>` : isRepoSrc(x.src) ? `<button type="button" class="btn sm primary" data-l="install" data-bi="${i}">⬇ Install${folderPill(isRepoSrc(x.src) && x.hfFiles?.length === 1 ? x.hfFiles[0].targetSubdir : "", ck)}</button>` : f ? `<button type="button" class="btn sm primary" data-l="install" data-bi="${i}">⬇ Install${f.size ? " · " + fmtBytes(f.size) : ""}${folderPill(f.targetSubdir, ck)}</button>` : `<span class="muted small">No .safetensors file</span>`}${httpsUrl(x.url) ? `<a class="small" href="${esc(httpsUrl(x.url))}" target="_blank" rel="noopener noreferrer">Page ↗</a>` : ""}</div>
        ${inst || multiVer(x) ? "" : dlh}
        ${S.hfPick && S.hfPick.id === x.id ? `<div class="lp-ask lp-hfpick" role="group" aria-label="Pick a file"><span>This repo has ${S.hfPick.files.length} files. Pick one:</span>${S.hfPick.files.map((y, k) => `<button type="button" class="btn sm" data-l="hffile" data-bi="${i}" data-k="${k}">${esc(y.path)}${y.size ? " · " + fmtBytes(y.size) : ""}</button>`).join("")}<button type="button" class="btn sm" data-l="hfcancel">Cancel</button></div>` : ""}</div></div>`;
    };
    return b.items.slice(from).map((x, k) => card(x, from + k)).join("");
  }
  const moreHtml = () => { const b = br(); return b.next ? `<div class="lp-more"><button type="button" class="btn sm" data-l="more" ${b.loading ? "disabled" : ""}>${b.loading ? "Loading…" : "Load more"}</button></div>` : b.items.length > 24 ? `<p class="lp-end muted small">That's everything for this search.</p>` : ""; };
  // Load more: touch only what changed. The cards already on screen are not re-rendered or re-sorted (the old code painted the whole page
  // twice and put every loaded card back in order, so a page with a bigger number pushed the cards you were reading around, and replacing
  // the list cancelled a touch scroll that was still gliding). New cards are appended below and the button is swapped in place.
  function moreSlot() { return S.tab === "browse" && S.el && !S.detail ? S.el.querySelector(".lp-more, .lp-end") : null; }
  function setMoreBusy(on) {
    const btn = S.el?.querySelector('.lp-more [data-l="more"]'); if (!btn) return;
    btn.disabled = on; btn.textContent = on ? "Loading…" : "Load more";
  }
  function appendBrowse(from) {
    const grid = S.el?.querySelector(".lp-grid.browse"), slot = moreSlot();
    if (S.tab !== "browse" || !grid || grid.children.length !== from) return false;
    grid.insertAdjacentHTML("beforeend", browseCards(from)); fillHfThumbs(grid);
    const tmp = document.createElement("div"); tmp.innerHTML = moreHtml();
    if (slot) slot.replaceWith(...tmp.childNodes); else if (tmp.firstElementChild) grid.insertAdjacentElement("afterend", tmp.firstElementChild);
    ldSyncBars();
    return true;
  }
  async function search(more = false) {
    const b = br(), ck = isCkptMode();
    if (!base() || S.old) return;
    if (more && (b.loading || !b.next || !b.items.length)) return;
    const seq = b.seq = (b.seq || 0) + 1;
    b.loading = true; b.err = "";
    if (more) setMoreBusy(true); else { if (S.info?.src.kind === "browse") closeInfo(); b.items = []; b.next = ""; paint(); }
    try {
      const qs = new URLSearchParams({ src: b.src, ...(ck ? { kind: "checkpoint", cat: b.cat || "all" } : {}), q: b.q, base: b.base, sort: b.sort, nsfw: b.nsfw ? "1" : "0", ...(isUltra() ? { limit: "10" } : {}), ...(more && b.next ? { cursor: b.next } : {}) });
      const r = await api("/browse?" + qs, null, { timeout: 30000 });
      if (seq !== b.seq) return;
      const got = Array.isArray(r.items) ? r.items : [];
      // Drop repeats (same source + id) and put the NEW page in the chosen order by the number the card shows (downloads / likes / date).
      // Stable: ties keep the order the site sent. Cards that are already shown never move.
      const seen = new Set(more ? b.items.map((x) => `${x.src}:${x.id}`) : []);
      const fresh = sortBrowse(got.filter((x) => { const k = `${x.src}:${x.id}`; if (seen.has(k)) return false; seen.add(k); return true; }), b.sort);
      const from = b.items.length;
      b.items = more ? b.items.concat(fresh) : fresh;
      b.next = r.next || ""; b.searched = true; b.loading = false;
      if (more && appendBrowse(from)) return;
    } catch (e) {
      if (seq !== b.seq) return;
      b.loading = false;
      if (more) { toast("Couldn't load more: " + e.message, true); setMoreBusy(false); return; }   // keep what is already on screen
      b.err = "Couldn't search: " + e.message;
    }
    b.loading = false; paint();
  }
  function sortBrowse(list, sort) {
    const val = (x) => sort === "downloads" ? Number(x.downloads) || 0 : sort === "likes" ? Number(x.likes) || 0 : sort === "rated" ? Number(x.rating) || Number(x.likes) || 0 : sort === "newest" ? Date.parse(x.published || x.lastModified || "") || 0 : 0;
    if (!["downloads", "likes", "rated", "newest"].includes(sort)) return list;
    return list.map((x, i) => [x, i]).sort((p, q) => (val(q[0]) - val(p[0])) || (p[1] - q[1])).map((p) => p[0]);
  }
  // ---- 1.7.5 (helper loraDownloads): the Download press is ONE request; the rig does the rest and pushes progress ----
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => { const r = (Math.random() * 16) | 0; return (c === "x" ? r : (r & 3) | 8).toString(16); }));
  const refOf = (x) => `${x.kind === "checkpoint" ? "ckpt:" : ""}${isRepoSrc(x.src) ? x.src : "civitai"}:${x.id}`;
  const ACT = ["queued", "downloading", "verifying"];
  const jobFor = (ref) => (S.jobs || []).find((j) => (j.ref === ref || jobKeyOf(j) === ref) && ACT.includes(j.state)) || null;
  const pendFor = (ref) => (window.LMWOutbox?.loraPending?.() || []).find((p) => p.ref === ref || pendKeyOf(p) === ref) || null;
  const pctOf = (j) => (j.state === "done" ? 100 : j.total ? Math.min(100, Math.round((j.got / j.total) * 100)) : 0);
  function jobText(j) {
    const label = { queued: "Waiting for a free download slot", downloading: "Downloading", verifying: "Checking the file…", done: "Installed", error: "Failed", paused: "Paused" };
    return `${label[j.state] || j.state}${j.state === "downloading" ? ` · ${pctOf(j)}%${j.speed ? ` · ${fmtBytes(j.speed)}/s` : ""}` : ""}${j.total && j.state !== "queued" ? ` · ${fmtBytes(j.got)} / ${fmtBytes(j.total)}` : ""}`;
  }
  const FIXLINK = { civkey: "Open LoRA settings (Civitai API key)", hftoken: "Open LoRA settings (Hugging Face token)", mstoken: "Open LoRA settings (ModelScope token)", folder: "Open LoRA settings (folder)" };
  // ---- multiple versions of one model (each version/file downloads on its own) ----
  const jobKeyOf = (j) => j.key || (j.vid ? `civitai:v${j.vid}` : "");
  const pendKeyOf = (p) => (p.vkey ? p.vkey : p.versionId ? `civitai:v${p.versionId}` : p.ref);
  const versOf = (x) => {
    const ck = x.kind === "checkpoint";
    const pref = ck ? "ckpt:" : "";
    if (isRepoSrc(x.src)) return (x.hfFiles || []).map((f) => ({ k: `${pref}${x.src}:${x.id}/${f.path}`, label: f.path, size: f.size || 0, sha: f.sha256 || "", hfFile: f.path, name: f.name || f.path.split("/").pop(), targetSubdir: f.targetSubdir || "" }));
    if (ck) {
      const out = [];
      for (const v of x.versions || []) {
        const fs = v.files || [];
        if (fs.length > 1) {
          for (const f of fs) out.push({ k: `ckpt:civitai:v${v.id}:f${f.id}`, label: `${v.name || "v" + v.id} · ${f.name}`, base: v.base || "", size: f.size || 0, sha: f.sha256 || "", versionId: String(v.id), fileId: String(f.id), name: f.name, targetSubdir: f.targetSubdir || "" });
        } else {
          const f = fs[0];
          out.push({ k: `ckpt:civitai:v${v.id}`, label: v.name || `v${v.id}`, base: v.base || "", size: f?.size || 0, sha: f?.sha256 || "", versionId: String(v.id), fileId: f?.id ? String(f.id) : "", name: f?.name || "", noFile: !f, targetSubdir: f?.targetSubdir || "" });
        }
      }
      return out;
    }
    return (x.versions || []).map((v) => { const f = (v.files || []).find((y) => y.primary) || (v.files || [])[0]; return { k: `civitai:v${v.id}`, label: v.name || `v${v.id}`, base: v.base || "", size: f?.size || 0, sha: f?.sha256 || "", versionId: String(v.id), noFile: !f }; });
  };
  const multiVer = (x) => versOf(x).length > 1;
  function verDownloaded(x, v) {
    const ck = x.kind === "checkpoint";
    const lib = ck ? ckptItems() : items();
    if (v.sha && lib.some((it) => it.hash && it.hash === v.sha)) return true;
    if (ck && v.name && lib.some((it) => it.file.split("/").pop().toLowerCase() === v.name.toLowerCase())) return true;
    return (S.jobs || []).some((j) => j.state === "done" && jobKeyOf(j) === v.k);
  }
  // 1.9.x: show which ComfyUI models/ folder a checkpoint-tab file will be saved into (vae, diffusion_models, ...).
  const folderPill = (sub, ck) => (ck && sub && sub !== "checkpoints" ? ` <span class="lp-dest" title="Saved into ComfyUI's models/${esc(sub)} folder">→ ${esc(sub)}</span>` : "");
  const jobFolder = (j) => `models/${j.targetSubdir || (j.kind === "checkpoint" ? "checkpoints" : "loras")}`;
  function verRowHtml(x, i, v) {
    const jobs = S.jobs || [];
    const j = jobs.find((y) => jobKeyOf(y) === v.k && ACT.includes(y.state));
    const pend = (window.LMWOutbox?.loraPending?.() || []).find((p) => pendKeyOf(p) === v.k);
    const er = !j && jobs.find((y) => jobKeyOf(y) === v.k && y.state === "error");
    const done = verDownloaded(x, v);
    const btn = `data-bi="${i}" data-vk="${esc(v.k)}"`;
    let right;
    if (done) right = `<span class="lp-inst">Downloaded ✓</span>`;
    else if (j) right = `<span class="muted small lp-job-s">${esc(jobText(j))}</span><button type="button" class="btn sm danger" data-l="jdiscard" data-job="${esc(j.id)}">Cancel</button>`;
    else if (pend) right = `<span class="muted small">⏳ Waiting for the helper</span><button type="button" class="btn sm" data-l="pendcancel" data-pid="${esc(pend.id)}">Cancel</button>`;
    else if (S.starting.has(v.k)) right = `<span class="muted small">Starting…</span>`;
    else if (v.noFile) right = `<span class="muted small">No .safetensors file</span>`;
    else right = `<button type="button" class="btn sm primary" data-l="vdl" ${btn}>⬇ Download${v.size ? " · " + fmtBytes(v.size) : ""}${folderPill(v.targetSubdir, x.kind === "checkpoint" || isCkptMode())}</button>`;
    const prog = j ? `<div class="lp-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pctOf(j)}"><i style="width:${pctOf(j)}%"></i></div>` : "";
    const err = er ? `<div class="lp-dl error" data-job="${esc(er.id)}"><p class="lp-warn bad small">${esc(er.error || "The download failed.")}</p><div class="lp-d-row">${FIXLINK[er.fix] ? `<button type="button" class="btn sm" data-l="tab" data-t="settings">${esc(FIXLINK[er.fix])}</button>` : ""}<button type="button" class="btn sm primary" data-l="jresume">Retry</button><button type="button" class="btn sm" data-l="jdiscard">Dismiss</button></div></div>` : "";
    return `<div class="lp-ver" data-vk="${esc(v.k)}"${j ? ` data-jid="${esc(j.id)}" data-job="${esc(j.id)}"` : ""}><div class="lp-ver-r"><span class="lp-ver-n" title="${esc(v.label)}">${esc(v.label)}</span>${v.base ? `<span class="lp-base small">${esc(v.base)}</span>` : ""}<span class="spacer"></span>${right}</div>${prog}${err}</div>`;
  }
  function versHtml(x, i) {
    if (isRepoSrc(x.src) && !x.hfFiles && S.lib?.loraDl) return `<div class="lp-vers"><button type="button" class="lp-linkbtn" data-l="hfvers" data-bi="${i}">Show all files ▾</button></div>`;
    if (isRepoSrc(x.src) && !x.hfFiles) return "";
    const vs = versOf(x);
    if (vs.length < 2) return "";
    const scroll = vs.length > 3;
    return `<div class="lp-vers-wrap${scroll ? " has-scroll" : ""}">${scroll ? `<div class="lp-vers-hdr muted small">${vs.length} download options · scroll for more</div>` : ""}<div class="lp-vers${scroll ? " scrollable" : ""}" role="group" aria-label="Download options (${vs.length})">${vs.map((v) => verRowHtml(x, i, v)).join("")}</div></div>`;
  }
  function dlCardHtml(ref) {
    const j = jobFor(ref), pend = pendFor(ref);
    if (j) return `<div class="lp-dl ${esc(j.state)}" data-job="${esc(j.id)}" data-jid="${esc(j.id)}"><div class="lp-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pctOf(j)}"><i style="width:${pctOf(j)}%"></i></div><div class="lp-d-row"><span class="muted small lp-job-s">${esc(jobText(j))}</span><button type="button" class="btn sm danger" data-l="jdiscard">Cancel</button></div>${j.note ? `<p class="muted small lp-dl-n">${esc(j.note)}</p>` : ""}</div>`;
    if (pend) return `<div class="lp-dl wait" data-pend="${esc(pend.id)}"><span class="muted small">⏳ Waiting for the helper. It starts by itself when it's back.</span><button type="button" class="btn sm" data-l="pendcancel" data-pid="${esc(pend.id)}">Cancel</button></div>`;
    if (S.starting.has(ref)) return `<div class="lp-dl"><span class="muted small">Starting on the rig…</span></div>`;
    const er = (S.jobs || []).find((x) => x.ref === ref && x.state === "error");
    if (er) return `<div class="lp-dl error" data-job="${esc(er.id)}"><p class="lp-warn bad small">${esc(er.error || "The download failed.")}</p><div class="lp-d-row">${FIXLINK[er.fix] ? `<button type="button" class="btn sm" data-l="tab" data-t="settings">${esc(FIXLINK[er.fix])}</button>` : ""}<button type="button" class="btn sm primary" data-l="jresume">Retry</button><button type="button" class="btn sm" data-l="jdiscard">Dismiss</button></div></div>`;
    return "";
  }
  // Progress ticks (about 1 a second) only touch the bar and the text; a state change repaints the page.
  function patchProgress(j) {
    for (const root of [S.el, S.info?.pop]) if (root) for (const el of root.querySelectorAll(`[data-jid="${j.id.replace(/[^\w-]/g, "")}"]`)) {
      const p = pctOf(j), bar = el.querySelector(".lp-bar"), i = el.querySelector(".lp-bar i"), t = el.querySelector(".lp-job-s");
      if (i) i.style.width = p + "%"; if (bar) bar.setAttribute("aria-valuenow", String(p)); if (t) t.textContent = jobText(j);
    }
  }
  function upsertItem(it) {
    if (!it) return;
    if (it.kind === "checkpoint") {
      if (S.ckptLib) {
        const k = S.ckptLib.items.findIndex((x) => x.id === it.id || x.file === it.file);
        if (k >= 0) S.ckptLib.items[k] = it; else S.ckptLib.items.push(it);
      }
      const o = C().obj; if (o && Array.isArray(o.checkpoints) && !o.checkpoints.includes(it.file)) o.checkpoints.push(it.file);
      CF().loadObj?.(true);
      return;
    }
    if (!S.lib) return;
    const k = S.lib.items.findIndex((x) => x.id === it.id || x.file === it.file);
    if (k >= 0) S.lib.items[k] = it; else S.lib.items.push(it);
    S.loadSeq++;
    const o = C().obj; if (o && Array.isArray(o.loras) && !o.loras.includes(it.file)) o.loras.push(it.file);
  }
  function onDl(ev) {
    const sig = (j) => `${j.state}|${j.note || ""}|${j.error || ""}`;
    const before = new Map((S.jobs || []).map((j) => [j.id, sig(j)]));
    S.jobs = (L.dlJobs || []).slice();
    let changed = !!ev.full;
    for (const e of ev.jobs || []) {
      if (e.state === "done" && e.item) {
        upsertItem(e.item); changed = true;
        for (const list of [S.browse.items, S.ckptBrowse.items]) for (const x of list) if (e.ref && refOf(x) === e.ref && !multiVer(x)) x.installed = true;
        const cur = S.jobs.find((j) => j.id === e.id);
        const isCk = e.item.kind === "checkpoint" || cur?.kind === "checkpoint";
        toast(cur?.note === "Already in your library" ? `“${cur.name}” was already in your library` : `Installed ${isCk ? "checkpoint " : ""}“${cur?.name || e.name || (isCk ? "checkpoint" : "LoRA")}”`);
        continue;
      }
      const cur0 = S.jobs.find((j) => j.id === e.id);
      // Routed model files (vae, text_encoders, ...) finish without a library item: refresh ComfyUI's model lists anyway.
      if (!ev.full && e.state === "done" && before.get(e.id) !== sig(e)) {
        const routed = (cur0?.kind || e.kind) === "checkpoint";
        if (routed) loadCkpts(true).then(() => { if (S.el) paint(); }).catch(() => {});
        Promise.resolve(CF().loadObj?.(true)).catch(() => {});
        if (routed && cur0) toast(`Saved “${cur0.name || cur0.fileName}” to ${jobFolder(cur0)}`);
      }
      const cur = S.jobs.find((j) => j.id === e.id);
      if (!cur) { changed = true; continue; }
      if (before.get(cur.id) !== sig(cur)) changed = true; else patchProgress(cur);
    }
    if (changed && S.el) { if (["downloads", "browse", "library"].includes(S.tab)) paint(); else { const tb = S.el.querySelector(".lp-tabs"); if (tb) setHtml(tb, tabsHtml()); } }
    if (changed && S.info && S.info.src?.kind === "browse") paintInfo();
  }
  window.addEventListener("lmw:dl", (e) => { try { onDl(e.detail || {}); } catch (er) { console.warn("[loras] dl event", er); } });
  function handleStart(x, r) {
    if (r.pick) { if (S.lib?.loraDl && isRepoSrc(x.src)) x.hfFiles = r.pick; else S.hfPick = { id: x.id, files: r.pick }; return; }
    if (r.already) { upsertItem(r.item); if (!multiVer(x)) x.installed = true; toast(`“${x.name || "That LoRA"}” is already in your library`); return; }
    if (r.job) { if (!(L.dlJobs || []).some((j) => j.id === r.job.id)) L.dlPush?.({ type: "dl", jobs: [r.job] }); /* the pushed events may already be ahead of this answer */ toast(r.note || (r.deduped ? "Already downloading." : `Downloading ${x.name || r.job.name} on the rig…`)); }
  }
  async function install(x, ver = null) {
    if (!S.lib?.loraDl) return installClassic(x);
    if (!ver && multiVer(x)) return; // several versions: each row has its own Download button
    const ref = ver ? ver.k : refOf(x);
    if (S.starting.has(ref) || jobFor(ref)) return;
    const ck = x.kind === "checkpoint" || isCkptMode();
    const cats = ck ? [] : (view().cat && view().cat !== "__none" ? [view().cat] : []);
    const body = { src: isRepoSrc(x.src) ? x.src : "civitai", ...(ck ? { kind: "checkpoint" } : {}), id: String(x.id), ref, ...(ver ? { vkey: ver.k } : {}), ckpt: ck ? "" : (ckptName() || ""), base: ck ? (S.ckptBrowse.base || "") : (ckptBase() || S.browse.base || ""), categories: cats,
      ...(ver?.versionId ? { versionId: ver.versionId } : !ver && !isRepoSrc(x.src) && x.vSel != null && x.versions?.[Number(x.vSel)] ? { versionId: String(x.versions[Number(x.vSel)].id) } : {}),
      ...(ver?.fileId ? { fileId: ver.fileId } : {}),
      ...(ver?.hfFile ? { hfFile: ver.hfFile } : !ver && x.hfFile ? { hfFile: x.hfFile } : {}) };
    delete x.hfFile;
    const clientId = uuid();
    S.starting.add(ref); paint();
    try { handleStart(x, await api("/get", { ...body, clientId }, { timeout: 20000 })); }
    catch (e) {
      const OB = window.LMWOutbox;
      if (e.net && OB) { OB.holdLora(x.name || x.id, body, clientId); toast("The helper isn't reachable. This download will start by itself when it is back."); }
      else toast(e.message, true);
    }
    S.starting.delete(ref); paint();
  }
  // Called by the outbox when a press that was waiting for the helper is sent. A network error stays queued.
  async function sendQueued(body) {
    const r = await api("/get", body, { timeout: 20000 });
    const x = [...S.browse.items, ...S.ckptBrowse.items].find((y) => refOf(y) === body.ref) || { id: body.id, src: body.src, kind: body.kind || "lora", name: "" };
    handleStart(x, r); paint();
    return r;
  }
  async function installClassic(x) {
    try {
      let f, meta;
      const cats = view().cat && view().cat !== "__none" ? [view().cat] : [];
      if (isRepoSrc(x.src)) {
        const r = await api(repoRoute(x) + encodeURIComponent(x.id) + (x.src === "modelscope" && (x.kind === "checkpoint" || isCkptMode()) ? "&kind=checkpoint" : ""), null, { timeout: 30000 });
        if (!r.files.length) return toast("That repo has no .safetensors file", true);
        f = r.files[0];
        if (r.files.length > 1 && !x.hfFile) {
          // Several files: pick inline on the card (no native prompt()).
          S.hfPick = { id: x.id, files: r.files };
          paint(); return;
        }
        if (x.hfFile) { f = r.files.find((y) => y.path === x.hfFile) || f; delete x.hfFile; }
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
    return `<div class="lp-jobs">${js.map((j) => { const pct = pctOf(j); return `<div class="lp-job ${esc(j.state)}" data-job="${esc(j.id)}" data-jid="${esc(j.id)}">
      <div class="lp-job-h"><b>${esc(j.name || j.fileName)}${j.kind === "checkpoint" ? ` <span class="lp-base small">Checkpoint</span>` : ""} <span class="lp-dest" title="${j.state === "done" ? "Saved in" : "Saving to"} ComfyUI's ${esc(jobFolder(j))} folder">→ ${esc(jobFolder(j))}</span></b><span class="muted small lp-job-s">${esc(jobText(j))}</span></div>
      <div class="lp-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div>
      ${j.note && ACT.includes(j.state) ? `<p class="muted small">${esc(j.note)}</p>` : ""}
      ${j.error ? `<p class="lp-warn bad small">${esc(j.error)}</p>` : ""}
      <div class="lp-d-row">${j.error && FIXLINK[j.fix] ? `<button type="button" class="btn sm" data-l="tab" data-t="settings">${esc(FIXLINK[j.fix])}</button>` : ""}${["downloading", "queued", "verifying"].includes(j.state) ? `<button type="button" class="btn sm" data-l="jcancel">Pause</button><button type="button" class="btn sm danger" data-l="jdiscard">Cancel</button>` : ""}${["paused", "error"].includes(j.state) ? `<button type="button" class="btn sm" data-l="jresume">${j.state === "error" ? "Retry" : "Resume"}</button><button type="button" class="btn sm danger" data-l="jdiscard">Discard</button>` : ""}${j.state === "done" ? `<button type="button" class="btn sm" data-l="jshow" data-f="${esc(j.fileName)}" data-jk="${esc(j.kind || "lora")}">Show in library</button>` : ""}</div></div>`; }).join("")}</div>`;
  }
  async function pollJobs(now = false) {
    clearTimeout(S.jobsT);
    if (S.lib?.loraDl && L.watchLive) return; // 1.7.5: the rig pushes progress on the watch stream; polling is only the fallback
    const gen = S.jobsGen = (S.jobsGen || 0) + 1; // a newer pollJobs() replaces this chain (no doubled 1 s polls)
    const every = () => (document.hidden ? 10000 : window.LMWNet?.slow?.() ? 3000 : 1000);
    const tick = async () => {
      if (gen !== S.jobsGen) return;
      let r = null; try { r = await api("/jobs", null, { timeout: 9000 }); } catch {}
      if (r) {
        const wasDone = new Set((S.jobs || []).filter((j) => j.state === "done").map((j) => j.id));
        if (!Array.isArray(r.jobs)) r.jobs = [];
        S.jobs = r.jobs;
        if (r.jobs.some((j) => j.state === "done" && !wasDone.has(j.id))) { await load(true); if (r.jobs.some((j) => j.state === "done" && !wasDone.has(j.id) && j.kind === "checkpoint")) await loadCkpts(true); await CF().loadObj?.(true); }
        if (S.lib?.loraDl) L.dlPush?.({ type: "dl", full: true, jobs: r.jobs });
        if (S.el) { if (S.tab === "downloads") paint(); else { const tb = S.el.querySelector(".lp-tabs"); if (tb) setHtml(tb, tabsHtml()); } }
      }
      if (gen === S.jobsGen && S.el && (S.jobs || []).some((j) => ["queued", "downloading", "verifying"].includes(j.state))) S.jobsT = setTimeout(tick, every());
    };
    if (now) tick(); else S.jobsT = setTimeout(tick, every());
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
        <div class="lp-d-row"><button type="button" class="btn sm primary" data-l="stackon">Turn on</button><button type="button" class="btn sm" data-l="stackadd">Add to current</button><button type="button" class="btn sm" data-l="stackupd" ${cur.length ? "" : "disabled"} title="Replace with the LoRAs on now">Update</button><button type="button" class="btn sm" data-l="stackren">Rename</button><button type="button" class="btn sm danger" data-l="stackdel">Delete</button></div>
        ${asking("stackren", s.id) ? `<div class="cf-inline lp-addrow lp-ask"><input type="text" data-lk="stackrename" data-enter="1" value="${esc(s.name)}" maxlength="60" aria-label="Stack name"/><button type="button" class="btn sm primary" data-l="askyes">Save name</button><button type="button" class="btn sm" data-l="askno">Cancel</button></div>` : ""}
        ${asking("stackdel", s.id) ? askHtml(`Delete the stack “${s.name}”? The LoRA files stay.`, "Delete") : ""}
        ${asking("stackupd", s.id) ? askHtml(`Replace “${s.name}” with the LoRAs that are on now?`, "Replace", false) : ""}</div>`).join("")}
      ${st.length ? "" : `<p class="muted small">Stacks are named LoRA combos with their strengths, like “anime style + detail tweaker”. Turn one on in one click here or from ⚙ Settings.</p>`}</div>`;
  }

  // ----- Settings -----
  // ----- Create LoRA (1.7.14): loracreate.js, downloaded the first time the tab (or ⚙) opens -----
  let lcLoad = null;
  function ensureCreate() {
    if (window.LMWLoraCreate || lcLoad) return lcLoad;
    lcLoad = new Promise((res, rej) => {
      const s = document.createElement("script");
      s.src = window.__LMW_ASSET ? window.__LMW_ASSET("loracreate.js") : "loracreate.js"; s.async = true;
      s.onload = res; s.onerror = () => { s.remove(); rej(new Error("Couldn't download the Create LoRA page. Check the connection and try again.")); };
      document.head.appendChild(s);
    }).then(() => {
      window.__startLoraCreate({
        api, prefs: P, savePrefs: saveView, repaint: () => paint(), root: () => S.el, isOpen: () => !!S.el, tab: () => S.tab, base, vsess,
        ckptName, baseFromName: (n) => LC()?.baseFromName?.(n) || "",
        showInLibrary: (f) => { S.tab = "library"; S.q = String(f || "").replace(/\.safetensors$/i, ""); load(true).then(paint); paint(); },
      });
      paint();
    }).catch((e) => { lcLoad = null; S.lcErr = e.message; paint(); });
    return lcLoad;
  }
  function createHtml() {
    if (window.LMWLoraCreate) return window.LMWLoraCreate.html();
    ensureCreate();
    return `<div class="lp-empty"><p class="muted">${S.lcErr ? esc(S.lcErr) : "Loading Create LoRA…"}</p>${S.lcErr ? `<button type="button" class="btn sm" data-l="tab" data-t="create">Try again</button>` : ""}</div>`;
  }
  function settingsHtml() {
    const l = S.lib || {};
    return `<div class="lp-settings">
      <div class="cf-sec"><div class="cf-sec-h">LoRA folder on the PC</div>
        <p class="small">${l.dir ? `<code>${esc(l.dir)}</code> <span class="muted">(${esc(l.dirSet ? "set by you" : l.dirHow || "found automatically")})</span>` : `<span class="lp-warn bad">Not found.</span> Set ComfyUI's <code>models\\loras</code> folder.`}</p>
        <div class="cf-inline lp-addrow"><input type="text" data-lk="dir" placeholder="C:\\ComfyUI\\models\\loras" value="${esc(l.dirSet ? l.dir : "")}"/><button type="button" class="btn sm" data-l="setdir">Save</button>${l.dirSet ? `<button type="button" class="btn sm" data-l="autodir">Find automatically</button>` : ""}</div></div>
      <div class="cf-sec"><div class="cf-sec-h">Checkpoints folder on the PC</div>
        <p class="small">${l.ckptDir ? `<code>${esc(l.ckptDir)}</code> <span class="muted">(${esc(l.ckptDirSet ? "set by you" : l.ckptDirHow || "found automatically")})</span>` : `<span class="lp-warn bad">Not found.</span> Set ComfyUI's <code>models\\checkpoints</code> folder.`}</p>
        <div class="cf-inline lp-addrow"><input type="text" data-lk="ckptdir" placeholder="C:\\ComfyUI\\models\\checkpoints" value="${esc(l.ckptDirSet ? l.ckptDir : "")}"/><button type="button" class="btn sm" data-l="setckptdir">Save</button>${l.ckptDirSet ? `<button type="button" class="btn sm" data-l="autockptdir">Find automatically</button>` : ""}</div></div>
      <div class="cf-sec"><div class="cf-sec-h">Civitai API key ${l.civitaiKey ? `<span class="lp-inst">✓ saved</span>` : ""}</div>
        <p class="muted small">Some Civitai downloads need one (civitai.com → Account settings → API keys). It's stored in the helper config on your PC and never sent back to this page.</p>
        <div class="cf-inline lp-addrow"><input type="password" data-lk="civkey" autocomplete="off" placeholder="${l.civitaiKey ? "•••••••• (saved)" : "Paste your API key"}"/><button type="button" class="btn sm" data-l="setkey">Save</button>${l.civitaiKey ? `<button type="button" class="btn sm danger" data-l="clearkey">Remove</button>` : ""}</div></div>
      <div class="cf-sec"><div class="cf-sec-h">Hugging Face token ${l.hfToken ? `<span class="lp-inst">✓ saved</span>` : ""}</div>
        <p class="muted small">Only needed for gated repos. Kept on the PC like the Civitai key.</p>
        <div class="cf-inline lp-addrow"><input type="password" data-lk="hftok" autocomplete="off" placeholder="${l.hfToken ? "•••••••• (saved)" : "hf_…"}"/><button type="button" class="btn sm" data-l="sethf">Save</button>${l.hfToken ? `<button type="button" class="btn sm danger" data-l="clearhf">Remove</button>` : ""}</div></div>
      ${window.LMWLoraCreate ? window.LMWLoraCreate.bannedHtml() : (ensureCreate(), `<div class="cf-sec"><div class="cf-sec-h">Banned tags (Create LoRA)</div><p class="muted small">Loading…</p></div>`)}
      ${(S.lib?.modelscope || !S.lib) ? `<div class="cf-sec"><div class="cf-sec-h">ModelScope token ${l.msToken ? `<span class="lp-inst">✓ saved</span>` : ""}</div>
        <p class="muted small">Optional. Browsing and downloading public ModelScope models works without one; it's only for private models or models that need access approval (modelscope.cn → Access Token). Kept on the PC like the other keys.</p>
        <div class="cf-inline lp-addrow"><input type="password" data-lk="mstok" autocomplete="off" placeholder="${l.msToken ? "•••••••• (saved)" : "Paste your ModelScope token"}"/><button type="button" class="btn sm" data-l="setms">Save</button>${l.msToken ? `<button type="button" class="btn sm danger" data-l="clearms">Remove</button>` : ""}</div></div>` : ""}
      <div class="cf-sec"><div class="cf-sec-h">Previews</div><p class="muted small">${l.vault ? "🔒 Preview images are encrypted in the image vault on the PC and shown only while it's unlocked." : "Preview images are kept in the helper's private folder (~/.lmstudio-agent/lora-previews), not in ComfyUI. Turn on image protection (⚙ Settings → Privacy) to encrypt them."}</p></div>
    </div>`;
  }

  async function doAsk() {
    const ask = S.ask; if (!ask) return;
    S.ask = null;
    if (ask.kind === "cksort") {
      try {
        const r = await api("/checkpoints/sort", {}, { timeout: 120000 });
        await loadCkpts(true); await CF().loadObj?.(true); paint(); CF().paint?.();
        const moved = Array.isArray(r.moved) ? r.moved : [], skipped = Array.isArray(r.skipped) ? r.skipped : [];
        const parts = [moved.length ? `Moved ${moved.length} file${moved.length === 1 ? "" : "s"} into their ComfyUI folders` : "No files were moved"];
        if (skipped.length) parts.push(`skipped ${skipped.length}: ${skipped.slice(0, 3).map((x) => `${x.name} (${x.reason})`).join(", ")}${skipped.length > 3 ? ", …" : ""}`);
        toast(parts.join(" · "), !moved.length && skipped.length > 0);
      } catch (er) { paint(); toast(/404|not found/i.test(er.message || "") ? "Auto-sort needs a newer helper. Restart the helper with the latest version." : er.message, true); }
      return;
    }
    if (ask.kind === "catdel") {
      const c = ask.id;
      if (view().cat === c) { view().cat = ""; saveView(); }
      if (await catOp({ remove: c })) toast(`Category “${c}” deleted`); else paint();
      return;
    }
    const stk = (S.lib?.stacks || []).find((x) => x.id === ask.id);
    if (ask.kind === "stackren") {
      const n = val2("stackrename", ask.id).trim();
      if (!n) { S.ask = ask; toast("Type a name for the stack", true); return; }
      if (stk && n !== stk.name) await setStacks(S.lib.stacks.map((x) => (x.id === stk.id ? { ...x, name: n } : x)), { update: { id: stk.id, name: n } }).catch((er) => toast(er.message, true));
      paint(); return;
    }
    if (ask.kind === "stackdel") { if (stk) await setStacks(S.lib.stacks.filter((x) => x.id !== stk.id), { remove: stk.id }).catch((er) => toast(er.message, true)); paint(); return; }
    if (ask.kind === "stackupd") {
      if (stk) { const ls = params().loras.filter((l) => l.name).map((l) => ({ name: l.name, strength: l.strength ?? 1, clipStrength: l.clipStrength ?? l.strength ?? 1 })); await setStacks(S.lib.stacks.map((x) => (x.id === stk.id ? { ...x, loras: ls } : x)), { update: { id: stk.id, loras: ls } }).catch((er) => toast(er.message, true)); }
      paint(); return;
    }
    if (ask.kind === "loradel") {
      const it = byId(ask.id);
      if (!it) { paint(); return; }
      try { await api("/delete", { id: it.id }); use(it, false); closeDetail(); await load(true); CF().loadObj?.(true); paint(); toast("LoRA deleted"); } catch (er) { toast(er.message, true); paintDetail(); }
      return;
    }
    if (ask.kind === "ckptdel") {
      const it = ckptById(ask.id);
      if (!it) { paint(); return; }
      try {
        await api("/checkpoints/delete", { id: it.id, file: it.file });
        if (norm(params().ckpt) === norm(it.file)) { params().ckpt = ""; CF().savePrefs(); }
        closeDetail(); await loadCkpts(true); await CF().loadObj?.(true); paint(); CF().paint?.(); toast("Checkpoint deleted");
      } catch (er) { toast(er.message, true); paintDetail(); }
      return;
    }
    paint();
  }
  function val2(k, st) { const row = [...(S.el?.querySelectorAll("[data-st]") || [])].find((e) => e.dataset.st === st); return row?.querySelector(`[data-lk="${k}"]`)?.value ?? ""; }

  // ---------- events ----------
  async function onClick(e) {
    if (e.target.closest("[data-lc]") && window.LMWLoraCreate) { await window.LMWLoraCreate.onClick(e); return; }
    const ldl = e.target.closest('[data-ld="load"]');
    if (ldl) { e.preventDefault(); e.stopPropagation(); if (libLocked() && ldVaultedPh(ldl)) return; ldAllowEl(ldl); paint(); if (S.info) showInfoImage(); return; }
    const lda = e.target.closest('[data-l="ldall"]');
    if (lda) { e.preventDefault(); ldLoadAll(lda); return; }
    const b = e.target.closest("[data-l]"); if (!b || b.disabled) return;
    if (b.tagName === "A") e.preventDefault?.();
    const a = b.dataset.l, v = view();
    const it = byId(b.dataset.id || b.closest("[data-id]")?.dataset.id || (a.startsWith("w") || a.startsWith("c") ? S.detail?.id : ""));
    const bx = br().items[Number(b.dataset.bi ?? b.closest("[data-bi]")?.dataset.bi)];
    const cit = ckptById(b.dataset.cid || b.closest("[data-cid]")?.dataset.cid || (S.detail?.kind === "checkpoint" ? S.detail.id : ""));
    const stk = (S.lib?.stacks || []).find((s) => s.id === b.closest("[data-st]")?.dataset.st);
    const job = b.closest("[data-job]")?.dataset.job;
    const val = (k) => (S.el.querySelector(`[data-lk="${k}"]`) || S.detail?.el?.querySelector(`[data-lk="${k}"]`))?.value ?? "";
    switch (a) {
      case "close": return close();
      case "dclose": return closeDetail();
      case "reload": return load(true).then(paint);
      case "mode": {
        const m = b.dataset.m === "checkpoint" ? "checkpoint" : "lora";
        if (S.mode === m) return;
        S.mode = m;
        if (m === "checkpoint" && ["stacks", "create"].includes(S.tab)) S.tab = "library";
        closeDetail(); closeInfo(); paint();
        if (m === "checkpoint") loadCkpts().then(paint);
        if (S.tab === "browse" && !br().items.length && !br().loading) { restoreBrowsePrefs(); search(); }
        return;
      }
      case "tab": S.tab = b.dataset.t; closeDetail(); paint(); if (S.tab === "library" && isCkptMode()) loadCkpts().then(paint); if (S.tab === "browse" && !br().items.length) { restoreBrowsePrefs(); search(); } if (S.tab === "downloads") pollJobs(true); return;
      case "cksort": {
        const mis = ckptItems().filter((it) => it.suggestedSubdir && it.suggestedSubdir !== "checkpoints");
        if (!mis.length) { S.ask = null; toast("All checkpoints are already in the right folder."); return; }
        S.ask = { kind: "cksort", id: "cksort" }; paint();
        S.el?.querySelector(".lp-sortask")?.scrollIntoView?.({ block: "nearest" });
        return;
      }
      case "crescan": toast("Rescanning the checkpoints folder…"); await loadCkpts("rescan"); CF().loadObj?.(true); return paint();
      case "cuse": if (cit) useCheckpoint(cit); return;
      case "cdetail": if (cit) { S.detail = { kind: "checkpoint", id: cit.id, file: cit.file }; paintDetail(); loadCkptDetail(cit.id); } return;
      case "cinfo": if (cit) openInfo({ kind: "ckpt", id: cit.id }, b); return;
      case "crename": if (cit) { S.ren = { kind: "checkpoint", id: cit.id, value: cit.name, err: "" }; S.ask = null; paintDetail(); const i = S.detail?.el?.querySelector('[data-lk="lorarename"]'); if (i) { i.focus(); try { i.select(); } catch {} } } return;
      case "crensave": return saveCkptRename(cit || ckptById(S.ren?.id));
      case "cdelete": if (cit) { S.ask = { kind: "ckptdel", id: cit.id }; paintDetail(); } return;
      case "clookup": if (cit) { toast("Checking Civitai (hashing checkpoint file)…"); try { const r = await api("/checkpoints/lookup", { id: cit.id, file: cit.file }, { timeout: 120000 }); if (r.item) S.ckptDetails.set(r.item.id, { ...r.item, at: Date.now() }); await loadCkpts(true); paint(); paintDetail(); toast(r.item?.civitai?.found ? "Found on Civitai" : "Not found on Civitai"); } catch (er) { toast(er.message, true); } } return;
      case "fav": v.fav = !v.fav; saveView(); return paint();
      case "inuse": v.inuse = !v.inuse; return paint();
      case "layout": v.layout = v.layout === "list" ? "grid" : "list"; saveView(); return paint();
      case "rescan": toast("Rescanning the loras folder…"); await load("rescan"); CF().loadObj?.(true); return paint();
      case "cat": v.cat = v.cat === b.dataset.c ? "" : b.dataset.c; saveView(); return paint();
      case "catmanage": S.catEdit = !S.catEdit; return paint();
      case "catadd": {
        const n = val("catnew").trim();
        if (!n) { toast("Type a name for the new category", true); S.el.querySelector('[data-lk="catnew"]')?.focus(); return; }
        const dup = (S.lib?.categories || []).find((c) => c.toLowerCase() === n.toLowerCase());
        if (dup) { toast(`The category “${dup}” already exists`); return; }
        if (await catOp({ add: n })) { dropDraft("lk:catnew"); toast(`Category “${n}” added`); }
        S.el.querySelector('[data-lk="catnew"]')?.focus(); return;
      }
      case "catren": {
        const from = b.closest("[data-cat]").dataset.cat, to = val("cat" + b.dataset.i).trim();
        if (!to) { toast("Type a new name for the category", true); return; }
        if (to === from) return;
        if (await catOp({ rename: { from, to } })) { if (view().cat === from) { view().cat = to; saveView(); } toast(`Renamed “${from}” to “${to}”`); }
        return;
      }
      case "catdel": { const c = b.closest("[data-cat]").dataset.cat; S.ask = { kind: "catdel", id: c }; paint(); return; }
      case "askno": S.ask = null; paint(); return;
      case "askyes": return doAsk();
      case "detail": if (it) openDetail(it.id); return;
      case "info": if (b.closest("[data-bi]")) openInfo({ kind: "browse", bi: Number(b.closest("[data-bi]").dataset.bi) }, b); else if (it) openInfo({ kind: "lib", id: it.id }, b); return;
      case "use": if (it) { use(it, !inUse(it)); paint(); } return;
      case "star": if (it && !it.readonly) { await patch(it, { favorite: !it.favorite }); } return;
      case "wtoggle": if (it) { const t = it.triggers.map((x, i) => (i === Number(b.dataset.i) ? { ...x, on: !x.on } : x)); await patch(it, { triggers: t }); } return;
      case "wdel": if (it) { await patch(it, { triggers: it.triggers.filter((_, i) => i !== Number(b.dataset.i)) }); } return;
      case "wadd": { const nw = LC().splitWords(S.detail?.el?.querySelector('[data-lk="neww"]')?.value); if (it && nw.length) await patch(it, { triggers: [...it.triggers, ...nw.map((w) => ({ w, on: true, src: "user" }))] }); S.detail?.el?.querySelector('[data-lk="neww"]')?.focus(); return; }
      case "cdel": if (it) await patch(it, { categories: it.categories.filter((c) => c !== b.dataset.c) }); return;
      case "cpick": if (it && !(it.categories || []).includes(b.dataset.c) && await patch(it, { categories: [...(it.categories || []), b.dataset.c] })) toast(`Added to “${b.dataset.c}”`); return;
      case "cadd": {
        const c = String(S.detail?.el?.querySelector('[data-lk="newc"]')?.value || "").trim();
        if (!it) return toast("This LoRA isn't in the library any more.", true);
        if (!c) { toast("Type a category name, or tap one of your categories below", true); S.detail?.el?.querySelector('[data-lk="newc"]')?.focus(); return; }
        if ((it.categories || []).some((x) => x.toLowerCase() === c.toLowerCase())) { toast(`Already in “${c}”`); dropDraft("lk:newc"); return; }
        if (await patch(it, { categories: [...(it.categories || []), c] })) { dropDraft("lk:newc"); toast(`Added to “${c}”`); }
        return;
      }
      case "lookup": if (it) { toast("Reading the file and checking Civitai…"); try { await api("/lookup", { id: it.id }, { timeout: 60000 }); await load(true); repaint(); toast(byId(it.id)?.civitai?.found ? "Found on Civitai" : "Not on Civitai; read what the file has"); } catch (er) { toast(er.message, true); } } return;
      case "delete": if (it) { S.ask = { kind: "loradel", id: it.id }; paintDetail(); } return;
      case "rename": if (it && !it.readonly) { S.ren = { id: it.id, value: it.name, err: "" }; S.ask = null; paintDetail(); const i = S.detail?.el?.querySelector('[data-lk="lorarename"]'); if (i) { i.focus(); try { i.select(); } catch {} } } return;
      case "rencancel": S.ren = null; paintDetail(); return;
      case "rensave": return saveRename(it || byId(S.ren?.id));
      case "bcat": { const brw = br(); const nc = b.dataset.c || "all"; if (brw.cat === nc) return; brw.cat = nc; brw.items = []; brw.next = ""; search(); return; }
      case "src": { const bb = br(); if (!["civitai", "hf", "modelscope"].includes(b.dataset.s)) return; bb.src = b.dataset.s; bb.items = []; if (bb.src !== "civitai" && bb.sort === "rated") bb.sort = "downloads"; saveBrowsePrefs(); return search(); }
      case "search": br().q = val("bq"); useRelevanceForNewWords(); return search();
      case "more": return search(true);
      case "basematch": S.browse.base = ckptBase(); return search();
      case "install": if (bx) { b.disabled = true; await install(bx); } return;
      case "vdl": if (bx) { const v = versOf(bx).find((y) => y.k === b.dataset.vk); if (v) { b.disabled = true; await install(bx, v); } } return;
      case "hfvers": if (bx) { try { const r = await api(repoRoute(bx) + encodeURIComponent(bx.id) + (bx.kind === "checkpoint" || isCkptMode() ? "&kind=checkpoint" : ""), null, { timeout: 30000 }); bx.hfFiles = (r.files || []).map((f) => ({ path: f.path, name: f.name, size: f.size, sha256: f.sha256, installed: f.installed, targetSubdir: f.targetSubdir || "" })); } catch (e) { toast(e.message, true); } paint(); if (S.info) paintInfo(); } return;
      case "hffile": { const x = br().items[Number(b.dataset.bi)]; const f = S.hfPick?.files[Number(b.dataset.k)]; S.hfPick = null; if (x && f) { x.hfFile = f.path; await install(x); } else paint(); return; }
      case "hfcancel": S.hfPick = null; paint(); return;
      case "jcancel": case "jresume": case "jdiscard": try { const r = await api(`/jobs/${job}/${a.slice(1)}`, {}); if (Array.isArray(r.jobs)) { if (S.lib?.loraDl) { if (!L.watchLive) L.dlPush?.({ type: "dl", full: true, jobs: r.jobs }); } else S.jobs = r.jobs; } if (S.lib?.loraDl) S.jobs = (L.dlJobs || []).slice(); paint(); pollJobs(true); } catch (er) { toast(er.message, true); } return;
      case "pendcancel": window.LMWOutbox?.dropLora?.(b.dataset.pid); paint(); return;
      case "jshow": if (b.dataset.jk === "checkpoint") { S.mode = "checkpoint"; S.tab = "library"; S.ckptQ = (b.dataset.f || "").replace(/\.(safetensors|ckpt)$/i, ""); loadCkpts().then(paint); } else { S.mode = "lora"; S.tab = "library"; S.q = (b.dataset.f || "").replace(/\.safetensors$/i, ""); } paint(); return;
      case "stacksave": { const n = val("stackname").trim(); if (!n) { toast("Give the stack a name", true); S.el.querySelector('[data-lk="stackname"]')?.focus(); return; } try { await saveStack(n, params().loras.filter((l) => l.name)); } catch (er) { toast(er.message, true); } return; }
      case "stackon": if (stk) applyStack(stk, "replace"); return;
      case "stackadd": if (stk) applyStack(stk, "add"); return;
      case "stackupd": if (stk) { S.ask = { kind: "stackupd", id: stk.id }; paint(); } return;
      case "stackren": if (stk) { S.ask = { kind: "stackren", id: stk.id }; paint(); S.el.querySelector(`[data-st="${CSS.escape(stk.id)}"] [data-lk="stackrename"]`)?.focus(); } return;
      case "stackdel": if (stk) { S.ask = { kind: "stackdel", id: stk.id }; paint(); } return;
      case "setdir": case "autodir": try { S.lib = await api("/config", { dir: a === "autodir" ? "" : val("dir") }, { timeout: 30000 }); toast("Folder saved"); CF().loadObj?.(true); paint(); } catch (er) { toast(er.message, true); } return;
      case "setckptdir": case "autockptdir": try { S.lib = await api("/config", { ckptDir: a === "autockptdir" ? "" : val("ckptdir") }, { timeout: 30000 }); await loadCkpts("rescan"); toast("Checkpoints folder saved"); CF().loadObj?.(true); paint(); } catch (er) { toast(er.message, true); } return;
      case "setkey": case "clearkey": try { const k = a === "clearkey" ? "" : val("civkey").trim(); if (a === "setkey" && !k) return toast("Paste the key first", true); S.lib = await api("/config", { civitaiKey: k }, { timeout: 30000 }); toast(k ? "Civitai key saved on the PC" : "Civitai key removed"); paint(); } catch (er) { toast(er.message, true); } return;
      case "setms": case "clearms": try { const k = a === "clearms" ? "" : val("mstok").trim(); if (a === "setms" && !k) return toast("Paste the token first", true); S.lib = await api("/config", { msToken: k }, { timeout: 30000 }); toast(k ? "Token saved on the PC" : "Token removed"); paint(); } catch (er) { toast(er.message, true); } return;
      case "sethf": case "clearhf": try { const k = a === "clearhf" ? "" : val("hftok").trim(); if (a === "sethf" && !k) return toast("Paste the token first", true); S.lib = await api("/config", { hfToken: k }, { timeout: 30000 }); toast(k ? "Token saved on the PC" : "Token removed"); paint(); } catch (er) { toast(er.message, true); } return;
    }
  }
  let qT = null;
  function onInput(e) {
    const t = e.target;
    if (t.dataset?.lk?.startsWith("lc-") && window.LMWLoraCreate) { window.LMWLoraCreate.onInput(e); return; }
    if (t.dataset.lk === "q") { S.q = t.value; clearTimeout(qT); qT = setTimeout(paint, 150); }
    if (t.dataset.lk === "cq") { S.ckptQ = t.value; clearTimeout(qT); qT = setTimeout(paint, 150); }
    if (t.dataset.lk === "bq") { const bb = br(), had = String(bb.q || "").trim(); bb.q = t.value; if (e.inputType === "insertReplacementText" && !had && t.value.trim()) { useRelevanceForNewWords(); search(); } }   // a phone's search-suggestion chip fills the box and searches
  }
  async function onChange(e) {
    const t = e.target, v = view();
    if (t.dataset?.lk?.startsWith("lc-") && window.LMWLoraCreate) return window.LMWLoraCreate.onInput(e);
    if (t.dataset.lv) { v[t.dataset.lv] = t.value; saveView(); return paint(); }
    if (t.dataset.cv === "base") { S.ckptBaseF = t.value; return paint(); }
    if (t.dataset.cv === "sort") { S.ckptSort = t.value; return paint(); }
    if (t.dataset.lb === "ver") { const x = br().items[Number(t.dataset.bi)]; if (x) x.vSel = Number(t.value); return paint(); }
    if (t.dataset.lb === "sort") { const bb = br(); bb.sort = t.value; bb.sortPicked = true; bb.autoRel = false; saveBrowsePrefs(); return search(); }
    if (t.dataset.lb) { const bb = br(); bb[t.dataset.lb] = t.type === "checkbox" ? t.checked : t.value; saveBrowsePrefs(); return search(); }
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
      ${cats.map((c, i) => asking("catdel", c)
        ? `<div class="lp-ask" data-cat="${esc(c)}" role="group" aria-label="Delete category"><span>Delete the category “${esc(c)}”? The LoRAs in it stay in your library.</span><button type="button" class="btn sm danger" data-l="askyes">Delete</button><button type="button" class="btn sm" data-l="askno">Cancel</button></div>`
        : `<div class="cf-inline lp-addrow" data-cat="${esc(c)}"><input type="text" data-lk="cat${i}" value="${esc(c)}" maxlength="40" aria-label="Category name"/><button type="button" class="btn sm" data-l="catren" data-i="${i}">Rename</button><button type="button" class="btn sm danger" data-l="catdel">Delete</button></div>`).join("") || `<p class="muted small">No categories yet.</p>`}
      <div class="cf-inline lp-addrow"><input type="text" data-lk="catnew" data-enter="1" placeholder="New category" maxlength="40"/><button type="button" class="btn sm primary" data-l="catadd">Add</button></div></div>`;
  }
  async function catOp(body) {
    try {
      const r = await api("/categories", body);
      // Show the helper's new category list right away; the full reload afterwards is only for the LoRAs' own lists.
      if (S.lib && Array.isArray(r.categories)) { S.lib.categories = r.categories; S.loadSeq++; paint(); }
      await load(true); paint(); return true;
    } catch (er) { toast(er.message, true); return false; }
  }
  // Inline yes/no (and rename) instead of native confirm()/prompt(): some browsers (kiosk / no-storage Chrome) never
  // show native dialogs, so those buttons silently did nothing.
  const asking = (kind, id) => !!S.ask && S.ask.kind === kind && S.ask.id === id;
  function askHtml(text, yes, danger = true) {
    return `<div class="lp-ask" role="group"><span>${esc(text)}</span><button type="button" class="btn sm ${danger ? "danger" : "primary"}" data-l="askyes">${esc(yes)}</button><button type="button" class="btn sm" data-l="askno">Cancel</button></div>`;
  }

  // ---------- ⓘ info popover (1.6.1): author, previews, description, tags ----------
  // Descriptions arrive as plain text with \u0002href\u0003text\u0004 markers for links (only http/https, made by the helper).
  // They're turned into DOM nodes here (text nodes + <a>), never innerHTML.
  function richNodes(s) {
    const frag = document.createDocumentFragment();
    const re = /\u0002([^\u0003]*)\u0003([^\u0004]*)\u0004/g;
    let last = 0, m;
    const str = String(s || "");
    while ((m = re.exec(str))) {
      if (m.index > last) frag.appendChild(document.createTextNode(str.slice(last, m.index)));
      const href = httpsUrl(m[1]);
      if (href) { const a = document.createElement("a"); a.href = href; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = m[2] || href; frag.appendChild(a); }
      else frag.appendChild(document.createTextNode(m[2] || m[1]));
      last = m.index + m[0].length;
    }
    if (last < str.length) frag.appendChild(document.createTextNode(str.slice(last)));
    return frag;
  }
  const plainOf = (s) => String(s || "").replace(/\u0002([^\u0003]*)\u0003([^\u0004]*)\u0004/g, (m, h, t) => t || h);
  function openInfo(src, anchor) {
    closeInfo();
    const pop = document.createElement("div");
    pop.className = "lp-pop" + (L.isPhoneUi() ? " sheet" : "");
    pop.setAttribute("role", "dialog"); pop.setAttribute("aria-label", "LoRA info");
    const scrim = document.createElement("div"); scrim.className = "lp-pop-scrim"; scrim.addEventListener("click", closeInfo);
    document.body.appendChild(scrim); document.body.appendChild(pop);
    S.info = { src, pop, scrim, anchor, idx: 0, more: false, trainOpen: false, tq: "", edit: false, focusBack: document.activeElement };
    pop.addEventListener("click", onInfoClick);
    pop.addEventListener("input", (e) => { if (e.target.dataset.ip === "tq") { S.info.tq = e.target.value; paintTrain(); } });
    document.addEventListener("keydown", infoKey, true);
    paintInfo();
    pop.querySelector(".lp-pop-x")?.focus();
    if (src.kind === "lib") loadDetail(src.id);
    if (src.kind === "ckpt") loadCkptDetail(src.id);
    if (src.kind === "browse") loadHfInfo(src.bi);
  }
  // 1.7.37: an HF result whose list entry had no picture: ask the repo (which also reads pictures linked in its model card).
  async function loadHfInfo(bi) {
    const x = br().items[bi];
    if (!x || !isRepoSrc(x.src) || (x.images && x.images.length) || x.image || x.hfInfoTried) return;
    x.hfInfoTried = true;
    try {
      const r = await api(x.src === "modelscope" ? "/ms?readme=1&repo=" + encodeURIComponent(x.id) + (x.kind === "checkpoint" || isCkptMode() ? "&kind=checkpoint" : "") : "/hf?readme=1&repo=" + encodeURIComponent(x.id), null, { timeout: 30000 });
      if (x.src === "modelscope" && r.description && !x.info) x.info = r.description;
      const imgs = (r.images && r.images.length ? r.images : [r.image]).map(httpsUrl).filter(Boolean);
      if (imgs.length) { x.images = imgs; x.image = imgs[0]; if (S.el) paint(); }
    } catch {}
    if (S.info && S.info.src.kind === "browse" && S.info.src.bi === bi) paintInfo();
  }
  // 1.6.3: the library list is slim; full description, tags, training tags and previews come from /api/loras/item/<id> when opened.
  async function loadDetail(id, force = false) {
    if (!id || S.old) return null;
    const c = S.details.get(id);
    if (c && !force && (c.info || c.err) && Date.now() - (c.at || 0) < 60000) return c;
    S.details.set(id, { ...(c || {}), loading: true });
    if (S.info) paintInfo();
    try {
      const r = await api("/item/" + encodeURIComponent(id), null, { timeout: 30000 });
      S.details.set(id, { ...(r.item || {}), at: Date.now(), loading: false });
    } catch (e) {
      // Helper 1.6.0–1.6.2 has no per-item endpoint: its list already carried the full info block.
      const it = byId(id);
      S.details.set(id, it?.info ? { ...it, at: Date.now(), loading: false } : { loading: false, err: e.status === 404 && !it ? e.message : e.message, at: Date.now() });
    }
    if (S.info && S.info.src.kind === "lib" && S.info.src.id === id) paintInfo();
    if (S.detail && S.detail.id === id) paintDetail();
    return S.details.get(id);
  }
  function closeInfo() {
    if (!S.info) return;
    S.info.pop.remove(); S.info.scrim.remove(); document.removeEventListener("keydown", infoKey, true);
    try { S.info.focusBack?.focus?.(); } catch {}
    S.info = null;
  }
  function infoKey(e) {
    if (!S.info) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeInfo(); }
    else if (e.key === "ArrowLeft" && !/input|textarea/i.test(e.target.tagName)) infoStep(-1);
    else if (e.key === "ArrowRight" && !/input|textarea/i.test(e.target.tagName)) infoStep(1);
  }
  // The data the popover shows, for a library item or a Browse result.
  function infoData() {
    const src = S.info.src;
    if (src.kind === "ckpt") {
      const it = ckptById(src.id) || {};
      const full = S.ckptDetails.get(src.id);
      const n = full?.info || {};
      const previews = [];
      for (let i = 0; i < (n.previews || it.previews || 0); i++) previews.push({ lib: it, n: i });
      return {
        kind: "ckpt", it, title: n.modelName || it.name || "", fileName: it.file || "", version: n.versionName || "",
        author: n.author || it.author || "", authorUrl: httpsUrl(n.authorUrl), authorSrc: n.authorSrc || "", descSrc: n.descSrc || "",
        description: n.description || "", tags: n.tags || [], tagsSrc: n.tagsSrc || "", trainTags: [],
        previews, base: it.base || "", triggers: [], url: httpsUrl(n.url || it.url),
        matched: !!(it.civitai?.found || full?.civitai?.found || it.source === "hf"), readonly: true,
        loading: !!(full?.loading && !full?.info), detailErr: full?.err || "",
      };
    }
    if (src.kind === "lib") {
      const it = byId(src.id) || {};
      const full = S.details.get(src.id);
      const n = full?.info || it.info || (it.author != null || it.previews != null ? { author: it.author || "", previews: it.previews || 0 } : {});
      const previews = [];
      for (let i = 0; i < (n.previews || 0); i++) previews.push({ lib: it, n: i });
      return {
        kind: "lib", it, title: n.modelName || it.name || "", fileName: it.file || "", version: n.versionName || "",
        author: n.author || "", authorUrl: httpsUrl(n.authorUrl), authorSrc: n.authorSrc || "", descSrc: n.descSrc || "",
        description: n.description || "", tags: n.tags || [], tagsSrc: n.tagsSrc || "", trainTags: n.trainTags || [],
        previews, base: it.base || "", triggers: (it.triggers || []).filter((t) => t.on).map((t) => t.w), url: httpsUrl(n.url),
        matched: !!(it.civitai?.found || full?.civitai?.found || it.source === "hf" || n.authorSrc === "hf"), readonly: !!it.readonly || !!it.hashing,
        loading: !!(full?.loading && !full?.info), detailErr: full?.err || "",
      };
    }
    const x = br().items[src.bi] || {};
    const vi = Number(x.vSel || 0), v = x.versions?.[vi] || null;
    const imgs = (x.images && x.images.length ? x.images : [v?.image || x.image]).map(httpsUrl).filter((u) => u && !isVideoUrl(u));   // a video is not a picture: it would leave an empty box
    return {
      kind: "browse", x, title: x.name || "", fileName: "", version: v?.name || "",
      author: x.creator || (isRepoSrc(x.src) ? String(x.id || "").split("/")[0] : ""), authorUrl: httpsUrl(x.authorUrl), authorSrc: x.src,
      description: x.info || x.description || "", tags: x.tags || [], tagsSrc: x.src, trainTags: [],
      previews: imgs.map((u) => ({ url: u })), base: (v?.base || x.base) || "", triggers: (v ? v.triggers : x.triggers) || [], url: httpsUrl(x.url), matched: true, readonly: true,
    };
  }
  function paintInfo() {
    const I = S.info; if (!I) return;
    const d = infoData();
    const srcLabel = { civitai: "Civitai", hf: "Hugging Face", modelscope: "ModelScope", file: "the file", you: "you" };
    const desc = d.description || "";
    const long = plainOf(desc).length > 420;
    const n = d.previews.length;
    I.idx = Math.max(0, Math.min(I.idx, n - 1));
    const authorHtml = d.author
      ? (d.authorUrl ? `<a href="${esc(d.authorUrl)}" target="_blank" rel="noopener noreferrer">${esc(d.author)}</a>` : esc(d.author)) + (d.authorSrc && d.authorSrc !== "civitai" && d.authorSrc !== "hf" && d.authorSrc !== "modelscope" ? ` <span class="muted small">(from ${esc(srcLabel[d.authorSrc] || d.authorSrc)})</span>` : "")
      : `<span class="muted">Unknown</span>`;
    const snap = snapFields([I.pop]);
    setHtml(I.pop, `<div class="lp-pop-h"><div class="lp-pop-t"><b>${esc(d.title || "LoRA")}</b>${d.version && d.version !== d.title ? `<span class="muted small">${esc(d.version)}</span>` : ""}</div><button type="button" class="icon-btn lp-pop-x" data-i="close" aria-label="Close">✕</button></div>
      <div class="lp-pop-b">
        ${d.kind === "lib" && d.loading ? `<p class="muted small lp-pop-loading" aria-live="polite"><span class="spinner sm"></span> Loading description and tags…</p>` : ""}
        ${d.kind === "lib" && d.detailErr ? `<p class="lp-warn bad">${esc(d.detailErr)} <button type="button" class="lp-linkbtn" data-i="dreload">Try again</button></p>` : ""}
        <div class="lp-pop-img" data-img>${n ? "" : `<span class="lp-ph">${esc((d.title || "?").slice(0, 2).toUpperCase())}</span>`}${n > 1 ? `<button type="button" class="lp-nav prev" data-i="prev" aria-label="Previous image">‹</button><button type="button" class="lp-nav next" data-i="next" aria-label="Next image">›</button><span class="lp-nav-n">${I.idx + 1} / ${n}</span>` : ""}</div>
        <div class="lp-pop-meta">
          <div class="lp-kv"><span class="k">Author</span><span class="v">${authorHtml}</span></div>
          ${d.base ? `<div class="lp-kv"><span class="k">Base model</span><span class="v">${esc(d.base)}</span></div>` : ""}
          ${d.fileName ? `<div class="lp-kv"><span class="k">File</span><span class="v">${esc(d.fileName)}</span></div>` : ""}
          ${d.url ? `<div class="lp-kv"><span class="k">Source</span><span class="v"><a href="${esc(d.url)}" target="_blank" rel="noopener noreferrer">${/huggingface/.test(d.url) ? "Hugging Face" : /modelscope/.test(d.url) ? "ModelScope" : "Civitai"} page ↗</a></span></div>` : ""}
        </div>
        ${d.triggers.length ? `<div class="lp-pop-sec"><div class="lp-pop-sh">Trigger words</div><div class="lp-words">${d.triggers.map((w) => `<span class="lp-word on"><span class="lbl">${esc(w)}</span></span>`).join("")}</div></div>` : ""}
        <div class="lp-pop-sec"><div class="lp-pop-sh">Description${d.descSrc ? ` <span class="muted small">from ${esc(srcLabel[d.descSrc] || d.descSrc)}</span>` : ""}${d.kind === "lib" && !d.readonly ? `<span class="spacer"></span><button type="button" class="btn sm" data-i="edit">${I.edit ? "Cancel" : "✎ Edit"}</button>` : ""}</div>
          ${I.edit ? `<label class="cf-l">Author<input type="text" data-ip="author" maxlength="120" value="${esc(d.author)}"/></label><label class="cf-l">Description<textarea rows="6" data-ip="desc" maxlength="6000">${esc(plainOf(desc))}</textarea></label><div class="lp-d-row"><button type="button" class="btn sm primary" data-i="save">Save</button>${d.it?.info?.editedAuthor || d.it?.info?.editedDescription ? `<button type="button" class="btn sm" data-i="reset">Use the online / file text</button>` : ""}</div>`
            : desc ? `<div class="lp-pop-desc ${long && !I.more ? "clamp" : ""}" data-desc></div>${long ? `<button type="button" class="lp-linkbtn" data-i="more">${I.more ? "Show less" : "Show more"}</button>` : ""}` : `<p class="muted small">No description${d.matched ? "" : " — this LoRA wasn't found on Civitai. You can write your own with ✎ Edit"}.</p>`}</div>
        ${d.tags.length ? `<div class="lp-pop-sec"><div class="lp-pop-sh">Tags <span class="muted small">${d.tags.length}${d.tagsSrc ? " · " + esc(srcLabel[d.tagsSrc] || d.tagsSrc) : ""}</span></div><div class="lp-words">${d.tags.map((t) => `<span class="lp-tag">${esc(t)}</span>`).join("")}</div></div>` : ""}
        ${d.trainTags.length ? `<div class="lp-pop-sec"><button type="button" class="lp-pop-sh lp-collapse" data-i="train" aria-expanded="${I.trainOpen}">${I.trainOpen ? "▾" : "▸"} Training tags <span class="muted small">${d.trainTags.length} · from the file</span></button>
          ${I.trainOpen ? `<input type="search" class="search lp-tq" data-ip="tq" placeholder="Filter tags" value="${esc(I.tq)}" aria-label="Filter training tags"/><div class="lp-words lp-train" data-train></div><p class="muted small">Tap a tag to add it to this LoRA's trigger words; ＋P adds it straight to your prompt.</p>` : ""}</div>` : ""}
        ${d.kind === "browse" ? versHtml(d.x, br().items.indexOf(d.x)) : ""}
        <div class="lp-d-row lp-pop-foot">
          ${d.kind === "lib" ? `<button type="button" class="btn sm lp-use ${inUse(d.it) ? "on" : ""}" data-i="use">${inUse(d.it) ? "✓ On for the next image" : "＋ Use in the next image"}</button>` : ""}
          ${d.kind === "lib" && d.it?.hash && !d.readonly ? `<button type="button" class="btn sm" data-i="lookup">↻ Look up again</button>` : ""}
        </div>
      </div>`);
    const de = I.pop.querySelector("[data-desc]"); if (de) de.appendChild(richNodes(desc));
    restoreFields(snap);
    paintTrain();
    showInfoImage();
  }
  function paintTrain() {
    const I = S.info; const box = I?.pop.querySelector("[data-train]"); if (!box) return;
    const d = infoData(), q = I.tq.trim().toLowerCase();
    const list = d.trainTags.filter((t) => !q || t.t.toLowerCase().includes(q)).slice(0, 600);
    const have = new Set((d.it?.triggers || []).map((t) => t.w.toLowerCase()));
    box.innerHTML = list.map((t) => `<span class="lp-tag train ${have.has(t.t.toLowerCase()) ? "have" : ""}"><button type="button" data-i="tadd" data-t="${esc(t.t)}" title="Add to trigger words">${esc(t.t)}</button><span class="n">${fmtNum(t.n)}</span><button type="button" data-i="tprompt" data-t="${esc(t.t)}" title="Add to the prompt" aria-label="Add ${esc(t.t)} to the prompt">＋P</button></span>`).join("") || `<span class="muted small">No tags match.</span>`;
  }
  async function showInfoImage() {
    const I = S.info; const box = I?.pop.querySelector("[data-img]"); if (!box) return;
    const d = infoData(); const pv = d.previews[I.idx];
    box.querySelectorAll("img, .lp-lockmsg, .ld-ph, .lp-full").forEach((e) => e.remove());
    if (!pv) return;
    const k = pvKey(pv);
    const full = I.full === k;   // "Full image" tapped for this picture
    if ((pv.lib && libLocked())) { const s = document.createElement("span"); s.className = "lp-lockmsg"; s.textContent = "🔒 Unlock the gallery to see previews"; box.insertBefore(s, box.firstChild); return; }
    if (ldOn() && !ldAllowed(k)) { box.insertAdjacentHTML("afterbegin", ldPh(true)); return; }
    const put = (u) => { if (!I || S.info !== I || !box.isConnected || d.previews[I.idx] !== pv) return; const img = document.createElement("img"); img.alt = ""; img.src = u; if (pv.url) img.referrerPolicy = "no-referrer"; box.insertBefore(img, box.firstChild); fullBtn(u); };
    const fullBtn = () => {
      if (box.querySelector(".lp-full")) return;
      box.insertAdjacentHTML("beforeend", full ? `<span class="gal-lb-full lp-full muted small" title="The original image is shown">Full image ✓</span>`
        : `<button type="button" class="btn sm gal-lb-full lp-full" data-i="full" title="Load the original image (this view shows a downscaled preview)">Full image</button>`);
    };
    if (pv.url) {
      if (isVideoUrl(pv.url)) return;
      if (isHfImg(pv.url)) {
        // 1.7.37: downscaled copy from the helper (768 px); "Full image" asks the helper for the original.
        const v = await hfThumbUrl(pv.url, full ? 0 : INFO_W);
        if (!I || S.info !== I || !box.isConnected || d.previews[I.idx] !== pv) return;
        if (!v) { box.insertAdjacentHTML("afterbegin", `<span class="lp-ph">${esc((d.title || "?").slice(0, 2).toUpperCase())}</span>`); return; }
        put(v);
        const im = box.querySelector("img");
        if (im && v !== pv.url) { im.dataset.hfpvInfo = pv.url; im.dataset.hfpvPh = (d.title || "?").slice(0, 2).toUpperCase(); im.onerror = () => hfFail(im); }
        return;
      }
      return put(full ? civOriginal(pv.url) : civWidth(pv.url, INFO_W));
    }
    const u = await libPreviewW(pv.lib, pv.n, full ? 0 : INFO_W);
    if (u === "locked") { const s = document.createElement("span"); s.className = "lp-lockmsg"; s.textContent = "🔒 Unlock the gallery to see previews"; box.insertBefore(s, box.firstChild); }
    else if (typeof u === "string") put(u);
  }
  function infoStep(d) { const I = S.info; if (!I) return; const n = infoData().previews.length; if (n < 2) return; I.idx = (I.idx + d + n) % n; paintInfo(); }
  function addToPrompt(w) {
    const inp = $("#input"); if (!inp) return;
    const t = LC().withTriggers(inp.value, [w]);
    inp.value = t; inp.dispatchEvent(new Event("input", { bubbles: true }));
    toast(`Added “${w}” to the prompt`);
  }
  async function onInfoClick(e) {
    const ldl = e.target.closest('[data-ld="load"]');
    if (ldl && S.info) { const pv = infoData().previews[S.info.idx]; if (libLocked() && (!pv || pv.lib)) return; if (pv) LD.ok.add(pvKey(pv)); return showInfoImage(); }
    const vb = e.target.closest('[data-l="vdl"], [data-l="hfvers"], [data-l="jdiscard"], [data-l="jresume"], [data-l="pendcancel"]');
    if (vb && S.info) { vb.dataset.l && onClick({ target: vb, preventDefault() {} }); return; }
    const b = e.target.closest("[data-i]"); if (!b || b.disabled) return;
    const I = S.info, a = b.dataset.i, d = infoData();
    if (a === "close") return closeInfo();
    if (a === "dreload") { if (I.src.kind === "lib") { S.details.delete(I.src.id); loadDetail(I.src.id, true); } return; }
    if (a === "full") {
      const pv = d.previews[I.idx]; if (!pv || libLocked()) return;
      I.full = pvKey(pv); LD.ok.add(I.full);
      const b0 = b; b0.disabled = true; b0.textContent = "Loading full image…";
      return showInfoImage();
    }
    if (a === "prev") return infoStep(-1);
    if (a === "next") return infoStep(1);
    if (a === "more") { I.more = !I.more; return paintInfo(); }
    if (a === "train") { I.trainOpen = !I.trainOpen; return paintInfo(); }
    if (a === "edit") { I.edit = !I.edit; return paintInfo(); }
    if (a === "save" || a === "reset") {
      const patch = a === "reset" ? { author: null, description: null } : { author: I.pop.querySelector('[data-ip="author"]').value.trim(), description: I.pop.querySelector('[data-ip="desc"]').value.trim() };
      try { const r = await api("/item", { id: d.it.id, patch }); if (r.item?.info) S.details.set(d.it.id, { ...r.item, at: Date.now() }); await load(true); I.edit = false; paintInfo(); repaint(); toast("Saved"); } catch (er) { toast(er.message, true); }
      return;
    }
    if (a === "use" && d.kind === "lib") { use(d.it, !inUse(d.it)); return paintInfo(); }
    if (a === "lookup" && d.kind === "lib") {
      b.disabled = true; b.textContent = "Looking up…";
      try { const r = await api("/lookup", { id: d.it.id }, { timeout: 60000 }); if (r.item?.info) S.details.set(d.it.id, { ...r.item, at: Date.now() }); await load(true); paintInfo(); repaint(); } catch (er) { toast(er.message, true); paintInfo(); }
      return;
    }
    if (a === "tadd" && d.kind === "lib") {
      const w = b.dataset.t;
      const ex = (d.it.triggers || []).find((t) => t.w.toLowerCase() === w.toLowerCase());
      if (ex?.on) return toast(`“${w}” is already a trigger word`);
      await patch(d.it, { triggers: ex ? d.it.triggers.map((t) => (t === ex ? { ...t, on: true } : t)) : [...(d.it.triggers || []), { w, on: true, src: "user" }] });
      toast(`Added “${w}” to the trigger words`); paintTrain(); return;
    }
    if (a === "tprompt") return addToPrompt(b.dataset.t);
  }

  document.querySelector("#set-datasaver")?.addEventListener("change", () => setTimeout(ldRefresh, 0));
  try { navigator.connection?.addEventListener?.("change", () => setTimeout(ldRefresh, 0)); } catch {}

  window.LMWLoras = { rowEdited, open, close, load, sendQueued, get browseItems() { return br().items; }, repaint: () => paint(), openInfo: (name, anchor) => { const it = byName(name); if (it && !it.readonly) openInfo({ kind: "lib", id: it.id }, anchor); else toast("No info for this LoRA yet", true); }, openInfoId: (id, anchor) => openInfo({ kind: "lib", id }, anchor), ensure: () => (S.lib || S.old ? Promise.resolve(S.lib) : load().catch(() => null)), byName, triggers, removeTrigger, used, ckptBase, matchNote, applyStack, saveStack, get stacks() { return S.lib?.stacks || []; }, get lib() { return S.lib; }, get old() { return S.old; }, onLocked: () => { dropPreviews(); window.LMWLoraCreate?.onLocked(); if (S.el) paint(); }, get isOpen() { return !!S.el; } };
};

(() => {
  // Help subtitles: lora
  const HELP_LORA = {
    "after=>.lp-d-body .cf-sec-h~~Base model~~.lp-detail [data-d=\"base\"]": "The model family this file was made for; use a matching checkpoint.",
    "after=>.lp-d-body .cf-sec-h~~Trigger words~~.lp-detail [data-lk=\"neww\"]": "Select words to add to your prompt, or type new words separated by commas.",
    ".lp-detail [data-d=\"autoAdd\"]": "Automatically insert selected trigger words whenever this LoRA is enabled.",
    ".lp-detail [data-d=\"strength\"]": "Default strength for how much this LoRA changes the generated image.",
    ".lp-detail [data-d=\"clipStrength\"]": "Default strength for how much this LoRA changes text interpretation.",
    "after=>.lp-d-body .cf-sec-h~~Categories~~.lp-detail [data-lk=\"newc\"]": "Group LoRAs for easier browsing; type a category name and press Enter.",
    "parent-before=>.lp-detail [data-lk=\"lorarename\"]~~~~.lp-detail [data-lk=\"lorarename\"]": "Enter the new file name without its extension, then save.",
    "after=>.lp-tools:has([data-lk=\"q\"])~~~~.lp-tools:has([data-lk=\"q\"]) input, .lp-tools:has([data-lk=\"q\"]) select": "Search names and trigger words, then filter by category or base model and choose a sort order.",
    "after=>.lp-tools:has([data-lk=\"cq\"])~~~~.lp-tools:has([data-lk=\"cq\"]) input, .lp-tools:has([data-lk=\"cq\"]) select": "Search checkpoints, filter by base model, and choose how to sort them.",
    "after=>.lp-tools:has([data-lk=\"bq\"]), .lp-tools:has([data-lb=\"base\"])~~~~.lp-tools [data-lk=\"bq\"], .lp-tools [data-lb]": "Search online models and filter by base model; press Search to update results.",
    "parent-before=>[data-lk=\"stackname\"]~~~~[data-lk=\"stackname\"]": "Save the currently enabled LoRAs together so you can reuse this combination.",
    "parent-before=>[data-lk=\"stackrename\"]~~~~[data-lk=\"stackrename\"]": "Enter a new name for this saved stack.",
    "after=>.lp-settings .cf-sec-h~~LoRA folder on the PC~~[data-lk=\"dir\"]": "Enter ComfyUI's LoRA folder, or find it automatically.",
    "after=>.lp-settings .cf-sec-h~~Checkpoints folder on the PC~~[data-lk=\"ckptdir\"]": "Enter ComfyUI's checkpoints folder, or find it automatically.",
    "after=>.lp-settings .cf-sec-h~~Civitai API key~~[data-lk=\"civkey\"]": "Paste a key for downloads that require a Civitai account.",
    "after=>.lp-settings .cf-sec-h~~Hugging Face token~~[data-lk=\"hftok\"]": "Paste a token only if you need to download from gated repositories.",
    "after=>.lp-settings .cf-sec-h~~ModelScope token~~[data-lk=\"mstok\"]": "Paste a token only for private or restricted ModelScope models.",
    "after=>.lp-settings .cf-sec-h~~Previews": "Shows where preview images are stored and whether they are encrypted.",
    "parent-before=>[data-lk=\"catnew\"]~~~~[data-lk^=\"cat\"]": "Edit a category's name, or add a new category and press Enter.",
    "[data-ip=\"author\"]": "Record who created this LoRA.",
    "[data-ip=\"desc\"]": "Describe what this LoRA does and how to use it.",
    "before=>[data-ip=\"tq\"]~~~~[data-ip=\"tq\"]": "Filter tags found during training; tap a tag to use it as a trigger.",
  };
  window.LMWUI?.hints("lora", HELP_LORA, "#lora-page, .lp-detail, .lp-pop");
})();
