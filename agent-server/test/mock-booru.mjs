// Mock e621 (posts.json, tag_implications.json) + Rule34 dapi (posts, tag types) + their image CDNs, for Create LoRA tests.
// Like a real site that "misses" exclusions, it IGNORES "-tag" and "score:" in the search, so the helper's own checks
// are what keep banned posts, low scores and animations out. Every hit is recorded.
import http from "node:http";
import crypto from "node:crypto";

// A tiny file that parses as a JPEG of w×h (SOF0 header) and carries a plain marker so tests can grep the disk for it.
export function fakeJpeg(w, h, marker) {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]), sof, Buffer.from("PLAINMARK:" + marker + ":"), crypto.randomBytes(64), Buffer.from([0xff, 0xd9])]);
}
const md5 = (s) => crypto.createHash("md5").update(s).digest("hex");

export function makePosts() {
  const P = [];
  // 40 good e621 posts, scores 50..440 (only > 200 pass a "score > 200" job)
  for (let i = 0; i < 40; i++) P.push({ site: "e621", id: 1000 + i, score: 50 + i * 10, favs: 400 - i * 7, tags: { general: ["solo", "smile", "standing", i % 2 ? "blue_eyes" : "green_eyes", "big_breasts", "breasts", "tail", "fluffy_tail", i % 3 ? "outside" : "bedroom"], species: ["wolf", "canine", "mammal"], character: ["testchar"], artist: ["some_artist"], copyright: ["some_series"], meta: ["hi_res", "2024"], invalid: [], lore: [] }, ext: "png" });
  // banned on e621 in different tag categories (the search "missed" them)
  P.push({ site: "e621", id: 2001, score: 999, favs: 999, tags: { general: ["solo", "loli"], species: ["wolf"], character: ["testchar"] }, ext: "png", banned: true });
  P.push({ site: "e621", id: 2002, score: 998, favs: 998, tags: { general: ["solo"], species: ["wolf", "young"], character: ["testchar"] }, ext: "jpg", banned: true });
  P.push({ site: "e621", id: 2003, score: 997, favs: 997, tags: { general: ["solo"], meta: ["photo_(medium)"], character: ["testchar"] }, ext: "jpg", banned: true });
  P.push({ site: "e621", id: 2004, score: 996, favs: 996, tags: { general: ["solo", "toddler_loli_thing"], character: ["testchar"] }, ext: "jpg", banned: true });
  P.push({ site: "e621", id: 2005, score: 995, favs: 995, tags: { general: ["solo", "user_banned_tag"], character: ["testchar"] }, ext: "jpg", userBanned: true });
  P.push({ site: "e621", id: 2006, score: 994, favs: 994, tags: { general: ["solo", "file_banned_tag"], character: ["testchar"] }, ext: "jpg", fileBanned: true });
  // animated
  P.push({ site: "e621", id: 2101, score: 900, favs: 900, tags: { general: ["solo"], meta: ["animated"], character: ["testchar"] }, ext: "webm", animated: true });
  P.push({ site: "e621", id: 2102, score: 899, favs: 899, tags: { general: ["solo"], character: ["testchar"] }, ext: "gif", animated: true });
  // excluded by the job's own exclude tag
  P.push({ site: "e621", id: 2201, score: 880, favs: 880, tags: { general: ["solo", "excludeme"], character: ["testchar"] }, ext: "png", excluded: true });
  // too small for 512 (original 300×300)
  P.push({ site: "e621", id: 2301, score: 870, favs: 870, tags: { general: ["solo"], character: ["testchar"] }, ext: "png", tiny: true });
  // Rule34: 15 posts; 5 are the same images as e621 posts (same md5) → duplicates
  for (let i = 0; i < 15; i++) P.push({ site: "rule34", id: 5000 + i, score: 210 + i * 20, tags: { "": ["testchar", "solo", "wolf", "smile", "sitting", "absurdres", "artist_x", "series_y", "night"] }, ext: "jpeg", dupOf: i >= 10 ? 1039 - (i - 10) : null });
  P.push({ site: "rule34", id: 6001, score: 990, tags: { "": ["testchar", "solo", "shota"] }, ext: "png", banned: true });
  P.push({ site: "rule34", id: 6002, score: 989, tags: { "": ["testchar", "solo", "realistic"] }, ext: "png", banned: true });
  P.push({ site: "rule34", id: 6003, score: 988, tags: { "": ["testchar", "video", "solo"] }, ext: "mp4", animated: true });
  for (const p of P) p.md5 = p.dupOf ? md5("img-e621-" + p.dupOf) : md5(`img-${p.site}-${p.id}`);
  return P;
}

export async function startMockBooru(port = 0) {
  const posts = makePosts();
  const st = { hits: [], queries: [], imgHits: [], uas: [], requireR34Auth: true, delayImgMs: 0 };
  let base = "";
  const dims = (p, kind) => p.tiny ? { w: kind === "preview" ? 100 : 300, h: kind === "preview" ? 100 : 300 } : kind === "preview" ? { w: 150, h: 200 } : kind === "sample" ? { w: 480, h: 640 } : { w: 1200, h: 1600 };
  const imgUrl = (p, kind) => `${base}/img/${p.site}/${p.md5}-${kind}.${kind === "original" ? p.ext : "jpg"}`;
  function order(list, q) {
    const l = list.slice();
    if (/order:score|sort:score/.test(q)) l.sort((a, b) => b.score - a.score);
    else if (/order:favcount/.test(q)) l.sort((a, b) => (b.favs || 0) - (a.favs || 0));
    else if (/order:random|sort:random/.test(q)) l.sort(() => Math.random() - 0.5);
    else l.sort((a, b) => b.id - a.id);
    return l;
  }
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    st.hits.push(u.pathname + u.search); st.uas.push(req.headers["user-agent"] || "");
    const json = (o, code = 200) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (u.pathname === "/posts.json") {
      const q = u.searchParams.get("tags") || ""; st.queries.push({ site: "e621", q });
      if (!/lmstudio-web-lora\//.test(req.headers["user-agent"] || "")) return json({ success: false, reason: "no UA" }, 403);
      const pos = q.split(/\s+/).filter((t) => t && !t.startsWith("-") && !/:/.test(t));
      const page = Number(u.searchParams.get("page") || 1), limit = Number(u.searchParams.get("limit") || 75);
      const list = order(posts.filter((p) => p.site === "e621" && pos.every((t) => Object.values(p.tags).flat().includes(t))), q).slice((page - 1) * limit, page * limit);
      return json({ posts: list.map((p) => { const pv = dims(p, "preview"), sm = dims(p, "sample"), og = dims(p, "original"); return { id: p.id, score: { up: p.score, down: 0, total: p.score }, fav_count: p.favs, tags: p.tags, rating: "e", flags: { deleted: false }, file: { width: og.w, height: og.h, ext: p.ext, md5: p.md5, url: imgUrl(p, "original"), size: 1000 }, preview: { width: pv.w, height: pv.h, url: imgUrl(p, "preview") }, sample: { has: !p.tiny, width: sm.w, height: sm.h, url: imgUrl(p, "sample"), alternates: {} } }; }) });
    }
    if (u.pathname === "/tag_implications.json") return json([{ antecedent_name: "wolf", consequent_name: "canine" }, { antecedent_name: "canine", consequent_name: "mammal" }]);
    if (u.pathname === "/index.php") {
      if (st.requireR34Auth && !(u.searchParams.get("api_key") && u.searchParams.get("user_id"))) { res.writeHead(200, { "Content-Type": "text/plain" }); return res.end('"Missing authentication. Go to api.rule34.xxx for more information"'); }
      if (u.searchParams.get("s") === "tag") {
        const names = (u.searchParams.get("names") || "").split(/\s+/).filter(Boolean);
        const type = (n) => (n === "artist_x" ? 1 : n === "series_y" ? 3 : n === "testchar" ? 4 : n === "absurdres" ? 5 : 0);
        res.writeHead(200, { "Content-Type": "text/xml" }); return res.end(`<?xml version="1.0"?><tags type="array">${names.map((n) => `<tag type="${type(n)}" count="5" name="${n}" ambiguous="false" id="1"/>`).join("")}</tags>`);
      }
      const q = u.searchParams.get("tags") || ""; st.queries.push({ site: "rule34", q });
      const pos = q.split(/\s+/).filter((t) => t && !t.startsWith("-") && !/:/.test(t));
      const pid = Number(u.searchParams.get("pid") || 0), limit = Number(u.searchParams.get("limit") || 100);
      const list = order(posts.filter((p) => p.site === "rule34" && pos.every((t) => p.tags[""].includes(t))), q).slice(pid * limit, (pid + 1) * limit);
      return json(list.map((p) => { const og = dims(p, "original"), sm = dims(p, "sample"); return { id: p.id, hash: p.md5, width: og.w, height: og.h, image: p.md5 + "." + p.ext, sample: true, sample_width: sm.w, sample_height: sm.h, preview_url: imgUrl(p, "preview"), sample_url: imgUrl(p, "sample"), file_url: imgUrl(p, "original"), score: p.score, tags: " " + p.tags[""].join(" ") + " ", rating: "explicit", status: "active" }; }));
    }
    const im = u.pathname.match(/^\/img\/(e621|rule34)\/([0-9a-f]{32})-(preview|sample|original)\./);
    if (im) {
      st.imgHits.push({ site: im[1], md5: im[2], kind: im[3], at: Date.now() });
      if (st.delayImgMs) await new Promise((r) => setTimeout(r, st.delayImgMs));
      const p = posts.find((x) => x.md5 === im[2]) || {};
      const d = dims(p, im[3]);
      const buf = fakeJpeg(d.w, d.h, im[2] + "-" + im[3]);
      res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": buf.length }); return res.end(buf);
    }
    res.writeHead(404); res.end("nope");
  });
  await new Promise((r) => srv.listen(port, "127.0.0.1", r));
  const p = srv.address().port; base = `http://127.0.0.1:${p}`;
  return { port: p, base, st, posts, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }) };
}
