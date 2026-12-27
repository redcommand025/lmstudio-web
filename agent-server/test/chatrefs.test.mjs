import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import {
  sniffImageMime,
  isPrivateHost,
  validatePublicUrl,
  extractPageContent,
  browseWeb,
  searchImages,
  createChatRefStore,
} from "../chatrefs.js";
import * as C from "../context-core.js";
import { makeVault } from "../vault.js";
import { RunEngine } from "../runs.js";

// Build a valid minimal RGB PNG buffer of given width x height
function makePng(w = 64, h = 48, rgb = [110, 94, 252]) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([t, data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      raw[row + 1 + x * 3] = rgb[0];
      raw[row + 1 + x * 3 + 1] = rgb[1];
      raw[row + 1 + x * 3 + 2] = rgb[2];
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("SSRF & URL validation blocks private/local hosts by default", () => {
  assert.equal(isPrivateHost("localhost"), true);
  assert.equal(isPrivateHost("127.0.0.1"), true);
  assert.equal(isPrivateHost("10.0.0.5"), true);
  assert.equal(isPrivateHost("192.168.1.10"), true);
  assert.equal(isPrivateHost("169.254.169.254"), true);
  assert.equal(isPrivateHost("example.com"), false);
  assert.throws(() => validatePublicUrl("http://127.0.0.1:8080/secret"), /private or local/i);
  assert.throws(() => validatePublicUrl("file:///etc/passwd"), /Only http and https/i);
  assert.equal(validatePublicUrl("http://127.0.0.1:8080/ok", { allowPrivate: true }).hostname, "127.0.0.1");
});

test("extractPageContent extracts title, readable text, links, and notable images", () => {
  const html = `<!doctype html><html><head>
    <title>Cyberpunk Concept Art</title>
    <meta property="og:image" content="/img/hero.jpg">
  </head><body>
    <h1>Neon Streets</h1>
    <p>Rain-slicked alleys with glowing signs.</p>
    <img src="/img/pixel.gif" width="1" height="1" alt="tracker">
    <img src="/img/icon.svg" alt="svg icon">
    <img src="/img/street.png" alt="Neon street view" width="800" height="600">
    <a href="/gallery">More art</a>
  </body></html>`;
  const parsed = extractPageContent(html, "https://art.example.com/post/1");
  assert.equal(parsed.title, "Cyberpunk Concept Art");
  assert.match(parsed.text, /Neon Streets/);
  assert.equal(parsed.images.length, 2);
  assert.equal(parsed.images[0].url, "https://art.example.com/img/hero.jpg");
  assert.equal(parsed.images[1].url, "https://art.example.com/img/street.png");
  assert.equal(parsed.images[1].alt, "Neon street view");
  assert.equal(parsed.links[0].url, "https://art.example.com/gallery");
});

test("browseWeb, searchImages, and ChatRefStore grab/list/remove/clear work end-to-end", async (t) => {
  const pngA = makePng(96, 64, [200, 60, 120]);
  const pngB = makePng(80, 80, [40, 180, 220]);
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/page") {
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end(`<html><head><title>Ref Page</title></head><body><p>Sample reference page</p><img src="/img/a.png" alt="Crimson Sky" width="96" height="64"></body></html>`);
    }
    if (u.pathname === "/search-img") {
      res.writeHead(200, { "Content-Type": "application/json" });
      const base = `http://127.0.0.1:${srv.address().port}`;
      return res.end(JSON.stringify({
        results: [
          { title: "Crimson Sky", image_url: base + "/img/a.png", source_url: base + "/page", width: 96, height: 64 },
          { title: "Cyan Wave", image_url: base + "/img/b.png", source_url: base + "/page", width: 80, height: 80 },
        ],
      }));
    }
    if (u.pathname === "/img/a.png") { res.writeHead(200, { "Content-Type": "image/png" }); return res.end(pngA); }
    if (u.pathname === "/img/b.png") { res.writeHead(200, { "Content-Type": "image/png" }); return res.end(pngB); }
    if (u.pathname === "/not-an-image") { res.writeHead(200, { "Content-Type": "text/html" }); return res.end("<html>not an image</html>"); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;

  // browseWeb
  const browsed = await browseWeb(base + "/page", { allowPrivate: true });
  assert.equal(browsed.title, "Ref Page");
  assert.equal(browsed.images.length, 1);
  assert.equal(browsed.images[0].url, base + "/img/a.png");

  // searchImages
  const found = await searchImages("crimson sky", { cfg: { imageSearchEndpoint: base + "/search-img" } });
  assert.equal(found.results.length, 2);
  assert.match(found.content, /Crimson Sky/);

  // ChatRefStore
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "lmw-chatrefs-"));
  t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
  const store = createChatRefStore({ dir: tmp, allowPrivate: true });
  const convId = "11111111-2222-3333-4444-555555555555";

  // Rejects non-image
  const bad = await store.grab(convId, { url: base + "/not-an-image" });
  assert.equal(bad.ok, false);
  assert.match(bad.content, /valid JPEG, PNG, WebP, or GIF/i);

  // Grabs two valid images
  const ok = await store.grab(convId, { urls: [base + "/img/a.png", base + "/img/b.png"], caption: "Mood board" });
  assert.equal(ok.ok, true);
  assert.equal(ok.grabbed.length, 2);
  assert.equal(ok.grabbed[0].id, "ref_1");
  assert.equal(ok.grabbed[1].id, "ref_2");
  assert.equal(ok.grabbed[0].w, 96);
  assert.equal(ok.grabbed[0].h, 64);

  // Thumb is compressed JPEG
  const thumb = await store.readImage(convId, "ref_1", { thumb: true });
  assert.equal(thumb.mime, "image/jpeg");
  assert.equal(sniffImageMime(thumb.buf), "image/jpeg");

  // promptData includes both
  const pd1 = await store.promptData(convId);
  assert.equal(pd1.refs.length, 2);
  assert.equal(pd1.imageParts.length, 2);
  assert.match(pd1.textNote, /ref_1/);
  assert.match(pd1.textNote, /ref_2/);

  // Remove ref_1 -> immediately omitted from list & promptData
  const rem = await store.remove(convId, "ref_1");
  assert.equal(rem.removed, true);
  assert.equal(rem.refs.length, 1);
  assert.equal(rem.refs[0].id, "ref_2");
  const pd2 = await store.promptData(convId);
  assert.equal(pd2.refs.length, 1);
  assert.doesNotMatch(pd2.textNote, /ref_1/);
  assert.match(pd2.textNote, /ref_2/);

  // Clear all
  const cl = await store.clear(convId);
  assert.equal(cl.removed, 1);
  assert.equal(store.list(convId).refs.length, 0);
});

test("Privacy Lock: vaulted reference images leave ZERO plaintext image bytes on disk", async (t) => {
  const png = makePng(64, 64, [255, 100, 0]);
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(png);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "lmw-chatrefs-vault-"));
  t.after(() => fsp.rm(tmp, { recursive: true, force: true }));

  const vault = makeVault({ cfg: {}, save: () => {}, dir: path.join(tmp, "vault"), log: { info() {}, warn() {} } });
  await vault.setConfig({ mode: "password", password: "test-password-123", acknowledge: true });
  const unlockRes = await vault.unlock({ password: "test-password-123" });
  assert.ok(unlockRes.session);

  const store = createChatRefStore({ dir: path.join(tmp, "refs"), vault, allowPrivate: true });
  const convId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const g = await store.grab(convId, { url: base + "/secret.png", caption: "Private ref" });
  assert.equal(g.ok, true);
  assert.equal(g.grabbed[0].vaulted, true);

  // Verify disk contains ONLY index.json + ref_1.vault (NO .png, NO .jpg, NO .thumb.jpg)
  const files = fs.readdirSync(path.join(tmp, "refs", convId)).sort();
  assert.deepEqual(files, ["index.json", "ref_1.vault"]);
  const sealedBytes = fs.readFileSync(path.join(tmp, "refs", convId, "ref_1.vault"));
  assert.equal(sniffImageMime(sealedBytes), null, "vault file must not start with plaintext PNG/JPEG header");

  // Locked (no session secret) -> readImage throws 423, list reports locked: true, promptData returns locked: true & no imageParts
  assert.equal(store.list(convId, "").locked, true);
  await assert.rejects(() => store.readImage(convId, "ref_1", { vaultSecret: "" }), (e) => e.status === 423);
  const pdLocked = await store.promptData(convId, { vaultSecret: "" });
  assert.equal(pdLocked.locked, true);
  assert.equal(pdLocked.imageParts.length, 0);

  // Unlocked (valid session secret) -> readImage & promptData succeed
  assert.equal(store.list(convId, unlockRes.session).locked, false);
  const opened = await store.readImage(convId, "ref_1", { thumb: true, vaultSecret: unlockRes.session });
  assert.equal(sniffImageMime(opened.buf), "image/jpeg");
  const pdOpen = await store.promptData(convId, { vaultSecret: unlockRes.session });
  assert.equal(pdOpen.locked, false);
  assert.equal(pdOpen.imageParts.length, 1);
});

test("context-core attachPromptRefs & graceful vision fallback", () => {
  const base = [
    { role: "system", content: "You are helpful." },
    { role: "user", content: "Use this style." },
  ];
  const withRefs = C.attachPromptRefs(base, {
    textNote: "ACTIVE REFERENCE IMAGES:\n- ref_1: Sunset",
    imageParts: [{ id: "ref_1", label: "Sunset", dataUrl: "data:image/jpeg;base64,AAAA" }],
  });
  assert.match(withRefs[0].content, /ACTIVE REFERENCE IMAGES/);
  assert.equal(Array.isArray(withRefs[1].content), true);
  assert.equal(withRefs[1].content[1].type, "image_url");
  assert.equal(C.hasImageUrls(withRefs), true);

  // Vision rejection error detection + strip fallback
  assert.equal(C.isVisionRejectError("This model does not support image inputs (no mmproj loaded)"), true);
  assert.equal(C.isVisionRejectError("Random server crash"), false);
  const stripped = C.stripImageUrls(withRefs);
  assert.equal(C.hasImageUrls(stripped), false);
  assert.equal(stripped[1].content, "Use this style.");
  assert.match(stripped[0].content, /ref_1: Sunset/);
});

test("RunEngine rig-side chat run executes web_search -> grab_image, persists refs, and falls back when model rejects vision", async (t) => {
  const png = makePng(64, 64, [30, 200, 140]);
  const webSrv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(png);
  });
  await new Promise((r) => webSrv.listen(0, "127.0.0.1", r));
  t.after(() => webSrv.close());
  const imgUrl = `http://127.0.0.1:${webSrv.address().port}/forest.png`;

  let lmCalls = [];
  let rejectVision = false;
  const lmSrv = http.createServer((req, res) => {
    if (req.url !== "/v1/chat/completions") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ models: [{ key: "mock-model", loaded_instances: [{}] }] })); }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      lmCalls.push(body);
      if (rejectVision && C.hasImageUrls(body.messages)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "Model does not support vision / image_url inputs" } }));
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const sse = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      if (lmCalls.length === 1) {
        // Round 1: call grab_image
        sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "grab_image", arguments: JSON.stringify({ url: imgUrl, caption: "Emerald Forest" }) } }] } }] });
      } else {
        sse({ choices: [{ delta: { content: "Grabbed and ready!" } }] });
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((r) => lmSrv.listen(0, "127.0.0.1", r));
  t.after(() => lmSrv.close());

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "lmw-run-refs-"));
  t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
  const store = createChatRefStore({ dir: path.join(tmp, "refs"), allowPrivate: true });
  const engine = new RunEngine({
    cfg: { lmstudioUrl: `http://127.0.0.1:${lmSrv.address().port}`, lmstudioToken: "" },
    dir: path.join(tmp, "runs"),
    builtins: {},
    mcp: { call: async () => ({}) },
    toolList: () => [],
    log: { info() {}, warn() {} },
  });
  engine.hooks = {
    chatRefs: store,
    chatWeb: (convId, name, args, opts) => store.execChatWebTool(convId, name, args, opts),
  };

  const convId = "22222222-3333-4444-5555-666666666666";
  // Run 1: grabs image
  const run1 = engine.start({
    kind: "chat",
    convId,
    model: "mock-model",
    thread: [{ role: "user", content: "Grab the forest reference image" }],
    ctx: { len: 8192, memoryOn: false, chatMode: "native", webOn: true },
  });
  const events1 = [];
  engine.subscribe(run1.id, 0, (ev) => events1.push(ev));
  await new Promise((resolve) => {
    const chk = setInterval(() => {
      const r = engine.get(run1.id);
      if (r && !["running", "waiting"].includes(r.status)) { clearInterval(chk); resolve(); }
    }, 30);
  });
  const ctoolEv = events1.find((e) => e.type === "ctool");
  assert.ok(ctoolEv, "expected ctool event, got: " + JSON.stringify(events1.map((e) => ({ type: e.type, data: e.data }))));
  assert.equal(ctoolEv.data.name, "grab_image");
  assert.equal(ctoolEv.data.refs.length, 1);
  assert.equal(ctoolEv.data.refs[0].id, "ref_1");

  // Run 2: next turn with vision rejection enabled -> sends image_url first, automatically falls back to text-only!
  rejectVision = true;
  const beforeRun2 = lmCalls.length;
  const run2 = engine.start({
    kind: "chat",
    convId,
    model: "mock-text-only",
    thread: [{ role: "user", content: "Describe the reference" }],
    ctx: { len: 8192, memoryOn: false, chatMode: "native", webOn: true },
  });
  await new Promise((resolve) => {
    const chk = setInterval(() => {
      const r = engine.get(run2.id);
      if (r && !["running", "waiting"].includes(r.status)) { clearInterval(chk); resolve(); }
    }, 30);
  });
  assert.equal(engine.get(run2.id).status, "done");
  assert.equal(C.hasImageUrls(lmCalls[beforeRun2].messages), true, "first attempt should include image_url");
  assert.equal(C.hasImageUrls(lmCalls[beforeRun2 + 1].messages), false, "fallback retry should strip image_url");
  assert.match(lmCalls[beforeRun2 + 1].messages[0].content, /ref_1: Emerald Forest/);
});

// ---------- v2.3.0: inline grabbed images (show_in_chat) ----------
test("v2.3.0 grab_image show_in_chat marks shown refs; without it stays reference-only; ref_ids promotes existing refs", async (t) => {
  const png = makePng(48, 32, [200, 80, 120]);
  const webSrv = http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "image/png" }); res.end(png); });
  await new Promise((r) => webSrv.listen(0, "127.0.0.1", r));
  t.after(() => webSrv.close());
  const base = "http://127.0.0.1:" + webSrv.address().port;
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "lmw-inline-"));
  t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
  const store = createChatRefStore({ dir: path.join(tmp, "refs"), allowPrivate: true });
  const conv = "inline_conv_1";

  const plain = await store.execChatWebTool(conv, "grab_image", { url: base + "/a.png", caption: "Reference only" });
  assert.equal(plain.ok, true);
  assert.equal(plain.shown, undefined, "without show_in_chat nothing is marked for inline display");

  const shown = await store.execChatWebTool(conv, "grab_image", { urls: [base + "/b.png", base + "/c.png"], caption: "Vaporeon", show_in_chat: true });
  assert.equal(shown.ok, true);
  assert.deepEqual(shown.shown.map((x) => x.id), ["ref_2", "ref_3"]);
  assert.ok(!JSON.stringify(shown.shown).includes("base64"), "shown metadata carries no image bytes");
  assert.match(shown.content, /shown inline/i);

  const promote = await store.execChatWebTool(conv, "grab_image", { ref_ids: ["ref_1"], show_in_chat: true });
  assert.equal(promote.ok, true);
  assert.deepEqual(promote.shown.map((x) => x.id), ["ref_1"]);
  assert.equal(promote.grabbed.length, 0, "promoting does not download again");
  assert.equal(store.list(conv).refs.length, 3, "promoting does not add refs");

  const badPromote = await store.execChatWebTool(conv, "grab_image", { ref_ids: ["ref_99"], show_in_chat: true });
  assert.equal(badPromote.ok, false);
  const noShow = await store.execChatWebTool(conv, "grab_image", { ref_ids: ["ref_1"] });
  assert.equal(noShow.ok, false);

  const both = await store.execChatWebTool(conv, "grab_image", { url: base + "/d.png", ref_ids: ["ref_2"], show_in_chat: "true" });
  assert.deepEqual(both.shown.map((x) => x.id), ["ref_4", "ref_2"]);

  assert.deepEqual(C.refsFromMarkdown("Here! ![Vaporeon](ref:ref_2) and ![x](ref:ref_3) ![web](https://x/y.png)"), ["ref_2", "ref_3"]);
  const merged = C.collectShownRefs([{ name: "grab_image", result: shown }], "Also ![a](ref:ref_1) ![b](ref:ref_77)", ["ref_1", "ref_2", "ref_3"]);
  assert.deepEqual(merged.map((x) => x.id), ["ref_2", "ref_3", "ref_1"], "markdown refs resolve only to known refs");
  assert.deepEqual(C.collectShownRefs([{ name: "grab_image", result: plain }], "no refs"), []);
  assert.match(C.webToolsPrompt(false), /show_in_chat: true/);
  assert.ok(C.TOOL_DEFS.grab_image.parameters.properties.show_in_chat && C.TOOL_DEFS.grab_image.parameters.properties.ref_ids);
});

test("v2.3.0 rig-side chat run records shownRefs on the saved reply only when show_in_chat is used", async (t) => {
  const png = makePng(40, 40, [30, 120, 220]);
  const webSrv = http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "image/png" }); res.end(png); });
  await new Promise((r) => webSrv.listen(0, "127.0.0.1", r));
  t.after(() => webSrv.close());
  const imgUrl = "http://127.0.0.1:" + webSrv.address().port + "/v.png";
  let mode = "show";
  let calls = 0;
  const lmSrv = http.createServer((req, res) => {
    if (req.url !== "/v1/chat/completions") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ models: [{ key: "mock-model", loaded_instances: [{}] }] })); }
    let raw = ""; req.on("data", (c) => (raw += c));
    req.on("end", () => {
      calls++;
      const body = JSON.parse(raw || "{}");
      const last = body.messages[body.messages.length - 1];
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const sse = (o) => res.write("data: " + JSON.stringify(o) + "\n\n");
      if (!body.messages.some((m) => m.role === "tool")) {
        const args = mode === "show" ? { url: imgUrl, caption: "Vaporeon", show_in_chat: true } : mode === "promote" ? { ref_ids: ["ref_1"], show_in_chat: true } : mode === "md" ? { url: imgUrl, caption: "Ref" } : { url: imgUrl, caption: "Ref" };
        sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c" + calls, type: "function", function: { name: "grab_image", arguments: JSON.stringify(args) } }] } }] });
      } else {
        sse({ choices: [{ delta: { content: mode === "md" ? "Here is one: ![Ref](ref:ref_2)" : "Here are the images!" } }] });
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((r) => lmSrv.listen(0, "127.0.0.1", r));
  t.after(() => lmSrv.close());
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "lmw-inline-run-"));
  t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
  const store = createChatRefStore({ dir: path.join(tmp, "refs"), allowPrivate: true });
  const engine = new RunEngine({ cfg: { lmstudioUrl: "http://127.0.0.1:" + lmSrv.address().port, lmstudioToken: "" }, dir: path.join(tmp, "runs"), builtins: {}, mcp: { call: async () => ({}) }, toolList: () => [], log: { info() {}, warn() {} } });
  engine.hooks = { chatRefs: store, chatWeb: (convId, name, args, opts) => store.execChatWebTool(convId, name, args, opts) };
  const runOnce = async (convId, text) => {
    const run = engine.start({ kind: "chat", convId, model: "mock-model", thread: [{ role: "user", content: text }], ctx: { len: 8192, memoryOn: false, chatMode: "native", webOn: true } });
    const evs = [];
    engine.subscribe(run.id, 0, (ev) => evs.push(ev));
    await new Promise((resolve) => { const chk = setInterval(() => { const r = engine.get(run.id); if (r && !["running", "waiting"].includes(r.status)) { clearInterval(chk); resolve(); } }, 30); });
    return evs;
  };
  const conv = "33333333-4444-5555-6666-777777777777";
  mode = "show";
  let evs = await runOnce(conv, "give me images of anthropomorphic vaporeons");
  let cmsg = evs.find((e) => e.type === "cmsg");
  assert.ok(cmsg, "cmsg emitted: " + JSON.stringify(evs.map((e) => e.type)));
  assert.deepEqual((cmsg.data.msg.meta?.shownRefs || []).map((x) => x.id), ["ref_1"]);
  assert.ok(!JSON.stringify(cmsg.data.msg.meta).includes("base64"), "saved meta has no image bytes");
  const ctool = evs.find((e) => e.type === "ctool");
  assert.deepEqual((ctool.data.shown || []).map((x) => x.id), ["ref_1"], "live tool event carries shown refs");

  mode = "ref";
  evs = await runOnce(conv, "gather a reference");
  cmsg = evs.find((e) => e.type === "cmsg");
  assert.equal(cmsg.data.msg.meta?.shownRefs, undefined, "reference-only grab does not show inline");

  mode = "promote";
  evs = await runOnce(conv, "show me ref_1 again");
  cmsg = evs.find((e) => e.type === "cmsg");
  assert.deepEqual((cmsg.data.msg.meta?.shownRefs || []).map((x) => x.id), ["ref_1"]);

  mode = "md";
  evs = await runOnce(conv, "markdown");
  cmsg = evs.find((e) => e.type === "cmsg");
  assert.deepEqual((cmsg.data.msg.meta?.shownRefs || []).map((x) => x.id), ["ref_2"], "markdown ref: shows the grabbed image");
});

test("v2.3.0 Privacy Lock: inline shown refs are sealed, locked reads fail, zero plaintext on disk", async (t) => {
  const png = makePng(48, 32, [10, 200, 90]);
  const webSrv = http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "image/png" }); res.end(png); });
  await new Promise((r) => webSrv.listen(0, "127.0.0.1", r));
  t.after(() => webSrv.close());
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "lmw-inline-vault-"));
  t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
  const vault = makeVault({ cfg: {}, save: () => {}, dir: path.join(tmp, "vault"), log: { info() {}, warn() {} } });
  await vault.setConfig({ mode: "password", password: "test-password-123", acknowledge: true });
  const unlockRes = await vault.unlock({ password: "test-password-123" });
  const store = createChatRefStore({ dir: path.join(tmp, "refs"), vault, allowPrivate: true });
  const conv = "inline_vault_1";
  const g = await store.execChatWebTool(conv, "grab_image", { url: "http://127.0.0.1:" + webSrv.address().port + "/p.png", show_in_chat: true });
  assert.equal(g.shown[0].vaulted, true);
  const files = (await fsp.readdir(path.join(tmp, "refs", conv))).sort();
  assert.deepEqual(files, ["index.json", "ref_1.vault"]);
  const idxRaw = fs.readFileSync(path.join(tmp, "refs", conv, "index.json"), "utf8");
  assert.ok(!idxRaw.includes(png.toString("base64").slice(0, 40)), "index has no image data");
  await vault.lock?.();
  const st = vault.status?.("");
  if (st?.needsSession && !st?.unlocked) {
    assert.equal(store.list(conv, "").locked, true);
    await assert.rejects(() => store.readImage(conv, "ref_1", { thumb: true, vaultSecret: "" }), (e) => e.status === 423);
  }
  const ok = await store.readImage(conv, "ref_1", { thumb: true, vaultSecret: unlockRes.session });
  assert.equal(ok.mime, "image/jpeg");
});
