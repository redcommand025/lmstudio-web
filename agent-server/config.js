// Config loading/saving for the LM Studio Web rig helper.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const DEFAULT_ORIGINS = ["https://redcommand025.github.io"];

export function configDir() {
  return process.env.LMW_AGENT_HOME || path.join(os.homedir(), ".lmstudio-agent");
}

export function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function defaults() {
  return {
    port: 8765,
    host: "127.0.0.1",
    token: crypto.randomBytes(24).toString("base64url"),
    workspaceRoots: [path.join(os.homedir(), "agent-workspace")],
    allowOutsideWorkspace: false,
    allowedOrigins: [...DEFAULT_ORIGINS],
    proxyLmStudio: true,
    lmstudioUrl: "http://localhost:1234",
    lmstudioToken: "",
    comfyuiUrl: "http://127.0.0.1:8188",
    shell: "",
    commandTimeoutSeconds: 120,
    maxOutputChars: 100000,
    browser: { enabled: true, headless: true, persistentProfile: false, executablePath: "", channel: "" },
    searchEndpoint: "",
    mcpServers: {},
  };
}

export function parseArgs(argv) {
  const out = { roots: [], origins: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case "--port": out.port = Number(next()); break;
      case "--host": out.host = next(); break;
      case "--root": case "--workspace": out.roots.push(next()); break;
      case "--allow-outside": out.allowOutside = true; break;
      case "--sandbox": out.allowOutside = false; break;
      case "--origin": out.origins.push(next()); break;
      case "--lmstudio-url": out.lmstudioUrl = next(); break;
      case "--lmstudio-token": out.lmstudioToken = next(); break;
      case "--no-proxy": out.proxy = false; break;
      case "--comfyui-url": out.comfyuiUrl = next(); break;
      case "--sillytavern": out.sillytavern = true; break;
      case "--no-sillytavern": out.sillytavern = false; break;
      case "--config": out.config = next(); break;
      case "--no-tailscale-check": case "--no-tailscale-fix": case "--no-tailscale-recheck": break; // handled in tailscale.js
      case "--rotate-token": out.rotateToken = true; break;
      case "--no-panic-window": case "--panic-window": break; // read by panic.js
      case "--print-token": out.printToken = true; break;
      case "--install-browser": out.installBrowser = true; break;
      case "-h": case "--help": out.help = true; break;
      default: console.warn(`Unknown option: ${a}`);
    }
  }
  return out;
}

export function loadConfig(args) {
  const file = args.config ? path.resolve(expandHome(args.config)) : path.join(configDir(), "config.json");
  let cfg = defaults();
  let created = false;
  if (fs.existsSync(file)) {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    cfg = { ...cfg, ...raw, browser: { ...cfg.browser, ...(raw.browser || {}) }, mcpServers: raw.mcpServers || {} };
  } else created = true;
  if (args.rotateToken) cfg.token = crypto.randomBytes(24).toString("base64url");
  if (args.port) cfg.port = args.port;
  if (args.host) cfg.host = args.host;
  if (args.roots.length) cfg.workspaceRoots = args.roots.map((r) => path.resolve(expandHome(r)));
  if (args.allowOutside !== undefined) cfg.allowOutsideWorkspace = args.allowOutside;
  for (const o of args.origins) if (!cfg.allowedOrigins.includes(o)) cfg.allowedOrigins.push(o.replace(/\/+$/, ""));
  if (args.lmstudioUrl) cfg.lmstudioUrl = args.lmstudioUrl;
  if (args.lmstudioToken !== undefined) cfg.lmstudioToken = args.lmstudioToken;
  if (args.proxy === false) cfg.proxyLmStudio = false;
  if (args.comfyuiUrl) cfg.comfyuiUrl = args.comfyuiUrl;
  if (args.sillytavern !== undefined) cfg.sillytavern = { ...(cfg.sillytavern || {}), autostart: args.sillytavern };
  cfg.workspaceRoots = cfg.workspaceRoots.map((r) => path.resolve(expandHome(r)));
  for (const r of cfg.workspaceRoots) fs.mkdirSync(r, { recursive: true });
  saveConfig(cfg, file);
  return { cfg, file, created };
}

export function saveConfig(cfg, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
}
