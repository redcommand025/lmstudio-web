// LMStudio-Web helper 1.5.0: the "⚙ Freeing GPU for image…" status pill in SillyTavern's page (GPU sharing between LM Studio and ComfyUI).
(function () {
  "use strict";
  var C = window.__LMW_ST || {};
  var H = C.sid ? { "X-LMW-Session": C.sid } : {};
  var withSid = function (u) { return C.sid ? u + (u.indexOf("?") < 0 ? "?" : "&") + "__lmw_s=" + encodeURIComponent(C.sid) : u; };
  var pill, timer = 0, lastBusy = 0;
  function css(el, s) { for (var k in s) el.style[k] = s[k]; }
  function paint(a) {
    if (!document.body) return;
    if (!pill) {
      pill = document.createElement("div");
      pill.id = "lmw-gpu-pill"; pill.setAttribute("role", "status"); pill.setAttribute("aria-live", "polite");
      var narrow = Math.min(window.innerWidth, screen.width || 9999) < 700;
      css(pill, narrow ? { position: "fixed", right: "6px", top: "calc(env(safe-area-inset-top, 0px) + 82px)" } : { position: "fixed", left: "8px", bottom: "44px" });
      css(pill, { zIndex: "2147483000", font: "12px/1.3 system-ui,sans-serif", padding: "6px 11px", borderRadius: "999px", border: "1px solid #3b5bdb", background: "rgba(22,28,52,.94)", color: "#dbe4ff", boxShadow: "0 2px 10px rgba(0,0,0,.45)", maxWidth: "min(86vw,420px)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", pointerEvents: "none" });
      document.documentElement.appendChild(pill);
    }
    if (!a) { pill.style.display = "none"; return; }
    pill.style.display = "";
    pill.textContent = "⚙ " + a.label + (a.detail ? " · " + a.detail : "");
    pill.title = a.label;
  }
  function poll() {
    fetch(withSid("/__lmw/gpu/activity"), { headers: H, credentials: "same-origin", cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { var a = j && j.activity; if (a) lastBusy = Date.now(); paint(a); })
      .catch(function () {})
      .then(function () { timer = setTimeout(poll, Date.now() - lastBusy < 20000 ? 700 : 3000); });
  }
  function start() { if (!timer) poll(); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
  // A request is about to wait for the GPU: poll fast right away.
  var of = window.fetch;
  window.fetch = function (u) { try { if (/\/api\/(sd\/comfy\/generate|backends\/(chat|text)-completions\/generate)/.test(String(u && u.url || u))) { lastBusy = Date.now(); clearTimeout(timer); timer = 0; setTimeout(poll, 150); } } catch (e) {} return of.apply(this, arguments); };
})();
