/**
 * Zero-dependency Web Push engine implementing:
 * - RFC 8292 (VAPID ES256 JWT authentication)
 * - RFC 8291 / RFC 8188 (Content-Encoding: aes128gcm payload encryption)
 * - Persistent subscription storage (atomic write, 0o600 permissions)
 * - SSRF-hardened endpoint validation
 *
 * Uses only Node.js >=22 built-ins.
 */

import crypto from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export const DEFAULT_VAPID_SUBJECT = "https://agent-workbench.dev";
const LEGACY_DEFAULT_VAPID_SUBJECT = "mailto:workbench@localhost";
export const DEFAULT_VAPID_EXP_SECONDS = 12 * 3600;
export const DEFAULT_PUSH_TTL_SECONDS = 86400;
export const DEFAULT_PUSH_URGENCY = "high";
export const DEFAULT_PUSH_TIMEOUT_MS = 10_000;
export const PUSH_RECORD_SIZE = 4096;
export const MAX_PUSH_PAYLOAD_BYTES = 3072;
export const WEB_PUSH_STORE_FILENAME = "web-push.json";

const VALID_URGENCY = new Set(["very-low", "low", "normal", "high"]);
const MAX_ENDPOINT_LENGTH = 2048;
const MAX_DEVICE_LABEL_LENGTH = 120;
const MAX_USER_AGENT_LENGTH = 300;
const MAX_ERROR_LENGTH = 240;

const WEBPUSH_INFO_PREFIX = Buffer.from("WebPush: info\0", "ascii");
const CEK_INFO = Buffer.from("Content-Encoding: aes128gcm\0", "ascii");
const NONCE_INFO = Buffer.from("Content-Encoding: nonce\0", "ascii");

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".home.arpa",
];

function createCodedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function decodeBase64Url(input, label) {
  if (typeof input !== "string" || !input.trim()) {
    throw createCodedError("INVALID_PUSH_KEY", `${label} must be a non-empty base64url string`);
  }
  const trimmed = input.trim();
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(trimmed)) {
    throw createCodedError("INVALID_PUSH_KEY", `${label} contains invalid base64url characters`);
  }
  const unpadded = trimmed.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) {
    throw createCodedError("INVALID_PUSH_KEY", `${label} has invalid base64url length`);
  }
  return Buffer.from(unpadded, "base64url");
}

function toFixedLength(buf, len, label) {
  if (buf.length === len) return buf;
  if (buf.length < len) {
    const out = Buffer.alloc(len);
    buf.copy(out, len - buf.length);
    return out;
  }
  throw createCodedError("INVALID_PUSH_KEY", `${label} exceeds ${len} bytes`);
}

function publicKeyBufferFromJwk(jwk) {
  if (!jwk || typeof jwk !== "object" || jwk.kty !== "EC" || jwk.crv !== "P-256") {
    throw createCodedError("INVALID_VAPID_KEY", "VAPID key must be an EC P-256 JWK");
  }
  const x = toFixedLength(decodeBase64Url(jwk.x, "VAPID JWK x"), 32, "VAPID JWK x");
  const y = toFixedLength(decodeBase64Url(jwk.y, "VAPID JWK y"), 32, "VAPID JWK y");
  return Buffer.concat([Buffer.from([0x04]), x, y]);
}

function isValidPublicDomain(rawDomain) {
  const domain = String(rawDomain || "").trim().toLowerCase().replace(/\.+$/, "");
  if (!domain || domain === "localhost" || domain === "local") return false;
  if (BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => domain.endsWith(suffix))) return false;
  if (net.isIP(domain) !== 0) return false;
  if (!domain.includes(".")) return false;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(domain);
}

/**
 * Validate and normalize a VAPID subject URI (RFC 8292).
 * Only non-localhost mailto: or https:// URIs with a valid public domain are accepted
 * (Apple APNs rejects localhost subjects).
 */
export function normalizeVapidSubject(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return DEFAULT_VAPID_SUBJECT;
  }
  const trimmed = String(raw).trim();
  if (trimmed.startsWith("mailto:")) {
    const match = trimmed.match(/^mailto:([^@\s]+)@([^@\s]+)$/i);
    if (!match || !isValidPublicDomain(match[2])) {
      throw createCodedError(
        "INVALID_VAPID_SUBJECT",
        "VAPID mailto: subject must use a valid non-localhost domain",
      );
    }
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    const hostBare = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    if (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      isValidPublicDomain(hostBare)
    ) {
      return trimmed;
    }
  } catch {
    // fall through
  }
  throw createCodedError(
    "INVALID_VAPID_SUBJECT",
    "VAPID subject must be a non-localhost mailto: or https:// URI with a valid domain",
  );
}

function validateVapidSubject(raw) {
  return normalizeVapidSubject(raw);
}

function parseIpv4Octets(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function isBlockedIpv4Octets(octets) {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6Hextets(ip) {
  let working = ip.toLowerCase();
  const lastColon = working.lastIndexOf(":");
  if (lastColon >= 0 && working.includes(".")) {
    const v4 = parseIpv4Octets(working.slice(lastColon + 1));
    if (!v4) return null;
    const h1 = ((v4[0] << 8) | v4[1]).toString(16);
    const h2 = ((v4[2] << 8) | v4[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${h1}:${h2}`;
  }

  const dblIdx = working.indexOf("::");
  if (dblIdx !== -1 && working.indexOf("::", dblIdx + 1) !== -1) {
    return null;
  }

  let left = [];
  let right = [];
  if (dblIdx !== -1) {
    const leftRaw = working.slice(0, dblIdx);
    const rightRaw = working.slice(dblIdx + 2);
    left = leftRaw ? leftRaw.split(":") : [];
    right = rightRaw ? rightRaw.split(":") : [];
    if (left.length + right.length >= 8) return null;
  } else {
    left = working.split(":");
    if (left.length !== 8) return null;
  }

  const missing = 8 - left.length - right.length;
  const groups = [...left, ...Array(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;

  const out = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return out;
}

function isBlockedIpv6Hextets(h) {
  const isAllZero = (end) => {
    for (let i = 0; i < end; i++) {
      if (h[i] !== 0) return false;
    }
    return true;
  };
  const embeddedV4 = (hi, lo) => [(hi >>> 8) & 0xff, hi & 0xff, (lo >>> 8) & 0xff, lo & 0xff];

  // ::/128 unspecified and ::1/128 loopback
  if (isAllZero(7) && (h[7] === 0 || h[7] === 1)) return true;
  // ::/96 deprecated IPv4-compatible addresses
  if (isAllZero(6)) return true;
  // ::ffff:0:0/96 IPv4-mapped IPv6
  if (isAllZero(5) && h[5] === 0xffff) {
    return isBlockedIpv4Octets(embeddedV4(h[6], h[7]));
  }
  // ::ffff:0:0:0/96 IPv4-translated IPv6 (e.g. ::ffff:0:127.0.0.1, ::ffff:0:169.254.169.254)
  if (isAllZero(4) && h[4] === 0xffff && h[5] === 0) {
    return true;
  }
  // 64:ff9b::/96 NAT64 well-known prefix
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return true;
  }
  // 64:ff9b:1::/48 NAT64 local-use prefix
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true;
  // 100::/64 discard-only
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
  // 2001::/32 Teredo tunneling
  if (h[0] === 0x2001 && h[1] === 0x0000) return true;
  // 2001:db8::/32 documentation
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true;
  // 2002::/16 6to4 (check embedded IPv4)
  if (h[0] === 0x2002) {
    return isBlockedIpv4Octets(embeddedV4(h[1], h[2]));
  }
  // fc00::/7 Unique Local Address (fc00:: - fdff::)
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  // fec0::/10 deprecated site-local
  if ((h[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 multicast
  if ((h[0] & 0xff00) === 0xff00) return true;

  return false;
}

/**
 * Validate a Web Push endpoint URL and block SSRF targets
 * (non-HTTPS, credentials, localhost/.local/internal, loopback, and private/reserved IPv4/IPv6).
 */
export function validatePushEndpoint(rawEndpoint) {
  if (typeof rawEndpoint !== "string") {
    throw createCodedError("INVALID_PUSH_ENDPOINT", "Push endpoint must be a string");
  }
  const trimmed = rawEndpoint.trim();
  if (!trimmed || trimmed.length > MAX_ENDPOINT_LENGTH) {
    throw createCodedError("INVALID_PUSH_ENDPOINT", "Push endpoint is empty or exceeds max length");
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw createCodedError("INVALID_PUSH_ENDPOINT", "Push endpoint is not a valid URL");
  }

  if (parsed.protocol !== "https:") {
    throw createCodedError("INVALID_PUSH_ENDPOINT", "Push endpoint must use https://");
  }
  if (parsed.username || parsed.password) {
    throw createCodedError("INVALID_PUSH_ENDPOINT", "Push endpoint must not include credentials");
  }

  const rawHost = parsed.hostname.toLowerCase();
  if (!rawHost) {
    throw createCodedError("INVALID_PUSH_ENDPOINT", "Push endpoint is missing hostname");
  }
  const hostUnwrapped =
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const hostBare = hostUnwrapped.replace(/\.+$/, "");
  if (!hostBare) {
    throw createCodedError("INVALID_PUSH_ENDPOINT", "Push endpoint has empty hostname");
  }
  if (hostBare.includes("%")) {
    throw createCodedError("SSRF_BLOCKED", "Push endpoint with IPv6 zone identifier is blocked");
  }

  if (
    hostBare === "localhost" ||
    hostBare === "local" ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostBare.endsWith(suffix))
  ) {
    throw createCodedError("SSRF_BLOCKED", `Push endpoint hostname is blocked: ${hostBare}`);
  }

  const ipVersion = net.isIP(hostBare);
  if (ipVersion === 4) {
    const octets = parseIpv4Octets(hostBare);
    if (!octets || isBlockedIpv4Octets(octets)) {
      throw createCodedError("SSRF_BLOCKED", `Push endpoint IPv4 address is blocked: ${hostBare}`);
    }
  } else if (ipVersion === 6) {
    const hextets = parseIpv6Hextets(hostBare);
    if (!hextets || isBlockedIpv6Hextets(hextets)) {
      throw createCodedError("SSRF_BLOCKED", `Push endpoint IPv6 address is blocked: ${hostBare}`);
    }
  } else if (!hostBare.includes(".")) {
    throw createCodedError("SSRF_BLOCKED", `Single-label push endpoint hostname is blocked: ${hostBare}`);
  }

  return {
    url: parsed.toString(),
    origin: parsed.origin,
    hostname: hostBare,
  };
}

function validateAndNormalizePushKeys(keysOrSubscription) {
  const keys =
    keysOrSubscription && typeof keysOrSubscription === "object"
      ? keysOrSubscription.keys && typeof keysOrSubscription.keys === "object"
        ? keysOrSubscription.keys
        : keysOrSubscription
      : null;

  if (!keys) {
    throw createCodedError("INVALID_PUSH_KEY", "Subscription keys (p256dh, auth) are required");
  }

  const p256dhBuf = decodeBase64Url(keys.p256dh, "p256dh");
  if (p256dhBuf.length !== 65 || p256dhBuf[0] !== 0x04) {
    throw createCodedError(
      "INVALID_PUSH_KEY",
      "p256dh must be a 65-byte uncompressed P-256 public key starting with 0x04",
    );
  }

  // Verify the point actually lies on P-256.
  try {
    crypto.createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: p256dhBuf.subarray(1, 33).toString("base64url"),
        y: p256dhBuf.subarray(33, 65).toString("base64url"),
      },
      format: "jwk",
    });
  } catch {
    throw createCodedError("INVALID_PUSH_KEY", "p256dh is not a valid P-256 curve point");
  }

  const authBuf = decodeBase64Url(keys.auth, "auth");
  if (authBuf.length !== 16) {
    throw createCodedError("INVALID_PUSH_KEY", "auth must be a 16-byte secret");
  }

  return {
    p256dh: p256dhBuf.toString("base64url"),
    auth: authBuf.toString("base64url"),
    p256dhBuf,
    authBuf,
  };
}

/**
 * Generate a P-256 (prime256v1) VAPID key pair.
 * publicKey: 65-byte uncompressed EC point encoded as base64url.
 * privateKey: EC P-256 JWK object.
 */
export function generateVapidKeyPair() {
  const { privateKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const privateJwk = privateKey.export({ format: "jwk" });
  const publicKeyBuf = publicKeyBufferFromJwk(privateJwk);
  return {
    publicKey: publicKeyBuf.toString("base64url"),
    privateKey: privateJwk,
  };
}

function resolvePrivateKeyObject(privateKey) {
  if (privateKey instanceof crypto.KeyObject) {
    if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ec") {
      throw createCodedError("INVALID_VAPID_KEY", "VAPID privateKey must be an EC private key");
    }
    return privateKey;
  }
  if (!privateKey || typeof privateKey !== "object" || privateKey.kty !== "EC" || privateKey.crv !== "P-256" || !privateKey.d) {
    throw createCodedError("INVALID_VAPID_KEY", "VAPID privateKey must be a P-256 JWK with 'd'");
  }
  return crypto.createPrivateKey({ key: privateKey, format: "jwk" });
}

/**
 * Build an RFC 8292 Authorization header: `vapid t=<jwt>, k=<publicKey>`.
 */
export function buildVapidAuthorizationHeader({
  endpoint,
  subject = DEFAULT_VAPID_SUBJECT,
  publicKey,
  privateKey,
  expirationSeconds = DEFAULT_VAPID_EXP_SECONDS,
  nowMs = Date.now(),
} = {}) {
  let parsedUrl;
  try {
    parsedUrl = new URL(String(endpoint || "").trim());
  } catch {
    throw createCodedError("INVALID_PUSH_ENDPOINT", "Invalid push endpoint URL for VAPID aud");
  }
  if (parsedUrl.protocol !== "https:" || !parsedUrl.origin || parsedUrl.origin === "null") {
    throw createCodedError("INVALID_PUSH_ENDPOINT", "Push endpoint for VAPID must be an https:// URL");
  }

  const validSubject = validateVapidSubject(subject);
  const privKeyObj = resolvePrivateKeyObject(privateKey);
  const derivedJwk = privKeyObj.export({ format: "jwk" });
  const derivedPubBuf = publicKeyBufferFromJwk(derivedJwk);

  let pubKeyStr;
  if (publicKey !== undefined && publicKey !== null && String(publicKey).trim() !== "") {
    const providedPubBuf = decodeBase64Url(publicKey, "VAPID publicKey");
    if (providedPubBuf.length !== 65 || providedPubBuf[0] !== 0x04) {
      throw createCodedError("INVALID_VAPID_KEY", "VAPID publicKey must be a 65-byte uncompressed P-256 point");
    }
    if (!providedPubBuf.equals(derivedPubBuf)) {
      throw createCodedError("INVALID_VAPID_KEY", "VAPID publicKey does not match privateKey");
    }
    pubKeyStr = providedPubBuf.toString("base64url");
  } else {
    pubKeyStr = derivedPubBuf.toString("base64url");
  }

  const nowSec = Math.floor((Number.isFinite(nowMs) ? nowMs : Date.now()) / 1000);
  const rawExpOffset = Number.isFinite(expirationSeconds)
    ? Math.floor(expirationSeconds)
    : DEFAULT_VAPID_EXP_SECONDS;
  const expOffset = Math.min(24 * 3600, Math.max(60, rawExpOffset));

  const headerB64 = Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }), "utf8").toString("base64url");
  const claimsB64 = Buffer.from(
    JSON.stringify({
      aud: parsedUrl.origin,
      exp: nowSec + expOffset,
      sub: validSubject,
    }),
    "utf8",
  ).toString("base64url");

  const signingInput = `${headerB64}.${claimsB64}`;
  const signature = crypto.sign("sha256", Buffer.from(signingInput, "ascii"), {
    key: privKeyObj,
    dsaEncoding: "ieee-p1363",
  });
  if (signature.length !== 64) {
    throw createCodedError("VAPID_SIGN_ERROR", `Unexpected ES256 signature length: ${signature.length}`);
  }

  const jwt = `${signingInput}.${signature.toString("base64url")}`;
  return `vapid t=${jwt}, k=${pubKeyStr}`;
}

/**
 * Encrypt a Web Push payload according to RFC 8291 / RFC 8188 (Content-Encoding: aes128gcm).
 * Output format: [salt(16)][rs=4096(4BE)][idlen=65(1)][serverPub(65)][ciphertext][authTag(16)].
 */
export function encryptWebPushPayload(payload, subscriptionOrKeys, options = {}) {
  let plaintext;
  if (Buffer.isBuffer(payload)) {
    plaintext = payload;
  } else if (ArrayBuffer.isView(payload)) {
    plaintext = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  } else if (typeof payload === "string") {
    plaintext = Buffer.from(payload, "utf8");
  } else {
    throw new TypeError("Push payload must be a string, Buffer, or Uint8Array");
  }

  const recordSize = options.recordSize ?? PUSH_RECORD_SIZE;
  if (!Number.isInteger(recordSize) || recordSize < 18) {
    throw createCodedError("INVALID_RECORD_SIZE", "recordSize must be an integer >= 18");
  }
  if (plaintext.length > recordSize - 17) {
    throw createCodedError(
      "PAYLOAD_TOO_LARGE",
      `Push payload (${plaintext.length} bytes) exceeds single-record limit (${recordSize - 17} bytes)`,
    );
  }

  const { p256dhBuf, authBuf } = validateAndNormalizePushKeys(subscriptionOrKeys);

  const salt = options.salt !== undefined ? Buffer.from(options.salt) : crypto.randomBytes(16);
  if (salt.length !== 16) {
    throw createCodedError("INVALID_SALT", "salt must be exactly 16 bytes");
  }

  const serverEcdh = crypto.createECDH("prime256v1");
  if (options.serverPrivateKey) {
    serverEcdh.setPrivateKey(options.serverPrivateKey);
  } else {
    serverEcdh.generateKeys();
  }
  const serverPublic = serverEcdh.getPublicKey(null, "uncompressed");
  const sharedSecret = serverEcdh.computeSecret(p256dhBuf);

  const keyInfo = Buffer.concat([WEBPUSH_INFO_PREFIX, p256dhBuf, serverPublic]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", sharedSecret, authBuf, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, CEK_INFO, 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, NONCE_INFO, 12));

  const padded = Buffer.concat([plaintext, Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const header = Buffer.alloc(86);
  salt.copy(header, 0);
  header.writeUInt32BE(recordSize, 16);
  header.writeUInt8(serverPublic.length, 20);
  serverPublic.copy(header, 21);

  return Buffer.concat([header, ciphertext, authTag]);
}

function truncateUtf8(raw, maxBytes) {
  const str = String(raw ?? "");
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  const ellipsis = maxBytes >= 3 ? "…" : "";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(ellipsis, "utf8"));
  let out = "";
  let used = 0;
  for (const ch of str) {
    const len = Buffer.byteLength(ch, "utf8");
    if (used + len > budget) break;
    out += ch;
    used += len;
  }
  return out + ellipsis;
}

function buildNotificationPayload(input = {}) {
  const src = input && typeof input === "object" ? input : {};
  const payload = {
    id: truncateUtf8(src.id || `push_${crypto.randomBytes(6).toString("hex")}`, 128),
    title: truncateUtf8(src.title ?? "Agent Workbench", 256),
    subtitle: truncateUtf8(src.subtitle ?? "", 256),
    body: truncateUtf8(src.body ?? "", 1800),
    chatId: truncateUtf8(src.chatId ?? "", 160),
    itemId: truncateUtf8(src.itemId ?? "", 160),
    url: truncateUtf8(src.url ?? "/", 512),
    ts: Number.isFinite(Number(src.ts)) ? Number(src.ts) : Date.now(),
  };

  let serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, "utf8") <= MAX_PUSH_PAYLOAD_BYTES) {
    return serialized;
  }

  const shrinkOrder = [
    ["body", 1024, 512, 256, 128, 0],
    ["subtitle", 128, 64, 0],
    ["title", 128, 64, 32],
    ["url", 256, 128, 1],
  ];
  for (const [field, ...limits] of shrinkOrder) {
    for (const limit of limits) {
      payload[field] = truncateUtf8(payload[field], limit);
      serialized = JSON.stringify(payload);
      if (Buffer.byteLength(serialized, "utf8") <= MAX_PUSH_PAYLOAD_BYTES) {
        return serialized;
      }
    }
  }
  return serialized;
}

function isBlockedIpAddress(rawIp) {
  const ip = String(rawIp || "").trim().toLowerCase();
  if (!ip || ip.includes("%")) return true;
  const unwrapped = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
  const version = net.isIP(unwrapped);
  if (version === 4) {
    const octets = parseIpv4Octets(unwrapped);
    return !octets || isBlockedIpv4Octets(octets);
  }
  if (version === 6) {
    const hextets = parseIpv6Hextets(unwrapped);
    return !hextets || isBlockedIpv6Hextets(hextets);
  }
  return true;
}

function sanitizeErrorMessage(err, sensitiveEndpoint = "") {
  let msg = err instanceof Error ? err.message : String(err ?? "Unknown error");
  if (sensitiveEndpoint) {
    try {
      const parsed = new URL(sensitiveEndpoint);
      const host = parsed.hostname;
      if (msg.includes(sensitiveEndpoint)) {
        msg = msg.split(sensitiveEndpoint).join(host);
      }
      const pathAndSearch = `${parsed.pathname}${parsed.search}`;
      if (parsed.pathname && parsed.pathname.length > 1) {
        if (parsed.search && msg.includes(pathAndSearch)) {
          msg = msg.split(pathAndSearch).join("/[redacted]");
        }
        if (msg.includes(parsed.pathname)) {
          msg = msg.split(parsed.pathname).join("/[redacted]");
        }
        for (const seg of parsed.pathname.split("/").filter(Boolean)) {
          if (seg.length >= 12 || (seg.length >= 6 && /[\d_-]/.test(seg))) {
            if (msg.includes(seg)) msg = msg.split(seg).join("[redacted]");
          }
        }
      }
      if (parsed.search && parsed.search.length > 1) {
        if (msg.includes(parsed.search)) {
          msg = msg.split(parsed.search).join("?[redacted]");
        }
        for (const [k, v] of parsed.searchParams.entries()) {
          if (v && v.length >= 4) {
            const pair = `${k}=${v}`;
            if (msg.includes(pair)) msg = msg.split(pair).join(`${k}=[redacted]`);
            const encodedPair = `${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
            if (msg.includes(encodedPair)) msg = msg.split(encodedPair).join(`${k}=[redacted]`);
            if (v.length >= 8 && msg.includes(v)) msg = msg.split(v).join("[redacted]");
          }
        }
      }
    } catch {
      if (msg.includes(sensitiveEndpoint)) {
        msg = msg.split(sensitiveEndpoint).join("[endpoint]");
      }
    }
  }
  return truncateUtf8(msg.replace(/[\r\n]+/g, " ").trim() || "Unknown error", MAX_ERROR_LENGTH);
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`,
  );
  const content = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
    fs.chmodSync(filePath, 0o600);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

function toPublicSubscription(sub) {
  return {
    id: sub.id,
    deviceLabel: sub.deviceLabel || "",
    endpointHost: sub.endpointHost || "",
    userAgent: sub.userAgent || "",
    createdAt: sub.createdAt,
    updatedAt: sub.updatedAt,
    lastSentAt: sub.lastSentAt || null,
    lastError: sub.lastError || null,
  };
}

function normalizeStoredSubscription(raw) {
  if (!raw || typeof raw !== "object") return null;
  try {
    const validated = validatePushEndpoint(raw.endpoint);
    const keys = validateAndNormalizePushKeys(raw.keys);
    const nowIso = new Date().toISOString();
    return {
      id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `sub_${crypto.randomBytes(8).toString("hex")}`,
      endpoint: validated.url,
      endpointHost: validated.hostname,
      keys: {
        p256dh: keys.p256dh,
        auth: keys.auth,
      },
      deviceLabel: typeof raw.deviceLabel === "string" ? raw.deviceLabel.trim().slice(0, MAX_DEVICE_LABEL_LENGTH) : "",
      userAgent: typeof raw.userAgent === "string" ? raw.userAgent.trim().slice(0, MAX_USER_AGENT_LENGTH) : "",
      createdAt: typeof raw.createdAt === "string" && raw.createdAt ? raw.createdAt : nowIso,
      updatedAt: typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : nowIso,
      lastSentAt: typeof raw.lastSentAt === "string" && raw.lastSentAt ? raw.lastSentAt : null,
      lastError: typeof raw.lastError === "string" && raw.lastError ? raw.lastError.slice(0, MAX_ERROR_LENGTH) : null,
    };
  } catch {
    return null;
  }
}

/**
 * Create a persistent Web Push manager backed by `<stateDir>/web-push.json`.
 */
export function createWebPushManager({
  stateDir,
  logger = console,
  fetchImpl,
  dnsLookupImpl,
  subject,
  timeoutMs = DEFAULT_PUSH_TIMEOUT_MS,
} = {}) {
  if (typeof stateDir !== "string" || !stateDir.trim()) {
    throw new Error("createWebPushManager requires a non-empty stateDir");
  }
  const hasCustomFetch = fetchImpl !== undefined && fetchImpl !== globalThis.fetch;
  const effectiveFetch = fetchImpl === undefined ? globalThis.fetch : fetchImpl;
  const effectiveDnsLookup =
    typeof dnsLookupImpl === "function"
      ? dnsLookupImpl
      : hasCustomFetch
        ? null
        : (hostname, opts) => dnsLookup(hostname, opts);
  const hasExplicitSubject = subject !== undefined && subject !== null && String(subject).trim() !== "";
  const requestedSubject = hasExplicitSubject ? normalizeVapidSubject(subject) : DEFAULT_VAPID_SUBJECT;
  const resolvedTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : DEFAULT_PUSH_TIMEOUT_MS;
  const storePath = path.join(path.resolve(stateDir), WEB_PUSH_STORE_FILENAME);
  const log = logger || console;

  let state = null;
  let vapidPrivateKeyObj = null;

  const save = () => {
    atomicWriteJson(storePath, state);
  };

  const loadOrInitialize = () => {
    let loaded = null;
    let shouldSave = false;

    if (fs.existsSync(storePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(storePath, "utf8"));
        const privObj = resolvePrivateKeyObject(parsed?.vapid?.privateKey);
        const derivedPub = publicKeyBufferFromJwk(privObj.export({ format: "jwk" }));
        const storedPub = decodeBase64Url(parsed?.vapid?.publicKey, "stored VAPID publicKey");
        if (storedPub.length !== 65 || storedPub[0] !== 0x04 || !storedPub.equals(derivedPub)) {
          throw new Error("Stored VAPID key pair mismatch");
        }

        let effectiveSubject = requestedSubject;
        if (!hasExplicitSubject) {
          if (parsed.vapid.subject === LEGACY_DEFAULT_VAPID_SUBJECT) {
            effectiveSubject = DEFAULT_VAPID_SUBJECT;
            shouldSave = true;
          } else {
            try {
              effectiveSubject = normalizeVapidSubject(parsed.vapid.subject);
            } catch {
              effectiveSubject = DEFAULT_VAPID_SUBJECT;
              shouldSave = true;
            }
          }
        } else if (parsed.vapid.subject !== requestedSubject) {
          effectiveSubject = requestedSubject;
          shouldSave = true;
        }

        const rawSubs = Array.isArray(parsed?.subscriptions) ? parsed.subscriptions : [];
        const dedupedByEndpoint = new Map();
        for (const item of rawSubs) {
          const norm = normalizeStoredSubscription(item);
          if (!norm) {
            shouldSave = true;
            continue;
          }
          dedupedByEndpoint.set(norm.endpoint, norm);
        }
        if (dedupedByEndpoint.size !== rawSubs.length) {
          shouldSave = true;
        }

        loaded = {
          version: 1,
          vapid: {
            publicKey: derivedPub.toString("base64url"),
            privateKey: parsed.vapid.privateKey,
            subject: effectiveSubject,
            createdAt:
              typeof parsed.vapid.createdAt === "string" && parsed.vapid.createdAt
                ? parsed.vapid.createdAt
                : new Date().toISOString(),
          },
          subscriptions: [...dedupedByEndpoint.values()],
        };
        vapidPrivateKeyObj = privObj;

        try {
          const mode = fs.statSync(storePath).mode & 0o777;
          if (mode !== 0o600) {
            fs.chmodSync(storePath, 0o600);
          }
        } catch {
          // ignore chmod check errors on unsupported filesystems
        }
      } catch (err) {
        log.warn?.(`[web-push] invalid state file ${storePath}, regenerating VAPID keys: ${err?.message || err}`);
        loaded = null;
      }
    }

    if (!loaded) {
      const pair = generateVapidKeyPair();
      loaded = {
        version: 1,
        vapid: {
          publicKey: pair.publicKey,
          privateKey: pair.privateKey,
          subject: requestedSubject,
          createdAt: new Date().toISOString(),
        },
        subscriptions: [],
      };
      vapidPrivateKeyObj = resolvePrivateKeyObject(pair.privateKey);
      shouldSave = true;
    }

    state = loaded;
    if (shouldSave) {
      save();
    }
  };

  loadOrInitialize();

  const getSubscriptionCount = () => state.subscriptions.length;

  const getPublicConfig = () => ({
    supported: true,
    vapidPublicKey: state.vapid.publicKey,
    subscriptionCount: state.subscriptions.length,
    subscriptions: state.subscriptions.map(toPublicSubscription),
  });

  const subscribe = ({ endpoint, keys, deviceLabel = "", userAgent = "" } = {}) => {
    const validated = validatePushEndpoint(endpoint);
    const normKeys = validateAndNormalizePushKeys(keys);
    const cleanLabel = String(deviceLabel ?? "").trim().slice(0, MAX_DEVICE_LABEL_LENGTH);
    const cleanUa = String(userAgent ?? "").trim().slice(0, MAX_USER_AGENT_LENGTH);
    const nowIso = new Date().toISOString();

    const existing = state.subscriptions.find((s) => s.endpoint === validated.url);
    let record;
    if (existing) {
      existing.endpointHost = validated.hostname;
      existing.keys = { p256dh: normKeys.p256dh, auth: normKeys.auth };
      if (cleanLabel) existing.deviceLabel = cleanLabel;
      if (cleanUa) existing.userAgent = cleanUa;
      existing.updatedAt = nowIso;
      existing.lastError = null;
      record = existing;
    } else {
      record = {
        id: `sub_${crypto.randomBytes(8).toString("hex")}`,
        endpoint: validated.url,
        endpointHost: validated.hostname,
        keys: { p256dh: normKeys.p256dh, auth: normKeys.auth },
        deviceLabel: cleanLabel,
        userAgent: cleanUa,
        createdAt: nowIso,
        updatedAt: nowIso,
        lastSentAt: null,
        lastError: null,
      };
      state.subscriptions.push(record);
    }

    save();
    return toPublicSubscription(record);
  };

  const matchSubscriptions = ({ id, endpoint } = {}) => {
    const targetId = typeof id === "string" ? id.trim() : "";
    const targetEndpoint = typeof endpoint === "string" ? endpoint.trim() : "";
    if (!targetId && !targetEndpoint) return null;

    let normalizedEndpoint = targetEndpoint;
    if (targetEndpoint) {
      try {
        normalizedEndpoint = new URL(targetEndpoint).toString();
      } catch {
        normalizedEndpoint = targetEndpoint;
      }
    }

    return (sub) => {
      if (targetId && sub.id !== targetId) return false;
      if (targetEndpoint && sub.endpoint !== targetEndpoint && sub.endpoint !== normalizedEndpoint) {
        return false;
      }
      return true;
    };
  };

  const unsubscribe = ({ id, endpoint } = {}) => {
    const predicate = matchSubscriptions({ id, endpoint });
    if (!predicate) {
      return { removed: 0, subscriptionCount: state.subscriptions.length };
    }
    const before = state.subscriptions.length;
    state.subscriptions = state.subscriptions.filter((sub) => !predicate(sub));
    const removed = before - state.subscriptions.length;
    if (removed > 0) {
      save();
    }
    return { removed, subscriptionCount: state.subscriptions.length };
  };

  const sendOne = async (subSnapshot, payloadJson, sendOptions) => {
    const ttl =
      Number.isFinite(Number(sendOptions.ttl)) && Number(sendOptions.ttl) >= 0
        ? Math.floor(Number(sendOptions.ttl))
        : DEFAULT_PUSH_TTL_SECONDS;
    const urgency = VALID_URGENCY.has(sendOptions.urgency)
      ? sendOptions.urgency
      : DEFAULT_PUSH_URGENCY;

    if (typeof effectiveFetch !== "function") {
      return {
        snapshot: subSnapshot,
        ok: false,
        status: 0,
        remove: false,
        error: "fetch implementation unavailable",
      };
    }

    let validated;
    try {
      validated = validatePushEndpoint(subSnapshot.endpoint);
      if (effectiveDnsLookup && net.isIP(validated.hostname) === 0) {
        const dnsResult = await effectiveDnsLookup(validated.hostname, { all: true, verbatim: true });
        const entries = Array.isArray(dnsResult) ? dnsResult : dnsResult ? [dnsResult] : [];
        if (entries.length === 0) {
          throw createCodedError("SSRF_BLOCKED", `DNS lookup returned no addresses for ${validated.hostname}`);
        }
        for (const entry of entries) {
          const addr = typeof entry === "string" ? entry : entry?.address;
          if (!addr || isBlockedIpAddress(addr)) {
            throw createCodedError(
              "SSRF_BLOCKED",
              `Push endpoint hostname ${validated.hostname} resolved to blocked IP: ${addr || "empty"}`,
            );
          }
        }
      }
    } catch (err) {
      return {
        snapshot: subSnapshot,
        ok: false,
        status: 0,
        remove: false,
        error: sanitizeErrorMessage(err, subSnapshot.endpoint),
      };
    }

    let encryptedBody;
    let authHeader;
    try {
      encryptedBody = encryptWebPushPayload(payloadJson, subSnapshot.keys);
      authHeader = buildVapidAuthorizationHeader({
        endpoint: validated.url,
        subject: state.vapid.subject,
        publicKey: state.vapid.publicKey,
        privateKey: vapidPrivateKeyObj,
      });
    } catch (err) {
      return {
        snapshot: subSnapshot,
        ok: false,
        status: 0,
        remove: false,
        error: sanitizeErrorMessage(err, subSnapshot.endpoint),
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`Push request timed out after ${resolvedTimeoutMs}ms`));
    }, resolvedTimeoutMs);

    try {
      const response = await effectiveFetch(validated.url, {
        method: "POST",
        headers: {
          Authorization: authHeader,
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          "Content-Length": String(encryptedBody.length),
          TTL: String(ttl),
          Urgency: urgency,
        },
        body: encryptedBody,
        signal: controller.signal,
        redirect: "manual",
      });

      const status = Number(response?.status) || 0;
      if (status >= 200 && status < 300) {
        try {
          await response?.body?.cancel?.();
        } catch {
          // ignore cancel errors
        }
        return { snapshot: subSnapshot, ok: true, status, remove: false, error: null };
      }

      if (status === 404 || status === 410) {
        try {
          await response?.body?.cancel?.();
        } catch {
          // ignore cancel errors
        }
        return {
          snapshot: subSnapshot,
          ok: false,
          status,
          remove: true,
          error: `HTTP ${status} (subscription expired)`,
        };
      }

      let detail = "";
      try {
        if (typeof response?.text === "function") {
          const text = await response.text();
          if (text) detail = `: ${text}`;
        }
      } catch {
        // ignore body read failures on error responses
      }
      const statusText = response?.statusText ? ` ${response.statusText}` : "";
      return {
        snapshot: subSnapshot,
        ok: false,
        status,
        remove: false,
        error: sanitizeErrorMessage(`HTTP ${status}${statusText}${detail}`, subSnapshot.endpoint),
      };
    } catch (err) {
      return {
        snapshot: subSnapshot,
        ok: false,
        status: 0,
        remove: false,
        error: sanitizeErrorMessage(err, subSnapshot.endpoint),
      };
    } finally {
      clearTimeout(timer);
    }
  };

  const sendToTargets = async (targets, payloadInput, sendOptions = {}) => {
    const snapshots = targets.map((sub) => ({
      id: sub.id,
      endpoint: sub.endpoint,
      endpointHost: sub.endpointHost,
      keys: { ...sub.keys },
      updatedAt: sub.updatedAt,
    }));

    if (snapshots.length === 0) {
      return { sent: 0, failed: 0, removed: 0, total: 0, results: [] };
    }

    const payloadJson = buildNotificationPayload(payloadInput);
    const outcomes = await Promise.all(
      snapshots.map((snap) => sendOne(snap, payloadJson, sendOptions)),
    );

    const nowIso = new Date().toISOString();
    let sent = 0;
    let failed = 0;
    let removed = 0;
    let dirty = false;
    const idsToRemove = new Set();
    const results = [];

    for (const outcome of outcomes) {
      const snap = outcome.snapshot;
      const liveIdx = state.subscriptions.findIndex(
        (s) =>
          s.id === snap.id &&
          s.endpoint === snap.endpoint &&
          s.keys.p256dh === snap.keys.p256dh &&
          s.keys.auth === snap.keys.auth,
      );

      if (outcome.ok) {
        sent += 1;
        if (liveIdx >= 0) {
          state.subscriptions[liveIdx].lastSentAt = nowIso;
          state.subscriptions[liveIdx].lastError = null;
          dirty = true;
        }
      } else if (outcome.remove) {
        removed += 1;
        if (liveIdx >= 0) {
          idsToRemove.add(state.subscriptions[liveIdx].id);
          dirty = true;
        }
      } else {
        failed += 1;
        if (liveIdx >= 0) {
          state.subscriptions[liveIdx].lastError = outcome.error;
          dirty = true;
        }
      }

      results.push({
        id: snap.id,
        endpointHost: snap.endpointHost,
        ok: outcome.ok,
        status: outcome.status,
        removed: outcome.remove,
        error: outcome.error,
      });
    }

    if (idsToRemove.size > 0) {
      state.subscriptions = state.subscriptions.filter((s) => !idsToRemove.has(s.id));
    }

    if (dirty) {
      try {
        save();
      } catch (err) {
        log.warn?.(`[web-push] failed to persist subscription status: ${err?.message || err}`);
      }
    }

    return {
      sent,
      failed,
      removed,
      total: snapshots.length,
      results,
    };
  };

  const notify = async (payload = {}, options = {}) => {
    try {
      return await sendToTargets(state.subscriptions, payload, options);
    } catch (err) {
      log.warn?.(`[web-push] notify failed: ${err?.message || err}`);
      return { sent: 0, failed: state.subscriptions.length, removed: 0, total: state.subscriptions.length, results: [] };
    }
  };

  const sendTest = async ({ id, endpoint, title, subtitle, body, chatId, itemId, url } = {}, options = {}) => {
    const predicate = matchSubscriptions({ id, endpoint });
    const targets = predicate ? state.subscriptions.filter(predicate) : state.subscriptions;
    const payload = {
      title: title || "Agent Workbench 测试推送",
      subtitle: subtitle || "",
      body: body || "Web Push 通知通道已就绪",
      chatId: chatId || "",
      itemId: itemId || "",
      url: url || "/",
    };
    try {
      return await sendToTargets(targets, payload, options);
    } catch (err) {
      log.warn?.(`[web-push] sendTest failed: ${err?.message || err}`);
      return { sent: 0, failed: targets.length, removed: 0, total: targets.length, results: [] };
    }
  };

  return {
    storePath,
    getSubscriptionCount,
    getPublicConfig,
    subscribe,
    unsubscribe,
    notify,
    sendTest,
  };
}
