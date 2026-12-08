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
