/* LM Studio Web — Unified Chat & Feed View (v2.4.0)
 * Shared by Chat, Agent, and Image/Video/Music (ComfyUI) feeds:
 *  - Deterministic scroll state machine (FOLLOW vs ANCHORED) with ResizeObserver + media-load compensation
 *  - Floating jump-to-bottom button (#scroll-bottom-btn) with optional unread dot
 *  - Unified recent-first pagination (24 items/page, same-timestamp-safe cursor, steady prepend anchor)
 *  - Incremental, glitch-free assistant & step-bubble rendering (preserves <details> toggles & open tool panels)
 */
(function () {
  "use strict";

  const ITEM_SEL = ".row, .cf-card, .agent-row";
  const MSG_PAGE = 24;

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  const stripRefMd = (t) => String(t || "").replace(/!\[[^\]\n]*\]\(\s*<?ref:ref_\d{1,6}>?(?:\s+"[^"]*")?\s*\)/gi, "");
  const stripThink = (t) => String(t || "").replace(/<think>[\s\S]*?(<\/think>|$)/g, "").trim();

  function renderMarkdown(text) {
    text = stripRefMd(text);
    let html = "";
    const re = /<think>([\s\S]*?)(<\/think>|$)/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
      html += window.DOMPurify.sanitize(window.marked.parse(text.slice(last, m.index)));
      const done = m[2] === "</think>";
      html += `<details class="think"${done ? "" : " open"}><summary>${done ? "Thought process" : "Thinking…"}</summary><div class="think-body">${esc(m[1].trim())}</div></details>`;
      last = m.index + m[0].length;
      if (!m[0].length) break;
    }
    html += window.DOMPurify.sanitize(window.marked.parse(text.slice(last)));
    return html;
  }

  // ---------- Ordered step bubbles (thoughts + tool calls + image prompts) ----------
  const stepIcon = (n) => (
    n === "generate_image" ? "🖼 " :
    /^(remember|forget|save_memory|memory|list_memor)/.test(n) ? "🧠 " :
    /^(web_search|web_browse|search_images|grab_image)$/.test(n) ? "🌐 " : "🔧 "
  );

  function thinkLabel(idx, total, liveOpen) {
    if (liveOpen) return total > 1 ? `Thinking… · ${idx}` : "Thinking…";
    return total > 1 ? `Thought process · ${idx}` : "Thought process";
  }

  function thinkHtml(text, idx, total, open) {
    const label = thinkLabel(idx, total, false);
    return `<details class="think"${open ? " open" : ""}><summary>${label}</summary><div class="think-body">${esc(String(text || "").trim())}</div></details>`;
  }

  function toolStepHtml(s) {
    const img = s.name === "generate_image" || s.image;
    const label = img ? (s.ok === false ? s.label || "Image failed" : "Image prompt") : s.label || s.name;
    return `<div class="step-tool${s.ok === false ? " bad" : ""}"><button type="button" class="step-chip${img ? " is-image" : ""}" aria-expanded="false" title="${img ? "Show the prompt used" : "Show the command and result"}"><span class="step-ico" aria-hidden="true">${stepIcon(s.name)}</span><span class="step-label">${esc(label)}</span><span class="step-chev" aria-hidden="true">▸</span></button><div class="step-detail hidden"></div></div>`;
  }

  function fillStepDetail(box, s) {
    const img = s.name === "generate_image" || s.image;
    if (img) {
      const p = s.priv ? "" : String(s.prompt || "");
      box.innerHTML = `<div class="step-h">Prompt</div><pre class="step-pre">${esc(p || (s.priv ? "Prompt hidden (Privacy Lock hides prompts)." : s.ok === false ? String(s.result || "The image failed.") : "No prompt was recorded for this image."))}</pre>${s.ok === false && p ? `<div class="step-h">Result</div><pre class="step-pre">${esc(s.result || "")}</pre>` : ""}`;
    } else {
      box.innerHTML = `<div class="step-h">Command</div><pre class="step-pre"><b>${esc(s.name || "tool")}</b>${s.args && s.args !== "{}" ? String.fromCharCode(10) + esc(s.args) : ""}</pre><div class="step-h">Result</div><pre class="step-pre">${esc(s.result || "(no output recorded)")}</pre>`;
    }
  }

  function legacySteps(m) {
    const tools = Array.isArray(m?.meta?.tools) ? m.meta.tools : [];
    if (!tools.length) return null;
    const out = [];
    for (const t of tools) {
      out.push({
        k: "tool",
        name: t.name || "",
        label: t.label,
        ok: t.ok !== false,
        legacy: true,
        ...(t.name === "generate_image" || t.image ? { image: true, prompt: t.image?.priv ? "" : String(t.image?.prompt || ""), priv: !!t.image?.priv } : {}),
      });
    }
    return out.length ? out : null;
  }

  function renderSteps(m, live) {
    const steps = Array.isArray(m?.meta?.steps) && m.meta.steps.length ? m.meta.steps : null;
    if (steps) {
      const total = steps.filter((s) => s.k === "think").length;
      let ti = 0, html = "";
      const lastIdx = steps.length - 1;
      steps.forEach((s, i) => {
        if (s.k === "think") { ti++; html += thinkHtml(s.text, ti, total, !!(live && s.open && i === lastIdx)); }
        else if (s.k === "text") html += `<div class="step-text md-part">${renderMarkdown(s.text || "")}</div>`;
        else if (s.k === "tool") html += toolStepHtml(s);
      });
      return { html, steps };
    }
    const lg = legacySteps(m);
    if (lg) return { html: lg.map((s) => toolStepHtml(s)).join(""), steps: lg, legacy: true };
    return null;
  }

  // Incremental DOM patch for step-based assistant bubbles (avoids destroying completed thoughts/tools on every token).
  function patchStepNodes(mdEl, steps, live) {
    const totalThink = steps.filter((s) => s.k === "think").length;
    const lastIdx = steps.length - 1;
    let ti = 0;

    // If previous content wasn't step-managed (e.g. plain markdown transitioning into steps), start clean.
    if (mdEl.dataset.stepMode !== "steps") {
      mdEl.replaceChildren();
      mdEl.dataset.stepMode = "steps";
    }

    // Remove extra trailing nodes if a retry shortened the steps list.
    while (mdEl.children.length > steps.length) mdEl.lastElementChild.remove();

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      let cur = mdEl.children[i] || null;

      if (s.k === "think") {
        ti++;
        const wantOpen = !!(live && s.open && i === lastIdx);
        const label = thinkLabel(ti, totalThink, false);
        const text = String(s.text || "").trim();
        if (!cur || cur.tagName !== "DETAILS" || !cur.classList.contains("think")) {
          const d = document.createElement("details");
          d.className = "think";
          if (wantOpen) d.open = true;
          d.innerHTML = `<summary>${label}</summary><div class="think-body"></div>`;
          d.querySelector(".think-body").textContent = text;
          d.dataset.sig = text;
          d.dataset.autoOpen = wantOpen ? "1" : "0";
          if (cur) mdEl.replaceChild(d, cur); else mdEl.appendChild(d);
        } else {
          const sum = cur.querySelector(":scope > summary");
          if (sum && sum.textContent !== label) sum.textContent = label;
          if (cur.dataset.sig !== text) {
            cur.dataset.sig = text;
            const body = cur.querySelector(":scope > .think-body");
            if (body) body.textContent = text;
          }
          // Respect manual user toggle; only auto-open/close if the user hasn't explicitly toggled this bubble.
          if (!cur.dataset.userToggle) {
            const prevAuto = cur.dataset.autoOpen === "1";
            if (wantOpen !== prevAuto) {
              cur.dataset.progToggle = "1";
              cur.open = wantOpen;
              cur.dataset.autoOpen = wantOpen ? "1" : "0";
              delete cur.dataset.progToggle;
            }
          }
        }
      } else if (s.k === "text") {
        const raw = String(s.text || "");
        if (!cur || !cur.classList.contains("step-text")) {
          const div = document.createElement("div");
          div.className = "step-text md-part";
          div.dataset.sig = raw;
          div.innerHTML = renderMarkdown(raw);
          if (cur) mdEl.replaceChild(div, cur); else mdEl.appendChild(div);
        } else if (cur.dataset.sig !== raw) {
          cur.dataset.sig = raw;
          cur.innerHTML = renderMarkdown(raw);
        }
      } else if (s.k === "tool") {
        const img = s.name === "generate_image" || s.image;
        const label = img ? (s.ok === false ? s.label || "Image failed" : "Image prompt") : s.label || s.name;
        const sig = JSON.stringify([s.name, label, s.ok !== false, !!s.priv, s.prompt || "", s.args || "", s.result || ""]);
        if (!cur || !cur.classList.contains("step-tool")) {
          const tpl = document.createElement("template");
          tpl.innerHTML = toolStepHtml(s);
          const el = tpl.content.firstElementChild;
          el._step = s;
          el.dataset.sig = sig;
          if (cur) mdEl.replaceChild(el, cur); else mdEl.appendChild(el);
        } else {
          cur._step = s;
          if (cur.dataset.sig !== sig) {
            cur.dataset.sig = sig;
            cur.classList.toggle("bad", s.ok === false);
            const lbl = cur.querySelector(".step-label");
            if (lbl) lbl.textContent = label;
            const d = cur.querySelector(".step-detail");
            if (d && !d.classList.contains("hidden")) fillStepDetail(d, s);
          }
        }
      }
    }
  }

  // Patch plain markdown while preserving any user-toggled inline <details class="think"> states.
  function patchPlainMarkdown(mdEl, text) {
    const raw = String(text || "");
    if (mdEl.dataset.stepMode === "plain" && mdEl.dataset.plainSig === raw) return;
    // Snapshot user-toggled think states before replacing HTML.
    const prevThinks = [...mdEl.querySelectorAll("details.think")].map((d) => ({
      open: d.open,
      user: d.dataset.userToggle || "",
    }));
    mdEl.dataset.stepMode = "plain";
    mdEl.dataset.plainSig = raw;
    mdEl.innerHTML = renderMarkdown(raw);
    const nextThinks = [...mdEl.querySelectorAll("details.think")];
    nextThinks.forEach((d, i) => {
      const prev = prevThinks[i];
      if (!prev) return;
      if (prev.user) {
        d.dataset.userToggle = prev.user;
        d.dataset.progToggle = "1";
        d.open = prev.user === "open";
        delete d.dataset.progToggle;
      } else if (prev.open && !d.open) {
        d.dataset.progToggle = "1";
        d.open = true;
        delete d.dataset.progToggle;
      }
    });
  }

  function paintAssistant(row, m, live, onInlineGrabs) {
    const mdEl = row && row.querySelector(".md");
    if (!mdEl) return;
    const bubble = row.querySelector(".bubble");
    const hasSteps = Array.isArray(m?.meta?.steps) && m.meta.steps.length > 0;
    const lg = !hasSteps ? legacySteps(m) : null;
    const hasAnySteps = hasSteps || !!lg;

    const chips = bubble?.querySelector(":scope > .ctx-chips");
    if (chips) {
      chips.classList.toggle("steps-hidden", hasAnySteps);
      if (hasAnySteps) {
        chips.querySelectorAll(".ctx-chip").forEach((c) => c.classList.toggle("step-keep", /reference/i.test(c.textContent || "")));
      }
    }

    if (hasSteps) {
      mdEl._steps = m.meta.steps;
      patchStepNodes(mdEl, m.meta.steps, !!live);
    } else if (lg) {
      mdEl._steps = lg;
      if (mdEl.dataset.stepMode !== "legacy" || mdEl.dataset.plainSig !== String(m.content || "")) {
        const openIdx = [...mdEl.querySelectorAll(".step-tool")].map((el, i) => (el.querySelector(".step-chip")?.getAttribute("aria-expanded") === "true" ? i : -1)).filter((i) => i >= 0);
        mdEl.dataset.stepMode = "legacy";
        mdEl.dataset.plainSig = String(m.content || "");
        mdEl.innerHTML = lg.map((s) => toolStepHtml(s)).join("") + renderMarkdown(m.content || "");
        mdEl.querySelectorAll(".step-tool").forEach((el, i) => {
          const s = lg[i];
          el._step = s;
          if (openIdx.includes(i)) {
            const b = el.querySelector(".step-chip"), d = el.querySelector(".step-detail");
            b.setAttribute("aria-expanded", "true");
            el.classList.add("open");
            d.classList.remove("hidden");
            fillStepDetail(d, s);
          }
        });
      }
    } else {
      mdEl._steps = null;
      patchPlainMarkdown(mdEl, m.content || "");
    }

    if (onInlineGrabs) onInlineGrabs(row, m);
  }

  // Track manual <details class="think"> toggles so streaming never overrides the user.
  document.addEventListener("toggle", (e) => {
    const d = e.target;
    if (!d || d.tagName !== "DETAILS" || !d.classList.contains("think")) return;
    if (d.dataset.progToggle === "1") return;
    d.dataset.userToggle = d.open ? "open" : "closed";
  }, true);

  // Single delegated click handler for step tool / image prompt bubbles.
  document.addEventListener("click", (e) => {
    const b = e.target.closest?.(".step-chip");
    if (!b) return;
    const el = b.closest(".step-tool");
    const d = el?.querySelector(".step-detail");
    if (!el || !d) return;
    const open = b.getAttribute("aria-expanded") !== "true";
    b.setAttribute("aria-expanded", open ? "true" : "false");
    el.classList.toggle("open", open);
    d.classList.toggle("hidden", !open);
    if (open) fillStepDetail(d, el._step || {});
  });

  // ---------- Unified Scroll State Machine + Jump-to-Bottom Button ----------
  const scroller = {
    box: null,
    btn: null,
    pane: null,
    mode: "follow",        // "follow" | "anchored"
    enabled: true,         // false in SillyTavern or non-chat views
    hasNew: false,
    settling: false,       // true briefly after pinBottom so pagination doesn't fire prematurely
    jumping: false,        // true while smooth-scrolling from jump-to-bottom click
    writing: 0,            // depth of our own programmatic scrollTop writes
    lastSetTop: -1,
    restoreRaf: 0,
    settleTimer: 0,
    jumpTimer: 0,
    ro: null,
    boxRo: null,
    lastHeight: 0,
    lastTop: 0,
    _anchor: null,
    topCallbacks: new Set(),

    init(boxEl, btnEl) {
      if (this.box === boxEl && boxEl) return;
      this.box = boxEl;
      this.btn = btnEl || document.getElementById("scroll-bottom-btn");
      if (!boxEl) return;

      const cancelAuto = () => {
        if (this.restoreRaf) { cancelAnimationFrame(this.restoreRaf); this.restoreRaf = 0; }
        if (this.jumping) { this.jumping = false; clearTimeout(this.jumpTimer); }
      };

      // Genuine user scroll input immediately disengages smooth jump / pending restore.
      boxEl.addEventListener("wheel", (e) => {
        cancelAuto();
        if (e.deltaY < 0 && this.distFromBottom() >= 0) this._enterAnchored();
      }, { passive: true });
      boxEl.addEventListener("touchstart", cancelAuto, { passive: true });
      boxEl.addEventListener("pointerdown", cancelAuto, { passive: true });
      boxEl.addEventListener("keydown", (e) => {
        if (["PageUp", "ArrowUp", "Home"].includes(e.key)) { cancelAuto(); this._enterAnchored(); }
      }, { passive: true });

      boxEl.addEventListener("scroll", () => {
        if (this.writing > 0) {
          this.lastTop = boxEl.scrollTop;
          return;
        }
        // Ignore browser-queued scroll event immediately following our own write.
        if (this.lastSetTop >= 0 && Math.abs(boxEl.scrollTop - this.lastSetTop) <= 2) {
          this.lastSetTop = -1;
          this.lastTop = boxEl.scrollTop;
          this.syncButton();
          return;
        }
        this.lastSetTop = -1;

        const dist = this.distFromBottom();
        if (this.jumping) {
          if (dist <= 12) {
            this.jumping = false;
            clearTimeout(this.jumpTimer);
            this.mode = "follow";
            this.hasNew = false;
          }
          this.lastTop = boxEl.scrollTop;
          this.syncButton();
          return;
        }

        if (dist <= 28) {
          this.mode = "follow";
          this.hasNew = false;
          this._anchor = null;
        } else if (dist > 36) {
          this.mode = "anchored";
          this.settling = false;
          this._anchor = this._pickAnchor();
        }

        this.lastTop = boxEl.scrollTop;
        this.syncButton();

        if (this.mode === "anchored" && !this.settling && boxEl.scrollTop < 260) {
          for (const cb of this.topCallbacks) {
            try { cb(); } catch {}
          }
        }
      }, { passive: true });

      // Media load (images/videos) inside #messages: keep bottom pinned in FOLLOW, or keep anchor steady in ANCHORED.
      boxEl.addEventListener("load", (e) => {
        const t = e.target;
        if (!t || (t.tagName !== "IMG" && t.tagName !== "VIDEO")) return;
        if (this.mode === "follow") {
          this._snapBottom();
        } else if (!this.jumping) {
          this._keepAnchor();
        }
        this.syncButton();
      }, true);

      if ("ResizeObserver" in window) {
        this.ro = new ResizeObserver(() => {
          if (!this.box) return;
          const h = this.box.scrollHeight;
          const delta = h - this.lastHeight;
          this.lastHeight = h;
          if (this.mode === "follow") {
            this._snapBottom();
          } else if (delta !== 0 && !this.jumping && !this.writing) {
            this._keepAnchor();
            this.syncButton();
          }
        });
        this.boxRo = new ResizeObserver(() => {
          if (!this.box) return;
          if (this.mode === "follow") this._snapBottom();
          this.syncButton();
        });
        this.boxRo.observe(boxEl);
      }

      if (this.btn) {
        this.btn.addEventListener("click", () => this.jumpToBottom());
      }
      this.syncButton();
    },

    _enterAnchored() {
      if (this.mode !== "anchored") {
        this.mode = "anchored";
        this.settling = false;
        this._anchor = this._pickAnchor();
      }
    },

    _pickAnchor(excludeEl) {
      const b = this.box;
      if (!b) return null;
      const top = b.getBoundingClientRect().top;
      for (const el of b.querySelectorAll(ITEM_SEL)) {
        if (el === excludeEl) continue;
        const r = el.getBoundingClientRect();
        if (r.bottom > top + 1) {
          return { el, off: r.top - top, msg: el._msg || null, id: el.dataset?.id || null };
        }
      }
      return null;
    },

    _keepAnchor() {
      const b = this.box, a = this._anchor;
      if (!b || !a || !a.el || !a.el.isConnected) return;
      const delta = a.el.getBoundingClientRect().top - b.getBoundingClientRect().top - a.off;
      if (Math.abs(delta) > 0.5) {
        this._writeTop(b.scrollTop + delta);
      }
    },

    distFromBottom() {
      const b = this.box;
      if (!b) return 0;
      return Math.max(0, b.scrollHeight - b.scrollTop - b.clientHeight);
    },

    _writeTop(top) {
      const b = this.box;
      if (!b) return;
      const clamped = Math.max(0, Math.min(top, Math.max(0, b.scrollHeight - b.clientHeight)));
      this.writing++;
      const prev = b.style.scrollBehavior;
      b.style.scrollBehavior = "auto";
      b.scrollTop = clamped;
      b.style.scrollBehavior = prev;
      this.lastSetTop = b.scrollTop;
      this.lastTop = b.scrollTop;
      this.lastHeight = b.scrollHeight;
      this.writing--;
    },

    _snapBottom() {
      const b = this.box;
      if (!b) return;
      this._writeTop(b.scrollHeight);
      this.syncButton();
    },

    observePane(pane) {
      if (this.ro && this.pane && this.pane !== pane) {
        try { this.ro.unobserve(this.pane); } catch {}
      }
      this.pane = pane || null;
      if (this.ro && pane) {
        try { this.ro.observe(pane); } catch {}
      }
      if (this.box) this.lastHeight = this.box.scrollHeight;
    },

    setEnabled(on) {
      this.enabled = !!on;
      this.syncButton();
    },

    syncButton() {
      const btn = this.btn, b = this.box;
      if (!btn || !b) return;
      const dist = this.distFromBottom();
      const threshold = Math.max(b.clientHeight * 0.85, 360);
      const scrollable = b.scrollHeight > b.clientHeight + 80;
      const curShown = btn.classList.contains("visible");
      let show = false;
      if (this.enabled && scrollable && this.mode === "anchored") {
        show = curShown ? dist > 80 : dist > threshold;
      }
      btn.classList.toggle("visible", show);
      btn.classList.toggle("has-new", show && this.hasNew);
      if (show) {
        btn.removeAttribute("hidden");
        btn.setAttribute("aria-hidden", "false");
        btn.tabIndex = 0;
      } else {
        btn.setAttribute("aria-hidden", "true");
        btn.tabIndex = -1;
      }
    },

    // Engage FOLLOW mode and snap to the very bottom (used on opening/switching chats).
    pinBottom(pane) {
      if (pane) this.observePane(pane);
      if (this.restoreRaf) { cancelAnimationFrame(this.restoreRaf); this.restoreRaf = 0; }
      this.jumping = false;
      clearTimeout(this.jumpTimer);
      this.mode = "follow";
      this.hasNew = false;
      this.settling = true;
      this._snapBottom();
      clearTimeout(this.settleTimer);
      requestAnimationFrame(() => {
        if (this.mode === "follow") this._snapBottom();
        requestAnimationFrame(() => {
          if (this.mode === "follow") this._snapBottom();
          this.settling = false;
        });
      });
      this.settleTimer = setTimeout(() => { this.settling = false; }, 350);
    },

    // Called when streaming content / new items arrive. Never interrupts an anchored user.
    followIfAtBottom(pane, opts) {
      if (pane && (!pane.isConnected || this.pane !== pane)) return;
      if (this.mode === "follow") {
        this._snapBottom();
      } else if (!opts || opts.notifyNew !== false) {
        this.hasNew = true;
        this.syncButton();
      }
    },

    // Smoothly (or instantly if far away) jump to the bottom and resume FOLLOW mode.
    jumpToBottom(opts) {
      const b = this.box;
      if (!b) return;
      if (this.restoreRaf) { cancelAnimationFrame(this.restoreRaf); this.restoreRaf = 0; }
      this.hasNew = false;
      this.mode = "follow";
      const dist = this.distFromBottom();
      const reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const instant = !!(opts && opts.instant) || reduced || dist > 3000 || dist <= 4;
      if (instant) {
        this.jumping = false;
        clearTimeout(this.jumpTimer);
        this._snapBottom();
        return;
      }
      this.jumping = true;
      clearTimeout(this.jumpTimer);
      this.syncButton();
      try {
        b.scrollTo({ top: b.scrollHeight, behavior: "smooth" });
      } catch {
        this._snapBottom();
        this.jumping = false;
        return;
      }
      this.jumpTimer = setTimeout(() => {
        if (this.jumping) {
          this.jumping = false;
          if (this.mode === "follow") this._snapBottom();
        }
      }, 700);
    },

    // Capture a steady visual anchor before mutating DOM (prepend pagination, delete, repaint).
    captureScroll(excludeEl) {
      const b = this.box;
      if (!b) return null;
      const top = b.getBoundingClientRect().top;
      let anchor = null;
      const items = b.querySelectorAll(ITEM_SEL);
      for (const el of items) {
        if (el === excludeEl) continue;
        const r = el.getBoundingClientRect();
        if (r.bottom > top + 1) {
          anchor = { el, off: r.top - top, msg: el._msg || null, id: el.dataset?.id || null };
          break;
        }
      }
      // If deleting the last/only visible item, fall back to its previous sibling if any.
      if (!anchor && excludeEl) {
        let prev = excludeEl.previousElementSibling;
        while (prev && !prev.matches?.(ITEM_SEL)) prev = prev.previousElementSibling;
        if (prev) {
          const r = prev.getBoundingClientRect();
          anchor = { el: prev, off: r.top - top, msg: prev._msg || null, id: prev.dataset?.id || null };
        }
      }
      return { top: b.scrollTop, anchor, wasFollow: this.mode === "follow" };
    },

    // Restore visual anchor synchronously, with at most one cancellable rAF settle (never a looping timer).
    restoreScroll(snap, again) {
      if (!snap || !this.box) return;
      if (this.restoreRaf) { cancelAnimationFrame(this.restoreRaf); this.restoreRaf = 0; }
      const apply = () => {
        const b = this.box;
        if (!b) return;
        const a = snap.anchor;
        let el = a?.el;
        if (el && !el.isConnected) {
          if (a.msg) el = [...b.querySelectorAll(ITEM_SEL)].find((x) => x._msg === a.msg) || null;
          else if (a.id) el = b.querySelector(`.cf-card[data-id="${CSS.escape(a.id)}"]`);
          else el = null;
        }
        if (el && el.isConnected) {
          const delta = el.getBoundingClientRect().top - b.getBoundingClientRect().top - a.off;
          if (Math.abs(delta) > 0.5) this._writeTop(b.scrollTop + delta);
          if (this.mode === "anchored") this._anchor = { el, off: el.getBoundingClientRect().top - b.getBoundingClientRect().top, msg: el._msg || null, id: el.dataset?.id || null };
        } else {
          this._writeTop(snap.top);
          if (this.mode === "anchored") this._anchor = this._pickAnchor();
        }
        this.syncButton();
      };
      apply();
      if (again !== false) {
        this.restoreRaf = requestAnimationFrame(() => {
          this.restoreRaf = 0;
          apply();
        });
      }
    },

    // Wrap a DOM mutation so FOLLOW stays at bottom and ANCHORED stays rock-steady.
    withSteadyScroll(fn, excludeEl) {
      if (this.mode === "follow" && !excludeEl) {
        const res = fn();
        this._snapBottom();
        return res;
      }
      const snap = this.captureScroll(excludeEl);
      const res = fn();
      this.restoreScroll(snap, true);
      return res;
    },

    onNearTop(cb) {
      this.topCallbacks.add(cb);
      return () => this.topCallbacks.delete(cb);
    },

    nearBottom(el, threshold = 120) {
      const b = el || this.box;
      if (!b) return true;
      return b.scrollHeight - b.scrollTop - b.clientHeight < threshold;
    },
  };

  // ---------- Unified Recent-First Pagination Helper ----------
  // Same-timestamp-safe cursor pagination (uses lte + seenIds so rows sharing created_at are never dropped).
  async function fetchRecentPage(sb, { table, convId, columns = "*", want = MSG_PAGE, before = null, seenIds = null, filterVisible = null }) {
    const got = [];
    const seen = new Set(seenIds || []);
    let cursor = before;
    let exhausted = false;
    let guard = 0;
    const isVis = filterVisible || (() => true);

    while (got.filter(isVis).length < want && !exhausted && guard++ < 20) {
      const fetchLimit = want + 10;
      let q = sb.from(table).select(columns).eq("conversation_id", convId).order("created_at", { ascending: false }).limit(fetchLimit);
      if (cursor) q = q.lte("created_at", cursor);
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      const rows = data || [];
      if (rows.length < fetchLimit) exhausted = true;
      const fresh = rows.filter((r) => !r.id || !seen.has(r.id));
      for (const r of fresh) {
        if (r.id) seen.add(r.id);
        got.push(r);
      }
      if (!rows.length) { exhausted = true; break; }
      const oldestInBatch = rows[rows.length - 1].created_at;
      if (fresh.length === 0) {
        let q2 = sb.from(table).select(columns).eq("conversation_id", convId).lt("created_at", oldestInBatch).order("created_at", { ascending: false }).limit(fetchLimit);
        const { data: d2, error: e2 } = await q2;
        if (e2) throw new Error(e2.message);
        const r2 = d2 || [];
        if (r2.length < fetchLimit) exhausted = true;
        if (!r2.length) { exhausted = true; break; }
        for (const r of r2) {
          if (r.id && seen.has(r.id)) continue;
          if (r.id) seen.add(r.id);
          got.push(r);
        }
        cursor = r2[r2.length - 1].created_at;
      } else {
        cursor = oldestInBatch;
      }
    }

    got.reverse();
    const vis = got.filter(isVis);
    if (vis.length > want) {
      const cut = vis.length - want;
      const cutIdx = got.indexOf(vis[cut]);
      if (cutIdx > 0) got.splice(0, cutIdx);
      exhausted = false;
    }
    const finalVis = got.filter(isVis);
    const oldestTs = finalVis.length ? finalVis[0].created_at : cursor;

    let left = 0;
    if (!exhausted && oldestTs) {
      const countCols = table === "messages" ? "id,archived" : "id";
      const { data: older } = await sb.from(table).select(countCols).eq("conversation_id", convId).lte("created_at", oldestTs);
      const keepIds = new Set([...(seenIds || []), ...got.map((r) => r.id).filter(Boolean)]);
      left = (older || []).filter((r) => (!r.id || !keepIds.has(r.id)) && isVis(r)).length;
    } else if (!exhausted) {
      left = 1;
    }

    return { all: got, rows: finalVis, left, oldest: oldestTs };
  }

  function renderOlderBar(pane, left, label, onLoad) {
    if (!pane) return;
    let bar = pane.querySelector(":scope > .older-bar");
    if (!left || left <= 0) {
      bar?.remove();
      return;
    }
    if (!bar) {
      bar = document.createElement("div");
      bar.className = "older-bar";
      pane.prepend(bar);
    }
    const text = `${label} (${left} remaining)`;
    let btn = bar.querySelector("button.older-btn");
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn sm older-btn";
      bar.replaceChildren(btn);
    }
    btn.disabled = false;
    btn.textContent = text;
    btn.onclick = onLoad;
    bar.dataset.left = String(left);
  }

  window.LMWChat = {
    MSG_PAGE,
    esc,
    stripRefMd,
    stripThink,
    renderMarkdown,
    stepIcon,
    thinkHtml,
    toolStepHtml,
    fillStepDetail,
    legacySteps,
    renderSteps,
    paintAssistant,
    scroller,
    fetchRecentPage,
    renderOlderBar,
  };
})();
