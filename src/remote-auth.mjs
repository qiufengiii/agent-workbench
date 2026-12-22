import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SESSION_COOKIE_NAME = "workbench_sid";
export const DEFAULT_SESSION_TTL_DAYS = 7;
export const RELEASE_TUNNEL_PORT = 18767;
export const DEV_TUNNEL_PORT = 18768;
export const DEFAULT_TLS_PORT = 18768;
export const PAIR_TICKET_TTL_MS = 3 * 60 * 1000;
export const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
export const RATE_LIMIT_MAX_FAILURES = 8;
export const RATE_LIMIT_LOCKOUT_MS = 15 * 60 * 1000;
export const SESSION_TOUCH_PERSIST_INTERVAL_MS = 60 * 1000;

export const DEFAULT_REMOTE_ACCESS_CONFIG = Object.freeze({
  enabled: false,
  host: "127.0.0.1",
  tunnelPort: RELEASE_TUNNEL_PORT,
  publicBaseUrl: "",
  allowLoopbackBypass: true,
  passwordHash: "",
  sessionTtlDays: DEFAULT_SESSION_TTL_DAYS,
  tls: Object.freeze({
    enabled: false,
    port: DEFAULT_TLS_PORT,
    certPath: "",
    keyPath: "",
  }),
});

const PROXY_HEADERS = Object.freeze([
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "forwarded",
  "via",
]);

const LOOPBACK_REMOTE_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MUTATING_METHODS = new Set(["POST", "PUT", "DELETE", "PATCH"]);

const PASSCODE_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";

export function normalizePublicBaseUrl(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  try {
    const parsed = new URL(s);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      return null;
    }
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function normalizeRemoteAccessConfig(raw = {}, { isDev = false } = {}) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const rawTls = src.tls && typeof src.tls === "object" && !Array.isArray(src.tls) ? src.tls : {};
  const ttlNum = Number(src.sessionTtlDays);
  const sessionTtlDays =
    Number.isFinite(ttlNum) && ttlNum >= 1 ? Math.min(365, Math.floor(ttlNum)) : DEFAULT_SESSION_TTL_DAYS;
  const defaultTunnelPort = isDev ? DEV_TUNNEL_PORT : RELEASE_TUNNEL_PORT;
  let tunnelPort = defaultTunnelPort;
  if (src.tunnelPort !== undefined && src.tunnelPort !== null && src.tunnelPort !== "") {
    const tp = Number(src.tunnelPort);
    if (tp === 0) {
      tunnelPort = 0;
    } else if (Number.isInteger(tp) && tp >= 1024 && tp <= 65535) {
      tunnelPort = tp;
    }
  }
  const normalizedPublicBaseUrl = normalizePublicBaseUrl(src.publicBaseUrl);
  const rawTlsPort =
    rawTls.port !== undefined && rawTls.port !== null && rawTls.port !== ""
      ? Number(rawTls.port)
      : DEFAULT_TLS_PORT;
  const tlsPort =
    Number.isInteger(rawTlsPort) && rawTlsPort >= 0 && rawTlsPort <= 65535 ? rawTlsPort : DEFAULT_TLS_PORT;

  return {
    enabled: Boolean(src.enabled),
    host: String(src.host || "127.0.0.1").trim() || "127.0.0.1",
    tunnelPort,
    publicBaseUrl: normalizedPublicBaseUrl || "",
    allowLoopbackBypass: src.allowLoopbackBypass !== undefined ? Boolean(src.allowLoopbackBypass) : true,
    passwordHash: String(src.passwordHash || "").trim(),
    sessionTtlDays,
    tls: {
      enabled: Boolean(rawTls.enabled),
      port: tlsPort,
      certPath: String(rawTls.certPath || "").trim(),
      keyPath: String(rawTls.keyPath || "").trim(),
    },
  };
}

export function isLoopbackHost(host) {
  const raw = String(host || "").trim().toLowerCase();
  if (!raw) return false;
  const unwrapped = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (unwrapped === "localhost" || unwrapped === "::1" || unwrapped === "127.0.0.1" || unwrapped === "::ffff:127.0.0.1") {
    return true;
  }
  return /^127\.(?:\d{1,3})\.(?:\d{1,3})\.(?:\d{1,3})$/.test(unwrapped);
}

export function extractHostnameFromHostHeader(hostHeader) {
  const raw = String(hostHeader || "").trim().toLowerCase();
  if (!raw) return "";
  if (/[\s/@\\]/.test(raw)) return "";
  if (raw.startsWith("[")) {
    const m = raw.match(/^(\[[0-9a-f:]+\])(?::(\d{1,5}))?$/);
    return m ? m[1] : "";
  }
  const m = raw.match(/^([^:]+)(?::(\d{1,5}))?$/);
  return m ? m[1] : "";
}

export function normalizeIpAddress(addr) {
  const raw = String(addr || "").trim();
  if (!raw) return "unknown";
  if (raw.toLowerCase().startsWith("::ffff:")) {
    return raw.slice(7);
  }
  return raw;
}

export function getClientIp(req, { trustProxyClientIp = false } = {}) {
  const remoteRaw = String(req?.socket?.remoteAddress || "").trim();
  const remoteLower = remoteRaw.toLowerCase();
  // Honor X-Forwarded-For ONLY on loopback peer (trusted local reverse proxy / force-auth tunnel listener).
  // Never trust proxy headers from direct non-loopback peers (prevents rate-limit IP spoofing).
  if (LOOPBACK_REMOTE_ADDRS.has(remoteLower) && (trustProxyClientIp || req?.headers?.["x-forwarded-for"] || req?.headers?.["x-real-ip"])) {
    const xff = String(req?.headers?.["x-forwarded-for"] || "").trim();
    if (xff) {
      const parts = xff
        .split(",")
        .map((s) => normalizeIpAddress(s))
        .filter((s) => s && s !== "unknown");
      if (parts.length > 0) {
        // Prefer rightmost non-loopback address (appended by trusted forwarder/proxy)
        for (let i = parts.length - 1; i >= 0; i--) {
          if (!isLoopbackHost(parts[i])) return parts[i];
        }
        return parts[parts.length - 1];
      }
    }
    const xri = String(req?.headers?.["x-real-ip"] || "").trim();
    if (xri) return normalizeIpAddress(xri);
  }
  return normalizeIpAddress(remoteRaw);
}

export function isSecureRequest(req, { trustProxyClientIp = false } = {}) {
  if (req?.socket?.encrypted) return true;
  if (!trustProxyClientIp) return false;
  const xfp = String(req?.headers?.["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return xfp === "https";
}

export function isTrustedLocalRequest(req, { allowLoopbackBypass = true, forceAuth = false } = {}) {
  if (forceAuth === true) return false;
  if (allowLoopbackBypass === false) return false;
  if (!req || !req.socket || !req.headers) return false;

  const remoteAddr = String(req.socket.remoteAddress || "").trim().toLowerCase();
  if (!LOOPBACK_REMOTE_ADDRS.has(remoteAddr)) return false;

  for (const header of PROXY_HEADERS) {
    if (req.headers[header] !== undefined) return false;
  }

  const hostHostname = extractHostnameFromHostHeader(req.headers.host);
  if (!LOOPBACK_HOSTNAMES.has(hostHostname)) return false;

  return true;
}

const SCRYPT_OPTIONS = Object.freeze({ N: 16384, r: 8, p: 1 });

function scryptAsync(password, salt, keylen) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, SCRYPT_OPTIONS, (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });
}

function parseScryptHash(storedHash) {
  if (typeof storedHash !== "string" || !storedHash) return null;
  const parts = storedHash.trim().split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return null;
  const [, saltHex, hashHex] = parts;
  if (!saltHex || !hashHex || saltHex.length % 2 !== 0 || hashHex.length % 2 !== 0) return null;
  if (!/^[0-9a-f]+$/i.test(saltHex) || !/^[0-9a-f]+$/i.test(hashHex)) return null;
  try {
    const salt = Buffer.from(saltHex, "hex");
    const expected = Buffer.from(hashHex, "hex");
    if (salt.length < 8 || expected.length < 16) return null;
    return { salt, expected };
  } catch {
    return null;
  }
}

export function hashPassword(password) {
  if (typeof password !== "string" || password.length < 6) {
    throw new Error("Password must be a string of at least 6 characters");
  }
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64, SCRYPT_OPTIONS);
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export async function hashPasswordAsync(password) {
  if (typeof password !== "string" || password.length < 6) {
    throw new Error("Password must be a string of at least 6 characters");
  }
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(password, salt, 64);
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export function verifyPassword(password, storedHash) {
  if (typeof password !== "string" || !password) return false;
  const parsed = parseScryptHash(storedHash);
  if (!parsed) return false;
  try {
    const actual = crypto.scryptSync(password, parsed.salt, parsed.expected.length, SCRYPT_OPTIONS);
    if (actual.length !== parsed.expected.length) return false;
    return crypto.timingSafeEqual(actual, parsed.expected);
  } catch {
    return false;
  }
}

export async function verifyPasswordAsync(password, storedHash) {
  if (typeof password !== "string" || !password) return false;
  const parsed = parseScryptHash(storedHash);
  if (!parsed) return false;
  try {
    const actual = await scryptAsync(password, parsed.salt, parsed.expected.length);
    if (actual.length !== parsed.expected.length) return false;
    return crypto.timingSafeEqual(actual, parsed.expected);
  } catch {
    return false;
  }
}

export function generateInitialPasscode(length = 16) {
  const n = Math.max(12, Math.min(64, Math.floor(Number(length) || 16)));
  const alphabetLen = PASSCODE_ALPHABET.length;
  const maxUnbiased = Math.floor(256 / alphabetLen) * alphabetLen;
  let out = "";
  while (out.length < n) {
    const buf = crypto.randomBytes(n * 2);
    for (let i = 0; i < buf.length && out.length < n; i++) {
      if (buf[i] < maxUnbiased) {
        out += PASSCODE_ALPHABET[buf[i] % alphabetLen];
      }
    }
  }
  return out;
}

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

export function parseCookies(cookieHeader) {
  const out = Object.create(null);
  const raw = String(cookieHeader || "");
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key && !(key in out)) {
      out[key] = val;
    }
  }
  return out;
}

export function extractBearerToken(authHeader) {
  const raw = String(authHeader || "").trim();
  if (!raw) return "";
  const m = raw.match(/^Bearer\s+([^\s]+)$/i);
  return m ? m[1].trim() : "";
}

export function buildSessionCookie(token, { ttlSec, secure = false } = {}) {
  const maxAge = Math.max(0, Math.floor(Number(ttlSec) || 0));
  const parts = [
    `${SESSION_COOKIE_NAME}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearSessionCookie({ secure = false } = {}) {
  return buildSessionCookie("", { ttlSec: 0, secure });
}

function normalizeHostPort(hostStr, proto = "http") {
  const raw = String(hostStr || "").trim().toLowerCase();
  if (!raw) return "";
  try {
    return new URL(`${proto}://${raw}`).host.toLowerCase();
  } catch {
    return raw;
  }
}

export function validateCsrf(req, { trustProxyClientIp = false } = {}) {
  const method = String(req?.method || "GET").toUpperCase();
  if (!MUTATING_METHODS.has(method)) return { ok: true };

  const xrw = String(req?.headers?.["x-requested-with"] || "").trim().toLowerCase();
  if (xrw === "fetch") return { ok: true };

  const proto = isSecureRequest(req, { trustProxyClientIp }) ? "https" : "http";
  const allowedHosts = new Set();
  const reqHost = normalizeHostPort(req?.headers?.host, proto);
  if (reqHost) allowedHosts.add(reqHost);
  if (trustProxyClientIp) {
    const xfhRaw = String(req?.headers?.["x-forwarded-host"] || "")
      .split(",")[0]
      .trim();
    const xfh = normalizeHostPort(xfhRaw, proto);
    if (xfh) allowedHosts.add(xfh);
  }
  if (allowedHosts.size === 0) return { ok: false, reason: "missing_host" };

  const origin = String(req?.headers?.origin || "").trim();
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (allowedHosts.has(parsed.host.toLowerCase())) return { ok: true };
      return { ok: false, reason: "origin_mismatch" };
    } catch {
      return { ok: false, reason: "invalid_origin" };
    }
  }

  const referer = String(req?.headers?.referer || "").trim();
  if (referer) {
    try {
      const parsed = new URL(referer);
      if (allowedHosts.has(parsed.host.toLowerCase())) return { ok: true };
      return { ok: false, reason: "referer_mismatch" };
    } catch {
      return { ok: false, reason: "invalid_referer" };
    }
  }

  return { ok: false, reason: "missing_csrf_header" };
}

export function sanitizeRedirectNext(rawNext) {
  const s = String(rawNext || "").trim();
  if (!s || /[\u0000-\u001f\u007f]/.test(s)) return "/";
  if (!s.startsWith("/") || s.startsWith("//") || s.startsWith("/\\")) return "/";
  try {
    const parsed = new URL(s, "http://127.0.0.1");
    if (parsed.origin !== "http://127.0.0.1") return "/";
    const cleanPath = parsed.pathname.replace(/\/+$/, "") || "/";
    if (cleanPath === "/login") return "/";
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return "/";
  }
}

export function isPublicAuthPath(method, pathname) {
  const m = String(method || "GET").toUpperCase();
  if (
    (m === "GET" || m === "HEAD") &&
    (pathname === "/login" ||
      pathname === "/manifest.json" ||
      pathname === "/icon.svg" ||
      pathname === "/apple-touch-icon.png" ||
      pathname === "/icon-192.png" ||
      pathname === "/icon-512.png" ||
      pathname === "/sw.js")
  ) {
    return true;
  }
  if (m === "GET" && (pathname === "/auth/status" || pathname === "/auth/pair")) {
    return true;
  }
  if (m === "POST" && (pathname === "/auth/login" || pathname === "/auth/logout")) {
    return true;
  }
  return false;
}

const STATIC_NON_NAV_EXTS = new Set([
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".map",
  ".webmanifest",
]);

export function isNavigationRequest(req, pathname) {
  const method = String(req?.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") return false;
  if (pathname === "/" || pathname === "/index.html" || pathname.endsWith(".html")) return true;
  const ext = path.extname(pathname).toLowerCase();
  if (ext && STATIC_NON_NAV_EXTS.has(ext)) return false;
  const secMode = String(req?.headers?.["sec-fetch-mode"] || "").toLowerCase();
  if (secMode === "navigate") return true;
  const accept = String(req?.headers?.accept || "").toLowerCase();
  if (accept.includes("text/html")) return true;
  return false;
}

function isPrivateLanIpv4(ip) {
  if (/^192\.168\./.test(ip)) return 0;
  if (/^10\./.test(ip)) return 1;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return 2;
  return 3;
}

const LAN_IFACES_CACHE_TTL_MS = 5000;
let _lanRawCache = null;
let _lanRawCachedAt = 0;

export function getLanAddresses({ port, protocol = "http" } = {}) {
  const now = Date.now();
  let baseList = _lanRawCache;
  if (!baseList || now - _lanRawCachedAt >= LAN_IFACES_CACHE_TTL_MS) {
    const ifaces = os.networkInterfaces();
    const seen = new Set();
    const rawList = [];

    for (const [iface, entries] of Object.entries(ifaces || {})) {
      if (!Array.isArray(entries)) continue;
      for (const info of entries) {
        if (!info) continue;
        const isV4 = info.family === "IPv4" || info.family === 4;
        if (!isV4 || info.internal) continue;
        const address = String(info.address || "").trim();
        if (!address || address.startsWith("169.254.") || address.startsWith("127.")) continue;
        if (seen.has(address)) continue;
        seen.add(address);
        rawList.push({ iface, address });
      }
    }

    rawList.sort((a, b) => {
      const prefIface = (name) => (/^(en0|eth0|wlan0)$/i.test(name) ? 0 : /^(en|eth|wlan|ens|enp)/i.test(name) ? 1 : 2);
      const diff = prefIface(a.iface) - prefIface(b.iface);
      if (diff !== 0) return diff;
      const privDiff = isPrivateLanIpv4(a.address) - isPrivateLanIpv4(b.address);
      if (privDiff !== 0) return privDiff;
      return a.address.localeCompare(b.address);
    });

    baseList = rawList;
    _lanRawCache = rawList;
    _lanRawCachedAt = now;
  }

  const portSuffix =
    port && !((protocol === "http" && Number(port) === 80) || (protocol === "https" && Number(port) === 443))
      ? `:${port}`
      : "";

  return baseList.map(({ iface, address }) => ({
    iface,
    address,
    url: `${protocol}://${address}${portSuffix}`,
  }));
}

// ============================================================================
// Pure-JS ISO/IEC 18004 QR Code Generator (Byte Mode, ECC Level L, V1..V9)
// Zero external dependencies; scannable by standard iOS/Android cameras.
// ============================================================================

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], GF_EXP[i]);
    }
    poly = next;
  }
  return poly;
}

export function rsComputeRemainder(data, degree) {
  const gen = rsGeneratorPoly(degree);
  const buf = new Uint8Array(data.length + degree);
  buf.set(data, 0);
  for (let i = 0; i < data.length; i++) {
    const factor = buf[i];
    if (factor !== 0) {
      for (let j = 1; j < gen.length; j++) {
        buf[i + j] ^= gfMul(gen[j], factor);
      }
    }
  }
  return Array.from(buf.slice(data.length));
}

// ISO/IEC 18004 Table 9 — Error Correction Level L, Versions 1..9 (all uniform block sizes, 8-bit byte count)
const QR_VERSIONS_L = [
  { version: 1, totalCw: 26, dataCw: 19, ecPerBlock: 7, numBlocks: 1, align: [] },
  { version: 2, totalCw: 44, dataCw: 34, ecPerBlock: 10, numBlocks: 1, align: [6, 18] },
  { version: 3, totalCw: 70, dataCw: 55, ecPerBlock: 15, numBlocks: 1, align: [6, 22] },
  { version: 4, totalCw: 100, dataCw: 80, ecPerBlock: 20, numBlocks: 1, align: [6, 26] },
  { version: 5, totalCw: 134, dataCw: 108, ecPerBlock: 26, numBlocks: 1, align: [6, 30] },
  { version: 6, totalCw: 172, dataCw: 136, ecPerBlock: 18, numBlocks: 2, align: [6, 34] },
  { version: 7, totalCw: 196, dataCw: 156, ecPerBlock: 20, numBlocks: 2, align: [6, 22, 38] },
  { version: 8, totalCw: 242, dataCw: 194, ecPerBlock: 24, numBlocks: 2, align: [6, 24, 42] },
  { version: 9, totalCw: 292, dataCw: 232, ecPerBlock: 30, numBlocks: 2, align: [6, 26, 46] },
];

function computeFormatBitsLevelL(mask) {
  const data5 = (0b01 << 3) | (mask & 0x7); // Level L = 01
  let rem = data5 << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data5 << 10) | rem) ^ 0x5412;
}

function computeVersionInfoBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

const QR_MASK_FNS = [
  (r, c) => (r + c) % 2 === 0,
  (r, _c) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function drawFormatInfo(modules, size, formatBits) {
  const bit = (i) => Boolean((formatBits >> i) & 1);
  // Copy 1: around top-left finder
  const topLeftH = [0, 1, 2, 3, 4, 5, 7, 8];
  for (let idx = 0; idx < topLeftH.length; idx++) {
    modules[8][topLeftH[idx]] = bit(14 - idx);
  }
  const topLeftV = [7, 5, 4, 3, 2, 1, 0];
  for (let idx = 0; idx < topLeftV.length; idx++) {
    modules[topLeftV[idx]][8] = bit(6 - idx);
  }
  // Copy 2: bottom-left vertical & top-right horizontal
  for (let idx = 0; idx < 7; idx++) {
    modules[size - 1 - idx][8] = bit(14 - idx);
  }
  for (let idx = 0; idx < 8; idx++) {
    modules[8][size - 8 + idx] = bit(7 - idx);
  }
}

function computePenaltyScore(modules, size) {
  let score = 0;

  // Rule 1: runs of 5+ same color in rows and columns
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        score += 3;
      }
    }
  }

  // Rule 3: finder-like patterns 10111010000 or 00001011101
  const matchesP1 = (arr, i) =>
    arr[i] && !arr[i + 1] && arr[i + 2] && arr[i + 3] && arr[i + 4] && !arr[i + 5] && arr[i + 6] &&
    !arr[i + 7] && !arr[i + 8] && !arr[i + 9] && !arr[i + 10];
  const matchesP2 = (arr, i) =>
    !arr[i] && !arr[i + 1] && !arr[i + 2] && !arr[i + 3] && arr[i + 4] && !arr[i + 5] && arr[i + 6] &&
    arr[i + 7] && arr[i + 8] && !arr[i + 9] && arr[i + 10];

  for (let r = 0; r < size; r++) {
    const row = modules[r];
    for (let c = 0; c <= size - 11; c++) {
      if (matchesP1(row, c) || matchesP2(row, c)) score += 40;
    }
  }
  const colBuf = new Array(size);
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) colBuf[r] = modules[r][c];
    for (let r = 0; r <= size - 11; r++) {
      if (matchesP1(colBuf, r) || matchesP2(colBuf, r)) score += 40;
    }
  }

  // Rule 4: dark module ratio balance
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) dark++;
    }
  }
  const percent = (dark * 100) / (size * size);
  const deviation = Math.floor(Math.abs(percent - 50) / 5);
  score += deviation * 10;

  return score;
}

export function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text || ""), "utf8");
  const spec = QR_VERSIONS_L.find((v) => bytes.length <= v.dataCw - 2);
  if (!spec) {
    throw new Error(`QR payload too long (${bytes.length} bytes; max 230 bytes)`);
  }

  // 1. Build byte-mode data bitstream
  const bits = [];
  const pushBits = (val, count) => {
    for (let i = count - 1; i >= 0; i--) {
      bits.push((val >> i) & 1);
    }
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, 8); // 8-bit char count for V1..V9
  for (const b of bytes) pushBits(b, 8);

  const totalDataBits = spec.dataCw * 8;
  const termLen = Math.min(4, totalDataBits - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCw = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byteVal = 0;
    for (let j = 0; j < 8; j++) byteVal = (byteVal << 1) | bits[i + j];
    dataCw.push(byteVal);
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (dataCw.length < spec.dataCw) {
    dataCw.push(padBytes[padIdx % 2]);
    padIdx++;
  }

  // 2. Reed-Solomon ECC & block interleaving
  const dataPerBlock = spec.dataCw / spec.numBlocks;
  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < spec.numBlocks; b++) {
    const slice = dataCw.slice(b * dataPerBlock, (b + 1) * dataPerBlock);
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeRemainder(slice, spec.ecPerBlock));
  }

  const interleaved = [];
  for (let i = 0; i < dataPerBlock; i++) {
    for (let b = 0; b < spec.numBlocks; b++) interleaved.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (let b = 0; b < spec.numBlocks; b++) interleaved.push(ecBlocks[b][i]);
  }

  const codewordBits = [];
  for (const cw of interleaved) {
    for (let i = 7; i >= 0; i--) codewordBits.push((cw >> i) & 1);
  }

  // 3. Function patterns
  const size = 17 + 4 * spec.version;
  const baseModules = Array.from({ length: size }, () => new Array(size).fill(false));
  const isFunction = Array.from({ length: size }, () => new Array(size).fill(false));

  const setFn = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    baseModules[r][c] = Boolean(dark);
    isFunction[r][c] = true;
  };

  // Finder patterns + 1-module separators
  const drawFinder = (topR, topC) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = topR + dr;
        const c = topC + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        if (dr === -1 || dr === 7 || dc === -1 || dc === 7) {
          setFn(r, c, false);
        } else {
          const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
          setFn(r, c, dist !== 2);
        }
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  for (const r of spec.align) {
    for (const c of spec.align) {
      const overlapsTopLeft = r <= 8 && c <= 8;
      const overlapsTopRight = r <= 8 && c >= size - 9;
      const overlapsBottomLeft = r >= size - 9 && c <= 8;
      if (overlapsTopLeft || overlapsTopRight || overlapsBottomLeft) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFn(r + dr, c + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info cells & dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFn(8, i, false);
      setFn(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFn(8, size - 8 + i, false);
  }
  for (let i = 0; i < 7; i++) {
    setFn(size - 1 - i, 8, false);
  }
  setFn(size - 8, 8, true); // Fixed dark module at (4*version + 9, 8)

  // Version info for V7..V9
  if (spec.version >= 7) {
    const vBits = computeVersionInfoBits(spec.version);
    for (let k = 0; k < 18; k++) {
      const dark = Boolean((vBits >> k) & 1);
      const a = Math.floor(k / 3);
      const b = size - 11 + (k % 3);
      setFn(b, a, dark);
      setFn(a, b, dark);
    }
  }

  // 4. Place data codewords in zigzag order
  let bitIdx = 0;
  let upward = true;
  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = rightCol - dx;
        if (!isFunction[r][c]) {
          baseModules[r][c] = bitIdx < codewordBits.length ? codewordBits[bitIdx] === 1 : false;
          bitIdx++;
        }
      }
    }
    upward = !upward;
  }

  // 5. Evaluate all 8 masks and choose lowest penalty
  let bestMask = 0;
  let bestScore = Infinity;
  let bestModules = null;

  for (let mask = 0; mask < 8; mask++) {
    const maskFn = QR_MASK_FNS[mask];
    const candidate = baseModules.map((row, r) =>
      row.map((val, c) => (isFunction[r][c] ? val : maskFn(r, c) ? !val : val)),
    );
    drawFormatInfo(candidate, size, computeFormatBitsLevelL(mask));
    const score = computePenaltyScore(candidate, size);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return {
    version: spec.version,
    size,
    mask: bestMask,
    modules: bestModules,
    codewords: interleaved,
    dataBlocks,
    ecBlocks,
    ecPerBlock: spec.ecPerBlock,
  };
}

export function generateQrSvg(text, { quietZone = 4 } = {}) {
  const qr = encodeQrMatrix(text);
  const q = Math.max(2, Math.floor(Number(quietZone) || 4));
  const totalSize = qr.size + q * 2;
  const segments = [];
  for (let r = 0; r < qr.size; r++) {
    const row = qr.modules[r];
    let c = 0;
    while (c < qr.size) {
      if (!row[c]) {
        c++;
        continue;
      }
      let run = 1;
      while (c + run < qr.size && row[c + run]) run++;
      segments.push(`M${c + q},${r + q}h${run}v1h-${run}z`);
      c += run;
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalSize} ${totalSize}" ` +
    `role="img" aria-label="QR Code" shape-rendering="crispEdges">` +
    `<rect width="${totalSize}" height="${totalSize}" fill="#ffffff"/>` +
    `<path d="${segments.join("")}" fill="#000000"/>` +
    `</svg>`
  );
}

// ============================================================================
// RemoteAuthManager — Sessions, Pairing Tickets, Rate Limiter, Auth Gate
// ============================================================================

export class RemoteAuthManager {
  constructor({
    dataDir,
    config = {},
    isDev = false,
    activeListeningHost = "127.0.0.1",
    now = () => Date.now(),
    logger = console,
  } = {}) {
    this.dataDir = dataDir;
    this.isDev = Boolean(isDev);
    this.sessionsFilePath = path.join(dataDir, "state", "remote-sessions.json");
    this.config = normalizeRemoteAccessConfig(config, { isDev: this.isDev });
    this.activeListeningHost = String(activeListeningHost || "127.0.0.1");
    this.now = typeof now === "function" ? now : () => Date.now();
    this.logger = logger || console;

    // tokenHash -> { id, tokenHash, ip, userAgent, createdAt, lastSeenAt, expiresAt, _persistedAt }
    this.sessionsByHash = new Map();
    // ticket -> { createdAt, expiresAt }
    this.pairTickets = new Map();
    // ip -> { failures: number[], lockedUntil: number }
    this.rateLimits = new Map();
    this._dirEnsured = false;
    this._persistGen = 0;
    this._persistAsyncInFlight = false;
    this._persistAsyncQueued = false;

    this._loadSessionsFromDisk();
  }

  applyConfig(nextRemoteConfig = {}) {
    this.config = normalizeRemoteAccessConfig(nextRemoteConfig, { isDev: this.isDev });
  }

  setActiveListeningHost(host) {
    this.activeListeningHost = String(host || "127.0.0.1");
  }

  hasPassword() {
    return Boolean(this.config.passwordHash);
  }

  isAuthRequired({ forceAuth = false } = {}) {
    if (forceAuth) return true;
    return Boolean(this.config.enabled) || !isLoopbackHost(this.activeListeningHost);
  }

  isTrustedLocalRequest(req, { forceAuth = false } = {}) {
    return isTrustedLocalRequest(req, {
      allowLoopbackBypass: this.config.allowLoopbackBypass,
      forceAuth,
    });
  }

  getSessionTtlMs() {
    return this.config.sessionTtlDays * 24 * 60 * 60 * 1000;
  }

  _loadSessionsFromDisk() {
    this.sessionsByHash.clear();
    if (!this.sessionsFilePath || !fs.existsSync(this.sessionsFilePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.sessionsFilePath, "utf8"));
      const list = Array.isArray(raw?.sessions) ? raw.sessions : Array.isArray(raw) ? raw : [];
      const currentNow = this.now();
      let pruned = false;
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        if (!item.id || !item.tokenHash || !Number.isFinite(item.expiresAt)) continue;
        if (item.expiresAt <= currentNow) {
          pruned = true;
          continue;
        }
        this.sessionsByHash.set(String(item.tokenHash), {
          id: String(item.id),
          tokenHash: String(item.tokenHash),
          ip: String(item.ip || "unknown"),
          userAgent: String(item.userAgent || ""),
          createdAt: Number(item.createdAt) || currentNow,
          lastSeenAt: Number(item.lastSeenAt) || currentNow,
          expiresAt: Number(item.expiresAt),
          _persistedAt: currentNow,
        });
      }
      if (pruned) this._persistSessionsToDisk();
    } catch (err) {
      this.logger.warn?.(`[remote-auth] failed to load sessions from disk: ${err.message}`);
    }
  }

  _collectPersistableSessions() {
    const currentNow = this.now();
    const sessions = [];
    for (const [hash, s] of this.sessionsByHash.entries()) {
      if (s.expiresAt <= currentNow) {
        this.sessionsByHash.delete(hash);
        continue;
      }
      s._persistedAt = currentNow;
      sessions.push({
        id: s.id,
        tokenHash: s.tokenHash,
        ip: s.ip,
        userAgent: s.userAgent,
        createdAt: s.createdAt,
        lastSeenAt: s.lastSeenAt,
        expiresAt: s.expiresAt,
      });
    }
    return sessions;
  }

  _persistSessionsToDisk() {
    if (!this.sessionsFilePath) return;
    this._persistGen++;
    const sessions = this._collectPersistableSessions();
    let tmp = "";
    try {
      const dir = path.dirname(this.sessionsFilePath);
      if (!this._dirEnsured) {
        fs.mkdirSync(dir, { recursive: true });
        this._dirEnsured = true;
      }
      tmp = `${this.sessionsFilePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, sessions }, null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      try {
        fs.chmodSync(tmp, 0o600);
      } catch {
        // Ignore on platforms where chmod is unsupported
      }
      fs.renameSync(tmp, this.sessionsFilePath);
      tmp = "";
      try {
        fs.chmodSync(this.sessionsFilePath, 0o600);
      } catch {
        // Ignore on platforms where chmod is unsupported
      }
    } catch (err) {
      if (tmp) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // Ignore cleanup error
        }
      }
      this._dirEnsured = false;
      this.logger.warn?.(`[remote-auth] failed to persist sessions: ${err.message}`);
    }
  }

  _schedulePersistSessionsAsync() {
    if (!this.sessionsFilePath) return;
    if (this._persistAsyncInFlight) {
      this._persistAsyncQueued = true;
      return;
    }
    this._persistAsyncInFlight = true;
    const run = async () => {
      let tmp = "";
      try {
        const gen = this._persistGen;
        const sessions = this._collectPersistableSessions();
        const dir = path.dirname(this.sessionsFilePath);
        if (!this._dirEnsured) {
          await fs.promises.mkdir(dir, { recursive: true });
          this._dirEnsured = true;
        }
        if (gen !== this._persistGen) return;
        tmp = `${this.sessionsFilePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
        await fs.promises.writeFile(tmp, JSON.stringify({ version: 1, sessions }, null, 2) + "\n", {
          encoding: "utf8",
          mode: 0o600,
        });
        await fs.promises.chmod(tmp, 0o600).catch(() => {});
        // Atomically check generation before renameSync so a concurrent sync revoke/create can never be overwritten
        if (gen !== this._persistGen) {
          await fs.promises.unlink(tmp).catch(() => {});
          tmp = "";
          return;
        }
        fs.renameSync(tmp, this.sessionsFilePath);
        tmp = "";
        await fs.promises.chmod(this.sessionsFilePath, 0o600).catch(() => {});
      } catch (err) {
        if (tmp) {
          await fs.promises.unlink(tmp).catch(() => {});
        }
        this._dirEnsured = false;
        this.logger.warn?.(`[remote-auth] failed to persist sessions async: ${err.message}`);
      } finally {
        this._persistAsyncInFlight = false;
        if (this._persistAsyncQueued) {
          this._persistAsyncQueued = false;
          this._schedulePersistSessionsAsync();
        }
      }
    };
    void run();
  }

  createSession({ ip = "unknown", userAgent = "" } = {}) {
    const currentNow = this.now();
    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = sha256Hex(token);
    const id = crypto.randomBytes(8).toString("hex");
    const ttlMs = this.getSessionTtlMs();
    const record = {
      id,
      tokenHash,
      ip: String(ip || "unknown"),
      userAgent: String(userAgent || "").slice(0, 240),
      createdAt: currentNow,
      lastSeenAt: currentNow,
      expiresAt: currentNow + ttlMs,
      _persistedAt: currentNow,
    };
    this.sessionsByHash.set(tokenHash, record);
    this._persistSessionsToDisk();
    return {
      token,
      ttlSec: Math.floor(ttlMs / 1000),
      session: {
        id: record.id,
        ip: record.ip,
        userAgent: record.userAgent,
        createdAt: record.createdAt,
        lastSeenAt: record.lastSeenAt,
        expiresAt: record.expiresAt,
      },
    };
  }

  _lookupToken(token) {
    if (!token || typeof token !== "string") return null;
    const tokenHash = sha256Hex(token);
    const record = this.sessionsByHash.get(tokenHash);
    if (!record) return null;
    const currentNow = this.now();
    if (record.expiresAt <= currentNow) {
      this.sessionsByHash.delete(tokenHash);
      this._schedulePersistSessionsAsync();
      return null;
    }
    record.lastSeenAt = currentNow;
    if (currentNow - (record._persistedAt || 0) >= SESSION_TOUCH_PERSIST_INTERVAL_MS) {
      record._persistedAt = currentNow;
      this._schedulePersistSessionsAsync();
    }
    return record;
  }

  authenticateRequest(req, { forceAuth = false } = {}) {
    const isLoopback = this.isTrustedLocalRequest(req, { forceAuth });
    const rawAuth = req?.headers?.authorization;
    if (rawAuth) {
      const bearer = extractBearerToken(rawAuth);
      if (bearer) {
        const session = this._lookupToken(bearer);
        if (session) {
          return { authenticated: true, method: "bearer", isLoopback, session };
        }
        // Explicit Bearer header failed; do not silently fall back to Cookie
        if (isLoopback) {
          return { authenticated: true, method: "loopback", isLoopback: true, session: null };
        }
        return { authenticated: false, method: "none", isLoopback: false, session: null };
      }
    }

    const rawCookie = req?.headers?.cookie;
    if (rawCookie && rawCookie.includes(SESSION_COOKIE_NAME)) {
      const cookies = parseCookies(rawCookie);
      const cookieToken = cookies[SESSION_COOKIE_NAME];
      if (cookieToken) {
        const session = this._lookupToken(cookieToken);
        if (session) {
          return { authenticated: true, method: "cookie", isLoopback, session };
        }
      }
    }

    if (isLoopback) {
      return { authenticated: true, method: "loopback", isLoopback: true, session: null };
    }

    return { authenticated: false, method: "none", isLoopback: false, session: null };
  }

  revokeRequestSession(req) {
    const bearer = extractBearerToken(req?.headers?.authorization);
    const cookies = parseCookies(req?.headers?.cookie);
    const token = bearer || cookies[SESSION_COOKIE_NAME] || "";
    if (!token) return { revoked: false, sessionId: null };
    const tokenHash = sha256Hex(token);
    const existing = this.sessionsByHash.get(tokenHash);
    if (!existing) return { revoked: false, sessionId: null };
    this.sessionsByHash.delete(tokenHash);
    this._persistSessionsToDisk();
    return { revoked: true, sessionId: existing.id };
  }

  revokeSessionById(sessionId) {
    const target = String(sessionId || "").trim();
    if (!target) return 0;
    for (const [hash, s] of this.sessionsByHash.entries()) {
      if (s.id === target) {
        this.sessionsByHash.delete(hash);
        this._persistSessionsToDisk();
        return 1;
      }
    }
    return 0;
  }

  revokeAllSessions() {
    const currentNow = this.now();
    let count = 0;
    for (const [, s] of this.sessionsByHash.entries()) {
      if (s.expiresAt > currentNow) count++;
    }
    this.sessionsByHash.clear();
    this._persistSessionsToDisk();
    return count;
  }

  listSessions(currentSessionId = null) {
    const currentNow = this.now();
    const out = [];
    let pruned = false;
    for (const [hash, s] of this.sessionsByHash.entries()) {
      if (s.expiresAt <= currentNow) {
        this.sessionsByHash.delete(hash);
        pruned = true;
        continue;
      }
      out.push({
        id: s.id,
        ip: s.ip,
        userAgent: s.userAgent,
        createdAt: s.createdAt,
        lastSeenAt: s.lastSeenAt,
        expiresAt: s.expiresAt,
        isCurrent: Boolean(currentSessionId && s.id === currentSessionId),
      });
    }
    if (pruned) this._persistSessionsToDisk();
    out.sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
    return out;
  }

  verifyPassword(password) {
    return verifyPassword(password, this.config.passwordHash);
  }

  verifyPasswordAsync(password) {
    return verifyPasswordAsync(password, this.config.passwordHash);
  }

  // ---- Rate Limiting ----

  _pruneRateLimits(currentNow) {
    if (this.rateLimits.size < 256) return;
    for (const [ip, rec] of this.rateLimits.entries()) {
      const recent = rec.failures.filter((ts) => currentNow - ts < RATE_LIMIT_WINDOW_MS);
      if (recent.length === 0 && (!rec.lockedUntil || rec.lockedUntil <= currentNow)) {
        this.rateLimits.delete(ip);
      } else {
        rec.failures = recent;
      }
    }
  }

  checkRateLimit(ip) {
    const key = String(ip || "unknown");
    const currentNow = this.now();
    const rec = this.rateLimits.get(key);
    if (!rec) return { allowed: true, retryAfterSec: 0 };
    if (rec.lockedUntil && rec.lockedUntil > currentNow) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((rec.lockedUntil - currentNow) / 1000)),
      };
    }
    if (rec.lockedUntil && rec.lockedUntil <= currentNow) {
      rec.lockedUntil = 0;
    }
    rec.failures = rec.failures.filter((ts) => currentNow - ts < RATE_LIMIT_WINDOW_MS);
    if (rec.failures.length === 0) {
      this.rateLimits.delete(key);
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  recordAuthFailure(ip) {
    const key = String(ip || "unknown");
    const currentNow = this.now();
    this._pruneRateLimits(currentNow);
    let rec = this.rateLimits.get(key);
    if (!rec) {
      rec = { failures: [], lockedUntil: 0 };
      this.rateLimits.set(key, rec);
    }
    rec.failures = rec.failures.filter((ts) => currentNow - ts < RATE_LIMIT_WINDOW_MS);
    rec.failures.push(currentNow);
    if (rec.failures.length >= RATE_LIMIT_MAX_FAILURES) {
      rec.lockedUntil = currentNow + RATE_LIMIT_LOCKOUT_MS;
      rec.failures = [];
      return {
        locked: true,
        retryAfterSec: Math.ceil(RATE_LIMIT_LOCKOUT_MS / 1000),
      };
    }
    return {
      locked: false,
      remainingAttempts: RATE_LIMIT_MAX_FAILURES - rec.failures.length,
    };
  }

  clearAuthFailures(ip) {
    this.rateLimits.delete(String(ip || "unknown"));
  }

  // ---- One-Time Pairing Tickets ----

  _pruneExpiredTickets(currentNow) {
    for (const [ticket, info] of this.pairTickets.entries()) {
      if (info.expiresAt <= currentNow) {
        this.pairTickets.delete(ticket);
      }
    }
  }

  createPairTicket({ baseUrl = "" } = {}) {
    const currentNow = this.now();
    this._pruneExpiredTickets(currentNow);
    const ticket = crypto.randomBytes(24).toString("base64url");
    const expiresAt = currentNow + PAIR_TICKET_TTL_MS;
    this.pairTickets.set(ticket, { createdAt: currentNow, expiresAt });
    const cleanBase = String(baseUrl || "").replace(/\/+$/, "");
    const pairUrl = `${cleanBase}/auth/pair?t=${encodeURIComponent(ticket)}`;
    const qrSvg = generateQrSvg(pairUrl);
    return { ticket, pairUrl, qrSvg, expiresAt };
  }

  consumePairTicket(ticket) {
    const key = String(ticket || "").trim();
    if (!key) return false;
    const entry = this.pairTickets.get(key);
    // Delete immediately on verification attempt (strict single-use)
    this.pairTickets.delete(key);
    if (!entry) return false;
    const currentNow = this.now();
    return entry.expiresAt > currentNow;
  }

  flush() {
    this._persistSessionsToDisk();
  }
}
