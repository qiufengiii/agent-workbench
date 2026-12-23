/**
 * Security & validation helpers for the read-only Standard Hooks Manager.
 *
 * - Exact & trailing-wildcard event matching over STANDARD_HOOK_EVENTS.
 * - Recursive content stripping (fail-closed unless content permission granted).
 * - Plugin-relative command containment with symlink realpath verification.
 * - Webhook URL policy: plaintext HTTP only on 127.0.0.1 / ::1 / localhost;
 *   HTTPS required elsewhere with private / link-local / reserved IP blocking.
 *
 * Pure Node.js 22+ ESM — zero external dependencies.
 */

import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export const STANDARD_HOOK_EVENTS = Object.freeze([
  "session.created",
  "session.turn.started",
  "session.turn.completed",
  "session.turn.failed",
  "session.turn.interrupted",
  "session.request.opened",
  "session.request.closed",
  "session.context.compacted",
  "session.message.sending",
  "session.message.delivered",
  "session.message.failed",
  "quota.low",
  "quota.reset",
  "hook.test",
]);

export const STANDARD_HOOK_EVENT_SET = new Set(STANDARD_HOOK_EVENTS);
export const MIN_HOOK_TIMEOUT_MS = 1_000;
export const MAX_HOOK_TIMEOUT_MS = 60_000;
export const DEFAULT_HOOK_TIMEOUT_MS = 5_000;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const EVENT_SEGMENT_RE = /^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/;
const CONTENT_FIELD_NAMES = new Set([
  "content",
  "text",
  "body",
  "prompt",
  "output",
  "thinking",
  "thinkingText",
  "streamingText",
  "liveStreamingText",
  "liveThinkingText",
  "messages",
  "rawContent",
  "transcript",
  "diff",
  "patch",
]);

export class HookError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "HookError";
    this.code = code;
    Object.assign(this, extra);
  }
}

export function clampHookTimeoutMs(raw, fallback = DEFAULT_HOOK_TIMEOUT_MS) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(MAX_HOOK_TIMEOUT_MS, Math.max(MIN_HOOK_TIMEOUT_MS, Math.round(num)));
}

export function normalizeHookEventPattern(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "*") return "*";
  if (trimmed.endsWith(".*")) {
    const prefix = trimmed.slice(0, -2);
    return EVENT_SEGMENT_RE.test(prefix) ? trimmed : "";
  }
  return STANDARD_HOOK_EVENT_SET.has(trimmed) ? trimmed : "";
}

export function matchesHookEvent(pattern, eventType) {
  if (!pattern || !eventType) return false;
  if (pattern === "*") return STANDARD_HOOK_EVENT_SET.has(eventType);
  if (pattern === eventType) return true;
  if (pattern.endsWith(".*")) {
    const prefix = pattern.slice(0, -1); // keep trailing dot
    return eventType.startsWith(prefix) && eventType.length > prefix.length;
  }
  return false;
}

export function stripContentFields(value, seen = new WeakSet()) {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) return null;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => stripContentFields(item, seen));
    }
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (CONTENT_FIELD_NAMES.has(key)) continue;
      out[key] = stripContentFields(val, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function normalizeHostname(rawHostname) {
  const clean = String(rawHostname || "").trim().toLowerCase();
  return clean.startsWith("[") && clean.endsWith("]") ? clean.slice(1, -1) : clean;
}

export function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(normalizeHostname(hostname));
}

function parseIpv4Octets(ip) {
  const parts = String(ip || "").split(".");
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isBlockedIpv4Octets(o) {
  if (!o) return true;
  const [a, b, c] = o;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function expandIpv6Bytes(rawIp) {
  const ip = normalizeHostname(rawIp);
  if (!ip || ip.includes("%")) return null;
  let working = ip;
  const lastColon = working.lastIndexOf(":");
  if (lastColon >= 0 && working.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4Octets(working.slice(lastColon + 1));
    if (!v4) return null;
    const h1 = ((v4[0] << 8) | v4[1]).toString(16);
    const h2 = ((v4[2] << 8) | v4[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${h1}:${h2}`;
  }
  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (halves.length === 2 && missing < 0) return null;
  if (halves.length === 1 && left.length !== 8) return null;
  const groups = [...left, ...Array(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    if (!/^[0-9a-f]{1,4}$/i.test(groups[i])) return null;
    const value = Number.parseInt(groups[i], 16);
    bytes[i * 2] = (value >> 8) & 0xff;
    bytes[i * 2 + 1] = value & 0xff;
  }
  return bytes;
}

export function isBlockedNonLoopbackIp(rawIp) {
  const ip = normalizeHostname(rawIp);
  const family = net.isIP(ip);
  if (family === 4) {
    return isBlockedIpv4Octets(parseIpv4Octets(ip));
  }
  if (family === 6) {
    const b = expandIpv6Bytes(ip);
    if (!b) return true;
    const isPrefixZero = (end) => {
      for (let i = 0; i < end; i += 1) if (b[i] !== 0) return false;
      return true;
    };
    if (isPrefixZero(16)) return true; // ::
    if (isPrefixZero(15) && b[15] === 1) return true; // ::1
    if (isPrefixZero(10) && b[10] === 0xff && b[11] === 0xff) {
      return isBlockedIpv4Octets([b[12], b[13], b[14], b[15]]); // ::ffff:0:0/96
    }
    if (isPrefixZero(12)) {
      return isBlockedIpv4Octets([b[12], b[13], b[14], b[15]]); // ::/96
    }
    if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b.slice(4, 12).every((x) => x === 0)) {
      return isBlockedIpv4Octets([b[12], b[13], b[14], b[15]]); // NAT64 64:ff9b::/96
    }
    if ((b[0] & 0xfe) === 0xfc) return true; // fc00::/7 ULA
    if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
    if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return true; // fec0::/10 site-local
    if (b[0] === 0xff) return true; // ff00::/8 multicast
    if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // 2001:db8::/32
    return false;
  }
  return true;
}

export function validateWebhookUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new HookError("INVALID_WEBHOOK_URL", `Invalid webhook URL: "${rawUrl}"`, {
      statusCode: 400,
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HookError("INVALID_WEBHOOK_PROTOCOL", `Unsupported webhook protocol: ${parsed.protocol}`, {
      statusCode: 400,
    });
  }
  if (parsed.username || parsed.password) {
    throw new HookError("INVALID_WEBHOOK_URL", "Webhook URLs must not contain embedded credentials", {
      statusCode: 400,
    });
  }
  const hostname = normalizeHostname(parsed.hostname);
  const loopback = isLoopbackHost(hostname);
  if (parsed.protocol === "http:" && !loopback) {
    throw new HookError(
      "HTTPS_REQUIRED",
      `Plaintext HTTP webhooks are only allowed on 127.0.0.1, ::1, or localhost (got "${hostname}")`,
      { statusCode: 400 },
    );
  }
  if (!loopback && net.isIP(hostname) !== 0 && isBlockedNonLoopbackIp(hostname)) {
    throw new HookError(
      "BLOCKED_PRIVATE_IP",
      `Webhook target IP "${hostname}" is private, link-local, or reserved`,
      { statusCode: 400 },
    );
  }
  return { url: parsed, hostname, loopback };
}

export function resolvePluginCommandPath(pluginDir, rawCommand) {
  if (typeof rawCommand !== "string" || !rawCommand.trim()) {
    throw new HookError("INVALID_HOOK_COMMAND", "Hook command must be a non-empty relative path", {
      statusCode: 400,
    });
  }
  if (rawCommand.includes("\0")) {
    throw new HookError("INVALID_HOOK_COMMAND", "Hook command must not contain null bytes", {
      statusCode: 400,
    });
  }
  const trimmed = rawCommand.trim();
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    throw new HookError(
      "COMMAND_PATH_ESCAPE",
      `Hook command must be relative to the plugin directory (got "${trimmed}")`,
      { statusCode: 400 },
    );
  }
  const absPluginDir = path.resolve(pluginDir);
  const candidate = path.resolve(absPluginDir, trimmed);
  const lexRel = path.relative(absPluginDir, candidate);
  if (!lexRel || lexRel.startsWith("..") || path.isAbsolute(lexRel)) {
    throw new HookError(
      "COMMAND_PATH_ESCAPE",
      `Hook command escapes plugin directory: "${trimmed}"`,
      { statusCode: 400 },
    );
  }
  let realPluginDir;
  let realCommand;
  try {
    realPluginDir = fs.realpathSync(absPluginDir);
    realCommand = fs.realpathSync(candidate);
  } catch (err) {
    throw new HookError(
      "HOOK_COMMAND_NOT_FOUND",
      `Hook command could not be resolved: "${trimmed}" (${err?.code || err?.message})`,
      { statusCode: 400 },
    );
  }
  const realRel = path.relative(realPluginDir, realCommand);
  if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
    throw new HookError(
      "COMMAND_PATH_ESCAPE",
      `Hook command symlink escapes plugin directory: "${trimmed}"`,
      { statusCode: 400 },
    );
  }
  const stat = fs.statSync(realCommand);
  if (!stat.isFile()) {
    throw new HookError("INVALID_HOOK_COMMAND", `Hook command is not a regular file: "${trimmed}"`, {
      statusCode: 400,
    });
  }
  return { realPluginDir, realCommand };
}

export function buildSafeHookEnv(extra = {}) {
  const env = {};
  for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "NODE_ENV"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}
