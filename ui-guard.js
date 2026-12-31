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
  // ---------- Editable help subtitles for editors and settings ----------
  const helpAreas = [];
  const helpControl = "input:not([type=hidden]),select,textarea";
  let helpObserver = null;
  const helpSlug = (s) => {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = ((h * 31) + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  };
  function parseHelpKey(key) {
    const m = /^(after|before|start|end|wrap|parent-before|parent-after)=>(.*)$/s.exec(key);
    const mode = m ? m[1] : "field";
    const parts = (m ? m[2] : key).split("~~");
    return { mode, selector: parts[0], text: parts[1] || "", links: parts[2] || "" };
  }
  let helpSkipRoot = null;
  function helpFind(root, selector) {
    const out = [];
    try {
      if (root.nodeType === 1 && root !== helpSkipRoot && root.matches(selector)) out.push(root);
      if (root.querySelectorAll) out.push(...root.querySelectorAll(selector));
    } catch (e) { console.warn("[help]", selector, e); }
    return out;
  }
  function helpLink(c, id) {
    const ids = (c.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
    if (!ids.includes(id)) { ids.push(id); c.setAttribute("aria-describedby", ids.join(" ")); }
  }
  function helpInScope(el, area, context) {
    if (!area.scope) return true;
    if (el.closest && el.closest(area.scope)) return true;
    return !!(context && context.closest && context.closest(area.scope));
  }
  function decorateHelp(root, context = null) {
    if (!root || !helpAreas.length) return;
    for (const area of helpAreas) {
      if (!area.combined) area.combined = [...new Set(area.entries.map((e) => e.parsed.selector))].join(",");
      // Skip areas with no matching elements in this update.
      let any = true;
      try {
        any = (root.nodeType === 1 && root !== helpSkipRoot && root.matches(area.combined)) || !!(root.querySelector && root.querySelector(area.combined));
      } catch (e) { /* individual lookups report invalid selectors */ }
      if (!any) continue;
      for (const entry of area.entries) {
        const p = entry.parsed;
        // Fast path: most streaming updates contain no matching elements.
        const found = helpFind(root, p.selector);
        if (!found.length) continue;
        let n = 0;
        for (const el of found) {
          if (!helpInScope(el, area, context)) continue;
          if (p.text) {
            const own = el.textContent.trim();
            if (!own.startsWith(p.text)) continue;
          }
          const id = "help-" + area.name + "-" + entry.hash + "-" + (n++);
          const doc = el.ownerDocument;
          const make = () => {
            const h = doc.createElement("small");
            h.className = "help-sub";
            h.id = id;
            h.setAttribute("data-help", area.name);
            h.textContent = entry.text;
            return h;
          };
          if (p.mode !== "field") {
            const anchor = p.mode.startsWith("parent-") ? el.parentElement : el;
            if (!anchor) continue;
            const attr = area.name + ":" + entry.hash;
            let existing = null;
            if (p.mode === "after" || p.mode === "parent-after") existing = anchor.nextElementSibling;
            else if (p.mode === "before" || p.mode === "parent-before") existing = anchor.previousElementSibling;
            else if (p.mode === "start") existing = anchor.firstElementChild;
            else if (p.mode === "end") existing = [...anchor.children].find((x) => x.getAttribute("data-help-anchor") === attr);
            else if (p.mode === "wrap") existing = anchor.parentElement && anchor.parentElement.classList.contains("help-wrap") ? anchor.parentElement.querySelector(".help-sub") : null;
            if (existing && existing.getAttribute("data-help-anchor") !== attr) existing = null;
            if (!existing) {
              existing = make();
              existing.setAttribute("data-help-anchor", attr);
              if (p.mode === "after" || p.mode === "parent-after") anchor.after(existing);
              else if (p.mode === "before" || p.mode === "parent-before") anchor.before(existing);
              else if (p.mode === "start") anchor.prepend(existing);
              else if (p.mode === "end") anchor.appendChild(existing);
              else if (p.mode === "wrap") {
                const w = doc.createElement("span");
                w.className = "help-wrap";
                anchor.before(w);
                const title = doc.createElement("span");
                title.className = "help-title";
                title.id = id + "-title";
                title.textContent = entry.title || anchor.getAttribute("aria-label") || anchor.getAttribute("title") || "";
                w.appendChild(title);
                w.appendChild(existing);
                w.appendChild(anchor);
                if (title.textContent && !anchor.hasAttribute("aria-labelledby") && !anchor.hasAttribute("aria-label")) anchor.setAttribute("aria-labelledby", title.id);
              }
            }
            const links = p.links ? helpFind(root, p.links) : (el.matches(helpControl) ? [el] : []);
            for (const c of links) {
              if (area.scope && !helpInScope(c, area, context)) continue;
              helpLink(c, existing.id);
            }
            continue;
          }

          const c = el;
          let label = c.closest("label");
          if (!label && c.id) {
            const sel = 'label[for="' + CSS.escape(c.id) + '"]';
            label = root.querySelector ? root.querySelector(sel) : null;
            if (!label && context) label = c.parentElement && c.parentElement.querySelector(sel);
          }
          const attr = area.name + ":" + entry.hash;
          let container = label;
          let separate = false;
          if (label && !label.contains(c)) { container = c.parentElement; separate = true; }
          if (!label) container = c.parentElement;
          if (!container) continue;

          let existing = [...container.querySelectorAll(":scope .help-sub")].find((h) => h.getAttribute("data-help-anchor") === attr);
          if (!existing && !label) {
            existing = [...container.children].find((h) => h.getAttribute("data-help-anchor") === attr) || null;
          }
          if (existing) { helpLink(c, existing.id); continue; }

          const h = make();
          h.setAttribute("data-help-anchor", attr);
          const toggle = c.matches('input[type="checkbox"],input[type="radio"]');
          if (label && !separate) {
            if (toggle) {
              // Radio choices may include their own description; keep the choice structure.
              const others = [...label.childNodes].filter((x) => x !== c);
              let body;
              if (others.length === 1 && others[0].nodeType === 1 && /^(SPAN|DIV)$/.test(others[0].nodeName)) {
                body = others[0];
              } else if (c === label.firstElementChild && others.some((x) => x.nodeType === 3 || x.nodeType === 1)) {
                body = doc.createElement("span");
                c.after(body);
                for (const x of others) body.appendChild(x);
              } else {
                body = null;
              }
              if (body) {
                // Existing one-line descriptions are replaced by the subtitle in the map.
                for (const old of [...body.querySelectorAll(":scope > small.muted, :scope > div.muted.small")]) old.remove();
                body.classList.add("help-check-body");
                const title = doc.createElement("span");
                title.className = "help-title";
                title.id = id + "-title";
                while (body.firstChild) title.appendChild(body.firstChild);
                body.appendChild(title);
                body.appendChild(h);
                label.classList.add("help-check");
                if (!c.hasAttribute("aria-label") && !c.hasAttribute("aria-labelledby")) c.setAttribute("aria-labelledby", title.id);
              } else {
                c.after(h);
              }
            } else {
              let branch = c;
              while (branch.parentNode && branch.parentNode !== label) branch = branch.parentNode;
              const leading = [];
              for (let x = label.firstChild; x && x !== branch; x = x.nextSibling) leading.push(x);
              const title = doc.createElement("span");
              title.className = "help-title";
              title.id = id + "-title";
              if (leading.some((x) => (x.textContent || "").trim())) {
                label.insertBefore(title, branch);
                for (const x of leading) title.appendChild(x);
                if (!c.hasAttribute("aria-label") && !c.hasAttribute("aria-labelledby")) c.setAttribute("aria-labelledby", title.id);
              }
              label.insertBefore(h, branch);
              label.classList.add("help-field");
            }
          } else if (separate) {
            label.after(h);
          } else {
            c.before(h);
          }
          helpLink(c, id);
        }
      }
    }
  }

  // Later updates can add controls to a section whose subtitle already exists.
  function linkLateHelp(root) {
    if (!root || !root.isConnected) return;
    let hasControls = false;
    try { hasControls = root.matches(helpControl) || !!root.querySelector(helpControl); } catch (e) {}
    if (!hasControls) return;
    for (const area of helpAreas) {
      if (!area.linked) {
        area.linked = area.entries.filter((e) => e.parsed.links);
        area.linkedSel = area.linked.map((e) => ":is(" + e.parsed.links + ")").join(",");
      }
      if (!area.linked.length) continue;
      if (!helpFind(root, area.linkedSel).length) continue;
      const base = root.closest("#rp-modal-root, .cf-panel, #lora-page, .modal, [role=dialog]") || document;
      for (const entry of area.linked) {
        const p = entry.parsed;
        const controls = helpFind(root, p.links).filter((c) => helpInScope(c, area, null));
        if (!controls.length) continue;
        const attr = area.name + ":" + entry.hash;
        const hints = [...base.querySelectorAll(".help-sub")].filter((h) => h.getAttribute("data-help-anchor") === attr);
        if (!hints.length) continue;
        for (const c of controls) {
          const ids = (c.getAttribute("aria-describedby") || "").split(/\s+/);
          if (hints.some((h) => ids.includes(h.id))) continue;
          // Prefer the closest preceding subtitle, otherwise the first one in this panel.
          let chosen = hints[0];
          for (const h of hints) {
            if (h.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING) chosen = h;
          }
          helpLink(c, chosen.id);
        }
      }
    }
  }

  function registerHelp(name, map, scope = "") {
    helpAreas.push({
      name, scope,
      entries: Object.entries(map).map(([key, text]) => ({ key, text, parsed: parseHelpKey(key), hash: helpSlug(key) }))
    });
    if (document.body) decorateHelp(document.body);
  }

  function startHelpObserver() {
    if (helpObserver || !document.body) return;
    decorateHelp(document.body);
    helpObserver = new MutationObserver((records) => {
      const roots = new Set();
      for (const r of records) {
        const t = r.target.nodeType === 1 ? r.target : r.target.parentElement;
        if (t && t.closest("#messages, #conv-list, #gallery-list")) continue;
        for (const node of r.addedNodes) {
          if (node.nodeType !== 1 || node.classList.contains("help-sub") || node.classList.contains("help-title") || node.classList.contains("help-wrap") || node.classList.contains("help-check-body")) continue;
          roots.add(node);
        }
      }
      for (const root of roots) {
        if (!root.isConnected) continue;
        let nested = false;
        for (let a = root.parentElement; a; a = a.parentElement) if (roots.has(a)) { nested = true; break; }
        if (nested) continue;
        decorateHelp(root);
        linkLateHelp(root);
      }
    });
    helpObserver.observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", startHelpObserver, { once: true });
  else startHelpObserver();

  function morph(el, html) {
    if (!el) return;
    const t = document.createElement("template");
    t.innerHTML = html;
    if (helpAreas.length) {
      // Give incoming markup copies of its ancestors so scoped selectors also match during repaints.
      const target = el.cloneNode(false);
      let top = target;
      for (let cur = el.parentElement; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
        const parent = cur.cloneNode(false);
        parent.appendChild(top);
        top = parent;
      }
      target.appendChild(t.content);
      const previous = helpSkipRoot;
      helpSkipRoot = target;
      try { decorateHelp(target, el); }
      finally { helpSkipRoot = previous; }
      while (target.firstChild) t.content.appendChild(target.firstChild);
    }
    if (!el.firstChild) { el.appendChild(t.content); return; }
    kids(el, t.content);
  }
  window.LMWUI = { morph, defer, hints: registerHelp, decorateHelp, get pointerDown() { return busy(); } };
})();
