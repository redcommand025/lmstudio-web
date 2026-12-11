// The LoRA trainer's Python environment (1.7.18): which PyTorch it needs, a fast "does it really import" check, an in-place
// repair that never re-downloads PyTorch unless it is missing / CPU-only / too old, and a reader for Python's chained tracebacks.
//
// Why this exists: kohya sd-scripts' requirements.txt (since 0.12, Sept 2026) pins diffusers[torch]==0.40.0, which needs torch>=2.6.
// The installer put torch 2.4.1 first, so `pip install -r requirements.txt` silently upgraded it to PyPI's newest torch (a CPU-only
// wheel on Windows) and left the CUDA torchvision 0.19.1 (which needs torch==2.4.1) behind. torchvision then fails with
// "operator torchvision::nms does not exist", and transformers hides that behind
// "ModuleNotFoundError: Could not import module 'CLIPTextModel'. Are this object's requirements defined correctly?".

export const PROBE_PREFIX = "LMWPROBE:";
export const MIN_TORCH = [2, 6];
export const PYPI_TORCH_PLAN = { torch: "2.6.0", tv: "0.21.0", cu: "cu124", cuda: "12.4" };
export const BLACKWELL_TORCH_PLAN = { torch: "2.8.0", tv: "0.23.0", cu: "cu128", cuda: "12.8" }; // RTX 50 series (compute 12.x) needs CUDA 12.8 builds
export const torchIndex = (cu) => `https://download.pytorch.org/whl/${cu}`;

// One short Python program. It never throws: every import is tried on its own and the ROOT cause (the innermost chained exception)
// is kept, so "Could not import module 'CLIPTextModel'" shows up as what it really is.
export const PROBE_PY = String.raw`
import json, sys, os
out = {"py": sys.version.split()[0], "errors": {}}
def root(e):
    n = 0
    while n < 30 and (e.__cause__ or e.__context__) is not None:
        e = e.__cause__ or e.__context__; n += 1
    return (type(e).__name__ + ": " + str(e)).strip()[:400]
def step(name, fn):
    try:
        fn()
    except BaseException as e:
        out["errors"][name] = root(e)
def _torch():
    import torch
    out["torch"] = torch.__version__
    out["cuda"] = torch.version.cuda
def _tv():
    import torchvision
    out["tv"] = torchvision.__version__
    import torchvision.ops
def _tf():
    import transformers
    out["transformers"] = transformers.__version__
    from transformers import CLIPTextModel, CLIPTokenizer
def _df():
    import diffusers
    out["diffusers"] = diffusers.__version__
    from diffusers import AutoencoderKL, UNet2DConditionModel
def _acc():
    import accelerate, safetensors
    out["accelerate"] = accelerate.__version__
def _sd():
    import library.train_util
step("torch", _torch)
step("torchvision", _tv)
step("transformers", _tf)
step("diffusers", _df)
step("accelerate", _acc)
step("sdscripts", _sd)
sys.stdout.write("\n` + PROBE_PREFIX + String.raw`" + json.dumps(out) + "\n")
`;

const nums = (v) => String(v || "").split("+")[0].split(".").map((x) => parseInt(x, 10));
export const baseVer = (v) => String(v || "").split("+")[0];
export function torchOldEnough(v) { const [a, b] = nums(v); return !(a > MIN_TORCH[0] || (a === MIN_TORCH[0] && b >= MIN_TORCH[1])); }
export function cuTag(cuda) { return cuda ? "cu" + String(cuda).replace(/[^\d.]/g, "").split(".").slice(0, 2).join("") : ""; }
export function planTorch({ cc } = {}) { return Number(String(cc || "").split(".")[0]) >= 12 ? BLACKWELL_TORCH_PLAN : PYPI_TORCH_PLAN; }

export function parseProbe(text) {
  const line = String(text || "").split(/\r?\n/).reverse().find((l) => l.startsWith(PROBE_PREFIX));
  if (!line) return null;
  try { const o = JSON.parse(line.slice(PROBE_PREFIX.length)); o.errors ||= {}; return o; } catch { return null; }
}
// What is wrong, in the order to fix it: PyTorch itself (a download), then torchvision (a few MB), then the pure-Python packages.
export function diagnose(p) {
  if (!p) return { ok: false, torchBad: false, tvBad: false, libsBad: true, why: ["the check itself didn't run (Python crashed?)"], probeFailed: true };
  const e = p.errors || {}, why = [];
  const torchBad = !!e.torch || !p.torch || !p.cuda || torchOldEnough(p.torch);
  if (e.torch) why.push("PyTorch can't be imported: " + e.torch); else if (!p.torch) why.push("PyTorch is missing");
  else if (!p.cuda) why.push(`PyTorch ${p.torch} is the CPU-only build (training needs the CUDA build)`);
  else if (torchOldEnough(p.torch)) why.push(`PyTorch ${p.torch} is too old (sd-scripts needs 2.6 or newer)`);
  const tvBad = !torchBad && (!!e.torchvision || !p.tv);
  if (tvBad) why.push(e.torchvision ? "torchvision: " + e.torchvision : "torchvision is missing");
  const libsBad = !torchBad && !tvBad && Object.keys(e).some((k) => !["torch", "torchvision"].includes(k));
  if (libsBad) for (const k of Object.keys(e)) if (!["torch", "torchvision"].includes(k)) why.push(`${k}: ${e[k]}`);
  return { ok: !torchBad && !tvBad && !libsBad && !Object.keys(e).length, torchBad, tvBad, libsBad, why };
}
export const constraintsText = (torch, tv) => `# written by LMStudio-Web: keeps pip from swapping the CUDA PyTorch for the CPU one\ntorch==${baseVer(torch)}\n${tv ? `torchvision==${baseVer(tv)}\n` : ""}`;

export class EnvError extends Error { constructor(msg, why = []) { super(msg); this.why = why; this.fix = "repair"; } }

// exec(args, {cwd}) -> { code, out } runs the trainer's own python. Everything big goes through here so tests can watch it.
export async function ensureEnv({ exec, sd, T, log = () => {}, repair = true, gpuCC = async () => "", writeConstraints, signal }) {
  const probe = async () => parseProbe((await exec(["-c", PROBE_PY], { cwd: sd, quiet: true })).out);
  const note = (m) => log(m);
  let p = await probe(), d = diagnose(p);
  if (d.ok) return { ok: true, repaired: false, probe: p, did: [] };
  if (!repair) throw new EnvError("The trainer's Python packages don't import: " + d.why.join("; "), d.why);
  note("Trainer check found a problem: " + d.why.join("; "));
  const did = [];
  const pip = async (args, cwd = T) => { const r = await exec(["-m", "pip", "install", ...args], { cwd }); if (r.code !== 0) throw new EnvError(`pip failed (exit ${r.code}): pip install ${args.slice(0, 3).join(" ")}`, d.why); };
  let torch = p?.torch, tv = p?.tv;
  if (d.torchBad) {
    const plan = planTorch({ cc: await gpuCC().catch(() => "") });
    note(`Installing PyTorch ${plan.torch} (CUDA ${plan.cuda}) – the one big download. Your other packages are kept.`);
    await pip([`torch==${plan.torch}`, `torchvision==${plan.tv}`, "--index-url", torchIndex(plan.cu)]);
    torch = plan.torch; tv = plan.tv; did.push("torch");
  } else if (d.tvBad) {
    // No version arithmetic: with torch pinned by a constraint, pip's resolver picks the newest torchvision built for exactly this torch.
    note(`Fixing torchvision for PyTorch ${p.torch} (a few MB; PyTorch stays as it is).`);
    const c1 = writeConstraints ? await writeConstraints(p.torch, "") : null;
    await pip(["torchvision", "--index-url", torchIndex(cuTag(p.cuda)), ...(c1 ? ["-c", c1] : [])]);
    did.push("torchvision"); tv = "";
  }
  if (did.length) { p = await probe(); d = diagnose(p); if (d.ok) return { ok: true, repaired: true, probe: p, did }; if (p?.torch) { torch = p.torch; tv = p.tv || tv; } }
  const cons = writeConstraints ? await writeConstraints(torch, tv) : null;
  note("Re-checking the trainer's Python packages against requirements.txt (torch is pinned and won't be touched)…");
  await pip(["-r", "requirements.txt", ...(cons ? ["-c", cons] : [])], sd); did.push("packages");
  p = await probe(); d = diagnose(p);
  if (d.ok) return { ok: true, repaired: true, probe: p, did };
  throw new EnvError("The trainer still can't start after the repair: " + d.why.join("; "), d.why);
}

// ---- Python's chained tracebacks ---------------------------------------------------------------------------------------
const MARK = /^\s*(The above exception was the direct cause of the following exception|During handling of the above exception, another exception occurred)/;
const EXC = /^(?:[A-Za-z_]\w*\.)*\w*(?:Error|Exception|Exit|Interrupt|Failure)(?::|\s*$)/;
// lines: the trainer's output lines. Returns the root cause and the final error of the LAST traceback (they differ when chained).
export function chainedError(lines) {
  const ev = [];
  lines.forEach((l, i) => { const s = String(l); if (MARK.test(s)) ev.push({ m: true, i }); else if (EXC.test(s)) ev.push({ e: s.trim().slice(0, 300), i }); });
  const excs = ev.filter((x) => x.e);
  if (!excs.length) return null;
  const chain = [excs[excs.length - 1]];
  for (let k = excs.length - 2; k >= 0; k--) { // earlier exception counts only when a "direct cause / during handling" marker sits between it and the next one
    const a = excs[k], b = chain[0];
    if (ev.some((x) => x.m && x.i > a.i && x.i < b.i)) chain.unshift(a); else break;
  }
  return { root: chain[0].e, final: chain[chain.length - 1].e, chain: chain.map((x) => x.e), chained: chain.length > 1 };
}
const ENVISH = /torchvision::\w+ does not exist|Could not import module|ModuleNotFoundError|ImportError|DLL load failed|dynamic link library|WinError 126|WinError 1114|undefined symbol|cannot import name|No module named|requirements defined correctly|version.*(incompatible|mismatch)|numpy\.core|_ARRAY_API/i;
// The text for the page, and whether the "Repair trainer" button helps.
export function explainTrainerFailure(code, logs) {
  const lines = logs.filter((l) => l != null).map(String);
  const ce = chainedError(lines);
  const all = lines.join("\n");
  if (/out of memory/i.test(ce?.final || "") || (!ce && /out of memory/i.test(all))) return { msg: "The GPU ran out of memory. In Advanced, lower the batch size or rank, or train at a smaller size.", fix: "", ce };
  const fallback = lines.filter((l) => /error|exception|out of memory|cuda/i.test(l)).slice(-3).join(" | ") || lines.slice(-2).join(" | ");
  const text = ce ? (ce.chained ? `${ce.root} → ${ce.final}` : ce.final) : fallback;
  const envish = ENVISH.test(text) || ENVISH.test(ce?.root || "");
  const hint = envish ? " The trainer's Python packages don't match each other. Press “Repair trainer” – it fixes this without re-downloading PyTorch unless that is what's broken." : "";
  return { msg: `The trainer stopped (exit ${code}). ${text}${hint}`.slice(0, 900), fix: envish ? "repair" : "", ce };
}
