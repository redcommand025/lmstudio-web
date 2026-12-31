/* Create LoRA tab (site 1.7.14, helper 1.7.14+), loaded on demand by lorapage.js.
 * The PC does everything: searching e621 / Rule34, the banned-tag checks, downloading the smallest usable picture,
 * captions, keeping the set encrypted, and training with kohya sd-scripts. This page only starts, watches (one long
 * poll at a time, light on a slow link), reviews and stops. Form choices and the user's own banned tags are saved in
 * the account's prefs (Supabase), never in localStorage. Pictures are downscaled previews, held in memory only, and
 * wait for a tap when Data saver is on. No native confirm/prompt: every question is asked in the page. */
window.__startLoraCreate = (ctx) => {
  const { esc, toast } = window.LMW;
  const BANNED_PAGE = "https://github.com/redcommand025/lmstudio-web/blob/main/banned-tags.txt";
  const DC = () => window.LMWDatasetCore;
  const S = { st: null, ver: -1, polling: false, pollGen: 0, err: "", review: null, ask: null, browse: null, ckpts: null, banned: null, bannedErr: "", imgs: new Map(), loading: false, adv: false, act: null, starting: false };
  const SN = { e621: "e621", rule34: "Rule34", gelbooru: "Gelbooru", deviantart: "DeviantArt", local: "Local folder" };
  const SRC_BADGE = { e: "e621", r: "R34", g: "Gel", d: "DA", l: "Local" };
  const ONLINE_SRCS = ["e621", "rule34", "gelbooru", "deviantart"];
  const prefs = () => (ctx.prefs().loraCreate ||= { form: {}, userBanned: [] });
  const form = () => (prefs().form ||= {});
  const save = () => ctx.savePrefs();
  const ldOn = () => !!window.LMWNet?.slow?.();
  const LD = (window.LMWLowData ||= { ok: new Set() });
  const api = (p, body, opts) => ctx.api("/create" + p, body, opts);
  const hdr = () => ({ Authorization: "Bearer " + window.LMW.helperToken(), ...(ctx.vsess() ? { "X-LMW-Vault": ctx.vsess() } : {}) });
  const fmtMB = (mb) => (mb >= 1000 ? (mb / 1000).toFixed(1) + " GB" : mb + " MB");
  const nfmt = (n) => Number(n || 0).toLocaleString();
  const STATE = { gathering: "Gathering images", review: "Ready to review", ready: "Ready to train", training: "Training", done: "Done", paused: "Paused", error: "Didn't finish", cancelled: "Cancelled" };
  const PHASE = { waiting: "the site is slow or limiting downloads, waiting a moment…", searching: "searching the sites…", downloading: "downloading pictures…", captioning: "writing captions…", freeing: "freeing the GPU (unloading LM Studio and ComfyUI)…", decrypting: "unlocking the pictures into a temporary folder…", checking: "checking the trainer's Python packages…", repairing: "repairing the trainer's Python packages (not re-downloading PyTorch unless it is broken)…", starting: "starting the trainer…", training: "", saving: "adding it to your library…", wiping: "wiping the temporary folder…" };

  // ---------- data ----------
  async function core() {
    if (DC()) return DC();
    const u = window.__LMW_ASSET ? window.__LMW_ASSET("agent-server/dataset-core.js") : "agent-server/dataset-core.js";
    window.LMWDatasetCore = await import(new URL(u, document.baseURI).href);
    return DC();
  }
  async function refresh() {
    try { const r = await api("/"); S.st = r; S.ver = r.ver; S.err = ""; } catch (e) { S.err = e.status === 404 || e.message === "old" ? "old" : e.message; }
    ctx.repaint();
  }
  // One long poll at a time while the tab (or Review) is open: the helper answers when something changes.
  async function poll() {
    if (S.polling) return; S.polling = true; const gen = ++S.pollGen;
    try {
      while (gen === S.pollGen && ctx.isOpen() && (ctx.tab() === "create")) {
        try {
          const r = await api(`/?since=${S.ver}&wait=20000`, null, { timeout: 50000 });
          if (gen !== S.pollGen) break;
          const changed = r.ver !== S.ver; S.st = r; S.ver = r.ver; S.err = "";
          if (changed) { if (S.review && !S.review.loading) syncReviewJob(); paintSoft(); }
        } catch (e) { S.err = e.status === 404 || e.message === "old" ? "old" : e.message; paintSoft(); await new Promise((r) => setTimeout(r, 5000)); }
      }
    } finally { if (gen === S.pollGen) S.polling = false; }
  }
  function stopPoll() { S.pollGen++; S.polling = false; }
  // Repaint only the Create pane (fields typed into stay: lorapage keeps them across paints).
  function paintSoft() { if (ctx.tab() === "create") ctx.repaint(); }
  async function loadCkpts() {
    try { const r = await api("/ckpts"); S.ckpts = r.ckpts || []; } catch { S.ckpts = []; }
    const f = form();
    if (!f.ckpt) { const cur = ctx.ckptName(); const m = S.ckpts.find((c) => c.name === cur || c.name.endsWith("/" + cur)); f.ckpt = m ? m.name : S.ckpts[0]?.name || ""; }
    ctx.repaint();
  }
  async function loadBanned() {
    // The locked list comes from banned-tags.txt (the same file the helper enforces), served with the site.
    try {
      const r = await fetch(new URL("banned-tags.txt", document.baseURI).href, { cache: "no-cache" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      S.banned = (await core()).parseBannedText(await r.text());
    } catch (e) {
      try { const h = await api("/banned"); S.banned = { groups: h.groups || [], tags: h.locked || [] }; } catch { S.bannedErr = "Couldn't load the banned-tags list (" + e.message + ")."; }
    }
    ctx.repaint();
  }

  // ---------- form ----------
  const curCkpt = () => (S.ckpts || []).find((c) => c.name === form().ckpt) || null;
  const baseOf = () => curCkpt()?.base || ctx.baseFromName(form().ckpt || "") || "";
  function recSize() { return DC() ? DC().recommendedSize(baseOf()) : 1024; }
  function sizeNow() { const s = Number(form().size); return DC()?.SIZES.includes(s) ? s : recSize(); }
  function recSettings() { return DC() ? DC().recommendSettings(baseOf(), Number(form().count) || 150, sizeNow()) : null; }
  const val = (k) => ctx.root()?.querySelector(`[data-lk="lc-${k}"]`);
  function readForm() {
    const f = form();
    for (const k of ["tags", "tags-e621", "tags-rule34", "tags-gelbooru", "tags-deviantart", "localDir", "trigger", "exclude", "count", "minScore", "order", "ckpt", "size"]) { const el = val(k); if (el) f[k] = el.value; }
    for (const k of ["e621", "rule34", "gelbooru", "deviantart", "local", "localRecursive", "review"]) { const el = val(k); if (el) f[k] = el.checked; }
    const adv = {};
    for (const el of ctx.root()?.querySelectorAll("[data-lk^='lc-adv-']") || []) { const k = el.dataset.lk.slice(7); if (el.type === "checkbox") adv[k] = el.checked; else if (el.value !== "") adv[k] = el.tagName === "SELECT" ? el.value : Number(el.value); }
    f.advanced = adv;
    return f;
  }

  // ---------- status box (1.7.26) ----------
  // One line at the top of Create LoRA saying, in plain words, what the PC is doing. Something the user just started (and its
  // error) wins over what the poll says for a while, so a poll answer can't wipe "Starting gather…" or a fresh error.
  // It is updated in place (paintStatus), so it shows up at once even while the rest of the page waits to repaint.
  const ACT_MS = { busy: 120000, error: 45000, ok: 5000 };
  function setAct(kind, text) { S.act = kind ? { kind, text, at: Date.now() } : null; paintStatus(); }
  function pctOf(a, b) { return b ? Math.max(0, Math.min(100, Math.round((a / b) * 100))) : 0; }
  function etaText(s) { return s == null ? "" : s < 60 ? " · under a minute left" : ` · about ${s >= 3600 ? Math.floor(s / 3600) + " h " : ""}${Math.round((s % 3600) / 60)} min left`; }
  function statusInfo() {
    const a = S.act;
    if (a && Date.now() - a.at < (ACT_MS[a.kind] || 5000)) return a;
    if (a) S.act = null;
    if (S.err === "old") return { kind: "error", text: "The helper on your PC is too old for Create LoRA. Restart it with the command below." };
    if (S.err) return { kind: "error", text: `Can't reach the helper on your PC (${S.err}). Trying again…` };
    if (!S.st) return { kind: "busy", text: "Connecting to the helper on your PC…" };
    const st = S.st, jobs = st.jobs || [], ins = st.install, t = st.trainer || {};
    if (ins?.state === "needs-python") return { kind: "warn", text: "Waiting for your answer: the trainer needs Python (see the question below)." };
    if (ins?.state === "running") {
      if (ins.phase === "python") { const pr = ins.progress || {}; return { kind: "busy", text: `Setting up Python for the trainer: ${pr.label || "checking"}${pr.stage === "download" && pr.pct != null ? ` (${pr.pct}%)` : ""}…` }; }
      return { kind: "busy", text: ins.kind === "repair" ? "Repairing the trainer's Python packages…" : `Installing the trainer: step ${ins.step || 1} of 6…` };
    }
    const tr = jobs.find((j) => j.state === "training");
    if (tr) {
      const pr = tr.progress;
      if (pr && pr.step && pr.total) return { kind: "busy", text: `Training: step ${nfmt(pr.step)} of ${nfmt(pr.total)} (${pctOf(pr.step, pr.total)}%)${etaText(pr.eta)}${pr.loss != null ? ` · loss ${Number(pr.loss).toFixed(3)}` : ""}` };
      const pre = { freeing: "Getting ready to train: freeing the GPU…", decrypting: "Getting ready to train: unlocking the pictures…", checking: "Pre-train check: testing the trainer's Python packages…", repairing: "Pre-train check: repairing the trainer's Python packages…", captioning: "Getting ready to train: writing captions…", starting: "Starting the trainer…", saving: "Training finished: adding the LoRA to your library…", wiping: "Training finished: wiping the temporary folder…" };
      return { kind: "busy", text: pre[tr.phase] || "Training: starting…" };
    }
    const g = jobs.find((j) => j.state === "gathering");
    if (g) {
      const c = g.counts || {};
      const pages = g.scan ? Object.entries(g.scan).map(([k, v]) => k === "local" ? `Local folder${v.done ? " (done)" : ""}` : `${SN[k] || k} page ${nfmt(v.pages || 0)}${v.done ? " (done)" : ""}`).join(", ") : "";
      const what = g.phase === "waiting" ? "waiting: the site is limiting requests" : g.phase === "searching" ? "searching" : g.phase === "captioning" ? "writing captions" : "downloading";
      return { kind: "busy", text: `Gathering (${what}): ${nfmt(g.total)} of ${nfmt(g.target)} pictures kept · ${nfmt(c.checked || 0)} posts checked${pages ? " · " + pages : ""}` };
    }
    const last = jobs[0];
    if (last && (last.state === "review" || last.state === "ready")) return { kind: "ok", text: `Ready to review: ${nfmt(last.kept)} pictures. Tap Review on the dataset below, or Train.` };
    if (last && last.state === "paused") return { kind: "warn", text: `Paused with ${nfmt(last.total)} pictures${last.error ? ": " + last.error : ""}. Press Resume to carry on.` };
    if (last && last.state === "error") return { kind: "error", text: `Didn't finish: ${last.error || "see the dataset below"}` };
    if (last && last.state === "done" && Date.now() - (last.createdAt || 0) < 86400000) return { kind: "ok", text: `Done: ${last.result?.file ? "added " + last.result.file + " to your library" : "the LoRA is in your library"}. Ready for a new one.` };
    if (t.found === false) return { kind: "idle", text: "Ready to gather pictures. The trainer isn't installed yet: install it below before training." };
    return { kind: "idle", text: t.found ? "Ready. The trainer is installed: fill in the form and press Gather pictures." : "Ready." };
  }
  function statusHtml() {
    const s = statusInfo();
    return `<div class="lc-status k-${s.kind}" id="lc-status" role="status" aria-live="polite"><span class="lc-st-dot" aria-hidden="true"></span><span class="lc-st-t">${esc(s.text)}</span></div>`;
  }
  function paintStatus() {
    const el = ctx.root()?.querySelector("#lc-status"); if (!el) return;
    const s = statusInfo(), cls = "lc-status k-" + s.kind;
    if (el.className !== cls) el.className = cls;
    const t = el.querySelector(".lc-st-t"); if (t && t.textContent !== s.text) t.textContent = s.text;
  }
  function showStatus() {
    const el = ctx.root()?.querySelector("#lc-status"); if (!el) return;
    const r = el.getBoundingClientRect(), vh = window.visualViewport?.height || window.innerHeight;
    if (r.top < 0 || r.bottom > vh) try { el.scrollIntoView({ block: "nearest" }); } catch {}
  }

  // ---------- HTML ----------
  function html() {
    if (!DC()) { core().then(() => ctx.repaint()).catch((e) => { S.err = e.message; ctx.repaint(); }); }
    if (!S.st && !S.err) { refresh(); return `<div class="lc">${statusHtml()}<div class="lp-empty"><p class="muted">Loading Create LoRA…</p></div></div>`; }
    if (S.err === "old") return `<div class="lc">${statusHtml()}<div class="lp-empty"><p>Create LoRA needs helper <b>1.7.14</b> or newer. Restart the helper on your PC with <code>npx --yes github:redcommand025/lmstudio-web --sillytavern</code>.</p></div></div>`;
    if (!S.polling) setTimeout(poll, 0);
    if (S.ckpts === null) { S.ckpts = []; loadCkpts(); }
    if (S.review) return reviewHtml();
    const st = S.st || {};
    return `<div class="lc">${statusHtml()}${S.err ? `<p class="lp-warn bad">${esc(S.err)}</p>` : ""}${pyAskHtml()}${askHtml()}
      ${(st.jobs || []).length ? `<div class="cf-sec lc-jobs"><div class="cf-sec-h">Your datasets</div>${st.jobs.map(jobHtml).join("")}</div>` : ""}
      ${formHtml()}
      ${sitesHtml()}
      ${trainerHtml()}
      <p class="muted small lc-foot">🔒 Pictures are encrypted on the PC${st.vault?.active ? " with your image vault's key" : " (image protection is off, so a key only this Windows account can open is used; turn on image protection with a password for full privacy)"}. Training unlocks them into a temporary folder that is wiped afterwards. Posts with a <a href="#" data-l="tab" data-t="settings">banned tag</a> are never downloaded.</p>
    </div>`;
  }
  function jobHtml(j) {
    const r = j.req || {};
    const own = r.siteTags && typeof r.siteTags === "object" ? Object.entries(r.siteTags).filter(([, v]) => Array.isArray(v) && v.length) : [];
    const what = [(r.tags || []).length ? (r.tags || []).join(" ") : "", ...own.map(([k, v]) => `${SN[k] || k}: ${v.join(" ")}`), r.localDir ? `Local folder` : ""].filter(Boolean).join(" · ");
    const title = j.locked ? (j.opening ? "⏳ Opening dataset…" : "🔒 Locked dataset") : `${esc(what)} <span class="muted">→ “${esc(r.trigger || "")}”</span>`;
    const searched = j.queries && Object.keys(j.queries).length ? `<details class="small lc-q"><summary class="muted">Search used</summary>${Object.entries(j.queries).map(([k, q]) => `<div><b>${esc(SN[k] || k)}</b>: <code>${esc(q)}</code></div>`).join("")}</details>` : "";
    const pr = j.progress;
    const full = (j.total || 0) - (j.small || 0), smOut = (j.small || 0) - (j.smallAdded || 0);
    const pct = j.state === "gathering" ? Math.min(100, Math.round((full / Math.max(1, j.target)) * 100)) : pr && pr.total ? Math.round((pr.step / pr.total) * 100) : 0;
    const eta = pr?.eta == null ? "" : pr.eta < 60 ? " · under a minute left" : ` · about ${pr.eta >= 3600 ? Math.floor(pr.eta / 3600) + " h " : ""}${Math.round((pr.eta % 3600) / 60)} min left`;
    const c = j.counts || {};
    const skipped = [c.banned ? `${nfmt(c.banned)} banned` : "", c.excluded ? `${nfmt(c.excluded)} excluded` : "", c.dup ? `${nfmt(c.dup)} duplicates` : "", c.lowScore ? `${nfmt(c.lowScore)} score too low` : "", c.small ? `${nfmt(c.small)} too small` : "", c.animated ? `${nfmt(c.animated)} animated` : "", c.failed ? `${nfmt(c.failed)} failed${c.failWhy ? " (" + Object.entries(c.failWhy).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${esc(k)} ×${nfmt(n)}`).join(", ") + ")" : ""}` : ""].filter(Boolean).join(" · ");
    const siteErr = ["e621Error", "rule34Error", "gelbooruError", "deviantartError", "localError"].filter((k) => c[k]).map((k) => `<p class="lp-warn small">${SN[k.replace(/Error$/, "")] || k}: ${esc(c[k])}</p>`).join("");
    let line = "";
    if (j.state === "gathering") line = `${nfmt(full)} of ${nfmt(j.target)} pictures${j.small ? ` (+${nfmt(j.small)} smaller, for Review)` : ""} · ${esc(PHASE[j.phase] || "")}`;
    else if (j.state === "training") line = j.phase === "training" || (pr && pr.step) ? `Step ${nfmt(pr.step)} of ${nfmt(pr.total)}${pr.loss != null ? ` · loss ${Number(pr.loss).toFixed(3)}` : ""}${eta}` : esc(PHASE[j.phase] || "starting…");
    else if (j.state === "done") line = `Added to your library as <b>${esc(j.result?.file || "")}</b>. Trigger word: <code>${esc(j.result?.trigger || r.trigger || "")}</code>`;
    else line = `${nfmt(j.kept)} pictures to train on${j.total - j.kept - smOut > 0 ? ` (${nfmt(j.total - j.kept - smOut)} left out)` : ""}${j.small ? ` · ${nfmt(j.small)} too small (${nfmt(j.smallAdded || 0)} added)` : ""}`;
    const scan = j.state === "gathering" && j.scan ? Object.entries(j.scan).map(([k, v]) => `${k === "e621" ? "e621" : "Rule34"} page ${nfmt(v.pages || 0)}${v.done ? " (done)" : ""}`).join(" · ") + ` · ${nfmt(c.checked || 0)} posts checked` : "";
    const b = [];
    if (j.state === "gathering" || j.state === "training") b.push(`<button type="button" class="btn sm danger" data-lc="stop" data-j="${j.id}">Stop</button>`);
    if (j.state === "paused") b.push(`<button type="button" class="btn sm primary" data-lc="resume" data-j="${j.id}">Resume</button>`);
    if (["review", "ready", "paused", "done", "error"].includes(j.state) && j.total) b.push(`<button type="button" class="btn sm" data-lc="review" data-j="${j.id}">Review ${nfmt(j.total)}</button>`);
    if (["review", "ready", "error"].includes(j.state) && j.kept) b.push(`<button type="button" class="btn sm primary" data-lc="train" data-j="${j.id}">${j.error ? "Train again" : "Train"}</button>`);
    if (j.state === "done") b.push(`<button type="button" class="btn sm primary" data-lc="showlib" data-f="${esc(j.result?.file || "")}">Show in library</button>`, `<button type="button" class="btn sm" data-lc="train" data-j="${j.id}">Train again</button>`);
    if (!["gathering", "training"].includes(j.state)) b.push(`<button type="button" class="btn sm danger" data-lc="del" data-j="${j.id}">Delete</button>`);
    const fix = j.fix === "r34" || j.fix === "e621" ? `<button type="button" class="btn sm" data-lc="gosites">Add the API key</button>` : j.fix === "trainer" ? `<button type="button" class="btn sm" data-lc="gotrainer">Install trainer</button>` : j.fix === "repair" ? `<button type="button" class="btn sm primary" data-lc="repair">Repair trainer</button>` : j.fix === "dir" ? `<button type="button" class="btn sm" data-l="tab" data-t="settings">Set the loras folder</button>` : "";
    return `<div class="lc-job" data-state="${esc(j.state)}" data-j="${j.id}" data-key="job-${j.id}">
      <div class="lc-job-h"><span class="lc-badge s-${esc(j.state)}">${esc(STATE[j.state] || j.state)}</span><span class="lc-job-t">${title}</span></div>
      ${j.state === "gathering" || j.state === "training" ? `<div class="lc-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div>` : ""}
      <p class="small lc-line">${line}</p>
      ${scan ? `<p class="muted small lc-scan">${scan}</p>` : ""}
      ${skipped ? `<p class="muted small">Skipped: ${skipped}</p>` : ""}${siteErr}${searched}
      ${j.note && j.state !== "gathering" ? `<p class="muted small">${esc(j.note)}</p>` : ""}
      ${j.error && j.state !== "done" ? `<p class="lp-warn ${j.state === "paused" ? "" : "bad"} small">${esc(j.error)}</p>` : ""}
      ${j.hasLog && j.state !== "done" ? `<p class="small"><button type="button" class="btn sm" data-lc="tlog" data-j="${j.id}">${S.tlog?.[j.id] ? "Hide trainer log" : "Show trainer log"}</button></p>${S.tlog?.[j.id] ? `<pre class="small lc-tlog">${esc(S.tlog[j.id].join("\n"))}</pre>` : ""}` : ""}
      ${j.hasSample && (j.state === "training" || j.state === "done") ? `<div class="lc-sample">${imgBox(j.id, "sample", 320, "Sample from training")}</div>` : ""}
      <div class="lp-d-row">${fix}${b.join("")}</div>
    </div>`;
  }
  function formHtml() {
    const f = form(); const D = DC();
    const st = S.st || {};
    const base = baseOf(), rec = recSize(), size = sizeNow();
    const sizes = (D?.SIZES || [512, 768, 1024]).map((s) => `<option value="${s}" ${s === size ? "selected" : ""}>${s} px${s === rec ? " ★ recommended" : ""}</option>`).join("");
    const orders = Object.entries(D?.GRAB_ORDERS || { score: "Highest score first" }).map(([k, n]) => `<option value="${k}" ${(f.order || "score") === k ? "selected" : ""}>${esc(n)}</option>`).join("");
    const ck = (S.ckpts || []).map((c) => `<option value="${esc(c.name)}" ${c.name === f.ckpt ? "selected" : ""}>${esc(c.name.replace(/\.safetensors$/i, ""))}${c.base ? ` (${esc(c.base)})` : ""}</option>`).join("");
    const trainOk = D ? D.trainable(base) : true;
    const busy = (st.jobs || []).some((j) => ["gathering", "training"].includes(j.state));
    const hasOnline = f.e621 !== false || f.rule34 !== false || !!f.gelbooru || !!f.deviantart;
    return `<div class="cf-sec lc-form"><div class="cf-sec-h">New LoRA</div>
      <div class="lc-f"><span>Sources</span><div class="lc-row">
        <label class="lc-chk"><input type="checkbox" data-lk="lc-e621" ${f.e621 !== false ? "checked" : ""}/> e621</label>
        <label class="lc-chk"><input type="checkbox" data-lk="lc-rule34" ${f.rule34 !== false ? "checked" : ""}/> Rule34</label>
        <label class="lc-chk"><input type="checkbox" data-lk="lc-gelbooru" ${f.gelbooru ? "checked" : ""}/> Gelbooru</label>
        <label class="lc-chk"><input type="checkbox" data-lk="lc-deviantart" ${f.deviantart ? "checked" : ""}/> DeviantArt</label>
        <label class="lc-chk"><input type="checkbox" data-lk="lc-local" ${f.local ? "checked" : ""}/> Local folder</label>
      </div>
      ${(f.rule34 !== false && st.sites && !st.sites.r34) ? `<a href="#" class="small" data-lc="gosites">Rule34 needs an API key</a>` : ""}
      ${(f.gelbooru && st.sites && !st.sites.gelbooru) ? `<a href="#" class="small" data-lc="gosites">Gelbooru needs an API key</a>` : ""}
      ${f.deviantart ? `<small class="muted">DeviantArt uses its public RSS feed. Photography, cosplay, stock, and real-people items are automatically filtered out.</small>` : ""}
      </div>
      ${f.local ? localFolderHtml() : ""}
      ${hasOnline ? `<label class="lc-f"><span>Tags to learn</span><input type="text" data-lk="lc-tags" placeholder="e.g. character_name or a style tag" value="${esc(f.tags || "")}" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="done" aria-autocomplete="list"/><small class="muted">Searched on every online site you tick. Suggestions show how many posts each booru has. <code>-tag</code> leaves a tag out, <code>~a ~b</code> means either one.</small></label>` : ""}
      <label class="lc-f"><span>Trigger word</span><input type="text" data-lk="lc-trigger" placeholder="the word you'll type in prompts" value="${esc(f.trigger || "")}" autocomplete="off" autocapitalize="off" spellcheck="false"/></label>
      ${siteTagsHtml()}
      <div class="lc-2">
        <label class="lc-f"><span>How many pictures</span><input type="number" inputmode="numeric" min="10" max="1000" step="10" data-lk="lc-count" value="${esc(f.count || 150)}"/></label>
        ${hasOnline ? `<label class="lc-f"><span>Score higher than</span><input type="number" inputmode="numeric" min="0" step="10" data-lk="lc-minScore" value="${esc(f.minScore ?? 0)}"/>${Number(f.minScore) >= 300 ? `<small class="lp-warn">That's a high score: most tags have only a handful of posts above it. 0–100 is typical.</small>` : ""}</label>` : `<div></div>`}
      </div>
      <p class="muted small">100–300 pictures is the sweet spot: fewer than about 50 and the LoRA learns poorly, more than 300 mostly adds gathering and training time.${hasOnline ? " A higher score keeps only popular posts (usually better pictures), but finds fewer." : ""}</p>
      ${hasOnline ? `<label class="lc-f"><span>Grab order</span><select data-lk="lc-order">${orders}</select></label>
      ${(f.order === "favs") ? `<p class="muted small">Rule34, Gelbooru, and DeviantArt have no favourites count, so their posts come highest score / most popular first.</p>` : ""}` : ""}
      <label class="lc-f"><span>Leave out tags</span><input type="text" data-lk="lc-exclude" placeholder="space-separated, e.g. comic text" value="${esc(f.exclude || "")}" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="done" aria-autocomplete="list"/></label>
      <label class="lc-f"><span>Train for checkpoint</span><select data-lk="lc-ckpt">${ck || `<option value="">${S.ckpts === null || (S.ckpts && !S.ckpts.length) ? "No checkpoints found in models/checkpoints" : ""}</option>`}</select></label>
      ${f.ckpt && !base ? `<p class="lp-warn small">Couldn't tell which base model this checkpoint is (SD 1.5 or SDXL). Training needs one of those.</p>` : ""}
      ${base ? `<p class="muted small">${trainOk ? `Base model: <b>${esc(base)}</b>.` : `<span class="lp-warn bad">${esc(base)} checkpoints can't be trained here yet; pick an SD 1.5 or SDXL / Pony / Illustrious one.</span>`}</p>` : ""}
      <label class="lc-f"><span>Training size</span><select data-lk="lc-size">${sizes}</select></label>
      <p class="muted small">The PC downloads the smallest copy of each picture that's still big enough for this size (for 512, a 480×640 copy is used instead of the original), so it saves data. Pictures too small are skipped; videos and GIFs always are.</p>
      <label class="lc-chk"><input type="checkbox" data-lk="lc-review" ${f.review !== false ? "checked" : ""}/> Let me review the pictures and captions before training</label>
      ${advHtml()}
      <div class="lp-d-row"><button type="button" class="btn primary${busy || S.starting ? " is-off" : ""}" data-lc="start" ${busy || S.starting ? 'aria-disabled="true"' : ""} ${S.starting ? 'aria-busy="true"' : ""}>${S.starting ? "Starting…" : f.review !== false ? "Gather pictures" : "Gather and train"}</button>${busy ? `<span class="muted small">One job at a time: wait for the one above, or stop it.</span>` : ""}</div>
    </div>`;
  }
  function localFolderHtml() {
    const f = form(), b = S.browse;
    return `<div class="lc-local">
      <label class="lc-f"><span>Local folder on PC</span>
        <div class="cf-inline lp-addrow"><input type="text" data-lk="lc-localDir" placeholder="e.g. C:\\Pictures\\dataset or /home/user/dataset" value="${esc(f.localDir || "")}" autocomplete="off" autocapitalize="off" spellcheck="false"/><button type="button" class="btn sm" data-lc="localbrowse">${b ? "Hide" : "Browse…"}</button></div>
        <small class="muted">Read-only: originals are never modified. Imports PNG, JPG, and WebP (≥ 256 px shortest side) plus optional matching <code>.txt</code> caption files, encrypted directly into your dataset.</small>
      </label>
      <label class="lc-chk"><input type="checkbox" data-lk="lc-localRecursive" ${f.localRecursive ? "checked" : ""}/> Include subfolders</label>
      ${b ? `<div class="lc-browse">
        ${b.loading ? `<p class="muted small">Listing folders on the PC…</p>` : b.err ? `<p class="lp-warn small">${esc(b.err)}</p>` : `
          <div class="lc-browse-h"><code class="small">${esc(b.path)}</code><span class="muted small">${nfmt(b.imageCount)} image${b.imageCount === 1 ? "" : "s"} here</span></div>
          <div class="lp-d-row">${b.parent ? `<button type="button" class="btn sm" data-lc="localnav" data-p="${esc(b.parent)}">↑ Up</button>` : ""}<button type="button" class="btn sm primary" data-lc="localpick" data-p="${esc(b.path)}">Use this folder</button></div>
          ${b.dirs?.length ? `<div class="lc-browse-list">${b.dirs.map((d) => `<button type="button" class="lc-browse-d" data-lc="localnav" data-p="${esc(d.path)}">📁 ${esc(d.name)}</button>`).join("")}</div>` : `<p class="muted small">No subfolders.</p>`}
        `}
      </div>` : ""}
    </div>`;
  }
  // 1.7.23+: each ticked online site can get its own tags. Shown when 2+ online sites are ticked.
  function siteTagsHtml() {
    const f = form();
    const ticked = [f.e621 !== false && "e621", f.rule34 !== false && "rule34", f.gelbooru && "gelbooru", f.deviantart && "deviantart"].filter(Boolean);
    if (ticked.length < 2) return "";
    const any = ticked.some((k) => String(f["tags-" + k] || "").trim());
    const box = (k) => `<label class="lc-f"><span>${SN[k]} tags</span><input type="text" data-lk="lc-tags-${k}" placeholder="blank = the tags above" value="${esc(f["tags-" + k] || "")}" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="done" aria-autocomplete="list"/></label>`;
    return `<details class="lc-adv lc-sitetags" ${S.siteOpen ?? any ? "open" : ""}><summary data-lc="sitetags">Different tags per site${any ? " <span class=\"lc-ac-p\">on</span>" : ""}</summary>
      <p class="muted small">A filled-in box is searched on that site <b>instead of</b> the tags above; a blank one uses them. Leave out tags apply to all.</p>
      <div class="lc-2">${ticked.map(box).join("")}</div>
    </details>`;
  }
  function advHtml() {
    const r = recSettings(); if (!r) return "";
    const a = form().advanced || {};
    const num = (k, label, step, hint = "") => `<label class="lc-f"><span>${label}</span><input type="number" step="${step}" data-lk="lc-adv-${k}" placeholder="${esc(r[k])}" value="${a[k] != null && a[k] !== "" ? esc(a[k]) : ""}"/>${hint ? `<small class="muted">${hint}</small>` : ""}</label>`;
    const chk = (k, label) => `<label class="lc-chk"><input type="checkbox" data-lk="lc-adv-${k}" ${(a[k] ?? r[k]) ? "checked" : ""}/> ${label}</label>`;
    const sel = (k, label, opts) => `<label class="lc-f"><span>${label}</span><select data-lk="lc-adv-${k}">${opts.map((o) => `<option value="${o}" ${(a[k] || r[k]) === o ? "selected" : ""}>${o}${o === r[k] ? " (recommended)" : ""}</option>`).join("")}</select></label>`;
    const n = Number(form().count) || 150;
    return `<details class="lc-adv" ${S.adv ? "open" : ""}><summary data-lc="adv">Advanced</summary>
      <p class="muted small">Empty boxes use the recommended value (shown faded), worked out from the checkpoint and how many pictures there are. About ${nfmt(r.steps)} training steps for ${nfmt(n)} pictures.</p>
      <div class="lc-2">${num("rank", "Rank (network dim)", 1)}${num("alpha", "Alpha", 1)}</div>
      <div class="lc-2">${num("unetLr", "Learning rate (UNet)", "0.00001")}${num("teLr", "Learning rate (text encoder)", "0.00001")}</div>
      <div class="lc-2">${num("epochs", "Epochs", 1)}${num("repeats", "Repeats per picture", 1)}</div>
      <div class="lc-2">${num("batch", "Batch size", 1, "Lower it if the GPU runs out of memory")}${num("noiseOffset", "Noise offset", "0.01")}</div>
      <div class="lc-2">${sel("optimizer", "Optimizer", ["AdamW8bit", "AdamW", "Prodigy", "Adafactor", "Lion"])}${sel("precision", "Precision", ["bf16", "fp16"])}</div>
      ${sel("scheduler", "LR schedule", ["cosine_with_restarts", "cosine", "constant", "constant_with_warmup", "linear"])}
      <div class="lc-2">${num("maxTags", "Most tags per caption", 1)}${num("nearAll", "Drop tags on this share of pictures", "0.05", "0.9 = tags on 90% of pictures are left to the trigger word")}</div>
      ${chk("unetOnly", "Train the UNet only (less memory)")}${chk("gradCheckpoint", "Gradient checkpointing (less memory, a bit slower)")}${chk("shuffle", "Shuffle caption tags (trigger word stays first)")}${chk("keepCopyright", "Keep series / copyright tags in captions")}${chk("flipAug", "Mirror pictures (more variety; off for asymmetric subjects)")}${chk("samples", "Make a sample picture during training")}
      <button type="button" class="btn sm" data-lc="advreset">Use recommended values</button>
    </details>`;
  }
  function sitesHtml() {
    const s = S.st?.sites || {};
    return `<div class="cf-sec lc-sites" id="lc-sites"><div class="cf-sec-h">Sites</div>
      <p class="small"><b>Rule34</b> ${s.r34 ? `<span class="lp-inst">✓ key saved${s.r34User ? ` (user ${esc(s.r34User)})` : ""}</span>` : `<span class="lp-warn">needs an API key</span>`}</p>
      <p class="muted small">Since August 2025 Rule34's API needs a key: on rule34.xxx open My Account → Options, find “API Access Credentials” (tick “Generate New Key?” and Save if it's empty), and copy the long key and the short user ID. They're stored on your PC only and never sent back to this page.</p>
      <div class="lc-2"><input type="password" data-lk="lc-r34key" autocomplete="off" placeholder="${s.r34 ? "•••••••• (saved)" : "API key"}"/><input type="text" inputmode="numeric" data-lk="lc-r34user" autocomplete="off" placeholder="User ID"/></div>
      <div class="lp-d-row"><button type="button" class="btn sm" data-lc="saver34">Save</button>${s.r34 ? `<button type="button" class="btn sm danger" data-lc="clearr34">Remove</button>` : ""}</div>
      <p class="small"><b>Gelbooru</b> ${s.gelbooru ? `<span class="lp-inst">✓ key saved${s.gelbooruUser ? ` (user ${esc(s.gelbooruUser)})` : ""}</span>` : `<span class="lp-warn">needs an API key</span>`}</p>
      <p class="muted small">Gelbooru's API requires an account key: on gelbooru.com open My Account → Options → “API Access Credentials” and copy the API key and user ID. Stored on your PC only and never sent back to this page.</p>
      <div class="lc-2"><input type="password" data-lk="lc-gelkey" autocomplete="off" placeholder="${s.gelbooru ? "•••••••• (saved)" : "API key"}"/><input type="text" inputmode="numeric" data-lk="lc-geluser" autocomplete="off" placeholder="User ID"/></div>
      <div class="lp-d-row"><button type="button" class="btn sm" data-lc="savegel">Save</button>${s.gelbooru ? `<button type="button" class="btn sm danger" data-lc="cleargel">Remove</button>` : ""}</div>
      <p class="small"><b>DeviantArt</b> <span class="muted">works without an account (public RSS; photography &amp; real people filtered out)</span></p>
      <p class="small"><b>e621</b> ${s.e621 ? `<span class="lp-inst">✓ signed in as ${esc(s.e621User)}</span>` : `<span class="muted">works without an account</span>`}</p>
      <p class="muted small">Optional: your e621 username and API key (e621 → Account → Manage API access) show posts that are hidden from guests and put your name in the helper's User-Agent, as e621 asks. The PC keeps to e621's rate limits.</p>
      <div class="lc-2"><input type="text" data-lk="lc-e6user" autocomplete="off" autocapitalize="off" placeholder="Username" value="${esc(s.e621User || "")}"/><input type="password" data-lk="lc-e6key" autocomplete="off" placeholder="${s.e621 ? "•••••••• (saved)" : "API key"}"/></div>
      <div class="lp-d-row"><button type="button" class="btn sm" data-lc="savee6">Save</button>${s.e621 ? `<button type="button" class="btn sm danger" data-lc="cleare6">Remove</button>` : ""}</div>
    </div>`;
  }
  function trainerHtml() {
    const t = S.st?.trainer || {}, ins = S.st?.install;
    if (t.found) {
      const mine = t.how === "installed by the helper", busy = ins?.state === "running";
      return `<div class="cf-sec lc-trainer" id="lc-trainer"><div class="cf-sec-h">Trainer</div><p class="small">✓ kohya sd-scripts found <span class="muted">(${esc(t.how || "")}): <code>${esc(t.dir)}</code>${t.python ? ` · Python: <code>${esc(t.python)}</code>${t.pythonFrom === "PATH" ? " (from PATH – no venv found beside it)" : ""}` : ""}${S.st?.helper ? ` · helper ${esc(S.st.helper)}` : ""}</span></p>
      ${ins && ins.kind === "repair" ? installHtml(ins) : ""}
      ${mine ? `<div class="lp-d-row"><button type="button" class="btn sm" data-lc="repair" ${busy ? "disabled" : ""}>${busy && ins.kind === "repair" ? "Repairing…" : "Repair trainer"}</button><span class="muted small">Fixes “Could not import module…” style crashes in place; it only re-downloads PyTorch if that is what's broken.</span></div>` : ""}</div>`;
    }
    const p = t.install || {};
    const running = ins?.state === "running" || ins?.state === "needs-python";
    return `<div class="cf-sec lc-trainer" id="lc-trainer"><div class="cf-sec-h">Trainer${S.st?.helper ? ` <span class="muted small">(helper ${esc(S.st.helper)})</span>` : ""}</div>
      <p class="small">${t.found === false ? `<span class="lp-warn">No LoRA trainer found on the PC.</span>` : ""} Create LoRA trains with <b>kohya sd-scripts</b>. If you already use kohya_ss, set its folder below; otherwise the helper can install it once into <code>${esc(p.dir || "~/.lmstudio-agent/trainer")}</code>.${t.aiToolkit ? ` (ai-toolkit was found at <code>${esc(t.aiToolkit)}</code>, but Create LoRA uses sd-scripts.)` : ""}</p>
      ${pyLineHtml()}
      ${p.steps ? `<details class="lc-plan" open><summary>What the install downloads (about ${fmtMB(p.downloadMB)}, ${fmtMB(p.diskMB)} on disk)</summary><ol class="small">${p.steps.map((s) => `<li>${esc(s.what)}${s.mb ? ` <span class="muted">· ${fmtMB(s.mb)}</span>` : ""}</li>`).join("")}</ol><p class="muted small">Needs: ${(p.needs || []).map(esc).join("; ")}.</p></details>` : ""}
      ${installHtml(ins)}
      <div class="lp-d-row"><button type="button" class="btn sm primary" data-lc="install" ${running ? "disabled" : ""}>${running ? "Installing…" : "Install trainer"}</button></div>
      <div class="lc-2"><input type="text" data-lk="lc-tdir" placeholder="sd-scripts folder, e.g. C:\\kohya_ss\\sd-scripts"/><input type="text" data-lk="lc-tpy" placeholder="python.exe in its venv (optional)"/></div>
      <div class="lp-d-row"><button type="button" class="btn sm" data-lc="settrainer">Use this folder</button></div>
    </div>`;
  }
  // Python (helper 1.7.16): a line in the Trainer box, the install status, and the in-page question when Python is missing / not usable.
  function pyLineHtml() {
    const y = S.st?.python; if (!y || S.st?.install) return "";
    if (y.ok) return `<p class="small lc-py">✓ Python ${esc(y.version)} is ready <span class="muted">(<code>${esc(y.path)}</code>)</span></p>`;
    const why = y.problem === "stub" ? "“python” is only the Microsoft Store shortcut" : y.problem === "unsuitable" ? `Python ${esc(y.existing?.version || "")} is on PATH, but 3.10 or 3.11 is needed` : "Python isn't on PATH";
    return `<p class="small lc-py"><span class="lp-warn">${why}.</span> ${y.canAuto ? "When you press Install, I'll ask whether to set it up for you." : "Install Python 3.10 or 3.11, then press Install."}</p>`;
  }
  function installHtml(ins) {
    if (!ins) return "";
    const pl = ins.plan, log = (ins.log || []).length ? `<pre class="small">${esc(ins.log.slice(-6).join("\n"))}</pre>` : "";
    let head = "";
    if (ins.state === "needs-python") head = `<span class="lp-warn">Waiting for your answer: Python is needed (see the question above).</span>`;
    else if (ins.state === "running" && ins.phase === "python") { const pr = ins.progress || {}; head = `Setting up Python… ${esc(pr.label || "checking")}${pr.stage === "download" ? `<span class="lc-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pr.pct || 0}"><i style="width:${pr.pct || 0}%"></i></span>` : ""}${ins.canCancel ? ` <button type="button" class="btn sm" data-lc="pycancel">Cancel</button>` : ""}`; }
    else if (ins.state === "running") head = ins.kind === "repair" ? `Checking / repairing the trainer…` : `Installing… step ${ins.step} of 6`;
    else if (ins.state === "done") head = ins.kind === "repair" ? "✓ Trainer checked: its Python packages import fine." : `✓ Installed${ins.python ? ` <span class="muted">(Python ${esc(ins.python.version)}: <code>${esc(ins.python.path)}</code>)</span>` : ""}`;
    else if (ins.state === "declined" || ins.state === "cancelled") head = `<b>${ins.state === "cancelled" ? "Cancelled." : "OK, nothing was installed."}</b> ${pl ? esc(pl.message) : ""}${pl?.manual?.length ? `<ol class="small lc-manual">${pl.manual.map((m) => `<li>${esc(m)}</li>`).join("")}</ol>` : ""}`;
    else head = `<span class="lp-warn bad">${esc(ins.error || "The install failed.")}</span>`;
    return `<div class="lc-log"><p class="small">${head}</p>${log}</div>`;
  }
  function pyAskHtml() {
    const ins = S.st?.install, p = ins?.plan;
    if (!ins || ins.state !== "needs-python" || !p) { if (S.pyShown) { S.pyShown = false; scrollTo("lc-trainer"); } return ""; } // answered: take the reader to the progress / result
    if (!S.pyShown) { S.pyShown = true; setTimeout(() => { const r = ctx.root(); r?.querySelector("#lc-pyask")?.scrollIntoView({ block: "center" }); r?.querySelector('[data-lc="pyyes"]')?.focus(); }, 60); }
    return `<div class="lp-ask lc-ask lc-pyask" id="lc-pyask" role="alertdialog" aria-label="Python is needed"><p><b>Python is needed for the trainer</b></p><p class="small">${esc(p.message)}</p><p class="small">${esc(p.offer)}</p><div class="lp-d-row"><button type="button" class="btn sm primary" data-lc="pyyes">Yes, set it up for me</button><button type="button" class="btn sm" data-lc="pyno">No, I'll do it myself</button></div></div>`;
  }
  function askHtml() {
    const a = S.ask; if (!a) return "";
    return `<div class="lp-ask lc-ask" role="alertdialog" aria-label="${esc(a.title)}"><p><b>${esc(a.title)}</b></p>${a.body ? `<p class="small">${a.body}</p>` : ""}<div class="lp-d-row"><button type="button" class="btn sm ${a.danger ? "danger" : "primary"}" data-lc="askyes">${esc(a.yes)}</button><button type="button" class="btn sm" data-lc="askno">Cancel</button></div></div>`;
  }

  // ---------- pictures: memory-only blob URLs, downscaled, tap-to-load with Data saver ----------
  const imgKey = (j, n) => "lc:" + j + ":" + n;
  function imgBox(j, n, w, alt = "") {
    const k = imgKey(j, n);
    const have = S.imgs.get(k + ":" + w);
    if (typeof have === "string") return `<span class="lc-img" data-lci="${esc(j)}|${esc(n)}|${w}"><img src="${have}" alt="${esc(alt)}" loading="lazy" decoding="async"/></span>`;
    if (ldOn() && !LD.ok.has(k)) return `<span class="lc-img ld-held" data-lci="${esc(j)}|${esc(n)}|${w}"><span class="ld-ph"><button type="button" class="ld-btn" data-lc="ldone" data-k="${esc(k)}">Load</button></span></span>`;
    return `<span class="lc-img" data-lci="${esc(j)}|${esc(n)}|${w}" data-want="1"><span class="lp-ph">…</span></span>`;
  }
  async function fillImgs(root) {
    for (const box of root.querySelectorAll(".lc-img[data-want]")) {
      const [j, n, w] = box.dataset.lci.split("|"); box.removeAttribute("data-want");
      const key = imgKey(j, n) + ":" + w;
      if (S.imgs.has(key)) { const u = await S.imgs.get(key); if (box.isConnected && typeof u === "string") box.innerHTML = `<img src="${u}" alt="" loading="lazy" decoding="async"/>`; continue; }
      const p = (async () => {
        const r = await fetch(`${ctx.base()}/api/loras/create/jobs/${j}/img/${n}?w=${w}`, { headers: hdr() });
        if (r.status === 423) return "locked";
        if (!r.ok) return null;
        return URL.createObjectURL(await r.blob());
      })().catch(() => null);
      S.imgs.set(key, p);
      const u = await p; S.imgs.set(key, u);
      if (u === null || u === "locked") S.imgs.delete(key);
      if (!box.isConnected) continue;
      box.innerHTML = u === "locked" ? `<span class="lp-ph" title="Unlock the gallery to see these">🔒</span>` : typeof u === "string" ? `<img src="${u}" alt="" loading="lazy" decoding="async"/>` : `<span class="lp-ph">✕</span>`;
    }
  }
  function dropImgs() { for (const u of S.imgs.values()) if (typeof u === "string") URL.revokeObjectURL(u); S.imgs.clear(); }

  // ---------- review ----------
  function syncReviewJob() { const j = (S.st?.jobs || []).find((x) => x.id === S.review?.id); if (j) S.review.job = j; }
  async function openReview(id) {
    S.review = { id, items: null, loading: true, job: (S.st?.jobs || []).find((x) => x.id === id) || null, err: "", page: 60 };
    ctx.repaint();
    try { const r = await api(`/jobs/${id}/items`, null, { timeout: 60000 }); S.review.items = r.items; S.review.job = r.job; }
    catch (e) { S.review.err = e.status === 423 ? "The image vault is locked. Unlock the gallery (ComfyUI → 🔒) to review these pictures." : e.message; }
    S.review.loading = false; ctx.repaint();
  }
  const capBox = (x) => `<textarea rows="3" data-lk="lc-cap-${x.n}" data-lc-cap="${x.n}" spellcheck="false" aria-label="Caption">${esc(x.caption)}</textarea>`;
  function reviewHtml() {
    const R = S.review, j = R.job || {};
    const its = R.items || [];
    // Small extras (1.7.24) live in their own "Too small" section, out of training unless added; old helpers send none.
    const main = its.filter((x) => !x.small), sm = its.filter((x) => x.small);
    const train = its.filter((x) => !x.rej).length, smAdded = sm.filter((x) => !x.rej).length;
    const shown = main.slice(0, R.page).concat(R.smallOpen ? sm : []);
    const ld = ldOn() && shown.some((x) => !LD.ok.has(imgKey(R.id, x.n)));
    return `<div class="lc lc-review">${statusHtml()}${askHtml()}<div class="lc-rev-h"><button type="button" class="btn sm" data-lc="revback">← Back</button><b>Review</b><span class="muted small"><b>${nfmt(train)}</b> will be trained · ${nfmt(main.filter((x) => !x.rej).length)} of ${nfmt(main.length)} kept${sm.length ? ` · ${nfmt(smAdded)} of ${nfmt(sm.length)} small added` : ""}</span><span class="spacer"></span>${["review", "ready", "error", "done"].includes(j.state) ? `<button type="button" class="btn sm primary" data-lc="train" data-j="${R.id}">Start training</button>` : ""}</div>
      ${R.err ? `<p class="lp-warn bad">${esc(R.err)}</p>` : ""}${R.loading ? `<p class="muted">Opening the pictures on the PC…</p>` : ""}
      <p class="muted small">Tap ✕ to leave a picture out. Captions are the post's useful tags (trigger word first); edit any of them. Changes are saved on the PC, encrypted.</p>
      ${ld ? `<div class="ld-bar"><span class="small muted">Data saver is on: pictures load when you tap them.</span><button type="button" class="btn sm" data-lc="ldall">Load all ${shown.length}</button></div>` : ""}
      <div class="lc-grid">${main.slice(0, R.page).map((x) => `<div class="lc-tile ${x.rej ? "rej" : ""}" data-n="${x.n}">${imgBox(R.id, x.n, 256)}<button type="button" class="lc-x" data-lc="rej" data-n="${x.n}" aria-pressed="${x.rej}" aria-label="${x.rej ? "Put back" : "Leave out"}">${x.rej ? "↺" : "✕"}</button><span class="lc-src">${SRC_BADGE[x.src] || x.src} · ${x.w}×${x.h}</span>${capBox(x)}</div>`).join("")}</div>
      ${main.length > R.page ? `<div class="lp-d-row"><button type="button" class="btn sm" data-lc="revmore">Show ${Math.min(60, main.length - R.page)} more</button></div>` : ""}
      ${sm.length ? smallHtml(R, sm, smAdded) : ""}
    </div>`;
  }
  // Collapsed by default, so none of these pictures load until it's opened (light on a slow link).
  function smallHtml(R, sm, added) {
    const size = R.job?.size, floor = R.job?.smallFloor || 256, open = !!R.smallOpen;
    return `<section class="lc-small">
      <button type="button" class="lc-small-h" data-lc="smallopen" aria-expanded="${open}"><span aria-hidden="true">${open ? "▾" : "▸"}</span> <b>Too small (${nfmt(sm.length)})</b> <span class="muted small">${nfmt(added)} added to training</span></button>
      ${open ? `<p class="muted small">These are below the preferred size${size ? ` (${size} px)` : ""} and aren't included unless you add them. A few are fine, but many low-res pictures can soften detail. Pictures under ${floor} px on the shortest side are skipped.</p>
      <div class="lp-d-row"><button type="button" class="btn sm" data-lc="smallall" ${added === sm.length ? "disabled" : ""}>Add all</button><button type="button" class="btn sm" data-lc="smallnone" ${added ? "" : "disabled"}>Remove all</button></div>
      <div class="lc-grid lc-sgrid">${sm.map((x) => `<div class="lc-tile lc-stile ${x.rej ? "out" : "added"}" data-n="${x.n}">${imgBox(R.id, x.n, 256)}<span class="lc-src">${SRC_BADGE[x.src] || x.src} · ${x.w}×${x.h}</span><button type="button" class="btn sm ${x.rej ? "" : "primary"}" data-lc="rej" data-n="${x.n}" aria-pressed="${!x.rej}">${x.rej ? "Add to training" : "✓ Added"}</button>${x.rej ? "" : capBox(x)}</div>`).join("")}</div>` : ""}
    </section>`;
  }

  // ---------- actions ----------
  function ask(o) { S.ask = o; ctx.repaint(); ctx.root()?.querySelector(".lc-ask button")?.focus(); }
  async function act(fn, okMsg, busyMsg = "Asking the PC…") { setAct("busy", busyMsg); try { const r = await fn(); if (okMsg) toast(okMsg); setAct(okMsg ? "ok" : null, okMsg || ""); await refresh(); return r; } catch (e) { toast(e.message, true); setAct("error", e.message || String(e)); if (e.fix === "r34" || e.fix === "e621" || e.fix === "gelbooru") scrollTo("lc-sites"); if (e.fix === "trainer" || e.fix === "repair") scrollTo("lc-trainer"); return null; } }
  function scrollTo(id) { setTimeout(() => ctx.root()?.querySelector("#" + id)?.scrollIntoView({ behavior: "smooth", block: "start" }), 50); }
  // 1.7.26: Gather never fails silently. The status box says "Starting gather…" on the tap (before the POST, which can take a
  // while on a slow link), a second tap while it starts is ignored with a note, and every reason it can't start is shown there
  // as well as in a toast.
  function startFail(msg) { toast(msg, true); setAct("error", msg); showStatus(); }
  function startBtn(on) { const b = ctx.root()?.querySelector('[data-lc="start"]'); if (!b) return; b.classList.toggle("is-off", on); if (on) { b.setAttribute("aria-busy", "true"); b.textContent = "Starting…"; } }
  async function start() {
    const running = (S.st?.jobs || []).find((j) => ["gathering", "training"].includes(j.state));
    if (S.starting) { setAct("busy", "Still starting the last gather… one moment."); showStatus(); return; }
    if (running) return startFail(`One job at a time: the dataset above is still ${running.state === "training" ? "training" : "gathering"}. Wait for it or press Stop.`);
    S.starting = true; startBtn(true); setAct("busy", "Starting gather… checking the form."); showStatus();
    try { await start2(); }
    catch (e) { startFail(`Couldn't start: ${e.message || e}`); }
    finally { S.starting = false; ctx.repaint(); }
  }
  async function start2() {
    const f = readForm(); save();
    if (!DC()) setAct("busy", "Starting gather… loading the form checks.");
    const D = await core();
    const base = baseOf();
    if (!f.ckpt) return startFail("Pick the checkpoint to train for (Train for checkpoint).");
    if (base && !D.trainable(base)) return startFail(`${base} checkpoints can't be trained here yet: pick an SD 1.5 or SDXL / Pony / Illustrious one.`);
    const sources = [f.e621 !== false && "e621", f.rule34 !== false && "rule34", f.gelbooru && "gelbooru", f.deviantart && "deviantart", f.local && "local"].filter(Boolean);
    if (!sources.length) return startFail("Pick at least one source.");
    const online = sources.filter((x) => x !== "local");
    if (sources.includes("local") && !String(f.localDir || "").trim()) return startFail("Type or browse for a local folder path on the PC.");
    const siteTags = online.length > 1 ? Object.fromEntries(online.map((k) => [k, String(f["tags-" + k] || "").trim()])) : {};
    const has = (x) => D.parseTagField(x).tags.length > 0;
    if (online.length && !has(f.tags) && !(online.length > 1 && online.every((k) => has(siteTags[k])))) return startFail(online.length > 1 && online.some((k) => has(siteTags[k])) ? "Type tags for each online site, or in the main tag box." : "Type a tag to learn first (Tags to learn).");
    const body = { tags: f.tags, siteTags, ...(sources.includes("local") ? { localDir: String(f.localDir || "").trim(), localRecursive: !!f.localRecursive } : {}), trigger: f.trigger, exclude: f.exclude, count: Number(f.count) || 150, minScore: Number(f.minScore) || 0, order: f.order || "score", size: sizeNow(), base, ckpt: f.ckpt, review: f.review !== false, sources, advanced: f.advanced || {}, userBanned: prefs().userBanned || [] };
    setAct("busy", `Starting gather… asking the PC to gather from ${sources.map((x) => SN[x] || x).join(", ")}.`);
    let r;
    try { r = await api("/jobs", body); }
    catch (e) { startFail(`Couldn't start gathering: ${e.message || e}`); if (e.fix === "r34" || e.fix === "e621" || e.fix === "gelbooru") scrollTo("lc-sites"); if (e.fix === "trainer" || e.fix === "repair") scrollTo("lc-trainer"); return; }
    toast(f.review !== false ? "Gathering pictures on the PC. You can close this page; it keeps going." : "Gathering on the PC, then training starts by itself. You can close this page.");
    setAct("ok", "Gather started on the PC: searching the sites…");
    await refresh();
    if ((S.st?.jobs || []).some((j) => j.state === "gathering" || j.state === "training")) { S.act = null; paintStatus(); }
    return r;
  }
  async function onClick(e) {
    const b = e.target.closest("[data-lc]"); if (!b || b.disabled) return false;
    const a = b.dataset.lc, id = b.dataset.j;
    if (a !== "adv" && a !== "sitetags") e.preventDefault();
    const job = (S.st?.jobs || []).find((x) => x.id === id);
    switch (a) {
      case "start": return start();
      case "stop": return ask({ title: "Stop this job?", body: job?.state === "training" ? "Training stops and the temporary folder is wiped. The pictures stay, so you can train again." : "Gathering stops. The pictures found so far stay; press Resume to carry on.", yes: "Stop", danger: true, run: () => act(() => api(`/jobs/${id}/stop`, {}), "Stopped") });
      case "resume": return act(() => api(`/jobs/${id}/resume`, {}), "Gathering again");
      case "del": return ask({ title: "Delete this dataset?", body: "Its encrypted pictures and captions are wiped from the PC. A LoRA already trained from it stays in your library.", yes: "Delete", danger: true, run: () => act(() => api(`/jobs/${id}/delete`, {}), "Deleted") });
      case "review": return openReview(id);
      case "revback": S.review = null; dropImgs(); return ctx.repaint();
      case "revmore": S.review.page += 60; return ctx.repaint();
      case "train": {
        readForm(); save();
        const t = S.st?.trainer;
        if (t && !t.found) { toast("Install the trainer first", true); S.review = null; ctx.repaint(); return scrollTo("lc-trainer"); }
        const adv = form().advanced || {};
        return ask({ title: "Start training on the PC?", body: "LM Studio and ComfyUI models are unloaded to free the GPU first. It keeps going with this page closed; the stop-everything window on the PC stops it too.", yes: "Train", run: async () => { const r = await act(() => api(`/jobs/${id}/train`, { advanced: adv }), "Training started on the PC"); if (r) { S.review = null; dropImgs(); ctx.repaint(); } } });
      }
      case "showlib": return ctx.showInLibrary(b.dataset.f || "");
      case "rej": {
        const it = S.review?.items?.find((x) => x.n === Number(b.dataset.n)); if (!it) return;
        it.rej = !it.rej; ctx.repaint();
        try { await api(`/jobs/${S.review.id}/items`, { n: it.n, rej: it.rej }); } catch (er) { it.rej = !it.rej; toast(er.message, true); ctx.repaint(); }
        return;
      }
      case "ldone": LD.ok.add(b.dataset.k); return ctx.repaint();
      case "ldall": { const its = S.review?.items || []; for (const x of its.filter((y) => !y.small).slice(0, S.review.page).concat(S.review.smallOpen ? its.filter((y) => y.small) : [])) LD.ok.add(imgKey(S.review.id, x.n)); return ctx.repaint(); }
      case "smallopen": if (S.review) S.review.smallOpen = !S.review.smallOpen; return ctx.repaint();
      case "smallall": case "smallnone": {
        // Add all / Remove all: one request for the lot (the same item toggle as ✕), undone on the page if it fails.
        const want = a === "smallnone";
        const ch = (S.review?.items || []).filter((x) => x.small && !!x.rej !== want); if (!ch.length) return;
        for (const x of ch) x.rej = want; ctx.repaint();
        try { await api(`/jobs/${S.review.id}/items`, { items: ch.map((x) => ({ n: x.n, rej: want })) }); toast(want ? "Small pictures left out" : `Added ${ch.length} small picture${ch.length === 1 ? "" : "s"} to training`); }
        catch (er) { for (const x of ch) x.rej = !want; toast(er.message, true); ctx.repaint(); }
        return;
      }
      case "askyes": { const x = S.ask; S.ask = null; ctx.repaint(); return x?.run?.(); }
      case "askno": S.ask = null; return ctx.repaint();
      case "pyyes": return act(() => api("/trainer/python", { choice: "yes" }));
      case "pyno": return act(() => api("/trainer/python", { choice: "no" }));
      case "pycancel": return act(() => api("/trainer/python", { choice: "cancel" }));
      case "adv": S.adv = !b.closest("details")?.open; return;
      case "sitetags": S.siteOpen = !b.closest("details")?.open; return;
      case "advreset": form().advanced = {}; save(); for (const el of ctx.root()?.querySelectorAll("[data-lk^='lc-adv-']") || []) { if (el.type === "checkbox") el.checked = !!recSettings()?.[el.dataset.lk.slice(7)]; else if (el.tagName === "SELECT") el.value = recSettings()?.[el.dataset.lk.slice(7)]; else el.value = ""; } return toast("Back to the recommended values");
      case "gosites": S.review = null; ctx.repaint(); return scrollTo("lc-sites");
      case "gotrainer": S.review = null; ctx.repaint(); return scrollTo("lc-trainer");
      case "saver34": { const k = val("r34key")?.value.trim(), u = val("r34user")?.value.trim(); if (!k || !u) return toast("Paste both the API key and the user ID", true); return act(() => api("/sites", { r34: { key: k, user: u } }), "Rule34 key saved on the PC"); }
      case "clearr34": return act(() => api("/sites", { r34: { clear: true } }), "Rule34 key removed");
      case "savegel": { const k = val("gelkey")?.value.trim(), u = val("geluser")?.value.trim(); if (!k && !u) return toast("Paste the Gelbooru API key and user ID", true); return act(() => api("/sites", { gelbooru: { ...(k ? { key: k } : {}), ...(u ? { user: u } : {}) } }), "Gelbooru key saved on the PC"); }
      case "cleargel": return act(() => api("/sites", { gelbooru: { clear: true } }), "Gelbooru key removed");
      case "localbrowse": {
        if (S.browse) { S.browse = null; return ctx.repaint(); }
        readForm(); return openBrowse(form().localDir || "");
      }
      case "localnav": return openBrowse(b.dataset.p || "");
      case "localpick": {
        const p = b.dataset.p || ""; form().localDir = p; S.browse = null; save(); ctx.repaint();
        const el = val("localDir"); if (el) el.value = p;
        return;
      }
      case "savee6": { const u = val("e6user")?.value.trim(), k = val("e6key")?.value.trim(); return act(() => api("/sites", { e621: { user: u || "", ...(k ? { key: k } : {}) } }), "e621 details saved on the PC"); }
      case "cleare6": return act(() => api("/sites", { e621: { clear: true } }), "e621 details removed");
      case "install": { const p = S.st?.trainer?.install || {}; return ask({ title: "Install kohya sd-scripts on the PC?", body: `It downloads about <b>${fmtMB(p.downloadMB || 3450)}</b> (${fmtMB(p.diskMB || 7500)} on disk) into <code>${esc(p.dir || "")}</code>: sd-scripts from GitHub, then PyTorch with CUDA and its packages from the Python package index. It needs Python 3.10 or 3.11 (if that's missing or not on PATH I'll ask whether to set it up for you) and Git, which must already be on the PC.`, yes: "Install", run: () => act(() => api("/trainer/install", { confirm: true }), "Installing on the PC… this takes a while") }); }
      case "repair": return act(() => api("/trainer/repair", {}), "Checking the trainer on the PC…");
      case "tlog": { S.tlog ||= {}; if (S.tlog[id]) { delete S.tlog[id]; return ctx.repaint(); } try { const r = await api(`/jobs/${id}`); S.tlog[id] = (r.job?.trainLog || []).length ? r.job.trainLog : ["(no trainer output was kept for this job)"]; } catch (e) { toast(e.message, true); } return ctx.repaint(); }
      case "settrainer": { const d = val("tdir")?.value.trim(); if (!d) return toast("Type the sd-scripts folder", true); return act(() => api("/trainer/config", { dir: d, python: val("tpy")?.value.trim() || "" }).then((r) => { if (!r.trainer?.found) throw new Error("train_network.py isn't in that folder"); return r; }), "Trainer folder saved"); }
      case "bunadd": return addBanned();
      case "bundel": { const t = b.dataset.t; prefs().userBanned = (prefs().userBanned || []).filter((x) => x !== t); save(); pushBanned(); return ctx.repaint(); }
    }
    return true;
  }
  async function openBrowse(p) {
    S.browse = { loading: true, path: p || "" }; ctx.repaint();
    try { S.browse = await api("/local/browse" + (p ? "?path=" + encodeURIComponent(p) : "")); }
    catch (e) { S.browse = { err: e.message || "Couldn't open that folder" }; }
    ctx.repaint();
  }
  async function onInput(e) {
    const t = e.target;
    if (!t.dataset?.lk?.startsWith("lc-")) return false;
    if (e.type === "input" && t.dataset.lk in AC_FIELDS) acInput(t);
    if (["lc-e621", "lc-rule34", "lc-gelbooru", "lc-deviantart", "lc-local", "lc-localRecursive"].includes(t.dataset.lk) && e.type === "change") { readForm(); save(); acClose(); ctx.repaint(); return true; }
    if (t.dataset.lk === "lc-ckpt" || t.dataset.lk === "lc-size" || t.dataset.lk === "lc-order" || t.dataset.lk === "lc-count" || t.dataset.lk === "lc-review" || t.dataset.lk.startsWith("lc-adv-")) {
      if (e.type === "change") {
        readForm();
        if (t.dataset.lk === "lc-ckpt") { form().size = ""; ctx.repaint(); const sz = val("size"); if (sz) sz.value = String(recSize()); readForm(); }
        save(); ctx.repaint();
      }
    }
    if (t.dataset.lcCap && e.type === "change") {
      const n = Number(t.dataset.lcCap); const it = S.review?.items?.find((x) => x.n === n); if (!it) return true;
      const v = t.value.replace(/\s*\n\s*/g, " ").trim();
      try { await api(`/jobs/${S.review.id}/items`, { n, caption: v }); it.caption = v; toast("Caption saved"); } catch (er) { toast(er.message, true); }
    }
    return true;
  }

  // ---------- Settings → Banned tags ----------
  function pushBanned() { api("/banned", { user: prefs().userBanned || [] }).catch(() => {}); }
  function addBanned() {
    const el = ctx.root()?.querySelector('[data-lk="lc-bannew"]'); if (!el) return;
    const D = DC(); const add = String(el.value || "").split(/[\s,]+/).map((x) => (D ? D.normTag(x) : x.trim().toLowerCase())).filter((x) => x && x.replace(/\*/g, "").length >= 2);
    if (!add.length) return toast("Type a tag to ban", true);
    const cur = prefs().userBanned || [];
    prefs().userBanned = [...new Set([...cur, ...add])].slice(0, 2000); save(); pushBanned();
    el.value = ""; toast(add.length > 1 ? `${add.length} tags banned` : `“${add[0]}” banned`); ctx.repaint();
  }
  function bannedHtml() {
    if (!S.banned && !S.bannedErr) { S.banned = { groups: [], tags: [], loading: true }; core().then(loadBanned); }
    const B = S.banned || { groups: [] };
    const mine = prefs().userBanned || [];
    return `<div class="cf-sec lc-banned"><div class="cf-sec-h">Banned tags (Create LoRA)</div>
      <p class="muted small">A post with any of these tags is never downloaded or trained on. The helper checks every post's full tag list, not just the search.</p>
      <p class="small"><b>Locked list</b> · always on, can't be removed · <a href="${BANNED_PAGE}" target="_blank" rel="noopener noreferrer">banned-tags.txt on GitHub</a></p>
      <p class="muted small">Minors (loli, shota, cub, young, child…) and real people / photorealistic content. To add to the locked list, edit that file on GitHub; the helper picks up the newest copy when it starts and never uses a shorter list than the one it shipped with.</p>
      ${S.bannedErr ? `<p class="lp-warn small">${esc(S.bannedErr)}</p>` : B.loading ? `<p class="muted small">Loading the list…</p>` : B.groups.map((g) => `<details class="lc-lock"><summary class="small">${esc(g.name)} · ${g.tags.length} tags</summary><div class="lc-chips">${g.tags.map((t) => `<span class="lc-chip lock">${esc(t)}</span>`).join("")}</div></details>`).join("")}
      <p class="small"><b>Your banned tags</b> · saved to your account${mine.length ? ` · ${mine.length}` : ""}</p>
      <div class="lc-chips">${mine.length ? mine.map((t) => `<span class="lc-chip">${esc(t)}<button type="button" data-lc="bundel" data-t="${esc(t)}" aria-label="Remove ${esc(t)}">✕</button></span>`).join("") : `<span class="muted small">None yet.</span>`}</div>
      <div class="cf-inline lp-addrow"><input type="text" data-lk="lc-bannew" data-enter="1" placeholder="tag (use * as a wildcard)" autocomplete="off" autocapitalize="off" spellcheck="false"/><button type="button" class="btn sm" data-lc="bunadd">Add</button></div>
    </div>`;
  }

  // ---------- tag autocomplete (1.7.23) ----------
  // Works on the tag at the caret (space-separated, a leading "-" / "~" is kept). One request at a time: typing waits 250 ms, a newer
  // word aborts the older request, answers are kept for the session (100 words), and an older helper without the route (404) just
  // turns it off. The helper leaves out banned tags. The list is a small fixed box under the field, so a repaint doesn't close it.
  const AC_FIELDS = { "lc-tags": "sel", "lc-exclude": "sel", "lc-tags-e621": "e621", "lc-tags-rule34": "r34", "lc-tags-gelbooru": "gelbooru" };
  const AC = { el: null, lk: "", items: [], i: -1, tok: null, t: 0, ctl: null, off: false, seq: 0, cache: new Map(), note: "" };
  const acInputEl = () => (AC.lk ? ctx.root()?.querySelector(`[data-lk="${AC.lk}"]`) : null);
  function acSiteOf(lk) {
    const w = AC_FIELDS[lk]; if (w !== "sel") return w;
    const f = form();
    const e = val("e621") ? val("e621").checked : f.e621 !== false;
    const r = val("rule34") ? val("rule34").checked : f.rule34 !== false;
    const g = val("gelbooru") ? val("gelbooru").checked : !!f.gelbooru;
    const list = [e && "e621", r && "rule34", g && "gelbooru"].filter(Boolean);
    return list.length ? list.join(",") : "";
  }
  function acInput(t) {
    clearTimeout(AC.t);
    if (AC.off || !DC()) return;
    const tok = DC().tagTokenAt(t.value, t.selectionStart);
    if (tok.word.replace(/\*/g, "").length < 2) { AC.ctl?.abort(); return acClose(); }
    const lk = t.dataset.lk;
    AC.t = setTimeout(() => acFetch(lk, tok.word.toLowerCase()), 250);
  }
  async function acFetch(lk, q) {
    const site = acSiteOf(lk); if (!site) return acClose();
    const key = site + "|" + q;
    AC.ctl?.abort(); AC.ctl = null;
    let r = AC.cache.get(key);
    if (!r) {
      const ctl = new AbortController(), seq = ++AC.seq; AC.ctl = ctl;
      const tm = setTimeout(() => ctl.abort(), 12000);
      try {
        const res = await fetch(`${ctx.base()}/api/loras/create/autocomplete?q=${encodeURIComponent(q)}&site=${site}`, { headers: hdr(), signal: ctl.signal });
        if (res.status === 404) { AC.off = true; return acClose(); }
        if (!res.ok) return;
        r = await res.json();
      } catch { return; } finally { clearTimeout(tm); }
      if (seq !== AC.seq || !r || !Array.isArray(r.suggestions)) return;
      AC.cache.set(key, r); if (AC.cache.size > 100) AC.cache.delete(AC.cache.keys().next().value);
    }
    const inp = ctx.root()?.querySelector(`[data-lk="${lk}"]`);
    if (!inp || document.activeElement !== inp) return;
    const tok = DC().tagTokenAt(inp.value, inp.selectionStart);
    if (tok.word.toLowerCase() !== q) return;   // the word changed meanwhile: its own request is on the way
    // uses outer SN
    AC.lk = lk; AC.tok = tok; AC.items = r.suggestions; AC.i = AC.items.length ? 0 : -1;
    AC.note = Object.entries(r.sites || {}).filter(([, v]) => v !== "ok").map(([k]) => `${SN[k] || k} didn't answer`).join(" · ");
    if (!AC.items.length && !AC.note) return acClose();
    acPaint();
  }
  function acPaint() {
    if (!AC.el) {
      const el = AC.el = document.createElement("div");
      el.className = "lc-ac"; el.setAttribute("role", "listbox"); el.id = "lc-ac";
      // pointerdown + preventDefault keeps the keyboard up and the caret in the field on phones.
      el.addEventListener("pointerdown", (e) => { e.preventDefault(); const it = e.target.closest("[data-aci]"); if (it) acPick(Number(it.dataset.aci)); });
      document.body.appendChild(el);
      window.addEventListener("scroll", acPlace, true); window.addEventListener("resize", acPlace);
      document.addEventListener("focusout", acBlur, true);
    }
    const selSites = AC_FIELDS[AC.lk] === "sel" ? acSiteOf(AC.lk).split(",").filter(Boolean) : [];
    const pill = { e621: ["e", "e621"], rule34: ["r", "R34"], gelbooru: ["g", "Gel"] };
    AC.el.innerHTML = AC.items.map((s, i) => `<div class="lc-ac-i${i === AC.i ? " on" : ""}" role="option" id="lc-ac-${i}" aria-selected="${i === AC.i}" data-aci="${i}"><span class="lc-ac-t">${esc(s.tag)}${s.alias ? ` <small class="muted">← ${esc(s.alias)}</small>` : ""}${s.category ? ` <small class="muted">${esc(s.category)}</small>` : ""}</span><span class="lc-ac-ps">${["e621", "rule34", "gelbooru"].filter((k) => s.counts?.[k] != null || (s.sites || []).includes(k)).map((k) => `<span class="lc-ac-p ${pill[k][0]}">${pill[k][1]} ${nfmt(s.counts?.[k] ?? s.count)}</span>`).join("")}${selSites.length === 2 && (s.sites || []).length === 1 ? `<span class="lc-ac-p none">not on ${pill[selSites.find((x) => x !== s.sites[0])]?.[1] || ""}</span>` : ""}</span></div>`).join("") + (AC.note ? `<div class="lc-ac-n muted">${esc(AC.note)}</div>` : "");
    const inp = acInputEl(); if (inp) { inp.setAttribute("aria-controls", "lc-ac"); inp.setAttribute("aria-expanded", "true"); if (AC.i >= 0) inp.setAttribute("aria-activedescendant", "lc-ac-" + AC.i); }
    acPlace();
    AC.el.querySelector(".lc-ac-i.on")?.scrollIntoView?.({ block: "nearest" });
  }
  function acPlace() {
    if (!AC.el || !AC.lk) return;
    const inp = acInputEl();
    if (!inp || !inp.isConnected || !inp.offsetParent) return acClose();
    const r = inp.getBoundingClientRect(), vh = window.visualViewport?.height || window.innerHeight;
    const below = vh - r.bottom, up = below < 180 && r.top > below;
    const st = AC.el.style;
    st.left = Math.max(4, r.left) + "px"; st.width = Math.max(220, r.width) + "px";
    st.maxHeight = Math.max(120, Math.min(320, (up ? r.top : below) - 8)) + "px";
    if (up) { st.top = ""; st.bottom = (window.innerHeight - r.top + 2) + "px"; } else { st.bottom = ""; st.top = (r.bottom + 2) + "px"; }
    st.display = "block";
  }
  function acBlur(e) {
    if (!AC.lk || e.target?.dataset?.lk !== AC.lk) return;
    setTimeout(() => { if (document.activeElement?.dataset?.lk !== AC.lk) acClose(); }, 150);
  }
  function acClose() {
    clearTimeout(AC.t);
    const inp = acInputEl(); if (inp) { inp.setAttribute("aria-expanded", "false"); inp.removeAttribute("aria-activedescendant"); }
    AC.lk = ""; AC.items = []; AC.i = -1; AC.tok = null;
    if (AC.el) { AC.el.remove(); AC.el = null; window.removeEventListener("scroll", acPlace, true); window.removeEventListener("resize", acPlace); document.removeEventListener("focusout", acBlur, true); }
  }
  function acPick(i) {
    const s = AC.items[i], inp = acInputEl(); if (!s || !inp || !AC.tok) return acClose();
    const tok = DC().tagTokenAt(inp.value, inp.selectionStart);
    const r = DC().insertTag(inp.value, tok.word ? tok : AC.tok, s.tag);
    inp.value = r.value;
    try { inp.focus({ preventScroll: true }); inp.setSelectionRange(r.caret, r.caret); } catch {}
    acClose(); readForm();
  }
  function acKey(e) {
    if (!AC.el || !AC.lk || e.target?.dataset?.lk !== AC.lk) return false;
    const n = AC.items.length;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { if (!n) return false; e.preventDefault(); AC.i = (AC.i + (e.key === "ArrowDown" ? 1 : -1) + n) % n; acPaint(); return true; }
    if ((e.key === "Enter" || e.key === "Tab") && AC.i >= 0 && n) { e.preventDefault(); acPick(AC.i); return true; }
    if (e.key === "Escape") { e.preventDefault(); acClose(); return true; }
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) acClose();
    return false;
  }

  window.LMWLoraCreate = {
    html, bannedHtml, onClick, onInput,
    mounted(root) { if (root) fillImgs(root); if (AC.lk) acPlace(); },
    opened() { refresh(); },
    closed() { stopPoll(); dropImgs(); acClose(); S.review = null; S.ask = null; },
    onLocked() { dropImgs(); },
    onKey(e) { if (acKey(e)) return true; if (e.key === "Escape" && S.ask) { S.ask = null; ctx.repaint(); return true; } if (e.key === "Escape" && S.review) { S.review = null; dropImgs(); ctx.repaint(); return true; } if (e.key === "Enter" && e.target?.dataset?.lk === "lc-bannew") { e.preventDefault(); addBanned(); return true; } return false; },
    get state() { return S; },
  };
};

(() => {
  // Help subtitles: lora-create
  const HELP_LORA_CREATE = {
    "[data-lk=\"lc-tags\"]": "Enter the subject or style to find, e.g. a character name or art style.",
    "[data-lk=\"lc-trigger\"]": "Word you'll put in a prompt to activate this LoRA after training.",
    "[data-lk=\"lc-count\"]": "Number of pictures to collect for training, from 10 to 1000.",
    "[data-lk=\"lc-minScore\"]": "Collect only posts scoring above this number; higher scores find fewer pictures.",
    "[data-lk=\"lc-order\"]": "Choose which matching pictures to collect first.",
    "[data-lk=\"lc-exclude\"]": "Skip pictures with these tags; separate tags with spaces.",
    "[data-lk=\"lc-ckpt\"]": "Choose the checkpoint you plan to use with the finished LoRA.",
    "[data-lk=\"lc-size\"]": "Resolution used for training; larger sizes need more GPU memory and time.",
    "[data-lk=\"lc-review\"]": "Pause after gathering so you can check pictures and captions before training.",
    "[data-lk=\"lc-localDir\"]": "Folder on your PC containing pictures and optional matching caption files.",
    "[data-lk=\"lc-localRecursive\"]": "Also collect pictures from folders inside the selected folder.",
    "[data-lk=\"lc-adv-rank\"]": "Capacity of the LoRA; higher ranks create larger files and need more memory.",
    "[data-lk=\"lc-adv-alpha\"]": "Scales the LoRA's effect relative to its rank; leave blank for the recommendation.",
    "[data-lk=\"lc-adv-unetLr\"]": "How quickly training changes the image generation model.",
    "[data-lk=\"lc-adv-teLr\"]": "How quickly training changes the text encoder.",
    "[data-lk=\"lc-adv-epochs\"]": "Number of complete passes through the training pictures.",
    "[data-lk=\"lc-adv-repeats\"]": "How many times each picture is used within one epoch.",
    "[data-lk=\"lc-adv-batch\"]": "Pictures processed together; lower this if the GPU runs out of memory.",
    "[data-lk=\"lc-adv-noiseOffset\"]": "Adds noise offset during training, which can help with very dark or bright images.",
    "[data-lk=\"lc-adv-optimizer\"]": "Algorithm used to adjust the LoRA during training.",
    "[data-lk=\"lc-adv-precision\"]": "Numerical precision used during training; keep the recommendation unless you need otherwise.",
    "[data-lk=\"lc-adv-scheduler\"]": "Controls how the learning rate changes as training progresses.",
    "[data-lk=\"lc-adv-maxTags\"]": "Maximum number of tags included in each picture's caption.",
    "[data-lk=\"lc-adv-nearAll\"]": "Drop tags shared by this fraction of pictures, e.g. 0.9 drops very common tags.",
    "[data-lk=\"lc-adv-unetOnly\"]": "Train only the image generation model to use less memory.",
    "[data-lk=\"lc-adv-gradCheckpoint\"]": "Save GPU memory during training in exchange for slightly slower training.",
    "[data-lk=\"lc-adv-shuffle\"]": "Randomize caption tag order while keeping the trigger word first.",
    "[data-lk=\"lc-adv-keepCopyright\"]": "Keep names of series and franchises in the training captions.",
    "[data-lk=\"lc-adv-flipAug\"]": "Also train on mirrored pictures; turn off for subjects that aren't symmetric.",
    "[data-lk=\"lc-adv-samples\"]": "Generate a sample picture during training to check progress.",
    "after=>.lc-form > .cf-sec-h~~New LoRA": "Gather a picture set and train a LoRA on your PC.",
    "before=>.lc-row:has([data-lk='lc-e621'])~~~~[data-lk=\"lc-e621\"],[data-lk=\"lc-rule34\"],[data-lk=\"lc-gelbooru\"],[data-lk=\"lc-deviantart\"],[data-lk=\"lc-local\"]": "Tick the websites or local folder to collect training pictures from.",
    "end=>.lc-sitetags > summary~~~~[data-lk^='lc-tags-']": "Use different search tags on individual sites; blank fields use the main tags.",
    "end=>summary[data-lc=adv]": "Adjust training settings, or leave them empty to use recommended values.",
    "after=>.lc-sites > .cf-sec-h~~Sites~~#lc-sites input": "Save optional site credentials for collecting pictures; they stay on your PC.",
    "parent-before=>[data-lk=\"lc-tdir\"]~~~~[data-lk=\"lc-tdir\"],[data-lk=\"lc-tpy\"]": "Use an existing trainer by entering its sd-scripts folder and, optionally, its Python executable.",
    "parent-before=>[data-lk=\"lc-bannew\"]~~~~[data-lk=\"lc-bannew\"]": "Add another tag to block; use * to match several tags.",
  };
  window.LMWUI?.hints("lora-create", HELP_LORA_CREATE, "");
})();
