// Measured GPU/RAM per process (gpumem.js) with mocked nvidia-smi, PowerShell, ps and ss output.
import { makeGpuMeter, fixtureRunner, parseWin, parseNvApps, parseNetstat, winScript } from "../gpumem.js";
import { residualNote, memBrief, makeComfyGpu } from "../comfygpu.js";
import { startMockComfy } from "./mock-comfy.mjs";
const MiB = 1024 * 1024, GiB = 1024 ** 3;
let fails = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`); if (!ok) fails++; };
const near = (a, b) => a != null && Math.abs(a - b) < 1024;

// ---- Windows (WDDM): nvidia-smi says [N/A] per process, the GPU counters have the real numbers ----
const winJson = {
  procs: [
    { ProcessId: 4, ParentProcessId: 0, Name: "System", WorkingSetSize: 1e6, PrivatePageCount: 1e5 },
    { ProcessId: 9000, ParentProcessId: 1, Name: "cmd.exe", WorkingSetSize: 4 * MiB, PrivatePageCount: 2 * MiB },          // helper-started wrapper
    { ProcessId: 9100, ParentProcessId: 9000, Name: "python.exe", WorkingSetSize: 9 * GiB, PrivatePageCount: 11 * GiB },  // ComfyUI (listens on 8188)
    { ProcessId: 9200, ParentProcessId: 9100, Name: "python.exe", WorkingSetSize: 200 * MiB, PrivatePageCount: 150 * MiB },
    { ProcessId: 7000, ParentProcessId: 1, Name: "LM Studio.exe", WorkingSetSize: 500 * MiB, PrivatePageCount: 400 * MiB },
    { ProcessId: 7100, ParentProcessId: 7000, Name: "LM Studio.exe", WorkingSetSize: 1.5 * GiB, PrivatePageCount: 1.2 * GiB },
    { ProcessId: 6000, ParentProcessId: 1, Name: "chrome.exe", WorkingSetSize: 800 * MiB, PrivatePageCount: 600 * MiB },
  ],
  listen: 9100,
  counters: [
    { Path: "\\\\pc\\gpu process memory(pid_9100_luid_0x00000000_0x0000d1a3_phys_0)\\dedicated usage", InstanceName: "pid_9100_luid_0x00000000_0x0000d1a3_phys_0", CookedValue: 7.5 * GiB },
    { Path: "\\\\pc\\gpu process memory(pid_9100_luid_0x00000000_0x0000d1a3_phys_0)\\shared usage", InstanceName: "pid_9100_luid_0x00000000_0x0000d1a3_phys_0", CookedValue: 2 * GiB },
    { Path: "\\\\pc\\gpu process memory(pid_7100_luid_0x00000000_0x0000d1a3_phys_0)\\dedicated usage", InstanceName: "pid_7100_luid_0x00000000_0x0000d1a3_phys_0", CookedValue: 6 * GiB },
    { Path: "\\\\pc\\gpu process memory(pid_7100_luid_0x00000000_0x0000d1a3_phys_0)\\shared usage", InstanceName: "pid_7100_luid_0x00000000_0x0000d1a3_phys_0", CookedValue: 0.1 * GiB },
    { Path: "\\\\pc\\gpu process memory(pid_6000_luid_0x00000000_0x0000d1a3_phys_0)\\dedicated usage", InstanceName: "pid_6000_luid_0x00000000_0x0000d1a3_phys_0", CookedValue: 0.3 * GiB },
  ],
  countersOk: true,
};
{
  const m = makeGpuMeter({
    platform: "win32", comfyUrl: () => "http://127.0.0.1:8188", comfyPid: () => 9000,
    run: fixtureRunner({
      "nvidia-smi --query-gpu=index,name,memory.used,memory.total": "0, NVIDIA GeForce RTX 4090, 15000, 24564\n",
      "nvidia-smi --query-compute-apps=pid,used_memory": "9100, [N/A]\n7100, [N/A]\n",
      "powershell.exe -NoProfile": JSON.stringify(winJson),
    }),
  });
  const r = await m.measure();
  check("win: whole GPU from nvidia-smi", r.device?.total === 24564 * MiB && r.device?.used === 15000 * MiB, JSON.stringify(r.device));
  check("win: ComfyUI = helper-started wrapper + port owner + children", JSON.stringify(r.comfy?.pids) === "[9000,9100,9200]", JSON.stringify(r.comfy?.pids));
  check("win: ComfyUI VRAM from the GPU counters when nvidia-smi says N/A", near(r.comfy?.vram, 7.5 * GiB) && r.comfy.vramSource === "windows-gpu-counters", String(r.comfy?.vram));
  check("win: ComfyUI shared GPU memory", near(r.comfy?.shared, 2 * GiB));
  check("win: ComfyUI RAM = working sets of its processes", near(r.comfy?.ram, 4 * MiB + 9 * GiB + 200 * MiB), String(r.comfy?.ram));
  check("win: LM Studio found by name with its worker", JSON.stringify(r.lm?.pids) === "[7000,7100]" && near(r.lm?.vram, 6 * GiB), JSON.stringify(r.lm));
  check("win: Other = device used − ComfyUI − LM Studio", near(r.other, 15000 * MiB - 7.5 * GiB - 6 * GiB), String(r.other));
  check("win: script asks for the port and both counters", /LocalPort 8188/.test(winScript(8188)) && /Dedicated Usage/.test(winScript(8188)) && /Shared Usage/.test(winScript(8188)));
  // cached
  const r2 = await m.measure();
  check("win: cached for a few seconds", r2 === r);
}
// Windows without Get-NetTCPConnection results: netstat fallback; no external ComfyUI owner pid
{
  const j = { ...winJson, listen: null };
  const m = makeGpuMeter({
    platform: "win32", comfyUrl: () => "http://127.0.0.1:8188",
    run: fixtureRunner({
      "C:\\Windows\\System32\\nvidia-smi.exe --query-gpu=index,name,memory.used,memory.total": "0, RTX 3060, 9000, 12288",
      "C:\\Windows\\System32\\nvidia-smi.exe --query-compute-apps=pid,used_memory": "",
      "powershell.exe -NoProfile": JSON.stringify(j),
      "netstat -ano": "  Proto  Local Address          Foreign Address        State           PID\n  TCP    127.0.0.1:8188         0.0.0.0:0              LISTENING       9100\n  TCP    127.0.0.1:81880        0.0.0.0:0              LISTENING       1234\n",
    }),
  });
  const r = await m.measure();
  check("win: nvidia-smi found at System32 when not on PATH", r.device?.total === 12288 * MiB);
  check("win: netstat fallback finds the port owner", JSON.stringify(r.comfy?.pids) === "[9100,9200]", JSON.stringify(r.comfy?.pids));
  check("win: counters still give VRAM", near(r.comfy?.vram, 7.5 * GiB));
}
// Windows with counters missing (localized names) → VRAM unknown, note says why
{
  const j = { ...winJson, counters: [], countersOk: false };
  const m = makeGpuMeter({ platform: "win32", comfyUrl: () => "http://127.0.0.1:8188", run: fixtureRunner({ "nvidia-smi --query-gpu=index,name,memory.used,memory.total": "0, RTX 3060, 9000, 12288", "nvidia-smi --query-compute-apps=pid,used_memory": "9100, [N/A]", "powershell.exe -NoProfile": JSON.stringify(j) }) });
  const r = await m.measure();
  check("win: no counters → ComfyUI VRAM unknown but RAM measured", r.comfy?.vram == null && r.comfy?.ram > 9 * GiB);
  check("win: note explains the missing per-process GPU number", r.notes.some((n) => /GPU Process Memory/.test(n)), JSON.stringify(r.notes));
}

// ---- Linux: nvidia-smi per process works ----
{
  const m = makeGpuMeter({
    platform: "linux", comfyUrl: () => "http://127.0.0.1:8188",
    run: fixtureRunner({
      "nvidia-smi --query-gpu=index,name,memory.used,memory.total": "0, NVIDIA RTX A4000, 12000, 16376\n",
      "nvidia-smi --query-compute-apps=pid,used_memory": "3100, 8200\n5100, 3000\n",
      "ps -eo pid=,ppid=,rss=,comm=": "    1     0  1000 systemd\n 3100     1 6291456 python3\n 3150  3100 102400 python3\n 5000     1 512000 lm-studio\n 5100  5000 2097152 llmworker\n",
      "ss -ltnpH sport = :8188": 'LISTEN 0 128 127.0.0.1:8188 0.0.0.0:* users:(("python3",pid=3100,fd=12))\n',
    }),
  });
  const r = await m.measure();
  check("linux: ComfyUI VRAM from nvidia-smi", r.comfy?.vram === 8200 * MiB && r.comfy.vramSource === "nvidia-smi", JSON.stringify(r.comfy));
  check("linux: ComfyUI RAM from RSS incl. children", r.comfy?.ram === (6291456 + 102400) * 1024);
  check("linux: LM Studio + worker", r.lm?.vram === 3000 * MiB && JSON.stringify(r.lm.pids) === "[5000,5100]");
  check("linux: other", r.other === (12000 - 8200 - 3000) * MiB, String(r.other));
}
// Linux, ss gives nothing → lsof
{
  const m = makeGpuMeter({ platform: "linux", comfyUrl: () => "http://localhost:8188", run: fixtureRunner({ "nvidia-smi --query-gpu=index,name,memory.used,memory.total": "0, X, 1, 2", "nvidia-smi --query-compute-apps=pid,used_memory": "", "ps -eo pid=,ppid=,rss=,comm=": " 3100 1 1000 python3\n", "ss -ltnpH sport = :8188": "", "lsof -nP -iTCP:8188 -sTCP:LISTEN -t": "3100\n" }) });
  const r = await m.measure();
  check("linux: lsof fallback, and no entry in compute-apps means 0 VRAM", JSON.stringify(r.comfy?.pids) === "[3100]" && r.comfy.vram === 0, JSON.stringify(r.comfy));
}

// ---- no NVIDIA (AMD/Intel/CPU): graceful ----
{
  const m = makeGpuMeter({ platform: "linux", comfyUrl: () => "http://127.0.0.1:8188", run: fixtureRunner({ "ps -eo pid=,ppid=,rss=,comm=": " 3100 1 1000 python3\n", "ss -ltnpH sport = :8188": 'users:(("python3",pid=3100,fd=12))' }) });
  const r = await m.measure();
  check("no NVIDIA: no devices, ComfyUI RAM still measured, VRAM unknown", r.ok && !r.devices.length && r.comfy?.ram === 1000 * 1024 && r.comfy.vram == null && r.other == null);
  check("no NVIDIA: note says only ComfyUI's report is shown", r.notes.some((n) => /nvidia-smi isn't available/.test(n)), JSON.stringify(r.notes));
}
// ---- remote ComfyUI: not measured ----
{
  const m = makeGpuMeter({ platform: "linux", comfyUrl: () => "http://192.168.1.50:8188", run: fixtureRunner({ "nvidia-smi --query-gpu=index,name,memory.used,memory.total": "0, X, 100, 200", "ps -eo pid=,ppid=,rss=,comm=": " 1 0 1 init\n" }) });
  const r = await m.measure();
  check("remote ComfyUI: no process numbers, note explains", r.comfy == null && r.notes.some((n) => /another machine/.test(n)));
}
// ---- a runner that throws/hangs is contained ----
{
  const m = makeGpuMeter({ platform: "linux", run: async () => { throw new Error("boom"); }, log: { warn() {} } });
  const r = await m.measure();
  check("a failing command doesn't throw out of measure()", r && r.ok === false && /boom/.test(r.notes.join(" ")));
}
// ---- parsers + residual ----
check("parseNvApps keeps [N/A] as null", parseNvApps("12, [N/A]\n13, 100").get(12) === null && parseNvApps("13, 100").get(13) === 100 * MiB);
check("parseNetstat matches the exact port only", JSON.stringify(parseNetstat("TCP 0.0.0.0:8188 0.0.0.0:0 LISTENING 5\nTCP 0.0.0.0:18188 0.0.0.0:0 LISTENING 6\nTCP 127.0.0.1:8188 127.0.0.1:5 ESTABLISHED 7", 8188)) === "[5]");
check("parseWin tolerates single objects and garbage", parseWin("{\"procs\":{\"ProcessId\":5,\"ParentProcessId\":1,\"Name\":\"a\"},\"listen\":5}")?.procs.length === 1 && parseWin("nope") === null);
check("residual note when ComfyUI still holds memory after unload", /Stop ComfyUI/.test(residualNote({ comfyVram: 1.5 * GiB, comfyRam: 6 * GiB }, { owned: true }) || ""));
check("no residual note when it's small", residualNote({ comfyVram: 0.4 * GiB, comfyRam: 1 * GiB }) === null);
check("memBrief", memBrief({ ok: true, device: { used: 1, total: 2 }, comfy: { vram: 3, ram: 4, shared: 5 }, lm: { vram: 6 } }).comfyShared === 5);

// ---- free() reports measured before/after for VRAM and RAM, and the residual hint ----
{
  const mc = await startMockComfy(0);
  const C = `http://127.0.0.1:${mc.server ? mc.server.address().port : mc.port}`;
  const snaps = [
    { ok: true, device: { used: 20 * GiB, total: 24 * GiB }, comfy: { vram: 12 * GiB, ram: 14 * GiB, shared: 1 * GiB }, lm: null },
    { ok: true, device: { used: 9.5 * GiB, total: 24 * GiB }, comfy: { vram: 1.4 * GiB, ram: 3.2 * GiB, shared: 0 }, lm: null },
  ];
  let calls = 0;
  const meter = { measure: async () => snaps[Math.min(calls++, snaps.length - 1)] };
  const cfg = { comfyGpu: { autoFreeMin: 0 } };
  const g = makeComfyGpu({ cfg, save() {}, comfyBase: () => C, lm: { get: async () => ({ models: [] }), post: async () => ({}) }, proc: { owned: () => true, canStart: () => false }, log: { info() {}, warn() {} }, meter });
  const r = await g.free({ why: "test" });
  check("free: measured before/after in the result", r.before.mem?.comfyVram === 12 * GiB && r.after.mem?.comfyVram === 1.4 * GiB && r.measured === true, JSON.stringify({ b: r.before.mem, a: r.after.mem }));
  check("free: freed VRAM and RAM are the measured deltas", near(r.freedBytes, 10.6 * GiB) && near(r.freedRamBytes, 10.8 * GiB), `${r.freedBytes} ${r.freedRamBytes}`);
  check("free: residual hint points to Stop ComfyUI", /1\.4 GB of GPU memory/.test(r.residual || "") && /3\.2 GB of RAM/.test(r.residual) && /Stop ComfyUI/.test(r.residual), r.residual);
  const st = await g.status();
  check("status includes the measured memory", st.mem && st.mem.comfy?.vram != null);
  (mc.server || mc).close?.();
}

console.log(fails ? `\n${fails} failed` : "\nAll gpumem tests passed");
process.exit(fails ? 1 : 0);
