// Dependency-free PDF text extraction using each font's Unicode mapping.
import zlib from "node:zlib";

class Ref { constructor(id) { this.id = id; } }
class Name { constructor(name) { this.name = name; } }
class Str { constructor(bytes) { this.bytes = bytes; } }
const DELIM = /[\s\x00()<>[\]{}/%]/;

function lexer(s) {
  let i = 0;
  return {
    get pos() { return i; },
    set pos(v) { i = v; },
    next() {
      while (i < s.length) {
        if (/[\s\x00]/.test(s[i])) { i++; continue; }
        if (s[i] === "%") { while (i < s.length && s[i] !== "\n" && s[i] !== "\r") i++; continue; }
        break;
      }
      if (i >= s.length) return null;
      const c = s[i];
      if (c === "(") {
        i++;
        let depth = 1, out = "";
        while (i < s.length && depth) {
          const ch = s[i++];
          if (ch === "\\") {
            if (i >= s.length) break;
            const e = s[i++];
            if (/[0-7]/.test(e)) {
              let oct = e;
              while (oct.length < 3 && /[0-7]/.test(s[i] || "x")) oct += s[i++];
              out += String.fromCharCode(parseInt(oct, 8) & 255);
            } else if (e === "\r") { if (s[i] === "\n") i++; }
            else if (e !== "\n") out += ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" })[e] ?? e;
          } else if (ch === "(") { depth++; out += ch; }
          else if (ch === ")") { depth--; if (depth) out += ch; }
          else out += ch;
        }
        return new Str(out);
      }
      if (c === "<") {
        if (s[i + 1] === "<") { i += 2; return { op: "<<" }; }
        const end = s.indexOf(">", i + 1);
        let hex = s.slice(i + 1, end < 0 ? s.length : end).replace(/[^0-9a-f]/gi, "");
        i = end < 0 ? s.length : end + 1;
        if (hex.length % 2) hex += "0";
        return new Str(Buffer.from(hex, "hex").toString("latin1"));
      }
      if (c === ">" && s[i + 1] === ">") { i += 2; return { op: ">>" }; }
      if ("[]{}> )".includes(c)) { i++; return { op: c }; }
      if (c === "/") {
        const start = ++i;
        while (i < s.length && !DELIM.test(s[i])) i++;
        return new Name(s.slice(start, i));
      }
      const start = i++;
      while (i < s.length && !DELIM.test(s[i])) i++;
      const w = s.slice(start, i);
      if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(w)) return Number(w);
      return { op: w };
    },
  };
}

function parseValue(lx, depth = 0, first = undefined) {
  const t = first !== undefined ? first : lx.next();
  if (t == null || depth > 40) return null;
  if (t.op === "<<") {
    const d = new Map();
    for (;;) {
      const k = lx.next();
      if (k == null || k.op === ">>") break;
      if (k instanceof Name) d.set(k.name, parseValue(lx, depth + 1));
    }
    return d;
  }
  if (t.op === "[") {
    const a = [];
    for (;;) {
      const k = lx.next();
      if (k == null || k.op === "]") break;
      a.push(parseValue(lx, depth + 1, k));
    }
    return a;
  }
  if (typeof t === "number" && Number.isInteger(t)) {
    const saved = lx.pos;
    const a = lx.next();
    if (typeof a === "number" && Number.isInteger(a)) {
      const r = lx.next();
      if (r?.op === "R") return new Ref(t);
    }
    lx.pos = saved;
  }
  if (t.op === "true") return true;
  if (t.op === "false") return false;
  if (t.op === "null") return null;
  return t;
}

const named = (v, n) => v instanceof Name && v.name === n;
const num = (s) => { let n = 0; for (let i = 0; i < s.length; i++) n = n * 256 + s.charCodeAt(i); return n; };
function utf16(s) {
  if (s.length === 1) return s;
  let out = "";
  for (let i = 0; i + 1 < s.length; i += 2) out += String.fromCharCode((s.charCodeAt(i) << 8) | s.charCodeAt(i + 1));
  return out;
}

function parseCMap(s) {
  const map = new Map();
  let width = 0, mode = "";
  const lx = lexer(s);
  for (let t = lx.next(); t != null; t = lx.next()) {
    if (t.op) {
      if (["beginbfchar", "beginbfrange", "begincodespacerange"].includes(t.op)) mode = t.op;
      else if (t.op.startsWith("end")) mode = "";
      continue;
    }
    if (!(t instanceof Str)) continue;
    if (mode === "begincodespacerange") { lx.next(); width ||= t.bytes.length; }
    else if (mode === "beginbfchar") {
      const dst = lx.next();
      if (dst instanceof Str) map.set(num(t.bytes), utf16(dst.bytes));
    } else if (mode === "beginbfrange") {
      const hi = lx.next(), dst = lx.next();
      if (!(hi instanceof Str) || !dst) continue;
      const lo = num(t.bytes), end = num(hi.bytes);
      if (end < lo || end - lo > 65535) continue;
      if (dst.op === "[") {
        for (let k = lx.next(), j = 0; k != null && k.op !== "]"; k = lx.next(), j++) {
          if (k instanceof Str) map.set(lo + j, utf16(k.bytes));
        }
      } else if (dst instanceof Str) {
        const base = utf16(dst.bytes);
        if (!base) continue;
        const last = base.charCodeAt(base.length - 1);
        for (let j = 0; j <= end - lo; j++) map.set(lo + j, base.slice(0, -1) + String.fromCharCode((last + j) & 65535));
      }
    }
  }
  return { map, width };
}

const GLYPHS = new Map(Object.entries({
  space: " ", exclam: "!", quotedbl: '"', numbersign: "#", percent: "%", ampersand: "&",
  quotesingle: "'", quoteright: "’", quoteleft: "‘", quotedblleft: "“", quotedblright: "”",
  parenleft: "(", parenright: ")", asterisk: "*", plus: "+", comma: ",", hyphen: "-", period: ".",
  slash: "/", colon: ":", semicolon: ";", less: "<", equal: "=", greater: ">", question: "?",
  at: "@", bracketleft: "[", bracketright: "]", underscore: "_", endash: "–", emdash: "—", bullet: "•",
  zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9",
  fi: "fi", fl: "fl", ff: "ff", ffi: "ffi", ffl: "ffl", minus: "-", ellipsis: "…"
}));
function glyph(n) {
  if (GLYPHS.has(n)) return GLYPHS.get(n);
  if (/^[A-Za-z]$/.test(n)) return n;
  const m = n.match(/^uni([0-9a-fA-F]{4})$/);
  return m ? String.fromCharCode(parseInt(m[1], 16)) : null;
}

export function extractPdfTextMapped(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const s = b.toString("latin1");
  const objects = new Map();
  let decodedTotal = 0;
  const obj = (v) => v instanceof Ref ? objects.get(v.id) : null;
  function resolve(v) {
    for (let n = 0; v instanceof Ref && n < 20; n++) v = objects.get(v.id)?.value;
    return v instanceof Ref ? null : v;
  }
  function decodeStream(o) {
    if (!o || !o.data) return null;
    if (o.decoded !== undefined) return o.decoded;
    let data = o.data;
    let filters = resolve(o.dict.get("Filter"));
    filters = filters == null ? [] : Array.isArray(filters) ? filters.map(resolve) : [filters];
    try {
      for (const f of filters) {
        const name = f instanceof Name ? f.name : "";
        if (name === "FlateDecode" || name === "Fl") {
          try { data = zlib.inflateSync(data, { maxOutputLength: 16 * 1024 * 1024 }); }
          catch { data = zlib.inflateRawSync(data, { maxOutputLength: 16 * 1024 * 1024 }); }
        } else if (name === "ASCIIHexDecode" || name === "AHx") {
          let h = data.toString("latin1").split(">")[0].replace(/[^0-9a-f]/gi, "");
          if (h.length % 2) h += "0";
          data = Buffer.from(h, "hex");
        } else { o.decoded = null; return null; }
      }
      decodedTotal += data.length;
      o.decoded = decodedTotal > 64 * 1024 * 1024 ? null : data.toString("latin1");
    } catch { o.decoded = null; }
    return o.decoded;
  }

  const re = /(\d+)\s+\d+\s+obj\b/g;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const lx = lexer(s);
    lx.pos = re.lastIndex;
    const value = parseValue(lx);
    const o = { value, dict: value instanceof Map ? value : null, data: null };
    objects.set(Number(m[1]), o);
    let end = lx.pos;
    while (end < s.length && /\s/.test(s[end])) end++;
    if (o.dict && s.startsWith("stream", end)) {
      let start = end + 6;
      if (s[start] === "\r") start++;
      if (s[start] === "\n") start++;
      const len = o.dict.get("Length");
      let stop = -1;
      if (typeof len === "number" && len >= 0 && start + len <= s.length && /^\s*endstream/.test(s.slice(start + len, start + len + 20))) stop = start + len;
      if (stop < 0) stop = s.indexOf("endstream", start);
      if (stop < 0) break;
      o.data = b.subarray(start, stop);
      const es = s.indexOf("endstream", stop);
      re.lastIndex = es >= 0 ? es + 9 : stop;
    } else re.lastIndex = Math.max(re.lastIndex, lx.pos);
  }

  for (const o of [...objects.values()]) {
    if (!o.dict || !named(o.dict.get("Type"), "ObjStm")) continue;
    const data = decodeStream(o);
    if (!data) continue;
    const first = Number(resolve(o.dict.get("First"))) || 0;
    const count = Number(resolve(o.dict.get("N"))) || 0;
    const nums = data.slice(0, first).trim().split(/\s+/).map(Number);
    for (let j = 0; j < count && j * 2 + 1 < nums.length; j++) {
      const id = nums[j * 2];
      if (objects.has(id)) continue;
      const lx = lexer(data);
      lx.pos = first + nums[j * 2 + 1];
      const value = parseValue(lx);
      objects.set(id, { value, dict: value instanceof Map ? value : null, data: null });
    }
  }

  let title = "";
  const infos = [...s.matchAll(/\/Info\s+(\d+)\s+\d+\s+R/g)];
  if (infos.length) {
    const info = resolve(new Ref(Number(infos[infos.length - 1][1])));
    const t = info instanceof Map ? resolve(info.get("Title")) : null;
    if (t instanceof Str) title = t.bytes.startsWith("\xfe\xff") ? utf16(t.bytes.slice(2))
      : t.bytes.startsWith("\xef\xbb\xbf") ? Buffer.from(t.bytes.slice(3), "latin1").toString("utf8") : t.bytes;
  }

  const decoders = new Map();
  function legacy(c, font) {
    if (font?.encoding.has(c)) return font.encoding.get(c);
    const kind = font?.base === "MacRomanEncoding" ? "macintosh" : "windows-1252";
    if (c >= 128) {
      try {
        if (!decoders.has(kind)) decoders.set(kind, new TextDecoder(kind));
        return decoders.get(kind).decode(Buffer.from([c & 255]));
      } catch { return String.fromCharCode(c); }
    }
    return String.fromCharCode(c);
  }

  const fontCache = new Map();
  function loadFont(ref) {
    const key = ref instanceof Ref ? ref.id : ref;
    if (key != null && fontCache.has(key)) return fontCache.get(key);
    const d = resolve(ref);
    if (!(d instanceof Map)) return null;
    const font = { map: new Map(), width: named(d.get("Subtype"), "Type0") ? 2 : 1, base: "", encoding: new Map(), widths: new Map(), defaultWidth: 500 };
    const cm = decodeStream(obj(d.get("ToUnicode")));
    if (cm) {
      const parsed = parseCMap(cm);
      font.map = parsed.map;
      if (parsed.width) font.width = parsed.width;
    }
    const enc = resolve(d.get("Encoding"));
    if (enc instanceof Name) {
      font.base = enc.name;
      if (/^Identity-[HV]$/.test(enc.name)) font.width = 2;
    } else if (enc instanceof Map) {
      const base = resolve(enc.get("BaseEncoding"));
      if (base instanceof Name) font.base = base.name;
      const diffs = resolve(enc.get("Differences"));
      if (Array.isArray(diffs)) {
        let code = 0;
        for (const x of diffs) {
          if (typeof x === "number") code = x;
          else if (x instanceof Name) { const g = glyph(x.name); if (g != null) font.encoding.set(code, g); code++; }
        }
      }
    }
    const widths = resolve(d.get("Widths"));
    const first = Number(resolve(d.get("FirstChar"))) || 0;
    if (Array.isArray(widths)) widths.forEach((w, i) => { w = resolve(w); if (typeof w === "number") font.widths.set(first + i, w); });
    if (font.width === 2) {
      const desc = resolve(d.get("DescendantFonts"));
      const cid = Array.isArray(desc) ? resolve(desc[0]) : null;
      if (cid instanceof Map) {
        const dw = resolve(cid.get("DW"));
        if (typeof dw === "number") font.defaultWidth = dw;
        else font.defaultWidth = 1000;
        const w = resolve(cid.get("W"));
        if (Array.isArray(w)) {
          for (let i = 0; i < w.length;) {
            const start = resolve(w[i]), next = resolve(w[i + 1]);
            if (Array.isArray(next)) { next.forEach((v, j) => font.widths.set(start + j, Number(resolve(v)))); i += 2; }
            else {
              const end = next, val = Number(resolve(w[i + 2]));
              if (typeof start === "number" && typeof end === "number" && end - start <= 65535) for (let c = start; c <= end; c++) font.widths.set(c, val);
              i += 3;
            }
          }
        }
      }
    }
    if (key != null) fontCache.set(key, font);
    return font;
  }


  let outputChars = 0;
  const chunks = [];
  const used = new Set();

  function render(content, resources, depth = 0, inheritedFont = null) {
    let out = "";
    const res = resolve(resources);
    const fd = res instanceof Map ? resolve(res.get("Font")) : null;
    let font = inheritedFont, size = 1;
    let stack = [];
    const saved = [];
    let x = 0, y = 0, lineX = 0, lineY = 0, scale = 1;
    let prev = null;
    const lx = lexer(content);
    const newline = () => { if (out && !out.endsWith("\n")) out += "\n"; };
    const space = () => { if (out && !/\s$/.test(out)) out += " "; };

    function append(str) {
      if (!(str instanceof Str)) return;
      let decoded = "", width = 0;
      const bytes = str.bytes;
      const w = font ? Math.max(1, Math.min(4, font.width)) : 1;
      for (let i = 0; i < bytes.length; i += w) {
        const c = num(bytes.slice(i, i + w));
        if (font?.map.has(c)) decoded += font.map.get(c);
        else if (w === 1) decoded += legacy(c, font);
        else if (c) decoded += "\ufffd";
        width += font?.widths.has(c) ? font.widths.get(c) : (font?.defaultWidth || 500);
      }
      const em = Math.abs(size * scale) || 1;
      if (prev && out && !out.endsWith("\n")) {
        if (Math.abs(y - prev.y) > Math.max(em, prev.em) * 0.55) newline();
        else if (prev.known && x - prev.x > em * 0.17) space();
        else if (!prev.known && prev.moved > em * 0.65) space();
      }
      if (/^\s/.test(decoded) && /\s$/.test(out)) decoded = decoded.trimStart();
      out += decoded;
      x += width / 1000 * size * scale;
      prev = { x, y, em, known: !!font?.widths.size, moved: 0 };
    }
    const markMoved = (d) => { if (prev) prev.moved += Math.abs(d); };

    for (let t = lx.next(); t != null; t = lx.next()) {
      if (t.op === "[") {
        const a = [];
        for (let k = lx.next(); k != null && k.op !== "]"; k = lx.next()) a.push(k);
        stack.push(a);
        continue;
      }
      if (t.op === "<<") {
        let d = 1;
        while (d) {
          const k = lx.next();
          if (k == null) break;
          if (k.op === "<<") d++;
          else if (k.op === ">>") d--;
        }
        continue;
      }
      if (!t.op) { if (stack.length < 1000) stack.push(t); continue; }
      const ns = stack.filter((v) => typeof v === "number");
      switch (t.op) {
        case "q": saved.push({ font, size, x, y, lineX, lineY, scale }); break;
        case "Q": {
          const v = saved.pop();
          if (v) ({ font, size, x, y, lineX, lineY, scale } = v);
          break;
        }
        case "cm":
          if (ns.length >= 6 && (ns[4] !== 0 || ns[5] !== 0 || ns[0] !== 1 || ns[3] !== 1)) newline();
          prev = null;
          break;
        case "BT":
          x = y = lineX = lineY = 0; scale = 1;
          prev = null;
          break;
        case "Tf":
          if (stack[0] instanceof Name) font = fd instanceof Map ? loadFont(fd.get(stack[0].name)) : null;
          if (typeof stack[1] === "number") size = stack[1];
          break;
        case "ET": newline(); break;
        case "Tj": append(stack[stack.length - 1]); break;
        case "'": newline(); append(stack[stack.length - 1]); break;
        case '"': newline(); append(stack[stack.length - 1]); break;
        case "TJ":
          if (Array.isArray(stack[0])) for (const k of stack[0]) {
            if (k instanceof Str) {
              append(k);
            } else if (typeof k === "number") {
              if (k <= -160) space();
              x -= k / 1000 * size * scale;
            }
          }
          break;
        case "Tm":
          if (ns.length >= 6) {
            scale = Math.hypot(ns[0], ns[1]) || 1;
            x = lineX = ns[4]; y = lineY = ns[5];
            markMoved(0);
          }
          break;
        case "Td": case "TD":
          if (ns.length >= 2) {
            lineX += ns[0] * scale;
            lineY += ns[1] * scale;
            x = lineX; y = lineY;
            markMoved(ns[0] * scale);
            if (Math.abs(ns[1]) > 0.01) newline();
          }
          break;
        case "T*": newline(); break;
        case "Do": {
          const xo = res instanceof Map ? resolve(res.get("XObject")) : null;
          const f = xo instanceof Map && stack[0] instanceof Name ? obj(xo.get(stack[0].name)) : null;
          if (f?.dict && named(f.dict.get("Subtype"), "Form") && depth < 5 && !used.has(f)) {
            used.add(f);
            const data = decodeStream(f);
            if (data) {
              const sub = render(data, f.dict.get("Resources") || resources, depth + 1, font);
              if (sub.trim()) { newline(); out += sub; newline(); }
              prev = null;
            }
          }
          break;
        }
        case "BI": {
          const id = content.indexOf("ID", lx.pos);
          if (id >= 0) {
            const ei = /\sEI(?=\s|$)/g;
            ei.lastIndex = id + 2;
            const e = ei.exec(content);
            lx.pos = e ? ei.lastIndex : content.length;
          }
          break;
        }
      }
      stack = [];
      if (out.length + outputChars > 2_000_000) break;
    }
    return out;
  }

  const normalize = (t) => t.split("\n").map((l) => l.replace(/[ \t]+/g, " ").trim()).filter(Boolean).join("\n");
  const pages = [], seen = new Set();
  function tree(ref, inherited = null, depth = 0) {
    const d = resolve(ref);
    if (depth > 30 || pages.length >= 300 || !(d instanceof Map) || seen.has(d)) return;
    seen.add(d);
    const resources = d.get("Resources") || inherited;
    if (named(d.get("Type"), "Page")) { pages.push({ d, resources }); return; }
    const kids = resolve(d.get("Kids"));
    if (Array.isArray(kids)) for (const k of kids) tree(k, resources, depth + 1);
  }
  for (const o of objects.values()) {
    if (o.dict && named(o.dict.get("Type"), "Catalog")) {
      tree(o.dict.get("Pages"));
      if (pages.length) break;
    }
  }
  if (!pages.length) for (const o of objects.values()) {
    if (!o.dict || !named(o.dict.get("Type"), "Page")) continue;
    let resources = o.dict.get("Resources"), parent = o.dict.get("Parent");
    for (let n = 0; !resources && parent && n < 20; n++) {
      const p = resolve(parent);
      if (!(p instanceof Map)) break;
      resources = p.get("Resources"); parent = p.get("Parent");
    }
    pages.push({ d: o.dict, resources });
  }

  for (const p of pages) {
    const c = resolve(p.d.get("Contents"));
    const refs = Array.isArray(c) ? c : p.d.get("Contents") ? [p.d.get("Contents")] : [];
    const parts = [];
    for (const r of refs) {
      const o = obj(r);
      if (o) { used.add(o); const data = decodeStream(o); if (data != null) parts.push(data); }
    }
    const rendered = normalize(render(parts.join("\n"), p.resources));
    if (rendered) { chunks.push(rendered); outputChars += rendered.length; }
    if (outputChars > 2_000_000) break;
  }

  if (!chunks.length) for (const o of objects.values()) {
    if (used.has(o) || !o.data || !o.dict) continue;
    if (named(o.dict.get("Subtype"), "Image") || named(o.dict.get("Type"), "ObjStm") || o.dict.has("Length1")) continue;
    const data = decodeStream(o);
    if (!data || !/\bBT\b/.test(data) || !/(Tj|TJ)\b/.test(data)) continue;
    const rendered = normalize(render(data, null));
    if (rendered) chunks.push(rendered);
    outputChars += rendered.length;
    if (outputChars > 2_000_000) break;
  }

  const ligatures = { "\ufb00": "ff", "\ufb01": "fi", "\ufb02": "fl", "\ufb03": "ffi", "\ufb04": "ffl" };
  const text = chunks.join("\n\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/[\ufb00-\ufb04]/g, (c) => ligatures[c]).trim();
  const bad = (text.match(/\ufffd/g) || []).length;
  const printable = (text.match(/[\p{L}\p{N}]/gu) || []).length;
  if (!printable || bad > printable * 0.2) return { text: "", title };
  return { text: text.replace(/\ufffd/g, ""), title };
}
