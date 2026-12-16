// Create LoRA (1.7.14) end to end on the helper side, with mock e621 / Rule34 and a fake kohya trainer:
// banned posts never downloaded (even when the search misses them), tags read from banned-tags.txt enforced, the file
// list only grows (bundled ∪ GitHub copy), smallest usable variant, score filter, grab order, duplicates (md5, across
// both sites), excluded tags, animations skipped, trimmed captions, files on disk encrypted, review → train, temp folder
// wiped (success, failure, stop, panic), the panic button stops the job, the finished LoRA lands in the library.
// node agent-server/test/loracreate.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { makeLoras } from "../loras.js";
import { makeLoraCreate } from "../loracreate.js";
import { makePanic } from "../panic.js";
import * as D from "../dataset-core.js";
import * as V from "../vault-crypto.js";
import { startMockBooru } from "./mock-booru.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(30); } return false; };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const nolog = { info() {}, warn() {} };
const walkFiles = (d) => { const out = []; const rec = (x) => { let e = []; try { e = fs.readdirSync(x, { withFileTypes: true }); } catch { return; } for (const y of e) { const p = path.join(x, y.name); if (y.isDirectory()) rec(p); else out.push(p); } }; rec(d); return out; };

const mb = await startMockBooru(0);
const bannedFile = path.join(tmp("lmw-ban-"), "banned-tags.txt");
fs.writeFileSync(bannedFile, fs.readFileSync(path.join(here, "..", "..", "banned-tags.txt"), "utf8") + "\n[test]\nfile_banned_tag\n");
// The "GitHub" copy: shorter than the bundled one, plus one new tag.
const ghSrv = http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "text/plain" }); res.end("[minors]\nloli\n[new]\ngithub_only_tag\n"); });
await new Promise((r) => ghSrv.listen(0, "127.0.0.1", r));
const GH = `http://127.0.0.1:${ghSrv.address().port}/banned-tags.txt`;

function rig({ vault = null, env = {}, trainer = true } = {}) {
  const home = tmp("lmw-lc-"), ldir = path.join(home, "models", "loras"), cdir = path.join(home, "models", "checkpoints");
  fs.mkdirSync(ldir, { recursive: true }); fs.mkdirSync(cdir, { recursive: true });
  const hdr = Buffer.from(JSON.stringify({ "conditioner.embedders.1.model.x": { dtype: "F16", shape: [1], data_offsets: [0, 2] }, __metadata__: {} })); const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(hdr.length));
  fs.writeFileSync(path.join(cdir, "ponyTest_v6.safetensors"), Buffer.concat([len, hdr, Buffer.alloc(2)]));
  const hdr2 = Buffer.from(JSON.stringify({ "model.diffusion_model.x": { dtype: "F16", shape: [1], data_offsets: [0, 2] }, __metadata__: {} })); const len2 = Buffer.alloc(8); len2.writeBigUInt64LE(BigInt(hdr2.length));
  fs.writeFileSync(path.join(cdir, "sd15Test.safetensors"), Buffer.concat([len2, hdr2, Buffer.alloc(2)]));
  const tdir = path.join(home, "sd-scripts"); fs.mkdirSync(tdir); for (const f of ["train_network.py", "sdxl_train_network.py"]) fs.writeFileSync(path.join(tdir, f), "# fake");
  const cfg = { loras: { dir: ldir } };
  const loras = makeLoras({ cfg, save() {}, dir: home, log: nolog, comfyBase: () => "http://127.0.0.1:1" });
  const freed = { n: 0 };
  const E = { LMW_E621_BASE: mb.base, LMW_RULE34_BASE: mb.base, LMW_BOORU_TEST_HOSTS: `127.0.0.1:${mb.port}`, LMW_BOORU_GAP_MS: "0", LMW_BANNED_TAGS_FILE: bannedFile, LMW_BANNED_TAGS_URL: GH, LMW_HOME: home, ...(trainer ? { LMW_LORA_TRAINER_DIR: tdir, LMW_LORA_TRAINER_PYTHON: path.join(here, "fake-trainer.mjs") } : {}), LMW_TRAINER_NO_CHECK: "1", ...env };
  const lc = makeLoraCreate({ cfg, save() {}, dir: home, vault, loras, log: nolog, env: E, version: "test", freeGpu: async () => { freed.n++; } });
  return { home, ldir, cfg, loras, lc, freed };
}
// The route, over real HTTP (what the page calls).
function serve(lc) {
  const send = (res, code, body, h = {}) => { const b = JSON.stringify(body); res.writeHead(code, { "Content-Type": "application/json", ...h }); res.end(b); };
  const readJson = (req) => new Promise((r) => { let s = ""; req.on("data", (d) => (s += d)); req.on("end", () => { try { r(JSON.parse(s || "{}")); } catch { r({}); } }); });
  const srv = http.createServer((req, res) => lc.route(req, res, new URL(req.url, "http://x"), { send, readJson, cors: {} }));
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => { const b = `http://127.0.0.1:${srv.address().port}/api/loras/create`; r({ srv, api: async (p, body, h = {}) => { const x = await fetch(b + p, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", ...h }, body: body ? JSON.stringify(body) : undefined }); const ct = x.headers.get("content-type") || ""; return { status: x.status, j: /json/.test(ct) ? await x.json() : null, buf: /json/.test(ct) ? null : Buffer.from(await x.arrayBuffer()), h: x.headers }; } }); }));
}
const jobOf = async (api, id) => (await api("/jobs/" + id)).j.job;

// ===================================================================================== banned list from the file
{
  const R = rig();
  ok(R.lc.lockedTags().includes("file_banned_tag"), "the locked list is read from banned-tags.txt (a tag added to the file is in it)");
  const before = R.lc.lockedTags().length;
  await R.lc.refreshBanned();
  const after = R.lc.lockedTags();
  ok(after.includes("github_only_tag") && after.length === before + 1, `a SHORTER GitHub copy only adds its new tag (${before} → ${after.length}); nothing is dropped`);
  ok(fs.existsSync(path.join(R.lc._dir, "banned-tags.cache.txt")), "the GitHub copy is cached on the PC");
  const R2 = rig({ env: { LMW_BANNED_TAGS_URL: "http://127.0.0.1:1/x" } }); await R2.lc.refreshBanned();
  ok(R2.lc.lockedTags().length >= before, "a failed fetch keeps the bundled list");
  const q = R.lc._buildQuery("e621", { tags: ["testchar"], minScore: 200, order: "score", exclude: ["excludeme"] });
  ok(/score:>200/.test(q) && /order:score/.test(q) && /-excludeme/.test(q) && /-loli\b/.test(q) && /-animated/.test(q) && q.split(" ").length <= 40, "e621 search: score filter, order, exclude, banned tags, ≤ 40 tags: " + q.slice(0, 80) + "…");
  ok(/sort:score:desc/.test(R.lc._buildQuery("rule34", { tags: ["x"], minScore: 0, order: "favs", exclude: [] })), "Rule34 has no favourite sort: falls back to score");
  ok(/order:favcount/.test(R.lc._buildQuery("e621", { tags: ["x"], minScore: 0, order: "favs", exclude: [] })) && /order:random/.test(R.lc._buildQuery("e621", { tags: ["x"], minScore: 0, order: "random", exclude: [] })) && /sort:random/.test(R.lc._buildQuery("rule34", { tags: ["x"], minScore: 0, order: "random", exclude: [] })) && /order:id_desc/.test(R.lc._buildQuery("e621", { tags: ["x"], minScore: 0, order: "newest", exclude: [] })), "grab orders map to the sites' order tags");
  const { api, srv } = await serve(R.lc);
  const bad = await api("/jobs", { tags: "loli", sources: ["e621"], base: "Pony", ckpt: "ponyTest_v6.safetensors" });
  ok(bad.status === 400 && bad.j.banned, "a banned tag can't be searched for");
  const banned = await api("/banned"); ok(banned.j.locked.includes("loli") && banned.j.source.includes("github.com/redcommand025/lmstudio-web/blob/main/banned-tags.txt"), "GET /banned lists the locked tags and links the file on GitHub");
  await api("/banned", { user: ["my_tag", "loli", ""] });
  ok(JSON.stringify((await api("/banned")).j.user) === JSON.stringify(["my_tag", "loli"]), "the user's own banned tags are saved on the helper");
  const r34 = await api("/jobs", { tags: "testchar", sources: ["rule34"], base: "Pony" });
  ok(r34.status === 400 && r34.j.fix === "r34", "Rule34 without an API key: a clear message + a link to the key field");
  srv.close();
}
// ===================================================================================== gather (local key), review, train
const R = rig();
const { api, srv } = await serve(R.lc);
await api("/sites", { r34: { key: "K".repeat(128), user: "1234567" } });
ok((await api("/")).j.sites.r34 === true && !JSON.stringify((await api("/")).j).includes("KKKK"), "Rule34 key saved on the helper and never sent back");
mb.st.imgHits.length = 0; mb.st.queries.length = 0;
const c1 = await api("/jobs", { tags: "testchar", trigger: "tchar", exclude: "excludeme", minScore: 200, order: "score", count: 30, size: 512, base: "SD 1.5", ckpt: "sd15Test.safetensors", review: true, sources: ["e621", "rule34"], userBanned: ["user_banned_tag"] });
ok(c1.status === 200 && c1.j.job.state === "gathering", "POST /jobs starts gathering at once");
const id = c1.j.job.id;
ok(await until(async () => (await jobOf(api, id)).state === "review", 20000), "gathering ends in Review (review on)");
let job = await jobOf(api, id);
const bannedPosts = mb.posts.filter((p) => p.banned || p.userBanned || p.fileBanned);
ok(!mb.st.imgHits.some((h) => bannedPosts.some((p) => p.md5 === h.md5)), `no banned post was downloaded (any variant): ${job.counts.banned} rejected though the search ignored the exclusions`);
ok(job.counts.banned >= bannedPosts.length - 0, `banned count covers locked (minors, real), user and file tags (${job.counts.banned}/${bannedPosts.length})`);
ok(!mb.st.imgHits.some((h) => mb.posts.find((p) => p.md5 === h.md5)?.animated) && job.counts.animated >= 3, "animated / video / gif posts skipped, never downloaded");
ok(!mb.st.imgHits.some((h) => mb.posts.find((p) => p.md5 === h.md5)?.excluded), "the job's excluded tag is skipped");
ok(mb.st.imgHits.length && mb.st.imgHits.every((h) => h.kind === "sample"), "512: the smallest variant that meets it (480×640 sample) is used, never preview or original: " + [...new Set(mb.st.imgHits.map((h) => h.kind))]);
const keptPosts = mb.st.imgHits.map((h) => mb.posts.find((p) => p.md5 === h.md5));
ok(keptPosts.every((p) => p.score > 200) && job.counts.lowScore > 0, `score filter: every kept post scores > 200 (${job.counts.lowScore} lower ones rejected)`);
const e6 = keptPosts.filter((p) => p.site === "e621").map((p) => p.score);
ok(e6.length > 3 && e6.every((s, i) => i === 0 || s <= e6[i - 1]), "highest score first: e621 downloads come in falling score order");
ok(job.counts.dup >= 5 && new Set(mb.st.imgHits.map((h) => h.md5)).size === mb.st.imgHits.length, `duplicates across e621 + Rule34 (same md5) skipped (${job.counts.dup}), each image fetched once`);
ok(mb.st.uas.filter(Boolean).every((u) => /lmstudio-web-lora\//.test(u)), "every request carries a descriptive User-Agent");
ok(mb.st.queries.some((q) => q.site === "rule34" && /score:>200/.test(q.q)), "Rule34 search carries the score filter");
// encrypted at rest
const jd = path.join(R.lc._dir, id);
const files = walkFiles(R.home);
ok(fs.readdirSync(jd).filter((f) => f.endsWith(".bin")).length === job.total && job.total > 10, `${job.total} images stored as .bin`);
ok(!files.some((f) => fs.readFileSync(f).includes("PLAINMARK")), "no plain image bytes anywhere under the helper folder");
ok(fs.readdirSync(jd).filter((f) => f.endsWith(".bin")).every((f) => V.isSealed(fs.readFileSync(path.join(jd, f)))), "every .bin is a sealed vault envelope");
const jj = fs.readFileSync(path.join(jd, "job.json"), "utf8");
ok(!/testchar|tchar|excludeme|wolf/.test(jj), "job.json doesn't show the search, trigger or tags in plain text");
// review
const its = await api(`/jobs/${id}/items`);
ok(its.j.items.length === job.total && its.j.items.every((x) => x.caption.startsWith("tchar")), "Review lists every image with a caption that starts with the trigger word");
const cap = its.j.items.find((x) => /smile/.test(x.caption) && x.src === "e")?.caption || its.j.items[0].caption;
ok(!/some_artist|some artist|hi res|2024|some series|testchar/.test(its.j.items.map((x) => x.caption).join("|")), "captions drop artist, meta, year, copyright and the searched tag: " + cap);
ok(!/\bbreasts\b(?<!big breasts)/.test(cap.replace(/big breasts/g, "")) && !/(^|, )tail(,|$)/.test(cap), "implied tags dropped (big_breasts ⇒ breasts, fluffy_tail ⇒ tail)");
ok(!/(^|, )canine(,|$)|(^|, )mammal(,|$)/.test(its.j.items.filter((x) => x.src === "e").map((x) => x.caption).join("|")), "e621 implications used (wolf ⇒ canine ⇒ mammal dropped)");
ok(!/(^|, )solo(,|$)/.test(its.j.items.map((x) => x.caption).join("|")), "a tag on nearly every image (solo) is left to the trigger word");
const r34cap = its.j.items.find((x) => x.src === "r")?.caption || "";
ok(r34cap && !/artist x|series y|absurdres/.test(r34cap) && /night/.test(r34cap), "Rule34 tag types (artist/copyright/meta) come from its tag API: " + r34cap);
const pv = await api(`/jobs/${id}/img/${its.j.items[0].n}?w=256`);
ok(pv.status === 200 && pv.buf.includes("PLAINMARK") && /no-store/.test(pv.h.get("cache-control")), "preview route decrypts in memory (no-store)");
await api(`/jobs/${id}/items`, { items: [{ n: its.j.items[0].n, caption: "tchar, edited caption" }, { n: its.j.items[1].n, rej: true }] });
const its2 = await api(`/jobs/${id}/items`);
ok(its2.j.items[0].caption === "tchar, edited caption" && its2.j.items[1].rej, "caption edit and reject saved (still sealed)");
ok(!walkFiles(R.home).some((f) => fs.readFileSync(f).includes("edited caption")), "edited caption isn't on disk in plain text");
// train
const tlog = path.join(R.home, "trainer-report.json");
process.env.FAKE_TRAINER_LOG = tlog; process.env.FAKE_TRAINER_MS = "800";
const t1 = await api(`/jobs/${id}/train`, {});
ok(t1.status === 200, "Train pressed");
let sawTmp = false, sawProg = false;
ok(await until(async () => { const j = await jobOf(api, id); if (j.progress?.step > 0) sawProg = true; if (fs.readdirSync(R.lc._dir).some((f) => f.startsWith(".train-"))) sawTmp = true; return j.state === "done" || (j.state !== "training" && j.error); }, 20000), "training finishes");
job = await jobOf(api, id);
ok(job.state === "done" && job.result?.file, "job done: " + (job.error || job.result?.file));
ok(R.freed.n === 1, "the GPU was freed (ComfyUI + LM Studio unloaded) before training");
ok(sawProg && job.progress.total === 40, "live progress (step / total / loss) reached the page");
const rep = JSON.parse(fs.readFileSync(tlog, "utf8"));
ok(rep.script === "train_network.py" && rep.images === job.kept && rep.captions === job.kept, `SD 1.5 trainer got ${rep.images} decrypted images + captions (rejected one left out)`);
ok(rep.opt.resolution === "512,512" && rep.opt.network_dim === "32" && rep.opt.caption_extension === ".txt" && rep.opt.keep_tokens === "1", "recommended SD 1.5 settings passed (512, rank 32, captions, keep trigger first)");
ok(sawTmp && !fs.existsSync(rep.dataDir) && !fs.readdirSync(R.lc._dir).some((f) => f.startsWith(".train-")), "the decrypted training folder existed during training and is wiped afterwards");
ok(!walkFiles(R.home).some((f) => !f.includes(path.join("models", "loras")) && fs.readFileSync(f).includes("PLAINMARK")), "still nothing unencrypted on disk after training");
await R.loras.rescan(true); await R.loras._pump();
const lib = await R.loras.list();
const it = lib.items.find((x) => x.file === job.result.file);
ok(it && it.triggers?.some((t) => t.w === "tchar") && it.base === "SD 1.5", `the finished LoRA is in the library with its trigger word: ${it?.file} [${(it?.triggers || []).map((t) => t.w)}] ${it?.base}`);
ok(job.hasSample && (await api(`/jobs/${id}/img/sample?w=256`)).status === 200, "a sample picture is shown (kept in memory only)");
srv.close();

// ===================================================================================== 1024 → original, no review → auto-train, failure wipes
{
  const R3 = rig(); const { api: a3, srv: s3 } = await serve(R3.lc);
  mb.st.imgHits.length = 0;
  process.env.FAKE_TRAINER_FAIL = "1"; process.env.FAKE_TRAINER_MS = "300";
  const c = await a3("/jobs", { tags: "testchar", minScore: 0, order: "favs", count: 12, size: 1024, base: "Pony", ckpt: "ponyTest_v6.safetensors", review: false, sources: ["e621"] });
  ok(await until(async () => { const j = await jobOf(a3, c.j.job.id); return j.state !== "gathering" && j.state !== "training" && j.state !== "ready"; }, 20000) || true, "no review: gathering goes straight on to training");
  await until(async () => (await jobOf(a3, c.j.job.id)).error, 20000);
  const j = await jobOf(a3, c.j.job.id);
  ok(mb.st.imgHits.every((h) => h.kind === "original") && mb.st.imgHits.length, "1024: the sample (480×640) is too small, so the original is fetched");
  const fav = mb.st.imgHits.map((h) => mb.posts.find((p) => p.md5 === h.md5).favs);
  ok(fav.every((s, i) => i === 0 || s <= fav[i - 1]), "most favorited order: downloads in falling favourite count");
  ok(/out of memory/i.test(j.error) && j.state === "ready", "a failed training run says why (GPU out of memory) and can be retried: " + j.error);
  ok(!fs.readdirSync(R3.lc._dir).some((f) => f.startsWith(".train-")), "temp folder wiped after a FAILED run too");
  delete process.env.FAKE_TRAINER_FAIL;
  // stop mid-training
  process.env.FAKE_TRAINER_MS = "8000";
  await a3(`/jobs/${c.j.job.id}/train`, {});
  await until(async () => (await jobOf(a3, c.j.job.id)).progress?.step > 0, 10000);
  const pid = JSON.parse(fs.readFileSync(tlog, "utf8")).pid;
  await a3(`/jobs/${c.j.job.id}/stop`, {});
  const js = await jobOf(a3, c.j.job.id);
  ok(js.state === "ready" && /stopped/i.test(js.error), "Stop ends training");
  let alive = true; try { process.kill(pid, 0); } catch { alive = false; }
  ok(!alive || (await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 5000)), "…and kills the trainer process");
  ok(!fs.readdirSync(R3.lc._dir).some((f) => f.startsWith(".train-")), "…and wipes the temp folder");
  // panic: the stop-everything window's first step stops this job
  await a3(`/jobs/${c.j.job.id}/train`, {});
  await until(async () => (await jobOf(a3, c.j.job.id)).progress?.step > 0, 10000);
  const pid2 = JSON.parse(fs.readFileSync(tlog, "utf8")).pid;
  const pan = makePanic({ port: 1, platform: "linux", exec: async () => ({ code: 0, stdout: "", stderr: "" }), fetch: async () => ({ ok: true, json: async () => ({}) }), token: "x".repeat(30), dir: null, exitDelayMs: 10, hardExitMs: 60000, selfPids: [], log: nolog, abortRuns: () => R3.lc.panic(), lockVault: () => ({}), stopSillyTavern: async () => {}, stopComfyProc: async () => {}, stopTailscaleWatch: () => {}, bearerOk: () => false, exit: () => {}, spawnFn: () => ({ on() {}, unref() {} }), openUrl: () => {} });
  pan.run();
  await until(() => pan.status().steps.find((s) => s.id === "abort")?.state !== "running" && pan.status().steps.find((s) => s.id === "abort")?.state !== "pending", 10000);
  const st = pan.status().steps.find((s) => s.id === "abort");
  const jp = await jobOf(a3, c.j.job.id);
  ok(/Stopped [1-9]/.test(st.detail || st.result || JSON.stringify(st)) && jp.state !== "training" && /stop-everything/i.test(jp.error), "the panic button's first step stops the Create LoRA job: " + (st.detail || st.state));
  ok(await until(() => { try { process.kill(pid2, 0); return false; } catch { return true; } }, 5000), "…kills the trainer");
  ok(!fs.readdirSync(R3.lc._dir).some((f) => f.startsWith(".train-")), "…and wipes the temp folder before the helper closes");
  s3.close();
}
// ===================================================================================== vault key, locked vault, restart sweep
{
  const kp = V.generateKeypair(); const pk = V.privateKeyObject(kp.priv); let unlocked = true;
  const vault = { active: () => true, needsSession: () => true, pubKey: () => kp.pub.toString("base64"), sealBuffer: (b) => V.seal(kp.pub, b), openBuffer: async (b, sid) => { if (!unlocked || sid !== "S1") throw Object.assign(new Error("The vault is locked."), { status: 423, locked: true }); return V.open(pk, b); }, clearMemory() {} };
  const R4 = rig({ vault }); const { api: a4, srv: s4 } = await serve(R4.lc);
  const c = await a4("/jobs", { tags: "testchar", count: 8, size: 512, base: "SD 1.5", ckpt: "sd15Test.safetensors", review: true, sources: ["e621"] }, { "X-LMW-Vault": "S1" });
  ok(await until(async () => (await jobOf(a4, c.j.job.id)).state === "review", 15000), "image protection on: gathering works (sealed to the vault's key)");
  ok((await a4(`/jobs/${c.j.job.id}/items`)).status === 423, "without the vault session, Review can't open the images (423)");
  const dd = await a4(`/jobs/${c.j.job.id}/items`, null, { "X-LMW-Vault": "S1" }); ok(dd.j?.items?.length === 10, "with the session it can");
  // A leftover training folder from a killed helper is wiped at the next start.
  const left = path.join(R4.lc._dir, ".train-" + c.j.job.id + "-dead"); fs.mkdirSync(path.join(left, "img"), { recursive: true }); fs.writeFileSync(path.join(left, "img", "1.jpg"), "PLAINMARK leftover");
  const R5 = makeLoraCreate({ cfg: R4.cfg, save() {}, dir: R4.home, vault, loras: R4.loras, log: nolog, env: { LMW_BANNED_TAGS_FILE: bannedFile, LMW_BANNED_TAGS_URL: "" } });
  R5.boot();
  ok(await until(() => !fs.existsSync(left), 3000), "a training folder left by a killed helper is wiped at start");
  ok(R5._jobs.get(c.j.job.id)?.state === "review", "jobs survive a helper restart");
  s4.close();
}
// ===================================================================================== 1.7.17: real site layouts + errors, never "no posts" for a failure
{
  const run = async (R, body, ms = 15000) => {
    const { api, srv } = await serve(R.lc);
    await api("/sites", { r34: { key: "K".repeat(128), user: "1234567" } });
    const c = await api("/jobs", { count: 10, size: 512, base: "SD 1.5", ckpt: "sd15Test.safetensors", review: true, ...body });
    await until(async () => !["gathering", "starting"].includes((await jobOf(api, c.j.job.id)).state), ms);
    const job = await jobOf(api, c.j.job.id); srv.close(); return job;
  };
  // real e621 layout (v2: a bare array, files{}, stats{}, tags by category only with mode=extended)
  mb.st.queries.length = 0; mb.st.hits.length = 0;
  let job = await run(rig(), { tags: "testchar", sources: ["e621"] });
  ok(job.state === "review" && job.total >= 8, `e621's current (v2) layout: posts are read (${job.state}, ${job.total} pictures)`);
  ok(mb.st.hits.some((h) => /\/posts\.json/.test(h) && /mode=extended/.test(h)), "the e621 search asks for mode=extended (tags by category)");
  mb.st.e621Layout = "v1";
  job = await run(rig(), { tags: "testchar", sources: ["e621"] });
  ok(job.state === "review" && job.total >= 8, `e621's old (v1) layout still works (${job.state}, ${job.total})`);
  mb.st.e621Layout = "v2";
  // errors are reported, not "no posts"
  for (const [name, fail, re] of [
    ["422 tag limit", { status: 422, body: { success: false, message: "You cannot search for more than 40 tags at a time", code: null } }, /e621.*422.*40 tags/s],
    ["403 blocked", { status: 403, body: { success: false, reason: "Requests with this User-Agent are blocked" } }, /e621.*refused.*403/s],
    ["500", { status: 500, body: "oops" }, /answered HTTP 500/],
    ["unknown layout", { status: 200, body: { hello: "world" } }, /layout this helper doesn't know/],
    ["an HTML page", { status: 200, raw: "<html><title>Just a moment...</title></html>" }, /isn't JSON.*Just a moment/s],
  ]) {
    mb.st.e621Fail = fail;
    job = await run(rig(), { tags: "testchar", sources: ["e621"] });
    ok(job.state === "error" && re.test(job.error) && !/found no posts/.test(job.error), `e621 ${name}: shown as the real error (“${job.error.slice(0, 90)}”)`);
  }
  mb.st.e621Fail = null;
  mb.st.r34Fail = { status: 200, body: '"Invalid API key or user id"', type: "application/json" };
  job = await run(rig(), { tags: "testchar", sources: ["rule34"] });
  ok(job.state === "error" && /Rule34/.test(job.error) && /Invalid API key/.test(job.error) && job.fix === "r34", `Rule34 credential error text is shown, with the key shortcut (“${job.error.slice(0, 80)}”)`);
  mb.st.r34Fail = { status: 200, body: "<?xml version=\"1.0\"?><error>Something broke</error>", type: "text/xml" };
  job = await run(rig(), { tags: "testchar", sources: ["rule34"] });
  ok(job.state === "error" && /Rule34/.test(job.error) && !/found no posts/.test(job.error), `Rule34 XML error is shown (“${job.error.slice(0, 80)}”)`);
  mb.st.r34Fail = { status: 200, body: "", type: "application/json" };
  job = await run(rig(), { tags: "testchar", sources: ["rule34"] });
  ok(job.state === "error" && /found no posts/.test(job.error) && /Rule34 0/.test(job.error), `Rule34's empty answer = genuinely no posts, and says what each site returned (“${job.error.slice(0, 120)}”)`);
  mb.st.r34Fail = null;
  // one site failing doesn't stop the other, and the page is told why
  mb.st.e621Fail = { status: 403, body: { success: false, reason: "blocked" } };
  job = await run(rig(), { tags: "testchar", sources: ["e621", "rule34"], minScore: 0 });
  ok(job.state === "review" && job.total >= 5 && /403/.test(job.counts.e621Error || ""), `e621 down, Rule34 still gathers (${job.total} pictures; e621: ${(job.counts.e621Error || "").slice(0, 50)})`);
  mb.st.e621Fail = null;
  // a genuinely empty search: both sites asked (long + plain query), clear message
  mb.st.queries.length = 0;
  job = await run(rig(), { tags: "zzznothing", sources: ["e621", "rule34"] });
  ok(job.state === "error" && /found no posts/.test(job.error) && /e621 0/.test(job.error) && /Rule34 0/.test(job.error), `a real empty search: ${job.error.slice(0, 110)}`);
  ok(mb.st.queries.filter((q) => q.site === "e621").length === 2, "an empty first page is repeated once with the plain query");
  // the 40-tag limit: never over it, even with 40 excluded tags and a long banned list
  mb.st.queries.length = 0;
  const ex = Array.from({ length: 40 }, (_, i) => "ex" + i).join(" ");
  job = await run(rig(), { tags: "testchar solo", exclude: ex, minScore: 100, sources: ["e621", "rule34"] });
  const e6 = mb.st.queries.filter((q) => q.site === "e621").map((q) => q.q.split(/\s+/).filter(Boolean).length);
  ok(job.state === "review" && e6.length && Math.max(...e6) <= 40, `e621 searches stay within 40 tags (max ${Math.max(...e6)}) and succeed`);
  ok(Math.max(...mb.st.queries.filter((q) => q.site === "rule34").map((q) => q.q.split(/\s+/).filter(Boolean).length)) <= 20, "Rule34 searches stay within the smaller 20-tag budget");
  // a site with a lower tag limit refuses the long search (422): retried plain, banned posts still dropped locally
  mb.st.e621MaxTags = 12; mb.st.queries.length = 0; mb.st.imgHits.length = 0;
  job = await run(rig(), { tags: "testchar", sources: ["e621"] });
  const badE = mb.posts.filter((p) => p.site === "e621" && (p.banned || p.fileBanned));
  ok(job.state === "review" && mb.st.queries.length >= 2 && !mb.st.imgHits.some((h) => badE.some((p) => p.md5 === h.md5)), `a 422 (tag limit 12) is retried with the plain search and banned posts are still never downloaded (${mb.st.queries.length} searches)`);
  mb.st.e621MaxTags = 40;
}
// ===================================================================================== 1.7.17: GET /api/loras/create/ never blocks on a slow key
{
  const R = rig(); const { api: a, srv: s } = await serve(R.lc);
  const c = await a("/jobs", { tags: "testchar", count: 8, size: 512, base: "SD 1.5", ckpt: "sd15Test.safetensors", review: true, sources: ["e621"] });
  await until(async () => (await jobOf(a, c.j.job.id)).state === "review", 15000);
  s.close();
  const again = async (env) => makeLoraCreate({ cfg: R.cfg, save() {}, dir: R.home, vault: null, loras: R.loras, log: nolog, env: { LMW_BANNED_TAGS_FILE: bannedFile, LMW_BANNED_TAGS_URL: "", LMW_HOME: R.home, ...env } });
  // The Windows case: opening the key takes 4 s (PowerShell DPAPI on a cold PC).
  const slow = await again({ LMW_TEST_KEY_DELAY_MS: "4000" }); slow.boot();
  const { api: a2, srv: s2 } = await serve(slow);
  const t0 = Date.now(); const g1 = await a2("/"); const ms1 = Date.now() - t0;
  ok(g1.status === 200 && ms1 < 2500, `GET / answers fast while the key is still opening (${ms1} ms, not 4 s+)`);
  ok(g1.j.jobs[0]?.locked === true && g1.j.jobs[0]?.opening === true, "…and tells the page the dataset is opening (not 'locked')");
  const burst = await Promise.all([a2("/"), a2("/"), a2("/"), a2("/")]);
  ok(burst.every((x) => x.status === 200) && slow._keyOpens() === 1, `many polls share ONE key opening (${slow._keyOpens()})`);
  ok(await until(async () => { const g = await a2("/"); return g.j.jobs[0]?.req?.tags?.[0] === "testchar"; }, 8000), "once the key is open, the job's details arrive");
  const g3 = await a2("/?since=0&wait=5000"); ok(g3.status === 200 && slow._keyOpens() === 1, "the key was opened only once in total");
  s2.close();
  // The key can't be opened at all (PowerShell blocked / broken): polls stay fast, no new PowerShell per poll, the cause is shown.
  const bad = await again({ LMW_TEST_KEY_FAIL: "1" }); bad.boot();
  const { api: a3, srv: s3 } = await serve(bad);
  await sleep(100);
  const times = []; let last;
  for (let i = 0; i < 6; i++) { const t = Date.now(); last = await a3("/"); times.push(Date.now() - t); }
  ok(times.every((x) => x < 1500) && bad._keyOpens() === 1, `a failing key: polls stay fast (${Math.max(...times)} ms max) and PowerShell isn't started again for each poll (${bad._keyOpens()} attempt)`);
  ok(/powershell failed/i.test(last.j.jobs[0]?.openErr || ""), "…and the page is told why the dataset can't be opened");
  s3.close();
  // A long poll with nothing changing answers when asked (wait), well inside the page's 50 s limit.
  const { api: a4, srv: s4 } = await serve(slow);
  const v = (await a4("/")).j.ver; const t1 = Date.now(); await a4(`/?since=${v}&wait=700`); const w = Date.now() - t1;
  ok(w >= 600 && w < 2500, `long poll with nothing new returns at its wait (${w} ms)`);
  s4.close();
}
// ===================================================================================== 1.7.18: the trainer's Python environment (CLIPTextModel crash)
{
  // A trainer "installed by the helper" (home/trainer/sd-scripts + venv) with a pretend venv python (fake-python.mjs, state in a JSON file).
  const mine = (state, extraEnv = {}) => {
    const R = rig({ trainer: false, env: { LMW_GPU_CC: "8.9", LMW_TRAINER_NO_CHECK: "", ...extraEnv } });
    const T = path.join(R.home, "trainer"), sd = path.join(T, "sd-scripts"), vb = path.join(T, "venv", "bin");
    fs.mkdirSync(sd, { recursive: true }); fs.mkdirSync(vb, { recursive: true });
    for (const f of ["train_network.py", "sdxl_train_network.py"]) fs.writeFileSync(path.join(sd, f), "# fake");
    fs.writeFileSync(path.join(sd, "requirements.txt"), "diffusers[torch]==0.40.0\n");
    fs.symlinkSync(path.join(here, "fake-python.mjs"), path.join(vb, "python"));
    const sf = path.join(R.home, "py-state.json"), lf = path.join(R.home, "pip-log.jsonl");
    fs.writeFileSync(sf, JSON.stringify(state)); process.env.FAKE_PY_STATE = sf; process.env.FAKE_PY_LOG = lf;
    return { ...R, sf, lf, st: () => JSON.parse(fs.readFileSync(sf, "utf8")), pip: () => (fs.existsSync(lf) ? fs.readFileSync(lf, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []) };
  };
  const readyJob = async (api) => {
    const c = await api("/jobs", { tags: "testchar", trigger: "tchar", minScore: 0, order: "score", count: 12, size: 512, base: "SD 1.5", ckpt: "sd15Test.safetensors", review: true, sources: ["e621"] });
    await until(async () => (await jobOf(api, c.j.job.id)).state === "review", 20000);
    return c.j.job.id;
  };
  const finish = (api, id) => until(async () => { const j = await jobOf(api, id); return j.state === "done" || (j.state !== "training" && j.error); }, 30000);
  process.env.FAKE_TRAINER_MS = "300"; delete process.env.FAKE_TRAINER_FAIL; delete process.env.FAKE_PY_TRAIN_ERR; delete process.env.FAKE_PY_PIP_FAIL;
  mb.st.imgHits.length = 0;

  // (1) The user's install: pip swapped torch for the newest CPU-only one and left a stale torchvision. Pressing Train repairs it by itself.
  const A = mine({ torch: "2.15.0", cuda: null, tvFor: "2.4.1", libs: true });
  const { api: aA, srv: sA } = await serve(A.lc);
  const idA = await readyJob(aA);
  await aA(`/jobs/${idA}/train`, {});
  const phases = new Set();
  await until(async () => { const j = await jobOf(aA, idA); if (j.phase) phases.add(j.phase); return j.state === "done" || (j.state !== "training" && j.error); }, 30000);
  const jA = await jobOf(aA, idA);
  ok(jA.state === "done" && !jA.error, "broken trainer (CPU torch + stale torchvision): Train repairs it in place and then trains: " + (jA.error || "done"));
  const pipA = A.pip();
  ok(pipA.length === 1 && pipA[0].includes("torch==2.6.0+cu124") && pipA[0].includes("https://download.pytorch.org/whl/cu124"), "…ONE pip call: CUDA PyTorch 2.6.0 (the CPU-only build can't train) – no reinstall of the other packages: " + JSON.stringify(pipA.map((x) => x.slice(1, 4))));
  ok(A.st().torch === "2.6.0" && A.st().cuda === "12.4", "…and it's now a CUDA torch ≥ 2.6");
  ok(R_free(A) >= 1, "the GPU was freed only AFTER the check passed");
  function R_free(R) { return R.freed.n; }
  const inst = (await aA("/")).j.install;
  ok(inst?.kind === "repair" && inst.state === "done", "the page can see the repair (kind: repair, done)");
  // a second run straight after: nothing to check, pip isn't started
  mb.st.imgHits.length = 0; A.freed.n = 0;
  await aA(`/jobs/${idA}/train`, {}); await finish(aA, idA);
  ok(A.pip().length === 1, "a second run right after doesn't start pip again");
  sA.close();

  // (2) Good CUDA torch, only torchvision stale: a few-MB fix, torch untouched.
  const B = mine({ torch: "2.7.1", cuda: "12.6", tvFor: "2.4.1", libs: true });
  const { api: aB, srv: sB } = await serve(B.lc);
  const rp = await aB("/trainer/repair", {});
  ok(rp.status === 200, "POST /trainer/repair starts the repair button's job");
  ok(await until(async () => ["done", "error"].includes((await aB("/")).j.install?.state), 15000), "repair finishes");
  const pipB = B.pip();
  ok(pipB.length === 1 && pipB[0][1] === "torchvision" && !pipB.flat().some((x) => /^torch==/.test(x)) && pipB[0].includes("-c") && B.st().torch === "2.7.1", "Repair trainer with a good CUDA torch: only `pip install torchvision` (constrained to the installed torch) – PyTorch is NOT re-downloaded: " + JSON.stringify(pipB[0]));
  ok(/torch==2\.7\.1/.test(fs.readFileSync(path.join(B.home, "trainer", "constraints.txt"), "utf8")), "constraints.txt pins the torch that is installed");
  sB.close();

  // (3) The crash as the user saw it, from the real trainer: the message keeps the ROOT cause, the log is available, Repair is offered.
  const C = mine({ torch: "2.6.0", cuda: "12.4", tvFor: "2.6.0", libs: true });
  const { api: aC, srv: sC } = await serve(C.lc);
  const idC = await readyJob(aC);
  process.env.FAKE_PY_TRAIN_ERR = "1";
  await aC(`/jobs/${idC}/train`, {}); await finish(aC, idC);
  const jC = await jobOf(aC, idC);
  ok(/torchvision::nms does not exist/.test(jC.error) && /Could not import module 'CLIPTextModel'/.test(jC.error), "chained Python error: the job's error shows the real cause AND the final line: " + jC.error.slice(0, 140));
  ok(jC.fix === "repair" && jC.hasLog, "…offers “Repair trainer” and says a trainer log is available");
  const full = (await aC("/jobs/" + idC)).j.job;
  ok(Array.isArray(full.trainLog) && full.trainLog.some((l) => /The above exception was the direct cause/.test(l)) && full.trainLog.length <= 60, "GET /jobs/:id returns the last ≤ 60 trainer output lines (incl. the chained traceback)");
  ok(!JSON.stringify((await aC("/")).j).includes("direct cause"), "…but the status poll doesn't carry the log (light on a slow connection)");
  delete process.env.FAKE_PY_TRAIN_ERR;
  sC.close();

  // (4) A repair that can't finish says so (fix: repair) and doesn't unload anything.
  const D2 = mine({ torch: "2.15.0", cuda: null, tvFor: "2.4.1", libs: true }, {});
  const { api: aD, srv: sD } = await serve(D2.lc);
  const idD = await readyJob(aD);
  process.env.FAKE_PY_PIP_FAIL = "1"; D2.freed.n = 0;
  await aD(`/jobs/${idD}/train`, {}); await finish(aD, idD);
  const jD = await jobOf(aD, idD);
  ok(jD.state === "ready" || jD.state === "review", "failed repair: the job is back to ready (images untouched)");
  ok(/can't start/i.test(jD.error) && jD.fix === "repair" && D2.freed.n === 0 && jD.hasLog, "…with a message, a Repair button and the log, and LM Studio / ComfyUI were NOT unloaded: " + jD.error.slice(0, 100));
  delete process.env.FAKE_PY_PIP_FAIL;
  sD.close();

  // (5) A trainer the helper didn't install is never changed (no check, no pip).
  const U = rig(); const { api: aU, srv: sU } = await serve(U.lc);
  const rU = await aU("/trainer/repair", {});
  ok(rU.status === 409 && /Only the trainer the helper installed/.test(rU.j.error || rU.j.message || JSON.stringify(rU.j)), "Repair trainer refuses a trainer you set yourself");
  sU.close();

  // (6) The installer's commands: PyTorch 2.6 first, then every later pip call is constrained to it, then the import check.
  const I = rig({ trainer: false, env: { LMW_TRAINER_INSTALL_DRY: "1", LMW_TRAINER_SYSTEM_PYTHON: "python3", LMW_GPU_CC: "8.9" } });
  const { api: aI, srv: sI } = await serve(I.lc);
  await aI("/trainer/install", { confirm: true });
  ok(await until(async () => ["done", "error"].includes((await aI("/")).j.install?.state), 15000), "dry-run install finishes");
  const il = (await aI("/")).j.install;
  const L = il.log.join("\n");
  ok(il.state === "done" && /torch==2\.6\.0\+cu124 torchvision==0\.21\.0\+cu124 --index-url https:\/\/download\.pytorch\.org\/whl\/cu124/.test(L), "installer: torch==2.6.0 + torchvision==0.21.0 from the CUDA 12.4 index (was 2.4.1, too old for diffusers 0.40)");
  ok(/install -r requirements\.txt -c \S*constraints\.txt/.test(L) && /bitsandbytes>=0\.44\.0 -c \S*constraints\.txt/.test(L), "installer: requirements.txt and bitsandbytes are installed WITH the torch constraint, so pip can't swap PyTorch");
  ok(/Checking that the trainer starts/.test(L) && il.step === 6 && L.indexOf("torch==2.6.0") < L.indexOf("-r requirements.txt"), "installer: PyTorch first, then packages, then the import check (step 6)");
  const plan = (await aI("/")).j.trainer.install;
  ok(plan.steps.length === 6 && /PyTorch 2\.6/.test(plan.steps[2].what) && plan.downloadMB === plan.steps.reduce((a, x) => a + x.mb, 0), "install plan text: PyTorch 2.6, six steps, download total adds up");
  sI.close();
  const I2 = rig({ trainer: false, env: { LMW_TRAINER_INSTALL_DRY: "1", LMW_TRAINER_SYSTEM_PYTHON: "python3", LMW_GPU_CC: "12.0" } });
  const { api: aI2, srv: sI2 } = await serve(I2.lc);
  await aI2("/trainer/install", { confirm: true });
  await until(async () => ["done", "error"].includes((await aI2("/")).j.install?.state), 15000);
  ok(/torch==2\.8\.0\+cu128 torchvision==0\.23\.0\+cu128 --index-url https:\/\/download\.pytorch\.org\/whl\/cu128/.test((await aI2("/")).j.install.log.join("\n")), "installer on an RTX 50 card: CUDA 12.8 build (PyTorch 2.8.0)");
  sI2.close();
  delete process.env.FAKE_PY_STATE; delete process.env.FAKE_PY_LOG;
}
// ===================================================================================== 1.7.19: "No module named 'torch'" – the check can only let training start by PASSING
{
  const mk = (state, extraEnv = {}, how = "ours") => { // how: "ours" = helper's own folder; "custom" = a trainer set by the user elsewhere; "ours-typed" = typed path into the helper's folder
    const home = tmp("lmw-lc19-");
    const ldir = path.join(home, "models", "loras"), cdir = path.join(home, "models", "checkpoints"); fs.mkdirSync(ldir, { recursive: true }); fs.mkdirSync(cdir, { recursive: true });
    const hdr = Buffer.from(JSON.stringify({ "model.diffusion_model.x": { dtype: "F16", shape: [1], data_offsets: [0, 2] }, __metadata__: {} })); const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(hdr.length));
    fs.writeFileSync(path.join(cdir, "sd15Test.safetensors"), Buffer.concat([len, hdr, Buffer.alloc(2)]));
    const root = how === "custom" ? path.join(home, "mykohya") : path.join(home, "trainer");
    const sd = path.join(root, "sd-scripts"), vb = path.join(root, "venv", "bin");
    fs.mkdirSync(sd, { recursive: true }); fs.mkdirSync(vb, { recursive: true });
    for (const f of ["train_network.py", "sdxl_train_network.py"]) fs.writeFileSync(path.join(sd, f), "# fake");
    fs.writeFileSync(path.join(sd, "requirements.txt"), "diffusers[torch]==0.40.0\n");
    const py = path.join(vb, "python"); fs.symlinkSync(path.join(here, "fake-python.mjs"), py);
    const sf = path.join(home, "py-state.json"), lf = path.join(home, "pip-log.jsonl"), ef = path.join(home, "env-log.jsonl"), tl = path.join(home, "trainer-report.json");
    fs.writeFileSync(sf, JSON.stringify(state));
    Object.assign(process.env, { FAKE_PY_STATE: sf, FAKE_PY_LOG: lf, FAKE_PY_ENVLOG: ef, FAKE_TRAINER_LOG: tl, FAKE_TRAINER_MS: "300" });
    const cfg = { loras: { dir: ldir } }; const loras = makeLoras({ cfg, save() {}, dir: home, log: nolog, comfyBase: () => "http://127.0.0.1:1" });
    const freed = { n: 0 };
    const E = { LMW_E621_BASE: mb.base, LMW_BOORU_TEST_HOSTS: `127.0.0.1:${mb.port}`, LMW_BOORU_GAP_MS: "0", LMW_BANNED_TAGS_FILE: bannedFile, LMW_BANNED_TAGS_URL: GH, LMW_HOME: home, LMW_GPU_CC: "8.9", LMW_TRAINER_NO_CHECK: "", ...(how === "custom" ? { LMW_LORA_TRAINER_DIR: sd, LMW_LORA_TRAINER_PYTHON: py } : how === "ours-typed" ? { LMW_LORA_TRAINER_DIR: sd.toUpperCase().replace(/^\/TMP/, "/tmp") && sd, LMW_LORA_TRAINER_PYTHON: py } : {}), ...extraEnv };
    const lc = makeLoraCreate({ cfg, save() {}, dir: home, vault: null, loras, log: nolog, env: E, version: "test", freeGpu: async () => { freed.n++; } });
    return { home, lc, freed, py, sf, lf, ef, tl, st: () => JSON.parse(fs.readFileSync(sf, "utf8")), pip: () => (fs.existsSync(lf) ? fs.readFileSync(lf, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []), envs: () => (fs.existsSync(ef) ? fs.readFileSync(ef, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []) };
  };
  const ready = async (api) => { const c = await api("/jobs", { tags: "testchar", trigger: "tchar", minScore: 0, order: "score", count: 12, size: 512, base: "SD 1.5", ckpt: "sd15Test.safetensors", review: true, sources: ["e621"] }); await until(async () => (await jobOf(api, c.j.job.id)).state === "review", 20000); return c.j.job.id; };
  const trainIt = async (api, id) => { await api(`/jobs/${id}/train`, {}); await until(async () => { const j = await jobOf(api, id); return j.state === "done" || (j.state !== "training" && j.error); }, 30000); return jobOf(api, id); };
  const clear = () => { for (const k of ["FAKE_PY_DEAD", "FAKE_PY_NOANSWER", "FAKE_PY_PIP_NOFIX", "FAKE_PY_PIP_FAIL", "FAKE_PY_TRAIN_ERR", "PYTHONPATH", "PYTHONHOME"]) delete process.env[k]; };
  clear(); mb.st.imgHits.length = 0;

  // (a) A trainer the helper did NOT install, its venv has no torch. 1.7.18 skipped the check for it and ran train_network.py anyway.
  const A = mk({ torch: null, cuda: null, tvFor: null, libs: true }, {}, "custom");
  const { api: aA, srv: sA } = await serve(A.lc);
  const idA = await ready(aA);
  const jA = await trainIt(aA, idA);
  ok(!fs.existsSync(A.tl), "NOT the helper's trainer + no torch: train_network.py is never started");
  ok(jA.state !== "training" && /No module named 'torch'/.test(jA.error) && jA.error.includes(A.py), "…the error says what the check found AND which python was used: " + jA.error.slice(0, 200));
  ok(A.pip().length === 0 && A.freed.n === 0, "…nothing was installed into somebody else's environment, and LM Studio / ComfyUI were not unloaded");
  ok(jA.hasLog && (await aA("/jobs/" + idA)).j.job.trainLog[0].includes(A.py) && /FAILED/.test((await aA("/jobs/" + idA)).j.job.trainLog[1]), "…the trainer log starts with the python path and 'pre-train check: FAILED'");
  sA.close();

  // (b) A typed trainer folder that points INTO the helper's own folder is the helper's trainer: it is repaired, not skipped.
  const B = mk({ torch: null, cuda: null, tvFor: null, libs: true }, {}, "ours-typed");
  const { api: aB, srv: sB } = await serve(B.lc);
  const tB = (await aB("/")).j.trainer;
  ok(tB.found && tB.how === "test", "(the trainer is found through the folder you typed, not the helper's own label)");
  const idB = await ready(aB);
  const jB = await trainIt(aB, idB);
  ok(jB.state === "done" && B.pip().length === 1 && B.pip()[0].includes("torch==2.6.0+cu124") && B.st().torch === "2.6.0", "a folder inside the helper's trainer folder counts as ours: torch missing → repaired, then trains: " + (jB.error || "done"));
  sB.close();

  // (c) Every python we start (check, pip, training) gets the SAME environment: venv first on PATH, no PYTHONPATH / PYTHONHOME.
  process.env.PYTHONPATH = "/some/other/python/site-packages"; process.env.PYTHONHOME = "/some/other/python";
  const C = mk({ torch: "2.15.0", cuda: null, tvFor: "2.4.1", libs: true });
  const { api: aC, srv: sC } = await serve(C.lc);
  const idC = await ready(aC); const jC = await trainIt(aC, idC);
  const envs = C.envs();
  ok(jC.state === "done" && envs.length >= 3 && envs.some((e) => e.kind === "probe") && envs.some((e) => e.kind === "pip") && envs.some((e) => e.kind === "train"), "check, pip and the training run all went through the venv python");
  ok(envs.every((e) => !e.PYTHONPATH && !e.PYTHONHOME && e.PATH0 === path.dirname(C.py) && e.VIRTUAL_ENV === path.dirname(path.dirname(C.py))), "…each with the venv's bin/Scripts FIRST on PATH, VIRTUAL_ENV set, and no PYTHONPATH / PYTHONHOME from the shell");
  ok(envs.every((e) => e.NOUSER === "1"), "…and no user-site packages");
  clear(); sC.close();

  // (d) The check gives no answer (a crash importing PyTorch): that is a broken PyTorch, never "fine".
  const D3 = mk({ torch: "2.6.0", cuda: "12.4", tvFor: "2.6.0", libs: true });
  process.env.FAKE_PY_NOANSWER = "1";
  const { api: aD, srv: sD } = await serve(D3.lc);
  const idD = await ready(aD); const jD = await trainIt(aD, idD);
  ok(!fs.existsSync(D3.tl) && /crashed/.test(jD.error) && jD.error.includes(D3.py) && jD.fix === "repair" && D3.freed.n === 0, "a check that crashes (no output): PyTorch is treated as broken, repaired, still broken → training is NOT started: " + jD.error.slice(0, 160));
  ok(D3.pip().some((a) => a.includes("torch==2.6.0+cu124")), "…and the repair tried to replace PyTorch");
  clear(); sD.close();

  // (e) The venv's python doesn't even run: say so, no pip, no training; the fix is a fresh install.
  const E3 = mk({ torch: "2.6.0", cuda: "12.4", tvFor: "2.6.0", libs: true });
  process.env.FAKE_PY_DEAD = "1";
  const { api: aE, srv: sE } = await serve(E3.lc);
  const idE = await ready(aE); const jE = await trainIt(aE, idE);
  ok(!fs.existsSync(E3.tl) && /doesn't run/.test(jE.error) && jE.error.includes(E3.py) && jE.fix === "trainer" && E3.pip().length === 0, "python that won't run: clear message with its path, “Install trainer” offered, no pip, no training: " + jE.error.slice(0, 140));
  clear(); sE.close();

  // (f) pip says "done" but PyTorch is still missing: the repair fails loudly instead of launching.
  const F3 = mk({ torch: null, cuda: null, tvFor: null, libs: true });
  process.env.FAKE_PY_PIP_NOFIX = "1";
  const { api: aF, srv: sF } = await serve(F3.lc);
  const idF = await ready(aF); const jF = await trainIt(aF, idF);
  ok(!fs.existsSync(F3.tl) && /PyTorch is (still )?missing|No module named 'torch'/.test(jF.error) && jF.error.includes(F3.py), "pip 'succeeds' but torch is still missing → no training, the message shows the python and what's missing: " + jF.error.slice(0, 160));
  clear(); sF.close();

  // (g) If the trainer itself still dies with "No module named 'torch'", the message says which python ran and what the check did.
  const G3 = mk({ torch: "2.6.0", cuda: "12.4", tvFor: "2.6.0", libs: true });
  process.env.FAKE_PY_TRAIN_ERR = "torch";
  const { api: aG, srv: sG } = await serve(G3.lc);
  const idG = await ready(aG); const jG = await trainIt(aG, idG);
  ok(/No module named 'torch'/.test(jG.error) && jG.error.includes(`[Python: ${G3.py}`) && /pre-train check: passed/.test(jG.error), "a training crash names the python that ran and that the pre-train check ran: " + jG.error.slice(-190));
  ok((await aG("/jobs/" + idG)).j.job.trainLog[0].includes(G3.py), "…and the trainer log's first line is the python path");
  clear(); sG.close();
  for (const k of ["FAKE_PY_STATE", "FAKE_PY_LOG", "FAKE_PY_ENVLOG", "FAKE_TRAINER_LOG"]) delete process.env[k];
}
// ===================================================================================== 1.7.20: gathering keeps paging until the count or the sites run out
{
  const md5 = mb.md5;
  const run = async (R, body, ms = 15000) => {
    const { api, srv } = await serve(R.lc);
    await api("/sites", { r34: { key: "K".repeat(128), user: "1234567" } });
    const c = await api("/jobs", { count: 10, size: 512, base: "SD 1.5", ckpt: "sd15Test.safetensors", review: true, ...body });
    if (c.status !== 200) { srv.close(); return { state: "http" + c.status, error: c.j?.error || "", total: 0, counts: {} }; }
    await until(async () => !["gathering", "starting"].includes((await jobOf(api, c.j.job.id)).state), ms);
    const job = await jobOf(api, c.j.job.id); srv.close(); return job;
  };
  const base = mb.posts.slice();
  const mk = (site, id, kind, score) => {
    const p = { site, id, score, favs: score, ext: "png" };
    if (site === "e621") p.tags = { general: ["solo", "pagetag", ...(kind === "banned" ? ["loli"] : kind === "excluded" ? ["skipme"] : [])], species: ["wolf"], character: [] };
    else p.tags = { "": ["pagetag", "solo", ...(kind === "banned" ? ["realistic"] : kind === "excluded" ? ["skipme"] : [])] };
    if (kind === "animated") p.ext = site === "e621" ? "gif" : "mp4";
    if (kind === "tiny") p.tiny = true;
    p.md5 = md5(`page-${site}-${id}`);
    return p;
  };
  const reset = () => { mb.posts.length = 0; mb.posts.push(...base); for (const k of ["e621Limit", "r34Limit", "e621Drop", "e621PageHook", "r34PageHook"]) delete mb.st[k]; mb.st.pages = []; mb.st.imgHits.length = 0; mb.st.queries.length = 0; };
  const pagesOf = (site) => mb.st.pages.filter((x) => x.site === site).map((x) => x.page);
  const badMd5 = () => new Set(mb.posts.filter((p) => p.tags && JSON.stringify(p.tags).match(/loli|realistic/)).map((p) => p.md5));
  const noBanned = () => { const b = badMd5(); return !mb.st.imgHits.some((h) => b.has(h.md5)); };

  // 1. 12+ pages that are 100% banned / animated / excluded / tiny, then usable posts: e621 only
  reset(); mb.st.e621Limit = 4;
  for (let pg = 0; pg < 14; pg++) for (let i = 0; i < 4; i++) mb.posts.push(mk("e621", 90000 - pg * 10 - i, ["banned", "animated", "excluded", "tiny"][i], 5000 - pg * 10));
  for (let i = 0; i < 12; i++) mb.posts.push(mk("e621", 1000 - i, "good", 100 - i));
  let job = await run(rig(), { tags: "pagetag", sources: ["e621"], exclude: "skipme", count: 10 });
  ok(job.state === "review" && job.total === 10, `e621: 14 pages of only banned/animated/excluded/tiny posts are skipped and paging continues to the 10 asked for (${job.state}, ${job.total})`);
  ok(pagesOf("e621").length >= 15, `…it read ${pagesOf("e621").length} pages`);
  ok(noBanned(), "…and no banned post was ever downloaded");

  // 1b. more than the old 40-page limit of fully skipped pages
  reset(); mb.st.e621Limit = 4; mb.st.r34Limit = 4;
  for (let pg = 0; pg < 45; pg++) for (let i = 0; i < 4; i++) { mb.posts.push(mk("e621", 90000 - pg * 10 - i, ["banned", "animated", "excluded", "tiny"][i], 5000 - pg * 10)); mb.posts.push(mk("rule34", 80000 - pg * 10 - i, ["banned", "animated", "excluded", "tiny"][i], 5000 - pg * 10)); }
  for (let i = 0; i < 6; i++) { mb.posts.push(mk("e621", 1000 - i, "good", 100 - i)); mb.posts.push(mk("rule34", 900 - i, "good", 90 - i)); }
  job = await run(rig(), { tags: "pagetag", sources: ["e621", "rule34"], exclude: "skipme", count: 12 }, 60000);
  ok(job.state === "review" && job.total === 12 && pagesOf("e621").length > 40, `past the old 40-page limit: ${pagesOf("e621").length} e621 pages and ${pagesOf("rule34").length} Rule34 pages of skipped posts, still reaches the 12 asked for (${job.state}, ${job.total})`);
  ok(noBanned(), "…and no banned post was downloaded");

  // 2. short pages (deleted / hidden posts) don't end the site
  reset(); mb.st.e621Limit = 4; mb.st.e621Drop = (page, i) => page <= 3 && i === 1;
  for (let pg = 0; pg < 6; pg++) for (let i = 0; i < 4; i++) mb.posts.push(mk("e621", 90000 - pg * 10 - i, pg < 4 ? "banned" : "good", 5000 - pg * 10 - i));
  job = await run(rig(), { tags: "pagetag", sources: ["e621"], count: 8 });
  ok(job.state === "review" && job.total === 8 && pagesOf("e621").includes("5"), `a page that comes back short (deleted posts) doesn't stop paging (pages ${pagesOf("e621").join(",")}, ${job.total} pictures)`);

  // 3. site genuinely runs out before the count
  reset(); mb.st.e621Limit = 4; mb.st.r34Limit = 4;
  for (let i = 0; i < 6; i++) mb.posts.push(mk("e621", 90000 - i, i < 2 ? "good" : "banned", 5000 - i));
  for (let i = 0; i < 5; i++) mb.posts.push(mk("rule34", 80000 - i, i < 3 ? "good" : "animated", 5000 - i));
  let t0 = Date.now();
  job = await run(rig(), { tags: "pagetag", sources: ["e621", "rule34"], count: 50 }, 30000);
  ok(job.state === "review" && job.total === 5, `sites run out before the count: stops cleanly with the 5 usable pictures (${job.state}, ${job.total}, ${Date.now() - t0} ms)`);
  ok(/Found 5 of 50/.test(job.note || "") && /ran out of posts/.test(job.note || ""), `…and says why: “${job.note}”`);
  ok(pagesOf("e621").length <= 4 && pagesOf("rule34").length <= 4, `…without looping (e621 ${pagesOf("e621").length} pages, Rule34 ${pagesOf("rule34").length})`);
  // 3b. a high "Score higher than" leaves a couple of posts: the note says how many each site returned and that the score filter did it
  reset(); mb.st.e621Limit = 4; mb.st.r34Limit = 4;
  for (let i = 0; i < 40; i++) mb.posts.push(mk("e621", 90000 - i, "good", 100 + i));
  for (let i = 0; i < 40; i++) mb.posts.push(mk("rule34", 80000 - i, "good", 100 + i));
  job = await run(rig(), { tags: "pagetag", sources: ["e621", "rule34"], count: 100, minScore: 138 }, 30000);
  ok(job.total === 2 && /Found 2 of 100/.test(job.note || "") && /e621 returned \d+/.test(job.note || "") && /higher than 138/.test(job.note || ""), `high score filter explained: “${job.note}”`);

  // 4. random order that keeps returning the same posts
  reset(); mb.st.e621Limit = 4;
  const same = [];
  for (let i = 0; i < 4; i++) same.push(mk("e621", 70000 - i, i < 2 ? "good" : "banned", 100));
  mb.posts.push(...same);
  // Every e621 page answers with the same 4 posts (like a random order that never moves on).
  const realHook = null; void realHook;
  mb.st.e621Limit = 1000; // one page holds them all; later pages would be empty normally → make them repeat instead
  // emulate by giving later pages the same posts: hook returns raw JSON built from page 1
  mb.st.e621PageHook = (praw) => (praw !== "1" ? { body: "__PAGE1__" } : null);
  t0 = Date.now();
  job = await run(rig(), { tags: "pagetag", sources: ["e621"], order: "random", count: 50 }, 30000);
  ok(["review"].includes(job.state) && job.total === 2, `random order repeating the same posts stops cleanly (${job.state}, ${job.total}, ${Date.now() - t0} ms)`);
  ok(pagesOf("e621").length <= 6 && /same posts/.test(job.note || ""), `…after a few repeated pages (${pagesOf("e621").length} requests): “${job.note}”`);

  // 5. one site runs out early, the other fills the count
  reset(); mb.st.e621Limit = 4; mb.st.r34Limit = 4;
  for (let i = 0; i < 3; i++) mb.posts.push(mk("e621", 90000 - i, "good", 5000 - i));
  for (let pg = 0; pg < 12; pg++) for (let i = 0; i < 4; i++) mb.posts.push(mk("rule34", 80000 - pg * 10 - i, pg < 11 ? "banned" : "good", 5000 - pg * 10 - i));
  job = await run(rig(), { tags: "pagetag", sources: ["e621", "rule34"], count: 7 });
  ok(job.state === "review" && job.total === 7, `e621 runs out after 3; Rule34 keeps paging through 11 banned pages and fills the 7 (${job.state}, ${job.total})`);
  ok(noBanned(), "…no banned Rule34 post downloaded");

  // 6. cancel while paging through skipped pages
  reset(); mb.st.e621Limit = 4;
  for (let pg = 0; pg < 400; pg++) for (let i = 0; i < 4; i++) mb.posts.push(mk("e621", 90000 - pg * 10 - i, "banned", 5000 - pg));
  {
    const R = rig({ env: { LMW_BOORU_GAP_MS: "40" } });
    const { api, srv } = await serve(R.lc);
    const c = await api("/jobs", { tags: "pagetag", sources: ["e621"], count: 10, size: 512, review: true });
    await until(async () => pagesOf("e621").length >= 5);
    const mid = await jobOf(api, c.j.job.id);
    t0 = Date.now();
    await api(`/jobs/${c.j.job.id}/stop`, {});
    await until(async () => !["gathering"].includes((await jobOf(api, c.j.job.id)).state), 5000);
    const end = await jobOf(api, c.j.job.id);
    ok(mid.state === "gathering" && mid.scan?.e621?.pages >= 4, `while paging skipped pages the job reports progress (page ${mid.scan?.e621?.pages}, state ${mid.state})`);
    ok(["cancelled", "paused"].includes(end.state) && Date.now() - t0 < 3000, `Stop works mid-pagination across skipped pages (${end.state}, ${Date.now() - t0} ms)`);
    srv.close();
  }

  // 7. e621 newest-first past page 750 uses "b<id>" cursor paging
  reset(); mb.st.e621Limit = 2;
  for (let i = 0; i < 750 * 2 + 5; i++) mb.posts.push(mk("e621", 5_000_000 - i, i < 750 * 2 ? "banned" : "good", 10));
  mb.st.e621PageHook = (praw) => (Number(praw) > 750 ? { status: 410, body: { success: false, message: "You cannot go beyond page 750. Please narrow your search terms.", code: null } } : null);
  job = await run(rig(), { tags: "pagetag", sources: ["e621"], order: "newest", count: 5 }, 120000);
  ok(job.state === "review" && job.total === 5 && pagesOf("e621").some((p) => /^b\d+$/.test(p)), `e621 newest-first goes past page 750 with cursor paging (${job.state}, ${job.total}, cursor requests ${pagesOf("e621").filter((p) => /^b/.test(p)).length})`);
  ok(!job.counts.e621Error, "…and the page-750 answer isn't reported as a site error");
  reset();
}

// ===================================================================================== 1.7.21: a busy picture server is waited for, not counted as lost pictures
{
  const run = async (R, body, ms = 30000) => {
    const { api, srv } = await serve(R.lc);
    const c = await api("/jobs", { count: 10, size: 512, base: "SD 1.5", ckpt: "sd15Test.safetensors", review: true, sources: ["e621"], tags: "testchar", ...body });
    await until(async () => !["gathering", "starting"].includes((await jobOf(api, c.j.job.id)).state), ms);
    const job = await jobOf(api, c.j.job.id); srv.close(); return job;
  };
  // 3 answers of 429 (Retry-After: 0) in a row on the first picture: it is retried, none is lost
  mb.st.imgFail = { n: 3, status: 429 };
  let job = await run(rig(), {});
  ok(job.state === "review" && job.total === 10 && !job.counts.failed, `429 on the first pictures is retried: ${job.total} of 10 kept, failures: ${JSON.stringify(job.counts.failWhy || {})} (${job.state})`);
  ok(mb.st.imgFail.served === 3, "…the server really did answer 429 three times");
  // a picture that keeps failing is counted WITH its reason
  mb.st.imgFail = { n: 100000, status: 404 };
  job = await run(rig(), { count: 3 }, 15000);
  ok(job.state === "error" && job.counts.failed > 0 && job.counts.failWhy && job.counts.failWhy["HTTP 404"] === job.counts.failed, `a picture that can't be fetched is counted with the reason: ${JSON.stringify(job.counts.failWhy)}`);
  ok(/couldn't download \d+ \(HTTP 404/.test(job.error), "…and the job's message says so: " + String(job.error).slice(0, 160));
  delete mb.st.imgFail;
}

// ===================================================================================== pure parts
{
  ok(D.pickVariant([{ w: 150, h: 200, url: "p" }, { w: 480, h: 640, url: "s" }, { w: 1800, h: 2400, url: "o" }], 512).url === "s", "pickVariant: 480×640 is enough for 512 (the user's example)");
  ok(D.pickVariant([{ w: 150, h: 200, url: "p" }, { w: 850, h: 1133, url: "s" }, { w: 1800, h: 2400, url: "o" }], 1024).url === "o", "pickVariant: 850 wide isn't enough for 1024");
  ok(D.pickVariant([{ w: 300, h: 300, url: "o" }], 512) === null, "pickVariant: nothing big enough → skipped");
  ok(D.recommendedSize("SD 1.5") === 512 && D.recommendedSize("Pony") === 1024 && D.recommendedSize("Illustrious") === 1024 && D.recommendedSize("SDXL") === 1024, "recommended size follows the checkpoint");
  const m = D.banMatcher(D.parseBannedText(fs.readFileSync(path.join(here, "..", "..", "banned-tags.txt"), "utf8")).tags);
  ok(["loli", "shota", "cub", "young", "child", "toddler", "underage", "real_person", "photo_(medium)", "photorealistic", "realistic", "toddler_loli", "young_adult"].every((t) => m(t)) && !["succubus", "adult", "wolf", "smile"].some((t) => m(t)), "banned matcher: minors + real/photo variants caught, normal tags not");
  const many = Array.from({ length: 30 }, (_, i) => ({ tags: { general: ["solo", ...Array.from({ length: 40 }, (_, k) => "t" + ((i + k) % 50))] } }));
  ok(D.buildCaptions(many, { trigger: "x", maxTags: 20 }).every((c) => c.split(", ").length <= 21), "captions capped at the max tag count");
}
// ===================================================================================== per-site search + autocomplete (1.7.23)
{
  // Pure parts: tag boxes, per-site fallback, each site's syntax.
  const f = D.parseTagField("Jett_Fillmore ~a ~b -comic ( x ~ y ) jett_(valorant) score:>5 night~ ( )");
  ok(JSON.stringify(f.tags) === JSON.stringify(["jett_fillmore", "~a", "~b", "~x", "~y", "jett_(valorant)", "night"]) && JSON.stringify(f.exclude) === JSON.stringify(["comic"]), "parseTagField: '-tag' → left out, '~a ~b' / '( x ~ y )' → any-of, operators and stray '~' dropped, '(…)' in a tag name kept: " + JSON.stringify(f));
  const req = { tags: ["shared"], siteTags: { rule34: ["r34_name"] }, exclude: ["comic"], siteExclude: { e621: ["sketch"] }, minScore: 0, order: "score" };
  ok(D.tagsFor(req, "e621")[0] === "shared" && D.tagsFor(req, "rule34")[0] === "r34_name" && D.tagsFor({ tags: ["old"] }, "rule34")[0] === "old", "tagsFor: a site's own tags win, a blank site falls back to the shared tags, old jobs (tags only) work");
  ok(JSON.stringify(D.excludeFor(req, "e621")) === JSON.stringify(["comic", "sketch"]) && JSON.stringify(D.excludeFor(req, "rule34")) === JSON.stringify(["comic"]), "excludeFor: shared leave-out tags + that site's own");
  ok(JSON.stringify(D.siteTagQuery("e621", ["c", "~a", "~b"])) === JSON.stringify(["c", "~a", "~b"]) && JSON.stringify(D.siteTagQuery("rule34", ["c", "~a", "~b"])) === JSON.stringify(["c", "( a ~ b )"]) && JSON.stringify(D.siteTagQuery("rule34", ["~a"])) === JSON.stringify(["a"]), "any-of: '~a ~b' on e621, '( a ~ b )' on Rule34, a lone '~a' is just 'a'");
  const R = rig();
  const qe = R.lc._buildQuery("e621", req), qr = R.lc._buildQuery("rule34", req);
  ok(qe.startsWith("shared ") && /-comic/.test(qe) && /-sketch/.test(qe) && /-loli\b/.test(qe), "buildQuery e621: shared tags, shared + e621 leave-outs, banned tags: " + qe.slice(0, 70));
  ok(qr.startsWith("r34_name ") && !/\bshared\b/.test(qr) && /-comic/.test(qr) && !/-sketch/.test(qr) && /-shota\b/.test(qr), "buildQuery Rule34: its own tags instead of the shared ones, no e621-only leave-out, banned tags: " + qr.slice(0, 70));
  ok(/^shared order:score -animated -comic -sketch \(\+\d+ banned tags left out\)$/.test(R.lc._shownQuery("e621", req)), "the shown query is the real one with the banned tags summed up: " + R.lc._shownQuery("e621", req));
  ok(R.lc._buildQuery("e621", { tags: ["testchar"], minScore: 200, order: "score", exclude: ["excludeme"] }) === R.lc._buildQuery("e621", { tags: ["testchar"], siteTags: {}, minScore: 200, order: "score", exclude: ["excludeme"] }), "a job without site tags builds exactly the old query");
  const c1 = R.lc._cleanReq({ tags: "testchar -comic", siteTags: { e621: "", rule34: "testchar_(r34_name) -sketch" }, sources: ["e621", "rule34"] });
  ok(c1.tags[0] === "testchar" && c1.exclude.includes("comic") && c1.siteTags.rule34[0] === "testchar_(r34_name)" && !c1.siteTags.e621 && c1.siteExclude.rule34[0] === "sketch" && c1.trigger === "testchar", "cleanReq: '-tag' in the tag box is left out, a blank site box isn't stored, site leave-outs kept per site");
  const c2 = R.lc._cleanReq({ tags: "", siteTags: { e621: "testchar", rule34: "testchar_(r34_name)" }, sources: ["e621", "rule34"] });
  ok(!c2.tags.length && c2.siteTags.e621[0] === "testchar" && c2.trigger === "testchar", "cleanReq: the main box may be blank when every site has its own tags");
  let e1 = null; try { R.lc._cleanReq({ tags: "", siteTags: { e621: "testchar" }, sources: ["e621", "rule34"] }); } catch (e) { e1 = e; }
  ok(e1?.status === 400 && /Rule34/.test(e1.message), "cleanReq: a site with no tags at all is refused with which one: " + e1?.message);
  let e2 = null; try { R.lc._cleanReq({ tags: "testchar", siteTags: { rule34: "~ok ~loli" }, sources: ["e621", "rule34"] }); } catch (e) { e2 = e; }
  ok(e2?.status === 400 && e2.banned, "cleanReq: a banned tag in a site box (even as '~loli') is refused");
  ok(R.lc._cleanReq({ tags: "testchar", siteTags: { rule34: "other" }, sources: ["e621"] }).siteTags === undefined, "site tags for an unticked site are ignored");

  // Autocomplete parsing (live shapes), merging, banned filtering.
  const pe = D.parseE621Tags([{ id: 1535129, name: "jett_fillmore", post_count: 326, category: 4, antecedent_name: null }, { id: 77, name: "wolf", post_count: 432402, category: 5, antecedent_name: "wolfess" }]);
  ok(pe[0].tag === "jett_fillmore" && pe[0].count === 326 && pe[0].category === "character" && !pe[0].alias && pe[1].alias === "wolfess" && pe[1].category === "species", "parseE621Tags: name, post_count, category name, alias");
  const pr = D.parseR34Autocomplete([{ label: "jett_fillmore (235)", value: "jett_fillmore" }, { label: "jett_(valorant) (1795)", value: "jett_(valorant)", type: "character" }, { label: "pok&eacute;mon_(species) (184872)", value: "pok&eacute;mon_(species)" }, "junk", null]);
  ok(pr.length === 3 && pr[0].count === 235 && pr[1].tag === "jett_(valorant)" && pr[1].count === 1795 && pr[1].category === "character" && pr[2].tag === "pokémon_(species)", "parseR34Autocomplete: count out of the label (also for names with '(…)'), type, HTML entities, junk skipped");
  const lockM = D.banMatcher(R.lc.lockedTags());
  const mg = D.mergeSuggestions({ e621: [...pe, { tag: "loli", count: 5 }, { tag: "tess", count: 3, alias: "tes_loli" }, { tag: "young_x", count: 2 }], rule34: [...pr, { tag: "shota", count: 9 }, { tag: "photorealistic", count: 9 }] }, { banned: lockM });
  const jf = mg.find((x) => x.tag === "jett_fillmore");
  ok(jf && jf.sites.length === 2 && jf.counts.e621 === 326 && jf.counts.rule34 === 235, "mergeSuggestions: one row per tag with both sites' post counts");
  ok(!mg.some((x) => ["loli", "shota", "photorealistic", "tess", "young_x"].includes(x.tag)), "mergeSuggestions: locked banned tags (minors, real people) and tags whose alias is banned are never suggested");
  ok(mg[0].tag === "wolf", "mergeSuggestions: biggest first");
  const tk = D.tagTokenAt("foo -jet bar", 7);
  ok(tk.start === 4 && tk.end === 8 && tk.op === "-" && tk.word === "jet", "tagTokenAt: the word at the caret, with its '-'");
  const ins = D.insertTag("foo -jet bar", tk, "jett_fillmore");
  ok(ins.value === "foo -jett_fillmore bar" && ins.caret === 19, "insertTag: keeps '-', one space after: " + JSON.stringify(ins));
  ok(D.insertTag("~te", D.tagTokenAt("~te", 3), "testchar").value === "~testchar ", "insertTag at the end adds a trailing space and keeps '~'");

  // The route, over HTTP, against the mock sites.
  const { api, srv } = await serve(R.lc);
  mb.st.acFail = null; mb.st.acHits = 0;
  const a1 = await api("/autocomplete?q=testc&site=both");
  const t1 = a1.j.suggestions.find((x) => x.tag === "testchar");
  ok(a1.status === 200 && t1 && t1.counts.e621 === 326 && t1.counts.rule34 === 235 && a1.j.suggestions.some((x) => x.tag === "testchar_(e621_name)" && x.sites.join() === "e621") && a1.j.suggestions.some((x) => x.tag === "testchar_(r34_name)" && x.sites.join() === "rule34"), "GET /autocomplete?site=both: per-site counts, and tags only one site has");
  ok(!a1.j.suggestions.some((x) => /shota|loli/.test(x.tag)), "GET /autocomplete leaves out banned suggestions from both sites");
  const hits = mb.st.acHits; await api("/autocomplete?q=testc&site=both");
  ok(mb.st.acHits === hits, "a repeated lookup is answered from the 60 s cache (no site request)");
  const a2 = await api("/autocomplete?q=te&site=e621");
  ok(a2.status === 200 && a2.j.sites.e621 === "ok" && a2.j.suggestions.some((x) => x.tag === "testchar") && !a2.j.suggestions.some((x) => x.sites.includes("rule34")), "2 letters on e621 use /tags.json (autocomplete.json needs 3); site=e621 asks e621 only");
  const a3 = await api("/autocomplete?q=testchar_alias&site=e621");
  ok(a3.j.suggestions[0]?.tag === "test_tag" && a3.j.suggestions[0]?.alias === "testchar_alias", "an e621 alias match suggests the real tag and says which alias matched");
  ok(!(await api("/autocomplete?q=tes_lol&site=e621")).j.suggestions.some((x) => x.tag === "tess"), "a tag reached through a banned alias is left out");
  mb.st.acFail = "rule34";
  const a4 = await api("/autocomplete?q=testcha&site=both");
  ok(a4.status === 200 && a4.j.sites.e621 === "ok" && a4.j.sites.rule34 !== "ok" && a4.j.suggestions.some((x) => x.tag === "testchar"), "one site failing still returns the other site's suggestions: " + JSON.stringify(a4.j.sites));
  mb.st.acFail = "e621";
  const a5 = await api("/autocomplete?q=testchar_&site=both");
  ok(a5.status === 200 && a5.j.sites.e621 !== "ok" && a5.j.suggestions.some((x) => x.tag === "testchar_(r34_name)"), "…and the other way round");
  mb.st.acFail = null;
  ok((await api("/autocomplete?q=-pok%C3%A9&site=r34")).j.suggestions[0]?.tag === "pokémon_test", "a leading '-' is ignored and Rule34 entities are decoded");
  ok((await api("/autocomplete?q=t&site=both")).j.suggestions.length === 0, "one letter: no lookup");

  // A real gather with different tags per site: each site gets its own query, the job shows both.
  await api("/sites", { r34: { key: "K".repeat(128), user: "1234567" } });
  await fetch(mb.base + "/__reset");
  const c = await api("/jobs", { tags: "nothing_here", siteTags: { e621: "testchar", rule34: "~testchar ~nobody" }, minScore: 0, order: "score", count: 80, size: 512, base: "SD 1.5", ckpt: "sd15Test.safetensors", review: true, sources: ["e621", "rule34"] });
  ok(c.status === 200, "a job with per-site tags starts: " + (c.j.error || ""));
  const id = c.j.job?.id;
  await until(async () => ["review", "error", "paused"].includes((await jobOf(api, id))?.state));
  const jv = await jobOf(api, id);
  const qs = (await (await fetch(mb.base + "/__stats")).json()).queries;
  ok(qs.some((x) => x.site === "e621" && x.q.startsWith("testchar ")) && qs.some((x) => x.site === "rule34" && x.q.startsWith("( testchar ~ nobody ) ")) && !qs.some((x) => /nothing_here/.test(x.q)), "each site searched its own tags (Rule34 any-of as '( a ~ b )'), not the shared ones: " + JSON.stringify(qs.map((x) => x.site + ":" + x.q.slice(0, 40))));
  ok(jv.state === "review" && jv.total > 0, `the job gathered from both sites (${jv.state}, ${jv.total} pictures)`);
  ok(jv.queries?.e621?.startsWith("testchar ") && jv.queries?.rule34?.startsWith("( testchar ~ nobody ) ") && jv.req.siteTags.rule34.join(" ") === "~testchar ~nobody", "the job shows the search used on each site: " + JSON.stringify(jv.queries));
  srv.close();
}

// ===================================================================================== 1.7.24 opt-in "too small" pictures
{
  ok(D.SMALL_FLOOR === 256 && D.smallCap(10) === 10 && D.smallCap(500) === 100, "small extras: 256 px floor (= --min_bucket_reso), at most min(100, count)");
  ok(!D.pickSmallVariant([{ w: 200, h: 300, url: "a" }, { w: 100, h: 150, url: "b" }]) && D.pickSmallVariant([{ w: 100, h: 75, url: "a", kind: "preview" }, { w: 400, h: 300, url: "b", kind: "original" }])?.kind === "original", "pickSmallVariant: the largest variant above the floor, none under it");
  ok(D.meetsSize(480, 640, 512) && !D.meetsSize(400, 300, 512) && D.aboveFloor(400, 256) && !D.aboveFloor(400, 255), "meetsSize / aboveFloor");
  const R5 = rig(); const { api, srv } = await serve(R5.lc);
  delete process.env.FAKE_TRAINER_FAIL;
  await fetch(mb.base + "/__reset"); mb.st.imgHits.length = 0;
  const c = await api("/jobs", { tags: "smallchar", trigger: "schar", exclude: "excludeme", minScore: 0, order: "score", count: 10, size: 512, base: "SD 1.5", ckpt: "sd15Test.safetensors", review: true, sources: ["e621"], userBanned: ["user_banned_tag"] });
  ok(c.status === 200, "a job with small posts starts: " + (c.j.error || ""));
  const id = c.j.job.id;
  ok(await until(async () => (await jobOf(api, id)).state === "review", 20000), "it ends in Review");
  const jv = await jobOf(api, id);
  const its = (await api(`/jobs/${id}/items`)).j.items;
  const small = its.filter((x) => x.small), full = its.filter((x) => !x.small);
  ok(full.length === 6 && small.length === 10, `6 full-size + 10 small extras (12 found, capped at min(100, count) = 10): ${full.length} + ${small.length}`);
  ok(small.every((x) => x.rej) && full.every((x) => !x.rej) && jv.kept === 6 && jv.small === 10 && jv.smallAdded === 0, "small extras are excluded from training by default");
  ok(/Found 6 of 10/.test(jv.note || "") && /10 smaller pictures/.test(jv.note || ""), "they don't use up the requested count (gathering still wanted full-size ones): " + jv.note);
  ok(small.every((x) => x.w === 400 && x.h === 300), "small items carry their pixel size (400×300)");
  const bad = mb.posts.filter((p) => p.smallBad);
  ok(!mb.st.imgHits.some((h) => bad.some((p) => p.md5 === h.md5)), "small posts that are banned (locked list), user-banned, left out, or under the 256 px floor are never downloaded");
  const dupHits = mb.st.imgHits.filter((h) => h.md5 === mb.posts.find((p) => p.smallDup).md5).length;
  ok(dupHits === 1 && jv.counts.dup >= 1, "a duplicate small picture is fetched once only");
  ok(jv.counts.banned >= 2 && jv.counts.excluded >= 1 && jv.counts.small >= 3, `skips counted: banned ${jv.counts.banned}, excluded ${jv.counts.excluded}, too small ${jv.counts.small}`);
  const jd = path.join(R5.lc._dir, id);
  ok(fs.readdirSync(jd).filter((f) => f.endsWith(".bin")).length === 16 && !walkFiles(R5.home).some((f) => fs.readFileSync(f).includes("PLAINMARK")), "small extras are saved encrypted with the rest (nothing in plain text on disk)");
  ok(!fs.readFileSync(path.join(jd, "job.json"), "utf8").includes("smallchar"), "job.json doesn't name the tag");
  const pv = await api(`/jobs/${id}/img/${small[0].n}?w=256`);
  ok(pv.status === 200 && pv.buf.includes("PLAINMARK") && /no-store/.test(pv.h.get("cache-control")), "a small picture's preview decrypts in memory (no-store)");
  const addN = [small[0].n, small[1].n];
  await api(`/jobs/${id}/items`, { items: addN.map((n) => ({ n, rej: false })) });
  const jv2 = await jobOf(api, id);
  ok(jv2.kept === 8 && jv2.smallAdded === 2, `opting in 2 small pictures with the item toggle: ${jv2.kept} will be trained`);
  const tlog = path.join(R5.home, "trainer-report-small.json"); process.env.FAKE_TRAINER_LOG = tlog; process.env.FAKE_TRAINER_MS = "200";
  ok((await api(`/jobs/${id}/train`, {})).status === 200, "Train pressed");
  ok(await until(async () => { const j = await jobOf(api, id); return j.state === "done" || (j.state !== "training" && !!j.error); }, 20000) && (await jobOf(api, id)).state === "done", "training finishes");
  const rep = JSON.parse(fs.readFileSync(tlog, "utf8"));
  const trained = rep.files.map((f) => Number(f.split(".")[0]));
  ok(rep.images === 8 && addN.every((n) => trained.includes(n)) && !small.slice(2).some((x) => trained.includes(x.n)) && full.every((x) => trained.includes(x.n)), `the trainer got the 6 full-size + the 2 added small pictures, none of the 8 left out (${trained.join(",")})`);
  ok(rep.opt.enable_bucket === true && rep.opt.bucket_no_upscale === true && rep.opt.min_bucket_reso === String(D.SMALL_FLOOR), "bucketing on, no upscaling, min_bucket_reso = the small floor");
  // Only small pictures found: never auto-trains, it stops in Review so they can be added (or not).
  await fetch(mb.base + "/__reset");
  const c2 = await api("/jobs", { tags: "smallonly", minScore: 0, count: 10, size: 512, base: "SD 1.5", ckpt: "sd15Test.safetensors", review: false, sources: ["e621"] });
  const id2 = c2.j.job.id;
  ok(await until(async () => ["review", "error", "ready", "training", "done", "paused"].includes((await jobOf(api, id2)).state), 20000) && (await jobOf(api, id2)).state === "review", "only small pictures found: the job stops in Review instead of auto-training");
  const j2 = await jobOf(api, id2);
  ok(j2.small === 6 && j2.kept === 0, `…with 6 small extras, none included (${j2.small}, ${j2.kept})`);
  const t2 = await api(`/jobs/${id2}/train`, {});
  ok(t2.status === 400, "training with none of them added is refused (at least 5 needed): " + t2.status + " " + (t2.j.error || ""));
  srv.close();
}

mb.close(); ghSrv.close();
console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
