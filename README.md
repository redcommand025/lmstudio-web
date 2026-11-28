# LM Studio Web

A clean, dark, ChatGPT-style web app for chatting with the models running on **your own LM Studio rig** — from any browser, with accounts and synced chat history.

**Live site:** https://redcommand025.github.io/lmstudio-web/

- 🔐 Accounts (email + password) via **Supabase Auth**
- 💬 Chats and messages saved per user in **Supabase Postgres** with Row Level Security (users only ever see their own data)
- ⚡ Streaming replies from LM Studio's OpenAI-compatible `/v1/chat/completions`
- 🧠 Model picker: lists every model on the rig, shows **loaded / not loaded**, and can **load**, **switch**, and **unload** models
- 🗂 Sidebar with history, search, new chat, rename and delete
- 🧩 Shows "thinking" from reasoning models in a collapsible block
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

## Development

No build step. Serve the folder locally:
```bash
python3 -m http.server 8080
```
Files: `index.html`, `styles.css`, `app.js`, `config.js` (Supabase URL + publishable key), `supabase/schema.sql`.
