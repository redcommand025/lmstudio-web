/* Keeps taps, typing and focus alive while the page repaints itself (site 1.7.26). Loaded before app.js.
 * Several panels (the LoRA page and Create LoRA, the ComfyUI strip and settings, SillyTavern) rebuild their HTML whenever a
 * poll answers (download ticks, GPU numbers, Create LoRA's long poll). Replacing innerHTML threw away the element under the
 * finger between pointerdown and click (the tap did nothing: tabs, Gather pictures, Save), reset the caret and broke phone
 * keyboards mid-word, closed open <details> and dropdowns. Two fixes, both tiny:
 *  - LMWUI.morph(el, html) patches the existing DOM to match the new HTML: unchanged nodes are left alone, a focused field is
 *    never touched, typed drafts survive, and an element that only changed its text stays the same element.
 *  - LMWUI.defer(key, fn) holds a background repaint while a pointer is down and runs it right after the click.
 * No storage, no dialogs, a few hundred bytes minified. */
(() => {
  "use strict";
  // ---------- pointer guard ----------
  const HOLD = 2500;                       // a press longer than this no longer holds repaints (lost pointerup safety)
  const G = { down: 0, q: new Map(), t: 0 };
  const busy = () => G.down > 0 && Date.now() - G.down < HOLD;
  function flush() {
    clearTimeout(G.t); G.t = 0;
    if (busy()) { G.t = setTimeout(flush, HOLD); return; }
    const fns = [...G.q.values()]; G.q.clear();
    for (const f of fns) { try { f(); } catch (e) { console.warn("[ui] deferred repaint", e); } }
  }
  function release() {
    if (!G.down) return;
    G.down = 0;
    // pointerup → mouseup → click run first; the held repaints follow.
    clearTimeout(G.t); G.t = G.q.size ? setTimeout(flush, 40) : 0;
  }
  document.addEventListener("pointerdown", (e) => { if (e.isPrimary !== false && e.button <= 0) G.down = Date.now(); }, true);
  for (const ev of ["pointerup", "pointercancel", "dragstart"]) document.addEventListener(ev, release, true);
  window.addEventListener("blur", release);
  // Run fn now, or (while a pointer is down) once right after the click. The latest fn per key wins. Returns true if it ran.
  function defer(key, fn) {
    if (!busy()) { fn(); return true; }
    G.q.set(key, fn);
    if (!G.t) G.t = setTimeout(flush, HOLD);
    return false;
  }

  // ---------- morph ----------
  const KEYS = ["id", "data-key", "data-id", "data-j", "data-n"];
  function keyOf(n) {
    if (n.nodeType !== 1) return "";
    for (const k of KEYS) { const v = n.getAttribute(k); if (v != null) return k + "=" + v; }
    return "";
  }
  const same = (a, b) => !!a && !!b && a.nodeType === b.nodeType && a.nodeName === b.nodeName && keyOf(a) === keyOf(b);
  const isField = (n) => n.nodeName === "INPUT" || n.nodeName === "TEXTAREA" || n.nodeName === "SELECT";
  function syncAttrs(a, b, focused) {
    const tag = a.nodeName;
    for (const { name, value } of [...b.attributes]) {
      if (a.getAttribute(name) === value) continue;
      if (tag === "DETAILS" && name === "open") continue;          // the reader's open/closed choice wins
      if (focused && name === "value") continue;                    // never touch what is being typed
      a.setAttribute(name, value);
      if (!focused && tag === "INPUT" && name === "value") a.value = value;
      if (!focused && tag === "INPUT" && name === "checked") a.checked = true;
      if (tag === "OPTION" && name === "selected") a.selected = true;
    }
    for (const { name } of [...a.attributes]) {
      if (b.hasAttribute(name)) continue;
      if (tag === "DETAILS" && name === "open") continue;
      if (focused) continue;                                        // keep aria-expanded & co. set by the autocomplete
      a.removeAttribute(name);
      if (tag === "INPUT" && name === "value") a.value = "";
      if (tag === "INPUT" && name === "checked") a.checked = false;
      if (tag === "OPTION" && name === "selected") a.selected = false;
    }
  }
  function patch(a, b) {
    if (a.nodeType !== 1) { if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue; return; }
    if (a.isEqualNode(b)) return;
    const focused = a === document.activeElement;
    syncAttrs(a, b, focused);
    if (a.nodeName === "TEXTAREA") {
      const nv = b.textContent;
      if (!focused && a.defaultValue !== nv) { a.defaultValue = nv; a.value = nv; }
      return;
    }
    if (a.nodeName === "SELECT" && focused) return;                // an open picker on a phone would close
    kids(a, b);
  }
  function kids(from, to) {
    let cur = from.firstChild;
    let nn = to.firstChild;
    while (nn) {
      const next = nn.nextSibling;
      if (same(cur, nn)) { patch(cur, nn); cur = cur.nextSibling; nn = next; continue; }
      const k = keyOf(nn);
      let m = null;
      if (k) for (let x = cur; x; x = x.nextSibling) if (same(x, nn)) { m = x; break; }
      if (m) { from.insertBefore(m, cur); patch(m, nn); nn = next; continue; }
      if (cur && same(cur.nextSibling, nn) && !(cur.contains && cur.contains(document.activeElement))) {   // one node went away
        const gone = cur; cur = cur.nextSibling; from.removeChild(gone); continue;
      }
      from.insertBefore(nn, cur);                                   // new node (moved out of the template)
      nn = next;
    }
    while (cur) { const n = cur.nextSibling; from.removeChild(cur); cur = n; }
  }
  // Make el's children match html, keeping every node that can be kept.
  function morph(el, html) {
    if (!el) return;
    const t = document.createElement("template");
    t.innerHTML = html;
    if (!el.firstChild) { el.appendChild(t.content); return; }
    kids(el, t.content);
  }
  window.LMWUI = { morph, defer, get pointerDown() { return busy(); } };
})();
