// Download file names from the prompt summary / first words.
import assert from "node:assert/strict";
import fs from "node:fs";
import * as K from "../comfy-core.js";

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; console.log("PASS " + m); };
const eq = (a, b, m) => { assert.equal(a, b, m + " (got " + JSON.stringify(a) + ")"); n++; console.log("PASS " + m + " -> " + a); };
const nm = (o) => K.promptDownloadName(o);

eq(nm({ prompt: "red fox in the snow", originalName: "ComfyUI_00042_.png" }), "red-fox-in-the-snow.png", "normal prompt, extension preserved");
eq(nm({ prompt: "Red Fox in the Snow", originalName: "x.JPG" }), "red-fox-in-the-snow.jpg", "lowercase hyphenated, .JPG kept as jpg");
{
  const long = "a very long prompt describing an anthropomorphic vaporeon swimming through a glowing underwater cave at night with bioluminescent jellyfish";
  const r = nm({ prompt: long, originalName: "a.webp" });
  const stem = r.replace(/\.webp$/, "");
  ok(r.endsWith(".webp") && stem.length <= 56, "long prompt capped at ~56 chars, extension kept: " + r);
  ok(long.toLowerCase().replace(/[^a-z0-9]+/g, "-").startsWith(stem + "-"), "cap falls on a word boundary");
  const one = nm({ prompt: "supercalifragilistic" + "x".repeat(80), originalName: "a.png" });
  ok(one.length <= 61 && one.endsWith(".png"), "single huge word is cut to the cap");
}
eq(nm({ prompt: "masterpiece, best quality, highres, score_9, score_8_up, absurdres, 1girl, red fox in snow", originalName: "c.png" }), "1girl-red-fox-in-snow.png", "leading quality/score boilerplate skipped");
eq(nm({ prompt: "a (red fox:1.3) in ((glowing eyes)) snow, <lora:detail:0.8> [soft light:0.7] <lyco:x:1> <ti:emb> BREAK night", originalName: "c.png" }), "a-red-fox-in-glowing-eyes-snow-soft-light-night.png", "LoRA/embedding tags stripped, weights unwrapped, BREAK removed");
eq(nm({ prompt: "masterpiece, best quality, score_9", originalName: "c.png" }), "masterpiece-best-quality-score-9.png", "prompt of only boilerplate still gives a filename");
eq(nm({ prompt: "lofi hip hop, rainy night, warm piano", title: "Midnight Drive", originalName: "audio-1234abcd.mp3" }), "midnight-drive.mp3", "explicit song title wins over prompt");
eq(nm({ prompt: "", caption: "Anthropomorphic Vaporeon fan art", originalName: "ref_1.jpg" }), "anthropomorphic-vaporeon-fan-art.jpg", "grabbed-image caption used");
eq(nm({ prompt: "calm ocean waves", originalName: "audio-1234abcd.flac", mime: "audio/flac" }), "calm-ocean-waves.flac", "song keeps flac extension");
eq(nm({ prompt: "a fox running", originalName: "", mime: "video/mp4" }), "a-fox-running.mp4", "extension inferred from MIME when no filename");
eq(nm({ prompt: "a fox running", originalName: "", mime: "audio/wav" }), "a-fox-running.wav", "wav inferred from MIME");
eq(nm({ prompt: "", originalName: "upscaled_00007_.png" }), "upscaled_00007_.png", "promptless item falls back to original filename");
eq(nm({ prompt: "   ", originalName: "image-12ab34cd.png" }), "image-12ab34cd.png", "blank prompt falls back to original filename");
eq(nm({ prompt: "🦊✨???", originalName: "ComfyUI_1_.png" }), "ComfyUI_1_.png", "prompt with nothing usable falls back to original filename");
eq(nm({ prompt: 'what? a: fox * "quoted" <x> | y / z \\ q', originalName: "c.png" }), "what-a-fox-quoted-x-y-z-q.png", "Windows-illegal characters removed");
eq(nm({ prompt: "fox\u0001\u0002 in snow", originalName: "c.png" }), "fox-in-snow.png", "control characters removed");
eq(nm({ prompt: "🦊 cute fox ✨", originalName: "c.png" }), "cute-fox.png", "emoji removed");
eq(nm({ prompt: "Café crème, naïve fox", originalName: "c.png" }), "café-crème-naïve-fox.png", "Unicode letters kept");
eq(nm({ prompt: "CON", originalName: "c.png" }), "con-file.png", "Windows reserved name CON avoided");
eq(nm({ prompt: "nul", originalName: "c.mp4" }), "nul-file.mp4", "Windows reserved name NUL avoided");
eq(nm({ prompt: "com1", originalName: "c.png" }), "com1-file.png", "Windows reserved name COM1 avoided");
eq(nm({ prompt: "...fox...", originalName: "c.png" }), "fox.png", "no leading/trailing dots or hyphens");
eq(nm({ prompt: "fox in snow", originalName: "c.png", index: 0, count: 4 }), "fox-in-snow.png", "first of a multi-image generation unsuffixed");
eq(nm({ prompt: "fox in snow", originalName: "c.png", index: 1, count: 4 }), "fox-in-snow-2.png", "second of a multi-image generation gets -2");
eq(nm({ prompt: "fox in snow", originalName: "c.png", index: 3, count: 4 }), "fox-in-snow-4.png", "fourth of a multi-image generation gets -4");
{
  const used = new Set();
  const got = [0, 1, 2].map(() => K.uniqueDownloadName("fox-in-snow.png", used));
  eq(got.join(","), "fox-in-snow.png,fox-in-snow-2.png,fox-in-snow-3.png", "bulk ZIP dedupes repeated prompts");
  eq(K.uniqueDownloadName("fox-in-snow-2.png", used), "fox-in-snow-2-2.png", "dedupe avoids colliding with an existing -2 name");
  eq(K.uniqueDownloadName("FOX-IN-SNOW.png", used), "FOX-IN-SNOW-4.png", "dedupe is case-insensitive (Windows/macOS)");
}

const comfy = fs.readFileSync(new URL("../comfy.js", import.meta.url), "utf8");
ok(/downloadNameOf\(im, g\)/.test(comfy), "card Download (chat image/video/music cards, gallery cards) uses the prompt name");
ok(/downloadNameOf\(im, gg\)/.test(comfy), "Lightbox Download uses the prompt name");
ok(/uniqueDownloadName\(downloadNameOf\(it\.im, it\.g\), usedNames\)/.test(comfy), "Gallery bulk ZIP entries use prompt names, deduped");
ok(!/x\.download = fileNameOf\(im\)/.test(comfy), "no single download still uses the raw ComfyUI filename");
ok(/if \(!g \|\| p\.hidden\) return orig;/.test(comfy), "hidden/sealed prompts keep the existing filename (no prompt leak)");
ok(/createObjectURL\(await r\.blob\(\)\)/.test(comfy), "downloads use blob: URLs, so the a.download name wins over any Content-Disposition");
console.log(n + " checks passed");
