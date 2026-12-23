// Isolated background sub-tasks manager for LM Studio Web agent mode (v2.0.0).
// Runs focused sub-tasks on the rig with a clean context window, strict recursion & concurrency guards,
// and automatic abort when the parent run stops or Panic is pressed.
import crypto from "node:crypto";

export const MAX_CONCURRENT_SUBTASKS = 3;
export const MAX_SUBTASK_STEPS = 30;
const MAX_KEPT = 60;

export function makeSubtasks({ runPrompt, onEvent, log = console } = {}) {
  const tasks = new Map(); // id -> record

  function activeCount() {
    let n = 0;
    for (const t of tasks.values()) if (t.status === "running") n++;
    return n;
  }

  function view(t) {
    const now = Date.now();
    return {
      id: t.id,
      parentRunId: t.parentRunId || null,
      title: t.title,
      readOnly: t.readOnly,
      status: t.status,
      steps: t.steps,
      maxSteps: t.maxSteps,
      startedAt: t.startedAt,
      endedAt: t.endedAt,
      durationMs: (t.endedAt || now) - t.startedAt,
      summary: t.summary,
    };
  }

  function prune() {
    const done = [...tasks.values()].filter((t) => t.status !== "running").sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0));
    for (const t of done.slice(MAX_KEPT)) tasks.delete(t.id);
  }

  function get(id) {
    const t = tasks.get(id);
    return t ? view(t) : null;
  }

  function list(parentRunId = null) {
    const arr = [...tasks.values()]
      .filter((t) => !parentRunId || t.parentRunId === parentRunId)
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 30)
      .map(view);
    return arr;
  }

  function stop(id) {
    const t = tasks.get(id);
    if (!t || t.status !== "running") return false;
    t.ctrl.abort();
    return true;
  }

  function stopForParent(parentRunId) {
    let n = 0;
    for (const t of tasks.values()) {
      if (t.parentRunId === parentRunId && t.status === "running") {
        try { t.ctrl.abort(); n++; } catch {}
      }
    }
    return n;
  }

  function stopAll() {
    let n = 0;
    for (const t of tasks.values()) {
      if (t.status === "running") {
        try { t.ctrl.abort(); n++; } catch {}
      }
    }
    return n;
  }

  function spawn({ title, prompt, readOnly = true, maxSteps = 12, parentRunId = null, model = "", isSubtask = false }) {
    if (isSubtask) {
      throw new Error("Sub-tasks cannot spawn nested sub-tasks.");
    }
    const cleanTitle = String(title || "").trim().slice(0, 120);
    const cleanPrompt = String(prompt || "").trim().slice(0, 12000);
    if (!cleanTitle) throw new Error("Sub-task title is required.");
    if (!cleanPrompt) throw new Error("Sub-task prompt is required.");
    if (activeCount() >= MAX_CONCURRENT_SUBTASKS) {
      throw new Error(`Already running ${MAX_CONCURRENT_SUBTASKS} concurrent sub-tasks. Wait for one to finish with check_subtask.`);
    }
    const stepsCap = Math.max(1, Math.min(MAX_SUBTASK_STEPS, Number(maxSteps) || 12));
    const id = "sub_" + crypto.randomBytes(5).toString("hex");
    const ctrl = new AbortController();
    let resolveDone;
    const donePromise = new Promise((res) => { resolveDone = res; });

    const rec = {
      id,
      parentRunId,
      title: cleanTitle,
      prompt: cleanPrompt,
      readOnly: readOnly !== false,
      maxSteps: stepsCap,
      status: "running",
      steps: 0,
      startedAt: Date.now(),
      endedAt: null,
      summary: "",
      ctrl,
      donePromise,
    };
    tasks.set(id, rec);
    onEvent?.({ type: "subtask", subtask: view(rec) });

    Promise.resolve().then(async () => {
      if (typeof runPrompt !== "function") throw new Error("Sub-task runner is not configured.");
      const res = await runPrompt({
        title: `Sub-task: ${cleanTitle}`,
        prompt: cleanPrompt,
        model,
        autoApprove: rec.readOnly ? "read" : "edit",
        readOnlyOnly: rec.readOnly,
        maxSteps: stepsCap,
        isSubtask: true,
        signal: ctrl.signal,
      });
      rec.steps = Number(res?.steps) || 0;
      rec.status = ctrl.signal.aborted ? "stopped" : (res?.status || "done");
      rec.summary = String(res?.summary || res?.content || "").trim().slice(0, 6000) || (rec.status === "stopped" ? "Stopped." : "(no output)");
      rec.endedAt = Date.now();
    }).catch((e) => {
      rec.status = ctrl.signal.aborted ? "stopped" : "error";
      rec.summary = ctrl.signal.aborted ? "Stopped." : `Error: ${e.message || e}`;
      rec.endedAt = Date.now();
      log.warn?.(`[subtasks] ${id} failed: ${e.message || e}`);
    }).finally(() => {
      onEvent?.({ type: "subtask", subtask: view(rec) });
      resolveDone(view(rec));
      prune();
    });

    return view(rec);
  }

  async function waitFor(id, timeoutMs = 45000, signal = null) {
    const t = tasks.get(id);
    if (!t) throw new Error(`Sub-task "${id}" not found.`);
    if (t.status !== "running") return view(t);
    const waiters = [t.donePromise];
    let timer;
    if (timeoutMs > 0) {
      waiters.push(new Promise((res) => { timer = setTimeout(() => res(view(t)), timeoutMs); timer.unref?.(); }));
    }
    if (signal) {
      waiters.push(new Promise((res) => {
        if (signal.aborted) return res(view(t));
        signal.addEventListener("abort", () => res(view(t)), { once: true });
      }));
    }
    try { return await Promise.race(waiters); }
    finally { if (timer) clearTimeout(timer); }
  }

  const S = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
  const tools = {
    spawn_subtask: {
      description: "Start an isolated background sub-task on the rig with its own clean context window. Use for focused research, code inspection, or parallel analysis without bloating the main chat. Defaults to read_only: true.",
      readOnly: false,
      parameters: S({
        title: { type: "string", description: "Short title shown on the Sub-task card." },
        prompt: { type: "string", description: "Self-contained instructions for the sub-task." },
        read_only: { type: "boolean", description: "Restrict sub-task to read-only tools (default true)." },
        max_steps: { type: "integer", description: "Max tool steps (1–30, default 12)." },
      }, ["title", "prompt"]),
      async run(args, ctx = {}) {
        const sub = spawn({
          title: args.title,
          prompt: args.prompt,
          readOnly: args.read_only !== false,
          maxSteps: args.max_steps,
          parentRunId: ctx.runId || null,
          model: ctx.model || "",
          isSubtask: !!ctx.isSubtask,
        });
        return {
          content: `Started sub-task [${sub.id}] "${sub.title}" (${sub.readOnly ? "read-only" : "read-write"}, max ${sub.maxSteps} steps). Use check_subtask with id "${sub.id}" (and wait: true if you need the result now) to inspect its output.`,
          display: { subtask: sub },
        };
      },
    },
    check_subtask: {
      description: "Check the status and result summary of a background sub-task. Set wait: true to wait for it to finish.",
      readOnly: true,
      parameters: S({
        id: { type: "string", description: "Sub-task ID (e.g. sub_...)." },
        wait: { type: "boolean", description: "Wait up to 45s for the sub-task to complete (default false)." },
      }, ["id"]),
      async run(args, ctx = {}) {
        const sub = args.wait ? await waitFor(args.id, 45000, ctx.signal) : get(args.id);
        if (!sub) throw new Error(`Sub-task "${args.id}" not found.`);
        const dur = (sub.durationMs / 1000).toFixed(1) + "s";
        const body = sub.status === "running"
          ? `Sub-task [${sub.id}] "${sub.title}" is still running (${dur}, ${sub.steps} steps so far).`
          : `Sub-task [${sub.id}] "${sub.title}" finished with status "${sub.status}" (${dur}, ${sub.steps} steps):\n\n${sub.summary}`;
        return { content: body, display: { subtask: sub } };
      },
    },
    list_subtasks: {
      description: "List active and recent background sub-tasks.",
      readOnly: true,
      parameters: S({}),
      async run(_args, ctx = {}) {
        const arr = list(ctx.runId || null);
        if (!arr.length) return { content: "No sub-tasks yet." };
        const lines = arr.map((s) => `- [${s.id}] ${s.title} · ${s.status} (${(s.durationMs / 1000).toFixed(1)}s, ${s.readOnly ? "read-only" : "rw"})`);
        return { content: lines.join("\n") };
      },
    },
  };

  return { spawn, get, list, stop, stopForParent, stopAll, waitFor, tools };
}
