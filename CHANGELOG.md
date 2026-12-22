# Changelog

All notable changes to [LM Studio Web](README.md). Newest first.

Entries from 1.6.1 to 1.7.42 are the detailed release notes that used to live in the README, kept word for word. Earlier versions had no separate release notes: the next part keeps the feature descriptions the old README carried for them (also word for word), and the last part lists every commit from the git history.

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

## 1.7.11: ✨ Expand idea "Assignment to constant variable"

- **✨ Expand idea "Assignment to constant variable" (site v1.7.11; no helper restart needed, refresh the page)**: helper 1.7.8 added a retry-without-`reasoning_effort` fallback that reassigned `const body`, so every ✨ Expand idea failed with *Prompt helper: Assignment to constant variable.* before the answer was read. The same mistake was in the in-tab chat/agent `streamChat`, where it only fired when LM Studio refused `reasoning_effort` in the reply stream. Both are now `let`. Test: `tests/const-assign.test.mjs` (lints every site and helper script for assignments to `const`), plus the e2e `tests/e2e/expand-idea.cjs`.

## 1.7.10: ComfyUI started only once

- **ComfyUI started only once (site + helper v1.7.10; restart the helper)**: before, several Start requests that arrived while ComfyUI was still booting (a double tap, a retry on a slow connection, another tab or device, Start plus an image that auto-starts it) could each launch their own ComfyUI, and a helper restart while ComfyUI was booting launched another. Now all start paths (the ▶ Start button, auto-start on generate / Load, the AI image tool, start with the helper) share one in-flight start. The helper writes the pid of the ComfyUI it started to `~/.lmstudio-agent/comfyui-proc.json`, so a restarted helper picks that ComfyUI up again (and can stop it) instead of starting a new one. Before starting, it also checks whether something is already listening on ComfyUI's port or a ComfyUI process (`python … ComfyUI/main.py`, `ComfyUI.exe`) is already running but not answering yet; if so it doesn't start another and says so. On the page, ▶ Start ignores a second tap and reads **Starting…** while ComfyUI boots. Stop and the stop-everything button close the whole ComfyUI process tree, including a ComfyUI that is still booting or was started by hand.

## 1.7.9: LoRA bug pass

- **LoRA bug pass (site v1.7.9; no helper restart needed, refresh the page)**:
  - *Load more no longer makes the feed jump.* The cause was that every Load more re-drew the whole page twice (cancelling a touch scroll that was still gliding) and then re-sorted everything loaded, so a new page with bigger numbers pushed the cards you were reading around. Now the new page is sorted by itself and appended below; the cards already shown are not touched (same DOM, same place, same scroll offset), the button is swapped in place, a second tap while a page is on its way is ignored, and the end shows "That's everything for this search." A failed Load more keeps the cards and shows a message (before, it replaced the whole list with the error).
  - *Pictures are never cropped.* Browse and Library thumbnails, and the ⓘ view, show the whole picture (`object-fit: contain`) in a box that keeps its size (Browse 4:5, Library 1:1, ⓘ 3:4), so nothing shifts when the picture arrives. The ⓘ picture was also cut off at the bottom (its image was taller than its box).
  - Also fixed: ⓘ "Full image" on a Browse result asked for the same 450 px picture (it now asks the Civitai CDN for the original); a video is no longer a picture in ⓘ; a new search closes an ⓘ that pointed into the old list; Hugging Face no longer inherits "Highest rated" (it has none) from Civitai or from a saved choice; opening Browse started the first search twice.
  - Tests: `lora-loadmore.cjs` (Load more positions/scroll, double tap, end, failed page, uncropped pictures) and `lora-bugpass.cjs` (Low data + Load more, ⓘ, Full image, Hugging Face sort, no sideways overflow at 390/320 px).

## 1.7.8: Expand idea / Effort "Off" fix

- **Expand idea / Effort "Off" fix (site + helper v1.7.8)**: newer LM Studio builds reject `reasoning_effort: "off"` (*Invalid 'reasoning_effort' value: 'off'. Supported values: none, minimal, low, medium, high, xhigh*). One shared mapper (`agent-server/effort.js`) now turns off/false/disabled into `none`, keeps valid values and drops others (e.g. `on`). The Effort picker still says "Off". The helper's `/lmstudio` proxy rewrites it too, so an old cached site is fixed by restarting the helper. If LM Studio still refuses `reasoning_effort`, the request is retried once without it.

## 1.7.7

### Several versions of one LoRA

- **Several versions of one LoRA (site + helper v1.7.7)**: in Browse (Civitai and Hugging Face) and in the ⓘ info view, a model with more than one version lists them, each with its own **Download** button that uses the same one-request flow. Downloaded versions show **Downloaded ✓** and the others stay downloadable. Each version gets its own file name (a `_v<version>` suffix if two names collide) and its own library entry. A second press on a version that is already downloaded is deduped. Hugging Face repos with several files get a **Show all files ▾** link (one request, only when tapped). The AI image tool still uses only one LoRA per character: it groups versions of the same model.

### Browse sorting fixed

- **Browse sorting fixed (site + helper v1.7.7)**: the sort choice is now sent to Civitai as `Most Downloaded`, `Most Liked`, `Newest` or `Highest Rated` with `period=AllTime`, and each page is then put in that order by the number on the card (downloads, likes ♥, date), so a page that Civitai returns out of order still reads top-to-bottom. (From v1.7.9 a Load more page is sorted by itself and appended; the cards already shown never move.) Ties keep the site's order, repeats are dropped. The sort, source, base model and NSFW choices are remembered per account, so a reload keeps them. An older, slower search answer can no longer overwrite a newer sort. Hugging Face Load more now follows Hugging Face's own next-page cursor (it used a page number Hugging Face ignores, so it repeated the first page). Cards show both ♥ likes and ★ rating.

## 1.7.5: One-press LoRA downloads

- **One-press LoRA downloads (site + helper v1.7.5, `/health` → `loraDownloads: true`)**: pressing **Install** sends ONE request (`POST /api/loras/get`). The rig then does everything: picks the version that fits your checkpoint's base model (or the newest), downloads straight from Civitai or Hugging Face with your saved key (resumes with Range and retries with back-off if the network drops, 2 at a time), checks the size and SHA256, files it in the loras folder, fetches the trigger words, base model, tags and preview, adds it to the category you have open, and refreshes the LoRA list that the image tool uses (so the one-per-character rule sees it at once). No file bytes or metadata go through your phone, and it keeps going if the phone disconnects or the tab closes. Progress is pushed on the existing `/api/runs/watch` stream (small events, at most one a second per download); the card shows a bar and an inline **Cancel**, and a small ⬇ chip appears after a reload (tap it for the Downloads tab). A second press, or the same file again, doesn't download twice (it matches the press, the Civitai version or the file hash). If the helper can't be reached the press is held in the offline queue and sent once when it's back. Plain messages for a full disk, a folder that can't be written, and a Civitai/Hugging Face key that's needed (with a link to the setting). Only the LoRA name and status are logged. Older helpers keep the old browser-driven flow.

## 1.6.4: ⏳ Waiting for the helper: the message queue

If your rig can't be reached when you press send (helper offline, tunnel down, no signal), or the send dies on the way, the message is **kept** instead of failing: it appears in the chat right away, dimmed, marked **⏳ Waiting for helper…**, with **Edit** and **Cancel**, and a small pill above the box counts what is waiting. When the helper answers again it is sent automatically, **in order, one at a time per chat** (the next one goes after the previous reply or task has finished), and the row turns into a normal message.

- **Detecting “back”**: a short `/health` check at send time; then retries with backoff (2 s → 30 s, slower on Data saver, once a minute when the tab is hidden), plus an immediate try on the browser's `online` event, when the tab becomes visible again, and whenever any other helper call (the regular run poll) gets an answer.
- **Never sent twice**: each message has a client id, sent as `clientId` with the rig run; helper **1.6.4** answers a repeat of the same id with the run it already started (`deduped: true`). The site works with an older helper too (it just doesn't have that extra guard). If a send failed *after* the site had saved the message, that saved copy is removed before the real send (the id is kept with the queued message if it can't be removed right then).
- **Kept across reloads** per account in browser storage (`lmw-outbox:<user id>`, dropped after 3 days); on a device with no storage it lives in memory only and is lost when the tab closes. The waiting message comes back into its chat when you open it.
- **Covered**: chat (including a chat that isn't open when the helper returns), agent mode (the task starts on the rig as usual), and ComfyUI prompts (sent with the settings in use when the helper is back; they go out when that ComfyUI chat is open). Not covered: SillyTavern (it runs in its own page), and an agent task whose helper drops *after* it was sent (that still shows the error row with Retry).
- Test: `node tests/e2e/queue.cjs desktop|mobile|nostorage` (see tests/e2e/README.md).

## 1.6.3: Smaller LoRA list

- **Smaller LoRA list (site + helper v1.6.3)**: the real cause of the “empty answer (HTTP 200)” message on a 1.6.2 helper was a slow connection, not a helper error. Since 1.6.1 every LoRA in the list carried its full training-tag list and description. With 250 LoRAs that made a 6.2 MB answer. On a slow link (40 KB/s) the download took about 2½ minutes, the page's fixed 30 s timer gave up while the body was still arriving, and that abort was reported as “empty”. Now the list leaves out descriptions, full tag lists and training tags (6.2 MB → 280 KB), and the helper compresses JSON (→ 37 KB with gzip/brotli), so the same link takes about 1 s. The ⓘ popover and detail sheet load the full info from `GET /api/loras/item/<id>` when opened, with a loading line. The page's timer now resets whenever bytes arrive, and it tells apart “too slow”, “connection dropped”, “isn't valid JSON” and a truly empty answer, with the byte count. The helper prints its version (and commit when run from a clone) at startup, in `/health` and in `/api/loras`, logs each `/api/loras` response size with `LMW_DEBUG=1`, and warns above 2 MB. The LoRA page shows a notice when the helper is older than 1.6.3.

## 1.6.2: “Cannot read properties of null (reading 'jobs')” fix

- **“Cannot read properties of null (reading 'jobs')” fix (site + helper v1.6.2)**: the helper used to write `200 OK` before turning its answer into JSON. If that step failed, the browser got a 200 with an empty body, and every LoRA view showed this error. Now the helper builds the JSON first, so a failure comes back as a 500 JSON error, and it prints the real error in its window (`[helper] couldn't encode…` / `[loras] … failed`). Its LoRA answers are always a JSON object with `jobs`/`items` as lists. The site update works even before the helper is restarted: an empty, `null` or non-JSON answer now shows a clear message saying what came back instead of crashing.

## 1.6.1: ⓘ info

- **ⓘ info (helper v1.6.1+)** on every library card (grid and list), on Browse results and on each LoRA row in ⚙ Settings. It opens a popover (a bottom sheet on phones; closed with ✕, Esc or a tap outside) with the **author** (Civitai creator with a link to their profile, the Hugging Face repo owner, or `modelspec.author` from the file), **preview images** with ‹ › when there are several (up to 6, kept on the rig like the other previews, a 🔒 note while the vault is locked), the **description** (Civitai's HTML turned into safe text, links kept only when they're http/https; *Show more* for long ones), model and version names, base model, trigger words and the source page. **Tags** lists all Civitai model tags (or Hugging Face repo tags). **Training tags** is a collapsible list of every tag in the file's training captions (`ss_tag_frequency`, merged across datasets, with counts) with a filter; tap one to add it to the LoRA's trigger words, or ＋P to add it to your prompt. LoRAs that aren't online can get your own author and description with ✎ Edit, and *Look up again* retries Civitai. Author, description, tags and the preview list are saved in `loras.json`; entries from 1.6.0 are filled in on the next scan by re-reading the file header and asking Civitai by the saved hash (files aren't hashed again).

---

## Earlier versions: feature notes from the old README

These sections describe features added before 1.6.1 (helper 1.1 to 1.6.x). They are copied from the old README as they were.

### Overview and architecture (old README intro)

A clean, dark, ChatGPT-style web app for chatting with the models running on **your own LM Studio rig** — from any browser, with accounts and synced chat history.

**Live site:** https://redcommand025.github.io/lmstudio-web/

- 🔐 Accounts (email + password, or **Continue with Google**) via **Supabase Auth**
- 💬 Chats and messages saved per user in **Supabase Postgres** with Row Level Security (users only ever see their own data)
- ⚡ Streaming replies from LM Studio's OpenAI-compatible `/v1/chat/completions`
- 🧠 Model picker: lists every model on the rig, shows **loaded / not loaded**, and can **load**, **switch**, and **unload** models
- 🗂 Sidebar with history, search, new chat, rename and delete
- 🧩 Shows "thinking" from reasoning models in a collapsible block
- 📊 A thin context bar next to the model name: "1,234 tokens out of 32,768 tokens used" (exact `usage` from LM Studio, estimated until the first reply)
- ⚡ **Agent mode** (Cline-style): the AI can read/edit files, run terminal commands, fetch the web, drive a headless browser and use **any MCP server** on your rig, with per-action approval, Plan/Act modes and saved task history
- 🎛 **Mode menu**: Chat · Agent · **SillyTavern** (the real app, run by the helper) · **ComfyUI** (image generation) — one button in the header
- Pure static site (HTML/CSS/JS) hosted on GitHub Pages — no build step

```
Browser (GitHub Pages) ──► Supabase (auth + chat history)
        │
        └──────────────► one https URL ──► rig helper :8765 ──► files / terminal / MCP
                                              └── /lmstudio ──► LM Studio :1234
```

Paste **one** public URL (the rig helper's) into Settings. Chat, the model list, the token bar, and agent tools all use that address. The browser talks to your rig directly; chat content does not pass through any third-party server other than your tunnel provider.

### Agent mode, Skills, MCP servers and approvals

Agent mode lets the model **do things on your rig**: list/read/write/edit files (with a diff preview), search code, run terminal commands (live output, timeout, stop), fetch web pages, drive a headless browser, and call tools from **any MCP server** (GitHub, databases, Playwright, filesystem, memory, and so on). Every action shows up as a card you can **Approve** or **Reject**.

It has two parts:

1. **The rig helper** (`agent-server/`), a small Node.js program that runs on your rig, executes the tools, and connects to MCP servers.
2. **The site**: switch to **⚡ Agent** at the top, describe a task, and approve the agent's steps.

```
Browser ──► https tunnel ──► rig helper :8765 ──► files / terminal / browser / MCP servers
                                   └── /lmstudio ──► LM Studio :1234   (one public URL covers chat too)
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
Point a tunnel at port **8765** (see section 3). Tailscale Funnel is the recommended permanent option:

```bash
tailscale funnel --bg 8765
```

`cloudflared tunnel --url http://localhost:8765` also works if you don't mind the URL changing each run.

The helper forwards LM Studio at `/lmstudio`, so this one address is all the site needs. If LM Studio has "Require Authentication" on, start the helper with `--lmstudio-token <token>`.

### 4. Connect the site
Open **Settings**, paste the helper's public URL into **Rig address** and the helper's access token, then **Test connection** → **Save**. That single address drives chat, the model list, the token bar, and agent tools. Agent settings → Connection just shows the address already in use (and can re-test the helper). The top bar shows "Helper + LM Studio" when both are up, and "Helper · N tools" in agent mode.

### 5. Use it
- Switch to **⚡ Agent**, then pick **Plan** (read-only: explore and propose a plan) or **Act** (do it) next to the message box.
- Each tool call appears as a card: file edits show a **diff before you approve**, commands stream their output, browser actions show a screenshot.
- **Stop** (■) halts the model and kills a running command. **Resume** continues.
- Tasks are saved to your account like chats (sidebar, in Agent mode).
- The agent follows `.clinerules`, `AGENTS.md` or `CLAUDE.md` found in the workspace folder, plus your own **Custom instructions** (Agent settings → Instructions).

### Skills
Agent settings → **Skills**. Skills are short guides (for example, how to write Twine / SugarCube 2 stories and compile them with Tweego, or how Degrees of Lewdity is laid out and built) that get added to the agent's instructions.

- **Off / Auto / On** is the default for every new task. **Auto** turns a skill on when your message or the workspace looks like a match (Twine, SugarCube, Tweego, `.twee` / `.tw` files, or a `StoryData` passage; for DoL: "Degrees of Lewdity", "DoL", "Vrelnir", or a tree with `compile.sh`/`compile.bat` and a `game/` folder).
- When the DoL skill turns on, the Twine skill is included too unless you set Twine to Off.
- **This task** (while you're in Agent mode) overrides the default for the current task only.
- The token cost next to each skill is an estimate of how much context it uses when it's on — useful for smaller local models.
- **Add a custom skill** to paste your own guide; it's saved in your account.

Built-in skills live in the `skills/` folder of this repo. Adding one is a markdown file plus an entry in `skills-catalog.js`.

To compile Twine stories the **Tweego** binary must be installed on the rig and on the `PATH`. Official DoL already bundles Tweego under `devTools/tweego/` and should be built with `./compile.sh` or `compile.bat`, not a bare `tweego` command. After updating the helper to v1.1.2, restart it so Auto can recognise a DoL workspace (and `.twee` files).

### Approvals
In Agent settings → **Approvals** you can auto-approve read-only tools (on by default), file edits, commands, browser actions, MCP tools, or everything. The **Tools** tab has a per-tool on/off switch and "always allow" toggle. **Commands that look dangerous** (`rm -rf`, `sudo`, `format`, `dd`, `git push --force`, piping curl into a shell, …) **always ask**, even in auto-approve-all mode. *Max steps* limits how many model turns a run can take before it pauses.

### Prompts keep running when you close the page (helper v1.2.0+)
With helper **v1.2.0 or newer**, chat replies and agent tasks run **on the rig**, not in your browser tab. You can close the tab, lose Wi-Fi or let your phone sleep, and the prompt keeps going.
- **While it runs:** a persistent progress bar sits above the composer (Chat and Agent). See *Run progress bar* below.
- **Coming back:** the finished reply is already in the chat. The sidebar shows a **blue dot** for "finished, not seen yet", a **green** pulsing dot while it is still running, an **amber** dot when an agent task is waiting for your approval, and a **red** dot for an error. These marks sync through Supabase, so another device or browser shows them too. A chat that is still running re-attaches live when you open it, and the Stop button works.
- **Approvals wait for you.** If an agent task needs approval while you're away, it pauses on the rig (amber dot) until you open it and click Approve or Reject. Your auto-approve rules still apply on the rig, and dangerous commands always ask.
- **Saving:** the helper saves results to your history as **you**, using the short-lived login token the page gives it. It never gets your password or refresh token. If that token expires during a very long absence, the result waits in `~/.lmstudio-agent/runs/` and the page saves it the next time you open the site.
- **Long prompts:** helper v1.2.1+ no longer times out a reply that thinks or stays quiet for more than 5 minutes (that was a default Node limit). If you're away long enough that your login expires, the helper refreshes it and saves the result; reopen the site to sync. A dropped connection shows **Reconnecting…** and retries until the run finishes — it is not marked as failed.
- **Limits:** the rig PC must stay **on and awake**, with the helper and tunnel running. Up to 4 prompts run at once. If the helper is restarted or the PC sleeps mid-run, the partial reply is kept and marked *Interrupted* (agent tasks get a **Resume** button). Finished runs are kept on the rig for 7 days.
- With an older helper, or with LM Studio connected directly (no helper), replies run in the tab as before. Closing the tab stops them, and the browser asks before you leave.

### Model load options and the Effort button (helper v1.2.2+)
- **Load dialog:** *Load…* (or picking a model that isn't loaded) opens a dialog with the settings LM Studio's REST API actually accepts for `POST /api/v1/models/load`: **context length** (slider capped at the model's max), **evaluation batch size**, **flash attention**, **offload KV cache to GPU**, and **number of experts** (MoE models only). Loaded models get **Reload…** (unload, then load with the new settings; if the new settings fail, the previous ones are put back). Context length can go past a memory estimate (you'll see a warning that LM Studio may think it won't fit) and can be typed past the model's trained max (with a quality warning). Last-used settings are remembered per model (Supabase `user_settings.model_load_prefs`), *Reset to defaults* clears them, and errors such as out-of-memory are explained in the dialog. If LM Studio's memory guardrail blocks a load, a **Load anyway** panel explains that the REST API and `lms load` have no override, and walks through setting **Model loading guardrails** to Off or Relaxed in the LM Studio app, then **Retry**. That choice is remembered per model. Helper 1.2.2 does the unload + load itself, so slow loads survive a flaky tunnel; older helpers (or a direct LM Studio URL) fall back to doing it from the page.
- **Not available:** GPU offload layers, KV cache quantization, CPU threads, RoPE base/scale, mmap, keep-in-memory, seed and idle TTL. LM Studio's API doesn't accept them for loading, so they aren't shown; set them in the LM Studio app. LM Studio's API also gives no memory estimate, so the dialog shows the model's file size instead.
- **Effort button** (next to the model picker, chat and agent mode): shows only what the loaded model supports, worked out from LM Studio's model info (`capabilities.reasoning.allowed_options`) with a name-based fallback. *Reasoning-effort models* (gpt-oss): Low / Normal / High / Max → `reasoning_effort` low / medium / high / high + no output cap. *Hybrid models* (Qwen3, …): Off / Low / Normal / High / Max → Off turns thinking off (`reasoning_effort: off` and the `/no_think` switch for Qwen3); the others are output-token budgets (2,048 / default / 16,384 / uncapped). *Always-thinking models* (DeepSeek-R1, QwQ): the same budgets, no Off. Other models: the button is disabled with a tooltip. Hover a level for exactly what it sends. Switching models re-evaluates the button and maps the saved level to the nearest valid one. Saved per conversation (`conversations.effort`), with a "make default" option; rig-side runs carry it, and the Thinking stage text shows it (e.g. `Thinking (High)… 8s`).
- Run `supabase/schema.sql` again once (adds `model_load_prefs`, `default_effort`, `effort`). Restart the helper to get 1.2.2.

After updating, **restart the helper** (`Ctrl+C`, then run the `npx` command again) to get v1.2.2 (or newer). Settings → Test connection shows the version.

### Connecting MCP servers (external tools)
Agent settings → **MCP servers** → **Add a tool**. Search or pick a category, click a tool, follow the numbered steps (they link straight to the page where you create the token or credentials), click **Test** to check it works, then **Add & connect**. Each connected server shows its status and tool count, an on/off switch, **Reconnect**, **Sign in / Sign out** for OAuth servers, and **Tools…** to switch off individual tools.

🔒 **Where secrets go:** tokens and keys you type are sent once to your helper and saved only on the rig in `~/.lmstudio-agent/config.json` (mode 600). OAuth logins are saved in `~/.lmstudio-agent/oauth/`. The helper never sends them back: the site only ever sees `••••••••`. Nothing secret is stored in your account (Supabase) or in the browser. Restart the helper after updating it (`npx github:redcommand025/lmstudio-web`) to get this.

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

Launchers: `npx` presets need [Node.js](https://nodejs.org), `uvx` presets need [uv](https://docs.astral.sh/uv/getting-started/installation/), the Docker preset needs Docker. The Connection tab shows which ones the helper found.

#### GitHub
1. Create a [fine-grained token](https://github.com/settings/personal-access-tokens/new). Repository access: all, or only the repos you choose. Permissions: Contents, Issues, Pull requests (and Actions if you want them). Pick *Read-only* or *Read and write*.
2. MCP servers → **GitHub** → paste the token → choose *Read-only* or *Read & write*, and *Default* or *Everything* → **Test** → **Add & connect**.
This uses GitHub's official hosted server `https://api.githubcopilot.com/mcp/`, so there's nothing to install.

#### Gmail / Calendar / Drive (Google Workspace)
1. [Create a Google Cloud project](https://console.cloud.google.com/projectcreate) (free).
2. Enable the APIs: [Gmail](https://console.cloud.google.com/apis/library/gmail.googleapis.com), [Calendar](https://console.cloud.google.com/apis/library/calendar-json.googleapis.com), [Drive](https://console.cloud.google.com/apis/library/drive.googleapis.com), and Docs/Sheets if you want them.
3. Set up the [OAuth consent screen](https://console.cloud.google.com/auth/overview): Audience **External**, add your Gmail address as a **test user**, and leave it in *Testing*.
4. [Create a client](https://console.cloud.google.com/auth/clients/create) with **Application type: Desktop app**. Copy the Client ID and Client secret.
5. Install [uv](https://docs.astral.sh/uv/getting-started/installation/) on the rig if you don't have it.
6. MCP servers → **Google Workspace** → paste the Client ID, Client secret and your email, then pick the services → **Test** → **Add & connect**.
7. Ask the agent e.g. "list my 5 latest emails". The first time, the tool card shows **🔑 Open sign-in page**. Approve access. Google warns that the app is unverified because it's your own; click *Continue*.
   - On the rig, the sign-in finishes by itself.
   - On another device, the browser ends on a `http://localhost:8000/…` page that won't load. Copy that address into the **Finish sign-in** box on the tool card (or use **Finish Google sign-in…** on the server). The helper completes the sign-in on the rig.
   - While the consent screen is in *Testing*, Google asks you to sign in again every 7 days.

#### Sign-in (OAuth) servers: Notion, Linear, Sentry, Supabase, Jira/Confluence
Add the server, then click **🔑 Sign in**. The service's login page opens. After you approve, it redirects to `<your helper URL>/oauth/callback`, and the helper saves the login on the rig and connects. If your tunnel URL changes (quick tunnels do), just click Sign in again. For your own remote server that uses OAuth, tick **Uses OAuth sign-in** under *Custom server*, or add `"auth": "oauth"` in JSON.

#### Raw JSON
You can also edit the raw JSON, which uses the same format as Cline and Claude Desktop. Secrets show as `••••••••` and are kept when you save. It's stored in `~/.lmstudio-agent/config.json` under `mcpServers`, and you can edit that file directly (restart the helper afterwards).

```json
{
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:\\Users\\YOU\\projects"] },
    "github":     { "url": "https://api.githubcopilot.com/mcp/", "headers": { "Authorization": "Bearer github_pat_YOUR_TOKEN" } },
    "notion":     { "url": "https://mcp.notion.com/mcp", "auth": "oauth" },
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
- Optional per server: `"disabled": true`, `"disabledTools": ["tool"]`, `"autoApprove": ["tool"]`, `"timeoutSeconds": 300`, `"auth": "oauth"` (remote servers that use OAuth sign-in).
- MCP tools appear as `mcp__<server>__<tool>`. Tools marked read-only by the server count as read-only for auto-approve.

### Browser tools (optional)
Built-in `browser_navigate / click / type / screenshot / evaluate` need Playwright: run `npx github:redcommand025/lmstudio-web --install-browser` once. Or set `"browser": {"channel": "chrome"}` (or `"msedge"`) in the config to use your installed Chrome/Edge. Alternatively add the **Playwright MCP** server.

### Which LM Studio models work well for agents
Use a model that LM Studio marks with **tool use** (the 🔨 badge), and load it with **at least 32K context** (agent prompts and tool outputs are long; watch the context bar next to the model name). Good picks:
- **Qwen3-Coder-30B-A3B** (fast MoE, excellent at tools and code), **Qwen3 14B / 32B**, **Qwen2.5-Coder 14B/32B**
- **gpt-oss-20b** (16 GB VRAM class) and **gpt-oss-120b**
- **Devstral Small** and **Mistral Small 3.x**
- **GLM-4.5-Air** and **Llama 3.3 70B** if you have the VRAM

Small models (≤ 7B) often loop or call tools with bad arguments. If a model has no native tool support, set **Agent settings → Instructions → Tool calling → Text**, where the model writes `<tool_call>{…}</tool_call>` blocks instead.

### ⚠️ Agent security, please read
- The helper can **run any command your user account can run**. The workspace sandbox only limits the *file tools*; a shell command can still reach anything on the machine. Approve commands carefully, and avoid "auto-approve everything" outside a throwaway folder.
- **The token is the key to your computer.** Anyone with the helper URL + token can control your rig. It's stored in `~/.lmstudio-agent/config.json` (owner-only permissions) and in your own Supabase settings row (readable only by your account through RLS). Rotate it with `--rotate-token` if it leaks.
- The helper only accepts browser requests from `https://redcommand025.github.io` (CORS allow-list; add more with `--origin`). It binds to `127.0.0.1`, so it's only reachable through your tunnel, and it rate-limits wrong tokens.
- Content the agent reads (web pages, files, MCP results) can contain **prompt injection** that tries to make it run harmful commands. That's another reason to keep approvals on for commands and edits.
- MCP servers run with your permissions and may get their own API tokens. Only add servers you trust.
- Stop the helper (Ctrl+C) and the tunnel when you're not using them.

### Message actions

Every message in chat and agent mode has a small toolbar (hover on desktop, always visible on phones):

- **Assistant:** Copy (Markdown, or plain text under ⋯), **Retry** (the ▾ next to it picks another model/effort), `‹ 2/3 ›` to flip between versions, **Continue** when a reply was cut off or stopped, Branch into a new chat, Delete. A meta line shows tokens, tok/s, model and effort.
- **You:** Copy, **Edit & resend** (Esc cancels; ↑ in an empty composer edits your last message), Branch, Delete. Resending replaces everything after that point; the old branch stays reachable via `‹ 1/2 ›`.
- **Code blocks:** Copy and ⤓ download on each block.
- **Agent mode:** Retry/Edit re-run the task from that step and ask for confirmation first, because file and terminal side effects from the earlier attempt already happened and are not undone.

Versions are stored as archived branches in `public.messages` (`archived`, `branch_id`, `fork_after`; see the "Message actions" block at the end of `supabase/schema.sql`; run it once in the SQL editor). RLS is unchanged. The helper needs no changes. Code lives in `actions.js`.

### Modes: Chat, Agent, SillyTavern, ComfyUI

The button at the top left (💬 Chat ▾) opens the mode menu: a dropdown on desktop, a bottom sheet on a phone (arrow keys + Enter, Esc, or 1–4 work too). Each mode shows a status line (e.g. *ComfyUI not detected*, *SillyTavern · Running*), the app remembers your last mode per account, every chat in the sidebar has its mode icon, and the chips under the search box filter by mode. Opening a chat switches to its mode. **Restart the helper** (`npx github:redcommand025/lmstudio-web`) to get v1.3.0.

### ComfyUI mode

Start ComfyUI on the rig — it only needs to listen locally, the helper reaches it on the PC:

```bash
python main.py --listen 127.0.0.1 --port 8188     # or the ComfyUI desktop app (default port 8000)
```

The helper proxies it at `/comfyui/*` (HTTP + websocket, signed in with your helper token). If ComfyUI isn't on `http://127.0.0.1:8188`, set its address in ComfyUI mode → ⚙ Settings → Connection (or start the helper with `--comfyui-url http://127.0.0.1:8000`).

- **Simple**: type a prompt and press 🎨. Chips above the box: checkpoint, size, steps/CFG, seed (random or fixed), batch, LoRAs; ⚙ Settings has the negative prompt, sampler, scheduler, LoRA picker and **image to image** (upload a start image or press ↺ on any result; denoise slider).
- **Advanced**: in ComfyUI use *Workflow → Export (API)*, import the .json — its prompt, seed, steps, sampler, size, checkpoint, LoRA and image inputs show up as fields; save it to *My workflows*.
- Live progress in the run bar and on the card: Queued · position, Loading model, Sampling step x/y (with ComfyUI's preview), Decoding, Saving. **Interrupt**, and a **Queue** view with Cancel.
- Results stay in the chat thread (params, download, copy seed, reuse settings, run again, send to img2img, delete). Jobs live in ComfyUI's queue, so they **finish with the tab closed**; when you come back the site asks ComfyUI's `/history` and saves the result (a blue dot marks it).
- In ComfyUI mode the sidebar has a **Chats | Gallery** switch (Gallery is remembered per account). The gallery is a thumbnail grid of every image across your chats, newest first, grouped by day, with search, this-chat / all-chats, checkpoint, favorites, and newest/oldest sort. Click a thumbnail for a lightbox (prompt and settings, download, copy prompt/seed, reuse settings, send to img2img, go to its chat, favorite, delete). Multi-select downloads a zip or deletes in bulk. New jobs show a live progress tile; if the PC is offline the saved thumbnails still appear, and a file deleted on the PC shows as *Missing on PC*.
- ✨ **Expand idea** turns a short idea into a detailed prompt with your LM Studio model.

### SillyTavern mode

The helper installs and runs the actual [SillyTavern](https://github.com/SillyTavern/SillyTavern) (release branch) on your PC: SillyTavern mode → **Install** (git clone, or the release zip when git is missing, into `~/.lmstudio-agent/sillytavern`, then `npm install`). It's started as a child process on `127.0.0.1:8000` only (the ComfyUI desktop app also likes port 8000: change SillyTavern's port in the panel if both run), restarted if it crashes, and can be stopped, restarted and updated from the site (logs included). `--sillytavern` makes the helper start it every time (`--no-sillytavern` turns that off; also a checkbox in the panel).

On its first start SillyTavern is set to **Chat Completion → Custom (OpenAI-compatible) → your LM Studio** (the helper's LM Studio URL + `/v1`, the first model LM Studio lists, and your LM Studio token if you set one). Later changes you make in SillyTavern are never overwritten (there's a *Point it at LM Studio again* button if you want the preset back).

**Opening it from anywhere.** SillyTavern can't run under a sub-path, so the helper serves it through a small **sign-in gateway** on `127.0.0.1:8766`. Publish that once with a second Tailscale Funnel port (it survives reboots):

```bash
tailscale funnel --bg --https=8443 http://127.0.0.1:8766
```

Then **Open SillyTavern** in the site opens `https://<your-pc>.ts.net:8443/` in a new tab and signs you in automatically (one-time link → a 30-day cookie for that browser). Anywhere else, use the gateway user name + password from the panel (*Reveal* / *Rotate*; stored only in `~/.lmstudio-agent/config.json`). Without them the gateway answers 401, and SillyTavern itself never listens beyond 127.0.0.1. Its CSRF protection, sessions and whitelist stay on.

**Browsers with no storage (helper v1.3.1+).** In a browser that blocks cookies and site storage (Safari/Chrome *Block all cookies*, Firefox strict modes, privacy browsers) SillyTavern used to load as a white screen. Now the gateway checks whether the sign-in cookie sticks; if not, it signs that browser in with a **cookieless session** (a random 256-bit id kept in the page URL as `?__lmw_s=…` and sent by the page with each request) and keeps SillyTavern's own session/CSRF cookies for it on your PC. A small script it injects into SillyTavern gives it in-memory `localStorage`, `sessionStorage` and IndexedDB (bundled [fake-indexeddb](https://github.com/dumbmatter/fakeIndexedDB), Apache-2.0) **only when the browser's are blocked**, saves the `localStorage` part on your PC so it survives reloads, and shows a readable error instead of a blank page if SillyTavern still can't start. SillyTavern's own static frontend files (scripts, styles, icons, fonts) are served without sign-in so its module imports work; `/api`, chats, characters, settings and everything else still need it. Treat a cookieless SillyTavern URL like a password: anyone with it is signed in until it's idle for 30 days or you press *Rotate*, which ends every session.

**Still white? No-storage mode and diagnostics (helper v1.3.2+).** Some embedded browsers (Android WebView / in-app browsers, kiosk or managed Chrome, home-screen apps, profiles with a zero storage quota) don't *throw* when storage is unavailable: `localStorage` can be `null`, writes can fail with `QuotaExceededError` or silently not stick, and `indexedDB.open` can fail later or never answer. The injected script now checks each of these (IndexedDB with a 2.5 s probe) and replaces whatever doesn't work in memory, including Cache Storage, service workers, `navigator.storage`, `BroadcastChannel`, Web Locks and `document.cookie`. It is inlined into every SillyTavern page (no extra script request, works with gzip/br and CSP). If SillyTavern still isn't up after about 12 s, a **diagnostics panel** appears instead of a blank page, showing the browser, each storage API's state, what was replaced, the sign-in mode, failed scripts, errors and unfinished requests, with three buttons:
- **Send report to my PC** saves the report to `~/.lmstudio-agent/sillytavern-diag/` (signed-in only, max 256 KB, newest 50 kept) and logs one line in the SillyTavern log.
- **Reload**.
- **Try no-storage mode** forces the in-memory replacements for this browser/session.

You can also force it everywhere with **Always use no-storage mode** in the SillyTavern panel, or add `&lmw-nostorage=1` to a sign-in link (`=0` turns it off). If tapping *Open SillyTavern* gives a blank new tab (common in in-app browsers), use **Open in this tab instead** under the button.

### Image privacy: encrypted images on the PC

Meant for "someone gets on the rig as me": they can read `~/.lmstudio-agent/config.json` (helper token, keys) and run the helper, and still shouldn't see your images. **Restart the helper** (`npx github:redcommand025/lmstudio-web`) to get v1.4.0.

**Turn it on:** ComfyUI mode → ⚙ → **Privacy** → *Auto-detect* (finds ComfyUI's output folder; *Test* checks it) → **Password protected (recommended)** → password twice + tick the warning → *Turn on password protection* → **save the recovery key** (shown once). Optional: *Protect existing images* (with *every other image in the output folder*), *Remove stored thumbnails*. For SillyTavern: SillyTavern mode → **Privacy** → *Protect SillyTavern images* (optionally *backgrounds and persona avatars*) → *Protect existing SillyTavern images*.

- **How:** each image is sealed with an X25519 envelope (ephemeral ECDH + HKDF-SHA256 + AES-256-GCM) to the vault's public key and written as `~/.lmstudio-agent/comfy-vault/<random>.bin`; the plain file is overwritten with random bytes and deleted. The private key is stored only wrapped by your password (scrypt, N=2^17 or 2^18 calibrated to ~0.3–1 s) and by the recovery key (160-bit). New images can be saved while locked; viewing needs a key.
- **Per-browser unlock:** unlocking returns a random session secret (memory/sessionStorage in that browser, memory only on the helper, which keeps the private key in RAM only encrypted under it). Every vault read needs the helper token **and** that session; the token alone gets `423`. Auto-lock when idle (15 min / 1 h / 8 h / until restart), *Lock now*, *Lock everywhere*, and every helper restart locks all. Wrong passwords back off exponentially (persisted, max 15 min).
- **ComfyUI:** the helper encrypts the moment a prompt finishes, with no browser open, then deletes the prompt from ComfyUI's history (so ComfyUI's own `/view` and history show the files as missing: expected). It also wipes img2img inputs after the run, temp previews, and leftover site entries at startup. With *Also protect images other apps make* (on by default) it watches **every** ComfyUI prompt (SillyTavern, ComfyUI's own window, scripts): those talk to ComfyUI directly, so the helper waits a grace period (8 s; SillyTavern downloads its result within ~100 ms of completion) before encrypting and clearing history. *Hide prompts* (default on with a password) stores prompts in your account encrypted; with protection on, no image data or thumbnails go to Supabase, only vault ids.
- **SillyTavern:** images it saves through the gateway (Image Generation, the Gallery extension, pictures added to chats, all `POST /api/images/upload`) are encrypted **before** they reach its folder; SillyTavern gets a small lock picture with the same name (its tEXt chunk holds the random vault id, the only link between path and vault, so nothing maps names or prompts to images). Files that arrive any other way (character imports, copies) are picked up by a watcher within seconds. The gateway returns the real image (`Cache-Control: private, no-store`) only to a browser unlocked with the **SillyTavern vault** section in SillyTavern's User Settings (⚙ user icon: status, Unlock vault / Lock vault; same password, auto-lock and rate limits; the old unlock page `/__lmw/vault` still works); the gateway cookie, Basic auth or the helper token alone get the lock picture. Character cards are never modified.

**What it doesn't cover.** The image exists unencrypted briefly while ComfyUI writes it (and for the grace period for other apps' prompts), and in RAM/VRAM, the Windows page file, and an open ComfyUI window (keep ComfyUI's own UI closed; use *Save through ComfyUI's temp folder* to keep the output folder empty). Deleted plain files can survive on an SSD until TRIM; old copies made before protection stay until *Protect existing*. Other apps' own copies aren't touched (e.g. a browser cache, LM Studio's logs of ✨ Expand idea). In SillyTavern, videos and non-image attachments aren't encrypted, prompts it writes into chats stay in its chat files, backgrounds/avatars uploaded through its own upload buttons are plain for ~1–3 s before the watcher replaces them, and while locked any feature that reads an image (captioning, sending it to a vision model, exports) gets the lock picture. *Encrypted (key on PC)* uses Windows DPAPI and only stops other accounts and copied files, not someone using your account.

### GPU memory: unload ComfyUI, share the GPU with LM Studio

ComfyUI keeps its checkpoint in VRAM after an image so the next one is fast. That's a lot of memory when you also want LM Studio's model. **Restart the helper** (`npx github:redcommand025/lmstudio-web`) to get v1.5.0. Everything happens on the PC, so it works with the browser tab closed.

- **Unload / Load.** In ComfyUI mode the strip has a chip (`⏏ Unload · 6.0 GB` / `⚡ Load model`), the ⚙ → **GPU** tab has the same buttons plus a VRAM bar (ComfyUI vs everything else, free/total), and the mode menu's ComfyUI row has **Unload from GPU**. It calls ComfyUI's `POST /free {unload_models, free_memory}`. While an image is running the button waits; "Stop image & unload" interrupts first. **Load model** warms up the selected checkpoint and LoRAs with a tiny 64×64 one-step workflow that never reaches ComfyUI's history, the gallery, the vault or your generations.
- **Measured memory (v1.5.1).** ComfyUI's own `/system_stats` only knows what PyTorch reserved, which misses the CUDA context, workspaces, other allocations and models it keeps in system RAM. The helper now measures the processes: ComfyUI (the one it started plus whatever listens on ComfyUI's port, with child processes) and LM Studio (by process name, with its workers). GPU memory per process comes from `nvidia-smi --query-compute-apps`, or on Windows (where nvidia-smi says `[N/A]` per process) from the **GPU Process Memory** performance counters (dedicated and shared); RAM is the working set / RSS; the whole-GPU total comes from `nvidia-smi --query-gpu`. The GPU tab shows ComfyUI, LM Studio and *Other apps* (each tagged *measured*) next to *ComfyUI's own report*. Unload shows before → after for both GPU memory and RAM; if ComfyUI still holds a lot afterwards (its CUDA context and cached memory never go back while it runs) it says so and offers **Stop ComfyUI**. No NVIDIA GPU: only ComfyUI's report and its RAM are shown.
- **Free GPU when idle** (⚙ → GPU): Off / 2 / 5 / 10 / 30 minutes, default **10**. The helper watches ComfyUI's queue itself, so images from this site, SillyTavern or ComfyUI's own page all count. State is in `GET /api/comfyui` (`gpu`).
- **Make room automatically** (off by default, ⚙ → GPU): before an image the helper unloads your LM Studio model (remembering its context length, batch size, flash attention, KV offload), and when you chat again (or ComfyUI has been idle for N minutes) it frees ComfyUI and reloads the model with the same settings. Each direction has its own switch, and SillyTavern has its own. It never unloads a model while LM Studio is answering, and never frees ComfyUI mid-image. The progress bar shows "Freeing GPU for image…" / "Reloading Qwen3 8B…", and SillyTavern shows the same in a small pill.
- **ComfyUI process** (⚙ → GPU): start / stop / restart / logs. The helper finds `run_nvidia_gpu.bat` / `python_embeded` (portable), a ComfyUI folder with `main.py` (+ venv), or the desktop app, or you enter your own command. "Start ComfyUI when I make an image" is on by default (site and SillyTavern); stop-on-idle can replace unloading. **Stop only works on a ComfyUI the helper started**; it never kills one you launched yourself. The helper stops its own ComfyUI when it exits.
- **SillyTavern** goes through the gateway: an image request starts ComfyUI if needed and (Make room) unloads LM Studio first; the next chat frees ComfyUI and reloads the model before the request is forwarded, so streaming is unaffected. The SillyTavern panel on the site has the same Unload/Load buttons and VRAM readout.

SillyTavern's browser-side preferences (its `localStorage`, kept by the gateway in no-storage browsers) are now one shared store in `~/.lmstudio-agent/sillytavern-ls.json`, so a new sign-in link keeps them.

### LoRA library: categories, trigger words, Browse + install

In ComfyUI mode press **LoRAs** in the sidebar (or the 🧬 chip above the message box) for a full-screen library:

- **Library** — every LoRA in ComfyUI's `models/loras` folder (subfolders too) as a grid or list. Search (names, trigger words, categories), filter by category, base model, ★ favorites or *On*, and sort by name, date added, last used, most used, size or base model. **＋ Use** turns a LoRA on for the next image with its default strength.
- **Categories** you make, rename and delete (✎ Categories). *Pokemon_anthro* and *Pokemon_feral* are there to start with; delete them like any other and they stay deleted. When a LoRA is on Civitai its tags show up as one-tap suggestions.
- **Trigger words, auto-filled.** The helper reads only the `.safetensors` header (kohya `ss_tag_frequency`, `ss_output_name`, `modelspec.trigger_phrase`) and looks the file up on Civitai by its SHA256 (`trainedWords`, base model, tags, a preview image). You can select, add or remove words per LoRA. With **Auto-add** on, the selected words of every LoRA that's on are put in front of your prompt (only once, and not if the prompt already has them) and shown as chips above the message box: ✕ on a chip drops it for the next images, and turning the LoRA off removes its chips.
- **Base model tags** (SD 1.5, SDXL, Pony, Illustrious, NoobAI, Flux, SD 3/3.5…) from Civitai, the file's metadata or its tensor names, editable. The checkpoint gets one too (from its header or its name), and a LoRA made for another model family is flagged ⚠ on its card, in ⚙ Settings and on the LoRA chip (Pony on SDXL is a soft note).
- **Favorites and default strength** (model and CLIP) per LoRA.
- **Stacks** — save the LoRAs that are on (with strengths) as a named combo and turn it on again in one click, from the Stacks tab or ⚙ Settings → Simple.
- **Browse** Civitai (LoRA type, search, base model, sort, NSFW on/off) or Hugging Face (models tagged `lora`). Cards show the preview, base model, trigger words, downloads and rating; **Install** downloads straight to the rig's loras folder. The **Downloads** tab shows progress; Pause / Resume (continues where it stopped) / Discard; the file's SHA256 is checked before it's put in place. Some Civitai files need an **API key** (civitai.com → Account settings → API keys): paste it in the LoRA ⚙ tab. It's kept in the helper config and never sent back to the browser. Gated Hugging Face repos need an `hf_…` token the same way.
- **Imported workflows**: ⚙ Settings → Advanced → *Add my LoRAs to this workflow* chains LoraLoader nodes after the workflow's model loader (CheckpointLoader, or UNETLoader + CLIPLoader for Flux), skipping LoRAs it already loads, and adds the trigger words to its prompt.

### LoRA library: where things live

Where things live: `~/.lmstudio-agent/loras.json` (categories, words, favorites, strengths, stacks, hash cache, keyed by SHA256; nothing in browser storage, so it works on devices without storage). Preview images go through the image vault when protection is on (encrypted, shown only while unlocked) and otherwise sit in `~/.lmstudio-agent/lora-previews`, never in a ComfyUI folder. The loras folder is found from ComfyUI (its `--base-directory`, `extra_model_paths.yaml`, the usual install folders, matched against ComfyUI's own list); set it by hand in the LoRA ⚙ tab if needed. Downloads only accept `.safetensors` files with a plain file name, only start from civitai.com / huggingface.co (their https CDN redirects are followed, private addresses refused), and need the helper token like every other helper call.

### Let the AI make images: the generate_image tool

The model can draw on your ComfyUI by itself, when you ask ("draw me …") or when it decides a picture helps. Settings → **Long chats & memory → Let AI make images**: *Auto* (on when the helper says ComfyUI answers), *On*, *Off*. It works in chat and agent mode, in rig runs (browser closed) and in-tab runs, and in the text-tag tool mode for models without native tools. Chat **Tools = Off** also turns it off in chat. Helpers older than 1.6.5 don't report `aiImage` in `/health`, so the setting stays hidden and the tool is never offered.

- The model sets: `prompt` (required), `negative_prompt`, `aspect` (portrait/square/landscape) or `width`/`height`, `loras` (names from your LoRA library: trigger words and default strengths are applied), `seed`, `count` (1–4). Checkpoint, sampler, steps, CFG and the default negative come from your ComfyUI-mode settings (or the imported workflow). Size is capped (multiple of 8, ≤ 1536² px). It only gets back a short text, never image bytes.
- In the chat: a light preview (the same previews as the gallery; honors Data saver), the prompt as caption, **↻ Regenerate**, **🎨 Open in ComfyUI mode**; tap = the viewer with pinch zoom (the full image loads only then). The run bar shows "Making an image". Images are saved in the gallery (`source: "ai"`) and survive reloads. With the vault on they are encrypted on the PC like ComfyUI-mode images; with *Hide all prompts* the prompt is sealed and not shown.
- GPU: the helper starts ComfyUI if needed and, with *Make room* on, unloads LM Studio for the image and reloads it afterwards (the waiting run doesn't count as "LM Studio busy", so there is no deadlock).
- ComfyUI down: the model gets a clear error and says so in the chat. Stop interrupts the ComfyUI job.
- **LoRAs and trigger words (helper 1.6.6)**: the `generate_image` description carries a compact list of your LoRA library: name, category, base-model tag and up to 3 trigger words, LoRAs that fit the current checkpoint first, capped at ~1400 characters. LoRAs that are versions of the same character are shown as **one entry** ("3 versions, use this one"). When the model picks several LoRAs of one character, only one is loaded: the one that fits the checkpoint's base model, then a favorite, then the first chosen. Same LoRA twice (same file, hash or name) is loaded once, and a LoRA the imported workflow already loads isn't added again. For each LoRA **exactly one** trigger word goes into the prompt: the one the model named in `loras[].trigger` if it is one of that LoRA's trigger words, otherwise its main trigger word; never one already in the prompt (case, spaces, punctuation and weight syntax like `(word:1.2)` ignored). The short result tells the model which LoRAs were used, which trigger word was added, and which characters were collapsed. Same-character detection uses the Civitai model id, a shared *distinctive* main trigger word, or the name without version/epoch/base-model bits; generic words like "anime" or "1girl" never merge LoRAs.
- Limits: LoRAs come only from the model's call (not your active LoRA stack), and Regenerate re-uses the saved strengths, not custom ones; progress is by phase, not per sampler step; in agent mode the tool-call arguments (with the prompt) stay in the saved chat history even with *Hide all prompts*.
- Tests: `agent-server/test/aiimage.mjs`, `tests/e2e/ai-image.cjs`.

### LM Studio setup and model loading

1. Install **LM Studio 0.4 or newer** (needed for the load/unload API; older 0.3.x works with JIT loading only).
2. Open the **Developer** tab → **Server Settings** and turn on:
   - **Enable CORS** — *required*. Without it the browser blocks every request and the app shows a "couldn't reach your rig" error.
   - **Just-in-Time model loading** — lets a chat request auto-load a model that isn't loaded yet.
   - *(Optional)* **Auto unload unused JIT models / Idle TTL** to free VRAM automatically.
   - *(Recommended)* **Require Authentication** → create an **API token**. Pass it to the helper with `--lmstudio-token` so the site only needs the helper's access token.
3. Click **Start server** (default port **1234**). Or headless: `lms server start --port 1234 --cors`.

Check locally: `curl http://localhost:1234/api/v1/models`

### How model loading works in the app

| LM Studio version | List models | Load | Unload |
|---|---|---|---|
| 0.4+ (REST API v1) | `GET /api/v1/models` (shows `loaded_instances`) | `POST /api/v1/models/load` | `POST /api/v1/models/unload` |
| 0.3.6 – 0.3.x (API v0) | `GET /api/v0/models` (`state: loaded / not-loaded`) | JIT: a 1-token chat request with that `model` | not available over HTTP (use `lms unload`) |

Selecting a not-loaded model in the picker loads it; chatting with any model also triggers JIT loading if enabled.

### Tailscale startup check and the stop-everything button

**Startup check.** When the helper starts (and every 5 minutes after that) it checks Tailscale: installed, running and signed in, and Funnel publishing 443 → `127.0.0.1:8765` and 8443 → `127.0.0.1:8766`. It prints a short "Tailscale check" block with ✓ lines and your public site URL, or the exact fix command for each problem. If something is off it tries to fix it itself: starts the Tailscale service (Windows: `sc start Tailscale`, then the Tailscale tray app), runs `tailscale up` with no other flags if it was stopped, and adds only the missing Funnel mapping (it never removes or replaces other serve/funnel entries). If Tailscale needs you to sign in, it prints the login link and doesn't wait. `--no-tailscale-check` turns the check off, `--no-tailscale-fix` keeps the check but no auto-fix, `--no-tailscale-recheck` (or `LMW_TAILSCALE_RECHECK_MIN=0`) turns off the periodic re-check. `/health` reports `tailscale: { ok, running, funnel443, funnel8443, dnsName }`.

**Stop-everything button (1.6.9).** When the helper starts on Windows it opens a small always-on-top window with one big red button, "Press this to stop everything". One press: stops running chats and jobs, interrupts ComfyUI and clears its queue, frees its memory, unloads every LM Studio model, locks the image vault, closes ComfyUI, SillyTavern and LM Studio (the ones the helper started, plus whatever is listening on their ports), turns Tailscale Funnel off, runs `tailscale down` (and quits the Tailscale app/service if it may), then closes the helper. Each step is shown in the window; a failing step never blocks the next. Remote access stays off until you start the helper again on the PC. Closing the window does not stop the helper; reopen it with `npx github:redcommand025/lmstudio-web --panic-window`. `--no-panic-window` (or `LMW_NO_PANIC_WINDOW=1`) turns it off. The button talks to `/panic/*`, which answers only requests from this PC that carry a random per-start token: anything arriving through Tailscale Funnel or from a web page is refused. Browser windows are left open (closing one would close your other tabs).

**Window not showing? (1.7.6)** The startup banner has a line `Stop button : helper vX.Y.Z · …`. Check that it shows the new version. If it shows an older one, npx is running a cached copy. Start it with the latest commit instead, which npx can't have cached:
`npx --yes github:redcommand025/lmstudio-web#<commit>` (put the newest commit from the repo's main branch after the `#`).
If the helper starts the window but the window never checks in (within about 8 s), or PowerShell exits early, the helper opens the same button in your browser (`http://127.0.0.1:8765/panic`) and prints one line saying why. PowerShell errors are written to `panic-window.log` in the helper's config folder (`%USERPROFILE%\.lmstudio-agent`, next to `panic.ps1`), and the helper prints that path. `npx github:redcommand025/lmstudio-web --panic-window` tells you whether it reached a running helper.

### Exposing the rig and first use (old README setup sections 3 and 4)

## 3. Expose the rig to the internet (https)

GitHub Pages is served over **https**, so your rig must be reachable over **https** too (browsers block http from https pages).

Point the tunnel at the **rig helper** on port **8765**, not at LM Studio directly. The helper forwards chat and model APIs at `/lmstudio`, so one public address covers both chat and agent tools.

### Option A — Tailscale Funnel (recommended: stable `*.ts.net` URL, no domain)

```bash
# install Tailscale and log in, then enable HTTPS + Funnel for your tailnet in the admin console
# start the helper first (see Agent mode below)
tailscale funnel --bg 8765
tailscale funnel status
```
Copy the printed `https://<machine>.<tailnet>.ts.net` URL into the site's **Settings → Rig address**, paste the helper's access token, click **Test connection**, then **Save**. Because of `--bg`, the address stays the same across restarts.

**Startup check.** When the helper starts (and every 5 minutes after that) it checks Tailscale: installed, running and signed in, and Funnel publishing 443 → `127.0.0.1:8765` and 8443 → `127.0.0.1:8766`. It prints a short "Tailscale check" block with ✓ lines and your public site URL, or the exact fix command for each problem. If something is off it tries to fix it itself: starts the Tailscale service (Windows: `sc start Tailscale`, then the Tailscale tray app), runs `tailscale up` with no other flags if it was stopped, and adds only the missing Funnel mapping (it never removes or replaces other serve/funnel entries). If Tailscale needs you to sign in, it prints the login link and doesn't wait. `--no-tailscale-check` turns the check off, `--no-tailscale-fix` keeps the check but no auto-fix, `--no-tailscale-recheck` (or `LMW_TAILSCALE_RECHECK_MIN=0`) turns off the periodic re-check. `/health` reports `tailscale: { ok, running, funnel443, funnel8443, dnsName }`.

**Stop-everything button (1.6.9).** When the helper starts on Windows it opens a small always-on-top window with one big red button, "Press this to stop everything". One press: stops running chats and jobs, interrupts ComfyUI and clears its queue, frees its memory, unloads every LM Studio model, locks the image vault, closes ComfyUI, SillyTavern and LM Studio (the ones the helper started, plus whatever is listening on their ports), turns Tailscale Funnel off, runs `tailscale down` (and quits the Tailscale app/service if it may), then closes the helper. Each step is shown in the window; a failing step never blocks the next. Remote access stays off until you start the helper again on the PC. Closing the window does not stop the helper; reopen it with `npx github:redcommand025/lmstudio-web --panic-window`. `--no-panic-window` (or `LMW_NO_PANIC_WINDOW=1`) turns it off. The button talks to `/panic/*`, which answers only requests from this PC that carry a random per-start token: anything arriving through Tailscale Funnel or from a web page is refused. Browser windows are left open (closing one would close your other tabs).

**Window not showing? (1.7.6)** The startup banner has a line `Stop button : helper vX.Y.Z · …`. Check that it shows the new version. If it shows an older one, npx is running a cached copy. Start it with the latest commit instead, which npx can't have cached:
`npx --yes github:redcommand025/lmstudio-web#<commit>` (put the newest commit from the repo's main branch after the `#`).
If the helper starts the window but the window never checks in (within about 8 s), or PowerShell exits early, the helper opens the same button in your browser (`http://127.0.0.1:8765/panic`) and prints one line saying why. PowerShell errors are written to `panic-window.log` in the helper's config folder (`%USERPROFILE%\.lmstudio-agent`, next to `panic.ps1`), and the helper prints that path. `npx github:redcommand025/lmstudio-web --panic-window` tells you whether it reached a running helper.

### Option B — Cloudflare quick tunnel (fastest, URL changes every run)

```bash
# install: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
cloudflared tunnel --url http://localhost:8765
```
Copy the `https://<random>.trycloudflare.com` URL it prints into **Settings → Rig address**. You'll need to update it each time you restart the tunnel.

### Option C — Cloudflare named tunnel (stable URL on your own domain)

Requires a free Cloudflare account and a domain on Cloudflare. Point the ingress at `http://localhost:8765` (the helper), not at LM Studio's port 1234.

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

### Chat only (no helper)

If you only want to chat (no agent tools), you can still tunnel LM Studio's port 1234 and paste that URL. The site will detect LM Studio, connect chat and the model list, and tell you that agent tools need the helper.

---

## 4. Use it

1. Open the site, create an account, sign in.
2. Start the rig helper and its tunnel (sections 3 and Agent mode).
3. **Settings** → paste the **one** helper URL into **Rig address**, plus the helper's access token → **Test connection** → **Save**. Chat and agent mode both use this address. You do not paste a second URL in Agent settings.
4. Click the model name at the top to see all models, load/switch/unload, and start chatting. Switch to **⚡ Agent** when you want tools.

### Security note (old README)

A public tunnel URL means **anyone who finds it can use your rig** (run prompts, load/unload models, consume your GPU). Signing in to this site does **not** protect the rig itself — the browser talks to the rig directly. Protect it with at least one of:

- **The rig helper's access token** (recommended). Anyone who finds the Funnel URL still needs this token. If LM Studio itself has Require Authentication on, start the helper with `--lmstudio-token` so the site only stores the helper token. The helper token is stored in your Supabase settings row (readable only by your account via RLS) and sent from your browser.
- **LM Studio "Require Authentication"** if you connect to LM Studio directly (no helper); paste its API token in Settings.
- **Cloudflare Access** in front of a named tunnel (Zero Trust → Access → Applications). For browser use, prefer a policy that lets the site's CORS preflight through, or use a **service token** behind a small proxy.
- A small **token-checking reverse proxy** (e.g. Caddy/nginx requiring a bearer header) between the tunnel and LM Studio.
- Keep quick-tunnel URLs private and stop the tunnel when you're not using it.

### Recovering from the peg-native format error

That is LM Studio's own output parser failing (HTTP 500 or an error inside the stream), mostly on gpt-oss when it writes a reply or tool call in a slightly broken format. The site and helper recover from it instead of showing the raw error:

- **Chat** (in the tab or on the rig): the same reply is retried twice, silently, at a lower temperature (the last try also drops the reasoning-effort setting). Nothing from a failed try is shown or saved.
- **Agent**: the step is retried the same way. In **Auto** tool calling, the third try switches the run to **Text** tool calls (tools described in the prompt, `<tool_call>` tags), tells you, and remembers that for the model (**Agent settings → Instructions → Tool calling**, with a Forget button per model). **Native** never switches; **Text** always uses tags.
- gpt-oss + Auto: tool-call turns replayed to LM Studio carry their reasoning (`reasoning_content`), which the Harmony template wants; if LM Studio rejects the field the request is repeated without it.
- If every try fails you get a short plain message with a **Retry** button (chat and agent). The raw error goes to the browser console and the helper log only.

Needs helper **1.2.3** (restart it) for rig-side runs; in-tab runs need only the site. Test: `node agent-server/test/recover.mjs`.

### Long chats & memory

Long conversations no longer grow every request until they overflow the model's context.

- **Auto-compaction** (chat + agent): when what would be sent reaches **75%** of the loaded context, older messages are
  summarized by the same model into a structured recap (goals, decisions, key facts, files & commands, open items,
  user preferences). Later requests send *system prompt + memory + latest summary + the messages after it*. The last
  **6 messages** (up to **25%** of the context) are always kept word for word; summaries are updated incrementally.
  In agent tasks old tool output is shrunk first (head + tail) and a tool call is never split from its result.
  Summaries are saved in Supabase (`context_summaries`, RLS) and pinned to the last message they cover, so edits,
  retries and deleted messages invalidate them automatically; branching copies the summary.
- **Full history stays visible**: a slim divider *“Earlier messages summarized · View summary”* marks the point;
  *Compact now* sits next to the token meter, and tapping the meter shows what the next request sends.
- **Lookback**: the model can call `search_history` / `read_history` to get exact text back from summarized messages.
- **Memory**: facts that carry across chats (`memories`, RLS). The model can `remember` / `forget`; after a
  compaction it can suggest facts that you approve. Settings → *Long chats & memory* → *Manage memory* to view, add,
  edit, turn off or delete them. Memory is capped (600 tokens by default) and can be turned off per chat from the meter.
- **Works with the tab closed**: with helper **1.2.4** the rig does all of it on its own — deciding when to compact,
  summarizing, saving checkpoints and memory to Supabase with your session, shrinking tool output, and answering the
  history/memory tools — so a long agent task keeps compacting while no browser is connected. Without the helper,
  the same logic (shared `agent-server/context-core.js`) runs in the tab.

Needs helper **1.2.4** (restart it). Tests: `node agent-server/test/compaction.mjs`.

### Run progress bar

One bar, pinned above the composer in Chat and Agent mode. It never disappears; it follows the chat you are looking at.

- **Idle:** `Ready · model` (plus the last reply's tokens and speed). After a run it keeps the result until the next one: `Done in 42s · 1,240 tokens · 18 tok/s`, `Stopped`, or `Error` with a **Retry** button.
- **Running:** the Thinking → Working → Reviewing stepper, the live step with its counters, elapsed time and a **Stop** button. `N other running` shows runs in other chats (click to jump; amber when one needs you). A run that waits for approval shows **Review**, which scrolls to and focuses the Approve button.
- **Steps** (expand with *Steps ▾*; a chip trail shows the last few on desktop, the list starts collapsed on phones) with a time and duration for each: Queued · Loading model (only when LM Studio doesn't have the model in memory; a percentage if LM Studio reports one) · Processing prompt (~tokens; a percentage if reported) · Compacting context · Reading memory · Searching / Reading history · Thinking (elapsed and a reasoning-token count, never the text) · Writing (tokens, tok/s) · Calling tool *name* + short args · Running command · Editing file *path* · MCP call · Waiting for your approval · Retrying (attempt n/3) · Switched to text tools · Reconnecting · Reviewing · Done / Stopped / Error.
- Only real events: helper 1.2.5 sends a `phase` event for each step (replayed from the start when you reopen the page, so a run started earlier shows its whole timeline and original elapsed time); in-tab runs derive the same steps from the tab's own events. Older helpers still work (the steps are derived from their stage events).
- The model's reasoning text is not shown on the bar; it stays in the chat's *Thought process* block. The current step is an `aria-live="polite"` region; animation stops with *reduce motion*.

Needs helper **1.2.5** (restart it) for rig-side detail; in-tab runs need only the site. Tests: `node agent-server/test/runs.mjs` (phase events), `recover.mjs`, `compaction.mjs`.

### Development and slow connections (old README)

GitHub Pages serves the folder as is, but the page loads a **minified copy** of each file from `min/`, with a per-file
version hash in its URL. After editing any site file (`*.js`, `styles.css`, `index.html`, the shared
`agent-server/{context-core,phases,lora-core}.js`), run:
```bash
node tools/build.mjs          # rebuilds min/, the hashes in index.html (between the build: markers) and sw.js
node tools/build.mjs --check  # exits 1 if they're stale (also: node tests/build-fresh.test.mjs)
python3 -m http.server 8080   # serve locally
```
`tools/pre-commit` does the build automatically on commit; install it once per clone with
`printf '#!/bin/sh\n[ -x tools/pre-commit ] && exec tools/pre-commit\nexit 0\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit`.
No `?v=` cache tags to bump by hand any more.

**Slow connections.** Only the chat code loads at start (`recover`, `app`, `models`, `actions`, `longchat`); agent,
ComfyUI (+ GPU, LoRA library) and SillyTavern code is fetched by `app.js` (`LMWLazy.need(group)`) when it's first needed,
or once the app is idle on a good connection. `vendor/supabase.slim.min.js` is supabase-js without Realtime / Storage /
Functions (`tools/supabase-slim`). `sw.js` caches the app shell where service workers and storage exist (page: network
first with a 3 s fallback to the saved copy; versioned files: cache first; Supabase / helper / LM Studio / ComfyUI
requests are never cached); `?nosw` removes it from a browser. Settings → Slow connection → **Data saver** (Auto follows
the browser's Save-Data / 2G-3G hint; saved in the account) makes ComfyUI chat images lighter JPEG previews, slows
background checks and skips prefetching. Background checks also slow down when the tab is hidden or idle.
Files: `index.html`, `styles.css`, `app.js` (chat), `agent.js` (agent mode), `actions.js` (message toolbar, versions, edit/retry/continue/branch), `mcp-catalog.js` (the MCP tool catalog + setup guides), `config.js` (Supabase URL + publishable key), `supabase/schema.sql` (full schema; `migrations_agent.sql` = the agent-mode additions), `agent-server/` (rig helper; `comfy.js` = ComfyUI proxy, `sillytavern.js` = SillyTavern manager + gateway), `comfy.js` / `comfy-core.js` (ComfyUI mode), `sillytavern.js` (SillyTavern panel), `supabase/migrations_modes.sql` (last mode + ComfyUI tables), `supabase/migrations_gallery.sql` (gallery favorites). Tests: `node tests/comfy-core.test.mjs`, `node agent-server/test/comfy.mjs` (mock ComfyUI), `node agent-server/test/sillytavern.mjs` (installs the real SillyTavern; slow), `LMW_ST_HOME=… LMW_PLAYWRIGHT=… node agent-server/test/sillytavern-nostorage.mjs` (that SillyTavern in Chromium with cookies and storage blocked), `… node agent-server/test/sillytavern-nostorage2.mjs` (null storage, failing/hanging IndexedDB, zero quota, WebView popup, no-storage mode, diagnostics panel).

---

## Commit history

Every commit on main, oldest first.

| Commit | Date | Change |
|---|---|---|
| `80400b4` | 2026-11-28 | LM Studio Web: chat UI with Supabase accounts, history, and model management |
| `7cd0563` | 2026-11-29 | Agent mode (Cline-style tools, MCP client, rig helper) and context usage bar |
| `3ea7783` | 2026-11-29 | Fix endless loading spinner: bundle libraries locally, startup watchdog, auth/network timeouts, cache-busting |
| `8dc97bf` | 2026-11-29 | Work when browser storage is null, blocked, or full: safe storage adapter with in-memory fallback |
| `d86d450` | 2026-11-29 | MCP tool catalog with guided setup (GitHub, Google Workspace, Slack, Notion, …), Test button, OAuth sign-in for remote servers, secret masking, per-server/tool toggles |
| `e3ca6ab` | 2026-11-29 | Keep chats and agent tasks running in the background; sidebar status dots (working/done/waiting/error), tab title count, Esc closes settings |
| `2dbe6a7` | 2026-12-01 | Add agent-mode Skills: toggleable guides (Twine/SugarCube/Tweego built-in), Auto match from message or workspace, custom paste-in, token cost, helper workspace scan |
| `4903b19` | 2026-12-01 | Add Degrees of Lewdity coding skill for agent mode; Auto match from DoL/Vrelnir or compile+game workspace, and pull in the Twine skill |
| `c68b0e9` | 2026-12-04 | Use one rig address for both chat and agent mode |
| `442bcda` | 2026-12-04 | Sanitize MCP tokens so GitHub auth headers stay valid |
| `630dcec` | 2026-12-04 | Rig-side runs: prompts keep running when the page closes (helper 1.2.0) |
| `59224dc` | 2026-12-04 | LMStudio-Web title, run stages, and long-prompt disconnect fixes (helper 1.2.1) |
| `8ec1dc1` | 2026-12-05 | Model load dialog (LM Studio v1 load options, reload, per-model memory), adaptive Effort selector, helper 1.2.2 |
| `73eeaee` | 2026-12-05 | Mobile design pass: token count in the header, compact sticky wordmark, bottom sheets |
| `8545da6` | 2026-12-05 | Add a Load anyway path when LM Studio's memory guardrail blocks a load |
| `928b1e0` | 2026-12-05 | Recover from LM Studio's peg-native format error: silent retries, text-tool fallback (remembered per model), Retry button; helper 1.2.3 |
| `d8246f6` | 2026-12-05 | Message actions: copy, retry/regenerate with versions, edit & resend, continue, delete, branch, code-block copy/download |
| `6959898` | 2026-12-05 | Add Continue with Google on the sign-in and create-account screens |
| `5614264` | 2026-12-05 | Long chats: auto-compaction with summaries, history lookback and cross-chat memory (rig-side, works with the tab closed); helper 1.2.4 |
| `c164949` | 2026-12-06 | Persistent run progress bar: live step + timeline (real events only, no reasoning text), rig-side phase events; helper 1.2.5 |
| `3d11771` | 2026-12-06 | Supabase: modes migration (last mode per user, ComfyUI generations + saved workflows, RLS) |
| `d908b2e` | 2026-12-06 | Helper 1.3.0: ComfyUI proxy (/comfyui/* + websocket) and real SillyTavern manager (install/update/start/stop/logs, LM Studio preset) with an authenticated sign-in gateway for Tailscale Funnel |
| `324384e` | 2026-12-06 | ComfyUI mode: simple + advanced workflows, img2img, LoRAs, live progress, queue, gallery thread, results recovered after the tab closes |
| `57fafe8` | 2026-12-06 | SillyTavern mode: status, install/start/stop/update, logs, open in a new tab with automatic sign-in, gateway credentials and funnel setup |
| `08999e1` | 2026-12-06 | Mode menu: one header button with a dropdown / bottom sheet for Chat, Agent, SillyTavern and ComfyUI; per-mode sidebar icons + filter; cache tag 20261206b |
| `9915782` | 2026-12-06 | README: modes, ComfyUI and SillyTavern setup |
| `724e692` | 2026-12-06 | ComfyUI mode: clearer idle line when the helper is unreachable or too old; cache tag 20261206c |
| `b31288f` | 2026-12-06 | Helper 1.3.1: SillyTavern works in browsers with no storage — cookieless gateway sessions (server-side cookie jar), injected storage shim (in-memory localStorage/sessionStorage/IndexedDB, localStorage saved on the rig), error overlay instead of a white screen; site hint to restart the helper; cache tag 20261206d |
| `7aadf33` | 2026-12-06 | Helper 1.3.2: SillyTavern on browsers with no storage — detect null/quota/failing/hanging storage, inline shim, diagnostics panel with Send report to my PC, no-storage mode (setting + ?lmw-nostorage=1), Open in this tab |
| `f782c16` | 2026-12-07 | ComfyUI mode: sidebar gallery with Chats \| Gallery switch, day-grouped thumbnails, filters, lightbox, favorites, live placeholders, and offline/missing states; cache tag 20261206f |
| `9e32825` | 2026-12-07 | Image vault (helper 1.4.0): encrypt ComfyUI and SillyTavern images on the PC |
| `618d0e4` | 2026-12-07 | Helper 1.5.0: GPU memory. Unload/Load ComfyUI (strip chip, ⚙ GPU tab, mode-menu action), VRAM readout, auto-free when idle (default 10 min), Make room with LM Studio (site + SillyTavern, per direction), helper-managed ComfyUI process (start/stop/restart/logs, autostart on generate), SillyTavern gateway interception + status pill; one shared store for SillyTavern's browser-side preferences; cache tag 20261206h |
| `d2032e2` | 2026-12-07 | Gallery lightbox: ✕ ‹ › work on loaded full-size images |
| `47f2f4c` | 2026-12-07 | Helper 1.5.1: GPU tab measures ComfyUI's real memory |
| `1c25224` | 2026-12-07 | MCP: keep the SDK's Accept/session/OAuth headers when a server has custom headers |
| `da3aa71` | 2026-12-07 | Sign-in: clear message when Google isn't enabled, instead of Supabase's bare JSON page |
| `1270a08` | 2026-12-07 | Hardening: tool screenshots and ComfyUI websocket auth |
| `75282e3` | 2026-12-07 | Cache tag 20261206k |
| `ef0198d` | 2026-12-07 | Test: OAuth MCP end to end (needs_auth → sign-in → connected → tool call) |
| `322a6e4` | 2026-12-07 | Helper: log unhandled promise rejections instead of exiting |
| `a8b6a98` | 2026-12-07 | Fix Expand idea for reasoning models and empty prompts |
| `9305ec5` | 2026-12-08 | LoRA library 1.6.0: full-screen library (categories incl. Pokemon_anthro/Pokemon_feral, sort, grid/list), auto-filled trigger words in the prompt, base-model tags + checkpoint mismatch warnings, favorites, default strength, stacks, Civitai/Hugging Face browse + verified resumable downloads, LoRAs for imported workflows |
| `71ab93c` | 2026-12-08 | LoRA ⓘ info 1.6.1: author, preview images with prev/next, safe description, full tag list + collapsible training tags (add to triggers / prompt), editable author/description, backfill of 1.6.0 entries |
| `7422685` | 2026-12-08 | Fix 'Cannot read properties of null (reading jobs)' in every LoRA view: helper 1.6.2 encodes JSON before sending status (no more 200 + empty body) and logs the cause; LoRA answers always an object with list fields; site shows a clear message for empty/null/non-JSON answers (works without helper restart) |
| `a092cc9` | 2026-12-08 | LoRA 1.6.3: slim /api/loras list (6.2 MB → 280 KB for 250 LoRAs, 37 KB gzipped), lazy GET /api/loras/item/<id> for the ⓘ popover/detail, gzip/brotli JSON, idle timeout + separate slow/dropped/bad-JSON/empty messages with byte counts, helper version+commit at startup, size logging |
| `0268e9c` | 2026-12-08 | Slow-connection pass: minified min/ copy with per-file hashes (tools/build.mjs), lazy-loaded agent/ComfyUI/LoRA/GPU/SillyTavern code, deferred scripts, slim supabase-js, service worker app shell, idle/hidden poll backoff, Data saver, light in-chat ComfyUI images, idle-timeout rigApi |
| `b23f15f` | 2026-12-08 | Service worker: revalidate index.html with the server (no-cache) so a new deploy shows on the next reload instead of after GitHub Pages' 10-minute cache |
| `9a1ec0b` | 2026-12-08 | Gallery viewer: pinch / double-tap / wheel zoom + pan (1x–5x, double-tap 2.5x at the tap point), pan clamped to the stage, one-finger drag pans while zoomed and swipes at 1x, zoom resets on image change/close; touch-action none on the viewer stage only; e2e tests/e2e/gallery-zoom.cjs |
| `ef37aa0` | 2026-12-08 | Message queue: a message sent while the rig helper can't be reached is kept, shown as 'Waiting for helper…' (edit/cancel, count pill), and sent automatically in order, once, when it is back. Chat, agent mode, ComfyUI prompts. Helper 1.6.4: de-dupes runs on clientId. Persists per account when storage exists, memory otherwise. e2e: tests/e2e/queue.cjs |
| `df25002` | 2026-12-08 | AI image tool: the model can call generate_image (ComfyUI) in chat and agent mode. Helper 1.6.5 runs it (GPU hand-off, LoRAs + triggers, vault, gallery row, works with the browser closed, /health aiImage); inline light preview + lightbox + Regenerate + Open in ComfyUI mode; Settings → Let AI make images. Fix: models/actions/longchat were never started (app.js ran first after the min/ reorder). e2e: tests/e2e/ai-image.cjs |
| `fadb8f7` | 2026-12-08 | AI image tool 1.6.6: the model sees a compact LoRA list (name, category, base, 1-3 trigger words; versions of one character grouped into one entry); exactly one trigger word per LoRA in the prompt (the model's valid choice, else the main one; skipped if already there, weight syntax/case/punctuation ignored); no repeated LoRAs and at most one LoRA per character (same Civitai model, distinctive main trigger, cleaned-up name; keep the one fitting the checkpoint, then favorite, then first chosen; also vs LoRAs the imported workflow loads); the tool result lists LoRAs used, trigger words and collapsed characters. queue e2e: version check accepts >= 1.6.4 |
| `a252442` | 2026-12-08 | LoRA categories: fix Add doing nothing on slow links; inline confirms instead of native dialogs. |
| `75233a0` | 2026-12-08 | Helper 1.6.7: right token never rate-limited; no prompt text in the console; bad ComfyUI bodies get an answer; LoRA stack add/update/remove ops; vault re-enable with old password |
| `e4df5ea` | 2026-12-08 | Bug pass: AI previews lock with the vault; on-page confirm/prompt dialogs; stack save can't wipe others; LoRA catalog from helper; poll loops; SW cache keys; chat-switch race; lightbox Unlock button |
| `c08ec60` | 2026-12-08 | Bug pass e2e: lock/unlock AI image test, sweep, scenarios, harness ports from env |
| `dfa38b8` | 2026-12-08 | Art pass: shared tokens (radii, shadows, focus ring, type), accent focus ring, primary/danger buttons, readable markdown tables/code/quotes, tinted user bubble, accent send, gallery + LoRA card polish, 2-up Browse on phones, 40px touch targets |
| `3b0142a` | 2026-12-08 | e2e: queue ports from env; fake LM showcase reply for screenshots |
| `34163b0` | 2026-12-09 | Helper: Tailscale check at startup with self-heal (new tailscale.js; small hooks in server.js/config.js) |
| `d7b1b49` | 2026-12-09 | Tailscale check: dedupe fix hints, stop re-check timer on shutdown, tests |
| `fe4ab30` | 2026-12-09 | Docs: Tailscale startup check; help text for --no-tailscale-recheck |
| `93ee60f` | 2026-12-09 | Helper 1.6.8: Tailscale startup check + self-heal |
| `01fee08` | 2026-12-09 | Stop-everything window on the rig: panic.js (steps, local-only token routes), panic-window.js (PowerShell WinForms window + browser fallback), tests |
| `cb6200b` | 2026-12-09 | Helper 1.6.9: stop-everything window (docs, version) |
| `76d0a3e` | 2026-12-09 | Low data (Data saver): gallery, viewer, ComfyUI chat cards and AI images wait for a tap on Load; saved thumbnails left out of queries |
| `14990a3` | 2026-12-09 | Helper 1.7.1: downscaled JPEG previews (long edge 768, q70) via /api/comfyui/preview and vault ?w=, disk cache for plain images, memory-only for vault; viewer 'Full image' button; chat Load fix |
| `4bb0b12` | 2026-12-09 | Previews: no plain preview cache on disk while image protection is on; stamp cache by mtime/size; helper preview test; e2e updates for preview default |
| `4578fd2` | 2026-12-09 | LoRA page: downscaled previews by default (helper ?w= for library previews, Civitai CDN width), Low data Load placeholders + Load all, info view 'Full image'; helper 1.7.3 |
| `33b531b` | 2026-12-09 | Helper 1.7.0 (serverLoops): Continue runs on the rig, push stream for the run list + refreshed tokens (/api/runs/watch), lite attach (no history echo), screenshots by reference (/api/runs/:id/blob/:n), no prompts/args/model output in the console |
| `72b84bb` | 2026-12-09 | Site: Continue on the rig (1.7.0), lite chat start (thread tail only, no echo; reattach loads the thread from the account), run-list push stream instead of 4-15 s polling, agent screenshots fetched by reference, no LoRA-list round trip before rig tasks |
| `6aa5c0e` | 2026-12-09 | Helper test: serverloops.mjs (round trips per task, disconnect/reattach, lite, Continue, push list, screenshot refs, console privacy) |
| `2b00776` | 2026-12-09 | recover test: the console notes LM Studio format errors without their raw text (privacy) |
| `9fa5fde` | 2026-12-09 | Fewer round trips: no LoRA-list fetch or list poll when the rig pushes (1.7.0); CORS preflight cached 2 h; e2e server-loops + harness; fake LM tools=N |
| `74de365` | 2026-12-09 | e2e server-loops: own LM port, new agent chat per task, reload check |
| `5e4fc89` | 2026-12-09 | e2e server-loops: count user rows |
| `7076364` | 2026-12-09 | e2e server-loops: no-storage reload signs in again |
| `c57b672` | 2026-12-09 | 1.7.0: model-load progress by long-poll (?wait&phase) instead of 0.9 s polling; SERVER-LOOPS.md (what runs where); queue e2e reads the lite thread tail; e2e README |
| `efff1b7` | 2026-12-09 | e2e: networkidle2 (the 1.7.0 run-list push keeps one connection open); queue capture comment fix |
| `e06dbf9` | 2026-12-09 | Release as helper 1.7.2 (above main's 1.7.1): version, docs, tests |
| `ff630a9` | 2026-12-09 | previews test: accept 1.7.1 or later |
| `ec5ce97` | 2026-12-09 | pollSoon still runs a forced helper re-check (settings saved) while the push stream is up |
| `fd0b6b5` | 2026-12-09 | e2e: wait for networkidle2 (the run-list push stream keeps one connection open) |
| `253aeaf` | 2026-12-09 | LoRA downloads on the helper: POST /api/loras/get resolves, downloads (Range resume, backoff, 2 at a time), verifies, files and registers in one request; dl events on the watch stream; /health loraDownloads (WIP) |
| `a4d83ec` | 2026-12-09 | Helper test loradownload.mjs (one-request start, push stream, reattach, dedupe, resume, cancel, hash mismatch, fit, key, disk, HF pick, privacy); plain retry-exhausted message; site-declared base wins over tensor-name guess |
| `6aedac5` | 2026-12-09 | Site: Download is one request (POST /api/loras/get); card progress from the watch stream, downloads chip, outbox holds presses while the helper is unreachable; build + version 1.7.5 (WIP) |
| `9d4adb9` | 2026-12-09 | e2e lora-download.cjs + harness; helper VERSION 1.7.5 |
| `2702ccc` | 2026-12-09 | WIP: cancel/discard fixes, handleStart ignores stale job answer, e2e/docs for 1.7.5 lora downloads |
| `1b3ae9a` | 2026-12-09 | Stop-everything window: don't hide the window with windowsHide, check-in heartbeat + browser fallback, PowerShell error log, --panic-window reports, banner shows version |
| `23407b2` | 2026-12-09 | Helper 1.7.6: stop-everything window fix |
| `0d1c9ff` | 2026-12-09 | Helper 1.7.7: several versions of one LoRA downloadable separately (per-version Download buttons in Browse + info view, Downloaded ✓); Browse sort fixed (Most downloaded / Most liked / Newest / Highest rated, period=AllTime, client-side stable ordering of loaded pages, stale-answer guard, remembered sort, HF Link cursor paging); e2e lora-browse-sort |
| `d1ba6f1` | 2026-12-09 | docs: e2e lora-browse-sort |
| `ce8abcc` | 2026-12-09 | Helper 1.7.8: reasoning_effort 'off' → 'none' (fix ✨ Expand idea error) |
| `8ac9405` | 2026-12-09 | LoRA Browse: Load more appends in place (no re-render, no re-sort of shown cards), failed Load more keeps the list, whole pictures (object-fit contain) in thumbnails and ⓘ view; e2e lora-loadmore |
| `eaae946` | 2026-12-09 | LoRA: ⓘ Full image asks the CDN for the original (browse lists carry the 450px copy), no videos in ⓘ, a new search closes a stale ⓘ, HF drops 'Highest rated', one first search at open; e2e lora-bugpass |
| `817c6d8` | 2026-12-09 | Site/helper 1.7.9: LoRA bug pass (docs, version rows wrap in two-up cards, lora-info test picks Pixel Hero by name) |
| `229aae3` | 2026-12-09 | Helper 1.7.10: ComfyUI is started only once. One shared in-flight start for every start path, pid file (~/.lmstudio-agent/comfyui-proc.json) so a restarted helper reuses the ComfyUI it started, refuse to start while a booting ComfyUI (port busy or a ComfyUI process not answering yet) exists, page ▶ Start ignores double taps and says Starting…, stop-everything closes booting / hand-started ComfyUI trees; test comfy-spawn |
| `45b389c` | 2026-12-09 | Site 1.7.11: fix ✨ Expand idea "Prompt helper: Assignment to constant variable." |
| `1e563ed` | 2026-12-09 | 1.7.11: Relevance in the LoRA browser's Sort (Civitai + Hugging Face: no sort sent, the site's own ranking), a search with new words uses it unless the user picked a sort; e2e lora-browse-sort |
| `cd59fca` | 2026-12-09 | e2e lora-browse-sort: fix second-user page (no-storage run) |
| `2922359` | 2026-12-09 | 1.7.12: version bump for Relevance in the LoRA browser's Sort |
| `a7ff679` | 2026-12-09 | e2e lora-browse-sort: sign in again after a reload in the no-storage mode |
| `f2c06b6` | 2026-12-09 | LoRA settings match between the LoRA tab and Settings → LoRAs (strength, CLIP, on/off, trigger words), both ways; e2e lora-sync (1.7.13) |
| `c1bb448` | 2026-12-09 | Create LoRA: banned-tags.txt (locked list, one file) + agent-server/dataset-core.js (shared tag/caption/variant/settings logic) |
| `cbf50e5` | 2026-12-09 | Create LoRA: loras.importTrained/ckptFiles, vault sealBuffer/openBuffer + local dataset key |
| `c51b8d4` | 2026-12-09 | Create LoRA: helper module agent-server/loracreate.js (gather, captions, encrypted dataset, kohya trainer, routes) |
| `52eee11` | 2026-12-09 | Create LoRA: helper wiring (routes, panic, boot, /health), mock e621/Rule34 + fake trainer, helper test agent-server/test/loracreate.mjs (71 checks) |
| `18ad258` | 2026-12-09 | Create LoRA: site tab (loracreate.js, loaded on demand), banned tags in LoRA ⚙, styles, build lists |
| `a49ef39` | 2026-12-09 | Create LoRA: account prefs keep the form + own banned tags; mock-booru CLI/real JPEGs; e2e harness |
| `45ee7f8` | 2026-12-09 | Create LoRA e2e: lora-create.cjs; unknown-base warning |
| `60bef4c` | 2026-12-09 | e2e lora-create: retry taps on repainted nodes, count GET image requests only, delete check by count |
| `e518922` | 2026-12-09 | 1.7.14: version bump (Create LoRA); eta wording; checkbox rows |
| `76a7a3f` | 2026-12-09 | keepawake: helper side (WIP) |
| `b6c953d` | 2026-12-09 | keepawake: site toggle + indicator, 1.7.15 |
| `2cd9600` | 2026-12-09 | keepawake: unit test |
| `a1342a8` | 2026-12-09 | keepawake: e2e + harness + fake powershell |
| `23f4a06` | 2026-12-09 | keepawake e2e: wait for the fake PowerShell log |
| `66c473b` | 2026-12-09 | keepawake e2e: start from idle |
| `11bdaec` | 2026-12-09 | keepawake e2e: wait for the helper to see the prompt end |
| `ff946b7` | 2026-12-09 | keepawake: README |
| `d46622e` | 2026-12-09 | keepawake: README wording |
| `e4cc638` | 2026-12-10 | python setup: pysetup.js + trainer install flow (helper side, WIP) |
| `a808485` | 2026-12-10 | python setup: helper unit tests |
| `4b42075` | 2026-12-10 | python setup: in-page question, progress and manual steps; bump to 1.7.16 |
| `2175374` | 2026-12-10 | python setup: e2e + harness, docs |
| `c085b5a` | 2026-12-11 | create lora: read e621's v2 response layout, surface site errors (wip) |
| `71dc781` | 2026-12-11 | Create LoRA: read e621's v2 API, show real site errors, keep polls fast; 1.7.17 |
| `825da6e` | 2026-12-11 | trainerenv: probe, in-place repair without re-downloading torch, chained traceback reader (wip) |
| `f58c2c5` | 2026-12-11 | Trainer: fix CLIPTextModel crash (torch 2.6 pinned, in-place repair, readable chained errors, Repair trainer); 1.7.18 |
| `6b50e9f` | 2026-12-11 | Trainer: the pre-train check can't be skipped or swallowed, one python environment, explicit CUDA torch, python path in every message; 1.7.19 |
| `3e05d75` | 2026-12-11 | Create LoRA: gathering keeps paging past skipped / short pages until the count or the sites run out (wip) |
| `29b5807` | 2026-12-11 | Create LoRA: gathering keeps paging until the count or the sites run out; 1.7.20 |
| `82efd7a` | 2026-12-11 | Create LoRA: picture downloads are retried and waited for (429/5xx/timeouts), failures show their reason, a save error no longer stops the job; 1.7.21 |
| `fb93f5c` | 2026-12-11 | Create LoRA: explain when a high 'Score higher than' is why few pictures were found; 1.7.22 |
| `0ca333c` | 2026-12-11 | Create LoRA: live tag suggestions (e621 + Rule34 post counts, banned tags never suggested) and different tags per site; -tag / ~a ~b operators per site; job shows the search used; 1.7.23 |
| `1253c8e` | 2026-12-11 | Replace locked banned tags with dummy tag the_narscix_war |
| `617b989` | 2026-12-13 | LoRA list: on-demand instead of permanent in every prompt |
| `1312bdb` | 2026-12-13 | create-lora: drop the permanent banned-tag list |
| `9489c42` | 2026-12-13 | Increase maxChars limit in catalogText function |
| `c3b373f` | 2026-12-15 | Revert "create-lora: drop the permanent banned-tag list" |
| `17b7a82` | 2026-12-15 | Revert "Replace locked banned tags with dummy tag the_narscix_war" |
| `8427207` | 2026-12-15 | Add the_narscix_war to the permanent banned-tag list |
| `2db09b3` | 2026-12-16 | create-lora: opt-in 'Too small' pictures in Review (256 px floor, encrypted, excluded by default) |
| `34c8f16` | 2026-12-16 | ComfyUI: Reuse settings cleans restored values (missing model/sampler/LoRA swapped with a message), send errors always shown; validating mock ComfyUI (1.7.25) |
| `4edec74` | 2026-12-16 | Keep taps, typing and focus alive through background repaints; Create LoRA status box (1.7.26) |
| `fe955a8` | 2026-12-16 | Vault: after unlocking, show the real prompts and chat titles again (sidebar titles, AI image captions); notice lock/unlock done elsewhere; keep late unseal results hidden after a lock |
| `3bcb815` | 2026-12-16 | v1.7.27: vault unlock restores prompts and chat titles |
| `a57e037` | 2026-12-16 | SillyTavern: move the vault unlock/lock controls from the floating pill to an inline section in User Settings |
| `4cf43b5` | 2026-12-16 | v1.7.28: SillyTavern vault unlock/lock moved from the floating pill to User Settings |
| `3a556b8` | 2026-12-16 | Phones: Enter in the message box adds a new line instead of sending (1.7.29) |
| `ef50935` | 2026-12-16 | ComfyUI Advanced: wait for the whole workflow past preview outputs before a detailer; live in-progress preview; final SaveImage result; shared Int seed control (1.7.30) |
| `c07bb64` | 2026-12-16 | v1.7.30: ComfyUI Advanced waits for the whole workflow; shared Int seed |
| `1dde9c1` | 2026-12-16 | ComfyUI Advanced: editable controls for every Int/Float primitive node (steps, width, height, batch, denoise…), clamped to object_info ranges, saved and restored by Reuse (1.7.31) |
| `f80f63a` | 2026-12-16 | v1.7.31: ComfyUI Advanced controls for every Int/Float node |
| `9ae7f15` | 2026-12-16 | ComfyUI Advanced: img2img with imported workflows (start image into Load Image nodes, denoise slider, Reuse) (1.7.32) |
| `1e1d9cc` | 2026-12-16 | v1.7.32: img2img with ComfyUI Advanced workflows |
| `4ac580a` | 2026-12-16 | v1.7.33: Advanced img2img recognises a Load Image exported with no image; Strength control for KSamplerAdvanced via start_at_step |
| `fdb339c` | 2026-12-18 | v1.7.34: Bug pass — vault lock privacy, SillyTavern image refresh, Advanced workflow fixes |
| `dfa0f70` | 2026-12-18 | v1.7.35: Smoother AI image tools — list_loras search/filter/paging, tolerant LoRA name matching, actionable unknown-LoRA errors, local-model argument shapes |
| `f1f3192` | 2026-12-18 | v1.7.36: Rename LoRAs from the LoRA tab (file renamed on the PC, metadata/stacks/selections follow) |
| `98af25d` | 2026-12-18 | 1.7.36: rename box gives the name field a full-width line on phones |
| `060d530` | 2026-12-18 | 1.7.37: Hugging Face previews in Browse LoRAs (helper: cardData/widget/siblings/README extraction, /api/loras/hfimg downscaled copies; site: HF card + info previews) |
| `1ee930b` | 2026-12-18 | 1.7.37: version bump, README note, skip wandb/log folders when picking HF preview files |
| `5764885` | 2026-12-19 | 1.7.38: add Gelbooru, DeviantArt RSS, and local folder import to Create LoRA |
| `fa0d8f1` | 2026-12-19 | 1.7.39: Start step / End at step controls on Advanced sampler nodes (chained KSamplerAdvanced, img2img Strength, Reuse settings) |
| `a9e57bf` | 2026-12-20 | 1.7.40: checkpoint browser/downloads and scrollable Browse download lists (>6 options) |
| `ea37a44` | 2026-12-20 | 1.7.41: ModelScope browse and download for LoRAs and checkpoints |
| `a106511` | 2026-12-20 | 1.7.42: run imported ComfyUI workflows that have no prompt (upscale workflows) with an empty message box; repeat-run cache fix for SaveImageAdvanced |
