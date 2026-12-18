// Hugging Face previews in Browse LoRAs (1.7.37): preview URLs from cardData.thumbnail, cardData.widget, repo image files
// (siblings) and, in the detail view, the model card; unsafe links rejected; downscaled copies through /api/loras/hfimg;
// HF downloads save the preview (and more pictures) like Civitai downloads.
// node agent-server/test/hf-previews.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as LC from "../lora-core.js";
import { makeLoras } from "../loras.js";
import { startMockCivitai } from "./mock-civitai.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let fails = 0, passes = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (c) passes++; else fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(50); } return false; };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const H = "https://huggingface.co/";

// ---------- pure extraction ----------
ok(LC.hfImageUrl("a/b", "images/my pic (1).png") === H + "a/b/resolve/main/images/my%20pic%20(1).png", "repo path with spaces and brackets is encoded per segment");
ok(LC.hfImageUrl("a/b", "images/卡丹 史诗.png") === H + "a/b/resolve/main/images/" + encodeURIComponent("卡丹 史诗.png"), "unicode path encoded");
ok(LC.hfImageUrl("a/b", "./samples/x%20y.webp") === H + "a/b/resolve/main/samples/x%20y.webp", "already-encoded path isn't double encoded, ./ dropped");
ok(LC.hfImageUrl("a/b", "https://huggingface.co/a/b/blob/main/images/z.jpg") === H + "a/b/blob/main/images/z.jpg".replace("/blob/", "/resolve/"), "absolute HF blob page link → resolve file link");
for (const bad of ["javascript:alert(1)//x.png", "data:image/png;base64,AAAA.png", "file:///etc/x.png", "http://huggingface.co/a/b/resolve/main/x.png", "https://evil.example/x.png", "../x.png", "images/../../x.png", "images\\x.png", "ftp://huggingface.co/x.png"]) ok(LC.hfImageUrl("a/b", bad) === "", "unsafe / non-image candidate rejected: " + bad);
ok(LC.hfImageUrl("a/b", "https://cdn-lfs.hf.co/repos/x/y.png") === "https://cdn-lfs.hf.co/repos/x/y.png", "hf.co CDN link allowed");

const thumb = LC.hfPreviewList({ id: "a/b", cardData: { thumbnail: "thumb.png", widget: [{ output: { url: "images/w.png" } }] }, siblings: [{ rfilename: "images/s.png" }] }, "a/b");
ok(thumb[0] === H + "a/b/resolve/main/thumb.png" && thumb[1] === H + "a/b/resolve/main/images/w.png" && thumb[2] === H + "a/b/resolve/main/images/s.png", "order: thumbnail, widget, repo files");
const wid = LC.hfPreviewList({ id: "a/b", cardData: { widget: [{ text: "p" }, { output: { url: H + "a/b/resolve/main/images/1.png" } }, { output: ["images/2.png", { url: "images/3.png" }] }] } }, "a/b");
ok(wid.length === 3 && wid[0].endsWith("/images/1.png") && wid[2].endsWith("/images/3.png"), "widget outputs: objects, strings and lists; entries without output skipped");
const sib = LC.hfPreviewList({ id: "a/b", siblings: ["logo.png", "Workflow/wf.png", "btn_discord.png", "assets/benchmarks.png", "model.safetensors", "pics/z.png", "samples/s.webp", "preview.jpg", "README.md"].map((rfilename) => ({ rfilename })) }, "a/b");
ok(sib.slice(0, 2).every((u) => /preview\.jpg|samples\/s\.webp/.test(u)) && sib[2].endsWith("/pics/z.png") && !sib.some((u) => /logo|wf\.png|btn_|benchmarks/.test(u)), "repo files: preview/samples first, logos, workflows, buttons and charts skipped when better pictures exist: " + sib.join(" "));
ok(LC.hfPreviewList({ id: "a/b", siblings: [{ rfilename: "logo.png" }] }, "a/b").length === 0, "only a logo → no preview (initials placeholder)");
ok(LC.hfPreviewList({ id: "a/b", siblings: [{ rfilename: "a.safetensors" }] }, "a/b").length === 0, "repo with no images → no preview");
const many = LC.hfPreviewList({ id: "a/b", siblings: Array.from({ length: 20 }, (_, i) => ({ rfilename: "images/" + i + ".png" })) }, "a/b");
ok(many.length === 6, "at most 6 previews for the detail view");
const dup = LC.hfPreviewList({ id: "a/b", cardData: { thumbnail: "images/1.png", widget: [{ output: "images/1.png" }] }, siblings: [{ rfilename: "images/1.png" }] }, "a/b");
ok(dup.length === 1, "same picture from several sources listed once");
const unsafe = LC.hfPreviewList({ id: "a/b", cardData: { thumbnail: "javascript:x.png", widget: [{ output: "https://evil.example/a.png" }] }, siblings: [{ rfilename: "images/ok.png" }] }, "a/b");
ok(unsafe.length === 1 && unsafe[0].startsWith(H), "unsafe thumbnail / widget links dropped, safe repo file kept");
const rd = LC.hfReadmeImages("---\nwidget:\n- output:\n    url: images/front.png\n---\n![a](images/r1.png)\n<img src='./r2.jpg'>\n![](https://img.shields.io/badge/x.png)\n![b](https://huggingface.co/c/d/resolve/main/r3.webp)\n![logo](logo.png)", "a/b");
ok(rd.length === 3 && rd[0].endsWith("/images/r1.png") && rd[1].endsWith("/r2.jpg") && rd[2] === H + "c/d/resolve/main/r3.webp", "README: markdown + html images, front matter, badges and logos skipped: " + rd.join(" "));

// ---------- helper with mock Hugging Face ----------
const civ = await startMockCivitai(0);
const env = { LMW_CIVITAI_BASE: civ.base, LMW_HF_BASE: civ.base, LMW_LORA_TEST_HOSTS: "127.0.0.1:" + civ.port };
const home = tmp("lmw-hfprev-"), ldir = path.join(home, "loras"); fs.mkdirSync(ldir, { recursive: true });
const L = makeLoras({ cfg: { loras: { dir: ldir } }, save: () => {}, dir: home, env, log: { info() {}, warn() {} } });
const b = await L.browse({ src: "hf", q: "hfprev" });
const by = Object.fromEntries(b.items.map((x) => [x.id, x]));
ok((civ.st.browseQ || []).some((q) => q.includes("expand%5B%5D=cardData") && q.includes("expand%5B%5D=siblings") && !q.includes("full=true")), "HF browse asks for cardData + siblings with expand[]");
ok(by["prev/thumb"]?.image === civ.base + "/prev/thumb/resolve/main/images/my%20thumb%20(1).png", "browse: cardData.thumbnail → image");
ok(by["prev/widget"]?.image === civ.base + "/prev/widget/resolve/main/samples/w%201.png" && by["prev/widget"].images.length === 2, "browse: widget output → image, second widget picture in images");
ok(by["prev/sibs"]?.image === civ.base + "/prev/sibs/resolve/main/preview.jpg" && by["prev/sibs"].images.join(" ").includes("/pics/a.png") && !by["prev/sibs"].images.join(" ").match(/logo|wf\.png/), "browse: repo files ranked, non-previews skipped");
ok(by["prev/none"]?.image === "" && by["prev/none"].images.length === 0, "browse: repo without pictures → no image");
ok(by["prev/unsafe"]?.image === "", "browse: unsafe links → no image");
ok(by["prev/readme"]?.image === "", "browse list doesn't read README files");
const r0 = await L.hfRepo("prev/readme");
ok(r0.image === "", "repo info without readme=1 doesn't read the README");
const r1 = await L.hfRepo("prev/readme", { readme: true });
ok(r1.image === civ.base + "/prev/readme/resolve/main/docs/readme%20sample.png" && r1.files.length === 1, "detail view (readme=1): picture linked from the model card");
const r2 = await L.hfRepo("prev/thumb");
ok(r2.image === civ.base + "/prev/thumb/resolve/main/images/my%20thumb%20(1).png", "repo info: thumbnail");

// download saves the preview like Civitai
const g = await L.get({ src: "hf", id: "prev/thumb" });
ok(g.job, "HF download started");
await until(async () => (await L.list()).items.some((x) => x.name === "l" && x.preview));
const li = (await L.list()).items.find((x) => x.name === "l");
ok(li?.preview, "HF download saved the repo's preview");

// ---------- real helper HTTP: /api/loras/hfimg ----------
const port = await new Promise((r) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const hhome = tmp("lmw-hfprevh-"); fs.mkdirSync(path.join(hhome, "loras"));
fs.writeFileSync(path.join(hhome, "config.json"), JSON.stringify({ token: "hfprev-token", loras: { dir: path.join(hhome, "loras") }, allowedOrigins: ["http://localhost:1"] }));
const child = spawn(process.execPath, [path.join(here, "..", "server.js"), "--port", String(port), "--config", path.join(hhome, "config.json"), "--no-sillytavern"], { env: { ...process.env, ...env, HOME: hhome }, stdio: "ignore" });
try {
  const base = "http://127.0.0.1:" + port;
  ok(await until(async () => { try { return (await fetch(base + "/health")).ok; } catch { return false; } }), "helper started");
  const auth = { Authorization: "Bearer hfprev-token" };
  const u = civ.base + "/prev/thumb/resolve/main/images/my%20thumb%20(1).png";
  ok((await fetch(base + "/api/loras/hfimg?u=" + encodeURIComponent(u) + "&w=450")).status === 401, "hfimg needs the helper token");
  const r = await fetch(base + "/api/loras/hfimg?u=" + encodeURIComponent(u) + "&w=450", { headers: auth });
  const buf = Buffer.from(await r.arrayBuffer());
  ok(r.status === 200 && /^image\//.test(r.headers.get("content-type") || "") && buf.length <= 18399, "hfimg returns a downscaled JPEG");
  const { makePreview } = await import("../previews.js"); void makePreview;
  ok(buf.length < 1200 * 1500 / 4, "the copy is no bigger than the original (" + buf.length + " bytes)");
  const full = await fetch(base + "/api/loras/hfimg?u=" + encodeURIComponent(u), { headers: auth });
  ok(full.status === 200 && full.headers.get("content-type") === "image/png", "hfimg without w returns the original");
  const hits = (civ.st.imgHits || []).length;
  await fetch(base + "/api/loras/hfimg?u=" + encodeURIComponent(u) + "&w=450", { headers: auth });
  ok((civ.st.imgHits || []).length === hits, "second request served from the helper's memory cache");
  for (const bad of ["https://evil.example/x.png", "file:///etc/passwd.png", civ.base + "/prev/thumb/resolve/main/l.safetensors", "http://example.com/x.png"]) {
    const rb = await fetch(base + "/api/loras/hfimg?u=" + encodeURIComponent(bad) + "&w=450", { headers: auth });
    ok(rb.status === 400, "hfimg refuses " + bad);
  }
  const miss = await fetch(base + "/api/loras/hfimg?u=" + encodeURIComponent(civ.base + "/prev/broken/resolve/main/images/missing.png") + "&w=450", { headers: auth });
  ok(miss.status === 404 && (miss.headers.get("content-type") || "").includes("json"), "missing picture → JSON 404 (the page shows the initials)");
  const disk = [];
  const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else disk.push(p); } };
  walk(hhome);
  ok(!disk.some((p) => /preview-cache/.test(p)), "browse thumbnails are never written to disk");
  const hb = await (await fetch(base + "/api/loras/browse?src=hf&q=hfprev", { headers: auth })).json();
  ok(hb.items.find((x) => x.id === "prev/widget")?.images?.length === 2, "HTTP browse carries HF preview lists");
} finally { child.kill(); }
await civ.close();
console.log(fails ? fails + " FAILED" : "ALL PASS (" + passes + ")");
process.exit(fails ? 1 : 0);
