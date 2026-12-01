// Built-in tools: sandboxed files, search, terminal, web fetch.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { createTwoFilesPatch } from "diff";
import { expandHome } from "./config.js";

const IGNORED_DIRS = new Set(["node_modules", ".git", ".hg", ".svn", "__pycache__", ".venv", "venv", ".next", "dist", "build", ".cache", "target", ".idea", ".vscode-test"]);
const isWin = process.platform === "win32";

// ---------- Danger classification (used for UI warnings; never auto-approved) ----------
const DANGER_PATTERNS = [
  [/\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive|-r\b)/i, "recursive delete (rm -r)"],
  [/\brm\s+.*(\s|^)(\/|~|\*|\$HOME)(\s|$)/i, "delete in a root/home path"],
  [/\b(del|erase)\s+.*\/[sq]/i, "recursive delete (del /s)"],
  [/\b(rmdir|rd)\s+.*\/s/i, "recursive directory delete"],
  [/Remove-Item\b.*-Recurse/i, "recursive delete (Remove-Item -Recurse)"],
  [/\b(mkfs|fdisk|diskpart|format\s+[a-z]:)/i, "disk formatting / partitioning"],
  [/\bdd\s+.*of=/i, "raw disk write (dd)"],
  [/\b(shutdown|reboot|halt|poweroff)\b/i, "shutdown / reboot"],
  [/\bsudo\b|\brunas\b/i, "elevated privileges (sudo/runas)"],
  [/\bchmod\s+(-R\s+)?[0-7]*777\b|\bchown\s+-R\b/i, "broad permission change"],
  [/(curl|wget|iwr|Invoke-WebRequest)[^|]*\|\s*(sh|bash|zsh|iex|python|powershell)/i, "piping a download into a shell"],
  [/:\(\)\s*\{\s*:\|:&\s*\};:/, "fork bomb"],
  [/\bgit\s+(push\s+.*--force|push\s+-f|reset\s+--hard|clean\s+-[a-z]*f)/i, "destructive git operation"],
  [/>\s*\/dev\/sd[a-z]|>\s*\/etc\//i, "writing to system files/devices"],
  [/\breg\s+(delete|add)\b|Set-ExecutionPolicy/i, "system registry / policy change"],
  [/\bkill(all)?\s+-9\b|\btaskkill\b.*\/f/i, "force-killing processes"],
  [/\b(npm|pnpm|yarn)\s+publish\b/i, "publishing a package"],
];
export function classifyCommand(cmd) {
  const reasons = [];
  for (const [re, why] of DANGER_PATTERNS) if (re.test(cmd || "")) reasons.push(why);
  return reasons;
}

// ---------- Sandbox ----------
function norm(p) { return isWin ? p.toLowerCase() : p; }
function realOrNearest(p) {
  let cur = p;
  const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(cur), ...tail.reverse()); }
    catch { const parent = path.dirname(cur); if (parent === cur) return p; tail.push(path.basename(cur)); cur = parent; }
  }
}
export function makeSandbox(cfg) {
  const roots = () => cfg.workspaceRoots.map((r) => path.resolve(r));
  function inside(abs) {
    const real = norm(realOrNearest(abs));
    return roots().some((r) => {
      const rr = norm(realOrNearest(r));
      return real === rr || real.startsWith(rr.endsWith(path.sep) ? rr : rr + path.sep);
    });
  }
  function resolve(p) {
    const raw = expandHome(String(p ?? "").trim() || ".");
    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(roots()[0], raw);
    if (!cfg.allowOutsideWorkspace && !inside(abs)) {
      throw new Error(`Path "${p}" is outside the allowed workspace (${roots().join(", ")}). Use a path inside the workspace, or start the helper with --allow-outside.`);
    }
    return abs;
  }
  const rel = (abs) => {
    const r = roots().find((root) => norm(abs).startsWith(norm(root)));
    return r ? path.relative(r, abs).split(path.sep).join("/") || "." : abs;
  };
  return { resolve, inside, rel, roots };
}

// ---------- Helpers ----------
function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}
function truncateMiddle(s, max) {
  if (s.length <= max) return s;
  const half = Math.floor(max / 2);
  return s.slice(0, half) + `\n\n… [${s.length - max} characters truncated] …\n\n` + s.slice(-half);
}
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") { re += glob[i + 2] === "/" ? "(?:.*/)?" : ".*"; i += glob[i + 2] === "/" ? 2 : 1; }
      else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") { const end = glob.indexOf("}", i); if (end > i) { re += "(?:" + glob.slice(i + 1, end).split(",").map((x) => x.replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")).join("|") + ")"; i = end; } else re += "\\{"; }
    else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + re + "$", isWin ? "i" : "");
}
async function* walk(dir, { hidden = false, maxDepth = 25 } = {}, depth = 0) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (!hidden && e.name.startsWith(".") && e.name !== ".clinerules") continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (IGNORED_DIRS.has(e.name)) continue;
      yield { full, dir: true };
      if (depth < maxDepth) yield* walk(full, { hidden, maxDepth }, depth + 1);
    } else if (e.isFile() || e.isSymbolicLink()) yield { full, dir: false };
  }
}
export async function scanWorkspace(cfg, { maxFiles = 4000, maxMs = 2500 } = {}) {
  const extensions = new Set();
  const contains = new Set();
  const names = new Set();
  const dirs = new Set();
  const needles = ["StoryData", "StoryTitle", "StartConfig", "variablesVersionUpdate", "Degrees of Lewdity"];
  const peekExt = new Set([".twee", ".tw", ".js", ".md", ".html", ".txt", ".css", ".sh", ".bat"]);
  const skipDeep = new Set(["img", "keys", "dist", "release"]);
  const started = Date.now();
  let filesScanned = 0, timedOut = false;
  for (const root of cfg.workspaceRoots || []) {
    let top;
    try { top = await fsp.readdir(root, { withFileTypes: true }); } catch { continue; }
    for (const e of top) {
      if (e.isDirectory()) dirs.add(e.name);
      else if (e.isFile()) names.add(e.name);
    }
    for await (const e of walk(root)) {
      const rel = path.relative(root, e.full).split(path.sep);
      if (rel.some((part) => skipDeep.has(part))) continue;
      if (e.dir) { dirs.add(rel[0]); continue; }
      if (Date.now() - started > maxMs) { timedOut = true; break; }
      filesScanned++;
      const ext = path.extname(e.full).toLowerCase();
      if (ext) extensions.add(ext);
      const base = path.basename(e.full);
      names.add(base);
      for (const n of needles) if (base.includes(n)) contains.add(n);
      if (peekExt.has(ext)) {
        try {
          const fh = await fsp.open(e.full, "r");
          const buf = Buffer.alloc(4096);
          const { bytesRead } = await fh.read(buf, 0, 4096, 0);
          await fh.close();
          const text = buf.slice(0, bytesRead).toString("utf8");
          for (const n of needles) if (text.includes(n)) contains.add(n);
        } catch {}
      }
      if (filesScanned >= maxFiles) { timedOut = true; break; }
    }
    if (timedOut) break;
  }
  return { extensions: [...extensions].sort(), contains: [...contains], names: [...names].sort(), dirs: [...dirs].sort(), filesScanned, timedOut };
}
function diffOf(file, before, after) {
  return createTwoFilesPatch(file, file, before ?? "", after ?? "", before == null ? "(new file)" : "", "", { context: 3 });
}

// ---------- Tool definitions ----------
const S = (props, required = []) => ({ type: "object", properties: props, required, additionalProperties: false });

export function builtinTools(cfg, sandbox) {
  const tools = {
    list_files: {
      description: "List files and folders in a directory of the workspace. Use recursive=true for a tree (skips node_modules/.git).",
      readOnly: true,
      parameters: S({
        path: { type: "string", description: "Directory path, relative to the workspace root or absolute. Default '.'" },
        recursive: { type: "boolean", description: "List recursively. Default false." },
        max_entries: { type: "integer", description: "Maximum entries to return. Default 500." },
      }),
      async run({ path: p = ".", recursive = false, max_entries = 500 }) {
        const abs = sandbox.resolve(p);
        const out = [];
        if (recursive) {
          for await (const e of walk(abs)) {
            out.push(path.relative(abs, e.full).split(path.sep).join("/") + (e.dir ? "/" : ""));
            if (out.length >= max_entries) { out.push(`… (stopped at ${max_entries} entries)`); break; }
          }
        } else {
          const entries = (await fsp.readdir(abs, { withFileTypes: true })).sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
          for (const e of entries.slice(0, max_entries)) {
            if (e.isDirectory()) out.push(e.name + "/");
            else { let size = ""; try { size = ` (${(await fsp.stat(path.join(abs, e.name))).size} bytes)`; } catch {} out.push(e.name + size); }
          }
          if (entries.length > max_entries) out.push(`… (${entries.length - max_entries} more)`);
        }
        return { content: `Directory: ${abs}\n` + (out.join("\n") || "(empty)") };
      },
    },
    read_file: {
      description: "Read a text file from the workspace. Optionally give a 1-based start line and number of lines for large files.",
      readOnly: true,
      parameters: S({
        path: { type: "string", description: "File path (relative to workspace root or absolute)." },
        offset: { type: "integer", description: "1-based line to start from (optional)." },
        limit: { type: "integer", description: "Number of lines to read (optional)." },
      }, ["path"]),
      async run({ path: p, offset, limit }) {
        const abs = sandbox.resolve(p);
        const buf = await fsp.readFile(abs);
        if (isBinary(buf)) return { content: `${abs} is a binary file (${buf.length} bytes); not shown.` };
        let text = buf.toString("utf8");
        const lines = text.split("\n");
        let header = `File: ${abs} (${lines.length} lines)`;
        if (offset || limit) {
          const start = Math.max(1, offset || 1);
          const end = limit ? Math.min(lines.length, start + limit - 1) : lines.length;
          text = lines.slice(start - 1, end).join("\n");
          header += `, showing lines ${start}-${end}`;
        }
        return { content: header + "\n\n" + truncateMiddle(text, cfg.maxOutputChars) };
      },
    },
    write_file: {
      description: "Create a new file or completely overwrite an existing file with the given content. Creates parent folders. Prefer edit_file for small changes to existing files.",
      readOnly: false,
      parameters: S({
        path: { type: "string", description: "File path (relative to workspace root or absolute)." },
        content: { type: "string", description: "The complete file content." },
      }, ["path", "content"]),
      async preview({ path: p, content }) {
        const abs = sandbox.resolve(p);
        let before = null; try { before = await fsp.readFile(abs, "utf8"); } catch {}
        return { diff: diffOf(sandbox.rel(abs), before, content ?? ""), path: abs, isNew: before == null };
      },
      async run(args) {
        const pv = await this.preview(args);
        await fsp.mkdir(path.dirname(pv.path), { recursive: true });
        await fsp.writeFile(pv.path, args.content ?? "", "utf8");
        return { content: `${pv.isNew ? "Created" : "Overwrote"} ${pv.path} (${Buffer.byteLength(args.content ?? "")} bytes).`, display: { diff: pv.diff } };
      },
    },
    edit_file: {
      description: "Edit an existing file by exact search-and-replace. Each old_string must match the file exactly (including whitespace) and be unique unless replace_all is true. Read the file first.",
      readOnly: false,
      parameters: S({
        path: { type: "string", description: "File path." },
        edits: {
          type: "array", description: "List of replacements applied in order.",
          items: S({
            old_string: { type: "string", description: "Exact text to find." },
            new_string: { type: "string", description: "Replacement text." },
            replace_all: { type: "boolean", description: "Replace every occurrence. Default false." },
          }, ["old_string", "new_string"]),
        },
      }, ["path", "edits"]),
      async preview({ path: p, edits }) {
        const abs = sandbox.resolve(p);
        const before = await fsp.readFile(abs, "utf8");
        let after = before;
        if (!Array.isArray(edits) || !edits.length) throw new Error("edits must be a non-empty array of {old_string, new_string}.");
        edits.forEach((e, i) => {
          if (typeof e.old_string !== "string" || !e.old_string) throw new Error(`Edit ${i + 1}: old_string is empty.`);
          const count = after.split(e.old_string).length - 1;
          if (count === 0) throw new Error(`Edit ${i + 1}: old_string was not found in ${p}. Re-read the file and copy the text exactly.`);
          if (count > 1 && !e.replace_all) throw new Error(`Edit ${i + 1}: old_string matches ${count} places in ${p}. Add more surrounding context or set replace_all.`);
          after = e.replace_all ? after.split(e.old_string).join(e.new_string ?? "") : after.replace(e.old_string, () => e.new_string ?? "");
        });
        return { diff: diffOf(sandbox.rel(abs), before, after), path: abs, after };
      },
      async run(args) {
        const pv = await this.preview(args);
        await fsp.writeFile(pv.path, pv.after, "utf8");
        return { content: `Edited ${pv.path} (${args.edits.length} change${args.edits.length > 1 ? "s" : ""}).\n\n${pv.diff}`, display: { diff: pv.diff } };
      },
    },
    search_files: {
      description: "Search file contents in the workspace with a regular expression (like grep). Returns file:line: text matches.",
      readOnly: true,
      parameters: S({
        pattern: { type: "string", description: "JavaScript regular expression to search for." },
        path: { type: "string", description: "Directory to search. Default '.'" },
        glob: { type: "string", description: "Only search files whose relative path matches this glob, e.g. '**/*.ts'." },
        case_sensitive: { type: "boolean", description: "Default false." },
        max_results: { type: "integer", description: "Default 200." },
      }, ["pattern"]),
      async run({ pattern, path: p = ".", glob, case_sensitive = false, max_results = 200 }) {
        const abs = sandbox.resolve(p);
        const re = new RegExp(pattern, case_sensitive ? "" : "i");
        const g = glob ? globToRegExp(glob) : null;
        const out = [];
        let files = 0;
        outer: for await (const e of walk(abs)) {
          if (e.dir) continue;
          const relp = path.relative(abs, e.full).split(path.sep).join("/");
          if (g && !g.test(relp) && !g.test(path.basename(relp))) continue;
          let st; try { st = await fsp.stat(e.full); } catch { continue; }
          if (st.size > 2_000_000) continue;
          let buf; try { buf = await fsp.readFile(e.full); } catch { continue; }
          if (isBinary(buf)) continue;
          files++;
          const lines = buf.toString("utf8").split("\n");
          for (let i = 0; i < lines.length; i++) {
            if (re.test(lines[i])) {
              out.push(`${relp}:${i + 1}: ${lines[i].trim().slice(0, 300)}`);
              if (out.length >= max_results) { out.push(`… (stopped at ${max_results} matches)`); break outer; }
            }
          }
        }
        return { content: out.length ? out.join("\n") : `No matches for /${pattern}/ in ${files} files under ${abs}.` };
      },
    },
    glob_files: {
      description: "Find files by name pattern (glob), e.g. '**/*.py' or 'src/**/index.{js,ts}'.",
      readOnly: true,
      parameters: S({
        pattern: { type: "string", description: "Glob pattern relative to path." },
        path: { type: "string", description: "Base directory. Default '.'" },
        max_results: { type: "integer", description: "Default 500." },
      }, ["pattern"]),
      async run({ pattern, path: p = ".", max_results = 500 }) {
        const abs = sandbox.resolve(p);
        const g = globToRegExp(pattern);
        const out = [];
        for await (const e of walk(abs, { hidden: pattern.includes("/.") || pattern.startsWith(".") })) {
          const relp = path.relative(abs, e.full).split(path.sep).join("/");
          if (!e.dir && g.test(relp)) { out.push(relp); if (out.length >= max_results) break; }
        }
        return { content: out.length ? out.join("\n") : `No files match ${pattern} under ${abs}.` };
      },
    },
    run_command: {
      description: `Run a shell command on the rig (${isWin ? "Windows cmd.exe unless configured" : os.platform() + " shell"}) and return its output. Use for builds, tests, git, package managers, scripts. Avoid interactive commands; long-running servers should be started in the background.`,
      readOnly: false,
      parameters: S({
        command: { type: "string", description: "The command line to execute." },
        cwd: { type: "string", description: "Working directory (relative to workspace root or absolute). Default: workspace root." },
        timeout_seconds: { type: "integer", description: `Kill the command after this many seconds. Default ${cfg.commandTimeoutSeconds}.` },
      }, ["command"]),
      async preview({ command, cwd }) {
        sandbox.resolve(cwd || ".");
        return { danger: classifyCommand(command) };
      },
      run({ command, cwd, timeout_seconds }, ctx) {
        const dir = sandbox.resolve(cwd || ".");
        const timeout = Math.max(1, Number(timeout_seconds) || cfg.commandTimeoutSeconds) * 1000;
        return new Promise((resolve) => {
          const opts = { cwd: dir, env: { ...process.env, CI: process.env.CI ?? "1", NO_COLOR: "1", FORCE_COLOR: "0" }, windowsHide: true };
          let child;
          if (cfg.shell) {
            const sh = cfg.shell;
            const flag = /powershell|pwsh/i.test(sh) ? ["-NoProfile", "-Command"] : /cmd(\.exe)?$/i.test(sh) ? ["/d", "/s", "/c"] : ["-c"];
            child = spawn(sh, [...flag, command], { ...opts, detached: !isWin });
          } else child = spawn(command, { ...opts, shell: true, detached: !isWin });
          let out = "";
          let killedFor = "";
          const max = cfg.maxOutputChars * 2;
          const onData = (stream) => (d) => {
            const s = d.toString();
            if (out.length < max) out += s;
            ctx.emit({ type: "output", stream, data: s });
          };
          child.stdout.on("data", onData("stdout"));
          child.stderr.on("data", onData("stderr"));
          const kill = (why) => {
            if (killedFor) return;
            killedFor = why;
            try {
              if (isWin) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
              else process.kill(-child.pid, "SIGTERM");
            } catch { try { child.kill("SIGKILL"); } catch {} }
            setTimeout(() => { try { isWin || process.kill(-child.pid, "SIGKILL"); } catch {} }, 3000);
          };
          const timer = setTimeout(() => kill(`timed out after ${timeout / 1000}s`), timeout);
          ctx.onAbort(() => kill("stopped by user"));
          child.on("error", (err) => { clearTimeout(timer); resolve({ content: `Failed to start command: ${err.message}`, isError: true }); });
          child.on("close", (code, signal) => {
            clearTimeout(timer);
            const status = killedFor ? `Command ${killedFor}.` : `Exit code: ${code ?? signal}`;
            resolve({ content: `$ ${command}\n(cwd: ${dir})\n\n${truncateMiddle(out, cfg.maxOutputChars) || "(no output)"}\n\n${status}`, isError: !!killedFor || code !== 0, display: { exitCode: code } });
          });
        });
      },
    },
    web_fetch: {
      description: "Fetch a web page or URL (http/https) and return its readable text (HTML is converted to text). Good for docs, APIs and search results.",
      readOnly: true,
      parameters: S({
        url: { type: "string", description: "The URL to fetch." },
        max_chars: { type: "integer", description: "Maximum characters of text to return. Default 20000." },
      }, ["url"]),
      async run({ url, max_chars = 20000 }, ctx) {
        const u = new URL(url);
        if (!/^https?:$/.test(u.protocol)) throw new Error("Only http and https URLs are supported.");
        const res = await fetch(u, { signal: ctx.signal, redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (LM Studio Web agent)", Accept: "text/html,application/json,text/plain,*/*" } });
        const type = res.headers.get("content-type") || "";
        let text = await res.text();
        if (/html/i.test(type)) { const title = (text.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]; text = (title ? `# ${htmlToText(title)}\n\n` : "") + htmlToText(text); }
        return { content: `URL: ${res.url}\nStatus: ${res.status}\nContent-Type: ${type}\n\n${truncateMiddle(text, max_chars)}`, isError: !res.ok };
      },
    },
  };
  return tools;
}

export function htmlToText(html) {
  let t = html
    .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (m, href, txt) => `${txt.replace(/<[^>]+>/g, "").trim()} (${href})`)
    .replace(/<(br|\/p|\/div|\/h[1-6]|\/li|\/tr|\/section|\/article|\/header|\/footer)[^>]*>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<h([1-6])[^>]*>/gi, (m, n) => "\n" + "#".repeat(Number(n)) + " ")
    .replace(/<[^>]+>/g, "");
  const ent = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
  t = t.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
    if (e[0] === "#") { const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
    return ent[e.toLowerCase()] ?? m;
  });
  return t.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]{2,}/g, " ").trim();
}

export async function readRules(cfg) {
  const root = cfg.workspaceRoots[0];
  const found = [];
  for (const name of [".clinerules", "AGENTS.md", "CLAUDE.md", ".cursorrules"]) {
    const p = path.join(root, name);
    try {
      const st = await fsp.stat(p);
      if (st.isDirectory()) {
        for (const f of (await fsp.readdir(p)).sort()) {
          const fp = path.join(p, f);
          if ((await fsp.stat(fp)).isFile()) found.push({ file: `${name}/${f}`, content: (await fsp.readFile(fp, "utf8")).slice(0, 20000) });
        }
      } else found.push({ file: name, content: (await fsp.readFile(p, "utf8")).slice(0, 20000) });
    } catch {}
  }
  return found;
}
