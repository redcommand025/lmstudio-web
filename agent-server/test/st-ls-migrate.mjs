// Helper 1.5.0: SillyTavern's browser-side preferences moved from a per-gateway-session store to one shared file
// (~/.lmstudio-agent/sillytavern-ls.json). First start migrates the most recently used per-session store.   node agent-server/test/st-ls-migrate.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
let fails = 0;
const ok = (c, m, x = "") => { console.log((c ? "PASS " : "FAIL ") + m + (!c && x ? "  — " + x : "")); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = await new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-lsmig-"));
const now = Date.now(), secret = "S-secret";
const fp = crypto.createHash("sha256").update("fp:" + secret).digest("base64url");
fs.writeFileSync(path.join(home, "sillytavern-sessions.json"), JSON.stringify({ v: 1, fp, s: {
  a: { kind: "session", created: now - 9000, seen: now - 5000, jar: {}, ls: { old: "1", shared: "old" } },
  b: { kind: "cookie", created: now - 8000, seen: now - 1000, jar: {}, ls: { new: "2", shared: "new" } } } }));
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ token: "t", workspaceRoots: [home], browser: { enabled: false }, sillytavern: { port: port + 1, gatewayPort: port + 2, autostart: false, secret, dir: path.join(home, "none"), username: "u", password: "p" } }));
const h = spawn(process.execPath, [path.join(here, "..", "server.js"), "--port", String(port), "--config", path.join(home, "config.json")], { stdio: "ignore" });
await sleep(3500);
const f = path.join(home, "sillytavern-ls.json");
const j = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
ok(j && j.ls.new === "2" && j.ls.shared === "new" && !("old" in j.ls), "the most recently used session's preferences became the shared store", JSON.stringify(j));
ok((fs.statSync(f).mode & 0o077) === 0, "the file is private (0600)");
const s = JSON.parse(fs.readFileSync(path.join(home, "sillytavern-sessions.json"), "utf8"));
ok(Object.values(s.s).every((x) => !x.ls), "per-session copies are dropped");
h.kill("SIGTERM"); await sleep(500);
console.log(fails ? `${fails} FAILED` : "ALL PASS"); process.exit(fails ? 1 : 0);
