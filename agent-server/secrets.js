// Secret masking so tokens saved on the rig are never sent back to the browser.
export const MASK = "••••••••";
const SENSITIVE = /(token|key|secret|pass|pwd|auth|cookie|credential|session|uri|dsn|xox|bearer|private)/i;
const NOT_SECRET = /(INSECURE|_DIR$|_PATH$|_MODE$|_PORT$|_HOST$|EMAIL|TOOLSETS|READ_?ONLY|_TIER$)/i;
const isSecretKey = (k) => SENSITIVE.test(k) && !NOT_SECRET.test(k);
const SECRET_VALUE = /^(xox[a-z]-|ghp_|gho_|ghs_|github_pat_|sk-|sk_live_|sk_test_|ntn_|secret_|lin_api_|tvly-|BSA|fc-|ya29\.|AIza)/;

function maskUrl(u) {
  try {
    const url = new URL(u);
    let changed = false;
    if (url.password) { url.password = MASK; changed = true; }
    for (const [k] of [...url.searchParams]) if (SENSITIVE.test(k)) { url.searchParams.set(k, MASK); changed = true; }
    return changed ? url.toString().replaceAll(encodeURIComponent(MASK), MASK) : u;
  } catch { return u; }
}
function maskArg(a) {
  const s = String(a);
  if (SECRET_VALUE.test(s)) return MASK;
  if (/^[a-z][\w+.-]*:\/\//i.test(s)) return maskUrl(s);
  const m = s.match(/^(--?[\w-]+=)(.*)$/);
  if (m && SENSITIVE.test(m[1])) return m[1] + MASK;
  return s;
}
function maskHeader(k, v) {
  if (!isSecretKey(k)) return v;
  const m = String(v).match(/^(Bearer|Basic|token)\s+/i);
  return m ? `${m[1]} ${MASK}` : MASK;
}

export function maskServer(c) {
  if (!c || typeof c !== "object") return c;
  const o = JSON.parse(JSON.stringify(c));
  if (o.env) for (const k of Object.keys(o.env)) if (isSecretKey(k) || SECRET_VALUE.test(String(o.env[k]))) o.env[k] = o.env[k] ? MASK : "";
  if (o.headers) for (const k of Object.keys(o.headers)) o.headers[k] = maskHeader(k, o.headers[k]);
  if (Array.isArray(o.args)) o.args = o.args.map(maskArg);
  if (o.url) o.url = maskUrl(o.url);
  return o;
}
export function maskServers(all) {
  const out = {};
  for (const [k, v] of Object.entries(all || {})) out[k] = maskServer(v);
  return out;
}

// Restore secrets the browser sent back masked (it never had them).
export function unmaskServer(next, prev) {
  if (!next || typeof next !== "object" || !prev) return next;
  const has = (v) => String(v ?? "").includes(MASK);
  const pm = maskServer(prev);
  if (next.env && prev.env) for (const k of Object.keys(next.env)) if (has(next.env[k]) && prev.env[k] !== undefined) next.env[k] = prev.env[k];
  if (next.headers && prev.headers) {
    const ph = Object.fromEntries(Object.entries(prev.headers).map(([k, v]) => [k.toLowerCase(), v]));
    for (const k of Object.keys(next.headers)) if (has(next.headers[k]) && ph[k.toLowerCase()] !== undefined) next.headers[k] = ph[k.toLowerCase()];
  }
  if (Array.isArray(next.args) && Array.isArray(prev.args)) {
    next.args = next.args.map((a) => {
      if (!has(a)) return a;
      const i = pm.args.indexOf(a);
      return i >= 0 ? prev.args[i] : a;
    });
  }
  if (next.url && has(next.url) && next.url === pm.url) next.url = prev.url;
  return next;
}
export function unmaskServers(next, prevAll) {
  for (const k of Object.keys(next || {})) next[k] = unmaskServer(next[k], prevAll?.[k]);
  return next;
}
export function stillMasked(c) { return JSON.stringify(c || {}).includes(MASK); }

// Clean a pasted token/key: trim, drop whitespace/newlines, strip a leading
// "Bearer "/"token " and wrapping quotes. Reject MASK and non-ASCII.
export function sanitizeSecret(raw, label = "token", opts = {}) {
  let s = String(raw ?? "").replace(/^\uFEFF/, "");
  for (let i = 0; i < 6; i++) {
    const prev = s;
    s = s.trim();
    if (s.length >= 2) {
      const a = s[0], b = s[s.length - 1];
      if ((a === '"' && b === '"') || (a === "'" && b === "'")) s = s.slice(1, -1).trim();
    }
    if (!opts.keepInnerSpace) {
      if (/^(Bearer|Basic|token)\s+/i.test(s)) s = s.replace(/^(Bearer|Basic|token)\s+/i, "");
      else s = s.replace(/[\s\u00A0\u200B\u200C\u200D\uFEFF]+/g, "");
    } else {
      s = s.replace(/[\r\n]+/g, "").trim();
    }
    if (s === prev) break;
  }
  if (!opts.keepInnerSpace) s = s.replace(/[\s\u00A0\u200B\u200C\u200D\uFEFF]+/g, "");
  if (!s) {
    const err = new Error(`${label} is empty. Paste it again.`);
    err.code = "BAD_SECRET";
    throw err;
  }
  if (s.includes(MASK) || /•{3,}/.test(s)) {
    const err = new Error(`${secretMissingMessage(label)}`);
    err.code = "MASKED_SECRET";
    throw err;
  }
  if (!opts.keepInnerSpace && /[^\x20-\x7E]/.test(s)) {
    const err = new Error(`${label} contains invalid characters. Paste it again (don't add spaces or quotes).`);
    err.code = "BAD_SECRET";
    throw err;
  }
  if (opts.keepInnerSpace && /[^\x20-\x7E\t]/.test(s)) {
    const err = new Error(`${label} contains invalid characters. Paste it again.`);
    err.code = "BAD_SECRET";
    throw err;
  }
  return s;
}

function secretMissingMessage(label) {
  if (/github/i.test(label)) return "GitHub token missing or malformed - paste it again";
  return `${label} missing or malformed - paste it again.`;
}

// Normalize an Authorization header value (may already include a scheme).
export function sanitizeAuthHeader(raw, label = "token") {
  let s = String(raw ?? "").replace(/^\uFEFF/, "").trim();
  if (s.includes(MASK) || /•{3,}/.test(s)) {
    const err = new Error(secretMissingMessage(label));
    err.code = "MASKED_SECRET";
    throw err;
  }
  // Allow recoverable whitespace/newlines; strip wrapping quotes.
  if (s.length >= 2) {
    const a = s[0], b = s[s.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'")) s = s.slice(1, -1).trim();
  }
  const m = s.match(/^(Bearer|Basic|token)\s+([\s\S]+)$/i);
  let scheme = "Bearer";
  let tok = s;
  if (m) {
    scheme = m[1].toLowerCase() === "token" ? "token" : (m[1].toLowerCase() === "basic" ? "Basic" : "Bearer");
    tok = m[2];
  }
  tok = sanitizeSecret(tok, label, { keepInnerSpace: scheme === "Basic" });
  return `${scheme} ${tok}`;
}

function headerLooksSecret(k) {
  return isSecretKey(k) || /authorization|x-api-key|x-auth/i.test(k);
}

function envLooksSecret(k, v) {
  return isSecretKey(k) || SECRET_VALUE.test(String(v ?? ""));
}

function labelFor(name, key) {
  if (/github/i.test(String(name || "")) || /github/i.test(String(key || ""))) return "GitHub token";
  if (/authorization/i.test(String(key || ""))) return "Authorization token";
  return key ? `${key}` : "token";
}

// Mutates config: normalizes headers/env secrets and refuses to leave MASK or
// non-ASCII values that would be sent on the wire.
export function validateAndSanitizeServer(config, { name = "" } = {}) {
  if (!config || typeof config !== "object") return config;
  if (stillMasked(config)) {
    const err = new Error(secretMissingMessage(labelFor(name, "token")));
    err.code = "MASKED_SECRET";
    throw err;
  }
  if (config.headers) {
    const next = {};
    for (const [k, v] of Object.entries(config.headers)) {
      const key = String(k).replace(/[\r\n]/g, "").trim();
      if (!key) continue;
      const raw = String(v ?? "");
      if (raw.includes(MASK) || /•{3,}/.test(raw)) {
        const err = new Error(secretMissingMessage(labelFor(name, key)));
        err.code = "MASKED_SECRET";
        throw err;
      }
      if (/[\r\n]/.test(key) || /[^\x20-\x7E]/.test(key)) {
        const err = new Error(`Header name "${key}" is invalid.`);
        err.code = "BAD_SECRET";
        throw err;
      }
      if (/^authorization$/i.test(key)) next[key] = sanitizeAuthHeader(raw, labelFor(name, key));
      else if (headerLooksSecret(key)) next[key] = sanitizeSecret(raw, labelFor(name, key));
      else {
        const val = raw.replace(/^\uFEFF/, "").trim();
        if (/[\r\n]/.test(val) || /[^\x20-\x7E\t]/.test(val)) {
          const err = new Error(`${key} header is malformed - paste it again.`);
          err.code = "BAD_SECRET";
          throw err;
        }
        next[key] = val;
      }
    }
    config.headers = next;
  }
  if (config.env) {
    const next = {};
    for (const [k, v] of Object.entries(config.env)) {
      const raw = String(v ?? "");
      if (raw.includes(MASK) || /•{3,}/.test(raw)) {
        const err = new Error(secretMissingMessage(labelFor(name, k)));
        err.code = "MASKED_SECRET";
        throw err;
      }
      if (envLooksSecret(k, raw) && raw) {
        try { next[k] = sanitizeSecret(raw, labelFor(name, k)); }
        catch (e) {
          // Env values like URIs may need inner content; if sanitize failed on
          // whitespace-only rules, at least strip CR/LF and reject MASK (already done).
          if (e.code === "MASKED_SECRET") throw e;
          next[k] = raw.replace(/[\r\n]+/g, "").trim();
        }
      } else next[k] = raw;
    }
    config.env = next;
  }
  return config;
}
