// Tests for 1.7.38 Create LoRA image sources: Gelbooru, DeviantArt RSS, and Local folder import.
// Verifies banned-tag & photography/real-people rejection, 256px hard floor, sidecar .txt captions,
// read-only source folder, and on-disk encryption (no plaintext images/captions/paths).
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { makeLoraCreate } from "../loracreate.js";
import * as D from "../dataset-core.js";

const ok = (c, m) => { assert.ok(c, m); console.log("ok:", m); };

// Minimal valid solid-color PNG generator (no external deps)
function makePng(w, h, rgb = [40, 120, 200]) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); crcTable[n] = c >>> 0; }
  const crc32 = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const t = Buffer.from(type, "ascii"), len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([t, data]), crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const rowLen = 1 + w * 3;
  const raw = Buffer.alloc(rowLen * h);
  for (let y = 0; y < h; y++) {
    const off = y * rowLen; raw[off] = 0;
    for (let x = 0; x < w; x++) { raw[off + 1 + x * 3] = (rgb[0] + x) & 255; raw[off + 2 + x * 3] = (rgb[1] + y) & 255; raw[off + 3 + x * 3] = rgb[2]; }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

const PNG_640 = makePng(640, 640, [60, 140, 220]);
const PNG_640_B = makePng(640, 640, [200, 90, 50]);
const PNG_300 = makePng(300, 300, [90, 180, 70]);
const PNG_200 = makePng(200, 200, [180, 40, 40]);

// Mock HTTP server for Gelbooru + DeviantArt
const imgHits = [];
const mockSrv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const base = `http://127.0.0.1:${mockSrv.address().port}`;
  if (u.pathname.startsWith("/img/")) {
    imgHits.push(u.pathname);
    const map = { "/img/640a.png": PNG_640, "/img/640b.png": PNG_640_B, "/img/300.png": PNG_300, "/img/200.png": PNG_200 };
    const b = map[u.pathname];
    if (!b) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": "image/png", "Content-Length": b.length });
    return res.end(b);
  }
  // Gelbooru autocomplete2
  if (u.pathname === "/gel/index.php" && u.searchParams.get("page") === "autocomplete2") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify([
      { type: "tag", label: "dragon_knight", value: "dragon_knight", post_count: "1200", category: "tag" },
      { type: "tag", label: "loli_dragon", value: "loli_dragon", post_count: "9999", category: "tag" },
    ]));
  }
  // Gelbooru tag types
  if (u.pathname === "/gel/index.php" && u.searchParams.get("s") === "tag") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ tag: [{ name: "fantasy_armor", type: 0 }, { name: "cool_artist", type: 1 }] }));
  }
  // Gelbooru post search
  if (u.pathname === "/gel/index.php" && u.searchParams.get("s") === "post") {
    if (!u.searchParams.get("api_key") || !u.searchParams.get("user_id")) { res.writeHead(401); return res.end("Unauthorized"); }
    const pid = Number(u.searchParams.get("pid") || 0);
    if (pid > 0) { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ "@attributes": { limit: 100, offset: 100, count: 0 } })); }
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      "@attributes": { limit: 100, offset: 0, count: 5 },
      post: [
        { id: 101, md5: "aaa111", tags: "dragon_knight fantasy_armor cool_artist", width: 640, height: 640, score: 50, file_url: `${base}/img/640a.png`, status: "active" },
        { id: 102, md5: "bbb222", tags: "dragon_knight loli", width: 640, height: 640, score: 99, file_url: `${base}/img/640b.png`, status: "active" },
        { id: 103, md5: "ccc333", tags: "dragon_knight real_person", width: 640, height: 640, score: 99, file_url: `${base}/img/640b.png`, status: "active" },
        { id: 104, md5: "ddd444", tags: "dragon_knight small_art", width: 300, height: 300, score: 20, file_url: `${base}/img/300.png`, status: "active" },
        { id: 105, md5: "eee555", tags: "dragon_knight tiny_thumb", width: 200, height: 200, score: 20, file_url: `${base}/img/200.png`, status: "active" },
      ]
    }));
  }
  // DeviantArt RSS
  if (u.pathname === "/da/rss.xml") {
    const offset = Number(u.searchParams.get("offset") || 0);
    if (offset > 0) {
      res.writeHead(200, { "Content-Type": "text/xml" });
      return res.end(`<?xml version="1.0" encoding="utf-8"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>DA</title></channel></rss>`);
    }
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
  <title>DeviantArt: dragon</title>
  <item>
    <title>Emerald Dragon Castle</title>
    <link>https://www.deviantart.com/art1/art/emerald-dragon-castle-9001</link>
    <media:title type="plain">Emerald Dragon Castle</media:title>
    <media:keywords>dragon, castle, fantasy_art, digital_painting</media:keywords>
    <media:category label="Digital Art / Fantasy">digitalart/paintings/fantasy</media:category>
    <media:description type="html">&lt;p&gt;Painted in Krita.&lt;/p&gt;</media:description>
    <media:content url="${base}/img/640a.png" width="640" height="640" medium="image"/>
  </item>
  <item>
    <title>Sunset Walk</title>
    <link>https://www.deviantart.com/art2/art/sunset-walk-9002</link>
    <media:title type="plain">Sunset Walk</media:title>
    <media:keywords>dragon, sunset</media:keywords>
    <media:category label="Photography / People">photography/people/portraits</media:category>
    <media:description type="html">&lt;p&gt;Nice evening.&lt;/p&gt;</media:description>
    <media:content url="${base}/img/640b.png" width="640" height="640" medium="image"/>
  </item>
  <item>
    <title>Dragon Cosplay Photoshoot</title>
    <link>https://www.deviantart.com/art3/art/dragon-cosplay-9003</link>
    <media:title type="plain">Dragon Cosplay Photoshoot</media:title>
    <media:keywords>dragon, costume</media:keywords>
    <media:category label="Digital Art">digitalart</media:category>
    <media:description type="html">&lt;p&gt;Shot on Canon EOS 50mm lens.&lt;/p&gt;</media:description>
    <media:content url="${base}/img/640b.png" width="640" height="640" medium="image"/>
  </item>
  <item>
    <title>Young Girl With Dragon</title>
    <link>https://www.deviantart.com/art4/art/young-girl-dragon-9004</link>
    <media:title type="plain">Young Girl With Dragon</media:title>
    <media:keywords>dragon, sketch</media:keywords>
    <media:category label="Digital Art">digitalart</media:category>
    <media:description type="html">&lt;p&gt;Elementary school student character.&lt;/p&gt;</media:description>
    <media:content url="${base}/img/640b.png" width="640" height="640" medium="image"/>
  </item>
  <item>
    <title>Tiny Dragon Icon</title>
    <link>https://www.deviantart.com/art5/art/tiny-dragon-9005</link>
    <media:title type="plain">Tiny Dragon Icon</media:title>
    <media:keywords>dragon, icon</media:keywords>
    <media:category label="Digital Art">digitalart</media:category>
    <media:description type="html">&lt;p&gt;Small icon.&lt;/p&gt;</media:description>
    <media:content url="${base}/img/200.png" width="200" height="200" medium="image"/>
  </item>
</channel></rss>`;
    res.writeHead(200, { "Content-Type": "text/xml" });
    return res.end(xml);
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
const mPort = mockSrv.address().port;
const mHost = `127.0.0.1:${mPort}`;

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "lmw-lcsources-"));
const dsDir = path.join(tmpRoot, "helper");
const localSrcDir = path.join(tmpRoot, "my-dataset");
const localSubDir = path.join(localSrcDir, "extra");
await fsp.mkdir(localSubDir, { recursive: true });

// Populate local source folder:
// 1. good.png (640x640) + good.txt sidecar caption
// 2. nosidecar.png (640x640, different pixels)
// 3. small300.png (300x300 -> opt-in small extra, rej: true)
// 4. tiny200.png (200x200 -> under 256px floor, skipped)
// 5. banned.png (640x640) + banned.txt ("real person smiling" -> rejected by locked banned list!)
// 6. extra/sub.png (640x640) + extra/sub.txt (only imported when localRecursive: true)
await fsp.writeFile(path.join(localSrcDir, "good.png"), PNG_640);
await fsp.writeFile(path.join(localSrcDir, "good.txt"), "mystyle, glowing crystal cavern, blue lighting\n");
await fsp.writeFile(path.join(localSrcDir, "nosidecar.png"), PNG_640_B);
await fsp.writeFile(path.join(localSrcDir, "small300.png"), PNG_300);
await fsp.writeFile(path.join(localSrcDir, "tiny200.png"), PNG_200);
await fsp.writeFile(path.join(localSrcDir, "banned.png"), makePng(640, 640, [11, 22, 33]));
await fsp.writeFile(path.join(localSrcDir, "banned.txt"), "a real person standing outside");
await fsp.writeFile(path.join(localSubDir, "sub.png"), makePng(640, 640, [77, 88, 99]));
await fsp.writeFile(path.join(localSubDir, "sub.txt"), "mystyle, hidden temple");

const cfg = {};
const lc = makeLoraCreate({
  cfg,
  save: () => {},
  dir: dsDir,
  vault: { active: () => false, needsSession: () => false },
  loras: { ckptFiles: async () => [{ name: "sdxl.safetensors", size: 1 }], ckptBase: async () => ({ base: "SDXL" }) },
  log: { info: () => {}, warn: () => {} },
  env: {
    ...process.env,
    LMW_HOME: tmpRoot,
    LMW_GELBOORU_BASE: `http://${mHost}/gel`,
    LMW_DEVIANTART_BASE: `http://${mHost}/da`,
    LMW_BOORU_TEST_HOSTS: mHost,
    LMW_BOORU_GAP_MS: "0",
  },
});

const send = (res, code, body, hdr = {}) => { const b = Buffer.from(JSON.stringify(body)); res.writeHead(code, { "Content-Type": "application/json", "Content-Length": b.length, ...hdr }); res.end(b); };
const readJson = (req) => new Promise((r, j) => { const c = []; req.on("data", (x) => c.push(x)); req.on("end", () => { try { r(JSON.parse(Buffer.concat(c).toString("utf8") || "{}")); } catch (e) { j(e); } }); });
const apiSrv = http.createServer((req, res) => lc.route(req, res, new URL(req.url, "http://127.0.0.1"), { send, readJson, cors: {} }));
await new Promise((r) => apiSrv.listen(0, "127.0.0.1", r));
const aPort = apiSrv.address().port;
const api = async (p, body) => {
  const r = await fetch(`http://127.0.0.1:${aPort}/api/loras/create${p}`, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {});
  return { status: r.status, j: await r.json() };
};
async function waitDone(id) {
  for (let i = 0; i < 200; i++) {
    const r = await api(`/jobs/${id}`);
    if (!["gathering", "queued"].includes(r.j.job.state)) return r.j.job;
    await new Promise((x) => setTimeout(x, 25));
  }
  throw new Error("job timed out");
}

try {
  // ---- 1. Gelbooru tests ----
  const noKey = await api("/jobs", { tags: "dragon_knight", sources: ["gelbooru"], base: "SDXL", size: 512 });
  ok(noKey.status === 400 && noKey.j.fix === "gelbooru", "Gelbooru without API key returns 400 with fix:'gelbooru'");

  const saveGel = await api("/sites", { gelbooru: { key: "SECRET_GEL_KEY_999", user: "7654321" } });
  ok(saveGel.status === 200 && saveGel.j.gelbooru === true, "POST /sites saves Gelbooru key");
  const st0 = await api("/");
  ok(st0.j.sites.gelbooru === true && !JSON.stringify(st0.j).includes("SECRET_GEL_KEY_999"), "GET / reports gelbooru:true without leaking key");

  const ac = await api("/autocomplete?q=dragon&site=gelbooru");
  ok(ac.status === 200 && ac.j.suggestions.some((x) => x.tag === "dragon_knight") && !ac.j.suggestions.some((x) => x.tag === "loli_dragon"), "Gelbooru autocomplete returns clean tags and strips banned suggestions");

  imgHits.length = 0;
  const gelJob = await api("/jobs", { tags: "dragon_knight", trigger: "draknight", sources: ["gelbooru"], base: "SDXL", size: 512, count: 10 });
  ok(gelJob.status === 200, "Gelbooru job created");
  const gelDone = await waitDone(gelJob.j.job.id);
  ok(gelDone.state === "review", "Gelbooru job finishes in review");
  ok(gelDone.counts.banned === 2, `Gelbooru rejected 2 banned posts (got ${gelDone.counts.banned})`);
  ok(gelDone.counts.small === 1, `Gelbooru skipped 1 under-256px post (got ${gelDone.counts.small})`);
  ok(!imgHits.includes("/img/640b.png") && !imgHits.includes("/img/200.png"), "Gelbooru never downloaded banned or <256px images");
  const gelItems = (await api(`/jobs/${gelDone.id}/items`)).j.items;
  ok(gelItems.length === 2 && gelItems.filter((x) => !x.small).length === 1 && gelItems.filter((x) => x.small && x.rej).length === 1, "Gelbooru kept 1 full-size + 1 opt-in small (rej:true) item");
  ok(gelItems[0].src === "g" && gelItems[0].caption.startsWith("draknight"), "Gelbooru item has src:'g' and trigger caption");

  // ---- 2. DeviantArt RSS tests ----
  imgHits.length = 0;
  const daJob = await api("/jobs", { tags: "dragon", trigger: "emdragon", sources: ["deviantart"], base: "SDXL", size: 512, count: 10 });
  ok(daJob.status === 200, "DeviantArt job created without needing an API key");
  const daDone = await waitDone(daJob.j.job.id);
  ok(daDone.state === "review", "DeviantArt job finishes in review");
  ok(daDone.counts.banned === 3, `DeviantArt rejected 3 unsafe/photo/cosplay/minor items (got ${daDone.counts.banned})`);
  ok(daDone.counts.small === 1, `DeviantArt skipped 1 under-256px item (got ${daDone.counts.small})`);
  ok(!imgHits.includes("/img/640b.png") && !imgHits.includes("/img/200.png"), "DeviantArt never downloaded photo/cosplay/banned/<256px images");
  const daItems = (await api(`/jobs/${daDone.id}/items`)).j.items;
  ok(daItems.length === 1 && daItems[0].src === "d" && daItems[0].caption.startsWith("emdragon"), "DeviantArt kept only the safe digital art item with src:'d' and trigger caption");

  // ---- 3. Local folder import tests ----
  const badRel = await api("/jobs", { sources: ["local"], localDir: "../relative", base: "SDXL", size: 512 });
  ok(badRel.status === 400, "Local folder rejects relative paths");
  const badMiss = await api("/jobs", { sources: ["local"], localDir: path.join(tmpRoot, "nope"), base: "SDXL", size: 512 });
  ok(badMiss.status === 400, "Local folder rejects non-existent paths");

  const br = await api(`/local/browse?path=${encodeURIComponent(localSrcDir)}`);
  ok(br.status === 200 && br.j.imageCount === 5 && br.j.dirs.some((d) => d.name === "extra"), "GET /local/browse lists subfolders and image count");

  const locJob = await api("/jobs", { sources: ["local"], localDir: localSrcDir, localRecursive: true, trigger: "mystyle", base: "SDXL", size: 512, count: 20 });
  ok(locJob.status === 200, "Local folder-only job created without requiring tags");
  const locDone = await waitDone(locJob.j.job.id);
  ok(locDone.state === "review", "Local folder job finishes in review");
  ok(locDone.counts.banned === 1, `Local folder rejected 1 image with banned sidecar caption (got ${locDone.counts.banned})`);
  ok(locDone.counts.small === 1, `Local folder skipped 1 under-256px image (got ${locDone.counts.small})`);
  const locItems = (await api(`/jobs/${locDone.id}/items`)).j.items;
  ok(locItems.length === 4, `Local folder kept 3 full-size (incl. subfolder) + 1 small extra (got ${locItems.length})`);
  ok(locItems.every((x) => x.src === "l"), "Local items all have src:'l'");
  ok(locItems.some((x) => x.caption === "mystyle, glowing crystal cavern, blue lighting"), "Sidecar .txt caption preserved verbatim");
  ok(locItems.some((x) => x.caption === "mystyle, hidden temple"), "Recursive subfolder image + sidecar .txt imported");
  ok(locItems.some((x) => x.caption === "mystyle"), "Image without sidecar .txt receives trigger word caption");
  ok(locItems.filter((x) => x.small && x.rej).length === 1, "300x300 local image kept as small opt-in extra (rej:true)");

  // ---- 4. Encryption & zero-plaintext check ----
  const jobFolder = path.join(dsDir, "lora-create", locDone.id);
  const diskFiles = await fsp.readdir(jobFolder);
  ok(diskFiles.every((f) => f === "job.json" || /^\d+\.bin$/.test(f)), `Dataset dir contains ONLY job.json and .bin files: ${diskFiles.join(", ")}`);
  const jobJsonRaw = await fsp.readFile(path.join(jobFolder, "job.json"), "utf8");
  ok(!jobJsonRaw.includes("my-dataset") && !jobJsonRaw.includes("glowing crystal cavern"), "job.json stores localDir and captions encrypted (never in plaintext)");
  for (const f of diskFiles.filter((x) => x.endsWith(".bin"))) {
    const raw = await fsp.readFile(path.join(jobFolder, f));
    ok(!raw.includes(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && !raw.includes(Buffer.from("glowing crystal")), `${f} is encrypted on disk (no plaintext PNG header or caption)`);
  }
  // Source folder untouched
  const origFiles = (await fsp.readdir(localSrcDir)).sort();
  ok(origFiles.length === 8, "Original local source folder is untouched");

  console.log("ALL loracreate-sources tests PASSED");
} finally {
  apiSrv.close();
  mockSrv.close();
  await fsp.rm(tmpRoot, { recursive: true, force: true });
}
