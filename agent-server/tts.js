// LM Studio Web — optional local TTS manager for Roleplay voices (v2.13.1).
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
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error((stderr || stdout || ("exit " + code)).trim().slice(-400)));
    });
  });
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

  const pushLog = (line) => {
    const s = String(line || "").trim();
    if (!s) return;
    state.logs.push({ at: Date.now(), line: s.slice(0, 300) });
    if (state.logs.length > 120) state.logs.splice(0, state.logs.length - 120);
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
    const pyCmd = process.platform === "win32" ? "python" : "python3";
    try {
      if (!fs.existsSync(venvPython(venvDir))) {
        pushLog("Creating Python venv for " + eng + "…");
        await runProc(pyCmd, ["-m", "venv", venvDir], { timeoutMs: 120000, onLog: pushLog });
      }
      const py = venvPython(venvDir);
      if (eng === "rig") {
        pushLog("Installing kokoro-onnx and soundfile…");
        await runProc(py, ["-m", "pip", "install", "--quiet", "kokoro-onnx", "soundfile"], { timeoutMs: 300000, onLog: pushLog });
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
        await runProc(py, ["-m", "pip", "install", "--quiet", "f5-tts", "soundfile"], { timeoutMs: 600000, onLog: pushLog });
        fs.writeFileSync(path.join(cloneDir, ".installed"), new Date().toISOString());
      }
      pushLog("Installed " + eng + " TTS successfully.");
      return { ok: true, status: status() };
    } catch (e) {
      state.lastError = String(e.message || e);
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
