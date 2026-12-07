// SillyTavern image protection (helper 1.4.0): SillyTavern's images live in the same vault as ComfyUI's (same X25519
// keys, same envelope, same password / per-browser sessions / auto-lock / rate limits, see vault.js).
//
// · New images never reach SillyTavern's disk in the clear when they come through the gateway: POST /api/images/upload
//   (what SillyTavern's Image Generation, the Gallery extension and image attachments in chats all call) is intercepted;
//   the image is sealed into the vault and SillyTavern receives a small lock placeholder PNG with the same name instead.
// · Anything else that lands in data/<user>/user/images (server-side imports, files copied in by hand), and backgrounds +
//   persona avatars when the user opts in, is picked up by a watcher (fs.watch + a 30 s scan): sealed, the file
//   overwritten with random bytes, then replaced by the placeholder in place (same path, so SillyTavern's chats, gallery
//   and lists keep working).
// · The gateway (sillytavern.js) serves the real image for a placeholder only to a browser with an unlocked vault
//   session; everyone else (the gateway sign-in cookie alone, Basic auth, the helper token) gets the lock picture.
// · The placeholder's tEXt chunk holds the random vault id; that is the only link between a path and a vault item, so
//   there's no path→id index that could reveal names or prompts. Character cards (characters/*.png carry the card data
//   inside the PNG) are never touched.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import * as V from "./vault-crypto.js";
import { wipeFile } from "./vault.js";

const IMG_EXT = /\.(png|jpe?g|webp|gif|bmp)$/i;
const UPLOAD_FORMATS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp"]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function makeStVault({ vault, stDir, log = console }) {
  const conf = () => vault.conf();
  const hasKeys = () => !!conf().keys?.pub;
  const enabled = () => vault.active() && !!conf().stImages;
  const needsSession = () => vault.needsSession();

  function dataRoot() {
    const d = stDir();
    let root = path.join(d, "data");
    try { const m = /^dataRoot:\s*["']?([^"'\r\n#]+?)["']?\s*(#.*)?$/m.exec(fs.readFileSync(path.join(d, "config.yaml"), "utf8")); if (m) root = path.resolve(d, m[1].trim()); } catch {}
    return root;
  }
  function users() {
    const r = dataRoot();
    try { return fs.readdirSync(r, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith("_") && !e.name.startsWith(".") && fs.existsSync(path.join(r, e.name, "settings.json"))).map((e) => path.join(r, e.name)); } catch { return []; }
  }
  // kind: images (always when on) | bg | persona (opt-in)
  function roots(all = false) {
    const out = [];
    for (const u of users()) {
      out.push({ dir: path.join(u, "user", "images"), kind: "images", user: u });
      if (all || conf().stExtra) out.push({ dir: path.join(u, "backgrounds"), kind: "bg", user: u }, { dir: path.join(u, "User Avatars"), kind: "persona", user: u });
    }
    return out;
  }

  async function headOf(file, n = 128) {
    const fh = await fsp.open(file, "r");
    try { const b = Buffer.alloc(n); const { bytesRead } = await fh.read(b, 0, n, 0); return b.subarray(0, bytesRead); } finally { await fh.close(); }
  }
  const placeholderFor = (id, buf) => { const s = V.imageSize(buf) || {}; return V.lockPlaceholder(id, s.w, s.h); };

  // Seal one file and leave the placeholder in its place. → "protected" | "skip" | "busy"
  const busy = new Set();
  async function protectFile(file, kind, user, { since = 0 } = {}) {
    if (!enabled() || busy.has(file) || !IMG_EXT.test(file)) return "skip";
    busy.add(file);
    try {
      let st; try { st = await fsp.stat(file); } catch { return "skip"; }
      if (!st.isFile() || st.size === 0) return "skip";
      if (since && st.mtimeMs < since) return "skip"; // older than "protect SillyTavern images": "Protect existing" does those
      if (Date.now() - st.mtimeMs < 1200) return "busy"; // still being written
      if (V.placeholderId(await headOf(file))) return "skip";
      const buf = await fsp.readFile(file);
      if (V.sniffMime(buf) === "application/octet-stream" && !/\.bmp$/i.test(file)) { buf.fill(0); return "skip"; }
      const r = await vault.storeBuffer(buf, { kind, name: path.basename(file) });
      const ph = placeholderFor(r.id, buf);
      buf.fill(0);
      const st2 = await fsp.stat(file).catch(() => null);
      if (!st2 || st2.size !== st.size || st2.mtimeMs !== st.mtimeMs) { await vault.deleteItems([r.id], null).catch(() => {}); return "busy"; }
      const fh = await fsp.open(file, "r+");
      try {
        for (let off = 0; off < st.size;) { const n = Math.min(1 << 20, st.size - off); await fh.write(crypto.randomBytes(n), 0, n, off); off += n; }
        await fh.sync();
        await fh.truncate(0);
        await fh.write(ph, 0, ph.length, 0);
        await fh.sync();
      } finally { await fh.close(); }
      if (kind === "bg" || kind === "persona") await wipeFile(path.join(user, "thumbnails", kind, path.basename(file))).catch(() => {});
      return "protected";
    } catch (e) {
      lastError = "Couldn't protect a SillyTavern image (" + (e.code || e.message) + ")";
      return "skip";
    } finally { busy.delete(file); }
  }
  let lastError = "";

  function* walk(dir, depth = 0) {
    if (depth > 4) return;
    let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith(".")) continue;
      const f = path.join(dir, e.name);
      if (e.isDirectory()) yield* walk(f, depth + 1); else if (e.isFile() && IMG_EXT.test(e.name)) yield f;
    }
  }
  let scanning = false;
  async function scan() {
    if (!enabled() || scanning) return 0;
    scanning = true; let n = 0;
    const since = (conf().stEnabledAt || 0) - 5000;
    try { for (const r of roots()) for (const f of walk(r.dir)) if ((await protectFile(f, r.kind, r.user, { since })) === "protected") n++; }
    finally { scanning = false; }
    return n;
  }

  // ---- watchers ----
  let watchers = [], watchKey = "";
  const timers = new Map();
  function schedule(file, kind, user, delay = 1500) {
    clearTimeout(timers.get(file));
    timers.set(file, setTimeout(async () => {
      timers.delete(file);
      const r = await protectFile(file, kind, user);
      if (r === "busy") schedule(file, kind, user, 1500);
    }, delay));
  }
  function refresh() {
    const want = enabled() ? roots() : [];
    const key = want.map((r) => r.dir).join("|");
    if (key === watchKey) return;
    for (const w of watchers) try { w.close(); } catch {}
    watchers = []; watchKey = key;
    for (const r of want) {
      try { fs.mkdirSync(r.dir, { recursive: true }); } catch {}
      try {
        const w = fs.watch(r.dir, { recursive: true }, (ev, name) => { if (name && IMG_EXT.test(String(name))) schedule(path.join(r.dir, String(name)), r.kind, r.user); });
        w.on("error", () => {});
        watchers.push(w);
      } catch {}
    }
    if (want.length) setTimeout(() => scan().catch(() => {}), 300);
  }
  const scanTimer = setInterval(() => { refresh(); scan().catch(() => {}); }, 30_000);
  scanTimer.unref?.();

  // ---- gateway: uploads ----
  // body: the raw JSON of POST /api/images/upload → the body to forward (placeholder instead of the image)
  async function sealUpload(body) {
    if (!enabled()) return body;
    let j; try { j = JSON.parse(body.toString("utf8")); } catch { return body; }
    if (!j || typeof j.image !== "string" || !UPLOAD_FORMATS.has(String(j.format || "").toLowerCase())) return body;
    const buf = Buffer.from(j.image, "base64");
    if (V.sniffMime(buf) === "application/octet-stream" && String(j.format).toLowerCase() !== "bmp") { buf.fill(0); return body; }
    const r = await vault.storeBuffer(buf, { kind: "images", name: String(j.filename || "") });
    const ph = placeholderFor(r.id, buf);
    buf.fill(0);
    j.image = ph.toString("base64");
    return Buffer.from(JSON.stringify(j), "utf8");
  }

  // ---- gateway: reading ----
  // → { body, mime } for a placeholder the session may open; throws 423 when locked.
  async function open(id, secret) {
    const it = await vault.readItem(id, secret);
    return { body: it.image, mime: it.meta?.mime || "application/octet-stream" };
  }

  // ---- "Protect existing SillyTavern images" ----
  let job = null;
  function migrate({ secret } = {}) {
    if (!vault.active()) throw Object.assign(new Error("Turn on image protection first (ComfyUI → ⚙ → Privacy)."), { status: 409 });
    if (!conf().stImages) throw Object.assign(new Error("Turn on “Protect SillyTavern images” first."), { status: 409 });
    if (!users().length) throw Object.assign(new Error("SillyTavern isn't installed yet."), { status: 409 });
    if (job?.state === "running") return { ...job };
    job = { state: "running", total: 0, done: 0, protected: 0, already: 0, orphans: 0, startedAt: Date.now() };
    const j = job;
    (async () => {
      const list = [];
      for (const r of roots()) for (const f of walk(r.dir)) list.push([f, r]);
      j.total = list.length;
      const ids = new Set();
      for (const [f, r] of list) {
        let res = await protectFile(f, r.kind, r.user);
        if (res === "busy") { await sleep(1300); res = await protectFile(f, r.kind, r.user); }
        if (res === "protected") j.protected++;
        try { const id = V.placeholderId(await headOf(f)); if (id) { ids.add(id); if (res !== "protected") j.already++; } } catch {}
        j.done++;
      }
      // Encrypted SillyTavern images whose file SillyTavern deleted: remove them from the vault (needs an unlocked session
      // in password mode; skipped otherwise). Placeholders in folders that aren't watched right now still count.
      try {
        for (const r of roots(true)) for (const f of walk(r.dir)) { try { const id = V.placeholderId(await headOf(f)); if (id) ids.add(id); } catch {} }
        const orphans = vault.stItems().filter((x) => !ids.has(x.id) && Date.now() - x.at > 10 * 60_000).map((x) => x.id);
        if (orphans.length && users().length) { const d = await vault.deleteItems(orphans, secret); j.orphans = d.deleted || 0; }
      } catch {}
      j.state = "done"; j.endedAt = Date.now();
    })().catch((e) => { j.state = "error"; j.error = e.message; });
    return { ...j };
  }
  function status() {
    const c = conf();
    return { available: vault.active(), mode: c.mode, stImages: !!c.stImages, stExtra: !!c.stExtra, needsSession: needsSession(), watching: watchers.length, items: vault.stItems().length, lastError, migration: job ? { ...job } : null, folders: roots().map((r) => r.dir) };
  }
  function shutdown() { clearInterval(scanTimer); for (const w of watchers) try { w.close(); } catch {} watchers = []; }
  return { enabled, hasKeys, needsSession, sealUpload, open, protectFile, scan, refresh, migrate, status, shutdown, dataRoot, unlock: (b) => vault.unlock(b), lock: (s, all) => vault.lock(s, all), session: (s) => vault.status(s).unlocked, retryAfter: () => vault.status().retryAfter };
}
