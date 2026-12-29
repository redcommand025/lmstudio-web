// Optional headless browser tools (Playwright). Loaded lazily; if Playwright
// isn't installed the tools explain how to install it.
// v2.0.0: persistent browser profile option + semantic actions (click_text, fill_form, wait, extract).
import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { configDir } from "./config.js";
import { htmlToText } from "./tools.js";
import { extractReadable, splitPages } from "./webclean.js";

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

export function browserProfileDir() {
  return path.join(configDir(), "browser-profile");
}

export function browserProfileInfo() {
  const dir = browserProfileDir();
  const exists = fs.existsSync(dir);
  let bytes = 0;
  if (exists) {
    const walk = (d, depth = 0) => {
      if (depth > 4) return;
      try {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p, depth + 1);
          else try { bytes += fs.statSync(p).size; } catch {}
        }
      } catch {}
    };
    walk(dir);
  }
  return { dir, exists, bytes };
}

const S = (props, required = []) => ({ type: "object", properties: props, required, additionalProperties: false });

export function browserTools(cfg) {
  let browser = null, context = null, page = null, isPersistent = false;

  async function closeAll() {
    try { if (context && isPersistent) await context.close(); } catch {}
    try { if (browser) await browser.close(); } catch {}
    browser = context = page = null;
    isPersistent = false;
  }

  async function getPage() {
    const lib = await loadPlaywright();
    if (!lib) throw new Error("The browser tools need Playwright on the rig. Run: npx github:redcommand025/lmstudio-web --install-browser   (or add the Playwright MCP server instead).");
    const wantPersistent = !!cfg.browser?.persistentProfile;
    if ((browser || context) && isPersistent !== wantPersistent) {
      await closeAll();
    }
    const opts = { headless: cfg.browser?.headless !== false };
    if (cfg.browser?.executablePath) opts.executablePath = cfg.browser.executablePath;
    if (cfg.browser?.channel) opts.channel = cfg.browser.channel;

    if (wantPersistent) {
      if (!context) {
        const dir = browserProfileDir();
        fs.mkdirSync(dir, { recursive: true });
        try {
          context = await lib.chromium.launchPersistentContext(dir, { ...opts, viewport: { width: 1280, height: 800 } });
          isPersistent = true;
          context.on("close", () => { context = null; page = null; isPersistent = false; });
        } catch (e) {
          if (/Executable doesn't exist|executable/i.test(e.message)) throw new Error('No browser found for Playwright. Run "npx github:redcommand025/lmstudio-web --install-browser", or set "browser": {"channel": "chrome"} (or "msedge") in the helper config.');
          throw e;
        }
        page = context.pages()[0] || await context.newPage();
      }
      if (!page || page.isClosed()) page = await context.newPage();
      return page;
    }

    if (!browser || !browser.isConnected()) {
      try { browser = await lib.chromium.launch(opts); isPersistent = false; }
      catch (e) {
        if (/Executable doesn't exist|executable/i.test(e.message)) throw new Error('No browser found for Playwright. Run "npx github:redcommand025/lmstudio-web --install-browser", or set "browser": {"channel": "chrome"} (or "msedge") in the helper config to use your installed Chrome/Edge.');
        throw e;
      }
      context = null;
      page = null;
    }
    if (!page || page.isClosed()) {
      context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      page = await context.newPage();
    }
    return page;
  }

  async function clearProfile() {
    await closeAll();
    const dir = browserProfileDir();
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    return { ok: true, dir };
  }

  async function snapshot(p, extra = "") {
    const html = await p.content();
    let text;
    try { text = extractReadable(html, p.url()).markdown || htmlToText(html); }
    catch { text = htmlToText(html); }
    const pages = splitPages(text, 6000);
    text = pages[0];
    if (pages.length > 1) text += "\n\n[Page text truncated; use web_fetch with page to read the rest.]";
    return `${extra}URL: ${p.url()}\nTitle: ${await p.title()}\n\nPage text:\n${text}`;
  }
  async function shot(p, fullPage = false) {
    const buf = await p.screenshot({ type: "jpeg", quality: 72, fullPage });
    return { image: { mime: "image/jpeg", data: buf.toString("base64") } };
  }

  const tools = {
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
    browser_click_text: {
      description: "Click a button, link, tab, or element by its visible text or ARIA role + accessible name (more reliable than CSS selectors).",
      readOnly: false,
      parameters: S({
        text: { type: "string", description: "Visible text or accessible name to click." },
        role: { type: "string", description: "Optional ARIA role (e.g. button, link, tab, menuitem, checkbox)." },
        exact: { type: "boolean", description: "Require exact text match (default false)." },
      }, ["text"]),
      async run({ text, role, exact = false }) {
        const p = await getPage();
        const loc = role
          ? p.getByRole(role, { name: text, exact: !!exact }).first()
          : p.getByRole("button", { name: text, exact: !!exact }).or(p.getByRole("link", { name: text, exact: !!exact })).or(p.getByText(text, { exact: !!exact })).first();
        await loc.click({ timeout: 10000 });
        await p.waitForLoadState("domcontentloaded").catch(() => {});
        await p.waitForTimeout(500);
        return { content: await snapshot(p, `Clicked "${text}".\n`), display: await shot(p) };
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
    browser_fill_form: {
      description: "Fill one or more form fields on the current page by visible label, placeholder, or CSS selector, and optionally submit.",
      readOnly: false,
      parameters: S({
        fields: {
          type: "array",
          description: "Fields to fill.",
          items: {
            type: "object",
            properties: {
              label: { type: "string", description: "Visible <label> or ARIA label text." },
              placeholder: { type: "string", description: "Input placeholder text." },
              selector: { type: "string", description: "Fallback CSS selector." },
              value: { type: "string", description: "Value to enter (or option label/value for <select>, or 'true'/'false' for checkbox)." },
              type: { type: "string", enum: ["text", "select", "checkbox"], description: "Field type (default text)." },
            },
            required: ["value"],
          },
        },
        submit: { type: "boolean", description: "Press Enter after filling the last field." },
      }, ["fields"]),
      async run({ fields, submit = false }) {
        const p = await getPage();
        if (!Array.isArray(fields) || !fields.length) throw new Error("fields must be a non-empty array.");
        const filled = [];
        for (const f of fields) {
          const loc = f.label ? p.getByLabel(f.label, { exact: false }).first()
            : f.placeholder ? p.getByPlaceholder(f.placeholder, { exact: false }).first()
            : f.selector ? p.locator(f.selector).first()
            : null;
          if (!loc) throw new Error("Each field needs label, placeholder, or selector.");
          if (f.type === "select") await loc.selectOption(f.value, { timeout: 10000 });
          else if (f.type === "checkbox") {
            const on = String(f.value).toLowerCase() !== "false" && f.value !== "0";
            if (on) await loc.check({ timeout: 10000 }); else await loc.uncheck({ timeout: 10000 });
          } else {
            await loc.fill(String(f.value ?? ""), { timeout: 10000 });
          }
          filled.push(f.label || f.placeholder || f.selector);
        }
        if (submit) {
          await p.keyboard.press("Enter");
          await p.waitForLoadState("domcontentloaded").catch(() => {});
          await p.waitForTimeout(800);
        }
        return { content: await snapshot(p, `Filled ${filled.length} field(s): ${filled.join(", ")}.\n`), display: await shot(p) };
      },
    },
    browser_wait: {
      description: "Wait for text, a CSS selector, a URL substring, or a short delay (ms) in the open browser page.",
      readOnly: true,
      parameters: S({
        text: { type: "string", description: "Wait until this text appears." },
        selector: { type: "string", description: "Wait until this CSS selector is visible." },
        url: { type: "string", description: "Wait until the URL contains this substring." },
        ms: { type: "integer", description: "Fixed wait in milliseconds (max 15000)." },
        timeout: { type: "integer", description: "Timeout in milliseconds (default 10000, max 30000)." },
      }),
      async run({ text, selector, url, ms, timeout = 10000 }) {
        const p = await getPage();
        const to = Math.max(500, Math.min(30000, Number(timeout) || 10000));
        if (selector) await p.locator(selector).first().waitFor({ state: "visible", timeout: to });
        else if (text) await p.getByText(text, { exact: false }).first().waitFor({ state: "visible", timeout: to });
        else if (url) await p.waitForURL((u) => u.href.includes(url), { timeout: to });
        else if (ms) await p.waitForTimeout(Math.max(50, Math.min(15000, Number(ms) || 500)));
        else await p.waitForLoadState("networkidle", { timeout: to }).catch(() => {});
        return { content: await snapshot(p, "Wait complete.\n"), display: await shot(p) };
      },
    },
    browser_extract: {
      description: "Extract a structured readable summary of the open browser page: title, URL, headings, main readable text, key links, and form inputs.",
      readOnly: true,
      parameters: S({
        max_chars: { type: "integer", description: "Max characters of body text (default 8000)." },
        include_links: { type: "boolean", description: "Include up to 25 prominent links (default true)." },
        include_forms: { type: "boolean", description: "Include visible form inputs (default true)." },
      }),
      async run({ max_chars = 8000, include_links = true, include_forms = true } = {}) {
        const p = await getPage();
        const cap = Math.max(500, Math.min(20000, Number(max_chars) || 8000));
        const data = await p.evaluate(({ cap, include_links, include_forms }) => {
          const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
          const headings = [...document.querySelectorAll("h1,h2,h3")].map((h) => clean(h.textContent)).filter(Boolean).slice(0, 20);
          const root = document.querySelector("main, article, [role='main']") || document.body;
          const text = clean(root ? root.innerText : "").slice(0, cap);
          const links = include_links ? [...document.querySelectorAll("a[href]")]
            .map((a) => ({ text: clean(a.textContent).slice(0, 80), href: a.href }))
            .filter((x) => x.text && /^https?:\/\//i.test(x.href))
            .slice(0, 25) : [];
          const forms = include_forms ? [...document.querySelectorAll("input,textarea,select")]
            .filter((el) => el.type !== "hidden")
            .map((el) => {
              const id = el.id;
              const lbl = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : el.closest("label");
              return { tag: el.tagName.toLowerCase(), type: el.type || "", name: el.name || "", label: clean(lbl?.textContent || el.getAttribute("aria-label") || ""), placeholder: el.placeholder || "" };
            }).slice(0, 25) : [];
          return { url: location.href, title: document.title, headings, text, links, forms };
        }, { cap, include_links: include_links !== false, include_forms: include_forms !== false });
        const parts = [`URL: ${data.url}`, `Title: ${data.title}`];
        if (data.headings.length) parts.push(`\nHeadings:\n- ${data.headings.join("\n- ")}`);
        parts.push(`\nReadable text:\n${data.text || "(empty)"}`);
        if (data.links.length) parts.push(`\nLinks:\n${data.links.map((l) => `- ${l.text}: ${l.href}`).join("\n")}`);
        if (data.forms.length) parts.push(`\nForm fields:\n${data.forms.map((f) => `- [${f.tag}${f.type ? ":" + f.type : ""}] label="${f.label}" placeholder="${f.placeholder}" name="${f.name}"`).join("\n")}`);
        return { content: parts.join("\n") };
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
      async run() { await closeAll(); return { content: "Browser closed." }; },
    },
  };

  Object.defineProperty(tools, "_clearProfile", { value: clearProfile, enumerable: false });
  Object.defineProperty(tools, "_closeAll", { value: closeAll, enumerable: false });
  return tools;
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
