import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import zlib from "node:zlib";
import { promisify } from "node:util";
import { SESSION_COOKIE_NAME } from "./remote-auth.mjs";

const gunzipAsync = promisify(zlib.gunzip);
const inflateAsync = promisify(zlib.inflate);
const inflateRawAsync = promisify(zlib.inflateRaw);
const brotliDecompressAsync = promisify(zlib.brotliDecompress);

export const BROWSER_PROXY_ROOT = "/api/browser-proxy";
export const BROWSER_PROXY_PREFIX = "/api/browser-proxy/";
export const PREVIEW_PROXY_PREFIX = "/api/preview-proxy/";
export const DEFAULT_BROWSER_PROXY_TIMEOUT_MS = 20_000;
const MAX_REWRITE_BYTES = 4 * 1024 * 1024;
const HOP_HEADER_NAME = "x-workbench-browser-proxy-hop";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

const STRIPPED_REQUEST_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "http2-settings",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "forwarded",
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  "x-frame-options",
  "content-security-policy",
  "content-security-policy-report-only",
  "cross-origin-embedder-policy",
  "cross-origin-opener-policy",
  "cross-origin-resource-policy",
  "strict-transport-security",
  "clear-site-data",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const NON_HTML_ASSET_EXT_RE =
  /\.(?:js|mjs|cjs|css|json|map|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|mp4|webm|ogg|mp3|wav|m4a|pdf|zip|gz|br|wasm|xml|txt)$/i;

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

const UNPROXIABLE_SCHEME_RE = /^(?:data|blob|javascript|mailto|tel|about|vbscript|file|ws|wss):/i;

function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function decodeHtmlAttrValue(raw) {
  return String(raw ?? "")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function encodeHtmlAttrValue(raw, quoteChar = '"') {
  const s = String(raw ?? "").replace(/&/g, "&amp;");
  if (quoteChar === "'") {
    return s.replace(/'/g, "&#39;");
  }
  return s.replace(/"/g, "&quot;");
}

export function unwrapIpv6Host(hostname) {
  const s = String(hostname || "").trim();
  if (s.startsWith("[") && s.endsWith("]")) {
    return s.slice(1, -1);
  }
  return s;
}

export function isLocalOrLoopbackHostname(hostname) {
  const raw = unwrapIpv6Host(String(hostname || "").trim().toLowerCase());
  if (!raw) return false;
  if (raw === "localhost" || raw === "127.0.0.1" || raw === "::1" || raw === "::ffff:127.0.0.1" || raw === "0.0.0.0") {
    return true;
  }
  if (raw.endsWith(".localhost")) return true;
  return /^127\.(?:\d{1,3})\.(?:\d{1,3})\.(?:\d{1,3})$/.test(raw);
}

export function formatProxyHostPort(hostPort) {
  const clean = String(hostPort || "").trim().toLowerCase();
  if (!clean) return "";
  if (clean.startsWith("[")) {
    return encodeURIComponent(clean);
  }
  return clean;
}

export function validateHostPort(scheme, rawHostPort) {
  if (scheme !== "http" && scheme !== "https") {
    return { ok: false, error: "Only http and https schemes are supported" };
  }
  const rawSegment = String(rawHostPort || "");
  if (!rawSegment || /[\u0000-\u001f\u007f\s;"'<>\\]/.test(rawSegment)) {
    return { ok: false, error: "Invalid host segment" };
  }
  let decoded = "";
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return { ok: false, error: "Malformed percent-encoding in host" };
  }
  if (!decoded || /[\u0000-\u001f\u007f\s@/?#\\;"'<>]/.test(decoded)) {
    return { ok: false, error: "Invalid characters in host" };
  }

  let hostPart = decoded;
  let explicitPort = "";
  if (decoded.startsWith("[")) {
    const m = decoded.match(/^(\[[0-9a-fA-F:.]+\])(?::(\d+))?$/);
    if (!m) {
      return { ok: false, error: "Invalid IPv6 hostPort" };
    }
    hostPart = m[1];
    explicitPort = m[2] || "";
  } else {
    const colonIdx = decoded.indexOf(":");
    if (colonIdx >= 0) {
      if (decoded.indexOf(":", colonIdx + 1) >= 0) {
        return { ok: false, error: "Invalid hostPort syntax" };
      }
      hostPart = decoded.slice(0, colonIdx);
      explicitPort = decoded.slice(colonIdx + 1);
      if (!/^\d+$/.test(explicitPort)) {
        return { ok: false, error: "Invalid port number" };
      }
    }
    if (!hostPart || hostPart.startsWith(".") || hostPart.endsWith(".") || hostPart.includes("..")) {
      return { ok: false, error: "Invalid hostname" };
    }
  }

  if (explicitPort) {
    const portNum = Number(explicitPort);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { ok: false, error: "Port out of valid range (1-65535)" };
    }
  }

  let parsed;
  try {
    parsed = new URL(`${scheme}://${decoded}/`);
  } catch {
    return { ok: false, error: "Unable to parse target host" };
  }

  if (
    parsed.protocol !== `${scheme}:` ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    return { ok: false, error: "Invalid target authority" };
  }

  const effectivePort = parsed.port ? Number(parsed.port) : scheme === "https" ? 443 : 80;
  if (!Number.isInteger(effectivePort) || effectivePort < 1 || effectivePort > 65535) {
    return { ok: false, error: "Invalid effective port" };
  }

  return {
    ok: true,
    scheme,
    rawSegment,
    decodedHostPort: decoded,
    canonicalHost: parsed.host,
    canonicalHostSegment: formatProxyHostPort(parsed.host),
    hostname: unwrapIpv6Host(parsed.hostname),
    urlHostname: parsed.hostname,
    port: effectivePort,
    origin: parsed.origin,
  };
}

export function buildCanonicalProxyUrl(rawTargetUrl, { currentOrigin = "", activeProxyPrefix = "" } = {}) {
  let parsed;
  try {
    parsed = rawTargetUrl instanceof URL ? rawTargetUrl : new URL(String(rawTargetUrl || "").trim());
  } catch {
    return null;
  }
  const scheme = parsed.protocol.slice(0, -1).toLowerCase();
  if (scheme !== "http" && scheme !== "https") return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;

  const pathname = parsed.pathname || "/";
  const suffix = `${pathname.startsWith("/") ? pathname : `/${pathname}`}${parsed.search || ""}${parsed.hash || ""}`;
  if (currentOrigin && activeProxyPrefix && parsed.origin === currentOrigin) {
    return `${activeProxyPrefix}${suffix}`;
  }
  const hostSeg = formatProxyHostPort(parsed.host);
  return `${BROWSER_PROXY_PREFIX}${scheme}/${hostSeg}${suffix}`;
}

export function parseBrowserProxyRoute(pathname, search = "") {
  const cleanPath = String(pathname || "");
  if (cleanPath === BROWSER_PROXY_ROOT || cleanPath === BROWSER_PROXY_PREFIX) {
    return { kind: "entry", search: String(search || "") };
  }
  if (!cleanPath.startsWith(BROWSER_PROXY_PREFIX)) {
    return null;
  }
  const match = cleanPath.match(/^\/api\/browser-proxy\/([^/]+)\/([^/]+)(\/.*)?$/);
  if (!match) {
    return { kind: "invalid", error: "Invalid browser proxy route format" };
  }
  const scheme = match[1];
  const rawHostSegment = match[2];
  const subPath = match[3] || "";

  if (scheme !== "http" && scheme !== "https") {
    return { kind: "invalid", error: `Unsupported proxy scheme: ${scheme} (only lowercase http/https allowed)` };
  }

  const hostCheck = validateHostPort(scheme, rawHostSegment);
  if (!hostCheck.ok) {
    return { kind: "invalid", error: hostCheck.error };
  }

  const normalizedPath = subPath || "/";
  const activeProxyPrefix = `${BROWSER_PROXY_PREFIX}${scheme}/${rawHostSegment}`;
  const targetUrl = `${hostCheck.origin}${normalizedPath}${search || ""}`;

  return {
    kind: "proxy",
    scheme,
    rawHostSegment,
    subPath,
    needsTrailingSlashRedirect: subPath === "",
    hostInfo: hostCheck,
    activeProxyPrefix,
    canonicalProxyPrefix: `${BROWSER_PROXY_PREFIX}${scheme}/${hostCheck.canonicalHostSegment}`,
    targetUrl,
    upstreamPath: `${normalizedPath}${search || ""}`,
  };
}

export function resolveBrowserProxyLogicalUrl(rawUrl) {
  const clean = String(rawUrl || "").trim();
  if (!clean) return "";
  let parsed;
  try {
    parsed = clean.startsWith("/") ? new URL(clean, "http://127.0.0.1") : new URL(clean);
  } catch {
    return "";
  }
  const route = parseBrowserProxyRoute(parsed.pathname, parsed.search);
  if (!route || route.kind !== "proxy") return "";
  return `${route.targetUrl}${parsed.hash || ""}`;
}

export function isNoProxyMatch(hostname, port, noProxyEnv = "") {
  const cleanHost = unwrapIpv6Host(String(hostname || "").trim().toLowerCase());
  if (!cleanHost) return true;
  if (isLocalOrLoopbackHostname(cleanHost)) return true;

  const raw = String(noProxyEnv || "").trim();
  if (!raw) return false;
  const entries = raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  for (const entry of entries) {
    if (entry === "*") return true;
    let entryHost = entry;
    let entryPort = "";
    if (entry.startsWith("[")) {
      const m = entry.match(/^\[([^\]]+)\](?::(\d+))?$/);
      if (!m) continue;
      entryHost = m[1];
      entryPort = m[2] || "";
    } else {
      const idx = entry.lastIndexOf(":");
      if (idx > 0 && /^\d+$/.test(entry.slice(idx + 1))) {
        entryHost = entry.slice(0, idx);
        entryPort = entry.slice(idx + 1);
      }
    }
    if (entryPort && String(port || "") !== entryPort) continue;
    const normalized = entryHost.replace(/^\.+/, "");
    if (!normalized) continue;
    if (cleanHost === normalized || cleanHost.endsWith(`.${normalized}`)) {
      return true;
    }
  }
  return false;
}

export function resolveEnvProxyUrl(scheme, hostname, port, env = process.env) {
  if (isLocalOrLoopbackHostname(hostname)) return null;
  const noProxy = env.NO_PROXY || env.no_proxy || "";
  if (isNoProxyMatch(hostname, port, noProxy)) return null;

  const rawProxy =
    scheme === "https"
      ? env.HTTPS_PROXY || env.https_proxy || ""
      : env.HTTP_PROXY || env.http_proxy || "";
  const trimmed = String(rawProxy || "").trim();
  if (!trimmed) return null;

  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed;
  } catch {
    return null;
  }
}

function extractDomainHostname(candidate) {
  const s = String(candidate || "").trim().toLowerCase();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) {
    try {
      return unwrapIpv6Host(new URL(s).hostname).toLowerCase();
    } catch {
      return "";
    }
  }
  const withoutSlash = s.split("/")[0];
  if (withoutSlash.startsWith("[")) {
    const m = withoutSlash.match(/^\[([^\]]+)\]/);
    return m ? m[1] : "";
  }
  return withoutSlash.split(":")[0];
}

export function resolveLocalhostPreviewUpstream(targetHostname, resourceManager) {
  const cleanHost = unwrapIpv6Host(String(targetHostname || "").trim().toLowerCase());
  if (!cleanHost || !cleanHost.endsWith(".localhost")) return null;
  if (!resourceManager || typeof resourceManager.listPreviewServers !== "function") return null;

  let servers = [];
  try {
    servers = resourceManager.listPreviewServers() || [];
  } catch {
    return null;
  }

  for (const srv of servers) {
    if (!srv || (srv.status !== "running" && srv.status !== "starting")) continue;
    const candidates = new Set();
    const dom = extractDomainHostname(srv.domain);
    if (dom) candidates.add(dom);
    const urlHost = extractDomainHostname(srv.url);
    if (urlHost) candidates.add(urlHost);
    const alias = String(srv.portlessAlias || "").trim().toLowerCase();
    if (alias) {
      candidates.add(alias.endsWith(".localhost") ? alias : `${alias}.localhost`);
    }
    if (!candidates.has(cleanHost)) continue;

    let connectScheme = "http";
    let connectHost = "127.0.0.1";
    let connectPort = Number(srv.port || 0);
    if (srv.localUrl) {
      try {
        const localParsed = new URL(String(srv.localUrl));
        connectScheme = localParsed.protocol === "https:" ? "https" : "http";
        const lh = unwrapIpv6Host(localParsed.hostname);
        if (lh && lh !== "0.0.0.0") {
          connectHost = lh;
        }
        if (localParsed.port) {
          connectPort = Number(localParsed.port);
        } else if (!connectPort) {
          connectPort = connectScheme === "https" ? 443 : 80;
        }
      } catch {
        // Fallback to srv.port
      }
    }
    if (!Number.isInteger(connectPort) || connectPort < 1 || connectPort > 65535) continue;
    return {
      serverId: srv.id || "",
      scheme: connectScheme,
      hostname: connectHost,
      port: connectPort,
    };
  }
  return null;
}

export function rewriteLocationHeader(rawLocation, { targetUrl, currentOrigin, activeProxyPrefix }) {
  const clean = String(rawLocation || "").trim();
  if (!clean) return clean;
  if (clean.startsWith(BROWSER_PROXY_PREFIX) || clean.startsWith(PREVIEW_PROXY_PREFIX)) {
    return clean;
  }
  if (UNPROXIABLE_SCHEME_RE.test(clean)) {
    return clean;
  }
  try {
    const resolved = new URL(clean, targetUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return clean;
    }
    return buildCanonicalProxyUrl(resolved, { currentOrigin, activeProxyPrefix }) || clean;
  } catch {
    return clean;
  }
}

export function rewriteSetCookieHeader(setCookieValue, { activeProxyPrefix, isClientHttps = false }) {
  const list = Array.isArray(setCookieValue) ? setCookieValue : setCookieValue ? [String(setCookieValue)] : [];
  const out = [];
  const basePath = activeProxyPrefix.endsWith("/") ? activeProxyPrefix : `${activeProxyPrefix}/`;

  for (const rawCookie of list) {
    const cookieStr = String(rawCookie || "").trim();
    if (!cookieStr) continue;
    const parts = cookieStr.split(";");
    const nameValue = parts[0].trim();
    if (!nameValue) continue;

    const eqIdx = nameValue.indexOf("=");
    const cookieName = (eqIdx >= 0 ? nameValue.slice(0, eqIdx) : nameValue).trim();
    if (cookieName === SESSION_COOKIE_NAME) {
      // Never allow proxied third-party sites to overwrite the workbench auth session cookie
      continue;
    }

    let originalPath = "";
    const keptAttrs = [];

    for (let i = 1; i < parts.length; i++) {
      const attr = parts[i].trim();
      if (!attr) continue;
      const attrEq = attr.indexOf("=");
      const attrName = (attrEq >= 0 ? attr.slice(0, attrEq) : attr).trim().toLowerCase();
      const attrVal = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : "";

      if (attrName === "domain") {
        continue;
      }
      if (attrName === "secure") {
        if (isClientHttps) keptAttrs.push("Secure");
        continue;
      }
      if (attrName === "samesite") {
        const lowerVal = attrVal.toLowerCase();
        if (lowerVal === "strict" || lowerVal === "none") {
          keptAttrs.push("SameSite=Lax");
        } else if (attrVal) {
          keptAttrs.push(`SameSite=${attrVal}`);
        } else {
          keptAttrs.push("SameSite=Lax");
        }
        continue;
      }
      if (attrName === "path") {
        originalPath = attrVal;
        continue;
      }
      keptAttrs.push(attr);
    }

    let rewrittenPath = basePath;
    if (originalPath) {
      if (originalPath.startsWith(BROWSER_PROXY_PREFIX)) {
        rewrittenPath = originalPath;
      } else if (originalPath.startsWith("/")) {
        try {
          const normalized = new URL(originalPath, "http://cookie.local").pathname || "/";
          rewrittenPath = normalized === "/" ? basePath : `${activeProxyPrefix}${normalized}`;
        } catch {
          rewrittenPath = basePath;
        }
      }
    }

    keptAttrs.push(`Path=${rewrittenPath}`);
    out.push([nameValue, ...keptAttrs].join("; "));
  }

  return out;
}

export function stripWorkbenchSessionCookie(cookieHeader) {
  const raw = String(cookieHeader || "");
  if (!raw) return "";
  const kept = raw
    .split(";")
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const eqIdx = part.indexOf("=");
      const name = (eqIdx >= 0 ? part.slice(0, eqIdx) : part).trim();
      return name !== SESSION_COOKIE_NAME;
    });
  return kept.join("; ");
}

function shouldRewriteUrlString(rawUrl, { rewriteRelative = false } = {}) {
  const t = String(rawUrl ?? "").trim();
  if (!t) return false;
  if (t.startsWith("#")) return false;
  if (t.startsWith(BROWSER_PROXY_PREFIX) || t.startsWith(PREVIEW_PROXY_PREFIX)) return false;
  if (UNPROXIABLE_SCHEME_RE.test(t)) return false;
  if (/^https?:\/\//i.test(t)) return true;
  if (t.startsWith("//")) return true;
  if (t.startsWith("/")) return true;
  if (rewriteRelative) return true;
  // Clamp relative traversal paths so `../../foo` cannot escape `/api/browser-proxy/<scheme>/<host>/`
  if (/(?:^|\/)\.\.(?:\/|$)/.test(t)) return true;
  return false;
}

function rewriteSingleUrl(rawUrl, { baseUrl, currentOrigin, activeProxyPrefix, rewriteRelative = false }) {
  const orig = String(rawUrl ?? "");
  const trimmed = orig.trim();
  if (!shouldRewriteUrlString(trimmed, { rewriteRelative })) {
    return { value: orig, changed: false };
  }
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return { value: orig, changed: false };
    }
    const proxied = buildCanonicalProxyUrl(resolved, { currentOrigin, activeProxyPrefix });
    if (!proxied || proxied === trimmed) {
      return { value: orig, changed: false };
    }
    return { value: proxied, changed: true };
  } catch {
    return { value: orig, changed: false };
  }
}

export function rewriteSrcset(srcsetValue, ctx) {
  const raw = String(srcsetValue ?? "");
  if (!raw.trim()) return { value: raw, changed: false };

  let changed = false;
  let i = 0;
  const len = raw.length;
  const parts = [];

  while (i < len) {
    // Leading whitespace / commas
    const wsStart = i;
    while (i < len && (raw[i] === " " || raw[i] === "\t" || raw[i] === "\r" || raw[i] === "\n" || raw[i] === ",")) {
      i++;
    }
    if (i > wsStart) parts.push(raw.slice(wsStart, i));
    if (i >= len) break;

    // URL token: non-whitespace characters; if it ends with `,` (and isn't data:), trailing `,` is candidate separator
    const urlStart = i;
    while (i < len && raw[i] !== " " && raw[i] !== "\t" && raw[i] !== "\r" && raw[i] !== "\n") {
      i++;
    }
    let urlToken = raw.slice(urlStart, i);
    let trailingComma = "";
    if (!/^data:/i.test(urlToken) && urlToken.endsWith(",")) {
      trailingComma = ",";
      urlToken = urlToken.slice(0, -1);
    }

    const res = rewriteSingleUrl(urlToken, ctx);
    if (res.changed) changed = true;
    parts.push(res.value);
    if (trailingComma) {
      parts.push(trailingComma);
      continue;
    }

    // Optional descriptor until next comma
    const descStart = i;
    let inParens = 0;
    while (i < len) {
      const ch = raw[i];
      if (ch === "(") inParens++;
      else if (ch === ")" && inParens > 0) inParens--;
      else if (ch === "," && inParens === 0) break;
      i++;
    }
    if (i > descStart) {
      parts.push(raw.slice(descStart, i));
    }
  }

  return { value: parts.join(""), changed };
}

export function rewriteCss(cssText, { targetUrl, currentOrigin, activeProxyPrefix }) {
  const src = String(cssText ?? "");
  if (!src) return src;
  const ctx = { baseUrl: targetUrl, currentOrigin, activeProxyPrefix, rewriteRelative: false };

  // 1. Rewrite url(...) references
  let out = src.replace(
    /url\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^)"'\s]+))\s*\)/gi,
    (match, dq, sq, bare) => {
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : "";
      const rawVal = dq !== undefined ? dq : sq !== undefined ? sq : bare;
      const trimmed = String(rawVal || "").trim();
      if (!trimmed || /^data:/i.test(trimmed) || /^#/.test(trimmed)) return match;
      const res = rewriteSingleUrl(trimmed, ctx);
      if (!res.changed) return match;
      const needsQuote = quote || /[\s"'()]/.test(res.value);
      const q = quote || (needsQuote ? '"' : "");
      return `url(${q}${res.value}${q})`;
    },
  );

  // 2. Rewrite string-form @import "..." or @import '...'
  out = out.replace(/(@import\s+)(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')/gi, (match, prefix, dq, sq) => {
    const quote = dq !== undefined ? '"' : "'";
    const rawVal = dq !== undefined ? dq : sq;
    const trimmed = String(rawVal || "").trim();
    if (!trimmed || /^data:/i.test(trimmed)) return match;
    const res = rewriteSingleUrl(trimmed, ctx);
    if (!res.changed) return match;
    return `${prefix}${quote}${res.value}${quote}`;
  });

  return out;
}

const URL_ATTR_NAMES = new Set(["href", "src", "action", "poster"]);

function rewriteTagAttributes(tagNameLower, attrString, ctx) {
  if (!attrString) return { attrString: "", shouldDropTag: false };

  // Parse attributes preserving order & formatting
  const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  const parsedAttrs = [];
  let m;
  while ((m = attrRe.exec(attrString)) !== null) {
    const rawName = m[1];
    const nameLower = rawName.toLowerCase();
    let quote = "";
    let hasValue = false;
    let rawVal = "";
    if (m[2] !== undefined) {
      hasValue = true;
      quote = '"';
      rawVal = m[2];
    } else if (m[3] !== undefined) {
      hasValue = true;
      quote = "'";
      rawVal = m[3];
    } else if (m[4] !== undefined) {
      hasValue = true;
      quote = "";
      rawVal = m[4];
    }
    parsedAttrs.push({
      rawName,
      nameLower,
      hasValue,
      quote,
      rawVal,
      decodedVal: hasValue ? decodeHtmlAttrValue(rawVal) : "",
    });
  }

  // Drop restrictive <meta http-equiv="Content-Security-Policy"|"X-Frame-Options">
  if (tagNameLower === "meta") {
    const httpEquivAttr = parsedAttrs.find((a) => a.nameLower === "http-equiv");
    if (httpEquivAttr) {
      const equiv = httpEquivAttr.decodedVal.trim().toLowerCase();
      if (
        equiv === "content-security-policy" ||
        equiv === "content-security-policy-report-only" ||
        equiv === "x-frame-options"
      ) {
        return { attrString: "", shouldDropTag: true };
      }
      if (equiv === "refresh") {
        const contentAttr = parsedAttrs.find((a) => a.nameLower === "content");
        if (contentAttr && contentAttr.hasValue) {
          const updated = contentAttr.decodedVal.replace(
            /(;\s*url\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s;]+))/i,
            (full, pfx, dq, sq, bare) => {
              const q = dq !== undefined ? '"' : sq !== undefined ? "'" : "";
              const val = dq !== undefined ? dq : sq !== undefined ? sq : bare;
              const rewritten = rewriteSingleUrl(val, { ...ctx, rewriteRelative: true });
              if (!rewritten.changed) return full;
              return `${pfx}${q}${rewritten.value}${q}`;
            },
          );
          if (updated !== contentAttr.decodedVal) {
            contentAttr.decodedVal = updated;
            contentAttr.rawVal = encodeHtmlAttrValue(updated, contentAttr.quote || '"');
            if (!contentAttr.quote) contentAttr.quote = '"';
          }
        }
      }
    }
  }

  let anyUrlRewritten = false;
  const isBaseTag = tagNameLower === "base";

  for (const attr of parsedAttrs) {
    if (!attr.hasValue) continue;
    if (URL_ATTR_NAMES.has(attr.nameLower)) {
      const res = rewriteSingleUrl(attr.decodedVal, {
        ...ctx,
        rewriteRelative: isBaseTag || ctx.hasCustomBase,
      });
      if (res.changed) {
        anyUrlRewritten = true;
        const q = attr.quote || '"';
        attr.quote = q;
        attr.decodedVal = res.value;
        attr.rawVal = encodeHtmlAttrValue(res.value, q);
      }
    } else if (attr.nameLower === "srcset") {
      const res = rewriteSrcset(attr.decodedVal, {
        ...ctx,
        rewriteRelative: ctx.hasCustomBase,
      });
      if (res.changed) {
        anyUrlRewritten = true;
        const q = attr.quote || '"';
        attr.quote = q;
        attr.decodedVal = res.value;
        attr.rawVal = encodeHtmlAttrValue(res.value, q);
      }
    } else if (attr.nameLower === "style" && /url\s*\(/i.test(attr.decodedVal)) {
      const rewrittenStyle = rewriteCss(attr.decodedVal, {
        targetUrl: ctx.baseUrl,
        currentOrigin: ctx.currentOrigin,
        activeProxyPrefix: ctx.activeProxyPrefix,
      });
      if (rewrittenStyle !== attr.decodedVal) {
        const q = attr.quote || '"';
        attr.quote = q;
        attr.decodedVal = rewrittenStyle;
        attr.rawVal = encodeHtmlAttrValue(rewrittenStyle, q);
      }
    }
  }

  // Strip integrity attribute on rewritten resources (and proxied link stylesheets/scripts) to avoid SRI failures
  const shouldStripIntegrity = anyUrlRewritten || tagNameLower === "link" || tagNameLower === "script";
  const finalAttrs = [];
  for (const attr of parsedAttrs) {
    if (shouldStripIntegrity && attr.nameLower === "integrity") {
      continue;
    }
    if (!attr.hasValue) {
      finalAttrs.push(attr.rawName);
    } else if (attr.quote) {
      finalAttrs.push(`${attr.rawName}=${attr.quote}${attr.rawVal}${attr.quote}`);
    } else {
      finalAttrs.push(`${attr.rawName}=${attr.rawVal}`);
    }
  }

  return {
    attrString: finalAttrs.length ? ` ${finalAttrs.join(" ")}` : "",
    shouldDropTag: false,
  };
}

function findEffectiveBaseHref(html, targetUrl) {
  const withoutCommentsAndScripts = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  const baseMatch = withoutCommentsAndScripts.match(/<base\b([^>]*)>/i);
  if (!baseMatch) return { baseUrl: targetUrl, hasCustomBase: false };
  const hrefMatch = baseMatch[1].match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i);
  if (!hrefMatch) return { baseUrl: targetUrl, hasCustomBase: false };
  const rawHref = decodeHtmlAttrValue(hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "").trim();
  if (!rawHref) return { baseUrl: targetUrl, hasCustomBase: false };
  try {
    const resolved = new URL(rawHref, targetUrl);
    if (resolved.protocol === "http:" || resolved.protocol === "https:") {
      return { baseUrl: resolved.href, hasCustomBase: true };
    }
  } catch {
    // Ignore malformed <base href>
  }
  return { baseUrl: targetUrl, hasCustomBase: false };
}

export function buildBrowserProxyRuntimeShim({ proxyPrefix, targetBaseUrl, targetScheme }) {
  const safePrefix = JSON.stringify(String(proxyPrefix || "")).replace(/<\//g, "<\\/");
  const safeBase = JSON.stringify(String(targetBaseUrl || "")).replace(/<\//g, "<\\/");
  const safeScheme = JSON.stringify(String(targetScheme || "https")).replace(/<\//g, "<\\/");
  return `<script data-wb-browser-proxy-shim="1">
(function () {
  if (window.__WB_BROWSER_PROXY_SHIM_INSTALLED__) return;
  window.__WB_BROWSER_PROXY_SHIM_INSTALLED__ = true;

  var PROXY_ROOT = "/api/browser-proxy/";
  var PREVIEW_ROOT = "/api/preview-proxy/";
  var PROXY_PREFIX = ${safePrefix};
  var TARGET_BASE = ${safeBase};
  var TARGET_SCHEME = ${safeScheme};
  var SKIP_SCHEME_RE = /^(?:data|blob|javascript|mailto|tel|about|vbscript|file|ws|wss):/i;
  var DYNAMIC_ATTRS = {
    script: { src: 1 },
    link: { href: 1 },
    img: { src: 1 },
    iframe: { src: 1 },
    form: { action: 1 },
    source: { src: 1 },
    video: { src: 1, poster: 1 },
    audio: { src: 1 }
  };

  function formatHostPort(host) {
    var h = String(host || "").toLowerCase();
    if (h.charAt(0) === "[") return encodeURIComponent(h);
    return h;
  }

  function decodeProxyPathToRealUrl(pathname, search, hash) {
    var p = String(pathname || "/");
    var m = p.match(/^\\/api\\/browser-proxy\\/(https?)\\/([^/]+)(\\/.*)?$/);
    if (m) {
      var hostPort = m[2];
      try { hostPort = decodeURIComponent(hostPort); } catch (_) {}
      var rest = m[3] || "/";
      return m[1] + "://" + hostPort + rest + (search || "") + (hash || "");
    }
    if (PROXY_PREFIX && p.indexOf(PROXY_PREFIX) === 0) {
      var tail = p.slice(PROXY_PREFIX.length) || "/";
      if (tail.charAt(0) !== "/") tail = "/" + tail;
      return TARGET_BASE + tail + (search || "") + (hash || "");
    }
    return "";
  }

  function getRealPageUrl() {
    try {
      var real = decodeProxyPathToRealUrl(location.pathname, location.search, location.hash);
      if (real) return real;
    } catch (_) {}
    return TARGET_BASE + "/";
  }

  function toRealUrl(raw) {
    var s = String(raw == null ? "" : raw).trim();
    if (!s) return getRealPageUrl();
    if (SKIP_SCHEME_RE.test(s)) return s;
    try {
      var u;
      if (/^https?:\\/\\//i.test(s)) {
        u = new URL(s);
      } else if (s.indexOf("//") === 0) {
        u = new URL(TARGET_SCHEME + ":" + s);
      } else if (s.indexOf(PROXY_ROOT) === 0) {
        u = new URL(s, location.origin);
      } else {
        u = new URL(s, getRealPageUrl());
      }
      if (u.origin === location.origin) {
        var decoded = decodeProxyPathToRealUrl(u.pathname, u.search, u.hash);
        if (decoded) return decoded;
        if (u.pathname.indexOf(PREVIEW_ROOT) !== 0) {
          return TARGET_BASE + (u.pathname || "/") + (u.search || "") + (u.hash || "");
        }
      }
      return u.href;
    } catch (_) {
      return s;
    }
  }

  function toProxyUrl(raw, onlyRootOrAbs) {
    if (typeof raw !== "string") return raw;
    var s = raw.trim();
    if (!s || s.charAt(0) === "#" || SKIP_SCHEME_RE.test(s)) return raw;
    if (s.indexOf(PROXY_ROOT) === 0 || s.indexOf(PREVIEW_ROOT) === 0) return raw;

    var isRootRel = s.charAt(0) === "/" && s.charAt(1) !== "/";
    var isProtoRel = s.indexOf("//") === 0;
    var isAbs = /^https?:\\/\\//i.test(s);

    if (onlyRootOrAbs && !isRootRel && !isProtoRel && !isAbs) {
      return raw;
    }

    try {
      var u;
      if (isAbs) {
        u = new URL(s);
        if (u.origin === location.origin) {
          if (u.pathname.indexOf(PROXY_ROOT) === 0 || u.pathname.indexOf(PREVIEW_ROOT) === 0) {
            return raw;
          }
          return PROXY_PREFIX + (u.pathname || "/") + (u.search || "") + (u.hash || "");
        }
      } else if (isProtoRel) {
        u = new URL(TARGET_SCHEME + ":" + s);
      } else if (isRootRel) {
        u = new URL(s, TARGET_BASE);
      } else {
        // Relative path: only rewrite if it traverses upwards via ..
        if (/(?:^|\\/)\\.\\.(?:\\/|$)/.test(s)) {
          u = new URL(s, getRealPageUrl());
        } else {
          return raw;
        }
      }
      if (u.protocol !== "http:" && u.protocol !== "https:") return raw;
      if (u.origin === TARGET_BASE) {
        return PROXY_PREFIX + (u.pathname || "/") + (u.search || "") + (u.hash || "");
      }
      var scheme = u.protocol.slice(0, -1).toLowerCase();
      return PROXY_ROOT + scheme + "/" + formatHostPort(u.host) + (u.pathname || "/") + (u.search || "") + (u.hash || "");
    } catch (_) {
      return raw;
    }
  }

  var lastNavKey = "";
  function notifyParentNav(force) {
    try {
      var url = getRealPageUrl();
      var title = document.title || "";
      var key = url + "\\0" + title;
      if (!force && key === lastNavKey) return;
      lastNavKey = key;
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: "workbench-proxy-nav", url: url, title: title }, window.location.origin);
      }
    } catch (_) {}
  }

  function notifyParentOpen(rawUrl) {
    try {
      var realUrl = toRealUrl(rawUrl);
      if (!/^https?:\\/\\//i.test(realUrl)) return false;
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: "workbench-proxy-open", url: realUrl, newTab: true }, window.location.origin);
        return true;
      }
    } catch (_) {}
    return false;
  }

  // 1. Intercept window.fetch
  try {
    if (typeof window.fetch === "function") {
      var origFetch = window.fetch;
      window.fetch = function (input, init) {
        try {
          if (typeof input === "string") {
            input = toProxyUrl(input, false);
          } else if (typeof URL !== "undefined" && input instanceof URL) {
            input = toProxyUrl(input.href, false);
          } else if (typeof Request !== "undefined" && input instanceof Request) {
            var nextUrl = toProxyUrl(input.url, false);
            if (nextUrl && nextUrl !== input.url) {
              input = new Request(nextUrl, input);
            }
          }
        } catch (_) {}
        return origFetch.call(this, input, init);
      };
    }
  } catch (_) {}

  // 2. Intercept XMLHttpRequest.prototype.open
  try {
    if (typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype && XMLHttpRequest.prototype.open) {
      var origXhrOpen = XMLHttpRequest.prototype.open;
      XMLHttpRequest.prototype.open = function (method, url) {
        try {
          if (typeof url === "string") {
            arguments[1] = toProxyUrl(url, false);
          } else if (typeof URL !== "undefined" && url instanceof URL) {
            arguments[1] = toProxyUrl(url.href, false);
          }
        } catch (_) {}
        return origXhrOpen.apply(this, arguments);
      };
    }
  } catch (_) {}

  // 3. Intercept history.pushState & history.replaceState
  try {
    ["pushState", "replaceState"].forEach(function (fnName) {
      var orig = history && history[fnName];
      if (typeof orig !== "function") return;
      history[fnName] = function (state, unused, url) {
        var args = Array.prototype.slice.call(arguments);
        if (args.length >= 3 && args[2] !== undefined && args[2] !== null && String(args[2]) !== "") {
          var rawNext = typeof args[2] === "string" ? args[2] : String(args[2]);
          var proxiedNext = toProxyUrl(rawNext, false);
          if (proxiedNext !== rawNext) {
            // Keep pushState/replaceState on the same origin
            args[2] = proxiedNext;
          }
        }
        var ret = orig.apply(this, args);
        notifyParentNav(true);
        setTimeout(function () { notifyParentNav(false); }, 0);
        return ret;
      };
    });
  } catch (_) {}

  // 4. Intercept window.open
  try {
    var origWindowOpen = window.open;
    window.open = function (url) {
      if (url !== undefined && url !== null && String(url).trim() && !/^about:blank$/i.test(String(url).trim())) {
        if (notifyParentOpen(String(url))) {
          return null;
        }
      }
      return origWindowOpen ? origWindowOpen.apply(this, arguments) : null;
    };
  } catch (_) {}

  // 5. Intercept <a> clicks & <form> submissions (bubble phase so SPA routers still work)
  try {
    document.addEventListener("click", function (e) {
      if (!e || e.defaultPrevented) return;
      var el = e.target && e.target.closest ? e.target.closest("a[href]") : null;
      if (!el) return;
      if (el.hasAttribute("download")) return;
      var rawHref = el.getAttribute("href");
      if (!rawHref) return;
      var trimmed = rawHref.trim();
      if (!trimmed || trimmed.charAt(0) === "#" || SKIP_SCHEME_RE.test(trimmed)) return;

      var targetAttr = String(el.getAttribute("target") || "").trim().toLowerCase();
      var wantsNewTab = targetAttr === "_blank" || e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1;
      if (wantsNewTab) {
        e.preventDefault();
        notifyParentOpen(trimmed);
        return;
      }

      var proxied = toProxyUrl(trimmed, false);
      if (targetAttr === "_top" || targetAttr === "_parent") {
        e.preventDefault();
        location.assign(proxied);
        return;
      }
      if (proxied !== trimmed) {
        e.preventDefault();
        location.assign(proxied);
      }
    }, false);

    document.addEventListener("submit", function (e) {
      if (!e || e.defaultPrevented) return;
      var form = e.target;
      if (!form || !form.tagName || form.tagName.toLowerCase() !== "form") return;
      var t = String(form.getAttribute("target") || "").trim().toLowerCase();
      if (t === "_top" || t === "_parent") {
        form.setAttribute("target", "_self");
      }
      var act = form.getAttribute("action");
      if (act) {
        var proxiedAct = toProxyUrl(act, true);
        if (proxiedAct !== act) {
          form.setAttribute("action", proxiedAct);
        }
      }
    }, false);
  } catch (_) {}

  // 6. Intercept dynamic script/link/img/iframe/form src/href/action mutations
  function rewriteElementAttrs(el) {
    if (!el || el.nodeType !== 1 || !el.tagName) return;
    var tag = el.tagName.toLowerCase();
    var map = DYNAMIC_ATTRS[tag];
    if (!map) return;
    for (var attr in map) {
      if (!Object.prototype.hasOwnProperty.call(map, attr)) continue;
      var cur = el.getAttribute(attr);
      if (!cur) continue;
      var next = toProxyUrl(cur, true);
      if (next !== cur) {
        origSetAttribute ? origSetAttribute.call(el, attr, next) : el.setAttribute(attr, next);
        if ((tag === "script" || tag === "link") && el.hasAttribute("integrity")) {
          el.removeAttribute("integrity");
        }
      }
    }
  }

  var origSetAttribute = null;
  try {
    if (typeof Element !== "undefined" && Element.prototype && Element.prototype.setAttribute) {
      origSetAttribute = Element.prototype.setAttribute;
      Element.prototype.setAttribute = function (name, value) {
        try {
          var attrLower = String(name || "").toLowerCase();
          var tag = this && this.tagName ? this.tagName.toLowerCase() : "";
          if (attrLower === "integrity" && (tag === "script" || tag === "link")) {
            return;
          }
          if (DYNAMIC_ATTRS[tag] && DYNAMIC_ATTRS[tag][attrLower] && typeof value === "string") {
            value = toProxyUrl(value, true);
          }
        } catch (_) {}
        return origSetAttribute.call(this, name, value);
      };
    }
  } catch (_) {}

  function patchPropSetter(Ctor, prop) {
    try {
      if (!Ctor || !Ctor.prototype) return;
      var desc = Object.getOwnPropertyDescriptor(Ctor.prototype, prop);
      if (!desc || !desc.configurable || typeof desc.set !== "function") return;
      Object.defineProperty(Ctor.prototype, prop, {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set: function (val) {
          var next = typeof val === "string" ? toProxyUrl(val, true) : val;
          return desc.set.call(this, next);
        }
      });
    } catch (_) {}
  }

  patchPropSetter(typeof HTMLScriptElement !== "undefined" ? HTMLScriptElement : null, "src");
  patchPropSetter(typeof HTMLLinkElement !== "undefined" ? HTMLLinkElement : null, "href");
  patchPropSetter(typeof HTMLImageElement !== "undefined" ? HTMLImageElement : null, "src");
  patchPropSetter(typeof HTMLIFrameElement !== "undefined" ? HTMLIFrameElement : null, "src");
  patchPropSetter(typeof HTMLFormElement !== "undefined" ? HTMLFormElement : null, "action");

  try {
    if (typeof MutationObserver !== "undefined") {
      var mo = new MutationObserver(function (mutations) {
        for (var i = 0; i < mutations.length; i++) {
          var rec = mutations[i];
          if (rec.type === "childList" && rec.addedNodes) {
            for (var j = 0; j < rec.addedNodes.length; j++) {
              var node = rec.addedNodes[j];
              if (!node || node.nodeType !== 1) continue;
              rewriteElementAttrs(node);
              if (node.querySelectorAll) {
                var descNodes = node.querySelectorAll("script[src],link[href],img[src],iframe[src],form[action]");
                for (var k = 0; k < descNodes.length; k++) {
                  rewriteElementAttrs(descNodes[k]);
                }
              }
            }
          }
        }
      });
      if (document.documentElement) {
        mo.observe(document.documentElement, { childList: true, subtree: true });
      }
    }
  } catch (_) {}

  // 7. Navigation & title sync
  window.addEventListener("popstate", function () { notifyParentNav(true); });
  window.addEventListener("hashchange", function () { notifyParentNav(true); });
  window.addEventListener("DOMContentLoaded", function () { notifyParentNav(false); });
  window.addEventListener("load", function () { notifyParentNav(false); });
  notifyParentNav(true);
})();
</script>`;
}

export function injectBrowserProxyScripts(html, { telemetryTag = "", shimTag = "", inspectorTag = "" } = {}) {
  let out = String(html ?? "");
  // Place telemetryTag before shimTag so shim rewrites fetch/XHR URLs first, then telemetry logs the decoded real target URL.
  const headPayload = `${telemetryTag || ""}${shimTag || ""}`;
  if (headPayload) {
    if (/<head(?:\s[^>]*)?>/i.test(out)) {
      out = out.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}${headPayload}`);
    } else if (/<html(?:\s[^>]*)?>/i.test(out)) {
      out = out.replace(/<html(?:\s[^>]*)?>/i, (m) => `${m}${headPayload}`);
    } else {
      out = `${headPayload}${out}`;
    }
  }
  if (inspectorTag) {
    if (/<\/body>/i.test(out)) {
      out = out.replace(/<\/body>/i, `${inspectorTag}</body>`);
    } else if (/<\/html>/i.test(out)) {
      out = out.replace(/<\/html>/i, `${inspectorTag}</html>`);
    } else {
      out = `${out}${inspectorTag}`;
    }
  }
  return out;
}

export function rewriteHtml(
  htmlText,
  {
    targetUrl,
    currentOrigin,
    activeProxyPrefix,
    targetScheme,
    telemetryTag = "",
    inspectorTag = "",
    injectScripts = true,
  },
) {
  const src = String(htmlText ?? "");
  const { baseUrl, hasCustomBase } = findEffectiveBaseHref(src, targetUrl);
  const ctx = {
    baseUrl,
    hasCustomBase,
    currentOrigin,
    activeProxyPrefix,
  };

  // Single-pass HTML tokenizer: skips comments & <script> bodies, rewrites <style> bodies & element URL attributes
  const tokenRe =
    /<!--[\s\S]*?-->|<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>|<style\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/style\s*>|<([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+(?:[^>"'/]|"[^"]*"|'[^']*'|\/(?!>))*)?)(\s*\/?)>/gi;

  let rewritten = src.replace(
    tokenRe,
    (full, scriptAttrs, scriptBody, styleAttrs, styleBody, tagName, tagAttrs, selfClose) => {
      if (full.startsWith("<!--")) {
        return full;
      }
      if (scriptBody !== undefined) {
        const res = rewriteTagAttributes("script", scriptAttrs || "", ctx);
        return `<script${res.attrString}>${scriptBody}</script>`;
      }
      if (styleBody !== undefined) {
        const rewrittenCss = rewriteCss(styleBody, {
          targetUrl: baseUrl,
          currentOrigin,
          activeProxyPrefix,
        });
        return `<style${styleAttrs || ""}>${rewrittenCss}</style>`;
      }
      if (tagName) {
        const tagLower = tagName.toLowerCase();
        const res = rewriteTagAttributes(tagLower, tagAttrs || "", ctx);
        if (res.shouldDropTag) {
          return "";
        }
        return `<${tagName}${res.attrString}${selfClose || ""}>`;
      }
      return full;
    },
  );

  if (injectScripts) {
    const shimTag = buildBrowserProxyRuntimeShim({
      proxyPrefix: activeProxyPrefix,
      targetBaseUrl: currentOrigin,
      targetScheme,
    });
    rewritten = injectBrowserProxyScripts(rewritten, {
      telemetryTag,
      shimTag,
      inspectorTag,
    });
  }

  return rewritten;
}

export function renderFriendlyProxyErrorHtml({
  statusCode = 502,
  title = "页面暂时无法访问",
  reason = "",
  targetUrl = "",
  hint = "",
}) {
  const safeTitle = escapeHtml(title);
  const safeReason = escapeHtml(reason || "无法连接到目标地址");
  const safeUrl = escapeHtml(targetUrl);
  const safeHint = escapeHtml(hint);
  const canOpenExternally = /^https?:\/\//i.test(String(targetUrl || ""));

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle}</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f7f7f8;
    --surface: #ffffff;
    --surface-subtle: #f1f2f4;
    --text: #18181b;
    --text-muted: #52525b;
    --border: rgba(24, 24, 27, 0.1);
    --btn-bg: #18181b;
    --btn-fg: #ffffff;
    --btn-hover: #27272a;
    --btn-sec-bg: #f4f4f5;
    --btn-sec-fg: #18181b;
    --btn-sec-hover: #e4e4e7;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #111113;
      --surface: #18181b;
      --surface-subtle: #202024;
      --text: #f4f4f5;
      --text-muted: #a1a1aa;
      --border: rgba(255, 255, 255, 0.1);
      --btn-bg: #f4f4f5;
      --btn-fg: #18181b;
      --btn-hover: #e4e4e7;
      --btn-sec-bg: #27272a;
      --btn-sec-fg: #f4f4f5;
      --btn-sec-hover: #323237;
    }
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    min-height: 100%;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .wrap {
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }
  .panel {
    width: 100%;
    max-width: 460px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 24px;
  }
  .code {
    font-size: 12px;
    font-weight: 500;
    color: var(--text-muted);
    letter-spacing: 0.02em;
    margin-bottom: 6px;
  }
  h1 {
    margin: 0 0 8px;
    font-size: 16px;
    font-weight: 600;
    line-height: 1.4;
  }
  .reason {
    margin: 0 0 14px;
    font-size: 13px;
    line-height: 1.55;
    color: var(--text-muted);
    word-break: break-word;
  }
  .url-box {
    background: var(--surface-subtle);
    border-radius: 6px;
    padding: 8px 10px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 12px;
    color: var(--text-muted);
    word-break: break-all;
    margin-bottom: 16px;
  }
  .hint {
    margin: 0 0 16px;
    font-size: 12px;
    line-height: 1.5;
    color: var(--text-muted);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .btn {
    appearance: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 32px;
    padding: 0 14px;
    border-radius: 6px;
    border: 1px solid transparent;
    font-size: 13px;
    font-weight: 500;
    text-decoration: none;
    cursor: pointer;
    transition: background-color 0.12s ease;
  }
  .btn-primary {
    background: var(--btn-bg);
    color: var(--btn-fg);
  }
  .btn-primary:hover {
    background: var(--btn-hover);
  }
  .btn-secondary {
    background: var(--btn-sec-bg);
    color: var(--btn-sec-fg);
  }
  .btn-secondary:hover {
    background: var(--btn-sec-hover);
  }
</style>
</head>
<body>
  <main class="wrap">
    <section class="panel" role="alert">
      <div class="code">HTTP ${escapeHtml(String(statusCode))}</div>
      <h1>${safeTitle}</h1>
      <p class="reason">${safeReason}</p>
      ${safeUrl ? `<div class="url-box">${safeUrl}</div>` : ""}
      ${safeHint ? `<p class="hint">${safeHint}</p>` : ""}
      <div class="actions">
        <button type="button" class="btn btn-primary" onclick="location.reload()">重试</button>
        ${
          canOpenExternally
            ? `<a class="btn btn-secondary" href="${safeUrl}" target="_blank" rel="noopener noreferrer">在系统浏览器打开</a>`
            : ""
        }
      </div>
    </section>
  </main>
</body>
</html>`;
}

function prefersHtmlError(req, targetPathname = "", { defaultHtml = false } = {}) {
  const method = String(req?.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") return false;
  const accept = String(req?.headers?.accept || "").toLowerCase();
  const secDest = String(req?.headers?.["sec-fetch-dest"] || "").toLowerCase();
  const xrw = String(req?.headers?.["x-requested-with"] || "").toLowerCase();

  if (secDest === "document" || secDest === "iframe") return true;
  if (accept.includes("text/html") || accept.includes("application/xhtml+xml")) return true;
  if (xrw === "fetch" || xrw === "xmlhttprequest") return false;
  if (
    accept.includes("application/json") ||
    accept.includes("text/css") ||
    accept.includes("javascript") ||
    accept.includes("image/") ||
    accept.includes("font/") ||
    accept.includes("audio/") ||
    accept.includes("video/")
  ) {
    return false;
  }
  if (defaultHtml) return true;
  if (targetPathname && NON_HTML_ASSET_EXT_RE.test(targetPathname)) return false;
  return true;
}

function sendProxyError(req, res, { statusCode, title, reason, targetUrl = "", targetPathname = "", hint = "", defaultHtml = false }) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const method = String(req?.method || "GET").toUpperCase();
  if (prefersHtmlError(req, targetPathname, { defaultHtml })) {
    const html = renderFriendlyProxyErrorHtml({ statusCode, title, reason, targetUrl, hint });
    const buf = Buffer.from(html, "utf8");
    res.writeHead(statusCode, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(buf.length),
      "Cache-Control": "no-store",
    });
    if (method === "HEAD") {
      res.end();
    } else {
      res.end(buf);
    }
    return;
  }
  const body = JSON.stringify({ ok: false, error: reason || title, statusCode, targetUrl });
  const buf = Buffer.from(body, "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(buf.length),
    "Cache-Control": "no-store",
  });
  if (method === "HEAD") {
    res.end();
  } else {
    res.end(buf);
  }
}

function isSelfProxyLoop(route, req, selfPorts) {
  const incomingHop = Number(req?.headers?.[HOP_HEADER_NAME] || 0);
  if (Number.isFinite(incomingHop) && incomingHop >= 1) {
    return true;
  }

  const targetPathname = route.subPath || "/";
  const hitsProxyPath =
    targetPathname === BROWSER_PROXY_ROOT ||
    targetPathname.startsWith(BROWSER_PROXY_PREFIX) ||
    targetPathname === "/api/preview-proxy" ||
    targetPathname.startsWith(PREVIEW_PROXY_PREFIX);
  if (!hitsProxyPath) return false;

  const targetHost = unwrapIpv6Host(route.hostInfo.hostname).toLowerCase();
  const targetPort = route.hostInfo.port;

  const portSet = new Set();
  for (const p of selfPorts || []) {
    const num = Number(p);
    if (Number.isInteger(num) && num > 0) portSet.add(num);
  }

  // Also check the incoming request's own Host header (handles port-forwarded / LAN access to admin-server)
  let reqHostName = "";
  const reqHostHeader = String(req?.headers?.host || "").trim();
  if (reqHostHeader) {
    try {
      const parsedReqHost = new URL(`http://${reqHostHeader}`);
      reqHostName = unwrapIpv6Host(parsedReqHost.hostname).toLowerCase();
      const reqPort = parsedReqHost.port ? Number(parsedReqHost.port) : 80;
      if (Number.isInteger(reqPort) && reqPort > 0) portSet.add(reqPort);
    } catch {
      // Ignore malformed Host header
    }
  }

  if (!portSet.has(targetPort)) return false;
  if (isLocalOrLoopbackHostname(targetHost)) return true;
  if (reqHostName && targetHost === reqHostName) return true;
  return false;
}

function detectCharset(contentType) {
  const m = String(contentType || "").match(/charset\s*=\s*"?([a-zA-Z0-9._-]+)"?/i);
  return m ? m[1].trim().toLowerCase() : "utf-8";
}

function decodeBufferWithCharset(buf, contentType) {
  const charset = detectCharset(contentType);
  if (charset === "utf-8" || charset === "utf8") {
    return { text: buf.toString("utf8"), convertedCharset: false };
  }
  try {
    const decoder = new TextDecoder(charset);
    return { text: decoder.decode(buf), convertedCharset: true };
  } catch {
    return { text: buf.toString("utf8"), convertedCharset: false };
  }
}

async function decompressBuffer(buf, contentEncoding) {
  if (!buf || buf.length === 0) return buf;
  const enc = String(contentEncoding || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  if (!enc || enc === "identity") return buf;
  if (enc === "gzip" || enc === "x-gzip") {
    return gunzipAsync(buf);
  }
  if (enc === "deflate") {
    try {
      return await inflateAsync(buf);
    } catch {
      return inflateRawAsync(buf);
    }
  }
  if (enc === "br") {
    return brotliDecompressAsync(buf);
  }
  return buf;
}

function openConnectTunnel(proxyUrl, targetHostname, targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    const isProxyHttps = proxyUrl.protocol === "https:";
    const mod = isProxyHttps ? https : http;
    const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : isProxyHttps ? 443 : 80;
    const authority = net.isIPv6(targetHostname) ? `[${targetHostname}]:${targetPort}` : `${targetHostname}:${targetPort}`;

    const headers = { Host: authority };
    if (proxyUrl.username || proxyUrl.password) {
      const auth = Buffer.from(
        `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
      ).toString("base64");
      headers["Proxy-Authorization"] = `Basic ${auth}`;
    }

    let settled = false;
    const finish = (err, socket) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(socket);
    };

    const connectReq = mod.request({
      hostname: unwrapIpv6Host(proxyUrl.hostname),
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      headers,
    });

    const timer = setTimeout(() => {
      try {
        connectReq.destroy();
      } catch {}
      const err = new Error(`Proxy tunnel timeout after ${timeoutMs}ms`);
      err.code = "ETIMEDOUT";
      finish(err);
    }, timeoutMs);
    timer.unref?.();

    connectReq.on("connect", (proxyRes, socket) => {
      if (proxyRes.statusCode !== 200) {
        try {
          socket.destroy();
        } catch {}
        const err = new Error(`HTTP proxy CONNECT rejected with status ${proxyRes.statusCode}`);
        err.code = "EPROXYCONNECT";
        finish(err);
        return;
      }
      finish(null, socket);
    });

    connectReq.on("error", (err) => finish(err));
    connectReq.end();
  });
}

function buildUpstreamRequestHeaders(req, { targetOrigin, targetHostHeader, activeProxyPrefix }) {
  const fwdHeaders = {};
  for (const [k, v] of Object.entries(req.headers || {})) {
    const lk = k.toLowerCase();
    if (STRIPPED_REQUEST_HEADERS.has(lk)) continue;
    if (lk === "host") continue;
    if (lk === "cookie") {
      const sanitized = stripWorkbenchSessionCookie(Array.isArray(v) ? v.join("; ") : v);
      if (sanitized) fwdHeaders.cookie = sanitized;
      continue;
    }
    if (lk === "origin") {
      fwdHeaders.origin = targetOrigin;
      continue;
    }
    if (lk === "referer") {
      const rawRef = String(Array.isArray(v) ? v[0] : v || "").trim();
      const logicalRef = resolveBrowserProxyLogicalUrl(rawRef);
      fwdHeaders.referer = logicalRef || `${targetOrigin}/`;
      continue;
    }
    if (lk === "sec-fetch-dest") {
      fwdHeaders["sec-fetch-dest"] = String(v).toLowerCase() === "iframe" ? "document" : v;
      continue;
    }
    if (lk === "sec-fetch-site") {
      fwdHeaders["sec-fetch-site"] = "same-origin";
      continue;
    }
    fwdHeaders[lk] = v;
  }

  fwdHeaders.host = targetHostHeader;
  if (!fwdHeaders["user-agent"] || !String(fwdHeaders["user-agent"]).trim()) {
    fwdHeaders["user-agent"] = DEFAULT_USER_AGENT;
  }
  fwdHeaders["accept-encoding"] = "gzip, deflate, br";

  const prevHop = Number(req.headers?.[HOP_HEADER_NAME] || 0);
  fwdHeaders[HOP_HEADER_NAME] = String(Number.isFinite(prevHop) && prevHop >= 0 ? prevHop + 1 : 1);

  // Keep activeProxyPrefix available only if needed for debugging (not sent upstream)
  void activeProxyPrefix;
  return fwdHeaders;
}

function describeUpstreamError(err) {
  const code = String(err?.code || "").toUpperCase();
  const msg = String(err?.message || "上游连接失败");
  if (code === "ETIMEDOUT" || /timeout/i.test(msg)) {
    return { statusCode: 504, title: "页面加载超时", reason: `上游服务器响应超时（${msg}）` };
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return { statusCode: 502, title: "无法解析目标域名", reason: `DNS 解析失败（${msg}）` };
  }
  if (code === "ECONNREFUSED") {
    return { statusCode: 502, title: "目标服务拒绝连接", reason: `无法连接到目标端口，请确认服务已启动（${msg}）` };
  }
  if (code === "ECONNRESET" || code === "EPIPE") {
    return { statusCode: 502, title: "上游连接中断", reason: `连接被远端重置（${msg}）` };
  }
  return { statusCode: 502, title: "无法访问目标页面", reason: msg };
}

export function createBrowserProxyHandler({
  resourceManager = null,
  getCachedProxyScripts = null,
  getSelfPorts = () => [],
  timeoutMs = DEFAULT_BROWSER_PROXY_TIMEOUT_MS,
  env = process.env,
  logger = console,
} = {}) {
  const effectiveTimeoutMs =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : DEFAULT_BROWSER_PROXY_TIMEOUT_MS;

  return async function handleBrowserProxyRequest(req, res, urlObj) {
    const method = String(req.method || "GET").toUpperCase();
    const pathname = urlObj.pathname;
    const search = urlObj.search || "";
    const route = parseBrowserProxyRoute(pathname, search);

    if (!route) {
      return false;
    }

    // 1. Compatibility entry: /api/browser-proxy?url=<encodedHttpOrHttpsUrl>
    if (route.kind === "entry") {
      const rawUrl = String(urlObj.searchParams.get("url") || "").trim();
      if (!rawUrl) {
        sendProxyError(req, res, {
          statusCode: 400,
          title: "缺少目标网址",
          reason: "请通过 ?url= 参数提供有效的 http:// 或 https:// 网址。",
          defaultHtml: true,
        });
        return true;
      }
      const canonical = buildCanonicalProxyUrl(rawUrl);
      if (!canonical) {
        sendProxyError(req, res, {
          statusCode: 400,
          title: "无效的目标网址",
          reason: "仅支持合法的 http:// 或 https:// 网址。",
          targetUrl: rawUrl,
          defaultHtml: true,
        });
        return true;
      }
      res.writeHead(302, {
        Location: canonical,
        "Cache-Control": "no-store",
      });
      res.end();
      return true;
    }

    // 2. Invalid route syntax / unsupported scheme / invalid hostPort
    if (route.kind === "invalid") {
      sendProxyError(req, res, {
        statusCode: 400,
        title: "无效的代理地址",
        reason: route.error || "代理路径格式不正确。",
        defaultHtml: true,
      });
      return true;
    }

    // 3. Trailing slash redirect when pathname after hostPort is empty (GET/HEAD)
    if (route.needsTrailingSlashRedirect && (method === "GET" || method === "HEAD")) {
      res.writeHead(302, {
        Location: `${route.activeProxyPrefix}/${search}`,
        "Cache-Control": "no-store",
      });
      res.end();
      return true;
    }

    // 4. Anti self-proxy infinite loop guard
    const selfPorts = typeof getSelfPorts === "function" ? getSelfPorts() : [];
    if (isSelfProxyLoop(route, req, selfPorts)) {
      sendProxyError(req, res, {
        statusCode: 400,
        title: "已阻止嵌套代理循环",
        reason: "目标地址指向当前工作台代理入口自身，已拦截以防止无限递归请求。",
        targetUrl: route.targetUrl,
        hint: "请直接输入目标站点原始地址，不要嵌套填写 /api/browser-proxy/ 或 /api/preview-proxy/ 链接。",
        defaultHtml: true,
      });
      return true;
    }

    const { hostInfo, activeProxyPrefix, targetUrl, upstreamPath, scheme } = route;
    const isClientHttps = Boolean(
      req.socket?.encrypted ||
        String(req.headers?.["x-forwarded-proto"] || "")
          .split(",")[0]
          .trim()
          .toLowerCase() === "https",
    );

    // 5. *.localhost smart routing to running preview servers
    const previewUpstream = resolveLocalhostPreviewUpstream(hostInfo.hostname, resourceManager);
    const connectScheme = previewUpstream ? previewUpstream.scheme : scheme;
    const connectHost = previewUpstream ? previewUpstream.hostname : hostInfo.hostname;
    const connectPort = previewUpstream ? previewUpstream.port : hostInfo.port;

    const envProxyUrl = previewUpstream
      ? null
      : resolveEnvProxyUrl(connectScheme, connectHost, connectPort, env);

    const fwdHeaders = buildUpstreamRequestHeaders(req, {
      targetOrigin: hostInfo.origin,
      targetHostHeader: hostInfo.canonicalHost,
      activeProxyPrefix,
    });

    await new Promise((resolve) => {
      let finished = false;
      let proxyReq = null;
      let tunnelSocket = null;
      let ttfbTimer = null;

      const cleanupTimers = () => {
        if (ttfbTimer) {
          clearTimeout(ttfbTimer);
          ttfbTimer = null;
        }
      };

      const done = () => {
        if (!finished) {
          finished = true;
          cleanupTimers();
          resolve();
        }
      };

      const failUpstream = (err) => {
        if (finished) return;
        cleanupTimers();
        const { statusCode, title, reason } = describeUpstreamError(err);
        if (!res.headersSent) {
          sendProxyError(req, res, {
            statusCode,
            title,
            reason,
            targetUrl,
            targetPathname: route.subPath || "/",
          });
        } else if (!res.writableEnded) {
          try {
            res.end();
          } catch {}
        }
        done();
      };

      req.on("error", () => {
        try {
          proxyReq?.destroy();
        } catch {}
        try {
          tunnelSocket?.destroy();
        } catch {}
        done();
      });

      res.on("close", () => {
        if (!res.writableFinished) {
          try {
            proxyReq?.destroy();
          } catch {}
          try {
            tunnelSocket?.destroy();
          } catch {}
        }
        done();
      });

      const handleUpstreamResponse = (proxyRes) => {
        cleanupTimers();
        const statusCode = proxyRes.statusCode || 200;
        const outHeaders = {};

        for (const [k, v] of Object.entries(proxyRes.headers || {})) {
          const lk = k.toLowerCase();
          if (STRIPPED_RESPONSE_HEADERS.has(lk)) continue;
          if (lk === "location" && typeof v === "string") {
            if (REDIRECT_STATUS_CODES.has(statusCode) || v.trim()) {
              outHeaders[k] = rewriteLocationHeader(v, {
                targetUrl,
                currentOrigin: hostInfo.origin,
                activeProxyPrefix,
              });
            }
            continue;
          }
          if (lk === "set-cookie") {
            const rewrittenCookies = rewriteSetCookieHeader(v, {
              activeProxyPrefix,
              isClientHttps,
            });
            if (rewrittenCookies.length > 0) {
              outHeaders[k] = rewrittenCookies;
            }
            continue;
          }
          outHeaders[k] = v;
        }

        const contentType = String(proxyRes.headers["content-type"] || "");
        const ctLower = contentType.toLowerCase();
        const isHtml = ctLower.includes("text/html");
        const isCss = !isHtml && ctLower.includes("text/css");
        const shouldBufferAndRewrite =
          (isHtml || isCss) && method !== "HEAD" && statusCode !== 204 && statusCode !== 304;

        if (!shouldBufferAndRewrite) {
          res.writeHead(statusCode, outHeaders);
          proxyRes.pipe(res);
          proxyRes.on("end", done);
          proxyRes.on("error", () => {
            try {
              res.end();
            } catch {}
            done();
          });
          return;
        }

        const chunks = [];
        let bufferedSize = 0;
        let passthrough = false;

        proxyRes.on("data", (chunk) => {
          if (passthrough) {
            if (!res.writableEnded && !res.destroyed) res.write(chunk);
            return;
          }
          bufferedSize += chunk.length;
          if (bufferedSize > MAX_REWRITE_BYTES) {
            passthrough = true;
            res.writeHead(statusCode, outHeaders);
            for (const c of chunks) res.write(c);
            chunks.length = 0;
            res.write(chunk);
            return;
          }
          chunks.push(chunk);
        });

        proxyRes.on("end", async () => {
          if (passthrough) {
            if (!res.writableEnded && !res.destroyed) res.end();
            done();
            return;
          }
          if (res.writableEnded || res.destroyed) {
            done();
            return;
          }

          let rawBuf = Buffer.concat(chunks);
          const enc = String(proxyRes.headers["content-encoding"] || "").trim();
          let decodedBuf = rawBuf;
          if (enc && enc.toLowerCase() !== "identity") {
            try {
              decodedBuf = await decompressBuffer(rawBuf, enc);
            } catch {
              // Fallback: serve original bytes untouched if decompression fails
              if (!res.writableEnded && !res.destroyed) {
                res.writeHead(statusCode, outHeaders);
                res.end(rawBuf);
              }
              done();
              return;
            }
          }

          if (res.writableEnded || res.destroyed) {
            done();
            return;
          }

          const { text, convertedCharset } = decodeBufferWithCharset(decodedBuf, contentType);
          let rewrittenText = text;
          if (isHtml) {
            const isRedirect = REDIRECT_STATUS_CODES.has(statusCode);
            let telemetryTag = "";
            let inspectorTag = "";
            if (!isRedirect && typeof getCachedProxyScripts === "function") {
              try {
                const scripts = getCachedProxyScripts(activeProxyPrefix, hostInfo.origin);
                telemetryTag = scripts?.telemetryTag || "";
                inspectorTag = scripts?.scriptTag || "";
              } catch (err) {
                logger?.warn?.(`[browser-proxy] getCachedProxyScripts failed: ${err?.message || err}`);
              }
            }
            rewrittenText = rewriteHtml(text, {
              targetUrl,
              currentOrigin: hostInfo.origin,
              activeProxyPrefix,
              targetScheme: scheme,
              telemetryTag,
              inspectorTag,
              injectScripts: !isRedirect,
            });
          } else if (isCss) {
            rewrittenText = rewriteCss(text, {
              targetUrl,
              currentOrigin: hostInfo.origin,
              activeProxyPrefix,
            });
          }

          const finalBuf = Buffer.from(rewrittenText, "utf8");
          for (const k of Object.keys(outHeaders)) {
            const lk = k.toLowerCase();
            if (
              lk === "content-length" ||
              lk === "content-encoding" ||
              lk === "etag" ||
              lk === "transfer-encoding" ||
              lk === "content-md5"
            ) {
              delete outHeaders[k];
            } else if (convertedCharset && lk === "content-type") {
              outHeaders[k] = `${isHtml ? "text/html" : "text/css"}; charset=utf-8`;
            }
          }
          outHeaders["content-length"] = String(finalBuf.length);
          res.writeHead(statusCode, outHeaders);
          res.end(finalBuf);
          done();
        });

        proxyRes.on("error", () => {
          if (!res.writableEnded && !res.destroyed) {
            try {
              res.end();
            } catch {}
          }
          done();
        });
      };

      const startRequest = async () => {
        const allowInsecureLocalTls = isLocalOrLoopbackHostname(connectHost);

        ttfbTimer = setTimeout(() => {
          try {
            proxyReq?.destroy();
          } catch {}
          try {
            tunnelSocket?.destroy();
          } catch {}
          const err = new Error(`Upstream timed out after ${effectiveTimeoutMs}ms`);
          err.code = "ETIMEDOUT";
          failUpstream(err);
        }, effectiveTimeoutMs);
        ttfbTimer.unref?.();

        try {
          if (envProxyUrl && connectScheme === "https") {
            if (method !== "GET" && method !== "HEAD") {
              req.pause();
            }
            const rawSocket = await openConnectTunnel(envProxyUrl, connectHost, connectPort, effectiveTimeoutMs);
            if (finished) {
              try {
                rawSocket.destroy();
              } catch {}
              return;
            }
            const tlsSocket = tls.connect({
              socket: rawSocket,
              servername: net.isIP(connectHost) ? undefined : connectHost,
              rejectUnauthorized: !allowInsecureLocalTls,
            });
            tunnelSocket = tlsSocket;
            tlsSocket.on("error", (err) => failUpstream(err));
            proxyReq = http.request(
              {
                hostname: connectHost,
                port: connectPort,
                path: upstreamPath,
                method,
                headers: fwdHeaders,
                agent: false,
                createConnection: () => tlsSocket,
              },
              handleUpstreamResponse,
            );
          } else if (envProxyUrl && connectScheme === "http") {
            const isProxyHttps = envProxyUrl.protocol === "https:";
            const mod = isProxyHttps ? https : http;
            const proxyPort = envProxyUrl.port ? Number(envProxyUrl.port) : isProxyHttps ? 443 : 80;
            const proxyHeaders = { ...fwdHeaders };
            if (envProxyUrl.username || envProxyUrl.password) {
              const auth = Buffer.from(
                `${decodeURIComponent(envProxyUrl.username)}:${decodeURIComponent(envProxyUrl.password)}`,
              ).toString("base64");
              proxyHeaders["proxy-authorization"] = `Basic ${auth}`;
            }
            const fullHttpUrl = `http://${hostInfo.canonicalHost}${upstreamPath}`;
            proxyReq = mod.request(
              {
                hostname: unwrapIpv6Host(envProxyUrl.hostname),
                port: proxyPort,
                path: fullHttpUrl,
                method,
                headers: proxyHeaders,
              },
              handleUpstreamResponse,
            );
          } else if (connectScheme === "https") {
            proxyReq = https.request(
              {
                hostname: connectHost,
                port: connectPort,
                path: upstreamPath,
                method,
                headers: fwdHeaders,
                servername: net.isIP(connectHost) ? undefined : connectHost,
                rejectUnauthorized: !allowInsecureLocalTls,
              },
              handleUpstreamResponse,
            );
          } else {
            proxyReq = http.request(
              {
                hostname: connectHost,
                port: connectPort,
                path: upstreamPath,
                method,
                headers: fwdHeaders,
              },
              handleUpstreamResponse,
            );
          }
        } catch (err) {
          failUpstream(err);
          return;
        }

        if (finished) {
          try {
            proxyReq?.destroy();
          } catch {}
          return;
        }

        proxyReq.on("error", (err) => failUpstream(err));

        if (method === "GET" || method === "HEAD") {
          proxyReq.end();
        } else {
          req.pipe(proxyReq);
        }
      };

      startRequest();
    });

    return true;
  };
}
