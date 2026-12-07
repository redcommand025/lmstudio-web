// MCP client manager: connects to stdio and remote (Streamable HTTP / SSE) MCP servers.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { expandHome } from "./config.js";
import { FileOAuthProvider } from "./oauth.js";
import { validateAndSanitizeServer } from "./secrets.js";
import { longFetch } from "./http-agent.js";

// Merge request headers (plain object, array or Headers) with the server's configured headers.
export function mergeHeaders(base, extra) {
  const h = new Headers(base || {});
  for (const [k, v] of Object.entries(extra || {})) if (v != null) h.set(k, String(v));
  return h;
}

const clean = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, "_");
export function mcpToolName(server, tool) {
  let n = `mcp__${clean(server)}__${clean(tool)}`;
  if (n.length > 64) n = n.slice(0, 64);
  return n;
}

export class McpManager {
  constructor(log = console, opts = {}) {
    this.servers = new Map(); // name -> { config, client, transport, status, error, tools, stderr, authUrl }
    this.log = log;
    this.oauthDir = opts.oauthDir;
    this.defaultRedirect = opts.defaultRedirect || (() => "http://localhost:8765/oauth/callback");
  }

  wantsOAuth(config) {
    return !!config.url && (config.auth === "oauth" || config.oauth === true);
  }
  provider(name, config) {
    return new FileOAuthProvider({
      dir: this.oauthDir,
      server: name,
      redirectUrl: config.oauthRedirectUrl || this.defaultRedirect(),
      onAuthUrl: (u) => { const s = this.servers.get(name); if (s) s.authUrl = u; },
    });
  }

  status() {
    return [...this.servers.entries()].map(([name, s]) => ({
      name,
      config: s.config,
      status: s.status,
      error: s.error || null,
      stderr: (s.stderr || "").slice(-2000),
      tools: (s.tools || []).map((t) => ({ name: t.name, description: t.description || "", readOnly: !!t.annotations?.readOnlyHint })),
      authUrl: s.status === "needs_auth" ? s.authUrl || null : null,
      oauth: this.wantsOAuth(s.config),
    }));
  }

  async syncAll(mcpServers) {
    const wanted = new Set(Object.keys(mcpServers || {}));
    for (const name of [...this.servers.keys()]) if (!wanted.has(name)) await this.stop(name, true);
    await Promise.all([...wanted].map((name) => this.start(name, mcpServers[name])));
  }

  async stop(name, remove = false) {
    const s = this.servers.get(name);
    if (s?.client) { try { await s.client.close(); } catch {} }
    if (remove) this.servers.delete(name);
    else if (s) Object.assign(s, { client: null, transport: null, status: "stopped", tools: [] });
  }

  async start(name, config) {
    await this.stop(name, true);
    const s = { config, status: "connecting", error: null, tools: [], stderr: "" };
    this.servers.set(name, s);
    if (config.disabled) { s.status = "disabled"; return; }
    try {
      validateAndSanitizeServer(config, { name });
      s.config = config;
      const { client, transport } = await this._connect(name, config, s);
      s.client = client;
      s.transport = transport;
      transport.onclose = () => { if (s.client === client) { s.status = "disconnected"; s.tools = []; } };
      await this.refreshTools(name);
      try {
        client.setNotificationHandler(ToolListChangedNotificationSchema, () => this.refreshTools(name).catch(() => {}));
      } catch {}
      s.status = "connected";
      this.log.info?.(`[mcp] ${name}: connected, ${s.tools.length} tools`);
    } catch (e) {
      if (e instanceof UnauthorizedError || e?.name === "UnauthorizedError" || /unauthorized|401/i.test(e?.message || "")) {
        if (this.wantsOAuth(config)) {
          s.status = "needs_auth";
          s.error = s.authUrl ? "Sign-in required: click Sign in to authorize this server." : `Sign-in required, but no sign-in link was produced: ${e.message}`;
        } else {
          s.status = "error";
          s.error = `Unauthorized (401). Check the token/API key. If this server uses OAuth sign-in instead, re-add it with "Sign in with OAuth". (${e.message})`;
        }
      } else {
        s.status = "error";
        s.error = e.message || String(e);
      }
      this.log.warn?.(`[mcp] ${name}: ${s.status}: ${s.error}`);
    }
  }

  // Connect to a server without registering it (used by start() and by "Test").
  async _connect(name, config, s = { stderr: "" }) {
      const client = new Client({ name: "lmstudio-web-agent", version: "1.0.0" }, { capabilities: {} });
      let transport;
      if (config.command) {
        transport = new StdioClientTransport({
          command: expandHome(config.command),
          args: (config.args || []).map(String),
          env: { ...process.env, ...(config.env || {}) },
          cwd: config.cwd ? expandHome(config.cwd) : undefined,
          stderr: "pipe",
        });
        transport.stderr?.on("data", (d) => { s.stderr = (s.stderr + d.toString()).slice(-8000); });
        s.transport = transport;
        await client.connect(transport, { timeout: (config.startupTimeoutSeconds || 120) * 1000 });
      } else if (config.url) {
        const url = new URL(config.url);
        const requestInit = { headers: config.headers || {} };
        // The SDK passes a Headers instance (Accept, Content-Type, mcp-session-id, OAuth Authorization...).
        // Spreading a Headers object yields {}, so merge through Headers to keep them.
        const mcpFetch = (u, init = {}) => longFetch(u, { ...init, headers: mergeHeaders(init.headers, config.headers) });
        const type = (config.type || config.transport || "").toLowerCase();
        if (this.wantsOAuth(config)) {
          const authProvider = this.provider(name, config);
          s.provider = authProvider;
          transport = type === "sse"
            ? new SSEClientTransport(url, { requestInit, authProvider, fetch: mcpFetch, eventSourceInit: { fetch: mcpFetch } })
            : new StreamableHTTPClientTransport(url, { requestInit, authProvider, fetch: mcpFetch });
          s.transport = transport;
          await client.connect(transport);
        } else if (type === "sse") {
          transport = new SSEClientTransport(url, { requestInit, fetch: mcpFetch, eventSourceInit: { fetch: mcpFetch } });
          await client.connect(transport);
        } else {
          try {
            transport = new StreamableHTTPClientTransport(url, { requestInit, fetch: mcpFetch });
            await client.connect(transport);
          } catch (e) {
            if (type === "http" || type === "streamable-http" || type === "streamablehttp") throw e;
            // Fall back to legacy SSE transport.
            transport = new SSEClientTransport(url, { requestInit, fetch: mcpFetch, eventSourceInit: { fetch: mcpFetch } });
            await client.connect(transport);
          }
        }
      } else throw new Error('Server config needs either "command" (stdio) or "url" (remote).');
      return { client, transport };
  }

  // Try a config without saving it: connect, list tools, disconnect.
  async test(name, config, timeoutMs = 120000) {
    const s = { stderr: "" };
    let client;
    try { validateAndSanitizeServer(config, { name }); }
    catch (e) { return { ok: false, error: e.message }; }
    if (this.wantsOAuth(config)) {
      // Don't start a real sign-in from a test; just check the server is there and asks for OAuth.
      try {
        const r = await longFetch(config.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "lmstudio-web-agent", version: "1" } } }), signal: AbortSignal.timeout(15000) });
        if (r.status === 401) return { ok: true, needsAuth: true, tools: [], note: "Server is reachable and uses OAuth sign-in. Add it, then click Sign in." };
        if (r.ok) return { ok: true, tools: [], note: "Server is reachable and did not ask for sign-in." };
        return { ok: false, error: `Server answered HTTP ${r.status}` };
      } catch (e) { return { ok: false, error: e.message }; }
    }
    const timer = new Promise((_, rej) => setTimeout(() => rej(new Error(`Timed out after ${timeoutMs / 1000}s (first run may still be downloading the server; try again).`)), timeoutMs));
    try {
      const r = await Promise.race([this._connect(`__test_${name}`, config, s), timer]);
      client = r.client;
      const tools = [];
      let cursor;
      do { const lt = await client.listTools(cursor ? { cursor } : undefined); tools.push(...(lt.tools || [])); cursor = lt.nextCursor; } while (cursor);
      return { ok: true, tools: tools.map((t) => t.name) };
    } catch (e) {
      const needsAuth = e instanceof UnauthorizedError || /unauthorized|401/i.test(e?.message || "");
      return { ok: false, needsAuth, error: needsAuth && this.wantsOAuth(config) ? "This server needs you to sign in. Click Add & connect, then Sign in." : e.message || String(e), stderr: (s.stderr || "").slice(-3000) };
    } finally {
      try { await client?.close(); } catch {}
      try { await s.transport?.close?.(); } catch {}
    }
  }

  // OAuth callback: exchange the code for tokens and reconnect.
  async finishAuth(state, code) {
    for (const [name, s] of this.servers) {
      if (s.provider && s.provider.pendingState === state && s.transport?.finishAuth) {
        await s.transport.finishAuth(code);
        await this.start(name, s.config);
        return { name, status: this.servers.get(name)?.status, error: this.servers.get(name)?.error };
      }
    }
    throw new Error("This sign-in link is unknown or expired. Start the sign-in again from the site.");
  }

  signOut(name, config) {
    const c = config || this.servers.get(name)?.config;
    if (c && this.oauthDir) this.provider(name, c).clear();
  }

  async refreshTools(name) {
    const s = this.servers.get(name);
    if (!s?.client) return;
    const tools = [];
    let cursor;
    do {
      const r = await s.client.listTools(cursor ? { cursor } : undefined);
      tools.push(...(r.tools || []));
      cursor = r.nextCursor;
    } while (cursor);
    s.tools = tools;
  }

  toolDefs() {
    const out = [];
    for (const [server, s] of this.servers) {
      if (s.status !== "connected") continue;
      const disabled = new Set(s.config.disabledTools || []);
      for (const t of s.tools) {
        if (disabled.has(t.name)) continue;
        out.push({
          name: mcpToolName(server, t.name),
          description: `[MCP: ${server}] ${t.description || t.name}`.slice(0, 1500),
          parameters: t.inputSchema || { type: "object", properties: {} },
          readOnly: !!t.annotations?.readOnlyHint,
          source: "mcp",
          server,
          mcpName: t.name,
          autoApprove: (s.config.autoApprove || s.config.alwaysAllow || []).includes(t.name),
        });
      }
    }
    return out;
  }

  async call(toolName, args, signal) {
    for (const [server, s] of this.servers) {
      if (s.status !== "connected") continue;
      const t = s.tools.find((x) => mcpToolName(server, x.name) === toolName);
      if (!t) continue;
      const timeout = (s.config.timeoutSeconds || s.config.timeout || 300) * 1000;
      const r = await s.client.callTool({ name: t.name, arguments: args || {} }, undefined, { signal, timeout, resetTimeoutOnProgress: true });
      const texts = [];
      const images = [];
      for (const c of r.content || []) {
        if (c.type === "text") texts.push(c.text);
        else if (c.type === "image") { images.push({ mime: c.mimeType, data: c.data }); texts.push(`[image: ${c.mimeType}]`); }
        else if (c.type === "resource") texts.push(c.resource?.text ?? `[resource ${c.resource?.uri}]`);
        else if (c.type === "resource_link") texts.push(`[resource link: ${c.uri}]`);
        else if (c.type === "audio") texts.push(`[audio: ${c.mimeType}]`);
      }
      if (!texts.length && r.structuredContent) texts.push(JSON.stringify(r.structuredContent, null, 2));
      return { content: texts.join("\n\n") || "(no output)", isError: !!r.isError, display: images.length ? { image: images[0] } : undefined };
    }
    throw new Error(`Unknown MCP tool ${toolName}. The server may have disconnected; refresh the tool list.`);
  }

  async closeAll() { for (const name of [...this.servers.keys()]) await this.stop(name, true); }
}
