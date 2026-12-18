// LMStudio-Web helper 1.7.x: SillyTavern vault controls, as a normal inline section in SillyTavern's User Settings
// drawer (no floating pill / overlay over the chat any more). Protected images.
(function () {
  "use strict";
  var C = window.__LMW_ST || {};
  var H = C.sid ? { "X-LMW-Session": C.sid } : {};
  var withSid = function (u) { return C.sid ? u + (u.indexOf("?") < 0 ? "?" : "&") + "__lmw_s=" + encodeURIComponent(C.sid) : u; };
  var box, state = null, busy = false, msg = "", msgErr = false;
  var INP = "width:100%;box-sizing:border-box;margin:4px 0;padding:8px;border-radius:8px;border:1px solid rgba(128,128,140,.5);background:transparent;color:inherit;font-size:16px";
  var BTN = "padding:7px 14px;border-radius:8px;border:1px solid rgba(128,128,140,.5);background:rgba(90,124,250,.85);color:#fff;font-size:14px;cursor:pointer";
  function host() { return document.querySelector("#user-settings-block > div") || document.getElementById("user-settings-block"); }
  function build() {
    box = document.createElement("div");
    box.id = "lmw-vault-settings";
    box.style.cssText = "margin:8px 0 12px;padding:10px;border:1px solid rgba(128,128,140,.4);border-radius:10px;font-size:14px";
    box.innerHTML =
      '<h4 style="margin:0 0 6px">\uD83D\uDD12 SillyTavern vault</h4>' +
      '<p id="lmw-vs-status" style="margin:0 0 6px"></p>' +
      '<form id="lmw-vs-form" autocomplete="off">' +
      '<input id="lmw-vs-pw" type="password" placeholder="Vault password" autocomplete="current-password" style="' + INP + '">' +
      '<details style="margin:4px 0;opacity:.85"><summary>Use the recovery key instead</summary><input id="lmw-vs-rk" placeholder="XXXX-XXXX-\u2026" autocomplete="off" style="' + INP + '"></details>' +
      '<label style="display:block;margin:4px 0">Lock again after <select id="lmw-vs-idle" class="text_pole" style="border-radius:6px;padding:3px"><option value="15">15 minutes idle</option><option value="60">1 hour idle</option><option value="480">8 hours idle</option><option value="0">helper restart</option></select></label>' +
      '<button id="lmw-vs-unlock" type="submit" style="' + BTN + '">Unlock vault</button>' +
      '</form>' +
      '<button id="lmw-vs-lock" type="button" style="' + BTN + '">Lock vault</button>' +
      '<p id="lmw-vs-msg" role="alert" style="margin:6px 0 0;min-height:1.2em"></p>';
    box.querySelector("#lmw-vs-form").addEventListener("submit", unlock);
    box.querySelector("#lmw-vs-lock").addEventListener("click", lock);
  }
  function place() {
    var h = host();
    if (!h) return false;
    if (!box) build();
    if (box.parentNode !== h) {
      var row = h.querySelector('[name="userSettingsRowOne"]');
      if (row && row.parentNode === h) h.insertBefore(box, row.nextSibling); else h.insertBefore(box, h.firstChild);
    }
    return true;
  }
  function paint() {
    if (!place()) return;
    var on = !!(state && state.protect);
    box.style.display = on ? "" : "none";
    if (!on) return;
    var un = !!state.unlocked;
    box.querySelector("#lmw-vs-status").textContent = "Status: " + (un ? "Unlocked. Protected images are visible in this browser." : "Locked. Protected images show a lock picture in this browser.");
    box.querySelector("#lmw-vs-form").style.display = un ? "none" : "";
    box.querySelector("#lmw-vs-lock").style.display = un ? "" : "none";
    var m = box.querySelector("#lmw-vs-msg");
    m.textContent = msg; m.style.color = msgErr ? "#ff8a8a" : "inherit";
  }
  function refreshImages() {
    var t = Date.now();
    Array.prototype.forEach.call(document.querySelectorAll("img"), function (im) {
      var s = im.getAttribute("src") || "";
      if (/(^|\/)(user\/images|backgrounds|User%20Avatars)\//.test(s) || /thumbnail\?type=(bg|persona)/.test(s)) { var u = s.replace(/([?&])lmwv=\d+&?/, "$1").replace(/[?&]$/, ""); im.setAttribute("src", u + (u.indexOf("?") < 0 ? "?" : "&") + "lmwv=" + t); }
    });
  }
  function load() {
    return fetch(withSid("/__lmw/vault/status"), { headers: H, credentials: "same-origin", cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
      var was = state && state.unlocked;
      state = j;
      if (state && was !== null && !!was !== !!state.unlocked) refreshImages(); // locked / unlocked elsewhere or auto-locked
      paint();
    }).catch(function () {});
  }
  function unlock(e) {
    e.preventDefault();
    if (busy) return;
    var pw = box.querySelector("#lmw-vs-pw"), rk = box.querySelector("#lmw-vs-rk"), b = box.querySelector("#lmw-vs-unlock");
    if (!pw.value && !rk.value) { msg = "Enter your vault password."; msgErr = true; paint(); return; }
    busy = true; b.disabled = true; msg = "Unlocking\u2026"; msgErr = false; paint();
    var hd = { "Content-Type": "application/json" }; if (C.sid) hd["X-LMW-Session"] = C.sid;
    fetch(withSid("/__lmw/vault/unlock"), { method: "POST", headers: hd, credentials: "same-origin", body: JSON.stringify({ password: pw.value, recoveryKey: rk.value, idleMinutes: Number(box.querySelector("#lmw-vs-idle").value) }) })
      .then(function (r) { return r.json().then(function (j) { return [r.status, j]; }); })
      .then(function (x) {
        pw.value = ""; rk.value = "";
        if (x[0] === 200) { msg = "Unlocked."; msgErr = false; }
        else { msgErr = true; msg = x[1].retryAfter ? "Too many wrong tries. Wait " + x[1].retryAfter + " s." : (x[1].wrong ? "Wrong password." : (x[1].error || "Couldn't unlock")); }
      })
      .catch(function () { msg = "Couldn't reach the PC"; msgErr = true; })
      .then(function () { busy = false; b.disabled = false; return load(); })
      .then(refreshImages);
  }
  function lock() {
    if (busy) return;
    busy = true; msg = ""; paint();
    fetch(withSid("/__lmw/vault/lock"), { method: "POST", headers: H, credentials: "same-origin" })
      .then(function () { msg = "Locked."; msgErr = false; })
      .catch(function () { msg = "Couldn't reach the PC"; msgErr = true; })
      .then(function () { busy = false; return load(); })
      .then(refreshImages);
  }
  function start() {
    load();
    // Put the section back if SillyTavern ever rebuilds its User Settings drawer.
    var mh = host();
    if (window.MutationObserver && mh) new MutationObserver(function () { if (box && !box.isConnected && state) paint(); }).observe(mh, { childList: true });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
  setInterval(load, 60000);
  document.addEventListener("visibilitychange", function () { if (!document.hidden) load(); });
})();
