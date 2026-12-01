# Agent skills

Markdown guides that Agent mode can add to the model's instructions.

## Add a built-in skill

1. Add a `.md` file in this folder (plain markdown; no frontmatter required).
2. Register it in `/skills-catalog.js` with an `id`, `name`, `description`, `file`, and optional `auto` hints:
   - `keywords` — if the user's message contains one (case-insensitive), **Auto** mode turns the skill on
   - `extensions` — if the rig workspace has a matching file (e.g. `.twee`)
   - `contains` — if a workspace file name or text contains one of these strings (e.g. `StoryData`)

Bump the `?v=` cache-buster on `index.html` after changing a skill or the catalog.

Users can also paste their own skills in **Agent settings → Skills**. Those are stored in their account, not in this folder.
