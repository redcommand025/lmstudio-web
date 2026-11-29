# LM Studio Web

A clean, dark, ChatGPT-style web app for chatting with the models running on **your own LM Studio rig** — from any browser, with accounts and synced chat history.

**Live site:** https://redcommand025.github.io/lmstudio-web/

- 🔐 Accounts (email + password) via **Supabase Auth**
- 💬 Chats and messages saved per user in **Supabase Postgres** with Row Level Security (users only ever see their own data)
- ⚡ Streaming replies from LM Studio's OpenAI-compatible `/v1/chat/completions`
- 🧠 Model picker: lists every model on the rig, shows **loaded / not loaded**, and can **load**, **switch**, and **unload** models
- 🗂 Sidebar with history, search, new chat, rename and delete
- 🧩 Shows "thinking" from reasoning models in a collapsible block
- 📊 A thin context bar next to the model name: "1,234 tokens out of 32,768 tokens used" (exact `usage` from LM Studio, estimated until the first reply)
- ⚡ **Agent mode** (Cline-style): the AI can read/edit files, run terminal commands, fetch the web, drive a headless browser and use **any MCP server** on your rig, with per-action approval, Plan/Act modes and saved task history
- Pure static site (HTML/CSS/JS) hosted on GitHub Pages — no build step

```
Browser (GitHub Pages) ──► Supabase (auth + chat history)
        │
        └──────────────► https tunnel ──► LM Studio server on your rig (:1234)
```

The browser talks to your rig directly; chat content does not pass through any third-party server other than your tunnel provider.

---

## 1. One-time Supabase setup

1. **Create the tables + security policies.** Open the SQL editor:
   https://supabase.com/dashboard/project/dqdktavmuhvntftrjqgi/sql/new
   paste the whole of [`supabase/schema.sql`](supabase/schema.sql), and click **Run**. (Safe to re-run.)
2. **Auth URLs.** Go to **Authentication → URL Configuration**
   (https://supabase.com/dashboard/project/dqdktavmuhvntftrjqgi/auth/url-configuration):
   - **Site URL:** `https://redcommand025.github.io/lmstudio-web/`
   - **Redirect URLs:** add `https://redcommand025.github.io/lmstudio-web/**`
   This makes confirmation and password-reset emails link back to the site.
3. **Email confirmation (optional).** By default Supabase requires new users to click a confirmation email.
   If this is just for you and a few friends you can turn it off under
   **Authentication → Sign In / Providers → Email → Confirm email**. Supabase's built-in mailer is rate-limited
   (a few emails per hour), so for many users configure custom SMTP or leave confirmation off.
   You can also disable new sign-ups entirely once your accounts exist (**Allow new users to sign up**).

Only the Supabase **publishable** key is in this repo (`config.js`). It is designed to be public; RLS protects the data. Never commit the secret key.

---

## 2. Set up LM Studio on the rig

1. Install **LM Studio 0.4 or newer** (needed for the load/unload API; older 0.3.x works with JIT loading only).
2. Open the **Developer** tab → **Server Settings** and turn on:
   - **Enable CORS** — *required*. Without it the browser blocks every request and the app shows a "couldn't reach your rig" error.
   - **Just-in-Time model loading** — lets a chat request auto-load a model that isn't loaded yet.
   - *(Optional)* **Auto unload unused JIT models / Idle TTL** to free VRAM automatically.
   - *(Recommended)* **Require Authentication** → create an **API token**. Paste it into the site's Settings → API token.
3. Click **Start server** (default port **1234**). Or headless: `lms server start --port 1234 --cors`.

Check locally: `curl http://localhost:1234/api/v1/models`

### How model loading works in the app

| LM Studio version | List models | Load | Unload |
|---|---|---|---|
| 0.4+ (REST API v1) | `GET /api/v1/models` (shows `loaded_instances`) | `POST /api/v1/models/load` | `POST /api/v1/models/unload` |
| 0.3.6 – 0.3.x (API v0) | `GET /api/v0/models` (`state: loaded / not-loaded`) | JIT: a 1-token chat request with that `model` | not available over HTTP (use `lms unload`) |

Selecting a not-loaded model in the picker loads it; chatting with any model also triggers JIT loading if enabled.

---

## 3. Expose the rig to the internet (https)

GitHub Pages is served over **https**, so your rig must be reachable over **https** too (browsers block http from https pages).

### Option A — Cloudflare quick tunnel (fastest, URL changes every run)

```bash
# install: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
cloudflared tunnel --url http://localhost:1234
```
Copy the `https://<random>.trycloudflare.com` URL it prints into the site's **Settings → Rig server URL**, click **Test connection**, then **Save**. You'll need to update it each time you restart the tunnel.

### Option B — Cloudflare named tunnel (stable URL on your own domain)

Requires a free Cloudflare account and a domain on Cloudflare.
```bash
cloudflared tunnel login
cloudflared tunnel create lmstudio
cloudflared tunnel route dns lmstudio lmstudio.example.com
cat > ~/.cloudflared/config.yml <<'YAML'
tunnel: lmstudio
credentials-file: /home/<you>/.cloudflared/<TUNNEL-ID>.json
ingress:
  - hostname: lmstudio.example.com
    service: http://localhost:1234
  - service: http_status:404
YAML
cloudflared tunnel run lmstudio
# run at boot:  sudo cloudflared service install
```
Use `https://lmstudio.example.com` as the rig URL.

### Option C — Tailscale Funnel (stable `*.ts.net` URL, no domain needed)

```bash
# install Tailscale and log in, enable HTTPS + Funnel for your tailnet in the admin console
tailscale funnel --bg 1234
tailscale funnel status
```
Use the printed `https://<machine>.<tailnet>.ts.net` URL.

---

## 4. Use it

1. Open the site, create an account, sign in.
2. **Settings & rig connection** → paste your tunnel URL (and API token if enabled) → **Test connection** → **Save**.
3. Click the model name at the top to see all models, load/switch/unload, and start chatting.

---

## ⚠️ Security note

A public tunnel URL means **anyone who finds it can use your rig** (run prompts, load/unload models, consume your GPU). Signing in to this site does **not** protect the rig itself — the browser talks to the rig directly. Protect it with at least one of:

- **LM Studio "Require Authentication"** with an API token (simplest; paste the token in Settings). Note the token is stored in your Supabase settings row (readable only by your account via RLS) and sent from your browser.
- **Cloudflare Access** in front of a named tunnel (Zero Trust → Access → Applications). For browser use, prefer a policy that lets the site's CORS preflight through, or use a **service token** behind a small proxy.
- A small **token-checking reverse proxy** (e.g. Caddy/nginx requiring a bearer header) between the tunnel and LM Studio.
- Keep quick-tunnel URLs private and stop the tunnel when you're not using it.


---

## ⚡ Agent mode (Cline-style tools + MCP)

Agent mode lets the model **do things on your rig**: list/read/write/edit files (with a diff preview), search code, run terminal commands (live output, timeout, stop), fetch web pages, drive a headless browser, and call tools from **any MCP server** (GitHub, databases, Playwright, filesystem, memory, and so on). Every action shows up as a card you can **Approve** or **Reject**.

It has two parts:

1. **The rig helper** (`agent-server/`), a small Node.js program that runs on your rig, executes the tools, and connects to MCP servers.
2. **The site**: switch to **⚡ Agent** at the top, describe a task, and approve the agent's steps.

```
Browser ──► https tunnel ──► rig helper :8765 ──► files / terminal / browser / MCP servers
                                   └── /lmstudio ──► LM Studio :1234   (optional: one tunnel for both)
```

### 1. Install Node.js (once)
Install **Node.js 20 or newer** from https://nodejs.org (LTS). On Windows you can also run `winget install OpenJS.NodeJS.LTS`. Check it with `node -v`.

### 2. Run the helper on the rig
```bash
npx github:redcommand025/lmstudio-web --root "C:\Users\YOU\agent-workspace"
#   macOS/Linux:  npx github:redcommand025/lmstudio-web --root ~/agent-workspace
```
(Or clone the repo, then run `cd agent-server && npm install && node server.js --root <folder>`.)

On first run it creates `~/.lmstudio-agent/config.json` and prints an **access token**. Keep this window open.
`--root` is the **workspace folder**. The file tools can only touch this folder (sandbox), and commands start there. The setting is saved, so next time just run `npx github:redcommand025/lmstudio-web`.

Useful flags: `--print-token`, `--rotate-token`, `--port 8765`, `--root <dir>` (repeat for several), `--allow-outside`, `--origin <url>`, `--lmstudio-url http://localhost:1234`, `--lmstudio-token <LM Studio API token>`, `--no-proxy`, `--install-browser`, `--help`.

### 3. Expose it with a tunnel
In a **second** terminal:
```bash
cloudflared tunnel --url http://localhost:8765
```
Copy the `https://….trycloudflare.com` URL. (A named Cloudflare tunnel or `tailscale funnel --bg 8765` gives a stable URL; see section 3 above.)

**One tunnel for everything (optional):** the helper also forwards LM Studio at `/lmstudio`. In Agent settings → Connection, click **"Use helper for LM Studio too"**. The chat then uses `https://<helper-url>/lmstudio` with the helper token, and you can stop the separate LM Studio tunnel. If LM Studio has "Require Authentication" on, start the helper with `--lmstudio-token <token>`.

### 4. Connect the site
Sidebar → **⚡ Agent settings & tools** → **Connection**: paste the helper URL and token → **Test connection** → **Save**. The top bar shows "Helper · N tools".

### 5. Use it
- Switch to **⚡ Agent**, then pick **Plan** (read-only: explore and propose a plan) or **Act** (do it) next to the message box.
- Each tool call appears as a card: file edits show a **diff before you approve**, commands stream their output, browser actions show a screenshot.
- **Stop** (■) halts the model and kills a running command. **Resume** continues.
- Tasks are saved to your account like chats (sidebar, in Agent mode).
- The agent follows `.clinerules`, `AGENTS.md` or `CLAUDE.md` found in the workspace folder, plus your own **Custom instructions** (Agent settings → Instructions).

### Approvals
In Agent settings → **Approvals** you can auto-approve read-only tools (on by default), file edits, commands, browser actions, MCP tools, or everything. The **Tools** tab has a per-tool on/off switch and "always allow" toggle. **Commands that look dangerous** (`rm -rf`, `sudo`, `format`, `dd`, `git push --force`, piping curl into a shell, …) **always ask**, even in auto-approve-all mode. *Max steps* limits how many model turns a run can take before it pauses.

### Connecting MCP servers (external tools)
Agent settings → **MCP servers**: use a **Quick add** preset or fill in the form, then click **Add & connect**. Or edit the raw JSON, which uses the same format as Cline and Claude Desktop. It's stored in `~/.lmstudio-agent/config.json` under `mcpServers`, and you can edit that file directly (restart the helper afterwards).

```json
{
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:\\Users\\YOU\\projects"] },
    "github":     { "url": "https://api.githubcopilot.com/mcp/", "headers": { "Authorization": "Bearer ghp_YOUR_TOKEN" } },
    "playwright": { "command": "npx", "args": ["-y", "@playwright/mcp@latest", "--headless"] },
    "fetch":      { "command": "uvx", "args": ["mcp-server-fetch"] },
    "memory":     { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"] },
    "git":        { "command": "uvx", "args": ["mcp-server-git", "--repository", "C:\\Users\\YOU\\projects\\app"] },
    "postgres":   { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-postgres", "postgresql://user:pass@localhost/db"] },
    "my-remote":  { "url": "https://example.com/mcp", "type": "http" },
    "legacy-sse": { "url": "https://example.com/sse", "type": "sse" }
  }
}
```
- **Local (stdio) servers**: `command`, `args`, optional `env` and `cwd`. `uvx` servers need [uv](https://docs.astral.sh/uv/) installed.
- **Remote servers**: `url`, optional `headers`, optional `type` (`http` = Streamable HTTP, `sse` = legacy SSE; if not set, the helper tries HTTP and then SSE).
- Optional per server: `"disabled": true`, `"disabledTools": ["tool"]`, `"autoApprove": ["tool"]`, `"timeoutSeconds": 300`.
- MCP tools appear as `mcp__<server>__<tool>`. Tools marked read-only by the server count as read-only for auto-approve.

### Browser tools (optional)
Built-in `browser_navigate / click / type / screenshot / evaluate` need Playwright: run `npx github:redcommand025/lmstudio-web --install-browser` once. Or set `"browser": {"channel": "chrome"}` (or `"msedge"`) in the config to use your installed Chrome/Edge. Alternatively add the **Playwright MCP** server.

### Which LM Studio models work well for agents
Use a model that LM Studio marks with **tool use** (the 🔨 badge), and load it with **at least 32K context** (agent prompts and tool outputs are long; watch the context bar next to the model name). Good picks:
- **Qwen3-Coder-30B-A3B** (fast MoE, excellent at tools and code), **Qwen3 14B / 32B**, **Qwen2.5-Coder 14B/32B**
- **gpt-oss-20b** (16 GB VRAM class) and **gpt-oss-120b**
- **Devstral Small** and **Mistral Small 3.x**
- **GLM-4.5-Air** and **Llama 3.3 70B** if you have the VRAM

Small models (≤ 7B) often loop or call tools with bad arguments. If a model has no native tool support, set **Agent settings → Instructions → Tool-calling format → Text tags**, where the model writes `<tool_call>{…}</tool_call>` blocks instead.

### ⚠️ Agent security, please read
- The helper can **run any command your user account can run**. The workspace sandbox only limits the *file tools*; a shell command can still reach anything on the machine. Approve commands carefully, and avoid "auto-approve everything" outside a throwaway folder.
- **The token is the key to your computer.** Anyone with the helper URL + token can control your rig. It's stored in `~/.lmstudio-agent/config.json` (owner-only permissions) and in your own Supabase settings row (readable only by your account through RLS). Rotate it with `--rotate-token` if it leaks.
- The helper only accepts browser requests from `https://redcommand025.github.io` (CORS allow-list; add more with `--origin`). It binds to `127.0.0.1`, so it's only reachable through your tunnel, and it rate-limits wrong tokens.
- Content the agent reads (web pages, files, MCP results) can contain **prompt injection** that tries to make it run harmful commands. That's another reason to keep approvals on for commands and edits.
- MCP servers run with your permissions and may get their own API tokens. Only add servers you trust.
- Stop the helper (Ctrl+C) and the tunnel when you're not using them.

---

## Development

No build step. Serve the folder locally:
```bash
python3 -m http.server 8080
```
Files: `index.html`, `styles.css`, `app.js` (chat), `agent.js` (agent mode), `config.js` (Supabase URL + publishable key), `supabase/schema.sql` (full schema; `migrations_agent.sql` = the agent-mode additions), `agent-server/` (rig helper).
