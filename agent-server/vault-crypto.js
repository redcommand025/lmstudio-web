// Crypto for the ComfyUI image vault (helper 1.4.0+). Pure functions, no native deps (Node's built-in crypto only).
//
// Every vaulted file is sealed to the vault's X25519 public key (envelope encryption), so the helper can encrypt new
// images while the private key is locked away:
//   "LMWV" | ver(1) | ephemeral public key (32) | wrap iv (12) | wrap tag (16) | wrapped content key (32) | iv (12) | tag (16) | ciphertext
//   shared = X25519(ephemeral private, vault public); kek = HKDF-SHA256(shared, salt = eph pub ‖ vault pub, "lmw-vault-v1 wrap")
//   content key = 32 random bytes, wrapped with AES-256-GCM under kek; the image is AES-256-GCM under the content key,
//   with the whole header as additional data (any changed byte fails the tag check).
// The private key itself is stored wrapped: under a key from the user's password (scrypt), under a recovery key
// (HKDF of 160 random bits), under the OS (Windows DPAPI) or, in memory, under a per-browser session secret.
import crypto from "node:crypto";
import zlib from "node:zlib";

const MAGIC = Buffer.from("LMWV");
const VER = 1;
const HEAD = 4 + 1 + 32 + 12 + 16 + 32 + 12 + 16;

export function gcmEncrypt(key, plain, aad = null) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  if (aad) c.setAAD(aad);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return { iv, tag: c.getAuthTag(), ct };
}
export function gcmDecrypt(key, iv, tag, ct, aad = null) {
  const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
  if (aad) d.setAAD(aad);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}
const hkdf = (ikm, salt, info, len = 32) => Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from(info), len));

// ---------- X25519 keys (raw 32-byte public, 64-byte private = d ‖ x) ----------
export function generateKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  const jp = privateKey.export({ format: "jwk" });
  const pub = Buffer.from(jp.x, "base64url"), d = Buffer.from(jp.d, "base64url");
  return { pub, priv: Buffer.concat([d, pub]) };
}
export function publicKeyObject(pub) { return crypto.createPublicKey({ key: { kty: "OKP", crv: "X25519", x: Buffer.from(pub).toString("base64url") }, format: "jwk" }); }
export function privateKeyObject(priv) {
  const b = Buffer.from(priv);
  if (b.length !== 64) throw new Error("bad private key");
  return crypto.createPrivateKey({ key: { kty: "OKP", crv: "X25519", d: b.subarray(0, 32).toString("base64url"), x: b.subarray(32).toString("base64url") }, format: "jwk" });
}

// ---------- sealing ----------
export function seal(pub, plain) {
  const vpub = Buffer.from(pub);
  const eph = crypto.generateKeyPairSync("x25519");
  const ephPub = Buffer.from(eph.publicKey.export({ format: "jwk" }).x, "base64url");
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: publicKeyObject(vpub) });
  const kek = hkdf(shared, Buffer.concat([ephPub, vpub]), "lmw-vault-v1 wrap");
  const ck = crypto.randomBytes(32);
  const pre = Buffer.concat([MAGIC, Buffer.from([VER]), ephPub]);
  const w = gcmEncrypt(kek, ck, pre);
  const iv = crypto.randomBytes(12);
  const head0 = Buffer.concat([pre, w.iv, w.tag, w.ct, iv]);
  const c = crypto.createCipheriv("aes-256-gcm", ck, iv);
  c.setAAD(head0);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  const tag = c.getAuthTag();
  ck.fill(0); kek.fill(0);
  return Buffer.concat([head0, tag, ct]);
}
export const isSealed = (buf) => Buffer.isBuffer(buf) && buf.length >= HEAD && buf.subarray(0, 4).equals(MAGIC);
// privKey: 64-byte raw private key or a KeyObject.
export function open(privKey, buf) {
  if (!isSealed(buf)) throw new Error("not a vault file");
  if (buf[4] !== VER) throw new Error("unsupported vault file version");
  const kobj = privKey instanceof crypto.KeyObject ? privKey : privateKeyObject(privKey);
  const vpub = Buffer.from(crypto.createPublicKey(kobj).export({ format: "jwk" }).x, "base64url");
  let o = 5;
  const ephPub = buf.subarray(o, o += 32), wiv = buf.subarray(o, o += 12), wtag = buf.subarray(o, o += 16), wct = buf.subarray(o, o += 32), iv = buf.subarray(o, o += 12), tag = buf.subarray(o, o += 16);
  const ct = buf.subarray(o);
  const shared = crypto.diffieHellman({ privateKey: kobj, publicKey: publicKeyObject(ephPub) });
  const kek = hkdf(shared, Buffer.concat([ephPub, vpub]), "lmw-vault-v1 wrap");
  const ck = gcmDecrypt(kek, wiv, wtag, wct, buf.subarray(0, 37));
  const out = gcmDecrypt(ck, iv, tag, ct, buf.subarray(0, 5 + 32 + 12 + 16 + 32 + 12));
  ck.fill(0); kek.fill(0);
  return out;
}
// Short strings (prompts) for the database: "lmwv1:" + base64url(sealed JSON).
export const sealText = (pub, text) => "lmwv1:" + seal(pub, Buffer.from(String(text), "utf8")).toString("base64url");
export const openText = (priv, s) => { if (!/^lmwv1:/.test(String(s))) throw new Error("not sealed text"); return open(priv, Buffer.from(String(s).slice(6), "base64url")).toString("utf8"); };

// ---------- wrapping the private key ----------
export const SCRYPT_DEFAULT = { N: 2 ** 17, r: 8, p: 1 };
const scryptAsync = (pw, salt, len, o) => new Promise((res, rej) => crypto.scrypt(pw, salt, len, o, (e, k) => (e ? rej(e) : res(k))));
export async function wrapWithPassword(secret, password, params = {}) {
  const P = { ...SCRYPT_DEFAULT, ...params };
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(Buffer.from(String(password).normalize("NFC"), "utf8"), salt, 32, { N: P.N, r: P.r, p: P.p, maxmem: 256 * P.N * P.r + 64 * 1024 * 1024 });
  const e = gcmEncrypt(key, secret, Buffer.from("lmw-vault-v1 password"));
  key.fill(0);
  return { kdf: "scrypt", N: P.N, r: P.r, p: P.p, salt: salt.toString("base64"), iv: e.iv.toString("base64"), tag: e.tag.toString("base64"), ct: e.ct.toString("base64") };
}
export async function unwrapWithPassword(w, password) {
  if (!w || w.kdf !== "scrypt") throw new Error("no password set");
  const key = await scryptAsync(Buffer.from(String(password).normalize("NFC"), "utf8"), Buffer.from(w.salt, "base64"), 32, { N: w.N, r: w.r, p: w.p, maxmem: 256 * w.N * w.r + 64 * 1024 * 1024 });
  try { return gcmDecrypt(key, Buffer.from(w.iv, "base64"), Buffer.from(w.tag, "base64"), Buffer.from(w.ct, "base64"), Buffer.from("lmw-vault-v1 password")); }
  catch { const e = new Error("Wrong password"); e.wrong = true; throw e; }
  finally { key.fill(0); }
}
// Recovery key: 160 random bits shown as 8 groups of 4 base32 characters (no 0/O/1/I/L/U).
const CROCK = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function newRecoveryKey() {
  const b = crypto.randomBytes(20);
  let bits = 0, val = 0, s = "";
  for (const x of b) { val = (val << 8) | x; bits += 8; while (bits >= 5) { s += CROCK[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  return s.match(/.{4}/g).join("-");
}
export function parseRecoveryKey(s) {
  const t = String(s || "").toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (t.length !== 32 || /[^0-9A-HJKMNP-TV-Z]/.test(t)) { const e = new Error("That isn't a recovery key (32 letters and digits, like XXXX-XXXX-…)"); e.wrong = true; throw e; }
  const out = []; let bits = 0, val = 0;
  for (const ch of t) { val = (val << 5) | CROCK.indexOf(ch); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
export function wrapWithRecovery(secret, recoveryKey) {
  const salt = crypto.randomBytes(16);
  const key = hkdf(parseRecoveryKey(recoveryKey), salt, "lmw-vault-v1 recovery");
  const e = gcmEncrypt(key, secret, Buffer.from("lmw-vault-v1 recovery"));
  return { kdf: "hkdf", salt: salt.toString("base64"), iv: e.iv.toString("base64"), tag: e.tag.toString("base64"), ct: e.ct.toString("base64") };
}
export function unwrapWithRecovery(w, recoveryKey) {
  if (!w) throw new Error("no recovery key set");
  const key = hkdf(parseRecoveryKey(recoveryKey), Buffer.from(w.salt, "base64"), "lmw-vault-v1 recovery");
  try { return gcmDecrypt(key, Buffer.from(w.iv, "base64"), Buffer.from(w.tag, "base64"), Buffer.from(w.ct, "base64"), Buffer.from("lmw-vault-v1 recovery")); }
  catch { const e = new Error("Wrong recovery key"); e.wrong = true; throw e; }
}
// Session wrap: the unlocked private key lives in helper memory only encrypted under a key derived from the browser's
// session secret, which the helper doesn't keep (it only keeps a hash to look the session up).
export function sessionKey(secret) { return hkdf(Buffer.from(secret, "base64url"), Buffer.alloc(0), "lmw-vault-v1 session"); }
export const sessionId = (secret) => crypto.createHash("sha256").update(String(secret)).digest("base64url");

// ---------- container (what gets sealed): meta JSON + image + small thumbnail ----------
export function packItem(meta, image, thumb) {
  const m = Buffer.from(JSON.stringify(meta), "utf8");
  const h = Buffer.alloc(8); h.writeUInt32BE(m.length, 0); h.writeUInt32BE(image.length, 4);
  return Buffer.concat([h, m, image, thumb || Buffer.alloc(0)]);
}
export function unpackItem(buf) {
  const ml = buf.readUInt32BE(0), il = buf.readUInt32BE(4);
  const meta = JSON.parse(buf.subarray(8, 8 + ml).toString("utf8"));
  const image = buf.subarray(8 + ml, 8 + ml + il), thumb = buf.subarray(8 + ml + il);
  return { meta, image, thumb: thumb.length ? thumb : null };
}

// ---------- tiny PNG decode → downscale → encode (thumbnails without native deps) ----------
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, "latin1"), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, c]); };
export const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export function pngSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}
const EXT_MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", apng: "image/apng", mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska", flac: "audio/flac", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", opus: "audio/opus", m4a: "audio/mp4", aac: "audio/aac" };
export function sniffMime(buf, filename = "") {
  if (Buffer.isBuffer(buf)) {
    if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) return "image/png";
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
    if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
    if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WAVE") return "audio/wav";
    if (buf.length >= 3 && buf.subarray(0, 3).toString("latin1") === "GIF") return "image/gif";
    if (buf.length >= 4 && buf.subarray(0, 4).toString("latin1") === "fLaC") return "audio/flac";
    if (buf.length >= 4 && buf.subarray(0, 4).toString("latin1") === "OggS") {
      const head = buf.subarray(0, Math.min(64, buf.length)).toString("latin1");
      return head.includes("OpusHead") ? "audio/opus" : "audio/ogg";
    }
    if (buf.length >= 3 && buf.subarray(0, 3).toString("latin1") === "ID3") return "audio/mpeg";
    if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0 && !/\.aac$/i.test(String(filename || ""))) return "audio/mpeg";
    if (buf.length >= 12 && buf.subarray(4, 8).toString("latin1") === "ftyp") {
      const brand = buf.subarray(8, 12).toString("latin1");
      if (brand === "M4A " || brand === "M4B " || /\.m4a$/i.test(String(filename || ""))) return "audio/mp4";
      return brand === "qt  " ? "video/quicktime" : "video/mp4";
    }
    if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
      const head = buf.subarray(0, Math.min(64, buf.length)).toString("latin1").toLowerCase();
      return head.includes("matroska") && !head.includes("webm") ? "video/x-matroska" : "video/webm";
    }
  }
  const m = String(filename || "").match(/\.([a-z0-9]+)$/i);
  if (m && EXT_MIME[m[1].toLowerCase()]) return EXT_MIME[m[1].toLowerCase()];
  return "application/octet-stream";
}
// Decode an 8-bit, non-interlaced PNG (grey, grey+alpha, RGB, RGBA) → { px, w, h, ch } (px = unfiltered samples).
function pngDecode(buf, ihdr0 = null, idat0 = null) {
  let ihdr = ihdr0; const idat = idat0 || [];
  if (!ihdr) {
    if (!pngSize(buf)) return null;
    let o = 8;
    while (o + 8 <= buf.length) {
      const len = buf.readUInt32BE(o), type = buf.subarray(o + 4, o + 8).toString("latin1");
      const data = buf.subarray(o + 8, o + 8 + len);
      if (type === "IHDR") ihdr = { w: data.readUInt32BE(0), h: data.readUInt32BE(4), depth: data[8], ct: data[9], il: data[12] };
      else if (type === "IDAT") idat.push(data);
      else if (type === "IEND") break;
      o += 12 + len;
    }
  }
  if (!ihdr || ihdr.depth !== 8 || ihdr.il !== 0) return null;
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[ihdr.ct]; if (!ch) return null;
  const { w, h } = ihdr;
  if (w * h > 64e6) return null;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch, px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), row = px.subarray(y * stride, (y + 1) * stride), prev = y ? px.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? row[x - ch] : 0, b = prev ? prev[x] : 0, c = prev && x >= ch ? prev[x - ch] : 0;
      let v = src[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      row[x] = v & 255;
    }
  }
  return { px, w, h, ch };
}
export { pngDecode };
export function pngThumb(buf, max = 256) {
  const sz = pngSize(buf); if (!sz) return null;
  let o = 8, ihdr = null; const idat = [];
  while (o + 8 <= buf.length) {
    const len = buf.readUInt32BE(o), type = buf.subarray(o + 4, o + 8).toString("latin1");
    const data = buf.subarray(o + 8, o + 8 + len);
    if (type === "IHDR") ihdr = { w: data.readUInt32BE(0), h: data.readUInt32BE(4), depth: data[8], ct: data[9], il: data[12] };
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    o += 12 + len;
  }
  if (!ihdr || ihdr.depth !== 8 || ihdr.il !== 0) return null;
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[ihdr.ct]; if (!ch) return null;
  const { w, h } = ihdr;
  if (w * h > 64e6) return null;
  const dec = pngDecode(buf, ihdr, idat);
  if (!dec) return null;
  const px = dec.px, stride = w * ch;
  const s = Math.min(1, max / Math.max(w, h)), tw = Math.max(1, Math.round(w * s)), th = Math.max(1, Math.round(h * s));
  const out = Buffer.alloc((tw * 3 + 1) * th);
  for (let ty = 0; ty < th; ty++) {
    const y0 = Math.floor(ty * h / th), y1 = Math.max(y0 + 1, Math.floor((ty + 1) * h / th));
    for (let tx = 0; tx < tw; tx++) {
      const x0 = Math.floor(tx * w / tw), x1 = Math.max(x0 + 1, Math.floor((tx + 1) * w / tw));
      let r = 0, g = 0, b = 0, n = 0;
      const sy = Math.max(1, Math.floor((y1 - y0) / 4)), sx = Math.max(1, Math.floor((x1 - x0) / 4));
      for (let y = y0; y < y1; y += sy) for (let x = x0; x < x1; x += sx) {
        const i = y * stride + x * ch;
        if (ch >= 3) { r += px[i]; g += px[i + 1]; b += px[i + 2]; } else { r += px[i]; g += px[i]; b += px[i]; }
        n++;
      }
      const j = ty * (tw * 3 + 1) + 1 + tx * 3;
      out[j] = r / n; out[j + 1] = g / n; out[j + 2] = b / n;
    }
  }
  const hd = Buffer.alloc(13); hd.writeUInt32BE(tw, 0); hd.writeUInt32BE(th, 4); hd[8] = 8; hd[9] = 2;
  return { png: Buffer.concat([PNG_SIG, chunk("IHDR", hd), chunk("IDAT", zlib.deflateSync(out, { level: 6 })), chunk("IEND", Buffer.alloc(0))]), w, h };
}

// ---------- size of any supported image (for placeholders) ----------
export function imageSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  const p = pngSize(buf); if (p) return p;
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let o = 2;
    while (o + 9 < buf.length) {
      if (buf[o] !== 0xff) { o++; continue; }
      const m = buf[o + 1];
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { o += 2; continue; }
      const len = buf.readUInt16BE(o + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: buf.readUInt16BE(o + 5), w: buf.readUInt16BE(o + 7) };
      o += 2 + len;
    }
    return null;
  }
  if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") {
    const t = buf.subarray(12, 16).toString("latin1");
    if (t === "VP8X") return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
    if (t === "VP8L") { const b = buf.readUInt32LE(21); return { w: 1 + (b & 0x3fff), h: 1 + ((b >> 14) & 0x3fff) }; }
    if (t === "VP8 ") return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
  }
  if (buf.subarray(0, 3).toString("latin1") === "GIF") return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
  if (buf.subarray(0, 2).toString("latin1") === "BM") return { w: buf.readInt32LE(18), h: Math.abs(buf.readInt32LE(22)) };
  return null;
}

// ---------- lock placeholder PNG (SillyTavern images, 1.4.0) ----------
// What stays on disk in SillyTavern's folders instead of a protected image: a small grey "locked" picture with the same
// aspect ratio and a tEXt chunk "lmw-vault" = the random vault id. The id is the only link between the file and the vault
// item (nothing else maps paths to ids), so the placeholder reveals neither the image nor its prompt.
const PH_KEY = "lmw-vault";
export function lockPlaceholder(id, w0, h0) {
  const s = Math.min(1, 384 / Math.max(w0 || 512, h0 || 512));
  const w = Math.max(48, Math.round((w0 || 512) * s)), h = Math.max(48, Math.round((h0 || 512) * s));
  const raw = Buffer.alloc((w * 3 + 1) * h);
  const u = Math.min(w, h) / 10, cx = w / 2, cy = h / 2 + u * 0.6;
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      let v = 34 + Math.round(10 * (y / h));
      const dx = x - cx, dy = y - cy;
      const body = Math.abs(dx) <= u * 1.6 && dy >= -u * 0.9 && dy <= u * 1.5;
      const r = Math.hypot(dx, dy + u * 0.9);
      const shackle = dy <= -u * 0.9 && r >= u * 0.85 && r <= u * 1.3;
      const hole = Math.hypot(dx, dy - u * 0.15) <= u * 0.32 || (Math.abs(dx) <= u * 0.12 && dy >= u * 0.15 && dy <= u * 0.85);
      if ((body && !hole) || shackle) v = 150;
      const j = y * (w * 3 + 1) + 1 + x * 3; raw[j] = v; raw[j + 1] = v; raw[j + 2] = v + 6;
    }
  }
  const hd = Buffer.alloc(13); hd.writeUInt32BE(w, 0); hd.writeUInt32BE(h, 4); hd[8] = 8; hd[9] = 2;
  return Buffer.concat([PNG_SIG, chunk("IHDR", hd), chunk("tEXt", Buffer.from(PH_KEY + "\0" + id, "latin1")), chunk("IDAT", zlib.deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}
// → vault id when buf is one of our placeholders, else null. Only looks at the first chunk after IHDR.
export function placeholderId(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 + 12 + PH_KEY.length + 17 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  const o = 33, len = buf.readUInt32BE(o);
  if (buf.subarray(o + 4, o + 8).toString("latin1") !== "tEXt" || len > 64) return null;
  const t = buf.subarray(o + 8, o + 8 + len).toString("latin1");
  if (!t.startsWith(PH_KEY + "\0")) return null;
  const id = t.slice(PH_KEY.length + 1);
  return /^[A-Za-z0-9_-]{16}$/.test(id) ? id : null;
}
