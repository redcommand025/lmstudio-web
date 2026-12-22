// Helper test: Checkpoints browse with category=video / category=music / query across HF, Civitai, and ModelScope
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { makeLoras } from "../loras.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-ckpt-cat-"));
const seenUrls = { hf: [], civ: [], ms: [] };

const mockServer = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname === "/hf/api/models") {
    seenUrls.hf.push(u.searchParams.toString());
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify([{ id: "Comfy-Org/Wan_2.1_ComfyUI_repackaged", author: "Comfy-Org", downloads: 5000, likes: 120, tags: ["text-to-video"] }]));
  }
  if (u.pathname === "/civ/api/v1/models") {
    seenUrls.civ.push(u.searchParams.toString());
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ items: [{ id: 101, name: "Video Checkpoint", stats: { downloadCount: 1000 }, modelVersions: [{ id: 201, name: "v1", baseModel: "Wan Video", files: [{ name: "wan.safetensors", sizeKB: 1024, primary: true, downloadUrl: "https://civitai.com/api/download/models/201" }] }] }] }));
  }
  if (u.pathname === "/ms/api/v1/dolphin/models" && (req.method === "PUT" || req.method === "POST")) {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seenUrls.ms.push(JSON.parse(body));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ Code: 200, Data: { Model: { TotalCount: 1, Models: [{ Path: "ACE-Step", Name: "ACE-Step-v1-3.5B", DownloadsCount: 800, StarsCount: 50 }] } } }));
    });
    return;
  }
  res.writeHead(404); res.end();
});

await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
const port = mockServer.address().port;
const base = `http://127.0.0.1:${port}`;

try {
  const loras = makeLoras({
    cfg: { loras: { dir: tmp, ckptDir: tmp } },
    save: () => {},
    dir: tmp,
    comfyBase: () => null,
    env: { LMW_HF_BASE: base + "/hf", LMW_CIVITAI_BASE: base + "/civ", LMW_MS_BASE: base + "/ms" },
  });

  // 1. HF video category (no query) -> pipeline_tag=text-to-video
  await loras.browse({ src: "hf", kind: "checkpoint", cat: "video" });
  assert.match(seenUrls.hf[0], /pipeline_tag=text-to-video/);

  // 2. HF music category (no query) -> pipeline_tag=text-to-audio
  await loras.browse({ src: "hf", kind: "checkpoint", cat: "music" });
  assert.match(seenUrls.hf[1], /pipeline_tag=text-to-audio/);

  // 3. HF video category WITH query "Wan" -> omits pipeline_tag so repackaged ComfyUI repos show up
  await loras.browse({ src: "hf", kind: "checkpoint", cat: "video", q: "Wan" });
  assert.doesNotMatch(seenUrls.hf[2], /pipeline_tag=/);
  assert.match(seenUrls.hf[2], /search=Wan/);

  // 4. HF music category WITH query "ACE-Step" -> omits pipeline_tag
  await loras.browse({ src: "hf", kind: "checkpoint", cat: "music", q: "ACE-Step" });
  assert.doesNotMatch(seenUrls.hf[3], /pipeline_tag=/);
  assert.match(seenUrls.hf[3], /search=ACE-Step/);

  // 5. Civitai video/music categories (no query) -> tag=video / tag=audio
  await loras.browse({ src: "civitai", kind: "checkpoint", cat: "video" });
  assert.match(seenUrls.civ[0], /tag=video/);
  await loras.browse({ src: "civitai", kind: "checkpoint", cat: "music" });
  assert.match(seenUrls.civ[1], /tag=audio/);

  // 6. ModelScope music category (no query) -> searches with "audio" and includes plain search
  await loras.browse({ src: "modelscope", kind: "checkpoint", cat: "music" });
  assert.ok(seenUrls.ms.some((b) => b.Name === "audio" && b.Criterion.length === 0));

  console.log("PASS checkpoint browse video/music categories across HF, Civitai, and ModelScope");
} finally {
  mockServer.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
