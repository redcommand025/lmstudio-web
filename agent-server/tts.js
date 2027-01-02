// LM Studio Web — optional local TTS manager for Roleplay voices (v2.13.1; v2.13.3 install fix).
// Engines:
//   - "rig": Kokoro-82M via kokoro-onnx (~330 MB disk, ~0.5 GB RAM/VRAM, CPU-friendly)
//   - "clone": F5-TTS (~1.2 GB disk, ~2.5-3.5 GB VRAM or CPU fallback, opt-in voice cloning)
// Neither engine is ever installed automatically; installation is strictly user-triggered from the UI.
// Synthesis runs on a low-priority FIFO queue that yields while LM generation is active.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

export const KOKORO_VOICES = [
  "af_heart","af_bella","af_nicole","af_sarah","af_sky","af_nova","af_alloy","af_aoede","af_jessica","af_kore","af_river",
  "am_adam","am_michael","am_echo","am_eric","am_fenrir","am_liam","am_onyx","am_puck","am_santa",
  "bf_emma","bf_isabella","bf_alice","bf_lily","bm_george","bm_lewis","bm_daniel","bm_fable",
  "ef_dora","em_alex","em_santa","ff_siwis","hf_alpha","hf_beta","hm_omega","hm_psi",
  "if_sara","im_nicola","jf_alpha","jf_gongitsune","jf_nezumi","jf_tebukuro","jm_kumo",
  "pf_dora","pm_alex","pm_santa","zf_xiaobei","zf_xiaoni","zf_xiaoxiao","zf_xiaoyi","zm_yunjian","zm_yunxi","zm_yunxia","zm_yunyang",
];

function defaultTtsDir() {
  return path.join(os.homedir(), ".lmstudio-agent", "tts");
}

function venvPython(venvDir) {
  return process.platform === "win32"
    ? path.join(venvDir, "Scripts", "python.exe")
    : path.join(venvDir, "bin", "python");
}

function runProc(cmd, args, { cwd, env, timeoutMs = 120000, onLog } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, windowsHide: true });
    let stdout = "", stderr = "";
    const timer = timeoutMs > 0 ? setTimeout(() => { try { child.kill("SIGKILL"); } catch {} reject(new Error("Process timed out")); }, timeoutMs) : null;
    child.stdout?.on("data", (d) => { const s = d.toString(); stdout += s; onLog?.(s); });
    child.stderr?.on("data", (d) => { const s = d.toString(); stderr += s; onLog?.(s); });
    child.on("error", (e) => { if (timer) clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      onLog?.("\n");
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error((stderr || stdout || ("exit " + code)).trim().slice(-1600)));
    });
  });
}


// v2.13.3: TTS packages (onnxruntime, torch) only ship wheels for 64-bit CPython 3.10-3.13 on Windows.
// The system "python" may be newer, older, or 32-bit, which makes pip fail with ResolutionImpossible.
// Create venvs with uv and a managed CPython 3.12 instead, and rebuild any existing venv on an unsupported Python.
async function pyInfo(py, prefix = []) {
  try {
    const { stdout } = await runProc(py, [...prefix, "-c", "import sys,struct;print('%d.%d %d' % (sys.version_info[0], sys.version_info[1], struct.calcsize('P')*8))"], { timeoutMs: 30000 });
    const m = stdout.trim().match(/^(\d+)\.(\d+) (\d+)/);
    return m ? { major: +m[1], minor: +m[2], bits: +m[3] } : null;
  } catch { return null; }
}
export function pythonSupportedForTts(info) {
  return !!info && info.major === 3 && info.minor >= 10 && info.minor <= 13 && info.bits === 64;
}
export function shouldRebuildTtsVenv(info) {
  return !pythonSupportedForTts(info);
}
function pythonCandidates() {
  if (process.platform === "win32") return [
    { cmd: "python", prefix: [] },
    { cmd: "py", prefix: ["-3"] },
    { cmd: "py", prefix: [] },
    { cmd: "python3", prefix: [] },
  ];
  return [
    { cmd: "python3", prefix: [] },
    { cmd: "python", prefix: [] },
  ];
}
async function findSystemPython() {
  for (const c of pythonCandidates()) {
    const info = await pyInfo(c.cmd, c.prefix);
    if (info) return { ...c, info };
  }
  return null;
}
function uvStandaloneAsset() {
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  if (process.platform === "win32") return { file: "uv-" + arch + "-pc-windows-msvc.zip", zip: true };
  if (process.platform === "darwin") return { file: "uv-" + arch + "-apple-darwin.tar.gz", zip: false };
  return { file: "uv-" + arch + "-unknown-linux-gnu.tar.gz", zip: false };
}
async function downloadStandaloneUv(baseDir, pushLog) {
  const asset = uvStandaloneAsset();
  const destDir = path.join(baseDir, "uv-standalone");
  fs.mkdirSync(destDir, { recursive: true });
  const uvName = process.platform === "win32" ? "uv.exe" : "uv";
  const uvPath = path.join(destDir, uvName);
  if (fs.existsSync(uvPath)) return uvPath;
  const url = "https://github.com/astral-sh/uv/releases/latest/download/" + asset.file;
  pushLog("Downloading standalone uv from " + url + " …");
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error("Could not download uv (HTTP " + res.status + ")");
  const buf = Buffer.from(await res.arrayBuffer());
  const archive = path.join(destDir, asset.file);
  fs.writeFileSync(archive, buf);
  if (asset.zip) {
    if (process.platform === "win32") {
      await runProc("powershell", ["-NoProfile", "-Command", "Expand-Archive -Force -Path '" + archive.replace(/'/g, "''") + "' -DestinationPath '" + destDir.replace(/'/g, "''") + "'"], { timeoutMs: 120000, onLog: pushLog });
    } else {
      await runProc("unzip", ["-o", archive, "-d", destDir], { timeoutMs: 120000, onLog: pushLog });
    }
  } else {
    await runProc("tar", ["-xzf", archive, "-C", destDir], { timeoutMs: 120000, onLog: pushLog });
  }
  const found = [];
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else if (name === uvName) found.push(p);
    }
  };
  walk(destDir);
  if (!found.length) throw new Error("Standalone uv archive did not contain " + uvName);
  if (found[0] !== uvPath) fs.copyFileSync(found[0], uvPath);
  try { fs.chmodSync(uvPath, 0o755); } catch {}
  return uvPath;
}
async function ensureUv(baseDir, pushLog) {
  const bootDir = path.join(baseDir, "uv-boot");
  const uvExe = process.platform === "win32" ? path.join(bootDir, "Scripts", "uv.exe") : path.join(bootDir, "bin", "uv");
  if (fs.existsSync(uvExe)) return uvExe;
  const standalone = path.join(baseDir, "uv-standalone", process.platform === "win32" ? "uv.exe" : "uv");
  if (fs.existsSync(standalone)) return standalone;
  try {
    const probe = await runProc("uv", ["--version"], { timeoutMs: 15000 });
    if (probe) return "uv";
  } catch {}
  const sys = await findSystemPython();
  if (sys) {
    pushLog("Setting up uv (Python environment manager) with " + sys.cmd + (sys.prefix.length ? " " + sys.prefix.join(" ") : "") + "…");
    try {
      if (!fs.existsSync(venvPython(bootDir))) await runProc(sys.cmd, [...sys.prefix, "-m", "venv", bootDir], { timeoutMs: 120000, onLog: pushLog });
      await runProc(venvPython(bootDir), ["-m", "pip", "install", "--quiet", "--disable-pip-version-check", "--no-cache-dir", "uv"], { timeoutMs: 300000, onLog: pushLog });
      if (fs.existsSync(uvExe)) return uvExe;
    } catch (e) {
      pushLog("Could not install uv with the system Python: " + String(e.message || e).slice(-300));
    }
  } else {
    pushLog("No usable system Python found (tried python, py, and python3).");
  }
  return downloadStandaloneUv(baseDir, pushLog);
}
async function ensureTtsVenv(baseDir, venvDir, pushLog) {
  const py = venvPython(venvDir);
  if (fs.existsSync(py)) {
    const info = await pyInfo(py);
    if (!shouldRebuildTtsVenv(info)) return { py, uv: null };
    pushLog("Existing voice environment uses unsupported Python " + (info ? info.major + "." + info.minor + " (" + info.bits + "-bit)" : "(unknown)") + "; rebuilding with Python 3.12…");
    fs.rmSync(venvDir, { recursive: true, force: true });
  }
  const uv = await ensureUv(baseDir, pushLog);
  pushLog("Creating Python 3.12 environment (downloads Python if needed)…");
  await runProc(uv, ["venv", "--python", "3.12", "--seed", venvDir], { timeoutMs: 600000, onLog: pushLog });
  return { py, uv };
}
async function pipInstall(env, pkgs, timeoutMs, pushLog) {
  if (env.uv) return runProc(env.uv, ["pip", "install", "--python", env.py, ...pkgs], { timeoutMs, onLog: pushLog });
  return runProc(env.py, ["-m", "pip", "install", "--disable-pip-version-check", "--no-cache-dir", ...pkgs], { timeoutMs, onLog: pushLog });
}

export function makeTts({ dir = defaultTtsDir(), isLmBusy = () => false, synthRunner = null, log = console } = {}) {
  const rigDir = path.join(dir, "kokoro");
  const cloneDir = path.join(dir, "clone");
  const state = {
    rigInstalling: false,
    cloneInstalling: false,
    lastError: "",
    logs: [],
  };
  const queue = [];
  let draining = false;

  let logCarry = "";
  const pushLogLine = (line) => {
    let s = String(line || "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").trim();
    if (!s) return;
    if (s.length > 800) s = "…" + s.slice(-800);
    state.logs.push({ at: Date.now(), line: s });
    if (state.logs.length > 200) state.logs.splice(0, state.logs.length - 200);
  };
  const pushLog = (chunk) => {
    logCarry += String(chunk || "");
    const parts = logCarry.split(/\r\n|\n|\r/);
    logCarry = parts.pop() || "";
    for (const part of parts) pushLogLine(part);
    if (logCarry.length > 2000) { pushLogLine(logCarry); logCarry = ""; }
  };

  const isRigInstalled = () => fs.existsSync(path.join(rigDir, "kokoro-v1.0.onnx")) && fs.existsSync(path.join(rigDir, "voices-v1.0.bin")) && fs.existsSync(venvPython(path.join(rigDir, "venv")));
  const isCloneInstalled = () => fs.existsSync(path.join(cloneDir, ".installed")) && fs.existsSync(venvPython(path.join(cloneDir, "venv")));

  function status() {
    return {
      ok: true,
      rig: {
        engine: "kokoro-82m",
        label: "Kokoro-82M (ONNX)",
        installed: isRigInstalled(),
        installing: state.rigInstalling,
        diskMb: 330,
        vramGb: 0.5,
        voiceCount: KOKORO_VOICES.length,
      },
      clone: {
        engine: "f5-tts",
        label: "F5-TTS (Voice Clone)",
        installed: isCloneInstalled(),
        installing: state.cloneInstalling,
        diskMb: 1200,
        vramGb: 3.0,
      },
      voices: KOKORO_VOICES,
      queueDepth: queue.length,
      lmBusy: !!isLmBusy(),
      lastError: state.lastError,
    };
  }

  async function install(engine = "rig") {
    const eng = engine === "clone" ? "clone" : "rig";
    if (eng === "rig" && state.rigInstalling) return { ok: true, installing: true, status: status() };
    if (eng === "clone" && state.cloneInstalling) return { ok: true, installing: true, status: status() };
    state.lastError = "";
    const targetDir = eng === "clone" ? cloneDir : rigDir;
    const venvDir = path.join(targetDir, "venv");
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    if (eng === "rig") state.rigInstalling = true; else state.cloneInstalling = true;
    try {
      const env = await ensureTtsVenv(dir, venvDir, pushLog);
      const py = env.py;
      if (eng === "rig") {
        pushLog("Installing kokoro-onnx and soundfile…");
        await pipInstall(env, ["kokoro-onnx", "soundfile"], 600000, pushLog);
        const dlPy = [
          "import urllib.request, os",
          "base = 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/'",
          "for fn in ('kokoro-v1.0.onnx', 'voices-v1.0.bin'):",
          "    p = os.path.join(r'" + rigDir.replace(/\\/g, "/") + "', fn)",
          "    if not os.path.exists(p): urllib.request.urlretrieve(base + fn, p)",
        ].join("\n");
        pushLog("Downloading Kokoro-82M ONNX weights (~330 MB)…");
        await runProc(py, ["-c", dlPy], { timeoutMs: 600000, onLog: pushLog });
      } else {
        pushLog("Installing F5-TTS (~1.2 GB weights downloaded on first use)…");
        await pipInstall(env, ["f5-tts", "soundfile"], 1200000, pushLog);
        fs.writeFileSync(path.join(cloneDir, ".installed"), new Date().toISOString());
      }
      pushLog("Installed " + eng + " TTS successfully.");
      return { ok: true, status: status() };
    } catch (e) {
      if (logCarry.trim()) pushLogLine(logCarry);
      logCarry = "";
      state.lastError = String(e.message || e);
      if (state.lastError.length > 1600) state.lastError = "…" + state.lastError.slice(-1600);
      pushLog("Install error: " + state.lastError);
      return { ok: false, error: state.lastError, status: status() };
    } finally {
      if (eng === "rig") state.rigInstalling = false; else state.cloneInstalling = false;
    }
  }

  async function waitForLmIdle(maxWaitMs = 8000) {
    const start = Date.now();
    while (isLmBusy() && (Date.now() - start) < maxWaitMs) {
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  async function maybeTranscode(wavPath, format = "mp3") {
    const fmt = format === "opus" ? "opus" : format === "wav" ? "wav" : "mp3";
    if (fmt === "wav") return { buffer: fs.readFileSync(wavPath), contentType: "audio/wav" };
    const outPath = wavPath + "." + (fmt === "opus" ? "ogg" : "mp3");
    try {
      const args = fmt === "opus"
        ? ["-y", "-i", wavPath, "-c:a", "libopus", "-b:a", "32k", outPath]
        : ["-y", "-i", wavPath, "-c:a", "libmp3lame", "-b:a", "64k", outPath];
      await runProc("ffmpeg", args, { timeoutMs: 25000 });
      const buffer = fs.readFileSync(outPath);
      return { buffer, contentType: fmt === "opus" ? "audio/ogg; codecs=opus" : "audio/mpeg" };
    } catch {
      return { buffer: fs.readFileSync(wavPath), contentType: "audio/wav" };
    } finally {
      try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch {}
    }
  }

  async function executeSpeak(req) {
    await waitForLmIdle();
    if (typeof synthRunner === "function") return await synthRunner(req);
    const engine = req.engine === "clone" ? "clone" : "rig";
    const text = String(req.text || "").trim().slice(0, 1800);
    if (!text) throw new Error("Empty text");
    const tmpId = crypto.randomUUID();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-tts-"));
    const outWav = path.join(tmpDir, tmpId + ".wav");
    const refFile = path.join(tmpDir, tmpId + "-ref.wav");
    try {
      if (engine === "rig") {
        if (!isRigInstalled()) throw new Error("Rig voices (Kokoro-82M) not installed yet.");
        const voice = KOKORO_VOICES.includes(req.voice) ? req.voice : "af_heart";
        const speed = Math.max(0.5, Math.min(2.0, Number(req.speed) || 1.0));
        const py = venvPython(path.join(rigDir, "venv"));
        const code = [
          "import sys, soundfile as sf",
          "from kokoro_onnx import Kokoro",
          "k = Kokoro(sys.argv[1], sys.argv[2])",
          "samples, sr = k.create(sys.argv[3], voice=sys.argv[4], speed=float(sys.argv[5]), lang='en-us')",
          "sf.write(sys.argv[6], samples, sr)",
        ].join("; ");
        await runProc(py, ["-c", code, path.join(rigDir, "kokoro-v1.0.onnx"), path.join(rigDir, "voices-v1.0.bin"), text, voice, String(speed), outWav], { timeoutMs: 60000 });
        return await maybeTranscode(outWav, req.format || "mp3");
      } else {
        if (!isCloneInstalled()) throw new Error("Voice clone (F5-TTS) not installed yet.");
        if (!req.refAudioBase64) throw new Error("Missing reference voice clip for cloning.");
        const rawB64 = String(req.refAudioBase64).replace(/^data:[^;]+;base64,/, "");
        fs.writeFileSync(refFile, Buffer.from(rawB64, "base64"), { mode: 0o600 });
        const py = venvPython(path.join(cloneDir, "venv"));
        const refText = String(req.refText || "").trim();
        await runProc(py, ["-m", "f5_tts.infer.infer_cli", "--ref_audio", refFile, "--ref_text", refText, "--gen_text", text, "--output_file", outWav], { timeoutMs: 120000 });
        return await maybeTranscode(outWav, req.format || "mp3");
      }
    } finally {
      // Immediately wipe ephemeral audio and reference clips so no plaintext lingers on disk
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  function drain() {
    if (draining || !queue.length) return;
    draining = true;
    const item = queue.shift();
    executeSpeak(item.req)
      .then((res) => item.resolve(res))
      .catch((err) => item.reject(err))
      .finally(() => { draining = false; drain(); });
  }

  function speak(req) {
    return new Promise((resolve, reject) => {
      if (queue.length >= 12) return reject(new Error("TTS queue is full; try again shortly."));
      queue.push({ req, resolve, reject });
      drain();
    });
  }

  return { status, install, speak, logs: () => state.logs.slice() };
}
