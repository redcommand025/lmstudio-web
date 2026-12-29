// v2.4.0 e2e: Rebuilt Chat, Agent, and Image/Video/Music feeds
// Usage: NODE_PATH=/workspace/lmweb-inputfix-scratch/node_modules SITE=http://127.0.0.1:8696/ HELPER=http://127.0.0.1:8996 node tests/e2e/chat-remake.cjs desktop|mobile
const L = require("./lib.cjs");
const fs = require("fs");
const path = require("path");
const { check, sleep, admin } = L;
const MOBILE = process.argv[2] === "mobile";
const TAG = MOBILE ? "mobile" : "desktop";
const SHOT_DIR = "/workspace/lmweb-chat-notes";
const VIEW = MOBILE ? { width: 390, height: 844 } : { width: 1366, height: 860 };

const distFromBottom = (p) => p.evaluate(() => {
  const b = document.getElementById("messages");
  return b ? Math.max(0, b.scrollHeight - b.scrollTop - b.clientHeight) : 9999;
});

(async () => {
  const br = await L.launch();
  const errs = [];
  const dialogs = [];
  const u = await L.newUser("chatremake-" + TAG);
  const uid = u.user.id;
  const p = await L.open(br, { width: VIEW.width, height: VIEW.height, mobile: MOBILE, nullLS: true, errs });
  p.on("dialog", async (d) => { dialogs.push(d.type()); await d.dismiss(); });

  try {
    // 1. Seed a 40-message Chat conversation, a 10-message Agent task, and a 30-card Image session.
    const [, [chatConv]] = await admin("POST", "/rest/v1/conversations", { user_id: uid, title: "Remake Chat 40", model: "openai/gpt-oss-20b", mode: "chat" }, { Prefer: "return=representation" });
    const baseMs = Date.now() - 1000 * 600;
    const chatMsgs = [];
    for (let i = 1; i <= 40; i++) {
      const role = i % 2 === 1 ? "user" : "assistant";
      const content = role === "user"
        ? `Message #${i}: Tell me about item ${i} in detail.`
        : `<think>Thinking step for #${i}</think>

Reply #${i}: Here is a detailed explanation for item ${i}.

- Detail A for ${i}
- Detail B for ${i}`;
      // Intentionally give messages 15..17 the EXACT same timestamp to test same-timestamp-safe pagination!
      const ts = (i >= 15 && i <= 17) ? new Date(baseMs + 15000).toISOString() : new Date(baseMs + i * 1000).toISOString();
      chatMsgs.push({ conversation_id: chatConv.id, user_id: uid, role, content, model: role === "assistant" ? "openai/gpt-oss-20b" : null, created_at: ts });
    }
    await admin("POST", "/rest/v1/messages", chatMsgs);

    const [, [imgConv]] = await admin("POST", "/rest/v1/conversations", { user_id: uid, title: "Remake Images 30", model: "comfy:image", mode: "comfy" }, { Prefer: "return=representation" });
    const gens = [];
    for (let i = 1; i <= 30; i++) {
      gens.push({
        conversation_id: imgConv.id,
        user_id: uid,
        status: "done",
        params: {
          mode: "simple",
          media: "image",
          positive: `Image prompt #${i}: a scenic mountain landscape with pine trees and snow #${i}`,
          width: 768,
          height: 512,
          steps: 20,
          seed: 1000 + i,
          ckpt: "dreamshaper.safetensors",
        },
        images: [{ filename: `mock_${i}.png`, subfolder: "", type: "output", width: 768, height: 512 }],
        created_at: new Date(baseMs + i * 1000).toISOString(),
      });
    }
    await admin("POST", "/rest/v1/comfy_generations", gens);

    await L.login(p, u);
    await p.evaluate(() => document.querySelectorAll("#storage-notice button, .toast button, #toast button").forEach((b) => b.click()));
    await sleep(150);

    // 2. Open Chat conversation -> must start at the very bottom (<= 2px) and stay there 2s later!
    if (MOBILE) { await p.click("#open-sidebar"); await sleep(300); }
    await p.evaluate(() => {
      const el = [...document.querySelectorAll(".conv")].find((x) => x.textContent.includes("Remake Chat 40"));
      el?.click();
    });
    await p.waitForSelector("#messages .conv-pane > .row");
    await sleep(400);
    const chatDist0 = await distFromBottom(p);
    check(`[${TAG}] Chat starts at bottom on open (<= 2px)`, chatDist0 <= 2, `dist=${chatDist0.toFixed(1)}px`);
    await sleep(2000);
    const chatDist2 = await distFromBottom(p);
    check(`[${TAG}] Chat still at bottom 2s later (<= 2px)`, chatDist2 <= 2, `dist=${chatDist2.toFixed(1)}px`);

    // Check recent-first 24-message initial window + older-bar
    const initCount = await p.$$eval("#messages .conv-pane > .row", (els) => els.length);
    const hasOlderBar = await p.$eval("#messages .conv-pane > .older-bar", (el) => el.textContent.trim()).catch(() => "");
    check(`[${TAG}] Chat loads 24 recent messages initially`, initCount === 24, `count=${initCount}, bar="${hasOlderBar}"`);

    // Jump-to-bottom button must be hidden at bottom
    const btnHiddenAtBottom = await p.$eval("#scroll-bottom-btn", (b) => !b.classList.contains("visible"));
    check(`[${TAG}] Jump-to-bottom button hidden at bottom`, btnHiddenAtBottom);

    // 3. Scroll up > 1 screen height -> jump-to-bottom button appears with >=40px tap target & aria-label
    await p.evaluate(() => {
      const b = document.getElementById("messages");
      b.scrollTop = Math.max(0, b.scrollTop - b.clientHeight * 1.4);
      b.dispatchEvent(new Event("scroll"));
    });
    await sleep(300);
    const btnInfo = await p.$eval("#scroll-bottom-btn", (b) => {
      const r = b.getBoundingClientRect();
      return { visible: b.classList.contains("visible"), aria: b.getAttribute("aria-label"), w: Math.round(r.width), h: Math.round(r.height) };
    });
    check(`[${TAG}] Jump-to-bottom button appears when scrolled up`, btnInfo.visible && btnInfo.aria === "Scroll to bottom" && btnInfo.w >= 40 && btnInfo.h >= 40, JSON.stringify(btnInfo));

    // Click jump-to-bottom -> returns to bottom and hides
    await p.click("#scroll-bottom-btn");
    await sleep(750);
    const distAfterJump = await distFromBottom(p);
    const btnHiddenAfterJump = await p.$eval("#scroll-bottom-btn", (b) => !b.classList.contains("visible"));
    check(`[${TAG}] Jump-to-bottom scrolls to bottom and hides`, distAfterJump <= 4 && btnHiddenAfterJump, `dist=${distAfterJump.toFixed(1)}px`);

    // 4. Scroll all the way up in Chat -> pagination loads remaining 16 messages (including same-timestamp 15..17) without dropping any!
    for (let step = 0; step < 8; step++) {
      await p.evaluate(() => {
        const b = document.getElementById("messages");
        b.scrollTop = 50;
        b.dispatchEvent(new Event("scroll"));
      });
      await sleep(350);
      const cnt = await p.$$eval("#messages .conv-pane > .row", (els) => els.length);
      if (cnt >= 40) break;
    }
    const finalChatCount = await p.$$eval("#messages .conv-pane > .row", (els) => els.length);
    const firstMsgText = await p.$eval("#messages .conv-pane > .row:first-of-type", (el) => el.textContent || "");
    check(`[${TAG}] Chat pagination loads all 40 messages down to #1 (same-timestamp safe)`, finalChatCount === 40 && firstMsgText.includes("Message #1:"), `count=${finalChatCount}`);

    // Scroll back to bottom via jump button
    if (await p.$eval("#scroll-bottom-btn", (b) => b.classList.contains("visible"))) {
      await p.click("#scroll-bottom-btn");
      await sleep(750);
    }

    // 5. Test + Attachment Menu in Chat (button >=40px, menu open/Esc/outside-click, Insert text file, send)
    const plusBox = await p.$eval("#attach-btn", (b) => {
      const r = b.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height), visible: !b.closest("#attach-wrap")?.classList.contains("hidden") };
    });
    check(`[${TAG}] + button visible with >= 40px tap target in Chat`, plusBox.visible && plusBox.w >= 40 && plusBox.h >= 40, JSON.stringify(plusBox));

    await p.click("#attach-btn");
    await sleep(150);
    const menuOpen = await p.$eval("#attach-menu", (m) => !m.classList.contains("hidden") && m.querySelectorAll(".attach-item").length === 2);
    check(`[${TAG}] + menu opens with Image from Gallery & Insert file`, menuOpen);

    // Scroll up a bit so BOTH the ↓ jump-to-bottom bubble AND the open + menu are visible in the Chat screenshot!
    await p.evaluate(() => {
      const b = document.getElementById("messages");
      b.scrollTop = Math.max(0, b.scrollHeight - b.clientHeight - Math.max(b.clientHeight * 1.2, 420));
      b.dispatchEvent(new Event("scroll"));
    });
    await sleep(250);
    await p.screenshot({ path: path.join(SHOT_DIR, `chat-${TAG}.png`) });

    // Esc closes + menu
    await p.keyboard.press("Escape");
    await sleep(100);
    const closedOnEsc = await p.$eval("#attach-menu", (m) => m.classList.contains("hidden"));
    check(`[${TAG}] + menu closes on Escape`, closedOnEsc);

    // Outside click closes + menu
    await p.click("#attach-btn");
    await sleep(100);
    await p.click("#messages");
    await sleep(100);
    const closedOnOutside = await p.$eval("#attach-menu", (m) => m.classList.contains("hidden"));
    check(`[${TAG}] + menu closes on outside click`, closedOnOutside);

    // Insert a text file via #attach-file-input -> chip appears -> send -> renders in sent message!
    const tmpFile = path.join(SHOT_DIR, `sample-${TAG}.txt`);
    fs.writeFileSync(tmpFile, "Hello from attached file!\nLine 2 of sample notes.");
    const fileInput = await p.$("#attach-file-input");
    await fileInput.uploadFile(tmpFile);
    await sleep(250);
    const chipText = await p.$eval("#chat-attach-bar .attach-chip", (el) => el.textContent || "").catch(() => "");
    check(`[${TAG}] Inserted text file shows pending chip`, chipText.includes(`sample-${TAG}.txt`), chipText);

    // Test mobile Enter inserts newline (does not send), then send via #send button (desktop: type & send)
    await p.click("#input");
    await p.type("#input", "Check this file");
    if (MOBILE) {
      await p.keyboard.press("Enter");
      await sleep(150);
      const valAfterEnter = await p.$eval("#input", (el) => el.value);
      check(`[${TAG}] Mobile Enter inserts newline instead of sending`, valAfterEnter.includes("\n"));
      await p.click("#send");
    } else {
      await p.keyboard.press("Enter");
    }
    await sleep(1500);
    const sentHasAtt = await p.evaluate((fname) => {
      const rows = [...document.querySelectorAll("#messages .conv-pane > .row.user")];
      const last = rows[rows.length - 1];
      return !!last?.querySelector(".user-att-chip") && (last.textContent || "").includes(fname);
    }, `sample-${TAG}.txt`);
    check(`[${TAG}] Sent user message renders attached file chip`, sentHasAtt);

    // Test Image from Gallery in Chat (+ menu -> Image from Gallery -> opens .cf-galpick)
    await p.click("#attach-btn");
    await sleep(120);
    await p.click('#attach-menu [data-attach="gallery"]');
    await p.waitForSelector(".cf-galpick", { timeout: 6000 });
    await sleep(400);
    const galTiles = await p.$$eval(".cf-galpick-grid button", (els) => els.length);
    check(`[${TAG}] Image from Gallery opens picker in Chat`, galTiles > 0, `tiles=${galTiles}`);
    if (galTiles > 0) {
      await p.click(".cf-galpick-grid button");
      await sleep(300);
      const galChip = await p.$eval("#chat-attach-bar .attach-chip", (el) => el.textContent || "").catch(() => "");
      check(`[${TAG}] Picked gallery image attaches as removable pending chip`, galChip.includes("Gallery"), galChip);
      await p.click("#chat-attach-bar .attach-chip-x");
      await sleep(150);
    }

    // 6. Switch to Image mode -> open 30-card Image feed -> MUST start at bottom (<= 2px) and stay there 2s later!
    await L.pickMode(p, "comfy");
    await sleep(400);
    if (MOBILE) { await p.click("#open-sidebar"); await sleep(300); }
    await p.evaluate(() => {
      const el = [...document.querySelectorAll(".conv")].find((x) => x.textContent.includes("Remake Images 30"));
      el?.click();
    });
    await p.waitForSelector("#messages .conv-pane > .cf-card");
    await sleep(600);
    const imgDist0 = await distFromBottom(p);
    check(`[${TAG}] Image feed starts at bottom on open (<= 2px)`, imgDist0 <= 2, `dist=${imgDist0.toFixed(1)}px`);
    await sleep(2000);
    const imgDist2 = await distFromBottom(p);
    check(`[${TAG}] Image feed stays at bottom 2s later after images load (<= 2px)`, imgDist2 <= 2, `dist=${imgDist2.toFixed(1)}px`);

    // Verify recent-first pagination in Image feed (24 cards initially, 6 remaining)
    const imgInitCount = await p.$$eval("#messages .conv-pane > .cf-card", (els) => els.length);
    check(`[${TAG}] Image feed loads 24 recent cards initially`, imgInitCount === 24, `count=${imgInitCount}`);

    // Verify every .cf-imgbtn has reserved aspect-ratio!
    const allHaveAR = await p.$$eval("#messages .cf-imgbtn", (els) => els.length > 0 && els.every((e) => !!e.style.aspectRatio));
    check(`[${TAG}] Every image card reserves aspect-ratio upfront`, allHaveAR);

    // 7. Scroll up in Image feed -> measure scrollTop drift (must be steady, no random jumps!)
    await p.evaluate(() => {
      const b = document.getElementById("messages");
      b.scrollTop = Math.max(400, b.scrollHeight - b.clientHeight - Math.max(b.clientHeight * 1.5, 900));
      b.dispatchEvent(new Event("scroll"));
    });
    await sleep(300);
    const midAnchorBefore = await p.evaluate(() => {
      const b = document.getElementById("messages"), top = b.getBoundingClientRect().top;
      for (const el of b.querySelectorAll(".cf-card")) {
        const r = el.getBoundingClientRect();
        if (r.bottom > top + 1) return { id: el.dataset.id, off: r.top - top, scrollTop: b.scrollTop };
      }
      return null;
    });
    await sleep(1500);
    const midAnchorAfter = await p.evaluate((id) => {
      const b = document.getElementById("messages"), top = b.getBoundingClientRect().top;
      const el = b.querySelector(`.cf-card[data-id="${id}"]`);
      return el ? { off: el.getBoundingClientRect().top - top, scrollTop: b.scrollTop } : null;
    }, midAnchorBefore.id);
    const drift = midAnchorAfter ? Math.abs(midAnchorAfter.off - midAnchorBefore.off) : 999;
    check(`[${TAG}] Image feed anchor has ~0px drift while scrolled up`, drift <= 3, `drift=${drift.toFixed(1)}px`);

    // Jump-to-bottom button must be visible in Image feed too!
    const imgBtnVisible = await p.$eval("#scroll-bottom-btn", (b) => b.classList.contains("visible"));
    check(`[${TAG}] Jump-to-bottom button visible in Image feed when scrolled up`, imgBtnVisible);

    // Capture Image feed screenshot (scrolled up, showing ↓ jump button & + button)
    await p.screenshot({ path: path.join(SHOT_DIR, `images-${TAG}.png`) });

    // Scroll to top of Image feed -> loads remaining 6 older cards (total 30) with steady scroll!
    await p.evaluate(() => {
      const b = document.getElementById("messages");
      b.scrollTop = 40;
      b.dispatchEvent(new Event("scroll"));
    });
    await sleep(1000);
    const imgTotalCount = await p.$$eval("#messages .conv-pane > .cf-card", (els) => els.length);
    check(`[${TAG}] Image feed scroll-up pagination loads all 30 cards`, imgTotalCount === 30, `count=${imgTotalCount}`);

    // Click jump-to-bottom in Image feed -> returns to bottom
    await p.click("#scroll-bottom-btn");
    await sleep(750);
    const imgDistJump = await distFromBottom(p);
    check(`[${TAG}] Image feed jump-to-bottom reaches bottom`, imgDistJump <= 4, `dist=${imgDistJump.toFixed(1)}px`);

    // 8. Verify + button is visible in Image mode and HIDDEN in Music mode
    const imgPlusVis = await p.$eval("#attach-wrap", (w) => !w.classList.contains("hidden"));
    check(`[${TAG}] + button visible in Image mode`, imgPlusVis);
    await L.pickMode(p, "music");
    await sleep(400);
    const musicPlusHidden = await p.$eval("#attach-wrap", (w) => w.classList.contains("hidden"));
    check(`[${TAG}] + button hidden in Music mode`, musicPlusHidden);

    // 9. Zero native dialogs and zero page/console errors
    check(`[${TAG}] No native alert/confirm/prompt dialogs`, dialogs.length === 0, dialogs.join(","));
    check(`[${TAG}] No uncaught page/console errors`, errs.length === 0, errs.join(" | "));
  } catch (e) { console.error('E2E ERR:', e); if (errs.length) console.error('PAGE ERRS:', errs); throw e; } finally {
    await br.close();
  }
  console.log(`
[${TAG}] done. failures=${L.fails}`);
  process.exit(L.fails ? 1 : 0);
})();
