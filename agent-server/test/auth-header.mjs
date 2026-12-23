// Tests for MCP token sanitization and Authorization header handling.
// Never prints secret values.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  MASK, maskServer, unmaskServer, unmaskServers, stillMasked,
  sanitizeSecret, sanitizeAuthHeader, validateAndSanitizeServer,
} from "../secrets.js";
import { McpManager, mergeHeaders } from "../mcp.js";

const GOOD = "github_pat_abcdefghijklmnopqrstuvwxyz0123456789ABCD";
const failed = [];
const log = (...a) => console.log(...a);
function check(name, ok, extra) {
  if (ok) log("OK  " + name + (extra != null ? " — " + extra : ""));
  else { log("FAIL " + name + (extra != null ? " — " + extra : "")); failed.push(name); }
}
function throws(name, fn, re) {
  try { fn(); check(name, false, "did not throw"); }
  catch (e) { check(name, re.test(e.message), e.message); }
}

function loadCatalog() {
  const src = fs.readFileSync(new URL("../../mcp-catalog.js", import.meta.url), "utf8");
  const ctx = { globalThis: {} };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx);
  return ctx.MCP_CATALOG;
}

function isAuthWellFormed(h) {
  if (h == null) return false;
  if (/[\r\n]/.test(h)) return false;
  if (/[^\x20-\x7E]/.test(h)) return false;
  if (h.includes(MASK) || /•/.test(h)) return false;
  if (/^Bearer\s+Bearer\s+/i.test(h)) return false;
  return /^(Bearer|token|Basic) \S+$/i.test(h);
}

async function startMock({ port = 0, expected } = {}) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization;
    seen.push({ url: req.url, auth, hasMask: !!(auth && (auth.includes(MASK) || /•/.test(auth))), wellFormed: isAuthWellFormed(auth) });
    if (!isAuthWellFormed(auth) || (expected && auth !== `Bearer ${expected}` && auth !== `token ${expected}`)) {
      const reason = !isAuthWellFormed(auth)
        ? "bad request: Authorization header is badly formatted"
        : "unauthorized";
      res.writeHead(!isAuthWellFormed(auth) ? 400 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: reason }));
      return;
    }
    const mcp = new McpServer({ name: "mock-github", version: "1" });
    mcp.tool("get_me", "Who am I", {}, async () => ({ content: [{ type: "text", text: "ok" }] }));
    const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(t);
    const raw = await new Promise((r) => { let d = ""; req.on("data", (c) => (d += c)); req.on("end", () => r(d)); });
    return t.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  const addr = server.address();
  return { server, seen, url: `http://127.0.0.1:${addr.port}/mcp/` };
}

function startHelper({ port, token, configPath }) {
  const child = spawn(process.execPath, [
    path.resolve(new URL("../server.js", import.meta.url).pathname),
    "--config", configPath,
    "--port", String(port),
    "--host", "127.0.0.1",
    "--no-proxy",
    "--root", os.tmpdir(),
  ], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  return { child, getOut: () => out };
}

async function waitHealth(base, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(base + "/health");
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error("helper did not start");
}

async function helperApi(base, token, method, p, body) {
  const r = await fetch(base + p, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, json: j };
}

async function main() {
  const cat = loadCatalog();
  const gh = cat.PRESETS.find((p) => p.id === "github");

  // ---- the SDK's own headers survive custom headers (regression: spreading a Headers object dropped Accept etc.) ----
  {
    const h = mergeHeaders(new Headers({ accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-session-id": "s1", "mcp-protocol-version": "2025-06-18", authorization: "Bearer oauth" }), { "X-Custom": "1" });
    check("merge keeps SDK Accept + session headers", h.get("accept") === "application/json, text/event-stream" && h.get("mcp-session-id") === "s1" && h.get("mcp-protocol-version") === "2025-06-18" && h.get("x-custom") === "1");
    check("merge keeps OAuth Authorization when no custom one", h.get("authorization") === "Bearer oauth");
    check("configured Authorization wins over the SDK's", mergeHeaders(new Headers({ authorization: "Bearer a" }), { Authorization: "Bearer b" }).get("authorization") === "Bearer b");
    check("merge accepts plain objects and arrays", mergeHeaders({ a: "1" }, { b: "2" }).get("a") === "1" && mergeHeaders([["a", "1"]], null).get("a") === "1");
  }

  // ---- sanitizeSecret / catalog ----
  check("trim spaces and newlines", cat.sanitizeSecret("  " + GOOD + " \n\r") === GOOD);
  check("strip Bearer prefix", cat.sanitizeSecret("Bearer " + GOOD) === GOOD);
  check("strip repeated Bearer", cat.sanitizeSecret("Bearer Bearer " + GOOD) === GOOD);
  check("strip token prefix", cat.sanitizeSecret("token " + GOOD) === GOOD);
  check("strip quotes", cat.sanitizeSecret('"' + GOOD + '"') === GOOD);
  check("strip single quotes", cat.sanitizeSecret("'" + GOOD + "'") === GOOD);
  check("drop internal whitespace", cat.sanitizeSecret("github_pat_abc def\nghi") === "github_pat_abcdefghi");
  throws("reject MASK", () => cat.sanitizeSecret("Bearer " + MASK, "GitHub token"), /GitHub token missing or malformed/);
  throws("reject bullets", () => cat.sanitizeSecret("••••••••", "GitHub token"), /GitHub token missing or malformed/);
  throws("reject non-ASCII", () => cat.sanitizeSecret(GOOD + "🙂", "GitHub token"), /invalid characters/);
  throws("empty", () => cat.sanitizeSecret("   \n  ", "GitHub token"), /empty/);
  check("auth header normalized", cat.sanitizeAuthHeader("  Bearer   " + GOOD + "\n") === "Bearer " + GOOD);

  const urls = {
    defaultRo: gh.build({ token: GOOD, access: "readonly", toolsets: "default" }).url,
    defaultFull: gh.build({ token: GOOD, access: "full", toolsets: "default" }).url,
    allRo: gh.build({ token: GOOD, access: "readonly", toolsets: "all" }).url,
    allFull: gh.build({ token: GOOD, access: "full", toolsets: "all" }).url,
  };
  check("url default readonly", urls.defaultRo === "https://api.githubcopilot.com/mcp/readonly", urls.defaultRo);
  check("url default full", urls.defaultFull === "https://api.githubcopilot.com/mcp/", urls.defaultFull);
  check("url all readonly", urls.allRo === "https://api.githubcopilot.com/mcp/x/all/readonly", urls.allRo);
  check("url all full", urls.allFull === "https://api.githubcopilot.com/mcp/x/all", urls.allFull);
  const messy = gh.build({ token: "  Bearer \n\"" + GOOD + "\"  \r\n", access: "readonly", toolsets: "default" });
  check("messy paste still builds clean Bearer header", messy.headers.Authorization === "Bearer " + GOOD, "hidden");
  check("messy paste keeps readonly URL", messy.url === urls.defaultRo);

  // ---- unmask / MASK leak ----
  const saved = { type: "http", url: "https://example.test/mcp/", headers: { Authorization: "Bearer " + GOOD } };
  const masked = maskServer(saved);
  check("mask hides token", masked.headers.Authorization === "Bearer " + MASK);
  check("mask is non-ASCII", /[^\x20-\x7E]/.test(masked.headers.Authorization));
  const restored = unmaskServer({ type: "http", url: saved.url, headers: { Authorization: "Bearer " + MASK } }, saved);
  check("unmask restores real token", restored.headers.Authorization === "Bearer " + GOOD);
  const caseDiff = unmaskServer({ type: "http", url: saved.url, headers: { authorization: "Bearer " + MASK } }, saved);
  check("unmask restores across header case", caseDiff.headers.authorization === "Bearer " + GOOD);
  const noPrev = unmaskServer({ type: "http", url: saved.url, headers: { Authorization: "Bearer " + MASK } }, undefined);
  check("no prev leaves MASK", stillMasked(noPrev));
  throws("validate rejects MASK when no prev", () => validateAndSanitizeServer(structuredClone(noPrev), { name: "github" }), /GitHub token missing or malformed/);
  const cleaned = validateAndSanitizeServer(structuredClone(restored), { name: "github" });
  check("validate accepts unmasked token", cleaned.headers.Authorization === "Bearer " + GOOD);

  const messyCfg = { type: "http", url: saved.url, headers: { Authorization: "Bearer  Bearer " + GOOD + " \n" } };
  const norm = validateAndSanitizeServer(messyCfg, { name: "github" });
  check("validate normalizes double Bearer + newline", norm.headers.Authorization === "Bearer " + GOOD);

  // CRLF custom header lines
  const crlfText = "Authorization: Bearer " + GOOD + "\r\nX-Test: 1\r\n";
  const parsed = {};
  for (const raw of crlfText.split(/\r?\n/)) {
    const l = raw.trim(); if (!l) continue;
    const i = l.indexOf(":");
    const k = l.slice(0, i).trim();
    let v = l.slice(i + 1).trim();
    if (/^authorization$/i.test(k)) v = sanitizeAuthHeader(v, "Authorization token");
    parsed[k] = v;
  }
  check("CRLF header parse", parsed.Authorization === "Bearer " + GOOD && parsed["X-Test"] === "1");

  // ---- mock MCP via McpManager ----
  const mock = await startMock({ expected: GOOD });
  const mcp = new McpManager({ info() {}, warn() {} });
  const cleanRes = await mcp.test("github", { type: "http", url: mock.url, headers: { Authorization: "Bearer " + GOOD } });
  check("clean token connects", !!(cleanRes.ok && cleanRes.tools?.includes("get_me")), JSON.stringify({ ok: cleanRes.ok, tools: cleanRes.tools, error: cleanRes.error }));
  check("clean token sent well-formed header", mock.seen.every((s) => s.wellFormed && !s.hasMask && s.auth === "Bearer " + GOOD));

  mock.seen.length = 0;
  const messyRes = await mcp.test("github", { type: "http", url: mock.url, headers: { Authorization: "Bearer " + GOOD + "\n " } });
  check("trailing newline is sanitized before send", !!(messyRes.ok && messyRes.tools?.includes("get_me")), messyRes.error);
  check("newline case did not send CR/LF or MASK", mock.seen.every((s) => s.wellFormed && !s.hasMask && s.auth === "Bearer " + GOOD));

  mock.seen.length = 0;
  const prefRes = await mcp.test("github", { type: "http", url: mock.url, headers: { Authorization: "Bearer Bearer " + GOOD } });
  check("pasted Bearer prefix is sanitized before send", !!(prefRes.ok && prefRes.tools?.includes("get_me")), prefRes.error);
  check("no double Bearer on the wire", mock.seen.every((s) => s.auth === "Bearer " + GOOD));

  mock.seen.length = 0;
  const maskRes = await mcp.test("github", { type: "http", url: mock.url, headers: { Authorization: "Bearer " + MASK } });
  check("MASK is rejected before any request", maskRes.ok === false && /GitHub token missing or malformed/.test(maskRes.error), maskRes.error);
  check("MASK never reached the server", mock.seen.length === 0, String(mock.seen.length));

  mock.seen.length = 0;
  const maskedEdit = unmaskServer({ type: "http", url: mock.url, headers: { Authorization: "Bearer " + MASK } }, { type: "http", url: mock.url, headers: { Authorization: "Bearer " + GOOD } });
  const editRes = await mcp.test("github", maskedEdit);
  check("edited server with masked value restores token and connects", !!(editRes.ok && editRes.tools?.includes("get_me")), editRes.error);
  check("restored edit did not send MASK", mock.seen.every((s) => !s.hasMask && s.auth === "Bearer " + GOOD));

  // URL variants (path prefixes on the same mock)
  for (const [label, suffix] of [["readonly", "readonly"], ["all", "x/all"], ["all/readonly", "x/all/readonly"], ["root", ""]]) {
    mock.seen.length = 0;
    const u = mock.url.replace(/\/mcp\/?$/, "/mcp/" + suffix);
    const r = await mcp.test("github", { type: "http", url: u, headers: { Authorization: "Bearer " + GOOD } });
    check("url variant " + label, !!(r.ok && r.tools?.includes("get_me")), r.error || u);
  }

  // ---- helper HTTP API ----
  const helperPort = 18931;
  const helperTok = "helper-test-token-authhdr";
  const cfgPath = path.join(os.tmpdir(), "lmw-authhdr-" + Date.now() + ".json");
  fs.writeFileSync(cfgPath, JSON.stringify({
    port: helperPort, host: "127.0.0.1", token: helperTok,
    workspaceRoots: [os.tmpdir()], allowOutsideWorkspace: false,
    allowedOrigins: ["https://redcommand025.github.io"],
    proxyLmStudio: false, mcpServers: {},
  }, null, 2));
  const helper = startHelper({ port: helperPort, token: helperTok, configPath: cfgPath });
  const helperBase = `http://127.0.0.1:${helperPort}`;
  try {
    const health = await waitHealth(helperBase);
    check("helper version >= 1.1.3", /^(?:[2-9]\.\d+\.\d+|1\.(1\.([3-9]|\d\d)|[2-9]\.\d+))$/.test(health.version), JSON.stringify(health));
    const banner = helper.getOut();
    check("banner mentions Rig address / Tailscale", /Rig address/.test(banner) && /tailscale funnel/i.test(banner), "banner hidden");
    check("banner no longer says Agent settings + cloudflared only", !/site → Agent settings/.test(banner));

    const add = await helperApi(helperBase, helperTok, "PUT", "/api/mcp/servers/github", {
      type: "http", url: mock.url, headers: { Authorization: "Bearer \n" + GOOD + "  " },
    });
    const st = add.json?.servers?.find((s) => s.name === "github");
    check("helper add with messy token connects", add.status === 200 && st?.status === "connected", st?.error || add.json?.error);
    check("helper public config is masked", add.json?.config?.github?.headers?.Authorization === "Bearer " + MASK);

    // Re-save the masked public config (edit/re-save)
    mock.seen.length = 0;
    const resave = await helperApi(helperBase, helperTok, "PUT", "/api/mcp", { mcpServers: add.json.config });
    const st2 = resave.json?.servers?.find((s) => s.name === "github");
    check("re-save of masked JSON stays connected", resave.status === 200 && st2?.status === "connected", st2?.error || resave.json?.error);
    check("re-save did not send MASK", mock.seen.every((s) => !s.hasMask && s.auth === "Bearer " + GOOD));

    // Header key case mismatch on unmask through API
    mock.seen.length = 0;
    const recase = await helperApi(helperBase, helperTok, "PUT", "/api/mcp/servers/github", {
      type: "http", url: mock.url, headers: { authorization: "Bearer " + MASK },
    });
    const st3 = recase.json?.servers?.find((s) => s.name === "github");
    check("case-mismatched masked header unmasks", recase.status === 200 && st3?.status === "connected", st3?.error || recase.json?.error);

    // Reconnect
    mock.seen.length = 0;
    const rec = await helperApi(helperBase, helperTok, "POST", "/api/mcp/servers/github/restart", {});
    const st4 = rec.json?.servers?.find((s) => s.name === "github");
    check("reconnect uses saved real token", rec.status === 200 && st4?.status === "connected", st4?.error);
    check("reconnect did not send MASK", mock.seen.every((s) => !s.hasMask && s.wellFormed));

    // Missing prev + MASK must 400 and not save
    const diskBefore = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const bad = await helperApi(helperBase, helperTok, "PUT", "/api/mcp/servers/newgh", {
      type: "http", url: mock.url, headers: { Authorization: "Bearer " + MASK },
    });
    check("MASK with no prev is rejected", bad.status === 400 && /GitHub token missing or malformed|paste it again/i.test(bad.json?.error || ""), bad.json?.error);
    const diskAfter = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    check("rejected MASK was not saved", !diskAfter.mcpServers?.newgh);
    check("saved github header is the real token, not MASK", diskAfter.mcpServers?.github?.headers?.Authorization === "Bearer " + GOOD || diskAfter.mcpServers?.github?.headers?.authorization === "Bearer " + GOOD);

    // Custom CRLF headers via test endpoint (already-sanitized Authorization)
    mock.seen.length = 0;
    const crlfCfg = { type: "http", url: mock.url, headers: parsed };
    const crlfTest = await helperApi(helperBase, helperTok, "POST", "/api/mcp/test", { name: "github", config: crlfCfg });
    check("CRLF-parsed custom headers test ok", crlfTest.status === 200 && crlfTest.json?.ok, crlfTest.json?.error);
  } finally {
    helper.child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    try { helper.child.kill("SIGKILL"); } catch {}
    try { fs.unlinkSync(cfgPath); } catch {}
  }

  await new Promise((r) => mock.server.close(r));

  // ---- optional real GitHub MCP check (never print the token) ----
  let ghTok = "";
  try {
    const { execFileSync } = await import("node:child_process");
    ghTok = execFileSync("gh", ["auth", "token"], { encoding: "utf8", timeout: 5000 }).trim();
  } catch { ghTok = ""; }
  if (ghTok && /^gh[pous]_|github_pat_/.test(ghTok) && !/[^\x20-\x7E]/.test(ghTok)) {
    const cleanH = sanitizeAuthHeader("Bearer " + ghTok + "\n", "GitHub token");
    check("real token sanitizes without changing length much", /^Bearer \S+$/.test(cleanH) && !cleanH.includes("\n"));
    const variants = [
      "https://api.githubcopilot.com/mcp/",
      "https://api.githubcopilot.com/mcp/readonly",
      "https://api.githubcopilot.com/mcp/x/all",
      "https://api.githubcopilot.com/mcp/x/all/readonly",
    ];
    for (const url of variants) {
      try {
        const r = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: cleanH,
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "lmw-test", version: "1" } } }),
          signal: AbortSignal.timeout(15000),
        });
        const text = await r.text();
        const badly = /badly formatted/i.test(text);
        check("real GitHub " + url.replace("https://api.githubcopilot.com", "") + " not badly-formatted", !badly && r.status !== 400, "HTTP " + r.status);
      } catch (e) {
        check("real GitHub " + url + " request", false, e.message);
      }
    }
    // Prove a deliberately bad header is what GitHub calls "badly formatted"
    try {
      const r = await fetch("https://api.githubcopilot.com/mcp/readonly", {
        method: "POST",
        headers: {
          Authorization: "Bearer Bearer " + ghTok,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "lmw-test", version: "1" } } }),
        signal: AbortSignal.timeout(15000),
      });
      const text = await r.text();
      check("GitHub rejects double Bearer as badly formatted", r.status === 400 && /badly formatted/i.test(text), "HTTP " + r.status);
    } catch (e) {
      check("GitHub double-Bearer probe", false, e.message);
    }
  } else {
    log("SKIP real GitHub MCP check (no usable gh token on this box)");
  }

  log("FAILED:", failed.length ? failed : "none");
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });