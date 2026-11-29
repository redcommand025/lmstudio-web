// Test-only: a tiny OAuth-protected MCP server (not shipped; node agent-server/test/mock-oauth-mcp.mjs).
import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
const PORT = 9911, BASE = `http://127.0.0.1:${PORT}`;
const send = (res, s, b, h = {}) => { res.writeHead(s, { "content-type": "application/json", ...h }); res.end(JSON.stringify(b)); };
const body = (req) => new Promise((r) => { let d = ""; req.on("data", (c) => (d += c)); req.on("end", () => r(d)); });
http.createServer(async (req, res) => {
  const u = new URL(req.url, BASE);
  if (u.pathname.startsWith("/.well-known/oauth-protected-resource")) return send(res, 200, { resource: BASE + "/mcp", authorization_servers: [BASE] });
  if (u.pathname.startsWith("/.well-known/oauth-authorization-server")) return send(res, 200, { issuer: BASE, authorization_endpoint: BASE + "/authorize", token_endpoint: BASE + "/token", registration_endpoint: BASE + "/register", response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
  if (u.pathname === "/register") { const b = JSON.parse(await body(req)); return send(res, 201, { ...b, client_id: "mock-client" }); }
  if (u.pathname === "/authorize") { const r = new URL(u.searchParams.get("redirect_uri")); r.searchParams.set("code", "mock-code"); r.searchParams.set("state", u.searchParams.get("state")); res.writeHead(302, { location: r.toString() }); return res.end(); }
  if (u.pathname === "/token") { const b = new URLSearchParams(await body(req)); if (b.get("code") !== "mock-code" || !b.get("code_verifier")) return send(res, 400, { error: "invalid_grant" }); return send(res, 200, { access_token: "mock-access", token_type: "Bearer", expires_in: 3600, refresh_token: "mock-refresh" }); }
  if (u.pathname === "/mcp") {
    if (req.headers.authorization !== "Bearer mock-access") return send(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource"` });
    const server = new McpServer({ name: "mock-oauth", version: "1" });
    server.tool("whoami", "Who am I", {}, async () => ({ content: [{ type: "text", text: "you are the mock oauth user" }] }));
    const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(t);
    const raw = await body(req);
    return t.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
  }
  send(res, 404, {});
}).listen(PORT, () => console.log("mock oauth mcp on", PORT));
