# Changelog

All notable changes to [LM Studio Web](README.md). Newest first.

Entries from 1.6.1 to 1.7.42 are the detailed release notes that used to live in the README, kept word for word. Earlier versions had no separate release notes: the next part keeps the feature descriptions the old README carried for them (also word for word), and the last part lists every commit from the git history.

## 2.3.2: "Load all" loads every held preview

- **"Load all" no longer skips off-screen previews:** in Low data / 600 kbps mode, **Load all (N)** on the LoRA / Checkpoint Library, Browse (Civitai, Hugging Face, ModelScope) and the Gallery only unlocked the held previews near the visible area (±200 px), so the bar stayed and previews further up or down kept their Load placeholder. It now unlocks every held preview in that list, on screen or not.
- **Gentle on slow connections:** unlocked previews load lazily as they come near the screen, and Library / Hugging Face / ModelScope preview fetches run at most 4 at a time. Each Load all bar only affects the list next to it, so Library and Browse never mix.
- **Right preview keys:** Library Checkpoint cards are unlocked under their checkpoint key, and Browse cards fall back to the Hugging Face / ModelScope picture URL on the card, so those previews actually unlock.
- **Gallery audio / video tiles** get their normal thumbnail back after Load all.
- **Privacy Lock:** while it is locked, Library and Gallery previews stay hidden with no Load all, but public Browse previews (and their Load / Load all) still work.
- **Create LoRA review:** review pictures are now `loading="lazy"`, so Load all there doesn't fetch every picture at once.
- Page refresh only; the rig helper doesn't need a restart.

## 2.3.1: Downloads named from the prompt

- **Prompt-based download names:** downloaded images, videos, and songs are now named from a short summary of their prompt (the first meaningful words) instead of the generic ComfyUI / vault name. For example `masterpiece, best quality, highres, score_9, score_8_up, absurdres, 1girl, red fox in snow` downloads as `1girl-red-fox-in-snow.png`, and `a (red fox:1.3) in ((snow)), <lora:detail:0.8>` becomes `a-red-fox-in-snow.png`.
- **Clean names everywhere:** LoRA/embedding tags, weight syntax, and `BREAK` are removed, leading quality/score tags are skipped when descriptive words follow (a prompt made only of those tags keeps them), and the name is lowercase and hyphenated, cut at about 56 characters on a word boundary. Characters that Windows, Android, iOS, and Linux don't allow are removed, and reserved names like `con` become `con-file`. The original extension (`.png`, `.webp`, `.mp4`, `.mp3`, `.flac`, ...) is kept. An explicit title or caption is used when an item has one.
- **Where:** the Download button on image, video, and music cards in Chat and the Gallery, the Lightbox Download button (including AI-made images opened from Chat), and every file inside a Gallery bulk ZIP download (or the one-by-one fallback downloads). The ZIP itself is still `comfy-gallery.zip`.
- **No collisions:** the 2nd, 3rd, ... output of a multi-image generation gets `-2`, `-3`, and repeated names inside a bulk download get `-2`, `-3`, and so on.
- **Fallback and privacy:** items with no prompt (for example a promptless upscale) keep their existing file name, and generations whose prompts are hidden keep their existing file name too, so a hidden prompt never ends up in a file name. Names are built locally and instantly, with no network or model call.
- Page refresh only; the rig helper doesn't need a restart.

## 2.3.0: Show grabbed images inline in Chat replies

- **Inline grabbed images:** `grab_image` takes an optional `show_in_chat: true`. The grabbed images are then shown right inside the assistant's reply, and they still stay in the **References (N)** button so you can inspect, remove, or reuse them as prompt or ComfyUI references.
- **Show images grabbed earlier:** `grab_image` also accepts `ref_ids` (for example `["ref_1"]`) together with `show_in_chat: true`. That puts already-grabbed references into the reply without downloading them again. A reply can also show a grabbed image by writing `![caption](ref:ref_1)`; only `ref_*` ids that exist in that chat are resolved.
- **Model guidance:** the Chat system prompt and the `grab_image` description tell the model to use `show_in_chat: true` when you ask to see, find, or be given images (for example "give me images of…"). Images gathered only as behind-the-scenes references stay tucked in **References**.
- **Display:** inline images appear as a responsive thumbnail grid under the reply, with the caption and source domain. Thumbnails are the lightweight compressed ones. Tap or click a tile to open the full preview, or use the **×** on a tile to remove it from that reply. Removing an image keeps your scroll position, and removing it from **References** also removes it from the reply.
- **Persistence & Privacy Lock:** each reply stores only lightweight `shownRefs` metadata (id, caption, source domain), never image data. Inline images survive reloads. When Privacy Lock is locked, they are replaced by a locked notice, and vaulted images stay sealed with no plaintext on disk.
- Needs a page refresh and a rig helper restart.

## 2.2.0: Multiple thought bubbles, clickable tool and image bubbles, Gallery picker for img2img, steady scroll on delete, recent messages first

- **Multiple thought-process bubbles:** an assistant turn that thinks, uses tools, and thinks again now shows each thought as its own collapsible bubble, in order and interleaved with the tool and image bubbles (Thought process · 1 → tool → Thought process · 2 → image → Thought process · 3 → answer), instead of squashing every thought into one block. The ordered steps are saved with the reply (`meta.steps`) for both in-tab and rig-side chat runs, including streaming, and older chats without steps still render as before.
- **Clickable tool-call and image bubbles:** every tool bubble (`web_search`, `web_browse`, `search_images`, `grab_image`, `list_loras`, `generate_image`, memory, file and agent tools, …) is a button with a chevron. Expanding a regular tool shows its Command (tool name and arguments) and its Result (scrollable, capped at about 6 KB so chat sync stays light). Expanding an image bubble shows just the prompt, never raw JSON, base64 or result metadata. Saved command, capped result and image prompt survive reloads. Older replies that only stored tool labels get clickable chips too, and grabbed-reference chips still open the References viewer.
- **Gallery picker on every img2img box:** Simple Image img2img, the Video start image, and every Advanced ComfyUI `LoadImage` box (empty or already filled) now have **Choose image** and **Gallery** side by side. Gallery opens an in-page picker (modal on desktop, bottom sheet on mobile) with Gallery images only (no videos or songs), lightweight compressed thumbnails and search. Picking an image asks the rig helper (`POST /api/comfyui/gallery-input`) to copy it straight into the ComfyUI input folder, so the browser never downloads and re-uploads it; with Privacy Lock on, only a vault reference is kept and the helper copies it again at run time. If Privacy Lock is locked, the picker shows a notice with an Unlock button. An older helper without the route falls back to the previous download-and-upload path.
- **No scroll jump when deleting:** deleting a prompt, reply or generated image keeps the chat where it was, anchored to the message you were looking at, instead of jumping to the bottom or somewhere in the middle. Smooth scrolling and placeholder heights of off-screen rows no longer shift the view afterwards.
- **Recent messages first:** opening a chat loads and renders only its most recent 24 messages. Scrolling up within about 260 px of the top loads the next 24 older messages and keeps the message you were reading in place. A small **Load older messages (N remaining)** button sits at the top while older history exists. Only the loaded window is rendered, so images in older, unloaded messages are not fetched or decrypted until those messages are loaded. Switching chats starts again from the recent window, and the full history is loaded before a reply is generated in the tab so the model still sees the whole conversation.
- Refresh the page and restart the rig helper to update.

## 2.1.1: web_search keeps working when DuckDuckGo shows a bot challenge

- **Fixed `web_search` coming back empty:** DuckDuckGo's HTML and Lite endpoints sometimes answer with HTTP 202 and an "anomaly" bot-challenge page. Because 202 counts as a successful response, the helper treated that page as zero results and said "No web search results found".
- **Automatic fallbacks (no API key):** `web_search` now recognizes the HTTP 202 / anomaly challenge (and 403/429) and moves on to the next provider whenever DuckDuckGo is challenged, errors, or returns no results. Order: DuckDuckGo HTML → DuckDuckGo Lite → Bing RSS → Bing HTML → Wikipedia search (last resort, encyclopedia results only). Bing `ck/a` redirect links are unwrapped to the real destination URL.
- **Clear message when everything is blocked:** if no provider returns results and at least one rate-limited or bot-challenged the request, the model and chat get a message saying search providers temporarily rate-limited/challenged the request, suggesting a retry in a moment, a simpler query, or `web_browse` on a known URL, instead of "No web search results found".
- Each provider gets at most ~9 s, and one search spends at most ~24 s across all providers; cancelling the chat still stops the search. A custom SearXNG `searchEndpoint` behaves exactly as before. Search queries, URLs and results are still never logged on the rig.
- Restart the rig helper to update.

## 2.1.0: Chat mode web search, web browsing, and reference images

- **Web & image-gathering tools in Chat mode:** Chat mode now includes `web_search`, `web_browse` (reads page text, links, and notable image URLs), `search_images` (zero-API-key DuckDuckGo + Wikimedia Commons fallback, or custom SearXNG endpoint), and `grab_image` (downloads 1–6 images per call and attaches them to the chat as `ref_1`, `ref_2`, …). On by default whenever the rig helper is connected, with a toggle in **Settings → Long chats & memory**.
- **Automatic prompt references with graceful vision fallback:** Active grabbed images are automatically included on subsequent turns (and mid-loop after `grab_image`) as both concise system metadata and OpenAI-compatible `image_url` vision attachments (resized ≤ 1024 px JPEG for slow connections). If the loaded LM Studio model doesn't support vision inputs, both rig-side and browser-side chat runs transparently fall back to text-only reference context without failing.
- **ComfyUI `generate_image` references:** `generate_image` now accepts `reference_image` (e.g. `"ref_1"` or `"latest"`) and optional `denoise` to use a grabbed chat reference image as the ComfyUI img2img start image.
- **In-chat References button & viewer:** Whenever the bot grabs one or more images, a **References (N)** button with compressed mini thumbnails appears right above the chat composer (hidden when 0 images are attached). Clicking it (or any grabbed-reference chip) opens a responsive Obsidian Slate viewer (bottom sheet on mobile) where you can preview full images, remove individual images in one tap, or clear all. Removing an image immediately omits it from the next prompt turn and persists across reloads.
- **Privacy Lock compliant:** When Privacy Lock is active, grabbed reference images are sealed immediately via `vault.sealBuffer()` and never written to disk in plaintext (no plaintext originals or thumbnails); viewing requires unlocking the vault session.
- Refresh the page and restart the rig helper to update.

## 2.0.6: Cleaner Gallery on desktop and mobile

- **Less clutter above the thumbnails:** the Gallery header is now two slim rows: the media tabs (All · Images · Videos · Music) on one line, then Search with a **Filters** button, **★** and **Select**. The chat, model and sort dropdowns moved into a **Filters** panel that stays closed until you press Filters. On desktop the Gallery controls went from about 236 px to 72 px tall, and on a 390 px phone from about 145 px to 84 px, so the thumbnails start much higher.
- **Active filter count:** the Filters button shows a small count when the chat scope, model, sort or ★ favorites differ from their defaults, so a hidden filter is never a surprise. Escape closes the panel.
- **Quieter tiles:** song tiles show a small music icon, the title and one small duration badge instead of a stack of format, duration and lyrics badges. Video tiles show a single play button. Favorite stars and the ×N badge for multi-image batches stay.
- **More room:** while the Gallery tab is open, the **＋ New …** button is hidden (it comes back on the Chats tab), and on desktop the sidebar widens slightly while the Gallery is open.
- Search, media tabs, chat scope, model filter, favorites, sort, Select with bulk download/delete, Privacy Lock, 600 kbps tap-to-load and the viewer all work as before. All existing Gallery control IDs are unchanged.
- Refresh the page to update. No rig helper restart is needed.

## 2.0.5: Simple Image mode works with diffusion_models when there are no checkpoints

- **Fixed:** Simple Image mode only knew about `ComfyUI/models/checkpoints`. If your image model was in `ComfyUI/models/diffusion_models`, making an image stopped with "ComfyUI has no checkpoints. Put a model in ComfyUI/models/checkpoints and press ↻ in ⚙ Settings."
- **Split files in Simple Image:** like Simple Video and Simple Music, Simple Image can now load a diffusion model (`UNETLoader`) with its text encoder(s) (`CLIPLoader`, or `DualCLIPLoader` when a second encoder is set) and VAE (`VAELoader`). When ComfyUI has no checkpoints but has diffusion models, split files are used automatically. When it has both, Image Settings shows a **Model files** switch: **Checkpoint (All-in-One)** or **Split files (diffusion_models)**.
- **Split-file settings:** Diffusion model (with ↻ and Models), Text encoder 1, optional Text encoder 2, Text encoder type (Auto, guessed from the model name: Flux, SD3, Qwen-Image, Lumina2/Z-Image, Chroma, SDXL, SD 1.5), VAE and Weight dtype. Sensible defaults are paired automatically (Flux → clip_l + t5xxl + ae, Qwen-Image → qwen_2.5_vl + qwen_image_vae), and image models are preferred over Wan / ACE-Step diffusion models when auto-picking.
- **Workflows:** txt2img (16-channel models use EmptySD3LatentImage), img2img (VAEEncode uses the loaded VAE), and LoRAs all work with split files, including progress, mid-run images and Privacy Lock.
- **UI:** the top strip and result cards name the diffusion model in split mode, Reuse settings restores the split-file choices, and missing files get a specific message instead of "no checkpoints". The "no models" message names both folders only when neither has a model.
- **Music guard:** the "no checkpoints" check no longer applies to Simple Music, so split-file music with no checkpoints isn't refused.
- Refresh the page to update. No rig helper restart is needed.

## 2.0.4: ACE-Step 1.5 uses its own models, not models from other modes

- **Fixed:** in ACE-Step 1.5 mode, Simple Music could keep or fall back to models from other modes. For example, the first installed checkpoint `Face model-00001-of-00002` was used as the all-in-one checkpoint, and image/video text encoders such as `qwen_2.5_vl_7b` or `qwen_3_4b` could land in Text encoder 1/2. The music settings share one set of model slots across engines, and empty slots fell back to the first installed file of any kind. A 1.7B encoder paired with a 4B encoder then failed with `Error(s) in loading state_dict for Qwen3_4B_ACE15_lm … size mismatch`.
- **ACE-Step 1.5 files win:** when ACE-Step 1.5 is active, every model slot (checkpoint, diffusion model, Text encoder 1/2, VAE, Low-Noise models) that holds a non-ACE-Step-1.5 file is switched to the detected ACE-Step 1.5 file. This happens on load, when switching to ACE-Step 1.5 from ACE-Step 1.0, when toggling All-in-One / Split files, and again when a song is built. If no ACE-Step 1.5 file exists for a slot, the slot is left empty with a clear message instead of silently using another mode's model.
- **Dropdowns:** ACE-Step 1.5 model dropdowns list **ACE-Step 1.5** files first and put files from other modes under **Other files (other modes)**. A file picked there on purpose is kept.
- **Saved "Checkpoint" choice:** a saved All-in-One choice with no ACE-Step 1.5 all-in-one checkpoint installed falls back to the split ACE-Step 1.5 files.
- **Name matching:** ACE-Step 1.5 names are matched with a boundary before "ace", so names that only contain "ace" inside a word ("Face model…", "surface", "space") never count. More 1.5 spellings are recognised (`ace_step_1.5`, `acestep_v1.5`, `ace-step-1.5`, `ace1.5`, `ace15`, Windows `\` or `/` subfolders, `.safetensors` / `.gguf`). ACE-Step 1.0 (`ace_step_v1_3.5b`) is still not treated as 1.5.
- **Song card:** a split-files ACE-Step 1.5 song now names the diffusion model it used instead of the checkpoint slot.
- Needs a page refresh only (no helper restart).

## 2.0.3: Mid-workflow ComfyUI images, in first-produced order, in a sideways-scrolling strip

- **Images while the workflow runs:** when ComfyUI finishes an output node (for example a SaveImage before a later detailer or upscaler) while the rest of the workflow is still running, that image now appears on the job card right away, directly **below the progress bar**. The job stays running until ComfyUI finishes the whole workflow.
- **First-produced order:** several images from one job are shown in the order they were produced, both while running and after finishing, even when a later node has a smaller node id (e.g. node 12 saves before node 5). ComfyUI writes finished outputs in the order the nodes ran, but JavaScript sorts numeric node ids, so the order is now read from the history JSON text. Images captured mid-run keep their arrival order.
- **Sideways-scrolling strip:** when a job has more than one image, the images sit in a horizontal strip (swipe or scroll sideways) and each preview keeps the same size as a single-image preview instead of shrinking into grid columns. The scrolling stays inside the strip, so the page never scrolls sideways on desktop or mobile. A single image looks the same as before.
- **Reload / reconnect:** the rig helper reads (never changes) the ComfyUI websocket messages it already passes to the browser and remembers each prompt's images in the order they were produced. A page that reloads or reconnects mid-run asks the helper for the images produced so far, still in first-produced order.
- **Privacy Lock:** with image protection on, mid-run images are sealed to the vault as soon as they are produced and are only listed for an unlocked session. Locking hides them from running cards right away, and no plaintext images are left in ComfyUI's output folder.
- Progressive blur-up loading and 600 kbps mode still work; images to the right in a strip load once the strip is near the screen.
- Needs a page refresh and a helper restart.

## 2.0.2: High-Noise + Low-Noise (2-stage) ACE-Step 1.5 in Simple Music mode

- **Detection:** Simple Music pairs High-Noise and Low-Noise ACE-Step 1.5 files, both split diffusion models (e.g. `acestep_v1.5_high_noise` + `acestep_v1.5_low_noise`) and all-in-one checkpoints (e.g. `ace_step_1.5_high_noise_aio` + `ace_step_1.5_low_noise_aio`). The High-Noise file is preselected as the main model and its matching Low-Noise file as the second model.
- **Auto-on for pairs:** when a High-Noise + Low-Noise pair is installed and ComfyUI has `KSamplerAdvanced`, **High-Noise + Low-Noise (2-stage)** starts on until you change it. Turning it off sticks, and anyone with a single ACE-Step 1.5 model sees it off.
- **Workflow:** the same two-pass `KSamplerAdvanced` pattern as Simple Video's 2-stage mode. The High-Noise model runs steps 0 → split (adds noise, keeps leftover noise), then the Low-Noise model continues split → end. Both models get `ModelSamplingAuraFlow` and the active LoRAs (the Low-Noise branch is model-only so the text encoders are patched once). Split step defaults to `ceil(steps / 2)`; Low-Noise CFG defaults to the main CFG.
- **Controls:** a **High-Noise + Low-Noise (2-stage)** checkbox in Music Settings for ACE-Step 1.5. When it is on, the main picker is labelled **High-Noise model (UNET)** / **High-Noise checkpoint**, with a **Low-Noise model (UNET)** / **Low-Noise checkpoint** picker below it, plus **Split step** (`Auto (N)`) and **Low-Noise CFG** (`Same (cfg)`). A compact **2-stage** chip appears in the Music top strip. **Reuse settings** saves and restores the 2-stage choice, both Low-Noise files, Split step, and Low-Noise CFG.
- **Helper:** no helper changes. `KSamplerAdvanced` was already in the slim node list, and model downloads already route `acestep_v1.5_*high_noise` / `low_noise` to `diffusion_models` and `*_aio` checkpoints to `checkpoints`. Only a page refresh is needed.

## 2.0.1: ACE-Step 1.5 support in Simple Music mode

- **ACE-Step 1.5 engine:** Simple Music now detects ACE-Step 1.5 (`EmptyAceStep1.5LatentAudio` + `TextEncodeAceStepAudio1.5`) for both the all-in-one checkpoint (`ace_step_1.5_turbo_aio.safetensors`) and split files (`acestep_v1.5_*` diffusion model + `DualCLIPLoader` with `qwen_0.6b_ace15` + `qwen_1.7b`/`qwen_4b_ace15`, type `ace`, + `ace_1.5_vae`). When 1.5 model files are installed it is picked automatically; ACE-Step 1.0 and Stable Audio Open stay selectable.
- **Workflow:** follows ComfyUI's official ACE-Step 1.5 templates: `ModelSamplingAuraFlow` (shift 3), `TextEncodeAceStepAudio1.5` (tags, lyrics, seed, BPM, duration, time signature, language, key/scale, audio codes), `ConditioningZeroOut` for an empty negative prompt, `EmptyAceStep1.5LatentAudio`, LoRA chaining, and the 600 kbps Opus/MP3 save preference. Only inputs the installed node declares are sent.
- **Controls:** a **Checkpoint (All-in-One)** / **Split files** toggle, Text encoder 1 and 2 pickers, and a **Song details** section with BPM (10-300), time signature, key, language, and a **Generate audio codes** toggle. The top strip shows BPM and key. **Reuse settings** restores all of these. The 1.5 nodes also get clean progress labels and a BPM field in Advanced mode.
- **Helper:** the slim `object_info` list now includes the ACE-Step 1.5 nodes, `DualCLIPLoader`, and `ModelSamplingAuraFlow`. Model downloads route `acestep_v1.5_*` to `diffusion_models` and `qwen_*_ace15` to `text_encoders` (the all-in-one stays in `checkpoints`, `ace_1.5_vae` in `vae`).
- Needs a page refresh and a helper restart.

## 2.0.0: Assistant-level Agent mode (Routines, Live Checklists, Memory Tools, Sub-Tasks & Web/Browser v2)

- **Scheduled routines on the rig (`agent-server/routines.js`):** Create, edit, pause/resume, run on demand, and delete recurring prompts stored in `~/.lmstudio-agent/routines.json`. Supports `@every Nm/Nh`, `@hourly`, `@daily HH:MM`, `@weekly MON HH:MM`, and 5-field cron in the rig's local timezone while the browser is closed. Includes agent tools (`create_routine`, `list_routines`, `update_routine`, `delete_routine`, `run_routine_now`), capped run history, unread badge in the Agent topbar, a dedicated **Routines** tab in Agent settings, strict dangerous-command blocking, and Panic/shutdown abort.
- **Live task checklist (`plan_tasks`):** Auto-approved planning tool available in both Plan and Act modes that renders a collapsible, progress-tracked Obsidian Slate checklist card inline in Agent chat and persists across refreshes and reconnects.
- **Agent-driven cross-chat memory (`save_memory`, `recall_memory`, `forget_memory`):** Native tools synced with Settings → Memory (deduped, secret/credential guardrail, compact memory pills in chat, configurable auto-approve toggle in Approvals, keeping `remember`/`forget` aliases).
- **Background sub-tasks (`spawn_subtask`, `check_subtask`, `list_subtasks`):** Isolated rig-side sub-tasks (`agent-server/subtasks.js`) with their own clean context window, read-only default, concurrency cap (3), strict recursion guard, parent Stop & Panic abort, and live collapsible Sub-task cards in chat.
- **Built-in web search & upgraded browser automation:** Added zero-config `web_search` (`agent-server/websearch.js`, DuckDuckGo HTML/Lite + optional SearXNG endpoint), persistent browser profile option (`~/.lmstudio-agent/browser-profile` + Clear profile button), semantic browser actions (`browser_click_text`, `browser_fill_form`, `browser_wait`, `browser_extract`), and inline progressive-JPEG browser screenshots respecting **Low Data / 600 kbps** tap-to-load and **Privacy Lock**.
- Needs a page refresh and a helper restart.

## 1.9.8: Decluttered mobile sidebar

- **One-row header:** The phone/tablet drawer now opens with the brand on the left and a compact **+ New** button plus a clear close (×) button on the same line, instead of a separate full-width "New chat" row under the brand.
- **One filter row:** The mode filter (All, Chat, Agent, Images, Video, Music) is a single sideways-scrolling row of labelled pills rather than a cramped strip of unlabelled icons; the Gallery media chips and Gallery filters (scope, checkpoint, favorites, sort, Select) each sit on one scrolling row with a soft edge fade that hints there is more to swipe to.
- **Quieter chat rows:** Taller, easier-to-tap conversation rows; the rename/delete icons only show on the chat that is currently open (tap a chat to open it, then use its icons), so the list reads as clean titles.
- **Compact footer:** Settings and Agent settings become two icon buttons on one line with the account email and Sign out, instead of three stacked rows.
- **Wider phone drawer restored:** The 1.9.7 desktop sidebar width had also narrowed the phone drawer; it is back to up to 330px (88vw).
- Desktop sidebar is unchanged. Site-only CSS update: refresh the page to get it.

## 1.9.7: Unified Studio UI rework & mobile polish

- **Unified Obsidian Slate design system:** Standardized color surfaces, hairline borders, elevation shadows, radii, typography hierarchy, focus rings, and interactive states across Chat, Agent, ComfyUI Image/Video/Music, Gallery, Models/LoRAs, Create LoRA, SillyTavern, Settings, and Auth — with zero web fonts or UI frameworks to stay fast on slow links.
- **Cleaner header, sidebar & run bar:** Removed the redundant desktop wordmark banner above the topbar (anchored by the branded `LM` monogram in the sidebar), unified all topbar pills and dropdowns to a consistent height and border language, upgraded sidebar conversation filters and Gallery filters into clean segmented/grid controls with custom SVG chevrons, fixed `Sign out` wrapping, and compacted the idle Run Bar to a sleek single line.
- **Standardized controls, cards & dialogs:** Fixed inline label hints (`Access token (from the helper)`, `System prompt (optional)`, `Temperature`) so labels stay on one line above full-width inputs, styled collapsible Settings sections as clean accordion cards, unified Models/LoRAs header tabs and dropdowns with the main app, and refined ComfyUI generation cards and scrollable pill strips.
- **Mobile polish (360px / 390px / tablet):** Fixed the sticky modal action bar bottom bleed on mobile sheets, preserved comfortable 40–44px touch targets and safe-area insets, and verified zero horizontal overflow, zero console errors, and zero native dialogs.
- Site-only UI update: refresh the page (no helper restart needed; pinned helper command also works at `v1.9.7`).
## 1.9.6: 600 kbps (Ultra-Low Data) mode & progressive image loading

- **Connection mode (`Auto | Off | Low | 600 kbps`):** Upgraded Settings → Slow connection into a 4-way segmented selector (fully backwards-compatible with saved `dataSaver` / `lowData` preferences) with a clickable `600k` topbar badge when **600 kbps** mode is active. Auto mode also detects slow links (`navigator.connection.downlink <= 0.7` or `2g`/`slow-2g`).
- **Progressive image loading (all modes, tuned for 600 kbps):** Pure-JS ITU-T T.81 progressive JPEG (`SOF2`, `0xFF 0xC2`) encoding on the helper (`agent-server/pjpeg.js`, zero native deps) supporting `?w=...&q=...&fmt=pjpg` on `/api/comfyui/preview`, unlocked `/api/comfyui/vault/img/:id` (keeping `Cache-Control: private, no-store` and `423` when locked), and LoRA/checkpoint preview routes. Generated images in the feed, Gallery tiles, and Lightbox load an instant ~1–4 KB blur-up placeholder (`w=96&q=35&fmt=pjpg`), smoothly sharpen into a progressive JPEG preview (`w=360&q=55` in 600 kbps, `w=768` in Low/Off), and upgrade via **Load full** with zero blank flash.
- **600 kbps (`ultra`) network optimizations:** Suppresses live ComfyUI binary preview frames at the helper (`?previews=0` on `/comfyui/ws`), requests compact 10-item browse pages (`limit=10`) with strictly tap-to-load thumbnails (`w=240&q=55&fmt=pjpg`), keeps video/audio strictly tap-to-load, prefers `SaveAudioOpus` / `SaveAudioMP3` for Simple Music `auto`, extends background polling backoff (10–15s+, paused when hidden), and coalesces streaming chat paints to 200 ms.
- Needs a page refresh and a helper restart.
## 1.9.5: Site & rig-helper communication optimizations for slow internet

- **On-demand Models/LoRAs bundle:** Split `lorapage.js` (~111 KB minified) and `lora-core.js` (~13 KB minified) out of the ComfyUI bundle into their own lazy `loras` group with a transparent `window.LMWLoras` stub, saving ~124 KB minified when entering Image, Video, or Music mode until Models/LoRAs is opened or used.
- **Slim & cached `/comfyui/object_info`:** Added a 45 s in-memory cache (auto-invalidated on model changes and bypassed with `?fresh=1`), `?slim=1` (+ `&extra=...` for Advanced workflow node classes), `ETag` / `If-None-Match` → `304 Not Modified`, and `br` / `gzip` compression on `/comfyui/object_info` and other large proxied ComfyUI JSON responses (skipping binary media, `Range` `206`, and SSE).
- **CORS preflight caching & ETag/304 across helper endpoints:** Raised `Access-Control-Max-Age` to `86400`, allowed `If-None-Match` and exposed `ETag` in CORS headers, and added `ETag` / `304 Not Modified` (`Cache-Control: private, no-cache`) on `/api/loras`, `/api/loras/checkpoints`, `/api/loras/browse`, and item detail routes while keeping `Cache-Control: private, no-store` on all Privacy Vault media.
- **Client-side dedup, ETag cache, polling & rendering:** Added in-flight `GET` deduplication and a bounded in-memory `ETag` cache in `rigApi` and `cjson` (works even in no-storage Chrome, cleared on vault lock), visibility-aware ComfyUI polling backoff (`16s` when hidden), WebSocket binary preview throttling (`350ms` / `750ms` in Data saver), and `content-visibility: auto` on chat rows, ComfyUI cards, gallery tiles, and model cards.
- Needs a page refresh and a helper restart.

## 1.9.4: High-Noise + Low-Noise (2-stage) support in Simple Video mode

- **High-Noise + Low-Noise in Simple Video:** Added a **High-Noise + Low-Noise (2-stage, e.g. Wan 2.2)** toggle for UNET video engines (Wan/Hunyuan, LTX UNET). Turning it on auto-picks matching `high_noise` / `low_noise` UNETs, relabels the main picker **High-Noise Model (UNET)** and adds a **Low-Noise Model (UNET)** picker (each with its **Models** button), plus **Split step** (blank = auto half, with a live `High: 0→N · Low: N→steps` hint), optional **Low-Noise CFG**, and **Shift** (`ModelSamplingSD3` on both models, e.g. 5 or 8 for Wan 2.2).
- **Two-pass workflow:** builds two `UNETLoader`s and two `KSamplerAdvanced` passes: High-Noise runs steps 0 → split (`add_noise: enable`, `return_with_leftover_noise: enable`), Low-Noise continues split → end (`add_noise: disable`), for both text-to-video and Wan/LTX image-to-video.
- **Per-stage LoRAs:** each Video LoRA row gets a **Both | High | Low** stage picker while 2-stage is on; new LoRAs are assigned from their file names. LoRAs are chained with `LoraLoaderModelOnly` (or `LoraLoader` with CLIP strength 0 when only that is installed) separately on each pass.
- The Video strip shows a `🎚 2-stage (split N/steps)` chip, the video card summary shows `High/Low · split N/steps`, and **Reuse settings** restores the 2-stage settings and LoRA stages.
- Site-only update: refresh the page (no helper restart needed).

## 1.9.3: Auto-sort button for misplaced files in the checkpoints folder

- **Auto-sort in the Checkpoints library:** A new **Auto-sort** button in the Checkpoints library toolbar finds files already sitting in `models/checkpoints` that belong in another ComfyUI folder (VAEs such as `Wan2.2_VAE.safetensors`, Wan 2.2 high/low-noise and other diffusion models, `umt5_xxl` and other text encoders, CLIP vision models). When some are found it reads **Auto-sort (N)**, a notice above the grid offers **Move to right folders**, and the misplaced cards show a `→ vae` / `→ diffusion_models` / `→ text_encoders` / `→ clip_vision` badge.
- **In-page preview:** Clicking it opens an in-page confirmation listing every file and where it will go (`Wan2.2_VAE.safetensors → models/vae`), with **Move N file(s)** and **Cancel**. With nothing misplaced it just says all checkpoints are already in the right folder.
- **Safe moves:** `POST /api/loras/checkpoints/sort` (also `POST /api/checkpoints/sort`, same helper token) moves the files and never overwrites: a file that already exists at the destination is skipped and reported. `dryRun: true` returns the plan without changing anything, and `names` limits the move to chosen files. Afterwards the checkpoint list and ComfyUI's model lists refresh.
- Needs a page refresh and a helper restart.

## 1.9.2: Auto-route model downloads into the right ComfyUI folder

- **Auto-detected download folders:** Files downloaded from the Checkpoints tab are now sorted into the ComfyUI folder they belong in: VAEs (`Wan2.2_VAE.safetensors`, `ae.safetensors`, `split_files/vae/...`) go to `models/vae`, text encoders (`umt5_xxl`, `t5xxl`, `clip_l/g`) to `models/text_encoders` (or `models/clip`), CLIP vision models to `models/clip_vision`, and standalone diffusion models (Wan 2.2 high/low noise, Hunyuan Video, LTX, Flux dev/schnell/kontext) to `models/diffusion_models` (or `models/unet`). Full checkpoints such as SDXL, Pony, Illustrious, Flux all-in-one and ACE-Step still go to `models/checkpoints`. This fixes ComfyUI's `Could not detect model type of: ...\checkpoints\Wan2.2_VAE.safetensors`.
- **Folder badges:** Browse Checkpoints download buttons show a compact `→ vae` / `→ diffusion_models` / `→ text_encoders` / `→ clip_vision` badge, and the Downloads tab shows `→ models/<folder>` on every job.
- Finished model downloads refresh ComfyUI's model lists, so VAELoader, CLIPLoader, UNETLoader and CheckpointLoaderSimple see the new file right away.
- Needs a page refresh and a helper restart.

## 1.9.1: LoRAs, Gallery, and Checkpoint install for Video & Music modes

- **LoRAs in Video & Music modes:** Added LoRA support (picker, model/CLIP strengths, trigger words, and stack/library access) to both **Video** and **Music** modes in Simple Settings, Advanced workflows, and the bottom strip (`🧬 LoRAs` chip). Simple Video and Simple Music workflows automatically chain `LoraLoader` (or `LoraLoaderModelOnly` for model-only engines like SVD I2V) between the model loader and downstream sampler/text encoders, and **Reuse settings** restores LoRAs cleanly.
- **Gallery in Video & Music modes:** Enabled the sidebar **Gallery** tab and added a `🖼 Gallery` strip button in both **Video** and **Music** modes, with a new **All | Images | Videos | Music** media filter bar inside Gallery (defaulting to Videos in Video mode, Music in Music mode, and Images in ComfyUI mode). Video and Music tiles show format/duration/lyrics badges, open in the Lightbox with inline playback and collapsible lyrics, and obey Low Data tap-to-load and Privacy Vault lock/unlock.
- **Checkpoint browsing & install for Video & Music:** Added **Models** shortcuts in Video and Music strips and Settings (next to both Checkpoint and UNET pickers), added **All | Image | Video | Music** filter pills in Checkpoints Browse (lifting the `text-to-image` restriction on Hugging Face / Civitai / ModelScope so Video and Music checkpoints like Wan, LTX-Video, ACE-Step, and Stable Audio are discoverable and installable), refreshed ComfyUI `/object_info` on download completion, and wired **Use** in the Models drawer to set the active checkpoint for the current mode (Image, Video, or Music).
- Needs a page refresh and a helper restart.

## 1.9.0: ComfyUI Music / Song generation mode

- **Dedicated Music mode (Mode menu):** Added **Music** (🎵) right beside **Video** and **ComfyUI** in the header Mode menu, mobile mode sheet, and sidebar filter. Music settings, active workflows, and saved music workflows persist per account independently of Image and Video modes, while sharing the same ComfyUI connection, GPU handoff, and Privacy Vault unlock state.
- **Simple Music mode & Advanced Song workflows:**
  - **Simple mode:** Inspects ComfyUI's `/object_info` to detect installed song/audio engines (**ACE-Step** with style/tags, lyrics, and lyrics strength; **Stable Audio Open**) and audio save nodes (`SaveAudioMP3`, `SaveAudioOpus`, `SaveAudio`, `SaveAudioFLAC`, `SaveAudioWAV`), with controls for engine, checkpoint or UNET/CLIP/VAE, duration (with quick presets), audio format, optional lyrics (blank for instrumental), lyrics strength, negative prompt, steps, CFG, sampler, scheduler, and seed. If required nodes/models aren't installed yet, shows a clear notice listing what's missing with a button to **Advanced → Import workflow JSON**.
  - **Advanced mode:** Import any ComfyUI Export (API) song/audio workflow JSON (ACE-Step, Stable Audio Open, DiffRhythm, YuE, AudioLDM, Bark…) with automatic controls for **Style/Tags/Prompt**, **Lyrics** (multiline textarea), **Duration (seconds)**, **Lyrics strength**, **LoadAudio** file uploads, promptless audio workflows, and repeat-run `filename_prefix` cache-busting across all audio save nodes.
- **Inline audio player, Low Data, Gallery, and Reuse settings:** Audio outputs (`.mp3`, `.flac`, `.wav`, `.opus`, `.ogg`, `.m4a`, `.aac`) render with an inline audio player card (`<audio controls preload="metadata">`), format badge, duration, collapsible lyrics preview, **Download**, **Reuse settings**, **Again**, and **Delete**. In **Low Data mode**, audio cards hold behind a **Load audio** tap-to-load placeholder with zero audio fetches until tapped.
- **Privacy Vault for audio + HTTP Range support:** Generated audio files are encrypted into the Privacy Vault and wiped from ComfyUI's output folder when Privacy Lock is on, hidden immediately on lock (`1 protected audio` / `Unlock`), and served with accurate audio `Content-Type` headers, `HEAD`, and HTTP `Range` (206 Partial Content) support for seeking.
- Needs a page refresh and a helper restart.

## 1.8.0: ComfyUI Video generation mode

- **Dedicated Video mode (Mode menu):** Added **Video** (🎬) right beside **ComfyUI** (Images) in the header Mode menu, mobile mode sheet, and sidebar filter. Video settings, active workflows, and saved video workflows persist per account independently of Image mode, while sharing the same ComfyUI connection, GPU handoff, and Privacy Vault unlock state.
- **Simple Video mode & Advanced Video workflows:**
  - **Simple mode:** Inspects ComfyUI's `/object_info` to detect available video engines (Wan / HunyuanVideo UNET+CLIP+VAE, LTX-Video, SVD I2V, AnimateDiff) and save nodes (`VHS_VideoCombine`, `SaveVideo` + `CreateVideo`, `SaveWEBM`, `SaveAnimatedWEBP`, `SaveAnimatedPNG`), with controls for resolution presets, width, height, frames, FPS, steps, CFG, seed, negative prompt, and optional start image (I2V). If required nodes/models aren't installed, shows a clear notice listing what's missing and pointing straight to **Advanced → Import workflow JSON**.
  - **Advanced mode:** Import any ComfyUI API-format video workflow JSON (Wan 2.1/2.2, LTX-Video, HunyuanVideo, CogVideoX, AnimateDiff, SVD, VHS_VideoCombine…) with automatic controls for **Frames / Length**, **FPS / Frame rate**, **Width & Height**, **LoadImage** (I2V), promptless video workflows, and repeat-run `filename_prefix` cache-busting across all video save nodes.
- **In-app playback, Low Data, Gallery, and Reuse settings:** Video outputs (`.mp4`, `.webm`, `.mov`, `.mkv`) render with `<video controls playsinline loop preload="metadata">` (and `.gif`/`.webp` animations as `<img>`), with **Download**, **Reuse settings**, **Again**, and **Delete**. In **Low Data mode**, videos show a tap-to-load placeholder with a **Load video** button instead of auto-downloading.
- **Privacy Vault for videos + HTTP Range support:** Generated `.mp4` / `.webm` / `.mov` / `.mkv` / `.gif` files are encrypted into the Privacy Vault and wiped from ComfyUI's output folder when Privacy Lock is on, hidden immediately on lock, and served with proper video `Content-Type` headers, `HEAD`, and HTTP `Range` (206 Partial Content) support for scrubbing.
- Needs a page refresh and a helper restart.

## 1.7.42: Upscale and other workflows without a prompt

- **Generate with an empty message box:** an imported (Advanced) workflow that has no prompt input, such as an upscale workflow (Load Image → upscale → Save Image), can now be run. The 🎨 Generate button stays enabled while the message box is empty, pressing it (or Enter) sends the workflow, and the box says "No prompt needed for this workflow". Workflows that do have a prompt still need text, and Simple mode is unchanged.
- **Clearer note:** the Advanced tab no longer shows a red "No prompt input found" error for these workflows; it explains that the message box isn't needed and to pick the image first.
- **Repeat runs:** sending the same workflow again with the same settings now also gives **Save Image (Advanced)** (and other SaveImage… nodes) its own file name, so ComfyUI's cache can't skip the save and end with "finished without making a new image".
- Your upscale workflow's **upscale multiplier** (Float), its Load Image picker and **Save Image (Advanced)** output already worked; pressing Generate without picking an image asks for a start image instead of sending. Note: with the multiplier left at 0, width and height become 0 and ComfyUI's Upscale Image returns the picture at its original size.
- Page refresh only; no helper restart needed.

## 1.7.41: ModelScope as a Browse & Download source

- **ModelScope (modelscope.cn) for LoRAs and Checkpoints:** Browse (LoRAs or Checkpoints) now has a third source button, **ModelScope**, next to Civitai and Hugging Face. Search uses ModelScope's public catalog filtered to AIGC LoRAs or Checkpoints; a checkpoint search also includes official base models (SD 1.5, SDXL, Flux…) that ModelScope doesn't tag as "Checkpoint". Sort: Relevance (ModelScope's order), Most downloaded, Most liked, Newest. **Load more** fetches the next page.
- **Files and downloads:** cards show **Show all files ▾**, which lists up to 100 `.safetensors` (checkpoints also `.ckpt`) files from the model, skipping diffusers parts (`text_encoder/`, `vae/`, `unet/`…) when the repo has full checkpoint files. The list uses the same 3-visible-button scrollable layout. LoRAs go into `models/loras`, checkpoints into `models/checkpoints`, with Range resume, cancel, size and SHA256 checks (LFS files). The preview pictures and the ModelScope author, link, tags and README description are saved with the download.
- **Previews:** ModelScope cover pictures are big originals, so cards (450 px) and the `ⓘ` view (768 px, **Full image** for the original) get downscaled copies from the helper, the same way Hugging Face pictures do. Low Data mode keeps tap-to-load. The helper only fetches pictures from ModelScope's image hosts (`resources.modelscope.cn`, the `resouces.modelscope.cn` spelling found in ModelScope's data, repo files on `modelscope.cn`, and `muse-ai.oss-cn-hangzhou.aliyuncs.com`).
- **Optional ModelScope token:** Models → ⚙ settings has a **ModelScope token** field for private models or models that need access approval. Public browsing and downloads work without it.
- Needs a page refresh and a helper restart.

## 1.7.40: Checkpoint browser & downloads, scrollable Browse download lists

- **Checkpoints (Library + Browse + Download):** Switch between **LoRAs** and **Checkpoints** in the Models drawer (or tap **Models** next to the Checkpoint picker in ComfyUI Settings) to view installed checkpoints (base model detection, file sizes, previews, active selection, in-page rename/delete) and browse/download checkpoints from Civitai and Hugging Face directly into `models/checkpoints`.
- **Scrollable Browse download options (no 6-option cap):** Browse cards and `ⓘ` detail views now allow more than 6 versions/files (up to 100) and display 3 download buttons at a time with a clear scrollbar when more than 3 options exist.

## 1.7.39: 🎚 Start step / End at step on Advanced samplers

- **Advanced workflows:** imported workflows with Advanced samplers (such as `KSamplerAdvanced`, or any node with literal `start_at_step` / `end_at_step` inputs) now show **Start step** and **End at step** number boxes (whole numbers, 0–10000 or the node's own `object_info` limits). When several samplers share a title, each label adds its node id, e.g. `Start step (KSampler (Advanced), node 2)`.
- **Image to image:** with no start image, your Start step and End at step apply to every sampler. With a start image and the **Strength** slider set, Strength still decides the start step of the sampler it feeds (a short note says so under that Start step); that sampler's End at step and any later chained sampler's Start/End steps still apply.
- **Reuse settings** brings back the Start step / End at step an image used.
- Site change only: refresh the page. Tests: `node tests/comfy-core.test.mjs` and `node tests/reuse-settings.test.mjs`.

## 1.7.38: 🗂 More Create LoRA image sources

- **Gelbooru:** gather training sets from Gelbooru using your API key and user ID (stored on the PC only, never sent back to the page), with live tag autocomplete, tag-type captioning, and full locked + user banned-tag filtering.
- **DeviantArt:** gather artwork via DeviantArt's public RSS feed without needing an account. Photography, cosplay, stock, and real-people categories and terms are strictly filtered out alongside the locked and user banned-tag lists.
- **Local folder import:** import PNG, JPG, and WebP images directly from a folder on the PC (with an in-page folder browser and optional subfolder scan), read-only so originals are never touched. Optional matching `.txt` sidecar captions are preserved, the 256 px shortest-side floor is enforced, and everything is encrypted straight into dataset storage.
- Needs the new helper (restart it) and a page refresh. Test: `node agent-server/test/loracreate-sources.mjs`.

## 1.7.37: 🖼 Hugging Face previews in Browse LoRAs

- **Browse → Hugging Face cards now show preview pictures like Civitai cards.** The helper finds them in the repo's model card first (`thumbnail`, then the sample pictures in `widget`), then among image files in the repo (preferring `images/`, `samples/`, `examples/`, `assets/` and preview/sample/cover names, and skipping logos, icons, badges, buttons, workflow screenshots and benchmark charts). Only `https://` links on huggingface.co / hf.co are used.
- **Light on slow connections:** Hugging Face pictures are often 0.5–8 MB originals, so the page asks the helper for a small copy (450 px on cards, 768 px in the ⓘ view; "Full image" gets the original). The small copies are kept in the helper's memory only, never written to disk. The Hugging Face search now asks for `cardData` too (about the same size as before).
- **ⓘ view:** shows up to 6 pictures with ‹ ›. If the repo lists no pictures, it also looks for pictures linked in the README (the browse list never does this).
- **Low data:** HF previews wait for a tap on Load, like Civitai ones. Repos with no pictures, and pictures that fail to load, keep the initials placeholder.
- **Downloads:** installing an HF LoRA saves its preview (and more pictures) to the Library, like Civitai downloads.
- Needs the new helper (restart it). Test: `node agent-server/test/hf-previews.mjs`.

## 1.7.36: ✎ Rename LoRAs in the LoRA tab

- **Rename button** in a LoRA's detail view (LoRA tab → tap a LoRA). It opens an inline box pre-filled with the current name (no need to type `.safetensors`), with Save name / Cancel. Enter saves, Escape cancels. No native pop-ups, so it works in no-storage Chrome.
- **The file is renamed on the PC**, in the same folder and with the same extension, so the new name shows in the LoRA tab, in ComfyUI's LoRA list, in `list_loras` and in `generate_image`. Sidecar files next to it (preview images, `.json` / `.txt` / `.civitai.info`) are renamed too.
- **Nothing is lost:** trigger words, categories, strengths, favorite, base model, Civitai info and preview images are stored by the file's SHA256 and stay with it. Stacks that use the LoRA, the LoRAs turned on for the next image, and LoRA nodes in the Advanced workflow that's currently loaded are pointed at the new name.
- **Checks:** empty names, `/ \ ..`, `< > : " | ? *`, names ending in a dot or space, Windows reserved names, and a name that's already taken in that folder are refused with a message in the box. Nothing is overwritten. Case-only renames work on Windows/macOS.
- Needs the new helper (restart it). Test: `node agent-server/test/lorarename.mjs`.

## 1.7.35: 🧰 Smoother AI image tools: `list_loras` and `generate_image`

- **`list_loras` can search and filter:** optional `query` (character, style, LoRA name or trigger word), `category`, `base`, `limit` and `offset`. It answers one line per character, with the exact name to use first, then the Civitai name, category, base model and whether it fits the current checkpoint, the saved strength when it isn't 1, and trigger words. Big libraries come 40 lines at a time (20 with a query) with a hint for the next page, so local models don't get a huge block. No match, an empty library, or a library that can't be read each get a clear message.
- **`generate_image` understands LoRA names that are slightly off:** different case, spaces, hyphens or underscores, a missing `.safetensors`, `<lora:name:0.8>` tags, the character name ("asuka"), a trigger word, or the Civitai model name. When several versions of one character match, it uses the one that fits the current checkpoint. Small typos are matched when only one LoRA is close. The result says what was matched (`Matched: "asuka" → asuka_xl`). A word that fits several unrelated LoRAs is not guessed.
- **Unknown LoRA errors help the model recover:** they suggest close names ("Did you mean: …?"), list what's available, and say to call `list_loras`. Nothing is generated, so the model can retry with the right name.
- **Base-model mismatch:** if a chosen LoRA was made for a different kind of checkpoint, the result says so.
- **Argument shapes from local models:** `loras` as a comma-separated string, a JSON string, one object, a `{name: strength}` map, or `<lora:…>` tags; strengths like `"0.7"`, `"80%"`, `name:0.7` or `name@0.7`; numbers sent as text (`"512"`, `"512px"`, `"2"`); `positive_prompt`, `aspect_ratio` (`16:9`, `9:16`), and `size: "832x1216"`.
- **Tool descriptions:** `generate_image` now tells the model to call `list_loras` for the exact LoRA name, and the strength default is documented. They stay short.
- Tests: `node agent-server/test/imgtools.mjs`.
- The helper and the site both changed, so restart the helper with the pinned command and refresh the page. If the helper isn't restarted, `list_loras` still works but ignores the new filters.

## 1.7.34: 🔧 Bug pass: vault lock privacy, SillyTavern image refresh, Advanced workflow fixes

- **Vault lock privacy (site):** locking the vault now immediately hides and clears running live previews (and stops new binary preview frames while locked), clears in-memory decrypted workflows on sealed rows, clears in-memory img2img start-image previews/blobs, and hides Simple-mode img2img previews in the composer strip and Settings panel.
- **SillyTavern vault image refresh (helper):** fixed a bug where toggling lock/unlock more than once on the same page produced broken image URLs (`&lmwv=…` without `?`) for protected SillyTavern images.
- **ComfyUI Advanced workflows (site):** clearing a text prompt (such as Negative prompt) in an Advanced workflow now actually sends an empty prompt instead of keeping the imported workflow's old text; switching, importing or clearing an Advanced workflow now clears stale protected start-image blobs; custom `image_upload` loaders from `object_info` now work in `applyFields` and `applyStrengths`; non-numeric values can no longer write `NaN` into numeric node inputs.
- **Helper packaging & tests:** added missing `undici` dependency to `agent-server/package.json` for standalone helper installs, and updated the stale `toolNames` assertion in `agent-server/test/aiimage.mjs` to include `list_loras`.
- The helper changed (SillyTavern vault script + `agent-server/package.json`), so restart the helper with the pinned command and refresh the page.

## 1.7.33: 🖼 ComfyUI Advanced img2img: empty Load Image and KSamplerAdvanced strength

- Fixed: a Load Image node exported with no image selected has empty inputs (no `image` entry), so 1.7.32 didn't recognise it and the Image to image section said the workflow had no image input. LoadImage, LoadImageMask and LoadImageOutput are now recognised by their type even with empty inputs, and the chosen start image is written into the node when the workflow is sent.
- If an image input has no image and no start image is picked, nothing is sent. The Advanced tab shows "Pick a start image…" instead of letting ComfyUI reject the prompt.
- KSamplerAdvanced has no denoise. When it takes its latent from the encoded start image, the Image to image section shows **Strength (how much to change)**. Strength s sets `start_at_step = round(steps × (1 − s))` on that sampler only and keeps `add_noise` enabled. Later samplers in a chain are left alone. The start step is kept below the step count, so with 1 step it stays 0 and the section says so. Until the slider is moved, the workflow's own start step is sent. Reuse settings restores the strength.
- The helper didn't change, so a page refresh is enough.

## 1.7.32: 🖼 ComfyUI Advanced: image to image

- img2img now works with imported (Advanced) workflows. Before, choosing a start image (Upload a start image, or ↺ / Send to img2img on a result) switched you back to Simple mode.
- The Advanced tab has an **Image to image** section. It finds the workflow's image inputs: LoadImage, LoadImageMask, LoadImageOutput and custom loaders whose image input is an upload list. Each one gets its own picker labelled with the node title. The chosen picture is uploaded to ComfyUI and its file name is set on that node.
- If the workflow has several image inputs, ↺ / Send to img2img asks in the page which input should get the picture (or all of them). You can also pick a default target.
- If the workflow has no image input, the section says so, and sending a start image shows a clear message instead of ignoring it. You stay in Advanced mode.
- The workflow's denoise gets a slider in that section: a literal denoise on a sampler, or an Int/Float node that feeds denoise. The existing controls still work as before.
- Each Advanced result saves which start image and denoise it used. **Reuse settings** restores them, unless the file is gone from ComfyUI's input folder, in which case it tells you.
- Protected (vault) mode: the start image stays in this tab, is uploaded fresh for each run with a random name, and is wiped by the helper afterwards. Its preview is kept in memory only.
- The helper didn't change, so a page refresh is enough.

## 1.7.31: 🔢 ComfyUI Advanced: controls for every Int and Float node

- Every integer primitive in an imported (API-format) workflow now gets its own number box, whatever it feeds: steps, width, height, batch size, a detailer's guide size and so on. Recognised nodes include Int, PrimitiveInt, Primitive integer, Seed (rgthree), CR Seed, CR Int, easy seed, easy int, JWInteger and INTConstant, also through a Reroute. Float primitives (PrimitiveFloat, Float, easy float, JWFloat, …) get a decimal box.
- One control per node. It is labelled with the node's title if it has one, otherwise from what it feeds, e.g. "Width (feeds EmptyLatentImage)", and small text lists the nodes it feeds. A primitive that feeds a seed keeps the seed control with Random/Fixed.
- Min/max/step come from the inputs it feeds (ComfyUI's object_info), using the tightest range across them. Values are written to the source node, so every linked node updates, and are rounded/clamped to that range before sending. The values used are saved with the image, and Reuse settings restores them when the same workflow is loaded.
- Literal steps/width/height controls stay as they were; linked sources get the new controls. Unknown or computed sources are left alone.
- With more than 4 of these controls they go in a collapsible **Workflow values** section (open state kept in memory only).
- Tests: `node agent-server/test/comfy-ints.mjs`.

## 1.7.30: 🧩 ComfyUI Advanced: waits for the whole workflow, and shared Int seeds

- **Preview before a detailer:** an Advanced workflow that shows a PreviewImage before a detailer (e.g. FaceDetailer) and saves the finished image afterwards no longer ends at the preview. A job is done only when ComfyUI says the whole prompt finished (`execution_success`, `executing` with `node: null`, or a history entry whose status is completed/success). `execution_error` and `execution_interrupted` are failures and show the reason. If a history entry shows up early with `completed: false`, the page and the helper vault keep waiting while the prompt is still in ComfyUI's queue.
- **Live preview:** images that arrive before the end (PreviewImage outputs) show on the job card as an in-progress preview, kept in memory only (a blob: URL), and the status keeps following later nodes ("Running FaceDetailer step 3/8").
- **Final image:** the result is the SaveImage-type output; if a workflow only has temp outputs, it is the image from the last output node that ran. With image protection on, the helper vaults the final image and removes the plain files as before.
- **Timeouts:** the AI image tool's wait restarts while ComfyUI is still running the prompt.
- **Shared seed:** when the samplers' `seed`/`noise_seed` is wired from a separate integer/seed node (Int, PrimitiveInt, Seed (rgthree), CR Seed, easy seed, JWInteger, …, also through a Reroute), Advanced shows one **Seed (shared by N samplers)** control bound to that node. Random each run and Fixed, Reuse settings and the saved seed all use that node, so every sampler gets the same seed. A linked source that isn't an editable integer node is left alone. UI-format workflow saves are still not accepted (use *Workflow → Export (API)*).
- Tests: `node agent-server/test/comfy-multiout.mjs` (mock two-stage workflow with an early partial history entry, vault + plain, shared Int seed).

## 1.7.29: 📱 Phones: Enter adds a new line instead of sending

On phones and tablets, pressing Enter in the message box (chat, agent and ComfyUI prompt, which share the same box) now adds a new line, and you tap the Send button to send. The keyboard shows a return key (`enterkeyhint="enter"`), the box still grows with each line, and the hint under the box says so. Desktop is unchanged: Enter sends, Shift+Enter adds a new line. Enter while an input method is composing a word (keyCode 229) never sends. Touch devices are detected from the pointer/hover media queries, the mobile flag and the user agent, with no storage. Single-line boxes (search, names) are unchanged.

## 1.7.28: 🔓 SillyTavern: vault unlock moved into User Settings

The floating **🔒 Vault locked · Unlock** pill that sat over SillyTavern (top-right on phones, bottom-left on desktop) is gone. Unlock and lock are now a normal inline **SillyTavern vault** section at the top of SillyTavern's **User Settings** drawer (the ⚙ user icon): a status line (Locked / Unlocked), the password field with the recovery-key and auto-lock options, an **Unlock vault** button, and a **Lock vault** button when unlocked. It unlocks only this browser, as before, and locking still turns protected images back into lock pictures. No native dialogs. Needs a helper restart.

## 1.7.27: 🔒 Vault: prompts and chat titles come back after unlocking

With *Hide prompts* on, ComfyUI chats are saved as "Private image" and AI image cards in chats keep no prompt, so the sidebar titles and those captions kept saying "Private image" / "🔒 Prompt hidden" even while the vault was unlocked. While this browser can see the vault, the sidebar now shows each chat's first prompt (decrypted in memory only; the saved title stays "Private image") and AI image cards show their prompt from the gallery row. Unlocking repaints every view without a reload. A lock or unlock done elsewhere (Lock everywhere, the helper's idle timeout, a restart) is picked up by re-reading the vault status every 20 s while the tab is visible and when you come back to it, and locking hides the prompts and titles again straight away. A prompt decryption that was still running when the vault locked is thrown away. Page only: refresh the page, no helper restart needed.

## 1.7.26: 👆 Taps, typing and tab switches no longer get "eaten" + Create LoRA status box

- **The cause:** the LoRA page (and Create LoRA), the ComfyUI chip strip and settings panel, and the SillyTavern pane rebuilt their whole HTML every time a poll answered (download ticks, GPU numbers about once a second, Create LoRA's live progress). A tap landing during a rebuild lost its button between finger-down and finger-up, so tabs, **Gather pictures** and Save sometimes did nothing. Changing a number field and then pressing Gather did the same (leaving the field repainted the page under the finger). Open "Search used" boxes closed, and phone keyboards could drop letters.
- **The fix:** a tiny `ui-guard.js` patches the page in place instead of rebuilding it: unchanged parts aren't touched, the field you're typing in is never touched, typed text and open boxes stay put. A repaint also waits while a finger or mouse button is down and runs right after the tap. Drop-downs that were still loading no longer come back blank.
- **Create LoRA status box:** one line pinned at the top says what the PC is doing: connecting / helper unreachable, ready (trainer installed or not), **Starting gather…** the moment you tap (before the PC answers), gathering (site pages, posts checked, pictures kept, waiting on a rate limit), ready to review, pre-train checks, training (step, %, time left, loss), installing or repairing the trainer or Python, done, or the exact reason it couldn't start. A second tap while it's starting is ignored with a note. Fresh errors aren't wiped by the next poll.
- Tested with `tests/e2e/input-guard.cjs desktop|mobile` (and `legacy` to show the old behavior). The permanent banned-tag list is unchanged.

## 1.7.25: 🎨 ComfyUI: Reuse settings no longer sends a prompt ComfyUI refuses

- **Fix:** Reuse settings copied the old image's checkpoint, sampler, scheduler, LoRAs, seed and start image straight back into the form, and nothing checked them again before sending (ComfyUI's lists are only re-read every 5 minutes). If a model, sampler or LoRA was gone, or a value was empty or text, ComfyUI answered "value not in list" and the prompt never ran.
- **Now:** Reuse cleans every value (numbers, seed, LoRA rows) and swaps anything this ComfyUI doesn't have for one it does, with a message saying exactly what changed ("Checkpoint "x" isn't installed in ComfyUI, using "y"", "LoRA "z" … was left out"). The same check runs right before every send. A start image that is no longer in ComfyUI's input folder is dropped with a message. An imported-workflow image goes back to Advanced only when that workflow is still loaded; otherwise its settings go into Simple.
- **Errors are shown:** any error while loading the settings or sending (including ComfyUI's node errors and a 30 s timeout) is shown as a message as well as on the card. A repeat of the exact same prompt + seed + settings is saved under its own file name so ComfyUI doesn't skip it, and a job that finishes with no image says why.
- Page-only change (refresh). The test mock ComfyUI now validates prompts like the real one (dropdown values, required inputs, number ranges, node_errors). Tests: `node agent-server/test/comfy-reuse.mjs`, `node tests/reuse-settings.test.mjs`.

## 1.7.24: 🖼 Create LoRA: add "too small" pictures in Review if you want them

Pictures that can't reach the chosen training size used to be skipped. Now the ones that are only a bit small are kept for you to decide:
- **Kept, but left out by default:** a picture whose shortest side is at least **256 px** but which is under the preferred size is downloaded, checked exactly like every other picture (the permanent banned list + your own banned tags, *Leave out tags*, no animations, duplicates), saved **encrypted** in the same dataset store, and marked small. It is **not** trained on unless you add it, and it doesn't count toward the number of pictures you asked for, so gathering still looks for full-size ones. At most min(100, count) small extras are kept per job, to save bandwidth.
- **Still skipped:** anything under 256 px on the shortest side. 256 px is the trainer's `--min_bucket_reso`; training runs with `--enable_bucket --bucket_no_upscale`, so a small picture is never upscaled, it just gets its own bucket (each side rounded down to a multiple of 64 px), which is always a valid bucket at 256 px or more.
- **Review:** a collapsible **Too small (N)** section under the main grid (its pictures only load once you open it). Each one shows its pixel size (e.g. 640×480) and an **Add to training / ✓ Added** button, plus **Add all** / **Remove all**. A few small pictures are fine; many low-res ones can soften detail. The header shows how many pictures **will be trained**.
- If a search finds only small pictures, the job stops in Review (it never auto-trains them). Pressing Train with fewer than 5 pictures included now shows the reason instead of doing nothing.
- Old jobs work as before. Tests: `node agent-server/test/loracreate.mjs`.

## 1.7.23: 🏷 Create LoRA: tag suggestions and different tags per site

e621 and Rule34 often tag the same character differently, so Create LoRA search now handles each site on its own terms:
- **Tag suggestions as you type** in *Tags to learn*, the per-site boxes and *Leave out tags*: each suggestion shows the post count on **e621** and on **R34** (or "not on R34"), its category, and the alias that matched. Arrow keys / Enter / Tab / Escape, or tap. The word at the caret is completed (a leading `-` or `~` is kept) with a space after it. The helper asks the sites (`GET /api/loras/create/autocomplete?q=…&site=e621|r34|both`, also at `/api/loras/tags/autocomplete`), waits 250 ms after typing, aborts stale requests, caches answers for 60 s, still answers from one site if the other is down, and **never suggests a tag on the locked banned list** (or your own banned tags, aliases included). Rule34's tag lookup works without the API key. Older helpers just show no suggestions.
- **Different tags per site:** with both sites ticked, open *Different tags per site* to give e621 and/or Rule34 their own tags. A filled-in box is searched on that site **instead of** the main tags; a blank one uses the main tags. *Leave out tags* applies to both; a `-tag` typed in a site box is left out on that site only.
- **Search operators:** `-tag` in any tag box now leaves the tag out (it used to be dropped silently); `~a ~b` means either one. It is sent as `~a ~b` to e621 and as `( a ~ b )` to Rule34 (a hand-typed `( a ~ b )` works too).
- **See what was searched:** every job has a *Search used* line with the exact query each site got (the banned tags are summed up as "+N banned tags left out").
- Old jobs and old pages (a `tags` string only) work as before. Tests: `node agent-server/test/loracreate.mjs`.

## 1.7.22: 🔢 Create LoRA says when the score filter is why you got few pictures

"Found 1 of 1000 pictures … Checked 2 posts" on a tag with 300+ posts was the **Score higher than** box, not a bug: e621 only has 2 `jett_fillmore` posts scoring above 900–1010 (top score 1447), so both sites ran out after 2 posts. The "found fewer than asked" note now says how many posts each site returned and that the score filter limited the search, and the form warns when the score is 300 or more. The number of pictures is the separate **count** box.

## 1.7.21: 🖼 Create LoRA waits for a busy picture server

A search that found hundreds of posts could still end with only one picture when the picture server (e621 / Rule34) answered "slow down" (HTTP 429), timed out or dropped the connection: every such picture was counted as lost on the first try. Now each picture is retried up to 4 times with a growing pause (Retry-After is honoured) and the pace slows for the rest of the job; after 6 failures in a row the helper waits 20 s and carries on, and gives up with the real reason after 4 such waits. A picture that can't be saved (e.g. antivirus holding the file) no longer stops the job. The job now shows WHY pictures failed, for example "156 failed (HTTP 429 ×150)", and the "found fewer than asked" note lists how many posts were checked and why downloads failed.

## 1.7.20: 🔎 Create LoRA gathering keeps searching

Gathering used to stop each site after 40 search pages, so a tag where many posts were banned, animated, excluded, duplicates or too small could end well short of the number asked for. Now each site keeps paging until the job has all the pictures asked for, or that site really runs out: it returns an empty page, reaches its last search page (e621 numbered pages end at 750; newest-first then continues with e621's `b<id>` cursor), answers that it can't go further, or returns only posts it already showed 3 pages in a row (random order). Pages that come back a little short, or whose posts were all skipped, never stop a site. If one site runs out, the other keeps going. While it searches, the job shows each site's page and how many posts were checked; if it ends short, it says why. The locked banned-tags check still runs on every post before it is kept or downloaded.

## 1.7.19: 🛠 "No module named 'torch'" when training

- **The pre-train check can no longer be skipped or swallowed.** 1.7.18 only checked a trainer it labelled "installed by the helper" and ran `train_network.py` for every other one. Now every trainer is checked with the exact python that will train. The helper's own trainer (recognised by its folder – any letter case or slash on Windows – not by a label) is repaired in place; any other trainer is never changed, but training does not start while its PyTorch is missing or broken: the message names the python and what the check found. A check that gives no answer at all (a crash importing PyTorch, a DLL error) counts as a broken PyTorch; a python that won't run at all says so (and offers "Install trainer"). There is no path from a failed check to a launch.
- **One environment for check, pip and training:** the venv's `Scripts` folder is first on `PATH`, `VIRTUAL_ENV` is set, and `PYTHONPATH` / `PYTHONHOME` from your shell (which can point a venv at another Python's packages) and user-site packages are ignored. The check runs as a file (`lmw-probe.py`), not as a long `-c "…"` argument that Windows quoting can mangle. A trainer folder you typed without a python now uses the `venv` beside it (kohya_ss layout) before whatever `python` is on PATH, and the Trainer box shows the python in use and the helper version.
- **Repair:** installs `torch==2.6.0+cu124` explicitly (so a CPU build with the same number isn't "already installed"), never writes a `torch==` constraint without a version, fails if PyTorch is still missing after pip, and shows pip's own last lines (plus a hint when Windows long paths are the cause).
- **Always visible:** the failure message ends with `[Python: <exact path>; pre-train check: …]`, the trainer log starts with the python path and what the check did, and after an import-style crash the check is run again with the same python and its findings are added.
- Tests: `node agent-server/test/trainerenv.mjs`, `node agent-server/test/loracreate.mjs`.

## 1.7.18: 🛠 Trainer crash: "Could not import module 'CLIPTextModel'"

- **Cause:** kohya sd-scripts' `requirements.txt` (since 0.12, Sept 2026) pins `diffusers[torch]==0.40.0`, which needs PyTorch ≥ 2.6. The installer put PyTorch 2.4.1 first, so `pip install -r requirements.txt` silently upgraded it to PyPI's newest (a CPU-only build on Windows) and left the CUDA torchvision 0.19.1 behind, which only works with torch 2.4.1. torchvision then fails with `operator torchvision::nms does not exist`, and `transformers` hides that behind "Could not import module 'CLIPTextModel'".
- **Install:** PyTorch 2.6.0 + torchvision 0.21.0 (CUDA 12.4; RTX 50 cards get PyTorch 2.8.0 + CUDA 12.8), then every later `pip` call gets `-c constraints.txt` (`torch==…`, `torchvision==…`) so pip can never swap PyTorch again. The last step imports everything the trainer needs and repairs it if that fails.
- **Existing installs repair themselves:** pressing Train first runs that import check (a few seconds; the page says "checking / repairing the trainer"). It never reinstalls what works: only torchvision is fixed when PyTorch is a good CUDA build ≥ 2.6 (a few MB), PyTorch itself is downloaded only if it is missing, CPU-only or older than 2.6 (the one unavoidable download, about 2.5 GB, because a CPU-only PyTorch can't train), and missing Python packages are installed with PyTorch pinned. The same thing is a **Repair trainer** button in Create LoRA → Trainer. A trainer you set up yourself (kohya_ss etc.) is never modified.
- **Errors you can read:** Python prints chained errors ("The above exception was the direct cause of the following exception"); the message now shows the root cause and the last error, and a **Show trainer log** button on the job shows the last 60 trainer lines (kept in memory only, fetched on demand).
- Tests: `node agent-server/test/trainerenv.mjs` and `node agent-server/test/loracreate.mjs` (fake venv python with pip that reproduces the bug).

## 1.7.17: 🧲 Create LoRA gathering and polling fixes

- **"The sites found no posts" for every tag:** e621 switched its API on 18 Nov 2026 to a new layout (a bare array of posts, `files{}` / `stats{}` instead of `file` / `score`, tags by category only with `mode=extended`). The helper read `{posts:[…]}`, so every e621 search looked empty. It now reads both layouts, asks for `mode=extended`, and treats an unknown layout as an error. Rule34 / e621 failures (bad key, 403 block page, 422 tag limit, 5xx, error strings) are shown per site instead of "no posts". e621 searches stay within its 40-tag limit (checked live), Rule34 within 20; a refused or empty long search is repeated once with the plain query (every banned tag is still checked on every post locally).
- **"The helper didn't answer within 40s for /api/loras/create/":** the status poll opened each job's key (a PowerShell DPAPI call on Windows) *inside* the request, again on every poll when it failed, and probed trainer folders (including `D:\`) synchronously. The key is now opened once in the background (shared, failures remembered for 30 s), the poll waits at most ~1.2 s for it (jobs show "Opening dataset…" or the reason), trainer detection is cached and refreshed without blocking, bursts of changes become one answer, and the page's long poll is 20 s with a 50 s limit. Tests: `node agent-server/test/loracreate.mjs`.

## 1.7.16: 🐍 Python missing or not on PATH: the helper offers to fix it

The kohya trainer needs a 64-bit **Python 3.10 or 3.11**. When you press **Install trainer**, the helper checks first (`agent-server/pysetup.js`). "Usable" means the right version, found through `where python`, and *not* the Windows Store `python.exe` shortcut (`...\WindowsApps\python.exe`).

- **Usable Python on PATH:** nothing is asked, the install continues with it.
- **Otherwise** the page shows an in-page question (no browser dialogs, works on a phone and with storage blocked; the helper keeps the question, so a reload shows it again): *"Yes, set it up for me"* or *"No, I'll do it myself"*. *No* shows short manual steps and stops cleanly. Nobody answering for 30 minutes counts as *No* (`LMW_PYSETUP_ASK_MS` shortens it for tests).
- **Yes, and a suitable Python is on the PC but not on PATH** (found through `py -0p`, the registry (HKCU, HKLM, WOW6432Node), `%LOCALAPPDATA%\Programs\Python\Python31x`, `C:\Python31x`, Program Files): its folder and its `Scripts` folder are added to your **user** Path (registry `HKCU\Environment`, no admin, no `setx` so nothing is cut at 1024 characters, REG_EXPAND_SZ kept, no duplicates, `WM_SETTINGCHANGE` broadcast). The previous value is saved next to the helper's config (`user-path-backup.txt`).
- **Yes, and there is none:** the official **Python 3.11.9** 64-bit installer is downloaded from python.org (about 25 MB, pinned URL, SHA-256 and MD5 and size all checked, with a progress bar and a Cancel button), run as `/quiet InstallAllUsers=0 PrependPath=1 Include_launcher=1 Include_test=0`, then the helper looks again and makes sure the Path is set. The PC is kept awake meanwhile.
- **Only 3.12 / 3.13 on PATH:** it says so and installs / finds 3.11 *beside* it. Your Python is never removed or reordered: 3.11 is **appended** to the user Path when a real Python is already on it (the installer is run with `PrependPath=0`), and **prepended** only when nothing real is on PATH (so it wins over the Store shortcut's folder).
- The helper always creates the trainer's venv with the **absolute path** of the chosen interpreter, so the PATH order doesn't matter for the install itself. Terminals that were already open need a restart to see the new Path.
- **Not Windows:** detect only, with manual steps (`apt` / `brew`).
- Tests: `node agent-server/test/pysetup.mjs` (mocked registry, `py` launcher, filesystem, downloader and installer) and `node tests/e2e/pysetup.cjs desktop|mobile|nostorage` (harness `tests/e2e/pysetup-harness/start.sh`, which runs the helper with `LMW_PYSETUP_SIM`, a pretend Windows read from a JSON file).

## 1.7.15: ⚡ Keep the PC awake while working

While the helper has real work (LoRA training or image gathering in Create LoRA, model / LoRA downloads, trainer and SillyTavern installs, ComfyUI prompts until they leave its queue, `generate_image`, chat replies and agent tasks through the helper, loading a model) Windows is told not to **sleep on idle**. About 2 minutes after the last job it lets go. Nothing is held while the helper is idle.

- **How:** one hidden PowerShell child (`-NoProfile -WindowStyle Hidden`) calls `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` and exits by itself when the helper's process is gone, so a crash or closing the helper can never leave the PC stuck awake. No admin rights, no `powercfg` changes. `ES_DISPLAY_REQUIRED` is **not** set: the screen can still turn off.
- **Setting:** Settings → *Keep PC awake while working* (on by default, saved in your account, sent to the helper). A small "⚡ Keeping PC awake: training a LoRA" pill shows while it is holding.
- **Status:** `GET /api/keepawake` (token needed) → `{ state: "awake" | "idle" | "off", enabled, reasons: [...], grace, error? }`; `POST /api/keepawake {enabled}` sets it. `off` also means "not Windows".
- **Check it on Windows:** while a job runs, in an **admin** terminal `powercfg /requests` should list `powershell.exe` under SYSTEM; when idle it does not.
- **Limits:** only idle sleep is blocked. Start → Sleep, closing a laptop lid, a power button set to sleep, or a low-battery sleep can still sleep the PC. Tests: `node agent-server/test/keepawake.mjs`, `node tests/e2e/keepawake.cjs desktop|mobile|nostorage` (`tests/e2e/keepawake-harness/start.sh`).

## 1.7.13: LoRA settings now match between the LoRA tab and ⚙ Settings

- **LoRA settings now match between the LoRA tab and ⚙ Settings (site v1.7.13; no helper restart needed, refresh the page)**: a LoRA's **model strength, CLIP strength, on/off and trigger words** were kept twice: once on the LoRA in the library (what the LoRA tab sheet edits, and what the agent's image tool uses when it picks a LoRA) and once as a row in ⚙ Settings → LoRAs (what the next image uses, saved with your account). The row was only a copy taken when you added the LoRA, so an edit on one side never reached the other. Now an edit on either side changes both, straight away: strength / CLIP in the sheet update the row already in Settings, a strength / CLIP edit in Settings is saved to the library LoRA (about half a second after you stop typing), switching a LoRA off in Settings shows it off in the LoRA tab (and "Use in the next image" turns the same row back on, never a second row), and removing a trigger chip under the prompt switches that word off in the LoRA's sheet (switching it on there brings the chip back). It is saved with your account prefs as before, so it survives a reload and works on the no-storage browser. Saved stacks and "reuse these settings" on a gallery image are snapshots on purpose: they put their own numbers into the rows when you use them. Test: `tests/e2e/lora-sync.cjs desktop|mobile|nostorage` (edits both ways and checks the ComfyUI request's `strength_model` / `strength_clip`).

## 1.7.12: Relevance in the LoRA browser's Sort

- **Relevance in the LoRA browser's Sort (site + helper v1.7.12)**: the Sort list has **Relevance** for Civitai and Hugging Face. Neither API has a "relevance" sort (Civitai answers 400 for `sort=Relevancy`; Hugging Face answers 400 for `sort=relevance`). So for Relevance the helper leaves `sort` (and Civitai's `period`) out: with search words, Civitai then returns its own ranking for the words (the same order as its `sort=Hot`), and Hugging Face its default ranking. Without search words it is Civitai's default order (Hot) / Hugging Face's default order (trending), and a note under the tools says so. The page never re-sorts Relevance results; Load more appends them below as before. A search with new words switches to Relevance unless the user picked a sort themselves; clearing the words goes back to the earlier sort. The sort (and whether the user picked it) is remembered per account.
