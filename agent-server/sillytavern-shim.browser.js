/* LMStudio-Web helper: storage shim + diagnostics for SillyTavern behind the helper's gateway (helper 1.3.2+).
 * The gateway inlines this (with the lazy in-memory IndexedDB before it) as the first scripts of SillyTavern's page, so
 * it runs even when nothing else can load. In browsers that block storage (Chrome/Safari "Block all cookies", Firefox
 * strict modes, Android WebViews with DOM storage off, kiosk/managed profiles, quota-0 or ephemeral profiles) the storage
 * APIs are missing (null), throw, fail on write, or never answer (IndexedDB), and SillyTavern's start-up crashes or waits
 * forever. This script tests each one and ONLY where it's broken (or always, in no-storage mode) puts an in-memory
 * replacement in its place; localStorage is saved on the helper in one shared store. IndexedDB that fails or hangs later is
 * switched to the in-memory one transparently. With a cookieless gateway session it also tags same-origin requests.
 * If SillyTavern isn't up after ~12 s it shows a diagnostics panel (with "Send report to my PC") instead of a blank page.
 * Plain ES5-style so it runs on old engines too; every part is isolated so one failure can't stop the rest.
 */
(function () {
  "use strict";
  if (window.__LMW_ST_SHIM) return;
  var C = window.__LMW_ST || {};
  var SID = C.sid || "";
  var FORCE = !!C.force;
  var T0 = Date.now();
  var D = { v: C.v || "", ua: navigator.userAgent, url: location.pathname, force: FORCE, auth: C.auth || "", sid: !!SID, apis: {}, shimmed: [], errors: [], console: [], requests: [], started: new Date().toISOString() };
  window.__LMW_ST_SHIM = D;
  var shimmed = D.shimmed;
  var HDR = "X-LMW-Session", QP = "__lmw_s";
  function safe(fn, dflt) { try { return fn(); } catch (e) { return dflt; } }
  function errName(e) { return e ? (e.name || "Error") + (e.message ? ": " + String(e.message).slice(0, 160) : "") : "unknown"; }
  function noteErr(msg) { if (D.errors.length < 40) D.errors.push({ t: Date.now() - T0, m: String(msg || "Unknown error").slice(0, 500) }); }
  function part(name, fn) { try { fn(); } catch (e) { noteErr("shim " + name + ": " + errName(e)); } }
  function strip(u) { return String(u || "").replace(location.origin, "").replace(/([?&])__lmw_s=[^&#]*/, "$1S"); }
  function define(obj, name, value) {
    try { Object.defineProperty(obj, name, { configurable: true, enumerable: true, get: function () { return value; }, set: function () {} }); } catch (e) { try { obj[name] = value; } catch (e2) {} }
    return safe(function () { return obj[name] === value; }, false);
  }

  // ---- error, console and request capture (for the diagnostics panel) ----
  part("capture", function () {
    window.addEventListener("error", function (e) {
      var t = e && e.target;
      if (t && t !== window && t.tagName) { var raw = t.getAttribute && (t.getAttribute("src") || t.getAttribute("href"));
        // (an <img src=""> resolves to the page itself; SillyTavern's templates have many, they're not failures)
        if (/^(SCRIPT|LINK|IMG)$/.test(t.tagName) && raw && (t.src || t.href) && (t.tagName !== "IMG" || (t.src !== location.href && t.src !== document.baseURI))) noteErr("Couldn't load " + t.tagName.toLowerCase() + " " + strip(t.src || t.href)); return; }
      if (e && e.message) noteErr(e.message + (e.filename ? " (" + strip(e.filename) + ":" + e.lineno + ")" : ""));
    }, true);
    window.addEventListener("unhandledrejection", function (e) { var r = e && e.reason; noteErr("Unhandled promise rejection: " + (r && (r.stack ? String(r.stack).split("\n").slice(0, 3).join(" | ") : errName(r)) || r)); });
    ["error", "warn"].forEach(function (lvl) {
      var orig = console[lvl];
      if (typeof orig !== "function") return;
      console[lvl] = function () {
        try { var s = Array.prototype.map.call(arguments, function (a) { return a instanceof Error ? errName(a) : typeof a === "object" ? safe(function () { return JSON.stringify(a).slice(0, 300); }, String(a)) : String(a); }).join(" "); D.console.push({ t: Date.now() - T0, l: lvl, m: s.slice(0, 400) }); if (D.console.length > 20) D.console.shift(); } catch (e) {}
        return orig.apply(this, arguments);
      };
    });
  });
  var REQ = []; // { m, u, t0, s }
  function trackReq(m, u) { var r = { m: m, u: strip(u).slice(0, 200), t0: Date.now() - T0, s: "pending" }; REQ.push(r); if (REQ.length > 400) REQ.splice(0, REQ.length - 400); return r; }

  // ---- localStorage / sessionStorage ----
  function memStorage(initial, onChange) {
    var data = Object.create(null);
    if (initial && typeof initial === "object") for (var k in initial) if (Object.prototype.hasOwnProperty.call(initial, k)) data[k] = String(initial[k]);
    var changed = function () { if (onChange) try { onChange(data); } catch (e) {} };
    var has = function (k) { return Object.prototype.hasOwnProperty.call(data, k); };
    var api = {
      getItem: function (key) { key = String(key); return has(key) ? data[key] : null; },
      setItem: function (key, value) { data[String(key)] = String(value); changed(); },
      removeItem: function (key) { key = String(key); if (has(key)) { delete data[key]; changed(); } },
      clear: function () { var had = false; for (var x in data) { delete data[x]; had = true; } if (had) changed(); },
      key: function (i) { var ks = Object.keys(data); i = Number(i) || 0; return i >= 0 && i < ks.length ? ks[i] : null; },
    };
    Object.defineProperty(api, "length", { get: function () { return Object.keys(data).length; } });
    try { if (typeof Storage === "function") Object.setPrototypeOf(api, Storage.prototype); } catch (e) {}
    var own = function (p) { return Object.prototype.hasOwnProperty.call(api, p); };
    if (typeof Proxy !== "function") return api;
    return new Proxy(api, {
      get: function (t, p) { if (typeof p === "symbol") return p === Symbol.toStringTag ? "Storage" : undefined; if (own(p)) return api[p]; return has(p) ? data[p] : undefined; },
      set: function (t, p, v) { if (typeof p === "symbol" || own(p)) return true; api.setItem(p, v); return true; },
      deleteProperty: function (t, p) { api.removeItem(p); return true; },
      has: function (t, p) { return typeof p !== "symbol" && (has(p) || p in api); },
      ownKeys: function () { return Object.keys(data); },
      getOwnPropertyDescriptor: function (t, p) { if (typeof p !== "symbol" && has(p)) return { value: data[p], writable: true, enumerable: true, configurable: true }; return undefined; },
      defineProperty: function (t, p, d) { if (d && "value" in d) api.setItem(p, d.value); return true; },
      getPrototypeOf: function () { return Object.getPrototypeOf(api); },
    });
  }
  // "ok" or why it can't be used: missing (null/undefined), throws, write fails (quota 0), or doesn't keep what's written.
  function storageState(name) {
    var s;
    try { s = window[name]; } catch (e) { return "throws (" + errName(e) + ")"; }
    if (!s) return "missing (" + (s === null ? "null" : typeof s) + ")";
    var k = "__lmw_probe__";
    try { s.setItem(k, "1"); } catch (e) { return "write fails (" + errName(e) + ")"; }
    try { var ok = s.getItem(k) === "1"; s.removeItem(k); return ok ? "ok" : "doesn't keep data"; } catch (e) { return "read fails (" + errName(e) + ")"; }
  }
  var nativeFetch = window.fetch;
  var saveTimer = 0, pending = null, synced = {};
  // Only changes go to the helper ({ set: {key: value}, del: [key] }); it merges them by key into one store shared by every sign-in.
  (function () { var o = C.ls || {}; for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) synced[k] = String(o[k]); })();
  function diff(data) {
    var set = {}, del = [], n = 0, k;
    for (k in data) if (Object.prototype.hasOwnProperty.call(data, k) && synced[k] !== data[k]) { set[k] = data[k]; n++; }
    for (k in synced) if (Object.prototype.hasOwnProperty.call(synced, k) && !Object.prototype.hasOwnProperty.call(data, k)) { del.push(k); n++; }
    return n ? { set: set, del: del } : null;
  }
  function flush(beacon) {
    if (!pending) return;
    var d = diff(pending), data = pending; pending = null;
    if (!d) return;
    var body; try { body = JSON.stringify(d); } catch (e) { return; }
    var next = {}; for (var k in data) if (Object.prototype.hasOwnProperty.call(data, k)) next[k] = data[k]; synced = next;
    var headers = { "Content-Type": "application/json" };
    if (SID) headers[HDR] = SID;
    try { nativeFetch.call(window, "/__lmw/ls", { method: "POST", headers: headers, body: body, credentials: "same-origin", keepalive: !!beacon && body.length < 60000 }).catch(function () {}); } catch (e) {}
  }
  function scheduleSave(data) { if (!C.persist) return; pending = data; clearTimeout(saveTimer); saveTimer = setTimeout(function () { flush(false); }, 700); }
  part("storage", function () {
    window.addEventListener("pagehide", function () { flush(true); });
    document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") flush(true); });
    ["localStorage", "sessionStorage"].forEach(function (n) {
      var st = FORCE ? "replaced (no-storage mode)" : storageState(n);
      D.apis[n] = st;
      if (st !== "ok" && define(window, n, memStorage(n === "localStorage" ? C.ls || {} : {}, n === "localStorage" ? scheduleSave : null))) shimmed.push(n);
    });
  });
  var lsBroken = shimmed.indexOf("localStorage") >= 0;

  // ---- IndexedDB ----
  // Missing/throwing, no-storage mode, or localStorage blocked (every major browser blocks both together): in-memory from
  // the start. Otherwise a probe (open + write) decides within 2.5 s; until then opens wait, and an open that later fails
  // or hangs is served by the in-memory IndexedDB instead, so localforage never rejects or waits forever.
  var IDB_NAMES = ["IDBKeyRange", "IDBFactory", "IDBDatabase", "IDBTransaction", "IDBObjectStore", "IDBIndex", "IDBCursor", "IDBCursorWithValue", "IDBRequest", "IDBOpenDBRequest", "IDBVersionChangeEvent"];
  var fakeF = null;
  function fake() {
    if (!fakeF) { try { fakeF = window.__lmwMakeFakeIDB && window.__lmwMakeFakeIDB(); } catch (e) { noteErr("In-memory IndexedDB failed: " + errName(e)); } }
    return fakeF;
  }
  function fakeGlobals() { var F = fake(); if (!F) return false; for (var i = 0; i < IDB_NAMES.length; i++) if (F[IDB_NAMES[i]]) define(window, IDB_NAMES[i], F[IDB_NAMES[i]]); return true; }
  part("indexedDB", function () {
    var nativeIDB = null, state = "";
    try { nativeIDB = window.indexedDB; if (!nativeIDB) state = "missing (" + (nativeIDB === null ? "null" : typeof nativeIDB) + ")"; else if (typeof nativeIDB.open !== "function") state = "broken (no open)"; } catch (e) { state = "throws (" + errName(e) + ")"; }
    if (FORCE) state = "replaced (no-storage mode)";
    else if (!state && lsBroken) state = "assumed blocked (localStorage is)";
    if (state) {
      D.apis.indexedDB = state;
      var F = fake();
      if (F && define(window, "indexedDB", F.indexedDB)) { fakeGlobals(); shimmed.push("indexedDB"); }
      return;
    }
    // Probe the real one, and route through a wrapper meanwhile.
    var probe = { done: false, ok: false, waiters: [] };
    var broken = false;
    D.apis.indexedDB = "testing";
    function markBroken(why) {
      if (broken) return;
      broken = true;
      D.apis.indexedDB = why;
      if (shimmed.indexOf("indexedDB") < 0) shimmed.push("indexedDB");
      fakeGlobals();
    }
    function settle(ok, why) {
      if (probe.done) return;
      probe.done = true; probe.ok = ok;
      if (ok && !broken) D.apis.indexedDB = "ok"; else markBroken(why);
      var w = probe.waiters; probe.waiters = [];
      for (var i = 0; i < w.length; i++) try { w[i](); } catch (e) { noteErr("IndexedDB: " + errName(e)); }
    }
    var TYPES = ["success", "error", "upgradeneeded", "blocked"];
    function mkReq() {
      var d = new EventTarget();
      d.result = undefined; d.error = null; d.readyState = "pending"; d.source = null; d.transaction = null;
      TYPES.forEach(function (t) { d["on" + t] = null; d.addEventListener(t, function (e) { var h = d["on" + t]; if (typeof h === "function") h.call(d, e); }); });
      return d;
    }
    function fire(d, type, src, orig) {
      d.result = safe(function () { return src.result; }, undefined);
      d.error = safe(function () { return src.error; }, null);
      d.transaction = safe(function () { return src.transaction; }, null);
      d.readyState = type === "upgradeneeded" || type === "blocked" ? "pending" : "done";
      var e = new Event(type, { cancelable: type === "error" });
      if (orig) { ["oldVersion", "newVersion"].forEach(function (k) { if (k in orig) try { Object.defineProperty(e, k, { value: orig[k] }); } catch (x) {} }); }
      d.dispatchEvent(e);
      if (type === "error" && e.defaultPrevented && orig && orig.preventDefault) try { orig.preventDefault(); } catch (x) {}
    }
    function hook(r, d, guard) {
      TYPES.forEach(function (t) {
        r.addEventListener(t, function (ev) {
          if (guard && guard(t, ev) === false) return;
          fire(d, t, r, ev);
        });
      });
    }
    function viaFake(d, call) {
      var F = fake();
      if (!F) { d.error = new DOMException("IndexedDB isn't available", "UnknownError"); d.readyState = "done"; d.dispatchEvent(new Event("error", { cancelable: true })); return; }
      var r; try { r = call(F.indexedDB); } catch (e) { d.error = e; d.readyState = "done"; d.dispatchEvent(new Event("error", { cancelable: true })); return; }
      hook(r, d, null);
    }
    var LEGIT = /^(VersionError|AbortError|ConstraintError|DataError|TypeError)$/;
    function viaNative(d, call, what) {
      var r;
      try { r = call(nativeIDB); } catch (e) { markBroken(what + " throws (" + errName(e) + ")"); return viaFake(d, call); }
      var answered = false, gaveUp = false;
      var timer = setTimeout(function () { if (!answered) { gaveUp = true; markBroken(what + " hangs (no answer in 2.5 s)"); viaFake(d, call); } }, 2500);
      hook(r, d, function (t, ev) {
        if (gaveUp) { if (t === "success") safe(function () { r.result && r.result.close && r.result.close(); }); return false; }
        answered = true; clearTimeout(timer);
        if (t === "error") {
          var err = safe(function () { return r.error; }, null);
          if (!err || !LEGIT.test(err.name)) { try { ev.preventDefault(); } catch (x) {} markBroken(what + " fails (" + errName(err) + ")"); viaFake(d, call); return false; }
        }
        return true;
      });
    }
    function route(call, what) {
      var d = mkReq();
      var go = function () { if (broken || !probe.ok) viaFake(d, call); else viaNative(d, call, what); };
      if (probe.done || broken) go(); else probe.waiters.push(go);
      return d;
    }
    var wrapper = {
      open: function (name, version) { var a = arguments; return route(function (f) { return a.length > 1 ? f.open(name, version) : f.open(name); }, "open"); },
      deleteDatabase: function (name) { return route(function (f) { return f.deleteDatabase(name); }, "deleteDatabase"); },
      cmp: function (a, b) { return (broken && fake() ? fake().indexedDB : nativeIDB).cmp(a, b); },
      databases: function () {
        var useFake = function () { var F = fake(); return F && F.indexedDB.databases ? F.indexedDB.databases() : Promise.resolve([]); };
        return new Promise(function (res) {
          var go = function () {
            if (broken || !probe.ok || typeof nativeIDB.databases !== "function") return res(useFake());
            var done = false, t = setTimeout(function () { if (!done) { done = true; res(useFake()); } }, 2500);
            nativeIDB.databases().then(function (x) { if (!done) { done = true; clearTimeout(t); res(x); } }, function () { if (!done) { done = true; clearTimeout(t); res(useFake()); } });
          };
          if (probe.done || broken) go(); else probe.waiters.push(go);
        });
      },
    };
    try { if (typeof IDBFactory === "function") Object.setPrototypeOf(wrapper, IDBFactory.prototype); } catch (e) {}
    if (!define(window, "indexedDB", wrapper)) { D.apis.indexedDB = "couldn't wrap"; return; }
    // The probe: open, create a store, write, commit. Anything else within 2.5 s means "use the in-memory one".
    var pname = "__lmw_probe_" + Math.random().toString(36).slice(2);
    var timer = setTimeout(function () { settle(false, "hangs (no answer in 2.5 s)"); }, 2500);
    try {
      var r = nativeIDB.open(pname, 1);
      r.onupgradeneeded = function () { try { r.result.createObjectStore("s"); } catch (e) {} };
      r.onblocked = function () {};
      r.onerror = function (ev) { clearTimeout(timer); try { ev.preventDefault(); } catch (e) {} settle(false, "open fails (" + errName(safe(function () { return r.error; }, null)) + ")"); };
      r.onsuccess = function () {
        var db = r.result;
        try {
          var tx = db.transaction("s", "readwrite");
          tx.objectStore("s").put(1, "k");
          tx.oncomplete = function () { clearTimeout(timer); try { db.close(); nativeIDB.deleteDatabase(pname); } catch (e) {} settle(true); };
          tx.onerror = tx.onabort = function (ev) { clearTimeout(timer); try { ev && ev.preventDefault && ev.preventDefault(); db.close(); } catch (e) {} settle(false, "write fails (" + errName(tx.error) + ")"); };
        } catch (e) { clearTimeout(timer); try { db.close(); } catch (x) {} settle(false, "write throws (" + errName(e) + ")"); }
      };
    } catch (e) { clearTimeout(timer); settle(false, "open throws (" + errName(e) + ")"); }
  });

  // ---- cookies, Cache API, service workers, navigator.storage, BroadcastChannel, Web Locks ----
  part("cookies", function () {
    var works = false;
    try { var ck = "__lmw_ck=1"; document.cookie = ck + "; path=/; SameSite=Lax"; works = document.cookie.indexOf(ck) >= 0; if (works) document.cookie = "__lmw_ck=; path=/; max-age=0"; } catch (e) {}
    D.apis.cookies = works ? "ok" : "blocked";
    D.apis.cookieEnabled = safe(function () { return navigator.cookieEnabled; }, "throws");
    if (works) return;
    var jar = {};
    try {
      Object.defineProperty(document, "cookie", { configurable: true, get: function () { return Object.keys(jar).map(function (k) { return k + "=" + jar[k]; }).join("; "); },
        set: function (v) { var m = /^\s*([^=;]+)=([^;]*)/.exec(String(v)); if (!m) return; if (/;\s*(max-age=(0|-)|expires=Thu, 01 Jan 1970)/i.test(v)) delete jar[m[1].trim()]; else jar[m[1].trim()] = m[2]; } });
      shimmed.push("document.cookie");
    } catch (e) {}
  });
  function memCaches() {
    var stores = {};
    var mkCache = function () { var m = {}; var key = function (r) { return typeof r === "string" ? new URL(r, location.href).href : r && r.url; };
      return { match: function (r) { return Promise.resolve(m[key(r)] ? m[key(r)].clone() : undefined); }, matchAll: function () { return Promise.resolve(Object.keys(m).map(function (k) { return m[k].clone(); })); },
        put: function (r, res) { m[key(r)] = res; return Promise.resolve(); }, add: function (r) { return fetch(r).then(function (res) { m[key(r)] = res; }); }, addAll: function (rs) { return Promise.all(rs.map(this.add)); },
        delete: function (r) { var had = !!m[key(r)]; delete m[key(r)]; return Promise.resolve(had); }, keys: function () { return Promise.resolve(Object.keys(m).map(function (k) { return new Request(k); })); } }; };
    return { open: function (n) { return Promise.resolve(stores[n] = stores[n] || mkCache()); }, has: function (n) { return Promise.resolve(!!stores[n]); }, delete: function (n) { var h = !!stores[n]; delete stores[n]; return Promise.resolve(h); },
      keys: function () { return Promise.resolve(Object.keys(stores)); }, match: function (r) { var ks = Object.keys(stores); return ks.reduce(function (p, k) { return p.then(function (x) { return x || stores[k].match(r); }); }, Promise.resolve(undefined)); } };
  }
  part("caches", function () {
    var c; try { c = window.caches; } catch (e) { D.apis.caches = "throws"; define(window, "caches", memCaches()); shimmed.push("caches"); return; }
    if (!c) { D.apis.caches = "missing"; return; }
    if (FORCE) { define(window, "caches", memCaches()); shimmed.push("caches"); D.apis.caches = "replaced (no-storage mode)"; return; }
    var mem = null, real = c;
    var wrap = {};
    ["open", "has", "delete", "keys", "match"].forEach(function (m) { wrap[m] = function () { var a = arguments; if (mem) return mem[m].apply(mem, a); return real[m].apply(real, a).catch(function (e) { if (!mem) { mem = memCaches(); D.apis.caches = "fails (" + errName(e) + ")"; shimmed.push("caches"); } return mem[m].apply(mem, a); }); }; });
    define(window, "caches", wrap);
    D.apis.caches = "wrapped";
  });
  part("serviceWorker", function () {
    var sw; try { sw = navigator.serviceWorker; } catch (e) { define(navigator, "serviceWorker", undefined); shimmed.push("serviceWorker"); D.apis.serviceWorker = "throws"; return; }
    D.apis.serviceWorker = sw ? "present" : "missing";
    if (sw && typeof sw.register === "function") { var reg = sw.register; try { sw.register = function () { try { return reg.apply(sw, arguments); } catch (e) { return Promise.reject(e); } }; } catch (e) {} }
  });
  part("navigator.storage", function () {
    var ns; try { ns = navigator.storage; } catch (e) { define(navigator, "storage", undefined); shimmed.push("navigator.storage"); return; }
    if (!ns) return;
    ["persist", "persisted", "estimate", "getDirectory"].forEach(function (m) {
      if (typeof ns[m] !== "function") return;
      var orig = ns[m], dflt = m === "estimate" ? { quota: 0, usage: 0 } : false;
      var fb = function (e) { if (m === "getDirectory") throw e; return dflt; };
      try { ns[m] = function () { try { return Promise.race([orig.apply(ns, arguments), new Promise(function (r) { setTimeout(function () { r(m === "getDirectory" ? Promise.reject(new DOMException("Storage blocked", "SecurityError")) : dflt); }, 3000); })]).catch(fb); } catch (e) { return m === "getDirectory" ? Promise.reject(e) : Promise.resolve(dflt); } }; } catch (e) {}
    });
  });
  part("BroadcastChannel", function () {
    if (typeof window.BroadcastChannel !== "function") return;
    try { new window.BroadcastChannel("__lmw_probe").close(); } catch (e) {
      var BC = function (name) { this.name = String(name); this.onmessage = null; this.onmessageerror = null; };
      BC.prototype.postMessage = function () {}; BC.prototype.close = function () {};
      BC.prototype.addEventListener = function () {}; BC.prototype.removeEventListener = function () {}; BC.prototype.dispatchEvent = function () { return true; };
      define(window, "BroadcastChannel", BC); shimmed.push("BroadcastChannel");
    }
  });
  part("locks", function () {
    var L; try { L = navigator.locks; } catch (e) { define(navigator, "locks", undefined); return; }
    if (!L || typeof L.request !== "function") return;
    var req = L.request;
    L.request = function () {
      var a = Array.prototype.slice.call(arguments), cb = a[a.length - 1];
      var direct = function () { return Promise.resolve().then(function () { return cb({ name: a[0], mode: "exclusive" }); }); };
      try { return req.apply(L, a).catch(function (e) { if (e && /SecurityError|InvalidStateError/.test(e.name)) return direct(); throw e; }); } catch (e) { return direct(); }
    };
  });

  // ---- request tracking + cookieless gateway session ----
  part("network", function () {
    var sameOrigin = function (u) { try { return new URL(u, location.href).origin === location.origin; } catch (e) { return false; } };
    var withParam = function (u) { if (!SID) return u; try { var x = new URL(u, location.href); if (x.origin !== location.origin && !(x.host === location.host && /^wss?:$/.test(x.protocol))) return u; if (!x.searchParams.get(QP)) x.searchParams.set(QP, SID); return x.href; } catch (e) { return u; } };
    if (SID) {
      try { var here = new URL(location.href); if (here.searchParams.get(QP) !== SID) { here.searchParams.set(QP, SID); history.replaceState(history.state, "", here.href); } } catch (e) {}
      ["pushState", "replaceState"].forEach(function (m) { var orig = history[m]; history[m] = function (st, title, url) { if (url != null && sameOrigin(String(url))) url = withParam(String(url)); return orig.call(history, st, title, url); }; });
    }
    if (nativeFetch) {
      window.fetch = function (input, init) {
        var url = safe(function () { return typeof Request !== "undefined" && input instanceof Request ? input.url : String(input && input.href || input); }, "");
        var tr = trackReq((init && init.method) || (input && input.method) || "GET", url);
        try {
          if (SID && sameOrigin(url)) {
            var h = new Headers((init && init.headers) || (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined));
            h.set(HDR, SID);
            init = Object.assign({}, init || {}, { headers: h });
          }
        } catch (e) {}
        var p = nativeFetch.call(this, input, init);
        p.then(function (r) { tr.s = r.status; }, function (e) { tr.s = "failed: " + errName(e); });
        return p;
      };
    }
    var XO = XMLHttpRequest.prototype.open, XS = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) { this.__lmwSame = sameOrigin(String(url)); this.__lmwTr = [method, String(url)]; return XO.apply(this, arguments); };
    XMLHttpRequest.prototype.send = function () {
      if (SID && this.__lmwSame) { try { this.setRequestHeader(HDR, SID); } catch (e) {} }
      var x = this, tr = trackReq(this.__lmwTr ? this.__lmwTr[0] : "?", this.__lmwTr ? this.__lmwTr[1] : "?");
      try { this.addEventListener("loadend", function () { tr.s = x.status || "failed"; }); } catch (e) {}
      return XS.apply(this, arguments);
    };
    if (!SID) return;
    var wrapCtor = function (name) {
      var N = window[name];
      if (typeof N !== "function") return;
      var W = function (url, opts) { return opts === undefined ? new N(withParam(String(url))) : new N(withParam(String(url)), opts); };
      W.prototype = N.prototype;
      ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].forEach(function (k) { if (k in N) try { Object.defineProperty(W, k, { value: N[k] }); } catch (e) {} });
      window[name] = W;
    };
    wrapCtor("EventSource"); wrapCtor("WebSocket");
    if (navigator.sendBeacon) { var SB = navigator.sendBeacon; navigator.sendBeacon = function (url, data) { return SB.call(navigator, sameOrigin(String(url)) ? withParam(String(url)) : url, data); }; }
    var WO = window.open;
    window.open = function (url) { var a = Array.prototype.slice.call(arguments); if (url && sameOrigin(String(url))) a[0] = withParam(String(url)); return WO.apply(window, a); };
  });

  // ---- watchdog + diagnostics panel (instead of a blank page) ----
  function ready() { return !document.getElementById("preloader") && !!document.getElementById("send_textarea") && !!document.body && document.body.children.length > 0; }
  function report() {
    D.t = Date.now() - T0;
    D.ready = safe(ready, false);
    D.readyState = document.readyState;
    D.title = document.title;
    D.bodyChildren = safe(function () { return document.body.children.length; }, -1);
    D.viewport = window.innerWidth + "x" + window.innerHeight;
    D.standalone = safe(function () { return matchMedia("(display-mode: standalone)").matches; }, false);
    D.opener = safe(function () { return !!window.opener; }, "unknown");
    D.requests = REQ.filter(function (r) { return r.s === "pending" || r.s === "failed" || typeof r.s === "string" || r.s >= 400; }).slice(-40).map(function (r) { return { m: r.m, u: r.u, s: r.s, age: r.s === "pending" ? (Date.now() - T0 - r.t0) : undefined }; });
    D.resources = safe(function () { return performance.getEntriesByType("resource").length; }, -1);
    return D;
  }
  function el(tag, text, css) { var e = document.createElement(tag); if (text != null) e.textContent = text; if (css) e.setAttribute("style", css); return e; }
  var panel = null, panelPinned = false;
  function showPanel(reason) {
    if (panel || !document.documentElement) return;
    var d = report();
    panel = el("div", null, "position:fixed;inset:0;z-index:2147483647;background:rgba(15,16,19,.97);color:#ececf1;font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;overflow:auto;padding:14px;box-sizing:border-box");
    panel.id = "lmw-st-diag";
    var box = el("div", null, "max-width:720px;margin:0 auto;border:1px solid #2a2d37;border-radius:14px;background:#16171c;padding:16px");
    box.appendChild(el("h2", reason, "margin:0 0 6px;font-size:18px"));
    box.appendChild(el("p", "This page is LMStudio-Web's check of SillyTavern in this browser. If it's still loading, this closes by itself. Otherwise tap \u201cTry no-storage mode\u201d, or \u201cSend report to my PC\u201d and tell the assistant.", "margin:0 0 10px;color:#b8bac4"));
    var row = el("div", null, "display:flex;flex-wrap:wrap;gap:8px;margin:0 0 12px");
    var status = el("div", "", "margin:0 0 10px;color:#9fe0a6;min-height:1em");
    var btn = function (label, fn, primary) { var b = el("button", label, "padding:10px 14px;border-radius:9px;border:1px solid " + (primary ? "#6b5cff" : "#3a3d47") + ";background:" + (primary ? "#4b3fd6" : "#23252d") + ";color:#fff;font:inherit;cursor:pointer"); b.type = "button"; b.onclick = fn; row.appendChild(b); return b; };
    btn("Send report to my PC", function () {
      panelPinned = true;
      status.style.color = "#ececf1"; status.textContent = "Sending…";
      var body; try { body = JSON.stringify(report()); } catch (e) { body = JSON.stringify({ error: errName(e) }); }
      if (body.length > 200000) body = body.slice(0, 200000);
      var h = { "Content-Type": "application/json" }; if (SID) h[HDR] = SID;
      var done = function (ok, msg) { status.style.color = ok ? "#9fe0a6" : "#ff9b9b"; status.textContent = msg; };
      try {
        (nativeFetch || window.fetch).call(window, "/__lmw/diag", { method: "POST", headers: h, body: body, credentials: "same-origin" })
          .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { done(r.ok, r.ok ? "Sent. Saved on your PC as " + (j.file || "a report") + ". Tell the assistant it's there." : "Your PC refused the report (HTTP " + r.status + ")."); }); }, function (e) { done(false, "Couldn't reach your PC: " + errName(e)); });
      } catch (e) { done(false, "Couldn't send: " + errName(e)); }
    }, true);
    btn("Reload", function () { location.reload(); });
    btn(FORCE ? "No-storage mode is on" : "Try no-storage mode", function () {
      try { var u = new URL(location.href); u.searchParams.set("lmw-nostorage", "1"); location.href = u.href; } catch (e) { location.reload(); }
    });
    btn("Close", function () { panelPinned = false; panel.remove(); panel = null; closedByUser = true; });
    box.appendChild(row); box.appendChild(status);
    var lines = [];
    lines.push("Shim " + (d.v || "?") + " · " + Math.round(d.t / 1000) + " s after start · page " + d.readyState + (FORCE ? " · no-storage mode" : ""));
    lines.push("Browser: " + d.ua);
    lines.push("Sign-in: " + (d.auth || "?") + (SID ? " (cookieless session)" : "") + " · cookies " + (d.apis.cookies || "?") + " · navigator.cookieEnabled " + d.apis.cookieEnabled);
    lines.push("Storage: " + Object.keys(d.apis).filter(function (k) { return k !== "cookies" && k !== "cookieEnabled"; }).map(function (k) { return k + " " + d.apis[k]; }).join(" · "));
    lines.push("Replaced in memory: " + (d.shimmed.length ? d.shimmed.join(", ") : "nothing"));
    lines.push("Window: " + d.viewport + (d.standalone ? " · installed app" : "") + " · opened from another page: " + d.opener);
    lines.push("");
    lines.push("Errors (" + d.errors.length + "):");
    d.errors.slice(-20).forEach(function (e) { lines.push("  " + (e.t / 1000).toFixed(1) + "s " + e.m); });
    lines.push("Console errors/warnings (last " + d.console.length + "):");
    d.console.forEach(function (e) { lines.push("  " + (e.t / 1000).toFixed(1) + "s " + e.l + ": " + e.m); });
    lines.push("Unfinished or failed requests (" + d.requests.length + "):");
    d.requests.forEach(function (r) { lines.push("  " + r.m + " " + r.u + " → " + r.s + (r.age ? " (" + Math.round(r.age / 1000) + " s)" : "")); });
    box.appendChild(el("pre", lines.join("\n"), "white-space:pre-wrap;word-break:break-word;background:#0f1013;border-radius:8px;padding:10px;font:12px/1.4 ui-monospace,Menlo,Consolas,monospace;margin:0"));
    panel.appendChild(box);
    (document.body || document.documentElement).appendChild(panel);
  }
  window.__lmwShowDiagnostics = function () { panelPinned = true; showPanel("SillyTavern diagnostics"); };
  var closedByUser = false;
  var wd = setInterval(function () {
    if (safe(ready, false)) { if (panel && !panelPinned) { panel.remove(); panel = null; } if (Date.now() - T0 > 15000 || !panel) clearInterval(wd); return; }
    if (!panel && !closedByUser && Date.now() - T0 > 12000) showPanel(D.errors.length ? "SillyTavern couldn't start" : "SillyTavern hasn't started yet");
  }, 1000);
})();
