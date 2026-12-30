# Browser e2e (puppeteer-core + Chrome)

Needs the test servers from the modes harness (site on :8096, mock LM Studio :1296, mock ComfyUI
`agent-server/test/mock-comfy.mjs 8189`, helper :8799 with token `modes-token`), a Supabase service key in
`/workspace/lmstudio-site-secrets/supabase.env`, and a 1536×1024 `big.png` next to the test (or `LMW_BIG_PNG`).

- `node tests/e2e/gallery-lightbox.cjs desktop|mobile` — lightbox ✕ ‹ › on a full-size image (mouse, tap,
  keys, swipe). Regression for big images covering the controls.
- `node tests/e2e/gpu-memory.cjs desktop|mobile` — GPU tab with measured numbers. Start the helper with
  `LMW_GPUMEM_FIXTURE=tests/e2e/gpumem-win.json` (a Windows/WDDM nvidia-smi + PowerShell fixture).
- `node tests/e2e/expand-idea.cjs desktop|mobile|desktop nostorage` — ComfyUI ✨ Expand idea: think tags, Harmony, quotes/preamble, reasoning-only error + Retry, peg-native retry, Undo, Make room on, and the Connection-tab settings.
- `node tests/e2e/lora-library.cjs desktop|mobile|nostorage` — LoRA library: grid/list, sort, starter categories, base-model warnings, auto-filled trigger words, favorites, default strength, trigger chips in the prompt, stacks, Browse + install with a Civitai key, downloads, escaping, the generated workflow. Start fresh servers first with `/workspace/lmweb-lora-tests/start.sh` (adds a mock Civitai/HF on :8190, `agent-server/test/mock-civitai.mjs`).
- `node tests/e2e/gallery-zoom.cjs mobile|desktop` — zoom in the image viewer (gallery + in-chat lightbox): two-finger pinch
  around the pinch point (CDP touch, 1x–5x), double-tap/double-click 2.5x toggle, mouse wheel + Ctrl+wheel (trackpad pinch),
  one-finger/mouse pan while zoomed with edge clamping, swipe at 1x, reset on › / → / close / reopen. Uses the grid
  pattern `tests/e2e/zoom-grid.png`. Screenshot: `/workspace/screens-lmweb/gallery-zoom.png`.
- `node tests/e2e/ai-image.cjs desktop|mobile|nostorage` — the AI image tool (`generate_image`): inline preview, lightbox, gallery row,
  Regenerate, Open in ComfyUI mode, setting Off, older helper, in-tab run, agent mode, ComfyUI down, rig run with the browser closed.
  Servers: `tests/e2e/ai-image-harness/start.sh` (copy to /workspace/lmweb-ai-image-tests) (site :8396, fake LM Studio :1496 that calls the tool for "draw…", mock ComfyUI :8389,
  helper :8999); `mobile` saves `/workspace/screens-lmweb/ai-image-tool.png`. Needs `NODE_PATH` with puppeteer-core.
- `node tests/e2e/queue.cjs desktop|mobile|nostorage` — the message queue (“Waiting for helper…”): helper down → send → waiting rows + pill → edit/cancel → helper up → sent once each, in order, own client ids; reload while queued; send that dies on the way is taken back and re-sent once; helper `clientId` dedupe; agent mode and ComfyUI prompts. Start the servers with `/workspace/lmweb-queue-tests/start.sh` (site :8296, fake LM Studio :1396, mock ComfyUI :8289, helper :8899); the test runs its own switchable proxy on :8898. `mobile` also saves `/workspace/screens-lmweb/queue-waiting.png`.
- `node tests/e2e/sweep.cjs desktop|mobile-slow|nostorage|nostorage-mobile` — bug-pass sweep: signs in (Slow 3G throttling for
  `-slow`, localStorage/sessionStorage/indexedDB/caches throwing for `nostorage`), sends chats, switches chats, opens Settings,
  every mode, a ComfyUI prompt, the gallery + viewer, every LoRA page tab, an agent task and a reload; fails on any page error
  or native dialog. `node tests/e2e/bugpass.cjs desktop|nostorage-mobile` — switching chats while a reply streams (each reply
  lands in its own chat), delete chat and "Save as stack" through the on-page dialogs (no native confirm/prompt), stacks
  kept when two devices save one each, and sign-out → another account sees nothing of the first.
  Servers: `R=<repo> tests/e2e/bugpass-harness/start.sh` (site :8596, fake LM Studio :1590, mock ComfyUI :8589, mock
  Civitai/HF :8590, helper :8990, token `modes-token`).
- `node tests/e2e/server-loops.cjs desktop|mobile|nostorage` — helper 1.7.4 `serverLoops`: an agent task with 3 tool calls is
  2 page→helper requests on the rig path vs 7 for the in-tab loop (older helper), offline for 6 s mid-task (keeps going, reattaches with
  `after=N`, shows once), Continue on the rig (same message), reload mid-reply (thread from the account, reply once), no run-list
  polling while idle (pushed), no native dialogs. Servers: `R=<repo> tests/e2e/server-loops-harness/start.sh` (site :8796, fake LM
  :1891 — the bug-pass fake, `tools=N` makes N tool calls — mock ComfyUI :8789, helper :9190). Helper side:
  `node agent-server/test/serverloops.mjs`.
- Ports: every suite takes `SITE`, `HELPER`, `COMFY` (mock ComfyUI) and `LM` (fake LM Studio) from the environment, so
  harnesses for different suites can run side by side.
- `node tests/e2e/low-data.cjs mobile|desktop|nostorage` — Low data (Settings → Slow connection → Data saver): gallery,
  viewer and chat images wait for a tap on Load (zero image requests before, exactly one after one tap; Load all; reload
  resets), locked vault images show the lock and never a Load shortcut; with Data saver off images load as the helper's
  downscaled preview (768 px), and the viewer's "Full image" button fetches the original once. Put the 1536×1024 grid in
  the mock ComfyUI output with `COMFY_DIR=<mock dir>`. Screenshots: `/workspace/screens-lmweb/low-data-*.png`.
- `node agent-server/test/previews.mjs` — helper 1.7.1 previews: `/api/comfyui/preview?w=` JPEG downscale (768 px, clamped
  256–1024), disk cache while protection is off and cleared when the vault is on, vault `?w=` → 423 when locked, never
  written to disk; `/health` has `previews: true`.
- `node tests/e2e/lora-loadmore.cjs mobile|desktop|nostorage [before|after]` — LoRA Browse Load more: 5 pages of 8 cards (mock search `loadmore`, page 3 has bigger numbers than the end of page 1); sampled every 40 ms while each page arrives and its (late, tall/wide/square) pictures load: no already-shown card moves, the scroll offset never changes, a double tap sends one request, no duplicates, the end note, a failed page keeps the list; pictures use `object-fit: contain` in same-size boxes (Browse, ⓘ, Library) and the ⓘ picture sits inside its box. Same servers as lora-download. Screenshots `/workspace/screens-lmweb/lora-loadmore-<tag>-*.png`, `lora-uncropped-<tag>-*.png`.
- `node tests/e2e/lora-bugpass.cjs mobile|desktop|nostorage` — LoRA bug pass (Data saver on): Load more keeps new cards waiting for a tap, one tap = one 450 px request, the ⓘ picture waits too, "Full image" asks for `original=true` once, Load more behind ⓘ keeps ⓘ on its card, Escape, a new search closes a stale ⓘ, Hugging Face drops "Highest rated", no sideways overflow on any LoRA tab at 390/320 px (1280/820 on desktop). Same servers as lora-download.
- `node tests/e2e/lora-browse-sort.cjs mobile|desktop` — LoRA Browse sorting: each sort (Most downloaded, Most liked, Newest, Highest rated) sends the right Civitai `sort` + `period=AllTime` (HF: `downloads`/`likes`/`lastModified`), cards in that order although the mock returns them unsorted, Load more keeps the order (cursor / HF Link cursor), base-model filter passed, a slow older answer can't overwrite a newer sort, the chosen sort survives a reload. Same servers as lora-download; the mock serves its sort-test models only for the search `sorttest`.
- `node tests/e2e/lora-sync.cjs desktop|mobile|nostorage` — LoRA settings match between the LoRA tab sheet and ⚙ Settings → LoRAs: strength / CLIP, on/off and trigger words edited in each place show in the other, are saved (account prefs + library on the helper), survive a reload, and reach the ComfyUI request (`strength_model` / `strength_clip`). Restart the harness between modes (it edits the helper's library). Servers: `bugpass-harness/start.sh` with its ports changed to a free set, see the header of the test.
- `node tests/e2e/lora-download.cjs mobile|desktop|nostorage` — helper 1.7.5 `loraDownloads`: pressing Download on a Browse card sends exactly ONE request (`POST /api/loras/get`), nothing else from the page while it runs (no polling, list or object_info reload), zero file bytes through the page, progress pushed on the card, reload mid-download → small downloads chip → Downloads tab, inline Cancel (no dialogs), press while the helper is unreachable is held and sent once, Civitai key needed → plain message + link to the setting → Retry works. Servers: `H=/workspace/lmweb-dl-tests R=<repo> tests/e2e/lora-download-harness/start.sh` (site :9696, fake LM :9692, mock ComfyUI :9689, mock Civitai :9690, helper :9691). Needs `NODE_PATH` with puppeteer-core. Screenshots: `/workspace/screens-lmweb/lora-download-*.png`. Helper side: `node agent-server/test/loradownload.mjs` (mock Civitai that serves slowly and fails mid-way). `nostorage` skips the reload step (no saved sign-in there).
- `node tests/e2e/lora-lowdata.cjs mobile|desktop` — LoRA page: downscaled previews by default (library `?w=450` from the helper,
  Civitai CDN `/width=450/`), Low data Load placeholders + "Load all (n)" in Library and Browse, zero LoRA image requests before a
  tap, one preview request after one tap, typed search kept and no refetch across redraws, info view "Full image" → one request
  for the stored original, locked vault shows the lock and no Load. Servers: site :9396, helper :9491 with a loras dir and mock
  Civitai :9490 (`LMW_CIVITAI_BASE`, `LMW_LORA_TEST_HOSTS`). Screenshots: `/workspace/screens-lmweb/lora-lowdata-*.png`.
- `node tests/e2e/keepawake.cjs desktop|mobile|nostorage` — "Keep PC awake while working" (1.7.15): Settings checkbox on by default, a slow ComfyUI prompt makes the helper hold (one fake PowerShell, pill "Keeping PC awake: generating an image"), released after the prompt + grace, off is saved to the account and sent to the helper (no new PowerShell, no pill), on again holds. Servers: `R=<repo> tests/e2e/keepawake-harness/start.sh` (site :10196, helper :10191 pretending to be Windows with `agent-server/test/fake-powershell.mjs`, mock ComfyUI :10189, fake LM :10192). Helper side: `node agent-server/test/keepawake.mjs`.
- `node tests/e2e/pysetup.cjs desktop|mobile|nostorage` — Python missing / not on PATH during the trainer install (1.7.16). Run `R=<repo> H=/workspace/lmweb-pysetup-tests tests/e2e/pysetup-harness/start.sh` first (site :10296, helper :10291 with a pretend Windows from `$H/sim.json`, pip/git only printed); restart it before each mode. Covers the in-page question (buttons on screen, survives a reload, no native dialogs), No → manual steps, 3.12 on PATH → download + install with the 3.11 appended, 3.11 off PATH → Path only, Cancel during the download, Linux → manual steps.
- `node tests/e2e/sidebar-composer.cjs [before|after]` — sidebar settings and account controls are visible, topmost, and clickable at 390×844, 360×640, 820×1180, and 1366×860 in Chat, Agent, Image, Video, and Music; includes composer overlays, keyboard, Gallery, and Settings panels. Optional `ONLY_VIEW=390x844`, `ONLY_MODE=chat`, `SHOT_DIR`.
