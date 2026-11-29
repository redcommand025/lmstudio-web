// Optional headless browser tools (Playwright). Loaded lazily; if Playwright
// isn't installed the tools explain how to install it.
import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { configDir } from "./config.js";
import { htmlToText } from "./tools.js";

let pw = null, pwError = null;
async function loadPlaywright() {
  if (pw || pwError) return pw;
  const candidates = [
    () => import("playwright"),
    () => import(pathToFileURL(createRequire(path.join(configDir(), "package.json")).resolve("playwright")).href),
    () => import("playwright-core"),
  ];
  for (const c of candidates) {
    try { const m = await c(); pw = m.default || m; return pw; } catch (e) { pwError = e; }
  }
  return null;
}
export async function browserAvailable() { return !!(await loadPlaywright()); }

const S = (props, required = []) => ({ type: "object", properties: props, required, additionalProperties: false });

export function browserTools(cfg) {
  let browser = null, page = null;
  async function getPage() {
    const lib = await loadPlaywright();
    if (!lib) throw new Error("The browser tools need Playwright on the rig. Run: npx github:redcommand025/lmstudio-web --install-browser   (or add the Playwright MCP server instead).");
    if (!browser || !browser.isConnected()) {
      const opts = { headless: cfg.browser.headless !== false };
      if (cfg.browser.executablePath) opts.executablePath = cfg.browser.executablePath;
      if (cfg.browser.channel) opts.channel = cfg.browser.channel;
      try { browser = await lib.chromium.launch(opts); }
      catch (e) {
        if (/Executable doesn't exist|executable/i.test(e.message)) throw new Error('No browser found for Playwright. Run "npx github:redcommand025/lmstudio-web --install-browser", or set "browser": {"channel": "chrome"} (or "msedge") in the helper config to use your installed Chrome/Edge.');
        throw e;
      }
      page = null;
    }
    if (!page || page.isClosed()) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      page = await ctx.newPage();
    }
    return page;
  }
  async function snapshot(p, extra = "") {
    const html = await p.content();
    const text = htmlToText(html).slice(0, 6000);
    return `${extra}URL: ${p.url()}\nTitle: ${await p.title()}\n\nPage text (truncated):\n${text}`;
  }
  async function shot(p, fullPage = false) {
    const buf = await p.screenshot({ type: "jpeg", quality: 70, fullPage });
    return { image: { mime: "image/jpeg", data: buf.toString("base64") } };
  }
  return {
    browser_navigate: {
      description: "Open a URL in a headless Chromium browser on the rig. Returns page title, text and a screenshot.",
      readOnly: true,
      parameters: S({ url: { type: "string", description: "URL to open." } }, ["url"]),
      async run({ url }) {
        const p = await getPage();
        await p.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
        await p.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
        return { content: await snapshot(p), display: await shot(p) };
      },
    },
    browser_click: {
      description: "Click an element in the open browser page, by CSS selector or by visible text.",
      readOnly: false,
      parameters: S({ selector: { type: "string", description: "CSS selector (optional if text given)." }, text: { type: "string", description: "Visible text to click (optional)." } }),
      async run({ selector, text }) {
        const p = await getPage();
        const loc = selector ? p.locator(selector).first() : p.getByText(text, { exact: false }).first();
        await loc.click({ timeout: 10000 });
        await p.waitForLoadState("domcontentloaded").catch(() => {});
        await p.waitForTimeout(500);
        return { content: await snapshot(p, "Clicked.\n"), display: await shot(p) };
      },
    },
    browser_type: {
      description: "Type text into an input in the open browser page. Optionally press Enter afterwards.",
      readOnly: false,
      parameters: S({ selector: { type: "string", description: "CSS selector of the input." }, text: { type: "string" }, submit: { type: "boolean", description: "Press Enter after typing." } }, ["selector", "text"]),
      async run({ selector, text, submit }) {
        const p = await getPage();
        await p.locator(selector).first().fill(text, { timeout: 10000 });
        if (submit) { await p.keyboard.press("Enter"); await p.waitForLoadState("domcontentloaded").catch(() => {}); await p.waitForTimeout(800); }
        return { content: await snapshot(p, "Typed.\n"), display: await shot(p) };
      },
    },
    browser_screenshot: {
      description: "Take a screenshot of the current browser page (shown to the user) and return the page text.",
      readOnly: true,
      parameters: S({ full_page: { type: "boolean", description: "Capture the full scrollable page." } }),
      async run({ full_page }) {
        const p = await getPage();
        return { content: await snapshot(p), display: await shot(p, !!full_page) };
      },
    },
    browser_evaluate: {
      description: "Run a JavaScript expression in the current browser page and return the JSON result.",
      readOnly: false,
      parameters: S({ expression: { type: "string", description: "JavaScript expression, e.g. document.title" } }, ["expression"]),
      async run({ expression }) {
        const p = await getPage();
        const r = await p.evaluate((src) => { const v = (0, eval)(src); return typeof v === "object" ? JSON.stringify(v, null, 2) : String(v); }, expression);
        return { content: String(r).slice(0, 20000) };
      },
    },
    browser_close: {
      description: "Close the headless browser.",
      readOnly: true,
      parameters: S({}),
      async run() { if (browser) await browser.close().catch(() => {}); browser = page = null; return { content: "Browser closed." }; },
    },
  };
}

export async function installBrowser() {
  const { spawnSync } = await import("node:child_process");
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(dir, "package.json"))) fs.writeFileSync(path.join(dir, "package.json"), '{"name":"lmstudio-agent-home","private":true}\n');
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  console.log(`Installing Playwright into ${dir} …`);
  let r = spawnSync(npm, ["install", "playwright@latest", "--no-fund", "--no-audit"], { cwd: dir, stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) process.exit(r.status || 1);
  console.log("Downloading Chromium …");
  r = spawnSync(npx, ["playwright", "install", "chromium"], { cwd: dir, stdio: "inherit", shell: process.platform === "win32" });
  process.exit(r.status || 0);
}
