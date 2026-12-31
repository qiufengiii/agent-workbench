import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  cropQrFromPngBuffer,
  decodePngBuffer,
  detectQrInPngBuffer,
  encodePngBuffer,
  inspectImageFileForQr,
  isQrResourceHint,
} from "../src/qr-detector.mjs";

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function buildCustomPng(width, height, { colorType = 2, bitDepth = 8, filter = 0, palette = null, trns = null, pixelFn }) {
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const rowBytes = Math.ceil((width * ch * bitDepth) / 8);
  const bpp = Math.max(1, Math.ceil((ch * bitDepth) / 8));
  const unfiltered = Buffer.alloc(rowBytes * height);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const vals = pixelFn(x, y);
      if (bitDepth === 16) {
        const off = y * rowBytes + x * ch * 2;
        for (let i = 0; i < ch; i++) unfiltered.writeUInt16BE(vals[i], off + i * 2);
      } else {
        const off = y * rowBytes + x * ch;
        for (let i = 0; i < ch; i++) unfiltered[off + i] = vals[i];
      }
    }
  }

  const raw = Buffer.alloc((rowBytes + 1) * height);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
  };
  for (let y = 0; y < height; y++) {
    const dst = y * (rowBytes + 1);
    raw[dst] = filter;
    for (let x = 0; x < rowBytes; x++) {
      const cur = unfiltered[y * rowBytes + x];
      const left = x >= bpp ? unfiltered[y * rowBytes + x - bpp] : 0;
      const up = y > 0 ? unfiltered[(y - 1) * rowBytes + x] : 0;
      const ul = y > 0 && x >= bpp ? unfiltered[(y - 1) * rowBytes + x - bpp] : 0;
      if (filter === 0) raw[dst + 1 + x] = cur;
      else if (filter === 1) raw[dst + 1 + x] = (cur - left) & 255;
      else if (filter === 2) raw[dst + 1 + x] = (cur - up) & 255;
      else if (filter === 3) raw[dst + 1 + x] = (cur - ((left + up) >> 1)) & 255;
      else if (filter === 4) raw[dst + 1 + x] = (cur - paeth(left, up, ul)) & 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  const parts = [PNG_SIG, chunk("IHDR", ihdr)];
  if (palette) parts.push(chunk("PLTE", Buffer.from(palette)));
  if (trns) parts.push(chunk("tRNS", Buffer.from(trns)));
  parts.push(chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

/** Generate a realistic QR matrix (version 1=21x21 or version 2=25x25) with genuine finder & timing patterns. */
export function makeQrMatrix(version = 2, seed = 42) {
  const n = 17 + version * 4;
  const m = Array.from({ length: n }, () => new Uint8Array(n));
  const reserved = Array.from({ length: n }, () => new Uint8Array(n));
  const drawFinder = (ox, oy) => {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const x = ox + dx, y = oy + dy;
        if (x < 0 || x >= n || y < 0 || y >= n) continue;
        const inBox = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6;
        const dark = inBox && (dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4));
        m[y][x] = dark ? 1 : 0;
        reserved[y][x] = 1;
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(n - 7, 0);
  drawFinder(0, n - 7);
  for (let i = 8; i < n - 8; i++) {
    m[6][i] = i % 2 === 0 ? 1 : 0; reserved[6][i] = 1;
    m[i][6] = i % 2 === 0 ? 1 : 0; reserved[i][6] = 1;
  }
  if (version >= 2) {
    const ax = n - 7, ay = n - 7;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      m[ay + dy][ax + dx] = Math.abs(dx) === 2 || Math.abs(dy) === 2 || (dx === 0 && dy === 0) ? 1 : 0;
      reserved[ay + dy][ax + dx] = 1;
    }
  }
  let s = seed >>> 0;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (reserved[y][x]) continue;
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      m[y][x] = (s >>> 31) & 1;
    }
  }
  return m;
}

function renderQrPng(matrix, { scale = 6, quiet = 4, transparentBg = false, inverted = false, colorType = null, filter = 0, bitDepth = 8 } = {}) {
  const n = matrix.length;
  const size = (n + quiet * 2) * scale;
  const isDark = (x, y) => {
    const mx = Math.floor(x / scale) - quiet;
    const my = Math.floor(y / scale) - quiet;
    if (mx < 0 || my < 0 || mx >= n || my >= n) return false;
    return matrix[my][mx] === 1;
  };
  if (colorType !== null) {
    if (colorType === 0) {
      const hi = bitDepth === 16 ? 65535 : 255;
      return buildCustomPng(size, size, { colorType: 0, bitDepth, filter, pixelFn: (x, y) => [isDark(x, y) ? (inverted ? hi : 0) : (inverted ? 0 : hi)] });
    }
    if (colorType === 3) {
      return buildCustomPng(size, size, {
        colorType: 3, bitDepth: 8, filter,
        palette: [255, 255, 255, 17, 17, 17],
        trns: transparentBg ? [0, 255] : null,
        pixelFn: (x, y) => [isDark(x, y) ? (inverted ? 0 : 1) : (inverted ? 1 : 0)],
      });
    }
    if (colorType === 4) {
      return buildCustomPng(size, size, { colorType: 4, bitDepth, filter, pixelFn: (x, y) => {
        const d = isDark(x, y);
        const hi = bitDepth === 16 ? 65535 : 255;
        return [d ? (inverted ? hi : 0) : (inverted ? 0 : hi), transparentBg && !d ? 0 : hi];
      } });
    }
    if (colorType === 6) {
      const hi = bitDepth === 16 ? 65535 : 255;
      return buildCustomPng(size, size, { colorType: 6, bitDepth, filter, pixelFn: (x, y) => {
        const d = isDark(x, y);
        const v = d ? (inverted ? hi : 0) : (inverted ? 0 : hi);
        return [v, v, v, transparentBg && !d ? 0 : hi];
      } });
    }
    const hi = bitDepth === 16 ? 65535 : 255;
    return buildCustomPng(size, size, { colorType: 2, bitDepth, filter, pixelFn: (x, y) => {
      const v = isDark(x, y) ? (inverted ? hi : 0) : (inverted ? 0 : hi);
      return [v, v, v];
    } });
  }
  const ch = transparentBg ? 4 : 3;
  const px = new Uint8Array(size * size * ch);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = isDark(x, y);
      const off = (y * size + x) * ch;
      if (d) {
        const v = inverted ? 255 : 0;
        px[off] = v; px[off + 1] = v; px[off + 2] = v;
        if (ch === 4) px[off + 3] = 255;
      } else {
        const v = inverted ? 20 : 255;
        px[off] = v; px[off + 1] = v; px[off + 2] = v;
        if (ch === 4) px[off + 3] = transparentBg ? 0 : 255;
      }
    }
  }
  return encodePngBuffer(size, size, px, ch);
}

test("PNG decoder supports colorType 0/2/3/4/6, 8/16-bit, and all 5 filter modes", () => {
  const mat = makeQrMatrix(2, 101);
  const cases = [
    { colorType: 0, bitDepth: 8, filter: 0 },
    { colorType: 0, bitDepth: 16, filter: 1 },
    { colorType: 2, bitDepth: 8, filter: 2 },
    { colorType: 2, bitDepth: 16, filter: 3 },
    { colorType: 3, bitDepth: 8, filter: 4, transparentBg: true },
    { colorType: 4, bitDepth: 8, filter: 1, transparentBg: true },
    { colorType: 4, bitDepth: 16, filter: 4, transparentBg: true },
    { colorType: 6, bitDepth: 8, filter: 3, transparentBg: true },
    { colorType: 6, bitDepth: 16, filter: 4, transparentBg: true },
  ];
  for (const cfg of cases) {
    const buf = renderQrPng(mat, { scale: 6, quiet: 4, ...cfg });
    const det = detectQrInPngBuffer(buf);
    assert.equal(det.found, true, `expected QR detected for ${JSON.stringify(cfg)}`);
    assert.ok(det.coverageRatio > 0.35 && det.coverageRatio <= 1);
  }
});

test("detects compact QR, tight zero-quiet QR, transparent QR, and inverted QR", () => {
  const mat1 = makeQrMatrix(1, 7);
  const compact = renderQrPng(mat1, { scale: 8, quiet: 4 });
  const detCompact = detectQrInPngBuffer(compact);
  assert.equal(detCompact.found, true);
  assert.equal(detCompact.inverted, false);
  assert.ok(detCompact.confidence >= 0.7);

  const tight = renderQrPng(mat1, { scale: 6, quiet: 0 });
  const detTight = detectQrInPngBuffer(tight);
  assert.equal(detTight.found, true);

  const transparent = renderQrPng(makeQrMatrix(2, 19), { scale: 6, quiet: 3, transparentBg: true });
  const detTrans = detectQrInPngBuffer(transparent);
  assert.equal(detTrans.found, true);
  const croppedTrans = cropQrFromPngBuffer(transparent, detTrans.box, { quietZoneModules: 4, targetMinSize: 240, moduleSize: detTrans.moduleSize });
  const decCropped = decodePngBuffer(croppedTrans);
  assert.ok(decCropped.width >= 240 && decCropped.height >= 240);
  // Corner pixel must be pure white (#ffffff)
  assert.equal(decCropped.rgb[0], 255);
  assert.equal(decCropped.rgb[1], 255);
  assert.equal(decCropped.rgb[2], 255);

  const inverted = renderQrPng(makeQrMatrix(2, 23), { scale: 6, quiet: 4, inverted: true });
  const detInv = detectQrInPngBuffer(inverted);
  assert.equal(detInv.found, true);
  assert.equal(detInv.inverted, true);
  const croppedInv = cropQrFromPngBuffer(inverted, detInv.box, { quietZoneModules: 4, targetMinSize: 240, inverted: true, moduleSize: detInv.moduleSize });
  const redet = detectQrInPngBuffer(croppedInv);
  assert.equal(redet.found, true);
  assert.equal(redet.inverted, false);
});

test("detects small 160x160 QR embedded inside a 1440x900 UI screenshot", () => {
  const W = 1440, H = 900;
  const px = new Uint8Array(W * H * 3);
  // Paint realistic light/dark UI layout: dark header, light sidebar, neutral cards, faux text lines
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let r = 242, g = 244, b = 247;
      if (y < 56) { r = 28; g = 32; b = 38; }
      else if (x < 220) { r = 230; g = 233; b = 238; }
      else if (x > 300 && x < 760 && y > 120 && y < 480) {
        r = 255; g = 255; b = 255;
        if (y > 160 && y < 380 && (y % 28) < 8 && x > 330 && x < 700) { r = 70; g = 75; b = 82; }
      }
      const o = (y * W + x) * 3;
      px[o] = r; px[o + 1] = g; px[o + 2] = b;
    }
  }
  // Draw a 160x160 QR card at (980, 310) (version 2 -> 25 modules, scale=6 -> 150px, +5px padding each side)
  const mat = makeQrMatrix(2, 55);
  const scale = 6;
  const qrSize = mat.length * scale;
  const cardX = 980, cardY = 310;
  for (let y = cardY - 12; y < cardY + qrSize + 12; y++) {
    for (let x = cardX - 12; x < cardX + qrSize + 12; x++) {
      const o = (y * W + x) * 3;
      px[o] = 255; px[o + 1] = 255; px[o + 2] = 255;
    }
  }
  for (let my = 0; my < mat.length; my++) {
    for (let mx = 0; mx < mat.length; mx++) {
      if (!mat[my][mx]) continue;
      for (let sy = 0; sy < scale; sy++) {
        for (let sx = 0; sx < scale; sx++) {
          const o = ((cardY + my * scale + sy) * W + (cardX + mx * scale + sx)) * 3;
          px[o] = 10; px[o + 1] = 10; px[o + 2] = 10;
        }
      }
    }
  }
  const shot = encodePngBuffer(W, H, px, 3);
  const det = detectQrInPngBuffer(shot);
  assert.equal(det.found, true);
  assert.ok(det.coverageRatio < 0.05, `expected low coverageRatio, got ${det.coverageRatio}`);
  assert.ok(Math.abs(det.box.x - cardX) <= 10);
  assert.ok(Math.abs(det.box.y - cardY) <= 10);
  assert.ok(Math.abs(det.box.width - qrSize) <= 14);
  const cropped = cropQrFromPngBuffer(shot, det.box, { quietZoneModules: 4, targetMinSize: 240, moduleSize: det.moduleSize });
  const dec = decodePngBuffer(cropped);
  assert.ok(dec.width >= 240 && dec.height >= 240);
  assert.equal(detectQrInPngBuffer(cropped).found, true);
});

test("rejects solid, text-like stripes, regular grid, L-shaped fake finders, and corrupt buffers", () => {
  // 1. Solid white
  assert.equal(detectQrInPngBuffer(encodePngBuffer(200, 200, new Uint8Array(200 * 200 * 3).fill(255))).found, false);
  // 2. Text-like horizontal stripes
  const textPx = new Uint8Array(320 * 240 * 3).fill(255);
  for (let y = 20; y < 220; y += 16) {
    for (let x = 20; x < 300; x++) {
      if (((x * 7 + y) % 11) < 5) {
        for (let dy = 0; dy < 6; dy++) {
          const o = ((y + dy) * 320 + x) * 3;
          textPx[o] = 20; textPx[o + 1] = 20; textPx[o + 2] = 20;
        }
      }
    }
  }
  assert.equal(detectQrInPngBuffer(encodePngBuffer(320, 240, textPx)).found, false);
  // 3. Regular table grid
  const gridPx = new Uint8Array(300 * 300 * 3).fill(255);
  for (let y = 0; y < 300; y++) for (let x = 0; x < 300; x++) {
    if (x % 30 < 2 || y % 30 < 2) { const o = (y * 300 + x) * 3; gridPx[o] = 30; gridPx[o + 1] = 30; gridPx[o + 2] = 30; }
  }
  assert.equal(detectQrInPngBuffer(encodePngBuffer(300, 300, gridPx)).found, false);
  // 4. Three finder-like squares arranged in an L-shape with NO timing pattern
  const fakePx = new Uint8Array(240 * 240 * 3).fill(255);
  const drawSquare = (ox, oy) => {
    for (let dy = 0; dy < 42; dy++) for (let dx = 0; dx < 42; dx++) {
      const mx = Math.floor(dx / 6), my = Math.floor(dy / 6);
      const dark = mx === 0 || mx === 6 || my === 0 || my === 6 || (mx >= 2 && mx <= 4 && my >= 2 && my <= 4);
      if (!dark) continue;
      const o = ((oy + dy) * 240 + (ox + dx)) * 3;
      fakePx[o] = 0; fakePx[o + 1] = 0; fakePx[o + 2] = 0;
    }
  };
  drawSquare(20, 20); drawSquare(170, 20); drawSquare(20, 170);
  assert.equal(detectQrInPngBuffer(encodePngBuffer(240, 240, fakePx)).found, false);
  // 5. Corrupt buffer
  assert.equal(detectQrInPngBuffer(Buffer.from("not a png")).found, false);
});

test("inspectImageFileForQr caches by stat, skips non-PNG, and isQrResourceHint matches keywords", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qr-det-test-"));
  try {
    const qrFile = path.join(dir, "sample.png");
    fs.writeFileSync(qrFile, renderQrPng(makeQrMatrix(2, 9), { scale: 6, quiet: 4 }));
    const cache = new Map();
    const first = inspectImageFileForQr(qrFile, { cache });
    assert.equal(first.found, true);
    assert.equal(first.checked, true);
    assert.equal(cache.size, 1);
    const second = inspectImageFileForQr(qrFile, { cache });
    assert.equal(second, first);

    const jpgFile = path.join(dir, "login.jpg");
    fs.writeFileSync(jpgFile, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    const jpgDet = inspectImageFileForQr(jpgFile, { cache });
    assert.equal(jpgDet.found, false);
    assert.equal(jpgDet.checked, false);

    assert.equal(isQrResourceHint({ path: "/tmp/login_qr.png" }), true);
    assert.equal(isQrResourceHint({ path: "/tmp/qr-code-1.webp" }), true);
    assert.equal(isQrResourceHint({ title: "微信扫码登录" }), true);
    assert.equal(isQrResourceHint({ title: "0pass verification" }), true);
    assert.equal(isQrResourceHint({ subtype: "qrcode" }), true);
    assert.equal(isQrResourceHint({ meta: { hasQrCode: true } }), true);
    assert.equal(isQrResourceHint({ path: "/tmp/square_layout.png", title: "Dashboard" }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
