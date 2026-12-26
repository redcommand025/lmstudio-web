// Run-progress phases shared by the site (in-tab runs) and the rig helper (rig-side runs), so the progress bar shows the
// same real steps either way. Plain ES module, no dependencies: the helper imports it, the site loads it with <script type="module">.
//
// A phase is one real thing the run is doing right now. Events: { kind, label, detail?, callId?, pct?, tokens?, attempt?, of? }.
// Kinds: queued, loading, prompt, compacting, history, memory, thinking, writing, tool, command, edit, mcp, approval, retry,
// texttools, reconnecting, reviewing, done, stopped, error.

export const FINAL_KINDS = ["done", "stopped", "error"];
// Which of the bar's three pips a phase lights up.
const GROUPS = {
  queued: "think", loading: "think", prompt: "think", compacting: "think", history: "think", memory: "think", thinking: "think", retry: "think", texttools: "think",
  writing: "work", tool: "work", command: "work", edit: "work", mcp: "work", approval: "work",
  reviewing: "review",
  sampling: "work", decoding: "review", saving: "review", // ComfyUI image generations
};
export const groupOf = (kind) => GROUPS[kind] || null;

const clip = (s, n = 70) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
// The one or two arguments worth showing next to a tool name.
export function shortArgs(args) {
  if (!args || typeof args !== "object") return "";
  for (const k of ["path", "file", "filename", "url", "query", "pattern", "command", "name", "id", "fact"]) if (args[k] != null && args[k] !== "") return clip(args[k]);
  const first = Object.entries(args).find(([, v]) => v != null && typeof v !== "object");
  return first ? clip(`${first[0]}=${first[1]}`) : "";
}
export function mcpParts(name) {
  const parts = String(name || "").slice(5).split("__");
  return { server: parts[0] || "mcp", tool: parts.slice(1).join("__") || name };
}
// Map a tool call to the phase it is.
export function toolPhase(name, args = {}) {
  const a = args && typeof args === "object" ? args : {};
  name = String(name || "");
  if (name === "search_history") return { kind: "history", label: "Searching history", detail: clip(a.query, 60) };
  if (name === "read_history") return { kind: "history", label: "Reading history", detail: a.id ? `message ${String(a.id).slice(0, 8)}` : `messages ${a.from || "?"}–${a.to || a.from || "?"}` };
  if (name === "plan_tasks") return { kind: "thinking", label: "Updating checklist", detail: clip(a.title || (Array.isArray(a.tasks) ? `${a.tasks.length} tasks` : ""), 60) };
  if (name === "remember" || name === "save_memory") return { kind: "memory", label: "Saving to memory", detail: clip(a.fact, 60) };
  if (name === "recall_memory") return { kind: "memory", label: "Recalling memory", detail: clip(a.query, 60) };
  if (name === "forget" || name === "forget_memory") return { kind: "memory", label: "Removing from memory", detail: clip(a.id || a.query, 60) };
  if (name === "web_search") return { kind: "tool", label: "Searching web", detail: clip(a.query, 70) };
  if (name === "web_browse") return { kind: "tool", label: "Browsing webpage", detail: clip(a.url, 70) };
  if (name === "search_images") return { kind: "tool", label: "Searching images", detail: clip(a.query, 70) };
  if (name === "grab_image") return { kind: "tool", label: "Grabbing reference image", detail: clip(a.caption || a.url || (Array.isArray(a.urls) ? `${a.urls.length} images` : ""), 70) };
  if (name === "spawn_subtask") return { kind: "tool", label: "Starting sub-task", detail: clip(a.title, 70) };
  if (name === "check_subtask" || name === "list_subtasks") return { kind: "tool", label: name === "check_subtask" ? "Checking sub-task" : "Listing sub-tasks", detail: clip(a.id, 60) };
  if (name.includes("routine")) return { kind: "tool", label: "Managing routines", detail: clip(a.name || a.id, 60) };
  if (name.startsWith("browser_")) return { kind: "tool", label: "Browser · " + name.slice(8).replace(/_/g, " "), detail: clip(a.url || a.text || a.selector, 70) };
  if (name === "list_loras") { const q = String(a.query ?? a.q ?? a.search ?? "").trim(); return { kind: "memory", label: "Listing available LoRAs", ...(q ? { detail: clip(q, 60) } : {}) }; }
  if (name === "generate_image") return { kind: "sampling", label: "Making an image", detail: clip(a.prompt, 70) };
  if (name === "run_command") return { kind: "command", label: "Running command", detail: clip(a.command, 90) };
  if (name === "write_file" || name === "edit_file" || name === "apply_patch" || name === "delete_file") return { kind: "edit", label: name === "write_file" ? "Writing file" : name === "delete_file" ? "Deleting file" : "Editing file", detail: clip(a.path || a.file || a.filename, 90) };
  if (name.startsWith("mcp__")) { const m = mcpParts(name); return { kind: "mcp", label: "MCP call", detail: `${m.server} › ${m.tool}${shortArgs(a) ? " · " + shortArgs(a) : ""}` }; }
  return { kind: "tool", label: `Calling tool ${name || "?"}`, detail: shortArgs(a) };
}
export function fmtDur(ms) {
  ms = Math.max(0, ms || 0);
  if (ms < 950) return ms < 100 ? "<0.1s" : (ms / 1000).toFixed(1) + "s";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return (ms < 10000 ? (ms / 1000).toFixed(1) : sec) + "s";
  return Math.floor(sec / 60) + "m " + String(sec % 60).padStart(2, "0") + "s";
}
