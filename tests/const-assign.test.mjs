// Regression for site 1.7.11: "Prompt helper: Assignment to constant variable." (✨ Expand idea).
// Helper 1.7.8 (ce8abcc) added reasoning_effort retries that reassigned `const body` in comfy.js (Expand idea, every
// time, right after the request was posted) and app.js (in-tab chat/agent streamChat, when LM Studio refused the field).
// `node --check` does not catch this (it is a runtime TypeError), so this lints every site + helper script with
// ESLint's no-const-assign. ESLint is only needed for this test: it is used from node_modules if installed, else fetched
// with `npx eslint@9`. Set LMW_SKIP_LINT=1 to skip.
// node tests/const-assign.test.mjs
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (process.env.LMW_SKIP_LINT === "1") { console.log("SKIP const-assign lint (LMW_SKIP_LINT=1)"); process.exit(0); }

async function loadEslint() {
  for (const p of [path.join(ROOT, "node_modules", "eslint"), process.env.LMW_ESLINT_DIR].filter(Boolean)) {
    try { return (await import(pathToFileURL(path.join(p, "lib", "api.js")).href)).Linter; } catch {}
  }
  // Fetch eslint once into a cache dir outside the repo.
  const cache = process.env.LMW_LINT_CACHE || path.join(process.env.TMPDIR || "/tmp", "lmw-eslint9");
  if (!fs.existsSync(path.join(cache, "node_modules", "eslint", "lib", "api.js"))) {
    fs.mkdirSync(cache, { recursive: true });
    if (!fs.existsSync(path.join(cache, "package.json"))) fs.writeFileSync(path.join(cache, "package.json"), '{"name":"lmw-lint","private":true}');
    const r = spawnSync("npm", ["i", "--no-audit", "--no-fund", "eslint@9"], { cwd: cache, stdio: "ignore" });
    if (r.status !== 0) return null;
  }
  try { return (await import(pathToFileURL(path.join(cache, "node_modules", "eslint", "lib", "api.js")).href)).Linter; } catch { return null; }
}

const Linter = await loadEslint();
if (!Linter) { console.log("SKIP const-assign lint: ESLint isn't available (npm i eslint@9 failed)"); process.exit(0); }

const files = [];
const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (!["node_modules", "vendor", ".git", "supabase"].includes(e.name)) walk(p); } else if (/\.(m?js|cjs)$/.test(e.name)) files.push(p); } };
walk(ROOT);
const linter = new Linter({ configType: "flat" });
const config = [{ rules: { "no-const-assign": "error", "no-import-assign": "error" } }];
let fails = 0, n = 0;
for (const f of files.sort()) {
  const rel = path.relative(ROOT, f);
  const src = fs.readFileSync(f, "utf8");
  const isModule = /\.mjs$/.test(f) || /^\s*(import|export)\s/m.test(src);
  const msgs = linter.verify(src, config, { filename: rel, languageOptions: { ecmaVersion: "latest", sourceType: isModule ? "module" : "script" } })
    .filter((m) => m.ruleId === "no-const-assign" || m.ruleId === "no-import-assign" || m.fatal);
  n++;
  for (const m of msgs) { fails++; console.log(`FAIL ${rel}:${m.line}:${m.column} ${m.message}`); }
}
// Self-check: the linter really reports the bug pattern (a const reassigned later in the same function).
const probe = linter.verify("async function f(){ const body = {}; const p = await g(); body = p.body; }", config, { languageOptions: { ecmaVersion: "latest" } });
if (!probe.some((m) => m.ruleId === "no-const-assign")) { fails++; console.log("FAIL linter self-check: no-const-assign did not fire"); }
console.log(fails ? `\n${fails} FAILED (${n} files)` : `PASS no assignments to const in ${n} site/helper scripts (min/ included)`);
process.exit(fails ? 1 : 0);
