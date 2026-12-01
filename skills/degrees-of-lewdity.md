# Degrees of Lewdity — coding and modding

Use this together with the Twine / SugarCube 2 / Tweego skill when working in the official Degrees of Lewdity (DoL) source or a fork. This guide covers project layout, build, widgets, variables, and save compatibility only.

Official source: https://gitgud.io/Vrelnir/degrees-of-lewdity  
Wiki (Coder's Guide, Lexicon of Lewdity, naming conventions): https://gitgud.io/Vrelnir/degrees-of-lewdity/-/wikis/home

The tree is huge (hundreds of `.twee` files, thousands of widgets, a multi-thousand-line save-migration file, and a very large `img/` folder). A local model cannot take the project in one go. **Grep first, open only the matching files, and change the smallest passage or widget that will do.** Never dump `img/`, compiled HTML, or `variables-versionUpdate.twee` into the prompt unless you are editing that exact migration.

## Layout

Verified on official `master` (v0.5.13.8):

- `game/` — all story source Tweego compiles.
  - `01-config/` — `StoryTitle`, `StoryData`, `start.twee`, `sugarcubeConfig.js` (`StartConfig`).
  - `04-Variables/` — `StoryInit`, new-game init, `PassageHeader` / `PassageFooter`, save migrations.
  - `03-JavaScript/` — helpers, custom macros, UI, time, saves, renderer.
  - `00-framework-tools/` — errors, a small JS `Versions` migration registry, time internals.
  - `base-system/`, `base-clothing/`, `base-combat/`, `base-debug/` — shared systems and test passages.
  - `overworld-town/`, `overworld-forest/`, `overworld-plains/`, `overworld-underground/` — locations in `loc-*` folders (usually `main.twee` + `widgets.twee`).
  - `special-*`, `flavour-text-generators/` — self-contained systems and text helpers.
- `modules/` — CSS (`modules/css/`), fonts, and early JS that must not assume SugarCube is ready. Passed to Tweego as `--module`.
- `img/` — art assets. Do not recurse it when searching unless you are changing an image.
- `devTools/tweego/` — bundled Tweego plus the SugarCube 2 story format (**2.36.1**, matching `StoryData`).
- `docs/`, `types/` — canvas-model notes and TypeScript typings (`V`, `T`, `C`, `setup`).
- `compile.sh`, `compile.bat`, `compile_watch.bat`, `sanityCheck.sh`, `package.json`.

`package.json` scripts are lint/format only (`eslint`, Stylelint, Prettier, husky). `npm i` is not required to compile.

## Build

Prefer the project's compile script, not a raw `tweego` command:

- Linux/macOS: `./compile.sh` from the repo root. It sets `TWEEGO_PATH=devTools/tweego/storyFormats`, uses a Tweego on `PATH` or a bundled binary (`tweego_linux64`, `tweego_m1`, …), and runs:

  `tweego -o "<target>" --head devTools/head.html --module modules game/`

  The target is `Degrees of Lewdity <git describe --tags --always --dirty>.html`, plus a symlink/copy named `Degrees of Lewdity.html` (the Android packager looks for that name).

- Windows: `compile.bat` (same flags; output is literally `Degrees of Lewdity VERSION.html`). `compile_watch.bat` adds `-w`. Do not leave watch mode running in the foreground of an agent turn.

`StartConfig` in `game/01-config/sugarcubeConfig.js` is the build profile: `version` (shown in-game and stored on saves), `debug` (affects **new games only**), `enableImages`, `enableLinkNumberify` (set false for the Android build). `StoryData` in `game/01-config/start.twee` uses format SugarCube 2.36.1; **keep the existing IFID**.

Compiled `Degrees of Lewdity*.html` is gitignored. Never hand-edit it — rebuild.

## Variables and save compatibility

- `StoryInit` (`variables-start.twee`) only calls `<<variablesStatic>>`. That is for `setup` / static data. It runs on every refresh **before** a save is loaded, so `$` variables are not there and must not be initialized here.
- New game: `<<gameStartOnly>>` from the `Start` passage, then `<<variablesStart2>>` from `Start2`. Put new `$` defaults in those widgets.
- Existing saves: `PassageHeader` runs `<<doVersionCheck>>`, which calls `<<backComp>>`. For saves older than 0.3.4.8 it also runs the legacy `<<variablesVersionUpdate>>` widgets. **New compatibility code goes in `<<backComp>>`** (same file: `game/04-Variables/variables-versionUpdate.twee`). Gate it on `$saveVersions` / `$objectVersion` so each migration runs once. `$saveVersions` is an array of `StartConfig.version` strings the save has seen.
- There is a JS registry at `game/00-framework-tools/02-version` (`Versions.register`). Those migrations are pure JavaScript and run before SugarCube is in a normal state — do not use macros there. Most day-to-day back-compat still belongs in `<<backComp>>`.
- In Twee, `$name` is a saved story variable and `_name` is temporary. In JavaScript the same values are `V.name` and `T.name`. `setup` and `C` (constants, including `C.npc["Robin"]` after init) are not part of the save. Use `Time` (`Time.hour`, `Time.days`, `Time.season`, …) rather than inventing a clock. Advance time with the `<<pass>>` / `<<passTimeUntil>>` macros or the functions they wrap.

**Never rename a widely used `$` variable or shared widget.** Adding a field is fine; dropping or renaming one breaks old saves unless `<<backComp>>` migrates it.

## Widgets, passages, and helpers

- Widget-only passages are tagged `widget` (often `nobr` too), commonly titled `:: Widgets Something [widget]`. Widgets themselves are **lowercase or camelCase** (`<<npcincr>>`, `<<addClothing>>`, `<<toggledebug>>`).
- Playable passages use **Title Case with spaces**, grouped by prefix (`:: Cafe`, `:: Chef Work`, `:: Chef Work 2`). See the wiki naming conventions.
- Location code lives under the matching `overworld-*/loc-*` folder. Search there before creating a new file. Shared UI and rules live in `base-system`; clothing data and widgets in `base-clothing` (one data file per slot, plus `widgets.twee`); combat in `base-combat`.
- Reuse existing helpers; do not reimplement or rename them: `<<npcincr>>` / `<<npc>>` / `<<npcset>>`, `<<effects>>`, `<<clamp>>`, `<<money>>`, `<<statbar>>`, `<<ampm>>`, `<<pass>>`, clothing wear/init widgets. Links inside `<<for>>` still need SugarCube `<<capture>>`.
- JavaScript goes in `game/03-JavaScript/` (custom macros under `macros/`). CSS goes in `modules/css/`, not a loose file at the repo root.

## Mods and contributions

The official repository does **not** ship a mod loader. A `mod/` directory is gitignored as a personal working folder. Official work is: edit `game/` (and `modules/` / `img/` if needed), compile, follow the Lexicon of Lewdity and Coder's Guide, and open a merge request (typically against `dev`, not `master`).

Forks and third-party loaders exist. If this workspace already has one, follow **that** fork's docs. Do not invent a loader API.

## How to test

1. Make a small source edit. Compile with `compile.sh` or `compile.bat`.
2. Open the generated HTML and walk the changed passage (or jump there from debug tools).
3. Debug tools: set `StartConfig.debug` to `true` and start a **new** game (`$debug` becomes 1). On an existing save, set `$debug` to 1 and `$options.debugdisable` to `"f"` to get the debug overlay and the passages in `game/base-debug/` (including Testing Room and Clothes Testing). Settings → Cheat mode is separate (sidebar Cheats button; it disables feats).
4. `./sanityCheck.sh` flags some Twee mistakes (unclosed macros, `=` instead of `is` / `eq` in `<<if>>`). `npx eslint` / `npx stylelint` apply to JS and CSS you touched.
