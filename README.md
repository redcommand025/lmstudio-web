# LM Studio Web

A clean, dark, ChatGPT-style web app for chatting with the models running on **your own LM Studio rig**, from any browser, with accounts and synced chat history. It also adds an agent mode with tools, ComfyUI image, video & music generation, a LoRA and checkpoint model browser, LoRA training, and the real SillyTavern, all served by a small helper on your rig.

**Live site:** https://redcommand025.github.io/lmstudio-web/ · Current version: **v1.9.5** · [Changelog](CHANGELOG.md)

**New in v1.9.5:** Faster startup and site-to-helper communication on slow connections — on-demand Models/LoRAs bundle loading (~124 KB saved on ComfyUI entry), slim & cached `/comfyui/object_info` with Brotli/gzip + `ETag`/`304`, CORS preflight caching (`86400s`), in-flight GET deduplication, and visibility-aware polling.

A pure static site (HTML/CSS/JS) hosted on GitHub Pages. The multi-step work runs on the **rig helper**, a small Node.js program on your PC, so prompts keep going when you close the tab.

## Contents

- [Features](#features)
- [Architecture](#architecture)
- [Quick start](#quick-start)
  - [1. Supabase setup](#1-supabase-setup)
  - [2. LM Studio on the rig](#2-lm-studio-on-the-rig)
  - [3. Rig helper](#3-rig-helper)
  - [4. Expose the helper over https](#4-expose-the-helper-over-https)
  - [5. Connect the site](#5-connect-the-site)
- [ComfyUI (optional)](#comfyui-optional)
- [SillyTavern (optional)](#sillytavern-optional)
- [Agent mode details](#agent-mode-details)
- [Troubleshooting](#troubleshooting)
- [Privacy & security](#privacy--security)
- [Development & testing](#development--testing)
- [Changelog](#changelog)

## Features

### Chat & LM Studio models
- 🔐 Accounts with email + password or **Continue with Google** (Supabase Auth). Chats are saved per user in Supabase Postgres with Row Level Security.
- 💬 Streaming replies from LM Studio's OpenAI-compatible `/v1/chat/completions`.
- 🧠 Model picker that lists every model on the rig, shows **loaded / not loaded**, and can **load**, **switch** and **unload** models. The load dialog offers context length, evaluation batch size, flash attention, KV cache offload and number of experts, remembers settings per model, and has a **Load anyway** path when LM Studio's memory guardrail blocks a load.
- 🎚 **Effort** button (Low / Normal / High / Max, plus Off for hybrid models) that adapts to what the loaded model supports.
- 🧩 Collapsible "thinking" block for reasoning models, and a context bar next to the model name ("1,234 tokens out of 32,768 tokens used").
- 🗂 Sidebar with history, search, new chat, rename and delete. Message actions: copy, retry (with another model or effort), versions `‹ 2/3 ›`, continue, edit & resend, branch, delete, and copy/download on code blocks.
- ⏳ Runs keep going on the rig when you close the page, lose signal or let your phone sleep. Sidebar dots show running (green), finished and unseen (blue), waiting for approval (amber) and error (red). A run progress bar above the message box shows the live step and a timeline.
- 📬 Messages sent while the helper is unreachable are kept as **⏳ Waiting for helper…** and sent in order once it's back.
- 🧠 **Long chats & memory:** older messages are summarized automatically at about 75% of the context (last 6 messages kept word for word), the model can look back with `search_history` / `read_history`, and cross-chat **Memory** facts can be managed in Settings.
- 🔁 Automatic recovery from LM Studio's "peg-native format" error (silent retries, text tool calls as a fallback).

### Agent mode
- ⚡ Cline-style agent: read, write and edit files (with a diff preview), search code, run terminal commands, fetch web pages, drive a headless browser and use **any MCP server** on your rig.
- Per-action **Approve / Reject**, **Plan** (read-only) and **Act** modes, auto-approve rules (dangerous commands always ask), saved task history.
- 🧰 MCP catalog with guided setup for GitHub, Google Workspace, Slack, Notion, databases and more, including OAuth sign-in.
- 📚 Skills: toggleable guides (Twine / SugarCube 2 / Tweego, Degrees of Lewdity) with Auto matching, plus your own custom skills.
- Follows `.clinerules`, `AGENTS.md` or `CLAUDE.md` in the workspace folder.

### ComfyUI image, video & music generation
- 🎨 **Simple:** prompt plus chips for checkpoint, size, steps/CFG, seed, batch and LoRAs; negative prompt, sampler and scheduler in ⚙ Settings. ✨ **Expand idea** turns a short idea into a detailed prompt with your LM Studio model.
- 🧩 **Advanced:** import a workflow with *Workflow → Export (API)*. Its prompt, seed, steps, sampler, size, checkpoint, LoRA and image inputs become fields, every Int and Float primitive gets its own number box, Advanced samplers get **Start step / End at step**, and saved workflows go to *My workflows*.
- 🖼 **Image to image** in Simple and Advanced modes: upload a start image or send a result back with ↺, with a denoise or **Strength** slider (also for `KSamplerAdvanced`).
- 🔍 **Promptless workflows** such as upscale workflows (Load Image → upscale → Save Image) run with an empty message box.
- Live progress (queue position, sampling step with preview, decoding, saving), **Interrupt**, a queue view, results in the chat thread, and a **Gallery** with filters, favorites, lightbox with zoom, and zip download. Jobs finish with the tab closed.
- 🖼 **Let the AI make images:** the `generate_image` and `list_loras` tools let the model draw on your ComfyUI in chat and agent mode, picking LoRAs and trigger words from your library.
- 🧠 **GPU sharing:** Unload / Load ComfyUI, measured VRAM readout, free GPU when idle, and optional automatic "make room" between LM Studio and ComfyUI. The helper can start, stop and restart ComfyUI.

### Models browser: LoRAs & checkpoints
- 🧬 **Library:** installed LoRAs and checkpoints (switch with **LoRAs | Checkpoints** in the Models drawer) with categories, auto-filled trigger words, base-model tags and mismatch warnings, favorites, default strengths, stacks, ⓘ details, and in-page rename and delete.
- 🌐 **Browse & download** from **Civitai**, **Hugging Face** and **ModelScope**, with search, base-model filter, sorting (including Relevance), Load more, and light preview pictures. Each card lists versions/files with 3 download buttons visible at a time and a scrollbar for more (up to 100).
- Downloads run on the rig with one press: resume, retry, cancel, size and SHA256 checks, saved previews and metadata. LoRAs go to `models/loras`, checkpoints to `models/checkpoints`. Optional Civitai API key, Hugging Face token and ModelScope token live in the helper config.

### Create LoRA
- 🏋️ Gather training pictures by tags from e621, Rule34, Gelbooru and DeviantArt (public RSS), or import a folder on the PC. Review, caption, then train with kohya sd-scripts; the finished LoRA is added to your library.
- 🔒 Datasets are stored encrypted on the PC.
- 🛡 Built-in safety filters: the locked banned-tag list (`banned-tags.txt`) plus your own banned tags are applied to every post, and DeviantArt photography, cosplay, stock and real-people content is filtered out.
- The helper can install or repair the trainer and Python for you, and keeps the PC awake while training or gathering (Windows).

### SillyTavern
- 🎭 The helper installs, runs, updates and stops the real [SillyTavern](https://github.com/SillyTavern/SillyTavern), presets it to your LM Studio, and serves it through a sign-in gateway you can publish with Tailscale Funnel.

### Works on phones, slow connections and browsers without storage
- 📱 Mobile layout with bottom sheets; on phones Enter adds a new line and you tap Send.
- 🐢 Minified and lazy-loaded code, a service worker cache, downscaled previews, and **Data saver** / Low Data mode where images wait for a tap on **Load**.
- 🚫 Browsers that block cookies or storage (including embedded or no-address-bar browsers) fall back to in-memory storage; SillyTavern gets a cookieless session and a diagnostics panel if it can't start.

## Architecture

```
Browser (GitHub Pages) ──► Supabase (accounts + chat history)
        │
        └──────────────► one https URL (tunnel) ──► rig helper :8765
                                                     ├── /lmstudio ──► LM Studio :1234
                                                     ├── /comfyui  ──► ComfyUI :8188
                                                     ├── files / terminal / browser / MCP servers
                                                     ├── LoRA & checkpoint library, downloads, Create LoRA
                                                     ├── image vault (encrypted images on the PC)
                                                     └── gateway :8766 ──► SillyTavern :8000
```

Paste **one** public URL (the rig helper's) into Settings. Chat, the model list, the token bar, agent tools, ComfyUI and the model browser all use that address. The browser talks to your rig directly; chat content does not pass through any third-party server other than your tunnel provider. See [`agent-server/SERVER-LOOPS.md`](agent-server/SERVER-LOOPS.md) for what runs on the rig versus in the browser.

## Quick start

### 1. Supabase setup

1. **Create the tables + security policies.** Open the SQL editor:
   https://supabase.com/dashboard/project/dqdktavmuhvntftrjqgi/sql/new
   paste the whole of [`supabase/schema.sql`](supabase/schema.sql), and click **Run**. (Safe to re-run; re-run it after updating if a release says the schema changed.)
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
4. **Google sign-in (optional).** The site already has a **Continue with Google** button on the sign-in and create-account screens. To turn it on, create a Google Cloud OAuth client and paste it into Supabase:
   1. In [Google Cloud](https://console.cloud.google.com/auth/clients/create), create an **OAuth 2.0 Client ID** of type **Web application**.
   2. Set the OAuth consent screen app name (for example `LMStudio-Web`).
   3. **Authorized JavaScript origins:** `https://redcommand025.github.io`
   4. **Authorized redirect URIs:** `https://dqdktavmuhvntftrjqgi.supabase.co/auth/v1/callback`
   5. In Supabase, open [Authentication → Sign In / Providers → Google](https://supabase.com/dashboard/project/dqdktavmuhvntftrjqgi/auth/providers) and paste the Client ID and Client secret, then enable the provider.

   If you already have an email-and-password account, signing in with Google using the **same email** links both to one account automatically, as long as that email is verified. (This project's email confirmations are currently auto-confirmed, so that applies to existing accounts here.)

Only the Supabase **publishable** key is in this repo (`config.js`). It is designed to be public; RLS protects the data. Never commit the secret key.

### 2. LM Studio on the rig

1. Install **LM Studio 0.4 or newer** (needed for the load/unload API; older 0.3.x works with JIT loading only).
2. Open the **Developer** tab → **Server Settings** and turn on:
   - **Enable CORS**: *required*. Without it the browser blocks every request and the app shows a "couldn't reach your rig" error.
   - **Just-in-Time model loading**: lets a chat request auto-load a model that isn't loaded yet.
   - *(Optional)* **Auto unload unused JIT models / Idle TTL** to free VRAM automatically.
   - *(Recommended)* **Require Authentication** → create an **API token**. Pass it to the helper with `--lmstudio-token` so the site only needs the helper's access token.
3. Click **Start server** (default port **1234**). Or headless: `lms server start --port 1234 --cors`.

Check locally: `curl http://localhost:1234/api/v1/models`

| LM Studio version | List models | Load | Unload |
|---|---|---|---|
| 0.4+ (REST API v1) | `GET /api/v1/models` (shows `loaded_instances`) | `POST /api/v1/models/load` | `POST /api/v1/models/unload` |
| 0.3.6 – 0.3.x (API v0) | `GET /api/v0/models` (`state: loaded / not-loaded`) | JIT: a 1-token chat request with that `model` | not available over HTTP (use `lms unload`) |

### 3. Rig helper

Install **Node.js 20 or newer** (LTS) from https://nodejs.org (on Windows: `winget install OpenJS.NodeJS.LTS`), then run on the rig:

```bash
npx --yes github:redcommand025/lmstudio-web --sillytavern
#   choose the agent workspace folder:   --root "C:\Users\YOU\agent-workspace"   (macOS/Linux: --root ~/agent-workspace)
```

(Or clone the repo, then run `cd agent-server && npm install && node server.js --root <folder>`.)

On first run it creates `~/.lmstudio-agent/config.json` and prints an **access token**. Keep this window open. `--root` is the **workspace folder**: the file tools can only touch this folder (sandbox), and commands start there. Settings are saved, so next time just run `npx --yes github:redcommand025/lmstudio-web`. `--sillytavern` starts SillyTavern with the helper (leave it off if you don't use SillyTavern).

**npm 11 and git installs.** Newer npm versions can refuse to run a package straight from git. If `npx` stops with an error about git dependencies not being allowed, allow it once:

```bash
npm config set allow-git root
#   or for a single run:  npx --yes --allow-git=root github:redcommand025/lmstudio-web --sillytavern
```

**Updating.** Stop the helper (`Ctrl+C`) and run the command again. If npx keeps starting an older cached copy, pin the newest commit from `main`:
`npx --yes github:redcommand025/lmstudio-web#<commit> --sillytavern`. **Settings → Test connection** shows the helper version.

Key flags (`--help` lists all):

| Flag | What it does |
|---|---|
| `--root <dir>` | Workspace folder the agent may use (repeatable). Saved. |
| `--allow-outside` / `--sandbox` | Let file tools use paths outside the workspace, or turn that off again. |
| `--port <n>` | Port to listen on (default 8765). |
| `--origin <url>` | Extra allowed browser origin for CORS (repeatable). |
| `--lmstudio-url <u>` / `--lmstudio-token <t>` | LM Studio server proxied at `/lmstudio` (default `http://localhost:1234`) and its API token. |
| `--no-proxy` | Disable the `/lmstudio` proxy. |
| `--comfyui-url <u>` | ComfyUI server proxied at `/comfyui` (default `http://127.0.0.1:8188`). |
| `--sillytavern` / `--no-sillytavern` | Start SillyTavern with the helper, or turn that off. |
| `--print-token` / `--rotate-token` | Print the access token, or generate a new one. |
| `--install-browser` | Install Playwright + Chromium for the agent's browser tools. |
| `--panic-window` / `--no-panic-window` | Reopen the Windows "stop everything" window, or don't open it. |
| `--no-tailscale-check` / `--no-tailscale-fix` / `--no-tailscale-recheck` | Control the Tailscale/Funnel startup check and self-heal. |
| `--config <file>` | Use a different config file (default `~/.lmstudio-agent/config.json`). |

**Stop-everything button (Windows).** When the helper starts on Windows it opens a small always-on-top window with one big red button. One press stops running chats and jobs, interrupts and closes ComfyUI, unloads LM Studio models, locks the image vault, closes SillyTavern and LM Studio (the ones the helper started), turns Tailscale Funnel off and closes the helper. It only accepts presses from the PC itself. If the window doesn't appear, the helper opens the same button in your browser (`http://127.0.0.1:8765/panic`); errors go to `panic-window.log` in `~/.lmstudio-agent`.

### 4. Expose the helper over https

GitHub Pages is served over **https**, so your rig must be reachable over **https** too (browsers block http from https pages). Point the tunnel at the **rig helper** on port **8765**, not at LM Studio directly.

**Option A: Tailscale Funnel (recommended: stable `*.ts.net` URL, no domain)**

```bash
# install Tailscale and log in, then enable HTTPS + Funnel for your tailnet in the admin console
tailscale funnel --bg 8765
tailscale funnel status
```

Copy the printed `https://<machine>.<tailnet>.ts.net` URL into the site's **Settings → Rig address** (see step 5). Because of `--bg`, the address stays the same across restarts. When the helper starts (and every 5 minutes after that) it checks Tailscale and Funnel, prints a short "Tailscale check" block with ✓ lines or the exact fix command, and tries to fix common problems itself (it never removes other serve/funnel entries).

**Option B: Cloudflare quick tunnel (fastest, URL changes every run)**

```bash
# install: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
cloudflared tunnel --url http://localhost:8765
```

Copy the `https://<random>.trycloudflare.com` URL it prints into **Settings → Rig address**. You'll need to update it each time you restart the tunnel.

**Option C: Cloudflare named tunnel (stable URL on your own domain)**

Requires a free Cloudflare account and a domain on Cloudflare. Point the ingress at `http://localhost:8765` (the helper).

```bash
cloudflared tunnel login
cloudflared tunnel create lmstudio
cloudflared tunnel route dns lmstudio lmstudio.example.com
cat > ~/.cloudflared/config.yml <<'YAML'
tunnel: lmstudio
credentials-file: /home/<you>/.cloudflared/<TUNNEL-ID>.json
ingress:
  - hostname: lmstudio.example.com
    service: http://localhost:8765
  - service: http_status:404
YAML
cloudflared tunnel run lmstudio
# run at boot:  sudo cloudflared service install
```

Use `https://lmstudio.example.com` as the rig address.

**Chat only (no helper).** You can tunnel LM Studio's port 1234 directly and paste that URL. The site connects chat and the model list, and tells you that agent tools need the helper.

### 5. Connect the site

1. Open the site, create an account, sign in.
2. Start the rig helper and its tunnel.
3. **Settings** → paste the **one** helper URL into **Rig address**, plus the helper's access token → **Test connection** → **Save**.
4. Click the model name at the top to see all models, load/switch/unload, and start chatting. Use the mode menu (💬 Chat ▾, top left) to switch between **Chat**, **Agent**, **SillyTavern** and **ComfyUI**.

## ComfyUI (optional)

Start ComfyUI on the rig. It only needs to listen locally, because the helper reaches it on the PC:

```bash
python main.py --listen 127.0.0.1 --port 8188     # or the ComfyUI desktop app (default port 8000)
```

The helper proxies it at `/comfyui/*` (HTTP + websocket, signed in with your helper token). If ComfyUI isn't on `http://127.0.0.1:8188`, set its address in ComfyUI mode → ⚙ Settings → Connection, or start the helper with `--comfyui-url http://127.0.0.1:8000`. The helper can also start ComfyUI for you when you make an image (⚙ Settings → GPU).

- **Simple:** type a prompt and press 🎨. **Advanced:** import an API-format workflow (`Workflow → Export (API)`); UI-format saves are not accepted.
- Open the **Models** drawer (LoRAs in the sidebar, the 🧬 chip, or **Models** next to the Checkpoint picker) for the LoRA and checkpoint library, Browse, Downloads and Create LoRA.
- API keys for downloads (Civitai API key, Hugging Face `hf_…` token, ModelScope token) go in Models → ⚙ settings. They are kept in the helper config and never sent back to the browser.
- **Image privacy:** ComfyUI mode → ⚙ → **Privacy** can password-protect images. Protected images are encrypted on the PC into `~/.lmstudio-agent/comfy-vault/` and can only be viewed after unlocking in that browser. Save the recovery key shown when you turn it on.

## SillyTavern (optional)

SillyTavern mode → **Install** lets the helper install the real SillyTavern into `~/.lmstudio-agent/sillytavern`. It runs on `127.0.0.1:8000` only (if the ComfyUI desktop app also uses port 8000, change SillyTavern's port in the panel), is restarted if it crashes, and can be stopped, restarted and updated from the site. Start the helper with `--sillytavern` to start it every time.

On its first start SillyTavern is pointed at **Chat Completion → Custom (OpenAI-compatible) → your LM Studio**. Later changes you make in SillyTavern are never overwritten (*Point it at LM Studio again* restores the preset).

SillyTavern can't run under a sub-path, so the helper serves it through a small **sign-in gateway** on `127.0.0.1:8766`. Publish that once with a second Tailscale Funnel port:

```bash
tailscale funnel --bg --https=8443 http://127.0.0.1:8766
```

**Open SillyTavern** then opens `https://<your-pc>.ts.net:8443/` in a new tab and signs you in automatically. Anywhere else, use the gateway user name + password from the panel (*Reveal* / *Rotate*). Without sign-in the gateway answers 401. Browsers without storage get a cookieless session; treat that SillyTavern URL like a password (*Rotate* ends every session). With image protection on, unlock protected images in SillyTavern's **User Settings** (⚙ user icon) → **SillyTavern vault**.

## Agent mode details

- Switch to **⚡ Agent**, then pick **Plan** or **Act** next to the message box. Each tool call appears as a card; **Stop** (■) halts the model and kills a running command, **Resume** continues.
- **Approvals:** Agent settings → **Approvals** can auto-approve read-only tools (on by default), file edits, commands, browser actions, MCP tools, or everything. Dangerous-looking commands (`rm -rf`, `sudo`, `format`, `dd`, `git push --force`, piping curl into a shell, …) always ask. *Max steps* limits model turns per run.
- **Skills:** Agent settings → **Skills** (Off / Auto / On, per-task override, token cost estimate, custom skills). Built-in skills live in `skills/`. Compiling Twine stories needs **Tweego** on the rig's `PATH`; official DoL bundles it under `devTools/tweego/` and should be built with `./compile.sh` or `compile.bat`.
- **Models:** use a model LM Studio marks with **tool use** (🔨) and load it with at least 32K context, for example Qwen3-Coder-30B-A3B, Qwen3 14B/32B, gpt-oss-20b/120b, Devstral Small or GLM-4.5-Air. Models without native tool support can use **Agent settings → Instructions → Tool calling → Text**.
- **Browser tools (optional):** `npx github:redcommand025/lmstudio-web --install-browser` once, or set `"browser": {"channel": "chrome"}` (or `"msedge"`) in the config.

### MCP servers

Agent settings → **MCP servers** → **Add a tool**. Search or pick a category, click a tool, follow the numbered steps, click **Test**, then **Add & connect**. Each server has status, an on/off switch, **Reconnect**, **Sign in / Sign out** for OAuth servers, and **Tools…**.

| Category | Tools in the catalog | Setup |
|---|---|---|
| Developer | **GitHub** (official, hosted by GitHub), GitHub via local Docker, Git, Filesystem, Context7 docs, Sentry, Supabase | token, or sign-in (Sentry, Supabase) |
| Google & email | **Google Workspace**: Gmail, Calendar, Drive, Docs, Sheets, Slides, Tasks, Contacts, Forms ([workspace-mcp](https://github.com/taylorwilsdon/google_workspace_mcp)) | your own Google OAuth client |
| Chat & teams | Slack, Discord | token |
| Productivity | Notion (sign-in, or integration token), Linear, Jira & Confluence | sign-in |
| Search & web | Brave Search, Tavily, Firecrawl, Playwright browser, Fetch | API key / none |
| Databases | PostgreSQL (read-only), SQLite | connection string / file |
| Home | Home Assistant | long-lived token |
| Utilities | Memory, Sequential thinking, Time, Everything (test) | none |

`npx` presets need Node.js, `uvx` presets need [uv](https://docs.astral.sh/uv/getting-started/installation/), the Docker preset needs Docker.

- **GitHub:** create a [fine-grained token](https://github.com/settings/personal-access-tokens/new) (Contents, Issues, Pull requests), then MCP servers → **GitHub** → paste it → **Test** → **Add & connect**. Uses `https://api.githubcopilot.com/mcp/`, nothing to install.
- **Google Workspace:** create a Google Cloud project, enable the Gmail / Calendar / Drive APIs, set the OAuth consent screen to **External** with your address as a test user, create a **Desktop app** client, install uv, then paste the Client ID, Client secret and email in MCP servers → **Google Workspace**. On another device the sign-in ends on a `http://localhost:8000/…` page; copy that address into **Finish sign-in** on the tool card. In *Testing*, Google asks you to sign in again every 7 days.
- **OAuth servers (Notion, Linear, Sentry, Supabase, Jira/Confluence):** add the server and click **🔑 Sign in**. The redirect goes to `<your helper URL>/oauth/callback`; if a quick-tunnel URL changes, sign in again. For your own OAuth server tick **Uses OAuth sign-in**, or add `"auth": "oauth"` in JSON.
- **Raw JSON** (same format as Cline and Claude Desktop, stored under `mcpServers` in `~/.lmstudio-agent/config.json`; secrets show as `••••••••` and are kept when you save):

```json
{
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:\\Users\\YOU\\projects"] },
    "github":     { "url": "https://api.githubcopilot.com/mcp/", "headers": { "Authorization": "Bearer github_pat_YOUR_TOKEN" } },
    "notion":     { "url": "https://mcp.notion.com/mcp", "auth": "oauth" },
    "fetch":      { "command": "uvx", "args": ["mcp-server-fetch"] }
  }
}
```

Local (stdio) servers use `command`, `args`, optional `env` and `cwd`; remote servers use `url`, optional `headers` and `type` (`http` or `sse`). Optional per server: `"disabled"`, `"disabledTools"`, `"autoApprove"`, `"timeoutSeconds"`, `"auth": "oauth"`.

## Troubleshooting

- **"Couldn't reach your rig":** check that the helper and tunnel are running, that the Rig address is the helper's https URL, and that LM Studio has **Enable CORS** on.
- **Old helper version / old stop-button window:** npx may be using a cached copy. Use the pinned command `npx --yes github:redcommand025/lmstudio-web#<commit>`.
- **"The model produced output that does not match the expected peg-native format":** LM Studio's own output parser failing, mostly on gpt-oss. The site and helper retry silently (and fall back to text tool calls in agent Auto mode); if every try fails you get a **Retry** button. Rig-side runs need helper 1.2.3+.
- **SillyTavern shows a white screen** in a browser without storage: use **Try no-storage mode** or **Open in this tab instead** in the diagnostics panel, or **Always use no-storage mode** in the SillyTavern panel.
- **LoRA training: Python missing or not on PATH (Windows):** the helper offers to find Python 3.11 or install the official Python 3.11.9 for your user (it never removes or reorders an existing Python).
- **Trainer errors such as "No module named 'torch'" or "Could not import module 'CLIPTextModel'":** press Train again (the helper checks and repairs its own trainer first) or use **Repair trainer** in Create LoRA → Trainer, and **Show trainer log** for details. A trainer you set up yourself is never modified.
- **Upscale workflow returns the original size:** an *upscale multiplier* left at 0 makes width and height 0, so ComfyUI's Upscale Image keeps the original size. Set the multiplier (for example 2).
- **Page looks stale after an update:** refresh. `?nosw` removes the service worker from a browser.

## Privacy & security

- **The rig is only as private as its URL and token.** A public tunnel URL means anyone who finds it could use your rig. Signing in to the site does not protect the rig, because the browser talks to it directly. Use the **helper's access token** (recommended); if you connect to LM Studio directly, use LM Studio's **Require Authentication**. Other options: **Cloudflare Access** in front of a named tunnel (Zero Trust → Access → Applications; for browser use, prefer a policy that lets the site's CORS preflight through, or use a **service token** behind a small proxy), or a small **token-checking reverse proxy** (e.g. Caddy/nginx requiring a bearer header) between the tunnel and LM Studio. Keep quick-tunnel URLs private and stop the tunnel when you're not using it.
- **The helper token is the key to your computer.** It's stored in `~/.lmstudio-agent/config.json` (owner-only permissions) and in your own Supabase settings row (readable only by your account through RLS). Rotate it with `--rotate-token` if it leaks.
- The helper binds to `127.0.0.1`, only accepts browser requests from `https://redcommand025.github.io` (add more with `--origin`), and rate-limits wrong tokens.
- **Agent commands** can reach anything your user account can; the workspace sandbox only limits the file tools. Keep approvals on for commands and edits, and remember that web pages, files and MCP results can contain prompt injection. Only add MCP servers you trust.
- **Secrets:** MCP tokens and keys are saved only on the rig (`~/.lmstudio-agent/config.json`, OAuth logins in `~/.lmstudio-agent/oauth/`) and are never sent back to the site. Runs save results to your history with a short-lived login token; the helper never gets your password or refresh token.
- **Accounts:** Supabase Row Level Security means users only ever see their own data. Only the publishable key is in the repo.
- **Images:** optional password protection encrypts ComfyUI and SillyTavern images on the PC (X25519 envelope + AES-256-GCM; private key wrapped by your password and a recovery key). Its limits are listed in the Image privacy notes in [CHANGELOG.md](CHANGELOG.md).
- Stop the helper (Ctrl+C) and the tunnel when you're not using them, or use the Windows stop-everything button.

## Development & testing

GitHub Pages serves the folder as is, but the page loads a **minified copy** of each file from `min/`, with a per-file version hash in its URL. After editing any site file (`*.js`, `styles.css`, `index.html`, the shared `agent-server/{context-core,phases,lora-core}.js`), run:

```bash
node tools/build.mjs          # rebuilds min/, the hashes in index.html (between the build: markers) and sw.js
node tools/build.mjs --check  # exits 1 if they're stale (prints "build is fresh" otherwise)
node --test tests/*.test.mjs  # site unit tests
python3 -m http.server 8080   # serve locally
```

`tools/pre-commit` does the build automatically on commit; install it once per clone with
`printf '#!/bin/sh\n[ -x tools/pre-commit ] && exec tools/pre-commit\nexit 0\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit`.

Helper tests live in `agent-server/test/` (for example `node agent-server/test/comfy.mjs`, `node agent-server/test/loracreate.mjs`); browser end-to-end tests are in `tests/e2e/` (see [`tests/e2e/README.md`](tests/e2e/README.md)).

**Slow connections.** Only the chat code loads at start; agent, ComfyUI and SillyTavern code is fetched when first needed. `vendor/supabase.slim.min.js` is supabase-js without Realtime / Storage / Functions. `sw.js` caches the app shell where service workers and storage exist; Supabase, helper, LM Studio and ComfyUI requests are never cached. Settings → Slow connection → **Data saver** makes images lighter previews, slows background checks and skips prefetching.

**Files:** `index.html`, `styles.css`, `app.js` (chat), `agent.js` (agent mode), `actions.js` (message toolbar), `longchat.js`, `recover.js`, `outbox.js` (message queue), `ui-guard.js`, `comfy.js` / `comfy-core.js` / `comfygpu.js` (ComfyUI mode), `models.js`, `lorapage.js`, `loracreate.js` (LoRA / checkpoint library and Create LoRA), `aiimage.js`, `sillytavern.js` (SillyTavern panel), `mcp-catalog.js`, `skills/` + `skills-catalog.js`, `config.js` (Supabase URL + publishable key), `supabase/` (schema and migrations), `agent-server/` (rig helper), `banned-tags.txt` (locked Create LoRA banned-tag list), `tools/build.mjs`.

## Changelog

The full version history, including the detailed release notes that used to be in this README, is in [CHANGELOG.md](CHANGELOG.md).
