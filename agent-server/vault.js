// ComfyUI image vault (helper 1.4.0+): keeps ComfyUI's outputs encrypted at rest on the rig.
//
// When protection is on, the helper watches every prompt the site queues (it sees POST /prompt go through its proxy,
// and polls ComfyUI's /history itself, so no browser needs to be open). As soon as a prompt finishes it reads each
// output and temp image, seals it to the vault's public key (vault-crypto.js), writes <random id>.bin into
// ~/.lmstudio-agent/comfy-vault, overwrites and deletes the plain file, wipes img2img inputs the site uploaded, and
// deletes the prompt from ComfyUI's history so ComfyUI can't list or re-show it.
//
// Modes:  off       → nothing changes (old vaulted images still open with the key).
//         password  → the private key is stored only wrapped by the user's password (scrypt) and a recovery key.
//                     Viewing needs a per-browser session: unlock returns a random session secret; the helper keeps the
//                     private key in memory only encrypted under that secret, and every vault read needs the helper
//                     token AND the secret. Sessions auto-lock when idle and on helper restart.
//         encrypted → the private key is stored protected by Windows DPAPI (or a 0600 file elsewhere): files are
//                     unreadable outside this Windows account, but anyone using the account (with the helper token) can view.
// Never logs keys, passwords, prompts or image data.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { outputsKeyOrder } from "../comfy-core.js";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import * as V from "./vault-crypto.js";

const ID_RE = /^[A-Za-z0-9_-]{16}$/;
const IMG_EXT = /\.(png|jpe?g|webp|gif|mp4|webm|mov|mkv|m4v|apng|flac|mp3|wav|ogg|opus|m4a|aac)$/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const err = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

function psRun(script, input) {
  return new Promise((resolve, reject) => {
    let out = "", e = "";
    const p = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], { windowsHide: true });
    const t = setTimeout(() => { try { p.kill(); } catch {} reject(new Error("powershell timed out")); }, 30000);
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (e += d));
    p.on("error", (x) => { clearTimeout(t); reject(x); });
    p.on("close", (code) => { clearTimeout(t); code === 0 && out.trim() ? resolve(out.trim()) : reject(new Error("powershell failed (" + code + ")" + (e ? ": " + e.split("\n")[0].slice(0, 200) : ""))); });
    p.stdin.end(input || "");
  });
}
const DPAPI = (fn) => `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $i=[Console]::In.ReadToEnd().Trim(); $b=[Convert]::FromBase64String($i); $o=[System.Security.Cryptography.ProtectedData]::${fn}($b,[Text.Encoding]::UTF8.GetBytes('lmw-comfy-vault'),[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($o))`;

// Create LoRA (1.7.14): its own dataset key when image protection is off (DPAPI on Windows, a 0600 file elsewhere).
export async function protectLocalKey(raw, file) {
  if (process.platform === "win32" && !process.env.LMW_VAULT_NO_DPAPI) {
    try { return { method: "dpapi", blob: await psRun(DPAPI("Protect"), raw.toString("base64")) }; } catch {}
  }
  fs.writeFileSync(file, raw.toString("base64"), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
  return { method: "file" };
}
export async function unprotectLocalKey(l, file) {
  if (l?.method === "dpapi") return Buffer.from(await psRun(DPAPI("Unprotect"), l.blob), "base64");
  return Buffer.from(fs.readFileSync(file, "utf8").trim(), "base64");
}

export async function wipeFile(file) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const st = await fsp.stat(file);
      if (!st.isFile()) return false;
      const fh = await fsp.open(file, "r+");
      try {
        for (let off = 0; off < st.size;) { const n = Math.min(1 << 20, st.size - off); await fh.write(crypto.randomBytes(n), 0, n, off); off += n; }
        await fh.sync();
      } finally { await fh.close(); }
      const tmp = path.join(path.dirname(file), "." + crypto.randomBytes(8).toString("hex"));
      await fsp.rename(file, tmp);
      await fsp.unlink(tmp);
      return true;
    } catch (e) {
      if (e.code === "ENOENT") return false;
      if (!["EBUSY", "EPERM", "EACCES"].includes(e.code) || attempt === 5) throw e;
      await sleep(250 * (attempt + 1));
    }
  }
  return false;
}
function readJsonFile(f, dflt) { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return dflt; } }
function writeJsonFile(f, obj) { const tmp = f + "." + process.pid + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 }); fs.renameSync(tmp, f); }
const inside = (root, p) => { const r = path.resolve(root), q = path.resolve(p); return q === r || q.startsWith(r + path.sep); };

export function makeVault({ cfg, save, dir, comfyBase, log = console }) {
  fs.mkdirSync(dir, { recursive: true });
  try { fs.chmodSync(dir, 0o700); } catch {}
  const IDX = path.join(dir, "index.json"), PEND = path.join(dir, "pending.json"), LOCALKEY = path.join(dir, "local.key");
  const DEF = { mode: "off", outputDir: "", tempDir: "", inputDir: "", hidePrompts: false, usePreview: false, idleMinutes: 15, enabledAt: 0, allPrompts: true, graceSec: 8, stImages: false, stExtra: false };
  const conf = () => {
    if (!cfg.comfyVault || typeof cfg.comfyVault !== "object") cfg.comfyVault = {};
    const c = cfg.comfyVault;
    for (const [k, v] of Object.entries(DEF)) if (c[k] === undefined) c[k] = v;
    c.keys ||= {}; c.fails ||= { count: 0, until: 0 };
    return c;
  };
  conf();
  const index = readJsonFile(IDX, { prompts: {}, items: {} });
  const pending = readJsonFile(PEND, { prompts: {}, uploads: {} });
  const saveIndex = () => writeJsonFile(IDX, index);
  const savePending = () => writeJsonFile(PEND, pending);
  const sessions = new Map();   // sha256(secret) → { iv, tag, ct, idleMs, last }
  const tickets = new Map();    // websocket ticket → expiry
  let localPriv = null;         // Encrypted mode: unwrapped once per helper run
  let lastError = "";
  const active = () => ["encrypted", "password"].includes(conf().mode) && !!conf().keys.pub;
  const needsSession = () => !!conf().keys.pw && !conf().keys.local;

  // ---------- ComfyUI ----------
  async function cj(p, opts = {}) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), opts.timeout || 15000);
    try {
      const r = await fetch(comfyBase() + p, { ...opts, signal: ctrl.signal });
      if (!r.ok) throw err(r.status, "ComfyUI answered " + r.status);
      return await r.json().catch(() => ({}));
    } finally { clearTimeout(t); }
  }
  // 2.0.3: history as text, so the order of output nodes (first produced) can be read before JS sorts numeric keys.
  async function cjRaw(p, opts = {}) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), opts.timeout || 15000);
    try {
      const r = await fetch(comfyBase() + p, { ...opts, signal: ctrl.signal });
      if (!r.ok) throw err(r.status, "ComfyUI answered " + r.status);
      return await r.text();
    } finally { clearTimeout(t); }
  }
  const deleteHistory = (ids) => ids.length ? cj("/history", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ delete: ids }) }).catch(() => null) : null;

  // ---------- folders ----------
  function dirs() {
    const c = conf();
    const out = c.outputDir ? path.resolve(c.outputDir) : "";
    const parent = out ? path.dirname(out) : "";
    return { output: out, temp: c.tempDir ? path.resolve(c.tempDir) : parent ? path.join(parent, "temp") : "", input: c.inputDir ? path.resolve(c.inputDir) : parent ? path.join(parent, "input") : "" };
  }
  function fileOf(im, d = dirs()) {
    const root = { output: d.output, temp: d.temp, input: d.input }[im.type || "output"];
    if (!root || !im.filename) return null;
    const f = path.resolve(root, String(im.subfolder || ""), String(im.filename));
    return inside(root, f) && !inside(dir, f) ? f : null;
  }
  async function recentOutputs() {
    try {
      const h = await cj("/history?max_items=64", { timeout: 8000 });
      const out = [];
      for (const e of Object.values(h || {})) for (const o of Object.values(e.outputs || {})) for (const im of o.images || []) if ((im.type || "output") === "output") out.push(im);
      return out;
    } catch { return []; }
  }
  async function winProcessInfo(port) {
    if (process.platform !== "win32") return null;
    const script = `$ErrorActionPreference='SilentlyContinue'; $c=Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen | Select-Object -First 1; if($c){ $w=Get-CimInstance Win32_Process -Filter ("ProcessId=" + $c.OwningProcess); @{cmd=$w.CommandLine; exe=$w.ExecutablePath} | ConvertTo-Json -Compress } else { '{}' }`;
    try { return JSON.parse(await psRun(script, "")); } catch { return null; }
  }
  async function detect() {
    const roots = [], outs = [], notes = [];
    let tmp = "", inp = "";
    let argv = [];
    try { const s = await cj("/system_stats", { timeout: 8000 }); argv = Array.isArray(s.system?.argv) ? s.system.argv : []; } catch (e) { notes.push("ComfyUI didn't answer /system_stats"); }
    const flag = (n) => { const i = argv.findIndex((a) => a === n || a.startsWith(n + "=")); if (i < 0) return ""; return argv[i].includes("=") ? argv[i].split("=").slice(1).join("=") : argv[i + 1] || ""; };
    if (flag("--output-directory")) outs.push({ dir: flag("--output-directory"), how: "ComfyUI's --output-directory" });
    tmp = flag("--temp-directory"); inp = flag("--input-directory");
    if (flag("--base-directory")) roots.push({ dir: flag("--base-directory"), how: "ComfyUI's --base-directory" });
    const main = argv.find((a) => /main\.py$/i.test(a));
    if (main && path.isAbsolute(main)) roots.push({ dir: path.dirname(main), how: "ComfyUI's main.py" });
    try {
      const u = new URL(comfyBase());
      if (/^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname)) {
        const pi = await winProcessInfo(Number(u.port) || 80);
        if (pi?.exe) {
          const m = String(pi.cmd || "").match(/(?:"([^"]*main\.py)"|(\S*main\.py))/i);
          const mp = m ? m[1] || m[2] : "";
          let a = path.dirname(pi.exe);
          for (let i = 0; i < 5; i++) {
            if (mp && !path.isAbsolute(mp)) roots.push({ dir: path.dirname(path.join(a, mp)), how: "the running ComfyUI process" });
            roots.push({ dir: a, how: "the running ComfyUI process" }, { dir: path.join(a, "ComfyUI"), how: "the running ComfyUI process" });
            const up = path.dirname(a); if (up === a) break; a = up;
          }
          if (mp && path.isAbsolute(mp)) roots.unshift({ dir: path.dirname(mp), how: "the running ComfyUI process" });
          const flagIn = (n) => { const r = new RegExp(n + `[ =]+(?:"([^"]+)"|(\\S+))`, "i").exec(pi.cmd || ""); return r ? r[1] || r[2] : ""; };
          if (flagIn("--output-directory")) outs.unshift({ dir: flagIn("--output-directory"), how: "the running ComfyUI process" });
          if (flagIn("--base-directory")) roots.unshift({ dir: flagIn("--base-directory"), how: "the running ComfyUI process" });
          tmp ||= flagIn("--temp-directory"); inp ||= flagIn("--input-directory");
        }
      }
    } catch {}
    const home = os.homedir();
    for (const d of [path.join(home, "Documents", "ComfyUI"), path.join(home, "ComfyUI"), "C:\\ComfyUI_windows_portable\\ComfyUI", path.join(home, "Desktop", "ComfyUI_windows_portable", "ComfyUI"), path.join(home, "Downloads", "ComfyUI_windows_portable", "ComfyUI"), "D:\\ComfyUI_windows_portable\\ComfyUI"]) roots.push({ dir: d, how: "a usual install folder" });
    for (const r of roots) outs.push({ dir: path.join(r.dir, "output"), how: r.how });
    const seen = new Set(), cands = [];
    const recent = await recentOutputs();
    for (const o of outs) {
      const d = path.resolve(o.dir);
      if (seen.has(d)) continue; seen.add(d);
      let ok = false; try { ok = fs.statSync(d).isDirectory(); } catch {}
      if (!ok) continue;
      const matched = recent.filter((im) => { try { return fs.existsSync(path.join(d, im.subfolder || "", im.filename)); } catch { return false; } }).length;
      cands.push({ dir: d, how: o.how, matched });
    }
    cands.sort((a, b) => b.matched - a.matched);
    const best = cands[0] || null;
    return { ok: !!best, outputDir: best?.dir || "", tempDir: tmp ? path.resolve(tmp) : "", inputDir: inp ? path.resolve(inp) : "", how: best?.how || "", matched: best?.matched || 0, recent: recent.length, candidates: cands.slice(0, 6), notes };
  }
  async function testDir(d0) {
    const d = path.resolve(String(d0 || dirs().output || ""));
    if (!d0 && !dirs().output) return { ok: false, error: "No output folder set" };
    let st; try { st = fs.statSync(d); } catch { return { ok: false, dir: d, error: "That folder doesn't exist on the PC" }; }
    if (!st.isDirectory()) return { ok: false, dir: d, error: "That's a file, not a folder" };
    let writable = false;
    try { const p = path.join(d, ".lmw-probe-" + crypto.randomBytes(4).toString("hex")); fs.writeFileSync(p, "x"); fs.unlinkSync(p); writable = true; } catch {}
    let images = 0; try { images = fs.readdirSync(d).filter((n) => IMG_EXT.test(n)).length; } catch {}
    const recent = await recentOutputs();
    const matched = recent.filter((im) => fs.existsSync(path.join(d, im.subfolder || "", im.filename))).length;
    const ok = writable && (matched > 0 || recent.length === 0 || images >= 0);
    return { ok, dir: d, writable, images, recent: recent.length, matched, confirmed: matched > 0, error: writable ? "" : "The helper can't write to that folder, so it couldn't delete ComfyUI's files there" };
  }

  // ---------- keys ----------
  async function protectLocal(raw) {
    if (process.platform === "win32" && !process.env.LMW_VAULT_NO_DPAPI) {
      try { return { method: "dpapi", blob: await psRun(DPAPI("Protect"), raw.toString("base64")) }; }
      catch { log.warn?.("[vault] Windows DPAPI wasn't available; the vault key is in a private file instead."); }
    }
    fs.writeFileSync(LOCALKEY, raw.toString("base64"), { mode: 0o600 });
    try { fs.chmodSync(LOCALKEY, 0o600); } catch {}
    return { method: "file" };
  }
  async function unprotectLocal(l) {
    if (l.method === "dpapi") return Buffer.from(await psRun(DPAPI("Unprotect"), l.blob), "base64");
    return Buffer.from(fs.readFileSync(LOCALKEY, "utf8").trim(), "base64");
  }
  async function dropLocal() { localPriv = null; await wipeFile(LOCALKEY).catch(() => {}); delete conf().keys.local; }
  function session(secret) {
    if (!secret) return null;
    const id = V.sessionId(secret), s = sessions.get(id);
    if (!s) return null;
    if (s.idleMs && Date.now() - s.last > s.idleMs) { sessions.delete(id); return null; }
    s.last = Date.now();
    return s;
  }
  function sessionPriv(secret) {
    const s = session(secret); if (!s) return null;
    const k = V.sessionKey(secret);
    try { return V.gcmDecrypt(k, s.iv, s.tag, s.ct); } finally { k.fill(0); }
  }
  function newSession(privRaw, idleMinutes) {
    const secret = crypto.randomBytes(32).toString("base64url");
    const k = V.sessionKey(secret);
    const e = V.gcmEncrypt(k, privRaw);
    k.fill(0);
    const idle = [0, 15, 60, 480].includes(Number(idleMinutes)) ? Number(idleMinutes) : conf().idleMinutes ?? 15;
    sessions.set(V.sessionId(secret), { iv: e.iv, tag: e.tag, ct: e.ct, idleMs: idle * 60_000, last: Date.now() });
    while (sessions.size > 32) sessions.delete(sessions.keys().next().value);
    return { session: secret, idleMinutes: idle };
  }
  async function privRaw(secret) {
    const k = conf().keys;
    if (k.local) return unprotectLocal(k.local);
    if (k.pw) { const p = sessionPriv(secret); if (!p) throw err(423, "The vault is locked. Unlock it with your password.", { locked: true }); return p; }
    throw err(409, "Protection hasn't been set up yet.");
  }
  async function privKey(secret) {
    const k = conf().keys;
    if (k.local) { if (!localPriv) { const raw = await unprotectLocal(k.local); localPriv = V.privateKeyObject(raw); raw.fill(0); } return localPriv; }
    const raw = await privRaw(secret);
    try { return V.privateKeyObject(raw); } finally { raw.fill(0); }
  }
  async function kdfParams() {
    if (process.env.LMW_VAULT_SCRYPT_N) return { N: Number(process.env.LMW_VAULT_SCRYPT_N) };
    const t = Date.now();
    await V.wrapWithPassword(Buffer.alloc(8), "calibrate", { N: 2 ** 17 });
    return Date.now() - t < 300 ? { N: 2 ** 18 } : { N: 2 ** 17 };
  }
  function checkBackoff() {
    const f = conf().fails;
    if (f.until && Date.now() < f.until) throw err(429, `Too many wrong tries. Wait ${Math.ceil((f.until - Date.now()) / 1000)} s.`, { retryAfter: Math.ceil((f.until - Date.now()) / 1000) });
  }
  function noteFail() {
    const f = conf().fails;
    f.count = (f.count || 0) + 1;
    f.until = f.count >= 3 ? Date.now() + Math.min(15 * 60_000, 1000 * 2 ** (f.count - 2)) : 0;
    save();
  }
  async function unwrapUser({ password, recoveryKey }) {
    const k = conf().keys;
    if (!k.pw) throw err(409, "Password protection isn't set up.");
    checkBackoff();
    try {
      const raw = password != null && password !== "" ? await V.unwrapWithPassword(k.pw, password) : V.unwrapWithRecovery(k.rec, recoveryKey);
      if (conf().fails.count) { conf().fails = { count: 0, until: 0 }; save(); }
      return raw;
    } catch (e) {
      if (e.wrong) { noteFail(); const f = conf().fails; throw err(403, e.message, { wrong: true, retryAfter: f.until ? Math.ceil((f.until - Date.now()) / 1000) : 0 }); }
      throw e;
    }
  }

  // ---------- status / settings ----------
  function status(secret) {
    const c = conf(), d = dirs();
    let dirOk = false; try { dirOk = !!d.output && fs.statSync(d.output).isDirectory(); } catch {}
    const items = Object.values(index.items).filter((x) => !x.lora);
    const f = c.fails;
    return {
      mode: c.mode, active: active(), hasKeys: !!c.keys.pub,
      keyStorage: c.keys.local ? c.keys.local.method : c.keys.pw ? "password" : null,
      needsSession: needsSession(), unlocked: needsSession() ? !!session(secret) : !!c.keys.pub,
      hasPassword: !!c.keys.pw, hasRecovery: !!c.keys.rec,
      outputDir: c.outputDir || "", tempDir: d.temp, inputDir: d.input, dirOk,
      hidePrompts: !!c.hidePrompts, usePreview: !!c.usePreview, idleMinutes: c.idleMinutes ?? 15,
      allPrompts: c.allPrompts !== false, graceSec: c.graceSec ?? 8, stImages: !!c.stImages, stExtra: !!c.stExtra,
      count: items.length, bytes: items.reduce((n, x) => n + (x.size || 0), 0), pending: Object.keys(pending.prompts).length,
      retryAfter: f.until && Date.now() < f.until ? Math.ceil((f.until - Date.now()) / 1000) : 0,
      lastError, sessions: [...sessions.values()].filter((s) => !s.idleMs || Date.now() - s.last <= s.idleMs).length,
      migration: job ? { state: job.state, total: job.total, done: job.done, failed: job.failed } : null,
    };
  }
  async function setConfig(b = {}, secret) {
    const c = conf();
    let recoveryKey = null, sess = null;
    for (const k of ["outputDir", "tempDir", "inputDir"]) if (typeof b[k] === "string") {
      const v = b[k].trim();
      if (v && !path.isAbsolute(v)) throw err(400, "Use a full folder path, like C:\\ComfyUI\\output");
      c[k] = v ? path.resolve(v) : "";
    }
    if (typeof b.hidePrompts === "boolean") c.hidePrompts = b.hidePrompts;
    if (typeof b.usePreview === "boolean") c.usePreview = b.usePreview;
    if (typeof b.allPrompts === "boolean") c.allPrompts = b.allPrompts;
    if (b.graceSec != null && Number(b.graceSec) >= 2 && Number(b.graceSec) <= 120) c.graceSec = Math.round(Number(b.graceSec));
    if (typeof b.stImages === "boolean") { if (b.stImages && !c.stImages) c.stEnabledAt = Date.now(); c.stImages = b.stImages; }
    if (typeof b.stExtra === "boolean") c.stExtra = b.stExtra;
    if (b.idleMinutes != null && [0, 15, 60, 480].includes(Number(b.idleMinutes))) c.idleMinutes = Number(b.idleMinutes);
    if (b.mode && b.mode !== c.mode) {
      if (!["off", "encrypted", "password"].includes(b.mode)) throw err(400, "Unknown mode");
      if (b.mode === "encrypted") {
        if (!c.keys.pub) { const kp = V.generateKeypair(); c.keys = { pub: kp.pub.toString("base64"), local: await protectLocal(kp.priv) }; kp.priv.fill(0); }
        else if (!c.keys.local) {
          const raw = b.password ? await unwrapUser({ password: b.password }) : await privRaw(secret);
          c.keys.local = await protectLocal(raw); raw.fill(0);
          delete c.keys.pw; delete c.keys.rec; sessions.clear();
        }
      } else if (b.mode === "password") {
        if (!(c.keys.pw && !c.keys.local && !b.password)) {
          if (!b.password || String(b.password).length < 8) throw err(400, "Pick a password of at least 8 characters.");
          if (!b.acknowledge) throw err(400, "Confirm that a forgotten password (without the recovery key) means the images can't be recovered.");
          let raw;
          if (c.keys.local) raw = await unprotectLocal(c.keys.local);
          // Turning protection back on after "off": the keys are still wrapped by the old password. Use this
          // browser's session if it has one, else the password typed now (it must be the old one).
          else if (c.keys.pw) raw = session(secret) ? await privRaw(secret) : await unwrapUser({ password: b.password });
          else { const kp = V.generateKeypair(); c.keys = { pub: kp.pub.toString("base64") }; raw = kp.priv; }
          c.keys.pw = await V.wrapWithPassword(raw, b.password, await kdfParams());
          recoveryKey = V.newRecoveryKey();
          c.keys.rec = V.wrapWithRecovery(raw, recoveryKey);
          if (c.keys.local) await dropLocal();
          sess = newSession(raw, b.idleMinutes ?? c.idleMinutes);
          raw.fill(0);
          if (typeof b.hidePrompts !== "boolean") c.hidePrompts = true;
        }
      }
      if (b.mode !== "off" && c.mode === "off") c.enabledAt = Date.now();
      c.mode = b.mode;
    }
    save();
    if (active()) { kick(200); setTimeout(() => sweep().catch(() => {}), 500); }
    return { ...status(sess?.session || secret), recoveryKey, ...(sess ? { session: sess.session, sessionIdle: sess.idleMinutes } : {}) };
  }
  async function unlock(b = {}) {
    const raw = await unwrapUser(b);
    try { return { ...newSession(raw, b.idleMinutes), ok: true }; } finally { raw.fill(0); }
  }
  function lock(secret, all = false) {
    if (all) { const n = sessions.size; sessions.clear(); return { ok: true, locked: n }; }
    if (secret) sessions.delete(V.sessionId(secret));
    return { ok: true };
  }
  async function changePassword(b = {}) {
    if (!b.newPassword || String(b.newPassword).length < 8) throw err(400, "Pick a new password of at least 8 characters.");
    const raw = await unwrapUser({ password: b.current, recoveryKey: b.recoveryKey });
    try {
      const c = conf();
      c.keys.pw = await V.wrapWithPassword(raw, b.newPassword, await kdfParams());
      let recoveryKey = null;
      if (b.newRecovery || b.recoveryKey) { recoveryKey = V.newRecoveryKey(); c.keys.rec = V.wrapWithRecovery(raw, recoveryKey); }
      save();
      return { ok: true, recoveryKey };
    } finally { raw.fill(0); }
  }

  // ---------- storing ----------
  async function storeImage(buf, meta) {
    const c = conf();
    const id = crypto.randomBytes(12).toString("base64url");
    const mime = V.sniffMime(buf, meta?.filename || "");
    let thumb = null, w = null, h = null;
    if (mime === "image/png") {
      try { const t = V.pngThumb(buf, 320); if (t) { thumb = t.png; w = t.w; h = t.h; } } catch {}
      if (!w) { const s = V.pngSize(buf); if (s) { w = s.w; h = s.h; } }
    }
    const plain = V.packItem({ v: 1, mime, ...meta, w, h, at: Date.now(), thumbMime: thumb ? "image/png" : null }, buf, thumb);
    const sealed = V.seal(Buffer.from(c.keys.pub, "base64"), plain);
    plain.fill(0); if (thumb) thumb.fill(0);
    const f = path.join(dir, id + ".bin"), tmp = f + ".tmp";
    await fsp.writeFile(tmp, sealed, { mode: 0o600 });
    await fsp.rename(tmp, f);
    index.items[id] = { at: Date.now(), w, h, out: !!meta.out, size: sealed.length, ...(mime && mime !== "application/octet-stream" ? { mime } : {}), ...(meta.st ? { st: 1 } : {}), ...(meta.lora ? { lora: 1 } : {}), ...(meta.node != null && !meta.lora && !meta.st ? { node: String(meta.node), filename: meta.filename, subfolder: meta.subfolder || "", type: meta.type || "output" } : {}) };
    return { id, w, h, out: !!meta.out, mime, size: sealed.length };
  }
  // SillyTavern images (st-vault.js): same keys, same envelope.
  // LoRA library previews (loras.js): same keys, same envelope, not counted as gallery images.
  async function storePrivate(buf, meta = {}) { const r = await storeImage(buf, { ...meta, lora: true }); saveIndex(); return r; }
  async function storeBuffer(buf, meta = {}) { const r = await storeImage(buf, { ...meta, st: true }); saveIndex(); return r; }
  async function vaultFile(file, meta) {
    const buf = await fsp.readFile(file);
    const r = await storeImage(buf, meta);
    buf.fill(0);
    await wipeFile(file);
    return r;
  }
  function historyFinished(h) {
    const st = h?.status;
    if (!st || typeof st !== "object") return true;
    const msgs = st.messages || [];
    if (msgs.some((m) => ["execution_success", "execution_error", "execution_interrupted"].includes(m[0]))) return true;
    if (st.completed === true || st.status_str === "success" || st.status_str === "error") return true;
    return st.completed !== false;
  }
  function parseEntry(e) {
    const msgs = e?.status?.messages || [];
    const er = msgs.find((m) => m[0] === "execution_error");
    if (er) return { status: "error", error: er[1]?.exception_message || "ComfyUI reported an error" };
    if (msgs.some((m) => m[0] === "execution_interrupted")) return { status: "interrupted", error: null };
    return { status: "done", error: null };
  }
  const resultOf = (pid) => {
    const p = index.prompts[pid];
    return { state: "done", status: p.status, error: p.error || null, images: (p.ids || []).filter((id) => index.items[id]).map((id) => ({ vault: id, w: index.items[id].w, h: index.items[id].h, out: index.items[id].out, ...(index.items[id].node != null ? { node: index.items[id].node } : {}), ...(index.items[id].filename ? { filename: index.items[id].filename, subfolder: index.items[id].subfolder || "", type: index.items[id].type || "output" } : {}), ...(index.items[id].mime ? { mime: index.items[id].mime } : {}), ...(index.items[id].size ? { size: index.items[id].size } : {}) })) };
  };
  const inflight = new Map();
  function processPrompt(pid, opts = {}) {
    if (inflight.has(pid)) return inflight.get(pid);
    const p = processInner(pid, opts).finally(() => inflight.delete(pid));
    inflight.set(pid, p);
    return p;
  }
  async function processInner(pid, { vaultOld = false, foreign = false } = {}) {
    if (index.prompts[pid]) return resultOf(pid);
    if (!active()) return { state: "plain" };
    let h;
    let rawText = "";
    try { const rr = await cjRaw("/history/" + encodeURIComponent(pid), { timeout: 10000 }); rawText = rr; h = JSON.parse(rr || "{}"); } catch (e) { return { state: "pending", offline: true }; }
    const e = h?.[pid];
    // A job is done only when ComfyUI says the whole prompt finished. If a history entry shows up before that (completed:
    // false, no success/error/interrupt message) while the prompt is still running, e.g. a preview saved before a detailer,
    // keep waiting instead of vaulting the preview and dropping the prompt from history (1.7.30).
    if (e && !historyFinished(e)) {
      let inQ = true;
      try { const q = await cj("/queue", { timeout: 8000 }); inQ = [...(q.queue_running || []), ...(q.queue_pending || [])].some((x) => x[1] === pid); } catch {}
      if (inQ) return { state: "pending" };
    }
    if (!e) {
      let inQ = false;
      try { const q = await cj("/queue", { timeout: 8000 }); inQ = [...(q.queue_running || []), ...(q.queue_pending || [])].some((x) => x[1] === pid); } catch { return { state: "pending", offline: true }; }
      if (inQ) return { state: "pending" };
      const t = pending.prompts[pid];
      if (t && Date.now() - t.at > 30_000) { delete pending.prompts[pid]; savePending(); }
      return { state: t ? "pending" : "unknown" };
    }
    if (String(e?.prompt?.[3]?.client_id || "").startsWith("lmw-helper-")) { await deleteHistory([pid]); return { state: "plain", helper: true }; }  // GPU warm-up prompts: never vaulted, never listed
    const tracked = pending.prompts[pid];
    const started = (e.status?.messages || []).find((m) => m[0] === "execution_start")?.[1]?.timestamp || 0;
    const ours = !!tracked || vaultOld || (started && started >= (conf().enabledAt || Infinity));
    const d = dirs();
    const images = [];
    const seenOut = new Set();
    for (const [node, o] of Object.entries(e.outputs || {})) for (const im of [...(o.audio || []), ...(o.audios || []), ...(o.videos || []), ...(o.gifs || []), ...(o.images || [])]) {
      if (!im?.filename) continue;
      const k = `${node}\0${im.type || "output"}\0${im.subfolder || ""}\0${im.filename}`;
      if (seenOut.has(k)) continue;
      seenOut.add(k);
      images.push({ ...im, node });
    }
    // 2.0.3: keep first-produced order. ComfyUI writes outputs in the order nodes ran, but JS orders integer-like node
    // ids ("5" before "12") numerically; use the order in the JSON text instead.
    {
      const ord = outputsKeyOrder(rawText, pid);
      if (ord.length) { const pos = new Map(ord.map((n, i) => [String(n), i])); images.splice(0, images.length, ...images.map((im, i) => ({ im, i })).sort((a, b) => ((pos.get(String(a.im.node)) ?? 1e9) - (pos.get(String(b.im.node)) ?? 1e9)) || a.i - b.i).map((x) => x.im)); }
    }
    if (!ours) { await deleteHistory([pid]); return { state: "plain", old: true }; }
    if (!d.output) { lastError = "Set ComfyUI's output folder in Privacy so the helper can protect new images."; return { state: "plain", reason: "no-output-dir" }; }
    const subs = new Set(tracked?.sub || []);
    const isOut = (im) => (im.type || "output") === "output" || subs.has(String(im.node));
    const anyOut = images.some(isOut);
    const lastNode = images.length ? String(images[images.length - 1].node) : null;
    const finalIm = (im) => isOut(im) || (!anyOut && String(im.node) === lastNode);
    const out = [], missing = [];
    for (const im of images) {
      const f = fileOf(im, d);
      if (!f || !fs.existsSync(f)) { missing.push(im); continue; }
      try { out.push(await vaultFile(f, { filename: im.filename, subfolder: im.subfolder || "", type: im.type || "output", node: im.node, promptId: pid, out: finalIm(im) })); }
      catch (x) { lastError = "Couldn't protect an image (" + (x.code || x.message) + ")."; missing.push(im); }
    }
    if (images.length && !out.length && foreign) {
      // Another app's prompt whose files are already gone (ComfyUI re-used a cached result, or the app moved them).
      index.prompts[pid] = { ids: [], status: "done", error: null, at: Date.now(), foreign: 1 }; saveIndex();
      await deleteHistory([pid]);
      return resultOf(pid);
    }
    if (images.length && !out.length) {
      lastError = `Couldn't find ComfyUI's files in ${d.output}. Check the output folder in Privacy.`;
      if (tracked && Date.now() - tracked.at > 10 * 60_000) { delete pending.prompts[pid]; savePending(); }
      return { state: "plain", reason: "files-not-found" };
    }
    if (out.length) lastError = "";
    await wipeInputs(pid);
    const st = parseEntry(e);
    index.prompts[pid] = { ...(foreign ? { foreign: 1 } : {}), ids: out.map((x) => x.id), status: images.length || st.status !== "done" ? st.status : "error", error: st.error || (images.length ? null : "ComfyUI finished without images"), at: Date.now() };
    saveIndex();
    delete pending.prompts[pid]; savePending();
    await deleteHistory([pid]);
    return resultOf(pid);
  }
  async function wipeInputs(pid) {
    const t = pending.prompts[pid];
    if (!t?.inputs?.length) return;
    const others = new Set(Object.entries(pending.prompts).filter(([k]) => k !== pid).flatMap(([, v]) => v.inputs || []));
    for (const key of t.inputs) {
      if (others.has(key)) continue;
      const [sub, name] = key.split("\u0000");
      const f = fileOf({ filename: name, subfolder: sub, type: "input" });
      if (f) await wipeFile(f).catch(() => {});
      delete pending.uploads[key];
    }
  }

  // ---------- hooks from the /comfyui proxy ----------
  function beforePrompt(body) {
    if (!active()) return { body };
    let j; try { j = JSON.parse(body.toString("utf8")); } catch { return { body }; }
    const wf = (j && typeof j === "object" && j.prompt) || {};
    const sub = [], inputs = [];
    for (const [id, n] of Object.entries(wf)) {
      if (!n || typeof n !== "object") continue;
      if (conf().usePreview && n.class_type === "SaveImage") { n.class_type = "PreviewImage"; n.inputs = { images: n.inputs?.images }; sub.push(String(id)); }
      for (const v of Object.values(n.inputs || {})) {
        if (typeof v !== "string") continue;
        const clean = v.replace(/\s*\[input\]$/, "");
        const i = clean.lastIndexOf("/");
        const key = (i >= 0 ? clean.slice(0, i) : "") + "\u0000" + (i >= 0 ? clean.slice(i + 1) : clean);
        if (pending.uploads[key]) inputs.push(key);
      }
    }
    return { body: sub.length ? Buffer.from(JSON.stringify(j)) : body, meta: { sub, inputs } };
  }
  function afterPrompt(pid, meta) {
    if (!pid || !active()) return;
    pending.prompts[pid] = { at: Date.now(), sub: meta?.sub || [], inputs: meta?.inputs || [] };
    savePending();
    kick(700);
  }
  function afterUpload(j) {
    if (!active() || !j?.name) return;
    pending.uploads[(j.subfolder || "") + "\u0000" + j.name] = Date.now();
    savePending();
  }

  // ---------- watcher (works with no browser open) ----------
  let pollT = null, pollDelay = 700;
  function kick(delay = 700) {
    if (pollT) { if (delay >= pollDelay) return; clearTimeout(pollT); }
    pollDelay = delay;
    pollT = setTimeout(async () => {
      pollT = null;
      let offline = false;
      for (const pid of Object.keys(pending.prompts)) { const r = await processPrompt(pid).catch(() => ({ offline: true })); if (r?.offline) offline = true; }
      if (Object.keys(pending.prompts).length) kick(offline ? 5000 : 700);
    }, delay);
  }
  // Every other app's prompts (SillyTavern, ComfyUI's own UI, scripts) when "allPrompts" is on: they don't go through the
  // helper, so it watches ComfyUI's history. A finished prompt is left alone for graceSec (default 8 s) first, because the
  // app that queued it still has to download the result: SillyTavern polls /history/<id> every 100 ms and fetches /view
  // right after the entry appears (src/endpoints/stable-diffusion.js), so it has its copy well within the grace period.
  const firstSeen = new Map();
  let watching = false;
  async function watchForeign() {
    if (watching || !active() || conf().allPrompts === false || !dirs().output) return;
    watching = true;
    try {
      let h; try { h = await cj("/history?max_items=32", { timeout: 8000 }); } catch { return; }
      const now = Date.now(), grace = (conf().graceSec ?? 8) * 1000;
      for (const [pid, e] of Object.entries(h || {})) {
        if (index.prompts[pid] || pending.prompts[pid] || inflight.has(pid)) continue;
        if (String(e?.prompt?.[3]?.client_id || "").startsWith("lmw-")) continue; // the site's own: sweep()/kick() handle those
        const msgs = e?.status?.messages || [];
        const end = msgs.find((m) => ["execution_success", "execution_error", "execution_interrupted"].includes(m[0]))?.[1]?.timestamp;
        if (!firstSeen.has(pid)) firstSeen.set(pid, now);
        const doneAt = Math.min(Number(end) || Infinity, firstSeen.get(pid));
        if (now - doneAt < grace) continue;
        await processPrompt(pid, { foreign: true }).catch(() => null);
        firstSeen.delete(pid);
      }
      if (firstSeen.size > 500) firstSeen.clear();
    } finally { watching = false; }
  }
  const foreignTimer = setInterval(() => { watchForeign().catch(() => {}); }, 2000);
  foreignTimer.unref?.();
  let sweeping = null;
  async function sweep() {
    if (!active() || sweeping) return sweeping;
    sweeping = (async () => {
      let h; try { h = await cj("/history?max_items=256", { timeout: 15000 }); } catch { return; }
      const old = [];
      for (const [pid, e] of Object.entries(h || {})) {
        const cid = String(e?.prompt?.[3]?.client_id || "");
        if (!(cid.startsWith("lmw-") || pending.prompts[pid] || index.prompts[pid])) continue;
        const r = await processPrompt(pid).catch(() => null);
        if (r?.old) old.push(pid);
      }
      // Uploaded img2img inputs nothing used within an hour
      let changed = false;
      for (const [key, at] of Object.entries(pending.uploads)) {
        if (Date.now() - at < 3600_000 || Object.values(pending.prompts).some((p) => (p.inputs || []).includes(key))) continue;
        const [sub, name] = key.split("\u0000");
        const f = fileOf({ filename: name, subfolder: sub, type: "input" });
        if (f) await wipeFile(f).catch(() => {});
        delete pending.uploads[key]; changed = true;
      }
      if (changed) savePending();
    })().finally(() => { sweeping = null; });
    return sweeping;
  }
  const sweepTimer = setInterval(() => { sweep().catch(() => {}); for (const [t, exp] of tickets) if (exp < Date.now()) tickets.delete(t); for (const [id, s] of sessions) if (s.idleMs && Date.now() - s.last > s.idleMs) sessions.delete(id); }, 60_000);
  sweepTimer.unref?.();
  function boot() { if (active()) { if (Object.keys(pending.prompts).length) kick(1000); setTimeout(() => sweep().catch(() => {}), 1500); } }

  // ---------- reading ----------
  async function readItem(id, secret) {
    if (!ID_RE.test(String(id || ""))) throw err(404, "Not found");
    const f = path.join(dir, id + ".bin");
    if (!fs.existsSync(f)) throw err(404, "Not in the vault", { missing: true });
    const key = await privKey(secret);
    let plain;
    try { plain = V.open(key, await fsp.readFile(f)); } catch { throw err(422, "This vault file is damaged or was made with another key."); }
    return V.unpackItem(plain);
  }
  async function deleteItems(ids, secret) {
    if (needsSession()) await privRaw(secret).then((r) => r.fill(0));
    let n = 0;
    for (const id of ids || []) {
      if (!ID_RE.test(String(id))) continue;
      if (await wipeFile(path.join(dir, id + ".bin")).catch(() => false)) n++;
      delete index.items[id];
    }
    saveIndex();
    return { ok: true, deleted: n };
  }
  function seal(texts) {
    if (!conf().keys.pub) throw err(409, "Protection hasn't been set up yet.");
    const pub = Buffer.from(conf().keys.pub, "base64");
    return { sealed: (texts || []).map((t) => V.sealText(pub, String(t ?? ""))) };
  }
  async function unseal(items, secret) {
    const key = await privKey(secret);
    return { texts: (items || []).map((s) => { try { return V.openText(key, s); } catch { return null; } }) };
  }
  function issueTicket() { const t = crypto.randomBytes(24).toString("base64url"); tickets.set(t, Date.now() + 60_000); return { ticket: t, expiresIn: 60 }; }
  function consumeTicket(t) { const exp = tickets.get(String(t || "")); if (!exp) return false; tickets.delete(String(t)); return exp >= Date.now(); }

  // ---------- migration ("Protect existing images") ----------
  let job = null;
  async function migrate(b = {}) {
    if (!active()) throw err(409, "Turn protection on first.");
    if (!dirs().output) throw err(409, "Set ComfyUI's output folder first.");
    if (job?.state === "running") return { ...job, map: undefined };
    job = { state: "running", total: 0, done: 0, failed: 0, map: {}, extra: [], startedAt: Date.now() };
    const j = job;
    (async () => {
      const d = dirs();
      const files = (b.files || []).filter((im) => im && im.filename).map((im) => ({ filename: String(im.filename), subfolder: String(im.subfolder || ""), type: String(im.type || "output") }));
      const keyOf = (im) => `${im.type}/${im.subfolder}/${im.filename}`;
      const seen = new Set(files.map(keyOf));
      const walk = [];
      if (b.all) {
        const rec = (root, sub, depth) => {
          if (depth > 6) return;
          let ents = []; try { ents = fs.readdirSync(path.join(root, sub), { withFileTypes: true }); } catch { return; }
          for (const en of ents) {
            const rel = sub ? sub + "/" + en.name : en.name;
            if (en.isDirectory()) { if (!en.name.startsWith(".") && !inside(dir, path.join(root, rel))) rec(root, rel, depth + 1); }
            else if (IMG_EXT.test(en.name)) { const im = { filename: en.name, subfolder: sub, type: "output" }; if (!seen.has(keyOf(im))) { seen.add(keyOf(im)); walk.push(im); } }
          }
        };
        rec(d.output, "", 0);
      }
      j.total = files.length + walk.length;
      for (const [list, extra] of [[files, false], [walk, true]]) for (const im of list) {
        const f = fileOf(im, d);
        try {
          if (!f || !fs.existsSync(f)) { j.map[keyOf(im)] = null; j.failed++; }
          else {
            const r = await vaultFile(f, { ...im, migrated: true, out: true });
            if (extra) j.extra.push({ key: keyOf(im), vault: r.id, w: r.w, h: r.h }); else j.map[keyOf(im)] = { vault: r.id, w: r.w, h: r.h };
          }
        } catch { j.map[keyOf(im)] = null; j.failed++; }
        j.done++;
        if (j.done % 20 === 0) saveIndex();
      }
      saveIndex();
      const pids = (b.promptIds || []).filter((x) => typeof x === "string");
      for (let i = 0; i < pids.length; i += 100) await deleteHistory(pids.slice(i, i + 100));
      j.state = "done"; j.endedAt = Date.now();
    })().catch((e) => { j.state = "error"; j.error = e.message; });
    return { state: j.state, total: j.total, done: j.done, failed: j.failed };
  }
  const migration = () => job || { state: "idle" };

  // Create LoRA (1.7.14): training images are sealed to the same key as the gallery; opening needs the same session.
  function sealBuffer(buf) { if (!conf().keys.pub) throw err(409, "Protection hasn't been set up yet."); return V.seal(Buffer.from(conf().keys.pub, "base64"), buf); }
  async function openBuffer(buf, secret) { const key = await privKey(secret); return V.open(key, buf); }
  const pubKey = () => conf().keys.pub || "";
  const stItems = () => Object.entries(index.items).filter(([, v]) => v.st).map(([id, v]) => ({ id, at: v.at }));
  return { sealBuffer, openBuffer, pubKey, fileOf, storeBuffer, storePrivate, stItems, watchForeign, conf, status, setConfig, detect, testDir, unlock, lock, changePassword, readItem, deleteItems, seal, unseal, processPrompt, beforePrompt, afterPrompt, afterUpload, sweep, boot, active, needsSession, issueTicket, consumeTicket, migrate, migration, dir };
}
