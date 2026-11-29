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
