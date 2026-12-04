// Catalog of verified MCP servers with guided setup. Used by agent.js (Agent settings → MCP servers).
// Each preset: fields the user fills in, setup steps (with links), and build(values, ctx) → helper server config.
// Secrets typed into these forms are sent once to the rig helper, saved in ~/.lmstudio-agent/config.json there,
// and are never stored in the browser or in your account.
(function () {
  const a = (href, text) => `<a href="${href}" target="_blank" rel="noopener">${text}</a>`;
  const lines = (s) => String(s || "").split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
  const NODE = { prereq: "npx" }, UV = { prereq: "uvx" };
  const MASK = "••••••••";

  // Clean a pasted token/key so it can go into an Authorization header or env var.
  function sanitizeSecret(raw, label = "token", opts = {}) {
    let s = String(raw ?? "").replace(/^\uFEFF/, "");
    for (let i = 0; i < 6; i++) {
      const prev = s;
      s = s.trim();
      if (s.length >= 2) {
        const a = s[0], b = s[s.length - 1];
        if ((a === '"' && b === '"') || (a === "'" && b === "'")) s = s.slice(1, -1).trim();
      }
      if (!opts.keepInnerSpace) {
        if (/^(Bearer|Basic|token)\s+/i.test(s)) s = s.replace(/^(Bearer|Basic|token)\s+/i, "");
        else s = s.replace(/[\s\u00A0\u200B\u200C\u200D\uFEFF]+/g, "");
      } else {
        s = s.replace(/[\r\n]+/g, "").trim();
      }
      if (s === prev) break;
    }
    if (!opts.keepInnerSpace) s = s.replace(/[\s\u00A0\u200B\u200C\u200D\uFEFF]+/g, "");
    if (!s) throw new Error(`${label} is empty. Paste it again.`);
    if (s.includes(MASK) || /•{3,}/.test(s)) {
      throw new Error(/github/i.test(label) ? "GitHub token missing or malformed - paste it again" : `${label} missing or malformed - paste it again.`);
    }
    if (!opts.keepInnerSpace && /[^\x20-\x7E]/.test(s)) throw new Error(`${label} contains invalid characters. Paste it again (don't add spaces or quotes).`);
    if (opts.keepInnerSpace && /[^\x20-\x7E\t]/.test(s)) throw new Error(`${label} contains invalid characters. Paste it again.`);
    return s;
  }
  function sanitizeAuthHeader(raw, label = "token") {
    let s = String(raw ?? "").replace(/^\uFEFF/, "").trim();
    if (s.includes(MASK) || /•{3,}/.test(s)) {
      throw new Error(/github/i.test(label) ? "GitHub token missing or malformed - paste it again" : `${label} missing or malformed - paste it again.`);
    }
    if (s.length >= 2) {
      const a = s[0], b = s[s.length - 1];
      if ((a === '"' && b === '"') || (a === "'" && b === "'")) s = s.slice(1, -1).trim();
    }
    const m = s.match(/^(Bearer|Basic|token)\s+([\s\S]+)$/i);
    let scheme = "Bearer", tok = s;
    if (m) {
      scheme = m[1].toLowerCase() === "token" ? "token" : (m[1].toLowerCase() === "basic" ? "Basic" : "Bearer");
      tok = m[2];
    }
    tok = sanitizeSecret(tok, label, { keepInnerSpace: scheme === "Basic" });
    return `${scheme} ${tok}`;
  }

  const CATEGORIES = [
    ["dev", "💻 Developer"],
    ["google", "📧 Google & email"],
    ["chat", "💬 Chat & teams"],
    ["work", "📋 Productivity"],
    ["web", "🔎 Search & web"],
    ["data", "🗄️ Databases"],
    ["home", "🏠 Home"],
    ["util", "🧰 Utilities"],
  ];

  const GOOGLE_SERVICES = [
    ["gmail", "Gmail", "gmail.googleapis.com"],
    ["calendar", "Calendar", "calendar-json.googleapis.com"],
    ["drive", "Drive", "drive.googleapis.com"],
    ["docs", "Docs", "docs.googleapis.com"],
    ["sheets", "Sheets", "sheets.googleapis.com"],
    ["slides", "Slides", "slides.googleapis.com"],
    ["tasks", "Tasks", "tasks.googleapis.com"],
    ["contacts", "Contacts", "people.googleapis.com"],
    ["forms", "Forms", "forms.googleapis.com"],
  ];

  const PRESETS = [
    // ───────────── Developer ─────────────
    {
      id: "github", name: "github", label: "GitHub", icon: "🐙", cat: "dev", auth: "token",
      desc: "Repos, files, issues, pull requests, Actions, code search. GitHub's official MCP server (hosted by GitHub).",
      docs: "https://github.com/github/github-mcp-server",
      steps: [
        `Open ${a("https://github.com/settings/personal-access-tokens/new", "GitHub → New fine-grained token")}. Name it e.g. <i>LM Studio agent</i> and pick an expiration.`,
        `<b>Repository access</b>: <i>All repositories</i> (or <i>Only select repositories</i>).`,
        `<b>Permissions → Repository</b>: Contents, Issues, Pull requests, Metadata = <i>Read-only</i> for a read-only agent, or <i>Read and write</i> if you want it to commit, open PRs and comment. Add Actions / Workflows if you want CI tools.`,
        `Click <b>Generate token</b>, copy it (starts with <code>github_pat_</code>) and paste it below. ${a("https://github.com/settings/tokens/new?scopes=repo,read:org,workflow&description=LM%20Studio%20agent", "Classic token")} works too.`,
      ],
      fields: [
        { key: "token", label: "GitHub token", type: "secret", required: true, placeholder: "github_pat_…" },
        { key: "access", label: "Access", type: "select", default: "readonly", options: [["readonly", "Read-only (safer)"], ["full", "Read & write"]] },
        { key: "toolsets", label: "Tool set", type: "select", default: "default", options: [["default", "Default (repos, issues, PRs, users, context)"], ["all", "Everything (Actions, code security, discussions, gists, projects…)"]] },
      ],
      build: (v) => ({
        type: "http",
        url: "https://api.githubcopilot.com/mcp/" + (v.toolsets === "all" ? "x/all" : "") + (v.access === "readonly" ? (v.toolsets === "all" ? "/readonly" : "readonly") : ""),
        headers: { Authorization: "Bearer " + sanitizeSecret(v.token, "GitHub token") },
      }),
    },
    {
      id: "github-docker", name: "github-local", label: "GitHub (local Docker)", icon: "🐳", cat: "dev", auth: "token", prereq: "docker",
      desc: "Same official GitHub server, run locally in Docker instead of GitHub's hosted endpoint. Also works with GitHub Enterprise.",
      docs: "https://github.com/github/github-mcp-server#local-github-mcp-server",
      steps: [`Install ${a("https://www.docker.com/products/docker-desktop/", "Docker")} on the rig and start it.`, `Create a token as in the GitHub preset and paste it below.`],
      fields: [
        { key: "token", label: "GitHub token", type: "secret", required: true, placeholder: "github_pat_…" },
        { key: "readonly", label: "Read-only", type: "checkbox", default: true },
        { key: "host", label: "GitHub Enterprise host (optional)", type: "text", placeholder: "https://github.mycompany.com" },
      ],
      build: (v) => {
        const env = { GITHUB_PERSONAL_ACCESS_TOKEN: sanitizeSecret(v.token, "GitHub token") };
        const args = ["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN"];
        if (v.readonly) { env.GITHUB_READ_ONLY = "1"; args.push("-e", "GITHUB_READ_ONLY"); }
        if (v.host) { env.GITHUB_HOST = v.host; args.push("-e", "GITHUB_HOST"); }
        args.push("ghcr.io/github/github-mcp-server");
        return { command: "docker", args, env };
      },
    },
    {
      id: "git", name: "git", label: "Git (local repo)", icon: "🌿", cat: "dev", auth: "none", ...UV,
      desc: "Status, diff, log, commit, branch on a local repository (official reference server).",
      docs: "https://github.com/modelcontextprotocol/servers/tree/main/src/git",
      fields: [{ key: "repo", label: "Repository folder on the rig", type: "path", required: true, default: "{WORKSPACE}" }],
      build: (v) => ({ command: "uvx", args: ["mcp-server-git", "--repository", v.repo] }),
    },
    {
      id: "filesystem", name: "filesystem", label: "Filesystem", icon: "📁", cat: "dev", auth: "none", ...NODE,
      desc: "Read/write/search files in the folders you allow (official reference server). The helper already has built-in file tools; use this for extra folders.",
      docs: "https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem",
      fields: [{ key: "dirs", label: "Allowed folders (one per line)", type: "textarea", required: true, default: "{WORKSPACE}" }],
      build: (v) => ({ command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", ...lines(v.dirs)] }),
    },
    {
      id: "context7", name: "context7", label: "Context7 docs", icon: "📚", cat: "dev", auth: "optional",
      desc: "Up-to-date library and framework documentation for coding (Upstash). Works without a key; a free key raises rate limits.",
      docs: "https://github.com/upstash/context7",
      steps: [`Optional: get a free API key at ${a("https://context7.com/dashboard", "context7.com/dashboard")}.`],
      fields: [{ key: "key", label: "API key (optional)", type: "secret", placeholder: "ctx7sk-…" }],
      build: (v) => ({ type: "http", url: "https://mcp.context7.com/mcp", ...(v.key ? { headers: { Authorization: "Bearer " + sanitizeSecret(v.key, "API key") } } : {}) }),
    },
    {
      id: "sentry", name: "sentry", label: "Sentry", icon: "🐞", cat: "dev", auth: "oauth",
      desc: "Errors, issues, releases and traces from Sentry (official hosted server). Sign in with your Sentry account.",
      docs: "https://docs.sentry.io/product/sentry-mcp/",
      fields: [],
      build: () => ({ type: "http", url: "https://mcp.sentry.dev/mcp", auth: "oauth" }),
    },
    {
      id: "supabase", name: "supabase", label: "Supabase", icon: "⚡", cat: "dev", auth: "oauth",
      desc: "Query your Supabase databases, read logs, manage projects (official hosted server). Sign in with your Supabase account.",
      docs: "https://supabase.com/docs/guides/getting-started/mcp",
      fields: [
        { key: "ref", label: "Limit to one project ref (optional)", type: "text", placeholder: "abcd1234efgh" },
        { key: "readonly", label: "Read-only", type: "checkbox", default: true },
      ],
      build: (v) => {
        const q = new URLSearchParams();
        if (v.ref) q.set("project_ref", v.ref.trim());
        if (v.readonly) q.set("read_only", "true");
        const qs = q.toString();
        return { type: "http", url: "https://mcp.supabase.com/mcp" + (qs ? "?" + qs : ""), auth: "oauth" };
      },
    },

    // ───────────── Google ─────────────
    {
      id: "google", name: "google", label: "Google Workspace (Gmail, Calendar, Drive…)", icon: "📧", cat: "google", auth: "google", ...UV,
      desc: "Gmail, Calendar, Drive, Docs, Sheets and more in one server (workspace-mcp, open source, runs on your rig and talks only to Google). Uses your own Google Cloud OAuth client.",
      docs: "https://workspacemcp.com/quick-start",
      steps: [
        `Create (or pick) a project in ${a("https://console.cloud.google.com/projectcreate", "Google Cloud Console")}. It's free.`,
        `Enable the APIs you want: ${GOOGLE_SERVICES.slice(0, 5).map(([, n, api]) => a(`https://console.cloud.google.com/apis/library/${api}`, n)).join(", ")} (click each, then <b>Enable</b>).`,
        `Set up the ${a("https://console.cloud.google.com/auth/overview", "OAuth consent screen")}: app name anything, <b>Audience: External</b> (or Internal for a Workspace org), and under <b>Audience → Test users</b> add your own Gmail address. Leave it in <i>Testing</i>.`,
        `Create a client at ${a("https://console.cloud.google.com/auth/clients/create", "Clients → Create client")}: <b>Application type: Desktop app</b>. Copy the <b>Client ID</b> and <b>Client secret</b> into the fields below.`,
        `Click <b>Add &amp; connect</b>. Then ask the agent something like <i>"list my 5 latest emails"</i>. The first time, the tool replies with a Google sign-in link: open it, pick your account, and approve (Google warns the app is unverified because it's your own; click <i>Continue</i>).`,
        `Signing in from a phone or another computer? After approving, the browser lands on a <code>http://localhost:8000/…</code> page that won't load. Copy that page's full address and paste it into the <b>Finish Google sign-in</b> box that appears on the tool card (or under this server below). The helper finishes it on your rig.`,
        `Note: while the consent screen is in <i>Testing</i>, Google makes you sign in again every 7 days.`,
      ],
      fields: [
        { key: "clientId", label: "OAuth Client ID", type: "text", required: true, placeholder: "1234-abc.apps.googleusercontent.com" },
        { key: "clientSecret", label: "OAuth Client secret", type: "secret", required: true, placeholder: "GOCSPX-…" },
        { key: "email", label: "Your Google email", type: "text", required: true, placeholder: "you@gmail.com" },
        { key: "services", label: "Services", type: "multi", default: ["gmail", "calendar", "drive"], options: GOOGLE_SERVICES.map(([k, n]) => [k, n]) },
        { key: "tier", label: "Tool tier", type: "select", default: "core", options: [["core", "Core (essential tools, small prompt)"], ["extended", "Extended (+ management)"], ["complete", "Complete (everything)"]] },
        { key: "readonly", label: "Read-only (can't send mail or change anything)", type: "checkbox", default: false },
      ],
      build: (v) => {
        const svc = (v.services && v.services.length ? v.services : ["gmail", "calendar", "drive"]);
        const args = ["workspace-mcp", "--single-user", "--tool-tier", v.tier || "core", "--tools", ...svc];
        if (v.readonly) args.push("--read-only");
        return {
          command: "uvx", args,
          env: { GOOGLE_OAUTH_CLIENT_ID: v.clientId.trim(), GOOGLE_OAUTH_CLIENT_SECRET: sanitizeSecret(v.clientSecret, "OAuth Client secret"), USER_GOOGLE_EMAIL: v.email.trim(), OAUTHLIB_INSECURE_TRANSPORT: "1" },
          timeoutSeconds: 300,
        };
      },
    },

    // ───────────── Chat ─────────────
    {
      id: "slack", name: "slack", label: "Slack", icon: "💬", cat: "chat", auth: "token", ...NODE,
      desc: "Read channels, threads, DMs and search messages; optionally post. (korotovsky/slack-mcp-server, the most-used Slack MCP server.)",
      docs: "https://github.com/korotovsky/slack-mcp-server",
      steps: [
        `Go to ${a("https://api.slack.com/apps?new_app=1", "api.slack.com/apps → Create New App")} → <i>From scratch</i>, pick your workspace.`,
        `<b>OAuth &amp; Permissions → User Token Scopes</b>: add <code>channels:history</code>, <code>channels:read</code>, <code>groups:history</code>, <code>groups:read</code>, <code>im:history</code>, <code>im:read</code>, <code>mpim:history</code>, <code>mpim:read</code>, <code>users:read</code>, <code>search:read</code> (and <code>chat:write</code> if you want it to post).`,
        `Click <b>Install to Workspace</b>, approve, and copy the <b>User OAuth Token</b> (starts with <code>xoxp-</code>).`,
      ],
      fields: [
        { key: "token", label: "Slack user token", type: "secret", required: true, placeholder: "xoxp-…" },
        { key: "post", label: "Allow posting messages", type: "checkbox", default: false },
      ],
      build: (v) => {
        const env = {};
        const tok = sanitizeSecret(v.token, "Slack token");
        env[tok.startsWith("xoxb-") ? "SLACK_MCP_XOXB_TOKEN" : "SLACK_MCP_XOXP_TOKEN"] = tok;
        if (v.post) env.SLACK_MCP_ADD_MESSAGE_TOOL = "true";
        return { command: "npx", args: ["-y", "slack-mcp-server@latest", "--transport", "stdio"], env };
      },
    },
    {
      id: "discord", name: "discord", label: "Discord", icon: "🎮", cat: "chat", auth: "token", ...NODE,
      desc: "Read and send messages, manage channels and reactions through your own Discord bot (mcp-discord).",
      docs: "https://github.com/barryyip0625/mcp-discord",
      steps: [
        `Open the ${a("https://discord.com/developers/applications", "Discord Developer Portal")} → <b>New Application</b>.`,
        `<b>Bot</b> tab → <b>Reset Token</b> and copy it. Turn on <b>Message Content Intent</b> (and Server Members Intent).`,
        `<b>OAuth2 → URL Generator</b>: scope <code>bot</code>, permissions such as Read Messages, Send Messages, Read Message History. Open the generated URL to invite the bot to your server.`,
      ],
      fields: [{ key: "token", label: "Bot token", type: "secret", required: true }],
      build: (v) => ({ command: "npx", args: ["-y", "mcp-discord"], env: { DISCORD_TOKEN: sanitizeSecret(v.token, "Bot token") } }),
    },

    // ───────────── Productivity ─────────────
    {
      id: "notion", name: "notion", label: "Notion", icon: "📝", cat: "work", auth: "oauth",
      desc: "Search, read and edit your Notion pages and databases (Notion's official hosted server). Sign in with Notion; no token needed.",
      docs: "https://developers.notion.com/docs/mcp",
      fields: [],
      build: () => ({ type: "http", url: "https://mcp.notion.com/mcp", auth: "oauth" }),
    },
    {
      id: "notion-token", name: "notion-local", label: "Notion (integration token)", icon: "📝", cat: "work", auth: "token", ...NODE,
      desc: "Notion's official local server using an internal integration token (no sign-in pop-up; only pages you share with the integration).",
      docs: "https://github.com/makenotion/notion-mcp-server",
      steps: [
        `Create an internal integration at ${a("https://www.notion.so/profile/integrations", "notion.so/profile/integrations")} and copy its secret (starts with <code>ntn_</code>).`,
        `In Notion, open each page/database the agent may use → <b>⋯ → Connections</b> → add your integration.`,
      ],
      fields: [{ key: "token", label: "Integration secret", type: "secret", required: true, placeholder: "ntn_…" }],
      build: (v) => ({ command: "npx", args: ["-y", "@notionhq/notion-mcp-server"], env: { NOTION_TOKEN: sanitizeSecret(v.token, "Integration secret") } }),
    },
    {
      id: "linear", name: "linear", label: "Linear", icon: "📐", cat: "work", auth: "oauth",
      desc: "Issues, projects, cycles and comments in Linear (official hosted server). Sign in with Linear.",
      docs: "https://linear.app/docs/mcp",
      fields: [],
      build: () => ({ type: "http", url: "https://mcp.linear.app/mcp", auth: "oauth" }),
    },
    {
      id: "atlassian", name: "atlassian", label: "Jira & Confluence", icon: "🧩", cat: "work", auth: "oauth",
      desc: "Atlassian's official remote server for Jira and Confluence Cloud. Sign in with your Atlassian account.",
      docs: "https://support.atlassian.com/rovo/docs/getting-started-with-the-atlassian-remote-mcp-server/",
      fields: [],
      build: () => ({ type: "http", url: "https://mcp.atlassian.com/v1/mcp", auth: "oauth" }),
    },

    // ───────────── Search & web ─────────────
    {
      id: "brave", name: "brave-search", label: "Brave Search", icon: "🦁", cat: "web", auth: "token", ...NODE,
      desc: "Web, news, image and local search (Brave's official server).",
      docs: "https://github.com/brave/brave-search-mcp-server",
      steps: [`Get an API key at ${a("https://api-dashboard.search.brave.com/app/keys", "Brave Search API dashboard")} (free plan available).`],
      fields: [{ key: "key", label: "Brave API key", type: "secret", required: true, placeholder: "BSA…" }],
      build: (v) => ({ command: "npx", args: ["-y", "@brave/brave-search-mcp-server", "--transport", "stdio"], env: { BRAVE_API_KEY: sanitizeSecret(v.key, "Brave API key") } }),
    },
    {
      id: "tavily", name: "tavily", label: "Tavily search", icon: "🔎", cat: "web", auth: "token", ...NODE,
      desc: "AI-oriented web search, extract and crawl (Tavily's official server).",
      docs: "https://github.com/tavily-ai/tavily-mcp",
      steps: [`Get a free API key at ${a("https://app.tavily.com/home", "app.tavily.com")}.`],
      fields: [{ key: "key", label: "Tavily API key", type: "secret", required: true, placeholder: "tvly-…" }],
      build: (v) => ({ command: "npx", args: ["-y", "tavily-mcp@latest"], env: { TAVILY_API_KEY: sanitizeSecret(v.key, "Tavily API key") } }),
    },
    {
      id: "firecrawl", name: "firecrawl", label: "Firecrawl", icon: "🔥", cat: "web", auth: "token", ...NODE,
      desc: "Scrape, crawl and extract structured data from websites (Firecrawl's official server).",
      docs: "https://github.com/firecrawl/firecrawl-mcp-server",
      steps: [`Get an API key at ${a("https://www.firecrawl.dev/app/api-keys", "firecrawl.dev")}.`],
      fields: [{ key: "key", label: "Firecrawl API key", type: "secret", required: true, placeholder: "fc-…" }],
      build: (v) => ({ command: "npx", args: ["-y", "firecrawl-mcp"], env: { FIRECRAWL_API_KEY: sanitizeSecret(v.key, "Firecrawl API key") } }),
    },
    {
      id: "playwright", name: "playwright", label: "Playwright browser", icon: "🎭", cat: "web", auth: "none", ...NODE,
      desc: "Full browser automation via accessibility snapshots (Microsoft's official server). Downloads a browser on first run.",
      docs: "https://github.com/microsoft/playwright-mcp",
      fields: [{ key: "headed", label: "Show the browser window on the rig", type: "checkbox", default: false }],
      build: (v) => ({ command: "npx", args: ["-y", "@playwright/mcp@latest", ...(v.headed ? [] : ["--headless"]), "--isolated"] }),
    },
    {
      id: "fetch", name: "fetch", label: "Fetch", icon: "🌐", cat: "web", auth: "none", ...UV,
      desc: "Fetch a URL and convert it to markdown (official reference server). The helper also has a built-in web_fetch tool.",
      docs: "https://github.com/modelcontextprotocol/servers/tree/main/src/fetch",
      fields: [],
      build: () => ({ command: "uvx", args: ["mcp-server-fetch"] }),
    },

    // ───────────── Databases ─────────────
    {
      id: "postgres", name: "postgres", label: "PostgreSQL", icon: "🐘", cat: "data", auth: "token", ...NODE,
      desc: "Inspect schemas and run read-only SQL queries (MCP reference server; archived upstream but works, read-only by design).",
      docs: "https://github.com/modelcontextprotocol/servers-archived/tree/main/src/postgres",
      steps: ["Use a database user with only the permissions you want the agent to have. The connection string stays on the rig."],
      fields: [{ key: "uri", label: "Connection string", type: "secret", required: true, placeholder: "postgresql://user:password@localhost:5432/dbname" }],
      build: (v) => ({ command: "npx", args: ["-y", "@modelcontextprotocol/server-postgres", sanitizeSecret(v.uri, "Connection string", { keepInnerSpace: true })] }),
    },
    {
      id: "sqlite", name: "sqlite", label: "SQLite", icon: "🪶", cat: "data", auth: "none", ...UV,
      desc: "Query and modify a local SQLite database file (reference server).",
      docs: "https://pypi.org/project/mcp-server-sqlite/",
      fields: [{ key: "path", label: "Database file on the rig", type: "path", required: true, default: "{WORKSPACE}/data.db" }],
      build: (v) => ({ command: "uvx", args: ["--with", "mcp<2", "mcp-server-sqlite", "--db-path", v.path] }),
    },

    // ───────────── Home ─────────────
    {
      id: "homeassistant", name: "home-assistant", label: "Home Assistant", icon: "🏠", cat: "home", auth: "token",
      desc: "Control lights, switches, scenes and read sensors through Home Assistant's built-in MCP Server integration.",
      docs: "https://www.home-assistant.io/integrations/mcp_server/",
      steps: [
        `In Home Assistant: <b>Settings → Devices &amp; services → Add integration → "Model Context Protocol Server"</b>. Choose which entities to expose under <b>Settings → Voice assistants → Expose</b>.`,
        `Click your profile (bottom left) → <b>Security</b> → <b>Long-lived access tokens → Create token</b>, and copy it.`,
        `The URL is your Home Assistant address + <code>/api/mcp</code>, as reachable <i>from the rig</i>.`,
      ],
      fields: [
        { key: "url", label: "Home Assistant URL", type: "text", required: true, default: "http://homeassistant.local:8123" },
        { key: "token", label: "Long-lived access token", type: "secret", required: true },
      ],
      build: (v) => ({ type: "http", url: v.url.trim().replace(/\/+$/, "").replace(/\/api\/mcp$/, "") + "/api/mcp", headers: { Authorization: "Bearer " + sanitizeSecret(v.token, "access token") } }),
    },

    // ───────────── Utilities ─────────────
    {
      id: "memory", name: "memory", label: "Memory (knowledge graph)", icon: "🧠", cat: "util", auth: "none", ...NODE,
      desc: "Lets the agent remember facts across chats in a local knowledge graph (official reference server).",
      docs: "https://github.com/modelcontextprotocol/servers/tree/main/src/memory",
      fields: [],
      build: () => ({ command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] }),
    },
    {
      id: "thinking", name: "sequential-thinking", label: "Sequential thinking", icon: "🪜", cat: "util", auth: "none", ...NODE,
      desc: "A structured step-by-step reasoning scratchpad (official reference server). Helps smaller models plan.",
      docs: "https://github.com/modelcontextprotocol/servers/tree/main/src/sequentialthinking",
      fields: [],
      build: () => ({ command: "npx", args: ["-y", "@modelcontextprotocol/server-sequential-thinking"] }),
    },
    {
      id: "time", name: "time", label: "Time & time zones", icon: "🕒", cat: "util", auth: "none", ...UV,
      desc: "Current time and time-zone conversion (official reference server).",
      docs: "https://github.com/modelcontextprotocol/servers/tree/main/src/time",
      fields: [],
      build: () => ({ command: "uvx", args: ["mcp-server-time"] }),
    },
    {
      id: "everything", name: "everything", label: "Everything (test server)", icon: "🧪", cat: "util", auth: "none", ...NODE,
      desc: "Official MCP test server with sample tools. Handy to check that MCP works on your rig.",
      docs: "https://github.com/modelcontextprotocol/servers/tree/main/src/everything",
      fields: [],
      build: () => ({ command: "npx", args: ["-y", "@modelcontextprotocol/server-everything"] }),
    },
  ];

  const PREREQS = {
    npx: { label: "Node.js (npx)", link: "https://nodejs.org/en/download" },
    uvx: { label: "uv (uvx)", link: "https://docs.astral.sh/uv/getting-started/installation/" },
    docker: { label: "Docker", link: "https://www.docker.com/products/docker-desktop/" },
  };

  globalThis.MCP_CATALOG = { CATEGORIES, PRESETS, PREREQS, sanitizeSecret, sanitizeAuthHeader };
})();
