// Mock e621 (posts.json, tag_implications.json) + Rule34 dapi (posts, tag types) + their image CDNs, for Create LoRA tests.
// Like a real site that "misses" exclusions, it IGNORES "-tag" and "score:" in the search, so the helper's own checks
// are what keep banned posts, low scores and animations out. Every hit is recorded.
import http from "node:http";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
let jpegEnc = null;
// MOCK_REAL_JPEG=1: real (decodable) JPEGs, a coloured picture per post, for browser tests and screenshots. Same marker appended.
function realJpeg(w, h, marker, seed) {
  jpegEnc ||= require("../vendor/jpeg-js/index.js");
  const sw = Math.min(w, 480), sh = Math.round((h * sw) / w);
  const px = Buffer.alloc(sw * sh * 4);
  const hue = parseInt(seed.slice(0, 2), 16) / 255;
  const col = (t) => [Math.round(127 + 120 * Math.sin(6.28 * (hue + t))), Math.round(127 + 120 * Math.sin(6.28 * (hue + t + 0.33))), Math.round(127 + 120 * Math.sin(6.28 * (hue + t + 0.66)))];
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    const o = (y * sw + x) * 4; const d = Math.hypot(x - sw / 2, y - sh * 0.42) / sw; const c = d < 0.22 ? col(0.5) : col(y / sh * 0.3);
    px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2]; px[o + 3] = 255;
  }
  const j = Buffer.from(jpegEnc.encode({ data: px, width: sw, height: sh }, 70).data);
  // Patch the SOF size to the size the site reports, so the helper sees the right dimensions.
  for (let i = 2; i < j.length - 9; i++) if (j[i] === 0xff && (j[i + 1] === 0xc0 || j[i + 1] === 0xc2)) { j[i + 5] = h >> 8; j[i + 6] = h & 255; j[i + 7] = w >> 8; j[i + 8] = w & 255; break; }
  return Buffer.concat([j, Buffer.from("PLAINMARK:" + marker + ":")]);
}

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
  // too small for 512 AND under the 256 px floor (original 200×200): never kept, not even as a small extra
  P.push({ site: "e621", id: 2301, score: 870, favs: 870, tags: { general: ["solo"], character: ["testchar"] }, ext: "png", tiny: true });
  // Rule34: 15 posts; 5 are the same images as e621 posts (same md5) → duplicates
  for (let i = 0; i < 15; i++) P.push({ site: "rule34", id: 5000 + i, score: 210 + i * 20, tags: { "": ["testchar", "solo", "wolf", "smile", "sitting", "absurdres", "artist_x", "series_y", "night"] }, ext: "jpeg", dupOf: i >= 10 ? 1039 - (i - 10) : null });
  P.push({ site: "rule34", id: 6001, score: 990, tags: { "": ["testchar", "solo", "shota"] }, ext: "png", banned: true });
  P.push({ site: "rule34", id: 6002, score: 989, tags: { "": ["testchar", "solo", "realistic"] }, ext: "png", banned: true });
  P.push({ site: "rule34", id: 6003, score: 988, tags: { "": ["testchar", "video", "solo"] }, ext: "mp4", animated: true });
  // 1.7.24 opt-in "too small" pictures, only found by searching "smallchar" / "smallonly" (so the other jobs never see them):
  // 6 full-size, 12 small (400×300, no sample: above the 256 floor, under 512), one under the floor, and small ones that are
  // banned (locked list), user-banned, left out by the job, or a duplicate: those must never be downloaded.
  const SC = (id, score, gen, x = {}) => P.push({ site: "e621", id, score, favs: score, tags: { general: ["solo", ...gen], character: [x.ch || "smallchar"] }, ext: "jpg", smallTest: true, ...x });
  for (let i = 0; i < 6; i++) SC(3100 + i, 300 + i, ["standing"]);
  for (let i = 0; i < 12; i++) SC(3001 + i, 211 - i, ["sitting"], { og: { w: 400, h: 300 } });
  SC(3020, 250, ["loli"], { og: { w: 400, h: 300 }, smallBad: "banned" });
  SC(3021, 249, ["sitting"], { og: { w: 240, h: 320 }, smallBad: "underFloor" });
  SC(3022, 248, ["excludeme"], { og: { w: 400, h: 300 }, smallBad: "excluded" });
  SC(3024, 246, ["user_banned_tag"], { og: { w: 400, h: 300 }, smallBad: "userBanned" });
  SC(3023, 150, ["sitting"], { og: { w: 400, h: 300 }, dupOf: 3001, smallDup: true });
  for (let i = 0; i < 6; i++) SC(3200 + i, 100 + i, ["sitting"], { og: { w: 480, h: 360 }, ch: "smallonly" });
  for (const p of P) p.md5 = p.dupOf ? md5("img-e621-" + p.dupOf) : md5(`img-${p.site}-${p.id}`);
  return P;
}

export async function startMockBooru(port = 0) {
  const posts = makePosts();
  const st = { hits: [], queries: [], imgHits: [], uas: [], e621Layout: "v2", e621Fail: null, e621MaxTags: 40, r34Fail: null, requireR34Auth: true, delayImgMs: Number(process.env.MOCK_IMG_DELAY || 0) };
  let base = "";
  const dims = (p, kind) => p.og ? (kind === "preview" ? { w: 100, h: 75 } : p.og) : p.tiny ? { w: kind === "preview" ? 100 : 200, h: kind === "preview" ? 100 : 200 } : kind === "preview" ? { w: 150, h: 200 } : kind === "sample" ? { w: 480, h: 640 } : { w: 1200, h: 1600 };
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
    if (u.pathname === "/__stats") return json({ imgHits: st.imgHits, queries: st.queries, bad: posts.filter((p) => p.banned || p.userBanned || p.fileBanned || p.animated || p.excluded).map((p) => ({ md5: p.md5, why: p.banned ? "banned" : p.userBanned ? "user" : p.fileBanned ? "file" : p.animated ? "animated" : "excluded" })) });
    if (u.pathname === "/__reset") { st.imgHits.length = 0; st.queries.length = 0; return json({ ok: true }); }
    if (u.pathname === "/posts.json") {
      const q = u.searchParams.get("tags") || ""; st.queries.push({ site: "e621", q });
      if (!/lmstudio-web-lora\//.test(req.headers["user-agent"] || "")) return json({ success: false, reason: "no UA" }, 403);
      if (st.e621Fail?.raw) { res.writeHead(st.e621Fail.status || 200, { "Content-Type": "text/html" }); return res.end(st.e621Fail.raw); }
      if (st.e621Fail) return json(st.e621Fail.body ?? { success: false, message: "failed" }, st.e621Fail.status || 500);
      if (q.split(/\s+/).filter(Boolean).length > (st.e621MaxTags || 40)) return json({ success: false, message: `You cannot search for more than ${st.e621MaxTags || 40} tags at a time`, code: null }, 422);
      const pos = q.split(/\s+/).filter((t) => t && !t.startsWith("-") && !t.startsWith("~") && !/:/.test(t));
      const anyOf = q.split(/\s+/).filter((t) => t.startsWith("~")).map((t) => t.slice(1));
      let praw = u.searchParams.get("page") || "1", limit = st.e621Limit || Number(u.searchParams.get("limit") || 75);
      st.pages ||= []; st.pages.push({ site: "e621", page: praw });
      if (st.e621PageHook) { const h = st.e621PageHook(praw, q); if (h) { if (h.body === "__PAGE1__") praw = "1"; else return json(h.body, h.status || 200); } }
      let page = Number(praw) || 1;
      const all0 = order(posts.filter((p) => p.site === "e621" && pos.every((t) => Object.values(p.tags).flat().includes(t)) && (!anyOf.length || anyOf.some((t) => Object.values(p.tags).flat().includes(t)))), q);
      if (/^b\d+$/.test(praw)) { const bid = Number(praw.slice(1)); const i = all0.findIndex((p) => p.id < bid); page = -1; var cursorList = i < 0 ? [] : all0.slice(i, i + limit); }
      let list = page === -1 ? cursorList : all0.slice((page - 1) * limit, page * limit);
      if (st.e621Drop && page !== -1) list = list.filter((p, i) => !st.e621Drop(page, i));
      // Real e621 since Nov 2026 ("v2"): a bare ARRAY of posts, files{meta,original,preview,sample}, stats{score,fav_count}, tags as a flat list
      // unless mode=extended (then an object by category). v1=true gives the old {posts:[…]} layout. st.e621Layout = "v1" forces the old one.
      const v1 = st.e621Layout === "v1" || u.searchParams.get("v1") === "true";
      const ext = u.searchParams.get("mode") === "extended";
      const one = (p) => {
        const pv = dims(p, "preview"), sm = dims(p, "sample"), og = dims(p, "original");
        if (v1) return { id: p.id, score: { up: p.score, down: 0, total: p.score }, fav_count: p.favs, tags: p.tags, rating: "e", flags: { deleted: false }, file: { width: og.w, height: og.h, ext: p.ext, md5: p.md5, url: imgUrl(p, "original"), size: 1000 }, preview: { width: pv.w, height: pv.h, url: imgUrl(p, "preview") }, sample: { has: !p.tiny && !p.og, width: sm.w, height: sm.h, url: imgUrl(p, "sample"), alternates: {} } };
        return { id: p.id, files: { meta: { md5: p.md5, ext: p.ext, size: 1000, duration: null, has_sample: !p.tiny && !p.og }, original: { width: og.w, height: og.h, url: p.nullUrl ? null : imgUrl(p, "original") }, preview: { width: pv.w, height: pv.h, jpg: imgUrl(p, "preview"), webp: null }, sample: { width: sm.w, height: sm.h, jpg: p.tiny || p.og ? null : imgUrl(p, "sample"), webp: null } }, stats: { score: { up: p.score, down: 0, total: p.score }, fav_count: p.favs, is_favorited: false, vote: 0, comment_count: 0 }, flags: { deleted: false }, has: { sample: !p.tiny }, rating: "e", tags: ext ? { ...p.tags } : Object.values(p.tags).flat() };
      };
      const out = list.map(one);
      return json(v1 ? { posts: out } : out);
    }
    // Tag autocomplete, in the live sites' shapes (checked Dec 2026). st.acFail = "e621" | "rule34" makes that one fail.
    if (u.pathname === "/tags/autocomplete.json" || u.pathname === "/tags.json") {
      st.acHits = (st.acHits || 0) + 1;
      if (st.acFail === "e621") return json({ error: "down" }, 503);
      const q = String(u.searchParams.get("search[name_matches]") || "").replace(/\*$/, "");
      if (u.pathname === "/tags/autocomplete.json" && q.length < 3) return json({ error: "bad request" }, 400);
      const all = [{ id: 1, name: "testchar", post_count: 326, category: 4, antecedent_name: null }, { id: 2, name: "testchar_(e621_name)", post_count: 40, category: 4, antecedent_name: null }, { id: 3, name: "loli", post_count: 9, category: 0, antecedent_name: null }, { id: 4, name: "test_tag", post_count: 5, category: 0, antecedent_name: "testchar_alias" }, { id: 5, name: "tess", post_count: 3, category: 0, antecedent_name: "tes_loli" }];
      return json(all.filter((t) => t.name.startsWith(q) || (t.antecedent_name || "").startsWith(q)));
    }
    if (u.pathname === "/autocomplete.php") {
      st.acHits = (st.acHits || 0) + 1;
      if (st.acFail === "rule34") { res.writeHead(500); return res.end("oops"); }
      const q = String(u.searchParams.get("q") || "");
      const all = [{ label: "testchar (235)", value: "testchar", type: "character" }, { label: "testchar_(r34_name) (17)", value: "testchar_(r34_name)", type: "character" }, { label: "testchar_shota (4)", value: "testchar_shota" }, { label: "pok&eacute;mon_test (8)", value: "pok&eacute;mon_test" }];
      return json(all.filter((t) => t.value.startsWith(q) || t.value.replace(/&eacute;/g, "é").startsWith(q)));
    }
    if (u.pathname === "/tag_implications.json") return json([{ antecedent_name: "wolf", consequent_name: "canine" }, { antecedent_name: "canine", consequent_name: "mammal" }]);
    if (u.pathname === "/index.php") {
      if (st.requireR34Auth && !(u.searchParams.get("api_key") && u.searchParams.get("user_id"))) { res.writeHead(200, { "Content-Type": "text/plain" }); return res.end('"Missing authentication. Go to api.rule34.xxx for more information"'); }
      if (st.r34Fail && u.searchParams.get("s") !== "tag") { res.writeHead(st.r34Fail.status || 200, { "Content-Type": st.r34Fail.type || "application/json" }); return res.end(st.r34Fail.body ?? ""); }
      if (u.searchParams.get("s") === "tag") {
        const names = (u.searchParams.get("names") || "").split(/\s+/).filter(Boolean);
        const type = (n) => (n === "artist_x" ? 1 : n === "series_y" ? 3 : n === "testchar" ? 4 : n === "absurdres" ? 5 : 0);
        res.writeHead(200, { "Content-Type": "text/xml" }); return res.end(`<?xml version="1.0"?><tags type="array">${names.map((n) => `<tag type="${type(n)}" count="5" name="${n}" ambiguous="false" id="1"/>`).join("")}</tags>`);
      }
      const q = u.searchParams.get("tags") || ""; st.queries.push({ site: "rule34", q });
      const groups = [...q.matchAll(/\( (.+?) \)/g)].map((m) => m[1].split(" ~ "));
      const pos = q.replace(/\( .+? \)/g, " ").split(/\s+/).filter((t) => t && !t.startsWith("-") && !/:/.test(t));
      const pid = Number(u.searchParams.get("pid") || 0), limit = st.r34Limit || Number(u.searchParams.get("limit") || 100);
      st.pages ||= []; st.pages.push({ site: "rule34", page: pid });
      const list = order(posts.filter((p) => p.site === "rule34" && pos.every((t) => p.tags[""].includes(t)) && groups.every((g) => g.some((t) => p.tags[""].includes(t)))), q).slice(pid * limit, (pid + 1) * limit);
      return json(list.map((p) => { const og = dims(p, "original"), sm = dims(p, "sample"); return { id: p.id, hash: p.md5, width: og.w, height: og.h, image: p.md5 + "." + p.ext, sample: true, sample_width: sm.w, sample_height: sm.h, preview_url: imgUrl(p, "preview"), sample_url: imgUrl(p, "sample"), file_url: imgUrl(p, "original"), score: p.score, tags: " " + p.tags[""].join(" ") + " ", rating: "explicit", status: "active" }; }));
    }
    const im = u.pathname.match(/^\/img\/(e621|rule34)\/([0-9a-f]{32})-(preview|sample|original)\./);
    if (im) {
      if (st.imgFail && st.imgFail.n > 0) { st.imgFail.n--; st.imgFail.served = (st.imgFail.served || 0) + 1; res.writeHead(st.imgFail.status || 429, { "Retry-After": "0" }); return res.end("slow down"); }
      st.imgHits.push({ site: im[1], md5: im[2], kind: im[3], at: Date.now() });
      if (st.delayImgMs) await new Promise((r) => setTimeout(r, st.delayImgMs));
      const p = posts.find((x) => x.md5 === im[2]) || {};
      const d = dims(p, im[3]);
      const buf = process.env.MOCK_REAL_JPEG ? realJpeg(d.w, d.h, im[2] + "-" + im[3], im[2]) : fakeJpeg(d.w, d.h, im[2] + "-" + im[3]);
      res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": buf.length }); return res.end(buf);
    }
    res.writeHead(404); res.end("nope");
  });
  await new Promise((r) => srv.listen(port, "127.0.0.1", r));
  const p = srv.address().port; base = `http://127.0.0.1:${p}`;
  return { port: p, base, st, posts, md5, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }) };
}

// node agent-server/test/mock-booru.mjs <port>
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const m = await startMockBooru(Number(process.argv[2]) || 9890);
  console.log("mock e621/Rule34 on " + m.base);
}
