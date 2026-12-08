// Helper image vault test (1.4.0) against the mock ComfyUI writing real files: outputs leave ComfyUI's folders, vault
// files aren't PNGs, the authenticated endpoint returns the PNG, 401 without the token, 423 when locked, per-browser
// sessions (token alone sees nothing even while another browser is unlocked), history entries removed, PreviewImage
// mode, img2img inputs wiped, startup sweep, migration, sealed prompts, websocket tickets, nothing sensitive in logs.
// Everything runs with no browser connected.      node agent-server/test/comfy-vault.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startMockComfy } from "./mock-comfy.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = "vault-test-token";
const PROMPT = "a secret purple cat " + Math.random().toString(36).slice(2, 8);
const PW = "hunter2-hunter2", PW2 = "a-brand-new-pass";
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(100); } return false; };

const cdir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-mockcomfy-"));
const mock = await startMockComfy(0, { dir: cdir });
const port = await freePort();
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-vault-"));
const VDIR = path.join(home, "comfy-vault");
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ token: TOKEN, workspaceRoots: [home], browser: { enabled: false } }));
let helper, out = "", all = "";
const start = async () => {
  out = "";
  helper = spawn(process.execPath, [path.join(here, "..", "server.js"), "--port", String(port), "--config", path.join(home, "config.json"), "--comfyui-url", `http://127.0.0.1:${mock.port}`, "--origin", "http://localhost:9999"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LMW_VAULT_SCRYPT_N: "1024", LMW_VAULT_NO_DPAPI: "1" } });
  helper.stdout.on("data", (d) => { out += d; all += d; }); helper.stderr.on("data", (d) => { out += d; all += d; });
  await until(() => /rig helper v/.test(out) && /Image vault/.test(out), 8000);
};
const stop = async () => { if (!helper) return; const h = helper; helper = null; h.kill(); await new Promise((r) => h.once("exit", r)); };
const H = `http://127.0.0.1:${port}`;
const auth = { Authorization: "Bearer " + TOKEN };
const api = async (p, body, sess, method) => { const r = await fetch(H + p, { method: method || (body ? "POST" : "GET"), headers: { ...auth, "Content-Type": "application/json", ...(sess ? { "X-LMW-Vault": sess } : {}) }, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch {} return { status: r.status, j, r }; };
const img = (id, sess, q = "") => fetch(`${H}/api/comfyui/vault/img/${id}${q}`, { headers: { ...auth, ...(sess ? { "X-LMW-Vault": sess } : {}) } });
const files = (sub) => { try { return fs.readdirSync(path.join(cdir, sub)).filter((n) => !n.startsWith(".")); } catch { return []; } };
const vaultBins = () => fs.readdirSync(VDIR).filter((n) => n.endsWith(".bin"));
const wf = (text, extra = {}) => ({
  "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "dreamshaper_8.safetensors" } },
  "5": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: extra.batch || 1 } },
  "6": { class_type: "CLIPTextEncode", inputs: { text, clip: ["4", 1] } },
  "7": { class_type: "CLIPTextEncode", inputs: { text: "blurry", clip: ["4", 1] } },
  "3": { class_type: "KSampler", inputs: { seed: 7, steps: 3, cfg: 7, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] } },
  "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] } },
  "9": { class_type: "SaveImage", inputs: { filename_prefix: "LMStudioWeb", images: ["8", 0] } },
  ...(extra.nodes || {}),
});
const queue = async (w, cid = "lmw-test") => (await (await fetch(H + "/comfyui/prompt", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ prompt: w, client_id: cid }) })).json()).prompt_id;
const isPng = (b) => b[0] === 137 && b[1] === 80 && b[2] === 78 && b[3] === 71;
const history = async () => (await (await fetch(`http://127.0.0.1:${mock.port}/__state`)).json()).history;

try {
  await start();
  // ---------- off ----------
  ok((await fetch(H + "/api/comfyui/vault")).status === 401, "vault status needs the helper token (401)");
  let s = (await api("/api/comfyui/vault")).j;
  ok(s.mode === "off" && !s.active && !s.hasKeys, "starts with protection off");
  const pid0 = await queue(wf("plain run"));
  await until(async () => (await history()).includes(pid0));
  await sleep(300);
  ok(files("output").length === 1, "off: ComfyUI's output stays as it was");
  const r0 = (await api("/api/comfyui/vault/prompt/" + pid0)).j;
  ok(r0.state === "plain", "off: vault answers 'plain' so the site uses ComfyUI's /view");

  // ---------- folder detection ----------
  const det = (await api("/api/comfyui/vault/detect", {})).j;
  ok(det.ok && det.outputDir === path.join(cdir, "output") && det.tempDir === path.join(cdir, "temp") && det.inputDir === path.join(cdir, "input"), "auto-detect finds ComfyUI's output/temp/input folders from /system_stats");
  ok(det.matched >= 1, "auto-detect confirms the folder by matching ComfyUI's recent outputs");
  const tst = (await api("/api/comfyui/vault/test", { dir: det.outputDir })).j;
  ok(tst.ok && tst.writable && tst.confirmed, "Test: folder exists, is writable, and matches ComfyUI's history");
  ok((await api("/api/comfyui/vault/test", { dir: path.join(cdir, "nope") })).j.ok === false, "Test: a wrong folder fails");
  ok((await api("/api/comfyui/vault/config", { outputDir: "relative/path" })).status === 400, "relative folder paths are rejected");

  // ---------- encrypted ----------
  s = (await api("/api/comfyui/vault/config", { mode: "encrypted", outputDir: det.outputDir, tempDir: det.tempDir, inputDir: det.inputDir })).j;
  ok(s.mode === "encrypted" && s.active && s.keyStorage === "file" && !s.needsSession, "Encrypted mode on (key file fallback off Windows)");
  ok(fs.statSync(path.join(VDIR, "local.key")).mode % 512 === 0o600, "local key file is 0600");
  const before = files("output").length;
  const pid1 = await queue(wf(PROMPT, { batch: 2 }));
  ok(await until(() => vaultBins().length >= 2 && files("output").length === before, 10000), "encrypted: both outputs leave ComfyUI's output folder with no browser open");
  ok(await until(async () => !(await history()).includes(pid1)), "encrypted: the prompt is deleted from ComfyUI's history");
  const bins = vaultBins();
  ok(bins.every((n) => /^[A-Za-z0-9_-]{16}\.bin$/.test(n)), "vault files have opaque random names");
  const raw = fs.readFileSync(path.join(VDIR, bins[0]));
  ok(!isPng(raw) && raw.subarray(0, 4).toString() === "LMWV" && !raw.includes(Buffer.from("purple")) && !raw.includes(Buffer.from("IHDR")), "vault files are not valid PNGs and leak no prompt or PNG chunks");
  const r1 = (await api("/api/comfyui/vault/prompt/" + encodeURIComponent(pid1))).j;
  ok(r1.state === "done" && r1.status === "done" && r1.images.length === 2 && r1.images.every((x) => x.vault && x.out && x.w === 64), "vault/prompt maps the prompt to its 2 vault ids");
  ok((await img(r1.images[0].vault).then((r) => r.status)) === 200, "encrypted: token alone can view (the weaker mode)");
  ok((await fetch(`${H}/api/comfyui/vault/img/${r1.images[0].vault}`)).status === 401, "image endpoint without the token → 401");
  const v1 = await img(r1.images[0].vault);
  const v1b = Buffer.from(await v1.arrayBuffer());
  ok(v1.headers.get("content-type") === "image/png" && isPng(v1b) && v1b.readUInt32BE(16) === 64, "authenticated endpoint decrypts to the original PNG");
  ok(/private/.test(v1.headers.get("cache-control")) && /no-store/.test(v1.headers.get("cache-control")), "Cache-Control: private, no-store");
  const th = await img(r1.images[0].vault, null, "?size=thumb");
  ok(th.status === 200 && isPng(Buffer.from(await th.arrayBuffer())), "?size=thumb returns a PNG thumbnail");
  const dl = await img(r1.images[0].vault, null, "?download=1");
  ok(/attachment; filename="image-/.test(dl.headers.get("content-disposition") || ""), "?download=1 sends it as an attachment");
  ok((await fetch(`http://127.0.0.1:${mock.port}/view?filename=LMStudioWeb_00002_.png&type=output`)).status === 404, "ComfyUI's own /view now shows the file as missing (expected)");

  // ---------- password ----------
  ok((await api("/api/comfyui/vault/config", { mode: "password", password: "short", acknowledge: true })).status === 400, "password needs 8+ characters");
  ok((await api("/api/comfyui/vault/config", { mode: "password", password: PW })).status === 400, "password mode needs the 'can't recover' acknowledgement");
  const en = (await api("/api/comfyui/vault/config", { mode: "password", password: PW, acknowledge: true, idleMinutes: 15 })).j;
  ok(en.mode === "password" && en.sessionIdle === 15 && en.needsSession && /^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/.test(en.recoveryKey || "") && en.session && en.hidePrompts === true, "Password mode on: recovery key shown once, a session for this browser, hide prompts defaults on");
  ok(!fs.existsSync(path.join(VDIR, "local.key")), "the OS-protected key copy is wiped when a password is set");
  const SA = en.session, REC = en.recoveryKey;
  const cfgTxt = fs.readFileSync(path.join(home, "config.json"), "utf8");
  ok(!cfgTxt.includes(PW) && !cfgTxt.includes(REC) && !cfgTxt.includes(SA) && /"kdf": "scrypt"/.test(cfgTxt), "config.json holds only the wrapped key (no password, recovery key or session)");
  ok((await img(r1.images[0].vault)).status === 423, "locked: token-only request → 423");
  ok((await img(r1.images[0].vault, SA)).status === 200, "session A (the browser that set it up) can view");
  ok((await img(r1.images[0].vault, "made-up-session-secret")).status === 423, "a made-up session → 423");
  // new image while locked for everyone else
  const pid2 = await queue(wf(PROMPT + " two"));
  ok(await until(async () => (await api("/api/comfyui/vault/prompt/" + pid2)).j.state === "done", 10000), "a new image is vaulted while locked (only the public key is needed)");
  const id2 = (await api("/api/comfyui/vault/prompt/" + pid2)).j.images[0].vault;
  ok(files("output").length === before, "password: output folder stays empty");
  // wrong password + backoff
  let w = await api("/api/comfyui/vault/unlock", { password: "wrong-password-1" });
  ok(w.status === 403 && w.j.wrong, "wrong password → 403");
  await api("/api/comfyui/vault/unlock", { password: "wrong-password-2" });
  w = await api("/api/comfyui/vault/unlock", { password: "wrong-password-3" });
  ok(w.status === 403 && w.j.retryAfter > 0, "third wrong try starts a backoff");
  w = await api("/api/comfyui/vault/unlock", { password: PW });
  ok(w.status === 429 && w.j.retryAfter > 0, "during the backoff even the right password waits (429)");
  await sleep((w.j.retryAfter || 2) * 1000 + 200);
  const ub = await api("/api/comfyui/vault/unlock", { password: PW, idleMinutes: 60 });
  ok(ub.status === 200 && ub.j.session && ub.j.session !== SA && ub.j.idleMinutes === 60, "after the wait the right password unlocks a second browser (session B)");
  const SB = ub.j.session;
  ok((await img(id2, SB)).status === 200 && (await img(id2)).status === 423, "token-only still 423 while browser B is unlocked");
  ok((await api("/api/comfyui/vault", null, SB)).j.unlocked === true && (await api("/api/comfyui/vault")).j.unlocked === false, "status shows unlocked only for the session that unlocked");
  await api("/api/comfyui/vault/lock", {}, SA);
  ok((await img(id2, SA)).status === 423 && (await img(id2, SB)).status === 200, "Lock now locks only that browser");
  // sealed prompts
  const sl = (await api("/api/comfyui/vault/seal", { texts: [PROMPT] })).j;
  ok(sl.sealed?.[0]?.startsWith("lmwv1:") && !sl.sealed[0].includes("purple"), "seal works while locked and hides the text");
  ok((await api("/api/comfyui/vault/unseal", { items: sl.sealed })).status === 423, "unseal without a session → 423");
  ok((await api("/api/comfyui/vault/unseal", { items: sl.sealed }, SB)).j.texts[0] === PROMPT, "unseal with a session returns the prompt");
  // recovery + change password
  const ur = await api("/api/comfyui/vault/unlock", { recoveryKey: REC.toLowerCase() });
  ok(ur.status === 200 && ur.j.session, "the recovery key unlocks");
  const cp = await api("/api/comfyui/vault/password", { recoveryKey: REC, newPassword: PW2 });
  ok(cp.status === 200 && cp.j.recoveryKey && cp.j.recoveryKey !== REC, "forgot password: the recovery key sets a new password (and a new recovery key)");
  ok((await api("/api/comfyui/vault/unlock", { password: PW })).status === 403, "the old password no longer works");
  const uc = await api("/api/comfyui/vault/unlock", { password: PW2 });
  ok(uc.status === 200 && (await img(r1.images[0].vault, uc.j.session)).status === 200, "the new password opens images made before the change");
  const REC2 = cp.j.recoveryKey;
  ok((await api("/api/comfyui/vault/unlock", { recoveryKey: REC })).status === 403, "the old recovery key is retired");
  // lock everywhere
  await api("/api/comfyui/vault/lock", { all: true });
  ok((await img(id2, SB)).status === 423 && (await img(id2, uc.j.session)).status === 423, "Lock everywhere locks every browser");
  // websocket ticket
  const tk = (await api("/api/comfyui/ws-ticket", {})).j.ticket;
  const wsOk = await new Promise((r) => { const ws = new WebSocket(`ws://127.0.0.1:${port}/comfyui/ws?clientId=t1&ticket=${tk}`); ws.onopen = () => { r(true); ws.close(); }; ws.onerror = () => r(false); });
  ok(wsOk, "websocket opens with a one-time ticket instead of the token");
  const wsAgain = await new Promise((r) => { const ws = new WebSocket(`ws://127.0.0.1:${port}/comfyui/ws?clientId=t1&ticket=${tk}`); ws.onopen = () => { r(true); ws.close(); }; ws.onerror = () => r(false); });
  ok(!wsAgain, "a used ticket is refused");

  // ---------- PreviewImage instead of SaveImage ----------
  const S3 = (await api("/api/comfyui/vault/unlock", { password: PW2 })).j.session;
  await api("/api/comfyui/vault/config", { usePreview: true }, S3);
  const pid3 = await queue(wf(PROMPT + " preview"));
  ok(await until(async () => (await api("/api/comfyui/vault/prompt/" + pid3, null, S3)).j.state === "done", 10000), "PreviewImage run finishes and is vaulted");
  const r3 = (await api("/api/comfyui/vault/prompt/" + pid3, null, S3)).j;
  const st3 = await (await fetch(`http://127.0.0.1:${mock.port}/__state`)).json();
  ok(st3.prompts.find((p) => p.id === pid3)?.prompt["9"].class_type === "PreviewImage", "the helper swapped SaveImage for PreviewImage");
  ok(r3.images.length === 1 && r3.images[0].out === true && files("temp").length === 0 && files("output").length === before, "PreviewImage: nothing in output, temp file vaulted and wiped, image counted as the result");
  await api("/api/comfyui/vault/config", { usePreview: false }, S3);

  // ---------- img2img input wiped after use ----------
  const fd = new FormData();
  fd.append("image", new Blob([await (await img(r1.images[0].vault, S3)).arrayBuffer()], { type: "image/png" }), "lmw-in-test.png");
  const up = await (await fetch(H + "/comfyui/upload/image", { method: "POST", headers: auth, body: fd })).json();
  ok(files("input").includes(up.name), "uploaded start image lands in ComfyUI's input folder");
  const w4 = wf(PROMPT + " img2img", { nodes: { "10": { class_type: "LoadImage", inputs: { image: up.name } } } });
  const pid4 = await queue(w4);
  ok(await until(async () => (await api("/api/comfyui/vault/prompt/" + pid4, null, S3)).j.state === "done", 10000) && !files("input").includes(up.name), "after the img2img prompt the input copy is wiped");

  // ---------- startup sweep: jobs that finished while the helper was off ----------
  await stop();
  const direct = await (await fetch(`http://127.0.0.1:${mock.port}/prompt`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: wf(PROMPT + " offline"), client_id: "lmw-other-tab" }) })).json();
  await until(async () => (await history()).includes(direct.prompt_id));
  ok(files("output").length === before + 1, "(helper off) ComfyUI wrote a plain file");
  await start();
  ok(await until(async () => files("output").length === before && !(await history()).includes(direct.prompt_id), 8000), "on start the helper vaults it and clears the site's history entries");
  ok((await img(id2, SB)).status === 423 && (await img(id2, S3)).status === 423, "sessions don't survive a helper restart");
  const S4 = (await api("/api/comfyui/vault/unlock", { password: PW2 })).j.session;
  ok((await img(id2, S4)).status === 200, "unlock again after the restart");

  // ---------- migration ----------
  fs.writeFileSync(path.join(cdir, "output", "old_00001_.png"), Buffer.from(await (await img(id2, S4)).arrayBuffer()));
  fs.mkdirSync(path.join(cdir, "output", "sub"), { recursive: true });
  fs.writeFileSync(path.join(cdir, "output", "sub", "stray.png"), Buffer.from(await (await img(id2, S4)).arrayBuffer()));
  const plainLeft = files("output").filter((n) => n.endsWith(".png")).length;
  ok(plainLeft >= 2, "set up: old plain images in the output folder (" + plainLeft + ")");
  const mg = await api("/api/comfyui/vault/migrate", { files: [{ filename: "old_00001_.png", subfolder: "", type: "output" }, { filename: "gone.png", subfolder: "", type: "output" }], all: true, promptIds: [pid0] });
  ok(mg.status === 200, "migration starts");
  ok(await until(async () => (await api("/api/comfyui/vault/migrate")).j.state === "done", 10000), "migration finishes");
  const mj = (await api("/api/comfyui/vault/migrate")).j;
  ok(mj.map["output//old_00001_.png"]?.vault && mj.map["output//gone.png"] === null && mj.extra.some((x) => x.key === "output/sub/stray.png"), "migration maps known files to vault ids, reports missing ones, and lists extra folder files");
  ok(files("output").filter((n) => n.endsWith(".png")).length === 0 && !fs.existsSync(path.join(cdir, "output", "sub", "stray.png")), "after migration no plain images remain in the output folder");
  ok(!(await history()).includes(pid0), "migration also clears the old prompts' history");
  ok((await img(mj.map["output//old_00001_.png"].vault, S4)).status === 200, "migrated image opens through the vault");

  // ---------- delete ----------
  ok((await api("/api/comfyui/vault/delete", { ids: [id2] })).status === 423, "deleting needs the session in password mode");
  const n0 = vaultBins().length;
  ok((await api("/api/comfyui/vault/delete", { ids: [id2] }, S4)).j.deleted === 1 && vaultBins().length === n0 - 1 && (await img(id2, S4)).status === 404, "delete wipes the vault file");

  // ---------- nothing sensitive at rest or in logs ----------
  const scan = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? scan(path.join(d, e.name)) : [path.join(d, e.name)]);
  const leaks = scan(home).filter((f) => { const b = fs.readFileSync(f); return b.includes(Buffer.from("secret purple")) || b.includes(Buffer.from(PW)) || b.includes(Buffer.from(PW2)) || isPng(b); });
  ok(leaks.length === 0, "no prompt text, password or plain PNG anywhere in the helper folder" + (leaks.length ? ": " + leaks.join(", ") : ""));
  ok(!all.includes("purple") && !all.includes(PW) && !all.includes(PW2) && !all.includes(REC) && !all.includes(REC2) && !all.includes(SA), "helper logs contain no prompt, password, recovery key or session");
  ok(/Image vault\s+: password protected/.test(out), "startup banner shows the vault state");
  // 1.6.7: a body that isn't a workflow gets an answer (it used to reject with nobody listening: the request hung)
  {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 8000);
    let st = 0; try { st = (await fetch(H + "/comfyui/prompt", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: "null", signal: ctrl.signal })).status; } catch {} finally { clearTimeout(t); }
    ok(st > 0, "a 'null' prompt body through the vault gets an answer instead of hanging (HTTP " + st + ")");
  }
  // 1.6.7: turning protection off and back on from a browser with no unlock used to fail with "locked"
  {
    const off = await api("/api/comfyui/vault/config", { mode: "off" });
    ok(off.status === 200 && off.j.mode === "off", "protection can be turned off");
    const bad = await api("/api/comfyui/vault/config", { mode: "password", password: "not-the-password", acknowledge: true });
    ok(bad.status === 403, "turning it back on with the wrong password is refused (HTTP " + bad.status + ")");
    const back = await api("/api/comfyui/vault/config", { mode: "password", password: PW2, acknowledge: true });
    ok(back.status === 200 && back.j.mode === "password" && !!back.j.session, "turning it back on with the old password works without an unlock first");
    ok(!!back.j.session && (await api("/api/comfyui/vault", null, back.j.session)).j?.unlocked === true, "the same keys still open (status unlocked with the new session)");
  }
} catch (e) { console.error(e); fails++; }
finally { await stop(); mock.server.close(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(cdir, { recursive: true, force: true }); }
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
