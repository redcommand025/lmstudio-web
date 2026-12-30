// Sidebar settings stay visible and clickable above the composer and its overlays.
// Usage: NODE_PATH=/workspace/lmweb-inputfix-scratch/node_modules SITE=http://localhost:12496/ HELPER=http://localhost:12491 node tests/e2e/sidebar-composer.cjs [before|after]
// Optional: SHOT_DIR, ONLY_VIEW=390x844, ONLY_MODE=chat
const L = require("./lib.cjs");
const fs = require("fs");
const path = require("path");
const { check, sleep } = L;
const PHASE = process.argv[2] || "after";
const SHOT_DIR = process.env.SHOT_DIR || "/workspace/lmweb-sidebar-notes";
const VIEWS = [[390, 844], [360, 640], [820, 1180], [1366, 860]].filter(([w, h]) => !process.env.ONLY_VIEW || process.env.ONLY_VIEW === w + "x" + h);
const MODES = ["chat", "agent", "comfy", "video", "music"].filter(m => !process.env.ONLY_MODE || process.env.ONLY_MODE === m);
fs.mkdirSync(SHOT_DIR, { recursive: true });

async function closeSidebar(p) {
  if (await p.evaluate(() => matchMedia("(max-width: 820px)").matches && document.querySelector("#sidebar").classList.contains("open"))) {
    await p.evaluate(() => { const s = document.querySelector("#sidebar"); s.scrollTop = 0; });
    await p.click("#close-sidebar");
    await sleep(400);
  }
}
async function openSidebar(p) {
  await p.evaluate(() => {
    if (matchMedia("(max-width: 820px)").matches && !document.querySelector("#sidebar").classList.contains("open")) document.querySelector("#open-sidebar").click();
  });
  await sleep(450);
}

// Hit-test every sidebar control, scrolling it into the center of the sidebar first.
async function inspect(p, extra = false) {
  return p.evaluate(async (extra) => {
    const side = document.querySelector("#sidebar");
    const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const desc = e => {
      if (!e) return "nothing";
      const parts = [];
      for (let n = e; n && n !== document.body && parts.length < 4; n = n.parentElement) {
        parts.push(n.id ? "#" + n.id : n.tagName.toLowerCase() + (typeof n.className === "string" && n.className ? "." + n.className.trim().split(/\s+/).slice(0, 2).join(".") : ""));
      }
      return parts.join(" < ");
    };
    const rect = e => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom].map(Math.round); };
    const bottomOf = () => { side.scrollTop = side.scrollHeight; };
    const visible = e => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden";
    const controls = [...side.querySelectorAll(".side-bottom button, .side-bottom input, .side-bottom select, .side-bottom textarea, .side-bottom a[href]")];
    if (extra) controls.push(...side.querySelectorAll("#gallery-tools button, #gallery-tools input, #gallery-tools select, #side-tabs button"));
    const bad = [], checked = [];
    const probe = (e, at) => {
      if (!visible(e)) {
        if (e.closest(".side-bottom")) bad.push({ id: e.id || desc(e), at, hit: "control not visible", rect: rect(e) });
        return;
      }
      const r = e.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      const vv = window.visualViewport;
      const vh = vv ? vv.offsetTop + vv.height : innerHeight;
      if (!hit || !(hit === e || e.contains(hit)) || y > vh + 1) bad.push({ id: e.id || desc(e), at, hit: desc(hit), rect: rect(e) });
      checked.push(e.id);
    };
    bottomOf();
    await frame();
    for (const id of ["#sign-out", "#user-email", "#open-settings", "#open-agent-settings"]) {
      const e = side.querySelector(id);
      if (e) probe(e, "bottom");
    }
    for (const e of controls) {
      if (!visible(e) && !e.closest(".side-bottom")) continue;
      e.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      await frame();
      probe(e, "center");
    }
    bottomOf();
    await frame();

    // Receive real pointer input without signing out or opening anything.
    let clicks = 0;
    const clickTargets = controls.filter(e => e.closest(".side-bottom") && visible(e));
    const blocked = [];
    window.__sidebarProbe = { clickTargets, received: [] };
    const stop = ev => {
      const target = clickTargets.find(e => e === ev.target || e.contains(ev.target));
      if (target) {
        if (ev.type === "click") window.__sidebarProbe.received.push(target.id);
      }
      if (["pointerdown", "pointerup", "mousedown", "mouseup", "click"].includes(ev.type)) {
        ev.preventDefault(); ev.stopImmediatePropagation();
      }
    };
    const types = ["pointerdown", "pointerup", "mousedown", "mouseup", "click"];
    for (const t of types) window.addEventListener(t, stop, true);
    window.__sidebarProbe.cleanup = () => { for (const t of types) window.removeEventListener(t, stop, true); };
    const points = clickTargets.map(e => {
      const r = e.getBoundingClientRect();
      return { id: e.id, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    const main = document.querySelector(".main");
    return { bad, checked: checked.length, points, sidebar: rect(side), composer: rect(document.querySelector(".composer-wrap")), main: rect(main),
      sideZ: getComputedStyle(side).zIndex, composerZ: getComputedStyle(document.querySelector(".composer-wrap")).zIndex,
      scroll: [side.scrollTop, side.scrollHeight, side.clientHeight], overflowY: getComputedStyle(side).overflowY,
      paddingBottom: getComputedStyle(side).paddingBottom };
  }, extra);
}

(async () => {
  const br = await L.launch();
  let u;
  const errs = [], dialogs = [], report = [];
  try {
    u = await L.newUser("sidebar-" + PHASE);
    // Reuse one signed-in page for every viewport.
    const p = await L.open(br, { width: 1366, height: 860, mobile: false, errs });
    p.on("dialog", async d => { dialogs.push(d.type()); await d.dismiss(); });
    await L.login(p, u);
    const cdp = await p.createCDPSession();
    for (const [width, height] of VIEWS) {
      const mobile = width <= 820;
      const vt = width + "x" + height;
      await p.evaluate(() => {
        document.querySelector("#close-sidebar").click();
        document.activeElement?.blur();
      });
      await p.setViewport({ width, height, deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile });
      await sleep(450);

      const run = async (mode, state) => {
        const res = await inspect(p, state === "gallery");
        let received = [];
        try {
          for (const pt of res.points) {
            if (pt.x < 0 || pt.y < 0 || pt.x >= width || pt.y >= height) continue;
            await p.mouse.click(pt.x, pt.y);
          }
          received = await p.evaluate(() => window.__sidebarProbe.received);
        } finally {
          await p.evaluate(() => window.__sidebarProbe.cleanup());
        }
        if (received.length !== res.points.length) {
          res.bad.push({ id: "pointer clicks", at: "bottom", hit: "received " + received.join(",") + " of " + res.points.map(x => x.id).join(",") });
        }
        if (mobile && state === "overlays") {
          // Every point of the drawer must belong to the drawer, including where overlays overlap it.
          const covered = await p.evaluate(() => {
            const side = document.querySelector("#sidebar"), r = side.getBoundingClientRect(), bad = [];
            for (let y = 8; y < Math.min(r.bottom, innerHeight); y += 16) {
              for (let x = 8; x < r.right - 8; x += 32) {
                const hit = document.elementFromPoint(x, y);
                if (hit && !side.contains(hit) && hit !== document.querySelector("#scrim")) {
                  const label = hit.id || hit.className || hit.tagName;
                  if (!bad.includes(label)) bad.push(label);
                }
              }
            }
            return bad;
          });
          if (covered.length) res.bad.push({ id: "sidebar area", at: "grid", hit: covered.join(",") });
        }
        if (!mobile && res.composer[0] < res.sidebar[2] - 1) res.bad.push({ id: "desktop layout", hit: "composer overlaps sidebar", rect: res.composer });
        const key = PHASE + "-" + vt + "-" + mode + "-" + state;
        report.push({ key, ...res, received });
        const detail = res.bad.map(b => (b.id + "@" + (b.at || "") + " -> " + b.hit + (b.rect ? " " + JSON.stringify(b.rect) : ""))).join("; ");
        check("[" + vt + " " + mode + " " + state + "] sidebar settings and account controls are topmost and clickable", res.bad.length === 0,
          detail || ("sidebar z=" + res.sideZ + ", composer z=" + res.composerZ));
        if (mode === "chat" || mode === "comfy" || state === "normal") {
          if (state === "normal" || mode === "chat" || state === "keyboard") {
            await p.screenshot({ path: path.join(SHOT_DIR, key + ".png") });
          }
        }
        return res;
      };

      const keyboard = async on => {
        await p.evaluate(on => {
          const vv = window.visualViewport;
          if (on) {
            const h = Math.round(innerHeight * 0.58);
            Object.defineProperty(vv, "height", { configurable: true, get: () => h });
          } else {
            delete vv.height;
          }
          vv.dispatchEvent(new Event("resize"));
        }, on);
        await sleep(200);
      };

      for (const mode of MODES) {
        await closeSidebar(p);
        await L.pickMode(p, mode);
        await p.evaluate(() => { document.querySelector("#side-tab-chats")?.click(); });
        await openSidebar(p);
        await run(mode, "normal");

        // Attach menu and jump-to-bottom overlays.
        await closeSidebar(p);
        await p.evaluate(() => {
          const wrap = document.querySelector("#attach-wrap");
          if (wrap && !wrap.classList.contains("hidden")) document.querySelector("#attach-btn").click();
          const b = document.querySelector("#scroll-bottom-btn");
          b.hidden = false; b.classList.add("visible");
        });
        await openSidebar(p);
        await p.evaluate(() => {
          // Keep both overlays present to verify stacking even if the UI closes the menu.
          const wrap = document.querySelector("#attach-wrap");
          if (wrap && !wrap.classList.contains("hidden")) document.querySelector("#attach-menu").classList.remove("hidden");
          const b = document.querySelector("#scroll-bottom-btn");
          b.hidden = false; b.classList.add("visible");
        });
        await sleep(250);
        await run(mode, "overlays");
        await p.evaluate(() => {
          document.querySelector("#attach-menu").classList.add("hidden");
          document.querySelector("#attach-btn").setAttribute("aria-expanded", "false");
          const b = document.querySelector("#scroll-bottom-btn");
          b.classList.remove("visible"); b.hidden = true;
        });

        if (mobile) {
          await keyboard(true);
          await run(mode, "keyboard");
          await keyboard(false);
        } else {
          // A short desktop window: the sidebar still needs to keep its settings reachable.
          await p.setViewport({ width, height: 500, deviceScaleFactor: 1 });
          await sleep(200);
          await run(mode, "short");
          await p.setViewport({ width, height, deviceScaleFactor: 1 });
          await sleep(200);
        }

        await p.evaluate(() => document.querySelector("#side-tab-gallery").click());
        await sleep(350);
        await run(mode, "gallery");
        await p.evaluate(() => document.querySelector("#side-tab-chats").click());
        await sleep(200);

        for (const [name, button, modal, close] of [
          ["settings", "#open-settings", "#settings", "#settings-cancel"],
          ["agent-settings", "#open-agent-settings", "#agent-settings", "#agent-settings-close"],
        ]) {
          const ok = await p.evaluate(button => {
            const e = document.querySelector(button);
            e.scrollIntoView({ block: "center", behavior: "instant" });
            const r = e.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return !!hit && (e === hit || e.contains(hit));
          }, button);
          if (ok) await p.click(button);
          else await p.evaluate(button => document.querySelector(button).click(), button);
          await sleep(450);
          await p.evaluate(close => document.querySelector(close)?.scrollIntoView({ block: "center", behavior: "instant" }), close);
          const info = await p.evaluate((modal, close) => {
            const m = document.querySelector(modal), c = document.querySelector(close);
            const r = c.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return { open: !m.classList.contains("hidden"), top: !!hit && (c === hit || c.contains(hit)), hit: hit ? (hit.id || hit.className || hit.tagName) : null };
          }, modal, close);
          check("[" + vt + " " + mode + " " + name + "] opened by clicking sidebar and panel is above other layers", ok && info.open && info.top, JSON.stringify({ clicked: ok, ...info }));
          if (mode === "chat") await p.screenshot({ path: path.join(SHOT_DIR, PHASE + "-" + vt + "-" + mode + "-" + name + ".png") });
          if (info.top) await p.click(close);
          else await p.evaluate(close => document.querySelector(close).click(), close);
          await sleep(350);
          await openSidebar(p);
          if (name === "settings") await run(mode, "after-settings");
        }
      }

      if (mobile && MODES.includes("chat")) {
        // Resized layout viewport (Android interactive-widget=resizes-content) plus a safe-area inset.
        await closeSidebar(p);
        await L.pickMode(p, "chat");
        await p.setViewport({ width, height: 380, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
        try { await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 20, bottom: 34, left: 0, right: 0 } }); } catch (e) { console.log("safe-area emulation unavailable:", e.message); }
        await openSidebar(p);
        const safe = await run("chat", "resized-safe-area");
        check("[" + vt + "] sidebar respects bottom safe area and scrolls internally",
          parseFloat(safe.paddingBottom) >= 46 && safe.overflowY === "auto",
          "padding-bottom=" + safe.paddingBottom + ", overflow-y=" + safe.overflowY + ", scroll=" + JSON.stringify(safe.scroll));
        try { await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 0, bottom: 0, left: 0, right: 0 } }); } catch {}
        await p.setViewport({ width, height, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
      }

      // Closing the drawer restores the composer controls.
      await closeSidebar(p);
      await L.pickMode(p, "chat");
      const restored = await p.evaluate(() => {
        const e = document.querySelector("#input"), r = e.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return hit === e;
      });
      check("[" + vt + "] composer is usable with the mobile sidebar closed", restored);
      await p.click("#input");
      if (await p.$eval("#attach-wrap", e => !e.classList.contains("hidden"))) {
        await p.click("#attach-btn");
        await sleep(150);
        const menu = await p.evaluate(() => {
          const e = document.querySelector('#attach-menu [data-attach="gallery"]');
          if (!e || document.querySelector("#attach-menu").classList.contains("hidden")) return false;
          const r = e.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return !!hit && (e === hit || e.contains(hit));
        });
        check("[" + vt + "] + attach menu works after closing the sidebar", menu);
        await p.keyboard.press("Escape");
      }

    }
    check("No native dialogs", dialogs.length === 0, dialogs.join(","));
    check("No uncaught page/console errors", errs.length === 0, [...new Set(errs)].join(" | "));
  } catch (e) {
    console.error("E2E ERR:", e);
    check("test completed", false, e.message);
  } finally {
    fs.writeFileSync(path.join(SHOT_DIR, PHASE + "-results.json"), JSON.stringify(report, null, 2));
    await br.close();
    if (u) await L.admin("DELETE", "/auth/v1/admin/users/" + u.user.id).catch(() => {});
  }
  console.log("done. failures=" + L.fails);
  process.exit(L.fails ? 1 : 0);
})();
