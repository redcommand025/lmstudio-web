// v2.4.0 unit tests for chat-view.js, ComfyUI aspect-ratio & pagination, jump-to-bottom button, and + attach menu.
import assert from "node:assert/strict";
import fs from "node:fs";

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; console.log("PASS " + m); };

const cv = fs.readFileSync(new URL("../chat-view.js", import.meta.url), "utf8");
const app = fs.readFileSync(new URL("../app.js", import.meta.url), "utf8");
const cf = fs.readFileSync(new URL("../comfy.js", import.meta.url), "utf8");
const css = fs.readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");

// 1. No content-visibility: auto on .row or .cf-card (prevents height collapse & scroll jumps)
ok(!/\.row\s*\{[^}]*content-visibility:\s*auto/.test(css), "styles.css has no content-visibility: auto on .row");
ok(!/\.cf-card\s*\{[^}]*content-visibility:\s*auto/.test(css), "styles.css has no content-visibility: auto on .cf-card");

// 2. ComfyUI always reserves aspect-ratio on .cf-imgbtn (held and non-held) and has recent-first pagination
ok(/const held = ldHeld\(im\) && !ldCached\(im\), ar = ldDims\(im, g\) \|\| "1 \/ 1";/.test(cf), "comfy.js always reserves aspect-ratio on image cards");
ok(/cfLoadOlderChunk/.test(cf) && /fetchRecentPage/.test(cf), "comfy.js uses recent-first pagination (24 cards/page)");
ok(/root:\s*\$\("#messages"\)/.test(cf), "comfy.js whenNear observes against #messages root");

// 3. Jump-to-bottom button in HTML & CSS & chat-view.js
ok(/id="scroll-bottom-btn"/.test(html) && /aria-label="Scroll to bottom"/.test(html), "index.html has #scroll-bottom-btn with aria-label");
ok(/\.scroll-bottom-btn/.test(css) && /min-height:\s*42px/.test(css), "styles.css gives #scroll-bottom-btn >= 40px tap target");
ok(/has-new/.test(cv) && /jumpToBottom/.test(cv), "chat-view.js implements jumpToBottom and unread dot");

// 4. + Attach menu in HTML, CSS, app.js, comfy.js, and server.js
ok(/id="attach-btn"/.test(html) && /data-attach="gallery"/.test(html) && /data-attach="file"/.test(html), "index.html has + button and Gallery/File menu");
ok(/\.attach-btn/.test(css) && /min-width:\s*40px/.test(css), "styles.css gives + button >= 40px tap target");
ok(/from-gallery/.test(app) && /compressImageFile/.test(app) && /MAX_TEXT_FILE_BYTES/.test(app), "app.js handles Gallery ref, compressed image upload, and capped text files");
ok(/supportsStartImage\(\)\s*\{/.test(cf) && /openGalleryPicker\(cb\)/.test(cf), "comfy.js exposes supportsStartImage and openGalleryPicker");

// 5. Same-timestamp-safe pagination test on fetchRecentPage
const fakeWin = { matchMedia: () => ({ matches: false }) };
const fakeDoc = { addEventListener: () => {}, getElementById: () => null };
new Function("window", "document", "requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout", cv)(
  fakeWin, fakeDoc, (f) => 0, () => {}, () => 0, () => {}
);
const { fetchRecentPage } = fakeWin.LMWChat;
// 30 rows where rows 10..20 share the exact same created_at timestamp
const rows = Array.from({ length: 30 }, (_, i) => ({
  id: "m-" + i,
  conversation_id: "c1",
  archived: false,
  created_at: (i >= 10 && i <= 20) ? "2026-12-29T10:00:00.000Z" : new Date(Date.parse("2026-12-29T09:00:00.000Z") + i * 1000).toISOString(),
}));
const fakeSb = {
  from() {
    let fLte = null, fLt = null, lim = 999, desc = false;
    const q = {
      select() { return q; },
      eq() { return q; },
      order(_c, o) { desc = o?.ascending === false; return q; },
      limit(n) { lim = n; return q; },
      lte(_c, v) { fLte = v; return q; },
      lt(_c, v) { fLt = v; return q; },
      then(res) {
        let out = rows.slice();
        if (fLte != null) out = out.filter((r) => r.created_at <= fLte);
        if (fLt != null) out = out.filter((r) => r.created_at < fLt);
        out.sort((a, b) => desc ? b.created_at.localeCompare(a.created_at) : a.created_at.localeCompare(b.created_at));
        res({ data: out.slice(0, lim), error: null });
      },
    };
    return q;
  },
};
const p1 = await fetchRecentPage(fakeSb, { table: "messages", convId: "c1", want: 12 });
ok(p1.rows.length === 12 && p1.left === 18, "page 1 gets 12 newest rows with 18 remaining (got " + p1.rows.length + ", left " + p1.left + ")");
const p2 = await fetchRecentPage(fakeSb, { table: "messages", convId: "c1", want: 12, before: p1.oldest, seenIds: p1.rows.map((r) => r.id) });
const all12 = new Set([...p1.rows, ...p2.rows].map((r) => r.id));
ok(p2.rows.length === 12 && all12.size === 24 && p2.left === 6, "page 2 crosses same-timestamp boundary without dropping any row (total unique " + all12.size + ", left " + p2.left + ")");
const p3 = await fetchRecentPage(fakeSb, { table: "messages", convId: "c1", want: 12, before: p2.oldest, seenIds: [...all12] });
const all30 = new Set([...all12, ...p3.rows.map((r) => r.id)]);
ok(all30.size === 30 && p3.left === 0, "page 3 reaches very first row with 0 dropped (total unique " + all30.size + ")");

// 6. No native alert/confirm/prompt or localStorage in chat-view.js
ok(!/\b(alert|confirm|prompt)\s*\(/.test(cv), "chat-view.js uses no native alert/confirm/prompt");
ok(!/localStorage/.test(cv), "chat-view.js uses no localStorage");

console.log(n + " passed");
