// Helper 1.7.5: LoRA downloads end to end on the PC. ONE request (POST /api/loras/get) resolves the version, downloads
// from (mock) Civitai / Hugging Face, verifies, files, registers and pushes progress on /api/runs/watch.
// Covers: one-request start, push events (throttled), disconnect + reattach, dedupe (clientId, version, already
// installed), resume after a mid-way failure (Range + backoff), cancel, hash mismatch, version that fits the checkpoint,
// API key needed, disk space / permission errors, two at a time, HF file pick, image-tool list refresh, privacy of logs.
// node agent-server/test/loradownload.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeLoras } from "../loras.js";
import { startMockCivitai } from "./mock-civitai.mjs";
import { startMockComfy } from "./mock-comfy.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(40); } return false; };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const nolog = { info() {}, warn() {} };

const civ = await startMockCivitai(0);
const ctl = async (o) => fetch(`${civ.base}/__ctl?set=${encodeURIComponent(JSON.stringify(o))}`).then((r) => r.json());
const hitsOf = (re) => civ.st.hits.filter((h) => re.test(h)).length;
const baseEnv = { LMW_CIVITAI_BASE: civ.base, LMW_HF_BASE: civ.base, LMW_LORA_TEST_HOSTS: `127.0.0.1:${civ.port}`, LMW_LORA_DL_BACKOFF_MS: "40", LMW_LORA_DL_STALL_MS: "4000", LMW_LORA_MIN_FREE: "1024" };

// =====================================================================================================
// A. the real helper process: HTTP, push stream, disconnect + reattach
// =====================================================================================================
const cdir = tmp("lmw-dlcomfy-"); const comfy = await startMockComfy(0, { dir: cdir });
const hhome = tmp("lmw-dlhelper-"), hl = path.join(hhome, "loras"); fs.mkdirSync(hl);
fs.writeFileSync(path.join(hhome, "config.json"), JSON.stringify({ token: "dl-token", workspaceRoots: [hhome], browser: { enabled: false }, loras: { dir: hl } }));
const port = await freePort();
const helper = spawn(process.execPath, [path.join(here, "..", "server.js"), "--port", String(port), "--config", path.join(hhome, "config.json"), "--comfyui-url", `http://127.0.0.1:${comfy.port}`, "--origin", "http://localhost:9999", "--no-sillytavern"], { env: { ...process.env, ...baseEnv, LMW_LORA_MIN_FREE: "1024" }, stdio: ["ignore", "pipe", "pipe"] });
let out = ""; helper.stdout.on("data", (d) => (out += d)); helper.stderr.on("data", (d) => (out += d));
await until(() => /rig helper v1\./.test(out), 8000);
const H = `http://127.0.0.1:${port}`;
const api = async (p, body, tok = "dl-token") => { const r = await fetch(H + p, { method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {} return { status: r.status, j }; };
let posts = 0;
const start = async (b) => { posts++; return api("/api/loras/get", b); };
// A watch stream client (what the page holds open).
function watch() {
  const ac = new AbortController(); const ev = []; let bytes = 0;
  const done = (async () => {
    try {
      const r = await fetch(H + "/api/runs/watch", { headers: { Authorization: "Bearer dl-token" }, signal: ac.signal });
      const rd = r.body.getReader(), dec = new TextDecoder(); let buf = "";
      for (;;) { const { value, done } = await rd.read(); if (done) break; bytes += value.length; buf += dec.decode(value, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const d = b.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join(""); if (d) { try { const o = JSON.parse(d); if (o.type === "dl") ev.push({ ...o, t: Date.now() }); } catch {} } } }
    } catch {}
  })();
  return { ev, stop: () => ac.abort(), done, get bytes() { return bytes; } };
}
const jobEv = (w, id) => w.ev.flatMap((e) => e.jobs || []).filter((j) => j.id === id);

ok((await fetch(H + "/health").then((r) => r.json())).loraDownloads === true, "/health advertises loraDownloads");
ok((await api("/api/loras")).j.loraDl === true, "the library answer says loraDl");
ok((await api("/api/loras/get", { src: "civitai", id: "101" }, "wrong")).status === 401, "start needs the helper token");

// ---- A1: one request does everything
let w1 = watch(); await sleep(300);
ok(w1.ev[0]?.full === true && Array.isArray(w1.ev[0].jobs), "a new watch stream starts with a small dl snapshot");
await api("/api/loras/categories", { add: "Styles" });
await ctl({ delayMs: 40, chunk: 16384 });
const hits0 = civ.st.hits.length, p0 = posts;
const s1 = await start({ src: "civitai", id: "101", categories: ["Styles"], clientId: "press-0001-aaaa" });
ok(s1.status === 200 && s1.j.ok && s1.j.job?.id && ["queued", "downloading"].includes(s1.j.job.state), "ONE POST /api/loras/get starts the download (job answered at once)");
const id1 = s1.j.job.id;
ok(await until(() => jobEv(w1, id1).some((e) => e.state === "done"), 15000), "…and the done event arrives on the watch stream");
const evs1 = jobEv(w1, id1);
ok(posts - p0 === 1, "the page-side count: exactly 1 request to start");
ok(evs1.some((e) => e.state === "queued" || e.state === "downloading") && evs1.some((e) => e.state === "verifying") && evs1.at(-1).state === "done", "events: downloading → verifying → done: " + [...new Set(evs1.map((e) => e.state))].join(">"));
const prog = evs1.filter((e) => e.state === "downloading" && e.total);
ok(prog.length >= 1 && prog.every((e) => e.got <= e.total), "progress events carry got/total (" + prog.length + " ticks)");
const tt = w1.ev.filter((e) => e.jobs?.[0]?.id === id1 && e.jobs[0].state === "downloading").map((e) => e.t);
ok(tt.every((t, i) => i === 0 || t - tt[i - 1] >= 800), "progress is throttled (≥ ~1 s apart)");
const dn = evs1.at(-1);
ok(dn.item?.id === sha(civ.files["1001"]) && dn.item.civitai?.modelId === 101 && dn.item.categories.includes("Styles") && dn.item.preview === true, "done event carries the slim library row: civitai model id, category, preview");
ok(dn.item.triggers.some((t) => /pixel hero/i.test(t.w)) && dn.item.base === "SDXL", "trigger words + base from Civitai");
ok(fs.existsSync(path.join(hl, "pixel_hero.safetensors")) && sha(fs.readFileSync(path.join(hl, "pixel_hero.safetensors"))) === sha(civ.files["1001"]), "file saved in the loras folder, bytes intact");
ok(!fs.existsSync(path.join(hl, ".lmw-downloads", "pixel_hero.safetensors.part")), "no leftover .part");
const pv = await fetch(`${H}/api/loras/preview/${dn.item.id}?w=450`, { headers: { Authorization: "Bearer dl-token" } });
ok(pv.status === 200 && /image\//.test(pv.headers.get("content-type")), "preview stored on the PC and served (?w= downscaled)");
ok(hitsOf(/^\/api\/v1\/models\/101/) === 1 && civ.st.hits.slice(hits0).every((h) => !/by-hash/.test(h)), "the helper asked Civitai for the model once (no by-hash lookup needed)");
const small = JSON.stringify(w1.ev).length;
ok(small < 6000, `the whole stream for one download is small (${small} bytes of events)`);
const lst = (await api("/api/loras")).j;
ok(lst.items.some((i) => i.file === "pixel_hero.safetensors" && i.categories.includes("Styles")), "library lists it in the chosen category");

// ---- A2: dedupe
const dupSame = await start({ src: "civitai", id: "101", clientId: "press-0001-aaaa" });
ok(dupSame.j.deduped === true && dupSame.j.job.id === id1, "same clientId again → the same job, nothing new");
const dupDone = await start({ src: "civitai", id: "101", categories: ["Pokemon_feral"], clientId: "press-0002-bbbb" });
ok(dupDone.j.already === true && dupDone.j.item?.id === sha(civ.files["1001"]), "already downloaded (same file hash) → 'already' with the library row");
const dl101 = hitsOf(/^\/cdn\/1001/);
ok(dl101 === 1, "…and the file was fetched only once (" + dl101 + ")");
ok((await api("/api/loras")).j.items.find((i) => i.file === "pixel_hero.safetensors").categories.includes("Pokemon_feral"), "…the category was still added");

// ---- A3: disconnect + reattach mid-download
await ctl({ delayMs: 60, chunk: 8192 });
const s3 = await start({ src: "civitai", id: "105", clientId: "press-0003-cccc" });
const id3 = s3.j.job.id;
w1.stop(); // the phone drops off
await sleep(700);
const w2 = watch();
await until(() => w2.ev.length > 0, 3000);
const snap = w2.ev[0];
const sj = (snap.jobs || []).find((j) => j.id === id3);
ok(snap.full && sj && ["downloading", "queued", "verifying", "done"].includes(sj.state), "a reattached stream's first event shows the job (" + sj?.state + ", " + sj?.got + "/" + sj?.total + ")");
ok(sj && sj.state === "downloading" && sj.got > 0, "…still running with bytes so far (it never depended on the page)");
ok(await until(() => jobEv(w2, id3).some((e) => e.state === "done"), 20000), "…and finishes with the page reattached");
ok(sha(fs.readFileSync(path.join(hl, "big_fx.safetensors"))) === sha(civ.files["1005"]), "file intact after the page dropped off");
const sj2 = await start({ src: "civitai", id: "105", clientId: "press-0099-zzzz" });
ok(sj2.j.already === true, "a fresh press after it finished → already installed");

// ---- A4: hash mismatch
await ctl({ delayMs: 0, corrupt: { "1003": true } });
const s4 = await start({ src: "civitai", id: "103", versionId: "1003", clientId: "press-0004-dddd" });
ok(await until(() => jobEv(w2, s4.j.job.id).some((e) => e.state === "error"), 10000), "corrupted file → the job fails");
const e4 = jobEv(w2, s4.j.job.id).find((e) => e.state === "error");
ok(/SHA256 didn't match/.test(e4.error) && !fs.existsSync(path.join(hl, "twin_style.safetensors")) && !fs.existsSync(path.join(hl, ".lmw-downloads", "twin_style.safetensors.part")), "hash mismatch: plain message, file and .part deleted, nothing in the library");
await ctl({ corrupt: {} });
// pressing again after the failure retries the same job (key dedupe) and succeeds
const s4b = await start({ src: "civitai", id: "103", versionId: "1003", clientId: "press-0005-eeee" });
ok(s4b.j.deduped && s4b.j.resumed && s4b.j.job.id === s4.j.job.id, "press again after a failure → the same job is retried");
ok(await until(() => jobEv(w2, s4.j.job.id).filter((e) => e.state === "done").length >= 1, 10000), "…and now it lands");

// ---- A5: image-tool list refresh
const cat = (await api("/api/images/loras?ckpt=")).j.text || "";
ok(/pixel/i.test(cat) && /big/i.test(cat) && /twin/i.test(cat), "the image tool's LoRA list already includes the new downloads");
w2.stop();

// ---- A6: privacy of the helper console
const lorLines = out.split("\n").filter((l) => /\[loras\]/.test(l));
ok(lorLines.length > 0 && lorLines.every((l) => !/https?:\/\//.test(l) && !/test-civitai-key/.test(l) && !/sig=/.test(l)), "console: only LoRA names and statuses, no URLs or keys (" + lorLines.length + " lines)");
helper.kill(); await sleep(200);

// =====================================================================================================
// B. in-process: resume after failure, cancel, concurrency, fit, key, disk, permissions, HF
// =====================================================================================================
function mk(over = {}) {
  const home = tmp("lmw-dlb-"), ldir = path.join(home, "loras"); fs.mkdirSync(ldir, { recursive: true });
  const cfg = { loras: { dir: ldir, ...(over.cfg || {}) } };
  const L = makeLoras({ cfg, save() {}, dir: home, env: { ...baseEnv, ...(over.env || {}) }, log: nolog });
  return { L, ldir, home, cfg };
}
const waitState = (L, id, st, ms = 15000) => until(() => { const j = L._jobs.get(id); return j && (Array.isArray(st) ? st : [st]).includes(j.state); }, ms);

// ---- B1: resume after a mid-way failure (Range + backoff)
{
  const { L, ldir } = mk(); await L.list();
  civ.st.ranges.length = 0;
  await ctl({ delayMs: 5, chunk: 16384, failAfter: 100000, failTimes: 2, noRange: false });
  const evs = []; L.onDl((e) => evs.push(...e.jobs));
  const r = await L.get({ src: "civitai", id: "105", clientId: "resume-0001-xxxx" });
  ok(await waitState(L, r.job.id, ["done", "error"], 20000) && L._jobs.get(r.job.id).state === "done", "network failure mid-way (twice) → the download resumes and completes");
  ok(sha(fs.readFileSync(path.join(ldir, "big_fx.safetensors"))) === sha(civ.files["1005"]), "resumed file is byte-identical (hash verified)");
  ok(civ.st.ranges.length >= 2 && civ.st.ranges.every((x) => /^bytes=\d+-$/.test(x)) && Number(/\d+/.exec(civ.st.ranges[0])[0]) >= 100000, "resumed with Range requests: " + civ.st.ranges.join(" "));
  ok(evs.some((e) => /retrying/i.test(e.note || "")), "the card is told it is reconnecting (note on the push event)");
  // server ignores Range → restart from 0, still ends intact
  await ctl({ failAfter: 60000, failTimes: 1, noRange: true });
  const { L: L2, ldir: d2 } = mk(); await L2.list();
  const r2 = await L2.get({ src: "civitai", id: "105" });
  ok(await waitState(L2, r2.job.id, ["done", "error"], 20000) && L2._jobs.get(r2.job.id).state === "done" && sha(fs.readFileSync(path.join(d2, "big_fx.safetensors"))) === sha(civ.files["1005"]), "server without Range support → restarts from 0 and still ends intact");
  // retries run out → plain error, part kept for a later retry
  await ctl({ failAfter: 20000, failTimes: 999, noRange: false });
  const { L: L3 } = mk({ env: { LMW_LORA_DL_RETRIES: "2" } }); await L3.list();
  const r3 = await L3.get({ src: "civitai", id: "105" });
  ok(await waitState(L3, r3.job.id, ["done", "error"], 20000) && L3._jobs.get(r3.job.id).state === "error" && /./.test(L3._jobs.get(r3.job.id).error), "keeps failing → gives up with a message after the retries: " + L3._jobs.get(r3.job.id).error);
  await ctl({ failAfter: 0, failTimes: 0 });
  L3.jobAction(r3.job.id, "resume");
  ok(await waitState(L3, r3.job.id, ["done", "error"], 20000) && L3._jobs.get(r3.job.id).state === "done", "Retry later continues from the saved partial file");
  // a 503 burst is retried too
  await ctl({ status: 503, statusTimes: 2 });
  const { L: L4 } = mk(); await L4.list();
  const r4 = await L4.get({ src: "civitai", id: "101" });
  ok(await waitState(L4, r4.job.id, ["done", "error"], 20000) && L4._jobs.get(r4.job.id).state === "done", "HTTP 503 twice → retried with backoff → done");
}

// ---- B2: cancel
{
  const { L, ldir } = mk(); await L.list();
  await ctl({ delayMs: 80, chunk: 8192, failAfter: 0, failTimes: 0, status: 0 });
  const evs = []; L.onDl((e) => evs.push(...e.jobs));
  const r = await L.get({ src: "civitai", id: "105" });
  await until(() => (L._jobs.get(r.job.id).got || 0) > 30000, 8000);
  L.jobAction(r.job.id, "discard");
  await sleep(500);
  ok(!L._jobs.has(r.job.id) && evs.some((e) => e.id === r.job.id && e.state === "cancelled"), "cancel: stops, job removed, a 'cancelled' event is pushed");
  ok(!fs.existsSync(path.join(ldir, ".lmw-downloads", "big_fx.safetensors.part")) && !fs.existsSync(path.join(ldir, "big_fx.safetensors")), "cancel: partial file deleted, nothing in the library");
  await sleep(300);
  ok(civ.st.active === 0, "cancel: the connection to Civitai was closed");
  // pause keeps the partial, resume finishes
  const r2 = await L.get({ src: "civitai", id: "105" });
  await until(() => (L._jobs.get(r2.job.id).got || 0) > 30000, 8000);
  L.jobAction(r2.job.id, "cancel"); await waitState(L, r2.job.id, "paused", 5000);
  ok(L._jobs.get(r2.job.id).state === "paused" && fs.existsSync(path.join(ldir, ".lmw-downloads", "big_fx.safetensors.part")), "pause keeps the partial file");
  await ctl({ delayMs: 0 });
  L.jobAction(r2.job.id, "resume");
  ok(await waitState(L, r2.job.id, ["done", "error"], 15000) && L._jobs.get(r2.job.id).state === "done", "resume after pause completes");
}

// ---- B3: two at a time
{
  const { L } = mk(); await L.list();
  civ.st.maxActive = 0;
  await ctl({ delayMs: 60, chunk: 16384 });
  const a = await L.get({ src: "civitai", id: "105" });
  const b = await L.get({ src: "civitai", id: "101" });
  const c = await L.get({ src: "civitai", id: "103", versionId: "1003" });
  await sleep(300);
  const st = [a, b, c].map((x) => L._jobs.get(x.job.id).state);
  ok(st.filter((s) => s === "downloading").length === 2 && st.filter((s) => s === "queued").length === 1, "three presses: two download, one waits (" + st.join(",") + ")");
  ok(await until(() => [a, b, c].every((x) => L._jobs.get(x.job.id).state === "done"), 30000), "all three finish");
  ok(civ.st.maxActive <= 2, "never more than 2 connections at once (max " + civ.st.maxActive + ")");
  await ctl({ delayMs: 0 });
}

// ---- B4: the version that fits the checkpoint
{
  const { L, ldir } = mk(); await L.list();
  const a = await L.get({ src: "civitai", id: "103", base: "SDXL" });
  ok(a.job.vid === "1003" && /SDXL/.test(a.note || ""), "model with two versions + SDXL checkpoint → the SDXL version (not the newest): " + a.note);
  await waitState(L, a.job.id, ["done", "error"]);
  const b = await L.get({ src: "civitai", id: "103", base: "Pony" });
  ok(b.job.vid === "1004", "…and with a Pony checkpoint → the Pony version");
  await waitState(L, b.job.id, ["done", "error"]);
  ok(fs.existsSync(path.join(ldir, "twin_style.safetensors")) && fs.existsSync(path.join(ldir, "twin_style_v1004.safetensors")), "same file name in two versions → the second is saved with its version id, nothing overwritten");
  const c = await L.get({ src: "civitai", id: "103" });
  ok(c.already === true || c.deduped === true, "no hint, both installed → nothing downloaded again");
  const items = (await L.list()).items.filter((i) => /twin/.test(i.name));
  ok(items.length === 2 && items.every((i) => i.civitai?.modelId === 103), "both are registered with Civitai model id 103 (the one-per-character check uses it)");
  const { L: L2 } = mk(); await L2.list();
  const d = await L2.get({ src: "civitai", id: "103" });
  ok(d.job.vid === "1004", "no checkpoint hint → the newest version");
  L2.jobAction(d.job.id, "discard");
}

// ---- B5: Civitai needs an API key
{
  const { L, cfg } = mk(); await L.list();
  await ctl({ delayMs: 0 });
  const r = await L.get({ src: "civitai", id: "102" });
  await waitState(L, r.job.id, ["error", "done"]);
  const j = L._jobs.get(r.job.id);
  ok(j.state === "error" && j.fix === "civkey" && /API key/.test(j.error) && /LoRA tab/.test(j.error), "needs a key → plain message pointing at LoRA settings, fix = civkey: " + j.error);
  await L.setConfig({ civitaiKey: "test-civitai-key-123" });
  const r2 = await L.get({ src: "civitai", id: "102" });
  ok(r2.deduped && r2.resumed && r2.job.id === r.job.id, "after saving the key, pressing again retries that same job");
  ok(await waitState(L, r.job.id, ["done", "error"]) && L._jobs.get(r.job.id).state === "done", "…and it downloads with the saved key");
  void cfg;
}

// ---- B6: disk space + permissions
{
  const { L } = mk({ env: { LMW_LORA_FAKE_FREE: "5000", LMW_LORA_MIN_FREE: "1024" } }); await L.list();
  const e = await L.get({ src: "civitai", id: "105" }).then(() => null, (x) => x);
  ok(e && e.status === 409 && e.fix === "disk" && /enough free space/.test(e.message) && L._jobs.size === 0, "not enough disk space → plain error before anything starts: " + e?.message);
  if (process.getuid && process.getuid() !== 0) {
    const { L: L2, ldir } = mk(); await L2.list();
    fs.chmodSync(ldir, 0o555);
    const r = await L2.get({ src: "civitai", id: "105" });
    await waitState(L2, r.job.id, ["error", "done"]);
    const j = L2._jobs.get(r.job.id);
    ok(j.state === "error" && j.fix === "folder" && /allowed to write/.test(j.error), "folder not writable → plain permission message: " + j.error);
    fs.chmodSync(ldir, 0o755);
  } else ok(true, "permissions test skipped (running as root)");
}

// ---- B7: Hugging Face
{
  const { L, ldir } = mk(); await L.list();
  await ctl({ delayMs: 0 });
  const p = await L.get({ src: "hf", id: "someone/multi" });
  ok(Array.isArray(p.pick) && p.pick.length === 2 && !p.job, "repo with several files → the helper answers with the list to pick from (no job yet)");
  const r = await L.get({ src: "hf", id: "someone/multi", hfFile: "b.safetensors", categories: ["Styles"] });
  ok(await waitState(L, r.job.id, ["done", "error"]) && L._jobs.get(r.job.id).state === "done" && fs.existsSync(path.join(ldir, "b.safetensors")), "HF: picked file downloaded");
  const r1 = await L.get({ src: "hf", id: "someone/hfrepo" });
  ok(await waitState(L, r1.job.id, ["done", "error"]) && fs.existsSync(path.join(ldir, "style.safetensors")), "HF: single-file repo downloads with one request");
  const it = (await L.list()).items.find((i) => i.file === "b.safetensors");
  ok(it && it.categories.includes("Styles") && it.base === "SDXL", "HF: base + category recorded");
}

// ---- B8: old explicit endpoint still works (older sites)
{
  const { L, ldir } = mk(); await L.list();
  const r = await L.download({ src: "civitai", url: `${civ.base}/api/download/models/1001`, fileName: "old_flow.safetensors", sha256: sha(civ.files["1001"]), size: civ.files["1001"].length, meta: { name: "Old flow" } });
  ok(await waitState(L, r.job.id, ["done", "error"]) && fs.existsSync(path.join(ldir, "old_flow.safetensors")), "POST /download (old pages) still works");
}

// ---- B9: several versions of the same model
{
  const { L, ldir } = mk(); await L.list();
  await ctl({ delayMs: 0 });
  const a = await L.get({ src: "civitai", id: "103", versionId: "1004", clientId: "twin-press-1004" });
  const b = await L.get({ src: "civitai", id: "103", versionId: "1003", clientId: "twin-press-1003" });
  ok(a.job && b.job && a.job.id !== b.job.id, "two versions of one model: two separate downloads start");
  ok(await waitState(L, a.job.id, ["done", "error"]) && await waitState(L, b.job.id, ["done", "error"]), "both finish");
  const lib = (await L.list()).items.filter((i) => /twin_style/.test(i.file));
  ok(lib.length === 2 && new Set(lib.map((i) => i.file)).size === 2, "both versions are in the library, each with its own file name: " + lib.map((i) => i.file).join(", "));
  ok(lib.every((i) => String(i.civitai?.modelId) === "103"), "both library entries know the Civitai model (so the image tool groups them)");
  const files = fs.readdirSync(ldir).filter((f) => /twin_style/.test(f)).sort();
  ok(files.length === 2 && files.some((f) => /_v1003/.test(f)), "same file name in both versions → the second gets a _v<version> suffix: " + files.join(", "));
  const dup = await L.get({ src: "civitai", id: "103", versionId: "1003", clientId: "twin-press-again" });
  ok(dup.already === true && !dup.job, "pressing Download again on a version already downloaded is deduped (already)");
  const dup2 = await L.get({ src: "civitai", id: "103", versionId: "1003", clientId: "twin-press-1003" });
  ok(dup2.deduped === true || dup2.already === true, "the same press (clientId) again is deduped");
  ok((await L.list()).items.filter((i) => /twin_style/.test(i.file)).length === 2, "still two entries after the duplicate presses");
  const { groupCharacters } = await import("../ailora.js");
  const groups = groupCharacters(lib);
  ok(groups.length === 1 && groups[0].items.length === 2, "image tool: the two versions are one character group, so it uses only one");
  const jv = L.jobsView().find((j) => j.id === b.job.id);
  ok(jv && jv.key === "civitai:v1003", "job view carries the version key: " + jv?.key);
}

await civ.close(); await comfy.close?.();
console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
