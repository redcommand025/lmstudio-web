// v2.3.0: inline grabbed images in Chat replies.
import assert from "node:assert/strict";
import fs from "node:fs";
import * as C from "../agent-server/context-core.js";

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; console.log("PASS " + m); };
const app = fs.readFileSync(new URL("../app.js", import.meta.url), "utf8");
const css = fs.readFileSync(new URL("../styles.css", import.meta.url), "utf8");

ok(C.TOOL_DEFS.grab_image.parameters.properties.show_in_chat?.type === "boolean", "grab_image exposes optional show_in_chat");
ok(!!C.TOOL_DEFS.grab_image.parameters.properties.ref_ids, "grab_image exposes ref_ids for already-grabbed images");
const wp = C.webToolsPrompt(true);
ok(/SEE, FIND, or be GIVEN images/.test(wp) && /show_in_chat: true/.test(wp), "system prompt tells the model when to show images inline");
ok(/behind-the-scenes/.test(wp) && /References button/.test(wp), "system prompt keeps reference-only grabs in References");
ok(JSON.stringify(C.collectShownRefs([{ name: "grab_image", result: { ok: true, grabbed: [{ id: "ref_1" }] } }], "")) === "[]", "grab without show_in_chat adds nothing inline");
ok(C.collectShownRefs([{ name: "grab_image", result: { ok: true, shown: [{ id: "ref_1", label: "V", sourceDomain: "example.com", dataUrl: "data:image/png;base64,AAAA" }] } }], "").every((x) => !("dataUrl" in x)), "shown refs persist lightweight metadata only");
ok(C.refsFromMarkdown("![a](ref:ref_2)").join() === "ref_2", "markdown ref: syntax is recognized");
ok(C.collectShownRefs([], "![a](ref:ref_9)", ["ref_1"]).length === 0, "markdown ref: only resolves known refs of this chat");

ok(/class=\\?"inline-grabs|inline-grabs/.test(app) && /function paintInlineGrabs/.test(app), "app renders inline grabbed images");
ok(/inline-grab-x/.test(app) && /hiddenShown/.test(app), "each inline tile has a remove button persisted via hiddenShown");
ok(/removeInlineGrab[\s\S]{0,200}captureScroll\(\)/.test(app), "removing an inline image captures scroll position");
ok(/inline-grabs-locked/.test(app) && /Privacy Lock is locked/.test(app), "locked Privacy Lock shows a locked notice instead of images");
ok(/fetchRefBlobUrl\(convId, ref\.id, true\)/.test(app), "inline tiles load lightweight thumbnails");
ok(/stripRefMd/.test(app), "markdown ref: images are not rendered as broken <img>");
ok(/shownRefs/.test(app), "shownRefs persisted on the assistant message");
ok(/\.inline-grabs-grid/.test(css) && /max-width: 480px/.test(css), "inline grid styles exist with a narrow-mobile rule");
ok(/MSG_PAGE = 24/.test(app), "recent-first 24-message loading preserved");
console.log(n + " checks passed");
