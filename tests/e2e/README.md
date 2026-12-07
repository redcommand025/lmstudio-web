# Browser e2e (puppeteer-core + Chrome)

Needs the test servers from the modes harness (site on :8096, mock LM Studio :1296, mock ComfyUI
`agent-server/test/mock-comfy.mjs 8189`, helper :8799 with token `modes-token`), a Supabase service key in
`/workspace/lmstudio-site-secrets/supabase.env`, and a 1536×1024 `big.png` next to the test (or `LMW_BIG_PNG`).

- `node tests/e2e/gallery-lightbox.cjs desktop|mobile` — lightbox ✕ ‹ › on a full-size image (mouse, tap,
  keys, swipe). Regression for big images covering the controls.
