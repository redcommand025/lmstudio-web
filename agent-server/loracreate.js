// Create LoRA (helper 1.7.14; per-site tags + tag autocomplete 1.7.23): gather a training set from e621 and Rule34 for a tag, caption it, keep it encrypted on
// the rig, and train a LoRA with kohya sd-scripts, all on the PC (the page only starts, watches and reviews).
//
// Safety: the locked banned list (banned-tags.txt at the repo root, merged with the newest copy on GitHub and never
// smaller than the bundled copy) plus the user's own banned tags are excluded in the search AND checked against
// every post's full tag list before anything is downloaded. Nothing here can turn that off.
//
// Privacy: every image is sealed (vault-crypto seal: X25519 + AES-GCM) before it touches the disk: to the image
// vault's key when image protection is on, else to a dataset key protected by Windows DPAPI (0600 file elsewhere).
// Training decrypts into a temp folder that is overwritten and deleted afterwards, also on error, cancel, panic, and
// at the next start if the helper was killed. Previews are downscaled in memory only. Never logs tags or image data.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as V from "./vault-crypto.js";
import * as D from "./dataset-core.js";
import { wipeFile, protectLocalKey, unprotectLocalKey } from "./vault.js";
import { previewWidth } from "./previews.js";
import * as TE from "./trainerenv.js";
import { makePySetup, realSystem, simSystem, PyDeclined, PyError } from "./pysetup.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const BANNED_URL = "https://raw.githubusercontent.com/redcommand025/lmstudio-web/main/banned-tags.txt";
export const BANNED_PAGE = "https://github.com/redcommand025/lmstudio-web/blob/main/banned-tags.txt";
const sleep = (ms, signal) => new Promise((r) => { const t = setTimeout(r, ms); signal?.addEventListener?.("abort", () => { clearTimeout(t); r(); }, { once: true }); });
const err = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const MAX_IMG = 40 * 1024 * 1024;
const ID_RE = /^[a-z0-9]{12}$/;

export async function wipeDir(d) {
  let ents = []; try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch (e) { if (e.code === "ENOENT") return; throw e; }
  for (const e of ents) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) await wipeDir(p);
    else await wipeFile(p).catch(() => fsp.rm(p, { force: true }).catch(() => {}));
  }
  await fsp.rm(d, { recursive: true, force: true }).catch(() => {});
}

export function makeLoraCreate({ cfg, save, dir, vault, loras, previews = null, keepAwake = null, pySetup = null, freeGpu = async () => ({}), log = console, fetchImpl = (...a) => fetch(...a), env = process.env, version = "", platform = process.platform }) {
  const DS = path.join(dir, "lora-create");
  fs.mkdirSync(DS, { recursive: true, mode: 0o700 }); try { fs.chmodSync(DS, 0o700); } catch {}
  const conf = () => { const c = (cfg.loraCreate ||= {}); c.userBanned ||= []; c.r34 ||= {}; c.e621 ||= {}; c.gelbooru ||= {}; return c; };
  const E621 = (env.LMW_E621_BASE || "https://e621.net").replace(/\/+$/, "");
  const R34 = (env.LMW_RULE34_BASE || "https://api.rule34.xxx").replace(/\/+$/, "");
  const GEL = (env.LMW_GELBOORU_BASE || "https://gelbooru.com").replace(/\/+$/, "");
  const DA = (env.LMW_DEVIANTART_BASE || "https://backend.deviantart.com").replace(/\/+$/, "");
  const testHosts = String(env.LMW_BOORU_TEST_HOSTS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const GAP = env.LMW_BOORU_GAP_MS != null ? Number(env.LMW_BOORU_GAP_MS) : null;

  // ---------- banned tags ----------
  const bundledFile = env.LMW_BANNED_TAGS_FILE || path.join(here, "..", "banned-tags.txt");
  const CACHE = path.join(DS, "banned-tags.cache.txt");
  let bundled = { groups: [], tags: [] };
  try { bundled = D.parseBannedText(fs.readFileSync(bundledFile, "utf8")); } catch (e) { log.warn?.("[create-lora] banned-tags.txt is missing from the helper: " + e.message); }
  let remote = { groups: [], tags: [] }, remoteAt = 0, remoteErr = "";
  try { remote = D.parseBannedText(fs.readFileSync(CACHE, "utf8")); remoteAt = fs.statSync(CACHE).mtimeMs; } catch {}
  const lockedTags = () => D.mergeBanned(bundled.tags, remote.tags);
  const lockedGroups = () => {
    const m = new Map();
    for (const g of [...bundled.groups, ...remote.groups]) { const x = m.get(g.name) || []; m.set(g.name, D.mergeBanned(x, g.tags)); }
    return [...m].map(([name, tags]) => ({ name, tags }));
  };
  async function refreshBanned() {
    const url = env.LMW_BANNED_TAGS_URL ?? BANNED_URL;
    if (!url) return;
    try {
      const r = await fetchImpl(url, { headers: { "User-Agent": ua() }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const txt = await r.text();
      const p = D.parseBannedText(txt);
      if (!p.tags.length) throw new Error("the file had no tags");
      remote = p; remoteAt = Date.now(); remoteErr = "";
      // The cache only ever ADDS to the bundled list (lockedTags merges both), so a shorter copy can't weaken it.
      fs.writeFileSync(CACHE, txt, { mode: 0o600 });
    } catch (e) { remoteErr = e.message; log.info?.("[create-lora] couldn't refresh banned-tags.txt from GitHub (" + e.message + "); using the copy the helper shipped with" + (remote.tags.length ? " plus the last download" : "")); }
  }
  const userBanned = () => D.mergeBanned(conf().userBanned).slice(0, 2000);
  function setUserBanned(list) {
    const clean = D.mergeBanned((Array.isArray(list) ? list : []).map(D.normTag).filter((t) => t && t.replace(/\*/g, "").length >= 2)).slice(0, 2000);
    conf().userBanned = clean; save();
    return clean;
  }
  const bannedView = () => ({ locked: lockedTags(), groups: lockedGroups(), user: userBanned(), source: BANNED_PAGE, remoteAt, remoteErr, bundled: bundled.tags.length });

  // ---------- dataset key ----------
  // Each job remembers which key sealed it ("vault" = the image vault's key, "local" = the dataset key).
  async function localKey() {
    const c = conf();
    const file = path.join(DS, "dataset.key");
    if (!c.key?.pub) {
      const kp = V.generateKeypair();
      const loc = await protectLocalKey(kp.priv, file); kp.priv.fill(0);
      c.key = { pub: kp.pub.toString("base64"), local: loc }; save();
    }
    return c.key;
  }
  async function sealer() {
    if (vault?.active?.() && vault.pubKey?.()) return { kind: "vault", seal: (buf) => vault.sealBuffer(buf), pubText: (t) => V.sealText(Buffer.from(vault.pubKey(), "base64"), t) };
    const k = await localKey(); const pub = Buffer.from(k.pub, "base64");
    return { kind: "local", seal: (buf) => V.seal(pub, buf), pubText: (t) => V.sealText(pub, t) };
  }
  let localPriv = null, privP = null, privErr = null, privErrAt = 0, keyOpens = 0;
  // The dataset key is opened ONCE (on Windows that is a PowerShell DPAPI call, 1–30 s on a cold or antivirus-scanned PC): concurrent
  // callers share the one attempt, and a failure is remembered for 30 s, so a poll can never start a new PowerShell every time.
  function localPrivate() {
    if (localPriv) return Promise.resolve(localPriv);
    if (privErr && Date.now() - privErrAt < 30_000) return Promise.reject(privErr);
    if (!privP) privP = (async () => {
      keyOpens++;
      if (env.LMW_TEST_KEY_DELAY_MS) await sleep(Number(env.LMW_TEST_KEY_DELAY_MS)); // tests only: a slow Windows DPAPI call
      if (env.LMW_TEST_KEY_FAIL) throw new Error("powershell failed (test)");
      const k = await localKey(); const raw = await unprotectLocalKey(k.local, path.join(DS, "dataset.key"));
      localPriv = V.privateKeyObject(raw); raw.fill(0); privErr = null; return localPriv;
    })().catch((e) => { privErr = e; privErrAt = Date.now(); throw e; }).finally(() => { privP = null; });
    return privP;
  }
  async function opener(kind, sid) {
    if (kind === "vault") return { open: (buf) => vault.openBuffer(buf, sid) };
    const priv = await localPrivate();
    return { open: async (buf) => V.open(priv, buf) };
  }
  const openText = async (kind, sid, s) => (await opener(kind, sid)).open(Buffer.from(String(s).slice(6), "base64url")).then((b) => b.toString("utf8"));

  // ---------- HTTP to the sites ----------
  function ua() {
    const u = conf().e621?.user;
    return `lmstudio-web-lora/${version || "1"} (by ${u ? String(u).replace(/[^\w.-]/g, "") : "an lmstudio-web user"} on e621; +https://github.com/redcommand025/lmstudio-web)`;
  }
  const lastHit = new Map();
  async function throttle(key, gapMs, signal) {
    const gap = GAP ?? gapMs;
    const prev = lastHit.get(key) || 0;
    const wait = prev + gap - Date.now();
    lastHit.set(key, Math.max(Date.now(), prev + gap));
    if (wait > 0) await sleep(wait, signal);
  }
  // The human text out of a site's error body: {"message":…} / {"reason":…} / "plain string" / <error>…</error> / html title.
  function siteMsg(t) {
    const s = String(t || "").trim(); if (!s) return "";
    try { const j = JSON.parse(s); const m = typeof j === "string" ? j : j?.message || j?.reason || j?.error || ""; return String(m).replace(/\s+/g, " ").slice(0, 200); } catch {}
    const x = /<error[^>]*>([^<]*)<\/error>/i.exec(s) || /<title[^>]*>([^<]*)<\/title>/i.exec(s);
    return x ? x[1].trim().slice(0, 200) : "";
  }
  async function getJson(url, { key, gap, headers = {}, signal, text = false }) {
    for (let i = 0; ; i++) {
      await throttle(key, gap, signal);
      if (signal?.aborted) throw err(499, "cancelled");
      let r;
      try { r = await fetchImpl(url, { headers: { "User-Agent": ua(), Accept: text ? "*/*" : "application/json", ...headers }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000) }); }
      catch (e) { if (signal?.aborted) throw err(499, "cancelled"); if (i >= 3) throw err(502, `Couldn't reach ${new URL(url).host}: ${e.message}`); await sleep(1500 * (i + 1), signal); continue; }
      if (r.status === 429 || r.status === 503) { if (i >= 4) throw err(429, `${new URL(url).host} is rate limiting the helper; try again in a few minutes.`); await sleep(3000 * (i + 1), signal); continue; }
      const t = await r.text();
      const host = new URL(url).host;
      if (/Missing authentication/i.test(t)) {
        const isGel = host.includes("gelbooru");
        throw err(401, isGel ? "Gelbooru needs your API key and user ID (gelbooru.com → My Account → Options → API Access Credentials). Paste them in Create LoRA → Sites." : "Rule34 needs your API key and user ID (rule34.xxx → My Account → Options → API Access Credentials). Paste them in Create LoRA → Sites.", { fix: isGel ? "gelbooru" : "r34" });
      }
      if (r.status === 401 || r.status === 403) {
        const fix = host.includes("e621") ? "e621" : host.includes("gelbooru") ? "gelbooru" : host.includes("deviantart") ? "" : "r34";
        const hint = fix === "e621" ? "Check the e621 login and API key in Create LoRA → Sites." : fix === "gelbooru" ? "Check the Gelbooru API key and user ID in Create LoRA → Sites." : fix === "r34" ? "Check the API key and user ID in Create LoRA → Sites." : "DeviantArt refused the request.";
        throw err(r.status, `${host} refused the request (HTTP ${r.status})${siteMsg(t) ? ": " + siteMsg(t) : ""}. ${hint}`, { fix });
      }
      if (!r.ok) throw err(r.status === 422 || r.status === 400 ? r.status : 502, `${host} answered HTTP ${r.status}${siteMsg(t) ? ": " + siteMsg(t) : ""}`);
      if (text) return t;
      if (!t.trim()) return null;
      try { return JSON.parse(t); } catch { throw err(502, `${host} sent something that isn't JSON${/^\s*</.test(t) ? " (" + (siteMsg(t) || "a web page, probably a bot check") + ")" : ""}`); }
    }
  }
  function imgHostOk(u, src) {
    let url; try { url = new URL(u); } catch { return false; }
    if (testHosts.includes(url.host)) return true;
    if (url.protocol !== "https:") return false;
    if (src === "e621") return /(^|\.)e621\.net$|(^|\.)e926\.net$/i.test(url.hostname);
    if (src === "rule34") return /(^|\.)rule34\.xxx$/i.test(url.hostname);
    if (src === "gelbooru") return /(^|\.)gelbooru\.com$/i.test(url.hostname);
    if (src === "deviantart") return /(^|\.)wixmp\.com$|(^|\.)deviantart\.net$|(^|\.)deviantart\.com$/i.test(url.hostname);
    return false;
  }
  // Pictures are fetched politely and patiently (1.7.21): a busy CDN answering 429 / 5xx, a timeout on a slow link or a dropped
  // connection is retried with a growing pause (Retry-After honoured) and the pace for that site slows down for the rest of the job,
  // instead of being counted as a lost picture on the first try. 403/404/410 are final for that picture.
  const imgSlow = { e621: 0, rule34: 0, gelbooru: 0, deviantart: 0 }; // extra ms between pictures, grows after a 429 / timeout, reset by a new job
  const retryAfterMs = (r) => { const h = r.headers?.get?.("retry-after"); const v = Number(h); return h != null && h !== "" && Number.isFinite(v) && v >= 0 ? Math.min(60_000, v * 1000) : -1; };
  async function getImage(u, src, signal) {
    if (!imgHostOk(u, src)) throw err(400, "image host not allowed");
    let last;
    for (let i = 0; i < 4; i++) {
      await throttle("img:" + src, (src === "e621" ? 500 : 400) + imgSlow[src], signal);
      if (signal?.aborted) throw err(499, "cancelled");
      let r;
      try { r = await fetchImpl(u, { headers: { "User-Agent": ua() }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000) }); }
      catch (e) { if (signal?.aborted) throw err(499, "cancelled"); last = err(502, /timeout|abort/i.test(e?.name + " " + e?.message) ? "timed out" : "connection failed", { transient: true }); imgSlow[src] = Math.min(4000, imgSlow[src] + 500); await sleep(2000 * (i + 1), signal); continue; }
      if (r.status === 429 || r.status === 503 || r.status === 502 || r.status === 504 || r.status === 500) {
        last = err(502, "HTTP " + r.status, { transient: true }); imgSlow[src] = Math.min(4000, imgSlow[src] + 500);
        try { await r.arrayBuffer(); } catch {}
        { const ra = retryAfterMs(r); await sleep(ra >= 0 ? ra : 3000 * (i + 1), signal); } continue;
      }
      if (!r.ok) throw err(502, "HTTP " + r.status);
      const len = Number(r.headers.get("content-length") || 0);
      if (len > MAX_IMG) throw err(413, "too big");
      let buf;
      try { buf = Buffer.from(await r.arrayBuffer()); }
      catch (e) { if (signal?.aborted) throw err(499, "cancelled"); last = err(502, "download interrupted", { transient: true }); await sleep(2000 * (i + 1), signal); continue; }
      if (buf.length > MAX_IMG) throw err(413, "too big");
      return buf;
    }
    throw last || err(502, "download failed", { transient: true });
  }

  // ---------- the two sites ----------
  // How far each site lets a search page (numbered pages). e621: pages 1..750. Rule34 (Gelbooru API): pid × limit below 200000.
  // Hard safety stop only (a site that never ends and never repeats). e621 numbered pages end at 750 (HTTP 410 "You cannot go beyond
  // page 750", checked live); newest-first switches to "b<id>" cursor paging there, which has no such limit.
  const PAGE_CEILING = { e621: 750, rule34: 5000, gelbooru: 200, deviantart: 20 };
  // Consecutive pages that brought no post this site hadn't shown before (random order re-shuffles, or a site repeating its last page).
  const STALE_PAGES = 3;
  const ORDER = {
    e621: { score: "order:score", favs: "order:favcount", newest: "order:id_desc", random: "order:random" },
    rule34: { score: "sort:score:desc", favs: "sort:score:desc", newest: "sort:id:desc", random: "sort:random" },
    gelbooru: { score: "sort:score:desc", favs: "sort:score:desc", newest: "sort:id:desc", random: "sort:random" },
    deviantart: { score: "boost:popular", favs: "boost:popular", newest: "sort:time", random: "boost:popular" },
  };
  // e621 allows 40 tags per search (checked live: 41 → HTTP 422 "You cannot search for more than 40 tags at a time"). Rule34 & Gelbooru
  // get a smaller budget; if a search comes back empty or is refused, it is repeated without the extras.
  const TAG_BUDGET = { e621: 40, rule34: 20, gelbooru: 20, deviantart: 8 };
  // 1.7.23: each site searches its own tags (req.siteTags[src]) when the job has them, else the shared ones, in that site's syntax
  // ("~a ~b" on e621, "( a ~ b )" on Rule34, "{ a ~ b }" on Gelbooru, plain words on DeviantArt). Old jobs (tags only) build as before.
  function queryParts(src, req) {
    if (src === "local") return { base: [], anim: [], excl: [], ban: [] };
    const pos = D.tagsFor(req, src);
    if (src === "deviantart") {
      const base = [ORDER.deviantart[req.order] || ORDER.deviantart.score, ...D.siteTagQuery(src, pos)];
      return { base, anim: [], excl: [], ban: [] };
    }
    const base = [...D.siteTagQuery(src, pos), ...(req.minScore > 0 ? [`score:>${req.minScore}`] : []), ORDER[src][req.order] || ORDER[src].score];
    const anim = src === "e621" ? ["-animated"] : ["-video", "-animated"];
    const excl = D.excludeFor(req, src).filter((t) => !t.includes("*")).slice(0, Math.max(0, TAG_BUDGET[src] - base.length - anim.length - 2));
    const budget = TAG_BUDGET[src] - base.length - anim.length - excl.length;
    // Most important banned tags go into the search; every post is checked against the whole list anyway.
    const bare = pos.map(D.bareTag);
    const ban = D.queryExclusions([...lockedTags(), ...userBanned()].filter((t) => !bare.includes(t)), Math.max(0, budget));
    return { base, anim, excl, ban };
  }
  function buildQuery(src, req, core = false) {
    if (src === "local") return "";
    const q = queryParts(src, req);
    if (core || src === "deviantart") return [...q.base, ...q.anim].join(" ");
    return [...q.base, ...q.anim, ...q.excl.map((t) => "-" + t), ...q.ban.map((t) => "-" + t)].join(" ");
  }
  // What the job card shows as "searched": the real query, with the banned "-tags" summed up rather than listed.
  function shownQuery(src, req, core = false) {
    if (src === "local") return String(req.localDir || "Local folder") + (req.localRecursive ? " (including subfolders)" : "");
    const q = queryParts(src, req);
    if (src === "deviantart") return q.base.join(" ") + " (photography/real-people & banned tags filtered on each item)";
    return core ? [...q.base, ...q.anim].join(" ") + " (plain retry; banned tags checked on each post)" : [...q.base, ...q.anim, ...q.excl.map((t) => "-" + t)].join(" ") + (q.ban.length ? ` (+${q.ban.length} banned tags left out)` : "");
  }
  // e621 answers in two layouts. Since Nov 2026 the default is "v2": a bare ARRAY of posts with files{meta,original,preview,sample},
  // stats{score,fav_count} and (with mode=extended) tags as an object by category. The old "v1" ({posts:[…]} with file/preview/sample/score)
  // is still understood, so a site that hasn't switched (e926, mirrors) works too.
  function e621Post(p) {
    let tags = {};
    if (Array.isArray(p.tags)) tags = { "": p.tags.map(D.normTag) };
    else for (const [k, v] of Object.entries(p.tags || {})) if (Array.isArray(v)) tags[k] = v.map(D.normTag);
    const variants = [];
    const add = (w, h, url, kind) => { if (url && w && h) variants.push({ w: Number(w), h: Number(h), url: String(url), kind }); };
    let md5, ext, score, favs;
    if (p.files) {
      const f = p.files, m = f.meta || {};
      md5 = m.md5; ext = m.ext; score = p.stats?.score?.total; favs = p.stats?.fav_count;
      const jpg = (o) => o?.jpg || o?.url || null;
      add(f.preview?.width, f.preview?.height, jpg(f.preview), "preview");
      if (m.has_sample !== false && p.has?.sample !== false) add(f.sample?.width, f.sample?.height, jpg(f.sample), "sample");
      add(f.original?.width, f.original?.height, f.original?.url, "original");
    } else {
      const f = p.file || {};
      md5 = f.md5; ext = f.ext; score = p.score?.total; favs = p.fav_count;
      add(p.preview?.width, p.preview?.height, p.preview?.url, "preview");
      if (p.sample?.has !== false) add(p.sample?.width, p.sample?.height, p.sample?.url, "sample");
      const alts = p.sample?.alternates;
      if (alts && typeof alts === "object") for (const [k, a] of Object.entries(alts)) {
        if (!a || typeof a !== "object") continue;
        const url = a.url || (Array.isArray(a.urls) ? a.urls.find((u) => u && /\.(jpe?g|png|webp)(\?|$)/i.test(u)) : null);
        if (url && /\.(jpe?g|png|webp)(\?|$)/i.test(url) && a.type !== "video") add(a.width, a.height, url, "alt:" + k);
      }
      add(f.width, f.height, f.url, "original");
    }
    return { src: "e621", id: String(p.id), md5: String(md5 || "").toLowerCase(), ext: String(ext || ""), score: Number(score ?? 0), favs: Number(favs || 0), deleted: !!p.flags?.deleted, tags, flat: Object.values(tags).flat(), variants };
  }
  // Posts out of an e621 response, whichever layout; anything else is an error, never "no posts".
  function e621List(j) {
    if (Array.isArray(j)) return j;
    if (j && Array.isArray(j.posts)) return j.posts;
    if (j && typeof j === "object" && j.success === false) throw err(502, `e621 said: ${j.message || j.reason || "request failed"}`);
    throw err(502, "e621 answered in a layout this helper doesn't know. Update the helper (npx …) and try again.");
  }
  function r34Post(p) {
    const flat = D.splitTags(p.tags);
    const ext = String(p.image || p.file_url || "").split("?")[0].split(".").pop();
    const w = Number(p.width), h = Number(p.height);
    const variants = [];
    if (p.preview_url && w && h) { const s = Math.min(1, 250 / Math.max(w, h)); variants.push({ w: Math.round(w * s), h: Math.round(h * s), url: p.preview_url, kind: "preview" }); }
    if (p.sample_url && (p.sample === true || p.sample === 1 || p.sample === "1" || p.sample === "true") && p.sample_width && p.sample_height && p.sample_url !== p.file_url) variants.push({ w: Number(p.sample_width), h: Number(p.sample_height), url: p.sample_url, kind: "sample" });
    if (p.file_url && w && h) variants.push({ w, h, url: p.file_url, kind: "original" });
    return { src: "rule34", id: String(p.id), md5: String(p.hash || p.md5 || "").toLowerCase(), ext, score: Number(p.score || 0), favs: 0, deleted: p.status === "deleted", tags: { "": flat }, flat, variants };
  }
  // Rule34 answers errors with 200 and a JSON string / object / XML, and "no posts" with an empty body or []. Only those two mean "none".
  function r34List(j) {
    if (j == null || j === "") return [];
    if (Array.isArray(j)) return j;
    if (typeof j === "string") throw err(/auth|key|user/i.test(j) ? 401 : 502, `Rule34 said: ${j.slice(0, 200)}`, /auth|key|user/i.test(j) ? { fix: "r34" } : {});
    if (typeof j === "object") {
      if (Array.isArray(j.post)) return j.post;
      if (j.post && typeof j.post === "object") return [j.post];
      if (j.id != null && (j.file_url || j.tags)) return [j];
      const m = j.message || j.error || j.reason;
      if (m) throw err(502, `Rule34 said: ${String(m).slice(0, 200)}`);
    }
    throw err(502, "Rule34 answered in a layout this helper doesn't know. Update the helper (npx …) and try again.");
  }
  // core = the plain query (tags, score, order, no animation): used to retry when the long one with all the "-tags" is refused or empty.
  // before = e621 cursor ("b<id>"): the posts just before that id, for newest-first searches past the numbered-page limit.
  function gelbooruPost(p) {
    const flat = D.splitTags(p.tags);
    const ext = String(p.image || p.file_url || "").split("?")[0].split(".").pop();
    const w = Number(p.width), h = Number(p.height);
    const variants = [];
    if (p.preview_url && w && h) {
      const pw = Number(p.preview_width) || Math.round(w * Math.min(1, 250 / Math.max(w, h)));
      const ph = Number(p.preview_height) || Math.round(h * Math.min(1, 250 / Math.max(w, h)));
      variants.push({ w: pw, h: ph, url: p.preview_url, kind: "preview" });
    }
    if (p.sample_url && (p.sample === true || p.sample === 1 || p.sample === "1" || p.sample === "true") && p.sample_width && p.sample_height && p.sample_url !== p.file_url) variants.push({ w: Number(p.sample_width), h: Number(p.sample_height), url: p.sample_url, kind: "sample" });
    if (p.file_url && w && h) variants.push({ w, h, url: p.file_url, kind: "original" });
    return { src: "gelbooru", id: String(p.id), md5: String(p.md5 || p.hash || "").toLowerCase(), ext, score: Number(p.score || 0), favs: 0, deleted: p.status === "deleted", tags: { "": flat }, flat, variants };
  }
  function gelbooruList(j) {
    if (j == null || j === "") return [];
    if (Array.isArray(j)) return j;
    if (typeof j === "string") throw err(/auth|key|user/i.test(j) ? 401 : 502, `Gelbooru said: ${j.slice(0, 200)}`, /auth|key|user/i.test(j) ? { fix: "gelbooru" } : {});
    if (typeof j === "object") {
      if (Array.isArray(j.post)) return j.post;
      if (j.post && typeof j.post === "object") return [j.post];
      if (j["@attributes"] && !("post" in j)) return [];
      if (j.id != null && (j.file_url || j.tags)) return [j];
      const m = j.message || j.error || j.reason;
      if (m) throw err(/auth|key|user/i.test(String(m)) ? 401 : 502, `Gelbooru said: ${String(m).slice(0, 200)}`, /auth|key|user/i.test(String(m)) ? { fix: "gelbooru" } : {});
    }
    throw err(502, "Gelbooru answered in a layout this helper doesn't know. Update the helper (npx …) and try again.");
  }
  async function fetchPage(src, req, page, signal, core = false, before = "") {
    const q = buildQuery(src, req, core);
    if (src === "e621") {
      const c = conf().e621 || {};
      const headers = c.user && c.key ? { Authorization: "Basic " + Buffer.from(`${c.user}:${c.key}`).toString("base64") } : {};
      // mode=extended: tags by category (artist, species, character …) in the new layout; the old layout ignores it.
      const j = await getJson(`${E621}/posts.json?limit=320&page=${before ? "b" + before : page + 1}&mode=extended&tags=${encodeURIComponent(q)}`, { key: "e621", gap: 1000, headers, signal });
      return e621List(j).map(e621Post);
    }
    if (src === "gelbooru") {
      const c = conf().gelbooru || {};
      if (!c.key || !c.user) throw err(401, "Gelbooru needs your API key and user ID (gelbooru.com → My Account → Options → API Access Credentials). Paste them in Create LoRA → Sites.", { fix: "gelbooru" });
      const j = await getJson(`${GEL}/index.php?page=dapi&s=post&q=index&json=1&limit=100&pid=${page}&tags=${encodeURIComponent(q)}&api_key=${encodeURIComponent(c.key)}&user_id=${encodeURIComponent(c.user)}`, { key: "gelbooru", gap: 1100, signal });
      return gelbooruList(j).map(gelbooruPost);
    }
    if (src === "deviantart") {
      const xml = await getJson(`${DA}/rss.xml?type=deviation&q=${encodeURIComponent(q)}&offset=${page * 60}`, { key: "deviantart", gap: 1100, signal, text: true });
      return D.parseDeviantArtRss(xml).items;
    }
    const c = conf().r34 || {};
    if (!c.key || !c.user) throw err(401, "Rule34 needs your API key and user ID (rule34.xxx → My Account → Options → API Access Credentials). Paste them in Create LoRA → Sites.", { fix: "r34" });
    const j = await getJson(`${R34}/index.php?page=dapi&s=post&q=index&json=1&limit=1000&pid=${page}&tags=${encodeURIComponent(q)}&api_key=${encodeURIComponent(c.key)}&user_id=${encodeURIComponent(c.user)}`, { key: "rule34", gap: 1100, signal });
    return r34List(j).map(r34Post);
  }
  // ---------- tag autocomplete (1.7.23) ----------
  // Read-only tag lookups for the page's tag boxes, checked live: e621 /tags/autocomplete.json needs 3+ letters (2 letters → HTTP 400,
  // so /tags.json "name*" by post count is used then) and gives {name, post_count, category, antecedent_name (an alias that matched)};
  // Rule34 autocomplete.php works without the API key and gives [{label:"name (count)", value, type}] (ac.rule34.xxx adds the type).
  // Answers are cached in memory for 60 s (300 entries at most), each site has 6 s, one failing site never fails the other, and
  // every suggestion on the locked banned list (or the user's own) is left out, aliases included.
  const R34_AC = (env.LMW_RULE34_AC_BASE || (env.LMW_RULE34_BASE ? R34 : "https://ac.rule34.xxx")).replace(/\/+$/, "");
  const acCache = new Map();
  const AC_TTL = 60_000, AC_MAX = 300;
  async function acFetch(url, headers, signal) {
    const r = await fetchImpl(url, { headers: { "User-Agent": ua(), Accept: "application/json", ...headers }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000) });
    if (!r.ok) throw err(r.status === 429 ? 429 : 502, `${new URL(url).host} answered HTTP ${r.status}`);
    const t = await r.text();
    if (!t.trim()) return [];
    try { return JSON.parse(t); } catch { throw err(502, `${new URL(url).host} sent something that isn't JSON`); }
  }
  async function acSite(src, q, signal) {
    const key = src + "|" + q, hit = acCache.get(key);
    if (hit && Date.now() - hit.at < AC_TTL) return hit.list;
    let list;
    if (src === "e621") {
      const c = conf().e621 || {};
      const headers = c.user && c.key ? { Authorization: "Basic " + Buffer.from(`${c.user}:${c.key}`).toString("base64") } : {};
      await throttle("e621-ac", 500, signal);
      const url = q.length >= 3 ? `${E621}/tags/autocomplete.json?search%5Bname_matches%5D=${encodeURIComponent(q)}&expiry=7` : `${E621}/tags.json?search%5Bname_matches%5D=${encodeURIComponent(q + "*")}&search%5Border%5D=count&search%5Bhide_empty%5D=true&limit=10`;
      list = D.parseE621Tags(await acFetch(url, headers, signal));
    } else if (src === "gelbooru") {
      await throttle("gelbooru-ac", 350, signal);
      list = D.parseGelbooruAutocomplete(await acFetch(`${GEL}/index.php?page=autocomplete2&term=${encodeURIComponent(q)}&type=tag_query&limit=10`, {}, signal));
    } else {
      await throttle("rule34-ac", 300, signal);
      try { list = D.parseR34Autocomplete(await acFetch(`${R34_AC}/autocomplete.php?q=${encodeURIComponent(q)}`, {}, signal)); }
      catch (e) { if (signal?.aborted || R34_AC === R34) throw e; list = D.parseR34Autocomplete(await acFetch(`${R34}/autocomplete.php?q=${encodeURIComponent(q)}`, {}, signal)); }
    }
    acCache.set(key, { at: Date.now(), list });
    while (acCache.size > AC_MAX) acCache.delete(acCache.keys().next().value);
    return list;
  }
  async function autocomplete(qRaw, siteRaw, signal) {
    const q = D.normTag(D.bareTag(String(qRaw || "")).replace(/\*/g, "")).slice(0, 60);
    const want = String(siteRaw || "both").toLowerCase();
    const mapSite = (x) => (x === "r34" || x === "rule34" ? "rule34" : x === "gel" || x === "gelbooru" ? "gelbooru" : x === "e621" ? "e621" : "");
    const sites = want === "both" ? ["e621", "rule34"] : want === "all" ? ["e621", "rule34", "gelbooru"] : [...new Set(want.split(",").map((x) => mapSite(x.trim())).filter(Boolean))];
    if (!sites.length) return { ok: true, q, sites: {}, suggestions: [] };
    const status = {};
    if (q.length < 2) return { ok: true, q, sites: status, suggestions: [] };
    const got = await Promise.allSettled(sites.map((x) => acSite(x, q, signal)));
    const bySite = {};
    sites.forEach((x, i) => { if (got[i].status === "fulfilled") { bySite[x] = got[i].value; status[x] = "ok"; } else status[x] = String(got[i].reason?.message || "failed").slice(0, 120); });
    const banned = D.banMatcher([...lockedTags(), ...userBanned()]);
    return { ok: true, q, sites: status, suggestions: D.mergeSuggestions(bySite, { banned, limit: 12 }) };
  }

  // Rule34 posts carry only a flat tag list: ask its tag API for the types (artist / copyright / meta …), memory only.
  const r34Types = new Map();
  async function r34TagTypes(tags, signal, maxReq = 15) {
    const c = conf().r34 || {};
    const need = [...new Set(tags)].filter((t) => !r34Types.has(t));
    for (let i = 0, n = 0; i < need.length && n < maxReq; i += 100, n++) {
      try {
        const names = need.slice(i, i + 100).join(" ");
        const x = await getJson(`${R34}/index.php?page=dapi&s=tag&q=index&limit=100&names=${encodeURIComponent(names)}&api_key=${encodeURIComponent(c.key || "")}&user_id=${encodeURIComponent(c.user || "")}`, { key: "rule34", gap: 1100, signal, text: true });
        for (const m of String(x).matchAll(/<tag\b([^>]*)\/?>/g)) {
          const a = Object.fromEntries([...m[1].matchAll(/(\w+)="([^"]*)"/g)].map((y) => [y[1], y[2]]));
          if (a.name) r34Types.set(D.normTag(a.name.replace(/&amp;/g, "&").replace(/&#039;|&apos;/g, "'").replace(/&quot;/g, '"')), D.R34_TYPES[a.type] || "general");
        }
      } catch (e) { if (signal?.aborted) throw e; break; }
    }
  }
  const gelTypes = new Map();
  async function gelbooruTagTypes(tags, signal, maxReq = 15) {
    const c = conf().gelbooru || {};
    if (!c.key || !c.user) return;
    const need = [...new Set(tags)].filter((t) => !gelTypes.has(t));
    for (let i = 0, n = 0; i < need.length && n < maxReq; i += 100, n++) {
      try {
        const names = need.slice(i, i + 100).join(" ");
        const j = await getJson(`${GEL}/index.php?page=dapi&s=tag&q=index&json=1&limit=100&names=${encodeURIComponent(names)}&api_key=${encodeURIComponent(c.key)}&user_id=${encodeURIComponent(c.user)}`, { key: "gelbooru", gap: 1100, signal });
        const arr = Array.isArray(j?.tag) ? j.tag : Array.isArray(j) ? j : [];
        for (const a of arr) if (a?.name) gelTypes.set(D.normTag(a.name), D.R34_TYPES[a.type] || "general");
      } catch (e) { if (signal?.aborted) throw e; break; }
    }
  }
  // ---------- local folder import (read-only, encrypted directly into dataset storage) ----------
  const LOCAL_MAX_FILES = 5000, LOCAL_MAX_DEPTH = 4;
  function resolveLocalDir(raw) {
    const s = String(raw || "").trim();
    if (!s) throw err(400, "Type or pick a local folder path on the PC.");
    if (s.includes("\0")) throw err(400, "That folder path isn't valid.");
    const expanded = s === "~" ? home() : /^~[\/]/.test(s) ? path.join(home(), s.slice(2)) : s;
    if (!path.isAbsolute(expanded)) throw err(400, "Use a full folder path (e.g. C:\\Pictures\\dataset or /home/user/dataset).");
    const resolved = path.resolve(expanded);
    let st;
    try { st = fs.statSync(resolved); } catch (e) { throw err(400, e.code === "ENOENT" ? "That folder doesn't exist on the PC." : `Couldn't open that folder: ${e.message}`); }
    if (!st.isDirectory()) throw err(400, "That path is a file, not a folder.");
    return resolved;
  }
  async function browseLocalDir(raw) {
    const dirPath = raw ? resolveLocalDir(raw) : path.resolve(home());
    let ents;
    try { ents = await fsp.readdir(dirPath, { withFileTypes: true }); }
    catch (e) { throw err(400, `Couldn't read that folder: ${e.message}`); }
    const dirs = [];
    let imageCount = 0, truncated = false;
    for (const e of ents) {
      if (e.name.startsWith(".")) continue;
      if (e.isDirectory()) {
        if (dirs.length < 200) dirs.push({ name: e.name, path: path.join(dirPath, e.name) });
        else truncated = true;
      } else if (e.isFile() && /\.(png|jpe?g|webp)$/i.test(e.name)) {
        imageCount++;
      }
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    const parent = path.dirname(dirPath);
    return { ok: true, path: dirPath, parent: parent !== dirPath ? parent : "", dirs, imageCount, truncated };
  }
  async function listLocalImages(rootDir, recursive, signal) {
    const out = [];
    const walk = async (cur, depth) => {
      if (signal?.aborted || out.length >= LOCAL_MAX_FILES) return;
      let ents;
      try { ents = await fsp.readdir(cur, { withFileTypes: true }); } catch { return; }
      ents.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
      for (const e of ents) {
        if (signal?.aborted || out.length >= LOCAL_MAX_FILES) return;
        if (e.name.startsWith(".")) continue;
        const full = path.join(cur, e.name);
        if (e.isDirectory()) {
          if (recursive && depth < LOCAL_MAX_DEPTH) await walk(full, depth + 1);
        } else if (e.isFile() && /\.(png|jpe?g|webp)$/i.test(e.name)) {
          out.push(full);
        }
      }
    };
    await walk(rootDir, 0);
    return out;
  }
  async function readSidecarCaption(imgPath) {
    const txtPath = imgPath.replace(/\.[^.]+$/, ".txt");
    try {
      const st = await fsp.stat(txtPath);
      if (!st.isFile() || st.size > 16384) return "";
      const raw = await fsp.readFile(txtPath, "utf8");
      return raw.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 2000);
    } catch { return ""; }
  }
  // e621 implications for the commonest tags (antecedent → consequents), memory only; the simple rules cover the rest.
  async function e621Implications(tags, signal, maxReq = 5) {
    const out = new Map();
    for (let i = 0, n = 0; i < tags.length && n < maxReq; i += 40, n++) {
      try {
        const j = await getJson(`${E621}/tag_implications.json?limit=320&search[status]=active&search[antecedent_name]=${encodeURIComponent(tags.slice(i, i + 40).join(","))}`, { key: "e621", gap: 1000, signal });
        for (const r of Array.isArray(j) ? j : []) { const a = D.normTag(r.antecedent_name), c = D.normTag(r.consequent_name); if (a && c) out.set(a, [...(out.get(a) || []), c]); }
      } catch (e) { if (signal?.aborted) throw e; break; }
    }
    return out;
  }

  // ---------- jobs ----------
  // job.json holds only numbers and sealed blobs (the request, md5 list and captions are sealed), so the tag searched
  // for, the posts and the pictures can't be read off the disk.
  const jobs = new Map();
  const jdir = (id) => path.join(DS, id);
  let ver = 0; const waiters = new Set();
  function bump() { ver++; for (const w of [...waiters]) { waiters.delete(w); w(); } }
  function persistJob(j) {
    const keep = { id: j.id, v: 1, kind: j.kind, state: j.state, phase: j.phase, createdAt: j.createdAt, updatedAt: Date.now(), sealedReq: j.sealedReq, sealedSeen: j.sealedSeen, items: j.items, counts: j.counts, error: j.error, fix: j.fix, review: j.review, base: j.base, size: j.size, settings: j.settings, progress: j.progress, result: j.result, target: j.target, gatherNote: j.gatherNote || "" };
    try { fs.mkdirSync(jdir(j.id), { recursive: true, mode: 0o700 }); const f = path.join(jdir(j.id), "job.json"); fs.writeFileSync(f + ".tmp", JSON.stringify(keep), { mode: 0o600 }); fs.renameSync(f + ".tmp", f); } catch (e) { log.warn?.("[create-lora] couldn't save a job: " + e.message); }
  }
  function view(j, full = false) {
    const o = { id: j.id, state: j.state, phase: j.phase || "", createdAt: j.createdAt, counts: j.counts, target: j.target, error: j.error || "", fix: j.fix || "", review: !!j.review, base: j.base || "", size: j.size, kept: j.items.filter((x) => !x.rej).length, total: j.items.length, small: j.items.filter((x) => x.small).length, smallAdded: j.items.filter((x) => x.small && !x.rej).length, smallFloor: D.SMALL_FLOOR, progress: j.progress || null, result: j.result || null, hasSample: !!j.sample, needsUnlock: !!j.needsUnlock, hasLog: !!j.trainLog?.length };
    if (j.req) {
      o.req = { tags: j.req.tags, trigger: j.req.trigger, exclude: j.req.exclude, minScore: j.req.minScore, order: j.req.order, sources: j.req.sources, count: j.req.count, ckpt: j.req.ckpt };
      if (j.req.siteTags) o.req.siteTags = j.req.siteTags;
      if (j.req.siteExclude) o.req.siteExclude = j.req.siteExclude;
      if (j.req.localDir) o.req.localDir = j.req.localDir;
      if (j.req.localRecursive) o.req.localRecursive = true;
      // The exact search each site got (kept in memory only, like the request itself; never written to job.json in the clear).
      try { o.queries = Object.fromEntries((j.req.sources || []).map((x) => [x, shownQuery(x, j.req, !!j.coreUsed?.[x])])); } catch {}
    }
    else { o.locked = true; if (unsealing.has(j.id)) o.opening = true; else if (j.unsealErr) o.openErr = j.unsealErr; }
    if (j.scan) o.scan = j.scan;
    if (j.gatherNote) o.note = j.gatherNote;
    if (full) { o.settings = j.settings || null; if (j.trainLog?.length) o.trainLog = j.trainLog.slice(-60); }
    return o;
  }
  function boot() {
    let ents = []; try { ents = fs.readdirSync(DS, { withFileTypes: true }); } catch {}
    for (const e of ents) {
      if (e.isDirectory() && e.name.startsWith(".train-")) { wipeDir(path.join(DS, e.name)).then(() => log.info?.("[create-lora] wiped a training folder left by an earlier run")).catch(() => {}); continue; }
      if (!e.isDirectory() || !ID_RE.test(e.name)) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(DS, e.name, "job.json"), "utf8"));
        j.items ||= []; j.counts ||= {};
        if (["gathering", "queued"].includes(j.state)) { j.state = "paused"; j.error = "The helper closed while gathering. Press Resume to carry on."; }
        if (["training", "starting"].includes(j.state)) { j.state = "ready"; j.error = "The helper closed during training, so it stopped. The training folder was wiped. Press Train to start again."; j.progress = null; }
        jobs.set(j.id, j); persistJob(j);
      } catch {}
    }
    refreshBanned().catch(() => {});
    // Warm up in the background so the first poll already finds everything open (Windows DPAPI is slow the first time).
    for (const j of jobs.values()) if (j.kind === "local" && j.sealedReq) unsealBg(j, "");
    trainerCached();
  }
  // Opening a job's sealed request (needs the key) is never done inside a poll: it runs in the background (one at a time per job), the
  // poll waits at most ~1 s for it, and the page gets {opening:true} until it's done (a bump then wakes the next poll).
  const unsealing = new Map();
  function unsealBg(j, sid) {
    if (j.req || !j.sealedReq) return null;
    if (j.unsealFailAt && Date.now() - j.unsealFailAt < 30_000) return null;
    let p = unsealing.get(j.id);
    if (!p) {
      p = unsealReq(j, sid).then(() => { j.unsealErr = ""; bump(); }, (e) => { if (!(e.locked || e.status === 423)) { j.unsealFailAt = Date.now(); j.unsealErr = e.message; bump(); } }).finally(() => unsealing.delete(j.id));
      unsealing.set(j.id, p);
    }
    return p;
  }
  async function unsealReq(j, sid) {
    if (j.req) return j.req;
    try { const r = JSON.parse(await openText(j.kind, sid, j.sealedReq)); j.seen = new Set(j.sealedSeen ? JSON.parse(await openText(j.kind, sid, j.sealedSeen)) : []); j.req = r; }
    catch (e) { if (e.locked || e.status === 423) throw err(423, "The image vault is locked. Unlock it to open this job.", { locked: true }); throw e; }
    return j.req;
  }
  function cleanReq(b) {
    // Shared tags: "-tag" in the box is left out (it used to be dropped), "~a ~b" means any of them.
    const main = D.parseTagField(Array.isArray(b.tags) ? b.tags.join(" ") : b.tags);
    const tags = main.tags.slice(0, 6);
    const exclude = D.mergeBanned(main.exclude, D.splitTags(b.exclude).map((t) => t.replace(/^[-~]+/, "")).filter(Boolean)).slice(0, 40);
    const sources = D.ALL_SOURCES.filter((x) => (Array.isArray(b.sources) ? b.sources : ["e621", "rule34"]).includes(x));
    if (!sources.length) throw err(400, "Pick at least one source.");
    const online = sources.filter((x) => x !== "local");
    const localDir = sources.includes("local") ? resolveLocalDir(b.localDir) : "";
    const localRecursive = !!(sources.includes("local") && b.localRecursive);
    // Per-site tags (1.7.23): a filled-in site box is used INSTEAD of the shared tags on that site; its "-tags" are left out there only.
    const siteTags = {}, siteExclude = {};
    for (const src of online) {
      const raw = b.siteTags && typeof b.siteTags === "object" ? b.siteTags[src] : "";
      const f = D.parseTagField(Array.isArray(raw) ? raw.join(" ") : raw);
      if (f.tags.length) siteTags[src] = f.tags.slice(0, 6);
      if (f.exclude.length) siteExclude[src] = f.exclude.slice(0, 40);
    }
    const SN = { e621: "e621", rule34: "Rule34", gelbooru: "Gelbooru", deviantart: "DeviantArt", local: "Local folder" };
    if (online.length && !tags.length && !online.every((x) => siteTags[x])) throw err(400, online.some((x) => siteTags[x]) ? `Type a tag for ${online.filter((x) => !siteTags[x]).map((x) => SN[x] || x).join(" and ")} too (or in the main tag box).` : "Type a tag to gather images for.");
    const match = D.banMatcher([...lockedTags(), ...userBanned()]);
    const hit = [...tags, ...Object.values(siteTags).flat()].map(D.bareTag).find((t) => match(t));
    if (hit) throw err(400, `“${hit}” is on the banned list, so it can't be gathered.`, { banned: true });
    const first = [...tags, ...online.flatMap((x) => siteTags[x] || [])].map(D.bareTag).find((t) => !t.includes("*")) || D.bareTag(tags[0] || Object.values(siteTags).flat()[0] || "").replace(/\*/g, "") || (localDir ? path.basename(localDir).replace(/[^a-zA-Z0-9_-]+/g, " ").trim() : "");
    const trigger = String(b.trigger || "").trim().replace(/[,\n\r]/g, " ").slice(0, 60) || first.replace(/_\([^)]*\)$/, "").replace(/_/g, " ") || "lora_concept";
    if (D.bannedHit(D.textSafetyTokens(trigger), match)) throw err(400, "That trigger word is on the banned list.", { banned: true });
    const size = D.SIZES.includes(Number(b.size)) ? Number(b.size) : D.recommendedSize(b.base);
    return {
      tags, exclude, sources, trigger, size,
      ...(Object.keys(siteTags).length ? { siteTags } : {}), ...(Object.keys(siteExclude).length ? { siteExclude } : {}),
      ...(localDir ? { localDir, ...(localRecursive ? { localRecursive: true } : {}) } : {}),
      count: D.clampInt(b.count, D.COUNT_MIN, D.COUNT_MAX, D.DEFAULT_COUNT),
      minScore: D.clampInt(b.minScore, 0, 100000, 0),
      order: D.GRAB_ORDERS[b.order] ? b.order : "score",
      review: b.review !== false, ckpt: String(b.ckpt || "").slice(0, 300), base: String(b.base || "").slice(0, 40),
      advanced: b.advanced && typeof b.advanced === "object" ? b.advanced : {},
    };
  }
  async function create(b = {}, sid = "") {
    if (Array.isArray(b.userBanned)) setUserBanned(b.userBanned);
    const req = cleanReq(b);
    if (req.sources.includes("rule34") && !(conf().r34.key && conf().r34.user)) throw err(400, "Rule34 needs your API key and user ID first (rule34.xxx → My Account → Options → API Access Credentials). Paste them under Sites, or untick Rule34.", { fix: "r34" });
    if (req.sources.includes("gelbooru") && !(conf().gelbooru.key && conf().gelbooru.user)) throw err(400, "Gelbooru needs your API key and user ID first (gelbooru.com → My Account → Options → API Access Credentials). Paste them under Sites, or untick Gelbooru.", { fix: "gelbooru" });
    const running = [...jobs.values()].find((x) => ["gathering", "training", "starting"].includes(x.state));
    if (running) throw err(409, "Another Create LoRA job is running. Wait for it or stop it first.", { busy: true });
    const s = await sealer();
    const id = crypto.randomBytes(9).toString("base64url").toLowerCase().replace(/[^a-z0-9]/g, "x").slice(0, 12);
    const j = { id, kind: s.kind, state: "gathering", phase: "searching", createdAt: Date.now(), req, seen: new Set(), sealedReq: s.pubText(JSON.stringify(req)), items: [], counts: { checked: 0, banned: 0, excluded: 0, dup: 0, small: 0, lowScore: 0, animated: 0, failed: 0 }, review: req.review, base: req.base, size: req.size, target: req.count, sid };
    jobs.set(id, j); persistJob(j); bump();
    gather(j).catch(() => {});
    return view(j);
  }
  async function resume(j, sid) {
    await unsealReq(j, sid);
    if (j.state !== "paused") return view(j);
    j.state = "gathering"; j.error = ""; j.sid = sid; persistJob(j); bump();
    gather(j).catch(() => {});
    return view(j);
  }

  // Keep the PC awake while gathering / training / installing the trainer (released in finally{}: done, error, stop, panic).
  const awakeFor = async (reason, fn) => { const rel = keepAwake?.acquire(reason); try { return await fn(); } finally { rel?.(); } };
  const gather = (j) => awakeFor("gathering training images", () => gatherNow(j));
  const train = (j, o) => awakeFor("training a LoRA", () => trainNow(j, o));
  async function gatherNow(j) {
    const ac = new AbortController(); j.ac = ac; const signal = ac.signal;
    const req = j.req; const s = await sealer().catch(() => null);
    const sealFn = j.kind === "vault" ? (buf) => vault.sealBuffer(buf) : s?.seal;
    const match = D.banMatcher([...lockedTags(), ...userBanned()]);
    const exclBy = Object.fromEntries(req.sources.map((x) => [x, D.banMatcher(D.excludeFor(req, x))]));
    j.coreUsed = {};
    const pages = Object.fromEntries(req.sources.map((x) => [x, 0]));
    const done = Object.fromEntries(req.sources.map((x) => [x, false]));
    // Only full-size pictures count toward req.count; small extras (opt-in, see dataset-core SMALL_FLOOR) don't, so gathering still
    // looks for full-size ones. Old jobs have no small items, so nothing changes for them.
    const kept = () => { let k = 0; for (const x of j.items) if (!x.small) k++; return k; };
    const smallKept = () => j.items.length - kept();
    const smallMax = D.smallCap(req.count);
    const core = {}, siteErr = {}, fetched = Object.fromEntries(req.sources.map((x) => [x, 0]));
    // 1.7.20: paging keeps going until req.count usable pictures, or every site has really run out. A site is "out" only when it
    // returns an empty page, its numbered-page ceiling is reached, it answers with a pagination-limit error, or STALE_PAGES pages in a
    // row bring no post it hadn't already shown. Pages whose posts were ALL skipped (banned, excluded, animated, duplicates, too
    // small, low score) or that came back a little short (deleted / hidden posts) never end a site.
    const ids = Object.fromEntries(req.sources.map((x) => [x, new Set()]));
    const stale = Object.fromEntries(req.sources.map((x) => [x, 0]));
    const cursor = {}; // e621 newest-first: lowest id seen, for "b<id>" paging past page 750
    const ended = {};  // why each site stopped (shown when fewer than req.count were found)
    const NAMES = { e621: "e621", rule34: "Rule34", gelbooru: "Gelbooru", deviantart: "DeviantArt", local: "Local folder" };
    const SRC_CODE = { e621: "e", rule34: "r", gelbooru: "g", deviantart: "d", local: "l" };
    j.scan = Object.fromEntries(req.sources.map((x) => [x, { pages: 0, posts: 0, done: false }]));
    const endSite = (src, why) => { done[src] = true; ended[src] = why; j.scan[src].done = true; };
    let lastSave = Date.now();
    let consecFail = 0, stalls = 0;
    const failed = (why) => { j.counts.failed++; const w = String(why || "failed").slice(0, 60); const m = (j.counts.failWhy ||= {}); m[w] = (m[w] || 0) + 1; };
    imgSlow.e621 = 0; imgSlow.rule34 = 0; imgSlow.gelbooru = 0; imgSlow.deviantart = 0;
    const saveSeen = () => { j.sealedSeen = (j.kind === "vault" ? V.sealText(Buffer.from(vault.pubKey(), "base64"), JSON.stringify([...j.seen])) : s.pubText(JSON.stringify([...j.seen]))); persistJob(j); };
    try {
      while (kept() < req.count && req.sources.some((x) => !done[x])) {
        for (const src of req.sources) {
          if (done[src] || kept() >= req.count) continue;
          if (signal.aborted) throw err(499, "cancelled");
          if (src === "local") {
            j.phase = "downloading"; bump();
            let files;
            try { files = await listLocalImages(resolveLocalDir(req.localDir), !!req.localRecursive, signal); }
            catch (e) { j.counts.localError = e.message; siteErr.local = e; endSite("local", "Local folder failed"); continue; }
            j.scan.local.pages = 1; j.scan.local.posts = files.length; fetched.local = files.length;
            for (const fp of files) {
              if (signal.aborted) throw err(499, "cancelled");
              if (kept() >= req.count) break;
              j.counts.checked++;
              let buf;
              try {
                const st = await fsp.stat(fp);
                if (!st.isFile() || st.size > MAX_IMG) { failed(st.size > MAX_IMG ? "too big" : "not a file"); continue; }
                buf = await fsp.readFile(fp);
              } catch (e) { failed("couldn't read: " + (e.code || e.message)); continue; }
              const sidecar = await readSidecarCaption(fp);
              const safetyToks = D.textSafetyTokens(path.basename(fp, path.extname(fp)) + " " + sidecar);
              if (D.bannedHit(safetyToks, match)) { j.counts.banned++; buf.fill(0); continue; }
              if (D.bannedHit(safetyToks, exclBy.local)) { j.counts.excluded++; buf.fill(0); continue; }
              const mime = V.sniffMime(buf);
              if (!/^image\/(jpeg|png|webp)$/.test(mime)) { j.counts.animated++; buf.fill(0); continue; }
              const dim = V.imageSize(buf);
              if (!dim || !D.aboveFloor(dim.w, dim.h)) { j.counts.small++; buf.fill(0); continue; }
              let small = false;
              if (!D.meetsSize(dim.w, dim.h, req.size)) { if (smallKept() >= smallMax) { j.counts.small++; buf.fill(0); continue; } small = true; }
              const md5 = crypto.createHash("md5").update(buf).digest("hex");
              if (j.seen.has(md5)) { j.counts.dup++; buf.fill(0); continue; }
              j.seen.add(md5);
              const n = j.items.length ? j.items[j.items.length - 1].n + 1 : 1;
              const meta = { v: 1, mime, src: "local", post: path.basename(fp), tags: { "": [] }, w: dim.w, h: dim.h, variant: "local", caption: sidecar, ...(sidecar ? { captionEdited: true } : {}), ...(small ? { small: true } : {}) };
              let saved = false, bytes = 0;
              for (let t = 0; t < 3 && !saved; t++) {
                try {
                  const plain = V.packItem(meta, buf, null);
                  const sealed = sealFn(plain); plain.fill(0);
                  const f = path.join(jdir(j.id), n + ".bin");
                  await fsp.writeFile(f + ".tmp", sealed, { mode: 0o600 }); await fsp.rename(f + ".tmp", f);
                  bytes = sealed.length; saved = true;
                } catch (e) { if (signal.aborted) throw err(499, "cancelled"); if (t === 2) { failed("couldn't save: " + (e.code || e.message)); } else await sleep(300 * (t + 1), signal); }
              }
              buf.fill(0);
              if (!saved) { j.seen.delete(md5); continue; }
              j.items.push({ n, w: dim.w, h: dim.h, src: "l", rej: small, bytes, vk: "local", ...(small ? { small: true } : {}) });
              if (small) j.counts.smallKept = (j.counts.smallKept || 0) + 1;
              bump();
              if (Date.now() - lastSave > 3000) { saveSeen(); lastSave = Date.now(); }
            }
            endSite("local", files.length ? "Local folder finished" : "Local folder had no PNG/JPG/WebP images");
            continue;
          }
          const pg = pages[src];
          const useCursor = src === "e621" && req.order === "newest" && pg >= PAGE_CEILING.e621 && cursor[src];
          if (pg >= PAGE_CEILING[src] && !useCursor) { endSite(src, `${NAMES[src]} reached its last search page (${PAGE_CEILING[src]})`); continue; }
          j.phase = "searching"; bump();
          let posts;
          try {
            pages[src]++;
            try { posts = await fetchPage(src, req, pg, signal, !!core[src], useCursor ? cursor[src] : ""); }
            catch (e) {
              // A refused long query (HTTP 400/422, e.g. too many tags) is retried plain; the local checks still apply every banned tag.
              if (signal.aborted || core[src] || ![400, 422].includes(e.status) || buildQuery(src, req) === buildQuery(src, req, true)) throw e;
              core[src] = true; j.coreUsed[src] = true; posts = await fetchPage(src, req, pg, signal, true, useCursor ? cursor[src] : "");
            }
            // An empty FIRST page is repeated plain once, in case the extra "-tags" made the search come back empty.
            if (!posts.length && pg === 0 && !core[src] && buildQuery(src, req) !== buildQuery(src, req, true)) { core[src] = true; j.coreUsed[src] = true; posts = await fetchPage(src, req, pg, signal, true); }
          } catch (e) {
            if (signal.aborted) throw e;
            // Past the first page, a "can't go further" answer (e.g. e621 410 "beyond page 750", which getJson reports as 502) means the site ran out, not a failure.
            if (pg > 0 && [400, 404, 410, 422, 502].includes(e.status) && /page|beyond|further|offset|pid|range|limit/i.test(e.message) && !/Couldn't reach|isn't JSON/i.test(e.message) && !/tags?\b/i.test(e.message.replace(/page/gi, ""))) { endSite(src, `${NAMES[src]} has no more search pages`); continue; }
            // One site failing (no key, rate limit, down, refused) doesn't stop the other; the page shows why.
            j.counts[src + "Error"] = e.message; siteErr[src] = e; endSite(src, `${NAMES[src]} failed`); log.warn?.(`[create-lora] ${src}: ${e.message}`);
            continue;
          }
          fetched[src] += posts.length;
          j.scan[src].pages = pages[src]; j.scan[src].posts += posts.length;
          if (!posts.length) { endSite(src, `${NAMES[src]} ran out of posts`); bump(); continue; }
          let fresh = 0;
          for (const p of posts) { const k = String(p.id); if (!ids[src].has(k)) { ids[src].add(k); fresh++; } }
          if (src === "e621") { const lo = Math.min(...posts.map((p) => Number(p.id)).filter((n) => n > 0)); if (Number.isFinite(lo) && lo > 0 && (!cursor[src] || lo < cursor[src])) cursor[src] = String(lo); }
          if (!fresh) {
            if (++stale[src] >= STALE_PAGES) endSite(src, `${NAMES[src]} kept returning the same posts`);
            bump(); continue;
          }
          stale[src] = 0;
          j.phase = "downloading"; bump();
          for (const p of posts) {
            if (signal.aborted) throw err(499, "cancelled");
            if (kept() >= req.count) break;
            j.counts.checked++;
            // 1. Banned tags: the WHOLE tag list (and title/description/category for DeviantArt), whatever the search did.
            if (src === "deviantart" && D.isDeviantArtPhotoOrReal(p)) { j.counts.banned++; continue; }
            const checkTags = p.safetyTags || p.flat;
            if (D.bannedHit(checkTags, match)) { j.counts.banned++; continue; }
            if (p.deleted) { failed("deleted post"); continue; }
            if (p.md5 && j.seen.has(p.md5)) { j.counts.dup++; continue; }
            if (D.bannedHit(checkTags, exclBy[src])) { j.counts.excluded++; continue; }
            if (D.isAnimated(p.ext, p.flat) || !D.isStillImage(p.ext)) { j.counts.animated++; continue; }
            if (src !== "deviantart" && req.minScore > 0 && !(p.score > req.minScore)) { j.counts.lowScore++; continue; }
            let v = D.pickVariant(p.variants, req.size), small = false;
            if (!v) {
              // Too small for the chosen size: kept as an opt-in extra if it's above the floor and the cap isn't reached. It has
              // already passed every check above (permanent + user banned tags, leave-out tags, deleted, duplicate md5, animated, score).
              v = smallKept() < smallMax ? D.pickSmallVariant(p.variants) : null;
              if (!v) { j.counts.small++; continue; }
              small = true;
            }
            if (!imgHostOk(v.url, src)) { failed("picture address not allowed"); continue; }
            let buf;
            try { buf = await getImage(v.url, src, signal); consecFail = 0; }
            catch (e) {
              if (signal.aborted) throw err(499, "cancelled");
              failed(e.message);
              // Several pictures in a row failing for a transient reason (rate limit, timeouts): wait, then go on, rather than burning
              // through every post. After 4 such waits with no picture in between, stop with the real reason.
              if (e.transient && ++consecFail >= 6) {
                consecFail = 0;
                if (++stalls > 4) throw err(502, `Pictures keep failing to download (${Object.entries(j.counts.failWhy || {}).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${k} ×${n}`).join(", ")}). Try again in a few minutes.`);
                j.phase = "waiting"; bump(); await sleep(20000, signal); j.phase = "downloading";
              }
              continue;
            }
            stalls = 0;
            const mime = V.sniffMime(buf);
            if (!/^image\/(jpeg|png|webp)$/.test(mime)) { j.counts.animated++; buf.fill(0); continue; }
            const dim = V.imageSize(buf) || { w: v.w, h: v.h };
            // The file's real size decides, not what the site said: under the floor is skipped (never saved); under the preferred
            // size is a small extra (if there's room) instead of a full-size picture.
            if (!D.aboveFloor(dim.w, dim.h)) { j.counts.small++; buf.fill(0); continue; }
            if (!small && !D.meetsSize(dim.w, dim.h, req.size)) { if (smallKept() >= smallMax) { j.counts.small++; buf.fill(0); continue; } small = true; }
            const md5 = crypto.createHash("md5").update(buf).digest("hex");
            if (j.seen.has(md5)) { j.counts.dup++; buf.fill(0); continue; }
            if (p.md5) j.seen.add(p.md5); j.seen.add(md5);
            const n = j.items.length ? j.items[j.items.length - 1].n + 1 : 1;
            const meta = { v: 1, mime, src, post: p.id, tags: p.tags, w: dim.w, h: dim.h, variant: v.kind, caption: "", ...(small ? { small: true } : {}) };
            // Saving can fail briefly on Windows (antivirus holding the file): try 3 times, then count this one as failed, don't stop the job.
            let saved = false, bytes = 0;
            for (let t = 0; t < 3 && !saved; t++) {
              try {
                const plain = V.packItem(meta, buf, null);
                const sealed = sealFn(plain); plain.fill(0);
                const f = path.join(jdir(j.id), n + ".bin");
                await fsp.writeFile(f + ".tmp", sealed, { mode: 0o600 }); await fsp.rename(f + ".tmp", f);
                bytes = sealed.length; saved = true;
              } catch (e) { if (signal.aborted) throw err(499, "cancelled"); if (t === 2) { failed("couldn't save: " + (e.code || e.message)); } else await sleep(300 * (t + 1), signal); }
            }
            buf.fill(0);
            if (!saved) { j.seen.delete(md5); if (p.md5) j.seen.delete(p.md5); continue; }
            // Small extras start left out (rej) and are only trained on if the user adds them in Review (the same rej toggle).
            j.items.push({ n, w: dim.w, h: dim.h, src: SRC_CODE[src] || "r", rej: small, bytes, vk: v.kind, ...(small ? { small: true } : {}) });
            if (small) j.counts.smallKept = (j.counts.smallKept || 0) + 1;
            bump();
            if (Date.now() - lastSave > 3000) { saveSeen(); lastSave = Date.now(); }
          }
        }
      }
      saveSeen();
      const failTxt = Object.entries(j.counts.failWhy || {}).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${k} ×${n}`).join(", ");
      const smallTxt = smallKept() ? ` Also kept ${smallKept()} smaller picture${smallKept() === 1 ? "" : "s"} (under the preferred size) in Review; they aren't trained on unless you add them.` : "";
      j.gatherNote = kept() < req.count ? `Found ${kept()} of ${req.count} pictures: ${req.sources.map((x) => ended[x] || `${NAMES[x]} stopped`).join("; ")}. Checked ${j.counts.checked} posts (${req.sources.map((x) => `${NAMES[x]} returned ${fetched[x]}`).join(", ")}).${req.minScore > 0 ? ` Only posts scoring higher than ${req.minScore} were searched; lower "Score higher than" to find more.` : ""}${failTxt ? ` Couldn't download: ${failTxt}.` : ""}${smallTxt}` : "";
      // No full-size picture but some small ones: go to Review (never auto-train) so the user can choose to add them.
      if (!kept() && smallKept()) j.review = true;
      if (!j.items.length) {
        const names = { e621: "e621", rule34: "Rule34" };
        const errs = req.sources.filter((x) => siteErr[x]).map((x) => `${names[x]}: ${siteErr[x].message}`);
        const fix = req.sources.map((x) => siteErr[x]?.fix).find(Boolean);
        const why = j.counts.checked ? `None of the ${j.counts.checked} posts found could be used (banned ${j.counts.banned}, excluded ${j.counts.excluded}, too small ${j.counts.small}, animated ${j.counts.animated}, score too low ${j.counts.lowScore}, duplicates ${j.counts.dup}, couldn't download ${j.counts.failed}${j.counts.failWhy ? " (" + Object.entries(j.counts.failWhy).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${k} ×${n}`).join(", ") + ")" : ""}).` : "";
        if (errs.length) throw err(siteErr[req.sources.find((x) => siteErr[x])].status || 502, (why ? why + " " : "") + (errs.length === req.sources.length || !why ? "The search failed. " : "") + errs.join(" · ") + (!why && errs.length < req.sources.length ? ` · ${req.sources.filter((x) => !siteErr[x]).map((x) => names[x]).join(", ")} found no posts for that search.` : ""), fix ? { fix } : {});
        throw err(404, why || `The sites answered, but found no posts for that search (${req.sources.map((x) => `${names[x]} ${fetched[x]}`).join(", ")}). Check the tag spelling, or lower the minimum score.`);
      }
      j.phase = "captioning"; bump();
      await caption(j, signal);
      j.ac = null;
      if (j.review) { j.state = "review"; j.phase = ""; persistJob(j); bump(); return; }
      j.state = "ready"; persistJob(j); bump();
      train(j, { sid: j.sid }).catch(() => {});
    } catch (e) {
      j.ac = null;
      if (e.status === 499 || signal.aborted) { if (j.state !== "cancelled") { j.state = j.items.length ? "paused" : "cancelled"; j.error = j.stopWhy || (j.items.length ? "Stopped. Press Resume to carry on." : ""); } }
      else { j.state = j.items.length ? "paused" : "error"; j.error = e.message; j.fix = e.fix || ""; }
      try { saveSeen(); } catch { persistJob(j); }
      bump();
    }
  }
  // Captions: the post's useful tags only (see dataset-core buildCaptions), trigger word first.
  async function caption(j, signal, sid = j.sid) {
    const op = await opener(j.kind, sid);
    const s = j.kind === "vault" ? (b) => vault.sealBuffer(b) : (await sealer()).seal;
    const live = j.items;
    const metas = [];
    for (const it of live) { const pl = await op.open(await fsp.readFile(path.join(jdir(j.id), it.n + ".bin"))); const u = V.unpackItem(pl); metas.push({ it, meta: u.meta }); pl.fill(0); }
    if (j.req.sources.includes("rule34")) {
      const all = metas.filter((m) => m.meta.src === "rule34").flatMap((m) => m.meta.tags[""] || []);
      const freq = new Map(); for (const t of all) freq.set(t, (freq.get(t) || 0) + 1);
      await r34TagTypes([...freq].sort((a, b) => b[1] - a[1]).map(([t]) => t), signal);
      for (const m of metas) if (m.meta.src === "rule34") {
        const by = {};
        for (const t of m.meta.tags[""] || []) { const c = r34Types.get(t) ?? ""; (by[c] ||= []).push(t); }
        m.byCat = by;
      }
    }
    if (j.req.sources.includes("gelbooru")) {
      const all = metas.filter((m) => m.meta.src === "gelbooru").flatMap((m) => m.meta.tags[""] || []);
      const freq = new Map(); for (const t of all) freq.set(t, (freq.get(t) || 0) + 1);
      await gelbooruTagTypes([...freq].sort((a, b) => b[1] - a[1]).map(([t]) => t), signal);
      for (const m of metas) if (m.meta.src === "gelbooru") {
        const by = {};
        for (const t of m.meta.tags[""] || []) { const c = gelTypes.get(t) ?? ""; (by[c] ||= []).push(t); }
        m.byCat = by;
      }
    }
    const freq = new Map(); for (const m of metas) for (const t of Object.values(m.byCat || m.meta.tags).flat()) freq.set(t, (freq.get(t) || 0) + 1);
    const top = [...freq].sort((a, b) => b[1] - a[1]).slice(0, 200).map(([t]) => t);
    const implies = top.length ? await e621Implications(top, signal).catch((e) => { if (signal?.aborted) throw e; return new Map(); }) : new Map();
    const st = D.cleanAdvanced(j.req.advanced, D.recommendSettings(j.base, live.length, j.size));
    const caps = D.buildCaptions(metas.map((m) => ({ tags: m.byCat || m.meta.tags })), { trigger: j.req.trigger, drop: [...D.allReqTags(j.req), ...D.allReqExclude(j.req)], banned: D.banMatcher([...lockedTags(), ...userBanned()]), maxTags: st.maxTags, nearAll: st.nearAll, keepCopyright: st.keepCopyright, implies });
    for (let i = 0; i < metas.length; i++) {
      const m = metas[i];
      if (m.meta.captionEdited) continue;
      const f = path.join(jdir(j.id), m.it.n + ".bin");
      const u = V.unpackItem(await op.open(await fsp.readFile(f)));
      u.meta.caption = caps[i];
      const pl = V.packItem(u.meta, u.image, null);
      await fsp.writeFile(f + ".tmp", s(pl), { mode: 0o600 }); await fsp.rename(f + ".tmp", f);
      pl.fill(0); u.image.fill(0);
    }
  }
  async function readItem(j, n, sid) {
    const it = j.items.find((x) => x.n === n); if (!it) throw err(404, "Not found");
    const op = await opener(j.kind, sid);
    let pl; try { pl = await op.open(await fsp.readFile(path.join(jdir(j.id), n + ".bin"))); } catch (e) { if (e.status === 423 || e.locked) throw e; throw err(422, "This file is damaged or was sealed with another key."); }
    return { it, ...V.unpackItem(pl) };
  }
  async function items(j, sid) {
    await unsealReq(j, sid);
    const op = await opener(j.kind, sid);
    const out = [];
    for (const it of j.items) {
      let caption = "";
      try { const u = V.unpackItem(await op.open(await fsp.readFile(path.join(jdir(j.id), it.n + ".bin")))); caption = u.meta.caption || ""; u.image.fill(0); } catch (e) { if (e.status === 423 || e.locked) throw e; }
      out.push({ n: it.n, w: it.w, h: it.h, src: it.src, rej: !!it.rej, caption, ...(it.small ? { small: true } : {}) });
    }
    return { ok: true, job: view(j, true), items: out };
  }
  async function patchItems(j, b, sid) {
    const s = j.kind === "vault" ? (x) => vault.sealBuffer(x) : (await sealer()).seal;
    for (const ch of (Array.isArray(b.items) ? b.items : [b]).slice(0, 1000)) {
      const it = j.items.find((x) => x.n === Number(ch.n)); if (!it) continue;
      if (typeof ch.rej === "boolean") it.rej = ch.rej;
      if (typeof ch.caption === "string") {
        const r = await readItem(j, it.n, sid);
        r.meta.caption = ch.caption.replace(/[\r\n]+/g, " ").slice(0, 2000); r.meta.captionEdited = true;
        const pl = V.packItem(r.meta, r.image, null);
        const f = path.join(jdir(j.id), it.n + ".bin");
        await fsp.writeFile(f + ".tmp", s(pl), { mode: 0o600 }); await fsp.rename(f + ".tmp", f);
        pl.fill(0); r.image.fill(0);
      }
    }
    persistJob(j); bump();
    return view(j);
  }

  // ---------- trainer ----------
  const home = () => env.LMW_HOME || os.homedir();
  const TRAINER_HOME = () => path.join(dir, "trainer");
  const pyIn = (venv) => (platform === "win32" ? path.join(venv, "Scripts", "python.exe") : path.join(venv, "bin", "python"));
  function trainerCands() {
    const c = conf().trainer || {};
    const cands = [];
    if (env.LMW_LORA_TRAINER_DIR) cands.push({ dir: env.LMW_LORA_TRAINER_DIR, python: env.LMW_LORA_TRAINER_PYTHON || "", how: "test" });
    if (c.dir) cands.push({ dir: c.dir, python: c.python || "", how: "set by you" });
    const h = home();
    const roots = [[path.join(TRAINER_HOME(), "sd-scripts"), path.join(TRAINER_HOME(), "venv"), "installed by the helper"], [path.join(h, "kohya_ss", "sd-scripts"), path.join(h, "kohya_ss", "venv"), "kohya_ss"], [path.join(h, "sd-scripts"), path.join(h, "sd-scripts", "venv"), "sd-scripts"]];
    if (platform === "win32") for (const d of ["C:\\kohya_ss", "D:\\kohya_ss", "C:\\AI\\kohya_ss"]) roots.push([path.join(d, "sd-scripts"), path.join(d, "venv"), "kohya_ss"]);
    for (const [d, venv, how] of roots) cands.push({ dir: d, python: pyIn(venv), how });
    return { cands, aitk: [path.join(h, "ai-toolkit"), "C:\\ai-toolkit"] };
  }
  function detectTrainer() {
    const { cands, aitk: ak } = trainerCands();
    for (const x of cands) {
      if (!x.dir || !fs.existsSync(path.join(x.dir, "train_network.py"))) continue;
      if (x.python && !fs.existsSync(x.python) && path.isAbsolute(x.python)) continue;
      // No python given: the venv beside the folder (kohya_ss keeps <root>\venv next to <root>\sd-scripts) before whatever "python" is on PATH.
      const guess = x.python ? "" : TE.guessPython(x.dir, { exists: fs.existsSync, win: platform === "win32" });
      const py = x.python || guess || (platform === "win32" ? "python" : "python3");
      return { found: true, kind: "kohya", dir: x.dir, python: py, pythonFrom: x.python ? "configured" : guess ? "venv beside the folder" : "PATH", how: x.how, sdxl: fs.existsSync(path.join(x.dir, "sdxl_train_network.py")) };
    }
    const aitk = ak.find((d) => fs.existsSync(path.join(d, "run.py")));
    return { found: false, aiToolkit: aitk || "", install: installPlan() };
  }
  // Same look, without blocking the event loop: a missing / sleeping / network drive (D:\\, a mapped share) can stall a sync check for
  // many seconds, which froze every request, the poll included.
  async function detectTrainerAsync() {
    const { cands, aitk: ak } = trainerCands();
    const ex = (f) => fsp.access(f).then(() => true, () => false);
    for (const x of cands) {
      if (!x.dir || !(await ex(path.join(x.dir, "train_network.py")))) continue;
      if (x.python && path.isAbsolute(x.python) && !(await ex(x.python))) continue;
      let guess = ""; if (!x.python) { const w = platform === "win32", P = w ? path.win32 : path.posix; for (const b of [x.dir, P.dirname(x.dir)]) { for (const v of ["venv", ".venv"]) { const c = w ? P.join(b, v, "Scripts", "python.exe") : P.join(b, v, "bin", "python"); if (await ex(c)) { guess = c; break; } } if (guess) break; } }
      const py = x.python || guess || (platform === "win32" ? "python" : "python3");
      return { found: true, kind: "kohya", dir: x.dir, python: py, pythonFrom: x.python ? "configured" : guess ? "venv beside the folder" : "PATH", how: x.how, sdxl: await ex(path.join(x.dir, "sdxl_train_network.py")) };
    }
    let aitk = ""; for (const d of ak) if (await ex(path.join(d, "run.py"))) { aitk = d; break; }
    return { found: false, aiToolkit: aitk, install: installPlan() };
  }
  // What the polls and the Trainer box read: the last answer, refreshed in the background every 8 s. (The very first look is sync.)
  let trCache = null, trAt = 0, trBusy = false;
  function trainerCached() {
    if (!trCache) { trCache = detectTrainer(); trAt = Date.now(); return trCache; }
    if (!trBusy && Date.now() - trAt > 8000) {
      trBusy = true;
      detectTrainerAsync().then((v) => { if (JSON.stringify(v) !== JSON.stringify(trCache)) { trCache = v; bump(); } }).catch(() => {}).finally(() => { trAt = Date.now(); trBusy = false; });
    }
    return trCache;
  }
  function installPlan() {
    return {
      dir: TRAINER_HOME(),
      needs: ["Python 3.10 or 3.11, 64-bit (if it's missing or not on PATH, the helper offers to set it up for you)", "Git (git-scm.com)", "An NVIDIA GPU with 8 GB+ (12 GB+ for SDXL / Pony / Illustrious)"],
      steps: [
        { what: "Download kohya sd-scripts (git clone)", mb: 30 },
        { what: "Create a Python environment in " + path.join(TRAINER_HOME(), "venv"), mb: 0 },
        { what: "Download PyTorch 2.6 with CUDA 12.4 (CUDA 12.8 + PyTorch 2.8 on RTX 50 cards)", mb: 2500 },
        { what: "Download sd-scripts' packages (diffusers, transformers, accelerate, safetensors …)", mb: 700 },
        { what: "Download bitsandbytes (8-bit optimizer)", mb: 120 },
        { what: "Check that the trainer really starts (a few seconds; repairs itself if not, without re-downloading PyTorch)", mb: 0 },
      ],
      downloadMB: 3350, diskMB: 7500,
    };
  }
  let install = null;
  // The install's / repair's log line writer and command runner (shared by Install trainer and Repair trainer).
  // The one environment for every python we start (see trainerenv.pythonEnv).
  const pyEnv = (python) => TE.pythonEnv(process.env, python, { win: platform === "win32", strip: !env.LMW_KEEP_PYTHONPATH });
  function mkRun(me) {
    const logl = (s) => { for (const l of String(s).split(/[\r\n]+/)) if (l.trim()) { me.log.push(l.slice(0, 300)); if (me.log.length > 60) me.log.shift(); } bump(); };
    const run = (cmd, args, cwd) => new Promise((res, rej) => {
      if (env.LMW_TRAINER_INSTALL_DRY) { logl("$ " + [cmd, ...args].join(" ")); return res(); }
      logl("$ " + [path.basename(cmd), ...args].join(" "));
      const isPy = /python/i.test(path.basename(cmd));
      const p = spawn(cmd, args, { cwd, windowsHide: true, env: { ...(isPy ? pyEnv(cmd) : process.env), PYTHONUNBUFFERED: "1", PIP_DISABLE_PIP_VERSION_CHECK: "1" } });
      me.proc = p; let last = [];
      const keep = (d) => { last = [...last, ...String(d).split(/[\r\n]+/).filter((l) => l.trim())].slice(-4); logl(d); };
      p.stdout.on("data", keep); p.stderr.on("data", keep);
      p.on("error", rej); p.on("close", (c) => (c === 0 ? res() : rej(new Error(`${path.basename(cmd)} ${args[0] || ""} failed (exit ${c}): ${last.join(" | ").slice(0, 400)}`))));
    });
    return { logl, run };
  }
  // The graphics card's compute capability ("8.9", "12.0"…): RTX 50 cards need the CUDA 12.8 build of PyTorch.
  async function gpuCC() {
    if (env.LMW_GPU_CC != null) return env.LMW_GPU_CC;
    return new Promise((res) => { try { const p = spawn("nvidia-smi", ["--query-gpu=compute_cap", "--format=csv,noheader"], { windowsHide: true }); let o = ""; const t = setTimeout(() => { try { p.kill(); } catch {} res(""); }, 6000); p.stdout.on("data", (d) => (o += d)); p.on("error", () => { clearTimeout(t); res(""); }); p.on("close", () => { clearTimeout(t); res(o.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).sort().pop() || ""); }); } catch { res(""); } });
  }
  // The trainer's python, run to completion with its output captured (probe / pip). `quiet` keeps the probe's long program out of the log.
  function mkExec(me, python, signal) {
    const { logl } = mkRun(me);
    return (args, { cwd, quiet } = {}) => new Promise((res) => {
      if (env.LMW_TRAINER_INSTALL_DRY) { if (!quiet) logl("$ python " + args.join(" ")); return res({ code: 0, out: TE.PROBE_PREFIX + JSON.stringify({ errors: {}, torch: "2.6.0+cu124", cuda: "12.4", tv: "0.21.0+cu124" }) }); }
      if (!quiet) logl("$ " + [path.basename(python), ...args].join(" "));
      let out = "", p;
      try { p = spawn(python, args, { cwd, windowsHide: true, env: { ...pyEnv(python), PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8", PIP_DISABLE_PIP_VERSION_CHECK: "1" } }); } catch (e) { return res({ code: 1, out: String(e.message) }); }
      me.proc = p;
      const onAbort = () => killTree(p); signal?.addEventListener?.("abort", onAbort, { once: true });
      const feed = (d) => { out += d; if (out.length > 400000) out = out.slice(-200000); if (!quiet) logl(d); };
      p.stdout.on("data", feed); p.stderr.on("data", feed);
      p.on("error", (e) => { feed(String(e.message)); res({ code: 1, out }); });
      p.on("close", (c) => { signal?.removeEventListener?.("abort", onAbort); me.proc = null; res({ code: c ?? 1, out }); });
    });
  }
  const consFile = () => path.join(TRAINER_HOME(), "constraints.txt");
  const writeCons = async (torch, tv) => { await fsp.mkdir(TRAINER_HOME(), { recursive: true }); await fsp.writeFile(consFile(), TE.constraintsText(torch, tv)); return consFile(); };
  const envOk = new Map(); // python -> { at, file, mtime }: when it last passed the import check, and which torch it was
  const writeProbe = async (src) => { const f = path.join(TRAINER_HOME(), "lmw-probe.py"); await fsp.mkdir(TRAINER_HOME(), { recursive: true }); await fsp.writeFile(f, src); return f; };
  // Check (and, for the trainer the helper installed, repair in place) the trainer's Python packages.
  async function checkEnv(t, me, { repair = true, signal } = {}) {
    const exec = mkExec(me, t.python, signal);
    const { logl } = mkRun(me);
    logl(`Checking the trainer's Python: ${t.python}${t.pythonFrom === "PATH" ? " (the python found on PATH: no venv was found next to the trainer folder)" : ""}`);
    const r = await TE.ensureEnv({ exec, sd: t.dir, T: TRAINER_HOME(), python: t.python, log: logl, repair, gpuCC, writeConstraints: writeCons, writeProbe, signal });
    envOk.set(t.python, { at: Date.now(), file: r.probe?.torch_file || "", mtime: r.probe?.torch_mtime || 0 });
    return r;
  }
  // A passed check is trusted for 30 min, but only while PyTorch is still the very same files on disk.
  function envFresh(t) {
    const k = envOk.get(t.python); if (!k || Date.now() - k.at > 30 * 60_000 || !k.file || !k.mtime) return false;
    try { return Math.floor(fs.statSync(path.join(path.dirname(k.file), "version.py")).mtimeMs / 1000) === k.mtime; } catch { return false; }
  }
  // "Ours" = the helper's own trainer, found by PATH (not by label): a folder / python you typed that points into the helper's trainer
  // folder counts, on Windows whatever the letter case or slashes.
  const isMine = (t) => t.how === "installed by the helper" || TE.insidePath(t.dir, TRAINER_HOME(), platform === "win32") || (path.isAbsolute(t.python || "") && TE.insidePath(t.python, TRAINER_HOME(), platform === "win32"));
  // Repair trainer: the same check + in-place fix, on its own (the page's button; also what a failed start tells you to press).
  function startRepair() {
    if (install && (install.state === "running" || install.state === "needs-python")) return install;
    if ([...jobs.values()].some((x) => ["training", "starting"].includes(x.state))) throw err(409, "A LoRA is training right now. Repair the trainer when it has finished.", { busy: true });
    const t = detectTrainer();
    if (!t.found) throw err(409, "No trainer is installed yet. Press “Install trainer” first.", { fix: "trainer" });
    if (!isMine(t)) throw err(409, "Only the trainer the helper installed can be repaired from here. Yours is at " + t.dir + ": fix its Python environment yourself, or install the helper's own trainer.");
    const me = install = { state: "running", kind: "repair", step: 0, phase: "packages", log: [], startedAt: Date.now(), plan: null, prog: null, pyUsed: null, waiter: null, pyAc: null, ctl: { installing: false } };
    const awake = keepAwake?.acquire("repairing the LoRA trainer") || (() => {});
    (async () => {
      envOk.delete(t.python);
      const r = await checkEnv(t, me, { repair: true });
      me.state = "done"; me.proc = null; trCache = null;
      mkRun(me).logl(r.repaired ? `Trainer repaired (${r.did.join(", ")}). PyTorch ${r.probe.torch}.` : `Nothing to repair: the trainer's packages all import (PyTorch ${r.probe.torch}).`);
    })().catch((e) => { me.state = "error"; me.error = (e.message || "The repair failed.").slice(0, 500); me.proc = null; mkRun(me).logl(me.error); }).finally(() => { awake(); bump(); });
    return me;
  }
  // Python for the install (1.7.16): pysetup.js finds a real 64-bit 3.10 / 3.11, or (after the user says yes in the page) adds
  // one that is already on the PC to the user PATH, or installs python.org's 3.11 and does the same. The venv is made with
  // that interpreter's ABSOLUTE path, so it never depends on PATH order.
  const simFile = env.LMW_PYSETUP_SIM || "";
  const newPys = () => pySetup || makePySetup({ sys: simFile ? simSystem(JSON.parse(fs.readFileSync(simFile, "utf8"))) : realSystem({ platform, env: process.env }), keepAwake, log, dir });
  let pys = newPys(); // LMW_PYSETUP_SIM (tests only): a pretend Windows read from a JSON file again at every install
  const simSave = () => { if (simFile && pys.sys?.state) try { fs.writeFileSync(simFile + ".out.json", JSON.stringify(pys.sys.state)); } catch {} };
  const PY_ASK_TIMEOUT_MS = Number(env.LMW_PYSETUP_ASK_MS) || 30 * 60_000;
  function startInstall() {
    if (install && (install.state === "running" || install.state === "needs-python")) return install;
    const T = TRAINER_HOME(); const sd = path.join(T, "sd-scripts"), venv = path.join(T, "venv");
    if (simFile) { try { pys = newPys(); } catch {} }
    envOk.clear();
    const me = install = { state: "running", step: 0, phase: "python", log: [], startedAt: Date.now(), plan: null, prog: null, pyUsed: null, waiter: null, pyAc: null, ctl: { installing: false } };
    let awake = null; const hold = () => { awake ||= keepAwake?.acquire("installing the LoRA trainer") || (() => {}); };
    const { logl, run } = mkRun(me);
    (async () => {
      fs.mkdirSync(T, { recursive: true });
      let py;
      if (env.LMW_TRAINER_SYSTEM_PYTHON && !simFile && !pySetup) py = [env.LMW_TRAINER_SYSTEM_PYTHON, []];
      else if (env.LMW_TRAINER_INSTALL_DRY && !simFile && !pySetup) py = ["python", []];
      else {
        let lastStage = "", lastPct = 0;
        try {
          const r = await pys.ensure({
            signal: (me.pyAc = new AbortController()).signal, control: me.ctl,
            ask: (plan) => new Promise((res) => {
              me.plan = plan; me.state = "needs-python"; bump();
              const t = setTimeout(() => me.waiter?.("cancel"), PY_ASK_TIMEOUT_MS);
              me.waiter = (c) => { clearTimeout(t); me.waiter = null; if (c === "yes") { me.state = "running"; hold(); } bump(); res(c); };
            }),
            progress: (p) => {
              me.prog = p;
              if (p.label && (p.stage !== lastStage || p.stage === "check")) { lastStage = p.stage; lastPct = p.pct ?? 0; logl(p.label); }
              else if ((p.pct ?? 0) - lastPct >= 2 || p.pct === 100) { lastPct = p.pct ?? 0; bump(); } // not on every downloaded chunk
            },
          });
          me.pyUsed = r; me.prog = null; logl(`Python ${r.version}: ${r.path} (${r.how})`);
          py = [r.path, []];
        } catch (e) {
          if (e instanceof PyDeclined) { me.state = e.why === "cancel" ? "cancelled" : "declined"; me.plan = e.plan; logl(e.why === "cancel" ? "Python setup cancelled." : "Python setup declined: install it yourself, then press Install again."); bump(); return; }
          if (e instanceof PyError && e.code === "cancelled") { me.state = "cancelled"; me.prog = null; logl("Python setup cancelled."); bump(); return; }
          throw e;
        } finally { simSave(); }
      }
      hold(); me.phase = "packages";
      me.step = 1; if (!fs.existsSync(path.join(sd, "train_network.py"))) await run("git", ["clone", "--depth", "1", "https://github.com/kohya-ss/sd-scripts.git", sd], T);
      me.step = 2; await run(py[0], [...py[1], "-m", "venv", venv], T);
      const vp = env.LMW_TRAINER_INSTALL_DRY ? "python" : pyIn(venv);
      // PyTorch FIRST and then PINNED for every later pip call: sd-scripts' requirements.txt (diffusers[torch] 0.40) wants torch>=2.6, and
      // with an older torch pip quietly swaps in PyPI's newest (CPU-only on Windows) and breaks torchvision (1.7.17's CLIPTextModel crash).
      const plan = TE.planTorch({ cc: env.LMW_TRAINER_INSTALL_DRY ? (env.LMW_GPU_CC || "") : await gpuCC() });
      me.step = 3; await run(vp, ["-m", "pip", "install", `torch==${plan.torch}+${plan.cu}`, `torchvision==${plan.tv}+${plan.cu}`, "--index-url", TE.torchIndex(plan.cu)], T);
      const cons = await writeCons(plan.torch, plan.tv);
      me.step = 4; await run(vp, ["-m", "pip", "install", "-r", "requirements.txt", "-c", cons], sd);
      me.step = 5; await run(vp, ["-m", "pip", "install", "bitsandbytes>=0.44.0", "-c", cons], sd);
      me.step = 6; me.phase = "checking"; logl("Checking that the trainer starts…"); bump();
      await checkEnv({ dir: sd, python: vp, how: "installed by the helper" }, me, { repair: true });
      me.state = "done"; me.proc = null; trCache = null; logl("Trainer installed."); bump();
    })().catch((e) => { me.state = "error"; me.error = e.message; me.proc = null; logl(e.message); bump(); }).finally(() => { me.waiter = null; me.pyAc = null; awake?.(); });
    return me;
  }
  // A short Python summary for the Trainer section (cached ~1 min; the first look runs in the background and wakes the page's poll).
  let pyKick = 0;
  function pyInfo() {
    if (trainerCached().found) return null; // only matters until a trainer exists
    if (!pyKick || Date.now() - pyKick > (simFile ? 500 : 60_000)) {
      pyKick = Date.now();
      if (simFile && !["running", "needs-python"].includes(install?.state)) { try { pys = newPys(); } catch {} } // tests: the pretend PC may have changed
      const before = JSON.stringify(pys.summary());
      pys.detect(true).then(() => { if (JSON.stringify(pys.summary()) !== before) bump(); }).catch(() => {});
    }
    return pys.summary();
  }
  // The page's answer to the Python question ("yes" | "no"), or "cancel" (also stops the Python download; not the installer).
  function answerPython(choice) {
    if (!install) throw err(409, "No install is running.");
    if (!["yes", "no", "cancel"].includes(choice)) throw err(400, 'choice must be "yes", "no" or "cancel".');
    if (choice === "cancel" && install.state === "running" && install.phase === "python" && install.pyAc) {
      if (install.ctl?.installing) throw err(409, "The Python installer is running and can't be stopped safely. It takes about a minute; wait for it.");
      install.pyAc.abort(); return installView();
    }
    if (install.state !== "needs-python" || !install.waiter) throw err(409, "The install isn't waiting for an answer.");
    install.waiter(choice); return installView();
  }
  const planView = (p) => (p ? { problem: p.problem, action: p.action, mode: p.mode, canAuto: p.canAuto, message: p.message, offer: p.offer, found: p.found, existing: p.existing, stub: p.stub, version: p.version, sizeMB: p.sizeMB, manual: p.manual } : null);
  const installView = () => (install ? { state: install.state, kind: install.kind || "install", step: install.step, phase: install.phase || "", error: install.error || "", log: install.log.slice(-20), plan: ["needs-python", "declined", "cancelled"].includes(install.state) ? planView(install.plan) : null, progress: install.state === "running" && install.phase === "python" ? install.prog : null, python: install.pyUsed ? { path: install.pyUsed.path, version: install.pyUsed.version, how: install.pyUsed.how } : null, canCancel: !!(install.pyAc && !install.ctl?.installing) } : null);

  function argsFor(t, j, st, p) {
    const xl = st.family === "sdxl";
    const a = [
      "-u", path.join(t.dir, xl ? "sdxl_train_network.py" : "train_network.py"),
      `--pretrained_model_name_or_path=${p.ckpt}`, `--train_data_dir=${p.img}`, `--output_dir=${p.out}`, `--output_name=${p.name}`,
      `--resolution=${st.resolution},${st.resolution}`, "--enable_bucket", "--min_bucket_reso=256", `--max_bucket_reso=${Math.min(2048, st.resolution * 2)}`, "--bucket_no_upscale",
      "--caption_extension=.txt", `--keep_tokens=${st.keepTokens}`, ...(st.shuffle ? ["--shuffle_caption"] : []),
      "--network_module=networks.lora", `--network_dim=${st.rank}`, `--network_alpha=${st.alpha}`,
      `--learning_rate=${st.unetLr}`, `--unet_lr=${st.unetLr}`, ...(st.unetOnly ? ["--network_train_unet_only"] : [`--text_encoder_lr=${st.teLr}`]),
      `--optimizer_type=${st.optimizer}`, `--lr_scheduler=${st.scheduler}`, `--lr_warmup_steps=${st.warmup}`,
      `--train_batch_size=${st.batch}`, `--max_train_epochs=${st.epochs}`, `--mixed_precision=${st.precision}`, "--save_precision=fp16", "--save_model_as=safetensors",
      "--sdpa", "--max_data_loader_n_workers=0", "--seed=42", ...(st.flipAug ? ["--flip_aug"] : ["--cache_latents"]), ...(st.gradCheckpoint ? ["--gradient_checkpointing"] : []),
      ...(st.noiseOffset ? [`--noise_offset=${st.noiseOffset}`] : []), ...(xl ? ["--no_half_vae"] : []),
      `--training_comment=lmstudio-web Create LoRA; trigger: ${j.req.trigger}`,
    ];
    if (st.samples) a.push(`--sample_every_n_epochs=${Math.max(1, Math.round(st.epochs / 3))}`, `--sample_prompts=${p.prompts}`, "--sample_sampler=euler_a");
    return a;
  }
  // kohya / tqdm: "steps:  12%|█▏ | 120/1000 [01:23<10:00,  1.20it/s, avr_loss=0.123]"
  function parseProgress(line, prog) {
    const m = /(\d+)\/(\d+)\s*\[([\d:]+)<([\d:?]+)/.exec(line);
    if (m && /steps|it\/s|s\/it/.test(line)) { prog.step = Number(m[1]); prog.total = Number(m[2]); const toS = (s) => s.split(":").reduce((a, x) => a * 60 + (Number(x) || 0), 0); prog.eta = /\?/.test(m[4]) ? null : toS(m[4]); prog.elapsed = toS(m[3]); }
    const l = /avr_loss=([\d.eE+-]+)/.exec(line) || /\bloss[=:]\s*([\d.eE+-]+)/.exec(line); if (l) prog.loss = Number(l[1]);
    const ep = /epoch (\d+)\/(\d+)/i.exec(line); if (ep) { prog.epoch = Number(ep[1]); prog.epochs = Number(ep[2]); }
    return prog;
  }
  function killTree(p) {
    if (!p || p.exitCode !== null) return;
    if (platform === "win32") { try { spawnSync("taskkill", ["/PID", String(p.pid), "/T", "/F"], { windowsHide: true }); } catch {} }
    else { try { process.kill(-p.pid, "SIGTERM"); } catch { try { p.kill("SIGTERM"); } catch {} } setTimeout(() => { try { process.kill(-p.pid, "SIGKILL"); } catch {} }, 4000).unref?.(); }
  }
  async function resolveCkpt(name) {
    if (!name) throw err(400, "Pick the checkpoint to train on.");
    if (path.isAbsolute(name) && fs.existsSync(name) && /\.safetensors$/i.test(name)) return name;
    const list = await loras.ckptFiles();
    const f = list.find((x) => x.name === name || path.basename(x.name) === path.basename(name));
    if (!f) throw err(404, `The checkpoint “${name}” isn't in ComfyUI's models/checkpoints folder.`);
    return f.full;
  }

  async function trainNow(j, { sid = "", advanced = null } = {}) {
    if (j.state === "training") return view(j);
    if (j.state === "gathering") throw err(409, "Still gathering images.", { busy: true });
    if (!j.items.length) throw err(400, "This job has no images.");
    const running = [...jobs.values()].find((x) => x !== j && ["gathering", "training", "starting"].includes(x.state));
    if (running) throw err(409, "Another Create LoRA job is running.", { busy: true });
    await unsealReq(j, sid);
    if (advanced && typeof advanced === "object") j.req.advanced = { ...j.req.advanced, ...advanced };
    const t = detectTrainer();
    if (!t.found) { j.state = j.review ? "review" : "ready"; j.error = "No LoRA trainer is installed on the PC yet. Press “Install trainer” in Create LoRA."; j.fix = "trainer"; persistJob(j); bump(); throw err(409, j.error, { fix: "trainer" }); }
    // Only included pictures train. Belt and braces: anything under the bucket floor (can't happen for new jobs) is never used.
    const use = j.items.filter((x) => !x.rej && !(x.w > 0 && x.h > 0 && !D.aboveFloor(x.w, x.h)));
    if (use.length < 5) throw err(400, "Keep at least 5 images to train on.");
    const fam = D.familyOfBase(j.base);
    if (!D.trainable(j.base)) throw err(400, j.base ? `Training for ${j.base} checkpoints isn't supported yet; pick an SD 1.5 or SDXL / Pony / Illustrious checkpoint.` : "Pick the checkpoint to train on (SD 1.5 or SDXL / Pony / Illustrious).");
    if (fam === "sdxl" && !t.sdxl) throw err(409, "Your sd-scripts copy has no SDXL trainer (sdxl_train_network.py). Update it.");
    const ckpt = await resolveCkpt(j.req.ckpt);
    const st = D.cleanAdvanced(j.req.advanced, D.recommendSettings(j.base, use.length, j.size));
    st.warmup = Math.round(D.totalSteps(use.length, st) * 0.05); st.steps = D.totalSteps(use.length, st);
    j.settings = st; j.state = "training"; j.phase = "freeing"; j.error = ""; j.fix = ""; j.progress = { step: 0, total: st.steps, loss: null, eta: null, epoch: 0, epochs: st.epochs }; j.result = null; j.sample = null; j.needsUnlock = false;
    persistJob(j); bump();
    const tmp = path.join(DS, ".train-" + j.id + "-" + crypto.randomBytes(4).toString("hex"));
    j.tmp = tmp;
    const ac = new AbortController(); j.ac = ac;
    let proc = null, outcome = null;
    try {
      // 1.7.18: before anything is unloaded or decrypted, make sure the trainer's Python can import its packages; the helper's own
      // trainer is repaired in place (never re-downloading PyTorch unless it's missing / CPU-only / too old).
      // 1.7.19: the check runs for EVERY trainer (not just the helper's own), with the exact python that will train. It can only
      // let training start by passing: any failure (a broken PyTorch, a Python that won't run, a check that gave no answer) stops here.
      const mineT = isMine(t);
      let checkNote = "pre-train check: skipped (LMW_TRAINER_NO_CHECK)";
      if (!env.LMW_TRAINER_NO_CHECK) {
        if (envFresh(t)) checkNote = `pre-train check: passed ${Math.round((Date.now() - envOk.get(t.python).at) / 60000)} min ago (same PyTorch files)`;
        else {
          j.phase = "checking"; bump();
          const me = install = { state: "running", kind: "repair", step: 0, phase: "packages", log: [], startedAt: Date.now(), plan: null, prog: null, pyUsed: null, waiter: null, pyAc: null, ctl: { installing: false } };
          const off = keepAwake?.acquire("checking the LoRA trainer") || (() => {});
          const watch = setInterval(() => { if (me.log.length && j.phase === "checking" && /Installing PyTorch|Fixing torchvision|Re-checking/.test(me.log.join("\n"))) { j.phase = "repairing"; bump(); } }, 700);
          try {
            const r = await checkEnv(t, me, { repair: mineT, signal: ac.signal });
            me.state = "done"; if (r.repaired) mkRun(me).logl(`Trainer repaired (${r.did.join(", ")}).`);
            checkNote = `pre-train check: passed${r.repaired ? `, repaired first (${r.did.join(", ")})` : ""}`;
          } catch (e) {
            me.state = "error"; me.error = (e.message || "").slice(0, 500); j.trainLog = [`Python: ${t.python} (${t.pythonFrom || t.how})`, "pre-train check: FAILED", ...me.log].slice(-60);
            if (ac.signal.aborted) throw err(499, "cancelled");
            const why = `The trainer can't start: ${e.message}`.slice(0, 900);
            throw err(mineT ? 500 : 409, why + (mineT ? (e.fix ? " Press “Repair trainer” to try again." : " Press “Install trainer” to rebuild it.") : " This trainer isn't the helper's own, so it isn't changed automatically: fix its Python environment, or press “Install trainer” to use the helper's own."), mineT ? (e.fix === "repair" ? { fix: "repair" } : { fix: "trainer" }) : {});
          } finally { clearInterval(watch); off(); me.proc = null; bump(); }
          if (ac.signal.aborted) throw err(499, "cancelled");
        }
      }
      await freeGpu().catch((e) => log.warn?.("[create-lora] couldn't free the GPU fully: " + e.message));
      if (ac.signal.aborted) throw err(499, "cancelled");
      j.phase = "decrypting"; bump();
      const trig = j.req.trigger.replace(/[^\w-]+/g, "_").slice(0, 40) || "subject";
      const img = path.join(tmp, "img"), sub = path.join(img, `${st.repeats}_${trig}`), out = path.join(tmp, "out");
      await fsp.mkdir(sub, { recursive: true, mode: 0o700 }); await fsp.mkdir(out, { recursive: true, mode: 0o700 });
      let op;
      try { op = await opener(j.kind, sid); } catch (e) { throw e; }
      let capTop = new Map();
      for (const it of use) {
        if (ac.signal.aborted) throw err(499, "cancelled");
        const u = V.unpackItem(await op.open(await fsp.readFile(path.join(jdir(j.id), it.n + ".bin"))));
        const ext = /png/.test(u.meta.mime) ? "png" : /webp/.test(u.meta.mime) ? "webp" : "jpg";
        await fsp.writeFile(path.join(sub, `${it.n}.${ext}`), u.image, { mode: 0o600 });
        await fsp.writeFile(path.join(sub, `${it.n}.txt`), u.meta.caption || j.req.trigger, { mode: 0o600 });
        for (const w of String(u.meta.caption || "").split(",").slice(1, 8).map((x) => x.trim()).filter(Boolean)) capTop.set(w, (capTop.get(w) || 0) + 1);
        u.image.fill(0);
      }
      const prompts = path.join(tmp, "prompts.txt");
      await fsp.writeFile(prompts, `${j.req.trigger}, ${[...capTop].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([w]) => w).join(", ")} --w ${st.resolution} --h ${st.resolution} --s 20 --l 6 --d 42\n`, { mode: 0o600 });
      const name = ("lmw_" + trig + "_" + new Date().toISOString().slice(0, 10).replace(/-/g, "")).slice(0, 80);
      j.phase = "starting"; bump();
      const args = argsFor(t, j, st, { ckpt, img, out, name, prompts });
      const logs = []; j.logs = logs;
      const code = await new Promise((res, rej) => {
        proc = spawn(t.python, args, { cwd: t.dir, windowsHide: true, detached: platform !== "win32", env: { ...pyEnv(t.python), PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8", TQDM_MININTERVAL: "2" } });
        j.proc = proc;
        let lastPush = 0;
        const onData = (d) => {
          for (const line of String(d).split(/[\r\n]+/)) {
            if (!line.trim()) continue;
            if (!/\d+\/\d+\s*\[/.test(line)) { logs.push(line.slice(0, 300)); if (logs.length > 120) logs.shift(); }
            parseProgress(line, j.progress);
            if (/\d+\/\d+\s*\[/.test(line)) j.phase = "training";
          }
          if (Date.now() - lastPush > 1500) { lastPush = Date.now(); bump(); pickSample(j, out).catch(() => {}); }
        };
        proc.stdout.on("data", onData); proc.stderr.on("data", onData);
        proc.on("error", rej); proc.on("close", (c) => res(c));
        ac.signal.addEventListener("abort", () => killTree(proc), { once: true });
      });
      j.proc = null;
      if (ac.signal.aborted) throw err(499, "cancelled");
      const outFile = path.join(out, name + ".safetensors");
      if (code !== 0 || !fs.existsSync(outFile)) {
        // Python prints chained errors ("The above exception was the direct cause…"): keep the ROOT cause as well as the last line, and the log.
        envOk.delete(t.python);
        const ex = TE.explainTrainerFailure(code, logs, { python: t.python, check: checkNote });
        let msg = ex.msg;
        if (ex.fix === "repair" && !env.LMW_TRAINER_NO_CHECK) { // an import-style crash: look again with the same python, so the message says what that python really has
          try { await checkEnv(t, { log: [] }, { repair: false }); msg = msg.replace(/ \[Python:/, " The same Python now passes the import check, so this is something else in the trainer's own start-up. [Python:"); }
          catch (e) { msg = (ex.msg.replace(/ \[Python:.*$/, "") + " Check: " + e.message).slice(0, 1100); }
        }
        j.trainLog = [`Python: ${t.python} (${t.pythonFrom || t.how}); ${checkNote}`, ...logs.slice(-59)];
        throw err(500, msg, ex.fix === "repair" && mineT ? { fix: "repair" } : {});
      }
      j.phase = "saving"; bump();
      await pickSample(j, out).catch(() => {});
      const r = await loras.importTrained(outFile, { fileName: name, triggers: [j.req.trigger], base: j.base, categories: ["Trained"] });
      outcome = () => { j.state = "done"; j.phase = ""; j.result = { file: r.file, hash: r.hash, trigger: j.req.trigger, at: Date.now() }; if (j.progress) j.progress.step = j.progress.total; };
      log.info?.(`[create-lora] training finished: ${r.file}`);
    } catch (e) {
      killTree(proc); j.proc = null;
      const back = j.review ? "review" : "ready";
      if (e.status === 499 || ac.signal.aborted) outcome = () => { j.state = "ready"; j.error = j.stopWhy || "Training stopped."; };
      else if (e.status === 423 || e.locked) outcome = () => { j.state = back; j.needsUnlock = true; j.error = "The image vault is locked, so the training images couldn't be opened. Unlock it and press Train."; };
      else outcome = () => { j.state = back; j.error = e.message; j.fix = e.fix || ""; };
      log.warn?.("[create-lora] training didn't finish: " + (e.status === 499 ? "stopped" : e.message));
    } finally {
      j.phase = "wiping"; bump();
      // Always: overwrite and delete every decrypted file (images, captions, latents cache, samples, the model copy)
      // BEFORE the job says it's finished.
      await wipeDir(tmp).catch((e) => log.warn?.("[create-lora] couldn't wipe the training folder: " + e.message));
      j.ac = null; j.tmp = null; outcome?.(); if (j.state !== "training") j.phase = ""; persistJob(j); bump();
    }
    return view(j);
  }
  // A sample picture kohya made: read into memory, then wiped at once (never left on the disk).
  async function pickSample(j, out) {
    const sd = path.join(out, "sample");
    let fsn = []; try { fsn = (await fsp.readdir(sd)).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)); } catch { return; }
    if (!fsn.length) return;
    fsn.sort();
    const f = path.join(sd, fsn[fsn.length - 1]);
    const buf = await fsp.readFile(f).catch(() => null);
    for (const x of fsn) await wipeFile(path.join(sd, x)).catch(() => {});
    if (buf) { j.sample = buf; j.sampleAt = Date.now(); bump(); }
  }

  async function stop(j, why = "") {
    j.stopWhy = why;
    j.ac?.abort();
    if (j.proc) killTree(j.proc);
    if (j.state === "review" || j.state === "paused") return view(j);
    for (let i = 0; i < 100 && (j.ac || j.tmp); i++) await sleep(100);
    return view(j);
  }
  async function remove(j) {
    await stop(j, "Deleted.");
    jobs.delete(j.id);
    await wipeDir(jdir(j.id));
    bump();
    return { ok: true };
  }
  // Panic window: stop every gathering and training job and wipe their temp folders before the helper closes.
  async function panic() {
    let n = 0;
    for (const j of jobs.values()) if (j.ac || j.proc) { n++; j.stopWhy = "Stopped by the stop-everything button."; j.ac?.abort(); if (j.proc) killTree(j.proc); }
    if (install?.proc) { killTree(install.proc); n++; }
    if (install?.waiter) { install.waiter("cancel"); n++; }           // the Python question: treated as "cancel"
    if (install?.pyAc && !install.ctl?.installing) { install.pyAc.abort(); n++; } // a Python download; a running Python installer is left to finish (stopping it half-way is worse)
    for (let i = 0; i < 60 && [...jobs.values()].some((j) => j.ac || j.tmp); i++) await sleep(100);
    let ents = []; try { ents = await fsp.readdir(DS); } catch {}
    for (const e of ents) if (e.startsWith(".train-")) await wipeDir(path.join(DS, e)).catch(() => {});
    localPriv = null; previews?.clearMemory?.();
    return n;
  }
  const busy = () => [...jobs.values()].some((j) => ["gathering", "training"].includes(j.state));

  // ---------- routes: /api/loras/create/… ----------
  async function route(req, res, url, { send, readJson, cors }) {
    const nc = { ...cors, "Cache-Control": "private, no-store" };
    const sid = String(req.headers["x-lmw-vault"] || "");
    const p = url.pathname.startsWith("/api/loras/tags/autocomplete") ? "/autocomplete" : url.pathname.replace(/\/+$/, "").slice("/api/loras/create".length) || "/";
    const fail = (e) => send(res, e.status && e.status >= 400 && e.status < 600 ? e.status : 500, { error: e.message || String(e), fix: e.fix || "", locked: !!e.locked, banned: !!e.banned, busy: !!e.busy }, nc);
    try {
      if (p === "/" && req.method === "GET") {
        // Long poll: ?since=<ver>&wait=25000 answers as soon as something changes (light on a slow link).
        // Never blocks on anything slow: key opening runs in the background (≤1.2 s wait), the trainer check is cached, Python is cached.
        const since = Number(url.searchParams.get("since")); const wait = Math.min(25000, Number(url.searchParams.get("wait")) || 0);
        if (wait && since === ver) {
          let woke = false;
          await new Promise((r) => { const w = () => { woke = true; r(); }; waiters.add(w); const t = setTimeout(() => { waiters.delete(w); r(); }, wait); req.on("close", () => { clearTimeout(t); waiters.delete(w); r(); }); });
          if (woke && !req.destroyed) await sleep(450); // a burst of changes (one per picture) becomes one answer
        }
        const opening = [...jobs.values()].map((j) => unsealBg(j, sid)).filter(Boolean);
        if (opening.length) await Promise.race([Promise.allSettled(opening), sleep(1200)]);
        const c = conf();
        return send(res, 200, { ok: true, ver, helper: version, jobs: [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 20).map((j) => view(j)), sites: { r34: !!(c.r34.key && c.r34.user), r34User: c.r34.user ? String(c.r34.user).replace(/\d(?=\d{2})/g, "•") : "", gelbooru: !!(c.gelbooru.key && c.gelbooru.user), gelbooruUser: c.gelbooru.user ? String(c.gelbooru.user).replace(/\d(?=\d{2})/g, "•") : "", e621: !!(c.e621.user && c.e621.key), e621User: c.e621.user || "" }, banned: { locked: lockedTags().length, user: userBanned().length, source: BANNED_PAGE }, trainer: trainerCached(), install: installView(), python: pyInfo(), vault: { active: !!vault?.active?.(), needsSession: !!vault?.needsSession?.() } }, nc);
      }
      if (p === "/local/browse" && req.method === "GET") return send(res, 200, await browseLocalDir(url.searchParams.get("path") || ""), nc);
      if (p === "/banned" && req.method === "GET") return send(res, 200, { ok: true, ...bannedView() }, nc);
      if (p === "/banned" && req.method === "POST") { const b = await readJson(req); return send(res, 200, { ok: true, ...((setUserBanned(b.user), bannedView())) }, nc); }
      if (p === "/sites" && req.method === "POST") {
        const b = await readJson(req); const c = conf();
        if (b.r34 && typeof b.r34 === "object") { if (b.r34.clear) c.r34 = {}; else { if (typeof b.r34.key === "string" && b.r34.key.trim()) c.r34.key = b.r34.key.trim().slice(0, 300); if (b.r34.user != null && String(b.r34.user).trim()) c.r34.user = String(b.r34.user).replace(/\D/g, "").slice(0, 20); } }
        if (b.gelbooru && typeof b.gelbooru === "object") { if (b.gelbooru.clear) c.gelbooru = {}; else { if (typeof b.gelbooru.key === "string" && b.gelbooru.key.trim()) c.gelbooru.key = b.gelbooru.key.trim().slice(0, 300); if (b.gelbooru.user != null && String(b.gelbooru.user).trim()) c.gelbooru.user = String(b.gelbooru.user).replace(/\D/g, "").slice(0, 20); } }
        if (b.e621 && typeof b.e621 === "object") { if (b.e621.clear) c.e621 = {}; else { if (typeof b.e621.user === "string") c.e621.user = b.e621.user.trim().slice(0, 60); if (typeof b.e621.key === "string" && b.e621.key.trim()) c.e621.key = b.e621.key.trim().slice(0, 200); } }
        save(); return send(res, 200, { ok: true, r34: !!(c.r34.key && c.r34.user), gelbooru: !!(c.gelbooru.key && c.gelbooru.user), e621: !!(c.e621.user && c.e621.key) }, nc);
      }
      if (p === "/ckpts" && req.method === "GET") { const list = await loras.ckptFiles(); const out = []; for (const f of list.slice(0, 200)) { const b = await loras.ckptBase(f.name).catch(() => ({ base: "" })); out.push({ name: f.name, size: f.size, base: b.base || "" }); } return send(res, 200, { ok: true, ckpts: out }, nc); }
      if (p === "/recommend" && req.method === "GET") { const base = url.searchParams.get("base") || ""; const n = Number(url.searchParams.get("n")) || D.DEFAULT_COUNT; const size = Number(url.searchParams.get("size")) || D.recommendedSize(base); return send(res, 200, { ok: true, recommendedSize: D.recommendedSize(base), settings: D.recommendSettings(base, n, size) }, nc); }
      if (p === "/trainer" && req.method === "GET") return send(res, 200, { ok: true, trainer: trainerCached(), install: installView(), python: pyInfo() }, nc);
      if (p === "/trainer/python" && req.method === "POST") { const b = await readJson(req); return send(res, 200, { ok: true, install: (answerPython(String(b.choice || "")), installView()) }, nc); }
      if (p === "/trainer/repair" && req.method === "POST") return send(res, 200, { ok: true, install: (startRepair(), installView()) }, nc);
      if (p === "/trainer/install" && req.method === "POST") { const b = await readJson(req); if (b.confirm !== true) throw err(400, "Confirm the install first."); return send(res, 200, { ok: true, install: (startInstall(), installView()) }, nc); }
      if (p === "/trainer/config" && req.method === "POST") { const b = await readJson(req); const c = conf(); if (b.clear) delete c.trainer; else c.trainer = { dir: String(b.dir || "").trim(), python: String(b.python || "").trim() }; trCache = null; save(); return send(res, 200, { ok: true, trainer: detectTrainer() }, nc); }
      if (p === "/autocomplete" && req.method === "GET") {
        const ac = new AbortController(); res.on("close", () => { if (!res.writableEnded) ac.abort(); });
        return send(res, 200, await autocomplete(url.searchParams.get("q"), url.searchParams.get("site"), ac.signal), { ...cors, "Cache-Control": "private, max-age=60" });
      }
      if (p === "/jobs" && req.method === "POST") return send(res, 200, { ok: true, job: await create(await readJson(req), sid) }, nc);
      const m = p.match(/^\/jobs\/([a-z0-9]{12})(?:\/(.+))?$/);
      if (m) {
        const j = jobs.get(m[1]); if (!j) throw err(404, "That job isn't on the PC any more.");
        const sub = m[2] || "";
        if (!sub && req.method === "GET") { await unsealReq(j, sid).catch(() => {}); return send(res, 200, { ok: true, job: view(j, true), logs: (j.logs || []).slice(-8) }, nc); }
        if (sub === "items" && req.method === "GET") return send(res, 200, await items(j, sid), nc);
        if (sub === "items" && req.method === "POST") return send(res, 200, { ok: true, job: await patchItems(j, await readJson(req), sid) }, nc);
        if (sub === "train" && req.method === "POST") { const b = await readJson(req); if (j.state === "training") return send(res, 200, { ok: true, job: view(j) }, nc); await unsealReq(j, sid); let early = null; const tp = train(j, { sid, advanced: b.advanced }).catch((e) => { early = e; }); await Promise.race([tp, sleep(50)]); if (early && early.status !== 499) throw early; return send(res, 200, { ok: true, job: view(j) }, nc); }
        if (sub === "recaption" && req.method === "POST") { const b = await readJson(req); await unsealReq(j, sid); if (b.advanced) j.req.advanced = { ...j.req.advanced, ...b.advanced }; j.sid = sid; await caption(j, null, sid); persistJob(j); bump(); return send(res, 200, await items(j, sid), nc); }
        if (sub === "stop" && req.method === "POST") return send(res, 200, { ok: true, job: await stop(j, "Stopped.") }, nc);
        if (sub === "resume" && req.method === "POST") return send(res, 200, { ok: true, job: await resume(j, sid) }, nc);
        if (sub === "delete" && req.method === "POST") return send(res, 200, await remove(j), nc);
        const im = sub.match(/^img\/(\d{1,5}|sample)$/);
        if (im && req.method === "GET") {
          // Downscaled, memory-only previews of the decrypted image (the full image only with ?full=1).
          let buf, mime, key;
          if (im[1] === "sample") { if (!j.sample) throw err(404, "No sample yet"); buf = j.sample; mime = V.sniffMime(buf); key = "lc:" + j.id + ":s:" + j.sampleAt; }
          else { const r = await readItem(j, Number(im[1]), sid); buf = r.image; mime = r.meta.mime; key = "lc:" + j.id + ":" + im[1]; }
          let body = buf, pv = false;
          if (!url.searchParams.get("full") && previews) { const x = await previews.get(key, previewWidth(url.searchParams.get("w") || "384"), async () => buf, { memoryOnly: true }); body = x.buf; pv = !x.original; }
          res.writeHead(200, { ...nc, "Content-Type": pv ? "image/jpeg" : mime || "application/octet-stream", "Content-Length": body.length, "X-Content-Type-Options": "nosniff", "X-LMW-Preview": pv ? "1" : "original" });
          return res.end(body);
        }
      }
      return send(res, 404, { error: "Not found" }, nc);
    } catch (e) { return fail(e); }
  }
  return { _keyOpens: () => keyOpens, route, boot, panic, busy, refreshBanned, lockedTags, userBanned, setUserBanned, bannedView, detectTrainer, _jobs: jobs, _buildQuery: buildQuery, _shownQuery: shownQuery, _autocomplete: autocomplete, _cleanReq: cleanReq, _parseProgress: parseProgress, _dir: DS };
}
