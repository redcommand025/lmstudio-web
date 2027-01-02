import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import * as RP from "../roleplay-core.js";

test("v2.13.0 normalizeEmotionKey maps SillyTavern sprite filenames to canonical emotions", () => {
  assert.equal(RP.normalizeEmotionKey("joy.png"), "joy");
  assert.equal(RP.normalizeEmotionKey("sprites/happy_01.webp"), "joy");
  assert.equal(RP.normalizeEmotionKey("angry.jpg"), "anger");
  assert.equal(RP.normalizeEmotionKey("blushing.png"), "embarrassment");
  assert.equal(RP.normalizeEmotionKey("in_love.png"), "love");
  assert.equal(RP.normalizeEmotionKey("scared.png"), "fear");
  assert.equal(RP.normalizeEmotionKey("surprised.png"), "surprise");
  assert.equal(RP.normalizeEmotionKey("neutral.png"), "neutral");
  assert.equal(RP.normalizeEmotionKey("random_file.png"), "");
});

test("v2.13.0 mapMoodToExpression maps inner-state moods to closest available sprite", () => {
  const core = ["neutral", "joy", "sadness", "anger", "surprise", "fear", "love"];
  assert.equal(RP.mapMoodToExpression("warm, cheerful and playful", core), "joy");
  assert.equal(RP.mapMoodToExpression("furious and glaring", core), "anger");
  assert.equal(RP.mapMoodToExpression("nervous and hesitant", core), "fear"); // fallback from nervousness -> fear
  assert.equal(RP.mapMoodToExpression("deeply affectionate and tender", core), "love");
  assert.equal(RP.mapMoodToExpression("heartbroken", core), "sadness");
  assert.equal(RP.mapMoodToExpression("completely unknown mood", core), "neutral");
  assert.equal(RP.mapMoodToExpression("happy", []), null);
});

test("v2.13.0 resolveCharacterExpression picks mood sprite and detects encrypted entries", () => {
  const ch = {
    id: "m1",
    name: "Mara",
    card_meta: {
      expressions: {
        neutral: "data:image/jpeg;base64,AAA",
        joy: { enc: 1, iv: "iv123", ct: "ct456" },
      },
    },
  };
  const st = RP.normalizeStoryState({ spaces: { m1: { inner: { mood: "cheerful and warm" } } } });
  const res = RP.resolveCharacterExpression(ch, st);
  assert.equal(res.emotion, "joy");
  assert.equal(res.isEncrypted, true);

  const resNeutral = RP.resolveCharacterExpression(ch, RP.normalizeStoryState({ spaces: { m1: { inner: { mood: "calm" } } } }));
  assert.equal(resNeutral.emotion, "neutral");
  assert.equal(resNeutral.isEncrypted, false);
});

test("v2.13.0 parseZipDirectory extracts stored and deflated sprite entries from a ZIP buffer", () => {
  // Build a minimal valid ZIP with 2 entries: joy.png (stored) and anger.png (deflated)
  const files = [
    { name: "sprites/joy.png", data: Buffer.from("PNG_JOY"), method: 0 },
    { name: "sprites/anger.png", data: Buffer.from("PNG_ANGER_CONTENT_123456"), method: 8 },
  ];
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, "utf8");
    const comp = f.method === 8 ? zlib.deflateRawSync(f.data) : f.data;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(f.method, 8);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(f.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(f.method, 10);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(f.data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  const zipBuf = Buffer.concat([...locals, cdBuf, eocd]);

  const parsed = RP.parseZipDirectory(zipBuf);
  assert.equal(parsed.length, 2);
  assert.equal(RP.normalizeEmotionKey(parsed[0].name), "joy");
  assert.equal(Buffer.from(parsed[0].compData).toString(), "PNG_JOY");
  assert.equal(RP.normalizeEmotionKey(parsed[1].name), "anger");
  assert.equal(zlib.inflateRawSync(parsed[1].compData).toString(), "PNG_ANGER_CONTENT_123456");
});
