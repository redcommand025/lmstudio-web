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
  const st = { hits: [], downloads: 0, auth: [], ranges: [], active: 0, maxActive: 0, ctl: { delayMs: null, chunk: 16384, failAfter: 0, failTimes: 0, corrupt: {}, noRange: false, status: 0, statusTimes: 0 } };
  const files = {
    // Civitai model 101 "Pixel Hero" (SDXL), version 1001
    "1001": makeSafetensors({ ss_output_name: "pixelhero", ss_base_model_version: "sdxl_base_v1-0" }, ["lora_te2_text_model.x", "lora_unet_y"], 256 * 1024),
    // Civitai model 102 needs an API key, version 1002
    "1002": makeSafetensors({ "modelspec.architecture": "flux-1-dev/lora" }, ["lora_unet_double_blocks_0_x"], 8192),
    hf: makeSafetensors({ "modelspec.trigger_phrase": "hfstyle" }, ["lora_te_text_model_x"], 8192),
    // Civitai model 103 "Twin Style": v1004 is the newer Pony build, v1003 the SDXL build; same file name in both
    "1003": makeSafetensors({ ss_output_name: "twin_sdxl", ss_base_model_version: "sdxl_base_v1-0" }, ["lora_te2_text_model.x", "lora_unet_y"], 96 * 1024),
    "1004": makeSafetensors({ ss_output_name: "twin_pony" }, ["lora_te2_text_model.x", "lora_unet_z"], 96 * 1024),
    "1005": makeSafetensors({ ss_output_name: "big" }, ["lora_te2_text_model.x", "lora_unet_q"], 384 * 1024),
    hf2a: makeSafetensors({}, ["lora_te_text_model_x"], 4096),
    hf2b: makeSafetensors({}, ["lora_te_text_model_y"], 6144),
  };
  const known = new Map(); // sha256 → by-hash response (tests add their own local files with st.addKnown)
  const base = () => `http://127.0.0.1:${srv.address().port}`;
  const versionFor = (vid) => ({
    "1001": { id: 1001, modelId: 101, name: "v1.0", baseModel: "SDXL 1.0", trainedWords: ["pixel hero, 8bit"], model: { name: "Pixel Hero", type: "LORA", nsfw: false }, description: "<p>Great <b>pixel</b> art &amp; more<script>alert(1)</script></p>",
      images: [{ url: base() + "/img/101.png", type: "image", nsfwLevel: 1 }, { url: base() + "/img/102.png", type: "image", nsfwLevel: 1 }, { url: base() + "/img/103.mp4", type: "video" }], files: [{ id: 5001, name: "pixel_hero.safetensors", sizeKB: files["1001"].length / 1024, primary: true, hashes: { SHA256: sha(files["1001"]).toUpperCase() }, downloadUrl: base() + "/api/download/models/1001" }] },
    "1002": { id: 1002, modelId: 102, name: "v2", baseModel: "Flux.1 D", trainedWords: ["glowfx"], model: { name: "Glow FX", type: "LORA", nsfw: false }, description: "Glow",
      images: [{ url: base() + "/img/102.png", type: "image", nsfwLevel: 1 }], files: [{ id: 5002, name: "glow_fx.safetensors", sizeKB: files["1002"].length / 1024, primary: true, hashes: { SHA256: sha(files["1002"]).toUpperCase() }, downloadUrl: base() + "/api/download/models/1002" }] },
    "1003": { id: 1003, modelId: 103, name: "v1 SDXL", baseModel: "SDXL 1.0", trainedWords: ["twinstyle"], model: { name: "Twin Style", type: "LORA", nsfw: false }, description: "Twin",
      images: [{ url: base() + "/img/103.png", type: "image", nsfwLevel: 1 }], files: [{ id: 5003, name: "twin_style.safetensors", sizeKB: files["1003"].length / 1024, primary: true, hashes: { SHA256: sha(files["1003"]).toUpperCase() }, downloadUrl: base() + "/api/download/models/1003" }] },
    "1004": { id: 1004, modelId: 103, name: "v2 Pony", baseModel: "Pony", trainedWords: ["twinstyle"], model: { name: "Twin Style", type: "LORA", nsfw: false }, description: "Twin",
      images: [{ url: base() + "/img/103.png", type: "image", nsfwLevel: 1 }], files: [{ id: 5004, name: "twin_style.safetensors", sizeKB: files["1004"].length / 1024, primary: true, hashes: { SHA256: sha(files["1004"]).toUpperCase() }, downloadUrl: base() + "/api/download/models/1004" }] },
    "1005": { id: 1005, modelId: 105, name: "v1", baseModel: "SDXL 1.0", trainedWords: ["bigfx"], model: { name: "Big FX", type: "LORA", nsfw: false }, description: "Big",
      images: [{ url: base() + "/img/101.png", type: "image", nsfwLevel: 1 }], files: [{ id: 5005, name: "big_fx.safetensors", sizeKB: files["1005"].length / 1024, primary: true, hashes: { SHA256: sha(files["1005"]).toUpperCase() }, downloadUrl: base() + "/api/download/models/1005" }] },
  })[vid];
  const send = (res, code, body, type = "application/json") => { res.writeHead(code, { "Content-Type": type }); res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    st.hits.push(u.pathname + u.search); st.auth.push(req.headers.authorization || "");
    let m;
    if (u.pathname === "/__state") return send(res, 200, { hits: st.hits, downloads: st.downloads, auth: st.auth, ranges: st.ranges, maxActive: st.maxActive });
    if ((m = u.pathname.match(/^\/api\/v1\/model-versions\/by-hash\/([0-9a-fA-F]+)$/))) {
      const h = m[1].toLowerCase();
      if (known.has(h)) return send(res, 200, known.get(h));
      for (const v of ["1001", "1002"]) if (sha(files[v]) === h) return send(res, 200, versionFor(v));
      return send(res, 404, { error: "Model not found" });
    }
    if ((m = u.pathname.match(/^\/api\/v1\/model-versions\/(\d+)$/))) { const v = versionFor(m[1]); return v ? send(res, 200, v) : send(res, 404, { error: "not found" }); }
    if (u.pathname === "/__browse") return send(res, 200, { q: st.browseQ || [] });
    if (u.pathname === "/__ctl") { try { const c = JSON.parse(u.searchParams.get("set") || "{}"); Object.assign(st.ctl, c); } catch {} return send(res, 200, { ctl: st.ctl }); }
    if ((m = u.pathname.match(/^\/api\/v1\/models\/(\d+)$/))) return send(res, 200, { id: Number(m[1]), name: m[1] === "101" ? "Pixel Hero" : m[1] === "103" ? "Twin Style" : m[1] === "105" ? "Big FX" : "Model " + m[1], tags: ["pixel art", "style", "game"], nsfw: false, description: "<p>Model page: <a href=\"https://civitai.com/user/artist\">artist</a> <a href=\"javascript:alert(1)\">bad</a></p><script>window.x=1</script><p>Second paragraph.</p>", creator: { username: "artist" }, type: "LORA", modelVersions: ({ 101: ["1001"], 102: ["1002"], 103: ["1004", "1003"], 105: ["1005"] }[m[1]] || []).map(versionFor) });
    if (u.pathname === "/api/v1/models") {
      st.browseQ = (st.browseQ || []).concat([u.search]);
      // Sort-audit models: 6 extra LoRAs with distinct downloads / rating / date, served 3 per page (cursor "c1").
      // Load-more audit: 5 pages x 8 LoRAs (cursor p1..p4). Page 3 carries bigger download numbers than the end of page 1 (a real feed does that
      // when popularity moves between requests), descriptions differ in length, and images have different shapes (tall / wide / square).
      if (u.searchParams.get("query") === "loadmore") {
        const pg = (m = /^p(\d)$/.exec(u.searchParams.get("cursor") || "")) ? Number(m[1]) : 0;
        const items = Array.from({ length: 8 }, (_, j) => {
          const n = pg * 8 + j, id = 300 + n, dl = 10000 - n * 100 + (pg === 2 && j % 3 === 0 ? 4000 : 0), shape = ["tall", "wide", "square"][n % 3];
          return { id, name: "Card " + String(n + 1).padStart(2, "0"), type: "LORA", nsfw: false, creator: { username: "tester" }, tags: [], description: "d".repeat(20 + (n % 4) * 60), stats: { downloadCount: dl, thumbsUpCount: 50 + n, rating: 4 }, modelVersions: [{ id: id + 1000, name: "v1", baseModel: "SDXL 1.0", publishedAt: "2026-01-01", images: [{ url: `https://image.civitai.com/t/width=1200/lm-${shape}-${id}.png`, type: "image", nsfwLevel: 1 }], files: [{ id: id + 2000, name: `card${n}.safetensors`, type: "Model", sizeKB: 100, primary: true, hashes: { SHA256: "A".repeat(63) + String(n % 10) } }] }] };
        });
        return send(res, 200, { items, metadata: { nextCursor: pg >= 4 ? null : "p" + (pg + 1) } });
      }
      if (u.searchParams.get("query") === "sorttest") {
        const M = [
          { id: 201, name: "Alpha", dl: 50, likes: 5, rating: 4.1, date: "2026-03-01", base: "SDXL 1.0" }, { id: 202, name: "Bravo", dl: 900, likes: 80, rating: 3.2, date: "2026-01-01", base: "Pony" },
          { id: 203, name: "Charlie", dl: 300, likes: 40, rating: 4.9, date: "2026-05-01", base: "SDXL 1.0" }, { id: 204, name: "Delta", dl: 700, likes: 95, rating: 2.0, date: "2025-06-01", base: "SD 1.5" },
          { id: 205, name: "Echo", dl: 10, likes: 60, rating: 4.5, date: "2026-06-01", base: "Pony" }, { id: 206, name: "Foxtrot", dl: 120, likes: 1, rating: 1.5, date: "2026-02-01", base: "SDXL 1.0" },
        ];
        // Deliberately NOT sorted: the site must put the loaded items in the chosen order itself.
        let list = M.slice();
        // Relevance: the helper sends no `sort`. The mock then answers in its own "relevance" order: Echo, Delta, Alpha | Foxtrot, Charlie, Bravo.
        if (!u.searchParams.has("sort")) list = [M[4], M[3], M[0], M[5], M[2], M[1]];
        if (u.searchParams.get("baseModels")) list = list.filter((x) => x.base === u.searchParams.get("baseModels"));
        const cur = u.searchParams.get("cursor");
        const page = cur === "c1" ? list.slice(3) : list.slice(0, 3);
        return send(res, 200, { items: page.map((x) => ({ id: x.id, name: x.name, type: "LORA", nsfw: false, creator: { username: "tester" }, tags: [], description: "", stats: { downloadCount: x.dl, thumbsUpCount: x.likes, rating: x.rating }, modelVersions: [{ id: x.id + 1000, name: "v1", baseModel: x.base, publishedAt: x.date, files: [] }] })), metadata: { nextCursor: cur === "c1" || list.length <= 3 ? null : "c1" } });
      }
      const items = [101, 102, 103].map((id) => { const v = versionFor(String(id === 103 ? 1004 : id + 900)); return { id, name: v.model.name, type: "LORA", nsfw: false, creator: { username: "tester" }, tags: ["style"], description: v.description, stats: { downloadCount: id * 10, rating: 4.8, ratingCount: 12, thumbsUpCount: 50 }, modelVersions: (id === 103 ? ["1004", "1003"] : [String(id + 900)]).map(versionFor) }; })
        .filter((x) => !u.searchParams.get("query") || x.name.toLowerCase().includes(u.searchParams.get("query").toLowerCase()))
        .filter((x) => !u.searchParams.get("baseModels") || x.modelVersions[0].baseModel === u.searchParams.get("baseModels"));
      return send(res, 200, { items, metadata: { nextCursor: null } });
    }
    if ((m = u.pathname.match(/^\/api\/download\/models\/(\d+)$/))) {
      if (m[1] === "1002" && req.headers.authorization !== "Bearer test-civitai-key-123") return send(res, 401, "<html>login</html>", "text/html");
      res.writeHead(307, { Location: `/cdn/${m[1]}?sig=abc` }); return res.end();
    }
    let hm;
    if ((m = u.pathname.match(/^\/cdn\/(\w+)$/)) || u.pathname === "/someone/hfrepo/resolve/main/style.safetensors" || (hm = u.pathname.match(/^\/someone\/multi\/resolve\/main\/(a|b)\.safetensors$/))) {
      const key = m ? m[1] : hm ? "hf2" + hm[1] : "hf";
      let buf = files[key];
      if (!buf) return send(res, 404, "no");
      const ctl = st.ctl;
      if (ctl.status && ctl.statusTimes > 0) { ctl.statusTimes--; return send(res, ctl.status, "busy", "text/plain"); }
      if (ctl.corrupt[key]) { buf = Buffer.from(buf); buf[buf.length - 1] ^= 0xff; }
      if (req.headers.authorization && m) st.cdnAuth = (st.cdnAuth || 0) + 1;
      st.downloads++;
      if (req.headers.range) st.ranges.push(req.headers.range);
      const delay = ctl.delayMs != null ? ctl.delayMs : opts.slow ? 40 : 0;
      const r = ctl.noRange ? null : /bytes=(\d+)-/.exec(req.headers.range || "");
      const start = r ? Number(r[1]) : 0;
      if (start >= buf.length) { res.writeHead(416); return res.end(); }
      res.writeHead(r ? 206 : 200, { "Content-Type": "application/octet-stream", "Content-Length": buf.length - start, ...(r ? { "Content-Range": `bytes ${start}-${buf.length - 1}/${buf.length}` } : {}) });
      // fail the connection once `failAfter` bytes of THIS response went out (ctl.failTimes responses fail)
      const failAt = ctl.failAfter > 0 && ctl.failTimes > 0 ? start + ctl.failAfter : 0;
      if (failAt) ctl.failTimes--;
      st.active++; st.maxActive = Math.max(st.maxActive, st.active);
      let ended = false; const done = () => { if (!ended) { ended = true; st.active--; } };
      res.on("close", done);
      if (!delay && !failAt) return res.end(buf.subarray(start));
      let o = start; const step = ctl.chunk || 16384;
      const t = setInterval(() => {
        if (res.destroyed) return clearInterval(t);
        let n = Math.min(buf.length, o + step); if (failAt) n = Math.min(n, failAt);
        res.write(buf.subarray(o, n)); o = n;
        if (failAt && o >= failAt && o < buf.length) { clearInterval(t); setTimeout(() => { try { req.socket.destroy(); } catch {} }, 20); return; }
        if (o >= buf.length) { clearInterval(t); res.end(); }
      }, delay || 1);
      return;
    }
    if (u.pathname === "/someone/hfrepo/raw/main/README.md") return send(res, 200, "---\nlicense: mit\n---\n# HF style\n\nA **nice** style. See [docs](https://example.com/d).\n\n![x](a.png)", "text/plain");
    if ((m = u.pathname.match(/^\/img\/(\d+)\.png$/))) return send(res, 200, solidPng(48, 32, [m[1] === "101" ? 200 : 20, 120, 60]), "image/png");
    if (u.pathname === "/api/models" && u.searchParams.get("search") === "sorttest") {
      st.browseQ = (st.browseQ || []).concat([u.search]);
      const M = [{ id: "someone/h-alpha", downloads: 50, likes: 40, lastModified: "2026-03-01" }, { id: "someone/h-bravo", downloads: 900, likes: 3, lastModified: "2026-01-01" }, { id: "someone/h-charlie", downloads: 300, likes: 49, lastModified: "2026-05-01" }, { id: "someone/h-delta", downloads: 700, likes: 2, lastModified: "2026-06-01" }];
      const sort = u.searchParams.get("sort");
      let list = M.slice(); // unsorted on purpose
      if (!u.searchParams.has("sort")) list = [M[2], M[3], M[1], M[0]];   // Relevance: no `sort` sent, the Hub's own order (h-charlie, h-delta | h-bravo, h-alpha)
      const cur = u.searchParams.get("cursor");
      const page = cur === "hc1" ? list.slice(2) : list.slice(0, 2);
      const hdr = { "Content-Type": "application/json" };
      if (cur !== "hc1") hdr.Link = `<${base()}/api/models?cursor=hc1>; rel="next"`;
      res.writeHead(200, hdr); return res.end(JSON.stringify(page.map((x) => ({ id: x.id, author: "someone", downloads: x.downloads, likes: x.likes, lastModified: x.lastModified, tags: ["lora"] }))));
    }
    // 1.7.37 Hugging Face previews: search=hfprev lists repos with different preview sources. cardData is only sent when
    // the request expands it (like the real Hub, where full=true leaves cardData out).
    if (u.pathname === "/api/models" && u.searchParams.get("search") === "hfprev") {
      st.browseQ = (st.browseQ || []).concat([u.search]);
      const cd = u.searchParams.getAll("expand[]").includes("cardData");
      const B = base();
      const R = [
        { id: "prev/thumb", cardData: { thumbnail: "images/my thumb (1).png" }, siblings: [{ rfilename: "l.safetensors" }, { rfilename: "images/my thumb (1).png" }] },
        { id: "prev/widget", cardData: { widget: [{ text: "x", output: { url: B + "/prev/widget/resolve/main/samples/w%201.png" } }, { output: "samples/w2.png" }] }, siblings: [{ rfilename: "l.safetensors" }, { rfilename: "samples/w 1.png" }, { rfilename: "samples/w2.png" }] },
        { id: "prev/sibs", cardData: {}, siblings: [{ rfilename: "logo.png" }, { rfilename: "Workflow/wf.png" }, { rfilename: "l.safetensors" }, { rfilename: "pics/a.png" }, { rfilename: "preview.jpg" }] },
        { id: "prev/none", cardData: {}, siblings: [{ rfilename: "l.safetensors" }, { rfilename: "README.md" }] },
        { id: "prev/readme", cardData: {}, siblings: [{ rfilename: "l.safetensors" }, { rfilename: "README.md" }] },
        { id: "prev/broken", cardData: { thumbnail: "images/missing.png" }, siblings: [{ rfilename: "l.safetensors" }, { rfilename: "images/missing.png" }] },
        { id: "prev/unsafe", cardData: { thumbnail: "javascript:alert(1)//x.png", widget: [{ output: { url: "https://evil.example/x.png" } }, { output: "data:image/png;base64,AAAA.png" }] }, siblings: [{ rfilename: "l.safetensors" }] },
      ];
      return send(res, 200, R.map((x, i) => ({ id: x.id, author: "prev", downloads: 100 - i, likes: 1, tags: ["lora"], siblings: x.siblings, ...(cd ? { cardData: x.cardData } : {}) })));
    }
    if (/^\/api\/models\/prev\//.test(u.pathname)) {
      const id = u.pathname.slice("/api/models/".length);
      const sib = { "prev/thumb": ["l.safetensors", "images/my thumb (1).png"], "prev/readme": ["l.safetensors", "README.md"], "prev/none": ["l.safetensors"] }[id];
      if (!sib) return send(res, 404, { error: "nope" });
      return send(res, 200, { id, cardData: id === "prev/thumb" ? { thumbnail: "images/my thumb (1).png" } : {}, tags: ["lora"], siblings: sib.map((rfilename) => ({ rfilename, ...(rfilename.endsWith(".safetensors") ? { lfs: { size: files.hf.length, sha256: sha(files.hf) } } : {}) })) });
    }
    if (u.pathname === "/prev/readme/raw/main/README.md") return send(res, 200, "---\nlicense: mit\n---\n# Readme pics\n\n<img src=\"https://img.shields.io/badge/x-y-blue.png\">\n\n![sample](docs/readme%20sample.png)\n", "text/plain");
    if (u.pathname === "/prev/thumb/resolve/main/l.safetensors") return send(res, 200, files.hf, "application/octet-stream");
    if ((m = u.pathname.match(/^\/prev\/[\w-]+\/resolve\/main\/(.+)$/))) {
      const f = decodeURIComponent(m[1]);
      st.imgHits = (st.imgHits || []).concat([u.pathname]);
      if (/missing/.test(f) || f.endsWith(".safetensors")) return send(res, 404, "no", "text/plain");
      return send(res, 200, solidPng(1200, 1500, [40, 90, 200]), "image/png");
    }
    if (u.pathname === "/api/models") return send(res, 200, [{ id: "someone/hfrepo", author: "someone", downloads: 77, likes: 5, tags: ["lora", "base_model:stabilityai/stable-diffusion-xl-base-1.0", "base_model:adapter:stabilityai/stable-diffusion-xl-base-1.0"] }, { id: "someone/multi", author: "someone", downloads: 12, likes: 1, tags: ["lora", "base_model:stabilityai/stable-diffusion-xl-base-1.0"] }]);
    if (u.pathname === "/api/models/someone/multi") return send(res, 200, { id: "someone/multi", cardData: { instance_prompt: "multistyle", base_model: "stabilityai/stable-diffusion-xl-base-1.0" }, tags: ["lora", "style"], siblings: [{ rfilename: "a.safetensors", lfs: { size: files.hf2a.length, sha256: sha(files.hf2a) } }, { rfilename: "b.safetensors", lfs: { size: files.hf2b.length, sha256: sha(files.hf2b) } }] });
    if (u.pathname === "/api/models/someone/hfrepo") return send(res, 200, { id: "someone/hfrepo", cardData: { instance_prompt: "hfstyle", base_model: "stabilityai/stable-diffusion-xl-base-1.0" }, tags: ["lora"], siblings: [{ rfilename: "style.safetensors", lfs: { size: files.hf.length, sha256: sha(files.hf) } }, { rfilename: "README.md" }] });
    send(res, 404, { error: "nope" });
  });
  return new Promise((r) => srv.listen(port, "127.0.0.1", () => r({ port: srv.address().port, base: base(), st, files, sha, known, close: () => new Promise((x) => { srv.closeAllConnections?.(); srv.close(x); }) })));
}
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  const m = await startMockCivitai(Number(process.argv[2]) || 8190, { slow: process.argv.includes("--slow") });
  console.log("mock civitai on " + m.base);
}
