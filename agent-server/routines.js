// Scheduled routines engine for LM Studio Web rig helper (v2.0.0).
// Stores routines + capped run history in ~/.lmstudio-agent/routines.json and executes
// them on the rig even while the browser is closed.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const MAX_HISTORY = 25;
export const MAX_CONCURRENT = 2;
const DAY_NAMES = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const DAY_LABELS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

function parseCronField(field, min, max, isDow = false) {
  const out = new Set();
  const parts = String(field || "").trim().split(",");
  for (let raw of parts) {
    raw = raw.trim().toLowerCase();
    if (!raw) return null;
    if (isDow) {
      raw = raw.replace(/\b(sun|mon|tue|wed|thu|fri|sat)\b/g, (m) => String(DAY_NAMES[m]));
    }
    const [rangePart, stepStr] = raw.split("/");
    const step = stepStr != null ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step <= 0) return null;
    let start = min, end = max;
    if (rangePart !== "*") {
      if (rangePart.includes("-")) {
        const [a, b] = rangePart.split("-").map(Number);
        if (!Number.isInteger(a) || !Number.isInteger(b)) return null;
        start = a; end = b;
      } else {
        const v = Number(rangePart);
        if (!Number.isInteger(v)) return null;
        start = v; end = stepStr != null ? max : v;
      }
    }
    if (isDow && start === 7) start = 0;
    if (isDow && end === 7) end = 6;
    if (start < min || end > max || start > end) return null;
    for (let v = start; v <= end; v += step) out.add(v);
  }
  return out.size ? out : null;
}

export function parseSchedule(input) {
  const raw = String(input || "").trim();
  if (!raw) throw new Error("Schedule is required.");
  const low = raw.toLowerCase().replace(/\s+/g, " ");

  // @every Nm | @every Nh
  let m = low.match(/^@every\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/);
  if (m) {
    const n = Number(m[1]);
    const isH = m[2].startsWith("h");
    const mins = isH ? n * 60 : n;
    if (!Number.isFinite(mins) || mins < 1 || mins > 10080) throw new Error("Interval must be between 1 minute and 7 days.");
    return { kind: "every", intervalMs: mins * 60_000, normalized: isH ? `@every ${n}h` : `@every ${n}m`, label: `Every ${n} ${isH ? (n === 1 ? "hour" : "hours") : (n === 1 ? "minute" : "minutes")}` };
  }

  // @hourly
  if (low === "@hourly") {
    return { kind: "cron", min: new Set([0]), hour: parseCronField("*", 0, 23), dom: parseCronField("*", 1, 31), mon: parseCronField("*", 1, 12), dow: parseCronField("*", 0, 6), normalized: "@hourly", label: "Hourly (at :00)" };
  }

  // @daily HH:MM
  m = low.match(/^@daily(?:\s+(\d{1,2}):(\d{2}))?$/);
  if (m) {
    const hh = m[1] != null ? Number(m[1]) : 9;
    const mm = m[2] != null ? Number(m[2]) : 0;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) throw new Error("Time must be HH:MM (00:00–23:59).");
    const pad = (x) => String(x).padStart(2, "0");
    return { kind: "cron", min: new Set([mm]), hour: new Set([hh]), dom: parseCronField("*", 1, 31), mon: parseCronField("*", 1, 12), dow: parseCronField("*", 0, 6), normalized: `@daily ${pad(hh)}:${pad(mm)}`, label: `Daily at ${pad(hh)}:${pad(mm)}` };
  }

  // @weekly MON HH:MM
  m = low.match(/^@weekly\s+(sun|mon|tue|wed|thu|fri|sat|[0-6])(?:\s+(\d{1,2}):(\d{2}))?$/);
  if (m) {
    const dow = m[1] in DAY_NAMES ? DAY_NAMES[m[1]] : Number(m[1]);
    const hh = m[2] != null ? Number(m[2]) : 9;
    const mm = m[3] != null ? Number(m[3]) : 0;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) throw new Error("Time must be HH:MM (00:00–23:59).");
    const pad = (x) => String(x).padStart(2, "0");
    return { kind: "cron", min: new Set([mm]), hour: new Set([hh]), dom: parseCronField("*", 1, 31), mon: parseCronField("*", 1, 12), dow: new Set([dow]), normalized: `@weekly ${DAY_LABELS[dow]} ${pad(hh)}:${pad(mm)}`, label: `Weekly ${DAY_LABELS[dow]} at ${pad(hh)}:${pad(mm)}` };
  }

  // 5-field cron: MIN HOUR DOM MON DOW
  const fields = low.split(" ");
  if (fields.length === 5) {
    const min = parseCronField(fields[0], 0, 59);
    const hour = parseCronField(fields[1], 0, 23);
    const dom = parseCronField(fields[2], 1, 31);
    const mon = parseCronField(fields[3], 1, 12);
    const dow = parseCronField(fields[4], 0, 6, true);
    if (min && hour && dom && mon && dow) {
      return { kind: "cron", min, hour, dom, mon, dow, domWild: fields[2] === "*", dowWild: fields[4] === "*", normalized: fields.join(" "), label: `Cron: ${fields.join(" ")}` };
    }
  }
  throw new Error('Invalid schedule. Use "@every 30m", "@hourly", "@daily 09:00", "@weekly MON 09:00", or 5-field cron (e.g. "0 9 * * 1-5").');
}

export function nextRunTime(schedule, fromMs = Date.now()) {
  const p = typeof schedule === "string" ? parseSchedule(schedule) : schedule;
  if (p.kind === "every") return fromMs + p.intervalMs;
  // Evaluate cron in rig local timezone, starting at next whole minute
  const d = new Date(fromMs);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  // Search up to 366 days ahead (527,040 minutes, fast-forwarding non-matching months/days/hours)
  const limit = fromMs + 366 * 86_400_000;
  while (d.getTime() <= limit) {
    if (!p.mon.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    const domMatch = p.dom.has(d.getDate());
    const dowMatch = p.dow.has(d.getDay());
    const dayOk = (p.domWild && p.dowWild) ? true
      : p.domWild ? dowMatch
      : p.dowWild ? domMatch
      : (domMatch || dowMatch);
    if (!dayOk) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!p.hour.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!p.min.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1, 0, 0);
      continue;
    }
    return d.getTime();
  }
  return null;
}

const VALID_APPROVE = new Set(["read", "edit", "cmd", "none"]);

export function makeRoutines({ dir, runPrompt, onEvent, log = console, tickMs = 15000 } = {}) {
  const file = path.join(dir, "routines.json");
  let list = [];
  const active = new Map(); // routineId -> { ctrl, startedAt, runId }
  let timer = null;

  function load() {
    try {
      if (fs.existsSync(file)) {
        const raw = JSON.parse(fs.readFileSync(file, "utf8"));
        if (Array.isArray(raw)) list = raw;
      }
    } catch (e) {
      log.warn?.(`[routines] couldn't read ${file}: ${e.message}`);
      list = [];
    }
    const now = Date.now();
    for (const r of list) {
      try {
        const p = parseSchedule(r.schedule);
        r.scheduleLabel = p.label;
        if (r.enabled && (!r.nextRunAt || r.nextRunAt < now - 60_000)) {
          r.nextRunAt = nextRunTime(p, now);
        }
      } catch {
        r.enabled = false;
        r.nextRunAt = null;
      }
    }
  }

  function save() {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = file + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, file);
    } catch (e) {
      log.warn?.(`[routines] couldn't save ${file}: ${e.message}`);
    }
  }

  function unreadTotal() {
    return list.reduce((n, r) => n + (Number(r.unreadCount) || 0), 0);
  }

  function emitState() {
    onEvent?.({ type: "routines", unreadTotal: unreadTotal(), runningIds: [...active.keys()] });
  }

  function view(r) {
    return {
      ...r,
      running: active.has(r.id),
      history: (r.history || []).slice(0, MAX_HISTORY),
    };
  }

  function getList() {
    return { routines: list.map(view), unreadTotal: unreadTotal(), runningIds: [...active.keys()] };
  }

  function create(body = {}) {
    const name = String(body.name || "").trim().slice(0, 120);
    const prompt = String(body.prompt || "").trim().slice(0, 8000);
    if (!name) throw Object.assign(new Error("Routine name is required."), { status: 400 });
    if (!prompt) throw Object.assign(new Error("Routine prompt is required."), { status: 400 });
    const parsed = parseSchedule(body.schedule || "@daily 09:00");
    const enabled = body.enabled !== false;
    const autoApprove = VALID_APPROVE.has(body.autoApprove) ? body.autoApprove : "read";
    const maxSteps = Math.max(1, Math.min(50, Number(body.maxSteps) || 15));
    const now = Date.now();
    const item = {
      id: "rtn_" + crypto.randomBytes(6).toString("hex"),
      name,
      prompt,
      schedule: parsed.normalized,
      scheduleLabel: parsed.label,
      enabled,
      model: String(body.model || "").trim().slice(0, 200),
      autoApprove,
      maxSteps,
      createdAt: now,
      updatedAt: now,
      lastRunAt: null,
      nextRunAt: enabled ? nextRunTime(parsed, now) : null,
      unreadCount: 0,
      history: [],
    };
    list.unshift(item);
    save();
    emitState();
    return view(item);
  }

  function update(id, patch = {}) {
    const r = list.find((x) => x.id === id);
    if (!r) throw Object.assign(new Error(`Routine "${id}" not found.`), { status: 404 });
    if (patch.name !== undefined) {
      const name = String(patch.name || "").trim().slice(0, 120);
      if (!name) throw Object.assign(new Error("Routine name cannot be empty."), { status: 400 });
      r.name = name;
    }
    if (patch.prompt !== undefined) {
      const prompt = String(patch.prompt || "").trim().slice(0, 8000);
      if (!prompt) throw Object.assign(new Error("Routine prompt cannot be empty."), { status: 400 });
      r.prompt = prompt;
    }
    if (patch.schedule !== undefined) {
      const parsed = parseSchedule(patch.schedule);
      r.schedule = parsed.normalized;
      r.scheduleLabel = parsed.label;
    }
    if (patch.enabled !== undefined) r.enabled = !!patch.enabled;
    if (patch.model !== undefined) r.model = String(patch.model || "").trim().slice(0, 200);
    if (patch.autoApprove !== undefined && VALID_APPROVE.has(patch.autoApprove)) r.autoApprove = patch.autoApprove;
    if (patch.maxSteps !== undefined) r.maxSteps = Math.max(1, Math.min(50, Number(patch.maxSteps) || 15));
    r.updatedAt = Date.now();
    r.nextRunAt = r.enabled ? nextRunTime(r.schedule, Date.now()) : null;
    save();
    emitState();
    return view(r);
  }

  function remove(id) {
    const idx = list.findIndex((x) => x.id === id);
    if (idx < 0) throw Object.assign(new Error(`Routine "${id}" not found.`), { status: 404 });
    stop(id);
    list.splice(idx, 1);
    save();
    emitState();
    return { ok: true, id };
  }

  function markRead(id) {
    const r = list.find((x) => x.id === id);
    if (!r) throw Object.assign(new Error(`Routine "${id}" not found.`), { status: 404 });
    r.unreadCount = 0;
    for (const h of r.history || []) h.unread = false;
    save();
    emitState();
    return view(r);
  }

  function stop(id) {
    const cur = active.get(id);
    if (!cur) return false;
    cur.ctrl.abort();
    return true;
  }

  function stopAll() {
    let n = 0;
    for (const [, cur] of active) { try { cur.ctrl.abort(); n++; } catch {} }
    return n;
  }

  async function runNow(id, { trigger = "manual" } = {}) {
    const r = list.find((x) => x.id === id);
    if (!r) throw Object.assign(new Error(`Routine "${id}" not found.`), { status: 404 });
    if (active.has(id)) throw Object.assign(new Error(`Routine "${r.name}" is already running.`), { status: 409 });
    if (active.size >= MAX_CONCURRENT) throw Object.assign(new Error(`Already running ${MAX_CONCURRENT} routines. Wait for one to finish.`), { status: 429 });
    const ctrl = new AbortController();
    const runId = "rr_" + crypto.randomBytes(5).toString("hex");
    const startedAt = Date.now();
    active.set(id, { ctrl, startedAt, runId });
    emitState();

    const finish = (status, summary, steps = 0) => {
      active.delete(id);
      const endedAt = Date.now();
      const entry = {
        id: runId,
        startedAt,
        endedAt,
        durationMs: endedAt - startedAt,
        status,
        steps,
        trigger,
        unread: true,
        summary: String(summary || "").trim().slice(0, 4000) || (status === "stopped" ? "Stopped." : "(no output)"),
      };
      r.history = [entry, ...(r.history || [])].slice(0, MAX_HISTORY);
      r.lastRunAt = endedAt;
      r.unreadCount = (r.history || []).filter((h) => h.unread).length;
      if (r.enabled) {
        try { r.nextRunAt = nextRunTime(r.schedule, endedAt); } catch { r.nextRunAt = null; }
      }
      save();
      emitState();
      return entry;
    };

    try {
      if (typeof runPrompt !== "function") throw new Error("Routine runner is not configured.");
      const res = await runPrompt({
        title: `Routine: ${r.name}`,
        prompt: r.prompt,
        model: r.model || "",
        autoApprove: r.autoApprove || "read",
        maxSteps: r.maxSteps || 15,
        signal: ctrl.signal,
      });
      const status = ctrl.signal.aborted ? "stopped" : (res?.status || "done");
      return finish(status, res?.summary || res?.content || "", res?.steps || 0);
    } catch (e) {
      const status = ctrl.signal.aborted ? "stopped" : "error";
      return finish(status, ctrl.signal.aborted ? "Stopped." : `Error: ${e.message || e}`, 0);
    }
  }

  function tick() {
    const now = Date.now();
    for (const r of list) {
      if (!r.enabled || !r.nextRunAt || r.nextRunAt > now) continue;
      if (active.has(r.id) || active.size >= MAX_CONCURRENT) continue;
      // Advance nextRunAt immediately so overlapping ticks don't double-fire
      try { r.nextRunAt = nextRunTime(r.schedule, now); } catch { r.nextRunAt = null; }
      save();
      runNow(r.id, { trigger: "schedule" }).catch((e) => log.warn?.(`[routines] scheduled run failed for ${r.name}: ${e.message}`));
    }
  }

  function start() {
    load();
    if (timer) clearInterval(timer);
    timer = setInterval(tick, tickMs);
    timer.unref?.();
  }

  function shutdown() {
    if (timer) { clearInterval(timer); timer = null; }
    return stopAll();
  }

  // Agent tools for managing routines
  const S = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
  const tools = {
    list_routines: {
      description: "List scheduled routines saved on the rig, including their schedule, enabled status, next run time, and last run summary.",
      readOnly: true,
      parameters: S({}),
      async run() {
        if (!list.length) return { content: "No scheduled routines yet." };
        const lines = list.map((r) => {
          const last = r.history?.[0];
          const next = r.enabled && r.nextRunAt ? new Date(r.nextRunAt).toLocaleString() : "paused";
          return `- [${r.id}] ${r.name} (${r.schedule} · ${r.enabled ? "active" : "paused"} · approve: ${r.autoApprove}) · next: ${next}${last ? ` · last: ${last.status} (${new Date(last.startedAt).toLocaleString()})` : ""}`;
        });
        return { content: lines.join("\n") };
      },
    },
    create_routine: {
      description: 'Create a scheduled routine on the rig that runs a prompt automatically even when the browser is closed. Schedules: "@every 30m", "@hourly", "@daily 09:00", "@weekly MON 09:00", or 5-field cron.',
      readOnly: false,
      parameters: S({
        name: { type: "string", description: "Short name for the routine." },
        prompt: { type: "string", description: "Prompt the agent will execute each time the routine runs." },
        schedule: { type: "string", description: 'Schedule string, e.g. "@daily 09:00", "@every 30m", "@weekly MON 08:30", or "0 9 * * 1-5".' },
        auto_approve: { type: "string", enum: ["read", "edit", "cmd", "none"], description: 'Approval level during unattended runs (default "read"). Dangerous commands are never auto-approved.' },
        enabled: { type: "boolean", description: "Start active (default true)." },
        max_steps: { type: "integer", description: "Max agent steps per run (1-50, default 15)." },
      }, ["name", "prompt", "schedule"]),
      async run(args) {
        const r = create({ name: args.name, prompt: args.prompt, schedule: args.schedule, autoApprove: args.auto_approve || "read", enabled: args.enabled !== false, maxSteps: args.max_steps });
        return { content: `Created routine "${r.name}" [${r.id}] (${r.scheduleLabel}). Next run: ${r.nextRunAt ? new Date(r.nextRunAt).toLocaleString() : "paused"}.` };
      },
    },
    update_routine: {
      description: "Update an existing scheduled routine (pause/resume, change schedule, prompt, or approval level).",
      readOnly: false,
      parameters: S({
        id: { type: "string", description: "Routine ID (e.g. rtn_...)." },
        name: { type: "string" },
        prompt: { type: "string" },
        schedule: { type: "string" },
        enabled: { type: "boolean" },
        auto_approve: { type: "string", enum: ["read", "edit", "cmd", "none"] },
        max_steps: { type: "integer" },
      }, ["id"]),
      async run(args) {
        const r = update(args.id, { name: args.name, prompt: args.prompt, schedule: args.schedule, enabled: args.enabled, autoApprove: args.auto_approve, maxSteps: args.max_steps });
        return { content: `Updated routine "${r.name}" [${r.id}] (${r.scheduleLabel}, ${r.enabled ? "active" : "paused"}).` };
      },
    },
    delete_routine: {
      description: "Delete a scheduled routine by ID.",
      readOnly: false,
      parameters: S({ id: { type: "string", description: "Routine ID." } }, ["id"]),
      async run({ id }) {
        remove(id);
        return { content: `Deleted routine ${id}.` };
      },
    },
    run_routine_now: {
      description: "Trigger a scheduled routine immediately and return its result summary.",
      readOnly: false,
      parameters: S({ id: { type: "string", description: "Routine ID." } }, ["id"]),
      async run({ id }) {
        const entry = await runNow(id, { trigger: "agent" });
        return { content: `Routine ${id} finished (${entry.status}, ${Math.round(entry.durationMs / 1000)}s):\n${entry.summary}` };
      },
    },
  };

  return { start, shutdown, stopAll, stop, getList, create, update, remove, markRead, runNow, unreadTotal, tools, tick };
}
