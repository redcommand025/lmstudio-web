#!/usr/bin/env node
// Stands in for the trainer's venv python. State lives in the JSON file FAKE_PY_STATE:
//   { torch: "2.15.0", cuda: null | "12.4", tvFor: "2.4.1", libs: true }   (tvFor = the torch that torchvision was built for)
// -c <probe>            -> prints LMWPROBE: like the real check (torchvision built for another torch => "operator torchvision::nms does not exist")
// -m pip install …      -> logged to FAKE_PY_LOG (one JSON line per call) and applied to the state like pip would, INCLUDING the
//                          1.7.17 bug: `-r requirements.txt` WITHOUT a -c constraint swaps an old torch for the newest CPU-only one.
// -u train_network.py … -> the fake trainer (or, with FAKE_PY_TRAIN_ERR, a chained Python traceback and exit 1)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const argv = process.argv.slice(2), sf = process.env.FAKE_PY_STATE;
const rd = () => JSON.parse(fs.readFileSync(sf, "utf8")), wr = (s) => fs.writeFileSync(sf, JSON.stringify(s));
if (process.env.FAKE_PY_ENVLOG) fs.appendFileSync(process.env.FAKE_PY_ENVLOG, JSON.stringify({ kind: argv[0] === "-m" ? "pip" : argv[0] === "-u" ? "train" : "probe", PATH0: (process.env.PATH || process.env.Path || "").split(process.platform === "win32" ? ";" : ":")[0], PYTHONPATH: process.env.PYTHONPATH || "", PYTHONHOME: process.env.PYTHONHOME || "", VIRTUAL_ENV: process.env.VIRTUAL_ENV || "", NOUSER: process.env.PYTHONNOUSERSITE || "" }) + "\n");
const base = (v) => String(v || "").split("+")[0];
const old = (v) => { const [a, b] = base(v).split(".").map(Number); return !(a > 2 || (a === 2 && b >= 6)); };
if (process.env.FAKE_PY_DEAD && (argv[0] === "-c" || /lmw-probe\.py$/.test(argv[0]))) { console.error("python: can't open file"); process.exit(2); }
if (argv[0] === "-c" && /LMWPY:/.test(argv[1] || "")) { console.log("LMWPY:" + process.argv[1]); process.exit(0); }
if (process.env.FAKE_PY_NOANSWER && (argv[0] === "-c" || /lmw-probe\.py$/.test(argv[0]))) { if (argv[0] === "-c") { /* mini probe */ } else { console.error("Windows fatal exception: access violation"); process.exit(3221225477); } }
if (argv[0] === "-c" || /lmw-probe\.py$/.test(argv[0])) {
  const s = rd(), errors = {}, o = { py: "3.11.9", exe: process.argv[1], errors };
  if (s.torch) { o.torch = s.torch + (s.cuda ? "+cu" + s.cuda.replace(".", "") : ""); o.cuda = s.cuda; }
  else errors.torch = "ModuleNotFoundError: No module named 'torch'";
  if (s.torch && s.tvFor !== s.torch) errors.torchvision = "RuntimeError: operator torchvision::nms does not exist"; else if (s.torch) o.tv = "0.0.0";
  if (errors.torchvision || !s.libs) for (const k of ["transformers", "diffusers", "sdscripts"]) errors[k] = errors.torchvision ? "AttributeError: partially initialized module 'torchvision' has no attribute 'extension' (most likely due to a circular import)" : "ModuleNotFoundError: No module named 'einops'";
  process.stdout.write("warning: noise\nLMWPROBE:" + JSON.stringify(o) + "\n"); process.exit(0);
}
if (argv[0] === "-m" && argv[1] === "pip") {
  if (process.env.FAKE_PY_LOG) fs.appendFileSync(process.env.FAKE_PY_LOG, JSON.stringify(argv.slice(2)) + "\n");
  if (process.env.FAKE_PY_PIP_FAIL) { console.error("ERROR: Could not find a version that satisfies the requirement"); process.exit(1); }
  if (process.env.FAKE_PY_PIP_NOFIX) { console.log("Successfully installed (fake, but nothing changed)"); process.exit(0); }
  const a = argv.slice(3), s = rd();
  const cIdx = a.indexOf("-c"), cons = cIdx >= 0 ? fs.readFileSync(a[cIdx + 1], "utf8") : "";
  const t = a.find((x) => x.startsWith("torch=="));
  if (t) { s.torch = base(t.slice(7)); const idx = a[a.indexOf("--index-url") + 1] || ""; s.cuda = idx.endsWith("/cu128") ? "12.8" : "12.4"; s.tvFor = s.torch; }
  else if (a.includes("torchvision")) { const m = cons.match(/^torch==(\S+)$/m); s.tvFor = m ? m[1] : s.torch; }
  else if (a.includes("-r")) {
    const m = cons.match(/^torch==(\S+)$/m);
    if (!m && old(s.torch)) { s.torch = "2.15.0"; s.cuda = null; } // pip's "upgrade to satisfy diffusers[torch]" – the bug
    s.libs = true;
  }
  wr(s); console.log("Successfully installed (fake)"); process.exit(0);
}
if (process.env.FAKE_PY_TRAIN_ERR === "torch") { for (const l of ["Traceback (most recent call last):", '  File "train_network.py", line 1, in <module>', "    import torch", "ModuleNotFoundError: No module named 'torch'"]) console.error(l); process.exit(1); }
if (process.env.FAKE_PY_TRAIN_ERR) {
  for (const l of ["prepare dataset", "Traceback (most recent call last):", '  File "torchvision\\_meta_registrations.py", line 163, in <module>', "    @torch.library.register_fake(\"torchvision::nms\")", "RuntimeError: operator torchvision::nms does not exist", "", "The above exception was the direct cause of the following exception:", "", "Traceback (most recent call last):", '  File "transformers\\utils\\import_utils.py", line 2648, in __getattr__', "    raise ModuleNotFoundError(", "ModuleNotFoundError: Could not import module 'CLIPTextModel'. Are this object's requirements defined correctly?"]) console.error(l);
  process.exit(1);
}
await import(path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-trainer.mjs"));
