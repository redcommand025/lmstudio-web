/* LMStudio-Web service worker: app-shell cache for slow connections. Optional: browsers without storage or service
 * workers just don't install it and the site works exactly the same.
 * - Page (index.html): network first, cached copy if the network is down or takes over 3 s (it carries every file's version).
 * - Versioned files (min/*, vendor/*, skills/* with ?v=): cache first. A new version has a new URL, so they never go stale.
 * - Everything else, and every request to Supabase, the rig helper, LM Studio, ComfyUI or SillyTavern: never touched. */
const ASSETS = /* build:assets */["min/styles.css?v=eacb909f0a","vendor/supabase.slim.min.js?v=ff454de7ff","vendor/marked.umd.min.js?v=4d31a4e7ba","vendor/purify.min.js?v=f69a46022a","min/config.js?v=97d99e6a62","min/ui-guard.js?v=37f11b7e53","min/recover.js?v=5752d7701c","min/chat-view.js?v=99117e2411","min/app.js?v=af804c0ee5","min/models.js?v=59e8200724","min/actions.js?v=634135c0a3","min/longchat.js?v=4b9dec0b72","min/outbox.js?v=18076b648e","min/mcp-catalog.js?v=d1f729256d","min/skills-catalog.js?v=d05fa2c8bf","min/agent.js?v=68b4ab8a05","min/comfy.js?v=3b0612e260","min/comfygpu.js?v=1add571427","min/lorapage.js?v=a91e79b1e7","min/loracreate.js?v=e83b59f26f","min/sillytavern.js?v=efb69ab15b","min/aiimage.js?v=67f6038b8c","min/roleplay.js?v=351d1574d7","min/agent-server/context-core.js?v=a1bb38befd","min/agent-server/phases.js?v=f7f0caf023","min/agent-server/effort.js?v=0fae41008f","min/comfy-core.js?v=976f21ee51","min/agent-server/lora-core.js?v=5a35a75ffa","min/agent-server/dataset-core.js?v=d99edd68d4","min/roleplay-core.js?v=cb1062c644"]/* /build:assets */;
const BOOT = /* build:boot */["min/styles.css?v=eacb909f0a","vendor/supabase.slim.min.js?v=ff454de7ff","vendor/marked.umd.min.js?v=4d31a4e7ba","vendor/purify.min.js?v=f69a46022a","min/config.js?v=97d99e6a62","min/ui-guard.js?v=37f11b7e53","min/recover.js?v=5752d7701c","min/chat-view.js?v=99117e2411","min/app.js?v=af804c0ee5","min/models.js?v=59e8200724","min/actions.js?v=634135c0a3","min/longchat.js?v=4b9dec0b72","min/outbox.js?v=18076b648e","min/agent-server/context-core.js?v=a1bb38befd","min/agent-server/phases.js?v=f7f0caf023","min/agent-server/effort.js?v=0fae41008f"]/* /build:boot */;
const SHELL = "lmw-shell-v1", FILES = "lmw-files-v1";
const scopeUrl = (p) => new URL(p, self.registration.scope).href;
const KEEP = new Set(ASSETS.map(scopeUrl));

self.addEventListener("install", (e) => {
  self.skipWaiting();
  // The boot files are normally still in the HTTP cache from the visit that installed this worker (no extra download).
  e.waitUntil(caches.open(FILES).then((c) => Promise.all(BOOT.map((u) => c.add(new Request(scopeUrl(u), { cache: "default" })).catch(() => {})))).catch(() => {}));
});
self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    try {
      const keep = new Set(ASSETS.map(scopeUrl));
      for (const k of await caches.keys()) if (k !== SHELL && k !== FILES && k.startsWith("lmw-")) await caches.delete(k);
      const c = await caches.open(FILES);
      for (const r of await c.keys()) { const u = new URL(r.url); if (/\/(min|vendor)\//.test(u.pathname) && !keep.has(r.url)) await c.delete(r); }
    } catch {}
    await self.clients.claim();
  })());
});
const versioned = (u) => u.searchParams.has("v") && /\/(min|vendor|skills)\//.test(u.pathname) && !u.searchParams.has("retry");
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const u = new URL(req.url);
  if (u.origin !== self.location.origin || !u.href.startsWith(self.registration.scope)) return;
  if (req.mode === "navigate") { e.respondWith(page(req)); return; }
  if (versioned(u)) e.respondWith(file(req));
});
async function file(req) {
  try {
    const c = await caches.open(FILES);
    const hit = await c.match(req);
    if (hit) return hit;
    const res = await fetch(req);
    // Only this build's files are kept: GitHub Pages ignores ?v=, so an old page (shown after 3 s on a slow link) asking
    // for an old version gets today's file, which must not be saved under the old version's name.
    if (res.ok && res.type === "basic" && (!/\/(min|vendor)\//.test(new URL(req.url).pathname) || KEEP.has(req.url))) c.put(req, res.clone()).catch(() => {});
    return res;
  } catch (e) { return fetch(req); }
}
async function page(req) {
  let c = null;
  try { c = await caches.open(SHELL); } catch {}
  const key = scopeUrl("./");
  // no-cache: always ask the server whether index.html changed (a quick 304 when not), instead of using a copy that
  // GitHub Pages lets the browser keep for 10 minutes. So a new deploy shows up on the next reload.
  const net = fetch(req, { cache: "no-cache" }).catch(() => fetch(req)).then((res) => { if (c && res.ok && res.type === "basic" && new URL(req.url).pathname === new URL(key).pathname) c.put(key, res.clone()).catch(() => {}); return res; });
  if (!c) return net;
  const cached = await c.match(key).catch(() => null);
  if (!cached || new URL(req.url).pathname !== new URL(key).pathname) return net;
  // Slow or no network: show the saved shell after 3 s instead of a blank page.
  return Promise.race([net.catch(() => cached), new Promise((r) => setTimeout(() => r(cached), 3000))]);
}
