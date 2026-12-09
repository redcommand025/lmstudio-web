# What runs where (helper 1.7.7, `/health` → `serverLoops: true`, `loraDownloads: true`)

The site is a thin client on a slow link: on the rig path a task is **one request to start it and one stream to
watch it**. Everything multi-step runs on the helper and keeps going when the phone drops off. Older helpers (no
`serverLoops`) get the old behaviour, unchanged.

## On the rig (helper)

| Work | Since | Notes |
|---|---|---|
| Chat reply: model call, retries, history lookback + memory tools | 1.2 | `POST /api/runs {kind:"chat"}` → `GET /api/runs/:id/events?after=N` |
| Long-chat prompt building, compaction, summaries, memory suggestions | 1.2.4 | reads the thread, summaries and memory from the account itself |
| Agent tasks: model → tool → result → model loop, approvals wait on the rig | 1.2 | approvals are `POST /api/runs/:id/approve` |
| `generate_image`: LoRA choice + one trigger each + one LoRA per character, ComfyUI queue, progress, vault, gallery row | 1.6.5 | stream carries ids/URLs, never image bytes |
| **Continue** a cut-off reply | **1.7.4** | `cont: {id, base}`; appended to the same message (PATCH) |
| **Run list + refreshed login tokens pushed** | **1.7.4** | `GET /api/runs/watch?user=` (SSE, ~25 s heartbeat); replaces 4–15 s polling of `/api/runs?user=` + `/api/session` |
| **Lite start/attach** | **1.7.4** | chat sends only the last 6 messages (the rig reads the rest from the account); `?lite=1` stops `init` echoing the history back |
| **Screenshots by reference** | **1.7.4** | `imgRefs: true` → `{image:{ref:"/api/runs/:id/blob/:n", bytes}}`, fetched only when shown (>300 KB: tap to load) |
| **LoRA list for `generate_image` in agent tasks** | **1.7.4** | the page no longer fetches it before starting a rig task |
| **Model load progress** | **1.7.4** | `GET /api/model-jobs/:id?wait=20000&phase=P` answers on a phase change instead of every 0.9 s |
| CORS preflight cached 2 h (was 10 min) | 1.7.4 | fewer OPTIONS round trips |
| **LoRA download = one press** | **1.7.5** | `POST /api/loras/get {src,id,versionId?,hfFile?,ckpt?,base?,categories?,clientId?}` — the rig picks the version, downloads (Range resume, retries, 2 at a time), checks size + SHA256, files it with metadata, trigger words and preview, adds it to the category, refreshes the image tool's LoRA list. No file bytes or metadata through the page; keeps going when the phone is gone |
| **LoRA download progress pushed** | **1.7.5** | `{type:"dl"}` events on `/api/runs/watch` (full job on a state change, `{id,state,got,total,speed}` at most 1/s, a snapshot on connect); polling `/api/loras/jobs` only on helpers without `loraDownloads` or when the stream is down |
| Held press while the helper is away | 1.7.5 | outbox kind `lora` (same `clientId`, sent once on reconnect; the helper dedupes by `clientId`, version and hash) |

Reattach: the stream resumes from the last event the page saw (`?after=N` / `Last-Event-ID`); the run never depends on
the page. The outbox re-sends a message that never got an answer with the same `clientId`; the helper returns the run it
already started (`deduped: true`).

## Still in the browser (and why)

- Rendering, the gallery viewer, input — by design.
- **In-tab fallback loops** (chat, agent, image tool) when the helper is older or LM Studio isn't reached through the
  helper (a separate LM Studio URL) — backward compatibility.
- **ComfyUI-mode prompts** (your own image prompts in ComfyUI mode): the page queues the workflow (`/comfyui/prompt`),
  progress comes over ComfyUI's websocket (already pushed), the vault holds results. Not a model loop; 2–3 requests per
  image. Candidate for a later move.
- **LoRA download progress** (older helpers only, or while the push stream is down) polls `/api/loras/jobs` every 1 s (3 s on a slow link) while the Downloads tab is open. With 1.7.5 it is pushed.
- **Agent task start** still uploads the agent history (the helper doesn't read agent history from the account yet).
- ✨ Expand idea: one model call (retries only on an error).

## Privacy

The helper console never shows prompts, tool arguments or model output (LM Studio format errors are logged by size
only). Locked AI images stay in the vault; the stream only carries their ids.
