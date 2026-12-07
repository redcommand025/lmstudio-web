// OAuth MCP end to end against test/mock-oauth-mcp.mjs: needs_auth → follow the sign-in link → finishAuth → connected,
// and a tool call goes through with the token (regression for the header merge that dropped OAuth Authorization/Accept).
import { spawn } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpManager } from "../mcp.js";
const here = path.dirname(fileURLToPath(import.meta.url));
let fails = 0; const ok = (c, m, x = "") => { console.log((c ? "PASS " : "FAIL ") + m + (!c && x ? " — " + x : "")); if (!c) fails++; };
const mock = spawn(process.execPath, [path.join(here, "mock-oauth-mcp.mjs")], { stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => mock.stdout.on("data", (d) => /mock oauth/.test(d) && r()));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-oauth-"));
const m = new McpManager({ info() {}, warn() {} }, { oauthDir: dir, defaultRedirect: () => "http://127.0.0.1:1/oauth/callback" });
const cfg = { url: "http://127.0.0.1:9911/mcp", auth: "oauth" };
try {
  await m.start("mock", cfg);
  let st = m.status()[0];
  ok(st.status === "needs_auth" && !!st.authUrl, "unauthenticated server asks for sign-in with a link", JSON.stringify(st));
  const r = await fetch(st.authUrl, { redirect: "manual" });
  const back = new URL(r.headers.get("location"));
  const res = await m.finishAuth(back.searchParams.get("state"), back.searchParams.get("code"));
  ok(res.status === "connected", "after sign-in the server connects", JSON.stringify(res));
  st = m.status()[0];
  ok(st.tools.some((t) => t.name === "whoami"), "tools listed with the OAuth token");
  const out = await m.call(m.toolDefs().find((t) => /whoami/.test(t.name)).name, {});
  ok(/mock oauth user/.test(JSON.stringify(out)), "tool call works", JSON.stringify(out).slice(0, 200));
} catch (e) { ok(false, "oauth flow", e.stack || e.message); }
finally { await m.closeAll().catch(() => {}); mock.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
console.log(fails ? `${fails} failed` : "All OAuth MCP tests passed"); process.exit(fails ? 1 : 0);
