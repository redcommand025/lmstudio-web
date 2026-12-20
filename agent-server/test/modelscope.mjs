// ModelScope browse, repo files, previews and downloads for LoRAs and Checkpoints (1.7.41).
// node agent-server/test/modelscope.mjs   (local mock ModelScope server; no external network)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import * as LC from "../lora-core.js";
import { makeLoras } from "../loras.js";

let passes = 0, fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (c) passes++; else fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(40); } return false; };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function makeSafetensors(meta = {}, tensorKeys = ["lora_unet_down.weight"], pad = 0) {
  const hdrObj = { __metadata__: meta };
  let off = 0;
  for (const k of tensorKeys) { hdrObj[k] = { dtype: "F16", shape: [2], data_offsets: [off, off + 4] }; off += 4; }
  const hbuf = Buffer.from(JSON.stringify(hdrObj), "utf8");
  const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(hbuf.length), 0);
  return Buffer.concat([len, hbuf, Buffer.alloc(off + pad, 1)]);
}
// 64x48 PNG (bigger than 1x1 so the downscaler has something to work with)
async function pngBytes() {
  const jpeg = null; void jpeg;
  const zlib = await import("node:zlib");
  const w = 64, h = 48;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = x * 4; raw[o + 1] = y * 5; raw[o + 2] = 128; } }
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32 ? zlib.crc32(td) >>> 0 : 0); return Buffer.concat([len, td, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const PNG = await pngBytes();

const loraBufs = Array.from({ length: 8 }, (_, i) => makeSafetensors({ tag: "lora" + i }, ["lora_unet_down.weight"], 100 + i));
const ckptBuf = makeSafetensors({ "modelspec.architecture": "stable-diffusion-xl-v1-base" }, ["conditioner.embedders.1.model.weight"], 300);
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

// SSRF allowlist unit checks
ok(LC.msImageOk("https://resources.modelscope.cn/cover-images/a.png"), "resources.modelscope.cn allowed");
ok(LC.msImageOk("https://muse-ai.oss-cn-hangzhou.aliyuncs.com/img/a.jpg?Expires=1"), "ModelScope OSS cover bucket allowed");
ok(LC.msImageOk("https://modelscope.cn/models/o/n/resolve/master/_cover_images_/c.png"), "repo cover on modelscope.cn allowed");
ok(!LC.msImageOk("https://modelscope.cn/api/v1/users"), "other modelscope.cn paths refused");
ok(!LC.msImageOk("https://evil.example.com/a.png"), "other hosts refused");
ok(!LC.msImageOk("https://modelscope.cn.evil.com/cover-images/a.png"), "look-alike host refused");
ok(!LC.msImageOk("http://resources.modelscope.cn/cover-images/a.png"), "http refused");
ok(!LC.msImageOk("https://127.0.0.1/a.png") && !LC.msImageOk("http://169.254.169.254/latest/meta-data"), "private / metadata addresses refused");
ok(LC.msCoverUrl("https://resouces.modelscope.cn/cover-images/a.png") === "https://resources.modelscope.cn/cover-images/a.png", "ModelScope's 'resouces' typo host is rewritten to resources");
ok(LC.hostAllowed("cdn-lfs-cn-1.modelscope.cn"), "download redirects to ModelScope CDN subdomains allowed");
ok(!LC.DOWNLOAD_HOSTS.includes("aliyuncs.com"), "OSS image host is not a download host");

const seen = [];
const authSeen = [];
let port = 0;
const cover = (n) => "http://127.0.0.1:" + port + "/models/mock/x/resolve/master/cover" + n + ".png";
const srv = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  seen.push(req.method + " " + u.pathname + u.search);
  if (req.headers.authorization) authSeen.push(req.headers.authorization + " | " + (req.headers.cookie || ""));
  const json = (obj, st = 200) => { res.writeHead(st, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  if (u.pathname === "/api/v1/dolphin/models" && req.method === "PUT") {
    let body = ""; for await (const c of req) body += c;
    const b = JSON.parse(body);
    seen.push("dolphin " + JSON.stringify({ name: b.Name, sort: b.SortBy, crit: b.Criterion, page: b.PageNumber }));
    const aigc = b.Criterion?.[0]?.values?.[0] || "";
    const mk = (p, n, type, tasks, extra = {}) => ({ Path: p, Name: n, AigcType: type, Tasks: tasks.map((t) => ({ Name: t })), Libraries: ["pytorch", "safetensors"], Downloads: 100, Stars: 5, Tags: [], LastUpdatedTime: 1797000000, MuseInfo: {}, ...extra });
    if (aigc === "LoRA") {
      return json({ Code: 200, Data: { Model: { TotalCount: 2, Models: [
        mk("alice", "style-lora", "LoRA", ["text-to-image-synthesis"], { MuseInfo: { model: { showName: "Alice Style" }, stableDiffusionVersionDesc: "SDXL", versions: [{ coverImages: [{ url: cover(1) }], modelVersion: { triggerWords: '["alice"]' } }, { coverImages: [{ url: cover(2) }] }] } }),
        mk("bob", "llm-lora", "LoRA", ["text-to-image-synthesis"]),
      ] } } });
    }
    if (aigc === "Checkpoint") {
      return json({ Code: 200, Data: { Model: { TotalCount: 2, Models: [
        mk("carol", "anime-ckpt", "Checkpoint", ["text-to-image-synthesis"], { MuseInfo: { versions: [{ coverImages: [{ url: cover(3) }] }] } }),
        mk("music", "song-ckpt", "Checkpoint", ["text-to-audio-synthesis"]),
      ] } } });
    }
    return json({ Code: 200, Data: { Model: { TotalCount: 4, Models: [
      mk("carol", "anime-ckpt", "Checkpoint", ["text-to-image-synthesis"]),
      mk("AI-ModelScope", "stable-diffusion-v1-5", "", ["text-to-image-synthesis"], { Libraries: ["pytorch", "diffusers", "safetensors"] }),
      mk("dave", "some-lora", "LoRA", ["text-to-image-synthesis"]),
      mk("gpustack", "sd-GGUF", "", ["text-to-image-synthesis"], { Libraries: ["gguf"] }),
    ] } } });
  }
  const fm = u.pathname.match(/^\/api\/v1\/models\/([^/]+)\/([^/]+)\/repo\/files$/);
  if (fm) {
    const id = fm[1] + "/" + fm[2];
    const blob = (p, size, s, lfs = true) => ({ Type: "blob", Path: p, Size: size, Sha256: s, IsLFS: lfs });
    if (id === "alice/style-lora") return json({ Code: 200, Data: { Files: [blob("README.md", 10, "x", false), ...loraBufs.map((b, i) => blob("style_v" + (i + 1) + ".safetensors", b.length, sha(b)))] } });
    if (id === "bob/llm-lora") return json({ Code: 200, Data: { Files: [blob("b.safetensors", loraBufs[0].length, sha(loraBufs[0]))] } });
    if (id === "carol/anime-ckpt") return json({ Code: 200, Data: { Files: [
      blob("anime_fp16.safetensors", ckptBuf.length, sha(ckptBuf)), blob("anime.ckpt", 64, ""),
      blob("text_encoder/model.safetensors", 50, ""), blob("vae/diffusion_pytorch_model.safetensors", 50, ""), blob("unet/diffusion_pytorch_model.safetensors", 50, ""),
    ] } });
    if (id === "priv/gated") return json({ Code: 10010200001, Message: "获取模型目录树失败", Success: false });
    return json({ Code: 200, Data: { Files: [] } });
  }
  const dm = u.pathname.match(/^\/api\/v1\/models\/([^/]+)\/([^/]+)$/);
  if (dm) {
    const id = dm[1] + "/" + dm[2];
    if (id === "priv/gated") return json({ Code: 200, Data: { ProtectedMode: 1 } });
    return json({ Code: 200, Data: { Name: dm[2], ReadMeContent: "# Model\nA nice model from ModelScope.", TriggerWords: ["alice"], BaseModel: ["stabilityai/stable-diffusion-xl-base-1.0"], MuseInfo: { versions: [{ coverImages: [{ url: cover(1) }] }, { coverImages: [{ url: cover(2) }] }] } } });
  }
  const dl = u.pathname.match(/^\/api\/v1\/models\/([^/]+)\/([^/]+)\/repo$/);
  if (dl) {
    const fp = u.searchParams.get("FilePath") || "";
    let buf = null;
    const lm = fp.match(/^style_v(\d)\.safetensors$/);
    if (dl[1] === "alice" && lm) buf = loraBufs[Number(lm[1]) - 1];
    if (dl[1] === "bob" && fp === "b.safetensors") buf = loraBufs[0];
    if (dl[1] === "carol" && fp === "anime_fp16.safetensors") buf = ckptBuf;
    if (!buf) { res.writeHead(404); return res.end("no"); }
    if (fp === "style_v8.safetensors") { // slow
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": 500000 });
      res.write(Buffer.alloc(1000, 1));
      const t = setTimeout(() => { try { res.end(); } catch {} }, 10000);
      req.on("close", () => clearTimeout(t));
      return;
    }
    const range = /^bytes=(\d+)-/.exec(req.headers.range || "");
    if (range) { const st = Number(range[1]); res.writeHead(206, { "Content-Type": "application/octet-stream", "Content-Length": buf.length - st, "Content-Range": "bytes " + st + "-" + (buf.length - 1) + "/" + buf.length }); return res.end(buf.subarray(st)); }
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": buf.length }); return res.end(buf);
  }
  if (/^\/models\/mock\/x\/resolve\/master\/cover\d\.png$/.test(u.pathname)) { res.writeHead(200, { "Content-Type": "image/png" }); return res.end(PNG); }
  res.writeHead(404); res.end("not found");
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
port = srv.address().port;
const base = "http://127.0.0.1:" + port;

// route helper to call hfimg
async function callRoute(L, p) {
  const out = {};
  const res = { writeHead(st, h) { out.status = st; out.h = h; }, end(b) { out.body = b; } };
  const url = new URL("http://x" + p);
  const handled = await L.route({ method: "GET", headers: {} }, res, url, { send: (r, st, b) => { out.status = st; out.body = b; }, readJson: async () => ({}), cors: {} });
  return out;
}

try {
  const home = tmp("lmw-ms-");
  const ldir = path.join(home, "models", "loras"), cdir = path.join(home, "models", "checkpoints");
  fs.mkdirSync(ldir, { recursive: true }); fs.mkdirSync(cdir, { recursive: true });
  const cfg = { loras: { dir: ldir } };
  const L = makeLoras({ cfg, save: () => {}, dir: home, env: { LMW_MS_BASE: base, LMW_LORA_TEST_HOSTS: "127.0.0.1:" + port, LMW_LORA_DL_BACKOFF_MS: "200" }, log: { info() {}, warn() {} } });

  // Browse LoRAs
  const bl = await L.browse({ src: "modelscope", q: "style", sort: "downloads" });
  ok(bl.ok && bl.src === "modelscope" && bl.kind === "lora", "ModelScope LoRA browse answers src=modelscope");
  ok(seen.some((s) => s.startsWith("dolphin") && s.includes('"LoRA"') && s.includes('"DownloadsCount"')), "LoRA browse asks ModelScope for AIGC LoRAs sorted by downloads");
  ok(bl.items.length === 2 && bl.items[0].id === "alice/style-lora" && bl.items[0].name === "Alice Style", "LoRA results normalised (id owner/name, Muse show name)");
  ok(bl.items[0].images.length === 2 && bl.items[0].image === cover(1) && bl.items[0].base === "SDXL" && bl.items[0].triggers.includes("alice"), "LoRA card has cover pictures, base model and trigger words");
  ok(bl.items[0].url === "https://modelscope.cn/models/alice/style-lora", "card links to the ModelScope page");

  // Browse checkpoints
  const bc = await L.browse({ src: "modelscope", kind: "checkpoint", q: "stable diffusion" });
  ok(bc.kind === "checkpoint" && seen.some((s) => s.startsWith("dolphin") && s.includes('"Checkpoint"')), "checkpoint browse asks ModelScope for AIGC Checkpoints");
  const ids = bc.items.map((x) => x.id);
  ok(ids.includes("carol/anime-ckpt") && ids.includes("AI-ModelScope/stable-diffusion-v1-5"), "checkpoint search includes tagged checkpoints and untagged official base models");
  ok(!ids.includes("dave/some-lora") && !ids.includes("gpustack/sd-GGUF") && !ids.includes("music/song-ckpt"), "checkpoint search leaves out LoRAs, GGUF and music checkpoints");

  // Repo files
  const rl = await L.msRepo("alice/style-lora", { readme: true });
  ok(rl.files.length === 8, "LoRA repo lists all 8 .safetensors files (>6)");
  ok(rl.files[0].sha256 === sha(loraBufs[0]) && /\/api\/v1\/models\/alice\/style-lora\/repo\?Revision=master&FilePath=style_v1\.safetensors$/.test(rl.files[0].url), "file has LFS SHA256 and the ModelScope download link");
  ok(rl.images.length === 2 && /nice model/.test(rl.description), "repo detail has cover pictures and README description");
  const rc = await L.msRepo("carol/anime-ckpt", { kind: "checkpoint" });
  ok(rc.files.length === 2 && rc.files.every((f) => !f.path.includes("/")), "checkpoint repo skips text_encoder/ vae/ unet/ parts and keeps .safetensors + .ckpt");
  let bad = false; try { await L.msRepo("../etc/passwd"); } catch (e) { bad = e.status === 400; }
  ok(bad, "bad repo id rejected");
  let gated = ""; try { await L.msRepo("priv/gated"); } catch (e) { gated = e.message; }
  ok(/private or needs access approval/.test(gated), "private model gives a plain error: " + gated);

  // Preview proxy
  const im = await callRoute(L, "/api/loras/hfimg?u=" + encodeURIComponent(cover(1)) + "&w=450");
  ok(im.status === 200 && im.body && im.body.length > 0, "preview proxy serves a ModelScope cover (test host) " + im.status);
  for (const badUrl of ["https://evil.example.com/a.png", "http://169.254.169.254/latest.png", "https://modelscope.cn/somewhere/a.png", "file:///etc/passwd"]) {
    const r = await callRoute(L, "/api/loras/hfimg?u=" + encodeURIComponent(badUrl) + "&w=450");
    const st = r.status || (r.body && r.body.status);
    ok(st === 400 || st === 403, "preview proxy refuses " + badUrl + " (" + st + ")");
  }

  // Download a LoRA file into models/loras
  const g1 = await L.get({ src: "modelscope", id: "alice/style-lora", hfFile: "style_v2.safetensors" });
  ok(g1.ok && g1.job && g1.job.src === "modelscope" && g1.job.key === "modelscope:alice/style-lora/style_v2.safetensors", "ModelScope LoRA download queued with its file key");
  ok(await until(() => L._jobs.get(g1.job.id)?.state === "done"), "ModelScope LoRA download finished");
  ok(fs.existsSync(path.join(ldir, "style_v2.safetensors")) && fs.readFileSync(path.join(ldir, "style_v2.safetensors")).equals(loraBufs[1]), "LoRA saved into models/loras with the right bytes");
  const lib = await L.list();
  const li = lib.items.find((x) => x.file === "style_v2.safetensors");
  ok(li && li.source === "modelscope", "downloaded LoRA registered in the library (source modelscope)");
  ok(li && li.preview, "preview picture saved with the downloaded LoRA");
  const det = li && L.itemDetail(li.id).item;
  ok(det && det.info && (det.info.author === "alice" || det.info.authorSrc === "modelscope") && /modelscope\.cn/.test(det.info.url || ""), "metadata (ModelScope author / link) saved: " + JSON.stringify(det?.info && { a: det.info.author, s: det.info.authorSrc, u: det.info.url }));
  ok(det && /nice model/.test(det.info?.description || ""), "README description saved");

  // Several files: no file chosen → pick list
  const gp = await L.get({ src: "modelscope", id: "alice/style-lora" });
  ok(Array.isArray(gp.pick) && gp.pick.length === 8, "download without a file returns the 8 files to pick from");

  // Checkpoint into models/checkpoints
  const g2 = await L.get({ src: "modelscope", kind: "checkpoint", id: "carol/anime-ckpt", hfFile: "anime_fp16.safetensors" });
  ok(g2.ok && g2.job?.kind === "checkpoint" && g2.job.key === "ckpt:modelscope:carol/anime-ckpt/anime_fp16.safetensors", "ModelScope checkpoint download queued");
  ok(await until(() => L._jobs.get(g2.job.id)?.state === "done"), "ModelScope checkpoint download finished");
  ok(fs.existsSync(path.join(cdir, "anime_fp16.safetensors")) && !fs.existsSync(path.join(ldir, "anime_fp16.safetensors")), "checkpoint saved into models/checkpoints, not models/loras");
  const cl = await L.listCkpts();
  const ci = cl.items.find((x) => x.file === "anime_fp16.safetensors");
  ok(ci && ci.preview === true, "checkpoint preview saved");

  // Cancel
  const g3 = await L.get({ src: "modelscope", id: "alice/style-lora", hfFile: "style_v8.safetensors" });
  await until(() => L._jobs.get(g3.job.id)?.state === "downloading" && L._jobs.get(g3.job.id)?.got > 0, 5000);
  L.jobAction(g3.job.id, "discard");
  ok(await until(() => !L._jobs.has(g3.job.id), 3000), "cancelled ModelScope download removed");
  await sleep(200);
  ok(!fs.existsSync(path.join(ldir, "style_v8.safetensors")) && !fs.existsSync(path.join(ldir, ".lmw-downloads", "style_v8.safetensors.part")), "cancelled download leaves no file or .part");

  // Token
  await L.setConfig({ msToken: "ms-test-token-123" });
  ok((await L.list()).msToken === true, "ModelScope token saved (only a saved flag goes to the page)");
  authSeen.length = 0;
  await L.browse({ src: "modelscope", q: "x" });
  ok(authSeen.some((a) => a.startsWith("Bearer ms-test-token-123") && a.includes("m_session_id=ms-test-token-123")), "saved token sent to ModelScope as Bearer + m_session_id cookie");
  await L.setConfig({ msToken: "" });
  ok((await L.list()).msToken === false, "ModelScope token removed");
  let badTok = false; try { await L.setConfig({ msToken: "a b" }); } catch { badTok = true; }
  ok(badTok, "invalid token rejected");
} finally { srv.close(); }
console.log("\nDone: " + passes + " passed, " + fails + " failed");
process.exit(fails ? 1 : 0);
