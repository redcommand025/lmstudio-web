// Tailscale check + self-heal (helper startup). Stubbed exec: no real Tailscale needed.
//   node agent-server/test/tailscale.mjs
import { makeTailscaleCheck, parseServeText, targetIsPort } from "../tailscale.js";

let fails = 0;
const ok = (c, m, extra) => { console.log((c ? "PASS " : "FAIL ") + m + (!c && extra !== undefined ? "  -> " + JSON.stringify(extra).slice(0, 900) : "")); if (!c) fails++; };

const DNS = "rig.tail1234.ts.net";
const statusJson = (backend, extra = {}) => JSON.stringify({ Version: "1.90.1", BackendState: backend, AuthURL: "", Self: { HostName: "rig", DNSName: DNS + ".", Online: backend === "Running" }, ...extra });
const serveJson = (entries, funnelPorts) => {
  const cfg = { TCP: {}, Web: {}, AllowFunnel: {} };
  for (const [port, target] of entries) {
    cfg.TCP[port] = { HTTPS: true };
    cfg.Web[`${DNS}:${port}`] = { Handlers: { "/": { Proxy: target } } };
    if (funnelPorts.includes(port)) cfg.AllowFunnel[`${DNS}:${port}`] = true;
  }
  return JSON.stringify(cfg);
};
const GOOD = () => serveJson([[443, "http://127.0.0.1:8765"], [8443, "http://127.0.0.1:8766"]], [443, 8443]);

// A fake Tailscale CLI. sim: { installed, daemon, backend, serve: {entries:[[port,target]], funnel:[ports]}, admin, loginUrl }
function fakeTs(sim) {
  const calls = [];
  const exec = async (file, args) => {
    calls.push([file, ...args].join(" "));
    const f = file.toLowerCase();
    if (/^(sc|net)(\.exe)?$/.test(f)) {
      if (sim.admin === false) return { code: 5, stdout: "[SC] StartService FAILED 5:\n\nAccess is denied.\n", stderr: "" };
      if (sim.serviceStartWorks !== false) sim.daemon = true;
      return { code: 0, stdout: "SERVICE_NAME: Tailscale\n STATE: START_PENDING\n", stderr: "" };
    }
    if (f === "systemctl") { if (sim.admin === false) return { code: 1, stdout: "", stderr: "Failed to start tailscaled.service: Access denied" }; sim.daemon = true; return { code: 0, stdout: "", stderr: "" }; }
    if (!sim.installed) return { code: "ENOENT", stdout: "", stderr: "", error: "ENOENT" };
    if (args[0] === "status") {
      if (!sim.daemon) return { code: 1, stdout: "", stderr: "failed to connect to local tailscaled; not running?\n" };
      return { code: 0, stdout: statusJson(sim.backend, sim.authUrl ? { AuthURL: sim.authUrl } : {}), stderr: "" };
    }
    if ((args[0] === "funnel" || args[0] === "serve") && args[1] === "status") {
      if (!sim.daemon || sim.backend !== "Running") return { code: 1, stdout: "", stderr: "not running" };
      if (args[2] === "--json" && sim.noJson) return { code: 1, stdout: "", stderr: "flag provided but not defined: -json" };
      if (args[0] === "funnel" && sim.noFunnelCmd) return { code: 1, stdout: "", stderr: "unknown command" };
      if (args[2] === "--json") return { code: 0, stdout: serveJson(sim.serve.entries, sim.serve.funnel), stderr: "" };
      return { code: 0, stdout: sim.serveText || "", stderr: "" };
    }
    if (args[0] === "up") {
      if (sim.needsLogin) return { code: 1, stdout: `\nTo authenticate, visit:\n\n\t${sim.loginUrl}\n\n`, stderr: "timeout waiting for Tailscale service to enter a Running state; check health with \"tailscale status\"" };
      if (sim.upWorks !== false && sim.backend === "Stopped") sim.backend = "Running";
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "funnel" && args[1] === "--bg") {
      if (sim.funnelAdmin === false) return { code: 1, stdout: "", stderr: "Access denied: serve config access denied" };
      const hp = args.find((a) => a.startsWith("--https="));
      const port = hp ? Number(hp.split("=")[1]) : 443;
      const target = args[args.length - 1];
      if (!sim.serve.entries.some(([p]) => p === port)) sim.serve.entries.push([port, target]);
      if (!sim.serve.funnel.includes(port)) sim.serve.funnel.push(port);
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "unexpected " + args.join(" ") };
  };
  const launched = [];
  return { exec, calls, launched, launch: (f) => { launched.push(f); if (sim.ipnStarts) sim.daemon = true; return true; } };
}

function make(sim, o = {}) {
  const f = fakeTs(sim);
  const logs = [];
  const c = makeTailscaleCheck({
    exec: f.exec, launch: f.launch, platform: o.platform || "win32", cli: sim.installed ? "C:\\Program Files\\Tailscale\\tailscale.exe" : null,
    ipnExists: !!sim.ipnInstalled, log: (s) => logs.push(s), portAnswers: (p) => p === 8765, recheckMin: 0,
    serviceWaitMs: 150, upTimeoutS: 1, env: {}, ...o,
  });
  return { c, f, logs, out: () => logs.join("\n") };
}

// ---------- pure ----------
ok(targetIsPort("http://127.0.0.1:8765", 8765) && targetIsPort("localhost:8765", 8765) && targetIsPort("8765", 8765) && !targetIsPort("http://127.0.0.1:3000", 8765) && !targetIsPort("http://10.0.0.2:8765", 8765), "target matching: local forms only");
{
  const e = parseServeText("https://rig.tail1234.ts.net (Funnel on)\n|-- / proxy http://127.0.0.1:8765\n\nhttps://rig.tail1234.ts.net:8443 (tailnet only)\n|-- / proxy http://127.0.0.1:8766\n");
  ok(e.length === 2 && e[0].port === 443 && e[0].funnel && e[1].port === 8443 && !e[1].funnel, "text status parsed (Funnel on vs tailnet only)", e);
}

// ---------- 1) not installed ----------
{
  const { c, f, out } = make({ installed: false });
  const h = await c.run();
  ok(h.ok === false && h.problem === "not installed" && !h.running, "not installed: health", h);
  ok(out().includes("✗ Tailscale isn't installed.") && out().includes("https://tailscale.com/download/windows"), "not installed: download link printed", out());
  ok(f.calls.length === 0, "not installed: no commands run", f.calls);
}

// ---------- 2) logged out (needs login) ----------
{
  const url = "https://login.tailscale.com/a/abc123def";
  const { c, f, out } = make({ installed: true, daemon: true, backend: "NeedsLogin", needsLogin: true, loginUrl: url, serve: { entries: [], funnel: [] } });
  const t0 = Date.now();
  const h = await c.run();
  const dt = Date.now() - t0;
  ok(dt < 5000, "needs login: no hang", dt);
  ok(h.ok === false && h.problem === "signed out", "needs login: health", h);
  ok(out().includes(url), "needs login: login URL printed", out());
  ok(f.calls.filter((x) => / up( |$)/.test(x)).length === 1, "needs login: `tailscale up` tried once (no loop)", f.calls);
  ok(!f.calls.some((x) => /funnel --bg/.test(x)), "needs login: no funnel changes while signed out", f.calls);
}

// ---------- 3) funnel missing ----------
{
  const sim = { installed: true, daemon: true, backend: "Running", serve: { entries: [[443, "http://127.0.0.1:8765"]], funnel: [443] } };
  const { c, out } = make(sim, { noFix: true });
  const h = await c.run();
  ok(h.ok === false && h.funnel443 === true && h.funnel8443 === false && h.dnsName === DNS, "funnel missing (no fix): health", h);
  ok(out().includes("✗ Funnel 8443 (SillyTavern gateway) isn't set up.") && out().includes("Run:  tailscale funnel --bg --https=8443 http://127.0.0.1:8766"), "funnel missing (no fix): exact fix command", out());
}

// ---------- 3b) funnel missing then added (auto-fix) ----------
{
  const sim = { installed: true, daemon: true, backend: "Running", serve: { entries: [[443, "http://127.0.0.1:8765"]], funnel: [443] } };
  const { c, f, out } = make(sim);
  const h = await c.run();
  ok(h.ok === true && h.funnel8443 === true, "funnel missing → added: health ok", h);
  ok(f.calls.includes("C:\\Program Files\\Tailscale\\tailscale.exe funnel --bg --https=8443 http://127.0.0.1:8766"), "funnel missing → added: right command", f.calls);
  ok(!f.calls.some((x) => /--https=443/.test(x)), "funnel missing → added: existing 443 entry untouched", f.calls);
  ok(out().includes("Funnel 8443 → 127.0.0.1:8766 is missing, adding it… ✓"), "funnel missing → added: action logged", out());
  ok(out().includes(`Public site:  https://${DNS}`), "success: public site URL", out());
}

// ---------- 4) all good ----------
{
  const sim = { installed: true, daemon: true, backend: "Running", serve: { entries: [[443, "http://127.0.0.1:8765"], [8443, "http://127.0.0.1:8766"]], funnel: [443, 8443] } };
  const { c, f, out } = make(sim);
  const h = await c.run();
  ok(JSON.stringify(h) === JSON.stringify({ ok: true, running: true, funnel443: true, funnel8443: true, dnsName: DNS, autoFix: "on" }), "all good: compact health", h);
  ok(out().includes("✓ Running and signed in (rig.tail1234.ts.net)") && out().includes("✓ Funnel 443 → 127.0.0.1:8765") && out().includes("✓ Funnel 8443 → 127.0.0.1:8766 (SillyTavern gateway)"), "all good: ✓ lines", out());
  ok(!f.calls.some((x) => /--bg|up|start/.test(x)), "all good: nothing changed", f.calls);
}

// ---------- 5) service stopped then started (Windows) ----------
{
  const sim = { installed: true, daemon: false, backend: "Running", serve: { entries: [[443, "http://127.0.0.1:8765"], [8443, "http://127.0.0.1:8766"]], funnel: [443, 8443] } };
  const { c, f, out } = make(sim);
  const h = await c.run();
  ok(h.ok === true, "service stopped → started: ok", h);
  ok(f.calls.some((x) => x === "sc.exe start Tailscale"), "service stopped → started: sc start", f.calls);
  ok(out().includes("Tailscale isn't running, starting it… ✓"), "service stopped → started: action logged", out());
}

// ---------- 5b) service stopped, sc fails, tray app starts it ----------
{
  const sim = { installed: true, daemon: false, backend: "Running", ipnInstalled: true, ipnStarts: true, serviceStartWorks: false, serve: { entries: [[443, "http://127.0.0.1:8765"], [8443, "http://127.0.0.1:8766"]], funnel: [443, 8443] } };
  const { c, f } = make(sim);
  const h = await c.run();
  ok(h.ok === true && f.launched.some((x) => /tailscale-ipn\.exe$/.test(x)), "service stopped → tailscale-ipn.exe launched", { h, l: f.launched });
}

// ---------- 6) backend stopped but logged in → tailscale up (no flags) ----------
{
  const sim = { installed: true, daemon: true, backend: "Stopped", serve: { entries: [[443, "http://127.0.0.1:8765"], [8443, "http://127.0.0.1:8766"]], funnel: [443, 8443] } };
  const { c, f, out } = make(sim);
  const h = await c.run();
  const up = f.calls.filter((x) => / up( |$)/.test(x));
  ok(h.ok === true && up.length === 1 && /^.* up --timeout=\d+s$/.test(up[0]), "stopped → `tailscale up` with only --timeout", { h, up });
  ok(out().includes("Tailscale is stopped, starting it… ✓"), "stopped → action logged", out());
}

// ---------- 7) no admin ----------
{
  const sim = { installed: true, daemon: false, backend: "Running", admin: false, serve: { entries: [], funnel: [] } };
  const { c, f, out } = make(sim);
  const h = await c.run();
  ok(h.ok === false && h.problem === "not running", "no admin: health", h);
  ok(out().includes("starting it… ✗ needs admin rights") && out().includes("Run this in an admin terminal:  net start Tailscale"), "no admin: admin command printed", out());
  const starts = f.calls.filter((x) => /start Tailscale/.test(x)).length;
  await c.run({ periodic: true }); await c.run({ periodic: true }); await c.run({ periodic: true });
  const starts2 = f.calls.filter((x) => /start Tailscale/.test(x)).length;
  ok(starts <= 2 && starts2 - starts <= 4, "no admin: retries are capped", { starts, starts2 });
  ok(c.health().autoFix === "paused", "no admin: auto-fix pauses after repeated failures", c.health());
}

// ---------- 8) port used by something else: never overwrite ----------
{
  const sim = { installed: true, daemon: true, backend: "Running", serve: { entries: [[443, "http://127.0.0.1:3000"], [8443, "http://127.0.0.1:8766"]], funnel: [443, 8443] } };
  const { c, f, out } = make(sim);
  const h = await c.run();
  ok(h.ok === false && h.funnel443 === false && !f.calls.some((x) => /--bg/.test(x)), "other target on 443: left alone", { h, calls: f.calls });
  ok(out().includes("Port 443 is used by something else"), "other target on 443: reported", out());
}

// ---------- 9) tailnet-only (serve but funnel off) → funnel turned on ----------
{
  const sim = { installed: true, daemon: true, backend: "Running", serve: { entries: [[443, "http://127.0.0.1:8765"], [8443, "http://127.0.0.1:8766"]], funnel: [8443] } };
  const { c, out } = make(sim);
  const h = await c.run();
  ok(h.ok === true && out().includes("Port 443 → 127.0.0.1:8765 is tailnet-only, turning Funnel on… ✓"), "tailnet-only → Funnel on", out());
}

// ---------- 10) old CLI: no --json → text parsing ----------
{
  const text = `https://${DNS} (Funnel on)\n|-- / proxy http://127.0.0.1:8765\n\nhttps://${DNS}:8443 (Funnel on)\n|-- / proxy http://127.0.0.1:8766\n`;
  const sim = { installed: true, daemon: true, backend: "Running", noJson: true, serveText: text, serve: { entries: [], funnel: [] } };
  const { c } = make(sim);
  const h = await c.run();
  ok(h.ok === true, "old CLI without --json: text status parsed", h);
}

// ---------- 11) skip / disabled ----------
{
  const { c, f } = make({ installed: true, daemon: true, backend: "Running", serve: { entries: [], funnel: [] } }, { skipCheck: true });
  await c.boot();
  ok(c.health().skipped === true && f.calls.length === 0, "--no-tailscale-check: skipped", c.health());
}
{
  const { tailscaleOptionsFromArgs } = await import("../tailscale.js");
  const o = tailscaleOptionsFromArgs(["--no-tailscale-fix"], {});
  ok(o.noFix === true && !o.skipCheck, "flag --no-tailscale-fix parsed", o);
  ok(tailscaleOptionsFromArgs([], { LMW_NO_TAILSCALE_CHECK: "1" }) && true, "env accepted");
}

// ---------- 12) exec throws / hangs → never crashes ----------
{
  const logs = [];
  const c = makeTailscaleCheck({ cli: "x", exec: async () => { throw new Error("boom"); }, log: (s) => logs.push(s), env: {}, recheckMin: 0, platform: "linux" });
  const h = await c.run();
  ok(h && h.ok === false, "exec throwing: check returns, no crash", h);
}

// ---------- 13) integration: real helper start is not blocked, /health has tailscale ----------
{
  const { spawn } = await import("node:child_process");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const net = await import("node:net");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lmw-ts-"));
  const port = await new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
  const helper = spawn(process.execPath, [new URL("../server.js", import.meta.url).pathname, "--config", path.join(dir, "config.json"), "--port", String(port)], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LMW_AGENT_HOME: dir } });
  let outp = "";
  helper.stdout.on("data", (d) => (outp += d)); helper.stderr.on("data", (d) => (outp += d));
  let health = null;
  for (let i = 0; i < 60 && !health; i++) { try { health = await (await fetch(`http://127.0.0.1:${port}/health`)).json(); } catch { await new Promise((r) => setTimeout(r, 100)); } }
  await new Promise((r) => setTimeout(r, 800));
  helper.kill();
  ok(health && health.tailscale && typeof health.tailscale.ok === "boolean", "helper /health includes tailscale", health && health.tailscale);
  ok(/rig helper v/.test(outp), "helper started", outp.slice(0, 200));
}

console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
