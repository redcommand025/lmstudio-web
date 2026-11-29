// MCP client manager: connects to stdio and remote (Streamable HTTP / SSE) MCP servers.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { expandHome } from "./config.js";

const clean = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, "_");
export function mcpToolName(server, tool) {
  let n = `mcp__${clean(server)}__${clean(tool)}`;
  if (n.length > 64) n = n.slice(0, 64);
  return n;
}

export class McpManager {
  constructor(log = console) {
    this.servers = new Map(); // name -> { config, client, transport, status, error, tools, stderr }
    this.log = log;
  }

  status() {
    return [...this.servers.entries()].map(([name, s]) => ({
      name,
      config: s.config,
      status: s.status,
      error: s.error || null,
      stderr: (s.stderr || "").slice(-2000),
      tools: (s.tools || []).map((t) => ({ name: t.name, description: t.description || "", readOnly: !!t.annotations?.readOnlyHint })),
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
        await client.connect(transport, { timeout: (config.startupTimeoutSeconds || 120) * 1000 });
      } else if (config.url) {
        const url = new URL(config.url);
        const requestInit = { headers: config.headers || {} };
        const type = (config.type || config.transport || "").toLowerCase();
        if (type === "sse") {
          transport = new SSEClientTransport(url, { requestInit, eventSourceInit: { fetch: (u, init) => fetch(u, { ...init, headers: { ...(init?.headers || {}), ...(config.headers || {}) } }) } });
          await client.connect(transport);
        } else {
          try {
            transport = new StreamableHTTPClientTransport(url, { requestInit });
            await client.connect(transport);
          } catch (e) {
            if (type === "http" || type === "streamable-http" || type === "streamablehttp") throw e;
            // Fall back to legacy SSE transport.
            transport = new SSEClientTransport(url, { requestInit, eventSourceInit: { fetch: (u, init) => fetch(u, { ...init, headers: { ...(init?.headers || {}), ...(config.headers || {}) } }) } });
            await client.connect(transport);
          }
        }
      } else throw new Error('Server config needs either "command" (stdio) or "url" (remote).');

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
      s.status = "error";
      s.error = e.message || String(e);
      this.log.warn?.(`[mcp] ${name}: ${s.error}`);
    }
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
