// Checkpoints library, browsing, >6 download options, and downloading into models/checkpoints (1.7.40).
// node agent-server/test/checkpoints.mjs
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

// Tiny valid safetensors builder
function makeSafetensors(meta = {}, tensorKeys = ["conditioner.embedders.1.model.weight"]) {
  const hdrObj = { __metadata__: meta };
  let off = 0;
  for (const k of tensorKeys) { hdrObj[k] = { dtype: "F16", shape: [2], data_offsets: [off, off + 4] }; off += 4; }
  const hbuf = Buffer.from(JSON.stringify(hdrObj), "utf8");
  const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(hbuf.length), 0);
  return Buffer.concat([len, hbuf, Buffer.alloc(off, 1)]);
}

// Tiny valid 1x1 PNG
const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cf0000000300015e3528090000000049454e44ae426082", "hex");

const ckptBuf1 = makeSafetensors({ "modelspec.title": "Animagine XL", "modelspec.architecture": "stable-diffusion-xl-v1-base", "modelspec.author": "TestMaker" });
const ckptSha1 = crypto.createHash("sha256").update(ckptBuf1).digest("hex");
const ckptBuf2 = makeSafetensors({ "modelspec.title": "Pony Diffusion V6" }, ["conditioner.embedders.1.x"]);
const ckptSha2 = crypto.createHash("sha256").update(ckptBuf2).digest("hex");
const hfCkptBuf = makeSafetensors({ "modelspec.architecture": "flux" }, ["double_blocks.0.weight"]);
const hfCkptSha = crypto.createHash("sha256").update(hfCkptBuf).digest("hex");

// ---------- safeCheckpointName path traversal checks ----------
ok(LC.safeCheckpointName("model_fp16.safetensors") === "model_fp16.safetensors", "safeCheckpointName accepts .safetensors");
ok(LC.safeCheckpointName("legacy.ckpt") === "legacy.ckpt", "safeCheckpointName accepts .ckpt");
for (const bad of ["../evil.safetensors", "a/b.safetensors", "a\\b.ckpt", ".hidden.safetensors", "bad.exe", "CON.safetensors", ""]) {
  let threw = false;
  try { LC.safeCheckpointName(bad); } catch { threw = true; }
  ok(threw, "safeCheckpointName rejects: " + JSON.stringify(bad));
}

// ---------- Mock Civitai + Hugging Face server ----------
const seenQueries = [];
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  seenQueries.push(u.pathname + u.search);
  const json = (obj, st = 200) => { res.writeHead(st, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };

  // Civitai models browse (returns 10 versions to verify >6 cap removal!)
  if (u.pathname === "/api/v1/models") {
    const types = u.searchParams.get("types");
    const tenVersions = Array.from({ length: 10 }, (_, idx) => ({
      id: 9000 + idx,
      name: `v${idx + 1}.0`,
      baseModel: idx % 2 === 0 ? "SDXL 1.0" : "Pony",
      trainedWords: [],
      images: [{ url: `http://127.0.0.1:${srv.address().port}/img/p.png`, type: "image", nsfwLevel: 1 }],
      files: types === "Checkpoint" && idx === 0 ? [
        { id: 501, name: "animagine_fp16.safetensors", sizeKB: Math.round(ckptBuf1.length / 1024) || 1, primary: true, hashes: { SHA256: ckptSha1.toUpperCase() }, downloadUrl: `http://127.0.0.1:${srv.address().port}/dl/ckpt1` },
        { id: 502, name: "animagine_pruned.safetensors", sizeKB: Math.round(ckptBuf2.length / 1024) || 1, primary: false, hashes: { SHA256: ckptSha2.toUpperCase() }, downloadUrl: `http://127.0.0.1:${srv.address().port}/dl/ckpt2` },
      ] : [
        { id: 600 + idx, name: `model_v${idx + 1}.safetensors`, sizeKB: 100, primary: true, hashes: { SHA256: "a".repeat(63) + String(idx) }, downloadUrl: `http://127.0.0.1:${srv.address().port}/dl/ckpt1` },
      ],
    }));
    return json({
      items: [{
        id: types === "Checkpoint" ? 777 : 888,
        name: types === "Checkpoint" ? "Animagine Checkpoint" : "Ten-Version LoRA",
        creator: { username: "maker" },
        nsfw: false,
        tags: ["anime"],
        stats: { downloadCount: 5000, thumbsUpCount: 400, rating: 4.9, ratingCount: 100 },
        description: "<p>Great model</p>",
        modelVersions: tenVersions,
      }],
      metadata: {},
    });
  }
  if (u.pathname === "/api/v1/models/777") {
    return json({
      id: 777, name: "Animagine Checkpoint", creator: { username: "maker" }, nsfw: false, tags: ["anime"], description: "<p>Great checkpoint</p>",
      modelVersions: [{
        id: 9000, name: "v1.0", baseModel: "SDXL 1.0", trainedWords: [],
        images: [{ url: `http://127.0.0.1:${srv.address().port}/img/p.png`, type: "image", nsfwLevel: 1 }],
        files: [
          { id: 501, name: "animagine_fp16.safetensors", sizeKB: ckptBuf1.length / 1024, primary: true, hashes: { SHA256: ckptSha1.toUpperCase() }, downloadUrl: `http://127.0.0.1:${srv.address().port}/dl/ckpt1` },
          { id: 502, name: "animagine_pruned.safetensors", sizeKB: ckptBuf2.length / 1024, primary: false, hashes: { SHA256: ckptSha2.toUpperCase() }, downloadUrl: `http://127.0.0.1:${srv.address().port}/dl/ckpt2` },
        ],
      }],
    });
  }

  // HF browse checkpoints
  if (u.pathname === "/api/models") {
    return json([
      { id: "org/flux-ckpt", author: "org", downloads: 12000, likes: 300, tags: ["text-to-image", "base_model:flux"], cardData: { thumbnail: "preview.png" }, siblings: [{ rfilename: "preview.png" }, { rfilename: "flux-fp16.safetensors" }] },
      { id: "org/some-lora", author: "org", downloads: 9000, likes: 100, tags: ["text-to-image", "lora"], siblings: [{ rfilename: "l.safetensors" }] },
    ]);
  }
  // HF repo with 10 checkpoint files + 2 component files
  if (u.pathname === "/api/models/org/flux-ckpt") {
    const tenFiles = Array.from({ length: 10 }, (_, idx) => ({
      rfilename: idx === 0 ? "flux-fp16.safetensors" : `variant_${idx}.safetensors`,
      size: hfCkptBuf.length,
      lfs: { size: hfCkptBuf.length, sha256: idx === 0 ? hfCkptSha : "b".repeat(63) + String(idx) },
    }));
    return json({
      id: "org/flux-ckpt",
      tags: ["text-to-image"],
      cardData: { base_model: "flux", thumbnail: "preview.png" },
      siblings: [
        ...tenFiles,
        { rfilename: "text_encoder/model.safetensors", size: 500 },
        { rfilename: "vae/diffusion_pytorch_model.safetensors", size: 500 },
        { rfilename: "preview.png", size: PNG.length },
      ],
    });
  }
  if (u.pathname === "/org/flux-ckpt/raw/main/README.md") {
    res.writeHead(200, { "Content-Type": "text/plain" }); return res.end("# Flux Checkpoint\nAwesome model.");
  }
  if (u.pathname === "/org/flux-ckpt/resolve/main/preview.png" || u.pathname === "/img/p.png") {
    res.writeHead(200, { "Content-Type": "image/png" }); return res.end(PNG);
  }
  if (u.pathname === "/dl/ckpt1") {
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": ckptBuf1.length }); return res.end(ckptBuf1);
  }
  if (u.pathname === "/dl/ckpt2") {
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": ckptBuf2.length }); return res.end(ckptBuf2);
  }
  if (u.pathname === "/org/flux-ckpt/resolve/main/flux-fp16.safetensors") {
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": hfCkptBuf.length }); return res.end(hfCkptBuf);
  }
  if (u.pathname === "/dl/slow") {
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": 500000 });
    res.write(Buffer.alloc(1000, 1));
    const t = setTimeout(() => { try { res.end(); } catch {} }, 10000);
    req.on("close", () => clearTimeout(t));
    return;
  }
  res.writeHead(404); res.end("not found");
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const port = srv.address().port;
const base = `http://127.0.0.1:${port}`;

try {
  const home = tmp("lmw-ckpt-");
  const modelsDir = path.join(home, "models");
  const ldir = path.join(modelsDir, "loras");
  const cdir = path.join(modelsDir, "checkpoints");
  fs.mkdirSync(ldir, { recursive: true });
  fs.mkdirSync(cdir, { recursive: true });

  // Seed 2 installed checkpoints (one with sidecar preview)
  fs.writeFileSync(path.join(cdir, "existing_sdxl.safetensors"), ckptBuf1);
  fs.writeFileSync(path.join(cdir, "existing_sdxl.preview.png"), PNG);
  fs.writeFileSync(path.join(cdir, "flux_local.safetensors"), hfCkptBuf);

  let changes = 0;
  const L = makeLoras({
    cfg: { loras: { dir: ldir } },
    save: () => {},
    dir: home,
    env: { LMW_CIVITAI_BASE: base, LMW_HF_BASE: base, LMW_LORA_TEST_HOSTS: `127.0.0.1:${port}` },
    log: { info() {}, warn() {} },
  });
  L.onChange(() => { changes++; });

  // 1. Listing installed checkpoints
  const listed = await L.listCkpts();
  ok(listed.ok && listed.dir === cdir, "auto-detected sibling models/checkpoints directory");
  ok(listed.items.length === 2, "listed 2 installed checkpoints");
  const ex = listed.items.find((x) => x.name === "existing_sdxl");
  const fl = listed.items.find((x) => x.name === "flux_local");
  ok(ex && ex.base === "SDXL" && ex.preview === true && ex.size === ckptBuf1.length, "detected SDXL base model, size, and sidecar preview");
  ok(fl && fl.base === "Flux" && fl.preview === false, "detected Flux base model from safetensors keys");

  // 2. Rename & delete installed checkpoint (including moving sidecar preview)
  const ren = await L.renameCkpt(ex.id, "renamed_sdxl", ex.file);
  ok(ren.ok && ren.file === "renamed_sdxl.safetensors", "renamed checkpoint in place");
  ok(fs.existsSync(path.join(cdir, "renamed_sdxl.safetensors")) && fs.existsSync(path.join(cdir, "renamed_sdxl.preview.png")), "moved checkpoint and sidecar preview");
  let badRen = false;
  try { await L.renameCkpt(ren.item.id, "../escape", ren.file); } catch { badRen = true; }
  ok(badRen, "renameCkpt rejects path traversal");
  const del = await L.removeCkpt(fl.id, "", fl.file);
  ok(del.ok && !fs.existsSync(path.join(cdir, "flux_local.safetensors")), "deleted checkpoint from checkpoints folder");

  // 3. Browse LoRAs & Checkpoints: verify >6 versions (10 versions!) with NO 6-item cap
  const bLora = await L.browse({ src: "civitai", q: "test" });
  ok(bLora.items[0]?.versions?.length === 10, "Civitai Browse LoRA returns all 10 versions (>6 cap removed!)");

  const bCkpt = await L.browse({ src: "civitai", kind: "checkpoint", q: "animagine" });
  ok(seenQueries.some((q) => q.includes("types=Checkpoint")), "Civitai checkpoint browse sends types=Checkpoint");
  ok(bCkpt.items[0]?.kind === "checkpoint" && bCkpt.items[0]?.versions?.length === 10, "Civitai Browse Checkpoints returns all 10 versions");
  ok(bCkpt.items[0].versions[0].files.length === 2, "Civitai checkpoint version exposes multiple files (fp16 + pruned)");

  const bHf = await L.browse({ src: "hf", kind: "checkpoint", q: "flux" });
  ok(seenQueries.some((q) => q.includes("pipeline_tag=text-to-image")), "HF checkpoint browse uses pipeline_tag=text-to-image");
  ok(bHf.items.length === 1 && bHf.items[0].id === "org/flux-ckpt", "HF checkpoint browse filters out LoRA-tagged repos");

  const rHf = await L.hfRepo("org/flux-ckpt", { kind: "checkpoint" });
  ok(rHf.files.length === 10, "HF checkpoint repo returns all 10 checkpoint files (>6) and skips text_encoder/vae components");

  // 4. Download Civitai checkpoint (specific fileId 502 = pruned) into models/checkpoints (NOT models/loras!)
  const g1 = await L.get({ src: "civitai", kind: "checkpoint", id: "777", versionId: "9000", fileId: "502" });
  ok(g1.ok && g1.job && g1.job.kind === "checkpoint", "Civitai checkpoint download queued with kind=checkpoint");
  const done1 = await until(() => L._jobs.get(g1.job.id)?.state === "done", 8000);
  ok(done1, "Civitai checkpoint download finished");
  ok(fs.existsSync(path.join(cdir, "animagine_pruned.safetensors")), "checkpoint saved into models/checkpoints");
  ok(!fs.existsSync(path.join(ldir, "animagine_pruned.safetensors")), "checkpoint NOT saved into models/loras");
  const after1 = await L.listCkpts();
  const dlItem1 = after1.items.find((x) => x.file === "animagine_pruned.safetensors");
  ok(dlItem1 && dlItem1.preview === true && dlItem1.base === "SDXL", "downloaded Civitai checkpoint registered with preview and metadata");

  // 5. Download HF checkpoint into models/checkpoints
  const g2 = await L.get({ src: "hf", kind: "checkpoint", id: "org/flux-ckpt", hfFile: "flux-fp16.safetensors" });
  ok(g2.ok && g2.job && g2.job.kind === "checkpoint", "HF checkpoint download queued");
  const done2 = await until(() => L._jobs.get(g2.job.id)?.state === "done", 8000);
  ok(done2, "HF checkpoint download finished");
  ok(fs.existsSync(path.join(cdir, "flux-fp16.safetensors")), "HF checkpoint saved into models/checkpoints");
  ok(!fs.existsSync(path.join(ldir, "flux-fp16.safetensors")), "HF checkpoint NOT saved into models/loras");
  ok(changes >= 2, "onChange emitted after checkpoint downloads to refresh ComfyUI");

  // 6. Cancel/discard an in-flight checkpoint download
  const g3 = await L.download({ src: "civitai", kind: "checkpoint", url: `${base}/dl/slow`, fileName: "cancel_me.safetensors", size: 500000 });
  ok(g3.ok && g3.job, "slow checkpoint download started");
  await sleep(120);
  L.jobAction(g3.job.id, "discard");
  ok(!L._jobs.has(g3.job.id), "cancelled/discarded checkpoint download removed");
  ok(!fs.existsSync(path.join(cdir, "cancel_me.safetensors")), "discarded checkpoint not left in checkpoints folder");
} finally {
  srv.close();
}

console.log(`
Done: ${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
