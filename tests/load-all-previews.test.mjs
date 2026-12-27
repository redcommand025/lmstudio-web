// v2.3.2: "Load all" for Low data / 600 kbps preview placeholders unlocks every held preview, including off-screen ones.
import assert from "node:assert/strict";
import fs from "node:fs";

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; console.log("PASS " + m); };
const rd = (f) => fs.readFileSync(new URL("../" + f, import.meta.url), "utf8");
const lp = rd("lorapage.js"), cf = rd("comfy.js"), lc = rd("loracreate.js");
const fn = (src, name) => {
  const i = src.indexOf(name); assert.ok(i >= 0, "missing " + name);
  let d = 0, j = src.indexOf("{", i);
  for (let k = j; k < src.length; k++) { if (src[k] === "{") d++; else if (src[k] === "}") { d--; if (!d) return src.slice(i, k + 1); } }
  throw new Error("unbalanced " + name);
};

// ---- LoRA page (Library LoRAs, Library Checkpoints, Browse Civitai / HF / ModelScope) ----
const lall = fn(lp, "function ldLoadAll(");
ok(!/getBoundingClientRect/.test(lall), "lorapage Load all no longer skips placeholders outside the visible area");
ok(/scope\.querySelectorAll\("\.ld-ph"\)/.test(lall) && /ldAllowEl\(ph\)/.test(lall), "lorapage Load all unlocks every held placeholder in the clicked bar's list");
ok(/slot\?\.nextElementSibling/.test(lall), "lorapage Load all is scoped to the list next to the clicked [data-ldslot] bar");
ok(/if \(libLocked\(\) && !browse\) return/.test(lall) && /ldslot === "browse"/.test(lall), "lorapage Library Load all does nothing while Privacy Lock is locked, public Browse Load all still runs");
ok(/libLocked\(\) && ldVaultedPh\(ph\)/.test(lall), "lorapage Load all skips vaulted (library) placeholders while Privacy Lock is locked");
ok(/\[data-pv\]/.test(fn(lp, "function ldVaultedPh(")) && /\.lib/.test(fn(lp, "function ldVaultedPh(")), "ldVaultedPh treats Library cards and library info pictures as vaulted, Browse cards as public");
ok(/libLocked\(\) && ldVaultedPh\(ldl\)/.test(lp), "single Load on a public Browse preview still works while Privacy Lock is locked");
ok(/ldLoadAll\(lda\)/.test(lp), "lorapage passes the clicked Load all button so the right list is used");
ok(/if \(!ldOn\(\) \|\| \(libLocked\(\) && kind !== "browse"\)\) return ""/.test(fn(lp, "function ldBarHtml(")), "lorapage Library Load all bar is hidden while Privacy Lock is locked, Browse bar is not");
ok(/ldBarHtml\(list, slot\.dataset\.ldslot\)/.test(lp), "Load all bar slots tell ldBarHtml which list they belong to");
const allow = fn(lp, "function ldAllowEl(");
ok(/pvk === "checkpoint"/.test(allow) && /ckptById/.test(allow) && /byId/.test(allow), "ldAllowEl handles Library LoRA and Checkpoint previews");
ok(/browseImgUrl\(x\)/.test(allow) && /civKey\(img\)/.test(allow), "ldAllowEl handles Browse cards (Civitai, Hugging Face, ModelScope share the civKey of the picture URL)");
ok(/data-hfpv/.test(allow), "ldAllowEl falls back to the Hugging Face / ModelScope thumbnail URL on the card");
ok(/\[data-img\]/.test(allow) && /pvKey\(pv\)/.test(allow), "ldAllowEl handles the info view preview");
ok(/civKey\(img\)/.test(fn(lp, "function browseImgHtml(")) && /civKey\(u\)/.test(fn(lp, "function fillHfThumbs(")), "Browse placeholders and HF/ModelScope thumbnail fills use the same civKey");
ok(/const PV_CONC = 4/.test(lp), "lorapage limits preview fetches to 4 at a time");
ok(/pvLimit\(/.test(fn(lp, "function fillPreviews(")), "Library preview fetches go through the concurrency limit");
ok(/pvLimit\(/.test(fn(lp, "function fillHfThumbs(")), "Hugging Face / ModelScope thumbnail fetches go through the concurrency limit");
ok(/img\.loading = "lazy"/.test(lp), "LoRA page preview <img>s are loading=lazy");
for (const slot of ["lib", "ckptlib", "browse"]) ok(lp.includes(`data-ldslot="${slot}"`), `Load all bar slot exists for ${slot}`);

// semaphore behaviour: never more than 4 running
{
  const src = "const PV_CONC = 4; let pvActive = 0; const pvQueue = []; " + fn(lp, "async function pvLimit(") + "; return pvLimit;";
  const pvLimit = new Function(src)();
  let run = 0, peak = 0, done = 0;
  await Promise.all(Array.from({ length: 30 }, () => pvLimit(async () => { run++; peak = Math.max(peak, run); await new Promise((r) => setTimeout(r, 5)); run--; done++; })));
  ok(peak <= 4 && peak > 1, "pvLimit keeps at most 4 preview fetches in flight (peak " + peak + ")");
  ok(done === 30, "pvLimit runs every queued preview fetch");
}

// ---- Gallery ----
const gall = fn(cf, "function ldLoadAll()");
ok(!/getBoundingClientRect/.test(gall), "gallery Load all no longer skips tiles outside the visible area");
ok(/querySelectorAll\("\.gal-tile\.ld-held"\)/.test(gall) && /ldAllow\(im\)/.test(gall), "gallery Load all unlocks every held tile");
ok(/vLocked\(\)\) return/.test(gall), "gallery Load all does nothing while the gallery is locked");
ok(/ldPaintBar\(\)/.test(gall), "gallery Load all updates / removes the Load all bar");
ok(/galObserve\(img\)/.test(fn(cf, "function ldUnlockTile(")) && /img\.loading = "lazy"/.test(fn(cf, "function ldUnlockTile(")), "unlocked gallery tiles load lazily as they near the screen");
ok(/isAudioOutput/.test(gall) && /isVideoOutput/.test(gall) && /galRender\(\)/.test(gall), "gallery Load all restores audio / video tile thumbnails");
ok(/ldOn\(\) && !vLocked\(\)/.test(cf), "gallery Load all bar is hidden while locked");

// ---- Create LoRA review ----
const call = lc.slice(lc.indexOf('case "ldall"'), lc.indexOf('case "ldall"') + 400);
ok(/slice\(0, S\.review\.page\)/.test(call) && /smallOpen/.test(call) && /LD\.ok\.add\(imgKey\(S\.review\.id, x\.n\)\)/.test(call), "Create LoRA Load all unlocks every shown review picture (paged + opened small ones)");
ok(/shown\.some\(\(x\) => !LD\.ok\.has\(imgKey\(R\.id, x\.n\)\)\)/.test(lc), "Create LoRA Load all bar hides once every shown picture is unlocked");
ok(!/getBoundingClientRect/.test(call), "Create LoRA Load all has no viewport restriction");
ok(/loading="lazy"/.test(lc.slice(lc.indexOf("function imgBox"), lc.indexOf("function dropImgs"))), "Create LoRA review pictures are loading=lazy");

ok(!/localStorage/.test(lall + gall + call), "no localStorage in Load all handlers");
console.log(n + " checks passed");
