#!/usr/bin/env node
// Builds the minified copy of the site into min/ and writes per-file version hashes into index.html.
// The readable sources stay where they are; edit them, then run `node tools/build.mjs` (the git pre-commit hook
// in tools/pre-commit does it for you). `node tools/build.mjs --check` exits 1 if min/ or index.html is stale.
// No build step on GitHub Pages: min/ and index.html are committed.
import fs from "node:fs"; import path from "node:path"; import crypto from "node:crypto"; import { spawnSync } from "node:child_process"; import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ESBUILD_VERSION = "0.25.12";
// Classic scripts, ES modules (shared with the helper), the stylesheet and the service worker shell list.
const CLASSIC = ["config.js", "ui-guard.js", "recover.js", "chat-view.js", "app.js", "models.js", "actions.js", "longchat.js", "outbox.js", "mcp-catalog.js", "skills-catalog.js", "agent.js", "comfy.js", "comfygpu.js", "lorapage.js", "loracreate.js", "sillytavern.js", "aiimage.js", "roleplay.js"];
const MODULES = ["agent-server/context-core.js", "agent-server/phases.js", "agent-server/effort.js", "comfy-core.js", "agent-server/lora-core.js", "agent-server/dataset-core.js", "roleplay-core.js"];
const CSS = ["styles.css"];
const VENDOR = ["vendor/supabase.slim.min.js", "vendor/marked.umd.min.js", "vendor/purify.min.js"]; // already minified: hashed, not copied
const check = process.argv.includes("--check");

let esb = null;
try { esb = await import("esbuild"); if (esb.version !== ESBUILD_VERSION) esb = null; } catch {}
if (!esb) for (const p of [process.env.LMW_ESBUILD_DIR, "/workspace/lmweb-perf-tests/node_modules/esbuild"].filter(Boolean)) {
  try { const m = await import(path.join(p, "lib", "main.js")); if (m.version === ESBUILD_VERSION || m.default?.version === ESBUILD_VERSION) { esb = m.default || m; break; } } catch {}
}
function minify(src, loader, format) {
  if (esb) return esb.transformSync(src, { loader, minify: true, format, target: "es2020", legalComments: "inline", charset: "utf8" }).code;
  const args = ["-y", "esbuild@" + ESBUILD_VERSION, "--minify", "--loader=" + loader, "--target=es2020", "--legal-comments=inline", "--charset=utf8"].concat(format ? ["--format=" + format] : []);
  const r = spawnSync("npx", args, { input: src, encoding: "utf8", maxBuffer: 64 << 20, shell: process.platform === "win32" });
  if (r.status !== 0) throw new Error("esbuild failed: " + r.stderr);
  return r.stdout;
}
const hash = (buf) => crypto.createHash("sha256").update(buf).digest("hex").slice(0, 10);
const out = {}; const stale = [];
function emit(rel, code) {
  const dest = path.join(ROOT, "min", rel);
  const old = fs.existsSync(dest) ? fs.readFileSync(dest, "utf8") : null;
  if (old !== code) { stale.push("min/" + rel); if (!check) { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, code); } }
  out[rel] = hash(code);
}
for (const f of CLASSIC) emit(f, minify(fs.readFileSync(path.join(ROOT, f), "utf8"), "js"));
for (const f of MODULES) emit(f, minify(fs.readFileSync(path.join(ROOT, f), "utf8"), "js", "esm"));
for (const f of CSS) emit(f, minify(fs.readFileSync(path.join(ROOT, f), "utf8"), "css"));
const vend = Object.fromEntries(VENDOR.map((f) => [f, hash(fs.readFileSync(path.join(ROOT, f)))]));

// index.html: everything between the build markers is generated.
const u = (rel) => `min/${rel}?v=${out[rel]}`;
const head = [
  `<link rel="preconnect" href="__SUPABASE__" crossorigin />`,
  `<link rel="stylesheet" href="${u("styles.css")}" />`,
  ...VENDOR.map((f) => `<script defer src="${f}?v=${vend[f]}"></script>`),
  `<script defer src="${u("config.js")}"></script>`,
];
const cfg = fs.readFileSync(path.join(ROOT, "config.js"), "utf8");
const sbUrl = (cfg.match(/SUPABASE_URL:\s*"([^"]+)"/) || [])[1] || "";
const headHtml = head.join("\n  ").replace("__SUPABASE__", sbUrl);
// Boot list: chat needs only these. Agent, ComfyUI, GPU, LoRA and SillyTavern code is loaded on demand by app.js
// (window.__LMW_ASSET gives each file's hashed URL), so a change to one file re-downloads only that file.
const assets = Object.fromEntries([...CLASSIC, ...MODULES].map((f) => [f, out[f]]));
const bodyHtml = [
  `<script>window.__LMW_V=${JSON.stringify(assets)};window.__LMW_ASSET=function(f){var v=window.__LMW_V[f];return v?"min/"+f+"?v="+v:f};</script>`,
  `<script type="module">import * as C from "./${u("agent-server/context-core.js")}"; window.LMWContext = C; import * as P from "./${u("agent-server/phases.js")}"; window.LMWPhases = P; import * as E from "./${u("agent-server/effort.js")}"; window.LMWEffort = E;</script>`,
  ...["ui-guard.js", "recover.js", "chat-view.js", "models.js", "actions.js", "longchat.js", "outbox.js", "app.js"].map((f) => `<script defer src="${u(f)}"></script>`),
].join("\n  ");
const idxPath = path.join(ROOT, "index.html");
let idx = fs.readFileSync(idxPath, "utf8");
const put = (name, html) => {
  const re = new RegExp(`(<!-- build:${name} -->)[\\s\\S]*?(<!-- /build:${name} -->)`);
  if (!re.test(idx)) throw new Error(`index.html is missing the <!-- build:${name} --> markers`);
  idx = idx.replace(re, `$1\n  ${html}\n  $2`);
};
put("head", headHtml); put("body", bodyHtml);
// The service worker gets the shell list with versions, so it can precache and drop old copies.
const swList = [u("styles.css"), ...VENDOR.map((f) => `${f}?v=${vend[f]}`), ...[...CLASSIC, ...MODULES].map(u)];
const swPath = path.join(ROOT, "sw.js");
if (fs.existsSync(swPath)) {
  let sw = fs.readFileSync(swPath, "utf8");
  sw = sw.replace(/\/\* build:assets \*\/[\s\S]*?\/\* \/build:assets \*\//, `/* build:assets */${JSON.stringify(swList)}/* /build:assets */`);
  const boot = [u("styles.css"), ...VENDOR.map((f) => `${f}?v=${vend[f]}`), ...["config.js", "ui-guard.js", "recover.js", "chat-view.js", "app.js", "models.js", "actions.js", "longchat.js", "outbox.js", "agent-server/context-core.js", "agent-server/phases.js", "agent-server/effort.js"].map(u)];
  sw = sw.replace(/\/\* build:boot \*\/[\s\S]*?\/\* \/build:boot \*\//, `/* build:boot */${JSON.stringify(boot)}/* /build:boot */`);
  const old = fs.readFileSync(swPath, "utf8");
  if (old !== sw) { stale.push("sw.js"); if (!check) fs.writeFileSync(swPath, sw); }
}
const oldIdx = fs.readFileSync(idxPath, "utf8");
if (oldIdx !== idx) { stale.push("index.html"); if (!check) fs.writeFileSync(idxPath, idx); }
// Drop min/ files that no longer have a source.
const keep = new Set([...CLASSIC, ...MODULES, ...CSS].map((f) => path.join(ROOT, "min", f)));
const walk = (d) => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]) : [];
for (const f of walk(path.join(ROOT, "min"))) if (!keep.has(f)) { stale.push(path.relative(ROOT, f)); if (!check) fs.unlinkSync(f); }
if (check) { if (stale.length) { console.error("Stale build (run node tools/build.mjs):", stale.join(", ")); process.exit(1); } console.log("build is fresh"); }
else console.log(stale.length ? "updated: " + stale.join(", ") : "nothing to update");
