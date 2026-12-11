// The trainer's Python environment (1.7.18): the CLIPTextModel crash, chained tracebacks, the import check, the in-place repair.
// node agent-server/test/trainerenv.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as E from "../trainerenv.js";
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };

// ---- the user's exact output (1.7.17): only the last lines were shown, which hid the real error
const USER = [
  "Traceback (most recent call last):",
  '  File "C:\\t\\venv\\lib\\site-packages\\torchvision\\_meta_registrations.py", line 163, in <module>',
  '    @torch.library.register_fake("torchvision::nms")',
  "RuntimeError: operator torchvision::nms does not exist",
  "",
  "The above exception was the direct cause of the following exception:",
  "",
  "Traceback (most recent call last):",
  '  File "C:\\t\\venv\\lib\\site-packages\\transformers\\utils\\import_utils.py", line 2648, in __getattr__',
  "    raise ModuleNotFoundError(",
  "ModuleNotFoundError: Could not import module 'CLIPTextModel'. Are this object's requirements defined correctly?",
];
{
  const c = E.chainedError(USER);
  ok(c.chained && c.root === "RuntimeError: operator torchvision::nms does not exist" && /^ModuleNotFoundError: Could not import module 'CLIPTextModel'/.test(c.final), "chained traceback: the ROOT cause above \"The above exception was the direct cause…\" is kept, as well as the final error");
  const x = E.explainTrainerFailure(1, USER);
  ok(/torchvision::nms does not exist/.test(x.msg) && /CLIPTextModel/.test(x.msg) && x.fix === "repair" && /Repair trainer/.test(x.msg), "the message names both, and offers Repair trainer: " + x.msg.slice(0, 160));
  const dur = E.chainedError(["ValueError: a", "", "During handling of the above exception, another exception occurred:", "", "KeyError: 'b'"]);
  ok(dur.chained && dur.root === "ValueError: a" && dur.final === "KeyError: 'b'", "\"During handling of the above exception…\" chains too");
  const three = E.chainedError(["A.Error: 1", "The above exception was the direct cause of the following exception:", "BError: 2", "During handling of the above exception, another exception occurred:", "CError: 3"]);
  ok(three.chain.length === 3 && three.root === "A.Error: 1" && three.final === "CError: 3", "a three-level chain keeps the first and the last");
  const sep = E.chainedError(["ValueError: old, unrelated", "Traceback (most recent call last):", "torch.OutOfMemoryError: CUDA out of memory."]);
  ok(!sep.chained && sep.final.startsWith("torch.OutOfMemoryError"), "two separate tracebacks (no chain marker) aren't joined");
  ok(/out of memory/i.test(E.explainTrainerFailure(1, ["x", "torch.OutOfMemoryError: CUDA out of memory. Tried to allocate"]).msg) && E.explainTrainerFailure(1, ["torch.OutOfMemoryError: CUDA out of memory."]).fix === "", "GPU out of memory keeps its own message and doesn't offer a repair");
  const plain = E.explainTrainerFailure(2, ["start", "something odd happened", "bye"]);
  ok(/exit 2/.test(plain.msg) && plain.fix === "", "no Python exception in the output: falls back to the last lines, no repair offered");
  const dll = E.explainTrainerFailure(1, ["OSError: [WinError 1114] A dynamic link library (DLL) initialization routine failed. Error loading \"c10.dll\""]);
  ok(dll.fix === "repair", "a DLL / import style failure offers the repair");
  ok(E.explainTrainerFailure(1, ["ValueError: caption too long"]).fix === "", "an ordinary training error doesn't send the user to repair");
}
// ---- diagnose
{
  const good = { errors: {}, torch: "2.6.0+cu124", cuda: "12.4", tv: "0.21.0+cu124" };
  ok(E.diagnose(good).ok, "healthy: PyTorch 2.6 CUDA + matching torchvision + all imports");
  const bug = { errors: { torchvision: "RuntimeError: operator torchvision::nms does not exist", transformers: "AttributeError: x" }, torch: "2.15.0", cuda: null };
  const d = E.diagnose(bug);
  ok(!d.ok && d.torchBad && /CPU-only/.test(d.why[0]), "the 1.7.17 install (newest CPU-only torch on Windows, CUDA torchvision left behind) → PyTorch must be replaced: " + d.why[0]);
  const tvOnly = E.diagnose({ errors: { torchvision: "RuntimeError: operator torchvision::nms does not exist", transformers: "AttributeError: y" }, torch: "2.7.1+cu126", cuda: "12.6" });
  ok(!tvOnly.torchBad && tvOnly.tvBad && !tvOnly.libsBad, "good CUDA torch + broken torchvision → only torchvision (a few MB), cascaded transformers errors are ignored");
  ok(E.diagnose({ errors: {}, torch: "2.4.1+cu124", cuda: "12.4", tv: "0.19.1" }).torchBad, "torch older than 2.6 (sd-scripts' minimum) → replaced");
  const libs = E.diagnose({ errors: { diffusers: "ImportError: cannot import name 'x'" }, torch: "2.6.0+cu124", cuda: "12.4", tv: "0.21.0" });
  ok(!libs.torchBad && !libs.tvBad && libs.libsBad, "only Python packages broken → requirements step only");
  ok(E.diagnose(null).libsBad && !E.diagnose(null).ok, "a probe that printed nothing counts as broken");
  ok(E.parseProbe("warn\nLMWPROBE:{\"torch\":\"2.6.0\"}\n").errors && E.parseProbe("garbage") === null, "probe output is read from its marked line only");
  ok(E.planTorch({ cc: "8.9" }).cu === "cu124" && E.planTorch({ cc: "12.0" }).cu === "cu128" && E.planTorch({ cc: "" }).torch === "2.6.0", "RTX 50 cards (compute 12.x) get CUDA 12.8 + PyTorch 2.8; others 2.6 + CUDA 12.4");
  ok(E.constraintsText("2.6.0+cu124", "0.21.0+cu124") === "# written by LMStudio-Web: keeps pip from swapping the CUDA PyTorch for the CPU one\ntorch==2.6.0\ntorchvision==0.21.0\n", "constraints pin torch / torchvision without the +cuXXX suffix");
}
// ---- ensureEnv with a pretend python (no real pip)
function pretend(state) {
  const calls = [];
  const probe = () => { const p = { errors: {}, torch: state.torch ? state.torch + (state.cuda ? "+cu" + state.cuda.replace(".", "") : "") : undefined, cuda: state.cuda }; if (!state.torch) p.errors.torch = "ModuleNotFoundError: No module named 'torch'"; else if (state.tvFor !== state.torch) { p.errors.torchvision = "RuntimeError: operator torchvision::nms does not exist"; p.errors.transformers = "AttributeError: partially initialized"; } else p.tv = "x"; if (!state.libs && !p.errors.torchvision) p.errors.diffusers = "ImportError: no"; return p; };
  const exec = async (args, o = {}) => {
    if (args[0] === "-c") return { code: 0, out: "LMWPROBE:" + JSON.stringify(probe()) };
    calls.push(args.slice(3));
    const a = args.slice(3), cons = a.includes("-c") ? fs.readFileSync(a[a.indexOf("-c") + 1], "utf8") : "";
    const t = a.find((x) => x.startsWith("torch=="));
    if (state.failPip) return { code: 1, out: "ERROR" };
    if (t) { state.torch = t.slice(7).split("+")[0]; state.cuda = a[a.indexOf("--index-url") + 1].endsWith("cu128") ? "12.8" : "12.4"; state.tvFor = state.torch; }
    else if (a[0] === "torchvision") state.tvFor = cons.match(/^torch==(\S+)$/m)?.[1] || "?";
    else if (a.includes("-r")) { if (!cons.includes("torch==")) { state.torch = "9.9.9"; state.cuda = null; } state.libs = true; }
    return { code: 0, out: "ok" };
  };
  return { calls, exec };
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-te-"));
const wc = async (t, v) => { const f = path.join(dir, "constraints.txt"); fs.writeFileSync(f, E.constraintsText(t, v)); return f; };
const run = (st, extra = {}) => { const p = pretend(st); return E.ensureEnv({ exec: p.exec, sd: dir, T: dir, writeConstraints: wc, gpuCC: async () => "8.9", ...extra }).then((r) => ({ r, calls: p.calls, st }), (e) => ({ e, calls: p.calls, st })); };
{
  const a = await run({ torch: "2.6.0", cuda: "12.4", tvFor: "2.6.0", libs: true });
  ok(a.r.ok && !a.r.repaired && a.calls.length === 0, "healthy trainer: the check passes and pip is never started");
  const b = await run({ torch: "2.7.1", cuda: "12.6", tvFor: "2.4.1", libs: true });
  ok(b.r.ok && b.r.repaired && b.calls.length === 1 && b.calls[0][0] === "torchvision" && !b.calls.some((c) => c.some((x) => /^torch==/.test(x))) && b.st.torch === "2.7.1", "torchvision-only breakage: ONE small pip call for torchvision, PyTorch is never re-downloaded: " + JSON.stringify(b.calls[0]));
  ok(b.calls[0].includes("-c") && b.calls[0].includes("https://download.pytorch.org/whl/cu126"), "…resolved against a torch==… constraint on the matching CUDA index");
  const c = await run({ torch: "2.4.1", cuda: "12.4", tvFor: "2.4.1", libs: true });
  ok(c.r.ok && c.calls[0].includes("torch==2.6.0+cu124") && c.calls[0].includes("torchvision==0.21.0+cu124") && c.calls[0].includes("https://download.pytorch.org/whl/cu124"), "torch 2.4.1 (too old) → installs 2.6.0 + torchvision 0.21.0 from the CUDA 12.4 index");
  const d = await run({ torch: "2.15.0", cuda: null, tvFor: "2.4.1", libs: true });
  ok(d.r.ok && d.st.torch === "2.6.0" && d.st.cuda === "12.4" && d.calls.filter((x) => x[0] === "-r").length === 0, "the user's state (CPU-only torch 2.15 + stale torchvision) → CUDA PyTorch 2.6 installed, then everything imports");
  const e = await run({ torch: "2.6.0", cuda: "12.4", tvFor: "2.6.0", libs: false });
  ok(e.r.ok && e.calls.length === 1 && e.calls[0][0] === "-r" && e.calls[0].includes("requirements.txt") && e.calls[0].includes("-c") && e.st.torch === "2.6.0", "packages missing only: `pip install -r requirements.txt -c constraints.txt`: torch is pinned and stays");
  ok(/torch==2\.6\.0/.test(fs.readFileSync(path.join(dir, "constraints.txt"), "utf8")), "the constraints file pins the installed torch");
  const f = await run({ torch: "2.6.0", cuda: "12.4", tvFor: "2.6.0", libs: false }, { repair: false });
  ok(f.e && /don't import/.test(f.e.message) && f.calls.length === 0, "repair:false only reports (used for a trainer the helper didn't install)");
  const g = await run({ torch: "2.6.0", cuda: "12.4", tvFor: "2.0.0", libs: true, failPip: true });
  ok(g.e && g.e.fix === "repair" && /pip failed/.test(g.e.message), "a failing pip is reported, not swallowed");
  const h = await run({ torch: "2.15.0", cuda: null, tvFor: "2.4.1", libs: true }, { gpuCC: async () => "12.0" });
  ok(h.calls[0].includes("torch==2.8.0+cu128") && h.calls[0].includes("https://download.pytorch.org/whl/cu128"), "RTX 50 series → PyTorch 2.8.0 from the CUDA 12.8 index");
}
// ---- 1.7.19: Windows paths, one environment, a check that can't be skipped or swallowed
{
  const T = "C:\\Users\\Jerry Smith\\.lmstudio-agent\\trainer";
  ok(E.samePath("c:/users/jerry smith/.LMSTUDIO-agent/trainer/", T, true) && E.samePath(T + "\\venv\\", "C:/Users/Jerry Smith/.lmstudio-agent/trainer/venv", true), "Windows: C:\\Users\\… and c:/users/… (any case, either slash, trailing slash) are the same folder");
  ok(E.insidePath("c:/users/jerry smith/.lmstudio-agent/TRAINER/venv/Scripts/python.exe", T, true) && !E.insidePath(T + "-old\\venv", T, true) && !E.insidePath("D:\\kohya_ss", T, true), "Windows: 'inside the helper's trainer folder' ignores case and slashes, and trainer-old isn't inside trainer");
  ok(!E.samePath("/a/B", "/a/b", false) && E.insidePath("/a/b/c", "/a/b", false), "Linux/macOS: paths stay case-sensitive");
  const have = new Set(["D:\\kohya_ss\\venv\\Scripts\\python.exe"]);
  ok(E.guessPython("D:\\kohya_ss\\sd-scripts", { exists: (f) => have.has(f), win: true }) === "D:\\kohya_ss\\venv\\Scripts\\python.exe", "no python given: the venv beside sd-scripts (kohya_ss layout) is used before PATH");
  ok(E.guessPython("D:\\x\\sd-scripts", { exists: () => false, win: true }) === "", "…and PATH python only when there's no venv");
  const env = E.pythonEnv({ Path: "C:\\Windows", PYTHONPATH: "C:\\other", PYTHONHOME: "C:\\Python310", APPDATA: "x" }, T + "\\venv\\Scripts\\python.exe", { win: true });
  ok(env.Path.startsWith(T + "\\venv\\Scripts;C:\\Windows") && !env.PYTHONPATH && !env.PYTHONHOME && env.VIRTUAL_ENV === T + "\\venv" && env.PYTHONNOUSERSITE === "1" && env.APPDATA === "x", "Windows env: venv\\Scripts first on Path (Path key kept), no PYTHONPATH/PYTHONHOME, VIRTUAL_ENV, other variables kept");
  ok(!("PATH" in env), "…without adding a second PATH key next to Path");
  const e2 = E.pythonEnv({ PATH: "/usr/bin" }, "python3", { win: false });
  ok(e2.PATH === "/usr/bin" && !e2.VIRTUAL_ENV, "a bare `python` (from PATH) leaves PATH alone");
  const x = E.explainTrainerFailure(1, ["ModuleNotFoundError: No module named 'torch'"], { python: "C:\\t\\venv\\Scripts\\python.exe", check: "pre-train check: passed" });
  ok(x.msg.endsWith("[Python: C:\\t\\venv\\Scripts\\python.exe; pre-train check: passed]") && x.fix === "repair" && x.msg.length <= 800, "the failure message always ends with the python path and what the pre-train check did");
}
{
  // ensureEnv with a probe FILE (no `-c "<program>"` quoting), a crashing probe, a dead python
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-te2-"));
  const wc = async (t, v) => { const f = path.join(dir, "c.txt"); fs.writeFileSync(f, E.constraintsText(t, v)); return f; };
  const wp = async (src) => { const f = path.join(dir, "lmw-probe.py"); fs.writeFileSync(f, src); return f; };
  const mkExec = (behave) => { const calls = []; return { calls, exec: async (args) => { calls.push(args); return behave(args, calls); } }; };
  const good = "LMWPROBE:" + JSON.stringify({ errors: {}, torch: "2.6.0+cu124", cuda: "12.4", tv: "0.21.0", exe: "C:\\v\\Scripts\\python.exe" });
  let m = mkExec(() => ({ code: 0, out: good }));
  let r = await E.ensureEnv({ exec: m.exec, sd: dir, T: dir, python: "C:\\v\\Scripts\\python.exe", writeProbe: wp });
  ok(r.ok && m.calls.length === 1 && m.calls[0].length === 1 && m.calls[0][0].endsWith("lmw-probe.py") && /import library\.train_util/.test(fs.readFileSync(m.calls[0][0], "utf8")), "the probe is written to a file and run as `python lmw-probe.py` (no long -c argument for Windows to mangle)");
  ok(/sys\.path\.insert\(0, os\.getcwd\(\)\)/.test(E.PROBE_PY) && /"exe": sys\.executable/.test(E.PROBE_PY), "…the probe puts the trainer folder on sys.path (a script's folder isn't the cwd) and reports sys.executable");
  // no answer + python runs → a broken PyTorch import (e.g. a DLL crash)
  m = mkExec((a) => (a[0] === "-c" ? { code: 0, out: "LMWPY:C:\\v\\Scripts\\python.exe" } : a[0] === "-m" ? { code: 0, out: "ok" } : { code: 3221225477, out: "" }));
  let e; try { await E.ensureEnv({ exec: m.exec, sd: dir, T: dir, python: "C:\\v\\Scripts\\python.exe", writeProbe: wp, writeConstraints: wc }); } catch (x) { e = x; }
  ok(e && /crashed|still can't start/.test(e.message) && e.message.includes("[Python: C:\\v\\Scripts\\python.exe]") && m.calls.some((a) => a.includes("torch==2.6.0+cu124")), "a probe that dies silently counts as a broken PyTorch (it reinstalls it), then fails loudly if it still dies: " + (e?.message || "").slice(0, 120));
  // python itself dead
  m = mkExec(() => ({ code: 9009, out: "Python was not found; run without arguments to install from the Microsoft Store" }));
  e = null; try { await E.ensureEnv({ exec: m.exec, sd: dir, T: dir, python: "python", writeProbe: wp }); } catch (x) { e = x; }
  ok(e && /doesn't run \(exit 9009\)/.test(e.message) && e.fix === "" && m.calls.every((a) => !a.includes("pip")), "python that won't start: the message has its exit code and output, no pip is attempted");
  // torch absent and pip 'succeeds' without installing: never writes "torch==" and never returns ok
  let wrote = [];
  const wc2 = async (t, v) => { wrote.push(E.constraintsText(t, v)); return path.join(dir, "c2.txt"); };
  m = mkExec((a) => (a[0].endsWith("lmw-probe.py") ? { code: 0, out: "LMWPROBE:" + JSON.stringify({ errors: { torch: "ModuleNotFoundError: No module named 'torch'" } }) } : { code: 0, out: "ok" }));
  e = null; try { await E.ensureEnv({ exec: m.exec, sd: dir, T: dir, python: "C:\\v\\p.exe", writeProbe: wp, writeConstraints: wc2 }); } catch (x) { e = x; }
  ok(e && /No module named 'torch'/.test(e.message) && wrote.every((t) => /torch==2\.6\.0/.test(t)), "pip 'ok' but torch still missing → error (not ok), and no constraint like `torch==` with an empty version is ever written");
  // pip failure shows pip's own last lines, and the Windows long-path hint
  m = mkExec((a) => (a[0].endsWith("lmw-probe.py") ? { code: 0, out: "LMWPROBE:" + JSON.stringify({ errors: { torch: "x" } }) } : { code: 1, out: "ERROR: Could not install packages due to an OSError: [Errno 2] No such file or directory: 'C:\\\\Users\\\\x\\\\torch\\\\include\\\\very\\\\long'\nHINT: This error might have been caused by the Windows Long Path support being disabled" }));
  e = null; try { await E.ensureEnv({ exec: m.exec, sd: dir, T: dir, python: "C:\\v\\p.exe", writeProbe: wp, writeConstraints: wc }); } catch (x) { e = x; }
  ok(e && /pip failed \(exit 1\)/.test(e.message) && /Long Path/.test(e.message) && /long paths look disabled/.test(e.message), "a pip failure on Windows keeps pip's last lines and says when long paths are the cause");
}
console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
