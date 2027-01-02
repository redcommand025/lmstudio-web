# LM Studio Web

A clean, dark, ChatGPT-style web app for chatting with the models running on **your own LM Studio rig**, from any browser, with accounts and synced chat history. It also adds an agent mode with tools, ComfyUI image, video & music generation, a LoRA and checkpoint model browser, LoRA training, and the real SillyTavern, all served by a small helper on your rig.

**Live site:** https://redcommand025.github.io/lmstudio-web/ · Current version: **v1.9.6** · [Changelog](CHANGELOG.md)

**New in v1.9.6:** Dedicated **600 kbps (Ultra-Low Data)** connection mode (`Auto | Off | Low | 600 kbps` + `600k` badge) and **progressive image loading** (instant ~1–4 KB blur-up → progressive `SOF2` JPEG → zero-blank-flash **Load full**, plus helper-side `?previews=0` WebSocket frame suppression).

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


### Roleplay mode (v2.5.0 / v2.7.0)

**New in v2.13.3:** Rig voice install uses uv and Python 3.12 when the system Python cannot install Kokoro. Story settings Mature content, Plot director, and voice options are labeled buttons.

**New in v2.13.2 (Background model):** Set **Default background model (all stories)** in 📜 Story Mode settings so a small loaded model such as Qwen3 4B is used for background updates on every story that stays on **Use default**. Loading the model alone does not switch background work. A story can override the default, or choose **Same as chat**.

**New in v2.13.1 (Voices):** Play character replies aloud with a **▶** button on every message or optional Auto-read, choosing per character between **Built-in** browser voices (free offline automatic fallback), **Rig voices** (on-demand Kokoro-82M with 54 presets, speed & pitch), and opt-in **Custom voice clone** (F5-TTS, with Privacy Lock encrypted reference clips). Supports dialogue-only or split character/narrator reading and skips private thoughts by default.

**New in v2.13.0 (Character expressions):** Upload per-emotion portraits or import a SillyTavern sprite ZIP in the Character Editor so character portraits shift automatically with their current inner-state mood, with optional opt-in ComfyUI expression generation through the locked banned-tag path, AES-GCM Privacy Lock encryption, and lightweight lazy-loaded thumbnails.

**New in v2.12.5 (Plot director):** Optional per-story **Plot director** (default ON at Subtle, every 4 turns) runs a cheap background pass to plan tension, beats, and setup/payoff threads as a short hidden note for the next speaker or narrator without overriding character agency, visible in Author View.

**New in v2.12.4 (Long-term memory recall):** Long chats now recall specific past moments trimmed out of the prompt using lightweight keyword, entity, recency, and importance scoring over witnessed messages and memories — respecting per-character private space and Privacy Lock with zero plaintext on disk.

**New in v2.12.3 (Goal retirement & parallel CPU background model):** Short-term scene goals now retire cleanly when fulfilled or when the scene shifts, auto-expire after 8 turns without progress, and stay capped at 3 active goals per scope. Separate Background models (such as a CPU-only 4B model with GPU offload 0) run story updates in parallel with the next reply without blocking.

**New in v2.12.2 (Narrator reliability):** Narrator turns now use a 1,200-token minimum budget, retry once with reasoning off if a reasoning model spends its budget inside `<think>`, and fall back cleanly on an unclosed `<think>` instead of returning empty replies.

**New in v2.12.1 (Faster turns):** 📜 Story settings adds a per-story **Background model** option (default: Same as chat) for extraction, memories, goals, seeding, relationships, speaker picks, follow-ups, summaries, and world events, with live Loaded / Not loaded status and an in-page VRAM warning for unloaded models, plus leaner background prompts and token budgets.

**New in v2.12.0 (Mature content):** 📜 Story settings has a per-story **Mature content** option: Off, When it fits the scene (default), or Explicit. When it fits the scene and Explicit let characters be explicit and graphic, including sex, violence, and crude language, when the scene and their personality lead there, described vividly with no fade-to-black, while each character keeps their own temperament, boundaries, pacing, and voice. Off keeps things non-explicit. In every mode, sexual content only ever involves adults (18+); child characters in non-sexual roles, such as family members or kids in a town, still exist, talk, and act normally.

**New in v2.11.1 (Context size, lorebook triggers & Relationships):** Roleplay now budgets prompts with the context length the model is loaded with, plus a per-chat Context size setting (Auto by default) in Story Mode settings. Lorebook entries no longer fire from constant-entry recursion, substring matches on regex keys, or character-card text, and the Prompt Inspector explains why each entry fired. The Relationships tab now fills in from each character's evolving opinions, and Suggest from Chat works on reasoning models with status messages shown inside the tab.

**New in v2.11.0 (Deep minds, natural expressiveness & silent thoughts):** Roleplay characters now maintain an expansive private mind (card-grounded baseline temperament, layered mood + intensity 1–5 + cause, lingering feelings, worries, hopes, fears, desires, plans, opinions, body/needs awareness, and recent thought stream) updated in the existing background extractor with zero extra LLM calls, richer 2–5 sentence `<thought>` monologues in Separate Character Chats, and first-class silent thought-only turns (`<silent/>` / scheduler `thinkers`) saved privately without posting dialogue or triggering empty-reply retries. Also improves paraphrased action-loop detection, marks completed short-term goals done, fixes empty Narrator retries on reasoning models, and runs background story extraction once per multi-speaker turn.

**New in v2.10.1 (Roleplay run collision):** Roleplay waits for a reply that is still running instead of showing “This conversation already has a run in progress.” A dropped event stream reconnects, and reopening the chat reattaches to a reply still running on the rig.

**New in v2.10.0 (Living character personality & autonomy):** Roleplay characters now maintain a living private inner state (feeling + cause, immediate want, what they're hiding, and current read on others), automatically seed starting goals and a secret from their card when a scene begins (`seedStartingGoals`, ON by default), and use voice anchors, show-don't-tell rules, behavioral need cues, and automatic action-tic anti-repetition (`characterAutonomy`, ON by default). Also fixes Separate Character Chats so Story Prose Rules and needs always apply inside `<reply>`.

**New in v2.9.0 (Separate character chats):** Roleplay groups have an opt-in **Separate character chats** mode where each character thinks and drafts inside their own isolated private perspective log before posting only their finished outward reply to the main chat. Author view adds private-chat tabs to inspect perceptions, whispers, private reasoning, discarded drafts, and rolling summaries; hidden in Character view and under Privacy Lock.

**New in v2.8.2 (Roleplay compatibility):** Roleplay prompts use one leading system message and alternating user and assistant turns, so models with strict chat templates no longer reject them.

**New in v2.8.1 (Roleplay identity):** group characters keep their own voice: other characters' lines are no longer sent as the speaker's own turns, empty reasoning-only replies are retried or reported instead of saved, and a reply written as another character is regenerated once.

**New in v2.8.0 (Roleplay conversations):** slash commands autocomplete with their syntax, characters can keep talking to each other after a reply (momentum-driven, with a Conversation flow slider), messages typed while characters reply are queued, and story updates run in their own slot between replies so they never abort or get aborted by a reply.

**New in v2.7.2 (help subtitles):** the Roleplay character and group editors, other Roleplay panels, and the app's settings panels show short subtitles under field and section titles explaining what they do and how to use them.

**New in v2.7.1 (mobile declutter):** on phones, Roleplay tools and Group settings live behind one ⋯ button, member chips and the scene header stay on one row, and message actions tuck behind a per-message ⋯. Drawers are full-height bottom sheets. The composer hint is hidden on mobile.

**New in v2.7.0 (Natural group conversations):** Model-chosen speaker (`Natural (smart)`, default), chained multi-speaker or zero-speaker turns, scene presence tracking (top-bar toggles, `/enter` & `/leave`, auto-detection), per-character witness filtering, private `<thought>` blocks, editable relationship notes, streaming impersonation cutoffs & n-gram repetition guard, and typing indicators with human-like group pacing. All six work together (including in rig helper background runs) and are toggleable in the `✨ Natural` drawer.
- 📖 Native SillyTavern-inspired **Roleplay** mode in the mode picker, lazy-loaded on demand so Chat stays fast on slow connections.
- 🎭 **Character Cards (V2 & V3):** full character manager with PNG (`chara`/`ccv3`) and JSON import/export, embedded `character_book` lorebooks, alternate greetings, `<START>` example dialogue, depth prompts, talkativeness, and compressed avatars.
- 👥 **Multi-character Group Chats:** Natural (mentions + talkativeness), Round-robin, Manual (tap any member avatar), and Random turn order, Auto mode with Stop, Swap vs Join-all modes, per-group scenario overrides, swipes, branching/forking, continue, impersonate, pin, hide, and SillyTavern JSONL export/import.
- 🌍 **World Info / Lorebooks:** global, character, chat, and persona lorebooks with selective key logic, regex, recursion, inclusion groups, timed effects (sticky/cooldown/delay), token budgets, and a live Prompt & Activated Lorebook Inspector.
- 📝 **Story tools & ComfyUI Scenes:** Personas, Author's Note, rolling summaries, `/memory` notes, slash commands (`/sys`, `/narrate`, `/as`, `/continue`, `/impersonate`, `/roll`, `/gen`, `/memory`), inline ComfyUI scene images (with `banned-tags.txt` enforcement), rig-side background runs, and Privacy Lock support.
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

**New in v2.0.0:** Assistant-level Agent mode with **Scheduled routines on the rig** (`@every`, `@hourly`, `@daily`, `@weekly`, 5-field cron), **Live task checklists** (`plan_tasks`), **Agent-driven Memory tools** (`save_memory`, `recall_memory`, `forget_memory`), **Background sub-tasks** (`spawn_subtask`, `check_subtask`, `list_subtasks`), and **Built-in `web_search` + upgraded Playwright browser automation** (persistent profile, `browser_click_text`, `browser_fill_form`, `browser_wait`, `browser_extract`, and 600 kbps progressive screenshots).

**New in v2.3.0:** Chat mode can show grabbed images right inside the assistant's reply. When you ask to see, find, or be given images (for example "give me images of…"), the AI calls `grab_image` with `show_in_chat: true`. It can also show images grabbed earlier with `ref_ids`, or by writing `![caption](ref:ref_1)`. Inline images are lightweight thumbnails with the caption and source domain. Tap one to see the full image, or use **×** to remove it from the reply. They stay in **References (N)**, survive reloads, and are hidden behind a locked notice while Privacy Lock is locked. Reference-only grabs still stay in **References**.

**New in v2.2.0:** assistant turns show each thought as its own bubble, in order with the tool and image bubbles; tool bubbles expand to show the command and result, and image bubbles expand to show just the prompt. Every img2img box has a **Gallery** button next to **Choose image** that picks a Gallery image without downloading and re-uploading it. Deleting a message or image no longer makes the chat jump, and opening a chat loads only the most recent messages, with older ones loading as you scroll up.

**New in v2.1.1:** `web_search` no longer comes back empty when DuckDuckGo answers with its HTTP 202 bot-challenge page. It now falls back automatically to Bing (RSS, then HTML) and, as a last resort, Wikipedia search. If every provider is rate-limited or challenged, it says so clearly instead of "No web search results found".

**New in v2.1.0:** Chat mode can now search the web (`web_search`), browse pages and extract their images (`web_browse`), search for images (`search_images`), and grab images as prompt references (`grab_image`). Grabbed images show up in a **References (N)** button right in the chat where you can preview or remove them anytime, are sent automatically to vision models (with automatic text-only fallback on text-only models) and `generate_image(reference_image)`, and are sealed with Privacy Lock whenever image protection is on.

**New in v2.0.6:** the Gallery is cleaner on desktop and mobile. Media tabs and one row with Search, **Filters**, ★ and Select sit above the thumbnails; the chat, model and sort dropdowns are in a Filters panel that opens on demand and shows a count when a filter is active. Song and video tiles are quieter, and the ＋ New button steps aside while the Gallery tab is open.

**New in v2.0.5:** Simple Image mode can use models in `ComfyUI/models/diffusion_models` (split files: diffusion model + text encoder(s) + VAE), so image models there work even when `ComfyUI/models/checkpoints` is empty. When ComfyUI has both, Image Settings has a **Model files** switch between Checkpoint and Split files.

**New in v2.0.4:** ACE-Step 1.5 mode now always uses ACE-Step 1.5 model files. Models left over from Image, Video or ACE-Step 1.0 settings are replaced by the detected ACE-Step 1.5 checkpoint / diffusion model / `qwen_*_ace15` text encoders / `ace_1.5_vae`, and the dropdowns list ACE-Step 1.5 files first with other files under **Other files**.

**New in v2.0.3:** When ComfyUI produces an image before the workflow is finished, it now appears right away **below the progress bar** while the job keeps running. Several images from one job are shown in **first-produced order** in a **sideways-scrolling strip**, and each preview keeps the single-image size. Works with Privacy Lock. Needs a page refresh and a helper restart.

**New in v2.0.2:** Simple Music mode supports **High-Noise + Low-Noise (2-stage)** ACE-Step 1.5, for both split diffusion models and all-in-one checkpoints. When a high/low pair is installed, the **High-Noise + Low-Noise (2-stage)** toggle starts on, with Low-Noise model, Split step, and Low-Noise CFG controls. The song is made in two `KSamplerAdvanced` passes, the same way Simple Video does 2-stage. Only a page refresh is needed.

**New in v2.0.1:** Simple Music mode supports **ACE-Step 1.5**, both the all-in-one checkpoint (`ace_step_1.5_turbo_aio`) and split files (`acestep_v1.5_*` + `qwen_0.6b_ace15` + `qwen_1.7b`/`qwen_4b_ace15` + `ace_1.5_vae`). It is selected automatically when 1.5 models are installed, with a Checkpoint / Split files toggle and BPM, time signature, key, language, and audio-code controls.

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
- 🎵 **Music:** Simple Music mode builds ACE-Step 1.0, **ACE-Step 1.5** (all-in-one or split files, with BPM, time signature, key, language and lyrics), and Stable Audio Open workflows, with duration presets and MP3/Opus/FLAC/WAV output.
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