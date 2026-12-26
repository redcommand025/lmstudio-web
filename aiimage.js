/* LM Studio Web — images the AI makes (helper 1.6.5+). Loaded the first time an image is shown or made.
 * The model calls generate_image; the helper makes the picture on ComfyUI and keeps it in the gallery / vault.
 * This file: (1) runs the tool for chats that run in this tab (POST /api/images/generate, saves the gallery row),
 * (2) shows the result under the reply as a light preview (the full image only opens in the viewer), with the prompt,
 * ↻ Regenerate and 🎨 Open in ComfyUI mode. Only ids are stored in the message; no image bytes. */
window.__startAiImage = () => {
  "use strict";
  const L = window.LMW;
  if (!L || window.LMWAiImage) return;
  const { sb, esc, toast } = L;
  const saver = () => !!window.LMWNet?.slow?.();
  const hdr = () => ({ Authorization: "Bearer " + L.helperToken() });

  // ---------- run the tool from this tab ----------
  // → { ok, content, image? }. Phases go to the run's progress bar when it is active.
  async function generate(convId, args, settings, opts = {}) {
    const base = L.rigBase;
    if (!base) return { ok: false, content: "Error: the rig helper isn't connected." };
    const run = L.runs?.get?.(convId);
    const phase = (ph) => { try { opts.onPhase?.(ph); if (run && L.isActive(run)) { L.pushPhase(run, { kind: "sampling", label: ph.label, detail: ph.detail || "" }); L.renderBar?.(); } } catch {} };
    const ctl = new AbortController();
    const outer = opts.signal || run?.ctrl?.signal;
    if (outer) { if (outer.aborted) ctl.abort(); else outer.addEventListener("abort", () => ctl.abort(), { once: true }); }
    let idle = 0; const bump = () => { clearTimeout(idle); idle = setTimeout(() => ctl.abort(), 120000); };
    let result = null;
    try {
      bump();
      const vsec = window.LMWComfy?.vaultSecret?.() || "";
      const res = await fetch(base + "/api/images/generate", { method: "POST", headers: { ...hdr(), ...(vsec ? { "X-LMW-Vault": vsec } : {}), "Content-Type": "application/json" }, body: JSON.stringify({ args, settings, convId }), signal: ctl.signal });
      if (res.status === 404 || res.status === 405) return { ok: false, content: "Error: this helper can't make images. Restart it to get version 1.6.5." };
      if (!res.ok) return { ok: false, content: "Error: the helper answered " + res.status + "." };
      const reader = res.body.getReader(), dec = new TextDecoder(); let buf = "";
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        bump(); buf += dec.decode(value, { stream: true });
        let i; while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue;
          let ev; try { ev = JSON.parse(line); } catch { continue; }
          if (ev.type === "phase") phase(ev); else if (ev.type === "result") result = ev;
        }
      }
    } catch (e) {
      if (ctl.signal.aborted && outer?.aborted) return { ok: false, content: "Error: Stopped." };
      return { ok: false, content: "Error: lost the connection to the helper while the image was being made. " + (e.message || "") };
    } finally { clearTimeout(idle); }
    if (!result) return { ok: false, content: "Error: the helper stopped answering before the image was done." };
    if (!result.ok) return { ok: false, content: result.content, comfyDown: !!result.comfyDown };
    const image = result.image && typeof result.image === "object" ? result.image : null;
    if (!image || !Array.isArray(image.images) || !image.images.length) return { ok: true, content: result.content || "Image made.", image: null };
    if (result.row && convId) {
      const { error } = await sb.from("comfy_generations").insert({ ...result.row, conversation_id: convId, status: "done" });
      if (error) { console.warn("[aiimage] gallery:", error.message); image.unsaved = true; } else image.gen = result.row.id;
    } else image.unsaved = true;
    return { ok: true, content: result.content, image };
  }

  // ---------- light previews ----------
  const cache = new Map();   // key → blob URL
  const keyOf = (im) => (im.vault ? "v:" + im.vault : `${im.type || "output"}|${im.subfolder || ""}|${im.filename}`);
  // Low data (Data saver): no preview bytes until the user taps Load on that image. Shared session set with comfy.js.
  const LD = (window.LMWLowData ||= { ok: new Set() });
  const PV = (window.LMWPreviews ||= { ok: null });   // null = unknown, true/false = helper has the preview endpoint
  const ldHeld = (im) => saver() && !!im && !LD.ok.has(keyOf(im)) && !cache.has(keyOf(im));
  async function preview(im) {
    const k = keyOf(im);
    if (cache.has(k)) return cache.get(k);
    const base = L.rigBase; let sess = window.LMWComfy?.state?.vsess || ""; if (!sess) try { sess = sessionStorage.getItem("lmw-vault-sess") || ""; } catch {}
    const cq = `filename=${encodeURIComponent(im.filename)}&subfolder=${encodeURIComponent(im.subfolder || "")}&type=${encodeURIComponent(im.type || "output")}`;
    const oldUrl = im.vault ? `${base}/api/comfyui/vault/img/${encodeURIComponent(im.vault)}?size=thumb`
      : `${base}/comfyui/view?${cq}&preview=${encodeURIComponent(saver() ? "jpeg;55" : "jpeg;75")}`;
    // Helper 1.7.1+: a downscaled preview (long edge 768 px). Older helpers answer 404 → the previous preview.
    const pvUrl = im.vault ? `${base}/api/comfyui/vault/img/${encodeURIComponent(im.vault)}?w=768` : `${base}/api/comfyui/preview?${cq}&w=768`;
    const h = { headers: { ...hdr(), ...(sess ? { "X-LMW-Vault": sess } : {}) } };
    let r = PV.ok === false ? null : await fetch(pvUrl, h).catch(() => null);
    if (r && r.status === 404 && !im.vault) { PV.ok = false; r = null; }
    if (r && r.ok) PV.ok = true;
    if (!r || (!r.ok && r.status !== 423)) r = await fetch(oldUrl, h);
    if (r.status === 423) throw Object.assign(new Error("locked"), { locked: true });
    if (!r.ok) throw Object.assign(new Error(r.status === 404 ? "gone" : "error"), { gone: r.status === 404 });
    const u = URL.createObjectURL(await r.blob()); cache.set(k, u); return u;
  }
  const io = "IntersectionObserver" in window ? new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { io.unobserve(e.target); e.target._load?.(); } }, { rootMargin: "300px" }) : null;
  function fill(btn, im, alt) {
    const img = btn.querySelector("img");
    const load = async () => {
      btn.classList.add("loading");
      try { img.src = await preview(im); img.alt = alt; btn.classList.remove("loading"); }
      catch (e) { btn.classList.remove("loading"); btn.classList.add(e.locked ? "locked" : "gone"); btn.title = e.locked ? "Locked: tap to unlock" : e.gone ? "The image is gone from the PC" : "Couldn't load the preview. Tap to retry"; btn.dataset.state = e.locked ? "🔒 Locked" : e.gone ? "Missing on PC" : "↻ Retry"; }
    };
    btn._load = load; btn._retry = () => { btn.classList.remove("locked", "gone"); delete btn.dataset.state; load(); };
    btn._vault = !!im.vault; btn._key = keyOf(im);
    if (im.vault && window.LMWComfy?.vaultLocked?.()) { btn.classList.add("locked"); btn.dataset.state = "🔒 Locked"; btn.title = "Locked: tap to unlock"; btn._vault = true; btn._key = keyOf(im); return; }
    if (ldHeld(im)) { btn.classList.add("ld-held"); btn.insertAdjacentHTML("beforeend", `<span class="ld-ph chat"><span class="ld-btn" data-ld="load">Load</span></span>`); return; }
    if (io) io.observe(btn); else load();
  }

  // The vault locked (idle timer or 🔒): protected previews leave the screen and memory, like the gallery's.
  function onLocked() {
    hideCaps();
    for (const [k, u] of [...cache]) if (k.startsWith("v:")) { URL.revokeObjectURL(u); cache.delete(k); }
    document.querySelectorAll(".ai-img .ai-fig").forEach((b) => {
      if (!b._vault) return;
      b.querySelector("img")?.removeAttribute("src");
      b.querySelector(".ld-ph")?.remove();
      b.classList.remove("gone", "loading", "ld-held"); b.classList.add("locked"); b.dataset.state = "🔒 Locked"; b.title = "Locked: tap to unlock";
    });
  }
  // Prompts hidden in the chat record (rec.priv, "hide prompts"): shown again from the gallery row while the vault is
  // open in this browser, and hidden again as soon as it locks. The decrypted text stays in memory only.
  const shown = new WeakMap();   // .ai-img element → decrypted prompt
  const isLocked = () => { const C = window.LMWComfy; return !C?.vaultOpen || !C.vaultOpen(); };
  function paintCap(el) {
    const rec = el._rec, cap = el.querySelector(".ai-prompt"); if (!cap) return;
    const open = shown.get(el);
    if (rec.priv && open && !isLocked()) {
      cap.textContent = "🖼 " + short(open, 140); cap.title = open; 
    } else if (rec.priv) {
      cap.textContent = "🔒 Prompt hidden"; cap.title = "";
    }
  }
  let capP = null;
  function refreshCaps() {
    if (capP) return capP;
    capP = (async () => {
      const els = [...document.querySelectorAll(".ai-img")].filter((el) => el._rec?.priv);
      if (!els.length) return;
      if (isLocked() && window.LMWComfy?.vaultLocked) { els.forEach(paintCap); return; }
      if (!window.LMWComfy?.recordPrompt) { try { await L.lazy.need("comfy"); } catch { return; } }
      const C = window.LMWComfy;
      if (!C?.recordPrompt || isLocked()) { els.forEach(paintCap); return; }
      for (const el of els) {
        if (!shown.has(el) && el._rec.gen) { const o = await C.recordPrompt(el._rec.gen); if (o?.positive) shown.set(el, o.positive); }
        if (isLocked()) break;
        paintCap(el);
      }
      if (isLocked()) els.forEach(paintCap);
    })().finally(() => { capP = null; });
    return capP;
  }
  function hideCaps() { document.querySelectorAll(".ai-img").forEach((el) => { if (el._rec?.priv) { shown.delete(el); paintCap(el); } }); }

  function onUnlocked() {
    refreshCaps();
    document.querySelectorAll(".ai-img .ai-fig.locked").forEach((b) => {
      if (saver() && !cache.has(b._key) && !LD.ok.has(b._key)) {   // low data: back to a Load placeholder, no fetch
        b.classList.remove("locked"); delete b.dataset.state; b.title = "";
        b.classList.add("ld-held"); b.insertAdjacentHTML("beforeend", `<span class="ld-ph chat"><span class="ld-btn" data-ld="load">Load</span></span>`);
        return;
      }
      b._retry?.();
    });
  }

  // ---------- the inline block ----------
  const short = (s, n) => { s = String(s || "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
  function build(rec, convId) {
    const n = Math.min((rec.images || []).length, 4);
    const el = document.createElement("div");
    el.className = "ai-img"; el._rec = rec; el._conv = convId;
    el.dataset.key = rec.gen || keyOf(rec.images[0] || {});
    const bits = [rec.seed != null ? `seed ${rec.seed}` : "", rec.w && rec.h ? `${rec.w}×${rec.h}` : "", rec.ckpt ? String(rec.ckpt).replace(/\.(safetensors|ckpt)$/i, "") : "", rec.loras?.length ? "LoRA " + rec.loras.map((x) => String(x).replace(/\.(safetensors|pt)$/i, "")).join(", ") : ""].filter(Boolean);
    el.innerHTML = `<div class="ai-figs n${n}">${rec.images.slice(0, 4).map((im, i) => { const ar = ldHeld(im) && Number(im.w || rec.w) > 0 && Number(im.h || rec.h) > 0 ? ` style="aspect-ratio:${Number(im.w || rec.w)} / ${Number(im.h || rec.h)}"` : ""; return `<button type="button" class="ai-fig" data-a="view" data-i="${i}" aria-label="Open image ${i + 1}"${ar}><img alt="" decoding="async" /></button>`; }).join("")}</div>
      <div class="ai-cap"><span class="ai-prompt" title="${rec.priv ? "" : esc(rec.prompt || "")}">${rec.priv ? "🔒 Prompt hidden" : "🖼 " + esc(short(rec.prompt, 140))}</span><span class="ai-meta muted">${esc(bits.join(" · "))}${rec.unsaved ? " · not saved to the gallery" : ""}</span></div>
      <div class="ai-acts">${rec.priv ? "" : `<button type="button" class="ma-btn" data-a="regen" title="Make another one with the same prompt">↻ Regenerate</button>`}<button type="button" class="ma-btn" data-a="comfy" title="Load this into ComfyUI mode">🎨 Open in ComfyUI mode</button></div>
      <div class="ai-status muted small" role="status"></div>`;
    el.querySelectorAll(".ai-fig").forEach((b, i) => fill(b, rec.images[i], short(rec.prompt, 80)));
    if (rec.priv) setTimeout(refreshCaps, 0);
    el.addEventListener("click", (e) => onClick(e, el));
    return el;
  }
  async function needComfy() { if (!window.LMWComfy?.openRecord) { toast("Loading the image viewer…"); await L.lazy.need("comfy"); } return window.LMWComfy; }
  async function onClick(e, el) {
    const ld = e.target.closest('[data-ld="load"]');
    const b = ld || e.target.closest("[data-a]"); if (!b) return;
    const rec = el._rec, convId = el._conv, st = el.querySelector(".ai-status");
    try {
      if (ld) {
        const i = Number(b.closest(".ai-fig")?.dataset.i) || 0, im = rec.images[i], fig = b.closest(".ai-fig");
        if (!im || window.LMWComfy?.vaultLocked?.()) return;   // a locked vault stays locked; Load never unlocks
        LD.ok.add(keyOf(im));
        fig.classList.remove("ld-held"); fig.querySelector(".ld-ph")?.remove();
        fig._load?.();
        return;
      }
      if (b.dataset.a === "view") {
        if (b.classList.contains("gone") && !b.classList.contains("locked")) return;
        if (b.dataset.state === "↻ Retry") return b._retry();
        const C = await needComfy(); await C.openRecord(rec, Number(b.dataset.i) || 0, convId);
        if (b.classList.contains("locked") && !C.vaultLocked?.()) onUnlocked();
        return;
      }
      if (b.dataset.a === "comfy") {
        await L.setMode("comfy"); const C = await needComfy();
        if (await C.reuseRecord(rec, convId)) toast("Loaded into ComfyUI mode. Press 🎨 to run.");
        return;
      }
      if (b.dataset.a === "regen") {
        if (el.dataset.busy) return;
        el.dataset.busy = "1"; b.disabled = true; st.textContent = "Starting…";
        const args = { prompt: rec.prompt, negative_prompt: rec.negative || undefined, width: rec.w, height: rec.h, count: rec.n || rec.images.length, loras: (rec.loras || []).map((name) => ({ name })) };
        const r = await generate(convId, args, window.LMWLong?.imageSettings?.() || {}, { onPhase: (ph) => { st.textContent = ph.label + (ph.detail ? " · " + ph.detail : ""); } });
        delete el.dataset.busy; b.disabled = false;
        if (!r.ok) { st.textContent = r.content.replace(/^Error:\s*/, ""); st.classList.add("err-text"); return; }
        st.textContent = ""; st.classList.remove("err-text");
        if (!r.image) { st.textContent = "The helper finished but sent no picture back."; return; }
        const nb = build(r.image, convId); el.after(nb);
        const row = el.closest(".row"), msg = row?._msg;   // keep it with the reply (ids only)
        if (msg?.id) { const tools = [...(msg.meta?.tools || []), { name: "generate_image", label: "Image: " + short(rec.prompt, 70), ok: true, image: r.image }]; msg.meta = { ...(msg.meta || {}), tools }; sb.from("messages").update({ meta: msg.meta }).eq("id", msg.id).then(({ error }) => error && console.warn("[aiimage]", error.message)); }
      }
    } catch (err) { delete el.dataset.busy; b.disabled = false; toast(err.message || String(err), true); }
  }
  // Add a block to a reply's bubble (once per image set), or into any element (an agent tool card).
  function mountIn(host, rec, convId) {
    if (!host || !rec?.images?.length) return null;
    const key = rec.gen || keyOf(rec.images[0]);
    for (const x of host.querySelectorAll(":scope > .ai-img")) if (x.dataset.key === key) return x;
    const el = build(rec, convId); host.appendChild(el); return el;
  }
  function mount(row, rec, convId) { return mountIn(row?.querySelector(".bubble"), rec, convId); }

  // Data saver toggled: held previews become Load placeholders; turning it off loads the ones still waiting.
  function ldRefresh() {
    document.querySelectorAll(".ai-img .ai-fig").forEach((b) => {
      if (b.classList.contains("locked") || b.classList.contains("gone")) return;
      const has = !!b.querySelector("img")?.getAttribute("src");
      const allowed = !saver() || LD.ok.has(b._key) || cache.has(b._key);
      if (!allowed && !has) { if (!b.querySelector(".ld-ph")) { b.classList.add("ld-held"); b.insertAdjacentHTML("beforeend", `<span class="ld-ph chat"><span class="ld-btn" data-ld="load">Load</span></span>`); } }
      else if (allowed && b.classList.contains("ld-held")) { b.classList.remove("ld-held"); b.querySelector(".ld-ph")?.remove(); b._load?.(); }
    });
  }
  document.querySelector("#set-datasaver")?.addEventListener("change", () => setTimeout(ldRefresh, 0));
  try { navigator.connection?.addEventListener?.("change", () => setTimeout(ldRefresh, 0)); } catch {}
  window.LMWAiImage = { generate, mount, mountIn, onLocked, onUnlocked, ldRefresh };
};
