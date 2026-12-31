/**
 * Zero-dependency pure JS PNG decoder, QR finder-pattern detector, and PNG cropper/encoder.
 * Uses only Node >= 22 built-in modules (`node:fs`, `node:path`, `node:zlib`).
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const MAX_QR_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_PNG_DIM = 8192;
const MAX_PNG_PIXELS = 24 * 1024 * 1024;
const MAX_INFLATE_BYTES = 96 * 1024 * 1024;
const DEFAULT_CACHE_MAX = 256;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export const QR_HINT_TEXT_RE =
  /(?:^|[\s._/\\-])(?:qr|qrcode|qr[-_]?code|sso[-_]?qr|scan[-_]?login|wxlogin|0pass)(?:$|[\s._/\\-])|二维码|扫码/i;

const defaultQrCache = new Map();
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.allocUnsafe(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

export function isPngBuffer(buf) { return Buffer.isBuffer(buf) && buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE); }
/** Encode raw RGB (3ch) or RGBA (4ch) bytes into a standard PNG Buffer. */
export function encodePngBuffer(width, height, pixels, channels = 3) {
  const w = Math.max(1, Math.floor(width)), h = Math.max(1, Math.floor(height)), ch = channels === 4 ? 4 : 3, stride = w * ch;
  const raw = Buffer.allocUnsafe((stride + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (stride + 1)] = 0; raw.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1); }
  const ihdr = Buffer.allocUnsafe(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = ch === 4 ? 6 : 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([PNG_SIGNATURE, pngChunk("IHDR", ihdr), pngChunk("IDAT", zlib.deflateSync(raw, { level: 6 })), pngChunk("IEND", Buffer.alloc(0))]);
}
function paeth(a, b, c) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c); }

/**
 * Pure JS PNG decoder (colorType 0/2/3/4/6, bitDepth 1/2/4/8/16, all 5 filters).
 * Transparent pixels are automatically composited onto pure white (#ffffff).
 */
export function decodePngBuffer(pngBuffer) {
  if (!isPngBuffer(pngBuffer)) return null;
  let offset = 8, width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  let palette = null, trns = null, sawIhdr = false;
  const idats = [];
  while (offset + 8 <= pngBuffer.length) {
    const length = pngBuffer.readUInt32BE(offset);
    const type = pngBuffer.toString("ascii", offset + 4, offset + 8);
    const end = offset + 8 + length;
    if (end + 4 > pngBuffer.length) break;
    const data = pngBuffer.subarray(offset + 8, end);
    offset = end + 4;
    if (type === "IHDR") {
      if (length < 13) return null;
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
      if (data[10] !== 0 || data[11] !== 0) return null;
      sawIhdr = true;
    } else if (type === "PLTE") palette = data;
    else if (type === "tRNS") trns = data;
    else if (type === "IDAT") idats.push(data);
    else if (type === "IEND") break;
  }
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!sawIhdr || !ch || width <= 0 || height <= 0 || width > MAX_PNG_DIM || height > MAX_PNG_DIM) return null;
  if (width * height > MAX_PNG_PIXELS || interlace !== 0 || !idats.length || ![1, 2, 4, 8, 16].includes(bitDepth)) return null;
  if (colorType === 3 && !palette) return null;

  const bitsPerPx = ch * bitDepth;
  const rowBytes = Math.ceil((width * bitsPerPx) / 8);
  const bpp = Math.max(1, Math.ceil(bitsPerPx / 8));
  let inf;
  try { inf = zlib.inflateSync(Buffer.concat(idats), { maxOutputLength: MAX_INFLATE_BYTES }); } catch { return null; }
  if (inf.length < (rowBytes + 1) * height) return null;

  const dec = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const f = inf[y * (rowBytes + 1)], src = y * (rowBytes + 1) + 1, dst = y * rowBytes, prev = (y - 1) * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const raw = inf[src + x], l = x >= bpp ? dec[dst + x - bpp] : 0;
      const u = y > 0 ? dec[prev + x] : 0, ul = (y > 0 && x >= bpp) ? dec[prev + x - bpp] : 0;
      if (f === 0) dec[dst + x] = raw;
      else if (f === 1) dec[dst + x] = (raw + l) & 255;
      else if (f === 2) dec[dst + x] = (raw + u) & 255;
      else if (f === 3) dec[dst + x] = (raw + ((l + u) >> 1)) & 255;
      else if (f === 4) dec[dst + x] = (raw + paeth(l, u, ul)) & 255;
      else return null;
    }
  }

  const rgb = new Uint8Array(width * height * 3);
  const gray = new Uint8Array(width * height);
  const readIdx = (rOff, x) => bitDepth === 8 ? dec[rOff + x] : (dec[rOff + Math.floor((x * bitDepth) / 8)] >> (8 - bitDepth - ((x * bitDepth) % 8))) & ((1 << bitDepth) - 1);
  const gScale = bitDepth < 8 ? Math.floor(255 / ((1 << bitDepth) - 1)) : 1;
  const trnsG = colorType === 0 && trns?.length >= 2 ? trns.readUInt16BE(0) : -1;
  const trnsRGB = colorType === 2 && trns?.length >= 6 ? [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)] : null;
  const ss = bitDepth === 16 ? 2 : 1;

  for (let y = 0; y < height; y++) {
    const rOff = y * rowBytes, rowPx = y * width;
    for (let x = 0; x < width; x++) {
      let r = 255, g = 255, b = 255, a = 255;
      if (colorType === 0) {
        if (bitDepth === 16) {
          r = g = b = dec[rOff + x * 2];
          if (trnsG === ((r << 8) | dec[rOff + x * 2 + 1])) a = 0;
        } else {
          const s = readIdx(rOff, x);
          r = g = b = s * gScale;
          if (trnsG === s) a = 0;
        }
      } else if (colorType === 2) {
        const p = rOff + x * 3 * ss;
        r = dec[p]; g = dec[p + ss]; b = dec[p + ss * 2];
        if (trnsRGB) {
          const hit = bitDepth === 16
            ? (((dec[p] << 8) | dec[p + 1]) === trnsRGB[0] && ((dec[p + 2] << 8) | dec[p + 3]) === trnsRGB[1] && ((dec[p + 4] << 8) | dec[p + 5]) === trnsRGB[2])
            : (r === trnsRGB[0] && g === trnsRGB[1] && b === trnsRGB[2]);
          if (hit) a = 0;
        }
      } else if (colorType === 3) {
        const idx = readIdx(rOff, x), pOff = idx * 3;
        if (pOff + 2 < palette.length) { r = palette[pOff]; g = palette[pOff + 1]; b = palette[pOff + 2]; }
        if (trns && idx < trns.length) a = trns[idx];
      } else if (colorType === 4) {
        const p = rOff + x * 2 * ss;
        r = g = b = dec[p]; a = dec[p + ss];
      } else {
        const p = rOff + x * 4 * ss;
        r = dec[p]; g = dec[p + ss]; b = dec[p + ss * 2]; a = dec[p + ss * 3];
      }
      if (a < 255) {
        const inv = 255 - a;
        r = (r * a + 255 * inv + 127) >> 8;
        g = (g * a + 255 * inv + 127) >> 8;
        b = (b * a + 255 * inv + 127) >> 8;
      }
      const oi = rowPx + x, ri = oi * 3;
      rgb[ri] = r; rgb[ri + 1] = g; rgb[ri + 2] = b;
      gray[oi] = (77 * r + 150 * g + 29 * b) >> 8;
    }
  }
  return { width, height, rgb, gray };
}

function otsuThreshold(gray) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, maxV = -1, threshold = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = gray.length - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const v = wB * wF * (mB - mF) * (mB - mF);
    if (v > maxV) { maxV = v; threshold = i; }
  }
  return threshold;
}

function binarizeGlobal(gray, invert = false) {
  let minV = 255, maxV = 0;
  for (let i = 0; i < gray.length; i++) { if (gray[i] < minV) minV = gray[i]; if (gray[i] > maxV) maxV = gray[i]; }
  if (maxV - minV < 25) return null;
  const th = otsuThreshold(gray), out = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) { const d = gray[i] <= th ? 1 : 0; out[i] = invert ? 1 - d : d; }
  return out;
}

function binarizeAdaptive(gray, w, h, invert = false) {
  const integ = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let rs = 0;
    const cOff = (y + 1) * (w + 1), pOff = y * (w + 1), gOff = y * w;
    for (let x = 0; x < w; x++) { rs += gray[gOff + x]; integ[cOff + x + 1] = integ[pOff + x + 1] + rs; }
  }
  const half = Math.max(10, Math.min(48, Math.floor(Math.min(w, h) / 22)));
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - half), y1 = Math.min(h - 1, y + half);
    const r0 = y0 * (w + 1), r1 = (y1 + 1) * (w + 1), gOff = y * w;
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - half), x1 = Math.min(w - 1, x + half);
      const mean = (integ[r1 + x1 + 1] - integ[r0 + x1 + 1] - integ[r1 + x0] + integ[r0 + x0]) / ((x1 - x0 + 1) * (y1 - y0 + 1));
      const d = gray[gOff + x] < mean - 6 ? 1 : 0;
      out[gOff + x] = invert ? 1 - d : d;
    }
  }
  return out;
}

function isFinderRatio(c, tolFactor = 0.52) {
  const tot = c[0] + c[1] + c[2] + c[3] + c[4];
  if (tot < 7 || c[0] <= 0 || c[1] <= 0 || c[2] <= 0 || c[3] <= 0 || c[4] <= 0) return false;
  const m = tot / 7, tol = m * tolFactor;
  return Math.abs(c[0] - m) <= tol && Math.abs(c[1] - m) <= tol && Math.abs(c[2] - 3 * m) <= 3 * tol && Math.abs(c[3] - m) <= tol && Math.abs(c[4] - m) <= tol;
}

function scanFromCenter(bin, w, h, sx, sy, dx, dy, maxC, tolFactor = 0.52) {
  const x = Math.round(sx), y = Math.round(sy);
  if (x < 0 || x >= w || y < 0 || y >= h || bin[y * w + x] !== 1) return null;
  const c = [0, 0, 0, 0, 0];
  let cx = x, cy = y;
  while (cx >= 0 && cx < w && cy >= 0 && cy < h && bin[cy * w + cx] === 1 && c[2] <= maxC * 3) { c[2]++; cx -= dx; cy -= dy; }
  while (cx >= 0 && cx < w && cy >= 0 && cy < h && bin[cy * w + cx] === 0 && c[1] <= maxC) { c[1]++; cx -= dx; cy -= dy; }
  while (cx >= 0 && cx < w && cy >= 0 && cy < h && bin[cy * w + cx] === 1 && c[0] <= maxC) { c[0]++; cx -= dx; cy -= dy; }
  const nx = cx + dx, ny = cy + dy;
  cx = x + dx; cy = y + dy;
  while (cx >= 0 && cx < w && cy >= 0 && cy < h && bin[cy * w + cx] === 1 && c[2] <= maxC * 3) { c[2]++; cx += dx; cy += dy; }
  while (cx >= 0 && cx < w && cy >= 0 && cy < h && bin[cy * w + cx] === 0 && c[3] <= maxC) { c[3]++; cx += dx; cy += dy; }
  while (cx >= 0 && cx < w && cy >= 0 && cy < h && bin[cy * w + cx] === 1 && c[4] <= maxC) { c[4]++; cx += dx; cy += dy; }
  if (!isFinderRatio(c, tolFactor)) return null;
  const tot = c[0] + c[1] + c[2] + c[3] + c[4];
  return { total: tot, mod: tot / 7, cx: nx + (c[0] + c[1] + c[2] / 2) * dx, cy: ny + (c[0] + c[1] + c[2] / 2) * dy };
}

function hasWhiteQuietSides(bin, w, h, cx, cy, mod) {
  const d = Math.max(1, Math.round(mod * 4));
  let white = 0;
  for (const [ox, oy] of [[d, 0], [-d, 0], [0, d], [0, -d]]) {
    const px = Math.round(cx + ox), py = Math.round(cy + oy);
    if (px < 0 || px >= w || py < 0 || py >= h || bin[py * w + px] === 0) white++;
  }
  return white >= 3;
}

function commitFinder(bin, w, h, sc, xEnd, y, centers) {
  if (!isFinderRatio(sc, 0.52)) return;
  const tot = sc[0] + sc[1] + sc[2] + sc[3] + sc[4];
  const estCx = xEnd - sc[4] - sc[3] - sc[2] / 2;
  const vc = scanFromCenter(bin, w, h, estCx, y, 0, 1, Math.ceil(tot * 0.45), 0.52);
  if (!vc || Math.abs(vc.total - tot) > tot * 0.4) return;
  const hc = scanFromCenter(bin, w, h, estCx, vc.cy, 1, 0, Math.ceil(tot * 0.45), 0.52);
  if (!hc || Math.abs(hc.total - vc.total) > vc.total * 0.35) return;
  const dMax = Math.ceil(tot * 0.55);
  if (!scanFromCenter(bin, w, h, hc.cx, vc.cy, 1, 1, dMax, 0.65) || !scanFromCenter(bin, w, h, hc.cx, vc.cy, 1, -1, dMax, 0.65)) return;
  const avgMod = (hc.mod + vc.mod) / 2;
  if (!hasWhiteQuietSides(bin, w, h, hc.cx, vc.cy, avgMod)) return;
  for (const c of centers) {
    if (Math.hypot(c.x - hc.cx, c.y - vc.cy) <= Math.max(6, c.mod * 3) && Math.max(c.mod, avgMod) / Math.min(c.mod, avgMod) <= 1.8) {
      const n = c.count + 1;
      c.x = (c.x * c.count + hc.cx) / n; c.y = (c.y * c.count + vc.cy) / n;
      c.mod = (c.mod * c.count + avgMod) / n; c.count = n;
      return;
    }
  }
  if (centers.length < 120) centers.push({ x: hc.cx, y: vc.cy, mod: avgMod, count: 1 });
}

function findFinderCenters(bin, w, h) {
  const stepY = h > 900 ? 2 : 1, centers = [];
  for (let y = 0; y < h; y += stepY) {
    const row = y * w, sc = [0, 0, 0, 0, 0];
    let st = 0;
    for (let x = 0; x < w; x++) {
      if (bin[row + x] === 1) { if (st === 1 || st === 3) st++; sc[st]++; }
      else if (st === 0 || st === 2 || st === 4) {
        if (st === 4) {
          commitFinder(bin, w, h, sc, x, y, centers);
          sc[0] = sc[2]; sc[1] = sc[3]; sc[2] = sc[4]; sc[3] = 1; sc[4] = 0; st = 3;
        } else { st++; sc[st]++; }
      } else sc[st]++;
    }
    if (st === 4) commitFinder(bin, w, h, sc, w, y, centers);
  }
  return centers.filter((c) => c.count >= 2).sort((a, b) => b.count - a.count).slice(0, 24);
}

function checkTiming(bin, w, h, ax, ay, ux, uy, vx, vy, legLen, mod) {
  const s = mod * 3.0, e = legLen - mod * 3.0;
  if (e <= s + mod * 4) return { ok: false, transitions: 0, expected: 0 };
  const expected = Math.round((e - s) / mod), steps = Math.max(16, Math.round(e - s));
  const bx = ax + vx * s, by = ay + vy * s;
  let prev = -1, transitions = 0;
  for (let i = 0; i <= steps; i++) {
    const d = s + ((e - s) * i) / steps;
    const px = Math.round(bx + ux * d), py = Math.round(by + uy * d);
    if (px < 0 || px >= w || py < 0 || py >= h) continue;
    const v = bin[py * w + px];
    if (prev !== -1 && v !== prev) transitions++;
    prev = v;
  }
  return { ok: expected >= 6 && transitions >= Math.max(5, Math.floor(expected * 0.52)) && transitions <= Math.ceil(expected * 1.48), transitions, expected };
}

function evalTriplet(bin, w, h, a, b, c) {
  if (Math.max(a.mod, b.mod, c.mod) / Math.min(a.mod, b.mod, c.mod) > 1.38) return null;
  const mod = (a.mod + b.mod + c.mod) / 3;
  const dAB = Math.hypot(b.x - a.x, b.y - a.y), dAC = Math.hypot(c.x - a.x, c.y - a.y), dBC = Math.hypot(c.x - b.x, c.y - b.y);
  let co = a, p1 = b, p2 = c, l1 = dAB, l2 = dAC, hyp = dBC;
  if (dAC >= dAB && dAC >= dBC) { co = b; p1 = a; p2 = c; l1 = dAB; l2 = dBC; hyp = dAC; }
  else if (dAB >= dAC && dAB >= dBC) { co = c; p1 = a; p2 = b; l1 = dAC; l2 = dBC; hyp = dAB; }
  const s1 = l1 / mod, s2 = l2 / mod;
  if (s1 < 12 || s1 > 185 || s2 < 12 || s2 > 185) return null;
  const legErr = Math.abs(l1 - l2) / Math.max(l1, l2);
  if (legErr > 0.16) return null;
  const u1x = (p1.x - co.x) / l1, u1y = (p1.y - co.y) / l1, u2x = (p2.x - co.x) / l2, u2y = (p2.y - co.y) / l2;
  const cosT = Math.abs(u1x * u2x + u1y * u2y);
  if (cosT > 0.18 || Math.abs(hyp / (((l1 + l2) / 2) * Math.SQRT2) - 1) > 0.16) return null;
  const estN = (s1 + s2) / 2 + 7;
  if (Math.abs(estN - (4 * Math.max(1, Math.min(40, Math.round((estN - 17) / 4))) + 17)) > 3.2) return null;
  const t1 = checkTiming(bin, w, h, co.x, co.y, u1x, u1y, u2x, u2y, l1, mod);
  const t2 = checkTiming(bin, w, h, co.x, co.y, u2x, u2y, u1x, u1y, l2, mod);
  if (!t1.ok || !t2.ok) return null;

  const dPt = { x: p1.x + p2.x - co.x, y: p1.y + p2.y - co.y }, pad = 3.5 * mod;
  const pts = [
    [co.x - u1x * pad - u2x * pad, co.y - u1y * pad - u2y * pad],
    [p1.x + u1x * pad - u2x * pad, p1.y + u1y * pad - u2y * pad],
    [p2.x - u1x * pad + u2x * pad, p2.y - u1y * pad + u2y * pad],
    [dPt.x + u1x * pad + u2x * pad, dPt.y + u1y * pad + u2y * pad],
  ];
  const minX = Math.max(0, Math.floor(Math.min(...pts.map((p) => p[0])))), minY = Math.max(0, Math.floor(Math.min(...pts.map((p) => p[1]))));
  const maxX = Math.min(w, Math.ceil(Math.max(...pts.map((p) => p[0])))), maxY = Math.min(h, Math.ceil(Math.max(...pts.map((p) => p[1]))));
  const bw = maxX - minX, bh = maxY - minY;
  if (bw < 21 || bh < 21) return null;

  let dark = 0, samples = 0;
  const step = Math.max(1, Math.floor(Math.min(bw, bh) / 28));
  for (let y = minY; y < maxY; y += step) for (let x = minX; x < maxX; x += step) { dark += bin[y * w + x]; samples++; }
  const dens = samples ? dark / samples : 0;
  if (dens < 0.2 || dens > 0.8) return null;

  const qz = Math.ceil(4 * mod);
  const cx0 = Math.max(0, minX - qz), cy0 = Math.max(0, minY - qz), cx1 = Math.min(w, maxX + qz), cy1 = Math.min(h, maxY + qz);
  const tAcc = 1 - (Math.abs(t1.transitions - t1.expected) / Math.max(1, t1.expected) + Math.abs(t2.transitions - t2.expected) / Math.max(1, t2.expected)) / 2;
  const confidence = Math.max(0, Math.min(1, Number((0.45 * (1 - cosT / 0.18) + 0.3 * (1 - legErr / 0.16) + 0.25 * Math.max(0, tAcc)).toFixed(3))));
  return {
    box: { x: minX, y: minY, width: bw, height: bh },
    cropBox: { x: cx0, y: cy0, width: cx1 - cx0, height: cy1 - cy0 },
    moduleSize: Number(mod.toFixed(2)), confidence, coverageRatio: Number(((bw * bh) / (w * h)).toFixed(4)),
    imageWidth: w, imageHeight: h, score: confidence * 10 + Math.min(12, (co.count + p1.count + p2.count) / 6),
  };
}

/** Detect a QR code in a PNG Buffer (supports normal, inverted, transparent, and embedded QRs). */
export function detectQrInPngBuffer(pngBuffer) {
  const empty = { found: false, box: null, cropBox: null, moduleSize: 0, confidence: 0, coverageRatio: 0, imageWidth: 0, imageHeight: 0, inverted: false };
  const dec = decodePngBuffer(pngBuffer);
  if (!dec) return empty;
  const { width, height, gray } = dec;
  const passes = [
    [binarizeGlobal(gray, false), false], [binarizeGlobal(gray, true), true],
    [binarizeAdaptive(gray, width, height, false), false], [binarizeAdaptive(gray, width, height, true), true],
  ];
  for (const [bin, inverted] of passes) {
    if (!bin) continue;
    const centers = findFinderCenters(bin, width, height);
    let best = null;
    for (let i = 0; i < centers.length - 2; i++) {
      for (let j = i + 1; j < centers.length - 1; j++) {
        for (let k = j + 1; k < centers.length; k++) {
          const hit = evalTriplet(bin, width, height, centers[i], centers[j], centers[k]);
          if (hit && (!best || hit.score > best.score)) best = hit;
        }
      }
    }
    if (best) { const { score: _s, ...rest } = best; return { found: true, ...rest, inverted }; }
  }
  return { ...empty, imageWidth: width, imageHeight: height };
}

/** Crop a QR region from PNG, composite onto pure white with quiet zone, and nearest-neighbor upscale small images. */
export function cropQrFromPngBuffer(pngBuffer, box = null, { quietZoneModules = 4, targetMinSize = 240, inverted = null, moduleSize = 0 } = {}) {
  const dec = decodePngBuffer(pngBuffer);
  if (!dec) return null;
  const { width, height, rgb } = dec;
  let useBox = box && Number(box.width) > 0 && Number(box.height) > 0 ? box : null;
  let det = null;
  if (!useBox) { det = detectQrInPngBuffer(pngBuffer); useBox = det.found ? det.box : { x: 0, y: 0, width, height }; }
  const invertColors = inverted !== null ? Boolean(inverted) : Boolean(det?.inverted);
  const bx = Math.max(0, Math.min(width - 1, Math.floor(useBox.x))), by = Math.max(0, Math.min(height - 1, Math.floor(useBox.y)));
  const bw = Math.max(1, Math.min(width - bx, Math.ceil(useBox.width))), bh = Math.max(1, Math.min(height - by, Math.ceil(useBox.height)));
  const mod = Math.max(1, Number(moduleSize || det?.moduleSize || Math.min(bw, bh) / 29));
  const qz = Math.max(8, Math.round(Math.max(0, Number(quietZoneModules ?? 4)) * mod));
  const baseW = bw + qz * 2, baseH = bh + qz * 2;
  const scale = Math.min(baseW, baseH) < targetMinSize ? Math.min(16, Math.max(1, Math.ceil(targetMinSize / Math.min(baseW, baseH)))) : 1;
  const outW = baseW * scale, outH = baseH * scale;
  const out = new Uint8Array(outW * outH * 3).fill(255);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const s = ((by + y) * width + (bx + x)) * 3;
      const r = invertColors ? 255 - rgb[s] : rgb[s], g = invertColors ? 255 - rgb[s + 1] : rgb[s + 1], b = invertColors ? 255 - rgb[s + 2] : rgb[s + 2];
      const dy0 = (qz + y) * scale, dx0 = (qz + x) * scale;
      for (let sy = 0; sy < scale; sy++) {
        const dRow = (dy0 + sy) * outW;
        for (let sx = 0; sx < scale; sx++) { const d = (dRow + dx0 + sx) * 3; out[d] = r; out[d + 1] = g; out[d + 2] = b; }
      }
    }
  }
  return encodePngBuffer(outW, outH, out, 3);
}

/** Check whether a resource record looks like a QR code from metadata, subtype, or naming. */
export function isQrResourceHint(resource) {
  if (!resource || typeof resource !== "object") return false;
  if (resource.meta?.isQrCode === true || resource.meta?.hasQrCode === true || String(resource.subtype || "").trim().toLowerCase() === "qrcode") return true;
  const hay = [path.basename(String(resource.path || "")), resource.title, resource.summary, resource.meta?.altText, resource.meta?.hintText].filter(Boolean).join(" ");
  return Boolean(hay && QR_HINT_TEXT_RE.test(hay));
}

/** Inspect a local image file for a QR code with path+mtime+size caching and a 15MB cap. */
export function inspectImageFileForQr(filePath, { cache = defaultQrCache } = {}) {
  const empty = { found: false, box: null, cropBox: null, moduleSize: 0, confidence: 0, coverageRatio: 0, imageWidth: 0, imageHeight: 0, inverted: false, checked: false };
  const raw = String(filePath || "").trim();
  if (!raw) return empty;
  let stat;
  try { stat = fs.statSync(raw); } catch { return empty; }
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_QR_IMAGE_BYTES) return empty;
  const key = `${raw}|${stat.mtimeMs}|${stat.size}`;
  if (cache?.has(key)) return cache.get(key);
  const save = (v) => { if (cache) { if (cache.size >= DEFAULT_CACHE_MAX) cache.delete(cache.keys().next().value); cache.set(key, v); } return v; };
  const ext = path.extname(raw).toLowerCase();
  if (ext && ext !== ".png") return save({ ...empty, checked: false });
  let buf;
  try { buf = fs.readFileSync(raw); } catch { return empty; }
  if (!isPngBuffer(buf)) return save({ ...empty, checked: false });
  return save({ ...detectQrInPngBuffer(buf), checked: true });
}
