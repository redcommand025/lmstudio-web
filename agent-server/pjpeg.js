// Pure-JS Progressive JPEG (SOF2, 0xFF 0xC2) encoder for lmstudio-web helper.
// Uses standard ITU-T T.81 Annex K quantization & Huffman tables and spectral-selection scans (Ah=0, Al=0)
// so browsers render blurry -> medium -> sharp progressively as bytes arrive over slow (600 kbps) links.

const ZigZag = new Uint8Array([
   0, 1, 5, 6,14,15,27,28,
   2, 4, 7,13,16,26,29,42,
   3, 8,12,17,25,30,41,43,
   9,11,18,24,31,40,44,53,
  10,19,23,32,39,45,52,54,
  20,22,33,38,46,51,55,60,
  21,34,37,47,50,56,59,61,
  35,36,48,49,57,58,62,63,
]);

const stdYQT = [
  16,11,10,16,24,40,51,61,
  12,12,14,19,26,58,60,55,
  14,13,16,24,40,57,69,56,
  14,17,22,29,51,87,80,62,
  18,22,37,56,68,109,103,77,
  24,35,55,64,81,104,113,92,
  49,64,78,87,103,121,120,101,
  72,92,95,98,112,100,103,99,
];
const stdUVQT = [
  17,18,24,47,99,99,99,99,
  18,21,26,66,99,99,99,99,
  24,26,56,99,99,99,99,99,
  47,66,99,99,99,99,99,99,
  99,99,99,99,99,99,99,99,
  99,99,99,99,99,99,99,99,
  99,99,99,99,99,99,99,99,
  99,99,99,99,99,99,99,99,
];

const aasf = [
  1.0, 1.387039845, 1.306562965, 1.175875602,
  1.0, 0.785694958, 0.541196100, 0.275899379,
];

const stdDcLumNr = [0, 0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const stdDcLumVal = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const stdAcLumNr = [0, 0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d];
const stdAcLumVal = [
  0x01,0x02,0x03,0x00,0x04,0x11,0x05,0x12,0x21,0x31,0x41,0x06,0x13,0x51,0x61,0x07,
  0x22,0x71,0x14,0x32,0x81,0x91,0xa1,0x08,0x23,0x42,0xb1,0xc1,0x15,0x52,0xd1,0xf0,
  0x24,0x33,0x62,0x72,0x82,0x09,0x0a,0x16,0x17,0x18,0x19,0x1a,0x25,0x26,0x27,0x28,
  0x29,0x2a,0x34,0x35,0x36,0x37,0x38,0x39,0x3a,0x43,0x44,0x45,0x46,0x47,0x48,0x49,
  0x4a,0x53,0x54,0x55,0x56,0x57,0x58,0x59,0x5a,0x63,0x64,0x65,0x66,0x67,0x68,0x69,
  0x6a,0x73,0x74,0x75,0x76,0x77,0x78,0x79,0x7a,0x83,0x84,0x85,0x86,0x87,0x88,0x89,
  0x8a,0x92,0x93,0x94,0x95,0x96,0x97,0x98,0x99,0x9a,0xa2,0xa3,0xa4,0xa5,0xa6,0xa7,
  0xa8,0xa9,0xaa,0xb2,0xb3,0xb4,0xb5,0xb6,0xb7,0xb8,0xb9,0xba,0xc2,0xc3,0xc4,0xc5,
  0xc6,0xc7,0xc8,0xc9,0xca,0xd2,0xd3,0xd4,0xd5,0xd6,0xd7,0xd8,0xd9,0xda,0xe1,0xe2,
  0xe3,0xe4,0xe5,0xe6,0xe7,0xe8,0xe9,0xea,0xf1,0xf2,0xf3,0xf4,0xf5,0xf6,0xf7,0xf8,
  0xf9,0xfa,
];
const stdDcChrNr = [0, 0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
const stdDcChrVal = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const stdAcChrNr = [0, 0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77];
const stdAcChrVal = [
  0x00,0x01,0x02,0x03,0x11,0x04,0x05,0x21,0x31,0x06,0x12,0x41,0x51,0x07,0x61,0x71,
  0x13,0x22,0x32,0x81,0x08,0x14,0x42,0x91,0xa1,0xb1,0xc1,0x09,0x23,0x33,0x52,0xf0,
  0x15,0x62,0x72,0xd1,0x0a,0x16,0x24,0x34,0xe1,0x25,0xf1,0x17,0x18,0x19,0x1a,0x26,
  0x27,0x28,0x29,0x2a,0x35,0x36,0x37,0x38,0x39,0x3a,0x43,0x44,0x45,0x46,0x47,0x48,
  0x49,0x4a,0x53,0x54,0x55,0x56,0x57,0x58,0x59,0x5a,0x63,0x64,0x65,0x66,0x67,0x68,
  0x69,0x6a,0x73,0x74,0x75,0x76,0x77,0x78,0x79,0x7a,0x82,0x83,0x84,0x85,0x86,0x87,
  0x88,0x89,0x8a,0x92,0x93,0x94,0x95,0x96,0x97,0x98,0x99,0x9a,0xa2,0xa3,0xa4,0xa5,
  0xa6,0xa7,0xa8,0xa9,0xaa,0xb2,0xb3,0xb4,0xb5,0xb6,0xb7,0xb8,0xb9,0xba,0xc2,0xc3,
  0xc4,0xc5,0xc6,0xc7,0xc8,0xc9,0xca,0xd2,0xd3,0xd4,0xd5,0xd6,0xd7,0xd8,0xd9,0xda,
  0xe2,0xe3,0xe4,0xe5,0xe6,0xe7,0xe8,0xe9,0xea,0xf2,0xf3,0xf4,0xf5,0xf6,0xf7,0xf8,
  0xf9,0xfa,
];

function computeHuffmanTbl(nrcodes, values) {
  const ht = new Array(256);
  let code = 0, pos = 0;
  for (let k = 1; k <= 16; k++) {
    for (let j = 1; j <= nrcodes[k]; j++) {
      ht[values[pos++]] = [code, k];
      code++;
    }
    code <<= 1;
  }
  return ht;
}

const YDC_HT = computeHuffmanTbl(stdDcLumNr, stdDcLumVal);
const UVDC_HT = computeHuffmanTbl(stdDcChrNr, stdDcChrVal);
const YAC_HT = computeHuffmanTbl(stdAcLumNr, stdAcLumVal);
const UVAC_HT = computeHuffmanTbl(stdAcChrNr, stdAcChrVal);

// Category & bitcode lookup for signed 15-bit ints (-32767..32767)
const category = new Uint8Array(65535);
const bitcode = new Uint16Array(65535);
const bitlen = new Uint8Array(65535);
(() => {
  let nrlower = 1, nrupper = 2;
  for (let cat = 1; cat <= 15; cat++) {
    for (let nr = nrlower; nr < nrupper; nr++) {
      category[32767 + nr] = cat;
      bitcode[32767 + nr] = nr;
      bitlen[32767 + nr] = cat;
    }
    for (let nr = -(nrupper - 1); nr <= -nrlower; nr++) {
      category[32767 + nr] = cat;
      bitcode[32767 + nr] = nrupper - 1 + nr;
      bitlen[32767 + nr] = cat;
    }
    nrlower <<= 1;
    nrupper <<= 1;
  }
})();

// Precomputed RGB -> YCbCr tables (same as jpeg-js)
const RGB_YCC = new Int32Array(256 * 8);
(() => {
  for (let i = 0; i < 256; i++) {
    RGB_YCC[i] = 19595 * i;
    RGB_YCC[i + 256] = 38470 * i;
    RGB_YCC[i + 512] = 7471 * i + 0x8000;
    RGB_YCC[i + 768] = -11059 * i;
    RGB_YCC[i + 1024] = -21709 * i;
    RGB_YCC[i + 1280] = 32768 * i + 0x807fff;
    RGB_YCC[i + 1536] = -27439 * i;
    RGB_YCC[i + 1792] = -5329 * i;
  }
})();

function initQuantTables(quality) {
  const q = Math.max(1, Math.min(100, Math.round(quality || 70)));
  const sf = q < 50 ? Math.floor(5000 / q) : Math.floor(200 - q * 2);
  const YTable = new Uint8Array(64);
  const UVTable = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    let t = Math.floor((stdYQT[i] * sf + 50) / 100);
    YTable[ZigZag[i]] = t < 1 ? 1 : t > 255 ? 255 : t;
    t = Math.floor((stdUVQT[i] * sf + 50) / 100);
    UVTable[ZigZag[i]] = t < 1 ? 1 : t > 255 ? 255 : t;
  }
  const fdtblY = new Float64Array(64);
  const fdtblUV = new Float64Array(64);
  let i = 0;
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      fdtblY[i] = 1.0 / (YTable[ZigZag[i]] * aasf[row] * aasf[col] * 8.0);
      fdtblUV[i] = 1.0 / (UVTable[ZigZag[i]] * aasf[row] * aasf[col] * 8.0);
      i++;
    }
  }
  return { YTable, UVTable, fdtblY, fdtblUV };
}

function fDCTQuant(data, fdtbl, out, outOff) {
  let d0, d1, d2, d3, d4, d5, d6, d7;
  let t0, t1, t2, t3, t4, t5, t6, t7, t10, t11, t12, t13, z1, z2, z3, z4, z5, z11, z13;
  let off = 0;
  for (let i = 7; i >= 0; --i) {
    d0 = data[off]; d1 = data[off + 1]; d2 = data[off + 2]; d3 = data[off + 3];
    d4 = data[off + 4]; d5 = data[off + 5]; d6 = data[off + 6]; d7 = data[off + 7];
    t0 = d0 + d7; t7 = d0 - d7; t1 = d1 + d6; t6 = d1 - d6;
    t2 = d2 + d5; t5 = d2 - d5; t3 = d3 + d4; t4 = d3 - d4;
    t10 = t0 + t3; t13 = t0 - t3; t11 = t1 + t2; t12 = t1 - t2;
    data[off] = t10 + t11; data[off + 4] = t10 - t11;
    z1 = (t12 + t13) * 0.707106781;
    data[off + 2] = t13 + z1; data[off + 6] = t13 - z1;
    t10 = t4 + t5; t11 = t5 + t6; t12 = t6 + t7;
    z5 = (t10 - t12) * 0.382683433;
    z2 = 0.541196100 * t10 + z5; z4 = 1.306562965 * t12 + z5; z3 = t11 * 0.707106781;
    z11 = t7 + z3; z13 = t7 - z3;
    data[off + 5] = z13 + z2; data[off + 3] = z13 - z2;
    data[off + 1] = z11 + z4; data[off + 7] = z11 - z4;
    off += 8;
  }
  off = 0;
  for (let i = 7; i >= 0; --i) {
    d0 = data[off]; d1 = data[off + 8]; d2 = data[off + 16]; d3 = data[off + 24];
    d4 = data[off + 32]; d5 = data[off + 40]; d6 = data[off + 48]; d7 = data[off + 56];
    t0 = d0 + d7; t7 = d0 - d7; t1 = d1 + d6; t6 = d1 - d6;
    t2 = d2 + d5; t5 = d2 - d5; t3 = d3 + d4; t4 = d3 - d4;
    t10 = t0 + t3; t13 = t0 - t3; t11 = t1 + t2; t12 = t1 - t2;
    data[off] = t10 + t11; data[off + 32] = t10 - t11;
    z1 = (t12 + t13) * 0.707106781;
    data[off + 16] = t13 + z1; data[off + 48] = t13 - z1;
    t10 = t4 + t5; t11 = t5 + t6; t12 = t6 + t7;
    z5 = (t10 - t12) * 0.382683433;
    z2 = 0.541196100 * t10 + z5; z4 = 1.306562965 * t12 + z5; z3 = t11 * 0.707106781;
    z11 = t7 + z3; z13 = t7 - z3;
    data[off + 40] = z13 + z2; data[off + 24] = z13 - z2;
    data[off + 8] = z11 + z4; data[off + 56] = z11 - z4;
    off++;
  }
  for (let i = 0; i < 64; i++) {
    const f = data[i] * fdtbl[i];
    out[outOff + ZigZag[i]] = f > 0 ? Math.floor(f + 0.5) : Math.ceil(f - 0.5);
  }
}

export function encodeProgressiveJpeg(image, quality = 70) {
  const { width, height, data } = image;
  const { YTable, UVTable, fdtblY, fdtblUV } = initQuantTables(quality);

  const bx = Math.ceil(width / 8), by = Math.ceil(height / 8);
  const nBlocks = bx * by;
  const yBlocks = new Int16Array(nBlocks * 64);
  const uBlocks = new Int16Array(nBlocks * 64);
  const vBlocks = new Int16Array(nBlocks * 64);

  const YDU = new Float64Array(64), UDU = new Float64Array(64), VDU = new Float64Array(64);
  const maxX = width - 1, maxY = height - 1;
  let bi = 0;
  for (let my = 0; my < height; my += 8) {
    for (let mx = 0; mx < width; mx += 8) {
      let p = 0;
      for (let r = 0; r < 8; r++) {
        const sy = my + r > maxY ? maxY : my + r;
        const rowOff = sy * width * 4;
        for (let c = 0; c < 8; c++) {
          const sx = mx + c > maxX ? maxX : mx + c;
          const idx = rowOff + sx * 4;
          const R = data[idx], G = data[idx + 1], B = data[idx + 2];
          YDU[p] = ((RGB_YCC[R] + RGB_YCC[G + 256] + RGB_YCC[B + 512]) >> 16) - 128;
          UDU[p] = ((RGB_YCC[R + 768] + RGB_YCC[G + 1024] + RGB_YCC[B + 1280]) >> 16) - 128;
          VDU[p] = ((RGB_YCC[R + 1280] + RGB_YCC[G + 1536] + RGB_YCC[B + 1792]) >> 16) - 128;
          p++;
        }
      }
      const off = bi * 64;
      fDCTQuant(YDU, fdtblY, yBlocks, off);
      fDCTQuant(UDU, fdtblUV, uBlocks, off);
      fDCTQuant(VDU, fdtblUV, vBlocks, off);
      bi++;
    }
  }

  // Output byte writer
  const out = [];
  let bytenew = 0, bytepos = 7;
  const writeByte = (v) => out.push(v & 0xff);
  const writeWord = (v) => { out.push((v >> 8) & 0xff, v & 0xff); };
  const writeBits = (val, len) => {
    let posval = len - 1;
    while (posval >= 0) {
      if (val & (1 << posval)) bytenew |= (1 << bytepos);
      posval--;
      bytepos--;
      if (bytepos < 0) {
        out.push(bytenew);
        if (bytenew === 0xff) out.push(0x00);
        bytepos = 7;
        bytenew = 0;
      }
    }
  };
  const writeHT = (pair) => writeBits(pair[0], pair[1]);
  const flushBits = () => {
    if (bytepos < 7) writeBits((1 << (bytepos + 1)) - 1, bytepos + 1);
    bytenew = 0;
    bytepos = 7;
  };

  // SOI
  writeWord(0xffd8);
  // APP0 (JFIF 1.1)
  writeWord(0xffe0); writeWord(16);
  writeByte(0x4a); writeByte(0x46); writeByte(0x49); writeByte(0x46); writeByte(0x00);
  writeByte(1); writeByte(1); writeByte(0); writeWord(1); writeWord(1); writeByte(0); writeByte(0);
  // DQT (Y + UV)
  writeWord(0xffdb); writeWord(132);
  writeByte(0); for (let i = 0; i < 64; i++) writeByte(YTable[i]);
  writeByte(1); for (let i = 0; i < 64; i++) writeByte(UVTable[i]);
  // SOF2 (Progressive DCT, 0xFF 0xC2)
  writeWord(0xffc2); writeWord(17);
  writeByte(8); writeWord(height); writeWord(width); writeByte(3);
  writeByte(1); writeByte(0x11); writeByte(0);
  writeByte(2); writeByte(0x11); writeByte(1);
  writeByte(3); writeByte(0x11); writeByte(1);
  // DHT (DC0, AC0, DC1, AC1)
  writeWord(0xffc4); writeWord(0x01a2);
  writeByte(0x00); for (let i = 1; i <= 16; i++) writeByte(stdDcLumNr[i]); for (const v of stdDcLumVal) writeByte(v);
  writeByte(0x10); for (let i = 1; i <= 16; i++) writeByte(stdAcLumNr[i]); for (const v of stdAcLumVal) writeByte(v);
  writeByte(0x01); for (let i = 1; i <= 16; i++) writeByte(stdDcChrNr[i]); for (const v of stdDcChrVal) writeByte(v);
  writeByte(0x11); for (let i = 1; i <= 16; i++) writeByte(stdAcChrNr[i]); for (const v of stdAcChrVal) writeByte(v);

  const writeSOS = (comps, ss, se) => {
    writeWord(0xffda);
    writeWord(6 + comps.length * 2);
    writeByte(comps.length);
    for (const [id, ht] of comps) { writeByte(id); writeByte(ht); }
    writeByte(ss); writeByte(se); writeByte(0); // Ah=0, Al=0
    bytenew = 0; bytepos = 7;
  };

  // Scan 1: DC only (interleaved Y, Cb, Cr) -> Ss=0, Se=0
  writeSOS([[1, 0x00], [2, 0x11], [3, 0x11]], 0, 0);
  let dcY = 0, dcU = 0, dcV = 0;
  for (let b = 0; b < nBlocks; b++) {
    const off = b * 64;
    for (let c = 0; c < 3; c++) {
      const val = c === 0 ? yBlocks[off] : c === 1 ? uBlocks[off] : vBlocks[off];
      const diff = c === 0 ? val - dcY : c === 1 ? val - dcU : val - dcV;
      if (c === 0) dcY = val; else if (c === 1) dcU = val; else dcV = val;
      const ht = c === 0 ? YDC_HT : UVDC_HT;
      if (diff === 0) writeHT(ht[0]);
      else {
        const pos = 32767 + diff;
        writeHT(ht[category[pos]]);
        writeBits(bitcode[pos], bitlen[pos]);
      }
    }
  }
  flushBits();

  // Helper for spectral-selection AC scan of a single component (Ah=0, Al=0) with EOBn run compression
  const writeAcScan = (compId, htSel, blocks, ht, ss, se) => {
    writeSOS([[compId, htSel]], ss, se);
    const ZRL = ht[0xf0];
    let eobRun = 0;
    const flushEob = () => {
      while (eobRun > 0) { writeHT(ht[0x00]); eobRun--; }
    };
    for (let b = 0; b < nBlocks; b++) {
      const off = b * 64;
      let end = se;
      while (end >= ss && blocks[off + end] === 0) end--;
      if (end < ss) {
        eobRun++;
        if (eobRun === 0x7fff) flushEob();
        continue;
      }
      flushEob();
      let i = ss;
      while (i <= end) {
        let zeros = 0;
        while (i <= end && blocks[off + i] === 0) { zeros++; i++; }
        while (zeros >= 16) { writeHT(ZRL); zeros -= 16; }
        const pos = 32767 + blocks[off + i];
        writeHT(ht[(zeros << 4) + category[pos]]);
        writeBits(bitcode[pos], bitlen[pos]);
        i++;
      }
      if (end < se) {
        eobRun++;
        if (eobRun === 0x7fff) flushEob();
      }
    }
    flushEob();
    flushBits();
  };

  // Scan 2: Y low-frequency AC (Ss=1..5)
  writeAcScan(1, 0x00, yBlocks, YAC_HT, 1, 5);
  // Scan 3: Cb AC (Ss=1..63)
  writeAcScan(2, 0x11, uBlocks, UVAC_HT, 1, 63);
  // Scan 4: Cr AC (Ss=1..63)
  writeAcScan(3, 0x11, vBlocks, UVAC_HT, 1, 63);
  // Scan 5: Y high-frequency AC (Ss=6..63)
  writeAcScan(1, 0x00, yBlocks, YAC_HT, 6, 63);

  // EOI
  writeWord(0xffd9);
  return Buffer.from(out);
}
