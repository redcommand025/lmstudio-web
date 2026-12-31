/* SillyTavern mode: the REAL SillyTavern, installed and run on the rig by the helper (1.3.0+).
 * The site only manages it (install / start / stop / update / logs / settings) and opens it in a new tab through the
 * helper's sign-in gateway (127.0.0.1:8766, published with a second Tailscale Funnel on :8443). SillyTavern keeps its
 * own chats, characters and settings on the PC; nothing of it is stored in this site's account. */
window.__startST = () => {
  const lmwAsk = (t, o) => (window.lmwConfirm ? window.lmwConfirm(t, o) : Promise.resolve(confirm(t)));
  const lmwAskText = (t, o = {}) => (window.lmwPrompt ? window.lmwPrompt(t, o) : Promise.resolve(prompt(t, o.value || "")));
  const L = window.LMW;
  const { state, esc, toast, $ } = L;
  const S = { st: null, err: "", errKind: "", busy: "", timer: null, logSeq: 0, logLines: [], pane: null, revealed: null, reach: null, reachAt: 0, lastFetch: 0 };
  const STATE_TXT = {
    not_installed: ["", "Not installed"], installing: ["amber pulse", "Installing…"], updating: ["amber pulse", "Updating…"], starting: ["amber pulse", "Starting…"],
    running: ["green", "Running"], stopping: ["amber", "Stopping…"], stopped: ["grey", "Stopped"], restarting: ["amber pulse", "Restarting after a crash…"],
    crashed: ["red", "Crashed"], error: ["red", "Error"],
  };
  const HELPER_CMD = "npx github:redcommand025/lmstudio-web";
  const base = () => L.rigBase;
  async function api(path, opts = {}) { return L.rigApi(path, { timeout: 20000, ...opts }); }
  // Where the user opens SillyTavern: the same host as the helper, on the gateway's funnel port (or the gateway port locally).
  function publicBase(st = S.st) {
    if (!st) return "";
    let u;
    try { u = new URL(base()); } catch { return ""; }
    const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname);
    if (local) return `http://${u.hostname}:${st.gatewayPort}`;
    return `https://${u.hostname}${st.publicPort === 443 ? "" : ":" + st.publicPort}`;
  }
  function menuStatus() {
    let s;
    if (!base()) s = { cls: "", text: "Needs the rig helper" };
    else if (S.errKind === "old") s = { cls: "", text: "Update the helper to 1.3.0" };
    else if (S.errKind) s = { cls: "", text: "Helper not reachable" };
    else if (!S.st) s = null;
    else { const t = STATE_TXT[S.st.state] || ["", S.st.state]; s = { cls: t[0], text: t[1] }; }
    L.setModeStatus("st", s);
  }
  async function refresh(force = false) {
    if (!base()) { S.st = null; S.errKind = "nohelper"; menuStatus(); paint(); return; }
    if (!force && Date.now() - S.lastFetch < 1500) return;
    S.lastFetch = Date.now();
    try {
      S.st = await api("/api/sillytavern");
      S.err = ""; S.errKind = "";
    } catch (e) {
      S.st = null;
      if (e.status === 404) { S.errKind = "old"; S.err = "This helper is older than 1.3.0."; }
      else if (e.status === 401) { S.errKind = "auth"; S.err = "The helper refused the access token. Check Settings → rig connection."; }
      else { S.errKind = "down"; S.err = e.message || String(e); }
    }
    menuStatus();
    if (state.mode === "st") { paint(); if (S.st && S.pane?.querySelector(".st-logs[open]")) pullLogs(); }
    schedule();
  }
  function schedule() {
    clearTimeout(S.timer);
    const busy = S.st && ["installing", "updating", "starting", "stopping", "restarting"].includes(S.st.state);
    const ms = state.mode === "st" ? (busy ? 1500 : 5000) : 60000;
    if (state.user) S.timer = setTimeout(() => refresh(true), L.pollDelay ? L.pollDelay(ms, !!busy) : ms);
  }
  async function pullLogs() {
    try {
      const r = await api("/api/sillytavern/logs?since=" + S.logSeq);
      if (r.lines?.length) { S.logLines.push(...r.lines); if (S.logLines.length > 600) S.logLines.splice(0, S.logLines.length - 600); }
      S.logSeq = r.seq || S.logSeq;
      paintLogs();
    } catch {}
  }
  function paintLogs() {
    const pre = S.pane?.querySelector(".st-log-pre");
    if (!pre) return;
    const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
    pre.textContent = S.logLines.map((l) => `${new Date(l.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })} ${l.src === "helper" ? "»" : " "} ${l.line}`).join("\n") || "No output yet.";
    if (atEnd) pre.scrollTop = pre.scrollHeight;
    const last = S.pane?.querySelector(".st-lastline");
    if (last) { const l = S.logLines[S.logLines.length - 1]; last.textContent = l ? l.line.slice(0, 160) : ""; }
  }
  async function act(what, label) {
    if (S.busy) return;
    S.busy = what; paint();
    try {
      S.st = await api("/api/sillytavern/" + what, { method: "POST", timeout: what === "stop" ? 30000 : 20000 });
      if (label) toast(label);
      if (["install", "update", "start", "restart"].includes(what)) { const d = S.pane?.querySelector(".st-logs"); if (d && what !== "start") d.open = true; pullLogs(); }
    } catch (e) { toast(e.message || String(e), true); }
    S.busy = ""; menuStatus(); paint(); schedule();
  }
  // New tab first (popup blockers allow it only inside the click), then point it at a fresh one-time sign-in link.
  async function openST() {
    const w = window.open("about:blank", "_blank");
    try {
      if (w) { try { w.document.title = "SillyTavern"; w.document.body.style.cssText = "background:#0f1013;color:#ececf1;font:16px system-ui;display:grid;place-items:center;height:100vh;margin:0"; w.document.body.textContent = "Signing you in to SillyTavern…"; } catch {} }
      const lk = await api("/api/sillytavern/link", { method: "POST" });
      const url = publicBase() + lk.path;
      if (w && !w.closed) { try { w.opener = null; } catch {} w.location.replace(url); }
      else {
        const a = S.pane?.querySelector(".st-fallback");
        if (a) { a.href = url; a.classList.remove("hidden"); a.textContent = "Your browser blocked the new tab. Tap here to open SillyTavern (link works once, for 5 minutes)."; }
      }
    } catch (e) { try { w?.close(); } catch {} toast(e.message || String(e), true); }
  }
  // In-app browsers (Android WebViews, kiosks) often open new windows as a blank page that never loads: same tab instead.
  async function openHere() {
    try { const lk = await api("/api/sillytavern/link", { method: "POST" }); location.assign(publicBase() + lk.path); }
    catch (e) { toast(e.message || String(e), true); }
  }
  async function checkReach() {
    const u = publicBase();
    if (!u) return;
    S.reach = "checking"; paint();
    try {
      const r = await fetch(u + "/__lmw/ping", { cache: "no-store", signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
      const j = await r.json();
      S.reach = j.ok ? "ok" : "bad";
    } catch { S.reach = "bad"; }
    S.reachAt = Date.now(); paint();
  }
  async function saveCfg(patch, msg) {
    try { const v = S.st?.vault; S.st = await api("/api/sillytavern/config", { method: "POST", body: JSON.stringify(patch) }); if (!S.st.vault && v) S.st.vault = v; if (msg) toast(msg); }
    catch (e) { toast(e.message || String(e), true); }
    paint();
  }
  async function reveal() {
    if (S.revealed) { S.revealed = null; return paint(); }
    try { S.revealed = await api("/api/sillytavern/credentials"); } catch (e) { toast(e.message || String(e), true); }
    paint();
  }
  function stateLine(st) {
    const t = STATE_TXT[st.state] || ["", st.state];
    return `<span class="st-pill" data-state="${esc(st.state)}"><span class="run-dot sm ${t[0]}"></span>${esc(t[1])}</span>`;
  }
  const btn = (a, label, cls = "") => `<button type="button" class="btn ${cls}" data-a="${a}" ${S.busy ? "disabled" : ""}>${S.busy === a ? "…" : label}</button>`;
  // Privacy (helper 1.4.0): SillyTavern's images in the same vault as ComfyUI's.
  function privacyCard(st) {
    const v = st.vault;
    if (v === undefined) return `<div class="st-card"><h3>Privacy</h3><p class="muted small">Restart the helper on your PC (<code>${HELPER_CMD}</code>) to get v1.4.0: it can encrypt SillyTavern's images with your ComfyUI Privacy password.</p></div>`;
    const m = v.migration;
    const prog = m ? (m.state === "running" ? `<p class="small">Protecting… ${m.done}/${m.total}</p>` : m.state === "done" ? `<p class="small ok-text">✓ Done: ${m.protected} image${m.protected === 1 ? "" : "s"} protected${m.already ? `, ${m.already} already were` : ""}${m.orphans ? `, ${m.orphans} leftover${m.orphans === 1 ? "" : "s"} removed` : ""}.</p>` : `<p class="msg error small">${esc(m.error || "Stopped")}</p>`) : "";
    if (!v.available) return `<div class="st-card"><h3>Privacy</h3>
      <p class="muted">SillyTavern's images are plain files on your PC (<code>data/…/user/images</code>).</p>
      <p class="small">To encrypt them, first turn on <b>Password protected</b> in ComfyUI mode → ⚙ → Privacy. The same password then protects SillyTavern's images too.</p></div>`;
    return `<div class="st-card st-privacy"><h3>Privacy</h3>
      <label class="row-check"><input type="checkbox" data-a="stvimg" ${v.stImages ? "checked" : ""}/> Protect SillyTavern images (${v.mode === "password" ? "password" : "encrypted"}, same vault as ComfyUI)</label>
      <p class="muted small">New images SillyTavern saves (Image Generation, Gallery uploads, pictures added to chats) are encrypted before they reach its folder; it keeps a lock picture under the same name. They show in SillyTavern only in a browser you unlock in SillyTavern's User Settings (⚙ user icon → SillyTavern vault)${v.mode === "password" ? " (per browser, locks itself when idle and when the helper restarts)" : ""}.</p>
      <label class="row-check"><input type="checkbox" data-a="stvextra" ${v.stExtra ? "checked" : ""} ${v.stImages ? "" : "disabled"}/> Also backgrounds and persona avatars</label>
      <div class="row-btns"><button type="button" class="btn sm" data-a="stvmigrate" ${v.stImages && !(m && m.state === "running") ? "" : "disabled"}>Protect existing SillyTavern images</button></div>
      ${prog}${v.lastError ? `<p class="msg error small">${esc(v.lastError)}</p>` : ""}
      <details class="small"><summary>What this covers</summary><p class="muted small">Character cards are never changed (their data lives inside the PNG). Videos and non-image file attachments aren't encrypted. While locked, SillyTavern features that read an image (captioning, sending it to a vision model) get the lock picture. Prompts SillyTavern writes into chats stay in its chat files.</p></details>
    </div>`;
  }
  async function stvMigrate() {
    const sess = window.LMWComfy?.state?.vsess || "";
    try { const m = await api("/api/sillytavern/vault/migrate", { method: "POST", body: "{}", headers: sess ? { "X-LMW-Vault": sess } : {} }); if (S.st) S.st.vault = { ...(S.st.vault || {}), migration: m }; paint(); }
    catch (e) { return toast(e.message || String(e), true); }
    for (let i = 0; i < 600; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      let v; try { v = await api("/api/sillytavern/vault"); } catch { continue; }
      if (S.st) S.st.vault = v; paint();
      if (v.migration?.state !== "running") { toast(v.migration?.state === "done" ? "SillyTavern images protected" : "Protecting stopped", v.migration?.state !== "done"); break; }
    }
  }
  async function stvSet(patch, msg) {
    try { const v = await api("/api/sillytavern/vault/config", { method: "POST", body: JSON.stringify(patch) }); if (S.st) S.st.vault = v; toast(msg); }
    catch (e) { toast(e.message || String(e), true); }
    paint();
  }
  function body() {
    if (!base() || S.errKind === "nohelper") return `<div class="st-card"><h3>Connect your rig helper first</h3><p>SillyTavern is installed and run on your PC by the rig helper. Start the helper on your PC (<code>${HELPER_CMD}</code>), then add its address in Settings.</p><div class="row-btns"><button type="button" class="btn primary" data-a="settings">Open Settings</button></div></div>`;
    if (S.errKind === "old") return `<div class="st-card"><h3>Restart your helper to get SillyTavern</h3><p>Your rig helper is older than version 1.3.0. On your PC, stop it (<kbd>Ctrl</kbd>+<kbd>C</kbd> in its window) and run it again:</p><pre class="st-cmd"><code>${HELPER_CMD}</code></pre><p class="muted">Then come back here and press Install.</p><div class="row-btns"><button type="button" class="btn" data-a="refresh">Check again</button></div></div>`;
    if (S.errKind) return `<div class="st-card"><h3>Can't reach the helper</h3><p>${esc(S.err)}</p><div class="row-btns"><button type="button" class="btn" data-a="refresh">Try again</button></div></div>`;
    const st = S.st;
    if (!st) return `<div class="st-card"><div class="spinner"></div></div>`;
    const busy = ["installing", "updating", "starting", "stopping", "restarting"].includes(st.state);
    let main = "";
    if (st.state === "not_installed") main = `<p>SillyTavern isn't installed on your PC yet. Install downloads it (${st.git ? "with git" : "as a zip"}) into <code>${esc(st.dir)}</code>, runs <code>npm install</code> and starts it. Takes a few minutes the first time.</p><div class="row-btns">${btn("install", "Install SillyTavern", "primary")}</div>`;
    else if (busy) main = `<p class="st-busy"><span class="spinner sm"></span> ${esc((STATE_TXT[st.state] || [])[1] || st.state)}${st.job === "install" ? " This can take a few minutes (npm install)." : ""}</p><p class="st-lastline muted mono"></p>`;
    else if (st.state === "running") main = `<div class="row-btns st-open-row"><button type="button" class="btn primary big" data-a="open">Open SillyTavern ↗</button>${btn("restart", "Restart")}${btn("stop", "Stop")}</div><a class="st-fallback hidden" target="_blank" rel="noopener noreferrer"></a><p class="muted small">New tab blank or white (in-app browsers do that)? <button type="button" class="btn sm" data-a="openhere">Open in this tab instead</button></p>${st.forceNoStorage === undefined ? `<p class="muted small">Restart the helper on your PC (<code>${HELPER_CMD}</code>) to get v1.3.2: SillyTavern then also opens in browsers that block cookies and storage, instead of a white screen.</p>` : ""}`;
    else main = `${st.lastError ? `<p class="msg error">${esc(st.lastError)}</p>` : `<p>SillyTavern is installed but not running.</p>`}<div class="row-btns">${btn("start", "Start SillyTavern", "primary")}${st.state === "error" || st.state === "crashed" ? `<button type="button" class="btn" data-a="showlogs">Show logs</button>` : ""}</div>`;
    const pub = publicBase(st);
    const local = /^http:\/\/(localhost|127\.)/.test(pub);
    const reach = S.reach === "ok" ? `<span class="ok-text">✓ Reachable</span>` : S.reach === "bad" ? `<span class="bad-text">✗ Not reachable yet: run the command below on your PC</span>` : S.reach === "checking" ? `<span class="muted">Checking…</span>` : "";
    const cred = S.revealed;
    return `
      <div class="st-card st-main">${main}</div>
      ${st.installed ? `<div class="st-card"><h3>Open from anywhere</h3>
        <p class="muted">SillyTavern listens only on your PC (127.0.0.1:${st.port}). The helper's sign-in gateway (port ${st.gatewayPort}) puts it at:</p>
        <div class="st-url"><code>${esc(pub)}/</code><button type="button" class="btn sm" data-a="check">Check</button>${reach}</div>
        ${local ? "" : `<p class="muted">Run this once on your PC (in a terminal) to publish the gateway with Tailscale Funnel. It keeps working after reboots:</p>
        <div class="st-cmd-row"><pre class="st-cmd"><code>${esc(st.funnel)}</code></pre><button type="button" class="btn sm" data-a="copyfunnel">Copy</button></div>
        <p class="muted small">Your helper keeps its own funnel on port 443. Only signed-in visitors get through the gateway: Open SillyTavern signs you in automatically (for 30 days on that browser, even one that blocks cookies and storage); elsewhere use the user name and password below.</p>`}
      </div>
      <div class="st-card"><h3>Gateway sign-in</h3>
        <div class="st-cred"><span class="muted">User</span><code>${cred ? esc(cred.username) : "••••••"}</code><span class="muted">Password</span><code>${cred ? esc(cred.password) : "••••••••••••"}</code></div>
        <div class="row-btns"><button type="button" class="btn sm" data-a="reveal">${cred ? "Hide" : "Reveal"}</button>${cred ? `<button type="button" class="btn sm" data-a="copypw">Copy password</button>` : ""}<button type="button" class="btn sm" data-a="rotate">Rotate…</button></div>
        <p class="muted small">Stored only on your PC in <code>.lmstudio-agent/config.json</code>. Rotating signs out every browser.</p>
      </div>
      ${window.LMWGpu ? window.LMWGpu.cardHtml() : ""}
      ${privacyCard(st)}
      <div class="st-card"><h3>Settings</h3>
        <label class="row-check"><input type="checkbox" data-a="autostart" ${st.autostart ? "checked" : ""}/> Start SillyTavern with the helper</label>
        ${st.forceNoStorage === undefined ? "" : `<label class="row-check"><input type="checkbox" data-a="nostorage" ${st.forceNoStorage ? "checked" : ""}/> Always use no-storage mode</label>
        <p class="muted small">For browsers that can't keep anything (in-app browsers, kiosks, strict privacy modes): SillyTavern then never touches the browser's storage and keeps its data in memory and on your PC. Reload the SillyTavern tab after changing it.${st.diagReports ? ` ${st.diagReports} diagnostics report${st.diagReports === 1 ? "" : "s"} saved on your PC${st.diagLast ? `, latest <code>${esc(st.diagLast)}</code>` : ""}.` : ""}</p>`}
        <div class="st-ports"><label>SillyTavern port <input type="number" min="1024" max="65535" class="st-port" value="${st.port}"/></label><label>Funnel port <select class="st-pub">${[8443, 10000, 443].map((p) => `<option ${p === st.publicPort ? "selected" : ""}>${p}</option>`).join("")}</select></label><button type="button" class="btn sm" data-a="saveports">Save</button></div>
        <p class="muted small">Preset on first start: Chat Completion → Custom (OpenAI-compatible) → <code>${esc(st.lmstudioUrl)}</code>${st.preconfigured ? " ✓" : ""}. Change anything inside SillyTavern; the helper won't overwrite it.</p>
        <div class="row-btns">${btn("preset", "Point it at LM Studio again")}<span class="muted small">Resets only SillyTavern's API source, URL and model.</span></div>
        <div class="row-btns">${btn("update", "Update SillyTavern")}<span class="muted small">${st.version ? "Version " + esc(st.version) : ""}${st.method ? " · " + esc(st.method) : ""}</span></div>
      </div>` : ""}
      <details class="st-card st-logs" ${st.state === "error" || st.state === "crashed" ? "open" : ""}><summary>Logs</summary><pre class="st-log-pre mono"></pre></details>`;
  }
  // 1.7.26: GPU and status polls repaint this pane; it is patched in place (LMWUI.morph) and waits while a finger is down,
  // so a button tapped mid-tick still works and the typed port number isn't wiped.
  function paint() { if (window.LMWUI) window.LMWUI.defer("st", paintNow); else paintNow(); }
  function paintNow() {
    const pane = S.pane;
    if (!pane || !pane.isConnected || state.mode !== "st") return;
    const keepLogsOpen = pane.querySelector(".st-logs")?.open;
    const scroll = pane.querySelector(".st-log-pre")?.scrollTop;
    const focusSel = document.activeElement?.closest?.(".st-panel") ? (document.activeElement.dataset.a || document.activeElement.className) : null;
    const portVal = pane.querySelector(".st-port")?.value;
    const html = `<div class="st-panel">
      <div class="st-hero"><div class="st-logo" aria-hidden="true">🎭</div><div class="st-hero-text"><h2>SillyTavern</h2><p class="muted">The real SillyTavern app, running on your PC and set up to use LM Studio. Characters, chats and extensions all live there.</p></div>${S.st ? stateLine(S.st) : ""}</div>
      ${body()}</div>`;
    if (window.LMWUI) window.LMWUI.morph(pane, html); else pane.innerHTML = html;
    const logs = pane.querySelector(".st-logs");
    if (logs && keepLogsOpen) logs.open = true;
    if (logs && !logs._lmwT) { logs._lmwT = true; logs.addEventListener("toggle", () => { if (logs.open) pullLogs(); }); }
    if (portVal && document.activeElement === document.body) {}
    paintLogs();
    if (scroll != null && pane.querySelector(".st-log-pre")) pane.querySelector(".st-log-pre").scrollTop = scroll;
    if (focusSel) pane.querySelector(`[data-a="${focusSel}"]`)?.focus();
  }
  function onClick(e) {
    const gx = e.target.closest("[data-gx]"); if (gx) return window.LMWGpu?.click(gx, e);
    const b = e.target.closest("[data-a]");
    if (!b || b.tagName === "INPUT") return;
    const a = b.dataset.a;
    if (a === "install") act("install", "Installing SillyTavern…");
    else if (a === "start") act("start");
    else if (a === "stop") act("stop", "SillyTavern stopped");
    else if (a === "restart") act("restart");
    else if (a === "preset") { lmwAsk(`Set SillyTavern's API back to LM Studio (${S.st?.lmstudioUrl || ""})? Reload any open SillyTavern tab afterwards.`).then((ok) => ok && act("preset", "SillyTavern now points at LM Studio. Reload its tab.")); }
    else if (a === "update") { lmwAsk("Update SillyTavern to the latest release? It restarts if it's running. Your characters, chats and settings are kept.", { ok: "Update" }).then((ok) => ok && act("update", "Updating SillyTavern…")); }
    else if (a === "open") openST();
    else if (a === "openhere") openHere();
    else if (a === "check") checkReach();
    else if (a === "refresh") refresh(true);
    else if (a === "stvmigrate") { lmwAsk("Encrypt every image already in SillyTavern's images folder" + (S.st?.vault?.stExtra ? ", backgrounds and persona avatars" : "") + "? Each file is replaced by a lock picture with the same name; SillyTavern shows the real image only in an unlocked browser.", { ok: "Encrypt" }).then((ok) => ok && stvMigrate()); }
    else if (a === "settings") L.openSettings();
    else if (a === "showlogs") { const d = S.pane.querySelector(".st-logs"); d.open = true; d.scrollIntoView({ block: "nearest" }); }
    else if (a === "copyfunnel") L.copyText(S.st.funnel).then((ok) => toast(ok ? "Command copied" : "Couldn't copy", !ok));
    else if (a === "reveal") reveal();
    else if (a === "copypw") L.copyText(S.revealed?.password || "").then((ok) => toast(ok ? "Password copied" : "Couldn't copy", !ok));
    else if (a === "rotate") { lmwAsk("Make a new gateway user name and password? Every browser signed in to SillyTavern through the gateway is signed out.", { ok: "Make new sign-in", danger: true }).then((ok) => { if (ok) { S.revealed = null; saveCfg({ rotateCredentials: true }, "New sign-in made"); } }); }
    else if (a === "saveports") { const port = Number(S.pane.querySelector(".st-port").value), pub = Number(S.pane.querySelector(".st-pub").value); saveCfg({ port, publicPort: pub }, "Saved"); }
  }
  function onChange(e) {
    if (e.target.dataset.gxk) return window.LMWGpu?.input(e.target);
    if (e.target.dataset.a === "nostorage") saveCfg({ forceNoStorage: e.target.checked }, e.target.checked ? "No-storage mode on: reload SillyTavern" : "No-storage mode off: reload SillyTavern");
    if (e.target.dataset.a === "stvimg") stvSet({ stImages: e.target.checked }, e.target.checked ? "New SillyTavern images will be encrypted" : "SillyTavern images: protection off for new images");
    if (e.target.dataset.a === "stvextra") stvSet({ stExtra: e.target.checked }, e.target.checked ? "Backgrounds and persona avatars too" : "Only generated images");
    if (e.target.dataset.a === "autostart") saveCfg({ autostart: e.target.checked }, e.target.checked ? "SillyTavern will start with the helper" : "Autostart off");
  }
  window.LMWST = {
    mount(pane) {
      S.pane = pane; pane.classList.add("st-pane");
      $("#empty")?.classList.add("hidden");
      if (!pane._stWired) { pane._stWired = true; pane.addEventListener("click", onClick); pane.addEventListener("change", onChange); }
      paint(); refresh(true); window.LMWGpu?.refresh?.(true);
    },
    repaint() { const pane = S.pane; if (!pane || !pane.isConnected || state.mode !== "st") return; const y = pane.scrollTop, py = pane.parentElement?.scrollTop; paint(); pane.scrollTop = y; if (pane.parentElement && py != null) pane.parentElement.scrollTop = py; },
    activate() { $("#empty")?.classList.add("hidden"); refresh(true); window.LMWGpu?.refresh?.(true); },
    deactivate() { S.revealed = null; schedule(); },
    refresh: () => refresh(false),
    get status() { return S.st; },
    publicBase,
  };
  // Keep the menu status fresh even outside the mode (slow poll).
  setTimeout(() => refresh(true), 2500);
};

(() => {
  // Help subtitles: sillytavern
  const HELP_SILLYTAVERN = {
    "[data-a=\"stvimg\"]": "Apply encryption to images stored by SillyTavern.",
    "[data-a=\"stvextra\"]": "Include SillyTavern background images and persona avatars in that protection.",
    "[data-a=\"autostart\"]": "Launch SillyTavern automatically whenever the helper starts.",
    "[data-a=\"nostorage\"]": "Run SillyTavern without relying on storage in this browser.",
    ".st-port": "Local port SillyTavern uses on your PC, between 1024 and 65535.",
    ".st-pub": "Choose the Tailscale Funnel port used to open SillyTavern remotely.",
  };
  window.LMWUI?.hints("sillytavern", HELP_SILLYTAVERN, "");
})();
