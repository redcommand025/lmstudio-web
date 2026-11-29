#!/usr/bin/env node
// LM Studio Web — rig helper ("agent server").
// Gives the LM Studio Web agent mode sandboxed tools (files, search, terminal,
// web, browser), connects to MCP servers, and can proxy LM Studio so only one
// tunnel is needed. Every request (except /health) needs the bearer token.
import http from "node:http";
import os from "node:os";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { parseArgs, loadConfig, saveConfig, expandHome } from "./config.js";
import { builtinTools, makeSandbox, readRules, classifyCommand } from "./tools.js";
import { browserTools, browserAvailable, installBrowser } from "./browser.js";
import { McpManager } from "./mcp.js";
import fs from "node:fs";
import path from "node:path";

const VERSION = "1.0.0";
const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(`LM Studio Web rig helper v${VERSION}

Usage: npx github:redcommand025/lmstudio-web [options]
       node agent-server/server.js [options]

Options:
  --root <dir>         Workspace folder the agent may use (repeatable). Saved to config.
  --allow-outside      Let file tools use paths outside the workspace (saved).
  --sandbox            Turn outside access back off (saved).
  --port <n>           Port to listen on (default 8765).
  --host <addr>        Interface to bind (default 127.0.0.1).
  --origin <url>       Extra allowed browser origin for CORS (repeatable).
  --lmstudio-url <u>   LM Studio server to proxy at /lmstudio (default http://localhost:1234).
  --lmstudio-token <t> LM Studio API token to add when proxying.
  --no-proxy           Disable the /lmstudio proxy.
  --rotate-token       Generate a new access token.
  --print-token        Print the token and exit.
  --install-browser    Install Playwright + Chromium for the browser tools, then exit.
  --config <file>      Use a different config file (default ~/.lmstudio-agent/config.json).
`);
  process.exit(0);
}
if (args.installBrowser) await installBrowser();

const { cfg, file: CONFIG_FILE, created } = loadConfig(args);
if (args.printToken) { console.log(cfg.token); process.exit(0); }
const save = () => saveConfig(cfg, CONFIG_FILE);

const sandbox = makeSandbox(cfg);
const builtins = { ...builtinTools(cfg, sandbox), ...(cfg.browser?.enabled !== false ? browserTools(cfg) : {}) };
const mcp = new McpManager({ info: (m) => console.log(m), warn: (m) => console.warn(m) });
const running = new Map(); // call id -> AbortController

function toolList() {
  const list = Object.entries(builtins).map(([name, t]) => ({ name, description: t.description, parameters: t.parameters, readOnly: !!t.readOnly, source: "builtin" }));
  return list.concat(mcp.toolDefs());
}

// ---------- HTTP helpers ----------
function corsHeaders(req) {
  const origin = req.headers.origin;
  if (!origin) return {};
  if (!cfg.allowedOrigins.map((o) => o.replace(/\/+$/, "")).includes(origin)) return null;
  return {
    "Access-Control-Allow-Origin": origin,
    "Vary": "Origin",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Private-Network": "true",
    "Access-Control-Max-Age": "600",
  };
}
function send(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}
async function readJson(req) {
  let data = "";
  for await (const chunk of req) { data += chunk; if (data.length > 20_000_000) throw new Error("Body too large"); }
  return data ? JSON.parse(data) : {};
}
const failures = new Map();
function authOk(req) {
  const ip = req.headers["cf-connecting-ip"] || req.socket.remoteAddress;
  const f = failures.get(ip);
  if (f && f.count >= 20 && Date.now() - f.t < 60_000) return "ratelimited";
  const h = req.headers.authorization || "";
  const tok = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  const a = Buffer.from(tok), b = Buffer.from(cfg.token);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) {
    const cur = f && Date.now() - f.t < 60_000 ? f : { count: 0, t: Date.now() };
    cur.count++; failures.set(ip, cur);
  }
  return ok;
}

// ---------- Routes ----------
async function handleToolCall(req, res, cors) {
  const { name, arguments: a = {}, id = crypto.randomUUID() } = await readJson(req);
  res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-cache", "X-Accel-Buffering": "no", ...cors });
  const emit = (o) => { try { res.write(JSON.stringify(o) + "\n"); } catch {} };
  const ctrl = new AbortController();
  running.set(id, ctrl);
  res.on("close", () => { if (!res.writableFinished) ctrl.abort(); });
  const ctx = { emit, signal: ctrl.signal, onAbort: (fn) => ctrl.signal.addEventListener("abort", fn, { once: true }) };
  emit({ type: "start", id });
  const started = Date.now();
  console.log(`[tool] ${name} ${JSON.stringify(a).slice(0, 200)}`);
  try {
    let result;
    if (builtins[name]) result = await builtins[name].run(a, ctx);
    else if (name.startsWith("mcp__")) result = await mcp.call(name, a, ctrl.signal);
    else throw new Error(`Unknown tool: ${name}`);
    emit({ type: "result", ok: !result.isError, content: String(result.content ?? ""), display: result.display || null, ms: Date.now() - started });
  } catch (e) {
    emit({ type: "result", ok: false, content: `Error: ${e.message || e}`, display: null, ms: Date.now() - started });
  } finally {
    running.delete(id);
    res.end();
  }
}

async function handlePreview(req, res, cors) {
  const { name, arguments: a = {} } = await readJson(req);
  const t = builtins[name];
  try {
    const pv = t?.preview ? await t.preview(a) : {};
    send(res, 200, { ok: true, diff: pv.diff || null, danger: pv.danger || (name === "run_command" ? classifyCommand(a.command) : []) }, cors);
  } catch (e) {
    send(res, 200, { ok: false, error: e.message }, cors);
  }
}

async function proxyLmStudio(req, res, cors, rest) {
  if (!cfg.proxyLmStudio) return send(res, 404, { error: "LM Studio proxy is disabled on this helper." }, cors);
  const target = cfg.lmstudioUrl.replace(/\/+$/, "") + "/" + rest;
  const headers = {};
  for (const h of ["content-type", "accept"]) if (req.headers[h]) headers[h] = req.headers[h];
  if (cfg.lmstudioToken) headers.authorization = "Bearer " + cfg.lmstudioToken;
  const ctrl = new AbortController();
  res.on("close", () => { if (!res.writableFinished) ctrl.abort(); });
  try {
    const hasBody = !["GET", "HEAD"].includes(req.method);
    const up = await fetch(target, { method: req.method, headers, body: hasBody ? Readable.toWeb(req) : undefined, duplex: hasBody ? "half" : undefined, signal: ctrl.signal });
    const outHeaders = { ...cors, "Content-Type": up.headers.get("content-type") || "application/json", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" };
    res.writeHead(up.status, outHeaders);
    if (up.body) Readable.fromWeb(up.body).on("error", () => res.end()).pipe(res);
    else res.end();
  } catch (e) {
    if (!res.headersSent) send(res, 502, { error: { message: `Helper could not reach LM Studio at ${cfg.lmstudioUrl}: ${e.cause?.code || e.message}. Is the LM Studio server running?` } }, cors);
    else res.end();
  }
}

const server = http.createServer(async (req, res) => {
  const cors = corsHeaders(req);
  if (cors === null) return send(res, 403, { error: `Origin ${req.headers.origin} is not allowed. Add it with --origin.` });
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  const url = new URL(req.url, "http://x");
  const p = url.pathname.replace(/\/+$/, "") || "/";
  try {
    if (p === "/health" || p === "/") return send(res, 200, { ok: true, name: "lmstudio-web-agent", version: VERSION }, cors);
    const auth = authOk(req);
    if (auth === "ratelimited") return send(res, 429, { error: "Too many failed attempts. Try again in a minute." }, cors);
    if (!auth) return send(res, 401, { error: "Missing or invalid helper token." }, cors);

    if (p.startsWith("/lmstudio/") || p === "/lmstudio") return await proxyLmStudio(req, res, cors, req.url.replace(/^\/lmstudio\/?/, ""));
    if (p === "/api/info" && req.method === "GET") {
      return send(res, 200, {
        version: VERSION,
        platform: process.platform,
        os: `${os.type()} ${os.release()} (${os.arch()})`,
        hostname: os.hostname(),
        shell: cfg.shell || (process.platform === "win32" ? "cmd.exe" : process.env.SHELL || "/bin/sh"),
        workspaceRoots: cfg.workspaceRoots,
        allowOutsideWorkspace: cfg.allowOutsideWorkspace,
        lmstudioProxy: cfg.proxyLmStudio,
        lmstudioUrl: cfg.lmstudioUrl,
        browserAvailable: cfg.browser?.enabled !== false && (await browserAvailable()),
        rules: await readRules(cfg),
        mcp: mcp.status().map((s) => ({ name: s.name, status: s.status, error: s.error, toolCount: s.tools.length })),
        configFile: CONFIG_FILE,
      }, cors);
    }
    if (p === "/api/tools" && req.method === "GET") return send(res, 200, { tools: toolList() }, cors);
    if (p === "/api/tools/call" && req.method === "POST") return await handleToolCall(req, res, cors);
    if (p === "/api/tools/preview" && req.method === "POST") return await handlePreview(req, res, cors);
    if (p === "/api/tools/abort" && req.method === "POST") {
      const { id } = await readJson(req);
      running.get(id)?.abort();
      return send(res, 200, { ok: running.has(id) }, cors);
    }
    if (p === "/api/config" && req.method === "PUT") {
      const body = await readJson(req);
      if (Array.isArray(body.workspaceRoots) && body.workspaceRoots.length) {
        const roots = body.workspaceRoots.map((r) => path.resolve(expandHome(String(r))));
        for (const r of roots) fs.mkdirSync(r, { recursive: true });
        cfg.workspaceRoots = roots;
      }
      if (typeof body.commandTimeoutSeconds === "number") cfg.commandTimeoutSeconds = body.commandTimeoutSeconds;
      save();
      return send(res, 200, { ok: true, workspaceRoots: cfg.workspaceRoots }, cors);
    }
    if (p === "/api/mcp" && req.method === "GET") return send(res, 200, { servers: mcp.status(), config: cfg.mcpServers }, cors);
    if (p === "/api/mcp" && req.method === "PUT") {
      // Replace the whole mcpServers object (JSON editor).
      const body = await readJson(req);
      const servers = body.mcpServers ?? body;
      if (typeof servers !== "object" || Array.isArray(servers)) return send(res, 400, { error: "Expected {\"mcpServers\": {...}}" }, cors);
      cfg.mcpServers = servers; save();
      await mcp.syncAll(cfg.mcpServers);
      return send(res, 200, { servers: mcp.status(), config: cfg.mcpServers }, cors);
    }
    const m = p.match(/^\/api\/mcp\/servers\/([^/]+)(\/restart)?$/);
    if (m) {
      const name = decodeURIComponent(m[1]);
      if (m[2] && req.method === "POST") {
        if (!cfg.mcpServers[name]) return send(res, 404, { error: "No such server" }, cors);
        await mcp.start(name, cfg.mcpServers[name]);
      } else if (req.method === "PUT") {
        const body = await readJson(req);
        if (!body || (!body.command && !body.url)) return send(res, 400, { error: 'Server needs "command" or "url".' }, cors);
        cfg.mcpServers[name] = body; save();
        await mcp.start(name, body);
      } else if (req.method === "DELETE") {
        delete cfg.mcpServers[name]; save();
        await mcp.stop(name, true);
      } else return send(res, 405, { error: "Method not allowed" }, cors);
      return send(res, 200, { servers: mcp.status(), config: cfg.mcpServers }, cors);
    }
    return send(res, 404, { error: "Not found" }, cors);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: e.message || String(e) }, cors);
    else res.end();
  }
});

server.listen(cfg.port, cfg.host, async () => {
  const line = "─".repeat(64);
  console.log(`\n${line}\n LM Studio Web rig helper v${VERSION}  →  http://${cfg.host}:${cfg.port}\n${line}`);
  console.log(` Access token : ${cfg.token}`);
  console.log(` Workspace    : ${cfg.workspaceRoots.join(", ")}${cfg.allowOutsideWorkspace ? "  (outside access ALLOWED)" : "  (sandboxed)"}`);
  console.log(` Allowed sites: ${cfg.allowedOrigins.join(", ")}`);
  console.log(` LM Studio    : ${cfg.proxyLmStudio ? `proxied at /lmstudio → ${cfg.lmstudioUrl}` : "proxy off"}`);
  console.log(` Config file  : ${CONFIG_FILE}${created ? "  (created)" : ""}`);
  console.log(`${line}\n Next: in another terminal run\n   cloudflared tunnel --url http://localhost:${cfg.port}\n then paste the https URL + token into the site → Agent settings.\n${line}\n`);
  await mcp.syncAll(cfg.mcpServers);
});

const shutdown = async () => { await mcp.closeAll(); process.exit(0); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
