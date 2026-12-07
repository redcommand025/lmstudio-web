// Unit tests for the image vault crypto: round trip, wrong password, tamper detection, password change, recovery key,
// session wrap, sealed text, container and PNG thumbnails.   node agent-server/test/vault-crypto.mjs
import crypto from "node:crypto";
import * as V from "../vault-crypto.js";
import { solidPng } from "./mock-comfy.mjs";

let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const throws = async (fn, re) => { try { await fn(); return false; } catch (e) { return re ? re.test(e.message) : true; } };
const FAST = { N: 1024 };

const kp = V.generateKeypair();
ok(kp.pub.length === 32 && kp.priv.length === 64 && kp.priv.subarray(32).equals(kp.pub), "X25519 keypair: 32-byte public, 64-byte private (d‖x)");
const img = solidPng(200, 120, [200, 40, 90]);
const sealed = V.seal(kp.pub, img);
ok(V.isSealed(sealed) && !sealed.subarray(0, 8).equals(V.PNG_SIG) && !sealed.includes(img.subarray(0, 64)), "sealed file isn't a PNG and doesn't contain the plaintext");
ok(V.open(kp.priv, sealed).equals(img), "round trip: open(seal(x)) === x");
ok(V.open(V.privateKeyObject(kp.priv), sealed).equals(img), "open works with a KeyObject too");
ok(!V.seal(kp.pub, img).equals(sealed), "sealing twice gives different bytes (fresh ephemeral key + content key)");
ok(await throws(() => V.open(V.generateKeypair().priv, sealed)), "another key can't open it");
for (const [where, at] of [["ephemeral key", 10], ["wrapped key", 70], ["iv", 100], ["ciphertext", sealed.length - 5], ["version byte", 4]]) {
  const t = Buffer.from(sealed); t[at] ^= 1;
  ok(await throws(() => V.open(kp.priv, t)), `tampering with the ${where} is detected`);
}
ok(await throws(() => V.open(kp.priv, sealed.subarray(0, sealed.length - 1))), "truncation is detected");

// Password wrap
const w = await V.wrapWithPassword(kp.priv, "correct horse battery", FAST);
ok(w.kdf === "scrypt" && w.N === 1024 && !JSON.stringify(w).includes(kp.priv.toString("base64")), "password wrap stores scrypt params, not the key");
ok((await V.unwrapWithPassword(w, "correct horse battery")).equals(kp.priv), "right password unwraps the private key");
let wrongErr = null; try { await V.unwrapWithPassword(w, "correct horse batterz"); } catch (e) { wrongErr = e; }
ok(wrongErr?.wrong === true && /Wrong password/.test(wrongErr.message), "wrong password fails with a clear error");
const wt = { ...w, ct: Buffer.from(Buffer.from(w.ct, "base64").map((b, i) => (i === 3 ? b ^ 1 : b))).toString("base64") };
ok(await throws(() => V.unwrapWithPassword(wt, "correct horse battery")), "tampered password wrap is rejected");
ok(V.SCRYPT_DEFAULT.N >= 2 ** 17, "default scrypt cost is at least N=2^17");
// Password change re-wraps the private key only: old sealed files still open
const w2 = await V.wrapWithPassword(await V.unwrapWithPassword(w, "correct horse battery"), "new password 123", FAST);
ok(await throws(() => V.unwrapWithPassword(w2, "correct horse battery")), "after a password change the old password no longer works");
ok(V.open(await V.unwrapWithPassword(w2, "new password 123"), sealed).equals(img), "after a password change old images still open with the new password");
ok(await V.unwrapWithPassword(w, "", FAST).then(() => false, () => true), "empty password fails");

// Recovery key
const rk = V.newRecoveryKey();
ok(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/.test(rk), "recovery key looks like XXXX-…(8 groups, 160 bits)");
const rw = V.wrapWithRecovery(kp.priv, rk);
ok(V.unwrapWithRecovery(rw, rk).equals(kp.priv), "recovery key unwraps the private key");
ok(V.unwrapWithRecovery(rw, rk.toLowerCase().replace(/-/g, " ")).equals(kp.priv), "recovery key is forgiving about case and separators");
ok(await throws(() => V.unwrapWithRecovery(rw, V.newRecoveryKey()), /Wrong recovery key/), "a different recovery key fails");
ok(await throws(() => V.unwrapWithRecovery(rw, "not-a-key"), /recovery key/), "garbage recovery key is rejected");
ok(V.newRecoveryKey() !== rk, "recovery keys are random");

// Session wrap (what the helper keeps in memory after an unlock)
const secret = crypto.randomBytes(32).toString("base64url");
const sk = V.sessionKey(secret), e = V.gcmEncrypt(sk, kp.priv);
ok(V.gcmDecrypt(V.sessionKey(secret), e.iv, e.tag, e.ct).equals(kp.priv), "session secret unwraps the in-memory key");
ok(await throws(() => V.gcmDecrypt(V.sessionKey(crypto.randomBytes(32).toString("base64url")), e.iv, e.tag, e.ct)), "another session secret can't");
ok(V.sessionId(secret) !== secret && V.sessionId(secret).length === 43, "sessions are looked up by a hash, not the secret");

// Sealed text (prompts in the database)
const st = V.sealText(kp.pub, "a fox in the snow, 35mm");
ok(/^lmwv1:/.test(st) && !st.includes("fox"), "sealed prompt text hides the prompt");
ok(V.openText(kp.priv, st) === "a fox in the snow, 35mm", "sealed prompt text opens with the key");

// Container + thumbnail
const t = V.pngThumb(img, 64);
ok(t && t.w === 200 && t.h === 120 && V.pngSize(t.png).w === 64 && V.pngSize(t.png).h === 38, "PNG thumbnail scales 200×120 → 64×38");
const rgba = (() => { const p = solidPng(10, 10, [1, 2, 3]); return p; })();
ok(V.pngThumb(rgba, 256)?.png && V.pngSize(V.pngThumb(rgba, 256).png).w === 10, "small images keep their size");
ok(V.pngThumb(Buffer.from("nope")) === null, "non-PNG gives no thumbnail");
const pk = V.packItem({ mime: "image/png", filename: "x.png" }, img, t.png);
const up = V.unpackItem(pk);
ok(up.meta.filename === "x.png" && up.image.equals(img) && up.thumb.equals(t.png), "container round trip (meta + image + thumb)");
ok(V.sniffMime(img) === "image/png" && V.sniffMime(Buffer.from([0xff, 0xd8, 0xff])) === "image/jpeg", "mime sniffing");

console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
