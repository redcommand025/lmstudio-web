// LMStudio-Web helper 1.4.0: the "Vault locked · Unlock" pill in SillyTavern's page (protected images).
(function () {
  "use strict";
  var C = window.__LMW_ST || {};
  var H = C.sid ? { "X-LMW-Session": C.sid } : {};
  var withSid = function (u) { return C.sid ? u + (u.indexOf("?") < 0 ? "?" : "&") + "__lmw_s=" + encodeURIComponent(C.sid) : u; };
  var pill, state = null;
  function css(el, s) { for (var k in s) el.style[k] = s[k]; }
  function paint() {
    if (!document.body) return;
    if (!pill) {
      pill = document.createElement("button");
      pill.type = "button"; pill.id = "lmw-vault-pill";
      // Narrow screens: under SillyTavern's top bar on the right (its chat bar fills the bottom); else bottom-left.
      // Appended to <html>: SillyTavern's mobile <body> styles would otherwise move a fixed element off screen.
      var narrow = Math.min(window.innerWidth, screen.width || 9999) < 700;
      css(pill, narrow ? { position: "fixed", right: "6px", top: "calc(env(safe-area-inset-top, 0px) + 46px)", opacity: ".9" } : { position: "fixed", left: "8px", bottom: "8px" });
      css(pill, { zIndex: "2147483000", font: "12px/1.2 system-ui,sans-serif", padding: "6px 10px", borderRadius: "999px", border: "1px solid #3a3d48", background: "rgba(22,23,28,.92)", color: "#ececf1", cursor: "pointer", boxShadow: "0 2px 8px rgba(0,0,0,.4)" });
      pill.addEventListener("click", onClick);
      document.documentElement.appendChild(pill);
    }
    if (!state || !state.protect) { pill.style.display = "none"; return; }
    pill.style.display = "";
    pill.textContent = state.unlocked ? "🔓 Vault unlocked · Lock" : "🔒 Vault locked · Unlock";
    pill.title = state.unlocked ? "SillyTavern's protected images are visible in this browser. Click to lock them now." : "SillyTavern's images are encrypted on the PC. Unlock to see them in this browser.";
  }
  function refreshImages() {
    var t = Date.now();
    Array.prototype.forEach.call(document.querySelectorAll("img"), function (im) {
      var s = im.getAttribute("src") || "";
      if (/(^|\/)(user\/images|backgrounds|User%20Avatars)\//.test(s) || /thumbnail\?type=(bg|persona)/.test(s)) im.setAttribute("src", s.replace(/([?&])lmwv=\d+&?/, "$1").replace(/[?&]$/, "") + (s.indexOf("?") < 0 ? "?" : "&") + "lmwv=" + t);
    });
  }
  function load() {
    return fetch(withSid("/__lmw/vault/status"), { headers: H, credentials: "same-origin", cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
      var was = state && state.unlocked;
      state = j; paint();
      if (state && was && !state.unlocked) refreshImages(); // auto-locked or locked elsewhere
    }).catch(function () {});
  }
  function onClick() {
    if (!state) return;
    if (!state.unlocked) { location.href = withSid("/__lmw/vault?back=" + encodeURIComponent(location.pathname + location.search + location.hash)); return; }
    fetch(withSid("/__lmw/vault/lock"), { method: "POST", headers: H, credentials: "same-origin" }).then(load).then(refreshImages);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", load); else load();
  setInterval(load, 60000);
  document.addEventListener("visibilitychange", function () { if (!document.hidden) load(); });
})();
