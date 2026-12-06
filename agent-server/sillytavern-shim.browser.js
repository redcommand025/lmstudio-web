/* LMStudio-Web helper: storage shim for SillyTavern behind the helper's gateway (helper 1.3.1+).
 * Served by the gateway at /__lmw/st-shim.js and injected as the first script of SillyTavern's HTML.
 * In a browser with storage blocked (Safari "Block all cookies", Firefox strict/no-cookies, Chrome "Block all cookies",
 * some privacy browsers), localStorage / sessionStorage / indexedDB are missing or throw SecurityError, and SillyTavern's
 * startup crashes into a white screen. This script tests each API and ONLY where one is missing or throws installs an
 * in-memory replacement (localStorage is saved per gateway sign-in on the helper so settings survive reloads).
 * When the gateway signed the browser in without cookies, it also tags every same-origin request with the session.
 * When storage works normally it changes nothing. Plain ES5-ish so it runs before anything else on old engines too.
 */
(function () {
  "use strict";
  if (window.__LMW_ST_SHIM) return;
  var C = window.__LMW_ST || {};
  var SID = C.sid || "";
  var shimmed = [];
  var errors = [];
  var state = { shimmed: shimmed, errors: errors, sid: !!SID };
  window.__LMW_ST_SHIM = state;
  var HDR = "X-LMW-Session", QP = "__lmw_s";

  // ---- early error capture (shown as an overlay if SillyTavern never finishes loading) ----
  function noteErr(msg) { if (errors.length < 20) errors.push(String(msg || "Unknown error").slice(0, 500)); }
  window.addEventListener("error", function (e) { if (e && e.message) noteErr(e.message + (e.filename ? " (" + String(e.filename).replace(location.origin, "") + ":" + e.lineno + ")" : "")); else if (e && e.target && /^(SCRIPT|LINK)$/.test(e.target.tagName || "") && (e.target.src || e.target.href)) noteErr("Couldn't load " + String(e.target.src || e.target.href).replace(location.origin, "").replace(/([?&])__lmw_s=[^&]*/, "$1")); }, true);
  window.addEventListener("unhandledrejection", function (e) { var r = e && e.reason; noteErr("Unhandled: " + (r && (r.message || r.name) || r)); });

  function define(obj, name, value) {
    try { Object.defineProperty(obj, name, { configurable: true, enumerable: true, get: function () { return value; }, set: function () {} }); } catch (e) { try { obj[name] = value; } catch (e2) {} }
    try { return obj[name] === value; } catch (e) { return false; }
  }

  // ---- Storage (localStorage / sessionStorage) ----
  function memStorage(initial, onChange) {
    var data = Object.create(null);
    if (initial && typeof initial === "object") for (var k in initial) if (Object.prototype.hasOwnProperty.call(initial, k)) data[k] = String(initial[k]);
    var changed = function () { if (onChange) try { onChange(data); } catch (e) {} };
    var api = {
      getItem: function (key) { key = String(key); return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null; },
      setItem: function (key, value) { data[String(key)] = String(value); changed(); },
      removeItem: function (key) { key = String(key); if (Object.prototype.hasOwnProperty.call(data, key)) { delete data[key]; changed(); } },
      clear: function () { var had = false; for (var x in data) { delete data[x]; had = true; } if (had) changed(); },
      key: function (i) { var ks = Object.keys(data); i = Number(i) || 0; return i >= 0 && i < ks.length ? ks[i] : null; },
    };
    Object.defineProperty(api, "length", { get: function () { return Object.keys(data).length; } });
    try { if (typeof Storage === "function") Object.setPrototypeOf(api, Storage.prototype); } catch (e) {}
    var own = function (p) { return Object.prototype.hasOwnProperty.call(api, p); };
    if (typeof Proxy !== "function") return api;
    return new Proxy(api, {
      get: function (t, p) { if (typeof p === "symbol") return p === Symbol.toStringTag ? "Storage" : undefined; if (own(p)) return api[p]; if (Object.prototype.hasOwnProperty.call(data, p)) return data[p]; return p in api ? undefined : undefined; },
      set: function (t, p, v) { if (typeof p === "symbol" || own(p)) return true; api.setItem(p, v); return true; },
      deleteProperty: function (t, p) { api.removeItem(p); return true; },
      has: function (t, p) { return typeof p !== "symbol" && (Object.prototype.hasOwnProperty.call(data, p) || p in api); },
      ownKeys: function () { return Object.keys(data); },
      getOwnPropertyDescriptor: function (t, p) { if (typeof p !== "symbol" && Object.prototype.hasOwnProperty.call(data, p)) return { value: data[p], writable: true, enumerable: true, configurable: true }; return undefined; },
      defineProperty: function (t, p, d) { if (d && "value" in d) api.setItem(p, d.value); return true; },
      getPrototypeOf: function () { return Object.getPrototypeOf(api); },
    });
  }
  function storageWorks(name) {
    try { var s = window[name]; if (!s) return false; var k = "__lmw_probe__"; s.setItem(k, "1"); var ok = s.getItem(k) === "1"; s.removeItem(k); return ok; } catch (e) { return false; }
  }
  // Save the localStorage replacement on the helper (per gateway sign-in), debounced, so settings survive reloads.
  var nativeFetch = window.fetch;
  var saveTimer = 0, pending = null, lastSent = "";
  function flush(beacon) {
    if (!pending) return;
    var body; try { body = JSON.stringify(pending); } catch (e) { return; }
    pending = null;
    if (body === lastSent) return;
    lastSent = body;
    var headers = { "Content-Type": "application/json" };
    if (SID) headers[HDR] = SID;
    try { nativeFetch.call(window, "/__lmw/ls", { method: "POST", headers: headers, body: body, credentials: "same-origin", keepalive: !!beacon && body.length < 60000 }).catch(function () {}); } catch (e) {}
  }
  function scheduleSave(data) {
    if (!C.persist) return;
    pending = data;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () { flush(false); }, 700);
  }
  window.addEventListener("pagehide", function () { flush(true); });
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") flush(true); });

  if (!storageWorks("localStorage")) { if (define(window, "localStorage", memStorage(C.ls || {}, scheduleSave))) shimmed.push("localStorage"); }
  if (!storageWorks("sessionStorage")) { if (define(window, "sessionStorage", memStorage({}, null))) shimmed.push("sessionStorage"); }

  // ---- IndexedDB (fake-indexeddb, in memory) ----
  var idbBroken = false;
  try { var f = window.indexedDB; idbBroken = !f || typeof f.open !== "function"; } catch (e) { idbBroken = true; }
  // Every major browser blocks IndexedDB together with localStorage (Chrome only fails later, asynchronously).
  if (!idbBroken && shimmed.indexOf("localStorage") >= 0) idbBroken = true;
  window.__lmwInstallIDB = function (F) {
    if (!F || !F.indexedDB) return;
    if (define(window, "indexedDB", F.indexedDB)) shimmed.push("indexedDB");
    var names = ["IDBKeyRange", "IDBFactory", "IDBDatabase", "IDBTransaction", "IDBObjectStore", "IDBIndex", "IDBCursor", "IDBCursorWithValue", "IDBRequest", "IDBOpenDBRequest", "IDBVersionChangeEvent"];
    for (var i = 0; i < names.length; i++) if (F[names[i]]) define(window, names[i], F[names[i]]);
  };
  if (idbBroken) {
    // Parser-blocking, same-origin, so it's in place before SillyTavern's scripts (and localforage) look at indexedDB.
    document.write('<script src="/__lmw/st-idb.js?v=' + encodeURIComponent(C.v || "1") + '"><\/script>');
  }

  // ---- cookies, Cache API, service workers, navigator.storage, BroadcastChannel ----
  try {
    var ck = "__lmw_ck=1";
    document.cookie = ck + "; path=/; SameSite=Lax";
    var cookieOk = document.cookie.indexOf(ck) >= 0;
    if (cookieOk) document.cookie = "__lmw_ck=; path=/; max-age=0";
    if (!cookieOk) throw new Error("no cookies");
  } catch (e) {
    var jar = {};
    try {
      Object.defineProperty(document, "cookie", { configurable: true, get: function () { return Object.keys(jar).map(function (k) { return k + "=" + jar[k]; }).join("; "); },
        set: function (v) { var m = /^\s*([^=;]+)=([^;]*)/.exec(String(v)); if (!m) return; if (/;\s*(max-age=0|expires=Thu, 01 Jan 1970)/i.test(v)) delete jar[m[1].trim()]; else jar[m[1].trim()] = m[2]; } });
      shimmed.push("document.cookie");
    } catch (e2) {}
  }
  try { void window.caches; } catch (e) { define(window, "caches", undefined); shimmed.push("caches"); }
  try { void navigator.serviceWorker; } catch (e) { define(navigator, "serviceWorker", undefined); shimmed.push("serviceWorker"); }
  try {
    var ns = navigator.storage;
    if (ns) {
      ["persist", "persisted", "estimate"].forEach(function (m) {
        if (typeof ns[m] !== "function") return;
        var orig = ns[m];
        try { ns[m] = function () { try { return orig.apply(ns, arguments).catch(function () { return m === "estimate" ? { quota: 0, usage: 0 } : false; }); } catch (e) { return Promise.resolve(m === "estimate" ? { quota: 0, usage: 0 } : false); } }; } catch (e) {}
      });
    }
  } catch (e) { define(navigator, "storage", undefined); shimmed.push("navigator.storage"); }
  if (typeof window.BroadcastChannel === "function") {
    try { new window.BroadcastChannel("__lmw_probe").close(); } catch (e) {
      var BC = function (name) { this.name = String(name); this.onmessage = null; this.onmessageerror = null; };
      BC.prototype.postMessage = function () {}; BC.prototype.close = function () {};
      BC.prototype.addEventListener = function () {}; BC.prototype.removeEventListener = function () {}; BC.prototype.dispatchEvent = function () { return true; };
      define(window, "BroadcastChannel", BC); shimmed.push("BroadcastChannel");
    }
  }

  // ---- cookieless gateway session: tag same-origin requests ----
  if (SID) {
    var sameOrigin = function (u) { try { return new URL(u, location.href).origin === location.origin; } catch (e) { return false; } };
    var withParam = function (u) { try { var x = new URL(u, location.href); if (x.origin !== location.origin && !(x.host === location.host && /^wss?:$/.test(x.protocol))) return u; if (!x.searchParams.get(QP)) x.searchParams.set(QP, SID); return x.href; } catch (e) { return u; } };
    // Keep the session in the address bar (reloads, bookmarks) even when SillyTavern rewrites the URL.
    try { var here = new URL(location.href); if (here.searchParams.get(QP) !== SID) { here.searchParams.set(QP, SID); history.replaceState(history.state, "", here.href); } } catch (e) {}
    ["pushState", "replaceState"].forEach(function (m) {
      var orig = history[m];
      history[m] = function (st, title, url) { if (url != null && sameOrigin(String(url))) url = withParam(String(url)); return orig.call(history, st, title, url); };
    });
    if (nativeFetch) {
      window.fetch = function (input, init) {
        try {
          var url = typeof Request !== "undefined" && input instanceof Request ? input.url : String(input && input.href || input);
          if (sameOrigin(url)) {
            var h = new Headers((init && init.headers) || (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined));
            h.set(HDR, SID);
            init = Object.assign({}, init || {}, { headers: h });
          }
        } catch (e) {}
        return nativeFetch.call(this, input, init);
      };
    }
    var XO = XMLHttpRequest.prototype.open, XS = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) { this.__lmwSame = sameOrigin(String(url)); return XO.apply(this, arguments); };
    XMLHttpRequest.prototype.send = function () { if (this.__lmwSame) { try { this.setRequestHeader(HDR, SID); } catch (e) {} } return XS.apply(this, arguments); };
    var wrapCtor = function (name) {
      var N = window[name];
      if (typeof N !== "function") return;
      var W = function (url, opts) { return opts === undefined ? new N(withParam(String(url))) : new N(withParam(String(url)), opts); };
      W.prototype = N.prototype;
      try { Object.getOwnPropertyNames(N).forEach(function (k) { if (!(k in W)) try { W[k] = N[k]; } catch (e) {} }); } catch (e) {}
      ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].forEach(function (k) { if (k in N) try { Object.defineProperty(W, k, { value: N[k] }); } catch (e) {} });
      window[name] = W;
    };
    wrapCtor("EventSource"); wrapCtor("WebSocket");
    if (navigator.sendBeacon) { var SB = navigator.sendBeacon; navigator.sendBeacon = function (url, data) { return SB.call(navigator, sameOrigin(String(url)) ? withParam(String(url)) : url, data); }; }
    var WO = window.open;
    window.open = function (url) { var a = Array.prototype.slice.call(arguments); if (url && sameOrigin(String(url))) a[0] = withParam(String(url)); return WO.apply(window, a); };
  }

  // ---- readable error instead of a white screen ----
  function overlay(title, lines) {
    if (document.getElementById("lmw-st-overlay")) return;
    var d = document.createElement("div");
    d.id = "lmw-st-overlay";
    d.setAttribute("style", "position:fixed;inset:0;z-index:2147483647;background:rgba(15,16,19,.96);color:#ececf1;font:15px/1.45 system-ui,sans-serif;display:flex;align-items:center;justify-content:center;padding:16px");
    var box = document.createElement("div");
    box.setAttribute("style", "max-width:620px;width:100%;max-height:90vh;overflow:auto;border:1px solid #2a2d37;border-radius:14px;background:#16171c;padding:20px");
    var h = document.createElement("h2"); h.textContent = title; h.setAttribute("style", "margin:0 0 8px;font-size:19px");
    var p = document.createElement("p"); p.textContent = "Storage blocked in this browser: " + (shimmed.length ? "worked around (" + shimmed.join(", ") + ")." : "no.") + " Reload to try again, or open SillyTavern from LMStudio-Web again.";
    var pre = document.createElement("pre"); pre.textContent = lines.join("\n") || "(no error message)"; pre.setAttribute("style", "white-space:pre-wrap;background:#0f1013;border-radius:8px;padding:10px;font-size:12px;max-height:40vh;overflow:auto");
    var b1 = document.createElement("button"); b1.textContent = "Reload"; b1.onclick = function () { location.reload(); };
    var b2 = document.createElement("button"); b2.textContent = "Dismiss"; b2.onclick = function () { d.remove(); };
    [b1, b2].forEach(function (b) { b.setAttribute("style", "margin:10px 8px 0 0;padding:8px 14px;border-radius:8px;border:1px solid #3a3d47;background:#23252d;color:#ececf1;font:inherit;cursor:pointer"); });
    box.appendChild(h); box.appendChild(p); box.appendChild(pre); box.appendChild(b1); box.appendChild(b2); d.appendChild(box);
    (document.body || document.documentElement).appendChild(d);
  }
  var t0 = Date.now();
  var check = setInterval(function () {
    var loading = !!document.getElementById("preloader") || !document.body || document.body.children.length === 0;
    if (!loading) { clearInterval(check); return; }
    var waited = Date.now() - t0;
    if ((errors.length && waited > 12000) || waited > 90000) { clearInterval(check); overlay(errors.length ? "SillyTavern couldn't start" : "SillyTavern is taking too long to start", errors); }
  }, 1000);
})();
