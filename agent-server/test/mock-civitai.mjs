// Mock Civitai + Hugging Face for the LoRA tests: by-hash lookups, model search, model details, downloads with a
// redirect to a "CDN" path, Range resume, an API-key-only file, and preview images.
// node agent-server/test/mock-civitai.mjs [port]
import http from "node:http";
import crypto from "node:crypto";
import { solidPng } from "./mock-comfy.mjs";

// A small but valid .safetensors file: 8-byte header length, JSON header, zero tensor bytes.
export function makeSafetensors(meta = {}, keys = ["lora_unet_down_blocks_0.lora_down.weight"], payload = 4096) {
  const hdr = { __metadata__: meta };
  let off = 0;
  for (const k of keys) { hdr[k] = { dtype: "F16", shape: [payload / keys.length / 2], data_offsets: [off, off + payload / keys.length] }; off += payload / keys.length; }
  let j = Buffer.from(JSON.stringify(hdr));
  const pad = (8 - (j.length % 8)) % 8; j = Buffer.concat([j, Buffer.alloc(pad, 0x20)]);
  const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(j.length));
  const body = Buffer.alloc(off); for (let i = 0; i < body.length; i++) body[i] = (i * 31) & 0xff;
  return Buffer.concat([len, j, body]);
}
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

export function startMockCivitai(port = 0, opts = {}) {
  const st = { hits: [], downloads: 0, auth: [] };
  const files = {
    // Civitai model 101 "Pixel Hero" (SDXL), version 1001
    "1001": makeSafetensors({ ss_output_name: "pixelhero", ss_base_model_version: "sdxl_base_v1-0" }, ["lora_te2_text_model.x", "lora_unet_y"], 256 * 1024),
    // Civitai model 102 needs an API key, version 1002
    "1002": makeSafetensors({ "modelspec.architecture": "flux-1-dev/lora" }, ["lora_unet_double_blocks_0_x"], 8192),
    hf: makeSafetensors({ "modelspec.trigger_phrase": "hfstyle" }, ["lora_te_text_model_x"], 8192),
  };
  const known = new Map(); // sha256 → by-hash response (tests add their own local files with st.addKnown)
  const base = () => `http://127.0.0.1:${srv.address().port}`;
  const versionFor = (vid) => ({
    "1001": { id: 1001, modelId: 101, name: "v1.0", baseModel: "SDXL 1.0", trainedWords: ["pixel hero, 8bit"], model: { name: "Pixel Hero", type: "LORA", nsfw: false }, description: "<p>Great <b>pixel</b> art &amp; more<script>alert(1)</script></p>",
      images: [{ url: base() + "/img/101.png", type: "image", nsfwLevel: 1 }, { url: base() + "/img/102.png", type: "image", nsfwLevel: 1 }, { url: base() + "/img/103.mp4", type: "video" }], files: [{ id: 5001, name: "pixel_hero.safetensors", sizeKB: files["1001"].length / 1024, primary: true, hashes: { SHA256: sha(files["1001"]).toUpperCase() }, downloadUrl: base() + "/api/download/models/1001" }] },
    "1002": { id: 1002, modelId: 102, name: "v2", baseModel: "Flux.1 D", trainedWords: ["glowfx"], model: { name: "Glow FX", type: "LORA", nsfw: false }, description: "Glow",
      images: [{ url: base() + "/img/102.png", type: "image", nsfwLevel: 1 }], files: [{ id: 5002, name: "glow_fx.safetensors", sizeKB: files["1002"].length / 1024, primary: true, hashes: { SHA256: sha(files["1002"]).toUpperCase() }, downloadUrl: base() + "/api/download/models/1002" }] },
  })[vid];
  const send = (res, code, body, type = "application/json") => { res.writeHead(code, { "Content-Type": type }); res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    st.hits.push(u.pathname + u.search); st.auth.push(req.headers.authorization || "");
    let m;
    if (u.pathname === "/__state") return send(res, 200, { hits: st.hits, downloads: st.downloads, auth: st.auth });
    if ((m = u.pathname.match(/^\/api\/v1\/model-versions\/by-hash\/([0-9a-fA-F]+)$/))) {
      const h = m[1].toLowerCase();
      if (known.has(h)) return send(res, 200, known.get(h));
      for (const v of ["1001", "1002"]) if (sha(files[v]) === h) return send(res, 200, versionFor(v));
      return send(res, 404, { error: "Model not found" });
    }
    if ((m = u.pathname.match(/^\/api\/v1\/models\/(\d+)$/))) return send(res, 200, { id: Number(m[1]), name: m[1] === "101" ? "Pixel Hero" : "Model " + m[1], tags: ["pixel art", "style", "game"], nsfw: false, description: "<p>Model page: <a href=\"https://civitai.com/user/artist\">artist</a> <a href=\"javascript:alert(1)\">bad</a></p><script>window.x=1</script><p>Second paragraph.</p>", creator: { username: "artist" } });
    if (u.pathname === "/api/v1/models") {
      const items = [101, 102].map((id) => { const v = versionFor(String(id + 900)); return { id, name: v.model.name, type: "LORA", nsfw: false, creator: { username: "tester" }, tags: ["style"], description: v.description, stats: { downloadCount: id * 10, rating: 4.8, ratingCount: 12, thumbsUpCount: 50 }, modelVersions: [v] }; })
        .filter((x) => !u.searchParams.get("query") || x.name.toLowerCase().includes(u.searchParams.get("query").toLowerCase()))
        .filter((x) => !u.searchParams.get("baseModels") || x.modelVersions[0].baseModel === u.searchParams.get("baseModels"));
      return send(res, 200, { items, metadata: { nextCursor: null } });
    }
    if ((m = u.pathname.match(/^\/api\/download\/models\/(\d+)$/))) {
      if (m[1] === "1002" && req.headers.authorization !== "Bearer test-civitai-key-123") return send(res, 401, "<html>login</html>", "text/html");
      res.writeHead(307, { Location: `/cdn/${m[1]}?sig=abc` }); return res.end();
    }
    if ((m = u.pathname.match(/^\/cdn\/(\w+)$/)) || u.pathname === "/someone/hfrepo/resolve/main/style.safetensors") {
      const buf = m ? files[m[1]] : files.hf;
      if (!buf) return send(res, 404, "no");
      if (req.headers.authorization && m) st.cdnAuth = (st.cdnAuth || 0) + 1;
      st.downloads++;
      const delay = opts.slow ? 40 : 0;
      const r = /bytes=(\d+)-/.exec(req.headers.range || "");
      const start = r ? Number(r[1]) : 0;
      if (start >= buf.length) { res.writeHead(416); return res.end(); }
      res.writeHead(r ? 206 : 200, { "Content-Type": "application/octet-stream", "Content-Length": buf.length - start, ...(r ? { "Content-Range": `bytes ${start}-${buf.length - 1}/${buf.length}` } : {}) });
      if (!delay) return res.end(buf.subarray(start));
      let o = start; const t = setInterval(() => { if (res.destroyed) return clearInterval(t); const n = Math.min(buf.length, o + 16384); res.write(buf.subarray(o, n)); o = n; if (o >= buf.length) { clearInterval(t); res.end(); } }, delay);
      return;
    }
    if (u.pathname === "/someone/hfrepo/raw/main/README.md") return send(res, 200, "---\nlicense: mit\n---\n# HF style\n\nA **nice** style. See [docs](https://example.com/d).\n\n![x](a.png)", "text/plain");
    if ((m = u.pathname.match(/^\/img\/(\d+)\.png$/))) return send(res, 200, solidPng(48, 32, [m[1] === "101" ? 200 : 20, 120, 60]), "image/png");
    if (u.pathname === "/api/models") return send(res, 200, [{ id: "someone/hfrepo", author: "someone", downloads: 77, likes: 5, tags: ["lora", "base_model:stabilityai/stable-diffusion-xl-base-1.0", "base_model:adapter:stabilityai/stable-diffusion-xl-base-1.0"] }]);
    if (u.pathname === "/api/models/someone/hfrepo") return send(res, 200, { id: "someone/hfrepo", cardData: { instance_prompt: "hfstyle", base_model: "stabilityai/stable-diffusion-xl-base-1.0" }, tags: ["lora"], siblings: [{ rfilename: "style.safetensors", lfs: { size: files.hf.length, sha256: sha(files.hf) } }, { rfilename: "README.md" }] });
    send(res, 404, { error: "nope" });
  });
  return new Promise((r) => srv.listen(port, "127.0.0.1", () => r({ port: srv.address().port, base: base(), st, files, sha, known, close: () => new Promise((x) => { srv.closeAllConnections?.(); srv.close(x); }) })));
}
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  const m = await startMockCivitai(Number(process.argv[2]) || 8190, { slow: process.argv.includes("--slow") });
  console.log("mock civitai on " + m.base);
}
