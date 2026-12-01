# Twine / SugarCube 2 / Tweego

Use this guide when writing, debugging, or reviewing a Twine interactive story in the **SugarCube 2** story format, compiled from **Twee** source with **Tweego**.

**Tweego must be installed on the rig** and on the `PATH` (or invoked by its full path). The agent should run it with the **terminal** tool. Check with `tweego -v`. If it is missing, tell the user to install it from https://www.motoslave.net/tweego/ (or a package that ships a `tweego` binary) and do not invent compile output.

Official docs (prefer these over memory when versions disagree):

- SugarCube 2: https://www.motoslave.net/sugarcube/2/docs/
- Tweego: https://www.motoslave.net/tweego/docs/
- Twee 3: https://github.com/iftechfoundation/twine-specs/blob/master/twee-3-specification.md

## Project layout

A typical Tweego project looks like this (names can vary):

```
src/
  story.twee          # StoryTitle, StoryData, passages
  css/style.css       # compiled as a stylesheet
  js/script.js        # compiled as a story script
dist/
  index.html          # Tweego output (do not hand-edit; rebuild)
```

Tweego includes files by type: `.twee` / `.tw` (passages), `.css` (stylesheet), `.js` (script). Media and other assets can be added with `--head`, module flags, or by linking them from the HTML/CSS. Keep story formats next to Tweego or pass `--format-dir` if the project vendors them (for example `devTools/tweego/storyFormats/sugarcube-2`).

## Tweego commands

From the project root (workspace). Prefer the project's existing script or Makefile when one exists.

```
tweego --list-formats
tweego -o dist/index.html src
tweego -f sugarcube-2 -o dist/index.html src
tweego -w -o dist/index.html src          # watch and rebuild
```

Useful flags: `-o` output HTML, `-f` format, `-w` watch, `--head <file>` inject HTML into `<head>`, `--module` / `-m` for JS modules, `--format-dir <dir>`. Do not start a watch process and leave it running in the foreground during an agent turn; do a one-shot build, or run watch in the background only if the user asked.

If the compile fails, read the Tweego error (passage name, line, duplicate passage, missing format) and fix the source — never patch the generated HTML to "make it run."

## Required passages: StoryTitle and StoryData

Every story needs a title and (for Tweego) a `StoryData` JSON passage with an IFID and format:

```
:: StoryTitle
The Lantern Road

:: StoryData
{
  "ifid": "A1B2C3D4-E5F6-7890-ABCD-EF1234567890",
  "format": "SugarCube",
  "format-version": "2.37.3",
  "start": "Start"
}
```

- `ifid` is a UUID; keep an existing one. Generate a new UUID only for a new story.
- `format` must be `SugarCube` (Tweego maps this to SugarCube 2). Match `format-version` to the story format installed for Tweego.
- `start` is the starting passage name. If omitted, Tweego/SugarCube looks for `Start`.
- Passage names in Twee start with `:: Name`. Tags go in square brackets: `:: Inventory [nobr]`. Metadata can include a position: `:: Forest [town] {"position":"400,200"}`.

## Special passages and tags (SugarCube 2)

Special **passage names** (do not use these for ordinary rooms):

- `StoryInit` — runs once at startup. Initialize `$story` variables here.
- `StoryCaption`, `StoryMenu`, `StoryAuthor`, `StorySubtitle`, `StoryBanner`, `StoryDisplayTitle`, `StoryShare` — UI chrome.
- `StoryInterface` — replaces the default UI; only use this when customizing the shell.
- `PassageHeader`, `PassageFooter` — prepended/appended to every passage.
- `PassageReady` (JS, before render), `PassageDone` (JS, after render).

Useful **tags**:

- `nobr` — strip whitespace/newlines in that passage (often used on widget passages).
- `widget` — passage contains `<<widget>>` definitions. Load early; do not put ordinary story text here.
- `init` — tagged passages run at startup (in addition to `StoryInit`).
- Tweego also understands `stylesheet` and `script` tags on passages, but prefer real `.css` / `.js` files.

## Variables and save state

- `$name` — story variables, **saved** with the game. Use for progress, inventory, stats.
- `_name` — temporary variables, **not saved**, reset when the moment ends. Use for loop indexes, short calculations, widget locals.
- `setup` — a static object for constants and helpers. **Not** part of save state. Put tables, config, and pure functions here (`setup.MAX_HP = 10`).
- `memorize` / `recall` / `forget` — browser storage independent of saves.

Initialize `$` variables in `StoryInit` (`<<set $gold to 0>>`, `<<set $inv to []>>`). Prefer `to` / `is` in TwineScript; `=` and `==` also work inside `<<set>>` / `<<if>>`.

SugarCube clones story state when the player navigates. Mutating a `$` object in place is fine during a passage; after a navigation you are on a new state snapshot. Do not store DOM nodes, jQuery objects, or functions in `$` variables — they will not survive a save/load.

Saves: `Save.browser`, `Save.disk`, `Save.auto` (see current docs). Configure with `Config.saves` (autosave, slots, `isAllowed`, versioning). When you change the shape of `$` data, add a load migration so old saves do not crash.

## Macro and widget cheat sheet

Control: `<<if>>` / `<<elseif>>` / `<<else>>` / `<</if>>`, `<<switch>>`, `<<for _i range 0 9>>` or `<<for _item range $list>>` / `<</for>>`, `<<set>>`, `<<unset>>`, `<<run>>` (run JS), `<<silent>>`.

Links and interaction:

- `[[Label|Passage]]` or `[[Passage]]`. Setter links: `[[Take the coin|Forest][$gold += 1]]`.
- `<<link "Label" "Passage">>…<</link>>`, `<<button>>`, `<<back>>`, `<<return>>`, `<<goto "Passage">>` (immediate navigation; avoid in widgets unless intended).
- `<<linkappend>>`, `<<linkreplace>>`, `<<linkprepend>>` for in-passage reveals.
- `<<timed 2s>>…<</timed>>`, `<<repeat>>`, `<<stop>>`.

DOM/output: `<<include "Passage">>`, `<<print _x>>` (or `_x` in raw sugar), `<<replace "#id">>…<</replace>>`, `<<append>>`, `<<prepend>>`, `<<remove>>`. Give targets a stable hook: `<span id="hp"><<print $hp>></span>`.

Widgets:

```
:: Widgets [widget nobr]
<<widget "statline">>
  <<print $args[0]>>: <<print $args[1]>>
<</widget>>
```

Call with `<<statline "HP" $hp>>`. In current SugarCube you may name arguments (`<<widget "statline" label value>>` then `_label`, `_value`). Keep widgets side-effect-light; they re-render when included.

Audio: `<<cacheaudio>>`, `<<audio>>`. UI: `<<dialog>>`, `<<popup>>`, `<<textbox>>`, `<<checkbox>>`, `<<listbox>>`, `<<numberbox>>`.

Comments: `/% comment %/`. Do not nest macros carelessly; always close with the matching `<</name>>`.

## JavaScript patterns

Prefer SugarCube APIs over raw DOM when they exist: `State`, `State.variables` (`State.variables.gold` is `$gold`), `State.temporary`, `Engine`, `Engine.play("Passage")`, `Macro`, `Dialog`, `UI`, `UIBar`, `Config`, `setup`, `Story`, `Save`, `Setting`.

Events (jQuery, namespaced): `:passagestart`, `:passagerender`, `:passagedisplay`, `:passageend`, `:storyready`. Example:

```
$(document).on(':passagedisplay', function (ev) {
  /* ev.passage.source, ev.content */
});
```

Config usually lives in a `.js` file compiled into the story:

```
Config.history.maxStates = 80;
Config.saves.autosave = true;
Config.passages.nobr = false;
```

Register a custom macro only when a widget is not enough. In `<<script>>` / story JS, do not assume `this` is a passage; use the documented APIs. Keep `setup` functions pure when possible so they are safe to call from macros.

## Common bugs

- **Links inside `<<for>>` need `<<capture>>`.** Loop variables are not snapshotted for the click handler. Wrong: `<<for _item range $inv>><<link _item>><<run $inv.delete(_item)>><</link>><</for>>`. Right: wrap the link in `<<capture _item>>…<</capture>>` (capture every loop value the later click will need).
- Using `_temp` in a link that navigates (or fires later) — the temporary is already gone. Use `$` or `<<capture>>`.
- Putting story text in a `widget`-tagged passage, or forgetting the `widget` tag so `<<widget>>` is ignored.
- Duplicate passage names (Tweego error) or typo'd `[[links]]` to passages that do not exist.
- Storing functions / DOM in `$` variables; save/load then throws.
- Editing `dist/*.html` instead of the Twee source.
- `<<goto>>` inside a widget that is included during render — can surprise-navigate. Prefer a `<<link>>` the player clicks.
- Comparing arrays/objects with `is` / `eq` by value when you needed `State.variables` identity, or the other way around. For membership, use JS methods via `<<run>>` / `<<if $inv.includes("key")>>`.
- Forgetting `<</if>>` / `<</for>>` / `<</link>>`, or mixing Twine 1 / Harlowe syntax (`(set:)`, `(if:)`, `<<endif>>`).
- Newlines in `nobr` passages are stripped — add `<br>` or `<p>` when you actually want a break.

## Build and test each change

For every change:

1. Locate the right passage or `.js`/`.css` file and read it before editing.
2. Make a small, targeted edit in the Twee/source file (not the compiled HTML).
3. Compile with Tweego (same command the project already uses). Fix compile errors first.
4. Sanity-check the affected passage: links resolve, the macro closes, a loop with links uses `<<capture>>`, new `$` variables are initialized in `StoryInit`.
5. If the user has a playable build, describe how to verify in-game (which passage to start at, what to click, what should appear).
6. Summarize the files you changed and the Tweego command you ran.

Do not add a new story format, rewrite `StoryInterface`, or migrate save data unless the task needs it.
