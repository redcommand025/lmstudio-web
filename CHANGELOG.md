# Changelog

All notable changes to [LM Studio Web](README.md). Newest first.

Entries from 1.6.1 to 1.7.42 are the detailed release notes that used to live in the README, kept word for word. Earlier versions had no separate release notes: the next part keeps the feature descriptions the old README carried for them (also word for word), and the last part lists every commit from the git history.

## 2.13.3: Kokoro install on unsupported Python, and labeled Story setting buttons

- Rig voice and voice-clone installs no longer depend on the system `python`. The helper creates a Python 3.12 environment with uv, and rebuilds an existing voice environment when its Python is outside 64-bit 3.10–3.13. That was the Windows failure: pip could not install kokoro-onnx because the system Python had no matching wheels.
- If `python` is missing or unusable, the helper tries the `py` launcher and `python3`, then a PATH `uv`, then the official standalone uv release.
- Install logs are split into lines and keep the end of long error text, so package names are not cut off.
- Story settings Mature content, Plot director, voice engine, and voice reading mode are labeled segmented buttons. The selected option is highlighted, and the buttons wrap on mobile.
- Needs a helper restart and a page refresh.

## 2.13.2: Background model default and small-model extraction

- Added **Default background model (all stories)** in 📜 Story Mode settings. It is saved on the account and applies to every story whose own Background model is **Use default**. A story can still pick a specific model, or **Same as chat** to opt out.
- Loading a second model does not change background work by itself. Existing stories had no Background model saved, so they kept using the chat model.
- Fixed deferred background story updates that dropped the background model and ran on the chat model.
- Fixed the next reply cancelling a still-running parallel background update after the short grace period, and stopped a deferred parallel update from blocking the next reply.
- Single-character background calls now use the background model too.
- Raised the story-extraction output budget from 420 to 1100 tokens and gave parallel background updates a longer timeout. Qwen3 4B extraction was being cut off at 420 tokens, so later turns failed to save needs, moods, and inner state.
- The extraction parser now repairs truncated JSON and a few broken key quotes from small models.
- Needs a helper restart and a page refresh.

## 2.13.1: Roleplay Voices (Kokoro-82M rig voices, Built-in fallback & opt-in Voice Clone)

- Added three voice engines selectable globally in 📜 Story settings or per character in the Character Editor:
  - **Rig voices (Kokoro-82M ONNX):** 54 preset voices with speed & pitch controls, installed on demand from the UI (~330 MB disk, ~0.5 GB RAM/VRAM).
  - **Built-in (`speechSynthesis`):** free, instant, offline browser voices; automatic fallback whenever the rig or rig TTS is unavailable.
  - **Custom voice (clone, F5-TTS):** optional heavier rig model (~1.2 GB disk, ~3 GB VRAM or CPU fallback), installed only when the user opts in; uploaded reference clips are stored AES-GCM encrypted under Privacy Lock and ephemeral temp files are wiped immediately.
- Added a **▶ Play / ⏹ Stop** button on each character message, optional **Auto-read** mode, reading modes (**Read everything**, **Dialogue only**, or **Dialogue + narrator voice**), and **Skip private thoughts** (on by default).
- Added a per-character Voice Picker with live **▶ Preview voice** in the Character Editor.
- Helper exposes `/api/tts/status`, `/api/tts/install`, `/api/tts/speak`, and `/api/tts/logs` behind the helper token with a low-priority FIFO queue that yields during active LM generation and returns compact MP3/Opus audio cached in memory only.
- Needs a helper restart and a page refresh.
## 2.13.0: Character expressions (mood-mapped portraits)

- Added SillyTavern-style **Character Expressions** in the Character Editor: upload portraits per emotion (neutral, joy, sadness, anger, surprise, fear, love, and more) or import a SillyTavern expression sprite `.zip` pack.
- Automatically maps each character's current inner-state mood to the closest available expression sprite and displays it on their messages with lazy-loaded 256px thumbnails for fast mobile/slow-connection loading.
- Optional opt-in **Generate missing (ComfyUI)** action inside the Character Editor (never automatic) routed through the existing locked ComfyUI banned-tag path.
- When Privacy Lock is active, expression sprites are stored AES-GCM encrypted (never plaintext) and decrypted in memory only while unlocked.
- Needs a page refresh.
## 2.12.5: Plot director (subtle pacing & setup/payoff)

- New per-story **Plot director** setting in 📜 Story settings with Off / **Subtle** (default) / Active strength and configurable cadence (default every 4 turns).
- Runs a lightweight background pass (using Background model when set) that plans tension, pacing beats, and setup/payoff threads from story state and feeds a short hidden direction note to the next speaker or narrator without ever overriding character agency.
- Shows the current Plot Director note in the scene header in **Author View** (hidden in Character View and under Privacy Lock).
- Needs a helper restart and a page refresh.
## 2.12.4: Long-term memory recall for long chats

- New per-story **Long-term memory recall** toggle in 📜 Story settings (default ON).
- When older messages are trimmed out of the prompt in a long chat, Roleplay scores trimmed witnessed messages and character memories in memory using lightweight keyword, entity, recency, and importance scoring (with optional cosine similarity when embeddings are supplied) and injects the top few as a compact `[Remembered moments]` block.
- Strictly respects each character's private witnessed space (characters never recall whispers or scenes they were absent from) and honors Privacy Lock with zero plaintext written to disk.
- Needs a helper restart and a page refresh.
## 2.12.3: Goal retirement and parallel CPU background model

- **Goal retirement:** Story extraction now nudges the model to mark fulfilled or obsolete scene goals `done`/`failed` (including on scene shifts). Stale short-term/scene goals automatically expire after 8 turns without progress (or 4 turns after a scene shift), and active goals are capped at 3 short-term and 3 long-term per character.
- **Parallel CPU background model:** When Background model is set to a different model than the chat model (for example, Qwen3-4B running CPU-only with GPU offload 0 in LM Studio), background story updates now run in parallel instead of blocking the next reply beyond a short grace window. Same-model chats keep the serialized order.
- Trimmed extraction and seeding character snippets further for faster CPU prompt processing, and added an in-page CPU-only tip under the Background model setting.
- Needs a helper restart and a page refresh.
## 2.12.2: Narrator reliability on reasoning models

- Raised the narrator minimum token budget to 1,200 tokens so reasoning models have room for both thinking and prose.
- If a narrator turn still burns its budget inside `<think>` with no visible prose, the helper retries once with reasoning disabled (`noThink`) and a higher budget, and falls back to extracting clean prose from an unclosed `<think>` instead of returning an empty reply.
- Needs a helper restart and a page refresh.
## 2.12.1: Faster turns with optional Background model

- New per-story **Background model** setting in 📜 Story settings. Default is **Same as chat**, or pick any model from LM Studio on your rig (listed via LM Studio native API with Loaded / Not loaded status).
- Selecting an unloaded model shows an in-page warning that LM Studio will load it into VRAM on the next background call.
- Background tasks (story extraction, memories, goals, seeding, relationships, speaker decisions, follow-up checks, summaries, and world events) route to the Background model while main replies, narrator turns, silent thoughts, and draft revisions stay on the chat model.
- Trimmed background prompt windows and token budgets and enabled no-think mode on direct utility calls so turns finish faster.
- Needs a helper restart and a page refresh.
## 2.12.0: Mature content setting for Roleplay

- New per-story **Mature content** setting in 📜 Story settings, with three options: Off, When it fits the scene, and Explicit. The default is **When it fits the scene**, for new and existing stories alike (a story with no saved value uses the default).
- When it fits the scene and Explicit let characters be explicit and graphic, including sex, violence, and crude language, when the scene and their personality lead there. Scenes are described vividly and directly, with no euphemism and no fade-to-black. Each character stays true to their card: temperament, desires, boundaries, pacing, and voice. A shy character stays shy and a dominant one stays dominant, and characters may want, initiate, hesitate, or refuse as a real person with that personality would. Sexual content is never forced where it does not fit, and consent and relationship dynamics stay consistent with the characters.
- Off keeps intimacy, violence, and language non-explicit and fades out of sexual scenes.
- The guidance is added to the main roleplay prompt, group turns, Separate Character Chats, and narrator turns.
- Hard rule in every mode, for sexual content only: sexual content only ever involves adults (18+). Minors and childlike characters are never put in sexual content or sexualized, and adult characters' sexual or explicit moments happen apart from them. Child characters, such as family members or kids in a town, still exist, talk, and act normally in non-sexual roles; they are never refused, removed, aged up, or sanitized. If a card's age is ambiguous and the scene is sexual, the characters involved in that sexual content are treated as adults.
- Image generation and the locked banned tags are unchanged.
- Needs a helper restart (the helper builds group, private-chat, and narrator prompts) and a page refresh.
## 2.11.2

- Fix: private character chat summaries and private-chat draft revisions failed with `this._lmCompleteShort is not a function` (the helper method was never defined since 2.9.0). Added it, with reasoning disabled so reasoning models return text. Needs a helper restart.

## 2.11.1: Roleplay uses the model's loaded context, lorebook entries stop firing unprompted, and Relationships update from chat

- **Context size:** Roleplay read a model field that does not exist (`max_context_length` on the page's model list), so every prompt was budgeted at 8192 tokens even when the model was loaded with a much larger context. The page and the rig helper now use the context length the model is actually loaded with (LM Studio's native model info, loaded length preferred over the maximum). A new per-chat **Context size** setting in Story Mode settings defaults to Auto (the loaded length); a smaller value limits prompts and is capped by the loaded length. The helper re-checks the loaded length itself, so older pages that still send 8192 are corrected too.
- **Lorebook triggers:** entries marked constant no longer seed recursive scanning, so background lore no longer pulls in a chain of related entries nobody mentioned. Plain-word keys marked as regex now honor "match whole words" (so "bond" no longer matches "bonds"). The character card, persona, and scenario are no longer scanned for keys, and Separate Character Chats scan the recent main-chat turns instead of private perception entries. The Prompt Inspector's token/lorebook info now has a "Why lorebook entries fired" list showing each active entry's reason and matched key.
- **Relationships:** the Relationships tab stayed empty because background story updates saved each character's evolving opinions only in their inner state and never wrote the chat's relationship list. Story updates now mirror those opinions into Relationships (marked automatic; notes you edit yourself are never overwritten), the tab shows them immediately, and saving relationships you edited or accepted writes them back into that character's opinions.
- **Suggest from Chat:** the button appeared to do nothing because its result messages were shown as toasts hidden behind the Roleplay dialog, and on reasoning models like Qwen the request let the model think with only 240 tokens, so it often returned no answer. The request now turns thinking off, allows more room, and times out cleanly, and loading, result, empty, and error messages appear inside the Relationships tab.

## 2.11.0: Deep character minds, natural card-grounded expressiveness, and silent thought-only turns

- **Expansive character minds:** each character's private mind now tracks card-derived baseline temperament, current feeling with intensity (1–5) and cause, lingering feelings from earlier events, worries, hopes, fears, desires, personal plans, evolving opinions about others, body/sensory awareness tied to needs, and a rolling recent thought stream — updated automatically inside the existing background story extractor (zero extra LLM calls) and inspectable/editable in the Character Minds modal.
- **Natural, card-grounded expressiveness & full agency:** moods naturally drift back toward each character's card baseline (e.g., joyful, guarded, dry) over quiet turns instead of flattening to neutral/calm, while keeping expressiveness organic rather than forced or catchphrase-heavy. Stripped restrictive/timid phrasing from Roleplay prompts so characters act with full personhood and autonomy (keeping all existing safety locks intact).
- **Richer private character chats:** Separate Character Chats now encourage a natural 2–5 sentence internal monologue inside `<thought>…</thought>` reacting to what happened, body/mood, memories, and plans, and record thoughts into the character's mind.
- **First-class silent / thought-only turns:** characters can now choose to think or react internally without speaking or acting visibly (`<silent/>` or `<pass/>` alongside `<thought>` in both shared and separate-chat modes). Silent thoughts are saved to their private mind/chat and surfaced in Author view without posting dialogue or triggering the empty-reply retry/notice or bleed regenerate. The turn scheduler can also request up to 2 low-priority, cheap private thought beats (`thinkers`) after active speakers finish so characters can process a beat without blocking anyone from speaking.
- **Anti-looping & latency fixes:** improved action-tic detection to catch paraphrased stem loops (e.g., repeating the same physical beat with synonym verbs), passed active goals to the background extractor so completed short-term goals are actually marked done, fixed Qwen3.8 empty Narrator replies by disabling thinking on the empty-reply retry (`soft_off: true`), and deferred background story extraction to once at the end of multi-speaker turns (cutting ~25–40s per multi-speaker turn).

## 2.10.1: Roleplay no longer fails with “already has a run in progress”

- **Roleplay run collision:** a new Roleplay reply no longer fails with “This conversation already has a run in progress.” If the previous reply is still running on the rig (the page lost the event stream, or the page was reloaded), the helper queues the next Roleplay run for that chat and runs it after the current one. Older helpers that still answer 409 are retried with a short backoff, and that case is not shown as a generation failure.
- **Dropped streams:** if the Roleplay event stream ends before the run’s end event, the page reconnects while the run is still active instead of unlocking the composer early.
- **Reload:** opening a Roleplay chat reattaches to a reply that is still running on the rig.

## 2.10.0: Living character personality, inner state, and autonomy in Roleplay mode

- **Per-character inner state:** each character's private space now tracks structured `inner` state — current feeling with cause, what they want right now, what they're hiding/holding back, and their current read on other characters. Updated automatically by the background story extractor (zero extra LLM calls), rendered into both shared-chat and Separate Character Chats prompts, and editable in the Character Mind inspector.
- **Auto-seed starting goals & secret (`seedStartingGoals`, default ON):** when a chat starts or a character first joins with empty goals and secrets, the engine seeds 1–2 long-term goals, 1–2 immediate scene goals, a fitting secret (if implied by the card/scenario), and initial inner state so characters begin every scene with concrete wants and stakes.
- **Living character autonomy & voice anchors (`characterAutonomy`, default ON):** injects concise voice anchors (temperament + dialogue samples from the character card), anti-assistant autonomy rules (permission to disagree, refuse, deflect, guard secrets, and act without polling the user), show-don't-tell emotional guidance, behavioral need cues, and automatic recent action-tic anti-repetition.
- **Separate Character Chats prompt fix:** fixed a bug where Separate Character Chats (`buildPrivateChatPrompt`) did not inject Story Prose Rules or the story's `needsConfig`/relationships into the character space (which previously caused POV slips and thin 1-line summaries), and strengthened the `<thought>`/`<reply>` turn instructions.
- **Background JSON calls on reasoning models:** disabled thinking (`reasoning_effort: "none"` + `/no_think` with fallback) and raised timeouts on helper-side Roleplay utility calls (story extraction, character seeding, speaker/follow-up checks) so reasoning models like Qwen3.8 no longer time out before saving extracted moods, needs, goals, and memories.
- **New sampler preset:** added **Living Characters** (`temperature: 0.9`, `min_p: 0.06`, `repeat_penalty: 1.13`) for expressive, less-repetitive character replies.
## 2.9.0: Separate character chats in Roleplay mode

- **Per-character private chats:** new opt-in per-group setting ("Separate character chats", OFF by default) in Group Settings and Section 8 of ✨ Natural, with help subtitles explaining the LM Studio prompt-cache speed tradeoff. When enabled, each character gets their own isolated private perspective log (`rp_private_chats` and `rp_private_messages` with per-user RLS).
- **Isolated turn execution:** on a character's turn, the prompt is built strictly from that character's card, private mind/memories, rolling private summary, and witnessed perceptions (`[Scene]`, `[Heard]`, `[Whispered to you]`) — never other characters' cards, private spaces, or thoughts. The character thinks privately inside `<thought>…</thought>` and writes their outward reply inside `<reply>…</reply>` (with fallback parsing); only the clean outward reply is posted to the main chat and propagated to other witnessing characters' private chats (respecting whispers, asleep, unconscious, distant, and absent states).
- **Optional draft & revise pass & rolling summaries:** optional self-review pass (off by default) lets a character revise their draft before posting and records discarded drafts; rolling summaries trim private chats once they exceed a configurable token budget (default 2400) inside the serialized chat slot so max LM concurrency remains 1. Works in both helper background runs and the direct browser path, and seeds from existing witnessed history when enabled on a group with history.
- **Author-view private chat tabs & Inspector:** in Author view, a horizontally scrollable tab strip opens each character's read-only private chat showing perceptions, whispers, private reasoning, recalled memories, discarded drafts, and rolling summary. Hidden in Character view and under Privacy Lock. Inspector displays the active private chat badge and exact isolated prompt.
- **Retuned character jump-ins:** non-addressed characters now only jump into follow-up chains when they have a concrete medium/high stake (addressed, group question they'd answer, touches their goals/secrets/relationships/needs, disagreement/emotion, or genuinely new info). Default Conversation flow lowered to 35 (base chance 0.42), mundane lines hand back to the user, short acknowledgement/echo filler replies are silently discarded, 1:1 chats never run follow-ups, Separate Character Chats can return `pass` in their own private chat, and Inspector displays each candidate's stake & reason.
- **Strict chat-template safe:** all private-chat prompts (turns, draft/revise, rolling summaries) run through the shared `normalizeChatMessages` normalizer so only one leading system message is ever sent.

## 2.8.2: Roleplay works with strict model chat templates

- **System message order:** every Roleplay request, in the browser and in the helper, now sends exactly one system message at the beginning. Author's notes, lorebook entries, depth prompts, summaries, scene events, and other later notes are sent as bracketed user messages, and user and assistant turns alternate. The identity reminder is sent at the end as user content.
- **Automatic retry:** if a model reports that a system message must be at the beginning or that conversation roles must alternate, the request is retried once with strict formatting, and that model keeps using strict formatting until the page or helper restarts.

## 2.8.1: Group characters keep their own identity; empty replies are retried

- **Characters no longer answer as each other:** in group chats, only the current speaker's own earlier lines are sent to the model as assistant turns. Other characters' lines are sent as user turns and still start with that character's name, so the model no longer treats them as its own previous writing. Every group prompt also says "You are <name> only. Write only <name>'s next reply. Never write as <others>." and ends with a reminder to write that character's next reply. This applies to Chat Completion and the instruct templates, in both Swap and Join-all card modes, in the browser and in the helper.
- **Unknown speakers:** a past reply with no stored speaker name is no longer labeled as the current character.
- **Empty replies:** a reply that contains only reasoning or a private thought (for example a collapsed "Thought process" with no text) is retried once with more room and reasoning turned off. If it is still empty, it is not saved and does not count as that character speaking; a notice with a Retry button is shown instead. Earlier empty turns are also left out of later prompts, so the next character does not continue from a dangling name.
- **Written as someone else:** if a group reply opens by narrating another present character as the subject, or starts with another character's "Name:" label, it is regenerated once with a stronger identity reminder. This check can be turned off in the Natural drawer ("Regenerate replies written as another character"). If a reply still starts with another character's name label after that, it is attributed to that character.
- **Similar names:** speaker-name matching no longer maps an ambiguous prefix such as "An" to the first of "Ann" and "Anna".

## 2.8.0: Command autocomplete, character follow-up conversations, queued messages

- **Slash-command autocomplete:** typing `/` at the start of the Roleplay composer opens a compact list of every command with its syntax and a short description. The list filters as you type. After a command is picked, the popup shows the syntax for the current argument and suggests character names (and `all` where supported) or the allowed values. On desktop, arrow keys move and Tab or Enter accepts while the popup is open; Esc closes it. On phones, Enter still inserts a new line and tapping a row accepts it. The popup sits above the storage notice so taps reach it on devices without storage.
- **Characters keep talking:** after a character finishes a reply in a group chat, other present, awake, unmuted characters can answer without user input. A cheap model call judges conversational momentum (open questions, direct address, tension, new topics, emotional beats versus resolved or winding down). A character who is directly addressed always answers. Decay (default 0.8 per earlier reply by that character) only applies when momentum is low or the talk is repetitive, and resets on a new topic or event. A hard cap (default 12 replies) ends the chain after the last complete reply. The Natural drawer has a Conversation flow slider (Wind down sooner to Keep talking longer) plus advanced knobs, and the Prompt Inspector shows the momentum, reason, and each character's chance, roll, and decision.
- **Queued messages:** while characters are replying, you can type and send. The message waits in a pill ("Queued — will send after … finishes") with Edit and cancel, and posts right after the current reply, cancelling further follow-ups. Several queued messages stay in order. Stop stops the replies but keeps queued text.
- **One job at a time per chat:** character replies, speaker and follow-up decisions, queued messages, and story updates run one at a time. Each has its own AbortController, so a story update can no longer be aborted by the next reply ("story extraction skipped: this operation was aborted"). When a story update is due, it runs right after the current reply finishes and before the next chained reply or queued user message, as one batched call with a 60 second timeout; if it times out or fails it is deferred and retried in a later slot. The queue indicator shows "Updating story… then Bram" while this happens. Stop cancels the running job and pending chain replies, keeps queued messages, and reschedules a pending story update.

## 2.7.2: Help subtitles across editors and settings

- **Character and group editors:** the Create/Edit Character and Create/Edit Group editors show a short subtitle under each field and section title explaining what it does and how to use it. Turn order and join mode options each have their own explanation.
- **More editors and settings:** short help subtitles also appear in Roleplay personas, lorebooks, Natural, Story, Minds, State, prompt and memory panels, and in Chat, Agent, image, video, music, LoRA, privacy and Gallery settings.
- Subtitles are linked to their controls for screen readers and wrap on small phones.
- **Switching out of Roleplay:** leaving Roleplay restores the normal chat view and removes Roleplay messages and open panels, so Chat, Agent, and other modes continue to work.

## 2.7.1: Declutter mobile mode

- **Roleplay on phones:** the toolbar pills (User, Lorebooks, Story, Story Mode, Minds, State, Natural, Prompt, Inspect, Scene) and Group settings move behind one ⋯ button that opens a bottom sheet. Member chips stay on one sideways-scrolling row with Auto, and the scene header is one compact row that expands on tap to show Author/Character view, +1h, and edit.
- **Message actions:** Edit, Branch, Continue, Pin, Hide, scene image, and Delete sit behind a per-message ⋯ on mobile. Swipes stay visible.
- **Drawers:** Roleplay panels open as full-height bottom sheets with a clear close button.
- **All modes on mobile:** the "Enter for a new line…" hint under the composer is hidden, and the token meter row is slimmer. The no-storage notice no longer covers the open sidebar.
- **Fix:** refreshing the model list while Roleplay is showing no longer raises a "Cannot set properties of null" banner, because Roleplay replaces the empty-state hint.
- Desktop layout is unchanged. Nothing was removed; every control stays reachable within two taps.

## 2.7.0: Story Mode & Private Character Minds in Roleplay mode

- **Narrator mode (off by default):** optional narrator voice writes each turn as third-person story prose weaving setting, actions, and dialogue while treating the user's message as their character's action and never leaking private thoughts or unslipped secrets.
- **Scene header & time skips:** compact header bar tracking location, time/date, weather, and present/impaired characters, with `/location`, `/time`, `/weather`, `/scene`, and `/skip <duration>` commands (inserting scene-break markers and advancing needs).
- **Expanded Character Goals & Private Minds (`🧠 Minds`):** each character has an isolated private space holding long-term & short-term goals (with evolution & conflict tension), hidden secrets (with slip risk under stress/pain/arousal), shifting mood, proactive unprompted actions, episodic memories (importance scoring, fading, relevance recall with budget in `rp_character_memories`), beliefs (supporting lies & rumors), and knowledge files about other characters.
- **Configurable per-story Needs system:** customizable per story with presets and a built-in two-group default preset — **Resources** (Health, optional per-character Mana, Stamina) and **Needs** (Pain, Arousal, Fatigue, Stress, Hunger, Thirst, Bladder, Bowels) — shifting with events and time skips and injected as compact behavior guidance.
- **Perception limits & whispers:** `/whisper <char> <text>` reaches only its target; `/state <char> <present|absent|asleep|unconscious|distant>` prevents sleeping, unconscious, or distant characters from witnessing scenes; per-character lorebooks trigger strictly for their owning character.
- **Story State, World Events, On-the-fly NPCs & Prose Rules:** `📦 State` panel for inventory, injuries/conditions, key facts, and auto-discovered NPCs (saved to a chat lorebook with one-click Promote to Character); unprompted world events (`/event`); editable Prose Rules with presets; **Author View vs Character View** toggle; combined cheap extraction call running inside rig helper background runs; and upgraded Inspector showing extraction results, recalled memories, beliefs, and needs guidance.

## 2.6.0: natural group conversations in Roleplay mode

- **Model-chosen speaker ("Natural (smart)"):** new default group turn mode uses a short, low-temperature LM call (with fuzzy name matching and rule-based Natural fallback) to decide who would realistically speak next from recent messages, character traits, and scene presence. Runs inside rig helper background runs too.
- **Multiple or no replies:** a turn can chain up to 3 speakers (configurable 1–5) where each later speaker sees earlier replies, or return 0 replies when natural (e.g. pure narration), while never leaving direct questions unanswered.
- **Scene presence:** per-chat tracking of who is currently in the scene via top-bar presence dots (absent chips are dimmed), `/enter <char>` and `/leave <char>` slash commands, and optional auto-detection from story events. Absent characters stay quiet and are excluded in Join mode.
- **Per-character knowledge:** messages record which characters witnessed them; unwitnessed messages are hidden from absent characters' prompts (with a brief gap marker). Characters can emit private `<thought>…</thought>` blocks shown collapsed to the user and excluded from other characters' prompts. Per-chat, per-pair editable relationship notes (with -100..100 affinity and optional LM suggestions) are injected into each character's prompt.
- **Cleaner replies:** streaming and post-processing cutoffs prevent characters from writing the user's or other characters' lines (handling chunk boundaries), strip leading `Name:` prefixes, trim incomplete trailing sentences, detect repeated n-gram phrases across recent replies (1x light regeneration), and vary reply length by talkativeness/personality.
- **Typing indicator & pacing:** live `"Bram is typing…"` pill with avatar and configurable human-like delays between chained group replies (default 0.8–2.5 s, off in 1:1 chats by default). Stop cancels pending chained replies immediately.
- **Naturalness drawer & upgraded Inspector:** new `✨ Natural` drawer with toggles/knobs for all six features and a Relationships editor, plus the Prompt Inspector now shows the last Speaker Decision and lets you inspect the filtered prompt as any group member.

## 2.5.0: native Roleplay mode (SillyTavern-style multi-character stories & expansive worlds)

- **Characters (V2/V3 cards):** create, edit, duplicate, search, tag, favorite, and import/export Character Card V2 and V3 PNG (`chara`/`ccv3` tEXt chunks) and JSON (plus legacy TavernAI/Pygmalion JSON), including embedded `character_book` lorebooks and in-browser avatar compression.
- **Personas:** create and switch user personas with configurable injection position (system prompt or @depth), default persona, and per-chat locking.
- **1:1 & Multi-character Group Chats:** add/remove/mute members, Natural (mentions + talkativeness), Round-robin, Manual (tap member avatar), and Random turn order, Auto mode with configurable delay and Stop, Swap vs Join-all card modes, per-group scenario overrides, swipes (`< 1/N >` + regenerate), edit, branching/forking from any message, continue, impersonate, pin, hide from context, and SillyTavern JSONL chat import/export.
- **World Info / Lorebooks:** multiple global, character, chat, and persona lorebooks with primary/secondary keys (`AND ANY`, `AND ALL`, `NOT ANY`, `NOT ALL`), regex keys, case sensitivity, whole-word matching, constant entries, probability, insertion order, all 7 insertion positions (`before_char`, `after_char`, `before_examples`, `after_examples`, `an_top`, `an_bottom`, `at_depth`), recursive scanning (`prevent_recursion`, `exclude_recursion`, `delay_until_recursion`), inclusion groups with weights/overrides, timed effects (`sticky`, `cooldown`, `delay`), token budget, bulk enable/disable, and SillyTavern lorebook JSON import/export.
- **Prompting, Memory & Inspector:** Context/Instruct templates (`Chat Completion`, `ChatML`, `Llama 3`, `Mistral`, `Gemma`, `Plain Text`), sampler presets (`temperature`, `top_p`, `top_k`, `min_p`, `repeat_penalty`, `max_tokens`, `stop`, `seed`), Author's Note (depth, frequency, role), rolling automatic & manual story summaries, `/memory` notes, slash commands (`/sys`, `/narrate`, `/as`, `/continue`, `/impersonate`, `/roll`, `/gen`, `/memory`), and a live Prompt & Activated Lorebook Inspector.
- **Scene images, background runs & Privacy Lock:** inline ComfyUI scene generation with `banned-tags.txt` locked-tag enforcement, rig-side background runs (`kind: "roleplay"`) that save to Supabase `rp_messages` while disconnected, lazy-loaded frontend bundle, and immediate hiding when Privacy Lock is locked.
## 2.4.4: sidebar settings are no longer covered by the message box

- **Sidebar on top:** on phones and tablets, the open sidebar and its backdrop sit above the message box, the + attachment menu, the jump-to-bottom button, image chips, and the status bar in Chat, Agent, Image, Video, and Music. Settings and other dialogs still open above the sidebar.
- **Reachable settings:** the sidebar scrolls on its own and keeps room at the bottom for the device's safe area and the on-screen keyboard. On desktop, the sidebar and chat remain side by side.

## 2.4.3: rig replies that couldn't be saved to history

- **Clearer log when a rig reply can't be saved:** `[runs] … couldn't save to history` now includes the table, the HTTP status, and the Supabase error code and message (never tokens or prompt text). A 403 on `messages` is a row-level security denial, most often because the conversation was deleted while the reply was running, or belongs to another account. An expired login is a 401.
- **Refresh and retry:** if Supabase rejects the save with 401 (or a 403 that isn't a row-level security denial), the helper refreshes the user's session with the refresh token it already holds and retries once.
- **Queued replies are retried on the rig:** replies that couldn't be saved stay queued and are retried every minute while a session is available, not only when the browser reconnects.
- **Privacy Lock:** while Privacy Lock is on, run journals (including queued replies) are sealed with the vault key instead of being written as plaintext, and sealed journals are loaded again after a restart (after unlock in password mode).

## 2.4.2: cleaner web search and readable web pages for bots

- **Fixed: multi-word searches returned unrelated results.** Every search provider receives the full, URL-encoded query. Searches identify themselves as LM Studio Web, because the previous browser-like User-Agent caused DuckDuckGo to show bot checks and Bing to return results for only the first word. If a provider's results barely match the query's key terms, the next provider is tried.
- **Cleaner web search:** Search results now give a numbered title, the real URL, and a decoded snippet, with duplicates and unrelated results removed. Bot-check pages move on to the next search provider.
- **Readable main content:** `web_browse` and the agent's `web_fetch` return the main page content as light Markdown with headings, lists, tables, and code, leaving out navigation and cookie banners. Long pages end at a paragraph or sentence and say which page to request next.
- **More content types:** PDFs, JSON, and legacy character encodings are decoded, and JavaScript-only, login, and challenge pages are explained clearly.
- **Wikipedia rate limits:** Wikipedia requests retry with backoff, then fall back to the Wikipedia article API.
- **Cleaner image results:** `search_images` removes duplicate and messy titles, and `grab_image` explains when a URL returns something other than an image. Privacy Lock sealing is unchanged.

## 2.4.1: fixed-size, scrollable Gallery picker with lightweight lazy thumbnails

- **Fixed: Gallery picker squeezed images together.** The shared picker (composer +, Image/Video start images, img2img and Advanced LoadImage) now shows fixed square thumbnails in a grid that scrolls inside the dialog: three columns on mobile and more on desktop.
- **Lighter on slow connections:** The picker requests small 240 px thumbnails (160 px in Ultra), only near the visible area and at most three at a time, and renders more tiles as you scroll. Data saver holds previews until you tap Load. Locking immediately clears an open picker.
- Page refresh only if your helper is already on 2.4.0.

## 2.4.0: rebuilt chat & image feeds, start at bottom, jump-to-bottom button, and composer + attach menu

- **Unified chat & feed engine (`chat-view.js`):** Rebuilt Chat, Agent, and Image/Video/Music feed rendering, scrolling, and recent-first pagination on one shared module.
- **No more random scroll jumps in Image/Video/Music feeds:** Removed `content-visibility: auto` placeholder height collapse from `.row` and `.cf-card`, reserved upfront `aspect-ratio` on every image card (both normal and 600 kbps held), anchored card repaints and deletes deterministically, and scoped lazy-image observation to `#messages`.
- **Start at the bottom (both Chat and Images):** Opening or switching to any Chat, Agent, or Image/Video/Music conversation lands at the newest message/card and stays pinned there as late-loading images, Markdown, and previews finish laying out, immediately yielding when you scroll up.
- **Floating jump-to-bottom button (`↓`):** Appears above the composer once you scroll up more than ~1 screen height (with an optional unread dot if new content arrives while reading), smoothly scrolls back to the bottom, and resumes auto-follow.
- **Recent-first pagination everywhere (same-timestamp safe):** Added 24-card recent-first pagination to Image/Video/Music feeds and fixed cursor pagination across Chat/Agent/Images so same-timestamp rows are never dropped and the Load older button never gets stuck.
- **Incremental streaming & preserved thought bubbles:** Streaming replies patch step bubbles in place and preserve manual open/close toggles on `Thought process` bubbles during live streaming.
- **Composer `+` attach menu (left of input):** Adds a round `+` menu with **Image from Gallery** (reuses the Gallery picker directly on the rig without downloading & re-uploading) and **Insert file** (browser-compressed images + capped text/code files), with removable pending chips, sent-message chips, Privacy Lock encryption/hiding, and img2img start-image support in Image/Video modes (hidden in Music mode).

## 2.3.4: scrolling up works again after loading older messages or deleting an image prompt

- **Fixed: "I can no longer scroll up on image prompts":** since 2.2.0, the code that keeps your place after deleting a prompt, reply or generated image, and after scrolling up loads older messages, kept re-applying that position on every animation frame, forever. The follow-up correction passed `2`, and the check that decides whether to schedule the next correction treated `2` as "yes", so it rescheduled itself endlessly and pinned the view. After scrolling up loaded a page of older messages, or after deleting an image prompt (or a chat prompt or reply), scrolling up (or down) did nothing until the page was reloaded.
- **What changed:** the follow-up corrections now run only twice, as intended (on the next frame and after 120 ms), and then stop, so you can keep scrolling up through older image prompts and messages. Deleting still keeps the view steady, and recent-first loading still keeps the message you were reading in place when older messages arrive.
- Page refresh only; the rig helper doesn't need a restart.

## 2.3.3: `list_loras` shows every LoRA, and LoRA search is forgiving

- **`list_loras` shows every installed LoRA:** it used to print one line per character, so other versions of the same character (same Civitai model, same main trigger word, or the same name without version / base bits) were collapsed into "(N versions, use this one)" and hidden. It now prints one line per file, including LoRAs in subfolders, LoRAs without metadata, and files that share a name in different folders (shown with their folder so the right one can be picked).
- **No more 40-line cap by default:** `list_loras` shows up to 200 lines per call (up to 500 with `limit`). When more remain, it says how many are left and gives the next `offset`. In browser-tab chats, `list_loras` with no filters returned the compact catalog, which also grouped versions; it now returns the full list.
- **More files found on the rig:** the LoRA folder scan now follows symlinked LoRA files and symlinked subfolders (common when LoRAs live on another drive), looks up to 16 folders deep (was 6), and includes `.pth` and `.sft` files. `list_loras` also adds LoRA names that ComfyUI itself lists but the folder scan didn't find, for example from another folder in `extra_model_paths.yaml`.
- **Forgiving search:** `list_loras` query and the LoRA Library search box no longer need an exact substring. Search ignores case, `_`, `-`, `.`, `/` and spaces, splits camelCase (`VaporeonStyle`), matches words in any order (`vaporeon anthro` finds `anthro_vaporeon`), handles simple plurals (`vaporeons`, `styles`) and small typos (`vaperon`), and looks at the file name, folder, Civitai / Hugging Face title, trigger words, tags, training tags, categories, base model, description and author. When nothing matches every word, the closest partial matches are shown and marked as such. Results are ranked best match first.
- **Forgiving filters:** `category` and `base` ignore case, separators and plurals and allow partial matches (`characters` → Character, `sdxl` → SDXL 1.0).
- The helper and the site both changed, so restart the helper with the pinned command and refresh the page.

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
